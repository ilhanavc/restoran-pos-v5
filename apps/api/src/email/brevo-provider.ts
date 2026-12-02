/**
 * ADR-056 K2 — Brevo transactional email adapter over Node's built-in `fetch`
 * (no SDK, no SMTP — K2.1).
 *
 * API facts (developers.brevo.com, read 2026-12-02):
 * - `POST https://api.brevo.com/v3/smtp/email`, auth header `api-key`, JSON body
 *   `sender {name,email}` · `to [{email}]` · `replyTo {email}` · `subject` ·
 *   `htmlContent` · `textContent`.
 * - `201` → `{ messageId }` (`202` = scheduled, not used here).
 * - Errors: `{ code, message }`; 400 bad request, 401 bad key, 402 credits /
 *   account activation, 403 permissions, 429 rate limit, 5xx.
 *
 * Privacy (K6.4): the response body is read ONLY to pick `messageId` (on success)
 * or the closed `code` enum (on 400) — it is never returned, logged or attached to
 * an error. Nothing here logs; this adapter never throws (every outcome is a
 * `ProviderResult`), so not even an exception message can carry provider text.
 *
 * Tracking (K7.3): the request sets no tracking options. Brevo's only per-message
 * switch (`removeTrackingPixel`) is Enterprise-only and click tracking has no
 * per-message switch → both are account settings (PR-0 [USER] check).
 */
import { z } from 'zod';
import type { EmailErrorCode } from '@restoran-pos/shared-types';
import type { EmailProvider, EmailRenderer, ProviderResult, RenderedEmail } from './email-provider.js';

export const BREVO_API_BASE_URL = 'https://api.brevo.com';
const SEND_PATH = '/v3/smtp/email';
/** A Brevo answer is a few hundred bytes; anything bigger is not parsed. */
const MAX_PARSED_BODY_CHARS = 16_384;

export interface BrevoProviderOptions {
  readonly apiKey: string;
  readonly fromName: string;
  readonly fromAddress: string;
  readonly replyTo: string;
  readonly render: EmailRenderer;
  /** Tests point this at a local fake server; production uses the default. */
  readonly baseUrl?: string;
}

const SuccessBodySchema = z.object({ messageId: z.string().min(1).max(200) });
const CONTROL_CHARS = /\p{Cc}/u;
const ErrorBodySchema = z.object({ code: z.string().max(100) });

/** Brevo `code` values that mean "our account", not "this message". */
const AUTH_CODES = new Set(['unauthorized', 'permission_denied', 'account_under_validation']);
const QUOTA_CODES = new Set(['not_enough_credits']);

export function createBrevoProvider(options: BrevoProviderOptions): EmailProvider {
  const url = new URL(SEND_PATH, options.baseUrl ?? BREVO_API_BASE_URL).toString();
  return {
    async deliver(message, signal) {
      let content: RenderedEmail;
      try {
        content = options.render(message);
      } catch {
        // A render bug is ours, not the recipient's: `failed` + `internal`, never
        // retried, and the thrown message (may quote vars) is not kept (K6.4).
        return failure('internal', false);
      }
      // Second line of defence against header injection: a subject with control
      // characters (CR/LF…) is never sent, whatever the renderer did (K7.2).
      if (CONTROL_CHARS.test(content.subject)) return failure('internal', true);
      const body = JSON.stringify({
        sender: { name: options.fromName, email: options.fromAddress },
        to: [{ email: message.to }],
        replyTo: { email: options.replyTo },
        subject: content.subject,
        htmlContent: content.html,
        textContent: content.text,
      });
      let response: Response;
      try {
        response = await fetch(url, {
          method: 'POST',
          headers: {
            'api-key': options.apiKey,
            'content-type': 'application/json',
            accept: 'application/json',
          },
          body,
          signal,
          // A redirect would resend the api-key header to wherever it points.
          redirect: 'error',
        });
      } catch {
        return transportFailure(signal);
      }
      const text = await readBody(response, signal);
      // A 2xx means Brevo accepted the message: an unreadable body must not turn
      // into a retry, or the recipient gets duplicates (no idempotency header).
      if (response.ok) {
        return { ok: true, providerMessageId: text === null ? null : parseMessageId(text) };
      }
      if (text === null) return transportFailure(signal);
      return mapBrevoError(response.status, parseErrorCode(text));
    },
  };
}

/**
 * HTTP status (+ the closed Brevo `code` on 400) → closed `error_code` (K6.4).
 * Retry policy lives in the sender and keys off the code (K4.4): only
 * `provider_throttled` (429) and `provider_unavailable` (5xx) are retried here.
 */
export function mapBrevoError(status: number, brevoCode: string | null): ProviderResult {
  if (status === 429) return failure('provider_throttled', false);
  if (status >= 500) return failure('provider_unavailable', false);
  if (status === 401 || status === 403) return failure('provider_auth', false);
  if (status === 402) return failure('provider_quota', false);
  if (status === 400) {
    if (brevoCode !== null && AUTH_CODES.has(brevoCode)) return failure('provider_auth', false);
    if (brevoCode !== null && QUOTA_CODES.has(brevoCode)) return failure('provider_quota', false);
    // The message itself was refused (address/content): retrying cannot help.
    return failure('provider_rejected', true);
  }
  // 404/405/406/413… — a request we built wrongly: `failed`, not the recipient's fault.
  return failure('provider_rejected', false);
}

function failure(errorCode: EmailErrorCode, permanent: boolean): ProviderResult {
  return { ok: false, errorCode, permanent };
}

function transportFailure(signal: AbortSignal): ProviderResult {
  return failure(signal.aborted ? 'timeout' : 'network', false);
}

/** `null` = the body could not be read (connection cut or the 10 s deadline hit). */
async function readBody(response: Response, signal: AbortSignal): Promise<string | null> {
  try {
    return await response.text();
  } catch {
    return signal.aborted ? null : '';
  }
}

/** Only `messageId`, ≤ 200 chars (`provider_message_id`); anything else → null. */
function parseMessageId(text: string): string | null {
  const parsed = SuccessBodySchema.safeParse(safeJson(text));
  return parsed.success ? parsed.data.messageId : null;
}

function parseErrorCode(text: string): string | null {
  const parsed = ErrorBodySchema.safeParse(safeJson(text));
  return parsed.success ? parsed.data.code : null;
}

function safeJson(text: string): unknown {
  if (text.length === 0 || text.length > MAX_PARSED_BODY_CHARS) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}
