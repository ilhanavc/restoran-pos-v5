import { sql, type Kysely } from 'kysely';
import type { Pool } from 'pg';
import { createKysely, createPool, type DB } from '@restoran-pos/db';
import { resolvePlatformConfig } from './config.js';

/**
 * ADR-065 K3.1, K3.7 — opens the platform screen, or leaves it closed.
 *
 * M8: the pool must run as `app_platform` and must not bypass RLS. Unlike M4/M5/M7
 * a failure does NOT end the process: a setting of the admin screen must never
 * stop the restaurants. The screen stays closed (404) until the check has passed,
 * and nothing here throws or is awaited by the caller. The check runs once: after a
 * fix the API must be restarted, and the alarm says so.
 */
export interface PlatformRuntime {
  readonly origin: string;
  readonly host: string;
  readonly totpKey: Buffer;
  /** `app_platform`: may call ten functions, holds no table privilege. */
  readonly db: Kysely<DB>;
  /** Read per request; false until M8 has passed. */
  readonly isOpen: () => boolean;
}

export interface PlatformStartup {
  readonly runtime: PlatformRuntime | null;
  readonly pool: Pool | null;
  /** Settles when M8 has decided; never rejects. */
  readonly ready: Promise<void>;
}

export interface PlatformStartupDeps {
  readonly env: Record<string, string | undefined>;
  readonly logger: { info(msg: string): void; error(msg: string): void };
  readonly captureError: (err: Error) => unknown;
}

const CLOSED: PlatformStartup = { runtime: null, pool: null, ready: Promise.resolve() };

export function startPlatform(deps: PlatformStartupDeps): PlatformStartup {
  const alarm = (problem: string): void => {
    const message = `[platform] ${problem} — yönetim ekranı kapalı, restoranlar etkilenmez; düzeltince API yeniden başlatılmalı (ADR-065 K3.7)`;
    deps.logger.error(message);
    deps.captureError(new Error(message));
  };
  const resolved = resolvePlatformConfig(deps.env);
  // As CRON_DATABASE_URL (S134): no dependency may read a secret and use it itself.
  delete deps.env['PLATFORM_DATABASE_URL'];
  delete deps.env['PLATFORM_TOTP_KEY'];
  if (resolved.state === 'off') return CLOSED;
  if (resolved.state === 'invalid') {
    for (const problem of resolved.problems) alarm(problem);
    return CLOSED;
  }

  const { origin, host, totpKey, databaseUrl } = resolved.config;
  const pool = createPool({
    connectionString: databaseUrl,
    max: 2,
    connectionTimeoutMillis: 10_000,
    statementTimeoutMillis: 30_000,
  });
  // Without a listener a lost idle connection would be an uncaught error and exit.
  pool.on('error', () => deps.logger.error('[platform] boştaki veritabanı bağlantısı koptu'));
  const db = createKysely(pool);
  let open = false;

  const check = async (): Promise<void> => {
    try {
      const result = await sql<{ rolname: string; rolbypassrls: boolean; rolsuper: boolean }>`
        SELECT rolname, rolbypassrls, rolsuper FROM pg_roles WHERE rolname = current_user`.execute(db);
      const role = result.rows[0];
      if (role?.rolname !== 'app_platform' || role.rolbypassrls || role.rolsuper) {
        alarm('M8 FAIL: bağlantı app_platform rolüyle değil ya da RLS\'i aşabiliyor');
        return;
      }
      open = true;
      deps.logger.info('[platform] M8 OK: app_platform + NOBYPASSRLS + non-superuser');
    } catch {
      // The driver's message may quote the connection string.
      alarm('M8: veritabanı rolü doğrulanamadı');
    }
  };
  return { runtime: { origin, host, totpKey, db, isOpen: () => open }, pool, ready: check() };
}
