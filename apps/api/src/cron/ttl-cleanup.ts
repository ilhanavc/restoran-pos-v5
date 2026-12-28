/**
 * ADR-002 §13 — TTL cleanup cron.
 *
 * Audit log retention 2 yıl, call_logs retention 30 gün (KVKK §13.2.A),
 * print_jobs retention 30 gün (ADR-004 Amd5 — paket mutfak fişi payload'ı
 * müşteri PII'si taşır; security-reviewer KVKK aksiyonu), refresh_tokens
 * retention 37 gün (migration 002:16'da BEYAN EDİLMİŞ, S136'da uygulandı —
 * satırlar `ip_address`/`user_agent`/`device_label` tutar, IP KVKK'da kişisel
 * veridir).
 * Her gece 03:30 Europe/Istanbul'da dört bağımsız task koşar:
 *   - purgeAuditLogs   → audit_logs  WHERE created_at  < now() - 2 years
 *   - purgeCallLogs    → call_logs   WHERE received_at < now() - 30 days
 *   - purgePrintJobs   → print_jobs  WHERE status terminal (success/failed/
 *                        cancelled) AND updated_at < now() - 30 days
 *                        (queued/printing/retry ASLA silinmez — iş kaybı olmaz)
 *   - purgeRefreshTokens → refresh_tokens WHERE expires_at < now() - 7 days
 *                        (30 gün sliding TTL + 7 gün pay = beyan edilen 37 gün)
 *                        ⚠️ TEK İSTİSNA: bu task satır SİLMEZ, PII kolonlarını
 *                        NULL'lar (anonimleştirme). Gerekçe aşağıda.
 *   - purgeEmailDeliveries → email_deliveries WHERE created_at < now() - 90 days
 *                        (ADR-056 K3.2; platform tablosu, tenant-loop yok)
 *   - ADR-055 kayıt tabloları (platform, tenant-loop yok): purgeSignupRequests
 *                        (expires_at geçmiş başvuru) · purgeSignupInvites (süresi
 *                        dolmuş kullanılmamış + 24 ayı geçmiş kullanılmış davet) ·
 *                        anonymizeSignupFingerprintIps (ip_hmac 30 günde NULL) ·
 *                        purgeSignupFingerprints (24 ayda satır silinir)
 *   - purgeAccountLinkTokens → account_link_tokens WHERE expires_at geçmiş (ADR-061)
 *   - purgeLoginChallenges → login_challenges 24 saatten eski · purgeTrustedDevices →
 *                        trusted_devices WHERE expires_at geçmiş (ADR-062)
 *   - purgePlatformOrderContacts → platform_orders 30 günden eski siparişin müşteri bilgisi
 *                        ve notları boşaltılır, satır ve tutarlar kalır (ADR-067 K9)
 *   - purgePlatform    → platform_purge(): olaylar 2 yıl, başarısız giriş sayaçları
 *                        90 gün, biten oturumlar (ADR-065 K8; ekran kapalıyken de koşar)
 *
 * Tasarım kuralları (§13.2):
 *   - Tenant döngüsü: her tenant'a ayrı DELETE (cross-tenant impact yok).
 *   - Batch: LIMIT 10000 — büyük tablo'da tek DELETE lock yığmasın.
 *   - Advisory lock: çakışan node'lar varsa ikinci instance silent exit.
 *   - Self-audit: her task tamamlanınca tek `audit.purge` event (§13.4).
 *   - audit_logs ek pass: tenant_id IS NULL (system-actor satırlar).
 *   - call_logs/print_jobs: yalnız tenant-loop (system-actor yok).
 */
import cron, { type ScheduledTask } from 'node-cron';
import type { Pool } from 'pg';
import type { Kysely } from 'kysely';
import { sql } from 'kysely';
import { purgePlatformContacts, withTenant, type DB } from '@restoran-pos/db';
import { CRON_LOCK_IDS } from '@restoran-pos/shared-domain';
import { writeAudit } from '../audit/writeAudit.js';
import { logger } from '../logger.js';
import { captureError } from '../observability/sentry.js';

/**
 * Denetim N-117 — bir işletmede temizlik başarısız olurken diğerleri bitince
 * gözetim görevi sağlıklı görür: her hata ayrıca alarm kanalına gider.
 */
function reportFailure(fields: { err: unknown } & Record<string, unknown>, message: string): void {
  logger.error(fields, message);
  captureError(fields.err);
}

const BATCH_LIMIT = 10_000;
const SCHEDULE_EXPR = '0 30 3 * * *';
const TIMEZONE = 'Europe/Istanbul';

const AUDIT_LOG_RETENTION_DAYS = 365 * 2; // 2 yıl
const CALL_LOG_RETENTION_DAYS = 30;
// ADR-004 Amd5 — payload.bytesBase64 paket fişinde müşteri PII'si taşır (KVKK).
const PRINT_JOB_RETENTION_DAYS = 30;
// ADR-067 K9 — name, phone, address and notes of a delivery platform's order.
export const PLATFORM_CONTACT_RETENTION_DAYS = 30;
// ADR-056 K3.2 — PII-free email delivery ledger.
const EMAIL_DELIVERY_RETENTION_DAYS = 90;
/**
 * `refresh_tokens` retention payı — cutoff `expires_at` ÜZERİNDEN ölçülür,
 * `issued_at` üzerinden DEĞİL.
 *
 * Migration `002_add_refresh_tokens.sql:16` KVKK notu "max 37 gün retention"
 * beyan ediyordu ama hiçbir çağıranı olmadığı için hiç uygulanmamıştı. Yeni bir
 * süre İCAT EDİLMEDİ, beyan edilen süre uygulandı: refresh TTL 30 gün (sliding,
 * `auth/refresh.ts:13` `THIRTY_DAYS_MS`) + 7 gün pay = **37 gün**. `expires_at`
 * zaten `issued_at + 30 gün` olduğu için tek yüklem yeterlidir ve hem süresi
 * dolmuşları hem revoke edilmişleri kapsar (revoke edilen satırın `expires_at`'i
 * değişmez, yani en geç 30 günde o da yaşlanır).
 *
 * 🔴 NEDEN SİLME DEĞİL ANONİMLEŞTİRME — bu yorumun İLK HÂLİ YANLIŞTI.
 *
 * İlk yazımda burada "silme reuse-detection'a zarar vermez, çünkü expire olmuş
 * bir ailede iptal edilecek canlı token kalmamıştır" deniyordu. Güvenlik
 * denetimi bu öncülü **çürüttü**: TTL **sliding** olduğu için uzun ömürlü bir
 * ailenin 37 günü aşmış bir atası varken ailenin head'i pekâlâ CANLI olur
 * (her gün kullanılan bir cihaz Temmuz'dan beri aynı aileyi yeniliyor). O eski
 * ata satır silinirse ve o token çalınıp sunulursa davranış şöyle ayrışır:
 *   • satır DURUYORSA → `findByTokenHash` bulur, `revoked_at` yaşı grace
 *     penceresinin üstündedir → `revokeFamilyAll('reuse_detected')` koşar:
 *     **canlı oturum kapanır** + `logger.warn` izi düşer (containment).
 *   • satır SİLİNMİŞSE → bulunamaz → `AUTH_REFRESH_INVALID`: **canlı oturum
 *     devam eder ve hiçbir iz kalmaz** (containment + telemetri KAYBI).
 * Erişim etkisi iki durumda da aynıdır (token zaten expire → 401); kaybolan şey
 * erişim engeli değil, **sınırlama ve görünürlük**tür.
 *
 * Bu yüzden ürün sahibi kararı: **anonimleştir, silme.** `ip_address`,
 * `user_agent`, `device_label` NULL'lanır (KVKK m.7 yükümlülüğü anonimleştirme
 * ile karşılanır — ADR-003 §8.3 emsali: müşteri silme yerine anonimleştirme);
 * `token_hash` + `family_id` + `revoked_at` + `revoked_reason` **süresiz** kalır
 * → reuse-detection hiç kör kalmaz. GRANT tarafı: migration 067, yalnız bu üç
 * kolonda UPDATE (kolon-seviyesi, bilinçli daraltma).
 *
 * 🔎 Grace penceresi **10 dk DEĞİL** (ilk yorumdaki ikinci olgusal hata):
 * varsayılan **60 sn**, tavan **5 dk** (`config/authConfig.ts:10,13` —
 * `DEFAULT_REFRESH_GRACE_MS` / `MAX_REFRESH_GRACE_MS`). 10 dk olan
 * `GRACE_ABUSE_WINDOW_MS`'tir, o da ayrı bir şeyi sayar (grace kurtarma
 * sayısının tavanı). Pencere ne kadar kısa olursa 37 gün önceki bir satırın
 * yaşı grace'in o kadar üstünde olur → yukarıdaki `reuse_detected` yolu
 * **kesin**dir, sınırda bir durum değil.
 */
const REFRESH_TOKEN_GRACE_DAYS = 7;

/**
 * Watchdog'un "yapacak iş var mıydı" oracle'ı bu sabiti kullanır
 * (`cron/retention-watchdog.ts`). Export edilmesi bilinçli: iki yerde elle
 * yazılan `7` birbirinden sessizce ayrışabilirdi ve o ayrışma yanlış alarm
 * (veya alarmın hiç çalmaması) olarak görünürdü.
 */
export { REFRESH_TOKEN_GRACE_DAYS };

export interface TtlCleanupDeps {
  pool: Pool;
  db: Kysely<DB>;
}

/**
 * Try to acquire a session-level advisory lock. Returns null if lock failed
 * (another instance running) — caller must silent-exit.
 *
 * Lock holder = pool client. Caller MUST release via `releaseLock(client, id)`
 * in `finally`. Released-or-throw kuralı: client.release() finally'de.
 */
export async function tryAcquireLock(
  pool: Pool,
  lockId: bigint,
): Promise<{ release: () => Promise<void> } | null> {
  const client = await pool.connect();
  try {
    const res = await client.query<{ acquired: boolean }>(
      'SELECT pg_try_advisory_lock($1) AS acquired',
      [lockId.toString()],
    );
    if (res.rows[0]?.acquired !== true) {
      client.release();
      return null;
    }
    return {
      release: async () => {
        try {
          await client.query('SELECT pg_advisory_unlock($1)', [
            lockId.toString(),
          ]);
        } finally {
          client.release();
        }
      },
    };
  } catch (err) {
    client.release();
    throw err;
  }
}

interface BatchOutcome {
  deleted: number;
  batches: number;
}

/**
 * audit_logs için batch DELETE — bir tenant scope'u (tenantId NULL ise
 * system-actor satırlar).
 */
async function batchDeleteAuditLogs(
  db: Kysely<DB>,
  tenantId: string | null,
  cutoffIso: string,
): Promise<BatchOutcome> {
  let deleted = 0;
  let batches = 0;
  // Loop until affected_rows < BATCH_LIMIT.
  // CTE pattern: DELETE ... WHERE id IN (SELECT id ... LIMIT N).
  for (;;) {
    const result = await sql<{ deleted_id: string }>`
      WITH victims AS (
        SELECT id
          FROM audit_logs
         WHERE created_at < ${cutoffIso}::timestamptz
           AND ${tenantId === null ? sql`tenant_id IS NULL` : sql`tenant_id = ${tenantId}::uuid`}
         LIMIT ${BATCH_LIMIT}
      )
      DELETE FROM audit_logs
       USING victims
       WHERE audit_logs.id = victims.id
       RETURNING audit_logs.id AS deleted_id
    `.execute(db);
    const affected = result.rows.length;
    deleted += affected;
    batches += 1;
    if (affected < BATCH_LIMIT) break;
  }
  return { deleted, batches };
}

async function batchDeleteCallLogs(
  db: Kysely<DB>,
  tenantId: string,
  cutoffIso: string,
): Promise<BatchOutcome> {
  let deleted = 0;
  let batches = 0;
  for (;;) {
    const result = await sql<{ deleted_id: string }>`
      WITH victims AS (
        SELECT id
          FROM call_logs
         WHERE received_at < ${cutoffIso}::timestamptz
           AND tenant_id = ${tenantId}::uuid
         LIMIT ${BATCH_LIMIT}
      )
      DELETE FROM call_logs
       USING victims
       WHERE call_logs.id = victims.id
       RETURNING call_logs.id AS deleted_id
    `.execute(db);
    const affected = result.rows.length;
    deleted += affected;
    batches += 1;
    if (affected < BATCH_LIMIT) break;
  }
  return { deleted, batches };
}

/**
 * ADR-041 Amd4 K3 — print_jobs RLS: tenant context BATCH BAŞINA açılır.
 *
 * Sarım bilinçli olarak bu helper'ın İÇİNDE, `for(;;)` döngüsünün içinde:
 * batch döngüsü burada olduğu için çağırana konan tek bir `withTenant`
 * TÜM batch'leri tek transaction'a alırdı → `LIMIT 10000` × N satırlık
 * DELETE tek tx'te lock yığar. `batchDeleteCallLogs` çağıranda sarılıdır
 * (o hacim batch-limitin çok altında, tek tx sorun değil); print_jobs fiş
 * hacmi büyük olduğu için o gerekçe BURADA GEÇERSİZ.
 *
 * Yan fayda: yeni bir çağıran sarımı unutamaz (F4d-1'in tz.ts/tenant-info.ts
 * "sarımı helper'a göm" deseni).
 *
 * ⚠️ Bu yüzden `db` bir `Transaction` OLMAMALI — `withTenant` kendi
 * transaction'ını açar. Çağıran `deps.db` (Kysely) verir.
 *
 * Sarım olmadan: DELETE 0 satır döner, exception FIRLATMAZ, catch yalnız
 * logger.error'a düşer → KVKK retention sessizce ölür ve audit
 * `deleted_count: 0` yazar (Amd4 K5 sessiz-bozulma sınıfı).
 */
async function batchDeletePrintJobs(
  db: Kysely<DB>,
  tenantId: string,
  cutoffIso: string,
): Promise<BatchOutcome> {
  let deleted = 0;
  let batches = 0;
  for (;;) {
    // Yalnız TERMİNAL statüler silinir — queued/printing/retry iş kuyruğudur,
    // retention onlara DOKUNMAZ (Print Agent henüz basmadı → iş kaybı olurdu).
    const result = await withTenant(db, tenantId, (trx) =>
      sql<{ deleted_id: string }>`
      WITH victims AS (
        SELECT id
          FROM print_jobs
         WHERE status IN ('success', 'failed', 'cancelled')
           AND updated_at < ${cutoffIso}::timestamptz
           AND tenant_id = ${tenantId}::uuid
         LIMIT ${BATCH_LIMIT}
      )
      DELETE FROM print_jobs
       USING victims
       WHERE print_jobs.id = victims.id
       RETURNING print_jobs.id AS deleted_id
    `.execute(trx),
    );
    const affected = result.rows.length;
    deleted += affected;
    batches += 1;
    if (affected < BATCH_LIMIT) break;
  }
  return { deleted, batches };
}

/**
 * Anonimleştirme sonucu. Bilinçli olarak `BatchOutcome`'dan AYRI tip: diğer üç
 * task gerçekten siliyor, bu task satır sayısını hiç değiştirmiyor. Tek tipi
 * paylaşmak `deleted` alanının bir çağırıda "silinen", diğerinde
 * "anonimleştirilen" anlamına gelmesine yol açardı.
 */
interface AnonymizeOutcome {
  anonymized: number;
  batches: number;
}

/**
 * `refresh_tokens` için batch ANONİMLEŞTİRME (UPDATE) — bir tenant scope'u.
 *
 * Satır SİLİNMEZ; yalnız üç PII kolonu NULL'lanır. Gerekçe
 * `REFRESH_TOKEN_GRACE_DAYS` JSDoc'unda (containment + telemetri korunur),
 * GRANT tarafı migration 067'de (kolon-seviyesi UPDATE).
 *
 * ⚠️ İKİNCİ YÜKLEM (`… IS NOT NULL`) ŞARTTIR, kozmetik değil — İKİ sebeple:
 *   1. **Sayaç/alarm doğruluğu:** onsuz aynı satırlar HER GECE yeniden UPDATE
 *      edilir (NULL'a NULL yazmak da bir satır günceller) → `audit.purge` izinin
 *      sayacı sürekli şişer, watchdog'un "anlamlı iş yapıldı mı" sinyali
 *      anlamsızlaşır ve WAL'a her gece gereksiz yazma düşer.
 *   2. **Döngü sonlanması:** `for(;;)` döngüsü "etkilenen satır < BATCH_LIMIT"
 *      ile biter. Guard olmadan victim kümesi hiç küçülmez → 10k'dan fazla
 *      uygun satır olduğu an döngü **sonsuza** girer. Yani bu yüklem aynı
 *      zamanda bir sonlanma koşuludur.
 * Birlikte: ilk koşum büyük (prod'da tüm geçmiş), sonraki koşumlar yalnız o gün
 * yaşlananları işler.
 *
 * ⚠️ `withTenant` sarımı YOK ve olmamalı. Gerçek gerekçe: bu task prod'da
 * **paylaşımlı cron pool'u** (`cron_purger`, BYPASSRLS) ile koşar — aynı pool
 * `purgeAuditLogs`'un NULL-tenant pass'i ve dört task'ın NULL-tenant self-audit
 * INSERT'i için teknik ZORUNLULUK (mig 063 SELECT/INSERT policy'si NULL'ı
 * dışlar). BYPASSRLS rolde `withTenant` sarmak hiçbir şey eklemez, yalnız her
 * batch'i gereksiz bir transaction'a alır.
 * 🔎 Not: "`refresh_tokens`'ta NULL-tenant satır var" gerekçesi YANLIŞ olurdu —
 * `tenant_id` bu tabloda NOT NULL. Sarımsızlığın sebebi tablonun kendisi değil,
 * pool'un paylaşımlı olmasıdır.
 * `tenant_id` yüklemi yine de yazılıdır: tenant-loop izolasyonu RLS'e değil
 * SORGUYA dayanır (§13.2).
 */
async function batchAnonymizeRefreshTokens(
  db: Kysely<DB>,
  tenantId: string,
  cutoffIso: string,
): Promise<AnonymizeOutcome> {
  let anonymized = 0;
  let batches = 0;

  // 🔒 DEADLOCK YOKLUĞU TESADÜF DEĞİL — ve KIRILGAN (S136 migration denetiminde
  // ampirik ölçüldü: 400 satır tek ailede, 12 iç içe tur → **0× `40P01`**).
  //
  // Sebep: aşağıdaki CTE ile canlı auth yolundaki `findActiveByFamilyForUpdate`
  // (`repositories/refresh-tokens.ts` — tüm aileyi `FOR UPDATE` kilitler, expire
  // atalar DÂHİL, yani tam kurban kümesi) **ikisi de Seq Scan** yapıyor →
  // satırları aynı fiziksel sırada kilitliyorlar → döngü imkânsız. Seq Scan'in
  // sebebi: `family_idx`/`expires_idx` **partial**'dır (`WHERE revoked_at IS
  // NULL`) ve bu sorgular o yüklemi taşımıyor, index kullanılamıyor.
  //
  // ⚠️ **`family_id` veya `expires_at` üzerine PARTIAL OLMAYAN bir index
  // eklenirse bu denge BOZULUR**: taraflardan biri Index Scan'e geçer, kilit
  // sırası ayrışır, `40P01` mümkün hâle gelir. Böyle bir index eklenmeden ÖNCE
  // bu etkileşim yeniden ölçülmelidir.
  //
  // Ayrıca ölçüldü: bu UPDATE canlı bir refresh transaction'ının arkasında
  // **812 ms** kuyruğa girebiliyor (`wait_event = Lock/transactionid`). Bu,
  // canlı auth yoluyla çakışabilen İLK retention task'ıdır. En kötü senaryoda
  // cron advisory lock'u tutarak takılır → o gecenin `audit.purge` izi düşmez →
  // **watchdog alarm çalar** (sessiz bozulma DEĞİL). Pool'larda
  // `lock_timeout`/`statement_timeout` yok; eklenmesi ayrı iş olarak açıldı.
  for (;;) {
    const result = await sql<{ anonymized_id: string }>`
      WITH victims AS (
        SELECT id
          FROM refresh_tokens
         WHERE expires_at < ${cutoffIso}::timestamptz
           AND tenant_id = ${tenantId}::uuid
           AND (ip_address IS NOT NULL
                OR user_agent IS NOT NULL
                OR device_label IS NOT NULL)
         LIMIT ${BATCH_LIMIT}
      )
      UPDATE refresh_tokens
         SET ip_address = NULL, user_agent = NULL, device_label = NULL
        FROM victims
       WHERE refresh_tokens.id = victims.id
       RETURNING refresh_tokens.id AS anonymized_id
    `.execute(db);
    const affected = result.rows.length;
    anonymized += affected;
    batches += 1;
    if (affected < BATCH_LIMIT) break;
  }
  return { anonymized, batches };
}

/**
 * ADR-056 K3.2 — `email_deliveries` batch DELETE. Platform table (no RLS, no
 * tenant loop): a row may have `tenant_id IS NULL` (signup emails before the
 * business exists), so one pass over the whole table, on the cron_purger pool
 * (mig 077: SELECT + DELETE).
 */
async function batchDeleteEmailDeliveries(
  db: Kysely<DB>,
  cutoffIso: string,
): Promise<BatchOutcome> {
  let deleted = 0;
  let batches = 0;
  for (;;) {
    const result = await sql<{ deleted_id: string }>`
      WITH victims AS (
        SELECT id
          FROM email_deliveries
         WHERE created_at < ${cutoffIso}::timestamptz
         LIMIT ${BATCH_LIMIT}
      )
      DELETE FROM email_deliveries
       USING victims
       WHERE email_deliveries.id = victims.id
       RETURNING email_deliveries.id AS deleted_id
    `.execute(db);
    const affected = result.rows.length;
    deleted += affected;
    batches += 1;
    if (affected < BATCH_LIMIT) break;
  }
  return { deleted, batches };
}

function cutoffIso(daysAgo: number): string {
  const d = new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000);
  return d.toISOString();
}

/**
 * Every business, closed ones included (ADR-066 K5, "Bulgu d"). A closed business normally
 * loses its data within a day, but it can be put on hold, and the audit rows that outlive
 * the deletion must still go after two years. The watchdog's oracle looks at every
 * business too: a filter here would leave it with an alarm that never ends.
 */
async function listTenantIds(db: Kysely<DB>): Promise<string[]> {
  const rows = await db.selectFrom('tenants').select('id').execute();
  return rows.map((r) => r.id);
}

/**
 * audit_logs (2 yıl) purge task. Advisory lock + tenant-loop + system-actor pass.
 * §13.4 self-audit: tek `audit.purge` event yazılır.
 */
export async function purgeAuditLogs(deps: TtlCleanupDeps): Promise<void> {
  const startedAt = Date.now();
  const lock = await tryAcquireLock(
    deps.pool,
    CRON_LOCK_IDS.TTL_CLEANUP_AUDIT_LOGS,
  );
  if (lock === null) {
    logger.warn(
      { task: 'audit_logs' },
      '[ttl-cleanup] advisory lock taken; silent exit',
    );
    return;
  }
  let totalDeleted = 0;
  let totalBatches = 0;
  const cutoff = cutoffIso(AUDIT_LOG_RETENTION_DAYS);
  try {
    const tenantIds = await listTenantIds(deps.db);
    for (const tenantId of tenantIds) {
      try {
        const t0 = Date.now();
        const out = await batchDeleteAuditLogs(deps.db, tenantId, cutoff);
        totalDeleted += out.deleted;
        totalBatches += out.batches;
        logger.info(
          {
            task: 'audit_logs',
            tenant_id: tenantId,
            deleted_count: out.deleted,
            batch_count: out.batches,
            duration_ms: Date.now() - t0,
          },
          '[ttl-cleanup] audit_logs tenant batch done',
        );
        if (out.deleted > 0 && out.deleted % BATCH_LIMIT === 0) {
          logger.warn(
            { task: 'audit_logs', tenant_id: tenantId, deleted: out.deleted },
            '[ttl-cleanup] retention pressure: hit BATCH_LIMIT exactly',
          );
        }
      } catch (err) {
        reportFailure(
          { task: 'audit_logs', tenant_id: tenantId, err },
          '[ttl-cleanup] audit_logs tenant batch failed',
        );
      }
    }
    // System-actor pass (tenant_id IS NULL).
    try {
      const t0 = Date.now();
      const out = await batchDeleteAuditLogs(deps.db, null, cutoff);
      totalDeleted += out.deleted;
      totalBatches += out.batches;
      logger.info(
        {
          task: 'audit_logs',
          tenant_id: null,
          deleted_count: out.deleted,
          batch_count: out.batches,
          duration_ms: Date.now() - t0,
        },
        '[ttl-cleanup] audit_logs system-actor batch done',
      );
    } catch (err) {
      reportFailure(
        { task: 'audit_logs', tenant_id: null, err },
        '[ttl-cleanup] audit_logs system-actor batch failed',
      );
    }
    // Self-audit (§13.4) — tek event, tenantId=null sistem actor.
    try {
      await writeAudit(deps.db, {
        tenantId: null,
        eventType: 'audit.purge',
        actorUserId: null,
        actor: { user_agent: 'cron/ttl-cleanup' },
        rawPayload: {
          table: 'audit_logs',
          deleted_count: totalDeleted,
          batch_count: totalBatches,
          duration_ms: Date.now() - startedAt,
          cutoff_date: cutoff,
        },
      });
    } catch (err) {
      reportFailure(
        { task: 'audit_logs', err },
        '[ttl-cleanup] self-audit write failed',
      );
    }
  } finally {
    await lock.release();
  }
}

/**
 * call_logs (30 gün) purge task. Advisory lock + tenant-loop only.
 * KVKK §13.2.A retention.
 */
export async function purgeCallLogs(deps: TtlCleanupDeps): Promise<void> {
  const startedAt = Date.now();
  const lock = await tryAcquireLock(
    deps.pool,
    CRON_LOCK_IDS.TTL_CLEANUP_CALL_LOGS,
  );
  if (lock === null) {
    logger.warn(
      { task: 'call_logs' },
      '[ttl-cleanup] advisory lock taken; silent exit',
    );
    return;
  }
  let totalDeleted = 0;
  let totalBatches = 0;
  const cutoff = cutoffIso(CALL_LOG_RETENTION_DAYS);
  try {
    const tenantIds = await listTenantIds(deps.db);
    for (const tenantId of tenantIds) {
      try {
        const t0 = Date.now();
        // ADR-041 F4a — call_logs RLS: per-tenant DELETE tenant context altında
        // koşmalı (aksi halde app_tenant fail-closed 0 satır siler → retention
        // sessizce kırılır). NULL-tenant call_logs yok → cron_purger gerekmez;
        // withTenant yeterli (Amd3 F4a-revizyonu). call_logs hacmi batch-limitin
        // çok altında → tek tx sorun değil.
        const out = await withTenant(deps.db, tenantId, (trx) =>
          batchDeleteCallLogs(trx, tenantId, cutoff),
        );
        totalDeleted += out.deleted;
        totalBatches += out.batches;
        logger.info(
          {
            task: 'call_logs',
            tenant_id: tenantId,
            deleted_count: out.deleted,
            batch_count: out.batches,
            duration_ms: Date.now() - t0,
          },
          '[ttl-cleanup] call_logs tenant batch done',
        );
        if (out.deleted > 0 && out.deleted % BATCH_LIMIT === 0) {
          logger.warn(
            { task: 'call_logs', tenant_id: tenantId, deleted: out.deleted },
            '[ttl-cleanup] retention pressure: hit BATCH_LIMIT exactly',
          );
        }
      } catch (err) {
        reportFailure(
          { task: 'call_logs', tenant_id: tenantId, err },
          '[ttl-cleanup] call_logs tenant batch failed',
        );
      }
    }
    try {
      await writeAudit(deps.db, {
        tenantId: null,
        eventType: 'audit.purge',
        actorUserId: null,
        actor: { user_agent: 'cron/ttl-cleanup' },
        rawPayload: {
          table: 'call_logs',
          deleted_count: totalDeleted,
          batch_count: totalBatches,
          duration_ms: Date.now() - startedAt,
          cutoff_date: cutoff,
        },
      });
    } catch (err) {
      reportFailure(
        { task: 'call_logs', err },
        '[ttl-cleanup] self-audit write failed',
      );
    }
  } finally {
    await lock.release();
  }
}

/**
 * print_jobs (30 gün, yalnız terminal statüler) purge task. Advisory lock +
 * tenant-loop. ADR-004 Amd5 KVKK aksiyonu: paket mutfak fişi payload'ı
 * müşteri adı/telefon/adres taşır — base64 kodlamadır, şifreleme değil;
 * süresiz tutulamaz.
 */
export async function purgePrintJobs(deps: TtlCleanupDeps): Promise<void> {
  const startedAt = Date.now();
  const lock = await tryAcquireLock(
    deps.pool,
    CRON_LOCK_IDS.TTL_CLEANUP_PRINT_JOBS,
  );
  if (lock === null) {
    logger.warn(
      { task: 'print_jobs' },
      '[ttl-cleanup] advisory lock taken; silent exit',
    );
    return;
  }
  let totalDeleted = 0;
  let totalBatches = 0;
  const cutoff = cutoffIso(PRINT_JOB_RETENTION_DAYS);
  try {
    const tenantIds = await listTenantIds(deps.db);
    for (const tenantId of tenantIds) {
      try {
        const t0 = Date.now();
        const out = await batchDeletePrintJobs(deps.db, tenantId, cutoff);
        totalDeleted += out.deleted;
        totalBatches += out.batches;
        logger.info(
          {
            task: 'print_jobs',
            tenant_id: tenantId,
            deleted_count: out.deleted,
            batch_count: out.batches,
            duration_ms: Date.now() - t0,
          },
          '[ttl-cleanup] print_jobs tenant batch done',
        );
        if (out.deleted > 0 && out.deleted % BATCH_LIMIT === 0) {
          logger.warn(
            { task: 'print_jobs', tenant_id: tenantId, deleted: out.deleted },
            '[ttl-cleanup] retention pressure: hit BATCH_LIMIT exactly',
          );
        }
      } catch (err) {
        reportFailure(
          { task: 'print_jobs', tenant_id: tenantId, err },
          '[ttl-cleanup] print_jobs tenant batch failed',
        );
      }
    }
    try {
      await writeAudit(deps.db, {
        tenantId: null,
        eventType: 'audit.purge',
        actorUserId: null,
        actor: { user_agent: 'cron/ttl-cleanup' },
        rawPayload: {
          table: 'print_jobs',
          deleted_count: totalDeleted,
          batch_count: totalBatches,
          duration_ms: Date.now() - startedAt,
          cutoff_date: cutoff,
        },
      });
    } catch (err) {
      reportFailure(
        { task: 'print_jobs', err },
        '[ttl-cleanup] self-audit write failed',
      );
    }
  } finally {
    await lock.release();
  }
}

/**
 * `refresh_tokens` (37 gün) ANONİMLEŞTİRME task'ı. Advisory lock + tenant-loop.
 *
 * KVKK m.7 — satırlar `ip_address` (INET, düz metin) + `user_agent` +
 * `device_label` tutar; IP KVKK'da kişisel veridir. Retention migration
 * `002:16`'da beyan edilmişti ama `deleteExpired()`'in hiçbir çağıranı
 * olmadığı için **hiç uygulanmamıştı**: S136 ölçümünde prod'da 4434 satırın
 * en eskisi 2026-07-04 tarihliydi. Bu task o boşluğu kapatır.
 *
 * ⚠️ DÖRT TASK'IN TEK İSTİSNASI: satır SİLMEZ, üç PII kolonunu NULL'lar.
 * Gerekçe `REFRESH_TOKEN_GRACE_DAYS` JSDoc'unda — silme, sliding TTL yüzünden
 * hâlâ canlı bir ailenin eski atasını yok ederek reuse-detection'ın
 * containment + telemetri yolunu kaybediyordu.
 *
 * ⚠️ AKTİF OTURUMLARA DOKUNMAZ: yüklem `expires_at < now() - 7 gün`. Aktif bir
 * token'ın `expires_at`'i gelecektedir → hiçbir koşulda cutoff'un altına
 * düşmez. En kritik regresyon canlı oturumun PII'sini (veya daha kötüsü
 * `token_hash`'ini) bozmaktır ve testte ayrıca assert edilir.
 */
export async function purgeRefreshTokens(deps: TtlCleanupDeps): Promise<void> {
  const startedAt = Date.now();
  const lock = await tryAcquireLock(
    deps.pool,
    CRON_LOCK_IDS.TTL_CLEANUP_REFRESH_TOKENS,
  );
  if (lock === null) {
    logger.warn(
      { task: 'refresh_tokens' },
      '[ttl-cleanup] advisory lock taken; silent exit',
    );
    return;
  }
  let totalAnonymized = 0;
  let totalBatches = 0;
  const cutoff = cutoffIso(REFRESH_TOKEN_GRACE_DAYS);
  try {
    const tenantIds = await listTenantIds(deps.db);
    for (const tenantId of tenantIds) {
      try {
        const t0 = Date.now();
        const out = await batchAnonymizeRefreshTokens(
          deps.db,
          tenantId,
          cutoff,
        );
        totalAnonymized += out.anonymized;
        totalBatches += out.batches;
        logger.info(
          {
            task: 'refresh_tokens',
            tenant_id: tenantId,
            anonymized_count: out.anonymized,
            batch_count: out.batches,
            duration_ms: Date.now() - t0,
          },
          '[ttl-cleanup] refresh_tokens tenant batch done (anonymized)',
        );
        if (out.anonymized > 0 && out.anonymized % BATCH_LIMIT === 0) {
          logger.warn(
            {
              task: 'refresh_tokens',
              tenant_id: tenantId,
              anonymized: out.anonymized,
            },
            '[ttl-cleanup] retention pressure: hit BATCH_LIMIT exactly',
          );
        }
      } catch (err) {
        reportFailure(
          { task: 'refresh_tokens', tenant_id: tenantId, err },
          '[ttl-cleanup] refresh_tokens tenant batch failed',
        );
      }
    }
    try {
      await writeAudit(deps.db, {
        tenantId: null,
        eventType: 'audit.purge',
        actorUserId: null,
        actor: { user_agent: 'cron/ttl-cleanup' },
        rawPayload: {
          table: 'refresh_tokens',
          // ⚠️ ALAN ADI BİLİNÇLİ OLARAK `deleted_count` KALDI, `anonymized_count`
          // YAPILMADI: `audit.purge` payload'ı bir **kontrat**tır ve okuyucusu
          // retention watchdog'udur (`retention-watchdog.ts` →
          // `payload->>'deleted_count'`). Yeniden adlandırmak watchdog'u sessizce
          // kör ederdi — tam olarak Amd6'nın engellemek için var olduğu
          // sessiz-bozulma sınıfı ([[feedback_adr_sibling_drift]]). Anlam
          // farkını adın yerine AYRI bir alan taşır:
          operation: 'anonymize',
          deleted_count: totalAnonymized,
          batch_count: totalBatches,
          duration_ms: Date.now() - startedAt,
          cutoff_date: cutoff,
        },
      });
    } catch (err) {
      reportFailure(
        { task: 'refresh_tokens', err },
        '[ttl-cleanup] self-audit write failed',
      );
    }
  } finally {
    await lock.release();
  }
}

/**
 * `email_deliveries` (90 gün) purge task — ADR-056 K3.2. Advisory lock + single
 * platform-wide pass + one `audit.purge` self-audit, same shape as the others.
 * The ledger holds no plain address/subject/body/token (only an HMAC), so the
 * window is about bounding the table, not a PII deadline.
 */
export async function purgeEmailDeliveries(deps: TtlCleanupDeps): Promise<void> {
  const startedAt = Date.now();
  const lock = await tryAcquireLock(
    deps.pool,
    CRON_LOCK_IDS.TTL_CLEANUP_EMAIL_DELIVERIES,
  );
  if (lock === null) {
    logger.warn(
      { task: 'email_deliveries' },
      '[ttl-cleanup] advisory lock taken; silent exit',
    );
    return;
  }
  const cutoff = cutoffIso(EMAIL_DELIVERY_RETENTION_DAYS);
  try {
    let out: BatchOutcome = { deleted: 0, batches: 0 };
    try {
      out = await batchDeleteEmailDeliveries(deps.db, cutoff);
      logger.info(
        {
          task: 'email_deliveries',
          deleted_count: out.deleted,
          batch_count: out.batches,
          duration_ms: Date.now() - startedAt,
        },
        '[ttl-cleanup] email_deliveries batch done',
      );
    } catch (err) {
      reportFailure(
        { task: 'email_deliveries', err },
        '[ttl-cleanup] email_deliveries batch failed',
      );
    }
    try {
      await writeAudit(deps.db, {
        tenantId: null,
        eventType: 'audit.purge',
        actorUserId: null,
        actor: { user_agent: 'cron/ttl-cleanup' },
        rawPayload: {
          table: 'email_deliveries',
          deleted_count: out.deleted,
          batch_count: out.batches,
          duration_ms: Date.now() - startedAt,
          cutoff_date: cutoff,
        },
      });
    } catch (err) {
      reportFailure(
        { task: 'email_deliveries', err },
        '[ttl-cleanup] self-audit write failed',
      );
    }
  } finally {
    await lock.release();
  }
}

/**
 * ADR-055 K6.3 — IP digest lifetime in `signup_fingerprints` (the row stays, the
 * column is set to NULL). The email digest lives 24 months (`SIGNUP_FINGERPRINT_RETENTION_MONTHS`).
 */
export const SIGNUP_FINGERPRINT_IP_RETENTION_DAYS = 30;
/**
 * ADR-055 K6.3 — email digest lifetime; also the "used invite" proof lifetime.
 * Same unit as `signup_request_create`'s `interval '24 months'` window, so a row
 * is never deleted while the function still counts it.
 */
export const SIGNUP_FINGERPRINT_RETENTION_MONTHS = 24;

/** Calendar months back from now, UTC (matches PostgreSQL `now() - interval 'N months'`). */
export function monthsAgoIso(months: number, now: Date = new Date()): string {
  // `setUTCMonth` would overflow (Feb 29 − 24 months → Mar 1); PostgreSQL clamps
  // to the target month's last day instead, so do the same.
  const target = new Date(now.getTime());
  target.setUTCDate(1);
  target.setUTCMonth(target.getUTCMonth() - months);
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(now.getUTCDate(), lastDay));
  return target.toISOString();
}

interface SignupPurgeSpec {
  readonly task: string;
  readonly table: 'platform_orders' | 'signup_requests' | 'signup_invites' | 'signup_fingerprints' | 'account_link_tokens' | 'login_challenges' | 'trusted_devices' | 'platform_events';
  readonly lockId: bigint;
  readonly cutoff: string;
  readonly operation?: 'anonymize';
  /** One batch of at most `BATCH_LIMIT` rows; returns how many rows it touched. */
  readonly batch: (db: Kysely<DB>, cutoff: string) => Promise<number>;
}

/**
 * ADR-055 PR-1 "Sapma 2" — the signup tables' cleanup, same shape as
 * `purgeEmailDeliveries`: advisory lock (silent exit if taken) → batched pass on
 * the cron_purger pool (mig 079: SELECT + DELETE, UPDATE only on
 * `signup_fingerprints.ip_hmac`) → one `audit.purge` self-audit per run (the
 * retention watchdog's evidence). Platform tables: no tenant loop, no RLS.
 */
async function runSignupPurge(deps: TtlCleanupDeps, spec: SignupPurgeSpec): Promise<void> {
  const startedAt = Date.now();
  const lock = await tryAcquireLock(deps.pool, spec.lockId);
  if (lock === null) {
    logger.warn({ task: spec.task }, '[ttl-cleanup] advisory lock taken; silent exit');
    return;
  }
  try {
    let out: BatchOutcome = { deleted: 0, batches: 0 };
    try {
      for (;;) {
        const affected = await spec.batch(deps.db, spec.cutoff);
        out = { deleted: out.deleted + affected, batches: out.batches + 1 };
        if (affected < BATCH_LIMIT) break;
      }
      logger.info(
        { task: spec.task, deleted_count: out.deleted, batch_count: out.batches, duration_ms: Date.now() - startedAt },
        `[ttl-cleanup] ${spec.task} batch done`,
      );
    } catch (err) {
      reportFailure({ task: spec.task, err }, `[ttl-cleanup] ${spec.task} batch failed`);
    }
    try {
      await writeAudit(deps.db, {
        tenantId: null,
        eventType: 'audit.purge',
        actorUserId: null,
        actor: { user_agent: 'cron/ttl-cleanup' },
        rawPayload: {
          table: spec.table,
          ...(spec.operation !== undefined ? { operation: spec.operation } : {}),
          deleted_count: out.deleted,
          batch_count: out.batches,
          duration_ms: Date.now() - startedAt,
          cutoff_date: spec.cutoff,
        },
      });
    } catch (err) {
      reportFailure({ task: spec.task, err }, '[ttl-cleanup] self-audit write failed');
    }
  } finally {
    await lock.release();
  }
}

/** ADR-055 K1/K3 — pending applications past `expires_at` (24 h; plain email + bcrypt digest). */
export async function purgeSignupRequests(deps: TtlCleanupDeps): Promise<void> {
  await runSignupPurge(deps, {
    task: 'signup_requests',
    table: 'signup_requests',
    lockId: CRON_LOCK_IDS.TTL_CLEANUP_SIGNUP_REQUESTS,
    cutoff: new Date().toISOString(),
    batch: async (db, cutoff) => {
      const result = await sql<{ deleted_id: string }>`
        WITH victims AS (
          SELECT id FROM signup_requests WHERE expires_at <= ${cutoff}::timestamptz LIMIT ${BATCH_LIMIT}
        )
        DELETE FROM signup_requests USING victims
         WHERE signup_requests.id = victims.id
         RETURNING signup_requests.id AS deleted_id
      `.execute(db);
      return result.rows.length;
    },
  });
}

/** ADR-061 K4 — emailed account links past `expires_at` (`new_email` is personal data). */
export async function purgeAccountLinkTokens(deps: TtlCleanupDeps): Promise<void> {
  await runSignupPurge(deps, {
    task: 'account_link_tokens',
    table: 'account_link_tokens',
    lockId: CRON_LOCK_IDS.TTL_CLEANUP_ACCOUNT_LINK_TOKENS,
    cutoff: new Date().toISOString(),
    batch: async (db, cutoff) => {
      const result = await sql<{ deleted_id: string }>`
        WITH victims AS (
          SELECT id FROM account_link_tokens WHERE expires_at <= ${cutoff}::timestamptz LIMIT ${BATCH_LIMIT}
        )
        DELETE FROM account_link_tokens USING victims
         WHERE account_link_tokens.id = victims.id
           -- a new request may have refreshed the row since
           AND account_link_tokens.expires_at <= ${cutoff}::timestamptz
         RETURNING account_link_tokens.id AS deleted_id
      `.execute(db);
      return result.rows.length;
    },
  });
}

/** ADR-062 K4/K6 — kept for 24 h because the per-user mail limit counts these rows. */
export async function purgeLoginChallenges(deps: TtlCleanupDeps): Promise<void> {
  await runSignupPurge(deps, {
    task: 'login_challenges',
    table: 'login_challenges',
    lockId: CRON_LOCK_IDS.TTL_CLEANUP_LOGIN_CHALLENGES,
    cutoff: cutoffIso(1),
    batch: async (db, cutoff) => {
      const result = await sql<{ deleted_id: string }>`
        WITH victims AS (
          SELECT id FROM login_challenges WHERE created_at < ${cutoff}::timestamptz LIMIT ${BATCH_LIMIT}
        )
        DELETE FROM login_challenges USING victims
         WHERE login_challenges.id = victims.id
         RETURNING login_challenges.id AS deleted_id
      `.execute(db);
      return result.rows.length;
    },
  });
}

/** ADR-062 K2.5 — "do not ask on this device" rows past their 30 days. */
export async function purgeTrustedDevices(deps: TtlCleanupDeps): Promise<void> {
  await runSignupPurge(deps, {
    task: 'trusted_devices',
    table: 'trusted_devices',
    lockId: CRON_LOCK_IDS.TTL_CLEANUP_TRUSTED_DEVICES,
    cutoff: new Date().toISOString(),
    batch: async (db, cutoff) => {
      const result = await sql<{ deleted_id: string }>`
        WITH victims AS (
          SELECT id FROM trusted_devices WHERE expires_at <= ${cutoff}::timestamptz LIMIT ${BATCH_LIMIT}
        )
        DELETE FROM trusted_devices USING victims
         WHERE trusted_devices.id = victims.id
         RETURNING trusted_devices.id AS deleted_id
      `.execute(db);
      return result.rows.length;
    },
  });
}

/**
 * ADR-055 K9 — invites: an unused invite past `expires_at` is deleted (it can no
 * longer be used); a used invite is kept as proof for 24 months after use, then
 * deleted. The ADR names no retention for invites; 24 months mirrors the
 * fingerprint email digest (decision recorded in the ADR-055 PR-2 note).
 */
export async function purgeSignupInvites(deps: TtlCleanupDeps): Promise<void> {
  const now = new Date().toISOString();
  await runSignupPurge(deps, {
    task: 'signup_invites',
    table: 'signup_invites',
    lockId: CRON_LOCK_IDS.TTL_CLEANUP_SIGNUP_INVITES,
    cutoff: monthsAgoIso(SIGNUP_FINGERPRINT_RETENTION_MONTHS),
    batch: async (db, usedCutoff) => {
      const result = await sql<{ deleted_hash: string }>`
        WITH victims AS (
          SELECT invite_hash FROM signup_invites
           WHERE (used_at IS NULL AND expires_at <= ${now}::timestamptz)
              OR (used_at IS NOT NULL AND used_at < ${usedCutoff}::timestamptz)
           LIMIT ${BATCH_LIMIT}
        )
        DELETE FROM signup_invites USING victims
         WHERE signup_invites.invite_hash = victims.invite_hash
         RETURNING signup_invites.invite_hash AS deleted_hash
      `.execute(db);
      return result.rows.length;
    },
  });
}

/**
 * ADR-055 K6.3 — the IP digest is set to NULL after 30 days; the row (email
 * digest) stays. `deleted_count` means "anonymised rows" here, like
 * `refresh_tokens` (`operation: 'anonymize'`, watchdog contract unchanged).
 */
export async function anonymizeSignupFingerprintIps(deps: TtlCleanupDeps): Promise<void> {
  await runSignupPurge(deps, {
    task: 'signup_fingerprint_ips',
    table: 'signup_fingerprints',
    operation: 'anonymize',
    lockId: CRON_LOCK_IDS.TTL_CLEANUP_SIGNUP_FINGERPRINT_IPS,
    cutoff: cutoffIso(SIGNUP_FINGERPRINT_IP_RETENTION_DAYS),
    batch: async (db, cutoff) => {
      const result = await sql<{ id: string }>`
        WITH victims AS (
          SELECT id FROM signup_fingerprints
           WHERE ip_hmac IS NOT NULL AND created_at < ${cutoff}::timestamptz
           LIMIT ${BATCH_LIMIT}
        )
        UPDATE signup_fingerprints SET ip_hmac = NULL
          FROM victims
         WHERE signup_fingerprints.id = victims.id
         RETURNING signup_fingerprints.id
      `.execute(db);
      return result.rows.length;
    },
  });
}

/**
 * ADR-065 K8 — the periods live inside `platform_purge()`: cron_purger holds no
 * privilege on the platform tables, so it cannot delete a fresh trace. One call does
 * everything; `deleted_count` is the sum over the three tables.
 */
export async function purgePlatform(deps: TtlCleanupDeps): Promise<void> {
  await runSignupPurge(deps, {
    task: 'platform',
    table: 'platform_events',
    lockId: CRON_LOCK_IDS.TTL_CLEANUP_PLATFORM,
    cutoff: new Date().toISOString(),
    batch: async (db) => {
      const result = await sql<{ n: number }>`
        SELECT events_deleted + failures_deleted + sessions_deleted AS n FROM public.platform_purge()`.execute(db);
      return result.rows[0]?.n ?? 0;
    },
  });
}

/**
 * ADR-067 K9 — runs with the delivery platforms switched off too: what they sent is still
 * here. Closed businesses included. `deleted_count` = orders emptied, the rows stay.
 */
export async function purgePlatformOrderContacts(deps: TtlCleanupDeps): Promise<void> {
  const tenantIds = await listTenantIds(deps.db);
  await runSignupPurge(deps, {
    task: 'platform_order_contacts',
    table: 'platform_orders',
    operation: 'anonymize',
    lockId: CRON_LOCK_IDS.TTL_CLEANUP_PLATFORM_CONTACTS,
    cutoff: cutoffIso(PLATFORM_CONTACT_RETENTION_DAYS),
    batch: async (db, before) => {
      // Business after business until one batch is full; the next batch goes on from there.
      let emptied = 0;
      while (emptied < BATCH_LIMIT && tenantIds[0] !== undefined) {
        const [tenantId] = tenantIds;
        const asked = BATCH_LIMIT - emptied;
        let done = 0;
        try {
          done = await purgePlatformContacts(db, { tenantId, before, limit: asked });
        } catch (err) {
          // One business must not keep the data of the others.
          reportFailure({ task: 'platform_order_contacts', tenant_id: tenantId, err }, '[ttl-cleanup] platform_order_contacts tenant batch failed');
        }
        emptied += done;
        if (done < asked) tenantIds.shift();
      }
      return emptied;
    },
  });
}

/** ADR-055 K6.3 — fingerprint rows (email digest) deleted after 24 months. */
export async function purgeSignupFingerprints(deps: TtlCleanupDeps): Promise<void> {
  await runSignupPurge(deps, {
    task: 'signup_fingerprints',
    table: 'signup_fingerprints',
    lockId: CRON_LOCK_IDS.TTL_CLEANUP_SIGNUP_FINGERPRINTS,
    cutoff: monthsAgoIso(SIGNUP_FINGERPRINT_RETENTION_MONTHS),
    batch: async (db, cutoff) => {
      const result = await sql<{ deleted_id: string }>`
        WITH victims AS (
          SELECT id FROM signup_fingerprints WHERE created_at < ${cutoff}::timestamptz LIMIT ${BATCH_LIMIT}
        )
        DELETE FROM signup_fingerprints USING victims
         WHERE signup_fingerprints.id = victims.id
         RETURNING signup_fingerprints.id AS deleted_id
      `.execute(db);
      return result.rows.length;
    },
  });
}

/**
 * Schedule all tasks daily at 03:30 Europe/Istanbul.
 * Returns the scheduled task handle so callers can stop it (tests).
 */
export function startTtlCleanup(deps: TtlCleanupDeps): ScheduledTask {
  const task = cron.schedule(
    SCHEDULE_EXPR,
    () => {
      void (async () => {
        try {
          await purgeAuditLogs(deps);
        } catch (err) {
          reportFailure({ err }, '[ttl-cleanup] purgeAuditLogs crashed');
        }
        try {
          await purgeCallLogs(deps);
        } catch (err) {
          reportFailure({ err }, '[ttl-cleanup] purgeCallLogs crashed');
        }
        try {
          await purgePrintJobs(deps);
        } catch (err) {
          reportFailure({ err }, '[ttl-cleanup] purgePrintJobs crashed');
        }
        try {
          await purgeRefreshTokens(deps);
        } catch (err) {
          reportFailure({ err }, '[ttl-cleanup] purgeRefreshTokens crashed');
        }
        try {
          await purgeEmailDeliveries(deps);
        } catch (err) {
          reportFailure({ err }, '[ttl-cleanup] purgeEmailDeliveries crashed');
        }
        // ADR-055 — signup tables (PR-1 "Sapma 2"; must run in prod before
        // `app_signup` gets LOGIN — security review S3 condition 3).
        for (const [name, task] of [
          ['purgeSignupRequests', purgeSignupRequests],
          ['purgeSignupInvites', purgeSignupInvites],
          ['anonymizeSignupFingerprintIps', anonymizeSignupFingerprintIps],
          ['purgeSignupFingerprints', purgeSignupFingerprints],
          ['purgeAccountLinkTokens', purgeAccountLinkTokens],
          ['purgeLoginChallenges', purgeLoginChallenges],
          ['purgeTrustedDevices', purgeTrustedDevices],
          ['purgePlatform', purgePlatform],
          ['purgePlatformOrderContacts', purgePlatformOrderContacts],
        ] as const) {
          try {
            await task(deps);
          } catch (err) {
            reportFailure({ err }, `[ttl-cleanup] ${name} crashed`);
          }
        }
      })();
    },
    { timezone: TIMEZONE },
  );
  logger.info(
    { schedule: SCHEDULE_EXPR, timezone: TIMEZONE },
    '[ttl-cleanup] scheduled',
  );
  return task;
}
