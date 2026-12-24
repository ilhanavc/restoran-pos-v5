import {
  Router,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
  type Router as ExpressRouter,
} from 'express';
import rateLimit from 'express-rate-limit';
import type { Server as IoServer } from 'socket.io';
import type { Kysely } from 'kysely';
import type { DB } from '@restoran-pos/db';
import {
  EmailChangeConfirmSchema,
  PasswordResetConfirmSchema,
  PasswordResetRequestSchema,
  type AccountLinkAcceptedResponse,
  type AccountLinkConfirmedResponse,
  type PasswordResetRequest,
} from '@restoran-pos/shared-types';
import {
  completeEmailChange,
  completePasswordReset,
  sendPasswordResetLink,
} from '../auth/account-links.js';
import { resolveTenantFromSlug, slugRateLimitKey } from '../auth/tenantResolution.js';
import { isEmailSendingAvailable } from '../email/build-email-sender.js';
import type { EmailSender } from '../email/email-sender.js';
import { canonicalizeAddress } from '../email/recipient-hmac.js';
import { domainError } from '../errors.js';
import { logger } from '../logger.js';
import { validateBody } from '../middleware/validate.js';
import { captureError } from '../observability/sentry.js';
import { cutUserSessions } from '../realtime/session-cutoff.js';
import { afterResponse } from '../utils/after-response.js';

/**
 * ADR-061 — the public half of the emailed account links. Mounted at `/auth`
 * after `authRouter`, so its 60/min baseline bucket counts these paths too.
 *
 *   POST /auth/password-reset/request   → always the same 202
 *   POST /auth/password-reset/confirm
 *   POST /auth/email-change/confirm     (the request half is `POST /users/me/email-change`)
 *
 * They work for a locked tenant as well (K2.6): the owner has to get in to pay.
 */

export interface AccountLinkLimits {
  readonly requestIpPerHour: number;
  readonly requestIpPerDay: number;
  readonly requestAccountPerHour: number;
  /**
   * The account buckets include the IP, like the login one: without it anybody who
   * knows the address could lock its owner out of the reset. Across IPs the sender's
   * own cap (10 mails per recipient per day, ADR-056 K6.5) stops inbox bombing.
   */
  readonly requestAccountPerDay: number;
  readonly confirmIpPerHour: number;
}

export const DEFAULT_ACCOUNT_LINK_LIMITS: AccountLinkLimits = {
  requestIpPerHour: 5,
  requestIpPerDay: 20,
  requestAccountPerHour: 3,
  requestAccountPerDay: 8,
  confirmIpPerHour: 20,
};

export interface AccountLinksRouterDeps {
  readonly db: Kysely<DB>;
  /** Default (legacy) tenant for a request without a business code, as in `/auth/login`. */
  readonly tenantId: string;
  readonly emailSender: Pick<EmailSender, 'isEnabled' | 'send'> | null;
  readonly io?: IoServer;
  /** Tests only. */
  readonly limits?: Partial<AccountLinkLimits>;
}

const ACCEPTED_BODY: AccountLinkAcceptedResponse = { accepted: true };
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/**
 * IP + business code + canonical address, counted whether or not such an account
 * exists. Runs AFTER `validateBody`: the trimmed, length-checked values are the
 * ones used, so padding with spaces cannot open a fresh bucket.
 */
function accountKey(req: Request): string {
  const { email, tenantSlug } = req.body as PasswordResetRequest;
  return `${req.ip ?? '<no-ip>'}|${slugRateLimitKey(tenantSlug)}|${canonicalizeAddress(email)}`;
}

function limiter(
  bucket: string,
  windowMs: number,
  limit: number,
  keyGenerator?: (req: Request) => string,
): RequestHandler {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    handler: (req, _res, next) => {
      // Bucket + path only: no IP, address or query string (auth.ts S139/S141).
      logger.warn({ bucket, path: req.originalUrl.split('?')[0] }, 'account link rate limit');
      next(domainError('ACCOUNT_LINK_RATE_LIMITED', 429));
    },
    ...(keyGenerator !== undefined ? { keyGenerator } : {}),
  });
}

export function accountLinksRouter(deps: AccountLinksRouterDeps): ExpressRouter {
  const router = Router();
  const limits: AccountLinkLimits = { ...DEFAULT_ACCOUNT_LINK_LIMITS, ...deps.limits };

  router.post(
    '/password-reset/request',
    limiter('reset-ip-hour', HOUR_MS, limits.requestIpPerHour),
    limiter('reset-ip-day', DAY_MS, limits.requestIpPerDay),
    validateBody(PasswordResetRequestSchema),
    limiter('reset-account-hour', HOUR_MS, limits.requestAccountPerHour, accountKey),
    limiter('reset-account-day', DAY_MS, limits.requestAccountPerDay, accountKey),
    (req: Request, res: Response, next: NextFunction) => {
      const sender = deps.emailSender;
      // K5: the same refusal for everybody — never "sent" when nothing can be sent.
      if (sender === null || !isEmailSendingAvailable(sender)) {
        next(domainError('EMAIL_UNAVAILABLE', 503));
        return;
      }
      const { email, tenantSlug } = req.body as PasswordResetRequest;
      afterResponse(res, async () => {
        try {
          const tenantId = await resolveTenantFromSlug(deps.db, tenantSlug, deps.tenantId);
          if (tenantId === null) return;
          await sendPasswordResetLink({ db: deps.db, sender }, { tenantId, email });
        } catch {
          // The user already got the 202, so this must not stay silent. Fixed text:
          // a database error may quote the row.
          logger.error({ event: 'password_reset.link_failed' }, 'password reset link could not be created');
          captureError(new Error('Şifre yenileme bağlantısı oluşturulamadı (ADR-061 K2)'));
        }
      });
      res.status(202).json(ACCEPTED_BODY);
    },
  );

  const confirmLimiter = limiter('confirm-ip', HOUR_MS, limits.confirmIpPerHour);

  router.post(
    '/password-reset/confirm',
    confirmLimiter,
    validateBody(PasswordResetConfirmSchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const done = await completePasswordReset(deps.db, req.body as { token: string; newPassword: string });
        if (done === null) {
          next(domainError('ACCOUNT_LINK_INVALID', 400));
          return;
        }
        cutUserSessions(deps.io, done.userId);
        const body: AccountLinkConfirmedResponse = { tenantSlug: done.tenantSlug };
        res.status(200).json(body);
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/email-change/confirm',
    confirmLimiter,
    validateBody(EmailChangeConfirmSchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const done = await completeEmailChange(deps.db, (req.body as { token: string }).token);
        if (done === null) {
          next(domainError('ACCOUNT_LINK_INVALID', 400));
          return;
        }
        cutUserSessions(deps.io, done.userId);
        const { emailSender } = deps;
        const { oldEmail } = done;
        if (emailSender !== null && oldEmail !== null) {
          afterResponse(res, () =>
            emailSender.send({
              template: 'email.changedNotice',
              to: oldEmail,
              vars: { tenantName: done.tenantName },
              idempotencyKey: `email.changedNotice:${done.userId}:${Date.now()}`,
              tenantId: done.tenantId,
            }),
          );
        }
        const body: AccountLinkConfirmedResponse = { tenantSlug: done.tenantSlug };
        res.status(200).json(body);
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
