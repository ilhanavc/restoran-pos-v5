import type { DB, RefundPaymentTxResult } from '@restoran-pos/db';
import type { Transaction } from 'kysely';
import { writeAudit } from './writeAudit.js';

/** ADR-063 K5 — one refund, one audit row, in the transaction that wrote the refund. */
export async function auditRefund(
  trx: Transaction<DB>,
  o: { tenantId: string; actorUserId: string; result: RefundPaymentTxResult },
): Promise<void> {
  const { refund, orderId, paymentType, remainingCents, replayed } = o.result;
  if (replayed) return;
  await writeAudit(trx, {
    tenantId: o.tenantId,
    eventType: 'payment.refunded',
    actorUserId: o.actorUserId,
    entityType: 'payment',
    entityId: refund.payment_id,
    rawPayload: {
      order_id: orderId,
      payment_id: refund.payment_id,
      refund_id: refund.id,
      payment_type: paymentType,
      refund_type: refund.refund_type,
      amount_cents: refund.amount_cents,
      refund_reason_code: refund.reason_code,
      remaining_cents: remainingCents,
    },
  });
}
