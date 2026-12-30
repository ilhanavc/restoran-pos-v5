/**
 * ADR-067 PR-4a — from an accepted platform order to a paid bill, through the REAL
 * endpoints and the REAL role: opening, kitchen, locks, delivery, cancellation, refund.
 */
import { randomUUID } from 'node:crypto';
import type { Express } from 'express';
import type { Kysely } from 'kysely';
import { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  cancelPlatformBillTx,
  createKysely,
  createOrdersRepository,
  openPlatformBillTx,
  readPlatformSlipDetails,
  withTenant,
  type DB,
  type PlatformBillCancel,
} from '@restoran-pos/db';
import type { DeliveryOrderLine } from '@restoran-pos/shared-domain';
import { buildApp } from '../app';
import { signAccessToken } from '../auth/jwt';
import { PLATFORM_BILL_TEXTS } from '../delivery/texts';
import { enqueueCancelJob } from '../print/enqueue-cancel-job';
import { enqueueKitchenJob } from '../print/enqueue-kitchen-job';
import { enqueuePackingJob } from '../print/enqueue-packing-job';
import { createAppTenantPool } from './helpers/appTenantPool';

const DATABASE_URL = process.env['DATABASE_URL'];
const describeDb = DATABASE_URL ? describe : describe.skip;
const SECRET = 'test-secret-min-32-chars-please-be-long-enough';

describeDb('bill of a platform order (ADR-067 PR-4a)', () => {
  let pool: Pool;
  let appPool: Pool;
  let db: Kysely<DB>;
  let app: Express;
  let token: string;
  const T = randomUUID();
  const ADMIN = randomUUID();
  const CUSTOMER = randomUUID();
  const KITCHEN = randomUUID();
  const DRINKS = randomUUID();
  const PIDE = randomUUID();
  const COLA = randomUUID();
  const SHOP = randomUUID();

  const line = (over: Partial<DeliveryOrderLine>): DeliveryOrderLine => ({
    kind: 'food', externalProductId: null, name: 'Bilinmeyen Dürüm', quantity: 1, unitPriceCents: 10000, note: null, options: [], ...over,
  });
  interface Over { sale?: number; vendor?: number; share?: number; collect?: number; extra?: number; due?: number; type?: string | null; flags?: string[]; test?: boolean; status?: string; lines?: DeliveryOrderLine[] }
  async function platformOrder(over: Over = {}): Promise<string> {
    const id = randomUUID();
    const sale = over.sale ?? 10000;
    await pool.query(
      `INSERT INTO platform_orders (id, tenant_id, connection_id, external_id, external_code, delivery_mode, placed_at, status, is_test,
         sale_total_cents, vendor_discount_cents, collect_cents, collect_extra_cents, platform_due_cents, collect_type, flags, items,
         customer_name, customer_phone, delivery_address, delivery_directions, customer_note, platform_discount_cents)
       VALUES ($1, $2, $3, $4, '42 (n0s1)', 'vendor', now(), $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, 'Ayşe Gizli', '0555', 'Gizli Sokak 5', 'zile basma', 'acısız olsun', $15)`,
      [id, T, SHOP, randomUUID(), over.status ?? 'accepting', over.test ?? false, sale, over.vendor ?? 0, over.collect ?? 0, over.extra ?? 0,
        over.due ?? sale, over.type ?? null, over.flags ?? [], JSON.stringify(over.lines ?? [line({})]), over.share ?? 0],
    );
    return id;
  }
  const open = (platformOrderId: string): ReturnType<typeof openPlatformBillTx> =>
    withTenant(db, T, (trx) => openPlatformBillTx(trx, { tenantId: T, platformOrderId, actorUserId: ADMIN, actorName: 'kasa', texts: PLATFORM_BILL_TEXTS }));
  const openBill = async (over: Over = {}): Promise<{ orderId: string; platformOrderId: string }> => {
    const platformOrderId = await platformOrder(over);
    const result = await open(platformOrderId);
    if (result === null) throw new Error('no bill');
    return { orderId: result.orderId, platformOrderId };
  };
  const one = async <R extends object>(sql: string, values: unknown[]): Promise<R> => (await pool.query(sql, values)).rows[0] as R;
  const many = async <R extends object>(sql: string, values: unknown[]): Promise<R[]> => (await pool.query(sql, values)).rows as R[];
  const auth = (r: request.Test): request.Test => r.set('authorization', `Bearer ${token}`);
  const stage = (id: string, to: string): request.Test => auth(request(app).patch(`/orders/${id}/takeaway-stage`)).send({ stage: to });
  const deliver = async (id: string): Promise<request.Response> => {
    expect((await stage(id, 'out_for_delivery')).status).toBe(200);
    return stage(id, 'delivered');
  };

  beforeAll(async () => {
    pool = new Pool({ connectionString: DATABASE_URL, max: 2 });
    appPool = createAppTenantPool(DATABASE_URL ?? '');
    db = createKysely(appPool);
    app = buildApp({ pool: appPool, db, accessSecret: SECRET, agentSecret: `agent-${SECRET}`, tenantId: T, webOrigin: 'http://localhost' });
    const slug = `pb-${T.slice(0, 8)}`;
    await pool.query('INSERT INTO tenants (id, name, slug) VALUES ($1, $2, $2)', [T, slug]);
    await pool.query('INSERT INTO tenant_settings (tenant_id) VALUES ($1)', [T]);
    await pool.query(`INSERT INTO tenant_subscriptions (tenant_id, status, paid_until) VALUES ($1, 'active', now() + interval '30 days')`, [T]);
    await pool.query(`INSERT INTO users (id, tenant_id, email, username, password_hash, role) VALUES ($1, $2, $3, $4, 'x', 'admin')`, [ADMIN, T, `${slug}@example.com`, slug]);
    await pool.query(`INSERT INTO customers (id, tenant_id, full_name) VALUES ($1, $2, 'Kayıtlı')`, [CUSTOMER, T]);
    await pool.query(`INSERT INTO categories (id, tenant_id, name, kitchen_print) VALUES ($1, $3, 'Pideler', true), ($2, $3, 'İçecek', false)`, [KITCHEN, DRINKS, T]);
    await pool.query(
      `INSERT INTO products (id, tenant_id, category_id, name, price_cents) VALUES ($1, $5, $3, 'Kıymalı Pide', 9000), ($2, $5, $4, 'Kola', 3000)`,
      [PIDE, COLA, KITCHEN, DRINKS, T],
    );
    await pool.query(
      `INSERT INTO platform_connections (id, tenant_id, platform, external_vendor_id, status, verified_at) VALUES ($1, $2, 'yemeksepeti', $3, 'active', now())`,
      [SHOP, T, slug],
    );
    await pool.query(
      `INSERT INTO platform_product_links (tenant_id, connection_id, external_product_id, product_id) VALUES ($1, $2, 'ext-pide', $3), ($1, $2, 'ext-cola', $4)`,
      [T, SHOP, PIDE, COLA],
    );
    token = signAccessToken({ sub: ADMIN, tenant_id: T, role: 'admin' }, SECRET);
  });

  afterAll(async () => {
    for (const table of [
      'print_jobs', 'refunds', 'payments', 'order_item_attributes', 'order_items', 'order_item_batches', 'orders', 'order_no_counters', 'platform_outbox', 'platform_orders',
      'platform_product_links', 'platform_connections', 'tables', 'customers', 'products', 'categories', 'audit_logs', 'users', 'tenant_subscriptions', 'tenant_settings',
    ]) await pool.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [T]);
    await pool.query('DELETE FROM tenants WHERE id = $1', [T]);
    await Promise.all([pool.end(), appPool.end()]);
  });

  describe('opening', () => {
    const mixed: DeliveryOrderLine[] = [
      line({ externalProductId: 'ext-pide', name: 'KIYMALI PİDE (promosyon)', unitPriceCents: 12000, note: 'az pişmiş', options: [{ kind: 'removed', name: 'Soğan', quantity: 1 }, { kind: 'extra', name: 'Kaşar', quantity: 2 }] }),
      line({ externalProductId: 'ext-cola', name: 'Kola', unitPriceCents: 3000, quantity: 2 }),
      line({ externalProductId: 'nobody-knows', note: 'acısız' }),
      line({ kind: 'fee', name: null, unitPriceCents: 1500 }),
    ];

    it('becomes an ordinary takeaway bill with the amounts of the platform (K2, K3)', async () => {
      const { orderId, platformOrderId } = await openBill({ lines: mixed, sale: 28500, vendor: 1000, due: 28500 });
      expect(await one('SELECT * FROM orders WHERE id = $1', [orderId])).toMatchObject({
        order_type: 'takeaway', status: 'open', takeaway_stage: 'preparing', customer_id: null, channel: 'yemeksepeti', platform_order_id: platformOrderId,
        total_cents: 28500, discount_type: 'amount', discount_value: 1000, discount_cents: 1000, discount_by_name: 'Yemeksepeti', planned_payment_type: null,
        // K9: nothing personal on the bill.
        delivery_address_snapshot: null, delivery_note: null, note: null,
      });
      const items = await many<{ id: string }>('SELECT * FROM order_items WHERE order_id = $1 ORDER BY total_cents DESC', [orderId]);
      expect(items).toMatchObject([
        { product_id: PIDE, product_name: 'Kıymalı Pide', category_name_snapshot: 'Pideler', kitchen_override: null, unit_price_cents: 12000, note: null },
        { product_id: null, product_name: 'Bilinmeyen Dürüm', category_name_snapshot: 'Eşleşmeyen platform ürünü', kitchen_override: true, note: null },
        { product_id: COLA, product_name: 'Kola', quantity: 2, total_cents: 6000, kitchen_override: null },
        { product_id: null, product_name: 'Teslimat ücreti', category_name_snapshot: 'Platform ücretleri', kitchen_override: false },
      ]);
      const options = await many<{ option_name_snapshot: string }>('SELECT option_name_snapshot FROM order_item_attributes WHERE order_item_id = $1', [items[0]!.id]);
      expect(options.map((o) => o.option_name_snapshot).sort()).toEqual(['2 x Kaşar', 'ÇIKAR: Soğan']);
      expect(await one('SELECT status FROM platform_orders WHERE id = $1', [platformOrderId])).toEqual({ status: 'accepted' });
      const details = await withTenant(db, T, (trx) => readPlatformSlipDetails(trx, T, platformOrderId));
      expect(details).toMatchObject({ name: 'Ayşe Gizli', phone: '0555', address: 'Gizli Sokak 5', note: 'acısız olsun' });
      expect([...(details?.itemNotes ?? [])].sort()).toEqual([[items[0]!.id, 'az pişmiş'], [items[1]!.id, 'acısız']].sort());
    });

    it('the kitchen gets our product and the unknown one, not the drink and not the fee (K10)', async () => {
      const { orderId } = await openBill({ lines: mixed, sale: 28500, vendor: 1000, due: 28500 });
      const claimed = await withTenant(db, T, async (trx) => {
        const rows = await createOrdersRepository(trx).claimNewKitchenItemsTx(trx, T, orderId);
        await enqueueKitchenJob(trx, { orderId, tenantId: T, orderNo: 1, tableCodeSnapshot: null, areaNameSnapshot: null, waiterUserId: null, itemIds: rows.map((r) => r.id) });
        await enqueuePackingJob(trx, { orderId, tenantId: T, actorUserId: null, trigger: 'auto' });
        return rows;
      });
      expect(claimed.map((r) => r.product_name).sort()).toEqual(['Bilinmeyen Dürüm', 'Kıymalı Pide']);
      const jobs = await many<{ n: number | null }>(`SELECT jsonb_array_length(payload->'meta'->'itemIds') AS n FROM print_jobs WHERE payload->'meta'->>'orderId' = $1`, [orderId]);
      expect(jobs.reduce((s, j) => s + (j.n ?? 0), 0)).toBe(2);
      expect(jobs.filter((j) => j.n === null)).toHaveLength(1); // package receipt

      const kds = await auth(request(app).get('/kds/orders'));
      const shown = (kds.body as { data: { orders: Array<{ id: string; customerName: string; items: Array<{ productName: string; note: string | null; options: string[] }> }> } }).data.orders.find((o) => o.id === orderId);
      expect(shown?.customerName).toBe('Yemeksepeti 42 (n0s1)');
      expect(shown?.items.map((i) => [i.productName, i.note]).sort()).toEqual([['Bilinmeyen Dürüm', 'acısız'], ['Kıymalı Pide', 'az pişmiş']]);
      expect(JSON.stringify(shown)).not.toMatch(/Ayşe|0555|Gizli/);
    });

    it('the order screen is told which order of the platform it is, and nothing about the guest (Amd8)', async () => {
      const { orderId } = await openBill();
      const res = await auth(request(app).get(`/orders/${orderId}`));
      expect((res.body as { data: { order: Record<string, unknown> } }).data.order).toMatchObject({ channel: 'yemeksepeti', platform_label: 'Yemeksepeti 42 (n0s1)' });
      expect(JSON.stringify(res.body)).not.toMatch(/Ayşe|0555|Gizli/);
    });

    it('Yemeksepeti: screens show one discount and what the guest pays; the sale and the payments stay whole (Amd8)', async () => {
      // Food 100, we give 10, the platform 5: sold for 90, the guest pays 85 at the door.
      const { orderId } = await openBill({ sale: 9000, vendor: 1000, share: 500, collect: 8500, type: 'cash', due: 500 });
      const seen = async (): Promise<Record<string, unknown>> => ((await auth(request(app).get(`/orders/${orderId}`))).body as { data: { order: Record<string, unknown> } }).data.order;
      expect(await seen()).toMatchObject({ total_cents: 8500, discount_cents: 1500 });
      const list = (await auth(request(app).get('/orders?type=takeaway&status=open'))).body as { data: Array<{ id: string; totalCents: number }> };
      expect(list.data.find((o) => o.id === orderId)?.totalCents).toBe(8500);
      expect(await one('SELECT total_cents, discount_cents FROM orders WHERE id = $1', [orderId])).toEqual({ total_cents: 9000, discount_cents: 1000 });

      expect((await stage(orderId, 'out_for_delivery')).status).toBe(200);
      expect((await stage(orderId, 'delivered')).status).toBe(200);
      expect(await many('SELECT payment_type::text AS t, amount_cents AS c FROM payments WHERE order_id = $1 ORDER BY 2 DESC', [orderId])).toEqual([{ t: 'cash', c: 8500 }, { t: 'platform', c: 500 }]);
      expect(await seen()).toMatchObject({ total_cents: 9000, discount_cents: 1000 }); // a closed bill is accounting
    });

    it('twice, also at the same moment: one bill', async () => {
      const id = await platformOrder();
      const results = await Promise.all([open(id), open(id), open(id)]);
      expect(new Set(results.map((r) => r?.orderId)).size).toBe(1);
      expect(results.filter((r) => r?.opened)).toHaveLength(1);
      expect(await many('SELECT 1 FROM orders WHERE platform_order_id = $1', [id])).toHaveLength(1);
    });

    it('cancelled while the platform was answering: nothing is cooked (K1)', async () => {
      const id = await platformOrder();
      await pool.query('UPDATE platform_orders SET cancel_requested_at = now() WHERE id = $1', [id]);
      expect(await open(id)).toBeNull();
      expect(await many('SELECT 1 FROM orders WHERE platform_order_id = $1', [id])).toHaveLength(0);
    });

    it.each(['pending', 'rejected', 'expired', 'cancelled', 'rejecting'])('%s: no bill', async (status) => {
      expect(await open(await platformOrder({ status }))).toBeNull();
    });

    it('a test order is accepted without a bill (K12.3)', async () => {
      const id = await platformOrder({ test: true });
      expect(await open(id)).toBeNull();
      expect(await one('SELECT status FROM platform_orders WHERE id = $1', [id])).toEqual({ status: 'accepted' });
      expect(await many('SELECT 1 FROM orders WHERE platform_order_id = $1', [id])).toHaveLength(0);
    });

    it('not known how the door is paid: whoever accepts has to say it first', async () => {
      const id = await platformOrder({ collect: 10000, due: 0, type: null, flags: ['payment_unclear'] });
      await expect(open(id)).rejects.toThrow(expect.objectContaining({ messageKey: 'PLATFORM_PAYMENT_UNCLEAR' }));
      expect(await one('SELECT status FROM platform_orders WHERE id = $1', [id])).toEqual({ status: 'accepting' });
      await pool.query(`UPDATE platform_orders SET collect_type = 'cash' WHERE id = $1`, [id]);
      expect(await open(id)).toMatchObject({ opened: true });
    });

    it('another business finds neither the order nor its customer', async () => {
      const id = await platformOrder();
      const other = randomUUID();
      const texts = PLATFORM_BILL_TEXTS;
      expect(await withTenant(db, other, (trx) => openPlatformBillTx(trx, { tenantId: other, platformOrderId: id, actorUserId: null, actorName: null, texts }))).toBeNull();
      // Even if a caller mixed up the ids: the context decides, not the argument.
      expect(await withTenant(db, other, (trx) => openPlatformBillTx(trx, { tenantId: T, platformOrderId: id, actorUserId: null, actorName: null, texts }))).toBeNull();
      expect(await withTenant(db, other, (trx) => readPlatformSlipDetails(trx, T, id))).toBeNull();
      await expect(
        withTenant(db, other, (trx) => cancelPlatformBillTx(trx, { tenantId: T, platformOrderId: id, onRoad: true, reasonCode: null, actorUserId: null })),
      ).rejects.toThrow('PLATFORM_ORDER_LOCKED');
      expect(await one('SELECT status FROM platform_orders WHERE id = $1', [id])).toEqual({ status: 'accepting' });
    });

    it('lines that do not give the sale open nothing', async () => {
      await expect(open(await platformOrder({ sale: 9999, due: 9999 }))).rejects.toThrow('does not add up');
    });
  });

  it('items, discount, customer and cancellation are locked on every path (K2)', async () => {
    const { orderId } = await openBill();
    const item = await one<{ id: string }>('SELECT id FROM order_items WHERE order_id = $1', [orderId]);
    const before = await many('SELECT * FROM order_items WHERE order_id = $1', [orderId]);
    const attempts: Record<string, request.Test> = {
      'add an item': auth(request(app).post(`/orders/${orderId}/items`)).send({ items: [{ productId: COLA, quantity: 1 }] }),
      'change the quantity': auth(request(app).patch(`/orders/${orderId}/items/${item.id}`)).send({ quantity: 2 }),
      'void the last item': auth(request(app).patch(`/orders/${orderId}/items/${item.id}`)).send({ status: 'cancelled' }),
      'give it away': auth(request(app).patch(`/orders/${orderId}/items/${item.id}`)).send({ isComped: true }),
      'discount': auth(request(app).put(`/orders/${orderId}/discount`)).send({ discount: { type: 'percent', value: 10 }, expectedTotalCents: 10000 }),
      'customer': auth(request(app).patch(`/orders/${orderId}/customer`)).send({ customerId: CUSTOMER }),
      'cancel': auth(request(app).post(`/orders/${orderId}/cancel`)).send({}),
      'cancel the old way': auth(request(app).patch(`/orders/${orderId}`)).send({ status: 'cancelled' }),
    };
    for (const [name, attempt] of Object.entries(attempts)) {
      const res = await attempt;
      expect([name, res.status, (res.body as { error?: { code?: string } }).error?.code]).toEqual([name, 409, 'PLATFORM_ORDER_LOCKED']);
    }
    // Merge and move refuse every takeaway already; the platform order must not slip through either.
    const table = randomUUID();
    await pool.query(`INSERT INTO tables (id, tenant_id, code) VALUES ($1, $2, $3)`, [table, T, `P${table.slice(0, 5)}`]);
    await pool.query(`INSERT INTO orders (id, tenant_id, order_type, status, order_no, table_id) VALUES (gen_random_uuid(), $1, 'dine_in', 'open', 9000, $2)`, [T, table]);
    for (const attempt of [
      auth(request(app).post(`/orders/${orderId}/merge`)).send({ targetTableId: table }),
      auth(request(app).post(`/orders/${orderId}/items/${item.id}/move`)).send({ targetTableId: table }),
      auth(request(app).patch(`/orders/${orderId}/table`)).send({ tableId: table }),
    ]) expect([400, 409]).toContain((await attempt).status);
    expect(await many('SELECT * FROM order_items WHERE order_id = $1', [orderId])).toEqual(before);
    expect(await one('SELECT status, total_cents, customer_id FROM orders WHERE id = $1', [orderId])).toEqual({ status: 'open', total_cents: 10000, customer_id: null });
  });

  describe('delivery (K3)', () => {
    const payments = (orderId: string): Promise<object[]> => many('SELECT payment_type, amount_cents FROM payments WHERE order_id = $1 ORDER BY payment_type', [orderId]);

    it('cash at the door: 80 in the drawer, 10 owed by the platform, and the audit says so', async () => {
      const { orderId } = await openBill({ sale: 9000, vendor: 1000, collect: 8000, due: 1000, type: 'cash' });
      expect((await deliver(orderId)).status).toBe(200);
      expect(await payments(orderId)).toEqual([{ payment_type: 'cash', amount_cents: 8000 }, { payment_type: 'platform', amount_cents: 1000 }]);
      expect(await one('SELECT status, takeaway_stage FROM orders WHERE id = $1', [orderId])).toEqual({ status: 'paid', takeaway_stage: 'delivered' });
      const audit = await one<{ payload: object }>(`SELECT payload FROM audit_logs WHERE entity_id = $1 AND event_type = 'order.paid'`, [orderId]);
      expect(audit.payload).toEqual({ order_id: orderId, amount_cents: 9000, payments: [{ type: 'cash', amount_cents: 8000 }, { type: 'platform', amount_cents: 1000 }] });
      // Pressed twice.
      expect((await stage(orderId, 'delivered')).status).toBe(409);
      expect(await payments(orderId)).toHaveLength(2);
    });

    it('paid online: nothing in the drawer', async () => {
      const { orderId } = await openBill();
      expect((await deliver(orderId)).status).toBe(200);
      expect(await payments(orderId)).toEqual([{ payment_type: 'platform', amount_cents: 10000 }]);
    });

    it('reports: the platform money is its own line, never in the drawer (ADR-015 Amd17)', async () => {
      const get = async (path: string): Promise<Record<string, unknown>> => {
        const res = await auth(request(app).get(`/reports/${path}`));
        expect([path, res.status]).toEqual([path, 200]);
        return (res.body as { data: Record<string, unknown> }).data;
      };
      type ByType = Array<{ paymentType: string; totalCents: number }>;
      const read = async (): Promise<Record<string, number>> => {
        const [kpi, split, trend] = [await get('kpi/today-revenue'), await get('payment-distribution'), await get('trend/payment-mix?range=today')];
        const of = (rows: ByType, type: string): number => rows.find((r) => r.paymentType === type)?.totalCents ?? 0;
        const [day] = trend['points'] as Array<{ paymentTypes: ByType; totalCents: number }>;
        return {
          revenue: Number(kpi['totalRevenueCents']), platformSales: Number(kpi['platformSalesCents']), cash: of(split['segments'] as ByType, 'cash'),
          platform: of(split['segments'] as ByType, 'platform'), refunded: of(split['refunds'] as ByType, 'platform'),
          trendCash: of(day!.paymentTypes, 'cash'), trendPlatform: of(day!.paymentTypes, 'platform'), trendTotal: day!.totalCents,
        };
      };
      const before = await read();
      const { orderId, platformOrderId } = await openBill({ sale: 9000, vendor: 1000, collect: 8000, due: 1000, type: 'cash' });
      expect((await deliver(orderId)).status).toBe(200);
      const paid = await one<{ id: string }>(`SELECT id FROM payments WHERE order_id = $1 AND payment_type = 'platform'`, [orderId]);
      await pool.query(
        `INSERT INTO refunds (id, tenant_id, payment_id, amount_cents, refund_type, reason_code, store_date, created_by_user_id, idempotency_key)
         SELECT gen_random_uuid(), $1, $2, 400, 'platform', 'complaint', store_date, $3, gen_random_uuid() FROM orders WHERE id = $4`,
        [T, paid.id, ADMIN, orderId],
      );
      const after = await read();
      expect(Object.fromEntries(Object.entries(after).map(([k, v]) => [k, v - before[k]!]))).toEqual({
        revenue: 9000, platformSales: 9000, cash: 8000, platform: 1000, refunded: 400, trendCash: 8000, trendPlatform: 1000, trendTotal: 9000,
      });
      for (const path of ['daily-close', 'snapshot']) {
        const [head, row] = (await auth(request(app).get(`/reports/${path}?format=csv`))).text.trim().split('\n').slice(-2).map((l) => l.trim().split(';'));
        expect([path, head!.at(-1), Number(row!.at(-1))]).toEqual([path, 'platform_receivable_cents', after['platform']]);
      }
      const code = (await one<{ external_code: string }>('SELECT external_code FROM platform_orders WHERE id = $1', [platformOrderId])).external_code;
      const listed = (await get('closed-orders?limit=50'))['orders'] as Array<{ orderId: string; customerName: string }>;
      expect(listed.find((o) => o.orderId === orderId)?.customerName).toBe(`Yemeksepeti ${code}`);
      await pool.query('DELETE FROM refunds WHERE tenant_id = $1', [T]);
    });

    it('a tip is not a payment of the bill', async () => {
      const { orderId } = await openBill({ collect: 10500, extra: 500, due: 0, type: 'card' });
      expect((await deliver(orderId)).status).toBe(200);
      expect(await payments(orderId)).toEqual([{ payment_type: 'card', amount_cents: 10000 }]);
    });

    it('not known how it was paid: refused, the package stays on the road, never "cash"', async () => {
      const { orderId, platformOrderId } = await openBill({ collect: 10000, due: 0, type: 'cash' });
      await pool.query(`UPDATE platform_orders SET collect_type = NULL, flags = '{payment_unclear}' WHERE id = $1`, [platformOrderId]);
      const res = await deliver(orderId);
      expect([res.status, (res.body as { error: { code: string } }).error.code]).toEqual([409, 'PLATFORM_PAYMENT_UNCLEAR']);
      expect(await payments(orderId)).toHaveLength(0);
      expect(await one('SELECT status, takeaway_stage FROM orders WHERE id = $1', [orderId])).toEqual({ status: 'open', takeaway_stage: 'out_for_delivery' });
    });
  });

  describe('what the courier really brought back (Amd9)', () => {
    const as = (role: 'cashier' | 'waiter' | 'kitchen'): string => signAccessToken({ sub: ADMIN, tenant_id: T, role }, SECRET);
    const door = (id: string, collected: object, bearer = token, to = 'delivered'): request.Test =>
      request(app).patch(`/orders/${id}/takeaway-stage`).set('authorization', `Bearer ${bearer}`).send({ stage: to, collected });
    const onRoad = async (over: Over = {}): Promise<string> => {
      const { orderId } = await openBill({ collect: 10000, due: 0, type: 'cash', ...over });
      expect((await stage(orderId, 'out_for_delivery')).status).toBe(200);
      return orderId;
    };
    const money = async (orderId: string): Promise<unknown> => ({
      paid: await many('SELECT payment_type::text AS t, amount_cents AS c FROM payments WHERE order_id = $1 ORDER BY 2 DESC', [orderId]),
      back: await many(
        `SELECT r.refund_type::text AS t, r.amount_cents AS c, r.reason_code AS why FROM refunds r JOIN payments p ON p.id = r.payment_id WHERE p.order_id = $1`,
        [orderId],
      ),
    });
    const status = async (orderId: string): Promise<string> => (await one<{ status: string }>('SELECT status FROM orders WHERE id = $1', [orderId])).status;

    it('the list tells the counter what to expect; nothing for an order paid online', async () => {
      const cash = await onRoad({ collect: 10500, extra: 500 });
      const online = (await openBill()).orderId;
      const rows = ((await auth(request(app).get('/orders?type=takeaway&status=open'))).body as { data: Array<{ id: string; platform: { door: unknown } }> }).data;
      expect(rows.find((r) => r.id === cash)?.platform.door).toEqual({ collectCents: 10500, collectExtraCents: 500, type: 'cash' });
      expect(rows.find((r) => r.id === online)?.platform.door).toBeNull();
    });

    it('as asked: one payment, no refund', async () => {
      const id = await onRoad();
      expect((await door(id, { amountCents: 10000, type: 'cash' })).status).toBe(200);
      expect(await money(id)).toEqual({ paid: [{ t: 'cash', c: 10000 }], back: [] });
    });

    it('paid by card instead of cash: written as card', async () => {
      const id = await onRoad();
      expect((await door(id, { amountCents: 10000, type: 'card' }, as('cashier'))).status).toBe(200);
      expect(await money(id)).toEqual({ paid: [{ t: 'card', c: 10000 }], back: [] });
    });

    it('a product was missing: the sale stays whole, the missing part goes back with its reason and two audit rows', async () => {
      const id = await onRoad({ sale: 10000, collect: 9000, due: 1000 });
      expect((await door(id, { amountCents: 7000, type: 'card', shortReason: 'not_delivered' }, as('cashier'))).status).toBe(200);
      expect(await money(id)).toEqual({ paid: [{ t: 'card', c: 9000 }, { t: 'platform', c: 1000 }], back: [{ t: 'card', c: 2000, why: 'not_delivered' }] });
      expect(await one('SELECT status, total_cents FROM orders WHERE id = $1', [id])).toEqual({ status: 'paid', total_cents: 10000 });
      const audit = await many<{ event_type: string; payload: object }>(
        `SELECT event_type, payload FROM audit_logs WHERE tenant_id = $1 AND payload->>'order_id' = $2 AND event_type IN ('order.paid', 'payment.refunded') ORDER BY 1`,
        [T, id],
      );
      expect(audit).toMatchObject([
        { event_type: 'order.paid', payload: { asked_cents: 9000, asked_type: 'cash', received_cents: 7000, received_type: 'card' } },
        { event_type: 'payment.refunded', payload: { payment_type: 'card', refund_type: 'card', amount_cents: 2000, refund_reason_code: 'not_delivered', remaining_cents: 7000 } },
      ]);
    });

    it('the tip is what is missing first', async () => {
      const id = await onRoad({ collect: 10500, extra: 500 });
      expect((await door(id, { amountCents: 10000, type: 'cash' })).status).toBe(200);
      expect(await money(id)).toEqual({ paid: [{ t: 'cash', c: 10000 }], back: [] });
    });

    it('not known how it was paid: the counter says it and the package closes', async () => {
      const { orderId, platformOrderId } = await openBill({ collect: 10000, due: 0, type: 'cash' });
      await stage(orderId, 'out_for_delivery');
      await pool.query(`UPDATE platform_orders SET collect_type = NULL, flags = '{payment_unclear}' WHERE id = $1`, [platformOrderId]);
      expect((await door(orderId, { amountCents: 10000, type: 'card' })).status).toBe(200);
      expect(await money(orderId)).toEqual({ paid: [{ t: 'card', c: 10000 }], back: [] });
    });

    it.each([
      ['less without a reason', { amountCents: 9000, type: 'cash' }],
      ['more than asked', { amountCents: 10001, type: 'cash' }],
      ['nothing', { amountCents: 0, type: 'cash', shortReason: 'other' }],
      ['platform money', { amountCents: 10000, type: 'platform' }],
      ['a reason of the refund window only', { amountCents: 9000, type: 'cash', shortReason: 'duplicate' }],
    ])('%s: 400, nothing is written', async (_name, collected) => {
      const id = await onRoad();
      expect((await door(id, collected)).status).toBe(400);
      expect([await status(id), await money(id)]).toEqual(['open', { paid: [], back: [] }]);
    });

    it('paid online, an ordinary package, or on the way out: an amount does not belong there', async () => {
      const online = await onRoad({ collect: 0, due: 10000, type: null });
      expect((await door(online, { amountCents: 10000, type: 'cash' })).status).toBe(400);
      expect(await status(online)).toBe('open');

      const own = randomUUID();
      await pool.query(
        `INSERT INTO orders (id, tenant_id, order_no, order_type, status, total_cents, customer_id, takeaway_stage, planned_payment_type, store_date)
         VALUES ($1, $2, 9001, 'takeaway', 'open', 5000, $3, 'out_for_delivery', 'cash', current_date)`,
        [own, T, CUSTOMER],
      );
      expect((await door(own, { amountCents: 100, type: 'cash', shortReason: 'other' })).status).toBe(400);
      expect(await status(own)).toBe('open');

      const waiting = (await openBill({ collect: 10000, due: 0, type: 'cash' })).orderId;
      expect((await door(waiting, { amountCents: 10000, type: 'cash' }, token, 'out_for_delivery')).status).toBe(400);
    });

    it.each(['waiter', 'kitchen'] as const)('%s names no amount, and still closes with the one of the platform', async (role) => {
      const id = await onRoad();
      expect((await door(id, { amountCents: 100, type: 'cash', shortReason: 'other' }, as(role))).status).toBe(403);
      expect([await status(id), await money(id)]).toEqual(['open', { paid: [], back: [] }]);
      expect((await request(app).patch(`/orders/${id}/takeaway-stage`).set('authorization', `Bearer ${as(role)}`).send({ stage: 'delivered' })).status).toBe(200);
      expect(await money(id)).toEqual({ paid: [{ t: 'cash', c: 10000 }], back: [] });
    });

    it('pressed twice at the same moment: one payment, one refund', async () => {
      const id = await onRoad();
      const less = { amountCents: 8000, type: 'cash', shortReason: 'complaint' };
      const both = await Promise.all([door(id, less), door(id, less)]);
      expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(await money(id)).toEqual({ paid: [{ t: 'cash', c: 10000 }], back: [{ t: 'cash', c: 2000, why: 'complaint' }] });
    });
  });

  describe('cancellation (K5)', () => {
    const cancel = (platformOrderId: string, onRoad = false): Promise<PlatformBillCancel> =>
      withTenant(db, T, (trx) => cancelPlatformBillTx(trx, { tenantId: T, platformOrderId, onRoad, reasonCode: 'TGO_604', actorUserId: null }));
    const note = (platformOrderId: string): Promise<unknown> => pool.query('UPDATE platform_orders SET cancel_requested_at = now() WHERE id = $1', [platformOrderId]);
    const state = (orderId: string): Promise<object> => one('SELECT status, total_cents FROM orders WHERE id = $1', [orderId]);

    it('preparing: both sides are closed and the kitchen hears about the unknown food too', async () => {
      const { orderId, platformOrderId } = await openBill();
      const result = await cancel(platformOrderId);
      expect(result).toMatchObject({ state: 'cancelled', orderId });
      expect(await state(orderId)).toEqual({ status: 'cancelled', total_cents: 0 });
      expect(await one('SELECT status, reason_code FROM platform_orders WHERE id = $1', [platformOrderId])).toEqual({ status: 'cancelled', reason_code: 'TGO_604' });
      await withTenant(db, T, (trx) => enqueueCancelJob(trx, { tenantId: T, orderId, variant: 'order-cancel', itemIds: result.state === 'cancelled' ? result.cancelledItemIds : [] }));
      expect(await many(`SELECT 1 FROM print_jobs WHERE payload->'meta'->>'orderId' = $1 AND payload->'meta'->>'variant' = 'order-cancel'`, [orderId])).toHaveLength(1);
    });

    it('on the road: waits for a manager, then closes without any payment', async () => {
      const { orderId, platformOrderId } = await openBill({ collect: 10000, due: 0, type: 'cash' });
      await stage(orderId, 'out_for_delivery');
      expect(await cancel(platformOrderId)).toEqual({ state: 'on_road', orderId });
      expect(await state(orderId)).toEqual({ status: 'open', total_cents: 10000 });
      expect(await one('SELECT status FROM platform_orders WHERE id = $1', [platformOrderId])).toEqual({ status: 'accepted' });
      // Alive on the platform: the courier is about to take the money. Not even a manager closes it.
      await expect(cancel(platformOrderId, true)).rejects.toThrow('PLATFORM_ORDER_LOCKED');
      expect(await state(orderId)).toEqual({ status: 'open', total_cents: 10000 });

      await note(platformOrderId);
      // Cancelled there: pressing "delivered" would write cash that nobody took.
      const pressed = await stage(orderId, 'delivered');
      expect([pressed.status, (pressed.body as { error: { code: string } }).error.code]).toEqual([409, 'PLATFORM_ORDER_CANCELLED']);
      expect(await cancel(platformOrderId, true)).toMatchObject({ state: 'cancelled', orderId });
      expect(await state(orderId)).toEqual({ status: 'cancelled', total_cents: 0 });
      expect(await many('SELECT 1 FROM payments WHERE order_id = $1', [orderId])).toHaveLength(0);
      // The courier comes back and presses "delivered".
      expect((await stage(orderId, 'delivered')).status).toBe(409);
    });

    it('delivered: the money is not touched', async () => {
      const { orderId, platformOrderId } = await openBill();
      await deliver(orderId);
      expect(await cancel(platformOrderId, true)).toEqual({ state: 'delivered', orderId });
      expect(await state(orderId)).toEqual({ status: 'paid', total_cents: 10000 });
      expect(await one('SELECT status FROM platform_orders WHERE id = $1', [platformOrderId])).toEqual({ status: 'accepted' });
    });

    it('delivered and cancelled at the same moment: one of them wins completely', async () => {
      for (let i = 0; i < 5; i += 1) {
        const { orderId, platformOrderId } = await openBill();
        await stage(orderId, 'out_for_delivery');
        const [, result] = await Promise.all([
          stage(orderId, 'delivered'),
          withTenant(db, T, async (trx) => {
            await trx.updateTable('platform_orders').set({ cancel_requested_at: new Date() }).where('tenant_id', '=', T).where('id', '=', platformOrderId).execute();
            return cancelPlatformBillTx(trx, { tenantId: T, platformOrderId, onRoad: true, reasonCode: null, actorUserId: null });
          }),
        ]);
        const paid = await many('SELECT 1 FROM payments WHERE order_id = $1', [orderId]);
        expect([result.state, ((await state(orderId)) as { status: string }).status, paid.length]).toEqual(
          result.state === 'delivered' ? ['delivered', 'paid', 1] : ['cancelled', 'cancelled', 0],
        );
      }
    });

    it('an order nobody accepted cannot be cancelled this way', async () => {
      await expect(cancel(await platformOrder({ status: 'pending' }))).rejects.toThrow('PLATFORM_ORDER_LOCKED');
    });
  });

  it('platform money goes back as platform money only (K3); money of the door also from the platform account (Amd9)', async () => {
    const { orderId } = await openBill({ sale: 9000, vendor: 1000, collect: 8000, due: 1000, type: 'cash' });
    await deliver(orderId);
    const rows = await many<{ id: string; payment_type: string }>('SELECT id, payment_type FROM payments WHERE order_id = $1', [orderId]);
    const platform = rows.find((r) => r.payment_type === 'platform')!;
    await pool.query(`UPDATE users SET password_hash = $2 WHERE id = $1`, [ADMIN, await (await import('../auth/password')).hashPassword('adminpass1234')]);
    const cash = rows.find((r) => r.payment_type === 'cash')!;
    const refund = async (paymentId: string, refundType: string): Promise<[number, string | undefined]> => {
      const res = await auth(request(app).post(`/payments/${paymentId}/refunds`)).send({
        amountCents: 500, refundType, reasonCode: 'other', idempotencyKey: randomUUID(), currentPassword: 'adminpass1234',
      });
      return [res.status, (res.body as { error?: { code: string } }).error?.code];
    };
    expect(await refund(platform.id, 'cash')).toEqual([409, 'REFUND_TYPE_MISMATCH']);
    expect(await refund(platform.id, 'platform')).toEqual([201, undefined]);
    expect(await refund(cash.id, 'platform')).toEqual([201, undefined]);
    expect(
      await many('SELECT p.payment_type::text AS paid, r.refund_type::text AS back FROM refunds r JOIN payments p ON p.id = r.payment_id WHERE p.order_id = $1 ORDER BY 1', [orderId]),
    ).toEqual([{ paid: 'cash', back: 'platform' }, { paid: 'platform', back: 'platform' }]);

    // The cash of any other bill: never.
    const [own, ownPayment] = [randomUUID(), randomUUID()];
    await pool.query(
      `INSERT INTO orders (id, tenant_id, order_no, order_type, status, total_cents, customer_id, takeaway_stage, planned_payment_type, store_date)
       VALUES ($1, $2, 9002, 'takeaway', 'paid', 5000, $3, 'delivered', 'cash', current_date)`,
      [own, T, CUSTOMER],
    );
    await pool.query(
      `INSERT INTO payments (id, tenant_id, order_id, payment_type, payment_scope, amount_cents, idempotency_key) VALUES ($1, $2, $3, 'cash', 'full', 5000, $4)`,
      [ownPayment, T, own, randomUUID()],
    );
    expect(await refund(ownPayment, 'platform')).toEqual([409, 'REFUND_TYPE_MISMATCH']);
  });
});
