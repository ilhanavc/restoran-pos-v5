import {
  Router,
  type Request,
  type Router as ExpressRouter,
} from 'express';
import { sql, type Kysely } from 'kysely';
import { orderNeedsRefund, withTenant, type DB, type DeliveryPlatform } from '@restoran-pos/db';
import {
  ClosedOrdersQuerySchema,
  ClosedOrdersResponseSchema,
  type PaymentType,
} from '@restoran-pos/shared-types';
import { authenticate } from '../../middleware/authenticate';
import { authorize } from '../../middleware/authorize';
import { resolveRangeWindow, storeDateBound } from '../../utils/business-day';
import { platformOrderLabel } from '../../delivery/texts.js';
import { resolveTenantTimezone } from './tz';
import { domainError } from '../../errors.js';
import { withCsvFormat, type CsvSpec } from '../../utils/csv-format-handler';
import { getTenantInfo } from '../../utils/tenant-info';
import { parseResponse } from '../../utils/parse-response.js';

/**
 * ADR-015 §3.8 (Amendment 2 — 2026-05-12) —
 *   GET /reports/closed-orders?limit=N&offset=M&range=today|yesterday|last7|last30|custom
 * ADR-021 PR-4b2 — `?format=csv` desteği eklendi.
 * ADR-015 Amendment 10 (2026-09-04) — `offset` (default 0) ile offset-tabanlı
 *   sayfalama; "Kapanan Siparişler" tam liste sayfası (/kapanan-siparisler).
 *   `totalClosedCount` penceredeki TÜM adisyonları sayar (offset/limit'ten
 *   bağımsız) → toplam sayfa istemcide türetilir. Yanıt şekli değişmez.
 *
 * Default `range='today'`. ADR-015 Amd11 — yanıt `customerName` (paket satırı)
 * + `tableDisplayNo` içerir; customerName EKRANDA maskesiz (KDS emsali) ama
 * CSV'ye EKLENMEZ (ADR-021 KVKK — csvSpec değişmedi). paymentTypeMix CSV'de pipe-separated
 * string ('cash|card') — TR Excel `,`/`;` delimiter çakışmasını engeller.
 *
 * ADR-015 Amd7 K8 — endpoint İKİ EKSENLİDİR ve öyle kalır: PENCERE
 * `o.store_date` (adisyon hangi güne ait), SIRALAMA + `paidAt` alanı ise
 * `MAX(payments.created_at)` (ne zaman kapandı). Yani "D gününün kapanan
 * adisyonları, kapanış saatine göre sıralı".
 */

type ClosedOrdersData = ReturnType<typeof ClosedOrdersResponseSchema.parse>;

export function closedOrdersRoute(deps: {
  db: Kysely<DB>;
  accessSecret: string;
}): ExpressRouter {
  const router = Router();

  const compute = async (req: Request): Promise<ClosedOrdersData> => {
    const parsed = ClosedOrdersQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      throw domainError('VALIDATION_ERROR', 400);
    }
    const { limit, offset, range, from, to } = parsed.data;
    const tenantId = req.user!.tenantId;
    const tz = await resolveTenantTimezone(deps.db, tenantId);
    const { startUtc, endUtc, startDate, endDate } = resolveRangeWindow({
      range,
      from,
      to,
      tz,
    });

    // ADR-041 F3a — orders RLS'li → withTenant context. Üç okuma tek anlık
    // görüntüde (denetim N-163): satırlar, ödeme türleri ve toplam ayrışmaz.
    const { rows, typeRows, refundRows, totalRow } = await withTenant(
      deps.db,
      tenantId,
      async (trx) => {
        const rows = await trx
          .selectFrom('orders as o')
          // Sipariş başına son AKTİF ödeme (ADR-033: void'lenmiş satır sayılmaz).
          // Lateral: yalnız penceredeki adisyonların ödemelerine bakar. LEFT:
          // tamamı ikram edilip ödemesiz kapanan adisyon da listede kalır
          // (denetim N-161) — ciro ve adet sayaçları onu zaten sayıyordu.
          .leftJoinLateral(
            (eb) =>
              eb
                .selectFrom('payments')
                .select([
                  sql<Date | null>`MAX(created_at)`.as('paid_at'),
                  sql<string | null>`SUM(amount_cents)`.as('paid_cents'),
                ])
                .where('payments.tenant_id', '=', tenantId)
                .whereRef('payments.order_id', '=', 'o.id')
                .where('payments.voided_at', 'is', null)
                .as('p'),
            (jb) => jb.onTrue(),
          )
          .leftJoin('tables as t', 't.id', 'o.table_id')
          // ADR-015 Amd11 — paket satırı müşteri adı gösterir (takeaway'de
          // customer_id ZORUNLU, ADR-017 §2); dine_in → customer_id NULL → null.
          .leftJoin('customers as c', 'c.id', 'o.customer_id')
          // ADR-067 K4 — a platform order has no customer record: "Yemeksepeti 42".
          .leftJoin('platform_orders as po', (jb) => jb.onRef('po.id', '=', 'o.platform_order_id').onRef('po.tenant_id', '=', 'o.tenant_id'))
          .select([
            'o.id as order_id',
            't.code as table_code',
            't.display_no as table_display_no',
            'c.full_name as customer_name',
            'o.channel',
            'po.external_code',
            'o.total_cents',
            'o.discount_cents',
            // Ödemesiz kapanışta an = siparişin son güncellemesi (kapanış yazımı).
            sql<Date>`COALESCE(p.paid_at, o.updated_at)`.as('paid_at'),
            // Audit N-54 + ADR-063 K6 — one shared condition: a paid bill is
            // either voidable or refundable, so the list and the two guards
            // cannot disagree. No payment → neither.
            sql<boolean>`(p.paid_at IS NOT NULL AND NOT ${orderNeedsRefund(sql`${tz}`)})`.as(
              'payment_void_allowed',
            ),
            sql<boolean>`(p.paid_at IS NOT NULL AND ${orderNeedsRefund(sql`${tz}`)})`.as(
              'needs_refund',
            ),
            'p.paid_cents',
          ])
          .where('o.tenant_id', '=', tenantId)
          .where('o.status', '=', 'paid')
          // ADR-015 Amd7 K8 — pencere iş-gününde, sıralama kapanış anında.
          .where('o.store_date', '>=', storeDateBound(startDate))
          .where('o.store_date', '<=', storeDateBound(endDate))
          .orderBy(sql`COALESCE(p.paid_at, o.updated_at)`, 'desc')
          // ADR-015 Amd10 — ikincil sıra anahtarı: aynı ms'de kapanan iki adisyon
          // varsa offset sayfalaması deterministik olsun (aksi halde sayfa sınırında
          // satır tekrar/atlama riski). order_id kararlı tie-break.
          .orderBy('o.id', 'desc')
          .limit(limit)
          .offset(offset)
          .execute();

        const orderIds = rows.map((r) => r.order_id);
        const typeRows =
          orderIds.length === 0
            ? []
            : await trx
                .selectFrom('payments')
                .select(['order_id', 'payment_type'])
                .where('tenant_id', '=', tenantId)
                .where('order_id', 'in', orderIds)
                // ADR-033 SUM fan-out — void'lenmiş ödeme tipi mix'te GÖRÜNMEZ.
                .where('voided_at', 'is', null)
                .groupBy(['order_id', 'payment_type'])
                .execute();

        const refundRows =
          orderIds.length === 0
            ? []
            : await trx
                .selectFrom('refunds as r')
                .innerJoin('payments as rp', (join) =>
                  join
                    .onRef('rp.id', '=', 'r.payment_id')
                    .onRef('rp.tenant_id', '=', 'r.tenant_id'),
                )
                .select(['rp.order_id', (eb) => eb.fn.sum<string>('r.amount_cents').as('total')])
                .where('r.tenant_id', '=', tenantId)
                .where('rp.order_id', 'in', orderIds)
                .groupBy('rp.order_id')
                .execute();

        const totalRow = await trx
          .selectFrom('orders as o')
          .select((eb) => eb.fn.countAll<number>().as('cnt'))
          .where('o.tenant_id', '=', tenantId)
          .where('o.status', '=', 'paid')
          .where('o.store_date', '>=', storeDateBound(startDate))
          .where('o.store_date', '<=', storeDateBound(endDate))
          .executeTakeFirstOrThrow();

        return { rows, typeRows, refundRows, totalRow };
      },
      { consistentRead: true },
    );

    const typesByOrder = new Map<string, PaymentType[]>();
    for (const tr of typeRows) {
      const list = typesByOrder.get(tr.order_id) ?? [];
      if (!list.includes(tr.payment_type)) list.push(tr.payment_type);
      typesByOrder.set(tr.order_id, list);
    }

    const refundedByOrder = new Map(refundRows.map((r) => [r.order_id, Number(r.total)]));

    const orders = rows.map((r) => ({
      orderId: r.order_id,
      tableCode: r.table_code,
      tableDisplayNo: r.table_display_no,
      customerName:
        r.channel === null || r.external_code === null
          ? r.customer_name
          : platformOrderLabel({ platform: r.channel as DeliveryPlatform, externalCode: r.external_code }),
      totalCents: Number(r.total_cents),
      discountCents: r.discount_cents,
      paidAt: new Date(r.paid_at as unknown as string | Date).toISOString(),
      paymentTypeMix: typesByOrder.get(r.order_id) ?? [],
      // `voidPayment` refuses a bill with any refund on it (ADR-063 K3).
      paymentVoidAllowed: r.payment_void_allowed === true && !refundedByOrder.has(r.order_id),
      refundedCents: refundedByOrder.get(r.order_id) ?? 0,
      refundAllowed:
        r.needs_refund === true &&
        (refundedByOrder.get(r.order_id) ?? 0) < Number(r.paid_cents ?? 0),
      fromPlatform: r.channel !== null,
    }));

    return parseResponse(ClosedOrdersResponseSchema, {
      orders,
      totalClosedCount: Number(totalRow.cnt),
      asOf: new Date().toISOString(),
      windowStart: startUtc.toISOString(),
      windowEnd: endUtc.toISOString(),
    });
  };

  const csvSpec: CsvSpec<ClosedOrdersData> = {
    reportName: 'closed-orders',
    toCsv: (data) => ({
      headers: [
        'window_start',
        'window_end',
        'order_id',
        'table_code',
        'total_cents',
        'paid_at',
        'payment_type_mix',
        'discount_cents',
      ],
      rows: data.orders.map((o) => ({
        window_start: data.windowStart,
        window_end: data.windowEnd,
        order_id: o.orderId,
        table_code: o.tableCode,
        total_cents: o.totalCents,
        paid_at: o.paidAt,
        payment_type_mix: o.paymentTypeMix.join('|'),
        discount_cents: o.discountCents,
      })),
    }),
  };

  router.get(
    '/closed-orders',
    authenticate(deps.accessSecret),
    authorize(['admin', 'cashier']),
    withCsvFormat(csvSpec, compute, {
      db: deps.db,
      getTenantInfo: (tid) => getTenantInfo(deps.db, tid),
    }),
  );

  return router;
}
