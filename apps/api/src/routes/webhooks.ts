import express, { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import type { Kysely } from 'kysely';
import {
  describePgError,
  findDeliveryConnection,
  notePlatformCancel,
  readDeliveryConnection,
  withTenant,
  type DB,
  type DeliveryConnection,
  type DeliveryConnectionRef,
} from '@restoran-pos/db';
import {
  DeliveryOrderFormatError,
  normalizeTrendyolGoOrder,
  normalizeYemeksepetiOrder,
} from '@restoran-pos/shared-domain';
import type { DeliveryConfig, TrendyolGoConfig, YemeksepetiConfig } from '../delivery/config.js';
import { pickCallbacks, storeOrder } from '../delivery/ingest.js';
import { TrendyolGoEventSchema, YemeksepetiOrderSchema, YemeksepetiStatusSchema, parseBody } from '../delivery/schemas.js';
import { DeliveryPlatformError, fetchTrendyolGoPackage } from '../delivery/trendyol-go-client.js';
import { TRENDYOL_GO_SECRET_HEADER, isTrendyolGo, isYemeksepeti } from '../delivery/webhook-auth.js';
import { logger } from '../logger.js';
import { captureError } from '../observability/sentry.js';

/**
 * ADR-067 K6 — the door for the delivery platforms (`/webhooks/…`). No user, no session.
 *
 * Order of the checks: address limit → secret → body (256 KB) → which restaurant → limit of
 * that connection → shape → `platform_orders`. An unknown connection and a wrong secret get
 * the same answer. Nothing the platform sends is written to a log, only field names.
 *
 * Status codes are part of the contract: both platforms repeat a 429 and a 5xx;
 * Yemeksepeti knows no 403/409/422, Trendyol Go takes nothing but 200 for a success.
 */
export interface WebhookLimits {
  ipPerMinute: number;
  connectionPerMinute: number;
}
export interface WebhooksRouterDeps {
  db: Kysely<DB>;
  /** `null` → every request is an ordinary 404. */
  config: DeliveryConfig | null;
  fetch?: typeof fetch;
  limits?: Partial<WebhookLimits>;
  /** Test seam; default: Sentry. */
  alarm?: (err: Error) => unknown;
}

// A few addresses of the platform carry the orders of every restaurant.
const DEFAULT_LIMITS: WebhookLimits = { ipPerMinute: 1_200, connectionPerMinute: 120 };
const MINUTE_MS = 60_000;
const MAX_REMEMBERED_ALARMS = 1_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CANCELLED_STATUSES: readonly string[] = ['Cancelled', 'UnSupplied'];

type Platform = 'yemeksepeti' | 'trendyol_go';

/** Key of an alarm that belongs to no order: at most four an hour. */
const quarterHour = (): string => `quarter-${String(Math.floor(Date.now() / (15 * MINUTE_MS)))}`;

const unauthorized = (res: Response): void => {
  res.status(401).json({ error: { code: 'WEBHOOK_UNAUTHORIZED' } });
};

export function webhooksRouter(deps: WebhooksRouterDeps): Router {
  const router = Router();
  const { db, config } = deps;
  if (config === null) return router;
  const limits = { ...DEFAULT_LIMITS, ...deps.limits };
  const alarm = deps.alarm ?? captureError;

  /** K6.7 — one alarm per order and reason, however often the platform repeats it. */
  const seen = new Set<string>();
  const alarmOnce = (platform: Platform, key: string, code: string): void => {
    const id = `${platform}|${key}|${code}`;
    if (seen.has(id)) return;
    if (seen.size >= MAX_REMEMBERED_ALARMS) seen.clear();
    seen.add(id);
    const message = `[delivery] ${platform}: sipariş alınamadı (${code})`;
    logger.error({ platform, code }, message);
    alarm(new Error(message));
  };

  const tooMany = (platform: Platform) => (_req: Request, res: Response): void => {
    alarmOnce(platform, quarterHour(), 'RATE_LIMITED');
    res.status(429).json({ error: { code: 'WEBHOOK_RATE_LIMITED' } });
  };
  const ipLimiter = (platform: Platform): RequestHandler =>
    rateLimit({ windowMs: MINUTE_MS, limit: limits.ipPerMinute, standardHeaders: 'draft-7', legacyHeaders: false, handler: tooMany(platform) });
  const connectionLimiter = (platform: Platform): RequestHandler =>
    rateLimit({
      windowMs: MINUTE_MS,
      limit: limits.connectionPerMinute,
      standardHeaders: 'draft-7',
      legacyHeaders: false,
      keyGenerator: (_req, res) => refOf(res).connectionId,
      handler: tooMany(platform),
    });

  const refOf = (res: Response): DeliveryConnectionRef => (res.locals as { delivery: DeliveryConnectionRef }).delivery;
  const readBody: RequestHandler = express.json({ limit: '256kb', type: () => true });

  /** What went wrong becomes a code the platform understands. The order itself never gets into the log. */
  const guarded =
    (platform: Platform, unreadableStatus: 400 | 500, run: (req: Request, res: Response) => Promise<void>): RequestHandler =>
    async (req, res) => {
      try {
        await run(req, res);
      } catch (err) {
        const body = req.body as { token?: unknown; id?: unknown } | undefined;
        const key = String(body?.token ?? body?.id ?? '').slice(0, 512);
        if (err instanceof DeliveryOrderFormatError) {
          alarmOnce(platform, `${refOf(res)?.connectionId ?? ''}|${key}`, `FIELD_${err.path}`);
          res.status(unreadableStatus).json({ reason: 'MENU_ACCOUNT_SETTINGS', message: 'order-validation-error' });
          return;
        }
        if (err instanceof DeliveryPlatformError) alarmOnce(platform, `${refOf(res)?.connectionId ?? ''}|${key}`, err.code);
        else {
          logger.error({ platform, err: describePgError(err) }, '[delivery] sipariş yazılamadı');
          alarm(err instanceof Error ? new Error(`[delivery] ${platform}: ${err.name}`) : new Error('[delivery] bilinmeyen hata'));
        }
        res.status(500).json({ error: { code: 'WEBHOOK_FAILED' } });
      }
    };

  if (config.yemeksepeti !== null) {
    router.use('/yemeksepeti', yemeksepetiRoutes(config.yemeksepeti));
  }
  if (config.trendyolGo !== null) {
    router.use('/trendyol-go', trendyolGoRoutes(config.trendyolGo));
  }

  function yemeksepetiRoutes(own: YemeksepetiConfig): Router {
    const router = Router();
    const authorize: RequestHandler = (req, res, next) => {
      if (isYemeksepeti(req.get('authorization'), own.webhookSecrets)) next();
      else unauthorized(res);
    };
    const resolve: RequestHandler = async (req, res, next) => {
      const remoteId = String(req.params['remoteId'] ?? '');
      const ref = UUID.test(remoteId) ? await findDeliveryConnection(db, { platform: 'yemeksepeti', connectionId: remoteId }) : null;
      if (ref === null) {
        unauthorized(res);
        return;
      }
      (res.locals as { delivery?: DeliveryConnectionRef }).delivery = ref;
      next();
    };
    const door = [ipLimiter('yemeksepeti'), authorize, resolve, connectionLimiter('yemeksepeti'), readBody];

    router.post('/order/:remoteId', ...door, guarded('yemeksepeti', 400, async (req, res) => {
      const body = parseBody(YemeksepetiOrderSchema, req.body);
      const order = normalizeYemeksepetiOrder(body);
      const callbacks = pickCallbacks(body.callbackUrls, own.callbackHosts);
      const ref = refOf(res);
      const stored = await withTenant(db, ref.tenantId, async (trx) => {
        const connection = await requireConnection(trx, ref);
        // The address says one shop, the order another: nobody can know whose food it is.
        if (order.externalVendorId !== connection.externalVendorId) throw new DeliveryOrderFormatError('platformRestaurant.id');
        return storeOrder(trx, connection, order, { callbackUrls: callbacks.allowed, cancelledReason: null });
      });
      for (const field of callbacks.refused) alarmOnce('yemeksepeti', stored.id, `CALLBACK_REFUSED_${field}`);
      logger.info({ platform: 'yemeksepeti', platformOrderId: stored.id, created: stored.created }, '[delivery] order received');
      res.status(200).json({ remoteResponse: { remoteOrderId: stored.id } });
    }));

    router.put('/remoteId/:remoteId/remoteOrder/:remoteOrderId/posOrderStatus', ...door, guarded('yemeksepeti', 400, async (req, res) => {
      const { status } = parseBody(YemeksepetiStatusSchema, req.body);
      const id = String(req.params['remoteOrderId'] ?? '');
      const ref = refOf(res);
      if (status === 'ORDER_CANCELLED') {
        const known =
          UUID.test(id) &&
          (await withTenant(db, ref.tenantId, (trx) => notePlatformCancel(trx, { ...ref, id }, { verified: false, reasonCode: null })));
        if (!known) {
          res.status(404).json({ error: { code: 'NOT_FOUND' } });
          return;
        }
      }
      res.status(200).json({});
    }));
    return router;
  }

  function trendyolGoRoutes(own: TrendyolGoConfig): Router {
    const router = Router();
    const authorize: RequestHandler = (req, res, next) => {
      if (isTrendyolGo(req.get(TRENDYOL_GO_SECRET_HEADER), own.webhookSecrets)) next();
      else unauthorized(res);
    };
    const resolve: RequestHandler = guardedResolve(async (req, res) => {
      const event = parseBody(TrendyolGoEventSchema, req.body);
      const { supplierId, storeId } = event;
      const byShop = supplierId !== null && supplierId !== undefined && storeId !== null && storeId !== undefined;
      const ref = await findDeliveryConnection(
        db,
        byShop
          ? { platform: 'trendyol_go', supplierId: String(supplierId), vendorId: String(storeId) }
          : { platform: 'trendyol_go', externalId: event.id },
      );
      if (ref !== null) {
        (res.locals as { delivery?: DeliveryConnectionRef }).delivery = ref;
        return true;
      }
      // News about a package we never saw: the minutely list (PR-7) brings it, not a repeat.
      if (byShop) unauthorized(res);
      else res.status(200).json({});
      return false;
    });

    // One handler for every event: each only says "look at this package again" (K6.1).
    router.post('/:event', ipLimiter('trendyol_go'), authorize, readBody, resolve, connectionLimiter('trendyol_go'), guarded('trendyol_go', 500, async (req, res) => {
      const { id: packageId } = parseBody(TrendyolGoEventSchema, req.body);
      const ref = refOf(res);
      const connection = await withTenant(db, ref.tenantId, (trx) => requireConnection(trx, ref));
      // Outside a transaction: a slow platform must not hold a database connection.
      const body = await fetchTrendyolGoPackage({ config: own, fetch: deps.fetch ?? fetch }, connection, packageId);
      const cancelled = CANCELLED_STATUSES.includes(body.packageStatus);
      const reasonCode = cancelled ? `TGO_${String(body.cancelInfo?.reasonCode ?? 0)}` : null;
      const order = normalizeTrendyolGoOrder(body);
      const stored = await withTenant(db, ref.tenantId, async (trx) => {
        const result = await storeOrder(trx, connection, order, { callbackUrls: null, cancelledReason: reasonCode });
        if (cancelled && !result.created) await notePlatformCancel(trx, { ...ref, id: result.id }, { verified: true, reasonCode });
        return result;
      });
      logger.info({ platform: 'trendyol_go', platformOrderId: stored.id, created: stored.created, cancelled }, '[delivery] order received');
      res.status(200).json({});
    }));
    return router;

    function guardedResolve(run: (req: Request, res: Response) => Promise<boolean>): RequestHandler {
      return (req, res, next) => guarded('trendyol_go', 500, async () => {
        if (await run(req, res)) next();
      })(req, res, next);
    }
  }

  async function requireConnection(
    trx: Parameters<typeof readDeliveryConnection>[0],
    ref: DeliveryConnectionRef,
  ): Promise<DeliveryConnection> {
    const connection = await readDeliveryConnection(trx, ref);
    if (connection === null) throw new DeliveryPlatformError('CONNECTION_GONE');
    return connection;
  }

  // A body that is no JSON or too large never reaches a handler.
  router.use((err: { status?: unknown; type?: unknown }, req: Request, res: Response, next: NextFunction) => {
    if (typeof err.type !== 'string' || typeof err.status !== 'number') {
      next(err);
      return;
    }
    const platform: Platform = req.path.startsWith('/trendyol-go') ? 'trendyol_go' : 'yemeksepeti';
    alarmOnce(platform, quarterHour(), `BODY_${err.type}`);
    res.status(400).json({ reason: 'MENU_ACCOUNT_SETTINGS', message: 'json-not-readable' });
  });
  return router;
}
