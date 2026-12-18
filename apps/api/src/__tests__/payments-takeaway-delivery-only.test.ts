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
 * ADR-017 Amendment 4 (audit N-10) — a takeaway order is paid ONLY at
 * delivery. The generic payment paths (`POST /payments` every operation,
 * `PATCH /orders/:id status=paid`) used to flip a takeaway to `paid` without
 * touching `takeaway_stage`; the open-takeaway list, KDS and stage transitions
 * all require `status='open'`, so the order vanished and could never reach
 * "delivered".
 *
 * Proven here (fails without the fix, `pos_test`):
 *   1. pay_and_close on an open takeaway → 409 TAKEAWAY_PAYMENT_AT_DELIVERY_ONLY,
 *      order open, stage unchanged, no payment row.
 *   2. pay (partial) → 409, no payment row.
 *   2b. pay_and_print_close (Hızlı Öde) → 409, no payment row.
 *   3. PATCH /orders/:id status=paid → 409, order open.
 *   4. after the rejections the order is still in the open-takeaway list and
 *      KDS; preparing → out_for_delivery → delivered succeeds with exactly one
 *      payment row = total_cents.
 *   5. dine_in regression: pay_and_close and PATCH status=paid still work.
 */

const DB_URL = process.env['DATABASE_URL'];
const ACCESS_SECRET = 'test-secret-min-32-chars-please-be-long-enough';

const TENANT_ID = randomUUID();
const ADMIN = {
  id: randomUUID(),
  email: `tdo-admin-${randomUUID()}@example.com`,
  username: `tdo-admin-${randomUUID().slice(0, 8)}`,
  password: 'adminpass1234',
};
const CASHIER = {
  id: randomUUID(),
  email: `tdo-cashier-${randomUUID()}@example.com`,
  username: `tdo-cashier-${randomUUID().slice(0, 8)}`,
  password: 'cashierpass1234',
};

const CATEGORY_ID = randomUUID();
const PRODUCT_ID = randomUUID();
const PRODUCT_PRICE_CENTS = 12000;
const CUSTOMER_ID = randomUUID();
const TABLE_A = randomUUID();
const TABLE_B = randomUUID();

interface TestCtx {
  pool: Pool;
  db: Kysely<DB>;
  appDb: Kysely<DB>;
  app: Express;
  adminToken: string;
  cashierToken: string;
}
const ctx: Partial<TestCtx> = {};
let prevBypass: string | undefined;

async function login(email: string, password: string): Promise<string> {
  const res = await request(ctx.app!).post('/auth/login').send({ email, password });
  if (res.status !== 200) {
    throw new Error(`login failed: ${res.status} ${JSON.stringify(res.body)}`);
  }
  return res.body.accessToken as string;
}

async function createTakeaway(): Promise<string> {
  const res = await request(ctx.app!)
    .post('/orders')
    .set('Authorization', `Bearer ${ctx.cashierToken!}`)
    .send({
      type: 'takeaway',
      customerId: CUSTOMER_ID,
      plannedPaymentType: 'cash',
      items: [{ productId: PRODUCT_ID, quantity: 1 }],
    });
  expect(res.status).toBe(201);
  return res.body.data.id as string;
}

async function createDineIn(tableId: string): Promise<string> {
  const res = await request(ctx.app!)
    .post('/orders')
    .set('Authorization', `Bearer ${ctx.cashierToken!}`)
    .send({
      tableId,
      orderType: 'dine_in',
      items: [{ productId: PRODUCT_ID, quantity: 1 }],
    });
  expect(res.status).toBe(201);
  return res.body.data.order.id as string;
}

function postPayment(
  orderId: string,
  operation: 'pay' | 'pay_and_close' | 'pay_and_print_close',
  amountCents: number,
) {
  return request(ctx.app!)
    .post('/payments')
    .set('Authorization', `Bearer ${ctx.cashierToken!}`)
    .send({
      orderId,
      paymentType: 'cash',
      paymentScope: operation === 'pay' ? 'partial' : 'full',
      amountCents,
      idempotencyKey: randomUUID(),
      operation,
    });
}

async function orderRow(orderId: string) {
  return ctx.db!
    .selectFrom('orders')
    .select(['status', 'takeaway_stage', 'total_cents'])
    .where('id', '=', orderId)
    .executeTakeFirstOrThrow();
}

async function paymentAmounts(orderId: string): Promise<number[]> {
  const rows = await ctx.db!
    .selectFrom('payments')
    .select(['amount_cents'])
    .where('order_id', '=', orderId)
    .execute();
  return rows.map((r) => r.amount_cents);
}

describe.skipIf(DB_URL === undefined || DB_URL.length === 0)(
  'Takeaway payment only at delivery (ADR-017 Amd4 / N-10)',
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
        .values({ id: TENANT_ID, name: 'Takeaway Delivery Only', slug: `tdo-${TENANT_ID.slice(0, 8)}` })
        .execute();
      await db.insertInto('tenant_settings').values({ tenant_id: TENANT_ID }).execute();
      await db
        .insertInto('users')
        .values([
          {
            id: ADMIN.id,
            tenant_id: TENANT_ID,
            email: ADMIN.email,
            username: ADMIN.username,
            password_hash: await hashPassword(ADMIN.password),
            role: 'admin',
          },
          {
            id: CASHIER.id,
            tenant_id: TENANT_ID,
            email: CASHIER.email,
            username: CASHIER.username,
            password_hash: await hashPassword(CASHIER.password),
            role: 'cashier',
          },
        ])
        .execute();
      await db
        .insertInto('categories')
        .values({ id: CATEGORY_ID, tenant_id: TENANT_ID, name: 'Pideler', kitchen_print: true })
        .execute();
      await db
        .insertInto('products')
        .values({
          id: PRODUCT_ID,
          tenant_id: TENANT_ID,
          category_id: CATEGORY_ID,
          name: 'Kiymali Pide',
          price_cents: PRODUCT_PRICE_CENTS,
        })
        .execute();
      await db
        .insertInto('customers')
        .values({ id: CUSTOMER_ID, tenant_id: TENANT_ID, full_name: 'Tdo Musteri' })
        .execute();
      await db
        .insertInto('tables')
        .values(
          [TABLE_A, TABLE_B].map((id, i) => ({
            id,
            tenant_id: TENANT_ID,
            code: `T-${i}-${id.slice(0, 4)}`,
            capacity: 4,
          })),
        )
        .execute();

      ctx.adminToken = await login(ADMIN.email, ADMIN.password);
      ctx.cashierToken = await login(CASHIER.email, CASHIER.password);
    });

    afterAll(async () => {
      if (ctx.db !== undefined) {
        const del = (
          t:
            | 'refresh_tokens'
            | 'payment_items'
            | 'payments'
            | 'print_jobs'
            | 'order_item_batches'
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
        await del('payment_items');
        await del('payments');
        await del('print_jobs');
        await del('order_item_batches');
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

    it('1. pay_and_close on an open takeaway → 409, order open, stage unchanged, no payment', async () => {
      const orderId = await createTakeaway();
      const res = await postPayment(orderId, 'pay_and_close', PRODUCT_PRICE_CENTS);
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('TAKEAWAY_PAYMENT_AT_DELIVERY_ONLY');
      const row = await orderRow(orderId);
      expect(row.status).toBe('open');
      expect(row.takeaway_stage).toBe('preparing');
      expect(await paymentAmounts(orderId)).toEqual([]);
    });

    it('2. pay (partial) on a takeaway → 409, no payment row', async () => {
      const orderId = await createTakeaway();
      const res = await postPayment(orderId, 'pay', 5000);
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('TAKEAWAY_PAYMENT_AT_DELIVERY_ONLY');
      expect(await paymentAmounts(orderId)).toEqual([]);
    });

    it('2b. pay_and_print_close (quick pay) on a takeaway → 409, no payment row', async () => {
      const orderId = await createTakeaway();
      const res = await postPayment(orderId, 'pay_and_print_close', PRODUCT_PRICE_CENTS);
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('TAKEAWAY_PAYMENT_AT_DELIVERY_ONLY');
      expect(await paymentAmounts(orderId)).toEqual([]);
    });

    it('3. PATCH /orders/:id status=paid on a takeaway → 409, order open', async () => {
      const orderId = await createTakeaway();
      const res = await request(ctx.app!)
        .patch(`/orders/${orderId}`)
        .set('Authorization', `Bearer ${ctx.adminToken!}`)
        .send({ status: 'paid' });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('TAKEAWAY_PAYMENT_AT_DELIVERY_ONLY');
      expect((await orderRow(orderId)).status).toBe('open');
    });

    it('4. after rejection the order stays in list + KDS and delivery collects exactly total_cents', async () => {
      const orderId = await createTakeaway();
      expect((await postPayment(orderId, 'pay_and_close', PRODUCT_PRICE_CENTS)).status).toBe(409);
      expect((await postPayment(orderId, 'pay', 1000)).status).toBe(409);

      const list = await request(ctx.app!)
        .get('/orders?type=takeaway&status=open')
        .set('Authorization', `Bearer ${ctx.cashierToken!}`);
      expect(list.status).toBe(200);
      expect((list.body.data as Array<{ id: string }>).map((o) => o.id)).toContain(orderId);

      const kds = await request(ctx.app!)
        .get('/kds/orders')
        .set('Authorization', `Bearer ${ctx.cashierToken!}`);
      expect(kds.status).toBe(200);
      expect(
        (kds.body.data.orders as Array<{ id: string }>).map((o) => o.id),
      ).toContain(orderId);

      for (const stage of ['out_for_delivery', 'delivered'] as const) {
        const r = await request(ctx.app!)
          .patch(`/orders/${orderId}/takeaway-stage`)
          .set('Authorization', `Bearer ${ctx.cashierToken!}`)
          .send({ stage });
        expect(r.status).toBe(200);
      }
      const row = await orderRow(orderId);
      expect(row.status).toBe('paid');
      expect(row.takeaway_stage).toBe('delivered');
      expect(await paymentAmounts(orderId)).toEqual([row.total_cents]);
    });

    it('5. dine_in regression: pay_and_close and PATCH status=paid still close the order', async () => {
      const quick = await createDineIn(TABLE_A);
      const paid = await postPayment(quick, 'pay_and_close', PRODUCT_PRICE_CENTS);
      expect(paid.status).toBe(201);
      expect((await orderRow(quick)).status).toBe('paid');

      const modB = await createDineIn(TABLE_B);
      expect((await postPayment(modB, 'pay', PRODUCT_PRICE_CENTS)).status).toBe(201);
      const close = await request(ctx.app!)
        .patch(`/orders/${modB}`)
        .set('Authorization', `Bearer ${ctx.adminToken!}`)
        .send({ status: 'paid' });
      expect(close.status).toBe(200);
      expect((await orderRow(modB)).status).toBe('paid');
    });
  },
);
