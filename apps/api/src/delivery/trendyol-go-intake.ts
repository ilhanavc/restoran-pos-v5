import type { Kysely } from 'kysely';
import { z } from 'zod';
import { noteCancelledItemsTx, readKnownPlatformOrders, withTenant, type CancelledItem, type DB, type DeliveryConnection, type KnownPlatformOrder } from '@restoran-pos/db';
import { normalizeTrendyolGoOrder, type DeliveryOrderLine } from '@restoran-pos/shared-domain';
import { logger } from '../logger.js';
import type { DeliveryDesk } from './desk.js';
import { storeOrder } from './ingest.js';
import type { TrendyolGoPackageBody } from './schemas.js';
import { TRENDYOL_GO_CANCELLED, trendyolGoCancelReason } from './trendyol-go-client.js';

const OVER: readonly string[] = ['rejected', 'expired', 'cancelled'];
/** What the platform's own courier has done with the package. */
const COURIER = { Shipped: 'out_for_delivery', Delivered: 'delivered' } as const;
const STAGES: readonly (string | null)[] = ['preparing', 'out_for_delivery', 'delivered'];

/** K5, Amd3 item 3: only the platform's courier moves a package here; ours is moved by our own buttons. */
function courierStage(known: KnownPlatformOrder, packageStatus: string): 'out_for_delivery' | 'delivered' | null {
  const to = COURIER[packageStatus as keyof typeof COURIER] as (typeof COURIER)[keyof typeof COURIER] | undefined;
  if (to === undefined || known.status !== 'accepted' || known.deliveryMode !== 'platform' || known.cancelRequested) return null;
  const at = STAGES.indexOf(known.openStage);
  return at >= 0 && at < STAGES.indexOf(to) ? to : null;
}

/** Only what tells a cancelled unit from a live one; the rest of the package may be anything. */
const UnitsSchema = z.object({
  lines: z.array(z.object({ productId: z.number(), items: z.array(z.object({ isCancelled: z.boolean().nullish() })) })),
});

/**
 * Amd8 — units of an accepted order that the platform itself calls cancelled, per product and
 * never more than were ordered here (some may have been gone before the order came). A line that
 * is merely missing says nothing. `null` = nothing more than we know already.
 */
export function newlyCancelledItems(known: KnownPlatformOrder, value: unknown): CancelledItem[] | null {
  if (known.status !== 'accepted' || known.openStage === null || known.cancelRequested) return null;
  const read = UnitsSchema.safeParse(value);
  if (!read.success) return null;
  const live = new Map<string, number>();
  const cancelled = new Map<string, number>();
  for (const line of read.data.lines) {
    const id = String(line.productId);
    const gone = line.items.filter((unit) => unit.isCancelled === true).length;
    cancelled.set(id, (cancelled.get(id) ?? 0) + gone);
    live.set(id, (live.get(id) ?? 0) + line.items.length - gone);
  }
  const ordered = new Map<string, CancelledItem>();
  for (const line of known.items as DeliveryOrderLine[]) {
    if (line.kind !== 'food' || line.externalProductId === null) continue;
    const before = ordered.get(line.externalProductId);
    ordered.set(line.externalProductId, { name: before?.name ?? line.name ?? '', quantity: (before?.quantity ?? 0) + line.quantity });
  }
  const gone = [...ordered].flatMap(([id, { name, quantity }]) => {
    const missing = Math.min(quantity - (live.get(id) ?? 0), cancelled.get(id) ?? 0);
    return missing > 0 ? [{ name, quantity: missing }] : [];
  });
  const count = (items: readonly CancelledItem[]): number => items.reduce((sum, item) => sum + item.quantity, 0);
  const now = count(gone);
  const before = count(known.cancelledItems);
  const isOther = now === before && gone.some((g) => known.cancelledItems.find((k) => k.name === g.name)?.quantity !== g.quantity);
  return now > before || isOther ? gone : null;
}

/** Does the platform know more than we do? Asked for every package of every look at the list (K7). */
export function isTrendyolGoNews(known: KnownPlatformOrder, packageStatus: string): boolean {
  if (TRENDYOL_GO_CANCELLED.includes(packageStatus)) return !known.cancelRequested && !OVER.includes(known.status);
  return (packageStatus !== 'Created' && known.status === 'pending') || courierStage(known, packageStatus) !== null;
}

/**
 * K6.1, K7 — one package, read from the platform with the key of this restaurant. The same
 * consequences whether a webhook pointed at it or the list of the last hours.
 */
export async function takeTrendyolGoPackage(
  deps: { db: Kysely<DB>; desk: DeliveryDesk },
  connection: DeliveryConnection,
  body: TrendyolGoPackageBody,
  source: 'webhook' | 'poll',
): Promise<{ created: boolean }> {
  const { db, desk } = deps;
  const { tenantId } = connection;
  const cancelled = TRENDYOL_GO_CANCELLED.includes(body.packageStatus);
  const reasonCode = trendyolGoCancelReason(body);
  const heard = (platformOrderId: string): Promise<void> => desk.cancelled({ tenantId, platformOrderId, reasonCode, source });
  const known = (await withTenant(db, tenantId, (trx) => readKnownPlatformOrders(trx, connection, [body.id]))).get(body.id);
  // Accepted by us, and their list still says "new": it is not a new order.
  if (known !== undefined && (body.packageStatus !== 'Created' || known.status === 'accepted')) {
    // First of all: a cancelled package may hold nothing that can still be read as an order.
    if (cancelled) await heard(known.id);
    else {
      // Accepted on the tablet while it waited here. Our own acceptance is `accepting` by now.
      await desk.close({ tenantId, platformOrderId: known.id, from: 'pending', to: 'expired', reasonCode: 'HANDLED_ELSEWHERE', source });
      const to = courierStage(known, body.packageStatus);
      if (to !== null) await desk.courierMoved({ tenantId, platformOrderId: known.id, to });
      const gone = newlyCancelledItems(known, body);
      if (gone !== null && (await withTenant(db, tenantId, (trx) => noteCancelledItemsTx(trx, { tenantId, id: known.id, items: gone, before: known.cancelledItems })))) {
        logger.info({ platform: 'trendyol_go', platformOrderId: known.id, source }, '[delivery] platformda ürün iptal edildi');
        desk.changed(tenantId);
      }
    }
    return { created: false };
  }
  // Cancelled, unknown and empty throws on purpose: the older request may have read the
  // package before the cancellation and be about to write it. The repeat finds it.
  const order = normalizeTrendyolGoOrder(body);
  const closed = cancelled
    ? ({ status: 'cancelled', reasonCode } as const)
    : body.packageStatus === 'Created' ? null : ({ status: 'expired', reasonCode: 'HANDLED_ELSEWHERE' } as const);
  const stored = await withTenant(db, tenantId, (trx) => storeOrder(trx, connection, order, { callbackUrls: null, closed }));
  // The same package arrived twice at once, and the other one was not cancelled yet.
  if (cancelled && !stored.created) await heard(stored.id);
  logger.info({ platform: 'trendyol_go', platformOrderId: stored.id, created: stored.created, cancelled, source }, '[delivery] order received');
  return { created: stored.created };
}
