import type { PlatformSlipDetails } from '@restoran-pos/db';
import { shownMoney } from '@restoran-pos/shared-domain';
import { receiptDiscount, type ReceiptDiscount } from './templates/receipt-layout.js';

/** Wording of the undertaking of Yemeksepeti, clause 12. */
const ONE_DISCOUNT_LABEL = 'Toplam İndirim Bedeli';

type OrderMoney = Parameters<typeof receiptDiscount>[0] & { total_cents: number };
type PlatformShare = Pick<PlatformSlipDetails, 'platform' | 'platformDiscountCents' | 'platformDueCents'>;

export interface SlipMoney {
  totalCents: number;
  discount: ReceiptDiscount | null;
  /** 0 = nothing is said about it: it would give the share of the platform away. */
  platformDueCents: number;
}

/** What a slip says about the money of an order; for our own orders simply the order. */
export function slipMoney(order: OrderMoney, platform: PlatformShare | null): SlipMoney {
  const plain = { totalCents: order.total_cents, discount: receiptDiscount(order), platformDueCents: platform?.platformDueCents ?? 0 };
  if (platform === null) return plain;
  const shown = shownMoney(platform.platform, {
    totalCents: order.total_cents, discountCents: order.discount_cents, platformDiscountCents: platform.platformDiscountCents,
  });
  if (!shown.isOneDiscount) return plain;
  return {
    totalCents: shown.totalCents,
    discount: shown.discountCents === 0 ? null : { cents: shown.discountCents, percent: null, label: ONE_DISCOUNT_LABEL },
    platformDueCents: 0,
  };
}

/** The payments of a delivered order beside that total: the platform's row without its own discount. */
export function slipPayments<T extends { type: string; amountCents: number }>(payments: readonly T[], hiddenCents: number): T[] {
  if (hiddenCents === 0) return [...payments];
  return payments.flatMap((p) => {
    const amountCents = p.type === 'platform' ? p.amountCents - hiddenCents : p.amountCents;
    return amountCents > 0 ? [{ ...p, amountCents }] : [];
  });
}
