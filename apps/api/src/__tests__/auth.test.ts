import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import {
  createPool,
  createKysely,
  type DB,
} from '@restoran-pos/db';
import type { Kysely } from 'kysely';
import type { Pool } from 'pg';
import { sql } from 'kysely';
import { buildApp } from '../app';
import { hashPassword } from '../auth/password';
import { createAppTenantPool } from './helpers/appTenantPool';

const DB_URL = process.env['DATABASE_URL'];
const ACCESS_SECRET = 'test-secret-min-32-chars-please-be-long-enough';

const TENANT_ID = randomUUID();
const USER_ID = randomUUID();
const USER_EMAIL = `test-${randomUUID()}@example.com`;
const USER_PASSWORD = 'testpass1234';
const USER_USERNAME = `testuser-${randomUUID().slice(0, 8)}`;

interface TestCtx {
  pool: Pool;
  db: Kysely<DB>;
  /**
   * ADR-041 Amd7 F4e-2 (K7) — `buildApp`'e verilen `app_tenant` bağlantısı
   * (dual-pool). `users` + `refresh_tokens` force-RLS'li (mig 065); uygulama
   * süperuser pool ile koşarsa RLS bypass olur ve `withTenant` sarımları
   * sökülse bile bu dosya YEŞİL kalır = sahte-yeşil
   * ([[feedback_rls_test_harness_app_tenant_role]]). `ctx.db` (süperuser)
   * YALNIZ fixture/assert içindir.
   */
  appPool: Pool;
  appDb: Kysely<DB>;
  app: ReturnType<typeof buildApp>;
}

const ctx: Partial<TestCtx> = {};
let prevBypass: string | undefined;

/**
 * ADR-002 §11 (Amd5) — RTR grace penceresini geçici olarak kapatır.
 * "Gerçek reuse" senaryolarını (pencere dışı) HTTP katmanında sınamak için;
 * grace davranışının kendisi `auth-refresh-grace.test.ts`'te kapsanır.
 */
async function withGraceDisabled(fn: () => Promise<void>): Promise<void> {
  const prev = process.env['AUTH_REFRESH_GRACE_MS'];
  process.env['AUTH_REFRESH_GRACE_MS'] = '0';
  try {
    await fn();
  } finally {
    if (prev === undefined) delete process.env['AUTH_REFRESH_GRACE_MS'];
    else process.env['AUTH_REFRESH_GRACE_MS'] = prev;
  }
}

describe.skipIf(DB_URL === undefined || DB_URL.length === 0)(
  'auth integration',
  () => {
    beforeAll(async () => {
      // Suite tüm testlerde tek `app` (beforeAll) paylaşır; mobil + web akış
      // testleri 10 login yapar → `loginLimiter` limit:5'i aşardı. Bu suite auth
      // AKIŞINI test eder, limiter'ı değil (429 testi yok) → bypass aç; afterAll
      // geri alır (diğer suite'lere sızmasın).
      prevBypass = process.env['E2E_BYPASS_LOGIN_LIMIT'];
      process.env['E2E_BYPASS_LOGIN_LIMIT'] = '1';
      const pool = createPool({ connectionString: DB_URL ?? '' });
      const db = createKysely(pool);
      ctx.pool = pool;
      ctx.db = db;
      const appPool = createAppTenantPool(DB_URL ?? '');
      const appDb = createKysely(appPool);
      ctx.appPool = appPool;
      ctx.appDb = appDb;
      ctx.app = buildApp({
        pool: appPool,
        db: appDb,
        accessSecret: ACCESS_SECRET,
        agentSecret: 'test-agent-secret-min-32-chars-please-long',
        tenantId: TENANT_ID,
        webOrigin: 'http://localhost:5173',
      });

      // Tenant + user seed.
      await db
        .insertInto('tenants')
        .values({
          id: TENANT_ID,
          name: 'Test Tenant',
          slug: `test-${TENANT_ID.slice(0, 8)}`,
        })
        .onConflict((oc) => oc.doNothing())
        .execute();

      await db
        .insertInto('users')
        .values({
          id: USER_ID,
          tenant_id: TENANT_ID,
          email: USER_EMAIL,
          username: USER_USERNAME,
          password_hash: await hashPassword(USER_PASSWORD),
          role: 'admin',
        })
        .execute();
    });

    afterAll(async () => {
      if (ctx.appDb !== undefined) {
        await ctx.appDb.destroy();
      }
      if (ctx.db !== undefined) {
        await ctx.db
          .deleteFrom('refresh_tokens')
          .where('user_id', '=', USER_ID)
          .execute();
        await ctx.db
          .deleteFrom('users')
          .where('id', '=', USER_ID)
          .execute();
        await ctx.db
          .deleteFrom('tenants')
          .where('id', '=', TENANT_ID)
          .execute();
        await ctx.db.destroy(); // PostgresDialect.destroy() closes the pool internally
      }
      if (prevBypass === undefined) {
        delete process.env['E2E_BYPASS_LOGIN_LIMIT'];
      } else {
        process.env['E2E_BYPASS_LOGIN_LIMIT'] = prevBypass;
      }
    });

    // ADR-041 Amd7 K7 ek kural 1 — rol teyidi assert'lerden ÖNCE.
    // Doğrulamazsak tüm dosya süperuser altında koşup sahte-yeşil olur
    // ([[feedback_verify_role_switch_with_current_user]]).
    it('ROL TEYİDİ: app pool current_user = app_tenant (sahte-yeşil kapısı)', async () => {
      const r = await sql<{ u: string }>`select current_user as u`.execute(
        ctx.appDb!,
      );
      expect(r.rows[0]?.u).toBe('app_tenant');
    });

    it('login → me → refresh → me → logout → me(401)', async () => {
      const app = ctx.app!;

      // 1) Login
      const loginRes = await request(app)
        .post('/auth/login')
        .send({ email: USER_EMAIL, password: USER_PASSWORD });
      expect(loginRes.status).toBe(200);
      expect(typeof loginRes.body.accessToken).toBe('string');
      expect(loginRes.body.expiresIn).toBe(1800);
      expect(loginRes.body.user.email).toBe(USER_EMAIL);

      const setCookie = loginRes.headers['set-cookie'];
      const cookies = Array.isArray(setCookie)
        ? setCookie
        : setCookie !== undefined
          ? [setCookie]
          : [];
      // Amd6: yanıtta ARTIK İKİ `refresh_token=` Set-Cookie var (gerçek cookie +
      // eski path için silme). Değeri BOŞ OLMAYANI seç — aksi halde bulucu
      // sıralamaya bağımlı kalır ve silme cookie'sini yakalayabilir.
      const refreshCookie = cookies.find(
        (c: string) =>
          c.startsWith('refresh_token=') && !c.startsWith('refresh_token=;'),
      );
      expect(refreshCookie).toBeDefined();
      expect(refreshCookie).toContain('HttpOnly');
      expect(refreshCookie).toContain('SameSite=Strict');
      // ADR-002 Amd6: path `/api/auth/refresh`'ten `/api/auth`'a GENİŞLETİLDİ —
      // daraltma `/api/auth/logout`'a cookie gitmesini engelliyordu (prod bug).
      //
      // ⚠️ `toContain('Path=/api/auth')` KULLANMA: o string eski (hatalı)
      // `Path=/api/auth/refresh` değerinde de geçer → assertion gerilemeyi
      // yakalamaz. Sınır zorunlu (`;` ya da satır sonu).
      expect(refreshCookie).toMatch(/Path=\/api\/auth(;|$)/);

      // Amd6 geçişi: aynı yanıtta eski path için silme cookie'si de yazılır.
      // Bu olmadan deploy anında aynı isimli iki cookie oluşur, RFC 6265 §5.4
      // uzun path'i öne koyar, cookie-parser ilk geleni alır → sunucu ESKİ
      // (rotated) token'ı görür → reuse detection canlı oturumu düşürür.
      const legacyClear = cookies.find(
        (c: string) =>
          c.startsWith('refresh_token=;') &&
          /Path=\/api\/auth\/refresh(;|$)/.test(c),
      );
      expect(legacyClear).toBeDefined();

      const access1 = loginRes.body.accessToken as string;

      // 2) /me with access token
      const meRes = await request(app)
        .get('/auth/me')
        .set('Authorization', `Bearer ${access1}`);
      expect(meRes.status).toBe(200);
      expect(meRes.body.user.email).toBe(USER_EMAIL);

      // 3) Refresh — CSRF header eksikse 403
      const noCsrf = await request(app)
        .post('/auth/refresh')
        .set('Cookie', refreshCookie!);
      expect(noCsrf.status).toBe(403);

      // 4) Refresh — başarılı
      const refreshRes = await request(app)
        .post('/auth/refresh')
        .set('X-Refresh-Request', '1')
        .set('Cookie', refreshCookie!);
      expect(refreshRes.status).toBe(200);
      expect(typeof refreshRes.body.accessToken).toBe('string');
      expect(refreshRes.body.accessToken).not.toBe(access1);

      const newCookieHeader = refreshRes.headers['set-cookie'];
      const newCookies = Array.isArray(newCookieHeader)
        ? newCookieHeader
        : newCookieHeader !== undefined
          ? [newCookieHeader]
          : [];
      const newRefresh = newCookies.find((c: string) =>
        c.startsWith('refresh_token='),
      );
      expect(newRefresh).toBeDefined();

      // 5) /me with new access token
      const meRes2 = await request(app)
        .get('/auth/me')
        .set('Authorization', `Bearer ${refreshRes.body.accessToken as string}`);
      expect(meRes2.status).toBe(200);

      // 6) Eski refresh token tekrar kullanılırsa REUSE → 401 ve family revoke.
      // ADR-002 §11 (Amd5): grace penceresi içindeki tekrar artık kurtarılır;
      // bu adım gerçek reuse'u (pencere dışı) sınadığı için grace kapatılır.
      await withGraceDisabled(async () => {
        const reuseRes = await request(app)
          .post('/auth/refresh')
          .set('X-Refresh-Request', '1')
          .set('Cookie', refreshCookie!);
        expect(reuseRes.status).toBe(401);

        // Family revoke sonrası yeni cookie de invalid olmalı.
        const afterReuse = await request(app)
          .post('/auth/refresh')
          .set('X-Refresh-Request', '1')
          .set('Cookie', newRefresh!);
        expect(afterReuse.status).toBe(401);
      });

      // 7) Logout
      const logoutRes = await request(app)
        .post('/auth/logout')
        .set('Cookie', newRefresh!);
      expect(logoutRes.status).toBe(200);
    });

    /**
     * ADR-041 Amd7 F4e-2 (K7) — `revokeRefreshToken` sarımının negatif kontrol
     * kancası. Yukarıdaki akış testi logout'tan YALNIZ `200` bekliyordu; o
     * assertion revoke'un gerçekten YAZILDIĞINI kanıtlamaz. Force-RLS altında
     * context'siz bir UPDATE hata FIRLATMAZ — `USING` yüklemi satırı görünmez
     * kılar ve komut `rowCount=0` ile "başarıyla" döner (Amd7 Düzeltme 1).
     * Yani sarım sökülse logout 200 dönmeye devam eder ve **çalınmış bir
     * refresh token 30 gün daha geçerli kalır**. Bu test o sessizliği kırar.
     */
    it('GÜVENLİK: logout sonrası aynı refresh cookie → 401 (revoke GERÇEKTEN yazıldı)', async () => {
      const app = ctx.app!;
      const loginRes = await request(app)
        .post('/auth/login')
        .send({ email: USER_EMAIL, password: USER_PASSWORD });
      expect(loginRes.status).toBe(200);

      const setCookie = loginRes.headers['set-cookie'];
      const cookies = Array.isArray(setCookie) ? setCookie : [setCookie ?? ''];
      // Amd6: yanıtta ARTIK İKİ `refresh_token=` Set-Cookie var (gerçek cookie +
      // eski path için silme). Değeri BOŞ OLMAYANI seç — aksi halde bulucu
      // sıralamaya bağımlı kalır ve silme cookie'sini yakalayabilir.
      const refreshCookie = cookies.find(
        (c: string) =>
          c.startsWith('refresh_token=') && !c.startsWith('refresh_token=;'),
      );
      expect(refreshCookie).toBeDefined();

      const logoutRes = await request(app)
        .post('/auth/logout')
        .set('Cookie', refreshCookie!);
      expect(logoutRes.status).toBe(200);

      // `revoked_reason='logout'` grace'e UYGUN DEĞİL (ADR-002 §11.3) →
      // kurtarma yok, doğrudan 401. Grace ayarını değiştirmeye gerek kalmaz.
      const afterLogout = await request(app)
        .post('/auth/refresh')
        .set('X-Refresh-Request', '1')
        .set('Cookie', refreshCookie!);
      expect(afterLogout.status).toBe(401);
    });

    /**
     * ADR-002 Amd6 §12.5 — MOBİL yolu: logout token'ı GÖVDEDEN de kabul eder.
     *
     * Mobil cookie-jar tutmaz (`apps/mobile/src/api/http.ts` refresh'i gövdede
     * taşır) ve S137'ye kadar mobil çıkış sunucuyu HİÇ çağırmıyordu → token
     * 30 gün yaşıyordu. Bu test gövde kanalının gerçekten revoke ettiğini
     * kanıtlar; cookie HİÇ gönderilmez, aksi halde cookie yolu ölçülürdü.
     */
    it('GÜVENLİK: gövdeden token ile logout → aynı token 401 (mobil yolu)', async () => {
      const app = ctx.app!;
      const loginRes = await request(app)
        .post('/auth/login')
        .set('X-Client', 'mobile')
        .send({ email: USER_EMAIL, password: USER_PASSWORD });
      expect(loginRes.status).toBe(200);

      const plain = loginRes.body.refreshToken as string | undefined;
      expect(typeof plain).toBe('string');

      // Cookie YOK — yalnız gövde. (Cookie gönderilse cookie yolu ölçülürdü.)
      const logoutRes = await request(app)
        .post('/auth/logout')
        .send({ refreshToken: plain });
      expect(logoutRes.status).toBe(200);

      const afterLogout = await request(app)
        .post('/auth/refresh')
        .set('X-Refresh-Request', '1')
        .send({ refreshToken: plain });
      expect(afterLogout.status).toBe(401);
    });

    // Denetim N-98 — telefonun çerez kabı çerezi de gönderir.
    it('mobil: çerez + gövde aynı oturumdansa yeni belirteç gövdede de döner; yabancı değerde dönmez', async () => {
      const app = ctx.app!;
      const loginRes = await request(app)
        .post('/auth/login')
        .set('X-Client', 'mobile')
        .send({ email: USER_EMAIL, password: USER_PASSWORD });
      const t1 = loginRes.body.refreshToken as string;

      const same = await request(app)
        .post('/auth/refresh')
        .set('X-Refresh-Request', '1')
        .set('Cookie', `refresh_token=${encodeURIComponent(t1)}`)
        .send({ refreshToken: t1 });
      expect(same.status).toBe(200);
      const t2 = same.body.refreshToken as string;
      expect(typeof t2).toBe('string');
      expect(t2).not.toBe(t1);

      // Başka bir oturumun belirteci ya da uydurma değer: gövdede belirteç YOK.
      const other = await request(app)
        .post('/auth/login')
        .set('X-Client', 'mobile')
        .send({ email: USER_EMAIL, password: USER_PASSWORD });
      for (const foreign of [other.body.refreshToken as string, 'uydurma-deger']) {
        const login = await request(app)
          .post('/auth/login')
          .set('X-Client', 'mobile')
          .send({ email: USER_EMAIL, password: USER_PASSWORD });
        const res = await request(app)
          .post('/auth/refresh')
          .set('X-Refresh-Request', '1')
          .set('Cookie', `refresh_token=${encodeURIComponent(login.body.refreshToken as string)}`)
          .send({ refreshToken: foreign });
        expect(res.status).toBe(200);
        expect(res.body.refreshToken).toBeUndefined();
      }
    });

    // Denetim N-102.
    it('e-posta büyük/küçük harf farkıyla da giriş yapılır', async () => {
      await ctx.db!
        .updateTable('users')
        .set({ email: USER_EMAIL.toUpperCase() })
        .where('email', '=', USER_EMAIL)
        .execute();
      try {
        const res = await request(ctx.app!)
          .post('/auth/login')
          .send({ email: USER_EMAIL, password: USER_PASSWORD });
        expect(res.status).toBe(200);
      } finally {
        await ctx.db!
          .updateTable('users')
          .set({ email: USER_EMAIL })
          .where('email', '=', USER_EMAIL.toUpperCase())
          .execute();
      }
    });

    /**
     * ADR-002 Amd6 — GÜVENLİK: `/logout` ZATEN İPTAL EDİLMİŞ bir token'ın
     * `revoked_reason`'ını EZEMEZ.
     *
     * Koruma `revokeByTokenHash`'in `.where('revoked_at','is',null)` guard'ı
     * (`packages/db/src/repositories/refresh-tokens.ts:194`). Amd6'ya kadar bu
     * guard erişilebilir DEĞİLDİ (logout cookie'yi hiç almıyordu, DB'ye hiç
     * yazmıyordu); artık uç gövdeden de token kabul ediyor, yani **saldırgan
     * eline geçen ESKİ bir token'ı buraya sunabilir** → guard yük taşıyor.
     *
     * Guard kalkarsa: eski `rotated` satırın reason'ı `'logout'`'a çevrilir.
     * `'rotated'` grace penceresine UYGUN, `'logout'` DEĞİL (ADR-002 §11.3) →
     * saldırgan meşru bir rotasyon yarışını `reuse_detected`'a dönüştürüp
     * `revokeFamilyAll` ile kullanıcının CANLI ailesini düşürebilir.
     */
    it('GÜVENLİK: logout iptal edilmiş token’ın reason’ını EZMEZ (rotated kalır)', async () => {
      const app = ctx.app!;
      const loginRes = await request(app)
        .post('/auth/login')
        .set('X-Client', 'mobile')
        .send({ email: USER_EMAIL, password: USER_PASSWORD });
      const t1 = loginRes.body.refreshToken as string;

      // T1 → rotate: T1 artık `revoked_reason='rotated'`.
      const rot = await request(app)
        .post('/auth/refresh')
        .set('X-Refresh-Request', '1')
        .send({ refreshToken: t1 });
      expect(rot.status).toBe(200);
      const t2 = rot.body.refreshToken as string;

      // Saldırganın elindeki ESKİ token'ı logout'a sun.
      await request(app)
        .post('/auth/logout')
        .send({ refreshToken: t1 })
        .expect(200);

      // T1'in reason'ı DEĞİŞMEMELİ.
      // Hash'i BURADA hesaplıyoruz (`auth/refresh.ts:45` ile aynı: raw sha256
      // bytes) — pgcrypto `digest()`'ine bağımlı olmamak için. Satır
      // bulunamazsa assertion `undefined` ile GÜRÜLTÜLÜ kırılır, sessizce
      // geçmez.
      const t1Hash = createHash('sha256').update(t1).digest();
      const row = await sql<{ revoked_reason: string | null }>`
        select revoked_reason from refresh_tokens where token_hash = ${t1Hash}
      `.execute(ctx.db!);
      expect(row.rows).toHaveLength(1);
      expect(row.rows[0]?.revoked_reason).toBe('rotated');

      // Ve kullanıcının CANLI token'ı etkilenmemiş olmalı.
      await request(app)
        .post('/auth/refresh')
        .set('X-Refresh-Request', '1')
        .send({ refreshToken: t2 })
        .expect(200);
    });

    /**
     * ADR-002 Amd6 §12.5 — cookie, gövdeye göre ÖNCELİKLİ (refresh emsali).
     * Gövdede başka bir (geçerli) token varken cookie'deki revoke edilmelidir;
     * sıralama ters kurulursa web çıkışı yanlış token'ı iptal eder ve
     * kullanıcının kendi oturumu açık kalır.
     */
    it('logout: cookie gövdeye göre önceliklidir', async () => {
      const app = ctx.app!;
      const webLogin = await request(app)
        .post('/auth/login')
        .send({ email: USER_EMAIL, password: USER_PASSWORD });
      const setCookie = webLogin.headers['set-cookie'];
      const cookies = Array.isArray(setCookie) ? setCookie : [setCookie ?? ''];
      const webCookie = cookies.find(
        (c: string) =>
          c.startsWith('refresh_token=') && !c.startsWith('refresh_token=;'),
      );
      expect(webCookie).toBeDefined();

      const mobileLogin = await request(app)
        .post('/auth/login')
        .set('X-Client', 'mobile')
        .send({ email: USER_EMAIL, password: USER_PASSWORD });
      const mobilePlain = mobileLogin.body.refreshToken as string;

      // İkisi birlikte → cookie kazanmalı.
      await request(app)
        .post('/auth/logout')
        .set('Cookie', webCookie!)
        .send({ refreshToken: mobilePlain })
        .expect(200);

      // Cookie'deki token iptal (401), gövdedeki HÂLÂ GEÇERLİ (200).
      const cookieAfter = await request(app)
        .post('/auth/refresh')
        .set('X-Refresh-Request', '1')
        .set('Cookie', webCookie!);
      expect(cookieAfter.status).toBe(401);

      const bodyAfter = await request(app)
        .post('/auth/refresh')
        .set('X-Refresh-Request', '1')
        .send({ refreshToken: mobilePlain });
      expect(bodyAfter.status).toBe(200);
    });

    it('wrong password → 401 AUTH_INVALID_CREDENTIALS', async () => {
      const res = await request(ctx.app!)
        .post('/auth/login')
        .send({ email: USER_EMAIL, password: 'wrong-password-9999' });
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('AUTH_INVALID_CREDENTIALS');
    });

    it('unknown email → 401 AUTH_INVALID_CREDENTIALS (no user enumeration)', async () => {
      const res = await request(ctx.app!)
        .post('/auth/login')
        .send({ email: 'nobody@example.com', password: 'whatever12345' });
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('AUTH_INVALID_CREDENTIALS');
    });

    it('refresh without cookie → 401', async () => {
      const res = await request(ctx.app!)
        .post('/auth/refresh')
        .set('X-Refresh-Request', '1');
      expect(res.status).toBe(401);
    });

    it('me without token → 401', async () => {
      const res = await request(ctx.app!).get('/auth/me');
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('AUTH_TOKEN_INVALID');
    });

    it('me with garbage token → 401', async () => {
      const res = await request(ctx.app!)
        .get('/auth/me')
        .set('Authorization', 'Bearer not-a-real-token');
      expect(res.status).toBe(401);
    });

    // ── Mobil body-refresh (ADR-002 §2 amendment) ──────────────────────────

    it('mobil login (X-Client: mobile) → body refreshToken + accessToken + expiresIn', async () => {
      const res = await request(ctx.app!)
        .post('/auth/login')
        .set('X-Client', 'mobile')
        .send({ email: USER_EMAIL, password: USER_PASSWORD });
      expect(res.status).toBe(200);
      expect(typeof res.body.accessToken).toBe('string');
      expect(res.body.expiresIn).toBe(1800);
      expect(typeof res.body.refreshToken).toBe('string');
      expect((res.body.refreshToken as string).length).toBeGreaterThan(0);
      // Mobil de cookie alır (zararsız) — kritik olan body'de token'ın olması.
    });

    it('web login (X-Client yok) → body refreshToken YOK, Set-Cookie VAR', async () => {
      const res = await request(ctx.app!)
        .post('/auth/login')
        .send({ email: USER_EMAIL, password: USER_PASSWORD });
      expect(res.status).toBe(200);
      expect(res.body.refreshToken).toBeUndefined();
      const setCookie = res.headers['set-cookie'];
      const cookies = Array.isArray(setCookie) ? setCookie : [setCookie];
      expect(
        cookies.some((c: string) => c?.startsWith('refresh_token=')),
      ).toBe(true);
    });

    it('mobil refresh (body token, cookie YOK) → 200 + YENİ refreshToken (rotated)', async () => {
      // Önce mobil login ile body refresh al.
      const login = await request(ctx.app!)
        .post('/auth/login')
        .set('X-Client', 'mobile')
        .send({ email: USER_EMAIL, password: USER_PASSWORD });
      const refresh1 = login.body.refreshToken as string;
      const access1 = login.body.accessToken as string;

      const res = await request(ctx.app!)
        .post('/auth/refresh')
        .set('X-Refresh-Request', '1')
        .set('X-Client', 'mobile')
        .send({ refreshToken: refresh1 });
      expect(res.status).toBe(200);
      expect(typeof res.body.refreshToken).toBe('string');
      expect(res.body.refreshToken).not.toBe(refresh1); // rotated
      expect(typeof res.body.accessToken).toBe('string');
      expect(res.body.accessToken).not.toBe(access1);
      // Mobil cevabında Set-Cookie üzerinden refresh token DÖNMEZ.
      const setCookie = res.headers['set-cookie'];
      const cookies = Array.isArray(setCookie)
        ? setCookie
        : setCookie !== undefined
          ? [setCookie]
          : [];
      const cookieRefresh = cookies.find((c: string) =>
        c.startsWith('refresh_token='),
      );
      // Cookie set edilmemeli (mobil kullanmaz) → ya yok ya boş değer.
      expect(cookieRefresh).toBeUndefined();
    });

    it('web refresh (cookie) → 200, body refreshToken YOK (mevcut davranış)', async () => {
      const login = await request(ctx.app!)
        .post('/auth/login')
        .send({ email: USER_EMAIL, password: USER_PASSWORD });
      const setCookie = login.headers['set-cookie'];
      const cookies = Array.isArray(setCookie) ? setCookie : [setCookie];
      const refreshCookie = cookies.find((c: string) =>
        c?.startsWith('refresh_token='),
      );

      const res = await request(ctx.app!)
        .post('/auth/refresh')
        .set('X-Refresh-Request', '1')
        .set('Cookie', refreshCookie!);
      expect(res.status).toBe(200);
      expect(res.body.refreshToken).toBeUndefined();
    });

    // ── GÜVENLİK GATE: token-source (XSS HttpOnly-bypass önlemi) ────────────

    it('GÜVENLİK: cookie + X-Client:mobile → body refreshToken DÖNMEZ (HttpOnly bypass engelli)', async () => {
      const login = await request(ctx.app!)
        .post('/auth/login')
        .send({ email: USER_EMAIL, password: USER_PASSWORD });
      const setCookie = login.headers['set-cookie'];
      const cookies = Array.isArray(setCookie) ? setCookie : [setCookie];
      const refreshCookie = cookies.find((c: string) =>
        c?.startsWith('refresh_token='),
      );

      // Saldırgan senaryosu: HttpOnly cookie otomatik gider + X-Client:mobile
      // header eklenir. Token cookie-kaynaklı olduğundan body'de DÖNMEMELİ.
      const res = await request(ctx.app!)
        .post('/auth/refresh')
        .set('X-Refresh-Request', '1')
        .set('X-Client', 'mobile')
        .set('Cookie', refreshCookie!);
      expect(res.status).toBe(200);
      expect(res.body.refreshToken).toBeUndefined();
      // Web yolu olduğundan yeni cookie set edilir (rotation devam eder).
      const newSetCookie = res.headers['set-cookie'];
      const newCookies = Array.isArray(newSetCookie)
        ? newSetCookie
        : [newSetCookie];
      expect(
        newCookies.some((c: string) => c?.startsWith('refresh_token=')),
      ).toBe(true);
    });

    it('GÜVENLİK: mobil refresh token reuse → family revoke → 401', async () => {
      const login = await request(ctx.app!)
        .post('/auth/login')
        .set('X-Client', 'mobile')
        .send({ email: USER_EMAIL, password: USER_PASSWORD });
      const refresh1 = login.body.refreshToken as string;

      // 1. kullanım: başarılı, rotated token döner.
      const first = await request(ctx.app!)
        .post('/auth/refresh')
        .set('X-Refresh-Request', '1')
        .set('X-Client', 'mobile')
        .send({ refreshToken: refresh1 });
      expect(first.status).toBe(200);
      const refresh2 = first.body.refreshToken as string;

      // 2. kullanım (aynı eski token): gerçek REUSE → 401. ADR-002 §11 (Amd5)
      // grace penceresini kapsam dışı bırakmak için grace kapatılır.
      await withGraceDisabled(async () => {
        const reuse = await request(ctx.app!)
          .post('/auth/refresh')
          .set('X-Refresh-Request', '1')
          .set('X-Client', 'mobile')
          .send({ refreshToken: refresh1 });
        expect(reuse.status).toBe(401);

        // Family revoke sonrası rotated token de invalid olmalı.
        const afterReuse = await request(ctx.app!)
          .post('/auth/refresh')
          .set('X-Refresh-Request', '1')
          .set('X-Client', 'mobile')
          .send({ refreshToken: refresh2 });
        expect(afterReuse.status).toBe(401);
      });
    });

    it('mobil refresh X-Refresh-Request header yok → 403', async () => {
      const login = await request(ctx.app!)
        .post('/auth/login')
        .set('X-Client', 'mobile')
        .send({ email: USER_EMAIL, password: USER_PASSWORD });
      const refresh1 = login.body.refreshToken as string;

      const res = await request(ctx.app!)
        .post('/auth/refresh')
        .set('X-Client', 'mobile')
        .send({ refreshToken: refresh1 });
      expect(res.status).toBe(403);
    });

    it('refresh ne cookie ne body → 401', async () => {
      const res = await request(ctx.app!)
        .post('/auth/refresh')
        .set('X-Refresh-Request', '1')
        .send({});
      expect(res.status).toBe(401);
    });
  },
);
