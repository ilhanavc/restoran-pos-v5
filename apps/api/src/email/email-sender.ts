/**
 * ADR-056 K3 + K4 — the single entry point for transactional email.
 *
 * `send()` returns right after the ledger bookkeeping — `queued` · `duplicate` ·
 * `rate_limited` · `disabled` — and NEVER throws, NEVER waits for the provider.
 * The caller must not answer the user differently based on the result (K4.1:
 * no existence leak); call it after the response has been sent (K3.1).
 *
 * Queue: in-memory, single process (ADR-010 §5), bounded (500), concurrency 2.
 * A restart loses what is still queued; the ledger row stays `queued` (K3.4).
 *
 * Logging (K6.4): only `template`, `idempotencyKey`, `status`, `error_code`,
 * `attempt`, `durationMs`. Never the recipient, subject, body, URL or anything
 * the provider returned — pino's path redaction does not cover our own fields,
 * so this module is responsible for it. Errors are never passed to the logger or
 * to Sentry as-is (their message may quote the provider body); Sentry gets a
 * fixed message only.
 */
import {
  EmailErrorCodeSchema,
  EmailIdempotencyKeySchema,
  EmailTemplateSchema,
  EmailTemplateVarsSchemas,
  type EmailErrorCode,
  type EmailSendStatus,
  type EmailTemplate,
  type EmailTemplateVars,
} from '@restoran-pos/shared-types';
import { z } from 'zod';
import { RECIPIENT_LIMIT_EXEMPT, type EmailLedger } from './email-ledger.js';
import type { EmailMessage, EmailProvider, ProviderResult } from './email-provider.js';
import { isUsablePepper } from './email-config.js';
import { recipientHmac } from './recipient-hmac.js';

export interface SendInput<T extends EmailTemplate> {
  readonly template: T;
  readonly to: string;
  readonly vars: EmailTemplateVars<T>;
  readonly idempotencyKey: string;
  readonly tenantId: string | null;
}

export interface EmailSender {
  /**
   * `false` in `disabled` mode (ADR-055 uses it to keep signup closed, K4.5), and
   * from the first `provider_auth` answer on (ADR-055 Amd 2-1 circuit breaker).
   */
  readonly isEnabled: boolean;
  send<T extends EmailTemplate>(input: SendInput<T>): Promise<EmailSendStatus>;
  /** Graceful shutdown (ADR-050 K3): stop accepting, wait ≤ `timeoutMs` for the queue. */
  drain(timeoutMs: number): Promise<void>;
}

/** Structured log fields allowed by K6.4 — nothing else is ever logged. */
interface EmailLogFields {
  template: string;
  idempotencyKey: string;
  status: string;
  error_code?: EmailErrorCode;
  attempt?: number;
  durationMs?: number;
}

export interface EmailSenderLogger {
  debug(fields: EmailLogFields, msg: string): void;
  info(fields: EmailLogFields, msg: string): void;
  warn(fields: EmailLogFields, msg: string): void;
  error(fields: EmailLogFields, msg: string): void;
}

export interface EmailSenderLimits {
  readonly queueCapacity: number;
  readonly concurrency: number;
  readonly perRecipientPer24h: number;
  readonly globalPer24h: number;
  readonly requestTimeoutMs: number;
  /**
   * Wait before each retry of a retryable failure (K4.4); its length is the
   * number of retries. Injectable so tests do not wait minutes.
   */
  readonly retryDelaysMs: readonly number[];
}

/**
 * ADR-056 K3.1 (500, 2), K6.5 (10 / 24 h, 200 / day), K4.4 (10 s per request;
 * retries after ≈ 5 s, 30 s, 2 min — at most 3 retries after the first call).
 */
export const DEFAULT_EMAIL_LIMITS: EmailSenderLimits = {
  queueCapacity: 500,
  concurrency: 2,
  perRecipientPer24h: 10,
  globalPer24h: 200,
  requestTimeoutMs: 10_000,
  retryDelaysMs: [5_000, 30_000, 120_000],
};

/**
 * K4.4: only a network error, a timeout, 429 or 5xx is retried. A 4xx (invalid
 * address, block list, our account's key/quota) and an adapter bug (`internal`)
 * are final on the first answer.
 */
const RETRYABLE_ERROR_CODES: ReadonlySet<EmailErrorCode> = new Set([
  'network',
  'timeout',
  'provider_throttled',
  'provider_unavailable',
]);

/** K8.3 alarm thresholds. */
const HOUR_MS = 60 * 60 * 1000;
const FAILURE_RATE_MIN_ATTEMPTS = 5;
const FAILURE_RATE_THRESHOLD = 0.2;
const CONSECUTIVE_FAILED_ALARM = 3;

export interface EmailSenderDeps {
  /** `null` = disabled mode: `send()` returns `disabled` without touching the DB. */
  readonly provider: EmailProvider | null;
  readonly ledger: EmailLedger;
  /** `SIGNUP_HMAC_PEPPER` (ADR-055); required when `provider` is set. */
  readonly pepper: string;
  readonly logger: EmailSenderLogger;
  readonly captureError: (err: unknown) => unknown;
  readonly limits?: Partial<EmailSenderLimits>;
  readonly now?: () => number;
}

/**
 * ADR-062 K6 — sign-in codes per 24 h. The tenant cap keeps one business from using
 * up the shared daily cap (200): then nobody else's admins could sign in (K3). The
 * recipient cap is above the per-user one (15), so an owner who changes a stolen
 * password can still get a code the same day.
 */
export const LOGIN_CODE_CAPS = { perRecipient: 30, perTenant: 40 } as const;

interface Job {
  readonly message: EmailMessage;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const EmailAddressSchema = z.string().trim().email().max(254);
const TenantIdSchema = z.string().uuid().nullable();
/** Variables whose value must never appear in the idempotency key (LOW-6). */
const SECRET_VAR_NAME = /token|url/i;

export function createEmailSender(deps: EmailSenderDeps): EmailSender {
  const limits: EmailSenderLimits = { ...DEFAULT_EMAIL_LIMITS, ...deps.limits };
  const now = deps.now ?? Date.now;
  const { ledger, logger } = deps;
  // Defence in depth (review LOW-4): a real provider with an unusable pepper would
  // write guessable/colliding recipient digests → behave exactly like `disabled`,
  // whatever the caller's config resolution said.
  const hasUsablePepper = isUsablePepper(deps.pepper);
  const provider = hasUsablePepper ? deps.provider : null;
  if (deps.provider !== null && !hasUsablePepper) {
    logger.error(
      { template: 'none', idempotencyKey: 'none', status: 'disabled', error_code: 'internal' },
      'email.pepper_unusable',
    );
    deps.captureError(new Error('E-posta göndericisi kapalı: SIGNUP_HMAC_PEPPER kullanılamaz (ADR-056 K3.2)'));
  }
  const queue: Job[] = [];
  /** UTC day (`YYYY-MM-DD`) on which the 50 % warning was already raised (LOW-7). */
  let halfCapWarnedOn: string | null = null;
  /** Keys queued or being delivered by THIS process (same key twice → one send). */
  const inFlight = new Set<string>();
  let active = 0;
  let closing = false;
  let idleWaiters: Array<() => void> = [];
  /** Aborted by `drain()`: a retry that is still waiting gives up at once. */
  const stopRetries = new AbortController();
  /** K8.3: outcome of every provider call in the last hour (`ok`). */
  const recentAttempts: Array<{ readonly at: number; readonly ok: boolean }> = [];
  let failureRateAlarmedAt: number | null = null;
  /** K8.3: final `failed` outcomes in a row (`sent` resets; `dropped` is the recipient's). */
  let consecutiveFailed = 0;
  /**
   * ADR-055 Amd 2-1 — circuit breaker: once the provider refuses our key
   * (`provider_auth`), `isEnabled` turns `false` so the signup routes 404 instead
   * of accepting applications whose link can never arrive. In-process only: it is
   * cleared by fixing the key and restarting the API.
   */
  let authTripped = false;

  function alarm(message: string): void {
    // Fixed text only: Sentry never sees a recipient, key or provider body.
    deps.captureError(new Error(message));
  }

  /** K8.3: ≥ 5 provider calls within an hour and > 20 % of them failed → alarm (≤ 1 per hour). */
  function trackAttempt(ok: boolean, base: { template: string; idempotencyKey: string }): void {
    const at = now();
    recentAttempts.push({ at, ok });
    while (recentAttempts.length > 0 && (recentAttempts[0]?.at ?? at) <= at - HOUR_MS) recentAttempts.shift();
    const failures = recentAttempts.filter((attempt) => !attempt.ok).length;
    const isAlarming =
      recentAttempts.length >= FAILURE_RATE_MIN_ATTEMPTS &&
      failures / recentAttempts.length > FAILURE_RATE_THRESHOLD;
    if (!isAlarming || (failureRateAlarmedAt !== null && at - failureRateAlarmedAt < HOUR_MS)) return;
    failureRateAlarmedAt = at;
    logger.error({ ...base, status: 'alarm' }, 'email.alarm.failure_rate');
    alarm('E-posta sağlayıcısında son bir saatte denemelerin %20\'sinden fazlası başarısız (ADR-056 K8.3)');
  }

  /** K8.3: three final `failed` in a row → one alarm per streak. */
  function trackOutcome(status: 'sent' | 'failed' | 'dropped', base: { template: string; idempotencyKey: string }): void {
    if (status === 'sent') consecutiveFailed = 0;
    if (status !== 'failed') return;
    consecutiveFailed += 1;
    if (consecutiveFailed !== CONSECUTIVE_FAILED_ALARM) return;
    logger.error({ ...base, status: 'alarm' }, 'email.alarm.consecutive_failed');
    alarm('E-posta art arda 3 kez gönderilemedi (ADR-056 K8.3)');
  }

  /** Amd 2-1: the first `provider_auth` trips the breaker and raises ONE alarm (fixed text, no PII). */
  function trackAuth(result: ProviderResult, base: { template: string; idempotencyKey: string }): void {
    if (result.ok || result.errorCode !== 'provider_auth' || authTripped) return;
    authTripped = true;
    logger.error({ ...base, status: 'alarm', error_code: 'provider_auth' }, 'email.alarm.provider_auth');
    alarm('E-posta sağlayıcısı anahtarı reddetti (provider_auth) — kayıt kapandı, yeniden başlatmaya dek (ADR-055 Amd 2-1)');
  }

  /** `null` = no retry: success, a final error, retries used up, or shutting down. */
  function retryDelay(result: ProviderResult, attempt: number): number | null {
    if (result.ok || closing || !RETRYABLE_ERROR_CODES.has(result.errorCode)) return null;
    return limits.retryDelaysMs[attempt - 1] ?? null;
  }

  /** K6.5 / K8.3: once per UTC day, as soon as the rolling count reaches half the cap. */
  function warnAtHalfCap(countAfter: number, base: { template: string; idempotencyKey: string }): void {
    const today = new Date(now()).toISOString().slice(0, 10);
    if (countAfter < Math.ceil(limits.globalPer24h / 2) || halfCapWarnedOn === today) return;
    halfCapWarnedOn = today;
    logger.warn({ ...base, status: 'queued' }, 'email.global_cap_half');
    alarm('E-posta küresel günlük tavanının yarısına ulaşıldı (ADR-056 K6.5)');
  }

  function notifyIfIdle(): void {
    if (active > 0 || queue.length > 0) return;
    const waiters = idleWaiters;
    idleWaiters = [];
    for (const resolve of waiters) resolve();
  }

  function pump(): void {
    while (active < limits.concurrency && queue.length > 0) {
      const job = queue.shift();
      if (job === undefined) break;
      active += 1;
      void deliver(job).finally(() => {
        active -= 1;
        inFlight.delete(job.message.idempotencyKey);
        pump();
        notifyIfIdle();
      });
    }
  }

  async function writeLedger(base: { template: string; idempotencyKey: string }, write: () => Promise<void>): Promise<void> {
    try {
      await write();
    } catch {
      logger.error({ ...base, status: 'ledger_error', error_code: 'internal' }, 'email.ledger_write_failed');
      alarm('E-posta teslim defteri güncellenemedi (ADR-056 K3.2)');
    }
  }

  /**
   * K4.4: the job keeps its concurrency slot while it waits for a retry — during
   * a provider outage that is the back-pressure we want (the queue fills, then
   * `queue_full`), rather than hammering the provider with the next message.
   */
  async function deliver(job: Job): Promise<void> {
    const { template, idempotencyKey } = job.message;
    const base = { template, idempotencyKey };
    const startedAt = now();
    for (let attempt = 1; ; attempt += 1) {
      const result = await callProvider(job.message);
      trackAttempt(result.ok, base);
      trackAuth(result, base);
      const delay = retryDelay(result, attempt);
      if (result.ok || delay === null) {
        await finish(job, result, attempt, now() - startedAt, true);
        return;
      }
      // This attempt is counted now; the row stays `queued` while we wait.
      await writeLedger(base, () => ledger.recordRetry(idempotencyKey, result.errorCode));
      logger.warn({ ...base, status: 'retrying', error_code: result.errorCode, attempt }, 'email.retry_scheduled');
      if (!(await sleep(delay, stopRetries.signal))) {
        // Shutdown during the wait: give up, the attempt is already counted.
        await finish(job, result, attempt, now() - startedAt, false);
        return;
      }
    }
  }

  async function finish(
    job: Job,
    result: ProviderResult,
    attempt: number,
    durationMs: number,
    isAttemptUncounted: boolean,
  ): Promise<void> {
    const { template, idempotencyKey } = job.message;
    const base = { template, idempotencyKey };
    if (result.ok) {
      await writeLedger(base, () => ledger.markSent(idempotencyKey, sanitizeMessageId(result.providerMessageId)));
      logger.info({ ...base, status: 'sent', attempt, durationMs }, 'email.delivered');
      trackOutcome('sent', base);
      return;
    }
    const status = result.permanent ? 'dropped' : 'failed';
    await writeLedger(base, () => ledger.markUnsent(idempotencyKey, status, result.errorCode, isAttemptUncounted));
    logger.warn({ ...base, status, error_code: result.errorCode, attempt, durationMs }, 'email.not_delivered');
    trackOutcome(status, base);
  }

  async function callProvider(message: EmailMessage): Promise<ProviderResult> {
    if (provider === null) return { ok: false, errorCode: 'internal', permanent: false };
    try {
      const result = await provider.deliver(message, AbortSignal.timeout(limits.requestTimeoutMs));
      if (result.ok) return result;
      // An adapter bug must not smuggle free text into the ledger/logs.
      const code = EmailErrorCodeSchema.safeParse(result.errorCode);
      return { ok: false, errorCode: code.success ? code.data : 'internal', permanent: result.permanent };
    } catch (err) {
      // The thrown error is deliberately NOT logged: its message may quote the
      // provider's response (recipient, token). Only its kind is kept.
      return { ok: false, errorCode: isTimeout(err) ? 'timeout' : 'internal', permanent: false };
    }
  }

  async function accept<T extends EmailTemplate>(input: SendInput<T>): Promise<EmailSendStatus> {
    const parsed = parseInput(input);
    if (parsed === null) {
      logger.error(
        { template: safeTemplate(input.template), idempotencyKey: safeKey(input), status: 'disabled', error_code: 'internal' },
        'email.invalid_input',
      );
      alarm('E-posta isteği geçersiz girdiyle çağrıldı (ADR-056 K4.2)');
      return 'disabled';
    }
    const { template, idempotencyKey } = parsed.message;
    const base = { template, idempotencyKey };

    if (inFlight.has(idempotencyKey)) return 'queued';
    inFlight.add(idempotencyKey);
    let enqueued = false;
    try {
      // Duplicate check + both caps + claim are one serialised ledger step (HIGH-1).
      const outcome = await ledger.reserve(
        {
          idempotencyKey,
          template,
          recipientHmac: recipientHmac(deps.pepper, parsed.message.to),
          tenantId: parsed.tenantId,
        },
        {
          since: new Date(now() - DAY_MS),
          global: limits.globalPer24h,
          perRecipient: RECIPIENT_LIMIT_EXEMPT.includes(template) ? null : limits.perRecipientPer24h,
          ...(template === 'login.code' ? { ownTemplate: LOGIN_CODE_CAPS } : {}),
        },
      );
      if (outcome.kind === 'duplicate') {
        logger.info({ ...base, status: 'duplicate' }, 'email.duplicate');
        return 'duplicate';
      }
      if (outcome.kind === 'rate_limited') {
        if (outcome.scope === 'global') {
          logger.error({ ...base, status: 'rate_limited' }, 'email.rate_limited.global');
          alarm('E-posta küresel günlük tavanı doldu (ADR-056 K6.5)');
        } else {
          logger.warn({ ...base, status: 'rate_limited' }, 'email.rate_limited.recipient');
        }
        return 'rate_limited';
      }

      if (queue.length >= limits.queueCapacity) {
        await ledger.markUnsent(idempotencyKey, 'dropped', 'queue_full', false);
        logger.error({ ...base, status: 'dropped', error_code: 'queue_full' }, 'email.queue_full');
        alarm('E-posta kuyruğu dolu, ileti reddedildi (ADR-056 K3.1)');
        return 'rate_limited';
      }

      warnAtHalfCap(outcome.globalCountBefore + 1, base);
      queue.push({ message: parsed.message });
      enqueued = true;
      logger.info({ ...base, status: 'queued' }, 'email.queued');
      pump();
      return 'queued';
    } finally {
      if (!enqueued) inFlight.delete(idempotencyKey);
    }
  }

  return {
    // A getter, not a snapshot: the Amd 2-1 breaker can turn it off at runtime.
    get isEnabled(): boolean {
      return provider !== null && !authTripped;
    },

    async send(input) {
      if (provider === null || closing) {
        logger.debug(
          { template: safeTemplate(input.template), idempotencyKey: safeKey(input), status: 'disabled' },
          'email.disabled',
        );
        return 'disabled';
      }
      try {
        return await accept(input);
      } catch {
        // DB unreachable etc. The error object is not logged (see module comment).
        logger.error(
          { template: safeTemplate(input.template), idempotencyKey: safeKey(input), status: 'disabled', error_code: 'internal' },
          'email.send_failed',
        );
        alarm('E-posta kabul edilemedi: iç hata (ADR-056 K4.1)');
        return 'disabled';
      }
    },

    async drain(timeoutMs) {
      closing = true;
      stopRetries.abort();
      if (active === 0 && queue.length === 0) return;
      await Promise.race([
        new Promise<void>((resolve) => idleWaiters.push(resolve)),
        new Promise<void>((resolve) => setTimeout(resolve, timeoutMs).unref()),
      ]);
    },
  };
}

interface ParsedInput {
  readonly message: EmailMessage;
  readonly tenantId: string | null;
}

/** zod at the boundary (K4.2): closed template list, strict per-template vars. */
function parseInput<T extends EmailTemplate>(input: SendInput<T>): ParsedInput | null {
  const template = EmailTemplateSchema.safeParse(input.template);
  if (!template.success) return null;
  const vars = EmailTemplateVarsSchemas[template.data].safeParse(input.vars);
  const to = EmailAddressSchema.safeParse(input.to);
  const key = EmailIdempotencyKeySchema.safeParse(input.idempotencyKey);
  const tenantId = TenantIdSchema.safeParse(input.tenantId);
  if (!vars.success || !to.success || !key.success || !tenantId.success) return null;
  const secretValues = Object.entries(vars.data as Readonly<Record<string, string>>)
    .filter(([name, value]) => SECRET_VAR_NAME.test(name) && value.length > 0)
    .map(([, value]) => value);
  // The key is stored in the ledger and logged (K6.4): a key built from the link
  // token would put the token on disk and in out.log (security review LOW-6).
  if (secretValues.some((value) => key.data.includes(value))) return null;
  return {
    message: {
      template: template.data,
      to: to.data,
      vars: vars.data as Readonly<Record<string, string>>,
      idempotencyKey: key.data,
    },
    tenantId: tenantId.data,
  };
}

/** Log-safe template: an unknown value is not echoed (it could be anything). */
function safeTemplate(value: unknown): string {
  return EmailTemplateSchema.safeParse(value).success ? String(value) : 'invalid';
}

/**
 * Log-safe key: the schema's charset excludes `@`, so a valid key carries no
 * address; a key that embeds a token/url variable is not echoed either (LOW-6).
 */
function safeKey(input: { readonly idempotencyKey: unknown; readonly vars: unknown }): string {
  const key = EmailIdempotencyKeySchema.safeParse(input.idempotencyKey);
  if (!key.success) return 'invalid';
  const vars: unknown = input.vars;
  const leaks =
    typeof vars === 'object' &&
    vars !== null &&
    Object.entries(vars).some(
      ([name, value]) =>
        SECRET_VAR_NAME.test(name) && typeof value === 'string' && value.length > 0 && key.data.includes(value),
    );
  return leaks ? 'invalid' : key.data;
}

function sanitizeMessageId(value: string | null): string | null {
  return value !== null && value.length <= 200 ? value : null;
}

/** Resolves `true` after `ms`, or `false` as soon as `signal` aborts. */
function sleep(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function isTimeout(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'name' in err &&
    (err.name === 'TimeoutError' || err.name === 'AbortError')
  );
}
