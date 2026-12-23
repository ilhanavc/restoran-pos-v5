import { describe, expect, it } from 'vitest';
import type { ProductWithVariants } from '@restoran-pos/shared-types';

import { hasQuickAddLine, type CartLine } from './cart';

const product = { id: 'p1', name: 'Kahve', priceCents: 5000, variants: [] } as unknown as ProductWithVariants;
const line = (over: Partial<CartLine>): CartLine => ({
  rowId: 'line-1',
  productId: 'p1',
  productName: 'Kahve',
  variantId: null,
  variantName: null,
  unitPriceCents: 5000,
  unitPriceOverrideCents: null,
  selectedAttributes: [],
  note: null,
  quantity: 1,
  ...over,
});

/** Audit N-140 — the card's "−" did nothing when only a customised line was left. */
describe('hasQuickAddLine', () => {
  it('is true for a plain line, false for a noted, priced or foreign line', () => {
    expect(hasQuickAddLine([line({})], product)).toBe(true);
    expect(hasQuickAddLine([line({ note: 'şekersiz' })], product)).toBe(false);
    expect(hasQuickAddLine([line({ unitPriceOverrideCents: 100 })], product)).toBe(false);
    expect(hasQuickAddLine([line({ productId: 'p2' })], product)).toBe(false);
    expect(hasQuickAddLine([line({ note: 'x' }), line({ rowId: 'line-2' })], product)).toBe(true);
  });
});
