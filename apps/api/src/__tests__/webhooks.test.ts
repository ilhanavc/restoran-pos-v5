/**
 * ADR-067 PR-3 — the door for the delivery platforms, under the REAL role
 * ([[feedback_rls_test_harness_app_tenant_role]]). Trendyol Go is a stub behind `fetch`.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import express from 'express';
import jwt from 'jsonwebtoken';
import { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createKysely, type DB } from '@restoran-pos/db';
import type { Kysely } from 'kysely';
import { sealTrendyolGoCredentials } from '../delivery/trendyol-go-client';
import { logger } from '../logger';
import { errorHandler } from '../middleware/errorHandler';
import { webhooksRouter, type WebhooksRouterDeps } from '../routes/webhooks';
import { createAppTenantPool } from './helpers/appTenantPool';

const DATABASE_URL = process.env['DATABASE_URL'];
const describeDb = DATABASE_URL ? describe : describe.skip;

const YS_SECRET = 'yemeksepeti-test';
const TGO_SECRET = 't'.repeat(40);
const KEY = randomBytes(32);
const API = 'https://stageapi.tgoapis.com/integrator';
const HOST = 'middleware.example.com';

interface Shop {
  tenantId: string;
  ys: string;
  ysVendor: string;
  tgo: string;
  supplierId: number;
  storeId: number;
}

describeDb('/webhooks (ADR-067 PR-3)', () => {
  let pool: Pool;
  let appPool: Pool;
  let db: Kysely<DB>;
  let a: Shop;
  let b: Shop;
  const alarm = vi.fn();
  const platform = vi.fn<typeof fetch>();

  async function seedShop(): Promise<Shop> {
    const s: Shop = {
      tenantId: randomUUID(), ys: randomUUID(), ysVendor: `v-${randomUUID().slice(0, 8)}`, tgo: randomUUID(),
      supplierId: 100_000 + Math.floor(Math.random() * 900_000_000), storeId: 1 + Math.floor(Math.random() * 1_000_000),
    };
    const slug = `wh-${s.tenantId.slice(0, 8)}`;
    await pool.query('INSERT INTO tenants (id, name, slug) VALUES ($1, $2, $2)', [s.tenantId, slug]);
    await pool.query('INSERT INTO tenant_settings (tenant_id) VALUES ($1)', [s.tenantId]);
    await pool.query(
      `INSERT INTO platform_connections (id, tenant_id, platform, external_vendor_id, status, verified_at) VALUES ($1, $2, 'yemeksepeti', $3, 'active', now())`,
      [s.ys, s.tenantId, s.ysVendor],
    );
    const sealed = sealTrendyolGoCredentials(KEY, { tenantId: s.tenantId, connectionId: s.tgo }, { apiKey: `key-${slug}`, apiSecret: 'pw' });
    await pool.query(
      `INSERT INTO platform_connections (id, tenant_id, platform, external_supplier_id, external_vendor_id, status, verified_at, credentials_sealed, credentials_key_version)
       VALUES ($1, $2, 'trendyol_go', $3, $4, 'active', now(), $5, 1)`,
      [s.tgo, s.tenantId, String(s.supplierId), String(s.storeId), sealed],
    );
    return s;
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: DATABASE_URL, max: 2 });
    appPool = createAppTenantPool(DATABASE_URL ?? '');
    db = createKysely(appPool);
    a = await seedShop();
    b = await seedShop();
  });
  beforeEach(() => {
    alarm.mockReset();
    platform.mockReset();
  });
  afterAll(async () => {
    const ids = [a.tenantId, b.tenantId];
    for (const table of ['audit_logs', 'platform_outbox', 'platform_orders', 'platform_connections', 'tenant_settings']) await pool.query(`DELETE FROM ${table} WHERE tenant_id = ANY($1)`, [ids]);
    await pool.query('DELETE FROM tenants WHERE id = ANY($1)', [ids]);
    await Promise.all([pool.end(), appPool.end()]);
  });

  function app(over: Partial<WebhooksRouterDeps> = {}): express.Express {
    const e = express();
    e.use(
      '/webhooks',
      webhooksRouter({
        db, alarm, fetch: platform,
        config: {
          yemeksepeti: { webhookSecrets: [YS_SECRET, 'previous'], callbackHosts: [HOST], apiUrl: `https://${HOST}`, username: 'pos', password: 'pw', chainCode: 'c' },
          trendyolGo: { webhookSecrets: [TGO_SECRET], apiUrl: API, executorEmail: 'destek@example.com', credentialsKey: KEY },
        },
        ...over,
      }),
    );
    e.use(errorHandler);
    return e;
  }

  const token = (secret = YS_SECRET, claims: object = { service: 'middleware' }, options: jwt.SignOptions = { algorithm: 'HS512' }): string =>
    `Bearer ${jwt.sign(claims, secret, options)}`;
  const ysOrder = (s: Shop, over: object = {}): Record<string, unknown> => ({
    token: randomUUID(), code: 'n0s1-w0k1', createdAt: '2026-12-27T17:00:00.000Z', expiryDate: '2026-12-27T17:15:00.000Z',
    customer: { firstName: 'Ayşe', lastName: 'Gizli', mobilePhone: '+90 555 111 22 33', loyalty: { level: 3 } },
    comments: { customerComment: 'zile basmayın' }, discounts: [], expeditionType: 'delivery',
    delivery: { address: { street: 'Gizli Sokak', number: '5' }, riderPickupTime: null },
    payment: { status: 'pending', type: 'cash' }, test: false, platformRestaurant: { id: s.ysVendor },
    price: { grandTotal: '100.00', collectFromCustomer: '100.00' },
    products: [{ id: 'p1', name: 'Pide', paidPrice: '100.00', quantity: '1', comment: null }],
    callbackUrls: { orderAcceptedUrl: `https://${HOST}/v2/order/status/1` },
    aFieldOfNextYear: { x: 1 },
    ...over,
  });
  const postYs = (s: Shop, body: object, auth = token(), e = app()): request.Test =>
    request(e).post(`/webhooks/yemeksepeti/order/${s.ys}`).set('authorization', auth).send(body);
  const rows = async (s: Shop, externalId: unknown): Promise<Array<Record<string, unknown>>> =>
    (await pool.query('SELECT * FROM platform_orders WHERE tenant_id = $1 AND external_id = $2', [s.tenantId, externalId])).rows as Array<Record<string, unknown>>;

  describe('closed', () => {
    it.each([['no config', null], ['other platform only', { yemeksepeti: null, trendyolGo: null }]])('%s → an ordinary 404', async (_n, config) => {
      const e = app({ config });
      expect((await postYs(a, ysOrder(a), token(), e)).status).toBe(404);
      expect((await request(e).post('/webhooks/trendyol-go/created').set('x-webhook-secret', TGO_SECRET).send({ id: 'x' })).status).toBe(404);
    });
  });

  describe('the address itself', () => {
    it.each(['/WEBHOOKS/yemeksepeti/order/', '/webhooks/Yemeksepeti/order/', '/webhooks/yemeksepeti/Order/'])(
      '%s is not our address: nginx compares letters, so must we (K6.2, second gate)',
      async (path) => {
        const body = ysOrder(a);
        const res = await request(app()).post(`${path}${a.ys}`).set('authorization', token()).send(body);
        expect(res.status).toBe(404);
        expect(await rows(a, body['token'])).toHaveLength(0);
      },
    );

    it.each(['yemeksepeti/order/%FF', 'trendyol-go/%FF'])('%s: 400, no alarm, and counted by the address limit', async (path) => {
      const e = app({ limits: { ipPerMinute: 2 } });
      const statuses: number[] = [];
      for (let i = 0; i < 3; i += 1) statuses.push((await request(e).post(`/webhooks/${path}`).send({})).status);
      expect(statuses).toEqual([400, 400, 429]);
      expect(alarm.mock.calls.map((c) => (c[0] as Error).message)).toEqual([expect.stringContaining('RATE_LIMITED_IP')]);
    });
  });

  describe('Yemeksepeti', () => {
    it('an order waits in platform_orders, in the right business, and opens no bill', async () => {
      const body = ysOrder(a);
      const res = await postYs(a, body);
      expect(res.status).toBe(200);
      const [row] = await rows(a, body['token']);
      expect(res.body).toEqual({ remoteResponse: { remoteOrderId: row?.['id'] } });
      expect(row).toMatchObject({
        status: 'pending', connection_id: a.ys, sale_total_cents: 10000, collect_cents: 10000, platform_due_cents: 0, collect_type: 'cash',
        customer_name: 'Ayşe Gizli', delivery_address: 'Gizli Sokak 5', customer_note: 'zile basmayın', is_test: false, flags: [],
        callback_urls: { accepted: `https://${HOST}/v2/order/status/1` },
      });
      expect(row?.['items']).toEqual([{ kind: 'food', externalProductId: 'p1', name: 'Pide', quantity: 1, unitPriceCents: 10000, note: null, options: [] }]);
      expect((await pool.query('SELECT 1 FROM orders WHERE tenant_id = $1', [a.tenantId])).rows).toHaveLength(0);
      expect(alarm).not.toHaveBeenCalled();
    });

    it('sent twice, also at the same moment: one row, the same answer (K6.6)', async () => {
      const body = ysOrder(a);
      const e = app();
      const answers = await Promise.all([postYs(a, body, token(), e), postYs(a, body, token(), e), postYs(a, body, token(), e)]);
      expect(answers.map((r) => r.status)).toEqual([200, 200, 200]);
      expect(new Set(answers.map((r) => JSON.stringify(r.body))).size).toBe(1);
      expect(await rows(a, body['token'])).toHaveLength(1);
    });

    it.each([
      ['no header', ''],
      ['another secret', token('other')],
      ['another algorithm, right secret', token(YS_SECRET, { service: 'middleware' }, { algorithm: 'HS256' })],
      ['alg none', `Bearer ${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${Buffer.from('{"service":"middleware"}').toString('base64url')}.`],
      ['no service claim', token(YS_SECRET, {})],
      ['another service', token(YS_SECRET, { service: 'admin' })],
      ['expired', token(YS_SECRET, { service: 'middleware', exp: 1_000_000 })],
      ['the secret of the other platform', token(TGO_SECRET)],
    ])('%s → 401 and nothing is written', async (_n, auth) => {
      const body = ysOrder(a);
      const res = await postYs(a, body, auth);
      expect(res.status).toBe(401);
      expect(await rows(a, body['token'])).toHaveLength(0);
    });

    it('the previous secret still works during a rotation', async () => {
      expect((await postYs(a, ysOrder(a), token('previous'))).status).toBe(200);
    });

    it('unknown, switched off and unproved connections and a closed business: the same 401 as a wrong secret', async () => {
      const wrong = await postYs(a, ysOrder(a), token('other'));
      const attempt = async (): Promise<unknown> => {
        const res = await postYs(b, ysOrder(b));
        return [res.status, res.body];
      };
      for (const id of [randomUUID(), 'not-a-uuid', b.tgo]) {
        const res = await request(app()).post(`/webhooks/yemeksepeti/order/${id}`).set('authorization', token()).send(ysOrder(b));
        expect([res.status, res.body]).toEqual([401, wrong.body]);
      }
      await pool.query(`UPDATE platform_connections SET status = 'off' WHERE id = $1`, [b.ys]);
      expect(await attempt()).toEqual([401, wrong.body]);
      await pool.query(`UPDATE platform_connections SET verified_at = NULL WHERE id = $1`, [b.ys]);
      expect(await attempt()).toEqual([401, wrong.body]);
      await pool.query(`UPDATE platform_connections SET verified_at = now(), status = 'active' WHERE id = $1`, [b.ys]);
      await pool.query('UPDATE tenants SET deleted_at = now() WHERE id = $1', [b.tenantId]);
      expect(await attempt()).toEqual([401, wrong.body]);
      await pool.query('UPDATE tenants SET deleted_at = NULL WHERE id = $1', [b.tenantId]);
      expect(((await attempt()) as unknown[])[0]).toBe(200);
    });

    it("the order of another shop is refused: B's vendor id at A's address", async () => {
      const body = ysOrder(b);
      const res = await postYs(a, body);
      expect(res.status).toBe(400);
      expect([...(await rows(a, body['token'])), ...(await rows(b, body['token']))]).toHaveLength(0);
      expect(alarm).toHaveBeenCalledTimes(1);
    });

    it('unreadable: 400, one alarm however often it is repeated, no value anywhere (K6.7)', async () => {
      const log = vi.spyOn(logger, 'error');
      const e = app();
      const body = ysOrder(a, { price: { grandTotal: 'GİZLİ-TUTAR' } });
      for (let i = 0; i < 3; i += 1) expect((await postYs(a, body, token(), e)).status).toBe(400);
      expect(alarm).toHaveBeenCalledTimes(1);
      const said = JSON.stringify([log.mock.calls, (alarm.mock.calls[0]?.[0] as Error).message]);
      expect(said).toContain('price.grandTotal');
      expect(said).not.toMatch(/GİZLİ|Gizli|Ayşe|555/);
      log.mockRestore();
    });

    it('a deep body, no JSON and too large a body: 400, never a crash', async () => {
      let deep: object = { name: 'x' };
      for (let i = 0; i < 5_000; i += 1) deep = { name: 'x', children: [deep] };
      const products = [{ name: 'A', paidPrice: '1', quantity: '1', selectedToppings: [deep] }];
      expect((await postYs(a, ysOrder(a, { products }))).status).toBe(400);
      const raw = (text: string): request.Test =>
        request(app()).post(`/webhooks/yemeksepeti/order/${a.ys}`).set('authorization', token()).set('content-type', 'application/json').send(text);
      expect((await raw('{"token":')).status).toBe(400);
      expect((await raw(`{"token":"${'x'.repeat(300_000)}"}`)).status).toBe(400);
    });

    it('without a secret the body is not even read', async () => {
      const res = await request(app()).post(`/webhooks/yemeksepeti/order/${a.ys}`).set('content-type', 'application/json').send('{"token":');
      expect(res.status).toBe(401);
    });

    it.each([
      'http://middleware.example.com/a', 'https://middleware.example.com.evil.example/a', 'https://evil.example/a',
      'https://user:pw@middleware.example.com/a', 'https://middleware.example.com:8443/a', 'https://127.0.0.1/a', 'nonsense',
    ])('our key is never promised to %s: the order comes, the address does not (K6.4)', async (url) => {
      const body = ysOrder(a, { callbackUrls: { orderAcceptedUrl: url, orderRejectedUrl: `https://${HOST}/r` } });
      expect((await postYs(a, body)).status).toBe(200);
      expect((await rows(a, body['token']))[0]?.['callback_urls']).toEqual({ rejected: `https://${HOST}/r` });
      expect(alarm).toHaveBeenCalledTimes(1);
    });

    it.each([['marked by the platform', { test: true }, 'active'], ['connection still being tried', {}, 'test']])('a test order, %s (K12.3)', async (_n, over, status) => {
      await pool.query('UPDATE platform_connections SET status = $2 WHERE id = $1', [a.ys, status]);
      const body = ysOrder(a, over);
      expect((await postYs(a, body)).status).toBe(200);
      expect((await rows(a, body['token']))[0]?.['is_test']).toBe(true);
      await pool.query(`UPDATE platform_connections SET status = 'active' WHERE id = $1`, [a.ys]);
    });

    it('a cancellation is remembered, not obeyed: anyone with the shared token could send it (K6.1)', async () => {
      const body = ysOrder(a);
      const id = ((await postYs(a, body)).body as { remoteResponse: { remoteOrderId: string } }).remoteResponse.remoteOrderId;
      const put = (s: Shop, orderId: string, status: string): request.Test =>
        request(app()).put(`/webhooks/yemeksepeti/remoteId/${s.ys}/remoteOrder/${orderId}/posOrderStatus`).set('authorization', token()).send({ status, message: 'x' });
      expect((await put(a, id, 'COURIER_ARRIVED_AT_VENDOR')).status).toBe(200);
      expect((await rows(a, body['token']))[0]?.['cancel_requested_at']).toBeNull();
      // Through another restaurant's connection the order does not exist.
      expect((await put(b, id, 'ORDER_CANCELLED')).status).toBe(404);
      expect((await put(a, randomUUID(), 'ORDER_CANCELLED')).status).toBe(404);
      expect((await rows(a, body['token']))[0]?.['cancel_requested_at']).toBeNull();

      expect((await put(a, id, 'ORDER_CANCELLED')).status).toBe(200);
      const [row] = await rows(a, body['token']);
      expect(row?.['status']).toBe('pending');
      expect(row?.['cancel_requested_at']).toBeInstanceOf(Date);
    });

    it('one restaurant cannot use up the room of another (K6.8)', async () => {
      const e = app({ limits: { connectionPerMinute: 2 } });
      const statuses: number[] = [];
      for (let i = 0; i < 3; i += 1) statuses.push((await postYs(a, ysOrder(a), token(), e)).status);
      expect(statuses).toEqual([200, 200, 429]);
      expect((await postYs(b, ysOrder(b), token(), e)).status).toBe(200);
      expect(alarm).toHaveBeenCalledTimes(1);
      expect((alarm.mock.calls[0]?.[0] as Error).message).toContain('RATE_LIMITED_CONNECTION');
      // The silence is per restaurant: B has its own alarm.
      for (let i = 0; i < 2; i += 1) await postYs(b, ysOrder(b), token(), e);
      expect(alarm).toHaveBeenCalledTimes(2);
    });

    it('a database that is down gives one alarm, not one per order', async () => {
      const broken = createKysely(new Pool({ connectionString: 'postgresql://nobody:x@127.0.0.1:1/none' }));
      const e = app({ db: broken });
      for (let i = 0; i < 3; i += 1) expect((await postYs(a, ysOrder(a), token(), e)).status).toBe(500);
      expect(alarm).toHaveBeenCalledTimes(1);
      await broken.destroy();
    });

    it('guessing the secret is limited before anything else runs', async () => {
      const e = app({ limits: { ipPerMinute: 2 } });
      const statuses: number[] = [];
      for (let i = 0; i < 3; i += 1) statuses.push((await postYs(a, ysOrder(a), token('guess'), e)).status);
      expect(statuses).toEqual([401, 401, 429]);
    });
  });

  describe('Trendyol Go', () => {
    const packageId = (): string => randomBytes(32).toString('hex');
    const pkg = (s: Shop, id: string, over: object = {}): Record<string, unknown> => ({
      id, supplierId: s.supplierId, storeId: s.storeId, orderCode: '047', orderNumber: '946511491', packageStatus: 'Created', deliveryType: 'STORE',
      storePickupSelected: false, packageCreationDate: 1734951413945, totalPrice: 173.93, customer: { firstName: 'Oms', lastName: 'M.' },
      payment: { paymentType: 'PAY_WITH_CARD', mealCard: null, onDelivery: null }, address: { firstName: 'Oms', address1: 'Cadde 1', phone: '0850' },
      lines: [{ name: 'Pide', productId: 1, unitSellingPrice: 173.93, items: [{ packageItemId: '1', isCancelled: false, coupon: null, promotions: [] }] }],
      testPackage: false, ...over,
    });
    const answer = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status });
    const send = (event: string, body: object, secret = TGO_SECRET, e = app()): request.Test =>
      request(e).post(`/webhooks/trendyol-go/${event}`).set('x-webhook-secret', secret).send(body);
    const created = (s: Shop, id: string): object => ({ id, supplierId: s.supplierId, storeId: s.storeId, totalPrice: 1 });

    it("the order is read back with the restaurant's own key; the content of the webhook is ignored (K6.1)", async () => {
      const id = packageId();
      platform.mockImplementation(async () => answer(pkg(a, id)));
      expect((await send('created', { ...created(a, id), totalPrice: 1, customer: { firstName: 'Sahte' } })).status).toBe(200);
      expect((await rows(a, id))[0]).toMatchObject({ status: 'pending', sale_total_cents: 17393, customer_name: 'Oms M.', connection_id: a.tgo });

      const [url, init] = platform.mock.calls[0]!;
      expect(url).toBe(`${API}/order/meal/suppliers/${String(a.supplierId)}/packages/${id}`);
      const headers = init?.headers as Record<string, string>;
      expect(Buffer.from(headers['authorization']!.slice(6), 'base64').toString()).toBe(`key-wh-${a.tenantId.slice(0, 8)}:pw`);
      expect(headers).toMatchObject({ 'user-agent': `${String(a.supplierId)} - RestoranPOS`, 'x-executor-user': 'destek@example.com' });
      expect(init?.redirect).toBe('error');
    });

    it('a forged order shows nothing: the platform does not know it', async () => {
      const id = packageId();
      platform.mockImplementation(async () => answer({ message: 'yok' }, 404));
      expect((await send('created', created(a, id))).status).toBe(500);
      expect(await rows(a, id)).toHaveLength(0);
      expect((alarm.mock.calls[0]?.[0] as Error).message).toContain('HTTP_404');
    });

    it("a package of B cannot be pushed into A, whatever the platform's answer holds", async () => {
      const id = packageId();
      platform.mockImplementation(async () => answer(pkg(b, id)));
      expect((await send('created', created(a, id))).status).toBe(500);
      expect([...(await rows(a, id)), ...(await rows(b, id))]).toHaveLength(0);
    });

    it('another branch of the same chain is another restaurant', async () => {
      const id = packageId();
      platform.mockImplementation(async () => answer(pkg(a, id, { storeId: a.storeId + 1 })));
      expect((await send('created', created(a, id))).status).toBe(500);
      expect(await rows(a, id)).toHaveLength(0);
      expect((alarm.mock.calls[0]?.[0] as Error).message).toContain('OTHER_SHOP');
    });

    it('later news carry the number only; a cancelled order that nobody decided on is closed', async () => {
      const id = packageId();
      platform.mockImplementation(async () => answer(pkg(a, id)));
      await send('created', created(a, id));
      // The webhook claims it, the platform does not: nothing happens.
      expect((await send('cancelled', { id })).status).toBe(200);
      expect((await rows(a, id))[0]).toMatchObject({ status: 'pending', cancel_requested_at: null });

      platform.mockImplementation(async () => answer(pkg(a, id, { packageStatus: 'Cancelled', cancelInfo: { reasonCode: 604, reason: 'Müşteri iptal talep etti' } })));
      expect((await send('cancelled', { id })).status).toBe(200);
      expect(await rows(a, id)).toHaveLength(1);
      expect((await rows(a, id))[0]).toMatchObject({ status: 'cancelled', reason_code: 'TGO_604', decided_source: 'system' });
    });

    it('cancelled before we ever saw it: never shown as a new order (K1)', async () => {
      const id = packageId();
      platform.mockImplementation(async () => answer({ content: [pkg(a, id, { packageStatus: 'UnSupplied', cancelInfo: { reasonCode: 621 } })] }));
      expect((await send('created', created(a, id))).status).toBe(200);
      expect((await rows(a, id))[0]).toMatchObject({ status: 'cancelled', reason_code: 'TGO_621' });
    });

    it.each(['pending', 'accepted'])('a cancelled package with nothing left in it still cancels (%s)', async (status) => {
      const id = packageId();
      platform.mockImplementation(async () => answer(pkg(a, id)));
      await send('created', created(a, id));
      await pool.query('UPDATE platform_orders SET status = $2 WHERE external_id = $1', [id, status]);
      const lines = [{ name: 'Pide', productId: 1, unitSellingPrice: 173.93, items: [{ packageItemId: '1', isCancelled: true }] }];
      platform.mockImplementation(async () => answer(pkg(a, id, { packageStatus: 'Cancelled', lines })));
      expect((await send('cancelled', { id })).status).toBe(200);
      const [row] = await rows(a, id);
      expect(row?.['cancel_requested_at']).toBeInstanceOf(Date);
      expect(row?.['status']).toBe('cancelled');
    });

    it.each([-1, 1.5, null])('a strange cancel reason (%s) does not keep the order alive', async (reasonCode) => {
      const id = packageId();
      platform.mockImplementation(async () => answer(pkg(a, id)));
      await send('created', created(a, id));
      platform.mockImplementation(async () => answer(pkg(a, id, { packageStatus: 'Cancelled', cancelInfo: { reasonCode } })));
      expect((await send('cancelled', { id })).status).toBe(200);
      expect((await rows(a, id))[0]).toMatchObject({ status: 'cancelled', reason_code: 'TGO_0' });
    });

    it('a cancellation that overtakes its order is asked for again, and then closes it', async () => {
      const id = packageId();
      const cancelledAnswer = async (): Promise<Response> => answer(pkg(a, id, { packageStatus: 'Cancelled', lines: [] }));
      platform.mockImplementation(cancelledAnswer);
      expect((await send('cancelled', created(a, id))).status).toBe(500);
      expect(await rows(a, id)).toHaveLength(0);
      // The older request had read the package before the cancellation and writes it only now.
      platform.mockImplementation(async () => answer(pkg(a, id)));
      expect((await send('created', created(a, id))).status).toBe(200);
      expect((await rows(a, id))[0]).toMatchObject({ status: 'pending' });
      // The repeat, a minute later.
      platform.mockImplementation(cancelledAnswer);
      expect((await send('cancelled', { id })).status).toBe(200);
      expect((await rows(a, id))[0]).toMatchObject({ status: 'cancelled' });
      expect(alarm).toHaveBeenCalledTimes(1);
    });

    it('a body that is no JSON: 500, the platform must send it again (K6.7)', async () => {
      const res = await request(app()).post('/webhooks/trendyol-go/created').set('x-webhook-secret', TGO_SECRET).set('content-type', 'application/json').send('{"id":');
      expect(res.status).toBe(500);
    });

    it('invented package numbers do not flood the alarms', async () => {
      platform.mockImplementation(async () => answer({}, 404));
      const e = app();
      for (let i = 0; i < 20; i += 1) await send('created', created(a, packageId()), TGO_SECRET, e);
      expect(alarm.mock.calls.length).toBeLessThanOrEqual(5);
    });

    it('an accepted order is cancelled with its bill (K5; the bill itself: platform-decisions.test.ts)', async () => {
      const id = packageId();
      platform.mockImplementation(async () => answer(pkg(a, id)));
      await send('created', created(a, id));
      await pool.query(`UPDATE platform_orders SET status = 'accepted' WHERE external_id = $1`, [id]);
      platform.mockImplementation(async () => answer(pkg(a, id, { packageStatus: 'Cancelled' })));
      expect((await send('cancelled', { id })).status).toBe(200);
      const [row] = await rows(a, id);
      expect(row?.['status']).toBe('cancelled');
      expect(row?.['cancel_requested_at']).toBeInstanceOf(Date);
    });

    it('news about an unknown package: 200, the platform is not asked', async () => {
      expect((await send('delivered', { id: packageId() })).status).toBe(200);
      expect(platform).not.toHaveBeenCalled();
    });

    it.each([['no secret', ''], ['wrong secret', 'x'.repeat(40)], ['the secret of Yemeksepeti', YS_SECRET]])('%s → 401', async (_n, secret) => {
      expect((await send('created', created(a, packageId()), secret)).status).toBe(401);
      expect(platform).not.toHaveBeenCalled();
    });

    it('a number that would leave the path is refused', async () => {
      expect((await send('created', { ...created(a, 'x'), id: '../../suppliers/1' })).status).toBe(500);
      expect(platform).not.toHaveBeenCalled();
    });

    it.each([
      ['no answer', async () => { throw new DOMException('t', 'TimeoutError'); }, 'TIMEOUT'],
      ['no JSON', async () => new Response('<html>', { status: 200 }), 'ANSWER_NOT_JSON'],
      ['endless answer', async () => new Response('x'.repeat(300_000), { status: 200 }), 'ANSWER_TOO_LARGE'],
      ['key refused', async () => answer({}, 401), 'HTTP_401'],
    ])('%s: 500, so the platform tries again; the alarm names the reason', async (_n, run, code) => {
      platform.mockImplementation(run as typeof fetch);
      expect((await send('created', created(a, packageId()))).status).toBe(500);
      expect((alarm.mock.calls[0]?.[0] as Error).message).toContain(code);
    });

    it('a sealed key opens in its own row only (K11)', async () => {
      await pool.query(`UPDATE platform_connections SET credentials_sealed = (SELECT credentials_sealed FROM platform_connections WHERE id = $2) WHERE id = $1`, [b.tgo, a.tgo]);
      expect((await send('created', created(b, packageId()))).status).toBe(500);
      expect(platform).not.toHaveBeenCalled();
      expect((alarm.mock.calls[0]?.[0] as Error).message).toContain('CREDENTIALS_UNREADABLE');
    });
  });
});
