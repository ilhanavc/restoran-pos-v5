import {
  Router,
  type Request,
  type Router as ExpressRouter,
} from 'express';
import { sql, type Kysely } from 'kysely';
import { withTenant, type DB } from '@restoran-pos/db';
import {
  AnomaliesQuerySchema,
  AnomaliesResponseSchema,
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
 * ADR-015 Amendment 1 (Karar 2, 2026-05-11) — GET /reports/anomalies
 * ADR-015 Amendment 2 (2026-05-12, BREAKING) — range enum revize
 *   (today|yesterday|last7|last30|custom).
 * ADR-015 Amendment 3 (2026-05-13, Session 61) — scope: cancel + comp + void.
 *   - cancel: `audit_logs.event_type='order.cancelled'` (mevcut, değişmez)
 *   - comp:   `order_items.is_comped=true` DB-direct (audit event YOK)
 *   - void:   `orders.status='void'` DB-direct (future-proof; emit endpoint v5.1)
 *   Domain emit eklenmez; yalnız rapor okuma kapsamı genişler.
 * ADR-021 PR-4b2 — `?format=csv` desteği (compute fn ayrıştırıldı).
 * ADR-015 Amendment 7 (2026-08-10, K6) — ALTI sorgunun (3 özet + 3 detay)
 *   pencere kaynağı TEK: `orders.store_date`. Böylece "özet sayısı = detay
 *   satır sayısı" yapısal invariant olur; eskiden özet `o.created_at`, cancel
 *   detayı `audit_logs.created_at`, comp ise `order_items.updated_at` okuduğu
 *   için "5 iptal var" deyip 4 satır listelemek mümkündü.
 * ADR-015 Amendment 13 (denetim N-55) — tek kalem iptali (`item_void`) ve ödeme
 *   geri alma (`payment_void`) eklendi. Tamamı iptal edilen siparişin kalemleri
 *   `cancel`'da, ikram kalemler `comp`'ta sayılır → tür başına tek kez. Geri
 *   alınan ödeme kayıp değildir (tahsilat yeniden girilir) → toplama katılmaz.
 *   K7 — `occurredAt` GERÇEK olay anını göstermeye devam eder; pencerenin
 *   dışına düşebilir (D'de açılıp D+1'de iptal edilen sipariş).
 */

type AnomalyDetail = {
  type: 'cancel' | 'void' | 'comp' | 'item_void' | 'payment_void' | 'refund' | 'discount';
  orderId: string;
  amountCents: number;
  reason: string | null;
  occurredAt: string;
  actorUserId: string | null;
  /** Only for `discount`: the name kept on the order. */
  actorName: string | null;
};

type AnomaliesData = {
  summary: {
    cancelCount: number;
    voidCount: number;
    compCount: number;
    itemVoidCount: number;
    paymentVoidCount: number;
    refundCount: number;
    refundCents: number;
    discountCount: number;
    discountCents: number;
    totalLossCents: number;
  };
  details: AnomalyDetail[];
  windowStart: string;
  windowEnd: string;
};

function toIsoString(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  return new Date(value as string).toISOString();
}

export function anomaliesRoute(deps: {
  db: Kysely<DB>;
  accessSecret: string;
}): ExpressRouter {
  const router = Router();

  const compute = async (req: Request): Promise<AnomaliesData> => {
    const parsed = AnomaliesQuerySchema.safeParse(req.query);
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

    // Özet ve ayrıntılar tek veritabanı anından okunur (denetim N-163) — yoksa
    // arada yazılan bir iptal özette var, listede yok görünürdü.
    // ADR-041 F3a — orders RLS'li → hepsi withTenant context'inde.
    return withTenant(deps.db, tenantId, async (trx) => {
    // --- SUMMARY ---
    // cancel + void: order-level COUNT + SUM(order_items.total_cents).
    // ADR-041 F3a — orders RLS'li → withTenant context.
    const cancelVoidSummary = await trx
      .selectFrom('orders as o')
      .leftJoin('order_items as oi', (join) =>
        join
          .onRef('oi.order_id', '=', 'o.id')
          .onRef('oi.tenant_id', '=', 'o.tenant_id'),
      )
      .select((eb) => [
        eb.fn
          .count<number>(
            sql<string>`DISTINCT CASE WHEN "o"."status"='cancelled' THEN "o"."id" END`,
          )
          .as('cancel_count'),
        eb.fn
          .count<number>(
            sql<string>`DISTINCT CASE WHEN "o"."status"='void' THEN "o"."id" END`,
          )
          .as('void_count'),
        eb.fn
          .coalesce(
            // Denetim bulgusu R7-AGG-10 (2026-07-11): ikram edilip SONRA iptal/void
            // edilen bir kalem hem burada hem `compSummary`'de sayılıyordu (çift
            // kayıp). `order_items.total_cents` ikram satırlarda da GERÇEK değeri
            // tutar (yalnız fiş render'ında görüntü-amaçlı 0 basılır — DB kolonu
            // sıfırlanmaz); iki kategori mutually-exclusive olmalı: ikram edilen
            // kalemin "kaybı" yalnız comp_loss'ta sayılır. `oi.is_comped IS NOT
            // TRUE` (WHERE değil, CASE İÇİNDE) — WHERE'e taşınsaydı TÜM kalemleri
            // ikram olan bir sipariş cancel/void SAYIMINDAN (COUNT DISTINCT o.id)
            // da düşerdi; sayım o.status'e bağlı kalmalı, yalnız tutar filtrelenir.
            sql<number>`SUM(CASE WHEN "oi"."is_comped" IS NOT TRUE THEN "oi"."total_cents" ELSE 0 END)`,
            sql<number>`0`,
          )
          .as('cancel_void_loss'),
      ])
      .where('o.tenant_id', '=', tenantId)
      .where('o.status', 'in', ['cancelled', 'void'])
      // ADR-015 Amd7 K6 — altı sorgunun ortak pencere kaynağı.
      .where('o.store_date', '>=', storeDateBound(startDate))
      .where('o.store_date', '<=', storeDateBound(endDate))
      .executeTakeFirstOrThrow();

    // comp: item-level COUNT (her ikram item = 1 satır) + SUM(total_cents).
    // Amd7 K6 — pencere `oi.updated_at` DEĞİL `o.store_date`: `updated_at`
    // bump-trigger'lıdır (her satır güncellemesinde ilerler) → ikram anının
    // kanıtı değildir; bugün ikram edilip yarın not eklenen kalem yarına kayardı.
    // ADR-041 F3a — orders innerJoin'i RLS'li → withTenant context.
    const compSummary = await trx
      .selectFrom('order_items as oi')
      .innerJoin('orders as o', (join) =>
        join
          .onRef('o.id', '=', 'oi.order_id')
          .onRef('o.tenant_id', '=', 'oi.tenant_id'),
      )
      .select((eb) => [
        eb.fn.count<number>('oi.id').as('comp_count'),
        eb.fn
          .coalesce(sql<number>`SUM("oi"."total_cents")`, sql<number>`0`)
          .as('comp_loss'),
      ])
      .where('oi.tenant_id', '=', tenantId)
      .where('oi.is_comped', '=', true)
      .where('o.store_date', '>=', storeDateBound(startDate))
      .where('o.store_date', '<=', storeDateBound(endDate))
      .executeTakeFirstOrThrow();

    const cancelCount = Number(cancelVoidSummary.cancel_count);
    const voidCount = Number(cancelVoidSummary.void_count);
    const compCount = Number(compSummary.comp_count);
    const cancelVoidLoss = Number(cancelVoidSummary.cancel_void_loss);
    const compLoss = Number(compSummary.comp_loss);

    // --- DETAILS ---
    // cancel: audit_logs join order_items SUM. Amd7 K6 — pencere artık olay
    // anında (`al.created_at`) değil, iptal edilen SİPARİŞİN iş-gününde;
    // `orders` join'i bunu sağlar (özetle aynı WHERE).
    // ADR-041 F3a — orders innerJoin'i RLS'li → withTenant context.
    const cancelRows = await trx
      .selectFrom('audit_logs as al')
      .innerJoin('orders as o', (join) =>
        join
          .onRef('o.id', '=', 'al.entity_id')
          .onRef('o.tenant_id', '=', 'al.tenant_id'),
      )
      .leftJoin('order_items as oi', (join) =>
        join
          .onRef('oi.order_id', '=', 'al.entity_id')
          .onRef('oi.tenant_id', '=', 'al.tenant_id'),
      )
      .select((eb) => [
        'al.entity_id as order_id',
        'al.created_at as occurred_at',
        'al.actor_user_id',
        sql<string | null>`"al"."payload"->>'reason'`.as('reason'),
        // R7-AGG-10 — ikram edilen kalem tutarı burada SAYILMAZ (comp_rows'ta
        // ayrı sayılır); sipariş yine görünür, yalnız ikram-satırlarının tutarı 0.
        eb.fn
          .coalesce(
            sql<number>`SUM(CASE WHEN "oi"."is_comped" IS NOT TRUE THEN "oi"."total_cents" ELSE 0 END)`,
            sql<number>`0`,
          )
          .as('amount_cents'),
      ])
      .where('al.tenant_id', '=', tenantId)
      .where('al.event_type', '=', 'order.cancelled')
      .where('o.store_date', '>=', storeDateBound(startDate))
      .where('o.store_date', '<=', storeDateBound(endDate))
      .where('al.entity_id', 'is not', null)
      .groupBy([
        'al.entity_id',
        'al.created_at',
        'al.actor_user_id',
        sql`"al"."payload"->>'reason'`,
      ])
      .execute();

    // void: orders.status='void' DB-direct (future-proof; bugün 0 satır).
    // ADR-041 F3a — orders RLS'li → withTenant context.
    const voidRows = await trx
      .selectFrom('orders as o')
      .leftJoin('order_items as oi', (join) =>
        join
          .onRef('oi.order_id', '=', 'o.id')
          .onRef('oi.tenant_id', '=', 'o.tenant_id'),
      )
      .select((eb) => [
        'o.id as order_id',
        'o.updated_at as occurred_at',
        // R7-AGG-10 — cancelRows ile aynı ayrım (ikram tutarı comp_rows'ta).
        eb.fn
          .coalesce(
            sql<number>`SUM(CASE WHEN "oi"."is_comped" IS NOT TRUE THEN "oi"."total_cents" ELSE 0 END)`,
            sql<number>`0`,
          )
          .as('amount_cents'),
      ])
      .where('o.tenant_id', '=', tenantId)
      .where('o.status', '=', 'void')
      .where('o.store_date', '>=', storeDateBound(startDate))
      .where('o.store_date', '<=', storeDateBound(endDate))
      .groupBy(['o.id', 'o.updated_at'])
      .execute();

    // comp: order_items.is_comped=true DB-direct (item-level granularity).
    // Amd7 K6 — `compSummary` ile AYNI pencere/join → sayılar zorunlu eşit.
    // K7 — `occurredAt` yine `oi.updated_at` (görüntü gerçeği).
    // ADR-041 F3a — orders innerJoin'i RLS'li → withTenant context.
    const compRows = await trx
      .selectFrom('order_items as oi')
      .innerJoin('orders as o', (join) =>
        join
          .onRef('o.id', '=', 'oi.order_id')
          .onRef('o.tenant_id', '=', 'oi.tenant_id'),
      )
      .select([
        'oi.order_id as order_id',
        'oi.updated_at as occurred_at',
        'oi.total_cents as amount_cents',
      ])
      .where('oi.tenant_id', '=', tenantId)
      .where('oi.is_comped', '=', true)
      .where('o.store_date', '>=', storeDateBound(startDate))
      .where('o.store_date', '<=', storeDateBound(endDate))
      .execute();

    // Amd13 — tek kalem iptali: denetim olayı `order_item.voided` (entity = kalem).
    const itemVoidRows = await trx
        .selectFrom('audit_logs as al')
        .innerJoin('order_items as oi', (join) =>
          join
            .onRef('oi.id', '=', 'al.entity_id')
            .onRef('oi.tenant_id', '=', 'al.tenant_id'),
        )
        .innerJoin('orders as o', (join) =>
          join
            .onRef('o.id', '=', 'oi.order_id')
            .onRef('o.tenant_id', '=', 'oi.tenant_id'),
        )
        .select([
          'oi.order_id as order_id',
          'oi.product_name as product_name',
          'oi.total_cents as amount_cents',
          'al.created_at as occurred_at',
          'al.actor_user_id as actor_user_id',
        ])
        .where('al.tenant_id', '=', tenantId)
        .where('al.event_type', '=', 'order_item.voided')
        .where('oi.is_comped', '=', false)
        .where('o.status', 'not in', ['cancelled', 'void'])
        .where('o.store_date', '>=', storeDateBound(startDate))
        .where('o.store_date', '<=', storeDateBound(endDate))
        .execute();

    const paymentVoidRows = await trx
        .selectFrom('payments as p')
        .innerJoin('orders as o', (join) =>
          join
            .onRef('o.id', '=', 'p.order_id')
            .onRef('o.tenant_id', '=', 'p.tenant_id'),
        )
        .select([
          'p.order_id as order_id',
          'p.amount_cents as amount_cents',
          'p.voided_at as occurred_at',
          'p.voided_by_user_id as actor_user_id',
        ])
        .where('p.tenant_id', '=', tenantId)
        .where('p.voided_at', 'is not', null)
        .where('o.store_date', '>=', storeDateBound(startDate))
        .where('o.store_date', '<=', storeDateBound(endDate))
        .execute();

    // ADR-063 K8 — refunds by the day they were MADE. Like a taken-back payment
    // they are listed but not added to `totalLossCents` (Amd13 K3).
    const refundRows = await trx
      .selectFrom('refunds as r')
      .innerJoin('payments as p', (join) =>
        join.onRef('p.id', '=', 'r.payment_id').onRef('p.tenant_id', '=', 'r.tenant_id'),
      )
      .select([
        'p.order_id as order_id',
        'r.amount_cents as amount_cents',
        'r.reason_code as reason_code',
        'r.created_at as occurred_at',
        'r.created_by_user_id as actor_user_id',
      ])
      .where('r.tenant_id', '=', tenantId)
      .where('r.store_date', '>=', storeDateBound(startDate))
      .where('r.store_date', '<=', storeDateBound(endDate))
      .execute();
    const refundDetails: AnomalyDetail[] = refundRows.map((r) => ({
      type: 'refund',
      orderId: r.order_id,
      amountCents: r.amount_cents,
      reason: r.reason_code,
      occurredAt: toIsoString(r.occurred_at),
      actorUserId: r.actor_user_id,
      actorName: null,
    }));

    // ADR-064 K8 — discounts on paid bills: the same orders `today-revenue` counts, so
    // the sums agree. Not a loss: giving a discount is a decision, not a mistake.
    const discountRows = await trx
      .selectFrom('orders')
      .select(['id', 'discount_cents', 'discounted_at', 'discount_by_user_id', 'discount_by_name'])
      .where('tenant_id', '=', tenantId)
      .where('status', '=', 'paid')
      .where('discount_cents', '>', 0)
      .where('store_date', '>=', storeDateBound(startDate))
      .where('store_date', '<=', storeDateBound(endDate))
      .execute();
    const discountDetails: AnomalyDetail[] = discountRows.map((r) => ({
      type: 'discount',
      orderId: r.id,
      amountCents: r.discount_cents,
      reason: null,
      occurredAt: toIsoString(r.discounted_at),
      actorUserId: r.discount_by_user_id,
      actorName: r.discount_by_name,
    }));

    const itemVoidDetails: AnomalyDetail[] = itemVoidRows.map((r) => ({
      type: 'item_void',
      orderId: r.order_id,
      amountCents: Number(r.amount_cents),
      reason: r.product_name,
      occurredAt: toIsoString(r.occurred_at),
      actorUserId: r.actor_user_id,
      actorName: null,
    }));
    const paymentVoidDetails: AnomalyDetail[] = paymentVoidRows.map((r) => ({
      type: 'payment_void',
      orderId: r.order_id,
      amountCents: Number(r.amount_cents),
      reason: null,
      occurredAt: toIsoString(r.occurred_at),
      actorUserId: r.actor_user_id,
      actorName: null,
    }));
    const totalLossCents =
      cancelVoidLoss +
      compLoss +
      itemVoidDetails.reduce((sum, d) => sum + d.amountCents, 0);

    const cancelDetails: AnomalyDetail[] = cancelRows.map((r) => ({
      type: 'cancel',
      orderId: r.order_id as string,
      amountCents: Number(r.amount_cents),
      reason: r.reason ?? null,
      occurredAt: toIsoString(r.occurred_at),
      actorUserId: r.actor_user_id,
      actorName: null,
    }));

    const voidDetails: AnomalyDetail[] = voidRows.map((r) => ({
      type: 'void',
      orderId: r.order_id,
      amountCents: Number(r.amount_cents),
      reason: null,
      occurredAt: toIsoString(r.occurred_at),
      actorUserId: null,
      actorName: null,
    }));

    const compDetails: AnomalyDetail[] = compRows.map((r) => ({
      type: 'comp',
      orderId: r.order_id,
      amountCents: Number(r.amount_cents),
      reason: null,
      occurredAt: toIsoString(r.occurred_at),
      actorUserId: null,
      actorName: null,
    }));

    const details = [
      ...cancelDetails,
      ...voidDetails,
      ...compDetails,
      ...itemVoidDetails,
      ...paymentVoidDetails,
      ...refundDetails,
      ...discountDetails,
    ].sort(
      (a, b) =>
        new Date(b.occurredAt).getTime() - new Date(a.occurredAt).getTime(),
    );

    return parseResponse(AnomaliesResponseSchema, {
      summary: {
        cancelCount,
        voidCount,
        compCount,
        itemVoidCount: itemVoidDetails.length,
        paymentVoidCount: paymentVoidDetails.length,
        refundCount: refundDetails.length,
        refundCents: refundDetails.reduce((sum, d) => sum + d.amountCents, 0),
        discountCount: discountDetails.length,
        discountCents: discountDetails.reduce((sum, d) => sum + d.amountCents, 0),
        totalLossCents,
      },
      details,
      windowStart: startUtc.toISOString(),
      windowEnd: endUtc.toISOString(),
    });
    }, { consistentRead: true });
  };

  const csvSpec: CsvSpec<AnomaliesData> = {
    reportName: 'anomalies',
    toCsv: (data) => ({
      headers: [
        'type',
        'order_id',
        'amount_cents',
        'reason',
        'occurred_at',
        'actor_user_id',
        'window_start',
        'window_end',
        'actor_name',
      ],
      rows: data.details.map((d) => ({
        type: d.type,
        order_id: d.orderId,
        amount_cents: d.amountCents,
        reason: d.reason,
        occurred_at: d.occurredAt,
        actor_user_id: d.actorUserId,
        window_start: data.windowStart,
        window_end: data.windowEnd,
        actor_name: d.actorName,
      })),
    }),
  };

  router.get(
    '/anomalies',
    authenticate(deps.accessSecret),
    authorize(['admin', 'cashier']),
    withCsvFormat(csvSpec, compute, {
      db: deps.db,
      getTenantInfo: (tid) => getTenantInfo(deps.db, tid),
    }),
  );

  return router;
}
