import type { SubscriptionStatus } from '@restoran-pos/shared-types';

/**
 * Comparison key for a tenant uuid (security review 2026-11-30). Postgres's
 * `::uuid` accepts upper case, `{…}` braces and missing hyphens, so a
 * `TENANT_ID` written that way passes the startup guard yet would not equal
 * the DB's canonical text — and the live-tenant belts (K3.6 gate, K4.7 sweep)
 * would silently miss it. Both belts compare through this key.
 */
export function tenantIdKey(tenantId: string): string {
  return tenantId.replace(/[{}-]/g, '').toLowerCase();
}

/** One `tenant_subscriptions` row as far as the gate needs it. */
export interface SubscriptionStatusRow {
  readonly tenantId: string;
  readonly status: SubscriptionStatus;
}

/**
 * ADR-053 K3.4 — in-process cache of every tenant's subscription status.
 *
 * The request path (`authenticate()`, the caller bridge) reads ONLY this map:
 * no request ever queries the DB for the subscription. The map is replaced as
 * a whole by the 30 s refresher (`cache-refresher.ts`); a tenant missing from
 * the map means "no row" and is allowed (K3.5, fail-open) — there is no lazy
 * single-row read.
 *
 * Single API process (ADR-010 §5) → no distributed invalidation; the module
 * singleton below is the one cache of the process.
 */
export class SubscriptionCache {
  /** `null` until the first successful load (cold start) → everything allowed. */
  #statuses: Map<string, SubscriptionStatus> | null = null;
  /** ADR-053 K3.6 — the live restaurant (`TENANT_ID`); never refused. */
  #liveTenantId: string | null = null;
  /** Bumped by every `markLocked`; lets a refresh keep locks it could not see. */
  #lockSeq = 0;
  readonly #lockedAtSeq = new Map<string, number>();

  setLiveTenantId(tenantId: string | null): void {
    this.#liveTenantId = tenantId;
  }

  get loaded(): boolean {
    return this.#statuses !== null;
  }

  /** Cached status, `undefined` when there is no row (or nothing loaded yet). */
  statusOf(tenantId: string): SubscriptionStatus | undefined {
    return this.#statuses?.get(tenantId);
  }

  /**
   * ADR-053 K3.2 — does the lock refuse this tenant's writes right now?
   * `false` for the live tenant whatever its row says (K3.6 belt), for a tenant
   * without a row and before the first load (K3.5 fail-open).
   */
  isLocked(tenantId: string): boolean {
    if (this.#liveTenantId !== null && tenantIdKey(tenantId) === tenantIdKey(this.#liveTenantId)) {
      return false;
    }
    return this.#statuses?.get(tenantId) === 'locked';
  }

  /**
   * ADR-053 K9.1 — is this tenant on a trial (and so under the write quota)?
   * `false` for the live tenant whatever its row says, for a tenant without a
   * row and before the first load — `active`/`complimentary` are never limited.
   */
  isTrial(tenantId: string): boolean {
    if (this.#liveTenantId !== null && tenantIdKey(tenantId) === tenantIdKey(this.#liveTenantId)) {
      return false;
    }
    return this.#statuses?.get(tenantId) === 'trial';
  }

  /**
   * Marker for `replaceAll`: capture BEFORE the refresh query starts, so a lock
   * the sweep applies while that query is in flight is not overwritten by the
   * (older) snapshot it returns.
   */
  snapshotSeq(): number {
    return this.#lockSeq;
  }

  /** Replace the whole map with a fresh `SELECT` result (rows absent = no row). */
  replaceAll(rows: Iterable<SubscriptionStatusRow>, seqAtQueryStart: number): void {
    const next = new Map<string, SubscriptionStatus>();
    for (const row of rows) next.set(row.tenantId, row.status);
    for (const [tenantId, seq] of this.#lockedAtSeq) {
      if (seq > seqAtQueryStart) next.set(tenantId, 'locked');
    }
    this.#lockedAtSeq.clear();
    this.#statuses = next;
  }

  /**
   * ADR-053 K3.4 / K4.6 (security nit N2) — the sweep (PR-3) calls this right
   * after `lock_subscription()` returned `locked = true`, so the lock bites in
   * this process immediately instead of at the next 30 s refresh.
   */
  markLocked(tenantId: string): void {
    this.#lockSeq += 1;
    this.#lockedAtSeq.set(tenantId, this.#lockSeq);
    const statuses = this.#statuses ?? new Map<string, SubscriptionStatus>();
    statuses.set(tenantId, 'locked');
    this.#statuses = statuses;
  }

  /** Test-only: back to the cold-start state. */
  reset(): void {
    this.#statuses = null;
    this.#liveTenantId = null;
    this.#lockSeq = 0;
    this.#lockedAtSeq.clear();
  }
}

/** The process-wide cache read by `authenticate()` and the caller bridge. */
export const subscriptionCache = new SubscriptionCache();
