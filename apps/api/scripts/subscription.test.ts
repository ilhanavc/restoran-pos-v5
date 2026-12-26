/**
 * ADR-053 PR-4 — subscription ops script (`scripts/subscription.ts`) and the
 * service it calls (`src/subscriptions/service.ts`).
 *
 * Unit: argument parsing (integer kuruş, modes). Integration (real DB, the
 * superuser pool standing in for `migrator` — both bypass RLS): every mode's
 * effect + audit row, and the refusals the ADR names — reopening into the past
 * (K6.1), the live-tenant barrier (K6.3), IBAN-shaped reference (K6.2), a
 * shortened period, a non-handle operator — each leaving the row UNCHANGED.
 * `--dry-run` really rolls back. One spawned CLI run proves the role/env
 * preflight happens before any write.
 */
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import { createPool, createKysely, type DB } from '@restoran-pos/db';
import type { Kysely } from 'kysely';
import { SubscriptionRefusedError } from '../src/subscriptions/service.js';
import { parseSubscriptionArgs, runSubscriptionCommand, type SubscriptionCommand } from './subscription.js';
import { createAppTenantPool } from '../src/__tests__/helpers/appTenantPool';

const DATABASE_URL = process.env['DATABASE_URL'];
const TZ = 'Europe/Istanbul';

/** Local calendar date `offsetDays` from today in Istanbul, `YYYY-MM-DD`. */
function localDate(offsetDays: number): string {
  return new Date(Date.now() + offsetDays * 86_400_000).toLocaleDateString('en-CA', { timeZone: TZ });
}

describe('parseSubscriptionArgs', () => {
  const T = '11111111-2222-4333-8444-555555555555';

  it('parses record-payment with integer kuruş', () => {
    const cmd = parseSubscriptionArgs([
      'record-payment', '--tenant-id', T, '--operator', 'ilhan', '--until', '2027-01-31',
      '--amount-cents', '150000', '--method', 'transfer', '--reference', 'EFT-20261201-#4471',
    ]);
    expect(cmd).toMatchObject({ mode: 'record-payment', amountCents: 150000, dryRun: false });
  });

  it('refuses decimals / commas / exponents in --amount-cents (K6.2)', () => {
    for (const raw of ['1500.00', '1500,5', '1e5', '-5']) {
      expect(() =>
        parseSubscriptionArgs([
          'record-payment', '--tenant-id', T, '--operator', 'ilhan', '--until', '2027-01-31',
          '--amount-cents', raw, '--method', 'transfer', '--reference', 'x1',
        ]),
      ).toThrow(SubscriptionRefusedError);
    }
  });

  it('refuses unknown mode, missing --operator, bad --to, non-transfer method, bad uuid', () => {
    expect(() => parseSubscriptionArgs(['delete', '--tenant-id', T])).toThrow('Kip');
    expect(() => parseSubscriptionArgs(['extend-trial', '--tenant-id', T, '--days', '3'])).toThrow('--operator');
    expect(() =>
      parseSubscriptionArgs(['unlock', '--tenant-id', T, '--operator', 'ilhan', '--to', 'forever']),
    ).toThrow('--to');
    expect(() =>
      parseSubscriptionArgs([
        'record-payment', '--tenant-id', T, '--operator', 'ilhan', '--until', '2027-01-31',
        '--amount-cents', '100', '--method', 'card', '--reference', 'x1',
      ]),
    ).toThrow('transfer');
    expect(() => parseSubscriptionArgs(['status', '--tenant-id', 'not-a-uuid'])).toThrow('uuid');
  });

  it('status needs no operator; --dry-run is picked up', () => {
    expect(parseSubscriptionArgs(['status', '--tenant-id', T])).toEqual({ mode: 'status', tenantId: T });
    expect(
      parseSubscriptionArgs(['extend-trial', '--tenant-id', T, '--operator', 'ilhan', '--days', '3', '--dry-run']),
    ).toMatchObject({ dryRun: true });
  });

  it('a misspelt / unknown / repeated flag is REFUSED — a typo never turns a dry-run into a write', () => {
    const base = ['extend-trial', '--tenant-id', T, '--operator', 'ilhan', '--days', '3'];
    for (const typo of ['--dryrun', '–dry-run', '--dry_run', '--force']) {
      expect(() => parseSubscriptionArgs([...base, typo])).toThrow('Tanınmayan argüman');
    }
    expect(() => parseSubscriptionArgs([...base, '--tenant-id', randomUUID()])).toThrow('iki kez');
    expect(() => parseSubscriptionArgs([...base, '--dry-run', '--dry-run'])).toThrow('iki kez');
    expect(() => parseSubscriptionArgs(['status', '--tenant-id', T, '--dry-run'])).toThrow('Tanınmayan argüman');
    // A flag valid for another mode is still unknown here.
    expect(() => parseSubscriptionArgs([...base, '--amount-cents', '100'])).toThrow('Tanınmayan argüman');
  });
});

// Receipts are unique across businesses (N-76) → a run must not reuse an earlier one.
const RECEIPT = `EFT-#${randomUUID().slice(0, 8)}`;
const T_LIVE = randomUUID(); // complimentary, plays TENANT_ID
const T_TRIAL = randomUUID(); // trial ending in 3 days
const T_TLOCK = randomUUID(); // locked: trial_expired
const T_PLOCK = randomUUID(); // locked: paid_period_expired
const T_PLOCK2 = randomUUID(); // locked: paid_period_expired (past-date refusal)
const T_ACTIVE = randomUUID(); // active, 10 days left
const T_ONCE = randomUUID(); // active, 10 days left (N-76)
const T_NO_ROW = randomUUID(); // no subscription row
const T_CLOSING = randomUUID();
const ALL = [T_LIVE, T_TRIAL, T_TLOCK, T_PLOCK, T_PLOCK2, T_ACTIVE, T_ONCE, T_NO_ROW, T_CLOSING];

interface SubRow {
  status: string;
  trial_ends_at: Date | null;
  paid_until: Date | null;
  locked_at: Date | null;
  lock_reason: string | null;
  updated_at: Date;
}

describe.skipIf(DATABASE_URL === undefined || DATABASE_URL.length === 0)(
  'subscription ops script — service under a BYPASSRLS role',
  () => {
    let pool: Pool;
    let db: Kysely<DB>;

    async function row(tenantId: string): Promise<SubRow | undefined> {
      const res = await pool.query<SubRow>(
        `SELECT status, trial_ends_at, paid_until, locked_at, lock_reason, updated_at
           FROM tenant_subscriptions WHERE tenant_id = $1`,
        [tenantId],
      );
      return res.rows[0];
    }

    async function audit(tenantId: string, eventType: string): Promise<Array<Record<string, unknown>>> {
      const res = await pool.query<{ payload: Record<string, unknown> }>(
        'SELECT payload FROM audit_logs WHERE tenant_id = $1 AND event_type = $2 ORDER BY created_at',
        [tenantId, eventType],
      );
      return res.rows.map((r) => r.payload);
    }

    const run = (cmd: SubscriptionCommand) => runSubscriptionCommand(db, cmd, T_LIVE);

    /** Refused AND the row is byte-for-byte the same (nothing written). */
    async function expectRefusedUnchanged(tenantId: string, cmd: SubscriptionCommand, msg: string): Promise<void> {
      const before = await row(tenantId);
      const auditBefore = (await pool.query('SELECT count(*)::int AS n FROM audit_logs WHERE tenant_id = $1', [tenantId]))
        .rows[0] as { n: number };
      await expect(run(cmd)).rejects.toThrow(msg);
      expect(await row(tenantId)).toEqual(before);
      const auditAfter = (await pool.query('SELECT count(*)::int AS n FROM audit_logs WHERE tenant_id = $1', [tenantId]))
        .rows[0] as { n: number };
      expect(auditAfter.n).toBe(auditBefore.n);
    }

    beforeAll(async () => {
      pool = createPool({ connectionString: DATABASE_URL ?? '', max: 3 });
      db = createKysely(pool);
      for (const id of ALL) {
        await pool.query('INSERT INTO tenants (id, name, slug) VALUES ($1, $2, $2)', [id, `subops-${id.slice(0, 8)}`]);
        await pool.query('INSERT INTO tenant_settings (tenant_id, timezone) VALUES ($1, $2)', [id, TZ]);
      }
      const q = (text: string, values: unknown[]) => pool.query(text, values);
      await q(`INSERT INTO tenant_subscriptions (tenant_id, status) VALUES ($1, 'complimentary')`, [T_LIVE]);
      await q(
        `INSERT INTO tenant_subscriptions (tenant_id, status, trial_ends_at) VALUES ($1, 'trial', now() + interval '3 days')`,
        [T_TRIAL],
      );
      await q(
        `INSERT INTO tenant_subscriptions (tenant_id, status, trial_ends_at, locked_at, lock_reason)
         VALUES ($1, 'locked', now() - interval '2 days', now() - interval '1 day', 'trial_expired')`,
        [T_TLOCK],
      );
      for (const id of [T_PLOCK, T_PLOCK2]) {
        await q(
          `INSERT INTO tenant_subscriptions (tenant_id, status, paid_until, locked_at, lock_reason)
           VALUES ($1, 'locked', now() - interval '2 days', now() - interval '1 day', 'paid_period_expired')`,
          [id],
        );
      }
      await q(
        `INSERT INTO tenant_subscriptions (tenant_id, status, paid_until) VALUES ($1, 'active', now() + interval '10 days')`,
        [T_ACTIVE],
      );
      await q(
        `INSERT INTO tenant_subscriptions (tenant_id, status, trial_ends_at, locked_at, lock_reason)
         VALUES ($1, 'locked', now() - interval '2 days', now() - interval '1 day', 'trial_expired')`,
        [T_CLOSING],
      );
      await q(
        `INSERT INTO tenant_subscriptions (tenant_id, status, paid_until) VALUES ($1, 'active', now() + interval '10 days')`,
        [T_ONCE],
      );
    });

    afterAll(async () => {
      await pool.query('DELETE FROM audit_logs WHERE tenant_id = ANY($1::uuid[])', [ALL]);
      await pool.query('DELETE FROM tenant_settings WHERE tenant_id = ANY($1::uuid[])', [ALL]);
      await pool.query('DELETE FROM tenants WHERE id = ANY($1::uuid[])', [ALL]); // subscriptions cascade
      await db.destroy();
    });

    // ── K6.1: no reopening into the past ──────────────────────────────────

    it('unlock --to active with a PAST --until → refused, row unchanged (K6.1)', async () => {
      await expectRefusedUnchanged(
        T_PLOCK2,
        { mode: 'unlock', tenantId: T_PLOCK2, operator: 'ilhan', to: 'active', until: localDate(-1), dryRun: false },
        'geçmişte',
      );
      await expectRefusedUnchanged(
        T_PLOCK2,
        {
          mode: 'record-payment', tenantId: T_PLOCK2, operator: 'ilhan', until: localDate(-1),
          amountCents: 150000, method: 'transfer', reference: 'EFT-1', dryRun: false,
        },
        'geçmişte',
      );
    });

    it('unlock --to active with a future --until → active, lock cleared, audit `subscription.unlocked`', async () => {
      await run({ mode: 'unlock', tenantId: T_PLOCK2, operator: 'ilhan', to: 'active', until: localDate(7), dryRun: false });
      const r = await row(T_PLOCK2);
      expect(r).toMatchObject({ status: 'active', locked_at: null, lock_reason: null });
      expect(r?.paid_until?.getTime()).toBeGreaterThan(Date.now());
      expect(await audit(T_PLOCK2, 'subscription.unlocked')).toEqual([
        expect.objectContaining({ to: 'active', via: 'ops_script', operator: 'ilhan', trial_ends_at: null }),
      ]);
    });

    // ── ADR-065 K3.5: a business closed meanwhile stays closed ─────────────

    it.each<[string, SubscriptionCommand]>([
      [
        'record-payment',
        {
          mode: 'record-payment', tenantId: T_CLOSING, operator: 'ilhan', until: localDate(30),
          amountCents: 150000, method: 'transfer', reference: 'EFT-CLOSING', dryRun: false,
        },
      ],
      ['extend-trial', { mode: 'extend-trial', tenantId: T_CLOSING, operator: 'ilhan', days: 3, dryRun: false }],
      ['unlock', { mode: 'unlock', tenantId: T_CLOSING, operator: 'ilhan', to: 'trial', days: 3, dryRun: false }],
    ])('%s waiting for the row while the business is being closed → refused', async (_name, cmd) => {
      const before = await row(T_CLOSING);
      const closing = await pool.connect();
      try {
        await closing.query('BEGIN');
        const pid = (await closing.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
        await closing.query('SELECT 1 FROM tenant_subscriptions WHERE tenant_id = $1 FOR UPDATE', [T_CLOSING]);
        await closing.query('UPDATE tenants SET deleted_at = now() WHERE id = $1', [T_CLOSING]);
        const outcome = run(cmd).then(
          () => 'written',
          (err: Error) => err.message,
        );
        await vi.waitFor(
          async () => {
            const res = await pool.query(
              'SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))',
              [pid],
            );
            expect(res.rowCount).toBe(1);
          },
          { timeout: 4000, interval: 50 },
        );
        await closing.query('COMMIT');
        expect(await outcome).toContain('(silinmemiş) bir işletme yok');
        expect(await row(T_CLOSING)).toEqual(before);
      } finally {
        await closing.query('ROLLBACK');
        closing.release();
        await pool.query('UPDATE tenants SET deleted_at = NULL WHERE id = $1', [T_CLOSING]);
      }
    });

    // ── extend-trial ──────────────────────────────────────────────────────

    it('extend-trial on a running trial moves the end exactly N local days later', async () => {
      const before = (await row(T_TRIAL))?.trial_ends_at;
      await run({ mode: 'extend-trial', tenantId: T_TRIAL, operator: 'ilhan', days: 5, dryRun: false });
      const after = (await row(T_TRIAL))?.trial_ends_at;
      expect(after).toBeDefined();
      expect(before).toBeDefined();
      // N local days on a running trial ending at local midnight; Istanbul has no DST.
      const diffDays = ((after?.getTime() ?? 0) - (before?.getTime() ?? 0)) / 86_400_000;
      expect(diffDays).toBeGreaterThan(4);
      expect(diffDays).toBeLessThanOrEqual(6);
      expect(await audit(T_TRIAL, 'subscription.trial_extended')).toEqual([
        expect.objectContaining({ days: 5, via: 'ops_script', operator: 'ilhan' }),
      ]);
    });

    it('extend-trial on a trial_expired lock → trial again, lock cleared', async () => {
      await run({ mode: 'extend-trial', tenantId: T_TLOCK, operator: 'ilhan', days: 3, dryRun: false });
      const r = await row(T_TLOCK);
      expect(r).toMatchObject({ status: 'trial', locked_at: null, lock_reason: null });
      expect(r?.trial_ends_at?.getTime()).toBeGreaterThan(Date.now());
    });

    it('extend-trial on a PAID lock → refused (record-payment is the way), unchanged', async () => {
      await expectRefusedUnchanged(
        T_PLOCK,
        { mode: 'extend-trial', tenantId: T_PLOCK, operator: 'ilhan', days: 3, dryRun: false },
        'Deneme yalnız',
      );
    });

    // ── record-payment ────────────────────────────────────────────────────

    it('IBAN-shaped reference → refused, unchanged — also with dashes/dots between groups (K6.2)', async () => {
      for (const reference of [
        'tr330006100519786457841326',
        'TR33-0006-1005-1978-6457-8413-26',
        'DE89.3704.0044.0532.0130.00',
        'TR33/0006/1005/1978/6457/8413/26',
      ]) {
        await expectRefusedUnchanged(
          T_PLOCK,
          {
            mode: 'record-payment', tenantId: T_PLOCK, operator: 'ilhan', until: localDate(30),
            amountCents: 150000, method: 'transfer', reference, dryRun: false,
          },
          'IBAN',
        );
      }
    });

    it('ordinary receipt numbers are NOT mistaken for an IBAN', async () => {
      const { assertReference } = await import('../src/subscriptions/service.js');
      for (const ok of ['EFT-20261201-4471', 'FAST/202612011234567890', 'HVL#99812233', 'DK-2026-12-01:0042']) {
        expect(() => assertReference(ok)).not.toThrow();
      }
    });

    it('reference with spaces / a name / non-ASCII digits → refused, unchanged (K6.2)', async () => {
      for (const reference of ['TR33 0006 1005 1978 6457 8413 26', 'Ahmet Yılmaz havale', '１２３４５']) {
        await expectRefusedUnchanged(
          T_PLOCK,
          {
            mode: 'record-payment', tenantId: T_PLOCK, operator: 'ilhan', until: localDate(30),
            amountCents: 150000, method: 'transfer', reference, dryRun: false,
          },
          '--reference zorunlu',
        );
      }
    });

    it('N-76: one bank receipt is recorded once, for one business', async () => {
      const reference = `EFT-${randomUUID().slice(0, 8)}`;
      const pay = (tenantId: string, days: number, ref: string): SubscriptionCommand => ({
        mode: 'record-payment', tenantId, operator: 'ilhan', until: localDate(days),
        amountCents: 150000, method: 'transfer', reference: ref, dryRun: false,
      });
      await run(pay(T_ONCE, 30, reference));
      // Two commands at the same moment for two businesses: only one may win.
      const race = `EFT-${randomUUID().slice(0, 8)}`;
      const both = await Promise.allSettled([run(pay(T_ONCE, 40, race)), run(pay(T_ACTIVE, 40, race))]);
      expect(both.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
      await expectRefusedUnchanged(T_ONCE, pay(T_ONCE, 60, reference), 'aynı ödeme iki kez yazılmaz');
      await expectRefusedUnchanged(
        T_PLOCK2,
        pay(T_PLOCK2, 30, reference.toLowerCase()),
        'aynı ödeme iki kez yazılmaz',
      );
    });

    it('--until more than 400 days ahead (2072 for 2027) → refused, unchanged', async () => {
      await expectRefusedUnchanged(
        T_PLOCK,
        {
          mode: 'record-payment', tenantId: T_PLOCK, operator: 'ilhan', until: localDate(401),
          amountCents: 150000, method: 'transfer', reference: 'EFT-9', dryRun: false,
        },
        'en çok 400 gün',
      );
      await expectRefusedUnchanged(
        T_PLOCK,
        { mode: 'unlock', tenantId: T_PLOCK, operator: 'ilhan', to: 'active', until: '2072-01-31', dryRun: false },
        'en çok 400 gün',
      );
    });

    it('--dry-run really rolls back (no row change, no audit)', async () => {
      const result = await run({
        mode: 'record-payment', tenantId: T_PLOCK, operator: 'ilhan', until: localDate(30),
        amountCents: 150000, method: 'transfer', reference: 'EFT-DRY', dryRun: true,
      });
      expect(result).toMatchObject({ statusBefore: 'locked' });
      expect((await row(T_PLOCK))?.status).toBe('locked');
      expect(await audit(T_PLOCK, 'subscription.payment_recorded')).toEqual([]);
    });

    it('record-payment on a paid lock → active + unlocked in one step; audit carries integer kuruş + reference', async () => {
      await run({
        mode: 'record-payment', tenantId: T_PLOCK, operator: 'ilhan', until: localDate(30),
        amountCents: 150000, method: 'transfer', reference: RECEIPT, dryRun: false,
      });
      expect(await row(T_PLOCK)).toMatchObject({ status: 'active', locked_at: null, lock_reason: null });
      const [payload] = await audit(T_PLOCK, 'subscription.payment_recorded');
      expect(payload).toMatchObject({
        amount_cents: 150000,
        method: 'transfer',
        reference: RECEIPT,
        via: 'ops_script',
        operator: 'ilhan',
      });
      expect(Number.isInteger(payload?.['amount_cents'])).toBe(true);
    });

    it('record-payment that would SHORTEN an active period → refused, unchanged', async () => {
      await expectRefusedUnchanged(
        T_ACTIVE,
        {
          mode: 'record-payment', tenantId: T_ACTIVE, operator: 'ilhan', until: localDate(2),
          amountCents: 150000, method: 'transfer', reference: 'EFT-2', dryRun: false,
        },
        'kısaltılamaz',
      );
    });

    // ── K6.3 live-tenant barrier ──────────────────────────────────────────

    it('TENANT_ID: every mode that leaves complimentary is refused, row stays complimentary (K6.3)', async () => {
      const cmds: SubscriptionCommand[] = [
        {
          mode: 'record-payment', tenantId: T_LIVE, operator: 'ilhan', until: localDate(30),
          amountCents: 150000, method: 'transfer', reference: 'EFT-L', dryRun: false,
        },
        { mode: 'extend-trial', tenantId: T_LIVE, operator: 'ilhan', days: 3, dryRun: false },
        { mode: 'unlock', tenantId: T_LIVE, operator: 'ilhan', to: 'trial', days: 3, dryRun: false },
      ];
      for (const cmd of cmds) await expectRefusedUnchanged(T_LIVE, cmd, 'canlı işletme');
      // Any uuid spelling of TENANT_ID still hits the barrier.
      const odd = `{${T_LIVE.toUpperCase().replace(/-/g, '')}}`;
      await expect(
        runSubscriptionCommand(
          db,
          { mode: 'extend-trial', tenantId: T_LIVE, operator: 'ilhan', days: 3, dryRun: false },
          odd,
        ),
      ).rejects.toThrow('canlı işletme');
      expect((await row(T_LIVE))?.status).toBe('complimentary');
    });

    // ── set-complimentary + operator ──────────────────────────────────────

    it('set-complimentary: enum reason only; creates a missing row; switches an active one', async () => {
      await expectRefusedUnchanged(
        T_ACTIVE,
        { mode: 'set-complimentary', tenantId: T_ACTIVE, operator: 'ilhan', reason: 'eski dost', dryRun: false },
        '--reason',
      );
      await run({ mode: 'set-complimentary', tenantId: T_NO_ROW, operator: 'ilhan', reason: 'demo', dryRun: false });
      expect((await row(T_NO_ROW))?.status).toBe('complimentary');
      expect(await audit(T_NO_ROW, 'subscription.created')).toEqual([
        expect.objectContaining({ status: 'complimentary', via: 'ops_script' }),
      ]);
      await run({
        mode: 'set-complimentary', tenantId: T_ACTIVE, operator: 'ilhan', reason: 'reference_customer', dryRun: false,
      });
      expect(await row(T_ACTIVE)).toMatchObject({ status: 'complimentary', paid_until: null });
      expect(await audit(T_ACTIVE, 'subscription.complimentary_set')).toEqual([
        expect.objectContaining({ status_before: 'active', reason_code: 'reference_customer' }),
      ]);
    });

    it('operator must be a handle, not a full name (K7)', async () => {
      await expectRefusedUnchanged(
        T_TRIAL,
        { mode: 'extend-trial', tenantId: T_TRIAL, operator: 'İlhan Avcı', days: 1, dryRun: false },
        '--operator',
      );
    });

    it('status is read-only', async () => {
      const before = await row(T_TRIAL);
      const view = await run({ mode: 'status', tenantId: T_TRIAL });
      expect(view).toMatchObject({ tenantId: T_TRIAL, liveTenant: false, row: { status: 'trial' } });
      expect(await row(T_TRIAL)).toEqual(before);
    });
  },
);

describe.skipIf(DATABASE_URL === undefined || DATABASE_URL.length === 0)(
  'subscription CLI preflight (spawned)',
  { timeout: 60_000 },
  () => {
    const require = createRequire(import.meta.url);
    const TSX_CLI = require.resolve('tsx/cli');
    const SCRIPT = fileURLToPath(new URL('./subscription.ts', import.meta.url));
    const T = randomUUID();

    function runCli(env: Record<string, string>, args: readonly string[]) {
      const baseEnv: Record<string, string> = {};
      for (const key of ['PATH', 'Path', 'SystemRoot', 'TEMP', 'TMP', 'HOME', 'USERPROFILE']) {
        const value = process.env[key];
        if (value !== undefined) baseEnv[key] = value;
      }
      return spawnSync(process.execPath, [TSX_CLI, SCRIPT, ...args], {
        env: { ...baseEnv, ...env },
        encoding: 'utf8',
        timeout: 30_000,
      });
    }
    const ARGS = ['extend-trial', '--tenant-id', T, '--operator', 'ilhan', '--days', '3'];

    it('no MIGRATOR_DATABASE_URL → refused before connecting', () => {
      const r = runCli({ DATABASE_URL: DATABASE_URL ?? '' }, ARGS);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('MIGRATOR_DATABASE_URL tanımlı değil');
    });

    it('app_tenant role → refused by the BYPASSRLS preflight', () => {
      const url = new URL(DATABASE_URL ?? '');
      url.searchParams.set('options', '-c role=app_tenant');
      const r = runCli({ MIGRATOR_DATABASE_URL: url.toString(), TENANT_ID: T }, ARGS);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('BYPASSRLS değil');
    });

    it('missing / unknown TENANT_ID → refused (the K6.3 barrier needs it)', () => {
      const missing = runCli({ MIGRATOR_DATABASE_URL: DATABASE_URL ?? '' }, ARGS);
      expect(missing.status).toBe(1);
      expect(missing.stderr).toContain('TENANT_ID');
      const unknown = runCli({ MIGRATOR_DATABASE_URL: DATABASE_URL ?? '', TENANT_ID: randomUUID() }, ARGS);
      expect(unknown.status).toBe(1);
      expect(unknown.stderr).toContain('hiçbir işletmeyi göstermiyor');
    });
  },
);

// Keeps the app-tenant helper import honest: app_tenant cannot write the table at all.
describe.skipIf(DATABASE_URL === undefined || DATABASE_URL.length === 0)('app_tenant cannot bypass the script', () => {
  it('direct UPDATE on tenant_subscriptions → 42501', async () => {
    const appPool = createAppTenantPool(DATABASE_URL ?? '');
    try {
      await expect(appPool.query(`UPDATE tenant_subscriptions SET status = 'active'`)).rejects.toMatchObject({
        code: '42501',
      });
    } finally {
      await appPool.end();
    }
  });
});
