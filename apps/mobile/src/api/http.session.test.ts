import { beforeEach, describe, expect, it, vi } from 'vitest';

/** Audit N-41 — a refresh answer that arrives after logout must not bring the session back. */
const store = vi.hoisted(() => new Map<string, string>());
const broken = vi.hoisted(() => ({ key: null as string | null }));
vi.mock('expo-secure-store', () => ({
  setItemAsync: async (k: string, v: string) => {
    store.set(k, v);
  },
  getItemAsync: async (k: string) => store.get(k) ?? null,
  deleteItemAsync: async (k: string) => {
    if (k === broken.key) throw new Error('keystore');
    store.delete(k);
  },
}));
vi.mock('../config', () => ({ API_BASE_URL: 'http://test', SOCKET_BASE_URL: 'http://test', USE_MOCK: false }));

const { logoutAndRevoke, refreshAccessToken } = await import('./http');
const { useAuthStore } = await import('../store/auth');

const login = (name: string): Promise<void> =>
  useAuthStore.getState().login({
    accessToken: `access-${name}`,
    refreshToken: `refresh-${name}`,
    user: { id: name, email: null, role: 'waiter' },
  } as never);

let answer: (r: Response) => void;
beforeEach(async () => {
  store.clear();
  broken.key = null;
  await login('a');
  vi.stubGlobal(
    'fetch',
    vi.fn(() => new Promise<Response>((r) => (answer = r))),
  );
});
const rotated = (): Response =>
  new Response(
    JSON.stringify({ accessToken: 'access-a2', expiresIn: 1800, refreshToken: 'refresh-a2' }),
    { status: 200 },
  );

describe('late refresh answer', () => {
  it('normal case: the new tokens are stored', async () => {
    const pending = refreshAccessToken();
    answer(rotated());
    await expect(pending).resolves.toBe('access-a2');
    expect(useAuthStore.getState().refreshToken).toBe('refresh-a2');
  });

  it('after logout nothing is written back', async () => {
    const pending = refreshAccessToken();
    await useAuthStore.getState().logout();
    answer(rotated());
    await expect(pending).rejects.toThrow();
    expect(useAuthStore.getState().accessToken).toBeNull();
    expect([...store.values()].filter((v) => v.includes('-a'))).toEqual([]);
  });

  it('after another login the new session keeps its own tokens', async () => {
    const pending = refreshAccessToken();
    await useAuthStore.getState().logout();
    await login('b');
    answer(rotated());
    await expect(pending).rejects.toThrow();
    expect(useAuthStore.getState().refreshToken).toBe('refresh-b');
    expect([...store.values()].filter((v) => v.startsWith('refresh-'))).toEqual(['refresh-b']);
  });
});

/** Audit N-139 — one failed delete used to stop the logout before the server was told. */
it('a device storage failure does not stop the logout', async () => {
  broken.key = [...store.entries()].find(([, v]) => v === 'access-a')![0];
  const pending = logoutAndRevoke();
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  answer(new Response(null, { status: 204 }));
  await pending;
  expect([...store.values()]).not.toContain('refresh-a');
  expect(useAuthStore.getState().isAuthenticated).toBe(false);
});
