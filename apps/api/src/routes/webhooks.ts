import express, { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import type { Kysely } from 'kysely';
import {
  describePgError,
  findDeliveryConnection,
  findPlatformOrderId,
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
import { createDeliveryDesk, type DeliveryDesk } from '../delivery/desk.js';
import {
  DeliveryPlatformError,
  TRENDYOL_GO_CANCELLED,
  fetchTrendyolGoPackage,
  trendyolGoCancelReason,
} from '../delivery/trendyol-go-client.js';
import { TRENDYOL_GO_SECRET_HEADER, isTrendyolGo, isYemeksepeti } from '../delivery/webhook-auth.js';
import { logger } from '../logger.js';
import { captureError } from '../observability/sentry.js';
import { clientIpKey } from '../utils/client-ip-key.js';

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
  /** What news does to an order; default: one without screens to refresh. */
  desk?: DeliveryDesk;
  /** Wakes the worker, after the platform has its answer (K14). */
  kick?: (tenantId: string) => void;
  limits?: Partial<WebhookLimits>;
  /** Test seam; default: Sentry. */
  alarm?: (err: Error) => unknown;
}

// A few addresses of the platform carry the orders of every restaurant.
const DEFAULT_LIMITS: WebhookLimits = { ipPerMinute: 1_200, connectionPerMinute: 120 };
const MINUTE_MS = 60_000;
const MAX_REMEMBERED_ALARMS = 1_000;
/** Per restaurant and reason in a quarter of an hour; the rest is in the log. */
const ALARMS_PER_QUARTER = 3;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Platform = 'yemeksepeti' | 'trendyol_go';

const unauthorized = (res: Response): void => {
  res.status(401).json({ error: { code: 'WEBHOOK_UNAUTHORIZED' } });
};

export function webhooksRouter(deps: WebhooksRouterDeps): Router {
  // Case-sensitive all the way down: nginx limits `/api/webhooks/yemeksepeti/` to the
  // addresses of the platform and compares letters, Express by default does not.
  const router = Router({ caseSensitive: true });
  const { db, config } = deps;
  if (config === null) return router;
  // The mount itself (`app.use('/webhooks')`) ignores case, whatever this router says.
  router.use((req, _res, next) => {
    next(req.baseUrl.endsWith('/webhooks') ? undefined : 'router');
  });
  const limits = { ...DEFAULT_LIMITS, ...deps.limits };
  const alarm = deps.alarm ?? captureError;
  const desk = deps.desk ?? createDeliveryDesk({ db });

  /**
   * K6.7 — one alarm per order and reason, however often the platform repeats it, and only
   * a few per restaurant and reason in a quarter of an hour: neither a database that is
   * down nor invented order numbers may bury the other alarms.
   */
  const seen = new Set<string>();
  let quarter = 0;
  let budget = new Map<string, number>();
  const alarmOnce = (platform: Platform, scope: string, key: string, code: string): void => {
    const message = `[delivery] ${platform}: sipariş alınamadı (${code})`;
    const now = Math.floor(Date.now() / (15 * MINUTE_MS));
    if (now !== quarter) {
      quarter = now;
      budget = new Map();
    }
    const id = `${platform}|${scope}|${key}|${code}`;
    if (seen.has(id)) return;
    // The oldest goes, not all of them: a flood must not wake up old alarms.
    if (seen.size >= MAX_REMEMBERED_ALARMS) seen.delete(seen.values().next().value ?? '');
    seen.add(id);
    logger.error({ platform, code, ...(scope === '' ? {} : { connectionId: scope }) }, message);
    const bucket = `${platform}|${scope}|${code}`;
    const spent = budget.get(bucket) ?? 0;
    if (spent >= ALARMS_PER_QUARTER) return;
    budget.set(bucket, spent + 1);
    alarm(new Error(message));
  };
  /** For what belongs to no order: once in a quarter of an hour. */
  const alarmQuarterly = (platform: Platform, scope: string, code: string): void => {
    alarmOnce(platform, scope, `quarter-${String(Math.floor(Date.now() / (15 * MINUTE_MS)))}`, code);
  };

  const tooMany = (res: Response): void => {
    res.status(429).json({ error: { code: 'WEBHOOK_RATE_LIMITED' } });
  };
  // Mounted before the routes with parameters: an address Express cannot decode fails
  // while the route is being matched, and must have been counted by then.
  const ipLimiter = (platform: Platform): RequestHandler =>
    rateLimit({
      windowMs: MINUTE_MS,
      limit: limits.ipPerMinute,
      standardHeaders: 'draft-7',
      legacyHeaders: false,
      keyGenerator: (req) => clientIpKey(req.ip),
      handler: (_req, res) => {
        alarmQuarterly(platform, '', 'RATE_LIMITED_IP');
        tooMany(res);
      },
    });
  const connectionLimiter = (platform: Platform): RequestHandler =>
    rateLimit({
      windowMs: MINUTE_MS,
      limit: limits.connectionPerMinute,
      standardHeaders: 'draft-7',
      legacyHeaders: false,
      keyGenerator: (_req, res) => refOf(res).connectionId,
      handler: (_req, res) => {
        alarmQuarterly(platform, refOf(res).connectionId, 'RATE_LIMITED_CONNECTION');
        tooMany(res);
      },
    });

  const announce = (tenantId: string): void => {
    desk.changed(tenantId);
    deps.kick?.(tenantId);
  };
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
        const order = String(body?.token ?? body?.id ?? '').slice(0, 512);
        const scope = (res.locals as { delivery?: DeliveryConnectionRef }).delivery?.connectionId ?? '';
        if (err instanceof DeliveryOrderFormatError) {
          alarmOnce(platform, scope, order, `FIELD_${err.path}`);
          if (unreadableStatus === 400) {
            res.status(400).json({ reason: 'MENU_ACCOUNT_SETTINGS', message: 'order-validation-error' });
            return;
          }
        } else if (err instanceof DeliveryPlatformError) {
          alarmOnce(platform, scope, order, err.code);
        } else {
          // Mostly the database. The platform repeats the order; one alarm is enough.
          const pg = describePgError(err);
          logger.error({ platform, err: pg }, '[delivery] sipariş yazılamadı');
          alarmQuarterly(platform, '', `UNEXPECTED_${String((err as { code?: unknown } | null)?.code ?? 'ERROR').replace(/[^A-Za-z0-9_]/g, '').slice(0, 20)}`);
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
    const router = Router({ caseSensitive: true });
    const authorize: RequestHandler = (req, res, next) => {
      if (isYemeksepeti(req.get('authorization'), own.webhookSecrets)) next();
      else unauthorized(res);
    };
    const resolve: RequestHandler = (req, res, next) => guarded('yemeksepeti', 400, async () => {
      const remoteId = String(req.params['remoteId'] ?? '');
      const ref = UUID.test(remoteId) ? await findDeliveryConnection(db, { platform: 'yemeksepeti', connectionId: remoteId }) : null;
      if (ref === null) {
        unauthorized(res);
        return;
      }
      (res.locals as { delivery?: DeliveryConnectionRef }).delivery = ref;
      next();
    })(req, res, next);
    router.use(ipLimiter('yemeksepeti'));
    const door = [authorize, resolve, connectionLimiter('yemeksepeti'), readBody];

    router.post('/order/:remoteId', ...door, guarded('yemeksepeti', 400, async (req, res) => {
      const body = parseBody(YemeksepetiOrderSchema, req.body);
      const order = normalizeYemeksepetiOrder(body);
      const callbacks = pickCallbacks(body.callbackUrls, own.callbackHosts);
      const ref = refOf(res);
      const stored = await withTenant(db, ref.tenantId, async (trx) => {
        const connection = await requireConnection(trx, ref);
        // The address says one shop, the order another: nobody can know whose food it is.
        if (order.externalVendorId !== connection.externalVendorId) throw new DeliveryOrderFormatError('platformRestaurant.id');
        return storeOrder(trx, connection, order, { callbackUrls: callbacks.allowed, closed: null });
      });
      for (const field of callbacks.refused) alarmOnce('yemeksepeti', ref.connectionId, stored.id, `CALLBACK_REFUSED_${field}`);
      logger.info({ platform: 'yemeksepeti', platformOrderId: stored.id, created: stored.created }, '[delivery] order received');
      res.status(200).json({ remoteResponse: { remoteOrderId: stored.id } });
      if (stored.created) announce(ref.tenantId);
    }));

    router.put('/remoteId/:remoteId/remoteOrder/:remoteOrderId/posOrderStatus', ...door, guarded('yemeksepeti', 400, async (req, res) => {
      const { status } = parseBody(YemeksepetiStatusSchema, req.body);
      const id = String(req.params['remoteOrderId'] ?? '');
      const ref = refOf(res);
      if (status === 'ORDER_CANCELLED') {
        const known =
          UUID.test(id) &&
          (await withTenant(db, ref.tenantId, (trx) => notePlatformCancel(trx, { ...ref, id })));
        if (!known) {
          res.status(404).json({ error: { code: 'NOT_FOUND' } });
          return;
        }
      }
      res.status(200).json({});
      if (status === 'ORDER_CANCELLED') announce(ref.tenantId);
    }));
    return router;
  }

  function trendyolGoRoutes(own: TrendyolGoConfig): Router {
    const router = Router({ caseSensitive: true });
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
    router.use(ipLimiter('trendyol_go'));
    router.post('/:event', authorize, readBody, resolve, connectionLimiter('trendyol_go'), guarded('trendyol_go', 500, async (req, res) => {
      const { id: packageId } = parseBody(TrendyolGoEventSchema, req.body);
      const ref = refOf(res);
      const connection = await withTenant(db, ref.tenantId, (trx) => requireConnection(trx, ref));
      // Outside a transaction: a slow platform must not hold a database connection.
      const body = await fetchTrendyolGoPackage({ config: own, fetch: deps.fetch ?? fetch }, connection, packageId);
      const cancelled = TRENDYOL_GO_CANCELLED.includes(body.packageStatus);
      const reasonCode = trendyolGoCancelReason(body);
      const heard = (platformOrderId: string): Promise<void> =>
        desk.cancelled({ tenantId: ref.tenantId, platformOrderId, reasonCode, source: 'webhook' });
      const knownId = await withTenant(db, ref.tenantId, (trx) => findPlatformOrderId(trx, { ...ref, externalId: packageId }));
      if (knownId !== null && body.packageStatus !== 'Created') {
        // First of all: a cancelled package may hold nothing that can still be read as an order.
        if (cancelled) await heard(knownId);
        // Accepted on the tablet while it waited here. Our own acceptance is `accepting` by now.
        else {
          await desk.close({
            tenantId: ref.tenantId, platformOrderId: knownId, from: 'pending', to: 'expired', reasonCode: 'HANDLED_ELSEWHERE', source: 'webhook',
          });
        }
        res.status(200).json({});
        return;
      }
      // Cancelled, unknown and empty ends in a 500 on purpose: the older request may have read
      // the package before the cancellation and be about to write it. The repeat finds it.
      const order = normalizeTrendyolGoOrder(body);
      const closed = cancelled
        ? ({ status: 'cancelled', reasonCode } as const)
        : body.packageStatus === 'Created' ? null : ({ status: 'expired', reasonCode: 'HANDLED_ELSEWHERE' } as const);
      const stored = await withTenant(db, ref.tenantId, (trx) => storeOrder(trx, connection, order, { callbackUrls: null, closed }));
      // The same package arrived twice at once, and the other one was not cancelled yet.
      if (cancelled && !stored.created) await heard(stored.id);
      logger.info({ platform: 'trendyol_go', platformOrderId: stored.id, created: stored.created, cancelled }, '[delivery] order received');
      res.status(200).json({});
      if (stored.created) announce(ref.tenantId);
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

  // What fails before a handler runs: a body that is no JSON or too large, or an address
  // Express cannot decode. The latter needs no secret, so it raises no alarm.
  router.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
    if (err instanceof URIError) {
      res.status(400).json({ error: { code: 'WEBHOOK_BAD_ADDRESS' } });
      return;
    }
    const { type } = err as { type?: unknown };
    if (typeof type !== 'string') {
      next(err);
      return;
    }
    const platform: Platform = req.path.startsWith('/trendyol-go') ? 'trendyol_go' : 'yemeksepeti';
    alarmQuarterly(platform, '', `BODY_${type}`);
    if (platform === 'trendyol_go') res.status(500).json({ error: { code: 'WEBHOOK_FAILED' } });
    else res.status(400).json({ reason: 'MENU_ACCOUNT_SETTINGS', message: 'json-not-readable' });
  });
  return router;
}
