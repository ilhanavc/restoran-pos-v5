import { Pool } from 'pg';

/**
 * ADR-065 K3 test-harness — a pg Pool that runs as `app_platform`, the role that
 * may call ten `platform_*` functions (mig 087) and holds NO table privilege.
 * Same technique as `createAppSignupPool`; the role stays NOLOGIN in tests.
 *
 * Production opens at most 2 connections. Here 5, so that tests of concurrent
 * attempts really overlap. Fixtures use the plain superuser `createPool`.
 */
export function createAppPlatformPool(connectionString: string): Pool {
  return new Pool({
    connectionString,
    options: '-c role=app_platform',
    max: 5,
    idleTimeoutMillis: 10_000,
  });
}
