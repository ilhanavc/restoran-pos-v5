/**
 * ADR-053 K4 — hourly subscription sweep: locks tenants whose trial or paid
 * period has run out.
 *
 * Every rule that decides a lock (due date, the tenant's own quiet hours
 * 04:00–06:59, no non-terminal bill unless due + 24 h has passed, never a
 * `complimentary`/`locked` row) lives INSIDE `lock_subscription()` (mig 075),
 * one transaction with its audit row. This module only:
 *   1. lists candidates (vadesi geçmiş trial/active) — `cron_purger` SELECT,
 *   2. skips the live restaurant (`TENANT_ID`, K4.7: the DB cannot know env),
 *   3. calls the function per candidate and, on `locked = true`, updates the
 *      gate cache of THIS process at once (K4.6) instead of waiting ≤ 30 s,
 *   4. once a day (04:10 Istanbul) alarms on tenants without a subscription
 *      row — the gate lets those through (K3.5 fail-open, K4.8),
 *   5. hands over to the e-mail producer (ADR-056 PR-4), which reads with the
 *      APP pool, not this one,
 *   6. on the same daily run alarms on `trial` tenants with more than 3 500
 *      orders in 15 days (ADR-055 K7.2 — never a block). Orders are counted
 *      with the APP pool under `withTenant`; `cron_purger` has no `orders`
 *      grant and gets none.
 *
 *   7. hands over to the deletion warnings of long locked tenants (ADR-066 K2),
 *      only while a retention period is set.
 *
 * Runs on the `cron_purger` pool, whose only write path to
 * `tenant_subscriptions` is `lock_subscription()` (EXECUTE).
 */
import cron, { type ScheduledTask } from 'node-cron';
import { sql, type Kysely } from 'kysely';
import { withTenant, type DB } from '@restoran-pos/db';
import { logger as defaultLogger } from '../logger.js';
import { subscriptionCache, tenantIdKey, type SubscriptionCache } from '../subscriptions/cache.js';
import {
  runSubscriptionNotices,
  type SubscriptionNoticeDeps,
} from '../subscriptions/subscription-notices.js';
import {
  TRIAL_ORDER_ALARM_THRESHOLD,
  TRIAL_ORDER_ALARM_WINDOW_DAYS,
} from '../subscriptions/trial-quota.js';
import { runClosureNotices, type ClosureNoticeDeps } from '../tenant-closure/closure-notices.js';

/** K4.1 — every hour at :10 (03:30 `ttl-cleanup` never collides). */
export const SUBSCRIPTION_SWEEP_SCHEDULE = '0 10 * * * *';
export const SUBSCRIPTION_SWEEP_TIMEZONE = 'Europe/Istanbul';
/** K4.8 — the daily "no subscription row" check rides the 04:10 Istanbul run. */
export const SUBSCRIPTION_ORPHAN_CHECK_HOUR = 4;

interface SweepLogger {
  info(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

export interface SubscriptionSweepDeps {
  /** `cron_purger` pool: SELECT on `tenant_subscriptions`/`tenants`, EXECUTE on `lock_subscription`. */
  db: Kysely<DB>;
  /** `TENANT_ID` of the live restaurant — never passed to `lock_subscription` (K4.7). */
  liveTenantId: string | null;
  /** Sentry hook (ADR-040); `logger.error` alone does not reach Sentry. */
  captureError: (err: unknown) => unknown;
  logger?: SweepLogger;
  cache?: SubscriptionCache;
  /**
   * ADR-056 PR-4 — trial-ending / locked e-mails, produced after the lock loop
   * so a lock made in this run is mailed in this run. Runs on the APP pool it
   * carries (users' e-mails are never read with `cron_purger`).
   */
  notices?: SubscriptionNoticeDeps;
  /** ADR-066 K2 — deletion warnings; absent while no retention period is set. */
  closureNotices?: ClosureNoticeDeps;
  /**
   * ADR-055 K7.2 — APP pool (`app_tenant`) for the daily trial order count
   * (`withTenant`). Absent → the order alarm does not run (`trialOrderAlarms: null`).
   */
  appDb?: Kysely<DB>;
  /** Test seam; defaults to `TRIAL_ORDER_ALARM_THRESHOLD` (3 500). */
  trialOrderAlarmThreshold?: number;
}

export interface SubscriptionSweepOptions {
  /** K4.8 — count tenants without a subscription row and alarm if > 0. */
  checkOrphans: boolean;
}

/** K4.8 — one log line per run with these counters. */
export interface SubscriptionSweepResult {
  candidates: number;
  locked: number;
  deferred: number;
  forced: number;
  /** Not locked for any other reason (outside quiet hours, live tenant, a racing payment). */
  skipped: number;
  /** `lock_subscription` threw; retried next hour. */
  failed: number;
  /** Tenants without a subscription row (only when `checkOrphans`). */
  missingRows: number | null;
  /**
   * ADR-055 K7.2 — trial tenants above the 15-day order threshold (only on
   * the daily run and when `appDb` is given; otherwise `null`).
   */
  trialOrderAlarms: number | null;
}

interface LockRow {
  locked: boolean;
  forced: boolean;
  open_order_count: number | null;
}

/**
 * K4.3 — due trial/active rows. Uses the DB clock, as `lock_subscription`
 * does, so the list and the function agree on "due".
 */
export async function listSweepCandidates(db: Kysely<DB>): Promise<string[]> {
  const res = await sql<{ tenant_id: string }>`
    SELECT tenant_id
      FROM tenant_subscriptions
     WHERE (status = 'trial' AND trial_ends_at <= now())
        OR (status = 'active' AND paid_until <= now())
     ORDER BY tenant_id`.execute(db);
  return res.rows.map((row) => row.tenant_id);
}

/** K4.8 — live (not soft-deleted) tenants that have no subscription row. */
export async function countTenantsWithoutSubscription(db: Kysely<DB>): Promise<number> {
  const res = await sql<{ n: number }>`
    SELECT count(*)::int AS n
      FROM tenants t
     WHERE t.deleted_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM tenant_subscriptions s WHERE s.tenant_id = t.id)`.execute(db);
  return res.rows[0]?.n ?? 0;
}

/** K7.2 — `trial` tenants (cron_purger may SELECT `tenant_subscriptions`). */
export async function listTrialTenants(db: Kysely<DB>): Promise<string[]> {
  const res = await sql<{ tenant_id: string }>`
    SELECT tenant_id FROM tenant_subscriptions WHERE status = 'trial' ORDER BY tenant_id`.execute(db);
  return res.rows.map((row) => row.tenant_id);
}

/** K7.2 — orders the tenant created in the last 15 days (APP pool, tenant context). */
export async function countRecentOrders(appDb: Kysely<DB>, tenantId: string): Promise<number> {
  return withTenant(appDb, tenantId, async (trx) => {
    const res = await sql<{ n: number }>`
      SELECT count(*)::int AS n
        FROM orders
       WHERE tenant_id = ${tenantId}::uuid
         AND created_at >= now() - make_interval(days => ${TRIAL_ORDER_ALARM_WINDOW_DAYS})`.execute(trx);
    return res.rows[0]?.n ?? 0;
  });
}

/**
 * K7.2 — alarm (log.error + Sentry) for each trial tenant above the order
 * threshold. Logs only the tenant id and the count (no personal data).
 * Per-tenant failures are logged and skipped. Returns the alarm count.
 */
async function checkTrialOrderVolume(
  deps: SubscriptionSweepDeps,
  appDb: Kysely<DB>,
  log: SweepLogger,
  live: string | null,
): Promise<number> {
  const threshold = deps.trialOrderAlarmThreshold ?? TRIAL_ORDER_ALARM_THRESHOLD;
  let alarms = 0;
  for (const tenantId of await listTrialTenants(deps.db)) {
    if (tenantIdKey(tenantId) === live) continue;
    try {
      const orders = await countRecentOrders(appDb, tenantId);
      if (orders > threshold) {
        alarms += 1;
        // Constant Sentry message (one issue, not a new one per day's count);
        // the figures live in the log line.
        const message = `[subscription-sweep] Deneme işletmesi son ${TRIAL_ORDER_ALARM_WINDOW_DAYS} günde sipariş eşiğini aştı (ADR-055 K7.2, engellenmedi)`;
        log.error({ tenantId, orders, threshold }, message);
        deps.captureError(new Error(message));
      }
    } catch (err) {
      log.error(
        { tenantId, err: errorMessage(err) },
        '[subscription-sweep] Deneme sipariş sayımı başarısız — yarın yeniden denenecek',
      );
      deps.captureError(err);
    }
  }
  return alarms;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** One sweep. Per-tenant failures are logged and counted, never abort the run. */
export async function runSubscriptionSweep(
  deps: SubscriptionSweepDeps,
  opts: SubscriptionSweepOptions,
): Promise<SubscriptionSweepResult> {
  const log = deps.logger ?? defaultLogger;
  const cache = deps.cache ?? subscriptionCache;
  const live = deps.liveTenantId === null ? null : tenantIdKey(deps.liveTenantId);
  const result: SubscriptionSweepResult = {
    candidates: 0,
    locked: 0,
    deferred: 0,
    forced: 0,
    skipped: 0,
    failed: 0,
    missingRows: null,
    trialOrderAlarms: null,
  };

  const candidates = await listSweepCandidates(deps.db);
  result.candidates = candidates.length;

  for (const tenantId of candidates) {
    if (tenantIdKey(tenantId) === live) {
      result.skipped += 1;
      const message =
        '[subscription-sweep] Canlı işletme (TENANT_ID) kilit adayı çıktı — süpürme dokunmadı (ADR-053 K4.7)';
      log.error({ tenantId }, message);
      deps.captureError(new Error(message));
      continue;
    }
    try {
      const res = await sql<LockRow>`
        SELECT locked, forced, open_order_count FROM lock_subscription(${tenantId}::uuid)`.execute(deps.db);
      const row = res.rows[0];
      if (row?.locked === true) {
        cache.markLocked(tenantId);
        result.locked += 1;
        if (row.forced) result.forced += 1;
        log.info(
          { tenantId, forced: row.forced, openOrderCount: row.open_order_count },
          'subscription.locked',
        );
      } else if (row !== undefined && row.open_order_count !== null && row.open_order_count > 0) {
        result.deferred += 1;
        log.info({ tenantId, openOrderCount: row.open_order_count }, 'subscription.lock_deferred');
      } else {
        result.skipped += 1;
      }
    } catch (err) {
      result.failed += 1;
      log.error(
        { tenantId, err: errorMessage(err) },
        '[subscription-sweep] Kilit denemesi başarısız — sonraki saat yeniden denenecek',
      );
      deps.captureError(err);
    }
  }

  if (deps.notices !== undefined) {
    try {
      await runSubscriptionNotices(deps.notices);
    } catch (err) {
      log.error(
        { err: errorMessage(err) },
        '[subscription-sweep] Abonelik e-postaları hazırlanamadı — sonraki saat yeniden denenecek',
      );
      deps.captureError(err);
    }
  }

  if (deps.closureNotices !== undefined) {
    try {
      await runClosureNotices(deps.closureNotices);
    } catch (err) {
      log.error(
        { err: errorMessage(err) },
        '[subscription-sweep] Silme uyarıları hazırlanamadı — sonraki saat yeniden denenecek',
      );
      deps.captureError(err);
    }
  }

  if (opts.checkOrphans) {
    const missing = await countTenantsWithoutSubscription(deps.db);
    result.missingRows = missing;
    if (missing > 0) {
      const message = `[subscription-sweep] Abonelik satırı olmayan ${missing} işletme var — kapı bunları kilitleyemez (ADR-053 K4.8)`;
      log.error({ missing }, message);
      deps.captureError(new Error(message));
    }
    if (deps.appDb !== undefined) {
      // An alarm-only check must never stop the sweep from finishing.
      try {
        result.trialOrderAlarms = await checkTrialOrderVolume(deps, deps.appDb, log, live);
      } catch (err) {
        log.error({ err: errorMessage(err) }, '[subscription-sweep] Deneme sipariş alarmı koşamadı');
        deps.captureError(err);
      }
    }
  }

  log.info({ ...result }, '[subscription-sweep] Koşum tamam');
  return result;
}

/** Hour (0–23) of `at` on the Istanbul clock — picks the daily K4.8 run. */
export function istanbulHour(at: Date): number {
  const hour = new Intl.DateTimeFormat('en-GB', {
    timeZone: SUBSCRIPTION_SWEEP_TIMEZONE,
    hour: '2-digit',
    hourCycle: 'h23',
  }).format(at);
  return Number(hour);
}

/**
 * Schedules the sweep. A run still going when the next tick fires is not
 * doubled (the function is idempotent anyway; this only avoids noise).
 */
export function startSubscriptionSweep(deps: SubscriptionSweepDeps): ScheduledTask {
  const log = deps.logger ?? defaultLogger;
  let running = false;
  const task = cron.schedule(
    SUBSCRIPTION_SWEEP_SCHEDULE,
    () => {
      if (running) return;
      running = true;
      const checkOrphans = istanbulHour(new Date()) === SUBSCRIPTION_ORPHAN_CHECK_HOUR;
      void runSubscriptionSweep(deps, { checkOrphans })
        .catch((err: unknown) => {
          log.error(
            { err: errorMessage(err) },
            '[subscription-sweep] Koşum çöktü — sonraki saat yeniden denenecek',
          );
          deps.captureError(err);
        })
        .finally(() => {
          running = false;
        });
    },
    { timezone: SUBSCRIPTION_SWEEP_TIMEZONE },
  );
  log.info(
    { schedule: SUBSCRIPTION_SWEEP_SCHEDULE, timezone: SUBSCRIPTION_SWEEP_TIMEZONE },
    '[subscription-sweep] scheduled',
  );
  return task;
}
