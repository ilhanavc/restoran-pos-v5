import { describe, expect, it } from 'vitest';
import { shownMoney } from './shown-money.js';

// Food 480, the restaurant gives 50, the platform 30: sold for 430, the guest pays 400.
const sale = { totalCents: 43000, discountCents: 5000, platformDiscountCents: 3000 };

describe('ADR-067 Amd8 item 3 — who gives how much of a discount', () => {
  it('Yemeksepeti: one discount, and what the guest pays under it', () => {
    expect(shownMoney('yemeksepeti', sale)).toEqual({ totalCents: 40000, discountCents: 8000, isOneDiscount: true });
  });

  it('Trendyol Go: as it was, the share of the restaurant and the sale', () => {
    expect(shownMoney('trendyol_go', sale)).toEqual({ totalCents: 43000, discountCents: 5000, isOneDiscount: false });
  });

  it('the subtotal is the same either way: the food costs what it costs', () => {
    for (const platform of ['yemeksepeti', 'trendyol_go']) {
      const { totalCents, discountCents } = shownMoney(platform, sale);
      expect(totalCents + discountCents).toBe(48000);
    }
  });
});
