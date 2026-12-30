/**
 * ADR-067 Amd8 item 3 — platforms that forbid showing who gives how much of a discount. On
 * slips and order screens there is one discount and, under it, what the guest pays. Reports
 * and the drawer keep counting the sale; nothing in the database changes.
 */
const ONE_DISCOUNT: ReadonlySet<string> = new Set(['yemeksepeti']);
export const isOneDiscount = (platform: string | null | undefined): boolean =>
  platform != null && ONE_DISCOUNT.has(platform);

export interface ShownMoney {
  totalCents: number;
  discountCents: number;
  isOneDiscount: boolean;
}

export function shownMoney(
  platform: string,
  /** `totalCents`: the sale, after the share of the restaurant (`orders.total_cents`). */
  sale: { totalCents: number; discountCents: number; platformDiscountCents: number },
): ShownMoney {
  if (!isOneDiscount(platform)) return { totalCents: sale.totalCents, discountCents: sale.discountCents, isOneDiscount: false };
  return {
    totalCents: sale.totalCents - sale.platformDiscountCents,
    discountCents: sale.discountCents + sale.platformDiscountCents,
    isOneDiscount: true,
  };
}
