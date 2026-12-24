import { z } from 'zod';
import { LoginRequestSchema } from './auth.js';

/** ADR-061 — self-service password reset and confirmed admin email change. */

const EmailInputSchema = z.string().trim().email().max(254);
/**
 * Deliberately loose: a malformed, unknown, expired or used link all get the
 * same `ACCOUNT_LINK_INVALID` answer (K2.5); the server checks the exact shape.
 */
const LinkTokenInputSchema = z.string().min(1).max(200);

/** `POST /auth/password-reset/request` — same business-code rule as the login. */
export const PasswordResetRequestSchema = z.object({
  tenantSlug: LoginRequestSchema.shape.tenantSlug,
  email: EmailInputSchema,
});
export type PasswordResetRequest = z.infer<typeof PasswordResetRequestSchema>;

/** `POST /auth/password-reset/confirm` */
export const PasswordResetConfirmSchema = z.object({
  token: LinkTokenInputSchema,
  newPassword: z.string().min(10).max(128),
});
export type PasswordResetConfirm = z.infer<typeof PasswordResetConfirmSchema>;

/** `POST /users/me/email-change` — `currentPassword` is the caller's own password (K3.2). */
export const EmailChangeRequestSchema = z.object({
  newEmail: EmailInputSchema,
  currentPassword: z.string().min(1).max(128),
});
export type EmailChangeRequest = z.infer<typeof EmailChangeRequestSchema>;

/** `POST /auth/email-change/confirm` */
export const EmailChangeConfirmSchema = z.object({ token: LinkTokenInputSchema });
export type EmailChangeConfirm = z.infer<typeof EmailChangeConfirmSchema>;

/** Both request endpoints: identical whether or not an account matched (K2.2). */
export const AccountLinkAcceptedResponseSchema = z.object({ accepted: z.literal(true) });
export type AccountLinkAcceptedResponse = z.infer<typeof AccountLinkAcceptedResponseSchema>;

/** Both confirm endpoints: the business code pre-fills the login form. */
export const AccountLinkConfirmedResponseSchema = z.object({ tenantSlug: z.string() });
export type AccountLinkConfirmedResponse = z.infer<typeof AccountLinkConfirmedResponseSchema>;
