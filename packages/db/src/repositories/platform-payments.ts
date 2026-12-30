import { createHash } from 'node:crypto';
import type { Transaction } from 'kysely';
import { deliveryPayments, doorShortCents } from '@restoran-pos/shared-domain';
import { RepositoryError } from '../errors.js';
import type { DB } from '../generated.js';
import { refundPaymentTx, type RefundPaymentTxResult, type RefundReasonCode } from './refunds.js';

/**
 * ADR-067 K2 — an order that came from a delivery platform is not changed here. Not a
 * `RepositoryError` on purpose: the routes translate those one by one, and this one has to
 * reach the client under its own name from every one of them.
 */
export class PlatformOrderLockedError extends Error {
  readonly code = 'PLATFORM_ORDER_LOCKED';
  constructor() {
    super('PLATFORM_ORDER_LOCKED');
    this.name = 'PlatformOrderLockedError';
  }
}

export type DeliveryPayment = ReturnType<typeof deliveryPayments>[number];

/** Amd9 — what the courier really brought back; absent = what the platform said. */
export interface DoorCollection {
  amountCents: number;
  type: 'cash' | 'card';
  shortReason?: RefundReasonCode | undefined;
}

export interface PlatformPaymentsResult {
  payments: DeliveryPayment[];
  /** Amd9 — the part that did not come back, already written as a refund. */
  short: RefundPaymentTxResult | null;
  /** Amd9 — what the platform had asked for, tip included; only next to a `collected`. */
  asked: { amountCents: number; type: string | null } | null;
}

/** One key per order and type: the drawer part and the platform part are two rows (K3). */
export function platformPaymentKey(orderId: string, type: string): string {
  const hex = createHash('sha256').update(`platform-payment|${orderId}|${type}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * K3 — what a delivered platform order was paid with: money at the door, money the
 * platform owes, or both. The caller has just set the order to `paid` in this transaction;
 * anything that does not add up takes that back.
 */
export async function writePlatformPayments(
  trx: Transaction<DB>,
  o: {
    tenantId: string; orderId: string; platformOrderId: string; totalCents: number; actorUserId: string | null;
    collected?: DoorCollection | undefined;
  },
): Promise<PlatformPaymentsResult> {
  const source = await trx
    .selectFrom('platform_orders')
    .select(['collect_cents', 'collect_extra_cents', 'collect_type', 'platform_due_cents', 'cancel_requested_at'])
    .where('tenant_id', '=', o.tenantId)
    .where('id', '=', o.platformOrderId)
    .executeTakeFirstOrThrow();
  // K5 — nobody will pay for it: neither the guest at the door nor the platform. A plain read;
  // a lock here would be taken after `orders` and could deadlock with the cancellation.
  if (source.cancel_requested_at !== null) throw new RepositoryError('check', 'PLATFORM_ORDER_CANCELLED');
  const doorCents = source.collect_cents - source.collect_extra_cents;
  const collectType = o.collected?.type ?? source.collect_type;
  let missing: { cents: number; type: 'cash' | 'card'; reasonCode: RefundReasonCode; actorUserId: string } | null = null;
  if (o.collected !== undefined) {
    const { amountCents, type, shortReason } = o.collected;
    const cents = doorShortCents(
      { collectCents: source.collect_cents, collectExtraCents: source.collect_extra_cents },
      amountCents,
    );
    if (doorCents <= 0 || cents === null) throw new RepositoryError('check', 'DOOR_COLLECTION_INVALID');
    if (cents > 0) {
      // Never close the bill as if it were whole when nobody says why it is not.
      if (shortReason === undefined || o.actorUserId === null) throw new RepositoryError('check', 'DOOR_COLLECTION_INVALID');
      missing = { cents, type, reasonCode: shortReason, actorUserId: o.actorUserId };
    }
  }
  if (doorCents > 0 && collectType !== 'cash' && collectType !== 'card') {
    throw new RepositoryError('check', 'PLATFORM_PAYMENT_UNCLEAR');
  }
  const payments = deliveryPayments({
    collectCents: source.collect_cents,
    collectExtraCents: source.collect_extra_cents,
    collectType: collectType === 'cash' || collectType === 'card' ? collectType : null,
    platformDueCents: source.platform_due_cents,
  });
  const already = await trx
    .selectFrom('payments')
    .select('id')
    .where('tenant_id', '=', o.tenantId)
    .where('order_id', '=', o.orderId)
    .where('voided_at', 'is', null)
    .executeTakeFirst();
  const sum = payments.reduce((total, p) => total + p.amountCents, 0);
  if (already !== undefined || sum !== o.totalCents) {
    throw new Error(`platform order payments do not add up order=${o.orderId}`);
  }
  if (payments.length > 0) {
    await trx
      .insertInto('payments')
      .values(
        payments.map((p) => ({
          id: platformPaymentKey(o.orderId, `${p.type}-id`),
          tenant_id: o.tenantId,
          order_id: o.orderId,
          payment_type: p.type,
          payment_scope: payments.length === 1 ? ('full' as const) : ('partial' as const),
          amount_cents: p.amountCents,
          idempotency_key: platformPaymentKey(o.orderId, p.type),
          created_by_user_id: o.actorUserId,
        })),
      )
      .execute();
  }
  const asked = o.collected === undefined ? null : { amountCents: source.collect_cents, type: source.collect_type };
  if (missing === null) return { payments, short: null, asked };
  // Amd9 — the sale stays whole and the missing part goes straight back out of the same type:
  // the drawer ends up with what is really in it, and the reason is on record.
  const short = await refundPaymentTx(trx, o.tenantId, platformPaymentKey(o.orderId, `${missing.type}-id`), {
    amountCents: missing.cents,
    refundType: missing.type,
    reasonCode: missing.reasonCode,
    idempotencyKey: platformPaymentKey(o.orderId, 'door-short'),
    actorUserId: missing.actorUserId,
  });
  return { payments, short, asked };
}

/** K5 — a bill follows its platform order, it is never cancelled ahead of it. */
export async function assertPlatformCancelled(
  trx: Transaction<DB>,
  tenantId: string,
  platformOrderId: string | null,
): Promise<void> {
  const row =
    platformOrderId === null
      ? undefined
      : await trx
          .selectFrom('platform_orders')
          .select('status')
          .where('tenant_id', '=', tenantId)
          .where('id', '=', platformOrderId)
          .executeTakeFirst();
  if (row?.status !== 'cancelled') throw new PlatformOrderLockedError();
}
