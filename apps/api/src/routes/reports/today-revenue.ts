import { Router, type Request, type Router as ExpressRouter } from 'express';
import { sql, type Kysely } from 'kysely';
import { withTenant, type DB } from '@restoran-pos/db';
import {
  ReportRangeQuerySchema,
  TodayRevenueResponseSchema,
} from '@restoran-pos/shared-types';
import { authenticate } from '../../middleware/authenticate';
import { authorize } from '../../middleware/authorize';
import { resolveRangeWindow, storeDateBound } from '../../utils/business-day';
import { discountTotalColumns, summarizeDiscounts, type DiscountSummary } from './discount-totals';
import { loadRefundTotals, summarizeRefunds, type RefundSummary } from './refund-totals';
import { resolveTenantTimezone } from './tz';
import { domainError } from '../../errors.js';
import { withCsvFormat, type CsvSpec } from '../../utils/csv-format-handler';
import { getTenantInfo } from '../../utils/tenant-info';
import { parseResponse } from '../../utils/parse-response.js';

/**
 * ADR-015 §3.1 (Amendment 3 — 2026-05-03; Amendment 2 — 2026-05-12) —
 *   GET /reports/kpi/today-revenue?range=today|yesterday|last7|last30|custom
 * ADR-021 PR-4b1 — `?format=csv` desteği eklendi.
 *
 * Default `range='today'` — backwards-compatible URL'lerde aynı semantik.
 * SUM(orders.total_cents) WHERE pencere AND status='paid' (Session 53c paid-only).
 * İptal hariç. Bahşiş orders.total_cents'e dahil değil.
 */

type TodayRevenueData = RefundSummary & DiscountSummary & {
  totalRevenueCents: number;
  paidOrderCount: number;
  platformSalesCents: number;
  asOf: string;
  windowStart: string;
  windowEnd: string;
};

export function todayRevenueRoute(deps: {
  db: Kysely<DB>;
  accessSecret: string;
}): ExpressRouter {
  const router = Router();

  const compute = async (req: Request): Promise<TodayRevenueData> => {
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

    // ADR-041 F3a — orders RLS'li → withTenant context.
    const { row, refunds } = await withTenant(
      deps.db,
      tenantId,
      async (trx) => {
        const row = await trx
        .selectFrom('orders')
        .select((eb) => [
          eb.fn.coalesce(eb.fn.sum<number>('total_cents'), sql<number>`0`).as('total'),
          eb.fn.countAll<number>().as('paid_orders'),
          // Amd17 — inside the total: the platform takes its commission from these.
          sql<string>`COALESCE(SUM(total_cents) FILTER (WHERE platform_order_id IS NOT NULL), 0)`.as('platform_sales'),
          ...discountTotalColumns,
        ])
        .where('tenant_id', '=', tenantId)
        // Session 53c (Amendment v2 — 2026-05-05): paid-only.
        .where('status', '=', 'paid')
        // ADR-015 Amd7 K1 — pencere tek eksende: siparişin iş-günü (store_date).
        .where('store_date', '>=', storeDateBound(startDate))
        .where('store_date', '<=', storeDateBound(endDate))
        .executeTakeFirstOrThrow();
        return {
          row,
          refunds: await loadRefundTotals(trx, tenantId, { kind: 'days', startDate, endDate }),
        };
      },
      { consistentRead: true },
    );

    return parseResponse(TodayRevenueResponseSchema, {
      totalRevenueCents: Number(row.total),
      paidOrderCount: Number(row.paid_orders),
      platformSalesCents: Number(row.platform_sales),
      ...summarizeRefunds(refunds, Number(row.total)),
      ...summarizeDiscounts(row),
      asOf: new Date().toISOString(),
      windowStart: startUtc.toISOString(),
      windowEnd: endUtc.toISOString(),
    });
  };

  // Tek satırlık scalar KPI — windowStart/End dosya satırına dahil edilir
  // (RFC 4180 yorum desteklemediği için header üstüne not eklenmez).
  const csvSpec: CsvSpec<TodayRevenueData> = {
    reportName: 'today-revenue',
    toCsv: (data) => ({
      headers: [
        'window_start',
        'window_end',
        'total_revenue_cents',
        'paid_order_count',
        'as_of',
        'refund_count',
        'refund_cents',
        'net_revenue_cents',
        'discount_count',
        'discount_cents',
      ],
      rows: [
        {
          window_start: data.windowStart,
          window_end: data.windowEnd,
          total_revenue_cents: data.totalRevenueCents,
          paid_order_count: data.paidOrderCount,
          as_of: data.asOf,
          refund_count: data.refundCount,
          refund_cents: data.refundCents,
          net_revenue_cents: data.netRevenueCents,
          discount_count: data.discountCount,
          discount_cents: data.discountCents,
        },
      ],
    }),
  };

  router.get(
    '/kpi/today-revenue',
    authenticate(deps.accessSecret),
    authorize(['admin', 'cashier']),
    withCsvFormat(csvSpec, compute, {
      db: deps.db,
      getTenantInfo: (tid) => getTenantInfo(deps.db, tid),
    }),
  );

  return router;
}
