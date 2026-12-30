import type { DeliveryPlatform, PlatformBillTexts, PlatformSlipDetails } from '@restoran-pos/db';
import { shownMoney } from '@restoran-pos/shared-domain';

/** ADR-067 — what the restaurant reads on slips, bills and reports. Printed text, like the receipt templates. */
export const PLATFORM_NAMES: Readonly<Record<DeliveryPlatform, string>> = {
  yemeksepeti: 'Yemeksepeti',
  trendyol_go: 'Trendyol Go',
};

export const PLATFORM_BILL_TEXTS: PlatformBillTexts = {
  channel: PLATFORM_NAMES,
  fee: 'Teslimat ücreti',
  difference: 'Platform farkı',
  unmatchedCategory: 'Eşleşmeyen platform ürünü',
  moneyCategory: 'Platform ücretleri',
  optionGroup: { choice: 'Seçim', extra: 'Ekstra', removed: 'Çıkarılacak' },
  option: ({ kind, name, quantity }) => {
    const text = quantity > 1 ? `${String(quantity)} x ${name}` : name;
    // First, so that it survives a cut and is read before the name.
    return kind === 'removed' ? `ÇIKAR: ${text}` : text;
  },
};

/** "Yemeksepeti 42 (n0s1-w0k1)" — what the courier and the kitchen call out. */
export function platformOrderLabel(details: Pick<PlatformSlipDetails, 'platform' | 'externalCode'>): string {
  return `${PLATFORM_NAMES[details.platform]} ${details.externalCode}`;
}

/** Amd8 item 3 — an open bill as the order screen shows it: the same numbers as on the slip. */
export function shownBill(
  order: { total_cents: number; discount_cents: number },
  details: Pick<PlatformSlipDetails, 'platform' | 'platformDiscountCents'>,
): { total_cents: number; discount_cents: number } {
  const shown = shownMoney(details.platform, {
    totalCents: order.total_cents, discountCents: order.discount_cents, platformDiscountCents: details.platformDiscountCents,
  });
  return { total_cents: shown.totalCents, discount_cents: shown.discountCents };
}

export function joinNotes(...notes: ReadonlyArray<string | null | undefined>): string | null {
  const parts = notes.filter((n): n is string => n !== null && n !== undefined && n.trim() !== '');
  return parts.length === 0 ? null : parts.join(' · ');
}
