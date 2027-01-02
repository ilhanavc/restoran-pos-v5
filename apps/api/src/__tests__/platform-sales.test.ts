/**
 * ADR-067 Amd11 — a product that ran out, and a break of the whole shop. The REAL worker, role and
 * endpoints; the platform as a fake server with a memory.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import type { Express } from 'express';
import type { Kysely } from 'kysely';
import { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createKysely, type DB } from '@restoran-pos/db';
import { buildApp } from '../app';
import { signAccessToken } from '../auth/jwt';
import type { DeliveryConfig } from '../delivery/config';
import { createDeliveryDesk } from '../delivery/desk';
import { sealTrendyolGoCredentials } from '../delivery/trendyol-go-client';
import { createDeliveryWorker, type DeliveryWorker } from '../delivery/worker';
import { createAppTenantPool } from './helpers/appTenantPool';
import { FakeDeliveryPlatforms, TGO_API } from './helpers/fakeDeliveryPlatforms';

const DATABASE_URL = process.env['DATABASE_URL'];
const describeDb = DATABASE_URL ? describe : describe.skip;
const SECRET = 'test-secret-min-32-chars-please-be-long-enough';
const KEY = randomBytes(32);
const MINUTE = 60_000;
const ALWAYS = ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY'].map((dayOfWeek) => ({
  dayOfWeek, openingTime: '00:00:00', closingTime: '23:59:00',
}));
type Role = 'admin' | 'cashier' | 'waiter' | 'kitchen';
type Row = Record<string, unknown>;

describeDb('on sale or not on the platform (ADR-067 Amd11)', () => {
  let pool: Pool;
  let appPool: Pool;
  let db: Kysely<DB>;
  let app: Express;
  let worker: DeliveryWorker;
  let config: DeliveryConfig;
  let late = 0;
  let isLocked = false;
  const platforms = new FakeDeliveryPlatforms();
  const alarm = vi.fn();
  const [T, OTHER, USER, TGO, FOREIGN] = Array.from({ length: 5 }, () => randomUUID()) as [string, string, string, string, string];
  const SUPPLIER = String(100_000 + Math.floor(Math.random() * 900_000_000));
  const STORE = 1 + Math.floor(Math.random() * 1_000_000);
  const store = { id: STORE, name: 'Dükkân', workingStatus: 'OPEN', workingHours: ALWAYS as unknown };
  const LAHMACUN = '11';
  const PIDE = '12';

  const many = async (sql: string, values: unknown[] = []): Promise<Row[]> => (await pool.query(sql, values)).rows as Row[];
  const as = (role: Role, tenant = T): string => `Bearer ${signAccessToken({ sub: USER, tenant_id: tenant, role }, SECRET)}`;
  const get = (path: string, role: Role = 'cashier', tenant = T): request.Test => request(app).get(`/platform-connections${path}`).set('authorization', as(role, tenant));
  const put = (path: string, body: object, role: Role = 'cashier', tenant = T): request.Test =>
    request(app).put(`/platform-connections${path}`).set('authorization', as(role, tenant)).send(body);
  const sell = (externalProductId: string, sale: string, role: Role = 'cashier'): request.Test => put(`/${TGO}/sale`, { externalProductId, sale }, role);
  const pause = (length: string, role: Role = 'cashier'): request.Test => put(`/${TGO}/pause`, { pause: length }, role);
  const product = (id: string) => platforms.menus.get(String(STORE))!.products.find((p) => String(p.id) === id)!;
  const rows = (): Promise<Row[]> => many('SELECT external_product_id AS id, reopen_at FROM platform_closed_products WHERE connection_id = $1 ORDER BY 1', [TGO]);
  const dueNow = (ago = '1 second'): Promise<Row[]> => many(`UPDATE platform_closed_products SET reopen_at = now() - $2::interval WHERE connection_id = $1 AND reopen_at IS NOT NULL`, [TGO, ago]);
  const audits = async (): Promise<unknown[]> =>
    (await many(`SELECT event_type, actor_user_id, payload FROM audit_logs WHERE entity_id = $1 ORDER BY created_at`, [TGO])).map((r) => {
      const { connection_id: _c, platform: _p, ...payload } = r['payload'] as Row;
      return [String(r['event_type']).split('.')[1], r['actor_user_id'] === null ? 'program' : 'person', payload];
    });
  const mark = async (): Promise<unknown> => (await many('SELECT shop_closing FROM platform_connections WHERE id = $1', [TGO]))[0]!['shop_closing'];
  const printers = (state: 'online' | 'gone'): Promise<Row[]> =>
    many(`UPDATE agents SET last_seen_at = now() ${state === 'online' ? "+ interval '1 hour'" : "- interval '61 seconds'"} WHERE tenant_id = $1`, [T]);
  const pass = async (ms: number): Promise<void> => {
    for (const end = late + ms; late < end; ) {
      late += 20_000;
      await worker.guardShops();
    }
  };
  const asked = (): unknown[] => platforms.news.map((s) => s.body);

  beforeAll(async () => {
    pool = new Pool({ connectionString: DATABASE_URL, max: 2 });
    appPool = createAppTenantPool(DATABASE_URL ?? '');
    db = createKysely(appPool);
    config = { yemeksepeti: null, trendyolGo: { webhookSecrets: ['t'.repeat(40)], apiUrl: TGO_API, executorEmail: 'destek@example.com', credentialsKey: KEY } };
    app = buildApp({
      pool: appPool, db, accessSecret: SECRET, agentSecret: `agent-${SECRET}`, tenantId: T, webOrigin: 'http://localhost',
      delivery: { config, desk: createDeliveryDesk({ db }), fetch: platforms.fetch, alarm, guardShop: (id) => worker.guardShop(id) },
    });
    for (const tenant of [T, OTHER]) {
      const slug = `ps-${tenant.slice(0, 8)}`;
      await many('INSERT INTO tenants (id, name, slug) VALUES ($1, $2, $2)', [tenant, slug]);
      await many('INSERT INTO tenant_settings (tenant_id) VALUES ($1)', [tenant]);
      await many(`INSERT INTO tenant_subscriptions (tenant_id, status, paid_until) VALUES ($1, 'active', now() + interval '30 days')`, [tenant]);
    }
    await many(`INSERT INTO users (id, tenant_id, email, username, password_hash, role) VALUES ($1, $2, $3, $4, 'x', 'admin')`, [USER, T, `${USER}@example.com`, USER.slice(0, 12)]);
    for (const kind of ['kitchen', 'bill']) {
      await many(`INSERT INTO agents (id, tenant_id, device_fingerprint, api_key_hash, declared_kinds, last_seen_at) VALUES ($1, $2, $3, 'x', $4, now())`, [
        randomUUID(), T, randomBytes(32).toString('hex'), [kind],
      ]);
    }
    for (const [id, tenant, shop] of [[TGO, T, STORE], [FOREIGN, OTHER, STORE + 1]] as const) {
      await many(
        `INSERT INTO platform_connections (id, tenant_id, platform, external_supplier_id, external_vendor_id, status, verified_at, credentials_sealed, credentials_key_version)
         VALUES ($1, $2, 'trendyol_go', $3, $4, 'active', now(), $5, 1)`,
        [id, tenant, SUPPLIER, String(shop), sealTrendyolGoCredentials(KEY, { tenantId: tenant, connectionId: id }, { apiKey: `key-${SUPPLIER}`, apiSecret: 's' })],
      );
    }
    platforms.stores.set(SUPPLIER, [store]);
  });
  beforeEach(async () => {
    await many(
      `UPDATE platform_connections SET status = 'active', close_when_offline = false, shop_closing = NULL, shop_closing_since = NULL, shop_paused_until = NULL WHERE tenant_id = $1`,
      [T],
    );
    for (const table of ['platform_closed_products', 'audit_logs']) await many(`DELETE FROM ${table} WHERE tenant_id = $1`, [T]);
    await printers('online');
    late = 0;
    isLocked = false;
    alarm.mockReset();
    platforms.reset();
    Object.assign(store, { workingStatus: 'OPEN', workingHours: ALWAYS });
    platforms.menus.set(String(STORE), {
      products: [
        { id: 11, name: 'Lahmacun', status: 'ACTIVE' }, { id: 12, name: 'Kıymalı Pide', status: 'ACTIVE' }, { id: 13, name: 'Şalgam', status: 'PASSIVE' },
        { id: 14, name: 'Acılı', status: 'ACTIVE' }, { id: 15, name: 'Künefe', status: 'ACTIVE' },
      ],
      sections: [
        { id: 2, name: 'İçecek', position: 2, status: 'ACTIVE', products: [{ id: 13, position: 1 }] },
        { id: 1, name: 'Fırın', position: 1, status: 'ACTIVE', products: [{ id: 12, position: 2 }, { id: 11, position: 1 }] },
        { id: 3, name: 'Tatlı', position: 3, status: 'PASSIVE', products: [{ id: 15, position: 1 }] },
      ],
    });
    worker = createDeliveryWorker({ db, desk: createDeliveryDesk({ db }), config, alarm, fetch: platforms.fetch, isLocked: () => isLocked, now: () => Date.now() + late });
  });
  afterAll(async () => {
    for (const table of ['platform_closed_products', 'platform_connections', 'agents', 'audit_logs', 'users', 'tenant_subscriptions', 'tenant_settings']) {
      await many(`DELETE FROM ${table} WHERE tenant_id = ANY($1)`, [[T, OTHER]]);
    }
    await many('DELETE FROM tenants WHERE id = ANY($1)', [[T, OTHER]]);
    await Promise.all([pool.end(), appPool.end()]);
  });

  describe('who', () => {
    it.each(['waiter', 'kitchen'] as const)('a %s may neither look nor close', async (role) => {
      const answers = await Promise.all([get('/shops', role), get(`/${TGO}/menu`, role), sell(LAHMACUN, 'off', role), pause('hour', role)]);
      expect(answers.map((r) => r.status)).toEqual([403, 403, 403, 403]);
      expect(platforms.sent).toEqual([]);
    });
    it('the shop of another restaurant does not exist', async () => {
      const answers = await Promise.all([get(`/${FOREIGN}/menu`), put(`/${FOREIGN}/sale`, { externalProductId: LAHMACUN, sale: 'off' }), put(`/${FOREIGN}/pause`, { pause: 'hour' })]);
      expect(answers.map((r) => r.status)).toEqual([404, 404, 404]);
      expect(platforms.sent).toEqual([]);
      expect((await get('/shops')).body).toEqual({ data: { shops: [{ connectionId: TGO, platform: 'trendyol_go', state: 'open', pausedUntil: null }] } });
    });
    it('a shop that is switched off is not offered', async () => {
      await many(`UPDATE platform_connections SET status = 'test' WHERE id = $1`, [TGO]);
      expect((await get('/shops')).body).toEqual({ data: { shops: [] } });
      expect((await sell(LAHMACUN, 'off')).status).toBe(404);
    });
  });

  describe('a product', () => {
    it('the menu comes in its own order, without choices and closed sections', async () => {
      const { body } = await get(`/${TGO}/menu`);
      const plain = { isClosedByUs: false, reopenAt: null };
      expect(body).toEqual({
        data: {
          products: [
            { externalProductId: '11', name: 'Lahmacun', section: 'Fırın', isOnSale: true, ...plain },
            { externalProductId: '12', name: 'Kıymalı Pide', section: 'Fırın', isOnSale: true, ...plain },
            { externalProductId: '13', name: 'Şalgam', section: 'İçecek', isOnSale: false, ...plain },
          ],
        },
      });
    });

    it('closed for the day, and on sale again by itself in the morning', async () => {
      expect((await sell(LAHMACUN, 'off_until_morning')).status).toBe(204);
      expect(platforms.news).toMatchObject([
        { method: 'PUT', url: `${TGO_API}/product/meal/suppliers/${SUPPLIER}/stores/${String(STORE)}/products/11/status`, body: { status: 'PASSIVE' } },
      ]);
      const [own] = await rows();
      const left = (own!['reopen_at'] as Date).getTime() - Date.now();
      expect(left > 0 && left <= 24 * 60 * MINUTE).toBe(true);
      expect((await get(`/${TGO}/menu`)).body.data.products[0]).toMatchObject({ isOnSale: false, isClosedByUs: true, reopenAt: (own!['reopen_at'] as Date).toISOString() });
      await worker.reopenProducts();
      expect(product(LAHMACUN).status).toBe('PASSIVE'); // not yet
      await dueNow();
      await worker.reopenProducts();
      expect([product(LAHMACUN).status, await rows()]).toEqual(['ACTIVE', []]);
      expect(await audits()).toEqual([
        ['product_closed', 'person', { external_product_id: '11', product_name: 'Lahmacun', reopen_at: (own!['reopen_at'] as Date).toISOString() }],
        ['product_opened', 'program', { external_product_id: '11', product_name: 'Lahmacun', reason: 'time' }],
      ]);
      expect(alarm).not.toHaveBeenCalled();
    });

    it('closed until somebody opens it: no morning opens it', async () => {
      await sell(LAHMACUN, 'off');
      await dueNow();
      await worker.reopenProducts();
      expect([product(LAHMACUN).status, await rows()]).toEqual(['PASSIVE', [{ id: '11', reopen_at: null }]]);
      expect((await sell(LAHMACUN, 'on')).status).toBe(204);
      expect([product(LAHMACUN).status, await rows()]).toEqual(['ACTIVE', []]);
    });

    it('closed on the platform itself: never ours, but a press opens it', async () => {
      expect((await sell('13', 'off_until_morning')).body).toMatchObject({ error: { code: 'DELIVERY_PRODUCT_CHANGED' } });
      expect([await rows(), asked()]).toEqual([[], []]);
      expect((await sell('13', 'on')).status).toBe(204);
      expect(product('13').status).toBe('ACTIVE');
    });

    it('a number that is not on the menu of this shop is not sent anywhere', async () => {
      for (const id of ['99', '14', '15']) expect((await sell(id, 'off')).status).toBe(409);
      expect((await sell('11/../12', 'off')).status).toBe(400);
      expect([await rows(), asked()]).toEqual([[], []]);
    });

    it.each([
      ['a plain no', 400, 503],
      ['a key that is refused', 401, 409],
    ] as const)('%s: still on sale, and no row is left that would open it one day', async (_name, how, status) => {
      platforms.fail = [{ at: '/products/11/status', how }];
      expect((await sell(LAHMACUN, 'off_until_morning')).status).toBe(status);
      expect([product(LAHMACUN).status, await rows(), await audits()]).toEqual(['ACTIVE', [], []]);
    });

    it('no answer and still on sale: the request may yet arrive, so the morning looks after it', async () => {
      platforms.fail = [{ at: '/products/11/status', how: 'lost' }];
      expect((await sell(LAHMACUN, 'off_until_morning')).status).toBe(503);
      product(LAHMACUN).status = 'PASSIVE'; // it did
      await dueNow();
      await worker.reopenProducts();
      expect([product(LAHMACUN).status, await rows()]).toEqual(['ACTIVE', []]);
    });

    it('missing in the answer of the morning: not forgotten until a day has passed', async () => {
      await sell(LAHMACUN, 'off_until_morning');
      const menu = platforms.menus.get(String(STORE))!;
      const all = menu.products;
      menu.products = all.slice(1);
      await dueNow('11 minutes');
      await worker.reopenProducts();
      expect([(await rows()).length, alarm.mock.calls.length]).toEqual([1, 1]);
      menu.products = all;
      await worker.reopenProducts();
      expect([product(LAHMACUN).status, await rows()]).toEqual(['ACTIVE', []]);
      await sell(PIDE, 'off_until_morning');
      menu.products = all.filter((p) => p.id !== 12);
      await dueNow('25 hours');
      await worker.reopenProducts();
      expect(await rows()).toEqual([]);
    });

    it('a status nobody knows does not spoil the rest of the menu', async () => {
      product('13').status = 'WAITING';
      expect((await get(`/${TGO}/menu`)).body.data.products.map((p: Row) => p['isOnSale'])).toEqual([true, true, false]);
    });

    it('the answer was lost, the work was done: it counts', async () => {
      platforms.fail = [{ at: '/products/11/status', how: 'answer-lost' }];
      expect((await sell(LAHMACUN, 'off')).status).toBe(204);
      expect([product(LAHMACUN).status, (await rows()).length]).toEqual(['PASSIVE', 1]);
    });

    it('nobody knows whether it arrived: the row stays, or the product would stay closed for good', async () => {
      platforms.fail = [{ at: '/products/11/status', how: 'answer-lost' }];
      platforms.before = async (url) => {
        if (url.endsWith('/products/11/status')) platforms.fail.push({ at: '/products', how: 'lost' });
      };
      expect((await sell(LAHMACUN, 'off_until_morning')).status).toBe(503);
      platforms.before = null;
      expect([product(LAHMACUN).status, (await rows()).length]).toEqual(['PASSIVE', 1]);
    });

    it('"something else is being changed": asked once more', async () => {
      platforms.fail = [{ at: '/products/11/status', how: 409 }];
      expect((await sell(LAHMACUN, 'off')).status).toBe(204);
      expect(asked()).toEqual([{ status: 'PASSIVE' }, { status: 'PASSIVE' }]);
    });

    it('two presses at once go one after the other, and the last one counts', async () => {
      await Promise.all([sell(LAHMACUN, 'off_until_morning'), sell(PIDE, 'off'), sell(LAHMACUN, 'on')]);
      const isOn = product(LAHMACUN).status === 'ACTIVE';
      expect((await rows()).map((r) => r['id'])).toEqual(isOn ? ['12'] : ['11', '12']);
    });

    it('opened on the platform in the meantime: the morning only forgets it', async () => {
      await sell(LAHMACUN, 'off_until_morning');
      product(LAHMACUN).status = 'ACTIVE';
      platforms.reset();
      await dueNow();
      await worker.reopenProducts();
      expect([asked(), await rows()]).toEqual([[], []]);
    });

    it('its section was closed in the meantime: opened all the same', async () => {
      await sell(LAHMACUN, 'off_until_morning');
      (platforms.menus.get(String(STORE))!.sections[1] as Row)['status'] = 'PASSIVE';
      await dueNow();
      await worker.reopenProducts();
      expect([product(LAHMACUN).status, await rows()]).toEqual(['ACTIVE', []]);
    });

    it('the morning fails: tried again, and the alarm only when it is late; the others are opened', async () => {
      await sell(LAHMACUN, 'off_until_morning');
      await sell(PIDE, 'off_until_morning');
      await dueNow();
      platforms.fail = [{ at: '/products/11/status', how: 500 }];
      await worker.reopenProducts();
      expect([product(LAHMACUN).status, product(PIDE).status, alarm.mock.calls.length]).toEqual(['PASSIVE', 'ACTIVE', 0]);
      await dueNow('11 minutes');
      platforms.fail = [{ at: '/products', how: 500 }];
      await worker.reopenProducts();
      expect(alarm).toHaveBeenCalledTimes(1);
      await worker.reopenProducts();
      expect([product(LAHMACUN).status, await rows()]).toEqual(['ACTIVE', []]);
    });

    it('a locked business: nothing is opened by itself', async () => {
      await sell(LAHMACUN, 'off_until_morning');
      await dueNow();
      isLocked = true;
      await worker.reopenProducts();
      expect(product(LAHMACUN).status).toBe('PASSIVE');
    });
  });

  describe('a break', () => {
    it('closes the shop at once, says so at the counter, and ends by itself', async () => {
      const { status, body } = await pause('half_hour');
      expect([status, body.data.shop.state, store.workingStatus]).toEqual([200, 'closed', 'CLOSED']);
      const until = new Date(body.data.shop.pausedUntil as string).getTime();
      expect(Math.abs(until - Date.now() - 30 * MINUTE)).toBeLessThan(MINUTE);
      const board = (await request(app).get('/platform-orders').set('authorization', as('cashier'))).body as { data: { closedShops: unknown } };
      expect(board.data.closedShops).toEqual([{ connectionId: TGO, platform: 'trendyol_go', since: expect.any(String), pausedUntil: body.data.shop.pausedUntil, isPauseOver: false }]);
      await pass(29 * MINUTE);
      expect(store.workingStatus).toBe('CLOSED');
      await pass(2 * MINUTE);
      expect([store.workingStatus, await mark()]).toEqual(['OPEN', null]);
      expect(await audits()).toEqual([
        ['pause_changed', 'person', { paused_until: body.data.shop.pausedUntil }],
        ['shop_closed', 'program', { reason: 'paused' }],
        ['shop_opened', 'program', { reason: 'pause_over' }],
      ]);
    });

    it('opened on the platform during a break: the next press closes it again', async () => {
      await pause('hour');
      store.workingStatus = 'OPEN';
      const { body } = await pause('until_morning');
      expect([body.data.shop.state, store.workingStatus]).toEqual(['closed', 'CLOSED']);
    });

    it('two people ask at once: the second, with an old look at the shop, does not wipe out the mark of the first', async () => {
      platforms.before = async () => {
        platforms.before = null;
        expect((await pause('half_hour')).body.data.shop.state).toBe('closed');
        store.workingStatus = 'OPEN'; // what the platform had said before that
        setTimeout(() => { store.workingStatus = 'CLOSED'; }, 0);
      };
      expect((await pause('half_hour')).status).toBe(200);
      expect([store.workingStatus, await mark()]).toEqual(['CLOSED', 'closed']);
      await pass(31 * MINUTE);
      expect([store.workingStatus, await mark()]).toEqual(['OPEN', null]);
    });

    it('ended by hand: open at once', async () => {
      await pause('until_morning');
      const { body } = await pause('none');
      expect([body.data.shop, store.workingStatus]).toEqual([{ connectionId: TGO, platform: 'trendyol_go', state: 'open', pausedUntil: null }, 'OPEN']);
      expect((await audits()).map((a) => (a as unknown[])[0])).toEqual(['pause_changed', 'shop_closed', 'pause_changed', 'shop_opened']);
    });

    it('ended by hand, but the platform does not open it: said as such, not blamed on the printers', async () => {
      await pause('hour');
      platforms.fail = [{ at: '/status', how: 400 }];
      expect((await pause('none')).body.data.shop).toMatchObject({ state: 'opening', pausedUntil: null });
      const board = (await request(app).get('/platform-orders').set('authorization', as('cashier'))).body as { data: { closedShops: unknown[] } };
      expect(board.data.closedShops).toMatchObject([{ pausedUntil: null, isPauseOver: true }]);
      await pass(80_000);
      expect(store.workingStatus).toBe('OPEN');
    });

    it.each([
      ['closed by the restaurant on the platform', { workingStatus: 'CLOSED' }],
      ['outside its hours', { workingHours: [] }],
    ])('%s: refused, or the end of the break would open it', async (_name, state) => {
      Object.assign(store, state);
      expect((await pause('hour')).body).toMatchObject({ error: { code: 'DELIVERY_SHOP_NOT_OPEN' } });
      await pass(MINUTE);
      expect([asked(), await mark()]).toEqual([[], null]);
    });

    it('the printers come back during a break: the shop stays closed until it ends', async () => {
      await many('UPDATE platform_connections SET close_when_offline = true WHERE id = $1', [TGO]);
      await pause('half_hour');
      await printers('gone');
      await pass(5 * MINUTE);
      await printers('online');
      await pass(5 * MINUTE);
      expect(store.workingStatus).toBe('CLOSED');
      await pass(21 * MINUTE);
      expect(store.workingStatus).toBe('OPEN');
    });

    it('the break ends while the printers are gone: the shop waits for them', async () => {
      await many('UPDATE platform_connections SET close_when_offline = true WHERE id = $1', [TGO]);
      await pause('half_hour');
      await printers('gone');
      await pass(40 * MINUTE);
      expect([store.workingStatus, await mark()]).toEqual(['CLOSED', 'closed']);
      await printers('online');
      await pass(2 * MINUTE);
      expect(store.workingStatus).toBe('OPEN');
    });

    it('the platform says no: shown as not closed yet, and tried again', async () => {
      platforms.fail = [{ at: '/status', how: 400 }];
      const { body } = await pause('hour');
      expect([body.data.shop.state, store.workingStatus, await mark()]).toEqual(['closing', 'OPEN', null]);
      await pass(80_000);
      expect([store.workingStatus, await mark()]).toEqual(['CLOSED', 'closed']);
    });

    it('a second break after a failed one does not wait for the first one', async () => {
      platforms.fail = [{ at: '/status', how: 400 }];
      await pause('hour');
      await pause('none');
      const { body } = await pause('half_hour');
      expect(body.data.shop.state).toBe('closed');
    });
  });
});
