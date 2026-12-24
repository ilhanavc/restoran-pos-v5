import {
  Router,
  type NextFunction,
  type Request,
  type Response,
  type Router as ExpressRouter,
} from 'express';
import rateLimit from 'express-rate-limit';
import type { Kysely } from 'kysely';
import { createUsersRepository, type DB } from '@restoran-pos/db';
import {
  LoginCodeRequestSchema,
  LoginCodeResendRequestSchema,
  type LoginCodeRequest,
  type LoginCodeResendRequest,
} from '@restoran-pos/shared-types';
import { setTrustedDeviceCookie } from '../auth/cookie.js';
import { startSession } from '../auth/session.js';
import { acceptCode, resendCode, trustThisDevice } from '../auth/two-step.js';
import type { EmailSender } from '../email/email-sender.js';
import { domainError } from '../errors.js';
import { logger } from '../logger.js';
import { validateBody } from '../middleware/validate.js';

/**
 * ADR-062 K2 — the second step of a sign-in. Mounted at `/auth` after `authRouter`
 * (its baseline bucket counts these paths). `/auth/login` answers
 * `403 AUTH_CODE_REQUIRED` with a challenge; it is redeemed here with the mailed
 * code. Both work for a locked business (K2.7).
 */
export interface TwoStepRouterDeps {
  readonly db: Kysely<DB>;
  readonly accessSecret: string;
  readonly emailSender: Pick<EmailSender, 'isEnabled' | 'send'> | null;
}

export function twoStepRouter(deps: TwoStepRouterDeps): ExpressRouter {
  const router = Router();

  /** K6 — per IP; the five tries per code are counted in the database. */
  const codeLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 30,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    skipSuccessfulRequests: true,
    handler: (req, _res, next) => {
      logger.warn({ bucket: 'login-code', path: req.originalUrl.split('?')[0] }, 'auth rate limit');
      next(domainError('AUTH_RATE_LIMITED', 429));
    },
  });

  router.post(
    '/login/code',
    codeLimiter,
    validateBody(LoginCodeRequestSchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { challenge, code, trustDevice } = req.body as LoginCodeRequest;
        // The mobile app keeps no cookies: a device row for it could never be used.
        const remember = trustDevice && req.header('X-Client') !== 'mobile';
        const result = await acceptCode(deps.db, 'login', { challenge, code }, async (trx, tenantId, userId) => {
          const user = await createUsersRepository(trx).findById(tenantId, userId);
          if (user === null) return null;
          return { user, deviceToken: remember ? await trustThisDevice(trx, tenantId, userId) : null };
        });
        if (result === 'wrong') return next(domainError('LOGIN_CODE_INVALID', 400));
        if (result === 'expired') return next(domainError('LOGIN_CHALLENGE_EXPIRED', 400));

        const { user, deviceToken } = result.accepted;
        if (deviceToken !== null) setTrustedDeviceCookie(res, user.id, deviceToken);
        res.status(200).json(await startSession(deps, req, res, user));
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/login/code/resend',
    codeLimiter,
    validateBody(LoginCodeResendRequestSchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { emailSender: sender } = deps;
        if (sender === null || !sender.isEnabled) return next(domainError('EMAIL_UNAVAILABLE', 503));
        const { challenge } = req.body as LoginCodeResendRequest;
        const result = await resendCode({ db: deps.db, sender }, 'login', challenge);
        if (result === 'expired') return next(domainError('LOGIN_CHALLENGE_EXPIRED', 400));
        if (result === 'limited') return next(domainError('LOGIN_CODE_RATE_LIMITED', 429));
        if (result === 'not_sent') return next(domainError('EMAIL_UNAVAILABLE', 503));
        res.status(202).json({ accepted: true });
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
