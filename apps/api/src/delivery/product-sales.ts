import type { Kysely, Transaction } from 'kysely';
import {
  dropClosedProductTx,
  listClosedProducts,
  listShopsWithProductsToReopen,
  putClosedProductTx,
  readDeliveryConnection,
  withTenant,
  type DB,
  type DeliveryConnection,
  type DeliveryConnectionRef,
} from '@restoran-pos/db';
import { nextMorning } from '@restoran-pos/shared-domain';
import type { AuditEventType, PlatformMenuProduct, PlatformSale } from '@restoran-pos/shared-types';
import { writeAudit } from '../audit/writeAudit.js';
import { domainError } from '../errors.js';
import { logger } from '../logger.js';
import { describeError } from './describe-error.js';
import { DeliveryPlatformError, mayHaveArrived } from './http.js';

/**
 * ADR-067 Amd11 — a dish has run out: it is closed on the platform from the counter. The
 * platform keeps no time for it, so what we close stays closed until WE open it; and we open by
 * ourselves only what we closed. Our row is therefore written before the request is sent.
 */
export interface MenuOnPlatform {
  /** Every product; `section: null` = guests do not see it in the list. */
  read(connection: DeliveryConnection): Promise<Array<{ id: string; name: string; section: string | null; isOnSale: boolean }>>;
  /** Throws `DeliveryPlatformError` unless the platform has said yes. */
  change(connection: DeliveryConnection, productId: string, isOnSale: boolean): Promise<void>;
}

const LATE_MS = 10 * 60_000;

/**
 * One change at a time in a shop: the platform refuses two at once, and the row and the request
 * of one press must not mix with those of another, or of the morning.
 */
const lines = new Map<string, Promise<unknown>>();
function inLine<T>(connectionId: string, run: () => Promise<T>): Promise<T> {
  const mine = (lines.get(connectionId) ?? Promise.resolve()).then(run, run);
  const settled = mine.catch(() => undefined).finally(() => {
    if (lines.get(connectionId) === settled) lines.delete(connectionId);
  });
  lines.set(connectionId, settled);
  return mine;
}

/** The platform said no, or the product was read again and had not changed. */
class NotChanged extends Error {
  constructor(readonly reason: unknown) {
    super('not changed');
  }
}

async function change(menu: MenuOnPlatform, connection: DeliveryConnection, productId: string, isOnSale: boolean): Promise<void> {
  try {
    await menu.change(connection, productId, isOnSale);
  } catch (err) {
    if (!mayHaveArrived(err)) throw new NotChanged(err);
    const now = await menu.read(connection).catch(() => null);
    if (now === null) throw err;
    if (now.find((p) => p.id === productId)?.isOnSale !== isOnSale) throw new NotChanged(err);
  }
}

const audit = (
  trx: Transaction<DB>, c: DeliveryConnection, eventType: AuditEventType, actorUserId: string | null, product: { id: string; name: string }, more: object,
): Promise<void> =>
  writeAudit(trx, {
    tenantId: c.tenantId, eventType, actorUserId, entityType: 'platform_connection', entityId: c.connectionId,
    rawPayload: { connection_id: c.connectionId, platform: c.platform, external_product_id: product.id, product_name: product.name.slice(0, 200), ...more },
  });

export async function readMenu(db: Kysely<DB>, menu: MenuOnPlatform, c: DeliveryConnection): Promise<PlatformMenuProduct[]> {
  const products = await menu.read(c);
  const closed = new Map((await withTenant(db, c.tenantId, (trx) => listClosedProducts(trx, c))).map((p) => [p.externalProductId, p]));
  return products.flatMap((p) => {
    if (p.section === null) return [];
    // On sale again through the platform's own screen: our row says nothing any more.
    const own = p.isOnSale ? undefined : closed.get(p.id);
    return [{
      externalProductId: p.id, name: p.name, section: p.section, isOnSale: p.isOnSale,
      isClosedByUs: own !== undefined, reopenAt: own?.reopenAt?.toISOString() ?? null,
    }];
  });
}

export function setSale(
  db: Kysely<DB>, menu: MenuOnPlatform, c: DeliveryConnection, o: { productId: string; sale: PlatformSale; actorUserId: string; now: Date },
): Promise<void> {
  const inTenant = <T>(run: (trx: Transaction<DB>) => Promise<T>): Promise<T> => withTenant(db, c.tenantId, run);
  return inLine(c.connectionId, async () => {
    // Read first: the number has to belong to this shop, and what was closed on the platform's
    // own screen must not become ours.
    const product = (await menu.read(c)).find((p) => p.id === o.productId && p.section !== null);
    const own = (await inTenant((trx) => listClosedProducts(trx, c))).find((p) => p.externalProductId === o.productId);
    if (product === undefined) throw domainError('DELIVERY_PRODUCT_CHANGED', 409);
    try {
      if (o.sale === 'on') {
        if (!product.isOnSale) await change(menu, c, product.id, true);
        await inTenant(async (trx) => {
          await dropClosedProductTx(trx, c, product.id);
          if (!product.isOnSale) await audit(trx, c, 'platform_connection.product_opened', o.actorUserId, product, { reason: 'staff' });
        });
        return;
      }
      if (!product.isOnSale && own === undefined) throw domainError('DELIVERY_PRODUCT_CHANGED', 409);
      const reopenAt = o.sale === 'off' ? null : nextMorning(o.now);
      await inTenant((trx) => putClosedProductTx(trx, { ...c, externalProductId: product.id, reopenAt, closedByUserId: o.actorUserId }));
      if (product.isOnSale) await change(menu, c, product.id, false);
      await inTenant((trx) => audit(trx, c, 'platform_connection.product_closed', o.actorUserId, product, { reopen_at: reopenAt?.toISOString() ?? null }));
    } catch (err) {
      if (!(err instanceof NotChanged)) throw err;
      // Still on sale: a row left behind would one day open what the restaurant closes itself.
      if (o.sale !== 'on') await inTenant((trx) => dropClosedProductTx(trx, c, product.id));
      throw err.reason;
    }
  });
}

/** Every minute: what was closed "for today" goes on sale again. Never throws. */
export async function reopenProducts(deps: {
  db: Kysely<DB>; menu: MenuOnPlatform | null; isLocked: (tenantId: string) => boolean; alarm: (key: string, message: string) => void; now: Date;
}): Promise<void> {
  const { db, menu, alarm, now } = deps;
  const reopenIn = async (ref: DeliveryConnectionRef): Promise<void> => {
    const { connection, closed } = await withTenant(db, ref.tenantId, async (trx) => ({
      connection: await readDeliveryConnection(trx, ref), closed: await listClosedProducts(trx, ref),
    }));
    const due = closed.filter((p) => p.reopenAt !== null && p.reopenAt <= now);
    if (connection === null || due.length === 0) return;
    const failed = (code: string): void => {
      const message = `[delivery] ${connection.platform}: tükendi diye kapatılan ürün yeniden açılamıyor (${code})`;
      logger.warn({ platform: connection.platform, connectionId: ref.connectionId, code }, message);
      if (due.some((p) => now.getTime() - p.reopenAt!.getTime() >= LATE_MS)) alarm(ref.connectionId, message);
    };
    try {
      if (menu === null) throw new DeliveryPlatformError('PLATFORM_OFF');
      const products = new Map((await menu.read(connection)).map((p) => [p.id, p]));
      for (const { externalProductId: id } of due) {
        const product = products.get(id);
        try {
          if (product !== undefined && !product.isOnSale) await change(menu, connection, id, true);
        } catch (err) {
          const cause = err instanceof NotChanged ? err.reason : err;
          if (!(cause instanceof DeliveryPlatformError)) throw cause;
          failed(cause.code);
          continue;
        }
        await withTenant(db, ref.tenantId, async (trx) => {
          // Deleted there, or open already: nothing was done.
          if ((await dropClosedProductTx(trx, ref, id)) && product !== undefined && !product.isOnSale) {
            await audit(trx, connection, 'platform_connection.product_opened', null, product, { reason: 'time' });
          }
        });
      }
    } catch (err) {
      if (!(err instanceof DeliveryPlatformError)) throw err;
      failed(err.code);
    }
  };
  try {
    const refs = (await listShopsWithProductsToReopen(db)).filter((ref) => !deps.isLocked(ref.tenantId));
    await Promise.all(
      refs.map((ref) =>
        inLine(ref.connectionId, () => reopenIn(ref)).catch((err: unknown) => {
          logger.error({ err: describeError(err), connectionId: ref.connectionId }, '[delivery] kapatılan ürünlere bakılamadı');
          alarm(ref.connectionId, '[delivery] kapatılan ürünlere bakılamadı');
        }),
      ),
    );
  } catch (err) {
    logger.error({ err: describeError(err) }, '[delivery] açılacak ürünler okunamadı');
    alarm('', '[delivery] açılacak ürünler okunamadı');
  }
}
