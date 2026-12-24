/**
 * S11 — ADR-061: "Şifremi unuttum" → istek → bağlantıyla yeni şifre → giriş.
 *
 * CI'da e-posta göndericisi kapalı olduğu için iki uç taklit edilir; uçların
 * kendisi `apps/api/src/__tests__/account-links.test.ts` ile gerçek veritabanında
 * sınanır. Burada sınanan: sayfalar, yönlendirmeler ve adres çubuğu.
 */
import { expect, test } from '@playwright/test';

const TOKEN = `pr1_${'a'.repeat(32)}_${'B'.repeat(43)}`;

test('şifre yenileme: giriş sayfasından isteğe, bağlantıdan yeni şifreye', async ({ page }) => {
  await page.route('**/auth/password-reset/request', (route) =>
    route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify({ accepted: true }) }),
  );
  await page.route('**/auth/password-reset/confirm', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ tenantSlug: 'lezzet-pide' }) }),
  );

  await page.goto('/login');
  await page.locator('#email').fill('ali@example.com');
  await page.getByRole('button', { name: 'Şifremi unuttum' }).click();
  await expect(page).toHaveURL(/\/sifremi-unuttum$/);
  await expect(page.locator('#forgot-email')).toHaveValue('ali@example.com');
  await page.locator('form button[type="submit"]').click();
  await expect(page.getByTestId('forgot-password-sent')).toBeVisible();

  await page.goto(`/sifre-yenile#${TOKEN}`);
  await expect(page).toHaveURL(/\/sifre-yenile$/);
  await page.locator('#new-password').fill('a'.repeat(12));
  await page.locator('#new-password-repeat').fill('a'.repeat(12));
  await page.locator('form button[type="submit"]').click();
  await page.getByTestId('reset-password-done').getByRole('button').click();
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByText('lezzet-pide')).toBeVisible();
});
