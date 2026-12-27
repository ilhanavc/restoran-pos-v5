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
const MIGRATION_075 = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'migrations',
  '075_create_tenant_subscriptions.sql',
);
const MIGRATION_077 = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'migrations',
  '077_create_email_deliveries.sql',
);
const MIGRATION_078 = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'migrations',
  '078_create_legal_consent_tables.sql',
);
const MIGRATION_079 = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'migrations',
  '079_create_signup_schema.sql',
);
const MIGRATION_087 = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'migrations',
  '087_create_platform_admin_schema.sql',
);
const MIGRATION_090 = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'migrations',
  '090_create_tenant_closures.sql',
);
const MIGRATION_091 = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'migrations',
  '091_create_tenant_purge.sql',
);
const PLATFORM_APPLY =
  'public.platform_subscription_apply(text, uuid, uuid, text, text, timestamp with time zone, integer, integer, text)';
const SIGNUP_COMPLETE = 'public.signup_complete(text, timestamp with time zone)';
const SIGNUP_REQUEST_CREATE = 'public.signup_request_create(text, text, text, jsonb, text, text, text, text)';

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

/** Migration 075's self-check = its LAST `DO` block (the first one transfers ownership). */
function migration075SelfCheck(): string {
  const blocks = readFileSync(MIGRATION_075, 'utf8').match(/^DO \$\$[\s\S]*?^\$\$;/gm) ?? [];
  const last = blocks.at(-1);
  if (last === undefined || !last.includes('ADR-053')) {
    throw new Error('self-check DO block not found in migration 075');
  }
  return last;
}

/** Migration 077's self-check = its LAST `DO` block (the first one revokes app_signup). */
function migration077SelfCheck(): string {
  const blocks = readFileSync(MIGRATION_077, 'utf8').match(/^DO \$\$[\s\S]*?^\$\$;/gm) ?? [];
  const last = blocks.at(-1);
  if (last === undefined || !last.includes('ADR-056')) {
    throw new Error('self-check DO block not found in migration 077');
  }
  return last;
}

/** Migration 078's self-check = its LAST `DO` block (the first one revokes app_signup). */
function migration078SelfCheck(): string {
  const blocks = readFileSync(MIGRATION_078, 'utf8').match(/^DO \$\$[\s\S]*?^\$\$;/gm) ?? [];
  const last = blocks.at(-1);
  if (last === undefined || !last.includes('ADR-057')) {
    throw new Error('self-check DO block not found in migration 078');
  }
  return last;
}

/** Migration 079's self-check = its LAST `DO` block (earlier ones create the role / transfer ownership). */
function migration079SelfCheck(): string {
  const blocks = readFileSync(MIGRATION_079, 'utf8').match(/^DO \$\$[\s\S]*?^\$\$;/gm) ?? [];
  const last = blocks.at(-1);
  if (last === undefined || !last.includes('ADR-055')) {
    throw new Error('self-check DO block not found in migration 079');
  }
  return last;
}

/** Migration 087's self-check = its LAST `DO` block (earlier ones create the role / transfer ownership). */
function migration087SelfCheck(): string {
  const blocks = readFileSync(MIGRATION_087, 'utf8').match(/^DO \$\$[\s\S]*?^\$\$;/gm) ?? [];
  const last = blocks.at(-1);
  if (last === undefined || !last.includes('ADR-065')) {
    throw new Error('self-check DO block not found in migration 087');
  }
  return last;
}

/** Migration 090's self-check = its LAST `DO` block (earlier ones check the backfill / transfer ownership). */
function migration090SelfCheck(): string {
  const blocks = readFileSync(MIGRATION_090, 'utf8').match(/^DO \$\$[\s\S]*?^\$\$;/gm) ?? [];
  const last = blocks.at(-1);
  if (last === undefined || !last.includes('silme hazırlığı şeması')) {
    throw new Error('self-check DO block not found in migration 090');
  }
  return last;
}

/** Migration 091's self-check = its LAST `DO` block (earlier ones create the role, grant and hand over). */
function migration091SelfCheck(): string {
  const blocks = readFileSync(MIGRATION_091, 'utf8').match(/^DO \$\$[\s\S]*?^\$\$;/gm) ?? [];
  const last = blocks.at(-1);
  if (last === undefined || !last.includes('silme şeması beklenen')) {
    throw new Error('self-check DO block not found in migration 091');
  }
  return last;
}

async function runSelfCheckAfter(
  statements: readonly string[],
  selfCheck: () => string = migrationSelfCheck,
): Promise<void> {
  try {
    await db()
      .transaction()
      .execute(async (trx) => {
        for (const statement of statements) await sql.raw(statement).execute(trx);
        await sql.raw(selfCheck()).execute(trx);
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
    expect(snapshot.roles).toEqual(['app_tenant', 'cron_purger', 'app_admin', 'app_signup', 'app_platform', 'tenant_purger']);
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

  it('migrated catalog (ADR-053 mig 075): tenant_subscriptions {SELECT} only, lock_subscription pinned + EXECUTE cron_purger only', async () => {
    const snapshot = await readCatalogSnapshot(db(), CATALOG_GUARD_ROLES);
    const subs = snapshot.tables.find((t) => t.name === 'public.tenant_subscriptions');
    expect(subs?.rowSecurity).toBe(false);
    for (const role of CATALOG_GUARD_ROLES) {
      // app_signup (ADR-055) and app_platform (ADR-065) have no table privilege anywhere.
      const expected = role === 'app_signup' || role === 'app_platform' ? [] : ['SELECT'];
      expect(subs?.privileges[role], role).toEqual(expected);
      // tenant_purger (ADR-066 K4) needs one updatable column to lock the row.
      expect(subs?.columnPrivileges[role], role).toEqual(role === 'tenant_purger' ? ['SELECT', 'UPDATE'] : expected);
    }
    expect(snapshot.securityDefinerFunctions.find((f) => f.signature === 'public.lock_subscription(uuid)')).toEqual({
      signature: 'public.lock_subscription(uuid)',
      config: ['search_path=pg_catalog, public, pg_temp'],
      publicExecute: false,
      executeRoles: ['cron_purger'],
      owner: expect.any(String), // `migrator` in production, the test superuser may keep it
      ownerBypassesRls: true,
    });
  });

  it('migration 075 self-check passes on the migrated catalog', async () => {
    await expect(runSelfCheckAfter([], migration075SelfCheck)).resolves.toBeUndefined();
  });

  it('migration 075 self-check RAISEs on a write grant / app_tenant EXECUTE / unpinned search_path', async () => {
    await expect(
      runSelfCheckAfter(['GRANT UPDATE ON public.tenant_subscriptions TO app_tenant'], migration075SelfCheck),
    ).rejects.toThrow(/ADR-053: abonelik şeması.*app_tenant public\.tenant_subscriptions üzerinde UPDATE/);
    await expect(
      runSelfCheckAfter(['GRANT UPDATE (status) ON public.tenant_subscriptions TO cron_purger'], migration075SelfCheck),
    ).rejects.toThrow(/cron_purger public\.tenant_subscriptions üzerinde kolon düzeyi UPDATE/);
    await expect(
      runSelfCheckAfter(['GRANT EXECUTE ON FUNCTION public.lock_subscription(uuid) TO app_tenant'], migration075SelfCheck),
    ).rejects.toThrow(/app_tenant lock_subscription\(uuid\) çağırabiliyor/);
    await expect(
      runSelfCheckAfter(['ALTER FUNCTION public.lock_subscription(uuid) RESET search_path'], migration075SelfCheck),
    ).rejects.toThrow(/search_path sabit değil/);
  });

  it('migrated catalog (ADR-056 mig 077): email_deliveries RLS-free with the exact K3.3 grants', async () => {
    const snapshot = await readCatalogSnapshot(db(), CATALOG_GUARD_ROLES);
    const ledger = snapshot.tables.find((t) => t.name === 'public.email_deliveries');
    expect(ledger?.rowSecurity).toBe(false);
    expect([...(ledger?.privileges['app_tenant'] ?? [])].sort()).toEqual(['INSERT', 'SELECT', 'UPDATE']);
    expect([...(ledger?.privileges['cron_purger'] ?? [])].sort()).toEqual(['DELETE', 'SELECT']);
    expect(ledger?.privileges['app_admin']).toEqual(['SELECT']);
  });

  it('migration 077 self-check passes, and RAISEs on app_tenant DELETE / cron_purger UPDATE', async () => {
    await expect(runSelfCheckAfter([], migration077SelfCheck)).resolves.toBeUndefined();
    await expect(
      runSelfCheckAfter(['GRANT DELETE ON public.email_deliveries TO app_tenant'], migration077SelfCheck),
    ).rejects.toThrow(/ADR-056: teslim defteri.*app_tenant public\.email_deliveries üzerinde DELETE yetkisi VAR/);
    await expect(
      runSelfCheckAfter(['GRANT UPDATE (status) ON public.email_deliveries TO cron_purger'], migration077SelfCheck),
    ).rejects.toThrow(/cron_purger public\.email_deliveries üzerinde kolon düzeyi UPDATE/);
  });

  it('migrated catalog (ADR-057 mig 078): consent ledger + version register RLS-free with the exact K1.1/K3.3 grants', async () => {
    const snapshot = await readCatalogSnapshot(db(), CATALOG_GUARD_ROLES);
    const ledger = snapshot.tables.find((t) => t.name === 'public.legal_acceptances');
    const register = snapshot.tables.find((t) => t.name === 'public.legal_document_versions');
    expect(ledger?.rowSecurity).toBe(false);
    expect(ledger?.privileges['app_tenant']).toEqual([]);
    expect(ledger?.columnPrivileges['app_tenant']).toEqual([]);
    expect(ledger?.privileges['cron_purger']).toEqual([]);
    expect(ledger?.privileges['app_admin']).toEqual(['SELECT']);
    expect(register?.rowSecurity).toBe(false);
    expect(register?.privileges['app_tenant']).toEqual(['SELECT']);
    expect(register?.privileges['cron_purger']).toEqual([]);
    expect(register?.privileges['app_admin']).toEqual(['SELECT']);
  });

  it('migration 078 self-check passes, and RAISEs on app_tenant UPDATE / a disabled immutability trigger', async () => {
    await expect(runSelfCheckAfter([], migration078SelfCheck)).resolves.toBeUndefined();
    await expect(
      runSelfCheckAfter(['GRANT UPDATE ON public.legal_acceptances TO app_tenant'], migration078SelfCheck),
    ).rejects.toThrow(/ADR-057: onay kaydı.*app_tenant public\.legal_acceptances üzerinde UPDATE yetkisi VAR/);
    await expect(
      runSelfCheckAfter(['GRANT INSERT (via) ON public.legal_acceptances TO cron_purger'], migration078SelfCheck),
    ).rejects.toThrow(/cron_purger public\.legal_acceptances üzerinde kolon düzeyi INSERT/);
    await expect(
      runSelfCheckAfter(
        ['ALTER TABLE public.legal_acceptances DISABLE TRIGGER legal_acceptances_immutable'],
        migration078SelfCheck,
      ),
    ).rejects.toThrow(/public\.legal_acceptances tetikleyicisi legal_acceptances_immutable yok ya da etkin değil/);
    await expect(
      runSelfCheckAfter(
        ['DROP TRIGGER legal_document_versions_no_truncate ON public.legal_document_versions'],
        migration078SelfCheck,
      ),
    ).rejects.toThrow(/legal_document_versions_no_truncate yok ya da etkin değil/);
  });

  it('migrated catalog (ADR-055 mig 079): signup tables cron_purger-only, two functions pinned + EXECUTE app_signup only', async () => {
    const snapshot = await readCatalogSnapshot(db(), CATALOG_GUARD_ROLES);
    for (const name of ['public.signup_requests', 'public.signup_fingerprints', 'public.signup_invites']) {
      const table = snapshot.tables.find((t) => t.name === name);
      expect(table?.rowSecurity, name).toBe(false);
      expect([...(table?.privileges['cron_purger'] ?? [])].sort(), name).toEqual(['DELETE', 'SELECT']);
      for (const role of ['app_tenant', 'app_admin', 'app_signup']) {
        expect(table?.privileges[role], `${name} ${role}`).toEqual([]);
        expect(table?.columnPrivileges[role], `${name} ${role}`).toEqual([]);
      }
    }
    const fingerprints = snapshot.tables.find((t) => t.name === 'public.signup_fingerprints');
    expect([...(fingerprints?.columnPrivileges['cron_purger'] ?? [])].sort()).toEqual(['SELECT', 'UPDATE']);
    // app_signup: not a single table privilege in the whole catalog (K3 option B).
    expect(
      snapshot.tables.filter(
        (t) => (t.privileges['app_signup'] ?? []).length > 0 || (t.columnPrivileges['app_signup'] ?? []).length > 0,
      ),
    ).toEqual([]);
    for (const signature of [SIGNUP_REQUEST_CREATE, SIGNUP_COMPLETE]) {
      expect(snapshot.securityDefinerFunctions.find((f) => f.signature === signature)).toEqual({
        signature,
        config: ['search_path=pg_catalog, public, pg_temp'],
        publicExecute: false,
        executeRoles: ['app_signup'],
        owner: expect.any(String),
        ownerBypassesRls: true,
      });
    }
  });

  it('migration 079 self-check passes, and RAISEs on PUBLIC EXECUTE / unpinned search_path / an app_signup table grant', async () => {
    await expect(runSelfCheckAfter([], migration079SelfCheck)).resolves.toBeUndefined();
    await expect(
      runSelfCheckAfter(['GRANT EXECUTE ON FUNCTION public.signup_complete(text, timestamptz) TO PUBLIC'], migration079SelfCheck),
    ).rejects.toThrow(/ADR-055: kayıt şeması.*public\.signup_complete\(text, timestamptz\) PUBLIC'e EXECUTE açık/);
    await expect(
      runSelfCheckAfter(
        ['ALTER FUNCTION public.signup_request_create(text, text, text, jsonb, text, text, text, text) RESET search_path'],
        migration079SelfCheck,
      ),
    ).rejects.toThrow(/signup_request_create\(.*\) SECURITY DEFINER değil ya da search_path sabit değil/);
    await expect(
      runSelfCheckAfter(['GRANT SELECT ON public.signup_requests TO app_signup'], migration079SelfCheck),
    ).rejects.toThrow(/app_signup public\.signup_requests üzerinde SELECT yetkisi VAR/);
    await expect(
      runSelfCheckAfter(['GRANT SELECT ON public.orders TO app_signup'], migration079SelfCheck),
    ).rejects.toThrow(/app_signup public\.orders üzerinde SELECT yetkisine sahip/);
    await expect(
      runSelfCheckAfter(['GRANT UPDATE (email_hmac) ON public.signup_fingerprints TO cron_purger'], migration079SelfCheck),
    ).rejects.toThrow(/ip_hmac dışında bir kolonda UPDATE/);
    await expect(
      runSelfCheckAfter(['GRANT EXECUTE ON FUNCTION public.signup_complete(text, timestamptz) TO app_tenant'], migration079SelfCheck),
    ).rejects.toThrow(/app_tenant public\.signup_complete\(text, timestamptz\) çağırabiliyor/);
    // Role attributes and RLS are transactional catalog changes → rolled back too.
    await expect(runSelfCheckAfter(['ALTER ROLE app_signup LOGIN'], migration079SelfCheck)).rejects.toThrow(
      /app_signup LOGIN\/BYPASSRLS\/SUPERUSER\/CREATEROLE\/CREATEDB taşıyor/,
    );
    await expect(runSelfCheckAfter(['ALTER ROLE app_signup BYPASSRLS'], migration079SelfCheck)).rejects.toThrow(
      /app_signup LOGIN\/BYPASSRLS\/SUPERUSER\/CREATEROLE\/CREATEDB taşıyor/,
    );
    await expect(
      runSelfCheckAfter(['ALTER TABLE public.signup_invites ENABLE ROW LEVEL SECURITY'], migration079SelfCheck),
    ).rejects.toThrow(/public\.signup_invites RLS açık/);
  });

  it('migration 087 self-check passes, and RAISEs on every drift it is there for', async () => {
    await expect(runSelfCheckAfter([], migration087SelfCheck)).resolves.toBeUndefined();
    const cases: ReadonlyArray<[string, RegExp]> = [
      ['GRANT SELECT ON public.platform_events TO ops_readonly', /ADR-065: platform şeması.*ops_readonly public\.platform_events üzerinde SELECT/],
      ['GRANT INSERT (event_type) ON public.platform_events TO app_platform', /app_platform public\.platform_events üzerinde kolon düzeyi INSERT/],
      ['GRANT SELECT (id) ON public.orders TO app_platform', /app_platform orders üzerinde SELECT yetkisine sahip/],
      ['GRANT EXECUTE ON FUNCTION public.platform_list_tenants() TO PUBLIC', /platform_list_tenants\(\) PUBLIC'e EXECUTE açık/],
      ['GRANT EXECUTE ON FUNCTION public.platform_purge() TO app_platform', /app_platform platform_purge\(\) çağırabiliyor/],
      ['ALTER FUNCTION public.platform_purge() SET search_path = pg_temp, public', /platform_purge\(\) SECURITY DEFINER değil ya da search_path/],
      ['ALTER FUNCTION public.platform_purge() OWNER TO app_admin', /platform_purge\(\) sahibi RLS'i aşamıyor/],
      ['ALTER ROLE app_platform BYPASSRLS', /app_platform LOGIN\/BYPASSRLS/],
      ['GRANT app_admin TO app_platform', /app_platform başka bir rolün üyesi/],
      ['CREATE POLICY nc_extra ON public.audit_logs FOR INSERT WITH CHECK (true)', /audit_logs ekleme politikası subscription\.\* olaylarını reddetmiyor/],
    ];
    for (const [statement, message] of cases) {
      await expect(runSelfCheckAfter([statement], migration087SelfCheck), statement).rejects.toThrow(message);
    }
  });

  it('migration 090 self-check passes, and RAISEs on every drift it is there for', async () => {
    await expect(runSelfCheckAfter([], migration090SelfCheck)).resolves.toBeUndefined();
    const NOTICE = 'public.record_deletion_notice(uuid, integer, integer)';
    const cases: ReadonlyArray<[string, RegExp]> = [
      ['GRANT INSERT ON public.tenant_closures TO cron_purger', /ADR-066: silme hazırlığı.*cron_purger public\.tenant_closures üzerinde INSERT yetkisi VAR/],
      ['REVOKE SELECT ON public.protected_tenants FROM cron_purger', /cron_purger public\.protected_tenants üzerinde SELECT yetkisi YOK/],
      ['GRANT UPDATE (confirmed_at) ON public.tenant_closures TO app_platform', /app_platform public\.tenant_closures üzerinde kolon düzeyi UPDATE/],
      ['GRANT SELECT (hold_reason) ON public.tenant_closures TO app_tenant', /app_tenant: public\.tenant_closures\.hold_reason okuma yetkisi/],
      ['GRANT SELECT (confirmed_by) ON public.tenant_closures TO ops_readonly', /ops_readonly: public\.tenant_closures\.confirmed_by okuma yetkisi/],
      ['ALTER TABLE public.tenants DISABLE TRIGGER tenants_protected_close', /public\.tenants tetikleyicisi tenants_protected_close yok ya da etkin değil/],
      ['DROP TRIGGER protected_tenants_immutable ON public.protected_tenants', /protected_tenants_immutable yok ya da etkin değil/],
      [`GRANT EXECUTE ON FUNCTION ${NOTICE} TO PUBLIC`, /record_deletion_notice PUBLIC'e EXECUTE açık/],
      [`GRANT EXECUTE ON FUNCTION ${NOTICE} TO app_platform`, /app_platform record_deletion_notice EXECUTE yetkisi/],
      [`ALTER FUNCTION ${NOTICE} SET search_path = pg_temp, public`, /record_deletion_notice SECURITY DEFINER değil ya da search_path/],
      [`ALTER FUNCTION ${NOTICE} OWNER TO app_admin`, /record_deletion_notice sahibi RLS'i aşamıyor/],
    ];
    for (const [statement, message] of cases) {
      await expect(runSelfCheckAfter([statement], migration090SelfCheck), statement).rejects.toThrow(message);
    }
  });

  it('migration 091 self-check passes, and RAISEs on every drift it is there for', async () => {
    await expect(runSelfCheckAfter([], migration091SelfCheck)).resolves.toBeUndefined();
    const RUN = 'public.tenant_purge_run(uuid, integer)';
    const cases: ReadonlyArray<[string, RegExp]> = [
      ['ALTER ROLE tenant_purger BYPASSRLS', /ADR-066: silme şeması.*tenant_purger giriş yapabiliyor, RLS'i aşabiliyor/],
      ['GRANT CREATE ON SCHEMA public TO tenant_purger', /tenant_purger public şemasında CREATE taşıyor/],
      [`ALTER FUNCTION ${RUN} OWNER TO migrator`, /tenant_purge_run\(uuid,integer\) sahibi migrator/],
      [`GRANT EXECUTE ON FUNCTION ${RUN} TO app_tenant`, /app_tenant: tenant_purge_run\(uuid,integer\) EXECUTE yetkisi/],
      ['GRANT EXECUTE ON FUNCTION public.tenant_purge_preview(uuid) TO cron_purger', /cron_purger: tenant_purge_preview/],
      ['GRANT UPDATE (confirmed_at) ON public.tenant_closures TO tenant_purger', /tenant_closures\.confirmed_at kolonunda UPDATE/],
      ['GRANT SELECT ON public.email_deliveries TO tenant_purger', /tenant_purger email_deliveries üzerinde SELECT/],
      ['REVOKE DELETE ON public.orders FROM tenant_purger', /tenant_purger orders üzerinde DELETE/],
      ['ALTER POLICY refunds_tenant_purge ON public.refunds TO PUBLIC', /refunds politikası refunds_tenant_purge tenant_purger dışında/],
    ];
    for (const [statement, message] of cases) {
      await expect(runSelfCheckAfter([statement], migration091SelfCheck), statement).rejects.toThrow(message);
    }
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

    it('N-23: a policy that lets every tenant through, or a missing one → rls-policy', async () => {
      const open = await violationsAfter(['ALTER POLICY orders_tenant_isolation ON orders USING (true)']);
      expect(open).toEqual([expect.objectContaining({ rule: 'rls-policy', object: 'public.orders' })]);
      const gone = await violationsAfter(['DROP POLICY orders_tenant_isolation ON orders']);
      expect(gone).toEqual([expect.objectContaining({ rule: 'rls-policy', object: 'public.orders' })]);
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
      securityDefinerFunctions: {
        ...CATALOG_GUARD_POLICY.securityDefinerFunctions,
        'public.nc_secdef(integer)': ['cron_purger'],
      },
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
        {
          ...CATALOG_GUARD_POLICY,
          securityDefinerFunctions: {
            ...CATALOG_GUARD_POLICY.securityDefinerFunctions,
            'public.nc_secdef(integer)': [],
          },
        },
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

    it('ADR-053: cron_purger column UPDATE (status) on tenant_subscriptions → column violation', async () => {
      const v = await violationsAfter([
        'GRANT UPDATE (status) ON public.tenant_subscriptions TO cron_purger',
      ]);
      expect(v).toEqual([
        expect.objectContaining({
          rule: 'rls-free-table-column-privilege',
          object: 'public.tenant_subscriptions',
          role: 'cron_purger',
          message: expect.stringContaining('kolon düzeyi UPDATE'),
        }),
      ]);
    });

    it('ADR-053: GRANT EXECUTE lock_subscription TO app_tenant → execute-roles violation', async () => {
      const v = await violationsAfter([
        'GRANT EXECUTE ON FUNCTION public.lock_subscription(uuid) TO app_tenant',
      ]);
      expect(v).toEqual([
        expect.objectContaining({
          rule: 'security-definer-execute-roles',
          object: 'public.lock_subscription(uuid)',
          message: expect.stringContaining('{app_tenant, cron_purger}'),
        }),
      ]);
    });

    it('ADR-056: allowlist row for email_deliveries removed → table-without-rls (guard goes RED)', async () => {
      const { 'public.email_deliveries': removed, ...rest } = CATALOG_GUARD_POLICY.rlsFreeTables;
      expect(removed).toBeDefined();
      const v = await violationsAfter([], { ...CATALOG_GUARD_POLICY, rlsFreeTables: rest });
      expect(v).toEqual([
        expect.objectContaining({
          rule: 'table-without-rls',
          object: 'public.email_deliveries',
          message: expect.stringContaining("RLS'siz tablo beyaz listesinde değil"),
        }),
      ]);
    });

    it('ADR-056: GRANT DELETE ON email_deliveries TO app_tenant → exact-set violation', async () => {
      const v = await violationsAfter(['GRANT DELETE ON public.email_deliveries TO app_tenant']);
      expect(v).toEqual([
        expect.objectContaining({
          rule: 'rls-free-table-privileges',
          object: 'public.email_deliveries',
          role: 'app_tenant',
          message: expect.stringContaining('beklenen birebir {INSERT, SELECT, UPDATE}'),
        }),
      ]);
    });

    it('ADR-065: audit_logs INSERT policy back to its former expression → rls-insert-policy', async () => {
      const v = await violationsAfter([
        `ALTER POLICY audit_logs_tenant_insert ON public.audit_logs
           WITH CHECK (tenant_id = nullif(current_setting('app.current_tenant_id', true), '')::uuid AND tenant_id IS NOT NULL)`,
      ]);
      expect(v).toEqual([
        expect.objectContaining({
          rule: 'rls-insert-policy',
          object: 'public.audit_logs',
          message: expect.stringContaining('zorunlu ifadeyi taşımıyor'),
        }),
      ]);
    });

    it('ADR-065: PUBLIC EXECUTE / pg_temp not last on platform_subscription_apply → caught', async () => {
      expect(await violationsAfter([`GRANT EXECUTE ON FUNCTION ${PLATFORM_APPLY} TO PUBLIC`])).toEqual([
        expect.objectContaining({ rule: 'security-definer-public-execute', object: PLATFORM_APPLY }),
      ]);
      expect(
        await violationsAfter([`ALTER FUNCTION ${PLATFORM_APPLY} SET search_path = pg_catalog, pg_temp, public`]),
      ).toEqual([expect.objectContaining({ rule: 'security-definer-search-path', object: PLATFORM_APPLY })]);
    });

    it('ADR-065: any table privilege for app_platform → caught on its own table and on an RLS table', async () => {
      expect(await violationsAfter(['GRANT INSERT ON public.platform_events TO app_platform'])).toEqual([
        expect.objectContaining({
          rule: 'rls-free-table-privileges',
          object: 'public.platform_events',
          role: 'app_platform',
          message: expect.stringContaining('{INSERT}, beklenen birebir {}'),
        }),
        expect.objectContaining({ rule: 'rls-free-table-column-privilege', object: 'public.platform_events' }),
      ]);
      expect(await violationsAfter(['GRANT SELECT ON public.orders TO app_platform'])).toEqual([
        expect.objectContaining({
          rule: 'no-table-access-role',
          object: 'public.orders',
          role: 'app_platform',
          message: expect.stringContaining('{SELECT}'),
        }),
      ]);
    });

    it('ADR-055: PUBLIC EXECUTE left on signup_complete → public-execute violation', async () => {
      const v = await violationsAfter([
        'GRANT EXECUTE ON FUNCTION public.signup_complete(text, timestamptz) TO PUBLIC',
      ]);
      expect(v).toEqual([
        expect.objectContaining({ rule: 'security-definer-public-execute', object: SIGNUP_COMPLETE }),
      ]);
    });

    it('ADR-055: search_path removed from signup_request_create → search-path violation', async () => {
      const v = await violationsAfter([
        'ALTER FUNCTION public.signup_request_create(text, text, text, jsonb, text, text, text, text) RESET search_path',
      ]);
      expect(v).toEqual([
        expect.objectContaining({ rule: 'security-definer-search-path', object: SIGNUP_REQUEST_CREATE }),
      ]);
    });

    it('ADR-055: GRANT SELECT ON signup_requests TO app_signup → exact-set violation', async () => {
      const v = await violationsAfter(['GRANT SELECT ON public.signup_requests TO app_signup']);
      expect(v).toEqual([
        expect.objectContaining({
          rule: 'rls-free-table-privileges',
          object: 'public.signup_requests',
          role: 'app_signup',
          message: expect.stringContaining('beklenen birebir {}'),
        }),
        expect.objectContaining({
          rule: 'rls-free-table-column-privilege',
          object: 'public.signup_requests',
          role: 'app_signup',
        }),
      ]);
    });

    it('ADR-055: column UPDATE (ip_hmac) revoked from cron_purger → missing column grant', async () => {
      const v = await violationsAfter(['REVOKE UPDATE (ip_hmac) ON public.signup_fingerprints FROM cron_purger']);
      expect(v).toEqual([
        expect.objectContaining({
          rule: 'rls-free-table-column-privilege',
          object: 'public.signup_fingerprints',
          role: 'cron_purger',
          message: expect.stringContaining('beklenen kolon düzeyi UPDATE yetkisi yok'),
        }),
      ]);
    });

    it('ADR-066: a deleting function handed to a role that bypasses RLS → owner violation', async () => {
      const found = await violationsAfter(['ALTER FUNCTION public.tenant_purge_run(uuid, integer) OWNER TO migrator']);
      expect(found).toEqual([
        expect.objectContaining({ rule: 'security-definer-owner', object: 'public.tenant_purge_run(uuid, integer)' }),
      ]);
    });

    it('ADR-066: a counting function handed to a role that cannot bypass RLS → owner violation', async () => {
      const found = await violationsAfter([
        'GRANT CREATE ON SCHEMA public TO app_admin',
        'ALTER FUNCTION public.lock_subscription(uuid) OWNER TO app_admin',
      ]);
      expect(found).toContainEqual(
        expect.objectContaining({ rule: 'security-definer-owner', object: 'public.lock_subscription(uuid)' }),
      );
    });

    it('ADR-066: the delete policy loses its TO clause → every session could delete its audit trail', async () => {
      const found = await violationsAfter(['ALTER POLICY audit_logs_tenant_purge ON public.audit_logs TO PUBLIC']);
      expect(found).toContainEqual(expect.objectContaining({ rule: 'rls-delete-policy', object: 'public.audit_logs' }));
      expect(await violationsAfter(['ALTER POLICY tenant_exports_tenant_purge ON public.tenant_exports TO app_tenant'])).toEqual([
        expect.objectContaining({ rule: 'rls-delete-policy', object: 'public.tenant_exports' }),
      ]);
    });

    it('ADR-066: tenant_purger with a privilege too many or too few → caught', async () => {
      for (const statement of ['GRANT INSERT ON public.orders TO tenant_purger', 'GRANT UPDATE (note) ON public.orders TO tenant_purger', 'REVOKE DELETE ON public.orders FROM tenant_purger']) {
        expect(await violationsAfter([statement]), statement).toEqual([
          expect.objectContaining({ rule: 'rls-table-privileges', object: 'public.orders', role: 'tenant_purger' }),
        ]);
      }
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
