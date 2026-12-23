import { describe, expect, it } from 'vitest';
import {
  addMoney,
  formatMoney,
  multiplyMoney,
  parseMoney,
  parsePriceInput,
  subtractMoney,
} from './money.js';

describe('addMoney', () => {
  it('adds two cent values', () => { expect(addMoney(100, 50)).toBe(150); });
  it('adds zero', () => { expect(addMoney(100, 0)).toBe(100); });
  it('boundary: MAX_SAFE_INTEGER safe range', () => {
    expect(addMoney((Number.MAX_SAFE_INTEGER - 1) as never, 1 as never)).toBe(Number.MAX_SAFE_INTEGER);
  });
});

describe('subtractMoney', () => {
  it('subtracts', () => { expect(subtractMoney(200, 50)).toBe(150); });
  it('subtracts to zero', () => { expect(subtractMoney(100, 100)).toBe(0); });
  it('throws on negative result', () => { expect(() => subtractMoney(50, 100)).toThrow(RangeError); });
});

describe('multiplyMoney', () => {
  it('multiplies', () => { expect(multiplyMoney(100, 3)).toBe(300); });
  it('rounds fractional result', () => { expect(multiplyMoney(100, 1.5)).toBe(150); });
  it('rounds 0.5 kuruş', () => { expect(multiplyMoney(1, 0.5)).toBe(1); });
  it('throws on negative factor', () => { expect(() => multiplyMoney(100, -1)).toThrow(RangeError); });
  it('zero factor returns 0', () => { expect(multiplyMoney(100, 0)).toBe(0); });
});

describe('formatMoney', () => {
  it('formats 12345 cents as ₺123,45', () => {
    const result = formatMoney(12345);
    expect(result).toContain('123');
    expect(result).toContain('45');
  });
  it('formats 0 cents', () => {
    const result = formatMoney(0);
    expect(result).toContain('0');
  });
});

describe('parseMoney', () => {
  it('parses 123.45', () => { expect(parseMoney('123.45')).toBe(12345); });
  it('parses with comma', () => { expect(parseMoney('123,45')).toBe(12345); });
  it('throws on invalid input', () => { expect(() => parseMoney('abc')).toThrow(TypeError); });
});

describe('parsePriceInput (audit N-06)', () => {
  it.each([
    ['12,50', 1250],
    ['12.50', 1250],
    ['12.5', 1250],
    ['1250,00', 125000],
    ['1.250', 125000],
    ['1.250,50', 125050],
    ['12,', 1200],
    ['0', 0],
    [' 85 ', 8500],
  ])('reads %j as %i cents', (text, cents) => {
    expect(parsePriceInput(text)).toBe(cents);
  });

  it.each(['', '   ', 'abc', '-5', '12,505', '12.5050', '1,2,3', '1.25,00', ',', '.'])(
    'rejects %j',
    (text) => {
      expect(parsePriceInput(text)).toBeNull();
    },
  );
});
