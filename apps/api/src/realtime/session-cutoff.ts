/**
 * ADR-010 Amendment (2026-12-23) K1 — cutting a live connection is not enough:
 * the access token in the client's memory is still valid for up to 30 minutes
 * and would open the same connection again. The moment of the cut is kept here
 * and the handshake refuses tokens issued before it.
 *
 * In memory on purpose (single API process, same as the connection counters):
 * a restart forgets the cuts, and the token's own expiry is then the limit.
 */
const ACCESS_TTL_SECONDS = 30 * 60;
const cutoffs = new Map<string, number>();

export function markSessionsCut(userId: string, nowMs: number = Date.now()): void {
  const now = Math.floor(nowMs / 1000);
  for (const [id, at] of cutoffs) {
    if (now - at > ACCESS_TTL_SECONDS) cutoffs.delete(id);
  }
  cutoffs.set(userId, now);
}

/**
 * `iat` has whole seconds, so only a strictly older token is refused: a token
 * renewed within the same second as the cut must stay usable.
 */
export function isIssuedBeforeCut(userId: string, issuedAt: number): boolean {
  const cutAt = cutoffs.get(userId);
  return cutAt !== undefined && issuedAt < cutAt;
}
