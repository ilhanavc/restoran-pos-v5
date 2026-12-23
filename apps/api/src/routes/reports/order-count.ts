import { Router, type Request, type Router as ExpressRouter } from 'express';
import { type Kysely } from 'kysely';
import { withTenant, type DB } from '@restoran-pos/db';
import {
  OrderCountResponseSchema,
  ReportRangeQuerySchema,
} from '@restoran-pos/shared-types';
import { authenticate } from '../../middleware/authenticate';
import { authorize } from '../../middleware/authorize';
import { resolveRangeWindow, storeDateBound } from '../../utils/business-day';
import { resolveTenantTimezone } from './tz';
import { domainError } from '../../errors.js';
import { withCsvFormat, type CsvSpec } from '../../utils/csv-format-handler';
import { getTenantInfo } from '../../utils/tenant-info';
import { parseResponse } from '../../utils/parse-response.js';

/**
 * ADR-015 §3.2 (Session 53c Amendment 2026-05-05; Amendment 2 — 2026-05-12) —
 *   GET /reports/kpi/order-count?range=today|yesterday|last7|last30|custom
 * ADR-021 PR-4b1 — `?format=csv` desteği eklendi.
 *
 * Default `range='today'`. Kapanmış sipariş sayısı + status breakdown (forensic).
 * `totalOrders` SEMANTİĞİ: paid count (Session 53c).
 */

type OrderCountData = {
  totalOrders: number;
  byStatus: { open: number; paid: number; cancelled: number };
  asOf: string;
  windowStart: string;
  windowEnd: string;
};

export function orderCountRoute(deps: {
  db: Kysely<DB>;
  accessSecret: string;
}): ExpressRouter {
  const router = Router();

  const compute = async (req: Request): Promise<OrderCountData> => {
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
    const rows = await withTenant(deps.db, tenantId, (trx) =>
      trx
        .selectFrom('orders')
        .select((eb) => [
          'status',
          eb.fn.countAll<number>().as('cnt'),
        ])
        .where('tenant_id', '=', tenantId)
        // ADR-015 Amd7 K1 — pencere tek eksende: siparişin iş-günü (store_date).
        .where('store_date', '>=', storeDateBound(startDate))
        .where('store_date', '<=', storeDateBound(endDate))
        .groupBy('status')
        .execute(),
    );

    let open = 0;
    let paid = 0;
    let cancelled = 0;
    for (const r of rows) {
      const c = Number(r.cnt);
      if (r.status === 'paid') paid += c;
      else if (r.status === 'cancelled' || r.status === 'void') cancelled += c;
      // ADR-029 — merged orders live on in the target order; not open (N-09).
      else if (r.status !== 'merged') open += c;
    }
    const total = paid;

    return parseResponse(OrderCountResponseSchema, {
      totalOrders: total,
      byStatus: { open, paid, cancelled },
      asOf: new Date().toISOString(),
      windowStart: startUtc.toISOString(),
      windowEnd: endUtc.toISOString(),
    });
  };

  // Tek satır KPI — open/paid/cancelled ayrı kolonlar olarak yatay açılır.
  const csvSpec: CsvSpec<OrderCountData> = {
    reportName: 'order-count',
    toCsv: (data) => ({
      headers: [
        'window_start',
        'window_end',
        'total_orders',
        'open',
        'paid',
        'cancelled',
        'as_of',
      ],
      rows: [
        {
          window_start: data.windowStart,
          window_end: data.windowEnd,
          total_orders: data.totalOrders,
          open: data.byStatus.open,
          paid: data.byStatus.paid,
          cancelled: data.byStatus.cancelled,
          as_of: data.asOf,
        },
      ],
    }),
  };

  router.get(
    '/kpi/order-count',
    authenticate(deps.accessSecret),
    authorize(['admin', 'cashier']),
    withCsvFormat(csvSpec, compute, {
      db: deps.db,
      getTenantInfo: (tid) => getTenantInfo(deps.db, tid),
    }),
  );

  return router;
}
