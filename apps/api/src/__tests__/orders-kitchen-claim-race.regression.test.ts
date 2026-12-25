/**
 * Denetim N-14 (Codex F3-02) — mutfak ve iptal fişinin kalem listesi işlemle
 * sabitlenmiyordu.
 *
 *   1. Aynı adisyona eşzamanlı iki kalem ekleme: iki istek de commit sonrası
 *      `status='new'` kalemleri AYRI bir işlemde seçip durum koşulu olmadan
 *      `sent` yapıyordu → aynı kalem iki mutfak fişine giriyordu.
 *   2. `claimNewKitchenItemsTx`: seçim + `sent` işaretlemesi tek atomik UPDATE;
 *      iptal edilmiş kalem `sent`'e geri dönemez, ikinci çağrı boş döner.
 *   3. `cancelOrderTx` / `cancelTakeawayOrder`: iptal fişi listesi kilit
 *      altında, iptali yapan UPDATE'ten (`cancelledItemIds`) gelir.
 *
 * Yalnız lokal pos_test (DATABASE_URL yoksa skip).
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type { Pool } from 'pg';
import type { Kysely } from 'kysely';
import {
  createKysely,
  createOrdersRepository,
  createPool,
  withTenant,
  type DB,
} from '@restoran-pos/db';
import { buildApp } from '../app';
import { createAppTenantPool } from './helpers/appTenantPool';
import { hashPassword } from '../auth/password';

const DB_URL = process.env['DATABASE_URL'];
const ACCESS_SECRET = 'test-secret-min-32-chars-please-be-long-enough';

const TENANT_ID = randomUUID();
const ADMIN_ID = randomUUID();
const ADMIN_EMAIL = `admin-n14-${randomUUID().slice(0, 8)}@example.com`;
const ADMIN_PASSWORD = 'adminpass1234';
const TABLE_ID = randomUUID();
const CUSTOMER_ID = randomUUID();
const KITCHEN_CATEGORY_ID = randomUUID();
const DRINK_CATEGORY_ID = randomUUID();
const PIDE_ID = randomUUID();
const AYRAN_ID = randomUUID();

const RACE_ROUNDS = 20;

describe.skipIf(DB_URL === undefined || DB_URL.length === 0)(
  'N-14: mutfak/iptal fişi kalem listesi işlemle sabit',
  () => {
    let pool: Pool;
    let db: Kysely<DB>;
    let appDb: Kysely<DB> | undefined;
    let app: Express;
    let adminToken: string;
    let prevBypass: string | undefined;

    /** Siparişin mutfak (variant'sız) fişlerindeki toplam kalem sayısı. */
    async function kitchenItemCount(orderId: string): Promise<number> {
      const rows = await db
        .selectFrom('print_jobs')
        .select(['payload'])
        .where('tenant_id', '=', TENANT_ID)
        .execute();
      let total = 0;
      for (const r of rows) {
        const p = r.payload as {
          meta?: { variant?: string; itemCount?: number; orderId?: string };
        };
        if (p.meta?.orderId !== orderId) continue;
        if (p.meta.variant !== undefined) continue; // iptal fişi değil
        total += p.meta.itemCount ?? 0;
      }
      return total;
    }

    async function createDineInOrder(
      items: Array<{ productId: string; quantity: number }>,
    ): Promise<{ orderId: string; itemIds: string[] }> {
      // Testler bağımsız: önceki testten açık kalan masa adisyonu kapatılır.
      await db
        .updateTable('orders')
        .set({ status: 'cancelled' })
        .where('tenant_id', '=', TENANT_ID)
        .where('table_id', '=', TABLE_ID)
        .where('status', '=', 'open')
        .execute();
      const res = await request(app)
        .post('/orders')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ tableId: TABLE_ID, orderType: 'dine_in', items });
      expect(res.status).toBe(201);
      const body = res.body as {
        data: { order: { id: string }; items: Array<{ id: string }> };
      };
      return {
        orderId: body.data.order.id,
        itemIds: body.data.items.map((it) => it.id),
      };
    }

    async function closeOrder(orderId: string): Promise<void> {
      await request(app)
        .patch(`/orders/${orderId}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ status: 'cancelled' });
    }

    async function itemStatus(itemId: string): Promise<string> {
      const row = await db
        .selectFrom('order_items')
        .select(['status'])
        .where('id', '=', itemId)
        .executeTakeFirstOrThrow();
      return row.status;
    }

    beforeAll(async () => {
      prevBypass = process.env['E2E_BYPASS_LOGIN_LIMIT'];
      process.env['E2E_BYPASS_LOGIN_LIMIT'] = '1';
      pool = createPool({ connectionString: DB_URL! });
      db = createKysely(pool);
      // ADR-041 F3a — app app_tenant (NOBYPASSRLS) altında; seed superuser db.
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
        .values({ id: TENANT_ID, name: 'N-14 Tenant', slug: `n14-${TENANT_ID.slice(0, 8)}` })
        .execute();
      await db.insertInto('tenant_settings').values({ tenant_id: TENANT_ID }).execute();
      await db
        .insertInto('users')
        .values({
          id: ADMIN_ID,
          tenant_id: TENANT_ID,
          email: ADMIN_EMAIL,
          username: `admin-n14-${TENANT_ID.slice(0, 6)}`,
          password_hash: await hashPassword(ADMIN_PASSWORD),
          role: 'admin',
        })
        .execute();
      await db
        .insertInto('tables')
        .values({ id: TABLE_ID, tenant_id: TENANT_ID, code: `M-N14-${TENANT_ID.slice(0, 6)}`, capacity: 4 })
        .execute();
      await db
        .insertInto('customers')
        .values({ id: CUSTOMER_ID, tenant_id: TENANT_ID, full_name: 'Paket Müşterisi', is_blacklisted: false })
        .execute();
      await db
        .insertInto('categories')
        .values([
          { id: KITCHEN_CATEGORY_ID, tenant_id: TENANT_ID, name: 'Pideler' },
          { id: DRINK_CATEGORY_ID, tenant_id: TENANT_ID, name: 'İçecekler', kitchen_print: false },
        ])
        .execute();
      await db
        .insertInto('products')
        .values([
          { id: PIDE_ID, tenant_id: TENANT_ID, category_id: KITCHEN_CATEGORY_ID, name: 'Kaşarlı Pide', price_cents: 17000 },
          { id: AYRAN_ID, tenant_id: TENANT_ID, category_id: DRINK_CATEGORY_ID, name: 'Ayran', price_cents: 3000 },
        ])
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
      await db.deleteFrom('order_item_attributes').where('tenant_id', '=', TENANT_ID).execute();
      await db.deleteFrom('order_items').where('tenant_id', '=', TENANT_ID).execute();
      await db.deleteFrom('orders').where('tenant_id', '=', TENANT_ID).execute();
      await db.deleteFrom('order_no_counters').where('tenant_id', '=', TENANT_ID).execute();
      await db.deleteFrom('audit_logs').where('tenant_id', '=', TENANT_ID).execute();
      await db.deleteFrom('products').where('tenant_id', '=', TENANT_ID).execute();
      await db.deleteFrom('categories').where('tenant_id', '=', TENANT_ID).execute();
      await db.deleteFrom('customers').where('tenant_id', '=', TENANT_ID).execute();
      await db.deleteFrom('tables').where('tenant_id', '=', TENANT_ID).execute();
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

    it('1: eşzamanlı iki kalem ekleme her kalemi TAM BİR mutfak fişine koyar', async () => {
      const { orderId } = await createDineInOrder([{ productId: PIDE_ID, quantity: 1 }]);
      expect(await kitchenItemCount(orderId)).toBe(1);

      const addOne = (): request.Test =>
        request(app)
          .post(`/orders/${orderId}/items`)
          .set('Authorization', `Bearer ${adminToken}`)
          .send({ items: [{ productId: PIDE_ID, quantity: 1 }] });

      for (let round = 0; round < RACE_ROUNDS; round++) {
        const [a, b] = await Promise.all([addOne(), addOne()]);
        expect(a.status).toBe(200);
        expect(b.status).toBe(200);
      }

      // 1 açılış kalemi + her turda 2 yeni kalem; hiçbiri iki kez basılmaz.
      expect(await kitchenItemCount(orderId)).toBe(1 + RACE_ROUNDS * 2);
      await closeOrder(orderId);
    });

    it('2: claimNewKitchenItemsTx yalnız new + kitchen_print kalemleri alır; iptal edilen geri dönmez; ikinci çağrı boş', async () => {
      const { orderId } = await createDineInOrder([
        { productId: PIDE_ID, quantity: 1 },
        { productId: PIDE_ID, quantity: 1 },
        { productId: AYRAN_ID, quantity: 1 },
      ]);
      // Yanıttaki kalem sırası istek sırasına bağlı değil → ürüne göre seç.
      const rows = await db
        .selectFrom('order_items')
        .select(['id', 'product_id'])
        .where('order_id', '=', orderId)
        .orderBy('id')
        .execute();
      const pides = rows.filter((r) => r.product_id === PIDE_ID).map((r) => r.id);
      const ayran = rows.find((r) => r.product_id === AYRAN_ID)!.id;
      const [freshPide, cancelledPide] = pides as [string, string];
      await db.updateTable('order_items').set({ status: 'new' }).where('id', '=', freshPide).execute();
      await db.updateTable('order_items').set({ status: 'cancelled' }).where('id', '=', cancelledPide).execute();

      const repo = createOrdersRepository(appDb!);
      const first = await withTenant(appDb!, TENANT_ID, (trx) =>
        repo.claimNewKitchenItemsTx(trx, TENANT_ID, orderId),
      );
      expect(first.map((i) => i.id)).toEqual([freshPide]);
      expect(await itemStatus(freshPide)).toBe('sent');
      expect(await itemStatus(cancelledPide)).toBe('cancelled');
      expect(await itemStatus(ayran)).toBe('new'); // içecek mutfağa gitmez

      const second = await withTenant(appDb!, TENANT_ID, (trx) =>
        repo.claimNewKitchenItemsTx(trx, TENANT_ID, orderId),
      );
      expect(second).toEqual([]);
      await closeOrder(orderId);
    });

    /**
     * ADR-013 Amd 9 — the first attempt wrote the order but died before the
     * kitchen step: items are still `new` and there is no kitchen ticket.
     */
    async function simulateCrashBeforeKitchen(orderId: string): Promise<void> {
      await db.deleteFrom('print_jobs').where('tenant_id', '=', TENANT_ID).execute();
      await db.updateTable('order_items').set({ status: 'new' }).where('order_id', '=', orderId).execute();
      expect(await kitchenItemCount(orderId)).toBe(0);
    }

    const post = (path: string, body: object): request.Test =>
      request(app).post(path).set('Authorization', `Bearer ${adminToken}`).send(body);

    it('4a: masa siparişi tekrarı eksik kalan mutfak fişini bir kez üretir', async () => {
      const first = await createDineInOrder([]);
      await closeOrder(first.orderId); // table is free
      const body = {
        tableId: TABLE_ID,
        orderType: 'dine_in',
        idempotencyKey: randomUUID(),
        items: [
          { productId: PIDE_ID, quantity: 1 },
          { productId: AYRAN_ID, quantity: 1 },
        ],
      };
      const created = await post('/orders', body);
      expect(created.status).toBe(201);
      const orderId = (created.body as { data: { order: { id: string } } }).data.order.id;
      expect(await kitchenItemCount(orderId)).toBe(1);

      // A normal retry prints nothing.
      expect((await post('/orders', body)).status).toBe(200);
      expect(await kitchenItemCount(orderId)).toBe(1);

      await simulateCrashBeforeKitchen(orderId);
      const retries = await Promise.all([post('/orders', body), post('/orders', body)]);
      expect(retries.map((r) => r.status)).toEqual([200, 200]);
      expect(await kitchenItemCount(orderId)).toBe(1); // the drink stays out, no second ticket
      await closeOrder(orderId);
    });

    it('4b: kalem ekleme tekrarı eksik kalan mutfak fişini bir kez üretir', async () => {
      const { orderId } = await createDineInOrder([{ productId: AYRAN_ID, quantity: 1 }]);
      const body = { items: [{ productId: PIDE_ID, quantity: 2 }], batchKey: randomUUID() };
      expect((await post(`/orders/${orderId}/items`, body)).status).toBe(200);
      await simulateCrashBeforeKitchen(orderId);

      const retry = await post(`/orders/${orderId}/items`, body);
      expect(retry.status).toBe(200);
      expect(await kitchenItemCount(orderId)).toBe(1);
      const items = (retry.body as { data: { items: Array<{ product_id: string; status: string }> } }).data.items;
      expect(items.find((i) => i.product_id === PIDE_ID)?.status).toBe('sent');
      expect((await post(`/orders/${orderId}/items`, body)).status).toBe(200);
      expect(await kitchenItemCount(orderId)).toBe(1);
      await closeOrder(orderId);
    });

    it('4c: paket siparişi tekrarı eksik kalan mutfak fişini bir kez üretir', async () => {
      const body = {
        type: 'takeaway',
        customerId: CUSTOMER_ID,
        plannedPaymentType: 'cash',
        idempotencyKey: randomUUID(),
        items: [{ productId: PIDE_ID, quantity: 1 }],
      };
      const created = await post('/orders', body);
      expect(created.status).toBe(201);
      const orderId = (created.body as { data: { id: string } }).data.id;
      await simulateCrashBeforeKitchen(orderId);

      expect((await post('/orders', body)).status).toBe(200);
      expect((await post('/orders', body)).status).toBe(200);
      expect(await kitchenItemCount(orderId)).toBe(1);
    });

    it('4d: kapanmış siparişin tekrarı mutfağa fiş göndermez', async () => {
      const { orderId } = await createDineInOrder([{ productId: AYRAN_ID, quantity: 1 }]);
      const body = { items: [{ productId: PIDE_ID, quantity: 1 }], batchKey: randomUUID() };
      expect((await post(`/orders/${orderId}/items`, body)).status).toBe(200);
      await simulateCrashBeforeKitchen(orderId);
      await db.updateTable('orders').set({ status: 'cancelled' }).where('id', '=', orderId).execute();

      expect((await post(`/orders/${orderId}/items`, body)).status).toBe(200);
      expect(await kitchenItemCount(orderId)).toBe(0);
    });

    it('4e: aynı anahtarla eşzamanlı istekler tek mutfak fişi üretir', async () => {
      const { orderId } = await createDineInOrder([{ productId: AYRAN_ID, quantity: 1 }]);
      for (let round = 1; round <= 10; round++) {
        const body = { items: [{ productId: PIDE_ID, quantity: 1 }], batchKey: randomUUID() };
        const both = await Promise.all([
          post(`/orders/${orderId}/items`, body),
          post(`/orders/${orderId}/items`, body),
        ]);
        expect(both.map((r) => r.status)).toEqual([200, 200]);
        expect(await kitchenItemCount(orderId)).toBe(round);
      }
      await closeOrder(orderId);
    });

    it('3a: cancelOrderTx iptal ettiği kalemleri döndürür (önceden iptal edilen hariç)', async () => {
      const { orderId, itemIds } = await createDineInOrder([
        { productId: PIDE_ID, quantity: 1 },
        { productId: PIDE_ID, quantity: 2 },
      ]);
      const [alreadyCancelled, live] = itemIds as [string, string];
      await db.updateTable('order_items').set({ status: 'cancelled' }).where('id', '=', alreadyCancelled).execute();

      const repo = createOrdersRepository(appDb!);
      const r = await withTenant(appDb!, TENANT_ID, (trx) =>
        repo.cancelOrderTx(trx, TENANT_ID, orderId),
      );
      expect(r.cancelledItemIds).toEqual([live]);
    });

    it('3b: cancelTakeawayOrder iptal ettiği kalemleri döndürür', async () => {
      const create = await request(app)
        .post('/orders')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          type: 'takeaway',
          customerId: CUSTOMER_ID,
          plannedPaymentType: 'cash',
          items: [{ productId: PIDE_ID, quantity: 1 }],
        });
      expect(create.status).toBe(201);
      // takeaway yanıtı FLAT DTO (dine_in nested — bkz. cancel-receipt-jobs).
      const orderId = (create.body as { data: { id: string } }).data.id;
      const itemIds = (
        await db.selectFrom('order_items').select(['id']).where('order_id', '=', orderId).execute()
      ).map((i) => i.id);

      const repo = createOrdersRepository(appDb!);
      const r = await withTenant(appDb!, TENANT_ID, (trx) =>
        repo.cancelTakeawayOrder(trx, TENANT_ID, orderId),
      );
      expect(r.rowCount).toBe(1);
      expect(r.cancelledItemIds).toEqual(itemIds);
    });
  },
);
