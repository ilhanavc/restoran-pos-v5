/**
 * Audit N-131 — the caller's phone must never enter the page URL: browsers send
 * the full same-origin URL as `Referer`, which the reverse proxy writes to its
 * access log. The number travels in history state instead (browser-only).
 */
import { describe, expect, it } from 'vitest';
import { callToTakeawayRoute, readCallPhone } from './orderRoute';

const PHONE = '05551112233';

describe('callToTakeawayRoute', () => {
  it('unknown caller: phone is in state, not in the URL', () => {
    const route = callToTakeawayRoute(null, PHONE);
    expect(route.to).toBe('/orders/new?type=takeaway');
    expect(readCallPhone(route.state)).toBe(PHONE);
  });

  it('known caller: URL carries only the customer id, phone stays in state', () => {
    const route = callToTakeawayRoute('cust-1', PHONE);
    expect(route.to).toBe('/orders/new?type=takeaway&customerId=cust-1');
    expect(readCallPhone(route.state)).toBe(PHONE);
  });

  it('hidden number: no phone anywhere', () => {
    expect(readCallPhone(callToTakeawayRoute(null, null).state)).toBeNull();
    expect(readCallPhone(callToTakeawayRoute(null, '').state)).toBeNull();
  });
});

describe('readCallPhone', () => {
  it.each([[null], [undefined], ['05551112233'], [{}], [{ callPhone: 5 }], [{ callPhone: '' }]])(
    'returns null for foreign history state %j',
    (state) => {
      expect(readCallPhone(state)).toBeNull();
    },
  );
});
