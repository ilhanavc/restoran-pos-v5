/**
 * @vitest-environment jsdom
 *
 * ADR-067 Amd11 — what a press at the counter sends, and what is said about it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AxiosError, type AxiosResponse } from 'axios';
import type { PlatformMenuProduct, PlatformShop } from '@restoran-pos/shared-types';

const h = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn(), success: vi.fn(), error: vi.fn() }));
vi.mock('../../lib/api', () => ({ api: h }));
vi.mock('../../lib/socket', () => ({ useSocketEvent: () => undefined }));
vi.mock('sonner', () => ({ toast: { success: h.success, error: h.error } }));
vi.mock('../../components/layout/AppShell', () => ({ AppShell: ({ children }: { children: React.ReactNode }) => <>{children}</> }));

const i18n = (await import('../../i18n/init')).default;
const { default: PlatformSalesPage } = await import('./PlatformSalesPage');

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const t = (key: string, o: Record<string, unknown> = {}): string => i18n.t(`platformOrders.${key}`, { platform: 'Trendyol Go', ...o });
const ROW = { section: 'Fırın', isOnSale: true, isClosedByUs: false, reopenAt: null };
let shop: PlatformShop;
let products: PlatformMenuProduct[];
let container: HTMLDivElement;
let root: Root;

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await act(async () => new Promise((r) => setTimeout(r, 0)));
};
const open = async (): Promise<void> => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => root.render(<QueryClientProvider client={client}><MemoryRouter><PlatformSalesPage /></MemoryRouter></QueryClientProvider>));
  await flush();
};
const text = (): string => container.textContent ?? '';
const find = (label: string): HTMLButtonElement | undefined =>
  Array.from(container.querySelectorAll('button')).find((b) => (b.getAttribute('aria-label') ?? b.textContent) === label);
const press = async (label: string): Promise<void> => {
  const found = find(label);
  if (found === undefined) throw new Error(`no button "${label}" in: ${text()}`);
  await act(async () => found.click());
  await flush();
};
const refused = (code: string): AxiosError => new AxiosError('x', 'ERR', undefined, undefined, { status: 409, data: { error: { code } } } as AxiosResponse);

beforeEach(async () => {
  await i18n.changeLanguage('tr');
  Object.values(h).forEach((f) => f.mockReset());
  shop = { connectionId: 'c-1', platform: 'trendyol_go', state: 'open', pausedUntil: null };
  products = [{ externalProductId: '11', name: 'Lahmacun', ...ROW }, { externalProductId: '12', name: 'İnce Pide', ...ROW }];
  h.get.mockImplementation((url: string) => Promise.resolve({ data: { data: url.endsWith('/shops') ? { shops: [shop] } : { products } } }));
  h.put.mockResolvedValue({ data: { data: { shop } } });
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('PlatformSalesPage', () => {
  it('asks for how long before anything is sent, and shows what the platform says afterwards', async () => {
    await open();
    await press(t('sales.soldOutOf', { name: 'Lahmacun' }));
    expect(h.put).not.toHaveBeenCalled();
    h.put.mockImplementationOnce(() => {
      products = [{ ...products[0]!, isOnSale: false, isClosedByUs: true, reopenAt: '2027-01-03T02:00:00.000Z' }, products[1]!];
      return Promise.resolve({ data: '' });
    });
    await press(t('sales.forTodayOf', { name: 'Lahmacun' }));
    expect(h.put.mock.calls).toEqual([['/platform-connections/c-1/sale', { externalProductId: '11', sale: 'off_until_morning' }]]);
    expect(h.success).toHaveBeenCalledWith(t('sales.closed', { name: 'Lahmacun' }));
    expect(text()).toContain(t('sales.state.today', { when: '' }).trim());
    await press(t('sales.putOnSaleOf', { name: 'Lahmacun' }));
    expect(h.put.mock.calls[1]?.[1]).toEqual({ externalProductId: '11', sale: 'on' });
  });

  it('refused: the reason is said and the product is still shown as on sale', async () => {
    await open();
    h.put.mockRejectedValueOnce(refused('DELIVERY_PRODUCT_CHANGED'));
    await press(t('sales.soldOutOf', { name: 'Lahmacun' }));
    await press(t('sales.untilOpenedOf', { name: 'Lahmacun' }));
    expect(h.put.mock.calls[0]?.[1]).toEqual({ externalProductId: '11', sale: 'off' });
    expect(h.error).toHaveBeenCalledWith(i18n.t('error.DELIVERY_PRODUCT_CHANGED'));
    expect(h.success).not.toHaveBeenCalled();
    expect(find(t('sales.soldOutOf', { name: 'Lahmacun' }))).toBeDefined();
  });

  it('closed on the platform is told apart from closed here', async () => {
    products = [{ ...products[0]!, isOnSale: false }, { ...products[1]!, isOnSale: false, isClosedByUs: true }];
    await open();
    expect(text()).toContain(t('sales.state.elsewhere'));
    expect(text()).toContain(t('sales.state.off'));
  });

  it('the search knows Turkish letters', async () => {
    await open();
    const input = container.querySelector('input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'ince');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(text()).toContain('İnce Pide');
    expect(text()).not.toContain('Lahmacun');
  });

  it('a break: the length first, then its end; not yet confirmed is said as such', async () => {
    await open();
    await press(t('pause.start'));
    h.put.mockImplementationOnce(() => {
      shop = { ...shop, state: 'closing', pausedUntil: new Date(Date.now() + 60_000).toISOString() };
      return Promise.resolve({ data: { data: { shop } } });
    });
    await press(t('pause.hour'));
    expect(h.put.mock.calls[0]).toEqual(['/platform-connections/c-1/pause', { pause: 'hour' }]);
    expect(text()).toContain(t('pause.closing'));
    h.put.mockImplementationOnce(() => {
      shop = { ...shop, state: 'opening', pausedUntil: null };
      return Promise.resolve({ data: { data: { shop } } });
    });
    await press(t('pause.end'));
    expect(text()).toContain(t('pause.opening'));
    expect(h.success).not.toHaveBeenCalled();
    expect(h.put.mock.calls[1]?.[1]).toEqual({ pause: 'none' });
  });

  it('the menu cannot be read: the break is still there', async () => {
    h.get.mockImplementation((url: string) => (url.endsWith('/shops') ? Promise.resolve({ data: { data: { shops: [shop] } } }) : Promise.reject(refused('DELIVERY_KEY_REFUSED'))));
    await open();
    expect(text()).toContain(t('sales.menuFailed'));
    expect(find(t('pause.start'))).toBeDefined();
  });
});
