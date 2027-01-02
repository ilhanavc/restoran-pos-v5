import 'dotenv/config';
import { initSentry, captureError } from './observability/sentry.js';
import { currentReleaseId } from './observability/release.js';
import { createGracefulShutdown } from './shutdown.js';
import { createServer } from 'node:http';
import { sql } from 'kysely';
import {
  createPool,
  createKysely,
} from '@restoran-pos/db';
import { buildApp } from './app';
import { createRealtimeServer } from './realtime/server.js';
import { buildMostRecentPendingCall } from './realtime/pending-caller-replay.js';
import { resolveCallerStationUserId } from './realtime/caller-station-lookup.js';
import { startTtlCleanup } from './cron/ttl-cleanup.js';
import { startRetentionWatchdog } from './cron/retention-watchdog.js';
import { startSubscriptionSweep } from './cron/subscription-sweep.js';
import { startSubscriptionCacheRefresher } from './subscriptions/cache-refresher.js';
import { logger } from './logger.js';
import { assertAuthConfig } from './config/authConfig.js';
import { assertReceiptTextConfig } from './config/receiptTextConfig.js';
import { assertTenantResolution } from './config/tenantResolutionGuard.js';
import { runOpsReadonlyCheck, runStartupCatalogCheck } from './config/catalogStartupCheck.js';
import { buildEmailSender, isEmailSendingAvailable } from './email/build-email-sender.js';
import { startEmailDailySummary } from './email/email-daily-summary.js';
import { createKyselyEmailLedger } from './email/email-ledger.js';
import { createKyselyLegalRegisterReader, startLegalRegisterCheck } from './legal/legal-register-check.js';
import { resolveSignupConfig } from './signup/config.js';
import { startPlatform } from './platform/startup.js';
import { startDelivery } from './delivery/startup.js';
import { createDeliveryDesk } from './delivery/desk.js';
import { createDeliveryWorker } from './delivery/worker.js';
import { subscriptionCache } from './subscriptions/cache.js';
import { readSupportContact } from './routes/subscription.js';
import { startClosureJob } from './tenant-closure/closure-job.js';
import { resolveTenantRetention } from './tenant-closure/config.js';
import { resolveTenantExportDir } from './tenant-export/config.js';
import { createTenantExports } from './tenant-export/tenant-exports.js';

// ADR-040 — Sentry'yi mümkün olan en erken (dotenv'den sonra) başlat.
// DSN yoksa no-op; hiçbir şeyi bloke etmez.
initSentry();

const port = process.env['PORT'] ?? 3001;

const accessSecret = process.env['JWT_ACCESS_SECRET'];
if (accessSecret === undefined || accessSecret.length < 32) {
  throw new Error(
    'JWT_ACCESS_SECRET is required (min 32 chars) — set it in .env',
  );
}

// ADR-004 Amendment 2 — Print Agent JWT (user JWT'den ayrı secret;
// compromise blast radius daraltılır). HS256, type='agent'/'agent_refresh'
// claim ile user token'larından izole; `requireAgentJwt` middleware verify.
const agentSecret = process.env['JWT_AGENT_SECRET'];
if (agentSecret === undefined || agentSecret.length < 32) {
  throw new Error(
    'JWT_AGENT_SECRET is required (min 32 chars) — set it in .env',
  );
}

// ADR-002 §11.2 (Amd5) — RTR grace penceresi yapılandırması fail-fast doğrulanır;
// üst sınırı aşan/geçersiz değer sessizce güvenlik penceresini genişletemesin.
assertAuthConfig();
// ADR-045 K9 — fiş metni kill-switch'i: yazım hatalı bir değer, operatörün
// "kapattım" sandığı anahtarı sessizce açık bırakmasın.
assertReceiptTextConfig();

// MIM-7 (DD triyajı B — ucuz mitigasyon, ADR-002 fail-fast disiplini): prod'da
// TENANT_ID fail-fast. Env unutulursa sessizce placeholder tenant'a
// (000...001) düşmek YANLIŞ-TENANT scope'una yol açar — tüm sorgular var
// olmayan tenant'a gider → sessiz kırık (login/veri boş). GUV-2 (DATABASE_URL)
// ile birebir aynı disiplin: prod'da erken+gürültülü çök. Dev/test'te
// placeholder korunur (kolaylık). Tam çok-tenant tenant türetme (bootstrap-dışı,
// JWT/istekten) = v5.1 (MIM-7 gövdesi, ADR gerektirir).
const tenantIdEnv = process.env['TENANT_ID'];
if (
  process.env['NODE_ENV'] === 'production' &&
  (tenantIdEnv === undefined || tenantIdEnv === '')
) {
  throw new Error(
    'TENANT_ID is required in production — placeholder tenant fallback reddedildi (MIM-7)',
  );
}
// Geliştirme varsayılanı = seed'in işletmesi (packages/db/src/seed.ts), denetim N-227.
const tenantId = tenantIdEnv ?? '00000000-0000-7000-8000-000000000001';

// GUV-2 (DD triyajı A) — prod'da DATABASE_URL fail-fast. Env unutulursa
// sessizce lokal dev DB'ye düşmek prod'da veri tutarsızlığı/yanlış-DB felaketi
// olurdu; JWT secret fail-fast'i (yukarı) ile aynı disiplin. Dev/test'te
// varsayılan korunur (kolaylık).
const databaseUrlEnv = process.env['DATABASE_URL'];
if (
  process.env['NODE_ENV'] === 'production' &&
  (databaseUrlEnv === undefined || databaseUrlEnv === '')
) {
  throw new Error(
    'DATABASE_URL is required in production — dev DB fallback reddedildi (GUV-2)',
  );
}
const databaseUrl =
  databaseUrlEnv ?? 'postgresql://postgres:postgres@localhost:5432/pos_dev';

// Denetim N-89 — istemci 15 sn'de vazgeçer ama sorgu sınırsız sürebilirdi; takılan
// birkaç istek 10 bağlantının hepsini tutup kasayı kilitlerdi.
const pool = createPool({
  connectionString: databaseUrl,
  connectionTimeoutMillis: 10_000,
  statementTimeoutMillis: 30_000,
});
const db = createKysely(pool);

// ADR-041 Amd5 K2 — TTL-cleanup cron'unun AYRI bağlantısı (`cron_purger`,
// BYPASSRLS). Gerekçe: `audit_logs` force-RLS'li ve cron'un üç işi
// **`tenant_id IS NULL`** üzerinde çalışıyor (sistem-actor self-audit INSERT'i
// + NULL-tenant retention DELETE'i). Bunlar `withTenant` ile ÇÖZÜLEMEZ —
// helper geçersiz UUID'de transaction'ı hiç açmaz (fail-closed). app_tenant
// (NOBYPASSRLS) ile denenirse policy `WITH CHECK` reddeder ve cron'un
// try/catch'i hatayı yutar → **retention sessizce ölür** (KVKK).
//
// ⚠️ Env YOKSA app pool'una DÜŞMEK YASAK (Amd5 K2): sessizce yanlış rolle
// koşmak tam olarak yukarıdaki sessiz ölümü üretir. Prod'da fail-fast
// (GUV-2/M4 disiplini), dev/test'te cron başlatılmaz + görünür uyarı.
const cronDatabaseUrlEnv = process.env['CRON_DATABASE_URL'];
if (
  process.env['NODE_ENV'] === 'production' &&
  (cronDatabaseUrlEnv === undefined || cronDatabaseUrlEnv === '')
) {
  throw new Error(
    'CRON_DATABASE_URL is required in production — app pool fallback reddedildi (ADR-041 Amd5 K2: NULL-tenant retention sessizce ölür)',
  );
}
const cronPool =
  cronDatabaseUrlEnv !== undefined && cronDatabaseUrlEnv !== ''
    ? // Her zamanlanmış görev kilidi için bir, sorguları için bir bağlantı ister.
      // Uzayan temizlik ile gözetim çakışınca 2 bağlantı ikisini de sonsuza dek
      // bekletirdi (denetim N-93). Üst sınır 3: iki kilit + bir sorgu. Rolün
      // sunucudaki sınırı 4'tür (deploy.md §6.1.1); önceki süreçten kalan bağlantıya
      // yer kalsın, yoksa API açılışta "too many connections" ile düşerdi.
      createPool({ connectionString: cronDatabaseUrlEnv, max: 3 })
    : null;
const cronDb = cronPool !== null ? createKysely(cronPool) : null;

// ⚠️ Güvenlik denetimi (S134) — BYPASSRLS credential'ını process env'inden
// KALDIR. Pool kurulduktan sonra bağlantı dizesine ihtiyaç yok; env'de kalırsa
// herhangi bir bağımlılık `process.env`'den okuyup KENDİ BYPASSRLS pool'unu
// açabilir. ADR-002 §13.5 A1 bunu "process boundary ihlali = supply-chain
// incident" diye adlandırıyor; in-process ikinci pool (Amd3 Karar 2) bilinçli
// bir sapma olduğu için bu azaltım bedavaya alınır.
// (cronPool/cronDb yalnız startTtlCleanup'a ve M5'e verilir — buildApp ve
// realtime app pool'unu alır, yani API kodundan bu pool'a sızma yolu yoktur.)
if (cronDatabaseUrlEnv !== undefined) {
  delete process.env['CRON_DATABASE_URL'];
}

// ADR-055 K3.1 / K9 — self-service signup pool (`app_signup`: EXECUTE on the two
// SECURITY DEFINER signup functions, NO table privilege). `SIGNUP_ENABLED` is off
// by default → the pool is never opened and a missing env is not an error. When
// on but the URL is missing, signup stays closed (404) and an alarm is raised.
// `signupDb` is handed to the signup router ONLY (plus the startup checks below).
const signupConfig = resolveSignupConfig(process.env);
const signupDatabaseUrlEnv = process.env['SIGNUP_DATABASE_URL'];
const signupProblems = [...signupConfig.problems];
if (signupConfig.enabled && (signupDatabaseUrlEnv === undefined || signupDatabaseUrlEnv === '')) {
  signupProblems.push('SIGNUP_ENABLED=1 ama SIGNUP_DATABASE_URL yok — kayıt uçları 404 davranır (ADR-055 K3.1)');
}
for (const problem of signupProblems) {
  logger.error(`[signup] ${problem}`);
  captureError(new Error(`[signup] ${problem}`));
}
const signupPool =
  signupConfig.enabled && signupDatabaseUrlEnv !== undefined && signupDatabaseUrlEnv !== ''
    ? createPool({ connectionString: signupDatabaseUrlEnv, max: 2 })
    : null;
const signupDb = signupPool !== null ? createKysely(signupPool) : null;
// Same reasoning as CRON_DATABASE_URL above (S134): no dependency may read the
// credential from the environment and open its own pool.
if (signupDatabaseUrlEnv !== undefined) {
  delete process.env['SIGNUP_DATABASE_URL'];
}

// ADR-065 K3 — platform admin screen pool (`app_platform`) + M8. Not awaited: the
// screen answers 404 until M8 has passed, and a wrong setting only alarms.
const platform = startPlatform({ env: process.env, logger, captureError });

// ADR-067 K12 — food delivery platforms. Off by default; a wrong setting only alarms.
const delivery = startDelivery({ env: process.env, logger, captureError });

// M4 (ADR-041 Amendment 1) — RLS'in gerçekten ısırdığının runtime kanıtı.
// Prod'da uygulama `app_tenant` (NOBYPASSRLS) rolüyle bağlanmalı; superuser
// veya BYPASSRLS bir rolle bağlanırsa `FORCE ROW LEVEL SECURITY` **sessizce
// etkisiz** olur (tüm tenant izolasyonu kağıt üstünde kalır, hata vermez).
// Bu, çok-tenant için en tehlikeli footgun → prod'da fail-fast. Dev/CI
// postgres superuser kullandığından yalnız NODE_ENV=production'da koşar
// (GUV-2 / MIM-7 fail-fast disiplini). Beklenir (denetim N-22): yanlış rolle
// tek bir istek bile karşılanmadan süreç kapanır.
if (process.env['NODE_ENV'] === 'production') {
  await (async () => {
    try {
      const result = await sql<{
        rolbypassrls: boolean;
        rolsuper: boolean;
      }>`select rolbypassrls, rolsuper from pg_roles where rolname = current_user`.execute(
        db,
      );
      const role = result.rows[0];
      if (role === undefined || role.rolbypassrls || role.rolsuper) {
        logger.error(
          { rolbypassrls: role?.rolbypassrls, rolsuper: role?.rolsuper },
          '[api] M4 FAIL: uygulama BYPASSRLS/superuser rolüyle bağlı — RLS sessizce etkisiz. DATABASE_URL app_tenant (NOBYPASSRLS) olmalı. Kapatılıyor.',
        );
        process.exit(1);
      }
      logger.info('[api] M4 OK: DB rolü NOBYPASSRLS (RLS enforcement aktif)');
    } catch (err) {
      logger.error(
        { err: err instanceof Error ? err.message : String(err) },
        '[api] M4: DB rol doğrulaması başarısız — kapatılıyor',
      );
      process.exit(1);
    }
  })();
}

// M5 (ADR-041 Amendment 5 K3) — M4'ün SİMETRİĞİ. M4 "app pool bypass
// ETMEMELİ" der; M5 tam tersini garanti eder: cron pool **bypass ETMELİ**.
// Etmezse `tenant_id IS NULL` self-audit INSERT'i policy'ye takılır, cron'un
// try/catch'i yutar ve retention **sessizce** ölür — yani yanlış yapılandırma
// gürültü çıkarmaz. M4 ile aynı fail-fast disiplini.
//
// ⚠️ Koşul `rolbypassrls && !rolsuper` — İKİ yönlü (güvenlik denetimi bulgusu).
// İlk hâli yalnız "bypass edebiliyor mu" diye soruyordu (`OR rolsuper`), çünkü
// superuser `rolbypassrls=false` olsa da RLS'i bypass eder. Ama o koşul
// `CRON_DATABASE_URL` yanlışlıkla `postgres` süperuserını taşırsa **GEÇER** ve
// API sürecine tam-süperuser bir in-process pool verirdi: her tabloda sınırsız
// UPDATE/DELETE, `audit_logs` UPDATE dahil → migration 063'ün kurduğu
// "denetim izi değiştirilemez" garantisi tam olarak kaybolurdu.
// Doğru talep: bypass ETMELİ **ama** süperuser OLMAMALI — yani tam olarak
// `cron_purger` gibi dar yetkili bir rol. M4 ile simetri de böylece tamamlanır:
//   M4 → !rolbypassrls && !rolsuper   (app pool: bypass etmemeli)
//   M5 →  rolbypassrls && !rolsuper   (cron pool: bypass etmeli)
// Her ikisinde `!rolsuper` var: süperuser hiçbir runtime bağlantısında istenmez.
// Dev/test etkilenmez — M5 yalnız NODE_ENV=production'da koşar.
if (process.env['NODE_ENV'] === 'production' && cronDb !== null) {
  await (async () => {
    try {
      const result = await sql<{
        rolbypassrls: boolean;
        rolsuper: boolean;
      }>`select rolbypassrls, rolsuper from pg_roles where rolname = current_user`.execute(
        cronDb,
      );
      const role = result.rows[0];
      if (role === undefined || !role.rolbypassrls || role.rolsuper) {
        logger.error(
          { rolbypassrls: role?.rolbypassrls, rolsuper: role?.rolsuper },
          '[api] M5 FAIL: cron bağlantısı BYPASSRLS + non-superuser OLMALI. BYPASSRLS değilse NULL-tenant self-audit/retention sessizce kırılır; superuser ise API sürecine sınırsız yetki girer ve audit_logs değiştirilemezliği kaybolur. CRON_DATABASE_URL cron_purger olmalı. Kapatılıyor.',
        );
        process.exit(1);
      }
      logger.info(
        '[api] M5 OK: cron bağlantısı BYPASSRLS + non-superuser (NULL-tenant retention aktif)',
      );
    } catch (err) {
      logger.error(
        { err: err instanceof Error ? err.message : String(err) },
        '[api] M5: cron DB rol doğrulaması başarısız — kapatılıyor',
      );
      process.exit(1);
    }
  })();
}

// M7 (ADR-055 K3.1, M4 emsali) — the signup pool must NOT bypass RLS and must
// not be a superuser: its whole safety is "EXECUTE on two functions, nothing
// else". Unlike M4/M5 this runs in every environment, because the pool exists
// only when SIGNUP_ENABLED=1 was set on purpose. Wrong role → the process exits.
// Awaited like M4/M5, so no signup request is served before it passes,
// and it pins the role NAME too: any other NOBYPASSRLS role would be wrong as well.
if (signupDb !== null) {
  await (async () => {
    try {
      const result = await sql<{
        rolname: string;
        rolbypassrls: boolean;
        rolsuper: boolean;
      }>`select rolname, rolbypassrls, rolsuper from pg_roles where rolname = current_user`.execute(
        signupDb,
      );
      const role = result.rows[0];
      if (role === undefined || role.rolname !== 'app_signup' || role.rolbypassrls || role.rolsuper) {
        logger.error(
          { rolname: role?.rolname, rolbypassrls: role?.rolbypassrls, rolsuper: role?.rolsuper },
          '[api] M7 FAIL: kayıt bağlantısı app_signup rolüyle bağlı değil ya da BYPASSRLS/superuser. SIGNUP_DATABASE_URL app_signup (NOBYPASSRLS, tablo yetkisiz) olmalı. Kapatılıyor.',
        );
        process.exit(1);
      }
      logger.info('[api] M7 OK: kayıt bağlantısı app_signup + NOBYPASSRLS + non-superuser');
    } catch (err) {
      logger.error(
        { err: err instanceof Error ? err.message : String(err) },
        '[api] M7: kayıt DB rol doğrulaması başarısız — kapatılıyor',
      );
      process.exit(1);
    }
  })();
}

// M6 (ADR-054 K4) — katalog bekçisi, her havuz kendi rolüyle (app → app_tenant,
// cron → cron_purger). YALNIZ ALARM: ihlalde tek logger.error + Sentry, süreç
// ÇIKMAZ ve listen'i beklemez (fire-and-forget; fonksiyon reject etmez).
// M4/M5 gibi yalnız prod: dev/test'te app pool süper kullanıcıdır, sinyal üretmez.
// Gerekçe ve fail-closed rol kuralı: config/catalogStartupCheck.ts
if (process.env['NODE_ENV'] === 'production') {
  void runStartupCatalogCheck(
    [
      { name: 'app', db },
      ...(cronDb !== null ? [{ name: 'cron', db: cronDb }] : []),
      // ADR-055 K3.1 — only exists with SIGNUP_ENABLED=1.
      ...(signupDb !== null ? [{ name: 'signup', db: signupDb }] : []),
      // ADR-065 — only exists with PLATFORM_ENABLED=1.
      ...(platform.runtime !== null ? [{ name: 'platform', db: platform.runtime.db }] : []),
    ],
    { logger, captureError },
  );
  void runOpsReadonlyCheck(db, { logger, captureError });
}

// ADR-042 K4 — tenant çözümü açılış guard'ı (eski M6 sunset guard'ın yerine).
//
// `tenants > 1` ARTIK BİR HATA DEĞİL: ADR-042 tenant'ı işletme kodundan ve
// refresh token önekinden çözüyor, yani ikinci işletme desteklenen bir durum.
// Guard kaldırılmadı, DÖNÜŞTÜRÜLDÜ — artık çözüm mekanizmasının kendi sessiz
// başarısızlıklarına bakıyor. Gerekçe: config/tenantResolutionGuard.ts
//
// ⚠️ İçinde PROD'DA FAIL-FAST eden tek bir kontrol var: `TENANT_ID`'nin
// işaret ettiği tenant gerçekten yoksa, slug'sız girişlerin ve öneksiz
// token'ların TAMAMI sessizce 401 olur (force-RLS'te context'siz okuma hata
// fırlatmaz, 0 satır döner) — yani kesinti hiç log üretmeden yaşanır.
//
// Guard ayrıca varsayılan tenant'ın slug'ını rate-limit anahtar üreticisine
// besler (ADR-042'nin kabul edilen 2× bütçe artığının kapanışı).
await assertTenantResolution(db, tenantId);

// ADR-016 §11 — Caller bridge shared secret. `undefined` ise bridge endpoint'i
// fail-closed (401). Prod kurulumda set edilir; dev/CI'da opsiyonel.
const bridgeToken = process.env['BRIDGE_TOKEN'];

process.on('unhandledRejection', (reason) => {
  // Normalize reason to avoid leaking DB connection strings or tokens from
  // raw Error messages (e.g. pg driver errors contain DATABASE_URL).
  const safeReason =
    reason instanceof Error
      ? { name: reason.name, message: reason.message.replace(/:[^@\s]+@/g, ':***@') }
      : { raw: String(reason).slice(0, 200) };
  logger.error({ reason: safeReason }, '[api] unhandledRejection');
});

// ADR-010 + ADR-020 K12 — Realtime io, app'e referans olarak geçecek
// (kitchen.orderSent / kitchen.itemStatusChanged / order:* emit'leri
// için). Wire sırası kritik: io → app → httpServer.on('request', app).
//
// 1. Bare http server (henüz request listener yok)
const httpServer = createServer();

// 2. Socket.IO realtime — bare httpServer'a upgrade handler attach eder
const realtime = createRealtimeServer({
  httpServer,
  accessSecret,
  webOrigin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173',
  // ADR-016 §11 — caller-station room auto-join. Bu lookup GEÇİLMEZSE
  // handshake'teki join bloğu hiç çalışmaz → emitIncomingCall hep BOŞ odaya
  // gider → popup yapısal ölü (S86 canlı bulgu; #301 io-wiring'in kardeşi).
  // ADR-041 F4d — tenant_settings RLS'e alındı; lookup withTenant sarımıyla
  // ayrı modülde (test edilebilirlik: index.ts bootstrap'ı unit-test edilemez).
  callerStationLookup: (stationTenantId) =>
    resolveCallerStationUserId(db, stationTenantId),
  // ADR-016 §11 (S104) — istasyon yeniden bağlanınca son cevapsız çağrının
  // (≤5 dk) telafi emit'i; socket kopukken kaybolan popup'ı kurtarır.
  pendingCallReplay: (replayTenantId) =>
    buildMostRecentPendingCall(db, replayTenantId, 300),
});

// ADR-056 PR-1/PR-2 — transactional email sender (app pool). `EMAIL_PROVIDER` unset →
// `disabled`. PR-3: `brevo` renders the Turkish templates; links come from WEB_ORIGIN
// (missing/invalid → disabled). Built before the app: ADR-055 PR-2's signup routes take it.
const emailSender = buildEmailSender({ env: process.env, db, logger, captureError });

// ADR-057 K3.5 — legal text register vs manifest, checked once (app pool). With
// SIGNUP_ENABLED unset no query is made; a mismatch only alarms, never stops the API.
// The signup routes read `isLegalRegisterCurrent()` per request (404 when false).
const legalRegister = startLegalRegisterCheck({
  env: process.env,
  readCurrentRows: createKyselyLegalRegisterReader(db),
  logger,
  captureError,
});

// ADR-066 K3 — "Verilerimi indir". No directory → the feature is off (404); a wrong
// one alarms and never stops the API.
const exportDirectory = resolveTenantExportDir(process.env);
if (exportDirectory.problem !== null) {
  logger.error(`[tenant-export] ${exportDirectory.problem}`);
  captureError(new Error(`[tenant-export] ${exportDirectory.problem}`));
}
const tenantExports =
  exportDirectory.dir !== null
    ? createTenantExports({ db, dir: exportDirectory.dir, logger, captureError })
    : null;

// ADR-066 K1.2 — how long the data of a locked business is kept. No number → no warning
// is sent and no date is shown. The warning tells people to download their data, so it is
// not sent either while that is switched off.
const retention = resolveTenantRetention(process.env, tenantExports !== null);
if (retention.problem !== null) {
  logger.error(`[tenant-closure] ${retention.problem}`);
  captureError(new Error(`[tenant-closure] ${retention.problem}`));
}

// ADR-067 Amd1 — tells the platforms what was decided. Exists only while the door is open.
const deliveryDesk = createDeliveryDesk({ db, io: realtime.io });
const deliveryWorker =
  delivery === null
    ? null
    : createDeliveryWorker({
        db, desk: deliveryDesk, config: delivery, alarm: captureError,
        isLocked: (id) => subscriptionCache.isLocked(id),
      });

// 3. Express app — io referansı ile build (deps.io tanımlı; ordersRouter
//    ve diğer route'lar emit edebilir)
const app = buildApp({
  pool,
  db,
  accessSecret,
  agentSecret,
  tenantId,
  webOrigin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173',
  io: realtime.io,
  ...(bridgeToken !== undefined ? { bridgeToken } : {}),
  emailSender,
  legalRegister,
  signup: { db: signupDb, config: signupConfig },
  tenantExports,
  retentionDays: retention.days,
  platform: {
    runtime: platform.runtime,
    isMailSent: async (key) => (await createKyselyEmailLedger(db).findDelivery(key))?.status === 'sent',
  },
  delivery: {
    config: delivery,
    desk: deliveryDesk,
    ...(deliveryWorker !== null ? { kick: (id: string) => deliveryWorker.kick(id), guardShop: (id: string) => deliveryWorker.guardShop(id) } : {}),
  },
});

// 4. HTTP request handler olarak app'i bağla (Socket.IO upgrade events
//    ayrı path'te akmaya devam eder)
httpServer.on('request', app);

httpServer.listen(port, () => {
  logger.info({ port }, '[api] Listening on http://localhost:%s', String(port));
  // ADR-047 K9 — one startup line naming the live release (pos-release layout only).
  const releaseId = currentReleaseId();
  logger.info({ releaseId: releaseId ?? null }, '[api] Sürüm: %s', releaseId ?? 'bilinmiyor (pos-release dışı)');
});

// ADR-050 K3 — cron tasks are collected so the shutdown handler can stop them first.
const cronTasks: Array<{ stop: () => unknown }> = [];

// ADR-053 K3.4 — subscription gate cache (app pool, one SELECT every 30 s). Always
// on: it is enforcement, not housekeeping, so DISABLE_CRON does not switch it off.
// Fail-open on DB errors (K3.5); `tenantId` (TENANT_ID) is never refused (K3.6).
cronTasks.push(startSubscriptionCacheRefresher({ db, liveTenantId: tenantId, logger, captureError }));

// ADR-067 Amd1 — a decision that is waiting to be sent is not housekeeping either.
if (deliveryWorker !== null) {
  deliveryWorker.start();
  cronTasks.push(deliveryWorker);
}

// ADR-066 K3.8 — files with customer data must go after 24 hours, so DISABLE_CRON does
// not switch this off either. The first run also closes jobs a dead process left.
if (tenantExports !== null) {
  void tenantExports.cleanUp().catch(captureError);
  cronTasks.push(tenantExports.schedule());
}

// ADR-002 §13 — TTL cleanup cron. Test ortamında ve DISABLE_CRON=1 ile devre dışı.
if (process.env['NODE_ENV'] !== 'test' && process.env['DISABLE_CRON'] !== '1') {
  // ADR-056 K8.3 — daily email summary line (app pool reads the PII-free ledger).
  // Only when email is on: a disabled sender has nothing to summarise.
  if (isEmailSendingAvailable(emailSender)) {
    cronTasks.push(
      startEmailDailySummary({ ledger: createKyselyEmailLedger(db), logger, captureError }),
    );
  }
  // ADR-041 Amd5 K2/K5 — cron ARTIK cron_purger (BYPASSRLS) pool'uyla koşar:
  // audit_logs force-RLS'li ve cron'un NULL-tenant INSERT/DELETE'leri
  // app_tenant ile imkânsız. Env yoksa cron BAŞLATILMAZ (prod'da yukarıda
  // fail-fast; burası dev/test yolu) — app pool'a düşmek retention'ı sessizce
  // yanlış rolle koşturmak olurdu.
  if (cronPool !== null && cronDb !== null) {
    cronTasks.push(startTtlCleanup({ pool: cronPool, db: cronDb }));
    // ADR-041 Amd6 — retention watchdog (09:00): gece cron'unun üç task'ının
    // gerçekten koştuğunu `audit.purge` izlerinden doğrular. Aynı pool ŞART
    // (K5): izler `tenant_id IS NULL` ve mig 063'ün SELECT policy'si NULL'ı
    // dışlıyor → app_tenant ile sürekli yanlış alarm üretirdi.
    cronTasks.push(startRetentionWatchdog({ pool: cronPool, db: cronDb }));
    // ADR-053 K4 — hourly subscription sweep (:10). Same cron_purger pool: its
    // only write path is lock_subscription(); TENANT_ID is never passed to it.
    // ADR-056 PR-4 — trial-ending/locked e-mails ride the same run but read admins'
    // addresses with the APP pool (withTenant), never with cron_purger. No-op while
    // the sender is `disabled`.
    cronTasks.push(
      startSubscriptionSweep({
        db: cronDb,
        liveTenantId: tenantId,
        captureError,
        // ADR-055 K7.2 — daily trial order-volume alarm counts with the APP pool.
        appDb: db,
        notices: {
          db,
          sender: emailSender,
          ledger: createKyselyEmailLedger(db),
          liveTenantId: tenantId,
          captureError,
        },
        ...(retention.days === null
          ? {}
          : {
              closureNotices: {
                cronDb,
                appDb: db,
                sender: emailSender,
                liveTenantId: tenantId,
                retentionDays: retention.days,
                captureError,
              },
            }),
      }),
    );
    // ADR-066 K4 — closes and deletes what the owner approved; not even scheduled
    // without a retention period.
    if (retention.days !== null) {
      cronTasks.push(
        startClosureJob({
          cronDb,
          appDb: db,
          sender: emailSender,
          ownerEmail: readSupportContact(process.env)?.email ?? null,
          liveTenantId: tenantId,
          retentionDays: retention.days,
          captureError,
        }),
      );
    }
  } else {
    logger.warn(
      '[api] TTL-cleanup cron, retention watchdog VE abonelik süpürmesi BAŞLATILMADI: CRON_DATABASE_URL yok. audit_logs/call_logs/print_jobs retention KOŞMUYOR, süresi dolan abonelik kilitlenmiyor ve bunu bildirecek alarm da YOK (ADR-041 Amd5 K2 + Amd6 K5, ADR-053 K4).',
    );
  }
}

// ADR-050 K3 — graceful shutdown. PM2 sends SIGINT (kill_timeout must be ≥ 8 s, see
// deploy.md §11); systemd/docker would send SIGTERM. `realtime.shutdown()` = io.close(),
// which disconnects sockets AND closes the HTTP server, resolving once connections end.
const shutdown = createGracefulShutdown({
  stopAccepting: () => realtime.shutdown(),
  closeIdle: () => httpServer.closeIdleConnections(),
  forceClose: () => httpServer.closeAllConnections(),
  tasks: cronTasks,
  // ADR-056 K3.4 — stop accepting email and let the in-memory queue drain (≤ 5 s, in
  // parallel with the HTTP drain), awaited before the pools close so the ledger
  // outcome is still written. Whatever is left stays `queued` in the ledger.
  backgroundDrains: [
    () => emailSender.drain(5_000),
    // Its transaction holds a connection the pool would wait for.
    () => tenantExports?.stop() ?? Promise.resolve(),
    // ADR-067 — a platform that has just said yes should still get its bill. What does not
    // fit in is tried again after the start.
    () => Promise.race([deliveryWorker?.stop() ?? Promise.resolve(), new Promise<void>((r) => setTimeout(r, 5_000).unref())]),
  ],
  pools: [pool, ...(cronPool !== null ? [cronPool] : []), ...(signupPool !== null ? [signupPool] : []), ...(platform.pool !== null ? [platform.pool] : [])],
  log: (msg, extra) => logger.info(extra ?? {}, msg),
  exit: (code) => process.exit(code),
});
process.on('SIGINT', (signal) => void shutdown(signal));
process.on('SIGTERM', (signal) => void shutdown(signal));
