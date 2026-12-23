import { randomBytes, randomUUID } from 'node:crypto';
import {
  Router,
  type NextFunction,
  type Request,
  type Response,
  type Router as ExpressRouter,
} from 'express';
import type { Kysely } from 'kysely';
import { sql } from 'kysely';
import type { Server as IoServer } from 'socket.io';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { logger } from '../logger.js';
import { captureError } from '../observability/sentry.js';
import { reportIfNoRowsUpdated } from '../observability/reportZeroRowUpdate.js';
import { withTenant, type DB } from '@restoran-pos/db';
import {
  AgentRefreshRequestSchema,
  AgentRegisterRequestSchema,
  JobResultRequestSchema,
  PrintJobKindSchema,
  isKitchenStation,
  parseAgentVersionParam,
  type PrintJobKind,
} from '@restoran-pos/shared-types';
import { AUTH_MESSAGE_KEYS, domainError } from '../errors.js';
import { requireAgentJwt } from '../middleware/print-agent-auth.js';
import { emitPrintAlertsChanged } from '../print/print-alerts-emit.js';

/**
 * Print Agent endpoints — ADR-004 §6 Soru #6.
 *
 * Phase 3 PR-1 scope (decisions.md ADR-004 §Phase 3 PR-1 Scope Kilidi):
 *   - YALNIZ `GET /print/v1/jobs/next` long-poll endpoint.
 *   - Mock auth: `X-Tenant-Id` header (UUID format). Gerçek JWT akışı
 *     (`POST /print/v1/agent/register`, `POST /print/v1/agent/refresh`,
 *     `agents` tablosu) Phase 4+'da gelir.
 *
 * Phase 3 PR-2 scope (decisions.md ADR-004 §Amendment 1):
 *   - `POST /print/v1/jobs/:id/result` result callback + state machine.
 *   - State çarkı: queued → printing → success | (failed → retry |
 *     cancelled). `attempts` sayacı (Migration 036) yalnız failed
 *     branch'inde +1; success branch'inde DEĞİŞMEZ. attempts ≥ 3 →
 *     cancelled (terminal). Idempotency: terminal status üzerinde
 *     aynı status ile tekrar POST → 200 no-op.
 *   - Manuel iptal, retry → queued cron, audit log entry'leri Phase 4+.
 *
 * Atomik claim — yarış koşulu yok: `UPDATE … WHERE id = (SELECT … FOR
 * UPDATE SKIP LOCKED LIMIT 1)`. İki Agent eşzamanlı poll ederse Postgres
 * SKIP LOCKED ile birinin lock'unu atlayıp diğer sıradaki job'u verir.
 * Multi-tenant izolasyon: tenant filtresi inner SELECT'te.
 *
 * Long-poll implementasyonu: kısa pencere boyunca 500ms aralıklı DB
 * sorgu. Phase 4+'da Postgres LISTEN/NOTIFY ile gerçek event-driven
 * hale getirilebilir (queued job INSERT trigger'ı NOTIFY emitir).
 *
 * Limit: `wait` parametresi 0..25sn clamp edilir (ADR-004 §6 long-poll
 * üst sınırı). Default 5sn — Agent skeleton da bu varsayımı kullanır.
 */

export interface PrintJobsRouterDeps {
  db: Kysely<DB>;
  /**
   * ADR-004 Amendment 2 — Print Agent JWT secret. `requireAgentJwt`
   * middleware'e geçer; `agent/register` ve `agent/refresh` endpoint'leri
   * de bu secret ile access + refresh JWT imzalar.
   */
  agentSecret: string;
  /**
   * ADR-041 Amd7 K4(2) — sunucu-taraflı tenant sabiti. YALNIZ
   * `POST /agent/register` kullanır: istek pre-context'tir (henüz JWT yok),
   * bu yüzden tenant **istemciden ÖĞRENİLMEZ** — istemcinin sunduğu apiKey
   * prefix'i bu sabitin prefix'iyle karşılaştırılır (eşleşmezse 401).
   *
   * ⚠️ TEK-TENANT VARSAYIMI (sunset koşulu): `authRouter`'ın login'de
   * kullandığı `deps.tenantId` ile AYNI kaynaktır — yani yeni bir varsayım
   * eklenmiyor, mevcut varsayımın yayılma alanı içinde kalıyor ve DAHA
   * GÖRÜNÜR oluyor.
   *
   * ⚠️ **ADR-042 GÜNCELLEMESİ:** diğer üç nokta (login · logout · refresh
   * rotasyonu) artık tenant'ı GERÇEKTEN çözüyor (`auth/tenantResolution.ts`).
   * Burası **hâlâ sunucu sabitiyle KARŞILAŞTIRIYOR** — yani ikinci şubenin
   * print-agent'ı bugünkü kodla kaydolamaz ve o şubede fiş basılamaz. Bu
   * bilinçli bir sıralama kararıdır: gövdesi **Faz 3**'tür (DD triyajında
   * `MIM-7b`). ADR-042 K5 yalnız ilkeyi kilitledi: önek tenant'ı ÇÖZER, güven
   * VERMEZ; çözüm pre-context `tenants` okumasıyla yapılır, yeni BYPASSRLS
   * pool ile DEĞİL; başarısızlık hep aynı 401'dir (yeni oracle yok).
   *
   * Boot guard: `config/tenantResolutionGuard.ts`.
   */
  tenantId: string;
  /**
   * ADR-004 Amd15 K7 — Socket.IO server for `print_alerts.changed` when a
   * kitchen-station job turns `cancelled`. `undefined` → no emit (tests).
   */
  io?: IoServer;
}

const DEFAULT_WAIT_SECONDS = 5;
const MAX_WAIT_SECONDS = 25;
const POLL_INTERVAL_MS = 500;

// ADR-004 §Amendment 3 — stuck 'printing' reclaim eşiği (saniye). Agent claim
// sonrası result POST'a ulaşamadan ölürse, updated_at bu süreden eski olunca
// job bir sonraki /jobs/next claim'inde yeniden 'printing'e alınır (re-print).
//
// ADR-004 Amd6 B3 — reclaim/ack koordinasyonu: claim→ack süresi artık
// `transport timeoutMs (default 10s; print-agent printer/config.ts) +
// agent worst-case ack-retry bütçesi (53s; print-agent ack.ts)` = 63s;
// + 15s marj = 78s ≤ 90s default. Bu değer 78s'in altına çekilirse (veya
// agent timeoutMs yükseltilip burası yükseltilmezse) basılmış-ama-ack'i
// süren job erken reclaim edilir → kind'ı örtüşen ikinci agent varsa aynı
// fiş İKİNCİ KEZ basılır (P11-A-01). Agent tarafındaki ayna guard'lar:
// ack.test.ts "B3" testleri + printer/config.ts TimeoutMsSchema yorumu.
const RECLAIM_STALE_SECONDS = (() => {
  const raw = Number(process.env['PRINT_AGENT_RECLAIM_STALE_SECONDS']);
  const value = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 90;
  // B3 taban uyarısı (78s = 10s transport + 53s ack + 15s marj). Değer
  // operatör niyeti sayılıp KORUNUR; risk yalnız loglanır.
  if (value < 78) {
    logger.warn(
      `[print-jobs] PRINT_AGENT_RECLAIM_STALE_SECONDS=${value.toString()} ack-retry bütçesinin (78s) altında — basılmış job erken reclaim edilip çift basılabilir (ADR-004 Amd6 B3)`,
    );
  }
  return value;
})();

// ADR-004 §Amendment 3 — retry backoff base (saniye). printing→retry
// transition'ında retry_at = now() + BASE * 2^(attempts-1). attempts 1→10s,
// 2→20s (ceiling=3 olduğu için pratik üst sınır 20s).
const RETRY_BACKOFF_BASE_SECONDS = 10;

// ADR-004 §Amendment 2 §2 — bcrypt cost (user password ile aynı; operasyonel
// parite + ADR-002 §2).
const BCRYPT_COST = 12;

// ADR-004 §6 Soru #6 — access 1h, refresh 30d. Stateless rotation; revoke
// DB lookup ile zorlanır (`agents.revoked_at`).
const AGENT_ACCESS_TTL = '1h';
const AGENT_REFRESH_TTL = '30d';

// ADR-004 §Amendment 2 §2 — tenantIdShort = tenant_id UUID'nin ilk 8 char.
// Register sırasında apiKey prefix parse → tenant adayı listesi daraltma.
const TENANT_ID_SHORT_LEN = 8;
const TENANT_ID_SHORT_RE = /^pk_([0-9a-f]{8})_/i;

/**
 * ADR-044 K1 — v2 kayıt anahtarı: `pk2_<32hex tenant uuid>_<secret>`.
 *
 * **Neden 8-hex değil TAM uuid:** 8-hex, `tenant_id::text LIKE '<short>%'`
 * tipi aramaya ve **önek-çakışması** risk sınıfına yol açar — ADR-041 Amd7
 * K4(2)'nin koddan **kaldırdığı** sorgu deseni. Tam uuid tek bir `=`
 * karşılaştırmasıdır: çakışma imkânsız, boot-time "önekler ayrık mı" kontrolü
 * gereksiz. Bedeli anahtarı ~37 → ~80 karaktere çıkarmaktır (nssm env'i için
 * önemsiz). ADR-042 K2(5) ile birebir aynı muhakeme.
 *
 * ⚠️ Önek bir **iddia değil, kapsam seçicisidir** (ADR-042 K5 ilke kilidi):
 * hangi mekanizmanın koşacağını söyler, güven vermez. Yetki **yalnız**
 * bcrypt'ten gelir ve hash kapsamı sunulan dizgenin TAMAMIDIR.
 */
const TENANT_ID_FULL_RE = /^pk2_([0-9a-f]{32})_/i;

/**
 * ADR-044 K1.7 — **zamanlama oracle'ını kapatan kukla hash.**
 *
 * `pk2_` öneki çözülemeyen bir tenant'a işaret ettiğinde akış **doğrudan
 * dönmez**: bu sabite karşı bir `bcrypt.compare` koşulur, sonra aynı 401
 * döner. Aksi hâlde *"bu tenant var mı"* sorusu **yanıt süresinden** okunurdu
 * (çözülemeyen tenant ~0 ms, çözülen tenant ~250 ms). Desen ADR-042 K1'in
 * *"bilinmeyen slug = dummy hash + aynı 401"* kararının eşleniğidir.
 *
 * ⚠️ Modül yüklenirken **bir kez** hesaplanır (~250 ms, cost-12) ve
 * `BCRYPT_COST` sabitinin ALTINDA durur: `const` hoist edilmez, modül
 * yüklenirken koşan bir ifade yukarıdaki sabite erişemezse `ReferenceError`
 * verir ve bunu typecheck YAKALAMAZ (bu depoda yaşandı).
 *
 * Değer rastgeledir ve hiçbir yerde saklanmaz — kimsenin bildiği bir sırrın
 * hash'i değildir, yalnız `compare`'in gerçek maliyeti ödenebilsin diye var.
 */
const DUMMY_BCRYPT_HASH: string = bcrypt.hashSync(
  randomBytes(32).toString('base64url'),
  BCRYPT_COST,
);

/** 32 hex → kanonik uuid (`8-4-4-4-12`). Yalnız `TENANT_ID_FULL_RE` çıktısıyla çağrılır. */
function hexToUuid(hex32: string): string {
  return [
    hex32.slice(0, 8),
    hex32.slice(8, 12),
    hex32.slice(12, 16),
    hex32.slice(16, 20),
    hex32.slice(20, 32),
  ].join('-');
}

type PrintJobStatusDb =
  | 'queued'
  | 'printing'
  | 'success'
  | 'failed'
  | 'cancelled'
  | 'retry';

interface PrintJobRow {
  id: string;
  tenant_id: string;
  status: PrintJobStatusDb;
  attempts: number;
  payload: Record<string, unknown>;
  created_at: Date;
  updated_at: Date;
  last_error: string | null;
}

/**
 * DB row → HTTP DTO. Tek nokta map'lemesi (GET /jobs/next ve POST
 * /jobs/:id/result aynı PrintJob şemasını döner; sözleşme drift'i
 * engellenir).
 */
function rowToJobDto(row: PrintJobRow): {
  id: string;
  tenantId: string;
  status: PrintJobStatusDb;
  attempts: number;
  payload: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  lastError: string | null;
} {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    status: row.status,
    attempts: row.attempts,
    payload: row.payload,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    lastError: row.last_error,
  };
}

/**
 * ADR-004 Amendment 1 — `printing → failed` transition'ında attempts+1
 * sonrası nihai status hesaplaması. attempts ≥ 3 → `cancelled`
 * (terminal); aksi halde `retry` (cron tarafından sonradan queued'a
 * çekilecek — Phase 4+).
 */
const FAILED_ATTEMPTS_CEILING = 3;

/**
 * `wait` query parametresini güvenli sayıya çevirir. Geçersiz / negatif /
 * NaN → default. Üst sınır clamp. Min 0 (Agent isterse pure non-blocking
 * sorgulayabilir; testte timeout süresini kısaltmak için kullanışlı).
 */
function parseWaitSeconds(raw: unknown): number {
  if (raw === undefined) return DEFAULT_WAIT_SECONDS;
  const n = Number(raw);
  if (!Number.isFinite(n) || Number.isNaN(n)) return DEFAULT_WAIT_SECONDS;
  if (n < 0) return 0;
  if (n > MAX_WAIT_SECONDS) return MAX_WAIT_SECONDS;
  return Math.floor(n);
}

/**
 * ADR-032 — `GET /jobs/next?kind=` claim filtresi parse + doğrulama. Agent
 * tekrarlı param gönderir (`?kind=kitchen&kind=bill`); tek değer ve CSV de
 * kabul. Boş/eksik → `null` (filtre yok, tüm türler — geriye dönük, mevcut
 * bootstrap agent kırılmaz). Enum dışı değer → `domainError('VALIDATION_ERROR',
 * 400)` fırlatır (handler try/catch → next). Dönen dizi SQL'e `text[]` param.
 */
function parseKindFilter(raw: unknown): PrintJobKind[] | null {
  if (raw === undefined) return null;
  const values = (Array.isArray(raw) ? raw : [raw])
    .flatMap((v) => (typeof v === 'string' ? v.split(',') : [String(v)]))
    .map((s) => s.trim())
    .filter((s) => s !== '');
  if (values.length === 0) return null;
  const parsed = z.array(PrintJobKindSchema).safeParse(values);
  if (!parsed.success) throw domainError('VALIDATION_ERROR', 400);
  return parsed.data;
}

export function printJobsRouter(deps: PrintJobsRouterDeps): ExpressRouter {
  const router = Router();

  // Güvenlik (Session 70 denetimi) — agent auth endpoint'lerinde rate-limit.
  // /agent/register apiKey'i bcrypt(cost 12) ile karşılaştırır, /agent/refresh
  // JWT rotate eder. Throttle'sız bırakılırsa apiKey brute-force + bcrypt CPU
  // DoS açığı (loginLimiter `auth.ts` paritesi). Limit 30/15dk-IP: sağlıklı
  // agent ~1 çağrı/15dk (boot register + saatlik refresh) + integration test
  // ~8 çağrı bu sınırın çok altında; 192-bit apiKey entropisi zaten brute
  // edilemez, asıl koruma bcrypt CPU exhaustion. Per-app in-memory store
  // (buildApp başına izole — test suite'leri birbirini etkilemez).
  const agentAuthLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 30,
    // Sunucunun kendi arızası (5xx) sayılmaz: ajan 0.0.8 açılışta sunucu dönene
    // kadar yeniden dener; sayılsaydı veritabanı döndükten sonra da dükkânın bütün
    // yazıcıları 15 dakikaya kadar 429 alırdı. Yanlış anahtar (4xx) sayılmaya devam.
    skipFailedRequests: true,
    requestWasSuccessful: (_req, res) => res.statusCode < 500,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    handler: (_req, res) => {
      res.status(429).json({
        error: {
          code: 'AUTH_RATE_LIMITED',
          message_key: AUTH_MESSAGE_KEYS.AUTH_RATE_LIMITED,
        },
      });
    },
  });

  /**
   * GET /print/v1/jobs/next?wait=N
   *
   * Yanıtlar:
   *   - 200 + `{ job: PrintJob }` → Atomik queued → printing transition'u
   *     yapıldı. Agent bu job'u işlemekle yükümlü (Phase 4+'da result
   *     callback ile sonucu bildirir).
   *   - 204 No Content              → Kuyrukta queued job yok, wait süresi
   *     doldu. Agent hemen yeniden poll'a girer.
   *   - 400 TENANT_HEADER_INVALID  → `X-Tenant-Id` header eksik veya
   *     UUID formatında değil (bridge-token middleware tarafından).
   */
  router.get(
    '/jobs/next',
    requireAgentJwt(deps),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const tenantId = req.tenantId!;
        // ADR-032 — iş-türü filtresi (agent config `jobKinds` → `?kind=`).
        // null → filtre yok (tüm türler). Geçersiz kind → 400 (throw → catch).
        const kinds = parseKindFilter(req.query['kind']);

        // ADR-044 K4 — ajanın bildirdiği binary sürümü. Geçersiz/eksik → NULL,
        // istek **400 OLMAZ** (`parseKindFilter`'ın davranışı bilinçli olarak
        // taklit EDİLMEZ; gerekçe `parseAgentVersionParam` JSDoc'unda).
        const agentVersion = parseAgentVersionParam(req.query['agentVersion']);

        // ADR-032 Amd2 K2 — declared_kinds GÖZLEM yazımı (yazıcı yönetim ekranı).
        // Agent'ın bildirdiği `?kind=` kümesini fire-and-forget
        // `agents.declared_kinds`'a yazar (last_seen_at deseni,
        // middleware/print-agent-auth.ts:127). OTORİTER DEĞİL — claim
        // SELECT/UPDATE'ine DOKUNULMAZ (ADR-032 Design B bit-bit korunur).
        // kind bildirmeyen agent → NULL YAZILIR (UI "filtresiz çekiyor"
        // uyarısı bundan beslenir). Yazım her poll'da koşulsuz yapılır:
        // "yalnız kinds!==null iken yaz" dalı, filtreli→filtresiz geçen bir
        // agent'ın eski dizisini satırda sonsuza dek bırakıyordu → uyarı hiç
        // yanmaz ve yetim-kuyruk hesabı bayat veriden kurulurdu. Gözlem
        // alanının bayat kalması, K2'nin panzehiri olduğunu iddia ettiği
        // v3 `roles` yalanının aynısıdır. Hata claim'i düşürmez (yutulur).
        //
        // ADR-041 Amd7 K3 — `agents` force-RLS (mig 064) → `withTenant`.
        // Amd7 K5 — `.catch(() => {})` KALDIRILDI: fire-and-forget davranışı
        // BİREBİR korunur (`await` YOK, claim düşmez, yanıt gecikmesi aynı),
        // ama `catch` boş kalmaz → gerçek DB hataları artık yutulmuyor.
        // ⚠️ K5'İN SINIRI (ampirik; print-agent-auth.ts'teki ikiz notla aynı):
        // **eksik sarımı bu catch YAKALAMAZ** — context'siz UPDATE 42501
        // fırlatmaz, policy satırı gizler ve komut "0 satır" ile başarıyla
        // döner. Amd6 watchdog'u da bu fazı KAPSAMAZ (K8). Bu yüzden aşağıda
        // ayrı bir `rowCount === 0` dalı var:
        //
        // ADR-041 Amd7 Düzeltme 1 (3b) — bu handler `requireAgentJwt`
        // arkasındadır (router.get, yukarıda) ve o middleware agent satırını
        // AYNI tenant context'inde SELECT edip bulmuştur; bulamasaydı 401 ile
        // dönerdi. Dolayısıyla burada 0 satırın tek yapısal açıklaması context
        // kaybıdır. Tek yanlış-pozitif (SELECT ile UPDATE arasında silinme)
        // tek seferliktir; eksik sarım her poll'da tetiklenir → Sentry sayacı
        // ayırt eder. Gerekçenin tamamı print-agent-auth.ts'teki ikiz notta.
        if (req.agentId !== undefined) {
          const observedAgentId = req.agentId;
          void withTenant(deps.db, tenantId, (trx) =>
            trx
              .updateTable('agents')
              .set({
                declared_kinds: kinds === null ? null : [...new Set(kinds)],
                // ADR-044 K4 — sürüm MEVCUT gözlem UPDATE'ine binder: yeni
                // sorgu, yeni `withTenant`, yeni `await` YOK (ek gecikme
                // sıfır). `declared_kinds` ile aynı semantik: koşulsuz yazılır,
                // bildirmeyen ajanda NULL'a döner → alan bayat kalmaz.
                agent_version: agentVersion,
              })
              .where('id', '=', observedAgentId)
              .where('tenant_id', '=', tenantId)
              .execute(),
          )
            .then((rows) => {
              reportIfNoRowsUpdated(rows, {
                site: '[print-jobs] declared_kinds',
                agentId: observedAgentId,
              });
            })
            .catch((err: unknown) => {
              logger.error(
                {
                  err: err instanceof Error ? err.message : String(err),
                  agentId: observedAgentId,
                },
                '[print-jobs] declared_kinds yazımı başarısız — gözlem alanı donar (ADR-041 Amd7 K5)',
              );
              captureError(err);
            });
        }

        // ADR-032 Amd4 K1.3 — claim eden agent kimliği. `req.agentId` bu kod
        // tabanında `undefined` olabilen bir alandır; NULL'a düşürüyoruz ki
        // yüklem hedefli işleri kimliksiz çağrıya ASLA vermesin (iyimser cast
        // ile geçilemeyecek bir güvenlik koşulu).
        const claimantAgentId: string | null = req.agentId ?? null;

        const waitSeconds = parseWaitSeconds(req.query['wait']);
        const deadline = Date.now() + waitSeconds * 1000;

        // Audit N-198 — an agent that hung up must not claim a job: nobody would
        // print it until the stale reclaim minutes later.
        // `res.closed` also covers a hang-up during the auth step above.

        // İlk sorgu deadline kontrolünden önce — wait=0 verilse bile en az
        // 1 deneme yapılır (non-blocking check semantiği).
        for (;;) {
          if (res.closed) return;
          // ADR-004 §Amendment 3 — claim sorgusu 3 kaynaktan job alır:
          //   (1) queued — normal yeni job.
          //   (2) retry  — backoff penceresi geçmiş (retry_at <= now). Lazy
          //       requeue: ayrı cron yok, doğrudan retry→printing.
          //   (3) printing — agent ölmüş, updated_at stale: reclaim (re-print).
          // Dış UPDATE uniform SET status='printing' (CASE yok, attempts'a
          // DOKUNMAZ — tek attempts writer result handler kalır, interleaving
          // yok). ORDER BY (status='printing') → reclaim DAİMA taze queued/retry
          // SONRA (anti-starvation). FOR UPDATE SKIP LOCKED → race-free.
          //
          // ADR-041 Amd4 K2 — print_jobs RLS: claim tenant context altında
          // koşmalı. Aksi halde app_tenant fail-closed 0 satır döndürür →
          // RETURNING boş → sonsuza dek 204 → TÜM BASKI SESSİZCE DURUR
          // (hata yok, log yok; bu fazın sessiz-bozulma sınıfı, K5).
          // Sarım long-poll döngüsünün İÇİNDE, her iterasyondaki TEK claim
          // statement'ının etrafında: statement zaten implicit tek-statement
          // tx'indeydi → BEGIN/COMMIT atomikliği, SKIP LOCKED race-free'liğini
          // ve reclaim anti-starvation sıralamasını BİREBİR korur. Tüm
          // `for(;;)` döngüsünü tek tx'e almak REDDEDİLDİ: 25 s'ye kadar açık
          // transaction + tutulan pool client + VACUUM o süre boyunca ölü
          // satırları toplayamaz. Maliyet: poll başına 2 ek roundtrip.
          const result = await withTenant(deps.db, tenantId, (trx) =>
            sql<PrintJobRow>`
            UPDATE print_jobs
            SET status = 'printing'
            WHERE id = (
              SELECT id FROM print_jobs
              WHERE tenant_id = ${tenantId}
                -- ADR-032: iş-türü filtresi status-OR bloğunun DIŞINDA → 3 dalı
                -- da kapsar (queued/retry/printing-stale reclaim). kind=bill
                -- agent stale mutfak job'unu RECLAIM EDEMEZ. null→filtre yok.
                --
                -- ADR-032 Amd4 K1.3 — hedefleme yüklemi (BİREBİR):
                --   * Acik hedef, kind filtresini EZER: Izgara agent'i
                --     kitchen_izgara beyan etse bile kendisine hedeflenmis
                --     bill isini ceker (kind filtresi bir yapilandirma
                --     tercihidir, acik kullanici talimati ondan ustundur).
                --   * Hedefli is, hedefi DISINDAKI hicbir agent'a gitmez --
                --     reclaim dahil. Hedef cevrimdisiysa is BEKLER; sessizce
                --     yanlis yaziciyla basilan fis, gec basilandan kotudur.
                --   * Claimant agent id NULL (kimliksiz cagri) ise yalniz
                --     target_agent_id IS NULL dali uretilir: hedefli is asla
                --     kimliksiz bir cagriya verilmez (guvenlik yuklemi).
                AND (
                  (${claimantAgentId}::uuid IS NOT NULL AND target_agent_id = ${claimantAgentId}::uuid)
                  OR (
                    target_agent_id IS NULL
                    AND (${kinds}::text[] IS NULL OR payload->>'kind' = ANY(${kinds}::text[]))
                  )
                )
                AND (
                  status = 'queued'
                  OR (status = 'retry' AND retry_at IS NOT NULL AND retry_at <= now())
                  OR (status = 'printing' AND updated_at < now() - make_interval(secs => ${RECLAIM_STALE_SECONDS}))
                )
                -- Denetim N-42: iptal fisi, ayni siparisin ayni istasyondaki daha
                -- eski ve henuz sonuclanmamis fisini bekler. Yoksa hata sonrasi
                -- yeniden denenen uretim fisi iptalden SONRA basilir. COALESCE sart:
                -- normal fiste variant yok, NULL kosul onu da bekletirdi.
                AND NOT (
                  COALESCE(payload->'meta'->>'variant', '') IN ('item-cancel', 'order-cancel')
                  AND EXISTS (
                    SELECT 1 FROM print_jobs earlier
                    WHERE earlier.tenant_id = print_jobs.tenant_id
                      AND earlier.status IN ('queued', 'retry', 'printing')
                      AND earlier.created_at < print_jobs.created_at
                      AND earlier.payload->>'kind' = print_jobs.payload->>'kind'
                      AND earlier.payload->'meta'->>'orderId' = print_jobs.payload->'meta'->>'orderId'
                  )
                )
              ORDER BY (status = 'printing'), created_at
              FOR UPDATE SKIP LOCKED
              LIMIT 1
            )
            RETURNING id, tenant_id, status, attempts, payload, created_at, updated_at, last_error
          `.execute(trx),
          );

          const row = result.rows[0];
          if (row !== undefined) {
            res.status(200).json({ job: rowToJobDto(row) });
            return;
          }

          if (Date.now() >= deadline) {
            res.status(204).end();
            return;
          }

          await new Promise<void>((resolve) =>
            setTimeout(resolve, POLL_INTERVAL_MS),
          );
        }
      } catch (err) {
        next(err);
      }
    },
  );

  /**
   * POST /print/v1/jobs/:id/result — ADR-004 Amendment 1 (Session 63 PR-2).
   *
   * Body: `JobResultRequestSchema` → `{ status: 'success' | 'failed',
   * errorText?: string }`.
   *
   * Server state machine:
   *   - printing + success  → success                   (attempts DEĞİŞMEZ)
   *   - printing + failed   → retry                     (attempts < ceiling)
   *                        → cancelled                  (attempts ≥ ceiling)
   *
   * Idempotency: Aynı job zaten terminal `success` veya `cancelled`
   * durumdaysa ve POST body'deki status terminal hâlle uyumluysa
   * (success↔success, failed↔cancelled) → 200 no-op, state DEĞİŞMEZ
   * (mevcut row aynen döner; updated_at korunur).
   *
   * Atomik UPDATE: WHERE status = 'printing' guard'ı sayesinde concurrent
   * iki agent aynı sonucu POST'larsa biri 0 row affected alır → ikincil
   * SELECT ile idempotent karar verilir.
   *
   * Yanıtlar:
   *   - 200 + { job: PrintJob }                    state geçiş veya idempotent no-op
   *   - 400 VALIDATION_ERROR                       body schema mismatch
   *   - 400 PRINT_JOB_NOT_IN_PRINTING_STATE        job mevcut ama printing değil ve idempotent koşula uymuyor
   *   - 400 TENANT_HEADER_INVALID                  middleware (header eksik/format)
   *   - 404 PRINT_JOB_NOT_FOUND                    job bu tenant'a ait değil veya yok
   */
  router.post(
    '/jobs/:id/result',
    requireAgentJwt(deps),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const tenantId = req.tenantId!;
        // Express 5: req.params['id'] tipini `string | string[]` olarak
        // narrowlatmıyor. Path pattern `:id` tek segment garantiler ama
        // tip güvenliği için String() ile zorla daraltıyoruz.
        const jobId = String(req.params['id'] ?? '');

        // jobId UUID format guard — 404 yerine 400 olabilirdi, ama mevcut
        // kontratta jobId path param: format hatasında 404 PRINT_JOB_NOT_FOUND
        // semantiği (`bulunamadı`) doğal. SELECT zaten `WHERE id = $1` ile
        // boş set döner; tek UUID guard eklemek yerine Postgres'in
        // invalid_text_representation hatasından önce kısa-devre yapalım.
        if (
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
            jobId,
          )
        ) {
          return next(domainError('PRINT_JOB_NOT_FOUND', 404));
        }

        const parsed = JobResultRequestSchema.safeParse(req.body);
        if (!parsed.success) {
          return next(parsed.error);
        }
        const input = parsed.data;

        // 1) Mevcut satırı oku (idempotency kararı + attempts hesabı için).
        //    NOT: failed sonucunda yeni attempts değerini "row.attempts + 1"
        //    olarak ileride atomik UPDATE içinde de tekrar hesaplıyoruz.
        //    Bu SELECT atomik UPDATE'in dışında, yalnız idempotency ve
        //    "halen printing mi" sorusunun cevabı için. Yarış: iki paralel
        //    POST gelirse atomik UPDATE'in `WHERE status='printing'` guard'ı
        //    birinin 0 row affected almasını sağlar; o branch idempotent
        //    karar verir.
        //    ADR-041 Amd4 — print_jobs RLS: context'siz okuma app_tenant
        //    altında 0 satır → 404 → agent sonucu BİLDİREMEZ → job sonsuza
        //    dek 'printing' → 90 s sonra reclaim → AYNI FİŞ TEKRAR BASILIR.
        //    Handler'ın üç sorgusu AYRI AYRI sarılır (tek tx'e alınmadı):
        //    mevcut autocommit semantiği korunur — aksi halde 5) adımının
        //    yarış-tespit yeniden okuması aynı tx'e girer ve HTTP yanıtı
        //    açık transaction içinden verilirdi.
        const existing = await withTenant(deps.db, tenantId, (trx) =>
          sql<PrintJobRow & { claim_mark: string }>`
          SELECT id, tenant_id, status, attempts, payload, created_at, updated_at, last_error,
                 updated_at::text AS claim_mark
          FROM print_jobs
          WHERE id = ${jobId} AND tenant_id = ${tenantId}
        `.execute(trx),
        );

        const existingRow = existing.rows[0];
        if (existingRow === undefined) {
          return next(domainError('PRINT_JOB_NOT_FOUND', 404));
        }

        // 2) Idempotent no-op: terminal durumda aynı amaçla tekrar POST.
        //    success ↔ success → already-success
        //    failed  ↔ cancelled → already-cancelled (failed branch'in nihai
        //                          terminal hâli; aynı body ile tekrar
        //                          POST = aynı niyet).
        if (
          (existingRow.status === 'success' && input.status === 'success') ||
          (existingRow.status === 'cancelled' && input.status === 'failed')
        ) {
          res.status(200).json({ job: rowToJobDto(existingRow) });
          return;
        }

        // 3) Halen printing değilse ve idempotent koşula uymadıysa → 400.
        if (existingRow.status !== 'printing') {
          return next(domainError('PRINT_JOB_NOT_IN_PRINTING_STATE', 400));
        }

        // Denetim N-17 — iş bu arada başka bir çekime geçmiş: geç gelen yanıt
        // süren baskının sonucunu yazmaz. 200 döner, ajan yeniden denemez.
        const isLateAnswer = (row: PrintJobRow): boolean =>
          input.claimedAt !== undefined &&
          row.status === 'printing' &&
          row.updated_at.toISOString() !== input.claimedAt;
        if (isLateAnswer(existingRow)) {
          res.status(200).json({ job: rowToJobDto(existingRow) });
          return;
        }

        // 4) Atomik transition. attempts hesabı:
        //    - success → mevcut attempts korunur
        //    - failed  → attempts+1; ≥ ceiling ise 'cancelled', aksi 'retry'
        const nextAttempts =
          input.status === 'failed'
            ? existingRow.attempts + 1
            : existingRow.attempts;
        const nextStatus: PrintJobStatusDb =
          input.status === 'success'
            ? 'success'
            : nextAttempts >= FAILED_ATTEMPTS_CEILING
              ? 'cancelled'
              : 'retry';

        // ADR-004 §Amendment 3 — retry backoff. printing→retry'de retry_at =
        // now()+10s*2^(attempts-1) (10s/20s); claim sorgusu retry_at<=now()
        // olunca job'u yeniden printing alır. Diğer transition'larda NULL.
        const retryAtExpr =
          nextStatus === 'retry'
            ? sql`now() + make_interval(secs => ${
                RETRY_BACKOFF_BASE_SECONDS * 2 ** (nextAttempts - 1)
              })`
            : sql`NULL`;

        // ADR-004 Amendment 13 — errorText geldiğinde ÜZERİNE yazar (en son
        // hata); gelmediğinde (success'te agent göndermez) mevcut last_error
        // KORUNUR — "bir ara zorlandı ama sonunda bastı" bilgisi kaybolmaz.
        // Boş string de "yok" sayılır (db-migration-guard önerisi) — aksi
        // halde `errorText: ''` önceki gerçek hatayı boş string ile ezerdi.
        const lastErrorExpr = sql`COALESCE(${input.errorText === undefined || input.errorText === '' ? null : input.errorText}, last_error)`;

        // Çekim, okuma ile yazma arasında değişirse satır tutmaz (N-17).
        const claimMark = input.claimedAt === undefined ? null : existingRow.claim_mark;

        // ADR-041 Amd4 — RLS: tenant context (yukarıdaki notun aynısı).
        const updated = await withTenant(deps.db, tenantId, (trx) =>
          sql<PrintJobRow>`
          UPDATE print_jobs
          SET status = ${nextStatus},
              attempts = ${nextAttempts},
              retry_at = ${retryAtExpr},
              last_error = ${lastErrorExpr}
          WHERE id = ${jobId}
            AND tenant_id = ${tenantId}
            AND status = 'printing'
            AND (${claimMark}::text IS NULL OR updated_at::text = ${claimMark}::text)
          RETURNING id, tenant_id, status, attempts, payload, created_at, updated_at, last_error
        `.execute(trx),
        );

        const updatedRow = updated.rows[0];
        if (updatedRow !== undefined) {
          // ADR-004 Amd15 K7 — a kitchen-station ticket was just lost for good:
          // wake the admin/cashier alert strip. Only on THIS transition (the
          // idempotent repeat above does not re-emit). Fire-and-forget — the
          // agent's response never depends on it.
          if (
            updatedRow.status === 'cancelled' &&
            isKitchenStation(updatedRow.payload['kind'])
          ) {
            emitPrintAlertsChanged(deps.io, tenantId);
          }
          res.status(200).json({ job: rowToJobDto(updatedRow) });
          return;
        }

        // 5) 0 row affected — yarış: başka istek araya girip status'u
        //    printing'den çıkardı. Idempotency için tekrar oku ve aynı
        //    karar matrisi ile yanıtla.
        //    ADR-041 Amd4 — RLS: tenant context. Ayrı tx olması KASITLI —
        //    yarış tespiti için taze snapshot gerekir (yukarıdaki not).
        const reread = await withTenant(deps.db, tenantId, (trx) =>
          sql<PrintJobRow>`
          SELECT id, tenant_id, status, attempts, payload, created_at, updated_at, last_error
          FROM print_jobs
          WHERE id = ${jobId} AND tenant_id = ${tenantId}
        `.execute(trx),
        );
        const rereadRow = reread.rows[0];
        if (rereadRow === undefined) {
          return next(domainError('PRINT_JOB_NOT_FOUND', 404));
        }
        if (
          isLateAnswer(rereadRow) ||
          (rereadRow.status === 'success' && input.status === 'success') ||
          (rereadRow.status === 'cancelled' && input.status === 'failed')
        ) {
          res.status(200).json({ job: rowToJobDto(rereadRow) });
          return;
        }
        return next(domainError('PRINT_JOB_NOT_IN_PRINTING_STATE', 400));
      } catch (err) {
        next(err);
      }
    },
  );

  /**
   * POST /print/v1/agent/register — ADR-004 §Amendment 2 §6.
   *
   * Body: `{ apiKey, deviceFingerprint }` (zod).
   *
   * Flow (ADR-041 Amd7 K4(2) + K6 ile güncellendi):
   *   1. apiKey prefix `pk_<tenantIdShort>_...` parse → tenantIdShort
   *   2. tenantIdShort, **sunucu sabitinin** (`deps.tenantId`) prefix'iyle
   *      karşılaştırılır. Eşleşmezse → 401 AUTH_INVALID_CREDENTIALS.
   *      Tenant artık istemciden ÖĞRENİLMEZ; tenant-ötesi aday araması YOK.
   *   3. Geri kalan her şey `withTenant(deps.tenantId, …)` içinde koşar:
   *      a. `SELECT … FROM agents WHERE tenant_id = $tid AND revoked_at IS NULL`
   *      b. Her aday için `bcrypt.compare(apiKey, api_key_hash)` — ilk match.
   *         Döngü KORUNUR: aynı `api_key_hash` birden çok agent satırında
   *         olabilir (tek anahtar paylaşılır, her cihaz ayrı satır).
   *         Eşleşme yok → 401 AUTH_INVALID_CREDENTIALS
   *      c. `(tenant_id, device_fingerprint)` lookup:
   *         - Kendi tenant'ında varsa → idempotent: mevcut agent row re-use
   *         - Yoksa yeni `agents` row INSERT
   *   4. Access + refresh JWT issue → 200 `{ agentId, accessToken, refreshToken }`
   *
   * ⚠️ 409 `AGENT_FINGERPRINT_CONFLICT` dalı SİLİNDİ (Amd7 K6 — fingerprint
   * oracle): sorgu tenant-ötesi olduğu için 409 ↔ 200 farkı, geçerli apiKey
   * taşıyan çağırana "bu cihaz başka bir tenant'ta kayıtlı" bilgisini
   * sızdırıyordu. Dalı "RLS zaten boş döndürür" deyip BIRAKMADIK: güvenlik
   * kontrolü gibi görünen ölü kod, canlı kontrolden tehlikelidir.
   * Silmenin güvenli olduğunun kanıtı DB kısıtının kendisidir —
   * `037_create_agents_table.sql` `UNIQUE (tenant_id, device_fingerprint)`,
   * global DEĞİL → 23505 riski üretilemez. Davranış değişikliği: başka
   * tenant'ta kayıtlı bir fingerprint artık kendi tenant'ında BAŞARIYLA
   * kaydolur (aynı fiziksel PC meşru olarak iki işletmeye hizmet edebilir;
   * DB kısıtı bunu zaten öngörmüştü). Hata kodu ADR-003 kataloğunda
   * deprecated/ulaşılamaz olarak KALIR, yeni kullanım eklenmez.
   *
   * Auth: public — apiKey'in kendisi kimlik kanıtıdır.
   */
  router.post(
    '/agent/register',
    agentAuthLimiter,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const parsed = AgentRegisterRequestSchema.safeParse(req.body);
        if (!parsed.success) {
          return next(parsed.error);
        }
        const { apiKey, deviceFingerprint } = parsed.data;
        // ADR-044 K4 — opsiyonel gözlem alanı. Taze kurulumda ilk poll'dan
        // ÖNCE görünsün diye gövdede de taşınır; auth/tenant mantığının hiçbir
        // dalı bu değeri OKUMAZ.
        // ADR-044 K4 — gövdedeki sürüm de SORGU ile AYNI yardımcıdan geçer:
        // biçimsiz değer `null`'a düşer, register **400 OLMAZ**. Gerekçe
        // `AgentRegisterRequestSchema`'nın alan yorumunda (gözlem alanı bir
        // auth yolunu kapatmamalı).
        const agentVersion = parseAgentVersionParam(parsed.data.agentVersion);

        // ═══ ADR-044 K1 — İKİ DAL ═══════════════════════════════════════════
        //
        // | dal    | önek            | tenant               | doğrulama        |
        // |--------|-----------------|----------------------|------------------|
        // | legacy | `pk_<8hex>_`    | sunucu sabitiyle     | `agents`         |
        // |        |                 | KARŞILAŞTIRMA        | `.api_key_hash`  |
        // | v2     | `pk2_<32hex>_`  | `tenants` okumasıyla | `agent_registra` |
        // |        |                 | ÇÖZÜM                | `tion_keys`      |
        //
        // 🔴 **İki dal, iki AYRI mekanizma — bilerek.** Canlı restoranın üç
        // yazıcısının anahtarı Dalga D'ye kadar `pk_` biçimindedir; legacy
        // dalın kod yolu bu PR'da **bit-bit bugünküdür**. Tek bir yolu "hem
        // eski hem yeni" yapmak, günde ~1450 iş akan fail-closed bir yolda
        // gereksiz risktir. Yeni mekanizmanın ilk kullanıcısı demo tenant olur
        // (ADR-044 K7 Dalga C). Legacy dal bu PR'da SİLİNMEZ — sayaç ölçülüp
        // sıfırlandıktan sonra ayrı bir PR'da (K1.10).
        const v2Match = TENANT_ID_FULL_RE.exec(apiKey);
        const prefixMatch =
          v2Match === null ? TENANT_ID_SHORT_RE.exec(apiKey) : null;
        if (v2Match === null && prefixMatch === null) {
          return next(domainError('AUTH_INVALID_CREDENTIALS', 401));
        }

        // ADR-041 Amd7 K4(2) — TENANT ÇÖZÜMÜ: sunucu sabiti, istemci DEĞİL.
        // Eski kod tenant'ı `tenant_id::text LIKE '<short>%'` ile TÜM
        // tenant'larda arıyordu (bu fazın iki pre-context yüzeyinden biri).
        // Artık istemcinin sunduğu prefix, sunucunun kendi tenant'ının
        // prefix'iyle karşılaştırılır; eşleşmezse MEVCUT 401 döner — yeni
        // hata kodu YOK, yeni oracle YOK (prefix uyuşmazlığı ile bcrypt
        // uyuşmazlığı ayırt edilemez).
        //
        // REDDEDİLEN alternatif: auth yoluna sınırlı BYPASSRLS pool
        // (`cron_purger` deseni). Belirleyici gerekçe: BYPASSRLS'i kimliği
        // doğrulanmamış, dışarıdan tetiklenebilen bir istek yoluna koymak
        // ADR-041'in tam olarak engellemek için var olduğu şeydir.
        let tenantId: string;
        if (v2Match !== null) {
          // ── v2 dalı: tenant ANAHTARIN KENDİSİNDEN çözülür ───────────────
          //
          // Bu okuma **pre-context**'tir (tenant context'i henüz yok) ve
          // `tenants` tablosu bilerek RLS DIŞIDIR (ADR-042 Bağlam c/2).
          // Prod'da doğrulandı (2026-11-06): `app_tenant`'ın `tenants`
          // üzerinde `SELECT` yetkisi var ve `relrowsecurity = false` →
          // **yeni BYPASSRLS pool YOK, yeni DB rolü YOK, yeni env YOK.**
          // ADR-041 Amd7 K4(2)'nin BYPASSRLS reddi aynen durur: burada
          // bypass edilen bir şey yok, okunan tablo zaten herkese açık
          // kütüktür. Mekanizma ADR-042 K2'nin refresh token için kurduğu
          // çözümün birebir eşleniğidir.
          const candidateTenantId = hexToUuid(v2Match[1]!.toLowerCase());
          const tenantRow = await deps.db
            .selectFrom('tenants')
            .select(['id'])
            .where('id', '=', candidateTenantId)
            .where('deleted_at', 'is', null)
            .executeTakeFirst();
          if (tenantRow === undefined) {
            // K1.7 — zamanlama eşitlemesi. Bkz. `DUMMY_BCRYPT_HASH`.
            await bcrypt.compare(apiKey, DUMMY_BCRYPT_HASH);
            return next(domainError('AUTH_INVALID_CREDENTIALS', 401));
          }
          tenantId = tenantRow.id;
        } else {
          // ── legacy dalı: DEĞİŞMEDİ (ADR-041 Amd7 K4(2)) ─────────────────
          //
          // ADR-041 Amd7 K4(2) — TENANT ÇÖZÜMÜ: sunucu sabiti, istemci DEĞİL.
          // Eski kod tenant'ı `tenant_id::text LIKE '<short>%'` ile TÜM
          // tenant'larda arıyordu (bu fazın iki pre-context yüzeyinden biri).
          // Artık istemcinin sunduğu prefix, sunucunun kendi tenant'ının
          // prefix'iyle karşılaştırılır; eşleşmezse MEVCUT 401 döner — yeni
          // hata kodu YOK, yeni oracle YOK (prefix uyuşmazlığı ile bcrypt
          // uyuşmazlığı ayırt edilemez).
          //
          // ⚠️ Burada kukla bcrypt KOŞMAZ ve bu bilinçlidir: bu dalın
          // davranışı bit-bit bugünküdür, zamanlama profili dâhil. Yeni
          // oracle v2 dalıyla geldi, azaltımı da orada.
          const tenantIdShort = prefixMatch![1]!.toLowerCase();
          const serverTenantShort = deps.tenantId
            .replace(/-/g, '')
            .slice(0, TENANT_ID_SHORT_LEN)
            .toLowerCase();
          if (tenantIdShort !== serverTenantShort) {
            return next(domainError('AUTH_INVALID_CREDENTIALS', 401));
          }
          tenantId = deps.tenantId;
          // K1.10 — sunset sayacı. `logger.info` alanı; Sentry'ye GİTMEZ
          // (ADR-042 K4(iv) deseni). Legacy dal, bu sayaç ölçülerek
          // sıfırlandıktan sonra AYRI bir PR'da silinir.
          logger.info(
            { counter: 'print.agent.register.legacy_prefix' },
            'agent register legacy prefix',
          );
        }

        // `agents` force-RLS (mig 064) → tüm register akışı tek tenant
        // context'inde koşar — ama ÜÇ FAZDA, tek uzun transaction'da DEĞİL.
        //
        // 🔴 Amd7 Düzeltme 2 (S135 güvenlik denetimi bulgusu): bcrypt döngüsü
        // transaction'ın İÇİNDE bırakılırsa pool client'ı bcrypt süresince
        // (cost-12 × aday sayısı) tutulur. Pool `max: 10`
        // (`packages/db/src/connection.ts:21`) ve bu endpoint **kimliği
        // doğrulanmamış**; `agentAuthLimiter` IP başınadır, dağıtık istek
        // havuzu tüketip API'yi geneli için stall edebilir. Bu risk F4e-1
        // ÖNCESİ yoktu (bcrypt o zaman transaction dışındaydı) — yani sarımın
        // yan etkisiydi. Faz ayrımı onu geri alır.
        //
        // Atomiklik ödünü bilinçli ve küçüktür: fazlar arasında bir agent
        // revoke edilirse en kötü ihtimalle bir kez fazladan satır açılır;
        // `agents_tenant_device_uq` yarışı zaten yakalar ve bu, F4e-1 öncesi
        // davranışın ta kendisidir (o da ayrı sorgulardı).

        // FAZ 1 — aday set'i (kısa tx). Dal, adayların NEREDEN geldiğini
        // belirler; faz yapısı ikisinde de aynıdır.
        //
        // 🔴 ADR-044 K2 — v2'de yetki kaynağı ARTIK `agents` DEĞİL. Eski
        // mekanizmada sırrın hash'i ajan satırlarının üzerinde yaşıyor ve yeni
        // kayıtta *eşleşen satırdan kopyalanıyordu*; sonucu prod'da ölçüldü
        // (5 ajan / 2 hash, dördü aynı — biri 4 Temmuz'da İPTAL EDİLMİŞ satır)
        // → **bir satırı iptal etmek anahtarı iptal etmiyordu.** v2'de yetki
        // `agent_registration_keys`'tedir; `agents.api_key_hash` yalnız legacy
        // doğrulaması ve forensik alandır.
        const candidates: { id: string; hash: string }[] =
          v2Match !== null
            ? (
                await withTenant(deps.db, tenantId, (trx) =>
                  trx
                    .selectFrom('agent_registration_keys')
                    .select(['id', 'key_hash'])
                    .where('tenant_id', '=', tenantId)
                    .where('revoked_at', 'is', null)
                    // Grace penceresi: rotasyon ESKİ satıra `valid_until`
                    // yazar, iptal etmez (ADR-044 K2). Süresi geçmiş anahtar
                    // aday listesine girmez → yeniden kayıt 401.
                    .where((eb) =>
                      eb.or([
                        eb('valid_until', 'is', null),
                        eb('valid_until', '>', new Date()),
                      ]),
                    )
                    .execute(),
                )
              ).map((r) => ({ id: r.id, hash: r.key_hash }))
            : (
                await withTenant(deps.db, tenantId, (trx) =>
                  trx
                    .selectFrom('agents')
                    .select(['id', 'api_key_hash'])
                    .where('tenant_id', '=', tenantId)
                    .where('revoked_at', 'is', null)
                    .execute(),
                )
              ).map((r) => ({ id: r.id, hash: r.api_key_hash }));

        // FAZ 2 — bcrypt, TRANSACTION DIŞINDA (pool client tutulmaz).
        let matched: { id: string; hash: string } | undefined;
        for (const c of candidates) {
          // bcrypt.compare constant-time; sıralı match'te ilkinde dur.
          // Döngü KORUNUR: legacy'de aynı api_key_hash birden çok agent
          // satırında olabilir (tek anahtar paylaşılır, her cihaz ayrı satır);
          // v2'de grace penceresinde iki anahtar aynı anda geçerli olabilir.
          // eslint-disable-next-line no-await-in-loop
          const ok = await bcrypt.compare(apiKey, c.hash);
          if (ok) {
            matched = c;
            break;
          }
        }
        if (matched === undefined) {
          // K1.7 — zamanlama eşitlemesi, İKİNCİ delik (security-reviewer M1,
          // 2026-11-07). Aday listesi BOŞSA yukarıdaki döngü hiç bcrypt
          // koşmaz ve 401 ~5 ms'de döner; tenant çözülüp aday bulunduğunda
          // ~250 ms. Yani "bu uuid gerçek bir tenant mı" sorusu, çözülemeyen
          // tenant dalını kapatmamıza rağmen TERS yönden okunabiliyordu.
          // Boş aday hâlinde de kukla hash'e karşı bir karşılaştırma koşulur.
          if (candidates.length === 0) {
            await bcrypt.compare(apiKey, DUMMY_BCRYPT_HASH);
          }
          return next(domainError('AUTH_INVALID_CREDENTIALS', 401));
        }
        const matchedHash = matched.hash;
        // v2'de eşleşen KAYIT ANAHTARININ id'si; legacy'de yazılmaz (K1.10 —
        // o dalın davranışı değişmez, kolon NULL kalır).
        const matchedRegistrationKeyId = v2Match !== null ? matched.id : null;

        // FAZ 3 — fingerprint lookup + insert, tek tenant context'inde.
        const agentId = await withTenant(deps.db, tenantId, async (trx) => {
          // device_fingerprint lookup — KENDİ tenant'ında (Amd7 K6: sorgu
          // tenant-ötesi değil; tenant-ötesi 409 dalı silindi).
          // Aynı tenant + aynı fingerprint → idempotent, mevcut row re-use.
          const sameTenantRow = await trx
            .selectFrom('agents')
            // ADR-004 Amd14 K2 — `revoked_at` SEÇİLİR ve filtre KALDIRILDI.
            // Eskiden sorgu `WHERE revoked_at IS NULL` ile koşuyordu; iptal
            // edilmiş satır "yok" sayılıp akış INSERT'e düşüyordu. Ama
            // `agents_tenant_device_uq UNIQUE (tenant_id, device_fingerprint)`
            // (mig 037) o satırı hâlâ tutuyor → INSERT **23505** veriyor ve
            // istemciye **500** dönüyordu. Yani iptal edilmiş bir cihaz aynı
            // parmak iziyle döndüğünde temiz bir "kilitlisin" cevabı değil,
            // sunucu hatası alıyordu (DD "23505→500" maddesi).
            //
            // ⚠️ `UNIQUE (tenant_id, device_fingerprint)` olduğu için bu
            // sorgu tanım gereği **en çok bir satır** döndürür; revoke-edilmiş
            // ve edilmemiş iki satır aynı anda var olamaz.
            .select(['id', 'revoked_at'])
            .where('tenant_id', '=', tenantId)
            .where('device_fingerprint', '=', deviceFingerprint)
            .executeTakeFirst();
          if (sameTenantRow !== undefined) {
            if (sameTenantRow.revoked_at !== null) {
              // İptal edilmiş cihaz yeniden kaydolamaz (Amd14 K2).
              // ⚠️ DÜRÜST SINIR: `deviceFingerprint` İSTEMCİ ÜRETİR. Kararlı
              // bir saldırgan yeni bir parmak izi uydurup bu kontrolü
              // atlayabilir — bu madde mutlak bariyer DEĞİL, kolay yolu
              // kapatır ve iptalin niyetini anlamlı kılar. Mutlak kilitleme
              // ortak kayıt sırrının ROTASYONUNU gerektirir (Amd14 K3, ayrı iş).
              throw domainError('AGENT_FINGERPRINT_REVOKED', 403);
            }
            // Idempotent: agent yeniden boot etti, aynı cihaz/tenant.
            //
            // ADR-044 K4 — sürüm gözlemi burada da tazelenir: cutover'ın tek
            // ucuz kabul kanıtı "yeni exe kopyalandı mı" sorusuna cevaptır ve
            // yeniden boot eden ajan ilk poll'u beklemeden görünmelidir.
            // Koşulsuz yazım `declared_kinds` ile aynı gerekçeyle (bayat gözlem
            // bırakmamak): sürüm bildirmeyen bir exe'ye geri dönülürse değer
            // NULL'a döner. Aynı `withTenant` transaction'ı — yeni sarım yok.
            //
            // 🔴 ADR-044 K2 — v2'de `registration_key_id` DE GÜNCELLENİR.
            // Bugünkü idempotent yol satırı değiştirmeden dönüyordu; bu
            // korunsaydı kolon ilk kayıttan sonra sonsuza dek bayat kalır ve
            // **rotasyonun kabul kanıtı imkânsızlaşırdı**: Dalga D'nin ölçütü
            // *"üç satırın üçünde YENİ anahtar id'si"*dir, 200 yanıtı kanıt
            // değildir. Yalnız başarılı bcrypt eşleşmesinden SONRA yazıldığı
            // için bu kolon doğrudan kanıttır
            // ([[feedback_failclosed_auth_proof_via_touch_column]] sınıfı).
            //
            // 🔴 **`api_key_hash` BURADA EZİLMEZ** — security-reviewer kapısının
            // BLOCKER'ı (2026-11-07). İlk hâl onu da v2 hash'ine tazeliyordu ve
            // sonucu ADR'nin KENDİ geri-alma reçetesiyle çelişiyordu: legacy dal
            // adaylarını `agents.api_key_hash` üzerinden kurar; Dalga D'de üç
            // satırın hash'i ezilirse o tenant'ta eski `pk_` anahtarının hash'ini
            // taşıyan **tek bir aday kalmaz** → K7-D'nin *"env'e eski değeri geri
            // yaz + restart"* geri alması **401 verir ve üç yazıcı birden susar**
            // (restoran kapalı, fail-closed, sebebi görünmez). `registration_key_id`
            // forensik soruyu zaten tam cevapladığı için kayıp sıfırdır.
            //
            // ⚠️ Bunun bilinçli sonucu: eski `pk_` anahtarı Dalga D'den sonra da
            // kayıt için GEÇERLİ kalır. Ölmesi legacy dalın silinmesine bağlıdır
            // (K1.10, sayaç sıfırlanınca ayrı PR) — ADR'nin sunset sırası zaten
            // budur ve geri-alma penceresi tam olarak bu yüzden açık tutulur.
            // Legacy dalda İKİSİ DE yazılmaz — o dalın davranışı bit-bit aynı.
            await trx
              .updateTable('agents')
              .set({
                agent_version: agentVersion,
                ...(v2Match !== null
                  ? { registration_key_id: matchedRegistrationKeyId }
                  : {}),
              })
              .where('id', '=', sameTenantRow.id)
              .where('tenant_id', '=', tenantId)
              .execute();
            return sameTenantRow.id;
          }

          // Yeni agent row insert. UUIDv7 kütüphanesi yok → randomUUID v4
          // kullan (DB index locality kaybı küçük, MVP). API key hash
          // matched row'dan kopyalanır — aynı api_key_hash birden çok agent'a
          // ait olabilir (tek key paylaşılır; her cihaz ayrı row).
          const newAgentId = randomUUID();
          await trx
            .insertInto('agents')
            .values({
              id: newAgentId,
              tenant_id: tenantId,
              device_fingerprint: deviceFingerprint,
              api_key_hash: matchedHash,
              // ADR-044 K4 — gözlem alanı (yoksa NULL).
              agent_version: agentVersion,
              // ADR-044 K2 — v2'de eşleşen kayıt anahtarı; legacy'de NULL.
              registration_key_id: matchedRegistrationKeyId,
            })
            .execute();
          return newAgentId;
        });

        const accessToken = jwt.sign(
          { type: 'agent', tid: tenantId },
          deps.agentSecret,
          {
            algorithm: 'HS256',
            expiresIn: AGENT_ACCESS_TTL,
            subject: agentId,
            jwtid: randomUUID(),
          },
        );
        const refreshToken = jwt.sign(
          { type: 'agent_refresh', tid: tenantId },
          deps.agentSecret,
          {
            algorithm: 'HS256',
            expiresIn: AGENT_REFRESH_TTL,
            subject: agentId,
            jwtid: randomUUID(),
          },
        );

        res.status(200).json({ agentId, accessToken, refreshToken });
        return;
      } catch (err) {
        next(err);
      }
    },
  );

  /**
   * POST /print/v1/agent/refresh — ADR-004 §Amendment 2 §6.
   *
   * Body: `{ refreshToken }` (zod).
   *
   * Flow:
   *   1. JWT verify (`type: 'agent_refresh'`, exp valid) → fail 401 AUTH_REFRESH_INVALID
   *   2. `SELECT id, tenant_id FROM agents WHERE id=$sub AND tenant_id=$tid
   *      AND revoked_at IS NULL` → 0 row → 401 AGENT_REVOKED
   *   3. Yeni access + refresh JWT issue → 200 `{ accessToken, refreshToken }`
   *
   * Auth: public — refresh token'ın kendisi kimlik kanıtıdır.
   */
  router.post(
    '/agent/refresh',
    agentAuthLimiter,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const parsed = AgentRefreshRequestSchema.safeParse(req.body);
        if (!parsed.success) {
          return next(parsed.error);
        }
        const { refreshToken: rawToken } = parsed.data;

        let payload: jwt.JwtPayload;
        try {
          const decoded = jwt.verify(rawToken, deps.agentSecret, {
            algorithms: ['HS256'],
          });
          if (typeof decoded === 'string') {
            throw new Error('string payload');
          }
          payload = decoded;
        } catch {
          return next(domainError('AUTH_REFRESH_INVALID', 401));
        }
        if (
          payload['type'] !== 'agent_refresh' ||
          typeof payload['sub'] !== 'string' ||
          typeof payload['tid'] !== 'string'
        ) {
          return next(domainError('AUTH_REFRESH_INVALID', 401));
        }
        const agentId = payload['sub'];
        const tenantId = payload['tid'];

        // ADR-041 Amd7 K3 — `agents` force-RLS (mig 064) → tenant context.
        // Tenant doğrulanmış refresh JWT'sinin `tid` claim'inden gelir, yani
        // bu site pre-context DEĞİLDİR (register'ın aksine).
        const row = await withTenant(deps.db, tenantId, (trx) =>
          trx
            .selectFrom('agents')
            .select(['id'])
            .where('id', '=', agentId)
            .where('tenant_id', '=', tenantId)
            .where('revoked_at', 'is', null)
            .executeTakeFirst(),
        );
        if (row === undefined) {
          return next(domainError('AGENT_REVOKED', 401));
        }

        const accessToken = jwt.sign(
          { type: 'agent', tid: tenantId },
          deps.agentSecret,
          {
            algorithm: 'HS256',
            expiresIn: AGENT_ACCESS_TTL,
            subject: agentId,
            jwtid: randomUUID(),
          },
        );
        const newRefreshToken = jwt.sign(
          { type: 'agent_refresh', tid: tenantId },
          deps.agentSecret,
          {
            algorithm: 'HS256',
            expiresIn: AGENT_REFRESH_TTL,
            subject: agentId,
            jwtid: randomUUID(),
          },
        );

        res.status(200).json({
          accessToken,
          refreshToken: newRefreshToken,
        });
        return;
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}

/**
 * ADR-004 §Amendment 2 §2 — API key üretim helper'ı. Test fixture'ları ve
 * Phase 4+ Manager UI bu helper'ı çağırır; plaintext sadece dönüş değerinde.
 *
 * Format: `pk_<tenantIdShort>_<base64url-24-bytes>`
 *   - 8 char tenant prefix → register sırasında dar aday lookup
 *   - 24-byte (192-bit) random suffix base64url → cryptographically secure
 */
export function generateAgentApiKey(tenantId: string): string {
  const short = tenantId.replace(/-/g, '').slice(0, TENANT_ID_SHORT_LEN);
  const random = randomBytes(24).toString('base64url');
  return `pk_${short}_${random}`;
}

/**
 * ADR-044 K1 — **v2** kayıt anahtarı üretimi: `pk2_<32hex tenant uuid>_<secret>`.
 *
 * `generateAgentApiKey`'in kardeşi; o fonksiyon legacy fixture'lar için
 * **aynen durur** (K1.10: legacy dal bu PR'da silinmez).
 *
 * 🔴 Dönüş değeri bir **SIR**dır: çağıran onu yalnız operatöre gösterir
 * (`rotate-agent-key.ts` → stdout, bir kez). Log'a, audit'e, Sentry'ye,
 * dosyaya, hata mesajına, PR'a, sohbete **ASLA** yazılmaz. DB'ye yalnız
 * bcrypt cost-12 hash'i girer.
 */
export function generateAgentRegistrationKey(tenantId: string): string {
  const full = tenantId.replace(/-/g, '').toLowerCase();
  const random = randomBytes(24).toString('base64url');
  return `pk2_${full}_${random}`;
}

/**
 * Test/fixture helper — bcrypt cost-12 hash. Register flow'unun aynı
 * cost değerini kullandığını garanti eder (BCRYPT_COST sabit).
 */
export async function hashAgentApiKey(apiKey: string): Promise<string> {
  return bcrypt.hash(apiKey, BCRYPT_COST);
}
