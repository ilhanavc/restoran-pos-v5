import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { presetWindow } from '../components/AuditLogFilterBar';

/** Audit N-166 — the presets cover the same days as the report screens. */
describe('presetWindow', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 23, 15, 30));
  });
  afterEach(() => vi.useRealTimers());

  it('counts today in "last 7 / 30 days"', () => {
    expect(presetWindow('last7').from).toBe(new Date(2026, 11, 17).toISOString());
    expect(presetWindow('last30').from).toBe(new Date(2026, 10, 24).toISOString());
  });

  it('ends yesterday before today starts (the server includes the upper bound)', () => {
    const { from, to } = presetWindow('yesterday');
    expect(from).toBe(new Date(2026, 11, 22).toISOString());
    expect(new Date(to!).getTime()).toBe(new Date(2026, 11, 23).getTime() - 1);
  });
});
