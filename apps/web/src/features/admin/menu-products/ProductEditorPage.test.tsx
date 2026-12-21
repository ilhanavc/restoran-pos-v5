/**
 * @vitest-environment jsdom
 *
 * Audit N-35 (F8-05) — in edit mode, changing the category must not reset the
 * form. Before the fix the edit-mode prefill effect listed `categoryId` in its
 * dependencies, so every category change re-ran the prefill: the select
 * snapped back to the product's original category and unsaved edits (name,
 * prices) were silently discarded.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

const PRODUCT = {
  id: 'p1',
  tenantId: 't1',
  categoryId: 'c1',
  name: 'Kıymalı Pide',
  priceCents: 25000,
  description: null,
  barcode: null,
  isActive: true,
  sortOrder: 1,
  variants: [],
};
const PRODUCTS = [PRODUCT];
const CATEGORIES = [
  { id: 'c1', tenant_id: 't1', name: 'Pideler', sort_order: 1, icon: '', color: '' },
  { id: 'c2', tenant_id: 't1', name: 'Çorbalar', sort_order: 2, icon: '', color: '' },
];
const mutation = { mutateAsync: vi.fn(), isPending: false };
const LOADED = {
  data: PRODUCTS as unknown[] | undefined,
  isPending: false,
  isError: false,
  isSuccess: true,
  isFetching: false,
  refetch: vi.fn(),
};
let productsQuery = LOADED;

vi.mock('./api', () => ({
  useProductsAdmin: () => productsQuery,
  useCreateProduct: () => mutation,
  useUpdateProduct: () => mutation,
  useDeleteProduct: () => mutation,
}));
vi.mock('../menu-categories/api', () => ({
  useCategoriesAdmin: () => ({ data: CATEGORIES, isPending: false, isError: false, refetch: vi.fn() }),
}));
vi.mock('../../../components/layout/AppShell', () => ({
  AppShell: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('./components/AttributeGroupAssignment', () => ({
  AttributeGroupAssignment: () => null,
}));
vi.mock('./components/DeleteProductDialog', () => ({
  DeleteProductDialog: () => null,
}));

const i18n = (await import('../../../i18n/init')).default;
const t = (key: string): string => String(i18n.t(key as never));
const ProductEditorPage = (await import('./ProductEditorPage')).default;

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  productsQuery = LOADED;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function setValue(el: HTMLInputElement | HTMLSelectElement, value: string, event: string): void {
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(el, value);
  el.dispatchEvent(new Event(event, { bubbles: true }));
}

describe('ProductEditorPage — edit mode', () => {
  it('keeps the chosen category and unsaved edits when the category changes', () => {
    act(() => {
      root.render(
        <MemoryRouter initialEntries={['/urunler/p1']}>
          <Routes>
            <Route path="/urunler/:id" element={<ProductEditorPage mode="edit" />} />
          </Routes>
        </MemoryRouter>,
      );
    });

    const name = container.querySelector<HTMLInputElement>('#product-name')!;
    const category = container.querySelector<HTMLSelectElement>('#product-category')!;
    expect(name.value).toBe('Kıymalı Pide');
    expect(category.value).toBe('c1');

    act(() => setValue(name, 'Kaşarlı Pide', 'input'));
    act(() => setValue(category, 'c2', 'change'));

    expect(category.value).toBe('c2');
    expect(name.value).toBe('Kaşarlı Pide');
  });
});

describe('ProductEditorPage — load states (audit N-129)', () => {
  function open(id: string): void {
    act(() => {
      root.render(
        <MemoryRouter initialEntries={[`/urunler/${id}`]}>
          <Routes>
            <Route path="/urunler/:id" element={<ProductEditorPage mode="edit" />} />
          </Routes>
        </MemoryRouter>,
      );
    });
  }
  const NOT_FOUND = 'admin.menuDefinitions.products.errors.productNotFound';
  const LOAD_FAILED = 'admin.menuDefinitions.products.errors.loadFailed';

  it('deleted product: says "not found" instead of loading forever', () => {
    open('gone');
    expect(container.textContent).toContain(t(NOT_FOUND));
  });

  it('just-created product, list still refreshing: keeps loading', () => {
    productsQuery = { ...LOADED, isFetching: true };
    open('new');
    expect(container.textContent).not.toContain(t(NOT_FOUND));
  });

  it('failed load: shows a load error with retry, not "not found"', () => {
    const refetch = vi.fn();
    productsQuery = { ...LOADED, data: undefined, isError: true, isSuccess: false, refetch };
    open('p1');
    expect(container.textContent).not.toContain(t(NOT_FOUND));
    expect(container.textContent).toContain(t(LOAD_FAILED));
    act(() => container.querySelector('button')!.click());
    expect(refetch).toHaveBeenCalledTimes(1);
  });
});
