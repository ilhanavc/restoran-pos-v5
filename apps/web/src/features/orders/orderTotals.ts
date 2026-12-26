import type { TFunction } from 'i18next';
import {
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
export function adisyonTotals(input: {
  order: BillRow | undefined;
  /** Saved items with the unsaved edits applied. */
  mergedItems: readonly ApiOrderItem[];
  hasStagedEdits: boolean;
  cartSubtotalCents: number;
}): BillTotals {
  return previewTotals({
    order: input.order,
    editedItemsCents: input.hasStagedEdits ? previewPersistedTotalCents(input.mergedItems) : null,
    cartSubtotalCents: input.cartSubtotalCents,
  });
}

/** "İndirim (%10)", or "İndirim" for one given in TL. */
export function discountLabel(t: TFunction, discount: ShownDiscount): string {
  return discount.percent === null
    ? t('order.discount.label')
    : t('order.discount.labelPercent', { percent: discount.percent });
}
