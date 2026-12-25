import { LoginChallengeSchema } from '@restoran-pos/shared-types';

import {
  AUTH_BASELINE_RATE_LIMITED,
  AUTH_CODE_REQUIRED,
  AUTH_INVALID_CREDENTIALS,
  AUTH_RATE_LIMITED,
  EMAIL_UNAVAILABLE,
  isApiError,
  LOGIN_CHALLENGE_EXPIRED,
  LOGIN_CODE_INVALID,
  LOGIN_CODE_RATE_LIMITED,
} from './errors';

/** ADR-062 — pure decisions of the two-step sign-in, kept apart so they can be tested. */

/** K2.3 — the server refuses a third resend. */
export const MAX_CODE_RESENDS = 2;

/** Pasted codes may carry spaces ("123 456"); anything but digits is dropped. */
export function digitsOf(value: string): string {
  return value.replace(/\D/g, '').slice(0, 6);
}

/** The challenge when the password was right but the emailed code is still needed. */
export function loginChallengeOf(error: unknown): string | null {
  if (!isApiError(error) || error.code !== AUTH_CODE_REQUIRED) return null;
  const parsed = LoginChallengeSchema.safeParse(error.details);
  return parsed.success ? parsed.data.challenge : null;
}

const SIGN_IN_ERRORS: Record<string, string> = {
  [AUTH_INVALID_CREDENTIALS]: 'auth.error.invalidCredentials',
  [AUTH_RATE_LIMITED]: 'auth.error.rateLimited',
  [AUTH_BASELINE_RATE_LIMITED]: 'auth.error.rateLimitedBaseline',
  [EMAIL_UNAVAILABLE]: 'auth.loginCode.codeUnavailable',
  [LOGIN_CODE_RATE_LIMITED]: 'auth.loginCode.codeLimited',
  [LOGIN_CODE_INVALID]: 'auth.loginCode.invalid',
};

/** i18n key for a failed password or code step; unknown = network problem. */
export function signInErrorKey(error: unknown): string {
  return (isApiError(error) ? SIGN_IN_ERRORS[error.code] : undefined) ?? 'auth.error.networkError';
}

/**
 * i18n key for a failed "send a new code". When the mail could not go out the
 * server has already replaced the code, so the previous one is dead as well.
 */
export function resendErrorKey(error: unknown): string {
  return isApiError(error) && error.code === EMAIL_UNAVAILABLE
    ? 'auth.loginCode.resendFailed'
    : signInErrorKey(error);
}

/** The code can no longer be used: only the password form can start a new one. */
export function isChallengeExpired(error: unknown): boolean {
  return isApiError(error) && error.code === LOGIN_CHALLENGE_EXPIRED;
}
