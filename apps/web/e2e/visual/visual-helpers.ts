import type { Locator, Page } from '@playwright/test';

/** globalSetup → testler: sabit tarayıcı saatinin epoch ms değeri. */
export const VISUAL_ANCHOR_ENV = 'E2E_VISUAL_ANCHOR_MS';

/** Seed'deki her siparişin "geçen süre"si: 3 dk (mutfakta nötr renk, <5 dk). */
export const ELAPSED_OFFSET_MS = 3 * 60_000;

/**
 * Tarayıcının `Date`'ini globalSetup'taki ANCHOR'a sabitler. Sayfa
 * yüklenmeden (ilk `goto`'dan) ÖNCE çağrılmalı. Zamanlayıcılar çalışmaya
 * devam eder ama her tick aynı saati okur → sayaçlar donar.
 */
export async function freezeClock(page: Page): Promise<void> {
  const raw = process.env[VISUAL_ANCHOR_ENV];
  if (raw === undefined) {
    throw new Error(`[visual] ${VISUAL_ANCHOR_ENV} yok — globalSetup koşmadı mı?`);
  }
  await page.clock.setFixedTime(new Date(Number(raw)));
}

/**
 * Her koşuda değişen alanlar: kenar çubuğundaki canlı saat/tarih (ANCHOR
 * gerçek "şimdi"den türediği için gün/saat koşudan koşuya değişir).
 */
export function volatileMasks(page: Page): Locator[] {
  return [page.locator('[aria-label="Saat"]')];
}
