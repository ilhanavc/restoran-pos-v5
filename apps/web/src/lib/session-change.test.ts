/**
 * @vitest-environment jsdom
 *
 * Audit N-34 (cache of the previous user) and N-20 (a cut or expired realtime
 * connection comes back with a fresh token).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Socket } from 'socket.io-client';

const h = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock('./api', () => ({ refreshAccessToken: h.refresh }));

const { useAuthStore } = await import('../store/auth');
const { queryClient } = await import('./query-client');
const { attachAuthRecovery } = await import('./socket');

const user = (id: string) => ({ id, email: 'a@b.c', tenantId: 't', role: 'cashier' as const });

describe('N-34: query cache', () => {
  it('is emptied on logout and on a user change, not on a token refresh', () => {
    useAuthStore.getState().setAuth('t1', user('u1'));
    queryClient.setQueryData(['orders'], 'u1');
    useAuthStore.getState().setAccessToken('t2');
    expect(queryClient.getQueryData(['orders'])).toBe('u1');

    useAuthStore.getState().setAuth('t3', user('u2'));
    expect(queryClient.getQueryData(['orders'])).toBeUndefined();

    queryClient.setQueryData(['orders'], 'u2');
    useAuthStore.getState().clearAuth();
    expect(queryClient.getQueryData(['orders'])).toBeUndefined();
  });
});

describe('N-20: realtime recovery', () => {
  function fakeSocket(): { socket: Socket; connect: ReturnType<typeof vi.fn>; fire: (e: string, a: unknown) => void } {
    const handlers = new Map<string, (a: unknown) => void>();
    const connect = vi.fn();
    const socket = {
      on: (e: string, cb: (a: unknown) => void) => handlers.set(e, cb),
      connect,
    } as unknown as Socket;
    return { socket, connect, fire: (e, a) => handlers.get(e)?.(a) };
  }
  const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
  const expired = Object.assign(new Error('x'), { data: { code: 'AUTH_TOKEN_INVALID' } });

  beforeEach(() => {
    h.refresh.mockReset().mockResolvedValue('new');
    useAuthStore.getState().setAuth('t1', user('u1'));
  });

  it.each([
    ['disconnect', 'io server disconnect'],
    ['connect_error', expired],
  ])('%s → token refreshed, then connected again', async (event, arg) => {
    const s = fakeSocket();
    attachAuthRecovery(s.socket);
    s.fire(event, arg);
    await flush();
    expect(h.refresh).toHaveBeenCalledTimes(1);
    expect(s.connect).toHaveBeenCalledTimes(1);
  });

  it('a network drop is left to socket.io, and a rejected refresh does not loop', async () => {
    const s = fakeSocket();
    attachAuthRecovery(s.socket);
    s.fire('disconnect', 'transport close');
    s.fire('connect_error', new Error('websocket error'));
    expect(h.refresh).not.toHaveBeenCalled();

    h.refresh.mockRejectedValue(new Error('401'));
    s.fire('connect_error', expired);
    await flush();
    s.fire('connect_error', expired);
    await flush();
    expect(h.refresh).toHaveBeenCalledTimes(1);
    expect(s.connect).not.toHaveBeenCalled();
  });
});
