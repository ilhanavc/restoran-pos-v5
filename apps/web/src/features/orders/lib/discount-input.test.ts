import { describe, expect, it } from 'vitest';
import type { DiscountRule } from '@restoran-pos/shared-domain';
import { discountProblem, parseDiscountInput } from './discount-input';

describe('parseDiscountInput', () => {
  it.each([
    ['1', 1],
    ['100', 100],
    [' 10 ', 10],
    ['', null],
    ['0', 'invalid'],
    ['101', 'invalid'],
    ['10,5', 'invalid'],
    ['-5', 'invalid'],
    ['1e2', 'invalid'],
    ['%10', 'invalid'],
  ])('percent %j → %j', (input, expected) => {
    expect(parseDiscountInput('percent', input)).toBe(expected);
  });

  it.each([
    ['150', 15_000],
    ['150,5', 15_050],
    ['150,50', 15_050],
    ['10.50', 1_050],
    // The dot of thousands, not 1,25 ₺.
    ['1.250', 125_000],
    ['1.250,50', 125_050],
    ['12.345.678', 1_234_567_800],
    ['0,01', 1],
    ['', null],
    ['0', 'invalid'],
    ['0,00', 'invalid'],
    ['1.25.0', 'invalid'],
    ['1,250', 'invalid'],
    ['0.250', 'invalid'],
    ['10,505', 'invalid'],
    ['-5', 'invalid'],
    ['abc', 'invalid'],
  ])('amount %j → %j', (input, expected) => {
    expect(parseDiscountInput('amount', input)).toBe(expected);
  });
});

describe('discountProblem', () => {
  const percent = (value: number): DiscountRule => ({ type: 'percent', value });
  const amount = (value: number): DiscountRule => ({ type: 'amount', value });
  const bill = { subtotalCents: 10_000, currentDiscountCents: 0, paidCents: 0 };

  it('the whole bill is allowed, one kuruş more is not', () => {
    expect(discountProblem({ ...bill, rule: amount(10_000) })).toBeNull();
    expect(discountProblem({ ...bill, rule: amount(10_001) })).toBe('exceedsTotal');
    expect(discountProblem({ ...bill, rule: percent(100) })).toBeNull();
  });

  it('nothing to discount', () => {
    expect(discountProblem({ ...bill, subtotalCents: 0, rule: percent(10) })).toBe('nothingToDiscount');
  });

  it('after a payment: down to what was paid, never less than now', () => {
    const paid = { ...bill, currentDiscountCents: 1_000, paidCents: 6_000 };
    expect(discountProblem({ ...paid, rule: amount(4_000) })).toBeNull();
    expect(discountProblem({ ...paid, rule: amount(4_001) })).toBe('belowPaid');
    expect(discountProblem({ ...paid, rule: percent(9) })).toBe('cannotShrink');
    expect(discountProblem({ ...paid, paidCents: 0, rule: percent(9) })).toBeNull();
  });
});
