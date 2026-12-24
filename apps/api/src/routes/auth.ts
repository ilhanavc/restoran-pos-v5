import {
  Router,
  type NextFunction,
  type Request,
  type Response,
  type Router as ExpressRouter,
} from 'express';
import rateLimit from 'express-rate-limit';
import type { Kysely } from 'kysely';
import {
  createUsersRepository,
  withTenant,
  type DB,
} from '@restoran-pos/db';
import {
  LoginRequestSchema,
  RefreshRequestSchema,
  type LoginChallenge,
  type RefreshResponse,
} from '@restoran-pos/shared-types';
import { verifyPassword } from '../auth/password';
import { ACCESS_TTL_SECONDS, startSession, toUserPublic } from '../auth/session.js';
import { isDeviceTrusted, startChallenge } from '../auth/two-step.js';
import type { EmailSender } from '../email/email-sender.js';
import {
  setRefreshCookie,
  clearRefreshCookie,
  REFRESH_COOKIE_NAME,
  trustedDeviceCookieName,
} from '../auth/cookie';
import {
  isSameTokenFamily,
  rotateRefreshToken,
  revokeRefreshToken,
  RefreshTokenError,
} from '../auth/refresh';
import { authenticate } from '../middleware/authenticate';
import { validateBody } from '../middleware/validate.js';
import { AuthError, AUTH_MESSAGE_KEYS } from '../errors.js';
import { logger } from '../logger.js';
import {
  resolveTenantFromSlug,
  resolveTenantFromRefreshToken,
  slugRateLimitKey,
} from '../auth/tenantResolution.js';

// Timing-safe email enumeration defense — compared when user not found, result discarded.
// Must be a valid bcrypt hash to avoid bcrypt format errors.
const DUMMY_HASH =
  '$2b$12$AAAAAAAAAAAAAAAAAAAAAAuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuu';

export interface AuthRouterDeps {
  db: Kysely<DB>;
  accessSecret: string;
  tenantId: string;
  /** ADR-062 — mails the sign-in code; absent → users with two-step sign-in get 503. */
  emailSender?: Pick<EmailSender, 'isEnabled' | 'send'>;
}

/**
 * Tek satırda AuthError üretici — `messageKey` daima sözlükten gelir,
 * eksik anahtar geliştirici hatasıdır → INTERNAL_ERROR'a düşer.
 */
function authError(
  code: keyof typeof AUTH_MESSAGE_KEYS | string,
  status: number,
  details?: unknown,
): AuthError {
  return new AuthError(
    code,
    AUTH_MESSAGE_KEYS[code] ?? 'error.internal',
    status,
    details,
  );
}

export function authRouter(deps: AuthRouterDeps): ExpressRouter {
  const router = Router();

  // ADR-002 §14 (Amd8) — `/auth/*` rate-limit. Üç kova, sorumlulukları ayrı:
  //   authBaselineLimiter  → tüm /auth/* (var olmayan yollar DAHİL), hacim
  //   loginStrictLimiter   → /login, (IP + e-posta), şifre TAHMİNİ
  //   loginVolumeLimiter   → /login, per-IP, e-posta döndürme bypass'ı
  // Tavanların tamamı ölçülen bir sayıdan türetildi (§14.5), keyfi değil.

  /**
   * E2E bypass — ADR §14.7 (K5). ⚠️ `NODE_ENV !== 'production'` guard'ı ŞART:
   * guard'sız hâlinde TEK env değişkeni prod'da `/auth/*` korumasının tamamını
   * kapatır. Kod tabanı bu deseni zaten adıyla reddetmişti
   * (`caller-id/index.ts` → *"loginLimiter'ın eski zayıf deseni bilerek
   * kullanılmadı"*); bu amendment o tutarsızlığı kapatır.
   * CI teyidi: `.github/workflows/e2e.yml` `NODE_ENV: test` → bypass çalışır.
   */
  const isLimiterBypassed = (): boolean =>
    process.env['NODE_ENV'] !== 'production' &&
    (process.env['E2E_BYPASS_LOGIN_LIMIT'] === '1' ||
      process.env['E2E_BYPASS_LOGIN_LIMIT'] === 'true');

  /**
   * ADR-062 — `403 AUTH_CODE_REQUIRED` is a right password, not a guess: it must not
   * use up the brute-force budget (`skipSuccessfulRequests` looks at the status only).
   */
  const isRightPassword = (_req: Request, res: Response): boolean =>
    res.statusCode < 400 || res.locals['passwordAccepted'] === true;

  /** 429 gövdesi — envelope manuel maps edilir (express-rate-limit kendi yanıtını üretir). */
  const rateLimitHandler =
    (bucket: 'auth-baseline' | 'login-strict' | 'login-volume') =>
    (req: Request, res: Response): void => {
      // ADR §14.8 (K6): yapılandırılmış app log'u. `audit_logs`'a YAZILMAZ —
      // 429 pre-auth'tur, `tenant_id` yoktur; force-RLS altında yazma
      // `rowCount=0` ile SESSİZCE başarısız olurdu (S135 ampiriği).
      // Sentry'ye de gitmez (tarama gürültüsü). E-POSTA log'lanmaz (KVKK).
      // ⚠️ IP BİLEREK LOG'LANMAZ (security gate C-3, S139). IP kişisel veridir
      // ve bu satır uygulama log'unda düz-metin IP için YENİ bir sink olurdu;
      // pino/PM2 log'u KVKK veri envanterinde kayıtlı değil ve rotasyonu
      // belgesiz. İhtiyaç duyulan IP zaten Nginx access log'unda var (K8
      // izlemesi de oradan `" 429 "` grep'iyle yapılır). Burada yalnız hangi
      // kovanın tetiklendiği tutulur — alarm için bu yeterli.
      //
      // ⚠️ QUERY STRING KIRPILIR (security gate, S141) — aynı KVKK gerekçesi.
      // Taban kova `router.use` ile BÜTÜN `/auth/*` isteklerinde çalışır (var
      // olmayan yollar dahil; prod ölçümü: 10 günde 88 adet `/auth/signin`
      // taraması), yani URL'in query kısmı tamamen İSTEMCİ KONTROLÜNDEDİR.
      // `?email=...` ya da `?token=...` taşıyan bir istek — tarayıcı, hatalı
      // istemci veya phishing bağlantısı — e-postayı/sırrı pino log'una düz
      // metin yazdırırdı. Uçların hiçbiri query okumuyor, dolayısıyla kırpmak
      // hiçbir bilgi kaybettirmez. `req.path` KULLANILMAZ: router mount'una
      // göreli olduğu için `/auth` önekini düşürür ve log okunaksızlaşır.
      const loggedPath = req.originalUrl.split('?')[0];
      logger.warn({ bucket, path: loggedPath }, 'auth rate limit');
      // ⚠️ Kod kovaya göre AYRIŞIR — çünkü kullanıcıya gösterilen metin bekleme
      // SÜRESİNİ söylüyor ve pencereler farklı: taban kova 60 SANİYE, login
      // kovaları 15 DAKİKA. Üçü de tek kod döndürdüğünde taban-kova 429'u
      // "15 dakika sonra deneyin" diyordu; gerçek bekleme ≤1 dakikaydı
      // (ADR-002 Amd8 madde 131'in kayda geçirdiği uyarı, S141'de kapandı).
      // Yeni kova eklenirse: penceresi 60 sn ise baseline kodunu kullan,
      // 15 dk ise AUTH_RATE_LIMITED — ya da yeni pencere için YENİ kod + metin.
      const code =
        bucket === 'auth-baseline' ? 'AUTH_BASELINE_RATE_LIMITED' : 'AUTH_RATE_LIMITED';
      res.status(429).json({
        error: {
          code,
          // `?? 'error.internal'`: emsal `domainError`/`authError` deseni
          // (errors.ts:53, bu dosyada :80). `noUncheckedIndexedAccess` açık
          // ama nesne literali `ErrorEnvelope` ile annotate edilmediği için
          // derleyici burada `undefined`'ı YAKALAMAZ; registry'ye yazılmamış
          // yeni bir kova `message_key`'i JSON'dan tamamen düşürür ve
          // ADR-006 §2 zarfını ihlal ederdi (S141 güvenlik kapısı §3).
          message_key: AUTH_MESSAGE_KEYS[code] ?? 'error.internal',
        },
      });
    };

  /**
   * Taban kova (§14.4 K2) — `router.use` ile router GİRİŞİNDE: yol
   * eşleşmesinden bağımsızdır, bu yüzden var olmayan `/auth/*` yolları da
   * sayılır (prod ölçümü: 10 günde 88 adet `POST /auth/signin` → bizim ucumuz
   * değil, 404). Uç-seviyesi bir limiter bu trafiğe HİÇ değmezdi.
   *
   * 60/dk: ölçülen tüm-uçlar tepesi 4/dk (`/refresh`) → 15× pay; emsal
   * `bridgeIncomingLimiter` / `customerDataLimiter` ile AYNI sabit.
   *
   * ⚠️ Dürüst sınır (§14.4): bu kova yavaş taramayı ENGELLEMEZ (88 istek 10
   * güne yayılmıştı, tavanın çok altında). İşi ani patlamayı sınırlamaktır.
   * Yavaş taramanın aracı WAF/fail2ban → v5.1.
   */
  const authBaselineLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 60,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    skip: isLimiterBypassed,
    handler: rateLimitHandler('auth-baseline'),
  });
  router.use(authBaselineLimiter);

  /**
   * `/login` sıkı kovası (§14.3 K1 + §14.6 K4) — anahtar: IP + NORMALİZE
   * e-posta. Saf per-IP olsaydı `trust proxy=1` altında restoranın tüm
   * cihazları tek NAT IP'sini paylaştığı için bir kasiyerin yanlış şifresi
   * garsonu da kilitlerdi (vardiya başı 6 giriş > 5 tavan).
   *
   * ⚠️ `keyGenerator` GÖVDEYİ okur → bu limiter `express.json()`'dan SONRA
   * çalışmak zorunda (app seviyesinde parse ediliyor, sıra sağlanıyor).
   * Normalize şart: aksi hâlde `Admin@X` / `admin@x` ayrı kovalara düşer ve
   * anahtar tek satırlık harf oyunuyla bypass edilir.
   *
   * `skipSuccessfulRequests`: başarılı giriş kimliğin DOĞRU olduğunu kanıtlar
   * → brute-force bütçesinden düşmesi güvenlik getirmez, yalnız personeli
   * kilitler (ölçüm: meşru login trafiğinin yarısı 200).
   */
  const loginStrictLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 5,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    skipSuccessfulRequests: true,
    requestWasSuccessful: isRightPassword,
    skip: isLimiterBypassed,
    keyGenerator: (req) => {
      const raw = (req.body as { email?: unknown } | undefined)?.email;
      // 🔴 UZUNLUK SINIRI GÜVENLİK ŞARTIDIR (security gate C-1, S139).
      // `express.json({ limit: '10mb' })` (app.ts:70) + sınırsız anahtar =
      // tek istek çok megabaytlık bir MemoryStore anahtarı doğurur ve anahtar
      // `current`/`previous` pencerelerinde 15-30 dk yaşar → taban kovanın
      // 60/dk'sıyla tek IP'den yüzlerce MB/dk. `validateBody` (zod) anahtar
      // ÜRETİLDİKTEN SONRA koştuğu için uzunluğu o denetleyemez.
      // Kırpma RFC 5321 azami yerel+alan uzunluğuna göre; bu sınırın üstündeki
      // iki farklı değerin aynı kovaya düşmesi kabul edilir (ikisi de geçersiz
      // e-posta, zaten 401 olacaklar).
      const MAX_EMAIL_KEY_LEN = 254;
      // Gövde/e-posta yoksa (zod doğrulamasından ÖNCE gelinmiş olabilir)
      // `undefined` string'ine düşmesin — sabit bir sentinel kullanılır.
      const email =
        typeof raw === 'string' && raw.trim() !== ''
          ? // slice ÖNCE: 10 MB'lık bir string'e trim/toLowerCase uygulamak
            // da geçici olarak o boyutta kopya ayırırdı.
            raw.slice(0, MAX_EMAIL_KEY_LEN).trim().toLowerCase()
          : '<no-email>';
      // 🔴 ADR-042 — slug ANAHTARA GİRER, kozmetik değil güvenlik şartıdır.
      // Aynı e-posta iki tenant'ta İKİ AYRI HESAPTIR. Slug anahtarda olmazsa
      // A işletmesindeki yanlış şifre denemeleri B işletmesindeki aynı e-postalı
      // kullanıcıyı kilitler → çapraz-tenant DoS. Kırpma yine anahtar-şişme
      // koruması (C-1'in slug için tekrarı).
      const slugKey = slugRateLimitKey(
        (req.body as { tenantSlug?: unknown } | undefined)?.tenantSlug as
          | string
          | undefined,
      );
      return `${req.ip ?? '<no-ip>'}|${slugKey}|${email}`;
    },
    handler: rateLimitHandler('login-strict'),
  });

  /**
   * `/login` hacim kovası (§14.5 K3) — per-IP 30/15dk. Sıkı kovanın
   * **e-posta döndürme** bypass'ını kapatır (her denemede farklı e-posta →
   * her biri taze kova). Vardiya-başı en kötü hâl (5 kişi × 2 yanlış = 10)
   * için 3× pay bırakır.
   */
  const loginVolumeLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 30,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    skipSuccessfulRequests: true,
    requestWasSuccessful: isRightPassword,
    skip: isLimiterBypassed,
    handler: rateLimitHandler('login-volume'),
  });

  router.post(
    '/login',
    loginStrictLimiter,
    loginVolumeLimiter,
    validateBody(LoginRequestSchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        // ADR-041 Amd7 F4e-2 — `users` force-RLS'li (mig 065) → bu SELECT
        // tenant context'i ŞART. Sarılmazsa app_tenant altında 0 satır döner
        // (hata değil, görünmezlik) → HER LOGIN 401 olur.
        //
        // ⚠️ Sarım KISA TUTULUR (Amd7 Düzeltme 2 dersi, F4e-1'de agent
        // register'da yaşandı): `verifyPassword` bcrypt'tir (cost 12, ~250ms).
        // Açık bir transaction içinde çağrılırsa pool client'ı o süre boyunca
        // tutulur; pool `max: 10` ve bu endpoint KİMLİĞİ DOĞRULANMAMIŞtır
        // (Amd8: sıkı kova IP+e-posta anahtarlı, hacim kovası per-IP; ikisi de
        // dağıtık bir havuzu tek başına durduramaz) → istek havuzu tüketip API'yi
        // geneli için stall edebilir. Bu yüzden transaction YALNIZ DB okumasını
        // kapsar; parola doğrulaması aşağıda, transaction DIŞINDA koşar.
        // ADR-042 K1 — tenant artık sunucu sabiti DEĞİL, işletme kodundan çözülür.
        // Slug yoksa varsayılan (legacy) tenant → bugünkü davranışın birebir aynısı,
        // yani yayındaki web ve App Store'daki mobil sürüm değişmeden çalışır.
        const resolvedTenantId = await resolveTenantFromSlug(
          deps.db,
          req.body.tenantSlug,
          deps.tenantId,
        );

        // Bilinmeyen slug, "kullanıcı yok" ile AYNI yoldan döner: sabit-zamanlı
        // dummy doğrulama + aynı 401. "İşletme bulunamadı" gibi ayırt edici bir
        // yanıt ÜRETİLMEZ — yoksa işletme-varlığı enumeration'ı açılır.
        if (resolvedTenantId === null) {
          await verifyPassword(req.body.password, DUMMY_HASH);
          return next(authError('AUTH_INVALID_CREDENTIALS', 401));
        }

        const usedDefaultTenant = req.body.tenantSlug === undefined;

        const user = await withTenant(deps.db, resolvedTenantId, (trx) =>
          createUsersRepository(trx).findByEmail(
            resolvedTenantId,
            req.body.email,
          ),
        );

        // Email/şifre ayrımı yapılmaz — enumeration defense.
        if (user === null) {
          await verifyPassword(req.body.password, DUMMY_HASH); // constant-time, result ignored
          return next(authError('AUTH_INVALID_CREDENTIALS', 401));
        }
        const ok = await verifyPassword(
          req.body.password,
          user.password_hash,
        );
        if (!ok) {
          return next(authError('AUTH_INVALID_CREDENTIALS', 401));
        }

        // ADR-042 K4(iv) — sayaç YALNIZ başarılı girişte yazılır. Başarısız bot
        // denemeleri de sayılsaydı "istemciler güncellendi mi" sorusu ölçülemez
        // hale gelirdi (güvenlik denetiminin yakaladığı sayaç kirlenmesi).
        if (usedDefaultTenant) {
          logger.info({ counter: 'auth.login.without_slug' }, 'login without slug');
        }

        // ADR-062 K2 — the password was right; an admin who switched two-step sign-in
        // on gets a session only with the mailed code or from a trusted device.
        res.locals['passwordAccepted'] = true;
        // The role is checked too: the setting exists for admins only (K1).
        if (user.role === 'admin' && user.two_step_enabled_at !== null) {
          const cookies = req.cookies as Record<string, string | undefined>;
          if (!(await isDeviceTrusted(deps.db, user, cookies[trustedDeviceCookieName(user.id)]))) {
            const sender = deps.emailSender ?? null;
            // K3: no mail → no way in without the code; never fall back to the password alone.
            const started =
              sender !== null && sender.isEnabled
                ? await startChallenge({ db: deps.db, sender }, user, 'login')
                : 'not_sent';
            if (started === 'not_sent') return next(authError('EMAIL_UNAVAILABLE', 503));
            if (started === 'stale') return next(authError('AUTH_INVALID_CREDENTIALS', 401));
            if (started === 'limited') return next(authError('LOGIN_CODE_RATE_LIMITED', 429));
            const details: LoginChallenge = { challenge: started.challenge };
            return next(authError('AUTH_CODE_REQUIRED', 403, details));
          }
        }

        res.status(200).json(await startSession(deps, req, res, user));
        return;
      } catch (err) {
        return next(err);
      }
    },
  );

  router.post(
    '/refresh',
    validateBody(RefreshRequestSchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        // CSRF-lite: cookie'ye ek olarak custom header şart (mobil de gönderir).
        // SameSite=Strict zaten cross-site engelliyor; bu ekstra savunma katmanı.
        if (req.header('X-Refresh-Request') !== '1') {
          return next(authError('AUTH_CSRF_CHECK_FAILED', 403));
        }

        // Transport: cookie (web) önceliklidir; yoksa body (mobil). ADR-002 §2.
        const cookies = req.cookies as Record<string, string | undefined>;
        const cookieTok = cookies[REFRESH_COOKIE_NAME];
        const bodyTok = (req.body as { refreshToken?: string }).refreshToken;
        const token =
          cookieTok !== undefined && cookieTok.length > 0 ? cookieTok : bodyTok;
        if (token === undefined || token.length === 0) {
          return next(authError('AUTH_REFRESH_INVALID', 401));
        }

        // KRİTİK GÜVENLİK GATE: yeni refresh token'ı YALNIZ token body'den
        // geldiğinde (mobil) body'de döndür. Cookie-kaynaklı (web) refresh ASLA
        // body'de dönmez. Aksi halde tarayıcıdaki XSS, HttpOnly cookie'yi
        // `credentials:include` ile otomatik göndertip `X-Client: mobile` ekleyerek
        // yeni refresh'i JSON'dan okuyup HttpOnly korumasını delerdi. Saldırgan
        // body token'ı sağlayamaz (HttpOnly, JS okuyamaz) → kaynak gate'i bunu kapatır.
        const isBodySourced =
          (cookieTok === undefined || cookieTok.length === 0) &&
          bodyTok !== undefined &&
          bodyTok.length > 0;

        try {
          // ADR-042 K2 — tenant TOKEN'IN KENDİSİNDEN çözülür. Öneksiz (cutover
          // öncesi üretilmiş) token'lar varsayılan tenant'a düşer; bu yol token
          // ömrü boyunca (azami 37 gün) açık kalmak ZORUNDADIR.
          const refreshTenantId = await resolveTenantFromRefreshToken(
            deps.db,
            token,
            deps.tenantId,
          );
          if (refreshTenantId === null) {
            return next(authError('AUTH_REFRESH_INVALID', 401));
          }
          // Denetim N-98 — bkz. isSameTokenFamily. Rotasyondan ÖNCE sorulur.
          const echoToBody =
            !isBodySourced &&
            bodyTok !== undefined &&
            bodyTok.length > 0 &&
            (await isSameTokenFamily(deps.db, refreshTenantId, token, bodyTok));
          const result = await rotateRefreshToken({
            db: deps.db,
            tenantId: refreshTenantId,
            plainToken: token,
            accessSecret: deps.accessSecret,
          });
          if (isBodySourced) {
            // Mobil: cookie SET ETME (kullanmaz), yeni refresh'i body'de dön.
            const body: RefreshResponse = {
              accessToken: result.accessToken,
              expiresIn: ACCESS_TTL_SECONDS,
              refreshToken: result.newPlainToken,
            };
            res.status(200).json(body);
          } else {
            // Web: yeni refresh HttpOnly cookie'de; body'de YOK (yalnız aynı aileden
            // belirteci zaten elinde tutan istemciye verilir).
            setRefreshCookie(res, result.newPlainToken);
            const body: RefreshResponse = {
              accessToken: result.accessToken,
              expiresIn: ACCESS_TTL_SECONDS,
              ...(echoToBody && { refreshToken: result.newPlainToken }),
            };
            res.status(200).json(body);
          }
          return;
        } catch (err) {
          if (err instanceof RefreshTokenError) {
            // Reuse veya invalid — ikisi de 401, kullanıcıya ayrım sızdırılmaz.
            // Cookie-kaynaklı akışta cookie temizlenir; body-kaynaklı (mobil)
            // istemci kendi secure-store'unu temizler, Set-Cookie gereksiz.
            if (!isBodySourced) {
              clearRefreshCookie(res);
            }
            return next(authError('AUTH_REFRESH_INVALID', 401));
          }
          throw err;
        }
      } catch (err) {
        return next(err);
      }
    },
  );

  router.post(
    '/logout',
    validateBody(RefreshRequestSchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        // Transport: cookie (web) önceliklidir; yoksa body (mobil). `/refresh`
        // ile BİREBİR aynı desen (yukarı bkz.) — ADR-002 §12.5.
        //
        // ⚠️ S137'ye kadar BURADA YALNIZ COOKIE OKUNUYORDU ve bu, uç sessizce
        // hiçbir şey yapmadığı için fark edilmedi: cookie `Path` tam olarak
        // `/api/auth/refresh`'e kilitliydi → tarayıcı `/api/auth/logout`'a
        // cookie GÖNDERMİYOR → `plain` undefined → revoke atlanıyor → 200.
        // Prod'da 4483 satırda `revoked_reason='logout'` sayısı **0**'dı.
        // İki düzeltme birlikte gerekli: cookie path genişletildi (`cookie.ts`)
        // VE mobil için body kanalı açıldı (mobil cookie kullanmaz, refresh'i
        // gövdede taşır → `apps/mobile/src/api/http.ts`).
        //
        // `/refresh`'teki `isBodySourced` gate'i BURADA GEREKMEZ: o gate yeni
        // refresh token'ın XSS'e sızmasını engeller, logout ise hiçbir token
        // DÖNDÜRMEZ. Logout'a ileride bir yanıt gövdesi eklenirse aynı
        // muhakeme yeniden yapılmalı (ADR-002 §12.5).
        const cookies = req.cookies as Record<string, string | undefined>;
        const cookieTok = cookies[REFRESH_COOKIE_NAME];
        const bodyTok = (req.body as { refreshToken?: string }).refreshToken;
        const plain =
          cookieTok !== undefined && cookieTok.length > 0 ? cookieTok : bodyTok;
        if (plain !== undefined && plain.length > 0) {
          // ADR-042 K2 — logout da aynı çözümleyiciyi kullanır. Bu çağrı noktası
          // ilk envanterde GÖZDEN KAÇMIŞTI (üç sanılıyordu, dördüncüsü buydu).
          // Tenant çözülemezse sessizce atlanır: logout idempotenttir ve
          // tanınmayan bir token için hata döndürmek oturum kapatmayı engellerdi.
          const logoutTenantId = await resolveTenantFromRefreshToken(
            deps.db,
            plain,
            deps.tenantId,
          );
          if (logoutTenantId !== null) {
            await revokeRefreshToken(deps.db, logoutTenantId, plain);
          }
        }
        clearRefreshCookie(res);
        res.status(200).json({ success: true });
        return;
      } catch (err) {
        return next(err);
      }
    },
  );

  router.get(
    '/me',
    authenticate(deps.accessSecret),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        if (req.user === undefined) {
          return next(authError('AUTH_TOKEN_INVALID', 401));
        }
        const { tenantId, userId } = req.user;
        // ADR-041 Amd7 F4e-2 — `users` force-RLS'li (mig 065). Sarılmazsa
        // 0 satır → geçerli bir access token'la bile `/me` 401 döner (web ve
        // mobil açılışta bu uçla oturumu doğrular → tüm istemciler kilitlenir).
        const row = await withTenant(deps.db, tenantId, (trx) =>
          createUsersRepository(trx).findById(tenantId, userId),
        );
        if (row === null) {
          return next(authError('AUTH_TOKEN_INVALID', 401));
        }
        res.status(200).json({ user: toUserPublic(row) });
        return;
      } catch (err) {
        return next(err);
      }
    },
  );

  return router;
}
