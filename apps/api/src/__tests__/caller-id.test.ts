import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import {
  createPool,
  createKysely,
  createCallLogsRepository,
  type DB,
} from '@restoran-pos/db';
import { createAppTenantPool } from './helpers/appTenantPool';
import { buildMostRecentPendingCall } from '../realtime/pending-caller-replay.js';
import { sql, type Kysely } from 'kysely';
import type { Pool } from 'pg';
import type { Express } from 'express';
import { buildApp } from '../app';
import { hashPassword } from '../auth/password';
import { generateCallerBridgeKey, hashCallerBridgeKey } from '../caller-bridge/keys.js';

const DB_URL = process.env['DATABASE_URL'];
const ACCESS_SECRET = 'test-secret-min-32-chars-please-be-long-enough';
const TENANT_ID = randomUUID();
const BRIDGE_TOKEN = generateCallerBridgeKey(TENANT_ID);
const TENANT_B_ID = randomUUID();

const ADMIN_ID = randomUUID();
const ADMIN_EMAIL = `caller-admin-${randomUUID()}@example.com`;
const ADMIN_USERNAME = `caller-admin-${randomUUID().slice(0, 8)}`;
const ADMIN_PASSWORD = 'adminpass1234';

interface TestCtx {
  pool: Pool;
  db: Kysely<DB>;
  appDb: Kysely<DB>;
  app: Express;
  adminToken: string;
}

const ctx: Partial<TestCtx> = {};

async function loginAndGetToken(
  app: Express,
  email: string,
  password: string,
): Promise<string> {
  const res = await request(app).post('/auth/login').send({ email, password });
  if (res.status !== 200) {
    throw new Error(`login failed: ${res.status} ${JSON.stringify(res.body)}`);
  }
  return res.body.accessToken as string;
}

function uniquePhone(): string {
  const digits = '0123456789';
  let suffix = '';
  for (let i = 0; i < 8; i++) {
    suffix += digits[Math.floor(Math.random() * 10)];
  }
  return `0539${suffix}`;
}

describe.skipIf(DB_URL === undefined || DB_URL.length === 0)(
  '/bridge/caller-id + /caller-id integration',
  () => {
    beforeAll(async () => {
      const pool = createPool({ connectionString: DB_URL ?? '' });
      const db = createKysely(pool);
      ctx.pool = pool;
      ctx.db = db;
      // ADR-041 F4a test-harness: uygulama `app_tenant` (RLS-subject) altında
      // koşar → call_logs RLS gerçekten ısırır; sarılmamış withTenant call-site
      // 0 satır/hata → test kırmızı. Fixture/seed (superuser `db`) ayrı kalır.
      const appPool = createAppTenantPool(DB_URL ?? '');
      const appDb = createKysely(appPool);
      ctx.appDb = appDb;
      ctx.app = buildApp({
        pool: appPool,
        db: appDb,
        accessSecret: ACCESS_SECRET,
        agentSecret: 'test-agent-secret-min-32-chars-please-long',
        tenantId: TENANT_ID,
        webOrigin: 'http://localhost:5173',
      });

      await db
        .insertInto('tenants')
        .values([
          {
            id: TENANT_ID,
            name: 'Test Tenant Caller',
            slug: `test-caller-${TENANT_ID.slice(0, 8)}`,
          },
          {
            id: TENANT_B_ID,
            name: 'Test Tenant Caller B',
            slug: `test-caller-b-${TENANT_B_ID.slice(0, 8)}`,
          },
        ])
        .onConflict((oc) => oc.doNothing())
        .execute();

      await db
        .insertInto('caller_bridge_keys')
        .values({ id: randomUUID(), tenant_id: TENANT_ID, key_hash: hashCallerBridgeKey(BRIDGE_TOKEN) })
        .execute();

      // Tenant A: bypass pattern (0850 prefix maskeleme).
      await db
        .insertInto('tenant_settings')
        .values({
          tenant_id: TENANT_ID,
          caller_id_bypass_patterns: ['^0850'],
        })
        .onConflict((oc) =>
          oc.column('tenant_id').doUpdateSet({
            caller_id_bypass_patterns: ['^0850'],
          }),
        )
        .execute();
      await db
        .insertInto('tenant_settings')
        .values({ tenant_id: TENANT_B_ID })
        .onConflict((oc) => oc.doNothing())
        .execute();

      const adminHash = await hashPassword(ADMIN_PASSWORD);
      await db
        .insertInto('users')
        .values([
          {
            id: ADMIN_ID,
            tenant_id: TENANT_ID,
            email: ADMIN_EMAIL,
            username: ADMIN_USERNAME,
            password_hash: adminHash,
            role: 'admin',
          },
        ])
        .execute();

      ctx.adminToken = await loginAndGetToken(
        ctx.app,
        ADMIN_EMAIL,
        ADMIN_PASSWORD,
      );
    });

    afterAll(async () => {
      if (ctx.db !== undefined) {
        for (const tid of [TENANT_ID, TENANT_B_ID]) {
          await ctx.db
            .deleteFrom('refresh_tokens')
            .where('tenant_id', '=', tid)
            .execute();
          await ctx.db
            .deleteFrom('call_logs')
            .where('tenant_id', '=', tid)
            .execute();
          await ctx.db
            .deleteFrom('customer_phones')
            .where('tenant_id', '=', tid)
            .execute();
          await ctx.db
            .deleteFrom('customer_addresses')
            .where('tenant_id', '=', tid)
            .execute();
          await ctx.db
            .deleteFrom('customers')
            .where('tenant_id', '=', tid)
            .execute();
          await ctx.db
            .deleteFrom('audit_logs')
            .where('tenant_id', '=', tid)
            .execute();
          await ctx.db
            .deleteFrom('users')
            .where('tenant_id', '=', tid)
            .execute();
          await ctx.db
            .deleteFrom('tenant_settings')
            .where('tenant_id', '=', tid)
            .execute();
          await ctx.db
            .deleteFrom('tenants')
            .where('id', '=', tid)
            .execute();
        }
        await ctx.db.destroy();
      }
      // App-pool (app_tenant) sızıntısını kapat (S127 dersi: max_connections).
      await ctx.appDb?.destroy();
    });

    it('POST /bridge/caller-id/incoming bilinen telefon → 200 + customerId, call_log INSERT', async () => {
      const phone = uniquePhone();
      // Müşteri seed (rehberde olan numara)
      const customerId = randomUUID();
      await ctx.db!
        .insertInto('customers')
        .values({
          id: customerId,
          tenant_id: TENANT_ID,
          full_name: 'Bilinen Müşteri',
          note: null,
        })
        .execute();
      await ctx.db!
        .insertInto('customer_phones')
        .values({
          id: randomUUID(),
          tenant_id: TENANT_ID,
          customer_id: customerId,
          raw_phone: phone,
          normalized_phone: phone,
          is_primary: true,
          is_mobile: true,
        })
        .execute();

      const res = await request(ctx.app!)
        .post('/bridge/caller-id/incoming')
        .set('X-Bridge-Token', BRIDGE_TOKEN)
        .set('X-Tenant-Id', TENANT_ID)
        .send({ rawPhone: phone, receivedAt: new Date().toISOString() });

      expect(res.status).toBe(200);
      expect(res.body.accepted).toBe(true);
      expect(res.body.callLogId).toBeTruthy();

      // call_log persisted with customerId
      const log = await ctx.db!
        .selectFrom('call_logs')
        .selectAll()
        .where('id', '=', res.body.callLogId as string)
        .executeTakeFirst();
      expect(log).toBeDefined();
      expect(log!.customer_id).toBe(customerId);
      expect(log!.tenant_id).toBe(TENANT_ID);
    });

    it('POST /bridge/caller-id/incoming .NET DateTimeOffset "O" formatı (offset +00:00) → 200 (400 DEĞİL)', async () => {
      const phone = uniquePhone();
      // .NET bridge `DateTimeOffset.ToString("O")` → "…+00:00" (Z değil). datetime({offset:true}) şart.
      // Kontrat regresyon guard'ı: S86 canlı bridge testinde bu format 400 verdi (zod offset reddi).
      const res = await request(ctx.app!)
        .post('/bridge/caller-id/incoming')
        .set('X-Bridge-Token', BRIDGE_TOKEN)
        .set('X-Tenant-Id', TENANT_ID)
        .send({
          rawPhone: phone,
          lineNumber: 2,
          receivedAt: '2026-07-07T18:34:05.4310000+00:00',
        });

      expect(res.status).toBe(200);
      expect(res.body.accepted).toBe(true);
      expect(res.body.callLogId).toBeTruthy();
    });

    it('POST /bridge/caller-id/incoming bilinmeyen telefon → 200 + customerId null + call_log INSERT', async () => {
      const phone = uniquePhone();
      const res = await request(ctx.app!)
        .post('/bridge/caller-id/incoming')
        .set('X-Bridge-Token', BRIDGE_TOKEN)
        .set('X-Tenant-Id', TENANT_ID)
        .send({ rawPhone: phone, receivedAt: new Date().toISOString() });

      expect(res.status).toBe(200);
      expect(res.body.accepted).toBe(true);
      expect(res.body.callLogId).toBeTruthy();

      const log = await ctx.db!
        .selectFrom('call_logs')
        .selectAll()
        .where('id', '=', res.body.callLogId as string)
        .executeTakeFirst();
      expect(log).toBeDefined();
      expect(log!.customer_id).toBeNull();
    });

    it('S105: 1 dk içinde en fazla 2 satır — 3. çağrı YENİ SATIR açmaz ama accepted:true döner (popup gösterilir)', async () => {
      const phone = uniquePhone();
      // 5 sn'lik cihaz-tekrarı penceresinin DIŞINDA iki geçmiş kayıt kur
      // (gerçek zamanı beklememek için doğrudan INSERT).
      for (const secondsAgo of [30, 20]) {
        await ctx.db!
          .insertInto('call_logs')
          .values({
            id: randomUUID(),
            tenant_id: TENANT_ID,
            raw_phone: phone,
            normalized_phone: phone,
            customer_id: null,
            status: 'ringing',
            station_user_id: null,
            received_at: sql<Date>`now() - (${secondsAgo}::int * interval '1 second')`,
          })
          .execute();
      }

      const res = await request(ctx.app!)
        .post('/bridge/caller-id/incoming')
        .set('X-Bridge-Token', BRIDGE_TOKEN)
        .set('X-Tenant-Id', TENANT_ID)
        .send({ rawPhone: phone, receivedAt: new Date().toISOString() });

      // Çağrı KABUL edilir (emit yolu açık → popup çıkar; ürün sahibi kararı:
      // "ne zaman ararsa arasın pop-up açılsın").
      expect(res.status).toBe(200);
      expect(res.body.accepted).toBe(true);
      expect(res.body.callLogId).toBeTruthy();

      // Ama liste dolmasın: satır sayısı 2'de kalır ve dönen id mevcut
      // satırlardan biridir (yeni kayıt açılmadı).
      const rows = await ctx.db!
        .selectFrom('call_logs')
        .select(['id'])
        .where('tenant_id', '=', TENANT_ID)
        .where('normalized_phone', '=', phone)
        .execute();
      expect(rows).toHaveLength(2);
      expect(rows.map((r) => r.id)).toContain(res.body.callLogId as string);
    });

    // Denetim N-154 + N-153.
    it('kapatılmış satır yeniden kullanılınca tekrar "ringing" olur; okunamayan hat çağrıyı düşürmez', async () => {
      const phone = uniquePhone();
      for (const secondsAgo of [30, 20]) {
        await ctx.db!
          .insertInto('call_logs')
          .values({
            id: randomUUID(),
            tenant_id: TENANT_ID,
            raw_phone: phone,
            normalized_phone: phone,
            customer_id: null,
            status: 'dismissed',
            station_user_id: null,
            received_at: sql<Date>`now() - (${secondsAgo}::int * interval '1 second')`,
          })
          .execute();
      }
      const res = await request(ctx.app!)
        .post('/bridge/caller-id/incoming')
        .set('X-Bridge-Token', BRIDGE_TOKEN)
        .set('X-Tenant-Id', TENANT_ID)
        .send({ rawPhone: phone, lineNumber: null, receivedAt: new Date().toISOString() });
      expect(res.status).toBe(200);
      expect(res.body.accepted).toBe(true);
      const row = await ctx.db!
        .selectFrom('call_logs')
        .select('status')
        .where('id', '=', res.body.callLogId as string)
        .executeTakeFirstOrThrow();
      expect(row.status).toBe('ringing');
    });

    it('POST /bridge/caller-id/incoming masked (0850) → 200 accepted:false reason:masked_bypass, call_log YOK', async () => {
      const masked = `0850${Math.floor(1000000 + Math.random() * 8999999)}`;
      const before = await ctx.db!
        .selectFrom('call_logs')
        .select((eb) => eb.fn.countAll<string>().as('c'))
        .where('tenant_id', '=', TENANT_ID)
        .where('normalized_phone', '=', masked)
        .executeTakeFirst();

      const res = await request(ctx.app!)
        .post('/bridge/caller-id/incoming')
        .set('X-Bridge-Token', BRIDGE_TOKEN)
        .set('X-Tenant-Id', TENANT_ID)
        .send({ rawPhone: masked, receivedAt: new Date().toISOString() });

      expect(res.status).toBe(200);
      expect(res.body.accepted).toBe(false);
      expect(res.body.reason).toBe('masked_bypass');
      expect(res.body.callLogId).toBeNull();

      const after = await ctx.db!
        .selectFrom('call_logs')
        .select((eb) => eb.fn.countAll<string>().as('c'))
        .where('tenant_id', '=', TENANT_ID)
        .where('normalized_phone', '=', masked)
        .executeTakeFirst();
      // Sayı değişmedi
      expect(after!.c).toBe(before!.c);
    });

    it('POST /bridge/caller-id/incoming yanlış token → 401', async () => {
      const res = await request(ctx.app!)
        .post('/bridge/caller-id/incoming')
        .set('X-Bridge-Token', 'wrong-token')
        .set('X-Tenant-Id', TENANT_ID)
        .send({ rawPhone: uniquePhone(), receivedAt: new Date().toISOString() });
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('BRIDGE_TOKEN_INVALID');
    });

    it('ADR-052 K1.3: köprü anahtarı + BAŞKA tenant başlığı → 401 ve o tenant\'ta call_logs satırı YOK', async () => {
      const phone = uniquePhone();
      const res = await request(ctx.app!)
        .post('/bridge/caller-id/incoming')
        .set('X-Bridge-Token', BRIDGE_TOKEN)
        .set('X-Tenant-Id', TENANT_B_ID)
        .send({ rawPhone: phone, receivedAt: new Date().toISOString() });
      // Ayrı "yanlış tenant" kodu yok — yanlış token ile aynı gövde (kâhin yok).
      expect(res.status).toBe(401);
      expect(res.body).toEqual({ error: { code: 'BRIDGE_TOKEN_INVALID' } });

      const rows = await ctx.db!
        .selectFrom('call_logs')
        .select('id')
        .where('tenant_id', '=', TENANT_B_ID)
        .where('normalized_phone', '=', phone)
        .execute();
      expect(rows).toHaveLength(0);
    });

    it('ADR-052 K1.6: tenant başlığı BÜYÜK harfle gelse de kabul edilir (normalize)', async () => {
      const res = await request(ctx.app!)
        .post('/bridge/caller-id/incoming')
        .set('X-Bridge-Token', BRIDGE_TOKEN)
        .set('X-Tenant-Id', TENANT_ID.toUpperCase())
        .send({ rawPhone: uniquePhone(), receivedAt: new Date().toISOString() });
      expect(res.status).toBe(200);
      expect(res.body.accepted).toBe(true);

      const log = await ctx.db!
        .selectFrom('call_logs')
        .select('tenant_id')
        .where('id', '=', res.body.callLogId as string)
        .executeTakeFirst();
      expect(log?.tenant_id).toBe(TENANT_ID);
    });

    it('POST /bridge/caller-id/incoming geçersiz/boş normalize → 200 accepted:false reason:invalid', async () => {
      // "abc" normalize → '' → reason='invalid'
      const res = await request(ctx.app!)
        .post('/bridge/caller-id/incoming')
        .set('X-Bridge-Token', BRIDGE_TOKEN)
        .set('X-Tenant-Id', TENANT_ID)
        .send({ rawPhone: 'abcdef', receivedAt: new Date().toISOString() });

      expect(res.status).toBe(200);
      expect(res.body.accepted).toBe(false);
      expect(res.body.reason).toBe('invalid');
      expect(res.body.callLogId).toBeNull();
    });

    it('GET /caller-id/logs kendi tenant çağrısını GÖRÜR, farklı tenant çağrılarını görmez', async () => {
      // Tenant A'ya kendi call_log'u (bridge ile).
      const phoneA = uniquePhone();
      const bridgeResA = await request(ctx.app!)
        .post('/bridge/caller-id/incoming')
        .set('X-Bridge-Token', BRIDGE_TOKEN)
        .set('X-Tenant-Id', TENANT_ID)
        .send({ rawPhone: phoneA, receivedAt: new Date().toISOString() });
      expect(bridgeResA.status).toBe(200);
      expect(bridgeResA.body.accepted).toBe(true);
      const tenantALogId = bridgeResA.body.callLogId as string;

      // Tenant B'ye özel call_log seed — fixture (superuser db) ile. ADR-052
      // K5.1'den beri ortak köprü sırrı yalnız TENANT_ID'ye yazabilir, B'ye
      // köprüden seed artık 401 (aşağıdaki çapraz-tenant testi bunu kanıtlar).
      const phoneB = uniquePhone();
      const tenantBLogId = randomUUID();
      await ctx.db!
        .insertInto('call_logs')
        .values({
          id: tenantBLogId,
          tenant_id: TENANT_B_ID,
          raw_phone: phoneB,
          normalized_phone: phoneB,
          status: 'ringing',
        })
        .execute();

      // Tenant A admin GET → kendi log'unu GÖRÜR + tenantBLogId görünmemeli.
      // ADR-041 F4a negatif-kontrol: GET withTenant sarımı sökülürse RLS 0 satır
      // döndürür → `toContain(tenantALogId)` KIRMIZI (sahte-yeşil'i kırar).
      const res = await request(ctx.app!)
        .get('/caller-id/logs?limit=200')
        .set('Authorization', `Bearer ${ctx.adminToken!}`);
      expect(res.status).toBe(200);
      const ids = (res.body.data.calls as Array<{ id: string }>).map((c) => c.id);
      expect(ids).toContain(tenantALogId);
      expect(ids).not.toContain(tenantBLogId);

      // Not: Tenant B admin login'i mümkün değil — buildApp tenantId
      // hardcoded. Sanity "B sees own log" testi atlandı; izolasyonun
      // pozitif yönünü call_logs row'unun tenant_id=B olduğunu DB'den
      // doğrulayarak yerine getiriyoruz.
      const log = await ctx.db!
        .selectFrom('call_logs')
        .selectAll()
        .where('id', '=', tenantBLogId)
        .executeTakeFirst();
      expect(log).toBeDefined();
      expect(log!.tenant_id).toBe(TENANT_B_ID);
    });

    it('PATCH /caller-id/logs/:id/status kendi tenant çağrısını günceller (withTenant)', async () => {
      // Tenant A'ya call_log (bridge ile) → sonra admin PATCH ile status güncelle.
      // ADR-041 F4a negatif-kontrol: PATCH withTenant sarımı sökülürse RLS
      // altında updateCallLogStatus 0 satır → null → 404 (KIRMIZI). Sarım varken
      // 200 + güncellenmiş status döner.
      const phone = uniquePhone();
      const bridgeRes = await request(ctx.app!)
        .post('/bridge/caller-id/incoming')
        .set('X-Bridge-Token', BRIDGE_TOKEN)
        .set('X-Tenant-Id', TENANT_ID)
        .send({ rawPhone: phone, receivedAt: new Date().toISOString() });
      expect(bridgeRes.status).toBe(200);
      const callLogId = bridgeRes.body.callLogId as string;

      const res = await request(ctx.app!)
        .patch(`/caller-id/logs/${callLogId}/status`)
        .set('Authorization', `Bearer ${ctx.adminToken!}`)
        .send({ status: 'dismissed' });
      expect(res.status).toBe(200);
      expect(res.body.data.call.status).toBe('dismissed');

      // DB'de gerçekten güncellendiğini superuser ile doğrula.
      const row = await ctx.db!
        .selectFrom('call_logs')
        .select('status')
        .where('id', '=', callLogId)
        .executeTakeFirst();
      expect(row?.status).toBe('dismissed');
    });

    it('buildMostRecentPendingCall app_tenant altında ringing çağrıyı döner (withTenant)', async () => {
      // ADR-041 F4a — socket reconnect-telafi yolu (pending-caller-replay) call_logs
      // okur; withTenant sarımı sökülürse app_tenant altında RLS 0 satır → null
      // (KIRMIZI). Ringing bir çağrı seed (bridge) → appDb ile telafi kur.
      const phone = uniquePhone();
      const bridgeRes = await request(ctx.app!)
        .post('/bridge/caller-id/incoming')
        .set('X-Bridge-Token', BRIDGE_TOKEN)
        .set('X-Tenant-Id', TENANT_ID)
        .send({ rawPhone: phone, receivedAt: new Date().toISOString() });
      expect(bridgeRes.status).toBe(200);
      const callLogId = bridgeRes.body.callLogId as string;

      const pending = await buildMostRecentPendingCall(
        ctx.appDb!,
        TENANT_ID,
        300,
      );
      expect(pending).not.toBeNull();
      expect(pending!.callLogId).toBe(callLogId);
    });

    // ADR-016 §11 (S104) — reconnect telafisi: findMostRecentRinging yalnız
    // pencere içindeki EN SON hâlâ-ringing çağrıyı döndürür.
    it('findMostRecentRinging: taze ringing döner; eski/dismissed/opened DÖNMEZ', async () => {
      const repo = createCallLogsRepository(ctx.db!);
      const mk = async (
        phone: string,
        status: 'ringing' | 'dismissed' | 'opened_order',
        secondsAgo: number,
      ): Promise<void> => {
        await ctx.db!
          .insertInto('call_logs')
          .values({
            id: randomUUID(),
            tenant_id: TENANT_ID,
            raw_phone: phone,
            normalized_phone: phone,
            status,
            received_at: sql<Date>`now() - (${secondsAgo}::int * interval '1 second')`,
          })
          .execute();
      };
      // Temiz başlangıç (önceki testlerin call_log'ları karışmasın).
      await ctx.db!.deleteFrom('call_logs').where('tenant_id', '=', TENANT_ID).execute();
      await mk('05001112233', 'ringing', 400); // pencere DIŞI (>300sn)
      await mk('05002223344', 'dismissed', 30); // görülmüş
      await mk('05003334455', 'opened_order', 20); // görülmüş
      await mk('05004445566', 'ringing', 60); // ← beklenen
      await mk('05005556677', 'ringing', 90); // daha eski ringing

      const found = await repo.findMostRecentRinging(TENANT_ID, 300);
      expect(found).not.toBeNull();
      expect(found!.normalized_phone).toBe('05004445566');

      // Hiç taze ringing yoksa null.
      await ctx.db!
        .updateTable('call_logs')
        .set({ status: 'dismissed' })
        .where('tenant_id', '=', TENANT_ID)
        .where('status', '=', 'ringing')
        .execute();
      expect(await repo.findMostRecentRinging(TENANT_ID, 300)).toBeNull();
    });
  },
);
