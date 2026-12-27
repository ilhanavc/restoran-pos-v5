import { describe, expect, it } from 'vitest';
import { resolveTenantRetention } from './config.js';

const resolve = (value?: string): ReturnType<typeof resolveTenantRetention> =>
  resolveTenantRetention(value === undefined ? {} : { TENANT_DATA_RETENTION_DAYS: value }, true);

describe('TENANT_DATA_RETENTION_DAYS (ADR-066 K1.2)', () => {
  it.each([undefined, '', '  '])('is silently off for %j', (value) => {
    expect(resolve(value)).toEqual({ days: null, problem: null });
  });

  it.each([['30', 30], [' 90 ', 90], ['3650', 3650]])('reads %j', (value, days) => {
    expect(resolve(value)).toEqual({ days, problem: null });
  });

  it('is off with an alarm while the business cannot download its data', () => {
    expect(resolveTenantRetention({ TENANT_DATA_RETENTION_DAYS: '90' }, false)).toEqual({
      days: null,
      problem: expect.stringContaining('TENANT_EXPORT_DIR'),
    });
    expect(resolveTenantRetention({}, false)).toEqual({ days: null, problem: null });
  });

  it.each(['0', '-5', '29', '3651', '90.5', '90,5', 'abc', '90 gün', '9e1', '0x5a', 'Infinity', '٩٠'])(
    'is off with an alarm for %j',
    (value) => {
      expect(resolve(value)).toEqual({ days: null, problem: expect.stringContaining('30 ile 3650') });
    },
  );
});
