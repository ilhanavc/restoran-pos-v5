/**
 * ADR-053 PR-2 — the subscription gate inside `authenticate()` (K3), its 30 s
 * cache (K3.4-K3.6), `GET /subscription` (K8.1) and the caller-bridge hook
 * (K3.7), under the REAL roles ([[feedback_rls_test_harness_app_tenant_role]]):
 * fixture/seed = superuser pool · app + cache refresher = `app_tenant` pool.
 *
 * PR table row 2: locked tenant → every write 403 AND handler not reached
 * (tenant data fingerprint unchanged) · GET 200 · each K3.3 allowlisted route
 * 2xx · while locked `takeaway-stage` and `POST /payments` create no `orders`
 * row and leave `order_items` unchanged (SF2) · `POST /customers` → 403 ·
 * (allowlist equality: `route-auth-coverage.test.ts`) · cache DB error → allow
 * + log · no row → allow with NO per-request query · sweep hook (`markLocked`)
 * bites at once · `TENANT_ID` + locked row → allow.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type { Pool } from 'pg';
import { Kysely, PostgresDialect } from 'kysely';
import { createKysely, createPool, type DB } from '@restoran-pos/db';
import { buildApp } from '../app';
import { signAccessToken } from '../auth/jwt';
import { hashPassword } from '../auth/password';
import { SubscriptionCache, subscriptionCache } from '../subscriptions/cache';
import { generateCallerBridgeKey, hashCallerBridgeKey } from '../caller-bridge/keys';
import {
  SUBSCRIPTION_CACHE_ERROR_LOG_INTERVAL_MS,
  startSubscriptionCacheRefresher,
  type SubscriptionCacheRefresher,
} from '../subscriptions/cache-refresher';
import { createAppTenantPool } from './helpers/appTenantPool';

const DB_URL = process.env['DATABASE_URL'];
const ACCESS_SECRET = 'test-secret-min-32-chars-please-be-long-enough';
const HOUR_MS = 60 * 60 * 1000;

const T_LOCKED = randomUUID();
const T_NOROW = randomUUID();
const T_LIVE = randomUUID();
const TENANTS = [T_LOCKED, T_NOROW, T_LIVE];

const ADMIN = { [T_LOCKED]: randomUUID(), [T_NOROW]: randomUUID(), [T_LIVE]: randomUUID() };
const WAITER_DEL = randomUUID();
const ADMIN_TWO_STEP = randomUUID();
const WAITER_PW = randomUUID();
const CATEGORY = { [T_LOCKED]: randomUUID(), [T_NOROW]: randomUUID(), [T_LIVE]: randomUUID() };
const PRODUCT = { [T_LOCKED]: randomUUID(), [T_NOROW]: randomUUID(), [T_LIVE]: randomUUID() };
const AREA_ID = randomUUID();
const CUST_TAKEAWAY = randomUUID();
const CUST_EDIT = randomUUID();
const CUST_EDIT_PHONE_2 = randomUUID();
const CUST_EDIT_ADDRESS = randomUUID();
const CUST_BULK = randomUUID();
const AGENT_REVOKE = randomUUID();

const PRICE_CENTS = 5000;

interface Ctx {
  pool: Pool;
  db: Kysely<DB>;
  appPool: Pool;
  appDb: Kysely<DB>;
  app: Express;
  refresher: SubscriptionCacheRefresher;
  logger: { info: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> };
  captureError: ReturnType<typeof vi.fn>;
  tables: string[];
  orderPay: string;
  orderVoid: string;
  paymentToVoid: string;
  orderCancel: string;
  orderPrint: string;
  orderTakeaway: string;
}
const ctx: Partial<Ctx> = {};

function must<K extends keyof Ctx>(key: K): Ctx[K] {
  const value = ctx[key];
  if (value === undefined) throw new Error(`${key} not initialised`);
  return value;
}

/** Queries mentioning `tenant_subscriptions` that went through the app pool. */
let subscriptionQueryCount = 0;

function token(tenantId: string, userId: string, role = 'admin'): string {
  return signAccessToken({ sub: userId, tenant_id: tenantId, role }, ACCESS_SECRET);
}
function adminToken(tenantId: string): string {
  const id = ADMIN[tenantId];
  if (id === undefined) throw new Error('unknown tenant');
  return token(tenantId, id);
}
function auth(tenantId: string): [string, string] {
  return ['Authorization', `Bearer ${adminToken(tenantId)}`];
}

async function lockRow(tenantId: string): Promise<void> {
  await must('pool').query(
    `UPDATE tenant_subscriptions
        SET status = 'locked', locked_at = now(), lock_reason = 'trial_expired'
      WHERE tenant_id = $1`,
    [tenantId],
  );
}

/**
 * Content hash of every row of every tenant-scoped table (+ the tenant's own
 * `tenants` row) for `tenantId` — any INSERT/UPDATE/DELETE a handler made
 * would change it. Superuser pool → RLS does not hide rows.
 */
async function tenantFingerprint(tenantId: string): Promise<Record<string, string>> {
  const pool = must('pool');
  const tables = await pool.query<{ table_name: string }>(
    `SELECT c.table_name
       FROM information_schema.columns c
       JOIN information_schema.tables t
         ON t.table_schema = c.table_schema AND t.table_name = c.table_name
      WHERE c.table_schema = 'public' AND c.column_name = 'tenant_id'
        AND t.table_type = 'BASE TABLE'
      ORDER BY c.table_name`,
  );
  const out: Record<string, string> = {};
  for (const { table_name: table } of tables.rows) {
    const res = await pool.query<{ n: number; h: string | null }>(
      `SELECT count(*)::int AS n, md5(string_agg(x::text, '|' ORDER BY x::text)) AS h
         FROM "${table}" x WHERE tenant_id = $1`,
      [tenantId],
    );
    const row = res.rows[0];
    out[table] = `${row?.n ?? 0}:${row?.h ?? '-'}`;
  }
  const tenantRow = await pool.query<{ h: string }>(
    `SELECT md5(x::text) AS h FROM tenants x WHERE id = $1`,
    [tenantId],
  );
  out['tenants'] = tenantRow.rows[0]?.h ?? '-';
  return out;
}

/** SF2 snapshot: orders count + order_items count / quantity / total. */
async function orderSnapshot(tenantId: string): Promise<string> {
  const res = await must('pool').query<{ o: number; i: number; q: string | null; t: string | null }>(
    `SELECT (SELECT count(*)::int FROM orders WHERE tenant_id = $1) AS o,
            count(*)::int AS i, sum(quantity)::text AS q, sum(total_cents)::text AS t
       FROM order_items WHERE tenant_id = $1`,
    [tenantId],
  );
  const r = res.rows[0];
  return `${r?.o}|${r?.i}|${r?.q}|${r?.t}`;
}

async function createDineIn(tableId: string): Promise<string> {
  const res = await request(must('app'))
    .post('/orders')
    .set(...auth(T_LOCKED))
    .send({ tableId, orderType: 'dine_in', items: [{ productId: PRODUCT[T_LOCKED], quantity: 1 }] });
  if (res.status !== 201) throw new Error(`dine-in create ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.data.order.id as string;
}

function validCustomerBody(): object {
  const digits = String(Math.floor(Math.random() * 1e7)).padStart(7, '0');
  return { fullName: 'Gate Test Müşteri', phones: [{ rawPhone: `0532${digits}`, isPrimary: true }] };
}

// ── router enumeration (source-parsed, like route-auth-coverage.test.ts) ──────

const ROUTES_DIR = fileURLToPath(new URL('../routes', import.meta.url));
const APP_TS = fileURLToPath(new URL('../app.ts', import.meta.url));
const MUTATING = new Set(['post', 'patch', 'put', 'delete']);

interface WriteRoute {
  id: string;
  method: 'post' | 'patch' | 'put' | 'delete';
  url: string | null;
  call: string;
}

function matchParen(src: string, open: number): number {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (c === '(') depth++;
    else if (c === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return src.length;
}

/** Router factory name → mount pattern, read from `app.ts` `mount(app, '<p>', fn(`. */
function mountPatterns(): Map<string, string> {
  const src = readFileSync(APP_TS, 'utf8');
  const out = new Map<string, string>();
  const re = /mount\(\s*app,\s*'([^']+)',\s*(\w+)\(/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    if (m[1] !== undefined && m[2] !== undefined) out.set(m[2], m[1]);
  }
  return out;
}

function fillParams(path: string): string {
  return path.replace(/:(\w+)/g, () => randomUUID());
}

/**
 * Every `authenticate`-guarded write registration, with a concrete URL: the
 * enclosing exported router factory gives the mount (sub-routes of
 * `reports/` hang under `reportsRouter`). `url: null` = unmapped → test fails.
 */
function authenticatedWriteRoutes(): WriteRoute[] {
  const mounts = mountPatterns();
  const files = readdirSync(ROUTES_DIR, { recursive: true })
    .map((p) => String(p).replace(/\\/g, '/'))
    .filter((p) => p.endsWith('.ts') && !p.endsWith('.test.ts'));
  const out: WriteRoute[] = [];
  for (const rel of files) {
    const src = readFileSync(fileURLToPath(new URL(`../routes/${rel}`, import.meta.url)), 'utf8');
    const factories: Array<{ at: number; name: string }> = [];
    const fre = /export function (\w+)\(/g;
    let f: RegExpExecArray | null;
    while ((f = fre.exec(src)) !== null) factories.push({ at: f.index, name: f[1] ?? '' });
    const re = /router\.(get|post|patch|put|delete)\(/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(src)) !== null) {
      const method = m[1] ?? '';
      const at = m.index;
      const open = re.lastIndex - 1;
      const close = matchParen(src, open);
      const call = src.slice(open, close + 1);
      re.lastIndex = close + 1;
      if (!MUTATING.has(method) || !/\bauthenticate\s*\(/.test(call)) continue;
      const path = /^\(\s*(['"`])([^'"`]*)\1/.exec(call)?.[2] ?? '?';
      const factory = factories.filter((x) => x.at < at).pop()?.name ?? '';
      const mount =
        mounts.get(factory) ?? (rel.startsWith('reports/') ? mounts.get('reportsRouter') : undefined);
      out.push({
        id: `${rel} ${method.toUpperCase()} ${path}`,
        method: method as WriteRoute['method'],
        url: mount === undefined ? null : fillParams(`${mount}${path === '/' ? '' : path}`),
        call,
      });
    }
  }
  return out;
}

// ── fixtures ─────────────────────────────────────────────────────────────────

async function seedTenant(db: Kysely<DB>, tenantId: string, passwordHash: string): Promise<void> {
  await db
    .insertInto('tenants')
    .values({ id: tenantId, name: 'Gate Test', slug: `t-gate-${tenantId.slice(0, 8)}` })
    .execute();
  await db.insertInto('tenant_settings').values({ tenant_id: tenantId }).execute();
  const adminId = ADMIN[tenantId] ?? '';
  await db
    .insertInto('users')
    .values({
      id: adminId,
      tenant_id: tenantId,
      email: `admin-gate-${adminId.slice(0, 8)}@example.com`,
      username: `admin-gate-${adminId.slice(0, 8)}`,
      password_hash: passwordHash,
      role: 'admin',
    })
    .execute();
  await db.insertInto('categories').values({ id: CATEGORY[tenantId] ?? '', tenant_id: tenantId, name: 'Yemekler' }).execute();
  await db
    .insertInto('products')
    .values({
      id: PRODUCT[tenantId] ?? '',
      tenant_id: tenantId,
      category_id: CATEGORY[tenantId] ?? '',
      name: 'Pide',
      price_cents: PRICE_CENTS,
      is_active: true,
    })
    .execute();
}

async function seedLockedTenantExtras(db: Kysely<DB>, passwordHash: string): Promise<string[]> {
  await db
    .insertInto('users')
    .values([
      { id: WAITER_DEL, tenant_id: T_LOCKED, email: `wd-${WAITER_DEL.slice(0, 8)}@example.com`, username: `wd-${WAITER_DEL.slice(0, 8)}`, password_hash: passwordHash, role: 'waiter' },
      { id: WAITER_PW, tenant_id: T_LOCKED, email: `wp-${WAITER_PW.slice(0, 8)}@example.com`, username: `wp-${WAITER_PW.slice(0, 8)}`, password_hash: passwordHash, role: 'waiter' },
      { id: ADMIN_TWO_STEP, tenant_id: T_LOCKED, email: `ts-${ADMIN_TWO_STEP.slice(0, 8)}@example.com`, username: `ts-${ADMIN_TWO_STEP.slice(0, 8)}`, password_hash: passwordHash, role: 'admin', two_step_enabled_at: new Date() },
    ])
    .execute();
  await db.insertInto('areas').values({ id: AREA_ID, tenant_id: T_LOCKED, name: 'Salon' }).execute();
  const tables = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  await db
    .insertInto('tables')
    .values(tables.map((id, i) => ({ id, tenant_id: T_LOCKED, code: `G-${i}-${id.slice(0, 4)}`, capacity: 4, area_id: AREA_ID })))
    .execute();
  await db
    .insertInto('customers')
    .values([
      { id: CUST_TAKEAWAY, tenant_id: T_LOCKED, full_name: 'Paket Müşteri', note: null },
      { id: CUST_EDIT, tenant_id: T_LOCKED, full_name: 'Düzeltme Müşteri', note: null },
      { id: CUST_BULK, tenant_id: T_LOCKED, full_name: 'Silme Müşteri', note: null },
    ])
    .execute();
  await db
    .insertInto('customer_phones')
    .values([
      { id: randomUUID(), tenant_id: T_LOCKED, customer_id: CUST_TAKEAWAY, raw_phone: '05321110001', normalized_phone: '05321110001', is_primary: true, is_mobile: true },
      { id: randomUUID(), tenant_id: T_LOCKED, customer_id: CUST_EDIT, raw_phone: '05321110002', normalized_phone: '05321110002', is_primary: true, is_mobile: true },
      { id: CUST_EDIT_PHONE_2, tenant_id: T_LOCKED, customer_id: CUST_EDIT, raw_phone: '05321110003', normalized_phone: '05321110003', is_primary: false, is_mobile: true },
      { id: randomUUID(), tenant_id: T_LOCKED, customer_id: CUST_BULK, raw_phone: '05321110004', normalized_phone: '05321110004', is_primary: true, is_mobile: true },
    ])
    .execute();
  await db
    .insertInto('customer_addresses')
    .values([
      { id: randomUUID(), tenant_id: T_LOCKED, customer_id: CUST_TAKEAWAY, title: 'Ev', address_line: 'Atatürk Cad. 1', is_default: true, is_deleted: false },
      { id: CUST_EDIT_ADDRESS, tenant_id: T_LOCKED, customer_id: CUST_EDIT, title: 'Ev', address_line: 'Atatürk Cad. 2', is_default: true, is_deleted: false },
    ])
    .execute();
  await db
    .insertInto('agents')
    .values({ id: AGENT_REVOKE, tenant_id: T_LOCKED, device_fingerprint: `fp-gate-${AGENT_REVOKE.slice(0, 8)}`, api_key_hash: `hash-${AGENT_REVOKE.slice(0, 8)}` })
    .execute();
  return tables;
}

const CLEANUP_TABLES = [
  'call_logs',
  'print_jobs',
  'agents',
  'payment_items',
  'payments',
  'order_item_attributes',
  'order_items',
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

describe.skipIf(DB_URL === undefined || DB_URL.length === 0)('ADR-053 PR-2 subscription gate', () => {
  beforeAll(async () => {
    const pool = createPool({ connectionString: DB_URL! });
    const db = createKysely(pool);
    const appPool = createAppTenantPool(DB_URL ?? '');
    const appDb = new Kysely<DB>({
      dialect: new PostgresDialect({ pool: appPool }),
      log: (event) => {
        if (event.query.sql.includes('tenant_subscriptions')) subscriptionQueryCount += 1;
      },
    });
    ctx.pool = pool;
    ctx.db = db;
    ctx.appPool = appPool;
    ctx.appDb = appDb;

    const passwordHash = await hashPassword('gatetestpass123');
    for (const t of TENANTS) await seedTenant(db, t, passwordHash);
    ctx.tables = await seedLockedTenantExtras(db, passwordHash);

    // T_LOCKED starts as a running trial (writes open) so the bills it must be
    // able to close later are opened BEFORE the lock, as in production.
    await pool.query(
      `INSERT INTO tenant_subscriptions (tenant_id, status, trial_ends_at)
       VALUES ($1, 'trial', now() + interval '10 days')`,
      [T_LOCKED],
    );
    // T_LIVE: the live restaurant with a (wrongly) locked row — K3.6 belt.
    await pool.query(
      `INSERT INTO tenant_subscriptions (tenant_id, status, locked_at, lock_reason)
       VALUES ($1, 'locked', now(), 'trial_expired')`,
      [T_LIVE],
    );
    // T_NOROW: no row at all (K3.5).

    ctx.app = buildApp({
      pool: appPool,
      db: appDb,
      accessSecret: ACCESS_SECRET,
      agentSecret: 'test-agent-secret-min-32-chars-please-long',
      tenantId: T_LOCKED, // NOT the gate's live tenant
      webOrigin: 'http://localhost:5173',
      // The routes of the delivery platforms exist only while that door is open (ADR-067 K12.1).
      delivery: { config: { yemeksepeti: null, trendyolGo: null } },
    });

    subscriptionCache.reset();
    const logger = { info: vi.fn(), error: vi.fn() };
    const captureError = vi.fn();
    ctx.logger = logger;
    ctx.captureError = captureError;
    ctx.refresher = startSubscriptionCacheRefresher({
      db: appDb,
      liveTenantId: T_LIVE,
      logger,
      captureError,
      intervalMs: HOUR_MS, // tests drive `refresh()` themselves
    });
    await ctx.refresher.firstLoad;

    // Bills opened while the trial runs.
    const tables = ctx.tables;
    ctx.orderPay = await createDineIn(tables[0] ?? '');
    ctx.orderVoid = await createDineIn(tables[1] ?? '');
    ctx.orderCancel = await createDineIn(tables[2] ?? '');
    ctx.orderPrint = await createDineIn(tables[3] ?? '');
    const partial = await request(ctx.app)
      .post('/payments')
      .set(...auth(T_LOCKED))
      .send({
        orderId: ctx.orderVoid,
        paymentType: 'cash',
        paymentScope: 'partial',
        amountCents: 1000,
        idempotencyKey: randomUUID(),
        operation: 'pay',
      });
    if (partial.status !== 201) throw new Error(`partial pay ${partial.status} ${JSON.stringify(partial.body)}`);
    ctx.paymentToVoid = partial.body.data.payment.id as string;
    const takeaway = await request(ctx.app)
      .post('/orders')
      .set(...auth(T_LOCKED))
      .send({
        type: 'takeaway',
        customerId: CUST_TAKEAWAY,
        plannedPaymentType: 'cash',
        items: [{ productId: PRODUCT[T_LOCKED], quantity: 1 }],
      });
    if (takeaway.status !== 201) throw new Error(`takeaway ${takeaway.status} ${JSON.stringify(takeaway.body)}`);
    ctx.orderTakeaway = takeaway.body.data.id as string;

    // The night sweep locks the trial (PR-3); here the row is set directly and
    // the cache reloaded.
    await lockRow(T_LOCKED);
    await ctx.refresher.refresh();
    expect(subscriptionCache.isLocked(T_LOCKED)).toBe(true);
  });

  afterAll(async () => {
    ctx.refresher?.stop();
    subscriptionCache.reset();
    const db = ctx.db;
    if (db !== undefined) {
      for (const table of CLEANUP_TABLES) {
        await db.deleteFrom(table).where('tenant_id', 'in', TENANTS).execute();
      }
      await db.deleteFrom('tenants').where('id', 'in', TENANTS).execute(); // CASCADE → tenant_subscriptions
      await db.destroy();
    }
    await ctx.appDb?.destroy();
  });

  // ── K3.2: writes refused before the handler ────────────────────────────────

  it('every authenticate-guarded write without allowWhenLocked → 403 SUBSCRIPTION_LOCKED; no row of the tenant changed', async () => {
    const routes = authenticatedWriteRoutes();
    expect(routes.length).toBeGreaterThan(50); // parser health
    expect(routes.filter((r) => r.url === null).map((r) => r.id)).toEqual([]);

    const gated = routes.filter((r) => !/\ballowWhenLocked\b/.test(r.call));
    expect(gated.length).toBe(routes.length - 22);

    const before = await tenantFingerprint(T_LOCKED);
    const wrong: string[] = [];
    for (const r of gated) {
      const res = await request(must('app'))[r.method](r.url ?? '')
        .set(...auth(T_LOCKED))
        .send({});
      if (res.status !== 403 || res.body?.error?.code !== 'SUBSCRIPTION_LOCKED') {
        wrong.push(`${r.id} → ${res.status} ${String(res.body?.error?.code)}`);
      }
    }
    expect(wrong).toEqual([]);
    expect(await tenantFingerprint(T_LOCKED)).toEqual(before);
  });

  it('valid-body writes that WOULD create rows (POST /orders, items, POST /customers) → 403, nothing written', async () => {
    const before = await tenantFingerprint(T_LOCKED);
    const app = must('app');

    const order = await request(app)
      .post('/orders')
      .set(...auth(T_LOCKED))
      .send({ tableId: must('tables')[4], orderType: 'dine_in', items: [{ productId: PRODUCT[T_LOCKED], quantity: 1 }] });
    expect(order.status).toBe(403);
    expect(order.body.error.code).toBe('SUBSCRIPTION_LOCKED');

    const items = await request(app)
      .post(`/orders/${must('orderPrint')}/items`)
      .set(...auth(T_LOCKED))
      .send({ items: [{ productId: PRODUCT[T_LOCKED], quantity: 2 }] });
    expect(items.status).toBe(403);
    expect(items.body.error.code).toBe('SUBSCRIPTION_LOCKED');

    const customer = await request(app).post('/customers').set(...auth(T_LOCKED)).send(validCustomerBody());
    expect(customer.status).toBe(403);
    expect(customer.body.error.code).toBe('SUBSCRIPTION_LOCKED');

    expect(await tenantFingerprint(T_LOCKED)).toEqual(before);
  });

  it('reads stay open while locked (K9-AS4): GET → 200, HEAD → 200', async () => {
    const app = must('app');
    for (const url of ['/orders', '/customers?page=1&limit=50', '/tables', '/settings', '/menu/categories', '/users']) {
      const res = await request(app).get(url).set(...auth(T_LOCKED));
      expect(`${url} ${res.status}`).toBe(`${url} 200`);
    }
    const head = await request(app).head('/orders').set(...auth(T_LOCKED));
    expect(head.status).toBe(200);
  });

  // ── K8.1 ─────────────────────────────────────────────────────────────────

  it('GET /subscription (admin) → own row; locked: lockPending false, daysLeft null', async () => {
    const res = await request(must('app')).get('/subscription').set(...auth(T_LOCKED));
    expect(res.status).toBe(200);
    expect(res.body.data.subscription).toEqual({
      status: 'locked',
      trialEndsAt: expect.any(String),
      paidUntil: null,
      lockPending: false,
      daysLeft: null,
      dataDeletesOn: null,
    });
  });

  it('GET /subscription: no row → subscription null; non-admin → 403 AUTH_FORBIDDEN', async () => {
    const none = await request(must('app')).get('/subscription').set(...auth(T_NOROW));
    expect(none.status).toBe(200);
    expect(none.body.data.subscription).toBeNull();

    const waiter = await request(must('app'))
      .get('/subscription')
      .set('Authorization', `Bearer ${token(T_LOCKED, WAITER_PW, 'waiter')}`);
    expect(waiter.status).toBe(403);
    expect(waiter.body.error.code).toBe('AUTH_FORBIDDEN');
  });

  // ── K3.3 allowlist + SF2 ─────────────────────────────────────────────────

  it('SF2: while locked, takeaway-stage (to delivered) and POST /payments close bills but create no order and leave order_items unchanged', async () => {
    const app = must('app');
    const before = await orderSnapshot(T_LOCKED);

    const out = await request(app)
      .patch(`/orders/${must('orderTakeaway')}/takeaway-stage`)
      .set(...auth(T_LOCKED))
      .send({ stage: 'out_for_delivery' });
    expect(out.status).toBe(200);
    const delivered = await request(app)
      .patch(`/orders/${must('orderTakeaway')}/takeaway-stage`)
      .set(...auth(T_LOCKED))
      .send({ stage: 'delivered' });
    expect(delivered.status).toBe(200);

    const pay = await request(app)
      .post('/payments')
      .set(...auth(T_LOCKED))
      .send({
        orderId: must('orderPay'),
        paymentType: 'cash',
        paymentScope: 'full',
        amountCents: PRICE_CENTS,
        idempotencyKey: randomUUID(),
        operation: 'pay_and_close',
      });
    expect(pay.status).toBe(201);

    expect(await orderSnapshot(T_LOCKED)).toBe(before);
    const statuses = await must('db')
      .selectFrom('orders')
      .select(['id', 'status'])
      .where('id', 'in', [must('orderTakeaway'), must('orderPay')])
      .execute();
    expect(statuses.map((s) => s.status)).toEqual(['paid', 'paid']);
  });

  it('the other allowlisted writes succeed while locked (void, cancel, print-bill, password, user delete, printer revoke, four KVKK routes)', async () => {
    const app = must('app');
    const results: Record<string, number> = {};

    results['POST /payments/:paymentId/void'] = (
      await request(app)
        .post(`/payments/${must('paymentToVoid')}/void`)
        .set(...auth(T_LOCKED))
        .send({ reasonCode: 'wrong_payment_type' })
    ).status;
    results['POST /orders/:id/cancel'] = (
      await request(app)
        .post(`/orders/${must('orderCancel')}/cancel`)
        .set(...auth(T_LOCKED))
        .send({ reason: 'customer_left' })
    ).status;
    results['POST /orders/:id/print-bill'] = (
      await request(app).post(`/orders/${must('orderPrint')}/print-bill`).set(...auth(T_LOCKED)).send({})
    ).status;
    results['PATCH /users/:id/password'] = (
      await request(app)
        .patch(`/users/${WAITER_PW}/password`)
        .set(...auth(T_LOCKED))
        .send({ newPassword: 'yeni-sifre-12345' })
    ).status;
    results['DELETE /users/:id'] = (
      await request(app).delete(`/users/${WAITER_DEL}`).set(...auth(T_LOCKED))
    ).status;
    results['POST /users/:id/two-step/disable'] = (
      await request(app)
        .post(`/users/${ADMIN_TWO_STEP}/two-step/disable`)
        .set(...auth(T_LOCKED))
        .send({ currentPassword: 'gatetestpass123' })
    ).status;
    results['POST /printers/:id/revoke'] = (
      await request(app).post(`/printers/${AGENT_REVOKE}/revoke`).set(...auth(T_LOCKED)).send({ reason: 'stolen_or_lost' })
    ).status;
    results['PATCH /customers/:id'] = (
      await request(app).patch(`/customers/${CUST_EDIT}`).set(...auth(T_LOCKED)).send({ fullName: 'Düzeltilmiş Ad' })
    ).status;
    results['POST /customers/:id/phones'] = (
      await request(app).post(`/customers/${CUST_EDIT}/phones`).set(...auth(T_LOCKED)).send({ rawPhone: '05550009977' })
    ).status;
    results['PATCH /customers/:id/addresses/:addressId'] = (
      await request(app)
        .patch(`/customers/${CUST_EDIT}/addresses/${CUST_EDIT_ADDRESS}`)
        .set(...auth(T_LOCKED))
        .send({ addressLine: 'Düzeltilmiş Sokak 5' })
    ).status;
    results['POST /customers/:id/addresses'] = (
      await request(app)
        .post(`/customers/${CUST_EDIT}/addresses`)
        .set(...auth(T_LOCKED))
        .send({ title: 'İş', addressLine: 'Yeni Sokak 7' })
    ).status;
    results['DELETE /customers/:id/phones/:phoneId'] = (
      await request(app).delete(`/customers/${CUST_EDIT}/phones/${CUST_EDIT_PHONE_2}`).set(...auth(T_LOCKED))
    ).status;
    results['DELETE /customers/:id/addresses/:addressId'] = (
      await request(app).delete(`/customers/${CUST_EDIT}/addresses/${CUST_EDIT_ADDRESS}`).set(...auth(T_LOCKED))
    ).status;
    results['DELETE /customers/bulk'] = (
      await request(app).delete('/customers/bulk').set(...auth(T_LOCKED)).send({ customerIds: [CUST_BULK] })
    ).status;

    const notOk = Object.entries(results).filter(([, status]) => status < 200 || status > 299);
    expect(notOk).toEqual([]);
  });

  it('N-77: PATCH /orders/:id only closes a bill while locked; it does not cancel or carry anything else', async () => {
    const patch = (body: object) =>
      request(must('app')).patch(`/orders/${must('orderPrint')}`).set(...auth(T_LOCKED)).send(body);
    for (const body of [{ status: 'cancelled' }, { status: 'paid', note: 'x' }, {}]) {
      const res = await patch(body);
      expect([res.status, res.body.error.code]).toEqual([403, 'SUBSCRIPTION_LOCKED']);
    }
    // Reaches the handler: refused because the bill is not paid, not because of the lock.
    const close = await patch({ status: 'paid' });
    expect([close.status, close.body.error.code]).toEqual([400, 'PAYMENT_INSUFFICIENT_FOR_CLOSE']);
  });

  // ── K3.7 caller bridge ───────────────────────────────────────────────────

  it('caller bridge: locked tenant → 200 { accepted: false, reason: subscription_locked }, no call log', async () => {
    const key = generateCallerBridgeKey(T_LOCKED);
    // Used just now: the stamp of its use is written once in five minutes and would be a change.
    await must('db').insertInto('caller_bridge_keys').values({ id: randomUUID(), tenant_id: T_LOCKED, key_hash: hashCallerBridgeKey(key), last_used_at: new Date() }).execute();
    const before = await tenantFingerprint(T_LOCKED);
    const res = await request(must('app'))
      .post('/bridge/caller-id/incoming')
      .set('X-Bridge-Token', key)
      .set('X-Tenant-Id', T_LOCKED)
      .send({ rawPhone: '05329998877', receivedAt: new Date().toISOString() });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ accepted: false, reason: 'subscription_locked', callLogId: null });
    expect(await tenantFingerprint(T_LOCKED)).toEqual(before);
  });

  // ── K3.6 live-tenant belt ────────────────────────────────────────────────

  it('TENANT_ID with a locked row → writes allowed; the refresher reported the non-complimentary row', async () => {
    expect(subscriptionCache.statusOf(T_LIVE)).toBe('locked'); // the row IS loaded
    const res = await request(must('app')).post('/customers').set(...auth(T_LIVE)).send(validCustomerBody());
    expect(res.status).toBe(201);
    const messages = must('logger').error.mock.calls.map((c) => String(c[1]));
    expect(messages.some((m) => m.includes('TENANT_ID') && m.includes('locked'))).toBe(true);
  });

  // ── K3.4 / K3.5: no row, no per-request query ────────────────────────────

  it('no row → writes allowed and NO request queries tenant_subscriptions (query counter)', async () => {
    subscriptionQueryCount = 0;
    const app = must('app');
    for (let i = 0; i < 3; i++) {
      const res = await request(app).post('/customers').set(...auth(T_NOROW)).send(validCustomerBody());
      expect(res.status).toBe(201);
    }
    const locked = await request(app).post('/customers').set(...auth(T_LOCKED)).send(validCustomerBody());
    expect(locked.status).toBe(403);
    await request(app).get('/orders').set(...auth(T_LOCKED));
    expect(subscriptionQueryCount).toBe(0);

    // Positive control: the counter does see the gate's one query.
    await must('refresher').refresh();
    expect(subscriptionQueryCount).toBe(1);
  });

  it('sweep hook: markLocked bites at once, without a DB query', async () => {
    subscriptionQueryCount = 0;
    subscriptionCache.markLocked(T_NOROW);
    const res = await request(must('app')).post('/customers').set(...auth(T_NOROW)).send(validCustomerBody());
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('SUBSCRIPTION_LOCKED');
    expect(subscriptionQueryCount).toBe(0);

    // A refresh that starts after the mark follows the DB again (no row → open).
    await must('refresher').refresh();
    expect(subscriptionCache.isLocked(T_NOROW)).toBe(false);
  });

  // ── K3.5 fail-open ───────────────────────────────────────────────────────

  it('refresh error keeps the last known value and logs at most once a minute', async () => {
    // A pool that works for the first load and is then closed under the
    // refresher: every later query rejects, like a DB outage.
    const flakyPool = createAppTenantPool(DB_URL ?? '');
    const flakyDb = createKysely(flakyPool);

    let now = 0;
    const cache = new SubscriptionCache();
    const logger = { info: vi.fn(), error: vi.fn() };
    const captureError = vi.fn();
    const refresher = startSubscriptionCacheRefresher({
      db: flakyDb,
      liveTenantId: null,
      logger,
      captureError,
      cache,
      intervalMs: HOUR_MS,
      now: () => now,
    });
    try {
      await refresher.firstLoad;
      expect(cache.isLocked(T_LOCKED)).toBe(true);
      expect(logger.error).not.toHaveBeenCalled();

      await flakyPool.end();
      now = 1_000;
      await refresher.refresh();
      expect(cache.isLocked(T_LOCKED)).toBe(true); // last known value kept
      expect(logger.error).toHaveBeenCalledTimes(1);
      expect(captureError).toHaveBeenCalledTimes(1);

      now = 1_000 + SUBSCRIPTION_CACHE_ERROR_LOG_INTERVAL_MS - 1;
      await refresher.refresh();
      expect(logger.error).toHaveBeenCalledTimes(1);

      now = 1_000 + SUBSCRIPTION_CACHE_ERROR_LOG_INTERVAL_MS;
      await refresher.refresh();
      expect(logger.error).toHaveBeenCalledTimes(2);
    } finally {
      refresher.stop();
    }
  });

  it('overlapping refreshes share one in-flight query (no stacking on a slow DB)', async () => {
    const pool = createAppTenantPool(DB_URL ?? '');
    const db = createKysely(pool);
    const refresher = startSubscriptionCacheRefresher({
      db,
      liveTenantId: null,
      logger: { info: vi.fn(), error: vi.fn() },
      captureError: vi.fn(),
      cache: new SubscriptionCache(),
      intervalMs: HOUR_MS,
    });
    try {
      await refresher.firstLoad;
      const first = refresher.refresh();
      const second = refresher.refresh();
      expect(second).toBe(first);
      await first;
      // After it settles a new call starts a fresh refresh.
      const third = refresher.refresh();
      expect(third).not.toBe(first);
      await third;
    } finally {
      refresher.stop();
      await db.destroy();
    }
  });

  it('cold start with a DB error → the locked tenant is ALLOWED + logger.error + Sentry (fail-open)', async () => {
    const deadPool = createAppTenantPool(DB_URL ?? '');
    const deadDb = createKysely(deadPool);
    await deadPool.end();

    subscriptionCache.reset(); // process start: nothing loaded
    const logger = { info: vi.fn(), error: vi.fn() };
    const captureError = vi.fn();
    const cold = startSubscriptionCacheRefresher({
      db: deadDb,
      liveTenantId: T_LIVE,
      logger,
      captureError,
      intervalMs: HOUR_MS,
    });
    try {
      await cold.firstLoad;
      expect(subscriptionCache.loaded).toBe(false);
      expect(logger.error).toHaveBeenCalledTimes(1);
      expect(String(logger.error.mock.calls[0]?.[1])).toContain('yüklenemedi');
      expect(captureError).toHaveBeenCalledTimes(1);

      const res = await request(must('app')).post('/customers').set(...auth(T_LOCKED)).send(validCustomerBody());
      expect(res.status).toBe(201);
    } finally {
      cold.stop();
      subscriptionCache.setLiveTenantId(T_LIVE);
      await must('refresher').refresh(); // restore the warm cache for any later test
    }
  });
});
