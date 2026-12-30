import { describe, expect, it } from 'vitest';

import { OrderDetailResponseSchema, toActiveOrder } from './schemas';

const answer = (order: Record<string, unknown>): unknown => ({
  data: { order: { id: 'o-1', table_id: null, status: 'open', total_cents: 40000, ...order }, items: [] },
});
const read = (order: Record<string, unknown>) => toActiveOrder(OrderDetailResponseSchema.parse(answer(order)));

describe('ADR-067 Amd8 — an order of a delivery platform is only read on the phone', () => {
  it.each(['trendyol_go', 'yemeksepeti', 'a_platform_of_tomorrow'])('%s is locked', (channel) => {
    expect(read({ channel }).is_platform).toBe(true);
  });

  it('the discount of Yemeksepeti has its own name, that of the others has not', () => {
    expect(read({ channel: 'yemeksepeti' }).combined_discount).toBe(true);
    expect(read({ channel: 'trendyol_go' }).combined_discount).toBe(false);
    expect(read({}).combined_discount).toBe(false);
  });

  it('our own order is not, and neither is one of a server that does not say', () => {
    expect(read({ channel: null }).is_platform).toBe(false);
    expect(read({}).is_platform).toBe(false);
  });
});
