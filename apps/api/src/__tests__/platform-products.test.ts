/**
 * ADR-067 PR-8 — which product of ours a platform product is (K10), and forgetting one guest
 * before the 30 days are over (K9). REAL endpoints, REAL role.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import type { Express } from 'express';
import type { Kysely } from 'kysely';
import { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createKysely, openPlatformBillTx, withTenant, type DB } from '@restoran-pos/db';
import { PlatformContactsResponseSchema, PlatformProductsResponseSchema, type PlatformContact, type PlatformProduct, type UserRole } from '@restoran-pos/shared-types';
import { buildApp } from '../app';
import { signAccessToken } from '../auth/jwt';
import { PLATFORM_BILL_TEXTS } from '../delivery/texts';
import { subscriptionCache } from '../subscriptions/cache';
import { createAppTenantPool } from './helpers/appTenantPool';
import { TGO_API } from './helpers/fakeDeliveryPlatforms';

const DATABASE_URL = process.env['DATABASE_URL'];
const describeDb = DATABASE_URL ? describe : describe.skip;
const SECRET = 'test-secret-min-32-chars-please-be-long-enough';

describeDb('products and guests of the delivery platforms (ADR-067 PR-8)', () => {
  let pool: Pool;
  let appPool: Pool;
  let db: Kysely<DB>;
  let app: Express;
  const [A, B, SHOP_A, SHOP_B, PIDE, TAM, AYRAN, GONE, FOREIGN] = Array.from({ length: 9 }, () => randomUUID()) as [string, string, string, string, string, string, string, string, string];
  const users = new Map<string, string>();
  const as = (r: request.Test, role: UserRole = 'admin', tenant = A): request.Test =>
    r.set('authorization', `Bearer ${signAccessToken({ sub: users.get(`${tenant}${role}`)!, tenant_id: tenant, role }, SECRET)}`);
  const codeOf = (res: request.Response): [number, string | undefined] => [res.status, (res.body as { error?: { code?: string } }).error?.code];
  const many = async (sql: string, values: unknown[] = []): Promise<Array<Record<string, unknown>>> => (await pool.query(sql, values)).rows as Array<Record<string, unknown>>;
  const food = (externalProductId: string | null, name: string, quantity = 1): object => ({ kind: 'food', externalProductId, name, quantity, unitPriceCents: 10000 / quantity, note: 'zile basma', options: [] });

  async function order(over: Record<string, unknown> = {}): Promise<string> {
    const id = randomUUID();
    const columns = {
      id, tenant_id: A, connection_id: SHOP_A, external_id: id, external_code: `${id.slice(0, 6)}`, delivery_mode: 'vendor', placed_at: new Date(), status: 'accepting',
      sale_total_cents: 10000, collect_cents: 0, platform_due_cents: 10000, items: JSON.stringify([food('p-1', 'KIYMALI PİDE')]),
      customer_name: 'Ayşe Örnek', customer_phone: '0555', delivery_address: 'Örnek Sokak 5', customer_note: 'acele', ...over,
    };
    const names = Object.keys(columns);
    await pool.query(`INSERT INTO platform_orders (${names.join(', ')}) VALUES (${names.map((_, i) => `$${String(i + 1)}`).join(', ')})`, Object.values(columns));
    return id;
  }
  const openBill = (id: string): Promise<{ orderId: string } | null> =>
    withTenant(db, A, (trx) => openPlatformBillTx(trx, { tenantId: A, platformOrderId: id, actorUserId: null, actorName: null, texts: PLATFORM_BILL_TEXTS }));
  const products = async (shop = SHOP_A): Promise<PlatformProduct[]> => {
    const res = await as(request(app).get(`/platform-connections/${shop}/products`));
    expect(res.status).toBe(200);
    return PlatformProductsResponseSchema.parse(res.body).data.products;
  };
  const link = (externalProductId: string, to: { productId: string; variantId: string | null } | null, shop = SHOP_A): request.Test =>
    as(request(app).put(`/platform-connections/${shop}/product-link`)).send({ externalProductId, link: to });

  beforeAll(async () => {
    pool = new Pool({ connectionString: DATABASE_URL, max: 2 });
    appPool = createAppTenantPool(DATABASE_URL ?? '');
    db = createKysely(appPool);
    app = buildApp({
      pool: appPool, db, accessSecret: SECRET, agentSecret: `agent-${SECRET}`, tenantId: A, webOrigin: 'http://localhost',
      delivery: {
        config: { yemeksepeti: null, trendyolGo: { webhookSecrets: ['t'.repeat(40)], apiUrl: TGO_API, executorEmail: 'destek@example.com', credentialsKey: randomBytes(32) } },
      },
    });
    for (const [t, shop] of [[A, SHOP_A], [B, SHOP_B]] as const) {
      const slug = `pp-${t.slice(0, 8)}`;
      await pool.query('INSERT INTO tenants (id, name, slug) VALUES ($1, $2, $2)', [t, slug]);
      await pool.query('INSERT INTO tenant_settings (tenant_id) VALUES ($1)', [t]);
      await pool.query(`INSERT INTO tenant_subscriptions (tenant_id, status, paid_until) VALUES ($1, 'active', now() + interval '30 days')`, [t]);
      for (const role of ['admin', 'cashier', 'waiter', 'kitchen']) {
        users.set(`${t}${role}`, randomUUID());
        await pool.query(`INSERT INTO users (id, tenant_id, email, username, password_hash, role) VALUES ($1, $2, $3, $4, 'x', $5)`, [
          users.get(`${t}${role}`), t, `${role}-${slug}@example.com`, `${role}-${slug}`, role,
        ]);
      }
      await pool.query(`INSERT INTO platform_connections (id, tenant_id, platform, external_vendor_id, status, verified_at) VALUES ($1, $2, 'yemeksepeti', $3, 'active', now())`, [shop, t, slug]);
      const category = randomUUID();
      await pool.query(`INSERT INTO categories (id, tenant_id, name, kitchen_print) VALUES ($1, $2, 'Pideler', true)`, [category, t]);
      const own = t === A ? [[PIDE, 'Kıymalı Pide'], [AYRAN, 'Ayran'], [GONE, 'Eski Ürün']] : [[FOREIGN, 'Başkasının Pidesi']];
      for (const [id, name] of own) await pool.query('INSERT INTO products (id, tenant_id, category_id, name, price_cents) VALUES ($1, $2, $3, $4, 9000)', [id, t, category, name]);
    }
    await pool.query(`INSERT INTO product_variants (id, tenant_id, product_id, name, price_delta_cents) VALUES ($1, $2, $3, 'Tam', 0)`, [TAM, A, PIDE]);
    await pool.query('UPDATE products SET deleted_at = now() WHERE id = $1', [GONE]);
  });
  beforeEach(async () => {
    for (const t of ['print_jobs', 'order_item_attributes', 'order_items', 'orders', 'platform_outbox', 'platform_orders', 'platform_product_links', 'audit_logs']) {
      await pool.query(`DELETE FROM ${t} WHERE tenant_id = ANY($1)`, [[A, B]]);
    }
  });
  afterAll(async () => {
    for (const table of [
      'print_jobs', 'order_item_attributes', 'order_items', 'order_item_batches', 'orders', 'order_no_counters', 'platform_outbox', 'platform_orders', 'platform_product_links',
      'platform_connections', 'product_variants', 'products', 'categories', 'audit_logs', 'users', 'tenant_subscriptions', 'tenant_settings',
    ]) await pool.query(`DELETE FROM ${table} WHERE tenant_id = ANY($1)`, [[A, B]]);
    await pool.query('DELETE FROM tenants WHERE id = ANY($1)', [[A, B]]);
    await Promise.all([pool.end(), appPool.end()]);
  });

  describe('products (K10)', () => {
    it('fills itself from the orders of the last 30 days, the most ordered first, under the latest name', async () => {
      await order({ items: JSON.stringify([food('p-1', 'Eski Ad'), food('p-2', 'Ayran', 2)]), created_at: new Date(Date.now() - 86_400_000) });
      await order({ items: JSON.stringify([food('p-1', 'KIYMALI PİDE', 4), { kind: 'fee', externalProductId: null, name: null, quantity: 1, unitPriceCents: 0, note: null, options: [] }, food(null, 'Kodu olmayan')]) });
      await order({ items: JSON.stringify([food('p-old', 'Geçen Ayın Ürünü')]), created_at: new Date(Date.now() - 31 * 86_400_000) });
      expect(await products()).toEqual([
        { externalProductId: 'p-1', name: 'KIYMALI PİDE', quantity: 5, link: null },
        { externalProductId: 'p-2', name: 'Ayran', quantity: 2, link: null },
      ]);
    });

    it('linked: the next order carries our product and portion; taken away: the platform name again', async () => {
      await order({ status: 'expired' });
      expect((await link('p-1', { productId: PIDE, variantId: TAM })).status).toBe(204);
      expect((await products())[0]!.link).toEqual({ productId: PIDE, productName: 'Kıymalı Pide', variantId: TAM, variantName: 'Tam' });
      const itemOf = async (): Promise<Record<string, unknown>> => {
        const bill = await openBill(await order());
        return (await many('SELECT product_id, product_name, variant_name_snapshot, unit_price_cents FROM order_items WHERE order_id = $1', [bill!.orderId]))[0]!;
      };
      // The price stays the one the guest agreed to.
      expect(await itemOf()).toEqual({ product_id: PIDE, product_name: 'Kıymalı Pide', variant_name_snapshot: 'Tam', unit_price_cents: 10000 });

      expect((await link('p-1', { productId: AYRAN, variantId: null })).status).toBe(204);
      expect(await itemOf()).toMatchObject({ product_id: AYRAN, variant_name_snapshot: null });

      expect((await link('p-1', null)).status).toBe(204);
      expect(await itemOf()).toMatchObject({ product_id: null, product_name: 'KIYMALI PİDE' });
      // Written once per change, not once per press.
      expect((await link('p-1', null)).status).toBe(204);
      const said = await many(`SELECT actor_user_id, payload FROM audit_logs WHERE tenant_id = $1 AND event_type = 'platform_product_link.changed' ORDER BY created_at`, [A]);
      const base = { connection_id: SHOP_A, platform: 'yemeksepeti', external_product_id: 'p-1' };
      expect(said).toEqual([
        { actor_user_id: users.get(`${A}admin`), payload: { ...base, product_id: PIDE, variant_id: TAM } },
        { actor_user_id: users.get(`${A}admin`), payload: { ...base, product_id: AYRAN, variant_id: null } },
        { actor_user_id: users.get(`${A}admin`), payload: { ...base, product_id: null, variant_id: null } },
      ]);
    });

    it('the portion was deleted from the menu: the platform name again, on the screen and in the kitchen', async () => {
      const half = randomUUID();
      await pool.query(`INSERT INTO product_variants (id, tenant_id, product_id, name, price_delta_cents) VALUES ($1, $2, $3, 'Yarım', 0)`, [half, A, PIDE]);
      await link('p-1', { productId: PIDE, variantId: half });
      await pool.query('UPDATE product_variants SET deleted_at = now() WHERE id = $1', [half]);
      const bill = await openBill(await order());
      expect(await many('SELECT product_id, product_name, variant_name_snapshot, kitchen_override FROM order_items WHERE order_id = $1', [bill!.orderId])).toEqual([
        { product_id: null, product_name: 'KIYMALI PİDE', variant_name_snapshot: null, kitchen_override: true },
      ]);
      expect((await products())[0]).toMatchObject({ externalProductId: 'p-1', link: null });
    });

    it('the same choice again changes nothing', async () => {
      await link('p-1', { productId: PIDE, variantId: TAM });
      await link('p-1', { productId: PIDE, variantId: TAM });
      expect(await many(`SELECT 1 FROM audit_logs WHERE tenant_id = $1 AND event_type = 'platform_product_link.changed'`, [A])).toHaveLength(1);
      // Linked, but not ordered lately: still there to be changed.
      expect(await products()).toEqual([{ externalProductId: 'p-1', name: null, quantity: 0, link: { productId: PIDE, productName: 'Kıymalı Pide', variantId: TAM, variantName: 'Tam' } }]);
    });

    it('refused: a deleted product, a portion of another product, another business, any other role', async () => {
      const cases: Array<[string, string | null]> = [[GONE, null], [AYRAN, TAM], [FOREIGN, null], [PIDE, randomUUID()], [randomUUID(), null]];
      for (const [productId, variantId] of cases) expect(codeOf(await link('p-1', { productId, variantId }))).toEqual([404, 'DELIVERY_PRODUCT_NOT_FOUND']);
      expect(codeOf(await link('p-1', { productId: PIDE, variantId: null }, SHOP_B))).toEqual([404, 'DELIVERY_CONNECTION_NOT_FOUND']);
      expect(codeOf(await as(request(app).get(`/platform-connections/${SHOP_B}/products`)))).toEqual([404, 'DELIVERY_CONNECTION_NOT_FOUND']);
      expect((await as(request(app).put(`/platform-connections/${SHOP_A}/product-link`)).send({ externalProductId: 'p-1' })).status).toBe(400);
      for (const role of ['cashier', 'waiter', 'kitchen'] as const) {
        expect((await as(request(app).get(`/platform-connections/${SHOP_A}/products`), role)).status).toBe(403);
        expect((await as(request(app).put(`/platform-connections/${SHOP_A}/product-link`), role).send({ externalProductId: 'p-1', link: null })).status).toBe(403);
      }
      expect(await many('SELECT 1 FROM platform_product_links WHERE tenant_id = ANY($1)', [[A, B]])).toHaveLength(0);
    });
  });

  describe('one guest forgotten early (K9)', () => {
    const find = async (code: string): Promise<PlatformContact[]> => {
      const res = await as(request(app).get('/platform-orders/contacts').query({ code }));
      expect(res.status).toBe(200);
      return PlatformContactsResponseSchema.parse(res.body).data.orders;
    };
    const erase = (id: string, role: UserRole = 'admin', tenant = A): request.Test => as(request(app).post(`/platform-orders/${id}/erase-contact`), role, tenant);
    const read = async (id: string): Promise<Record<string, unknown>> => (await many('SELECT * FROM platform_orders WHERE id = $1', [id]))[0]!;

    it('found by the short code or the long one, in any spelling; nothing near it', async () => {
      const id = await order({ external_code: '42 (N0s1-w0k1)', status: 'rejected' });
      await order({ external_code: '421 (n0s1-w0k2)', status: 'rejected' });
      for (const code of ['42', 'n0s1-W0K1', '42 (n0s1-w0k1)', ' 42 ']) expect((await find(code)).map((o) => o.id)).toEqual([id]);
      expect((await find('42'))[0]).toMatchObject({ platform: 'yemeksepeti', code: '42 (N0s1-w0k1)', saleTotalCents: 10000, customerName: 'Ayşe Örnek', isOpen: false });
      expect(await find('4')).toEqual([]);
      expect(await find('%')).toEqual([]);
    });

    it('everything personal goes, the printed copies too; the sale stays; pressed twice is once', async () => {
      const id = await order({ external_code: '43' });
      const { orderId } = (await openBill(id))!;
      const job = (status: string, bill: string): Promise<unknown> =>
        pool.query(`INSERT INTO print_jobs (id, tenant_id, status, payload) VALUES (gen_random_uuid(), $1, $2, $3)`, [A, status, JSON.stringify({ kind: 'bill', bytesBase64: 'QXnFn2U=', meta: { orderId: bill } })]);
      await job('success', orderId);
      await job('success', randomUUID());

      // On its way: the courier needs the address.
      expect((await find('43'))[0]!.isOpen).toBe(true);
      expect(codeOf(await erase(id))).toEqual([409, 'PLATFORM_ORDER_STILL_OPEN']);
      expect(await read(id)).toMatchObject({ customer_name: 'Ayşe Örnek' });

      await pool.query(`UPDATE orders SET status = 'paid', takeaway_stage = 'delivered' WHERE id = $1`, [orderId]);
      expect((await erase(id)).status).toBe(204);
      expect((await erase(id)).status).toBe(204);
      const after = await read(id);
      expect(after).toMatchObject({ customer_name: null, customer_phone: null, delivery_address: null, customer_note: null, sale_total_cents: 10000, contact_purged_at: expect.any(Date) as Date });
      expect(JSON.stringify(after)).not.toMatch(/Ayşe|0555|Sokak|zile|acele/);
      expect((await many(`SELECT payload->'meta'->>'orderId' AS o FROM print_jobs WHERE tenant_id = $1`, [A])).filter((j) => j['o'] === orderId)).toEqual([]);
      expect(await many('SELECT 1 FROM print_jobs WHERE tenant_id = $1', [A])).toHaveLength(1);
      expect(await many('SELECT status, total_cents FROM orders WHERE id = $1', [orderId])).toEqual([{ status: 'paid', total_cents: 10000 }]);
      expect(await find('43')).toEqual([]);
      expect(await many(`SELECT actor_user_id, payload FROM audit_logs WHERE tenant_id = $1 AND event_type = 'platform_order.contact_erased'`, [A])).toEqual([
        { actor_user_id: users.get(`${A}admin`), payload: { platform_order_id: id, platform: 'yemeksepeti' } },
      ]);
    });

    it('a slip that waits is not printed any more; one that is being printed: not yet', async () => {
      const id = await order({ external_code: '45' });
      const { orderId } = (await openBill(id))!;
      await pool.query(`UPDATE orders SET status = 'paid', takeaway_stage = 'delivered' WHERE id = $1`, [orderId]);
      for (const status of ['queued', 'retry', 'printing']) {
        await pool.query(`INSERT INTO print_jobs (id, tenant_id, status, payload) VALUES (gen_random_uuid(), $1, $2, $3)`, [A, status, JSON.stringify({ kind: 'bill', bytesBase64: 'QXnFn2U=', meta: { orderId } })]);
      }
      expect(codeOf(await erase(id))).toEqual([409, 'PLATFORM_SLIP_PRINTING']);
      expect(await read(id)).toMatchObject({ customer_name: 'Ayşe Örnek' });
      await pool.query(`UPDATE print_jobs SET status = 'success' WHERE tenant_id = $1 AND status = 'printing'`, [A]);
      expect((await erase(id)).status).toBe(204);
      expect(await many('SELECT 1 FROM print_jobs WHERE tenant_id = $1', [A])).toHaveLength(0);
    });

    it('a printer takes the slip at the same moment: refused, nothing is half erased (Codex, #1035)', async () => {
      const id = await order({ external_code: '50' });
      const { orderId } = (await openBill(id))!;
      await pool.query(`UPDATE orders SET status = 'paid', takeaway_stage = 'delivered' WHERE id = $1`, [orderId]);
      const job = randomUUID();
      await pool.query(`INSERT INTO print_jobs (id, tenant_id, status, payload) VALUES ($1, $2, 'queued', $3)`, [job, A, JSON.stringify({ kind: 'bill', bytesBase64: 'QXnFn2U=', meta: { orderId } })]);
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`UPDATE print_jobs SET status = 'printing' WHERE id = $1`, [job]);
        const pending = erase(id).then((r) => r);
        await new Promise((r) => setTimeout(r, 300));
        await client.query('COMMIT');
        expect(codeOf(await pending)).toEqual([409, 'PLATFORM_SLIP_PRINTING']);
      } finally {
        client.release();
      }
      expect(await read(id)).toMatchObject({ customer_name: 'Ayşe Örnek' });
    });

    it('accepted while the erasure waits for the row: the open package keeps its address', async () => {
      const id = await order({ external_code: '46', status: 'expired' });
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`UPDATE platform_orders SET status = 'accepted' WHERE id = $1`, [id]);
        const pending = erase(id).then((r) => r);
        await new Promise((r) => setTimeout(r, 300));
        await client.query(
          `INSERT INTO orders (id, tenant_id, order_type, status, order_no, takeaway_stage, channel, platform_order_id) VALUES (gen_random_uuid(), $1, 'takeaway', 'open', 9046, 'preparing', 'yemeksepeti', $2)`,
          [A, id],
        );
        await client.query('COMMIT');
        expect(codeOf(await pending)).toEqual([409, 'PLATFORM_ORDER_STILL_OPEN']);
      } finally {
        client.release();
      }
      expect(await read(id)).toMatchObject({ customer_name: 'Ayşe Örnek' });
    });

    it('erasing hides no news: a cancellation after it still warns; an old warning does not come back', async () => {
      const shown = async (): Promise<string[]> =>
        ((await as(request(app).get('/platform-orders'))).body as { data: { alerts: Array<{ id: string }> } }).data.alerts.map((a) => a.id);
      const old = await order({ external_code: '47', status: 'expired', reason_code: 'NO_ANSWER', created_at: new Date(Date.now() - 5 * 86_400_000), updated_at: new Date(Date.now() - 5 * 86_400_000) });
      expect(await shown()).toEqual([]);
      expect((await erase(old)).status).toBe(204);
      expect(await shown()).toEqual([]);

      const id = await order({ external_code: '48', created_at: new Date(Date.now() - 3 * 86_400_000) });
      const { orderId } = (await openBill(id))!;
      await pool.query(`UPDATE orders SET status = 'paid', takeaway_stage = 'delivered' WHERE id = $1`, [orderId]);
      expect((await erase(id)).status).toBe(204);
      await pool.query('UPDATE platform_orders SET cancel_requested_at = now() WHERE id = $1', [id]);
      expect(await shown()).toEqual([id]);
    });

    it('a locked business can still do it: the law does not wait for the payment', async () => {
      const id = await order({ external_code: '49', status: 'expired' });
      subscriptionCache.markLocked(A);
      try {
        // It is locked: any other write is refused.
        expect(codeOf(await link('p-1', null))).toEqual([403, 'SUBSCRIPTION_LOCKED']);
        expect((await find('49')).map((o) => o.id)).toEqual([id]);
        expect((await erase(id)).status).toBe(204);
      } finally {
        subscriptionCache.reset();
      }
    });

    it('only the admin, only the own business', async () => {
      const id = await order({ external_code: '44', status: 'expired' });
      for (const role of ['cashier', 'waiter', 'kitchen'] as const) {
        expect((await erase(id, role)).status).toBe(403);
        expect((await as(request(app).get('/platform-orders/contacts').query({ code: '44' }), role)).status).toBe(403);
      }
      expect(codeOf(await erase(id, 'admin', B))).toEqual([404, 'PLATFORM_ORDER_NOT_FOUND']);
      expect((await as(request(app).get('/platform-orders/contacts').query({ code: '44' }), 'admin', B)).body).toEqual({ data: { orders: [] } });
      expect(await read(id)).toMatchObject({ customer_name: 'Ayşe Örnek' });
    });
  });
});
