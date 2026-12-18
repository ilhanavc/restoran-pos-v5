import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import {
  createPool,
  createKysely,
  type DB,
} from '@restoran-pos/db';
import type { Kysely } from 'kysely';
import type { Pool } from 'pg';
import type { Express } from 'express';
import { buildApp } from '../app';
import { createAppTenantPool } from './helpers/appTenantPool';
import { hashPassword } from '../auth/password';

const DB_URL = process.env['DATABASE_URL'];
const ACCESS_SECRET = 'test-secret-min-32-chars-please-be-long-enough';

const TENANT_ID = randomUUID();
const TENANT_B_ID = randomUUID();

const ADMIN_ID = randomUUID();
const ADMIN_EMAIL = `tw-admin-${randomUUID()}@example.com`;
const ADMIN_USERNAME = `tw-admin-${randomUUID().slice(0, 8)}`;
const ADMIN_PASSWORD = 'adminpass1234';

const CASHIER_ID = randomUUID();
const CASHIER_EMAIL = `tw-cashier-${randomUUID()}@example.com`;
const CASHIER_USERNAME = `tw-cashier-${randomUUID().slice(0, 8)}`;
const CASHIER_PASSWORD = 'cashierpass1234';

const WAITER_ID = randomUUID();
const WAITER_EMAIL = `tw-waiter-${randomUUID()}@example.com`;
const WAITER_USERNAME = `tw-waiter-${randomUUID().slice(0, 8)}`;
const WAITER_PASSWORD = 'waiterpass1234';
// ADR-039 Amd2 K5 — takeaway-stage ucu kitchen'a da açıldı; sınır testleri için
// gerçek bir kitchen kullanıcısı gerekiyor.
const KITCHEN_ID = randomUUID();
const KITCHEN_EMAIL = `tw-kitchen-${randomUUID()}@example.com`;
const KITCHEN_USERNAME = `tw-kitchen-${randomUUID().slice(0, 8)}`;
const KITCHEN_PASSWORD = 'kitchenpass1234';

// Seeded entities (populated in beforeAll)
let CATEGORY_ID: string;
let PRODUCT_A_ID: string;
let PRODUCT_B_ID: string;
let CUSTOMER_A_ID: string;
let CUSTOMER_A_ADDR_ID: string;
let CUSTOMER_B_ID: string; // tenant B — isolation test
// ADR-013 §11 porsiyon + §10 özellik — paket akışı snapshot paritesi.
let VARIANT_A_ID: string; // PRODUCT_A "Bir buçuk" (+7000)
let VARIANT_B_ID: string; // PRODUCT_B varyantı — ownership testi için
let ATTR_GROUP_ID: string;
let ATTR_OPTION_ID: string; // extra_price_cents = 2500

interface TestCtx {
  pool: Pool;
  db: Kysely<DB>;
  appDb: Kysely<DB>;
  app: Express;
  adminToken: string;
  cashierToken: string;
  waiterToken: string;
  kitchenToken: string;
}

const ctx: Partial<TestCtx> = {};

async function loginAndGetToken(
  app: Express,
  email: string,
  password: string,
): Promise<string> {
  const res = await request(app).post('/auth/login').send({ email, password });
  if (res.status !== 200) {
    throw new Error(
      `login failed: ${res.status} ${JSON.stringify(res.body)} [email=${email}]`,
    );
  }
  return res.body.accessToken as string;
}

describe.skipIf(DB_URL === undefined || DB_URL.length === 0)(
  '/orders takeaway integration',
  () => {
    beforeAll(async () => {
      const pool = createPool({ connectionString: DB_URL ?? '' });
      const db = createKysely(pool);
      ctx.pool = pool;
      ctx.db = db;
      // ADR-041 F3a — app app_tenant (NOBYPASSRLS) altında; seed superuser db.
      const appPool = createAppTenantPool(DB_URL ?? '');
      const appDb = createKysely(appPool);
      ctx.appDb = appDb;
      ctx.app = buildApp({
        pool: appPool,
        db: appDb,
        accessSecret: ACCESS_SECRET,
        agentSecret: 'test-agent-secret-min-32-chars-please-long',
        tenantId: TENANT_ID,
        webOrigin: 'http://localhost:5173',
      });

      // --- Tenants ---
      await db
        .insertInto('tenants')
        .values([
          {
            id: TENANT_ID,
            name: 'Takeaway Test Tenant',
            slug: `tw-a-${TENANT_ID.slice(0, 8)}`,
          },
          {
            id: TENANT_B_ID,
            name: 'Takeaway Test Tenant B',
            slug: `tw-b-${TENANT_B_ID.slice(0, 8)}`,
          },
        ])
        .onConflict((oc) => oc.doNothing())
        .execute();

      await db
        .insertInto('tenant_settings')
        .values([{ tenant_id: TENANT_ID }, { tenant_id: TENANT_B_ID }])
        .onConflict((oc) => oc.doNothing())
        .execute();

      // --- Users (tenant A) ---
      const adminHash = await hashPassword(ADMIN_PASSWORD);
      const cashierHash = await hashPassword(CASHIER_PASSWORD);
      const waiterHash = await hashPassword(WAITER_PASSWORD);
      const kitchenHash = await hashPassword(KITCHEN_PASSWORD);

      await db
        .insertInto('users')
        .values([
          {
            id: ADMIN_ID,
            tenant_id: TENANT_ID,
            email: ADMIN_EMAIL,
            username: ADMIN_USERNAME,
            password_hash: adminHash,
            role: 'admin',
          },
          {
            id: CASHIER_ID,
            tenant_id: TENANT_ID,
            email: CASHIER_EMAIL,
            username: CASHIER_USERNAME,
            password_hash: cashierHash,
            role: 'cashier',
          },
          {
            id: WAITER_ID,
            tenant_id: TENANT_ID,
            email: WAITER_EMAIL,
            username: WAITER_USERNAME,
            password_hash: waiterHash,
            role: 'waiter',
          },
          {
            id: KITCHEN_ID,
            tenant_id: TENANT_ID,
            email: KITCHEN_EMAIL,
            username: KITCHEN_USERNAME,
            password_hash: kitchenHash,
            role: 'kitchen',
          },
        ])
        .execute();

      // --- Category + Products (tenant A) ---
      CATEGORY_ID = randomUUID();
      await db
        .insertInto('categories')
        .values({
          id: CATEGORY_ID,
          tenant_id: TENANT_ID,
          name: 'Pideler',
          sort_order: 1,
        })
        .execute();

      PRODUCT_A_ID = randomUUID();
      PRODUCT_B_ID = randomUUID();
      await db
        .insertInto('products')
        .values([
          {
            id: PRODUCT_A_ID,
            tenant_id: TENANT_ID,
            category_id: CATEGORY_ID,
            name: 'Kuşbaşılı Pide',
            price_cents: 14000,
            is_active: true,
          },
          {
            id: PRODUCT_B_ID,
            tenant_id: TENANT_ID,
            category_id: CATEGORY_ID,
            name: 'Karışık Pide',
            price_cents: 16000,
            is_active: true,
          },
        ])
        .execute();

      // --- Porsiyon (product_variants) — ADR-013 §11 ---
      VARIANT_A_ID = randomUUID();
      VARIANT_B_ID = randomUUID();
      await db
        .insertInto('product_variants')
        .values([
          {
            id: VARIANT_A_ID,
            tenant_id: TENANT_ID,
            product_id: PRODUCT_A_ID,
            name: 'Bir buçuk',
            price_delta_cents: 7000,
            sort_order: 2,
          },
          {
            id: VARIANT_B_ID,
            tenant_id: TENANT_ID,
            product_id: PRODUCT_B_ID,
            name: 'Bir buçuk',
            price_delta_cents: 8000,
            sort_order: 2,
          },
        ])
        .execute();

      // --- Özellik grubu + seçenek (ek ücretli) — ADR-013 §10 ---
      ATTR_GROUP_ID = randomUUID();
      ATTR_OPTION_ID = randomUUID();
      await db
        .insertInto('attribute_groups')
        .values({
          id: ATTR_GROUP_ID,
          tenant_id: TENANT_ID,
          name: 'Ekstra',
          selection_type: 'single',
          is_required: false,
          sort_order: 1,
        })
        .execute();
      await db
        .insertInto('attribute_options')
        .values({
          id: ATTR_OPTION_ID,
          tenant_id: TENANT_ID,
          group_id: ATTR_GROUP_ID,
          name: 'Ekstra kaşar',
          extra_price_cents: 2500,
          sort_order: 1,
        })
        .execute();
      await db
        .insertInto('product_attribute_groups')
        .values({
          id: randomUUID(),
          tenant_id: TENANT_ID,
          product_id: PRODUCT_A_ID,
          group_id: ATTR_GROUP_ID,
          sort_order: 1,
        })
        .execute();

      // --- Customer A (tenant A) + address ---
      CUSTOMER_A_ID = randomUUID();
      await db
        .insertInto('customers')
        .values({
          id: CUSTOMER_A_ID,
          tenant_id: TENANT_ID,
          full_name: 'Ali Demir',
          note: null,
        })
        .execute();

      await db
        .insertInto('customer_phones')
        .values({
          id: randomUUID(),
          tenant_id: TENANT_ID,
          customer_id: CUSTOMER_A_ID,
          raw_phone: '05321234567',
          normalized_phone: '05321234567',
          is_primary: true,
          is_mobile: true,
        })
        .execute();

      CUSTOMER_A_ADDR_ID = randomUUID();
      await db
        .insertInto('customer_addresses')
        .values({
          id: CUSTOMER_A_ADDR_ID,
          tenant_id: TENANT_ID,
          customer_id: CUSTOMER_A_ID,
          title: 'Ev',
          address_line: 'Atatürk Cad. No:12',
          neighborhood: 'Merkez',
          district: 'Akçaabat',
          is_default: true,
          is_deleted: false,
        })
        .execute();

      // --- Customer B (tenant B — isolation seed) ---
      CUSTOMER_B_ID = randomUUID();
      await db
        .insertInto('customers')
        .values({
          id: CUSTOMER_B_ID,
          tenant_id: TENANT_B_ID,
          full_name: 'Tenant B Müşteri',
          note: null,
        })
        .execute();

      // --- Tokens ---
      ctx.adminToken = await loginAndGetToken(ctx.app, ADMIN_EMAIL, ADMIN_PASSWORD);
      ctx.cashierToken = await loginAndGetToken(ctx.app, CASHIER_EMAIL, CASHIER_PASSWORD);
      ctx.waiterToken = await loginAndGetToken(ctx.app, WAITER_EMAIL, WAITER_PASSWORD);
      ctx.kitchenToken = await loginAndGetToken(
        ctx.app,
        KITCHEN_EMAIL,
        KITCHEN_PASSWORD,
      );
    });

    afterAll(async () => {
      if (ctx.db !== undefined) {
        for (const tid of [TENANT_ID, TENANT_B_ID]) {
          await ctx.db.deleteFrom('payments').where('tenant_id', '=', tid).execute();
          await ctx.db.deleteFrom('audit_logs').where('tenant_id', '=', tid).execute();
          await ctx.db
            .deleteFrom('order_item_attributes')
            .where('tenant_id', '=', tid)
            .execute();
          await ctx.db.deleteFrom('order_items').where('tenant_id', '=', tid).execute();
          await ctx.db.deleteFrom('orders').where('tenant_id', '=', tid).execute();
          await ctx.db.deleteFrom('order_no_counters').where('tenant_id', '=', tid).execute();
          await ctx.db.deleteFrom('customer_addresses').where('tenant_id', '=', tid).execute();
          await ctx.db.deleteFrom('customer_phones').where('tenant_id', '=', tid).execute();
          await ctx.db.deleteFrom('customers').where('tenant_id', '=', tid).execute();
          await ctx.db
            .deleteFrom('product_attribute_groups')
            .where('tenant_id', '=', tid)
            .execute();
          await ctx.db
            .deleteFrom('attribute_options')
            .where('tenant_id', '=', tid)
            .execute();
          await ctx.db
            .deleteFrom('attribute_groups')
            .where('tenant_id', '=', tid)
            .execute();
          await ctx.db
            .deleteFrom('product_variants')
            .where('tenant_id', '=', tid)
            .execute();
          await ctx.db.deleteFrom('products').where('tenant_id', '=', tid).execute();
          await ctx.db.deleteFrom('categories').where('tenant_id', '=', tid).execute();
          await ctx.db.deleteFrom('refresh_tokens').where('tenant_id', '=', tid).execute();
          await ctx.db.deleteFrom('users').where('tenant_id', '=', tid).execute();
          await ctx.db.deleteFrom('tenant_settings').where('tenant_id', '=', tid).execute();
          await ctx.db.deleteFrom('tenants').where('id', '=', tid).execute();
        }
        await ctx.db.destroy();
        if (ctx.appDb !== undefined) {
          await ctx.appDb.destroy();
        }
      }
    });

    // ----------------------------------------------------------------
    // 1. POST /orders happy path (admin)
    // ----------------------------------------------------------------
    it('1. POST /orders takeaway (admin) → 201, response shape, DB row check', async () => {
      const res = await request(ctx.app!)
        .post('/orders')
        .set('Authorization', `Bearer ${ctx.adminToken!}`)
        .send({
          type: 'takeaway',
          customerId: CUSTOMER_A_ID,
          customerAddressId: CUSTOMER_A_ADDR_ID,
          plannedPaymentType: 'cash',
          items: [{ productId: PRODUCT_A_ID, quantity: 2 }],
        });

      expect(res.status).toBe(201);
      expect(res.body.data.id).toBeTruthy();
      expect(res.body.data.type).toBe('takeaway');
      expect(res.body.data.status).toBe('open');
      expect(res.body.data.takeawayStage).toBe('preparing');
      expect(res.body.data.plannedPaymentType).toBe('cash');
      expect(res.body.data.customerId).toBe(CUSTOMER_A_ID);
      expect(res.body.data.deliveryAddressSnapshot).toContain('Atatürk Cad. No:12');
      expect(Array.isArray(res.body.data.items)).toBe(true);
      expect(res.body.data.items.length).toBe(1);
      expect(res.body.data.totalCents).toBe(28000); // 14000 * 2

      // ADR-013 §5 actor rozeti — items[].createdByUserId + createdByName
      // dine_in ile aynı pattern; AdisyonPanel "İLHAN · 16:46" chip için.
      expect(res.body.data.items[0].createdByUserId).toBe(ADMIN_ID);
      expect(res.body.data.items[0].createdByName).toBe(ADMIN_USERNAME);

      // DB row check
      const orderId = res.body.data.id as string;
      const row = await ctx.db!
        .selectFrom('orders')
        .selectAll()
        .where('id', '=', orderId)
        .where('tenant_id', '=', TENANT_ID)
        .executeTakeFirst();
      expect(row).toBeDefined();
      expect(row!.takeaway_stage).toBe('preparing');
      expect(row!.planned_payment_type).toBe('cash');
      expect(row!.delivery_address_snapshot).toContain('Atatürk Cad. No:12');
      expect(row!.status).toBe('open');

      // order_items row check
      const items = await ctx.db!
        .selectFrom('order_items')
        .selectAll()
        .where('order_id', '=', orderId)
        .where('tenant_id', '=', TENANT_ID)
        .execute();
      expect(items.length).toBe(1);
      expect(items[0]!.product_id).toBe(PRODUCT_A_ID);
      expect(items[0]!.quantity).toBe(2);

      // audit log 'order.created'
      const audit = await ctx.db!
        .selectFrom('audit_logs')
        .selectAll()
        .where('entity_id', '=', orderId)
        .where('event_type', '=', 'order.created')
        .executeTakeFirst();
      expect(audit).toBeDefined();
    });

    // ----------------------------------------------------------------
    // 2. POST /orders — waiter rolü → 201
    // ----------------------------------------------------------------
    it('2. POST /orders takeaway waiter rolü → 201', async () => {
      const res = await request(ctx.app!)
        .post('/orders')
        .set('Authorization', `Bearer ${ctx.waiterToken!}`)
        .send({
          type: 'takeaway',
          customerId: CUSTOMER_A_ID,
          plannedPaymentType: 'card',
          items: [{ productId: PRODUCT_B_ID, quantity: 1 }],
        });

      expect(res.status).toBe(201);
      expect(res.body.data.takeawayStage).toBe('preparing');
      expect(res.body.data.plannedPaymentType).toBe('card');
      expect(res.body.data.deliveryAddressSnapshot).toBeNull();
    });

    // ----------------------------------------------------------------
    // 3. POST /orders — customerId eksik (zod) → 400
    // ----------------------------------------------------------------
    it('3. POST /orders customerId eksik → 400', async () => {
      const res = await request(ctx.app!)
        .post('/orders')
        .set('Authorization', `Bearer ${ctx.adminToken!}`)
        .send({
          type: 'takeaway',
          plannedPaymentType: 'cash',
          items: [{ productId: PRODUCT_A_ID, quantity: 1 }],
        });

      expect(res.status).toBe(400);
    });

    // ----------------------------------------------------------------
    // 4. POST /orders — customerId tenant B'nin müşterisi → 404 CUSTOMER_NOT_FOUND
    // ----------------------------------------------------------------
    it('4. POST /orders customerId tenant B → 404 CUSTOMER_NOT_FOUND (izolasyon)', async () => {
      const res = await request(ctx.app!)
        .post('/orders')
        .set('Authorization', `Bearer ${ctx.adminToken!}`)
        .send({
          type: 'takeaway',
          customerId: CUSTOMER_B_ID,
          plannedPaymentType: 'cash',
          items: [{ productId: PRODUCT_A_ID, quantity: 1 }],
        });

      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('CUSTOMER_NOT_FOUND');
    });

    // ----------------------------------------------------------------
    // 4b. POST /orders — kendi müşterisi + BAŞKA tenant'ın adresi
    //     → 404 CUSTOMER_ADDRESS_NOT_FOUND (ADR-041 F4c, qa U3)
    // ----------------------------------------------------------------
    it('4b. POST /orders customerAddressId tenant B → 404 CUSTOMER_ADDRESS_NOT_FOUND', async () => {
      // Tenant B müşterisine ait bir adres seed et (fixture = superuser).
      const foreignAddressId = randomUUID();
      await ctx.db!
        .insertInto('customer_addresses')
        .values({
          id: foreignAddressId,
          tenant_id: TENANT_B_ID,
          customer_id: CUSTOMER_B_ID,
          address_line: 'Yabancı Tenant Adresi',
          is_default: true,
        })
        .execute();

      const res = await request(ctx.app!)
        .post('/orders')
        .set('Authorization', `Bearer ${ctx.adminToken!}`)
        .send({
          type: 'takeaway',
          customerId: CUSTOMER_A_ID,
          customerAddressId: foreignAddressId,
          plannedPaymentType: 'cash',
          items: [{ productId: PRODUCT_A_ID, quantity: 1 }],
        });

      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('CUSTOMER_ADDRESS_NOT_FOUND');
    });

    // ----------------------------------------------------------------
    // 5. POST /orders — items[] boş → 400 (zod min 1)
    // ----------------------------------------------------------------
    it('5. POST /orders items boş array → 400', async () => {
      const res = await request(ctx.app!)
        .post('/orders')
        .set('Authorization', `Bearer ${ctx.adminToken!}`)
        .send({
          type: 'takeaway',
          customerId: CUSTOMER_A_ID,
          plannedPaymentType: 'cash',
          items: [],
        });

      expect(res.status).toBe(400);
    });

    // ----------------------------------------------------------------
    // 6. POST /orders — items[].productId tenant B'nin → 404 PRODUCT_NOT_FOUND
    // ----------------------------------------------------------------
    it('6. POST /orders productId tenant B → 404 PRODUCT_NOT_FOUND', async () => {
      // Tenant B'ye product seed
      const tenantBProductId = randomUUID();
      const tenantBCategoryId = randomUUID();
      await ctx.db!
        .insertInto('categories')
        .values({
          id: tenantBCategoryId,
          tenant_id: TENANT_B_ID,
          name: 'B Kategori',
          sort_order: 1,
        })
        .execute();
      await ctx.db!
        .insertInto('products')
        .values({
          id: tenantBProductId,
          tenant_id: TENANT_B_ID,
          category_id: tenantBCategoryId,
          name: 'B Ürün',
          price_cents: 5000,
          is_active: true,
        })
        .execute();

      const res = await request(ctx.app!)
        .post('/orders')
        .set('Authorization', `Bearer ${ctx.adminToken!}`)
        .send({
          type: 'takeaway',
          customerId: CUSTOMER_A_ID,
          plannedPaymentType: 'cash',
          items: [{ productId: tenantBProductId, quantity: 1 }],
        });

      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('PRODUCT_NOT_FOUND');
    });

    // ----------------------------------------------------------------
    // 7. POST /orders — plannedPaymentType eksik → 400
    // ----------------------------------------------------------------
    it('7. POST /orders plannedPaymentType eksik → 400', async () => {
      const res = await request(ctx.app!)
        .post('/orders')
        .set('Authorization', `Bearer ${ctx.adminToken!}`)
        .send({
          type: 'takeaway',
          customerId: CUSTOMER_A_ID,
          items: [{ productId: PRODUCT_A_ID, quantity: 1 }],
        });

      expect(res.status).toBe(400);
    });

    // ----------------------------------------------------------------
    // 8. GET /orders?type=takeaway&status=open — tenant izolasyon
    // ----------------------------------------------------------------
    it('8. GET /orders?type=takeaway&status=open → liste, tenant B siparişi yok', async () => {
      // Tenant B için DB'de doğrudan order seed et
      const tenantBOrderId = randomUUID();

      // Tenant B'nin tenant_settings timezone gerekiyor; zaten seeded.
      // store_date hesabı için DB trigger'a güveniyoruz; explicit veriyoruz.
      await ctx.db!
        .insertInto('order_no_counters')
        .values({
          tenant_id: TENANT_B_ID,
          business_date: new Date('2026-01-01'),
          last_no: 1,
        })
        .onConflict((oc) => oc.doNothing())
        .execute();

      await ctx.db!
        .insertInto('orders')
        .values({
          id: tenantBOrderId,
          tenant_id: TENANT_B_ID,
          table_id: null,
          customer_id: CUSTOMER_B_ID,
          order_type: 'takeaway',
          status: 'open',
          order_no: 1,
          store_date: new Date('2026-01-01'),
          total_cents: 10000,
          takeaway_stage: 'preparing',
          planned_payment_type: 'cash',
          delivery_address_snapshot: null,
          delivery_note: null,
        })
        .execute();

      const res = await request(ctx.app!)
        .get('/orders?type=takeaway&status=open')
        .set('Authorization', `Bearer ${ctx.adminToken!}`);

      expect(res.status).toBe(200);
      const ids = (res.body.data as Array<{ id: string }>).map((r) => r.id);
      expect(ids).not.toContain(tenantBOrderId);
    });

    // ----------------------------------------------------------------
    // 9. PATCH /orders/:id/takeaway-stage preparing→out_for_delivery (cashier)
    // ----------------------------------------------------------------
    it('9. PATCH takeaway-stage preparing→out_for_delivery (cashier) → 200, DB check', async () => {
      // Create an order to transition
      const createRes = await request(ctx.app!)
        .post('/orders')
        .set('Authorization', `Bearer ${ctx.adminToken!}`)
        .send({
          type: 'takeaway',
          customerId: CUSTOMER_A_ID,
          plannedPaymentType: 'cash',
          items: [{ productId: PRODUCT_A_ID, quantity: 1 }],
        });
      expect(createRes.status).toBe(201);
      const orderId = createRes.body.data.id as string;

      const res = await request(ctx.app!)
        .patch(`/orders/${orderId}/takeaway-stage`)
        .set('Authorization', `Bearer ${ctx.cashierToken!}`)
        .send({ stage: 'out_for_delivery' });

      expect(res.status).toBe(200);
      expect(res.body.data.takeawayStage).toBe('out_for_delivery');
      expect(res.body.data.status).toBe('open'); // not yet paid

      // DB check
      const row = await ctx.db!
        .selectFrom('orders')
        .select(['takeaway_stage', 'status'])
        .where('id', '=', orderId)
        .executeTakeFirst();
      expect(row!.takeaway_stage).toBe('out_for_delivery');
      expect(row!.status).toBe('open');

      // No payment yet
      const payments = await ctx.db!
        .selectFrom('payments')
        .selectAll()
        .where('order_id', '=', orderId)
        .execute();
      expect(payments.length).toBe(0);
    });

    // ----------------------------------------------------------------
    // 10. PATCH out_for_delivery→delivered (cashier) → 200, status=paid, payments insert
    // ----------------------------------------------------------------
    it('10. PATCH takeaway-stage out_for_delivery→delivered → 200, status=paid, payment row', async () => {
      // Create + advance to out_for_delivery
      const createRes = await request(ctx.app!)
        .post('/orders')
        .set('Authorization', `Bearer ${ctx.adminToken!}`)
        .send({
          type: 'takeaway',
          customerId: CUSTOMER_A_ID,
          plannedPaymentType: 'card',
          items: [
            { productId: PRODUCT_A_ID, quantity: 1 },
            { productId: PRODUCT_B_ID, quantity: 1 },
          ],
        });
      expect(createRes.status).toBe(201);
      const orderId = createRes.body.data.id as string;
      const expectedTotal = 14000 + 16000; // 30000

      const step1 = await request(ctx.app!)
        .patch(`/orders/${orderId}/takeaway-stage`)
        .set('Authorization', `Bearer ${ctx.cashierToken!}`)
        .send({ stage: 'out_for_delivery' });
      expect(step1.status).toBe(200);

      // Now deliver
      const res = await request(ctx.app!)
        .patch(`/orders/${orderId}/takeaway-stage`)
        .set('Authorization', `Bearer ${ctx.cashierToken!}`)
        .send({ stage: 'delivered' });

      expect(res.status).toBe(200);
      expect(res.body.data.takeawayStage).toBe('delivered');
      expect(res.body.data.status).toBe('paid');

      // DB: stage=delivered, status=paid
      const row = await ctx.db!
        .selectFrom('orders')
        .select(['takeaway_stage', 'status', 'total_cents'])
        .where('id', '=', orderId)
        .executeTakeFirst();
      expect(row!.takeaway_stage).toBe('delivered');
      expect(row!.status).toBe('paid');
      expect(row!.total_cents).toBe(expectedTotal);

      // payments row
      const payment = await ctx.db!
        .selectFrom('payments')
        .selectAll()
        .where('order_id', '=', orderId)
        .executeTakeFirst();
      expect(payment).toBeDefined();
      // payments.idempotency_key UUID — orderId 1:1 takeaway için doğal key
      // (ADR-017 prefix string yerine, schema gereği)
      expect(payment!.idempotency_key).toBe(orderId);
      expect(payment!.amount_cents).toBe(expectedTotal);
      expect(payment!.payment_type).toBe('card');

      // audit: order.takeaway_stage_changed + order.paid
      const audits = await ctx.db!
        .selectFrom('audit_logs')
        .select('event_type')
        .where('entity_id', '=', orderId)
        .execute();
      const eventTypes = audits.map((a) => a.event_type);
      expect(eventTypes).toContain('order.takeaway_stage_changed');
      expect(eventTypes).toContain('order.paid');
    });

    // ----------------------------------------------------------------
    // 11. PATCH preparing→delivered DİREKT teslim ARTIK YASAK (ADR-017 Amd2 —
    //     kuryesiz kısayol #586/Amd1 ürün-sahibi kararıyla geri alındı) →
    //     409 INVALID_TRANSITION. Sıralı akış zorunlu: preparing →
    //     out_for_delivery → delivered. Sipariş preparing'de kalır, ödeme yok.
    // ----------------------------------------------------------------
    it('11. PATCH preparing→delivered direkt (kısayol geri alındı, Amd2) → 409 INVALID_TRANSITION, yan etki yok', async () => {
      const createRes = await request(ctx.app!)
        .post('/orders')
        .set('Authorization', `Bearer ${ctx.adminToken!}`)
        .send({
          type: 'takeaway',
          customerId: CUSTOMER_A_ID,
          plannedPaymentType: 'cash',
          items: [{ productId: PRODUCT_A_ID, quantity: 1 }],
        });
      expect(createRes.status).toBe(201);
      const orderId = createRes.body.data.id as string;

      // out_for_delivery atlanarak doğrudan delivered → reddedilir.
      const res = await request(ctx.app!)
        .patch(`/orders/${orderId}/takeaway-stage`)
        .set('Authorization', `Bearer ${ctx.cashierToken!}`)
        .send({ stage: 'delivered' });

      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('INVALID_TRANSITION');

      // DB: aşama preparing'de kaldı, ödeme/paid yan etkisi OLUŞMADI.
      const row = await ctx.db!
        .selectFrom('orders')
        .select(['takeaway_stage', 'status'])
        .where('id', '=', orderId)
        .executeTakeFirst();
      expect(row!.takeaway_stage).toBe('preparing');
      expect(row!.status).not.toBe('paid');

      const payment = await ctx.db!
        .selectFrom('payments')
        .selectAll()
        .where('order_id', '=', orderId)
        .executeTakeFirst();
      expect(payment).toBeUndefined();

      // audit: reddedilen geçiş → stage_changed/paid audit'i YAZILMAMALI.
      const audits = await ctx.db!
        .selectFrom('audit_logs')
        .select('event_type')
        .where('entity_id', '=', orderId)
        .execute();
      const eventTypes = audits.map((a) => a.event_type);
      expect(eventTypes).not.toContain('order.takeaway_stage_changed');
      expect(eventTypes).not.toContain('order.paid');
    });

    // ----------------------------------------------------------------
    // 11b. PATCH geçersiz geri-yön geçişi (out_for_delivery→out_for_delivery)
    //      → 409 INVALID_TRANSITION. Geçiş matrisi yalnız ileri yönlüdür.
    // ----------------------------------------------------------------
    it('11b. PATCH out_for_delivery→out_for_delivery geçersiz → 409 INVALID_TRANSITION', async () => {
      const createRes = await request(ctx.app!)
        .post('/orders')
        .set('Authorization', `Bearer ${ctx.adminToken!}`)
        .send({
          type: 'takeaway',
          customerId: CUSTOMER_A_ID,
          plannedPaymentType: 'cash',
          items: [{ productId: PRODUCT_A_ID, quantity: 1 }],
        });
      expect(createRes.status).toBe(201);
      const orderId = createRes.body.data.id as string;

      const step1 = await request(ctx.app!)
        .patch(`/orders/${orderId}/takeaway-stage`)
        .set('Authorization', `Bearer ${ctx.cashierToken!}`)
        .send({ stage: 'out_for_delivery' });
      expect(step1.status).toBe(200);

      // Aynı aşamaya tekrar (geri-yön / no-forward) — reddedilmeli.
      const res = await request(ctx.app!)
        .patch(`/orders/${orderId}/takeaway-stage`)
        .set('Authorization', `Bearer ${ctx.cashierToken!}`)
        .send({ stage: 'out_for_delivery' });

      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('INVALID_TRANSITION');
    });

    // ----------------------------------------------------------------
    // 12. PATCH takeaway-stage waiter rolü → ⛔ SUPERSEDE (ADR-039 Amd2 K5)
    //
    // Bu test 2026-09-27'ye kadar "waiter 403 alır" invariant'ını koruyordu
    // (ADR-017 tasarımı: aşama geçişi kasa işiydi). ADR-039 Amendment 2 K5 ile
    // uç 4 role AÇILDI — mobil Mutfak ekranındaki Paket sekmesinde garson ve
    // mutfak da aşama butonlarına basabiliyor (ürün sahibi kararı).
    //
    // Test SİLİNMEDİ, TERS ÇEVRİLDİ: artık garsonun 200 aldığını doğrular.
    // Böylece uç yanlışlıkla yeniden kısıtlanırsa kırmızı olur ve yeni
    // davranış da guard altında kalır. Geçişin tam matrisi + para sınırı
    // aşağıdaki "ADR-039 Amd2 K5" describe'ında.
    // ----------------------------------------------------------------
    it('12. PATCH takeaway-stage waiter rolü → 200 (ADR-039 Amd2 K5 ile açıldı)', async () => {
      const createRes = await request(ctx.app!)
        .post('/orders')
        .set('Authorization', `Bearer ${ctx.adminToken!}`)
        .send({
          type: 'takeaway',
          customerId: CUSTOMER_A_ID,
          plannedPaymentType: 'cash',
          items: [{ productId: PRODUCT_A_ID, quantity: 1 }],
        });
      expect(createRes.status).toBe(201);
      const orderId = createRes.body.data.id as string;

      const res = await request(ctx.app!)
        .patch(`/orders/${orderId}/takeaway-stage`)
        .set('Authorization', `Bearer ${ctx.waiterToken!}`)
        .send({ stage: 'out_for_delivery' });

      expect(res.status).toBe(200);
      expect(res.body.data.takeawayStage).toBe('out_for_delivery');
    });

    // ----------------------------------------------------------------
    // 13. POST /orders/:id/cancel admin, preparing+open → 200, status=cancelled
    // ----------------------------------------------------------------
    it('13. POST /orders/:id/cancel admin, preparing+open → 200, DB cancelled + audit', async () => {
      const createRes = await request(ctx.app!)
        .post('/orders')
        .set('Authorization', `Bearer ${ctx.adminToken!}`)
        .send({
          type: 'takeaway',
          customerId: CUSTOMER_A_ID,
          plannedPaymentType: 'cash',
          items: [{ productId: PRODUCT_A_ID, quantity: 3 }],
        });
      expect(createRes.status).toBe(201);
      const orderId = createRes.body.data.id as string;

      const res = await request(ctx.app!)
        .post(`/orders/${orderId}/cancel`)
        .set('Authorization', `Bearer ${ctx.adminToken!}`);

      expect(res.status).toBe(200);
      expect(res.body.data.status).toBe('cancelled');

      // DB check
      const row = await ctx.db!
        .selectFrom('orders')
        .select(['status'])
        .where('id', '=', orderId)
        .executeTakeFirst();
      expect(row!.status).toBe('cancelled');

      // audit
      const audit = await ctx.db!
        .selectFrom('audit_logs')
        .selectAll()
        .where('entity_id', '=', orderId)
        .where('event_type', '=', 'order.cancelled')
        .executeTakeFirst();
      expect(audit).toBeDefined();
    });

    // ----------------------------------------------------------------
    // 14. POST /orders/:id/cancel admin, delivered sipariş → 409 INVALID_STATE
    // ----------------------------------------------------------------
    it('14. POST /orders/:id/cancel admin, delivered sipariş → 409 INVALID_STATE', async () => {
      // Create + advance to delivered
      const createRes = await request(ctx.app!)
        .post('/orders')
        .set('Authorization', `Bearer ${ctx.adminToken!}`)
        .send({
          type: 'takeaway',
          customerId: CUSTOMER_A_ID,
          plannedPaymentType: 'cash',
          items: [{ productId: PRODUCT_A_ID, quantity: 1 }],
        });
      expect(createRes.status).toBe(201);
      const orderId = createRes.body.data.id as string;

      await request(ctx.app!)
        .patch(`/orders/${orderId}/takeaway-stage`)
        .set('Authorization', `Bearer ${ctx.cashierToken!}`)
        .send({ stage: 'out_for_delivery' });
      await request(ctx.app!)
        .patch(`/orders/${orderId}/takeaway-stage`)
        .set('Authorization', `Bearer ${ctx.cashierToken!}`)
        .send({ stage: 'delivered' });

      const res = await request(ctx.app!)
        .post(`/orders/${orderId}/cancel`)
        .set('Authorization', `Bearer ${ctx.adminToken!}`);

      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('INVALID_STATE');
    });

    // ----------------------------------------------------------------
    // 15. POST /orders/:id/cancel cashier rolü → 200 (ADR-027 Amd2 K2)
    //
    // DAVRANIŞ DEĞİŞTİ (2026-07-20). Bu test eskiden 403 bekliyordu
    // (ADR-034 B2: iptal admin-only). ADR-027 Amendment 2 kapıyı ROLDEN
    // PARA DURUMUNA taşıdı: iptali kim yaptığı değil, adisyonun ödemesi
    // alınmış olup olmadığı belirleyici. Kasiyer + garson artık ödemesiz
    // adisyonu iptal edebilir; aktif ödemesi olanı ise ADMIN DAHİL kimse
    // edemez (`ORDER_HAS_PAYMENTS` — orders-cancel-payment-guard.test.ts).
    // ----------------------------------------------------------------
    it('15. POST /orders/:id/cancel cashier rolü → 200 (ADR-027 Amd2 K2)', async () => {
      const createRes = await request(ctx.app!)
        .post('/orders')
        .set('Authorization', `Bearer ${ctx.adminToken!}`)
        .send({
          type: 'takeaway',
          customerId: CUSTOMER_A_ID,
          plannedPaymentType: 'cash',
          items: [{ productId: PRODUCT_A_ID, quantity: 1 }],
        });
      expect(createRes.status).toBe(201);
      const orderId = createRes.body.data.id as string;

      const res = await request(ctx.app!)
        .post(`/orders/${orderId}/cancel`)
        .set('Authorization', `Bearer ${ctx.cashierToken!}`)
        .send({ reason: 'customer_left' });

      expect(res.status).toBe(200);
      // Paket iptali de tür kısıtına takılmaz (K6 düştü — ürün sahibi kararı).
      const row = await ctx.db!
        .selectFrom('orders')
        .select(['status'])
        .where('id', '=', orderId)
        .executeTakeFirstOrThrow();
      expect(row.status).toBe('cancelled');
    });

    // ----------------------------------------------------------------
    // Paket akışı kalem-snapshot paritesi (dine_in ile aynı olmalı).
    //
    // Regresyon: takeaway handler kendi ürün-çözümleme döngüsünü
    // kullanıyordu ve `variantId` + `selectedAttributes`'i SESSİZCE
    // düşürüyordu → mutfağa yanlış porsiyon + fiyat farkı tahsil
    // edilmiyordu (S104, canlıda tespit: 4/4 paket kaleminde
    // variant_name_snapshot BOŞ, fiyat taban).
    // ----------------------------------------------------------------
    describe('kalem snapshot paritesi (porsiyon + özellik)', () => {
      it('porsiyon (variantId) snapshot\'lanır ve fiyat deltası uygulanır', async () => {
        const res = await request(ctx.app!)
          .post('/orders')
          .set('Authorization', `Bearer ${ctx.adminToken!}`)
          .send({
            type: 'takeaway',
            customerId: CUSTOMER_A_ID,
            plannedPaymentType: 'cash',
            items: [
              { productId: PRODUCT_A_ID, quantity: 2, variantId: VARIANT_A_ID },
            ],
          });

        expect(res.status).toBe(201);
        // 14000 taban + 7000 delta = 21000; × 2 = 42000
        expect(res.body.data.totalCents).toBe(42000);

        const item = await ctx.db!
          .selectFrom('order_items')
          .select([
            'variant_id_snapshot',
            'variant_name_snapshot',
            'variant_price_delta_cents_snapshot',
            'unit_price_cents',
            'total_cents',
            'category_name_snapshot',
          ])
          .where('order_id', '=', res.body.data.id as string)
          .executeTakeFirstOrThrow();

        expect(item.variant_id_snapshot).toBe(VARIANT_A_ID);
        expect(item.variant_name_snapshot).toBe('Bir buçuk');
        expect(item.variant_price_delta_cents_snapshot).toBe(7000);
        expect(item.unit_price_cents).toBe(21000);
        expect(item.total_cents).toBe(42000);
        // Kategori snapshot'ı da dolmalı (mutfak fişi + rapor).
        expect(item.category_name_snapshot).toBe('Pideler');
      });

      it('ek ücretli özellik seçimi fiyata yansır ve snapshot\'lanır', async () => {
        const res = await request(ctx.app!)
          .post('/orders')
          .set('Authorization', `Bearer ${ctx.adminToken!}`)
          .send({
            type: 'takeaway',
            customerId: CUSTOMER_A_ID,
            plannedPaymentType: 'cash',
            items: [
              {
                productId: PRODUCT_A_ID,
                quantity: 1,
                selectedAttributes: [
                  { groupId: ATTR_GROUP_ID, optionId: ATTR_OPTION_ID },
                ],
              },
            ],
          });

        expect(res.status).toBe(201);
        // 14000 taban + 2500 ekstra
        expect(res.body.data.totalCents).toBe(16500);

        const item = await ctx.db!
          .selectFrom('order_items')
          .select(['id', 'unit_price_cents'])
          .where('order_id', '=', res.body.data.id as string)
          .executeTakeFirstOrThrow();
        expect(item.unit_price_cents).toBe(16500);

        const attrs = await ctx.db!
          .selectFrom('order_item_attributes')
          .select(['option_name_snapshot', 'extra_price_cents_snapshot'])
          .where('order_item_id', '=', item.id)
          .execute();
        expect(attrs).toHaveLength(1);
        expect(attrs[0]!.option_name_snapshot).toBe('Ekstra kaşar');
        expect(attrs[0]!.extra_price_cents_snapshot).toBe(2500);
      });

      it('başka ürünün porsiyonu 400 VARIANT_NOT_FOUND (dine_in paritesi)', async () => {
        const res = await request(ctx.app!)
          .post('/orders')
          .set('Authorization', `Bearer ${ctx.adminToken!}`)
          .send({
            type: 'takeaway',
            customerId: CUSTOMER_A_ID,
            plannedPaymentType: 'cash',
            items: [
              { productId: PRODUCT_A_ID, quantity: 1, variantId: VARIANT_B_ID },
            ],
          });

        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('VARIANT_NOT_FOUND');
      });
    });

    // ================================================================
    // ADR-039 Amendment 2 K5 — takeaway-stage 4 ROLE ACILDI (waiter + kitchen)
    // ================================================================
    describe('ADR-039 Amd2 K5 — asama gecisi waiter + kitchen', () => {
      async function createTakeawayOrder(): Promise<string> {
        const res = await request(ctx.app!)
          .post('/orders')
          .set('Authorization', `Bearer ${ctx.adminToken!}`)
          .send({
            type: 'takeaway',
            customerId: CUSTOMER_A_ID,
            plannedPaymentType: 'cash',
            items: [{ productId: PRODUCT_A_ID, quantity: 1 }],
          });
        expect(res.status).toBe(201);
        return res.body.data.id as string;
      }

      it('waiter: preparing -> out_for_delivery -> delivered = 200 + odeme satiri', async () => {
        const orderId = await createTakeawayOrder();

        const out = await request(ctx.app!)
          .patch(`/orders/${orderId}/takeaway-stage`)
          .set('Authorization', `Bearer ${ctx.waiterToken!}`)
          .send({ stage: 'out_for_delivery' });
        expect(out.status).toBe(200);
        expect(out.body.data.takeawayStage).toBe('out_for_delivery');

        const done = await request(ctx.app!)
          .patch(`/orders/${orderId}/takeaway-stage`)
          .set('Authorization', `Bearer ${ctx.waiterToken!}`)
          .send({ stage: 'delivered' });
        expect(done.status).toBe(200);
        expect(done.body.data.status).toBe('paid');

        // K5.2'nin somut sonucu: garsonun tiklamasi odeme satiri yazdi.
        const payments = await ctx.db!
          .selectFrom('payments')
          .select(['id'])
          .where('order_id', '=', orderId)
          .execute();
        expect(payments.length).toBe(1);
      });

      it('kitchen: preparing -> out_for_delivery -> delivered = 200 + odeme satiri', async () => {
        const orderId = await createTakeawayOrder();

        const out = await request(ctx.app!)
          .patch(`/orders/${orderId}/takeaway-stage`)
          .set('Authorization', `Bearer ${ctx.kitchenToken!}`)
          .send({ stage: 'out_for_delivery' });
        expect(out.status).toBe(200);

        const done = await request(ctx.app!)
          .patch(`/orders/${orderId}/takeaway-stage`)
          .set('Authorization', `Bearer ${ctx.kitchenToken!}`)
          .send({ stage: 'delivered' });
        expect(done.status).toBe(200);
        expect(done.body.data.status).toBe('paid');

        const payments = await ctx.db!
          .selectFrom('payments')
          .select(['id'])
          .where('order_id', '=', orderId)
          .execute();
        expect(payments.length).toBe(1);
      });

      it('sirali akis yeni rollerde de zorunlu: kitchen preparing -> delivered = 409', async () => {
        const orderId = await createTakeawayOrder();
        const res = await request(ctx.app!)
          .patch(`/orders/${orderId}/takeaway-stage`)
          .set('Authorization', `Bearer ${ctx.kitchenToken!}`)
          .send({ stage: 'delivered' });
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('INVALID_TRANSITION');
      });

      // ------------------------------------------------------------
      // GUVENLIK KAPISI BULGULARI (ADR-039 Amd2, S130) — kapatildi
      // ------------------------------------------------------------
      it('KVKK: kitchen yanitinda customerPhone + adres MASKELI, cashier icin dolu', async () => {
        const orderId = await createTakeawayOrder();

        // kitchen — ADR-039 K10: mutfagin musteri verisiyle isi yok.
        const k = await request(ctx.app!)
          .patch(`/orders/${orderId}/takeaway-stage`)
          .set('Authorization', `Bearer ${ctx.kitchenToken!}`)
          .send({ stage: 'out_for_delivery' });
        expect(k.status).toBe(200);
        expect(k.body.data.customerPhone).toBeNull();
        expect(k.body.data.deliveryAddressSnapshot).toBeNull();
        expect(k.body.data.deliveryNote).toBeNull();
        // Ad maskelenmez — paketi dogru kisiye vermek icin gerekli (KDS emsali).
        expect(k.body.data.customerName).not.toBeNull();

        // cashier — ayni ucta telefon DOLU olmali (maske role-ozgu).
        const c = await request(ctx.app!)
          .patch(`/orders/${orderId}/takeaway-stage`)
          .set('Authorization', `Bearer ${ctx.cashierToken!}`)
          .send({ stage: 'delivered' });
        expect(c.status).toBe(200);
        expect(c.body.data.customerPhone).not.toBeNull();
      });

      it('hesap verebilirlik: delivered odemesi created_by_user_id ile yazilir', async () => {
        const orderId = await createTakeawayOrder();
        await request(ctx.app!)
          .patch(`/orders/${orderId}/takeaway-stage`)
          .set('Authorization', `Bearer ${ctx.kitchenToken!}`)
          .send({ stage: 'out_for_delivery' });
        const done = await request(ctx.app!)
          .patch(`/orders/${orderId}/takeaway-stage`)
          .set('Authorization', `Bearer ${ctx.kitchenToken!}`)
          .send({ stage: 'delivered' });
        expect(done.status).toBe(200);

        const rows = await ctx.db!
          .selectFrom('payments')
          .select(['created_by_user_id'])
          .where('order_id', '=', orderId)
          .execute();
        expect(rows.length).toBe(1);
        // Kim tesliminden yazdi: payments satirindan cevaplanabilmeli.
        expect(rows[0]!.created_by_user_id).toBe(KITCHEN_ID);
      });

      it('cift dokunma: ard arda iki delivered = 200 + 409, odeme satiri TAM 1', async () => {
        const orderId = await createTakeawayOrder();
        await request(ctx.app!)
          .patch(`/orders/${orderId}/takeaway-stage`)
          .set('Authorization', `Bearer ${ctx.kitchenToken!}`)
          .send({ stage: 'out_for_delivery' });

        const first = await request(ctx.app!)
          .patch(`/orders/${orderId}/takeaway-stage`)
          .set('Authorization', `Bearer ${ctx.kitchenToken!}`)
          .send({ stage: 'delivered' });
        const second = await request(ctx.app!)
          .patch(`/orders/${orderId}/takeaway-stage`)
          .set('Authorization', `Bearer ${ctx.kitchenToken!}`)
          .send({ stage: 'delivered' });

        expect(first.status).toBe(200);
        expect(second.status).toBe(409);

        const payments = await ctx.db!
          .selectFrom('payments')
          .select(['id'])
          .where('order_id', '=', orderId)
          .execute();
        expect(payments.length).toBe(1);
      });

      // ------------------------------------------------------------
      // 2026-11-26 — FAZLA TAHSİLAT: teslimde sipariş TOPLAMI yazılıyordu;
      // teslimden önce kısmi ödeme alınmış pakette müşteri iki kez ödemiş
      // görünüyordu. Doğrusu: yalnız KALAN tahsil edilir (normal kapanış
      // yolu `pay_and_close` paritesi), audit `order.paid` da kalanı yazar.
      // ------------------------------------------------------------
      // ADR-017 Amd4 (N-10): the API no longer accepts a pre-delivery payment on
      // a takeaway → the legacy row this defence exists for is written straight
      // to the DB (fixture), the delivery path is still exercised through the API.
      async function payPartialTakeaway(
        orderId: string,
        amountCents: number,
        idempotencyKey: string = randomUUID(),
      ): Promise<void> {
        await ctx.db!
          .insertInto('payments')
          .values({
            id: randomUUID(),
            tenant_id: TENANT_ID,
            order_id: orderId,
            payment_type: 'card',
            payment_scope: 'partial',
            amount_cents: amountCents,
            idempotency_key: idempotencyKey,
            created_by_user_id: CASHIER_ID,
          })
          .execute();
      }
      async function deliver(orderId: string): Promise<void> {
        for (const stage of ['out_for_delivery', 'delivered'] as const) {
          const r = await request(ctx.app!)
            .patch(`/orders/${orderId}/takeaway-stage`)
            .set('Authorization', `Bearer ${ctx.cashierToken!}`)
            .send({ stage });
          expect(r.status).toBe(200);
        }
      }

      it('kısmi ödemeli paket teslimde yalnız KALANI tahsil eder — toplam tahsilat = sipariş toplamı', async () => {
        const orderId = await createTakeawayOrder();
        const { total_cents: total } = await ctx.db!
          .selectFrom('orders')
          .select('total_cents')
          .where('id', '=', orderId)
          .executeTakeFirstOrThrow();
        const partial = 5000;
        expect(total).toBeGreaterThan(partial);

        await payPartialTakeaway(orderId, partial);
        await deliver(orderId);

        const rows = await ctx.db!
          .selectFrom('payments')
          .select(['amount_cents', 'payment_type', 'payment_scope'])
          .where('order_id', '=', orderId)
          .where('voided_at', 'is', null)
          .orderBy('created_at', 'asc')
          .execute();
        expect(rows.length).toBe(2);
        const sum = rows.reduce((s, r) => s + r.amount_cents, 0);
        expect(sum).toBe(total); // fazla tahsilat YOK
        expect(rows[1]!.amount_cents).toBe(total - partial); // teslimde yalnız kalan
        expect(rows[1]!.payment_scope).toBe('full'); // kapanış ödemesi (pay_and_close paritesi)

        // Audit "teslimde ne tahsil edildi" sorusunu doğru cevaplar.
        const paidAudit = await ctx.db!
          .selectFrom('audit_logs')
          .select('payload')
          .where('entity_id', '=', orderId)
          .where('event_type', '=', 'order.paid')
          .executeTakeFirstOrThrow();
        expect((paidAudit.payload as { amount_cents: number }).amount_cents).toBe(
          total - partial,
        );
      });

      it('teslim ödemesinin anahtarı başka ödemece kullanılmışsa sessizce atlanmaz — teslim geri alınır, kalan kaybolmaz', async () => {
        const orderId = await createTakeawayOrder();
        // Eski bir kısmi ödeme anahtar olarak siparişin kendi id'sini taşıyor
        // (POST /payments istemci UUID'sini kabul ederdi) → teslim ödemesiyle
        // çakışır. ADR-017 Amd4 sonrası API bunu reddettiği için legacy fixture.
        await payPartialTakeaway(orderId, 5000, orderId);

        const out = await request(ctx.app!)
          .patch(`/orders/${orderId}/takeaway-stage`)
          .set('Authorization', `Bearer ${ctx.cashierToken!}`)
          .send({ stage: 'out_for_delivery' });
        expect(out.status).toBe(200);
        const done = await request(ctx.app!)
          .patch(`/orders/${orderId}/takeaway-stage`)
          .set('Authorization', `Bearer ${ctx.cashierToken!}`)
          .send({ stage: 'delivered' });
        expect(done.status).toBe(500); // fail-closed

        const order = await ctx.db!
          .selectFrom('orders')
          .select(['status', 'takeaway_stage'])
          .where('id', '=', orderId)
          .executeTakeFirstOrThrow();
        expect(order.status).toBe('open'); // "ödendi" olmadı
        expect(order.takeaway_stage).toBe('out_for_delivery');
        const rows = await ctx.db!
          .selectFrom('payments')
          .select('amount_cents')
          .where('order_id', '=', orderId)
          .execute();
        expect(rows.map((r) => r.amount_cents)).toEqual([5000]);
      });

      it('kapatılmadan tamamı ödenmiş paket teslimde EK ödeme yazmaz, yine kapanır', async () => {
        const orderId = await createTakeawayOrder();
        const { total_cents: total } = await ctx.db!
          .selectFrom('orders')
          .select('total_cents')
          .where('id', '=', orderId)
          .executeTakeFirstOrThrow();
        await payPartialTakeaway(orderId, total);
        const before = await ctx.db!
          .selectFrom('orders')
          .select('status')
          .where('id', '=', orderId)
          .executeTakeFirstOrThrow();
        // Bu senaryo yalnız "ödeme sipariş açık kalırken yapıldıysa" anlamlı.
        expect(before.status).toBe('open');

        await deliver(orderId);

        const rows = await ctx.db!
          .selectFrom('payments')
          .select(['amount_cents'])
          .where('order_id', '=', orderId)
          .where('voided_at', 'is', null)
          .execute();
        expect(rows.length).toBe(1); // teslimde yeni satır YOK
        expect(rows[0]!.amount_cents).toBe(total);
        const after = await ctx.db!
          .selectFrom('orders')
          .select(['status', 'takeaway_stage'])
          .where('id', '=', orderId)
          .executeTakeFirstOrThrow();
        expect(after.status).toBe('paid');
        expect(after.takeaway_stage).toBe('delivered');
      });

      it('sinir: kitchen siparis iptali = 403', async () => {
        const orderId = await createTakeawayOrder();
        const res = await request(ctx.app!)
          .post(`/orders/${orderId}/cancel`)
          .set('Authorization', `Bearer ${ctx.kitchenToken!}`)
          .send({ reason: 'test' });
        expect(res.status).toBe(403);
      });

      it('sinir: kitchen POST /orders (siparis olusturma) = 403', async () => {
        const res = await request(ctx.app!)
          .post('/orders')
          .set('Authorization', `Bearer ${ctx.kitchenToken!}`)
          .send({
            type: 'takeaway',
            customerId: CUSTOMER_A_ID,
            plannedPaymentType: 'cash',
            items: [{ productId: PRODUCT_A_ID, quantity: 1 }],
          });
        expect(res.status).toBe(403);
      });

      // ------------------------------------------------------------
      // SESSIZ-GENISLETME REGRESYONU (ADR-039 Amd2 DoD 18) — kritik.
      // Asama ucunun acilmasi, para/siparis uclarini ACMAMALI.
      // ------------------------------------------------------------
      it('sinir: kitchen POST /payments = 403 (para yazma ucu acilmadi)', async () => {
        const orderId = await createTakeawayOrder();
        const res = await request(ctx.app!)
          .post('/payments')
          .set('Authorization', `Bearer ${ctx.kitchenToken!}`)
          .send({ orderId, paymentType: 'cash', amountCents: 1 });
        expect(res.status).toBe(403);
      });

      it('sinir: waiter + kitchen odeme void = 403 (ADR-033 admin/cashier)', async () => {
        for (const token of [ctx.waiterToken!, ctx.kitchenToken!]) {
          const res = await request(ctx.app!)
            .post(`/payments/${randomUUID()}/void`)
            .set('Authorization', `Bearer ${token}`)
            .send({ reason: 'test' });
          // 403 authorize'dan gelir; 404 gelirse yetki GECMIS demektir.
          expect(res.status).toBe(403);
        }
      });

      it('sinir: waiter + kitchen PATCH /orders/:id = 403', async () => {
        const orderId = await createTakeawayOrder();
        for (const token of [ctx.waiterToken!, ctx.kitchenToken!]) {
          const res = await request(ctx.app!)
            .patch(`/orders/${orderId}`)
            .set('Authorization', `Bearer ${token}`)
            .send({ status: 'cancelled' });
          expect(res.status).toBe(403);
        }
      });
    });
  },
);
