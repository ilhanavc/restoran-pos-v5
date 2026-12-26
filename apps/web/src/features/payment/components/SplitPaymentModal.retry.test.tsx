/**
 * @vitest-environment jsdom
 *
 * Audit N-02 — "pay for this person" is retried with the SAME idempotency key
 * after a lost response; changing what is paid starts a new attempt.
 * ADR-064 K4 — on a discounted bill the amount is frozen together with the key.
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
  order: { id: 'order-1', status: 'open', table_id: 't', total_cents: 3000, discount_cents: 0 },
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
    items_remaining_gross_cents: 3000,
    items_remaining_net_cents: 3000,
    has_unallocated_payments: false,
  },
});
let splitData = makeSplitData();
let payments: Array<Record<string, unknown>> = [];
vi.mock('../api', () => ({
  useSplitState: () => ({ data: splitData, isLoading: false, refetch: h.refetch }),
  usePaymentsForOrder: () => ({ data: payments }),
  useCreatePayment: () => ({ mutateAsync: h.pay, isPending: false }),
}));

const { SplitPaymentModal } = await import('./SplitPaymentModal');

let root: Root;
let container: HTMLDivElement;

beforeEach(async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  splitData = makeSplitData();
  payments = [];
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
  expect(h.refetch).toHaveBeenCalledTimes(3); // on opening and after each lost answer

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

/** 3 × 33,33 with 10 percent off: one of them costs 30,00, not 33,33. */
const DISCOUNTED = {
  order: { discount_cents: 1000, total_cents: 8999 },
  unit: 3333,
  open: { gross: 9999, net: 8999 },
};
async function renderDiscounted(open = DISCOUNTED.open): Promise<void> {
  Object.assign(splitData.order, DISCOUNTED.order);
  splitData.items[0]!.unit_price_cents = DISCOUNTED.unit;
  Object.assign(splitData.totals, {
    order_total_cents: 8999,
    remaining_total_cents: open.net,
    items_remaining_gross_cents: open.gross,
    items_remaining_net_cents: open.net,
  });
  await act(async () => {
    root.render(
      <SplitPaymentModal open onOpenChange={() => undefined} tableCode="M1" orderId="order-1" />,
    );
  });
}
const amount = (i: number): number =>
  (h.pay.mock.calls[i]![0] as { amountCents: number }).amountCents;
const refusal = (status: number, code: string): AxiosError =>
  new AxiosError('refused', 'ERR', undefined, undefined, {
    status,
    data: { error: { code } },
  } as never);
const screenText = (): string => document.body.textContent ?? '';

it('discounted bill: the person pays the share and the card says why', async () => {
  await renderDiscounted();
  await addItem();
  h.pay.mockResolvedValue({ payment: {}, replay: false });
  expect(screenText()).toContain('payment.split.discountShare-₺3,33');
  expect(screenText()).toContain('payment.split.discountHint');
  await payNow();
  expect(amount(0)).toBe(3000);
});

it('without a discount no discount text appears', async () => {
  await addItem();
  expect(screenText()).not.toContain('discount');
});

it('🔴 the share moves while the answer is lost: same key AND same amount go out again', async () => {
  await renderDiscounted();
  await addItem();
  h.pay.mockRejectedValue(new AxiosError('Network Error', 'ERR_NETWORK'));
  await payNow();
  // The screen refreshed; the same item would now cost 29,99.
  await renderDiscounted({ gross: 9999, net: 8997 });
  expect(screenText()).toContain('₺30,00');
  await payNow();
  expect([amount(1), key(1)]).toEqual([amount(0), key(0)]);
  expect(amount(0)).toBe(3000);
});

it('a refusal of the amount ends the attempt: the next try has the new amount and a new key', async () => {
  await renderDiscounted();
  await addItem();
  h.pay.mockRejectedValue(refusal(409, 'PAYMENT_ITEMS_MISMATCH'));
  await payNow();
  await renderDiscounted({ gross: 9999, net: 8997 });
  await payNow();
  expect(amount(1)).toBe(2999);
  expect(key(1)).not.toBe(key(0));
});

// None of these says whether an EARLIER try with this key was written.
it.each([
  [500, 'INTERNAL_ERROR'],
  [429, 'RATE_LIMITED'],
  [401, 'AUTH_TOKEN_EXPIRED'],
  [400, 'VALIDATION_ERROR'],
  [409, 'IDEMPOTENCY_KEY_REUSED'],
])('%i %s keeps the key and the amount', async (status, code) => {
  await renderDiscounted();
  await addItem();
  h.pay.mockRejectedValueOnce(new AxiosError('Network Error', 'ERR_NETWORK'));
  await payNow();
  h.pay.mockRejectedValue(refusal(status, code));
  await payNow();
  await renderDiscounted({ gross: 9999, net: 8997 });
  await payNow();
  expect([amount(2), key(2)]).toEqual([amount(0), key(0)]);
});

const lost = (): AxiosError => new AxiosError('Network Error', 'ERR_NETWORK');
const rerender = (): Promise<void> =>
  act(async () => {
    root.render(
      <SplitPaymentModal open onOpenChange={() => undefined} tableCode="M1" orderId="order-1" />,
    );
  });
const selectPayer = async (no: number): Promise<void> => {
  const card = Array.from(document.querySelectorAll<HTMLElement>('div[role="button"]')).find((e) =>
    (e.textContent ?? '').startsWith(`payment.split.payerLabel:{"no":${no}}`),
  );
  await act(async () => card!.click());
};

it('🔴 a payment taken from somebody else in between does not lose the first key', async () => {
  await addItem();
  h.pay.mockRejectedValueOnce(lost());
  await payNow();
  await click((b) => (b.textContent ?? '').includes('payment.split.addPayer'));
  await addItem();
  h.pay.mockResolvedValue({ payment: {}, replay: false });
  await payNow();
  await selectPayer(1);
  await payNow();
  expect(key(1)).not.toBe(key(0));
  expect(key(2)).toBe(key(0));
});

it('🔴 the same items taken out and put back in another order are the same attempt', async () => {
  splitData.items.push({ ...splitData.items[0]!, id: 'item-2', product_name: 'Ayran' });
  await rerender();
  const add = (i: number): Promise<void> =>
    act(async () =>
      document
        .querySelectorAll<HTMLButtonElement>('button[aria-label^="payment.split.addOne"]')
        [i]!.click(),
    );
  await add(0);
  await add(1);
  h.pay.mockRejectedValue(lost());
  await payNow();
  await act(async () =>
    document.querySelector<HTMLElement>('span[aria-label^="payment.split.removeOne"]')!.click(),
  );
  await add(0);
  await payNow();
  expect(key(1)).toBe(key(0));
});

it('🔴 a payment that was written and then taken back is not reported as paid again', async () => {
  await addItem();
  h.pay.mockRejectedValue(lost());
  await payNow();
  payments = [
    { id: 'p1', idempotency_key: key(0), voided_at: '2026-12-26T10:00:00Z', payment_type: 'cash', amount_cents: 1000, payer_label: null, void_reason_code: null },
  ];
  await rerender();
  await payNow();
  expect(key(1)).not.toBe(key(0));
});

it('the server says the payment was taken back: the next try is a new payment', async () => {
  await addItem();
  h.pay.mockRejectedValueOnce(lost());
  await payNow();
  h.pay.mockRejectedValue(refusal(409, 'PAYMENT_REPLAY_VOIDED'));
  await payNow();
  await payNow();
  expect(key(1)).toBe(key(0));
  expect(key(2)).not.toBe(key(0));
});
