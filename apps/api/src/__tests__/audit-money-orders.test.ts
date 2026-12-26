import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type { Pool, PoolClient } from 'pg';
import type { Kysely } from 'kysely';
import jwt from 'jsonwebtoken';
import { createPool, createKysely, type DB } from '@restoran-pos/db';
import type * as BillReceipt from '../print/templates/bill-receipt.js';
import { createAppTenantPool } from './helpers/appTenantPool';
import { hashPassword } from '../auth/password';

process.env['E2E_BYPASS_REPORTS_LIMIT'] = '1';
process.env['E2E_BYPASS_LOGIN_LIMIT'] = '1';

const bill = vi.hoisted(() => ({ render: vi.fn() }));
vi.mock('../print/templates/bill-receipt.js', async (importOriginal) => {
  const actual = await importOriginal<typeof BillReceipt>();
  bill.render.mockImplementation(actual.renderBillReceipt);
  return { ...actual, renderBillReceipt: bill.render };
});

const { buildApp } = await import('../app');

/**
 * Independent audit, money & order findings (N-01, N-02, N-04, N-07, N-08,
 * N-09, N-11, N-12, N-16, N-42, N-55). One tenant, one fresh table per test.
 */
const DB_URL = process.env['DATABASE_URL'];
const SKIP = DB_URL === undefined || DB_URL.length === 0;
const TENANT = randomUUID();
const CAT = randomUUID();
const PIDE = randomUUID();
const AYRAN = randomUUID();
const LARGE = randomUUID();
const AGENT = randomUUID();
const AGENT_SECRET = 'test-agent-secret-min-32-chars-please-long';
const PASSWORD = 'adminpass1234';

interface Item {
  id: string;
  unit_price_cents: number;
  total_cents: number;
  status: string;
}

describe.skipIf(SKIP)('audit: money and orders', () => {
  let pool: Pool;
  let db: Kysely<DB>;
  let appDb: Kysely<DB>;
  let app: Express;
  let token: string;
  let tableId: string;
  let tableNo = 0;

  const auth = (r: request.Test): request.Test => r.set('Authorization', `Bearer ${token}`);

  async function newTable(): Promise<string> {
    tableNo += 1;
    const id = randomUUID();
    await db
      .insertInto('tables')
      .values({ id, tenant_id: TENANT, code: `A${String(tableNo)}`, capacity: 4 })
      .execute();
    return id;
  }

  async function open(
    table: string,
    items: { productId: string; quantity: number; variantId?: string }[],
  ): Promise<{ id: string; items: Item[] }> {
    const res = await auth(request(app).post('/orders')).send({
      tableId: table,
      orderType: 'dine_in',
      items,
    });
    expect(res.status).toBe(201);
    return { id: res.body.data.order.id as string, items: res.body.data.items as Item[] };
  }

  const pay = (body: Record<string, unknown>): request.Test =>
    auth(request(app).post('/payments')).send({
      paymentType: 'cash',
      paymentScope: 'full',
      operation: 'pay',
      idempotencyKey: randomUUID(),
      ...body,
    });

  const patchItem = (orderId: string, itemId: string, body: object): request.Test =>
    auth(request(app).patch(`/orders/${orderId}/items/${itemId}`)).send(body);

  beforeAll(async () => {
    pool = createPool({ connectionString: DB_URL! });
    db = createKysely(pool);
    const appPool = createAppTenantPool(DB_URL!);
    appDb = createKysely(appPool);
    app = buildApp({
      pool: appPool,
      db: appDb,
      accessSecret: 'test-secret-min-32-chars-please-be-long-enough',
      agentSecret: AGENT_SECRET,
      tenantId: TENANT,
      webOrigin: 'http://localhost:5173',
    });
    const slug = `aud-${TENANT.slice(0, 8)}`;
    await db.insertInto('tenants').values({ id: TENANT, name: 'Audit', slug }).execute();
    await db.insertInto('tenant_settings').values({ tenant_id: TENANT }).execute();
    await db
      .insertInto('users')
      .values({
        id: randomUUID(),
        tenant_id: TENANT,
        email: `${slug}@example.com`,
        username: slug,
        password_hash: await hashPassword(PASSWORD),
        role: 'admin',
      })
      .execute();
    const login = await request(app)
      .post('/auth/login')
      .send({ email: `${slug}@example.com`, password: PASSWORD });
    token = login.body.accessToken as string;
    await db
      .insertInto('categories')
      .values({ id: CAT, tenant_id: TENANT, name: 'Pideler', kitchen_print: true })
      .execute();
    await db
      .insertInto('products')
      .values([
        { id: PIDE, tenant_id: TENANT, category_id: CAT, name: 'Pide', price_cents: 1000 },
        { id: AYRAN, tenant_id: TENANT, category_id: CAT, name: 'Ayran', price_cents: 200 },
      ])
      .execute();
    await db
      .insertInto('product_variants')
      .values({
        id: LARGE,
        tenant_id: TENANT,
        product_id: PIDE,
        name: 'Bir buçuk',
        price_delta_cents: 500,
      })
      .execute();
    await db
      .insertInto('agents')
      .values({
        id: AGENT,
        tenant_id: TENANT,
        device_fingerprint: `aud-${AGENT.slice(0, 8)}`,
        api_key_hash: 'x',
      })
      .execute();
  });

  beforeEach(async () => {
    tableId = await newTable();
    await db.deleteFrom('print_jobs').where('tenant_id', '=', TENANT).execute();
    bill.render.mockClear();
  });

  afterAll(async () => {
    if (db === undefined) return;
    for (const t of [
      'audit_logs',
      'print_jobs',
      'agents',
      'payment_items',
      'payments',
      'order_item_attributes',
      'order_item_batches',
      'order_items',
      'orders',
      'order_no_counters',
      'tables',
      'product_variants',
      'products',
      'categories',
      'refresh_tokens',
      'users',
      'tenant_settings',
    ] as const) {
      await db.deleteFrom(t).where('tenant_id', '=', TENANT).execute();
    }
    await db.deleteFrom('tenants').where('id', '=', TENANT).execute();
    await pool.end();
    await appDb.destroy();
  });

  it('N-07: removing the portion also removes its price difference', async () => {
    const o = await open(tableId, [{ productId: PIDE, quantity: 2, variantId: LARGE }]);
    expect(o.items[0]!.unit_price_cents).toBe(1500);
    const res = await patchItem(o.id, o.items[0]!.id, { variantId: null });
    expect(res.status).toBe(200);
    expect(res.body.data.items[0].unit_price_cents).toBe(1000);
    expect(res.body.data.order.total_cents).toBe(2000);
  });

  describe('N-01: split payment', () => {
    it('the amount must equal the chosen items', async () => {
      const o = await open(tableId, [{ productId: PIDE, quantity: 2 }]);
      const body = {
        orderId: o.id,
        paymentScope: 'item',
        itemAllocations: [{ orderItemId: o.items[0]!.id, quantity: 1 }],
      };
      const wrong = await pay({ ...body, amountCents: 900 });
      expect([wrong.status, wrong.body.error.code]).toEqual([409, 'PAYMENT_ITEMS_MISMATCH']);
      expect((await pay({ ...body, amountCents: 1000 })).status).toBe(201);
    });

    it('a cancelled item cannot be paid', async () => {
      const o = await open(tableId, [
        { productId: PIDE, quantity: 1 },
        { productId: AYRAN, quantity: 5 },
      ]);
      const pide = o.items.find((i) => i.unit_price_cents === 1000)!;
      expect((await patchItem(o.id, pide.id, { status: 'cancelled' })).status).toBe(200);
      const res = await pay({
        orderId: o.id,
        paymentScope: 'item',
        amountCents: 1000,
        itemAllocations: [{ orderItemId: pide.id, quantity: 1 }],
      });
      expect([res.status, res.body.error.code]).toEqual([404, 'ORDER_ITEM_NOT_FOUND']);
    });

    it('a paid item cannot be cancelled or re-priced; the unpaid rest can be reduced', async () => {
      const o = await open(tableId, [
        { productId: PIDE, quantity: 3 },
        { productId: AYRAN, quantity: 20 },
      ]);
      const pide = o.items.find((i) => i.unit_price_cents === 1000)!;
      await pay({
        orderId: o.id,
        paymentScope: 'item',
        amountCents: 1000,
        itemAllocations: [{ orderItemId: pide.id, quantity: 1 }],
      });
      for (const body of [{ status: 'cancelled' }, { unitPriceCents: 900 }, { isComped: true }]) {
        const res = await patchItem(o.id, pide.id, body);
        expect([res.status, res.body.error.code]).toEqual([409, 'ORDER_TOTAL_BELOW_PAID']);
      }
      expect((await patchItem(o.id, pide.id, { quantity: 1 })).status).toBe(200);
    });
  });

  it('N-01: the legacy orderItemIds form still pays the whole line', async () => {
    const o = await open(tableId, [{ productId: PIDE, quantity: 2 }]);
    const res = await pay({
      orderId: o.id,
      paymentScope: 'item',
      amountCents: 2000,
      orderItemIds: [o.items[0]!.id],
    });
    expect(res.status).toBe(201);
  });

  it('N-02: one key belongs to one payment', async () => {
    const o = await open(tableId, [{ productId: PIDE, quantity: 2 }]);
    const idempotencyKey = randomUUID();
    expect((await pay({ orderId: o.id, amountCents: 500, idempotencyKey })).status).toBe(201);
    const same = await pay({ orderId: o.id, amountCents: 500, idempotencyKey });
    expect([same.status, same.body.data.replay]).toEqual([200, true]);
    const other = await pay({ orderId: o.id, amountCents: 700, idempotencyKey });
    expect([other.status, other.body.error.code]).toEqual([409, 'IDEMPOTENCY_KEY_REUSED']);
  });

  it('a payment that was taken back is not replayed as paid', async () => {
    const o = await open(tableId, [{ productId: PIDE, quantity: 2 }]);
    const idempotencyKey = randomUUID();
    const first = await pay({ orderId: o.id, amountCents: 500, idempotencyKey });
    await auth(request(app).post(`/payments/${first.body.data.payment.id as string}/void`))
      .send({ reasonCode: 'wrong_amount' })
      .expect(200);
    const again = await pay({ orderId: o.id, amountCents: 500, idempotencyKey });
    expect([again.status, again.body.error?.code]).toEqual([409, 'PAYMENT_REPLAY_VOIDED']);
    // A new key is a new payment.
    expect((await pay({ orderId: o.id, amountCents: 500 })).status).toBe(201);
  });

  it('N-04: the change does not include the tip', async () => {
    const o = await open(tableId, [{ productId: PIDE, quantity: 1 }]);
    const res = await pay({
      orderId: o.id,
      amountCents: 1000,
      cashReceivedCents: 1500,
      tipAmountCents: 200,
    });
    expect(res.body.data.payment.change_amount_cents).toBe(300);
  });

  it('N-08: a comped item costs 0 on the bill and in the sales reports', async () => {
    const o = await open(tableId, [
      { productId: PIDE, quantity: 1 },
      { productId: AYRAN, quantity: 1 },
    ]);
    const ayran = o.items.find((i) => i.unit_price_cents === 200)!;
    await patchItem(o.id, ayran.id, { isComped: true });
    await auth(request(app).post(`/orders/${o.id}/print-bill`)).send({});
    const input = bill.render.mock.calls[0]![0] as {
      items: { name: string; lineTotalCents: number }[];
      totalCents: number;
    };
    // Both items share one timestamp, so their order is not part of the claim.
    expect(Object.fromEntries(input.items.map((i) => [i.name, i.lineTotalCents]))).toEqual({
      Pide: 1000,
      'Ayran (İKRAM)': 0,
    });
    expect(input.totalCents).toBe(1000);

    const before = await topRevenue();
    await pay({ orderId: o.id, amountCents: 1000, operation: 'pay_and_close' });
    expect((await topRevenue()) - before).toBe(1000);
  });

  async function topRevenue(): Promise<number> {
    const res = await auth(request(app).get('/reports/category-sales?range=today'));
    return (res.body.data.categories as { revenueCents: number }[]).reduce(
      (s, c) => s + c.revenueCents,
      0,
    );
  }

  it('N-09: a merged order is closed for new items and payments and is not counted as open', async () => {
    const other = await newTable();
    const source = await open(tableId, [{ productId: PIDE, quantity: 1 }]);
    await open(other, [{ productId: AYRAN, quantity: 1 }]);
    const openCount = async (): Promise<number> =>
      (await auth(request(app).get('/reports/kpi/order-count'))).body.data.byStatus.open as number;
    const before = await openCount();
    const merge = await auth(request(app).post(`/orders/${source.id}/merge`)).send({
      targetTableId: other,
    });
    expect(merge.status).toBe(200);
    expect(await openCount()).toBe(before - 1);

    const add = await auth(request(app).post(`/orders/${source.id}/items`)).send({
      items: [{ productId: PIDE, quantity: 1 }],
    });
    expect([add.status, add.body.error.code]).toEqual([409, 'ORDER_INVARIANT_VIOLATED']);
    const close = await auth(request(app).patch(`/orders/${source.id}`)).send({ status: 'paid' });
    expect(close.status).toBe(409);
  });

  /** Runs `during` while a request waits for the row locks held by this connection. */
  async function race(
    lock: (c: PoolClient) => Promise<unknown>,
    send: () => request.Test,
  ): Promise<request.Response> {
    const c: PoolClient = await pool.connect();
    try {
      await c.query('BEGIN');
      await lock(c);
      const pending = send().then((r) => r);
      for (let i = 0; i < 100; i += 1) {
        const w = await pool.query(
          `SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
             AND wait_event_type = 'Lock' AND $1 = ANY(pg_blocking_pids(pid))`,
          [(c as unknown as { processID: number }).processID],
        );
        if (w.rowCount !== 0) break;
        if (i === 99) throw new Error('the request never waited for the lock');
        await new Promise((r) => setTimeout(r, 30));
      }
      await c.query('COMMIT');
      return await pending;
    } finally {
      c.release();
    }
  }

  it('N-11: the target order moved to another table meanwhile → no merge', async () => {
    const other = await newTable();
    const third = await newTable();
    const source = await open(tableId, [{ productId: PIDE, quantity: 1 }]);
    const target = await open(other, [{ productId: AYRAN, quantity: 1 }]);
    const res = await race(
      (c) => c.query('UPDATE orders SET table_id = $1 WHERE id = $2', [third, target.id]),
      () => auth(request(app).post(`/orders/${source.id}/merge`)).send({ targetTableId: other }),
    );
    expect([res.status, res.body.error.code]).toEqual([409, 'MERGE_TARGET_NOT_OCCUPIED']);
  });

  it('N-12: "ready" does not overwrite a cancel that landed first', async () => {
    const o = await open(tableId, [
      { productId: PIDE, quantity: 1 },
      { productId: AYRAN, quantity: 1 },
    ]);
    const itemId = o.items[0]!.id;
    const res = await race(
      (c) => c.query(`UPDATE order_items SET status = 'cancelled' WHERE id = $1`, [itemId]),
      () =>
        auth(request(app).patch(`/orders/${o.id}/items/${itemId}/status`)).send({ status: 'ready' }),
    );
    expect(res.status).toBe(422);
    const row = await db
      .selectFrom('order_items')
      .select('status')
      .where('id', '=', itemId)
      .executeTakeFirstOrThrow();
    expect(row.status).toBe('cancelled');
  });

  it('N-16: a payment is not taken back once the table is deleted', async () => {
    const o = await open(tableId, [{ productId: PIDE, quantity: 1 }]);
    const paid = await pay({ orderId: o.id, amountCents: 1000, operation: 'pay_and_close' });
    expect((await auth(request(app).delete(`/tables/${tableId}`))).status).toBeLessThan(300);
    const res = await auth(
      request(app).post(`/payments/${paid.body.data.payment.id as string}/void`),
    ).send({ reasonCode: 'wrong_amount' });
    expect([res.status, res.body.error.code]).toEqual([409, 'PAYMENT_VOID_TABLE_DELETED']);
  });

  it('N-16: a table is not deleted while its order is being re-opened', async () => {
    const o = await open(tableId, [{ productId: PIDE, quantity: 1 }]);
    await pay({ orderId: o.id, amountCents: 1000, operation: 'pay_and_close' });
    const res = await race(
      (c) => c.query(`UPDATE orders SET status = 'open' WHERE id = $1`, [o.id]),
      () => auth(request(app).delete(`/tables/${tableId}`)),
    );
    expect([res.status, res.body.error.code]).toEqual([409, 'TABLE_ALREADY_OCCUPIED']);
  });

  it('N-42: the cancel slip waits for the earlier kitchen slip that is being retried', async () => {
    const o = await open(tableId, [
      { productId: PIDE, quantity: 1 },
      { productId: AYRAN, quantity: 1 },
    ]);
    const kitchen = await db
      .selectFrom('print_jobs')
      .select('id')
      .where('tenant_id', '=', TENANT)
      .executeTakeFirstOrThrow();
    await db
      .updateTable('print_jobs')
      .set({ status: 'retry', retry_at: new Date(Date.now() + 60_000) })
      .where('id', '=', kitchen.id)
      .execute();
    await patchItem(o.id, o.items[0]!.id, { status: 'cancelled' });

    const agentToken = jwt.sign(
      { type: 'agent', tid: TENANT },
      AGENT_SECRET,
      { algorithm: 'HS256', subject: AGENT, expiresIn: 60 },
    );
    const next = (): request.Test =>
      request(app).get('/print/v1/jobs/next?wait=0').set('Authorization', `Bearer ${agentToken}`);
    expect((await next()).status).toBe(204);

    await db
      .updateTable('print_jobs')
      .set({ retry_at: new Date(Date.now() - 1000) })
      .where('id', '=', kitchen.id)
      .execute();
    const first = await next();
    expect(first.body.job.id).toBe(kitchen.id);
    await db.updateTable('print_jobs').set({ status: 'success' }).where('id', '=', kitchen.id).execute();
    const second = await next();
    expect(second.body.job.payload.meta.variant).toBe('item-cancel');
  });

  it('N-42: an ordinary slip does NOT wait for an earlier one', async () => {
    const o = await open(tableId, [{ productId: PIDE, quantity: 1 }]);
    await db
      .updateTable('print_jobs')
      .set({ status: 'retry', retry_at: new Date(Date.now() + 60_000) })
      .where('tenant_id', '=', TENANT)
      .execute();
    await auth(request(app).post(`/orders/${o.id}/items`)).send({
      items: [{ productId: AYRAN, quantity: 1 }],
    });
    const agentToken = jwt.sign({ type: 'agent', tid: TENANT }, AGENT_SECRET, {
      algorithm: 'HS256',
      subject: AGENT,
      expiresIn: 60,
    });
    const res = await request(app)
      .get('/print/v1/jobs/next?wait=0')
      .set('Authorization', `Bearer ${agentToken}`);
    expect(res.status).toBe(200);
  });

  it('N-55: single item cancels and taken-back payments are in the report', async () => {
    const report = async (): Promise<{
      summary: Record<string, number>;
      details: { type: string; orderId: string; amountCents: number; reason: string | null }[];
    }> => (await auth(request(app).get('/reports/anomalies?range=today'))).body.data;
    const before = (await report()).summary;
    const o = await open(tableId, [
      { productId: PIDE, quantity: 1 },
      { productId: AYRAN, quantity: 1 },
    ]);
    const ayran = o.items.find((i) => i.unit_price_cents === 200)!;
    await patchItem(o.id, ayran.id, { status: 'cancelled' });
    const paid = await pay({ orderId: o.id, amountCents: 400 });
    await auth(request(app).post(`/payments/${paid.body.data.payment.id as string}/void`)).send({
      reasonCode: 'wrong_amount',
    });

    const after = await report();
    expect(after.summary['itemVoidCount']).toBe((before['itemVoidCount'] ?? 0) + 1);
    expect(after.summary['paymentVoidCount']).toBe((before['paymentVoidCount'] ?? 0) + 1);
    expect(after.summary['totalLossCents']).toBe((before['totalLossCents'] ?? 0) + 200);
    expect(
      after.details
        .filter((d) => d.orderId === o.id)
        .map((d) => [d.type, d.amountCents, d.reason])
        .sort(),
    ).toEqual([
      ['item_void', 200, 'Ayran'],
      ['payment_void', 400, null],
    ]);
  });
});
