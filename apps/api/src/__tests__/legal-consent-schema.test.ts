/**
 * ADR-057 PR-1 — `legal_document_versions` + `legal_acceptances` (mig 078)
 * under the REAL roles ([[feedback_rls_test_harness_app_tenant_role]]):
 *   fixture / owner side = superuser pool · `app_tenant` · `cron_purger`.
 *
 * K1.4: every forbidden command → 42501 for app_tenant and cron_purger (the
 * register's app_tenant SELECT is the one allowed read) · the immutability
 * triggers reject UPDATE/DELETE/TRUNCATE even for the superuser (the owner,
 * `migrator`, is weaker than that) · register: only superseded_at NULL→value.
 * K2/K3: FK to the register (no draft / invented version) and the CHECKs.
 *
 * The triggers block DELETE, so fixture rows can never be cleaned up by a
 * statement: every superuser test runs inside BEGIN … ROLLBACK and nothing is
 * ever committed. Role tests never get past the privilege check, so they write
 * nothing either.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool, type PoolClient } from 'pg';
import { createAppTenantPool } from './helpers/appTenantPool';
import { createCronPurgerPool } from './helpers/cronPurgerPool';

const DATABASE_URL = process.env['DATABASE_URL'];
const describeDb = DATABASE_URL ? describe : describe.skip;

const SHA = 'a'.repeat(64);
const HMAC = 'b'.repeat(64);
const VERSION = '2027-01-15';
const IMMUTABLE = /değiştirilemez \(ADR-057/;

const INSERT_VERSION = `INSERT INTO legal_document_versions (document_kind, document_version, content_sha256)
  VALUES ('terms', $1, $2)`;
const INSERT_ACCEPTANCE = `INSERT INTO legal_acceptances
  (tenant_id, user_id, email_hmac, document_kind, document_version, content_sha256, accepted_at, ip_hmac, via)
  VALUES ($1, $2, $3, 'terms', $4, $5, now(), $6, $7)`;

interface PgFailure {
  code: unknown;
  message: string;
}

/** Runs `run` and returns the Postgres error it raised (undefined = it succeeded). */
async function failureOf(run: () => Promise<unknown>): Promise<PgFailure | undefined> {
  try {
    await run();
    return undefined;
  } catch (err: unknown) {
    const code = typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined;
    return { code, message: err instanceof Error ? err.message : String(err) };
  }
}

async function codeOf(run: () => Promise<unknown>): Promise<unknown> {
  return (await failureOf(run))?.code;
}

describeDb('legal consent schema (ADR-057 mig 078)', () => {
  let pool: Pool;
  let appPool: Pool;
  let cronPool: Pool;

  beforeAll(() => {
    pool = new Pool({ connectionString: DATABASE_URL, max: 2 });
    appPool = createAppTenantPool(DATABASE_URL ?? '');
    cronPool = createCronPurgerPool(DATABASE_URL ?? '');
  });

  afterAll(async () => {
    await Promise.all([pool.end(), appPool.end(), cronPool.end()]);
  });

  /**
   * Superuser transaction that is ALWAYS rolled back; `seed` puts one register row
   * and one ledger row in place first. A failing statement aborts the transaction,
   * so each test asserts at most one expected failure (last).
   */
  async function inRolledBackTx(run: (client: PoolClient) => Promise<void>): Promise<void> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(INSERT_VERSION, [VERSION, SHA]);
      await client.query(INSERT_ACCEPTANCE, [randomUUID(), randomUUID(), HMAC, VERSION, SHA, HMAC, 'signup']);
      await run(client);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  }

  describe('roles (K1.1 / K3.3) — every forbidden command → 42501', () => {
    const forbidden = (table: 'legal_acceptances' | 'legal_document_versions'): readonly string[] => [
      table === 'legal_acceptances'
        ? `INSERT INTO legal_acceptances
             (tenant_id, user_id, email_hmac, document_kind, document_version, content_sha256, accepted_at, ip_hmac, via)
           VALUES ('${randomUUID()}', '${randomUUID()}', '${HMAC}', 'terms', '${VERSION}', '${SHA}', now(), '${HMAC}', 'signup')`
        : `INSERT INTO legal_document_versions (document_kind, document_version, content_sha256)
           VALUES ('terms', '${VERSION}', '${SHA}')`,
      `UPDATE ${table} SET document_version = document_version`,
      `DELETE FROM ${table}`,
      `TRUNCATE ${table}`,
    ];

    it('connections really run as app_tenant / cron_purger', async () => {
      const app = await appPool.query<{ u: string }>('SELECT current_user AS u');
      const cron = await cronPool.query<{ u: string }>('SELECT current_user AS u');
      expect(app.rows[0]?.u).toBe('app_tenant');
      expect(cron.rows[0]?.u).toBe('cron_purger');
    });

    for (const table of ['legal_acceptances', 'legal_document_versions'] as const) {
      for (const [roleName, rolePool] of [
        ['app_tenant', (): Pool => appPool],
        ['cron_purger', (): Pool => cronPool],
      ] as const) {
        it(`${roleName}: INSERT / UPDATE / DELETE / TRUNCATE on ${table} → 42501`, async () => {
          for (const statement of forbidden(table)) {
            expect(await codeOf(() => rolePool().query(statement)), statement).toBe('42501');
          }
        });
      }
    }

    it('app_tenant and cron_purger cannot read the ledger; cron_purger cannot read the register', async () => {
      expect(await codeOf(() => appPool.query('SELECT 1 FROM legal_acceptances LIMIT 1'))).toBe('42501');
      expect(await codeOf(() => cronPool.query('SELECT 1 FROM legal_acceptances LIMIT 1'))).toBe('42501');
      expect(await codeOf(() => cronPool.query('SELECT 1 FROM legal_document_versions LIMIT 1'))).toBe('42501');
    });

    it('app_tenant can read the register (startup check, K3.5)', async () => {
      const res = await appPool.query<{ n: number }>('SELECT count(*)::int AS n FROM legal_document_versions');
      expect(typeof res.rows[0]?.n).toBe('number');
    });
  });

  describe('ledger immutability (K1.2) — triggers reject even the superuser', () => {
    it.each([
      ['UPDATE', `UPDATE legal_acceptances SET via = 'reconsent'`],
      ['DELETE', 'DELETE FROM legal_acceptances'],
      ['TRUNCATE', 'TRUNCATE legal_acceptances'],
    ])('%s → restrict_violation from the trigger', async (op, statement) => {
      await inRolledBackTx(async (client) => {
        const failure = await failureOf(() => client.query(statement));
        expect(failure?.code).toBe('23001');
        expect(failure?.message).toMatch(IMMUTABLE);
        expect(failure?.message).toContain(op);
      });
    });
  });

  describe('register (K3.3) — only superseded_at NULL→value', () => {
    it('DELETE → restrict_violation', async () => {
      await inRolledBackTx(async (client) => {
        const failure = await failureOf(() => client.query('DELETE FROM legal_document_versions'));
        expect(failure?.code).toBe('23001');
        expect(failure?.message).toMatch(IMMUTABLE);
      });
    });

    it('TRUNCATE … CASCADE → restrict_violation', async () => {
      await inRolledBackTx(async (client) => {
        const failure = await failureOf(() => client.query('TRUNCATE legal_document_versions CASCADE'));
        expect(failure?.code).toBe('23001');
        expect(failure?.message).toMatch(IMMUTABLE);
      });
    });

    it('superseded_at NULL→value succeeds; a second change of superseded_at is rejected', async () => {
      await inRolledBackTx(async (client) => {
        const first = await client.query(
          `UPDATE legal_document_versions SET superseded_at = now() WHERE document_version = $1`,
          [VERSION],
        );
        expect(first.rowCount).toBe(1);
        const failure = await failureOf(() =>
          client.query(
            `UPDATE legal_document_versions SET superseded_at = now() + interval '1 day' WHERE document_version = $1`,
            [VERSION],
          ),
        );
        expect(failure?.code).toBe('23001');
        expect(failure?.message).toMatch(IMMUTABLE);
      });
    });

    it('changing any other column (even together with superseded_at) is rejected', async () => {
      await inRolledBackTx(async (client) => {
        const failure = await failureOf(() =>
          client.query(
            `UPDATE legal_document_versions
                SET superseded_at = now(), published_at = published_at - interval '1 day'
              WHERE document_version = $1`,
            [VERSION],
          ),
        );
        expect(failure?.code).toBe('23001');
        expect(failure?.message).toMatch(IMMUTABLE);
      });
    });
  });

  describe('FK + CHECKs (K2 / K3.4)', () => {
    it('ledger INSERT with a version not in the register → 23503', async () => {
      await inRolledBackTx(async (client) => {
        expect(
          await codeOf(() =>
            client.query(INSERT_ACCEPTANCE, [randomUUID(), randomUUID(), HMAC, '2099-01-01', SHA, HMAC, 'signup']),
          ),
        ).toBe('23503');
      });
    });

    it.each([
      ['uppercase email_hmac', ['B'.repeat(64), HMAC, 'signup']],
      ['short ip_hmac', [HMAC, 'b'.repeat(63), 'signup']],
      ['via = ops', [HMAC, HMAC, 'ops']],
    ])('ledger %s → 23514', async (_label, [emailHmac, ipHmac, via]) => {
      await inRolledBackTx(async (client) => {
        expect(
          await codeOf(() =>
            client.query(INSERT_ACCEPTANCE, [randomUUID(), randomUUID(), emailHmac, VERSION, SHA, ipHmac, via]),
          ),
        ).toBe('23514');
      });
    });

    it('register: bad sha256 / bad version format → 23514', async () => {
      await inRolledBackTx(async (client) => {
        expect(await codeOf(() => client.query(INSERT_VERSION, ['2027-01-16', 'g'.repeat(64)]))).toBe('23514');
      });
      await inRolledBackTx(async (client) => {
        expect(await codeOf(() => client.query(INSERT_VERSION, ['v1', 'c'.repeat(64)]))).toBe('23514');
      });
    });
  });
});
