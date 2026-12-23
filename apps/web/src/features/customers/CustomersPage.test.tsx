/**
 * @vitest-environment jsdom
 *
 * Audit N-31 (F8-01) — "Tümünü seç" while a search is active selected EVERY
 * customer of the business (`/customers/ids`), not the visible results. The
 * bulk delete that follows is irreversible (phones and addresses are removed),
 * so a search showing 3 people could wipe the whole address book.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';

function customer(n: number) {
  return {
    id: `c${n}`,
    fullName: `Müşteri ${n}`,
    phones: [{ normalizedPhone: `53200000${String(n).padStart(2, '0')}`, isPrimary: true }],
    totalOrders: 0,
    isBlacklisted: false,
  };
}
const ALL = [1, 2, 3, 4, 5].map(customer);
const SEARCH_HITS = ALL.slice(0, 3);
const LIST = { customers: ALL, total: ALL.length };
const SEARCH = { customers: SEARCH_HITS };
const list = { current: LIST };
const fetchAllCustomerIds = vi.fn(async () => ALL.map((c) => c.id));
const mutation = { mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false };

vi.mock('./api/customers', () => ({
  fetchAllCustomerIds: () => fetchAllCustomerIds(),
  useCustomerList: () => ({ data: list.current, isLoading: false, isError: false, errorUpdatedAt: 0 }),
  useSearchCustomers: (q: string) =>
    q.trim().length > 0
      ? { data: SEARCH, isLoading: false, isError: false }
      : { data: undefined, isLoading: false, isError: false },
  useExportCustomers: () => mutation,
  useCreateCustomer: () => mutation,
  useUpdateCustomer: () => mutation,
  useBulkDelete: () => mutation,
}));
vi.mock('../../components/layout/AppShell', () => ({
  AppShell: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('./components/NewCustomerDrawer', () => ({ NewCustomerDrawer: () => null }));
vi.mock('./components/ImportDrawer', () => ({ ImportDrawer: () => null }));
vi.mock('./components/EditCustomerNameDialog', () => ({ EditCustomerNameDialog: () => null }));

const i18n = (await import('../../i18n/init')).default;
const CustomersPage = (await import('./CustomersPage')).default;

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.useFakeTimers();
  fetchAllCustomerIds.mockClear();
  list.current = LIST;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

function render(): void {
  act(() => {
    root.render(
      <MemoryRouter>
        <CustomersPage />
      </MemoryRouter>,
    );
  });
}

function typeSearch(value: string): void {
  const input = container.querySelector<HTMLInputElement>(
    `input[aria-label="${i18n.t('customers.searchPlaceholder')}"]`,
  )!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  act(() => {
    vi.advanceTimersByTime(350); // search debounce (300 ms)
  });
}

function selectAllBox(): HTMLInputElement {
  return container.querySelector<HTMLInputElement>(
    `input[type="checkbox"][aria-label="${i18n.t('customers.selectAll')}"]`,
  )!;
}

// Audit N-130 — rows already on screen kept the old name after a refetch.
it('shows the new name of a row that is already listed', () => {
  render();
  expect(container.textContent).toContain(ALL[0]!.fullName);
  list.current = {
    ...LIST,
    customers: ALL.map((c, i) => (i === 0 ? { ...c, fullName: 'Yeni İsim' } : c)),
  };
  render();
  expect(container.textContent).toContain('Yeni İsim');
  expect(container.textContent).not.toContain(ALL[0]!.fullName);
});

describe('CustomersPage — select all', () => {
  it('selects only the visible search results while a search is active', async () => {
    render();
    typeSearch('Müşteri');

    await act(async () => {
      selectAllBox().click();
    });

    expect(fetchAllCustomerIds).not.toHaveBeenCalled();
    expect(container.textContent).toContain(i18n.t('customers.selectedCount', { count: 3 }));
  });

  it('clears the selection when the search changes', () => {
    render();
    const box = container.querySelector<HTMLInputElement>(
      `input[type="checkbox"][aria-label="${i18n.t('customers.selectCustomer', { name: ALL[4]!.fullName })}"]`,
    )!;
    act(() => box.click());
    expect(container.textContent).toContain(i18n.t('customers.selectedCount', { count: 1 }));

    // The 5th customer is not among the search hits: keeping it selected would let
    // the delete hit a row the user can no longer see.
    typeSearch('Müşteri');

    expect(container.textContent).not.toContain(i18n.t('customers.selectedCount', { count: 1 }));
  });

  it('still selects every customer of the business when no search is active', async () => {
    render();

    await act(async () => {
      selectAllBox().click();
    });

    expect(fetchAllCustomerIds).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain(i18n.t('customers.selectedCount', { count: 5 }));
  });
});
