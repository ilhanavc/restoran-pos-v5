import { applyDiscount, type DiscountRule } from './discount.js';

/** What came off the bill, as shown between the subtotal and the total. */
export interface ShownDiscount {
  cents: number;
  /** `null` for a discount given in TL. */
  percent: number | null;
  /** Two shares shown as one, under the name the platform wants (ADR-067 Amd8). */
  combined?: boolean;
}

export interface BillTotals {
  /** Cancelled and comped items out, before the discount. */
  subtotalCents: number;
  totalCents: number;
  /** `null` = nothing came off. */
  discount: ShownDiscount | null;
}

/** The money columns of an `orders` row, as the API returns them. */
export interface BillRow {
  /** Amount to pay, after the discount (ADR-064 K3). */
  total_cents: number;
  discount_type: 'percent' | 'amount' | null;
  discount_value: number | null;
  discount_cents: number;
}

function ruleOf(order: BillRow): DiscountRule | null {
  if (order.discount_type == null || order.discount_value == null) return null;
  return { type: order.discount_type, value: order.discount_value };
}

function shown(rule: DiscountRule | null, cents: number): ShownDiscount | null {
  if (cents === 0) return null;
  return { cents, percent: rule?.type === 'percent' ? rule.value : null };
}

/** ADR-064 K3 — the saved bill exactly as the server wrote it. */
export function savedTotals(order: BillRow): BillTotals {
  // A server from before ADR-064 (after a rollback) does not send the discount fields.
  const discountCents = order.discount_cents ?? 0;
  return {
    subtotalCents: order.total_cents + discountCents,
    totalCents: order.total_cents,
    discount: shown(ruleOf(order), discountCents),
  };
}

/**
 * The totals of an order screen, web and phone. Nothing pending → the server's numbers.
 * Unsaved items or edits → what the server will write on save: the same rule on the new
 * subtotal (ADR-064 K2), so the number does not jump when "Kaydet" is pressed.
 */
export function previewTotals(input: {
  order: BillRow | null | undefined;
  /**
   * Saved items with the unsaved edits applied, cancelled and comped out; `null` when no
   * saved item is being edited.
   */
  editedItemsCents: number | null;
  cartSubtotalCents: number;
}): BillTotals {
  const { order, editedItemsCents, cartSubtotalCents } = input;
  if (order === null || order === undefined) {
    return { subtotalCents: cartSubtotalCents, totalCents: cartSubtotalCents, discount: null };
  }
  const saved = savedTotals(order);
  if (editedItemsCents === null && cartSubtotalCents === 0) return saved;
  const subtotalCents = cartSubtotalCents + (editedItemsCents ?? saved.subtotalCents);
  // Below zero: a lowered price plus a cheaper portion, not saved yet. The server refuses
  // it on save; until then the screen shows it and there is nothing to take a discount from.
  if (subtotalCents < 0) return { subtotalCents, totalCents: subtotalCents, discount: null };
  const rule = ruleOf(order);
  const { discountCents, totalCents } = applyDiscount(subtotalCents, rule);
  return { subtotalCents, totalCents, discount: shown(rule, discountCents) };
}
