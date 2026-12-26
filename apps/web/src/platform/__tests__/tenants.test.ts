import { describe, expect, it } from 'vitest';
import type { PlatformTenant } from '@restoran-pos/shared-types';
import { DEFAULT_SORT, periodOf, searchTenants, sortTenants, urgencyOf } from '../tenants';

function tenant(name: string, patch: Partial<PlatformTenant> = {}): PlatformTenant {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    name,
    slug: name.toLowerCase(),
    createdAt: '2026-12-01T09:00:00.000Z',
    status: 'trial',
    trialLastDay: '2027-01-10',
    paidLastDay: null,
    daysLeft: 10,
    lockedAt: null,
    lockReason: null,
    version: '1',
    ...patch,
  };
}
const names = (rows: readonly PlatformTenant[]): string[] => rows.map((row) => row.name);

const FREE = tenant('Free', { status: 'complimentary', trialLastDay: null, daysLeft: null });
const LOCKED = tenant('Locked', { status: 'locked', daysLeft: null, lockedAt: '2026-12-20T00:00:00.000Z', lockReason: 'trial_expired' });
const PAID = tenant('Paid', { status: 'active', paidLastDay: '2027-01-26', daysLeft: 31 });
const OVER = tenant('Over', { daysLeft: 0, trialLastDay: '2026-12-26' });
const ALL = [FREE, PAID, LOCKED, OVER];

describe('order of the business list', () => {
  it('puts locked accounts first, then the soonest end, free accounts last', () => {
    expect(names(sortTenants(ALL, DEFAULT_SORT))).toEqual(['Locked', 'Over', 'Paid', 'Free']);
  });

  it('keeps rows without a value at the end when the order is turned round', () => {
    expect(names(sortTenants(ALL, { column: 'daysLeft', descending: true }))).toEqual(['Paid', 'Over', 'Locked', 'Free']);
    expect(names(sortTenants(ALL, { column: 'lockedAt', descending: true }))[0]).toBe('Locked');
  });

  it('sorts names by the Turkish alphabet', () => {
    const rows = ['Çınar', 'Doğa', 'Can', 'İnci', 'Ilgaz'].map((name) => tenant(name));
    expect(names(sortTenants(rows, { column: 'name', descending: false }))).toEqual(['Can', 'Çınar', 'Doğa', 'Ilgaz', 'İnci']);
  });

  it('uses the end that applies: a paid account by its paid day, not its old trial day', () => {
    expect(periodOf(PAID)).toEqual({ kind: 'paid', lastDay: '2027-01-26' });
    expect(periodOf({ ...PAID, status: 'locked', lockReason: 'paid_period_expired' })).toEqual({ kind: 'paid', lastDay: '2027-01-26' });
    expect(periodOf(LOCKED)).toEqual({ kind: 'trial', lastDay: '2027-01-10' });
    expect(periodOf(FREE)).toBeNull();
  });
});

describe('what needs attention', () => {
  it.each([
    [0, 'ended'],
    [1, 'today'],
    [2, 'soon'],
    [7, 'soon'],
    [8, null],
    [null, null],
  ] as const)('daysLeft %s → %s', (daysLeft, expected) => {
    expect(urgencyOf(tenant('x', { daysLeft }))).toBe(expected);
  });
});

describe('search', () => {
  const rows = [tenant('ISPARTA Pide', { slug: 'isparta-pide' }), tenant('İnci Lokantası', { slug: 'merkez' })];
  it.each([
    ['isparta', ['ISPARTA Pide']],
    ['ıspar', ['ISPARTA Pide']],
    ['İNCİ', ['İnci Lokantası']],
    ['  MERKEZ ', ['İnci Lokantası']],
    ['', ['ISPARTA Pide', 'İnci Lokantası']],
    ['yok', []],
  ])('%s', (term, expected) => {
    expect(names(searchTenants(rows, term))).toEqual(expected);
  });
});
