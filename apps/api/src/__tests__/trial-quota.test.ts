/**
 * ADR-055 PR-4 (K7) — trial data quota and the daily trial order alarm, under
 * the REAL roles ([[feedback_rls_test_harness_app_tenant_role]]):
 * fixture/seed = superuser pool · app = `app_tenant` pool · sweep list =
 * `cron_purger` pool.
 *
 * Limits are shrunk with `setTrialQuotaLimitsForTesting` (inserting 5 500
 * customers is not the point); the K7.2 numbers are pinned separately.
 *
 * Per route: trial at limit → 403 TRIAL_QUOTA_EXCEEDED and no row added ·
 * below limit → 2xx · `active` → unlimited · bulk import / sync-tables over
 * the limit → 403 and ZERO rows (transaction rolled back). The closed list of
 * routes that call the check: `route-auth-coverage.test.ts`.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type { Pool } from 'pg';
import { Kysely, PostgresDialect } from 'kysely';
import { createKysely, createPool, type DB } from '@restoran-pos/db';
import { buildApp } from '../app';
import { signAccessToken } from '../auth/jwt';
import { hashPassword } from '../auth/password';
import {
  TRIAL_ORDER_ALARM_THRESHOLD,
  TRIAL_ORDER_ALARM_WINDOW_DAYS,
  TRIAL_QUOTA_LIMITS,
  setTrialQuotaLimitsForTesting,
} from '../subscriptions/trial-quota';
import { runSubscriptionSweep } from '../cron/subscription-sweep';
import { subscriptionCache } from '../subscriptions/cache';
import { startSubscriptionCacheRefresher } from '../subscriptions/cache-refresher';
import { createAppTenantPool } from './helpers/appTenantPool';
import { createCronPurgerPool } from './helpers/cronPurgerPool';

const DB_URL = process.env['DATABASE_URL'];
const ACCESS_SECRET = 'test-secret-min-32-chars-please-be-long-enough';

const T_TRIAL = randomUUID();
const T_ACTIVE = randomUUID();
const TENANTS = [T_TRIAL, T_ACTIVE];
const ADMIN: Record<string, string> = {
  [T_TRIAL]: randomUUID(),
  [T_ACTIVE]: randomUUID(),
};
const CATEGORY: Record<string, string> = {
  [T_TRIAL]: randomUUID(),
  [T_ACTIVE]: randomUUID(),
};
const AREA: Record<string, string> = {
  [T_TRIAL]: randomUUID(),
  [T_ACTIVE]: randomUUID(),
};

const CLEANUP_TABLES = [
  'orders',
  'order_no_counters',
  'audit_logs',
  'customer_addresses',
  'customer_phones',
  'customers',
  'products',
  'categories',
  'tables',
  'areas',
  'refresh_tokens',
  'users',
  'tenant_settings',
] as const;

interface Ctx {
  pool: Pool;
  db: Kysely<DB>;
  appDb: Kysely<DB>;
  cronDb: Kysely<DB>;
  app: Express;
  stopRefresher: () => void;
}
const ctx: Partial<Ctx> = {};

function must<K extends keyof Ctx>(key: K): Ctx[K] {
  const value = ctx[key];
  if (value === undefined) throw new Error(`${key} not initialised`);
  return value;
}

function auth(tenantId: string): [string, string] {
  const userId = ADMIN[tenantId] ?? '';
  return [
    'Authorization',
    `Bearer ${signAccessToken({ sub: userId, tenant_id: tenantId, role: 'admin' }, ACCESS_SECRET)}`,
  ];
}

type Kind = 'customers' | 'products' | 'users' | 'tables';

async function countRows(tenantId: string, kind: Kind): Promise<number> {
  const softDelete = kind === 'users' ? '' : ' AND deleted_at IS NULL';
  const res = await must('pool').query<{ n: number }>(
    `SELECT count(*)::int AS n FROM ${kind} WHERE tenant_id = $1${softDelete}`,
    [tenantId],
  );
  return res.rows[0]?.n ?? 0;
}

let phoneSeq = 100000;
function nextPhone(): string {
  phoneSeq += 1;
  return `0532${String(phoneSeq).padStart(7, '0')}`;
}

function postCustomer(tenantId: string): request.Test {
  return request(must('app'))
    .post('/customers')
    .set(...auth(tenantId))
    .send({
      fullName: 'Deneme Müşteri',
      phones: [{ rawPhone: nextPhone(), isPrimary: true }],
    });
}

async function importCustomers(tenantId: string, n: number): Promise<request.Response> {
  const rows = Array.from({ length: n }, (_, i) => ({
    rowNumber: i + 1,
    fullName: `Toplu Müşteri ${i + 1}`,
    phone: nextPhone(),
  }));
  const preview = await request(must('app'))
    .post('/customers/import/preview')
    .set(...auth(tenantId))
    .send({ rows });
  if (preview.status !== 200) throw new Error(`preview ${preview.status} ${JSON.stringify(preview.body)}`);
  expect(preview.body.data.summary.willCreate).toBe(n);
  return request(must('app'))
    .post('/customers/import/commit')
    .set(...auth(tenantId))
    .send({ previewToken: preview.body.data.previewToken as string });
}

let productSeq = 0;
function postProduct(tenantId: string): request.Test {
  productSeq += 1;
  return request(must('app'))
    .post('/products')
    .set(...auth(tenantId))
    .send({
      categoryId: CATEGORY[tenantId],
      name: `Ürün ${productSeq}`,
      priceCents: 1000,
    });
}

let userSeq = 0;
function postUser(tenantId: string): request.Test {
  userSeq += 1;
  const tag = `${tenantId.slice(0, 8)}-${userSeq}`;
  return request(must('app'))
    .post('/users')
    .set(...auth(tenantId))
    .send({
      email: `quota-${tag}@example.com`,
      password: 'quotatestpass123',
      role: 'waiter',
      name: `Garson ${tag}`,
    });
}

let tableSeq = 0;
function postTable(tenantId: string): request.Test {
  tableSeq += 1;
  return request(must('app'))
    .post('/tables')
    .set(...auth(tenantId))
    .send({ code: `Q${tableSeq}` });
}

function syncTables(tenantId: string, n: number): request.Test {
  return request(must('app'))
    .post(`/areas/${AREA[tenantId]}/sync-tables`)
    .set(...auth(tenantId))
    .send({ count: n });
}

function expectQuota403(res: request.Response, kind: Kind, limit: number): void {
  expect(res.status).toBe(403);
  expect(res.body.error.code).toBe('TRIAL_QUOTA_EXCEEDED');
  expect(res.body.error.details).toEqual({ kind, limit });
}

async function seedTenant(db: Kysely<DB>, tenantId: string, passwordHash: string): Promise<void> {
  await db
    .insertInto('tenants')
    .values({
      id: tenantId,
      name: 'Quota Test',
      slug: `t-quota-${tenantId.slice(0, 8)}`,
    })
    .execute();
  await db.insertInto('tenant_settings').values({ tenant_id: tenantId }).execute();
  const adminId = ADMIN[tenantId] ?? '';
  await db
    .insertInto('users')
    .values({
      id: adminId,
      tenant_id: tenantId,
      email: `admin-quota-${adminId.slice(0, 8)}@example.com`,
      username: `admin-quota-${adminId.slice(0, 8)}`,
      password_hash: passwordHash,
      role: 'admin',
    })
    .execute();
  await db
    .insertInto('categories')
    .values({
      id: CATEGORY[tenantId] ?? '',
      tenant_id: tenantId,
      name: 'Yemekler',
    })
    .execute();
  await db
    .insertInto('areas')
    .values({ id: AREA[tenantId] ?? '', tenant_id: tenantId, name: 'Salon' })
    .execute();
}

describe.skipIf(DB_URL === undefined || DB_URL.length === 0)('ADR-055 K7 trial data quota', () => {
  beforeAll(async () => {
    const pool = createPool({ connectionString: DB_URL! });
    const db = createKysely(pool);
    const appPool = createAppTenantPool(DB_URL ?? '');
    const appDb = new Kysely<DB>({
      dialect: new PostgresDialect({ pool: appPool }),
    });
    const cronDb = new Kysely<DB>({
      dialect: new PostgresDialect({
        pool: createCronPurgerPool(DB_URL ?? ''),
      }),
    });
    ctx.pool = pool;
    ctx.db = db;
    ctx.appDb = appDb;
    ctx.cronDb = cronDb;

    const passwordHash = await hashPassword('quotatestpass123');
    for (const t of TENANTS) await seedTenant(db, t, passwordHash);
    await pool.query(
      `INSERT INTO tenant_subscriptions (tenant_id, status, trial_ends_at) VALUES ($1, 'trial', now() + interval '10 days')`,
      [T_TRIAL],
    );
    await pool.query(
      `INSERT INTO tenant_subscriptions (tenant_id, status, paid_until) VALUES ($1, 'active', now() + interval '30 days')`,
      [T_ACTIVE],
    );

    ctx.app = buildApp({
      pool: appPool,
      db: appDb,
      accessSecret: ACCESS_SECRET,
      agentSecret: 'test-agent-secret-min-32-chars-please-long',
      tenantId: randomUUID(), // legacy bridge tenant — unused here
      webOrigin: 'http://localhost:5173',
    });

    // The quota reads status from the cache (ADR-053 K3.5): load it after the rows.
    subscriptionCache.reset();
    const refresher = startSubscriptionCacheRefresher({
      db: appDb,
      liveTenantId: randomUUID(),
      logger: { info: vi.fn(), error: vi.fn() },
      captureError: vi.fn(),
      intervalMs: 60 * 60 * 1000, // the test never waits for a tick
    });
    await refresher.firstLoad;
    ctx.stopRefresher = (): void => refresher.stop();
  });

  afterEach(() => {
    setTrialQuotaLimitsForTesting(null);
  });

  afterAll(async () => {
    ctx.stopRefresher?.();
    subscriptionCache.reset();
    setTrialQuotaLimitsForTesting(null);
    const db = ctx.db;
    if (db !== undefined) {
      for (const table of CLEANUP_TABLES) {
        await db.deleteFrom(table).where('tenant_id', 'in', TENANTS).execute();
      }
      await db.deleteFrom('tenants').where('id', 'in', TENANTS).execute(); // CASCADE → tenant_subscriptions
      await db.destroy();
    }
    await ctx.appDb?.destroy();
    await ctx.cronDb?.destroy();
  });

  it('K7.2 limits are the measured values', () => {
    expect(TRIAL_QUOTA_LIMITS).toEqual({
      customers: 5500,
      products: 1000,
      users: 30,
      tables: 200,
    });
    expect(TRIAL_ORDER_ALARM_THRESHOLD).toBe(3500);
    expect(TRIAL_ORDER_ALARM_WINDOW_DAYS).toBe(15);
  });

  describe('trial tenant', () => {
    it('POST /customers: below the limit → 201; at the limit → 403 and no row added', async () => {
      const before = await countRows(T_TRIAL, 'customers');
      setTrialQuotaLimitsForTesting({ customers: before + 1 });
      expect((await postCustomer(T_TRIAL)).status).toBe(201);
      expectQuota403(await postCustomer(T_TRIAL), 'customers', before + 1);
      expect(await countRows(T_TRIAL, 'customers')).toBe(before + 1);
      const phones = await must('pool').query<{ n: number }>(
        'SELECT count(*)::int AS n FROM customer_phones WHERE tenant_id = $1',
        [T_TRIAL],
      );
      expect(phones.rows[0]?.n).toBe(before + 1);
    });

    it('POST /customers/import/commit: batch over the limit → 403 and ZERO rows; batch that fits → 200', async () => {
      const before = await countRows(T_TRIAL, 'customers');
      setTrialQuotaLimitsForTesting({ customers: before + 2 });
      expectQuota403(await importCustomers(T_TRIAL, 3), 'customers', before + 2);
      expect(await countRows(T_TRIAL, 'customers')).toBe(before);
      const ok = await importCustomers(T_TRIAL, 2);
      expect(ok.status).toBe(200);
      expect(ok.body.data.created).toBe(2);
      expect(await countRows(T_TRIAL, 'customers')).toBe(before + 2);
    });

    it('POST /products: below the limit → 201; at the limit → 403 and no row added', async () => {
      const before = await countRows(T_TRIAL, 'products');
      setTrialQuotaLimitsForTesting({ products: before + 1 });
      expect((await postProduct(T_TRIAL)).status).toBe(201);
      expectQuota403(await postProduct(T_TRIAL), 'products', before + 1);
      expect(await countRows(T_TRIAL, 'products')).toBe(before + 1);
    });

    it('POST /users: below the limit → 201; at the limit → 403 and no row added', async () => {
      const before = await countRows(T_TRIAL, 'users');
      setTrialQuotaLimitsForTesting({ users: before + 1 });
      expect((await postUser(T_TRIAL)).status).toBe(201);
      expectQuota403(await postUser(T_TRIAL), 'users', before + 1);
      expect(await countRows(T_TRIAL, 'users')).toBe(before + 1);
    });

    it('POST /tables: below the limit → 201; at the limit → 403 and no row added', async () => {
      const before = await countRows(T_TRIAL, 'tables');
      setTrialQuotaLimitsForTesting({ tables: before + 1 });
      expect((await postTable(T_TRIAL)).status).toBe(201);
      expectQuota403(await postTable(T_TRIAL), 'tables', before + 1);
      expect(await countRows(T_TRIAL, 'tables')).toBe(before + 1);
    });

    it('POST /areas/:id/sync-tables: batch over the limit → 403 and ZERO rows; batch that fits → 200', async () => {
      const before = await countRows(T_TRIAL, 'tables');
      setTrialQuotaLimitsForTesting({ tables: before + 2 });
      expectQuota403(await syncTables(T_TRIAL, 3), 'tables', before + 2);
      expect(await countRows(T_TRIAL, 'tables')).toBe(before);
      expect((await syncTables(T_TRIAL, 2)).status).toBe(200);
      expect(await countRows(T_TRIAL, 'tables')).toBe(before + 2);
    });

    it('soft-deleted customers do not count', async () => {
      const live = await countRows(T_TRIAL, 'customers');
      await must('pool').query(
        `UPDATE customers SET deleted_at = now()
          WHERE id = (SELECT id FROM customers WHERE tenant_id = $1 AND deleted_at IS NULL LIMIT 1)`,
        [T_TRIAL],
      );
      setTrialQuotaLimitsForTesting({ customers: live });
      // One row freed by the soft delete → exactly one more fits.
      expect((await postCustomer(T_TRIAL)).status).toBe(201);
      expectQuota403(await postCustomer(T_TRIAL), 'customers', live);
    });
  });

  describe('active tenant — unlimited', () => {
    it('every quota route still writes with every limit at 0', async () => {
      setTrialQuotaLimitsForTesting({
        customers: 0,
        products: 0,
        users: 0,
        tables: 0,
      });
      expect((await postCustomer(T_ACTIVE)).status).toBe(201);
      expect((await importCustomers(T_ACTIVE, 2)).status).toBe(200);
      expect((await postProduct(T_ACTIVE)).status).toBe(201);
      expect((await postUser(T_ACTIVE)).status).toBe(201);
      expect((await postTable(T_ACTIVE)).status).toBe(201);
      expect((await syncTables(T_ACTIVE, 2)).status).toBe(200);
      expect(await countRows(T_ACTIVE, 'customers')).toBe(3);
      expect(await countRows(T_ACTIVE, 'tables')).toBe(3);
    });
  });

  describe('K7.2 daily trial order alarm (sweep, APP pool)', () => {
    let orderNo = 7000;
    async function insertOrder(tenantId: string, ageDays: number): Promise<void> {
      orderNo += 1;
      await must('pool').query(
        `INSERT INTO orders (id, tenant_id, order_no, store_date, status, created_at)
         VALUES ($1, $2, $3, CURRENT_DATE, 'paid'::order_status, now() - make_interval(days => $4))`,
        [randomUUID(), tenantId, orderNo, ageDays],
      );
    }

    beforeAll(async () => {
      // T_TRIAL: 3 orders inside the 15-day window + 2 older (not counted).
      for (const age of [0, 1, 14]) await insertOrder(T_TRIAL, age);
      for (const age of [16, 30]) await insertOrder(T_TRIAL, age);
      // T_ACTIVE: many orders, but not a trial → never alarmed.
      for (const age of [0, 0, 0, 0, 0]) await insertOrder(T_ACTIVE, age);
    });

    function sweepDeps(threshold: number, withAppDb = true) {
      const logger = { info: vi.fn(), error: vi.fn() };
      const captureError = vi.fn();
      return {
        logger,
        captureError,
        deps: {
          db: must('cronDb'),
          liveTenantId: null,
          captureError,
          logger,
          trialOrderAlarmThreshold: threshold,
          ...(withAppDb ? { appDb: must('appDb') } : {}),
        },
      };
    }

    function alarmsFor(logger: { error: ReturnType<typeof vi.fn> }, tenantId: string): unknown[] {
      return logger.error.mock.calls.filter(
        ([obj]) =>
          typeof obj === 'object' && obj !== null && (obj as { tenantId?: string }).tenantId === tenantId,
      );
    }

    it('above the threshold → log.error (tenant id + count only) + Sentry; counter ≥ 1', async () => {
      const { deps, logger, captureError } = sweepDeps(2);
      const result = await runSubscriptionSweep(deps, { checkOrphans: true });
      const calls = alarmsFor(logger, T_TRIAL);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toEqual([
        { tenantId: T_TRIAL, orders: 3, threshold: 2 },
        // Constant text (one Sentry issue); the count is in the log fields above.
        expect.stringContaining('sipariş eşiğini aştı'),
      ]);
      const firstCall = calls[0] as readonly unknown[] | undefined;
      expect(String(firstCall?.[1])).not.toContain('3 sipariş');
      expect(result.trialOrderAlarms ?? 0).toBeGreaterThanOrEqual(1);
      expect(captureError).toHaveBeenCalled();
      expect(alarmsFor(logger, T_ACTIVE)).toHaveLength(0);
    });

    it('at the threshold (not above) → no alarm for the tenant', async () => {
      const { deps, logger } = sweepDeps(3);
      const result = await runSubscriptionSweep(deps, { checkOrphans: true });
      expect(alarmsFor(logger, T_TRIAL)).toHaveLength(0);
      expect(result.trialOrderAlarms).not.toBeNull();
    });

    it('hourly run (checkOrphans false) or no app pool → not counted (null)', async () => {
      const hourly = sweepDeps(0);
      expect((await runSubscriptionSweep(hourly.deps, { checkOrphans: false })).trialOrderAlarms).toBeNull();
      expect(alarmsFor(hourly.logger, T_TRIAL)).toHaveLength(0);
      const noApp = sweepDeps(0, false);
      expect((await runSubscriptionSweep(noApp.deps, { checkOrphans: true })).trialOrderAlarms).toBeNull();
    });
  });
});
