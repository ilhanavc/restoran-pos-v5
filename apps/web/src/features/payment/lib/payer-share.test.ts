import { describe, expect, it } from 'vitest';
import type { SplitStateResponse } from '../api';
import { payerShare } from './payer-share';

const state = (discount: number, gross: number, net: number): SplitStateResponse =>
  ({
    order: { discount_cents: discount },
    totals: { items_remaining_gross_cents: gross, items_remaining_net_cents: net },
  }) as SplitStateResponse;

describe('payerShare (ADR-064 K4)', () => {
  it('without a discount: the list price, whatever is left', () => {
    expect(payerShare(3333, state(0, 5000, 4000))).toBe(3333);
    expect(payerShare(3333, undefined)).toBe(3333);
  });

  it('3 × 33,33 and 10 percent: each pays from what is open, together exactly the bill', () => {
    let gross = 9999;
    let net = 8999;
    const paid: number[] = [];
    for (let i = 0; i < 3; i++) {
      const share = payerShare(3333, state(1000, gross, net));
      paid.push(share);
      gross -= 3333;
      net -= share;
    }
    expect(paid.reduce((s, p) => s + p, 0)).toBe(8999);
    expect(net).toBe(0);
  });

  it('nothing chosen → nothing; more than is open → list price, which the server refuses', () => {
    expect(payerShare(0, state(1000, 9999, 8999))).toBe(0);
    expect(payerShare(5000, state(1000, 3333, 3000))).toBe(5000);
  });

  it('a free bill costs nobody anything', () => {
    expect(payerShare(3333, state(9999, 9999, 0))).toBe(0);
  });
});
