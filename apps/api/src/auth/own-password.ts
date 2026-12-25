import type { Request, RequestHandler, Response } from 'express';
import rateLimit from 'express-rate-limit';
import type { Kysely } from 'kysely';
import { createUsersRepository, withTenant, type DB } from '@restoran-pos/db';
import { domainError } from '../errors.js';
import { verifyPassword } from './password';

/**
 * ADR-062 K5 — whatever gives lasting power over the business (a new admin, or
 * touching another admin) needs the CALLER's own password: a screen left open at
 * the till must not become somebody's own admin account. Independent of the
 * two-step setting. ADR-063 K5 asks the same before money leaves the till.
 *
 * One instance per app, shared by every router that asks: the guesses are counted
 * together.
 */
export interface OwnPasswordGuard {
  /**
   * Runs bcrypt and therefore stays OUTSIDE the transaction. false = no password
   * was sent; a wrong one throws.
   */
  confirm(req: Request, res: Response): Promise<boolean>;
  require(confirmed: boolean): void;
  /** Five wrong own passwords per user in 15 minutes. */
  limiter: RequestHandler;
}

export function createOwnPasswordGuard(db: Kysely<DB>): OwnPasswordGuard {
  return {
    async confirm(req, res) {
      const given = (req.body as { currentPassword?: string } | undefined)?.currentPassword;
      if (given === undefined) return false;
      const { tenantId, userId } = req.user!;
      const actor = await withTenant(db, tenantId, (trx) =>
        createUsersRepository(trx).findById(tenantId, userId),
      );
      // The role in the token may be 30 minutes old: a demoted admin must not use that
      // window to make himself (or anybody) an admin again.
      if (actor?.role !== 'admin') throw domainError('AUTH_FORBIDDEN', 403);
      if (!(await verifyPassword(given, actor.password_hash))) {
        res.locals['wrongOwnPassword'] = true;
        // 403, not 401: the session is fine, clients answer a 401 by logging out.
        throw domainError('USER_CURRENT_PASSWORD_INVALID', 403);
      }
      return true;
    },
    require(confirmed) {
      if (!confirmed) throw domainError('USER_CURRENT_PASSWORD_REQUIRED', 403);
    },
    limiter: rateLimit({
      windowMs: 15 * 60 * 1000,
      limit: 5,
      standardHeaders: 'draft-7',
      legacyHeaders: false,
      skipSuccessfulRequests: true,
      requestWasSuccessful: (_req, res) => res.locals['wrongOwnPassword'] !== true,
      // A request without a password cannot be a guess and must not be blocked by one.
      skip: (req) =>
        (req.body as { currentPassword?: unknown } | undefined)?.currentPassword === undefined,
      keyGenerator: (req) => req.user?.userId ?? '<no-user>',
      handler: (_req, _res, next) => next(domainError('AUTH_RATE_LIMITED', 429)),
    }),
  };
}
