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

const rlsTable = (name: string): CatalogTableRow => ({
  name,
  rowSecurity: true,
  forceRowSecurity: true,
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

function cleanSnapshot(): CatalogSnapshot {
  return {
    roles: ['app_tenant', 'cron_purger', 'app_admin'],
    schemas: [{ name: 'public', createRoles: [] }],
    tables: [
      {
        name: 'public.tenants',
        rowSecurity: false,
        forceRowSecurity: false,
        privileges: { app_tenant: ['SELECT'], cron_purger: ['SELECT'], app_admin: ['SELECT'] },
        columnPrivileges: { app_tenant: ['SELECT'], cron_purger: ['SELECT'], app_admin: ['SELECT'] },
      },
      {
        name: 'public.pgmigrations',
        rowSecurity: false,
        forceRowSecurity: false,
        privileges: { app_tenant: [], cron_purger: [], app_admin: ['SELECT'] },
        columnPrivileges: { app_tenant: [], cron_purger: [], app_admin: ['SELECT'] },
      },
      {
        name: 'public.tenant_subscriptions',
        rowSecurity: false,
        forceRowSecurity: false,
        privileges: { app_tenant: ['SELECT'], cron_purger: ['SELECT'], app_admin: ['SELECT'] },
        columnPrivileges: { app_tenant: ['SELECT'], cron_purger: ['SELECT'], app_admin: ['SELECT'] },
      },
      {
        name: 'public.email_deliveries',
        rowSecurity: false,
        forceRowSecurity: false,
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
        privileges: { app_tenant: [], cron_purger: [], app_admin: ['SELECT'] },
        columnPrivileges: { app_tenant: [], cron_purger: [], app_admin: ['SELECT'] },
      },
      {
        name: 'public.legal_document_versions',
        rowSecurity: false,
        forceRowSecurity: false,
        privileges: { app_tenant: ['SELECT'], cron_purger: [], app_admin: ['SELECT'] },
        columnPrivileges: { app_tenant: ['SELECT'], cron_purger: [], app_admin: ['SELECT'] },
      },
      rlsTable('public.orders'),
    ],
    sequences: [
      { name: 'public.pgmigrations_id_seq', privileges: { app_tenant: [], cron_purger: [], app_admin: [] } },
    ],
    views: [],
    securityDefinerFunctions: [
      {
        signature: 'public.lock_subscription(uuid)',
        config: ['search_path=pg_catalog, public, pg_temp'],
        publicExecute: false,
        executeRoles: ['cron_purger'],
      },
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
