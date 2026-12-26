import { randomUUID } from 'node:crypto';
import express, {
  Router,
  type ErrorRequestHandler,
  type Request,
  type RequestHandler,
  type Response,
  type Router as ExpressRouter,
} from 'express';
import rateLimit from 'express-rate-limit';
import {
  PlatformSessionResponseSchema,
  PlatformSetupCompleteRequestSchema,
  PlatformSetupStartRequestSchema,
  PlatformSetupStartResponseSchema,
  PlatformSignInRequestSchema,
  PlatformSignOutRequestSchema,
} from '@restoran-pos/shared-types';
import type { z } from 'zod';
import { DUMMY_HASH, hashPassword, verifyPassword } from '../auth/password.js';
import type { EmailSender } from '../email/email-sender.js';
import { domainError } from '../errors.js';
import { logger } from '../logger.js';
import {
  clearPlatformCookie,
  requirePlatformSession,
  setPlatformCookie,
} from '../middleware/platform-session.js';
import { captureError as sentryCaptureError } from '../observability/sentry.js';
import { createPlatformIdentity, type FailureCount } from '../platform/identity.js';
import { openSecret, sealSecret } from '../platform/secret-seal.js';
import type { PlatformRuntime } from '../platform/startup.js';
import { base32, generateTotpSecret, matchTotp, otpauthUri } from '../platform/totp.js';
import { generateVerificationToken, sha256Hex } from '../signup/digests.js';
import { clientIpKey } from '../utils/client-ip-key.js';
import { platformSubscriptionsRouter } from './platform-subscriptions.js';

/**
 * ADR-065 PR-3 — identity of the platform admin screen: set-up, sign-in, sign-out,
 * "who am I". Mounted after `helmet` and BEFORE `cors`, `cookieParser` and the 10 MB
 * JSON parser (K4.2): the restaurant's origin gets no CORS header here, and no body
 * is read before the checks. The router answers every request itself, 404 included;
 * a request that fell through would reach `cors` after all.
 *
 * What the user typed (e-mail, password, code) is never logged, stored or put into
 * an error (K8: people type their password into the e-mail field).
 */
export interface PlatformLimits {
  /** Every /platform request per IP and minute. */
  readonly perMinute: number;
  /** K1.5 — unsuccessful sign-ins per IP in 15 minutes. */
  readonly signInPer15Min: number;
  /** Set-up requests per IP and hour; the 256-bit token is the real guard. */
  readonly setupPerHour: number;
}

export const DEFAULT_PLATFORM_LIMITS: PlatformLimits = { perMinute: 120, signInPer15Min: 5, setupPerHour: 20 };

export interface PlatformRouterDeps {
  /** null while `PLATFORM_ENABLED` is off or its settings are invalid → always 404. */
  readonly runtime: PlatformRuntime | null;
  readonly emailSender: Pick<EmailSender, 'send'> | null;
  /** `TENANT_ID`: refused by every change (ADR-053 K6.3). */
  readonly liveTenantId: string;
  /** Was this mail really delivered? Asked once, `NOTICE_CHECK_MS` after sending. */
  readonly isMailSent?: (idempotencyKey: string) => Promise<boolean>;
  /** Tests only. */
  readonly limits?: Partial<PlatformLimits>;
  readonly captureError?: (err: Error) => unknown;
  readonly compareCode?: typeof matchTotp;
  readonly noticeCheckMs?: number;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
/** Longer than all retries of the sender together (≈ 2.5 minutes). */
const NOTICE_CHECK_MS = 5 * MINUTE_MS;
/** K8 — failed sign-ins per hour from which an alarm is raised. */
const HOURLY_FAILURE_ALARM = 10;
/** K1.5 — the fifth wrong code locks the account. */
const CODE_ATTEMPTS = 5;

function notFound(res: Response): void {
  const { code, messageKey } = domainError('RESOURCE_NOT_FOUND', 404);
  res.status(404).json({ error: { code, message_key: messageKey } });
}

/** Without details: a zod message could repeat what was typed. */
function parseBody<T extends z.ZodTypeAny>(schema: T, req: Request): z.infer<T> {
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) throw domainError('VALIDATION_ERROR', 400);
  return parsed.data as z.infer<T>;
}

export function platformRouter(deps: PlatformRouterDeps): ExpressRouter {
  const router = Router();
  const { runtime } = deps;
  if (runtime === null) {
    router.use((_req, res) => notFound(res));
    return router;
  }

  const { origin, host, totpKey } = runtime;
  const identity = createPlatformIdentity(runtime.db);
  const limits: PlatformLimits = { ...DEFAULT_PLATFORM_LIMITS, ...deps.limits };
  const captureError = deps.captureError ?? sentryCaptureError;
  const compareCode = deps.compareCode ?? matchTotp;
  const session = { origin, identity };
  let failureAlarmHour: number | null = null;

  const alarm = (message: string): void => {
    logger.error(`[platform] ${message}`);
    captureError(new Error(`[platform] ${message}`));
  };

  // ── gate, origin, limits, body (K4.2.3) ──────────────────────────────────

  router.use((req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    // The RAW header: with `trust proxy` on, `req.hostname` believes X-Forwarded-Host.
    if (!runtime.isOpen() || req.headers.host !== host || (req.method !== 'GET' && req.method !== 'POST')) {
      notFound(res);
      return;
    }
    // The restaurant's page is "same-site", so its request carries the cookie; the
    // browser says so in Sec-Fetch-Site, which a script cannot set.
    const sentOrigin = req.headers.origin;
    const originFits = sentOrigin === origin || (sentOrigin === undefined && req.method === 'GET');
    next(
      req.headers['sec-fetch-site'] === 'same-origin' && originFits
        ? undefined
        : domainError('PLATFORM_ORIGIN_REJECTED', 403),
    );
  });

  const limiter = (bucket: string, windowMs: number, limit: number, skipSuccessfulRequests = false): RequestHandler =>
    rateLimit({
      windowMs,
      limit,
      skipSuccessfulRequests,
      keyGenerator: (req) => clientIpKey(req.ip),
      standardHeaders: 'draft-7',
      legacyHeaders: false,
      handler: (_req, _res, next) => {
        logger.warn({ bucket }, 'platform rate limit');
        next(domainError('PLATFORM_RATE_LIMITED', 429));
      },
    });
  router.use(limiter('all', MINUTE_MS, limits.perMinute));
  const setupLimiter = limiter('setup', HOUR_MS, limits.setupPerHour);
  const signInLimiter = limiter('sign-in', 15 * MINUTE_MS, limits.signInPer15Min, true);

  // A write needs a JSON body: no HTML form can send one.
  router.use((req, _res, next) => {
    next(req.method === 'POST' && req.is('application/json') === false ? domainError('VALIDATION_ERROR', 400) : undefined);
  });
  router.use(express.json({ limit: '8kb' }));

  // ── set-up (K1.3, K1.4) ──────────────────────────────────────────────────

  router.post('/setup/start', setupLimiter, async (req, res, next) => {
    try {
      const tokenHash = sha256Hex(parseBody(PlatformSetupStartRequestSchema, req).token);
      const account = await identity.checkSetupLink(tokenHash);
      if (account === undefined) throw domainError('PLATFORM_LINK_INVALID', 400);
      // New every time and stored nowhere: closing the page leaves no half account.
      const secret = generateTotpSecret();
      res.status(200).json(
        PlatformSetupStartResponseSchema.parse({
          handle: account.handle,
          otpauthUri: otpauthUri(secret, account.handle),
          secret: base32(secret),
          sealedSecret: sealSecret(totpKey, secret, { use: 'setup', operatorId: account.operator_id, tokenHash }),
        }),
      );
    } catch (err) {
      next(err);
    }
  });

  router.post('/setup/complete', setupLimiter, async (req, res, next) => {
    try {
      const input = parseBody(PlatformSetupCompleteRequestSchema, req);
      const tokenHash = sha256Hex(input.token);
      const account = await identity.checkSetupLink(tokenHash);
      if (account === undefined) throw domainError('PLATFORM_LINK_INVALID', 400);
      const operatorId = account.operator_id;
      const secret = openSecret(totpKey, input.sealedSecret, { use: 'setup', operatorId, tokenHash });
      if (secret === null) throw domainError('PLATFORM_SETUP_STALE', 400);
      const step = compareCode(secret, input.code, new Date());
      if (step === null) throw domainError('PLATFORM_CODE_INVALID', 400);

      const passwordHash = await hashPassword(input.password);
      const atRest = sealSecret(totpKey, secret, { use: 'rest', operatorId });
      const enrolled = await identity.enroll(tokenHash, passwordHash, atRest, step);
      if (enrolled === undefined) throw domainError('PLATFORM_LINK_INVALID', 400);
      logger.info({ event: 'platform.enrolled' }, 'platform.enrolled');
      // Not tied to the response: whoever stole the link could cut the connection and
      // so keep the owner from hearing of it.
      void sendEnrolledNotice(operatorId, enrolled.email);
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });

  /** K1.3 — whoever opened the link has the account, so its owner must hear of it. Never rejects. */
  async function sendEnrolledNotice(operatorId: string, to: string): Promise<void> {
    const failed = (): void => alarm('Kurulum bildirimi gönderilemedi — kurulumu hesap sahibine sorun (ADR-065 K1.3)');
    const idempotencyKey = `platform.operatorEnrolled:${operatorId}:${randomUUID()}`;
    const status = await deps.emailSender
      ?.send({ template: 'platform.operatorEnrolled', to, vars: {}, idempotencyKey, tenantId: null })
      .catch(() => undefined);
    if (status !== 'queued') {
      failed();
      return;
    }
    const { isMailSent } = deps;
    if (isMailSent === undefined) return;
    // Kept in memory: an API restart within these minutes loses the check (not the mail's ledger row).
    setTimeout(() => {
      void isMailSent(idempotencyKey).then(
        (sent) => (sent ? undefined : failed()),
        () => failed(),
      );
    }, deps.noticeCheckMs ?? NOTICE_CHECK_MS).unref();
  }

  // ── sign-in (K1.4, K1.5, K8) ─────────────────────────────────────────────

  /** K8 — at most one alarm per clock hour. */
  function watchFailures(count: FailureCount): void {
    const hour = Math.floor(Date.now() / HOUR_MS);
    if (count.failures_this_hour < HOURLY_FAILURE_ALARM || failureAlarmHour === hour) return;
    failureAlarmHour = hour;
    alarm(`Bir saatte ${HOURLY_FAILURE_ALARM} ya da daha çok başarısız yönetim girişi (ADR-065 K8)`);
  }

  router.post('/sign-in', signInLimiter, async (req, res, next) => {
    try {
      const input = parseBody(PlatformSignInRequestSchema, req);
      // One answer for every reason, a locked account included.
      const refused = domainError('PLATFORM_INVALID_CREDENTIALS', 401);

      const account = await identity.credentials(input.email);
      const passwordOk = await verifyPassword(input.password, account?.password_hash ?? DUMMY_HASH);
      if (account === undefined || !passwordOk) {
        watchFailures(await identity.countFailure('password'));
        throw refused;
      }

      // Committed before the comparison: parallel guesses get five tries, not twenty.
      const attempt = await identity.takeCodeAttempt(account.operator_id);
      if (!attempt.allowed) {
        watchFailures(attempt);
        throw refused;
      }
      const secret = openSecret(totpKey, account.totp_secret_enc, { use: 'rest', operatorId: account.operator_id });
      if (secret === null) {
        alarm('Kod sırrı açılamadı: PLATFORM_TOTP_KEY değişmiş olabilir, hesap için reset gerekir (ADR-065)');
        throw refused;
      }
      const step = compareCode(secret, input.code, new Date());
      const { token, tokenHash } = generateVerificationToken();
      if (step === null || !(await identity.openSession(account.operator_id, tokenHash, step))) {
        watchFailures(attempt);
        if (step === null && attempt.attempts_used === CODE_ATTEMPTS) {
          alarm('Doğru şifreyle 5 yanlış kod: şifreyi bilen biri deniyor olabilir, hesap 15 dakika kapalı (ADR-065 K1.5)');
        }
        throw refused;
      }

      // Reset and set up again since the password was read: `openSession` knows only the
      // account, so what was checked above may be the old credentials. A reset after this
      // line deletes the session itself.
      const current = await identity.credentials(input.email);
      if (current?.password_hash !== account.password_hash) {
        await identity.closeSession(tokenHash);
        throw refused;
      }
      const opened = await identity.touchSession(tokenHash);
      if (opened === undefined) throw refused; // reset or disabled in this very moment
      logger.info({ event: 'platform.signed_in' }, 'platform.signed_in');
      setPlatformCookie(res, origin, token, opened.expires_at);
      res.status(200).json(sessionBody(opened.handle, opened.expires_at));
    } catch (err) {
      next(err);
    }
  });

  router.get('/me', requirePlatformSession(session), (req, res, next) => {
    const current = req.platformSession;
    if (current === undefined) return next(domainError('PLATFORM_SESSION_INVALID', 401));
    res.status(200).json(sessionBody(current.handle, current.expiresAt));
  });

  router.post('/sign-out', requirePlatformSession(session), async (req, res, next) => {
    try {
      parseBody(PlatformSignOutRequestSchema, req);
      const current = req.platformSession;
      if (current === undefined) throw domainError('PLATFORM_SESSION_INVALID', 401);
      await identity.closeSession(current.sessionHash);
      clearPlatformCookie(res, origin);
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });

  router.use(
    '/tenants',
    platformSubscriptionsRouter({ db: runtime.db, origin, identity, liveTenantId: deps.liveTenantId, alarm }),
  );

  router.use((_req, res) => notFound(res));
  const bodyTooLarge: ErrorRequestHandler = (err: unknown, _req, _res, next) => {
    const type = typeof err === 'object' && err !== null && 'type' in err ? err.type : undefined;
    next(type === 'entity.too.large' ? domainError('PLATFORM_BODY_TOO_LARGE', 413) : err);
  };
  router.use(bodyTooLarge);
  return router;
}

function sessionBody(handle: string, expiresAt: Date): z.infer<typeof PlatformSessionResponseSchema> {
  return PlatformSessionResponseSchema.parse({ handle, expiresAt: expiresAt.toISOString() });
}
