/**
 * ADR-065 PR-1 — platform admin schema (mig 087) under the REAL roles
 * ([[feedback_rls_test_harness_app_tenant_role]]):
 *   fixture = superuser · screen = `app_platform` · app = `app_tenant` · cron = `cron_purger`.
 *
 * The functions are called directly, without service.ts: what the database
 * refuses by itself is the subject. Concurrency needs committed rows, so the
 * fixtures are committed and removed in `afterAll`.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool, PoolClient, QueryResultRow } from 'pg';
import { createPool } from '@restoran-pos/db';
import { ALLOWED_KEYS } from '@restoran-pos/shared-domain';
import { createAppPlatformPool } from './helpers/appPlatformPool';
import { createAppTenantPool } from './helpers/appTenantPool';
import { createCronPurgerPool } from './helpers/cronPurgerPool';

const DB_URL = process.env['DATABASE_URL'];
const DAY = 86_400_000;
const TABLES = ['platform_operators', 'platform_sessions', 'platform_events', 'platform_sign_in_failures'] as const;
const APP_ROLES = ['app_tenant', 'app_admin', 'app_signup', 'cron_purger', 'ops_readonly', 'app_platform'] as const;
// A syntactically valid bcrypt hash; never verified here.
const BCRYPT = `$2b$12$${'a'.repeat(22)}${'b'.repeat(31)}`;
const TOTP_ENC = 'v1.'.padEnd(48, 'x');

interface Ctx {
  pool: Pool;
  platform: Pool;
  app: Pool;
  cron: Pool;
}
const ctx: Partial<Ctx> = {};
const tenantIds: string[] = [];
const operatorIds: string[] = [];

function must<K extends keyof Ctx>(key: K): Ctx[K] {
  const value = ctx[key];
  if (value === undefined) throw new Error(`${key} not initialised`);
  return value;
}

const hex64 = (): string => randomBytes(32).toString('hex');
const inDays = (days: number): Date => new Date(Date.now() + days * DAY);
const currentStep = (): number => Math.floor(Date.now() / 30_000);

async function rows<R extends QueryResultRow>(db: Pool | PoolClient, text: string, values: unknown[] = []): Promise<R[]> {
  return (await db.query<R>(text, values)).rows;
}

async function one<R extends QueryResultRow>(db: Pool | PoolClient, text: string, values: unknown[] = []): Promise<R> {
  const [row] = await rows<R>(db, text, values);
  if (row === undefined) throw new Error('query returned no row');
  return row;
}

/** `CODE message` of a rejected query (fails the test if it resolves). */
async function pgError(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (err) {
    if (err instanceof Error && 'code' in err && typeof err.code === 'string') return `${err.code} ${err.message}`;
    throw err;
  }
  throw new Error('query unexpectedly succeeded');
}

/** Runs `body` on a superuser client in a transaction that is always rolled back. */
async function rolledBack(body: (client: PoolClient) => Promise<void>): Promise<void> {
  const client = await must('pool').connect();
  try {
    await client.query('BEGIN');
    await body(client);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
}

/** Waits until a statement containing `needle` is really waiting for a lock. */
async function untilBlocked(needle: string): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    const { n } = await one<{ n: number }>(
      must('pool'),
      `SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE $1 AND pid <> pg_backend_pid()`,
      [`%${needle}%`],
    );
    if (n > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`no statement is blocked on: ${needle}`);
}

// ── fixtures ───────────────────────────────────────────────────────────────

interface SubFixture {
  status?: 'trial' | 'active' | 'locked' | 'complimentary';
  trialEndsAt?: Date | null;
  paidUntil?: Date | null;
  lockReason?: 'trial_expired' | 'paid_period_expired' | null;
}

async function makeTenant(sub: SubFixture = {}): Promise<string> {
  const id = randomUUID();
  tenantIds.push(id);
  const status = sub.status ?? 'trial';
  await must('pool').query(
    `WITH t AS (INSERT INTO tenants (id, name, slug) VALUES ($1, $6, $6))
     INSERT INTO tenant_subscriptions (tenant_id, status, trial_ends_at, paid_until, locked_at, lock_reason)
     VALUES ($1, $2, $3, $4, CASE WHEN $2 = 'locked' THEN now() END, $5)`,
    [
      id,
      status,
      sub.trialEndsAt === undefined && status === 'trial' ? inDays(5) : (sub.trialEndsAt ?? null),
      sub.paidUntil ?? null,
      status === 'locked' ? (sub.lockReason ?? 'trial_expired') : null,
      `plt-${id.slice(0, 8)}`,
    ],
  );
  return id;
}

interface OperatorFixture {
  enrolled?: boolean;
  tokenHash?: string;
  tokenExpiresAt?: Date;
  disabled?: boolean;
}

async function makeOperator(f: OperatorFixture = {}): Promise<{ id: string; handle: string; email: string }> {
  const id = randomUUID();
  const handle = `op-${id.slice(0, 8)}`;
  const email = `${handle}@example.com`;
  const enrolled = f.enrolled ?? true;
  operatorIds.push(id);
  await must('pool').query(
    `INSERT INTO platform_operators
       (id, handle, email, password_hash, totp_secret_enc, enroll_token_hash, enroll_expires_at, disabled_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, CASE WHEN $8 THEN now() END)`,
    [
      id,
      handle,
      email,
      enrolled ? BCRYPT : null,
      enrolled ? TOTP_ENC : null,
      f.tokenHash ?? null,
      f.tokenHash === undefined ? null : (f.tokenExpiresAt ?? new Date(Date.now() + 30 * 60_000)),
      f.disabled ?? false,
    ],
  );
  return { id, handle, email };
}

/** A session row whose sign-in and last use lie the given minutes back. */
async function makeSession(operatorId: string, ageMin = 0, idleMin = 0): Promise<string> {
  const hash = hex64();
  await must('pool').query(
    `INSERT INTO platform_sessions (token_hash, operator_id, created_at, last_seen_at, expires_at)
     SELECT $1, $2, c, now() - make_interval(mins => $4), c + interval '8 hours'
       FROM (SELECT now() - make_interval(mins => $3) AS c) x`,
    [hash, operatorId, ageMin, idleMin],
  );
  return hash;
}

const versionOf = async (tenantId: string): Promise<string> =>
  (
    await one<{ v: string }>(
      must('pool'),
      'SELECT (extract(epoch FROM updated_at) * 1000000)::bigint::text AS v FROM tenant_subscriptions WHERE tenant_id = $1',
      [tenantId],
    )
  ).v;

interface SubRow extends QueryResultRow {
  status: string;
  trial_ends_at: Date | null;
  paid_until: Date | null;
  locked_at: Date | null;
  lock_reason: string | null;
}
const subRow = (tenantId: string): Promise<SubRow> =>
  one<SubRow>(
    must('pool'),
    'SELECT status, trial_ends_at, paid_until, locked_at, lock_reason FROM tenant_subscriptions WHERE tenant_id = $1',
    [tenantId],
  );

const auditRows = (tenantId: string): Promise<Array<{ event_type: string; payload: Record<string, unknown> }>> =>
  rows(must('pool'), 'SELECT event_type, payload FROM audit_logs WHERE tenant_id = $1 ORDER BY created_at', [tenantId]);

const eventCount = async (tenantId: string): Promise<number> =>
  (await one<{ n: number }>(must('pool'), 'SELECT count(*)::int AS n FROM platform_events WHERE tenant_id = $1', [tenantId])).n;

// ── apply ──────────────────────────────────────────────────────────────────

type Action = 'record_payment' | 'extend_trial' | 'unlock_trial' | 'unlock_active';

interface ApplyInput {
  session: string;
  requestId: string;
  tenantId: string;
  version: string;
  action: Action;
  endsAt: Date | null;
  days: number | null;
  amountCents: number | null;
  reference: string | null;
}

interface ApplyRow extends QueryResultRow {
  outcome: string;
  replayed: boolean;
  status_before: string | null;
  status: string | null;
  ends_before: Date | null;
  ends_after: Date | null;
  version: string | null;
  conflict_tenant_id: string | null;
  conflict_recorded_at: Date | null;
}

const newReference = (): string => `EFT-${randomUUID().slice(0, 13)}`;

const ACTION_DEFAULTS: Record<Action, () => Pick<ApplyInput, 'endsAt' | 'days' | 'amountCents' | 'reference'>> = {
  record_payment: () => ({ endsAt: inDays(31), days: null, amountCents: 150_000, reference: newReference() }),
  // 7 days after the 5 left by `makeTenant`; from a lock, pass `endsAt: inDays(7)`.
  extend_trial: () => ({ endsAt: inDays(12), days: 7, amountCents: null, reference: null }),
  unlock_trial: () => ({ endsAt: inDays(7), days: 7, amountCents: null, reference: null }),
  unlock_active: () => ({ endsAt: inDays(10), days: null, amountCents: null, reference: null }),
};

let session = '';
let operator = { id: '', handle: '', email: '' };

async function buildApply(tenantId: string, action: Action, overrides: Partial<ApplyInput> = {}): Promise<ApplyInput> {
  return {
    session,
    requestId: randomUUID(),
    tenantId,
    version: overrides.version ?? (await versionOf(tenantId)),
    action,
    ...ACTION_DEFAULTS[action](),
    ...overrides,
  };
}

const APPLY_SQL =
  'SELECT * FROM public.platform_subscription_apply($1, $2, $3, $4, $5, $6, $7::integer, $8::integer, $9)';
const applyParams = (i: ApplyInput): unknown[] => [
  i.session, i.requestId, i.tenantId, i.version, i.action, i.endsAt, i.days, i.amountCents, i.reference,
];
const apply = (i: ApplyInput): Promise<ApplyRow> => one<ApplyRow>(must('platform'), APPLY_SQL, applyParams(i));

// ── sign-in ────────────────────────────────────────────────────────────────

interface AttemptRow extends QueryResultRow {
  allowed: boolean;
  attempts_used: number | null;
  failures_this_hour: number;
}
const failed = (kind: string, operatorId: string | null): Promise<AttemptRow> =>
  one<AttemptRow>(must('platform'), 'SELECT * FROM public.platform_sign_in_failed($1, $2)', [kind, operatorId]);
const openSession = async (operatorId: string, step: number, hash = hex64()): Promise<boolean> =>
  (await one<{ ok: boolean }>(must('platform'), 'SELECT public.platform_session_open($1, $2, $3) AS ok', [operatorId, hash, step])).ok;
const touch = (hash: string): Promise<Array<{ operator_id: string; handle: string; expires_at: Date }>> =>
  rows(must('platform'), 'SELECT * FROM public.platform_session_touch($1)', [hash]);
const enroll = (
  token: string,
  credentials: readonly [string | null, string | null, number | null],
): Promise<Array<{ operator_id: string; handle: string; email: string; enrolled: boolean }>> =>
  rows(must('platform'), 'SELECT * FROM public.platform_operator_enroll($1, $2, $3, $4)', [token, ...credentials]);
const credentialsOf = (email: string): Promise<Array<{ operator_id: string; code_locked_until: Date | null }>> =>
  rows(must('platform'), 'SELECT * FROM public.platform_operator_credentials($1)', [email]);
const operatorRow = (id: string): Promise<QueryResultRow> =>
  one(must('pool'), 'SELECT * FROM platform_operators WHERE id = $1', [id]);

describe.skipIf(DB_URL === undefined || DB_URL.length === 0)('ADR-065 PR-1 — platform schema (mig 087)', () => {
  beforeAll(async () => {
    ctx.pool = createPool({ connectionString: DB_URL ?? '', max: 4 });
    ctx.platform = createAppPlatformPool(DB_URL ?? '');
    ctx.app = createAppTenantPool(DB_URL ?? '');
    ctx.cron = createCronPurgerPool(DB_URL ?? '');
    operator = await makeOperator();
    session = await makeSession(operator.id);
  });

  afterAll(async () => {
    if (ctx.pool !== undefined) {
      await ctx.pool.query('DELETE FROM platform_events WHERE operator_id = ANY($1::uuid[])', [operatorIds]);
      await ctx.pool.query('DELETE FROM platform_operators WHERE id = ANY($1::uuid[])', [operatorIds]);
      await ctx.pool.query('DELETE FROM platform_sign_in_failures');
      await ctx.pool.query('DELETE FROM audit_logs WHERE tenant_id = ANY($1::uuid[])', [tenantIds]);
      await ctx.pool.query('DELETE FROM tenant_settings WHERE tenant_id = ANY($1::uuid[])', [tenantIds]);
      await ctx.pool.query('DELETE FROM tenants WHERE id = ANY($1::uuid[])', [tenantIds]);
    }
    for (const pool of [ctx.platform, ctx.app, ctx.cron, ctx.pool]) await pool?.end();
  });

  describe('privileges', () => {
    it.each(APP_ROLES)('%s: every command on the four tables → 42501', async (role) => {
      await rolledBack(async (client) => {
        await client.query(`SET LOCAL ROLE ${role}`);
        expect((await one<{ u: string }>(client, 'SELECT current_user::text AS u')).u).toBe(role);
        await client.query('SAVEPOINT s');
        for (const table of TABLES) {
          for (const statement of [
            `SELECT 1 FROM ${table}`,
            `INSERT INTO ${table} DEFAULT VALUES`,
            `UPDATE ${table} SET ${table === 'platform_sign_in_failures' ? 'hour' : 'created_at'} = now()`,
            `DELETE FROM ${table}`,
          ]) {
            expect(await pgError(() => client.query(statement)), statement).toContain(`42501 permission denied for table ${table}`);
            await client.query('ROLLBACK TO SAVEPOINT s');
          }
        }
      });
    });

    it('twelve functions; each role may call exactly the ones the ADR gives it', async () => {
      const functions = await rows<{ name: string; call: string }>(
        must('pool'),
        `SELECT p.proname::text AS name,
                p.proname || '(' || (SELECT COALESCE(string_agg('NULL::' || format_type(t, NULL), ', '), '')
                                       FROM unnest(p.proargtypes) AS t) || ')' AS call
           FROM pg_proc p
          WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE 'platform\\_%'`,
      );
      expect(functions).toHaveLength(12);
      for (const role of APP_ROLES) {
        await rolledBack(async (client) => {
          await client.query(`SET LOCAL ROLE ${role}`);
          await client.query('SAVEPOINT s');
          const callable: string[] = [];
          for (const fn of functions) {
            try {
              await client.query(`SELECT * FROM public.${fn.call}`);
              callable.push(fn.name);
            } catch (err) {
              const code = err instanceof Error && 'code' in err ? err.code : undefined;
              // 22023 = the function ran and refused the NULL arguments.
              if (code === '22023') callable.push(fn.name);
              else expect(code, `${role} ${fn.name}`).toBe('42501');
            }
            await client.query('ROLLBACK TO SAVEPOINT s');
          }
          const expected =
            role === 'app_platform'
              ? functions.map((f) => f.name).filter((n) => n !== 'platform_purge' && n !== 'platform_payment_reference_owner')
              : role === 'cron_purger'
                ? ['platform_purge']
                : [];
          expect(callable.sort(), role).toEqual(expected.sort());
        });
      }
    });

    it('app_platform: not one privilege on any relation in the catalog', async () => {
      const held = await rows(
        must('pool'),
        `SELECT c.oid::regclass::text AS relation, p
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
          CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN']) AS p
          WHERE c.relkind IN ('r','p','v','m','f') AND n.nspname NOT IN ('pg_catalog','information_schema')
            AND n.nspname !~ '^pg_(toast|temp_)'
            AND (has_table_privilege('app_platform', c.oid, p)
                 OR (p IN ('SELECT','INSERT','UPDATE','REFERENCES') AND has_any_column_privilege('app_platform', c.oid, p)))`,
      );
      expect(held).toEqual([]);
    });

    it('a function owner that cannot bypass RLS → the four RLS functions raise instead of answering empty', async () => {
      const tenantId = await makeTenant();
      const input = await buildApply(tenantId, 'record_payment');
      const calls: ReadonlyArray<[string, string, unknown[]]> = [
        ['platform_subscription_history(uuid)', 'SELECT * FROM platform_subscription_history($1)', [tenantId]],
        ['platform_subscription_lock(uuid)', 'SELECT * FROM platform_subscription_lock($1)', [tenantId]],
        ['platform_payment_reference_owner(text)', 'SELECT * FROM platform_payment_reference_owner($1)', ['X-1']],
        [
          'platform_subscription_apply(text, uuid, uuid, text, text, timestamptz, integer, integer, text)',
          APPLY_SQL,
          applyParams(input),
        ],
      ];
      for (const [signature, text, values] of calls) {
        await rolledBack(async (client) => {
          await client.query(`ALTER FUNCTION public.${signature} OWNER TO app_admin`);
          expect(await pgError(() => client.query(text, values)), signature).toContain("RLS'i aşamıyor");
        });
      }
    });
  });

  describe('audit_logs: app_tenant cannot forge payment evidence (K3.6)', () => {
    const insertAsTenant = async (tenantId: string, eventType: string): Promise<number | null> => {
      const client = await must('app').connect();
      try {
        await client.query('BEGIN');
        await client.query("SELECT set_config('app.current_tenant_id', $1, true)", [tenantId]);
        const res = await client.query(
          "INSERT INTO audit_logs (id, tenant_id, event_type, payload) VALUES ($1, $2, $3, '{}'::jsonb)",
          [randomUUID(), tenantId, eventType],
        );
        return res.rowCount;
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    };

    it('own tenant: every subscription.* event is refused by the policy, another event is written', async () => {
      const tenantId = await makeTenant();
      for (const eventType of ['subscription.payment_recorded', 'subscription.unlocked']) {
        expect(await pgError(() => insertAsTenant(tenantId, eventType))).toMatch(
          /^42501 new row violates row-level security policy for table "audit_logs"/,
        );
      }
      expect(await insertAsTenant(tenantId, 'order.created')).toBe(1);
    });
  });

  describe('platform_subscription_apply — writes', () => {
    it('record_payment: row, restaurant audit row and platform event in the service.ts format', async () => {
      const paidUntil = inDays(3);
      const tenantId = await makeTenant({ status: 'active', paidUntil });
      const input = await buildApply(tenantId, 'record_payment');
      const result = await apply(input);
      expect(result).toMatchObject({
        outcome: 'ok', replayed: false, status_before: 'active', status: 'active',
        ends_before: paidUntil, ends_after: input.endsAt, version: await versionOf(tenantId),
      });
      expect(await subRow(tenantId)).toMatchObject({ status: 'active', paid_until: input.endsAt, trial_ends_at: null });
      const audit = await auditRows(tenantId);
      expect(audit).toEqual([
        {
          event_type: 'subscription.payment_recorded',
          payload: {
            amount_cents: 150_000, method: 'transfer', reference: input.reference,
            paid_until_before: paidUntil.toISOString(), paid_until_after: input.endsAt?.toISOString(),
            via: 'platform', operator: operator.handle,
          },
        },
      ]);
      expect(Object.keys(audit[0]?.payload ?? {}).sort()).toEqual([...ALLOWED_KEYS['subscription.payment_recorded']].sort());
      expect(
        await one(
          must('pool'),
          'SELECT operator_id, event_type, request_id, amount_cents, reference, ends_before, ends_after FROM platform_events WHERE tenant_id = $1',
          [tenantId],
        ),
      ).toEqual({
        operator_id: operator.id, event_type: 'subscription.payment_recorded', request_id: input.requestId,
        amount_cents: 150_000, reference: input.reference, ends_before: paidUntil, ends_after: input.endsAt,
      });
    });

    it.each([
      ['extend_trial', 'trial', 'subscription.trial_extended'],
      ['unlock_trial', 'trial', 'subscription.unlocked'],
      ['unlock_active', 'active', 'subscription.unlocked'],
      ['record_payment', 'active', 'subscription.payment_recorded'],
    ] as const)('%s lifts a trial lock → %s, audit keys match the allow-list', async (action, status, eventType) => {
      const tenantId = await makeTenant({ status: 'locked', trialEndsAt: inDays(-2) });
      const input = await buildApply(tenantId, action, { endsAt: inDays(7) });
      expect(await apply(input)).toMatchObject({ outcome: 'ok', status_before: 'locked', status });
      const row = await subRow(tenantId);
      expect(row).toMatchObject({ status, locked_at: null, lock_reason: null });
      expect(status === 'trial' ? row.trial_ends_at : row.paid_until).toEqual(input.endsAt);
      const [audit] = await auditRows(tenantId);
      expect(audit?.event_type).toBe(eventType);
      expect(Object.keys(audit?.payload ?? {}).sort()).toEqual([...ALLOWED_KEYS[eventType]].sort());
    });

    it('a failing trail write leaves the subscription unchanged', async () => {
      const tenantId = await makeTenant();
      const input = await buildApply(tenantId, 'record_payment');
      await rolledBack(async (client) => {
        await client.query(`CREATE FUNCTION pg_temp.boom() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'boom'; END $$`);
        await client.query('CREATE TRIGGER nc_boom BEFORE INSERT ON platform_events FOR EACH ROW EXECUTE FUNCTION pg_temp.boom()');
        await client.query('SAVEPOINT s');
        expect(await pgError(() => client.query(APPLY_SQL, applyParams(input)))).toContain('boom');
        await client.query('ROLLBACK TO SAVEPOINT s');
        expect((await one<{ status: string }>(client, 'SELECT status FROM tenant_subscriptions WHERE tenant_id = $1', [tenantId])).status).toBe('trial');
        expect(await rows(client, 'SELECT 1 FROM audit_logs WHERE tenant_id = $1', [tenantId])).toEqual([]);
      });
    });
  });

  describe('platform_subscription_apply — own checks, service.ts bypassed', () => {
    const expectUntouched = async (input: ApplyInput, before: SubRow): Promise<void> => {
      expect(await subRow(input.tenantId)).toEqual(before);
      expect(await auditRows(input.tenantId)).toEqual([]);
      expect(await eventCount(input.tenantId)).toBe(0);
    };

    const refusals: ReadonlyArray<[string, SubFixture, Action, Partial<ApplyInput>, string]> = [
      ['complimentary account', { status: 'complimentary' }, 'record_payment', {}, 'complimentary'],
      ['stale version', {}, 'extend_trial', { version: '1' }, 'state_changed'],
      ['unlock of an account that is not locked', {}, 'unlock_active', {}, 'action_not_allowed'],
      ['trial extension of a paid lock', { status: 'locked', lockReason: 'paid_period_expired' }, 'extend_trial', {}, 'action_not_allowed'],
      ['trial extension of a paying customer', { status: 'active', paidUntil: inDays(3) }, 'extend_trial', {}, 'action_not_allowed'],
    ];
    it.each(refusals)('%s → refused, nothing written', async (_name, sub, action, overrides, outcome) => {
      const input = await buildApply(await makeTenant(sub), action, overrides);
      const before = await subRow(input.tenantId);
      expect((await apply(input)).outcome).toBe(outcome);
      await expectUntouched(input, before);
    });

    const invalid: ReadonlyArray<[string, SubFixture, Action, Partial<ApplyInput>, RegExp]> = [
      ['amount zero', {}, 'record_payment', { amountCents: 0 }, /tutar/],
      ['amount above 1 M TL', {}, 'record_payment', { amountCents: 100_000_001 }, /tutar/],
      ['no amount', {}, 'record_payment', { amountCents: null }, /parametreler işleme uymuyor/],
      ['no reference', {}, 'record_payment', { reference: null }, /parametreler işleme uymuyor/],
      ['Turkish IBAN', {}, 'record_payment', { reference: `TR${'3'.repeat(24)}` }, /dekont/],
      ['IBAN split by separators', {}, 'record_payment', { reference: `tr33-0006-${'1'.repeat(18)}` }, /dekont/],
      ['free text reference', {}, 'record_payment', { reference: 'Ahmet Bey' }, /dekont/],
      ['reference of 65 characters', {}, 'record_payment', { reference: 'A'.repeat(65) }, /dekont/],
      ['paid period in the past', {}, 'record_payment', { endsAt: inDays(-1) }, /yeni bitiş/],
      ['paid period over 401 days ahead', {}, 'record_payment', { endsAt: inDays(401.1) }, /yeni bitiş/],
      ['trial end over old end + days + 1', { trialEndsAt: inDays(5) }, 'extend_trial', { days: 7, endsAt: inDays(13.1) }, /yeni bitiş/],
      ['trial end over today + days + 1 after a lock', { status: 'locked', trialEndsAt: inDays(-9) }, 'unlock_trial', { days: 1, endsAt: inDays(2.1) }, /yeni bitiş/],
      ['31 days', {}, 'extend_trial', { days: 31 }, /gün sayısı/],
      ['running paid period shortened', { status: 'active', paidUntil: inDays(20) }, 'record_payment', { endsAt: inDays(1) }, /kısaltılamaz/],
      ['running trial cut short by a payment', { trialEndsAt: inDays(10) }, 'record_payment', { endsAt: new Date(Date.now() + 60_000) }, /kısaltılamaz/],
      ['running trial shortened', { trialEndsAt: inDays(9) }, 'extend_trial', { endsAt: inDays(1) }, /kısaltılamaz/],
    ];
    it.each(invalid)('%s → 22023, nothing written', async (_name, sub, action, overrides, message) => {
      const input = await buildApply(await makeTenant(sub), action, overrides);
      const before = await subRow(input.tenantId);
      const error = await pgError(() => apply(input));
      expect(error).toMatch(/^22023 /);
      expect(error).toMatch(message);
      // The reference may be an IBAN: it must not travel in the error text.
      if (input.reference !== null) expect(error).not.toContain(input.reference);
      await expectUntouched(input, before);
    });

    it('just inside the limits is accepted: 400.9 days paid, trial end + 30.9 days, payment ending with the trial', async () => {
      const trialEndsAt = inDays(10);
      const sameEnd = await buildApply(await makeTenant({ trialEndsAt }), 'record_payment', { endsAt: trialEndsAt });
      expect((await apply(sameEnd)).outcome).toBe('ok');
      const paid = await buildApply(await makeTenant(), 'record_payment', { endsAt: inDays(400.9), amountCents: 100_000_000 });
      const trial = await buildApply(await makeTenant({ trialEndsAt: inDays(5) }), 'extend_trial', { endsAt: inDays(35.9), days: 30 });
      expect((await apply(paid)).outcome).toBe('ok');
      expect((await apply(trial)).outcome).toBe('ok');
    });

    it.each(['REPEATABLE READ', 'SERIALIZABLE'])('%s: apply and the receipt search refuse to run on an old snapshot', async (level) => {
      const input = await buildApply(await makeTenant(), 'record_payment');
      const before = await subRow(input.tenantId);
      const calls: ReadonlyArray<['platform' | 'pool', string, unknown[]]> = [
        ['platform', APPLY_SQL, applyParams(input)],
        ['pool', 'SELECT * FROM platform_payment_reference_owner($1)', [newReference()]],
      ];
      for (const [pool, text, values] of calls) {
        const client = await must(pool).connect();
        try {
          await client.query(`BEGIN ISOLATION LEVEL ${level}`);
          expect(await pgError(() => client.query(text, values))).toMatch(/^25000 .*READ COMMITTED/);
        } finally {
          await client.query('ROLLBACK');
          client.release();
        }
      }
      await expectUntouched(input, before);
    });

    it('session: unknown, 31 min idle, over 8 h, or of a disabled account → session_invalid', async () => {
      const disabled = await makeOperator({ disabled: true });
      const tenantId = await makeTenant();
      const before = await subRow(tenantId);
      for (const bad of [
        hex64(),
        await makeSession(operator.id, 60, 31),
        await makeSession(operator.id, 8 * 60 + 1, 0),
        await makeSession(disabled.id),
      ]) {
        const input = await buildApply(tenantId, 'record_payment', { session: bad });
        expect((await apply(input)).outcome).toBe('session_invalid');
        await expectUntouched(input, before);
      }
    });

    it('unknown or closed business → tenant_not_found', async () => {
      const closed = await makeTenant();
      await must('pool').query('UPDATE tenants SET deleted_at = now() WHERE id = $1', [closed]);
      expect((await apply(await buildApply(closed, 'record_payment'))).outcome).toBe('tenant_not_found');
      expect((await apply(await buildApply(randomUUID(), 'record_payment', { version: '1' }))).outcome).toBe('tenant_not_found');
    });

    it('a used receipt is refused across businesses, in any letter case, naming where it was used', async () => {
      const first = await buildApply(await makeTenant(), 'record_payment');
      await apply(first);
      const second = await buildApply(await makeTenant(), 'record_payment', { reference: first.reference?.toLowerCase() ?? null });
      const before = await subRow(second.tenantId);
      expect(await apply(second)).toMatchObject({
        outcome: 'reference_used', conflict_tenant_id: first.tenantId, conflict_recorded_at: expect.any(Date),
      });
      await expectUntouched(second, before);
    });

    it('the same receipt for two businesses at once → the second waits and is refused', async () => {
      const first = await buildApply(await makeTenant(), 'record_payment');
      const second = await buildApply(await makeTenant(), 'record_payment', { reference: first.reference });
      const client = await must('platform').connect();
      try {
        await client.query('BEGIN');
        expect((await one<ApplyRow>(client, APPLY_SQL, applyParams(first))).outcome).toBe('ok');
        const pending = apply(second);
        await untilBlocked('platform_subscription_apply');
        await client.query('COMMIT');
        expect((await pending).outcome).toBe('reference_used');
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    });

    it('the receipt lock is the one service.ts takes, so script and screen wait for each other', async () => {
      const reference = newReference();
      await rolledBack(async (client) => {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`payment-reference:${reference.toUpperCase()}`]);
        const other = await must('pool').connect();
        try {
          await other.query("BEGIN; SET LOCAL statement_timeout = '300ms'");
          expect(await pgError(() => other.query('SELECT * FROM platform_payment_reference_owner($1)', [reference]))).toMatch(/^57014 /);
        } finally {
          await other.query('ROLLBACK');
          other.release();
        }
      });
    });
  });

  describe('request_id (K6.2)', () => {
    it('a lost answer sent again returns the first result although the row moved on', async () => {
      const tenantId = await makeTenant();
      const input = await buildApply(tenantId, 'extend_trial');
      const first = await apply(input);
      // service.ts would now compute a later end from the changed row.
      const again = await apply({ ...input, endsAt: inDays(19) });
      expect(again).toEqual({ ...first, replayed: true });
      expect((await subRow(tenantId)).trial_ends_at).toEqual(input.endsAt);
      expect(await auditRows(tenantId)).toHaveLength(1);
    });

    it('the same id with other content → request_mismatch', async () => {
      const input = await buildApply(await makeTenant(), 'record_payment');
      await apply(input);
      for (const change of [{ amountCents: 1 }, { endsAt: inDays(60) }, { reference: newReference() }]) {
        expect((await apply({ ...input, ...change })).outcome).toBe('request_mismatch');
      }
      expect(await eventCount(input.tenantId)).toBe(1);
    });

    it('the same id from another operator → request_mismatch, not the first operator\'s result', async () => {
      const input = await buildApply(await makeTenant(), 'record_payment');
      await apply(input);
      const other = await makeSession((await makeOperator()).id);
      expect(await apply({ ...input, session: other })).toMatchObject({ outcome: 'request_mismatch', ends_after: null });
      expect(await eventCount(input.tenantId)).toBe(1);
    });

    it('sent twice at once → one write, both answers equal', async () => {
      const input = await buildApply(await makeTenant(), 'record_payment');
      const results = await Promise.all([apply(input), apply(input)]);
      expect(results.map((r) => [r.outcome, r.replayed]).sort()).toEqual([['ok', false], ['ok', true]]);
      expect(await auditRows(input.tenantId)).toHaveLength(1);
      expect(await eventCount(input.tenantId)).toBe(1);
    });

    it('one id for two businesses at once → one write, the other request_mismatch', async () => {
      const a = await buildApply(await makeTenant(), 'extend_trial');
      const b = await buildApply(await makeTenant(), 'extend_trial', { requestId: a.requestId });
      const outcomes = (await Promise.all([apply(a), apply(b)])).map((r) => r.outcome);
      expect(outcomes.sort()).toEqual(['ok', 'request_mismatch']);
    });
  });

  describe('closure race (finding s): a caller that waited for the closure sees it', () => {
    /** Closes the business the ADR-066 way while `run` is waiting for the row. */
    async function closeWhile<T>(tenantId: string, blockedOn: string, run: () => Promise<T>): Promise<T> {
      const closer = await must('pool').connect();
      try {
        await closer.query('BEGIN');
        await closer.query('SELECT 1 FROM tenant_subscriptions WHERE tenant_id = $1 FOR UPDATE', [tenantId]);
        const pending = run();
        await untilBlocked(blockedOn);
        await closer.query('UPDATE tenants SET deleted_at = now() WHERE id = $1', [tenantId]);
        await closer.query('COMMIT');
        return await pending;
      } catch (err) {
        await closer.query('ROLLBACK');
        throw err;
      } finally {
        closer.release();
      }
    }

    it.each(['record_payment', 'extend_trial', 'unlock_trial', 'unlock_active'] as const)('%s is refused', async (action) => {
      const tenantId = await makeTenant({ status: 'locked', trialEndsAt: inDays(-1) });
      const input = await buildApply(tenantId, action);
      const before = await subRow(tenantId);
      expect((await closeWhile(tenantId, 'platform_subscription_apply', () => apply(input))).outcome).toBe('tenant_not_found');
      expect(await subRow(tenantId)).toEqual(before);
      expect(await auditRows(tenantId)).toEqual([]);
    });

    it('platform_subscription_lock returns no row', async () => {
      const tenantId = await makeTenant();
      const got = await closeWhile(tenantId, 'platform_subscription_lock', () =>
        rows(must('platform'), 'SELECT * FROM public.platform_subscription_lock($1)', [tenantId]),
      );
      expect(got).toEqual([]);
    });
  });

  describe('enrolment (K1.3, K1.4)', () => {
    it('checking the token writes nothing; enrolling consumes it once and ends old sessions', async () => {
      const token = hex64();
      const op = await makeOperator({ enrolled: false, tokenHash: token });
      const oldSession = await makeSession(op.id);
      const before = await operatorRow(op.id);
      expect(await enroll(token, [null, null, null])).toEqual([
        { operator_id: op.id, handle: op.handle, email: op.email, enrolled: false },
      ]);
      expect(await operatorRow(op.id)).toEqual(before);

      const step = currentStep();
      expect(await enroll(token, [BCRYPT, TOTP_ENC, step])).toEqual([
        { operator_id: op.id, handle: op.handle, email: op.email, enrolled: true },
      ]);
      expect(await operatorRow(op.id)).toMatchObject({
        password_hash: BCRYPT, totp_secret_enc: TOTP_ENC, last_totp_step: String(step),
        enroll_token_hash: null, enroll_expires_at: null,
      });
      expect(await touch(oldSession)).toEqual([]);
      expect(await rows(must('pool'), 'SELECT event_type FROM platform_events WHERE operator_id = $1', [op.id])).toEqual([
        { event_type: 'operator.enrolled' },
      ]);
      expect(await enroll(token, [BCRYPT, TOTP_ENC, step])).toEqual([]);
      // The code used for the set-up cannot open a session.
      expect(await openSession(op.id, step)).toBe(false);
    });

    it('expired token or disabled account → no row, nothing written; half credentials or a far step → 22023', async () => {
      const expired = hex64();
      const ofDisabled = hex64();
      const valid = hex64();
      await makeOperator({ enrolled: false, tokenHash: expired, tokenExpiresAt: new Date(Date.now() - 1000) });
      await makeOperator({ enrolled: false, tokenHash: ofDisabled, disabled: true });
      const op = await makeOperator({ enrolled: false, tokenHash: valid });
      const before = await operatorRow(op.id);
      expect(await enroll(expired, [BCRYPT, TOTP_ENC, currentStep()])).toEqual([]);
      expect(await enroll(ofDisabled, [null, null, null])).toEqual([]);
      expect(await pgError(() => enroll(valid, [BCRYPT, null, null]))).toMatch(/^22023 .*birlikte/);
      expect(await pgError(() => enroll(valid, [BCRYPT, TOTP_ENC, currentStep() + 10]))).toMatch(/^22023 .*kod adımı/);
      expect(await operatorRow(op.id)).toEqual(before);
    });

    it('credentials: letter case ignored; unknown, disabled and not enrolled accounts look the same', async () => {
      const disabled = await makeOperator({ disabled: true });
      const pending = await makeOperator({ enrolled: false });
      expect(await credentialsOf(operator.email.toUpperCase())).toEqual([
        { operator_id: operator.id, handle: operator.handle, password_hash: BCRYPT, totp_secret_enc: TOTP_ENC, code_locked_until: null },
      ]);
      for (const email of [disabled.email, pending.email, 'nobody@example.com']) expect(await credentialsOf(email)).toEqual([]);
    });
  });

  describe('sessions and the code step (K1.4, K2)', () => {
    it('one code opens one session, also after sign-out; an older code never works', async () => {
      const op = await makeOperator();
      const step = currentStep();
      const hash = hex64();
      expect(await openSession(op.id, step, hash)).toBe(true);
      const [seen] = await touch(hash);
      expect(seen).toMatchObject({ operator_id: op.id, handle: op.handle });
      expect(Math.abs((seen?.expires_at.getTime() ?? 0) - (Date.now() + 8 * 3_600_000))).toBeLessThan(60_000);

      const closed = await one<{ ok: boolean }>(must('platform'), 'SELECT public.platform_session_close($1) AS ok', [hash]);
      expect(closed.ok).toBe(true);
      expect(await touch(hash)).toEqual([]);
      expect(await openSession(op.id, step)).toBe(false);
      expect(await openSession(op.id, step - 1)).toBe(false);
      expect(await openSession(op.id, step + 1)).toBe(true);
      expect(
        (await rows<{ event_type: string }>(must('pool'), 'SELECT event_type FROM platform_events WHERE operator_id = $1', [op.id])).map((r) => r.event_type).sort(),
      ).toEqual(['session.closed', 'session.opened', 'session.opened']);
    });

    it('the same code in five simultaneous sign-ins → exactly one session', async () => {
      const op = await makeOperator();
      const step = currentStep();
      const opened = await Promise.all(Array.from({ length: 5 }, () => openSession(op.id, step)));
      expect(opened.filter(Boolean)).toHaveLength(1);
      expect(await rows(must('pool'), 'SELECT 1 FROM platform_sessions WHERE operator_id = $1', [op.id])).toHaveLength(1);
    });

    it('disabled or not enrolled account, or a far step → no session', async () => {
      const disabled = await makeOperator({ disabled: true });
      const pending = await makeOperator({ enrolled: false });
      expect(await openSession(disabled.id, currentStep())).toBe(false);
      expect(await openSession(pending.id, currentStep())).toBe(false);
      expect(await pgError(() => openSession(operator.id, currentStep() + 10))).toMatch(/^22023 /);
    });

    it('touch: 29 min idle lives and is renewed, 31 min or 8 h does not', async () => {
      const alive = await makeSession(operator.id, 60, 29);
      expect(await touch(alive)).toHaveLength(1);
      const { idle } = await one<{ idle: number }>(
        must('pool'),
        'SELECT extract(epoch FROM now() - last_seen_at)::int AS idle FROM platform_sessions WHERE token_hash = $1',
        [alive],
      );
      expect(idle).toBeLessThan(60);
      expect(await touch(await makeSession(operator.id, 60, 31))).toEqual([]);
      expect(await touch(await makeSession(operator.id, 8 * 60 + 1, 0))).toEqual([]);
      expect(await touch(await makeSession((await makeOperator({ disabled: true })).id))).toEqual([]);
    });
  });

  describe('failed sign-ins (K1.5, K8)', () => {
    it('20 parallel code attempts → 5 compared, then locked, also for platform_session_open', async () => {
      const op = await makeOperator();
      const attempts = await Promise.all(Array.from({ length: 20 }, () => failed('code', op.id)));
      expect(attempts.filter((a) => a.allowed)).toHaveLength(5);
      const [locked] = await credentialsOf(op.email);
      expect(locked?.code_locked_until).toBeInstanceOf(Date);
      expect(await openSession(op.id, currentStep())).toBe(false);

      await must('pool').query("UPDATE platform_operators SET code_fail_since = now() - interval '16 minutes' WHERE id = $1", [op.id]);
      expect(await credentialsOf(op.email)).toMatchObject([{ code_locked_until: null }]);
      expect(await failed('code', op.id)).toMatchObject({ allowed: true, attempts_used: 1 });
      expect(await openSession(op.id, currentStep())).toBe(true);
    });

    it('the lock lasts 15 minutes from the fifth attempt; refused attempts do not prolong it', async () => {
      const op = await makeOperator();
      await must('pool').query(
        "UPDATE platform_operators SET code_fail_count = 4, code_fail_since = now() - interval '14 minutes' WHERE id = $1",
        [op.id],
      );
      expect(await failed('code', op.id)).toMatchObject({ allowed: true, attempts_used: 5 });
      const until = (await credentialsOf(op.email))[0]?.code_locked_until;
      expect((until?.getTime() ?? 0) - Date.now()).toBeGreaterThan(14 * 60_000);
      expect(await failed('code', op.id)).toMatchObject({ allowed: false });
      expect((await credentialsOf(op.email))[0]?.code_locked_until).toEqual(until);
    });

    it('a right fifth code still signs in, resets the account and is not left counted as a failure', async () => {
      const op = await makeOperator();
      let last = await failed('password', null);
      const countBefore = last.failures_this_hour;
      for (let i = 0; i < 5; i += 1) last = await failed('code', op.id);
      expect(last).toMatchObject({ allowed: true, attempts_used: 5, failures_this_hour: countBefore + 5 });
      expect(await openSession(op.id, currentStep())).toBe(true);
      expect(await operatorRow(op.id)).toMatchObject({ code_fail_count: 0, code_fail_since: null });
      expect((await failed('password', null)).failures_this_hour).toBe(countBefore + 5);
    });

    it('50 wrong passwords never close the account; the counter keeps one row and no e-mail', async () => {
      const op = await makeOperator();
      await must('pool').query('DELETE FROM platform_sign_in_failures');
      for (let i = 0; i < 50; i += 1) await failed('password', null);
      expect(await failed('code', op.id)).toMatchObject({ allowed: true, attempts_used: 1 });
      const counters = await rows<{ kind: string }>(must('pool'), "SELECT * FROM platform_sign_in_failures WHERE kind = 'password'");
      expect(counters.length).toBeLessThanOrEqual(2); // 2 only when the hour turns meanwhile
      expect(Object.keys(counters[0] ?? {}).sort()).toEqual(['failure_count', 'hour', 'kind']);
    });
  });

  it('platform_purge as cron_purger: 2 years / 90 days / ended sessions go, one day younger stays', async () => {
    const op = await makeOperator();
    const pool = must('pool');
    await pool.query(
      `INSERT INTO platform_events (operator_id, event_type, created_at)
       SELECT $1, 'session.opened', now() - make_interval(days => d) FROM unnest(ARRAY[731, 729]) AS d`,
      [op.id],
    );
    await pool.query('DELETE FROM platform_sign_in_failures');
    await pool.query(
      `INSERT INTO platform_sign_in_failures (hour, kind, failure_count)
       SELECT now() - make_interval(days => d), 'password', d FROM unnest(ARRAY[91, 89]) AS d`,
    );
    const alive = await makeSession(op.id, 60, 29);
    await makeSession(op.id, 60, 31);
    await makeSession(op.id, 8 * 60 + 1, 0);

    const purged = await one<{ events_deleted: number; failures_deleted: number }>(must('cron'), 'SELECT * FROM public.platform_purge()');
    expect(purged).toMatchObject({ events_deleted: 1, failures_deleted: 1 });
    expect(await rows(pool, 'SELECT (now()::date - created_at::date) AS age FROM platform_events WHERE operator_id = $1', [op.id])).toEqual([{ age: 729 }]);
    expect(await rows(pool, 'SELECT failure_count FROM platform_sign_in_failures')).toEqual([{ failure_count: 89 }]);
    expect(await rows(pool, 'SELECT token_hash FROM platform_sessions WHERE operator_id = $1', [op.id])).toEqual([{ token_hash: alive }]);
  });

  describe('reads (K5)', () => {
    it('list: exactly the agreed columns; a closed business is not in it', async () => {
      const shown = await makeTenant({ status: 'locked', trialEndsAt: inDays(-1) });
      const closed = await makeTenant();
      await must('pool').query('UPDATE tenants SET deleted_at = now() WHERE id = $1', [closed]);
      const list = await rows(must('platform'), 'SELECT * FROM public.platform_list_tenants()');
      expect(list.some((r) => r['tenant_id'] === closed)).toBe(false);
      const row = list.find((r) => r['tenant_id'] === shown);
      expect(Object.keys(row ?? {}).sort()).toEqual([
        'created_at', 'lock_reason', 'locked_at', 'name', 'paid_until', 'slug', 'status', 'tenant_id', 'trial_ends_at', 'version',
      ]);
      expect(row).toMatchObject({ status: 'locked', lock_reason: 'trial_expired', version: await versionOf(shown) });
    });

    it('history: chosen fields of that business only, without open_order_count; odd old rows do not break it', async () => {
      const tenantId = await makeTenant();
      const other = await makeTenant();
      const insert = (t: string, type: string, payload: object, daysAgo: number): Promise<unknown> =>
        must('pool').query(
          "INSERT INTO audit_logs (id, tenant_id, event_type, payload, created_at) VALUES ($1, $2, $3, $4, now() - make_interval(days => $5))",
          [randomUUID(), t, type, JSON.stringify(payload), daysAgo],
        );
      await insert(tenantId, 'subscription.created', { status: 'trial', via: 'signup' }, 5);
      await insert(tenantId, 'subscription.locked', { reason: 'trial_expired', open_order_count: 4711 }, 4);
      await insert(tenantId, 'subscription.payment_recorded', { amount_cents: 150_000, reference: 'EFT-1', operator: 'ops-1', via: 'ops_script' }, 3);
      await insert(tenantId, 'subscription.payment_recorded', { amount_cents: 'x', reference: 'EFT-2' }, 2);
      await insert(tenantId, 'order.created', {}, 1);
      await insert(other, 'subscription.unlocked', { operator: 'ops-1' }, 1);
      const history = await rows(must('platform'), 'SELECT * FROM public.platform_subscription_history($1)', [tenantId]);
      const line = (event_type: string, amount_cents: number | null, reference: string | null, performed_by: string | null): object => ({
        created_at: expect.any(Date), event_type, amount_cents, reference, performed_by,
      });
      expect(history).toEqual([
        line('subscription.payment_recorded', null, 'EFT-2', null),
        line('subscription.payment_recorded', 150_000, 'EFT-1', 'ops-1'),
        line('subscription.locked', null, null, null),
        line('subscription.created', null, null, 'signup'),
      ]);
      expect(JSON.stringify(history)).not.toContain('4711');
    });

    it('lock: the row service.ts needs, with the time zone of the business', async () => {
      const tenantId = await makeTenant();
      const read = (): Promise<QueryResultRow> =>
        one(must('platform'), 'SELECT * FROM public.platform_subscription_lock($1)', [tenantId]);
      expect(await read()).toMatchObject({ time_zone: 'Europe/Istanbul' }); // no settings row: the column default
      await must('pool').query("INSERT INTO tenant_settings (tenant_id, timezone) VALUES ($1, 'Europe/Berlin')", [tenantId]);
      expect(await read()).toMatchObject({ status: 'trial', paid_until: null, version: await versionOf(tenantId), time_zone: 'Europe/Berlin' });
      expect(await rows(must('platform'), 'SELECT * FROM public.platform_subscription_lock($1)', [randomUUID()])).toEqual([]);
    });
  });
});
