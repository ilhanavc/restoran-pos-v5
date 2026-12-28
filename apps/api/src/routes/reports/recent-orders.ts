import {
  Router,
  type Request,
  type Router as ExpressRouter,
} from 'express';
import { sql, type Kysely } from 'kysely';
import { withTenant, type DB, type DeliveryPlatform } from '@restoran-pos/db';
import { platformOrderLabel } from '../../delivery/texts.js';
import {
  RecentOrdersQuerySchema,
  RecentOrdersResponseSchema,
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
 * ADR-015 §3.7 (Session 53c Amendment 2026-05-05; Amendment 2 — 2026-05-12) —
 *   GET /reports/recent-orders?limit=N&range=today|yesterday|last7|last30|custom
 * ADR-021 PR-4b2 — `?format=csv` desteği eklendi.
 *
 * ADR-015 Amd11 — yanıt artık `customerName` (paket satırı, customers.full_name)
 * + `tableDisplayNo` (masa 'Masa N' etiketi) içerir. customerName EKRANDA
 * maskesiz gösterilir (KDS emsali kds.ts:99) ama CSV'ye EKLENMEZ (ADR-021 KVKK
 * — csvSpec değişmedi). Paid-only: yalnız ödenmiş siparişler. Range pencere `o.store_date` üzerinde
 * uygulanır (ADR-015 Amd7 K1); sıralama `o.created_at DESC` kalır.
 * Default `range='today'` (önceki davranış: tüm tarihçe; bu BREAKING
 * fakat dashboard semantiği "today" odaklı, eski davranış pratik kullanım yok).
 */

type RecentOrdersData = ReturnType<typeof RecentOrdersResponseSchema.parse>;

export function recentOrdersRoute(deps: {
  db: Kysely<DB>;
  accessSecret: string;
}): ExpressRouter {
  const router = Router();

  const compute = async (req: Request): Promise<RecentOrdersData> => {
    const parsed = RecentOrdersQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      throw domainError('VALIDATION_ERROR', 400);
    }
    const { limit, range, from, to } = parsed.data;
    const tenantId = req.user!.tenantId;
    const tz = await resolveTenantTimezone(deps.db, tenantId);
    const { startUtc, endUtc, startDate, endDate } = resolveRangeWindow({
      range,
      from,
      to,
      tz,
    });

    // ADR-041 F3a — orders RLS'li → withTenant context.
    // ADR-041 F3a — orders RLS'li → withTenant context. Satırlar ile toplam tek
    // veritabanı anından okunur (denetim N-163).
    const { rows, totalRow } = await withTenant(deps.db, tenantId, async (trx) => {
      const rows = await trx
        .selectFrom('orders as o')
        .leftJoin('tables as t', 't.id', 'o.table_id')
        .leftJoin('users as u', 'u.id', 'o.waiter_user_id')
        // ADR-015 Amd11 — paket satırı müşteri adı (takeaway'de customer_id
        // ZORUNLU, ADR-017 §2); dine_in → null. Ekranda maskesiz (KDS emsali),
        // CSV'ye EKLENMEZ (ADR-021 KVKK — aşağıdaki csvSpec değişmez).
        .leftJoin('customers as c', 'c.id', 'o.customer_id')
        // ADR-067 K4 — a platform order has no customer record: "Yemeksepeti 42".
        .leftJoin('platform_orders as po', (jb) => jb.onRef('po.id', '=', 'o.platform_order_id').onRef('po.tenant_id', '=', 'o.tenant_id'))
        .select((eb) => [
          'o.id as order_id',
          'o.table_id',
          't.code as table_code',
          't.display_no as table_display_no',
          'c.full_name as customer_name',
          'o.channel',
          'po.external_code',
          'o.total_cents',
          'o.created_at',
          'u.username as waiter_username',
          eb
            .selectFrom('order_items as oi')
            .select(eb2 => eb2.fn.coalesce(eb2.fn.sum<number>('oi.quantity'), sql<number>`0`).as('c'))
            .whereRef('oi.order_id', '=', 'o.id')
            .where('oi.status', '!=', 'cancelled')
            .as('item_count'),
        ])
        .where('o.tenant_id', '=', tenantId)
        .where('o.status', '=', 'paid')
        // ADR-015 Amd7 K1 — pencere tek eksende: siparişin iş-günü (store_date).
        // Sıralama `created_at` KALIR ("en son açılanlar" gösterimi).
        .where('o.store_date', '>=', storeDateBound(startDate))
        .where('o.store_date', '<=', storeDateBound(endDate))
        .orderBy('o.created_at', 'desc')
        .limit(limit)
        .execute();

      const totalRow = await trx
        .selectFrom('orders')
        .select((eb) => eb.fn.countAll<number>().as('cnt'))
        .where('tenant_id', '=', tenantId)
        .where('status', '=', 'paid')
        .where('store_date', '>=', storeDateBound(startDate))
        .where('store_date', '<=', storeDateBound(endDate))
        .executeTakeFirstOrThrow();

      return { rows, totalRow };
    }, { consistentRead: true });

    const orders = rows.map((r) => ({
      orderId: r.order_id,
      tableId: r.table_id,
      tableCode: r.table_code,
      tableDisplayNo: r.table_display_no,
      customerName:
        r.channel === null || r.external_code === null
          ? r.customer_name
          : platformOrderLabel({ platform: r.channel as DeliveryPlatform, externalCode: r.external_code }),
      totalCents: Number(r.total_cents),
      itemCount: Number(r.item_count ?? 0),
      createdAt: new Date(r.created_at as unknown as string | Date).toISOString(),
      waiterName: r.waiter_username,
    }));

    return parseResponse(RecentOrdersResponseSchema, {
      orders,
      totalOpenCount: Number(totalRow.cnt),
      asOf: new Date().toISOString(),
      windowStart: startUtc.toISOString(),
      windowEnd: endUtc.toISOString(),
    });
  };

  const csvSpec: CsvSpec<RecentOrdersData> = {
    reportName: 'recent-orders',
    toCsv: (data) => ({
      headers: [
        'window_start',
        'window_end',
        'order_id',
        'table_id',
        'table_code',
        'total_cents',
        'item_count',
        'created_at',
        'waiter_name',
      ],
      rows: data.orders.map((o) => ({
        window_start: data.windowStart,
        window_end: data.windowEnd,
        order_id: o.orderId,
        table_id: o.tableId,
        table_code: o.tableCode,
        total_cents: o.totalCents,
        item_count: o.itemCount,
        created_at: o.createdAt,
        waiter_name: o.waiterName,
      })),
    }),
  };

  router.get(
    '/recent-orders',
    authenticate(deps.accessSecret),
    authorize(['admin', 'cashier']),
    withCsvFormat(csvSpec, compute, {
      db: deps.db,
      getTenantInfo: (tid) => getTenantInfo(deps.db, tid),
    }),
  );

  return router;
}
