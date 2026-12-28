/**
 * @vitest-environment jsdom
 *
 * ADR-067 PR-8 — linking products, and forgetting a guest: what is sent, and only when meant.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { PlatformContact, PlatformProduct } from '@restoran-pos/shared-types';

const h = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), success: vi.fn(), error: vi.fn() }));
vi.mock('../../../lib/api', () => ({ api: h }));
vi.mock('../../../lib/socket', () => ({ useSocketEvent: () => undefined }));
vi.mock('sonner', () => ({ toast: { success: h.success, error: h.error } }));

const i18n = (await import('../../../i18n/init')).default;
const { ProductLinks } = await import('./ProductLinks');
const { EraseContact } = await import('./EraseContact');

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const t = (key: string, o: Record<string, unknown> = {}): string => i18n.t(`admin.deliveryPlatforms.${key}`, o);

const MENU = [
  { id: 'pide', name: 'Lahmacun', variants: [{ id: 'tam', name: 'Tam' }, { id: 'yarim', name: 'Yarim' }] },
  { id: 'ayran', name: 'Ayran', variants: [] },
];
const product = (over: Partial<PlatformProduct>): PlatformProduct => ({ externalProductId: 'p-1', name: 'AYRAN 30 cl', quantity: 9, link: null, ...over });

let container: HTMLDivElement;
let root: Root;
const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await act(async () => new Promise((r) => setTimeout(r, 0)));
};
const show = async (node: React.ReactNode): Promise<void> => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => root.render(<QueryClientProvider client={client}>{node}</QueryClientProvider>));
  await flush();
};
const text = (): string => container.textContent ?? '';
const buttons = (label: string): HTMLButtonElement[] => Array.from(container.querySelectorAll('button')).filter((b) => b.textContent === label);
const press = async (label: string): Promise<void> => {
  const [found] = buttons(label);
  if (found === undefined) throw new Error(`no button "${label}" in: ${text()}`);
  await act(async () => found.click());
  await flush();
};
const type = async (value: string): Promise<void> => {
  const input = container.querySelector('input')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
};

beforeEach(async () => {
  await i18n.changeLanguage('tr');
  Object.values(h).forEach((f) => f.mockReset());
  h.put.mockResolvedValue({ data: null });
  h.post.mockResolvedValue({ data: null });
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('ProductLinks (K10)', () => {
  const open = async (products: PlatformProduct[]): Promise<void> => {
    h.get.mockImplementation((url: string) =>
      Promise.resolve({ data: { data: url === '/products' ? { products: MENU } : { products: [...products] } } }));
    await show(<ProductLinks connectionId="c-1" platform="Yemeksepeti" />);
  };

  it('a guess is offered and saved only when it is accepted', async () => {
    await open([product({})]);
    expect(text()).toContain(t('products.guess', { name: 'Ayran' }));
    expect(h.put).not.toHaveBeenCalled();
    await press(t('products.takeGuess'));
    expect(h.put.mock.calls).toEqual([['/platform-connections/c-1/product-link', { externalProductId: 'p-1', link: { productId: 'ayran', variantId: null } }]]);
  });

  it('a saved product keeps its place: the next one does not slide under the finger', async () => {
    const two = [product({}), product({ externalProductId: 'p-2', name: 'Ayran 1 L' })];
    await open(two);
    const names = (): string[] => Array.from(container.querySelectorAll('li p:first-child')).map((p) => p.textContent ?? '');
    const before = names();
    h.put.mockImplementation(async () => {
      two[0] = product({ link: { productId: 'ayran', productName: 'Ayran', variantId: null, variantName: null } });
      return { data: null };
    });
    await press(t('products.takeGuess'));
    expect(names()).toEqual(before);
    expect(text()).toContain(t('products.open', { productCount: 1 }));
    expect(text()).toContain(t('products.is', { name: 'Ayran' }));
    expect(h.success).toHaveBeenCalledWith(t('products.saved', { name: 'AYRAN 30 cl', own: 'Ayran' }));
  });

  it('no guess: a product is searched and chosen by its portion', async () => {
    await open([product({ name: 'Menu 2' })]);
    expect(buttons(t('products.takeGuess'))).toHaveLength(0);
    await press(t('products.choose'));
    await type('lah yar');
    expect(buttons('Ayran')).toHaveLength(0);
    await press('Lahmacun, Yarim');
    expect(h.put.mock.calls[0]?.[1]).toEqual({ externalProductId: 'p-1', link: { productId: 'pide', variantId: 'yarim' } });
  });

  it('a linked one can be changed or taken away; it is shown under our name when nobody ordered it lately', async () => {
    await open([product({ name: null, quantity: 0, link: { productId: 'ayran', productName: 'Ayran', variantId: null, variantName: null } })]);
    expect(text()).toContain(t('products.linked', { productCount: 1 }));
    expect(text()).toContain(t('products.notLately'));
    await press(t('products.remove'));
    expect(h.put.mock.calls[0]?.[1]).toEqual({ externalProductId: 'p-1', link: null });
  });

  it('nothing ordered yet: says so', async () => {
    await open([]);
    expect(text()).toContain(t('products.empty'));
  });
});

describe('EraseContact (K9)', () => {
  const order = (over: Partial<PlatformContact> = {}): PlatformContact => ({
    id: 'o-1', platform: 'yemeksepeti', code: '42', placedAt: '2026-12-27T16:40:00.000Z', saleTotalCents: 28500, customerName: 'Ali Veli', isOpen: false, ...over,
  });
  const search = async (orders: PlatformContact[]): Promise<void> => {
    h.get.mockResolvedValue({ data: { data: { orders } } });
    await show(<EraseContact />);
    await type(' 42 ');
    await press(t('erase.find'));
  };

  it('asks twice, then sends; the name leaves the screen', async () => {
    await search([order()]);
    expect(h.get.mock.calls).toEqual([['/platform-orders/contacts', { params: { code: '42' } }]]);
    expect(text()).toContain('Ali Veli');
    await press(t('erase.erase'));
    expect(h.post).not.toHaveBeenCalled();
    // On its own line, and the keyboard is on "cancel".
    expect(buttons(t('erase.yes'))[0]!.parentElement!.className).toContain('basis-full');
    const row = Array.from(container.querySelectorAll('li button')).map((b) => b.textContent);
    expect(row).toEqual([t('erase.yes'), i18n.t('common.cancel')]);
    expect(document.activeElement?.textContent).toBe(i18n.t('common.cancel'));
    await press(i18n.t('common.cancel'));
    await press(t('erase.erase'));
    await press(t('erase.yes'));
    expect(h.post.mock.calls).toEqual([['/platform-orders/o-1/erase-contact']]);
    expect(text()).not.toContain('Ali Veli');
    expect(h.success).toHaveBeenCalledWith(t('erase.done'));
  });

  it('not while the courier needs the address; nothing found: says so', async () => {
    await search([order({ isOpen: true })]);
    expect(buttons(t('erase.erase'))).toHaveLength(0);
    expect(text()).toContain(t('erase.stillOpen'));
    await search([]);
    expect(text()).toContain(t('erase.none'));
  });
});
