import { sql, type QueryExecutorProvider } from 'kysely';
import type {
  CatalogPolicyRow,
  CatalogSchemaRow,
  CatalogSecurityDefinerFunctionRow,
  CatalogSequenceRow,
  CatalogSnapshot,
  CatalogTableRow,
  CatalogViewRow,
  ColumnPrivilege,
  SequencePrivilege,
  TablePrivilege,
} from './catalog-guard.js';
import { COLUMN_PRIVILEGES, SEQUENCE_PRIVILEGES, TABLE_PRIVILEGES } from './catalog-guard.js';

/**
 * ADR-054 K2.3 — reads the catalog facts the pure `checkCatalog()` needs.
 *
 * Every privilege is measured with `has_*_privilege(role, …)`, i.e. the
 * EFFECTIVE privilege (direct grant, PUBLIC and role membership included) —
 * not the raw ACL text, which would miss inherited rights.
 *
 * Scope (inceleme B1): every non-system schema — everything except
 * `pg_catalog`, `information_schema`, `pg_toast*` and `pg_temp_*`.
 *
 * Accepts any Kysely instance (or transaction), so negative controls can read
 * inside a rolled-back transaction and M6 (ADR-054 PR-2) can read through its
 * own pool.
 */
export async function readCatalogSnapshot(
  db: QueryExecutorProvider,
  roles: readonly string[],
): Promise<CatalogSnapshot> {
  const roleList = [...roles];
  const [schemas, tables, sequences, views, functions] = await Promise.all([
    readSchemas(db, roleList),
    readTables(db, roleList),
    readSequences(db, roleList),
    readViews(db),
    readSecurityDefinerFunctions(db),
  ]);
  return { roles: roleList, schemas, tables, sequences, views, securityDefinerFunctions: functions };
}

const NON_SYSTEM_SCHEMA = sql`n.nspname <> 'pg_catalog'
  AND n.nspname <> 'information_schema'
  AND n.nspname !~ '^pg_toast'
  AND n.nspname !~ '^pg_temp_'`;

async function readSchemas(db: QueryExecutorProvider, roles: string[]): Promise<CatalogSchemaRow[]> {
  const res = await sql<{ name: string; create_roles: string[] }>`
    SELECT n.nspname AS name,
           ARRAY(SELECT r FROM unnest(${roles}::text[]) AS r
                 WHERE has_schema_privilege(r, n.oid, 'CREATE') ORDER BY r) AS create_roles
      FROM pg_namespace n
     WHERE ${NON_SYSTEM_SCHEMA}
     ORDER BY 1
  `.execute(db);
  return res.rows.map((row) => ({ name: row.name, createRoles: row.create_roles }));
}

interface TablePrivilegeRow {
  name: string;
  row_security: boolean;
  force_row_security: boolean;
  policies: CatalogPolicyRow[];
  role: string;
  privileges: TablePrivilege[];
  column_privileges: ColumnPrivilege[];
}

async function readTables(db: QueryExecutorProvider, roles: string[]): Promise<CatalogTableRow[]> {
  const res = await sql<TablePrivilegeRow>`
    SELECT n.nspname || '.' || c.relname AS name,
           c.relrowsecurity AS row_security,
           c.relforcerowsecurity AS force_row_security,
           COALESCE((SELECT jsonb_agg(jsonb_build_object(
                       'name', pol.polname,
                       'command', pol.polcmd::text,
                       'using', pg_get_expr(pol.polqual, pol.polrelid),
                       'check', pg_get_expr(pol.polwithcheck, pol.polrelid),
                       'roles', COALESCE((SELECT jsonb_agg(x.rolname::text ORDER BY x.rolname)
                                  FROM pg_roles x WHERE x.oid = ANY (pol.polroles)), '[]'::jsonb)) ORDER BY pol.polname)
                       FROM pg_policy pol WHERE pol.polrelid = c.oid), '[]'::jsonb) AS policies,
           r.role,
           ARRAY(SELECT p FROM unnest(${[...TABLE_PRIVILEGES]}::text[]) AS p
                 WHERE has_table_privilege(r.role, c.oid, p)) AS privileges,
           ARRAY(SELECT p FROM unnest(${[...COLUMN_PRIVILEGES]}::text[]) AS p
                 WHERE has_any_column_privilege(r.role, c.oid, p)) AS column_privileges
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     CROSS JOIN unnest(${roles}::text[]) AS r(role)
     WHERE c.relkind IN ('r', 'p') AND ${NON_SYSTEM_SCHEMA}
     ORDER BY 1, r.role
  `.execute(db);
  const byName = new Map<
    string,
    {
      name: string;
      rowSecurity: boolean;
      forceRowSecurity: boolean;
      policies: CatalogPolicyRow[];
      privileges: Record<string, TablePrivilege[]>;
      columnPrivileges: Record<string, ColumnPrivilege[]>;
    }
  >();
  for (const row of res.rows) {
    const table = byName.get(row.name) ?? {
      name: row.name,
      rowSecurity: row.row_security,
      forceRowSecurity: row.force_row_security,
      policies: row.policies,
      privileges: {},
      columnPrivileges: {},
    };
    table.privileges[row.role] = row.privileges;
    table.columnPrivileges[row.role] = row.column_privileges;
    byName.set(row.name, table);
  }
  return [...byName.values()];
}

async function readSequences(db: QueryExecutorProvider, roles: string[]): Promise<CatalogSequenceRow[]> {
  const res = await sql<{ name: string; role: string; privileges: SequencePrivilege[] }>`
    SELECT n.nspname || '.' || c.relname AS name,
           r.role,
           ARRAY(SELECT p FROM unnest(${[...SEQUENCE_PRIVILEGES]}::text[]) AS p
                 WHERE has_sequence_privilege(r.role, c.oid, p)) AS privileges
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     CROSS JOIN unnest(${roles}::text[]) AS r(role)
     WHERE c.relkind = 'S' AND ${NON_SYSTEM_SCHEMA}
     ORDER BY 1, r.role
  `.execute(db);
  const byName = new Map<string, { name: string; privileges: Record<string, SequencePrivilege[]> }>();
  for (const row of res.rows) {
    const sequence = byName.get(row.name) ?? { name: row.name, privileges: {} };
    sequence.privileges[row.role] = row.privileges;
    byName.set(row.name, sequence);
  }
  return [...byName.values()];
}

async function readViews(db: QueryExecutorProvider): Promise<CatalogViewRow[]> {
  const res = await sql<CatalogViewRow>`
    SELECT n.nspname || '.' || c.relname AS name, c.relkind::text AS kind
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind IN ('v', 'm', 'f') AND ${NON_SYSTEM_SCHEMA}
     ORDER BY 1
  `.execute(db);
  return res.rows;
}

async function readSecurityDefinerFunctions(
  db: QueryExecutorProvider,
): Promise<CatalogSecurityDefinerFunctionRow[]> {
  // The owner is excluded from `execute_roles`: it is `postgres` in CI and
  // `migrator` in prod, so including it would make the expected set
  // environment-dependent. `aclexplode(NULL)` yields no rows; NULL proacl is
  // the PostgreSQL default = PUBLIC EXECUTE.
  const res = await sql<{
    signature: string;
    config: string[];
    public_execute: boolean;
    execute_roles: string[];
    owner: string;
    owner_bypasses: boolean;
  }>`
    SELECT n.nspname || '.' || p.proname || '(' || oidvectortypes(p.proargtypes) || ')' AS signature,
           COALESCE(p.proconfig, ARRAY[]::text[]) AS config,
           (p.proacl IS NULL OR EXISTS (
              SELECT 1 FROM aclexplode(p.proacl) AS a
               WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE')) AS public_execute,
           ARRAY(SELECT a.grantee::regrole::text FROM aclexplode(p.proacl) AS a
                  WHERE a.grantee <> 0 AND a.grantee <> p.proowner AND a.privilege_type = 'EXECUTE'
                  ORDER BY 1) AS execute_roles,
           o.rolname::text AS owner, (o.rolbypassrls OR o.rolsuper) AS owner_bypasses
      FROM pg_proc p
      JOIN pg_roles o ON o.oid = p.proowner
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE p.prosecdef AND ${NON_SYSTEM_SCHEMA}
     ORDER BY 1
  `.execute(db);
  return res.rows.map((row) => ({
    signature: row.signature,
    config: row.config,
    publicExecute: row.public_execute,
    executeRoles: row.execute_roles,
    owner: row.owner,
    ownerBypassesRls: row.owner_bypasses,
  }));
}
