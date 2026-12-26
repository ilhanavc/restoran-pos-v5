import { useEffect, useState } from 'react';
import type { BillRow, DiscountRule } from '@restoran-pos/shared-domain';
import { sameRule, savedRule } from './orderTotals';

export interface StagedDiscount {
  /** Waiting for "Kaydet"; `rule: null` = the saved discount will be removed. */
  pending: { rule: DiscountRule | null } | null;
  stage: (rule: DiscountRule | null) => void;
  clear: () => void;
}

/**
 * ADR-064 Amd 1 — a discount is held on the order screen like an item edit
 * (`useStagedItemEdits`) until "Kaydet" writes it.
 *
 * It belongs to one bill and waits only while it differs from that bill. So it goes by
 * itself once the order, read again, has it: after a save, and also when the answer was
 * lost but the server had written it. And it goes when the table gets another bill while
 * the screen is open: the next guests must not inherit it.
 */
export function useStagedDiscount(order: (BillRow & { id: string }) | undefined): StagedDiscount {
  const [staged, setStaged] = useState<{ orderId: string; rule: DiscountRule | null } | null>(null);
  const over =
    staged !== null &&
    order !== undefined &&
    (staged.orderId !== order.id || sameRule(savedRule(order), staged.rule));

  // Dropped for good, not only hidden: if somebody changes the discount later, an old
  // choice must not come back to life.
  useEffect(() => {
    if (over) setStaged(null);
  }, [over]);

  return {
    pending: order === undefined || over ? null : staged,
    stage: (rule) => {
      if (order !== undefined) setStaged({ orderId: order.id, rule });
    },
    clear: () => setStaged(null),
  };
}
