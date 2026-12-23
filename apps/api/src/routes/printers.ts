import {
  Router,
  type NextFunction,
  type Request,
  type Response,
  type Router as ExpressRouter,
} from 'express';
import type { Kysely } from 'kysely';
import { sql } from 'kysely';
import { withTenant, type DB } from '@restoran-pos/db';
import {
  DEFAULT_KITCHEN_STATION,
  isKitchenStation,
  PRINTER_REVOKE_REASONS,
  PrinterCategoriesAssignRequestSchema,
  PrinterRevokeRequestSchema,
  PrinterUpdateRequestSchema,
  type AvailablePrinter,
  type PrinterCategoriesAssignRequest,
  type PrinterDto,
  type PrinterQueueDepth,
  type PrinterRevokeReason,
  type PrinterRevokeRequest,
  type PrinterStatus,
  type PrinterUpdateRequest,
} from '@restoran-pos/shared-types';
import { authenticate } from '../middleware/authenticate';
import { authorize } from '../middleware/authorize';
import { validateBody, validateParams, idParamSchema } from '../middleware/validate.js';
import { writeAudit } from '../audit/writeAudit.js';
import { domainError } from '../errors.js';

/**
 * ADR-032 Amendment 2 — Yazıcı yönetim ekranı (admin). Dilim A (görünürlük) +
 * Dilim B (istasyon atama paneli).
 *
 * "Yazıcı" = agent (ADR-004 §5; K1: ayrı `printers` tablosu YOK). Bu aile
 * KULLANICI-JWT'lidir ve `/print/v1` (agent-JWT) ailesinin DIŞINA mount edilir.
 * RBAC: `authenticate` + `authorize(['admin'])` → `printer.settings` yalnız
 * admin (test baskısı/anahtar üretimi yetkisi; K11). `requirePermission`
 * middleware'i projede YOK → mevcut `authorize(['admin'])` emsali kullanılır;
 * `rbac-parity.test.ts` bunu `printer.settings` matris aksiyonuna kilitler.
 *
 * Dilim C/D/E (kitchen_print anahtarı · ekleme/revoke/register-guard · test
 * baskısı) bu dosyada YOKTUR — cutover sonrasına ertelendi (ADR K13).
 *
 * Fiziksel ayarlar (IP/port/spooler kuyruk adı/codepage) buluta KOPYALANMAZ
 * (K1) → hiçbir uç bunları okumaz/yazmaz; tek kaynak dükkan PC'sindeki config.
 */

export interface PrintersRouterDeps {
  db: Kysely<DB>;
  accessSecret: string;
}

// K10 durum eşikleri (agent ≤25 sn long-poll yapar → 60 sn içinde en az bir
// canlılık sinyali beklenir).
const ONLINE_THRESHOLD_MS = 60_000;
const DELAYED_THRESHOLD_MS = 5 * 60_000;

/** `last_seen_at` + `revoked_at` → hesaplanan durum (K10). */
function computeStatus(
  lastSeenAt: Date | null,
  revokedAt: Date | null,
  nowMs: number,
): PrinterStatus {
  if (revokedAt !== null) return 'disabled';
  if (lastSeenAt === null) return 'pending';
  const ageMs = nowMs - lastSeenAt.getTime();
  if (ageMs < ONLINE_THRESHOLD_MS) return 'online';
  if (ageMs < DELAYED_THRESHOLD_MS) return 'delayed';
  return 'offline';
}

/** `categories.print_station` ham değeri → efektif mutfak istasyonu (NULL/geçersiz = taban). */
function effectiveStation(rawStation: string | null): string {
  return isKitchenStation(rawStation) ? rawStation : DEFAULT_KITCHEN_STATION;
}

interface AgentRow {
  id: string;
  display_name: string | null;
  device_fingerprint: string;
  declared_kinds: string[] | null;
  last_seen_at: Date | null;
  revoked_at: Date | null;
  /** DB kolonu `TEXT` — liste dışı değer gelebilir, `toRevokeReason` daraltır. */
  revoke_reason: string | null;
  /** ADR-044 K4 — ajanın bildirdiği binary sürümü (gözlem; NULL = bildirmedi). */
  agent_version: string | null;
}

/**
 * ADR-044 K4 — "yazıcı servisi bayat sürümde mi" kuralı, TEK NOKTA.
 *
 * `PRINT_AGENT_EXPECTED_VERSION` **boşsa daima `false`**: operatör bir hedef
 * sürüm beyan etmemişse ekranda uyarı çıkmaz (yanlış alarm üretmeyiz).
 *
 * 🔴 Env doluysa **`NULL` DE BAYAT sayılır** ve bu bilerek böyle: ölçülen arıza
 * sınıfı tam olarak *"ajan eski build'de donmuş"*tu ve eski build sürümü hiç
 * GÖNDERMEZ → `NULL`'ı muaf tutmak rozetin var olma sebebini kaçırırdı.
 * Beklenen sonuç: ADR-044 K7 cutover'ında dalga A ile B arasında henüz
 * güncellenmemiş ajanların **üçü de bayat görünür** — bu geçicidir ve doğrudur.
 *
 * Env **her istekte** okunur (modül yüklenirken değil): operatör değeri
 * değiştirip servisi yeniden başlattığında satır zaten tazelenir, ama testin
 * env'i çevirebilmesi için de okuma istek anında olmalı.
 *
 * ⚪ **İSTİSNA (ADR-044 Amd1 K1): hiç görülmemiş kayıt bayat SAYILMAZ.**
 * `last_seen_at IS NULL` ise o satırın arkasında bir ajan **hiç bağlanmamıştır**
 * — güncellenecek bir şey yoktur ve rozet **asla sönemez**, yani kalıcı yanlış
 * alarm olur (canlıda `bootstrap-initial` kartında görüldü, 2026-11-14).
 *
 * ⚠️ Ölçüt **kilit DEĞİL**, görülmüşlük. Kilitli ama daha önce görülmüş bir
 * yazıcı **bayat kalmaya devam eder**: yukarıdaki satırın niyeti (kilidi
 * açılınca eski sürümle geri gelir, cutover'da kaçırılmamalı) aynen korunur.
 * Donmuş eski build de etkilenmez: o **bağlanır** (`last_seen_at` tazedir),
 * yalnız sürüm göndermez → `NULL` ile bayat kalır, rozetin var olma sebebi.
 */
function isVersionStale(
  agentVersion: string | null,
  lastSeenAt: Date | null,
): boolean {
  if (lastSeenAt === null) return false;
  const expected = (process.env['PRINT_AGENT_EXPECTED_VERSION'] ?? '').trim();
  return expected !== '' && agentVersion !== expected;
}

/**
 * `agents.revoke_reason` (TEXT) → DTO birleşimi.
 *
 * Liste dışı bir değer `'other'`a düşer, `null`a DEĞİL: `null` "gerekçe yok"
 * demek olurdu ve kilitli bir yazıcının gerekçesini kartta sessizce yutardı.
 * Ham metin asla dışarı verilmez — kolona elle SQL ile PII yazılmış olabilir.
 */
function toRevokeReason(raw: string | null): PrinterRevokeReason | null {
  if (raw === null) return null;
  return (PRINTER_REVOKE_REASONS as readonly string[]).includes(raw)
    ? (raw as PrinterRevokeReason)
    : 'other';
}

interface QueueDepthByKind {
  queued: number;
  failed: number;
}

/**
 * Amd4 K2.2 — hedef-seçim listesinin durum rütbesi (sunucu-taraflı, deterministik
 * sıralama). Düşük sayı önce: kullanıcının en muhtemel doğru seçimi üstte.
 */
const STATUS_RANK: Record<PrinterStatus, number> = {
  online: 0,
  delayed: 1,
  offline: 2,
  pending: 3,
  // `revoked_at IS NULL` filtresi yüzünden 'disabled' bu listede OLUŞAMAZ;
  // Record'un tam olması için tanımlıdır (exhaustive map, cast yok).
  disabled: 4,
};

/**
 * Amd4 K2.2 — kullanıcıya gösterilecek yazıcı adı sunucuda çözülür (istemci
 * fallback yapmaz): etiket yoksa cihaz parmak izinin kısa öneki gösterilir ki
 * satır asla boş görünmesin.
 */
function resolveDisplayName(
  displayName: string | null,
  deviceFingerprint: string,
): string {
  const trimmed = displayName?.trim() ?? '';
  if (trimmed.length > 0) return trimmed;
  return deviceFingerprint.slice(0, 12);
}

export function printersRouter(deps: PrintersRouterDeps): ExpressRouter {
  const router = Router();

  /**
   * GET /printers/available — hedef-seçim listesi (ADR-032 Amendment 4, K2.2).
   *
   * "Yazdır" butonundaki hedef yazıcı modalinin tek veri kaynağı. RBAC:
   * `POST /orders/:id/print-bill` ile AYNI küme (`admin/cashier/waiter`) →
   * yeni yetki anahtarı AÇILMAZ, `printer.settings` admin-only kalır (Amd2 K11).
   *
   * Projeksiyon bilinçli olarak DARdır (ad + durum + kasa-yazıcısı ipucu);
   * `deviceFingerprint`/`declaredKinds`/`queueDepths` bu role SIZDIRILMAZ.
   * `revoked_at IS NULL` filtresi: devre dışı yazıcı basamaz, listede yer almaz.
   * `pending` (hiç register olmamış) yazıcı DÖNER — dürüstlük: kullanıcı neden
   * çalışmadığını görsün.
   *
   * ⚠️ Bu rota `/:id` ailesinden ÖNCE mount edilmek ZORUNDA: aksi halde
   * `validateParams(idParamSchema)` "available" string'ini UUID sanıp 400 döner.
   *
   * Audit YAZILMAZ (K2.4) — yazıcı listesini okumak denetlenebilir olay değildir.
   */
  router.get(
    '/available',
    authenticate(deps.accessSecret),
    authorize(['admin', 'cashier', 'waiter']),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const tenantId = req.user!.tenantId;
        const nowMs = Date.now();

        // ADR-041 Amd7 K3 — `agents` force-RLS (mig 064) → tenant context.
        // Sarım eksik kalırsa liste DAİMA boş döner (hata yok, 200) →
        // "Yazdır" modali hiç yazıcı göstermez.
        const rows = await withTenant(deps.db, tenantId, (trx) =>
          trx
            .selectFrom('agents')
            .select([
              'id',
              'display_name',
              'device_fingerprint',
              'declared_kinds',
              'last_seen_at',
              'revoked_at',
            ])
            .where('tenant_id', '=', tenantId)
            .where('revoked_at', 'is', null)
            .execute(),
        );

        const printers: AvailablePrinter[] = rows
          .map((a) => ({
            id: a.id,
            displayName: resolveDisplayName(a.display_name, a.device_fingerprint),
            // Amd2 K10 yardımcısı YENİDEN KULLANILIR (ikinci kopya yasak).
            status: computeStatus(a.last_seen_at, a.revoked_at, nowMs),
            isBillPrinter: (a.declared_kinds ?? []).includes('bill'),
          }))
          .sort((x, y) => {
            if (x.isBillPrinter !== y.isBillPrinter) {
              return x.isBillPrinter ? -1 : 1; // kasa yazıcısı önce
            }
            const rank = STATUS_RANK[x.status] - STATUS_RANK[y.status];
            if (rank !== 0) return rank;
            // Türkçe sıralama (İ/I tuzağı): localeCompare('tr'), lower() DEĞİL.
            return x.displayName.localeCompare(y.displayName, 'tr');
          });

        res.status(200).json({ data: { printers } });
        return;
      } catch (err) {
        return next(err);
      }
    },
  );

  /**
   * GET /printers — yazıcı listesi + durum + kuyruk derinliği + yetim kuyruk.
   *
   * Yanıt: `{ data: { printers: PrinterDto[], orphanKinds: string[] } }`.
   * orphanKinds (K10): işi (queued/failed) olan ama hiçbir ÇEVRİMİÇİ yazıcının
   * beyan etmediği kind'lar — bu ekranın en yüksek operasyonel değeri.
   */
  router.get(
    '/',
    authenticate(deps.accessSecret),
    authorize(['admin']),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const tenantId = req.user!.tenantId;
        const nowMs = Date.now();

        // 1) Yazıcılar (agents) — tenant-scoped, stabil sıra.
        //    ADR-041 Amd7 K3 — `agents` force-RLS (mig 064) → tenant context.
        //    Sarım eksik kalırsa yazıcı yönetim ekranı BOŞ görünür (hata yok,
        //    200) ve orphanKinds hesabı boş agent kümesinden kurulur.
        const agents = (await withTenant(deps.db, tenantId, (trx) =>
          trx
            .selectFrom('agents')
            .select([
              'id',
              'display_name',
              'device_fingerprint',
              'declared_kinds',
              'last_seen_at',
              'revoked_at',
              'revoke_reason',
              'agent_version',
            ])
            .where('tenant_id', '=', tenantId)
            .orderBy('created_at')
            .execute(),
        )) as AgentRow[];

        // 2) Kuyruk derinliği: kind × (queued|failed). queued = queued+retry
        //    (basılmayı bekleyen), failed = son 24 saatte `cancelled` olan iş
        //    (operatör sinyali). ADR-004 Amd15 PR-4: API hiçbir işi `failed`'a
        //    geçirmez (sonuç ucu retry/cancelled yazar) → `failed` saymak çipi
        //    daima 0 bırakıyordu. 24 sa penceresi uyarı şeridiyle (K2) aynı.
        //
        //    Amd4 K5 — HEDEFLİ İŞ (target_agent_id dolu) yalnız HEDEF yazıcının
        //    derinliğine sayılır: aynı kind'ı beyan eden diğer yazıcılar onu
        //    çekemez (claim yüklemi engeller), onların satırında saymak yalan
        //    olurdu. Bu yüzden gruplama hedefi de taşır.
        //
        //    ADR-041 Amd4 — print_jobs RLS: kuyruk derinliği okuması tenant
        //    context altında koşmalı (aksi halde app_tenant fail-closed → her
        //    yazıcı daima 0/0 görünür, operatör tıkanan kuyruğu GÖREMEZ;
        //    sessiz, hata yok). Aynı handler'ın aşağıdaki `catRows` bloğu
        //    F4b'de sarılmıştı, bu blok atlanmıştı — tutarsızlık kapandı.
        const jobRows = await withTenant(deps.db, tenantId, (trx) =>
          sql<{
            kind: string | null;
            target_agent_id: string | null;
            bucket: 'queued' | 'failed';
            cnt: number;
          }>`
          SELECT payload->>'kind' AS kind,
                 target_agent_id,
                 CASE WHEN status = 'cancelled' THEN 'failed' ELSE 'queued' END AS bucket,
                 COUNT(*)::int AS cnt
          FROM print_jobs
          WHERE tenant_id = ${tenantId}
            AND (
              status IN ('queued', 'retry')
              OR (status = 'cancelled' AND updated_at > now() - interval '24 hours')
            )
          GROUP BY 1, 2, 3
        `.execute(trx),
        );

        // 2b) Pinli-bekleyen iş sayısı: yazıcı kilitlenirse YETİM kalacak işler.
        //
        // 🔴 Yukarıdaki `jobRows`'tan TÜRETİLEMEZ — denemek sessizce yanlış
        // sayı verir. İki fark var:
        //   • bucket: `jobRows` `queued|retry|cancelled(24 sa)` çeker; burada gereken
        //     küme `queued|printing|retry`. `printing` dahil (yarı yolda kalan
        //     iş de yetim kalır), `failed` değil (terminal, `purgePrintJobs`
        //     siler → yetim kalmaz).
        //   • `kind IS NULL` satırları: `jobRows` tüketicisi onları atlıyor
        //     (`continue`), ama kind'sız bir iş de pinliyse yetim kalır.
        // Tanım `POST /:id/revoke`'un `orphanedJobs` sorgusuyla BİREBİR aynı
        // olmalı — onay ekranında gösterilen sayı, işlem sonrası dönen sayıyla
        // tutmazsa müdürün güveni kırılır.
        //
        // ADR-041 Amd7 K3 — `print_jobs` force-RLS → tenant context ŞART;
        // sarım eksik kalırsa her yazıcı daima 0 görünür (hata yok, sessiz).
        const pinnedRows = await withTenant(deps.db, tenantId, (trx) =>
          sql<{ target_agent_id: string; cnt: number }>`
          SELECT target_agent_id, COUNT(*)::int AS cnt
          FROM print_jobs
          WHERE tenant_id = ${tenantId}
            AND target_agent_id IS NOT NULL
            AND status IN ('queued', 'printing', 'retry')
          GROUP BY 1
        `.execute(trx),
        );
        const pinnedByAgent = new Map<string, number>();
        for (const r of pinnedRows.rows) {
          pinnedByAgent.set(r.target_agent_id, r.cnt);
        }

        // Hedefsiz işler: kind → derinlik (bugünkü semantik, tüm beyan edenlere).
        const queueByKind = new Map<string, QueueDepthByKind>();
        // Hedefli işler: `${agentId}::${kind}` → derinlik (yalnız o yazıcıya).
        const queueByTarget = new Map<string, QueueDepthByKind>();
        for (const r of jobRows.rows) {
          if (r.kind === null) continue; // kind'sız legacy iş orphan'a atfedilmez
          const map = r.target_agent_id === null ? queueByKind : queueByTarget;
          const key =
            r.target_agent_id === null ? r.kind : `${r.target_agent_id}::${r.kind}`;
          const entry = map.get(key) ?? { queued: 0, failed: 0 };
          entry[r.bucket] += r.cnt;
          map.set(key, entry);
        }

        // 3) Atanmış kategori sayısı: efektif istasyon başına (yalnız mutfağa
        //    giden kategoriler — kitchen_print=true).
        // ADR-041 F4b — categories RLS: raw SQL katalog okuması tenant context
        // altında koşmalı (aksi halde app_tenant fail-closed → assignedCategoryCount
        // sessizce 0). qa escapee bulgusu: raw `FROM categories` selectFrom-grep'i kaçırır.
        // ADR-041 F4b — categories RLS: raw SQL katalog okuması tenant context
        // altında koşmalı (aksi halde app_tenant fail-closed → assignedCategoryCount
        // sessizce 0). qa escapee bulgusu: raw `FROM categories` selectFrom-grep'i kaçırır.
        const catRows = await withTenant(deps.db, tenantId, (trx) =>
          sql<{ station: string | null; cnt: number }>`
            SELECT print_station AS station, COUNT(*)::int AS cnt
            FROM categories
            WHERE tenant_id = ${tenantId}
              AND deleted_at IS NULL
              AND kitchen_print = true
            GROUP BY 1
          `.execute(trx),
        );

        const stationCount = new Map<string, number>();
        for (const r of catRows.rows) {
          const st = effectiveStation(r.station);
          stationCount.set(st, (stationCount.get(st) ?? 0) + r.cnt);
        }

        // 4) Yetim kuyruk: çevrimiçi yazıcıların kapsadığı kind'lar.
        //    Filtresiz (declared_kinds NULL) çevrimiçi yazıcı TÜM kind'ları çeker.
        const onlineAgents = agents.filter(
          (a) =>
            a.revoked_at === null &&
            computeStatus(a.last_seen_at, a.revoked_at, nowMs) === 'online',
        );
        const hasFilterlessOnline = onlineAgents.some(
          (a) => a.declared_kinds === null,
        );
        const coveredKinds = new Set<string>();
        for (const a of onlineAgents) {
          for (const k of a.declared_kinds ?? []) coveredKinds.add(k);
        }
        const orphanKinds = hasFilterlessOnline
          ? []
          : [...queueByKind.keys()]
              .filter((k) => {
                const d = queueByKind.get(k)!;
                // Only WAITING work is orphaned. `failed` now counts terminal
                // cancelled jobs (Amd15 PR-4) — nothing can claim them, so they
                // must not light the orphan strip.
                return d.queued > 0 && !coveredKinds.has(k);
              })
              .sort();

        const printers: PrinterDto[] = agents.map((a) => {
          const status = computeStatus(a.last_seen_at, a.revoked_at, nowMs);
          const declaredKinds = a.declared_kinds;
          // Bu yazıcının mutfak istasyon kind'larına atanmış kategori sayısı.
          const assignedCategoryCount = (declaredKinds ?? [])
            .filter(isKitchenStation)
            .reduce((sum, k) => sum + (stationCount.get(k) ?? 0), 0);
          // Kuyruk derinliği: yazıcının beyan ettiği kind'lar + Amd4 K5 gereği
          // BU yazıcıya HEDEFLENMİŞ işlerin kind'ları (hedef, kind filtresini
          // ezdiği için beyan edilmemiş bir kind da bu yazıcıda bekliyor
          // olabilir — örn. Izgara yazıcısına yönlendirilmiş 'bill').
          const targetedKinds = new Set<string>();
          for (const key of queueByTarget.keys()) {
            const [agentId, kind] = key.split('::');
            if (agentId === a.id && kind !== undefined) targetedKinds.add(kind);
          }
          // Filtresiz çeken ajan ortak kuyruktaki HER türü alır (denetim N-146):
          // işleri onun kartında görünmezse tıkanan kuyruk hiçbir yerde görünmez.
          const pullsEverything =
            declaredKinds === null && a.last_seen_at !== null && a.revoked_at === null;
          const depthKinds = [
            ...new Set([
              ...(pullsEverything ? queueByKind.keys() : (declaredKinds ?? [])),
              ...targetedKinds,
            ]),
          ];
          const queueDepths: PrinterQueueDepth[] = depthKinds.map((k) => {
            const shared = pullsEverything || (declaredKinds?.includes(k) ?? false);
            const base = shared
              ? (queueByKind.get(k) ?? { queued: 0, failed: 0 })
              : { queued: 0, failed: 0 };
            const targeted = queueByTarget.get(`${a.id}::${k}`) ?? {
              queued: 0,
              failed: 0,
            };
            return {
              kind: k,
              queued: base.queued + targeted.queued,
              failed: base.failed + targeted.failed,
            };
          });
          return {
            id: a.id,
            displayName: a.display_name,
            deviceFingerprint: a.device_fingerprint,
            declaredKinds,
            lastSeenAt: a.last_seen_at?.toISOString() ?? null,
            revokedAt: a.revoked_at?.toISOString() ?? null,
            // Kilit açıkken gerekçe taşınmaz: `unrevoke` ikisini de NULL'lar,
            // ama elle SQL ile revoked_at silinip reason bırakılmış olabilir.
            revokeReason:
              a.revoked_at === null ? null : toRevokeReason(a.revoke_reason),
            status,
            // "filtresiz çekiyor" uyarısı: kind bildirmemiş ama en az bir kez
            // görülmüş yazıcı (henüz-register-olmamış pending YANLIŞ pozitif olmasın).
            filterless: declaredKinds === null && a.last_seen_at !== null,
            assignedCategoryCount,
            queueDepths,
            pinnedPendingJobs: pinnedByAgent.get(a.id) ?? 0,
            // ADR-044 K4 — salt gözlem. Kilitli (`revokedAt` dolu) yazıcıda da
            // AYNI kural koşar: özel dal yok (kilitli bir yazıcının eski
            // sürümde kalması cutover'da gözden kaçmaması gereken bilgidir).
            // ADR-044 Amd1 K1 — tek istisna `last_seen_at IS NULL`: arkasında
            // ajan olmayan kayıtta rozet asla sönemez. Kilit ölçüt DEĞİL.
            agentVersion: a.agent_version,
            versionStale: isVersionStale(a.agent_version, a.last_seen_at),
          };
        });

        res.status(200).json({ data: { printers, orphanKinds } });
        return;
      } catch (err) {
        return next(err);
      }
    },
  );

  /**
   * PATCH /printers/:id — istasyon etiketini (display_name) düzenle (Dilim A).
   * 404 PRINTER_NOT_FOUND yoksa/cross-tenant. Audit: printer.updated (K11).
   */
  router.patch(
    '/:id',
    authenticate(deps.accessSecret),
    authorize(['admin']),
    validateParams(idParamSchema),
    validateBody(PrinterUpdateRequestSchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const tenantId = req.user!.tenantId;
        const printerId = req.params.id as string;
        const { displayName } = req.body as PrinterUpdateRequest;

        // ADR-041 Amd5 — audit_logs RLS: bu blok düz `.transaction()` açıyordu,
        // yani `trx` executor'ı GUC context'i TAŞIMIYORDU (yüzeysel taramada
        // "sarılı" görünen sinsi sınıf). Aynı tx'teki audit INSERT'i context
        // olmadan WITH CHECK ihlali → 500. ⚠️ ADR-041 Amd7 (F4e-1) ile GÜNCEL:
        // `agents` artık force-RLS'tir (mig 064) → bu bloğun `agents`
        // okuması/yazması o RLS'e de TABİDİR; sarım (Amd5'te audit için
        // yapılmıştı) bu faz için hazır durumda bulundu, yeniden sarılmadı.
        const updated = await withTenant(deps.db, tenantId, async (trx) => {
          const existing = await trx
            .selectFrom('agents')
            .select(['id', 'display_name'])
            .where('id', '=', printerId)
            .where('tenant_id', '=', tenantId)
            .executeTakeFirst();
          if (existing === undefined) {
            throw domainError('PRINTER_NOT_FOUND', 404);
          }

          await trx
            .updateTable('agents')
            .set({ display_name: displayName })
            .where('id', '=', printerId)
            .where('tenant_id', '=', tenantId)
            .execute();

          // Audit — display_name = equipment label (PII değil; K11).
          await writeAudit(trx, {
            tenantId,
            eventType: 'printer.updated',
            actorUserId: req.user!.userId,
            entityType: 'printer',
            entityId: printerId,
            rawPayload: {
              printer_id: printerId,
              changed_fields: ['display_name'],
              display_name_before: existing.display_name,
              display_name_after: displayName,
            },
          });

          return { id: printerId, displayName };
        });

        res.status(200).json({ data: { printer: updated } });
        return;
      } catch (err) {
        return next(err);
      }
    },
  );

  /**
   * POST /printers/:id/revoke — ajanı **kilitle** (ADR-004 Amendment 14 K1).
   *
   * NEDEN VARDI YOKTU: `agents.revoked_at` kod tabanında **her yerde
   * okunuyordu** (`WHERE revoked_at IS NULL`) ama **SET eden tek satır kod
   * yoktu** — yani bir yazıcı PC'si ele geçse onu kilitlemenin yolu prod'da
   * elle SQL çalıştırmaktan başka bir şey değildi. DD raporunun "agent revoke
   * bypass" maddesi doğrulanırken ortaya çıktı.
   *
   * ETKİSİ ANINDA: `middleware/print-agent-auth.ts` her istekte
   * `agents WHERE id=$sub AND tenant_id=$tid AND revoked_at IS NULL`
   * doğruluyor → iptal edilen ajanın **mevcut JWT'si bir sonraki istekte
   * ölür**. Kimlik modeli değişmiyor (ADR-004: per-tenant kayıt sırrı +
   * per-device JWT); bu uç yalnız eksik olan **iptal düğmesini** ekliyor.
   *
   * ⚠️ TEK BAŞINA MUTLAK DEĞİL: ortak kayıt sırrı geçerli kaldığı için iptal
   * edilen cihaz **yeni bir `device_fingerprint`** ile tekrar kaydolmayı
   * deneyebilir. Amd14 K2 bunu `/print/v1/agent/register` tarafında engeller;
   * mutlak kilitleme için gereken **kayıt anahtarı rotasyonu** ise ayrı bir
   * amendment (K3).
   *
   * İdempotent DEĞİL: zaten iptal edilmişse **409 PRINTER_ALREADY_REVOKED**.
   * Sessiz 200 yöneticiye "ben kapattım" yanılgısı verirdi.
   *
   * 404 `PRINTER_NOT_FOUND` yoksa/cross-tenant (enumeration sızmaz).
   * Audit: `printer.revoked`. `reason` ekipman-düzeyi metin, PII değil (K11).
   */
  router.post(
    '/:id/revoke',
    authenticate(deps.accessSecret, { allowWhenLocked: true }), // ADR-053 K3.3 Amd (2026-11-30): revoking a leaked print-agent key is account security
    authorize(['admin']),
    validateParams(idParamSchema),
    validateBody(PrinterRevokeRequestSchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const tenantId = req.user!.tenantId;
        const printerId = req.params.id as string;
        const { reason } = req.body as PrinterRevokeRequest;

        // ⚠️ `agents` force-RLS (mig 064) → `withTenant` ŞART. Context'siz
        // koşulsa UPDATE hata fırlatmaz, `rowCount=0` ile SESSİZCE geçer ve
        // iptal "başarılı" görünüp hiçbir şeyi kilitlemezdi.
        const revoked = await withTenant(deps.db, tenantId, async (trx) => {
          const existing = await trx
            .selectFrom('agents')
            .select(['id', 'display_name', 'revoked_at'])
            .where('id', '=', printerId)
            .where('tenant_id', '=', tenantId)
            .executeTakeFirst();
          if (existing === undefined) {
            throw domainError('PRINTER_NOT_FOUND', 404);
          }
          if (existing.revoked_at !== null) {
            throw domainError('PRINTER_ALREADY_REVOKED', 409);
          }

          const revokedAt = new Date();
          await trx
            .updateTable('agents')
            .set({ revoked_at: revokedAt, revoke_reason: reason })
            .where('id', '=', printerId)
            .where('tenant_id', '=', tenantId)
            .execute();

          // ⚠️ YETİM İŞ UYARISI (S142 güvenlik kapısı 🟡): bu yazıcıya
          // AÇIKÇA hedeflenmiş (`target_agent_id`) ve henüz terminal olmayan
          // işler, iptalden sonra **hiçbir ajana gitmez** — `/jobs/next`
          // yüklemi hedefli işi yalnız hedefine verir, *reclaim dahil*
          // (`print-jobs.ts` §claim yorumu). İptalli ajan da auth olamaz →
          // iş sonsuza dek `queued` kalır ve `purgePrintJobs` yalnız terminal
          // satırları sildiği için **adisyon sessizce hiç basılmaz**.
          //
          // 🔑 Neden otomatik `target_agent_id = NULL` YAPMIYORUZ: claim
          // yükleminin kendi yorumu *"sessizce yanlış yazıcıyla basılan fiş,
          // geç basılandan kötüdür"* diyor — hedefi ezmek BELGELENMİŞ bir
          // kararı ADR'siz tersine çevirmek olurdu. Bunun yerine sayıyı
          // yanıtta **görünür** kılıyoruz: yönetici ya işi bekletir, ya
          // yazıcıyı geri açar (`/unrevoke`), ya da bilinçli karar verir.
          const orphan = await trx
            .selectFrom('print_jobs')
            .select(({ fn }) => fn.countAll<string>().as('count'))
            .where('tenant_id', '=', tenantId)
            .where('target_agent_id', '=', printerId)
            // Bekleyen = terminal OLMAYAN. Terminal kümesi projenin kendi
            // tanımı: `cron/ttl-cleanup.ts` §purgePrintJobs → terminal
            // (success/failed/cancelled); `queued`/`printing`/`retry` ASLA
            // silinmez, yani yetim kalırsa sonsuza dek durur.
            .where('status', 'in', ['queued', 'printing', 'retry'])
            .executeTakeFirst();
          const orphanedJobs = Number(orphan?.count ?? 0);

          await writeAudit(trx, {
            tenantId,
            eventType: 'printer.revoked',
            actorUserId: req.user!.userId,
            entityType: 'printer',
            entityId: printerId,
            rawPayload: {
              printer_id: printerId,
              display_name: existing.display_name,
              revoke_reason: reason,
            },
          });

          return {
            id: printerId,
            displayName: existing.display_name,
            revokedAt: revokedAt.toISOString(),
            orphanedJobs,
          };
        });

        res.status(200).json({ data: { printer: revoked } });
        return;
      } catch (err) {
        return next(err);
      }
    },
  );

  /**
   * POST /printers/:id/unrevoke — iptali **geri al** (ADR-004 Amd14 K1).
   *
   * NEDEN VAR: iptal **yıkıcı ve tek yönlü** bir aksiyondu. S142 güvenlik
   * kapısı şunu işaretledi: yanlışlıkla iptal edilen **tek kasa yazıcısı**
   * ancak prod'da elle SQL ile kurtarılabilirdi — yani Amd14'ün kendi
   * gerekçesi ("elle SQL kötü") kendi eklediği aksiyonda tersine işliyordu.
   *
   * Yan etkisi: iptal sırasında yetim kalan hedefli işler (revoke yanıtındaki
   * `orphanedJobs`) ajan geri açılınca **kendiliğinden akar** — hedef yeniden
   * auth olabildiği için `/jobs/next` onları tekrar verir. Yani bu uç aynı
   * zamanda yetim-iş kurtarma yoludur.
   *
   * 409 `PRINTER_NOT_REVOKED` zaten aktifse (idempotent değil; "geri aldım"
   * yanılgısı üretmemek için — revoke ucuyla simetrik).
   */
  router.post(
    '/:id/unrevoke',
    authenticate(deps.accessSecret),
    authorize(['admin']),
    validateParams(idParamSchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const tenantId = req.user!.tenantId;
        const printerId = req.params.id as string;

        const restored = await withTenant(deps.db, tenantId, async (trx) => {
          const existing = await trx
            .selectFrom('agents')
            .select(['id', 'display_name', 'revoked_at', 'revoke_reason'])
            .where('id', '=', printerId)
            .where('tenant_id', '=', tenantId)
            .executeTakeFirst();
          if (existing === undefined) {
            throw domainError('PRINTER_NOT_FOUND', 404);
          }
          if (existing.revoked_at === null) {
            throw domainError('PRINTER_NOT_REVOKED', 409);
          }

          await trx
            .updateTable('agents')
            .set({ revoked_at: null, revoke_reason: null })
            .where('id', '=', printerId)
            .where('tenant_id', '=', tenantId)
            .execute();

          await writeAudit(trx, {
            tenantId,
            eventType: 'printer.unrevoked',
            actorUserId: req.user!.userId,
            entityType: 'printer',
            entityId: printerId,
            rawPayload: {
              printer_id: printerId,
              display_name: existing.display_name,
              // İptal gerekçesi sabit listeden gelir (PII değil) — hangi
              // gerekçeyle kapatılmış olanın geri açıldığı iz için değerli.
              previous_revoke_reason: existing.revoke_reason,
            },
          });

          return { id: printerId, displayName: existing.display_name };
        });

        res.status(200).json({ data: { printer: restored } });
        return;
      } catch (err) {
        return next(err);
      }
    },
  );

  /**
   * DELETE /printers/:id — HİÇ KULLANILMAMIŞ kaydı kaldır (ADR-044 Amd1 K2).
   *
   * NEDEN VAR: silme özelliği hiç yazılmamıştı. Her yeni işletme kurulumda bir
   * `bootstrap-initial` satırıyla doğuyor (`scripts/bootstrap-prod.ts`) ve o
   * satır kullanılmasa bile ekranda **kalıcı, kaldırılamaz** bir kart olarak
   * duruyordu. Tek restoranda pürüz; müşteriye satılan üründe her müşterinin
   * ilk gününde görünen bir kusur.
   *
   * 🔴 **ÜÇ KOŞULUN ÜÇÜ BİRDEN** sağlanmazsa 409 — kapı bilerek dar:
   *  1. `revoked_at IS NOT NULL` — kilitli olmayan satır **anahtar zincirinde**
   *     olabilir (gerçek ajan ilk kaydında `api_key_hash`'i bootstrap satırından
   *     kopyalar). Canlı ölçüm 2026-11-14: `demo` tenant'ının satırı kilitli
   *     DEĞİL → bu kural onu bilerek dışarıda bırakır, silinseydi o işletmenin
   *     ajan kaydı kırılırdı.
   *  2. `last_seen_at IS NULL` — bir kez bile bağlanmış satır işletme geçmişidir.
   *  3. Ona hedeflenmiş **hiç** `print_jobs` satırı yok.
   *
   * Veri güvenliği ölçüldü: `print_jobs.target_agent_id` **ON DELETE SET NULL**
   * → baskı geçmişi silinmez. Yine de 3. koşul duruyor: geçmişi olan bir
   * yazıcının kartını kaldırmak, o geçmişi **okunamaz** hale getirirdi.
   *
   * Geri alma YOK (kilitle/kilidi aç simetrisi burada bilerek kırıldı — "geri
   * al" eklemek silmeyi anlamsızlaştırırdı). Gerçek geri dönüş: yedekten
   * restore, `docs/ops/backup-strategy.md`. Kapı yalnız hiç kullanılmamış kaydı
   * geçirdiği için kaybolan operasyonel bilgi yoktur.
   *
   * ⚠️ `agents` force-RLS (mig 064) → `withTenant` ŞART. Context'siz DELETE
   * hata FIRLATMAZ, `rowCount=0` ile sessizce geçer ve "sildim" yanılgısı üretir.
   */
  router.delete(
    '/:id',
    authenticate(deps.accessSecret),
    authorize(['admin']),
    validateParams(idParamSchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const tenantId = req.user!.tenantId;
        const printerId = req.params.id as string;

        const removed = await withTenant(deps.db, tenantId, async (trx) => {
          // 🔒 `FOR UPDATE` — iş-sayımı koşulunu (3.) yarışa karşı koruyan
          // TEK şey bu kilit. `print_jobs` eklemesi FK kontrolünde bu satıra
          // `FOR KEY SHARE` alır ve ikisi çakışır:
          //  - ekleme önce geldiyse kilit onun commit'ini bekler; aşağıdaki
          //    sayım (READ COMMITTED, yeni ifade = yeni snapshot) işi GÖRÜR → 409.
          //  - silme önce geldiyse ekleme bizim commit'imizi bekler, satır
          //    gitmiş olur → FK ihlali; hedefli iş SESSİZCE hedefsizleşmez.
          // Kilitsiz hâlde `ON DELETE SET NULL` (mig 052) sayım ile silme
          // arasında eklenen işin hedefini silip başka yazıcıya basılmasına
          // yol açardı. (`orders.ts` doğrulama ile eklemeyi ayrı
          // transaction'larda yaptığı için bu pencere gerçek.)
          const existing = await trx
            .selectFrom('agents')
            .select([
              'id',
              'display_name',
              'device_fingerprint',
              'revoked_at',
              'last_seen_at',
            ])
            .where('id', '=', printerId)
            .where('tenant_id', '=', tenantId)
            .forUpdate()
            .executeTakeFirst();
          if (existing === undefined) {
            throw domainError('PRINTER_NOT_FOUND', 404);
          }
          if (existing.revoked_at === null || existing.last_seen_at !== null) {
            throw domainError('PRINTER_NOT_REMOVABLE', 409);
          }

          const jobs = await trx
            .selectFrom('print_jobs')
            .select((eb) => eb.fn.countAll().as('count'))
            .where('tenant_id', '=', tenantId)
            .where('target_agent_id', '=', printerId)
            .executeTakeFirst();
          if (Number(jobs?.count ?? 0) > 0) {
            throw domainError('PRINTER_NOT_REMOVABLE', 409);
          }

          // Denetim izi satırdan ÖNCE yazılır: satır silindikten sonra
          // `display_name` / `device_fingerprint` başka hiçbir yerden okunamaz.
          await writeAudit(trx, {
            tenantId,
            eventType: 'printer.removed',
            actorUserId: req.user!.userId,
            entityType: 'printer',
            entityId: printerId,
            rawPayload: {
              printer_id: printerId,
              display_name: existing.display_name,
              device_fingerprint: existing.device_fingerprint,
            },
          });

          // Kapının ilk iki koşulu DELETE'te de tekrar edilir: yukarıdaki
          // kilit `/unrevoke`'u zaten bekletir, bu WHERE ikinci emniyet.
          // 0 satır → kapı geçilmedi; transaction geri sarılır, denetim izi
          // de onunla gider.
          const deleted = await trx
            .deleteFrom('agents')
            .where('id', '=', printerId)
            .where('tenant_id', '=', tenantId)
            .where('revoked_at', 'is not', null)
            .where('last_seen_at', 'is', null)
            .executeTakeFirst();
          if (Number(deleted.numDeletedRows) !== 1) {
            throw domainError('PRINTER_NOT_REMOVABLE', 409);
          }

          return {
            id: printerId,
            displayName: existing.display_name,
          };
        });

        res.status(200).json({ data: { printer: removed } });
        return;
      } catch (err) {
        return next(err);
      }
    },
  );

  /**
   * PUT /printers/:id/categories — istasyon atama paneli (Dilim B, K3).
   *
   * `categoryIds` = `stationKind` istasyonuna basacak kategorilerin TAM
   * listesi. İstasyon-kapsamlı diff (tek transaction):
   *   - ADD    : listedeki + şu an bu istasyonda OLMAYAN → print_station=stationKind
   *   - REMOVE : şu an bu istasyonda olan + listede OLMAYAN → print_station=NULL
   *              (taban istasyona = FIRIN döner). Diğer istasyonların
   *              kategorilerine DOKUNULMAZ.
   * Eşleme YALNIZ UUID iledir (ad/ILIKE/lower YASAK — Türkçe İ/I tuzağı).
   * Yalnız `kitchen_print=true` kategoriler atanabilir; aksi 409. Audit:
   * printer.categories_assigned (K11) — yalnız gerçek değişiklik varsa.
   */
  router.put(
    '/:id/categories',
    authenticate(deps.accessSecret),
    authorize(['admin']),
    validateParams(idParamSchema),
    validateBody(PrinterCategoriesAssignRequestSchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const tenantId = req.user!.tenantId;
        const printerId = req.params.id as string;
        const { stationKind, categoryIds } =
          req.body as PrinterCategoriesAssignRequest;
        const uniqueIds = [...new Set(categoryIds)];

        const result = await withTenant(deps.db, tenantId, async (trx) => {
          // 1) Yazıcı var mı (tenant-scoped) — 404 + audit aktör bağlamı.
          const printer = await trx
            .selectFrom('agents')
            .select(['id', 'declared_kinds'])
            .where('id', '=', printerId)
            .where('tenant_id', '=', tenantId)
            .executeTakeFirst();
          if (printer === undefined) {
            throw domainError('PRINTER_NOT_FOUND', 404);
          }

          // İstasyon gerçekten BU yazıcıya mı ait? UI kısıtlıyor, uç
          // kısıtlamıyordu: kasa yazıcısının id'siyle stationKind:'grill'
          // kabul ediliyor, audit'e entity_id=<kasa yazıcısı> +
          // station_kind=grill yazılıyordu → yanıltıcı denetim izi.
          // declared_kinds NULL ise (bekleyen ya da filtresiz yazıcı) kapı
          // AÇIK kalır — K2 gereği bu alan gözlemdir, otorite değil.
          if (
            printer.declared_kinds !== null &&
            !printer.declared_kinds.includes(stationKind)
          ) {
            throw domainError('PRINTER_STATION_MISMATCH', 409);
          }

          // 2) İstenen kategoriler: var mı + mutfağa gidiyor mu (kitchen_print).
          if (uniqueIds.length > 0) {
            const requested = await trx
              .selectFrom('categories')
              .select(['id', 'kitchen_print'])
              .where('tenant_id', '=', tenantId)
              .where('deleted_at', 'is', null)
              .where('id', 'in', uniqueIds)
              .execute();
            if (requested.length !== uniqueIds.length) {
              // Eksik/cross-tenant kategori — enumeration sızdırmadan 404.
              throw domainError('MENU_CATEGORY_NOT_FOUND', 404);
            }
            if (requested.some((c) => !c.kitchen_print)) {
              throw domainError('PRINTER_CATEGORY_NOT_KITCHEN', 409);
            }
          }

          // 3a) REMOVE: bu istasyonda olan ama listede olmayan → NULL (taban).
          // `kitchen_print=true` filtresi ADD dalıyla simetriktir: mutfağa
          // gitmeyen bir kategori panelde zaten seçilemiyor, dolayısıyla
          // "listede yok" olması kullanıcı kararı değildir — filtresiz REMOVE
          // onun bayat `print_station` değerini sessizce sıfırlar ve bunu
          // audit'e gerçek bir değişiklikmiş gibi yazardı.
          let removeQuery = trx
            .updateTable('categories')
            .set({ print_station: null })
            .where('tenant_id', '=', tenantId)
            .where('deleted_at', 'is', null)
            .where('kitchen_print', '=', true)
            .where('print_station', '=', stationKind);
          if (uniqueIds.length > 0) {
            removeQuery = removeQuery.where('id', 'not in', uniqueIds);
          }
          const removed = await removeQuery.returning('id').execute();

          // 3b) ADD: listedeki + bu istasyonda OLMAYAN (NULL veya farklı) →
          //     stationKind. Yalnız kitchen_print=true (2. adımda garanti).
          let added: { id: string }[] = [];
          if (uniqueIds.length > 0) {
            added = await trx
              .updateTable('categories')
              .set({ print_station: stationKind })
              .where('tenant_id', '=', tenantId)
              .where('deleted_at', 'is', null)
              .where('kitchen_print', '=', true)
              .where('id', 'in', uniqueIds)
              .where((eb) =>
                eb.or([
                  eb('print_station', 'is', null),
                  eb('print_station', '!=', stationKind),
                ]),
              )
              .returning('id')
              .execute();
          }

          const addedIds = added.map((r) => r.id);
          const removedIds = removed.map((r) => r.id);

          // 4) Audit — yalnız gerçek değişiklik varsa (no-op kaydı yaratma).
          if (addedIds.length > 0 || removedIds.length > 0) {
            await writeAudit(trx, {
              tenantId,
              eventType: 'printer.categories_assigned',
              actorUserId: req.user!.userId,
              entityType: 'printer',
              entityId: printerId,
              rawPayload: {
                printer_id: printerId,
                station_kind: stationKind,
                added_category_ids: addedIds,
                removed_category_ids: removedIds,
                added_count: addedIds.length,
                removed_count: removedIds.length,
              },
            });
          }

          return { addedCount: addedIds.length, removedCount: removedIds.length };
        });

        res.status(200).json({
          data: {
            assignment: {
              stationKind,
              addedCount: result.addedCount,
              removedCount: result.removedCount,
            },
          },
        });
        return;
      } catch (err) {
        return next(err);
      }
    },
  );

  return router;
}
