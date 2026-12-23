/**
 * @vitest-environment jsdom
 *
 * Audit N-88 / N-126 / N-127 — the kitchen screen refreshes when an order is
 * cancelled, closed or created, and tapping two rows locks neither for good.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}

const h = vi.hoisted(() => ({
  get: vi.fn(),
  patch: vi.fn(),
  handlers: new Map<string, () => void>(),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../../lib/api', () => ({ api: { get: h.get, patch: h.patch } }));
vi.mock('../../lib/socket', () => ({
  useSocketEvent: (event: string, handler: () => void) => {
    h.handlers.set(event, handler);
  },
  useConnectionStatus: () => ({ connected: true }),
}));
vi.mock('../../components/layout/AppShell', () => ({
  AppShell: ({ children }: { children: React.ReactNode }) => children,
}));

const KdsPage = (await import('./KdsPage')).default;

const item = (id: string) => ({
  id,
  productId: null,
  productName: id,
  quantity: 1,
  status: 'sent',
  note: null,
  variantNameSnapshot: null,
  createdAt: new Date().toISOString(),
});
const orders = [
  {
    id: 'o1',
    orderNo: 1,
    tableId: null,
    orderType: 'dine_in',
    takeawayStage: null,
    tableCodeSnapshot: 'Masa 1',
    areaNameSnapshot: null,
    customerName: null,
    createdAt: new Date().toISOString(),
    items: [item('a'), item('b')],
  },
];

let root: Root;
let container: HTMLDivElement;
const flush = async () => {
  for (let i = 0; i < 6; i++)
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
};

beforeEach(async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  h.handlers.clear();
  h.get.mockReset().mockResolvedValue({ data: { data: { orders } } });
  h.patch.mockReset();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  act(() => {
    root.render(
      <QueryClientProvider client={client}>
        <KdsPage />
      </QueryClientProvider>,
    );
  });
  await flush();
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

it.each(['orders.created', 'orders.statusChanged', 'orders.cancelled', 'tables.changed'])(
  'refetches on %s',
  async (event) => {
    const before = h.get.mock.calls.length;
    act(() => h.handlers.get(event)?.());
    await flush();
    expect(h.get.mock.calls.length).toBe(before + 1);
  },
);

it('unlocks both rows when two are tapped in a row', async () => {
  const finish: Array<(v: unknown) => void> = [];
  h.patch.mockImplementation(() => new Promise((resolve) => finish.push(resolve)));
  const rowButtons = () =>
    Array.from(container.querySelectorAll<HTMLButtonElement>('button')).filter((b) =>
      /kds\.button\.(preparing|ready)/.test(
        `${b.textContent ?? ''} ${b.getAttribute('aria-label') ?? ''}`,
      ),
    );
  const all = rowButtons();
  expect(all.length).toBeGreaterThanOrEqual(2);
  act(() => all[0]!.click());
  act(() => all[all.length - 1]!.click());
  await flush();
  expect(rowButtons().some((b) => b.disabled)).toBe(true);

  finish.forEach((resolve) => resolve({ data: { data: { item: { id: 'x', status: 'ready' } } } }));
  await flush();
  expect(rowButtons().every((b) => !b.disabled)).toBe(true);
});
