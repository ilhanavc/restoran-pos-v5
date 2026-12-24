import { sql } from 'kysely';
import type { DbExecutor } from './users.js';

/** ADR-061 K4 — what an emailed account link may do (mig 083 CHECK). */
export type AccountLinkPurpose = 'password_reset' | 'email_change';

export interface ReplaceAccountLinkParams {
  tenantId: string;
  userId: string;
  purpose: AccountLinkPurpose;
  /** SHA-256 hex of the whole token; the plain token never reaches the DB. */
  tokenHash: string;
  /** Required for `email_change`, forbidden for `password_reset` (DB CHECK). */
  newEmail: string | null;
  ttlMinutes: number;
}

export interface AccountLinkRow {
  userId: string;
  newEmail: string | null;
}

export interface AccountLinkTokensRepository {
  /** One live link per user and purpose: a new one overwrites the previous one. */
  replace(params: ReplaceAccountLinkParams): Promise<void>;
  /** Read-only look at an unexpired link (cheap check before bcrypt). */
  findLive(tenantId: string, purpose: AccountLinkPurpose, tokenHash: string): Promise<AccountLinkRow | null>;
  /** Atomic single use: of two concurrent calls only one gets the row. */
  consume(tenantId: string, purpose: AccountLinkPurpose, tokenHash: string): Promise<AccountLinkRow | null>;
  /** K3.5: any password or email change voids every pending link of the user. */
  deleteAllForUser(tenantId: string, userId: string): Promise<void>;
}

/** Tenant-scoped (force-RLS): call it inside `withTenant`. Expiry uses the DB clock. */
export function createAccountLinkTokensRepository(db: DbExecutor): AccountLinkTokensRepository {
  return {
    async replace(params) {
      const expiresAt = sql<Date>`now() + make_interval(mins => ${params.ttlMinutes}::int)`;
      await db
        .insertInto('account_link_tokens')
        .values({
          tenant_id: params.tenantId,
          user_id: params.userId,
          purpose: params.purpose,
          token_hash: params.tokenHash,
          new_email: params.newEmail,
          expires_at: expiresAt,
        })
        .onConflict((oc) =>
          oc.columns(['tenant_id', 'user_id', 'purpose']).doUpdateSet({
            token_hash: params.tokenHash,
            new_email: params.newEmail,
            expires_at: expiresAt,
            created_at: sql<Date>`now()`,
          }),
        )
        .execute();
    },

    async findLive(tenantId, purpose, tokenHash) {
      const row = await db
        .selectFrom('account_link_tokens')
        .select(['user_id', 'new_email'])
        .where('tenant_id', '=', tenantId)
        .where('purpose', '=', purpose)
        .where('token_hash', '=', tokenHash)
        .where('expires_at', '>', sql<Date>`now()`)
        .executeTakeFirst();
      return row === undefined ? null : { userId: row.user_id, newEmail: row.new_email };
    },

    async consume(tenantId, purpose, tokenHash) {
      const row = await db
        .deleteFrom('account_link_tokens')
        .where('tenant_id', '=', tenantId)
        .where('purpose', '=', purpose)
        .where('token_hash', '=', tokenHash)
        .where('expires_at', '>', sql<Date>`now()`)
        .returning(['user_id', 'new_email'])
        .executeTakeFirst();
      return row === undefined ? null : { userId: row.user_id, newEmail: row.new_email };
    },

    async deleteAllForUser(tenantId, userId) {
      await db
        .deleteFrom('account_link_tokens')
        .where('tenant_id', '=', tenantId)
        .where('user_id', '=', userId)
        .execute();
    },
  };
}
