import { sql, type Kysely, type RawBuilder, type Transaction } from 'kysely';
import type { DB } from '../generated.js';
import type { DeliveryConnectionRef, DeliveryPlatform } from './platform-orders.js';

/** ADR-067 K7, K9 — what no webhook told us about, and what must not be kept. */

/** Runs before any tenant context exists: the function of mig 098 marks and returns two ids. */
export async function claimDeliveryPolls(db: Kysely<DB>, platforms: readonly DeliveryPlatform[]): Promise<DeliveryConnectionRef[]> {
  if (platforms.length === 0) return [];
  const { rows } = await sql<{ tenant_id: string; connection_id: string }>`
    SELECT tenant_id, connection_id FROM delivery_poll_claim(${[...platforms]}::text[])`.execute(db);
  return rows.map((r) => ({ tenantId: r.tenant_id, connectionId: r.connection_id }));
}

export async function readDeliverySync(trx: Transaction<DB>, ref: DeliveryConnectionRef): Promise<{ syncedAt: Date | null; onSince: Date | null }> {
  const row = await trx
    .selectFrom('platform_connections')
    .select(['synced_at', 'on_since', 'verified_at'])
    .where('tenant_id', '=', ref.tenantId)
    .where('id', '=', ref.connectionId)
    .executeTakeFirst();
  return { syncedAt: row?.synced_at ?? null, onSince: row?.on_since ?? row?.verified_at ?? null };
}

export async function markDeliverySynced(trx: Transaction<DB>, ref: DeliveryConnectionRef, at: Date): Promise<void> {
  await trx
    .updateTable('platform_connections')
    .set({ synced_at: at })
    .where('tenant_id', '=', ref.tenantId)
    .where('id', '=', ref.connectionId)
    .execute();
}

export interface CancelledItem {
  name: string;
  quantity: number;
}
/** Written only by `noteCancelledItemsTx`. */
export const asCancelledItems = (stored: unknown): CancelledItem[] => (stored ?? []) as CancelledItem[];

/** Where an order stands here, as far as the platform's own status can differ from it. */
export interface KnownPlatformOrder {
  id: string;
  status: string;
  deliveryMode: string;
  cancelRequested: boolean;
  /** `null` = no bill, or one that is closed. */
  openStage: string | null;
  /** What the guest ordered, as it was when the order came. */
  items: unknown;
  cancelledItems: readonly CancelledItem[];
}

export async function readKnownPlatformOrders(
  trx: Transaction<DB>,
  ref: DeliveryConnectionRef,
  externalIds: readonly string[],
): Promise<Map<string, KnownPlatformOrder>> {
  if (externalIds.length === 0) return new Map();
  const rows = await trx
    .selectFrom('platform_orders as po')
    .leftJoin('orders as b', (j) => j.onRef('b.platform_order_id', '=', 'po.id').onRef('b.tenant_id', '=', 'po.tenant_id').on('b.status', '=', 'open'))
    .select(['po.id', 'po.external_id', 'po.status', 'po.delivery_mode', 'po.cancel_requested_at', 'po.items', 'po.cancelled_items', 'b.takeaway_stage'])
    .where('po.tenant_id', '=', ref.tenantId)
    .where('po.connection_id', '=', ref.connectionId)
    .where('po.external_id', 'in', [...externalIds])
    .execute();
  return new Map(
    rows.map((r) => [
      r.external_id,
      {
        id: r.id, status: r.status, deliveryMode: r.delivery_mode, cancelRequested: r.cancel_requested_at !== null, openStage: r.takeaway_stage,
        items: r.items, cancelledItems: asCancelledItems(r.cancelled_items),
      },
    ]),
  );
}

/**
 * Amd8 — for the warning at the counter; the bill and the amounts stay as they are. Written only
 * over what the caller compared with: a look and a webhook at the same time must not put an older
 * count over a newer one. `false` = somebody was faster; the next look compares again.
 */
export async function noteCancelledItemsTx(
  trx: Transaction<DB>,
  o: { tenantId: string; id: string; items: readonly CancelledItem[]; before: readonly CancelledItem[] },
): Promise<boolean> {
  const { tenantId, id } = o;
  const stored = JSON.stringify(o.items);
  const before = o.before.length === 0 ? null : JSON.stringify(o.before);
  const { numUpdatedRows } = await trx
    .updateTable('platform_orders')
    .set({ cancelled_items: stored })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', id)
    .where('status', '=', 'accepted')
    .where(sql<boolean>`cancelled_items IS NOT DISTINCT FROM ${before}::jsonb`)
    .executeTakeFirst();
  return numUpdatedRows > 0n;
}

/**
 * Of these orders, the ones whose cancellation the platform's report did not confirm in the
 * last hour. Its list and its report can disagree for a day; asking every five minutes would
 * keep the order locked. A webhook still asks at once.
 */
export async function recentlyUnconfirmedCancels(trx: Transaction<DB>, tenantId: string, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await trx
    .selectFrom('platform_outbox')
    .select('platform_order_id')
    .where('tenant_id', '=', tenantId)
    .where('platform_order_id', 'in', [...ids])
    .where('kind', '=', 'verify_cancel')
    .where('status', '=', 'failed')
    .where('updated_at', '>', sql<Date>`now() - interval '1 hour'`)
    .execute();
  return new Set(rows.map((r) => r.platform_order_id));
}

// === Personal data (K9) ===

/**
 * Everything the customer wrote or is, the notes beside the products included. The addresses
 * for our answers go too: they carry the number of the order. Amounts and products stay.
 */
const EMPTIED: RawBuilder<unknown> = sql`
  customer_name = NULL, customer_phone = NULL, delivery_address = NULL, delivery_directions = NULL, customer_note = NULL,
  callback_urls = NULL, contact_purged_at = now(),
  items = coalesce((SELECT jsonb_agg(CASE WHEN l.line ? 'note' THEN l.line || '{"note": null}'::jsonb ELSE l.line END ORDER BY l.n)
                      FROM jsonb_array_elements(items) WITH ORDINALITY AS l(line, n)), '[]'::jsonb)`;

/** One batch for the nightly job (role `cron_purger`); returns how many orders it emptied. */
export async function purgePlatformContacts(db: Kysely<DB>, o: { tenantId: string; before: string; limit: number }): Promise<number> {
  const { rows } = await sql<{ id: string }>`
    UPDATE platform_orders SET ${EMPTIED}
     WHERE id IN (SELECT id FROM platform_orders
                   WHERE tenant_id = ${o.tenantId}::uuid AND contact_purged_at IS NULL AND created_at < ${o.before}::timestamptz
                   LIMIT ${o.limit})
       AND contact_purged_at IS NULL
    RETURNING id`.execute(db);
  return rows.length;
}

/** The same for one order (PR-8), under row security. */
export async function emptyPlatformContactTx(trx: Transaction<DB>, tenantId: string, platformOrderId: string): Promise<void> {
  await sql`
    UPDATE platform_orders SET ${EMPTIED}
     WHERE tenant_id = ${tenantId}::uuid AND id = ${platformOrderId}::uuid AND contact_purged_at IS NULL`.execute(trx);
}
