import { describe, expect, it } from 'vitest';
import { applyDiscount, discountedShare, openItemTotals, type DiscountRule } from './discount.js';

const pct = (value: number): DiscountRule => ({ type: 'percent', value });
const tl = (value: number): DiscountRule => ({ type: 'amount', value });

describe('applyDiscount (ADR-064 K2)', () => {
  it.each<[number, DiscountRule | null, number]>([
    [10000, null, 0],
    [10000, pct(10), 1000],
    [10000, pct(100), 10000],
    [9999, pct(10), 1000], // 999.9
    [5, pct(10), 1], // 0.5 → for the guest
    [4, pct(10), 0], // 0.4
    [0, pct(50), 0],
    [10000, tl(2500), 2500],
    [2000, tl(2500), 2000], // capped
    [0, tl(2500), 0],
  ])('%i with %o → %i off', (subtotal, rule, discount) => {
    expect(applyDiscount(subtotal, rule)).toEqual({ discountCents: discount, totalCents: subtotal - discount });
  });

  it('never gives a negative or fractional total', () => {
    for (let subtotal = 0; subtotal <= 300; subtotal++) {
      for (let p = 1; p <= 100; p++) {
        const r = applyDiscount(subtotal, pct(p));
        expect(Number.isInteger(r.discountCents) && r.totalCents >= 0).toBe(true);
        expect(r.discountCents + r.totalCents).toBe(subtotal);
      }
    }
  });

  it.each([pct(0), pct(101), pct(2.5), tl(0), tl(-100), tl(1.5)])('refuses the rule %o', (rule) => {
    expect(() => applyDiscount(1000, rule)).toThrow(RangeError);
  });

  it('refuses a broken subtotal', () => {
    expect(() => applyDiscount(-1, null)).toThrow(RangeError);
    expect(() => applyDiscount(10.5, null)).toThrow(RangeError);
  });
});

describe('discountedShare (ADR-064 K4)', () => {
  /** Everybody pays in turn; returns the amounts. */
  function payAll(prices: readonly number[], rule: DiscountRule | null): number[] {
    let gross = prices.reduce((s, p) => s + p, 0);
    let net = applyDiscount(gross, rule).totalCents;
    return prices.map((price) => {
      const share = discountedShare(price, gross, net);
      gross -= price;
      net -= share;
      return share;
    });
  }
  const sum = (xs: readonly number[]): number => xs.reduce((s, x) => s + x, 0);

  it('three times 33.33 with 10 %: the parts add up exactly', () => {
    const parts = payAll([3333, 3333, 3333], pct(10));
    expect(sum(parts)).toBe(applyDiscount(9999, pct(10)).totalCents);
    expect(Math.max(...parts) - Math.min(...parts)).toBeLessThanOrEqual(1);
  });

  it('without a discount everybody pays the list price', () => {
    expect(payAll([1250, 999, 1], null)).toEqual([1250, 999, 1]);
  });

  it('a free bill costs nobody anything', () => {
    expect(payAll([1250, 999], pct(100))).toEqual([0, 0]);
  });

  it('any basket, any order, any rule: exact sum, nobody above the list price', () => {
    // Deterministic generator: a failure can be repeated.
    let seed = 20261225;
    const random = (max: number): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % max;
    };
    for (let round = 0; round < 3000; round++) {
      const prices = Array.from({ length: 1 + random(8) }, () => random(50000));
      const gross = sum(prices);
      const rule = random(2) === 0 ? pct(1 + random(100)) : tl(1 + random(gross + 1000));
      const parts = payAll(prices, rule);
      expect(sum(parts)).toBe(applyDiscount(gross, rule).totalCents);
      parts.forEach((part, i) => expect(part).toBeLessThanOrEqual(prices[i]!));
    }
  });

  it('a voided part can be paid again for the exact rest', () => {
    const prices = [3333, 3333, 3333];
    const net = applyDiscount(9999, pct(10)).totalCents;
    const parts = payAll(prices, pct(10));
    // The middle one is taken back: exactly its amount and its items are open again.
    expect(discountedShare(3333, 3333, net - parts[0]! - parts[2]!)).toBe(parts[1]);
  });

  it('stays exact beyond 2^53', () => {
    const big = 2_000_000_000;
    expect(discountedShare(big - 1, big, big - 1)).toBe(big - 2);
  });

  it('a kuruş left over from a cancelled item is never put on a guest', () => {
    expect(discountedShare(1000, 1000, 1001)).toBe(1000);
    expect(discountedShare(0, 0, 1)).toBe(0);
  });

  it('refuses impossible input instead of charging something', () => {
    expect(() => discountedShare(2, 1, 1)).toThrow(RangeError);
    expect(() => discountedShare(1, 2, -1)).toThrow(RangeError);
    expect(discountedShare(0, 0, 0)).toBe(0);
  });
});

describe('openItemTotals', () => {
  it('without a discount and by-item payments both are the total', () => {
    expect(
      openItemTotals({ totalCents: 6_765, discountCents: 0 }, { lineTotalCents: 0, amountCents: 0 }),
    ).toEqual({ remainingGrossCents: 6_765, remainingNetCents: 6_765 });
  });

  it('takes the list price from the gross and the paid amount from the net', () => {
    expect(
      openItemTotals(
        { totalCents: 9_000, discountCents: 1_000 },
        { lineTotalCents: 5_000, amountCents: 4_500 },
      ),
    ).toEqual({ remainingGrossCents: 5_000, remainingNetCents: 4_500 });
  });

  it('never goes below 0', () => {
    expect(
      openItemTotals(
        { totalCents: 100, discountCents: 0 },
        { lineTotalCents: 200, amountCents: 200 },
      ),
    ).toEqual({ remainingGrossCents: 0, remainingNetCents: 0 });
  });
});
