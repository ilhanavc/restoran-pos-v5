import { sql, type Kysely, type RawBuilder } from 'kysely';
import type { DB } from '@restoran-pos/db';

/**
 * ADR-065 K3.3 — the identity functions of mig 087, called as `app_platform`.
 * Every call is its own statement on the pool, i.e. COMMITTED when it returns.
 * `takeCodeAttempt` depends on that: inside a transaction a rollback would give
 * the attempt back and there would be no limit of five (K1.5).
 */

/** A driver error may quote a row (e-mail, hash) → only the SQLSTATE travels on. */
export class PlatformDbError extends Error {
  constructor(fn: string, err: unknown) {
    const code = typeof err === 'object' && err !== null && 'code' in err ? String(err.code) : 'unknown';
    super(`${fn} failed (SQLSTATE ${code})`);
    this.name = 'PlatformDbError';
  }
}

export interface OperatorCredentials {
  operator_id: string;
  handle: string;
  password_hash: string;
  totp_secret_enc: string;
}
export interface SetupAccount {
  operator_id: string;
  handle: string;
  email: string;
}
export interface FailureCount {
  allowed: boolean;
  attempts_used: number | null;
  failures_this_hour: number;
}
export interface OpenSession {
  operator_id: string;
  handle: string;
  expires_at: Date;
}

export interface PlatformIdentity {
  credentials(email: string): Promise<OperatorCredentials | undefined>;
  /** Is the set-up link valid? Writes nothing. */
  checkSetupLink(tokenHash: string): Promise<SetupAccount | undefined>;
  enroll(tokenHash: string, passwordHash: string, totpSecretEnc: string, step: number): Promise<SetupAccount | undefined>;
  countFailure(kind: 'password'): Promise<FailureCount>;
  /** Before the code is compared; `allowed: false` → do not compare. */
  takeCodeAttempt(operatorId: string): Promise<FailureCount>;
  /** false = the code step was used already, or the account is locked or disabled. */
  openSession(operatorId: string, tokenHash: string, step: number): Promise<boolean>;
  touchSession(tokenHash: string): Promise<OpenSession | undefined>;
  closeSession(tokenHash: string): Promise<void>;
}

export function createPlatformIdentity(db: Kysely<DB>): PlatformIdentity {
  async function first<T>(fn: string, query: RawBuilder<T>): Promise<T | undefined> {
    try {
      return (await query.execute(db)).rows[0];
    } catch (err) {
      throw new PlatformDbError(fn, err);
    }
  }
  async function failure(kind: 'password' | 'code', operatorId: string | null): Promise<FailureCount> {
    const row = await first(
      'platform_sign_in_failed',
      sql<FailureCount>`SELECT * FROM public.platform_sign_in_failed(${kind}, ${operatorId}::uuid)`,
    );
    if (row === undefined) throw new Error('platform_sign_in_failed returned no row');
    return row;
  }
  return {
    credentials: (email) =>
      first(
        'platform_operator_credentials',
        sql<OperatorCredentials>`
          SELECT operator_id, handle, password_hash, totp_secret_enc
            FROM public.platform_operator_credentials(${email})`,
      ),
    checkSetupLink: (tokenHash) =>
      first(
        'platform_operator_enroll',
        sql<SetupAccount>`
          SELECT operator_id, handle, email FROM public.platform_operator_enroll(${tokenHash}, NULL, NULL, NULL)`,
      ),
    enroll: (tokenHash, passwordHash, totpSecretEnc, step) =>
      first(
        'platform_operator_enroll',
        sql<SetupAccount>`
          SELECT operator_id, handle, email
            FROM public.platform_operator_enroll(${tokenHash}, ${passwordHash}, ${totpSecretEnc}, ${step}::bigint)`,
      ),
    countFailure: (kind) => failure(kind, null),
    takeCodeAttempt: (operatorId) => failure('code', operatorId),
    openSession: async (operatorId, tokenHash, step) => {
      const row = await first(
        'platform_session_open',
        sql<{ ok: boolean }>`
          SELECT public.platform_session_open(${operatorId}::uuid, ${tokenHash}, ${step}::bigint) AS ok`,
      );
      return row?.ok === true;
    },
    touchSession: (tokenHash) =>
      first('platform_session_touch', sql<OpenSession>`SELECT * FROM public.platform_session_touch(${tokenHash})`),
    closeSession: async (tokenHash) => {
      await first('platform_session_close', sql`SELECT public.platform_session_close(${tokenHash})`);
    },
  };
}
