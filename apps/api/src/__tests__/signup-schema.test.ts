/**
 * ADR-055 PR-1 — signup schema (mig 079) under the REAL roles
 * ([[feedback_rls_test_harness_app_tenant_role]]):
 *   fixture = superuser · app = `app_tenant` · signup = `app_signup` · cron = `cron_purger`.
 *
 * Covered (ADR-055 PR table row 1 + ADR-057 K6):
 *   · privileges: app_tenant / app_signup → 42501 on every command on the three
 *     tables; app_signup has no table privilege anywhere; app_tenant / cron_purger
 *     cannot call the two functions; cron_purger may UPDATE `ip_hmac` only.
 *   · `signup_request_create`: ok · email_trial_used · ip_quota (3 pass, 4th
 *     refused) · invite_invalid · consent_stale · K1.5 · own parameter validation
 *     (direct call without zod → 22023).
 *   · `signup_complete`: happy path (every row, slug CHECK, Turkish name → base),
 *     invite mode, expired / unknown / reused token → 0 rows, out-of-range trial
 *     end → RAISE, atomicity (failure in the middle → no row), slug collision
 *     retry, existing tenants/users/subscriptions byte-identical before/after.
 *
 * `legal_document_versions` / `legal_acceptances` are immutable (mig 078), so
 * every test that writes them runs inside BEGIN … ROLLBACK and leaves no row.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool, PoolClient, QueryResult, QueryResultRow } from 'pg';
import { createPool } from '@restoran-pos/db';
import { ALLOWED_KEYS } from '@restoran-pos/shared-domain';
import { createAppTenantPool } from './helpers/appTenantPool';
import { createAppSignupPool } from './helpers/appSignupPool';
import { createCronPurgerPool } from './helpers/cronPurgerPool';

const DB_URL = process.env['DATABASE_URL'];

const TABLES = ['signup_requests', 'signup_fingerprints', 'signup_invites'] as const;
const REQUEST_CREATE_SQL =
  'SELECT public.signup_request_create($1, $2, $3, $4::jsonb, $5, $6, $7, $8) AS outcome';
const COMPLETE_15D_SQL = "SELECT * FROM public.signup_complete($1, now() + interval '15 days')";
// A syntactically valid bcrypt hash (cost 12, 53 salt+hash chars); never verified here.
const BCRYPT = `$2b$12$${'a'.repeat(22)}${'b'.repeat(31)}`;
// mig 068 `tenants_slug_format`.
const SLUG_CHECK = /^[a-z0-9][a-z0-9-]{0,30}[a-z0-9]$/;

interface Ctx {
  pool: Pool;
  appPool: Pool;
  signupPool: Pool;
  cronPool: Pool;
}
const ctx: Partial<Ctx> = {};

function must<K extends keyof Ctx>(key: K): Ctx[K] {
  const value = ctx[key];
  if (value === undefined) throw new Error(`${key} not initialised`);
  return value;
}

const hex64 = (): string => randomBytes(32).toString('hex');

interface ConsentItem {
  kind: 'terms' | 'privacy_notice';
  version: string;
  sha256: string;
}

interface SignupInput {
  email: string;
  passwordHash: string;
  tenantName: string;
  consents: unknown;
  emailHmac: string;
  ipHmac: string;
  tokenHash: string;
  inviteHash: string | null;
}

/** Fixture builder: a valid application, every hash unique. */
function buildInput(consents: readonly ConsentItem[], overrides: Partial<SignupInput> = {}): SignupInput {
  return {
    email: `kayit-${randomUUID().slice(0, 8)}@example.com`,
    passwordHash: BCRYPT,
    tenantName: 'Deneme Lokanta',
    consents,
    emailHmac: hex64(),
    ipHmac: hex64(),
    tokenHash: hex64(),
    inviteHash: null,
    ...overrides,
  };
}

const params = (input: SignupInput): unknown[] => [
  input.email,
  input.passwordHash,
  input.tenantName,
  JSON.stringify(input.consents),
  input.emailHmac,
  input.ipHmac,
  input.tokenHash,
  input.inviteHash,
];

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

/** Resolves to the rejection of `run` (fails the test if it resolves). */
async function rejection(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (err) {
    return err;
  }
  throw new Error('query unexpectedly succeeded');
}

class Rollback extends Error {}

/** Runs `body` in a transaction on a superuser client and ALWAYS rolls back. */
async function inRolledBackTx(body: (client: PoolClient) => Promise<void>): Promise<void> {
  const client = await must('pool').connect();
  try {
    await client.query('BEGIN');
    await body(client);
    throw new Rollback('rollback');
  } catch (err) {
    if (!(err instanceof Rollback)) throw err;
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
}

/**
 * Runs one statement as `app_signup` inside the open transaction. A savepoint
 * keeps the transaction usable after an expected error (and undoes `SET LOCAL ROLE`).
 */
async function asSignup<R extends QueryResultRow>(
  client: PoolClient,
  text: string,
  values: unknown[],
): Promise<QueryResult<R>> {
  await client.query('SAVEPOINT as_signup');
  try {
    await client.query('SET LOCAL ROLE app_signup');
    const result = await client.query<R>(text, values);
    await client.query('RESET ROLE');
    await client.query('RELEASE SAVEPOINT as_signup');
    return result;
  } catch (err) {
    await client.query('ROLLBACK TO SAVEPOINT as_signup');
    throw err;
  }
}

/** Publishes a current register row per kind (inside the rolled-back tx) and returns matching consents. */
async function publishRegister(client: PoolClient): Promise<ConsentItem[]> {
  const consents: ConsentItem[] = [
    { kind: 'terms', version: '2026-12-04', sha256: hex64() },
    { kind: 'privacy_notice', version: '2026-12-04', sha256: hex64() },
  ];
  for (const c of consents) {
    await client.query(
      'INSERT INTO legal_document_versions (document_kind, document_version, content_sha256) VALUES ($1, $2, $3)',
      [c.kind, c.version, c.sha256],
    );
  }
  return consents;
}

async function requestCreate(client: PoolClient, input: SignupInput): Promise<string> {
  const res = await asSignup<{ outcome: string }>(client, REQUEST_CREATE_SQL, params(input));
  const outcome = res.rows[0]?.outcome;
  if (outcome === undefined) throw new Error('signup_request_create returned no row');
  return outcome;
}

interface Opened {
  tenant_id: string;
  slug: string;
  email: string;
  tenant_name: string;
}

async function complete(client: PoolClient, tokenHash: string): Promise<Opened[]> {
  return (await asSignup<Opened>(client, COMPLETE_15D_SQL, [tokenHash])).rows;
}

async function insertFingerprint(
  client: PoolClient,
  emailHmac: string,
  ipHmac: string | null,
  age: string,
): Promise<void> {
  await client.query(
    `INSERT INTO signup_fingerprints (email_hmac, ip_hmac, tenant_id, created_at)
     VALUES ($1, $2, $3, now() - $4::interval)`,
    [emailHmac, ipHmac, randomUUID(), age],
  );
}

async function count(client: PoolClient, text: string, values: unknown[]): Promise<number> {
  const res = await client.query<{ n: number }>(text, values);
  return res.rows[0]?.n ?? -1;
}

/** Tables this file may touch; "left no rows behind" compares them before/after. */
// Only tables no other test file commits to (tenants/users would race parallel CI files).
const TRACKED_TABLES = [...TABLES, 'legal_acceptances', 'legal_document_versions'] as const;
let countsBefore: Record<string, number> = {};

async function tableCounts(pool: Pool): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const table of TRACKED_TABLES) {
    const res = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`);
    out[table] = res.rows[0]?.n ?? -1;
  }
  return out;
}

/** A tenant with this display name exists? (0-row cases must create none.) */
async function tenantNamed(client: PoolClient, name: string): Promise<number> {
  return count(client, 'SELECT count(*)::int AS n FROM tenants WHERE name = $1', [name]);
}

/** Per-transaction call counter for the replaced slug suffix (nextval survives subtransaction rollback). */
async function installSuffixCounter(client: PoolClient, body: string): Promise<void> {
  await client.query('CREATE TEMP SEQUENCE signup_test_suffix_calls');
  // signup_complete runs as its owner; the replaced suffix function runs as that owner too.
  const owner = await client.query<{ owner: string }>(
    "SELECT pg_get_userbyid(proowner) AS owner FROM pg_proc WHERE proname = 'signup_complete'",
  );
  await client.query(`GRANT USAGE ON SEQUENCE signup_test_suffix_calls TO "${owner.rows[0]?.owner ?? 'postgres'}"`);
  await client.query(`CREATE OR REPLACE FUNCTION public.signup_slug_suffix() RETURNS text
    LANGUAGE sql VOLATILE SET search_path = pg_catalog, pg_temp AS $fn$ ${body} $fn$`);
}

async function suffixCalls(client: PoolClient): Promise<number> {
  return count(client, 'SELECT last_value::int AS n FROM signup_test_suffix_calls', []);
}

describe.skipIf(DB_URL === undefined || DB_URL.length === 0)('ADR-055 PR-1 — signup schema (mig 079)', () => {
  beforeAll(async () => {
    ctx.pool = createPool({ connectionString: DB_URL ?? '', max: 3 });
    ctx.appPool = createAppTenantPool(DB_URL ?? '');
    ctx.signupPool = createAppSignupPool(DB_URL ?? '');
    ctx.cronPool = createCronPurgerPool(DB_URL ?? '');
    countsBefore = await tableCounts(ctx.pool);
  });

  afterAll(async () => {
    await ctx.signupPool?.end();
    await ctx.appPool?.end();
    await ctx.cronPool?.end();
    await ctx.pool?.end();
  });

  describe('privileges (K3.1, K3.6)', () => {
    it('the pools really run as app_tenant / app_signup', async () => {
      const app = await must('appPool').query<{ u: string }>('SELECT current_user AS u');
      const signup = await must('signupPool').query<{ u: string }>('SELECT current_user AS u');
      expect(app.rows[0]?.u).toBe('app_tenant');
      expect(signup.rows[0]?.u).toBe('app_signup');
    });

    for (const poolName of ['appPool', 'signupPool'] as const) {
      for (const table of TABLES) {
        it(`${poolName}: every command on ${table} → 42501`, async () => {
          const pool = must(poolName);
          const statements = [
            `SELECT 1 FROM ${table} LIMIT 1`,
            `INSERT INTO ${table} DEFAULT VALUES`,
            `UPDATE ${table} SET created_at = created_at WHERE false`,
            `DELETE FROM ${table} WHERE false`,
            `TRUNCATE ${table}`,
          ];
          for (const statement of statements) {
            expect(await pgCode(() => pool.query(statement)), statement).toBe('42501');
          }
        });
      }
    }

    it('app_signup has no privilege on existing tables either (tenants, users, tenant_subscriptions, audit_logs)', async () => {
      for (const table of ['tenants', 'users', 'tenant_subscriptions', 'audit_logs', 'legal_acceptances']) {
        expect(await pgCode(() => must('signupPool').query(`SELECT 1 FROM ${table} LIMIT 1`)), table).toBe('42501');
      }
    });

    it('app_tenant and cron_purger cannot call either function → 42501', async () => {
      const input = buildInput([]);
      for (const pool of [must('appPool'), must('cronPool')]) {
        expect(await pgCode(() => pool.query(REQUEST_CREATE_SQL, params(input)))).toBe('42501');
        expect(await pgCode(() => pool.query(COMPLETE_15D_SQL, [hex64()]))).toBe('42501');
      }
    });

    it('cron_purger: SELECT + DELETE on all three, UPDATE only on signup_fingerprints.ip_hmac', async () => {
      const cron = must('cronPool');
      for (const table of TABLES) {
        await expect(cron.query(`SELECT 1 FROM ${table} LIMIT 1`)).resolves.toBeDefined();
        await expect(cron.query(`DELETE FROM ${table} WHERE false`)).resolves.toBeDefined();
        expect(await pgCode(() => cron.query(`INSERT INTO ${table} DEFAULT VALUES`)), table).toBe('42501');
      }
      await expect(cron.query('UPDATE signup_fingerprints SET ip_hmac = NULL WHERE false')).resolves.toBeDefined();
      expect(
        await pgCode(() => cron.query('UPDATE signup_fingerprints SET email_hmac = email_hmac WHERE false')),
      ).toBe('42501');
      expect(
        await pgCode(() => cron.query('UPDATE signup_requests SET email = email WHERE false')),
      ).toBe('42501');
    });

    it('both functions: SECURITY DEFINER, search_path pinned with pg_temp LAST', async () => {
      const res = await must('pool').query<{ proname: string; prosecdef: boolean; proconfig: string[] }>(
        `SELECT proname, prosecdef, proconfig FROM pg_proc
          WHERE proname IN ('signup_request_create', 'signup_complete') ORDER BY proname`,
      );
      expect(res.rows).toEqual([
        { proname: 'signup_complete', prosecdef: true, proconfig: ['search_path=pg_catalog, public, pg_temp'] },
        { proname: 'signup_request_create', prosecdef: true, proconfig: ['search_path=pg_catalog, public, pg_temp'] },
      ]);
    });
  });

  describe('signup_request_create (K3.2 + ADR-057 K6.2)', () => {
    it('ok → one pending row, 24 h, consents stored as given', async () => {
      await inRolledBackTx(async (c) => {
        const input = buildInput(await publishRegister(c));
        expect(await requestCreate(c, input)).toBe('ok');
        const res = await c.query<{ email: string; consents: unknown; ttl_ok: boolean }>(
          `SELECT email, consents, expires_at = created_at + interval '24 hours' AS ttl_ok
             FROM signup_requests WHERE token_hash = $1`,
          [input.tokenHash],
        );
        expect(res.rows).toEqual([{ email: input.email, consents: input.consents, ttl_ok: true }]);
      });
    });

    it('email_trial_used: the same e-mail fingerprint within 24 months; older than 24 months → ok', async () => {
      await inRolledBackTx(async (c) => {
        const consents = await publishRegister(c);
        const used = buildInput(consents);
        await insertFingerprint(c, used.emailHmac, null, '23 months');
        expect(await requestCreate(c, used)).toBe('email_trial_used');
        expect(await count(c, 'SELECT count(*)::int AS n FROM signup_requests WHERE email_hmac = $1', [used.emailHmac])).toBe(0);

        const expired = buildInput(consents);
        await insertFingerprint(c, expired.emailHmac, null, '25 months');
        expect(await requestCreate(c, expired)).toBe('ok');
      });
    });

    it('ip_quota: 3 completed signups from one IP in 30 days pass, the 4th is refused; older ones do not count', async () => {
      await inRolledBackTx(async (c) => {
        const consents = await publishRegister(c);
        const ip = hex64();
        await insertFingerprint(c, hex64(), ip, '1 day');
        await insertFingerprint(c, hex64(), ip, '29 days');
        await insertFingerprint(c, hex64(), ip, '31 days');
        // Two in the window → the third application passes.
        expect(await requestCreate(c, buildInput(consents, { ipHmac: ip }))).toBe('ok');
        await insertFingerprint(c, hex64(), ip, '2 days');
        // Three in the window → the fourth is refused.
        expect(await requestCreate(c, buildInput(consents, { ipHmac: ip }))).toBe('ip_quota');
      });
    });

    it('invite_invalid: unknown / expired / used invite; a valid invite passes', async () => {
      await inRolledBackTx(async (c) => {
        const consents = await publishRegister(c);
        const [valid, expired, used] = [hex64(), hex64(), hex64()];
        await c.query(
          `INSERT INTO signup_invites (invite_hash, created_at, expires_at, used_at, used_tenant_id) VALUES
             ($1, now() - interval '1 day', now() + interval '6 days', NULL, NULL),
             ($2, now() - interval '8 days', now() - interval '1 day', NULL, NULL),
             ($3, now() - interval '1 day', now() + interval '6 days', now(), $4)`,
          [valid, expired, used, randomUUID()],
        );
        for (const inviteHash of [hex64(), expired, used]) {
          expect(await requestCreate(c, buildInput(consents, { inviteHash }))).toBe('invite_invalid');
        }
        expect(await requestCreate(c, buildInput(consents, { inviteHash: valid }))).toBe('ok');
      });
    });

    it('consent_stale: a superseded or unknown version/digest is refused', async () => {
      await inRolledBackTx(async (c) => {
        const current = await publishRegister(c);
        const [terms, privacy] = current;
        if (terms === undefined || privacy === undefined) throw new Error('register fixture');
        const oldSha = hex64();
        await c.query(
          `INSERT INTO legal_document_versions (document_kind, document_version, content_sha256, published_at, superseded_at)
           VALUES ('terms', '2026-11-01', $1, now() - interval '30 days', now() - interval '1 day')`,
          [oldSha],
        );
        const superseded = [{ kind: 'terms', version: '2026-11-01', sha256: oldSha }, privacy];
        const unknown = [{ ...terms, sha256: hex64() }, privacy];
        expect(await requestCreate(c, buildInput(superseded as ConsentItem[]))).toBe('consent_stale');
        expect(await requestCreate(c, buildInput(unknown))).toBe('consent_stale');
      });
    });

    it('K1.5: a new application for the same e-mail replaces the pending one', async () => {
      await inRolledBackTx(async (c) => {
        const consents = await publishRegister(c);
        const other = buildInput(consents);
        const first = buildInput(consents);
        const second = buildInput(consents, { emailHmac: first.emailHmac });
        expect(await requestCreate(c, other)).toBe('ok');
        expect(await requestCreate(c, first)).toBe('ok');
        expect(await requestCreate(c, second)).toBe('ok');
        const res = await c.query<{ token_hash: string }>(
          'SELECT token_hash FROM signup_requests WHERE email_hmac = $1',
          [first.emailHmac],
        );
        expect(res.rows).toEqual([{ token_hash: second.tokenHash }]);
        expect(await complete(c, first.tokenHash)).toEqual([]);
        // Another e-mail's pending application survives the K1.5 DELETE …
        const pendingOther = 'SELECT count(*)::int AS n FROM signup_requests WHERE token_hash = $1';
        expect(await count(c, pendingOther, [other.tokenHash])).toBe(1);
        // … and signup_complete's final DELETE of `second`.
        expect(await complete(c, second.tokenHash)).toHaveLength(1);
        expect(await count(c, pendingOther, [other.tokenHash])).toBe(1);
      });
    });

    it('a refused application (ip_quota / invite_invalid / consent_stale) keeps the same e-mail\'s earlier pending row', async () => {
      await inRolledBackTx(async (c) => {
        const consents = await publishRegister(c);
        const [terms, privacy] = consents;
        if (terms === undefined || privacy === undefined) throw new Error('register fixture');
        const earlier = buildInput(consents);
        expect(await requestCreate(c, earlier)).toBe('ok');
        const busyIp = hex64();
        for (let i = 0; i < 3; i += 1) await insertFingerprint(c, hex64(), busyIp, '1 day');
        const refused: Array<[string, Partial<SignupInput>]> = [
          ['ip_quota', { ipHmac: busyIp }],
          ['invite_invalid', { inviteHash: hex64() }],
          ['consent_stale', { consents: [{ ...terms, sha256: hex64() }, privacy] }],
        ];
        for (const [outcome, override] of refused) {
          const retry = buildInput(consents, { ...override, emailHmac: earlier.emailHmac });
          expect(await requestCreate(c, retry)).toBe(outcome);
          const res = await c.query<{ token_hash: string }>(
            'SELECT token_hash FROM signup_requests WHERE email_hmac = $1',
            [earlier.emailHmac],
          );
          expect(res.rows, outcome).toEqual([{ token_hash: earlier.tokenHash }]);
        }
      });
    });

    it('validates its own parameters (K3.5): every malformed input → 22023, nothing written', async () => {
      await inRolledBackTx(async (c) => {
        const consents = await publishRegister(c);
        const [terms, privacy] = consents;
        if (terms === undefined || privacy === undefined) throw new Error('register fixture');
        const bad: Array<[string, Partial<SignupInput>]> = [
          ['upper-case e-mail', { email: 'Kayit@Example.com' }],
          ['e-mail without domain dot', { email: 'kayit@example' }],
          ['e-mail > 254', { email: `${'a'.repeat(250)}@b.co` }],
          ['non-ASCII e-mail', { email: 'kayıt@örnek.com' }],
          ['not bcrypt', { passwordHash: 'plain-text-password' }],
          // Cost limited to 10–14 (security review L1); the app uses 12.
          ['bcrypt cost 04', { passwordHash: BCRYPT.replace('$12$', '$04$') }],
          ['bcrypt cost 31', { passwordHash: BCRYPT.replace('$12$', '$31$') }],
          ['RLO (U+202E) in name', { tenantName: 'Pide‮Salonu' }],
          ['zero-width space (U+200B) in name', { tenantName: 'Pide​Salonu' }],
          ['soft hyphen (U+00AD) in name', { tenantName: 'Pide­Salonu' }],
          ['BOM (U+FEFF) in name', { tenantName: '﻿Pide' }],
          ['empty name', { tenantName: '' }],
          ['blank name', { tenantName: '   ' }],
          ['name > 80', { tenantName: 'a'.repeat(81) }],
          ['control character in name', { tenantName: 'Pide\u0007Salonu' }],
          ['upper-case hmac', { emailHmac: hex64().toUpperCase() }],
          ['short ip hmac', { ipHmac: 'abc' }],
          ['bad token hash', { tokenHash: 'z'.repeat(64) }],
          ['bad invite hash', { inviteHash: 'not-a-hash' }],
          ['consents not an array', { consents: { terms } }],
          ['one consent', { consents: [terms] }],
          ['three consents', { consents: [terms, privacy, terms] }],
          ['same kind twice', { consents: [terms, { ...terms, sha256: hex64() }] }],
          ['extra key', { consents: [{ ...terms, extra: 'x' }, privacy] }],
          ['missing key', { consents: [{ kind: 'terms', version: terms.version }, privacy] }],
          ['unknown kind', { consents: [{ ...terms, kind: 'cookies' }, privacy] }],
          ['version not a string', { consents: [{ ...terms, version: 20261204 }, privacy] }],
          ['oversized consents', { consents: [{ ...terms, version: `2026-12-04.${'9'.repeat(1100)}` }, privacy] }],
        ];
        for (const [label, override] of bad) {
          const input = buildInput(consents, override);
          expect(await pgCode(() => asSignup(c, REQUEST_CREATE_SQL, params(input))), label).toBe('22023');
        }
        expect(await count(c, 'SELECT count(*)::int AS n FROM signup_requests', [])).toBe(0);
        // Both ends of the cost window pass.
        for (const cost of ['$10$', '$14$']) {
          expect(await requestCreate(c, buildInput(consents, { passwordHash: BCRYPT.replace('$12$', cost) })), cost).toBe('ok');
        }
      });
    });
  });

  describe('signup_complete (K3.3 + ADR-057 K6.3)', () => {
    it('happy path: business + settings + admin + trial + 2 consents + fingerprint + 2 audit rows, request deleted', async () => {
      await inRolledBackTx(async (c) => {
        const consents = await publishRegister(c);
        const input = buildInput(consents, { tenantName: 'Çağrı Şişli Pide & Kebap Salonu' });
        expect(await requestCreate(c, input)).toBe('ok');
        const created = await c.query<{ created_at: Date }>(
          'SELECT created_at FROM signup_requests WHERE token_hash = $1',
          [input.tokenHash],
        );
        const requestedAt = created.rows[0]?.created_at;

        const opened = await complete(c, input.tokenHash);
        expect(opened).toHaveLength(1);
        // mig 080: the contact columns the API needs for the welcome + owner e-mails.
        expect(opened[0]).toMatchObject({ email: input.email, tenant_name: input.tenantName });
        const { tenant_id: tenantId, slug } = opened[0] ?? { tenant_id: '', slug: '' };
        // K2.1: Turkish letters simplified, non [a-z0-9] → '-', base ≤ 27, + 4-char suffix.
        expect(slug).toMatch(/^cagri-sisli-pide-kebap-salo-[a-z0-9]{4}$/);
        expect(slug).toMatch(SLUG_CHECK);

        const tenant = await c.query('SELECT name, slug FROM tenants WHERE id = $1', [tenantId]);
        expect(tenant.rows).toEqual([{ name: input.tenantName, slug }]);
        const settings = await c.query('SELECT timezone FROM tenant_settings WHERE tenant_id = $1', [tenantId]);
        expect(settings.rows).toEqual([{ timezone: 'Europe/Istanbul' }]);
        const users = await c.query<{ id: string }>(
          'SELECT id, role, username, email, password_hash FROM users WHERE tenant_id = $1',
          [tenantId],
        );
        expect(users.rows).toEqual([
          { id: expect.any(String), role: 'admin', username: 'admin', email: input.email, password_hash: BCRYPT },
        ]);
        const userId = users.rows[0]?.id;
        const sub = await c.query<{ status: string; in_window: boolean; trial_ends_at: Date }>(
          `SELECT status, trial_ends_at = now() + interval '15 days' AS in_window, trial_ends_at
             FROM tenant_subscriptions WHERE tenant_id = $1`,
          [tenantId],
        );
        expect(sub.rows).toEqual([{ status: 'trial', in_window: true, trial_ends_at: expect.any(Date) }]);
        const storedTrialEnd = sub.rows[0]?.trial_ends_at.toISOString();

        const acceptances = await c.query(
          `SELECT user_id, email_hmac, ip_hmac, document_kind, document_version, content_sha256, accepted_at, via
             FROM legal_acceptances WHERE tenant_id = $1 ORDER BY document_kind`,
          [tenantId],
        );
        expect(acceptances.rows).toEqual(
          [...consents]
            .sort((a, b) => a.kind.localeCompare(b.kind))
            .map((item) => ({
              user_id: userId,
              email_hmac: input.emailHmac,
              ip_hmac: input.ipHmac,
              document_kind: item.kind,
              document_version: item.version,
              content_sha256: item.sha256,
              accepted_at: requestedAt,
              via: 'signup',
            })),
        );
        const fingerprints = await c.query(
          'SELECT email_hmac, ip_hmac FROM signup_fingerprints WHERE tenant_id = $1',
          [tenantId],
        );
        expect(fingerprints.rows).toEqual([{ email_hmac: input.emailHmac, ip_hmac: input.ipHmac }]);

        const audit = await c.query<{ event_type: string; actor_user_id: string; payload: Record<string, unknown> }>(
          `SELECT event_type, actor_user_id, payload FROM audit_logs WHERE tenant_id = $1 ORDER BY event_type`,
          [tenantId],
        );
        expect(audit.rows.map((r) => r.event_type)).toEqual(['subscription.created', 'tenant.created']);
        for (const row of audit.rows) {
          expect(row.actor_user_id).toBe(userId);
          const allowed: readonly string[] = ALLOWED_KEYS[row.event_type as keyof typeof ALLOWED_KEYS];
          for (const key of Object.keys(row.payload)) expect(allowed, `${row.event_type}.${key}`).toContain(key);
        }
        expect(audit.rows[1]?.payload).toEqual({ via: 'signup', mode: 'open' });
        // Same instant and same `toISOString()` form as the stored subscription row.
        expect(storedTrialEnd).toBeDefined();
        expect(audit.rows[0]?.payload).toEqual({ status: 'trial', via: 'signup', trial_ends_at: storedTrialEnd });

        // K10: no printer / Caller ID key is issued at signup.
        for (const table of ['agents', 'agent_registration_keys', 'caller_bridge_keys']) {
          expect(await count(c, `SELECT count(*)::int AS n FROM ${table} WHERE tenant_id = $1`, [tenantId]), table).toBe(0);
        }
        expect(await count(c, 'SELECT count(*)::int AS n FROM signup_requests WHERE token_hash = $1', [input.tokenHash])).toBe(0);
        // The token is single-use.
        expect(await complete(c, input.tokenHash)).toEqual([]);
      });
    });

    it('invite mode: the invite is marked used with the new tenant and cannot be used again', async () => {
      await inRolledBackTx(async (c) => {
        const consents = await publishRegister(c);
        const invite = hex64();
        await c.query(
          "INSERT INTO signup_invites (invite_hash, expires_at) VALUES ($1, now() + interval '7 days')",
          [invite],
        );
        const input = buildInput(consents, { inviteHash: invite });
        expect(await requestCreate(c, input)).toBe('ok');
        const [opened] = await complete(c, input.tokenHash);
        const used = await c.query('SELECT used_tenant_id, used_at IS NOT NULL AS used FROM signup_invites WHERE invite_hash = $1', [invite]);
        expect(used.rows).toEqual([{ used_tenant_id: opened?.tenant_id, used: true }]);
        const audit = await c.query(
          "SELECT payload FROM audit_logs WHERE tenant_id = $1 AND event_type = 'tenant.created'",
          [opened?.tenant_id],
        );
        expect(audit.rows).toEqual([{ payload: { via: 'signup', mode: 'invite' } }]);
        expect(await requestCreate(c, buildInput(consents, { inviteHash: invite }))).toBe('invite_invalid');
      });
    });

    it('slug: a name without any [a-z0-9] gets the base "isletme"', async () => {
      await inRolledBackTx(async (c) => {
        const input = buildInput(await publishRegister(c), { tenantName: '☕ — ★' });
        expect(await requestCreate(c, input)).toBe('ok');
        const [opened] = await complete(c, input.tokenHash);
        expect(opened?.slug).toMatch(/^isletme-[a-z0-9]{4}$/);
      });
    });

    it('slug: Turkish transliteration (İ I Ş Ö ö Ü ü ç) and no "--" when the 27th character is a separator', async () => {
      await inRolledBackTx(async (c) => {
        const consents = await publishRegister(c);
        const cases: Array<[string, RegExp]> = [
          // 27 chars exactly after simplification.
          ['İzmir IŞIK Ödül özü Üzüm üç', /^izmir-isik-odul-ozu-uzum-uc-[a-z0-9]{4}$/],
          // 26 letters + separator at position 27 → the cut leaves a trailing '-' that must go.
          ['abcdefghijklmnopqrstuvwxyz Pide', /^abcdefghijklmnopqrstuvwxyz-[a-z0-9]{4}$/],
        ];
        for (const [tenantName, expected] of cases) {
          const input = buildInput(consents, { tenantName });
          expect(await requestCreate(c, input)).toBe('ok');
          const [opened] = await complete(c, input.tokenHash);
          expect(opened?.slug, tenantName).toMatch(expected);
          expect(opened?.slug, tenantName).not.toContain('--');
          expect(opened?.slug, tenantName).toMatch(SLUG_CHECK);
        }
      });
    });

    it('consent version superseded AFTER the application → still completes (K6.3: "in the register", not "current")', async () => {
      await inRolledBackTx(async (c) => {
        const consents = await publishRegister(c);
        const input = buildInput(consents);
        expect(await requestCreate(c, input)).toBe('ok');
        await c.query(
          "UPDATE legal_document_versions SET superseded_at = now() WHERE document_kind = 'terms' AND content_sha256 = $1",
          [consents[0]?.sha256],
        );
        const [opened] = await complete(c, input.tokenHash);
        expect(opened).toBeDefined();
        expect(
          await count(c, 'SELECT count(*)::int AS n FROM legal_acceptances WHERE tenant_id = $1', [opened?.tenant_id]),
        ).toBe(2);
      });
    });

    it('0 rows and nothing written: unknown token, expired request, e-mail used meanwhile, used / expired / deleted invite', async () => {
      await inRolledBackTx(async (c) => {
        const consents = await publishRegister(c);
        expect(await complete(c, hex64())).toEqual([]);

        const expired = buildInput(consents, { tenantName: 'Süresi Geçmiş' });
        await c.query(
          `INSERT INTO signup_requests (email, password_hash, tenant_name, consents, email_hmac, ip_hmac, token_hash, created_at, expires_at)
           VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, now() - interval '25 hours', now() - interval '1 hour')`,
          [expired.email, BCRYPT, expired.tenantName, JSON.stringify(consents), expired.emailHmac, expired.ipHmac, expired.tokenHash],
        );
        expect(await complete(c, expired.tokenHash)).toEqual([]);
        expect(await tenantNamed(c, expired.tenantName)).toBe(0);

        const raced = buildInput(consents, { tenantName: 'Yarış Lokanta' });
        expect(await requestCreate(c, raced)).toBe('ok');
        await insertFingerprint(c, raced.emailHmac, null, '1 minute');
        expect(await complete(c, raced.tokenHash)).toEqual([]);
        expect(await tenantNamed(c, raced.tenantName)).toBe(0);

        const inviteState = async (hash: string): Promise<unknown[]> =>
          (await c.query('SELECT expires_at, used_at, used_tenant_id FROM signup_invites WHERE invite_hash = $1', [hash])).rows;
        const invited = async (tenantName: string): Promise<[SignupInput, string]> => {
          const hash = hex64();
          await c.query(
            "INSERT INTO signup_invites (invite_hash, created_at, expires_at) VALUES ($1, now() - interval '2 days', now() + interval '7 days')",
            [hash],
          );
          const input = buildInput(consents, { inviteHash: hash, tenantName });
          expect(await requestCreate(c, input)).toBe('ok');
          return [input, hash];
        };

        const [usedInput, usedHash] = await invited('Kullanılmış Davet');
        await c.query('UPDATE signup_invites SET used_at = now(), used_tenant_id = $2 WHERE invite_hash = $1', [usedHash, randomUUID()]);
        const usedBefore = await inviteState(usedHash);
        expect(await complete(c, usedInput.tokenHash)).toEqual([]);
        expect(await inviteState(usedHash)).toEqual(usedBefore);
        expect(await tenantNamed(c, usedInput.tenantName)).toBe(0);

        const [expiredInput, expiredHash] = await invited('Süresi Geçmiş Davet');
        await c.query("UPDATE signup_invites SET expires_at = now() - interval '1 hour' WHERE invite_hash = $1", [expiredHash]);
        const expiredBefore = await inviteState(expiredHash);
        expect(await complete(c, expiredInput.tokenHash)).toEqual([]);
        expect(await inviteState(expiredHash)).toEqual(expiredBefore);
        expect(await tenantNamed(c, expiredInput.tenantName)).toBe(0);

        const [deletedInput, deletedHash] = await invited('Silinmiş Davet');
        await c.query('DELETE FROM signup_invites WHERE invite_hash = $1', [deletedHash]);
        expect(await complete(c, deletedInput.tokenHash)).toEqual([]);
        expect(await tenantNamed(c, deletedInput.tenantName)).toBe(0);
      });
    });

    it('trial end outside now()+14 d < x ≤ now()+16 d (or NULL) → RAISE 22023; both ends accepted', async () => {
      await inRolledBackTx(async (c) => {
        const consents = await publishRegister(c);
        const input = buildInput(consents);
        expect(await requestCreate(c, input)).toBe('ok');
        for (const end of ["now() + interval '14 days'", "now() + interval '16 days 1 second'", 'NULL', 'now()']) {
          expect(
            await pgCode(() => asSignup(c, `SELECT * FROM public.signup_complete($1, ${end})`, [input.tokenHash])),
            end,
          ).toBe('22023');
        }
        const upper = await asSignup<Opened>(c, "SELECT * FROM public.signup_complete($1, now() + interval '16 days')", [
          input.tokenHash,
        ]);
        expect(upper.rows).toHaveLength(1);
        const lowerInput = buildInput(consents);
        expect(await requestCreate(c, lowerInput)).toBe('ok');
        const lower = await asSignup<Opened>(
          c,
          "SELECT * FROM public.signup_complete($1, now() + interval '14 days 1 second')",
          [lowerInput.tokenHash],
        );
        expect(lower.rows).toHaveLength(1);
      });
    });

    it('malformed token hash → RAISE 22023', async () => {
      await inRolledBackTx(async (c) => {
        for (const token of ['z'.repeat(64), 'abc', hex64().toUpperCase()]) {
          expect(await pgCode(() => asSignup(c, COMPLETE_15D_SQL, [token])), token).toBe('22023');
        }
        expect(await pgCode(() => asSignup(c, COMPLETE_15D_SQL, [null]))).toBe('22023');
      });
    });

    it('atomic (autocommit): a failure in the middle (consented version missing from the register) leaves NO row', async () => {
      // Autocommit on purpose: nothing outside the failing statement can roll it back.
      // The request is inserted directly (signup_request_create would refuse it).
      const input = buildInput(
        [
          { kind: 'terms', version: '2026-12-04', sha256: hex64() },
          { kind: 'privacy_notice', version: '2026-12-04', sha256: hex64() },
        ],
        { tenantName: `Atomik ${randomUUID().slice(0, 8)}`, inviteHash: hex64() },
      );
      const pool = must('pool');
      const tenantCreated = "SELECT count(*)::int AS n FROM audit_logs WHERE event_type = 'tenant.created'";
      const auditBefore = (await pool.query<{ n: number }>(tenantCreated)).rows[0]?.n;
      await pool.query(
        "INSERT INTO signup_invites (invite_hash, created_at, expires_at) VALUES ($1, now() - interval '1 day', now() + interval '7 days')",
        [input.inviteHash],
      );
      await pool.query(
        `INSERT INTO signup_requests (email, password_hash, tenant_name, consents, email_hmac, ip_hmac, token_hash, invite_hash, expires_at)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, now() + interval '24 hours')`,
        [input.email, BCRYPT, input.tenantName, JSON.stringify(input.consents), input.emailHmac, input.ipHmac, input.tokenHash, input.inviteHash],
      );
      try {
        // A distinctive trial end identifies a leaked subscription row.
        const trialEnd = new Date(Date.now() + 15 * 86_400_000 + 123);
        const error = await rejection(() =>
          must('signupPool').query('SELECT * FROM public.signup_complete($1, $2)', [input.tokenHash, trialEnd]),
        );
        expect(error).toMatchObject({ code: '23503', message: expect.stringContaining('kütükte yok') });
        expect(await pool.query('SELECT 1 FROM tenants WHERE name = $1', [input.tenantName])).toMatchObject({ rowCount: 0 });
        expect(await pool.query('SELECT 1 FROM users WHERE email = $1', [input.email])).toMatchObject({ rowCount: 0 });
        expect(
          await pool.query('SELECT 1 FROM tenant_subscriptions WHERE trial_ends_at = $1', [trialEnd]),
        ).toMatchObject({ rowCount: 0 });
        // tenant_settings rows need a tenants row (FK) — and no tenant with this name exists.
        expect(
          await pool.query(
            'SELECT 1 FROM tenant_settings ts WHERE NOT EXISTS (SELECT 1 FROM tenants t WHERE t.id = ts.tenant_id)',
          ),
        ).toMatchObject({ rowCount: 0 });
        expect((await pool.query<{ n: number }>(tenantCreated)).rows[0]?.n).toBe(auditBefore);
        expect(
          await pool.query("SELECT 1 FROM audit_logs WHERE payload->>'trial_ends_at' = $1", [trialEnd.toISOString()]),
        ).toMatchObject({ rowCount: 0 });
        expect(
          await pool.query('SELECT 1 FROM signup_fingerprints WHERE email_hmac = $1', [input.emailHmac]),
        ).toMatchObject({ rowCount: 0 });
        expect(
          await pool.query('SELECT 1 FROM legal_acceptances WHERE email_hmac = $1', [input.emailHmac]),
        ).toMatchObject({ rowCount: 0 });
        // The invite was marked used before the failure — the mark is gone too.
        expect(
          (await pool.query('SELECT used_at, used_tenant_id FROM signup_invites WHERE invite_hash = $1', [input.inviteHash])).rows,
        ).toEqual([{ used_at: null, used_tenant_id: null }]);
        // The application itself survives (it was not consumed).
        expect(
          await pool.query('SELECT 1 FROM signup_requests WHERE token_hash = $1', [input.tokenHash]),
        ).toMatchObject({ rowCount: 1 });
      } finally {
        await pool.query('DELETE FROM signup_requests WHERE token_hash = $1', [input.tokenHash]);
        await pool.query('DELETE FROM signup_invites WHERE invite_hash = $1', [input.inviteHash]);
      }
    });

    it('atomic (latest failure point): the 2nd consent missing → after the 1st acceptance row, everything is undone', async () => {
      await inRolledBackTx(async (c) => {
        // REPEATABLE READ: counts below cannot move because of other test files.
        await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
        const [terms] = await publishRegister(c);
        if (terms === undefined) throw new Error('register fixture');
        const invite = hex64();
        await c.query(
          "INSERT INTO signup_invites (invite_hash, created_at, expires_at) VALUES ($1, now() - interval '1 day', now() + interval '7 days')",
          [invite],
        );
        // terms first (in the register) → one legal_acceptances row is written, then privacy fails.
        const input = buildInput(
          [terms, { kind: 'privacy_notice', version: '2026-12-04', sha256: hex64() }],
          { inviteHash: invite },
        );
        await c.query(
          `INSERT INTO signup_requests (email, password_hash, tenant_name, consents, email_hmac, ip_hmac, token_hash, invite_hash, expires_at)
           VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, now() + interval '24 hours')`,
          [input.email, BCRYPT, input.tenantName, JSON.stringify(input.consents), input.emailHmac, input.ipHmac, input.tokenHash, invite],
        );
        const tables = ['tenants', 'tenant_settings', 'users', 'tenant_subscriptions', 'legal_acceptances', 'signup_fingerprints', 'audit_logs'];
        const counts = async (): Promise<number[]> =>
          Promise.all(tables.map((t) => count(c, `SELECT count(*)::int AS n FROM ${t}`, [])));
        const before = await counts();
        const error = await rejection(() => asSignup(c, COMPLETE_15D_SQL, [input.tokenHash]));
        expect(error).toMatchObject({ code: '23503', message: expect.stringContaining('privacy_notice') });
        expect(await counts()).toEqual(before);
        expect(
          (await c.query('SELECT used_at, used_tenant_id FROM signup_invites WHERE invite_hash = $1', [invite])).rows,
        ).toEqual([{ used_at: null, used_tenant_id: null }]);
      });
    });

    it('slug collision: retries with a new suffix; 5 collisions in a row → RAISE after exactly 5 attempts', async () => {
      await inRolledBackTx(async (c) => {
        const consents = await publishRegister(c);
        // Deterministic suffix, replaced only inside this rolled-back transaction
        // (DDL is transactional): 'aaaa' on the first call, 'bbbb' after.
        await installSuffixCounter(
          c,
          "SELECT CASE WHEN nextval('pg_temp.signup_test_suffix_calls') = 1 THEN 'aaaa' ELSE 'bbbb' END",
        );
        await c.query("INSERT INTO tenants (id, name, slug) VALUES ($1, 'Çakışma', 'cakisma-pide-aaaa')", [randomUUID()]);
        const retried = buildInput(consents, { tenantName: 'Çakışma Pide' });
        expect(await requestCreate(c, retried)).toBe('ok');
        const [opened] = await complete(c, retried.tokenHash);
        expect(opened?.slug).toBe('cakisma-pide-bbbb');
        expect(await suffixCalls(c)).toBe(2);

        // Always the colliding 'bbbb' now (sequence keeps counting across the failure).
        const callsBefore = await suffixCalls(c);
        const stuck = buildInput(consents, { tenantName: 'Çakışma Pide' });
        expect(await requestCreate(c, stuck)).toBe('ok');
        const error = await rejection(() => asSignup(c, COMPLETE_15D_SQL, [stuck.tokenHash]));
        expect(error).toMatchObject({ message: expect.stringContaining('5 denemede üretilemedi') });
        expect((await suffixCalls(c)) - callsBefore).toBe(5);
      });
    });

    it('only INSERTs: every existing tenants / users / tenant_subscriptions row is identical before and after', async () => {
      await inRolledBackTx(async (c) => {
        const snapshot = async (): Promise<unknown[]> =>
          (
            await c.query<{ rows: unknown }>(
              `SELECT jsonb_build_object(
                 'tenants', (SELECT jsonb_agg(to_jsonb(t) ORDER BY t.id) FROM tenants t),
                 'users', (SELECT jsonb_agg(to_jsonb(u) ORDER BY u.id) FROM users u),
                 'subscriptions', (SELECT jsonb_agg(to_jsonb(s) ORDER BY s.tenant_id) FROM tenant_subscriptions s)
               ) AS rows`,
            )
          ).rows;
        const consents = await publishRegister(c);
        const input = buildInput(consents);
        expect(await requestCreate(c, input)).toBe('ok');
        const before = await snapshot();
        const [opened] = await complete(c, input.tokenHash);
        expect(opened).toBeDefined();
        // Drop the new tenant's rows, then the rest must be byte-identical.
        const after = await c.query<{ rows: unknown }>(
          `SELECT jsonb_build_object(
             'tenants', (SELECT jsonb_agg(to_jsonb(t) ORDER BY t.id) FROM tenants t WHERE t.id <> $1),
             'users', (SELECT jsonb_agg(to_jsonb(u) ORDER BY u.id) FROM users u WHERE u.tenant_id <> $1),
             'subscriptions', (SELECT jsonb_agg(to_jsonb(s) ORDER BY s.tenant_id) FROM tenant_subscriptions s WHERE s.tenant_id <> $1)
           ) AS rows`,
          [opened?.tenant_id],
        );
        expect(after.rows).toEqual(before);
      });
    });
  });

  it('left no rows behind', async () => {
    expect(await tableCounts(must('pool'))).toEqual(countsBefore);
  });
});
