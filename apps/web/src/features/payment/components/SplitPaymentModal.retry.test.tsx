/**
 * @vitest-environment jsdom
 *
 * Audit N-02 — "pay for this person" is retried with the SAME idempotency key
 * after a lost response; changing what is paid starts a new attempt.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { AxiosError } from 'axios';

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}

const h = vi.hoisted(() => ({ pay: vi.fn(), refetch: vi.fn() }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, o?: Record<string, unknown>) =>
      o === undefined ? key : `${key}:${JSON.stringify(o)}`,
  }),
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock('../../../store/auth', () => ({
  useAuthStore: (sel: (s: { user: { role: string } }) => unknown) =>
    sel({ user: { role: 'cashier' } }),
}));
vi.mock('./VoidPaymentDialog', () => ({ VoidPaymentDialog: () => null }));
const makeSplitData = () => ({
  items: [
    {
      id: 'item-1',
      product_name: 'Pide',
      variant_name_snapshot: null,
      quantity: 3,
      paid_quantity: 0,
      remaining_quantity: 3,
      unit_price_cents: 1000,
      total_cents: 3000,
      is_comped: false,
      status: 'sent',
    },
  ],
  allocations: [],
  totals: {
    order_total_cents: 3000,
    paid_total_cents: 0,
    remaining_total_cents: 3000,
    has_unallocated_payments: false,
  },
});
let splitData = makeSplitData();
vi.mock('../api', () => ({
  useSplitState: () => ({ data: splitData, isLoading: false, refetch: h.refetch }),
  usePaymentsForOrder: () => ({ data: [] }),
  useCreatePayment: () => ({ mutateAsync: h.pay, isPending: false }),
}));

const { SplitPaymentModal } = await import('./SplitPaymentModal');

let root: Root;
let container: HTMLDivElement;

beforeEach(async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  splitData = makeSplitData();
  h.pay.mockReset();
  h.refetch.mockReset();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <SplitPaymentModal open onOpenChange={() => undefined} tableCode="M1" orderId="order-1" />,
    );
  });
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function click(match: (b: HTMLButtonElement) => boolean): Promise<void> {
  const button = Array.from(document.querySelectorAll('button')).find(match);
  if (button === undefined) {
    throw new Error(
      `no button in: ${Array.from(document.querySelectorAll('button'))
        .map((b) => `${b.textContent ?? ''}|${b.getAttribute('aria-label') ?? ''}`)
        .join(' ; ')}`,
    );
  }
  await act(async () => {
    button.click();
  });
}
const addItem = (): Promise<void> =>
  click((b) => (b.getAttribute('aria-label') ?? '').startsWith('payment.split.addOne'));
const payNow = (): Promise<void> =>
  click((b) => (b.textContent ?? '').includes('payment.split.commitPayer'));
const key = (i: number): string =>
  (h.pay.mock.calls[i]![0] as { idempotencyKey: string }).idempotencyKey;

it('re-sends the same key after a lost response, a new one when the items change', async () => {
  h.pay.mockRejectedValue(new AxiosError('Network Error', 'ERR_NETWORK'));
  await addItem();
  await payNow();
  await payNow();
  expect(key(1)).toBe(key(0));
  expect(h.refetch).toHaveBeenCalledTimes(2);

  await addItem();
  await payNow();
  expect(key(2)).not.toBe(key(0));
});

// Audit N-125 — two collections shared one busy flag; the first to finish
// unlocked the dialog while the second was still on its way.
it('takes one collection at a time', async () => {
  let finish: (v: unknown) => void = () => undefined;
  h.pay.mockReturnValue(new Promise((resolve) => (finish = resolve)));
  await addItem();
  const commit = Array.from(document.querySelectorAll('button')).find((b) =>
    (b.textContent ?? '').includes('payment.split.commitPayer'),
  )!;
  await act(async () => {
    commit.click();
    commit.click();
  });
  expect(h.pay).toHaveBeenCalledTimes(1);
  await act(async () => finish({ payment: {}, replay: false }));
});

// Audit N-81 — the server closes only on an exact match.
it('still lets the cashier collect a balance of 2 kuruş', async () => {
  splitData.items[0]!.unit_price_cents = 1;
  splitData.totals.paid_total_cents = 2998;
  splitData.totals.remaining_total_cents = 2;
  await act(async () => {
    root.render(
      <SplitPaymentModal open onOpenChange={() => undefined} tableCode="M1" orderId="order-2" />,
    );
  });
  h.pay.mockResolvedValue({ payment: {}, replay: false });
  await addItem();
  await payNow();
  expect(h.pay).toHaveBeenCalledTimes(1);
});
