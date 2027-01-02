import { sql, type Kysely, type Transaction } from 'kysely';
import type { DB } from '../generated.js';
import type { DeliveryConnectionRef } from './platform-orders.js';

/** ADR-067 Amd11 — products we closed on the platform, and a break of the whole shop. */

export interface ClosedProduct {
  externalProductId: string;
  /** `null` = until somebody opens it. */
  reopenAt: Date | null;
}

/** Runs before any tenant context exists: the function of mig 102 returns two ids. */
export async function listShopsWithProductsToReopen(db: Kysely<DB>): Promise<DeliveryConnectionRef[]> {
  const { rows } = await sql<{ tenant_id: string; connection_id: string }>`SELECT tenant_id, connection_id FROM delivery_products_to_reopen()`.execute(db);
  return rows.map((r) => ({ tenantId: r.tenant_id, connectionId: r.connection_id }));
}

export async function listClosedProducts(trx: Transaction<DB>, ref: DeliveryConnectionRef): Promise<ClosedProduct[]> {
  const rows = await trx
    .selectFrom('platform_closed_products')
    .select(['external_product_id', 'reopen_at'])
    .where('tenant_id', '=', ref.tenantId)
    .where('connection_id', '=', ref.connectionId)
    .execute();
  return rows.map((r) => ({ externalProductId: r.external_product_id, reopenAt: r.reopen_at }));
}

/** Written before the platform is asked: whoever finds the row knows that it may be closed by us. */
export async function putClosedProductTx(
  trx: Transaction<DB>,
  o: DeliveryConnectionRef & ClosedProduct & { closedByUserId: string },
): Promise<void> {
  const values = { reopen_at: o.reopenAt, closed_by_user_id: o.closedByUserId };
  await trx
    .insertInto('platform_closed_products')
    .values({ tenant_id: o.tenantId, connection_id: o.connectionId, external_product_id: o.externalProductId, ...values })
    .onConflict((oc) => oc.columns(['connection_id', 'external_product_id']).doUpdateSet(values))
    .execute();
}

export async function dropClosedProductTx(trx: Transaction<DB>, ref: DeliveryConnectionRef, externalProductId: string): Promise<boolean> {
  const { numDeletedRows } = await trx
    .deleteFrom('platform_closed_products')
    .where('tenant_id', '=', ref.tenantId)
    .where('connection_id', '=', ref.connectionId)
    .where('external_product_id', '=', externalProductId)
    .executeTakeFirst();
  return numDeletedRows > 0n;
}

export async function setShopPauseTx(trx: Transaction<DB>, ref: DeliveryConnectionRef, until: Date): Promise<void> {
  await trx
    .updateTable('platform_connections')
    .set({ shop_paused_until: until })
    .where('tenant_id', '=', ref.tenantId)
    .where('id', '=', ref.connectionId)
    .execute();
}
