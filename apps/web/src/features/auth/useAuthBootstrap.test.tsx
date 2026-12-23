/**
 * @vitest-environment jsdom
 *
 * Audit N-159 — reloading the till during an outage dropped to the login page
 * although the session was still valid.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { AxiosError, type AxiosResponse } from 'axios';

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}

const { post, get } = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn() }));
vi.mock('../../lib/api', async (original) => ({
  ...(await original<typeof import('../../lib/api')>()),
  api: { post, get },
}));
vi.mock('../../lib/socket', () => ({ connectSocket: vi.fn(), disconnectSocket: vi.fn() }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: '3rdParty', init: () => undefined },
}));

const { AuthBootstrapGate } = await import('../../components/AuthBootstrapGate');
const { useAuthStore } = await import('../../store/auth');

let root: Root;
let container: HTMLDivElement;
const render = () =>
  act(async () => {
    root.render(
      <AuthBootstrapGate>
        <p>APP</p>
      </AuthBootstrapGate>,
    );
  });

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  post.mockReset();
  // The real shape: refresh returns only a token, the profile comes from /auth/me.
  get.mockReset().mockResolvedValue({ data: { user: { id: 'u1', role: 'cashier' } } });
  useAuthStore.getState().clearAuth();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

it('keeps waiting while the server is unreachable, then restores the session', async () => {
  post.mockRejectedValueOnce(new AxiosError('Network Error', 'ERR_NETWORK'));
  post.mockResolvedValue({ data: { accessToken: 't' } });
  await render();
  expect(container.textContent).toContain('auth.bootstrap.unreachable');
  expect(container.textContent).not.toContain('APP');

  await act(async () => {
    await vi.advanceTimersByTimeAsync(3_000);
  });
  expect(container.textContent).toContain('APP');
  expect(useAuthStore.getState().user?.id).toBe('u1');
  expect(get).toHaveBeenCalledWith(
    '/auth/me',
    expect.objectContaining({ headers: { Authorization: 'Bearer t' } }),
  );
});

it('restores the session although the token already reached the store', async () => {
  // What the 401 interceptor does when it refreshes on its own.
  post.mockImplementation(async () => {
    useAuthStore.getState().setAccessToken('t2');
    return { data: { accessToken: 't' } };
  });
  await render();
  expect(useAuthStore.getState().user?.id).toBe('u1');
});

it('goes on to the login page at once when the session is refused', async () => {
  post.mockRejectedValue(
    new AxiosError('401', 'ERR_BAD_REQUEST', undefined, undefined, { status: 401 } as AxiosResponse),
  );
  await render();
  expect(container.textContent).toContain('APP');
  expect(useAuthStore.getState().user).toBeNull();
});

it('lets the user leave the wait; a late success does not sign the previous user in', async () => {
  post.mockRejectedValueOnce(new AxiosError('Network Error', 'ERR_NETWORK'));
  post.mockResolvedValue({ data: { accessToken: 't' } });
  await render();
  await act(async () => container.querySelector('button')!.click());
  expect(container.textContent).toContain('APP');
  await act(async () => {
    await vi.advanceTimersByTimeAsync(10_000);
  });
  expect(post).toHaveBeenCalledTimes(1);
  expect(useAuthStore.getState().user).toBeNull();
});

it('does not hold back public pages', async () => {
  window.history.pushState({}, '', '/kayit/metin/aydinlatma-metni');
  post.mockRejectedValue(new AxiosError('Network Error', 'ERR_NETWORK'));
  await render();
  expect(container.textContent).toContain('APP');
  window.history.pushState({}, '', '/');
});
