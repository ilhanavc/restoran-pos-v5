import { describe, expect, it } from 'vitest';
import {
  CATALOG_GUARD_POLICY,
  checkCatalog,
  type CatalogSnapshot,
  type CatalogTableRow,
} from './catalog-guard.js';

/**
 * ADR-054 K2.3 i — pure checker unit tests (synthetic catalog rows, no DB).
 * The real catalog + negative controls live in
 * `__tests__/catalog-guard.integration.test.ts`.
 */

const TENANT_MATCH =
  "(tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)";
const TENANT_POLICY = {
  name: 'tenant_isolation',
  command: '*',
  using: TENANT_MATCH,
  check: TENANT_MATCH,
};

const rlsTable = (name: string): CatalogTableRow => ({
  name,
  rowSecurity: true,
  forceRowSecurity: true,
  policies: [TENANT_POLICY],
  privileges: {
    app_tenant: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
    cron_purger: [],
    app_admin: ['SELECT'],
  },
  columnPrivileges: {
    app_tenant: ['SELECT', 'INSERT', 'UPDATE'],
    cron_purger: [],
    app_admin: ['SELECT'],
  },
});

/** ADR-055 mig 079 — RLS-free signup table: cron_purger SELECT + DELETE, nobody else. */
const signupTable = (name: string): CatalogTableRow => ({
  name,
  rowSecurity: false,
  forceRowSecurity: false,
  policies: [],
  privileges: { cron_purger: ['SELECT', 'DELETE'] },
  columnPrivileges: { cron_purger: ['SELECT'] },
});

const SIGNUP_FUNCTIONS = [
  'public.signup_request_create(text, text, text, jsonb, text, text, text, text)',
  'public.signup_complete(text, timestamp with time zone)',
];

/** ADR-065 mig 087 — nobody holds a table privilege; functions are the only path. */
const PLATFORM_TABLES = [
  'public.platform_operators',
  'public.platform_sessions',
  'public.platform_events',
  'public.platform_sign_in_failures',
];
const PLATFORM_FUNCTIONS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['public.platform_operator_credentials(text)', ['app_platform']],
  ['public.platform_operator_enroll(text, text, text, bigint)', ['app_platform']],
  ['public.platform_session_open(uuid, text, bigint)', ['app_platform']],
  ['public.platform_session_touch(text)', ['app_platform']],
  ['public.platform_session_close(text)', ['app_platform']],
  ['public.platform_sign_in_failed(text, uuid)', ['app_platform']],
  ['public.platform_list_tenants()', ['app_platform']],
  ['public.platform_subscription_history(uuid)', ['app_platform']],
  ['public.platform_subscription_lock(uuid)', ['app_platform']],
  [
    'public.platform_subscription_apply(text, uuid, uuid, text, text, timestamp with time zone, integer, integer, text)',
    ['app_platform'],
  ],
  ['public.platform_payment_reference_owner(text)', []],
  ['public.platform_purge()', ['cron_purger']],
];

const AUDIT_INSERT_CHECK = `(${TENANT_MATCH} AND (tenant_id IS NOT NULL) AND (event_type !~~ 'subscription.%'::text))`;
const auditLogs = (): CatalogTableRow => ({
  ...rlsTable('public.audit_logs'),
  policies: [
    { name: 'audit_logs_tenant_insert', command: 'a', using: null, check: AUDIT_INSERT_CHECK },
    { name: 'audit_logs_tenant_select', command: 'r', using: TENANT_MATCH, check: null },
  ],
});

function cleanSnapshot(): CatalogSnapshot {
  return {
    // app_signup (ADR-055) and app_platform (ADR-065) hold no table privilege: missing map entries = empty set.
    roles: ['app_tenant', 'cron_purger', 'app_admin', 'app_signup', 'app_platform'],
    schemas: [{ name: 'public', createRoles: [] }],
    tables: [
      {
        name: 'public.tenants',
        rowSecurity: false,
        forceRowSecurity: false,
        policies: [],
        privileges: { app_tenant: ['SELECT'], cron_purger: ['SELECT'], app_admin: ['SELECT'] },
        columnPrivileges: { app_tenant: ['SELECT'], cron_purger: ['SELECT'], app_admin: ['SELECT'] },
      },
      {
        name: 'public.pgmigrations',
        rowSecurity: false,
        forceRowSecurity: false,
        policies: [],
        privileges: { app_tenant: [], cron_purger: [], app_admin: ['SELECT'] },
        columnPrivileges: { app_tenant: [], cron_purger: [], app_admin: ['SELECT'] },
      },
      {
        name: 'public.tenant_subscriptions',
        rowSecurity: false,
        forceRowSecurity: false,
        policies: [],
        privileges: { app_tenant: ['SELECT'], cron_purger: ['SELECT'], app_admin: ['SELECT'] },
        columnPrivileges: { app_tenant: ['SELECT'], cron_purger: ['SELECT'], app_admin: ['SELECT'] },
      },
      {
        name: 'public.email_deliveries',
        rowSecurity: false,
        forceRowSecurity: false,
        policies: [],
        privileges: {
          app_tenant: ['SELECT', 'INSERT', 'UPDATE'],
          cron_purger: ['SELECT', 'DELETE'],
          app_admin: ['SELECT'],
        },
        columnPrivileges: {
          app_tenant: ['SELECT', 'INSERT', 'UPDATE'],
          cron_purger: ['SELECT'],
          app_admin: ['SELECT'],
        },
      },
      {
        name: 'public.legal_acceptances',
        rowSecurity: false,
        forceRowSecurity: false,
        policies: [],
        privileges: { app_tenant: [], cron_purger: [], app_admin: ['SELECT'] },
        columnPrivileges: { app_tenant: [], cron_purger: [], app_admin: ['SELECT'] },
      },
      {
        name: 'public.legal_document_versions',
        rowSecurity: false,
        forceRowSecurity: false,
        policies: [],
        privileges: { app_tenant: ['SELECT'], cron_purger: [], app_admin: ['SELECT'] },
        columnPrivileges: { app_tenant: ['SELECT'], cron_purger: [], app_admin: ['SELECT'] },
      },
      signupTable('public.signup_requests'),
      {
        // ADR-055 K6.3: cron_purger also holds UPDATE on the ip_hmac column only.
        ...signupTable('public.signup_fingerprints'),
        columnPrivileges: { cron_purger: ['SELECT', 'UPDATE'] },
      },
      signupTable('public.signup_invites'),
      ...PLATFORM_TABLES.map((name) => ({
        name,
        rowSecurity: false,
        forceRowSecurity: false,
        policies: [],
        privileges: {},
        columnPrivileges: {},
      })),
      // ADR-066 mig 090: app_tenant reads three columns of the first one.
      ...['public.tenant_closures', 'public.protected_tenants'].map((name) => ({
        name,
        rowSecurity: false,
        forceRowSecurity: false,
        policies: [],
        privileges: { cron_purger: ['SELECT' as const], app_admin: ['SELECT' as const] },
        columnPrivileges: {
          app_tenant: name === 'public.tenant_closures' ? ['SELECT' as const] : [],
          cron_purger: ['SELECT' as const],
          app_admin: ['SELECT' as const],
        },
      })),
      auditLogs(),
      rlsTable('public.orders'),
    ],
    sequences: [
      { name: 'public.pgmigrations_id_seq', privileges: { app_tenant: [], cron_purger: [], app_admin: [] } },
    ],
    views: [],
    securityDefinerFunctions: [
      {
        // ADR-066 mig 091 — owned by the role that cannot bypass RLS.
        signature: 'public.tenant_purge_close(uuid, integer)',
        config: ['search_path=pg_catalog, public, pg_temp'],
        publicExecute: false,
        executeRoles: ['cron_purger'],
        owner: 'tenant_purger',
        ownerBypassesRls: false,
      },
      {
        signature: 'public.tenant_purge_run(uuid, integer)',
        config: ['search_path=pg_catalog, public, pg_temp'],
        publicExecute: false,
        executeRoles: ['cron_purger'],
        owner: 'tenant_purger',
        ownerBypassesRls: false,
      },
      {
        signature: 'public.tenant_purge_preview(uuid)',
        config: ['search_path=pg_catalog, public, pg_temp'],
        publicExecute: false,
        executeRoles: [],
        owner: 'migrator',
        ownerBypassesRls: true,
      },
      {
        signature: 'public.lock_subscription(uuid)',
        config: ['search_path=pg_catalog, public, pg_temp'],
        publicExecute: false,
        executeRoles: ['cron_purger'],
        owner: 'migrator',
        ownerBypassesRls: true,
      },
      {
        signature: 'public.record_deletion_notice(uuid, integer, integer)',
        config: ['search_path=pg_catalog, public, pg_temp'],
        publicExecute: false,
        executeRoles: ['cron_purger'],
        owner: 'migrator',
        ownerBypassesRls: true,
      },
      {
        // ADR-067 mig 096: the product owner, by hand.
        signature: 'public.delivery_connection_confirm(uuid, text)',
        config: ['search_path=pg_catalog, public, pg_temp'],
        publicExecute: false,
        executeRoles: [],
        owner: 'migrator',
        ownerBypassesRls: true,
      },
      ...['public.delivery_connection_lookup(text, uuid, text, text)', 'public.delivery_order_lookup(text, text)', 'public.delivery_work_tenants()', 'public.delivery_connection_prove(uuid)', 'public.delivery_poll_claim(text[])', 'public.delivery_shops_to_watch()', 'public.delivery_products_to_reopen()'].map((signature) => ({
        // ADR-067 mig 094-102.
        signature,
        config: ['search_path=pg_catalog, public, pg_temp'],
        publicExecute: false,
        executeRoles: ['app_tenant'],
        owner: 'migrator',
        ownerBypassesRls: true,
      })),
      ...SIGNUP_FUNCTIONS.map((signature) => ({
        signature,
        config: ['search_path=pg_catalog, public, pg_temp'],
        publicExecute: false,
        executeRoles: ['app_signup'],
        owner: 'migrator',
        ownerBypassesRls: true,
      })),
      ...PLATFORM_FUNCTIONS.map(([signature, executeRoles]) => ({
        signature,
        config: ['search_path=pg_catalog, public, pg_temp'],
        publicExecute: false,
        executeRoles,
        owner: 'migrator',
        ownerBypassesRls: true,
      })),
    ],
  };
}

describe('checkCatalog (ADR-054 K2.3)', () => {
  it('clean catalog → no violations', () => {
    expect(checkCatalog(cleanSnapshot())).toEqual([]);
  });

  it('exact set: a MISSING expected privilege is a violation too (not only extras)', () => {
    const s = cleanSnapshot();
    const tables = s.tables.map((t) =>
      t.name === 'public.tenants'
        ? { ...t, privileges: { ...t.privileges, app_tenant: [] }, columnPrivileges: { ...t.columnPrivileges, app_tenant: [] } }
        : t,
    );
    expect(checkCatalog({ ...s, tables })).toEqual([
      expect.objectContaining({ rule: 'rls-free-table-privileges', role: 'app_tenant', object: 'public.tenants' }),
    ]);
  });

  it('role missing from an allowlist entry = expected empty set (fail-closed)', () => {
    const s = cleanSnapshot();
    const tables = s.tables.map((t) =>
      t.name === 'public.tenants'
        ? { ...t, privileges: { ...t.privileges, other: ['SELECT' as const] }, columnPrivileges: { ...t.columnPrivileges, other: [] } }
        : t,
    );
    expect(checkCatalog({ ...s, roles: [...s.roles, 'other'], tables })).toEqual([
      expect.objectContaining({ rule: 'rls-free-table-privileges', role: 'other' }),
    ]);
  });

  it('single-role snapshot (M6 per pool) checks only that role', () => {
    const s = cleanSnapshot();
    const tables = s.tables.map((t) =>
      t.name === 'public.orders'
        ? { ...t, privileges: { ...t.privileges, cron_purger: ['TRUNCATE' as const] } }
        : t,
    );
    expect(checkCatalog({ ...s, roles: ['app_tenant'], tables })).toEqual([]);
    expect(checkCatalog({ ...s, roles: ['cron_purger'], tables })).toEqual([
      expect.objectContaining({ rule: 'table-dangerous-privilege', role: 'cron_purger', object: 'public.orders' }),
    ]);
  });

  it('app_admin is not a restricted role: schema/every-table/sequence rules skip it', () => {
    const s = cleanSnapshot();
    expect(
      checkCatalog({
        ...s,
        schemas: [{ name: 'public', createRoles: ['app_admin'] }],
        sequences: [{ name: 'public.pgmigrations_id_seq', privileges: { app_admin: ['USAGE'] } }],
      }),
    ).toEqual([]);
  });

  it('column-level REFERENCES on an RLS table is caught for restricted roles', () => {
    const s = cleanSnapshot();
    const tables = s.tables.map((t) =>
      t.name === 'public.orders'
        ? { ...t, columnPrivileges: { ...t.columnPrivileges, app_tenant: ['REFERENCES' as const] } }
        : t,
    );
    expect(checkCatalog({ ...s, tables })).toEqual([
      expect.objectContaining({ rule: 'table-dangerous-privilege', role: 'app_tenant', object: 'public.orders' }),
    ]);
  });

  it('ENABLE without FORCE row security is not enough', () => {
    const s = cleanSnapshot();
    const tables = [...s.tables, { ...rlsTable('public.half'), forceRowSecurity: false }];
    expect(checkCatalog({ ...s, tables })).toEqual([
      expect.objectContaining({ rule: 'table-without-rls', object: 'public.half' }),
    ]);
  });

  it('unlisted sequence must have an empty set', () => {
    const s = cleanSnapshot();
    const sequences = [...s.sequences, { name: 'public.x_seq', privileges: { cron_purger: ['SELECT' as const] } }];
    expect(checkCatalog({ ...s, sequences })).toEqual([
      expect.objectContaining({ rule: 'sequence-privileges', object: 'public.x_seq', role: 'cron_purger' }),
    ]);
  });

  it('SECURITY DEFINER: allowlisted, pinned, no PUBLIC, exact EXECUTE set → clean; drift → caught', () => {
    const policy = {
      ...CATALOG_GUARD_POLICY,
      securityDefinerFunctions: { 'public.lock_subscription(uuid)': ['cron_purger'] },
    };
    const fn = {
      signature: 'public.lock_subscription(uuid)',
      config: ['search_path=pg_catalog, public, pg_temp'],
      publicExecute: false,
      executeRoles: ['cron_purger'],
      owner: 'migrator',
      ownerBypassesRls: true,
    };
    const s = cleanSnapshot();
    expect(checkCatalog({ ...s, securityDefinerFunctions: [fn] }, policy)).toEqual([]);
    expect(
      checkCatalog({ ...s, securityDefinerFunctions: [{ ...fn, executeRoles: ['cron_purger', 'app_tenant'] }] }, policy),
    ).toEqual([expect.objectContaining({ rule: 'security-definer-execute-roles' })]);
  });

  it('SECURITY DEFINER: pinned search_path without pg_temp LAST → search-path violation', () => {
    const policy = {
      ...CATALOG_GUARD_POLICY,
      securityDefinerFunctions: { 'public.lock_subscription(uuid)': ['cron_purger'] },
    };
    const base = {
      signature: 'public.lock_subscription(uuid)',
      publicExecute: false,
      executeRoles: ['cron_purger'],
      owner: 'migrator',
      ownerBypassesRls: true,
    };
    const s = cleanSnapshot();
    for (const config of [
      ['search_path=pg_catalog, public'],
      ['search_path=pg_temp, pg_catalog, public'],
    ]) {
      expect(checkCatalog({ ...s, securityDefinerFunctions: [{ ...base, config }] }, policy)).toEqual([
        expect.objectContaining({ rule: 'security-definer-search-path' }),
      ]);
    }
    expect(
      checkCatalog({ ...s, securityDefinerFunctions: [{ ...base, config: ['search_path=pg_catalog, "pg_temp"'] }] }, policy),
    ).toEqual([]);
  });

  describe('ADR-055 (mig 079): column grants + app_signup', () => {
    const withTable = (name: string, patch: Partial<CatalogTableRow>): CatalogSnapshot => {
      const s = cleanSnapshot();
      return { ...s, tables: s.tables.map((t) => (t.name === name ? { ...t, ...patch } : t)) };
    };

    it('allowed column UPDATE on signup_fingerprints is clean; the same on signup_requests is not', () => {
      expect(checkCatalog(withTable('public.signup_fingerprints', {}))).toEqual([]);
      expect(
        checkCatalog(withTable('public.signup_requests', { columnPrivileges: { cron_purger: ['SELECT', 'UPDATE'] } })),
      ).toEqual([
        expect.objectContaining({
          rule: 'rls-free-table-column-privilege',
          object: 'public.signup_requests',
          role: 'cron_purger',
          message: expect.stringContaining('kolon düzeyi UPDATE yetkisine sahip'),
        }),
      ]);
    });

    it('column grant set is exact: a missing allowed column UPDATE is a violation too', () => {
      expect(
        checkCatalog(withTable('public.signup_fingerprints', { columnPrivileges: { cron_purger: ['SELECT'] } })),
      ).toEqual([
        expect.objectContaining({
          rule: 'rls-free-table-column-privilege',
          object: 'public.signup_fingerprints',
          role: 'cron_purger',
          message: expect.stringContaining('beklenen kolon düzeyi UPDATE yetkisi yok'),
        }),
      ]);
    });

    it('the column grant is per role: app_tenant column UPDATE on signup_fingerprints is caught', () => {
      expect(
        checkCatalog(
          withTable('public.signup_fingerprints', {
            columnPrivileges: { cron_purger: ['SELECT', 'UPDATE'], app_tenant: ['UPDATE'] },
          }),
        ),
      ).toEqual([
        expect.objectContaining({ rule: 'rls-free-table-column-privilege', role: 'app_tenant' }),
      ]);
    });

    it('app_signup SELECT on signup_requests → exact-set violation', () => {
      expect(
        checkCatalog(
          withTable('public.signup_requests', {
            privileges: { cron_purger: ['SELECT', 'DELETE'], app_signup: ['SELECT'] },
            columnPrivileges: { cron_purger: ['SELECT'], app_signup: ['SELECT'] },
          }),
        ),
      ).toEqual([
        expect.objectContaining({
          rule: 'rls-free-table-privileges',
          object: 'public.signup_requests',
          role: 'app_signup',
        }),
        expect.objectContaining({ rule: 'rls-free-table-column-privilege', role: 'app_signup' }),
      ]);
    });

    it('app_signup is restricted: TRUNCATE on an RLS table is a dangerous privilege', () => {
      expect(
        checkCatalog(
          withTable('public.orders', { privileges: { ...rlsTable('public.orders').privileges, app_signup: ['TRUNCATE'] } }),
        ),
      ).toEqual([
        expect.objectContaining({ rule: 'table-dangerous-privilege', role: 'app_signup', object: 'public.orders' }),
      ]);
    });

    it('signup functions: EXECUTE for app_tenant too → execute-roles violation', () => {
      const s = cleanSnapshot();
      const securityDefinerFunctions = s.securityDefinerFunctions.map((fn) =>
        fn.signature === SIGNUP_FUNCTIONS[1] ? { ...fn, executeRoles: ['app_signup', 'app_tenant'] } : fn,
      );
      expect(checkCatalog({ ...s, securityDefinerFunctions })).toEqual([
        expect.objectContaining({
          rule: 'security-definer-execute-roles',
          object: 'public.signup_complete(text, timestamp with time zone)',
        }),
      ]);
    });
  });

  describe('ADR-065 (mig 087): app_platform + audit_logs INSERT policy', () => {
    const withPolicies = (policies: CatalogTableRow['policies']): CatalogSnapshot => {
      const s = cleanSnapshot();
      return { ...s, tables: s.tables.map((t) => (t.name === 'public.audit_logs' ? { ...t, policies } : t)) };
    };
    const [insert, select] = auditLogs().policies;
    if (insert === undefined || select === undefined) throw new Error('fixture');

    it.each([
      ['the former expression', [{ ...insert, check: `(${TENANT_MATCH} AND (tenant_id IS NOT NULL))` }, select]],
      ['no INSERT policy', [select]],
      ['a second, looser INSERT policy', [insert, { ...insert, name: 'x', check: TENANT_MATCH }, select]],
      ['an extra policy for all commands', [insert, { ...TENANT_POLICY }, select]],
      ['an UPDATE policy that could rewrite the event type', [insert, { ...TENANT_POLICY, command: 'w' }, select]],
    ])('%s → rls-insert-policy', (_name, policies) => {
      const found = checkCatalog(withPolicies(policies));
      expect(found).toContainEqual(expect.objectContaining({ rule: 'rls-insert-policy', object: 'public.audit_logs' }));
      // A policy for all commands opens DELETE too, which has its own rule (ADR-066 K4).
      expect(found.filter((v) => v.rule !== 'rls-insert-policy').map((v) => v.rule)).toEqual(
        policies.some((p) => p.command === '*') ? ['rls-delete-policy'] : [],
      );
    });

    it('the audit_logs expression is NOT accepted on any other table', () => {
      const s = cleanSnapshot();
      const tables = s.tables.map((t) => (t.name === 'public.orders' ? { ...t, policies: [insert, select] } : t));
      expect(checkCatalog({ ...s, tables })).toEqual([
        expect.objectContaining({ rule: 'rls-policy', object: 'public.orders' }),
      ]);
    });

    it('app_platform holding even a column privilege on an RLS table → no-table-access-role', () => {
      const s = cleanSnapshot();
      const tables = s.tables.map((t) =>
        t.name === 'public.orders'
          ? { ...t, columnPrivileges: { ...t.columnPrivileges, app_platform: ['SELECT' as const] } }
          : t,
      );
      expect(checkCatalog({ ...s, tables })).toEqual([
        expect.objectContaining({ rule: 'no-table-access-role', object: 'public.orders', role: 'app_platform' }),
      ]);
    });
  });

  it('fails closed when the snapshot holds no restricted role at all', () => {
    const s = cleanSnapshot();
    for (const roles of [[], ['app_admin']]) {
      expect(checkCatalog({ ...s, roles })).toEqual(
        expect.arrayContaining(
          CATALOG_GUARD_POLICY.restrictedRoles.map((role) =>
            expect.objectContaining({ rule: 'restricted-role-missing', object: role }),
          ),
        ),
      );
    }
  });

  it('stale entries are reported for every allowlist kind', () => {
    const s = cleanSnapshot();
    const policy = {
      ...CATALOG_GUARD_POLICY,
      schemas: ['public', 'gone_schema'],
      sequences: { ...CATALOG_GUARD_POLICY.sequences, 'public.gone_seq': {} },
      securityDefinerFunctions: { ...CATALOG_GUARD_POLICY.securityDefinerFunctions, 'public.gone_fn()': [] },
    };
    expect(checkCatalog(s, policy).map((v) => [v.rule, v.object])).toEqual([
      ['stale-allowlist-entry', 'gone_schema'],
      ['stale-allowlist-entry', 'public.gone_seq'],
      ['stale-allowlist-entry', 'public.gone_fn()'],
    ]);
  });
});
