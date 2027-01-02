import { sql, type Selectable, type Transaction } from 'kysely';
import type { DB, PlatformConnections } from '../generated.js';
import { asCancelledItems, type CancelledItem } from './platform-sync.js';

/** ADR-067 K8, Amd2 — what the counter screen shows, and the shops behind it. */
export interface PlatformBoardRow {
  id: string;
  connectionId: string;
  platform: string;
  externalCode: string;
  status: string;
  isTest: boolean;
  deliveryMode: string;
  receivedAt: Date;
  changedAt: Date;
  expiresAt: Date | null;
  saleTotalCents: number;
  vendorDiscountCents: number;
  platformDiscountCents: number;
  collectCents: number;
  collectExtraCents: number;
  collectType: string | null;
  flags: readonly string[];
  items: unknown;
  customerName: string | null;
  customerPhone: string | null;
  address: string | null;
  directions: string | null;
  note: string | null;
  prepMinutes: number | null;
  decidedAt: Date | null;
  decidedSource: string | null;
  reasonCode: string | null;
  cancelRequestedAt: Date | null;
  /** Cancelled on the platform's screen after we accepted (Amd8). */
  cancelledItems: readonly CancelledItem[];
  /** What a warning about this order is made of; sent back with "Gördüm". */
  version: string;
  /** Somebody pressed "Gördüm" on exactly this. */
  seen: boolean;
  /** It was over the first time we saw it. */
  bornClosed: boolean;
  bill: { status: string; stage: string | null } | null;
  /** Messages given up since the last "Gördüm", and those still under way. */
  failedNews: readonly string[];
  queuedNews: readonly string[];
}

/**
 * Everything a warning can be about. Compared, never ordered: `updated_at` is the time a
 * transaction began, so a cancellation could be older than the press that never saw it.
 */
export const warningVersion = (alias: 'po' | 'platform_orders') => sql<string>`md5(concat_ws('|',
  ${sql.ref(`${alias}.status`)}, ${sql.ref(`${alias}.reason_code`)}, ${sql.ref(`${alias}.cancel_requested_at`)}, ${sql.ref(`${alias}.cancelled_items`)}::text,
  (SELECT string_agg(v.kind || v.updated_at::text, ',' ORDER BY v.kind) FROM platform_outbox v
    WHERE v.tenant_id = ${sql.ref(`${alias}.tenant_id`)} AND v.platform_order_id = ${sql.ref(`${alias}.id`)} AND v.status = 'failed')))`;

/** Everything that waits, and what happened in the last 24 hours that nobody has seen. */
export async function readPlatformBoard(trx: Transaction<DB>, tenantId: string): Promise<{ asOf: string; rows: PlatformBoardRow[] }> {
  const { rows: clock } = await sql<{ now: string }>`SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS now`.execute(trx);
  const news = (status: string) => sql<string[]>`ARRAY(
    SELECT x.kind FROM platform_outbox x
     WHERE x.tenant_id = po.tenant_id AND x.platform_order_id = po.id AND x.status = ${status} ORDER BY x.kind)`;
  const rows = await trx
    .selectFrom('platform_orders as po')
    .innerJoin('platform_connections as c', (j) => j.onRef('c.id', '=', 'po.connection_id').onRef('c.tenant_id', '=', 'po.tenant_id'))
    .leftJoin('orders as b', (j) => j.onRef('b.platform_order_id', '=', 'po.id').onRef('b.tenant_id', '=', 'po.tenant_id'))
    .select([
      'po.id', 'po.connection_id', 'c.platform', 'po.external_code', 'po.status', 'po.is_test', 'po.delivery_mode', 'po.created_at', 'po.updated_at',
      'po.expires_at', 'po.sale_total_cents', 'po.vendor_discount_cents', 'po.platform_discount_cents', 'po.collect_cents', 'po.collect_extra_cents', 'po.collect_type', 'po.flags',
      'po.items', 'po.customer_name', 'po.customer_phone', 'po.delivery_address', 'po.delivery_directions', 'po.customer_note', 'po.prep_minutes',
      'po.decided_at', 'po.decided_source', 'po.reason_code', 'po.cancel_requested_at', 'po.cancelled_items', 'b.status as bill_status', 'b.takeaway_stage',
      warningVersion('po').as('version'),
      'po.acknowledged_version',
      sql<boolean>`po.decided_at IS NOT DISTINCT FROM po.created_at`.as('born_closed'),
      news('failed').as('failed_news'),
      news('queued').as('queued_news'),
    ])
    .where('po.tenant_id', '=', tenantId)
    // Four short lists, each with its own index. As one condition with OR it read every order
    // the restaurant ever had, every ten seconds.
    .where('po.id', 'in', sql<string>`(
      SELECT id FROM platform_orders WHERE tenant_id = ${tenantId} AND status IN ('pending', 'accepting', 'rejecting')
      UNION
      -- Emptying the personal data touches old orders too; that is no news (K9). What the
      -- platform says afterwards is, and so is the order of today whose guest was forgotten.
      SELECT id FROM platform_orders
       WHERE tenant_id = ${tenantId} AND updated_at > now() - interval '24 hours'
         AND (contact_purged_at IS NULL OR updated_at > contact_purged_at OR created_at > now() - interval '24 hours')
      UNION
      SELECT platform_order_id FROM platform_outbox
       WHERE tenant_id = ${tenantId} AND status = 'failed' AND updated_at > now() - interval '24 hours'
      UNION
      -- Stays until a manager has closed the package, however long that takes.
      SELECT b.platform_order_id FROM orders b JOIN platform_orders o ON o.id = b.platform_order_id AND o.tenant_id = b.tenant_id
       WHERE b.tenant_id = ${tenantId} AND b.platform_order_id IS NOT NULL AND b.status = 'open' AND o.cancel_requested_at IS NOT NULL)`)
    // What still needs somebody comes first: the limit may only ever cut off what is over.
    .orderBy(sql`(po.status IN ('pending', 'accepting', 'rejecting')
      OR (po.status = 'accepted' AND po.cancel_requested_at IS NOT NULL AND b.status = 'open')) DESC, po.updated_at DESC`)
    .limit(500)
    .execute();
  return {
    asOf: clock[0]!.now,
    rows: rows.map((r) => ({
      id: r.id,
      connectionId: r.connection_id,
      platform: r.platform,
      externalCode: r.external_code,
      status: r.status,
      isTest: r.is_test,
      deliveryMode: r.delivery_mode,
      receivedAt: r.created_at,
      changedAt: r.updated_at,
      expiresAt: r.expires_at,
      saleTotalCents: r.sale_total_cents,
      vendorDiscountCents: r.vendor_discount_cents,
      platformDiscountCents: r.platform_discount_cents,
      collectCents: r.collect_cents,
      collectExtraCents: r.collect_extra_cents,
      collectType: r.collect_type,
      flags: r.flags,
      items: r.items,
      customerName: r.customer_name,
      customerPhone: r.customer_phone,
      address: r.delivery_address,
      directions: r.delivery_directions,
      note: r.customer_note,
      prepMinutes: r.prep_minutes,
      decidedAt: r.decided_at,
      decidedSource: r.decided_source,
      reasonCode: r.reason_code,
      cancelRequestedAt: r.cancel_requested_at,
      cancelledItems: asCancelledItems(r.cancelled_items),
      version: r.version,
      seen: r.version === r.acknowledged_version,
      bornClosed: r.born_closed,
      bill: r.bill_status === null ? null : { status: r.bill_status, stage: r.takeaway_stage },
      failedNews: r.failed_news,
      queuedNews: r.queued_news,
    })),
  };
}

/** "Gördüm" — closes exactly what was on the screen; an order that has changed keeps its warning. */
export async function acknowledgePlatformOrderTx(trx: Transaction<DB>, tenantId: string, id: string, version: string): Promise<void> {
  await trx
    .updateTable('platform_orders')
    .set({ acknowledged_version: version })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', id)
    .where(warningVersion('platform_orders'), '=', version)
    .execute();
}

// === Connections ===

export type PlatformConnectionRow = Pick<
  Selectable<PlatformConnections>,
  | 'id' | 'platform' | 'external_supplier_id' | 'external_vendor_id' | 'status' | 'verified_at' | 'auto_accept' | 'auto_accept_prep_minutes'
  | 'close_when_offline' | 'shop_closing' | 'shop_closing_since' | 'shop_paused_until'
>;
const CONNECTION_COLUMNS = [
  'id', 'platform', 'external_supplier_id', 'external_vendor_id', 'status', 'verified_at', 'auto_accept', 'auto_accept_prep_minutes',
  'close_when_offline', 'shop_closing', 'shop_closing_since', 'shop_paused_until',
] as const;

export function listPlatformConnections(trx: Transaction<DB>, tenantId: string): Promise<PlatformConnectionRow[]> {
  return trx.selectFrom('platform_connections').select(CONNECTION_COLUMNS).where('tenant_id', '=', tenantId).orderBy('created_at').execute();
}

export async function lockPlatformConnection(trx: Transaction<DB>, tenantId: string, id: string): Promise<PlatformConnectionRow | null> {
  const row = await trx
    .selectFrom('platform_connections').select(CONNECTION_COLUMNS).where('tenant_id', '=', tenantId).where('id', '=', id).forNoKeyUpdate().executeTakeFirst();
  return row ?? null;
}

export async function insertPlatformConnection(
  trx: Transaction<DB>,
  o: { id: string; tenantId: string; platform: string; supplierId: string | null; vendorId: string; credentials: { sealed: string; keyVersion: number } | null },
): Promise<void> {
  await trx
    .insertInto('platform_connections')
    .values({
      id: o.id, tenant_id: o.tenantId, platform: o.platform, external_supplier_id: o.supplierId, external_vendor_id: o.vendorId,
      credentials_sealed: o.credentials?.sealed ?? null, credentials_key_version: o.credentials?.keyVersion ?? null,
    })
    .execute();
}

/** Mig 096: only for a shop the caller has just read with the key stored in this very row. */
export async function provePlatformConnection(trx: Transaction<DB>, id: string): Promise<boolean> {
  const { rows } = await sql<{ ok: boolean }>`SELECT delivery_connection_prove(${id}::uuid) AS ok`.execute(trx);
  return rows[0]?.ok === true;
}

export async function updatePlatformConnection(
  trx: Transaction<DB>,
  tenantId: string,
  id: string,
  change: {
    status?: string | undefined; autoAccept?: boolean | undefined; autoAcceptPrepMinutes?: number | undefined; vendorId?: string | undefined;
    closeWhenOffline?: boolean | undefined;
    credentials?: { sealed: string; keyVersion: number } | undefined;
  },
): Promise<void> {
  await trx
    .updateTable('platform_connections')
    .set({
      // Switched on: what is over by now was nobody's business here (K7).
      ...(change.status === undefined
        ? {}
        : { status: change.status, on_since: sql<Date>`CASE WHEN status = 'off' THEN now() ELSE on_since END` }),
      ...(change.autoAccept === undefined ? {} : { auto_accept: change.autoAccept }),
      ...(change.autoAcceptPrepMinutes === undefined ? {} : { auto_accept_prep_minutes: change.autoAcceptPrepMinutes }),
      ...(change.closeWhenOffline === undefined ? {} : { close_when_offline: change.closeWhenOffline }),
      ...(change.vendorId === undefined ? {} : { external_vendor_id: change.vendorId }),
      ...(change.credentials === undefined
        ? {}
        : { credentials_sealed: change.credentials.sealed, credentials_key_version: change.credentials.keyVersion }),
    })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', id)
    .execute();
}
