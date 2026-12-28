/**
 * ADR-067 PR-5 — the list behind the counter screen, "Gördüm", and the shops of a restaurant.
 * REAL endpoints, REAL role; the platforms are the fake with a memory.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import type { Express } from 'express';
import type { Kysely } from 'kysely';
import { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createKysely, openPlatformBillTx, withTenant, type DB } from '@restoran-pos/db';
import {
  PlatformConnectionsResponseSchema,
  PlatformOrderBoardResponseSchema,
  type PlatformConnection,
  type PlatformOrderBoard,
  type UserRole,
} from '@restoran-pos/shared-types';
import { buildApp } from '../app';
import { signAccessToken } from '../auth/jwt';
import type { DeliveryConfig } from '../delivery/config';
import { PLATFORM_BILL_TEXTS } from '../delivery/texts';
import { createAppTenantPool } from './helpers/appTenantPool';
import { FakeDeliveryPlatforms, TGO_API, YS_API, YS_HOST } from './helpers/fakeDeliveryPlatforms';

const DATABASE_URL = process.env['DATABASE_URL'];
const describeDb = DATABASE_URL ? describe : describe.skip;
const SECRET = 'test-secret-min-32-chars-please-be-long-enough';

describeDb('screen of the platform orders (ADR-067 PR-5)', () => {
  let pool: Pool;
  let appPool: Pool;
  let db: Kysely<DB>;
  let app: Express;
  const platforms = new FakeDeliveryPlatforms();
  const A = randomUUID();
  const B = randomUUID();
  const users = new Map<string, string>();
  const seller = (): string => String(100_000 + Math.floor(Math.random() * 900_000_000));
  const config: DeliveryConfig = {
    yemeksepeti: { webhookSecrets: ['s'], callbackHosts: [YS_HOST], apiUrl: YS_API, username: 'pos', password: 'pw', chainCode: 'chain-1' },
    trendyolGo: { webhookSecrets: ['t'.repeat(40)], apiUrl: TGO_API, executorEmail: 'destek@example.com', credentialsKey: randomBytes(32) },
  };
  const build = (over: Partial<DeliveryConfig> | null = {}): Express =>
    buildApp({
      pool: appPool, db, accessSecret: SECRET, agentSecret: `agent-${SECRET}`, tenantId: A, webOrigin: 'http://localhost',
      delivery: { config: over === null ? null : { ...config, ...over }, fetch: platforms.fetch },
    });
  const as = (r: request.Test, role: UserRole = 'admin', tenant = A): request.Test =>
    r.set('authorization', `Bearer ${signAccessToken({ sub: users.get(`${tenant}${role}`)!, tenant_id: tenant, role }, SECRET)}`);
  const codeOf = (res: request.Response): [number, string | undefined] => [res.status, (res.body as { error?: { code?: string } }).error?.code];
  const many = async (sql: string, values: unknown[] = []): Promise<Array<Record<string, unknown>>> => (await pool.query(sql, values)).rows as Array<Record<string, unknown>>;

  beforeAll(async () => {
    pool = new Pool({ connectionString: DATABASE_URL, max: 2 });
    appPool = createAppTenantPool(DATABASE_URL ?? '');
    db = createKysely(appPool);
    app = build();
    for (const t of [A, B]) {
      const slug = `ps-${t.slice(0, 8)}`;
      await pool.query('INSERT INTO tenants (id, name, slug) VALUES ($1, $2, $2)', [t, slug]);
      await pool.query('INSERT INTO tenant_settings (tenant_id) VALUES ($1)', [t]);
      await pool.query(`INSERT INTO tenant_subscriptions (tenant_id, status, paid_until) VALUES ($1, 'active', now() + interval '30 days')`, [t]);
      for (const role of ['admin', 'cashier', 'waiter', 'kitchen']) {
        users.set(`${t}${role}`, randomUUID());
        await pool.query(`INSERT INTO users (id, tenant_id, email, username, password_hash, role) VALUES ($1, $2, $3, $4, 'x', $5)`, [
          users.get(`${t}${role}`), t, `${role}-${slug}@example.com`, `${role}-${slug}`, role,
        ]);
      }
    }
  });
  beforeEach(() => platforms.reset());
  afterAll(async () => {
    for (const table of [
      'print_jobs', 'payments', 'order_item_attributes', 'order_items', 'order_item_batches', 'orders', 'order_no_counters', 'platform_outbox', 'platform_orders',
      'platform_connections', 'agents', 'audit_logs', 'users', 'tenant_subscriptions', 'tenant_settings',
    ]) await pool.query(`DELETE FROM ${table} WHERE tenant_id = ANY($1)`, [[A, B]]);
    await pool.query('DELETE FROM tenants WHERE id = ANY($1)', [[A, B]]);
    await Promise.all([pool.end(), appPool.end()]);
  });

  describe('the list', () => {
    const SHOP = randomUUID();
    beforeAll(async () => {
      await pool.query(
        `INSERT INTO platform_connections (id, tenant_id, platform, external_vendor_id, status, verified_at) VALUES ($1, $2, 'yemeksepeti', $3, 'active', now())`,
        [SHOP, A, `list-${SHOP.slice(0, 8)}`],
      );
    });
    beforeEach(async () => {
      for (const t of ['print_jobs', 'order_item_attributes', 'order_items', 'orders', 'platform_outbox', 'platform_orders']) await pool.query(`DELETE FROM ${t} WHERE tenant_id = $1`, [A]);
    });
    async function put(status: string, over: Record<string, unknown> = {}): Promise<string> {
      const id = randomUUID();
      const columns = {
        id, tenant_id: A, connection_id: SHOP, external_id: randomUUID(), external_code: '42', delivery_mode: 'vendor', placed_at: new Date(), status,
        sale_total_cents: 10000, collect_cents: 10000, platform_due_cents: 0, collect_type: 'cash',
        items: JSON.stringify([{ kind: 'food', externalProductId: 'p', name: 'Pide', quantity: 2, unitPriceCents: 5000, note: 'az pişmiş', options: [{ kind: 'removed', name: 'Soğan', quantity: 1 }] }]),
        customer_name: 'Ayşe Örnek', customer_phone: '0555', delivery_address: 'Örnek Sokak 5', customer_note: 'zile basma', created_at: new Date(Date.now() - 60_000), ...over,
      };
      const names = Object.keys(columns);
      await pool.query(`INSERT INTO platform_orders (${names.join(', ')}) VALUES (${names.map((_, i) => `$${String(i + 1)}`).join(', ')})`, Object.values(columns));
      return id;
    }
    const board = async (role: UserRole = 'cashier'): Promise<PlatformOrderBoard> => {
      const res = await as(request(app).get('/platform-orders'), role);
      expect(res.status).toBe(200);
      // Strict on the way out as well: the screen reads exactly this.
      return PlatformOrderBoardResponseSchema.parse(res.body).data;
    };
    /** "Gördüm" on the warnings of this reading. */
    const acknowledge = async (read: PlatformOrderBoard, ids = read.alerts.map((a) => a.id)): Promise<void> => {
      const seen = read.alerts.filter((a) => ids.includes(a.id)).map(({ id, version }) => ({ id, version }));
      expect((await as(request(app).post('/platform-orders/acknowledge'), 'cashier').send({ seen })).status).toBe(204);
    };

    it('a waiting order with everything the cashier has to see', async () => {
      const id = await put('pending', { expires_at: new Date(Date.now() + 600_000) });
      const { connected, waiting, alerts } = await board();
      expect([connected, alerts]).toEqual([true, []]);
      expect(waiting).toHaveLength(1);
      expect(waiting[0]).toMatchObject({
        id, platform: 'yemeksepeti', code: '42', status: 'pending', collectCents: 10000, collectType: 'cash', needsCollectType: false, customerName: 'Ayşe Örnek',
        address: 'Örnek Sokak 5', note: 'zile basma', waitsBecause: null, cancelBeingChecked: false,
        items: [{ kind: 'food', name: 'Pide', quantity: 2, totalCents: 10000, note: 'az pişmiş', options: [{ kind: 'removed', name: 'Soğan', quantity: 1 }] }],
      });
    });

    it('says why the automatic acceptance left it to a person', async () => {
      await pool.query('UPDATE platform_connections SET auto_accept = true WHERE id = $1', [SHOP]);
      await put('pending');
      expect((await board()).waiting[0]?.waitsBecause).toBe('printer_offline');
      await pool.query('UPDATE platform_connections SET auto_accept = false WHERE id = $1', [SHOP]);
    });

    it('"Gördüm" closes what was on the screen; something new about the same order comes back', async () => {
      const id = await put('expired', { reason_code: 'NO_ANSWER' });
      await acknowledge(await board());
      expect((await board()).alerts).toEqual([]);
      await pool.query(`UPDATE platform_orders SET status = 'cancelled', reason_code = 'TGO_604' WHERE id = $1`, [id]);
      expect((await board()).alerts.map((a) => a.kind)).toEqual(['cancelled']);
    });

    it('a cancellation that had begun before the screen was read is never closed unseen', async () => {
      const id = await put('expired', { reason_code: 'NO_ANSWER' });
      const other = await pool.connect();
      try {
        // Its `updated_at` will be older than the reading, although nobody could see it then.
        await other.query('BEGIN');
        await other.query('SELECT now()');
        const read = await board();
        await other.query(`UPDATE platform_orders SET status = 'cancelled', reason_code = 'TGO_604' WHERE id = $1`, [id]);
        const pressed = acknowledge(read);
        await new Promise((r) => setTimeout(r, 50));
        await other.query('COMMIT');
        await pressed;
      } finally {
        other.release();
      }
      expect((await board()).alerts.map((a) => a.kind)).toEqual(['cancelled']);
    });

    it('a message that was given up after "Gördüm" is a new warning', async () => {
      const id = await put('accepted');
      const giveUp = (kind: string): Promise<unknown> =>
        pool.query(`INSERT INTO platform_outbox (tenant_id, platform_order_id, kind, status, last_error) VALUES ($1, $2, $3, 'failed', 'HTTP_503')`, [A, id, kind]);
      await giveUp('picked_up');
      const read = await board();
      expect(read.alerts.map((a) => [a.kind, a.also])).toEqual([['stage_failed', []]]);
      await acknowledge(read);
      expect((await board()).alerts).toEqual([]);
      await giveUp('cancel');
      expect((await board()).alerts.map((a) => [a.kind, a.also])).toEqual([['cancel_refused', ['stage_failed']]]);
    });

    it('a busy day: neither the order that waits nor the package to be called back is cut off', async () => {
      const [row] = await many('SELECT id FROM platform_connections WHERE id = $1', [SHOP]);
      await pool.query(
        `INSERT INTO platform_orders (tenant_id, connection_id, external_id, external_code, delivery_mode, placed_at, status, reason_code, sale_total_cents, collect_cents, platform_due_cents, items, created_at)
         SELECT $1, $2, 'old-' || g, g::text, 'vendor', now(), 'rejected', 'closed', 100, 0, 100, '[]', now() - interval '2 hours' FROM generate_series(1, 510) g`,
        [A, row!['id']],
      );
      const id = await put('pending', { created_at: new Date() });
      const onRoad = await put('accepting');
      await withTenant(db, A, (trx) => openPlatformBillTx(trx, { tenantId: A, platformOrderId: onRoad, actorUserId: null, actorName: null, texts: PLATFORM_BILL_TEXTS }));
      await pool.query(`UPDATE orders SET takeaway_stage = 'out_for_delivery' WHERE platform_order_id = $1`, [onRoad]);
      await pool.query('ALTER TABLE platform_orders DISABLE TRIGGER platform_orders_set_updated_at');
      await pool.query(`UPDATE platform_orders SET cancel_requested_at = now(), updated_at = now() - interval '2 days' WHERE id = $1`, [onRoad]);
      await pool.query('ALTER TABLE platform_orders ENABLE TRIGGER platform_orders_set_updated_at');
      const { waiting, alerts } = await board();
      expect([waiting.map((o) => o.id), alerts.map((a) => [a.id, a.kind])]).toEqual([[id], [[onRoad, 'cancelled_on_road']]]);
    });

    it('cancelled on the road: stays, also after a day and after "Gördüm", until a manager has closed it', async () => {
      const id = await put('accepting');
      await withTenant(db, A, (trx) => openPlatformBillTx(trx, { tenantId: A, platformOrderId: id, actorUserId: null, actorName: null, texts: PLATFORM_BILL_TEXTS }));
      await pool.query(`UPDATE orders SET takeaway_stage = 'out_for_delivery' WHERE platform_order_id = $1`, [id]);
      await pool.query('UPDATE platform_orders SET cancel_requested_at = now() WHERE id = $1', [id]);
      await pool.query('ALTER TABLE platform_orders DISABLE TRIGGER platform_orders_set_updated_at');
      await pool.query(`UPDATE platform_orders SET updated_at = now() - interval '3 days' WHERE id = $1`, [id]);
      await pool.query('ALTER TABLE platform_orders ENABLE TRIGGER platform_orders_set_updated_at');
      await acknowledge(await board());
      expect((await board()).alerts).toMatchObject([{ id, kind: 'cancelled_on_road', hadBill: true }]);
      expect((await as(request(app).post(`/platform-orders/${id}/close-on-road`), 'admin')).status).toBe(202);
      expect((await board()).alerts).toEqual([]);
    });

    it('old and finished: gone after a day', async () => {
      const id = await put('expired', { reason_code: 'NO_ANSWER' });
      await pool.query('ALTER TABLE platform_orders DISABLE TRIGGER platform_orders_set_updated_at');
      await pool.query(`UPDATE platform_orders SET updated_at = now() - interval '25 hours' WHERE id = $1`, [id]);
      await pool.query('ALTER TABLE platform_orders ENABLE TRIGGER platform_orders_set_updated_at');
      expect((await board()).alerts).toEqual([]);
    });

    it('waiter, kitchen and another business see nothing of it; a closed door is a 404', async () => {
      const id = await put('expired', { reason_code: 'NO_ANSWER' });
      for (const role of ['waiter', 'kitchen'] as const) {
        expect((await as(request(app).get('/platform-orders'), role)).status).toBe(403);
        expect((await as(request(app).post('/platform-orders/acknowledge'), role).send({ seen: [{ id, version: 'a'.repeat(32) }] })).status).toBe(403);
      }
      const other = await as(request(app).get('/platform-orders'), 'admin', B);
      expect(other.body).toMatchObject({ data: { connected: false, waiting: [], alerts: [] } });
      const seen = (await board()).alerts.map((a) => ({ id: a.id, version: a.version }));
      await as(request(app).post('/platform-orders/acknowledge'), 'admin', B).send({ seen });
      expect((await board()).alerts).toHaveLength(1);
      expect((await as(request(build(null)).get('/platform-orders'))).status).toBe(404);
      expect((await as(request(build(null)).get('/platform-connections'))).status).toBe(404);
    });

    it('the list of open packages names the platform and what it takes as a reason to cancel', async () => {
      const id = await put('accepting');
      await withTenant(db, A, (trx) => openPlatformBillTx(trx, { tenantId: A, platformOrderId: id, actorUserId: null, actorName: null, texts: PLATFORM_BILL_TEXTS }));
      const res = await as(request(app).get('/orders?type=takeaway&status=open'), 'cashier');
      expect((res.body as { data: unknown[] }).data).toMatchObject([
        { customerName: 'Yemeksepeti 42', customerId: null, platform: { orderId: id, cancelReasons: ['bad_weather', 'card_reader_broken', 'late'] } },
      ]);
    });
  });

  describe('the shops', () => {
    // The limit of typed keys is per server; every test gets its own.
    beforeEach(() => {
      app = build();
    });
    const list = async (tenant = A): Promise<PlatformConnection[]> =>
      PlatformConnectionsResponseSchema.parse((await as(request(app).get('/platform-connections'), 'admin', tenant)).body).data.connections;
    const connect = (body: object, tenant = A, role: UserRole = 'admin'): request.Test => as(request(app).post('/platform-connections/trendyol-go'), role, tenant).send(body);
    const typed = (s: string, over: object = {}): object => ({ supplierId: s, apiKey: `key-${s}`, apiSecret: 'gizli-anahtar', ...over });
    const idOf = (res: request.Response): string => (res.body as { data: { connection: { id: string } } }).data.connection.id;

    it('Trendyol Go: read with the key first, then written, proved and switched off', async () => {
      const s = seller();
      platforms.stores.set(s, [{ id: 7, name: 'Merkez' }]);
      const res = await connect(typed(s));
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ data: { kind: 'connected', connection: { platform: 'trendyol_go', supplierId: s, vendorId: '7', status: 'off', verified: true, autoAccept: false } } });
      expect(JSON.stringify([res.body, await list()])).not.toMatch(/gizli|key-/);
      const [row] = await many('SELECT credentials_sealed FROM platform_connections WHERE id = $1', [idOf(res)]);
      expect(row?.['credentials_sealed']).toMatch(/^v1\./);
      const audits = await many(`SELECT payload FROM audit_logs WHERE entity_id = $1`, [idOf(res)]);
      expect(audits).toEqual([{ payload: { connection_id: idOf(res), platform: 'trendyol_go' } }]);
    });

    it('more than one shop, also on a second page: the screen asks which', async () => {
      const s = seller();
      platforms.stores.set(s, Array.from({ length: 60 }, (_, i) => ({ id: i + 1, name: `Şube ${String(i + 1)}` })));
      const res = await connect(typed(s));
      expect(res.status).toBe(200);
      expect((res.body as { data: { kind: string; stores: unknown[] } }).data).toMatchObject({ kind: 'choose' });
      expect((res.body as { data: { stores: unknown[] } }).data.stores).toHaveLength(60);
      expect((await list()).filter((c) => c.supplierId === s)).toHaveLength(0);
      expect((await connect(typed(s, { storeId: '55' }))).status).toBe(201);
    });

    it.each([
      ['a wrong key', (s: string) => typed(s, { apiKey: 'key-1' }), [409, 'DELIVERY_KEY_REFUSED']],
      ['the shop of somebody else', (s: string) => typed(s, { storeId: '999' }), [409, 'DELIVERY_STORE_NOT_FOUND']],
      ['letters for a number', () => typed('../1'), [400, 'VALIDATION_ERROR']],
    ])('%s: nothing is written', async (_n, body, expected) => {
      const s = seller();
      platforms.stores.set(s, [{ id: 7, name: 'Merkez' }]);
      const before = (await list()).length;
      expect(codeOf(await connect(body(s)))).toEqual(expected);
      expect(await list()).toHaveLength(before);
    });

    it('the platform does not answer: said so, not "wrong key"', async () => {
      platforms.fail = [{ at: '/store/meal/', how: 'lost' }];
      expect(codeOf(await connect(typed(seller())))).toEqual([503, 'DELIVERY_PLATFORM_UNREACHABLE']);
    });

    it('a shop belongs to one restaurant; the second one is not told whose it is', async () => {
      const s = seller();
      platforms.stores.set(s, [{ id: 7, name: 'Merkez' }]);
      expect((await connect(typed(s))).status).toBe(201);
      const again = await connect(typed(s));
      const other = await connect(typed(s), B);
      expect([codeOf(again), codeOf(other)]).toEqual([[409, 'DELIVERY_SHOP_UNAVAILABLE'], [409, 'DELIVERY_SHOP_UNAVAILABLE']]);
      expect(other.body).toEqual(again.body);
      expect(await list(B)).toHaveLength(0);
    });

    it('Yemeksepeti: waits for the platform; cannot be switched on and cannot prove itself', async () => {
      const vendorId = `v-${randomUUID().slice(0, 8)}`;
      const res = await as(request(app).post('/platform-connections/yemeksepeti')).send({ vendorId: `${vendorId}x` });
      const id = idOf(res);
      const patch = (body: object): request.Test => as(request(app).patch(`/platform-connections/${id}`)).send(body);
      expect(codeOf(await patch({ status: 'active' }))).toEqual([409, 'DELIVERY_NOT_VERIFIED']);
      expect((await patch({ vendorId })).status).toBe(200); // a typing mistake
      await expect(withTenant(db, A, (trx) => trx.updateTable('platform_connections').set({ verified_at: new Date() }).where('id', '=', id).execute())).rejects.toThrow(/permission denied/);
      const { rows: proved } = await appPoolQuery(`SELECT delivery_connection_prove($1) AS ok`, [id]);
      expect(proved).toEqual([{ ok: false }]);
      await expect(appPoolQuery(`SELECT delivery_connection_confirm($1, $2)`, [id, vendorId])).rejects.toThrow(/permission denied/);

      // The product owner, by hand (deploy.md §22).
      expect(await many('SELECT delivery_connection_confirm($1, $2) AS ok', [id, 'the-code-before'])).toEqual([{ ok: false }]);
      expect(await many('SELECT delivery_connection_confirm($1, $2) AS ok', [id, vendorId])).toEqual([{ ok: true }]);
      expect((await patch({ status: 'active' })).status).toBe(200);
      expect(codeOf(await patch({ vendorId: 'another-shop' }))).toEqual([409, 'DELIVERY_SHOP_FIXED']);
      await expect(pool.query(`UPDATE platform_connections SET external_vendor_id = 'x' WHERE id = $1`, [id])).rejects.toThrow(/değişmez/);
    });
    /** As the application, inside the business A. */
    async function appPoolQuery(sql: string, values: unknown[]): Promise<{ rows: unknown[] }> {
      const client = await appPool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [A]);
        return await client.query(sql, values);
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    }

    it('a new key has to open the same shop', async () => {
      const s = seller();
      platforms.stores.set(s, [{ id: 7, name: 'Merkez' }]);
      const id = idOf(await connect(typed(s)));
      const sealed = async (): Promise<unknown> => (await many('SELECT credentials_sealed FROM platform_connections WHERE id = $1', [id]))[0]?.['credentials_sealed'];
      const before = await sealed();
      const change = (apiKey: string): request.Test => as(request(app).put(`/platform-connections/${id}/credentials`)).send({ apiKey, apiSecret: 'yeni' });
      expect(codeOf(await change('key-1'))).toEqual([409, 'DELIVERY_KEY_REFUSED']);
      platforms.stores.set(s, [{ id: 8, name: 'Başka' }]);
      expect(codeOf(await change(`key-${s}`))).toEqual([409, 'DELIVERY_STORE_NOT_FOUND']);
      expect(await sealed()).toBe(before);
      platforms.stores.set(s, [{ id: 7, name: 'Merkez' }]);
      expect((await change(`key-${s}`)).status).toBe(200);
      expect(await sealed()).not.toBe(before);
    });

    it('automatic acceptance: the admin switches it on, the cashier may only stop it (K14)', async () => {
      const s = seller();
      platforms.stores.set(s, [{ id: 7, name: 'Merkez' }]);
      const id = idOf(await connect(typed(s)));
      expect((await as(request(app).patch(`/platform-connections/${id}`), 'cashier').send({ autoAccept: true })).status).toBe(403);
      const on = await as(request(app).patch(`/platform-connections/${id}`)).send({ autoAccept: true, autoAcceptPrepMinutes: 45 });
      expect(on.body).toMatchObject({ data: { connection: { autoAccept: true, autoAcceptPrepMinutes: 45 } } });
      expect((await as(request(app).post(`/platform-connections/${id}/stop-auto-accept`), 'waiter')).status).toBe(403);
      expect((await as(request(app).post(`/platform-connections/${id}/stop-auto-accept`), 'admin', B)).status).toBe(404);
      for (let i = 0; i < 2; i += 1) expect((await as(request(app).post(`/platform-connections/${id}/stop-auto-accept`), 'cashier')).status).toBe(204);
      expect((await list()).find((c) => c.id === id)).toMatchObject({ autoAccept: false, autoAcceptPrepMinutes: 45 });
      const written = await many(`SELECT payload->>'auto_accept' AS on, actor_user_id FROM audit_logs WHERE entity_id = $1 AND event_type = 'platform_connection.auto_accept_changed' ORDER BY created_at`, [id]);
      expect(written).toEqual([{ on: 'true', actor_user_id: users.get(`${A}admin`) }, { on: 'false', actor_user_id: users.get(`${A}cashier`) }]);
    });

    it('only the admin sees them; ten keys a minute, then a pause', async () => {
      for (const role of ['cashier', 'waiter', 'kitchen'] as const) expect((await as(request(app).get('/platform-connections'), role)).status).toBe(403);
      const fresh = build();
      const statuses: number[] = [];
      for (let i = 0; i < 11; i += 1) statuses.push((await as(request(fresh).post('/platform-connections/trendyol-go')).send(typed(seller(), { apiKey: 'x' }))).status);
      expect(statuses).toEqual([...Array<number>(10).fill(409), 429]);
    });

    it('a platform this server does not know cannot be connected', async () => {
      const res = await as(request(build({ trendyolGo: null })).get('/platform-connections'));
      expect((res.body as { data: { available: string[] } }).data.available).toEqual(['yemeksepeti']);
      expect((await as(request(build({ trendyolGo: null })).post('/platform-connections/trendyol-go')).send(typed(seller()))).status).toBe(404);
    });
  });
});
