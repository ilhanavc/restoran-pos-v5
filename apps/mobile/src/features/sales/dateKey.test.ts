import { describe, expect, it } from 'vitest';

import { dayFromOffset, toDateKey } from './dateKey';

describe('sales day (audit N-134)', () => {
  it('"today" follows the clock across midnight', () => {
    const before = new Date(2026, 11, 20, 23, 59, 30);
    const after = new Date(2026, 11, 21, 0, 0, 30);
    expect(toDateKey(dayFromOffset(0, before))).toBe('2026-12-20');
    expect(toDateKey(dayFromOffset(0, after))).toBe('2026-12-21');
    expect(toDateKey(dayFromOffset(-1, after))).toBe('2026-12-20');
  });

  it('crosses month and year boundaries', () => {
    const newYear = new Date(2027, 0, 1, 1, 0, 0);
    expect(toDateKey(dayFromOffset(-1, newYear))).toBe('2026-12-31');
  });

  it('does not mutate the given date', () => {
    const now = new Date(2026, 11, 21, 15, 0, 0);
    dayFromOffset(-3, now);
    expect(now.getHours()).toBe(15);
  });
});
