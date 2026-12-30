import { randomUUID } from 'node:crypto';
import type { Kysely, Transaction } from 'kysely';
import type { DeliveryOrderLine, DeliveryOrderOption } from '@restoran-pos/shared-domain';
import { RepositoryError } from '../errors.js';
import type { DB } from '../generated.js';
import { createOrdersRepository, type OrderItemSnapshot } from './orders.js';
import { PlatformOrderLockedError } from './platform-payments.js';
import type { DeliveryPlatform } from './platform-orders.js';

/** What the restaurant reads on slips, bills and reports; given by the caller, in Turkish. */
export interface PlatformBillTexts {
  channel: Readonly<Record<DeliveryPlatform, string>>;
  fee: string;
  difference: string;
  unmatchedCategory: string;
  moneyCategory: string;
  optionGroup: Readonly<Record<DeliveryOrderOption['kind'], string>>;
  option: (option: DeliveryOrderOption) => string;
}

/** One line of `platform_orders.items`, once its row on the bill exists. */
type StoredLine = DeliveryOrderLine & { orderItemId?: string };

/** `order_item_attributes` has no foreign key to the catalogue; these options are not in it. */
const NO_CATALOGUE_ID = '00000000-0000-0000-0000-000000000000';
const cut = (text: string, max: number): string => [...text].slice(0, max).join('');

/**
 * ADR-067 K1, K2 — the platform has confirmed the acceptance: the order becomes an ordinary
 * takeaway bill, in one transaction with the status. The caller queues the slips.
 *
 * `null` = nothing to open: cancelled meanwhile, a test order (K12.3), or not being accepted.
 */
export async function openPlatformBillTx(
  trx: Transaction<DB>,
  o: { tenantId: string; platformOrderId: string; actorUserId: string | null; actorName: string | null; texts: PlatformBillTexts },
): Promise<{ orderId: string; opened: boolean } | null> {
  const source = await trx
    .selectFrom('platform_orders as po')
    .innerJoin('platform_connections as c', (j) => j.onRef('c.id', '=', 'po.connection_id').onRef('c.tenant_id', '=', 'po.tenant_id'))
    .select([
      'po.status', 'po.is_test', 'po.cancel_requested_at', 'po.items', 'po.connection_id', 'po.sale_total_cents',
      'po.vendor_discount_cents', 'po.collect_cents', 'po.collect_extra_cents', 'po.collect_type', 'c.platform',
    ])
    .where('po.tenant_id', '=', o.tenantId)
    .where('po.id', '=', o.platformOrderId)
    .forNoKeyUpdate('po')
    .executeTakeFirst();
  if (source === undefined) return null;
  const existing = await trx
    .selectFrom('orders')
    .select('id')
    .where('tenant_id', '=', o.tenantId)
    .where('platform_order_id', '=', o.platformOrderId)
    .executeTakeFirst();
  if (existing !== undefined) return { orderId: existing.id, opened: false };
  if (source.status !== 'accepting' || source.cancel_requested_at !== null) return null;

  const lines = source.items as unknown as StoredLine[];
  const accepted = { status: 'accepted' } as const;
  if (source.is_test) {
    await trx.updateTable('platform_orders').set(accepted).where('tenant_id', '=', o.tenantId).where('id', '=', o.platformOrderId).execute();
    return null;
  }

  // K3: who accepts says how it will be paid. Asked at the door it would be too late: the
  // bill could then never be closed.
  if (source.collect_cents > source.collect_extra_cents && source.collect_type === null) {
    throw new RepositoryError('check', 'PLATFORM_PAYMENT_UNCLEAR');
  }

  const externalIds = lines.flatMap((l) => (l.kind === 'food' && l.externalProductId !== null ? [l.externalProductId] : []));
  const links =
    externalIds.length === 0
      ? []
      : await trx
          .selectFrom('platform_product_links as l')
          .innerJoin('products as p', (j) => j.onRef('p.id', '=', 'l.product_id').onRef('p.tenant_id', '=', 'l.tenant_id'))
          .innerJoin('categories as c', (j) => j.onRef('c.id', '=', 'p.category_id').onRef('c.tenant_id', '=', 'p.tenant_id'))
          .leftJoin('product_variants as v', (j) => j.onRef('v.id', '=', 'l.variant_id').onRef('v.tenant_id', '=', 'l.tenant_id'))
          .select(['l.external_product_id', 'p.id as product_id', 'p.name as product_name', 'c.name as category_name', 'v.id as variant_id', 'v.name as variant_name'])
          .where('l.tenant_id', '=', o.tenantId)
          .where('l.connection_id', '=', source.connection_id)
          .where('l.external_product_id', 'in', externalIds)
          .where('p.deleted_at', 'is', null)
          // A deleted portion: which one to cook is no longer known, so the platform's name says it.
          .where((eb) => eb.or([eb('l.variant_id', 'is', null), eb.and([eb('v.id', 'is not', null), eb('v.deleted_at', 'is', null)])]))
          .execute();
  const linkOf = new Map(links.map((l) => [l.external_product_id, l]));

  const platform = source.platform as DeliveryPlatform;
  const items = lines.map((line): OrderItemSnapshot => {
    const link = line.kind === 'food' && line.externalProductId !== null ? linkOf.get(line.externalProductId) : undefined;
    const ownName = line.kind === 'fee' ? o.texts.fee : line.kind === 'difference' ? o.texts.difference : o.texts.unmatchedCategory;
    return {
      id: randomUUID(),
      productId: link?.product_id ?? null,
      productName: link?.product_name ?? cut(line.name ?? ownName, 200),
      categoryNameSnapshot: link?.category_name ?? (line.kind === 'food' ? o.texts.unmatchedCategory : o.texts.moneyCategory),
      unitPriceCents: line.unitPriceCents,
      quantity: line.quantity,
      totalCents: line.unitPriceCents * line.quantity,
      // K9: what the customer wrote stays on the platform order, the slip reads it there.
      note: null,
      createdByUserId: o.actorUserId,
      createdByName: o.actorName,
      variantIdSnapshot: link?.variant_id ?? null,
      variantNameSnapshot: link?.variant_name ?? null,
      // K10: a product of ours follows its category; other food always goes, money never does.
      kitchenOverride: link !== undefined ? null : line.kind === 'food',
      attributes: line.options.map((option) => ({
        id: randomUUID(),
        attributeGroupId: NO_CATALOGUE_ID,
        attributeOptionId: NO_CATALOGUE_ID,
        groupNameSnapshot: cut(o.texts.optionGroup[option.kind], 80),
        optionNameSnapshot: cut(o.texts.option(option), 80),
        // Already inside the unit price of the platform.
        extraPriceCentsSnapshot: 0,
      })),
    };
  });

  const repo = createOrdersRepository(trx);
  const { id: orderId } = await repo.createTakeawayOrder(trx, {
    id: randomUUID(),
    tenantId: o.tenantId,
    customerId: null,
    waiterUserId: o.actorUserId,
    plannedPaymentType: source.collect_type === 'cash' || source.collect_type === 'card' ? source.collect_type : null,
    items,
    subtotalCents: source.sale_total_cents,
    taxCents: 0,
    totalCents: source.sale_total_cents,
    platform: {
      orderId: o.platformOrderId,
      channel: platform,
      discount: source.vendor_discount_cents > 0 ? { cents: source.vendor_discount_cents, byName: o.texts.channel[platform] } : null,
    },
  });
  const bill = await trx.selectFrom('orders').select('total_cents').where('tenant_id', '=', o.tenantId).where('id', '=', orderId).executeTakeFirstOrThrow();
  if (bill.total_cents !== source.sale_total_cents) throw new Error(`platform bill does not add up platformOrder=${o.platformOrderId}`);

  await trx
    .updateTable('platform_orders')
    .set({ ...accepted, items: JSON.stringify(lines.map((line, i): StoredLine => ({ ...line, orderItemId: items[i]!.id }))) })
    .where('tenant_id', '=', o.tenantId)
    .where('id', '=', o.platformOrderId)
    .execute();
  return { orderId, opened: true };
}

export interface PlatformSlipDetails {
  platform: DeliveryPlatform;
  externalCode: string;
  name: string | null;
  phone: string | null;
  address: string | null;
  directions: string | null;
  note: string | null;
  deliveryMode: string;
  /** What is taken at the door; the platform owes the rest (K3). */
  collectCents: number;
  collectExtraCents: number;
  collectType: string | null;
  platformDueCents: number;
  /** The part of the discount the platform pays. */
  platformDiscountCents: number;
  /** Bill row → what the customer wrote beside that product. */
  itemNotes: ReadonlyMap<string, string>;
}

/** K4, K9 — what the slips say about a platform order. The personal part is empty after 30 days. */
export async function readPlatformSlipDetails(
  exec: Kysely<DB> | Transaction<DB>,
  tenantId: string,
  platformOrderId: string | null,
): Promise<PlatformSlipDetails | null> {
  if (platformOrderId === null) return null;
  const row = await exec
    .selectFrom('platform_orders as po')
    .innerJoin('platform_connections as c', (j) => j.onRef('c.id', '=', 'po.connection_id').onRef('c.tenant_id', '=', 'po.tenant_id'))
    .select([
      'c.platform', 'po.external_code', 'po.customer_name', 'po.customer_phone', 'po.delivery_address',
      'po.delivery_directions', 'po.customer_note', 'po.items', 'po.delivery_mode', 'po.collect_cents', 'po.collect_extra_cents',
      'po.collect_type', 'po.platform_due_cents', 'po.platform_discount_cents',
    ])
    .where('po.tenant_id', '=', tenantId)
    .where('po.id', '=', platformOrderId)
    .executeTakeFirst();
  if (row === undefined) return null;
  return {
    platform: row.platform as DeliveryPlatform,
    externalCode: row.external_code,
    name: row.customer_name,
    phone: row.customer_phone,
    address: row.delivery_address,
    directions: row.delivery_directions,
    note: row.customer_note,
    deliveryMode: row.delivery_mode,
    collectCents: row.collect_cents,
    collectExtraCents: row.collect_extra_cents,
    collectType: row.collect_type,
    platformDueCents: row.platform_due_cents,
    platformDiscountCents: row.platform_discount_cents,
    itemNotes: new Map(
      (row.items as unknown as StoredLine[]).flatMap((l) => (l.orderItemId !== undefined && l.note !== null ? [[l.orderItemId, l.note] as const] : [])),
    ),
  };
}

export type PlatformBillCancel =
  /** Closed now; `cancelledItemIds` need a cancel slip. `orderId: null` = there was no bill. */
  | { state: 'cancelled'; orderId: string | null; cancelledItemIds: string[] }
  /** Already out: a manager closes it by hand (`onRoad`), nobody will pay for it. */
  | { state: 'on_road'; orderId: string }
  /** Delivered and paid: the money is not touched, a manager refunds (ADR-063). */
  | { state: 'delivered'; orderId: string };

/**
 * ADR-067 K5 — the order is cancelled, on the platform and here. The caller knows it from
 * the platform itself, or has just told it. Both rows change together or not at all. The
 * caller writes `platform_order.*` and `order.cancelled` into the audit in the same transaction.
 *
 * `onRoad` works only on a cancellation of the platform that is on record: while the order is
 * still alive there, the courier is about to take the money for it.
 */
export async function cancelPlatformBillTx(
  trx: Transaction<DB>,
  o: { tenantId: string; platformOrderId: string; onRoad: boolean; reasonCode: string | null; actorUserId: string | null },
): Promise<PlatformBillCancel> {
  const source = await trx
    .selectFrom('platform_orders')
    .select(['status', 'cancel_requested_at'])
    .where('tenant_id', '=', o.tenantId)
    .where('id', '=', o.platformOrderId)
    // Not a full lock: see `lockOrder` in platform-decisions.ts.
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (source === undefined || !['accepted', 'accepting', 'cancelled'].includes(source.status)) throw new PlatformOrderLockedError();
  const bill = await trx
    .selectFrom('orders')
    .select(['id', 'status', 'takeaway_stage'])
    .where('tenant_id', '=', o.tenantId)
    .where('platform_order_id', '=', o.platformOrderId)
    .forUpdate()
    .executeTakeFirst();
  if (bill?.status === 'paid') return { state: 'delivered', orderId: bill.id };
  if (bill?.status === 'open' && bill.takeaway_stage !== 'preparing') {
    if (!o.onRoad) return { state: 'on_road', orderId: bill.id };
    if (source.cancel_requested_at === null) throw new PlatformOrderLockedError();
  }

  if (source.status !== 'cancelled') {
    await trx
      .updateTable('platform_orders')
      .set({ status: 'cancelled', reason_code: o.reasonCode })
      .where('tenant_id', '=', o.tenantId)
      .where('id', '=', o.platformOrderId)
      .execute();
  }
  if (bill === undefined || bill.status !== 'open') return { state: 'cancelled', orderId: bill?.id ?? null, cancelledItemIds: [] };
  const result = await createOrdersRepository(trx).cancelTakeawayOrder(trx, o.tenantId, bill.id, { onRoad: o.onRoad });
  if (result.rowCount === 0) throw new Error(`platform bill was not cancelled order=${bill.id}`);
  return { state: 'cancelled', orderId: bill.id, cancelledItemIds: result.cancelledItemIds };
}
