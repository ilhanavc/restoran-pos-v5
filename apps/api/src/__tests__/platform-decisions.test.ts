/**
 * ADR-067 PR-4b — from the webhook to the answer the platform gets, end to end: the REAL
 * endpoints, the REAL role, the worker, and both platforms as a fake server with a memory.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import type { Express } from 'express';
import jwt from 'jsonwebtoken';
import type { Kysely } from 'kysely';
import { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createKysely, listDeliveryWorkTenants, type DB } from '@restoran-pos/db';
import type { UserRole } from '@restoran-pos/shared-types';
import { buildApp } from '../app';
import { signAccessToken } from '../auth/jwt';
import type { DeliveryConfig } from '../delivery/config';
import { createDeliveryDesk } from '../delivery/desk';
import { sealTrendyolGoCredentials } from '../delivery/trendyol-go-client';
import { createDeliveryWorker, type DeliveryWorker } from '../delivery/worker';
import { logger } from '../logger';
import { createAppTenantPool } from './helpers/appTenantPool';
import { FakeDeliveryPlatforms, TGO_API, YS_API, YS_HOST } from './helpers/fakeDeliveryPlatforms';

const DATABASE_URL = process.env['DATABASE_URL'];
const describeDb = DATABASE_URL ? describe : describe.skip;
const SECRET = 'test-secret-min-32-chars-please-be-long-enough';
const TGO_SECRET = 't'.repeat(40);
const KEY = randomBytes(32);

describeDb('deciding on platform orders (ADR-067 PR-4b)', () => {
  let pool: Pool;
  let appPool: Pool;
  let db: Kysely<DB>;
  let app: Express;
  let worker: DeliveryWorker;
  const platforms = new FakeDeliveryPlatforms();
  const alarm = vi.fn();
  let locked = false;
  let publicAddress = '93.184.216.34';
  const T = randomUUID();
  const USERS: Record<UserRole, string> = { admin: randomUUID(), cashier: randomUUID(), waiter: randomUUID(), kitchen: randomUUID() };
  const YS = randomUUID();
  const TGO = randomUUID();
  const SUPPLIER = 100_000 + Math.floor(Math.random() * 900_000_000);
  const STORE = 1 + Math.floor(Math.random() * 1_000_000);

  type Row = Record<string, unknown>;
  const many = async (sql: string, values: unknown[] = []): Promise<Row[]> => (await pool.query(sql, values)).rows as Row[];
  const one = async (sql: string, values: unknown[] = []): Promise<Row> => (await many(sql, values))[0]!;
  const order = (id: string): Promise<Row> => one('SELECT * FROM platform_orders WHERE id = $1', [id]);
  const bill = (id: string): Promise<Row | undefined> => one('SELECT * FROM orders WHERE platform_order_id = $1', [id]);
  const outbox = async (id: string): Promise<string[]> =>
    (await many('SELECT kind, status, last_error FROM platform_outbox WHERE platform_order_id = $1 ORDER BY created_at, kind', [id])).map((r) =>
      [r['kind'], r['status'], r['last_error']].filter((v) => v !== null).join(':'),
    );
  const audits = async (id: string): Promise<Array<[string, unknown]>> =>
    (await many(`SELECT event_type, actor_user_id FROM audit_logs WHERE payload->>'platform_order_id' = $1 ORDER BY created_at, event_type`, [id])).map((r) => [
      String(r['event_type']).replace('platform_order.', ''), r['actor_user_id'],
    ]);
  const slips = async (id: string): Promise<number> => {
    const b = await bill(id);
    return (await many(`SELECT 1 FROM print_jobs WHERE payload->'meta'->>'orderId' = $1`, [b?.['id'] ?? ''])).length;
  };
  /** The next look, as if the waiting time were over. */
  const later = async (): Promise<void> => {
    await pool.query(`UPDATE platform_outbox SET next_attempt_at = now() WHERE tenant_id = $1 AND status = 'queued'`, [T]);
    await worker.workFor(T);
  };
  const press = (id: string, act: string, body: object = {}, role: UserRole = 'cashier'): request.Test =>
    request(app)
      .post(`/platform-orders/${id}/${act}`)
      .set('authorization', `Bearer ${signAccessToken({ sub: USERS[role], tenant_id: T, role }, SECRET)}`)
      .send(body);
  const codeOf = (res: request.Response): [number, string | undefined] => [res.status, (res.body as { error?: { code?: string } }).error?.code];
  const stage = async (id: string, to: string): Promise<request.Response> =>
    request(app)
      .patch(`/orders/${String((await bill(id))?.['id'])}/takeaway-stage`)
      .set('authorization', `Bearer ${signAccessToken({ sub: USERS.admin, tenant_id: T, role: 'admin' }, SECRET)}`)
      .send({ stage: to });

  const ysToken = (): string => `Bearer ${jwt.sign({ service: 'middleware' }, 'ys-secret', { algorithm: 'HS512' })}`;
  async function ysOrder(over: Row = {}): Promise<string> {
    const token = randomUUID();
    platforms.ys.set(token, { status: 'received' });
    const res = await request(app).post(`/webhooks/yemeksepeti/order/${YS}`).set('authorization', ysToken()).send({
      token, code: 'n0s1-w0k1', createdAt: new Date().toISOString(), expiryDate: new Date(Date.now() + 15 * 60_000).toISOString(),
      customer: { firstName: 'Ayşe', lastName: 'Gizli', mobilePhone: '0555' }, discounts: [], expeditionType: 'delivery',
      delivery: { address: { street: 'Gizli Sokak' }, riderPickupTime: null }, payment: { status: 'paid', type: 'online' }, test: false,
      platformRestaurant: { id: 'ys-vendor' }, price: { grandTotal: '100.00', collectFromCustomer: '0.00' },
      products: [{ id: 'p1', name: 'Pide', paidPrice: '100.00', quantity: '1' }],
      callbackUrls: {
        orderAcceptedUrl: `${YS_API}/v2/order/status/${token}`, orderRejectedUrl: `${YS_API}/v2/order/status/${token}`,
        orderPickedUpUrl: `${YS_API}/v2/order/status/${token}`,
      },
      ...over,
    });
    expect(res.status).toBe(200);
    return (res.body as { remoteResponse: { remoteOrderId: string } }).remoteResponse.remoteOrderId;
  }
  const ysState = async (id: string): Promise<Row> => platforms.ys.get(String((await order(id))['external_id'])) as unknown as Row;
  const ysSaysCancelled = async (id: string): Promise<void> => {
    expect(
      (await request(app).put(`/webhooks/yemeksepeti/remoteId/${YS}/remoteOrder/${id}/posOrderStatus`).set('authorization', ysToken()).send({ status: 'ORDER_CANCELLED' })).status,
    ).toBe(200);
  };

  const tgoEvent = async (packageId: string): Promise<void> => {
    const res = await request(app).post('/webhooks/trendyol-go/any').set('x-webhook-secret', TGO_SECRET).send({ id: packageId, supplierId: SUPPLIER, storeId: STORE });
    expect(res.status).toBe(200);
  };
  async function tgoOrder(over: Row = {}): Promise<{ id: string; pkg: Row & { packageStatus: string } }> {
    const packageId = randomBytes(16).toString('hex');
    const pkg = {
      id: packageId, supplierId: SUPPLIER, storeId: STORE, orderCode: '047', orderNumber: '9', packageStatus: 'Created', deliveryType: 'STORE', storePickupSelected: false,
      packageCreationDate: Date.now(), totalPrice: 100, customer: { firstName: 'Oms', lastName: 'M.' }, payment: { paymentType: 'PAY_WITH_CARD' },
      lines: [{ name: 'Pide', productId: 1, unitSellingPrice: 50, items: [{ packageItemId: 'i1' }, { packageItemId: 'i2' }] }], ...over,
    };
    platforms.tgo.set(packageId, pkg);
    await tgoEvent(packageId);
    return { id: String((await one('SELECT id FROM platform_orders WHERE external_id = $1', [packageId]))['id']), pkg };
  }
  /** Accepted by the cashier and by the platform. */
  async function accepted(from: 'ys' | 'tgo', over: Row = {}): Promise<string> {
    const id = from === 'ys' ? await ysOrder(over) : (await tgoOrder(over)).id;
    expect((await press(id, 'accept', { prepMinutes: 20 })).status).toBe(202);
    await worker.workFor(T);
    expect((await order(id))['status']).toBe('accepted');
    platforms.reset();
    return id;
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: DATABASE_URL, max: 2 });
    appPool = createAppTenantPool(DATABASE_URL ?? '');
    db = createKysely(appPool);
    const config: DeliveryConfig = {
      yemeksepeti: { webhookSecrets: ['ys-secret'], callbackHosts: [YS_HOST], apiUrl: YS_API, username: 'pos', password: 'pw', chainCode: 'chain-1' },
      trendyolGo: { webhookSecrets: [TGO_SECRET], apiUrl: TGO_API, executorEmail: 'destek@example.com', credentialsKey: KEY },
    };
    const desk = createDeliveryDesk({ db });
    worker = createDeliveryWorker({
      db, desk, config, alarm, fetch: platforms.fetch, isLocked: () => locked, resolveHost: async () => [publicAddress],
    });
    // No `kick`: every test decides itself when the worker looks.
    app = buildApp({
      pool: appPool, db, accessSecret: SECRET, agentSecret: `agent-${SECRET}`, tenantId: T, webOrigin: 'http://localhost',
      delivery: { config, desk, fetch: platforms.fetch, alarm },
    });
    const slug = `pd-${T.slice(0, 8)}`;
    await pool.query('INSERT INTO tenants (id, name, slug) VALUES ($1, $2, $2)', [T, slug]);
    await pool.query('INSERT INTO tenant_settings (tenant_id) VALUES ($1)', [T]);
    await pool.query(`INSERT INTO tenant_subscriptions (tenant_id, status, paid_until) VALUES ($1, 'active', now() + interval '30 days')`, [T]);
    for (const [role, id] of Object.entries(USERS)) {
      await pool.query(`INSERT INTO users (id, tenant_id, email, username, password_hash, role) VALUES ($1, $2, $3, $4, 'x', $5)`, [id, T, `${role}-${slug}@example.com`, `${role}-${slug}`, role]);
    }
    await pool.query(
      `INSERT INTO platform_connections (id, tenant_id, platform, external_vendor_id, status, verified_at) VALUES ($1, $2, 'yemeksepeti', 'ys-vendor', 'active', now())`,
      [YS, T],
    );
    await pool.query(
      `INSERT INTO platform_connections (id, tenant_id, platform, external_supplier_id, external_vendor_id, status, verified_at, credentials_sealed, credentials_key_version)
       VALUES ($1, $2, 'trendyol_go', $3, $4, 'active', now(), $5, 1)`,
      [TGO, T, String(SUPPLIER), String(STORE), sealTrendyolGoCredentials(KEY, { tenantId: T, connectionId: TGO }, { apiKey: 'k', apiSecret: 's' })],
    );
  });
  beforeEach(async () => {
    // What an earlier test left waiting is not this test's business.
    await pool.query(`UPDATE platform_outbox SET status = 'done' WHERE tenant_id = $1 AND status = 'queued'`, [T]);
    await pool.query(`UPDATE platform_orders SET status = 'expired' WHERE tenant_id = $1 AND status IN ('pending', 'accepting', 'rejecting')`, [T]);
    platforms.reset();
    alarm.mockReset();
    locked = false;
    publicAddress = '93.184.216.34';
  });
  afterAll(async () => {
    await worker.stop();
    for (const table of [
      'print_jobs', 'payments', 'order_item_attributes', 'order_items', 'order_item_batches', 'orders', 'order_no_counters', 'platform_outbox', 'platform_orders',
      'platform_connections', 'agents', 'agent_registration_keys', 'audit_logs', 'users', 'tenant_subscriptions', 'tenant_settings',
    ]) await pool.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [T]);
    await pool.query('DELETE FROM tenants WHERE id = $1', [T]);
    await Promise.all([pool.end(), appPool.end()]);
  });

  describe('accepting', () => {
    it('Yemeksepeti: nothing is cooked before the platform has said yes (K1)', async () => {
      const id = await ysOrder();
      const res = await press(id, 'accept', { prepMinutes: 25 });
      expect([res.status, res.body]).toEqual([202, { data: { id, status: 'accepting' } }]);
      expect(await bill(id)).toBeUndefined();

      const before = Date.now();
      await worker.workFor(T);
      expect(await order(id)).toMatchObject({ status: 'accepted', prep_minutes: 25, decided_source: 'user', decided_by_user_id: USERS.cashier });
      expect(await bill(id)).toMatchObject({ status: 'open', takeaway_stage: 'preparing', total_cents: 10000, channel: 'yemeksepeti' });
      expect(await slips(id)).toBe(2); // kitchen and package
      expect(await outbox(id)).toEqual(['accept:done']);
      expect(await audits(id)).toEqual([['accepted', USERS.cashier]]);
      expect(platforms.news).toHaveLength(1);
      expect(platforms.news[0]!.body).toMatchObject({ status: 'order_accepted', remoteOrderId: id });
      const promised = new Date(String((await ysState(id))['acceptanceTime'])).getTime();
      expect(promised - before).toBeGreaterThan(24 * 60_000);
      expect(promised - before).toBeLessThan(26 * 60_000);
      expect(alarm).not.toHaveBeenCalled();
    });

    it('the delivery time the platform promised is kept when it is later (Amd1 item 5)', async () => {
      const wanted = new Date(Date.now() + 3 * 3_600_000).toISOString();
      const id = await ysOrder({ delivery: { address: { street: 'x' }, riderPickupTime: null, expectedDeliveryTime: wanted } });
      await press(id, 'accept', { prepMinutes: 20 });
      await worker.workFor(T);
      expect((await ysState(id))['acceptanceTime']).toBe(wanted);
    });

    it("Trendyol Go: with the restaurant's own key and the preparation time", async () => {
      const { id, pkg } = await tgoOrder();
      await press(id, 'accept', { prepMinutes: 35 });
      await worker.workFor(T);
      expect(pkg.packageStatus).toBe('Picking');
      expect(platforms.news.map((s) => [s.method, s.url.slice(TGO_API.length), s.body])).toEqual([
        ['PUT', `/order/meal/suppliers/${String(SUPPLIER)}/packages/picked`, { packageId: pkg['id'], preparationTime: 35 }],
      ]);
      expect(platforms.news[0]!.authorization).toBe(`Basic ${Buffer.from('k:s').toString('base64')}`);
      expect(await order(id)).toMatchObject({ status: 'accepted' });
      expect(await bill(id)).toMatchObject({ status: 'open' });
    });

    it.each(['ys', 'tgo'] as const)('%s: the yes got lost on the way back — recognised, one bill', async (from) => {
      const id = from === 'ys' ? await ysOrder() : (await tgoOrder()).id;
      await press(id, 'accept', { prepMinutes: 20 });
      platforms.fail = [{ at: from === 'ys' ? '/v2/order/status' : '/picked', how: 'answer-lost' }];
      await worker.workFor(T);
      expect(await order(id)).toMatchObject({ status: 'accepting' });
      expect(await bill(id)).toBeUndefined();
      expect(await outbox(id)).toEqual(['accept:queued:TIMEOUT']);
      await later();
      expect(await order(id)).toMatchObject({ status: 'accepted' });
      expect(await many('SELECT 1 FROM orders WHERE platform_order_id = $1', [id])).toHaveLength(1);
      expect(await slips(id)).toBe(2);
    });

    it.each([
      ['not ready there yet', { status: 409, body: { code: 'INVALID_REQUEST', currentState: 'WAITING_FOR_ACKNOWLEDGEMENT' } }, 'NOT_READY'],
      ['busy', 503, 'HTTP_503'],
      ['line down', 'lost', 'NETWORK'],
    ] as const)('%s: tried again, then accepted', async (_n, how, code) => {
      const id = await ysOrder();
      await press(id, 'accept', { prepMinutes: 20 });
      platforms.fail = [{ at: '/v2/order/status', how }];
      await worker.workFor(T);
      expect(await outbox(id)).toEqual([`accept:queued:${code}`]);
      // Not at once: the next attempt has its time.
      await worker.workFor(T);
      expect(platforms.news).toHaveLength(1);
      await later();
      expect(await order(id)).toMatchObject({ status: 'accepted' });
    });

    it.each(['ys', 'tgo'] as const)('%s: cancelled there in the meantime → nothing is cooked', async (from) => {
      let id: string;
      if (from === 'ys') {
        id = await ysOrder();
        (await ysState(id))['status'] = 'cancelled';
      } else {
        const o = await tgoOrder();
        ({ id } = o);
        o.pkg.packageStatus = 'Cancelled';
      }
      await press(id, 'accept', { prepMinutes: 20 });
      await worker.workFor(T);
      expect(await order(id)).toMatchObject({ status: 'cancelled' });
      expect(await bill(id)).toBeUndefined();
      expect(await audits(id)).toEqual([['cancelled_by_platform', null]]);
      expect(await outbox(id)).toEqual(['accept:done']);
    });

    it('the time runs out: red on the screen and one alarm, never silent (K1)', async () => {
      const id = await ysOrder();
      await press(id, 'accept', { prepMinutes: 20 });
      await pool.query(`UPDATE platform_orders SET decided_at = now() - interval '6 minutes', expires_at = now() - interval '1 second' WHERE id = $1`, [id]);
      platforms.fail = [{ at: '/v2/order/status', how: 503 }];
      await worker.workFor(T);
      expect(await order(id)).toMatchObject({ status: 'expired', reason_code: 'ACCEPT_FAILED' });
      expect(await outbox(id)).toEqual(['accept:failed:HTTP_503']);
      expect(await audits(id)).toEqual([['expired', null]]);
      expect(alarm).toHaveBeenCalledTimes(1);
    });

    it('a forged order: the platform does not know it, so it ends here (K6.1)', async () => {
      const id = await ysOrder();
      platforms.ys.clear();
      await press(id, 'accept', { prepMinutes: 20 });
      await worker.workFor(T);
      expect(await order(id)).toMatchObject({ status: 'expired', reason_code: 'ACCEPT_FAILED' });
      expect(await bill(id)).toBeUndefined();
    });

    it('how the door is paid is asked BEFORE the platform hears yes (K3)', async () => {
      const over = { payment: { status: 'pending', type: 'something-new' }, price: { grandTotal: '100.00', collectFromCustomer: '100.00' } };
      const id = await ysOrder(over);
      expect(codeOf(await press(id, 'accept', { prepMinutes: 20 }))).toEqual([409, 'PLATFORM_PAYMENT_UNCLEAR']);
      await worker.workFor(T);
      expect(platforms.news).toHaveLength(0);
      expect(await order(id)).toMatchObject({ status: 'pending' });
      expect((await press(id, 'accept', { prepMinutes: 20, collectType: 'card' })).status).toBe(202);
      expect(await order(id)).toMatchObject({ collect_type: 'card' });
      await worker.workFor(T);
      expect(await bill(id)).toMatchObject({ planned_payment_type: 'card' });
    });

    it('what the platform said about the payment is not overruled', async () => {
      const id = await ysOrder({ payment: { status: 'pending', type: 'cash' }, price: { grandTotal: '100.00', collectFromCustomer: '100.00' } });
      await press(id, 'accept', { prepMinutes: 20, collectType: 'card' });
      expect(await order(id)).toMatchObject({ collect_type: 'cash' });
    });

    it('two cashiers at once: one decision, one message', async () => {
      const id = await ysOrder();
      const answers = await Promise.all([press(id, 'accept', { prepMinutes: 20 }), press(id, 'accept', { prepMinutes: 40 }), press(id, 'reject', { reason: 'closed' })]);
      expect(answers.map((r) => r.status).sort()).toEqual([202, 409, 409]);
      await Promise.all([worker.workFor(T), worker.workFor(T)]);
      expect(platforms.news).toHaveLength(1);
    });

    it('a test order is accepted without a bill and without a slip (K12.3)', async () => {
      const id = await ysOrder({ test: true });
      await press(id, 'accept', { prepMinutes: 20 });
      await worker.workFor(T);
      expect(await order(id)).toMatchObject({ status: 'accepted' });
      expect(await bill(id)).toBeUndefined();
      expect(await audits(id)).toEqual([['accepted', USERS.cashier]]);
      expect(await outbox(id)).toEqual(['accept:done']);
    });

    it('sent by another process a moment ago: not sent twice', async () => {
      const id = await ysOrder();
      await press(id, 'accept', { prepMinutes: 20 });
      await pool.query(`UPDATE platform_outbox SET attempts = 1, next_attempt_at = now() + interval '60 seconds' WHERE platform_order_id = $1`, [id]);
      await worker.workFor(T);
      expect(platforms.sent).toHaveLength(0);
    });

    it('too late, unknown, wrong role, no preparation time', async () => {
      const id = await ysOrder();
      expect((await press(id, 'accept', {})).status).toBe(400);
      expect((await press(id, 'accept', { prepMinutes: 20 }, 'waiter')).status).toBe(403);
      expect((await press(id, 'accept', { prepMinutes: 20 }, 'kitchen')).status).toBe(403);
      expect(codeOf(await press(randomUUID(), 'accept', { prepMinutes: 20 }))).toEqual([404, 'PLATFORM_ORDER_NOT_FOUND']);
      await pool.query(`UPDATE platform_orders SET expires_at = now() WHERE id = $1`, [id]);
      expect(codeOf(await press(id, 'accept', { prepMinutes: 20 }))).toEqual([409, 'PLATFORM_ORDER_NOT_PENDING']);
      await worker.workFor(T);
      expect(await order(id)).toMatchObject({ status: 'expired', reason_code: 'NO_ANSWER' });
      expect(await audits(id)).toEqual([['expired', null]]);
    });

    it("another business cannot touch it, not even with the order's number", async () => {
      const id = await ysOrder();
      const other = signAccessToken({ sub: randomUUID(), tenant_id: randomUUID(), role: 'admin' }, SECRET);
      const res = await request(app).post(`/platform-orders/${id}/accept`).set('authorization', `Bearer ${other}`).send({ prepMinutes: 20 });
      expect([401, 404]).toContain(res.status);
      expect(await order(id)).toMatchObject({ status: 'pending' });
    });
  });

  describe('our key goes to the platform and nowhere else (K6.4)', () => {
    it.each(['127.0.0.1', '10.0.0.5', '169.254.169.254', '::1', '::ffff:10.0.0.5', 'fd00::1'])('the name points to %s: nothing is sent', async (address) => {
      const id = await ysOrder();
      await press(id, 'accept', { prepMinutes: 20 });
      publicAddress = address;
      await worker.workFor(T);
      expect(platforms.sent).toHaveLength(0);
      expect(await outbox(id)).toEqual(['accept:queued:ADDRESS_NOT_PUBLIC']);
    });

    it('the address is checked again before sending, not only when it came', async () => {
      const id = await ysOrder();
      await press(id, 'accept', { prepMinutes: 20 });
      await pool.query('ALTER TABLE platform_orders DISABLE TRIGGER platform_orders_callback_guard');
      await pool.query(`UPDATE platform_orders SET callback_urls = jsonb_build_object('accepted', 'https://evil.example/' || external_id) WHERE id = $1`, [id]);
      await pool.query('ALTER TABLE platform_orders ENABLE TRIGGER platform_orders_callback_guard');
      await worker.workFor(T);
      expect(platforms.sent.filter((s) => s.url.includes('evil'))).toHaveLength(0);
      expect(await outbox(id)).toEqual(['accept:queued:ADDRESS_NOT_ALLOWED']);
    });

    it("a forged order that borrows another order's address accepts nothing and cooks nothing (K6.1)", async () => {
      const real = await ysOrder();
      const address = `${YS_API}/v2/order/status/${String((await order(real))['external_id'])}`;
      const forged = await ysOrder({ token: `forged-${randomUUID()}`, callbackUrls: { orderAcceptedUrl: address, orderRejectedUrl: address } });
      await press(forged, 'accept', { prepMinutes: 20 });
      await worker.workFor(T);
      expect(await bill(forged)).toBeUndefined();
      expect(await order(forged)).toMatchObject({ status: 'expired', reason_code: 'ACCEPT_FAILED' });
      expect(await ysState(real)).toMatchObject({ status: 'received' });
      expect(await outbox(forged)).toEqual(['accept:failed:ADDRESS_OF_ANOTHER_ORDER']);
    });

    it('one sign-in serves many orders, also at the same moment; a withdrawn token is replaced once', async () => {
      const ids = [await ysOrder(), await ysOrder(), await ysOrder()];
      for (const id of ids) await press(id, 'accept', { prepMinutes: 20 });
      platforms.tokens.clear();
      await worker.workFor(T);
      expect(platforms.logins).toBe(1);
      const before = platforms.logins;
      platforms.tokens.clear();
      const id = await ysOrder();
      await press(id, 'accept', { prepMinutes: 20 });
      await worker.workFor(T);
      expect(await order(id)).toMatchObject({ status: 'accepted' });
      expect(platforms.logins).toBe(before + 1);
    });

    it('nothing of the order and no secret in log or alarm', async () => {
      const said: unknown[] = [];
      const spies = (['info', 'warn', 'error'] as const).map((level) => vi.spyOn(logger, level).mockImplementation((...args: unknown[]) => void said.push(args)));
      const id = await ysOrder();
      platforms.ys.clear();
      await press(id, 'accept', { prepMinutes: 20 });
      await worker.workFor(T);
      expect(alarm).toHaveBeenCalled();
      const text = JSON.stringify([said, alarm.mock.calls.map((c) => (c[0] as Error).message)]);
      expect(text).toContain('HTTP_400');
      expect(text).not.toMatch(/Ayşe|Gizli|0555|Bearer|"pw"|eyJ/);
      spies.forEach((s) => s.mockRestore());
    });
  });

  describe('rejecting', () => {
    it('the platform hears it in its own words; no bill, no order number', async () => {
      const ys = await ysOrder();
      expect((await press(ys, 'reject', { reason: 'item_unavailable' })).status).toBe(202);
      const { id: tgo, pkg } = await tgoOrder();
      expect((await press(tgo, 'reject', { reason: 'item_unavailable' })).status).toBe(202);
      await worker.workFor(T);
      expect(await ysState(ys)).toMatchObject({ status: 'cancelled', reason: 'ITEM_UNAVAILABLE' });
      // Every item of the package: a part would only be a partial cancellation.
      expect(platforms.news.find((s) => s.url.endsWith('/unsupplied'))?.body).toEqual({ packageId: pkg['id'], itemIdList: ['i1', 'i2'], reasonId: 621 });
      for (const id of [ys, tgo]) {
        expect(await order(id)).toMatchObject({ status: 'rejected', reason_code: 'item_unavailable' });
        expect(await bill(id)).toBeUndefined();
        expect(await audits(id)).toEqual([['rejected', USERS.cashier]]);
      }
    });

    it('the platform tells us about our own rejection: still a rejection, written once', async () => {
      const { id, pkg } = await tgoOrder();
      await press(id, 'reject', { reason: 'closed' });
      platforms.fail = [{ at: '/unsupplied', how: 'answer-lost' }];
      await worker.workFor(T);
      expect(await order(id)).toMatchObject({ status: 'rejecting' });
      await tgoEvent(String(pkg['id']));
      expect(await order(id)).toMatchObject({ status: 'rejected', reason_code: 'closed' });
      await later();
      expect(await audits(id)).toEqual([['rejected', USERS.cashier]]);
    });

    it.each([
      ['a reason this platform does not know', 'cannot_prepare', {}],
      ['a reason for own couriers only', 'no_courier', { delivery: { riderPickupTime: '2030-01-01T10:00:00.000Z' } }],
    ])('%s: refused before anything happens', async (_n, reason, over) => {
      const id = await ysOrder(over);
      expect(codeOf(await press(id, 'reject', { reason }))).toEqual([409, 'PLATFORM_REASON_NOT_ALLOWED']);
      expect(await order(id)).toMatchObject({ status: 'pending' });
      expect((await press(id, 'reject', { reason: 'nonsense' })).status).toBe(400);
      expect((await press(id, 'reject', {})).status).toBe(400);
    });

    it('it cannot be delivered: the platform lets it run out, we say so', async () => {
      const id = await ysOrder();
      await press(id, 'reject', { reason: 'closed' });
      await pool.query('UPDATE platform_outbox SET attempts = 29 WHERE platform_order_id = $1', [id]);
      platforms.fail = [{ at: '/v2/order/status', how: 503 }];
      await worker.workFor(T);
      expect(await order(id)).toMatchObject({ status: 'expired', reason_code: 'REJECT_FAILED' });
      expect(alarm).toHaveBeenCalledTimes(1);
    });
  });

  describe('handled on the tablet (Amd1 item 4)', () => {
    it('seen for the first time when it was being prepared already: no decision, no bill', async () => {
      const { id } = await tgoOrder({ packageStatus: 'Picking' });
      expect(await order(id)).toMatchObject({ status: 'expired', reason_code: 'HANDLED_ELSEWHERE', cancel_requested_at: null });
      expect(codeOf(await press(id, 'accept', { prepMinutes: 20 }))).toEqual([409, 'PLATFORM_ORDER_NOT_PENDING']);
    });

    it('accepted there while it waited here: by the news, or when we ask', async () => {
      const told = await tgoOrder();
      told.pkg.packageStatus = 'Picking';
      await tgoEvent(String(told.pkg['id']));
      expect(await order(told.id)).toMatchObject({ status: 'expired', reason_code: 'HANDLED_ELSEWHERE' });

      const asked = await tgoOrder();
      asked.pkg.packageStatus = 'Picking';
      await press(asked.id, 'accept', { prepMinutes: 20 });
      await worker.workFor(T);
      expect(await order(asked.id)).toMatchObject({ status: 'expired', reason_code: 'HANDLED_ELSEWHERE' });
      expect(platforms.news).toHaveLength(0);
    });

    it('the news about our own acceptance changes nothing', async () => {
      const { id, pkg } = await tgoOrder();
      await press(id, 'accept', { prepMinutes: 20 });
      platforms.fail = [{ at: '/picked', how: 'answer-lost' }];
      await worker.workFor(T);
      await tgoEvent(String(pkg['id']));
      expect(await order(id)).toMatchObject({ status: 'accepting' });
      await later();
      expect(await order(id)).toMatchObject({ status: 'accepted' });
    });
  });

  describe('automatic (K14, K12.5)', () => {
    const printers = async (kinds: Array<[string, string]>): Promise<void> => {
      await pool.query('DELETE FROM agents WHERE tenant_id = $1', [T]);
      for (const [kind, seen] of kinds) {
        await pool.query(
          `INSERT INTO agents (id, tenant_id, device_fingerprint, api_key_hash, declared_kinds, last_seen_at) VALUES ($1, $2, $3, 'x', $4, now() - $5::interval)`,
          [randomUUID(), T, randomBytes(32).toString('hex'), [kind], seen],
        );
      }
    };
    const both: Array<[string, string]> = [['kitchen', '5 seconds'], ['bill', '5 seconds']];
    const auto = (on: boolean): Promise<unknown> => pool.query('UPDATE platform_connections SET auto_accept = $2, auto_accept_prep_minutes = 45 WHERE tenant_id = $1', [T, on]);
    beforeEach(async () => {
      await auto(true);
      await printers(both);
    });
    afterAll(() => auto(false));

    it('accepted without anybody, by the same way as by hand', async () => {
      const id = await ysOrder();
      await worker.workFor(T);
      expect(await order(id)).toMatchObject({ status: 'accepted', decided_source: 'auto', decided_by_user_id: null, prep_minutes: 45 });
      expect(await slips(id)).toBe(2);
      expect(await audits(id)).toEqual([['accepted', null]]);
    });

    it('one platform hangs: a new order of the other one is still accepted in time', async () => {
      await auto(false);
      const stuck = await ysOrder();
      await press(stuck, 'accept', { prepMinutes: 20 });
      await auto(true);
      let fresh = '';
      // While the first message is on its way, the next order comes in.
      platforms.before = async (url) => {
        if (!url.includes('/v2/order/status') || fresh !== '') return;
        fresh = 'being written';
        fresh = (await tgoOrder()).id;
      };
      platforms.fail = [{ at: '/v2/order/status', how: 503 }];
      await worker.workFor(T);
      expect(await order(fresh)).toMatchObject({ status: 'accepted', decided_source: 'auto' });
    });

    it('switched off (it starts that way): waits for a person', async () => {
      await auto(false);
      const id = await ysOrder();
      await worker.workFor(T);
      expect(await order(id)).toMatchObject({ status: 'pending' });
    });

    it.each([
      ['the kitchen printer is off', async () => printers([['kitchen', '2 minutes'], ['bill', '5 seconds']]), {}],
      ['the receipt printer is off', async () => printers([['kitchen', '5 seconds']]), {}],
      ['amounts that do not fit', async () => undefined, { price: { grandTotal: '123.00', collectFromCustomer: '0.00' } }],
      ['payment unclear', async () => undefined, { payment: { status: 'pending', type: 'new' }, price: { grandTotal: '100.00', collectFromCustomer: '100.00' } }],
      ['a test order', async () => undefined, { test: true }],
      ['less than a minute left', async () => undefined, { expiryDate: new Date(Date.now() + 50_000).toISOString() }],
    ])('%s: waits for a person', async (_n, prepare, over) => {
      await prepare();
      const id = await ysOrder(over);
      await worker.workFor(T);
      expect(await order(id)).toMatchObject({ status: 'pending' });
      expect(platforms.sent).toHaveLength(0);
    });

    it('the printer comes back within two minutes: accepted after all; later it stays with the person', async () => {
      await printers([]);
      const [young, old] = [await ysOrder(), await ysOrder()];
      await worker.workFor(T);
      await pool.query(`UPDATE platform_orders SET created_at = now() - interval '3 minutes' WHERE id = $1`, [old]);
      await printers(both);
      await worker.workFor(T);
      expect([(await order(young))['status'], (await order(old))['status']]).toEqual(['accepted', 'pending']);
    });

    it('a locked business says "closed" by itself, automatic acceptance or not', async () => {
      locked = true;
      const id = await ysOrder();
      await worker.workFor(T);
      expect(await order(id)).toMatchObject({ status: 'rejected', reason_code: 'closed', decided_source: 'system' });
      expect(await ysState(id)).toMatchObject({ status: 'cancelled', reason: 'CLOSED' });
      expect(await audits(id)).toEqual([['rejected', null]]);
    });
  });

  describe('the platform cancels (K5, K6.1)', () => {
    it('Yemeksepeti: believed only after asking; the kitchen gets its cancel slip', async () => {
      const id = await accepted('ys');
      (await ysState(id))['status'] = 'cancelled';
      await ysSaysCancelled(id);
      expect(await bill(id)).toMatchObject({ status: 'open' });
      const printed = await slips(id);
      await worker.workFor(T);
      expect(await order(id)).toMatchObject({ status: 'cancelled', reason_code: 'YS_CANCELLED' });
      expect(await bill(id)).toMatchObject({ status: 'cancelled', total_cents: 0 });
      expect(await slips(id)).toBe(printed + 1);
      expect(await audits(id)).toEqual([['accepted', USERS.cashier], ['cancelled_by_platform', null]]);
      expect(await many(`SELECT 1 FROM audit_logs WHERE event_type = 'order.cancelled' AND entity_id = $1`, [(await bill(id))!['id']])).toHaveLength(1);
    });

    it('a forged cancellation: the food goes on, and the order is free again', async () => {
      const id = await accepted('ys');
      await ysSaysCancelled(id);
      await worker.workFor(T);
      await later();
      expect(await order(id)).toMatchObject({ status: 'accepted', cancel_requested_at: expect.any(Date) as Date });
      expect(alarm).not.toHaveBeenCalled();
      await later();
      expect(await order(id)).toMatchObject({ status: 'accepted', cancel_requested_at: null });
      expect(await outbox(id)).toContain('verify_cancel:failed:NOT_CANCELLED');
      expect(alarm).toHaveBeenCalledTimes(1);
      expect(await bill(id)).toMatchObject({ status: 'open' });
      // The next one is asked about again.
      (await ysState(id))['status'] = 'cancelled';
      await ysSaysCancelled(id);
      await worker.workFor(T);
      expect(await order(id)).toMatchObject({ status: 'cancelled' });
    });

    it('proved by another message first: a late report cannot take it back', async () => {
      const id = await accepted('ys');
      await stage(id, 'out_for_delivery');
      await ysSaysCancelled(id);
      // "Picked up" hears "cancelled" while the report still says "accepted".
      platforms.fail = [{ at: '/v2/order/status', how: { status: 409, body: { code: 'INVALID_REQUEST', currentState: 'CANCELLED' } } }];
      await worker.workFor(T);
      for (let i = 0; i < 4; i += 1) await later();
      expect(await order(id)).toMatchObject({ status: 'accepted', cancel_requested_at: expect.any(Date) as Date });
      expect(codeOf(await stage(id, 'delivered'))).toEqual([409, 'PLATFORM_ORDER_CANCELLED']);
      expect((await audits(id)).map(([event]) => event)).toEqual(['accepted', 'cancelled_by_platform']);
      expect((await press(id, 'close-on-road', {}, 'admin')).status).toBe(202);
    });

    it('said while it waits here: cannot be accepted until it is clear', async () => {
      const id = await ysOrder();
      await ysSaysCancelled(id);
      expect(codeOf(await press(id, 'accept', { prepMinutes: 20 }))).toEqual([409, 'PLATFORM_ORDER_CANCELLED']);
      for (let i = 0; i < 3; i += 1) await later();
      expect((await press(id, 'accept', { prepMinutes: 20 })).status).toBe(202);
    });

    it('said while the acceptance is on its way: checked first, then accepted', async () => {
      const id = await ysOrder();
      await press(id, 'accept', { prepMinutes: 20 });
      await ysSaysCancelled(id);
      await worker.workFor(T);
      expect(platforms.news).toHaveLength(0);
      for (let i = 0; i < 4; i += 1) await later();
      expect(await order(id)).toMatchObject({ status: 'accepted' });
      expect(await bill(id)).toMatchObject({ status: 'open' });
    });

    it('Trendyol Go, on the road: waits for a manager, who closes it without a payment', async () => {
      const id = await accepted('tgo');
      await stage(id, 'out_for_delivery');
      await worker.workFor(T);
      const externalId = String((await order(id))['external_id']);
      expect(codeOf(await press(id, 'close-on-road', {}, 'admin'))).toEqual([409, 'PLATFORM_ORDER_LOCKED']);
      Object.assign(platforms.tgo.get(externalId)!, { packageStatus: 'Cancelled', cancelInfo: { reasonCode: 602 } });
      await tgoEvent(externalId);
      await tgoEvent(externalId);
      expect(await order(id)).toMatchObject({ status: 'accepted', reason_code: 'TGO_602' });
      expect(codeOf(await stage(id, 'delivered'))).toEqual([409, 'PLATFORM_ORDER_CANCELLED']);
      expect((await press(id, 'close-on-road', {}, 'cashier')).status).toBe(403);
      expect((await press(id, 'close-on-road', {}, 'admin')).body).toEqual({ data: { id, status: 'cancelled' } });
      expect(await bill(id)).toMatchObject({ status: 'cancelled' });
      expect(await many('SELECT 1 FROM payments WHERE order_id = $1', [(await bill(id))!['id']])).toHaveLength(0);
      expect(await audits(id)).toEqual([['accepted', USERS.cashier], ['cancelled_by_platform', null], ['closed_on_road', USERS.admin]]);
      expect(codeOf(await press(id, 'close-on-road', {}, 'admin'))).toEqual([409, 'INVALID_STATE']);
    });

    it('Yemeksepeti, on the road, not proved yet: not even a manager closes it', async () => {
      const id = await accepted('ys');
      await stage(id, 'out_for_delivery');
      await ysSaysCancelled(id);
      expect(codeOf(await press(id, 'close-on-road', {}, 'admin'))).toEqual([409, 'PLATFORM_ORDER_LOCKED']);
      expect(await bill(id)).toMatchObject({ status: 'open' });
    });

    it('delivered: the money stays, the news is on record', async () => {
      const id = await accepted('tgo');
      await stage(id, 'out_for_delivery');
      await stage(id, 'delivered');
      const externalId = String((await order(id))['external_id']);
      platforms.tgo.get(externalId)!.packageStatus = 'Cancelled';
      await tgoEvent(externalId);
      expect(await bill(id)).toMatchObject({ status: 'paid', total_cents: 10000 });
      expect((await audits(id)).map(([event]) => event)).toEqual(['accepted', 'cancelled_by_platform']);
    });

    it('"on its way" and the cancellation at the same moment: no deadlock, one clear end', async () => {
      for (let i = 0; i < 5; i += 1) {
        const id = await accepted('tgo');
        const externalId = String((await order(id))['external_id']);
        platforms.tgo.get(externalId)!.packageStatus = 'Cancelled';
        const [moved] = await Promise.all([stage(id, 'out_for_delivery'), tgoEvent(externalId)]);
        const b = (await bill(id))!;
        expect([moved.status, b['status'], b['takeaway_stage']]).toEqual(
          moved.status === 200 ? [200, 'open', 'out_for_delivery'] : [409, 'cancelled', 'preparing'],
        );
      }
    });
  });

  describe('we cancel (Amd1 item 8)', () => {
    it('the platform first, then here; written down as ours', async () => {
      const id = await accepted('tgo');
      expect((await press(id, 'cancel', { reason: 'item_unavailable' }, 'waiter')).status).toBe(403);
      expect((await press(id, 'cancel', {}, 'admin')).status).toBe(400);
      expect((await press(id, 'cancel', { reason: 'item_unavailable' }, 'admin')).body).toEqual({ data: { id, status: 'accepted' } });
      expect(await bill(id)).toMatchObject({ status: 'open' });
      await worker.workFor(T);
      expect(await order(id)).toMatchObject({ status: 'cancelled', reason_code: 'item_unavailable' });
      expect(await bill(id)).toMatchObject({ status: 'cancelled' });
      expect(await audits(id)).toEqual([['accepted', USERS.cashier], ['cancelled_by_us', USERS.admin]]);
    });

    it('the news of the platform is faster than the answer: still ours', async () => {
      const id = await accepted('tgo');
      await press(id, 'cancel', { reason: 'closed' }, 'admin');
      platforms.fail = [{ at: '/unsupplied', how: 'answer-lost' }];
      await worker.workFor(T);
      await tgoEvent(String((await order(id))['external_id']));
      await later();
      expect(await audits(id)).toEqual([['accepted', USERS.cashier], ['cancelled_by_us', USERS.admin]]);
    });

    it('the platform says no: the order stays', async () => {
      const id = await accepted('ys');
      await press(id, 'cancel', { reason: 'bad_weather' });
      platforms.fail = [{ at: '/v2/order/status', how: 400 }];
      await worker.workFor(T);
      expect(await order(id)).toMatchObject({ status: 'accepted', reason_code: null, cancel_requested_at: null });
      expect(await bill(id)).toMatchObject({ status: 'open', total_cents: 10000 });
      expect(await outbox(id)).toContain('cancel:failed:HTTP_400');
      expect(alarm).toHaveBeenCalledTimes(1);
      // And it can be asked again.
      expect((await press(id, 'cancel', { reason: 'late' })).status).toBe(202);
      await worker.workFor(T);
      expect(await order(id)).toMatchObject({ status: 'cancelled', reason_code: 'late' });
    });

    it('left meanwhile: the platform agreed, so the package waits for the manager', async () => {
      const id = await accepted('tgo');
      await press(id, 'cancel', { reason: 'closed' });
      platforms.fail = [{ at: '/unsupplied', how: 'answer-lost' }];
      await worker.workFor(T);
      expect((await stage(id, 'out_for_delivery')).status).toBe(200);
      await later();
      expect(await order(id)).toMatchObject({ status: 'accepted', cancel_requested_at: expect.any(Date) as Date });
      expect((await press(id, 'close-on-road', {}, 'admin')).status).toBe(202);
      expect(await bill(id)).toMatchObject({ status: 'cancelled' });
    });

    it('not after it has left, not before it was accepted, not with a reason the platform refuses', async () => {
      const id = await accepted('ys');
      expect(codeOf(await press(id, 'cancel', { reason: 'item_unavailable' }))).toEqual([409, 'PLATFORM_REASON_NOT_ALLOWED']);
      await stage(id, 'out_for_delivery');
      expect(codeOf(await press(id, 'cancel', { reason: 'late' }))).toEqual([409, 'INVALID_STATE']);
      expect(codeOf(await press(await ysOrder(), 'cancel', { reason: 'late' }))).toEqual([409, 'INVALID_STATE']);
    });
  });

  describe('where the package is (K5)', () => {
    it('Trendyol Go: every step the platform wants, in its order', async () => {
      const id = await accepted('tgo');
      const pkg = platforms.tgo.get(String((await order(id))['external_id']))!;
      expect((await stage(id, 'out_for_delivery')).status).toBe(200);
      await worker.workFor(T);
      expect(pkg.packageStatus).toBe('Shipped');
      expect((await stage(id, 'delivered')).status).toBe(200);
      await worker.workFor(T);
      expect(pkg.packageStatus).toBe('Delivered');
      expect(platforms.news.map((s) => s.url.split('/').at(-1))).toEqual(['invoiced', 'manual-shipped', 'manual-delivered']);
    });

    it('the line is down while both buttons are pressed: the screen does not wait, the platform catches up', async () => {
      const id = await accepted('tgo');
      const pkg = platforms.tgo.get(String((await order(id))['external_id']))!;
      platforms.fail = Array.from({ length: 2 }, () => ({ at: '/packages/', how: 'lost' as const }));
      expect((await stage(id, 'out_for_delivery')).status).toBe(200);
      expect((await stage(id, 'delivered')).status).toBe(200);
      await worker.workFor(T);
      expect(pkg.packageStatus).toBe('Picking');
      for (let i = 0; i < 3; i += 1) await later();
      expect(pkg.packageStatus).toBe('Delivered');
      expect((await outbox(id)).filter((o) => !o.endsWith('done'))).toEqual([]);
    });

    it('Yemeksepeti: "picked up" once, and it knows no "delivered"', async () => {
      const id = await accepted('ys');
      await stage(id, 'out_for_delivery');
      await stage(id, 'delivered');
      await worker.workFor(T);
      expect(platforms.news.map((s) => s.body)).toEqual([{ status: 'order_picked_up' }]);
      expect(await outbox(id)).toEqual(['accept:done', 'picked_up:done']);
    });

    it('no address for it: skipped, as the documentation asks', async () => {
      const id = await ysOrder({ callbackUrls: { orderAcceptedUrl: `${YS_API}/v2/order/status/x` } });
      await pool.query(`UPDATE platform_orders SET status = 'accepting' WHERE id = $1`, [id]);
      await createDeliveryDesk({ db }).open(T, id, async () => undefined);
      await stage(id, 'out_for_delivery');
      await worker.workFor(T);
      expect(platforms.sent).toHaveLength(0);
      expect(await outbox(id)).toEqual(['picked_up:done']);
    });

    it('an ordinary package tells nobody', async () => {
      const customer = randomUUID();
      const own = randomUUID();
      await pool.query(`INSERT INTO customers (id, tenant_id, full_name) VALUES ($1, $2, 'Kendi')`, [customer, T]);
      await pool.query(
        `INSERT INTO orders (id, tenant_id, order_type, status, order_no, customer_id, takeaway_stage, planned_payment_type, total_cents)
         VALUES ($1, $2, 'takeaway', 'open', 9001, $3, 'preparing', 'cash', 100)`,
        [own, T, customer],
      );
      const res = await request(app).patch(`/orders/${own}/takeaway-stage`)
        .set('authorization', `Bearer ${signAccessToken({ sub: USERS.admin, tenant_id: T, role: 'admin' }, SECRET)}`).send({ stage: 'out_for_delivery' });
      expect(res.status).toBe(200);
      await worker.workFor(T);
      expect(platforms.sent).toHaveLength(0);
      await pool.query('DELETE FROM orders WHERE id = $1', [own]);
      await pool.query('DELETE FROM customers WHERE id = $1', [customer]);
    });
  });

  it('the list of businesses with work: this one while something waits, and nothing but its id', async () => {
    const listed = async (): Promise<boolean> => (await listDeliveryWorkTenants(db)).includes(T);
    expect(await listed()).toBe(false);
    const id = await ysOrder();
    expect(await listed()).toBe(true);
    await press(id, 'reject', { reason: 'closed' });
    expect(await listed()).toBe(true);
    await worker.workFor(T);
    expect(await listed()).toBe(false);
  });

  it('door closed: the buttons do not exist either (K12.1)', async () => {
    const closed = buildApp({ pool: appPool, db, accessSecret: SECRET, agentSecret: `agent-${SECRET}`, tenantId: T, webOrigin: 'http://localhost' });
    const res = await request(closed).post(`/platform-orders/${randomUUID()}/accept`)
      .set('authorization', `Bearer ${signAccessToken({ sub: USERS.admin, tenant_id: T, role: 'admin' }, SECRET)}`).send({ prepMinutes: 20 });
    expect(res.status).toBe(404);
  });
});
