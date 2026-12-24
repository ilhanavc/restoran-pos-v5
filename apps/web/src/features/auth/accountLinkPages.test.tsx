/**
 * @vitest-environment jsdom
 *
 * ADR-061 K6 — forgotten password, new password and confirmed email change pages,
 * plus the locked email field of an admin in the user drawer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, StrictMode, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { AxiosError, AxiosHeaders, type AxiosResponse } from 'axios';

const apiPost = vi.fn();
vi.mock('../../lib/api', () => ({
  api: { post: (...args: unknown[]) => apiPost(...args) as unknown },
}));

const i18n = (await import('../../i18n/init')).default;
const { useAuthStore } = await import('../../store/auth');
const { persistTenantSlug } = await import('./tenantSlugStorage');
const { default: ForgotPasswordPage } = await import('./ForgotPasswordPage');
const { default: ResetPasswordPage } = await import('./ResetPasswordPage');
const { default: ConfirmEmailPage } = await import('./ConfirmEmailPage');
const { UserDrawer } = await import('../admin/users/components/UserDrawer');

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const t = (key: string): string => i18n.t(key);
const TOKEN = `pr1_${'a'.repeat(32)}_${'B'.repeat(43)}`;
const GOOD = 'a'.repeat(12);

let container: HTMLDivElement;
let root: Root;

function httpError(status: number, code: string): AxiosError {
  const response = {
    status,
    statusText: '',
    headers: {},
    config: { headers: new AxiosHeaders() },
    data: { error: { code } },
  } as AxiosResponse;
  return new AxiosError('request failed', 'ERR_BAD_REQUEST', undefined, undefined, response);
}

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

function LoginProbe(): JSX.Element {
  return <p data-testid="login-probe">{JSON.stringify(useLocation().state)}</p>;
}

type Entry = string | { pathname: string; state: unknown };

async function render(node: ReactNode, entry: Entry = '/'): Promise<void> {
  await act(async () => {
    root.render(
      <StrictMode>
        <QueryClientProvider client={new QueryClient()}>
          <MemoryRouter initialEntries={[entry]}>
            <Routes>
              <Route path="/login" element={<LoginProbe />} />
              <Route path="*" element={node} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>
      </StrictMode>,
    );
  });
  await flush();
}

const byTestId = (id: string): Element | null => document.querySelector(`[data-testid="${id}"]`);
const input = (id: string): HTMLInputElement => document.getElementById(id) as HTMLInputElement;
const button = (key: string): HTMLButtonElement | undefined =>
  [...document.querySelectorAll('button')].find((b) => b.textContent === t(key));

async function type(id: string, value: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input(id), value);
    input(id).dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function click(key: string): Promise<void> {
  await act(async () => {
    button(key)?.click();
  });
  await flush();
}

beforeEach(() => {
  apiPost.mockReset();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useAuthStore.getState().clearAuth();
  persistTenantSlug(undefined);
  window.history.replaceState(null, '', '/');
});

describe('/sifremi-unuttum', () => {
  it('starts with what the login form held and sends it', async () => {
    apiPost.mockResolvedValue({ status: 202, data: { accepted: true } });
    await render(<ForgotPasswordPage />, {
      pathname: '/sifremi-unuttum',
      state: { email: 'ali@example.com', tenantSlug: 'lezzet-pide' },
    });
    await click('auth.forgotPassword.submit');
    expect(apiPost).toHaveBeenCalledWith('/auth/password-reset/request', {
      email: 'ali@example.com',
      tenantSlug: 'lezzet-pide',
    });
    expect(byTestId('forgot-password-sent')?.textContent).toContain(t('auth.forgotPassword.sent.body'));
  });

  it('a code cleared on the login form is not brought back from this device', async () => {
    persistTenantSlug('hatirlanan-pide');
    await render(<ForgotPasswordPage />, {
      pathname: '/sifremi-unuttum',
      state: { email: 'ali@example.com', tenantSlug: undefined },
    });
    expect(input('forgot-slug').value).toBe('');
  });

  it('opened directly it takes the code from the address or from this device', async () => {
    persistTenantSlug('hatirlanan-pide');
    await render(<ForgotPasswordPage />, '/sifremi-unuttum');
    expect(input('forgot-slug').value).toBe('hatirlanan-pide');
  });

  it('a code in the address wins; an emptied code is left out of the request', async () => {
    apiPost.mockResolvedValue({ status: 202, data: { accepted: true } });
    persistTenantSlug('hatirlanan-pide');
    await render(<ForgotPasswordPage />, '/sifremi-unuttum?isletme=lezzet-pide');
    expect(input('forgot-slug').value).toBe('lezzet-pide');
    await type('forgot-slug', '');
    await type('forgot-email', 'ali@example.com');
    await click('auth.forgotPassword.submit');
    expect(apiPost).toHaveBeenCalledWith('/auth/password-reset/request', { email: 'ali@example.com' });
  });

  it('says so when no email can be sent, instead of "we sent it"', async () => {
    apiPost.mockRejectedValue(httpError(503, 'EMAIL_UNAVAILABLE'));
    await render(<ForgotPasswordPage />, { pathname: '/x', state: { email: 'ali@example.com' } });
    await click('auth.forgotPassword.submit');
    expect(byTestId('forgot-password-sent')).toBeNull();
    expect(container.textContent).toContain(t('error.EMAIL_UNAVAILABLE'));
  });
});

describe('/sifre-yenile', () => {
  const open = async (hash: string): Promise<void> => {
    window.history.replaceState(null, '', `/sifre-yenile${hash}`);
    await render(<ResetPasswordPage />);
  };

  it('opening the page uses nothing up and clears the token from the address bar', async () => {
    await open(`#${TOKEN}`);
    expect(apiPost).not.toHaveBeenCalled();
    expect(window.location.hash).toBe('');
  });

  it('checks the repetition before sending, then leads to login and drops the open session', async () => {
    apiPost.mockResolvedValue({ status: 200, data: { tenantSlug: 'lezzet-pide' } });
    useAuthStore.getState().setAuth('jwt', { id: 'u', email: 'a@b.co', tenantId: 't', role: 'waiter' });
    await open(`#${TOKEN}`);
    await type('new-password', GOOD);
    await type('new-password-repeat', `${GOOD}b`);
    await click('auth.resetPassword.submit');
    expect(container.textContent).toContain(t('auth.resetPassword.mismatch'));
    expect(apiPost).not.toHaveBeenCalled();

    await type('new-password-repeat', GOOD);
    await click('auth.resetPassword.submit');
    expect(apiPost).toHaveBeenCalledWith('/auth/password-reset/confirm', { token: TOKEN, newPassword: GOOD });
    await click('auth.login.submit');
    expect(byTestId('login-probe')?.textContent).toBe(JSON.stringify({ tenantSlug: 'lezzet-pide' }));
    expect(useAuthStore.getState().user).toBeNull();
  });

  it('a refused link offers a new one', async () => {
    apiPost.mockRejectedValue(httpError(400, 'ACCOUNT_LINK_INVALID'));
    await open(`#${TOKEN}`);
    await type('new-password', GOOD);
    await type('new-password-repeat', GOOD);
    await click('auth.resetPassword.submit');
    expect(byTestId('reset-password-invalid')?.querySelector('a[href="/sifremi-unuttum"]')).not.toBeNull();
  });
});

describe('/e-posta-onayla', () => {
  it('changes the address only when the button is pressed', async () => {
    apiPost.mockResolvedValue({ status: 200, data: { tenantSlug: 'lezzet-pide' } });
    window.history.replaceState(null, '', `/e-posta-onayla#${TOKEN}`);
    await render(<ConfirmEmailPage />);
    expect(apiPost).not.toHaveBeenCalled();
    await click('auth.confirmEmail.submit');
    expect(apiPost).toHaveBeenCalledWith('/auth/email-change/confirm', { token: TOKEN });
    expect(byTestId('confirm-email-done')).not.toBeNull();
  });
});

describe('UserDrawer email field (K3.1)', () => {
  const drawer = (role: 'admin' | 'waiter', isSelf: boolean, onChangeEmail = vi.fn()): JSX.Element => (
    <UserDrawer
      open
      onOpenChange={() => undefined}
      mode="edit"
      initialUser={{ id: 'u', tenantId: 't', email: 'a@b.co', role, name: 'Ali', createdAt: '', twoStepEnabled: false }}
      isSelf={isSelf}
      isSubmitting={false}
      onSubmit={() => undefined}
      onChangeEmail={onChangeEmail}
    />
  );

  it('is editable for staff, locked for admins; only the own row offers the change', async () => {
    await render(drawer('waiter', false));
    expect(input('user-email').disabled).toBe(false);
    await render(drawer('admin', false));
    expect(input('user-email').disabled).toBe(true);
    expect(button('admin.users.actions.changeEmail')).toBeUndefined();
    const onChangeEmail = vi.fn();
    await render(drawer('admin', true, onChangeEmail));
    expect(input('user-email').disabled).toBe(true);
    await click('admin.users.actions.changeEmail');
    expect(onChangeEmail).toHaveBeenCalledTimes(1);
  });
});
