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
import type { EmailLedger } from './email-ledger.js';
import type { EmailMessage, EmailProvider, ProviderResult } from './email-provider.js';
import { recipientHmac } from './recipient-hmac.js';

export interface SendInput<T extends EmailTemplate> {
  readonly template: T;
  readonly to: string;
  readonly vars: EmailTemplateVars<T>;
  readonly idempotencyKey: string;
  readonly tenantId: string | null;
}

export interface EmailSender {
  /** `false` in `disabled` mode (ADR-055 uses it to keep signup closed, K4.5). */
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
}

/** ADR-056 K3.1 (500, 2), K6.5 (10 / 24 h, 200 / day), K4.4 (10 s). */
export const DEFAULT_EMAIL_LIMITS: EmailSenderLimits = {
  queueCapacity: 500,
  concurrency: 2,
  perRecipientPer24h: 10,
  globalPer24h: 200,
  requestTimeoutMs: 10_000,
};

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

interface Job {
  readonly message: EmailMessage;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const EmailAddressSchema = z.string().trim().email().max(254);
const TenantIdSchema = z.string().uuid().nullable();

export function createEmailSender(deps: EmailSenderDeps): EmailSender {
  const limits: EmailSenderLimits = { ...DEFAULT_EMAIL_LIMITS, ...deps.limits };
  const now = deps.now ?? Date.now;
  const { provider, ledger, logger } = deps;
  const queue: Job[] = [];
  /** Keys queued or being delivered by THIS process (same key twice → one send). */
  const inFlight = new Set<string>();
  let active = 0;
  let closing = false;
  let idleWaiters: Array<() => void> = [];

  function alarm(message: string): void {
    // Fixed text only: Sentry never sees a recipient, key or provider body.
    deps.captureError(new Error(message));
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

  async function deliver(job: Job): Promise<void> {
    const { template, idempotencyKey } = job.message;
    const startedAt = now();
    const result = await callProvider(job.message);
    const durationMs = now() - startedAt;
    try {
      if (result.ok) {
        await ledger.markSent(idempotencyKey, sanitizeMessageId(result.providerMessageId));
      } else {
        await ledger.markUnsent(
          idempotencyKey,
          result.permanent ? 'dropped' : 'failed',
          result.errorCode,
          true,
        );
      }
    } catch {
      logger.error(
        { template, idempotencyKey, status: 'ledger_error', error_code: 'internal' },
        'email.ledger_write_failed',
      );
      alarm('E-posta teslim defteri güncellenemedi (ADR-056 K3.2)');
    }
    const fields: EmailLogFields = result.ok
      ? { template, idempotencyKey, status: 'sent', attempt: 1, durationMs }
      : {
          template,
          idempotencyKey,
          status: result.permanent ? 'dropped' : 'failed',
          error_code: result.errorCode,
          attempt: 1,
          durationMs,
        };
    if (result.ok) logger.info(fields, 'email.delivered');
    else logger.warn(fields, 'email.not_delivered');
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
        { template: safeTemplate(input.template), idempotencyKey: safeKey(input.idempotencyKey), status: 'disabled', error_code: 'internal' },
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
      if ((await ledger.findStatus(idempotencyKey)) === 'sent') {
        logger.info({ ...base, status: 'duplicate' }, 'email.duplicate');
        return 'duplicate';
      }

      const since = new Date(now() - DAY_MS);
      const globalCount = await ledger.countAllSince(since);
      if (globalCount >= limits.globalPer24h) {
        logger.error({ ...base, status: 'rate_limited' }, 'email.rate_limited.global');
        alarm('E-posta küresel günlük tavanı doldu (ADR-056 K6.5)');
        return 'rate_limited';
      }
      const hmac = recipientHmac(deps.pepper, parsed.message.to);
      if (template !== 'owner.newSignup') {
        const recipientCount = await ledger.countRecipientSince(hmac, since);
        if (recipientCount >= limits.perRecipientPer24h) {
          logger.warn({ ...base, status: 'rate_limited' }, 'email.rate_limited.recipient');
          return 'rate_limited';
        }
      }

      const claimed = await ledger.claim({
        idempotencyKey,
        template,
        recipientHmac: hmac,
        tenantId: parsed.tenantId,
      });
      if (!claimed) {
        logger.info({ ...base, status: 'duplicate' }, 'email.duplicate');
        return 'duplicate';
      }

      if (queue.length >= limits.queueCapacity) {
        await ledger.markUnsent(idempotencyKey, 'dropped', 'queue_full', false);
        logger.error({ ...base, status: 'dropped', error_code: 'queue_full' }, 'email.queue_full');
        alarm('E-posta kuyruğu dolu, ileti reddedildi (ADR-056 K3.1)');
        return 'rate_limited';
      }

      if (globalCount + 1 === Math.ceil(limits.globalPer24h / 2)) {
        logger.warn({ ...base, status: 'queued' }, 'email.global_cap_half');
        alarm('E-posta küresel günlük tavanının yarısına ulaşıldı (ADR-056 K6.5)');
      }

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
    isEnabled: provider !== null,

    async send(input) {
      if (provider === null || closing) {
        logger.debug(
          { template: safeTemplate(input.template), idempotencyKey: safeKey(input.idempotencyKey), status: 'disabled' },
          'email.disabled',
        );
        return 'disabled';
      }
      try {
        return await accept(input);
      } catch {
        // DB unreachable etc. The error object is not logged (see module comment).
        logger.error(
          { template: safeTemplate(input.template), idempotencyKey: safeKey(input.idempotencyKey), status: 'disabled', error_code: 'internal' },
          'email.send_failed',
        );
        alarm('E-posta kabul edilemedi: iç hata (ADR-056 K4.1)');
        return 'disabled';
      }
    },

    async drain(timeoutMs) {
      closing = true;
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

/** Log-safe key: the schema's charset excludes `@`, so a valid key carries no address. */
function safeKey(value: unknown): string {
  return EmailIdempotencyKeySchema.safeParse(value).success ? String(value) : 'invalid';
}

function sanitizeMessageId(value: string | null): string | null {
  return value !== null && value.length <= 200 ? value : null;
}

function isTimeout(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'name' in err &&
    (err.name === 'TimeoutError' || err.name === 'AbortError')
  );
}
