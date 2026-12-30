/**
 * @vitest-environment jsdom
 *
 * OrderScreenPage save contract — ADR-013 Amendment 7 (N-03) + ADR-017
 * Amendment 4 (N-10).
 *
 * N-03 (client side of "one key writes items at most once"):
 *   A. dine_in: createOrder fails (network) and the table refetch now shows an
 *      open order → the retry goes to addItems with the SAME key.
 *   B. dine_in: failed save → line added → retry sends ONLY the first lines
 *      under the same key; the added line stays in the cart and goes alone
 *      with a NEW key on the next save.
 *   C. takeaway create: the retry carries the same idempotencyKey; after
 *      success the key is renewed (the line added meanwhile goes to the
 *      created order via addItems with a new key).
 * N-10:
 *   D. takeaway edit: no Payment / Quick Pay buttons, an info line instead;
 *      dine_in still shows both buttons.
 *
 * Network/hooks are mocked; `t` returns the key.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { AxiosError } from 'axios';
import { toast } from 'sonner';
import { callToTakeawayRoute } from '../caller-id/orderRoute';

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}

interface MutationMock {
  mutateAsync: ReturnType<typeof vi.fn>;
  mutate: ReturnType<typeof vi.fn>;
  isPending: boolean;
}

const h = vi.hoisted(() => {
  const mutation = (): MutationMock => ({
    mutateAsync: vi.fn(),
    mutate: vi.fn(),
    isPending: false,
  });
  return {
    createOrder: mutation(),
    createTakeaway: mutation(),
    addItems: mutation(),
    updateItem: mutation(),
    updateNote: mutation(),
    setDiscount: mutation(),
    assignCustomer: mutation(),
    tables: [] as Array<Record<string, unknown>>,
    refetchTables: vi.fn(),
    ordersById: new Map<string, unknown>(),
    customersById: new Map<string, unknown>(),
  };
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn(), promise: vi.fn() },
}));
vi.mock('@tanstack/react-query', () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));
vi.mock('../../lib/socket', () => ({ useSocketEvent: () => undefined }));
vi.mock('../../hooks/useMediaQuery', () => ({ useMediaQuery: () => true }));
vi.mock('../../store/auth', () => ({
  useAuthStore: (sel: (st: { user: { role: string } }) => unknown) =>
    sel({ user: { role: 'cashier' } }),
}));
vi.mock('../tables/api', () => ({
  useTables: () => ({ data: h.tables, isPending: false, refetch: h.refetchTables }),
  useAreas: () => ({ data: [], isPending: false }),
}));
vi.mock('../customers/api/customers', () => ({
  useCustomer: (id: string | null) => ({
    data: id === null ? undefined : h.customersById.get(id),
  }),
}));
vi.mock('../admin/menu-categories/api', () => ({
  useCategoriesAdmin: () => ({ data: [] }),
}));
vi.mock('../admin/menu-products/api', () => ({
  useProductsAdmin: () => ({ data: [] }),
}));
vi.mock('../payment/api', () => ({
  usePrintBill: () => ({ isPending: false, mutateAsync: vi.fn() }),
  useSplitState: () => ({ data: undefined }),
}));
vi.mock('./api', () => ({
  useCreateOrder: () => h.createOrder,
  useCreateTakeawayOrder: () => h.createTakeaway,
  useAddOrderItems: () => h.addItems,
  useUpdateOrderItem: () => h.updateItem,
  useUpdateOrderNote: () => h.updateNote,
  useSetOrderDiscount: () => h.setDiscount,
  useAssignCustomer: () => h.assignCustomer,
  useOrderById: (id: string | null) => ({
    data: id === null ? undefined : h.ordersById.get(id),
    isPending: id !== null && !h.ordersById.has(id),
    isError: false,
    refetch: vi.fn(),
  }),
}));

// Child components: only what the save/payment contract needs is rendered.
const PRODUCTS = [
  { id: 'prod-p', name: 'P', priceCents: 1000, variants: [] },
  { id: 'prod-q', name: 'Q', priceCents: 2000, variants: [] },
];
vi.mock('./components/ProductCatalog', () => ({
  ProductCatalog: (p: { onAddProduct: (prod: unknown) => void }) => (
    <div>
      {PRODUCTS.map((prod) => (
        <button
          key={prod.id}
          type="button"
          data-testid={`add-${prod.id}`}
          onClick={() => p.onAddProduct(prod)}
        >
          {prod.id}
        </button>
      ))}
    </div>
  ),
}));
vi.mock('./components/AdisyonPanel', () => ({
  AdisyonPanel: (p: {
    actionsSlot: ReactNode;
    pendingItems: Array<{ rowId: string; productId: string }>;
    persistedItems: Array<{ id: string }>;
    onPersistedVoid?: (item: { id: string }) => void;
    onPersistedEdit?: (item: { id: string }) => void;
    onPendingIncrement: (rowId: string) => void;
    onPendingRemove: (rowId: string) => void;
    onTransferTable?: () => void;
    onMergeTable?: () => void;
    subtotalCents: number;
    totalCents: number;
    discount: unknown;
    discountAction?: ReactNode;
  }) => (
    <div>
      <div data-testid="discount-action">{p.discountAction}</div>
      <div data-testid="totals">{JSON.stringify([p.subtotalCents, p.discount, p.totalCents])}</div>
      <button type="button" data-testid="transfer" onClick={p.onTransferTable} />
      <button type="button" data-testid="merge" onClick={p.onMergeTable} />
      {p.persistedItems.map((it) => (
        <div key={it.id}>
          {p.onPersistedVoid && (
            <button type="button" data-testid={`void-${it.id}`} onClick={() => p.onPersistedVoid?.(it)} />
          )}
          {p.onPersistedEdit && (
            <button type="button" data-testid={`edit-${it.id}`} onClick={() => p.onPersistedEdit?.(it)} />
          )}
        </div>
      ))}
      <ul data-testid="pending">
        {p.pendingItems.map((it) => (
          <li key={it.rowId}>
            {it.productId}
            <button
              type="button"
              data-testid={`qty2-${it.productId}`}
              onClick={() => p.onPendingIncrement(it.rowId)}
            />
            <button
              type="button"
              data-testid={`remove-${it.productId}`}
              onClick={() => p.onPendingRemove(it.rowId)}
            />
          </li>
        ))}
      </ul>
      <div data-testid="actions">{p.actionsSlot}</div>
    </div>
  ),
}));
vi.mock('./components/PaymentMethodModal', () => ({
  PaymentMethodModal: (p: { open: boolean; onSelect: (m: 'cash' | 'card') => void }) =>
    p.open ? (
      <button type="button" data-testid="pm-cash" onClick={() => p.onSelect('cash')}>
        cash
      </button>
    ) : null,
}));
const Null = () => null;
vi.mock('./components/OrderScreenHeader', () => ({
  OrderScreenHeader: (p: { onBack: () => void; locked?: boolean; subtitleOverride?: string | null }) => (
    <button type="button" data-testid="back" data-locked={String(p.locked === true)} onClick={p.onBack}>
      {p.subtitleOverride}
    </button>
  ),
}));
vi.mock('./components/VoidItemConfirmDialog', () => ({
  VoidItemConfirmDialog: (p: { target: unknown; onConfirm: () => void }) =>
    p.target === null ? null : (
      <button type="button" data-testid="void-confirm" onClick={p.onConfirm} />
    ),
}));
vi.mock('./components/LeaveStagedConfirmDialog', () => ({
  LeaveStagedConfirmDialog: (p: { open: boolean }) =>
    p.open ? <div data-testid="leave-confirm" /> : null,
}));
vi.mock('./components/DiscountDialog', async (original) => ({
  ...(await original<object>()),
  // The window itself: DiscountDialog.test.tsx. Here only what it hands over.
  DiscountDialog: (p: { open: boolean; onChoose: (rule: unknown) => void }) =>
    p.open ? (
      <>
        <button type="button" data-testid="choose-20" onClick={() => p.onChoose({ type: 'percent', value: 20 })} />
        <button type="button" data-testid="choose-none" onClick={() => p.onChoose(null)} />
      </>
    ) : null,
}));
vi.mock('./components/ItemDetailModal', () => ({
  ItemDetailModal: (p: { item: unknown; onSave: (patch: { note: string }) => void }) =>
    p.item === null ? null : (
      <button type="button" data-testid="save-note" onClick={() => p.onSave({ note: 'n' })} />
    ),
}));
vi.mock('./components/MoveItemToTableModal', () => ({ MoveItemToTableModal: Null }));
vi.mock('./components/PrintTargetDialog', () => ({ PrintTargetDialog: Null }));
vi.mock('./components/OrderProductDetailModal', () => ({ OrderProductDetailModal: Null }));
vi.mock('./components/CustomerPickerModal', () => ({
  CustomerPickerModal: (p: { open: boolean; initialPhone: string | null }) =>
    p.open ? <div data-testid="customer-picker">{p.initialPhone}</div> : null,
}));
vi.mock('./components/OrderNoteModal', () => ({ OrderNoteModal: Null }));
vi.mock('../payment/components/QuickPaymentModal', () => ({ QuickPaymentModal: Null }));
vi.mock('../payment/components/DetailedPaymentModal', () => ({ DetailedPaymentModal: Null }));
vi.mock('../tables/components/MoveTableModal', () => ({
  MoveTableModal: (p: { open: boolean }) => (p.open ? <div data-testid="move-modal" /> : null),
}));
vi.mock('../tables/components/MergeTableModal', () => ({
  MergeTableModal: (p: { open: boolean }) => (p.open ? <div data-testid="merge-modal" /> : null),
}));

const { default: OrderScreenPage } = await import('./OrderScreenPage');

const TABLE_ID = 'table-1';
const CUSTOMER_ID = 'cust-1';

function table(activeOrderId: string | null): Record<string, unknown> {
  return {
    id: TABLE_ID,
    tenant_id: 'tenant-1',
    code: 'M1',
    capacity: 4,
    area_id: null,
    display_no: null,
    status: activeOrderId === null ? 'available' : 'occupied',
    deleted_at: null,
    created_at: '2026-12-15T10:00:00.000Z',
    updated_at: '2026-12-15T10:00:00.000Z',
    active_order_id: activeOrderId,
    active_order_total_cents: null,
    active_order_paid_total_cents: null,
    active_order_started_at: null,
    active_waiter_name: null,
  };
}

function persistedOrder(id: string, orderType: 'dine_in' | 'takeaway') {
  return {
    order: { id, order_type: orderType, total_cents: 1000, customer_id: null, note: null },
    items: [
      {
        id: `${id}-item-1`,
        order_id: id,
        product_id: 'prod-p',
        product_name: 'P',
        quantity: 1,
        unit_price_cents: 1000,
        total_cents: 1000,
        status: 'sent',
        is_comped: false,
        attributes: [],
      },
    ],
  };
}

function networkError(): AxiosError {
  return new AxiosError('Network Error', 'ERR_NETWORK');
}

let container: HTMLDivElement;
let root: Root;

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function mount(url: string, state?: unknown): Promise<void> {
  const { pathname, search } = new URL(url, 'http://localhost');
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={[{ pathname, search, state }]}>
        <Routes>
          <Route path="/tables/:tableId/order" element={<OrderScreenPage />} />
          <Route path="/orders/new" element={<OrderScreenPage />} />
          <Route path="/tables" element={<div data-testid="tables-page" />} />
        </Routes>
      </MemoryRouter>,
    );
  });
  await flush();
}

async function click(el: Element | null): Promise<void> {
  if (el === null) throw new Error('element not found');
  await act(async () => {
    (el as HTMLElement).click();
  });
  await flush();
}

function byTestId(id: string): Element | null {
  return container.querySelector(`[data-testid="${id}"]`);
}

function buttonWithText(text: string): HTMLButtonElement | null {
  return (
    Array.from(container.querySelectorAll('button')).find(
      (b) => (b.textContent ?? '').trim() === text,
    ) ?? null
  );
}

function pendingProductIds(): string[] {
  return Array.from(container.querySelectorAll('[data-testid="pending"] li')).map(
    (li) => li.textContent ?? '',
  );
}

interface SentItem {
  productId: string;
  quantity: number;
}
interface CreateCall {
  items: SentItem[];
  idempotencyKey: string;
}
interface AddCall {
  orderId: string;
  items: SentItem[];
  batchKey: string;
}

function createCall(i: number): CreateCall {
  return h.createOrder.mutateAsync.mock.calls[i]?.[0] as CreateCall;
}
function addCall(i: number): AddCall {
  return h.addItems.mutateAsync.mock.calls[i]?.[0] as AddCall;
}

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  for (const m of [h.createOrder, h.createTakeaway, h.addItems, h.updateItem, h.setDiscount]) {
    m.mutateAsync.mockReset();
  }
  h.refetchTables.mockReset();
  for (const fn of [toast.success, toast.error, toast.warning, toast.info]) vi.mocked(fn).mockReset();
  h.tables = [table(null)];
  h.ordersById.clear();
  h.customersById.clear();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('dine_in save (ADR-013 Amd7)', () => {
  it('A. create fails, refetch shows an open order → retry goes to addItems with the SAME key', async () => {
    h.refetchTables
      .mockResolvedValueOnce({ data: [table(null)] })
      .mockResolvedValueOnce({ data: [table('order-1')] });
    h.createOrder.mutateAsync.mockRejectedValueOnce(networkError());
    h.addItems.mutateAsync.mockResolvedValueOnce({ order: { id: 'order-1' }, items: [] });

    await mount(`/tables/${TABLE_ID}/order`);
    await click(byTestId('add-prod-p'));
    await click(buttonWithText('order.adisyon.save'));
    expect(h.createOrder.mutateAsync).toHaveBeenCalledTimes(1);

    await click(buttonWithText('order.adisyon.save'));
    expect(h.addItems.mutateAsync).toHaveBeenCalledTimes(1);
    expect(addCall(0).orderId).toBe('order-1');
    expect(addCall(0).batchKey).toBe(createCall(0).idempotencyKey);
  });

  it('B. failed save → line added → retry writes only the first lines; the new line stays and goes alone with a NEW key', async () => {
    h.refetchTables
      .mockResolvedValueOnce({ data: [table(null)] })
      .mockResolvedValueOnce({ data: [table(null)] })
      .mockResolvedValueOnce({ data: [table('order-1')] });
    h.createOrder.mutateAsync
      .mockRejectedValueOnce(networkError())
      .mockResolvedValueOnce({ order: { id: 'order-1' }, items: [] });
    h.addItems.mutateAsync.mockResolvedValueOnce({ order: { id: 'order-1' }, items: [] });

    await mount(`/tables/${TABLE_ID}/order`);
    await click(byTestId('add-prod-p'));
    await click(buttonWithText('order.adisyon.save')); // fails
    await click(byTestId('add-prod-q')); // added between failure and retry
    await click(buttonWithText('order.adisyon.save')); // retry

    expect(h.createOrder.mutateAsync).toHaveBeenCalledTimes(2);
    expect(createCall(1).idempotencyKey).toBe(createCall(0).idempotencyKey);
    expect(createCall(1).items.map((it) => it.productId)).toEqual(['prod-p']);
    // The new line was NOT silently dropped and the screen did not leave.
    expect(pendingProductIds()).toEqual(['prod-q']);
    expect(byTestId('tables-page')).toBeNull();

    await click(buttonWithText('order.adisyon.save')); // next save
    expect(h.addItems.mutateAsync).toHaveBeenCalledTimes(1);
    expect(addCall(0).items.map((it) => it.productId)).toEqual(['prod-q']);
    expect(addCall(0).batchKey).not.toBe(createCall(0).idempotencyKey);
    expect(byTestId('tables-page')).not.toBeNull();
  });
});

describe('takeaway create (ADR-013 Amd7 K4)', () => {
  it('C. retry carries the same idempotencyKey; after success the key is renewed', async () => {
    h.customersById.set(CUSTOMER_ID, {
      id: CUSTOMER_ID,
      fullName: 'Customer',
      phones: [],
    });
    h.createTakeaway.mutateAsync
      .mockRejectedValueOnce(networkError())
      .mockResolvedValueOnce({ id: 'tk-1' });
    h.addItems.mutateAsync.mockResolvedValueOnce({ order: { id: 'tk-1' }, items: [] });

    await mount(`/orders/new?type=takeaway&customerId=${CUSTOMER_ID}`);
    await click(byTestId('add-prod-p'));
    await click(buttonWithText('order.adisyon.save')); // opens payment method
    await click(byTestId('pm-cash')); // fails
    await click(byTestId('add-prod-q'));
    await click(byTestId('pm-cash')); // retry

    const calls = h.createTakeaway.mutateAsync.mock.calls.map(
      (c) => c[0] as { idempotencyKey?: string; items: SentItem[] },
    );
    expect(calls).toHaveLength(2);
    expect(typeof calls[0]?.idempotencyKey).toBe('string');
    expect(calls[1]?.idempotencyKey).toBe(calls[0]?.idempotencyKey);
    expect(calls[1]?.items.map((it) => it.productId)).toEqual(['prod-p']);
    expect(pendingProductIds()).toEqual(['prod-q']);

    // The leftover line goes to the created order with a NEW key.
    await click(buttonWithText('order.adisyon.save'));
    expect(h.addItems.mutateAsync).toHaveBeenCalledTimes(1);
    expect(addCall(0).orderId).toBe('tk-1');
    expect(addCall(0).items.map((it) => it.productId)).toEqual(['prod-q']);
    expect(addCall(0).batchKey).not.toBe(calls[0]?.idempotencyKey);
  });
});

describe('takeaway create: replaced cart after a lost response (ADR-013 Amd7 K5)', () => {
  it('re-sends the first attempt instead of opening a second order', async () => {
    h.customersById.set(CUSTOMER_ID, { id: CUSTOMER_ID, fullName: 'Customer', phones: [] });
    h.createTakeaway.mutateAsync
      .mockRejectedValueOnce(networkError())
      .mockResolvedValueOnce({ id: 'tk-1' });
    await mount(`/orders/new?type=takeaway&customerId=${CUSTOMER_ID}`);
    await click(byTestId('add-prod-p'));
    await click(buttonWithText('order.adisyon.save'));
    await click(byTestId('pm-cash')); // written on the server, response lost
    await click(byTestId('remove-prod-p'));
    await click(byTestId('add-prod-q'));
    await click(byTestId('pm-cash')); // retry with a completely new cart

    const calls = h.createTakeaway.mutateAsync.mock.calls.map(
      (c) => c[0] as { idempotencyKey?: string; items: SentItem[] },
    );
    expect(calls[1]?.idempotencyKey).toBe(calls[0]?.idempotencyKey);
    expect(calls[1]?.items.map((it) => it.productId)).toEqual(['prod-p']);
    expect(pendingProductIds()).toEqual(['prod-q']);
    expect(vi.mocked(toast.warning).mock.calls.map((c) => c[0])).toEqual([
      'order.adisyon.saveSuccessEditsLost',
    ]);
  });
});

describe('Caller ID "open order" prefill (audit N-131)', () => {
  it('unknown caller: picker opens prefilled from history state', async () => {
    const route = callToTakeawayRoute(null, '05551112233');
    await mount(route.to, route.state);
    expect(byTestId('customer-picker')?.textContent).toBe('05551112233');
  });

  it('known caller: picker stays closed', async () => {
    h.customersById.set(CUSTOMER_ID, { id: CUSTOMER_ID, fullName: 'Customer', phones: [] });
    const route = callToTakeawayRoute(CUSTOMER_ID, '05551112233');
    await mount(route.to, route.state);
    expect(byTestId('customer-picker')).toBeNull();
  });

  it('a phone in the URL is ignored', async () => {
    await mount('/orders/new?type=takeaway&phone=05551112233');
    expect(byTestId('customer-picker')).toBeNull();
  });
});

describe('an order of a delivery platform (ADR-067 Amd8)', () => {
  const open = async (channel: string | null): Promise<void> => {
    const base = persistedOrder('tk-p', 'takeaway');
    h.ordersById.set('tk-p', {
      ...base,
      order: { ...base.order, channel, discount_type: null, discount_value: null, discount_cents: 0 },
    });
    await mount('/orders/new?type=takeaway&orderId=tk-p');
  };

  it('says from the start that it cannot be changed, and offers no way to try', async () => {
    await open('trendyol_go');
    expect(byTestId('add-prod-p')).toBeNull();
    expect(byTestId('void-tk-p-item-1')).toBeNull();
    expect(byTestId('edit-tk-p-item-1')).toBeNull();
    expect(byTestId('discount-action')?.textContent).toBe('');
    expect(container.textContent).toContain('order.platformLock.title');
    expect(container.textContent).toContain('order.platformLock.body');
    expect(byTestId('back')?.getAttribute('data-locked')).toBe('true');
    expect(byTestId('back')?.textContent).toBe('platformOrders.platform.trendyol_go');
  });

  it('offers no products before it knows whose package it is', async () => {
    await mount('/orders/new?type=takeaway&orderId=tk-late');
    expect(byTestId('add-prod-p')).toBeNull();
  });

  it('names the very order', async () => {
    const base = persistedOrder('tk-p', 'takeaway');
    h.ordersById.set('tk-p', { ...base, order: { ...base.order, channel: 'trendyol_go', platform_label: 'Trendyol Go 101' } });
    await mount('/orders/new?type=takeaway&orderId=tk-p');
    expect(byTestId('back')?.textContent).toBe('Trendyol Go 101');
  });

  it('our own package stays as it was', async () => {
    await open(null);
    expect(byTestId('add-prod-p')).not.toBeNull();
    expect(byTestId('void-tk-p-item-1')).not.toBeNull();
    expect(byTestId('edit-tk-p-item-1')).not.toBeNull();
    expect(byTestId('discount-action')?.textContent).not.toBe('');
    expect(container.textContent).not.toContain('order.platformLock.title');
    expect(byTestId('back')?.getAttribute('data-locked')).toBe('false');
  });
});

describe('takeaway edit: exactly one packing receipt (audit N-83)', () => {
  function twoItemTakeaway(): void {
    const base = persistedOrder('tk-9', 'takeaway');
    h.ordersById.set('tk-9', {
      ...base,
      items: [base.items[0]!, { ...base.items[0]!, id: 'tk-9-item-2' }],
    });
    h.updateItem.mutateAsync.mockResolvedValue({ order: { id: 'tk-9', status: 'open' } });
    h.addItems.mutateAsync.mockResolvedValue({ order: { id: 'tk-9' }, items: [] });
  }

  /** Request order across both mutations, with who prints. */
  function trackRequests(): string[] {
    const log: string[] = [];
    h.updateItem.mutateAsync.mockImplementation(
      async (c: { itemId: string; patch: { status?: string; printPacking: boolean } }) => {
        log.push(
          `${c.patch.status === 'cancelled' ? 'void' : 'note'}${c.patch.printPacking ? '+print' : ''}`,
        );
        return { order: { id: 'tk-9', status: 'open' } };
      },
    );
    h.addItems.mutateAsync.mockImplementation(async (c: { printPacking: boolean }) => {
      log.push(`add${c.printPacking ? '+print' : ''}`);
      return { order: { id: 'tk-9' }, items: [] };
    });
    return log;
  }

  it('void + note + new item: the printing void goes last', async () => {
    twoItemTakeaway();
    const log = trackRequests();
    await mount('/orders/new?type=takeaway&orderId=tk-9');
    await click(byTestId('add-prod-q'));
    await click(byTestId('void-tk-9-item-1'));
    await click(byTestId('void-confirm'));
    await click(byTestId('edit-tk-9-item-2'));
    await click(byTestId('save-note'));
    await click(buttonWithText('order.adisyon.save'));
    expect(log).toEqual(['note', 'add', 'void+print']);
  });

  it('new item + note edit only: the note is written first, add-items prints', async () => {
    twoItemTakeaway();
    const log = trackRequests();
    await mount('/orders/new?type=takeaway&orderId=tk-9');
    await click(byTestId('add-prod-q'));
    await click(byTestId('edit-tk-9-item-2'));
    await click(byTestId('save-note'));
    await click(buttonWithText('order.adisyon.save'));
    expect(log).toEqual(['note', 'add+print']);
  });

  it('dine-in keeps new items first (order total must not drop below paid)', async () => {
    h.tables = [table('ord-1')];
    h.refetchTables.mockResolvedValue({ data: h.tables });
    h.ordersById.set('ord-1', persistedOrder('ord-1', 'dine_in'));
    const log = trackRequests();
    await mount(`/tables/${TABLE_ID}/order`);
    await click(byTestId('add-prod-q'));
    await click(byTestId('edit-ord-1-item-1'));
    await click(byTestId('save-note'));
    await click(buttonWithText('order.adisyon.save'));
    expect(log.map((x) => x.replace('+print', ''))).toEqual(['add', 'note']);
  });
});

describe('payment actions (ADR-017 Amd4 K4)', () => {
  it('D1. takeaway edit: no Payment / Quick Pay, info line shown instead', async () => {
    h.ordersById.set('tk-9', persistedOrder('tk-9', 'takeaway'));
    await mount('/orders/new?type=takeaway&orderId=tk-9');
    const actions = byTestId('actions');
    expect(actions?.textContent).toContain('order.adisyon.takeawayPaysOnDelivery');
    expect(buttonWithText('order.adisyon.payment')).toBeNull();
    expect(buttonWithText('order.adisyon.quickPay')).toBeNull();
  });

  it('D2. dine_in with a saved order still shows Payment and Quick Pay', async () => {
    h.tables = [table('order-7')];
    h.ordersById.set('order-7', persistedOrder('order-7', 'dine_in'));
    await mount(`/tables/${TABLE_ID}/order`);
    expect(buttonWithText('order.adisyon.payment')).not.toBeNull();
    expect(buttonWithText('order.adisyon.quickPay')).not.toBeNull();
    expect(byTestId('actions')?.textContent).not.toContain(
      'order.adisyon.takeawayPaysOnDelivery',
    );
  });
});

describe('no silent loss on save (audit N-32, N-36; ADR-013 Amd7 K5)', () => {
  function openTable(): void {
    h.tables = [table('ord-1')];
    h.refetchTables.mockResolvedValue({ data: h.tables });
    h.ordersById.set('ord-1', persistedOrder('ord-1', 'dine_in'));
  }

  it('a line edited after a failed save: sent once as it was, the user is told, the screen stays', async () => {
    h.refetchTables.mockResolvedValue({ data: [table(null)] });
    h.createOrder.mutateAsync
      .mockRejectedValueOnce(networkError())
      .mockResolvedValueOnce({ order: { id: 'order-1' }, items: [] });
    await mount(`/tables/${TABLE_ID}/order`);
    await click(byTestId('add-prod-p'));
    await click(buttonWithText('order.adisyon.save')); // fails
    await click(byTestId('qty2-prod-p')); // edited between failure and retry
    await click(buttonWithText('order.adisyon.save')); // retry

    expect(createCall(1).items.map((it) => it.quantity)).toEqual([1]);
    expect(vi.mocked(toast.success).mock.calls.map((c) => c[0])).not.toContain(
      'order.adisyon.saveSuccess',
    );
    expect(vi.mocked(toast.warning).mock.calls.map((c) => c[0])).toEqual(['order.adisyon.saveSuccessEditsLost']);
    expect(byTestId('tables-page')).toBeNull();
  });

  it('edited line + a failing item patch: the lost edit is still reported', async () => {
    openTable();
    h.addItems.mutateAsync
      .mockRejectedValueOnce(networkError())
      .mockResolvedValueOnce({ order: { id: 'ord-1' }, items: [] });
    h.updateItem.mutateAsync.mockRejectedValue(networkError());
    await mount(`/tables/${TABLE_ID}/order`);
    await click(byTestId('add-prod-q'));
    await click(byTestId('edit-ord-1-item-1'));
    await click(byTestId('save-note'));
    await click(buttonWithText('order.adisyon.save')); // addItems fails
    await click(byTestId('qty2-prod-q'));
    await click(buttonWithText('order.adisyon.save')); // items written, patch fails

    expect(h.updateItem.mutateAsync).toHaveBeenCalled();
    expect(vi.mocked(toast.warning).mock.calls.map((c) => c[0])).toEqual([
      'order.adisyon.saveSuccessEditsLost',
    ]);
    expect(byTestId('tables-page')).toBeNull();
  });

  it.each([
    ['closed', null],
    ['replaced by another order', 'ord-2'],
  ])('order %s while an item was being edited: nothing is written, an error is shown', async (_, active) => {
    openTable();
    h.refetchTables.mockResolvedValue({ data: [table(active)] });
    await mount(`/tables/${TABLE_ID}/order`);
    await click(byTestId('edit-ord-1-item-1'));
    await click(byTestId('save-note'));
    await click(byTestId('add-prod-q'));
    await click(buttonWithText('order.adisyon.save'));

    expect(h.updateItem.mutateAsync).not.toHaveBeenCalled();
    expect(h.addItems.mutateAsync).not.toHaveBeenCalled();
    expect(h.createOrder.mutateAsync).not.toHaveBeenCalled();
    expect(vi.mocked(toast.success).mock.calls.map((c) => c[0])).not.toContain(
      'order.adisyon.saveSuccess',
    );
    expect(vi.mocked(toast.error).mock.calls.map((c) => c[0])).toEqual(['order.adisyon.orderClosedMeanwhile']);
    expect(pendingProductIds()).toEqual(['prod-q']);

    // Not stuck: the new item can still be saved on the next attempt.
    h.createOrder.mutateAsync.mockResolvedValue({ order: { id: 'ord-3' }, items: [] });
    h.addItems.mutateAsync.mockResolvedValue({ order: { id: 'ord-2' }, items: [] });
    await click(buttonWithText('order.adisyon.save'));
    expect(byTestId('tables-page')).not.toBeNull();
  });

  it('the screen already noticed the order is gone before Save: still no false success', async () => {
    openTable();
    await mount(`/tables/${TABLE_ID}/order`);
    await click(byTestId('edit-ord-1-item-1'));
    h.tables = [table(null)]; // realtime refresh between edit and Save
    h.refetchTables.mockResolvedValue({ data: h.tables });
    await click(byTestId('save-note'));
    await click(buttonWithText('order.adisyon.save'));

    expect(vi.mocked(toast.success).mock.calls.map((c) => c[0])).not.toContain(
      'order.adisyon.saveSuccess',
    );
    expect(vi.mocked(toast.error).mock.calls.map((c) => c[0])).toEqual(['order.adisyon.orderClosedMeanwhile']);
  });

  it.each(['transfer', 'merge'])('%s is refused while changes are unsaved', async (action) => {
    openTable();
    await mount(`/tables/${TABLE_ID}/order`);
    const modal = action === 'transfer' ? 'move-modal' : 'merge-modal';
    await click(byTestId('add-prod-q'));
    await click(byTestId(action));
    expect(byTestId(modal)).toBeNull();
    expect(vi.mocked(toast.info).mock.calls.map((c) => c[0])).toEqual(['order.adisyon.saveBeforeMove']);
  });

  it('transfer opens when nothing is unsaved', async () => {
    openTable();
    await mount(`/tables/${TABLE_ID}/order`);
    await click(byTestId('transfer'));
    expect(byTestId('move-modal')).not.toBeNull();
  });
});

// ADR-064 K2 — before saving, the screen shows what the server will write.
describe('discounted bill', () => {
  it('a new item is discounted in the preview too; saved numbers come from the server', async () => {
    const saved = persistedOrder('order-1', 'dine_in');
    Object.assign(saved.order, {
      total_cents: 900,
      discount_type: 'percent',
      discount_value: 10,
      discount_cents: 100,
    });
    h.ordersById.set('order-1', saved);
    h.tables = [table('order-1')];
    await mount(`/tables/${TABLE_ID}/order`);
    const totals = (): unknown => JSON.parse(byTestId('totals')!.textContent!);
    const button = (): HTMLButtonElement => byTestId('discount-action')!.querySelector('button')!;
    expect(totals()).toEqual([1000, { cents: 100, percent: 10 }, 900]);
    expect(button().disabled).toBe(false);
    await click(byTestId('add-prod-q'));
    expect(totals()).toEqual([3000, { cents: 300, percent: 10 }, 2700]);
    // Like paying: closed until the new item is saved (ADR-064 K9).
    expect(button().disabled).toBe(true);
    expect(button().title).toBe('order.discount.saveFirst');
  });
});

describe('a discount waits for "Kaydet" (ADR-064 Amd 1)', () => {
  const TWENTY = { type: 'percent', value: 20 };
  const totals = (): unknown => JSON.parse(byTestId('totals')!.textContent!);
  const line = (): string => byTestId('discount-action')!.textContent!;
  const discountButton = (text: string): HTMLButtonElement | null =>
    [...byTestId('discount-action')!.querySelectorAll('button')].find((b) => b.textContent === text) ??
    null;
  const saveButton = (): HTMLButtonElement | null => buttonWithText('order.adisyon.save');

  /** 1000 kuruş, with 10% already on it when asked. */
  function bill(orderType: 'dine_in' | 'takeaway', withTen = false): string {
    const id = orderType === 'dine_in' ? 'ord-1' : 'tk-9';
    const saved = persistedOrder(id, orderType);
    Object.assign(
      saved.order,
      withTen
        ? { total_cents: 900, discount_type: 'percent', discount_value: 10, discount_cents: 100 }
        : { discount_type: null, discount_value: null, discount_cents: 0 },
    );
    h.ordersById.set(id, saved);
    if (orderType === 'dine_in') {
      h.tables = [table(id)];
      h.refetchTables.mockResolvedValue({ data: h.tables });
      return `/tables/${TABLE_ID}/order`;
    }
    return `/orders/new?type=takeaway&orderId=${id}`;
  }

  async function choose(which: 'choose-20' | 'choose-none', open = 'order.discount.give'): Promise<void> {
    await click(discountButton(open));
    await click(byTestId(which));
  }

  /** Request order over all mutations, with who prints. */
  function track(): string[] {
    const log: string[] = [];
    const mark = (name: string, prints: boolean): number => log.push(name + (prints ? '+print' : ''));
    h.setDiscount.mutateAsync.mockImplementation(async (x: { printPacking: boolean }) => {
      mark('discount', x.printPacking);
    });
    h.addItems.mutateAsync.mockImplementation(async (x: { printPacking?: boolean }) => {
      mark('add', x.printPacking === true);
      return { order: { id: 'x' }, items: [] };
    });
    h.updateItem.mutateAsync.mockImplementation(
      async (x: { patch: { status?: string; printPacking: boolean } }) => {
        mark(x.patch.status === 'cancelled' ? 'void' : 'note', x.patch.printPacking);
        return { order: { id: 'x', status: 'open' } };
      },
    );
    return log;
  }

  const refused = (status: number, code: string): AxiosError =>
    new AxiosError('x', undefined, undefined, undefined, {
      status,
      data: { error: { code } },
    } as never);

  it('choosing writes nothing: new total, a mark, and Kaydet in place of the payment buttons', async () => {
    await mount(bill('dine_in'));
    expect(saveButton()).toBeNull();
    await choose('choose-20');
    expect(h.setDiscount.mutateAsync).not.toHaveBeenCalled();
    expect(totals()).toEqual([1000, { cents: 200, percent: 20 }, 800]);
    expect(line()).toContain('order.adisyon.pendingBadge');
    expect(saveButton()).not.toBeNull();
    expect(buttonWithText('order.adisyon.payment')).toBeNull();
    expect(buttonWithText('order.adisyon.quickPay')).toBeNull();
  });

  it('Kaydet writes it once, against the saved total, and closes the screen', async () => {
    const url = bill('dine_in');
    track();
    await mount(url);
    await choose('choose-20');
    await click(saveButton());
    expect(h.setDiscount.mutateAsync).toHaveBeenCalledExactlyOnceWith({
      orderId: 'ord-1',
      discount: TWENTY,
      expectedTotalCents: 1000,
      printPacking: true,
    });
    expect(h.addItems.mutateAsync).not.toHaveBeenCalled();
    expect(byTestId('tables-page')).not.toBeNull();
  });

  it('Geri Al: back to the saved bill, nothing to save', async () => {
    await mount(bill('dine_in', true));
    await choose('choose-20', 'order.discount.change');
    expect(totals()).toEqual([1000, { cents: 200, percent: 20 }, 800]);
    await click(discountButton('order.discount.undo'));
    expect(totals()).toEqual([1000, { cents: 100, percent: 10 }, 900]);
    expect(saveButton()).toBeNull();
  });

  it('removing waits as well, and is said in words', async () => {
    const url = bill('dine_in', true);
    track();
    await mount(url);
    await choose('choose-none', 'order.discount.change');
    expect(totals()).toEqual([1000, null, 1000]);
    expect(line()).toContain('order.discount.willBeRemoved');
    await click(saveButton());
    expect(h.setDiscount.mutateAsync.mock.calls[0]![0]).toMatchObject({
      discount: null,
      expectedTotalCents: 900,
    });
  });

  it('leaving the screen asks first', async () => {
    await mount(bill('dine_in'));
    await choose('choose-20');
    await click(byTestId('back'));
    expect(byTestId('leave-confirm')).not.toBeNull();
    expect(byTestId('tables-page')).toBeNull();
  });

  it('with products added after it: the discount goes first, then the products', async () => {
    const url = bill('dine_in');
    const log = track();
    await mount(url);
    await choose('choose-20');
    await click(byTestId('add-prod-q'));
    expect(totals()).toEqual([3000, { cents: 600, percent: 20 }, 2400]);
    // The window is closed for unsaved products; the way back is not.
    expect(discountButton('order.discount.change')!.disabled).toBe(true);
    expect(discountButton('order.discount.undo')!.disabled).toBe(false);
    await click(saveButton());
    expect(log.map((x) => x.replace('+print', ''))).toEqual(['discount', 'add']);
    expect(h.setDiscount.mutateAsync.mock.calls[0]![0]).toMatchObject({ expectedTotalCents: 1000 });
  });

  it('refused: said, nothing else is sent, the choice is dropped and the products stay', async () => {
    const url = bill('dine_in');
    track();
    h.setDiscount.mutateAsync.mockRejectedValue(refused(409, 'ORDER_HAS_PAYMENTS'));
    await mount(url);
    await choose('choose-20');
    await click(byTestId('add-prod-q'));
    await click(saveButton());
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(
      'order.discount.errors.ORDER_HAS_PAYMENTS order.discount.productsNotSaved',
      expect.anything(),
    );
    expect(h.addItems.mutateAsync).not.toHaveBeenCalled();
    expect(line()).not.toContain('order.adisyon.pendingBadge');
    expect(pendingProductIds()).toHaveLength(1);
    expect(byTestId('tables-page')).toBeNull();
  });

  it.each([
    ['the bill had changed', refused(409, 'ORDER_TOTAL_CHANGED')],
    ['the answer was lost', networkError()],
  ])('%s: the choice stays for the next Kaydet', async (_name, error) => {
    const url = bill('dine_in');
    track();
    h.setDiscount.mutateAsync.mockRejectedValueOnce(error);
    await mount(url);
    await choose('choose-20');
    await click(saveButton());
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(vi.mocked(toast.error).mock.calls[0]![0]).not.toContain('productsNotSaved');
    expect(line()).toContain('order.adisyon.pendingBadge');
    await click(saveButton());
    expect(h.setDiscount.mutateAsync).toHaveBeenCalledTimes(2);
    expect(byTestId('tables-page')).not.toBeNull();
  });

  it('the answer was lost but it was written: gone once the bill is read again, for good', async () => {
    const url = bill('dine_in');
    h.setDiscount.mutateAsync.mockRejectedValueOnce(networkError());
    await mount(url);
    await choose('choose-20');
    await click(saveButton());
    const reread = async (over: object): Promise<void> => {
      const saved = persistedOrder('ord-1', 'dine_in');
      Object.assign(saved.order, over);
      h.ordersById.set('ord-1', saved);
      await click(byTestId('add-prod-q')); // any render reads it
    };
    await reread({ total_cents: 800, discount_type: 'percent', discount_value: 20, discount_cents: 200 });
    expect(line()).not.toContain('order.adisyon.pendingBadge');
    // Somebody removes it later: the old choice must not come back.
    await reread({ total_cents: 1000, discount_type: null, discount_value: null, discount_cents: 0 });
    expect(line()).not.toContain('order.adisyon.pendingBadge');
  });

  it('another bill on the same table does not inherit it', async () => {
    await mount(bill('dine_in'));
    await choose('choose-20');
    h.tables = [table('ord-2')];
    h.ordersById.set('ord-2', persistedOrder('ord-2', 'dine_in'));
    await click(byTestId('add-prod-q')); // any render reads it
    expect(line()).not.toContain('order.adisyon.pendingBadge');
    // Nor does it come back with the first one.
    h.tables = [table('ord-1')];
    await click(byTestId('add-prod-q'));
    expect(line()).not.toContain('order.adisyon.pendingBadge');
  });

  it('while Kaydet runs the discount cannot be changed or taken back', async () => {
    const url = bill('dine_in');
    let answer = (): void => undefined;
    h.setDiscount.mutateAsync.mockReturnValue(new Promise<void>((resolve) => (answer = resolve)));
    await mount(url);
    await choose('choose-20');
    await click(saveButton());
    expect(discountButton('order.discount.change')!.disabled).toBe(true);
    expect(discountButton('order.discount.undo')!.disabled).toBe(true);
    answer();
    await flush();
    expect(byTestId('tables-page')).not.toBeNull();
  });

  it('after a failed Kaydet they open again', async () => {
    const url = bill('dine_in');
    h.setDiscount.mutateAsync.mockRejectedValue(networkError());
    await mount(url);
    await choose('choose-20');
    await click(saveButton());
    expect(discountButton('order.discount.undo')!.disabled).toBe(false);
  });

  it('Geri Al keeps the keyboard on the line', async () => {
    await mount(bill('dine_in'));
    await choose('choose-20');
    await click(discountButton('order.discount.undo'));
    expect(document.activeElement).toBe(discountButton('order.discount.give'));
  });

  it('a package: the discount is in, the products fail → says that the receipt may be missing', async () => {
    const url = bill('takeaway');
    track();
    h.addItems.mutateAsync.mockRejectedValue(networkError());
    await mount(url);
    await choose('choose-20');
    await click(byTestId('add-prod-q'));
    await click(saveButton());
    expect(vi.mocked(toast.error).mock.calls[0]![0]).toContain('order.discount.receiptUnsure');
    expect(byTestId('tables-page')).toBeNull();
  });

  describe('a package gets one receipt, printed by the last request', () => {
    it.each<[string, Array<'add' | 'void' | 'note'>, string[]]>([
      ['only the discount', [], ['discount+print']],
      ['+ new product', ['add'], ['discount', 'add+print']],
      ['+ void', ['void'], ['discount', 'void+print']],
      ['+ note', ['note'], ['note', 'discount+print']],
      ['+ note + new product', ['note', 'add'], ['discount', 'note', 'add+print']],
    ])('%s', async (_name, steps, expected) => {
      const url = bill('takeaway');
      const order = h.ordersById.get('tk-9') as ReturnType<typeof persistedOrder>;
      order.items.push({ ...order.items[0]!, id: 'tk-9-item-2' });
      Object.assign(order.order, { total_cents: 2000 });
      const log = track();
      await mount(url);
      await choose('choose-20');
      for (const step of steps) {
        if (step === 'add') await click(byTestId('add-prod-q'));
        if (step === 'void') {
          await click(byTestId('void-tk-9-item-1'));
          await click(byTestId('void-confirm'));
        }
        if (step === 'note') {
          await click(byTestId('edit-tk-9-item-2'));
          await click(byTestId('save-note'));
        }
      }
      await click(saveButton());
      expect(log).toEqual(expected);
      expect(byTestId('tables-page')).not.toBeNull();
    });
  });
});
