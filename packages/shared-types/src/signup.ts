import { z } from 'zod';
import { SignupConsentsSchema } from './legal.js';

/**
 * ADR-055 K2 — self-service signup request (`POST /signup`). Three fields + the
 * two consents (ADR-057 K6.1). The honeypot (`website`) and the fill time
 * (`elapsedMs`) are bot signals (K5.2): the API reads them from the raw body
 * BEFORE this schema runs and answers a tripped one with the same silent `202`.
 */

/**
 * Business name: 1-80 characters after trimming, no control or invisible format
 * characters (same rule as the email templates' `tenantName`, and stricter than
 * the DB function's own check, so a valid request never hits its `22023`).
 */
export const SignupTenantNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .refine((value) => !/[\p{Cc}\p{Cf}]/u.test(value), 'control_or_format_character');

/**
 * Login email as typed, lower-cased (K5.4: the canonical form is only the input
 * of the duplicate-detection digest). Printable ASCII only — the DB function and
 * the `signup_requests` CHECK refuse anything else.
 */
export const SignupEmailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(254)
  .email()
  .regex(/^[!-~]+$/);

/** K2: ≥ 10 like `UserCreateSchema`; the cap keeps bcrypt input bounded (72 bytes are used). */
export const SignupPasswordSchema = z.string().min(10).max(128);

/** Invite code as handed out by the product owner (K9 invite mode); only its SHA-256 reaches the DB. */
export const SignupInviteCodeSchema = z.string().trim().min(1).max(128);

/** K5.2: the hidden form field a human never fills. */
export const SIGNUP_HONEYPOT_FIELD = 'website';
/** K5.2: a form submitted faster than this is treated as a bot (silent `202`). */
export const SIGNUP_MIN_FILL_MS = 3_000;

export const SignupRequestSchema = z.object({
  tenantName: SignupTenantNameSchema,
  email: SignupEmailSchema,
  password: SignupPasswordSchema,
  consents: SignupConsentsSchema,
  inviteCode: SignupInviteCodeSchema.optional(),
  website: z.string().max(200).optional(),
  elapsedMs: z.number().int().nonnegative().optional(),
});
export type SignupRequest = z.infer<typeof SignupRequestSchema>;

/** The one body every accepted-or-silently-refused application gets (K1.4). */
export const SignupAcceptedResponseSchema = z.object({ accepted: z.literal(true) }).strict();
export type SignupAcceptedResponse = z.infer<typeof SignupAcceptedResponseSchema>;

/** Verification link token: 32 random bytes, base64url (ADR-056 K6.3 / ADR-055 K4.2). */
export const SignupVerifyRequestSchema = z.object({
  token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});
export type SignupVerifyRequest = z.infer<typeof SignupVerifyRequestSchema>;

/** K1.2: the business code is shown large on the success screen. */
export const SignupVerifyResponseSchema = z.object({ tenantSlug: z.string() }).strict();
export type SignupVerifyResponse = z.infer<typeof SignupVerifyResponseSchema>;
