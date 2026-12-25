import { Router, type Request, type Router as ExpressRouter } from 'express';
import { sql, type Kysely } from 'kysely';
import { withTenant, type DB } from '@restoran-pos/db';
import {
  PaymentDistributionResponseSchema,
  ReportRangeQuerySchema,
} from '@restoran-pos/shared-types';
import { authenticate } from '../../middleware/authenticate';
import { authorize } from '../../middleware/authorize';
import { resolveRangeWindow, storeDateBound } from '../../utils/business-day';
import { loadRefundTotals, refundsByType, summarizeRefunds, type RefundsByType } from './refund-totals';
import { resolveTenantTimezone } from './tz';
import { domainError } from '../../errors.js';
import { withCsvFormat, type CsvSpec } from '../../utils/csv-format-handler';
import { getTenantInfo } from '../../utils/tenant-info';
import { parseResponse } from '../../utils/parse-response.js';

/**
 * ADR-015 §3.5 (Amendment 2 — 2026-05-12) —
 *   GET /reports/payment-distribution?range=today|yesterday|last7|last30|custom
 * ADR-021 PR-4b1 — `?format=csv` desteği eklendi.
 *
 * Default `range='today'`. Ödeme tipi (cash|card|transfer) bazında dağılım +
 * sharePct (1 ondalık). Toplam=0 ise segments=[]. Paid-only.
 */

type PaymentDistributionData = {
  segments: Array<{
    paymentType: string;
    totalCents: number;
    count: number;
    sharePct: number;
  }>;
  totalCents: number;
  refunds: RefundsByType[];
  refundCents: number;
  netTotalCents: number;
  asOf: string;
  windowStart: string;
  windowEnd: string;
};

export function paymentDistributionRoute(deps: {
  db: Kysely<DB>;
  accessSecret: string;
}): ExpressRouter {
  const router = Router();

  const compute = async (req: Request): Promise<PaymentDistributionData> => {
    const parsed = ReportRangeQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      throw domainError('VALIDATION_ERROR', 400);
    }
    const { range, from, to } = parsed.data;
    const tenantId = req.user!.tenantId;
    const tz = await resolveTenantTimezone(deps.db, tenantId);
    const { startUtc, endUtc, startDate, endDate } = resolveRangeWindow({
      range,
      from,
      to,
      tz,
    });

    // Session 53c Amendment v2 (2026-05-05): paid-only.
    // ADR-041 F3a — orders innerJoin'i RLS'li → withTenant context.
    const { rows, refundRows } = await withTenant(deps.db, tenantId, async (trx) => {
      const rows = await trx
      .selectFrom('payments as p')
      .innerJoin('orders as o', (join) =>
        join
          .onRef('o.id', '=', 'p.order_id')
          .onRef('o.tenant_id', '=', 'p.tenant_id'),
      )
      .select((eb) => [
        'p.payment_type as payment_type',
        eb.fn.coalesce(eb.fn.sum<number>('p.amount_cents'), sql<number>`0`).as('total'),
        eb.fn.countAll<number>().as('cnt'),
      ])
      .where('p.tenant_id', '=', tenantId)
      .where('o.status', '=', 'paid')
      // ADR-015 Amd7 K1/K4 — ödeme SİPARİŞİNİN iş-gününe atfedilir (join üzerinden);
      // `payments`'a store_date kolonu EKLENMEZ (ikinci tarih otoritesi yaratırdı).
      .where('o.store_date', '>=', storeDateBound(startDate))
      .where('o.store_date', '<=', storeDateBound(endDate))
      // ADR-033 SUM fan-out — void'lenmiş ödeme ödeme-tipi dağılımına SAYILMAZ
      // (reopen→reclose sonrası void satır paid order'da kalır → yoksa çift sayım).
      .where('p.voided_at', 'is', null)
      .groupBy('p.payment_type')
      .execute();
      return {
        rows,
        refundRows: await loadRefundTotals(trx, tenantId, { kind: 'days', startDate, endDate }),
      };
    }, { consistentRead: true });

    const grand = rows.reduce((s, r) => s + Number(r.total), 0);
    const segments = grand === 0
      ? []
      : rows.map((r) => {
          const total = Number(r.total);
          const sharePct = Math.round((total * 1000) / grand) / 10;
          return {
            paymentType: r.payment_type,
            totalCents: total,
            count: Number(r.cnt),
            sharePct,
          };
        });

    const { refundCents, netRevenueCents: netTotalCents } = summarizeRefunds(refundRows, grand);

    return parseResponse(PaymentDistributionResponseSchema, {
      segments,
      totalCents: grand,
      refunds: refundsByType(refundRows),
      refundCents,
      netTotalCents,
      asOf: new Date().toISOString(),
      windowStart: startUtc.toISOString(),
      windowEnd: endUtc.toISOString(),
    });
  };

  const csvSpec: CsvSpec<PaymentDistributionData> = {
    reportName: 'payment-distribution',
    toCsv: (data) => ({
      headers: [
        'window_start',
        'window_end',
        'payment_type',
        'count',
        'total_cents',
        'share_pct',
        'grand_total_cents',
        'as_of',
        'refund_count',
        'refund_cents',
        'net_cents',
      ],
      // A type that was only refunded gets a row too, else its money is missing.
      rows: [
        ...data.segments,
        ...data.refunds
          .filter((r) => !data.segments.some((s) => s.paymentType === r.paymentType))
          .map((r) => ({ paymentType: r.paymentType, totalCents: 0, count: 0, sharePct: 0 })),
      ].map((s) => {
        const refund = data.refunds.find((r) => r.paymentType === s.paymentType);
        return {
        window_start: data.windowStart,
        window_end: data.windowEnd,
        payment_type: s.paymentType,
        count: s.count,
        total_cents: s.totalCents,
        share_pct: s.sharePct,
        grand_total_cents: data.totalCents,
        as_of: data.asOf,
        refund_count: refund?.count ?? 0,
        refund_cents: refund?.totalCents ?? 0,
        net_cents: s.totalCents - (refund?.totalCents ?? 0),
        };
      }),
    }),
  };

  router.get(
    '/payment-distribution',
    authenticate(deps.accessSecret),
    authorize(['admin', 'cashier']),
    withCsvFormat(csvSpec, compute, {
      db: deps.db,
      getTenantInfo: (tid) => getTenantInfo(deps.db, tid),
    }),
  );

  return router;
}
