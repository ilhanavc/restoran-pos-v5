import { sql, type Transaction } from 'kysely';
import { RepositoryError } from '../errors.js';
import type { DB } from '../generated.js';
import { emptyPlatformContactTx } from './platform-sync.js';

/** ADR-067 K9, K10 (PR-8) — which product of ours a platform product is, and forgetting one guest early. */

export interface PlatformProductRow {
  externalProductId: string;
  name: string | null;
  quantity: number;
  link: { productId: string; productName: string; variantId: string | null; variantName: string | null } | null;
}

const MAX_PRODUCTS = 500;

/**
 * What was ordered from this shop in the last 30 days, most ordered first, and every link. A
 * link to a deleted product or portion counts as none: the order is written that way too.
 */
export async function listPlatformProducts(trx: Transaction<DB>, tenantId: string, connectionId: string): Promise<PlatformProductRow[]> {
  const { rows } = await sql<{
    external_id: string; name: string | null; qty: string; product_id: string | null; product_name: string | null; variant_id: string | null; variant_name: string | null;
  }>`
    WITH seen AS (
      SELECT l.line->>'externalProductId' AS external_id, (array_agg(l.line->>'name' ORDER BY o.created_at DESC))[1] AS name, sum((l.line->>'quantity')::int) AS qty
        FROM platform_orders o CROSS JOIN LATERAL jsonb_array_elements(o.items) AS l(line)
       WHERE o.tenant_id = ${tenantId}::uuid AND o.connection_id = ${connectionId}::uuid AND o.created_at > now() - interval '30 days'
         AND l.line->>'kind' = 'food' AND char_length(l.line->>'externalProductId') BETWEEN 1 AND 255
       GROUP BY 1
    ), linked AS (
      SELECT k.external_product_id AS external_id, p.id AS product_id, p.name AS product_name, v.id AS variant_id, v.name AS variant_name
        FROM platform_product_links k
        JOIN products p ON p.id = k.product_id AND p.tenant_id = k.tenant_id AND p.deleted_at IS NULL
        LEFT JOIN product_variants v ON v.id = k.variant_id AND v.tenant_id = k.tenant_id AND v.deleted_at IS NULL
       WHERE k.tenant_id = ${tenantId}::uuid AND k.connection_id = ${connectionId}::uuid AND (k.variant_id IS NULL OR v.id IS NOT NULL)
    )
    SELECT coalesce(s.external_id, l.external_id) AS external_id, s.name, coalesce(s.qty, 0) AS qty, l.product_id, l.product_name, l.variant_id, l.variant_name
      FROM seen s FULL JOIN linked l ON l.external_id = s.external_id
     ORDER BY coalesce(s.qty, 0) DESC, coalesce(s.name, l.product_name), 1
     LIMIT ${MAX_PRODUCTS}`.execute(trx);
  return rows.map((r) => ({
    externalProductId: r.external_id,
    name: r.name,
    quantity: Number(r.qty),
    link:
      r.product_id === null || r.product_name === null
        ? null
        : { productId: r.product_id, productName: r.product_name, variantId: r.variant_id, variantName: r.variant_name },
  }));
}

/** From the next acceptance on. `false` = there was nothing to change. */
export async function setPlatformProductLinkTx(
  trx: Transaction<DB>,
  o: { tenantId: string; connectionId: string; externalProductId: string; link: { productId: string; variantId: string | null } | null },
): Promise<boolean> {
  if (o.link === null) {
    const gone = await trx
      .deleteFrom('platform_product_links')
      .where('tenant_id', '=', o.tenantId)
      .where('connection_id', '=', o.connectionId)
      .where('external_product_id', '=', o.externalProductId)
      .executeTakeFirst();
    return gone.numDeletedRows > 0n;
  }
  const { productId, variantId } = o.link;
  const variants = await trx
    .selectFrom('products as p')
    .leftJoin('product_variants as v', (j) => j.onRef('v.product_id', '=', 'p.id').onRef('v.tenant_id', '=', 'p.tenant_id').on('v.deleted_at', 'is', null))
    .select(['p.id', 'v.id as variant_id'])
    .where('p.tenant_id', '=', o.tenantId)
    .where('p.id', '=', productId)
    .where('p.deleted_at', 'is', null)
    .execute();
  // The foreign keys know the business, not that the portion belongs to this product.
  if (variants.length === 0 || (variantId !== null && !variants.some((v) => v.variant_id === variantId))) {
    throw new RepositoryError('not_found', 'DELIVERY_PRODUCT_NOT_FOUND');
  }
  const written = await trx
    .insertInto('platform_product_links')
    .values({ tenant_id: o.tenantId, connection_id: o.connectionId, external_product_id: o.externalProductId, product_id: productId, variant_id: variantId })
    .onConflict((oc) =>
      oc
        .columns(['connection_id', 'external_product_id'])
        .doUpdateSet({ product_id: productId, variant_id: variantId })
        .where((eb) => eb.or([
          eb('platform_product_links.product_id', '!=', productId),
          eb('platform_product_links.variant_id', 'is distinct from', variantId),
        ])),
    )
    .returning('id')
    .executeTakeFirst();
  return written !== undefined;
}

export interface PlatformContactRow {
  id: string;
  platform: string;
  externalCode: string;
  placedAt: Date;
  saleTotalCents: number;
  customerName: string | null;
  isOpen: boolean;
}

const OVER = sql<boolean>`(po.status IN ('rejected', 'expired', 'cancelled') OR (po.status = 'accepted' AND coalesce(b.status, 'paid') <> 'open'))`;

/** Orders whose code is, or begins with, what the guest read out; emptied ones are no longer listed. */
export async function findPlatformContacts(trx: Transaction<DB>, tenantId: string, code: string): Promise<PlatformContactRow[]> {
  const wanted = code.toLowerCase();
  const rows = await trx
    .selectFrom('platform_orders as po')
    .innerJoin('platform_connections as c', (j) => j.onRef('c.id', '=', 'po.connection_id').onRef('c.tenant_id', '=', 'po.tenant_id'))
    .leftJoin('orders as b', (j) => j.onRef('b.platform_order_id', '=', 'po.id').onRef('b.tenant_id', '=', 'po.tenant_id'))
    .select(['po.id', 'c.platform', 'po.external_code', 'po.placed_at', 'po.sale_total_cents', 'po.customer_name', OVER.as('is_over')])
    .where('po.tenant_id', '=', tenantId)
    .where('po.contact_purged_at', 'is', null)
    .where((eb) => eb.or([
      eb(sql`lower(po.external_code)`, '=', wanted),
      // "42 (n0s1-w0k1)": the short code, or the long one alone.
      eb(sql`split_part(lower(po.external_code), ' ', 1)`, '=', wanted),
      eb(sql`btrim(split_part(lower(po.external_code), ' ', 2), '()')`, '=', wanted),
    ]))
    .orderBy('po.placed_at', 'desc')
    .limit(20)
    .execute();
  return rows.map((r) => ({
    id: r.id, platform: r.platform, externalCode: r.external_code, placedAt: r.placed_at, saleTotalCents: r.sale_total_cents, customerName: r.customer_name, isOpen: !r.is_over,
  }));
}

/**
 * K9 — one guest wants to be forgotten before the 30 days are over. The slips go with it, those
 * that still wait included: they hold the same name and address, and the order is over. `null` =
 * it had been emptied before.
 */
export async function erasePlatformContactTx(trx: Transaction<DB>, tenantId: string, platformOrderId: string): Promise<{ platform: string } | null> {
  const row = await trx
    .selectFrom('platform_orders as po')
    .innerJoin('platform_connections as c', (j) => j.onRef('c.id', '=', 'po.connection_id').onRef('c.tenant_id', '=', 'po.tenant_id'))
    .select(['c.platform', 'po.contact_purged_at', 'po.status'])
    .where('po.tenant_id', '=', tenantId)
    .where('po.id', '=', platformOrderId)
    .forNoKeyUpdate('po')
    .executeTakeFirst();
  if (row === undefined) throw new RepositoryError('not_found', 'PLATFORM_ORDER_NOT_FOUND');
  if (row.contact_purged_at !== null) return null;
  // Read AFTER the lock: the bill may have been opened while this waited for it.
  const bill = await trx
    .selectFrom('orders')
    .select(['id', 'status'])
    .where('tenant_id', '=', tenantId)
    .where('platform_order_id', '=', platformOrderId)
    .executeTakeFirst();
  if (!['accepted', 'rejected', 'expired', 'cancelled'].includes(row.status) || bill?.status === 'open') {
    throw new RepositoryError('check', 'PLATFORM_ORDER_STILL_OPEN');
  }
  if (bill !== undefined) {
    // Locked first: a printer may be taking one of them at this very moment.
    const slips = await trx
      .selectFrom('print_jobs')
      .select(['id', 'status'])
      .where('tenant_id', '=', tenantId)
      .where(sql`payload->'meta'->>'orderId'`, '=', bill.id)
      .orderBy('id')
      .forUpdate()
      .execute();
    // Its agent is about to report on it.
    if (slips.some((s) => s.status === 'printing')) throw new RepositoryError('check', 'PLATFORM_SLIP_PRINTING');
    if (slips.length > 0) await trx.deleteFrom('print_jobs').where('id', 'in', slips.map((s) => s.id)).execute();
  }
  await emptyPlatformContactTx(trx, tenantId, platformOrderId);
  return { platform: row.platform };
}
