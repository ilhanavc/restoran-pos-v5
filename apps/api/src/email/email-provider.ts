import type { EmailErrorCode, EmailTemplate } from '@restoran-pos/shared-types';

/**
 * ADR-056 K2.1 — the provider adapter seam. Changing provider = one adapter file
 * (PR-2: Brevo over built-in `fetch`); the `EmailSender` contract (K4) does not
 * change. Templates are rendered by the adapter side in PR-3; until then the
 * message carries the template id and the validated variables.
 */
export interface EmailMessage {
  readonly template: EmailTemplate;
  readonly to: string;
  readonly vars: Readonly<Record<string, string>>;
  readonly idempotencyKey: string;
}

/** What an HTTPS adapter sends: Turkish subject + plain text + simple HTML (K7.2). */
export interface RenderedEmail {
  readonly subject: string;
  readonly html: string;
  readonly text: string;
}

/**
 * Template rendering seam — `createEmailRenderer` (PR-3, `email-renderer.ts`) is
 * the catalogue-backed implementation; `buildEmailSender` wires it from
 * `WEB_ORIGIN` and keeps the sender `disabled` when that is missing or invalid.
 */
export type EmailRenderer = (message: EmailMessage) => RenderedEmail;

/**
 * `permanent: true` (e.g. invalid address, provider block list) → ledger `dropped`;
 * otherwise `failed`. The adapter maps the raw provider response to the closed
 * `errorCode` set — the raw body never leaves the adapter (K6.4).
 */
export type ProviderResult =
  | { readonly ok: true; readonly providerMessageId: string | null }
  | { readonly ok: false; readonly errorCode: EmailErrorCode; readonly permanent: boolean };

export interface EmailProvider {
  /** Must honour `signal` (10 s per request, K4.4). May throw; the sender contains it. */
  deliver(message: EmailMessage, signal: AbortSignal): Promise<ProviderResult>;
}
