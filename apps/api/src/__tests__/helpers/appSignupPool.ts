import { Pool } from 'pg';

/**
 * ADR-055 K3.1 test-harness — a pg Pool that runs as `app_signup`, the role that
 * holds EXECUTE on `signup_request_create()` / `signup_complete()` (mig 079) and
 * NO table privilege at all.
 *
 * Same technique as `createCronPurgerPool`: the role is set with the
 * connect-time option `-c role=app_signup` (applied before the first query). The
 * connecting test/dev user (`postgres`, superuser) may assume every role, so the
 * role needs no LOGIN/password in tests — `app_signup LOGIN PASSWORD …` is a prod
 * ops step (ADR-055 PR-6).
 *
 * Fixtures are NOT written with this pool (it cannot write any table); they use
 * the plain superuser `createPool`.
 */
export function createAppSignupPool(connectionString: string): Pool {
  return new Pool({
    connectionString,
    options: '-c role=app_signup',
    // ADR-055 K3 option B: the prod pool is small (max 2) and only serves the
    // signup routes.
    max: 2,
    idleTimeoutMillis: 10_000,
  });
}
