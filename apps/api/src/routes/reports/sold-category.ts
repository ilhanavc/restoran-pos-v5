import { sql } from 'kysely';

/**
 * ADR-015 Amendment 12 — id of the category an order item was sold in.
 *
 * The category carrying the item's snapshot name wins (a live one first, then
 * the latest deleted one). When no category has that name any more it was
 * renamed, so the product's current category is the same category.
 *
 * Expects the aliases `oi` (order_items) and `p` (products, LEFT JOINed
 * without a `deleted_at` filter) in the surrounding query.
 */
export const soldCategoryId = sql<string | null>`COALESCE(
  (SELECT sc.id FROM categories sc
    WHERE sc.tenant_id = oi.tenant_id
      AND lower(sc.name) = lower(oi.category_name_snapshot)
    ORDER BY (sc.deleted_at IS NULL) DESC, sc.deleted_at DESC
    LIMIT 1),
  p.category_id
)`;
