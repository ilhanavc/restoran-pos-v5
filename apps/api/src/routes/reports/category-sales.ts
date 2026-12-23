import {
  Router,
  type Request,
  type Router as ExpressRouter,
} from 'express';
import { sql, type Kysely } from 'kysely';
import { withTenant, type DB } from '@restoran-pos/db';
import {
  CategorySalesQuerySchema,
  CategorySalesResponseSchema,
} from '@restoran-pos/shared-types';
import { authenticate } from '../../middleware/authenticate';
import { authorize } from '../../middleware/authorize';
import { resolveRangeWindow, storeDateBound } from '../../utils/business-day';
import { soldCategoryId } from './sold-category';
import { resolveTenantTimezone } from './tz';
import { domainError } from '../../errors.js';
import { withCsvFormat, type CsvSpec } from '../../utils/csv-format-handler';
import { getTenantInfo } from '../../utils/tenant-info';
import { parseResponse } from '../../utils/parse-response.js';

/**
 * ADR-015 Amendment 1 (Karar 1, 2026-05-11) — GET /reports/category-sales
 * ADR-015 Amendment 2 (2026-05-12, BREAKING) — range enum revize.
 * ADR-021 PR-4b1 — `?format=csv` desteği eklendi (compute fn ayrıştırıldı).
 *
 * Query: range=today|yesterday|last7|last30|custom (default today). `custom`
 * için from+to ZORUNLU; preset range'lerde from/to verilirse 400.
 *
 * SQL:
 *   categories LEFT JOIN (paid sipariş kalemleri, satış anındaki kategoriye göre
 *   toplanmış — ADR-015 Amd12). Silinmiş kategori yalnız satışı varsa listelenir.
 *   Paid-only (top-selling/payment-distribution paritesi). Cancelled item dışlanır.
 *   Snapshot field'ı: `order_items.total_cents` (mevcut top-selling endpoint
 *   ile aynı revenue alanı — tutarlılık şart).
 *
 * sharePct JS tarafında: round((rev * 1000) / total) / 10. Total=0 ise 0.
 *
 * RBAC: admin + cashier. waiter + kitchen → 403.
 *
 * Response'a windowStart/windowEnd UTC ISO8601 eklenir (Karar A1, UI tooltip).
 */

type CategorySalesData = {
  categories: Array<{
    categoryId: string;
    categoryName: string;
    qty: number;
    revenueCents: number;
    sharePct: number;
  }>;
  windowStart: string;
  windowEnd: string;
};

export function categorySalesRoute(deps: {
  db: Kysely<DB>;
  accessSecret: string;
}): ExpressRouter {
  const router = Router();

  const compute = async (req: Request): Promise<CategorySalesData> => {
    const parsed = CategorySalesQuerySchema.safeParse(req.query);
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

    // Tüm join'lerde tenant_id eşitliği şart (multi-tenant izolasyon).
    // status='cancelled' kalemler revenue/qty hesabından dışlanır.
    // ADR-041 F3a — orders join'i RLS'li → withTenant context.
    const rows = await withTenant(deps.db, tenantId, (trx) =>
      trx
        .selectFrom('categories as c')
        .leftJoin(
          (eb) =>
            eb
              .selectFrom('order_items as oi')
              .innerJoin('orders as o', (join) =>
                join
                  .onRef('o.id', '=', 'oi.order_id')
                  .onRef('o.tenant_id', '=', 'oi.tenant_id'),
              )
              .leftJoin('products as p', (join) =>
                join
                  .onRef('p.id', '=', 'oi.product_id')
                  .onRef('p.tenant_id', '=', 'oi.tenant_id'),
              )
              .where('oi.tenant_id', '=', tenantId)
              .where('oi.status', '!=', 'cancelled')
              .where('o.status', '=', 'paid')
              // ADR-015 Amd7 K1 — pencere tek eksende: siparişin iş-günü.
              .where('o.store_date', '>=', storeDateBound(startDate))
              .where('o.store_date', '<=', storeDateBound(endDate))
              .select([
                soldCategoryId.as('sold_category_id'),
                sql<number>`SUM(oi.quantity)`.as('qty'),
                sql<number>`SUM(CASE WHEN oi.is_comped THEN 0 ELSE oi.total_cents END)`.as('revenue_cents'),
              ])
              .groupBy('sold_category_id')
              .as('s'),
          (join) => join.onRef('s.sold_category_id', '=', 'c.id'),
        )
        .select([
          'c.id as category_id',
          'c.name as category_name',
          sql<number>`COALESCE(s.qty, 0)`.as('qty'),
          sql<number>`COALESCE(s.revenue_cents, 0)`.as('revenue_cents'),
        ])
        .where('c.tenant_id', '=', tenantId)
        .where((eb) =>
          eb.or([eb('c.deleted_at', 'is', null), eb('s.sold_category_id', 'is not', null)]),
        )
        .orderBy('revenue_cents', 'desc')
        .execute(),
    );

    const grand = rows.reduce((s, r) => s + Number(r.revenue_cents), 0);
    const categories = rows.map((r) => {
      const revenue = Number(r.revenue_cents);
      const sharePct =
        grand === 0 ? 0 : Math.round((revenue * 1000) / grand) / 10;
      return {
        categoryId: r.category_id,
        categoryName: r.category_name,
        qty: Number(r.qty),
        revenueCents: revenue,
        sharePct,
      };
    });

    return parseResponse(CategorySalesResponseSchema, {
      categories,
      windowStart: startUtc.toISOString(),
      windowEnd: endUtc.toISOString(),
    });
  };

  const csvSpec: CsvSpec<CategorySalesData> = {
    reportName: 'category-sales',
    toCsv: (data) => ({
      headers: [
        'category_id',
        'category_name',
        'qty',
        'revenue_cents',
        'share_pct',
        'window_start',
        'window_end',
      ],
      rows: data.categories.map((c) => ({
        category_id: c.categoryId,
        category_name: c.categoryName,
        qty: c.qty,
        revenue_cents: c.revenueCents,
        share_pct: c.sharePct,
        window_start: data.windowStart,
        window_end: data.windowEnd,
      })),
    }),
  };

  router.get(
    '/category-sales',
    authenticate(deps.accessSecret),
    authorize(['admin', 'cashier']),
    withCsvFormat(csvSpec, compute, {
      db: deps.db,
      getTenantInfo: (tid) => getTenantInfo(deps.db, tid),
    }),
  );

  return router;
}
