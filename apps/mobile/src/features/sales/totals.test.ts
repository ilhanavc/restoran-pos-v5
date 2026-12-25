import { describe, expect, it } from 'vitest';

import { TodayRevenueResponseSchema } from '../../api/schemas';
import { salesTotals } from './totals';

const open = { openTotalCents: 5000, openPaidCents: 1000 };

describe('salesTotals', () => {
  it('today: closed + part payments − refunds + open', () => {
    expect(salesTotals(true, { totalRevenueCents: 20000, refundCents: 3000 }, open)).toEqual({
      collectedCents: 21000,
      refundCents: 3000,
      openCents: 5000,
      totalCents: 23000,
    });
  });

  it('without refunds nothing changes', () => {
    expect(salesTotals(true, { totalRevenueCents: 20000, refundCents: 0 }, open).totalCents).toBe(26000);
  });

  it('a past day has no open bills, and may be negative', () => {
    expect(salesTotals(false, { totalRevenueCents: 0, refundCents: 3000 }, open)).toEqual({
      collectedCents: 0,
      refundCents: 3000,
      openCents: 0,
      totalCents: -3000,
    });
  });

  it('no total while a needed figure is missing', () => {
    expect(salesTotals(true, undefined, open).totalCents).toBeNull();
    expect(salesTotals(true, { totalRevenueCents: 1, refundCents: 0 }, undefined).totalCents).toBeNull();
    expect(salesTotals(false, { totalRevenueCents: 1, refundCents: 0 }, undefined).totalCents).toBe(1);
  });
});

describe('today revenue answer', () => {
  it('reads the refunds, and an older server without the field as zero', () => {
    const data = { totalRevenueCents: 100, paidOrderCount: 1 };
    expect(TodayRevenueResponseSchema.parse({ data: { ...data, refundCents: 40 } }).data.refundCents).toBe(40);
    expect(TodayRevenueResponseSchema.parse({ data }).data.refundCents).toBe(0);
  });
});
