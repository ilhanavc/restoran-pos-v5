import type { Kysely } from 'kysely';
import type { DB } from '@restoran-pos/db';
import { SubscriptionStatusSchema } from '@restoran-pos/shared-types';
import { subscriptionCache, type SubscriptionCache, type SubscriptionStatusRow } from './cache.js';

/** ADR-053 K3.4 — full reload period; also the worst-case delay of an unlock. */
export const SUBSCRIPTION_CACHE_REFRESH_MS = 30_000;

/** ADR-053 K3.5 — a failing refresh logs at most once per this window. */
export const SUBSCRIPTION_CACHE_ERROR_LOG_INTERVAL_MS = 60_000;

interface RefresherLogger {
  info(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

export interface SubscriptionCacheRefresherOptions {
  /** App pool (`app_tenant`): SELECT on `tenant_subscriptions`, table has no RLS. */
  db: Kysely<DB>;
  /** `TENANT_ID` of the live restaurant (K3.6 belt); `null` when unset. */
  liveTenantId: string | null;
  logger: RefresherLogger;
  /** Sentry hook (ADR-040); `logger.error` alone does not reach Sentry. */
  captureError: (err: unknown) => unknown;
  cache?: SubscriptionCache;
  intervalMs?: number;
  now?: () => number;
}

export interface SubscriptionCacheRefresher {
  /** Stops the interval (ADR-050 K3 graceful shutdown via `cronTasks`). */
  stop(): void;
  /** Settles after the first load attempt (success or failure). Tests await it. */
  readonly firstLoad: Promise<void>;
  /** One reload now; never rejects (errors are logged, last value kept). */
  refresh(): Promise<void>;
}

/**
 * The ONE query of the gate (K3.4): every tenant's status in a single SELECT.
 * A value outside the schema cannot pass the DB CHECK; if one ever does, the
 * row is skipped (= "no row" → allowed), never guessed as `locked`.
 */
export async function loadSubscriptionStatuses(db: Kysely<DB>): Promise<SubscriptionStatusRow[]> {
  const rows = await db
    .selectFrom('tenant_subscriptions')
    .select(['tenant_id', 'status'])
    .execute();
  const out: SubscriptionStatusRow[] = [];
  for (const row of rows) {
    const parsed = SubscriptionStatusSchema.safeParse(row.status);
    if (parsed.success) out.push({ tenantId: row.tenant_id, status: parsed.data });
  }
  return out;
}

/**
 * ADR-053 K3.4-K3.6 — loads the cache now and every 30 s.
 *
 * Failure mode is fail-OPEN (K3.5): a cold-start error leaves the cache
 * unloaded (every tenant allowed), a later error keeps the last known map; both
 * go to `logger.error` + Sentry, rate-limited to one per minute. The lock is a
 * commercial control — auth, RBAC and RLS keep working without it.
 *
 * K3.6: after the first successful load, a live tenant whose row is not
 * `complimentary` is reported once (the gate still never refuses it).
 */
export function startSubscriptionCacheRefresher(
  opts: SubscriptionCacheRefresherOptions,
): SubscriptionCacheRefresher {
  const cache = opts.cache ?? subscriptionCache;
  const now = opts.now ?? Date.now;
  cache.setLiveTenantId(opts.liveTenantId);

  let lastErrorLogAt: number | null = null;
  let liveTenantChecked = false;

  function reportError(err: unknown): void {
    const at = now();
    if (lastErrorLogAt !== null && at - lastErrorLogAt < SUBSCRIPTION_CACHE_ERROR_LOG_INTERVAL_MS) {
      return;
    }
    lastErrorLogAt = at;
    opts.logger.error(
      { err: err instanceof Error ? err.message : String(err), loaded: cache.loaded },
      cache.loaded
        ? '[subscription] Abonelik önbelleği tazelenemedi — son bilinen durum kullanılıyor (fail-open)'
        : '[subscription] Abonelik önbelleği yüklenemedi — kilit uygulanmıyor, tüm işletmelere izin (fail-open)',
    );
    opts.captureError(err);
  }

  function checkLiveTenant(): void {
    if (liveTenantChecked || opts.liveTenantId === null) return;
    liveTenantChecked = true;
    const status = cache.statusOf(opts.liveTenantId);
    if (status !== 'complimentary') {
      const message = `[subscription] Canlı işletmenin (TENANT_ID) abonelik satırı complimentary değil: ${status ?? 'satır yok'} — kapı yine de reddetmez (ADR-053 K3.6)`;
      opts.logger.error({ status: status ?? null }, message);
      opts.captureError(new Error(message));
    }
  }

  // In-flight guard (security review 2026-11-30): a slow/hung DB must not
  // stack refreshes, and an older result must not land after a newer one.
  let inFlight: Promise<void> | null = null;

  async function runRefresh(): Promise<void> {
    const seq = cache.snapshotSeq();
    try {
      const rows = await loadSubscriptionStatuses(opts.db);
      cache.replaceAll(rows, seq);
      checkLiveTenant();
    } catch (err) {
      reportError(err);
    }
  }

  function refresh(): Promise<void> {
    if (inFlight !== null) return inFlight;
    inFlight = runRefresh().finally(() => {
      inFlight = null;
    });
    return inFlight;
  }

  const firstLoad = refresh();
  const timer = setInterval(() => {
    void refresh();
  }, opts.intervalMs ?? SUBSCRIPTION_CACHE_REFRESH_MS);
  // The cache must never keep a finished process alive on its own.
  timer.unref();

  return {
    stop: () => clearInterval(timer),
    firstLoad,
    refresh,
  };
}
