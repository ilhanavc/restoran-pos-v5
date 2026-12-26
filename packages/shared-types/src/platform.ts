import { z } from 'zod';
import { SignupPasswordSchema } from './signup.js';
import { SubscriptionLockReasonSchema, SubscriptionStatusSchema } from './subscription.js';

/**
 * ADR-065 K1, K2 — identity of the platform admin screen (`/platform/*`). Not a
 * restaurant user: nothing here is related to `users` or to the restaurant's JWT.
 */

/** 256-bit set-up token, base64url; it reaches the page in the URL fragment only. */
const SetupTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const TotpCodeSchema = z.string().regex(/^\d{6}$/);

/** `POST /platform/setup/start` — is the link valid? Returns a new secret every time. */
export const PlatformSetupStartRequestSchema = z.object({ token: SetupTokenSchema }).strict();
export type PlatformSetupStartRequest = z.infer<typeof PlatformSetupStartRequestSchema>;

export const PlatformSetupStartResponseSchema = z
  .object({
    handle: z.string(),
    /** Content of the QR code. */
    otpauthUri: z.string(),
    /** The same secret for typing it by hand (base32). */
    secret: z.string(),
    /** Opaque; sent back unchanged with `setup/complete`. */
    sealedSecret: z.string(),
  })
  .strict();
export type PlatformSetupStartResponse = z.infer<typeof PlatformSetupStartResponseSchema>;

/** `POST /platform/setup/complete` → 204. */
export const PlatformSetupCompleteRequestSchema = z
  .object({
    token: SetupTokenSchema,
    password: SignupPasswordSchema,
    code: TotpCodeSchema,
    sealedSecret: z.string().min(1).max(512),
  })
  .strict();
export type PlatformSetupCompleteRequest = z.infer<typeof PlatformSetupCompleteRequestSchema>;

/** `POST /platform/sign-in` — one request with all three (K1.5). */
export const PlatformSignInRequestSchema = z
  .object({
    // Any text may stand here by mistake; only control characters (PostgreSQL refuses NUL) are out.
    email: z.string().trim().min(1).max(254).regex(/^\P{Cc}*$/u),
    password: z.string().min(1).max(128),
    code: TotpCodeSchema,
  })
  .strict();
export type PlatformSignInRequest = z.infer<typeof PlatformSignInRequestSchema>;

/** `POST /platform/sign-out` → 204; the empty object is required (JSON body, K4.2). */
export const PlatformSignOutRequestSchema = z.object({}).strict();

/** Answer of `sign-in` and `GET /platform/me`. */
export const PlatformSessionResponseSchema = z
  .object({
    handle: z.string(),
    /** Latest possible end; 30 idle minutes end it earlier (K2). */
    expiresAt: z.string().datetime(),
  })
  .strict();
export type PlatformSessionResponse = z.infer<typeof PlatformSessionResponseSchema>;

// ── subscriptions (K5, K6) ─────────────────────────────────────────────────

const LocalDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/** One line of the list: the K5 columns, the id and the version. Nothing else, ever. */
export const PlatformTenantSchema = z
  .object({
    id: z.string().uuid(),
    name: z.string(),
    slug: z.string(),
    createdAt: z.string().datetime(),
    /** null = no subscription row (should not happen; no button applies). */
    status: SubscriptionStatusSchema.nullable(),
    /** Last covered day in the business's time zone. */
    trialLastDay: LocalDateSchema.nullable(),
    paidLastDay: LocalDateSchema.nullable(),
    /** Including today; null when nothing is due (`locked`, `complimentary`). */
    daysLeft: z.number().int().nonnegative().nullable(),
    lockedAt: z.string().datetime().nullable(),
    lockReason: SubscriptionLockReasonSchema.nullable(),
    /** Sent back with a change, so a stale screen is noticed (K6.3). */
    version: z.string().nullable(),
  })
  .strict();
export type PlatformTenant = z.infer<typeof PlatformTenantSchema>;

/** `GET /platform/tenants` */
export const PlatformTenantListResponseSchema = z.object({ tenants: z.array(PlatformTenantSchema) }).strict();
export type PlatformTenantListResponse = z.infer<typeof PlatformTenantListResponseSchema>;

/** `GET /platform/tenants/:tenantId/history`, newest first. */
export const PlatformHistoryResponseSchema = z
  .object({
    events: z.array(
      z
        .object({
          createdAt: z.string().datetime(),
          /** `subscription.*` audit event. */
          eventType: z.string(),
          amountCents: z.number().int().nullable(),
          reference: z.string().nullable(),
          /** Operator handle, else the channel (`signup`, `migration`, …); null = the nightly lock. */
          performedBy: z.string().nullable(),
        })
        .strict(),
    ),
  })
  .strict();
export type PlatformHistoryResponse = z.infer<typeof PlatformHistoryResponseSchema>;

/**
 * Made when the dialog opens; the SAME `requestId` and `version` go with every
 * retry of that dialog (K6.2). Limits and formats are checked by the rules, which
 * answer with a code of their own.
 */
const changeFields = { requestId: z.string().uuid(), version: z.string().regex(/^\d{1,20}$/) };

/** `POST /platform/tenants/:tenantId/payments` */
export const PlatformPaymentRequestSchema = z
  .object({
    ...changeFields,
    /** Integer kuruş. */
    amountCents: z.number().int(),
    reference: z.string().max(200),
    /** Last paid day. */
    until: LocalDateSchema,
  })
  .strict();
export type PlatformPaymentRequest = z.infer<typeof PlatformPaymentRequestSchema>;

/** `POST /platform/tenants/:tenantId/trial-extension` */
export const PlatformTrialExtensionRequestSchema = z.object({ ...changeFields, days: z.number().int() }).strict();
export type PlatformTrialExtensionRequest = z.infer<typeof PlatformTrialExtensionRequestSchema>;

/** `POST /platform/tenants/:tenantId/unlock` */
export const PlatformUnlockRequestSchema = z.discriminatedUnion('to', [
  z.object({ ...changeFields, to: z.literal('trial'), days: z.number().int() }).strict(),
  z.object({ ...changeFields, to: z.literal('active'), until: LocalDateSchema }).strict(),
]);
export type PlatformUnlockRequest = z.infer<typeof PlatformUnlockRequestSchema>;

/** Answer of all three changes. */
export const PlatformChangeResponseSchema = z
  .object({
    /** Last day this change gave; after a retry still that of the first answer. */
    lastDay: LocalDateSchema,
    /** The line as it is now; null when the business was closed since. */
    tenant: PlatformTenantSchema.nullable(),
  })
  .strict();
export type PlatformChangeResponse = z.infer<typeof PlatformChangeResponseSchema>;

/** `error.details` of `PLATFORM_REFERENCE_USED` (K6.4). */
export const PlatformReferenceUseSchema = z
  .object({
    /** null when that business no longer exists or is closed. */
    business: z.object({ name: z.string(), slug: z.string() }).strict().nullable(),
    recordedAt: z.string().datetime(),
  })
  .strict();
export type PlatformReferenceUse = z.infer<typeof PlatformReferenceUseSchema>;
