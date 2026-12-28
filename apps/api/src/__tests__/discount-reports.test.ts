import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { sql, type Kysely } from 'kysely';
import { createKysely, createPool, type DB } from '@restoran-pos/db';
import { applyDiscount, type DiscountRule } from '@restoran-pos/shared-domain';
import { buildApp } from '../app';
import { createAppTenantPool } from './helpers/appTenantPool';
import { hashPassword } from '../auth/password';

/**
 * ADR-064 K8 / ADR-015 Amd16 — discounts in the reports. Revenue is already what the
 * customer paid, so a discount is SHOWN beside it and never subtracted again.
 * There is no discount endpoint yet (PR-7): the rule is written as test data.
 * ⚠️ A new revenue report must be added to `DISCOUNT_REPORTS`.
 */
process.env['E2E_BYPASS_REPORTS_LIMIT'] = '1';

const DB_URL = process.env['DATABASE_URL'];
const ACCESS_SECRET = 'test-secret-min-32-chars-please-be-long-enough';
const TENANT_ID = randomUUID();
const ADMIN_ID = randomUUID();
const CATEGORY_ID = randomUUID();
const PRODUCT_ID = randomUUID();
const EMAIL = `discount-reports-${TENANT_ID.slice(0, 8)}@example.com`;
const PASSWORD = 'discountpass1234';
const TZ = 'Europe/Istanbul';
const PLAIN_DAY = '2026-01-10';
/** A bill of this day got its discount only today (past midnight). */
const LATE_DAY = '2026-01-15';
const GIVEN_AT = new Date(Date.now() - 60_000);
const DISCOUNT_REPORTS = ['kpi/today-revenue', 'daily-close', 'trend/daily'];

type Json = Record<string, unknown>;

describe.skipIf(DB_URL === undefined || DB_URL.length === 0)('discounts in the reports', () => {
  let app: Express;
  let db: Kysely<DB>;
  let appDb: Kysely<DB>;
  let token: string;
  let today: string;
  let orderNo = 1;
  let prevBypass: string | undefined;
  const ids: Record<string, string> = {};

  async function seedOrder(input: {
    itemCents: number[];
    rule: DiscountRule | null;
    status?: 'open' | 'paid' | 'cancelled';
    pay?: 'cash' | 'card';
    at?: Date;
    giver?: string;
    giverId?: string | null;
    discountedAt?: Date;
  }): Promise<{ orderId: string; paymentId: string | null }> {
    const orderId = randomUUID();
    const at = input.at ?? new Date();
    const status = input.status ?? 'paid';
    const subtotal = status === 'cancelled' ? 0 : input.itemCents.reduce((s, c) => s + c, 0);
    const { totalCents, discountCents } = applyDiscount(subtotal, input.rule);
    await db
      .insertInto('orders')
      .values({
        id: orderId,
        tenant_id: TENANT_ID,
        order_type: 'dine_in',
        status,
        order_no: orderNo++,
        store_date: at,
        created_at: at,
        total_cents: totalCents,
        discount_cents: discountCents,
        ...(input.rule === null
          ? {}
          : {
              discount_type: input.rule.type,
              discount_value: input.rule.value,
              discount_by_name: input.giver ?? 'kasa1',
              discount_by_user_id: input.giverId ?? null,
              discounted_at: input.discountedAt ?? at,
            }),
      })
      .execute();
    for (const [i, cents] of input.itemCents.entries()) {
      await db
        .insertInto('order_items')
        .values({
          id: randomUUID(),
          tenant_id: TENANT_ID,
          order_id: orderId,
          product_id: PRODUCT_ID,
          product_name: `Ürün ${i + 1}`,
          category_name_snapshot: 'TEST',
          quantity: 1,
          unit_price_cents: cents,
          total_cents: cents,
          status: 'sent',
        })
        .execute();
    }
    if (input.pay === undefined) return { orderId, paymentId: null };
    const paymentId = randomUUID();
    await db
      .insertInto('payments')
      .values({
        id: paymentId,
        tenant_id: TENANT_ID,
        order_id: orderId,
        payment_type: input.pay,
        payment_scope: 'full',
        amount_cents: totalCents,
        idempotency_key: randomUUID(),
        created_by_user_id: ADMIN_ID,
        created_at: at,
      })
      .execute();
    return { orderId, paymentId };
  }

  const get = async (path: string, query: Record<string, string>): Promise<request.Response> => {
    const res = await request(app)
      .get(`/reports/${path}`)
      .query(query)
      .set('Authorization', `Bearer ${token}`);
    expect(res.status, `${path} ${JSON.stringify(res.body)}`).toBe(200);
    return res;
  };
  const dayQuery = (path: string, day: string): Record<string, string> =>
    path === 'daily-close' ? { date: day } : { range: 'custom', from: day, to: day };
  const json = async (path: string, day: string): Promise<Json> =>
    (await get(path, dayQuery(path, day))).body.data as Json;
  const csv = async (path: string, query: Record<string, string>): Promise<string[][]> =>
    (await get(path, { ...query, format: 'csv' })).text
      .replace(/^\uFEFF/, '')
      .trim()
      .split(/\r?\n/)
      .map((l) => l.split(/[;,]/));

  beforeAll(async () => {
    prevBypass = process.env['E2E_BYPASS_LOGIN_LIMIT'];
    process.env['E2E_BYPASS_LOGIN_LIMIT'] = '1';
    db = createKysely(createPool({ connectionString: DB_URL! }));
    const appPool = createAppTenantPool(DB_URL ?? '');
    appDb = createKysely(appPool);
    app = buildApp({
      pool: appPool,
      db: appDb,
      accessSecret: ACCESS_SECRET,
      agentSecret: 'test-agent-secret-min-32-chars-please-long',
      tenantId: TENANT_ID,
      webOrigin: 'http://localhost:5173',
    });
    const slug = `dr-${TENANT_ID.slice(0, 8)}`;
    await db.insertInto('tenants').values({ id: TENANT_ID, name: slug, slug }).execute();
    await db.insertInto('tenant_settings').values({ tenant_id: TENANT_ID, timezone: TZ }).execute();
    await db
      .insertInto('users')
      .values({
        id: ADMIN_ID,
        tenant_id: TENANT_ID,
        email: EMAIL,
        username: 'discount-reports',
        password_hash: await hashPassword(PASSWORD),
        role: 'admin',
      })
      .execute();
    await db
      .insertInto('categories')
      .values({ id: CATEGORY_ID, tenant_id: TENANT_ID, name: 'TEST' })
      .execute();
    await db
      .insertInto('products')
      .values({ id: PRODUCT_ID, tenant_id: TENANT_ID, category_id: CATEGORY_ID, name: 'Ürün', price_cents: 5000 })
      .execute();
    const login = await request(app).post('/auth/login').send({ email: EMAIL, password: PASSWORD });
    token = login.body.accessToken as string;
    // "Today" must hold for the whole file: do not start in the last minute of a day.
    const clock = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit' });
    while (clock.format(new Date()) === '23:59') await new Promise((r) => setTimeout(r, 1000));
    today = new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date());

    // A past day without any discount.
    await seedOrder({ itemCents: [10000], rule: null, pay: 'cash', at: new Date(`${PLAIN_DAY}T10:00:00Z`) });

    // Today — 233.33 with 10% → 210.00, cash.
    const percent = await seedOrder({
      itemCents: [20000, 3333],
      rule: { type: 'percent', value: 10 },
      pay: 'cash',
      giver: 'Kasiyer Ayşe',
      giverId: ADMIN_ID,
      discountedAt: GIVEN_AT,
    });
    // 40.00 with 50.00 off → free; closed without a payment, the giver's account is gone.
    const free = await seedOrder({ itemCents: [4000], rule: { type: 'amount', value: 5000 }, giver: 'Eski Kasiyer' });
    // 50.00 at the list price, card.
    const plain = await seedOrder({ itemCents: [5000], rule: null, pay: 'card' });
    const late = await seedOrder({
      itemCents: [10000],
      rule: { type: 'percent', value: 10 },
      pay: 'cash',
      at: new Date(`${LATE_DAY}T10:00:00Z`),
      discountedAt: new Date(),
    });
    // Must not count: a rule with nothing left to take off, still open, cancelled.
    const empty = await seedOrder({ itemCents: [], rule: { type: 'percent', value: 10 } });
    await seedOrder({ itemCents: [9000], rule: { type: 'percent', value: 50 }, status: 'open' });
    await seedOrder({ itemCents: [700], rule: { type: 'percent', value: 10 }, status: 'cancelled' });
    Object.assign(ids, {
      percent: percent.orderId,
      free: free.orderId,
      plain: plain.orderId,
      late: late.orderId,
      empty: empty.orderId,
      payment: percent.paymentId!,
    });
  }, 90_000);

  afterAll(async () => {
    for (const table of ['refunds', 'payments', 'order_items', 'orders', 'products', 'categories', 'audit_logs', 'refresh_tokens', 'users', 'tenant_settings'] as const) {
      await db.deleteFrom(table).where('tenant_id', '=', TENANT_ID).execute();
    }
    await db.deleteFrom('tenants').where('id', '=', TENANT_ID).execute();
    await db.destroy();
    await appDb.destroy();
    if (prevBypass === undefined) delete process.env['E2E_BYPASS_LOGIN_LIMIT'];
    else process.env['E2E_BYPASS_LOGIN_LIMIT'] = prevBypass;
  });

  const REVENUE = 21000 + 0 + 5000;
  const DISCOUNT = { discountCents: 2333 + 4000, discountCount: 2 };

  it('revenue is what was paid; the discount stands beside it, the same in every report', async () => {
    for (const path of DISCOUNT_REPORTS) {
      expect(await json(path, today), path).toMatchObject({
        totalRevenueCents: REVENUE,
        netRevenueCents: REVENUE,
        ...DISCOUNT,
      });
    }
    expect((await get('snapshot', {})).body.data).toMatchObject({ totalRevenueCents: REVENUE, ...DISCOUNT });
    const trend = (await json('trend/daily', today)) as { points: Json[] };
    expect(trend.points[0]).toMatchObject({ revenueCents: REVENUE, ...DISCOUNT });
    // The money really taken says the same.
    expect(await json('payment-distribution', today)).toMatchObject({ totalCents: REVENUE });
  });

  it('a day without discounts reports zero and its old numbers', async () => {
    for (const path of DISCOUNT_REPORTS) {
      expect(await json(path, PLAIN_DAY), path).toMatchObject({
        totalRevenueCents: 10000,
        discountCents: 0,
        discountCount: 0,
      });
    }
  });

  it('over several days each discount sits on its own day', async () => {
    const from = new Date(Date.now() - 6 * 86_400_000);
    const start = new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(from);
    const data = (await get('trend/daily', { range: 'custom', from: start, to: today })).body.data as {
      points: Json[];
      discountCents: number;
    };
    expect(data.discountCents).toBe(DISCOUNT.discountCents);
    expect(data.points.filter((p) => p['discountCents'] !== 0).map((p) => p['date'])).toEqual([today]);
  });

  it('closed orders show the discount of each bill', async () => {
    const { orders } = (await json('closed-orders', today)) as { orders: Array<Json> };
    const byId = Object.fromEntries(orders.map((o) => [o['orderId'], [o['totalCents'], o['discountCents']]]));
    expect(byId).toEqual({
      [ids['percent']!]: [21000, 2333],
      [ids['free']!]: [0, 4000],
      [ids['plain']!]: [5000, 0],
      [ids['empty']!]: [0, 0],
    });
  });

  it('anomalies lists who gave which discount, not as a loss; the sum matches the revenue report', async () => {
    const data = (await json('anomalies', today)) as { summary: Json; details: Json[] };
    const rows = data.details.filter((d) => d['type'] === 'discount');
    // Newest first, by the moment the discount was given.
    expect(rows.map((d) => [d['orderId'], d['amountCents'], d['actorName']])).toEqual([
      [ids['free'], 4000, 'Eski Kasiyer'],
      [ids['percent'], 2333, 'Kasiyer Ayşe'],
    ]);
    expect(rows.map((d) => d['actorUserId'])).toEqual([null, ADMIN_ID]);
    expect(rows[1]!['occurredAt']).toBe(GIVEN_AT.toISOString()); // when it was given, not the order
    expect(data.summary).toMatchObject({ ...DISCOUNT, cancelCount: 1, totalLossCents: 700 });
  });

  it('a discount belongs to the business day of its bill, not to the day it was given', async () => {
    const { details } = (await json('anomalies', LATE_DAY)) as { details: Json[] };
    expect(details.map((d) => [d['type'], d['orderId'], d['amountCents']])).toEqual([
      ['discount', ids['late'], 1000],
    ]);
    expect(await json('kpi/today-revenue', LATE_DAY)).toMatchObject({
      totalRevenueCents: 9000,
      discountCents: 1000,
      discountCount: 1,
    });
  });

  it('reports made of items keep the list price', async () => {
    const top = (await json('top-selling', today)) as { items: Array<{ totalRevenueCents: number }> };
    expect(top.items.reduce((s, i) => s + i.totalRevenueCents, 0)).toBe(23333 + 4000 + 5000);
  });

  it('CSV: the new columns come last', async () => {
    for (const [path, query] of [
      ...DISCOUNT_REPORTS.map((p) => [p, dayQuery(p, today)] as const),
      ['snapshot', {}] as const,
    ]) {
      const [head, row] = await csv(path, query);
      // Amd17 put the platform money behind them, in the two day-end files.
      const end = head!.at(-1) === 'platform_receivable_cents' ? -1 : undefined;
      expect([path, end]).toEqual([path, ['daily-close', 'snapshot'].includes(path) ? -1 : undefined]);
      expect(head!.slice(0, end).slice(-3), path).toEqual(['net_revenue_cents', 'discount_count', 'discount_cents']);
      expect(row!.slice(0, end).slice(-3), path).toEqual([String(REVENUE), '2', '6333']);
    }
    const [closedHead, ...closed] = await csv('closed-orders', dayQuery('closed-orders', today));
    expect(closedHead!.at(-1)).toBe('discount_cents');
    expect(closed.map((r) => r.at(-1)).sort()).toEqual(['0', '0', '2333', '4000']);
    const [anomalyHead, ...anomalies] = await csv('anomalies', dayQuery('anomalies', today));
    expect(anomalyHead!.at(-1)).toBe('actor_name');
    expect(anomalies.filter((r) => r[0] === 'discount').map((r) => r.at(-1)).sort()).toEqual([
      'Eski Kasiyer',
      'Kasiyer Ayşe',
    ]);
  });

  // Last: it changes today's figures.
  it('a part refund of a discounted bill comes off once', async () => {
    const res = await db
      .insertInto('refunds')
      .values({
        tenant_id: TENANT_ID,
        payment_id: ids['payment']!,
        amount_cents: 1000,
        refund_type: 'cash',
        reason_code: 'complaint',
        store_date: sql`${today}::date`,
        idempotency_key: randomUUID(),
      })
      .executeTakeFirst();
    expect(Number(res.numInsertedOrUpdatedRows)).toBe(1);
    for (const path of DISCOUNT_REPORTS) {
      expect(await json(path, today), path).toMatchObject({
        totalRevenueCents: REVENUE,
        refundCents: 1000,
        netRevenueCents: REVENUE - 1000,
        ...DISCOUNT,
      });
    }
  });
});
