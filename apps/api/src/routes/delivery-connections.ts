import { randomUUID } from 'node:crypto';
import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import type { Kysely, Transaction } from 'kysely';
import { z } from 'zod';
import {
  RepositoryError,
  arePrintersOnline,
  insertPlatformConnection,
  listPlatformConnections,
  listPlatformProducts,
  lockPlatformConnection,
  moveShopClosingTx,
  provePlatformConnection,
  readDeliveryConnection,
  setPlatformProductLinkTx,
  setShopPauseTx,
  updatePlatformConnection,
  withTenant,
  type DB,
  type DeliveryConnection,
  type PlatformConnectionRow,
} from '@restoran-pos/db';
import { nextMorning } from '@restoran-pos/shared-domain';
import {
  PlatformConnectionUpdateRequestSchema,
  PlatformCredentialsRequestSchema,
  PlatformPauseRequestSchema,
  PlatformProductLinkRequestSchema,
  PlatformSaleRequestSchema,
  TrendyolGoConnectRequestSchema,
  YemeksepetiConnectRequestSchema,
  type AuditEventType,
  type PlatformConnection,
  type PlatformConnectionUpdateRequest,
  type PlatformConnectionsResponse,
  type PlatformCredentialsRequest,
  type PlatformMenuResponse,
  type PlatformPauseRequest,
  type PlatformProductLinkRequest,
  type PlatformProductsResponse,
  type PlatformSaleRequest,
  type PlatformShop,
  type PlatformShopsResponse,
  type TrendyolGoConnectRequest,
  type TrendyolGoConnectResponse,
  type YemeksepetiConnectRequest,
} from '@restoran-pos/shared-types';
import { writeAudit } from '../audit/writeAudit.js';
import { CREDENTIALS_KEY_VERSION, type DeliveryConfig } from '../delivery/config.js';
import type { DeliveryDesk } from '../delivery/desk.js';
import { readMenu, setSale } from '../delivery/product-sales.js';
import {
  DeliveryPlatformError,
  createTrendyolGoMenu,
  createTrendyolGoShops,
  fetchTrendyolGoStores,
  sealTrendyolGoCredentials,
  type TrendyolGoCredentials,
} from '../delivery/trendyol-go-client.js';
import { domainError } from '../errors.js';
import { logger } from '../logger.js';
import { authenticate } from '../middleware/authenticate.js';
import { authorize } from '../middleware/authorize.js';
import { validateBody, validateParams } from '../middleware/validate.js';

/**
 * ADR-067 K6.3, K14, Amd2 — the shops of a restaurant on the delivery platforms. Admin only;
 * stopping the automatic acceptance is open to the cashier. A Trendyol Go shop is written
 * only after it has been read with the key that was typed; a key is never sent back.
 */
export interface DeliveryConnectionsRouterDeps {
  db: Kysely<DB>;
  accessSecret: string;
  /** `null` → the ordinary 404. */
  config: DeliveryConfig | null;
  desk: DeliveryDesk | null;
  fetch?: typeof fetch;
  kick?: (tenantId: string) => void;
  /** Amd11 — of the worker: closes or opens the shop now, not at its next round. */
  guardShop?: (connectionId: string) => Promise<void>;
}

const idParamSchema = z.object({ id: z.string().uuid() });

const toDto = (r: PlatformConnectionRow): PlatformConnection => ({
  id: r.id,
  platform: r.platform as PlatformConnection['platform'],
  supplierId: r.external_supplier_id,
  vendorId: r.external_vendor_id,
  status: r.status as PlatformConnection['status'],
  verified: r.verified_at !== null,
  autoAccept: r.auto_accept,
  autoAcceptPrepMinutes: r.auto_accept_prep_minutes,
  closeWhenOffline: r.close_when_offline,
});

/** Amd11 — the break of a shop that takes orders here, while it lasts. */
export const pausedUntil = (r: Pick<PlatformConnectionRow, 'status' | 'shop_paused_until'>): string | null =>
  r.status === 'active' && r.shop_paused_until !== null && r.shop_paused_until.getTime() > Date.now() ? r.shop_paused_until.toISOString() : null;
/** Closed during a break that has ended: not opened yet (an error there, its hours, the printers). */
export const isPauseOver = (r: PlatformConnectionRow): boolean =>
  r.shop_closing_since !== null && r.shop_paused_until !== null && pausedUntil(r) === null && r.shop_paused_until >= r.shop_closing_since;
/** Only Trendyol Go lets us close a product; the other platform has to allow it first. */
const isSold = (r: PlatformConnectionRow): boolean => r.platform === 'trendyol_go' && r.status === 'active' && r.verified_at !== null;
const toShop = (r: PlatformConnectionRow): PlatformShop => ({
  connectionId: r.id,
  platform: r.platform as PlatformShop['platform'],
  state: r.shop_closing === 'closed' ? (isPauseOver(r) ? 'opening' : 'closed') : pausedUntil(r) === null ? 'open' : 'closing',
  pausedUntil: pausedUntil(r),
});

/** A shop is taken, here or elsewhere: which of the two is not said (K6.3). */
const isTaken = (err: unknown): boolean =>
  (err instanceof RepositoryError && err.cause === 'unique') || (err as { code?: unknown } | null)?.code === '23505';

export function deliveryConnectionsRouter(deps: DeliveryConnectionsRouterDeps): Router {
  const router = Router();
  const { db, config, desk } = deps;
  if (config === null || desk === null) return router;

  // Each try is a request to the platform with a key somebody typed.
  const keyLimiter = rateLimit({
    windowMs: 60_000,
    limit: 10,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: (req) => req.user!.tenantId,
    handler: (_req, _res, next) => next(domainError('DELIVERY_RATE_LIMITED', 429)),
  });

  const handled =
    (run: (req: Request, res: Response, ctx: { tenantId: string; userId: string }) => Promise<void>): RequestHandler =>
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = req.user!;
        await run(req, res, { tenantId, userId });
      } catch (err) {
        if (err instanceof RepositoryError && err.messageKey === 'DELIVERY_PRODUCT_NOT_FOUND') next(domainError(err.messageKey, 404));
        else if (isTaken(err)) next(domainError('DELIVERY_SHOP_UNAVAILABLE', 409));
        else if (err instanceof DeliveryPlatformError) {
          logger.warn({ code: err.code }, '[delivery] bağlantı denemesi başarısız');
          next(['HTTP_401', 'HTTP_403'].includes(err.code) ? domainError('DELIVERY_KEY_REFUSED', 409) : domainError('DELIVERY_PLATFORM_UNREACHABLE', 503));
        } else next(err);
      }
    };

  const audit = (
    trx: Transaction<DB>, ctx: { tenantId: string; userId: string }, eventType: AuditEventType, row: Pick<PlatformConnectionRow, 'id' | 'platform'>, more: object = {},
  ): Promise<void> =>
    writeAudit(trx, {
      tenantId: ctx.tenantId, eventType, actorUserId: ctx.userId, entityType: 'platform_connection', entityId: row.id,
      rawPayload: { connection_id: row.id, platform: row.platform, ...more },
    });

  const reread = async (tenantId: string, id: string): Promise<PlatformConnection> => {
    const row = await withTenant(db, tenantId, (trx) => lockPlatformConnection(trx, tenantId, id));
    if (row === null) throw domainError('DELIVERY_CONNECTION_NOT_FOUND', 404);
    return toDto(row);
  };

  const seal = (tenantId: string, connectionId: string, credentials: TrendyolGoCredentials) => ({
    sealed: sealTrendyolGoCredentials(config.trendyolGo!.credentialsKey, { tenantId, connectionId }, credentials),
    keyVersion: CREDENTIALS_KEY_VERSION,
  });

  router.get(
    '/',
    authenticate(deps.accessSecret),
    authorize(['admin']),
    handled(async (_req, res, { tenantId }) => {
      const rows = await withTenant(db, tenantId, (trx) => listPlatformConnections(trx, tenantId));
      const body: PlatformConnectionsResponse = {
        data: {
          available: [...(config.yemeksepeti === null ? [] : (['yemeksepeti'] as const)), ...(config.trendyolGo === null ? [] : (['trendyol_go'] as const))],
          connections: rows.map(toDto),
        },
      };
      res.status(200).json(body);
    }),
  );

  router.post(
    '/trendyol-go',
    authenticate(deps.accessSecret),
    authorize(['admin']),
    keyLimiter,
    validateBody(TrendyolGoConnectRequestSchema),
    handled(async (req, res, ctx) => {
      if (config.trendyolGo === null) throw domainError('DELIVERY_CONNECTION_NOT_FOUND', 404);
      const { supplierId, storeId, apiKey, apiSecret } = req.body as TrendyolGoConnectRequest;
      const credentials = { apiKey, apiSecret };
      const stores = await fetchTrendyolGoStores({ config: config.trendyolGo, fetch: deps.fetch ?? fetch }, supplierId, credentials);
      const store = storeId === undefined && stores.length === 1 ? stores[0] : stores.find((s) => s.id === storeId);
      if (store === undefined && (storeId !== undefined || stores.length === 0)) throw domainError('DELIVERY_STORE_NOT_FOUND', 409);
      if (store === undefined) {
        const choose: TrendyolGoConnectResponse = { data: { kind: 'choose', stores } };
        res.status(200).json(choose);
        return;
      }
      const id = randomUUID();
      await withTenant(db, ctx.tenantId, async (trx) => {
        await insertPlatformConnection(trx, {
          id, tenantId: ctx.tenantId, platform: 'trendyol_go', supplierId, vendorId: store.id, credentials: seal(ctx.tenantId, id, credentials),
        });
        if (!(await provePlatformConnection(trx, id))) throw new Error(`delivery connection was not stamped connection=${id}`);
        await audit(trx, ctx, 'platform_connection.created', { id, platform: 'trendyol_go' });
      });
      const body: TrendyolGoConnectResponse = { data: { kind: 'connected', connection: await reread(ctx.tenantId, id) } };
      res.status(201).json(body);
    }),
  );

  router.post(
    '/yemeksepeti',
    authenticate(deps.accessSecret),
    authorize(['admin']),
    validateBody(YemeksepetiConnectRequestSchema),
    handled(async (req, res, ctx) => {
      if (config.yemeksepeti === null) throw domainError('DELIVERY_CONNECTION_NOT_FOUND', 404);
      const { vendorId } = req.body as YemeksepetiConnectRequest;
      const id = randomUUID();
      await withTenant(db, ctx.tenantId, async (trx) => {
        await insertPlatformConnection(trx, { id, tenantId: ctx.tenantId, platform: 'yemeksepeti', supplierId: null, vendorId, credentials: null });
        await audit(trx, ctx, 'platform_connection.created', { id, platform: 'yemeksepeti' });
      });
      res.status(201).json({ data: { connection: await reread(ctx.tenantId, id) } });
    }),
  );

  router.patch(
    '/:id',
    authenticate(deps.accessSecret),
    authorize(['admin']),
    validateParams(idParamSchema),
    validateBody(PlatformConnectionUpdateRequestSchema),
    handled(async (req, res, ctx) => {
      const id = req.params['id'] as string;
      const change = req.body as PlatformConnectionUpdateRequest;
      await withTenant(db, ctx.tenantId, async (trx) => {
        const before = await lockPlatformConnection(trx, ctx.tenantId, id);
        if (before === null) throw domainError('DELIVERY_CONNECTION_NOT_FOUND', 404);
        const verified = before.verified_at !== null;
        if (change.status !== undefined && change.status !== 'off' && !verified) throw domainError('DELIVERY_NOT_VERIFIED', 409);
        if (change.vendorId !== undefined && (verified || before.platform !== 'yemeksepeti')) throw domainError('DELIVERY_SHOP_FIXED', 409);
        const guarded = change.closeWhenOffline ?? before.close_when_offline;
        // Amd10 — without a printer that has ever answered, the shop would be closed three minutes from now.
        if (guarded && !before.close_when_offline && !(await arePrintersOnline(trx, ctx.tenantId))) throw domainError('DELIVERY_PRINTER_OFFLINE', 409);
        await updatePlatformConnection(trx, ctx.tenantId, id, change);
        if (guarded !== before.close_when_offline) {
          await audit(trx, ctx, 'platform_connection.close_when_offline_changed', before, { close_when_offline: guarded });
        }
        if (change.status !== undefined && change.status !== before.status) {
          await audit(trx, ctx, 'platform_connection.status_changed', before, { from_status: before.status, to_status: change.status });
        }
        const auto = change.autoAccept ?? before.auto_accept;
        const minutes = change.autoAcceptPrepMinutes ?? before.auto_accept_prep_minutes;
        if (auto !== before.auto_accept || minutes !== before.auto_accept_prep_minutes) {
          await audit(trx, ctx, 'platform_connection.auto_accept_changed', before, { auto_accept: auto, prep_minutes: minutes });
        }
      });
      desk.changed(ctx.tenantId);
      deps.kick?.(ctx.tenantId);
      res.status(200).json({ data: { connection: await reread(ctx.tenantId, id) } });
    }),
  );

  router.put(
    '/:id/credentials',
    authenticate(deps.accessSecret),
    authorize(['admin']),
    keyLimiter,
    validateParams(idParamSchema),
    validateBody(PlatformCredentialsRequestSchema),
    handled(async (req, res, ctx) => {
      const id = req.params['id'] as string;
      const credentials = req.body as PlatformCredentialsRequest;
      const shop = await reread(ctx.tenantId, id);
      if (config.trendyolGo === null || shop.platform !== 'trendyol_go' || shop.supplierId === null) throw domainError('DELIVERY_CONNECTION_NOT_FOUND', 404);
      // The new key has to open the SAME shop.
      const stores = await fetchTrendyolGoStores({ config: config.trendyolGo, fetch: deps.fetch ?? fetch }, shop.supplierId, credentials);
      if (!stores.some((s) => s.id === shop.vendorId)) throw domainError('DELIVERY_STORE_NOT_FOUND', 409);
      await withTenant(db, ctx.tenantId, async (trx) => {
        await updatePlatformConnection(trx, ctx.tenantId, id, { credentials: seal(ctx.tenantId, id, credentials) });
        await audit(trx, ctx, 'platform_connection.credentials_changed', { id, platform: shop.platform });
      });
      res.status(200).json({ data: { connection: await reread(ctx.tenantId, id) } });
    }),
  );

  // K10 — optional in every case: an order with unknown products is cooked under the
  // platform's names.
  router.get(
    '/:id/products',
    authenticate(deps.accessSecret),
    authorize(['admin']),
    validateParams(idParamSchema),
    handled(async (req, res, { tenantId }) => {
      const { id } = await reread(tenantId, req.params['id'] as string);
      const products = await withTenant(db, tenantId, (trx) => listPlatformProducts(trx, tenantId, id));
      const body: PlatformProductsResponse = { data: { products } };
      res.status(200).json(body);
    }),
  );

  router.put(
    '/:id/product-link',
    authenticate(deps.accessSecret),
    authorize(['admin']),
    validateParams(idParamSchema),
    validateBody(PlatformProductLinkRequestSchema),
    handled(async (req, res, ctx) => {
      const { externalProductId, link } = req.body as PlatformProductLinkRequest;
      await withTenant(db, ctx.tenantId, async (trx) => {
        const shop = await lockPlatformConnection(trx, ctx.tenantId, req.params['id'] as string);
        if (shop === null) throw domainError('DELIVERY_CONNECTION_NOT_FOUND', 404);
        if (!(await setPlatformProductLinkTx(trx, { tenantId: ctx.tenantId, connectionId: shop.id, externalProductId, link }))) return;
        await writeAudit(trx, {
          tenantId: ctx.tenantId, eventType: 'platform_product_link.changed', actorUserId: ctx.userId, entityType: 'platform_connection', entityId: shop.id,
          rawPayload: {
            connection_id: shop.id, platform: shop.platform, external_product_id: externalProductId, product_id: link?.productId ?? null, variant_id: link?.variantId ?? null,
          },
        });
      });
      res.status(204).end();
    }),
  );

  // Amd11 — a dish has run out, or the kitchen needs a break. Whoever may accept an order may
  // also stop the next one.
  const salesLimiter = rateLimit({
    windowMs: 60_000,
    limit: 60,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: (req) => req.user!.tenantId,
    handler: (_req, _res, next) => next(domainError('DELIVERY_RATE_LIMITED', 429)),
  });
  const platformDeps = config.trendyolGo && { config: config.trendyolGo, fetch: deps.fetch ?? fetch };
  const menu = platformDeps && createTrendyolGoMenu(platformDeps);
  const lookAtShop = platformDeps && createTrendyolGoShops(platformDeps);

  const readShop = async (tenantId: string, id: string): Promise<{ row: PlatformConnectionRow; connection: DeliveryConnection }> => {
    const found = await withTenant(db, tenantId, async (trx) => ({
      row: await lockPlatformConnection(trx, tenantId, id), connection: await readDeliveryConnection(trx, { tenantId, connectionId: id }),
    }));
    if (found.row === null || found.connection === null || !isSold(found.row)) throw domainError('DELIVERY_CONNECTION_NOT_FOUND', 404);
    return { row: found.row, connection: found.connection };
  };

  router.get(
    '/shops',
    authenticate(deps.accessSecret),
    authorize(['admin', 'cashier']),
    handled(async (_req, res, { tenantId }) => {
      const rows = await withTenant(db, tenantId, (trx) => listPlatformConnections(trx, tenantId));
      const body: PlatformShopsResponse = { data: { shops: menu === null ? [] : rows.filter(isSold).map(toShop) } };
      res.status(200).json(body);
    }),
  );

  router.get(
    '/:id/menu',
    authenticate(deps.accessSecret),
    authorize(['admin', 'cashier']),
    salesLimiter,
    validateParams(idParamSchema),
    handled(async (req, res, { tenantId }) => {
      if (menu === null) throw domainError('DELIVERY_CONNECTION_NOT_FOUND', 404);
      const { connection } = await readShop(tenantId, req.params['id'] as string);
      const body: PlatformMenuResponse = { data: { products: await readMenu(db, menu, connection) } };
      res.status(200).json(body);
    }),
  );

  router.put(
    '/:id/sale',
    authenticate(deps.accessSecret),
    authorize(['admin', 'cashier']),
    salesLimiter,
    validateParams(idParamSchema),
    validateBody(PlatformSaleRequestSchema),
    handled(async (req, res, ctx) => {
      if (menu === null) throw domainError('DELIVERY_CONNECTION_NOT_FOUND', 404);
      const { connection } = await readShop(ctx.tenantId, req.params['id'] as string);
      const { externalProductId, sale } = req.body as PlatformSaleRequest;
      await setSale(db, menu, connection, { productId: externalProductId, sale, actorUserId: ctx.userId, now: new Date() });
      res.status(204).end();
    }),
  );

  router.put(
    '/:id/pause',
    authenticate(deps.accessSecret),
    authorize(['admin', 'cashier']),
    salesLimiter,
    validateParams(idParamSchema),
    validateBody(PlatformPauseRequestSchema),
    handled(async (req, res, ctx) => {
      const id = req.params['id'] as string;
      const { pause } = req.body as PlatformPauseRequest;
      const { row, connection } = await readShop(ctx.tenantId, id);
      if (lookAtShop === null) throw domainError('DELIVERY_CONNECTION_NOT_FOUND', 404);
      const now = new Date();
      // Closed by the restaurant on the platform's screen, or outside its hours: there is nothing
      // to close, and "the break is over" must not open it.
      const view = pause === 'none' ? null : await lookAtShop(connection, now);
      if (view !== null && row.shop_closing === null && (view.state !== 'open' || !view.isWorkingTime)) throw domainError('DELIVERY_SHOP_NOT_OPEN', 409);
      await withTenant(db, ctx.tenantId, async (trx) => {
        const before = await lockPlatformConnection(trx, ctx.tenantId, id);
        if (before === null || !isSold(before)) throw domainError('DELIVERY_CONNECTION_NOT_FOUND', 404);
        if (pause === 'none' && pausedUntil(before) === null) return;
        const until = pause === 'none' ? now : pause === 'until_morning' ? nextMorning(now) : new Date(now.getTime() + (pause === 'hour' ? 60 : 30) * 60_000);
        // We had closed it, and somebody opened it there: the old mark would say that it is closed.
        // Only the mark that was there before we looked; a newer one belongs to somebody's break.
        const isOldMark = row.shop_closing === 'closed' && before.shop_closing_since?.getTime() === row.shop_closing_since?.getTime();
        if (view?.state === 'open' && isOldMark && (await moveShopClosingTx(trx, connection, 'closed', null, now))) {
          await audit(trx, ctx, 'platform_connection.shop_opened', before, { reason: 'already_open' });
        }
        await setShopPauseTx(trx, connection, until);
        await audit(trx, ctx, 'platform_connection.pause_changed', before, { paused_until: pause === 'none' ? null : until.toISOString() });
      });
      desk.changed(ctx.tenantId);
      await deps.guardShop?.(id);
      const after = await withTenant(db, ctx.tenantId, (trx) => lockPlatformConnection(trx, ctx.tenantId, id));
      if (after === null) throw domainError('DELIVERY_CONNECTION_NOT_FOUND', 404);
      res.status(200).json({ data: { shop: toShop(after) } });
    }),
  );

  // K14 — the kitchen is full: one press on the screen of the orders. Switching it on again is
  // the admin's (PATCH above).
  router.post(
    '/:id/stop-auto-accept',
    authenticate(deps.accessSecret),
    authorize(['admin', 'cashier']),
    validateParams(idParamSchema),
    handled(async (req, res, ctx) => {
      const id = req.params['id'] as string;
      await withTenant(db, ctx.tenantId, async (trx) => {
        const before = await lockPlatformConnection(trx, ctx.tenantId, id);
        if (before === null) throw domainError('DELIVERY_CONNECTION_NOT_FOUND', 404);
        if (!before.auto_accept) return;
        await updatePlatformConnection(trx, ctx.tenantId, id, { autoAccept: false });
        await audit(trx, ctx, 'platform_connection.auto_accept_changed', before, { auto_accept: false, prep_minutes: before.auto_accept_prep_minutes });
      });
      desk.changed(ctx.tenantId);
      res.status(204).end();
    }),
  );

  return router;
}
