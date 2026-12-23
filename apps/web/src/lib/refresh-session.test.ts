/** @vitest-environment jsdom */
import { afterEach, expect, it, vi } from 'vitest';
import axios from 'axios';
import { refreshAccessToken } from './api';
import { useAuthStore } from '../store/auth';

/** Audit N-41 — a refresh answer that arrives after logout must not bring the session back. */
const user = (id: string) => ({ id, email: 'a@b.c', tenantId: 't', role: 'cashier' as const });
afterEach(() => vi.restoreAllMocks());

function pendingRefresh(): { result: Promise<string>; answer: () => void } {
  let resolve: (v: unknown) => void = () => undefined;
  vi.spyOn(axios, 'post').mockReturnValue(new Promise((r) => (resolve = r)) as never);
  const result = refreshAccessToken();
  return {
    result,
    answer: () => resolve({ status: 200, data: { accessToken: 'late', expiresIn: 1800 } }),
  };
}

it('stores the new token in the normal case', async () => {
  useAuthStore.getState().setAuth('t1', user('u1'));
  const { result, answer } = pendingRefresh();
  answer();
  await expect(result).resolves.toBe('late');
  expect(useAuthStore.getState().accessToken).toBe('late');
});

it('writes nothing after logout, nor into another user’s session', async () => {
  useAuthStore.getState().setAuth('t1', user('u1'));
  const first = pendingRefresh();
  useAuthStore.getState().clearAuth();
  first.answer();
  await expect(first.result).rejects.toThrow('session changed');
  expect(useAuthStore.getState().accessToken).toBeNull();

  useAuthStore.getState().setAuth('t1', user('u1'));
  const second = pendingRefresh();
  useAuthStore.getState().setAuth('t2', user('u2'));
  second.answer();
  await expect(second.result).rejects.toThrow('session changed');
  expect(useAuthStore.getState().accessToken).toBe('t2');
});

/** Audit N-96 — the role changed on the server: the next token carries it. */
it('takes the current role from the new token and keeps the rest of the profile', async () => {
  useAuthStore.getState().setAuth('t1', user('u1'));
  const token = `h.${btoa(JSON.stringify({ sub: 'u1', role: 'waiter' }))}.s`;
  vi.spyOn(axios, 'post').mockResolvedValue({
    status: 200,
    data: { accessToken: token, expiresIn: 1800 },
  } as never);
  await refreshAccessToken();
  expect(useAuthStore.getState().user).toEqual({ ...user('u1'), role: 'waiter' });
  expect(useAuthStore.getState().accessToken).toBe(token);

  // Another tab signed in as someone else: their role is not ours.
  const foreign = `h.${btoa(JSON.stringify({ sub: 'u2', role: 'admin' }))}.s`;
  vi.spyOn(axios, 'post').mockResolvedValue({
    status: 200,
    data: { accessToken: foreign, expiresIn: 1800 },
  } as never);
  await refreshAccessToken();
  expect(useAuthStore.getState().user?.role).toBe('waiter');
});
