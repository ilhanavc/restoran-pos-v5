/**
 * @vitest-environment jsdom
 *
 * ADR-063 K9/K4 — the refund window: what is sent, when it may be sent, and that a
 * lost answer never turns into a second refund.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AxiosError, type AxiosResponse } from 'axios';

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}

const h = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), success: vi.fn(), error: vi.fn() }));
vi.mock('../../../lib/api', () => ({ api: { get: h.get, post: h.post } }));
vi.mock('sonner', () => ({ toast: { success: h.success, error: h.error } }));

const i18n = (await import('../../../i18n/init')).default;
const { RefundDialog } = await import('./RefundDialog');
const t = (key: string, o?: Record<string, unknown>): string => String(i18n.t(key, o as never));

const order = {
  orderId: 'order-1',
  tableCode: 'M5',
  tableDisplayNo: 5,
  customerName: null,
  totalCents: 12000,
  paidAt: '2026-12-23T18:00:00.000Z',
  paymentTypeMix: ['cash' as const],
  paymentVoidAllowed: false,
  discountCents: 0,
  refundedCents: 0,
  refundAllowed: true,
  fromPlatform: false,
};
const payment = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'pay-1',
  payment_type: 'cash',
  amount_cents: 12000,
  refunded_cents: 0,
  voided_at: null,
  payer_label: null,
  ...over,
});

let container: HTMLDivElement;
let root: Root;
let close: ReturnType<typeof vi.fn>;
let client: QueryClient;

const flush = async (): Promise<void> => {
  for (let i = 0; i < 6; i++) await act(async () => new Promise((r) => setTimeout(r, 0)));
};
async function open(payments: unknown[], over: Partial<typeof order> = {}): Promise<void> {
  h.get.mockResolvedValue({ data: { data: { payments } } });
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <RefundDialog order={{ ...order, ...over }} onOpenChange={close} />
      </QueryClientProvider>,
    ),
  );
  await flush();
}
const text = (): string => document.body.textContent ?? '';
const button = (label: string): HTMLButtonElement => {
  const found = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent === label);
  if (found === undefined) throw new Error(`no button "${label}" in: ${text()}`);
  return found;
};
const press = async (label: string): Promise<void> => {
  await act(async () => button(label).click());
  await flush();
};
const type = async (selector: string, value: string): Promise<void> => {
  const input = document.body.querySelector<HTMLInputElement>(selector)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
};
const amount = (value: string): Promise<void> => type('input[inputmode="decimal"]', value);
const password = (value = 'gizli'): Promise<void> => type('input[type="password"]', value);
const REASON = (): string => t('reports.refundReason.complaint');
const NEXT = (): string => t('payment.refund.next');
const SAVE = (): string => t('payment.refund.save');
const refused = (status: number, code: string): AxiosError =>
  new AxiosError('refused', 'ERR_BAD_REQUEST', undefined, undefined, {
    status,
    data: { error: { code } },
  } as AxiosResponse);
const sent = (n: number): Record<string, unknown> => h.post.mock.calls[n]![1] as Record<string, unknown>;

beforeEach(async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  await i18n.changeLanguage('tr');
  Object.values(h).forEach((f) => f.mockReset());
  sessionStorage.clear();
  close = vi.fn();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('RefundDialog', () => {
  it('a platform payment: no way to choose, the text says where it is taken from (ADR-067 K3)', async () => {
    await open([payment({ payment_type: 'platform' })]);
    expect(text()).toContain(t('payment.refund.platformNote'));
    expect(text()).toContain(t('payment.refund.bodyPlatform'));
    expect(text()).not.toContain(t('payment.refund.wayLabel'));
    await press(REASON());
    await press(NEXT());
    expect(text()).toContain(t('payment.refund.wayInSentence.platform'));
    expect(text()).toContain(t('payment.refund.passwordHelpPlatform'));
    await password();
    h.post.mockResolvedValue({ data: { data: {} } });
    await press(SAVE());
    expect(sent(0)).toMatchObject({ amountCents: 12000, refundType: 'platform' });
  });

  it('money of the door of a platform order may come out of the platform account; on any other bill it may not (Amd9)', async () => {
    await open([payment()]);
    expect(text()).not.toContain(t('payment.refund.wayPlatform'));
    await act(async () => root.render(<div />));
    await open([payment()], { fromPlatform: true });
    expect(text()).toContain(t('payment.refund.wayPlatform'));
  });

  it('on a split bill the way chosen for the cash part does not reach the platform part', async () => {
    await open([payment(), payment({ id: 'pay-2', payment_type: 'platform', amount_cents: 1000 })]);
    const pick = (type: string, cents: string): Promise<void> => press(`${t(`dashboard.paymentType.${type}`)} · ${cents}`);
    await pick('cash', '₺120,00');
    await press(t('dashboard.paymentType.card'));
    await pick('platform', '₺10,00');
    await press(REASON());
    await press(NEXT());
    await password();
    h.post.mockResolvedValue({ data: { data: {} } });
    await press(SAVE());
    expect(sent(0)).toMatchObject({ amountCents: 1000, refundType: 'platform' });
  });

  it('starts with the whole remainder and the way it was paid; sends exactly what was confirmed', async () => {
    await open([payment({ refunded_cents: 2000 })]);
    expect(document.body.querySelector<HTMLInputElement>('input[inputmode="decimal"]')!.value).toBe('100,00');
    await press(NEXT()); // no reason yet: says so and stays
    expect(text()).toContain(t('payment.refund.reasonMissing'));
    expect(text()).not.toContain('23.12.2026');
    await press(REASON());
    await press(NEXT());
    expect(text()).toContain('23.12.2026');
    expect(document.activeElement).toBe(document.body.querySelector('input[type="password"]'));
    expect(text()).toContain(t('tables.tableLabel', { number: 5 }));
    expect(text()).toContain(t('payment.refund.finalNote'));
    expect(text()).not.toContain(t('payment.refund.cardNote'));

    await press(SAVE()); // no password
    expect(h.post).not.toHaveBeenCalled();
    await password();
    h.post.mockResolvedValue({ data: { data: {} } });
    await press(SAVE());
    expect(h.post).toHaveBeenCalledTimes(1);
    expect(h.post.mock.calls[0]![0]).toBe('/payments/pay-1/refunds');
    expect(sent(0)).toEqual({
      amountCents: 10000,
      refundType: 'cash',
      reasonCode: 'complaint',
      idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/) as string,
      currentPassword: 'gizli',
    });
    expect(close).toHaveBeenCalledWith(false);
  });

  it.each(['', '0', '120,01', '-5', 'abc'])('amount "%s" cannot go on', async (value) => {
    await open([payment()]);
    await press(REASON());
    await amount(value);
    expect(button(NEXT()).disabled).toBe(true);
    await amount('12,50');
    expect(button(NEXT()).disabled).toBe(false);
  });

  it('a card refund says that the terminal has to be used', async () => {
    await open([payment({ payment_type: 'card' })]);
    await press(REASON());
    await press(NEXT());
    expect(text()).toContain(t('payment.refund.cardNote'));
  });

  it('a split bill asks which payment and takes that payment\'s remainder', async () => {
    await open([
      payment(),
      payment({ id: 'pay-2', payment_type: 'card', amount_cents: 5000 }),
      payment({ id: 'gone', voided_at: '2026-12-23T18:00:00Z' }),
      payment({ id: 'done', refunded_cents: 12000 }),
    ]);
    const choices = Array.from(document.body.querySelectorAll('[role="radio"]')).map((b) => b.textContent!);
    expect(choices).toHaveLength(2);
    expect(document.body.querySelector('input[inputmode="decimal"]')).toBeNull();
    await press(choices[1]!);
    expect(document.body.querySelector<HTMLInputElement>('input[inputmode="decimal"]')!.value).toBe('50,00');
    await press(REASON());
    await press(NEXT());
    await password();
    h.post.mockResolvedValue({ data: { data: {} } });
    await press(SAVE());
    expect(h.post.mock.calls[0]![0]).toBe('/payments/pay-2/refunds');
    expect(sent(0)).toMatchObject({ amountCents: 5000, refundType: 'card' });
  });

  it('split bill: when the chosen payment is used up, the other one is never picked silently', async () => {
    const other = payment({ id: 'pay-2', payment_type: 'card', amount_cents: 5000 });
    await open([payment(), other]);
    await press(Array.from(document.body.querySelectorAll('[role="radio"]'))[0]!.textContent!);
    await press(REASON());
    await press(NEXT());
    expect(text()).toContain(t('payment.refund.fromPayment', { payment: 'Nakit · ₺120,00' }));
    await password();
    h.get.mockResolvedValue({ data: { data: { payments: [payment({ refunded_cents: 12000 }), other] } } });
    h.post.mockRejectedValueOnce(refused(409, 'IDEMPOTENCY_KEY_REUSED'));
    await press(SAVE());
    expect(document.body.querySelector('input[inputmode="decimal"]')).toBeNull();
    expect(button(NEXT()).disabled).toBe(true);
    expect(text()).toContain(t('payment.refund.whichPayment'));
  });

  it('a balance that shrinks on the summary is reviewed again, never sent with another amount', async () => {
    await open([payment()]);
    await press(REASON());
    await press(NEXT());
    await password();
    // Another admin gives back 50.00 meanwhile, and the page refreshes itself.
    h.get.mockResolvedValue({ data: { data: { payments: [payment({ refunded_cents: 5000 })] } } });
    await act(async () => void client.invalidateQueries());
    await flush();
    expect(document.body.querySelector<HTMLInputElement>('input[inputmode="decimal"]')!.value).toBe('120,00');
    expect(text()).toContain(t('payment.refund.amountInvalid', { max: '₺70,00' }));
    expect(button(NEXT()).disabled).toBe(true);
    expect(h.post).not.toHaveBeenCalled();
  });

  it('a double click sends one request', async () => {
    await open([payment()]);
    await press(REASON());
    await press(NEXT());
    await password();
    h.post.mockReturnValue(new Promise(() => undefined));
    await act(async () => {
      const form = document.body.querySelector('form')!;
      form.requestSubmit();
      form.requestSubmit();
    });
    expect(h.post).toHaveBeenCalledTimes(1);
  });

  it('no answer → the same key is used again, even for a changed amount', async () => {
    await open([payment()]);
    await press(REASON());
    await press(NEXT());
    await password();
    h.post.mockRejectedValueOnce(new AxiosError('Network Error', 'ERR_NETWORK'));
    await press(SAVE());
    expect(h.error).toHaveBeenCalledWith(t('payment.refund.unknownOutcome'));
    expect(close).not.toHaveBeenCalled();

    await press(t('payment.refund.back'));
    await amount('30');
    await press(NEXT());
    await password();
    // The first request had been written after all.
    h.post.mockRejectedValueOnce(refused(409, 'IDEMPOTENCY_KEY_REUSED'));
    await press(SAVE());
    expect(sent(1)['idempotencyKey']).toBe(sent(0)['idempotencyKey']);
    expect(h.error).toHaveBeenLastCalledWith(t('payment.refund.alreadyWritten'));

    // From here on it is a new refund.
    await press(NEXT());
    await password();
    h.post.mockResolvedValue({ data: { data: {} } });
    await press(SAVE());
    expect(sent(2)['idempotencyKey']).not.toBe(sent(0)['idempotencyKey']);
  });

  it('no answer, window closed and opened again → still the same key, until there is an answer', async () => {
    const once = async (outcome: 'lost' | 'ok'): Promise<void> => {
      await open([payment()]);
      await press(REASON());
      await press(NEXT());
      await password();
      if (outcome === 'lost') h.post.mockRejectedValueOnce(new AxiosError('Network Error', 'ERR_NETWORK'));
      else h.post.mockResolvedValueOnce({ data: { data: {} } });
      await press(SAVE());
      act(() => root.unmount());
      root = createRoot(container);
    };
    await once('lost');
    await once('ok');
    await once('ok');
    const keys = h.post.mock.calls.map((_, i) => sent(i)['idempotencyKey']);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
  });

  it('the attempt is remembered before the answer: a reload while saving keeps the key', async () => {
    await open([payment()]);
    await press(REASON());
    await press(NEXT());
    await password();
    h.post.mockReturnValue(new Promise(() => undefined));
    await act(async () => document.body.querySelector('form')!.requestSubmit());
    expect(sessionStorage.getItem('refund-attempt:order-1')).toBe(sent(0)['idempotencyKey']);
  });

  it('the server had it already → says so instead of "recorded"', async () => {
    await open([payment()]);
    await press(REASON());
    await press(NEXT());
    await password();
    h.post.mockResolvedValue({ data: { data: { replay: true } } });
    await press(SAVE());
    expect(h.success).toHaveBeenCalledWith(t('payment.refund.alreadyWritten'));
    expect(sessionStorage.length).toBe(0);
    expect(close).toHaveBeenCalledWith(false);
  });

  it('a gateway error (502 without our code) is an unknown outcome as well', async () => {
    await open([payment()]);
    await press(REASON());
    await press(NEXT());
    await password();
    h.post.mockRejectedValueOnce(
      new AxiosError('bad gateway', 'ERR_BAD_RESPONSE', undefined, undefined, { status: 502, data: '<html>' } as AxiosResponse),
    );
    await press(SAVE());
    expect(h.error).toHaveBeenCalledWith(t('payment.refund.unknownOutcome'));
    expect(sessionStorage.length).toBe(1);
  });

  it('a wrong password keeps the summary open with an empty field', async () => {
    await open([payment()]);
    await press(REASON());
    await press(NEXT());
    await password('yanlis');
    h.post.mockRejectedValueOnce(refused(403, 'USER_CURRENT_PASSWORD_INVALID'));
    await press(SAVE());
    expect(h.error).toHaveBeenCalledWith('Şifreniz hatalı');
    expect(document.body.querySelector<HTMLInputElement>('input[type="password"]')!.value).toBe('');
    expect(close).not.toHaveBeenCalled();
  });

  it.each(['REFUND_SAME_DAY', 'REFUND_ORDER_NOT_PAID', 'REFUND_EXCEEDS_PAID', 'PAYMENT_VOID_HAS_REFUND', 'USER_CURRENT_PASSWORD_REQUIRED'])(
    'the server answer %s has its own Turkish text',
    (code) => {
      expect(i18n.exists(`error.${code}`)).toBe(true);
    },
  );
});
