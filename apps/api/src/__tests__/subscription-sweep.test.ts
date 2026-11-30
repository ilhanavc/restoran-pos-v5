/**
 * ADR-053 PR-3 — hourly subscription sweep (`cron/subscription-sweep.ts`) under
 * the REAL roles ([[feedback_rls_test_harness_app_tenant_role]]):
 *   fixture = superuser pool · sweep = `cron_purger` (prod-faithful).
 *
 * The lock rules themselves (quiet hours, open bills, + 24 h cap, terminal
 * set, idempotent UPDATE, audit row) are pinned by `subscription-schema.test.ts`
 * against `lock_subscription()`; this file pins what the SWEEP adds: the
 * candidate list, the TENANT_ID belt (the function is never called for it),
 * the immediate cache update, the counters, a second run being a no-op and
 * the K4.8 "no subscription row" alarm.
 *
 * Quiet hours use the DB's `now()`, which a test cannot move — each tenant
 * gets an `Etc/GMT±N` zone whose CURRENT local hour is 5 (quiet) or 12.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Kysely } from 'kysely';
import type { Pool } from 'pg';
import { createPool, createKysely, type DB } from '@restoran-pos/db';
import { createCronPurgerPool } from './helpers/cronPurgerPool';
import { SubscriptionCache } from '../subscriptions/cache';
import {
  istanbulHour,
  runSubscriptionSweep,
  type SubscriptionSweepResult,
} from '../cron/subscription-sweep';

const DB_URL = process.env['DATABASE_URL'];

const T_LOCK = randomUUID(); // due trial, quiet, no open bill → locked
const T_DEFER = randomUUID(); // due trial, quiet, one open bill → deferred
const T_FORCED = randomUUID(); // active, paid_until 25 h ago, open bill → forced lock
const T_OUTSIDE = randomUUID(); // due trial, local hour 12 → untouched
const T_LIVE = randomUUID(); // would lock, but it is TENANT_ID → never called
const T_NOT_DUE = randomUUID(); // trial ends in 5 days → not a candidate
const T_COMP = randomUUID(); // complimentary → not a candidate
const T_NO_ROW = randomUUID(); // tenant without a subscription row (K4.8)
const ALL = [T_LOCK, T_DEFER, T_FORCED, T_OUTSIDE, T_LIVE, T_NOT_DUE, T_COMP, T_NO_ROW];

interface Ctx {
  pool: Pool;
  db: Kysely<DB>;
  cronPool: Pool;
  cronDb: Kysely<DB>;
}
const ctx: Partial<Ctx> = {};

function must<K extends keyof Ctx>(key: K): Ctx[K] {
  const value = ctx[key];
  if (value === undefined) throw new Error(`${key} not initialised`);
  return value;
}

async function zoneWithLocalHour(hour: number): Promise<string> {
  const res = await must('pool').query<{ name: string }>(
    `SELECT name FROM pg_timezone_names
      WHERE name ~ '^Etc/GMT[+-][0-9]+$'
        AND EXTRACT(HOUR FROM now() AT TIME ZONE name) = $1
      ORDER BY name LIMIT 1`,
    [hour],
  );
  const name = res.rows[0]?.name;
  if (name === undefined) throw new Error(`no Etc/GMT zone with local hour ${hour}`);
  return name;
}

let orderNo = 5000;
async function insertOrder(tenantId: string, status: string): Promise<void> {
  orderNo += 1;
  await must('pool').query(
    `INSERT INTO orders (id, tenant_id, order_no, store_date, status)
     VALUES ($1, $2, $3, CURRENT_DATE, $4::order_status)`,
    [randomUUID(), tenantId, orderNo, status],
  );
}

async function statusOf(tenantId: string): Promise<{ status: string; locked_at: Date | null } | undefined> {
  const res = await must('pool').query<{ status: string; locked_at: Date | null }>(
    'SELECT status, locked_at FROM tenant_subscriptions WHERE tenant_id = $1',
    [tenantId],
  );
  return res.rows[0];
}

function newDeps(cache: SubscriptionCache) {
  return {
    db: must('cronDb'),
    // Postgres accepts this spelling of a uuid; the belt must still match it.
    liveTenantId: `{${T_LIVE.toUpperCase().replace(/-/g, '')}}`,
    cache,
    logger: { info: vi.fn(), error: vi.fn() },
    captureError: vi.fn(),
  };
}

describe.skipIf(DB_URL === undefined || DB_URL.length === 0)(
  'ADR-053 PR-3 — subscription sweep (cron_purger)',
  () => {
    const cache = new SubscriptionCache();
    let deps: ReturnType<typeof newDeps>;
    let first: SubscriptionSweepResult;

    beforeAll(async () => {
      ctx.pool = createPool({ connectionString: DB_URL ?? '', max: 3 });
      ctx.db = createKysely(ctx.pool);
      ctx.cronPool = createCronPurgerPool(DB_URL ?? '');
      ctx.cronDb = createKysely(ctx.cronPool);

      const quiet = await zoneWithLocalHour(5);
      const outside = await zoneWithLocalHour(12);
      for (const id of ALL) {
        await ctx.db
          .insertInto('tenants')
          .values({ id, name: `sweep-${id.slice(0, 8)}`, slug: `sweep-${id.slice(0, 8)}` })
          .execute();
        await ctx.pool.query('INSERT INTO tenant_settings (tenant_id, timezone) VALUES ($1, $2)', [
          id,
          id === T_OUTSIDE ? outside : quiet,
        ]);
      }
      const q = (text: string, values: unknown[]) => must('pool').query(text, values);
      for (const id of [T_LOCK, T_DEFER, T_OUTSIDE, T_LIVE]) {
        await q(
          `INSERT INTO tenant_subscriptions (tenant_id, status, trial_ends_at) VALUES ($1, 'trial', now() - interval '1 hour')`,
          [id],
        );
      }
      await q(
        `INSERT INTO tenant_subscriptions (tenant_id, status, paid_until) VALUES ($1, 'active', now() - interval '25 hours')`,
        [T_FORCED],
      );
      await q(
        `INSERT INTO tenant_subscriptions (tenant_id, status, trial_ends_at) VALUES ($1, 'trial', now() + interval '5 days')`,
        [T_NOT_DUE],
      );
      await q(`INSERT INTO tenant_subscriptions (tenant_id, status) VALUES ($1, 'complimentary')`, [T_COMP]);
      // T_NO_ROW: deliberately no subscription row.

      await insertOrder(T_LOCK, 'paid'); // terminal → does not hold the lock back
      await insertOrder(T_DEFER, 'billed');
      await insertOrder(T_FORCED, 'sent_to_kitchen');

      deps = newDeps(cache);
      first = await runSubscriptionSweep(deps, { checkOrphans: true });
    });

    afterAll(async () => {
      if (ctx.pool !== undefined) {
        await ctx.pool.query('DELETE FROM orders WHERE tenant_id = ANY($1::uuid[])', [ALL]);
        await ctx.pool.query('DELETE FROM audit_logs WHERE tenant_id = ANY($1::uuid[])', [ALL]);
        await ctx.pool.query('DELETE FROM tenant_settings WHERE tenant_id = ANY($1::uuid[])', [ALL]);
        // tenant_subscriptions goes with ON DELETE CASCADE.
        await ctx.pool.query('DELETE FROM tenants WHERE id = ANY($1::uuid[])', [ALL]);
      }
      await ctx.cronDb?.destroy();
      await ctx.db?.destroy();
    });

    it('runs as cron_purger (prod role, not the superuser fixture pool)', async () => {
      const who = await must('cronPool').query<{ u: string }>('SELECT current_user AS u');
      expect(who.rows[0]?.u).toBe('cron_purger');
    });

    it('due tenant in quiet hours with no open bill → locked, and the gate cache bites at once', async () => {
      expect((await statusOf(T_LOCK))?.status).toBe('locked');
      expect(cache.isLocked(T_LOCK)).toBe(true);
      expect(deps.logger.info).toHaveBeenCalledWith(
        expect.objectContaining({ tenantId: T_LOCK, forced: false }),
        'subscription.locked',
      );
    });

    it('open bill → deferred (row stays trial, cache open, lock_deferred logged)', async () => {
      expect((await statusOf(T_DEFER))?.status).toBe('trial');
      expect(cache.isLocked(T_DEFER)).toBe(false);
      expect(deps.logger.info).toHaveBeenCalledWith(
        { tenantId: T_DEFER, openOrderCount: 1 },
        'subscription.lock_deferred',
      );
    });

    it('due + 24 h passed with an open bill → forced lock', async () => {
      expect((await statusOf(T_FORCED))?.status).toBe('locked');
      expect(cache.isLocked(T_FORCED)).toBe(true);
      expect(first.forced).toBeGreaterThanOrEqual(1);
    });

    it('outside the tenant quiet hours → untouched', async () => {
      expect((await statusOf(T_OUTSIDE))?.status).toBe('trial');
      expect(cache.isLocked(T_OUTSIDE)).toBe(false);
    });

    it('TENANT_ID is never passed to lock_subscription (K4.7) — row unchanged + error + Sentry', async () => {
      // Same fixture as T_LOCK, so lock_subscription WOULD lock it.
      expect((await statusOf(T_LIVE))?.status).toBe('trial');
      expect(cache.isLocked(T_LIVE)).toBe(false);
      expect(deps.logger.error).toHaveBeenCalledWith(
        { tenantId: T_LIVE },
        expect.stringContaining('Canlı işletme (TENANT_ID)'),
      );
      expect(deps.captureError).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining('TENANT_ID') }),
      );
    });

    it('not-due and complimentary rows are not candidates', async () => {
      expect((await statusOf(T_NOT_DUE))?.status).toBe('trial');
      expect((await statusOf(T_COMP))?.status).toBe('complimentary');
      const touched = deps.logger.info.mock.calls.some(
        ([fields]) => {
          const id = (fields as { tenantId?: string }).tenantId;
          return id === T_NOT_DUE || id === T_COMP;
        },
      );
      expect(touched).toBe(false);
    });

    it('counters: one summary line, every candidate accounted for, no failures', () => {
      expect(first.failed).toBe(0);
      expect(first.locked).toBeGreaterThanOrEqual(2);
      expect(first.deferred).toBeGreaterThanOrEqual(1);
      expect(first.skipped).toBeGreaterThanOrEqual(2); // T_OUTSIDE + T_LIVE
      expect(first.locked + first.deferred + first.skipped + first.failed).toBe(first.candidates);
      const summaries = deps.logger.info.mock.calls.filter(([, msg]) => msg === '[subscription-sweep] Koşum tamam');
      expect(summaries).toHaveLength(1);
    });

    it('K4.8: a tenant without a subscription row → missingRows ≥ 1 + error + Sentry', () => {
      expect(first.missingRows).not.toBeNull();
      expect(first.missingRows ?? 0).toBeGreaterThanOrEqual(1);
      expect(deps.logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ missing: first.missingRows }),
        expect.stringContaining('Abonelik satırı olmayan'),
      );
    });

    it('second run is a no-op for already locked tenants (locked_at unchanged); no orphan check unless asked', async () => {
      const before = await statusOf(T_LOCK);
      const again = newDeps(new SubscriptionCache());
      const second = await runSubscriptionSweep(again, { checkOrphans: false });
      const after = await statusOf(T_LOCK);
      expect(after?.status).toBe('locked');
      expect(after?.locked_at?.getTime()).toBe(before?.locked_at?.getTime());
      expect(second.missingRows).toBeNull();
      const lockedAgain = again.logger.info.mock.calls.some(
        ([fields, msg]) =>
          msg === 'subscription.locked' &&
          [T_LOCK, T_FORCED].some((id) => id === (fields as { tenantId?: string }).tenantId),
      );
      expect(lockedAgain).toBe(false);
      expect(again.logger.error).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.stringContaining('Abonelik satırı olmayan'),
      );
    });
  },
);

describe('istanbulHour — picks the daily K4.8 run', () => {
  it('01:10 UTC is 04:10 in Istanbul (UTC+3, no DST)', () => {
    expect(istanbulHour(new Date('2026-11-30T01:10:00Z'))).toBe(4);
    expect(istanbulHour(new Date('2026-07-01T01:10:00Z'))).toBe(4);
    expect(istanbulHour(new Date('2026-11-30T21:10:00Z'))).toBe(0);
  });
});
