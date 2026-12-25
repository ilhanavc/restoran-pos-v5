/**
 * ADR-064 PR-2 — one place computes the order total, and it knows the discount.
 *
 * There is no discount endpoint yet (PR-7), so the rule is written straight into the
 * row. Whatever happens to the items afterwards goes through the real endpoints:
 *   - total_cents + discount_cents = sum of the live items, after every write path
 *   - the SQL result equals the pure `applyDiscount`
 *   - paying by item: the shares add up to the total in any order (K4)
 *   - a discounted bill cannot be merged or have items moved, in either direction (K7)
 *   - the giver's name reaches managers and cashiers only
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type { Pool } from 'pg';
import type { Kysely } from 'kysely';
import type { Server as IoServer } from 'socket.io';
import { createPool, createKysely, type DB } from '@restoran-pos/db';
import { applyDiscount, type DiscountRule } from '@restoran-pos/shared-domain';
import { MAX_UNIT_PRICE_CENTS } from '@restoran-pos/shared-types';
import { buildApp } from '../app';
import { hashPassword } from '../auth/password';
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
  [3333, 5000, 1, 99, 12_345].map((price) => [price, randomUUID()]),
);
const GIVER = 'İndirimi Yapan';

describe.skipIf(DB_URL === undefined || DB_URL.length === 0)(
  'order total with a discount (ADR-064 PR-2)',
  () => {
    let pool: Pool;
    let db: Kysely<DB>;
    let appDb: Kysely<DB>;
    let app: Express;
    let prevBypass: string | undefined;
    const token = {} as Record<Role, string>;

    beforeAll(async () => {
      prevBypass = process.env['E2E_BYPASS_LOGIN_LIMIT'];
      process.env['E2E_BYPASS_LOGIN_LIMIT'] = '1';
      pool = createPool({ connectionString: DB_URL! });
      db = createKysely(pool);
      const appPool = createAppTenantPool(DB_URL ?? '');
      appDb = createKysely(appPool);
      const to = vi.fn().mockReturnValue({ emit: vi.fn() });
      app = buildApp({
        pool: appPool,
        db: appDb,
        accessSecret: ACCESS_SECRET,
        agentSecret: 'test-agent-secret-min-32-chars-please-long',
        tenantId: T,
        webOrigin: 'http://localhost:5173',
        io: { of: vi.fn().mockReturnValue({ to }) } as unknown as IoServer,
      });

      await db.insertInto('tenants').values({ id: T, name: `Disc ${TAG}`, slug: `dt-${TAG}` }).execute();
      await db.insertInto('tenant_settings').values({ tenant_id: T }).execute();
      const hash = await hashPassword('discountpass1234');
      await db
        .insertInto('users')
        .values(
          ROLES.map((role) => ({
            id: USER_ID[role],
            tenant_id: T,
            email: `${role}-dt-${TAG}@example.com`,
            username: `${role}-dt-${TAG}`,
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
          .send({ email: `${role}-dt-${TAG}@example.com`, password: 'discountpass1234' });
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
      }
      await pool.query('DELETE FROM tenants WHERE id = $1', [T]);
      await db.destroy();
      await appDb.destroy();
      if (prevBypass === undefined) delete process.env['E2E_BYPASS_LOGIN_LIMIT'];
      else process.env['E2E_BYPASS_LOGIN_LIMIT'] = prevBypass;
    });

    // ── helpers ─────────────────────────────────────────────────────

    type Method = 'get' | 'post' | 'patch';
    function call(method: Method, url: string, body?: object, role: Role = 'admin'): request.Test {
      const req = request(app)[method](url).set('Authorization', `Bearer ${token[role]}`);
      return body === undefined ? req : req.send(body);
    }

    async function newTable(): Promise<string> {
      const id = randomUUID();
      await db
        .insertInto('tables')
        .values({ id, tenant_id: T, code: `D-${id.slice(0, 6)}`, capacity: 4, area_id: AREA_ID })
        .execute();
      return id;
    }

    const line = (price: number, quantity = 1): object => ({
      productId: PRODUCTS.get(price)!,
      quantity,
    });

    interface Bill {
      orderId: string;
      tableId: string;
      /** In the order they were sent. */
      items: Array<{ id: string; price: number; quantity: number }>;
    }

    async function newBill(lines: Array<[price: number, quantity: number]>): Promise<Bill> {
      const tableId = await newTable();
      const res = await call('post', '/orders', {
        tableId,
        orderType: 'dine_in',
        items: lines.map(([price, quantity]) => line(price, quantity)),
      });
      expect(res.status).toBe(201);
      const rows = res.body.data.items as Array<{ id: string; unit_price_cents: number; quantity: number }>;
      return {
        orderId: res.body.data.order.id as string,
        tableId,
        // One INSERT, one created_at: the rows come back in no fixed order.
        items: lines.map(([price, quantity]) => {
          const at = rows.findIndex((r) => r.unit_price_cents === price && r.quantity === quantity);
          return { id: rows.splice(at, 1)[0]!.id, price, quantity };
        }),
      };
    }

    async function subtotalOf(orderId: string): Promise<number> {
      const { rows } = await pool.query(
        `SELECT COALESCE(SUM(total_cents), 0)::int AS s FROM order_items
          WHERE order_id = $1 AND status <> 'cancelled' AND NOT is_comped`,
        [orderId],
      );
      return rows[0].s as number;
    }

    async function totals(orderId: string): Promise<{ total: number; discount: number }> {
      const { rows } = await pool.query(
        'SELECT total_cents, discount_cents FROM orders WHERE id = $1',
        [orderId],
      );
      return { total: rows[0].total_cents as number, discount: rows[0].discount_cents as number };
    }

    /** What PR-7's endpoint will write: the rule and its result, together. */
    async function giveDiscount(orderId: string, rule: DiscountRule): Promise<void> {
      const r = applyDiscount(await subtotalOf(orderId), rule);
      await pool.query(
        `UPDATE orders SET discount_type = $2, discount_value = $3, discount_cents = $4,
                total_cents = $5, discount_by_user_id = $6, discount_by_name = $7,
                discounted_at = now()
          WHERE id = $1`,
        [orderId, rule.type, rule.value, r.discountCents, r.totalCents, USER_ID.cashier, GIVER],
      );
    }

    async function expectConsistent(orderId: string, rule: DiscountRule | null): Promise<void> {
      const expected = applyDiscount(await subtotalOf(orderId), rule);
      expect(await totals(orderId)).toEqual({
        total: expected.totalCents,
        discount: expected.discountCents,
      });
    }

    const patchItem = (b: Bill, i: number, body: object): request.Test =>
      call('patch', `/orders/${b.orderId}/items/${b.items[i]!.id}`, body);

    interface Remaining {
      items_remaining_gross_cents: number;
      items_remaining_net_cents: number;
      order_total_cents: number;
      remaining_total_cents: number;
    }
    async function splitTotals(orderId: string): Promise<Remaining> {
      const res = await call('get', `/payments/orders/${orderId}/split-state`);
      expect(res.status).toBe(200);
      return res.body.data.totals as Remaining;
    }

    function payItems(
      orderId: string,
      allocations: Array<{ orderItemId: string; quantity: number }>,
      amountCents: number,
    ): request.Test {
      return call('post', '/payments', {
        orderId,
        paymentType: 'cash',
        paymentScope: 'item',
        amountCents,
        idempotencyKey: randomUUID(),
        itemAllocations: allocations,
      });
    }

    /** The share as the screen will compute it: from split-state, not from the menu. */
    async function shareOf(orderId: string, gross: number): Promise<number> {
      const t = await splitTotals(orderId);
      return Math.floor(
        (2 * gross * t.items_remaining_net_cents + t.items_remaining_gross_cents) /
          (2 * t.items_remaining_gross_cents),
      );
    }

    // ── one place computes the total ────────────────────────────────

    describe('every write path keeps total + discount = items', () => {
      const RULES: Array<[string, DiscountRule | null]> = [
        ['no discount', null],
        ['10%', { type: 'percent', value: 10 }],
        ['33%', { type: 'percent', value: 33 }],
        ['100%', { type: 'percent', value: 100 }],
        ['amount', { type: 'amount', value: 4_000 }],
      ];

      it.each(RULES)('%s: add, quantity, price, comp, uncomp, cancel', async (_name, rule) => {
        const b = await newBill([[3333, 1], [5000, 2], [99, 3]]);
        if (rule !== null) await giveDiscount(b.orderId, rule);
        await expectConsistent(b.orderId, rule);

        const steps: Array<() => request.Test> = [
          () => call('post', `/orders/${b.orderId}/items`, { items: [line(12_345), line(1, 7)] }),
          () => patchItem(b, 0, { quantity: 3 }),
          () => patchItem(b, 1, { unitPriceCents: 4_321 }),
          () => patchItem(b, 1, { isComped: true }),
          () => patchItem(b, 1, { isComped: false }),
          () => patchItem(b, 2, { status: 'cancelled' }),
        ];
        for (const step of steps) {
          const before = await subtotalOf(b.orderId);
          const res = await step();
          expect([200, 201]).toContain(res.status);
          // The step must really move the subtotal, otherwise it proves nothing.
          expect(await subtotalOf(b.orderId)).not.toBe(before);
          await expectConsistent(b.orderId, rule);
        }
      });

      it('random baskets: SQL and applyDiscount agree to the kuruş', async () => {
        const b = await newBill([[5000, 1]]);
        // Deterministic pseudo-random prices, odd kuruş values included.
        let seed = 64;
        const next = (max: number): number => {
          seed = (seed * 48_271) % 2_147_483_647;
          return seed % max;
        };
        for (let i = 0; i < 25; i += 1) {
          const rule: DiscountRule =
            i % 3 === 2
              ? { type: 'amount', value: 1 + next(900_000) }
              : { type: 'percent', value: 1 + next(100) };
          await giveDiscount(b.orderId, rule);
          const res = await patchItem(b, 0, { unitPriceCents: 1 + next(700_000) });
          expect(res.status).toBe(200);
          await expectConsistent(b.orderId, rule);
        }
      });

      it('percent of a very large bill does not overflow', async () => {
        const b = await newBill([[5000, 2]]);
        await giveDiscount(b.orderId, { type: 'percent', value: 99 });
        // The highest price the API accepts; subtotal × 99 passes int4.
        const res = await patchItem(b, 0, { unitPriceCents: MAX_UNIT_PRICE_CENTS });
        expect(res.status).toBe(200);
        expect(await totals(b.orderId)).toEqual({ total: 433_835, discount: 42_949_673 });
      });

      it('an amount is cut at the subtotal and comes back when the bill grows', async () => {
        const b = await newBill([[5000, 1], [3333, 1]]);
        await giveDiscount(b.orderId, { type: 'amount', value: 4_000 });
        await patchItem(b, 0, { status: 'cancelled' });
        expect(await totals(b.orderId)).toEqual({ total: 0, discount: 3_333 });
        await call('post', `/orders/${b.orderId}/items`, { items: [line(5000)] });
        expect(await totals(b.orderId)).toEqual({ total: 4_333, discount: 4_000 });
      });

      it('cancelling a discounted dine-in order leaves neither total nor discount', async () => {
        const b = await newBill([[5000, 1]]);
        await giveDiscount(b.orderId, { type: 'percent', value: 10 });
        const res = await call('patch', `/orders/${b.orderId}`, { status: 'cancelled' });
        expect(res.status).toBe(200);
        expect(await totals(b.orderId)).toEqual({ total: 0, discount: 0 });
      });

      it('cancelling a discounted takeaway leaves neither total nor discount', async () => {
        const created = await call('post', '/orders', {
          type: 'takeaway',
          customerId: CUSTOMER_ID,
          plannedPaymentType: 'cash',
          items: [line(5000)],
        });
        expect(created.status).toBe(201);
        const orderId = created.body.data.id as string;
        await giveDiscount(orderId, { type: 'percent', value: 10 });
        const res = await call('post', `/orders/${orderId}/cancel`, {});
        expect(res.status).toBe(200);
        expect(await totals(orderId)).toEqual({ total: 0, discount: 0 });
      });
    });

    // ── paying by item (K4) ─────────────────────────────────────────

    describe('paying by item', () => {
      const TEN: DiscountRule = { type: 'percent', value: 10 };

      it.each([
        [[0, 1, 2]],
        [[2, 0, 1]],
        [[1, 2, 0]],
      ])('3 × 33,33 with 10%%, order %j: the shares add up and the table closes', async (order) => {
        const b = await newBill([[3333, 1], [3333, 1], [3333, 1]]);
        await giveDiscount(b.orderId, TEN);
        const { total } = await totals(b.orderId);
        expect(total).toBe(8_999);

        let paid = 0;
        for (const i of order) {
          const share = await shareOf(b.orderId, 3333);
          const res = await payItems(b.orderId, [{ orderItemId: b.items[i]!.id, quantity: 1 }], share);
          expect(res.status).toBe(201);
          paid += share;
        }
        expect(paid).toBe(total);
        const close = await call('patch', `/orders/${b.orderId}`, { status: 'paid' });
        expect(close.status).toBe(200);
      });

      it('payment_items keeps the list price, payments the discounted amount', async () => {
        const b = await newBill([[5000, 2]]);
        await giveDiscount(b.orderId, TEN);
        const res = await payItems(b.orderId, [{ orderItemId: b.items[0]!.id, quantity: 1 }], 4_500);
        expect(res.status).toBe(201);
        const { rows } = await pool.query(
          `SELECT p.amount_cents, pi.line_total_cents
             FROM payments p JOIN payment_items pi ON pi.payment_id = p.id WHERE p.order_id = $1`,
          [b.orderId],
        );
        expect(rows).toEqual([{ amount_cents: 4_500, line_total_cents: 5_000 }]);
      });

      it('the list price is refused on a discounted bill', async () => {
        const b = await newBill([[5000, 2]]);
        await giveDiscount(b.orderId, TEN);
        const res = await payItems(b.orderId, [{ orderItemId: b.items[0]!.id, quantity: 1 }], 5_000);
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('PAYMENT_ITEMS_MISMATCH');
      });

      it('a middle payment voided and taken again still adds up', async () => {
        const b = await newBill([[3333, 1], [3333, 1], [3333, 1]]);
        await giveDiscount(b.orderId, TEN);
        const pay = async (i: number): Promise<string> => {
          const share = await shareOf(b.orderId, 3333);
          const res = await payItems(b.orderId, [{ orderItemId: b.items[i]!.id, quantity: 1 }], share);
          expect(res.status).toBe(201);
          return res.body.data.payment.id as string;
        };
        await pay(0);
        const middle = await pay(1);
        const voided = await call('post', `/payments/${middle}/void`, { reasonCode: 'wrong_amount' });
        expect(voided.status).toBe(200);
        await pay(2);
        await pay(1);
        expect(await splitTotals(b.orderId)).toMatchObject({
          items_remaining_gross_cents: 0,
          items_remaining_net_cents: 0,
          remaining_total_cents: 0,
        });
      });

      it('a first discount after somebody paid goes to the ones still to pay', async () => {
        const b = await newBill([[5000, 1], [5000, 1]]);
        const first = await payItems(b.orderId, [{ orderItemId: b.items[0]!.id, quantity: 1 }], 5_000);
        expect(first.status).toBe(201);
        await giveDiscount(b.orderId, TEN);
        const second = await payItems(b.orderId, [{ orderItemId: b.items[1]!.id, quantity: 1 }], 4_000);
        expect(second.status).toBe(201);
        expect(await splitTotals(b.orderId)).toMatchObject({ remaining_total_cents: 0 });
      });

      it('an unallocated payment does not change the share, only the ceiling stops it', async () => {
        const b = await newBill([[5000, 1], [5000, 1]]);
        await giveDiscount(b.orderId, TEN);
        const partial = await call('post', '/payments', {
          orderId: b.orderId,
          paymentType: 'cash',
          paymentScope: 'full',
          amountCents: 4_500,
          idempotencyKey: randomUUID(),
        });
        expect(partial.status).toBe(201);
        // The screen must see the same open amounts as the server uses.
        expect(await splitTotals(b.orderId)).toMatchObject({
          items_remaining_gross_cents: 10_000,
          items_remaining_net_cents: 9_000,
          remaining_total_cents: 4_500,
        });
        const one = await payItems(b.orderId, [{ orderItemId: b.items[0]!.id, quantity: 1 }], 4_500);
        expect(one.status).toBe(201);
        const two = await payItems(b.orderId, [{ orderItemId: b.items[1]!.id, quantity: 1 }], 4_500);
        expect(two.status).toBe(400);
        expect(two.body.error.code).toBe('PAYMENT_EXCEEDS_TOTAL');
      });

      it('a comped item picked on a discounted bill is refused, never a crash', async () => {
        const b = await newBill([[5000, 1], [99, 1]]);
        expect((await patchItem(b, 0, { isComped: true })).status).toBe(200);
        await giveDiscount(b.orderId, TEN);
        // Chosen 50,00 but only 0,99 is open: discountedShare alone would throw (500).
        const res = await payItems(b.orderId, [{ orderItemId: b.items[0]!.id, quantity: 1 }], 4_500);
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('PAYMENT_EXCEEDS_TOTAL');
      });

      it('a comped item is refused even when enough is open to cover it', async () => {
        const b = await newBill([[99, 1], [5000, 1]]);
        expect((await patchItem(b, 0, { isComped: true })).status).toBe(200);
        await giveDiscount(b.orderId, TEN);
        const share = await shareOf(b.orderId, 99);
        const res = await payItems(b.orderId, [{ orderItemId: b.items[0]!.id, quantity: 1 }], share);
        expect(res.status).toBeGreaterThanOrEqual(400);
        expect(res.status).toBeLessThan(500);
        expect(res.body.error.code).toBe('COMP_ITEM_IN_PAYMENT');
      });

      it('one payment for several items counts once, the rest closes the table', async () => {
        const b = await newBill([[3333, 2], [99, 3], [5000, 1]]);
        await giveDiscount(b.orderId, { type: 'percent', value: 15 });
        const { total } = await totals(b.orderId); // 11 963 − 1 794
        expect(total).toBe(10_169);

        const first = await shareOf(b.orderId, 3333 + 2 * 99);
        const paid = await payItems(
          b.orderId,
          [
            { orderItemId: b.items[0]!.id, quantity: 1 },
            { orderItemId: b.items[1]!.id, quantity: 2 },
          ],
          first,
        );
        expect(paid.status).toBe(201);
        expect(await splitTotals(b.orderId)).toMatchObject({
          items_remaining_gross_cents: 11_963 - 3_531,
          items_remaining_net_cents: total - first,
        });

        const rest = await payItems(
          b.orderId,
          [
            { orderItemId: b.items[0]!.id, quantity: 1 },
            { orderItemId: b.items[1]!.id, quantity: 1 },
            { orderItemId: b.items[2]!.id, quantity: 1 },
          ],
          total - first,
        );
        expect(rest.status).toBe(201);
        const close = await call('patch', `/orders/${b.orderId}`, { status: 'paid' });
        expect(close.status).toBe(200);
      });

      it('amount discount, and an item added after somebody paid: still adds up', async () => {
        const b = await newBill([[5000, 1], [3333, 1]]);
        await giveDiscount(b.orderId, { type: 'amount', value: 1_000 });
        const pay = async (itemId: string, price: number): Promise<number> => {
          const share = await shareOf(b.orderId, price);
          const res = await payItems(b.orderId, [{ orderItemId: itemId, quantity: 1 }], share);
          expect(res.status).toBe(201);
          return share;
        };
        const one = await pay(b.items[0]!.id, 5000);
        const added = await call('post', `/orders/${b.orderId}/items`, { items: [line(12_345)] });
        expect(added.status).toBe(200);
        const newItem = (added.body.data.items as Array<{ id: string; unit_price_cents: number }>).find(
          (i) => i.unit_price_cents === 12_345,
        )!;
        const two = await pay(newItem.id, 12_345);
        const three = await pay(b.items[1]!.id, 3333);
        expect(one + two + three).toBe(5_000 + 3_333 + 12_345 - 1_000);
      });

      it('an item cannot be cancelled when the discounted total would fall below what was paid', async () => {
        const b = await newBill([[5000, 1], [5000, 1]]);
        await giveDiscount(b.orderId, { type: 'percent', value: 50 });
        const partial = await call('post', '/payments', {
          orderId: b.orderId,
          paymentType: 'cash',
          paymentScope: 'full',
          amountCents: 3_000,
          idempotencyKey: randomUUID(),
        });
        expect(partial.status).toBe(201);
        // Subtotal 50,00 would still cover it; the 25,00 to pay does not.
        const res = await patchItem(b, 0, { status: 'cancelled' });
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('ORDER_TOTAL_BELOW_PAID');
        await expectConsistent(b.orderId, { type: 'percent', value: 50 });
      });

      it('voiding the closing payment reopens the bill with its discount', async () => {
        const b = await newBill([[5000, 1]]);
        await giveDiscount(b.orderId, TEN);
        const pay = await call('post', '/payments', {
          orderId: b.orderId,
          paymentType: 'cash',
          paymentScope: 'full',
          amountCents: 4_500,
          idempotencyKey: randomUUID(),
          operation: 'pay_and_close',
        });
        expect(pay.status).toBe(201);
        const undone = await call('post', `/payments/${pay.body.data.payment.id as string}/void`, {
          reasonCode: 'wrong_payment_type',
        });
        expect(undone.body.data.reopened).toBe(true);
        expect(await totals(b.orderId)).toEqual({ total: 4_500, discount: 500 });
      });

      it('100%: the table closes without a payment', async () => {
        const b = await newBill([[5000, 1]]);
        await giveDiscount(b.orderId, { type: 'percent', value: 100 });
        const res = await call('patch', `/orders/${b.orderId}`, { status: 'paid' });
        expect(res.status).toBe(200);
        expect(await totals(b.orderId)).toEqual({ total: 0, discount: 5_000 });
      });

      it.each([
        [10, [{ amount_cents: 4_500 }]],
        [100, []],
      ])('takeaway delivered with %i%%: collects what is left to pay', async (value, payments) => {
        const created = await call('post', '/orders', {
          type: 'takeaway',
          customerId: CUSTOMER_ID,
          plannedPaymentType: 'cash',
          items: [line(5000)],
        });
        const orderId = created.body.data.id as string;
        await giveDiscount(orderId, { type: 'percent', value });
        for (const stage of ['out_for_delivery', 'delivered']) {
          const res = await call('patch', `/orders/${orderId}/takeaway-stage`, { stage });
          expect(res.status).toBe(200);
        }
        const { rows } = await pool.query('SELECT amount_cents FROM payments WHERE order_id = $1', [orderId]);
        expect(rows).toEqual(payments);
        const order = await pool.query('SELECT status FROM orders WHERE id = $1', [orderId]);
        expect(order.rows[0].status).toBe('paid');
      });

      it('without a discount the amounts are the list prices, as before', async () => {
        const b = await newBill([[3333, 2], [99, 1]]);
        expect(await splitTotals(b.orderId)).toMatchObject({
          order_total_cents: 6_765,
          items_remaining_gross_cents: 6_765,
          items_remaining_net_cents: 6_765,
        });
        const wrong = await payItems(b.orderId, [{ orderItemId: b.items[0]!.id, quantity: 1 }], 3_332);
        expect(wrong.body.error.code).toBe('PAYMENT_ITEMS_MISMATCH');
        const ok = await payItems(b.orderId, [{ orderItemId: b.items[0]!.id, quantity: 1 }], 3_333);
        expect(ok.status).toBe(201);
        expect(await splitTotals(b.orderId)).toMatchObject({
          items_remaining_gross_cents: 3_432,
          items_remaining_net_cents: 3_432,
        });
      });

      it('three people paying at the same moment with the same share: the third is refused', async () => {
        const b = await newBill([[3333, 1], [3333, 1], [3333, 1]]);
        await giveDiscount(b.orderId, TEN);
        const share = await shareOf(b.orderId, 3333);
        expect(share).toBe(3_000);
        const results = await Promise.all(
          b.items.map((it) => payItems(b.orderId, [{ orderItemId: it.id, quantity: 1 }], share)),
        );
        // 3000 + 3000 leaves 2999: whoever comes last carries a stale share.
        expect(results.map((r) => r.status).sort()).toEqual([201, 201, 409]);
        expect(await splitTotals(b.orderId)).toMatchObject({ remaining_total_cents: 2_999 });
      });

      it('full payment racing with a new item: consistent, never overpaid', async () => {
        const b = await newBill([[5000, 1]]);
        await giveDiscount(b.orderId, TEN);
        const [pay, add] = await Promise.all([
          call('post', '/payments', {
            orderId: b.orderId,
            paymentType: 'cash',
            paymentScope: 'full',
            amountCents: 4_500,
            idempotencyKey: randomUUID(),
            operation: 'pay_and_close',
          }),
          call('post', `/orders/${b.orderId}/items`, { items: [line(5000)] }),
        ]);
        // Exactly one wins: either the bill closed first or the item came first.
        expect([pay.status, add.status].filter((status) => status === 201)).toHaveLength(1);
        for (const res of [pay, add]) expect(res.status).toBeLessThan(500);
        await expectConsistent(b.orderId, TEN);
        const { rows } = await pool.query(
          'SELECT COALESCE(SUM(amount_cents), 0)::int AS s FROM payments WHERE order_id = $1',
          [b.orderId],
        );
        expect(rows[0].s).toBe(pay.status === 201 ? 4_500 : 0);
      });
    });

    // ── merge and item move (K7) ────────────────────────────────────

    describe('a discounted bill stays on its own', () => {
      const RULE: DiscountRule = { type: 'percent', value: 100 };

      it.each(['source', 'target'] as const)('merge with a discount on the %s → 409', async (side) => {
        const source = await newBill([[5000, 1]]);
        const target = await newBill([[3333, 1]]);
        await giveDiscount(side === 'source' ? source.orderId : target.orderId, RULE);
        const res = await call('post', `/orders/${source.orderId}/merge`, {
          targetTableId: target.tableId,
        }, 'waiter');
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('ORDER_HAS_DISCOUNT');
        await expectConsistent(source.orderId, side === 'source' ? RULE : null);
        await expectConsistent(target.orderId, side === 'target' ? RULE : null);
      });

      it.each(['source', 'target'] as const)('item move with a discount on the %s → 409', async (side) => {
        const source = await newBill([[5000, 1], [99, 1]]);
        const target = await newBill([[3333, 1]]);
        await giveDiscount(side === 'source' ? source.orderId : target.orderId, RULE);
        const res = await call(
          'post',
          `/orders/${source.orderId}/items/${source.items[0]!.id}/move`,
          { targetTableId: target.tableId },
          'waiter',
        );
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('ORDER_HAS_DISCOUNT');
        expect(await subtotalOf(source.orderId)).toBe(5_099);
      });

      it('item move from a discounted bill to an empty table → 409, no new bill opened', async () => {
        const source = await newBill([[5000, 1], [99, 1]]);
        await giveDiscount(source.orderId, RULE);
        const empty = await newTable();
        const res = await call('post', `/orders/${source.orderId}/items/${source.items[0]!.id}/move`, {
          targetTableId: empty,
        });
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('ORDER_HAS_DISCOUNT');
        const { rowCount } = await pool.query('SELECT 1 FROM orders WHERE table_id = $1', [empty]);
        expect(rowCount).toBe(0);
      });

      it('changing the table is free, the discount travels along', async () => {
        const b = await newBill([[5000, 1]]);
        await giveDiscount(b.orderId, { type: 'percent', value: 10 });
        const res = await call('patch', `/orders/${b.orderId}/table`, { tableId: await newTable() });
        expect(res.status).toBe(200);
        expect(await totals(b.orderId)).toEqual({ total: 4_500, discount: 500 });
      });
    });

    // ── responses ───────────────────────────────────────────────────

    describe('responses', () => {
      it('the giver of the discount is shown to admin and cashier only', async () => {
        const b = await newBill([[5000, 1]]);
        await giveDiscount(b.orderId, { type: 'percent', value: 10 });
        const seen = async (role: Role): Promise<unknown[]> => {
          const detail = await call('get', `/orders/${b.orderId}`, undefined, role);
          const list = await call('get', '/orders?status=open', undefined, role);
          expect([detail.status, list.status]).toEqual([200, 200]);
          const row = (list.body.data.orders as Array<{ id: string; discount_by_name?: string }>).find(
            (o) => o.id === b.orderId,
          );
          expect(row).toBeDefined();
          return [detail.body.data.order.discount_by_name, row!.discount_by_name];
        };
        expect(await seen('admin')).toEqual([GIVER, GIVER]);
        expect(await seen('cashier')).toEqual([GIVER, GIVER]);
        expect(await seen('waiter')).toEqual([undefined, undefined]);
        expect(await seen('kitchen')).toEqual([undefined, undefined]);
      });

      it('no write endpoint open to a waiter leaks the name', async () => {
        const b = await newBill([[5000, 2]]);
        await giveDiscount(b.orderId, { type: 'percent', value: 10 });
        const add = { items: [line(99)], batchKey: randomUUID() };
        const responses = [
          await call('post', `/orders/${b.orderId}/items`, add, 'waiter'),
          await call('post', `/orders/${b.orderId}/items`, add, 'waiter'), // replay
          await call('patch', `/orders/${b.orderId}/items/${b.items[0]!.id}`, { quantity: 1 }, 'waiter'),
          await call('patch', `/orders/${b.orderId}/note`, { note: 'cam kenarı' }, 'waiter'),
          await call('patch', `/orders/${b.orderId}/table`, { tableId: await newTable() }, 'waiter'),
        ];
        for (const res of responses) {
          expect([200, 201]).toContain(res.status);
          expect(JSON.stringify(res.body)).not.toContain(GIVER);
          expect(JSON.stringify(res.body)).not.toContain(USER_ID.cashier);
        }
        expect(responses[1]!.body.data.replayed).toBe(true);
      });

      it('repeating the create request of a bill discounted meanwhile hides the giver too', async () => {
        const create = {
          tableId: await newTable(),
          orderType: 'dine_in',
          items: [line(5000)],
          idempotencyKey: randomUUID(),
        };
        const first = await call('post', '/orders', create, 'waiter');
        expect(first.status).toBe(201);
        await giveDiscount(first.body.data.order.id as string, { type: 'percent', value: 10 });

        const again = await call('post', '/orders', create, 'waiter');
        expect(again.status).toBe(200);
        expect(again.body.data).toMatchObject({ replayed: true, order: { discount_cents: 500 } });
        expect(JSON.stringify(again.body)).not.toContain(GIVER);
        expect(JSON.stringify(again.body)).not.toContain(USER_ID.cashier);
      });

      it('split-state and the order response carry subtotal, discount and total', async () => {
        const b = await newBill([[5000, 1]]);
        await giveDiscount(b.orderId, { type: 'percent', value: 10 });
        const split = await call('get', `/payments/orders/${b.orderId}/split-state`);
        expect(split.body.data.order).toMatchObject({ total_cents: 4_500, discount_cents: 500 });
        const moved = await call('patch', `/orders/${b.orderId}/table`, { tableId: await newTable() });
        expect(moved.body.data).toMatchObject({
          subtotalCents: 5_000,
          discountCents: 500,
          totalCents: 4_500,
        });
      });
    });
  },
);
