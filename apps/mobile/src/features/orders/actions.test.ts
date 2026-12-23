import { describe, expect, it } from 'vitest';
import { needsSavedOrder, visibleTableActions } from './actions';

/** Audit N-36 — these actions work on the SAVED order, so unsaved items would be lost. */
describe('needsSavedOrder', () => {
  it('blocks everything except cancel (cancelling must not require sending items to the kitchen)', () => {
    expect(visibleTableActions('order-1').filter((a) => !needsSavedOrder(a))).toEqual([
      'cancelOrder',
    ]);
  });
});
