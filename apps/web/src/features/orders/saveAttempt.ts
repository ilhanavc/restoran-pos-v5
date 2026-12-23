import { isAxiosError } from 'axios';

/**
 * ADR-013 Amendment 7 K4 — one save attempt = one idempotency key + the cart
 * lines that key carries (snapshot).
 *
 * The key is fixed for the whole attempt (retries after an error re-send it)
 * and the server writes items at most once per key, whichever endpoint the
 * retry lands on. If the retry carried the CURRENT cart instead of the
 * snapshot, a line added between the failure and the retry would either be
 * silently dropped (server replays the first attempt) or written and then
 * re-sent with the next key — so the payload is pinned to the key, and on
 * success only the snapshot lines leave the cart. Lines added afterwards stay
 * and go with a NEW key on the next save.
 */
export interface SaveAttempt<L extends { rowId: string }> {
  readonly key: string;
  readonly lines: readonly L[];
}

/**
 * Returns the attempt to send: the pending one (retry — same key, same lines)
 * or a fresh one built from the current cart.
 *
 * A pending attempt is dropped when none of its lines is still in the cart
 * (the user removed them all): nothing of it is left to protect, and sending
 * lines the user deleted would be wrong.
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
 * The server answered with a 4xx: the request was processed and rejected,
 * nothing was written under the key → the attempt can be dropped and the next
 * save starts fresh from the (possibly corrected) cart. Network errors,
 * timeouts and 5xx are ambiguous (the write may have landed) → keep the
 * attempt so the retry re-sends the same key and lines.
 */
export function isDefiniteRejection(err: unknown): boolean {
  return (
    isAxiosError(err) &&
    err.response !== undefined &&
    err.response.status < 500
  );
}
