import { z } from 'zod';

/**
 * ADR-056 K1.1 — the CLOSED list of transactional email templates. Adding one is
 * an amendment to ADR-056. The last nine belong to ADR-061 (S3, reserved slots),
 * ADR-062 K6 (S9), ADR-065 K1.3 (S6) and ADR-066 K2 (S7).
 */
export const EmailTemplateSchema = z.enum([
  'signup.verify',
  'signup.contactUs',
  'signup.welcome',
  'owner.newSignup',
  'subscription.trialEnding',
  'subscription.locked',
  'password.reset',
  'email.changeConfirm',
  'email.changedNotice',
  'login.code',
  'account.twoStepOff',
  'platform.operatorEnrolled',
  'subscription.deletionNotice',
  'subscription.dataDeletion',
  'owner.closurePending',
]);
export type EmailTemplate = z.infer<typeof EmailTemplateSchema>;

/**
 * A link token as the caller hands it over (ADR-056 K6.3: ≥ 128 bit from
 * `crypto.randomBytes`, base64url). The sender builds the URL itself from
 * `WEB_ORIGIN` (K4.2) — callers never pass a URL.
 */
const LinkTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{22,128}$/);
/**
 * User-entered business name: rendered HTML-escaped by the templates (PR-3).
 * ADR-055 K2/K3.5: 1-80 chars, no control or invisible format characters
 * (CR/LF would forge lines in the plain-text part; U+202E reverses display).
 */
const TenantNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .refine((value) => !/[\p{Cc}\p{Cf}]/u.test(value), 'control_or_format_character');
const TenantSlugSchema = z.string().regex(/^[a-z0-9-]{1,64}$/);
const IsoDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/**
 * ADR-056 K4.2 — per-template variables. `.strict()`: no free-form field can ride
 * along (an unknown key is a validation failure, not silently dropped).
 */
export const EmailTemplateVarsSchemas = {
  'signup.verify': z.object({ token: LinkTokenSchema }).strict(),
  'signup.contactUs': z.object({}).strict(),
  'signup.welcome': z.object({ tenantName: TenantNameSchema, tenantSlug: TenantSlugSchema }).strict(),
  // ADR-055 Amd 2-2: the owner's notification also carries the signer's address
  // (same-day support contact). It goes into the email body only — never into
  // the ledger, logs or Sentry (the sender logs template/key/status only).
  'owner.newSignup': z
    .object({
      tenantName: TenantNameSchema,
      tenantSlug: TenantSlugSchema,
      signupEmail: z.string().trim().email().max(254),
    })
    .strict(),
  'subscription.trialEnding': z
    .object({ tenantName: TenantNameSchema, trialEndsOn: IsoDateSchema })
    .strict(),
  'subscription.locked': z.object({ tenantName: TenantNameSchema }).strict(),
  // ADR-061 K2.3 / K3.3 / K3.4.
  'password.reset': z.object({ tenantName: TenantNameSchema, token: LinkTokenSchema }).strict(),
  'email.changeConfirm': z.object({ tenantName: TenantNameSchema, token: LinkTokenSchema }).strict(),
  'email.changedNotice': z.object({ tenantName: TenantNameSchema }).strict(),
  // ADR-062 K2.2 / K6.
  'login.code': z.object({ tenantName: TenantNameSchema, code: z.string().regex(/^\d{6}$/) }).strict(),
  'account.twoStepOff': z.object({ tenantName: TenantNameSchema }).strict(),
  // ADR-065 K1.3 — to the platform operator; no business is involved.
  'platform.operatorEnrolled': z.object({}).strict(),
  // ADR-066 K2.2 — the earliest day of the deletion, on the business's own calendar.
  'subscription.deletionNotice': z
    .object({ tenantName: TenantNameSchema, deletesOn: IsoDateSchema })
    .strict(),
  // ADR-066 K2.5 — the account was closed today; K6 "Unutulan onay" — to the owner.
  'subscription.dataDeletion': z.object({ tenantName: TenantNameSchema }).strict(),
  'owner.closurePending': z
    .object({ tenantName: TenantNameSchema, tenantSlug: TenantSlugSchema })
    .strict(),
} as const satisfies Record<EmailTemplate, z.ZodTypeAny>;

export type EmailTemplateVars<T extends EmailTemplate> = z.infer<
  (typeof EmailTemplateVarsSchemas)[T]
>;

/**
 * ADR-056 K4.3 — idempotency key: built from the template and a business id,
 * never from PII (e.g. `signup.verify:<signup_request_id>:<n>`). Charset is
 * restricted so an email address (`@`) can never be used as a key.
 */
export const EmailIdempotencyKeySchema = z.string().regex(/^[A-Za-z0-9._:-]{1,200}$/);

/** ADR-056 K4.1 — what `EmailSender.send()` returns; it never throws. */
export const EmailSendStatusSchema = z.enum(['queued', 'duplicate', 'rate_limited', 'disabled']);
export type EmailSendStatus = z.infer<typeof EmailSendStatusSchema>;

/** ADR-056 K3.2 — `email_deliveries.status` (mig 077, TEXT + CHECK). */
export const EmailDeliveryStatusSchema = z.enum(['queued', 'sent', 'failed', 'dropped']);
export type EmailDeliveryStatus = z.infer<typeof EmailDeliveryStatusSchema>;

/**
 * ADR-056 K3.2 / K6.4 — closed `error_code` set. A provider error is mapped to one
 * of these; the raw provider response never reaches the ledger, the logs or Sentry.
 * PR-2 (Brevo): `provider_auth` = 401/403 (key revoked, account under validation),
 * `provider_quota` = 402 / out of credits, `provider_throttled` = 429 — the first
 * two are our account's problem (not retried), the last is retried (K4.4).
 */
export const EmailErrorCodeSchema = z.enum([
  'queue_full',
  'invalid_recipient',
  'provider_rejected',
  'provider_unavailable',
  'provider_throttled',
  'provider_auth',
  'provider_quota',
  'timeout',
  'network',
  'internal',
]);
export type EmailErrorCode = z.infer<typeof EmailErrorCodeSchema>;

/** ADR-056 K4.5 — `EMAIL_PROVIDER` values. */
export const EmailProviderNameSchema = z.enum(['brevo', 'ses', 'fake', 'disabled']);
export type EmailProviderName = z.infer<typeof EmailProviderNameSchema>;
