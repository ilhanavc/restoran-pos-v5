import type { TFunction } from 'i18next';
import { applyDiscount, type DiscountRule } from '@restoran-pos/shared-domain';
import type { ApiOrder, ApiOrderItem } from './api';
import { previewPersistedTotalCents } from './useStagedItemEdits';

/** What came off the bill, as shown between the subtotal and the total. */
export interface ShownDiscount {
  cents: number;
  /** `null` for a discount given in TL. */
  percent: number | null;
}

export interface AdisyonTotals {
  /** Cancelled and comped items out, before the discount. */
  subtotalCents: number;
  totalCents: number;
  /** `null` = nothing came off. */
  discount: ShownDiscount | null;
}

type DiscountFields = Pick<
  ApiOrder,
  'total_cents' | 'discount_type' | 'discount_value' | 'discount_cents'
>;

function ruleOf(order: DiscountFields): DiscountRule | null {
  if (order.discount_type == null || order.discount_value == null) return null;
  return { type: order.discount_type, value: order.discount_value };
}

function shown(rule: DiscountRule | null, cents: number): ShownDiscount | null {
  if (cents === 0) return null;
  return { cents, percent: rule?.type === 'percent' ? rule.value : null };
}

/** ADR-064 K3 — the saved bill exactly as the server wrote it. */
export function savedTotals(order: DiscountFields): AdisyonTotals {
  // A server from before ADR-064 (after a rollback) does not send the discount fields.
  const discountCents = order.discount_cents ?? 0;
  return {
    subtotalCents: order.total_cents + discountCents,
    totalCents: order.total_cents,
    discount: shown(ruleOf(order), discountCents),
  };
}

/**
 * The totals of the order screen. Nothing pending → the server's numbers. Unsaved items
 * or edits → what the server will write on save: the same rule on the new subtotal
 * (ADR-064 K2), so the number does not jump when the cashier presses "Kaydet".
 */
export function adisyonTotals(input: {
  order: DiscountFields | undefined;
  /** Saved items with the unsaved edits applied. */
  mergedItems: readonly ApiOrderItem[];
  hasStagedEdits: boolean;
  cartSubtotalCents: number;
}): AdisyonTotals {
  const { order, mergedItems, hasStagedEdits, cartSubtotalCents } = input;
  if (order === undefined) {
    return { subtotalCents: cartSubtotalCents, totalCents: cartSubtotalCents, discount: null };
  }
  const saved = savedTotals(order);
  if (!hasStagedEdits && cartSubtotalCents === 0) return saved;
  const subtotalCents =
    cartSubtotalCents +
    (hasStagedEdits ? previewPersistedTotalCents(mergedItems) : saved.subtotalCents);
  const rule = ruleOf(order);
  const { discountCents, totalCents } = applyDiscount(subtotalCents, rule);
  return { subtotalCents, totalCents, discount: shown(rule, discountCents) };
}

/** "İndirim (%10)", or "İndirim" for one given in TL. */
export function discountLabel(t: TFunction, discount: ShownDiscount): string {
  return discount.percent === null
    ? t('order.discount.label')
    : t('order.discount.labelPercent', { percent: discount.percent });
}
