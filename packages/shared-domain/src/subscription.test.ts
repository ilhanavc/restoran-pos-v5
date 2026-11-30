import { describe, expect, it } from 'vitest';
import { OrderStatusSchema } from '@restoran-pos/shared-types';
import {
  LOCK_DEFER_MAX_MS,
  TERMINAL_ORDER_STATUSES,
  TRIAL_LENGTH_DAYS,
  endOfLocalDate,
  endOfLocalDayPeriod,
  isLockPending,
  isLockQuietHour,
  isTerminalOrderStatus,
  nextSubscriptionState,
  subscriptionDaysLeft,
  subscriptionDueAt,
  trialEndsAt,
  type SubscriptionStateInput,
} from './subscription.js';

const IST = 'Europe/Istanbul';
const BERLIN = 'Europe/Berlin';
const SANTIAGO = 'America/Santiago';

const at = (iso: string): Date => new Date(iso);

/** Local calendar date + hour of an instant, for property checks. */
function local(instant: Date, timeZone: string): { date: string; hour: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(instant);
  const get = (t: string): string => parts.find((p) => p.type === t)?.value ?? '';
  return { date: `${get('year')}-${get('month')}-${get('day')}`, hour: Number(get('hour')) };
}

describe('ADR-053 K1.3 day counting (signup day = day 1)', () => {
  it('S5 example: 1 Dec signup (Istanbul) → trial ends 16 Dec 00:00 local', () => {
    expect(TRIAL_LENGTH_DAYS).toBe(15);
    // 1 Dec 14:00 Istanbul (UTC+3, no DST) → 16 Dec 00:00 Istanbul = 15 Dec 21:00Z.
    expect(trialEndsAt(at('2026-12-01T11:00:00Z'), IST).toISOString()).toBe('2026-12-15T21:00:00.000Z');
  });

  it('the LOCAL day counts, not the UTC day (signup 00:30 Istanbul = previous UTC day)', () => {
    // 2026-11-30T21:30Z = 1 Dec 00:30 Istanbul → still day 1 = 1 Dec.
    expect(trialEndsAt(at('2026-11-30T21:30:00Z'), IST).toISOString()).toBe('2026-12-15T21:00:00.000Z');
    // 23:59 local on 1 Dec → same end.
    expect(trialEndsAt(at('2026-12-01T20:59:00Z'), IST).toISOString()).toBe('2026-12-15T21:00:00.000Z');
  });

  it('month end: 31 Jan → 15 Feb 00:00; 20 Feb 2027 (non-leap) → 7 Mar; 20 Feb 2028 (leap) → 6 Mar', () => {
    expect(local(trialEndsAt(at('2027-01-31T09:00:00Z'), IST), IST)).toEqual({ date: '2027-02-15', hour: 0 });
    expect(local(trialEndsAt(at('2027-02-20T09:00:00Z'), IST), IST)).toEqual({ date: '2027-03-07', hour: 0 });
    expect(local(trialEndsAt(at('2028-02-20T09:00:00Z'), IST), IST)).toEqual({ date: '2028-03-06', hour: 0 });
  });

  it('year end: 25 Dec → 9 Jan next year', () => {
    expect(local(trialEndsAt(at('2026-12-25T09:00:00Z'), IST), IST)).toEqual({ date: '2027-01-09', hour: 0 });
  });

  it('DST spring (Berlin, 29 Mar 2026 02:00→03:00): end is local midnight (UTC+2 after the jump)', () => {
    // Signup 20 Mar (UTC+1) → ends 4 Apr 00:00 Berlin (UTC+2) = 3 Apr 22:00Z.
    expect(trialEndsAt(at('2026-03-20T10:00:00Z'), BERLIN).toISOString()).toBe('2026-04-03T22:00:00.000Z');
    // A period ending ON the transition day: day 15 = 28 Mar → end 29 Mar 00:00 (UTC+1) = 28 Mar 23:00Z.
    expect(trialEndsAt(at('2026-03-14T10:00:00Z'), BERLIN).toISOString()).toBe('2026-03-28T23:00:00.000Z');
  });

  it('DST autumn (Berlin, 25 Oct 2026 03:00→02:00): midnight before the repeat hour', () => {
    // Day 15 = 24 Oct → end 25 Oct 00:00 (still UTC+2) = 24 Oct 22:00Z.
    expect(trialEndsAt(at('2026-10-10T10:00:00Z'), BERLIN).toISOString()).toBe('2026-10-24T22:00:00.000Z');
    // Signup on the transition day, 25-hour day: ends 9 Nov 00:00 (UTC+1) = 8 Nov 23:00Z.
    expect(trialEndsAt(at('2026-10-25T10:00:00Z'), BERLIN).toISOString()).toBe('2026-11-08T23:00:00.000Z');
  });

  it('zone whose DST jump skips/repeats MIDNIGHT (Santiago): end = first instant of the local day', () => {
    // Properties only (no hard-coded tzdata): the result is on the target local
    // date and one millisecond earlier is the previous local date.
    for (let d = 0; d < 400; d += 1) {
      const signup = new Date(Date.UTC(2026, 0, 1, 15) + d * 24 * 60 * 60 * 1000);
      const end = trialEndsAt(signup, SANTIAGO);
      const before = local(new Date(end.getTime() - 1), SANTIAGO);
      const startLocal = local(signup, SANTIAGO);
      const expected = new Date(`${startLocal.date}T00:00:00Z`);
      expected.setUTCDate(expected.getUTCDate() + TRIAL_LENGTH_DAYS);
      expect(local(end, SANTIAGO).date, signup.toISOString()).toBe(expected.toISOString().slice(0, 10));
      expect(before.date, signup.toISOString()).not.toBe(local(end, SANTIAGO).date);
    }
  });

  it('endOfLocalDayPeriod rejects a non-positive / fractional day count', () => {
    expect(() => endOfLocalDayPeriod(at('2026-12-01T10:00:00Z'), 0, IST)).toThrow(RangeError);
    expect(() => endOfLocalDayPeriod(at('2026-12-01T10:00:00Z'), 1.5, IST)).toThrow(RangeError);
    expect(endOfLocalDayPeriod(at('2026-12-01T10:00:00Z'), 1, IST).toISOString()).toBe('2026-12-01T21:00:00.000Z');
  });

  it('paid_until = end of the last covered local day (incl. month end and DST)', () => {
    expect(endOfLocalDate('2026-12-31', IST).toISOString()).toBe('2026-12-31T21:00:00.000Z');
    expect(endOfLocalDate('2027-02-28', IST).toISOString()).toBe('2027-02-28T21:00:00.000Z');
    expect(endOfLocalDate('2026-03-28', BERLIN).toISOString()).toBe('2026-03-28T23:00:00.000Z');
    expect(endOfLocalDate('2026-03-29', BERLIN).toISOString()).toBe('2026-03-29T22:00:00.000Z');
  });

  it('paid_until rejects malformed / impossible dates', () => {
    for (const bad of ['2026-2-01', '2026-02-30', '2027-02-29', '20261201', '']) {
      expect(() => endOfLocalDate(bad, IST), bad).toThrow(RangeError);
    }
    expect(() => endOfLocalDate('2028-02-29', IST)).not.toThrow();
  });
});

describe('ADR-053 K4.2 quiet hours (local 04:00–06:59)', () => {
  it('boundaries in Istanbul', () => {
    expect(isLockQuietHour(at('2026-12-16T00:59:59Z'), IST)).toBe(false); // 03:59:59
    expect(isLockQuietHour(at('2026-12-16T01:00:00Z'), IST)).toBe(true); // 04:00
    expect(isLockQuietHour(at('2026-12-16T03:59:59Z'), IST)).toBe(true); // 06:59:59
    expect(isLockQuietHour(at('2026-12-16T04:00:00Z'), IST)).toBe(false); // 07:00
  });

  it('follows the tenant zone across DST (Berlin 04:00 = 03:00Z in winter, 02:00Z in summer)', () => {
    expect(isLockQuietHour(at('2026-01-10T03:00:00Z'), BERLIN)).toBe(true);
    expect(isLockQuietHour(at('2026-07-10T02:00:00Z'), BERLIN)).toBe(true);
    expect(isLockQuietHour(at('2026-07-10T05:00:00Z'), BERLIN)).toBe(false); // 07:00 summer
  });
});

describe('ADR-053 K4.2 / SF4 terminal order statuses', () => {
  it('terminal = paid, cancelled, void, merged (mig 075 NOT IN list)', () => {
    expect(TERMINAL_ORDER_STATUSES).toEqual(['paid', 'cancelled', 'void', 'merged']);
  });

  it('every enum value is classified; non-terminal = all the others', () => {
    const nonTerminal = OrderStatusSchema.options.filter((s) => !isTerminalOrderStatus(s));
    expect(nonTerminal).toEqual(['open', 'sent_to_kitchen', 'partially_served', 'served', 'billed']);
    expect(nonTerminal.length + TERMINAL_ORDER_STATUSES.length).toBe(OrderStatusSchema.options.length);
  });
});

describe('ADR-053 K1.2 / K8.1 display helpers', () => {
  const trial: SubscriptionStateInput = {
    status: 'trial',
    trialEndsAt: at('2026-12-15T21:00:00Z'), // 16 Dec 00:00 Istanbul
    paidUntil: null,
  };

  it('due date per status', () => {
    expect(subscriptionDueAt(trial)).toEqual(trial.trialEndsAt);
    expect(subscriptionDueAt({ status: 'active', trialEndsAt: null, paidUntil: at('2027-01-01T00:00:00Z') })).toEqual(
      at('2027-01-01T00:00:00Z'),
    );
    expect(subscriptionDueAt({ status: 'complimentary', trialEndsAt: null, paidUntil: null })).toBeNull();
    expect(subscriptionDueAt({ status: 'locked', trialEndsAt: at('2026-01-01T00:00:00Z'), paidUntil: null })).toBeNull();
  });

  it('daysLeft: signup day 15, last day 1, after the end 0; null when nothing is due', () => {
    expect(subscriptionDaysLeft(trial, at('2026-12-01T08:00:00Z'), IST)).toBe(15);
    expect(subscriptionDaysLeft(trial, at('2026-12-13T08:00:00Z'), IST)).toBe(3);
    expect(subscriptionDaysLeft(trial, at('2026-12-15T20:59:59Z'), IST)).toBe(1); // 15 Dec 23:59:59 local
    expect(subscriptionDaysLeft(trial, at('2026-12-15T21:00:00Z'), IST)).toBe(0);
    expect(subscriptionDaysLeft({ status: 'complimentary', trialEndsAt: null, paidUntil: null }, at('2026-12-01T08:00:00Z'), IST)).toBeNull();
  });

  it('daysLeft counts calendar days across DST (Berlin)', () => {
    const berlinTrial: SubscriptionStateInput = {
      status: 'trial',
      trialEndsAt: trialEndsAt(at('2026-03-20T10:00:00Z'), BERLIN),
      paidUntil: null,
    };
    expect(subscriptionDaysLeft(berlinTrial, at('2026-03-20T10:00:00Z'), BERLIN)).toBe(15);
    expect(subscriptionDaysLeft(berlinTrial, at('2026-04-03T10:00:00Z'), BERLIN)).toBe(1);
  });

  it('lock pending = period over but not locked yet (display only)', () => {
    expect(isLockPending(trial, at('2026-12-15T20:59:59Z'))).toBe(false);
    expect(isLockPending(trial, at('2026-12-15T21:00:00Z'))).toBe(true);
    expect(isLockPending({ status: 'complimentary', trialEndsAt: null, paidUntil: null }, at('2030-01-01T00:00:00Z'))).toBe(false);
  });
});

describe('ADR-053 K4.3-4.4 nextSubscriptionState (same order as lock_subscription())', () => {
  const dueAt = at('2026-12-15T21:00:00Z'); // 16 Dec 00:00 Istanbul
  const trial: SubscriptionStateInput = { status: 'trial', trialEndsAt: dueAt, paidUntil: null };
  const active: SubscriptionStateInput = { status: 'active', trialEndsAt: null, paidUntil: dueAt };
  const firstQuiet = at('2026-12-16T01:00:00Z'); // 16 Dec 04:00 Istanbul
  const nextQuiet = at('2026-12-17T01:00:00Z'); // 17 Dec 04:00 = due + 28 h

  it('complimentary and locked are never lockable, even long overdue', () => {
    for (const status of ['complimentary', 'locked'] as const) {
      expect(nextSubscriptionState({ status, trialEndsAt: dueAt, paidUntil: dueAt }, nextQuiet, IST, 0)).toEqual({
        kind: 'unchanged',
        reason: 'not_lockable',
      });
    }
  });

  it('not due yet → unchanged (even in quiet hours)', () => {
    expect(nextSubscriptionState(trial, at('2026-12-15T01:00:00Z'), IST, 0)).toEqual({
      kind: 'unchanged',
      reason: 'not_due',
    });
  });

  it('due but outside quiet hours → unchanged (no lock mid-service)', () => {
    expect(nextSubscriptionState(trial, at('2026-12-16T10:00:00Z'), IST, 0)).toEqual({
      kind: 'unchanged',
      reason: 'outside_quiet_hours',
    });
  });

  it('first quiet hour, no open order → lock with the status-specific reason', () => {
    expect(nextSubscriptionState(trial, firstQuiet, IST, 0)).toEqual({
      kind: 'lock',
      lockReason: 'trial_expired',
      forced: false,
      dueAt,
      openOrderCount: 0,
    });
    expect(nextSubscriptionState(active, firstQuiet, IST, 0)).toMatchObject({
      kind: 'lock',
      lockReason: 'paid_period_expired',
      forced: false,
    });
  });

  it('S1: an open order defers the first night; the next night locks anyway (forced)', () => {
    expect(nextSubscriptionState(trial, firstQuiet, IST, 2)).toEqual({ kind: 'deferred', dueAt, openOrderCount: 2 });
    expect(nextSubscriptionState(trial, nextQuiet, IST, 2)).toEqual({
      kind: 'lock',
      lockReason: 'trial_expired',
      forced: true,
      dueAt,
      openOrderCount: 2,
    });
  });

  it('the cap is exactly due + 24 h', () => {
    // A tenant in a zone where due + 24 h falls into quiet hours: due 04:30 local.
    const due = at('2026-12-16T01:30:00Z');
    const row: SubscriptionStateInput = { status: 'trial', trialEndsAt: due, paidUntil: null };
    const justBefore = new Date(due.getTime() + LOCK_DEFER_MAX_MS - 1);
    const exactly = new Date(due.getTime() + LOCK_DEFER_MAX_MS);
    expect(nextSubscriptionState(row, justBefore, IST, 1).kind).toBe('deferred');
    expect(nextSubscriptionState(row, exactly, IST, 1)).toMatchObject({ kind: 'lock', forced: true });
  });

  it('rejects an invalid open-order count', () => {
    expect(() => nextSubscriptionState(trial, firstQuiet, IST, -1)).toThrow(RangeError);
    expect(() => nextSubscriptionState(trial, firstQuiet, IST, 0.5)).toThrow(RangeError);
  });
});
