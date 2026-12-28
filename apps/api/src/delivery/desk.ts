import { randomUUID } from 'node:crypto';
import type { Kysely, Transaction } from 'kysely';
import type { Server } from 'socket.io';
import {
  applyPlatformCancelTx,
  closeCancelledOnRoadTx,
  closePlatformOrderTx,
  createOrdersRepository,
  decidePlatformOrderTx,
  openPlatformBillTx,
  readPlatformOrderWork,
  requestPlatformCancelTx,
  withTenant,
  type DB,
  type DecisionSource,
  type PlatformDecision,
} from '@restoran-pos/db';
import {
  KitchenOrderSentPayloadSchema,
  OrderCancelledPayloadSchema,
  OrderCreatedPayloadSchema,
  OrderStatusChangedPayloadSchema,
  RealtimeEventBaseSchema,
  type AuditEventType,
  type PlatformOrderReason,
} from '@restoran-pos/shared-types';
import { writeAudit } from '../audit/writeAudit.js';
import { domainError } from '../errors.js';
import { logger } from '../logger.js';
import { enqueueCancelJob } from '../print/enqueue-cancel-job.js';
import { enqueueKitchenJob } from '../print/enqueue-kitchen-job.js';
import { enqueuePackingJob } from '../print/enqueue-packing-job.js';
import { emitToRole, emitToTenant } from '../realtime/emit.js';
import { platformReason } from './reasons.js';
import { PLATFORM_BILL_TEXTS } from './texts.js';

/**
 * ADR-067 K1, K5, K13 — everything that happens to a platform order inside this program:
 * status, bill, audit and kitchen slip in ONE transaction, then the packing slip and the
 * screens. Used by the staff's buttons, the webhooks and the worker alike, so that the same
 * event has the same consequences wherever it was heard first.
 */
export type NewsSource = 'webhook' | 'poll' | 'system';

export interface DeliveryDesk {
  decide(o: { tenantId: string; platformOrderId: string; decision: PlatformDecision; source: DecisionSource; actorUserId: string | null }): Promise<void>;
  /** The platform said yes. `null` = no bill: a test order, or cancelled meanwhile. */
  open(tenantId: string, platformOrderId: string, settle: (trx: Transaction<DB>) => Promise<void>): Promise<{ orderId: string } | null>;
  close(o: {
    tenantId: string; platformOrderId: string; from: string; to: 'rejected' | 'expired'; reasonCode?: string; source: NewsSource;
    also?: (trx: Transaction<DB>) => Promise<void>;
  }): Promise<boolean>;
  /** The platform itself confirmed the cancellation. */
  cancelled(o: {
    tenantId: string; platformOrderId: string; reasonCode: string | null; source: NewsSource;
    also?: (trx: Transaction<DB>) => Promise<void>;
  }): Promise<void>;
  requestCancel(o: { tenantId: string; platformOrderId: string; reason: PlatformOrderReason; actorUserId: string }): Promise<void>;
  /** K5 — the platform's own courier has picked the package up, or delivered it. */
  courierMoved(o: { tenantId: string; platformOrderId: string; to: 'out_for_delivery' | 'delivered' }): Promise<void>;
  closeOnRoad(o: { tenantId: string; platformOrderId: string; actorUserId: string }): Promise<void>;
  changed(tenantId: string): void;
}

export function createDeliveryDesk(deps: { db: Kysely<DB>; io?: Server | undefined }): DeliveryDesk {
  const { db, io } = deps;

  const changed = (tenantId: string): void => {
    if (io === undefined) return;
    const payload = { event_id: randomUUID(), tenant_id: tenantId, emitted_at: new Date().toISOString() };
    for (const role of ['admin', 'cashier'] as const) {
      emitToRole({ io, eventName: 'platform_orders.changed', payloadSchema: RealtimeEventBaseSchema }, tenantId, role, payload);
    }
  };

  const audit = (
    trx: Transaction<DB>,
    tenantId: string,
    eventType: AuditEventType,
    platformOrderId: string,
    actorUserId: string | null,
    rawPayload: Record<string, unknown>,
  ): Promise<void> =>
    writeAudit(trx, {
      tenantId, eventType, actorUserId, entityType: 'platform_order', entityId: platformOrderId,
      rawPayload: { platform_order_id: platformOrderId, ...rawPayload },
    });

  const platformOf = async (trx: Transaction<DB>, tenantId: string, platformOrderId: string): Promise<string | null> =>
    (await readPlatformOrderWork(trx, tenantId, platformOrderId))?.platform ?? null;

  /** `platform_order.*` says why, `order.cancelled` keeps the history of the bill complete. */
  const auditBillCancelled = (trx: Transaction<DB>, tenantId: string, orderId: string, actorUserId: string | null): Promise<void> =>
    writeAudit(trx, {
      tenantId, eventType: 'order.cancelled', actorUserId, entityType: 'order', entityId: orderId,
      rawPayload: { order_id: orderId, auto: actorUserId === null, reason: null },
    });

  const tellCancelled = (tenantId: string, orderId: string): void => {
    if (io === undefined) return;
    emitToTenant({ io, eventName: 'orders.cancelled', payloadSchema: OrderCancelledPayloadSchema }, tenantId, { orderId });
  };

  return {
    changed,

    async decide(o) {
      await withTenant(db, o.tenantId, async (trx) => {
        if (o.decision.kind === 'reject') {
          const order = await readPlatformOrderWork(trx, o.tenantId, o.platformOrderId);
          if (order !== null && platformReason(order, 'reject', o.decision.reason) === null) throw domainError('PLATFORM_REASON_NOT_ALLOWED', 409);
        }
        await decidePlatformOrderTx(trx, o);
      });
      changed(o.tenantId);
    },

    async open(tenantId, platformOrderId, settle) {
      const result = await withTenant(db, tenantId, async (trx) => {
        const order = await readPlatformOrderWork(trx, tenantId, platformOrderId);
        if (order === null) return null;
        const actorUserId = order.decidedByUserId;
        const actor =
          actorUserId === null
            ? undefined
            : await trx.selectFrom('users').select('username').where('tenant_id', '=', tenantId).where('id', '=', actorUserId).executeTakeFirst();
        const bill = await openPlatformBillTx(trx, {
          tenantId, platformOrderId, actorUserId, actorName: actor?.username ?? null, texts: PLATFORM_BILL_TEXTS,
        });
        const testAccepted = bill === null && order.isTest && order.cancelRequestedAt === null && order.status === 'accepting';
        if (bill === null && !testAccepted) return null;
        await settle(trx);
        await audit(trx, tenantId, 'platform_order.accepted', platformOrderId, actorUserId, {
          order_id: bill?.orderId ?? null, platform: order.platform, source: order.decidedSource, total_cents: order.saleTotalCents,
        });
        if (bill === null) return { orderId: null, items: [], totalCents: 0 };
        const row = await trx
          .selectFrom('orders').select(['order_no', 'total_cents']).where('tenant_id', '=', tenantId).where('id', '=', bill.orderId).executeTakeFirstOrThrow();
        await writeAudit(trx, {
          tenantId, eventType: 'order.created', actorUserId, entityType: 'order', entityId: bill.orderId,
          rawPayload: { order_id: bill.orderId, type: 'takeaway', customer_id: null, total_cents: row.total_cents },
        });
        const items = await createOrdersRepository(trx).claimNewKitchenItemsTx(trx, tenantId, bill.orderId);
        await enqueueKitchenJob(trx, {
          orderId: bill.orderId, tenantId, orderNo: row.order_no, tableCodeSnapshot: null, areaNameSnapshot: null,
          waiterUserId: actorUserId, itemIds: items.map((i) => i.id),
        });
        return { orderId: bill.orderId, items, totalCents: row.total_cents };
      });
      if (result === null) return null;
      changed(tenantId);
      if (result.orderId === null) return null;
      const { orderId, items, totalCents } = result;
      try {
        // As with our own packages: the bill does not depend on this slip.
        await withTenant(db, tenantId, (trx) => enqueuePackingJob(trx, { orderId, tenantId, actorUserId: null, trigger: 'auto' }));
      } catch (err) {
        logger.error({ err, orderId }, '[packing-receipt] enqueue failed');
      }
      if (io !== undefined) {
        emitToTenant({ io, eventName: 'orders.created', payloadSchema: OrderCreatedPayloadSchema }, tenantId, {
          orderId, type: 'takeaway', takeawayStage: 'preparing', total_cents: totalCents,
        });
        if (items.length > 0) {
          emitToRole({ io, eventName: 'kitchen.orderSent', payloadSchema: KitchenOrderSentPayloadSchema }, tenantId, 'kitchen', {
            orderId, orderType: 'takeaway', items: items.map((i) => ({ id: i.id, productName: i.product_name, quantity: i.quantity })),
          });
        }
      }
      return { orderId };
    },

    async close(o) {
      const done = await withTenant(db, o.tenantId, async (trx) => {
        const closed = await closePlatformOrderTx(trx, o);
        await o.also?.(trx);
        if (!closed) return false;
        const order = await readPlatformOrderWork(trx, o.tenantId, o.platformOrderId);
        const said = { platform: order?.platform ?? null, reason: order?.reasonCode ?? null };
        if (o.to === 'rejected') {
          await audit(trx, o.tenantId, 'platform_order.rejected', o.platformOrderId, order?.decidedByUserId ?? null, { ...said, source: order?.decidedSource ?? null });
        } else {
          await audit(trx, o.tenantId, 'platform_order.expired', o.platformOrderId, null, { ...said, source: o.source });
        }
        return true;
      });
      if (done) changed(o.tenantId);
      return done;
    },

    async cancelled(o) {
      const result = await withTenant(db, o.tenantId, async (trx) => {
        const r = await applyPlatformCancelTx(trx, o);
        await o.also?.(trx);
        if (r.state === 'none') return r;
        const order = await readPlatformOrderWork(trx, o.tenantId, o.platformOrderId);
        const platform = order?.platform ?? null;
        if (r.state === 'rejected') {
          await audit(trx, o.tenantId, 'platform_order.rejected', o.platformOrderId, order?.decidedByUserId ?? null, {
            platform, source: order?.decidedSource ?? null, reason: order?.reasonCode ?? null,
          });
          return r;
        }
        // A repeated message about a package that still waits for the manager: said already.
        if (r.state === 'cancelled' || r.news || r.byUs) {
          await audit(
            trx, o.tenantId, r.byUs ? 'platform_order.cancelled_by_us' : 'platform_order.cancelled_by_platform', o.platformOrderId,
            r.byUs ? r.decidedByUserId : null,
            { order_id: r.orderId, platform, source: r.byUs ? 'user' : o.source, reason: r.reasonCode, bill: r.state },
          );
        }
        if (r.state === 'cancelled' && r.orderId !== null) {
          await auditBillCancelled(trx, o.tenantId, r.orderId, r.byUs ? r.decidedByUserId : null);
        }
        return r;
      });
      if (result.state === 'none') return;
      changed(o.tenantId);
      if (result.state !== 'cancelled' || result.orderId === null) return;
      const { orderId, cancelledItemIds } = result;
      if (cancelledItemIds.length > 0) {
        try {
          await withTenant(db, o.tenantId, (trx) =>
            enqueueCancelJob(trx, { tenantId: o.tenantId, orderId, variant: 'order-cancel', itemIds: cancelledItemIds }),
          );
        } catch (err) {
          logger.error({ err, orderId }, '[cancel-receipt] enqueue failed');
        }
      }
      tellCancelled(o.tenantId, orderId);
    },

    async requestCancel(o) {
      await withTenant(db, o.tenantId, async (trx) => {
        const order = await readPlatformOrderWork(trx, o.tenantId, o.platformOrderId);
        if (order !== null && platformReason(order, 'cancel', o.reason) === null) throw domainError('PLATFORM_REASON_NOT_ALLOWED', 409);
        await requestPlatformCancelTx(trx, o);
      });
      changed(o.tenantId);
    },

    async courierMoved(o) {
      const moved = await withTenant(db, o.tenantId, async (trx) => {
        const order = await readPlatformOrderWork(trx, o.tenantId, o.platformOrderId);
        if (order?.status !== 'accepted' || order.deliveryMode !== 'platform' || order.cancelRequestedAt !== null) return null;
        const bill = await trx
          .selectFrom('orders').select(['id', 'takeaway_stage']).where('tenant_id', '=', o.tenantId)
          .where('platform_order_id', '=', o.platformOrderId).where('status', '=', 'open').executeTakeFirst();
        if (bill === undefined) return null;
        const repo = createOrdersRepository(trx);
        let last: 'out_for_delivery' | 'delivered' | null = null;
        // Step by step, as the buttons do it: nothing is delivered that has not left (ADR-017 Amd2).
        for (const [from, to] of [['preparing', 'out_for_delivery'], ['out_for_delivery', 'delivered']] as const) {
          const at: string | null = last ?? bill.takeaway_stage;
          // Somebody was faster: one step further would be a delivery nobody reported.
          if (at === o.to) break;
          if (from !== at) continue;
          const result = await repo.updateTakeawayStage(trx, o.tenantId, bill.id, from, to, null);
          if (result.rowCount === 0) break;
          last = to;
          await writeAudit(trx, {
            tenantId: o.tenantId, eventType: 'order.takeaway_stage_changed', actorUserId: null, entityType: 'order', entityId: bill.id,
            rawPayload: { order_id: bill.id, from_stage: from, to_stage: to, source: 'platform' },
          });
          if (result.payments !== undefined) {
            await writeAudit(trx, {
              tenantId: o.tenantId, eventType: 'order.paid', actorUserId: null, entityType: 'order', entityId: bill.id,
              rawPayload: {
                order_id: bill.id, amount_cents: result.collectedCents,
                payments: result.payments.map((p) => ({ type: p.type, amount_cents: p.amountCents })),
              },
            });
          }
        }
        return last === null ? null : { orderId: bill.id, stage: last };
      });
      if (moved === null) return;
      changed(o.tenantId);
      if (io === undefined) return;
      emitToTenant({ io, eventName: 'orders.statusChanged', payloadSchema: OrderStatusChangedPayloadSchema }, o.tenantId, {
        orderId: moved.orderId, takeawayStage: moved.stage, paid: moved.stage === 'delivered',
      });
    },

    async closeOnRoad(o) {
      const { orderId } = await withTenant(db, o.tenantId, async (trx) => {
        const closed = await closeCancelledOnRoadTx(trx, o);
        await audit(trx, o.tenantId, 'platform_order.closed_on_road', o.platformOrderId, o.actorUserId, {
          order_id: closed.orderId, platform: await platformOf(trx, o.tenantId, o.platformOrderId),
        });
        await auditBillCancelled(trx, o.tenantId, closed.orderId, o.actorUserId);
        return closed;
      });
      changed(o.tenantId);
      tellCancelled(o.tenantId, orderId);
    },
  };
}
