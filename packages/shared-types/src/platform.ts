import { z } from 'zod';
import { SignupPasswordSchema } from './signup.js';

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
