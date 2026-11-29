import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql, type Kysely } from 'kysely';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CATALOG_GUARD_POLICY,
  CATALOG_GUARD_ROLES,
  checkCatalog,
  type CatalogGuardPolicy,
  type CatalogSnapshot,
  type CatalogViolation,
} from '../catalog-guard.js';
import { readCatalogSnapshot } from '../catalog-snapshot.js';
import { createPool } from '../connection.js';
import { createKysely } from '../kysely.js';
import type { DB } from '../generated.js';

/**
 * ADR-054 K2.3 — catalog guard against the real, fully migrated database
 * (CI: after `pnpm --filter @restoran-pos/db migrate`, superuser connection).
 *
 * 1. Baseline: zero violations.
 * 2. K6.4 negative controls a–k: each one REALLY grants / creates the forbidden
 *    thing inside a transaction that is always rolled back, then asserts the
 *    exact expected violation (rule + object + role) — not just "something
 *    failed" ([[feedback_negative_control_wrong_reason]]).
 * 3. K1.4: the migration's own `DO` self-check RAISEs after (a) and (c).
 */

const DB_URL = process.env['DATABASE_URL'];
const MIGRATION_074 = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'migrations',
  '074_revoke_platform_table_writes.sql',
);

class RollbackSignal extends Error {
  constructor(readonly snapshot: CatalogSnapshot) {
    super('negative control rollback');
  }
}

interface Ctx {
  pool: Pool;
  db: Kysely<DB>;
}
const ctx: Partial<Ctx> = {};

function db(): Kysely<DB> {
  if (ctx.db === undefined) throw new Error('db not initialised');
  return ctx.db;
}

/** Runs `statements`, reads the catalog in the SAME transaction, always rolls back. */
async function snapshotAfter(statements: readonly string[]): Promise<CatalogSnapshot> {
  try {
    await db()
      .transaction()
      .execute(async (trx) => {
        for (const statement of statements) await sql.raw(statement).execute(trx);
        throw new RollbackSignal(await readCatalogSnapshot(trx, CATALOG_GUARD_ROLES));
      });
  } catch (err) {
    if (err instanceof RollbackSignal) return err.snapshot;
    throw err;
  }
  throw new Error('transaction unexpectedly committed');
}

async function violationsAfter(
  statements: readonly string[],
  policy: CatalogGuardPolicy = CATALOG_GUARD_POLICY,
): Promise<CatalogViolation[]> {
  return checkCatalog(await snapshotAfter(statements), policy);
}

/** Migration 074's self-check, extracted verbatim from the file. */
function migrationSelfCheck(): string {
  const match = /^DO \$\$[\s\S]*?^\$\$;/m.exec(readFileSync(MIGRATION_074, 'utf8'));
  if (match === null) throw new Error('DO block not found in migration 074');
  return match[0];
}

async function runSelfCheckAfter(statements: readonly string[]): Promise<void> {
  try {
    await db()
      .transaction()
      .execute(async (trx) => {
        for (const statement of statements) await sql.raw(statement).execute(trx);
        await sql.raw(migrationSelfCheck()).execute(trx);
        throw new RollbackSignal({
          roles: [],
          schemas: [],
          tables: [],
          sequences: [],
          views: [],
          securityDefinerFunctions: [],
        });
      });
  } catch (err) {
    if (err instanceof RollbackSignal) return;
    throw err;
  }
}

describe.skipIf(DB_URL === undefined || DB_URL.length === 0)('ADR-054 K2.3 catalog guard', () => {
  beforeAll(() => {
    ctx.pool = createPool({ connectionString: DB_URL ?? '', max: 2 });
    ctx.db = createKysely(ctx.pool);
  });

  afterAll(async () => {
    await ctx.db?.destroy();
  });

  it('migrated catalog has zero violations', async () => {
    const snapshot = await readCatalogSnapshot(db(), CATALOG_GUARD_ROLES);
    // Not vacuous: the snapshot really covers the schema, the tables and the roles.
    expect(snapshot.roles).toEqual(['app_tenant', 'cron_purger', 'app_admin']);
    expect(snapshot.schemas.map((s) => s.name)).toContain('public');
    expect(snapshot.tables.length).toBeGreaterThan(20);
    expect(snapshot.tables.map((t) => t.name)).toEqual(
      expect.arrayContaining(['public.tenants', 'public.pgmigrations', 'public.orders']),
    );
    expect(snapshot.sequences.map((s) => s.name)).toContain('public.pgmigrations_id_seq');
    expect(checkCatalog(snapshot)).toEqual([]);
  });

  it('migrated catalog: app_tenant tenants = {SELECT}, pgmigrations = {}', async () => {
    const snapshot = await readCatalogSnapshot(db(), CATALOG_GUARD_ROLES);
    const tenants = snapshot.tables.find((t) => t.name === 'public.tenants');
    const pgmigrations = snapshot.tables.find((t) => t.name === 'public.pgmigrations');
    expect(tenants?.privileges['app_tenant']).toEqual(['SELECT']);
    expect(tenants?.privileges['cron_purger']).toEqual(['SELECT']);
    expect(pgmigrations?.privileges['app_tenant']).toEqual([]);
    expect(pgmigrations?.columnPrivileges['app_tenant']).toEqual([]);
    expect(pgmigrations?.privileges['cron_purger']).toEqual([]);
  });

  it('migration 074 self-check passes on the migrated catalog', async () => {
    await expect(runSelfCheckAfter([])).resolves.toBeUndefined();
  });

  describe('K6.4 negative controls (rolled back)', () => {
    it('(a) GRANT UPDATE ON tenants → exact-set violation', async () => {
      const v = await violationsAfter(['GRANT UPDATE ON public.tenants TO app_tenant']);
      // Table-level UPDATE also makes has_any_column_privilege(UPDATE) true → both rules fire.
      expect(v).toEqual([
        expect.objectContaining({
          rule: 'rls-free-table-privileges',
          object: 'public.tenants',
          role: 'app_tenant',
          message: expect.stringContaining('{SELECT, UPDATE}'),
        }),
        expect.objectContaining({
          rule: 'rls-free-table-column-privilege',
          object: 'public.tenants',
          role: 'app_tenant',
          message: expect.stringContaining('kolon düzeyi UPDATE'),
        }),
      ]);
    });

    it('(a) + K1.4: migration self-check RAISEs', async () => {
      await expect(
        runSelfCheckAfter(['GRANT UPDATE ON public.tenants TO app_tenant']),
      ).rejects.toThrow(/ADR-054: platform tablosu yetkileri.*app_tenant public\.tenants üzerinde UPDATE/);
    });

    it('(b) column-level GRANT UPDATE (name) → column violation (table set unchanged)', async () => {
      const v = await violationsAfter(['GRANT UPDATE (name) ON public.tenants TO app_tenant']);
      expect(v).toEqual([
        expect.objectContaining({
          rule: 'rls-free-table-column-privilege',
          object: 'public.tenants',
          role: 'app_tenant',
          message: expect.stringContaining('kolon düzeyi UPDATE'),
        }),
      ]);
    });

    it('(c) column-level GRANT SELECT (name) ON pgmigrations → column violation', async () => {
      const v = await violationsAfter(['GRANT SELECT (name) ON public.pgmigrations TO app_tenant']);
      expect(v).toEqual([
        expect.objectContaining({
          rule: 'rls-free-table-column-privilege',
          object: 'public.pgmigrations',
          role: 'app_tenant',
          message: expect.stringContaining('kolon düzeyi SELECT'),
        }),
      ]);
    });

    it('(c) + K1.4: migration self-check RAISEs on column-level SELECT', async () => {
      await expect(
        runSelfCheckAfter(['GRANT SELECT (name) ON public.pgmigrations TO app_tenant']),
      ).rejects.toThrow(/ADR-054: platform tablosu yetkileri.*public\.pgmigrations üzerinde \(tablo ya da kolon düzeyi\) SELECT/);
    });

    it('(d) RLS-free table in public → table-without-rls', async () => {
      const v = await violationsAfter(['CREATE TABLE public.nc_no_rls (id int)']);
      expect(v).toEqual([
        expect.objectContaining({ rule: 'table-without-rls', object: 'public.nc_no_rls' }),
      ]);
    });

    it('(e) GRANT TRUNCATE on an RLS table → dangerous privilege', async () => {
      const v = await violationsAfter(['GRANT TRUNCATE ON public.orders TO app_tenant']);
      expect(v).toEqual([
        expect.objectContaining({
          rule: 'table-dangerous-privilege',
          object: 'public.orders',
          role: 'app_tenant',
          message: expect.stringContaining('TRUNCATE'),
        }),
      ]);
    });

    it('(f) GRANT USAGE ON SEQUENCE pgmigrations_id_seq → sequence violation', async () => {
      const v = await violationsAfter([
        'GRANT USAGE ON SEQUENCE public.pgmigrations_id_seq TO app_tenant',
      ]);
      expect(v).toEqual([
        expect.objectContaining({
          rule: 'sequence-privileges',
          object: 'public.pgmigrations_id_seq',
          role: 'app_tenant',
          message: expect.stringContaining('{USAGE}'),
        }),
      ]);
    });

    it('(g) GRANT CREATE ON SCHEMA public → schema-create', async () => {
      const v = await violationsAfter(['GRANT CREATE ON SCHEMA public TO app_tenant']);
      expect(v).toEqual([
        expect.objectContaining({ rule: 'schema-create', object: 'public', role: 'app_tenant' }),
      ]);
    });

    it('(h) new non-system schema with an RLS-free table → both caught', async () => {
      const v = await violationsAfter([
        'CREATE SCHEMA nc_extra',
        'CREATE TABLE nc_extra.t (id int)',
      ]);
      expect(v).toHaveLength(2);
      expect(v).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ rule: 'schema-not-allowlisted', object: 'nc_extra' }),
          expect.objectContaining({ rule: 'table-without-rls', object: 'nc_extra.t' }),
        ]),
      );
    });

    // (i)/(j) allowlist the function in a test policy so ONLY the rule under test fires.
    const secdefPolicy: CatalogGuardPolicy = {
      ...CATALOG_GUARD_POLICY,
      securityDefinerFunctions: { 'public.nc_secdef(integer)': ['cron_purger'] },
    };

    it('(i) SECURITY DEFINER without pinned search_path → search-path violation', async () => {
      const v = await violationsAfter(
        [
          "CREATE FUNCTION public.nc_secdef(x integer) RETURNS integer LANGUAGE sql SECURITY DEFINER AS 'SELECT x'",
          'REVOKE EXECUTE ON FUNCTION public.nc_secdef(integer) FROM PUBLIC',
          'GRANT EXECUTE ON FUNCTION public.nc_secdef(integer) TO cron_purger',
        ],
        secdefPolicy,
      );
      expect(v).toEqual([
        expect.objectContaining({
          rule: 'security-definer-search-path',
          object: 'public.nc_secdef(integer)',
        }),
      ]);
    });

    it('(j) pinned search_path but PUBLIC EXECUTE left → public-execute violation', async () => {
      const v = await violationsAfter(
        [
          "CREATE FUNCTION public.nc_secdef(x integer) RETURNS integer LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS 'SELECT x'",
          'GRANT EXECUTE ON FUNCTION public.nc_secdef(integer) TO cron_purger',
        ],
        secdefPolicy,
      );
      expect(v).toEqual([
        expect.objectContaining({
          rule: 'security-definer-public-execute',
          object: 'public.nc_secdef(integer)',
        }),
      ]);
    });

    it('(j) NULL proacl (PostgreSQL default) counts as PUBLIC EXECUTE', async () => {
      const v = await violationsAfter(
        [
          "CREATE FUNCTION public.nc_secdef(x integer) RETURNS integer LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS 'SELECT x'",
        ],
        { ...CATALOG_GUARD_POLICY, securityDefinerFunctions: { 'public.nc_secdef(integer)': [] } },
      );
      expect(v).toEqual([
        expect.objectContaining({ rule: 'security-definer-public-execute' }),
      ]);
    });

    it('(i/j) not allowlisted SECURITY DEFINER → not-allowlisted (real policy)', async () => {
      const v = await violationsAfter([
        "CREATE FUNCTION public.nc_secdef(x integer) RETURNS integer LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS 'SELECT x'",
        'REVOKE EXECUTE ON FUNCTION public.nc_secdef(integer) FROM PUBLIC',
      ]);
      expect(v).toEqual([
        expect.objectContaining({
          rule: 'security-definer-not-allowlisted',
          object: 'public.nc_secdef(integer)',
        }),
      ]);
    });

    it('(k) CREATE VIEW → view-present', async () => {
      const v = await violationsAfter(['CREATE VIEW public.nc_view AS SELECT 1 AS one']);
      expect(v).toEqual([
        expect.objectContaining({ rule: 'view-present', object: 'public.nc_view' }),
      ]);
    });

    it('stale allowlist entry → stale-allowlist-entry', async () => {
      const v = await violationsAfter([], {
        ...CATALOG_GUARD_POLICY,
        rlsFreeTables: { ...CATALOG_GUARD_POLICY.rlsFreeTables, 'public.nc_gone': {} },
      });
      expect(v).toEqual([
        expect.objectContaining({ rule: 'stale-allowlist-entry', object: 'public.nc_gone' }),
      ]);
    });
  });

  it('negative controls left no trace (rolled back)', async () => {
    const snapshot = await readCatalogSnapshot(db(), CATALOG_GUARD_ROLES);
    expect(checkCatalog(snapshot)).toEqual([]);
    expect(snapshot.schemas.map((s) => s.name)).not.toContain('nc_extra');
  });
});
