import { sql, type QueryExecutorProvider } from 'kysely';
import {
  checkOpsReadonly,
  readOpsReadonlyFacts,
  type OpsReadonlyFacts,
  checkCatalog,
  readCatalogSnapshot,
  type CatalogSnapshot,
  type CatalogViolation,
} from '@restoran-pos/db';

/**
 * ADR-054 K4 — startup check **M6**: alarm only, the process never exits.
 *
 * For every pool the API holds (app pool → `app_tenant`, cron pool →
 * `cron_purger`), the catalog is read THROUGH THAT POOL with its own
 * `current_user` and handed to the same pure `checkCatalog()` the CI guard uses
 * (K2.3 i — no second, hand-written list). The CI guard never sees prod; this
 * is the only continuous signal when a privilege is granted back by hand or a
 * restore loses the ACLs (finding l).
 *
 * Why it never exits (K4.3): an extra privilege only returns the system to the
 * pre-ADR-054 state (the app does not write `tenants`, finding d). Killing the
 * process would stop the reference restaurant's service and make recovery from
 * a restore harder. M4 exits because BYPASSRLS disables ALL tenant isolation.
 *
 * Fail closed on the role: the snapshot is read with the pool's REAL role name.
 * If that role is not in `CATALOG_GUARD_POLICY.restrictedRoles` (e.g. a renamed
 * login role), `checkCatalog()` reports `restricted-role-missing` — an alarm,
 * not a silent pass.
 */

export interface CatalogCheckPool {
  /** Log label of the pool (`app` | `cron`). */
  readonly name: string;
  readonly db: QueryExecutorProvider;
}

/** The subset of the pino logger M6 uses (injectable for unit tests). */
export interface CatalogCheckLogger {
  error(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
  info(obj: object, msg: string): void;
}

export interface CatalogCheckDeps {
  readonly logger: CatalogCheckLogger;
  /** Sentry hand-off (`observability/sentry.ts` `captureError`); logger.error alone does not reach Sentry. */
  readonly captureError: (err: Error) => void;
  /** Overridable for unit tests; defaults read `current_user` and the real catalog. */
  readonly readCurrentRole?: (db: QueryExecutorProvider) => Promise<string>;
  readonly readSnapshot?: (
    db: QueryExecutorProvider,
    roles: readonly string[],
  ) => Promise<CatalogSnapshot>;
}

export interface PoolCatalogViolation extends CatalogViolation {
  readonly pool: string;
}

async function readCurrentRoleFromDb(db: QueryExecutorProvider): Promise<string> {
  const result = await sql<{ role: string }>`select current_user::text as role`.execute(db);
  const role = result.rows[0]?.role;
  if (role === undefined) {
    throw new Error('current_user okunamadı');
  }
  return role;
}

/**
 * Runs M6 for the given pools. Never rejects: a failing read logs a warning
 * for that pool; violations of all pools are reported as ONE error log line
 * (+ one Sentry event) per startup.
 */
export async function runStartupCatalogCheck(
  pools: readonly CatalogCheckPool[],
  deps: CatalogCheckDeps,
): Promise<void> {
  const readRole = deps.readCurrentRole ?? readCurrentRoleFromDb;
  const readSnapshot = deps.readSnapshot ?? readCatalogSnapshot;

  const violations: PoolCatalogViolation[] = [];
  const checked: Array<{ pool: string; role: string }> = [];
  for (const pool of pools) {
    try {
      const role = await readRole(pool.db);
      const snapshot = await readSnapshot(pool.db, [role]);
      for (const violation of checkCatalog(snapshot)) {
        violations.push({ pool: pool.name, ...violation });
      }
      checked.push({ pool: pool.name, role });
    } catch (err) {
      deps.logger.warn(
        { pool: pool.name, err: err instanceof Error ? err.message : String(err) },
        '[api] M6: katalog okunamadı — bu açılışta bu havuzun yetkileri doğrulanamadı',
      );
    }
  }

  if (violations.length > 0) {
    const rules = [...new Set(violations.map((v) => v.rule))].sort();
    const message = `M6 FAIL: katalog bekçisi ihlali (${rules.join(', ')}) — uygulama rolünde beklenmeyen yetki; süreç çalışmaya devam ediyor (ADR-054 K4)`;
    deps.logger.error({ count: violations.length, violations }, `[api] ${message}`);
    deps.captureError(new Error(message));
    return;
  }
  if (checked.length > 0) {
    deps.logger.info({ checked }, '[api] M6 OK: katalog bekçisi temiz (uygulama rollerinin yetkileri beklenen kümede)');
  }
}

/**
 * ADR-060 K1.8 — the diagnosis role `ops_readonly` never connects through the
 * API, so M6 above cannot see it. Read by role NAME through the app pool; any
 * difference from the column list (or a missing role) is an alarm, never an exit.
 */
export async function runOpsReadonlyCheck(
  db: QueryExecutorProvider,
  deps: Pick<CatalogCheckDeps, 'logger' | 'captureError'> & {
    readonly readFacts?: (db: QueryExecutorProvider) => Promise<OpsReadonlyFacts>;
  },
): Promise<void> {
  try {
    const findings = checkOpsReadonly(await (deps.readFacts ?? readOpsReadonlyFacts)(db));
    if (findings.length === 0) {
      deps.logger.info({}, '[api] M6 OK: ops_readonly yalnız izinli kolonları okuyabiliyor');
      return;
    }
    const message = 'M6 FAIL: ops_readonly beklenen yetki kümesinde değil (ADR-060 K1.8)';
    deps.logger.error({ count: findings.length, findings: findings.slice(0, 20) }, `[api] ${message}`);
    deps.captureError(new Error(message));
  } catch (err) {
    deps.logger.warn(
      { err: err instanceof Error ? err.message : String(err) },
      '[api] M6: ops_readonly yetkileri okunamadı',
    );
  }
}
