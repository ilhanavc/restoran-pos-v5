import type { TFunction } from 'i18next';
import {
  type DiscountRule,
  isOneDiscount,
  previewTotals,
  savedTotals,
  type BillRow,
  type BillTotals,
  type ShownDiscount,
} from '@restoran-pos/shared-domain';
import type { ApiOrderItem } from './api';
import { previewPersistedTotalCents } from './useStagedItemEdits';

export { savedTotals, type ShownDiscount };

/** The totals of the order screen; the rule itself is shared with the phone. */
export function adisyonTotals(input: AdisyonInput): BillTotals {
  const totals = billTotals(input);
  return totals.discount !== null && isOneDiscount(input.order?.channel)
    ? { ...totals, discount: { ...totals.discount, combined: true } }
    : totals;
}

interface AdisyonInput {
  order: (BillRow & { channel?: string | null }) | undefined;
  /** Saved items with the unsaved edits applied. */
  mergedItems: readonly ApiOrderItem[];
  hasStagedEdits: boolean;
  cartSubtotalCents: number;
  /** ADR-064 Amd 1 — a discount waiting for "Kaydet"; `rule: null` = to be removed. */
  pendingDiscount?: { rule: DiscountRule | null } | null;
}

function billTotals(input: AdisyonInput): BillTotals {
  const { order, pendingDiscount } = input;
  const editedItemsCents = input.hasStagedEdits
    ? previewPersistedTotalCents(input.mergedItems)
    : null;
  if (order === undefined || pendingDiscount == null) {
    return previewTotals({ order, editedItemsCents, cartSubtotalCents: input.cartSubtotalCents });
  }
  return previewTotals({
    order: {
      ...order,
      discount_type: pendingDiscount.rule?.type ?? null,
      discount_value: pendingDiscount.rule?.value ?? null,
    },
    // Never `null`: that would show the saved numbers instead of the waiting rule.
    editedItemsCents: editedItemsCents ?? savedTotals(order).subtotalCents,
    cartSubtotalCents: input.cartSubtotalCents,
  });
}

/** The discount stored on the order, as it was entered. */
export function savedRule(order: BillRow): DiscountRule | null {
  if (order.discount_type == null || order.discount_value == null) return null;
  return { type: order.discount_type, value: order.discount_value };
}

export function sameRule(a: DiscountRule | null, b: DiscountRule | null): boolean {
  return a?.type === b?.type && a?.value === b?.value;
}

/** "İndirim (%10)", or "İndirim" for one given in TL. */
export function discountLabel(t: TFunction, discount: ShownDiscount): string {
  if (discount.combined === true) return t('order.discount.labelCombined');
  return discount.percent === null
    ? t('order.discount.label')
    : t('order.discount.labelPercent', { percent: discount.percent });
}
