/**
 * ADR-065 K3, K6 — subscription access of the platform screen. The connection is
 * `app_platform`, which can read and write no table: everything goes through two
 * SECURITY DEFINER functions (mig 087). `apply` repeats the limits of the rules in
 * `service.ts` roughly and writes the audit row itself, `via` and `operator`
 * included, so neither is passed from here.
 */
import { sql, type Transaction } from 'kysely';
import type { DB } from '@restoran-pos/db';
import { SubscriptionStatusSchema } from '@restoran-pos/shared-types';
import {
  referenceUsedError,
  SubscriptionRefusedError,
  type SubscriptionRefusalCode,
  type SubscriptionStore,
} from './service.js';

export interface PlatformRequest {
  /** SHA-256 of the session cookie; the database derives the operator from it. */
  sessionHash: string;
  /** Made when the dialog opens and sent again with every retry (K6.2). */
  requestId: string;
  /** `version` of the row the operator saw (K6.3). */
  expectedVersion: string;
}

interface PlatformLockRow {
  status: string;
  trial_ends_at: Date | null;
  paid_until: Date | null;
  locked_at: Date | null;
  lock_reason: string | null;
  version: string;
  time_zone: string;
}

interface PlatformApplyRow {
  outcome: string;
  status_before: string | null;
  ends_before: Date | null;
  ends_after: Date | null;
  conflict_tenant_id: string | null;
  conflict_recorded_at: Date | null;
}

/** Outcomes of `platform_subscription_apply` that wrote nothing (`reference_used` is separate). */
const REFUSALS: ReadonlyMap<string, readonly [SubscriptionRefusalCode, string]> = new Map([
  ['session_invalid', ['SESSION_INVALID', 'Yönetim oturumu geçersiz ya da süresi dolmuş.']],
  ['request_mismatch', ['REQUEST_MISMATCH', 'Aynı istek kimliği farklı bir içerikle geldi.']],
  ['tenant_not_found', ['TENANT_NOT_FOUND', 'Bu kimlikle (silinmemiş) bir işletme yok.']],
  ['complimentary', ['COMPLIMENTARY', 'İç hesap (complimentary) ekrandan değiştirilemez.']],
  ['state_changed', ['STATE_CHANGED', 'İşletmenin abonelik durumu bu arada değişmiş.']],
  ['action_not_allowed', ['ACTION_NOT_ALLOWED', 'Bu işlem işletmenin şu anki durumunda yapılamaz.']],
]);

export function platformStore(trx: Transaction<DB>, request: PlatformRequest): SubscriptionStore {
  return {
    via: 'platform',

    async load(tenantId) {
      const { rows } = await sql<PlatformLockRow>`
        SELECT * FROM public.platform_subscription_lock(${tenantId}::uuid)`.execute(trx);
      const raw = rows[0];
      // No such business, or closed. `apply` still decides: the request may be the
      // retry of one that succeeded before the closure.
      if (raw === undefined) return { row: null, timeZone: 'Europe/Istanbul', stale: true };
      return {
        row: {
          status: SubscriptionStatusSchema.parse(raw.status),
          trialEndsAt: raw.trial_ends_at,
          paidUntil: raw.paid_until,
          lockedAt: raw.locked_at,
          lockReason: raw.lock_reason,
        },
        timeZone: raw.time_zone,
        stale: raw.version !== request.expectedVersion,
      };
    },

    async write(tenantId, _before, change) {
      const days = 'days' in change ? change.days : null;
      const payment = change.action === 'record_payment' ? change : null;
      const { rows } = await sql<PlatformApplyRow>`
        SELECT * FROM public.platform_subscription_apply(
          ${request.sessionHash}, ${request.requestId}::uuid, ${tenantId}::uuid, ${request.expectedVersion},
          ${change.action}, ${change.endsAt}::timestamptz, ${days}::integer,
          ${payment?.amountCents ?? null}::integer, ${payment?.reference ?? null}
        )`.execute(trx);
      const result = rows[0];
      if (result?.outcome === 'ok' && result.ends_after !== null) {
        return {
          statusBefore: SubscriptionStatusSchema.parse(result.status_before),
          endsBefore: result.ends_before,
          endsAfter: result.ends_after,
        };
      }
      if (result?.outcome === 'reference_used' && result.conflict_recorded_at !== null) {
        throw referenceUsedError({ tenantId: result.conflict_tenant_id, recordedAt: result.conflict_recorded_at });
      }
      const refusal = REFUSALS.get(result?.outcome ?? '');
      if (refusal !== undefined) throw new SubscriptionRefusedError(...refusal);
      throw new Error(`platform_subscription_apply: unknown outcome "${String(result?.outcome)}"`);
    },
  };
}
