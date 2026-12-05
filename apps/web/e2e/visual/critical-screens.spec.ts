/**
 * Görsel regresyon — kritik ekranlar (2026-12-04 denetimi D12).
 *
 * Seçim gerekçesi: yoğun saatte kasiyer/mutfak çalışanının en çok baktığı ve
 * düğme yerleşimi/okunabilirlik bozulursa iş akışının duracağı ekranlar.
 *   01 giriş           — her vardiyanın ilk ekranı; kırılırsa kimse çalışamaz
 *   02 salon           — masa haritası + paket sipariş listesi (ana çalışma ekranı)
 *   03 paket listesi   — salon ekranındaki paket panelinin yakın çekimi
 *   04 sipariş ekranı  — menü ızgarası + adisyon paneli (açık masa)
 *   05 hızlı ödeme     — kısmi ödenmiş masada ödeme penceresi (kalan tutar)
 *   06 mutfak (KDS)    — mutfak kartları, süre sayacı ve durum düğmeleri
 *
 * Veri: smoke seed'i + globalSetup'ın açtığı tek paket sipariş (sahte müşteri).
 * Hiçbir test veri DEĞİŞTİRMEZ (yalnız ekran açar) → sıra bağımsız.
 * Temel görüntüler yalnız Linux CI'da üretilir — bkz. e2e/visual/README.md.
 */

import { test, expect } from '@playwright/test';
import { loginViaUI, spaNavigate } from '../helpers/auth-login';
import {
  CASHIER_EMAIL,
  CASHIER_PASSWORD,
  KITCHEN_EMAIL,
  KITCHEN_PASSWORD,
  TABLE_3_ID,
  TABLE_4_ID,
} from '../helpers/test-data';
import { freezeClock, volatileMasks } from './visual-helpers';

// Auth in-memory (ADR-019 Amd 3) → her test UI'dan giriş yapar.
test.use({ storageState: { cookies: [], origins: [] } });

const cashier = { email: CASHIER_EMAIL, password: CASHIER_PASSWORD };
const takeawayCards = '[data-testid^="takeaway-order-card-"]';

test.describe('Görsel regresyon — kritik ekranlar', () => {
  test.beforeEach(async ({ page }) => {
    await freezeClock(page);
  });

  test('01 giriş ekranı', async ({ page }) => {
    await page.goto('/login');
    await expect(page.locator('#email')).toBeVisible();
    await expect(page).toHaveScreenshot('01-giris.png', { fullPage: true });
  });

  test('02 salon — masa haritası + paket listesi', async ({ page }) => {
    await loginViaUI(page, cashier);
    await spaNavigate(page, '/tables');
    await expect(page.getByTestId(`table-card-${TABLE_4_ID}`)).toBeVisible();
    await expect(page.locator(takeawayCards)).toHaveCount(1);
    await expect(page).toHaveScreenshot('02-salon.png', {
      fullPage: true,
      mask: volatileMasks(page),
    });
  });

  test('03 paket sipariş listesi (panel)', async ({ page }) => {
    await loginViaUI(page, cashier);
    await spaNavigate(page, '/tables');
    const panel = page.locator('aside', { has: page.locator(takeawayCards) });
    await expect(panel.locator(takeawayCards)).toHaveCount(1);
    await expect(panel).toHaveScreenshot('03-paket-listesi.png');
  });

  test('04 sipariş ekranı — açık masa', async ({ page }) => {
    await loginViaUI(page, cashier);
    await spaNavigate(page, `/tables/${TABLE_4_ID}/order`);
    await expect(page).toHaveURL(new RegExp(`/tables/${TABLE_4_ID}/order`));
    await expect(page.getByText('Karışık Pide').first()).toBeVisible();
    await expect(page.getByText('Ayran').first()).toBeVisible();
    await expect(page).toHaveScreenshot('04-siparis-ekrani.png', {
      fullPage: true,
      mask: volatileMasks(page),
    });
  });

  test('05 hızlı ödeme penceresi — kısmi ödenmiş masa', async ({ page }) => {
    await loginViaUI(page, cashier);
    await spaNavigate(page, '/tables');
    await expect(page.getByTestId(`table-card-${TABLE_3_ID}`)).toBeVisible();
    // Kart tıklaması canlı saat re-render'ına takılmasın: native click (S7 paterni).
    await page
      .getByTestId(`table-card-actions-${TABLE_3_ID}`)
      .evaluate((el) => (el as HTMLElement).click());
    await page.getByTestId('table-actions-quick-pay').click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByText('Hızlı Öde', { exact: false })).toBeVisible();
    await expect(page).toHaveScreenshot('05-hizli-odeme.png', {
      mask: volatileMasks(page),
    });
  });

  test('06 mutfak ekranı (KDS)', async ({ page }) => {
    await loginViaUI(page, { email: KITCHEN_EMAIL, password: KITCHEN_PASSWORD });
    await spaNavigate(page, '/kds');
    await expect(page).toHaveURL(/\/kds(\?.*)?$/);
    await expect(page.locator('[data-severity]').first()).toBeVisible({
      timeout: 15_000,
    });
    await expect(page).toHaveScreenshot('06-mutfak.png', {
      fullPage: true,
      mask: volatileMasks(page),
    });
  });
});
