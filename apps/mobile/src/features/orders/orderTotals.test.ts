import { describe, expect, it } from 'vitest';

import { OrderDetailResponseSchema, toActiveOrder } from '../../api/schemas';
import tr from '../../i18n/locales/tr.json';
import { orderTotals } from './orderTotals';

const item = (id: string, total: number, over: object = {}): object => ({
  id,
  order_id: 'o',
  product_id: 'p',
  product_name: 'Pide',
  unit_price_cents: total,
  quantity: 1,
  total_cents: total,
  status: 'sent',
  created_by_user_id: null,
  variant_name_snapshot: null,
  ...over,
});
/** As the phone reads it: through the real schema of `GET /orders/:id`. */
const read = (money: object, items: object[] = []) =>
  toActiveOrder(
    OrderDetailResponseSchema.parse({
      data: { order: { id: 'o', table_id: 't', status: 'open', ...money }, items },
    }),
  );
const TEN = { total_cents: 21000, discount_type: 'percent', discount_value: 10, discount_cents: 2333 };

describe('order screen totals (ADR-064 K9)', () => {
  it('saved bill: the numbers of the server', () => {
    const order = read(TEN);
    expect(
      orderTotals({ order, mergedItems: order.items, hasStagedEdits: false, cartSubtotalCents: 0 }),
    ).toEqual({ subtotalCents: 23333, totalCents: 21000, discount: { cents: 2333, percent: 10 } });
  });

  it('a new item is discounted in the preview too', () => {
    const order = read(TEN);
    expect(
      orderTotals({ order, mergedItems: order.items, hasStagedEdits: false, cartSubtotalCents: 10000 }),
    ).toEqual({ subtotalCents: 33333, totalCents: 30000, discount: { cents: 3333, percent: 10 } });
  });

  it('🔴 while an edit is pending, comped and cancelled items stay out of the total', () => {
    const order = read({ total_cents: 20000 }, [
      item('a', 20000),
      item('b', 9000, { is_comped: true }),
      item('c', 700, { status: 'cancelled' }),
    ]);
    expect(
      orderTotals({ order, mergedItems: order.items, hasStagedEdits: true, cartSubtotalCents: 0 }),
    ).toEqual({ subtotalCents: 20000, totalCents: 20000, discount: null });
  });

  it('a server without the discount fields: the total as before', () => {
    const order = read({ total_cents: 5000 });
    expect(
      orderTotals({ order, mergedItems: [], hasStagedEdits: false, cartSubtotalCents: 700 }),
    ).toEqual({ subtotalCents: 5700, totalCents: 5700, discount: null });
  });

  it('an unknown kind of discount never breaks reading the bill', () => {
    expect(read({ ...TEN, discount_type: 'coupon' }).total_cents).toBe(21000);
  });

  it('Yemeksepeti: one discount for both shares, under its own name (ADR-067 Amd8)', () => {
    const of = (channel: string) => orderTotals({
      order: read({ total_cents: 40000, discount_type: 'amount', discount_value: 8000, discount_cents: 8000, channel }),
      mergedItems: [], hasStagedEdits: false, cartSubtotalCents: 0,
    }).discount;
    expect(of('yemeksepeti')).toEqual({ cents: 8000, percent: null, combined: true });
    expect(of('trendyol_go')).toEqual({ cents: 8000, percent: null });
    expect(tr.order.discount.labelCombined).toBe('Toplam İndirim Bedeli');
  });

  it('a new order: only the cart', () => {
    expect(
      orderTotals({ order: null, mergedItems: [], hasStagedEdits: false, cartSubtotalCents: 700 }).totalCents,
    ).toBe(700);
  });

  it('a merge or a move refused because of a discount has its own message', () => {
    expect(tr.tables.merge.errors.hasDiscount).toMatch(/indirim/);
    expect(tr.order.moveItem.errors.ORDER_HAS_DISCOUNT).toMatch(/indirim/);
  });
});
