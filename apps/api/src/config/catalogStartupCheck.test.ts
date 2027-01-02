/**
 * M6 (ADR-054 K4) — startup catalog check.
 *
 * Unit: fake role/snapshot readers, real `checkCatalog()` (the SAME pure
 * checker as CI — K2.3 i). Integration (DATABASE_URL, pos_test / CI): the real
 * app_tenant and cron_purger pools after all migrations → zero violations.
 */

import { describe, it, expect, vi, afterAll } from 'vitest';
import type { QueryExecutorProvider } from 'kysely';
import { CATALOG_GUARD_POLICY, createKysely, type CatalogSnapshot, type OpsReadonlyFacts } from '@restoran-pos/db';
import { runOpsReadonlyCheck, runStartupCatalogCheck, type CatalogCheckLogger } from './catalogStartupCheck.js';
import { createAppPlatformPool } from '../__tests__/helpers/appPlatformPool.js';
import { createAppTenantPool } from '../__tests__/helpers/appTenantPool.js';
import { createCronPurgerPool } from '../__tests__/helpers/cronPurgerPool.js';

const FAKE_DB = {} as QueryExecutorProvider;

const TENANT_MATCH =
  "(tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)";
const TENANT_POLICY = {
  name: 'tenant_isolation',
  command: '*',
  using: TENANT_MATCH,
  check: TENANT_MATCH,
};

function cleanSnapshot(role: string): CatalogSnapshot {
  return {
    roles: [role],
    schemas: [{ name: 'public', createRoles: [] }],
    tables: [
      {
        name: 'public.tenants',
        rowSecurity: false,
        forceRowSecurity: false,
        policies: [],
        privileges: { [role]: ['SELECT'] },
        columnPrivileges: { [role]: ['SELECT'] },
      },
      {
        name: 'public.pgmigrations',
        rowSecurity: false,
        forceRowSecurity: false,
        policies: [],
        privileges: { [role]: [] },
        columnPrivileges: { [role]: [] },
      },
      {
        // ADR-053 mig 075 — allowlisted RLS-free table (SELECT for both pool roles).
        name: 'public.tenant_subscriptions',
        rowSecurity: false,
        forceRowSecurity: false,
        policies: [],
        privileges: { [role]: ['SELECT'] },
        columnPrivileges: { [role]: ['SELECT'] },
      },
      {
        // ADR-056 mig 077 — allowlisted RLS-free ledger; grants differ per pool role.
        name: 'public.email_deliveries',
        rowSecurity: false,
        forceRowSecurity: false,
        policies: [],
        privileges: {
          [role]: role === 'cron_purger' ? ['SELECT', 'DELETE'] : ['SELECT', 'INSERT', 'UPDATE'],
        },
        columnPrivileges: {
          [role]: role === 'cron_purger' ? ['SELECT'] : ['SELECT', 'INSERT', 'UPDATE'],
        },
      },
      {
        // ADR-057 mig 078 — immutable consent ledger; no pool role has any grant.
        name: 'public.legal_acceptances',
        rowSecurity: false,
        forceRowSecurity: false,
        policies: [],
        privileges: { [role]: [] },
        columnPrivileges: { [role]: [] },
      },
      {
        // ADR-057 mig 078 — legal text version register; app_tenant reads it only.
        name: 'public.legal_document_versions',
        rowSecurity: false,
        forceRowSecurity: false,
        policies: [],
        privileges: { [role]: role === 'app_tenant' ? ['SELECT'] : [] },
        columnPrivileges: { [role]: role === 'app_tenant' ? ['SELECT'] : [] },
      },
      ...['public.signup_requests', 'public.signup_fingerprints', 'public.signup_invites'].map((name) => ({
        // ADR-055 mig 079 — signup tables: cron_purger SELECT + DELETE only (plus
        // UPDATE on signup_fingerprints.ip_hmac); app_tenant nothing.
        name,
        rowSecurity: false,
        forceRowSecurity: false,
        policies: [],
        privileges: { [role]: role === 'cron_purger' ? (['SELECT', 'DELETE'] as const) : [] },
        columnPrivileges: {
          [role]:
            role !== 'cron_purger'
              ? []
              : name === 'public.signup_fingerprints'
                ? (['SELECT', 'UPDATE'] as const)
                : (['SELECT'] as const),
        },
      })),
      ...[
        'public.platform_operators',
        'public.platform_sessions',
        'public.platform_events',
        'public.platform_sign_in_failures',
      ].map((name) => ({
        // ADR-065 mig 087 — platform admin tables; no pool role has any grant.
        name,
        rowSecurity: false,
        forceRowSecurity: false,
        policies: [],
        privileges: { [role]: [] },
        columnPrivileges: { [role]: [] },
      })),
      ...['public.tenant_closures', 'public.protected_tenants'].map((name) => ({
        // ADR-066 mig 090 — cron_purger reads both; app_tenant three columns of the first.
        name,
        rowSecurity: false,
        forceRowSecurity: false,
        policies: [],
        privileges: { [role]: role === 'cron_purger' ? (['SELECT'] as const) : [] },
        columnPrivileges: {
          [role]:
            role === 'cron_purger' || (role === 'app_tenant' && name === 'public.tenant_closures')
              ? (['SELECT'] as const)
              : [],
        },
      })),
      {
        name: 'public.orders',
        rowSecurity: true,
        forceRowSecurity: true,
        policies: [TENANT_POLICY],
        privileges: { [role]: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'] },
        columnPrivileges: { [role]: ['SELECT', 'INSERT', 'UPDATE'] },
      },
    ],
    sequences: [{ name: 'public.pgmigrations_id_seq', privileges: { [role]: [] } }],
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
        // ADR-066 mig 090.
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
      ...[
        'public.signup_request_create(text, text, text, jsonb, text, text, text, text)',
        'public.signup_complete(text, timestamp with time zone)',
      ].map((signature) => ({
        // ADR-055 mig 079 — the only signup write path; EXECUTE app_signup only.
        signature,
        config: ['search_path=pg_catalog, public, pg_temp'],
        publicExecute: false,
        executeRoles: ['app_signup'],
        owner: 'migrator',
        ownerBypassesRls: true,
      })),
      // ADR-065 mig 087 — the only access path of the platform admin screen.
      ...Object.entries(CATALOG_GUARD_POLICY.securityDefinerFunctions)
        .filter(([signature]) => signature.startsWith('public.platform_'))
        .map(([signature, executeRoles]) => ({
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

function fakeLogger(): CatalogCheckLogger & {
  error: ReturnType<typeof vi.fn>;
  warn: ReturnType<typeof vi.fn>;
  info: ReturnType<typeof vi.fn>;
} {
  return { error: vi.fn(), warn: vi.fn(), info: vi.fn() };
}

describe('runStartupCatalogCheck (unit)', () => {
  it('temiz katalog → error yok, Sentry yok, tek info', async () => {
    const logger = fakeLogger();
    const captureError = vi.fn();
    await runStartupCatalogCheck(
      [
        { name: 'app', db: FAKE_DB },
        { name: 'cron', db: FAKE_DB },
      ],
      {
        logger,
        captureError,
        readCurrentRole: vi.fn().mockResolvedValueOnce('app_tenant').mockResolvedValueOnce('cron_purger'),
        readSnapshot: (_db, roles) => Promise.resolve(cleanSnapshot(roles[0] ?? '')),
      },
    );
    expect(logger.error).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
    expect(captureError).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledTimes(1);
  });

  it('her havuzun snapshot\'ı KENDİ rolüyle okunur', async () => {
    const readSnapshot = vi.fn((_db: QueryExecutorProvider, roles: readonly string[]) =>
      Promise.resolve(cleanSnapshot(roles[0] ?? '')),
    );
    await runStartupCatalogCheck(
      [
        { name: 'app', db: FAKE_DB },
        { name: 'cron', db: FAKE_DB },
      ],
      {
        logger: fakeLogger(),
        captureError: vi.fn(),
        readCurrentRole: vi.fn().mockResolvedValueOnce('app_tenant').mockResolvedValueOnce('cron_purger'),
        readSnapshot,
      },
    );
    expect(readSnapshot.mock.calls.map((c) => c[1])).toEqual([['app_tenant'], ['cron_purger']]);
  });

  it('ihlal (iki havuzda) → TEK error log, kural adları + havuz, TEK Sentry olayı, reject yok', async () => {
    const logger = fakeLogger();
    const captureError = vi.fn();
    const dirty = (role: string): CatalogSnapshot => {
      const base = cleanSnapshot(role);
      return {
        ...base,
        tables: base.tables.map((t) =>
          t.name === 'public.tenants'
            ? { ...t, privileges: { [role]: ['SELECT', 'UPDATE', 'DELETE'] } }
            : t.name === 'public.orders'
              ? { ...t, privileges: { [role]: ['SELECT', 'TRUNCATE'] } }
              : t,
        ),
      };
    };
    await expect(
      runStartupCatalogCheck(
        [
          { name: 'app', db: FAKE_DB },
          { name: 'cron', db: FAKE_DB },
        ],
        {
          logger,
          captureError,
          readCurrentRole: vi.fn().mockResolvedValueOnce('app_tenant').mockResolvedValueOnce('cron_purger'),
          readSnapshot: (_db, roles) => Promise.resolve(dirty(roles[0] ?? '')),
        },
      ),
    ).resolves.toBeUndefined();

    expect(logger.error).toHaveBeenCalledTimes(1);
    const [payload, message] = logger.error.mock.calls[0] as [
      { count: number; violations: Array<{ pool: string; rule: string; role?: string }> },
      string,
    ];
    expect(message).toContain('M6 FAIL');
    expect(message).toContain('rls-free-table-privileges');
    expect(message).toContain('table-dangerous-privilege');
    expect(payload.violations.map((v) => `${v.pool}:${v.role}:${v.rule}`).sort()).toEqual([
      'app:app_tenant:rls-free-table-privileges',
      'app:app_tenant:table-dangerous-privilege',
      'cron:cron_purger:rls-free-table-privileges',
      'cron:cron_purger:table-dangerous-privilege',
    ]);
    expect(payload.count).toBe(4);
    expect(captureError).toHaveBeenCalledTimes(1);
    expect(logger.info).not.toHaveBeenCalled();
  });

  it('havuzun rolü kısıtlı rol değilse (ör. postgres) fail-closed → restricted-role-missing alarmı', async () => {
    const logger = fakeLogger();
    await runStartupCatalogCheck([{ name: 'app', db: FAKE_DB }], {
      logger,
      captureError: vi.fn(),
      readCurrentRole: () => Promise.resolve('postgres'),
      readSnapshot: (_db, roles) => Promise.resolve(cleanSnapshot(roles[0] ?? '')),
    });
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error.mock.calls[0]?.[1]).toContain('restricted-role-missing');
  });

  it('okuyucu hata fırlatırsa → warn, error/Sentry yok, reject yok; diğer havuz yine denetlenir', async () => {
    const logger = fakeLogger();
    const captureError = vi.fn();
    await expect(
      runStartupCatalogCheck(
        [
          { name: 'app', db: FAKE_DB },
          { name: 'cron', db: FAKE_DB },
        ],
        {
          logger,
          captureError,
          readCurrentRole: vi.fn().mockResolvedValueOnce('app_tenant').mockResolvedValueOnce('cron_purger'),
          readSnapshot: vi
            .fn()
            .mockRejectedValueOnce(new Error('connection terminated'))
            .mockResolvedValueOnce(cleanSnapshot('cron_purger')),
        },
      ),
    ).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0]?.[0]).toEqual({ pool: 'app', err: 'connection terminated' });
    expect(logger.error).not.toHaveBeenCalled();
    expect(captureError).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledTimes(1);
  });
});

const DATABASE_URL = process.env['DATABASE_URL'];

describe.skipIf(DATABASE_URL === undefined)('runStartupCatalogCheck (entegrasyon, gerçek roller)', () => {
  const appDb = createKysely(createAppTenantPool(DATABASE_URL ?? ''));
  const cronDb = createKysely(createCronPurgerPool(DATABASE_URL ?? ''));
  const platformDb = createKysely(createAppPlatformPool(DATABASE_URL ?? ''));

  afterAll(async () => {
    await appDb.destroy();
    await cronDb.destroy();
    await platformDb.destroy();
  });

  it('app_platform havuzu (ADR-065) → rol tanınıyor, sıfır ihlal', async () => {
    const logger = fakeLogger();
    await runStartupCatalogCheck([{ name: 'platform', db: platformDb }], { logger, captureError: vi.fn() });
    expect(logger.error.mock.calls).toEqual([]);
    expect(logger.info.mock.calls[0]?.[0]).toEqual({ checked: [{ pool: 'platform', role: 'app_platform' }] });
  });

  it('app_tenant + cron_purger havuzları, bütün migration\'lardan sonra → sıfır ihlal', async () => {
    const logger = fakeLogger();
    const captureError = vi.fn();
    await runStartupCatalogCheck(
      [
        { name: 'app', db: appDb },
        { name: 'cron', db: cronDb },
      ],
      { logger, captureError },
    );
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.error.mock.calls).toEqual([]);
    expect(captureError).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledTimes(1);
    expect(logger.info.mock.calls[0]?.[0]).toEqual({
      checked: [
        { pool: 'app', role: 'app_tenant' },
        { pool: 'cron', role: 'cron_purger' },
      ],
    });
  });
});

describe('runOpsReadonlyCheck (ADR-060 K1.8)', () => {
  const run = async (readFacts: () => Promise<OpsReadonlyFacts>) => {
    const calls: string[] = [];
    const errors: Error[] = [];
    await runOpsReadonlyCheck(FAKE_DB, {
      logger: {
        error: (_o, m) => calls.push(`error ${m}`),
        warn: (_o, m) => calls.push(`warn ${m}`),
        info: (_o, m) => calls.push(`info ${m}`),
      },
      captureError: (e) => errors.push(e),
      readFacts,
    });
    return { calls, errors: errors.length };
  };

  it('a missing role is an alarm; an unreadable catalog is only a warning', async () => {
    const missing = await run(async () => ({ role: null, readable: [], writable: [], functions: [] }));
    expect(missing).toEqual({ calls: [expect.stringContaining('error [api] M6 FAIL: ops_readonly')], errors: 1 });
    const unreadable = await run(() => Promise.reject(new Error('x')));
    expect(unreadable).toEqual({ calls: [expect.stringContaining('warn')], errors: 0 });
  });
});
