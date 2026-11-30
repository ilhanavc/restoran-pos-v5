import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Kysely } from 'kysely';
import type { DB } from '@restoran-pos/db';
import { SubscriptionCache } from './cache.js';
import {
  SUBSCRIPTION_CACHE_ERROR_LOG_INTERVAL_MS,
  SUBSCRIPTION_CACHE_REFRESH_MS,
  SUBSCRIPTION_CACHE_STALL_MS,
  startSubscriptionCacheRefresher,
} from './cache-refresher.js';

const A = '11111111-1111-4111-8111-111111111111';

interface Row {
  tenant_id: string;
  status: string;
}

/**
 * Minimal stand-in for the one query the refresher makes
 * (`selectFrom().select().execute()`); each call hands back a promise the test
 * settles by hand, so a hung DB is just a promise nobody resolves.
 */
function fakeDb(): { db: Kysely<DB>; calls: Array<(rows: Row[]) => void> } {
  const calls: Array<(rows: Row[]) => void> = [];
  const db = {
    selectFrom: () => ({
      select: () => ({
        execute: () =>
          new Promise<Row[]>((resolve) => {
            calls.push(resolve);
          }),
      }),
    }),
  } as unknown as Kysely<DB>;
  return { db, calls };
}

describe('subscription cache refresher — stalled query (security review 2026-11-30)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('a hung refresh is reported (log + Sentry, once a minute) and never stacked', async () => {
    const { db, calls } = fakeDb();
    const logger = { info: vi.fn(), error: vi.fn() };
    const captureError = vi.fn();
    const refresher = startSubscriptionCacheRefresher({
      db,
      liveTenantId: null,
      logger,
      captureError,
      cache: new SubscriptionCache(),
    });
    try {
      expect(calls).toHaveLength(1); // first load started, never answers

      await vi.advanceTimersByTimeAsync(SUBSCRIPTION_CACHE_REFRESH_MS);
      expect(calls).toHaveLength(1); // no second query on the shared pool
      expect(logger.error).toHaveBeenCalledTimes(1);
      const [fields, message] = logger.error.mock.calls[0] ?? [];
      expect(String((fields as { err: unknown }).err)).toContain('takıldı');
      expect(String(message)).toContain('yüklenemedi');
      expect(captureError).toHaveBeenCalledTimes(1);

      // Next tick is inside the one-minute window → silent.
      await vi.advanceTimersByTimeAsync(SUBSCRIPTION_CACHE_REFRESH_MS);
      expect(logger.error).toHaveBeenCalledTimes(1);

      // Window passed and still stuck → reported again.
      await vi.advanceTimersByTimeAsync(SUBSCRIPTION_CACHE_ERROR_LOG_INTERVAL_MS);
      expect(logger.error).toHaveBeenCalledTimes(2);
      expect(calls).toHaveLength(1);
    } finally {
      refresher.stop();
    }
  });

  it('a slow refresh under the stall limit is not reported; once it settles the next tick refreshes', async () => {
    const { db, calls } = fakeDb();
    const logger = { info: vi.fn(), error: vi.fn() };
    const cache = new SubscriptionCache();
    const intervalMs = SUBSCRIPTION_CACHE_STALL_MS / 2;
    const refresher = startSubscriptionCacheRefresher({
      db,
      liveTenantId: null,
      logger,
      captureError: vi.fn(),
      cache,
      intervalMs,
    });
    try {
      await vi.advanceTimersByTimeAsync(intervalMs); // still in flight, under the limit
      expect(logger.error).not.toHaveBeenCalled();
      expect(calls).toHaveLength(1);

      calls[0]?.([{ tenant_id: A, status: 'locked' }]);
      await refresher.firstLoad;
      expect(cache.isLocked(A)).toBe(true);

      await vi.advanceTimersByTimeAsync(intervalMs);
      expect(calls).toHaveLength(2); // recovered: a fresh query on the next tick
    } finally {
      refresher.stop();
    }
  });
});
