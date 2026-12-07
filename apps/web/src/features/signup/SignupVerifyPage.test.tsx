/**
 * @vitest-environment jsdom
 *
 * ADR-055 PR-5 — `/kayit/dogrula`: the token is read from the URL fragment
 * (K4.2) and verified exactly once; success shows the business code and opens
 * the login page with it; a bad/expired link, a malformed token and a closed
 * signup each get their own screen.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { AxiosError, AxiosHeaders, type AxiosResponse } from 'axios';

const apiPost = vi.fn();
vi.mock('../../lib/api', () => ({
  api: { post: (...args: unknown[]) => apiPost(...args) as unknown },
}));

const i18n = (await import('../../i18n/init')).default;
const { default: SignupVerifyPage } = await import('./SignupVerifyPage');

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const t = (key: string): string => i18n.t(key);

/** 32 random bytes in base64url = 43 characters (ADR-056 K6.3). */
const TOKEN = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_AbCdE';

let container: HTMLDivElement;
let root: Root;

function httpError(status: number, code?: string): AxiosError {
  const response = {
    status,
    statusText: '',
    headers: {},
    config: { headers: new AxiosHeaders() },
    data: code === undefined ? {} : { error: { code } },
  } as AxiosResponse;
  return new AxiosError('request failed', 'ERR_BAD_REQUEST', undefined, undefined, response);
}

async function flush(turns = 5): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

/** Shows the router state the login page receives. */
function LoginProbe(): JSX.Element {
  const location = useLocation();
  return <p data-testid="login-probe">{JSON.stringify(location.state)}</p>;
}

/** The page reads `window.location.hash` (the real address bar), so set it there. */
async function render(hash: string): Promise<void> {
  window.history.replaceState(null, '', `/kayit/dogrula${hash}`);
  await act(async () => {
    root.render(
      <StrictMode>
        <MemoryRouter initialEntries={['/kayit/dogrula']}>
          <Routes>
            <Route path="/kayit/dogrula" element={<SignupVerifyPage />} />
            <Route path="/login" element={<LoginProbe />} />
            <Route path="/kayit" element={<p data-testid="signup-form-probe" />} />
          </Routes>
        </MemoryRouter>
      </StrictMode>,
    );
  });
  await flush();
}

const byTestId = (id: string): Element | null => container.querySelector(`[data-testid="${id}"]`);
const text = (): string => container.textContent ?? '';

beforeEach(() => {
  apiPost.mockReset();
  container = document.createElement('div');
  document.body.appendChild(container);
  act(() => {
    root = createRoot(container);
  });
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  window.history.replaceState(null, '', '/');
});

describe('SignupVerifyPage (ADR-055 K1.2, K4.2)', () => {
  it('verifies the fragment token exactly once (even under StrictMode) and clears it from the URL', async () => {
    apiPost.mockResolvedValue({ status: 200, data: { tenantSlug: 'lezzet-pide-k7m2' } });

    await render(`#${TOKEN}`);

    expect(apiPost).toHaveBeenCalledTimes(1);
    expect(apiPost).toHaveBeenCalledWith('/signup/verify', { token: TOKEN });
    expect(window.location.hash).toBe('');
  });

  it('shows the business code large, the printer note, and opens login with the code filled in', async () => {
    apiPost.mockResolvedValue({ status: 200, data: { tenantSlug: 'lezzet-pide-k7m2' } });
    await render(`#${TOKEN}`);

    expect(byTestId('signup-tenant-slug')?.textContent).toBe('lezzet-pide-k7m2');
    expect(text()).toContain(t('signup.verify.success.printerNote'));

    const login = [...container.querySelectorAll('button')].find(
      (b) => b.textContent === t('signup.verify.success.login'),
    );
    await act(async () => {
      login?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(byTestId('login-probe')?.textContent).toBe(JSON.stringify({ tenantSlug: 'lezzet-pide-k7m2' }));
  });

  it('copies the business code to the clipboard', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    apiPost.mockResolvedValue({ status: 200, data: { tenantSlug: 'lezzet-pide-k7m2' } });
    await render(`#${TOKEN}`);

    const copy = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes(t('signup.verify.success.copy')),
    );
    await act(async () => {
      copy?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    expect(writeText).toHaveBeenCalledWith('lezzet-pide-k7m2');
    expect(text()).toContain(t('signup.verify.success.copied'));
  });

  it('shows "invalid or expired" with a way back to the form on 400 SIGNUP_LINK_INVALID', async () => {
    apiPost.mockRejectedValue(httpError(400, 'SIGNUP_LINK_INVALID'));

    await render(`#${TOKEN}`);

    expect(byTestId('signup-verify-invalid')).not.toBeNull();
    expect(text()).toContain(t('signup.verify.invalid.title'));
    expect(text()).toContain(t('signup.verify.invalid.body'));
    expect([...container.querySelectorAll('a')].map((a) => a.getAttribute('href'))).toEqual([
      '/login',
      '/kayit',
    ]);
  });

  it.each([
    ['no fragment', ''],
    ['a malformed token', '#kisa'],
  ])('shows the invalid screen without calling the API for %s', async (_label, hash) => {
    await render(hash);

    expect(apiPost).not.toHaveBeenCalled();
    expect(byTestId('signup-verify-invalid')).not.toBeNull();
  });

  it('shows the closed screen on 404 (K9)', async () => {
    apiPost.mockRejectedValue(httpError(404));

    await render(`#${TOKEN}`);

    expect(byTestId('signup-closed')).not.toBeNull();
    expect(text()).toContain(t('signup.closed.verifyBody'));
    expect(text()).not.toContain(t('signup.closed.body'));
  });

  it('moves focus to the success heading', async () => {
    apiPost.mockResolvedValue({ status: 200, data: { tenantSlug: 'lezzet-pide-k7m2' } });

    await render(`#${TOKEN}`);

    expect(document.activeElement?.textContent).toBe(t('signup.verify.success.title'));
  });

  it('falls back to "copy failed" when the clipboard API is missing (insecure context)', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    apiPost.mockResolvedValue({ status: 200, data: { tenantSlug: 'lezzet-pide-k7m2' } });
    await render(`#${TOKEN}`);

    const copy = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes(t('signup.verify.success.copy')),
    );
    await act(async () => {
      copy?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(text()).toContain(t('signup.verify.success.copyFailed'));
  });

  it('never reads the token from the query string', async () => {
    window.history.replaceState(null, '', `/kayit/dogrula?token=${TOKEN}`);
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={[`/kayit/dogrula?token=${TOKEN}`]}>
          <SignupVerifyPage />
        </MemoryRouter>,
      );
    });
    await flush();

    expect(apiPost).not.toHaveBeenCalled();
    expect(byTestId('signup-verify-invalid')).not.toBeNull();
  });
});
