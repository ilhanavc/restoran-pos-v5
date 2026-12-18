import { describe, expect, it } from 'vitest';
import tr from './locales/tr.json';

/**
 * ADR-017 Amendment 4 K3 — the new API error code has an `error.<CODE>`
 * translation in the mobile dictionary too (the server rule protects every
 * client; a mobile payment attempt on a takeaway must read in Turkish).
 */
describe('mobile tr.json error keys', () => {
  it('error.TAKEAWAY_PAYMENT_AT_DELIVERY_ONLY exists', () => {
    const dict = tr as { error?: Record<string, string> };
    expect(dict.error?.['TAKEAWAY_PAYMENT_AT_DELIVERY_ONLY']).toBe(
      'Paket siparişin ödemesi teslimde alınır. Siparişi teslim edildi olarak işaretleyin.',
    );
  });
});
