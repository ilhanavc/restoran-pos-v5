import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { sql, type Kysely } from 'kysely';
import type { Pool } from 'pg';
import type { Express } from 'express';
import type { Server as IoServer } from 'socket.io';
import { createPool, createKysely, type DB } from '@restoran-pos/db';
import { PrintAlertListResponseSchema } from '@restoran-pos/shared-types';
import { buildApp } from '../app';
import { signAccessToken } from '../auth/jwt';
import { subscriptionCache } from '../subscriptions/cache';
import { purgePrintJobs } from '../cron/ttl-cleanup.js';
import { createAppTenantPool } from './helpers/appTenantPool';
import { createCronPurgerPool } from './helpers/cronPurgerPool';

/**
 * ADR-004 Amendment 15 PR-2 — `/print-alerts` (lost kitchen ticket alerts) +
 * the `print_alerts.changed` emit in the agent result handler.
 *
 * The app runs as `app_tenant` (NOBYPASSRLS) so every `withTenant` wrap is
 * really exercised; fixtures/asserts use the superuser pool. Purge runs as
 * `cron_purger`, as in prod.
 */

const DB_URL = process.env['DATABASE_URL'];
const ACCESS_SECRET = 'test-secret-min-32-chars-please-be-long-enough';
const AGENT_SECRET = 'test-agent-secret-min-32-chars-please-long';

const TENANT_A = randomUUID();
const TENANT_B = randomUUID();
const ADMIN_A = randomUUID();
const CASHIER_A = randomUUID();
const WAITER_A = randomUUID();
const KITCHEN_A = randomUUID();
const ADMIN_B = randomUUID();
const AGENT_A = randomUUID();
const ORDER_A = randomUUID();

const BYTES = Buffer.from('ESC/POS kitchen ticket bytes').toString('base64');

interface MockIo {
  io: IoServer;
  emitSpy: ReturnType<typeof vi.fn>;
  toMock: ReturnType<typeof vi.fn>;
}

function createMockIo(): MockIo {
  const emitSpy = vi.fn();
  const toMock = vi.fn().mockReturnValue({ emit: emitSpy });
  const ofMock = vi.fn().mockReturnValue({ to: toMock });
  return { io: { of: ofMock } as unknown as IoServer, emitSpy, toMock };
}

interface Ctx {
  pool: Pool;
  db: Kysely<DB>;
  appPool: Pool;
  appDb: Kysely<DB>;
  cronPool: Pool;
  cronDb: Kysely<DB>;
  app: Express;
  mockIo: MockIo;
  agentToken: string;
}

const ctx: Partial<Ctx> = {};

function token(userId: string, tenantId: string, role: string): string {
  return `Bearer ${signAccessToken({ sub: userId, tenant_id: tenantId, role }, ACCESS_SECRET)}`;
}

const adminA = (): string => token(ADMIN_A, TENANT_A, 'admin');
const cashierA = (): string => token(CASHIER_A, TENANT_A, 'cashier');

interface JobSeed {
  tenantId?: string;
  status?: 'queued' | 'printing' | 'success' | 'cancelled' | 'retry';
  kind?: string;
  attempts?: number;
  updatedAt?: Date;
  meta?: Record<string, string | number>;
  targetAgentId?: string | null;
  reprintJobId?: string | null;
}

async function insertJob(seed: JobSeed = {}): Promise<string> {
  const id = randomUUID();
  await ctx
    .db!.insertInto('print_jobs')
    .values({
      id,
      tenant_id: seed.tenantId ?? TENANT_A,
      status: seed.status ?? 'cancelled',
      attempts: seed.attempts ?? 3,
      payload: {
        kind: seed.kind ?? 'kitchen',
        bytesBase64: BYTES,
        meta: seed.meta ?? { orderId: ORDER_A, orderNo: 17, itemCount: 2 },
      },
      last_error: 'TCP timeout',
      target_agent_id: seed.targetAgentId ?? null,
      reprint_job_id: seed.reprintJobId ?? null,
      ...(seed.updatedAt !== undefined
        ? { updated_at: seed.updatedAt, created_at: seed.updatedAt }
        : {}),
    })
    .execute();
  return id;
}

async function listAlerts(auth: string): Promise<request.Response> {
  return request(ctx.app!).get('/print-alerts').set('Authorization', auth);
}

function alertIds(res: request.Response): string[] {
  const body = PrintAlertListResponseSchema.parse(res.body);
  return body.data.alerts.map((a) => a.jobId);
}

function alertEmitRooms(): string[] {
  const rooms: string[] = [];
  ctx.mockIo!.emitSpy.mock.calls.forEach((call, i) => {
    if (call[0] === 'print_alerts.changed') {
      rooms.push(String(ctx.mockIo!.toMock.mock.calls[i]?.[0]));
    }
  });
  return rooms.sort();
}

async function insertUser(id: string, tenantId: string, role: string): Promise<void> {
  const tag = id.slice(0, 8);
  await sql`
    INSERT INTO users (id, tenant_id, role, username, password_hash, email)
    VALUES (${id}::uuid, ${tenantId}::uuid, ${role}, ${`pa-${role}-${tag}`}, 'x',
            ${`pa-${role}-${tag}@local.test`})
  `.execute(ctx.db!);
}

describe.skipIf(DB_URL === undefined || DB_URL.length === 0)(
  'print alerts (ADR-004 Amd15 PR-2)',
  () => {
    beforeAll(async () => {
      ctx.pool = createPool({ connectionString: DB_URL ?? '' });
      ctx.db = createKysely(ctx.pool);
      ctx.appPool = createAppTenantPool(DB_URL ?? '');
      ctx.appDb = createKysely(ctx.appPool);
      ctx.cronPool = createCronPurgerPool(DB_URL ?? '');
      ctx.cronDb = createKysely(ctx.cronPool);
      ctx.mockIo = createMockIo();
      ctx.app = buildApp({
        pool: ctx.appPool,
        db: ctx.appDb,
        accessSecret: ACCESS_SECRET,
        agentSecret: AGENT_SECRET,
        tenantId: TENANT_A,
        webOrigin: 'http://localhost:5173',
        io: ctx.mockIo.io,
      });

      for (const [id, slug] of [
        [TENANT_A, 'a'],
        [TENANT_B, 'b'],
      ] as const) {
        await ctx.db
          .insertInto('tenants')
          .values({
            id,
            name: `Print Alert ${slug}`,
            slug: `print-alert-${slug}-${id.slice(0, 8)}`,
          })
          .execute();
      }
      await insertUser(ADMIN_A, TENANT_A, 'admin');
      await insertUser(CASHIER_A, TENANT_A, 'cashier');
      await insertUser(WAITER_A, TENANT_A, 'waiter');
      await insertUser(KITCHEN_A, TENANT_A, 'kitchen');
      await insertUser(ADMIN_B, TENANT_B, 'admin');

      await ctx.db
        .insertInto('agents')
        .values({
          id: AGENT_A,
          tenant_id: TENANT_A,
          device_fingerprint: `fp-print-alert-${AGENT_A.slice(0, 8)}`,
          api_key_hash: 'x',
        })
        .execute();
      ctx.agentToken = jwt.sign({ type: 'agent', tid: TENANT_A }, AGENT_SECRET, {
        algorithm: 'HS256',
        expiresIn: '1h',
        subject: AGENT_A,
        jwtid: randomUUID(),
      });

      await ctx.db
        .insertInto('tenant_settings')
        .values({ tenant_id: TENANT_A })
        .onConflict((oc) => oc.doNothing())
        .execute();
      await ctx.db
        .insertInto('orders')
        .values({
          id: ORDER_A,
          tenant_id: TENANT_A,
          order_type: 'dine_in',
          status: 'open',
          order_no: 17,
          total_cents: 0,
          store_date: new Date(),
          table_code_snapshot: 'M5',
          area_name_snapshot: 'Bahçe',
        })
        .execute();
    });

    beforeEach(async () => {
      // Referencing rows first is unnecessary (FK is ON DELETE SET NULL).
      await ctx
        .db!.deleteFrom('print_jobs')
        .where('tenant_id', 'in', [TENANT_A, TENANT_B])
        .execute();
      ctx.mockIo!.emitSpy.mockClear();
      ctx.mockIo!.toMock.mockClear();
    });

    afterAll(async () => {
      if (ctx.db === undefined) return;
      const tenants = [TENANT_A, TENANT_B];
      await ctx.db.deleteFrom('print_jobs').where('tenant_id', 'in', tenants).execute();
      await ctx.db.deleteFrom('orders').where('tenant_id', 'in', tenants).execute();
      await ctx.db.deleteFrom('agents').where('tenant_id', 'in', tenants).execute();
      await ctx.db.deleteFrom('users').where('tenant_id', 'in', tenants).execute();
      await ctx.db.deleteFrom('tenant_settings').where('tenant_id', 'in', tenants).execute();
      await ctx.db.deleteFrom('tenants').where('id', 'in', tenants).execute();
      await ctx.db.destroy();
      await ctx.appDb?.destroy();
      await ctx.cronDb?.destroy();
    });

    describe('when the agent reports the 3rd failure of a kitchen job', () => {
      it('cancels it, lists it as an alert and emits print_alerts.changed to admin + cashier', async () => {
        const jobId = await insertJob({ status: 'printing', attempts: 2 });

        const result = await request(ctx.app!)
          .post(`/print/v1/jobs/${jobId}/result`)
          .set('Authorization', `Bearer ${ctx.agentToken!}`)
          .send({ status: 'failed', errorText: 'TCP timeout' });
        expect(result.status).toBe(200);
        expect(result.body.job.status).toBe('cancelled');

        expect(alertEmitRooms()).toEqual([
          `tenant:${TENANT_A}:role:admin`,
          `tenant:${TENANT_A}:role:cashier`,
        ]);

        const res = await listAlerts(cashierA());
        expect(res.status).toBe(200);
        const body = PrintAlertListResponseSchema.parse(res.body);
        expect(body.data.alerts).toEqual([
          {
            jobId,
            kind: 'kitchen',
            variant: 'order',
            orderId: ORDER_A,
            orderNo: 17,
            orderType: 'dine_in',
            tableLabel: 'M5',
            areaLabel: 'Bahçe',
            failedAt: expect.any(String) as string,
            lastError: 'TCP timeout',
            reprintOf: null,
            reprintable: true,
          },
        ]);
        // K4 — no ticket bytes on the wire.
        expect(JSON.stringify(res.body)).not.toContain(BYTES);
      });

      it('does not emit for a retry (1st failure) or for a bill job', async () => {
        const retryJob = await insertJob({ status: 'printing', attempts: 0 });
        const billJob = await insertJob({
          status: 'printing',
          attempts: 2,
          kind: 'bill',
        });
        for (const id of [retryJob, billJob]) {
          const r = await request(ctx.app!)
            .post(`/print/v1/jobs/${id}/result`)
            .set('Authorization', `Bearer ${ctx.agentToken!}`)
            .send({ status: 'failed' });
          expect(r.status).toBe(200);
        }
        expect(alertEmitRooms()).toEqual([]);
      });
    });

    describe('GET /print-alerts', () => {
      it('lists grill and cancel tickets but not bill, >24h old, acknowledged or non-cancelled jobs', async () => {
        const grill = await insertJob({ kind: 'grill' });
        const cancelTicket = await insertJob({
          meta: { orderId: ORDER_A, orderNo: 17, variant: 'item-cancel' },
        });
        await insertJob({ kind: 'bill' });
        await insertJob({ updatedAt: new Date(Date.now() - 25 * 3600 * 1000) });
        await insertJob({ status: 'success' });
        await insertJob({ status: 'queued' });
        const acked = await insertJob();
        await ctx
          .db!.updateTable('print_jobs')
          .set({ acknowledged_at: new Date() })
          .where('id', '=', acked)
          .execute();

        const res = await listAlerts(adminA());
        expect(res.status).toBe(200);
        expect(alertIds(res).sort()).toEqual([grill, cancelTicket].sort());
        const body = PrintAlertListResponseSchema.parse(res.body);
        expect(body.data.alerts.find((a) => a.jobId === cancelTicket)?.variant).toBe('item-cancel');
      });

      it("never shows another tenant's alert", async () => {
        await insertJob({ tenantId: TENANT_B });
        const res = await listAlerts(adminA());
        expect(res.status).toBe(200);
        expect(alertIds(res)).toEqual([]);
      });

      it('returns newest first', async () => {
        const older = await insertJob({
          updatedAt: new Date(Date.now() - 3600 * 1000),
        });
        const newer = await insertJob({
          updatedAt: new Date(Date.now() - 60 * 1000),
        });
        expect(alertIds(await listAlerts(adminA()))).toEqual([newer, older]);
      });
    });

    describe('POST /print-alerts/acknowledge', () => {
      it('closes only the given ids, records the user, and is a no-op when repeated', async () => {
        const seen = await insertJob();
        const arrivedLater = await insertJob();

        const res = await request(ctx.app!)
          .post('/print-alerts/acknowledge')
          .set('Authorization', cashierA())
          .send({ jobIds: [seen] });
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ data: { acknowledgedJobIds: [seen] } });
        expect(alertEmitRooms()).toHaveLength(2);

        const row = await ctx
          .db!.selectFrom('print_jobs')
          .select(['acknowledged_at', 'acknowledged_by_user_id'])
          .where('id', '=', seen)
          .executeTakeFirstOrThrow();
        expect(row.acknowledged_at).not.toBeNull();
        expect(row.acknowledged_by_user_id).toBe(CASHIER_A);
        expect(alertIds(await listAlerts(cashierA()))).toEqual([arrivedLater]);

        ctx.mockIo!.emitSpy.mockClear();
        const again = await request(ctx.app!)
          .post('/print-alerts/acknowledge')
          .set('Authorization', cashierA())
          .send({ jobIds: [seen] });
        expect(again.status).toBe(200);
        expect(again.body).toEqual({ data: { acknowledgedJobIds: [] } });
        expect(alertEmitRooms()).toEqual([]);
      });

      it("returns 404 for another tenant's id and writes nothing", async () => {
        const own = await insertJob();
        const foreign = await insertJob({ tenantId: TENANT_B });
        const res = await request(ctx.app!)
          .post('/print-alerts/acknowledge')
          .set('Authorization', adminA())
          .send({ jobIds: [own, foreign] });
        expect(res.status).toBe(404);
        const rows = await ctx
          .db!.selectFrom('print_jobs')
          .select('acknowledged_at')
          .where('id', 'in', [own, foreign])
          .execute();
        expect(rows.every((r) => r.acknowledged_at === null)).toBe(true);
      });

      it('ignores a >24h-old job: nothing acknowledged, updated_at untouched, still not reprintable', async () => {
        const staleAt = new Date(Date.now() - 25 * 24 * 3600 * 1000);
        const stale = await insertJob({ updatedAt: staleAt });
        const res = await request(ctx.app!)
          .post('/print-alerts/acknowledge')
          .set('Authorization', adminA())
          .send({ jobIds: [stale] });
        expect(res.status).toBe(200);
        expect(res.body.data.acknowledgedJobIds).toEqual([]);
        const row = await ctx
          .db!.selectFrom('print_jobs')
          .select(['acknowledged_at', 'updated_at'])
          .where('id', '=', stale)
          .executeTakeFirstOrThrow();
        expect(row.acknowledged_at).toBeNull();
        expect(new Date(row.updated_at).getTime()).toBe(staleAt.getTime());

        // Even if something else bumped updated_at (the trigger), the reprint
        // window follows created_at and stays closed.
        await ctx
          .db!.updateTable('print_jobs')
          .set({ updated_at: new Date() })
          .where('id', '=', stale)
          .execute();
        const reprint = await request(ctx.app!)
          .post(`/print-alerts/${stale}/reprint`)
          .set('Authorization', adminA());
        expect(reprint.status).toBe(409);
        expect(reprint.body.error.code).toBe('PRINT_ALERT_NOT_REPRINTABLE');
      });

      it('rejects an empty or oversized batch with 400', async () => {
        for (const jobIds of [[], Array.from({ length: 51 }, () => randomUUID())]) {
          const res = await request(ctx.app!)
            .post('/print-alerts/acknowledge')
            .set('Authorization', adminA())
            .send({ jobIds });
          expect(res.status).toBe(400);
        }
      });
    });

    describe('POST /print-alerts/:jobId/reprint', () => {
      it('creates exactly one new job for two parallel requests and both get the same id', async () => {
        const oldJob = await insertJob({ targetAgentId: AGENT_A });

        const [r1, r2] = await Promise.all([
          request(ctx.app!).post(`/print-alerts/${oldJob}/reprint`).set('Authorization', adminA()),
          request(ctx.app!)
            .post(`/print-alerts/${oldJob}/reprint`)
            .set('Authorization', cashierA()),
        ]);
        expect(r1.status).toBe(200);
        expect(r2.status).toBe(200);
        expect(r1.body.data.reprintJobId).toBe(r2.body.data.reprintJobId);
        expect([r1.body.data.created, r2.body.data.created].sort()).toEqual([false, true]);

        const copies = await sql<{ id: string }>`
          SELECT id FROM print_jobs WHERE payload->'meta'->>'reprintOf' = ${oldJob}
        `.execute(ctx.db!);
        expect(copies.rows.map((r) => r.id)).toEqual([r1.body.data.reprintJobId]);
        expect(alertEmitRooms()).toHaveLength(2);
      });

      it('keeps kind, bytes, meta and target agent on the copy, and closes the old alert', async () => {
        const oldJob = await insertJob({
          kind: 'grill',
          targetAgentId: AGENT_A,
        });
        const res = await request(ctx.app!)
          .post(`/print-alerts/${oldJob}/reprint`)
          .set('Authorization', cashierA());
        expect(res.status).toBe(200);
        const newId = res.body.data.reprintJobId as string;

        const copy = await ctx
          .db!.selectFrom('print_jobs')
          .select(['status', 'attempts', 'payload', 'target_agent_id', 'last_error'])
          .where('id', '=', newId)
          .executeTakeFirstOrThrow();
        expect(copy.status).toBe('queued');
        expect(copy.attempts).toBe(0);
        expect(copy.last_error).toBeNull();
        expect(copy.target_agent_id).toBe(AGENT_A);
        expect(copy.payload).toEqual({
          kind: 'grill',
          bytesBase64: BYTES,
          meta: {
            orderId: ORDER_A,
            orderNo: 17,
            itemCount: 2,
            reprintOf: oldJob,
          },
        });

        const old = await ctx
          .db!.selectFrom('print_jobs')
          .select(['status', 'reprint_job_id', 'acknowledged_at', 'acknowledged_by_user_id'])
          .where('id', '=', oldJob)
          .executeTakeFirstOrThrow();
        expect(old.status).toBe('cancelled');
        expect(old.reprint_job_id).toBe(newId);
        expect(old.acknowledged_at).not.toBeNull();
        expect(old.acknowledged_by_user_id).toBe(CASHIER_A);
        expect(alertIds(await listAlerts(cashierA()))).toEqual([]);
      });

      it('raises a new alert marked reprintOf when the copy is lost too', async () => {
        const oldJob = await insertJob();
        const res = await request(ctx.app!)
          .post(`/print-alerts/${oldJob}/reprint`)
          .set('Authorization', adminA());
        const newId = res.body.data.reprintJobId as string;
        await ctx
          .db!.updateTable('print_jobs')
          .set({ status: 'printing', attempts: 2 })
          .where('id', '=', newId)
          .execute();
        await request(ctx.app!)
          .post(`/print/v1/jobs/${newId}/result`)
          .set('Authorization', `Bearer ${ctx.agentToken!}`)
          .send({ status: 'failed', errorText: 'TCP timeout' });

        const body = PrintAlertListResponseSchema.parse((await listAlerts(adminA())).body);
        expect(body.data.alerts.map((a) => [a.jobId, a.reprintOf])).toEqual([[newId, oldJob]]);
      });

      it('returns 409 PRINT_ALERT_NOT_REPRINTABLE for a non-cancelled, bill or >24h job', async () => {
        const queued = await insertJob({ status: 'queued' });
        const bill = await insertJob({ kind: 'bill' });
        const stale = await insertJob({
          updatedAt: new Date(Date.now() - 25 * 3600 * 1000),
        });
        for (const id of [queued, bill, stale]) {
          const res = await request(ctx.app!)
            .post(`/print-alerts/${id}/reprint`)
            .set('Authorization', adminA());
          expect(res.status).toBe(409);
          expect(res.body.error.code).toBe('PRINT_ALERT_NOT_REPRINTABLE');
        }
        const count = await ctx
          .db!.selectFrom('print_jobs')
          .select((eb) => eb.fn.countAll<string>().as('n'))
          .where('tenant_id', '=', TENANT_A)
          .executeTakeFirstOrThrow();
        expect(Number(count.n)).toBe(3);
      });

      it('refuses the ordinary ticket of a since-cancelled order but still reprints its cancel ticket', async () => {
        const orderTicket = await insertJob();
        const cancelTicket = await insertJob({
          meta: { orderId: ORDER_A, orderNo: 17, variant: 'order-cancel' },
        });
        await ctx.db!.updateTable('orders').set({ status: 'cancelled' }).where('id', '=', ORDER_A).execute();
        try {
          const list = await listAlerts(adminA());
          const byId = new Map<string, { reprintable: boolean }>(
            list.body.data.alerts.map((a: { jobId: string; reprintable: boolean }) => [a.jobId, a]),
          );
          expect(byId.get(orderTicket)?.reprintable).toBe(false);
          expect(byId.get(cancelTicket)?.reprintable).toBe(true);

          const refused = await request(ctx.app!)
            .post(`/print-alerts/${orderTicket}/reprint`)
            .set('Authorization', adminA());
          expect(refused.status).toBe(409);
          expect(refused.body.error.code).toBe('PRINT_ALERT_NOT_REPRINTABLE');

          const allowed = await request(ctx.app!)
            .post(`/print-alerts/${cancelTicket}/reprint`)
            .set('Authorization', adminA());
          expect(allowed.status).toBe(200);
          expect(allowed.body.data.created).toBe(true);
        } finally {
          await ctx.db!.updateTable('orders').set({ status: 'open' }).where('id', '=', ORDER_A).execute();
        }
      });

      it("returns 404 for another tenant's job or an unknown id and creates nothing", async () => {
        const foreign = await insertJob({ tenantId: TENANT_B });
        for (const id of [foreign, randomUUID(), 'not-a-uuid']) {
          const res = await request(ctx.app!)
            .post(`/print-alerts/${id}/reprint`)
            .set('Authorization', adminA());
          expect(res.status).toBe(404);
        }
        const row = await ctx
          .db!.selectFrom('print_jobs')
          .select('reprint_job_id')
          .where('id', '=', foreign)
          .executeTakeFirstOrThrow();
        expect(row.reprint_job_id).toBeNull();
      });
    });

    describe('roles', () => {
      it('waiter and kitchen get 403 on every endpoint', async () => {
        const jobId = await insertJob();
        for (const auth of [
          token(WAITER_A, TENANT_A, 'waiter'),
          token(KITCHEN_A, TENANT_A, 'kitchen'),
        ]) {
          expect((await listAlerts(auth)).status).toBe(403);
          const ack = await request(ctx.app!)
            .post('/print-alerts/acknowledge')
            .set('Authorization', auth)
            .send({ jobIds: [jobId] });
          expect(ack.status).toBe(403);
          const reprint = await request(ctx.app!)
            .post(`/print-alerts/${jobId}/reprint`)
            .set('Authorization', auth);
          expect(reprint.status).toBe(403);
        }
        const row = await ctx
          .db!.selectFrom('print_jobs')
          .select(['acknowledged_at', 'reprint_job_id'])
          .where('id', '=', jobId)
          .executeTakeFirstOrThrow();
        expect(row).toEqual({ acknowledged_at: null, reprint_job_id: null });
      });
    });

    describe('security follow-ups', () => {
      async function countJobs(): Promise<number> {
        const row = await ctx
          .db!.selectFrom('print_jobs')
          .select((eb) => eb.fn.countAll<string>().as('n'))
          .where('tenant_id', '=', TENANT_A)
          .executeTakeFirstOrThrow();
        return Number(row.n);
      }

      it('a subscription-locked tenant: both POSTs → 403 SUBSCRIPTION_LOCKED and write nothing, GET stays 200', async () => {
        const jobId = await insertJob();
        subscriptionCache.markLocked(TENANT_A);
        try {
          const ack = await request(ctx.app!)
            .post('/print-alerts/acknowledge')
            .set('Authorization', adminA())
            .send({ jobIds: [jobId] });
          expect(ack.status).toBe(403);
          expect(ack.body.error.code).toBe('SUBSCRIPTION_LOCKED');

          const reprint = await request(ctx.app!)
            .post(`/print-alerts/${jobId}/reprint`)
            .set('Authorization', cashierA());
          expect(reprint.status).toBe(403);
          expect(reprint.body.error.code).toBe('SUBSCRIPTION_LOCKED');

          const list = await listAlerts(adminA());
          expect(list.status).toBe(200);
          expect(alertIds(list)).toEqual([jobId]);
        } finally {
          subscriptionCache.reset();
        }

        const row = await ctx
          .db!.selectFrom('print_jobs')
          .select(['acknowledged_at', 'reprint_job_id'])
          .where('id', '=', jobId)
          .executeTakeFirstOrThrow();
        expect(row).toEqual({ acknowledged_at: null, reprint_job_id: null });
        expect(await countJobs()).toBe(1);
        expect(alertEmitRooms()).toEqual([]);
      });

      it('the 31st reprint by the same user within a minute → 429 PRINT_ALERT_RATE_LIMITED and creates nothing; another user is unaffected', async () => {
        const burstUser = randomUUID();
        await insertUser(burstUser, TENANT_A, 'cashier');
        const burstAuth = token(burstUser, TENANT_A, 'cashier');
        const jobIds: string[] = [];
        for (let i = 0; i < 31; i += 1) jobIds.push(await insertJob());

        const statuses: number[] = [];
        for (const id of jobIds) {
          const res = await request(ctx.app!)
            .post(`/print-alerts/${id}/reprint`)
            .set('Authorization', burstAuth);
          statuses.push(res.status);
          if (res.status === 429) {
            expect(res.body.error.code).toBe('PRINT_ALERT_RATE_LIMITED');
          }
        }
        expect(statuses.slice(0, 30).every((s) => s === 200)).toBe(true);
        expect(statuses[30]).toBe(429);

        const last = jobIds[30];
        const row = await ctx
          .db!.selectFrom('print_jobs')
          .select(['reprint_job_id', 'acknowledged_at'])
          .where('id', '=', last ?? '')
          .executeTakeFirstOrThrow();
        expect(row).toEqual({ reprint_job_id: null, acknowledged_at: null });

        // Keyed by user, not by IP: a colleague behind the same NAT still prints.
        const other = await insertJob();
        const colleague = await request(ctx.app!)
          .post(`/print-alerts/${other}/reprint`)
          .set('Authorization', adminA());
        expect(colleague.status).toBe(200);
      });

      it('a non-uuid :jobId → 404 and no DB write', async () => {
        const jobId = await insertJob();
        const before = await countJobs();
        for (const bad of ['not-a-uuid', "x'; DROP TABLE print_jobs;--", '123', '%00']) {
          const res = await request(ctx.app!)
            .post(`/print-alerts/${encodeURIComponent(bad)}/reprint`)
            .set('Authorization', adminA());
          expect(res.status).toBe(404);
        }
        expect(await countJobs()).toBe(before);
        const row = await ctx
          .db!.selectFrom('print_jobs')
          .select(['acknowledged_at', 'reprint_job_id'])
          .where('id', '=', jobId)
          .executeTakeFirstOrThrow();
        expect(row).toEqual({ acknowledged_at: null, reprint_job_id: null });
      });

      it('a print-agent JWT (own secret, or forged with the user secret) → 401 on every endpoint and writes nothing', async () => {
        const jobId = await insertJob();
        const forgedWithUserSecret = jwt.sign({ type: 'agent', tid: TENANT_A }, ACCESS_SECRET, {
          algorithm: 'HS256',
          expiresIn: '1h',
          subject: AGENT_A,
          jwtid: randomUUID(),
        });
        for (const agentJwt of [ctx.agentToken!, forgedWithUserSecret]) {
          const auth = `Bearer ${agentJwt}`;
          expect((await listAlerts(auth)).status).toBe(401);
          const ack = await request(ctx.app!)
            .post('/print-alerts/acknowledge')
            .set('Authorization', auth)
            .send({ jobIds: [jobId] });
          expect(ack.status).toBe(401);
          const reprint = await request(ctx.app!)
            .post(`/print-alerts/${jobId}/reprint`)
            .set('Authorization', auth);
          expect(reprint.status).toBe(401);
        }
        const row = await ctx
          .db!.selectFrom('print_jobs')
          .select(['acknowledged_at', 'reprint_job_id'])
          .where('id', '=', jobId)
          .executeTakeFirstOrThrow();
        expect(row).toEqual({ acknowledged_at: null, reprint_job_id: null });
        expect(await countJobs()).toBe(1);
      });
    });

    describe('retention (K8)', () => {
      it('purges an old lost job and its reprint in one batch without an FK error', async () => {
        const fortyDaysAgo = new Date(Date.now() - 40 * 24 * 3600 * 1000);
        const copy = await insertJob({
          status: 'success',
          updatedAt: fortyDaysAgo,
        });
        const original = await insertJob({
          updatedAt: fortyDaysAgo,
          reprintJobId: copy,
        });

        await purgePrintJobs({ pool: ctx.cronPool!, db: ctx.cronDb! });

        const left = await ctx
          .db!.selectFrom('print_jobs')
          .select('id')
          .where('id', 'in', [copy, original])
          .execute();
        expect(left).toEqual([]);
      });

      it('purging only the reprint nulls the reference on the surviving original', async () => {
        const fortyDaysAgo = new Date(Date.now() - 40 * 24 * 3600 * 1000);
        const copy = await insertJob({
          status: 'success',
          updatedAt: fortyDaysAgo,
        });
        const original = await insertJob({ reprintJobId: copy });

        await purgePrintJobs({ pool: ctx.cronPool!, db: ctx.cronDb! });

        const row = await ctx
          .db!.selectFrom('print_jobs')
          .select(['reprint_job_id', 'tenant_id'])
          .where('id', '=', original)
          .executeTakeFirstOrThrow();
        expect(row).toEqual({ reprint_job_id: null, tenant_id: TENANT_A });
      });
    });
  },
);
