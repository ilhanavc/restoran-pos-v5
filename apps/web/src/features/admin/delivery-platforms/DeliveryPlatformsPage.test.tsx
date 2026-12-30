/**
 * @vitest-environment jsdom
 *
 * ADR-067 PR-5 — the shops of the restaurant: what is sent, and what is never shown.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AxiosError, type AxiosResponse } from 'axios';
import type { PlatformConnection } from '@restoran-pos/shared-types';

const h = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), success: vi.fn(), error: vi.fn() }));
vi.mock('../../../lib/api', () => ({ api: h }));
vi.mock('../../../lib/socket', () => ({ useSocketEvent: () => undefined }));
vi.mock('sonner', () => ({ toast: { success: h.success, error: h.error } }));
vi.mock('../../../components/layout/AppShell', () => ({ AppShell: ({ children }: { children: React.ReactNode }) => <>{children}</> }));

const i18n = (await import('../../../i18n/init')).default;
const { default: DeliveryPlatformsPage } = await import('./DeliveryPlatformsPage');

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const t = (key: string, o: Record<string, unknown> = {}): string => i18n.t(`admin.deliveryPlatforms.${key}`, o);
const shop = (over: Partial<PlatformConnection> = {}): PlatformConnection => ({
  id: 'c-1', platform: 'trendyol_go', supplierId: '100', vendorId: '7', status: 'active', verified: true, autoAccept: false, autoAcceptPrepMinutes: 30, closeWhenOffline: false, ...over,
});

let container: HTMLDivElement;
let root: Root;
const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await act(async () => new Promise((r) => setTimeout(r, 0)));
};
const open = async (connections: PlatformConnection[]): Promise<void> => {
  h.get.mockResolvedValue({ data: { data: { available: ['yemeksepeti', 'trendyol_go'], connections } } });
  // A mounted page keeps the client it started with.
  act(() => root.unmount());
  root = createRoot(container);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => root.render(<QueryClientProvider client={client}><MemoryRouter><DeliveryPlatformsPage /></MemoryRouter></QueryClientProvider>));
  await flush();
};
const text = (): string => container.textContent ?? '';
const button = (label: string): HTMLButtonElement => {
  const found = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === label);
  if (found === undefined) throw new Error(`no button "${label}" in: ${text()}`);
  return found;
};
const press = async (label: string): Promise<void> => {
  await act(async () => button(label).click());
  await flush();
};
const type = async (label: string, value: string): Promise<void> => {
  const id = Array.from(container.querySelectorAll('label')).find((l) => l.textContent === label)!.htmlFor;
  const input = document.getElementById(id) as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
};

beforeEach(async () => {
  await i18n.changeLanguage('tr');
  Object.values(h).forEach((f) => f.mockReset());
  h.patch.mockResolvedValue({ data: { data: { connection: shop() } } });
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('DeliveryPlatformsPage', () => {
  it('connects Trendyol Go; with several shops it asks which, and asks again with another key', async () => {
    await open([]);
    await press(t('connect', { platform: 'Trendyol Go' }));
    expect(button(t('check')).disabled).toBe(true);
    await type(t('supplierId'), '100');
    await type(t('apiKey'), 'anahtar');
    await type(t('apiSecret'), 'gizli');
    expect(container.querySelectorAll('input[type=password]')).toHaveLength(2);
    h.post.mockResolvedValueOnce({ data: { data: { kind: 'choose', stores: [{ id: '7', name: 'Merkez' }, { id: '8', name: 'Sahil' }] } } });
    await press(t('check'));
    expect(h.post.mock.calls[0]).toEqual(['/platform-connections/trendyol-go', { supplierId: '100', apiKey: 'anahtar', apiSecret: 'gizli' }]);
    expect(button(t('check')).disabled).toBe(true);
    await press('Sahil');
    h.post.mockResolvedValueOnce({ data: { data: { kind: 'connected', connection: shop({ vendorId: '8' }) } } });
    await type(t('apiSecret'), 'gizli2');
    expect(text()).not.toContain('Sahil'); // the list belonged to the other key
    await press(t('check'));
    expect(h.post.mock.calls[1]?.[1]).not.toHaveProperty('storeId');
    expect(h.success).toHaveBeenCalledWith(t('connected'));
  });

  it('a shop that is not verified can only have its code corrected', async () => {
    await open([shop({ platform: 'yemeksepeti', supplierId: null, vendorId: 'abcx', verified: false, status: 'off' })]);
    expect(text()).toContain(t('stateHelp.unverified'));
    expect(container.querySelector('[role=switch]')).toBeNull();
    await press(t('changeVendor'));
    await type(t('vendorCode'), 'abc');
    await press(t('save'));
    expect(h.patch.mock.calls).toEqual([['/platform-connections/c-1', { vendorId: 'abc' }]]);
  });

  it('status and automatic acceptance are saved at once, one thing at a time', async () => {
    await open([shop()]);
    expect(text()).not.toContain(t('autoAcceptPrep'));
    await act(async () => container.querySelector<HTMLButtonElement>('[role=switch]')!.click());
    await flush();
    await press(t('state.test'));
    expect(h.patch.mock.calls).toEqual([
      ['/platform-connections/c-1', { autoAccept: true }],
      ['/platform-connections/c-1', { status: 'test' }],
    ]);
    await open([shop({ autoAccept: true })]);
    await press(i18n.t('platformOrders.minutes', { minutes: 45 }));
    expect(h.patch.mock.calls.at(-1)).toEqual(['/platform-connections/c-1', { autoAcceptPrepMinutes: 45 }]);
  });

  it('closing the shop when the connection breaks: on and off, and why it was refused (Amd10)', async () => {
    const toggle = async (): Promise<void> => {
      await act(async () => container.querySelectorAll<HTMLButtonElement>('[role=switch]')[1]!.click());
      await flush();
    };
    await open([shop()]);
    expect(text()).toContain(t('closeWhenOfflineHelp'));
    h.patch.mockRejectedValueOnce(new AxiosError('x', 'ERR', undefined, undefined, { status: 409, data: { error: { code: 'DELIVERY_PRINTER_OFFLINE' } } } as AxiosResponse));
    await toggle();
    expect(h.patch.mock.calls).toEqual([['/platform-connections/c-1', { closeWhenOffline: true }]]);
    expect(h.error).toHaveBeenCalledWith(i18n.t('error.DELIVERY_PRINTER_OFFLINE'));
    await open([shop({ closeWhenOffline: true })]);
    await toggle();
    expect(h.patch.mock.calls.at(-1)).toEqual(['/platform-connections/c-1', { closeWhenOffline: false }]);
  });
});
