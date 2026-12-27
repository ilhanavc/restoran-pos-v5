import { sql, type Kysely } from 'kysely';
import type { DB } from '@restoran-pos/db';
import { CRON_LOCK_IDS } from '@restoran-pos/shared-domain';
import {
  EmailDeliveryStatusSchema,
  EmailErrorCodeSchema,
  EmailTemplateSchema,
  type EmailDeliveryStatus,
  type EmailErrorCode,
  type EmailTemplate,
} from '@restoran-pos/shared-types';

/**
 * ADR-056 K3.2 — the PII-free delivery ledger (`email_deliveries`, mig 077).
 * Only HMAC'd recipients, the template id, the idempotency key and the outcome.
 * Written with the APP pool (`app_tenant`: SELECT/INSERT/UPDATE, no DELETE).
 */
export interface EmailLedger {
  findStatus(idempotencyKey: string): Promise<EmailDeliveryStatus | null>;
  /**
   * Status + why + when last queued — for producers that re-queue system mails
   * (K3.4) and must tell a transient `dropped` (`queue_full`) from a permanent
   * one, and back off after `failed`. PII-free like the whole ledger.
   */
  findDelivery(idempotencyKey: string): Promise<LedgerDelivery | null>;
  /**
   * K4.3 + K6.5 in ONE serialised step: duplicate check → global cap → per-recipient
   * cap → claim. Serialised by a transaction-scoped advisory lock, so concurrent
   * sends (also from another process) can never overshoot a cap (security review
   * HIGH-1: count-then-insert without a lock let 20 parallel sends through).
   */
  reserve(claim: LedgerClaim, caps: ReserveCaps): Promise<ReserveOutcome>;
  markSent(idempotencyKey: string, providerMessageId: string | null): Promise<void>;
  /**
   * K4.4: a provider call failed and will be retried — attempts + 1 and the last
   * `error_code` are recorded, the row stays `queued` (it is not finished yet).
   */
  recordRetry(idempotencyKey: string, errorCode: EmailErrorCode): Promise<void>;
  /** K8.3 daily summary: row counts per template and status since `since` (no PII). */
  summarizeSince(since: Date): Promise<readonly LedgerSummaryRow[]>;
  /** `attempted`: a provider call happened (attempts + 1); false for `queue_full`. */
  markUnsent(
    idempotencyKey: string,
    status: 'failed' | 'dropped',
    errorCode: EmailErrorCode,
    attempted: boolean,
  ): Promise<void>;
}

export interface LedgerClaim {
  readonly idempotencyKey: string;
  readonly template: EmailTemplate;
  readonly recipientHmac: string;
  readonly tenantId: string | null;
}

export interface LedgerDelivery {
  readonly status: EmailDeliveryStatus;
  readonly errorCode: EmailErrorCode | null;
  readonly lastQueuedAt: Date;
}

export interface ReserveCaps {
  /** Rows counted from this instant on (`last_queued_at`), i.e. now − 24 h. */
  readonly since: Date;
  readonly global: number;
  /** `null` = exempt (K6.5: `RECIPIENT_LIMIT_EXEMPT`). */
  readonly perRecipient: number | null;
  /**
   * ADR-062 K6 — caps that count THIS template only. Counted here, not on the user:
   * a user row can be deleted and created again, the ledger outlives it.
   */
  readonly ownTemplate?: { readonly perRecipient: number; readonly perTenant: number };
}

export interface LedgerSummaryRow {
  readonly template: EmailTemplate;
  readonly status: EmailDeliveryStatus;
  readonly count: number;
}

export type ReserveOutcome =
  | { readonly kind: 'claimed'; readonly globalCountBefore: number }
  | { readonly kind: 'duplicate' }
  | { readonly kind: 'rate_limited'; readonly scope: 'global' | 'recipient' | 'tenant' };

/**
 * Rows dropped because the in-memory queue was full never reached the provider,
 * so they do not count toward the limits.
 */
export const NOT_COUNTED_ERROR_CODE: EmailErrorCode = 'queue_full';
/**
 * K6.5: exempt from the per-recipient limit. The owner notification (many a day to
 * one inbox) and ADR-061's "your address was changed" warning: a thief must not be
 * able to silence it by using up the victim's daily quota first. ADR-062 K6: sign-in
 * codes have their own limits (`LOGIN_CODE_CAPS`, `auth/two-step.ts`) — whoever knows the password
 * must not block the owner's password-reset mail — and the "switched off" warning
 * follows the same reasoning as the address one. ADR-065 K1.3: the operator's inbox
 * may be the one that receives `owner.newSignup`; so may the one of `owner.closurePending`.
 */
export const RECIPIENT_LIMIT_EXEMPT: readonly EmailTemplate[] = [
  'owner.newSignup',
  'email.changedNotice',
  'login.code',
  'account.twoStepOff',
  'platform.operatorEnrolled',
  'owner.closurePending',
];

export function createKyselyEmailLedger(db: Kysely<DB>): EmailLedger {
  return {
    async findStatus(idempotencyKey) {
      return readStatus(db, idempotencyKey);
    },

    async findDelivery(idempotencyKey) {
      const row = await db
        .selectFrom('email_deliveries')
        .select(['status', 'error_code', 'last_queued_at'])
        .where('idempotency_key', '=', idempotencyKey)
        .executeTakeFirst();
      if (row === undefined) return null;
      const code = EmailErrorCodeSchema.safeParse(row.error_code);
      return {
        status: EmailDeliveryStatusSchema.parse(row.status),
        // An unknown code (written by a newer release) reads as "unknown", not transient.
        errorCode: row.error_code === null ? null : code.success ? code.data : 'internal',
        lastQueuedAt: new Date(row.last_queued_at),
      };
    },

    async reserve(claim, caps) {
      return db.transaction().execute(async (trx) => {
        await sql`SELECT pg_advisory_xact_lock(${CRON_LOCK_IDS.EMAIL_LEDGER_RESERVE.toString()}::bigint)`.execute(trx);
        if ((await readStatus(trx, claim.idempotencyKey)) === 'sent') return { kind: 'duplicate' };

        const globalCount = await countSince(trx, caps.since, null);
        if (globalCount >= caps.global) return { kind: 'rate_limited', scope: 'global' };
        if (caps.perRecipient !== null) {
          const recipientCount = await countSince(trx, caps.since, claim.recipientHmac);
          if (recipientCount >= caps.perRecipient) return { kind: 'rate_limited', scope: 'recipient' };
        }
        if (caps.ownTemplate !== undefined) {
          const own = await countOwnTemplate(trx, caps.since, claim);
          if (own.recipient >= caps.ownTemplate.perRecipient) return { kind: 'rate_limited', scope: 'recipient' };
          if (own.tenant >= caps.ownTemplate.perTenant) return { kind: 'rate_limited', scope: 'tenant' };
        }

        // ON CONFLICT DO UPDATE (not DO NOTHING): an unsent key (queued after a
        // restart, failed, dropped) must be re-queueable (K3.4); `last_queued_at`
        // moves to now() so the resend counts toward the caps (review MEDIUM-2).
        // A `sent` row is never touched → no returned row → duplicate.
        const inserted = await trx
          .insertInto('email_deliveries')
          .values({
            idempotency_key: claim.idempotencyKey,
            template: claim.template,
            recipient_hmac: claim.recipientHmac,
            tenant_id: claim.tenantId,
            status: 'queued',
          })
          .onConflict((oc) =>
            oc
              .column('idempotency_key')
              .doUpdateSet({ status: 'queued', error_code: null, last_queued_at: sql<Date>`now()` })
              .where('email_deliveries.status', '<>', 'sent'),
          )
          .returning('id')
          .execute();
        return inserted.length > 0
          ? { kind: 'claimed', globalCountBefore: globalCount }
          : { kind: 'duplicate' };
      });
    },

    async markSent(idempotencyKey, providerMessageId) {
      await db
        .updateTable('email_deliveries')
        .set((eb) => ({
          status: 'sent',
          sent_at: sql<Date>`now()`,
          attempts: eb('attempts', '+', 1),
          provider_message_id: providerMessageId,
          error_code: null,
        }))
        .where('idempotency_key', '=', idempotencyKey)
        .execute();
    },

    async recordRetry(idempotencyKey, errorCode) {
      await db
        .updateTable('email_deliveries')
        .set((eb) => ({ error_code: errorCode, attempts: eb('attempts', '+', 1) }))
        .where('idempotency_key', '=', idempotencyKey)
        .where('status', '=', 'queued')
        .execute();
    },

    async summarizeSince(since) {
      const rows = await db
        .selectFrom('email_deliveries')
        .select(['template', 'status', sql<string>`count(*)`.as('n')])
        .where('last_queued_at', '>=', since)
        .groupBy(['template', 'status'])
        .orderBy('template')
        .orderBy('status')
        .execute();
      return rows.map((row) => ({
        template: EmailTemplateSchema.parse(row.template),
        status: EmailDeliveryStatusSchema.parse(row.status),
        count: Number(row.n),
      }));
    },

    async markUnsent(idempotencyKey, status, errorCode, attempted) {
      await db
        .updateTable('email_deliveries')
        .set((eb) => ({
          status,
          error_code: errorCode,
          attempts: attempted ? eb('attempts', '+', 1) : eb.ref('attempts'),
        }))
        .where('idempotency_key', '=', idempotencyKey)
        .execute();
    },
  };
}

async function readStatus(db: Kysely<DB>, idempotencyKey: string): Promise<EmailDeliveryStatus | null> {
  const row = await db
    .selectFrom('email_deliveries')
    .select('status')
    .where('idempotency_key', '=', idempotencyKey)
    .executeTakeFirst();
  return row === undefined ? null : EmailDeliveryStatusSchema.parse(row.status);
}

async function countOwnTemplate(
  db: Kysely<DB>,
  since: Date,
  claim: LedgerClaim,
): Promise<{ recipient: number; tenant: number }> {
  const row = await db
    .selectFrom('email_deliveries')
    .select([
      sql<string>`count(*) FILTER (WHERE recipient_hmac = ${claim.recipientHmac})`.as('recipient'),
      sql<string>`count(*) FILTER (WHERE tenant_id = ${claim.tenantId}::uuid)`.as('tenant'),
    ])
    .where('last_queued_at', '>=', since)
    .where('template', '=', claim.template)
    .where((eb) =>
      eb.or([eb('error_code', 'is', null), eb('error_code', '<>', NOT_COUNTED_ERROR_CODE)]),
    )
    .executeTakeFirstOrThrow();
  return { recipient: Number(row.recipient), tenant: Number(row.tenant) };
}

/** Global count when `recipientHmac` is null; otherwise per recipient (exempt templates excluded). */
async function countSince(db: Kysely<DB>, since: Date, recipientHmac: string | null): Promise<number> {
  let query = db
    .selectFrom('email_deliveries')
    .select(sql<string>`count(*)`.as('n'))
    .where('last_queued_at', '>=', since)
    .where((eb) =>
      eb.or([eb('error_code', 'is', null), eb('error_code', '<>', NOT_COUNTED_ERROR_CODE)]),
    );
  if (recipientHmac !== null) {
    query = query
      .where('recipient_hmac', '=', recipientHmac)
      .where('template', 'not in', RECIPIENT_LIMIT_EXEMPT);
  }
  const row = await query.executeTakeFirstOrThrow();
  return Number(row.n);
}
