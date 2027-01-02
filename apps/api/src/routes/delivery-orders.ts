import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import type { Kysely } from 'kysely';
import { z } from 'zod';
import {
  PlatformOrderLockedError,
  RepositoryError,
  acknowledgePlatformOrderTx,
  autoAcceptBlocker,
  erasePlatformContactTx,
  findPlatformContacts,
  listPlatformConnections,
  readPlatformBoard,
  readPlatformOrderWork,
  withTenant,
  type DB,
  type DeliveryPlatform,
} from '@restoran-pos/db';
import {
  PlatformContactsQuerySchema,
  PlatformOrderAcceptRequestSchema,
  PlatformOrderAcknowledgeRequestSchema,
  PlatformOrderReasonRequestSchema,
  type PlatformContactsResponse,
  type PlatformOrderAcceptRequest,
  type PlatformOrderAcknowledgeRequest,
  type PlatformOrderBoardResponse,
  type PlatformOrderDecisionResponse,
  type PlatformOrderReasonRequest,
  type PlatformOrderStatus,
} from '@restoran-pos/shared-types';
import { authenticate } from '../middleware/authenticate.js';
import { authorize } from '../middleware/authorize.js';
import { validateBody, validateParams, validateQuery } from '../middleware/validate.js';
import { writeAudit } from '../audit/writeAudit.js';
import { domainError } from '../errors.js';
import { alertKinds, toAlert, toWaiting } from '../delivery/board.js';
import type { DeliveryDesk } from '../delivery/desk.js';
import { isPauseOver, pausedUntil } from './delivery-connections.js';

/**
 * ADR-067 K5, K8 — admin and cashier decide on the orders of the delivery platforms. The
 * answer is 202: what was decided is written down, the platform hears it from the worker.
 * Closed (`desk: null`) → the ordinary 404. Not called `platform-*`: those files belong to
 * the platform operator (ADR-065), who has another kind of session.
 */
export interface DeliveryOrdersRouterDeps {
  db: Kysely<DB>;
  accessSecret: string;
  desk: DeliveryDesk | null;
  /** Sends at once instead of at the next look. */
  kick?: (tenantId: string) => void;
}

const idParamSchema = z.object({ id: z.string().uuid() });

export function deliveryOrdersRouter(deps: DeliveryOrdersRouterDeps): Router {
  const router = Router();
  const { db, desk } = deps;
  if (desk === null) return router;

  const run =
    (act: (o: { tenantId: string; platformOrderId: string; actorUserId: string }, req: Request) => Promise<void>): RequestHandler =>
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = req.user!;
        const platformOrderId = req.params['id'] as string;
        await act({ tenantId, platformOrderId, actorUserId: userId }, req);
        deps.kick?.(tenantId);
        const order = await withTenant(db, tenantId, (trx) => readPlatformOrderWork(trx, tenantId, platformOrderId));
        if (order === null) throw domainError('PLATFORM_ORDER_NOT_FOUND', 404);
        const body: PlatformOrderDecisionResponse = { data: { id: order.id, status: order.status as PlatformOrderStatus } };
        res.status(202).json(body);
      } catch (err) {
        if (err instanceof RepositoryError && err.messageKey !== undefined && !(err instanceof PlatformOrderLockedError)) {
          next(domainError(err.messageKey, err.cause === 'not_found' ? 404 : 409));
          return;
        }
        next(err);
      }
    };

  // Amd2 item 1 — what waits for a decision, and what went wrong.
  router.get('/', authenticate(deps.accessSecret), authorize(['admin', 'cashier']), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { tenantId } = req.user!;
      const data = await withTenant(db, tenantId, async (trx): Promise<PlatformOrderBoardResponse['data']> => {
        const connections = await listPlatformConnections(trx, tenantId);
        const board = await readPlatformBoard(trx, tenantId);
        const waiting: PlatformOrderBoardResponse['data']['waiting'] = [];
        const alerts: PlatformOrderBoardResponse['data']['alerts'] = [];
        // The query puts the newest first, the screens want them in the order they came.
        for (const row of [...board.rows].sort((x, y) => x.receivedAt.getTime() - y.receivedAt.getTime())) {
          if (['pending', 'accepting', 'rejecting'].includes(row.status)) {
            const order = row.status === 'pending' ? await readPlatformOrderWork(trx, tenantId, row.id) : null;
            const verdict = order === null ? null : await autoAcceptBlocker(trx, tenantId, order);
            waiting.push(toWaiting(row, verdict !== null && 'blocker' in verdict && verdict.blocker !== 'off' ? verdict.blocker : null));
            continue;
          }
          const [first, ...also] = alertKinds(row);
          if (first !== undefined) alerts.push(toAlert(row, [first, ...also]));
        }
        // Amd10 — stays on the screen until the shop is open again; "Gördüm" does not open it.
        const closedShops = connections.flatMap((c) =>
          c.shop_closing === 'closed' && c.shop_closing_since !== null
            ? [{ connectionId: c.id, platform: c.platform as DeliveryPlatform, since: c.shop_closing_since.toISOString(), pausedUntil: pausedUntil(c), isPauseOver: isPauseOver(c) }]
            : [],
        );
        return { connected: connections.some((c) => c.status !== 'off'), asOf: board.asOf, waiting, alerts: alerts.slice(-100), closedShops };
      });
      res.status(200).json({ data });
    } catch (err) {
      next(err);
    }
  });

  // K9 — a guest asks to be forgotten before the 30 days are over. Looked up by the code the
  // guest can read out; the sale stays.
  router.get('/contacts', authenticate(deps.accessSecret), authorize(['admin']), validateQuery(PlatformContactsQuerySchema), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { tenantId } = req.user!;
      const { code } = PlatformContactsQuerySchema.parse(req.query);
      const rows = await withTenant(db, tenantId, (trx) => findPlatformContacts(trx, tenantId, code));
      const body: PlatformContactsResponse = {
        data: {
          orders: rows.map((r) => ({
            id: r.id, platform: r.platform as DeliveryPlatform, code: r.externalCode, placedAt: r.placedAt.toISOString(), saleTotalCents: r.saleTotalCents,
            customerName: r.customerName, isOpen: r.isOpen,
          })),
        },
      };
      res.status(200).json(body);
    } catch (err) {
      next(err);
    }
  });

  router.post(
    '/:id/erase-contact',
    authenticate(deps.accessSecret, { allowWhenLocked: true }), // ADR-053 K3.3 KVKK erasure (data controller's right)
    authorize(['admin']),
    validateParams(idParamSchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = req.user!;
        const platformOrderId = req.params['id'] as string;
        await withTenant(db, tenantId, async (trx) => {
          const erased = await erasePlatformContactTx(trx, tenantId, platformOrderId);
          if (erased === null) return;
          await writeAudit(trx, {
            tenantId, eventType: 'platform_order.contact_erased', actorUserId: userId, entityType: 'platform_order', entityId: platformOrderId,
            rawPayload: { platform_order_id: platformOrderId, platform: erased.platform },
          });
        });
        desk.changed(tenantId);
        res.status(204).end();
      } catch (err) {
        if (err instanceof RepositoryError && err.messageKey !== undefined) next(domainError(err.messageKey, err.cause === 'not_found' ? 404 : 409));
        else next(err);
      }
    },
  );

  // "Gördüm" — a write that changes no order; a package cancelled on the road stays (Amd2 item 2).
  router.post(
    '/acknowledge',
    authenticate(deps.accessSecret),
    authorize(['admin', 'cashier']),
    validateBody(PlatformOrderAcknowledgeRequestSchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId } = req.user!;
        const { seen } = req.body as PlatformOrderAcknowledgeRequest;
        await withTenant(db, tenantId, async (trx) => {
          for (const { id, version } of seen) await acknowledgePlatformOrderTx(trx, tenantId, id, version);
        });
        desk.changed(tenantId);
        res.status(204).end();
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/:id/accept',
    authenticate(deps.accessSecret),
    authorize(['admin', 'cashier']),
    validateParams(idParamSchema),
    validateBody(PlatformOrderAcceptRequestSchema),
    run((o, req) => {
      const { prepMinutes, collectType } = req.body as PlatformOrderAcceptRequest;
      return desk.decide({ ...o, source: 'user', decision: { kind: 'accept', prepMinutes, collectType: collectType ?? null } });
    }),
  );

  router.post(
    '/:id/reject',
    authenticate(deps.accessSecret), // locked → rejected by the worker (K12.5)
    authorize(['admin', 'cashier']),
    validateParams(idParamSchema),
    validateBody(PlatformOrderReasonRequestSchema),
    run((o, req) => desk.decide({ ...o, source: 'user', decision: { kind: 'reject', reason: (req.body as PlatformOrderReasonRequest).reason } })),
  );

  router.post(
    '/:id/cancel',
    authenticate(deps.accessSecret, { allowWhenLocked: true }), // ADR-053 K3.3 closes an existing bill
    authorize(['admin', 'cashier']),
    validateParams(idParamSchema),
    validateBody(PlatformOrderReasonRequestSchema),
    run((o, req) => desk.requestCancel({ ...o, reason: (req.body as PlatformOrderReasonRequest).reason })),
  );

  // K5 — cancelled by the platform while on the road: a manager closes it, without a payment.
  router.post(
    '/:id/close-on-road',
    authenticate(deps.accessSecret, { allowWhenLocked: true }), // ADR-053 K3.3 closes an existing bill
    authorize(['admin']),
    validateParams(idParamSchema),
    run((o) => desk.closeOnRoad(o)),
  );

  return router;
}
