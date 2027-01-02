/**
 * ADR-054 K2.3 — catalog guard (positive allowlist).
 *
 * Pure function: catalog rows in → violation list out. No DB access here, so the
 * CI test (`__tests__/catalog-guard.integration.test.ts`), the negative controls
 * (K6.4) and the startup check M6 (K4, ADR-054 PR-2) all call the SAME checker
 * on a snapshot read by `readCatalogSnapshot()` (`catalog-snapshot.ts`).
 *
 * Why a catalog check instead of changing default privileges (K2.1): the same
 * `ALTER DEFAULT PRIVILEGES` would change the `postgres` entry in CI and the
 * `migrator` entry in prod. The guard measures the FINAL ACL of every object, so
 * it is independent of who created it with which default.
 *
 * Only the roles in `snapshot.roles` are checked (M6 passes its own pool role).
 * Owner/superuser privileges (`postgres` in CI, `migrator` in prod) are never
 * compared, so the expected sets are identical in every environment.
 */

import { TENANT_PURGE_ORDER } from './tenant-data-registry.js';

export const TABLE_PRIVILEGES = [
  'SELECT',
  'INSERT',
  'UPDATE',
  'DELETE',
  'TRUNCATE',
  'REFERENCES',
  'TRIGGER',
  'MAINTAIN',
] as const;
export type TablePrivilege = (typeof TABLE_PRIVILEGES)[number];

export const COLUMN_PRIVILEGES = ['SELECT', 'INSERT', 'UPDATE', 'REFERENCES'] as const;
export type ColumnPrivilege = (typeof COLUMN_PRIVILEGES)[number];

export const SEQUENCE_PRIVILEGES = ['USAGE', 'SELECT', 'UPDATE'] as const;
export type SequencePrivilege = (typeof SEQUENCE_PRIVILEGES)[number];

/** Privileges that must be false on EVERY table for restricted roles (K2.3 d). */
const DANGEROUS_TABLE_PRIVILEGES: readonly TablePrivilege[] = ['TRUNCATE', 'TRIGGER', 'REFERENCES'];

/** Per-role privilege lists, keyed by role name. */
export type PrivilegesByRole<P extends string> = Readonly<Record<string, readonly P[]>>;

export interface CatalogSchemaRow {
  readonly name: string;
  /** Roles from `snapshot.roles` that hold CREATE on this schema. */
  readonly createRoles: readonly string[];
}

/** One row-level-security policy, expressions as PostgreSQL prints them. */
export interface CatalogPolicyRow {
  readonly name: string;
  /** `pg_policy.polcmd`: `*` all, `r` select, `a` insert, `w` update, `d` delete. */
  readonly command: string;
  readonly using: string | null;
  readonly check: string | null;
  /** Roles the policy is limited to; absent or empty = every role. */
  readonly roles?: readonly string[];
}

export interface CatalogTableRow {
  /** `schema.name` */
  readonly name: string;
  readonly rowSecurity: boolean;
  readonly forceRowSecurity: boolean;
  readonly policies: readonly CatalogPolicyRow[];
  /** `has_table_privilege` results per checked role. */
  readonly privileges: PrivilegesByRole<TablePrivilege>;
  /** `has_any_column_privilege` results per checked role (true also via table level). */
  readonly columnPrivileges: PrivilegesByRole<ColumnPrivilege>;
}

export interface CatalogSequenceRow {
  /** `schema.name` */
  readonly name: string;
  readonly privileges: PrivilegesByRole<SequencePrivilege>;
}

export interface CatalogViewRow {
  /** `schema.name` */
  readonly name: string;
  /** `pg_class.relkind`: `v` view, `m` materialized view, `f` foreign table. */
  readonly kind: string;
}

export interface CatalogSecurityDefinerFunctionRow {
  /** `schema.name(argtype, …)` — e.g. `public.lock_subscription(uuid)`. */
  readonly signature: string;
  /** `pg_proc.proconfig` (empty when none). */
  readonly config: readonly string[];
  /** `proacl IS NULL` (PostgreSQL default) counts as PUBLIC EXECUTE. */
  readonly publicExecute: boolean;
  /** Roles granted EXECUTE, excluding PUBLIC and the function owner. */
  readonly executeRoles: readonly string[];
  readonly owner: string;
  /** The owner is a superuser or has BYPASSRLS. */
  readonly ownerBypassesRls: boolean;
}

export interface CatalogSnapshot {
  /** Roles whose privileges were read into this snapshot. */
  readonly roles: readonly string[];
  readonly schemas: readonly CatalogSchemaRow[];
  readonly tables: readonly CatalogTableRow[];
  readonly sequences: readonly CatalogSequenceRow[];
  readonly views: readonly CatalogViewRow[];
  readonly securityDefinerFunctions: readonly CatalogSecurityDefinerFunctionRow[];
}

export interface CatalogGuardPolicy {
  /** Application roles for the schema / every-table / sequence rules (K2.3 a, d, e). */
  readonly restrictedRoles: readonly string[];
  /** Allowed non-system schemas (K2.3 a). */
  readonly schemas: readonly string[];
  /** RLS-free tables with the EXACT privilege set per role; a missing role = empty set (K2.3 b, c). */
  readonly rlsFreeTables: Readonly<Record<string, PrivilegesByRole<TablePrivilege>>>;
  /**
   * Column-level privileges an RLS-free table may carry BEYOND its table-level set,
   * EXACT per role (a missing one is a violation too). The snapshot only knows
   * "some column" (`has_any_column_privilege`); the owning migration's self-check
   * pins the exact column.
   */
  readonly rlsFreeColumnGrants: Readonly<Record<string, PrivilegesByRole<ColumnPrivilege>>>;
  /** Sequences with the EXACT set per restricted role; unlisted sequence = empty set (K2.3 e). */
  readonly sequences: Readonly<Record<string, PrivilegesByRole<SequencePrivilege>>>;
  /** SECURITY DEFINER functions (signature → roles allowed to EXECUTE) (K2.3 f). */
  readonly securityDefinerFunctions: Readonly<Record<string, readonly string[]>>;
  /** Roles that may only call functions: any privilege on an RLS table is a violation. */
  readonly noTableAccessRoles: readonly string[];
  /**
   * RLS tables whose INSERT policy must carry EXACTLY this CHECK. Kept apart from
   * `POLICY_EXPRESSIONS`: there it would be merely allowed, and the guard would stay
   * green when the policy fell back to the plain tenant match (ADR-065 K3.6).
   */
  readonly requiredInsertChecks: Readonly<Record<string, string>>;
  /**
   * ADR-066 K4 — functions owned by a role that must NOT bypass RLS (signature → owner).
   * Every other SECURITY DEFINER function needs an owner that does, and never an
   * application role.
   */
  readonly rlsBoundFunctionOwners: Readonly<Record<string, string>>;
  /** ADR-066 K4 — the only role a row-deleting policy may be opened for, per table. */
  readonly deletePolicyRole: Readonly<Record<string, string>>;
  /** Exact table and column privileges on RLS tables, per role; an unlisted table = none. */
  readonly rlsTablePrivileges: Readonly<
    Record<string, Readonly<Record<string, { table: readonly TablePrivilege[]; column?: readonly ColumnPrivilege[] }>>>
  >;
}

const TENANT_MATCH =
  "(tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)";

/**
 * Roles the CI test reads: the application roles plus `app_admin` (K2.3 c).
 * `app_signup` (ADR-055 K3, mig 079) holds EXECUTE on two functions and no table
 * privilege at all — every RLS-free table expects the empty set for it.
 * `app_platform` (ADR-065 K3, mig 087) likewise: EXECUTE on ten functions only.
 * `tenant_purger` (ADR-066 K4, mig 091) owns the two deleting functions: exact set on
 * every table, RLS ones included (`rlsTablePrivileges`).
 * `ops_readonly` is not here on purpose: this list applies to EVERY RLS-free table,
 * so its column grants would have to be repeated. `ops-readonly.ts` is their only
 * list and already reports any other access, the platform_* tables included.
 */
export const CATALOG_GUARD_ROLES: readonly string[] = [
  'app_tenant',
  'cron_purger',
  'app_admin',
  'app_signup',
  'app_platform',
  'tenant_purger',
];

const PURGE_TABLES = Object.fromEntries(
  TENANT_PURGE_ORDER.map((table) => [`public.${table}`, { table: ['SELECT', 'DELETE'] as const }]),
);

/**
 * The allowlist. A new RLS-free table, sequence, schema or SECURITY DEFINER
 * function needs a row here — visible in the PR diff (K2.4: `db-migration-guard`
 * + `security-reviewer` gate).
 */
export const CATALOG_GUARD_POLICY: CatalogGuardPolicy = {
  restrictedRoles: ['app_tenant', 'cron_purger', 'app_signup', 'app_platform', 'tenant_purger'],
  schemas: ['public'],
  rlsFreeTables: {
    // Tenant resolution reads `tenants` before any tenant context (ADR-042/044).
    'public.tenants': { app_tenant: ['SELECT'], cron_purger: ['SELECT'], app_admin: ['SELECT'], tenant_purger: ['SELECT'] },
    'public.pgmigrations': { app_tenant: [], cron_purger: [], app_admin: ['SELECT'] },
    // ADR-053 K2 (mig 075): subscription state, read by the app's lock cache and by
    // the sweep's candidate list. No direct write for anyone but migrator — the only
    // write path for cron_purger is `lock_subscription(uuid)` below.
    'public.tenant_subscriptions': {
      app_tenant: ['SELECT'],
      cron_purger: ['SELECT'],
      app_admin: ['SELECT'],
      tenant_purger: ['SELECT'],
    },
    // ADR-056 K3.2-K3.3 (mig 077): PII-free email delivery ledger. The sender writes it
    // with the app pool (no DELETE); the 90-day retention deletes with cron_purger.
    'public.email_deliveries': {
      app_tenant: ['SELECT', 'INSERT', 'UPDATE'],
      cron_purger: ['SELECT', 'DELETE'],
      app_admin: ['SELECT'],
    },
    // ADR-057 K1.1 (mig 078): immutable consent ledger. Written only inside ADR-055's
    // `signup_complete` (owner migrator); no application role touches it.
    'public.legal_acceptances': { app_tenant: [], cron_purger: [], app_admin: ['SELECT'] },
    // ADR-057 K3.3 (mig 078): legal text version register. app_tenant reads it for the
    // startup check (no PII); rows are written only by the ops script as migrator.
    'public.legal_document_versions': { app_tenant: ['SELECT'], cron_purger: [], app_admin: ['SELECT'] },
    // ADR-055 K3.6 (mig 079): self-service signup. Plain e-mail + bcrypt hash (24 h),
    // HMAC fingerprints, invite hashes — written only by the two SECURITY DEFINER
    // functions below; cron_purger deletes what expired (PR-2). No other role.
    'public.signup_requests': { app_tenant: [], cron_purger: ['SELECT', 'DELETE'], app_admin: [] },
    'public.signup_fingerprints': { app_tenant: [], cron_purger: ['SELECT', 'DELETE'], app_admin: [] },
    'public.signup_invites': { app_tenant: [], cron_purger: ['SELECT', 'DELETE'], app_admin: [] },
    // ADR-065 K3.2 (mig 087): platform admin screen. No role at all, not even
    // app_platform — every access goes through the platform_* functions below.
    'public.platform_operators': { app_tenant: [], cron_purger: [], app_admin: [] },
    'public.platform_sessions': { app_tenant: [], cron_purger: [], app_admin: [] },
    'public.platform_events': { app_tenant: [], cron_purger: [], app_admin: [] },
    'public.platform_sign_in_failures': { app_tenant: [], cron_purger: [], app_admin: [] },
    // ADR-066 K8 (mig 090): closing a locked business. Approval and hold are written
    // only by the ops script as migrator, warnings by `record_deletion_notice` below.
    'public.tenant_closures': { app_tenant: [], cron_purger: ['SELECT'], app_admin: ['SELECT'], tenant_purger: ['SELECT'] },
    'public.protected_tenants': { app_tenant: [], cron_purger: ['SELECT'], app_admin: ['SELECT'], tenant_purger: ['SELECT'] },
  },
  rlsFreeColumnGrants: {
    // ADR-055 K6.3 (mig 079): the IP fingerprint is NULLed after 30 days while the
    // e-mail fingerprint stays 24 months → UPDATE on the `ip_hmac` column only
    // (the migration self-check pins the column).
    'public.signup_fingerprints': { cron_purger: ['UPDATE'] },
    // ADR-066 K8 (mig 090): tenant, lock period and due date, for the locked banner.
    // ADR-066 K4 (mig 091): `tenant_purger` writes name, code and closing date, the two
    // stamps, and nothing of the approval (the migration self-check pins the columns).
    'public.tenant_closures': { app_tenant: ['SELECT'], tenant_purger: ['UPDATE'] },
    'public.tenants': { tenant_purger: ['UPDATE'] },
    'public.tenant_subscriptions': { tenant_purger: ['UPDATE'] },
  },
  sequences: {
    'public.pgmigrations_id_seq': { app_tenant: [], cron_purger: [] },
  },
  securityDefinerFunctions: {
    // ADR-053 K2/K4 (mig 075): trial/active → locked only; app_tenant must not call it.
    'public.lock_subscription(uuid)': ['cron_purger'],
    // ADR-055 K3.2/K3.3 (mig 079): the only write path of self-service signup.
    'public.signup_request_create(text, text, text, jsonb, text, text, text, text)': ['app_signup'],
    'public.signup_complete(text, timestamp with time zone)': ['app_signup'],
    // ADR-065 K3.3 (mig 087): the only access path of the platform admin screen.
    'public.platform_operator_credentials(text)': ['app_platform'],
    'public.platform_operator_enroll(text, text, text, bigint)': ['app_platform'],
    'public.platform_session_open(uuid, text, bigint)': ['app_platform'],
    'public.platform_session_touch(text)': ['app_platform'],
    'public.platform_session_close(text)': ['app_platform'],
    'public.platform_sign_in_failed(text, uuid)': ['app_platform'],
    'public.platform_list_tenants()': ['app_platform'],
    'public.platform_subscription_history(uuid)': ['app_platform'],
    'public.platform_subscription_lock(uuid)': ['app_platform'],
    'public.platform_subscription_apply(text, uuid, uuid, text, text, timestamp with time zone, integer, integer, text)':
      ['app_platform'],
    // Called by `platform_subscription_apply` (as owner) and by migrator only.
    'public.platform_payment_reference_owner(text)': [],
    'public.platform_purge()': ['cron_purger'],
    // ADR-066 K2.3 (mig 090): stamps a warning that the e-mail ledger proves.
    'public.record_deletion_notice(uuid, integer, integer)': ['cron_purger'],
    // ADR-066 K4 (mig 091): close and delete, from the nightly job only; the preview is
    // called by its owner (the ops script) and by nobody else.
    'public.tenant_purge_close(uuid, integer)': ['cron_purger'],
    'public.tenant_purge_run(uuid, integer)': ['cron_purger'],
    'public.tenant_purge_preview(uuid)': [],
    // ADR-067 K6.3 (mig 094): webhook → two ids, before any tenant context exists.
    'public.delivery_connection_lookup(text, uuid, text, text)': ['app_tenant'],
    'public.delivery_order_lookup(text, text)': ['app_tenant'],
    // ADR-067 Amd1 (mig 095): business ids with something to do, for the delivery worker.
    'public.delivery_work_tenants()': ['app_tenant'],
    // ADR-067 Amd2 (mig 096): stamp a proved shop; the second one is called by hand only.
    'public.delivery_connection_prove(uuid)': ['app_tenant'],
    'public.delivery_connection_confirm(uuid, text)': [],
    // ADR-067 K7 (mig 097): which shops are due for reading; two ids.
    'public.delivery_poll_claim(text[])': ['app_tenant'],
    // ADR-067 Amd10 (mig 101): shops whose printers are watched; two ids.
    'public.delivery_shops_to_watch()': ['app_tenant'],
    // Amd11 (mig 102): shops with a product to open again; two ids.
    'public.delivery_products_to_reopen()': ['app_tenant'],
  },
  noTableAccessRoles: ['app_platform'],
  requiredInsertChecks: {
    // ADR-065 K3.6 (mig 087): app_tenant cannot forge payment evidence.
    'public.audit_logs': `(${TENANT_MATCH} AND (tenant_id IS NOT NULL) AND (event_type !~~ 'subscription.%'::text))`,
  },
  rlsBoundFunctionOwners: {
    'public.tenant_purge_close(uuid, integer)': 'tenant_purger',
    'public.tenant_purge_run(uuid, integer)': 'tenant_purger',
  },
  deletePolicyRole: {
    'public.audit_logs': 'tenant_purger',
    'public.refunds': 'tenant_purger',
    'public.agent_registration_keys': 'tenant_purger',
    'public.caller_bridge_keys': 'tenant_purger',
    'public.tenant_exports': 'tenant_purger',
    // ADR-067 K11 (mig 093)
    'public.platform_connections': 'tenant_purger',
    'public.platform_orders': 'tenant_purger',
    'public.platform_outbox': 'tenant_purger',
  },
  rlsTablePrivileges: {
    tenant_purger: {
      ...PURGE_TABLES,
      'public.audit_logs': { table: ['SELECT', 'DELETE', 'INSERT'], column: ['UPDATE'] },
    },
  },
};

export type CatalogViolationRule =
  | 'restricted-role-missing'
  | 'schema-not-allowlisted'
  | 'schema-create'
  | 'table-without-rls'
  | 'rls-policy'
  | 'rls-insert-policy'
  | 'rls-delete-policy'
  | 'rls-table-privileges'
  | 'rls-free-table-privileges'
  | 'rls-free-table-column-privilege'
  | 'table-dangerous-privilege'
  | 'no-table-access-role'
  | 'sequence-privileges'
  | 'view-present'
  | 'security-definer-not-allowlisted'
  | 'security-definer-search-path'
  | 'security-definer-public-execute'
  | 'security-definer-execute-roles'
  | 'security-definer-owner'
  | 'stale-allowlist-entry';

export interface CatalogViolation {
  readonly rule: CatalogViolationRule;
  /** Schema, `schema.table`, sequence or function signature. */
  readonly object: string;
  readonly role?: string;
  /** Turkish, for test output and the M6 log line. */
  readonly message: string;
}

/**
 * Checks a catalog snapshot against the allowlist policy (ADR-054 K2.3 a–h).
 * Returns an empty list when the catalog is in the expected state.
 */
export function checkCatalog(
  snapshot: CatalogSnapshot,
  policy: CatalogGuardPolicy = CATALOG_GUARD_POLICY,
): CatalogViolation[] {
  const restricted = snapshot.roles.filter((role) => policy.restrictedRoles.includes(role));
  // Fail closed (security review 2026-11-29): a snapshot holding NO restricted
  // role would pass every role-scoped rule silently. A single-role snapshot is
  // legitimate (M6 checks each pool with its own role), so only "none" fails.
  const missingRoles: CatalogViolation[] = (restricted.length > 0 ? [] : policy.restrictedRoles)
    .map((role) => ({
      rule: 'restricted-role-missing' as const,
      object: role,
      role,
      message: `${role} rolü katalog görüntüsünde yok — denetim bu rolü kontrol edemedi`,
    }));
  return [
    ...missingRoles,
    ...checkSchemas(snapshot, policy, restricted),
    ...checkTables(snapshot, policy, restricted),
    ...checkSequences(snapshot, policy, restricted),
    ...checkViews(snapshot),
    ...checkSecurityDefinerFunctions(snapshot, policy),
    ...checkStaleEntries(snapshot, policy),
  ];
}

/** Order-insensitive exact set equality. */
function sameSet(a: readonly string[], b: readonly string[]): boolean {
  const left = new Set(a);
  const right = new Set(b);
  return left.size === right.size && [...left].every((x) => right.has(x));
}

function formatSet(values: readonly string[]): string {
  return values.length === 0 ? '{}' : `{${[...values].sort().join(', ')}}`;
}

// K2.3 a — every non-system schema is allowlisted; restricted roles cannot CREATE.
function checkSchemas(
  snapshot: CatalogSnapshot,
  policy: CatalogGuardPolicy,
  restricted: readonly string[],
): CatalogViolation[] {
  const out: CatalogViolation[] = [];
  for (const schema of snapshot.schemas) {
    if (!policy.schemas.includes(schema.name)) {
      out.push({
        rule: 'schema-not-allowlisted',
        object: schema.name,
        message: `sistem dışı şema "${schema.name}" beyaz listede değil (yeni şema = bekçi beyaz listesine satır)`,
      });
    }
    for (const role of restricted.filter((r) => schema.createRoles.includes(r))) {
      out.push({
        rule: 'schema-create',
        object: schema.name,
        role,
        message: `${role} "${schema.name}" şemasında CREATE yetkisine sahip (tablo/fonksiyon yaratıp bekçiyi atlatabilir)`,
      });
    }
  }
  return out;
}

/** The only two conditions a policy may carry (audit N-23). */
const POLICY_EXPRESSIONS: readonly string[] = [
  TENANT_MATCH,
  `(${TENANT_MATCH} AND (tenant_id IS NOT NULL))`,
];

const isPurgerOnly = (p: CatalogPolicyRow): boolean => p.roles?.length === 1 && p.roles[0] === 'tenant_purger';

/**
 * ADR-066 K4 — these tables have no DELETE policy for the application on purpose. One is
 * opened for `tenant_purger`; losing its `TO` clause would let every restaurant session
 * delete its own audit and refund records.
 */
function checkDeletePolicies(table: CatalogTableRow, role: string | undefined): CatalogViolation[] {
  if (role === undefined) return [];
  return table.policies
    .filter((p) => p.command === 'd' || p.command === '*')
    .filter((p) => !(p.roles?.length === 1 && p.roles[0] === role))
    .map((p) => ({
      rule: 'rls-delete-policy' as const,
      object: table.name,
      message: `${table.name} politikası ${p.name} silmeyi ${role} dışında bir role de açıyor`,
    }));
}

/** ADR-066 K4 — the exact privileges of a role on every RLS table. */
function checkRlsTablePrivileges(
  table: CatalogTableRow,
  policy: CatalogGuardPolicy,
  roles: readonly string[],
): CatalogViolation[] {
  const out: CatalogViolation[] = [];
  for (const [role, tables] of Object.entries(policy.rlsTablePrivileges)) {
    if (!roles.includes(role)) continue;
    const expected = tables[table.name];
    const wantTable = expected?.table ?? [];
    const actual = table.privileges[role] ?? [];
    const wantColumn = new Set<string>([...wantTable, ...(expected?.column ?? [])]);
    const columns = (table.columnPrivileges[role] ?? []).filter((p) => !wantColumn.has(p));
    const missing = (expected?.column ?? []).filter((p) => !(table.columnPrivileges[role] ?? []).includes(p));
    if (!sameSet(actual, wantTable) || columns.length > 0 || missing.length > 0) {
      out.push({
        rule: 'rls-table-privileges',
        object: table.name,
        role,
        message: `${role} ${table.name} yetki kümesi ${formatSet([...actual, ...columns.map((p) => `${p} (kolon)`)])}, beklenen birebir ${formatSet([...wantTable, ...(expected?.column ?? []).map((p) => `${p} (kolon)`)])}`,
      });
    }
  }
  return out;
}

// Audit N-23 — RLS switched on says nothing about WHAT it lets through: `USING (true)`
// would expose every tenant while the flags stay green.
function checkRlsPolicies(table: CatalogTableRow, requiredInsertCheck: string | undefined): CatalogViolation[] {
  const out: CatalogViolation[] = [];
  if (requiredInsertCheck !== undefined) {
    // Policies are OR-ed: one looser write policy (`*`, a second INSERT, an UPDATE
    // that rewrites the row) would undo the restriction, so none may exist.
    // One made for `tenant_purger` alone is judged by `checkDeletePolicies`.
    const writes = table.policies.filter((p) => p.command !== 'r' && !isPurgerOnly(p));
    if (writes.length !== 1 || writes[0]?.command !== 'a' || writes[0].check !== requiredInsertCheck) {
      out.push({
        rule: 'rls-insert-policy',
        object: table.name,
        message: `${table.name} ekleme politikası zorunlu ifadeyi taşımıyor ya da ikinci bir yazma politikası var (uygulama rolü sahte kayıt ekleyebilir)`,
      });
    }
  }
  if (!table.policies.some((p) => p.command === '*' || p.command === 'r')) {
    out.push({
      rule: 'rls-policy',
      object: table.name,
      message: `${table.name} için okuma politikası yok (tablo uygulamaya boş görünür)`,
    });
  }
  for (const p of table.policies) {
    if (requiredInsertCheck !== undefined && p.command !== 'r' && !isPurgerOnly(p)) continue; // checked above
    // INSERT has only CHECK; for the others a missing CHECK falls back to USING.
    const main = p.command === 'a' ? p.check : p.using;
    const extra = p.command === 'a' ? p.using : p.check;
    if (
      main === null ||
      !POLICY_EXPRESSIONS.includes(main) ||
      (extra !== null && !POLICY_EXPRESSIONS.includes(extra))
    ) {
      out.push({
        rule: 'rls-policy',
        object: table.name,
        message: `${table.name} politikası ${p.name} işletme eşitliği dışında bir koşul taşıyor`,
      });
    }
  }
  return out;
}

// K2.3 b, c, d — tables.
function checkTables(
  snapshot: CatalogSnapshot,
  policy: CatalogGuardPolicy,
  restricted: readonly string[],
): CatalogViolation[] {
  const out: CatalogViolation[] = [];
  for (const table of snapshot.tables) {
    const expected = policy.rlsFreeTables[table.name];
    if (expected !== undefined) {
      out.push(
        ...checkRlsFreeTable(table, expected, policy.rlsFreeColumnGrants[table.name] ?? {}, snapshot.roles),
      );
    } else if (!(table.rowSecurity && table.forceRowSecurity)) {
      out.push({
        rule: 'table-without-rls',
        object: table.name,
        message: `${table.name} force-RLS değil (ENABLE + FORCE) ve RLS'siz tablo beyaz listesinde değil`,
      });
    } else {
      out.push(...checkRlsPolicies(table, policy.requiredInsertChecks[table.name]));
      out.push(...checkDeletePolicies(table, policy.deletePolicyRole[table.name]));
      out.push(...checkRlsTablePrivileges(table, policy, snapshot.roles));
      out.push(...checkNoTableAccess(table, snapshot.roles.filter((r) => policy.noTableAccessRoles.includes(r))));
    }
    out.push(...checkDangerousPrivileges(table, restricted));
  }
  return out;
}

// ADR-065 K3.2 — on RLS-free tables the exact set already covers these roles.
function checkNoTableAccess(table: CatalogTableRow, roles: readonly string[]): CatalogViolation[] {
  const out: CatalogViolation[] = [];
  for (const role of roles) {
    const held = [...new Set<string>([...(table.privileges[role] ?? []), ...(table.columnPrivileges[role] ?? [])])];
    if (held.length > 0) {
      out.push({
        rule: 'no-table-access-role',
        object: table.name,
        role,
        message: `${role} ${table.name} üzerinde ${formatSet(held)} yetkisine sahip (bu rol hiçbir tabloya dokunamaz, yalnız fonksiyon çağırır)`,
      });
    }
  }
  return out;
}

// K2.3 c — exact table-level set + exact column-level extras beyond it.
function checkRlsFreeTable(
  table: CatalogTableRow,
  expectedByRole: PrivilegesByRole<TablePrivilege>,
  columnGrantsByRole: PrivilegesByRole<ColumnPrivilege>,
  roles: readonly string[],
): CatalogViolation[] {
  const out: CatalogViolation[] = [];
  for (const role of roles) {
    const expected = expectedByRole[role] ?? [];
    const actual = table.privileges[role] ?? [];
    if (!sameSet(actual, expected)) {
      out.push({
        rule: 'rls-free-table-privileges',
        object: table.name,
        role,
        message: `${role} ${table.name} yetki kümesi ${formatSet(actual)}, beklenen birebir ${formatSet(expected)}`,
      });
    }
    // has_any_column_privilege is also true through the table-level grant, so
    // only a column privilege OUTSIDE the expected table set is a violation.
    const columnActual = table.columnPrivileges[role] ?? [];
    const columnAllowed = columnGrantsByRole[role] ?? [];
    const columnExtra = columnActual.filter(
      (p) => !(expected as readonly string[]).includes(p) && !columnAllowed.includes(p),
    );
    for (const privilege of columnExtra) {
      out.push({
        rule: 'rls-free-table-column-privilege',
        object: table.name,
        role,
        message: `${role} ${table.name} üzerinde kolon düzeyi ${privilege} yetkisine sahip (tablo düzeyi kontrolü atlatır)`,
      });
    }
    for (const privilege of columnAllowed.filter((p) => !columnActual.includes(p))) {
      out.push({
        rule: 'rls-free-table-column-privilege',
        object: table.name,
        role,
        message: `${role} ${table.name} üzerinde beklenen kolon düzeyi ${privilege} yetkisi yok`,
      });
    }
  }
  return out;
}

// K2.3 d — TRUNCATE bypasses RLS; TRIGGER/REFERENCES are not the app role's job.
function checkDangerousPrivileges(
  table: CatalogTableRow,
  restricted: readonly string[],
): CatalogViolation[] {
  const out: CatalogViolation[] = [];
  for (const role of restricted) {
    const actual = table.privileges[role] ?? [];
    const found = DANGEROUS_TABLE_PRIVILEGES.filter((p) => actual.includes(p));
    if ((table.columnPrivileges[role] ?? []).includes('REFERENCES') && !found.includes('REFERENCES')) {
      found.push('REFERENCES');
    }
    for (const privilege of found) {
      out.push({
        rule: 'table-dangerous-privilege',
        object: table.name,
        role,
        message: `${role} ${table.name} üzerinde ${privilege} yetkisine sahip (TRUNCATE RLS'yi atlar; TRIGGER/REFERENCES uygulama rolünün işi değil)`,
      });
    }
  }
  return out;
}

// K2.3 e — sequences: exact set, unlisted sequence = empty set.
function checkSequences(
  snapshot: CatalogSnapshot,
  policy: CatalogGuardPolicy,
  restricted: readonly string[],
): CatalogViolation[] {
  const out: CatalogViolation[] = [];
  for (const sequence of snapshot.sequences) {
    const expectedByRole = policy.sequences[sequence.name] ?? {};
    for (const role of restricted) {
      const expected = expectedByRole[role] ?? [];
      const actual = sequence.privileges[role] ?? [];
      if (!sameSet(actual, expected)) {
        out.push({
          rule: 'sequence-privileges',
          object: sequence.name,
          role,
          message: `${role} ${sequence.name} sequence yetki kümesi ${formatSet(actual)}, beklenen birebir ${formatSet(expected)}`,
        });
      }
    }
  }
  return out;
}

// K2.3 g — a view runs with its OWNER's rights (BYPASSRLS migrator) → none allowed.
function checkViews(snapshot: CatalogSnapshot): CatalogViolation[] {
  return snapshot.views.map((view) => ({
    rule: 'view-present' as const,
    object: view.name,
    message: `${view.name} görünüm/materialized view/foreign table (relkind ${view.kind}) — sistem dışı şemada yasak (gerekirse ayrı ADR: beyaz liste + security_invoker)`,
  }));
}

// K2.3 f — SECURITY DEFINER: allowlisted, pinned search_path, no PUBLIC EXECUTE, exact EXECUTE set.
function checkSecurityDefinerFunctions(
  snapshot: CatalogSnapshot,
  policy: CatalogGuardPolicy,
): CatalogViolation[] {
  const out: CatalogViolation[] = [];
  for (const fn of snapshot.securityDefinerFunctions) {
    const expected = policy.securityDefinerFunctions[fn.signature];
    if (expected === undefined) {
      out.push({
        rule: 'security-definer-not-allowlisted',
        object: fn.signature,
        message: `SECURITY DEFINER fonksiyon ${fn.signature} beyaz listede değil`,
      });
    } else if (!sameSet(fn.executeRoles, expected)) {
      out.push({
        rule: 'security-definer-execute-roles',
        object: fn.signature,
        message: `${fn.signature} EXECUTE rol kümesi ${formatSet(fn.executeRoles)}, beklenen birebir ${formatSet(expected)}`,
      });
    }
    // A pinned search_path must also list pg_temp LAST: otherwise pg_temp is
    // searched first implicitly and a temp table (PUBLIC has TEMP by default)
    // can shadow a table the function uses (security review 2026-11-29).
    const searchPath = fn.config.find((entry) => entry.startsWith('search_path='));
    const lastEntry = searchPath
      ?.slice('search_path='.length)
      .split(',')
      .map((part) => part.trim().replace(/^"(.*)"$/, '$1'))
      .pop();
    if (searchPath === undefined || lastEntry !== 'pg_temp') {
      out.push({
        rule: 'security-definer-search-path',
        object: fn.signature,
        message: `${fn.signature} proconfig'te sabit search_path yok ya da pg_temp en sonda değil (SET search_path = pg_catalog, public, pg_temp zorunlu)`,
      });
    }
    // ADR-066 K4 — a deletion that could bypass RLS would reach every restaurant with
    // one wrong WHERE; the others count rows and would silently count too few without it.
    const boundOwner = policy.rlsBoundFunctionOwners[fn.signature];
    const ownerOk =
      boundOwner === undefined
        ? fn.ownerBypassesRls && !policy.restrictedRoles.includes(fn.owner)
        : fn.owner === boundOwner && !fn.ownerBypassesRls;
    if (expected !== undefined && !ownerOk) {
      out.push({
        rule: 'security-definer-owner',
        object: fn.signature,
        message:
          boundOwner === undefined
            ? `${fn.signature} sahibi ${fn.owner} RLS'i aşamıyor ya da uygulama rolü`
            : `${fn.signature} sahibi ${fn.owner} (RLS'i aşamayan ${boundOwner} olmalı)`,
      });
    }
    if (fn.publicExecute) {
      out.push({
        rule: 'security-definer-public-execute',
        object: fn.signature,
        message: `${fn.signature} PUBLIC'e EXECUTE açık (REVOKE EXECUTE … FROM PUBLIC unutulmuş; proacl NULL da açık sayılır)`,
      });
    }
  }
  return out;
}

// K2.3 h — every allowlist entry must exist in the catalog.
function checkStaleEntries(snapshot: CatalogSnapshot, policy: CatalogGuardPolicy): CatalogViolation[] {
  const groups: ReadonlyArray<[string, readonly string[], ReadonlySet<string>]> = [
    ['şema', policy.schemas, new Set(snapshot.schemas.map((s) => s.name))],
    ['RLS\'siz tablo', Object.keys(policy.rlsFreeTables), new Set(snapshot.tables.map((t) => t.name))],
    ['sequence', Object.keys(policy.sequences), new Set(snapshot.sequences.map((s) => s.name))],
    [
      'SECURITY DEFINER fonksiyon',
      Object.keys(policy.securityDefinerFunctions),
      new Set(snapshot.securityDefinerFunctions.map((f) => f.signature)),
    ],
  ];
  const out: CatalogViolation[] = [];
  for (const [label, entries, present] of groups) {
    for (const entry of entries.filter((e) => !present.has(e))) {
      out.push({
        rule: 'stale-allowlist-entry',
        object: entry,
        message: `bayat beyaz liste girdisi: ${label} "${entry}" katalogda yok (ya da beklenen türde değil)`,
      });
    }
  }
  return out;
}
