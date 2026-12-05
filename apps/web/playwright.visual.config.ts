import { defineConfig, devices } from '@playwright/test';

/**
 * Playwright görsel regresyon config'i (2026-12-04 denetimi D12).
 *
 * Smoke config'inden (`playwright.config.ts`) BİLİNÇLİ olarak ayrı dosya:
 * zorunlu `Playwright Smoke (Chromium)` job'u `playwright test` ile varsayılan
 * config'i koşar; görsel testler oraya hiç girmez, onu yavaşlatamaz/kıramaz.
 * Koşum: `.github/workflows/visual-regression.yml` (zorunlu değil).
 *
 * - Temel görüntüler YALNIZ Linux CI'da üretilir (workflow_dispatch
 *   `update_snapshots`). Yol `{platform}` içerir: Windows/macOS koşusu
 *   `linux/` görüntülerine dokunmaz, kendi (commit edilmeyen) klasörüne yazar.
 * - Sabit viewport + dil + saat dilimi + DPR 1 → piksel düzeni sabit.
 * - retries 0: kararsız (flaky) ekran yeniden denemeyle gizlenmesin.
 */

const isCI = process.env['CI'] === 'true' || process.env['CI'] === '1';

export default defineConfig({
  testDir: './e2e/visual',
  globalSetup: './e2e/visual/global-setup.ts',
  snapshotPathTemplate: '{testDir}/__screenshots__/{platform}/{arg}{ext}',
  forbidOnly: isCI,
  retries: 0,
  workers: 1,
  fullyParallel: false,
  reporter: isCI ? [['html', { open: 'never' }], ['list']] : [['list']],
  timeout: 60_000,
  expect: {
    timeout: 10_000,
    toHaveScreenshot: {
      // Yazı tipi kenar yumuşatması gibi alt-piksel farkları için küçük pay;
      // bir düğmenin kayması/kaybolması bu eşiği rahatça aşar.
      maxDiffPixelRatio: 0.01,
      animations: 'disabled',
      caret: 'hide',
      scale: 'css',
    },
  },
  use: {
    baseURL: process.env['E2E_BASE_URL'] ?? 'http://localhost:4173',
    trace: 'retain-on-failure',
    screenshot: 'off',
    video: 'off',
  },
  projects: [
    {
      name: 'visual',
      use: {
        ...devices['Desktop Chrome'],
        // Restoran kasa PC'lerinin yaygın çözünürlüğü.
        viewport: { width: 1366, height: 768 },
        deviceScaleFactor: 1,
        locale: 'tr-TR',
        timezoneId: 'Europe/Istanbul',
        colorScheme: 'light',
      },
    },
  ],
});
