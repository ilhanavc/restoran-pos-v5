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
 * ADR-063 PR-2 — POST /payments/:paymentId/refunds, the void counter-guard and the
 * two read fields (`refunded_cents`, `refundAllowed`). The app runs as `app_tenant`;
 * orders are seeded directly because the day of an order cannot be changed later.
 */
const DB_URL = process.env['DATABASE_URL'];
const ACCESS_SECRET = 'test-secret-min-32-chars-please-be-long-enough';
const TENANT_ID = randomUUID();
const OTHER_TENANT_ID = randomUUID();
const TABLE_ID = randomUUID();
const CUSTOMER_ID = randomUUID();
const PASSWORD = 'refundpass1234';
const TZ = 'Europe/Istanbul';
const PAST = new Date('2026-01-10T10:00:00Z');

type Role = 'admin' | 'cashier' | 'waiter' | 'kitchen';

describe.skipIf(DB_URL === undefined || DB_URL.length === 0)('refunds (ADR-063)', () => {
  let db: Kysely<DB>;
  let appDb: Kysely<DB>;
  let app: Express;
  let hash: string;
  let admin: { id: string; token: string };
  let prevBypass: string | undefined;
  let orderNo = 1;

  async function user(role: Role): Promise<{ id: string; token: string }> {
    const id = randomUUID();
    const email = `${role}-${id.slice(0, 8)}@example.com`;
    await db
      .insertInto('users')
      .values({ id, tenant_id: TENANT_ID, email, username: email, password_hash: hash, role })
      .execute();
    const res = await request(app).post('/auth/login').send({ email, password: PASSWORD });
    expect(res.status).toBe(200);
    return { id, token: res.body.accessToken as string };
  }

  interface Seed {
    createdAt?: Date;
    type?: 'dine_in' | 'takeaway';
    tableId?: string | null;
    status?: 'open' | 'paid';
    amounts?: number[];
    tenantId?: string;
  }
  async function seedOrder(seed: Seed = {}): Promise<{ orderId: string; paymentIds: string[] }> {
    const tenantId = seed.tenantId ?? TENANT_ID;
    const type = seed.type ?? 'dine_in';
    const createdAt = seed.createdAt ?? PAST;
    const amounts = seed.amounts ?? [10000];
    const orderId = randomUUID();
    await db
      .insertInto('orders')
      .values({
        id: orderId,
        tenant_id: tenantId,
        table_id: type === 'takeaway' || seed.tableId === null ? null : (seed.tableId ?? TABLE_ID),
        order_type: type,
        customer_id: type === 'takeaway' ? CUSTOMER_ID : null,
        takeaway_stage: type === 'takeaway' ? 'delivered' : null,
        status: seed.status ?? 'paid',
        order_no: orderNo++,
        store_date: createdAt,
        created_at: createdAt,
        total_cents: amounts.reduce((a, b) => a + b, 0),
      })
      .execute();
    const paymentIds: string[] = [];
    for (const amount of amounts) {
      const id = randomUUID();
      paymentIds.push(id);
      await db
        .insertInto('payments')
        .values({
          id,
          tenant_id: tenantId,
          order_id: orderId,
          payment_type: 'cash',
          payment_scope: amounts.length > 1 ? 'partial' : 'full',
          amount_cents: amount,
          idempotency_key: randomUUID(),
          created_at: createdAt,
        })
        .execute();
    }
    return { orderId, paymentIds };
  }

  const refund = (
    paymentId: string,
    over: Record<string, unknown> = {},
    token = admin.token,
  ): request.Test =>
    request(app)
      .post(`/payments/${paymentId}/refunds`)
      .set('Authorization', `Bearer ${token}`)
      .send({
        amountCents: 10000,
        refundType: 'cash',
        reasonCode: 'complaint',
        idempotencyKey: randomUUID(),
        currentPassword: PASSWORD,
        ...over,
      });
  const voidIt = (paymentId: string): request.Test =>
    request(app)
      .post(`/payments/${paymentId}/void`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ reasonCode: 'other' });
  const outcome = (r: request.Response): [number, string | undefined] => [r.status, r.body.error?.code];
  const rowsOf = (paymentId: string) =>
    db.selectFrom('refunds').selectAll().where('payment_id', '=', paymentId).execute();
  const auditsOf = (paymentId: string) =>
    db
      .selectFrom('audit_logs')
      .select(['payload', 'actor_user_id'])
      .where('tenant_id', '=', TENANT_ID)
      .where('event_type', '=', 'payment.refunded')
      .where('entity_id', '=', paymentId)
      .execute();
  const setTimezone = (timezone: string): Promise<unknown> =>
    db.updateTable('tenant_settings').set({ timezone }).where('tenant_id', '=', TENANT_ID).execute();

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
    for (const id of [TENANT_ID, OTHER_TENANT_ID]) {
      const slug = `rf-${id.slice(0, 8)}`;
      await db.insertInto('tenants').values({ id, name: slug, slug }).execute();
      await db.insertInto('tenant_settings').values({ tenant_id: id, timezone: TZ }).execute();
    }
    await db
      .insertInto('tables')
      .values({ id: TABLE_ID, tenant_id: TENANT_ID, code: 'M-RF', capacity: 4 })
      .execute();
    await db
      .insertInto('customers')
      .values({ id: CUSTOMER_ID, tenant_id: TENANT_ID, full_name: 'Paket Müşterisi' })
      .execute();
    hash = await hashPassword(PASSWORD);
    admin = await user('admin');
  });

  afterAll(async () => {
    for (const id of [TENANT_ID, OTHER_TENANT_ID]) {
      for (const table of ['refunds', 'payments', 'orders', 'customers', 'tables', 'audit_logs', 'refresh_tokens', 'users', 'tenant_settings'] as const) {
        await db.deleteFrom(table).where('tenant_id', '=', id).execute();
      }
      await db.deleteFrom('tenants').where('id', '=', id).execute();
    }
    await db.destroy();
    await appDb.destroy();
    if (prevBypass === undefined) delete process.env['E2E_BYPASS_LOGIN_LIMIT'];
    else process.env['E2E_BYPASS_LOGIN_LIMIT'] = prevBypass;
  });

  it('writes the refund on today, keeps the order paid and leaves one audit row without free text', async () => {
    const { orderId, paymentIds } = await seedOrder();
    const id = paymentIds[0]!;
    const res = await refund(id, { amountCents: 4000, refundType: 'card' });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ remainingCents: 6000, replay: false });

    const row = await db
      .selectFrom('refunds as r')
      .innerJoin('orders as o', (j) => j.on('o.id', '=', orderId))
      .select((eb) => [
        'r.amount_cents',
        'r.refund_type',
        'r.created_by_user_id',
        'r.created_at',
        'o.status',
        eb.fn<string>('to_char', ['r.store_date', eb.val('YYYY-MM-DD')]).as('day'),
        eb.fn<string>('to_char', ['o.store_date', eb.val('YYYY-MM-DD')]).as('order_day'),
      ])
      .where('r.payment_id', '=', id)
      .executeTakeFirstOrThrow();
    const { created_at: writtenAt, ...stored } = row;
    expect(stored).toEqual({
      amount_cents: 4000,
      refund_type: 'card',
      created_by_user_id: admin.id,
      status: 'paid',
      day: new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(writtenAt),
      order_day: '2026-01-10',
    });

    const audits = await auditsOf(id);
    expect(audits).toHaveLength(1);
    expect(audits[0]!.actor_user_id).toBe(admin.id);
    expect(audits[0]!.payload).toEqual({
      order_id: orderId,
      payment_id: id,
      refund_id: res.body.data.refund.id,
      payment_type: 'cash',
      refund_type: 'card',
      amount_cents: 4000,
      refund_reason_code: 'complaint',
      remaining_cents: 6000,
    });

    const list = await request(app)
      .get(`/payments?orderId=${orderId}`)
      .set('Authorization', `Bearer ${admin.token}`);
    expect(list.body.data.payments[0].refunded_cents).toBe(4000);
  });

  it('two parts up to the exact amount pass, one kuruş more does not', async () => {
    const id = (await seedOrder()).paymentIds[0]!;
    expect((await refund(id, { amountCents: 2500 })).status).toBe(201);
    expect(outcome(await refund(id, { amountCents: 7501 }))).toEqual([409, 'REFUND_EXCEEDS_PAID']);
    expect((await refund(id, { amountCents: 7500 })).body.data.remainingCents).toBe(0);
    expect(outcome(await refund(id, { amountCents: 1 }))).toEqual([409, 'REFUND_EXCEEDS_PAID']);
    expect(await rowsOf(id)).toHaveLength(2);
  });

  it('the limit is per payment of a split bill', async () => {
    const { paymentIds } = await seedOrder({ amounts: [3000, 7000] });
    expect(outcome(await refund(paymentIds[0]!, { amountCents: 3001 }))).toEqual([409, 'REFUND_EXCEEDS_PAID']);
    expect((await refund(paymentIds[0]!, { amountCents: 3000 })).status).toBe(201);
    expect((await refund(paymentIds[1]!, { amountCents: 7000 })).status).toBe(201);
  });

  it('concurrent refunds never exceed the payment', async () => {
    for (let round = 0; round < 8; round++) {
      const id = (await seedOrder()).paymentIds[0]!;
      const results = await Promise.all([
        refund(id, { amountCents: 6000 }),
        refund(id, { amountCents: 6000 }),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
      expect(await rowsOf(id)).toHaveLength(1);
    }
  });

  it('the same key is one refund: retried, concurrent, and after a full refund', async () => {
    const id = (await seedOrder()).paymentIds[0]!;
    const idempotencyKey = randomUUID();
    const both = await Promise.all([refund(id, { idempotencyKey }), refund(id, { idempotencyKey })]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 201]);
    const later = await refund(id, { idempotencyKey });
    expect(later.status).toBe(200);
    expect(later.body.data).toMatchObject({ replay: true, remainingCents: 0 });
    // The same payment written in capitals is still the same payment.
    expect((await refund(id.toUpperCase(), { idempotencyKey })).status).toBe(200);
    expect(await rowsOf(id)).toHaveLength(1);
    expect(await auditsOf(id)).toHaveLength(1);
  });

  it('a key cannot be reused for another amount, type, reason or payment', async () => {
    const id = (await seedOrder()).paymentIds[0]!;
    const other = (await seedOrder()).paymentIds[0]!;
    const idempotencyKey = randomUUID();
    expect((await refund(id, { idempotencyKey, amountCents: 1000 })).status).toBe(201);
    for (const [target, over] of [
      [id, { amountCents: 2000 }],
      [id, { amountCents: 1000, refundType: 'card' }],
      [id, { amountCents: 1000, reasonCode: 'other' }],
      [other, { amountCents: 1000 }],
    ] as const) {
      expect(outcome(await refund(target, { idempotencyKey, ...over }))).toEqual([409, 'IDEMPOTENCY_KEY_REUSED']);
    }
    expect(await rowsOf(other)).toHaveLength(0);
  });

  it('one key sent for two payments at once writes one refund', async () => {
    for (let round = 0; round < 5; round++) {
      const ids = [(await seedOrder()).paymentIds[0]!, (await seedOrder()).paymentIds[0]!];
      const idempotencyKey = randomUUID();
      const results = await Promise.all(ids.map((id) => refund(id, { idempotencyKey })));
      expect(results.map(outcome).sort((a, b) => a[0] - b[0])).toEqual([
        [201, undefined],
        [409, 'IDEMPOTENCY_KEY_REUSED'],
      ]);
      expect((await Promise.all(ids.map(rowsOf))).flat()).toHaveLength(1);
    }
  });

  it('the day turns at local midnight, not after 24 hours', async () => {
    const { rows } = await sql<{ midnight: Date }>`
      SELECT date_trunc('day', now() AT TIME ZONE ${TZ}) AT TIME ZONE ${TZ} AS midnight`.execute(db);
    const midnight = rows[0]!.midnight.getTime();
    // Yesterday 23:50 — may be only minutes ago.
    const before = await seedOrder({ createdAt: new Date(midnight - 10 * 60_000) });
    const after = await seedOrder({ createdAt: new Date(midnight) });
    expect((await refund(before.paymentIds[0]!)).status).toBe(201);
    expect(outcome(await refund(after.paymentIds[0]!))).toEqual([409, 'REFUND_SAME_DAY']);
  });

  it('a paid bill is either voidable or refundable: never both, never neither', async () => {
    const now = new Date();
    const cases: Array<[string, Seed, 'void' | 'refund']> = [
      ['dine-in today', { createdAt: now }, 'void'],
      ['dine-in earlier day', {}, 'refund'],
      ['dine-in today, table deleted', { createdAt: now, tableId: null }, 'refund'],
      ['takeaway today', { createdAt: now, type: 'takeaway' }, 'refund'],
      ['takeaway earlier day', { type: 'takeaway' }, 'refund'],
    ];
    for (const [name, seed, expected] of cases) {
      const { orderId, paymentIds } = await seedOrder(seed);
      const day = new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(seed.createdAt ?? PAST);
      const list = await request(app)
        .get(`/reports/closed-orders?limit=50&range=custom&from=${day}&to=${day}`)
        .set('Authorization', `Bearer ${admin.token}`);
      expect(list.status, name).toBe(200);
      const row = (list.body.data.orders as Array<Record<string, unknown>>).find((o) => o['orderId'] === orderId);
      expect([name, row?.['paymentVoidAllowed'], row?.['refundAllowed']]).toEqual([
        name,
        expected === 'void',
        expected === 'refund',
      ]);
      // The guards agree with the list.
      if (expected === 'void') {
        expect(outcome(await refund(paymentIds[0]!)), name).toEqual([409, 'REFUND_SAME_DAY']);
        expect((await voidIt(paymentIds[0]!)).status, name).toBe(200);
      } else {
        expect((await voidIt(paymentIds[0]!)).status, name).toBe(409);
        expect((await refund(paymentIds[0]!)).status, name).toBe(201);
      }
    }
  });

  it('closed orders shows the refunded sum and stops offering a full refund again', async () => {
    const { orderId, paymentIds } = await seedOrder({ createdAt: new Date('2026-01-11T10:00:00Z') });
    const row = async (): Promise<Record<string, unknown>> => {
      const res = await request(app)
        .get('/reports/closed-orders?limit=50&range=custom&from=2026-01-11&to=2026-01-11')
        .set('Authorization', `Bearer ${admin.token}`);
      return (res.body.data.orders as Array<Record<string, unknown>>).find((o) => o['orderId'] === orderId)!;
    };
    expect(await row()).toMatchObject({ totalCents: 10000, refundedCents: 0, refundAllowed: true });
    await refund(paymentIds[0]!, { amountCents: 3000 });
    expect(await row()).toMatchObject({ totalCents: 10000, refundedCents: 3000, refundAllowed: true });
    await refund(paymentIds[0]!, { amountCents: 7000 });
    expect(await row()).toMatchObject({ totalCents: 10000, refundedCents: 10000, refundAllowed: false });
  });

  it('closed orders counts every payment of a split bill, but not a voided one', async () => {
    const createdAt = new Date('2026-01-12T10:00:00Z');
    const { orderId, paymentIds } = await seedOrder({ createdAt, amounts: [4000, 6000] });
    const allowed = async (): Promise<unknown> => {
      const res = await request(app)
        .get('/reports/closed-orders?limit=50&range=custom&from=2026-01-12&to=2026-01-12')
        .set('Authorization', `Bearer ${admin.token}`);
      return (res.body.data.orders as Array<Record<string, unknown>>).find((o) => o['orderId'] === orderId)?.['refundAllowed'];
    };
    // The larger payment is fully refunded, the smaller one is still open to it.
    expect((await refund(paymentIds[1]!, { amountCents: 6000 })).status).toBe(201);
    expect(await allowed()).toBe(true);
    // Voided → nothing refundable is left, although 6000 < 4000 + 6000.
    await db
      .updateTable('payments')
      .set({ voided_at: new Date(), void_reason_code: 'other' })
      .where('id', '=', paymentIds[0]!)
      .execute();
    expect(await allowed()).toBe(false);
  });

  it('open bill, voided payment and unknown or foreign payment are refused', async () => {
    const open = await seedOrder({ status: 'open', tableId: null });
    expect(outcome(await refund(open.paymentIds[0]!))).toEqual([409, 'REFUND_ORDER_NOT_PAID']);

    const split = await seedOrder({ amounts: [4000, 6000] });
    await db
      .updateTable('payments')
      .set({ voided_at: new Date(), void_reason_code: 'other' })
      .where('id', '=', split.paymentIds[0]!)
      .execute();
    expect(outcome(await refund(split.paymentIds[0]!, { amountCents: 100 }))).toEqual([409, 'PAYMENT_ALREADY_VOIDED']);

    expect(outcome(await refund(randomUUID()))).toEqual([404, 'PAYMENT_NOT_FOUND']);
    const foreign = await seedOrder({ tenantId: OTHER_TENANT_ID, tableId: null });
    expect(outcome(await refund(foreign.paymentIds[0]!))).toEqual([404, 'PAYMENT_NOT_FOUND']);
    expect(await rowsOf(foreign.paymentIds[0]!)).toHaveLength(0);
  });

  it('a refunded payment cannot be voided after the time zone moved the day back', async () => {
    // UTC-12 → UTC+14 is at least one calendar day later at any moment.
    try {
      await setTimezone('Etc/GMT+12');
      const { orderId, paymentIds } = await seedOrder({ createdAt: new Date(), amounts: [4000, 6000] });
      await setTimezone('Pacific/Kiritimati');
      expect((await refund(paymentIds[0]!, { amountCents: 100 })).status).toBe(201);
      await setTimezone('Etc/GMT+12');
      expect(outcome(await voidIt(paymentIds[0]!))).toEqual([409, 'PAYMENT_VOID_HAS_REFUND']);
      // Voiding its sibling would re-open the bill with a refunded payment on it.
      expect(outcome(await voidIt(paymentIds[1]!))).toEqual([409, 'PAYMENT_VOID_HAS_REFUND']);
      // … so the list must not offer it either.
      const list = await request(app)
        .get('/reports/closed-orders?limit=50&range=today')
        .set('Authorization', `Bearer ${admin.token}`);
      const row = (list.body.data.orders as Array<Record<string, unknown>>).find((o) => o['orderId'] === orderId);
      expect(row).toMatchObject({ paymentVoidAllowed: false, refundAllowed: false, refundedCents: 100 });
    } finally {
      await setTimezone(TZ);
    }
  });

  it('the refund day follows the tenant time zone and stays put when the zone changes', async () => {
    const id = (await seedOrder()).paymentIds[0]!;
    // Together the two zones differ from Istanbul's date at every hour of the day.
    const zones = ['Etc/GMT+12', 'Pacific/Kiritimati'];
    try {
      for (const zone of zones) {
        await setTimezone(zone);
        expect((await refund(id, { amountCents: 100 })).status).toBe(201);
      }
    } finally {
      await setTimezone(TZ);
    }
    const { rows } = await sql<{ day: string; expected: string }>`
      SELECT r.store_date::text AS day,
             (r.created_at AT TIME ZONE z.zone)::date::text AS expected
        FROM (SELECT *, row_number() OVER (ORDER BY created_at) AS n
                FROM refunds WHERE payment_id = ${id}) r
        JOIN unnest(${zones}::text[]) WITH ORDINALITY AS z(zone, n) ON z.n = r.n`.execute(db);
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(row.day).toBe(row.expected);
    expect(rows[0]!.day).not.toBe(rows[1]!.day);
  });

  it.each([
    ['zero', { amountCents: 0 }],
    ['negative', { amountCents: -1 }],
    ['fraction', { amountCents: 10.5 }],
    ['unknown reason', { reasonCode: 'Ahmet Bey istedi' }],
    ['unknown type', { refundType: 'cheque' }],
    ['no key', { idempotencyKey: undefined }],
  ])('invalid body (%s) → 400', async (_name, over) => {
    const id = (await seedOrder()).paymentIds[0]!;
    expect((await refund(id, over)).status).toBe(400);
    expect(await rowsOf(id)).toHaveLength(0);
  });

  it('only an admin, and only with the own password', async () => {
    const id = (await seedOrder()).paymentIds[0]!;
    for (const role of ['cashier', 'waiter', 'kitchen'] as const) {
      expect((await refund(id, {}, (await user(role)).token)).status, role).toBe(403);
    }
    expect(outcome(await refund(id, { currentPassword: undefined }))).toEqual([403, 'USER_CURRENT_PASSWORD_REQUIRED']);

    // Demoted after signing in: the token still says admin, the database does not.
    const demoted = await user('admin');
    await db.updateTable('users').set({ role: 'cashier' }).where('id', '=', demoted.id).execute();
    expect(outcome(await refund(id, {}, demoted.token))).toEqual([403, 'AUTH_FORBIDDEN']);
    expect(await rowsOf(id)).toHaveLength(0);
  });

  it('five wrong passwords block the sixth try, counted together with the users screen', async () => {
    const id = (await seedOrder()).paymentIds[0]!;
    const guesser = await user('admin');
    for (let i = 0; i < 3; i++) {
      expect(outcome(await refund(id, { currentPassword: 'yanlis' }, guesser.token))).toEqual([403, 'USER_CURRENT_PASSWORD_INVALID']);
    }
    for (let i = 0; i < 2; i++) {
      const res = await request(app)
        .post('/users')
        .set('Authorization', `Bearer ${guesser.token}`)
        .send({ email: `x-${randomUUID()}@example.com`, password: PASSWORD, name: 'x', role: 'admin', currentPassword: 'yanlis' });
      expect(outcome(res)).toEqual([403, 'USER_CURRENT_PASSWORD_INVALID']);
    }
    // Even the right one now.
    expect(outcome(await refund(id, {}, guesser.token))).toEqual([429, 'AUTH_RATE_LIMITED']);
    expect(await rowsOf(id)).toHaveLength(0);
  });
});
