/**
 * @vitest-environment jsdom
 *
 * Audit N-123 — option groups load separately from the product. Until they are
 * loaded the modal must not save: an unknown list is not an empty list.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ApiProduct } from '../../admin/menu-products/api';

const apiGet = vi.fn();
vi.mock('../../../lib/api', () => ({
  api: { get: (...args: unknown[]) => apiGet(...args) as unknown },
}));

const i18n = (await import('../../../i18n/init')).default;
const { OrderProductDetailModal } = await import('./OrderProductDetailModal');
const t = (key: string): string => String(i18n.t(key as never));

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}

const PRODUCT: ApiProduct = {
  id: 'prod-1',
  tenantId: 'tenant-1',
  categoryId: 'cat-1',
  name: 'Pide',
  priceCents: 30000,
  description: null,
  barcode: null,
  isActive: true,
  sortOrder: 0,
  variants: [],
};

const option = (id: string, name: string, extra: number, isDefault = false) => ({
  id,
  tenant_id: 'tenant-1',
  group_id: 'g-1',
  name,
  extra_price_cents: extra,
  is_default: isDefault,
  sort_order: 0,
});
const GROUPS = [
  {
    id: 'g-1',
    tenant_id: 'tenant-1',
    name: 'Ekstra',
    selection_type: 'multiple',
    is_required: false,
    sort_order: 0,
    source: 'product',
    options: [option('o-cheese', 'Kaşar', 5000), option('o-egg', 'Yumurta', 2000, true)],
  },
];
const ok = (groups: unknown[]) => ({ data: { data: { groups } } });

/** A saved cart line: one extra (cheese) and a hand-typed price. */
const LINE = {
  selectedAttributes: [
    {
      groupId: 'g-1',
      optionId: 'o-cheese',
      groupName: 'Ekstra',
      optionName: 'Kaşar',
      extraPriceCents: 5000,
    },
  ],
  variant: null,
  note: null,
  quantity: 1,
  unitPriceOverrideCents: null as number | null,
};

let container: HTMLDivElement;
let root: Root;
let client: QueryClient;
const onConfirm = vi.fn();

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

/** Same lifecycle as OrderScreenPage: always mounted, opened by `product`. */
async function open(initial: typeof LINE | null): Promise<void> {
  const ui = (product: ApiProduct | null) => (
    <QueryClientProvider client={client}>
      <OrderProductDetailModal
        product={product}
        initial={product === null ? null : initial}
        onClose={() => undefined}
        onConfirm={onConfirm}
      />
    </QueryClientProvider>
  );
  act(() => root.render(ui(null)));
  act(() => root.render(ui(PRODUCT)));
  await flush();
}

const button = (label: string): HTMLButtonElement | undefined =>
  Array.from(document.querySelectorAll('button')).find((b) =>
    b.textContent?.includes(label),
  );
const saveButton = (): HTMLButtonElement => button(t('order.attributes.save'))!;
const priceValue = (): string =>
  document.querySelector<HTMLInputElement>('input[inputmode="decimal"]')!.value;
async function click(el: HTMLElement): Promise<void> {
  act(() => el.click());
  await flush();
}

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  apiGet.mockReset();
  onConfirm.mockReset();
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  client.clear();
});

describe('OrderProductDetailModal — options not loaded (audit N-123)', () => {
  it('while loading: save is disabled, the line keeps its extras', async () => {
    apiGet.mockReturnValue(new Promise(() => undefined));
    await open(LINE);
    expect(saveButton().disabled).toBe(true);
    await click(saveButton());
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('load error: save is disabled; retry loads and saves with the extras', async () => {
    apiGet.mockRejectedValueOnce(new Error('network')).mockResolvedValueOnce(ok(GROUPS));
    await open(LINE);
    expect(document.body.textContent).toContain(t('order.attributes.loadFailed'));
    expect(saveButton().disabled).toBe(true);

    await click(button(t('order.attributes.retry'))!);
    expect(document.body.textContent).not.toContain(t('order.attributes.loadFailed'));
    await click(saveButton());
    const payload = onConfirm.mock.calls[0]![0] as {
      selectedAttributes: Array<{ optionId: string }>;
      unitPriceOverrideCents: number | null;
    };
    expect(payload.selectedAttributes.map((a) => a.optionId)).toEqual(['o-cheese']);
    expect(payload.unitPriceOverrideCents).toBeNull();
  });

  it('new line: defaults are selected when the first load failed and retry succeeds', async () => {
    apiGet.mockRejectedValueOnce(new Error('network')).mockResolvedValueOnce(ok(GROUPS));
    await open(null);
    await click(button(t('order.attributes.retry'))!);
    await click(saveButton());
    const payload = onConfirm.mock.calls[0]![0] as {
      selectedAttributes: Array<{ optionId: string }>;
    };
    expect(payload.selectedAttributes.map((a) => a.optionId)).toEqual(['o-egg']);
  });

  it('hand-typed price survives a late load; changing an extra still resets it (K9)', async () => {
    let resolve: (v: unknown) => void = () => undefined;
    apiGet.mockReturnValue(new Promise((r) => (resolve = r)));
    await open({ ...LINE, unitPriceOverrideCents: 32000 });
    resolve(ok(GROUPS));
    await flush();
    expect(priceValue()).toBe('320,00');

    await click(button('Yumurta')!);
    expect(priceValue()).toBe('370,00');
  });

  it('hand-typed price survives when the options are already cached', async () => {
    client.setQueryData(['products', 'prod-1', 'effective-attribute-groups'], GROUPS);
    await open({ ...LINE, unitPriceOverrideCents: 32000 });
    expect(priceValue()).toBe('320,00');
    await click(button('Yumurta')!);
    expect(priceValue()).toBe('370,00');
  });

  it('line without extras: the first extra added after a late load updates the price', async () => {
    let resolve: (v: unknown) => void = () => undefined;
    apiGet.mockReturnValue(new Promise((r) => (resolve = r)));
    await open({ ...LINE, selectedAttributes: [], unitPriceOverrideCents: 32000 });
    resolve(ok(GROUPS));
    await flush();
    expect(priceValue()).toBe('320,00');
    await click(button('Kaşar')!);
    expect(priceValue()).toBe('350,00');
  });

  it('new line, no portions, no defaults: the first extra raises the price', async () => {
    const noDefaults = [{ ...GROUPS[0]!, options: [option('o-cheese', 'Kaşar', 5000)] }];
    client.setQueryData(['products', 'prod-1', 'effective-attribute-groups'], noDefaults);
    await open(null);
    expect(priceValue()).toBe('300,00');
    await click(button('Kaşar')!);
    expect(priceValue()).toBe('350,00');
    await click(saveButton());
    const payload = onConfirm.mock.calls[0]![0] as { unitPriceOverrideCents: number | null };
    expect(payload.unitPriceOverrideCents).toBeNull();
  });

  it('product without options can be saved', async () => {
    apiGet.mockResolvedValue(ok([]));
    await open(null);
    await click(saveButton());
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('a failed background refresh does not block: loaded options are still usable', async () => {
    apiGet.mockResolvedValueOnce(ok(GROUPS)).mockRejectedValue(new Error('network'));
    await open(LINE);
    await act(async () => {
      await client.invalidateQueries({ queryKey: ['products'] });
    });
    await flush();
    expect(saveButton().disabled).toBe(false);
    expect(document.body.textContent).not.toContain(t('order.attributes.loadFailed'));
  });
});
