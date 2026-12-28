import { sql, type Kysely, type Transaction } from 'kysely';
import { RepositoryError } from '../errors.js';
import type { DB } from '../generated.js';
import { warningVersion } from './platform-board.js';
import { cancelPlatformBillTx, type PlatformBillCancel } from './platform-bills.js';
import type { DeliveryConnection, DeliveryPlatform } from './platform-orders.js';
import { PlatformOrderLockedError } from './platform-payments.js';

/**
 * ADR-067 K1, K5, Amd1 — deciding on a platform order, and the queue of what the platform
 * still has to be told. Every change of status locks the row and names the status it
 * expects. No request leaves from here: the worker sends, outside any transaction.
 */
export type OutboxKind = 'accept' | 'reject' | 'prepared' | 'picked_up' | 'delivered' | 'cancel' | 'verify_cancel';
export type DecisionSource = 'user' | 'auto' | 'system';

export interface OutboxItem {
  id: string;
  platformOrderId: string;
  kind: OutboxKind;
  /** This attempt included. */
  attempts: number;
}

export interface PlatformOrderWork {
  id: string;
  tenantId: string;
  externalId: string;
  status: string;
  isTest: boolean;
  deliveryMode: string;
  expiresAt: Date | null;
  requestedFor: Date | null;
  collectCents: number;
  collectExtraCents: number;
  collectType: string | null;
  saleTotalCents: number;
  flags: readonly string[];
  callbackUrls: Readonly<Record<string, string>>;
  prepMinutes: number | null;
  decidedAt: Date | null;
  decidedByUserId: string | null;
  decidedSource: string | null;
  reasonCode: string | null;
  cancelRequestedAt: Date | null;
  platform: DeliveryPlatform;
  connection: DeliveryConnection;
}

/** Runs before any tenant context exists: the function of mig 095 returns business ids only. */
export async function listDeliveryWorkTenants(db: Kysely<DB>): Promise<string[]> {
  const { rows } = await sql<{ tenant_id: string }>`SELECT tenant_id FROM delivery_work_tenants()`.execute(db);
  return rows.map((r) => r.tenant_id);
}

export async function readPlatformOrderWork(
  exec: Kysely<DB> | Transaction<DB>,
  tenantId: string,
  platformOrderId: string,
): Promise<PlatformOrderWork | null> {
  const row = await exec
    .selectFrom('platform_orders as po')
    .innerJoin('platform_connections as c', (j) => j.onRef('c.id', '=', 'po.connection_id').onRef('c.tenant_id', '=', 'po.tenant_id'))
    .select([
      'po.id', 'po.external_id', 'po.status', 'po.is_test', 'po.delivery_mode', 'po.expires_at', 'po.requested_for', 'po.collect_cents',
      'po.collect_extra_cents', 'po.collect_type', 'po.sale_total_cents', 'po.flags', 'po.callback_urls', 'po.prep_minutes', 'po.decided_at',
      'po.decided_by_user_id', 'po.decided_source', 'po.reason_code', 'po.cancel_requested_at', 'po.connection_id', 'c.platform',
      'c.status as connection_status', 'c.external_supplier_id', 'c.external_vendor_id', 'c.credentials_sealed', 'c.credentials_key_version',
    ])
    .where('po.tenant_id', '=', tenantId)
    .where('po.id', '=', platformOrderId)
    .executeTakeFirst();
  if (row === undefined) return null;
  return {
    id: row.id,
    tenantId,
    externalId: row.external_id,
    status: row.status,
    isTest: row.is_test,
    deliveryMode: row.delivery_mode,
    expiresAt: row.expires_at,
    requestedFor: row.requested_for,
    collectCents: row.collect_cents,
    collectExtraCents: row.collect_extra_cents,
    collectType: row.collect_type,
    saleTotalCents: row.sale_total_cents,
    flags: row.flags,
    callbackUrls: (row.callback_urls ?? {}) as unknown as Record<string, string>,
    prepMinutes: row.prep_minutes,
    decidedAt: row.decided_at,
    decidedByUserId: row.decided_by_user_id,
    decidedSource: row.decided_source,
    reasonCode: row.reason_code,
    cancelRequestedAt: row.cancel_requested_at,
    platform: row.platform as DeliveryPlatform,
    connection: {
      tenantId,
      connectionId: row.connection_id,
      platform: row.platform,
      status: row.connection_status,
      externalSupplierId: row.external_supplier_id,
      externalVendorId: row.external_vendor_id,
      credentialsSealed: row.credentials_sealed,
      credentialsKeyVersion: row.credentials_key_version,
    },
  };
}

// === The queue ===

/** Again from the start if the same news was sent, or given up, before. */
export async function queueOutboxTx(
  trx: Transaction<DB>,
  o: { tenantId: string; platformOrderId: string; kind: OutboxKind },
): Promise<void> {
  await trx
    .insertInto('platform_outbox')
    .values({ tenant_id: o.tenantId, platform_order_id: o.platformOrderId, kind: o.kind })
    .onConflict((oc) =>
      oc
        .columns(['platform_order_id', 'kind'])
        .doUpdateSet({ status: 'queued', attempts: 0, next_attempt_at: sql<Date>`now()`, last_error: null })
        .where('platform_outbox.status', '<>', 'queued'),
    )
    .execute();
}

/**
 * Takes what is due and puts it away for `leaseSeconds`: nobody else sends the same thing
 * meanwhile, and a process that dies in between leaves nothing stuck.
 */
export async function claimOutboxTx(
  trx: Transaction<DB>,
  tenantId: string,
  o: { leaseSeconds: number; limit: number },
): Promise<OutboxItem[]> {
  const rows = await trx
    .updateTable('platform_outbox')
    .set({
      attempts: sql<number>`attempts + 1`,
      next_attempt_at: sql<Date>`now() + make_interval(secs => ${o.leaseSeconds})`,
    })
    .where('tenant_id', '=', tenantId)
    .where('id', 'in', (eb) =>
      eb
        .selectFrom('platform_outbox as due')
        .select('due.id')
        .where('due.tenant_id', '=', tenantId)
        .where('due.status', '=', 'queued')
        .where('due.next_attempt_at', '<=', sql<Date>`now()`)
        .orderBy('due.next_attempt_at')
        .limit(o.limit)
        .forUpdate()
        .skipLocked(),
    )
    .returning(['id', 'platform_order_id', 'kind', 'attempts'])
    .execute();
  return rows.map((r) => ({ id: r.id, platformOrderId: r.platform_order_id, kind: r.kind as OutboxKind, attempts: r.attempts }));
}

/** `counted: false` — it was not tried, only put off. */
export async function retryOutboxTx(
  trx: Transaction<DB>,
  tenantId: string,
  item: OutboxItem,
  o: { delaySeconds: number; error: string | null; counted?: boolean },
): Promise<void> {
  await trx
    .updateTable('platform_outbox')
    .set({
      next_attempt_at: sql<Date>`now() + make_interval(secs => ${o.delaySeconds})`,
      last_error: o.error,
      ...(o.counted === false ? { attempts: Math.max(0, item.attempts - 1) } : {}),
    })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', item.id)
    .where('status', '=', 'queued')
    .execute();
}

export async function settleOutboxTx(
  trx: Transaction<DB>,
  tenantId: string,
  outboxId: string,
  o: { status: 'done' | 'failed'; error?: string },
): Promise<void> {
  await trx
    .updateTable('platform_outbox')
    .set({ status: o.status, last_error: o.error ?? null })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', outboxId)
    .execute();
}

const isQueued = async (trx: Transaction<DB>, tenantId: string, platformOrderId: string, kind: OutboxKind): Promise<boolean> =>
  (await trx
    .selectFrom('platform_outbox')
    .select('id')
    .where('tenant_id', '=', tenantId)
    .where('platform_order_id', '=', platformOrderId)
    .where('kind', '=', kind)
    .where('status', '=', 'queued')
    .executeTakeFirst()) !== undefined;

// === Decisions ===

/**
 * NO KEY UPDATE, not UPDATE: "yola çıktı" holds the bill and queues its news, whose foreign
 * key looks at this row. A full lock here, followed by the bill, would be a deadlock.
 */
const lockOrder = (trx: Transaction<DB>, tenantId: string, platformOrderId: string) =>
  trx
    .selectFrom('platform_orders')
    .select(['id', 'status', 'expires_at', 'cancel_requested_at', 'collect_cents', 'collect_extra_cents', 'collect_type', 'decided_by_user_id', 'reason_code'])
    .where('tenant_id', '=', tenantId)
    .where('id', '=', platformOrderId)
    .forNoKeyUpdate()
    .executeTakeFirst();

export type PlatformDecision =
  | { kind: 'accept'; prepMinutes: number; collectType: 'cash' | 'card' | null }
  | { kind: 'reject'; reason: string };

/**
 * pending → accepting / rejecting, with the message to the platform in the same transaction.
 * K3: how the door is paid is written BEFORE the platform hears "accepted".
 */
export async function decidePlatformOrderTx(
  trx: Transaction<DB>,
  o: { tenantId: string; platformOrderId: string; decision: PlatformDecision; source: DecisionSource; actorUserId: string | null },
): Promise<void> {
  const row = await lockOrder(trx, o.tenantId, o.platformOrderId);
  if (row === undefined) throw new RepositoryError('not_found', 'PLATFORM_ORDER_NOT_FOUND');
  if (row.status === 'pending' && row.cancel_requested_at !== null) throw new RepositoryError('check', 'PLATFORM_ORDER_CANCELLED');
  if (row.status !== 'pending' || (row.expires_at !== null && row.expires_at.getTime() <= Date.now())) {
    throw new RepositoryError('check', 'PLATFORM_ORDER_NOT_PENDING');
  }
  const { decision } = o;
  const unclear = row.collect_cents > row.collect_extra_cents && row.collect_type === null;
  if (decision.kind === 'accept' && unclear && decision.collectType === null) {
    throw new RepositoryError('check', 'PLATFORM_PAYMENT_UNCLEAR');
  }
  await trx
    .updateTable('platform_orders')
    .set({
      decided_at: sql<Date>`now()`,
      decided_source: o.source,
      decided_by_user_id: o.actorUserId,
      ...(decision.kind === 'accept'
        ? { status: 'accepting', prep_minutes: decision.prepMinutes, ...(unclear ? { collect_type: decision.collectType } : {}) }
        : { status: 'rejecting', reason_code: decision.reason }),
    })
    .where('tenant_id', '=', o.tenantId)
    .where('id', '=', o.platformOrderId)
    .execute();
  await queueOutboxTx(trx, { tenantId: o.tenantId, platformOrderId: o.platformOrderId, kind: decision.kind });
}

/** The end of an order that opens no bill. `false` = somebody else was faster. */
export async function closePlatformOrderTx(
  trx: Transaction<DB>,
  o: { tenantId: string; platformOrderId: string; from: string; to: 'rejected' | 'expired'; reasonCode?: string },
): Promise<boolean> {
  const row = await lockOrder(trx, o.tenantId, o.platformOrderId);
  if (row === undefined || row.status !== o.from) return false;
  await trx
    .updateTable('platform_orders')
    .set({
      status: o.to,
      ...(o.reasonCode === undefined ? {} : { reason_code: o.reasonCode }),
      ...(o.from === 'pending' ? { decided_source: 'system', decided_at: sql<Date>`now()` } : {}),
    })
    .where('tenant_id', '=', o.tenantId)
    .where('id', '=', o.platformOrderId)
    .execute();
  return true;
}

export interface PendingPlatformOrder {
  id: string;
  overdue: boolean;
  /** Young enough for the automatic acceptance (Amd1 item 10). */
  fresh: boolean;
}

/** Nobody decided yet. An order whose cancellation is being checked waits for the answer. */
export async function listPendingPlatformOrders(
  trx: Transaction<DB>,
  tenantId: string,
  freshSeconds: number,
): Promise<PendingPlatformOrder[]> {
  return trx
    .selectFrom('platform_orders')
    .select([
      'id',
      sql<boolean>`coalesce(expires_at <= now(), false)`.as('overdue'),
      sql<boolean>`created_at > now() - make_interval(secs => ${freshSeconds})`.as('fresh'),
    ])
    .where('tenant_id', '=', tenantId)
    .where('status', '=', 'pending')
    .where((eb) => eb.or([eb('cancel_requested_at', 'is', null), eb('expires_at', '<=', sql<Date>`now()`)]))
    .orderBy('created_at')
    .execute();
}

/**
 * K14 — why this order waits for a person. `null` = it may be accepted automatically.
 * Asked again right before every automatic acceptance, and by the screen (PR-5).
 */
export async function autoAcceptBlocker(
  trx: Transaction<DB>,
  tenantId: string,
  order: PlatformOrderWork,
): Promise<{ blocker: string } | { prepMinutes: number }> {
  const connection = await trx
    .selectFrom('platform_connections')
    .select(['auto_accept', 'auto_accept_prep_minutes', 'status'])
    .where('tenant_id', '=', tenantId)
    .where('id', '=', order.connection.connectionId)
    .executeTakeFirst();
  if (connection === undefined || !connection.auto_accept || connection.status !== 'active') return { blocker: 'off' };
  if (order.isTest) return { blocker: 'test_order' };
  if (order.flags.length > 0) return { blocker: order.flags[0] as string };
  if (order.expiresAt !== null && order.expiresAt.getTime() < Date.now() + 60_000) return { blocker: 'too_late' };
  const seen = await trx
    .selectFrom('agents')
    .select('declared_kinds')
    .where('tenant_id', '=', tenantId)
    .where('revoked_at', 'is', null)
    .where('last_seen_at', '>', sql<Date>`now() - interval '60 seconds'`)
    .execute();
  // An agent that declares nothing prints everything (ADR-032 Amd2 K2).
  const prints = (kind: string): boolean => seen.some((a) => a.declared_kinds === null || a.declared_kinds.includes(kind));
  if (!prints('kitchen') || !prints('bill')) return { blocker: 'printer_offline' };
  return { prepMinutes: connection.auto_accept_prep_minutes };
}

// === Cancellation ===

export type PlatformCancelResult =
  /** Unknown order, or it was over already. */
  | { state: 'none' }
  /** We were rejecting it anyway. */
  | { state: 'rejected' }
  /** `byUs`: the platform confirms OUR request. `news`: certain for the first time. */
  | (PlatformBillCancel & { byUs: boolean; news: boolean; reasonCode: string | null; decidedByUserId: string | null });

/**
 * K5 — the platform itself has confirmed that the order is cancelled. Closes whatever is
 * still open here; a package on the road and a delivered one wait for a manager.
 */
export async function applyPlatformCancelTx(
  trx: Transaction<DB>,
  o: { tenantId: string; platformOrderId: string; reasonCode: string | null },
): Promise<PlatformCancelResult> {
  const row = await lockOrder(trx, o.tenantId, o.platformOrderId);
  if (row === undefined || ['rejected', 'expired', 'cancelled'].includes(row.status)) return { state: 'none' };
  const byUs = await isQueued(trx, o.tenantId, o.platformOrderId, 'cancel');
  const reasonCode = byUs ? row.reason_code : o.reasonCode;
  const rejecting = row.status === 'rejecting';
  await trx
    .updateTable('platform_orders')
    .set({
      cancel_requested_at: row.cancel_requested_at ?? sql<Date>`now()`,
      ...(rejecting ? { status: 'rejected' } : { reason_code: reasonCode ?? row.reason_code }),
      ...(row.status === 'pending' ? { status: 'cancelled', decided_source: 'system', decided_at: sql<Date>`now()` } : {}),
    })
    .where('tenant_id', '=', o.tenantId)
    .where('id', '=', o.platformOrderId)
    .execute();
  // It is known for certain now: a later answer of the report must not take it back.
  const settled = await trx
    .updateTable('platform_outbox')
    .set({ status: 'done', last_error: null })
    .where('tenant_id', '=', o.tenantId)
    .where('platform_order_id', '=', o.platformOrderId)
    .where('kind', '=', 'verify_cancel')
    .where('status', '=', 'queued')
    .returning('id')
    .executeTakeFirst();
  if (rejecting) return { state: 'rejected' };
  const result: PlatformBillCancel =
    row.status === 'pending'
      ? { state: 'cancelled', orderId: null, cancelledItemIds: [] }
      : await cancelPlatformBillTx(trx, { tenantId: o.tenantId, platformOrderId: o.platformOrderId, onRoad: false, reasonCode, actorUserId: null });
  return { ...result, byUs, news: row.cancel_requested_at === null || settled !== undefined, reasonCode, decidedByUserId: row.decided_by_user_id };
}

/**
 * Amd1 item 6 — the platform did not confirm it: the order goes on as if nothing was said.
 * `false` = it was confirmed on another way while the report was being asked.
 */
export async function clearCancelNewsTx(trx: Transaction<DB>, tenantId: string, item: OutboxItem, error: string): Promise<boolean> {
  const { platformOrderId } = item;
  await lockOrder(trx, tenantId, platformOrderId);
  const open = await trx
    .updateTable('platform_outbox')
    .set({ status: 'failed', last_error: error })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', item.id)
    .where('status', '=', 'queued')
    .returning('id')
    .executeTakeFirst();
  if (open === undefined) return false;
  await trx
    .updateTable('platform_orders')
    .set({ cancel_requested_at: null })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', platformOrderId)
    .where('status', 'not in', ['rejected', 'expired', 'cancelled'])
    .execute();
  return true;
}

/** Amd1 item 8 — we want out of an accepted order: the platform is asked first. */
export async function requestPlatformCancelTx(
  trx: Transaction<DB>,
  o: { tenantId: string; platformOrderId: string; reason: string; actorUserId: string },
): Promise<void> {
  const row = await lockOrder(trx, o.tenantId, o.platformOrderId);
  if (row === undefined) throw new RepositoryError('not_found', 'PLATFORM_ORDER_NOT_FOUND');
  if (row.status !== 'accepted') throw new RepositoryError('check', 'INVALID_STATE');
  if (row.cancel_requested_at !== null) throw new RepositoryError('check', 'PLATFORM_ORDER_CANCELLED');
  const bill = await trx
    .selectFrom('orders')
    .select(['status', 'takeaway_stage'])
    .where('tenant_id', '=', o.tenantId)
    .where('platform_order_id', '=', o.platformOrderId)
    .executeTakeFirst();
  // An accepted test order has no bill, but it still has to be taken back on the platform.
  if (bill !== undefined && (bill.status !== 'open' || bill.takeaway_stage !== 'preparing')) {
    throw new RepositoryError('check', 'INVALID_STATE');
  }
  if (await isQueued(trx, o.tenantId, o.platformOrderId, 'cancel')) return;
  await trx
    .updateTable('platform_orders')
    .set({ reason_code: o.reason, decided_by_user_id: o.actorUserId, decided_source: 'user', decided_at: sql<Date>`now()` })
    .where('tenant_id', '=', o.tenantId)
    .where('id', '=', o.platformOrderId)
    .execute();
  await queueOutboxTx(trx, { tenantId: o.tenantId, platformOrderId: o.platformOrderId, kind: 'cancel' });
}

/** The platform refused our cancellation: the order stays, and so must its record. */
export async function dropCancelRequestTx(trx: Transaction<DB>, tenantId: string, platformOrderId: string): Promise<void> {
  await trx
    .updateTable('platform_orders')
    .set({ reason_code: null })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', platformOrderId)
    .where('status', '=', 'accepted')
    .execute();
}

/** K5 — "Platform iptal etti, kapat": only for a cancellation the platform has CONFIRMED. */
export async function closeCancelledOnRoadTx(
  trx: Transaction<DB>,
  o: { tenantId: string; platformOrderId: string; actorUserId: string },
): Promise<{ orderId: string }> {
  const row = await lockOrder(trx, o.tenantId, o.platformOrderId);
  if (row === undefined) throw new RepositoryError('not_found', 'PLATFORM_ORDER_NOT_FOUND');
  if (row.status !== 'accepted') throw new RepositoryError('check', 'INVALID_STATE');
  if (row.cancel_requested_at === null || (await isQueued(trx, o.tenantId, o.platformOrderId, 'verify_cancel'))) {
    throw new PlatformOrderLockedError();
  }
  const result = await cancelPlatformBillTx(trx, { ...o, onRoad: true, reasonCode: row.reason_code });
  if (result.state !== 'cancelled' || result.orderId === null) throw new RepositoryError('check', 'INVALID_STATE');
  // Whoever closed it knows: no second warning about the same package (Amd2 item 2).
  await trx
    .updateTable('platform_orders')
    .set({ acknowledged_version: warningVersion('platform_orders') })
    .where('tenant_id', '=', o.tenantId)
    .where('id', '=', o.platformOrderId)
    .execute();
  return { orderId: result.orderId };
}

/**
 * K5 — what the platform wants to hear when the package moves. `null` = nothing: an
 * ordinary package, a test, or a step this platform does not know.
 */
export async function queueStageNewsTx(
  trx: Transaction<DB>,
  o: { tenantId: string; orderId: string; stage: 'out_for_delivery' | 'delivered' },
): Promise<OutboxKind | null> {
  const row = await trx
    .selectFrom('orders as b')
    .innerJoin('platform_orders as po', (j) => j.onRef('po.id', '=', 'b.platform_order_id').onRef('po.tenant_id', '=', 'b.tenant_id'))
    .select(['po.id', 'po.delivery_mode', 'b.channel'])
    .where('b.tenant_id', '=', o.tenantId)
    .where('b.id', '=', o.orderId)
    .executeTakeFirst();
  if (row === undefined) return null;
  const own = row.delivery_mode === 'vendor';
  const yemeksepeti = row.channel === 'yemeksepeti';
  const kind: OutboxKind | null =
    o.stage === 'delivered'
      ? own && !yemeksepeti ? 'delivered' : null
      : own || (yemeksepeti && row.delivery_mode === 'pickup') ? 'picked_up' : 'prepared';
  if (kind !== null) await queueOutboxTx(trx, { tenantId: o.tenantId, platformOrderId: row.id, kind });
  return kind;
}
