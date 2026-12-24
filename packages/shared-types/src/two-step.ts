import { z } from 'zod';

/** ADR-062 — optional two-step sign-in with an emailed 6-digit code. */

/** Deliberately loose: malformed, unknown, expired and used all get one answer. */
const ChallengeInputSchema = z.string().min(1).max(200);
/** Pasted codes may carry spaces ("123 456"). */
const LoginCodeInputSchema = z
  .string()
  .max(20)
  .transform((value) => value.replace(/\s/g, ''))
  .pipe(z.string().regex(/^\d{6}$/));
/** The caller's OWN password (K5), never the target's. */
export const OwnPasswordInputSchema = z.string().min(1).max(128);

/** `details` of `403 AUTH_CODE_REQUIRED`, and the answer of the "turn on" request. */
export const LoginChallengeSchema = z.object({ challenge: z.string() });
export type LoginChallenge = z.infer<typeof LoginChallengeSchema>;

/** `POST /auth/login/code` → the ordinary `LoginResponse`. */
export const LoginCodeRequestSchema = z.object({
  challenge: ChallengeInputSchema,
  code: LoginCodeInputSchema,
  /** K2.5 "do not ask on this device for 30 days" (browser cookie; the mobile app ignores it). */
  trustDevice: z.boolean().default(false),
});
export type LoginCodeRequest = z.infer<typeof LoginCodeRequestSchema>;

/** `POST /auth/login/code/resend` */
export const LoginCodeResendRequestSchema = z.object({ challenge: ChallengeInputSchema });
export type LoginCodeResendRequest = z.infer<typeof LoginCodeResendRequestSchema>;

/** `POST /users/me/two-step/enable` */
export const TwoStepEnableRequestSchema = LoginCodeRequestSchema.pick({ challenge: true, code: true });
export type TwoStepEnableRequest = z.infer<typeof TwoStepEnableRequestSchema>;

/** `POST /users/:id/two-step/disable` */
export const TwoStepDisableRequestSchema = z.object({ currentPassword: OwnPasswordInputSchema });
export type TwoStepDisableRequest = z.infer<typeof TwoStepDisableRequestSchema>;
