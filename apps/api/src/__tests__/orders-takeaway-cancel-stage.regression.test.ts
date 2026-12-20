/**
 * Audit N-14's sibling N-15 (F3-03) — a takeaway order that is out for
 * delivery must not be cancellable through ANY path.
 *
 * ADR-017: takeaway cancel is allowed only while `takeaway_stage='preparing'`.
 * `POST /orders/:id/cancel` enforced it (`cancelTakeawayOrder`), but two side
 * paths reached `cancelOrderTx`, which never looked at the stage:
 *   1. voiding the LAST live item (ADR-014 Amd1 auto-cancel),
 *   2. `PATCH /orders/:id { status: 'cancelled' }`.
 * Either silently cancelled a package on the road — the cash to be collected
 * at the door was never recorded.
 *
 * Control for the unchanged path (a preparing takeaway still auto-cancels on
 * its last item) lives in `orders-auto-cancel.test.ts` test 4.
 * Local pos_test only (skipped without DATABASE_URL).
 */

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

const DB_URL = process.env['DATABASE_URL'];
const ACCESS_SECRET = 'test-secret-min-32-chars-please-be-long-enough';

const TENANT_ID = randomUUID();
const ADMIN_ID = randomUUID();
const ADMIN_EMAIL = `admin-n15-${randomUUID().slice(0, 8)}@example.com`;
const ADMIN_PASSWORD = 'adminpass1234';
const CUSTOMER_ID = randomUUID();
const CUSTOMER_ADDR_ID = randomUUID();
const CATEGORY_ID = randomUUID();
const PRODUCT_ID = randomUUID();

describe.skipIf(DB_URL === undefined || DB_URL.length === 0)(
  'Yoldaki paket hiçbir yoldan iptal edilemez (denetim N-15)',
  () => {
    let pool: Pool;
    let db: Kysely<DB>;
    let appDb: Kysely<DB> | undefined;
    let app: Express;
    let adminToken: string;
    let prevBypass: string | undefined;

    beforeAll(async () => {
      prevBypass = process.env['E2E_BYPASS_LOGIN_LIMIT'];
      process.env['E2E_BYPASS_LOGIN_LIMIT'] = '1';
      pool = createPool({ connectionString: DB_URL! });
      db = createKysely(pool);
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

      await db
        .insertInto('tenants')
        .values({
          id: TENANT_ID,
          name: 'N15 Tenant',
          slug: `n15-t-${TENANT_ID.slice(0, 8)}`,
        })
        .execute();
      await db.insertInto('tenant_settings').values({ tenant_id: TENANT_ID }).execute();
      await db
        .insertInto('users')
        .values({
          id: ADMIN_ID,
          tenant_id: TENANT_ID,
          email: ADMIN_EMAIL,
          username: `admin-n15-${TENANT_ID.slice(0, 6)}`,
          password_hash: await hashPassword(ADMIN_PASSWORD),
          role: 'admin',
        })
        .execute();
      await db
        .insertInto('customers')
        .values({
          id: CUSTOMER_ID,
          tenant_id: TENANT_ID,
          full_name: 'Paket Müşterisi',
          is_blacklisted: false,
        })
        .execute();
      await db
        .insertInto('customer_addresses')
        .values({
          id: CUSTOMER_ADDR_ID,
          tenant_id: TENANT_ID,
          customer_id: CUSTOMER_ID,
          title: 'Ev',
          address_line: 'Atatürk Cad. No:12',
          neighborhood: 'Merkez',
          district: 'Akçaabat',
        })
        .execute();
      await db
        .insertInto('categories')
        .values({ id: CATEGORY_ID, tenant_id: TENANT_ID, name: 'Pideler' })
        .execute();
      await db
        .insertInto('products')
        .values({
          id: PRODUCT_ID,
          tenant_id: TENANT_ID,
          category_id: CATEGORY_ID,
          name: 'Kaşarlı Pide',
          price_cents: 17000,
        })
        .execute();

      const login = await request(app)
        .post('/auth/login')
        .send({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD });
      adminToken = (login.body as { accessToken: string }).accessToken;
      expect(adminToken).toBeTruthy();
    });

    afterAll(async () => {
      await db.deleteFrom('print_jobs').where('tenant_id', '=', TENANT_ID).execute();
      await db.deleteFrom('payments').where('tenant_id', '=', TENANT_ID).execute();
      await db
        .deleteFrom('order_item_attributes')
        .where('tenant_id', '=', TENANT_ID)
        .execute();
      await db.deleteFrom('order_items').where('tenant_id', '=', TENANT_ID).execute();
      await db.deleteFrom('orders').where('tenant_id', '=', TENANT_ID).execute();
      await db.deleteFrom('order_no_counters').where('tenant_id', '=', TENANT_ID).execute();
      await db.deleteFrom('audit_logs').where('tenant_id', '=', TENANT_ID).execute();
      await db.deleteFrom('products').where('tenant_id', '=', TENANT_ID).execute();
      await db.deleteFrom('categories').where('tenant_id', '=', TENANT_ID).execute();
      await db.deleteFrom('customer_addresses').where('tenant_id', '=', TENANT_ID).execute();
      await db.deleteFrom('customers').where('tenant_id', '=', TENANT_ID).execute();
      await db.deleteFrom('refresh_tokens').where('tenant_id', '=', TENANT_ID).execute();
      await db.deleteFrom('users').where('tenant_id', '=', TENANT_ID).execute();
      await db.deleteFrom('tenant_settings').where('tenant_id', '=', TENANT_ID).execute();
      await db.deleteFrom('tenants').where('id', '=', TENANT_ID).execute();
      await pool.end();
      if (appDb !== undefined) await appDb.destroy();
      if (prevBypass === undefined) {
        delete process.env['E2E_BYPASS_LOGIN_LIMIT'];
      } else {
        process.env['E2E_BYPASS_LOGIN_LIMIT'] = prevBypass;
      }
    });

    /** Single-item takeaway, moved out for delivery through the real API. */
    async function createOutForDeliveryTakeaway(): Promise<{
      orderId: string;
      itemId: string;
    }> {
      const res = await request(app)
        .post('/orders')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          type: 'takeaway',
          customerId: CUSTOMER_ID,
          customerAddressId: CUSTOMER_ADDR_ID,
          plannedPaymentType: 'cash',
          items: [{ productId: PRODUCT_ID, quantity: 1 }],
        });
      expect(res.status).toBe(201);
      const orderId = (res.body as { data: { id: string } }).data.id;

      const stage = await request(app)
        .patch(`/orders/${orderId}/takeaway-stage`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ stage: 'out_for_delivery' });
      expect(stage.status).toBe(200);

      const item = await db
        .selectFrom('order_items')
        .select(['id'])
        .where('order_id', '=', orderId)
        .where('tenant_id', '=', TENANT_ID)
        .executeTakeFirstOrThrow();
      return { orderId, itemId: item.id };
    }

    async function orderRow(orderId: string) {
      return db
        .selectFrom('orders')
        .select(['status', 'takeaway_stage'])
        .where('id', '=', orderId)
        .where('tenant_id', '=', TENANT_ID)
        .executeTakeFirstOrThrow();
    }

    it('1. son kalemi silmek yoldaki paketi iptal ETMEZ → 409, kalem ve sipariş olduğu gibi kalır', async () => {
      const { orderId, itemId } = await createOutForDeliveryTakeaway();

      const res = await request(app)
        .patch(`/orders/${orderId}/items/${itemId}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ status: 'cancelled' });

      expect(res.status).toBe(409);
      expect((res.body as { error: { code: string } }).error.code).toBe(
        'TAKEAWAY_CANCEL_NOT_PREPARING',
      );
      const row = await orderRow(orderId);
      expect(row.status).toBe('open');
      expect(row.takeaway_stage).toBe('out_for_delivery');
      const item = await db
        .selectFrom('order_items')
        .select(['status'])
        .where('id', '=', itemId)
        .where('tenant_id', '=', TENANT_ID)
        .executeTakeFirstOrThrow();
      expect(item.status).not.toBe('cancelled');
    });

    it('2. PATCH /orders/:id status=cancelled yoldaki paketi iptal ETMEZ → 409', async () => {
      const { orderId } = await createOutForDeliveryTakeaway();

      const res = await request(app)
        .patch(`/orders/${orderId}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ status: 'cancelled' });

      expect(res.status).toBe(409);
      expect((res.body as { error: { code: string } }).error.code).toBe(
        'TAKEAWAY_CANCEL_NOT_PREPARING',
      );
      const row = await orderRow(orderId);
      expect(row.status).toBe('open');
      expect(row.takeaway_stage).toBe('out_for_delivery');
    });
  },
);
