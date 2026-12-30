/**
 * ADR-067 PR-7 (K7) — orders and news that no webhook brought: the REAL desk, worker and role,
 * the platforms as a fake server with a memory. No webhook is called in this file.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import type { Express } from 'express';
import type { Kysely } from 'kysely';
import { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { claimDeliveryPolls, createKysely, noteCancelledItemsTx, updatePlatformConnection, withTenant, type DB } from '@restoran-pos/db';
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
const KEY = randomBytes(32);
const MINUTE = 60_000;

describeDb('orders no webhook told us about (ADR-067 PR-7)', () => {
  let pool: Pool;
  let appPool: Pool;
  let db: Kysely<DB>;
  let app: Express;
  let worker: DeliveryWorker;
  let config: DeliveryConfig | null = null;
  const platforms = new FakeDeliveryPlatforms();
  const alarm = vi.fn();
  // A look takes up every shop of the test database; those of other files have another key.
  const ownAlarm = (err: Error): void => {
    if (!err.message.includes('CREDENTIALS_UNREADABLE')) alarm(err);
  };
  const T = randomUUID();
  const ADMIN = randomUUID();
  const YS = randomUUID();
  const TGO = randomUUID();
  const SUPPLIER = 100_000 + Math.floor(Math.random() * 900_000_000);
  const STORE = 1 + Math.floor(Math.random() * 1_000_000);

  type Row = Record<string, unknown>;
  const many = async (sql: string, values: unknown[] = []): Promise<Row[]> => (await pool.query(sql, values)).rows as Row[];
  const byNumber = async (externalId: string): Promise<Row | undefined> => (await many('SELECT * FROM platform_orders WHERE external_id = $1', [externalId]))[0];
  const bill = async (externalId: string): Promise<Row | undefined> =>
    (await many('SELECT b.* FROM orders b JOIN platform_orders po ON po.id = b.platform_order_id WHERE po.external_id = $1', [externalId]))[0];
  const audits = async (externalId: string): Promise<Row[]> =>
    many(
      `SELECT event_type, actor_user_id, payload->>'source' AS source, payload->'payments' AS payments, payload->>'to_stage' AS stage FROM audit_logs a, platform_orders po
        WHERE po.external_id = $1 AND (a.payload->>'platform_order_id' = po.id::text OR a.payload->>'order_id' = (SELECT b.id::text FROM orders b WHERE b.platform_order_id = po.id))
        ORDER BY a.created_at, a.event_type`,
      [externalId],
    );
  /** The next look at every shop, as if its time had come. */
  const look = async (): Promise<void> => {
    await pool.query('UPDATE platform_connections SET polled_at = NULL WHERE tenant_id = $1', [T]);
    await worker.poll();
    await worker.workFor(T);
  };
  const press = async (externalId: string, act: string, body: object): Promise<number> =>
    (await request(app).post(`/platform-orders/${String((await byNumber(externalId))!['id'])}/${act}`)
      .set('authorization', `Bearer ${signAccessToken({ sub: ADMIN, tenant_id: T, role: 'admin' }, SECRET)}`).send(body)).status;
  const stage = async (externalId: string, to: string): Promise<number> =>
    (await request(app).patch(`/orders/${String((await bill(externalId))!['id'])}/takeaway-stage`)
      .set('authorization', `Bearer ${signAccessToken({ sub: ADMIN, tenant_id: T, role: 'admin' }, SECRET)}`).send({ stage: to })).status;

  /** On the platform only; nothing is told here. */
  function onPlatform(over: Row = {}): Row & { id: string; packageStatus: string } {
    const pkg = {
      id: randomBytes(16).toString('hex'), supplierId: SUPPLIER, storeId: STORE, orderCode: '047', orderNumber: '9', packageStatus: 'Created', deliveryType: 'STORE',
      storePickupSelected: false, packageCreationDate: Date.now(), totalPrice: 100, customer: { firstName: 'Oms', lastName: 'Gizli' }, payment: { paymentType: 'PAY_WITH_CARD' },
      lines: [{ name: 'Pide', productId: 1, unitSellingPrice: 100, items: [{ packageItemId: 'i1' }] }], ...over,
    };
    platforms.tgo.set(pkg.id, pkg);
    return pkg;
  }
  async function accepted(over: Row = {}): Promise<Row & { id: string; packageStatus: string }> {
    const pkg = onPlatform(over);
    await look();
    expect(await press(pkg.id, 'accept', { prepMinutes: 20 })).toBe(202);
    await worker.workFor(T);
    expect(await byNumber(pkg.id)).toMatchObject({ status: 'accepted' });
    platforms.reset();
    return pkg;
  }
  async function ysOrder(status: string): Promise<string> {
    const token = randomUUID();
    platforms.ys.set(token, { status: 'accepted', vendor: YS });
    await pool.query(
      `INSERT INTO platform_orders (tenant_id, connection_id, external_id, external_code, status, delivery_mode, placed_at, sale_total_cents, collect_cents, platform_due_cents, items)
       VALUES ($1, $2, $3, 'ys-1', $4, 'vendor', now(), 1000, 0, 1000, '[]')`,
      [T, YS, token, status],
    );
    return token;
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: DATABASE_URL, max: 2 });
    appPool = createAppTenantPool(DATABASE_URL ?? '');
    db = createKysely(appPool);
    config = {
      yemeksepeti: { webhookSecrets: ['ys-secret'], callbackHosts: [YS_HOST], apiUrl: YS_API, username: 'pos', password: 'pw', chainCode: 'chain-1' },
      trendyolGo: { webhookSecrets: ['t'.repeat(40)], apiUrl: TGO_API, executorEmail: 'destek@example.com', credentialsKey: KEY },
    };
    const desk = createDeliveryDesk({ db });
    worker = createDeliveryWorker({ db, desk, config, alarm: ownAlarm, fetch: platforms.fetch, isLocked: () => false, resolveHost: async () => ['93.184.216.34'] });
    app = buildApp({
      pool: appPool, db, accessSecret: SECRET, agentSecret: `agent-${SECRET}`, tenantId: T, webOrigin: 'http://localhost',
      delivery: { config, desk, fetch: platforms.fetch, alarm },
    });
    const slug = `pm-${T.slice(0, 8)}`;
    await pool.query('INSERT INTO tenants (id, name, slug) VALUES ($1, $2, $2)', [T, slug]);
    await pool.query('INSERT INTO tenant_settings (tenant_id) VALUES ($1)', [T]);
    await pool.query(`INSERT INTO tenant_subscriptions (tenant_id, status, paid_until) VALUES ($1, 'active', now() + interval '30 days')`, [T]);
    await pool.query(`INSERT INTO users (id, tenant_id, email, username, password_hash, role) VALUES ($1, $2, $3, $4, 'x', 'admin')`, [ADMIN, T, `${slug}@example.com`, slug]);
    await pool.query(
      `INSERT INTO platform_connections (id, tenant_id, platform, external_vendor_id, status, verified_at) VALUES ($1, $2, 'yemeksepeti', $3, 'active', now())`,
      [YS, T, slug],
    );
    await pool.query(
      `INSERT INTO platform_connections (id, tenant_id, platform, external_supplier_id, external_vendor_id, status, verified_at, credentials_sealed, credentials_key_version)
       VALUES ($1, $2, 'trendyol_go', $3, $4, 'active', now(), $5, 1)`,
      [TGO, T, String(SUPPLIER), String(STORE), sealTrendyolGoCredentials(KEY, { tenantId: T, connectionId: TGO }, { apiKey: 'k', apiSecret: 's' })],
    );
  });
  beforeEach(async () => {
    await pool.query(`UPDATE platform_outbox SET status = 'done' WHERE tenant_id = $1 AND status = 'queued'`, [T]);
    await pool.query(`UPDATE platform_orders SET status = 'expired' WHERE tenant_id = $1 AND status IN ('pending', 'accepting', 'rejecting')`, [T]);
    await pool.query(`UPDATE platform_connections SET synced_at = now(), on_since = now() - interval '3 hours', status = 'active' WHERE tenant_id = $1`, [T]);
    platforms.reset();
    platforms.tgo.clear();
    platforms.ys.clear();
    alarm.mockReset();
  });
  afterAll(async () => {
    await worker.stop();
    for (const table of [
      'print_jobs', 'payments', 'order_item_attributes', 'order_items', 'order_item_batches', 'orders', 'order_no_counters', 'platform_outbox', 'platform_orders',
      'platform_connections', 'audit_logs', 'users', 'tenant_subscriptions', 'tenant_settings',
    ]) await pool.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [T]);
    await pool.query('DELETE FROM tenants WHERE id = $1', [T]);
    await Promise.all([pool.end(), appPool.end()]);
  });

  describe('Trendyol Go, every ten seconds', () => {
    it('an order whose webhook never came waits here like any other; the next look adds nothing', async () => {
      const pkg = onPlatform();
      await look();
      expect(await byNumber(pkg.id)).toMatchObject({ status: 'pending', external_code: '047 (9)', sale_total_cents: 10000, customer_name: 'Oms Gizli' });
      const [asked] = platforms.sent.filter((s) => s.url.includes('/packages?'));
      expect(asked!.url).toContain(`/order/meal/suppliers/${String(SUPPLIER)}/packages?storeId=${String(STORE)}&`);
      expect(asked!.authorization).toBe(`Basic ${Buffer.from('k:s').toString('base64')}`);
      await look();
      expect(await many('SELECT 1 FROM platform_orders WHERE external_id = $1', [pkg.id])).toHaveLength(1);
      // Read from the list: one request a look, not one per order.
      expect(platforms.sent.filter((s) => s.url.includes('/suppliers/'))).toHaveLength(2);
      expect(alarm).not.toHaveBeenCalled();
    });

    it('more than one page', async () => {
      const ids = Array.from({ length: 53 }, () => onPlatform().id);
      await look();
      expect(await many('SELECT 1 FROM platform_orders WHERE external_id = ANY($1)', [ids])).toHaveLength(53);
    });

    it('a list without an end: what was read is not thrown away, one alarm (Codex, #1034)', async () => {
      const [pkg] = [onPlatform()];
      const real = platforms.fetch;
      const pages = vi.spyOn(platforms, 'fetch').mockImplementation(async (input, init) => {
        if (!String(input).includes('/packages?')) return real(input, init);
        platforms.sent.push({ method: 'GET', url: String(input), body: {}, authorization: '' });
        return new Response(JSON.stringify({ content: String(input).includes('page=0&') ? [pkg] : [], totalPages: 1_000 }), { status: 200 });
      });
      const own = createDeliveryWorker({ db, desk: createDeliveryDesk({ db }), config: config!, alarm: ownAlarm, fetch: platforms.fetch, isLocked: () => false, resolveHost: async () => ['93.184.216.34'] });
      await pool.query('UPDATE platform_connections SET polled_at = NULL WHERE id = $1', [TGO]);
      await own.poll();
      await own.stop();
      pages.mockRestore();
      expect(await byNumber(pkg!.id)).toMatchObject({ status: 'pending' });
      expect(platforms.sent.filter((s) => s.url.includes('/packages?'))).toHaveLength(40);
      expect(alarm.mock.calls.map((c) => (c[0] as Error).message)).toEqual(['[delivery] trendyol_go: listedeki sipariş alınamadı (LIST_TOO_LONG)']);
    });

    it('a missed cancellation: the food stops, the kitchen gets its slip', async () => {
      const pkg = await accepted();
      const before = await many(`SELECT 1 FROM print_jobs WHERE tenant_id = $1`, [T]);
      Object.assign(pkg, { packageStatus: 'Cancelled', cancelInfo: { reasonCode: 602 }, lines: [] });
      await look();
      expect(await byNumber(pkg.id)).toMatchObject({ status: 'cancelled', reason_code: 'TGO_602' });
      expect(await bill(pkg.id)).toMatchObject({ status: 'cancelled' });
      expect(await many(`SELECT 1 FROM print_jobs WHERE tenant_id = $1`, [T])).toHaveLength(before.length + 1);
      const said = (await audits(pkg.id)).find((a) => a['event_type'] === 'platform_order.cancelled_by_platform');
      expect(said).toMatchObject({ source: 'poll', actor_user_id: null });
      await look();
      expect((await audits(pkg.id)).filter((a) => a['event_type'] === 'platform_order.cancelled_by_platform')).toHaveLength(1);
    });

    it('cancelled while it was on the road: once on record, the manager closes it', async () => {
      const pkg = await accepted();
      expect(await stage(pkg.id, 'out_for_delivery')).toBe(200);
      await worker.workFor(T);
      pkg.packageStatus = 'Cancelled';
      await look();
      await look();
      expect(await byNumber(pkg.id)).toMatchObject({ status: 'accepted', cancel_requested_at: expect.any(Date) as Date });
      expect((await audits(pkg.id)).filter((a) => a['event_type'] === 'platform_order.cancelled_by_platform')).toHaveLength(1);
      expect(await press(pkg.id, 'close-on-road', {})).toBe(202);
    });

    it('a product cancelled on the panel after we accepted: noted once, the bill stays (Amd8)', async () => {
      const line = (name: string, productId: number, count: number): Row => ({
        name, productId, unitSellingPrice: 50, items: Array.from({ length: count }, (_, i) => ({ packageItemId: `${String(productId)}-${String(i)}` })),
      });
      const pkg = await accepted({ totalPrice: 200, lines: [line('Pide', 1, 3), line('Ayran', 2, 1)] });
      const before = await bill(pkg.id);
      await look();
      expect(await byNumber(pkg.id)).toMatchObject({ cancelled_items: null });

      const cancel = (l: number, i: number): void => {
        (pkg['lines'] as Array<{ items: Array<{ isCancelled?: boolean }> }>)[l]!.items[i]!.isCancelled = true;
      };
      pkg.packageStatus = 'Picking';
      cancel(0, 0);
      await look();
      const first = await byNumber(pkg.id);
      expect(first).toMatchObject({ status: 'accepted', cancelled_items: [{ name: 'Pide', quantity: 1 }], sale_total_cents: 20000 });
      await look();
      expect((await byNumber(pkg.id))!['updated_at']).toEqual(first!['updated_at']); // the same news is not written again

      // A line that is merely missing is no cancellation: only what says so itself.
      const whole = pkg['lines'];
      pkg['lines'] = [(whole as unknown[])[0]];
      await look();
      pkg['lines'] = [];
      await look();
      expect((await byNumber(pkg.id))!['updated_at']).toEqual(first!['updated_at']);
      pkg['lines'] = whole;

      cancel(0, 1);
      cancel(1, 0);
      await look();
      expect(await byNumber(pkg.id)).toMatchObject({ cancelled_items: [{ name: 'Pide', quantity: 2 }, { name: 'Ayran', quantity: 1 }] });
      // Another look that had read the order before all this comes late: the newer count stays.
      const late = { tenantId: T, id: String(first!['id']), items: [{ name: 'Pide', quantity: 1 }], before: [] };
      expect(await withTenant(db, T, (trx) => noteCancelledItemsTx(trx, late))).toBe(false);
      expect(await byNumber(pkg.id)).toMatchObject({ cancelled_items: [{ name: 'Pide', quantity: 2 }, { name: 'Ayran', quantity: 1 }] });
      expect((await bill(pkg.id))!['total_cents']).toBe(before!['total_cents']);
      // After "Gördüm" the card still says it: the amount on it is of before.
      const list = await request(app).get('/orders?type=takeaway&status=open').set('authorization', `Bearer ${signAccessToken({ sub: ADMIN, tenant_id: T, role: 'admin' }, SECRET)}`);
      expect((list.body as { data: Array<{ id: string; platform: unknown }> }).data.find((o) => o.id === before!['id'])?.platform).toMatchObject({ hasCancelledItems: true });
    });

    it('accepted on the tablet while it waited here', async () => {
      const pkg = onPlatform();
      await look();
      pkg.packageStatus = 'Picking';
      await look();
      expect(await byNumber(pkg.id)).toMatchObject({ status: 'expired', reason_code: 'HANDLED_ELSEWHERE' });
    });

    it('came and was dealt with while we were away: it does not vanish', async () => {
      const [tablet, gone] = [onPlatform({ packageStatus: 'Delivered' }), onPlatform({ packageStatus: 'Cancelled' })];
      await look();
      expect(await byNumber(tablet.id)).toMatchObject({ status: 'expired', reason_code: 'HANDLED_ELSEWHERE' });
      expect(await byNumber(gone.id)).toMatchObject({ status: 'cancelled' });
    });

    it('the shop has just been switched on: what was over before is not ours, what waits is', async () => {
      await pool.query('UPDATE platform_connections SET on_since = now(), synced_at = NULL WHERE id = $1', [TGO]);
      const early = Date.now() - 30 * MINUTE;
      const [over, waiting] = [onPlatform({ packageStatus: 'Delivered', packageCreationDate: early }), onPlatform({ packageCreationDate: Date.now() - 3 * MINUTE })];
      await look();
      await look();
      expect(await byNumber(over.id)).toBeUndefined();
      expect(await byNumber(waiting.id)).toMatchObject({ status: 'pending' });
    });

    it('seven minutes to answer, counted from the order and not from our first look (Amd7)', async () => {
      const [late, inTime] = [onPlatform({ packageCreationDate: Date.now() - 8 * MINUTE }), onPlatform({ packageCreationDate: Date.now() - 6 * MINUTE })];
      await look();
      expect(await byNumber(late.id)).toMatchObject({ status: 'expired', reason_code: 'NO_ANSWER' });
      expect(await press(late.id, 'accept', { prepMinutes: 20 })).toBe(409);
      expect(await byNumber(inTime.id)).toMatchObject({ status: 'pending' });
      expect(await press(inTime.id, 'accept', { prepMinutes: 20 })).toBe(202);
    });

    it('back after five hours: it looks back that far, not two hours', async () => {
      const pkg = onPlatform({ packageModificationDate: Date.now() - 4 * 60 * MINUTE });
      await look();
      expect(await byNumber(pkg.id)).toBeUndefined();
      await pool.query(`UPDATE platform_connections SET synced_at = now() - interval '5 hours' WHERE id = $1`, [TGO]);
      await look();
      expect(await byNumber(pkg.id)).toMatchObject({ status: 'pending' });
    });

    it("another shop's package in the answer, and one we cannot read: one alarm each, the good one still comes", async () => {
      const foreign = onPlatform({ storeId: STORE + 1, misfiled: true });
      const broken = onPlatform({ totalPrice: 'çok gizli' });
      const good = onPlatform();
      const said: unknown[] = [];
      const spies = (['info', 'warn', 'error'] as const).map((level) => vi.spyOn(logger, level).mockImplementation((...args: unknown[]) => void said.push(args)));
      await look();
      await look();
      spies.forEach((s) => s.mockRestore());
      expect(await byNumber(good.id)).toMatchObject({ status: 'pending' });
      expect([await byNumber(broken.id), await byNumber(foreign.id)]).toEqual([undefined, undefined]);
      expect(alarm.mock.calls.map((c) => (c[0] as Error).message)).toEqual([
        '[delivery] trendyol_go: listedeki sipariş alınamadı (OTHER_SHOP)', '[delivery] trendyol_go: listedeki sipariş alınamadı (FIELD_totalPrice)',
      ]);
      expect(JSON.stringify(said)).not.toMatch(/gizli|Gizli|Oms/);
    });

    it('packages without a readable head: each is reported once, not only the first one ever', async () => {
      const one = onPlatform({ packageCreationDate: 'dün' });
      await look();
      await look();
      expect(alarm).toHaveBeenCalledTimes(1);
      const two = onPlatform({ packageCreationDate: 'bugün' });
      await look();
      expect(alarm.mock.calls.map((c) => (c[0] as Error).message)).toEqual(Array.from({ length: 2 }, () => '[delivery] trendyol_go: listedeki sipariş alınamadı (HEADER_UNREADABLE)'));
      expect([await byNumber(one.id), await byNumber(two.id)]).toEqual([undefined, undefined]);
    });

    it('from trying to working: a missed order is not taken for an old one', async () => {
      const pkg = onPlatform({ packageStatus: 'Delivered', packageCreationDate: Date.now() - MINUTE });
      const change = async (status: string): Promise<void> =>
        withTenant(db, T, (trx) => updatePlatformConnection(trx, T, TGO, { status }));
      await change('test');
      await change('active');
      await look();
      expect(await byNumber(pkg.id)).toMatchObject({ status: 'expired' });
      // Off and on again is a new start.
      const old = onPlatform({ packageStatus: 'Delivered', packageCreationDate: Date.now() - MINUTE });
      await change('off');
      await change('active');
      await look();
      expect(await byNumber(old.id)).toBeUndefined();
    });

    it('one could not be written after a long absence: the next look goes as far back again (Codex, #1035)', async () => {
      const [stuck, good] = [onPlatform({ packageModificationDate: Date.now() - 4 * 60 * MINUTE }), onPlatform()];
      await pool.query(`UPDATE platform_connections SET synced_at = now() - interval '5 hours' WHERE id = $1`, [TGO]);
      // The database refuses this one order, as it would during a short outage.
      await pool.query(`ALTER TABLE platform_orders ADD CONSTRAINT test_refuses CHECK (external_id <> '${stuck.id}') NOT VALID`);
      try {
        await look();
      } finally {
        await pool.query('ALTER TABLE platform_orders DROP CONSTRAINT test_refuses');
      }
      expect(await byNumber(good.id)).toMatchObject({ status: 'pending' });
      expect(await byNumber(stuck.id)).toBeUndefined();
      await look();
      expect(await byNumber(stuck.id)).toMatchObject({ status: 'pending' });
    });

    it('two processes, or two looks at once: one request', async () => {
      await pool.query('UPDATE platform_connections SET polled_at = NULL WHERE tenant_id = $1', [T]);
      const taken = await Promise.all([claimDeliveryPolls(db, ['trendyol_go']), claimDeliveryPolls(db, ['trendyol_go']), claimDeliveryPolls(db, ['trendyol_go'])]);
      expect(taken.flat().filter((r) => r.connectionId === TGO)).toEqual([{ tenantId: T, connectionId: TGO }]);
      await worker.poll();
      expect(platforms.sent.filter((s) => s.url.includes('/packages?'))).toHaveLength(0);
      await pool.query(`UPDATE platform_connections SET polled_at = now() - interval '5 seconds' WHERE id = $1`, [TGO]);
      await worker.poll();
      expect(platforms.sent.filter((s) => s.url.includes('/packages?'))).toHaveLength(0);
      // Amendment 6: the loop comes round every ten seconds, a hair early must not cost a turn.
      await pool.query(`UPDATE platform_connections SET polled_at = now() - interval '9.5 seconds' WHERE tenant_id = $1`, [T]);
      await worker.poll();
      // Yemeksepeti at the first look; ten seconds later it is the turn of Trendyol Go only.
      expect(platforms.sent.map((s) => s.url).filter((u) => u.includes('/packages?') || u.includes('/ids?'))).toEqual([
        expect.stringContaining('/ids?'), expect.stringContaining('/packages?'),
      ]);
    });

    it('switched off: not read', async () => {
      await pool.query(`UPDATE platform_connections SET status = 'off' WHERE tenant_id = $1`, [T]);
      const pkg = onPlatform();
      await look();
      expect([await byNumber(pkg.id), platforms.sent.length]).toEqual([undefined, 0]);
    });

    it('one lost answer is quiet, ten minutes of silence are not', async () => {
      platforms.fail = [{ at: '/packages?', how: 'lost' }];
      await look();
      expect(alarm).not.toHaveBeenCalled();
      await pool.query(`UPDATE platform_connections SET synced_at = now() - interval '11 minutes' WHERE id = $1`, [TGO]);
      platforms.fail = [{ at: '/packages?', how: 401 }];
      await look();
      expect(alarm.mock.calls.map((c) => (c[0] as Error).message)).toEqual(['[delivery] trendyol_go: sipariş listesi okunamıyor (LIST_401)']);
      const [row] = await many('SELECT synced_at < now() - interval \'10 minutes\' AS old FROM platform_connections WHERE id = $1', [TGO]);
      expect(row).toEqual({ old: true });
    });
  });

  describe("the platform's own courier (K5)", () => {
    it('picked up, then delivered: the package moves here, the money is owed by the platform', async () => {
      const pkg = await accepted({ deliveryType: 'GO' });
      pkg.packageStatus = 'Shipped';
      await look();
      expect(await bill(pkg.id)).toMatchObject({ status: 'open', takeaway_stage: 'out_for_delivery' });
      pkg.packageStatus = 'Delivered';
      await look();
      await look();
      expect(await bill(pkg.id)).toMatchObject({ status: 'paid', takeaway_stage: 'delivered' });
      expect(await many('SELECT payment_type, amount_cents, created_by_user_id FROM payments WHERE order_id = $1', [(await bill(pkg.id))!['id']])).toEqual([
        { payment_type: 'platform', amount_cents: 10000, created_by_user_id: null },
      ]);
      expect((await audits(pkg.id)).filter((a) => String(a['event_type']).startsWith('order.')).slice(1)).toEqual([
        { event_type: 'order.takeaway_stage_changed', actor_user_id: null, source: 'platform', payments: null, stage: 'out_for_delivery' },
        { event_type: 'order.paid', actor_user_id: null, source: null, payments: [{ type: 'platform', amount_cents: 10000 }], stage: null },
        { event_type: 'order.takeaway_stage_changed', actor_user_id: null, source: 'platform', payments: null, stage: 'delivered' },
      ]);
      // It told us; nothing is told back.
      expect(platforms.news).toEqual([]);
    });

    it('both steps missed: both are written', async () => {
      const pkg = await accepted({ deliveryType: 'GO' });
      pkg.packageStatus = 'Delivered';
      await look();
      expect(await bill(pkg.id)).toMatchObject({ status: 'paid' });
      expect((await audits(pkg.id)).filter((a) => a['event_type'] === 'order.takeaway_stage_changed').map((a) => a['stage'])).toEqual(['out_for_delivery', 'delivered']);
    });

    it('"picked up" heard twice at once: it stays on the road, nobody is paid (Codex, #1033)', async () => {
      const pkg = await accepted({ deliveryType: 'GO' });
      const heard = { tenantId: T, platformOrderId: String((await byNumber(pkg.id))!['id']), to: 'out_for_delivery' } as const;
      const desk = createDeliveryDesk({ db });
      await Promise.all([desk.courierMoved(heard), desk.courierMoved(heard)]);
      await desk.courierMoved(heard);
      expect(await bill(pkg.id)).toMatchObject({ status: 'open', takeaway_stage: 'out_for_delivery' });
      expect(await many('SELECT 1 FROM payments WHERE order_id = $1', [(await bill(pkg.id))!['id']])).toHaveLength(0);
    });

    it('our own courier: "delivered" over there takes no money here', async () => {
      const pkg = await accepted({ payment: { paymentType: 'PAY_WITH_ON_DELIVERY', onDelivery: { paymentType: 'CASH' } } });
      pkg.packageStatus = 'Delivered';
      await look();
      expect(await bill(pkg.id)).toMatchObject({ status: 'open', takeaway_stage: 'preparing' });
      expect(await many('SELECT 1 FROM payments WHERE order_id = $1', [(await bill(pkg.id))!['id']])).toHaveLength(0);
    });

    it('the button and the news at the same moment: one payment', async () => {
      for (let i = 0; i < 5; i += 1) {
        const pkg = await accepted({ deliveryType: 'GO' });
        await stage(pkg.id, 'out_for_delivery');
        await worker.workFor(T);
        pkg.packageStatus = 'Delivered';
        await Promise.all([look(), stage(pkg.id, 'delivered')]);
        const paid = await many('SELECT 1 FROM payments WHERE order_id = $1', [(await bill(pkg.id))!['id']]);
        expect([(await bill(pkg.id))!['status'], paid.length]).toEqual(['paid', 1]);
      }
      expect(alarm).not.toHaveBeenCalled();
    });
  });

  describe('Yemeksepeti, every five minutes', () => {
    it.each(['pending', 'accepted'])('%s: a missed cancellation is asked about once more, then believed', async (status) => {
      const token = await ysOrder(status);
      const other = await ysOrder(status);
      platforms.ys.get(token)!.status = 'cancelled';
      await look();
      expect(await byNumber(token)).toMatchObject({ status: 'cancelled', reason_code: 'YS_CANCELLED' });
      expect(await byNumber(other)).toMatchObject({ status, cancel_requested_at: null });
      const [list, report] = platforms.sent.filter((s) => s.method === 'GET' && s.url.startsWith(YS_API));
      expect(list!.url).toBe(`${YS_API}/v2/chains/chain-1/orders/ids?status=cancelled&pastNumberOfHours=24&vendorId=${YS}`);
      expect(report!.url).toBe(`${YS_API}/v2/chains/chain-1/orders/${token}`);
      expect(platforms.logins).toBeLessThanOrEqual(1);
      // Known by now: only the list is read.
      platforms.reset();
      await look();
      expect(platforms.sent.filter((s) => s.url.startsWith(YS_API) && s.method === 'GET')).toHaveLength(1);
      expect(alarm).not.toHaveBeenCalled();
    });

    it('the list says cancelled, the report does not: nothing is thrown away', async () => {
      const token = await ysOrder('accepted');
      platforms.ys.get(token)!.status = 'cancelled';
      platforms.before = async (url) => {
        if (url.endsWith(token)) platforms.ys.get(token)!.status = 'accepted';
      };
      await look();
      expect(await byNumber(token)).toMatchObject({ status: 'accepted' });
    });

    it('the two keep contradicting each other: the order is not locked again every five minutes', async () => {
      const token = await ysOrder('accepted');
      const lists = async (): Promise<void> => {
        platforms.ys.get(token)!.status = 'cancelled';
        platforms.before = async (url) => {
          if (url.endsWith(token)) platforms.ys.get(token)!.status = 'accepted';
        };
        await look();
      };
      await lists();
      for (let i = 0; i < 2; i += 1) {
        await pool.query(`UPDATE platform_outbox SET next_attempt_at = now() WHERE tenant_id = $1 AND status = 'queued'`, [T]);
        await worker.workFor(T);
      }
      expect(await byNumber(token)).toMatchObject({ status: 'accepted', cancel_requested_at: null });
      await lists();
      expect(await byNumber(token)).toMatchObject({ status: 'accepted', cancel_requested_at: null });
      // An hour later it is worth asking once more.
      await pool.query('ALTER TABLE platform_outbox DISABLE TRIGGER platform_outbox_set_updated_at');
      await pool.query(`UPDATE platform_outbox SET updated_at = now() - interval '61 minutes' WHERE tenant_id = $1 AND kind = 'verify_cancel'`, [T]);
      await pool.query('ALTER TABLE platform_outbox ENABLE TRIGGER platform_outbox_set_updated_at');
      await lists();
      expect(await byNumber(token)).toMatchObject({ cancel_requested_at: expect.any(Date) as Date });
    });
  });
});
