import { randomUUID } from 'node:crypto';
import express, {
  Router,
  type ErrorRequestHandler,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
  type Router as ExpressRouter,
} from 'express';
import rateLimit from 'express-rate-limit';
import { sql, type Kysely } from 'kysely';
import type { DB } from '@restoran-pos/db';
import { isDisposableEmailDomain, trialEndsAt } from '@restoran-pos/shared-domain';
import {
  LEGAL_DOCUMENTS,
  SIGNUP_HONEYPOT_FIELD,
  SIGNUP_MIN_FILL_MS,
  SignupRequestSchema,
  SignupVerifyRequestSchema,
  type SignupAcceptedResponse,
  type SignupConsents,
  type SignupVerifyResponse,
} from '@restoran-pos/shared-types';
import { hashPassword } from '../auth/password.js';
import { isEmailSendingAvailable } from '../email/build-email-sender.js';
import type { EmailSender } from '../email/email-sender.js';
import { canonicalizeAddress } from '../email/recipient-hmac.js';
import { domainError } from '../errors.js';
import type { LegalRegisterGate } from '../legal/legal-register-check.js';
import { logger } from '../logger.js';
import { captureError as sentryCaptureError } from '../observability/sentry.js';
import type { SignupConfig } from '../signup/config.js';
import {
  generateVerificationToken,
  inviteCodeHash,
  sha256Hex,
  signupEmailHmac,
  signupIpHmac,
} from '../signup/digests.js';

/**
 * ADR-055 PR-2 — self-service signup: `POST /signup` (application) and
 * `POST /signup/verify` (email link → business opened, trial starts).
 *
 * 🔑 Binding security conditions (security-reviewer, ADR-055 PR-1 note S3):
 *   · `deps.db` is the `app_signup` pool (EXECUTE on the two SECURITY DEFINER
 *     functions, no table privilege). It is handed to THIS router only, and the
 *     router runs exactly two parameterised statements (Kysely `sql` template).
 *   · The link token is generated here (`randomBytes(32)`), the DB sees only its SHA-256.
 *   · Every application outcome that depends on WHO applies (email already had a
 *     trial, IP quota, invite unknown, bot signals) answers the SAME `202` + the
 *     SAME body; bcrypt (cost 12) runs on each of those paths so their timing does
 *     not differ materially; the outcome-dependent email is sent AFTER the response.
 *     Explicit, allowed refusals (they depend on the input, not on a person):
 *     400 invalid input · 409 stale consent texts (ADR Amd 2026-12-03 b) ·
 *     422 disposable domain (K1.4) · 429 rate limit (K5.1).
 *   · Closed gate (flag off · no pool · email unavailable or breaker tripped ·
 *     legal register not current · pepper unusable) → the router steps aside and
 *     the request ends as the app's ordinary 404, exactly like an unknown path.
 *   · Logs carry an event + reason code only: never the email, IP, name or token.
 */

export interface SignupLimits {
  /** K5.1: `POST /signup` per IP. */
  readonly ipPerHour: number;
  readonly ipPerDay: number;
  /** K5.1: applications for the same canonical email (inbox bombing). */
  readonly emailPer24h: number;
  /** K5.1: all applications, platform-wide (429 + Sentry). */
  readonly globalPerHour: number;
  /** K5.1: `POST /signup/verify` per IP. */
  readonly verifyIpPerHour: number;
}

export const DEFAULT_SIGNUP_LIMITS: SignupLimits = {
  ipPerHour: 5,
  ipPerDay: 20,
  emailPer24h: 3,
  globalPerHour: 30,
  verifyIpPerHour: 20,
};

export interface SignupRouterDeps {
  /** `app_signup` pool (ADR-055 K3.1); `null` while signup is disabled (pool never opened). */
  readonly db: Kysely<DB> | null;
  readonly config: SignupConfig;
  readonly emailSender: Pick<EmailSender, 'isEnabled' | 'send'> | null;
  readonly legalRegister: Pick<LegalRegisterGate, 'isLegalRegisterCurrent'> | null;
  /** Tests only. */
  readonly limits?: Partial<SignupLimits>;
  readonly captureError?: (err: unknown) => unknown;
  readonly now?: () => Date;
}

/** K9 + ADR-056 K4.5 + ADR-057 K3.5 + Amd 2-1: every condition is read per request. */
export function isSignupOpen(deps: SignupRouterDeps): boolean {
  return (
    deps.config.enabled &&
    deps.config.pepper !== null &&
    deps.db !== null &&
    deps.emailSender !== null &&
    isEmailSendingAvailable(deps.emailSender) &&
    deps.legalRegister !== null &&
    deps.legalRegister.isLegalRegisterCurrent()
  );
}

const ACCEPTED_BODY: SignupAcceptedResponse = { accepted: true };
const SIGNUP_TIME_ZONE = 'Europe/Istanbul';
/** Burned when the body carries no usable password (bot paths): same bcrypt cost. */
const FILLER_PASSWORD = 'signup-timing-filler';
/** RFC 5321 maximum; longer keys would only bloat the in-memory limiter store (S139 C-1). */
const MAX_EMAIL_KEY_LEN = 254;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

type RejectReason =
  | 'honeypot'
  | 'too_fast'
  | 'validation'
  | 'consent_stale'
  | 'disposable_domain'
  | 'invite_missing'
  | 'email_trial_used'
  | 'ip_quota'
  | 'invite_invalid'
  | 'link_invalid';

/** K8.2 counters: event name + reason code, nothing else. */
function logRejected(reason: RejectReason): void {
  logger.info({ event: 'signup.rejected', reason }, 'signup.rejected');
}

/**
 * A DB error may quote the row (`Failing row contains (…email…)`), so it never
 * travels further as-is: only the SQLSTATE survives into logs / Sentry.
 */
class SignupDbError extends Error {
  constructor(fn: 'signup_request_create' | 'signup_complete', err: unknown) {
    const code = typeof err === 'object' && err !== null && 'code' in err ? String(err.code) : 'unknown';
    super(`${fn} failed (SQLSTATE ${code})`);
    this.name = 'SignupDbError';
  }
}

/** Runs `task` once the response has been handed to the socket (or the client went away). */
function afterResponse(res: Response, task: () => Promise<unknown>): void {
  let started = false;
  const run = (): void => {
    if (started) return;
    started = true;
    void task().catch(() => undefined);
  };
  res.once('finish', run);
  res.once('close', run);
}

/** K5.2: honeypot filled or the form came back faster than a human fills it. */
function botSignal(body: unknown): 'honeypot' | 'too_fast' | null {
  const record = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
  const honeypot = record[SIGNUP_HONEYPOT_FIELD];
  if (honeypot !== undefined && !(typeof honeypot === 'string' && honeypot.length === 0)) return 'honeypot';
  const elapsed = record['elapsedMs'];
  if (typeof elapsed !== 'number' || !Number.isFinite(elapsed) || elapsed < SIGNUP_MIN_FILL_MS) return 'too_fast';
  return null;
}

function rawPassword(body: unknown): string {
  const value = typeof body === 'object' && body !== null ? (body as Record<string, unknown>)['password'] : undefined;
  return typeof value === 'string' && value.length > 0 ? value.slice(0, 128) : FILLER_PASSWORD;
}

/** ADR-057 K6.1/K6.2: the two items must be exactly the manifest's current versions. */
function consentsAreCurrent(consents: SignupConsents): boolean {
  return consents.every(
    (item) => LEGAL_DOCUMENTS[item.kind].version === item.version && LEGAL_DOCUMENTS[item.kind].sha256 === item.sha256,
  );
}

/**
 * K5.1 "same normalised email" bucket: the K5.4 canonical form, so `ali+1@…` and
 * `a.li@gmail.com` cannot each get a fresh budget against the same inbox.
 */
function emailKey(req: Request): string {
  const raw = (req.body as { email?: unknown } | undefined)?.email;
  return typeof raw === 'string' && raw.trim() !== ''
    ? // slice FIRST: never copy an oversized string (S139 C-1).
      canonicalizeAddress(raw.slice(0, MAX_EMAIL_KEY_LEN))
    : '<no-email>';
}

export function signupRouter(deps: SignupRouterDeps): ExpressRouter {
  const router = Router();
  const limits: SignupLimits = { ...DEFAULT_SIGNUP_LIMITS, ...deps.limits };
  const captureError = deps.captureError ?? sentryCaptureError;
  const now = deps.now ?? ((): Date => new Date());
  let globalAlarmAt: number | null = null;

  // Gate FIRST, before the body is even read: a closed signup is
  // indistinguishable from a path that does not exist (K9 "404").
  router.use((_req, _res, next) => {
    next(isSignupOpen(deps) ? undefined : 'router');
  });
  // K5.1: the route's own 8 KB limit; mounted before the app's 10 MB parser.
  router.use(express.json({ limit: '8kb' }));

  const limitHandler =
    (bucket: 'ip-hour' | 'ip-day' | 'email' | 'global' | 'verify-ip') =>
    (req: Request, _res: Response, next: NextFunction): void => {
      // Bucket + path only: no IP, no email, no query string (auth.ts S139/S141).
      logger.warn({ bucket, path: req.originalUrl.split('?')[0] }, 'signup rate limit');
      if (bucket === 'global') {
        const at = Date.now();
        if (globalAlarmAt === null || at - globalAlarmAt >= HOUR_MS) {
          globalAlarmAt = at;
          captureError(new Error('Kayıt başvurularında küresel saatlik sınır aşıldı (ADR-055 K5.1)'));
        }
      }
      next(domainError('SIGNUP_RATE_LIMITED', 429));
    };
  const limiter = (
    bucket: Parameters<typeof limitHandler>[0],
    windowMs: number,
    limit: number,
    keyGenerator?: (req: Request) => string,
  ): RequestHandler =>
    rateLimit({
      windowMs,
      limit,
      standardHeaders: 'draft-7',
      legacyHeaders: false,
      handler: limitHandler(bucket),
      ...(keyGenerator !== undefined ? { keyGenerator } : {}),
    });

  // Per-IP buckets first: one noisy IP is cut off before it eats the global budget.
  const applyLimiters = [
    limiter('ip-hour', HOUR_MS, limits.ipPerHour),
    limiter('ip-day', DAY_MS, limits.ipPerDay),
    limiter('email', DAY_MS, limits.emailPer24h, emailKey),
    limiter('global', HOUR_MS, limits.globalPerHour, () => 'global'),
  ];
  const verifyLimiter = limiter('verify-ip', HOUR_MS, limits.verifyIpPerHour);

  const accepted = (res: Response): void => {
    res.status(202).json(ACCEPTED_BODY);
  };

  router.post('/', ...applyLimiters, async (req, res, next) => {
    logger.info({ event: 'signup.requested' }, 'signup.requested');
    try {
      const body: unknown = req.body;
      const bot = botSignal(body);
      if (bot !== null) {
        await hashPassword(rawPassword(body));
        logRejected(bot);
        accepted(res);
        return;
      }
      const parsed = SignupRequestSchema.safeParse(body);
      if (!parsed.success) {
        logRejected('validation');
        next(parsed.error);
        return;
      }
      const input = parsed.data;
      if (!consentsAreCurrent(input.consents)) {
        logRejected('consent_stale');
        next(domainError('SIGNUP_CONSENT_STALE', 409));
        return;
      }
      if (isDisposableEmailDomain(input.email)) {
        logRejected('disposable_domain');
        next(domainError('SIGNUP_EMAIL_DISPOSABLE', 422));
        return;
      }

      const passwordHash = await hashPassword(input.password);
      if (deps.config.mode === 'invite' && input.inviteCode === undefined) {
        logRejected('invite_missing');
        accepted(res);
        return;
      }

      const db = deps.db;
      const pepper = deps.config.pepper;
      const sender = deps.emailSender;
      if (db === null || pepper === null || sender === null) throw new Error('signup gate invariant');
      const { token, tokenHash } = generateVerificationToken();
      let outcome: string | undefined;
      try {
        const result = await sql<{ outcome: string }>`
          SELECT public.signup_request_create(
            ${input.email}, ${passwordHash}, ${input.tenantName}, ${JSON.stringify(input.consents)}::jsonb,
            ${signupEmailHmac(pepper, input.email)}, ${signupIpHmac(pepper, req.ip ?? '')},
            ${tokenHash}, ${deps.config.mode === 'invite' && input.inviteCode !== undefined ? inviteCodeHash(input.inviteCode) : null}
          ) AS outcome`.execute(db);
        outcome = result.rows[0]?.outcome;
      } catch (err) {
        throw new SignupDbError('signup_request_create', err);
      }

      switch (outcome) {
        case 'ok':
          accepted(res);
          afterResponse(res, () =>
            sender.send({
              template: 'signup.verify',
              to: input.email,
              vars: { token },
              idempotencyKey: `signup.verify:${randomUUID()}`,
              tenantId: null,
            }),
          );
          return;
        case 'email_trial_used':
        case 'ip_quota':
          logRejected(outcome);
          accepted(res);
          afterResponse(res, () =>
            sender.send({
              template: 'signup.contactUs',
              to: input.email,
              vars: {},
              idempotencyKey: `signup.contactUs:${randomUUID()}`,
              tenantId: null,
            }),
          );
          return;
        case 'invite_invalid':
          logRejected(outcome);
          accepted(res);
          return;
        case 'consent_stale':
          // Only reachable if the register changed after the startup check.
          logRejected('consent_stale');
          next(domainError('SIGNUP_CONSENT_STALE', 409));
          return;
        default:
          throw new Error('signup_request_create returned an unknown outcome');
      }
    } catch (err) {
      next(err);
    }
  });

  router.post('/verify', verifyLimiter, async (req, res, next) => {
    try {
      const parsed = SignupVerifyRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        logRejected('link_invalid');
        next(domainError('SIGNUP_LINK_INVALID', 400));
        return;
      }
      const db = deps.db;
      const sender = deps.emailSender;
      if (db === null || sender === null) throw new Error('signup gate invariant');
      const trialEnds = trialEndsAt(now(), SIGNUP_TIME_ZONE);
      let opened: { tenant_id: string; slug: string; email: string; tenant_name: string } | undefined;
      try {
        const result = await sql<{ tenant_id: string; slug: string; email: string; tenant_name: string }>`
          SELECT tenant_id, slug, email, tenant_name
            FROM public.signup_complete(${sha256Hex(parsed.data.token)}, ${trialEnds.toISOString()}::timestamptz)`.execute(db);
        opened = result.rows[0];
      } catch (err) {
        throw new SignupDbError('signup_complete', err);
      }
      if (opened === undefined) {
        logRejected('link_invalid');
        next(domainError('SIGNUP_LINK_INVALID', 400));
        return;
      }
      logger.info({ event: 'signup.verified' }, 'signup.verified');
      const response: SignupVerifyResponse = { tenantSlug: opened.slug };
      res.status(200).json(response);
      const tenant = opened;
      const supportEmail = deps.config.supportEmail;
      afterResponse(res, async () => {
        await sender.send({
          template: 'signup.welcome',
          to: tenant.email,
          vars: { tenantName: tenant.tenant_name, tenantSlug: tenant.slug },
          idempotencyKey: `signup.welcome:${tenant.tenant_id}`,
          tenantId: tenant.tenant_id,
        });
        if (supportEmail === null) return;
        await sender.send({
          template: 'owner.newSignup',
          to: supportEmail,
          vars: { tenantName: tenant.tenant_name, tenantSlug: tenant.slug, signupEmail: tenant.email },
          idempotencyKey: `owner.newSignup:${tenant.tenant_id}`,
          tenantId: tenant.tenant_id,
        });
      });
    } catch (err) {
      next(err);
    }
  });

  // K5.1: the 8 KB parser's refusal becomes a 413 (the app-wide mapper has no 413).
  const bodyTooLarge: ErrorRequestHandler = (err: unknown, _req, _res, next) => {
    const type = typeof err === 'object' && err !== null && 'type' in err ? err.type : undefined;
    next(type === 'entity.too.large' ? domainError('SIGNUP_BODY_TOO_LARGE', 413) : err);
  };
  router.use(bodyTooLarge);

  return router;
}

