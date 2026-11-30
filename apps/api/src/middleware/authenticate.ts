import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { SUBSCRIPTION_LOCKED_ERROR_CODE } from '@restoran-pos/shared-types';
import { verifyAccessToken } from '../auth/jwt';
import { domainError } from '../errors.js';
import { subscriptionCache } from '../subscriptions/cache.js';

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
  allowWhenLocked?: true;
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
  const allowWhenLocked = options.allowWhenLocked === true;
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
    req.user = user;
    if (
      !allowWhenLocked &&
      !READ_METHODS.has(req.method) &&
      subscriptionCache.isLocked(user.tenantId)
    ) {
      next(domainError(SUBSCRIPTION_LOCKED_ERROR_CODE, 403));
      return;
    }
    next();
  };
}
