/**
 * @vitest-environment jsdom
 *
 * Audit N-97 — logging out without a connection leaves the session cookie; on a
 * shared till the person has to know.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { AxiosError, type AxiosResponse } from 'axios';

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}

const h = vi.hoisted(() => ({ post: vi.fn(), warning: vi.fn() }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('sonner', () => ({ toast: { warning: h.warning } }));
vi.mock('../../lib/api', () => ({ api: { post: h.post } }));
vi.mock('../../lib/socket', () => ({ disconnectSocket: vi.fn() }));
vi.mock('./Sidebar', () => ({
  Sidebar: ({ onLogout }: { onLogout: () => void }) => <button onClick={onLogout}>out</button>,
}));
vi.mock('../../features/subscription/SubscriptionBanner', () => ({ SubscriptionBanner: () => null }));
vi.mock('../../features/print-alerts/PrintAlertBanner', () => ({ PrintAlertBanner: () => null }));
vi.mock('../../features/platform-orders/PlatformOrderAlerts', () => ({ PlatformOrderAlerts: () => null }));

const { AppShell } = await import('./AppShell');
const { useAuthStore } = await import('../../store/auth');

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  h.post.mockReset();
  h.warning.mockReset();
  useAuthStore.getState().setAuth('t', { id: 'u1', role: 'cashier' } as never);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() =>
    root.render(
      <MemoryRouter>
        <AppShell>x</AppShell>
      </MemoryRouter>,
    ),
  );
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});
const logout = () =>
  act(async () => {
    Array.from(container.querySelectorAll('button'))
      .find((b) => b.textContent === 'out')!
      .click();
  });

it('ends the local session and says so when the server was not reached', async () => {
  h.post.mockRejectedValue(new AxiosError('Network Error', 'ERR_NETWORK'));
  await logout();
  expect(useAuthStore.getState().user).toBeNull();
  expect(h.warning).toHaveBeenCalledWith('auth.logoutNotConfirmed', expect.anything());
});

it('stays quiet for a normal logout and an already expired session', async () => {
  h.post.mockResolvedValue({});
  await logout();
  h.post.mockRejectedValue(
    new AxiosError('401', 'ERR_BAD_REQUEST', undefined, undefined, { status: 401 } as AxiosResponse),
  );
  await logout();
  expect(h.warning).not.toHaveBeenCalled();
});
