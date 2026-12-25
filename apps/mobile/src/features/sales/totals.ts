/** `null` = still loading. All amounts in kuruş. */
interface SalesTotals {
  /** Taken in, before refunds; includes part payments of open bills. */
  collectedCents: number | null;
  /** Given back on this day (ADR-063 K8); shown only when above zero. */
  refundCents: number;
  /** Still open on the tables right now; 0 on a past day. */
  openCents: number | null;
  /** collected − refunds + open; may be negative. */
  totalCents: number | null;
}

/**
 * ADR-026 Amd5 K5/K6 + audit N-133 + ADR-063 K8 — the figures of the sales screen.
 *
 * Part payments of open bills count as collected: they are in no closed bill yet and
 * already subtracted from "open", so they used to be missing from both lines.
 */
export function salesTotals(
  isToday: boolean,
  revenue: { totalRevenueCents: number; refundCents: number } | undefined,
  open: { openTotalCents: number; openPaidCents: number } | undefined,
): SalesTotals {
  const collectedCents =
    revenue === undefined
      ? null
      : revenue.totalRevenueCents + (isToday ? (open?.openPaidCents ?? 0) : 0);
  const refundCents = revenue?.refundCents ?? 0;
  const openCents = isToday ? (open?.openTotalCents ?? null) : 0;
  return {
    collectedCents,
    refundCents,
    openCents,
    totalCents:
      collectedCents === null || openCents === null
        ? null
        : collectedCents - refundCents + openCents,
  };
}
