import { describe, expect, it } from 'vitest';
import type { PlatformHistoryResponse, PlatformTenant } from '@restoran-pos/shared-types';
import { actionsOf, paymentPeriod, paymentWarnings, trialEndAfter, untilProblem } from '../actions';
import { addMonth, istanbulDay } from '../days';

const BASE: PlatformTenant = {
  id: '00000000-0000-4000-8000-000000000001',
  name: 'Pide',
  slug: 'pide',
  createdAt: '2026-12-01T09:00:00.000Z',
  status: 'trial',
  trialLastDay: '2027-01-02',
  paidLastDay: null,
  daysLeft: 7,
  lockedAt: null,
  lockReason: null,
  version: '1',
};
const TRIAL = BASE;
const ACTIVE: PlatformTenant = { ...BASE, status: 'active', paidLastDay: '2027-01-31' };
const LOCKED: PlatformTenant = { ...BASE, status: 'locked', trialLastDay: '2026-12-10', daysLeft: null, lockReason: 'trial_expired' };
const PAID_LOCK: PlatformTenant = { ...LOCKED, paidLastDay: '2026-12-10', lockReason: 'paid_period_expired' };
const TODAY = '2026-12-27';

describe('buttons per state (K6)', () => {
  it.each([
    ['trial', TRIAL, ['payment', 'extendTrial']],
    ['active', ACTIVE, ['payment']],
    ['locked after the trial', LOCKED, ['payment', 'extendTrial', 'unlock']],
    ['locked after a paid period', PAID_LOCK, ['payment', 'unlock']],
    ['free account', { ...BASE, status: 'complimentary' }, []],
    ['no subscription', { ...BASE, status: null }, []],
  ] as [string, PlatformTenant, string[]][])('%s', (_name, tenant, expected) => {
    expect(actionsOf(tenant)).toEqual(expected);
  });
});

describe('days', () => {
  it('a day begins at midnight in Istanbul, not in London', () => {
    expect(istanbulDay('2026-12-31T20:59:59Z')).toBe('2026-12-31');
    expect(istanbulDay('2026-12-31T21:00:00Z')).toBe('2027-01-01');
  });

  it.each([
    ['2026-12-26', '2027-01-26'],
    ['2027-01-31', '2027-02-28'],
    ['2028-01-31', '2028-02-29'],
    ['2027-03-31', '2027-04-30'],
    ['2026-12-31', '2027-01-31'],
    ['2027-02-28', '2027-03-28'],
  ])('one month after %s is %s', (from, to) => {
    expect(addMonth(from)).toBe(to);
  });
});

describe('proposed period of a payment (S2)', () => {
  it.each([
    ['running trial: on top of the last day', TRIAL, { from: '2027-01-02', isRunning: true, until: '2027-02-02' }],
    ['paid account at a month end', ACTIVE, { from: '2027-01-31', isRunning: true, until: '2027-02-28' }],
    ['last day is today: still running', { ...TRIAL, trialLastDay: TODAY }, { from: TODAY, isRunning: true, until: '2027-01-27' }],
    ['locked: from today', LOCKED, { from: TODAY, isRunning: false, until: '2027-01-27' }],
    ['over but not locked yet: from today', { ...ACTIVE, paidLastDay: '2026-12-26' }, { from: TODAY, isRunning: false, until: '2027-01-27' }],
  ] as [string, PlatformTenant, object][])('%s', (_name, tenant, expected) => {
    expect(paymentPeriod(tenant, TODAY)).toEqual(expected);
  });

  it.each([
    [ACTIVE, '2027-01-31', 'PLATFORM_PERIOD_SHORTENED'],
    [ACTIVE, '2027-02-01', null],
    [TRIAL, '2027-01-01', 'PLATFORM_TRIAL_SHORTENED'],
    [TRIAL, '2027-01-02', null],
    [LOCKED, '2026-12-26', 'PLATFORM_PERIOD_IN_PAST'],
    [LOCKED, TODAY, null],
    [LOCKED, '', 'PLATFORM_INVALID_DATE'],
    [LOCKED, '2027-02-30', 'PLATFORM_INVALID_DATE'],
  ] as [PlatformTenant, string, string | null][])('last day %#: %s', (tenant, until, expected) => {
    expect(untilProblem(tenant, until, TODAY)).toBe(expected);
  });
});

describe('new end of a trial, counted as the server does', () => {
  it('a running one moves by N days; a new one has today as its first day', () => {
    expect(trialEndAfter(TRIAL, 7, TODAY)).toBe('2027-01-09');
    expect(trialEndAfter(LOCKED, 7, TODAY)).toBe('2027-01-02');
    expect(trialEndAfter(LOCKED, 1, TODAY)).toBe(TODAY);
  });
});

describe('warnings before a payment (K6.1)', () => {
  const paid = (createdAt: string, amountCents: number | null): PlatformHistoryResponse['events'][number] => ({
    createdAt,
    eventType: 'subscription.payment_recorded',
    amountCents,
    reference: 'D-1',
    performedBy: 'ilk',
  });
  const kinds = (events: PlatformHistoryResponse['events'], amountCents = 150000, addedDays = 31): string[] =>
    paymentWarnings(events, { amountCents, addedDays }, TODAY).map((warning) => warning.kind);

  it('a payment in the last 20 days', () => {
    expect(kinds([paid('2026-12-07T10:00:00Z', 150000)])).toEqual(['recent']);
    expect(kinds([paid('2026-12-06T10:00:00Z', 150000)])).toEqual([]);
  });
  it('more than 62 days', () => {
    expect(kinds([], 150000, 62)).toEqual([]);
    expect(kinds([], 150000, 63)).toEqual(['long']);
  });
  it('another amount than the LAST payment, whatever else happened since', () => {
    const lock = { ...paid('2026-11-20T01:00:00Z', null), eventType: 'subscription.locked' };
    expect(kinds([lock, paid('2026-11-01T10:00:00Z', 200000), paid('2026-10-01T10:00:00Z', 150000)])).toEqual(['amount']);
    expect(kinds([lock, paid('2026-11-01T10:00:00Z', 150000), paid('2026-10-01T10:00:00Z', 200000)])).toEqual([]);
  });
});
