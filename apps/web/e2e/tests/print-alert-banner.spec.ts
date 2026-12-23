/**
 * ADR-004 Amendment 15 (PR-3) — "Mutfağa gitmeyen fiş var" şeridi smoke.
 *
 * Akış:
 *   1. DB'ye tek bir `cancelled` mutfak print job'ı yazılır (≤24 saat, meta.orderId =
 *      açık dine_in sipariş). Seed `global-setup`'ta tüm diğer spec'ler için ortak
 *      olduğundan satır burada, yalnız bu spec için eklenir ve sonda silinir —
 *      şerit diğer spec'lerin yerleşimine/tıklamalarına karışmaz.
 *   2. Admin UI'dan login → şerit satırı görünür.
 *   3. "Gördüm" → şerit kaybolur, satır `acknowledged_at` ile kapanır.
 *
 * Auth: Zustand in-memory → UI login (ADR-019 Amd 3). Navigasyon gerekmez; şerit
 * AppShell'de, login sonrası /dashboard'da zaten görünür.
 */

import { test, expect } from '@playwright/test';
import { Pool } from 'pg';
import { clickButtonInScope, loginViaUI } from '../helpers/auth-login';
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  DATABASE_URL,
  ORDER_UNPAID_ID,
  TEST_TENANT_ID,
} from '../helpers/test-data';

const PRINT_JOB_ID = '00000000-0000-7000-8000-000000000a91';
const ORDER_NO = 1003;
const STRIP_SELECTOR = 'section[role="alert"]';

test.use({ storageState: { cookies: [], origins: [] } });

// Satır tek seferlik (acknowledge kalıcı): retry aynı satırı yeniden yaratmaz.
test.describe.configure({ retries: 0 });

test.describe('Basılamayan mutfak fişi şeridi', () => {
  let pool: Pool;

  test.beforeAll(async () => {
    pool = new Pool({ connectionString: DATABASE_URL, max: 2 });
    await pool.query('DELETE FROM print_jobs WHERE id = $1', [PRINT_JOB_ID]);
    await pool.query(
      `INSERT INTO print_jobs (id, tenant_id, status, attempts, last_error, payload)
       VALUES ($1, $2, 'cancelled', 3, 'TCP timeout', $3::jsonb)`,
      [
        PRINT_JOB_ID,
        TEST_TENANT_ID,
        JSON.stringify({
          kind: 'kitchen',
          bytesBase64: Buffer.from('E2E kitchen ticket bytes').toString('base64'),
          meta: { orderId: ORDER_UNPAID_ID, orderNo: ORDER_NO, itemCount: 1 },
        }),
      ],
    );
  });

  test.afterAll(async () => {
    await pool.query('DELETE FROM print_jobs WHERE id = $1', [PRINT_JOB_ID]);
    await pool.end();
  });

  test('admin şeridi görür, "Gördüm" ile şerit kaybolur', async ({ page }) => {
    await loginViaUI(page, { email: ADMIN_EMAIL, password: ADMIN_PASSWORD });

    const strip = page.getByRole('alert', { name: 'Mutfağa gitmeyen fiş var' });
    await expect(strip).toBeVisible({ timeout: 10_000 });
    await expect(strip).toContainText('1 fiş');
    await expect(strip).toContainText(`Sipariş #${ORDER_NO}`);
    await expect(strip.getByRole('button', { name: 'Tekrar bas' })).toBeVisible();

    // Native click: AppShell saati her saniye yeniden çizer; Playwright "stable"
    // kontrolü takılır (`feedback_e2e_scope_aware_native_click`).
    const acknowledgeResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith('/print-alerts/acknowledge') &&
        response.request().method() === 'POST',
    );
    await clickButtonInScope(page, STRIP_SELECTOR, 'Gördüm');
    expect((await acknowledgeResponse).status(), 'POST /print-alerts/acknowledge').toBe(200);

    await expect(strip).toBeHidden({ timeout: 10_000 });

    const row = await pool.query<{ acknowledged_at: Date | null }>(
      'SELECT acknowledged_at FROM print_jobs WHERE id = $1',
      [PRINT_JOB_ID],
    );
    expect(row.rows[0]?.acknowledged_at).toBeInstanceOf(Date);
  });
});
