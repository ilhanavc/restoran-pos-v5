import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import type { Kysely } from 'kysely';
import { z } from 'zod';
import { PlatformOrderLockedError, RepositoryError, readPlatformOrderWork, withTenant, type DB } from '@restoran-pos/db';
import {
  PlatformOrderAcceptRequestSchema,
  PlatformOrderReasonRequestSchema,
  type PlatformOrderAcceptRequest,
  type PlatformOrderDecisionResponse,
  type PlatformOrderReasonRequest,
  type PlatformOrderStatus,
} from '@restoran-pos/shared-types';
import { authenticate } from '../middleware/authenticate.js';
import { authorize } from '../middleware/authorize.js';
import { validateBody, validateParams } from '../middleware/validate.js';
import { domainError } from '../errors.js';
import type { DeliveryDesk } from '../delivery/desk.js';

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
