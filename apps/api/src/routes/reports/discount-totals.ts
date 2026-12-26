import { sql } from 'kysely';

/**
 * ADR-064 K8 / ADR-015 Amd16 — the ONE definition of "discounts given" behind every
 * revenue report. Select both columns in the SAME query as the revenue, over the same
 * paid orders: `orders.total_cents` is already the amount after the discount, so these
 * are shown beside it and never subtracted.
 */
export const discountTotalColumns = [
  sql<string>`COALESCE(SUM(discount_cents), 0)`.as('discount_total'),
  // A rule that took nothing off (every item comped) is not a discount given.
  sql<string>`COUNT(*) FILTER (WHERE discount_cents > 0)`.as('discount_count'),
] as const;

export interface DiscountSummary {
  discountCents: number;
  discountCount: number;
}

/** `undefined` = no paid order at all (a day missing from a grouped query). */
export function summarizeDiscounts(
  row: { discount_total: string; discount_count: string } | undefined,
): DiscountSummary {
  return {
    discountCents: Number(row?.discount_total ?? 0),
    discountCount: Number(row?.discount_count ?? 0),
  };
}
