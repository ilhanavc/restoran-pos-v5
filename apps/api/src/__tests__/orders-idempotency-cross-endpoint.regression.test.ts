import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createPool, createKysely, type DB } from '@restoran-pos/db';
import type { Kysely } from 'kysely';
import type { Pool } from 'pg';
import type { Express } from 'express';
import { buildApp } from '../app';
import { createAppTenantPool } from './helpers/appTenantPool';
import { hashPassword } from '../auth/password';

/**
 * ADR-013 Amendment 7 (audit N-03) — one idempotency key writes items AT MOST
 * ONCE, whichever endpoint (create / addItems) the attempt lands on.
 *
 * Amendment 1 looked the key up in two places: create in
 * `orders.idempotency_key`, addItems in `order_item_batches.batch_key`. A web
 * retry that switched endpoints (create succeeded, response lost, the table
 * refetch now shows an open order → addItems with the SAME key) re-added the
 * whole cart and queued a second kitchen ticket.
 *
 * Proven here (fails without the fix, `pos_test`):
 *   1. create(K) → addItems(K): one item set, total unchanged, 200 replayed,
 *      kitchen jobs stay 1.
 *   2. reverse (K3): addItems(K) → order closed → create(K) on the same table:
 *      no new order, replayed, no kitchen job.
 *   3. parallel create(K) ×2: one order, one item set, one kitchen job, no 500.
 *   4. takeaway create(K) → addItems(K): replayed, items not re-added.
 *   5. regression: keyless create writes no marker (legacy unchanged).
 */

const DB_URL = process.env['DATABASE_URL'];
const ACCESS_SECRET = 'test-secret-min-32-chars-please-be-long-enough';

const TENANT_ID = randomUUID();
const ADMIN_ID = randomUUID();
const ADMIN_EMAIL = `xe-admin-${randomUUID()}@example.com`;
const ADMIN_PASSWORD = 'adminpass1234';
const ADMIN_USERNAME = `xe-admin-${randomUUID().slice(0, 8)}`;

const CATEGORY_ID = randomUUID();
const PRODUCT_ID = randomUUID();
const PRODUCT_PRICE_CENTS = 5000;
const CUSTOMER_ID = randomUUID();

const TABLE_1 = randomUUID(); // create → addItems
const TABLE_2 = randomUUID(); // reverse direction
const TABLE_3 = randomUUID(); // parallel create
const TABLE_5 = randomUUID(); // keyless legacy
const TABLE_6 = randomUUID(); // N-87: closed before the retry
const TABLE_7 = randomUUID(); // N-87: product switched off before the retry

interface TestCtx {
  pool: Pool;
  db: Kysely<DB>;
  appDb: Kysely<DB>;
  app: Express;
  adminToken: string;
}

const ctx: Partial<TestCtx> = {};
let prevBypass: string | undefined;

function postCreate(body: Record<string, unknown>) {
  return request(ctx.app!)
    .post('/orders')
    .set('Authorization', `Bearer ${ctx.adminToken}`)
    .send(body);
}

function postAddItems(orderId: string, body: Record<string, unknown>) {
  return request(ctx.app!)
    .post(`/orders/${orderId}/items`)
    .set('Authorization', `Bearer ${ctx.adminToken}`)
    .send(body);
}

const oneItem = () => [{ productId: PRODUCT_ID, quantity: 1 }];

/** Kitchen tickets of one order (`print_jobs` has no order_id column). */
async function kitchenJobsOf(orderId: string): Promise<number> {
  const rows = await ctx.db!
    .selectFrom('print_jobs')
    .select(['payload'])
    .where('tenant_id', '=', TENANT_ID)
    .execute();
  let kitchen = 0;
  for (const row of rows) {
    const payload = row.payload as {
      kind?: string;
      meta?: { orderId?: string; variant?: string };
    };
    if (payload.meta?.orderId !== orderId) continue;
    if (payload.kind === 'kitchen') kitchen += 1;
  }
  return kitchen;
}

async function countAllPrintJobs(): Promise<number> {
  const row = await ctx.db!
    .selectFrom('print_jobs')
    .select((eb) => eb.fn.countAll<string>().as('c'))
    .where('tenant_id', '=', TENANT_ID)
    .executeTakeFirstOrThrow();
  return Number(row.c);
}

async function countItems(orderId: string): Promise<number> {
  const row = await ctx.db!
    .selectFrom('order_items')
    .select((eb) => eb.fn.countAll<string>().as('c'))
    .where('tenant_id', '=', TENANT_ID)
    .where('order_id', '=', orderId)
    .executeTakeFirstOrThrow();
  return Number(row.c);
}

async function orderTotal(orderId: string): Promise<number> {
  const row = await ctx.db!
    .selectFrom('orders')
    .select(['total_cents'])
    .where('id', '=', orderId)
    .executeTakeFirstOrThrow();
  return row.total_cents;
}

async function ordersOnTable(tableId: string): Promise<number> {
  const row = await ctx.db!
    .selectFrom('orders')
    .select((eb) => eb.fn.countAll<string>().as('c'))
    .where('tenant_id', '=', TENANT_ID)
    .where('table_id', '=', tableId)
    .executeTakeFirstOrThrow();
  return Number(row.c);
}

async function countBatches(key: string): Promise<number> {
  const row = await ctx.db!
    .selectFrom('order_item_batches')
    .select((eb) => eb.fn.countAll<string>().as('c'))
    .where('tenant_id', '=', TENANT_ID)
    .where('batch_key', '=', key)
    .executeTakeFirstOrThrow();
  return Number(row.c);
}

describe.skipIf(DB_URL === undefined || DB_URL.length === 0)(
  'Orders idempotency across endpoints (ADR-013 Amd7 / N-03)',
  () => {
    beforeAll(async () => {
      prevBypass = process.env['E2E_BYPASS_LOGIN_LIMIT'];
      process.env['E2E_BYPASS_LOGIN_LIMIT'] = '1';
      const pool = createPool({ connectionString: DB_URL ?? '' });
      const db = createKysely(pool);
      ctx.pool = pool;
      ctx.db = db;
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
        .values({
          id: TENANT_ID,
          name: 'Test Tenant Cross Endpoint',
          slug: `test-xe-${TENANT_ID.slice(0, 8)}`,
        })
        .execute();
      await db.insertInto('tenant_settings').values({ tenant_id: TENANT_ID }).execute();
      await db
        .insertInto('users')
        .values({
          id: ADMIN_ID,
          tenant_id: TENANT_ID,
          email: ADMIN_EMAIL,
          username: ADMIN_USERNAME,
          password_hash: await hashPassword(ADMIN_PASSWORD),
          role: 'admin',
        })
        .execute();
      // kitchen_print DEFAULT TRUE → every item queues a kitchen ticket.
      await db
        .insertInto('categories')
        .values({ id: CATEGORY_ID, tenant_id: TENANT_ID, name: 'Test Kategori' })
        .execute();
      await db
        .insertInto('products')
        .values({
          id: PRODUCT_ID,
          tenant_id: TENANT_ID,
          category_id: CATEGORY_ID,
          name: 'Test Urun',
          price_cents: PRODUCT_PRICE_CENTS,
        })
        .execute();
      await db
        .insertInto('customers')
        .values({ id: CUSTOMER_ID, tenant_id: TENANT_ID, full_name: 'Xe Musteri' })
        .execute();
      await db
        .insertInto('tables')
        .values(
          [TABLE_1, TABLE_2, TABLE_3, TABLE_5, TABLE_6, TABLE_7].map((id, i) => ({
            id,
            tenant_id: TENANT_ID,
            code: `X-${i}-${id.slice(0, 4)}`,
            capacity: 4,
          })),
        )
        .execute();

      const login = await request(ctx.app)
        .post('/auth/login')
        .send({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD });
      if (login.status !== 200) {
        throw new Error(`login failed: ${login.status} ${JSON.stringify(login.body)}`);
      }
      ctx.adminToken = login.body.accessToken as string;
    });

    afterAll(async () => {
      if (ctx.db !== undefined) {
        const del = (
          t:
            | 'refresh_tokens'
            | 'order_item_batches'
            | 'print_jobs'
            | 'order_items'
            | 'orders'
            | 'order_no_counters'
            | 'audit_logs'
            | 'customers'
            | 'tables'
            | 'users'
            | 'products'
            | 'categories'
            | 'tenant_settings',
        ) => ctx.db!.deleteFrom(t).where('tenant_id', '=', TENANT_ID).execute();
        await del('refresh_tokens');
        await del('order_item_batches');
        await del('print_jobs');
        await del('order_items');
        await del('orders');
        await del('order_no_counters');
        await del('audit_logs');
        await del('customers');
        await del('tables');
        await del('users');
        await del('products');
        await del('categories');
        await del('tenant_settings');
        await ctx.db.deleteFrom('tenants').where('id', '=', TENANT_ID).execute();
        await ctx.db.destroy();
        if (ctx.appDb !== undefined) await ctx.appDb.destroy();
      }
      if (prevBypass === undefined) {
        delete process.env['E2E_BYPASS_LOGIN_LIMIT'];
      } else {
        process.env['E2E_BYPASS_LOGIN_LIMIT'] = prevBypass;
      }
    });

    it('1. create(K) → response lost → addItems(K): items written once, replayed, one kitchen ticket', async () => {
      const key = randomUUID();
      const created = await postCreate({
        tableId: TABLE_1,
        orderType: 'dine_in',
        items: oneItem(),
        idempotencyKey: key,
      });
      expect(created.status).toBe(201);
      const orderId = created.body.data.order.id as string;
      const itemsAfterCreate = await countItems(orderId);
      const totalAfterCreate = await orderTotal(orderId);
      expect(await kitchenJobsOf(orderId)).toBe(1);

      // Web retry: table refetch shows the open order → addItems, SAME key.
      const retry = await postAddItems(orderId, { items: oneItem(), batchKey: key });
      expect(retry.status).toBe(200);
      expect(retry.body.data.replayed).toBe(true);
      expect(retry.body.data.order.id).toBe(orderId);

      expect(await countItems(orderId)).toBe(itemsAfterCreate);
      expect(await orderTotal(orderId)).toBe(totalAfterCreate);
      expect(await kitchenJobsOf(orderId)).toBe(1);
      expect(await countBatches(key)).toBe(1);
    });

    it('2. reverse (K3): addItems(K) → order closed → create(K) on same table: no new order, replayed', async () => {
      const base = await postCreate({ tableId: TABLE_2, orderType: 'dine_in', items: oneItem() });
      expect(base.status).toBe(201);
      const orderId = base.body.data.order.id as string;

      const key = randomUUID();
      const add = await postAddItems(orderId, { items: oneItem(), batchKey: key });
      expect(add.status).toBe(200);
      expect(add.body.data.replayed).toBeFalsy();

      const cancel = await request(ctx.app!)
        .post(`/orders/${orderId}/cancel`)
        .set('Authorization', `Bearer ${ctx.adminToken}`)
        .send({});
      expect(cancel.status).toBe(200);
      const jobsBefore = await countAllPrintJobs();

      // Second attempt saw an empty table and went to create — SAME key.
      const retry = await postCreate({
        tableId: TABLE_2,
        orderType: 'dine_in',
        items: oneItem(),
        idempotencyKey: key,
      });
      expect(retry.status).toBe(200);
      expect(retry.body.data.replayed).toBe(true);
      expect(retry.body.data.order.id).toBe(orderId);
      expect(await ordersOnTable(TABLE_2)).toBe(1);
      expect(await countAllPrintJobs()).toBe(jobsBefore);
    });

    it('3. parallel create(K) ×2 → one order, one item set, one kitchen ticket, no 500', async () => {
      const key = randomUUID();
      const body = { tableId: TABLE_3, orderType: 'dine_in', items: oneItem(), idempotencyKey: key };
      const [r1, r2] = await Promise.all([postCreate(body), postCreate(body)]);
      expect([r1.status, r2.status].sort()).toEqual([200, 201]);
      const orderId = r1.body.data.order.id as string;
      expect(r2.body.data.order.id).toBe(orderId);
      expect(await ordersOnTable(TABLE_3)).toBe(1);
      expect(await countItems(orderId)).toBe(1);
      expect(await kitchenJobsOf(orderId)).toBe(1);
      expect(await countBatches(key)).toBe(1);
    });

    it('4. takeaway create(K) → addItems(K): replayed, items not re-added, one kitchen ticket', async () => {
      const key = randomUUID();
      const created = await postCreate({
        type: 'takeaway',
        customerId: CUSTOMER_ID,
        plannedPaymentType: 'cash',
        items: oneItem(),
        idempotencyKey: key,
      });
      expect(created.status).toBe(201);
      const orderId = created.body.data.id as string;
      const itemsAfterCreate = await countItems(orderId);

      const retry = await postAddItems(orderId, { items: oneItem(), batchKey: key });
      expect(retry.status).toBe(200);
      expect(retry.body.data.replayed).toBe(true);
      expect(await countItems(orderId)).toBe(itemsAfterCreate);
      expect(await kitchenJobsOf(orderId)).toBe(1);
      expect(await countBatches(key)).toBe(1);
    });

    it('5. regression: keyless (legacy) create writes no batch marker', async () => {
      const created = await postCreate({ tableId: TABLE_5, orderType: 'dine_in', items: oneItem() });
      expect(created.status).toBe(201);
      const orderId = created.body.data.order.id as string;
      const row = await ctx.db!
        .selectFrom('order_item_batches')
        .select((eb) => eb.fn.countAll<string>().as('c'))
        .where('order_id', '=', orderId)
        .executeTakeFirstOrThrow();
      expect(Number(row.c)).toBe(0);
    });

    // Audit N-87 — the first attempt was written, its response was lost, and
    // the world changed before the retry. The retry must still say "done".
    it('6. addItems(K) → order closed → addItems(K): 200 replayed; a NEW key is still refused', async () => {
      const base = await postCreate({ tableId: TABLE_6, orderType: 'dine_in', items: oneItem() });
      const orderId = base.body.data.order.id as string;
      const key = randomUUID();
      const add = await postAddItems(orderId, { items: oneItem(), batchKey: key });
      expect(add.status).toBe(200);
      const itemsBefore = await countItems(orderId);
      const cancel = await request(ctx.app!)
        .post(`/orders/${orderId}/cancel`)
        .set('Authorization', `Bearer ${ctx.adminToken}`)
        .send({});
      expect(cancel.status).toBe(200);
      const jobsBefore = await countAllPrintJobs();

      const retry = await postAddItems(orderId, { items: oneItem(), batchKey: key });
      expect(retry.status).toBe(200);
      expect(retry.body.data.replayed).toBe(true);
      expect(await countItems(orderId)).toBe(itemsBefore);
      expect(await countAllPrintJobs()).toBe(jobsBefore);

      const fresh = await postAddItems(orderId, { items: oneItem(), batchKey: randomUUID() });
      expect(fresh.status).toBe(409);
    });

    it('7. product switched off before the retry: create, addItems and takeaway replay', async () => {
      const createKey = randomUUID();
      const addKey = randomUUID();
      const takeawayKey = randomUUID();
      const createBody = {
        tableId: TABLE_7,
        orderType: 'dine_in',
        items: oneItem(),
        idempotencyKey: createKey,
      };
      const takeawayBody = {
        type: 'takeaway',
        customerId: CUSTOMER_ID,
        plannedPaymentType: 'cash',
        items: oneItem(),
        idempotencyKey: takeawayKey,
      };
      const created = await postCreate(createBody);
      const orderId = created.body.data.order.id as string;
      await postAddItems(orderId, { items: oneItem(), batchKey: addKey });
      const takeaway = await postCreate(takeawayBody);
      expect(takeaway.status).toBe(201);
      const itemsBefore = await countItems(orderId);
      const jobsBefore = await countAllPrintJobs();

      const setActive = (is_active: boolean) =>
        ctx.db!.updateTable('products').set({ is_active }).where('id', '=', PRODUCT_ID).execute();
      await setActive(false);
      try {
        const retryCreate = await postCreate(createBody);
        expect(retryCreate.status).toBe(200);
        expect(retryCreate.body.data.order.id).toBe(orderId);

        const retryAdd = await postAddItems(orderId, { items: oneItem(), batchKey: addKey });
        expect(retryAdd.status).toBe(200);
        expect(retryAdd.body.data.replayed).toBe(true);

        const retryTakeaway = await postCreate(takeawayBody);
        expect(retryTakeaway.status).toBe(200);
        expect(retryTakeaway.body.data.id).toBe(takeaway.body.data.id);

        // A new attempt with that product is still refused.
        const fresh = await postAddItems(orderId, { items: oneItem(), batchKey: randomUUID() });
        expect(fresh.status).toBeGreaterThanOrEqual(400);
      } finally {
        await setActive(true);
      }
      expect(await countItems(orderId)).toBe(itemsBefore);
      expect(await countAllPrintJobs()).toBe(jobsBefore);
    });
  },
);
