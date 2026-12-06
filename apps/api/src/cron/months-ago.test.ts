import { describe, expect, it } from 'vitest';
import { monthsAgoIso } from './ttl-cleanup.js';

// The signup fingerprint purge must use the same cutoff as the DB's
// `now() - interval '24 months'` (signup_request_create / signup_complete),
// otherwise it deletes digests the trial-once rule still needs.
describe('monthsAgoIso — PostgreSQL calendar-month subtraction', () => {
  it('clamps to the last day of the target month (leap day → Feb 28)', () => {
    expect(monthsAgoIso(24, new Date('2028-02-29T00:30:00.000Z'))).toBe('2026-02-28T00:30:00.000Z');
  });

  it('clamps 31st to a 30-day month', () => {
    expect(monthsAgoIso(1, new Date('2026-05-31T12:00:00.000Z'))).toBe('2026-04-30T12:00:00.000Z');
  });

  it('keeps the day and time when the target month has it', () => {
    expect(monthsAgoIso(24, new Date('2026-12-06T03:30:00.000Z'))).toBe('2024-12-06T03:30:00.000Z');
  });
});
