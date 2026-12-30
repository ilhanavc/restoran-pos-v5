import { sql, type RawBuilder, type Selectable, type Transaction } from 'kysely';
import type { DB, PaymentType, Refunds } from '../generated.js';
import { mapPgError, RepositoryError } from '../errors.js';

export type RefundRow = Selectable<Refunds>;

/** ADR-063 K5 — same set as the CHECK in migration 085 and `RefundReasonSchema`. */
export type RefundReasonCode =
  | 'overcharge'
  | 'duplicate'
  | 'complaint'
  | 'not_delivered'
  | 'other';

export interface RefundPaymentParams {
  amountCents: number;
  /** How the money goes back; may differ from how it was paid (K2). */
  refundType: PaymentType;
  reasonCode: RefundReasonCode;
  idempotencyKey: string;
  actorUserId: string;
}

export interface RefundPaymentTxResult {
  refund: RefundRow;
  orderId: string;
  paymentType: PaymentType;
  /** What is still refundable on this payment. */
  remainingCents: number;
  /** true → an earlier request already wrote this refund; no audit row. */
  replayed: boolean;
}

/**
 * ADR-063 K6 — a paid order goes through a refund exactly when `voidPayment`
 * would refuse it: earlier business day, not dine-in, or its table is gone.
 * The ONLY definition; the closed orders list derives both buttons from it.
 * Expects the orders table under the alias `o`.
 */
export function orderNeedsRefund(timezone: RawBuilder<unknown>): RawBuilder<boolean> {
  return sql<boolean>`(o.store_date < store_date(now(), 0::smallint, ${timezone}::text) OR o.order_type <> 'dine_in' OR o.table_id IS NULL)`;
}

/** Total refunded per payment of one order; payments without a refund are absent. */
export async function sumRefundsByPayment(
  trx: Transaction<DB>,
  tenantId: string,
  orderId: string,
): Promise<Map<string, number>> {
  const rows = await trx
    .selectFrom('refunds as r')
    .innerJoin('payments as p', (join) =>
      join.onRef('p.id', '=', 'r.payment_id').onRef('p.tenant_id', '=', 'r.tenant_id'),
    )
    .select(['r.payment_id', (eb) => eb.fn.sum<string>('r.amount_cents').as('total')])
    .where('r.tenant_id', '=', tenantId)
    .where('p.order_id', '=', orderId)
    .groupBy('r.payment_id')
    .execute();
  return new Map(rows.map((r) => [r.payment_id, Number(r.total)]));
}

/**
 * ADR-063 K3 — writes one refund inside the caller's transaction (the route adds
 * the audit row to the same one).
 *
 * Lock order payment → order, as in `voidPayment`. The payment lock is what makes
 * the limit hold: two refunds of the same payment run one after the other, and the
 * second one sees the first one's row (READ COMMITTED).
 */
export async function refundPaymentTx(
  trx: Transaction<DB>,
  tenantId: string,
  paymentId: string,
  params: RefundPaymentParams,
): Promise<RefundPaymentTxResult> {
  const payment = await trx
    .selectFrom('payments')
    .select(['id', 'order_id', 'amount_cents', 'payment_type', 'voided_at'])
    .where('tenant_id', '=', tenantId)
    .where('id', '=', paymentId)
    .forUpdate()
    .executeTakeFirst();
  if (payment === undefined) {
    throw new RepositoryError('not_found', 'PAYMENT_NOT_FOUND');
  }
  const order = await trx
    .selectFrom('orders')
    .select(['id', 'status', 'platform_order_id'])
    .where('tenant_id', '=', tenantId)
    .where('id', '=', payment.order_id)
    .forUpdate()
    .executeTakeFirstOrThrow();

  const refundedCents = async (): Promise<number> => {
    const row = await trx
      .selectFrom('refunds')
      .select((eb) => eb.fn.sum<string | null>('amount_cents').as('total'))
      .where('tenant_id', '=', tenantId)
      .where('payment_id', '=', paymentId)
      .executeTakeFirstOrThrow();
    return Number(row.total ?? 0);
  };
  const findReplay = async (): Promise<RefundPaymentTxResult | null> => {
    const existing = await trx
      .selectFrom('refunds')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('idempotency_key', '=', params.idempotencyKey)
      .executeTakeFirst();
    if (existing === undefined) return null;
    // A key belongs to ONE refund (payments: audit N-02).
    if (
      existing.payment_id !== payment.id || // not the raw path value: its case may differ
      existing.amount_cents !== params.amountCents ||
      existing.refund_type !== params.refundType ||
      existing.reason_code !== params.reasonCode
    ) {
      throw new RepositoryError('check', 'IDEMPOTENCY_KEY_REUSED');
    }
    return {
      refund: existing,
      orderId: order.id,
      paymentType: payment.payment_type,
      remainingCents: payment.amount_cents - (await refundedCents()),
      replayed: true,
    };
  };

  // Before the limit: the retry of a full refund must get its first result back,
  // not "nothing left to refund".
  const replay = await findReplay();
  if (replay !== null) return replay;

  if (payment.voided_at !== null) {
    throw new RepositoryError('check', 'PAYMENT_ALREADY_VOIDED');
  }
  if (order.status !== 'paid') {
    throw new RepositoryError('check', 'REFUND_ORDER_NOT_PAID', `status=${order.status}`);
  }
  // Order and refund day come from the same now().
  const day = await trx
    .selectFrom('orders as o')
    .innerJoin('tenant_settings as ts', 'ts.tenant_id', 'o.tenant_id')
    .select([
      orderNeedsRefund(sql.ref('ts.timezone')).as('refundable'),
      sql<string>`store_date(now(), 0::smallint, ts.timezone::text)::text`.as('today'),
    ])
    .where('o.id', '=', order.id)
    .where('o.tenant_id', '=', tenantId)
    .executeTakeFirstOrThrow();
  if (!day.refundable) {
    throw new RepositoryError('check', 'REFUND_SAME_DAY');
  }

  // ADR-067 K3 — no money left the drawer for a platform payment, and none can come back
  // into it. Amd9: what was paid at the door of a platform order may also be taken out of what
  // the platform owes us. The trigger of mig 100 says the same; this one has a name for the screen.
  const allowed =
    params.refundType === 'platform' ? order.platform_order_id !== null : payment.payment_type !== 'platform';
  if (!allowed) {
    throw new RepositoryError('check', 'REFUND_TYPE_MISMATCH', `paid=${payment.payment_type}`);
  }
  const remainingBefore = payment.amount_cents - (await refundedCents());
  if (params.amountCents > remainingBefore) {
    throw new RepositoryError('check', 'REFUND_EXCEEDS_PAID', `remaining=${remainingBefore}`);
  }

  let inserted: RefundRow | undefined;
  try {
    inserted = await trx
      .insertInto('refunds')
      .values({
        tenant_id: tenantId,
        payment_id: payment.id,
        amount_cents: params.amountCents,
        refund_type: params.refundType,
        reason_code: params.reasonCode,
        store_date: sql`${day.today}::date`,
        idempotency_key: params.idempotencyKey,
        created_by_user_id: params.actorUserId,
      })
      .onConflict((oc) => oc.columns(['tenant_id', 'idempotency_key']).doNothing())
      .returningAll()
      .executeTakeFirst();
  } catch (err) {
    throw mapPgError(err) ?? err;
  }
  if (inserted === undefined) {
    // The same key was written meanwhile for ANOTHER payment (this one is locked).
    throw new RepositoryError('check', 'IDEMPOTENCY_KEY_REUSED');
  }
  return {
    refund: inserted,
    orderId: order.id,
    paymentType: payment.payment_type,
    remainingCents: remainingBefore - params.amountCents,
    replayed: false,
  };
}
