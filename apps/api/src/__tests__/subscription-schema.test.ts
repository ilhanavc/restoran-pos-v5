/**
 * ADR-053 PR-1 — `tenant_subscriptions` + `lock_subscription()` (mig 075)
 * under the REAL roles ([[feedback_rls_test_harness_app_tenant_role]]):
 *   fixture = superuser pool · app = `app_tenant` · cron = `cron_purger`.
 *
 * PR table row 1 list: app_tenant INSERT/UPDATE/DELETE → 42501 · app_tenant
 * calling lock_subscription → 42501 · cron_purger ANY direct UPDATE (incl.
 * `status = 'complimentary'`) → 42501 · function on complimentary / locked /
 * not-due row → locked = false, row unchanged · proconfig pinned ·
 * `subscription.payment_recorded` audit row: app_tenant UPDATE and DELETE →
 * 0 rows + content unchanged · after backfill every tenant has a row.
 * Plus the function's lock / defer / forced / outside-quiet-hours branches and
 * its `subscription.locked` payload against the allow-list (K7).
 *
 * Quiet hours are evaluated in the tenant's zone at the DB's `now()`, which a
 * test cannot move — so each tenant gets an `Etc/GMT±N` zone whose CURRENT
 * local hour is 5 (inside 04:00–06:59 with ≥ 1 h margin) or 12 (outside).
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql, type Kysely } from 'kysely';
import type { Pool } from 'pg';
import { createPool, createKysely, withTenant, type DB } from '@restoran-pos/db';
import { ALLOWED_KEYS } from '@restoran-pos/shared-domain';
import { createAppTenantPool } from './helpers/appTenantPool';
import { createCronPurgerPool } from './helpers/cronPurgerPool';

const DB_URL = process.env['DATABASE_URL'];
const MIGRATION_075 = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  '..',
  'packages',
  'db',
  'migrations',
  '075_create_tenant_subscriptions.sql',
);

const T_COMP = randomUUID();
const T_LOCKED = randomUUID();
const T_NOT_DUE = randomUUID();
const T_DUE = randomUUID();
const T_DEFER = randomUUID();
const T_FORCED = randomUUID();
const T_OUTSIDE = randomUUID();
const T_PAY = randomUUID();
const T_OWNER = randomUUID();
const ALL = [T_COMP, T_LOCKED, T_NOT_DUE, T_DUE, T_DEFER, T_FORCED, T_OUTSIDE, T_PAY, T_OWNER];

interface Ctx {
  pool: Pool;
  db: Kysely<DB>;
  appPool: Pool;
  appDb: Kysely<DB>;
  cronPool: Pool;
}
const ctx: Partial<Ctx> = {};

function must<K extends keyof Ctx>(key: K): Ctx[K] {
  const value = ctx[key];
  if (value === undefined) throw new Error(`${key} not initialised`);
  return value;
}

/** Resolves to the pg error code of a rejected query (fails the test if it resolves). */
async function pgCode(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (err) {
    if (err instanceof Error && 'code' in err && typeof err.code === 'string') return err.code;
    throw err;
  }
  throw new Error('query unexpectedly succeeded');
}

interface SubRow {
  tenant_id: string;
  status: string;
  trial_ends_at: Date | null;
  paid_until: Date | null;
  locked_at: Date | null;
  lock_reason: string | null;
  updated_at: Date;
}

async function subRow(tenantId: string): Promise<SubRow | undefined> {
  const res = await must('pool').query<SubRow>(
    `SELECT tenant_id, status, trial_ends_at, paid_until, locked_at, lock_reason, updated_at
       FROM tenant_subscriptions WHERE tenant_id = $1`,
    [tenantId],
  );
  return res.rows[0];
}

interface LockResult {
  locked: boolean;
  forced: boolean;
  open_order_count: number | null;
}

async function lockAsCron(tenantId: string): Promise<LockResult> {
  const res = await must('cronPool').query<LockResult>(
    'SELECT * FROM lock_subscription($1::uuid)',
    [tenantId],
  );
  const row = res.rows[0];
  if (row === undefined) throw new Error('lock_subscription returned no row');
  return row;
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

let orderNo = 1000;
async function insertOrder(tenantId: string, status: string): Promise<void> {
  orderNo += 1;
  await must('pool').query(
    `INSERT INTO orders (id, tenant_id, order_no, store_date, status)
     VALUES ($1, $2, $3, CURRENT_DATE, $4::order_status)`,
    [randomUUID(), tenantId, orderNo, status],
  );
}

async function subscriptionAuditRows(
  tenantId: string,
  eventType: string,
): Promise<Array<{ payload: Record<string, unknown>; actor_user_id: string | null }>> {
  const res = await must('pool').query<{ payload: Record<string, unknown>; actor_user_id: string | null }>(
    'SELECT payload, actor_user_id FROM audit_logs WHERE tenant_id = $1 AND event_type = $2',
    [tenantId, eventType],
  );
  return res.rows;
}

interface BackfillProbe {
  missing: number | undefined;
  fresh: string | undefined;
  lockedBefore: string | undefined;
  lockedAfter: string | undefined;
  audit: Array<{ payload: Record<string, unknown>; actor_user_id: string | null }>;
  lockedAudit: number | undefined;
}

class RollbackSignal extends Error {
  constructor(readonly result: BackfillProbe) {
    super('backfill probe rollback');
  }
}

describe.skipIf(DB_URL === undefined || DB_URL.length === 0)(
  'ADR-053 PR-1 — tenant_subscriptions + lock_subscription() (mig 075)',
  () => {
    beforeAll(async () => {
      ctx.pool = createPool({ connectionString: DB_URL ?? '', max: 3 });
      ctx.db = createKysely(ctx.pool);
      ctx.appPool = createAppTenantPool(DB_URL ?? '');
      ctx.appDb = createKysely(ctx.appPool);
      ctx.cronPool = createCronPurgerPool(DB_URL ?? '');

      const quiet = await zoneWithLocalHour(5);
      const outside = await zoneWithLocalHour(12);
      for (const id of ALL) {
        await ctx.db
          .insertInto('tenants')
          .values({ id, name: `sub-${id.slice(0, 8)}`, slug: `sub-${id.slice(0, 8)}` })
          .execute();
        await ctx.pool.query('INSERT INTO tenant_settings (tenant_id, timezone) VALUES ($1, $2)', [
          id,
          id === T_OUTSIDE ? outside : quiet,
        ]);
      }
      const q = (text: string, values: unknown[]) => must('pool').query(text, values);
      await q(`INSERT INTO tenant_subscriptions (tenant_id, status) VALUES ($1, 'complimentary')`, [T_COMP]);
      await q(
        `INSERT INTO tenant_subscriptions (tenant_id, status, trial_ends_at, locked_at, lock_reason)
         VALUES ($1, 'locked', now() - interval '3 days', now() - interval '2 days', 'trial_expired')`,
        [T_LOCKED],
      );
      await q(
        `INSERT INTO tenant_subscriptions (tenant_id, status, trial_ends_at) VALUES ($1, 'trial', now() + interval '5 days')`,
        [T_NOT_DUE],
      );
      for (const id of [T_DUE, T_DEFER, T_OUTSIDE, T_OWNER]) {
        await q(
          `INSERT INTO tenant_subscriptions (tenant_id, status, trial_ends_at) VALUES ($1, 'trial', now() - interval '1 hour')`,
          [id],
        );
      }
      await q(
        `INSERT INTO tenant_subscriptions (tenant_id, status, paid_until) VALUES ($1, 'active', now() - interval '25 hours')`,
        [T_FORCED],
      );
      await q(`INSERT INTO tenant_subscriptions (tenant_id, status) VALUES ($1, 'complimentary')`, [T_PAY]);

      // Terminal orders never count (SF4); one open order defers / forces.
      for (const status of ['paid', 'cancelled', 'void', 'merged']) await insertOrder(T_DUE, status);
      await insertOrder(T_DEFER, 'billed');
      await insertOrder(T_FORCED, 'sent_to_kitchen');
    });

    afterAll(async () => {
      if (ctx.pool !== undefined) {
        await ctx.pool.query('DELETE FROM orders WHERE tenant_id = ANY($1::uuid[])', [ALL]);
        await ctx.pool.query('DELETE FROM audit_logs WHERE tenant_id = ANY($1::uuid[])', [ALL]);
        await ctx.pool.query('DELETE FROM tenant_settings WHERE tenant_id = ANY($1::uuid[])', [ALL]);
        // tenant_subscriptions goes with ON DELETE CASCADE.
        await ctx.pool.query('DELETE FROM tenants WHERE id = ANY($1::uuid[])', [ALL]);
      }
      await ctx.appDb?.destroy();
      await ctx.cronPool?.end();
      await ctx.db?.destroy();
    });

    describe('app_tenant: SELECT only', () => {
      it('connection really runs as app_tenant and reads every tenant row (RLS-free)', async () => {
        const who = await must('appPool').query<{ u: string }>('SELECT current_user AS u');
        expect(who.rows[0]?.u).toBe('app_tenant');
        const res = await must('appPool').query<{ n: number }>(
          'SELECT count(*)::int AS n FROM tenant_subscriptions WHERE tenant_id = ANY($1::uuid[])',
          [ALL],
        );
        expect(res.rows[0]?.n).toBe(ALL.length);
      });

      it('INSERT / UPDATE / DELETE / TRUNCATE → 42501', async () => {
        const app = must('appPool');
        expect(
          await pgCode(() =>
            app.query(`INSERT INTO tenant_subscriptions (tenant_id, status) VALUES ($1, 'complimentary')`, [
              randomUUID(),
            ]),
          ),
        ).toBe('42501');
        expect(
          await pgCode(() =>
            app.query(`UPDATE tenant_subscriptions SET status = 'complimentary' WHERE tenant_id = $1`, [T_NOT_DUE]),
          ),
        ).toBe('42501');
        expect(await pgCode(() => app.query('DELETE FROM tenant_subscriptions WHERE tenant_id = $1', [T_LOCKED]))).toBe(
          '42501',
        );
        expect(await pgCode(() => app.query('TRUNCATE tenant_subscriptions'))).toBe('42501');
        expect((await subRow(T_LOCKED))?.status).toBe('locked');
        expect((await subRow(T_NOT_DUE))?.status).toBe('trial');
      });

      it('calling lock_subscription() → 42501 (no EXECUTE)', async () => {
        expect(
          await pgCode(() => must('appPool').query('SELECT * FROM lock_subscription($1::uuid)', [T_DUE])),
        ).toBe('42501');
        expect((await subRow(T_DUE))?.status).toBe('trial');
      });
    });

    describe('cron_purger: SELECT + lock_subscription() only, no direct write', () => {
      it('connection runs as cron_purger and can list candidates', async () => {
        const who = await must('cronPool').query<{ u: string }>('SELECT current_user AS u');
        expect(who.rows[0]?.u).toBe('cron_purger');
        const res = await must('cronPool').query<{ tenant_id: string }>(
          `SELECT tenant_id FROM tenant_subscriptions WHERE tenant_id = ANY($1::uuid[]) AND status = 'trial'`,
          [ALL],
        );
        expect(res.rows.map((r) => r.tenant_id).sort()).toEqual([T_NOT_DUE, T_DUE, T_DEFER, T_OUTSIDE, T_OWNER].sort());
      });

      // Target rows are chosen so the UPDATE would PASS every CHECK if the grant
      // existed — a red run then means "permission leaked", not "CHECK caught it".
      it.each([
        ["status = 'complimentary'", T_NOT_DUE],
        [
          "status = 'active', paid_until = now() + interval '1 year', locked_at = NULL, lock_reason = NULL",
          T_LOCKED,
        ],
        ["status = 'locked', locked_at = now(), lock_reason = 'trial_expired'", T_DUE],
        ["trial_ends_at = now() + interval '30 days'", T_DUE],
        ["lock_reason = 'paid_period_expired'", T_LOCKED],
      ])('direct UPDATE SET %s → 42501', async (setClause, tenantId) => {
        const before = await subRow(tenantId);
        expect(
          await pgCode(() =>
            must('cronPool').query(`UPDATE tenant_subscriptions SET ${setClause} WHERE tenant_id = $1`, [tenantId]),
          ),
        ).toBe('42501');
        expect(await subRow(tenantId)).toEqual(before);
      });

      it('INSERT / DELETE → 42501', async () => {
        const cron = must('cronPool');
        expect(
          await pgCode(() =>
            cron.query(`INSERT INTO tenant_subscriptions (tenant_id, status) VALUES ($1, 'complimentary')`, [
              randomUUID(),
            ]),
          ),
        ).toBe('42501');
        expect(await pgCode(() => cron.query('DELETE FROM tenant_subscriptions WHERE tenant_id = $1', [T_LOCKED]))).toBe(
          '42501',
        );
      });
    });

    describe('lock_subscription() decisions (as cron_purger)', () => {
      it.each([
        ['complimentary', T_COMP],
        ['locked', T_LOCKED],
        ['trial, not due yet', T_NOT_DUE],
        ['due but outside local quiet hours', T_OUTSIDE],
        ['tenant without a subscription row', randomUUID()],
      ])('%s → locked = false, row unchanged, no audit', async (_label, tenantId) => {
        const before = await subRow(tenantId);
        expect(await lockAsCron(tenantId)).toEqual({ locked: false, forced: false, open_order_count: null });
        expect(await subRow(tenantId)).toEqual(before);
        expect(await subscriptionAuditRows(tenantId, 'subscription.locked')).toEqual([]);
      });

      it('due, quiet hour, only terminal orders → locks + subscription.locked in the same call; payload = allow-list', async () => {
        expect(await lockAsCron(T_DUE)).toEqual({ locked: true, forced: false, open_order_count: 0 });
        const row = await subRow(T_DUE);
        expect(row).toMatchObject({ status: 'locked', lock_reason: 'trial_expired' });
        expect(row?.locked_at).toBeInstanceOf(Date);

        const audit = await subscriptionAuditRows(T_DUE, 'subscription.locked');
        expect(audit).toHaveLength(1);
        expect(audit[0]?.actor_user_id).toBeNull();
        expect(Object.keys(audit[0]?.payload ?? {}).sort()).toEqual([...ALLOWED_KEYS['subscription.locked']].sort());
        expect(audit[0]?.payload).toMatchObject({ reason: 'trial_expired', forced: false, open_order_count: 0 });
        expect(new Date(String(audit[0]?.payload['due_at'])).getTime()).toBe(row?.trial_ends_at?.getTime());
      });

      it('idempotent: a second call does not lock again and writes no second audit row', async () => {
        const before = await subRow(T_DUE);
        expect(await lockAsCron(T_DUE)).toEqual({ locked: false, forced: false, open_order_count: null });
        expect(await subRow(T_DUE)).toEqual(before);
        expect(await subscriptionAuditRows(T_DUE, 'subscription.locked')).toHaveLength(1);
      });

      it('S1: a non-terminal order within due + 24 h defers (locked = false, count returned, row unchanged)', async () => {
        const before = await subRow(T_DEFER);
        expect(await lockAsCron(T_DEFER)).toEqual({ locked: false, forced: false, open_order_count: 1 });
        expect(await subRow(T_DEFER)).toEqual(before);
        expect(await subscriptionAuditRows(T_DEFER, 'subscription.locked')).toEqual([]);
      });

      it('S1: past due + 24 h the open order no longer defers → forced lock (active → paid_period_expired)', async () => {
        expect(await lockAsCron(T_FORCED)).toEqual({ locked: true, forced: true, open_order_count: 1 });
        expect(await subRow(T_FORCED)).toMatchObject({ status: 'locked', lock_reason: 'paid_period_expired' });
        const audit = await subscriptionAuditRows(T_FORCED, 'subscription.locked');
        expect(audit[0]?.payload).toMatchObject({ reason: 'paid_period_expired', forced: true, open_order_count: 1 });
      });

      it('refuses to run (no silent zero count) when its owner cannot bypass RLS', async () => {
        const before = await subRow(T_OWNER);
        const err = await must('db')
          .transaction()
          .execute(async (trx) => {
            await sql`ALTER FUNCTION public.lock_subscription(uuid) OWNER TO app_admin`.execute(trx);
            await sql`SET LOCAL ROLE cron_purger`.execute(trx);
            await sql`SELECT * FROM lock_subscription(${T_OWNER}::uuid)`.execute(trx);
          })
          .then(
            () => null,
            (e: unknown) => e,
          );
        expect(err).toBeInstanceOf(Error);
        expect(String(err)).toMatch(/RLS'i aşamıyor/);
        expect(await subRow(T_OWNER)).toEqual(before);
      });
    });

    describe('catalog facts', () => {
      it('SECURITY DEFINER, search_path pinned with pg_temp LAST, owner bypasses RLS and is no app role', async () => {
        const res = await must('pool').query<{
          prosecdef: boolean;
          proconfig: string[] | null;
          owner: string;
          owner_bypasses: boolean;
        }>(
          `SELECT p.prosecdef, p.proconfig, o.rolname AS owner, (o.rolbypassrls OR o.rolsuper) AS owner_bypasses
             FROM pg_proc p JOIN pg_roles o ON o.oid = p.proowner
            WHERE p.oid = 'public.lock_subscription(uuid)'::regprocedure`,
        );
        const fn = res.rows[0];
        expect(fn?.prosecdef).toBe(true);
        expect(fn?.proconfig).toEqual(['search_path=pg_catalog, public, pg_temp']);
        expect(fn?.owner_bypasses).toBe(true);
        expect(['app_tenant', 'cron_purger', 'app_admin']).not.toContain(fn?.owner);
      });

      it('table is RLS-free by design (pre-context platform table)', async () => {
        const res = await must('pool').query<{ relrowsecurity: boolean }>(
          `SELECT relrowsecurity FROM pg_class WHERE oid = 'public.tenant_subscriptions'::regclass`,
        );
        expect(res.rows[0]?.relrowsecurity).toBe(false);
      });
    });

    describe('K7 / SF5: subscription.payment_recorded is not changeable by app_tenant', () => {
      const AUDIT_ID = randomUUID();
      const PAYLOAD = {
        amount_cents: 150000,
        method: 'transfer',
        reference: 'DEKONT-42',
        paid_until_before: null,
        paid_until_after: '2027-01-31T21:00:00.000Z',
        via: 'ops_script',
        operator: 'test',
      };

      beforeAll(async () => {
        await must('pool').query(
          `INSERT INTO audit_logs (id, tenant_id, actor_user_id, event_type, entity_type, entity_id, payload)
           VALUES ($1, $2, NULL, 'subscription.payment_recorded', 'tenant_subscription', $2, $3::jsonb)`,
          [AUDIT_ID, T_PAY, JSON.stringify(PAYLOAD)],
        );
      });

      async function auditPayload(): Promise<unknown> {
        const res = await must('pool').query<{ payload: unknown }>('SELECT payload FROM audit_logs WHERE id = $1', [
          AUDIT_ID,
        ]);
        return res.rows[0]?.payload;
      }

      it('payload keys are inside the allow-list', () => {
        for (const key of Object.keys(PAYLOAD)) {
          expect(ALLOWED_KEYS['subscription.payment_recorded']).toContain(key);
        }
      });

      it('UPDATE and DELETE in the own tenant context → 0 rows, content unchanged', async () => {
        const affected = await withTenant(must('appDb'), T_PAY, async (trx) => {
          const who = await sql<{ u: string }>`SELECT current_user AS u`.execute(trx);
          expect(who.rows[0]?.u).toBe('app_tenant');
          const visible = await sql<{ id: string }>`SELECT id FROM audit_logs WHERE id = ${AUDIT_ID}::uuid`.execute(trx);
          expect(visible.rows).toHaveLength(1); // the row IS visible — 0 below is not a visibility artefact
          const upd = await sql`UPDATE audit_logs SET payload = '{"amount_cents": 1}'::jsonb WHERE id = ${AUDIT_ID}::uuid`.execute(trx);
          const del = await sql`DELETE FROM audit_logs WHERE id = ${AUDIT_ID}::uuid`.execute(trx);
          return { upd: Number(upd.numAffectedRows ?? -1n), del: Number(del.numAffectedRows ?? -1n) };
        });
        expect(affected).toEqual({ upd: 0, del: 0 });
        expect(await auditPayload()).toEqual(PAYLOAD);
      });

      it('UPDATE and DELETE without a tenant context → 0 rows, content unchanged', async () => {
        const app = must('appPool');
        const upd = await app.query(`UPDATE audit_logs SET payload = '{}'::jsonb WHERE id = $1`, [AUDIT_ID]);
        const del = await app.query('DELETE FROM audit_logs WHERE id = $1', [AUDIT_ID]);
        expect([upd.rowCount, del.rowCount]).toEqual([0, 0]);
        expect(await auditPayload()).toEqual(PAYLOAD);
      });
    });

    describe('backfill (mig 075, S4): every tenant gets a complimentary row + subscription.created', () => {
      /** The backfill statement, extracted verbatim from the migration. */
      function backfillSql(): string {
        const match = /^WITH inserted AS \([\s\S]*?FROM inserted i;/m.exec(readFileSync(MIGRATION_075, 'utf8'));
        if (match === null) throw new Error('backfill statement not found in migration 075');
        return match[0];
      }

      it('re-running it on a tenant without a row: row + audit appear, existing rows untouched; then no tenant lacks a row', async () => {
        const fresh = randomUUID();
        const result = await must('db')
          .transaction()
          .setIsolationLevel('repeatable read')
          .execute(async (trx) => {
            await trx
              .insertInto('tenants')
              .values({ id: fresh, name: `sub-bf-${fresh.slice(0, 8)}`, slug: `sub-bf-${fresh.slice(0, 8)}` })
              .execute();
            const lockedBefore = await sql<{ status: string }>`SELECT status FROM tenant_subscriptions WHERE tenant_id = ${T_LOCKED}::uuid`.execute(trx);
            await sql.raw(backfillSql()).execute(trx);
            const missing = await sql<{ n: number }>`
              SELECT count(*)::int AS n FROM tenants t
               WHERE NOT EXISTS (SELECT 1 FROM tenant_subscriptions s WHERE s.tenant_id = t.id)`.execute(trx);
            const freshRow = await sql<{ status: string }>`SELECT status FROM tenant_subscriptions WHERE tenant_id = ${fresh}::uuid`.execute(trx);
            const lockedAfter = await sql<{ status: string }>`SELECT status FROM tenant_subscriptions WHERE tenant_id = ${T_LOCKED}::uuid`.execute(trx);
            const audit = await sql<{ payload: Record<string, unknown>; actor_user_id: string | null }>`
              SELECT payload, actor_user_id FROM audit_logs
               WHERE tenant_id = ${fresh}::uuid AND event_type = 'subscription.created'`.execute(trx);
            const lockedAudit = await sql<{ n: number }>`
              SELECT count(*)::int AS n FROM audit_logs
               WHERE tenant_id = ${T_LOCKED}::uuid AND event_type = 'subscription.created'`.execute(trx);
            // Always roll back: the probe must leave no tenant / audit row behind.
            throw new RollbackSignal({
              missing: missing.rows[0]?.n,
              fresh: freshRow.rows[0]?.status,
              lockedBefore: lockedBefore.rows[0]?.status,
              lockedAfter: lockedAfter.rows[0]?.status,
              audit: audit.rows,
              lockedAudit: lockedAudit.rows[0]?.n,
            });
          })
          .then(
            () => {
              throw new Error('transaction unexpectedly committed');
            },
            (e: unknown) => {
              if (e instanceof RollbackSignal) return e.result;
              throw e;
            },
          );
        expect(result.missing).toBe(0);
        expect(result.fresh).toBe('complimentary');
        expect(result.lockedAfter).toBe(result.lockedBefore); // ON CONFLICT DO NOTHING
        expect(result.lockedAudit).toBe(0);
        expect(result.audit).toEqual([{ payload: { status: 'complimentary', via: 'migration' }, actor_user_id: null }]);
        for (const key of Object.keys(result.audit[0]?.payload ?? {})) {
          expect(ALLOWED_KEYS['subscription.created']).toContain(key);
        }
        // Rolled back: the probe tenant is gone.
        const gone = await must('pool').query('SELECT 1 FROM tenants WHERE id = $1', [fresh]);
        expect(gone.rowCount).toBe(0);
      });
    });
  },
);
