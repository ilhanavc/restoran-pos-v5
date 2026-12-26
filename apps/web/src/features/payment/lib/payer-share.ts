import { discountedShare } from '@restoran-pos/shared-domain';
import type { SplitStateResponse } from '../api';

/**
 * ADR-064 K4 — what the chosen items cost this payer. Must give the same kuruş as the
 * server (`repositories/payments.ts`), which refuses any other amount: the list price on
 * a bill without a discount, otherwise the share of what is still open.
 */
export function payerShare(
  selectedGrossCents: number,
  splitState: SplitStateResponse | undefined,
): number {
  if (splitState === undefined || !(splitState.order.discount_cents > 0)) return selectedGrossCents;
  const { items_remaining_gross_cents: gross, items_remaining_net_cents: net } = splitState.totals;
  // More than is open: the screen is behind (another till took a payment). The list price
  // is refused by the server, never written.
  if (selectedGrossCents > gross) return selectedGrossCents;
  return discountedShare(selectedGrossCents, gross, net);
}
