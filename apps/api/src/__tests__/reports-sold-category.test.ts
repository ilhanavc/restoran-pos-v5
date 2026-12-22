import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type { Pool } from 'pg';
import type { Kysely } from 'kysely';
import { createPool, createKysely, type DB } from '@restoran-pos/db';
import { buildApp } from '../app';
import { createAppTenantPool } from './helpers/appTenantPool';
import { hashPassword } from '../auth/password';

process.env['E2E_BYPASS_REPORTS_LIMIT'] = '1';

/**
 * ADR-015 Amendment 12 (audit N-164) — a category report shows a sale under the
 * category it was sold in, even after the product is moved or deleted.
 */

const DB_URL = process.env['DATABASE_URL'];
const SKIP = DB_URL === undefined || DB_URL.length === 0;
const TENANT = randomUUID();
const DAY = '2026-11-10';
const AT = new Date('2026-11-10T12:00:00+03:00');
const PASSWORD = 'adminpass1234';

const CAT = {
  old: randomUUID(),
  current: randomUUID(),
  closed: randomUUID(),
  renamed: randomUUID(),
};

interface Bucket {
  id: string;
  name: string;
  cents: number;
}

describe.skipIf(SKIP)('ADR-015 Amd12 — category reports use the category at sale time', () => {
  let pool: Pool;
  let db: Kysely<DB>;
  let appDb: Kysely<DB>;
  let app: Express;
  let token: string;

  async function sell(snapshot: string, categoryId: string, cents: number, deleted = false): Promise<void> {
    const productId = randomUUID();
    await db
      .insertInto('products')
      .values({
        id: productId,
        tenant_id: TENANT,
        category_id: categoryId,
        name: `P-${productId.slice(0, 8)}`,
        price_cents: cents,
        deleted_at: deleted ? new Date() : null,
      })
      .execute();
    const orderId = randomUUID();
    await db
      .insertInto('orders')
      .values({
        id: orderId,
        tenant_id: TENANT,
        order_type: 'dine_in',
        status: 'paid',
        store_date: AT, // a trigger derives it from created_at
        order_no: cents,
        total_cents: cents,
        created_at: AT,
      })
      .execute();
    await db
      .insertInto('order_items')
      .values({
        id: randomUUID(),
        tenant_id: TENANT,
        order_id: orderId,
        product_id: productId,
        product_name: 'Ürün',
        category_name_snapshot: snapshot,
        unit_price_cents: cents,
        quantity: 1,
        total_cents: cents,
        status: 'served',
        created_at: AT,
      })
      .execute();
  }

  async function get(path: string): Promise<request.Response> {
    const res = await request(app).get(path).set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    return res;
  }

  beforeAll(async () => {
    pool = createPool({ connectionString: DB_URL! });
    db = createKysely(pool);
    const appPool = createAppTenantPool(DB_URL!);
    appDb = createKysely(appPool);
    app = buildApp({
      pool: appPool,
      db: appDb,
      accessSecret: 'test-secret-min-32-chars-please-be-long-enough',
      agentSecret: 'test-agent-secret-min-32-chars-please-long',
      tenantId: TENANT,
      webOrigin: 'http://localhost:5173',
    });
    const slug = `amd12-${TENANT.slice(0, 8)}`;
    await db.insertInto('tenants').values({ id: TENANT, name: 'Amd12', slug }).execute();
    await db
      .insertInto('tenant_settings')
      .values({ tenant_id: TENANT, timezone: 'Europe/Istanbul' })
      .execute();
    const email = `${slug}@example.com`;
    await db
      .insertInto('users')
      .values({
        id: randomUUID(),
        tenant_id: TENANT,
        email,
        username: slug,
        password_hash: await hashPassword(PASSWORD),
        role: 'admin',
      })
      .execute();
    const login = await request(app).post('/auth/login').send({ email, password: PASSWORD });
    token = login.body.accessToken as string;

    await db
      .insertInto('categories')
      .values([
        { id: CAT.old, tenant_id: TENANT, name: 'Pideler' },
        { id: CAT.current, tenant_id: TENANT, name: 'Kampanya' },
        { id: CAT.closed, tenant_id: TENANT, name: 'Kahvaltı', deleted_at: new Date() },
        { id: CAT.renamed, tenant_id: TENANT, name: 'Soğuk İçecekler' },
      ])
      .execute();

    await sell('Pideler', CAT.current, 100); // product moved to another category
    await sell('Pideler', CAT.old, 200, true); // product deleted
    await sell('Kahvaltı', CAT.closed, 400, true); // product and category deleted
    await sell('İçecekler', CAT.renamed, 800); // category renamed
  });

  afterAll(async () => {
    if (db === undefined) return;
    for (const table of [
      'audit_logs',
      'order_items',
      'orders',
      'products',
      'categories',
      'refresh_tokens',
      'users',
      'tenant_settings',
    ] as const) {
      await db.deleteFrom(table).where('tenant_id', '=', TENANT).execute();
    }
    await db.deleteFrom('tenants').where('id', '=', TENANT).execute();
    await pool.end();
    await appDb.destroy();
  });

  const SOLD: Bucket[] = [
    { id: CAT.renamed, name: 'Soğuk İçecekler', cents: 800 },
    { id: CAT.closed, name: 'Kahvaltı', cents: 400 },
    { id: CAT.old, name: 'Pideler', cents: 300 },
  ];

  it('category-sales keeps every sale and still lists active categories without sales', async () => {
    const res = await get(`/reports/category-sales?range=custom&from=${DAY}&to=${DAY}`);
    const rows = (
      res.body.data.categories as { categoryId: string; categoryName: string; revenueCents: number }[]
    ).map((c) => ({ id: c.categoryId, name: c.categoryName, cents: c.revenueCents }));
    expect(rows).toEqual([...SOLD, { id: CAT.current, name: 'Kampanya', cents: 0 }]);
  });

  it('category-sales hides a deleted category that has no sales in the range', async () => {
    const res = await get('/reports/category-sales?range=custom&from=2026-11-11&to=2026-11-11');
    const ids = (res.body.data.categories as { categoryId: string }[]).map((c) => c.categoryId);
    expect(ids.sort()).toEqual([CAT.old, CAT.current, CAT.renamed].sort());
  });

  it('daily-close topCategories matches category-sales', async () => {
    const res = await get(`/reports/daily-close?date=${DAY}`);
    const rows = (
      res.body.data.topCategories as { categoryId: string; categoryName: string; revenueCents: number }[]
    ).map((c) => ({ id: c.categoryId, name: c.categoryName, cents: c.revenueCents }));
    expect(rows).toEqual(SOLD);
  });

  it('trend/product-mix by category matches category-sales', async () => {
    const res = await get(
      `/reports/trend/product-mix?dimension=category&range=custom&from=${DAY}&to=${DAY}`,
    );
    const rows = (
      res.body.data.entities as { entityId: string; entityName: string; revenueCents: number }[]
    ).map((e) => ({ id: e.entityId, name: e.entityName, cents: e.revenueCents }));
    expect(rows).toEqual(SOLD);
  });
});
