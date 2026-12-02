import { sql, type Kysely } from 'kysely';
import type { DB } from '@restoran-pos/db';
import {
  EmailDeliveryStatusSchema,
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
  /** Rows counted toward the global daily cap (K6.5) since `since`. */
  countAllSince(since: Date): Promise<number>;
  /** Rows to this recipient since `since`, `owner.newSignup` excluded (K6.5). */
  countRecipientSince(recipientHmac: string, since: Date): Promise<number>;
  /**
   * `INSERT … ON CONFLICT DO UPDATE … WHERE status <> 'sent'` (K4.3): a new key is
   * inserted, an unsent one (queued/failed/dropped) is reset to `queued`.
   * @returns `false` when the key is already `sent` (→ `duplicate`).
   */
  claim(row: LedgerClaim): Promise<boolean>;
  markSent(idempotencyKey: string, providerMessageId: string | null): Promise<void>;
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

/**
 * Rows dropped because the in-memory queue was full never reached the provider,
 * so they do not count toward the limits.
 */
const NOT_COUNTED_ERROR_CODE: EmailErrorCode = 'queue_full';
/** K6.5: the owner notification is exempt from the per-recipient limit. */
const RECIPIENT_LIMIT_EXEMPT: EmailTemplate = 'owner.newSignup';

export function createKyselyEmailLedger(db: Kysely<DB>): EmailLedger {
  return {
    async findStatus(idempotencyKey) {
      const row = await db
        .selectFrom('email_deliveries')
        .select('status')
        .where('idempotency_key', '=', idempotencyKey)
        .executeTakeFirst();
      return row === undefined ? null : EmailDeliveryStatusSchema.parse(row.status);
    },

    async countAllSince(since) {
      const row = await db
        .selectFrom('email_deliveries')
        .select(sql<string>`count(*)`.as('n'))
        .where('created_at', '>=', since)
        .where((eb) =>
          eb.or([eb('error_code', 'is', null), eb('error_code', '<>', NOT_COUNTED_ERROR_CODE)]),
        )
        .executeTakeFirstOrThrow();
      return Number(row.n);
    },

    async countRecipientSince(recipientHmac, since) {
      const row = await db
        .selectFrom('email_deliveries')
        .select(sql<string>`count(*)`.as('n'))
        .where('recipient_hmac', '=', recipientHmac)
        .where('created_at', '>=', since)
        .where('template', '<>', RECIPIENT_LIMIT_EXEMPT)
        .where((eb) =>
          eb.or([eb('error_code', 'is', null), eb('error_code', '<>', NOT_COUNTED_ERROR_CODE)]),
        )
        .executeTakeFirstOrThrow();
      return Number(row.n);
    },

    async claim(row) {
      const inserted = await db
        .insertInto('email_deliveries')
        .values({
          idempotency_key: row.idempotencyKey,
          template: row.template,
          recipient_hmac: row.recipientHmac,
          tenant_id: row.tenantId,
          status: 'queued',
        })
        .onConflict((oc) =>
          oc
            .column('idempotency_key')
            .doUpdateSet({ status: 'queued', error_code: null })
            .where('email_deliveries.status', '<>', 'sent'),
        )
        .returning('id')
        .execute();
      return inserted.length > 0;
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
