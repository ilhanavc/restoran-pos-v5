import { sql } from 'kysely';
import type { DbExecutor } from './users.js';

/** ADR-062 — `login`: second step of a sign-in; `enable`: proves the mailbox works. */
export type LoginChallengePurpose = 'login' | 'enable';

/** K2.4: a code dies after this many wrong tries. */
export const LOGIN_CODE_MAX_ATTEMPTS = 5;
/** K2.3 (mig 084 CHECK). */
export const LOGIN_CODE_MAX_RESENDS = 2;
const CODE_TTL_MINUTES = 10;
const TRUSTED_DEVICE_DAYS = 30;

export interface ChallengeKey {
  tenantId: string;
  purpose: LoginChallengePurpose;
  challengeHash: string;
}

export interface TwoStepRepository {
  /**
   * Codes mailed to the user in the last hour / day (first send + resends, K6). A
   * resend counts at its challenge's creation, i.e. up to ~20 minutes early: accepted.
   */
  countSent(tenantId: string, userId: string): Promise<{ lastHour: number; lastDay: number }>;
  createChallenge(params: ChallengeKey & { userId: string; codeHash: string }): Promise<void>;
  deleteChallenge(key: ChallengeKey): Promise<void>;
  /** The user of a live challenge that may still get another code (never after five wrong tries, K2.4). */
  findResendable(key: ChallengeKey): Promise<{ userId: string } | null>;
  /** New code, fresh 10 minutes and tries; `false` = no longer resendable. */
  replaceCode(key: ChallengeKey, codeHash: string): Promise<boolean>;
  /**
   * Books one try and returns the digest to compare. Atomic: parallel guesses each
   * use up a try, so five is the real limit. Must COMMIT even for a wrong code.
   */
  takeAttempt(key: ChallengeKey): Promise<{ id: string; userId: string; codeHash: string } | null>;
  /** `false` = another request used the challenge first. */
  consume(tenantId: string, id: string): Promise<boolean>;
  /** Codes on their way stop working and the user's own send count starts afresh. */
  deleteChallenges(tenantId: string, userId: string): Promise<void>;

  trustDevice(params: { tenantId: string; userId: string; tokenHash: string }): Promise<void>;
  isTrustedDevice(params: { tenantId: string; userId: string; tokenHash: string }): Promise<boolean>;
  forgetDevices(tenantId: string, userId: string): Promise<void>;

  setEnabled(tenantId: string, userId: string, enabled: boolean): Promise<void>;
}

/** Tenant-scoped (force-RLS): call it inside `withTenant`. Expiry uses the DB clock. */
export function createTwoStepRepository(db: DbExecutor): TwoStepRepository {
  const codeExpiry = sql<Date>`now() + make_interval(mins => ${CODE_TTL_MINUTES}::int)`;
  const now = sql<Date>`now()`;

  return {
    async countSent(tenantId, userId) {
      const row = await db
        .selectFrom('login_challenges')
        .select([
          sql<string>`coalesce(sum(1 + resends) FILTER (WHERE created_at > now() - interval '1 hour'), 0)`.as('hour'),
          sql<string>`coalesce(sum(1 + resends), 0)`.as('day'),
        ])
        .where('tenant_id', '=', tenantId)
        .where('user_id', '=', userId)
        .where('created_at', '>', sql<Date>`now() - interval '24 hours'`)
        .executeTakeFirstOrThrow();
      return { lastHour: Number(row.hour), lastDay: Number(row.day) };
    },

    async createChallenge(params) {
      await db
        .insertInto('login_challenges')
        .values({
          tenant_id: params.tenantId,
          user_id: params.userId,
          purpose: params.purpose,
          challenge_hash: params.challengeHash,
          code_hash: params.codeHash,
          expires_at: codeExpiry,
        })
        .execute();
    },

    async deleteChallenge(key) {
      await db
        .deleteFrom('login_challenges')
        .where('tenant_id', '=', key.tenantId)
        .where('purpose', '=', key.purpose)
        .where('challenge_hash', '=', key.challengeHash)
        .execute();
    },

    async findResendable(key) {
      const row = await db
        .selectFrom('login_challenges')
        .select('user_id')
        .where('tenant_id', '=', key.tenantId)
        .where('purpose', '=', key.purpose)
        .where('challenge_hash', '=', key.challengeHash)
        .where('consumed_at', 'is', null)
        .where('expires_at', '>', now)
        .where('resends', '<', LOGIN_CODE_MAX_RESENDS)
        .where('attempts', '<', LOGIN_CODE_MAX_ATTEMPTS)
        .executeTakeFirst();
      return row === undefined ? null : { userId: row.user_id };
    },

    async replaceCode(key, codeHash) {
      const row = await db
        .updateTable('login_challenges')
        .set({
          code_hash: codeHash,
          attempts: 0,
          resends: sql<number>`resends + 1`,
          expires_at: codeExpiry,
        })
        .where('tenant_id', '=', key.tenantId)
        .where('purpose', '=', key.purpose)
        .where('challenge_hash', '=', key.challengeHash)
        .where('consumed_at', 'is', null)
        .where('expires_at', '>', now)
        .where('resends', '<', LOGIN_CODE_MAX_RESENDS)
        .where('attempts', '<', LOGIN_CODE_MAX_ATTEMPTS)
        .returning('id')
        .executeTakeFirst();
      return row !== undefined;
    },

    async takeAttempt(key) {
      const row = await db
        .updateTable('login_challenges')
        .set({ attempts: sql<number>`attempts + 1` })
        .where('tenant_id', '=', key.tenantId)
        .where('purpose', '=', key.purpose)
        .where('challenge_hash', '=', key.challengeHash)
        .where('consumed_at', 'is', null)
        .where('expires_at', '>', now)
        .where('attempts', '<', LOGIN_CODE_MAX_ATTEMPTS)
        .returning(['id', 'user_id', 'code_hash'])
        .executeTakeFirst();
      return row === undefined ? null : { id: row.id, userId: row.user_id, codeHash: row.code_hash };
    },

    async consume(tenantId, id) {
      const row = await db
        .updateTable('login_challenges')
        .set({ consumed_at: now })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', id)
        .where('consumed_at', 'is', null)
        .returning('id')
        .executeTakeFirst();
      return row !== undefined;
    },

    async deleteChallenges(tenantId, userId) {
      await db
        .deleteFrom('login_challenges')
        .where('tenant_id', '=', tenantId)
        .where('user_id', '=', userId)
        .execute();
    },

    async trustDevice(params) {
      await db
        .insertInto('trusted_devices')
        .values({
          tenant_id: params.tenantId,
          user_id: params.userId,
          token_hash: params.tokenHash,
          expires_at: sql<Date>`now() + make_interval(days => ${TRUSTED_DEVICE_DAYS}::int)`,
        })
        .execute();
    },

    async isTrustedDevice(params) {
      const row = await db
        .selectFrom('trusted_devices')
        .select('id')
        .where('tenant_id', '=', params.tenantId)
        .where('user_id', '=', params.userId)
        .where('token_hash', '=', params.tokenHash)
        .where('expires_at', '>', now)
        .executeTakeFirst();
      return row !== undefined;
    },

    async forgetDevices(tenantId, userId) {
      await db
        .deleteFrom('trusted_devices')
        .where('tenant_id', '=', tenantId)
        .where('user_id', '=', userId)
        .execute();
    },

    async setEnabled(tenantId, userId, enabled) {
      await db
        .updateTable('users')
        .set({ two_step_enabled_at: enabled ? now : null })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', userId)
        .execute();
    },
  };
}
