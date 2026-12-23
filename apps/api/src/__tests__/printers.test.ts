import { randomUUID } from 'node:crypto';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { createPool, createKysely, type DB } from '@restoran-pos/db';
import { createAppTenantPool } from './helpers/appTenantPool';
import type { Kysely } from 'kysely';
import type { Pool } from 'pg';
import type { Express } from 'express';
import { buildApp } from '../app';
import { hashPassword } from '../auth/password';
import { signAccessToken } from '../auth/jwt';

/**
 * ADR-032 Amendment 2 — Yazıcı yönetim ekranı (Dilim A + B) entegrasyon testi.
 *
 * Kapsam: GET /printers (durum eşikleri · kuyruk derinliği · yetim kuyruk ·
 * filtresiz çipi · cross-tenant izolasyon · RBAC) · PATCH /printers/:id
 * (display_name + audit) · PUT /printers/:id/categories (istasyon atama diff +
 * audit + kitchen_print/UUID guard'ları) · claim-side declared_kinds gözlem
 * yazımı (K2).
 *
 * Fixture dersleri: user token'ları signAccessToken ile DOĞRUDAN imzalanır
 * (loginLimiter'a hiç dokunmadan); tenant izole; agent JWT doğrudan imzalanır
 * (kind-filter test emsali); cleanup FK sırasına dikkat (audit_logs → print_jobs
 * → categories → agents; users/tenant afterAll'da); pool.end() tek kez.
 */

const DB_URL = process.env['DATABASE_URL'];
const ACCESS_SECRET = 'test-secret-min-32-chars-please-be-long-enough';
const AGENT_SECRET = 'test-agent-secret-min-32-chars-please-long';

const TENANT_ID = randomUUID();
const ADMIN_ID = randomUUID();
const CASHIER_ID = randomUUID();
const WAITER_ID = randomUUID();
const KITCHEN_ID = randomUUID();

interface TestCtx {
  pool: Pool;
  db: Kysely<DB>;
  appDb: Kysely<DB>;
  app: Express;
  adminToken: string;
  cashierToken: string;
  waiterToken: string;
  kitchenToken: string;
}

const ctx: Partial<TestCtx> = {};

function userToken(userId: string, role: string): string {
  return signAccessToken(
    { sub: userId, tenant_id: TENANT_ID, role },
    ACCESS_SECRET,
  );
}

describe.skipIf(DB_URL === undefined || DB_URL.length === 0)(
  'ADR-032 Amd2 — /printers (yazıcı yönetim ekranı)',
  () => {
    beforeAll(async () => {
      const pool = createPool({ connectionString: DB_URL ?? '' });
      const db = createKysely(pool);
      ctx.pool = pool;
      ctx.db = db;
      // ADR-041 F4b test-harness: app `app_tenant` (RLS-subject) → categories
      // (GET /printers assignedCategoryCount + PUT station-assign) RLS gerçekten
      // ısırır; sarılmamış olsa assignedCategoryCount 0 → test kırmızı (qa BLOCKER).
      // Seed superuser `db`; agents/print_jobs RLS'siz → app_tenant altında çalışır.
      const appPool = createAppTenantPool(DB_URL ?? '');
      const appDb = createKysely(appPool);
      ctx.appDb = appDb;
      ctx.app = buildApp({
        pool: appPool,
        db: appDb,
        accessSecret: ACCESS_SECRET,
        agentSecret: AGENT_SECRET,
        tenantId: TENANT_ID,
        webOrigin: 'http://localhost:5173',
      });

      await db
        .insertInto('tenants')
        .values({
          id: TENANT_ID,
          name: 'Test Tenant Printers',
          slug: `test-printers-${TENANT_ID.slice(0, 8)}`,
        })
        .onConflict((oc) => oc.doNothing())
        .execute();
      await db
        .insertInto('tenant_settings')
        .values({ tenant_id: TENANT_ID })
        .onConflict((oc) => oc.doNothing())
        .execute();

      const hash = await hashPassword('irrelevant-pass-1234');
      await db
        .insertInto('users')
        .values(
          (
            [
              [ADMIN_ID, 'admin'],
              [CASHIER_ID, 'cashier'],
              [WAITER_ID, 'waiter'],
              [KITCHEN_ID, 'kitchen'],
            ] as const
          ).map(([id, role]) => ({
            id,
            tenant_id: TENANT_ID,
            email: `${role}-${id.slice(0, 8)}@example.com`,
            username: `${role}-${id.slice(0, 8)}`,
            password_hash: hash,
            role,
          })),
        )
        .execute();

      ctx.adminToken = userToken(ADMIN_ID, 'admin');
      ctx.cashierToken = userToken(CASHIER_ID, 'cashier');
      ctx.waiterToken = userToken(WAITER_ID, 'waiter');
      ctx.kitchenToken = userToken(KITCHEN_ID, 'kitchen');
    });

    beforeEach(async () => {
      const db = ctx.db!;
      // GET agregatı tüm tenant satırlarını kapsar → her test kendi fixture'ını
      // kurar; ortak durum sıfırlanır (users/tenant korunur).
      await db.deleteFrom('audit_logs').where('tenant_id', '=', TENANT_ID).execute();
      await db.deleteFrom('print_jobs').where('tenant_id', '=', TENANT_ID).execute();
      await db.deleteFrom('categories').where('tenant_id', '=', TENANT_ID).execute();
      await db.deleteFrom('agents').where('tenant_id', '=', TENANT_ID).execute();
    });

    afterAll(async () => {
      const db = ctx.db;
      if (db === undefined) return;
      await db.deleteFrom('audit_logs').where('tenant_id', '=', TENANT_ID).execute();
      await db.deleteFrom('print_jobs').where('tenant_id', '=', TENANT_ID).execute();
      await db.deleteFrom('categories').where('tenant_id', '=', TENANT_ID).execute();
      await db.deleteFrom('agents').where('tenant_id', '=', TENANT_ID).execute();
      await db.deleteFrom('refresh_tokens').where('tenant_id', '=', TENANT_ID).execute();
      await db.deleteFrom('users').where('tenant_id', '=', TENANT_ID).execute();
      await db.deleteFrom('tenant_settings').where('tenant_id', '=', TENANT_ID).execute();
      await db.deleteFrom('tenants').where('id', '=', TENANT_ID).execute();
      await db.destroy();
      await ctx.appDb?.destroy();
    });

    // ─── fixtures ────────────────────────────────────────────────────────────

    async function insertAgent(opts: {
      declaredKinds?: string[] | null;
      lastSeenAt?: Date | null;
      revokedAt?: Date | null;
      /** Ham TEXT — liste DIŞI değer yazabilmek için bilerek `string`. */
      revokeReason?: string | null;
      displayName?: string | null;
      tenantId?: string;
      /** ADR-044 K4 — ajanın bildirdiği sürüm (gözlem; NULL = bildirmedi). */
      agentVersion?: string | null;
    }): Promise<string> {
      const id = randomUUID();
      const tid = opts.tenantId ?? TENANT_ID;
      await ctx.db!
        .insertInto('agents')
        .values({
          id,
          tenant_id: tid,
          device_fingerprint: `fp-${id.slice(0, 8)}`,
          api_key_hash: await bcrypt.hash(`pk_test_${id.slice(0, 6)}`, 4),
          declared_kinds: opts.declaredKinds ?? null,
          last_seen_at: opts.lastSeenAt ?? null,
          revoked_at: opts.revokedAt ?? null,
          revoke_reason: opts.revokeReason ?? null,
          display_name: opts.displayName ?? null,
          agent_version: opts.agentVersion ?? null,
        })
        .execute();
      return id;
    }

    async function insertCategory(opts: {
      kitchenPrint?: boolean;
      printStation?: string | null;
    }): Promise<string> {
      const id = randomUUID();
      await ctx.db!
        .insertInto('categories')
        .values({
          id,
          tenant_id: TENANT_ID,
          name: `Cat-${id.slice(0, 8)}`,
          kitchen_print: opts.kitchenPrint ?? true,
          print_station: opts.printStation ?? null,
        })
        .execute();
      return id;
    }

    /** `print_jobs.status` DB enum'u — Kysely union'ı ile birebir. */
    type JobStatus =
      | 'queued'
      | 'printing'
      | 'success'
      | 'failed'
      | 'cancelled'
      | 'retry';

    async function insertJob(
      kind: string,
      status: JobStatus = 'queued',
    ): Promise<void> {
      await ctx.db!
        .insertInto('print_jobs')
        .values({
          id: randomUUID(),
          tenant_id: TENANT_ID,
          status,
          payload: { kind },
        })
        .execute();
    }

    /**
     * Belirli bir ajana **pinlenmiş** iş (Amd14 yetim-iş sayımı için).
     * `insertJob` imzası 20+ çağrı yerinde kullanıldığı için değiştirilmedi.
     */
    async function insertPrintJob(opts: {
      targetAgentId: string;
      status?: JobStatus;
    }): Promise<void> {
      await ctx.db!
        .insertInto('print_jobs')
        .values({
          id: randomUUID(),
          tenant_id: TENANT_ID,
          status: opts.status ?? 'queued',
          payload: { kind: 'bill' },
          target_agent_id: opts.targetAgentId,
        })
        .execute();
    }

    function getPrinters(token: string): request.Test {
      return request(ctx.app!)
        .get('/printers')
        .set('Authorization', `Bearer ${token}`);
    }

    function agentJwt(agentId: string): string {
      return jwt.sign({ type: 'agent', tid: TENANT_ID }, AGENT_SECRET, {
        algorithm: 'HS256',
        expiresIn: '1h',
        subject: agentId,
        jwtid: randomUUID(),
      });
    }

    // ─── GET /printers — RBAC ────────────────────────────────────────────────

    it('GET admin → 200, { printers, orphanKinds } şekli', async () => {
      const res = await getPrinters(ctx.adminToken!);
      expect(res.status).toBe(200);
      expect(Array.isArray(res.body.data.printers)).toBe(true);
      expect(Array.isArray(res.body.data.orphanKinds)).toBe(true);
    });

    it('GET cashier → 403 AUTH_FORBIDDEN', async () => {
      const res = await getPrinters(ctx.cashierToken!);
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('AUTH_FORBIDDEN');
    });

    it('GET waiter → 403 AUTH_FORBIDDEN', async () => {
      const res = await getPrinters(ctx.waiterToken!);
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('AUTH_FORBIDDEN');
    });

    it('GET kitchen → 403 AUTH_FORBIDDEN', async () => {
      const res = await getPrinters(ctx.kitchenToken!);
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('AUTH_FORBIDDEN');
    });

    it('GET no auth → 401 AUTH_TOKEN_INVALID', async () => {
      const res = await request(ctx.app!).get('/printers');
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('AUTH_TOKEN_INVALID');
    });

    // ─── GET /printers — durum eşikleri (K10) ────────────────────────────────

    it('durum eşikleri: online/delayed/offline/pending/disabled', async () => {
      const now = Date.now();
      const onlineId = await insertAgent({ lastSeenAt: new Date(now - 10_000) });
      const delayedId = await insertAgent({ lastSeenAt: new Date(now - 2 * 60_000) });
      const offlineId = await insertAgent({ lastSeenAt: new Date(now - 10 * 60_000) });
      const pendingId = await insertAgent({ lastSeenAt: null });
      const disabledId = await insertAgent({
        lastSeenAt: new Date(now - 10_000),
        revokedAt: new Date(now),
      });

      const res = await getPrinters(ctx.adminToken!);
      expect(res.status).toBe(200);
      const byId = new Map<string, string>(
        res.body.data.printers.map((p: { id: string; status: string }) => [
          p.id,
          p.status,
        ]),
      );
      expect(byId.get(onlineId)).toBe('online');
      expect(byId.get(delayedId)).toBe('delayed');
      expect(byId.get(offlineId)).toBe('offline');
      expect(byId.get(pendingId)).toBe('pending');
      expect(byId.get(disabledId)).toBe('disabled');
    });

    it('filterless: declared_kinds NULL + görülmüş → true; pending → false', async () => {
      const seenId = await insertAgent({
        declaredKinds: null,
        lastSeenAt: new Date(),
      });
      const pendingId = await insertAgent({
        declaredKinds: null,
        lastSeenAt: null,
      });
      const res = await getPrinters(ctx.adminToken!);
      const byId = new Map<string, boolean>(
        res.body.data.printers.map((p: { id: string; filterless: boolean }) => [
          p.id,
          p.filterless,
        ]),
      );
      expect(byId.get(seenId)).toBe(true);
      expect(byId.get(pendingId)).toBe(false);
    });

    // Denetim N-146 — ortak kuyruk filtresiz yazıcının kartında görünür.
    it('filtresiz çeken yazıcı ortak kuyruktaki işleri kendi derinliğinde gösterir', async () => {
      const seenId = await insertAgent({ declaredKinds: null, lastSeenAt: new Date() });
      const pendingId = await insertAgent({ declaredKinds: null, lastSeenAt: null });
      await insertJob('bill', 'queued');
      const res = await getPrinters(ctx.adminToken!);
      const depths = (id: string) =>
        (
          res.body.data.printers as Array<{
            id: string;
            queueDepths: Array<{ kind: string; queued: number }>;
          }>
        ).find((p) => p.id === id)!.queueDepths;
      expect(depths(seenId).find((d) => d.kind === 'bill')?.queued).toBeGreaterThanOrEqual(1);
      expect(depths(pendingId)).toEqual([]);
    });

    // ─── GET /printers — kuyruk derinliği + atanmış kategori ──────────────────

    it('queueDepths + assignedCategoryCount: grill yazıcısı', async () => {
      const grillId = await insertAgent({
        declaredKinds: ['grill'],
        lastSeenAt: new Date(),
      });
      await insertJob('grill', 'queued');
      await insertJob('grill', 'cancelled');
      await insertCategory({ kitchenPrint: true, printStation: 'grill' });
      await insertCategory({ kitchenPrint: true, printStation: 'grill' });

      const res = await getPrinters(ctx.adminToken!);
      const printer = res.body.data.printers.find(
        (p: { id: string }) => p.id === grillId,
      );
      expect(printer.assignedCategoryCount).toBe(2);
      expect(printer.queueDepths).toEqual([
        { kind: 'grill', queued: 1, failed: 1 },
      ]);
    });

    it('failed kovası = son 24 saatte cancelled olan işler (ADR-004 Amd15 PR-4)', async () => {
      // API hiçbir işi `failed`'a geçirmez (sonuç ucu retry/cancelled yazar);
      // çip `failed` saydığı sürece daima 0 kalıyordu. Kayıp iş = cancelled.
      const kitchenId = await insertAgent({
        declaredKinds: ['kitchen'],
        lastSeenAt: new Date(),
      });
      await insertJob('kitchen', 'cancelled');
      await insertJob('kitchen', 'cancelled');
      await insertJob('kitchen', 'retry');
      // 24 saatten eski iptal: sayılmaz (dünkü kayıp bugünün sinyali değil).
      await ctx.db!
        .insertInto('print_jobs')
        .values({
          id: randomUUID(),
          tenant_id: TENANT_ID,
          status: 'cancelled',
          payload: { kind: 'kitchen' },
          updated_at: new Date(Date.now() - 25 * 60 * 60_000),
        })
        .execute();
      // Başarılı iş hiçbir kovaya girmez.
      await insertJob('kitchen', 'success');

      const res = await getPrinters(ctx.adminToken!);
      const printer = res.body.data.printers.find(
        (p: { id: string }) => p.id === kitchenId,
      );
      expect(printer.queueDepths).toEqual([
        { kind: 'kitchen', queued: 1, failed: 2 },
      ]);
    });

    // ─── GET /printers — yetim kuyruk (K10, en yüksek değer) ──────────────────

    it('yetim kuyruk: grill işi var + çevrimiçi grill yazıcı YOK → orphan', async () => {
      // grill agent OFFLINE (10 dk) → grill'i kapsamıyor.
      await insertAgent({
        declaredKinds: ['grill'],
        lastSeenAt: new Date(Date.now() - 10 * 60_000),
      });
      await insertJob('grill', 'queued');

      const res = await getPrinters(ctx.adminToken!);
      expect(res.body.data.orphanKinds).toContain('grill');
    });

    it('yetim kuyruk YOK: yalnız iptal (cancelled) grill işi + çevrimiçi grill yazıcı YOK', async () => {
      // Amd15 PR-4: failed kovası artık cancelled sayıyor; terminal iş bekleyen
      // iş değildir → yetim şeridini yakmamalı.
      await insertAgent({
        declaredKinds: ['grill'],
        lastSeenAt: new Date(Date.now() - 10 * 60_000),
      });
      await insertJob('grill', 'cancelled');

      const res = await getPrinters(ctx.adminToken!);
      expect(res.body.data.orphanKinds).not.toContain('grill');
    });

    it('yetim kuyruk YOK: grill işi var + çevrimiçi grill yazıcı VAR', async () => {
      await insertAgent({
        declaredKinds: ['grill'],
        lastSeenAt: new Date(),
      });
      await insertJob('grill', 'queued');

      const res = await getPrinters(ctx.adminToken!);
      expect(res.body.data.orphanKinds).not.toContain('grill');
    });

    it('yetim kuyruk YOK: çevrimiçi filtresiz yazıcı tüm türleri kapsar', async () => {
      await insertAgent({ declaredKinds: null, lastSeenAt: new Date() });
      await insertJob('grill', 'queued');
      await insertJob('kitchen', 'failed');

      const res = await getPrinters(ctx.adminToken!);
      expect(res.body.data.orphanKinds).toEqual([]);
    });

    // ─── GET /printers — cross-tenant izolasyon ──────────────────────────────

    it('cross-tenant: başka tenant yazıcısı listede GÖRÜNMEZ', async () => {
      const otherTenantId = randomUUID();
      await ctx.db!
        .insertInto('tenants')
        .values({
          id: otherTenantId,
          name: 'Other Printers Tenant',
          slug: `other-pr-${otherTenantId.slice(0, 8)}`,
        })
        .execute();
      const otherAgentId = await insertAgent({
        lastSeenAt: new Date(),
        tenantId: otherTenantId,
      });
      const ownAgentId = await insertAgent({ lastSeenAt: new Date() });

      const res = await getPrinters(ctx.adminToken!);
      const ids = res.body.data.printers.map((p: { id: string }) => p.id);
      expect(ids).toContain(ownAgentId);
      expect(ids).not.toContain(otherAgentId);

      await ctx.db!.deleteFrom('agents').where('id', '=', otherAgentId).execute();
      await ctx.db!
        .deleteFrom('tenants')
        .where('id', '=', otherTenantId)
        .execute();
    });

    // ─── GET /printers/available (ADR-032 Amd4 K2.2) ─────────────────────────

    function getAvailable(token?: string): request.Test {
      const req = request(ctx.app!).get('/printers/available');
      return token === undefined
        ? req
        : req.set('Authorization', `Bearer ${token}`);
    }

    it('available: admin/cashier/waiter → 200; kitchen → 403; anonim → 401', async () => {
      await insertAgent({ lastSeenAt: new Date(), displayName: 'Kasa' });

      for (const token of [
        ctx.adminToken!,
        ctx.cashierToken!,
        ctx.waiterToken!,
      ]) {
        const res = await getAvailable(token);
        expect(res.status).toBe(200);
        expect(Array.isArray(res.body.data.printers)).toBe(true);
      }

      const kitchenRes = await getAvailable(ctx.kitchenToken!);
      expect(kitchenRes.status).toBe(403);
      expect(kitchenRes.body.error.code).toBe('AUTH_FORBIDDEN');

      const anonRes = await getAvailable();
      expect(anonRes.status).toBe(401);
    });

    it('available: revoked yazıcı listede YOK', async () => {
      const activeId = await insertAgent({
        lastSeenAt: new Date(),
        displayName: 'Fırın',
      });
      const revokedId = await insertAgent({
        lastSeenAt: new Date(),
        displayName: 'Eski Kasa',
        revokedAt: new Date(),
      });

      const res = await getAvailable(ctx.cashierToken!);
      expect(res.status).toBe(200);
      const ids = res.body.data.printers.map((p: { id: string }) => p.id);
      expect(ids).toContain(activeId);
      expect(ids).not.toContain(revokedId);
    });

    it('available: yanıt YALNIZ id/displayName/status/isBillPrinter taşır (alan sızıntısı yok)', async () => {
      await insertAgent({
        lastSeenAt: new Date(),
        displayName: 'Kasa',
        declaredKinds: ['bill'],
      });

      const res = await getAvailable(ctx.waiterToken!);
      expect(res.status).toBe(200);
      const printer = res.body.data.printers[0] as Record<string, unknown>;
      expect(Object.keys(printer).sort()).toEqual([
        'displayName',
        'id',
        'isBillPrinter',
        'status',
      ]);
      expect(printer['isBillPrinter']).toBe(true);
      expect(printer['status']).toBe('online');
      // Ops/envanter alanları bu role SIZMAZ.
      expect(printer['deviceFingerprint']).toBeUndefined();
      expect(printer['declaredKinds']).toBeUndefined();
      expect(printer['queueDepths']).toBeUndefined();
      // `pinnedPendingJobs` de ops verisidir (Amd14) — garson görmez. Üstteki
      // anahtar-kümesi eşitliği bunu zaten yakalar; niyet açıkça yazılı kalsın.
      expect(printer['pinnedPendingJobs']).toBeUndefined();
    });

    it('available: sıralama kasa yazıcısı önce, sonra durum rütbesi', async () => {
      // Ekleme sırası bilinçli olarak beklenen sıranın TERSİ.
      await insertAgent({
        lastSeenAt: new Date(Date.now() - 10 * 60_000), // offline
        displayName: 'Izgara',
        declaredKinds: ['grill'],
      });
      await insertAgent({
        lastSeenAt: new Date(), // online
        displayName: 'Fırın',
        declaredKinds: ['kitchen'],
      });
      await insertAgent({
        lastSeenAt: new Date(Date.now() - 10 * 60_000), // offline ama kasa
        displayName: 'Kasa',
        declaredKinds: ['bill'],
      });

      const res = await getAvailable(ctx.adminToken!);
      const names = res.body.data.printers.map(
        (p: { displayName: string }) => p.displayName,
      );
      expect(names).toEqual(['Kasa', 'Fırın', 'Izgara']);
    });

    it('available: cross-tenant yazıcı DÖNMEZ', async () => {
      const otherTenantId = randomUUID();
      await ctx.db!
        .insertInto('tenants')
        .values({
          id: otherTenantId,
          name: 'Other Available Tenant',
          slug: `other-av-${otherTenantId.slice(0, 8)}`,
        })
        .execute();
      const otherAgentId = await insertAgent({
        lastSeenAt: new Date(),
        tenantId: otherTenantId,
      });
      const ownAgentId = await insertAgent({ lastSeenAt: new Date() });

      const res = await getAvailable(ctx.cashierToken!);
      const ids = res.body.data.printers.map((p: { id: string }) => p.id);
      expect(ids).toContain(ownAgentId);
      expect(ids).not.toContain(otherAgentId);

      await ctx.db!.deleteFrom('agents').where('id', '=', otherAgentId).execute();
      await ctx.db!
        .deleteFrom('tenants')
        .where('id', '=', otherTenantId)
        .execute();
    });

    it('available: etiketsiz yazıcı boş ad DÖNDÜRMEZ (fingerprint kısaltması)', async () => {
      const id = await insertAgent({ lastSeenAt: new Date(), displayName: null });
      const res = await getAvailable(ctx.adminToken!);
      const printer = res.body.data.printers.find(
        (p: { id: string }) => p.id === id,
      ) as { displayName: string };
      expect(printer.displayName.length).toBeGreaterThan(0);
    });

    // ─── claim-side declared_kinds gözlem yazımı (K2) ────────────────────────

    it('declared_kinds poll sonrası dolar (?kind=grill → ["grill"])', async () => {
      const agentId = await insertAgent({
        declaredKinds: null,
        lastSeenAt: new Date(),
      });
      const token = agentJwt(agentId);

      // wait=0 → job yok → 204; ama declared_kinds fire-and-forget yazılır.
      const claim = await request(ctx.app!)
        .get('/print/v1/jobs/next?wait=0&kind=grill')
        .set('Authorization', `Bearer ${token}`);
      expect(claim.status).toBe(204);

      // fire-and-forget → kısa poll ile bekle.
      let declared: string[] | null = null;
      for (let i = 0; i < 20; i++) {
        const row = await ctx.db!
          .selectFrom('agents')
          .select('declared_kinds')
          .where('id', '=', agentId)
          .executeTakeFirst();
        declared = row?.declared_kinds ?? null;
        if (declared !== null) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(declared).toEqual(['grill']);
    });

    it('filtreli → filtresiz geçen agent declared_kinds NULL\'a döner (bayat gözlem kalmaz)', async () => {
      // Güvenlik denetimi H-1: yazım "kinds !== null" koşulundaydı; agent
      // `?kind=` göndermeyi bırakınca eski dizi satırda sonsuza dek kalıyor,
      // "filtresiz çekiyor" uyarısı hiç yanmıyor ve yetim-kuyruk hesabı bayat
      // veriden kuruluyordu (K2'nin panzehiri olduğunu iddia ettiği v3 `roles`
      // yalanının aynısı).
      const agentId = await insertAgent({
        declaredKinds: ['grill'],
        lastSeenAt: new Date(),
      });
      const token = agentJwt(agentId);

      const claim = await request(ctx.app!)
        .get('/print/v1/jobs/next?wait=0')
        .set('Authorization', `Bearer ${token}`);
      expect(claim.status).toBe(204);

      let declared: string[] | null = ['grill'];
      for (let i = 0; i < 20; i++) {
        const row = await ctx.db!
          .selectFrom('agents')
          .select('declared_kinds')
          .where('id', '=', agentId)
          .executeTakeFirst();
        declared = row?.declared_kinds ?? null;
        if (declared === null) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(declared).toBeNull();
    });

    // ─── sürüm görünürlüğü: agentVersion + versionStale (ADR-044 K4) ────────
    //
    // ⚠️ [[feedback_zod_schema_silently_drops_field]]: şema + sunucu yanıtı +
    // istemci tipi üçü birlikte değişmezse alan SESSİZCE düşer (hata/log yok).
    // Bu yüzden DTO alanı doğrudan yanıt gövdesinden okunur.
    describe('agentVersion / versionStale (ADR-044 K4)', () => {
      const ENV_KEY = 'PRINT_AGENT_EXPECTED_VERSION';
      const originalExpected = process.env[ENV_KEY];

      afterEach(() => {
        if (originalExpected === undefined) delete process.env[ENV_KEY];
        else process.env[ENV_KEY] = originalExpected;
      });

      async function printerById(
        id: string,
      ): Promise<{ agentVersion: string | null; versionStale: boolean }> {
        const res = await getPrinters(ctx.adminToken!);
        expect(res.status).toBe(200);
        const found = (
          res.body.data.printers as {
            id: string;
            agentVersion: string | null;
            versionStale: boolean;
          }[]
        ).find((p) => p.id === id);
        expect(found, 'yazıcı DTO listesinde yok').toBeDefined();
        return found!;
      }

      it('DTO sürümü taşır (alan sessizce düşmüyor)', async () => {
        delete process.env[ENV_KEY];
        const id = await insertAgent({
          lastSeenAt: new Date(),
          agentVersion: '0.0.5',
        });
        const dto = await printerById(id);
        expect(dto.agentVersion).toBe('0.0.5');
      });

      it('env BOŞ → sürüm NULL olsa bile versionStale false (yanlış alarm yok)', async () => {
        delete process.env[ENV_KEY];
        const withNull = await insertAgent({
          lastSeenAt: new Date(),
          agentVersion: null,
        });
        const withValue = await insertAgent({
          lastSeenAt: new Date(),
          agentVersion: '0.0.4',
        });

        expect((await printerById(withNull)).versionStale).toBe(false);
        expect((await printerById(withNull)).agentVersion).toBeNull();
        expect((await printerById(withValue)).versionStale).toBe(false);
      });

      it('env boş-dizgeli (sadece boşluk) → yine uyarmaz', async () => {
        process.env[ENV_KEY] = '   ';
        const id = await insertAgent({
          lastSeenAt: new Date(),
          agentVersion: '0.0.1',
        });
        expect((await printerById(id)).versionStale).toBe(false);
      });

      it('env dolu + farklı sürüm → true', async () => {
        process.env[ENV_KEY] = '0.0.5';
        const id = await insertAgent({
          lastSeenAt: new Date(),
          agentVersion: '0.0.4',
        });
        expect((await printerById(id)).versionStale).toBe(true);
      });

      /**
       * 🔴 Kasıtlı: ölçülen arıza "ajan eski build'de donmuş"tu ve eski build
       * sürüm GÖNDERMEZ → NULL'ı muaf tutmak rozetin var olma sebebini
       * kaçırırdı.
       */
      it('env dolu + sürüm NULL → true (bildirmeyen de bayattır)', async () => {
        process.env[ENV_KEY] = '0.0.5';
        const id = await insertAgent({
          lastSeenAt: new Date(),
          agentVersion: null,
        });
        expect((await printerById(id)).versionStale).toBe(true);
      });

      /**
       * ADR-044 **Amd1 K1** — tek istisna: `last_seen_at IS NULL`.
       *
       * Arkasında ajan HİÇ bağlanmamış bir kayıtta güncellenecek bir şey yoktur
       * → rozet asla sönemez, yani kalıcı yanlış alarm olur. Canlıda
       * `bootstrap-initial` kartında görüldü (2026-11-14).
       *
       * 🔴 Bu testin negatif kontrolleri AYRI testler olarak zaten var ve
       * geçmeye devam etmeli, yoksa düzeltme rozeti tamamen öldürmüş olur:
       *  • *"env dolu + sürüm NULL → true"* (yukarıda) — donmuş eski build
       *    BAĞLANIR, yalnız sürüm göndermez; rozetin var olma sebebi.
       *  • *"kilitli yazıcıda da aynı kural koşar"* (aşağıda) — kilit ölçüt
       *    DEĞİL; kilitli ama daha önce görülmüş yazıcı bayat kalır.
       */
      it('env dolu + HİÇ GÖRÜLMEMİŞ kayıt → false (kalıcı yanlış alarm yok)', async () => {
        process.env[ENV_KEY] = '0.0.5';
        const id = await insertAgent({
          lastSeenAt: null,
          agentVersion: null,
        });
        const dto = await printerById(id);
        expect(dto.versionStale).toBe(false);
        expect(dto.agentVersion).toBeNull();
      });

      it('env dolu + HİÇ GÖRÜLMEMİŞ + KİLİTLİ kayıt → false (bootstrap vakası)', async () => {
        process.env[ENV_KEY] = '0.0.5';
        const id = await insertAgent({
          lastSeenAt: null,
          revokedAt: new Date(),
          revokeReason: 'decommissioned',
          agentVersion: null,
        });
        expect((await printerById(id)).versionStale).toBe(false);
      });

      it('env dolu + eşit sürüm → false', async () => {
        process.env[ENV_KEY] = '0.0.5';
        const id = await insertAgent({
          lastSeenAt: new Date(),
          agentVersion: '0.0.5',
        });
        expect((await printerById(id)).versionStale).toBe(false);
      });

      it('kilitli yazıcıda da aynı kural koşar (özel dal yok)', async () => {
        process.env[ENV_KEY] = '0.0.5';
        const id = await insertAgent({
          lastSeenAt: new Date(),
          revokedAt: new Date(),
          revokeReason: 'decommissioned',
          agentVersion: '0.0.4',
        });
        const dto = await printerById(id);
        expect(dto.versionStale).toBe(true);
        expect(dto.agentVersion).toBe('0.0.4');
      });
    });

    // ─── DELETE /printers/:id — hiç kullanılmamış kaydı kaldır (Amd1 K2) ─────
    describe('DELETE /printers/:id (ADR-044 Amd1 K2)', () => {
      function del(id: string, token: string) {
        return request(ctx.app!)
          .delete(`/printers/${id}`)
          .set('Authorization', `Bearer ${token}`);
      }

      async function rowExists(id: string): Promise<boolean> {
        const row = await ctx.db!
          .selectFrom('agents')
          .select('id')
          .where('id', '=', id)
          .executeTakeFirst();
        return row !== undefined;
      }

      it('kilitli + hiç görülmemiş + hiç iş basmamış → 200, satır GİDER, audit yazılır', async () => {
        const id = await insertAgent({
          lastSeenAt: null,
          revokedAt: new Date(),
          revokeReason: 'decommissioned',
          displayName: 'bootstrap-initial',
        });

        const res = await del(id, ctx.adminToken!);
        expect(res.status).toBe(200);
        expect(res.body.data.printer.id).toBe(id);
        expect(await rowExists(id)).toBe(false);

        // Denetim izi satırdan ÖNCE yazılır: silindikten sonra kimliği başka
        // hiçbir yerden okunamaz, iz tek kaynaktır.
        const audit = await ctx.db!
          .selectFrom('audit_logs')
          .select(['event_type', 'payload'])
          .where('entity_id', '=', id)
          .where('event_type', '=', 'printer.removed')
          .executeTakeFirst();
        expect(audit, 'printer.removed audit kaydı yok').toBeDefined();
        expect((audit!.payload as { display_name?: string }).display_name).toBe(
          'bootstrap-initial',
        );
      });

      /**
       * 🔴 En kritik kapı. Kilitli OLMAYAN bootstrap satırı **anahtar
       * zincirinde** olabilir: gerçek ajan ilk kaydında `api_key_hash`'i ondan
       * kopyalar. Canlı ölçüm (2026-11-14) `demo` tenant'ında tam böyle bir
       * satır buldu — silinseydi o işletmenin ajan kaydı kırılırdı.
       */
      it('kilitli DEĞİL → 409 ve satır DOKUNULMAZ', async () => {
        const id = await insertAgent({ lastSeenAt: null, revokedAt: null });
        const res = await del(id, ctx.adminToken!);
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('PRINTER_NOT_REMOVABLE');
        expect(await rowExists(id)).toBe(true);
      });

      it('kilitli ama BİR KEZ görülmüş → 409 ve satır DOKUNULMAZ', async () => {
        const id = await insertAgent({
          lastSeenAt: new Date(),
          revokedAt: new Date(),
          revokeReason: 'decommissioned',
        });
        const res = await del(id, ctx.adminToken!);
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('PRINTER_NOT_REMOVABLE');
        expect(await rowExists(id)).toBe(true);
      });

      it('kilitli + görülmemiş AMA hedefli iş var → 409 (geçmiş okunamaz olmasın)', async () => {
        const id = await insertAgent({
          lastSeenAt: null,
          revokedAt: new Date(),
          revokeReason: 'decommissioned',
        });
        await insertPrintJob({ targetAgentId: id, status: 'success' });
        const res = await del(id, ctx.adminToken!);
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('PRINTER_NOT_REMOVABLE');
        expect(await rowExists(id)).toBe(true);
      });

      /**
       * 🔴 Yarış: silme isteği, henüz commit edilmemiş bir hedefli iş
       * eklemesiyle çakışıyor (`orders.ts` doğrulama ile eklemeyi ayrı
       * transaction'larda yapar). Kilit olmasaydı sayım işi görmez, silme
       * eklemenin commit'ini bekler ve sonra `ON DELETE SET NULL` işin hedefini
       * SESSİZCE silerdi → fiş başka yazıcıdan basılırdı. Beklenen: silme
       * bekler, iş commit olunca onu görür → 409, iş hedefini korur.
       */
      it('commit edilmemiş hedefli iş eklemesiyle yarış → 409, işin hedefi KORUNUR', async () => {
        const id = await insertAgent({
          lastSeenAt: null,
          revokedAt: new Date(),
          revokeReason: 'decommissioned',
        });
        const jobId = randomUUID();

        let pending!: Promise<request.Response>;
        await ctx.db!.transaction().execute(async (trx) => {
          await trx
            .insertInto('print_jobs')
            .values({
              id: jobId,
              tenant_id: TENANT_ID,
              status: 'queued',
              payload: { kind: 'bill' },
              target_agent_id: id,
            })
            .execute();
          // `.then` isteği başlatır; ekleme transaction'ı hâlâ açık.
          pending = del(id, ctx.adminToken!).then((r) => r);
          await new Promise((resolve) => setTimeout(resolve, 400));
        });

        const res = await pending;
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('PRINTER_NOT_REMOVABLE');
        expect(await rowExists(id)).toBe(true);
        const job = await ctx.db!
          .selectFrom('print_jobs')
          .select('target_agent_id')
          .where('id', '=', jobId)
          .executeTakeFirstOrThrow();
        expect(job.target_agent_id, 'iş hedefsizleşti').toBe(id);
      });

      it('kasiyer → 403 ve satır DOKUNULMAZ', async () => {
        const id = await insertAgent({
          lastSeenAt: null,
          revokedAt: new Date(),
          revokeReason: 'decommissioned',
        });
        const res = await del(id, ctx.cashierToken!);
        expect(res.status).toBe(403);
        expect(await rowExists(id)).toBe(true);
      });

      it('bilinmeyen id → 404', async () => {
        const res = await del(randomUUID(), ctx.adminToken!);
        expect(res.status).toBe(404);
        expect(res.body.error.code).toBe('PRINTER_NOT_FOUND');
      });
    });

    // ─── PATCH /printers/:id — display_name (Dilim A) ────────────────────────

    it('PATCH admin → 200, display_name güncellenir + audit', async () => {
      const id = await insertAgent({ lastSeenAt: new Date() });
      const res = await request(ctx.app!)
        .patch(`/printers/${id}`)
        .set('Authorization', `Bearer ${ctx.adminToken!}`)
        .send({ displayName: 'Fırın' });
      expect(res.status).toBe(200);
      expect(res.body.data.printer.displayName).toBe('Fırın');

      const row = await ctx.db!
        .selectFrom('agents')
        .select('display_name')
        .where('id', '=', id)
        .executeTakeFirst();
      expect(row!.display_name).toBe('Fırın');

      const audit = await ctx.db!
        .selectFrom('audit_logs')
        .select(['event_type', 'payload'])
        .where('tenant_id', '=', TENANT_ID)
        .where('event_type', '=', 'printer.updated')
        .where('entity_id', '=', id)
        .executeTakeFirst();
      expect(audit).toBeDefined();
      const payload = audit!.payload as Record<string, unknown>;
      expect(payload['display_name_after']).toBe('Fırın');
      expect(payload['changed_fields']).toEqual(['display_name']);
    });

    it('PATCH bilinmeyen id → 404 PRINTER_NOT_FOUND', async () => {
      const res = await request(ctx.app!)
        .patch(`/printers/${randomUUID()}`)
        .set('Authorization', `Bearer ${ctx.adminToken!}`)
        .send({ displayName: 'X' });
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('PRINTER_NOT_FOUND');
    });

    it('PATCH boş displayName → 400 VALIDATION_ERROR', async () => {
      const id = await insertAgent({ lastSeenAt: new Date() });
      const res = await request(ctx.app!)
        .patch(`/printers/${id}`)
        .set('Authorization', `Bearer ${ctx.adminToken!}`)
        .send({ displayName: '' });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    });

    it('PATCH cashier → 403 AUTH_FORBIDDEN', async () => {
      const id = await insertAgent({ lastSeenAt: new Date() });
      const res = await request(ctx.app!)
        .patch(`/printers/${id}`)
        .set('Authorization', `Bearer ${ctx.cashierToken!}`)
        .send({ displayName: 'X' });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('AUTH_FORBIDDEN');
    });

    // ─── POST /printers/:id/revoke — ajan kilitleme (ADR-004 Amd14 K1) ───────
    //
    // Bu uç S142'ye kadar YOKTU: `revoked_at` her yerde okunuyordu ama SET
    // eden kod yoktu, yani bir yazıcıyı kilitlemenin yolu elle SQL'di.

    it('revoke admin → 200, revoked_at + revoke_reason yazılır + audit', async () => {
      const id = await insertAgent({
        lastSeenAt: new Date(),
        displayName: 'KASA',
      });
      const res = await request(ctx.app!)
        .post(`/printers/${id}/revoke`)
        .set('Authorization', `Bearer ${ctx.adminToken!}`)
        .send({ reason: 'stolen_or_lost' });
      expect(res.status).toBe(200);
      expect(res.body.data.printer.revokedAt).toBeTruthy();

      // ⚠️ Asıl iddia: 200 tek başına kilitlemeyi kanıtlamaz — satıra bak.
      const row = await ctx.db!
        .selectFrom('agents')
        .select(['revoked_at', 'revoke_reason'])
        .where('id', '=', id)
        .executeTakeFirst();
      expect(row!.revoked_at).not.toBeNull();
      expect(row!.revoke_reason).toBe('stolen_or_lost');

      const audit = await ctx.db!
        .selectFrom('audit_logs')
        .select(['event_type', 'payload'])
        .where('tenant_id', '=', TENANT_ID)
        .where('event_type', '=', 'printer.revoked')
        .where('entity_id', '=', id)
        .executeTakeFirst();
      expect(audit).toBeDefined();
      const payload = audit!.payload as Record<string, unknown>;
      expect(payload['revoke_reason']).toBe('stolen_or_lost');
      expect(payload['display_name']).toBe('KASA');
    });

    it('revoke ZATEN iptal edilmişi → 409 PRINTER_ALREADY_REVOKED', async () => {
      // İdempotent DEĞİL (Amd14 K1): sessiz 200 yöneticiye "ben kapattım"
      // yanılgısı verirdi.
      const id = await insertAgent({ revokedAt: new Date() });
      const res = await request(ctx.app!)
        .post(`/printers/${id}/revoke`)
        .set('Authorization', `Bearer ${ctx.adminToken!}`)
        .send({ reason: 'other' });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('PRINTER_ALREADY_REVOKED');
    });

    it('revoke bilinmeyen id → 404 PRINTER_NOT_FOUND', async () => {
      const res = await request(ctx.app!)
        .post(`/printers/${randomUUID()}/revoke`)
        .set('Authorization', `Bearer ${ctx.adminToken!}`)
        .send({ reason: 'other' });
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('PRINTER_NOT_FOUND');
    });

    it('revoke boş reason → 400 VALIDATION_ERROR', async () => {
      const id = await insertAgent({ lastSeenAt: new Date() });
      const res = await request(ctx.app!)
        .post(`/printers/${id}/revoke`)
        .set('Authorization', `Bearer ${ctx.adminToken!}`)
        .send({ reason: '' });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    });

    it('revoke kasiyer → 403 ve satır DOKUNULMAZ', async () => {
      const id = await insertAgent({ lastSeenAt: new Date() });
      const res = await request(ctx.app!)
        .post(`/printers/${id}/revoke`)
        .set('Authorization', `Bearer ${ctx.cashierToken!}`)
        .send({ reason: 'other' });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('AUTH_FORBIDDEN');

      const row = await ctx.db!
        .selectFrom('agents')
        .select('revoked_at')
        .where('id', '=', id)
        .executeTakeFirst();
      expect(row!.revoked_at).toBeNull();
    });

    it('⚠️ NEGATİF KONTROL: bir ajanı iptal etmek KARDEŞ ajanı etkilemez', async () => {
      // ADR-004 Amd14 riskler: fail-closed tuzağı. Yanlış bir değişiklik tüm
      // agent auth'u kapatıp baskıyı SESSİZCE durdurabilir. Prod'da 3 aktif
      // yazıcı var; bu test "yalnız hedef kilitlenir" iddiasını çiviler.
      const target = await insertAgent({ lastSeenAt: new Date() });
      const sibling = await insertAgent({ lastSeenAt: new Date() });

      await request(ctx.app!)
        .post(`/printers/${target}/revoke`)
        .set('Authorization', `Bearer ${ctx.adminToken!}`)
        .send({ reason: 'other' })
        .expect(200);

      const rows = await ctx.db!
        .selectFrom('agents')
        .select(['id', 'revoked_at'])
        .where('id', 'in', [target, sibling])
        .execute();
      const byId = new Map(rows.map((r) => [r.id, r.revoked_at]));
      expect(byId.get(target)).not.toBeNull();
      expect(byId.get(sibling)).toBeNull();
    });

    it('revoke serbest metin gerekçe → 400 (KVKK: sabit liste)', async () => {
      // S142 güvenlik kapısı 🟡: `revoke_reason` serbest metin olsaydı
      // yöneticinin yazdığı PII hem `agents` satırına hem `audit_logs`a
      // (uzun retention) aynen girerdi ve İKİ koruma katmanı da bunu
      // yakalamazdı (ikisi de ANAHTAR-adı bazlı, değeri denetlemiyor).
      // Enum PII'yi şema seviyesinde imkânsız kılar.
      const id = await insertAgent({ lastSeenAt: new Date() });
      const res = await request(ctx.app!)
        .post(`/printers/${id}/revoke`)
        .set('Authorization', `Bearer ${ctx.adminToken!}`)
        .send({ reason: "Ahmet'in PC'si calindi, 0532..." });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    });

    it('revoke yanıtı YETİM hedefli iş sayısını bildirir', async () => {
      // S142 güvenlik kapısı 🟡: hedefli (`target_agent_id`) ve terminal
      // OLMAYAN iş, iptalden sonra hiçbir ajana gitmez (reclaim dahil) →
      // sonsuza dek `queued`, purge de silmez → adisyon SESSİZCE basılmaz.
      // Otomatik `target_agent_id = NULL` YAPILMIYOR (claim yükleminin kendi
      // kararı: "yanlış yazıcıyla basılan fiş geç basılandan kötüdür"),
      // bunun yerine sayı GÖRÜNÜR kılınıyor.
      const id = await insertAgent({ lastSeenAt: new Date() });
      await insertPrintJob({ targetAgentId: id, status: 'queued' });
      await insertPrintJob({ targetAgentId: id, status: 'retry' });
      await insertPrintJob({ targetAgentId: id, status: 'success' }); // terminal → sayılmaz

      const res = await request(ctx.app!)
        .post(`/printers/${id}/revoke`)
        .set('Authorization', `Bearer ${ctx.adminToken!}`)
        .send({ reason: 'decommissioned' });
      expect(res.status).toBe(200);
      expect(res.body.data.printer.orphanedJobs).toBe(2);
    });

    // ─── pinnedPendingJobs — onay ÖNCESİ doğru yetim sayısı (Amd14 chip) ─────

    it('pinnedPendingJobs yalnız PİNLİ + terminal-olmayan işleri sayar', async () => {
      // hci-reviewer "onaydan önce kuyruk sayısını göster" dedi; `queueDepths`
      // o sayı DEĞİLDİ. Bu test iki sayının FARKLI olduğu senaryoyu kurar —
      // aksi halde alanı `queueDepths`'ten türeten bir "iyileştirme" sessizce
      // yeşil kalırdı.
      const id = await insertAgent({
        declaredKinds: ['bill'],
        lastSeenAt: new Date(),
      });

      // Sayılacaklar: pinli + terminal olmayan.
      await insertPrintJob({ targetAgentId: id, status: 'queued' });
      await insertPrintJob({ targetAgentId: id, status: 'printing' });
      await insertPrintJob({ targetAgentId: id, status: 'retry' });
      // Sayılmayacaklar: pinli ama TERMİNAL (purge siler → yetim kalmaz).
      await insertPrintJob({ targetAgentId: id, status: 'success' });
      await insertPrintJob({ targetAgentId: id, status: 'failed' });
      await insertPrintJob({ targetAgentId: id, status: 'cancelled' });
      // Sayılmayacak: HEDEFSİZ iş. Kilitleme ona dokunmaz, ama `queueDepths`
      // onu sayar — tuzağın ta kendisi.
      await insertJob('bill', 'queued');

      const res = await getPrinters(ctx.adminToken!);
      expect(res.status).toBe(200);
      const printer = res.body.data.printers.find(
        (p: { id: string }) => p.id === id,
      );

      // ① Pozitif: tam sayı. queued + printing + retry = 3.
      expect(printer.pinnedPendingJobs).toBe(3);

      // ② Tuzak kapısı: `queueDepths` BAŞKA bir sayı veriyor. Eşit çıkarlarsa
      //    senaryo ayırt edici değildir ve test değersizdir.
      const billDepth = printer.queueDepths.find(
        (d: { kind: string }) => d.kind === 'bill',
      );
      // queued bucket'ı: hedefsiz 1 + pinli (queued+retry) 2 = 3; failed: 1.
      // `printing` hiç görünmez. Yani toplam ≠ pinnedPendingJobs.
      expect(billDepth.queued + billDepth.failed).not.toBe(
        printer.pinnedPendingJobs,
      );
    });

    it('pinnedPendingJobs, revoke’un orphanedJobs sayısıyla BİREBİR aynı', async () => {
      // Onay ekranında gösterilen sayı, işlem sonrası dönen sayıyla tutmazsa
      // müdürün güveni kırılır. İki sorgu ayrı yerlerde yaşıyor → bu test
      // onları birbirine kilitler.
      const id = await insertAgent({
        declaredKinds: ['bill'],
        lastSeenAt: new Date(),
      });
      await insertPrintJob({ targetAgentId: id, status: 'queued' });
      await insertPrintJob({ targetAgentId: id, status: 'printing' });
      await insertPrintJob({ targetAgentId: id, status: 'failed' }); // terminal
      await insertJob('bill', 'queued'); // hedefsiz

      const before = await getPrinters(ctx.adminToken!);
      const shown = before.body.data.printers.find(
        (p: { id: string }) => p.id === id,
      ).pinnedPendingJobs;

      const revoked = await request(ctx.app!)
        .post(`/printers/${id}/revoke`)
        .set('Authorization', `Bearer ${ctx.adminToken!}`)
        .send({ reason: 'decommissioned' });
      expect(revoked.status).toBe(200);

      expect(shown).toBe(2);
      expect(shown).toBe(revoked.body.data.printer.orphanedJobs);
    });

    // ─── revokeReason — kilit gerekçesi kartta (ADR-004 Amd14 ertelenmiş iş) ──

    it('kilitli yazıcının DTO’su gerekçeyi taşır', async () => {
      const id = await insertAgent({
        revokedAt: new Date(),
        revokeReason: 'stolen_or_lost',
      });
      const res = await getPrinters(ctx.adminToken!);
      const printer = res.body.data.printers.find(
        (p: { id: string }) => p.id === id,
      );
      expect(printer.revokeReason).toBe('stolen_or_lost');
    });

    it('kilitsiz yazıcıda revokeReason null', async () => {
      const id = await insertAgent({ lastSeenAt: new Date() });
      const res = await getPrinters(ctx.adminToken!);
      const printer = res.body.data.printers.find(
        (p: { id: string }) => p.id === id,
      );
      // `undefined` DEĞİL null: alan her satırda var, UI `!= null` ile karar veriyor.
      expect(printer.revokeReason).toBeNull();
    });

    it('revoke → DTO gerekçeyi gösterir, unrevoke → null’a döner', async () => {
      const id = await insertAgent({ lastSeenAt: new Date() });

      await request(ctx.app!)
        .post(`/printers/${id}/revoke`)
        .set('Authorization', `Bearer ${ctx.adminToken!}`)
        .send({ reason: 'compromised' })
        .expect(200);

      const afterRevoke = (await getPrinters(ctx.adminToken!)).body.data.printers.find(
        (p: { id: string }) => p.id === id,
      );
      expect(afterRevoke.revokeReason).toBe('compromised');

      await request(ctx.app!)
        .post(`/printers/${id}/unrevoke`)
        .set('Authorization', `Bearer ${ctx.adminToken!}`)
        .expect(200);

      const afterUnrevoke = (await getPrinters(ctx.adminToken!)).body.data.printers.find(
        (p: { id: string }) => p.id === id,
      );
      expect(afterUnrevoke.revokeReason).toBeNull();
    });

    it('kolonda liste DIŞI metin varsa → other (ham metin SIZMAZ)', async () => {
      // Elle SQL ile kilitlenen satır gerçek: ADR-004 Amd14 K4 prod'da böyle
      // yapıldı. Serbest metin PII taşıyabilir → ham değer yayınlanmamalı,
      // ama "gerekçe yok" (null) demek de yanlış olurdu.
      const id = await insertAgent({
        revokedAt: new Date(),
        revokeReason: 'Ahmet’in PC’si çalındı, 0532…',
      });
      const res = await getPrinters(ctx.adminToken!);
      const printer = res.body.data.printers.find(
        (p: { id: string }) => p.id === id,
      );
      expect(printer.revokeReason).toBe('other');
      expect(JSON.stringify(res.body)).not.toContain('0532');
    });

    it('revoked_at NULL ama kolonda gerekçe kalmışsa → null', async () => {
      // Kilit AÇIK; gerekçe göstermek kartta "kilitli" izlenimi verirdi.
      const id = await insertAgent({
        revokedAt: null,
        revokeReason: 'decommissioned',
      });
      const res = await getPrinters(ctx.adminToken!);
      const printer = res.body.data.printers.find(
        (p: { id: string }) => p.id === id,
      );
      expect(printer.revokeReason).toBeNull();
    });

    it('pinli işi olmayan yazıcıda pinnedPendingJobs = 0', async () => {
      // Alan `undefined` değil, 0 olmalı — UI `> 0` ile karar veriyor.
      const id = await insertAgent({ lastSeenAt: new Date() });
      await insertJob('bill', 'queued'); // yalnız hedefsiz iş var

      const res = await getPrinters(ctx.adminToken!);
      const printer = res.body.data.printers.find(
        (p: { id: string }) => p.id === id,
      );
      expect(printer.pinnedPendingJobs).toBe(0);
    });

    it('bir yazıcının pinli işi DİĞERİNİN sayısına karışmaz', async () => {
      const a = await insertAgent({ lastSeenAt: new Date() });
      const b = await insertAgent({ lastSeenAt: new Date() });
      await insertPrintJob({ targetAgentId: a, status: 'queued' });
      await insertPrintJob({ targetAgentId: a, status: 'queued' });
      await insertPrintJob({ targetAgentId: b, status: 'queued' });

      const res = await getPrinters(ctx.adminToken!);
      const find = (id: string) =>
        res.body.data.printers.find((p: { id: string }) => p.id === id)
          .pinnedPendingJobs;
      expect(find(a)).toBe(2);
      expect(find(b)).toBe(1);
    });

    // ─── POST /printers/:id/unrevoke — iptali geri al (Amd14 K1) ─────────────

    it('unrevoke admin → 200, revoked_at temizlenir + audit', async () => {
      // İptal yıkıcı ve tek yönlüydü: yanlışlıkla iptal edilen tek kasa
      // yazıcısı ancak elle SQL ile kurtarılabiliyordu (S142 kapısı 🟡).
      const id = await insertAgent({
        revokedAt: new Date(),
        displayName: 'KASA',
      });
      const res = await request(ctx.app!)
        .post(`/printers/${id}/unrevoke`)
        .set('Authorization', `Bearer ${ctx.adminToken!}`);
      expect(res.status).toBe(200);

      const row = await ctx.db!
        .selectFrom('agents')
        .select(['revoked_at', 'revoke_reason'])
        .where('id', '=', id)
        .executeTakeFirst();
      expect(row!.revoked_at).toBeNull();
      expect(row!.revoke_reason).toBeNull();

      const audit = await ctx.db!
        .selectFrom('audit_logs')
        .select('event_type')
        .where('tenant_id', '=', TENANT_ID)
        .where('event_type', '=', 'printer.unrevoked')
        .where('entity_id', '=', id)
        .executeTakeFirst();
      expect(audit).toBeDefined();
    });

    it('unrevoke zaten AKTİF → 409 PRINTER_NOT_REVOKED', async () => {
      const id = await insertAgent({ lastSeenAt: new Date() });
      const res = await request(ctx.app!)
        .post(`/printers/${id}/unrevoke`)
        .set('Authorization', `Bearer ${ctx.adminToken!}`);
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('PRINTER_NOT_REVOKED');
    });

    it('unrevoke kasiyer → 403 ve satır DOKUNULMAZ', async () => {
      const id = await insertAgent({ revokedAt: new Date() });
      const res = await request(ctx.app!)
        .post(`/printers/${id}/unrevoke`)
        .set('Authorization', `Bearer ${ctx.cashierToken!}`);
      expect(res.status).toBe(403);

      const row = await ctx.db!
        .selectFrom('agents')
        .select('revoked_at')
        .where('id', '=', id)
        .executeTakeFirst();
      expect(row!.revoked_at).not.toBeNull();
    });

    // ─── PUT /printers/:id/categories — istasyon atama (Dilim B, K3) ──────────

    it('PUT admin → 200, iki kategori IZGARA istasyonuna atanır + audit', async () => {
      const printerId = await insertAgent({
        declaredKinds: ['grill'],
        lastSeenAt: new Date(),
      });
      const catA = await insertCategory({ kitchenPrint: true });
      const catB = await insertCategory({ kitchenPrint: true });

      const res = await request(ctx.app!)
        .put(`/printers/${printerId}/categories`)
        .set('Authorization', `Bearer ${ctx.adminToken!}`)
        .send({ stationKind: 'grill', categoryIds: [catA, catB] });
      expect(res.status).toBe(200);
      expect(res.body.data.assignment.addedCount).toBe(2);
      expect(res.body.data.assignment.removedCount).toBe(0);

      const rows = await ctx.db!
        .selectFrom('categories')
        .select(['id', 'print_station'])
        .where('id', 'in', [catA, catB])
        .execute();
      expect(rows.every((r) => r.print_station === 'grill')).toBe(true);

      const audit = await ctx.db!
        .selectFrom('audit_logs')
        .select(['payload'])
        .where('tenant_id', '=', TENANT_ID)
        .where('event_type', '=', 'printer.categories_assigned')
        .where('entity_id', '=', printerId)
        .executeTakeFirst();
      expect(audit).toBeDefined();
      const payload = audit!.payload as Record<string, unknown>;
      expect(payload['station_kind']).toBe('grill');
      expect(payload['added_count']).toBe(2);
      expect((payload['added_category_ids'] as string[]).sort()).toEqual(
        [catA, catB].sort(),
      );
    });

    it('PUT istasyon-kapsamlı diff: listeden çıkan kategori → NULL (taban)', async () => {
      const printerId = await insertAgent({
        declaredKinds: ['grill'],
        lastSeenAt: new Date(),
      });
      const catA = await insertCategory({ kitchenPrint: true, printStation: 'grill' });
      const catB = await insertCategory({ kitchenPrint: true, printStation: 'grill' });

      // Yalnız catA gönder → catB istasyondan düşer (NULL).
      const res = await request(ctx.app!)
        .put(`/printers/${printerId}/categories`)
        .set('Authorization', `Bearer ${ctx.adminToken!}`)
        .send({ stationKind: 'grill', categoryIds: [catA] });
      expect(res.status).toBe(200);
      expect(res.body.data.assignment.removedCount).toBe(1);

      const rowB = await ctx.db!
        .selectFrom('categories')
        .select('print_station')
        .where('id', '=', catB)
        .executeTakeFirst();
      expect(rowB!.print_station).toBeNull();
    });

    it('PUT boş liste → istasyon temizlenir (tümü NULL)', async () => {
      const printerId = await insertAgent({ lastSeenAt: new Date() });
      const catA = await insertCategory({ kitchenPrint: true, printStation: 'grill' });

      const res = await request(ctx.app!)
        .put(`/printers/${printerId}/categories`)
        .set('Authorization', `Bearer ${ctx.adminToken!}`)
        .send({ stationKind: 'grill', categoryIds: [] });
      expect(res.status).toBe(200);
      expect(res.body.data.assignment.removedCount).toBe(1);

      const rowA = await ctx.db!
        .selectFrom('categories')
        .select('print_station')
        .where('id', '=', catA)
        .executeTakeFirst();
      expect(rowA!.print_station).toBeNull();
    });

    it('PUT geçersiz stationKind (bill) → 400 VALIDATION_ERROR', async () => {
      const printerId = await insertAgent({ lastSeenAt: new Date() });
      const catA = await insertCategory({ kitchenPrint: true });
      const res = await request(ctx.app!)
        .put(`/printers/${printerId}/categories`)
        .set('Authorization', `Bearer ${ctx.adminToken!}`)
        .send({ stationKind: 'bill', categoryIds: [catA] });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    });

    it('PUT kitchen_print=false kategori → 409 PRINTER_CATEGORY_NOT_KITCHEN', async () => {
      const printerId = await insertAgent({ lastSeenAt: new Date() });
      const catNoKitchen = await insertCategory({ kitchenPrint: false });
      const res = await request(ctx.app!)
        .put(`/printers/${printerId}/categories`)
        .set('Authorization', `Bearer ${ctx.adminToken!}`)
        .send({ stationKind: 'grill', categoryIds: [catNoKitchen] });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('PRINTER_CATEGORY_NOT_KITCHEN');
    });

    it('PUT istasyon yazıcının bildirdiği türlerde değilse → 409 PRINTER_STATION_MISMATCH', async () => {
      // Güvenlik denetimi O-1: uç, kasa yazıcısının id'siyle stationKind
      // 'grill' kabul ediyordu → audit'e entity_id=<kasa yazıcısı> +
      // station_kind=grill yazılıyor, denetim izi yanıltıcı oluyordu.
      const billPrinter = await insertAgent({
        declaredKinds: ['bill'],
        lastSeenAt: new Date(),
      });
      const cat = await insertCategory({ kitchenPrint: true });
      const res = await request(ctx.app!)
        .put(`/printers/${billPrinter}/categories`)
        .set('Authorization', `Bearer ${ctx.adminToken!}`)
        .send({ stationKind: 'grill', categoryIds: [cat] });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('PRINTER_STATION_MISMATCH');
    });

    it('PUT declared_kinds NULL (bekleyen/filtresiz yazıcı) → atama SERBEST', async () => {
      // K2: declared_kinds gözlemdir, otorite değil → NULL iken kapı açık
      // kalmalı (henüz register olmamış yazıcıya önden atama yapılabilir).
      const pending = await insertAgent({ declaredKinds: null });
      const cat = await insertCategory({ kitchenPrint: true });
      const res = await request(ctx.app!)
        .put(`/printers/${pending}/categories`)
        .set('Authorization', `Bearer ${ctx.adminToken!}`)
        .send({ stationKind: 'grill', categoryIds: [cat] });
      expect(res.status).toBe(200);
    });

    it('PUT REMOVE dalı kitchen_print=false kategoriyi sıfırlamaz', async () => {
      // Güvenlik denetimi O-3: ADD dalında kitchen_print filtresi vardı,
      // REMOVE dalında yoktu → mutfağa gitmeyen ama bayat print_station
      // taşıyan kategori sessizce sıfırlanıp audit'e değişiklik olarak
      // yazılıyordu. Panelde seçilemeyen bir satır, "listede yok" diye
      // silinmemeli.
      const printerId = await insertAgent({
        declaredKinds: ['grill'],
        lastSeenAt: new Date(),
      });
      const stale = await insertCategory({
        kitchenPrint: false,
        printStation: 'grill',
      });
      const keep = await insertCategory({ kitchenPrint: true });

      const res = await request(ctx.app!)
        .put(`/printers/${printerId}/categories`)
        .set('Authorization', `Bearer ${ctx.adminToken!}`)
        .send({ stationKind: 'grill', categoryIds: [keep] });
      expect(res.status).toBe(200);

      const row = await ctx.db!
        .selectFrom('categories')
        .select('print_station')
        .where('id', '=', stale)
        .executeTakeFirst();
      expect(row?.print_station).toBe('grill');
    });

    it('PUT bilinmeyen kategori → 404 MENU_CATEGORY_NOT_FOUND', async () => {
      const printerId = await insertAgent({ lastSeenAt: new Date() });
      const res = await request(ctx.app!)
        .put(`/printers/${printerId}/categories`)
        .set('Authorization', `Bearer ${ctx.adminToken!}`)
        .send({ stationKind: 'grill', categoryIds: [randomUUID()] });
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('MENU_CATEGORY_NOT_FOUND');
    });

    it('PUT bilinmeyen yazıcı → 404 PRINTER_NOT_FOUND', async () => {
      const catA = await insertCategory({ kitchenPrint: true });
      const res = await request(ctx.app!)
        .put(`/printers/${randomUUID()}/categories`)
        .set('Authorization', `Bearer ${ctx.adminToken!}`)
        .send({ stationKind: 'grill', categoryIds: [catA] });
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('PRINTER_NOT_FOUND');
    });

    it('PUT cashier → 403 AUTH_FORBIDDEN', async () => {
      const printerId = await insertAgent({ lastSeenAt: new Date() });
      const res = await request(ctx.app!)
        .put(`/printers/${printerId}/categories`)
        .set('Authorization', `Bearer ${ctx.cashierToken!}`)
        .send({ stationKind: 'grill', categoryIds: [] });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('AUTH_FORBIDDEN');
    });
  },
);
