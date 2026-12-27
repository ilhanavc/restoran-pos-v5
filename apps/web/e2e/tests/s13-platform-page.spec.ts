/**
 * S13 — the BUILT platform admin page under its real headers (ADR-065 K4.2, PR-5).
 *
 * Only a real browser enforces a Content-Security-Policy; the unit tests cannot see a
 * blocked style or font. `vite preview` with `vite.platform.config.ts` sends
 * `PAGE_HEADERS`, the headers nginx has to send. The API is answered here: its own
 * checks are tested in apps/api.
 *
 * Needs `pnpm build` first, like the other specs; neither the API nor the database.
 */
import { expect, test, type Page } from '@playwright/test';
import { preview, type PreviewServer } from 'vite';

/** Not 5174: a dev server may be running there. */
const PORT = 4174;
const ORIGIN = `http://localhost:${PORT}`;
const TOKEN = 'T'.repeat(43);
const TENANT_ID = '00000000-0000-4000-8000-000000000001';

let server: PreviewServer;
test.beforeAll(async () => {
  server = await preview({ configFile: 'vite.platform.config.ts', preview: { port: PORT } });
});
test.afterAll(async () => {
  await server.close();
});
test.use({ storageState: { cookies: [], origins: [] } });

const API: Record<string, { status: number; body?: unknown }> = {
  '/setup/start': {
    status: 200,
    body: { handle: 'ilk', otpauthUri: 'otpauth://totp/Test:ilk?secret=ABCDEFGHIJKLMNOP', secret: 'ABCDEFGHIJKLMNOP', sealedSecret: 's' },
  },
  '/setup/complete': { status: 204 },
  '/sign-in': { status: 200, body: { handle: 'ilk', expiresAt: '2026-12-27T18:00:00.000Z' } },
  '/me': { status: 401, body: { error: { code: 'PLATFORM_SESSION_INVALID' } } },
  '/tenants': {
    status: 200,
    body: {
      tenants: [
        {
          id: TENANT_ID, name: 'Deneme Lokantası', slug: 'deneme-lokantasi', createdAt: '2026-12-20T09:00:00.000Z',
          status: 'trial', trialLastDay: '2027-01-02', paidLastDay: null, daysLeft: 5, lockedAt: null, lockReason: null, version: '1',
        },
      ],
    },
  },
  [`/tenants/${TENANT_ID}/payments`]: { status: 200, body: { lastDay: '2027-02-02', tenant: null } },
  [`/tenants/${TENANT_ID}/history`]: {
    status: 200,
    body: {
      events: [
        { createdAt: '2026-12-20T09:00:00.000Z', eventType: 'subscription.created', amountCents: null, reference: null, performedBy: 'signup' },
      ],
    },
  },
};

interface Watch {
  readonly blocked: string[];
  readonly foreign: string[];
  readonly fonts: string[];
}
async function watch(page: Page): Promise<Watch> {
  const seen: Watch = { blocked: [], foreign: [], fonts: [] };
  page.on('console', (message) => {
    if (message.text().includes('Content Security Policy')) seen.blocked.push(message.text());
  });
  page.on('request', (request) => {
    if (!request.url().startsWith(`${ORIGIN}/`)) seen.foreign.push(request.url());
  });
  page.on('response', (response) => {
    if (response.url().endsWith('.woff2') && response.ok()) seen.fonts.push(response.url());
  });
  await page.route(`${ORIGIN}/api/platform/**`, async (route) => {
    const answer = API[new URL(route.request().url()).pathname.replace('/api/platform', '')] ?? { status: 404 };
    await route.fulfill({
      status: answer.status,
      ...(answer.body === undefined ? {} : { contentType: 'application/json', body: JSON.stringify(answer.body) }),
    });
  });
  return seen;
}

test.describe('S13 — platform page under its Content-Security-Policy', () => {
  test('set-up, sign-in, list and history work and nothing is blocked', async ({ page }) => {
    const seen = await watch(page);
    const answer = await page.goto(`${ORIGIN}/#kurulum=${TOKEN}`);
    const policy = answer?.headers()['content-security-policy'] ?? '';
    expect(policy).toContain("default-src 'none'");
    expect(policy).not.toContain('unsafe');
    expect(await answer?.text()).not.toMatch(/<script(?![^>]*\ssrc=)|<style|\sstyle=/);

    // Set-up: the QR code is drawn and the token is gone from the address bar.
    await expect(page.getByRole('img', { name: 'Doğrulama uygulaması için kare kod' })).toBeVisible();
    expect(page.url()).toBe(`${ORIGIN}/`);
    // On a phone the same secret is a link to the app; following it is not blocked either.
    await page.setViewportSize({ width: 375, height: 740 });
    await page.getByRole('link', { name: 'Bu telefondaki uygulamaya ekle' }).click();
    await page.locator('#new-password').fill('uzun-parola-1');
    await page.locator('#new-password-repeat').fill('uzun-parola-1');
    await page.locator('#code').fill('123456');
    await page.getByRole('button', { name: 'Kurulumu tamamla' }).click();
    await page.getByRole('button', { name: 'Giriş ekranına geç' }).click();

    await page.locator('#email').fill('ali@example.com');
    await page.locator('#password').fill('pw-for-test');
    await page.locator('#code').fill('654321');
    await page.getByRole('button', { name: 'Giriş Yap' }).click();

    await page.getByRole('button', { name: 'Deneme Lokantası' }).click();
    await expect(page.getByText('Abonelik kaydı oluşturuldu')).toBeVisible();

    // One payment: form, summary, result; the dialog needs no inline style.
    await page.getByRole('button', { name: 'Ödeme alındı' }).click();
    await expect(page.locator('body')).toHaveCSS('overflow-y', 'hidden');
    await page.locator('#amount').fill('1.500');
    await page.locator('#reference').fill('EFT-1');
    await page.locator('#until').fill('2099-01-31');
    await page.getByRole('button', { name: 'Devam et' }).click();
    await expect(page.getByRole('button', { name: 'Geri dön' })).toBeFocused();
    await page.getByRole('button', { name: 'Evet, 1.500,00 TL alındı' }).click();
    await expect(page.getByText('Kaydedildi. Son gün: 2 Şubat 2027')).toBeVisible();
    await page.getByRole('button', { name: 'Tamam' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);

    // The style sheet and the fonts really arrived.
    await expect(page.getByText('Yakında bitiyor')).toHaveCSS('background-color', 'rgb(254, 243, 199)');
    expect(seen.fonts.length).toBeGreaterThan(0);
    expect(seen.blocked).toEqual([]);
    // Nothing leaves the origin but the link handed to the phone's app.
    expect(seen.foreign).toEqual(['otpauth://totp/Test:ilk?secret=ABCDEFGHIJKLMNOP']);

    // Control: the watch above does see a blocked style.
    await page.evaluate(() => document.head.append(Object.assign(document.createElement('style'), { textContent: 'p{}' })));
    await expect.poll(() => seen.blocked.length).toBe(1);
  });
});
