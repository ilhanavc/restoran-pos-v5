import { sql, type Kysely, type Transaction } from 'kysely';
import type { DB } from '../generated.js';
import { queueOutboxTx } from './platform-decisions.js';

/** ADR-067 — orders of the delivery platforms, up to the moment somebody decides on them. */
export type DeliveryPlatform = 'yemeksepeti' | 'trendyol_go';

export interface DeliveryConnectionRef {
  tenantId: string;
  connectionId: string;
}

export interface DeliveryConnection extends DeliveryConnectionRef {
  platform: string;
  status: string;
  externalSupplierId: string | null;
  externalVendorId: string;
  credentialsSealed: string | null;
  credentialsKeyVersion: number | null;
}

export interface PlatformOrderInsert {
  tenantId: string;
  connectionId: string;
  externalId: string;
  externalCode: string;
  isTest: boolean;
  deliveryMode: string;
  placedAt: Date;
  expiresAt: Date | null;
  requestedFor: Date | null;
  saleTotalCents: number;
  vendorDiscountCents: number;
  platformDiscountCents: number;
  collectCents: number;
  collectExtraCents: number;
  platformDueCents: number;
  collectType: 'cash' | 'card' | null;
  paymentLabel: string | null;
  flags: string[];
  /** `DeliveryOrderLine[]`; a customer's text sits under the key `note` only (K9). */
  items: readonly unknown[];
  contact: { name: string | null; phone: string | null; address: string | null; directions: string | null; note: string | null };
  callbackUrls: Readonly<Record<string, string>> | null;
  /** Set when there was nothing left to decide the first time we saw it (K1, Amd1 item 4). */
  closed: { status: 'cancelled' | 'expired'; reasonCode: string } | null;
}

type Lookup =
  | { platform: 'yemeksepeti'; connectionId: string }
  | { platform: 'trendyol_go'; supplierId: string; vendorId: string }
  | { platform: 'trendyol_go'; externalId: string };

/**
 * Runs before any tenant context exists: the functions of mig 094 return two ids. More
 * than one row cannot be told apart → nothing, never a guess.
 */
export async function findDeliveryConnection(db: Kysely<DB>, by: Lookup): Promise<DeliveryConnectionRef | null> {
  const query =
    'externalId' in by
      ? sql<{ tenant_id: string; connection_id: string }>`SELECT tenant_id, connection_id FROM delivery_order_lookup(${by.platform}, ${by.externalId})`
      : 'connectionId' in by
        ? sql<{ tenant_id: string; connection_id: string }>`SELECT tenant_id, connection_id FROM delivery_connection_lookup(${by.platform}, ${by.connectionId}::uuid, NULL, NULL)`
        : sql<{ tenant_id: string; connection_id: string }>`SELECT tenant_id, connection_id FROM delivery_connection_lookup(${by.platform}, NULL, ${by.supplierId}, ${by.vendorId})`;
  const { rows } = await query.execute(db);
  const row = rows[0];
  return rows.length === 1 && row !== undefined ? { tenantId: row.tenant_id, connectionId: row.connection_id } : null;
}

export async function readDeliveryConnection(
  trx: Transaction<DB>,
  ref: DeliveryConnectionRef,
): Promise<DeliveryConnection | null> {
  const row = await trx
    .selectFrom('platform_connections')
    .select(['platform', 'status', 'external_supplier_id', 'external_vendor_id', 'credentials_sealed', 'credentials_key_version'])
    .where('tenant_id', '=', ref.tenantId)
    .where('id', '=', ref.connectionId)
    .executeTakeFirst();
  if (row === undefined) return null;
  return {
    ...ref,
    platform: row.platform,
    status: row.status,
    externalSupplierId: row.external_supplier_id,
    externalVendorId: row.external_vendor_id,
    credentialsSealed: row.credentials_sealed,
    credentialsKeyVersion: row.credentials_key_version,
  };
}

/** K6.6 — the platforms repeat themselves: the second delivery finds the first row. */
export async function insertPlatformOrder(
  trx: Transaction<DB>,
  o: PlatformOrderInsert,
): Promise<{ id: string; created: boolean }> {
  const inserted = await trx
    .insertInto('platform_orders')
    .values({
      tenant_id: o.tenantId,
      connection_id: o.connectionId,
      external_id: o.externalId,
      external_code: o.externalCode,
      is_test: o.isTest,
      delivery_mode: o.deliveryMode,
      placed_at: o.placedAt,
      expires_at: o.expiresAt,
      requested_for: o.requestedFor,
      sale_total_cents: o.saleTotalCents,
      vendor_discount_cents: o.vendorDiscountCents,
      platform_discount_cents: o.platformDiscountCents,
      collect_cents: o.collectCents,
      collect_extra_cents: o.collectExtraCents,
      platform_due_cents: o.platformDueCents,
      collect_type: o.collectType,
      payment_label: o.paymentLabel,
      flags: o.flags,
      items: JSON.stringify(o.items),
      customer_name: o.contact.name,
      customer_phone: o.contact.phone,
      delivery_address: o.contact.address,
      delivery_directions: o.contact.directions,
      customer_note: o.contact.note,
      callback_urls: o.callbackUrls === null ? null : JSON.stringify(o.callbackUrls),
      ...(o.closed === null
        ? {}
        : {
            status: o.closed.status,
            reason_code: o.closed.reasonCode,
            decided_source: 'system',
            decided_at: sql<Date>`now()`,
            ...(o.closed.status === 'cancelled' ? { cancel_requested_at: sql<Date>`now()` } : {}),
          }),
    })
    .onConflict((oc) => oc.columns(['connection_id', 'external_id']).doNothing())
    .returning('id')
    .executeTakeFirst();
  if (inserted !== undefined) return { id: inserted.id, created: true };
  const existing = await trx
    .selectFrom('platform_orders')
    .select('id')
    .where('tenant_id', '=', o.tenantId)
    .where('connection_id', '=', o.connectionId)
    .where('external_id', '=', o.externalId)
    .executeTakeFirstOrThrow();
  return { id: existing.id, created: false };
}

/**
 * Yemeksepeti says the order is cancelled. Its token is the same for every restaurant, so
 * this is only remembered, and the worker asks the platform (K6.1, Amd1 item 6).
 * Returns false when there is no such order.
 */
export async function notePlatformCancel(trx: Transaction<DB>, by: DeliveryConnectionRef & { id: string }): Promise<boolean> {
  const row = await trx
    .selectFrom('platform_orders')
    .select(['id', 'status', 'cancel_requested_at'])
    .where('tenant_id', '=', by.tenantId)
    .where('connection_id', '=', by.connectionId)
    .where('id', '=', by.id)
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (row === undefined) return false;
  if (['rejected', 'expired', 'cancelled'].includes(row.status) || row.cancel_requested_at !== null) return true;
  await trx
    .updateTable('platform_orders')
    .set({ cancel_requested_at: sql<Date>`now()` })
    .where('tenant_id', '=', by.tenantId)
    .where('id', '=', row.id)
    .execute();
  await queueOutboxTx(trx, { tenantId: by.tenantId, platformOrderId: row.id, kind: 'verify_cancel' });
  return true;
}

export async function findPlatformOrderId(trx: Transaction<DB>, by: DeliveryConnectionRef & { externalId: string }): Promise<string | null> {
  const row = await trx
    .selectFrom('platform_orders')
    .select('id')
    .where('tenant_id', '=', by.tenantId)
    .where('connection_id', '=', by.connectionId)
    .where('external_id', '=', by.externalId)
    .executeTakeFirst();
  return row?.id ?? null;
}
