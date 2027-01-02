import { sql, type Kysely, type Transaction } from 'kysely';
import type { DB } from '../generated.js';
import type { DeliveryConnectionRef } from './platform-orders.js';

/** ADR-067 Amd10 — a shop that nobody can reach is closed on the platform, by us and only by us. */

/** Seen in the last minute, for the kitchen AND for the counter: what K14 calls "a printer is there". */
export async function arePrintersOnline(trx: Transaction<DB>, tenantId: string): Promise<boolean> {
  const seen = await trx
    .selectFrom('agents')
    .select('declared_kinds')
    .where('tenant_id', '=', tenantId)
    .where('revoked_at', 'is', null)
    .where('last_seen_at', '>', sql<Date>`now() - interval '60 seconds'`)
    .execute();
  // An agent that declares nothing prints everything (ADR-032 Amd2 K2).
  const prints = (kind: string): boolean => seen.some((a) => a.declared_kinds === null || a.declared_kinds.includes(kind));
  return prints('kitchen') && prints('bill');
}

/** Runs before any tenant context exists: the function of mig 101 returns two ids. */
export async function listShopsToWatch(db: Kysely<DB>): Promise<DeliveryConnectionRef[]> {
  const { rows } = await sql<{ tenant_id: string; connection_id: string }>`SELECT tenant_id, connection_id FROM delivery_shops_to_watch()`.execute(db);
  return rows.map((r) => ({ tenantId: r.tenant_id, connectionId: r.connection_id }));
}

export type ShopClosing = 'closing' | 'closed';
export interface WatchedShop {
  /** The switch is on and the shop takes orders here: it may be closed. */
  isGuarded: boolean;
  closing: ShopClosing | null;
  closingSince: Date | null;
  /** Amd11 — a break until then; in the past = it is over. `null` as well while the shop takes no orders here. */
  pausedUntil: Date | null;
  printersOnline: boolean;
}

export async function readWatchedShop(trx: Transaction<DB>, ref: DeliveryConnectionRef): Promise<WatchedShop | null> {
  const row = await trx
    .selectFrom('platform_connections')
    .select(['status', 'close_when_offline', 'shop_closing', 'shop_closing_since', 'shop_paused_until'])
    .where('tenant_id', '=', ref.tenantId)
    .where('id', '=', ref.connectionId)
    .executeTakeFirst();
  if (row === undefined) return null;
  return {
    isGuarded: row.close_when_offline && row.status === 'active',
    closing: row.shop_closing as ShopClosing | null,
    closingSince: row.shop_closing_since,
    pausedUntil: row.status === 'active' ? row.shop_paused_until : null,
    printersOnline: await arePrintersOnline(trx, ref.tenantId),
  };
}

/**
 * One step of our own mark, and only from where the caller saw it. `false` = it was not there any
 * more, so the caller writes no audit row either. The reason is looked at again for the first
 * step: the switch may just have been turned off, or the break ended.
 */
export async function moveShopClosingTx(
  trx: Transaction<DB>,
  ref: DeliveryConnectionRef,
  from: ShopClosing | null,
  to: ShopClosing | null,
  now: Date,
): Promise<boolean> {
  let query = trx
    .updateTable('platform_connections')
    .set({
      shop_closing: to,
      ...(to === null ? { shop_closing_since: null } : from === null ? { shop_closing_since: sql<Date>`now()` } : {}),
    })
    .where('tenant_id', '=', ref.tenantId)
    .where('id', '=', ref.connectionId)
    .where(sql<boolean>`shop_closing IS NOT DISTINCT FROM ${from}`);
  if (from === null) {
    query = query.where('status', '=', 'active').where((eb) => eb.or([eb('close_when_offline', '=', true), eb('shop_paused_until', '>', now)]));
  }
  const { numUpdatedRows } = await query.executeTakeFirst();
  return numUpdatedRows > 0n;
}
