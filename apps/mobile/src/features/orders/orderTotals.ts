import type { TFunction } from 'i18next';
import {
  previewTotals,
  type BillTotals,
  type ShownDiscount,
} from '@restoran-pos/shared-domain';

import type { ApiActiveOrder, ApiOrderItem } from '../../api/orders';

/**
 * The totals of the order screen (ADR-064 K9): the phone only shows the discount, it
 * cannot give one. The rule is shared with the web, so both show the same kuruş.
 *
 * Comped items are left out while edits are pending: the server keeps their price on the
 * row, and summing it made the total jump up as soon as anything was edited.
 */
export function orderTotals(input: {
  order: ApiActiveOrder | null | undefined;
  /** Saved items with the pending edits applied. */
  mergedItems: readonly ApiOrderItem[];
  hasStagedEdits: boolean;
  cartSubtotalCents: number;
}): BillTotals {
  const editedItemsCents = input.hasStagedEdits
    ? input.mergedItems.reduce(
        (sum, it) => (it.status === 'cancelled' || it.is_comped ? sum : sum + it.total_cents),
        0,
      )
    : null;
  const totals = previewTotals({
    order: input.order,
    editedItemsCents,
    cartSubtotalCents: input.cartSubtotalCents,
  });
  return totals.discount !== null && input.order?.combined_discount === true
    ? { ...totals, discount: { ...totals.discount, combined: true } }
    : totals;
}

/** "İndirim (%10)", or "İndirim" for one given in TL. */
export function discountLabel(t: TFunction, discount: ShownDiscount): string {
  if (discount.combined === true) return t('order.discount.labelCombined');
  return discount.percent === null
    ? t('order.discount.label')
    : t('order.discount.labelPercent', { percent: discount.percent });
}
