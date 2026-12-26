/**
 * ADR-065 PR-2 — the rules of `subscriptions/service.ts` through both stores:
 * the ops script (`directStore`, superuser standing in for `migrator`) and the
 * platform screen (`platformStore`, REAL role `app_platform`, mig 087).
 * What the database refuses by itself is in `platform-schema.test.ts`.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Kysely } from 'kysely';
import type { Pool } from 'pg';
import { createKysely, createPool, type DB } from '@restoran-pos/db';
import { endOfLocalDate } from '@restoran-pos/shared-domain';
import { platformStore } from '../subscriptions/platform-store';
import {
  directStore,
  extendTrial,
  recordPayment,
  SubscriptionRefusedError,
  unlock,
  type RuleContext,
  type SubscriptionStore,
} from '../subscriptions/service';
import { createAppPlatformPool } from './helpers/appPlatformPool';

const DB_URL = process.env['DATABASE_URL'];
const DAY = 86_400_000;
const ISTANBUL = 'Europe/Istanbul';
const PATHS = ['direct', 'platform'] as const;
type Path = (typeof PATHS)[number];

const inDays = (days: number): Date => new Date(Date.now() + days * DAY);
const receipt = (): string => `EFT-${randomUUID().slice(0, 13)}`;
/** Calendar date `offsetDays` from today in Istanbul. */
const dateIn = (offsetDays: number): string => inDays(offsetDays).toLocaleDateString('en-CA', { timeZone: ISTANBUL });
/** Last day of the month `months` after this one. */
function monthEnd(months: number): string {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + months + 1, 0)).toISOString().slice(0, 10);
}
const nextDate = (date: string): string => new Date(Date.parse(date) + DAY).toISOString().slice(0, 10);
const localTime = (d: Date | null, timeZone: string): string =>
  d === null ? 'null' : d.toLocaleString('sv-SE', { timeZone }).slice(0, 16);

interface SubFixture {
  status: 'trial' | 'active' | 'locked' | 'complimentary';
  trialEndsAt?: Date;
  paidUntil?: Date;
  lockReason?: 'trial_expired' | 'paid_period_expired';
}
interface SubRow {
  status: string;
  trial_ends_at: Date | null;
  paid_until: Date | null;
  locked_at: Date | null;
  lock_reason: string | null;
}
type Action = (store: SubscriptionStore, tenantId: string, ctx: RuleContext) => Promise<unknown>;

const TRIAL: SubFixture = { status: 'trial', trialEndsAt: inDays(5) };
const ACTIVE: SubFixture = { status: 'active', paidUntil: inDays(10) };
const TRIAL_LOCK: SubFixture = { status: 'locked', trialEndsAt: inDays(-2), lockReason: 'trial_expired' };
const PAID_LOCK: SubFixture = { status: 'locked', paidUntil: inDays(-2), lockReason: 'paid_period_expired' };

const pay =
  (until: string, reference: string = receipt(), amountCents = 150_000): Action =>
  (store, tenantId, ctx) =>
    recordPayment(store, tenantId, { until, amountCents, method: 'transfer', reference }, ctx);
const extend = (days: number): Action => (store, tenantId, ctx) => extendTrial(store, tenantId, days, ctx);
const unlockTrial = (days: number): Action => (store, tenantId, ctx) => unlock(store, tenantId, { to: 'trial', days }, ctx);
const unlockActive = (until: string): Action => (store, tenantId, ctx) => unlock(store, tenantId, { to: 'active', until }, ctx);

describe.skipIf(DB_URL === undefined || DB_URL.length === 0)('subscription rules through both stores (ADR-065 PR-2)', () => {
  let pool: Pool;
  let db: Kysely<DB>;
  let platformPool: Pool;
  let platformDb: Kysely<DB>;
  const tenantIds: string[] = [];
  const operatorId = randomUUID();
  const sessionHash = randomBytes(32).toString('hex');
  const LIVE = randomUUID();

  beforeAll(async () => {
    pool = createPool({ connectionString: DB_URL ?? '', max: 5 });
    db = createKysely(pool);
    platformPool = createAppPlatformPool(DB_URL ?? '');
    platformDb = createKysely(platformPool);
    await pool.query(
      `INSERT INTO platform_operators (id, handle, email, password_hash, totp_secret_enc) VALUES ($1, $2, $3, $4, $5)`,
      [operatorId, `op-${operatorId.slice(0, 8)}`, `${operatorId}@example.com`, `$2b$12$${'a'.repeat(53)}`, 'x'.repeat(32)],
    );
    await pool.query(
      `INSERT INTO platform_sessions (token_hash, operator_id, expires_at) VALUES ($1, $2, now() + interval '8 hours')`,
      [sessionHash, operatorId],
    );
  });

  afterAll(async () => {
    await pool.query('DELETE FROM platform_events WHERE operator_id = $1', [operatorId]);
    await pool.query('DELETE FROM platform_operators WHERE id = $1', [operatorId]);
    await pool.query('DELETE FROM audit_logs WHERE tenant_id = ANY($1::uuid[])', [tenantIds]);
    await pool.query('DELETE FROM tenant_settings WHERE tenant_id = ANY($1::uuid[])', [tenantIds]);
    await pool.query('DELETE FROM tenants WHERE id = ANY($1::uuid[])', [tenantIds]);
    await platformDb.destroy();
    await db.destroy();
  });

  /** Without `timeZone` there is no settings row and the default (Istanbul) applies. */
  async function makeTenant(sub: SubFixture, timeZone?: string, id: string = randomUUID()): Promise<string> {
    tenantIds.push(id);
    await pool.query(
      `WITH t AS (INSERT INTO tenants (id, name, slug) VALUES ($1, $6, $6))
       INSERT INTO tenant_subscriptions (tenant_id, status, trial_ends_at, paid_until, locked_at, lock_reason)
       VALUES ($1, $2, $3, $4, CASE WHEN $2 = 'locked' THEN now() - interval '1 day' END, $5)`,
      [id, sub.status, sub.trialEndsAt ?? null, sub.paidUntil ?? null, sub.lockReason ?? null, `path-${id.slice(0, 8)}`],
    );
    if (timeZone !== undefined) {
      await pool.query('INSERT INTO tenant_settings (tenant_id, timezone) VALUES ($1, $2)', [id, timeZone]);
    }
    return id;
  }

  async function subRow(tenantId: string): Promise<SubRow> {
    const res = await pool.query<SubRow>(
      'SELECT status, trial_ends_at, paid_until, locked_at, lock_reason FROM tenant_subscriptions WHERE tenant_id = $1',
      [tenantId],
    );
    const row = res.rows[0];
    if (row === undefined) throw new Error('no subscription row');
    return row;
  }
  async function versionOf(tenantId: string): Promise<string> {
    const res = await pool.query<{ v: string }>(
      'SELECT (extract(epoch FROM updated_at) * 1000000)::bigint::text AS v FROM tenant_subscriptions WHERE tenant_id = $1',
      [tenantId],
    );
    return res.rows[0]?.v ?? '0';
  }
  async function auditRows(tenantId: string): Promise<Array<{ event_type: string; payload: Record<string, unknown> }>> {
    const res = await pool.query<{ event_type: string; payload: Record<string, unknown> }>(
      'SELECT event_type, payload FROM audit_logs WHERE tenant_id = $1 ORDER BY created_at',
      [tenantId],
    );
    return res.rows;
  }

  interface RunOptions {
    requestId?: string;
    version?: string;
    session?: string;
    now?: Date;
  }
  async function run(path: Path, tenantId: string, action: Action, o: RunOptions = {}): Promise<unknown> {
    const ctx: RuleContext = { liveTenantId: LIVE, now: o.now ?? new Date() };
    if (path === 'direct') {
      return db.transaction().execute((trx) =>
        action(directStore(trx, { ...ctx, operator: 'ops-1', via: 'ops_script' }), tenantId, ctx),
      );
    }
    const request = {
      sessionHash: o.session ?? sessionHash,
      requestId: o.requestId ?? randomUUID(),
      expectedVersion: o.version ?? (await versionOf(tenantId)),
    };
    return platformDb.transaction().execute((trx) => action(platformStore(trx, request), tenantId, ctx));
  }

  async function refusal(done: Promise<unknown>): Promise<SubscriptionRefusedError> {
    const err = await done.then(
      () => new Error('unexpectedly written'),
      (e: unknown) => e,
    );
    if (err instanceof SubscriptionRefusedError) return err;
    throw err;
  }

  /** Runs `body` while the transaction of `hold` keeps its locks and `waiter` is blocked by it. */
  async function whileHolding(
    holder: Pool,
    hold: (query: (text: string, values?: unknown[]) => Promise<unknown>) => Promise<unknown>,
    waiter: () => Promise<unknown>,
  ): Promise<{ waited: PromiseSettledResult<unknown> | undefined }> {
    const client = await holder.connect();
    try {
      await client.query('BEGIN');
      const pid = (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid;
      await hold((text, values) => client.query(text, values));
      const settled = Promise.allSettled([waiter()]);
      await vi.waitFor(
        async () => {
          const res = await pool.query('SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [pid]);
          expect(res.rowCount).toBe(1);
        },
        { timeout: 5000, interval: 25 },
      );
      await client.query('COMMIT');
      return { waited: (await settled)[0] };
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  }

  // ── same input, same result ──────────────────────────────────────────────

  const nextYear = new Date().getUTCFullYear() + 1;
  // New York changes its clocks on the second Sunday of March (8th-14th).
  const beforeDst = endOfLocalDate(`${nextYear}-03-07`, 'America/New_York');
  const dayAfterMonthEnd = endOfLocalDate(monthEnd(1), ISTANBUL);

  /** `end` = expected local wall-clock end of the new period. */
  const written: ReadonlyArray<[string, SubFixture, string | undefined, Action, string]> = [
    ['payment to a month end, running trial', TRIAL, undefined, pay(monthEnd(1)), `${nextDate(monthEnd(1))} 00:00`],
    ['payment, active period', ACTIVE, 'Pacific/Auckland', pay(monthEnd(2)), `${nextDate(monthEnd(2))} 00:00`],
    ['payment lifts a paid lock', PAID_LOCK, undefined, pay(dateIn(31)), `${dateIn(32)} 00:00`],
    ['trial extended over a month end', { status: 'trial', trialEndsAt: dayAfterMonthEnd }, undefined, extend(1), `${nextDate(nextDate(monthEnd(1)))} 00:00`],
    ['trial extended over a clock change', { status: 'trial', trialEndsAt: beforeDst }, 'America/New_York', extend(7), `${nextYear}-03-15 00:00`],
    ['trial extension lifts a trial lock', TRIAL_LOCK, undefined, extend(30), `${dateIn(30)} 00:00`],
    ['unlock to trial', PAID_LOCK, undefined, unlockTrial(3), `${dateIn(3)} 00:00`],
    ['unlock to active', TRIAL_LOCK, 'America/New_York', unlockActive(monthEnd(1)), `${nextDate(monthEnd(1))} 00:00`],
  ];

  it.each(written)('%s: both paths write the same row and the same audit payload', async (_name, sub, timeZone, action, end) => {
    const now = new Date();
    const seen: Record<Path, unknown> = { direct: undefined, platform: undefined };
    for (const path of PATHS) {
      const tenantId = await makeTenant(sub, timeZone);
      // The receipt number may be used once only → a fresh one for the second path.
      const fresh: Action = (store, t, ctx) =>
        action({ ...store, write: (id, before, change) => store.write(id, before, change.action === 'record_payment' ? { ...change, reference: receipt() } : change) }, t, ctx);
      const result = await run(path, tenantId, fresh, { now });
      const row = await subRow(tenantId);
      const [audit, ...more] = await auditRows(tenantId);
      expect(more).toEqual([]);
      expect(audit?.payload).toMatchObject(
        path === 'direct' ? { via: 'ops_script', operator: 'ops-1' } : { via: 'platform', operator: `op-${operatorId.slice(0, 8)}` },
      );
      const { via: _via, operator: _operator, reference: _reference, ...payload } = audit?.payload ?? {};
      seen[path] = { result, row, event: audit?.event_type, payload };
      expect(localTime(row.status === 'trial' ? row.trial_ends_at : row.paid_until, timeZone ?? ISTANBUL)).toBe(end);
      expect(row).toMatchObject({ locked_at: null, lock_reason: null });
    }
    expect(seen.platform).toEqual(seen.direct);
  });

  const refused: ReadonlyArray<[string, SubFixture, Action, string]> = [
    ['period in the past', TRIAL_LOCK, pay(dateIn(-1)), 'PERIOD_IN_PAST'],
    ['period too far ahead', TRIAL, pay(dateIn(401)), 'PERIOD_TOO_FAR'],
    ['active period shortened', ACTIVE, pay(dateIn(2)), 'PERIOD_SHORTENED'],
    ['impossible date', TRIAL, pay('2027-02-30'), 'INVALID_DATE'],
    ['amount zero', TRIAL, pay(dateIn(31), receipt(), 0), 'INVALID_AMOUNT'],
    ['IBAN with a valid checksum', TRIAL, pay(dateIn(31), 'DE89.3704.0044.0532.0130.00'), 'REFERENCE_IS_IBAN'],
    ['reference with spaces', TRIAL, pay(dateIn(31), 'Ahmet Bey'), 'INVALID_REFERENCE'],
    ['31 days', TRIAL, extend(31), 'INVALID_DAYS'],
    ['trial extension of a paid lock', PAID_LOCK, extend(3), 'ACTION_NOT_ALLOWED'],
    ['unlock of an open account', ACTIVE, unlockTrial(3), 'ACTION_NOT_ALLOWED'],
  ];
  it.each(refused)('%s: both paths refuse with the same code and message, nothing written', async (_name, sub, action, code) => {
    const messages: string[] = [];
    for (const path of PATHS) {
      const tenantId = await makeTenant(sub);
      const before = await subRow(tenantId);
      const err = await refusal(run(path, tenantId, action));
      expect(err.code).toBe(code);
      // The dates inside the message come from the row, which is a twin.
      messages.push(err.message);
      expect(await subRow(tenantId)).toEqual(before);
      expect(await auditRows(tenantId)).toEqual([]);
    }
    expect(messages[1]).toBe(messages[0]);
  });

  it('the live restaurant is refused on both paths', async () => {
    await makeTenant({ status: 'complimentary' }, undefined, LIVE);
    for (const path of PATHS) expect((await refusal(run(path, LIVE, pay(dateIn(31))))).code).toBe('LIVE_TENANT');
  });

  // ── where the paths differ on purpose ────────────────────────────────────

  it.each<[string, SubFixture, string]>([
    ['payment on a complimentary account', { status: 'complimentary' }, 'COMPLIMENTARY'],
    ['payment ending before the running trial', { status: 'trial', trialEndsAt: inDays(60) }, 'TRIAL_SHORTENED'],
  ])('%s: the script writes it, the screen refuses', async (_name, sub, code) => {
    const byScript = await makeTenant(sub);
    await run('direct', byScript, pay(dateIn(31)));
    expect((await subRow(byScript)).status).toBe('active');

    const byScreen = await makeTenant(sub);
    const before = await subRow(byScreen);
    expect((await refusal(run('platform', byScreen, pay(dateIn(31))))).code).toBe(code);
    expect(await subRow(byScreen)).toEqual(before);
  });

  // ── outcomes of apply → codes ────────────────────────────────────────────

  it('session, stale screen, unknown and closed business → their codes, nothing written', async () => {
    const tenantId = await makeTenant(TRIAL);
    const closed = await makeTenant(TRIAL);
    await pool.query('UPDATE tenants SET deleted_at = now() WHERE id = $1', [closed]);
    const internal = await makeTenant({ status: 'complimentary' });
    const before = await subRow(tenantId);
    const code = async (id: string, o?: RunOptions): Promise<string> => (await refusal(run('platform', id, extend(3), o))).code;
    expect(await code(tenantId, { session: '0'.repeat(64) })).toBe('SESSION_INVALID');
    expect(await code(tenantId, { version: '1' })).toBe('STATE_CHANGED');
    expect(await code(internal, { version: '1' })).toBe('COMPLIMENTARY');
    expect(await code(closed)).toBe('TENANT_NOT_FOUND');
    expect(await code(randomUUID())).toBe('TENANT_NOT_FOUND');
    // Past the rules, straight to the database.
    const direct: Action = (store, id) => store.write(id, null, { action: 'unlock_active', endsAt: inDays(3) });
    expect((await refusal(run('platform', tenantId, direct))).code).toBe('ACTION_NOT_ALLOWED');
    expect(await subRow(tenantId)).toEqual(before);
    expect(await auditRows(tenantId)).toEqual([]);
  });

  it('a used receipt → REFERENCE_USED with business and day, whichever path used it first', async () => {
    for (const [first, second] of [['direct', 'platform'], ['platform', 'direct']] as const) {
      const reference = receipt();
      const owner = await makeTenant(TRIAL);
      await run(first, owner, pay(dateIn(31), reference));
      const err = await refusal(run(second, await makeTenant(TRIAL), pay(dateIn(31), reference.toLowerCase())));
      expect(err.code).toBe('REFERENCE_USED');
      expect(err.referenceUse).toEqual({ tenantId: owner, recordedAt: expect.any(Date) });
      expect(err.message).toContain(`(işletme ${owner}) — aynı ödeme iki kez yazılmaz.`);
    }
  });

  // ── retry (K6.2) ─────────────────────────────────────────────────────────

  // After the first write each rule would refuse the retry, or compute a later end.
  it.each<[string, SubFixture, Action]>([
    ['payment (now: period shortened)', TRIAL, pay(dateIn(31))],
    ['unlock (now: not locked)', TRIAL_LOCK, unlockTrial(3)],
    ['extension (now: a later end)', TRIAL, extend(7)],
  ])('%s sent again → the first result, one write', async (_name, sub, action) => {
    const tenantId = await makeTenant(sub);
    const o = { requestId: randomUUID(), version: await versionOf(tenantId) };
    const first = await run('platform', tenantId, action, o);
    const after = await subRow(tenantId);
    expect(await run('platform', tenantId, action, o)).toEqual(first);
    // Also when the business was closed in between.
    await pool.query('UPDATE tenants SET deleted_at = now() WHERE id = $1', [tenantId]);
    expect(await run('platform', tenantId, action, o)).toEqual(first);
    expect(await subRow(tenantId)).toEqual(after);
    expect(await auditRows(tenantId)).toHaveLength(1);
  });

  it('the same request twice at once → one write, equal answers; other content → REQUEST_MISMATCH', async () => {
    const tenantId = await makeTenant(TRIAL);
    const o = { requestId: randomUUID(), version: await versionOf(tenantId) };
    const reference = receipt();
    const [a, b] = await Promise.all([1, 2].map(() => run('platform', tenantId, pay(dateIn(31), reference), o)));
    expect(b).toEqual(a);
    expect(await auditRows(tenantId)).toHaveLength(1);
    expect((await refusal(run('platform', tenantId, pay(dateIn(31), reference, 1), o))).code).toBe('REQUEST_MISMATCH');
  });

  // ── races ────────────────────────────────────────────────────────────────

  it.each<[string, Action]>([
    ['payment', pay(dateIn(31))],
    ['extension', extend(3)],
    ['unlock', unlockTrial(3)],
  ])('platform path: %s waiting while the business is being closed → TENANT_NOT_FOUND', async (_name, action) => {
    const tenantId = await makeTenant(TRIAL_LOCK);
    const before = await subRow(tenantId);
    const version = await versionOf(tenantId);
    const { waited } = await whileHolding(
      pool,
      async (query) => {
        await query('SELECT 1 FROM tenant_subscriptions WHERE tenant_id = $1 FOR UPDATE', [tenantId]);
        await query('UPDATE tenants SET deleted_at = now() WHERE id = $1', [tenantId]);
      },
      () => run('platform', tenantId, action, { version }),
    );
    expect(waited).toMatchObject({ status: 'rejected', reason: { code: 'TENANT_NOT_FOUND' } });
    expect(await subRow(tenantId)).toEqual(before);
  });

  it.each([
    ['direct', 'platform'],
    ['platform', 'direct'],
    ['platform', 'platform'],
  ] as const)('one receipt, two businesses at once (%s first, %s waiting) → the second is refused', async (first, second) => {
    const reference = receipt();
    const [a, b] = [await makeTenant(TRIAL), await makeTenant(TRIAL)];
    let commit = (): void => undefined;
    const gate = new Promise<void>((resolve) => (commit = resolve));
    let written = (): void => undefined;
    const hasWritten = new Promise<void>((resolve) => (written = resolve));
    // The first payment keeps its transaction open until the second one waits.
    const holding = run(first, a, async (store, t, ctx) => {
      const result = await pay(dateIn(31), reference)(store, t, ctx);
      written();
      await gate;
      return result;
    });
    await Promise.race([hasWritten, holding]);
    const waiting = refusal(run(second, b, pay(dateIn(31), reference)));
    waiting.catch(() => undefined); // judged below; must not count as unhandled when waitFor fails first
    try {
      await vi.waitFor(
        async () => {
          const res = await pool.query("SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted");
          expect(res.rowCount).toBe(1);
        },
        { timeout: 5000, interval: 25 },
      );
    } finally {
      commit();
      await holding;
    }
    expect((await waiting).code).toBe('REFERENCE_USED');
    expect(await auditRows(b)).toEqual([]);
  });

  describe('sweep versus payment', () => {
    /** Trial that ended an hour ago, in a zone where it is 05:xx now (the sweep may lock). */
    async function dueTenant(): Promise<string> {
      const zone = await pool.query<{ name: string }>(
        `SELECT name FROM pg_timezone_names
          WHERE name ~ '^Etc/GMT[+-][0-9]+$' AND EXTRACT(HOUR FROM now() AT TIME ZONE name) = 5 LIMIT 1`,
      );
      return makeTenant({ status: 'trial', trialEndsAt: new Date(Date.now() - 3_600_000) }, zone.rows[0]?.name);
    }

    it('the sweep locks first → the screen is told, the row stays locked; the script pays and reopens', async () => {
      for (const path of PATHS) {
        const tenantId = await dueTenant();
        const version = await versionOf(tenantId);
        const { waited } = await whileHolding(
          pool,
          (query) => query('SELECT * FROM lock_subscription($1::uuid)', [tenantId]),
          () => run(path, tenantId, pay(dateIn(31)), { version }),
        );
        expect(waited).toMatchObject(
          path === 'platform' ? { status: 'rejected', reason: { code: 'STATE_CHANGED' } } : { status: 'fulfilled' },
        );
        expect((await subRow(tenantId)).status).toBe(path === 'platform' ? 'locked' : 'active');
      }
    });

    it('the payment comes first → the waiting sweep does not lock', async () => {
      const tenantId = await dueTenant();
      let sweep: Promise<unknown> = Promise.resolve();
      await run('platform', tenantId, async (store, t, ctx) => {
        const result = await pay(dateIn(31))(store, t, ctx);
        sweep = pool.query('SELECT locked FROM lock_subscription($1::uuid)', [tenantId]);
        await vi.waitFor(
          async () => {
            const res = await pool.query(
              "SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%lock_subscription($1%'",
            );
            expect(res.rowCount).toBe(1);
          },
          { timeout: 5000, interval: 25 },
        );
        return result;
      });
      expect(await sweep).toMatchObject({ rows: [{ locked: false }] });
      expect(await subRow(tenantId)).toMatchObject({ status: 'active', locked_at: null });
    });
  });

  it('a failing audit write leaves the subscription unchanged on both paths', async () => {
    const ids = { direct: await makeTenant(TRIAL_LOCK), platform: await makeTenant(TRIAL_LOCK) };
    await pool.query(
      `CREATE OR REPLACE FUNCTION public.nc_audit_boom() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'audit boom'; END $$`,
    );
    try {
      await pool.query(
        `CREATE TRIGGER nc_audit_boom BEFORE INSERT ON audit_logs FOR EACH ROW
           WHEN (NEW.tenant_id IN ('${ids.direct}', '${ids.platform}')) EXECUTE FUNCTION public.nc_audit_boom()`,
      );
      for (const path of PATHS) {
        const before = await subRow(ids[path]);
        await expect(run(path, ids[path], pay(dateIn(31)))).rejects.toThrow('audit boom');
        expect(await subRow(ids[path])).toEqual(before);
      }
    } finally {
      await pool.query('DROP FUNCTION public.nc_audit_boom() CASCADE');
    }
  });

  it('the script handle is still checked first (K7)', async () => {
    const tenantId = await makeTenant(TRIAL);
    const ctx: RuleContext = { liveTenantId: LIVE, now: new Date() };
    const err = await refusal(
      db.transaction().execute((trx) =>
        extendTrial(directStore(trx, { ...ctx, operator: 'İlhan Avcı', via: 'ops_script' }), tenantId, 99, ctx),
      ),
    );
    expect(err.code).toBe('INVALID_OPERATOR');
  });
});
