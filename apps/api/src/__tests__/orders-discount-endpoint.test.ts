/**
 * ADR-064 PR-7 — giving a discount: who may, what is refused, and what a second hand on
 * the same bill (payment, new item, delivery, other cashier) can do to it.
 *
 * What a stored rule does to totals, shares, merge and move: orders-discount-total.test.ts.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type { Pool } from 'pg';
import type { Kysely } from 'kysely';
import type { Server as IoServer } from 'socket.io';
import { createPool, createKysely, type DB } from '@restoran-pos/db';
import { type DiscountRule } from '@restoran-pos/shared-domain';
import { buildApp } from '../app';
import { hashPassword } from '../auth/password';
import { ReceiptCanvas } from '../print/raster/canvas-render.js';
import { createAppTenantPool } from './helpers/appTenantPool';

const DB_URL = process.env['DATABASE_URL'];
const ACCESS_SECRET = 'test-secret-min-32-chars-please-be-long-enough';
const T = randomUUID();
const TAG = T.slice(0, 8);
const ROLES = ['admin', 'cashier', 'waiter', 'kitchen'] as const;
type Role = (typeof ROLES)[number];
const USER_ID: Record<Role, string> = {
  admin: randomUUID(),
  cashier: randomUUID(),
  waiter: randomUUID(),
  kitchen: randomUUID(),
};
const CATEGORY_ID = randomUUID();
const AREA_ID = randomUUID();
const CUSTOMER_ID = randomUUID();
/** price in kuruş → product id */
const PRODUCTS = new Map<number, string>(
  [3333, 5000].map((price) => [price, randomUUID()]),
);
const OTHER_TENANT = randomUUID();

describe.skipIf(DB_URL === undefined || DB_URL.length === 0)(
  'PUT /orders/:id/discount and discount on a new package (ADR-064 PR-7)',
  () => {
    let pool: Pool;
    let db: Kysely<DB>;
    let appDb: Kysely<DB>;
    let app: Express;
    let prevBypass: string | undefined;
    const token = {} as Record<Role, string>;
    const emit = vi.fn();

    beforeAll(async () => {
      prevBypass = process.env['E2E_BYPASS_LOGIN_LIMIT'];
      process.env['E2E_BYPASS_LOGIN_LIMIT'] = '1';
      pool = createPool({ connectionString: DB_URL! });
      db = createKysely(pool);
      const appPool = createAppTenantPool(DB_URL ?? '');
      appDb = createKysely(appPool);
      const to = vi.fn().mockReturnValue({ emit });
      app = buildApp({
        pool: appPool,
        db: appDb,
        accessSecret: ACCESS_SECRET,
        agentSecret: 'test-agent-secret-min-32-chars-please-long',
        tenantId: T,
        webOrigin: 'http://localhost:5173',
        io: { of: vi.fn().mockReturnValue({ to }) } as unknown as IoServer,
      });

      await db.insertInto('tenants').values({ id: T, name: `Disc ${TAG}`, slug: `de-${TAG}` }).execute();
      await db.insertInto('tenant_settings').values({ tenant_id: T }).execute();
      await db
        .insertInto('tenants')
        .values({ id: OTHER_TENANT, name: `Other ${TAG}`, slug: `deo-${TAG}` })
        .execute();
      await db.insertInto('tenant_settings').values({ tenant_id: OTHER_TENANT }).execute();
      const hash = await hashPassword('discountpass1234');
      await db
        .insertInto('users')
        .values(
          ROLES.map((role) => ({
            id: USER_ID[role],
            tenant_id: T,
            email: `${role}-de-${TAG}@example.com`,
            username: `${role}-de-${TAG}`,
            password_hash: hash,
            role,
          })),
        )
        .execute();
      await db.insertInto('areas').values({ id: AREA_ID, tenant_id: T, name: 'Salon' }).execute();
      await db.insertInto('categories').values({ id: CATEGORY_ID, tenant_id: T, name: 'Yemekler' }).execute();
      await db
        .insertInto('products')
        .values(
          [...PRODUCTS].map(([price, id]) => ({
            id,
            tenant_id: T,
            category_id: CATEGORY_ID,
            name: `Ürün ${price}`,
            price_cents: price,
            is_active: true,
          })),
        )
        .execute();
      await db.insertInto('customers').values({ id: CUSTOMER_ID, tenant_id: T, full_name: 'Test Müşteri' }).execute();

      for (const role of ROLES) {
        const res = await request(app)
          .post('/auth/login')
          .send({ email: `${role}-de-${TAG}@example.com`, password: 'discountpass1234' });
        expect(res.status).toBe(200);
        token[role] = res.body.accessToken as string;
      }
    });

    afterAll(async () => {
      for (const table of [
        'payment_items',
        'payments',
        'print_jobs',
        'order_item_attributes',
        'order_items',
        'order_item_batches',
        'orders',
        'order_no_counters',
        'audit_logs',
        'products',
        'categories',
        'customers',
        'tables',
        'areas',
        'refresh_tokens',
        'users',
        'tenant_settings',
      ]) {
        await pool.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [T]);
        await pool.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [OTHER_TENANT]);
      }
      await pool.query('DELETE FROM tenants WHERE id = ANY($1)', [[T, OTHER_TENANT]]);
      await db.destroy();
      await appDb.destroy();
      if (prevBypass === undefined) delete process.env['E2E_BYPASS_LOGIN_LIMIT'];
      else process.env['E2E_BYPASS_LOGIN_LIMIT'] = prevBypass;
    });

    beforeEach(() => emit.mockClear());
    // Not restoreAllMocks: that would also empty the socket mock of `beforeAll`.
    let receiptSpy: { mockRestore: () => void } | undefined;
    afterEach(() => receiptSpy?.mockRestore());

    // ── helpers ─────────────────────────────────────────────────────

    const TEN: DiscountRule = { type: 'percent', value: 10 };
    const amount = (value: number): DiscountRule => ({ type: 'amount', value });

    type Method = 'get' | 'post' | 'patch' | 'put';
    function call(method: Method, url: string, body?: object, role: Role = 'admin'): request.Test {
      const req = request(app)[method](url).set('Authorization', `Bearer ${token[role]}`);
      return body === undefined ? req : req.send(body);
    }

    const line = (price: number, quantity = 1): object => ({
      productId: PRODUCTS.get(price)!,
      quantity,
    });

    /** A table with one bill of 2 × 50,00 (or the given lines). */
    async function newBill(items: object[] = [line(5000, 2)]): Promise<string> {
      const tableId = randomUUID();
      await db
        .insertInto('tables')
        .values({ id: tableId, tenant_id: T, code: `E-${tableId.slice(0, 6)}`, capacity: 4, area_id: AREA_ID })
        .execute();
      const res = await call('post', '/orders', { tableId, orderType: 'dine_in', items });
      expect(res.status).toBe(201);
      return res.body.data.order.id as string;
    }

    const packageBody = (extra: object = {}): object => ({
      type: 'takeaway',
      customerId: CUSTOMER_ID,
      plannedPaymentType: 'cash',
      items: [line(5000, 2)],
      ...extra,
    });

    async function newPackage(): Promise<string> {
      const res = await call('post', '/orders', packageBody());
      expect(res.status).toBe(201);
      return res.body.data.id as string;
    }

    const setDiscount = (
      orderId: string,
      discount: DiscountRule | null,
      expectedTotalCents: number,
      role: Role = 'cashier',
    ): request.Test => call('put', `/orders/${orderId}/discount`, { discount, expectedTotalCents }, role);

    async function give(orderId: string, rule: DiscountRule | null, expected: number): Promise<void> {
      const res = await setDiscount(orderId, rule, expected);
      expect(res.status).toBe(200);
    }

    const pay = (orderId: string, amountCents: number): request.Test =>
      call('post', '/payments', {
        orderId,
        paymentType: 'cash',
        paymentScope: 'full',
        amountCents,
        idempotencyKey: randomUUID(),
      });

    const deliver = async (orderId: string): Promise<request.Response> => {
      await call('patch', `/orders/${orderId}/takeaway-stage`, { stage: 'out_for_delivery' });
      return call('patch', `/orders/${orderId}/takeaway-stage`, { stage: 'delivered' });
    };

    interface Row {
      status: string;
      total_cents: number;
      discount_type: string | null;
      discount_value: number | null;
      discount_cents: number;
      discount_by_user_id: string | null;
      discount_by_name: string | null;
      discounted_at: Date | null;
    }
    async function rowOf(orderId: string): Promise<Row> {
      const { rows } = await pool.query(
        `SELECT status, total_cents, discount_type, discount_value, discount_cents,
                discount_by_user_id, discount_by_name, discounted_at
           FROM orders WHERE id = $1`,
        [orderId],
      );
      return rows[0] as Row;
    }

    async function discountAudits(
      orderId: string,
    ): Promise<Array<{ event_type: string; actor_user_id: string; payload: Record<string, unknown> }>> {
      const { rows } = await pool.query(
        `SELECT event_type, actor_user_id, payload FROM audit_logs
          WHERE tenant_id = $1 AND entity_id = $2 AND event_type LIKE 'order.discount%'
          ORDER BY created_at, id`,
        [T, orderId],
      );
      return rows;
    }

    async function countOf(table: 'payments' | 'print_jobs' | 'orders'): Promise<number> {
      const { rows } = await pool.query(
        `SELECT count(*)::int AS n FROM ${table} WHERE tenant_id = $1`,
        [T],
      );
      return rows[0].n as number;
    }

    /** Lines with a label and an amount, as drawn on every receipt from now on. */
    function watchReceipts(): string[][] {
      const rows: string[][] = [];
      const original = ReceiptCanvas.prototype.leftRight as (...a: unknown[]) => unknown;
      receiptSpy = vi.spyOn(ReceiptCanvas.prototype, 'leftRight').mockImplementation(function (
        this: ReceiptCanvas,
        ...args: unknown[]
      ) {
        const texts = args.filter((a): a is string => typeof a === 'string');
        if (/^(Ara Toplam|İndirim|TUTAR)/.test(texts[0] ?? '')) rows.push(texts);
        return original.apply(this, args);
      } as never);
      return rows;
    }

    /** Whatever happened: total + discount = live items, and nobody paid too much. */
    async function expectSound(orderId: string): Promise<void> {
      const { rows } = await pool.query(
        `SELECT o.total_cents + o.discount_cents AS gross, o.total_cents AS total,
                (SELECT COALESCE(SUM(i.total_cents), 0)::int FROM order_items i
                  WHERE i.order_id = o.id AND i.status <> 'cancelled' AND NOT i.is_comped) AS items,
                (SELECT COALESCE(SUM(p.amount_cents), 0)::int FROM payments p
                  WHERE p.order_id = o.id AND p.voided_at IS NULL) AS paid
           FROM orders o WHERE o.id = $1`,
        [orderId],
      );
      expect(rows[0].gross).toBe(rows[0].items);
      expect(rows[0].paid).toBeLessThanOrEqual(rows[0].total);
    }

    const refused = async (req: request.Test, code: string, orderId: string): Promise<void> => {
      const before = await rowOf(orderId);
      const audits = (await discountAudits(orderId)).length;
      const res = await req;
      expect(res.body.error?.code).toBe(code);
      expect(res.status).toBe(409);
      expect(await rowOf(orderId)).toEqual(before);
      expect(await discountAudits(orderId)).toHaveLength(audits);
      expect(emit).not.toHaveBeenCalledWith(
        'orders.statusChanged',
        expect.objectContaining({ orderId }),
      );
    };

    // ── give, change, remove ────────────────────────────────────────

    describe('give, change, remove', () => {
      it('the cashier gives 10%: total, giver, audit, live update', async () => {
        const orderId = await newBill();
        emit.mockClear();
        const res = await setDiscount(orderId, TEN, 10_000);
        expect(res.status).toBe(200);
        expect(res.body.data).toMatchObject({
          id: orderId,
          subtotalCents: 10_000,
          discountCents: 1_000,
          totalCents: 9_000,
        });
        expect(await rowOf(orderId)).toEqual({
          status: 'open',
          total_cents: 9_000,
          discount_type: 'percent',
          discount_value: 10,
          discount_cents: 1_000,
          discount_by_user_id: USER_ID.cashier,
          discount_by_name: `cashier-de-${TAG}`,
          discounted_at: expect.any(Date),
        });
        const audits = await discountAudits(orderId);
        expect(audits).toHaveLength(1);
        expect(audits[0]).toMatchObject({
          event_type: 'order.discount_applied',
          actor_user_id: USER_ID.cashier,
        });
        expect(audits[0]!.payload).toEqual({
          order_id: orderId,
          discount_type: 'percent',
          discount_value: 10,
          discount_cents: 1_000,
          discount_type_before: null,
          discount_value_before: null,
          discount_cents_before: 0,
          total_cents: 9_000,
        });
        expect(emit).toHaveBeenCalledWith(
          'orders.statusChanged',
          expect.objectContaining({ orderId, paid: false }),
        );
      });

      it('a new discount replaces the old one, the audit keeps both', async () => {
        const orderId = await newBill();
        await give(orderId, TEN, 10_000);
        await give(orderId, amount(2_500), 9_000);
        expect(await rowOf(orderId)).toMatchObject({
          total_cents: 7_500,
          discount_type: 'amount',
          discount_value: 2_500,
          discount_cents: 2_500,
        });
        expect((await discountAudits(orderId))[1]!.payload).toMatchObject({
          discount_type_before: 'percent',
          discount_value_before: 10,
          discount_cents_before: 1_000,
          discount_cents: 2_500,
          total_cents: 7_500,
        });
      });

      it('removing it leaves no trace on the bill, only in the audit', async () => {
        const orderId = await newBill();
        await give(orderId, TEN, 10_000);
        await give(orderId, null, 9_000);
        expect(await rowOf(orderId)).toEqual({
          status: 'open',
          total_cents: 10_000,
          discount_type: null,
          discount_value: null,
          discount_cents: 0,
          discount_by_user_id: null,
          discount_by_name: null,
          discounted_at: null,
        });
        const audits = await discountAudits(orderId);
        expect(audits.map((a) => a.event_type)).toEqual([
          'order.discount_applied',
          'order.discount_removed',
        ]);
        expect(audits[1]!.payload).toMatchObject({ discount_cents_before: 1_000, total_cents: 10_000 });
      });

      it('the same request twice: one discount, one audit record, one live update', async () => {
        const orderId = await newBill();
        emit.mockClear();
        await give(orderId, TEN, 10_000);
        const again = await setDiscount(orderId, TEN, 10_000);
        expect(again.status).toBe(200);
        expect(again.body.data.totalCents).toBe(9_000);
        expect(await discountAudits(orderId)).toHaveLength(1);
        expect(emit.mock.calls.filter(([name]) => name === 'orders.statusChanged')).toHaveLength(1);
      });

      it('removing a discount that is not there is fine and writes nothing', async () => {
        const orderId = await newBill();
        await give(orderId, null, 10_000);
        expect(await discountAudits(orderId)).toHaveLength(0);
      });

      it('100%: no payment, the table closes', async () => {
        const orderId = await newBill();
        await give(orderId, { type: 'percent', value: 100 }, 10_000);
        const payments = await countOf('payments');
        const close = await call('patch', `/orders/${orderId}`, { status: 'paid' });
        expect(close.status).toBe(200);
        expect(await rowOf(orderId)).toMatchObject({ status: 'paid', total_cents: 0 });
        expect(await countOf('payments')).toBe(payments);
      });

      it('the name stays when the user is deleted', async () => {
        const userId = randomUUID();
        await db
          .insertInto('users')
          .values({
            id: userId,
            tenant_id: T,
            email: `gone-${TAG}@example.com`,
            username: `gone-${TAG}`,
            password_hash: await hashPassword('discountpass1234'),
            role: 'cashier',
          })
          .execute();
        const login = await request(app)
          .post('/auth/login')
          .send({ email: `gone-${TAG}@example.com`, password: 'discountpass1234' });
        const orderId = await newBill();
        const res = await request(app)
          .put(`/orders/${orderId}/discount`)
          .set('Authorization', `Bearer ${login.body.accessToken}`)
          .send({ discount: TEN, expectedTotalCents: 10_000 });
        expect(res.status).toBe(200);
        await pool.query('DELETE FROM users WHERE id = $1', [userId]);
        expect(await rowOf(orderId)).toMatchObject({
          discount_by_user_id: null,
          discount_by_name: `gone-${TAG}`,
          discount_cents: 1_000,
        });
      });
    });

    // ── refused ─────────────────────────────────────────────────────

    describe('refused', () => {
      it('the bill is not what the screen showed → ORDER_TOTAL_CHANGED', async () => {
        const orderId = await newBill();
        await call('post', `/orders/${orderId}/items`, { items: [line(3333)] });
        emit.mockClear();
        await refused(setDiscount(orderId, TEN, 10_000), 'ORDER_TOTAL_CHANGED', orderId);
      });

      it('more than the bill, or nothing to discount → DISCOUNT_EXCEEDS_TOTAL', async () => {
        const orderId = await newBill();
        emit.mockClear();
        await refused(setDiscount(orderId, amount(10_001), 10_000), 'DISCOUNT_EXCEEDS_TOTAL', orderId);
        await give(orderId, amount(10_000), 10_000);

        const comped = await newBill([line(5000)]);
        const { rows } = await pool.query('SELECT id FROM order_items WHERE order_id = $1', [comped]);
        await call('patch', `/orders/${comped}/items/${rows[0].id}`, { isComped: true });
        emit.mockClear();
        await refused(setDiscount(comped, TEN, 0), 'DISCOUNT_EXCEEDS_TOTAL', comped);
      });

      it('a closed bill → ORDER_ALREADY_CLOSED, also for the rule it already has', async () => {
        const orderId = await newBill();
        await give(orderId, TEN, 10_000);
        await pay(orderId, 9_000);
        await call('patch', `/orders/${orderId}`, { status: 'paid' });
        expect((await rowOf(orderId)).status).toBe('paid');
        emit.mockClear();
        await refused(setDiscount(orderId, null, 9_000), 'ORDER_ALREADY_CLOSED', orderId);
        await refused(setDiscount(orderId, TEN, 9_000), 'ORDER_ALREADY_CLOSED', orderId);
      });

      it('after a payment: more is fine down to what was paid, less and none are not (K5)', async () => {
        const orderId = await newBill();
        const paid = await pay(orderId, 6_000);
        expect(paid.status).toBe(201);
        await give(orderId, TEN, 10_000);

        emit.mockClear();
        await refused(setDiscount(orderId, amount(4_001), 9_000), 'ORDER_TOTAL_BELOW_PAID', orderId);
        await refused(setDiscount(orderId, { type: 'percent', value: 9 }, 9_000), 'ORDER_HAS_PAYMENTS', orderId);
        await refused(setDiscount(orderId, null, 9_000), 'ORDER_HAS_PAYMENTS', orderId);

        // Exactly what was paid: the bill stays open until somebody closes it.
        await give(orderId, amount(4_000), 9_000);
        expect(await rowOf(orderId)).toMatchObject({ status: 'open', total_cents: 6_000 });

        const voided = await call('post', `/payments/${paid.body.data.payment.id}/void`, {
          reasonCode: 'wrong_amount',
        });
        expect(voided.status).toBe(200);
        await give(orderId, null, 6_000);
        expect((await rowOf(orderId)).total_cents).toBe(10_000);
      });

      it.each(['waiter', 'kitchen'] as const)('%s → 403', async (role) => {
        const orderId = await newBill();
        const res = await setDiscount(orderId, TEN, 10_000, role);
        expect(res.status).toBe(403);
        expect((await rowOf(orderId)).discount_cents).toBe(0);
      });

      it('a bill of another restaurant → 404, untouched', async () => {
        const orderId = randomUUID();
        await pool.query(
          `INSERT INTO orders (id, tenant_id, order_type, status, order_no, store_date, total_cents)
           VALUES ($1, $2, 'dine_in', 'open', 1, CURRENT_DATE, 10000)`,
          [orderId, OTHER_TENANT],
        );
        const res = await setDiscount(orderId, TEN, 10_000);
        expect(res.status).toBe(404);
        expect(res.body.error.code).toBe('ORDER_NOT_FOUND');
        expect(await rowOf(orderId)).toMatchObject({ discount_type: null, total_cents: 10_000 });
      });

      it.each([
        ['0%', { discount: { type: 'percent', value: 0 }, expectedTotalCents: 10_000 }],
        ['101%', { discount: { type: 'percent', value: 101 }, expectedTotalCents: 10_000 }],
        ['half a percent', { discount: { type: 'percent', value: 1.5 }, expectedTotalCents: 10_000 }],
        ['0 kuruş', { discount: { type: 'amount', value: 0 }, expectedTotalCents: 10_000 }],
        ['past int4', { discount: { type: 'amount', value: 2_147_483_648 }, expectedTotalCents: 10_000 }],
        ['unknown type', { discount: { type: 'gift', value: 5 }, expectedTotalCents: 10_000 }],
        ['no discount field', { expectedTotalCents: 10_000 }],
        ['no expected total', { discount: { type: 'percent', value: 10 } }],
      ])('%s → 400', async (_name, body) => {
        const orderId = await newBill();
        const res = await call('put', `/orders/${orderId}/discount`, body);
        expect(res.status).toBe(400);
        expect((await rowOf(orderId)).discount_type).toBeNull();
      });
    });

    // ── packages ────────────────────────────────────────────────────

    describe('packages', () => {
      it('giving and removing print the package receipt again, a repeat does not', async () => {
        const orderId = await newPackage();
        const jobs = await countOf('print_jobs');
        const rows = watchReceipts();
        await give(orderId, TEN, 10_000);
        expect(rows).toEqual([
          ['Ara Toplam', '100,00 ₺'],
          ['İndirim (%10)', '-10,00 ₺'],
          ['TUTAR', '90,00 ₺'],
        ]);
        expect(await countOf('print_jobs')).toBe(jobs + 1);
        await give(orderId, TEN, 10_000);
        expect(await countOf('print_jobs')).toBe(jobs + 1);

        rows.length = 0;
        await give(orderId, null, 9_000);
        expect(rows).toEqual([['TUTAR', '100,00 ₺']]);
        expect(await countOf('print_jobs')).toBe(jobs + 2);
      });

      it('printPacking: false leaves the receipt to a later request of the same save', async () => {
        const orderId = await newPackage();
        const jobs = await countOf('print_jobs');
        const res = await call('put', `/orders/${orderId}/discount`, {
          discount: TEN,
          expectedTotalCents: 10_000,
          printPacking: false,
        });
        expect(res.status).toBe(200);
        expect((await rowOf(orderId)).total_cents).toBe(9_000);
        expect(await countOf('print_jobs')).toBe(jobs);
      });

      it('a discount on a table prints nothing', async () => {
        const orderId = await newBill();
        const jobs = await countOf('print_jobs');
        await give(orderId, TEN, 10_000);
        expect(await countOf('print_jobs')).toBe(jobs);
      });

      it('on the way: still possible, delivery collects the new total', async () => {
        const orderId = await newPackage();
        await call('patch', `/orders/${orderId}/takeaway-stage`, { stage: 'out_for_delivery' });
        await give(orderId, TEN, 10_000);
        await call('patch', `/orders/${orderId}/takeaway-stage`, { stage: 'delivered' });
        expect((await rowOf(orderId)).status).toBe('paid');
        const { rows } = await pool.query('SELECT amount_cents FROM payments WHERE order_id = $1', [orderId]);
        expect(rows).toEqual([{ amount_cents: 9_000 }]);
      });

      it('100%: delivery closes it without a payment', async () => {
        const orderId = await newPackage();
        await give(orderId, { type: 'percent', value: 100 }, 10_000);
        expect((await deliver(orderId)).status).toBe(200);
        expect((await rowOf(orderId)).status).toBe('paid');
        const { rows } = await pool.query('SELECT id FROM payments WHERE order_id = $1', [orderId]);
        expect(rows).toHaveLength(0);
      });

      it('created with a discount: answer, first receipt, audit and live update carry the net total', async () => {
        const receipt = watchReceipts();
        const res = await call('post', '/orders', packageBody({ discount: TEN }), 'cashier');
        expect(res.status).toBe(201);
        expect(res.body.data).toMatchObject({
          subtotalCents: 10_000,
          discountCents: 1_000,
          totalCents: 9_000,
        });
        expect(receipt).toEqual([
          ['Ara Toplam', '100,00 ₺'],
          ['İndirim (%10)', '-10,00 ₺'],
          ['TUTAR', '90,00 ₺'],
        ]);
        const orderId = res.body.data.id as string;
        expect((await rowOf(orderId)).discount_by_name).toBe(`cashier-de-${TAG}`);
        const { rows } = await pool.query(
          `SELECT payload FROM audit_logs WHERE entity_id = $1 AND event_type = 'order.created'`,
          [orderId],
        );
        expect(rows[0].payload.total_cents).toBe(9_000);
        expect(await discountAudits(orderId)).toHaveLength(1);
        expect(emit).toHaveBeenCalledWith(
          'orders.created',
          expect.objectContaining({ orderId, total_cents: 9_000 }),
        );
      });

      it('created twice with the same key: one order, one discount record', async () => {
        const body = packageBody({ discount: TEN, idempotencyKey: randomUUID() });
        const first = await call('post', '/orders', body);
        const second = await call('post', '/orders', body);
        expect([first.status, second.status]).toEqual([201, 200]);
        expect(second.body.data).toMatchObject({ id: first.body.data.id, totalCents: 9_000 });
        expect(await discountAudits(first.body.data.id as string)).toHaveLength(1);
      });

      it('created with too much discount → 409 and no order at all', async () => {
        const orders = await countOf('orders');
        const jobs = await countOf('print_jobs');
        const res = await call('post', '/orders', packageBody({ discount: amount(10_001) }));
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('DISCOUNT_EXCEEDS_TOTAL');
        expect(await countOf('orders')).toBe(orders);
        expect(await countOf('print_jobs')).toBe(jobs);
      });

      it('a waiter creates packages, but not with a discount', async () => {
        const orders = await countOf('orders');
        const res = await call('post', '/orders', packageBody({ discount: TEN }), 'waiter');
        expect(res.status).toBe(403);
        expect(await countOf('orders')).toBe(orders);
        expect((await call('post', '/orders', packageBody(), 'waiter')).status).toBe(201);
      });
    });

    // ── two hands on one bill ───────────────────────────────────────

    describe('at the same time', () => {
      it('waits for the other hand and then sees its result (order lock)', async () => {
        const orderId = await newBill();
        const other = await pool.connect();
        try {
          await other.query('BEGIN');
          await other.query('SELECT id FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
          await other.query(
            `UPDATE order_items SET quantity = 3, total_cents = 15000 WHERE order_id = $1`,
            [orderId],
          );
          await other.query('UPDATE orders SET total_cents = 15000 WHERE id = $1', [orderId]);

          const pending = setDiscount(orderId, TEN, 10_000).then((r) => r);
          // Commit only once the request is really waiting for our lock.
          await vi.waitFor(
            async () => {
              const { rows } = await pool.query(
                `SELECT count(*)::int AS n FROM pg_stat_activity
                  WHERE wait_event_type = 'Lock' AND $1 = ANY(pg_blocking_pids(pid))`,
                [(other as unknown as { processID: number }).processID],
              );
              expect(rows[0].n).toBe(1);
            },
            { timeout: 5_000, interval: 20 },
          );
          await other.query('COMMIT');

          const res = await pending;
          expect(res.body.error?.code).toBe('ORDER_TOTAL_CHANGED');
          expect(await rowOf(orderId)).toMatchObject({ total_cents: 15_000, discount_type: null });
        } finally {
          await other.query('ROLLBACK');
          other.release();
        }
      });

      const ROUNDS = Array.from({ length: 6 }, (_, i) => i);

      it.each(ROUNDS)('discount and full payment (%i)', async () => {
        const orderId = await newBill();
        const [d, p] = await Promise.all([setDiscount(orderId, TEN, 10_000), pay(orderId, 10_000)]);
        // Either the discount came first and 100,00 is too much, or the money did.
        expect([200, 409]).toContain(d.status);
        if (d.status === 200) {
          expect([p.status, p.body.error?.code]).toEqual([400, 'PAYMENT_EXCEEDS_TOTAL']);
        } else {
          expect([p.status, d.body.error.code]).toEqual([201, 'ORDER_TOTAL_BELOW_PAID']);
        }
        await expectSound(orderId);
      });

      it.each(ROUNDS)('discount and a new item (%i)', async () => {
        const orderId = await newBill();
        const [d, i] = await Promise.all([
          setDiscount(orderId, TEN, 10_000),
          call('post', `/orders/${orderId}/items`, { items: [line(3333)] }, 'waiter'),
        ]);
        expect(i.status).toBe(200);
        if (d.status !== 200) expect(d.body.error.code).toBe('ORDER_TOTAL_CHANGED');
        expect(await rowOf(orderId)).toMatchObject({ total_cents: d.status === 200 ? 12_000 : 13_333 });
        await expectSound(orderId);
      });

      it.each(ROUNDS)('discount and delivery (%i)', async () => {
        const orderId = await newPackage();
        await call('patch', `/orders/${orderId}/takeaway-stage`, { stage: 'out_for_delivery' });
        const [d, s] = await Promise.all([
          setDiscount(orderId, TEN, 10_000),
          call('patch', `/orders/${orderId}/takeaway-stage`, { stage: 'delivered' }),
        ]);
        expect(s.status).toBe(200);
        const { rows } = await pool.query('SELECT amount_cents FROM payments WHERE order_id = $1', [orderId]);
        expect(rows).toEqual([{ amount_cents: d.status === 200 ? 9_000 : 10_000 }]);
        if (d.status !== 200) expect(d.body.error.code).toBe('ORDER_ALREADY_CLOSED');
        await expectSound(orderId);
      });

      it.each(ROUNDS)('two cashiers (%i)', async () => {
        const orderId = await newBill();
        const results = await Promise.all([
          setDiscount(orderId, TEN, 10_000),
          setDiscount(orderId, amount(3_000), 10_000, 'admin'),
        ]);
        expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
        expect(results.find((r) => r.status === 409)!.body.error.code).toBe('ORDER_TOTAL_CHANGED');
        expect(await discountAudits(orderId)).toHaveLength(1);
        await expectSound(orderId);
      });
    });
  },
);
