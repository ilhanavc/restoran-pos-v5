import { describe, expect, it } from 'vitest';
import type { ApiOrderItem } from './api';
import { adisyonTotals, savedTotals } from './orderTotals';

const NONE = { discount_type: null, discount_value: null, discount_cents: 0 };
const TEN_PERCENT = { discount_type: 'percent', discount_value: 10 } as const;
const item = (total_cents: number, over: Partial<ApiOrderItem> = {}): ApiOrderItem =>
  ({ total_cents, status: 'sent', is_comped: false, ...over }) as ApiOrderItem;

describe('savedTotals', () => {
  it('subtotal = total + discount (ADR-064 K3)', () => {
    expect(savedTotals({ total_cents: 21000, ...TEN_PERCENT, discount_cents: 2333 })).toEqual({
      subtotalCents: 23333,
      totalCents: 21000,
      discount: { cents: 2333, percent: 10 },
    });
    expect(
      savedTotals({ total_cents: 0, discount_type: 'amount', discount_value: 5000, discount_cents: 4000 }),
    ).toEqual({ subtotalCents: 4000, totalCents: 0, discount: { cents: 4000, percent: null } });
  });

  it('no discount, or a rule that took nothing off → no discount line', () => {
    expect(savedTotals({ total_cents: 5000, ...NONE }).discount).toBeNull();
    expect(savedTotals({ total_cents: 0, ...TEN_PERCENT, discount_cents: 0 }).discount).toBeNull();
  });

  it('a server without the discount fields still shows the total', () => {
    expect(savedTotals({ total_cents: 5000 } as never)).toEqual({
      subtotalCents: 5000,
      totalCents: 5000,
      discount: null,
    });
  });
});

describe('adisyonTotals', () => {
  const saved = { total_cents: 21000, ...TEN_PERCENT, discount_cents: 2333 };

  it.each([['yemeksepeti', true], ['trendyol_go', undefined], [null, undefined]])('%s: one discount for both shares? %s (ADR-067 Amd8)', (channel, combined) => {
    const order = { total_cents: 40000, discount_type: 'amount', discount_value: 8000, discount_cents: 8000, channel } as const;
    const { discount } = adisyonTotals({ order, mergedItems: [], hasStagedEdits: false, cartSubtotalCents: 0 });
    expect(discount?.cents).toBe(8000);
    expect(discount?.combined).toBe(combined);
  });

  it('a new order: only the cart', () => {
    expect(
      adisyonTotals({ order: undefined, mergedItems: [], hasStagedEdits: false, cartSubtotalCents: 700 }),
    ).toEqual({ subtotalCents: 700, totalCents: 700, discount: null });
  });

  it('nothing pending: the server decides, the items are not summed again', () => {
    expect(
      adisyonTotals({ order: saved, mergedItems: [item(1)], hasStagedEdits: false, cartSubtotalCents: 0 }),
    ).toEqual(savedTotals(saved));
  });

  it('unsaved new items: percent on the new subtotal, not only on the saved part', () => {
    expect(
      adisyonTotals({ order: saved, mergedItems: [], hasStagedEdits: false, cartSubtotalCents: 10000 }),
    ).toEqual({ subtotalCents: 33333, totalCents: 30000, discount: { cents: 3333, percent: 10 } });
  });

  it('unsaved edits: cancelled and comped items are out before the discount', () => {
    expect(
      adisyonTotals({
        order: saved,
        mergedItems: [item(20000), item(3333, { is_comped: true }), item(900, { status: 'cancelled' })],
        hasStagedEdits: true,
        cartSubtotalCents: 0,
      }),
    ).toEqual({ subtotalCents: 20000, totalCents: 18000, discount: { cents: 2000, percent: 10 } });
  });

  it('a TL discount is cut to the subtotal and comes back when items are added', () => {
    const order = { total_cents: 0, discount_type: 'amount', discount_value: 5000, discount_cents: 4000 } as const;
    const withCart = (cartSubtotalCents: number) =>
      adisyonTotals({ order, mergedItems: [], hasStagedEdits: false, cartSubtotalCents });
    expect(withCart(500)).toMatchObject({ totalCents: 0, discount: { cents: 4500, percent: null } });
    expect(withCart(3000)).toMatchObject({ totalCents: 2000, discount: { cents: 5000, percent: null } });
  });

  it('without a discount the numbers are the old ones', () => {
    const order = { total_cents: 5000, ...NONE };
    expect(
      adisyonTotals({ order, mergedItems: [item(4000)], hasStagedEdits: true, cartSubtotalCents: 700 }),
    ).toEqual({ subtotalCents: 4700, totalCents: 4700, discount: null });
  });
});
