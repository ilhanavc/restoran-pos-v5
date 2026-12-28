import cron, { type ScheduledTask } from 'node-cron';
import { sql, type Kysely } from 'kysely';
import type { Pool } from 'pg';
import type { DB } from '@restoran-pos/db';
import { CRON_LOCK_IDS } from '@restoran-pos/shared-domain';
import { logger } from '../logger.js';
import { captureError } from '../observability/sentry.js';
import { PLATFORM_CONTACT_RETENTION_DAYS, REFRESH_TOKEN_GRACE_DAYS, tryAcquireLock } from './ttl-cleanup.js';

/**
 * ADR-041 Amendment 6 — retention watchdog: **sessiz-bozulma alarmı**.
 *
 * Gece 03:30 TTL-cleanup cron'unun (`ttl-cleanup.ts`) task'larının GERÇEKTEN
 * koştuğunu, bıraktıkları `audit.purge` izlerinden doğrular. Bir DoD borcunun
 * kapatılmasıdır (Amd4 K6 + Amd5), yeni özellik değil.
 *
 * ⚠️ NEDEN KOD, NEDEN SENTRY KURALI DEĞİL: `observability/sentry.ts` yalnız
 * **exception** görür (`captureError` → `captureException`; `errorHandler.ts`
 * 5xx'te çağırır). Sessiz bozulmada fırlatılan hata YOKTUR → Sentry'ye hiçbir
 * şey ulaşmaz. Alarm zorunlu olarak uygulama içinde **aktif bir kontrol** olmalı.
 *
 * S134'te bu borcun teorik olmadığı iki kez görüldü: (1) `purgePrintJobs`
 * süperuser pool altında sahte-yeşildi — sarım sökülüyken de test 4/4 geçiyordu;
 * (2) cron self-audit'leri `42501` alıp task'ın `try/catch`'ine yutuluyordu —
 * test yeşil, log kırmızı. İkisi de ancak ELLE bakınca çıktı.
 *
 * ⚠️ KAPSAMIN SINIRI (Amd6 Trade-off): bu watchdog "cron koştu ama task'ı
 * sessizce başarısız oldu mu" sorusunu çözer; **"cron süreci yaşıyor mu"
 * sorusunu ÇÖZMEZ**. Scheduler ölürse (süreç çökmesi, `DISABLE_CRON=1`)
 * watchdog da ölür ve sessizlik geri döner — bunu kapatmak harici bir monitör
 * ister (kapsam dışı, bilinçli kalıntı).
 */

/** Amd6 K1 — 09:00; gece cron'unun İÇİNE konamaz (tavuk-yumurta). */
const SCHEDULE_EXPR = '0 0 9 * * *';
const TIMEZONE = 'Europe/Istanbul';

/** Amd6 K2 — 24 saat + tolerans (DST geçişi ve gecikmeli koşum için). */
const WINDOW_HOURS = 26;

/**
 * S136 oracle — `refresh_tokens` anonimleştirmesi için **hâlâ yapılacak iş**
 * var mı? (`WATCHED_TASKS` → `pendingWorkOracle`, gerekçe orada.)
 *
 * Yüklem `cron/ttl-cleanup.ts` → `batchAnonymizeRefreshTokens` ile BİREBİR
 * aynıdır; cutoff sabiti oradan import edilir ki iki yer sessizce ayrışmasın.
 * `tenant_id` yüklemi YOK ve olmamalı: watchdog "herhangi bir tenant'ta iş
 * kaldı mı" sorusunu sorar; task da kapanmış işletmeler dâhil hepsini gezer
 * (ADR-066 PR-7).
 *
 * `LIMIT 1` + `EXISTS` semantiği: amaç saymak değil, varlık tespiti.
 * `cron_purger`'ın tablo geneli SELECT yetkisi mig 002:44'ten beri var.
 */
async function refreshTokensPendingWorkExists(
  db: Kysely<DB>,
): Promise<boolean> {
  const res = await sql<{ one: number }>`
    SELECT 1 AS one
      FROM refresh_tokens
     WHERE expires_at < now() - make_interval(days => ${REFRESH_TOKEN_GRACE_DAYS})
       AND (ip_address IS NOT NULL
            OR user_agent IS NOT NULL
            OR device_label IS NOT NULL)
     LIMIT 1
  `.execute(db);
  return res.rows.length > 0;
}

/**
 * ADR-067 K9 — a day later than the clean-up itself: an order that turned 30 days old after
 * last night's run is not late. Most nights there is nothing, so zero alone says nothing.
 */
async function platformContactsPending(db: Kysely<DB>): Promise<boolean> {
  const res = await sql`
    SELECT 1 FROM platform_orders
     WHERE contact_purged_at IS NULL AND created_at < now() - make_interval(days => ${PLATFORM_CONTACT_RETENTION_DAYS + 1})
     LIMIT 1`.execute(db);
  return res.rows.length > 0;
}

/**
 * Amd6 K3 — izlenen task'lar ve `deleted_count: 0` durumunun yorumu.
 *
 * ⚠️ `audit_logs` için 0 **NORMALDİR**: retention 2 yıl ve prod'daki en eski
 * kayıt 2026-07-04 → ilk gerçek silme 2028'de. Bu ayrım olmadan watchdog HER
 * GÜN yanlış alarm çalar, alarm yorgunluğu yaratır ve asıl sinyali gömerdi.
 * (2028 civarında bu istisna gözden geçirilmeli — o tarihten sonra 0 dönmesi
 * şüpheli hâle gelir.)
 *
 * 🔑 MUAFİYET ÖLÇÜTÜ (Amd6 K7'nin reddettiği yanlış-pozitif alarmı üretmemek
 * için): muafiyet "0 bazen olabilir" diye verilmez, **"0 yapısal olarak kesin
 * ve süreklidir"** diye verilir. `audit_logs` bunu karşılar (2028'e kadar HER
 * GÜN 0). Stokastik olarak nadiren 0 dönebilen bir task muaf tutulmaz — aksi
 * halde alarmın kapsadığı asıl sessiz-bozulma sınıfı da kapsamdan çıkar.
 *
 * ⚠️ `refresh_tokens` için 0 **ŞÜPHELİDİR** (S136 kararı, veriye dayalı):
 *   • Cutoff `expires_at < now() - 7 gün`, TTL 30 gün sliding → bir satır
 *     üretildikten **37 gün sonra** işlenmeye uygun hâle gelir. Yani bir
 *     gecenin adedi ≈ 37 gün önceki 24 saatte ÜRETİLEN satır adedi.
 *   • Satır her login'de VE her rotasyonda üretilir (RTR). Prod ölçümü
 *     (2026-10-07): 4434 satır / ~95 gün (en eski 2026-07-04) ≈ **günde ~47
 *     satır**. Kararlı durumda gecelik adet bu mertebededir, 0 değil.
 *   • Karşı tarafta korunan şey ağır: tablo force-RLS'li (mig 065) ve S135'te
 *     **ampirik** olarak gösterildi ki force-RLS altında context'siz/yanlış
 *     rolle koşan bir UPDATE/DELETE hata FIRLATMAZ, `rowCount=0` ile sessizce
 *     "başarılı" döner. Pool yanlış yapılandırılırsa (örn. `cron_purger`
 *     yerine `app_tenant`) bu task sessizce ölür ve IP/UA süresiz saklanır.
 *     Tam olarak bu watchdog'un var oluş sebebi.
 *
 * 🔑 S136 — `refresh_tokens`'ın YANLIŞ-POZİTİFİ ORACLE İLE KAPATILDI.
 * İlk yazımda bu task için "0 nadiren normal olabilir (tam gün kapanış), ama
 * yanlış alarm maliyeti sessiz KVKK ihlalinden düşüktür" diye bilinçli bir
 * yanlış-pozitif kabul edilmişti. Bu kabul GEREKSİZDİ: "0" iki ÇOK FARKLI şeyi
 * aynı sinyale yıkıyordu —
 *   (a) "yapacak iş YOKTU" (sağlıklı: 37 gün önce hiç token üretilmemiş veya
 *       uygun satırların PII'si zaten NULL'lanmış) ve
 *   (b) "iş VARDI ama yapılmadı" (gerçek sessiz bozulma: rol/yetki/pool kırık).
 * `refresh_tokens` task'ı anonimleştirmeye çevrildiği için guard yüklemi
 * (`… IS NOT NULL`) sayesinde (a) ile (b) artık **tek bir SELECT ile**
 * ayrıştırılabiliyor: aynı yüklemle hâlâ işlenmeyi bekleyen satır var mı?
 * Yoksa → alarm ÇALMAZ (yapacak iş yoktu). Varsa → alarm ÇALAR ve bu kez
 * yanlış-pozitif DEĞİLDİR. Amd6 K7'nin reddettiği alarm-yorgunluğu riski
 * böylece kapanır, kapsanan sessiz-bozulma sınıfı ise AYNEN korunur.
 *   → `zeroIsSuspicious: true` KALIR, ama `pendingWorkOracle` ile kapılanır.
 *
 * ⚠️ NEDEN YALNIZ BU TASK'A ORACLE: diğer üçünde "işlenmeyi bekleyen satır"
 * sorgusu, task'ın yüklemini (status/zaman) WATCHDOG'A KOPYALAMAK demektir ve
 * kopya ile asıl yüklem sessizce ayrışabilir (kardeş-artefakt drift'i). Burada
 * ayrışma riski yok çünkü cutoff sabiti `ttl-cleanup.ts`'ten **import ediliyor**
 * (`REFRESH_TOKEN_GRACE_DAYS`) ve guard yüklemi anonimleştirmenin kendi
 * tanımıdır — üç kolon NULL olduğunda satır tanım gereği "işlenmiş"tir.
 */
const WATCHED_TASKS = [
  { table: 'audit_logs', zeroIsSuspicious: false },
  { table: 'call_logs', zeroIsSuspicious: true },
  { table: 'print_jobs', zeroIsSuspicious: true },
  {
    table: 'refresh_tokens',
    zeroIsSuspicious: true,
    /** Sıfır alarmı ancak oracle "iş vardı" derse çalar (yukarı bkz.). */
    pendingWorkOracle: refreshTokensPendingWorkExists,
  },
  // ADR-056 K3 — 90-day purge. Empty until real sending ships, so zero deletes
  // are normal; the watch still alarms if the task leaves no trace at all.
  { table: 'email_deliveries', zeroIsSuspicious: false },
  // ADR-055 — signup cleanup (PR-1 "Sapma 2"). Zero is normal (signup closed or
  // quiet day); the watch proves the tasks RAN, which the security review made a
  // condition for giving `app_signup` LOGIN. `signup_fingerprints` gets two traces
  // per night (IP anonymise + 24-month delete); one is enough to count as "ran".
  { table: 'signup_requests', zeroIsSuspicious: false },
  { table: 'signup_invites', zeroIsSuspicious: false },
  { table: 'signup_fingerprints', zeroIsSuspicious: false },
  // ADR-061 — expired emailed account links; most nights there are none.
  { table: 'account_link_tokens', zeroIsSuspicious: false },
  // ADR-062 — both stay empty until an admin switches two-step sign-in on.
  { table: 'login_challenges', zeroIsSuspicious: false },
  { table: 'trusted_devices', zeroIsSuspicious: false },
  // ADR-065 K8 — runs with the screen closed too.
  { table: 'platform_events', zeroIsSuspicious: false },
  { table: 'platform_orders', zeroIsSuspicious: true, pendingWorkOracle: platformContactsPending },
] as const;

export interface RetentionWatchdogDeps {
  /** ⚠️ Amd6 K5 — `cron_purger` (BYPASSRLS) pool'u ZORUNLU, aşağıya bakın. */
  pool: Pool;
  db: Kysely<DB>;
}

interface PurgeTrace {
  table: string;
  deletedCount: number;
  createdAt: Date;
}

/**
 * Pencere içindeki `audit.purge` izlerini okur.
 *
 * ⚠️ Amd6 K5 — bu sorgu `tenant_id IS NULL` (sistem-actor) satırları okur ve
 * migration 063'ün SELECT policy'si NULL'ı **dışlar**. Yani `app_tenant` ile
 * koşulursa sonuç HER ZAMAN boş döner ve watchdog "hiç task koşmamış" sanıp
 * **sürekli yanlış alarm** üretir. `cron_purger` (BYPASSRLS + `audit_logs`
 * SELECT grant'i, Amd5'te canlıya indi) teknik bir zorunluluktur, tercih değil.
 */
async function readPurgeTraces(db: Kysely<DB>): Promise<PurgeTrace[]> {
  const res = await sql<{
    table: string | null;
    deleted_count: string | null;
    created_at: Date;
  }>`
    SELECT payload->>'table'         AS table,
           payload->>'deleted_count' AS deleted_count,
           created_at
      FROM audit_logs
     WHERE tenant_id IS NULL
       AND event_type = 'audit.purge'
       AND created_at > now() - make_interval(hours => ${WINDOW_HOURS})
     ORDER BY created_at DESC
  `.execute(db);

  return res.rows.flatMap((r) => {
    if (r.table === null) return [];
    // ⚠️ Bozuk payload SESSİZ GEÇMESİN (qa bulgusu): `Number('abc')` → NaN ve
    // `NaN === 0` false olduğu için şüpheli-sıfır kontrolü atlanır, yani alarm
    // hiç çıkmaz. Sayıya çevrilemeyen bir değer "0 silinmiş" sayılır
    // (fail-closed) — yanlış alarm, sessizlikten iyidir.
    const parsed = Number(r.deleted_count ?? 0);
    return [
      {
        table: r.table,
        deletedCount: Number.isFinite(parsed) ? parsed : 0,
        createdAt: r.created_at,
      },
    ];
  });
}

/**
 * Tek koşum — schedule dışında da çağrılabilir (test + elle doğrulama).
 * Bulunan alarmların metinlerini döner (boş dizi = her şey sağlıklı).
 */
export async function runRetentionWatchdog(
  deps: RetentionWatchdogDeps,
): Promise<string[]> {
  const lock = await tryAcquireLock(
    deps.pool,
    CRON_LOCK_IDS.RETENTION_WATCHDOG,
  );
  if (lock === null) {
    // Başka bir instance koşuyor — sessiz çık (ttl-cleanup deseni).
    logger.info('[watchdog] advisory lock alınamadı, atlanıyor');
    return [];
  }

  const alerts: string[] = [];
  try {
    const traces = await readPurgeTraces(deps.db);

    // ⚠️ Task başına TOPLA — "en yeni izi al" YANLIŞ olur (qa bulgusu, S134):
    // cron bir gecede iki kez koşabilir (`pm2 restart`, elle tetikleme) ve
    // İKİNCİ koşum daima `deleted_count: 0` bırakır (ilki zaten silmiştir).
    // En yeni ize bakan bir watchdog bu durumda **yanlış alarm** çalar — yani
    // sağlıklı bir sistemi arızalı gösterir, ki bu watchdog'un en büyük
    // başarısızlık modudur (alarm yorgunluğu). Doğru soru "bu task son 26
    // saatte anlamlı iş yaptı mı" → pencere içindeki toplam.
    const byTable = new Map<string, { traceCount: number; totalDeleted: number }>();
    for (const t of traces) {
      const cur = byTable.get(t.table) ?? { traceCount: 0, totalDeleted: 0 };
      byTable.set(t.table, {
        traceCount: cur.traceCount + 1,
        totalDeleted: cur.totalDeleted + t.deletedCount,
      });
    }

    for (const task of WATCHED_TASKS) {
      const agg = byTable.get(task.table);

      if (agg === undefined) {
        // Amd6 K3 — task hiç koşmamış (veya self-audit'i yazılamamış).
        alerts.push(
          `[watchdog] retention task '${task.table}' son ${WINDOW_HOURS} saatte audit.purge izi BIRAKMADI — cron koşmadı veya self-audit sessizce başarısız oldu`,
        );
        continue;
      }

      if (task.zeroIsSuspicious && agg.totalDeleted === 0) {
        // Amd6 K3 — 0 satır işlenmiş: retention sessizce ölmüş olabilir.
        // `audit_logs` bu kontrolden MUAF (2 yıl TTL → 2028'e kadar 0 normal).
        //
        // S136 — oracle'ı olan task'ta "iş yoktu" ile "iş vardı yapılmadı"
        // ayrıştırılır (gerekçe `WATCHED_TASKS`'ta). Oracle'ın KENDİSİ
        // patlarsa alarmı YUTMUYORUZ: dış `catch` zaten "watchdog KOŞAMADI"
        // alarmını üretir — sessizliğe düşmek en kötü sonuçtur.
        if ('pendingWorkOracle' in task) {
          const pending = await task.pendingWorkOracle(deps.db);
          if (!pending) {
            logger.info(
              { task: task.table },
              '[watchdog] 0 işlendi ama bekleyen iş de YOK — sağlıklı, alarm çalınmadı',
            );
            continue;
          }
        }
        alerts.push(
          `[watchdog] retention task '${task.table}' koştu ama deleted_count=0 — RLS context'i veya yetki sessizce kırılmış olabilir`,
        );
      }
    }

    if (alerts.length === 0) {
      logger.info(
        {
          tasks: [...byTable].map(
            ([table, a]) => `${table}:${a.totalDeleted}(${a.traceCount}iz)`,
          ),
        },
        '[watchdog] retention sağlıklı — izlenen her task iz bıraktı',
      );
      return alerts;
    }

    for (const message of alerts) {
      // Amd6 K4 — yeni Sentry yüzeyi açılmaz: sentetik Error mevcut
      // `captureError` kanalından geçer, yani ADR-040'ın `beforeSend` →
      // `deepRedact` PII temizliği aynen uygulanır ve event Sentry'de `error`
      // seviyesinde görünür (mevcut alert kuralları yakalar).
      // `logger.error` ikinci iz: Sentry kapalıyken (DSN yok) tek kayıt odur.
      logger.error({ alert: message }, '[watchdog] SESSİZ BOZULMA ALARMI');
      captureError(new Error(message));
    }
    return alerts;
  } catch (err) {
    // Amd6 K7 — watchdog kendi başarısızlığını YUTMAZ. `ttl-cleanup.ts`'in
    // task'ları hatayı `logger.error`'a yazıp yutuyor ve S134'te bulunan
    // sessizliğin kaynağı tam olarak buydu; alarmın kendisi aynı tuzağa
    // düşerse "alarmı izleyen alarm yok" durumu doğar. Prefix bulgu-alarmından
    // AYRI ki Sentry'de ikisi karışmasın.
    logger.error({ err }, '[watchdog] KOŞAMADI — kontrol sorgusu başarısız');
    captureError(
      err instanceof Error
        ? err
        : new Error(`[watchdog] koşamadı: ${String(err)}`),
    );
    return alerts;
  } finally {
    await lock.release();
  }
}

/**
 * Schedule'ı kurar. `startTtlCleanup` deseni: `ScheduledTask` döner (test ve
 * kapanışta `.stop()` için).
 */
export function startRetentionWatchdog(
  deps: RetentionWatchdogDeps,
): ScheduledTask {
  const task = cron.schedule(
    SCHEDULE_EXPR,
    () => {
      void runRetentionWatchdog(deps);
    },
    { timezone: TIMEZONE },
  );
  logger.info(
    { schedule: SCHEDULE_EXPR, timezone: TIMEZONE, windowHours: WINDOW_HOURS },
    '[watchdog] retention watchdog kuruldu',
  );
  return task;
}
