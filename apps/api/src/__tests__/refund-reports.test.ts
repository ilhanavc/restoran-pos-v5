import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { sql, type Kysely } from 'kysely';
import { createKysely, createPool, type DB } from '@restoran-pos/db';
import { buildApp } from '../app';
import { createAppTenantPool } from './helpers/appTenantPool';
import { hashPassword } from '../auth/password';

/**
 * ADR-063 PR-3 — refunds in the reports. A past order is refunded TODAY through the
 * real endpoint, then every report is read again:
 *   - the day of the order does not change by one byte (JSON and CSV);
 *   - all reports that subtract refunds agree on today's numbers.
 * ⚠️ A new revenue report must be added to `TODAY_REPORTS` (ADR-015 Amd15).
 */
process.env['E2E_BYPASS_REPORTS_LIMIT'] = '1'; // more than 120 reads a minute

const DB_URL = process.env['DATABASE_URL'];
const ACCESS_SECRET = 'test-secret-min-32-chars-please-be-long-enough';
const TENANT_ID = randomUUID();
const ADMIN_ID = randomUUID();
const EMAIL = `refund-reports-${TENANT_ID.slice(0, 8)}@example.com`;
const PASSWORD = 'refundpass1234';
const TZ = 'Europe/Istanbul';
const PAST_DAY = '2026-01-10';
/** No sale at all, one old refund — written at 22:30 UTC, already the 13th in Istanbul. */
const REFUND_ONLY_DAY = '2026-01-13';
const OLD_REFUND = { cents: 500, at: new Date('2026-01-12T22:30:00Z') };

type Json = Record<string, unknown>;

/** Every report endpoint; `/snapshot` has no day parameter and is always "now". */
const ALL_REPORTS = [
  'kpi/today-revenue',
  'kpi/order-count',
  'kpi/average-bill',
  'tips',
  'hourly-revenue',
  'payment-distribution',
  'top-selling',
  'category-sales',
  'closed-orders',
  'anomalies',
  'user-performance',
  'trend/daily',
  'trend/payment-mix',
  'trend/product-mix',
  'daily-close',
];
/** Must not move when a refund is made, not even today's figures. */
const UNAFFECTED = [
  'kpi/order-count',
  'kpi/average-bill',
  'tips',
  'hourly-revenue',
  'top-selling',
  'category-sales',
  'user-performance',
  'trend/product-mix',
];

describe.skipIf(DB_URL === undefined || DB_URL.length === 0)('refunds in the reports (ADR-063 K8)', () => {
  let db: Kysely<DB>;
  let appDb: Kysely<DB>;
  let app: Express;
  let token: string;
  let today: string;
  let prevBypass: string | undefined;
  let orderNo = 1;
  let before: { past: Map<string, unknown>; today: Map<string, unknown> };
  const payments: Record<string, string> = {};

  async function seedOrder(
    createdAt: Date,
    parts: Array<{ type: 'cash' | 'card'; cents: number }>,
  ): Promise<string[]> {
    const orderId = randomUUID();
    await db
      .insertInto('orders')
      .values({
        id: orderId,
        tenant_id: TENANT_ID,
        order_type: 'dine_in',
        status: 'paid',
        order_no: orderNo++,
        store_date: createdAt,
        created_at: createdAt,
        total_cents: parts.reduce((s, p) => s + p.cents, 0),
      })
      .execute();
    const ids: string[] = [];
    for (const part of parts) {
      const id = randomUUID();
      ids.push(id);
      await db
        .insertInto('payments')
        .values({
          id,
          tenant_id: TENANT_ID,
          order_id: orderId,
          payment_type: part.type,
          payment_scope: 'partial',
          amount_cents: part.cents,
          idempotency_key: randomUUID(),
          created_by_user_id: ADMIN_ID,
          created_at: createdAt,
        })
        .execute();
    }
    return ids;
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
  /** Without the calculation time, the only thing allowed to differ. */
  const csv = async (path: string, day: string): Promise<string[][]> => {
    const { text } = await get(path, { ...dayQuery(path, day), format: 'csv' });
    const rows = text.replace(/^\uFEFF/, '').trim().split(/\r?\n/).map((l) => l.split(/[;,]/));
    const asOf = rows[0]!.indexOf('as_of');
    return asOf === -1 ? rows : rows.map((r) => r.filter((_, i) => i !== asOf));
  };
  const withoutAsOf = ({ asOf: _asOf, ...rest }: Json): Json => rest;
  async function readAll(day: string): Promise<Map<string, unknown>> {
    const out = new Map<string, unknown>();
    for (const path of ALL_REPORTS) {
      out.set(path, withoutAsOf(await json(path, day)));
      out.set(`${path}.csv`, await csv(path, day));
    }
    return out;
  }
  const refund = async (paymentId: string, amountCents: number, refundType: string): Promise<void> => {
    const res = await request(app)
      .post(`/payments/${paymentId}/refunds`)
      .set('Authorization', `Bearer ${token}`)
      .send({
        amountCents,
        refundType,
        reasonCode: 'complaint',
        idempotencyKey: randomUUID(),
        currentPassword: PASSWORD,
      });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
  };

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
    const slug = `rr-${TENANT_ID.slice(0, 8)}`;
    await db.insertInto('tenants').values({ id: TENANT_ID, name: slug, slug }).execute();
    await db.insertInto('tenant_settings').values({ tenant_id: TENANT_ID, timezone: TZ }).execute();
    await db
      .insertInto('users')
      .values({
        id: ADMIN_ID,
        tenant_id: TENANT_ID,
        email: EMAIL,
        username: 'refund-reports',
        password_hash: await hashPassword(PASSWORD),
        role: 'admin',
      })
      .execute();
    const login = await request(app).post('/auth/login').send({ email: EMAIL, password: PASSWORD });
    token = login.body.accessToken as string;
    // "Today" must hold for the whole file: do not start in the last minute of a day.
    const clock = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit' });
    while (clock.format(new Date()) === '23:59') await new Promise((r) => setTimeout(r, 1000));
    today = new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date());

    // Past: 100.00 cash + 50.00 card. Today: 40.00 cash.
    const [cash, card] = await seedOrder(new Date(`${PAST_DAY}T10:00:00Z`), [
      { type: 'cash', cents: 10000 },
      { type: 'card', cents: 5000 },
    ]);
    payments['cash'] = cash!;
    payments['card'] = card!;
    await seedOrder(new Date(), [{ type: 'cash', cents: 4000 }]);

    await db
      .insertInto('refunds')
      .values({
        tenant_id: TENANT_ID,
        payment_id: payments['cash']!,
        amount_cents: OLD_REFUND.cents,
        refund_type: 'cash',
        reason_code: 'other',
        store_date: sql`${REFUND_ONLY_DAY}::date`,
        idempotency_key: randomUUID(),
        created_at: OLD_REFUND.at,
      })
      .execute();

    before = { past: await readAll(PAST_DAY), today: await readAll(today) };
    // 25.00 cash back, and the 50.00 card payment given back in TWO ways.
    await refund(payments['cash']!, 2500, 'cash');
    await refund(payments['card']!, 3000, 'card');
    await refund(payments['card']!, 1000, 'cash');
  }, 90_000);

  afterAll(async () => {
    for (const table of ['refunds', 'payments', 'orders', 'audit_logs', 'refresh_tokens', 'users', 'tenant_settings'] as const) {
      await db.deleteFrom(table).where('tenant_id', '=', TENANT_ID).execute();
    }
    await db.deleteFrom('tenants').where('id', '=', TENANT_ID).execute();
    await db.destroy();
    await appDb.destroy();
    if (prevBypass === undefined) delete process.env['E2E_BYPASS_LOGIN_LIMIT'];
    else process.env['E2E_BYPASS_LOGIN_LIMIT'] = prevBypass;
  });

  it('the day of the refunded order does not change in any report', async () => {
    const after = await readAll(PAST_DAY);
    for (const [name, value] of before.past) {
      if (name === 'closed-orders') continue; // two new fields, below
      expect(after.get(name), name).toEqual(value);
    }
    const strip = (v: unknown): unknown =>
      ((v as Json)['orders'] as Json[]).map(({ refundedCents: _c, refundAllowed: _a, ...rest }) => rest);
    expect(strip(after.get('closed-orders'))).toEqual(strip(before.past.get('closed-orders')));
    expect(((after.get('closed-orders') as Json)['orders'] as Json[])[0]).toMatchObject({
      refundedCents: 6500 + OLD_REFUND.cents,
      refundAllowed: true,
    });
  });

  it('reports that count sales do not move today either', async () => {
    for (const path of UNAFFECTED) {
      expect(withoutAsOf(await json(path, today)), path).toEqual(before.today.get(path));
      expect(await csv(path, today), `${path}.csv`).toEqual(before.today.get(`${path}.csv`));
    }
  });

  const SUMMARY = { refundCents: 6500, refundCount: 3 };
  const NET = 4000 - 6500;

  it('every report that subtracts refunds gives the same numbers for today', async () => {
    const byType = [
      { paymentType: 'cash', count: 2, totalCents: 3500 },
      { paymentType: 'card', count: 1, totalCents: 3000 },
    ];
    expect(await json('kpi/today-revenue', today)).toMatchObject({
      totalRevenueCents: 4000,
      ...SUMMARY,
      netRevenueCents: NET,
    });
    expect(await json('daily-close', today)).toMatchObject({
      totalRevenueCents: 4000,
      ...SUMMARY,
      netRevenueCents: NET,
      refundBreakdown: byType,
    });
    expect((await get('snapshot', {})).body.data).toMatchObject({
      ...SUMMARY,
      refundBreakdown: byType,
    });
    const dist = await json('payment-distribution', today);
    expect(dist).toMatchObject({ totalCents: 4000, refundCents: 6500, netTotalCents: NET, refunds: byType });
    expect(dist['segments']).toEqual([
      { paymentType: 'cash', totalCents: 4000, count: 1, sharePct: 100 },
    ]);
    const daily = await json('trend/daily', today);
    expect(daily).toMatchObject({ totalRevenueCents: 4000, ...SUMMARY, netRevenueCents: NET });
    expect((daily['points'] as Json[])[0]).toMatchObject({ ...SUMMARY, netRevenueCents: NET });
    const mix = await json('trend/payment-mix', today);
    expect(mix).toMatchObject({ totalCents: 4000, refundCents: 6500, netTotalCents: NET });
    expect((mix['points'] as Json[])[0]).toMatchObject({
      refundCents: 6500,
      netTotalCents: NET,
      paymentTypes: [
        { paymentType: 'cash', totalCents: 4000, refundCents: 3500 },
        { paymentType: 'card', totalCents: 0, refundCents: 3000 },
        { paymentType: 'transfer', totalCents: 0, refundCents: 0 },
      ],
    });
  });

  it('anomalies lists the refunds of today without counting them as a loss', async () => {
    const data = await json('anomalies', today);
    expect(data['summary']).toMatchObject({ ...SUMMARY, totalLossCents: 0, paymentVoidCount: 0 });
    const details = data['details'] as Json[];
    expect(details).toHaveLength(3);
    for (const d of details) {
      expect(d).toMatchObject({ type: 'refund', reason: 'complaint', actorUserId: ADMIN_ID });
    }
    expect((await json('anomalies', PAST_DAY))['details']).toEqual([]);
  });

  it('a day without sales: the refund still counts, the net is negative', async () => {
    const only = { refundCents: 500, refundCount: 1, netRevenueCents: -500 };
    expect(await json('kpi/today-revenue', REFUND_ONLY_DAY)).toMatchObject({ totalRevenueCents: 0, ...only });
    expect(await json('daily-close', REFUND_ONLY_DAY)).toMatchObject({ totalRevenueCents: 0, avgBillCents: 0, ...only });
    expect(await json('payment-distribution', REFUND_ONLY_DAY)).toMatchObject({
      segments: [],
      totalCents: 0,
      netTotalCents: -500,
      refunds: [{ paymentType: 'cash', count: 1, totalCents: 500 }],
    });
    expect((await json('anomalies', REFUND_ONLY_DAY))['summary']).toMatchObject({ refundCount: 1, refundCents: 500 });
    // 22:30 UTC on the 12th: not a refund of the 12th in Istanbul.
    expect(await json('kpi/today-revenue', '2026-01-12')).toMatchObject({ refundCents: 0, netRevenueCents: 0 });
    for (const path of ALL_REPORTS) await csv(path, REFUND_ONLY_DAY);
  });

  it('over several days each refund sits on its own day and is counted once', async () => {
    const range = { range: 'custom', from: PAST_DAY, to: '2026-01-14' };
    const read = async (path: string): Promise<Json> => (await get(path, range)).body.data as Json;
    const total = { refundCents: 500, refundCount: 1, netRevenueCents: 15000 - 500 };
    expect(await read('kpi/today-revenue')).toMatchObject({ totalRevenueCents: 15000, ...total });
    const daily = await read('trend/daily');
    expect(daily).toMatchObject({ totalRevenueCents: 15000, ...total });
    expect((daily['points'] as Json[]).map((p) => [p['date'], p['refundCents'], p['netRevenueCents']])).toEqual([
      ['2026-01-10', 0, 15000],
      ['2026-01-11', 0, 0],
      ['2026-01-12', 0, 0],
      ['2026-01-13', 500, -500],
      ['2026-01-14', 0, 0],
    ]);
    const mix = await read('trend/payment-mix');
    expect(mix).toMatchObject({ totalCents: 15000, refundCents: 500, netTotalCents: 14500 });
    expect((mix['points'] as Json[]).map((p) => [p['refundCents'], p['netTotalCents']])).toEqual([
      [0, 15000],
      [0, 0],
      [0, 0],
      [500, -500],
      [0, 0],
    ]);
    expect((mix['points'] as Json[])[3]!['paymentTypes']).toEqual([
      { paymentType: 'cash', totalCents: 0, refundCents: 500, count: 0 },
      { paymentType: 'card', totalCents: 0, refundCents: 0, count: 0 },
      { paymentType: 'transfer', totalCents: 0, refundCents: 0, count: 0 },
    ]);
  });

  it('CSV: new columns come last, a type that was only refunded has its own row', async () => {
    const table = async (path: string): Promise<{ head: string[]; rows: Array<Record<string, string>> }> => {
      const [head, ...rows] = await csv(path, today);
      return { head: head!, rows: rows.map((r) => Object.fromEntries(head!.map((h, i) => [h, r[i]!]))) };
    };
    const summary = ['refund_count', 'refund_cents', 'net_revenue_cents'];
    for (const path of ['kpi/today-revenue', 'daily-close', 'trend/daily']) {
      const { head, rows } = await table(path);
      // The discount columns follow (Amd16), at the day's end also the platform money (Amd17).
      const own = head.filter((h) => h !== 'platform_receivable_cents');
      expect(own.slice(-5, -2), path).toEqual(summary);
      expect(rows[0], path).toMatchObject({ refund_count: '3', refund_cents: '6500', net_revenue_cents: String(NET) });
    }
    const dist = await table('payment-distribution');
    expect(dist.head.slice(-3)).toEqual(['refund_count', 'refund_cents', 'net_cents']);
    expect(dist.rows.map((r) => [r['payment_type'], r['total_cents'], r['refund_cents'], r['net_cents']])).toEqual([
      ['cash', '4000', '3500', '500'],
      ['card', '0', '3000', '-3000'],
    ]);
    const mix = await table('trend/payment-mix');
    expect(mix.head.slice(-3)).toEqual(['refund_cents', 'net_cents', 'day_refund_cents']);
    expect(mix.rows.map((r) => [r['payment_type'], r['net_cents'], r['day_refund_cents']])).toEqual([
      ['cash', '500', '6500'],
      ['card', '-3000', '6500'],
      ['transfer', '0', '6500'],
    ]);
    const x = (await get('snapshot', { format: 'csv' })).text.replace(/^\uFEFF/, '').split(/\r?\n/)[0]!.split(/[;,]/);
    expect(x.slice(-6)).toEqual([...summary, 'discount_count', 'discount_cents', 'platform_receivable_cents']);
  });
});
