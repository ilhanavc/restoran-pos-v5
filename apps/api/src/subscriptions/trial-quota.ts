/**
 * ADR-055 K7 — trial data quota.
 *
 * A `trial` tenant may hold at most a fixed number of "stock" rows (customers,
 * products, users, tables). The cheap abuse path of a free trial is bulk
 * inserting such rows; orders are NEVER blocked (priority #3), they only feed
 * the daily alarm in `cron/subscription-sweep.ts`.
 *
 * The status comes from the subscription cache (ADR-053 K3.5: no per-request
 * query); the row count runs inside the caller's tenant transaction, under a
 * per-tenant/kind advisory lock, so concurrent inserts cannot both pass.
 *
 * `active`, `complimentary`, `locked` (the lock gate already refuses writes)
 * and tenants without a subscription row are not limited here.
 */
import { sql, type Kysely } from 'kysely';
import type { DB } from '@restoran-pos/db';
import { domainError } from '../errors.js';
import { subscriptionCache } from './cache.js';

export type TrialQuotaKind = 'customers' | 'products' | 'users' | 'tables';

/** K7.2 — measured on the live restaurant in PR-0 (ADR-055). */
export const TRIAL_QUOTA_LIMITS: Readonly<Record<TrialQuotaKind, number>> = Object.freeze({
  customers: 5500,
  products: 1000,
  users: 30,
  tables: 200,
});

/** K7.2 — orders created in the last 15 days above this → alarm (never a block). */
export const TRIAL_ORDER_ALARM_THRESHOLD = 3500;
export const TRIAL_ORDER_ALARM_WINDOW_DAYS = 15;

let limitOverrides: Partial<Record<TrialQuotaKind, number>> | null = null;

/**
 * Test-only: shrinks the limits so integration tests need not insert 5 500
 * rows. Pass `null` to restore the K7.2 values. Never called by app code.
 */
export function setTrialQuotaLimitsForTesting(
  overrides: Partial<Record<TrialQuotaKind, number>> | null,
): void {
  limitOverrides = overrides;
}

function limitFor(kind: TrialQuotaKind): number {
  return limitOverrides?.[kind] ?? TRIAL_QUOTA_LIMITS[kind];
}

/** Live rows of `kind` for the tenant (soft-deleted rows do not count). */
async function countLiveRows(trx: Kysely<DB>, tenantId: string, kind: TrialQuotaKind): Promise<number> {
  switch (kind) {
    case 'customers': {
      const row = await trx
        .selectFrom('customers')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('tenant_id', '=', tenantId)
        .where('deleted_at', 'is', null)
        .executeTakeFirstOrThrow();
      return Number(row.n);
    }
    case 'products': {
      const row = await trx
        .selectFrom('products')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('tenant_id', '=', tenantId)
        .where('deleted_at', 'is', null)
        .executeTakeFirstOrThrow();
      return Number(row.n);
    }
    case 'tables': {
      const row = await trx
        .selectFrom('tables')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('tenant_id', '=', tenantId)
        .where('deleted_at', 'is', null)
        .executeTakeFirstOrThrow();
      return Number(row.n);
    }
    case 'users': {
      // `users` has no soft-delete column — every row is live.
      const row = await trx
        .selectFrom('users')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('tenant_id', '=', tenantId)
        .executeTakeFirstOrThrow();
      return Number(row.n);
    }
  }
}

/**
 * Throws `TRIAL_QUOTA_EXCEEDED` (403, details `{ kind, limit }`) when a
 * `trial` tenant would exceed its K7 limit by inserting `adding` rows.
 * Must run inside the tenant transaction that performs the INSERT, before it.
 */
export async function assertTrialQuota(
  trx: Kysely<DB>,
  tenantId: string,
  kind: TrialQuotaKind,
  adding = 1,
): Promise<void> {
  if (adding <= 0) return;
  // ADR-053 K3.5: subscription status comes from the in-process cache, never a
  // per-request query of tenant_subscriptions (subscription-gate.test.ts pins
  // this). Lag ≤ one refresh interval — acceptable for an abuse brake.
  if (!subscriptionCache.isTrial(tenantId)) return;

  // Serialise concurrent inserts of the same kind for this tenant until the
  // transaction ends, so two parallel imports cannot both pass the count.
  await sql`SELECT pg_advisory_xact_lock(hashtext(${`trial-quota:${tenantId}:${kind}`}))`.execute(trx);

  const limit = limitFor(kind);
  const current = await countLiveRows(trx, tenantId, kind);
  if (current + adding > limit) {
    throw domainError('TRIAL_QUOTA_EXCEEDED', 403, { kind, limit });
  }
}
