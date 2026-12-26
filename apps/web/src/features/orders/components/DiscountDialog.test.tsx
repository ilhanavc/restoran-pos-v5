/**
 * @vitest-environment jsdom
 *
 * ADR-064 PR-8 — the discount window: what it sends, what it refuses before sending, and
 * what it says when the server refuses. Also who sees the button in the payment window.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AxiosError, type AxiosResponse } from 'axios';
import { formatMoney } from '@restoran-pos/shared-domain';
import type { ApiOrder } from '../api';

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}

const apiPut = vi.hoisted(() => vi.fn());
const apiGet = vi.hoisted(() => vi.fn());
vi.mock('../../../lib/api', async (original) => ({
  ...(await original<object>()),
  api: { put: apiPut, get: apiGet },
}));

const i18n = (await import('../../../i18n/init')).default;
const { useAuthStore } = await import('../../../store/auth');
const { DiscountDialog, DiscountButton } = await import('./DiscountDialog');
const { DetailedPaymentModal } = await import('../../payment/components/DetailedPaymentModal');

let container: HTMLDivElement;
let root: Root;
let client: QueryClient;
const onOpenChange = vi.fn();

beforeEach(async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  await i18n.changeLanguage('tr');
  apiPut.mockReset().mockResolvedValue({ data: { data: {} } });
  apiGet.mockReset();
  onOpenChange.mockReset();
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useAuthStore.setState({ user: null });
});

const PLAIN = {
  id: 'o',
  order_type: 'dine_in',
  status: 'open',
  total_cents: 125_000,
  discount_type: null,
  discount_value: null,
  discount_cents: 0,
  takeaway_stage: null,
} as ApiOrder;
const TEN: ApiOrder = {
  ...PLAIN,
  total_cents: 112_500,
  discount_type: 'percent',
  discount_value: 10,
  discount_cents: 12_500,
};

async function render(ui: JSX.Element): Promise<void> {
  await act(async () =>
    root.render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>),
  );
}
const show = (order: ApiOrder, paidCents = 0): Promise<void> =>
  render(<DiscountDialog open onOpenChange={onOpenChange} order={order} paidCents={paidCents} />);

const field = (): HTMLInputElement => document.querySelector('[role=dialog] input')!;
function button(name: string): HTMLButtonElement {
  const found = [...document.querySelectorAll('button')].find((b) => b.textContent === name);
  if (found === undefined) throw new Error(`no button "${name}"`);
  return found;
}
async function type(value: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field(), value);
    field().dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function click(name: string): Promise<void> {
  await act(async () => button(name).click());
  await act(async () => new Promise((r) => setTimeout(r, 0)));
}
const text = (): string => document.body.textContent ?? '';
const refusal = (code: string): AxiosError =>
  new AxiosError('x', undefined, undefined, undefined, {
    status: 409,
    data: { error: { code } },
  } as AxiosResponse);

describe('what it sends', () => {
  it('a quick percent: new total first, then the rule and the total that was on the screen', async () => {
    await show(PLAIN);
    expect(button('İndirimi uygula').disabled).toBe(true);
    await click('%10');
    expect(text()).toContain(`İndirim (%10)${formatMoney(-12_500)}Yeni toplam${formatMoney(112_500)}`);
    await click('İndirimi uygula');
    expect(apiPut).toHaveBeenCalledExactlyOnceWith('/orders/o/discount', {
      discount: { type: 'percent', value: 10 },
      expectedTotalCents: 125_000,
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('"1.250" is one thousand two hundred and fifty lira', async () => {
    await show({ ...PLAIN, total_cents: 200_000 });
    await click('Tutar (₺)');
    await type('1.250');
    await click('İndirimi uygula');
    expect(apiPut.mock.calls[0]![1]).toMatchObject({ discount: { type: 'amount', value: 125_000 } });
  });

  it('starts from the discount the bill has; unchanged cannot be sent, removing sends null', async () => {
    await show(TEN);
    expect(field().value).toBe('10');
    // Typing replaces it: "5" must not become "105".
    expect(document.activeElement).toBe(field());
    expect([field().selectionStart, field().selectionEnd]).toEqual([0, 2]);
    expect(button('İndirimi uygula').disabled).toBe(true);
    await click('İndirimi kaldır');
    expect(apiPut).toHaveBeenCalledExactlyOnceWith('/orders/o/discount', {
      discount: null,
      expectedTotalCents: 112_500,
    });
  });

  it('Enter applies, but not while the value is unusable', async () => {
    await show(PLAIN);
    const enter = (): Promise<void> =>
      act(async () => {
        field().form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      });
    await type('101');
    await enter();
    expect(apiPut).not.toHaveBeenCalled();
    await type('15');
    await enter();
    expect(apiPut).toHaveBeenCalledTimes(1);
  });

  it('a refresh in the background moves the total, not what is being typed', async () => {
    await show(PLAIN);
    await type('20');
    await show({ ...PLAIN, total_cents: 150_000 });
    expect(field().value).toBe('20');
    await click('İndirimi uygula');
    expect(apiPut.mock.calls[0]![1]).toMatchObject({ expectedTotalCents: 150_000 });
  });
});

describe('what it refuses and warns about', () => {
  it('more than the bill', async () => {
    await show(PLAIN);
    await click('Tutar (₺)');
    await type('1250,01');
    expect(text()).toContain('İndirim hesaptan büyük olamaz. Daha küçük bir tutar yazın.');
    expect(button('İndirimi uygula').disabled).toBe(true);
  });

  it('after a payment: no removing, no shrinking, not below what was paid', async () => {
    await show(TEN, 60_000);
    expect(button('İndirimi kaldır').disabled).toBe(true);
    expect(text()).toContain('indirim kaldırılamaz');
    await type('5');
    expect(text()).toContain('indirim azaltılamaz');
    // The lines still add up: the bill as it is, not a dash next to a discounted total.
    expect(text()).toContain(`İndirim (%10)${formatMoney(-12_500)}Toplam${formatMoney(112_500)}`);
    expect(button('İndirimi uygula').disabled).toBe(true);
    await type('60');
    expect(text()).toContain('alınan ödemeden az olamaz');
    await type('20');
    expect(button('İndirimi uygula').disabled).toBe(false);
  });

  it('the whole bill free, and a package on the way', async () => {
    await show({ ...PLAIN, order_type: 'takeaway', takeaway_stage: 'out_for_delivery' });
    expect(text()).toContain('yeni tutarı kuryeye bildirin');
    expect(text()).not.toContain('ücretsiz');
    await type('100');
    expect(text()).toContain('Hesap ücretsiz kapanacak.');
    expect(button('İndirimi uygula').disabled).toBe(false);
  });

  it.each([
    ['ORDER_TOTAL_CHANGED', 'hesap değişti'],
    ['ORDER_ALREADY_CLOSED', 'adisyon kapanmış'],
    ['ORDER_HAS_PAYMENTS', 'Önce ödemeyi geri alın'],
    ['SUBSCRIPTION_LOCKED', i18n.t('error.SUBSCRIPTION_LOCKED')],
  ])('the server says %s: the window stays, says why and reads the bill again', async (code, said) => {
    apiPut.mockRejectedValue(refusal(code));
    const refresh = vi.spyOn(client, 'invalidateQueries');
    await show(PLAIN);
    await click('%10');
    await click('İndirimi uygula');
    expect(text()).toContain(said);
    expect(text()).not.toContain(code);
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(refresh).toHaveBeenCalledWith({ queryKey: ['orders'] });
  });
});

describe('the answer is lost', () => {
  const lost = new AxiosError('Network Error');

  it.each([
    ['giving', PLAIN, '%10', 'İndirimi uygula', TEN],
    ['removing', TEN, null, 'İndirimi kaldır', PLAIN],
  ] as const)('%s, but it was written: closes as done', async (_name, before, quick, press, after) => {
    apiPut.mockRejectedValue(lost);
    await show(before);
    if (quick !== null) await click(quick);
    await click(press);
    expect(document.querySelector('[role=alert]')).not.toBeNull();
    expect(onOpenChange).not.toHaveBeenCalled();
    await show(after); // the bill, read again
    await show({ ...after });
    expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
  });

  it('it was not written: the message stays and the same request can go again', async () => {
    apiPut.mockRejectedValueOnce(lost);
    await show(PLAIN);
    await click('%10');
    await click('İndirimi uygula');
    await show({ ...PLAIN });
    expect(document.querySelector('[role=alert]')).not.toBeNull();
    expect(onOpenChange).not.toHaveBeenCalled();
    await click('İndirimi uygula');
    expect(apiPut.mock.calls[1]).toEqual(apiPut.mock.calls[0]);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});

describe('the button', () => {
  it('gives, or changes what is there; closed it says why', async () => {
    await render(<DiscountButton order={PLAIN} onClick={() => undefined} />);
    expect(button('İndirim yap').disabled).toBe(false);
    await render(<DiscountButton order={TEN} disabledReason="Önce kaydedin" onClick={() => undefined} />);
    expect(button('Değiştir').disabled).toBe(true);
    expect(button('Değiştir').title).toBe('Önce kaydedin');
  });

  it.each([
    ['admin', true],
    ['cashier', true],
    ['waiter', false],
  ] as const)('payment window, %s: %s', async (role, visible) => {
    apiGet.mockImplementation((path: string) =>
      Promise.resolve({
        data: {
          data: path.includes('split-state')
            ? {
                order: PLAIN,
                items: [],
                allocations: [],
                totals: {
                  order_total_cents: 125_000,
                  paid_total_cents: 0,
                  remaining_total_cents: 125_000,
                  items_remaining_gross_cents: 125_000,
                  items_remaining_net_cents: 125_000,
                  has_unallocated_payments: false,
                },
              }
            : { order: PLAIN, items: [] },
        },
      }),
    );
    useAuthStore.setState({ user: { role } as never });
    await render(
      <DetailedPaymentModal open onOpenChange={() => undefined} tableCode="M1" orderId="o" hasTable />,
    );
    for (let i = 0; i < 5; i++) await act(async () => new Promise((r) => setTimeout(r, 0)));
    expect(text().includes('İndirim yap')).toBe(visible);
    if (!visible) return;
    await click('İndirim yap');
    expect(text()).toContain('Hesabın tamamına uygulanır.');
  });
});
