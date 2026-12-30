/**
 * ADR-067 PR-1 — the tables of the delivery platforms (mig 092, 093) under the REAL role
 * ([[feedback_rls_test_harness_app_tenant_role]]): fixtures through the superuser pool,
 * everything else as `app_tenant`.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool, type PoolClient } from 'pg';
import { createAppTenantPool } from './helpers/appTenantPool';

const DATABASE_URL = process.env['DATABASE_URL'];
const describeDb = DATABASE_URL ? describe : describe.skip;

interface Fixture {
  tenantId: string;
  userId: string;
  customerId: string;
  productId: string;
  connectionId: string;
}

/** SQLSTATE, or the constraint name when a CHECK or a guard refused. */
async function refusal(run: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await run();
    return undefined;
  } catch (err: unknown) {
    const e = err as { code?: string; constraint?: string };
    return e.code === '23514' ? e.constraint : (e.code ?? String(err));
  }
}

describeDb('platform order tables (ADR-067 mig 092, 093)', () => {
  let pool: Pool;
  let appPool: Pool;
  let a: Fixture;
  let b: Fixture;
  let orderNo = 0;

  async function seedTenant(): Promise<Fixture> {
    const f = {
      tenantId: randomUUID(),
      userId: randomUUID(),
      customerId: randomUUID(),
      productId: randomUUID(),
      connectionId: randomUUID(),
    };
    const slug = `plo-${f.tenantId.slice(0, 8)}`;
    const categoryId = randomUUID();
    await pool.query('INSERT INTO tenants (id, name, slug) VALUES ($1, $2, $2)', [f.tenantId, slug]);
    await pool.query('INSERT INTO tenant_settings (tenant_id) VALUES ($1)', [f.tenantId]);
    await pool.query(
      `INSERT INTO users (id, tenant_id, email, username, password_hash, role) VALUES ($1, $2, $3, $4, 'x', 'admin')`,
      [f.userId, f.tenantId, `${slug}@example.com`, slug],
    );
    await pool.query(`INSERT INTO customers (id, tenant_id, full_name) VALUES ($1, $2, 'M')`, [f.customerId, f.tenantId]);
    await pool.query(`INSERT INTO categories (id, tenant_id, name) VALUES ($1, $2, 'K')`, [categoryId, f.tenantId]);
    await pool.query(
      `INSERT INTO products (id, tenant_id, category_id, name, price_cents) VALUES ($1, $2, $3, 'P', 100)`,
      [f.productId, f.tenantId, categoryId],
    );
    await pool.query(
      `INSERT INTO platform_connections (id, tenant_id, platform, external_vendor_id, verified_at, status)
       VALUES ($1, $2, 'yemeksepeti', $3, now(), 'active')`,
      [f.connectionId, f.tenantId, slug],
    );
    return f;
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: DATABASE_URL, max: 2 });
    appPool = createAppTenantPool(DATABASE_URL ?? '');
    a = await seedTenant();
    b = await seedTenant();
  });

  afterAll(async () => {
    const ids = [a.tenantId, b.tenantId];
    for (const table of [
      'refunds', 'payments', 'order_items', 'orders', 'platform_outbox', 'platform_orders', 'platform_product_links',
      'platform_connections', 'customers', 'products', 'categories', 'users', 'tenant_settings',
    ]) {
      await pool.query(`DELETE FROM ${table} WHERE tenant_id = ANY($1)`, [ids]);
    }
    await pool.query('DELETE FROM tenants WHERE id = ANY($1)', [ids]);
    await Promise.all([pool.end(), appPool.end()]);
  });

  async function asTenant<T>(tenantId: string, run: (c: PoolClient) => Promise<T>): Promise<T> {
    const client = await appPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [tenantId]);
      const result = await run(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  type OrderOver = Partial<{
    tenantId: string; connectionId: string; externalId: string;
    sale: number; collect: number; extra: number; due: number; collectType: string | null; flags: string[]; items: string;
  }>;
  const insertPlatformOrder = async (c: PoolClient, f: Fixture, over: OrderOver = {}): Promise<string> => {
    const { rows } = await c.query<{ id: string }>(
      `INSERT INTO platform_orders (tenant_id, connection_id, external_id, external_code, delivery_mode, placed_at,
         sale_total_cents, collect_cents, collect_extra_cents, platform_due_cents, collect_type, flags, items, customer_name, callback_urls)
       VALUES ($1, $2, $3, 'A1', 'vendor', now(), $4, $5, $6, $7, $8, $9, $10, 'Ad Soyad', '{"accept": "https://a.example"}') RETURNING id`,
      [
        over.tenantId ?? f.tenantId, over.connectionId ?? f.connectionId, over.externalId ?? randomUUID(),
        over.sale ?? 9000, over.collect ?? 0, over.extra ?? 0, over.due ?? 9000, over.collectType ?? null, over.flags ?? [],
        over.items ?? '[]',
      ],
    );
    return rows[0]!.id;
  };
  const insertTakeaway = async (
    c: PoolClient, f: Fixture, over: { customerId?: string | null; channel?: string | null; platformOrderId?: string | null },
  ): Promise<string> => {
    const id = randomUUID();
    orderNo += 1;
    await c.query(
      `INSERT INTO orders (id, tenant_id, order_type, status, order_no, total_cents, takeaway_stage, customer_id, channel, platform_order_id)
       VALUES ($1, $2, 'takeaway', 'open', $3, 9000, 'preparing', $4, $5, $6)`,
      [id, f.tenantId, orderNo, over.customerId ?? null, over.channel ?? null, over.platformOrderId ?? null],
    );
    return id;
  };
  const insertPayment = async (c: PoolClient, f: Fixture, orderId: string, type: string): Promise<string> => {
    const id = randomUUID();
    await c.query(
      `INSERT INTO payments (id, tenant_id, order_id, payment_type, payment_scope, amount_cents, idempotency_key)
       VALUES ($1, $2, $3, $4, 'full', 1000, $5)`,
      [id, f.tenantId, orderId, type, randomUUID()],
    );
    return id;
  };

  it('a business sees its own rows only, and cannot use the connection of another one', async () => {
    const role = await appPool.query<{ u: string }>('SELECT current_user AS u');
    expect(role.rows[0]?.u).toBe('app_tenant');
    const id = await asTenant(a.tenantId, (c) => insertPlatformOrder(c, a));
    const byId = 'SELECT id FROM platform_orders WHERE id = $1';
    expect((await asTenant(a.tenantId, (c) => c.query(byId, [id]))).rows).toHaveLength(1);
    expect((await asTenant(b.tenantId, (c) => c.query(byId, [id]))).rows).toHaveLength(0);
    expect((await appPool.query(byId, [id])).rows).toHaveLength(0);

    expect(await refusal(() => asTenant(a.tenantId, (c) => insertPlatformOrder(c, a, { tenantId: b.tenantId })))).toBe('42501');
    expect(await refusal(() => asTenant(a.tenantId, (c) => insertPlatformOrder(c, a, { connectionId: b.connectionId })))).toBe('23503');
  });

  it.each([
    'UPDATE platform_orders SET sale_total_cents = 1',
    'UPDATE platform_orders SET external_id = external_id',
    'UPDATE platform_connections SET external_supplier_id = external_supplier_id',
    'UPDATE platform_outbox SET kind = kind',
    'UPDATE platform_connections SET verified_at = now()',
    'DELETE FROM platform_orders',
    'DELETE FROM platform_connections',
    'DELETE FROM platform_outbox',
  ])('app_tenant: %s → 42501', async (statement) => {
    expect(await refusal(() => asTenant(a.tenantId, (c) => c.query(statement)))).toBe('42501');
  });

  it('the same order delivered twice is one row (K6.6)', async () => {
    const externalId = randomUUID();
    await asTenant(a.tenantId, (c) => insertPlatformOrder(c, a, { externalId }));
    expect(await refusal(() => asTenant(a.tenantId, (c) => insertPlatformOrder(c, a, { externalId })))).toBe('23505');
    expect(await refusal(() => asTenant(b.tenantId, (c) => insertPlatformOrder(c, b, { externalId })))).toBeUndefined();
  });

  it('a proved shop belongs to one restaurant; an unproved claim blocks nobody and stays off (K6.3)', async () => {
    const insert = (f: Fixture, vendor: string, status: string): Promise<string | undefined> =>
      refusal(() =>
        asTenant(f.tenantId, (c) =>
          c.query(
            `INSERT INTO platform_connections (tenant_id, platform, external_supplier_id, external_vendor_id, status)
             VALUES ($1, 'trendyol_go', '77', $2, $3)`,
            [f.tenantId, vendor, status],
          ),
        ),
      );
    // The restaurant cannot write the proof itself (42501 above) → the owner of the tables does.
    const verify = (f: Fixture, vendor: string): Promise<string | undefined> =>
      refusal(() => pool.query('UPDATE platform_connections SET verified_at = now() WHERE tenant_id = $1 AND external_vendor_id = $2', [f.tenantId, vendor]));
    const shop = randomUUID().slice(0, 12);
    expect(await insert(b, shop, 'off')).toBeUndefined();
    expect(await insert(a, shop, 'off')).toBeUndefined();
    expect(await verify(a, shop)).toBeUndefined();
    expect(await verify(b, shop)).toBe('23505');
    expect(await insert(b, `${shop}x`, 'active')).toBe('platform_connections_verified_when_on');
  });

  it('a key is stored sealed or not at all (K11)', async () => {
    const seal = (value: string): Promise<string | undefined> =>
      refusal(() =>
        asTenant(a.tenantId, (c) =>
          c.query('UPDATE platform_connections SET credentials_sealed = $2, credentials_key_version = 1 WHERE id = $1', [a.connectionId, value]),
        ),
      );
    expect(await seal('api-key:api-secret')).toBe('platform_connections_credentials_sealed_check');
    expect(await seal('v1.aaa.bbb.ccc')).toBeUndefined();
  });

  it('the money adds up, and money at the door has a way or a flag (K3)', async () => {
    const attempt = (over: OrderOver): Promise<string | undefined> =>
      refusal(() => asTenant(a.tenantId, (c) => insertPlatformOrder(c, a, over)));
    // ADR example: 80 at the door + 10 from the platform = 90 sold.
    expect(await attempt({ sale: 9000, collect: 8000, due: 1000, collectType: 'cash' })).toBeUndefined();
    expect(await attempt({ sale: 9000, collect: 8000, due: 900, collectType: 'cash' })).toBe('platform_orders_money_adds_up');
    // 5 TL tip for the courier: taken at the door, not a sale.
    expect(await attempt({ sale: 9000, collect: 9500, extra: 500, due: 0, collectType: 'cash' })).toBeUndefined();
    expect(await attempt({ sale: 9000, collect: 8000, due: 1000 })).toBe('platform_orders_collect_type_when_due');
    expect(await attempt({ sale: 9000, collect: 8000, due: 1000, flags: ['payment_unclear'] })).toBeUndefined();
    expect(await attempt({ collectType: 'cash' })).toBe('platform_orders_collect_type_when_due');
    expect(await attempt({ sale: 9000, collect: 8000, due: 1000, collectType: 'transfer' })).toBe('platform_orders_collect_type_check');
    expect(await attempt({ flags: ['whatever'] })).toBe('platform_orders_flags_check');
  });

  it('after the clean-up of personal data nothing personal is left (K9)', async () => {
    const items = JSON.stringify([{ name: 'Pide', note: 'Ayşe Hanım, 3. kat', options: [{ name: 'Acı', note: 'az' }] }]);
    const id = await asTenant(a.tenantId, (c) => insertPlatformOrder(c, a, { items }));
    const purge = (rest: string): Promise<string | undefined> =>
      refusal(() => asTenant(a.tenantId, (c) => c.query(`UPDATE platform_orders SET contact_purged_at = now()${rest} WHERE id = $1`, [id])));
    expect(await purge('')).toBe('platform_orders_contact_purged');
    const contact = ', customer_name = NULL, callback_urls = NULL';
    expect(await purge(', customer_name = NULL')).toBe('platform_orders_contact_purged');
    expect(await purge(contact)).toBe('platform_orders_contact_purged');
    expect(await purge(`${contact}, items = '[{"name":"Pide","note":null,"options":[{"note":"az"}]}]'`)).toBe('platform_orders_contact_purged');
    expect(await purge(`${contact}, items = '[{"name":"Pide","note":null,"options":[{"note":null}]}]'`)).toBeUndefined();
  });

  it('our key is never sent to a replaced address (K6.4)', async () => {
    const id = await asTenant(a.tenantId, (c) => insertPlatformOrder(c, a));
    const set = (urls: string | null): Promise<string | undefined> =>
      refusal(() => asTenant(a.tenantId, (c) => c.query('UPDATE platform_orders SET callback_urls = $2 WHERE id = $1', [id, urls])));
    expect(await set('{"accept": "https://evil.example"}')).toBe('platform_orders_callback_guard');
    expect(await set(null)).toBeUndefined();
  });

  it('a takeaway needs a customer or a platform order, and a platform order opens one bill (K1, K2)', async () => {
    const attempt = (over: Parameters<typeof insertTakeaway>[2], f = a): Promise<string | undefined> =>
      refusal(() => asTenant(f.tenantId, (c) => insertTakeaway(c, f, over)));
    expect(await attempt({})).toBe('orders_takeaway_customer_when_takeaway');
    expect(await attempt({ customerId: a.customerId })).toBeUndefined();
    const platformOrderId = await asTenant(a.tenantId, (c) => insertPlatformOrder(c, a));
    expect(await attempt({ platformOrderId })).toBe('orders_platform_order_together');
    expect(await attempt({ customerId: a.customerId, channel: 'yemeksepeti' })).toBe('orders_platform_order_together');
    expect(await attempt({ channel: 'yemeksepeti', platformOrderId }, b)).toBe('23503');
    expect(await attempt({ channel: 'yemeksepeti', platformOrderId })).toBeUndefined();
    expect(await attempt({ channel: 'yemeksepeti', platformOrderId })).toBe('23505');
  });

  it('platform money is written on a platform order only, and goes back as platform only (K3)', async () => {
    const [own, viaPlatform] = await asTenant(a.tenantId, async (c) => [
      await insertTakeaway(c, a, { customerId: a.customerId }),
      await insertTakeaway(c, a, { channel: 'yemeksepeti', platformOrderId: await insertPlatformOrder(c, a) }),
    ]) as [string, string];
    const pay = (orderId: string, type: string): Promise<string> => asTenant(a.tenantId, (c) => insertPayment(c, a, orderId, type));

    expect(await refusal(() => pay(own, 'platform'))).toBe('payments_platform_type_guard');
    const cash = await pay(own, 'cash');
    // Changing the type afterwards is the same hole. The superuser shows the guard itself.
    expect(await refusal(() => pool.query(`UPDATE payments SET payment_type = 'platform' WHERE id = $1`, [cash]))).toBe('payments_platform_type_guard');
    const platform = await pay(viaPlatform, 'platform');
    // Nor may the bill lose its link and keep the money.
    expect(
      await refusal(() => asTenant(a.tenantId, (c) => c.query('UPDATE orders SET platform_order_id = NULL, channel = NULL WHERE id = $1', [viaPlatform]))),
    ).toBe('orders_platform_link_guard');

    const refund = (paymentId: string, type: string): Promise<string | undefined> =>
      refusal(() =>
        asTenant(a.tenantId, (c) =>
          c.query(
            `INSERT INTO refunds (tenant_id, payment_id, amount_cents, refund_type, reason_code, store_date, idempotency_key)
             VALUES ($1, $2, 100, $3, 'other', '2026-12-27', $4)`,
            [a.tenantId, paymentId, type, randomUUID()],
          ),
        ),
      );
    for (const type of ['cash', 'card', 'transfer']) expect(await refund(platform, type)).toBe('refunds_platform_type_guard');
    expect(await refund(cash, 'platform')).toBe('refunds_platform_type_guard');
    expect(await refund(platform, 'platform')).toBeUndefined();
    expect(await refund(cash, 'card')).toBeUndefined();
    // Amd9 (mig 100): cash of the door of a platform order may come out of what the platform owes.
    expect(await refund(await pay(viaPlatform, 'cash'), 'platform')).toBeUndefined();
  });

  it('a deleted product takes its link with it and does not block the menu (K10)', async () => {
    await asTenant(b.tenantId, (c) =>
      c.query(
        `INSERT INTO platform_product_links (tenant_id, connection_id, external_product_id, product_id) VALUES ($1, $2, 'x', $3)`,
        [b.tenantId, b.connectionId, b.productId],
      ),
    );
    await asTenant(b.tenantId, (c) => c.query('DELETE FROM products WHERE id = $1', [b.productId]));
    const left = await pool.query('SELECT 1 FROM platform_product_links WHERE tenant_id = $1', [b.tenantId]);
    expect(left.rows).toHaveLength(0);
  });

  it('the outbox keeps a code, never the answer of the platform (K11)', async () => {
    const id = await asTenant(a.tenantId, (c) => insertPlatformOrder(c, a));
    const attempt = (error: string): Promise<string | undefined> =>
      refusal(() =>
        asTenant(a.tenantId, (c) =>
          c.query(`INSERT INTO platform_outbox (tenant_id, platform_order_id, kind, last_error) VALUES ($1, $2, 'accept', $3)`, [a.tenantId, id, error]),
        ),
      );
    expect(await attempt('{"message":"Ad Soyad"}')).toBe('platform_outbox_last_error_check');
    expect(await attempt('HTTP_503')).toBeUndefined();
  });
});
