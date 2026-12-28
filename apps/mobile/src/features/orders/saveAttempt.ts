import { isApiError } from '../../api/errors';

/**
 * ADR-013 Amendment 7 K4 — one save attempt = one idempotency key + the cart
 * lines that key carries (snapshot). Same rule as the web
 * (`apps/web/src/features/orders/saveAttempt.ts`): retries re-send the same key
 * AND the same lines (the server writes items at most once per key, whichever
 * endpoint the retry lands on); on success only the snapshot lines leave the
 * cart, lines added meanwhile stay and go with a NEW key on the next save.
 */
export interface SaveAttempt<L extends { rowId: string }> {
  readonly key: string;
  readonly lines: readonly L[];
}

/**
 * The pending attempt (retry) or a fresh one from the current cart. A pending
 * attempt none of whose lines is still in the cart is dropped (the user
 * removed them all — nothing left to protect).
 */
export function resolveSaveAttempt<L extends { rowId: string }>(
  pending: SaveAttempt<L> | null,
  cartLines: readonly L[],
  newKey: () => string,
): SaveAttempt<L> {
  if (pending !== null) {
    const inCart = new Set(cartLines.map((l) => l.rowId));
    if (pending.lines.some((l) => inCart.has(l.rowId))) return pending;
  }
  return { key: newKey(), lines: [...cartLines] };
}

/** Cart lines that were NOT part of the attempt (they wait for the next save). */
export function linesLeftAfterSave<L extends { rowId: string }>(
  cartLines: readonly L[],
  attempt: SaveAttempt<L>,
): L[] {
  const sent = new Set(attempt.lines.map((l) => l.rowId));
  return cartLines.filter((l) => !sent.has(l.rowId));
}

/**
 * ADR-013 Amd7 K5 — sent lines the user edited or removed since the attempt
 * started. The server got the original line, so the user must be told.
 */
export function linesChangedAfterSave<L extends { rowId: string }>(
  cartLines: readonly L[],
  attempt: SaveAttempt<L>,
): L[] {
  const current = new Map(cartLines.map((l) => [l.rowId, JSON.stringify(l)]));
  return attempt.lines.filter((l) => current.get(l.rowId) !== JSON.stringify(l));
}

/**
 * Network/timeout/5xx failures may have been written server-side → keep the
 * attempt (retry re-sends key + lines). A domain rejection (4xx code) wrote
 * nothing → the attempt can be dropped so the next save uses the corrected
 * cart. `ApiError` carries no status, so 5xx is recognised by code.
 */
export function isAmbiguousSaveFailure(error: unknown): boolean {
  if (!isApiError(error)) return true;
  return (
    error.code === 'NETWORK_ERROR' ||
    error.code === 'INTERNAL_ERROR' ||
    /^HTTP_5\d\d$/.test(error.code)
  );
}

/**
 * The server refused the save because a line lacks a required choice (audit
 * N-135). A plain retry would be refused again: the waiter has to open the line.
 */
export function isMissingRequiredOption(error: unknown): boolean {
  return isApiError(error) && error.code === 'MISSING_REQUIRED_ATTRIBUTE';
}

/** ADR-067 K2 — the guest approved exactly these items on the platform: trying again does not help. */
export function isPlatformOrderLocked(error: unknown): boolean {
  return isApiError(error) && error.code === 'PLATFORM_ORDER_LOCKED';
}
