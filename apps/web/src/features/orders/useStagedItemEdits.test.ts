import { describe, expect, it } from 'vitest';
import type { ApiOrderItem } from './api';
import { mergeStagedItem, previewPersistedTotalCents } from './useStagedItemEdits';

function item(
  id: string,
  unitPriceCents: number,
  overrides: Partial<ApiOrderItem> = {},
): ApiOrderItem {
  return {
    id,
    quantity: 1,
    unit_price_cents: unitPriceCents,
    total_cents: unitPriceCents,
    is_comped: false,
    status: 'pending',
    note: null,
    variant_id_snapshot: null,
    variant_name_snapshot: null,
    ...overrides,
  } as ApiOrderItem;
}

/**
 * Live bug (2026-12-10 18:26 TR): server total ₺540 (20 + 450 + 70); marking
 * the ₺450 line "silinecek" showed ₺890 instead of ₺90. The preview summed
 * `total_cents` of every persisted row — but the server keeps the original
 * `total_cents` on cancelled/comped rows and only excludes them from
 * `orders.total_cents`. A row voided earlier (hidden from the list) leaked
 * its amount into the preview.
 */
describe('previewPersistedTotalCents', () => {
  it('excludes rows already cancelled on the server and the newly staged void', () => {
    const persisted = [
      item('su', 2000),
      item('kavurmali', 45000),
      item('mercimek', 7000),
      item('earlier-void', 80000, { status: 'cancelled' }),
    ];
    const merged = persisted.map((it) =>
      mergeStagedItem(it, it.id === 'kavurmali' ? { status: 'cancelled' } : undefined, []),
    );

    expect(previewPersistedTotalCents(merged)).toBe(9000);
  });

  it('excludes comped rows like the server total does', () => {
    const merged = [item('a', 5000), item('b', 3000, { is_comped: true })];

    expect(previewPersistedTotalCents(merged)).toBe(5000);
  });
});
