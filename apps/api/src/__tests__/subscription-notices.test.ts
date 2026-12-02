/**
 * ADR-056 PR-4 — trial-ending / locked e-mails produced by the subscription
 * sweep, under the REAL roles: fixture = superuser pool · sweep = `cron_purger`
 * · notices + ledger = `app_tenant` (users' e-mails are read RLS-scoped, never
 * with the BYPASSRLS cron role). Real `EmailSender` + real ledger, fake provider.
 *
 * Local hours use the DB's `now()`, which a test cannot move — each tenant gets
 * an `Etc/GMT±N` zone whose CURRENT local hour is 5 (lock quiet hours, before
 * the 09:00 mail hour) or 9 (exactly the mail hour), as in
 * `subscription-sweep.test.ts`.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Kysely } from 'kysely';
import type { Pool } from 'pg';
import { createKysely, createPool, type DB } from '@restoran-pos/db';
import type { EmailSendStatus, EmailTemplate } from '@restoran-pos/shared-types';
import { createAppTenantPool } from './helpers/appTenantPool';
import { createCronPurgerPool } from './helpers/cronPurgerPool';
import { runSubscriptionSweep } from '../cron/subscription-sweep';
import { createKyselyEmailLedger } from '../email/email-ledger';
import { createEmailSender, type EmailSender, type SendInput } from '../email/email-sender';
import { createFakeEmailProvider } from '../email/fake-provider';
import { SubscriptionCache } from '../subscriptions/cache';
import {
  lastTrialDay,
  localHour,
  runSubscriptionNotices,
} from '../subscriptions/subscription-notices';

const DB_URL = process.env['DATABASE_URL'];

const T_ENDING = randomUUID(); // trial ends in 2 days, local 09:xx → trialEnding to each admin address
const T_BEFORE9 = randomUUID(); // same, but local 05:xx → not yet (09:00 rule)
const T_EARLY = randomUUID(); // trial ends in 3.5 days → daysLeft 4–5, banner not yet → no mail
const T_COMP = randomUUID(); // complimentary → never
const T_ACTIVE = randomUUID(); // active, paid_until in 2 days → never (S5 is the trial)
const T_LIVE = randomUUID(); // TENANT_ID with a trial ending in 2 days → never
const T_LOCK = randomUUID(); // due trial, quiet hours, no open bill → locked → one locked mail
const T_DEFER = randomUUID(); // due trial, open bill → lock deferred → no locked mail yet
const T_RETRY = randomUUID(); // trial ending; provider fails on the first run → backed off, then re-queued
const T_QFULL = randomUUID(); // ledger says dropped/queue_full → transient → sent
const T_PERM = randomUUID(); // ledger says dropped/invalid_recipient → permanent → never retried
const T_LOCK_ONLY = randomUUID(); // inserted late: a throwing producer must not stop its lock
const ALL = [
  T_ENDING,
  T_BEFORE9,
  T_EARLY,
  T_COMP,
  T_ACTIVE,
  T_LIVE,
  T_LOCK,
  T_DEFER,
  T_RETRY,
  T_QFULL,
  T_PERM,
  T_LOCK_ONLY,
];
const QUIET = new Set([T_BEFORE9, T_LOCK, T_DEFER, T_LOCK_ONLY]);

const PEPPER = 'notice-pepper-'.padEnd(40, 'x');
const short = (id: string): string => id.slice(0, 8);
const addr = (role: string, id: string): string => `${role}-${short(id)}@example.test`;
/** admin1's id sorts first, so it is the one kept when admin4 shares its address. */
const userIds = new Map<string, { admin1: string; admin2: string }>();

interface Ctx {
  pool: Pool;
  db: Kysely<DB>;
  appPool: Pool;
  appDb: Kysely<DB>;
  cronPool: Pool;
  cronDb: Kysely<DB>;
}
const ctx: Partial<Ctx> = {};
function must<K extends keyof Ctx>(key: K): Ctx[K] {
  const value = ctx[key];
  if (value === undefined) throw new Error(`${key} not initialised`);
  return value;
}

interface SendCall {
  readonly template: EmailTemplate;
  readonly to: string;
  readonly key: string;
  readonly tenantId: string | null;
  readonly vars: unknown;
  readonly result: EmailSendStatus;
}

const provider = { failFor: new Set<string>() };
const fake = createFakeEmailProvider({
  respond: (message) =>
    Promise.resolve(
      provider.failFor.has(message.to)
        ? { ok: false, errorCode: 'provider_unavailable', permanent: false }
        : { ok: true, providerMessageId: `fake-${message.idempotencyKey.length}` },
    ),
});
const calls: SendCall[] = [];
const noticeLogger = { info: vi.fn(), error: vi.fn() };
const noticeCapture = vi.fn();

/** Records every `send()` and its answer; delegates to the real sender. */
function recording(real: EmailSender): EmailSender {
  return {
    isEnabled: real.isEnabled,
    drain: (ms) => real.drain(ms),
    async send<T extends EmailTemplate>(input: SendInput<T>): Promise<EmailSendStatus> {
      const result = await real.send(input);
      calls.push({
        template: input.template,
        to: input.to,
        key: input.idempotencyKey,
        tenantId: input.tenantId,
        vars: input.vars,
        result,
      });
      return result;
    },
  };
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

interface LedgerRow {
  idempotency_key: string;
  status: string;
  error_code: string | null;
}
async function ledgerRows(): Promise<LedgerRow[]> {
  const res = await must('pool').query<LedgerRow>(
    'SELECT idempotency_key, status, error_code FROM email_deliveries WHERE tenant_id = ANY($1::uuid[])',
    [ALL],
  );
  return res.rows;
}
async function ledgerStatus(key: string): Promise<string | undefined> {
  return (await ledgerRows()).find((row) => row.idempotency_key === key)?.status;
}

/** The in-memory queue is asynchronous: wait until no row of ours is `queued`. */
async function settle(): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    if ((await ledgerRows()).every((row) => row.status !== 'queued')) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('email queue did not settle');
}

function callsFor(tenantId: string, from = 0): SendCall[] {
  return calls.slice(from).filter((call) => call.tenantId === tenantId);
}

function deliveredFor(tenantId: string): number {
  return fake.delivered.filter((m) => m.idempotencyKey.includes(tenantId)).length;
}

async function trialEndsAtOf(tenantId: string): Promise<Date> {
  const res = await must('pool').query<{ trial_ends_at: Date }>(
    'SELECT trial_ends_at FROM tenant_subscriptions WHERE tenant_id = $1',
    [tenantId],
  );
  const value = res.rows[0]?.trial_ends_at;
  if (value === undefined) throw new Error('no trial_ends_at');
  return value;
}

function trialKey(tenantId: string, endsAt: Date, userId: string): string {
  return `subscription.trialEnding:${tenantId}:${endsAt.toISOString().slice(0, 10)}:${userId}`;
}

describe.skipIf(DB_URL === undefined || DB_URL.length === 0)(
  'ADR-056 PR-4 — subscription e-mails from the sweep',
  () => {
    let sender: EmailSender;
    let afterRun1 = 0;
    let afterRun2 = 0;
    let trialEndsAt: Date;
    let zone9: string;

    function sweepDeps() {
      return {
        db: must('cronDb'),
        liveTenantId: T_LIVE,
        cache: new SubscriptionCache(),
        logger: { info: vi.fn(), error: vi.fn() },
        captureError: vi.fn(),
        notices: {
          db: must('appDb'),
          sender,
          ledger: createKyselyEmailLedger(must('appDb')),
          liveTenantId: T_LIVE,
          captureError: noticeCapture,
          logger: noticeLogger,
        },
      };
    }

    async function sweepAndSettle(): Promise<void> {
      await runSubscriptionSweep(sweepDeps(), { checkOrphans: false });
      await settle();
    }

    beforeAll(async () => {
      ctx.pool = createPool({ connectionString: DB_URL ?? '', max: 3 });
      ctx.db = createKysely(ctx.pool);
      ctx.appPool = createAppTenantPool(DB_URL ?? '');
      ctx.appDb = createKysely(ctx.appPool);
      ctx.cronPool = createCronPurgerPool(DB_URL ?? '');
      ctx.cronDb = createKysely(ctx.cronPool);

      sender = recording(
        createEmailSender({
          provider: fake,
          ledger: createKyselyEmailLedger(ctx.appDb),
          pepper: PEPPER,
          logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
          captureError: vi.fn(),
          // No retry waits; caps far above what other test files leave in the ledger.
          limits: { retryDelaysMs: [], globalPer24h: 100_000 },
        }),
      );

      const zone5 = await zoneWithLocalHour(5);
      zone9 = await zoneWithLocalHour(9);
      const q = (text: string, values: unknown[]) => must('pool').query(text, values);
      for (const id of ALL.filter((t) => t !== T_LOCK_ONLY)) {
        await ctx.db
          .insertInto('tenants')
          .values({ id, name: `Pide ${short(id)}`, slug: `ntc-${short(id)}` })
          .execute();
        await q('INSERT INTO tenant_settings (tenant_id, timezone) VALUES ($1, $2)', [
          id,
          QUIET.has(id) ? zone5 : zone9,
        ]);
        const tail = randomUUID().slice(1);
        const ids = { admin1: `0${tail}`, admin2: randomUUID(), admin4: `f${tail}` };
        userIds.set(id, ids);
        // admin4 = admin1's address padded + other case → one mail (`users_tenant_email_ci_idx`
        // only folds case, not whitespace); admin3 has none.
        const users: Array<[string, string, string, string | null]> = [
          [ids.admin1, 'admin', 'admin1', addr('admin1', id)],
          [ids.admin2, 'admin', 'admin2', addr('admin2', id)],
          [randomUUID(), 'admin', 'admin3', null],
          [ids.admin4, 'admin', 'admin4', ` ${addr('admin1', id).toUpperCase()} `],
          [randomUUID(), 'cashier', 'cashier', addr('cashier', id)],
          [randomUUID(), 'waiter', 'waiter', addr('waiter', id)],
          [randomUUID(), 'kitchen', 'kitchen', addr('kitchen', id)],
        ];
        for (const [userId, role, name, email] of users) {
          await q(
            `INSERT INTO users (id, tenant_id, username, password_hash, role, email)
             VALUES ($1, $2, $3, 'x', $4::user_role, $5)`,
            [userId, id, `${name}-${short(id)}`, role, email],
          );
        }
      }
      for (const id of [T_ENDING, T_BEFORE9, T_LIVE, T_RETRY, T_QFULL, T_PERM]) {
        await q(
          `INSERT INTO tenant_subscriptions (tenant_id, status, trial_ends_at) VALUES ($1, 'trial', now() + interval '2 days')`,
          [id],
        );
      }
      await q(
        `INSERT INTO tenant_subscriptions (tenant_id, status, trial_ends_at) VALUES ($1, 'trial', now() + interval '3 days 12 hours')`,
        [T_EARLY],
      );
      await q(`INSERT INTO tenant_subscriptions (tenant_id, status) VALUES ($1, 'complimentary')`, [
        T_COMP,
      ]);
      await q(
        `INSERT INTO tenant_subscriptions (tenant_id, status, paid_until) VALUES ($1, 'active', now() + interval '2 days')`,
        [T_ACTIVE],
      );
      for (const id of [T_LOCK, T_DEFER]) {
        await q(
          `INSERT INTO tenant_subscriptions (tenant_id, status, trial_ends_at) VALUES ($1, 'trial', now() - interval '1 hour')`,
          [id],
        );
      }
      await q(
        `INSERT INTO orders (id, tenant_id, order_no, store_date, status) VALUES ($1, $2, 7001, CURRENT_DATE, 'open'::order_status)`,
        [randomUUID(), T_DEFER],
      );
      trialEndsAt = await trialEndsAtOf(T_ENDING);

      // Ledger history for admin1 of T_QFULL (transient) and T_PERM (permanent).
      for (const [id, code] of [
        [T_QFULL, 'queue_full'],
        [T_PERM, 'invalid_recipient'],
      ] as const) {
        await q(
          `INSERT INTO email_deliveries (idempotency_key, template, recipient_hmac, tenant_id, status, error_code)
           VALUES ($1, 'subscription.trialEnding', $2, $3, 'dropped', $4)`,
          [
            trialKey(id, await trialEndsAtOf(id), userIds.get(id)?.admin1 ?? ''),
            'a'.repeat(64),
            id,
            code,
          ],
        );
      }

      provider.failFor.add(addr('admin1', T_RETRY));
      await sweepAndSettle();
      afterRun1 = calls.length;
      await sweepAndSettle();
      afterRun2 = calls.length;
    });

    afterAll(async () => {
      if (ctx.pool !== undefined) {
        await ctx.pool.query('DELETE FROM email_deliveries WHERE tenant_id = ANY($1::uuid[])', [ALL]);
        await ctx.pool.query('DELETE FROM orders WHERE tenant_id = ANY($1::uuid[])', [ALL]);
        await ctx.pool.query('DELETE FROM audit_logs WHERE tenant_id = ANY($1::uuid[])', [ALL]);
        await ctx.pool.query('DELETE FROM users WHERE tenant_id = ANY($1::uuid[])', [ALL]);
        await ctx.pool.query('DELETE FROM tenant_settings WHERE tenant_id = ANY($1::uuid[])', [ALL]);
        await ctx.pool.query('DELETE FROM tenants WHERE id = ANY($1::uuid[])', [ALL]);
      }
      await ctx.cronDb?.destroy();
      await ctx.appDb?.destroy();
      await ctx.db?.destroy();
    });

    it('local 09:xx, trial ending in 2 days → one trialEnding per distinct admin address, K4.3 key + user id', () => {
      const sent = callsFor(T_ENDING, 0).slice(0, 2);
      expect(callsFor(T_ENDING).length).toBe(2);
      expect(sent.map((c) => c.to).sort()).toEqual(
        [addr('admin1', T_ENDING), addr('admin2', T_ENDING)].sort(),
      );
      const ids = userIds.get(T_ENDING);
      expect(sent.map((c) => c.key).sort()).toEqual(
        [trialKey(T_ENDING, trialEndsAt, ids?.admin1 ?? ''), trialKey(T_ENDING, trialEndsAt, ids?.admin2 ?? '')].sort(),
      );
      for (const call of sent) {
        expect(call.template).toBe('subscription.trialEnding');
        expect(call.result).toBe('queued');
        expect(call.vars).toEqual({
          tenantName: `Pide ${short(T_ENDING)}`,
          trialEndsOn: lastTrialDay(trialEndsAt, zone9),
        });
      }
      expect(deliveredFor(T_ENDING)).toBe(2);
    });

    it('09:00 rule: the same trial at local 05:xx gets nothing yet', () => {
      expect(callsFor(T_BEFORE9)).toEqual([]);
    });

    it('cashier / waiter / kitchen, an admin without an address and a duplicate address get nothing', () => {
      const recipients = calls.map((c) => c.to);
      for (const id of ALL) {
        for (const role of ['cashier', 'waiter', 'kitchen']) {
          expect(recipients).not.toContain(addr(role, id));
        }
        expect(recipients).not.toContain(addr('admin1', id).toUpperCase());
      }
    });

    it('never for complimentary, active, the live tenant (TENANT_ID), or before the banner window', () => {
      for (const id of [T_COMP, T_ACTIVE, T_LIVE, T_EARLY]) expect(callsFor(id)).toEqual([]);
      expect(noticeLogger.error).toHaveBeenCalledWith(
        { tenantId: T_LIVE },
        expect.stringContaining('TENANT_ID'),
      );
      // Sentry once per sweep (two sweeps so far), not once per candidate row.
      const liveAlarms = noticeCapture.mock.calls.filter(([err]) =>
        String((err as Error).message).includes('TENANT_ID'),
      );
      expect(liveAlarms).toHaveLength(2);
    });

    it('lock in this run → one locked mail per admin address, keyed on locked_at', async () => {
      const row = await must('pool').query<{ status: string; locked_at: Date }>(
        'SELECT status, locked_at FROM tenant_subscriptions WHERE tenant_id = $1',
        [T_LOCK],
      );
      expect(row.rows[0]?.status).toBe('locked');
      const lockedOn = row.rows[0]?.locked_at.toISOString().slice(0, 10) ?? '';
      const sent = callsFor(T_LOCK);
      expect(sent).toHaveLength(2);
      for (const call of sent) {
        expect(call.template).toBe('subscription.locked');
        expect(call.key.startsWith(`subscription.locked:${T_LOCK}:${lockedOn}:`)).toBe(true);
        expect(call.vars).toEqual({ tenantName: `Pide ${short(T_LOCK)}` });
      }
    });

    it('deferred lock (open bill) → no locked mail yet', async () => {
      const row = await must('pool').query<{ status: string }>(
        'SELECT status FROM tenant_subscriptions WHERE tenant_id = $1',
        [T_DEFER],
      );
      expect(row.rows[0]?.status).toBe('trial');
      expect(callsFor(T_DEFER)).toEqual([]);
    });

    it('second sweep: `sent` keys are skipped without calling send(), only one mail each', () => {
      for (const id of [T_ENDING, T_LOCK]) {
        expect(callsFor(id, afterRun1)).toEqual([]);
        expect(deliveredFor(id)).toBe(2);
      }
    });

    it('dropped + queue_full is transient → sent; dropped by the provider stays skipped', async () => {
      const qfull = userIds.get(T_QFULL)?.admin1 ?? '';
      const qKey = trialKey(T_QFULL, await trialEndsAtOf(T_QFULL), qfull);
      expect(callsFor(T_QFULL).find((c) => c.key === qKey)?.result).toBe('queued');
      expect(await ledgerStatus(qKey)).toBe('sent');

      const perm = userIds.get(T_PERM)?.admin1 ?? '';
      const pKey = trialKey(T_PERM, await trialEndsAtOf(T_PERM), perm);
      expect(calls.some((c) => c.key === pKey)).toBe(false);
      expect(await ledgerStatus(pKey)).toBe('dropped');
      expect(callsFor(T_PERM).map((c) => c.to)).toEqual([addr('admin2', T_PERM)]);
    });

    it('failed → not re-queued within 6 h (HIGH-2); after the back-off the next sweep re-queues and sends it', async () => {
      const failingKey =
        callsFor(T_RETRY).find((c) => c.to === addr('admin1', T_RETRY))?.key ?? '';
      expect(await ledgerStatus(failingKey)).toBe('failed');
      // Run 2 happened right after run 1: backing off, no send().
      expect(calls.slice(afterRun1, afterRun2).some((c) => c.key === failingKey)).toBe(false);

      provider.failFor.clear();
      await must('pool').query(
        `UPDATE email_deliveries SET last_queued_at = now() - interval '7 hours' WHERE idempotency_key = $1`,
        [failingKey],
      );
      await sweepAndSettle();

      expect(calls.slice(afterRun2).find((c) => c.key === failingKey)?.result).toBe('queued');
      expect(await ledgerStatus(failingKey)).toBe('sent');
      expect(deliveredFor(T_RETRY)).toBe(2);
      expect(deliveredFor(T_ENDING)).toBe(2);
    });

    it('K6.4: the producer never logs an e-mail address', () => {
      const logged = JSON.stringify([
        ...noticeLogger.info.mock.calls,
        ...noticeLogger.error.mock.calls,
      ]);
      expect(logged).not.toContain('@');
    });

    it('a throwing producer does not stop the sweep: lock + orphan check still run', async () => {
      const q = (text: string, values: unknown[]) => must('pool').query(text, values);
      await ctx.db
        ?.insertInto('tenants')
        .values({ id: T_LOCK_ONLY, name: 'Pide lock-only', slug: `ntc-${short(T_LOCK_ONLY)}` })
        .execute();
      await q('INSERT INTO tenant_settings (tenant_id, timezone) VALUES ($1, $2)', [
        T_LOCK_ONLY,
        await zoneWithLocalHour(5),
      ]);
      await q(
        `INSERT INTO tenant_subscriptions (tenant_id, status, trial_ends_at) VALUES ($1, 'trial', now() - interval '1 hour')`,
        [T_LOCK_ONLY],
      );
      const boom = new Error('notices boom');
      const throwingSender = {
        get isEnabled(): boolean {
          throw boom;
        },
        send: vi.fn(),
        drain: vi.fn(),
      } as unknown as EmailSender;
      const deps = { ...sweepDeps(), notices: { ...sweepDeps().notices, sender: throwingSender } };

      const result = await runSubscriptionSweep(deps, { checkOrphans: true });

      const row = await q('SELECT status FROM tenant_subscriptions WHERE tenant_id = $1', [T_LOCK_ONLY]);
      expect((row.rows[0] as { status: string }).status).toBe('locked');
      expect(result.locked).toBeGreaterThanOrEqual(1);
      expect(result.missingRows).not.toBeNull();
      expect(deps.captureError).toHaveBeenCalledWith(boom);
      expect(deps.logger.error).toHaveBeenCalledWith(
        expect.anything(),
        expect.stringContaining('Abonelik e-postaları hazırlanamadı'),
      );
    });
  },
);

describe('runSubscriptionNotices — disabled sender (prod today)', () => {
  it('is a no-op: no DB query, no send', async () => {
    const executeQuery = vi.fn();
    const send = vi.fn();
    const db = { executeQuery, selectFrom: vi.fn(), transaction: vi.fn() } as unknown as Kysely<DB>;
    const result = await runSubscriptionNotices({
      db,
      sender: { isEnabled: false, send, drain: vi.fn() },
      ledger: { findDelivery: vi.fn() },
      liveTenantId: null,
      captureError: vi.fn(),
      logger: { info: vi.fn(), error: vi.fn() },
    });
    expect(result).toEqual({ tenants: 0, queued: 0, duplicate: 0, notSent: 0, failed: 0 });
    expect(executeQuery).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});

describe('lastTrialDay / localHour — tenant-local calendar', () => {
  it('trial_ends_at is the first instant of day 16 → shows day 15 (ADR-053 S5)', () => {
    // 16 Dec 2026 00:00 Istanbul = 15 Dec 21:00 UTC.
    expect(lastTrialDay(new Date('2026-12-15T21:00:00Z'), 'Europe/Istanbul')).toBe('2026-12-15');
    expect(lastTrialDay(new Date('2026-12-15T21:00:00Z'), 'UTC')).toBe('2026-12-15');
    expect(lastTrialDay(new Date('2026-12-16T05:00:00Z'), 'America/New_York')).toBe('2026-12-15');
  });

  it('09:00 boundary on the tenant clock', () => {
    expect(localHour(new Date('2026-12-02T05:59:59Z'), 'Europe/Istanbul')).toBe(8);
    expect(localHour(new Date('2026-12-02T06:00:00Z'), 'Europe/Istanbul')).toBe(9);
    expect(localHour(new Date('2026-12-02T23:30:00Z'), 'Europe/Istanbul')).toBe(2);
  });
});
