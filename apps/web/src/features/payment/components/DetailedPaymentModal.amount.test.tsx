/**
 * @vitest-environment jsdom
 *
 * The amount box was a number input: "1.250" was collected as 1,25 ₺, and text the
 * browser could not read came back as an empty box, which means "collect everything".
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}

const h = vi.hoisted(() => ({ pay: vi.fn(), refetch: vi.fn() }));

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock('../../../store/auth', () => ({
  useAuthStore: (sel: (s: { user: { role: string } }) => unknown) =>
    sel({ user: { role: 'cashier' } }),
}));
vi.mock('./VoidPaymentDialog', () => ({ VoidPaymentDialog: () => null }));
vi.mock('./SplitPaymentModal', () => ({ SplitPaymentModal: () => null }));
vi.mock('../../orders/components/PrintTargetDialog', () => ({ PrintTargetDialog: () => null }));
vi.mock('../../orders/api', () => ({
  useOrderById: () => ({ data: undefined, isLoading: false, refetch: h.refetch }),
}));
const totals = { order_total_cents: 200000, paid_total_cents: 0, remaining_total_cents: 200000 };
vi.mock('../api', () => {
  const idle = () => ({ mutateAsync: vi.fn(), isPending: false });
  return {
    useSplitState: () => ({ data: { totals }, isLoading: false, refetch: h.refetch }),
    useCreatePayment: () => ({ mutateAsync: h.pay, isPending: false }),
    useCloseOrderAsPaid: idle,
    usePrintBill: idle,
  };
});

const { DetailedPaymentModal } = await import('./DetailedPaymentModal');

let root: Root;
let container: HTMLDivElement;

beforeEach(async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  h.pay.mockReset().mockResolvedValue({ payment: {}, replay: false });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <DetailedPaymentModal open onOpenChange={() => undefined} tableCode="M1" orderId="o1" />,
    );
  });
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const buttons = (label: string): HTMLButtonElement[] =>
  Array.from(document.querySelectorAll('button')).filter((b) =>
    (b.textContent ?? '').includes(label),
  );
const amountBox = (): HTMLInputElement => document.querySelector('input')!;
const type = (text: string, box = amountBox()): Promise<void> =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(box, text);
    box.dispatchEvent(new Event('input', { bubbles: true }));
  });
/** Chooses "pay and print" (does not need the full amount) and presses it. */
const collect = async (): Promise<void> => {
  await act(async () => buttons('payment.detailed.action.payAndPrint')[0]!.click());
  await act(async () => buttons('payment.detailed.action.payAndPrint').at(-1)!.click());
};

it.each([
  ['1.250', 125000],
  ['1.234,50', 123450],
  ['12,5', 1250],
  ['12.50', 1250],
])('collects %s as %i kuruş', async (text, cents) => {
  await type(text);
  await collect();
  expect(h.pay).toHaveBeenCalledWith(expect.objectContaining({ amountCents: cents }));
});

it('collects nothing when the amount cannot be read', async () => {
  await type('12,5,0');
  await collect();
  expect(h.pay).not.toHaveBeenCalled();
});

it('does not collect without the tip when the tip cannot be read', async () => {
  const tipBox = document.querySelectorAll('input')[1]!;
  await type('50 TL', tipBox);
  await collect();
  expect(h.pay).not.toHaveBeenCalled();
  await type('50', tipBox);
  await collect();
  expect(h.pay).toHaveBeenCalledWith(expect.objectContaining({ tipAmountCents: 5000 }));
});

it('"take the rest" writes the amount into the box', async () => {
  await act(async () => buttons('payment.detailed.takeRemaining')[0]!.click());
  expect(amountBox().value).toBe('2000,00');
});
