/**
 * S10 — Self-servis kayıt ekranları (ADR-055 PR-5), API **mock'lu**.
 *
 * Kayıt uçları CI'daki API'de bayrak kapalı (404) olduğundan `/api/signup*`
 * `page.route()` ile yanıtlanır; burada sınanan web tarafıdır: davet kodu
 * önden dolu → iki ayrı onay kutusu → gönderim gövdesi (tuzak alan + süre +
 * manifest onayları) → "e-postanızı kontrol edin" · `#belirteç` ile doğrulama →
 * işletme kodu → giriş sayfası kod dolu · 404 → "kayıt şu an kapalı".
 */

import { test, expect, type Page } from '@playwright/test';

test.use({ storageState: { cookies: [], origins: [] } });

/** 43-character base64url token (ADR-056 K6.3). */
const TOKEN = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_AbCdE';

async function fillSignupForm(page: Page): Promise<void> {
  await page.getByLabel('İşletme adı').fill('Lezzet Pide');
  await page.getByLabel('E-posta').fill('patron@ornek.com');
  await page.getByLabel('Şifre', { exact: true }).fill('cok-gizli-sifre');
  await page.getByLabel('Kullanım sözleşmesini okudum, kabul ediyorum.').check();
  await page.getByLabel('Aydınlatma metnini okudum.').check();
}

test.describe('S10 — Self-servis kayıt (mock API)', () => {
  test('başvuru → aynı "e-postanızı kontrol edin" ekranı', async ({ page }) => {
    let body: Record<string, unknown> | null = null;
    await page.route('**/api/signup', async (route) => {
      body = route.request().postDataJSON() as Record<string, unknown>;
      await route.fulfill({ status: 202, contentType: 'application/json', body: '{"accepted":true}' });
    });

    await page.goto('/kayit?davet=DAVET-123');
    await expect(page.getByLabel('Davet kodu')).toHaveValue('DAVET-123');
    // The invite code is dropped from the address bar once read.
    await expect(page).toHaveURL(/\/kayit$/);
    await expect(page.getByLabel('Kullanım sözleşmesini okudum, kabul ediyorum.')).not.toBeChecked();
    await fillSignupForm(page);
    await page.getByRole('button', { name: 'Kaydol' }).click();

    await expect(page.getByText('E-postanızı kontrol edin')).toBeVisible();
    await expect(page.getByText('Gönderilen adres: patron@ornek.com')).toBeVisible();
    expect(body).not.toBeNull();
    expect(body).toMatchObject({ inviteCode: 'DAVET-123', website: '', email: 'patron@ornek.com' });
    expect(typeof (body as unknown as { elapsedMs: unknown }).elapsedMs).toBe('number');
    expect((body as unknown as { consents: unknown[] }).consents).toHaveLength(2);
  });

  test('kayıt kapalı (404) → "Kayıt şu an kapalı"', async ({ page }) => {
    await page.route('**/api/signup', (route) => route.fulfill({ status: 404, body: '' }));

    await page.goto('/kayit?davet=DAVET-123');
    await fillSignupForm(page);
    await page.getByRole('button', { name: 'Kaydol' }).click();

    await expect(page.getByRole('heading', { name: 'Kayıt şu an kapalı' })).toBeVisible();
  });

  test('doğrulama bağlantısı → işletme kodu → giriş sayfası kod dolu', async ({ page }) => {
    let verifyBody: unknown = null;
    await page.route('**/api/signup/verify', async (route) => {
      verifyBody = route.request().postDataJSON();
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ tenantSlug: 'lezzet-pide-k7m2' }),
      });
    });

    await page.goto(`/kayit/dogrula#${TOKEN}`);

    await expect(page.getByTestId('signup-tenant-slug')).toHaveText('lezzet-pide-k7m2');
    expect(verifyBody).toEqual({ token: TOKEN });
    expect(new URL(page.url()).hash).toBe('');

    await page.getByRole('button', { name: 'Giriş yap' }).click();
    await expect(page).toHaveURL(/\/login$/);
    await expect(page.getByText('İşletme: lezzet-pide-k7m2')).toBeVisible();
  });

  test('geçersiz bağlantı → "Bağlantı geçersiz ya da süresi dolmuş"', async ({ page }) => {
    await page.route('**/api/signup/verify', (route) =>
      route.fulfill({
        status: 400,
        contentType: 'application/json',
        body: JSON.stringify({ error: { code: 'SIGNUP_LINK_INVALID' } }),
      }),
    );

    await page.goto(`/kayit/dogrula#${TOKEN}`);

    await expect(
      page.getByRole('heading', { name: 'Bağlantı geçersiz ya da süresi dolmuş' }),
    ).toBeVisible();
    await expect(page.getByRole('link', { name: 'Kayıt formuna dön' })).toHaveAttribute('href', '/kayit');
  });
});
