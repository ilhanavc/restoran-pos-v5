import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { SUBSCRIPTION_LOCKED_ERROR_CODE } from '@restoran-pos/shared-types';
import { verifyAccessToken } from '../auth/jwt';
import { domainError } from '../errors.js';
import { subscriptionCache } from '../subscriptions/cache.js';
import { TRIAL_WRITES_PER_MINUTE, trialWriteLimiter } from '../subscriptions/trial-write-limiter.js';
import { logger } from '../logger.js';

/** ADR-053 K9.1 — 429 for a trial tenant over its per-minute write quota. */
export const TRIAL_RATE_LIMITED_ERROR_CODE = 'TRIAL_RATE_LIMITED';

export interface AuthUser {
  userId: string;
  tenantId: string;
  role: string;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

export interface AuthenticateOptions {
  /**
   * ADR-053 K3.3 — this write stays open while the tenant's subscription is
   * `locked`. CLOSED list, pinned by `LOCKED_WRITE_ALLOWLIST` in
   * `route-auth-coverage.test.ts` (an extra or a missing marker fails CI).
   */
  allowWhenLocked?: true | ((req: Request) => boolean);
}

/**
 * Audit N-77 — `PATCH /orders/:id` both cancels and closes; while locked only
 * "close this fully paid bill" (body exactly `{ status: 'paid' }`) stays open.
 */
export function closesPaidBill(req: Request): boolean {
  const body = req.body as Record<string, unknown> | undefined;
  return body !== undefined && Object.keys(body).length === 1 && body['status'] === 'paid';
}

/** ADR-053 K3.2 — methods that never write; open on a locked tenant. */
const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Bearer token middleware. `Authorization: Bearer <token>` → req.user.
 * Eksik/geçersiz → 401 AUTH_TOKEN_INVALID. Hata mesajında token detayı yok.
 *
 * ADR-053 K3 — subscription gate, right after the JWT check and before
 * `authorize`/the handler: a write by a `locked` tenant → 403
 * `SUBSCRIPTION_LOCKED`, unless the route carries `allowWhenLocked`. Reads only
 * the in-process cache (no DB per request); unknown/unloaded → allowed.
 */
export function authenticate(
  accessSecret: string,
  options: AuthenticateOptions = {},
): RequestHandler {
  const openWhenLocked = options.allowWhenLocked ?? false;
  return (req: Request, res: Response, next: NextFunction): void => {
    const header = req.headers.authorization;
    if (header === undefined || !header.startsWith('Bearer ')) {
      res.status(401).json({ error: { code: 'AUTH_TOKEN_INVALID' } });
      return;
    }
    const token = header.slice('Bearer '.length).trim();
    if (token.length === 0) {
      res.status(401).json({ error: { code: 'AUTH_TOKEN_INVALID' } });
      return;
    }
    let user: AuthUser;
    try {
      const payload = verifyAccessToken(token, accessSecret);
      user = {
        userId: payload.sub,
        tenantId: payload.tenant_id,
        role: payload.role,
      };
    } catch {
      res.status(401).json({ error: { code: 'AUTH_TOKEN_INVALID' } });
      return;
    }
    // `POST /orders` has two route branches and each runs this middleware: the
    // same request must not use up two units of the trial quota (audit N-100).
    const firstPass = req.user === undefined;
    req.user = user;
    if (
      !READ_METHODS.has(req.method) &&
      subscriptionCache.isLocked(user.tenantId) &&
      !(typeof openWhenLocked === 'function' ? openWhenLocked(req) : openWhenLocked)
    ) {
      next(domainError(SUBSCRIPTION_LOCKED_ERROR_CODE, 403));
      return;
    }
    // ADR-053 K9.1 — trial tenants get a per-minute write quota (memory only;
    // `active`/`complimentary`/live tenant never counted).
    if (firstPass && !READ_METHODS.has(req.method) && subscriptionCache.isTrial(user.tenantId)) {
      const decision = trialWriteLimiter.take(user.tenantId);
      if (decision !== 'allowed') {
        if (decision === 'limited_first') {
          logger.warn(
            { tenantId: user.tenantId, limit: TRIAL_WRITES_PER_MINUTE },
            '[subscription] Deneme işletmesi dakikalık yazma kotasını aştı (ADR-053 K9.1)',
          );
        }
        res.setHeader('Retry-After', String(trialWriteLimiter.retryAfterSeconds(user.tenantId)));
        next(domainError(TRIAL_RATE_LIMITED_ERROR_CODE, 429));
        return;
      }
    }
    next();
  };
}
