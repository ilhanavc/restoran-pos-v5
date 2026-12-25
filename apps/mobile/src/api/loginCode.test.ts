import { beforeEach, describe, expect, it, vi } from 'vitest';

/** ADR-062 PR-3 — the emailed code step, through the real HTTP layer. */
vi.mock('expo-secure-store', () => ({
  setItemAsync: async () => undefined,
  getItemAsync: async () => null,
  deleteItemAsync: async () => undefined,
}));
vi.mock('../config', () => ({ API_BASE_URL: 'http://test', SOCKET_BASE_URL: 'http://test', USE_MOCK: false }));

const { login, loginWithCode, resendLoginCode } = await import('./client');
const { digitsOf, isChallengeExpired, loginChallengeOf, resendErrorKey, signInErrorKey } = await import('./loginCode');

const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
const refuse = (status: number, code: string, details?: unknown): void => {
  fetchMock.mockResolvedValue(new Response(JSON.stringify({ error: { code, details } }), { status }));
};
const failureOf = (call: Promise<unknown>): Promise<unknown> =>
  call.then(
    () => {
      throw new Error('expected a refusal');
    },
    (error: unknown) => error,
  );
const credentials = { email: 'a@example.com', password: 'x' };

describe('password step', () => {
  it('hands over the challenge when a code is needed', async () => {
    refuse(403, 'AUTH_CODE_REQUIRED', { challenge: 'lc1_a_b' });
    expect(loginChallengeOf(await failureOf(login(credentials)))).toBe('lc1_a_b');
  });

  it('gives no challenge for a wrong password or a broken answer', async () => {
    refuse(401, 'AUTH_INVALID_CREDENTIALS', { challenge: 'lc1_a_b' });
    expect(loginChallengeOf(await failureOf(login(credentials)))).toBeNull();
    refuse(403, 'AUTH_CODE_REQUIRED');
    expect(loginChallengeOf(await failureOf(login(credentials)))).toBeNull();
  });

  it('carries the details of no other refusal', async () => {
    refuse(409, 'SOMETHING_ELSE', { field: 'x' });
    expect(await failureOf(login(credentials))).toMatchObject({ code: 'SOMETHING_ELSE', details: undefined });
  });

  it('does not blame the connection when the code could not be mailed', async () => {
    refuse(503, 'EMAIL_UNAVAILABLE');
    expect(signInErrorKey(await failureOf(login(credentials)))).toBe('auth.loginCode.codeUnavailable');
    refuse(429, 'LOGIN_CODE_RATE_LIMITED');
    expect(signInErrorKey(await failureOf(login(credentials)))).toBe('auth.loginCode.codeLimited');
  });
});

describe('code step', () => {
  it('asks for the refresh token in the body, like the password step', async () => {
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          accessToken: 'access',
          expiresIn: 1800,
          refreshToken: 'refresh',
          user: {
            id: '00000000-0000-4000-8000-000000000001',
            tenantId: '00000000-0000-4000-8000-0000000000ff',
            email: 'a@example.com',
            role: 'admin',
            name: 'A',
            createdAt: '2026-06-28T00:00:00.000Z',
            twoStepEnabled: true,
          },
        }),
        { status: 200 },
      ),
    );
    const response = await loginWithCode('lc1_a_b', '123456');
    expect(response.refreshToken).toBe('refresh');
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe('http://test/auth/login/code');
    expect(init?.headers).toMatchObject({ 'X-Client': 'mobile' });
    expect(JSON.parse(String(init?.body))).toEqual({ challenge: 'lc1_a_b', code: '123456' });
  });

  it('tells a wrong code from a dead one', async () => {
    refuse(400, 'LOGIN_CODE_INVALID');
    const wrong = await failureOf(loginWithCode('lc1_a_b', '000000'));
    expect(signInErrorKey(wrong)).toBe('auth.loginCode.invalid');
    expect(isChallengeExpired(wrong)).toBe(false);
    refuse(400, 'LOGIN_CHALLENGE_EXPIRED');
    expect(isChallengeExpired(await failureOf(loginWithCode('lc1_a_b', '000000')))).toBe(true);
  });

  it('says that the previous code is dead when the new one could not be mailed', async () => {
    refuse(503, 'EMAIL_UNAVAILABLE');
    expect(resendErrorKey(await failureOf(resendLoginCode('lc1_a_b')))).toBe('auth.loginCode.resendFailed');
    fetchMock.mockRejectedValue(new TypeError('offline'));
    expect(resendErrorKey(await failureOf(resendLoginCode('lc1_a_b')))).toBe('auth.error.networkError');
  });

  it('accepts a pasted code with a space', () => {
    expect(digitsOf(' 123 456 ')).toBe('123456');
    expect(digitsOf('12a3')).toBe('123');
  });
});
