import { sql, type Transaction } from 'kysely';
import type { DB } from '@restoran-pos/db';
import type { PaymentType } from '@restoran-pos/shared-types';
import { storeDateBound } from '../../utils/business-day';

/**
 * ADR-063 K8 / ADR-015 Amd15 — the ONE refund query behind every report that
 * subtracts refunds, so they cannot disagree with each other.
 *
 * `days` (all reports but X) uses the business day the refund was MADE on, frozen
 * in `refunds.store_date`; never the day of the refunded order. `timeRange` is the
 * X snapshot, a slice of `created_at`.
 *
 * Read it in the same `consistentRead` transaction as the sales figures.
 */
export type RefundWindow =
  | { kind: 'days'; startDate: string; endDate: string }
  | { kind: 'timeRange'; startUtc: Date; endUtc: Date };

export interface RefundRowTotal {
  /** `YYYY-MM-DD` */
  day: string;
  /** How the money went back, not how it had been paid. */
  refundType: PaymentType;
  count: number;
  cents: number;
}

export async function loadRefundTotals(
  trx: Transaction<DB>,
  tenantId: string,
  window: RefundWindow,
): Promise<RefundRowTotal[]> {
  const rows = await trx
    .selectFrom('refunds')
    .select((eb) => [
      sql<string>`to_char("store_date", 'YYYY-MM-DD')`.as('day'),
      'refund_type',
      eb.fn.countAll<string>().as('cnt'),
      eb.fn.sum<string>('amount_cents').as('total'),
    ])
    .where('tenant_id', '=', tenantId)
    .$call((qb) =>
      window.kind === 'days'
        ? qb
            .where('store_date', '>=', storeDateBound(window.startDate))
            .where('store_date', '<=', storeDateBound(window.endDate))
        : qb.where('created_at', '>=', window.startUtc).where('created_at', '<', window.endUtc),
    )
    .groupBy(['store_date', 'refund_type'])
    .execute();
  return rows.map((r) => ({
    day: r.day,
    refundType: r.refund_type,
    count: Number(r.cnt),
    cents: Number(r.total),
  }));
}

export interface RefundSummary {
  refundCents: number;
  refundCount: number;
  /** May be negative: a day can give back more than it sold. */
  netRevenueCents: number;
}

export function summarizeRefunds(
  rows: readonly RefundRowTotal[],
  grossCents: number,
): RefundSummary {
  const refundCents = rows.reduce((s, r) => s + r.cents, 0);
  return {
    refundCents,
    refundCount: rows.reduce((s, r) => s + r.count, 0),
    netRevenueCents: grossCents - refundCents,
  };
}

export interface RefundsByType {
  paymentType: PaymentType;
  count: number;
  totalCents: number;
}

const TYPES: readonly PaymentType[] = ['cash', 'card', 'transfer', 'platform'];

/** One entry per type that was refunded, in a fixed order. */
export function refundsByType(rows: readonly RefundRowTotal[]): RefundsByType[] {
  return TYPES.map((paymentType) => {
    const own = rows.filter((r) => r.refundType === paymentType);
    return {
      paymentType,
      count: own.reduce((s, r) => s + r.count, 0),
      totalCents: own.reduce((s, r) => s + r.cents, 0),
    };
  }).filter((t) => t.count > 0);
}
