/**
 * Shared by the screen tests: everything below the HTTP call is real (axios, zod,
 * react-query), only the network is replaced.
 */
import { afterEach, beforeEach } from 'vitest';
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import axios, { AxiosError, type AxiosResponse, type InternalAxiosRequestConfig } from 'axios';

export interface Call {
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
}
export type Answer = { status: number; data?: unknown } | 'offline';

export const calls: Call[] = [];
/** By method and path below `/api/platform`; what is missing answers 404. */
export const answers: Record<string, Answer | ((call: Call) => Answer)> = {};

axios.defaults.adapter = (config: InternalAxiosRequestConfig): Promise<AxiosResponse> => {
  const body: unknown = typeof config.data === 'string' ? JSON.parse(config.data) : undefined;
  const call = { method: (config.method ?? '').toUpperCase(), path: `${config.baseURL ?? ''}${config.url ?? ''}`, body };
  calls.push(call);
  const found = answers[`${call.method} ${call.path.replace('/api/platform', '')}`];
  const answer = typeof found === 'function' ? found(call) : (found ?? { status: 404 });
  if (answer === 'offline') return Promise.reject(new AxiosError('Network Error', 'ERR_NETWORK', config));
  const response: AxiosResponse = { status: answer.status, statusText: '', headers: {}, config, data: answer.data ?? '' };
  return config.validateStatus?.(answer.status) === false
    ? Promise.reject(new AxiosError('refused', 'ERR_BAD_REQUEST', config, undefined, response))
    : Promise.resolve(response);
};

const i18n = (await import('../i18n')).default;
const { PlatformApp } = await import('../PlatformApp');
const { takeSetupToken } = await import('../setupToken');

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

export const t = (key: string, vars: Record<string, unknown> = {}): string => i18n.t(key, vars);
export const refusal = (status: number, code: string): Answer => ({ status, data: { error: { code } } });
export const ENDED = refusal(401, 'PLATFORM_SESSION_INVALID');
export const SESSION: Answer = { status: 200, data: { handle: 'ilk', expiresAt: '2026-12-27T18:00:00.000Z' } };
export const ID = (n: number): string => `00000000-0000-4000-8000-00000000000${n}`;
export const BASE = {
  createdAt: '2026-12-01T22:30:00.000Z', // 2 December in Istanbul
  trialLastDay: '2027-01-02',
  paidLastDay: null,
  lockedAt: null,
  lockReason: null,
  version: '1',
};
export const TENANTS = [
  { ...BASE, id: ID(1), name: 'Bedava Lokanta', slug: 'bedava', status: 'complimentary', trialLastDay: null, daysLeft: null },
  { ...BASE, id: ID(2), name: 'Uzun Pide', slug: 'uzun-pide', status: 'active', paidLastDay: '2027-01-26', daysLeft: 31 },
  { ...BASE, id: ID(3), name: 'Kilitli Kebap', slug: 'kilitli', status: 'locked', daysLeft: null, lockedAt: '2026-12-20T01:00:00.000Z', lockReason: 'trial_expired' },
  { ...BASE, id: ID(4), name: 'Yakın Çorba', slug: 'yakin', status: 'trial', daysLeft: 5 },
];

export let container: HTMLDivElement;
let root: Root;

export async function flush(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}
export async function open(url = '/'): Promise<void> {
  window.history.replaceState(null, '', url);
  const token = takeSetupToken();
  await act(async () => {
    root.render(
      <StrictMode>
        <PlatformApp initialSetupToken={token} />
      </StrictMode>,
    );
  });
  await flush();
}
/** The whole page: dialogs stand outside the container. */
export const text = (): string => document.body.textContent ?? '';
export function input(id: string): HTMLInputElement {
  const found = document.querySelector<HTMLInputElement>(`input[id="${id}"], input[type="${id}"]`);
  if (found === null) throw new Error(`no input ${id}`);
  return found;
}
export async function type(id: string, value: string): Promise<void> {
  const element = input(id);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
export function buttonOf(label: string): HTMLButtonElement | undefined {
  // The last one: an open dialog comes after the page in the document.
  return [...document.querySelectorAll('button')].filter((b) => (b.textContent ?? '').includes(label)).at(-1);
}
export async function click(label: string): Promise<void> {
  const button = buttonOf(label);
  if (button === undefined) throw new Error(`no button "${label}" in: ${text()}`);
  // A real click gives the button the focus first; jsdom's does not.
  await act(async () => {
    button.focus();
    button.click();
  });
  await flush();
}
export const cellsOf = (row: Element): string[] => [...row.children].map((cell) => cell.textContent ?? '');
export const rowNames = (): string[] =>
  [...container.querySelectorAll('[data-testid="tenant-row"] button .font-semibold')].map((e) => e.textContent ?? '');
export const requests = (path: string): Call[] => calls.filter((call) => call.path === `/api/platform${path}`);

beforeEach(() => {
  calls.length = 0;
  for (const key of Object.keys(answers)) delete answers[key];
  answers['GET /me'] = SESSION;
  answers['GET /tenants'] = { status: 200, data: { tenants: TENANTS } };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
/** Throws the page away and opens it again. */
export async function reopen(url: string): Promise<void> {
  await act(async () => root.unmount());
  root = createRoot(container);
  calls.length = 0;
  await open(url);
}
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  window.history.replaceState(null, '', '/');
});
