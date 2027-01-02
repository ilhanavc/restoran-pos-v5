/**
 * ADR-067 Amd10 — a restaurant whose printers cannot be reached is closed on the platform, by us
 * and only by us. The REAL worker, role and endpoints; the platforms as a fake server with a
 * memory, and a clock that lets minutes pass.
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
import { FakeDeliveryPlatforms, TGO_API, YS_API, YS_HOST } from './helpers/fakeDeliveryPlatforms';

const DATABASE_URL = process.env['DATABASE_URL'];
const describeDb = DATABASE_URL ? describe : describe.skip;
const SECRET = 'test-secret-min-32-chars-please-be-long-enough';
const KEY = randomBytes(32);
const MINUTE = 60_000;
/** A Wednesday at noon in Istanbul. */
const NOON = Date.parse('2026-12-30T12:00:00+03:00');

describeDb('a shop whose printers cannot be reached (ADR-067 Amd10)', () => {
  let pool: Pool;
  let appPool: Pool;
  let db: Kysely<DB>;
  let app: Express;
  let worker: DeliveryWorker;
  let config: DeliveryConfig;
  let clock = NOON;
  let isLocked = false;
  const platforms = new FakeDeliveryPlatforms();
  const alarm = vi.fn();
  const T = randomUUID();
  const ADMIN = randomUUID();
  const TGO = randomUUID();
  const YS = randomUUID();
  const SUPPLIER = String(100_000 + Math.floor(Math.random() * 900_000_000));
  const STORE = 1 + Math.floor(Math.random() * 1_000_000);
  const store = { id: STORE, name: 'Dükkân', workingStatus: 'OPEN', workingHours: [] as unknown };

  type Row = Record<string, unknown>;
  const many = async (sql: string, values: unknown[] = []): Promise<Row[]> => (await pool.query(sql, values)).rows as Row[];
  const newWorker = (): DeliveryWorker =>
    createDeliveryWorker({
      db, desk: createDeliveryDesk({ db }), config, alarm, fetch: platforms.fetch, isLocked: () => isLocked, resolveHost: async () => ['93.184.216.34'], now: () => clock,
    });
  const printers = async (state: 'online' | 'gone'): Promise<void> => {
    await pool.query(`UPDATE agents SET last_seen_at = now() ${state === 'online' ? "+ interval '1 hour'" : "- interval '61 seconds'"} WHERE tenant_id = $1`, [T]);
  };
  /** The guard looks every twenty seconds. */
  const pass = async (ms: number): Promise<void> => {
    for (const end = clock + ms; clock < end; ) {
      clock += 20_000;
      await worker.guardShops();
    }
  };
  const mark = async (id = TGO): Promise<unknown> => (await many('SELECT shop_closing FROM platform_connections WHERE id = $1', [id]))[0]!['shop_closing'];
  const audits = async (id = TGO): Promise<unknown[]> =>
    (await many(`SELECT event_type, payload->>'reason' AS reason FROM audit_logs WHERE entity_id = $1 AND event_type LIKE 'platform_connection.shop%' ORDER BY created_at`, [id])).map((r) => [
      String(r['event_type']).split('.')[1], r['reason'],
    ]);
  const asked = (): unknown[] => platforms.news.map((s) => s.body);
  const as = (role: 'admin' | 'cashier' | 'waiter'): string => `Bearer ${signAccessToken({ sub: ADMIN, tenant_id: T, role }, SECRET)}`;
  const patch = (body: object, role: 'admin' | 'cashier' | 'waiter' = 'admin', id = TGO): request.Test =>
    request(app).patch(`/platform-connections/${id}`).set('authorization', as(role)).send(body);
  const closedShops = async (): Promise<unknown> =>
    ((await request(app).get('/platform-orders').set('authorization', as('cashier'))).body as { data: { closedShops: unknown } }).data.closedShops;
  const closeIt = async (): Promise<void> => {
    await printers('gone');
    await pass(3 * MINUTE);
    expect([await mark(), store.workingStatus]).toEqual(['closed', 'CLOSED']);
    platforms.reset();
  };

  beforeAll(async () => {
    pool = new Pool({ connectionString: DATABASE_URL, max: 2 });
    appPool = createAppTenantPool(DATABASE_URL ?? '');
    db = createKysely(appPool);
    config = {
      yemeksepeti: { webhookSecrets: ['ys-secret'], callbackHosts: [YS_HOST], apiUrl: YS_API, username: 'pos', password: 'pw', chainCode: 'chain-1' },
      trendyolGo: { webhookSecrets: ['t'.repeat(40)], apiUrl: TGO_API, executorEmail: 'destek@example.com', credentialsKey: KEY },
    };
    app = buildApp({
      pool: appPool, db, accessSecret: SECRET, agentSecret: `agent-${SECRET}`, tenantId: T, webOrigin: 'http://localhost',
      delivery: { config, desk: createDeliveryDesk({ db }), fetch: platforms.fetch, alarm },
    });
    const slug = `sg-${T.slice(0, 8)}`;
    await pool.query('INSERT INTO tenants (id, name, slug) VALUES ($1, $2, $2)', [T, slug]);
    await pool.query('INSERT INTO tenant_settings (tenant_id) VALUES ($1)', [T]);
    await pool.query(`INSERT INTO tenant_subscriptions (tenant_id, status, paid_until) VALUES ($1, 'active', now() + interval '30 days')`, [T]);
    await pool.query(`INSERT INTO users (id, tenant_id, email, username, password_hash, role) VALUES ($1, $2, $3, $4, 'x', 'admin')`, [ADMIN, T, `${slug}@example.com`, slug]);
    for (const kind of ['kitchen', 'bill']) {
      await pool.query(`INSERT INTO agents (id, tenant_id, device_fingerprint, api_key_hash, declared_kinds, last_seen_at) VALUES ($1, $2, $3, 'x', $4, now())`, [
        randomUUID(), T, randomBytes(32).toString('hex'), [kind],
      ]);
    }
    await pool.query(
      `INSERT INTO platform_connections (id, tenant_id, platform, external_supplier_id, external_vendor_id, status, verified_at, credentials_sealed, credentials_key_version)
       VALUES ($1, $2, 'trendyol_go', $3, $4, 'active', now(), $5, 1)`,
      [TGO, T, SUPPLIER, String(STORE), sealTrendyolGoCredentials(KEY, { tenantId: T, connectionId: TGO }, { apiKey: `key-${SUPPLIER}`, apiSecret: 's' })],
    );
    await pool.query(
      `INSERT INTO platform_connections (id, tenant_id, platform, external_vendor_id, status, verified_at) VALUES ($1, $2, 'yemeksepeti', $3, 'active', now())`,
      [YS, T, slug],
    );
    platforms.stores.set(SUPPLIER, [{ id: STORE + 1, name: 'Öbür dükkân' }, store]);
  });
  beforeEach(async () => {
    await pool.query(
      `UPDATE platform_connections SET status = 'active', close_when_offline = (id = $2), shop_closing = NULL, shop_closing_since = NULL WHERE tenant_id = $1`,
      [T, TGO],
    );
    await pool.query('DELETE FROM audit_logs WHERE tenant_id = $1', [T]);
    await printers('online');
    clock = NOON;
    isLocked = false;
    platforms.reset();
    Object.assign(store, { workingStatus: 'OPEN', workingHours: [{ dayOfWeek: 'WEDNESDAY', openingTime: '11:30:00', closingTime: '19:00:00' }] });
    alarm.mockReset();
    worker = newWorker();
  });
  afterAll(async () => {
    for (const table of ['platform_connections', 'agents', 'audit_logs', 'users', 'tenant_subscriptions', 'tenant_settings']) {
      await pool.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [T]);
    }
    await pool.query('DELETE FROM tenants WHERE id = $1', [T]);
    await Promise.all([pool.end(), appPool.end()]);
  });

  describe('closing', () => {
    it('after two minutes without a printer, once, and it is on the screen of the counter', async () => {
      await pass(MINUTE);
      await printers('gone');
      await pass(2 * MINUTE);
      expect(asked()).toEqual([]);
      await pass(20_000);
      expect(platforms.news).toMatchObject([{ method: 'PUT', url: `${TGO_API}/store/meal/suppliers/${SUPPLIER}/stores/${String(STORE)}/status`, body: { status: 'CLOSED' } }]);
      expect([await mark(), store.workingStatus, await audits()]).toEqual(['closed', 'CLOSED', [['shop_closed', 'printers_offline']]]);
      expect(await closedShops()).toEqual([{ connectionId: TGO, platform: 'trendyol_go', since: expect.any(String), pausedUntil: null, isPauseOver: false }]);
      const before = platforms.sent.length;
      await pass(30 * MINUTE);
      expect(platforms.sent).toHaveLength(before); // nothing more to ask while it lasts
      expect(alarm).not.toHaveBeenCalled();
    });

    it('one of the two printers is enough to close; a short break is not', async () => {
      await pool.query(`UPDATE agents SET last_seen_at = now() - interval '5 minutes' WHERE tenant_id = $1 AND declared_kinds = '{kitchen}'`, [T]);
      await pass(MINUTE + 40_000);
      await printers('online');
      await pass(MINUTE);
      await pool.query(`UPDATE agents SET last_seen_at = now() - interval '5 minutes' WHERE tenant_id = $1 AND declared_kinds = '{kitchen}'`, [T]);
      await pass(2 * MINUTE);
      expect(asked()).toEqual([]);
      await pass(20_000);
      expect(asked()).toEqual([{ status: 'CLOSED' }]);
    });

    it('closed by the restaurant itself: not touched, and not opened when the printers are back', async () => {
      store.workingStatus = 'CLOSED';
      await printers('gone');
      await pass(10 * MINUTE);
      await printers('online');
      await pass(10 * MINUTE);
      expect([asked(), await mark(), await audits()]).toEqual([[], null, []]);
    });

    it('outside its hours nothing happens and the platform is asked every five minutes only; in its hours the shop is closed', async () => {
      clock = Date.parse('2026-12-30T11:00:00+03:00');
      await printers('gone');
      await pass(25 * MINUTE);
      expect(asked()).toEqual([]);
      expect(platforms.sent.length).toBeLessThanOrEqual(5);
      await pass(11 * MINUTE);
      expect(asked()).toEqual([{ status: 'CLOSED' }]);
    });

    it('our own absence is not theirs: a restart and a gap both start the count again', async () => {
      await printers('gone');
      await pass(MINUTE + 40_000);
      worker = newWorker();
      await pass(MINUTE + 40_000);
      clock += 10 * MINUTE; // nobody could look
      await worker.guardShops();
      await pass(MINUTE + 40_000);
      expect(asked()).toEqual([]);
      await pass(40_000);
      expect(asked()).toEqual([{ status: 'CLOSED' }]);
    });

    it.each([
      ['the switch is off', `close_when_offline = false`],
      ['a shop on trial', `status = 'test'`],
    ])('%s: nothing is even asked', async (_name, change) => {
      await pool.query(`UPDATE platform_connections SET ${change} WHERE id = $1`, [TGO]);
      await printers('gone');
      await pass(5 * MINUTE);
      expect(platforms.sent).toEqual([]);
    });

    it('a locked business: neither closed nor opened', async () => {
      await closeIt();
      isLocked = true;
      await printers('online');
      await pass(5 * MINUTE);
      expect(platforms.sent).toEqual([]);
      isLocked = false;
      await pass(20_000);
      expect(store.workingStatus).toBe('OPEN');
    });

    it('hours that cannot be read: an alarm, never a guess', async () => {
      store.workingHours = 'her gün';
      await printers('gone');
      await pass(3 * MINUTE);
      expect([asked(), await mark()]).toEqual([[], null]);
      expect(String(alarm.mock.calls[0]![0])).toContain('HOURS_UNREADABLE');
    });
  });

  describe('a line that breaks in the middle', () => {
    it('the request never arrived: asked again a minute later, one audit row', async () => {
      platforms.fail = [{ at: '/status', how: 'lost' }];
      await printers('gone');
      await pass(2 * MINUTE + 20_000);
      expect([await mark(), store.workingStatus, await closedShops(), await audits()]).toEqual(['closing', 'OPEN', [], []]);
      expect(alarm).toHaveBeenCalledTimes(1);
      await pass(MINUTE);
      expect([await mark(), store.workingStatus, await audits()]).toEqual(['closed', 'CLOSED', [['shop_closed', 'printers_offline']]]);
    });

    it('it arrived and we never heard: nothing is sent twice, and the shop is still opened later', async () => {
      platforms.fail = [{ at: '/status', how: 'answer-lost' }];
      await printers('gone');
      await pass(2 * MINUTE + 20_000);
      expect([await mark(), store.workingStatus]).toEqual(['closing', 'CLOSED']);
      // The process dies here; the next one finds the mark.
      worker = newWorker();
      await printers('online');
      await pass(MINUTE + 20_000);
      expect([await mark(), store.workingStatus]).toEqual([null, 'OPEN']);
      expect(asked()).toEqual([{ status: 'CLOSED' }, { status: 'OPEN' }]);
    });

    it('it never arrived and the printers are back: only the mark goes', async () => {
      platforms.fail = [{ at: '/status', how: 'lost' }];
      await printers('gone');
      await pass(2 * MINUTE + 20_000);
      await printers('online');
      await pass(2 * MINUTE);
      expect([await mark(), store.workingStatus, asked().length, await audits()]).toEqual([null, 'OPEN', 1, []]);
    });
  });

  describe('a closing that did not happen is not ours to undo (security review)', () => {
    it('refused for good: the mark goes, and a shop closed by hand afterwards stays closed', async () => {
      platforms.fail = [{ at: '/status', how: 400 }];
      await printers('gone');
      await pass(2 * MINUTE + 20_000);
      expect([await mark(), store.workingStatus, await audits()]).toEqual([null, 'OPEN', []]);
      expect(String(alarm.mock.calls[0]![0])).toContain('kapatılamıyor (HTTP_400)');
      store.workingStatus = 'CLOSED'; // the restaurant, on the platform's screen
      await pass(5 * MINUTE);
      await printers('online');
      await pass(3 * MINUTE);
      expect([asked().length, store.workingStatus]).toEqual([1, 'CLOSED']);
    });

    it('a state we do not know after a lost request: not written down as closed', async () => {
      platforms.fail = [{ at: '/status', how: 'lost' }];
      await printers('gone');
      await pass(2 * MINUTE + 20_000);
      store.workingStatus = 'SUSPENDED';
      await pass(2 * MINUTE);
      expect([await mark(), await audits(), asked().length]).toEqual(['closing', [], 1]);
    });

    it('the platform is not set up on this server any more: a shop closed by us raises an alarm', async () => {
      await closeIt();
      const { trendyolGo: _gone, ...rest } = config;
      const own = createDeliveryWorker({
        db, desk: createDeliveryDesk({ db }), config: { ...rest, trendyolGo: null }, alarm, fetch: platforms.fetch, isLocked: () => false, resolveHost: async () => ['93.184.216.34'], now: () => clock,
      });
      worker = own;
      await printers('online');
      await pass(2 * MINUTE);
      expect(String(alarm.mock.calls[0]![0])).toContain('PLATFORM_OFF');
      expect(await mark()).toBe('closed');
    });
  });

  describe('opening', () => {
    it('after a minute with both printers, and the warning is gone', async () => {
      await closeIt();
      await printers('online');
      await pass(MINUTE);
      expect(asked()).toEqual([]);
      await pass(20_000);
      expect([asked(), await mark(), await closedShops()]).toEqual([[{ status: 'OPEN' }], null, []]);
      expect(await audits()).toEqual([['shop_closed', 'printers_offline'], ['shop_opened', 'printers_back']]);
    });

    it('opened by hand meanwhile: it stays open, and we send nothing', async () => {
      await closeIt();
      store.workingStatus = 'OPEN';
      await pass(20 * MINUTE);
      expect(store.workingStatus).toBe('OPEN');
      await printers('online');
      await pass(2 * MINUTE);
      expect([asked(), await mark()]).toEqual([[], null]);
      expect((await audits()).at(-1)).toEqual(['shop_opened', 'already_open']);
    });

    it('waits for its hours, without an alarm', async () => {
      await closeIt();
      clock = Date.parse('2026-12-30T19:00:00+03:00');
      await printers('online');
      await pass(20 * MINUTE);
      expect([asked(), await mark(), alarm.mock.calls.length]).toEqual([[], 'closed', 0]);
      store.workingHours = [{ dayOfWeek: 'THURSDAY', openingTime: '11:30:00', closingTime: '19:00:00' }];
      clock = Date.parse('2026-12-31T11:28:00+03:00');
      await pass(5 * MINUTE);
      expect([asked(), await mark()]).toEqual([[{ status: 'OPEN' }], null]);
    });

    it.each([
      ['the switch', { closeWhenOffline: false }],
      ['the shop here', { status: 'off' }],
    ])('%s is turned off while it is closed: opened at once, printers or not', async (_name, change) => {
      await closeIt();
      expect((await patch(change)).status).toBe(200);
      await pass(20_000);
      expect([asked(), await mark()]).toEqual([[{ status: 'OPEN' }], null]);
      expect((await audits()).at(-1)).toEqual(['shop_opened', 'switched_off']);
    });

    it('the platform refuses: tried every minute, an alarm after ten', async () => {
      await closeIt();
      const refuse = (): void => void (platforms.fail = Array.from({ length: 40 }, () => ({ at: '/status', how: 500 as const })));
      refuse();
      await printers('online');
      await pass(9 * MINUTE);
      expect(asked().length).toBeGreaterThanOrEqual(7);
      expect(asked().length).toBeLessThanOrEqual(9);
      expect(alarm).not.toHaveBeenCalled();
      await pass(3 * MINUTE);
      expect(String(alarm.mock.calls[0]![0])).toContain('açılamıyor (HTTP_500)');
      expect(await mark()).toBe('closed');
      platforms.fail = [];
      await pass(MINUTE + 20_000);
      expect([await mark(), store.workingStatus]).toEqual([null, 'OPEN']);
    });

    it('a state we do not know is left to a person', async () => {
      await closeIt();
      store.workingStatus = 'SUSPENDED';
      await printers('online');
      await pass(12 * MINUTE);
      expect([asked(), await mark()]).toEqual([[], 'closed']);
      expect(String(alarm.mock.calls[0]![0])).toContain('SHOP_STATE_UNKNOWN');
    });
  });

  describe('Yemeksepeti', () => {
    const entry = (over: Row = {}): Row => ({
      availabilityState: 'OPEN', changeable: true, availabilityStates: ['OPEN', 'CLOSED', 'CLOSED_UNTIL'], closingReasons: ['OTHER', 'UNREACHABLE'], closingMinutes: [30, 120, 60],
      platformKey: 'YS_TR', platformRestaurantId: 'c232', ...over,
    });
    beforeEach(async () => {
      await pool.query('UPDATE platform_connections SET close_when_offline = (id = $2) WHERE tenant_id = $1', [T, YS]);
      await printers('gone');
    });

    it('closed as unreachable, opened again', async () => {
      const shop = entry();
      platforms.availability.set(YS, shop);
      await pass(3 * MINUTE);
      expect(platforms.news).toMatchObject([
        { method: 'PUT', url: `${YS_API}/v2/chains/chain-1/remoteVendors/${YS}/availability`, body: { availabilityState: 'CLOSED', closedReason: 'UNREACHABLE', platformKey: 'YS_TR', platformRestaurantId: 'c232' } },
      ]);
      expect([await mark(YS), shop['availabilityState']]).toEqual(['closed', 'CLOSED']);
      await printers('online');
      await pass(2 * MINUTE);
      expect([await mark(YS), shop['availabilityState']]).toEqual([null, 'OPEN']);
    });

    it('only for a time: the longest one, with a reason it offers', async () => {
      platforms.availability.set(YS, entry({ availabilityStates: ['CLOSED_UNTIL'], closingReasons: ['TECHNICAL_PROBLEM', 'OTHER'] }));
      await pass(3 * MINUTE);
      expect(asked()).toMatchObject([{ availabilityState: 'CLOSED_UNTIL', closedReason: 'TECHNICAL_PROBLEM', closingMinutes: 120 }]);
    });

    it('not ready yet: asked again; not ours to change: an alarm and no request', async () => {
      platforms.availability.set(YS, null);
      await pass(3 * MINUTE);
      platforms.availability.set(YS, entry({ changeable: false }));
      await pass(2 * MINUTE);
      expect(asked()).toEqual([]);
      expect(alarm.mock.calls.map((c) => String(c[0]))).toEqual(expect.arrayContaining([expect.stringContaining('NOT_READY'), expect.stringContaining('NOT_CHANGEABLE')]));
    });
  });

  it.each([
    ['a time without a mark', `shop_closing = NULL, shop_closing_since = now()`],
    ['a mark without a time', `shop_closing = 'closed', shop_closing_since = NULL`],
    ['another word', `shop_closing = 'open', shop_closing_since = now()`],
  ])('the database refuses %s (mig 101)', async (_name, set) => {
    await expect(pool.query(`UPDATE platform_connections SET ${set} WHERE id = $1`, [TGO])).rejects.toMatchObject({ constraint: 'platform_connections_shop_closing_check' });
  });

  describe('the switch', () => {
    it('admin only, written down, and refused while no printer answers', async () => {
      await pool.query('UPDATE platform_connections SET close_when_offline = false WHERE id = $1', [TGO]);
      for (const role of ['cashier', 'waiter'] as const) expect((await patch({ closeWhenOffline: true }, role)).status).toBe(403);
      await printers('gone');
      const refused = await patch({ closeWhenOffline: true });
      expect([refused.status, (refused.body as { error: { code: string } }).error.code]).toEqual([409, 'DELIVERY_PRINTER_OFFLINE']);
      await printers('online');
      const saved = await patch({ closeWhenOffline: true });
      expect((saved.body as { data: { connection: object } }).data.connection).toMatchObject({ closeWhenOffline: true });
      // Off is always possible; the same again is no news.
      await printers('gone');
      for (let i = 0; i < 2; i += 1) expect((await patch({ closeWhenOffline: false })).status).toBe(200);
      const written = await many(
        `SELECT payload->>'close_when_offline' AS on, actor_user_id FROM audit_logs WHERE entity_id = $1 AND event_type = 'platform_connection.close_when_offline_changed' ORDER BY created_at`,
        [TGO],
      );
      expect(written).toEqual([{ on: 'true', actor_user_id: ADMIN }, { on: 'false', actor_user_id: ADMIN }]);
    });
  });
});
