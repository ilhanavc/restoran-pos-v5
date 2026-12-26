import { describe, expect, it } from 'vitest';
import { amountInputToCents, centsToAmountInput } from './amount-input';

describe('centsToAmountInput', () => {
  it('uses a decimal comma', () => {
    expect(centsToAmountInput(38500)).toBe('385,00');
    expect(centsToAmountInput(1250)).toBe('12,50');
    expect(centsToAmountInput(5)).toBe('0,05');
    expect(centsToAmountInput(123456789)).toBe('1234567,89'); // no thousands separator
  });

  it('reads back what a cashier types (audit N-233: the dialogs\' own parser)', () => {
    expect(amountInputToCents('')).toBeNull();
    expect(amountInputToCents('  ')).toBeNull();
    expect(amountInputToCents(' 12,5 ')).toBe(1250);
    expect(amountInputToCents('12.50')).toBe(1250);
    expect(amountInputToCents('0,1')).toBe(10);
    expect(amountInputToCents('-5')).toBe(0);
    expect(amountInputToCents('abc')).toBe(0);
    expect(amountInputToCents('1,005')).toBe(0); // no such amount in kuruş
    // A dot before three digits separates thousands, as people write it.
    expect(amountInputToCents('1.250')).toBe(125000);
    expect(amountInputToCents('1.234,50')).toBe(123450);
  });

  it('round-trips through the modal parser to the same cents', () => {
    for (const cents of [0, 5, 99, 1250, 38500, 100000, 123456789]) {
      expect(amountInputToCents(centsToAmountInput(cents))).toBe(cents);
    }
  });
});
