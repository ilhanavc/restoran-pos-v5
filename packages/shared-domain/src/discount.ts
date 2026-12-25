/** ADR-064 — a discount on the whole bill, as it was entered. */
export type DiscountRule =
  | { type: 'percent'; /** 1..100 */ value: number }
  | { type: 'amount'; /** kuruş, at least 1 */ value: number };

export interface DiscountedTotal {
  discountCents: number;
  /** What is left to pay; `orders.total_cents`. */
  totalCents: number;
}

function assertCents(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative integer (kuruş), got ${value}`);
  }
}

/**
 * K2 — the result of a rule on a subtotal (cancelled and comped items already out).
 *
 * Percent: half a kuruş goes to the guest. Amount: never more than the subtotal; it
 * comes back by itself when the subtotal grows again, because the RULE is stored.
 * In SQL the same is `((subtotal::bigint * percent + 50) / 100)::int`; ADR-064 PR-2 adds
 * that query and the test that keeps both equal.
 */
export function applyDiscount(subtotalCents: number, rule: DiscountRule | null): DiscountedTotal {
  assertCents('subtotalCents', subtotalCents);
  if (rule === null) return { discountCents: 0, totalCents: subtotalCents };
  if (!Number.isInteger(rule.value) || rule.value < 1 || (rule.type === 'percent' && rule.value > 100)) {
    throw new RangeError(`invalid ${rule.type} discount: ${rule.value}`);
  }
  const discountCents =
    rule.type === 'percent'
      ? Math.floor((subtotalCents * rule.value + 50) / 100)
      : Math.min(rule.value, subtotalCents);
  return { discountCents, totalCents: subtotalCents - discountCents };
}

export interface OpenItemTotals {
  /** List price of all items not paid by item yet. */
  remainingGrossCents: number;
  /** What is still to be collected for them. */
  remainingNetCents: number;
}

/**
 * K4 — what is still open for paying by item: the two inputs of `discountedShare`.
 *
 * Counts only payments made BY ITEM; a plain payment has no items and is stopped by the
 * ceiling on the bill instead. Never below 0, whatever the rows say.
 */
export function openItemTotals(
  order: { totalCents: number; discountCents: number },
  paidByItem: { lineTotalCents: number; amountCents: number },
): OpenItemTotals {
  return {
    remainingGrossCents: Math.max(
      0,
      order.totalCents + order.discountCents - paidByItem.lineTotalCents,
    ),
    remainingNetCents: Math.max(0, order.totalCents - paidByItem.amountCents),
  };
}

/**
 * K4 — what one payer owes for the chosen items of a discounted bill.
 *
 * The share is taken from what is still open, not from the whole bill: whoever pays
 * the last items gets exactly the rest, so the parts add up to the total in any order
 * and also after a payment was voided. Without a discount `remainingNet` equals
 * `remainingGross` and the share is the list price.
 *
 * @param selectedGrossCents list price of the chosen items
 * @param remainingGrossCents list price of all items not paid by item yet
 * @param remainingNetCents  what is still to be collected for them
 */
export function discountedShare(
  selectedGrossCents: number,
  remainingGrossCents: number,
  remainingNetCents: number,
): number {
  assertCents('selectedGrossCents', selectedGrossCents);
  assertCents('remainingGrossCents', remainingGrossCents);
  assertCents('remainingNetCents', remainingNetCents);
  if (selectedGrossCents > remainingGrossCents) {
    throw new RangeError('selected items cost more than the open items');
  }
  if (remainingGrossCents === 0) return 0;
  // Nobody pays more than the list price. A kuruş can be left over when an item is
  // cancelled after somebody paid; it is collected with a plain payment, not here.
  const net = Math.min(remainingNetCents, remainingGrossCents);
  // The product can pass 2^53.
  const gross = BigInt(remainingGrossCents);
  const doubled = BigInt(selectedGrossCents) * BigInt(net) * 2n + gross;
  return Number(doubled / (gross * 2n));
}
