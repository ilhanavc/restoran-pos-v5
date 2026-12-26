import type { Request, RequestHandler, Response } from 'express';
import { domainError } from '../errors.js';
import type { PlatformIdentity } from '../platform/identity.js';
import { sha256Hex } from '../signup/digests.js';

/**
 * ADR-065 K2 — session of the platform admin screen. Reads ONLY its own cookie: the
 * `Authorization` header is never looked at, and `authenticate` never reads this
 * cookie, so neither kind of session can pass for the other.
 */
declare global {
  namespace Express {
    interface Request {
      platformSession?: {
        operatorId: string;
        handle: string;
        expiresAt: Date;
        /** Argument of `platform_subscription_apply`; the token itself goes nowhere. */
        sessionHash: string;
      };
    }
  }
}

const SESSION_TOKEN = /^[A-Za-z0-9_-]{43}$/;

/** `__Host-` binds the cookie to this exact host; browsers accept it over https only. */
export function platformCookieName(origin: string): string {
  return origin.startsWith('https:') ? '__Host-platform_session' : 'platform_session';
}

const cookieOptions = (origin: string) =>
  ({ httpOnly: true, secure: origin.startsWith('https:'), sameSite: 'strict', path: '/' }) as const;

export function setPlatformCookie(res: Response, origin: string, token: string, expires: Date): void {
  res.cookie(platformCookieName(origin), token, { ...cookieOptions(origin), expires });
}

export function clearPlatformCookie(res: Response, origin: string): void {
  res.cookie(platformCookieName(origin), '', { ...cookieOptions(origin), maxAge: 0 });
}

/** Own reader: the router is mounted before the app's `cookieParser` (K4.2). */
function readCookie(req: Request, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq !== -1 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

export function requirePlatformSession(deps: {
  readonly origin: string;
  readonly identity: Pick<PlatformIdentity, 'touchSession'>;
}): RequestHandler {
  return async (req, res, next) => {
    try {
      const token = readCookie(req, platformCookieName(deps.origin));
      if (token !== undefined && SESSION_TOKEN.test(token)) {
        const sessionHash = sha256Hex(token);
        const session = await deps.identity.touchSession(sessionHash);
        if (session !== undefined) {
          req.platformSession = {
            operatorId: session.operator_id,
            handle: session.handle,
            expiresAt: session.expires_at,
            sessionHash,
          };
          next();
          return;
        }
      }
      if (token !== undefined) clearPlatformCookie(res, deps.origin);
      next(domainError('PLATFORM_SESSION_INVALID', 401));
    } catch (err) {
      next(err);
    }
  };
}
