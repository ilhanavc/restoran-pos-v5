import { describe, expect, it } from 'vitest';
import { previewTotals, savedTotals, type BillRow } from './bill-totals.js';
import { applyDiscount, type DiscountRule } from './discount.js';

const row = (subtotal: number, rule: DiscountRule | null): BillRow => {
  const r = applyDiscount(subtotal, rule);
  return {
    total_cents: r.totalCents,
    discount_type: rule?.type ?? null,
    discount_value: rule?.value ?? null,
    discount_cents: r.discountCents,
  };
};
const TEN: DiscountRule = { type: 'percent', value: 10 };

describe('bill totals (ADR-064)', () => {
  it('saved: subtotal = total + discount; nothing came off → no discount', () => {
    expect(savedTotals(row(23333, TEN))).toEqual({
      subtotalCents: 23333,
      totalCents: 21000,
      discount: { cents: 2333, percent: 10 },
    });
    expect(savedTotals(row(5000, null)).discount).toBeNull();
    expect(savedTotals(row(0, TEN)).discount).toBeNull();
  });

  it('the preview is what the server writes when the change is saved', () => {
    const rules: Array<DiscountRule | null> = [null, TEN, { type: 'percent', value: 33 }, { type: 'amount', value: 5000 }];
    for (const rule of rules) {
      for (let i = 0; i < 200; i++) {
        const saved = Math.floor(Math.random() * 90000);
        const edited = Math.random() < 0.5 ? null : Math.floor(Math.random() * 90000);
        const cart = Math.random() < 0.3 ? 0 : Math.floor(Math.random() * 90000);
        const after = savedTotals(row((edited ?? saved) + cart, rule));
        expect(
          previewTotals({ order: row(saved, rule), editedItemsCents: edited, cartSubtotalCents: cart }),
        ).toEqual(after);
      }
    }
  });

  // A price lowered by hand and then a cheaper portion: the row goes below zero until the
  // server refuses it on save. The screen must show that, not crash.
  it('🔴 an edit that goes below zero is shown as it is and never throws', () => {
    for (const rule of [null, TEN, { type: 'amount', value: 5000 } as const]) {
      expect(
        previewTotals({ order: row(500, rule), editedItemsCents: -500, cartSubtotalCents: 0 }),
      ).toEqual({ subtotalCents: -500, totalCents: -500, discount: null });
    }
  });

  it('no order yet: only the cart', () => {
    expect(previewTotals({ order: null, editedItemsCents: null, cartSubtotalCents: 700 })).toEqual({
      subtotalCents: 700,
      totalCents: 700,
      discount: null,
    });
  });
});
