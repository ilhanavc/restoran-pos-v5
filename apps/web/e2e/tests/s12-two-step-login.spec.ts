/**
 * S12 — ADR-062: doğru şifre → e-postayla gelen kod → giriş.
 *
 * CI'da e-posta göndericisi kapalı olduğu için iki uç taklit edilir; uçların kendisi
 * `apps/api/src/__tests__/two-step.test.ts` ile gerçek veritabanında sınanır.
 */
import { expect, test } from '@playwright/test';

test('iki adımlı giriş: yanlış kod kalır, doğru kod içeri alır', async ({ page }) => {
  await page.route('**/auth/login', (route) =>
    route.fulfill({
      status: 403,
      contentType: 'application/json',
      body: JSON.stringify({ error: { code: 'AUTH_CODE_REQUIRED', message_key: 'x', details: { challenge: 'lc1_x' } } }),
    }),
  );
  const user = { id: 'u', tenantId: 't', email: 'ali@example.com', role: 'admin', name: 'Ali', createdAt: '2026-12-24T00:00:00.000Z' };
  await page.route('**/auth/login/code', (route) => {
    const { code } = route.request().postDataJSON() as { code: string };
    return code === '042917'
      ? route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ accessToken: 'x', expiresIn: 1800, user }) })
      : route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: { code: 'LOGIN_CODE_INVALID', message_key: 'x' } }) });
  });

  await page.goto('/login');
  await page.locator('#email').fill('ali@example.com');
  await page.locator('#password').fill('a'.repeat(12));
  await page.locator('form button[type="submit"]').click();
  await expect(page.getByTestId('login-code-step')).toBeVisible();

  const accepted = page.waitForResponse((res) => res.url().endsWith('/auth/login/code') && res.status() === 200);
  await page.locator('#login-code').fill('000000');
  await page.locator('form button[type="submit"]').click();
  await expect(page.locator('#login-code')).toHaveValue('');
  await expect(page).toHaveURL(/\/login$/);
  await page.locator('#login-code').fill('042917');
  await page.locator('form button[type="submit"]').click();
  await accepted;
});
