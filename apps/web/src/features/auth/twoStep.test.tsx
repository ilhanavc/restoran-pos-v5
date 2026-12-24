/**
 * @vitest-environment jsdom
 *
 * ADR-062 PR-2 — the code step of the login page, switching two-step sign-in on and
 * off, and the caller's own password in the admin dialogs (K5).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { AxiosError, AxiosHeaders, type AxiosResponse } from 'axios';

const post = vi.fn();
vi.mock('../../lib/api', () => ({
  api: { post: (...args: unknown[]) => post(...args) as unknown },
  wasSessionRecentlyEnded: () => false,
  clearSessionEndedFlag: () => undefined,
  isSessionEnded: () => false,
}));
vi.mock('../../lib/socket', () => ({ connectSocket: vi.fn(), disconnectSocket: vi.fn() }));

const i18n = (await import('../../i18n/init')).default;
const { useAuthStore } = await import('../../store/auth');
const { default: LoginPage } = await import('./LoginPage');
const { TwoStepDialog } = await import('../admin/users/components/TwoStepDialog');
const { UserDrawer } = await import('../admin/users/components/UserDrawer');
const { DeleteUserDialog } = await import('../admin/users/components/DeleteUserDialog');
const { ResetPasswordDialog } = await import('../admin/users/components/ResetPasswordDialog');

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const t = (key: string, vars: Record<string, string> = {}): string => i18n.t(key, vars);
const SECRET = 'a'.repeat(12);
const SESSION = { accessToken: 'jwt', user: { id: 'u', email: 'ali@example.com', tenantId: 't', role: 'admin' } };

let container: HTMLDivElement;
let root: Root;

function httpError(status: number, code: string, details?: unknown): AxiosError {
  const response = {
    status,
    statusText: '',
    headers: {},
    config: { headers: new AxiosHeaders() },
    data: { error: { code, details } },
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
async function render(node: ReactNode): Promise<void> {
  await act(async () => {
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={['/login']}>
          <Routes>
            <Route path="/login" element={node} />
            <Route path="*" element={<p data-testid="home" />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });
  await flush();
}
const byTestId = (id: string): Element | null => document.querySelector(`[data-testid="${id}"]`);
const input = (id: string): HTMLInputElement | null => document.querySelector<HTMLInputElement>(`#${id}`);
const button = (text: string): HTMLButtonElement | undefined =>
  [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === text);
async function type(id: string, value: string): Promise<void> {
  await act(async () => {
    const element = input(id);
    if (element === null) throw new Error(`no #${id}`);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function click(text: string): Promise<void> {
  const target = button(text);
  if (target === undefined) throw new Error(`no button "${text}"`);
  await act(async () => target.click());
  await flush();
}

beforeEach(() => {
  post.mockReset();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useAuthStore.getState().clearAuth();
});

describe('login page, code step', () => {
  const codeRequired = httpError(403, 'AUTH_CODE_REQUIRED', { challenge: 'lc1_x' });
  const signIn = async (): Promise<void> => {
    await render(<LoginPage />);
    await type('email', 'ali@example.com');
    await type('password', SECRET);
    await click(t('auth.login.submit'));
  };

  it('right password → code → home; a pasted "123 456" is accepted', async () => {
    post.mockRejectedValueOnce(codeRequired).mockResolvedValueOnce({ data: SESSION });
    await signIn();
    expect(useAuthStore.getState().user).toBeNull();
    expect(document.activeElement).toBe(input('login-code'));
    expect(button(t('auth.login.submit'))?.disabled).toBe(true);
    await type('login-code', '123 456');
    await act(async () => document.querySelector<HTMLInputElement>('input[type="checkbox"]')?.click());
    await click(t('auth.login.submit'));
    expect(post).toHaveBeenLastCalledWith('/auth/login/code', { challenge: 'lc1_x', code: '123456', trustDevice: true });
    expect(useAuthStore.getState().accessToken).toBe('jwt');
    expect(byTestId('home')).not.toBeNull();
  });

  it('a wrong code stays on the step with an empty field', async () => {
    post.mockRejectedValueOnce(codeRequired).mockRejectedValueOnce(httpError(400, 'LOGIN_CODE_INVALID'));
    await signIn();
    await type('login-code', '000000');
    await click(t('auth.login.submit'));
    expect(byTestId('login-code-step')?.textContent).toContain(t('error.LOGIN_CODE_INVALID'));
    expect(input('login-code')?.value).toBe('');
  });

  it('a dead code goes back to the password form, filled in, and says why', async () => {
    post.mockRejectedValueOnce(codeRequired).mockRejectedValueOnce(httpError(400, 'LOGIN_CHALLENGE_EXPIRED'));
    await signIn();
    await type('login-code', '000000');
    await click(t('auth.login.submit'));
    expect(byTestId('login-notice')?.textContent).toContain(t('auth.loginCode.codeExpired'));
    expect(input('email')?.value).toBe('ali@example.com');
    // The password was right: no "check your business code" hint.
    expect(container.textContent).not.toContain(t('auth.login.tenantSlug.checkAfterFailure'));
  });

  it('offers a new code twice, then no more', async () => {
    post.mockRejectedValueOnce(codeRequired).mockResolvedValue({ data: {} });
    await signIn();
    await click(t('auth.loginCode.resend'));
    expect(post).toHaveBeenLastCalledWith('/auth/login/code/resend', { challenge: 'lc1_x' });
    expect(container.textContent).toContain(t('auth.loginCode.resent'));
    await click(t('auth.loginCode.resend'));
    expect(button(t('auth.loginCode.resend'))).toBeUndefined();
    expect(container.textContent).toContain(t('auth.loginCode.noMoreResends'));
  });

  it('a failed resend says that the previous code is dead too', async () => {
    post.mockRejectedValueOnce(codeRequired).mockRejectedValueOnce(httpError(503, 'EMAIL_UNAVAILABLE'));
    await signIn();
    await click(t('auth.loginCode.resend'));
    expect(byTestId('login-code-step')?.textContent).toContain(t('auth.loginCode.resendFailed'));
  });

  it.each([
    [503, 'EMAIL_UNAVAILABLE', 'auth.loginCode.codeUnavailable'],
    [429, 'LOGIN_CODE_RATE_LIMITED', 'auth.loginCode.codeLimited'],
  ])('no code can be mailed (%i %s): says so, without blaming the business code', async (status, code, key) => {
    post.mockRejectedValueOnce(httpError(status, code));
    await signIn();
    expect(byTestId('login-code-step')).toBeNull();
    expect(byTestId('login-notice')?.textContent).toContain(t(key));
    expect(container.textContent).not.toContain(t('auth.login.tenantSlug.checkAfterFailure'));
  });
});

const admin = (over: object = {}) => ({
  id: 'u', tenantId: 't', email: 'ali@example.com', role: 'admin' as const, name: 'Ali', createdAt: '', twoStepEnabled: false, ...over,
});

describe('TwoStepDialog', () => {
  const dialog = (over: object, props: { isSelf?: boolean; isOnlyAdmin?: boolean } = {}, onDone = vi.fn()) => (
    <TwoStepDialog
      user={admin(over)}
      isSelf={props.isSelf ?? true}
      isOnlyAdmin={props.isOnlyAdmin ?? false}
      describeError={(_error, fallback) => fallback}
      onClose={() => undefined}
      onDone={onDone}
    />
  );

  it('on: mails a code first, then needs it; warns the only admin', async () => {
    const onDone = vi.fn();
    post.mockResolvedValueOnce({ data: { challenge: 'lc1_y' } }).mockResolvedValueOnce({ data: {} });
    await render(dialog({}, { isOnlyAdmin: true }, onDone));
    expect(document.body.textContent).toContain(t('admin.users.twoStep.onlyAdminWarning'));
    await click(t('admin.users.twoStep.sendCode'));
    expect(post).toHaveBeenLastCalledWith('/users/me/two-step/request');
    await type('two-step-code', '042917');
    await click(t('admin.users.twoStep.enable'));
    expect(post).toHaveBeenLastCalledWith('/users/me/two-step/enable', { challenge: 'lc1_y', code: '042917' });
    expect(onDone).toHaveBeenCalledWith(true);
  });

  it('off: nothing is sent without the own password', async () => {
    const onDone = vi.fn();
    post.mockResolvedValueOnce({ data: {} });
    await render(dialog({ id: 'other', twoStepEnabled: true }, { isSelf: false }, onDone));
    await click(t('admin.users.twoStep.disable'));
    expect(post).not.toHaveBeenCalled();
    await type('two-step-password', SECRET);
    await click(t('admin.users.twoStep.disable'));
    expect(post).toHaveBeenLastCalledWith('/users/other/two-step/disable', { currentPassword: SECRET });
    expect(onDone).toHaveBeenCalledWith(false);
  });
});

describe('own password (K5)', () => {
  const drawer = (role: 'admin' | 'waiter', onSubmit = vi.fn()) => (
    <UserDrawer
      open
      onOpenChange={() => undefined}
      mode="edit"
      initialUser={admin({ role })}
      isSubmitting={false}
      onSubmit={onSubmit}
      onChangeEmail={() => undefined}
    />
  );
  const chooseRole = async (role: string): Promise<void> => {
    await act(async () => {
      const select = document.querySelector<HTMLSelectElement>('#user-role');
      if (select === null) throw new Error('no role select');
      select.value = role;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
  };

  it('appears for a promotion or a demotion only, and is required then', async () => {
    const onSubmit = vi.fn();
    await render(drawer('waiter', onSubmit));
    expect(input('user-own-password')).toBeNull();
    await chooseRole('cashier');
    expect(input('user-own-password')).toBeNull();
    await chooseRole('admin');
    await click(t('admin.users.drawer.editSubmit'));
    expect(onSubmit).not.toHaveBeenCalled();
    await type('user-own-password', SECRET);
    await click(t('admin.users.drawer.editSubmit'));
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ role: 'admin', currentPassword: SECRET }));
    act(() => root.unmount());
    root = createRoot(container);
    await render(drawer('admin'));
    expect(input('user-own-password')).toBeNull();
    await chooseRole('waiter');
    expect(input('user-own-password')).not.toBeNull();
  });

  it('delete and password reset ask for it when the target is an admin, never for staff', async () => {
    const onDelete = vi.fn().mockResolvedValue(undefined);
    const remove = (needsOwnPassword: boolean) => (
      <DeleteUserDialog open onOpenChange={() => undefined} userLabel="x" needsOwnPassword={needsOwnPassword} onConfirm={onDelete} isDeleting={false} />
    );
    await render(remove(true));
    await click(t('admin.users.deleteDialog.confirm'));
    expect(onDelete).not.toHaveBeenCalled();
    // The browser must not answer the question by itself.
    expect(input('delete-own-password')?.autocomplete).toBe('new-password');
    await type('delete-own-password', SECRET);
    await click(t('admin.users.deleteDialog.confirm'));
    expect(onDelete).toHaveBeenLastCalledWith(SECRET);
    await render(remove(false));
    await click(t('admin.users.deleteDialog.confirm'));
    expect(onDelete).toHaveBeenLastCalledWith(undefined);

    const onReset = vi.fn().mockResolvedValue(undefined);
    await render(
      <ResetPasswordDialog open onOpenChange={() => undefined} userLabel="x" isSubmitting={false} needsOwnPassword onConfirm={onReset} />,
    );
    await type('reset-password', 'b'.repeat(12));
    await click(t('admin.users.resetPasswordDialog.confirm'));
    expect(onReset).not.toHaveBeenCalled();
    await type('reset-own-password', SECRET);
    await click(t('admin.users.resetPasswordDialog.confirm'));
    expect(onReset).toHaveBeenLastCalledWith('b'.repeat(12), SECRET);
  });
});
