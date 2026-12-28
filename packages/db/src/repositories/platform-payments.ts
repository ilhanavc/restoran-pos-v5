import { createHash } from 'node:crypto';
import type { Transaction } from 'kysely';
import { deliveryPayments } from '@restoran-pos/shared-domain';
import { RepositoryError } from '../errors.js';
import type { DB } from '../generated.js';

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
  o: { tenantId: string; orderId: string; platformOrderId: string; totalCents: number; actorUserId: string | null },
): Promise<DeliveryPayment[]> {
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
  const collectType = source.collect_type;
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
  return payments;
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
