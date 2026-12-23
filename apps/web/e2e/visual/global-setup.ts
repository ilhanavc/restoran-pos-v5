/**
 * Görsel regresyon globalSetup (D12).
 *
 * Sıra:
 *   1. Smoke ile AYNI seed (`truncateAndSeed`) + auth state'leri — ayrı veri
 *      seti icat edilmez; masalar/siparişler sabit UUID'li fixture'lar.
 *   2. API üzerinden iki sipariş: paket listesi boş görünmesin diye bir paket
 *      sipariş (sahte test müşterisi, gerçek kişi verisi DEĞİL; ürün "Ayran",
 *      kitchen_print=false) ve mutfak ekranı boş kalmasın diye Masa 1'e bir
 *      masa siparişi (2× Karışık Pide — smoke S6 ile aynı akış).
 *   3. Saat sabitleme: tüm sipariş/kalem/ödeme zamanları `ANCHOR - 3 dk`'ya
 *      çekilir; testler tarayıcı saatini `ANCHOR`'a sabitler
 *      (`page.clock.setFixedTime`). Böylece masa/paket/mutfak kartlarındaki
 *      "geçen süre" sayaçları her koşuda birebir aynı ("3 dk") ve mutfak
 *      kartının süreye bağlı rengi sabit kalır. ANCHOR testlere env ile geçer
 *      (globalSetup'ta set edilen env worker'lara miras kalır).
 */

import { Pool } from 'pg';
import { request as playwrightRequest } from '@playwright/test';
import { truncateAndSeed } from '../fixtures/seed';
import { buildAuthStates } from '../fixtures/auth.setup';
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  API_BASE_URL,
  DATABASE_URL,
  PRODUCT_AYRAN_ID,
  PRODUCT_PIDE_ID,
  TABLE_1_ID,
} from '../helpers/test-data';
import { VISUAL_ANCHOR_ENV, ELAPSED_OFFSET_MS } from './visual-helpers';

async function createApiOrders(): Promise<void> {
  const ctx = await playwrightRequest.newContext({ baseURL: API_BASE_URL });
  try {
    const login = await ctx.post('/auth/login', {
      data: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
    });
    if (!login.ok()) {
      throw new Error(`[visual] admin login ${login.status()}`);
    }
    const { accessToken } = (await login.json()) as { accessToken: string };
    const headers = { Authorization: `Bearer ${accessToken}` };

    const customer = await ctx.post('/customers', {
      headers,
      data: {
        fullName: 'Görsel Test Müşterisi',
        phones: [{ rawPhone: '05550000000', isPrimary: true }],
      },
    });
    if (!customer.ok()) {
      throw new Error(
        `[visual] POST /customers ${customer.status()} ${await customer.text()}`,
      );
    }
    const customerBody = (await customer.json()) as
      | { id: string }
      | { data: { id: string } };
    const customerId =
      'data' in customerBody ? customerBody.data.id : customerBody.id;

    const order = await ctx.post('/orders', {
      headers,
      data: {
        type: 'takeaway',
        customerId,
        plannedPaymentType: 'cash',
        items: [{ productId: PRODUCT_AYRAN_ID, quantity: 2 }],
      },
    });
    if (!order.ok()) {
      throw new Error(
        `[visual] POST /orders takeaway ${order.status()} ${await order.text()}`,
      );
    }

    // Mutfak ekranı: seed siparişleri doğrudan DB'ye yazıldığı için KDS'e
    // düşmez; smoke S6 gibi API'den Masa 1'e mutfak ürünü siparişi açılır.
    const dineIn = await ctx.post('/orders', {
      headers,
      data: {
        tableId: TABLE_1_ID,
        orderType: 'dine_in',
        items: [{ productId: PRODUCT_PIDE_ID, quantity: 2 }],
      },
    });
    if (!dineIn.ok()) {
      throw new Error(
        `[visual] POST /orders dine_in ${dineIn.status()} ${await dineIn.text()}`,
      );
    }
  } finally {
    await ctx.dispose();
  }
}

async function pinTimestamps(anchorMs: number): Promise<void> {
  const pinned = new Date(anchorMs - ELAPSED_OFFSET_MS);
  const pool = new Pool({ connectionString: DATABASE_URL, max: 1 });
  const client = await pool.connect();
  try {
    // `created_at` kolonları append-only tetikleyiciyle korunuyor (canlı
    // denetim izi). Bu, her koşuda sıfırlanan TEST DB'si; tetikleyiciler yalnız
    // bu işlem süresince (SET LOCAL) kapatılır. Seed'in guard'ı
    // (NODE_ENV=production / adı `_e2e` ile bitmeyen DB) bu noktaya gelmeden fail-fast eder.
    await client.query('BEGIN');
    await client.query('SET LOCAL session_replication_role = replica');
    await client.query(
      'UPDATE orders SET created_at = $1, updated_at = $1',
      [pinned],
    );
    await client.query(
      'UPDATE order_items SET created_at = $1, updated_at = $1',
      [pinned],
    );
    await client.query('UPDATE payments SET created_at = $1', [pinned]);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
    await pool.end();
  }
}

export default async function globalSetup(): Promise<void> {
  console.log('[visual] global-setup: seeding DB...');
  await truncateAndSeed(DATABASE_URL);
  await buildAuthStates();

  console.log('[visual] global-setup: creating takeaway + dine-in orders via API...');
  await createApiOrders();

  // Dakikaya yuvarlanmış "şimdi": sabit tarayıcı saati bu ana kurulur.
  const anchorMs = Math.floor(Date.now() / 60_000) * 60_000;
  await pinTimestamps(anchorMs);
  process.env[VISUAL_ANCHOR_ENV] = String(anchorMs);

  console.log('[visual] global-setup: done.');
}
