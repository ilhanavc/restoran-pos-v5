import { AxiosError } from 'axios';
import {
  SignupVerifyResponseSchema,
  type SignupRequest,
  type SignupVerifyResponse,
} from '@restoran-pos/shared-types';
import { api } from '../../lib/api';

/**
 * ADR-055 K1 — the two unauthenticated signup calls.
 *
 * `POST /signup` answers `202 {accepted:true}` for every non-error outcome
 * (K1.4: the screen never learns whether the email exists), so the body is not
 * read. A closed signup is the app's ordinary 404 (K9), told apart by status.
 */
export async function postSignup(body: SignupRequest): Promise<void> {
  await api.post('/signup', body);
}

/** `POST /signup/verify` — the response is parsed so a contract drift fails loudly. */
export async function postSignupVerify(token: string): Promise<SignupVerifyResponse> {
  const res = await api.post<unknown>('/signup/verify', { token });
  return SignupVerifyResponseSchema.parse(res.data);
}

/** K9: signup endpoints answer 404 while the flag (or one of its preconditions) is off. */
export function isSignupClosed(error: unknown): boolean {
  return error instanceof AxiosError && error.response?.status === 404;
}

/** Server error code from the ADR-006 envelope, if any. */
export function errorCodeOf(error: unknown): string | undefined {
  if (!(error instanceof AxiosError)) return undefined;
  const data = error.response?.data as { error?: { code?: unknown } } | undefined;
  const code = data?.error?.code;
  return typeof code === 'string' ? code : undefined;
}
