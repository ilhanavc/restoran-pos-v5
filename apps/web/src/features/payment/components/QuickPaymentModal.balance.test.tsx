/**
 * @vitest-environment jsdom
 *
 * Audit N-82 — quick pay showed (and offered) the full order total until the
 * real balance arrived, although another terminal had taken part of it.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { AxiosError } from 'axios';

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}

const h = vi.hoisted(() => ({
  pay: vi.fn(),
  split: { data: undefined as unknown, isFetching: true, refetch: vi.fn() },
}));

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock('../api', () => ({
  useSplitState: () => h.split,
  useCreatePayment: () => ({ mutateAsync: h.pay, isPending: false }),
  useCloseOrderAsPaid: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));

const { QuickPaymentModal } = await import('./QuickPaymentModal');

let root: Root;
let container: HTMLDivElement;

const render = () =>
  act(async () => {
    root.render(
      <QuickPaymentModal open onOpenChange={() => undefined} orderId="o1" amountCents={10000} />,
    );
  });
const cashButton = () =>
  Array.from(document.querySelectorAll('button')).find((b) =>
    (b.textContent ?? '').includes('payment.type.cash'),
  )!;

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  h.pay.mockReset().mockResolvedValue({ payment: {}, replay: false });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

it('holds the payment buttons until the balance is known, then charges the balance', async () => {
  h.split = { ...h.split, data: undefined, isFetching: true };
  await render();
  expect(cashButton().disabled).toBe(true);

  h.split = {
    ...h.split,
    data: { totals: { remaining_total_cents: 6000 } },
    isFetching: false,
  };
  await render();
  expect(cashButton().disabled).toBe(false);
  await act(async () => cashButton().click());
  expect(h.pay).toHaveBeenCalledWith(expect.objectContaining({ amountCents: 6000 }));
});

it('a payment that was taken back meanwhile: the next try uses a new key', async () => {
  h.split = {
    ...h.split,
    data: { totals: { remaining_total_cents: 6000 } },
    isFetching: false,
  };
  await render();
  h.pay.mockRejectedValue(
    new AxiosError('refused', 'ERR', undefined, undefined, {
      status: 409,
      data: { error: { code: 'PAYMENT_REPLAY_VOIDED' } },
    } as never),
  );
  await act(async () => cashButton().click());
  await act(async () => cashButton().click());
  const [first, second] = h.pay.mock.calls.map((c) => (c[0] as { idempotencyKey: string }).idempotencyKey);
  expect(second).not.toBe(first);
});

it('opens the buttons again when the balance cannot be loaded (the server still refuses an excess)', async () => {
  h.split = { ...h.split, data: undefined, isFetching: false };
  await render();
  expect(cashButton().disabled).toBe(false);
});
