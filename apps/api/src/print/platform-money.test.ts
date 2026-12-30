import { describe, expect, it } from 'vitest';
import { slipMoney, slipPayments } from './platform-money.js';

const order = { total_cents: 43000, discount_type: 'amount', discount_value: 5000, discount_cents: 5000 };
const share = { platformDiscountCents: 3000, platformDueCents: 3000 };

describe('the money on a slip of a platform order (ADR-067 Amd8 item 3)', () => {
  it('Yemeksepeti: one line "Toplam İndirim Bedeli", what the guest pays, nothing about the platform', () => {
    expect(slipMoney(order, { platform: 'yemeksepeti', ...share })).toEqual({
      totalCents: 40000, discount: { cents: 8000, percent: null, label: 'Toplam İndirim Bedeli' }, platformDueCents: 0,
    });
  });

  it('Yemeksepeti, only the platform gives something: still one line', () => {
    const own = { ...order, discount_type: null, discount_value: null, discount_cents: 0 };
    expect(slipMoney(own, { platform: 'yemeksepeti', ...share }).discount).toEqual({ cents: 3000, percent: null, label: 'Toplam İndirim Bedeli' });
    expect(slipMoney(own, { platform: 'yemeksepeti', platformDiscountCents: 0, platformDueCents: 43000 })).toEqual({ totalCents: 43000, discount: null, platformDueCents: 0 });
  });

  it('Trendyol Go and our own orders: as before', () => {
    expect(slipMoney(order, { platform: 'trendyol_go', ...share })).toEqual({ totalCents: 43000, discount: { cents: 5000, percent: null }, platformDueCents: 3000 });
    expect(slipMoney(order, null)).toEqual({ totalCents: 43000, discount: { cents: 5000, percent: null }, platformDueCents: 0 });
  });

  it('the payments still add up to the total on the slip', () => {
    const atTheDoor = [{ type: 'cash', amountCents: 40000 }, { type: 'platform', amountCents: 3000 }];
    expect(slipPayments(atTheDoor, 3000)).toEqual([{ type: 'cash', amountCents: 40000 }]);
    expect(slipPayments([{ type: 'platform', amountCents: 43000 }], 3000)).toEqual([{ type: 'platform', amountCents: 40000 }]);
    expect(slipPayments(atTheDoor, 0)).toEqual(atTheDoor);
  });
});
