/**
 * @vitest-environment jsdom
 *
 * ADR-067 Amd9 — "Teslim Edildi" of a platform order asks what came back from the door: who is
 * asked, what is filled in, and exactly what is sent.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AxiosError, type AxiosResponse } from 'axios';
import type { OpenTakeawayOrderRow } from '../api';

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}

const h = vi.hoisted(() => ({ patch: vi.fn(), info: vi.fn(), error: vi.fn(), role: 'cashier' }));
vi.mock('../../../lib/api', () => ({ api: { patch: h.patch } }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), info: h.info, error: h.error } }));
vi.mock('../../../store/auth', () => ({
  useAuthStore: (pick: (s: { user: { role: string } }) => unknown) => pick({ user: { role: h.role } }),
}));
vi.mock('../../payment/api', () => ({ usePrintBill: () => ({ isPending: false }) }));
vi.mock('./PrintTargetDialog', () => ({ PrintTargetDialog: () => null }));
vi.mock('../../platform-orders/PlatformCancelDialog', () => ({ PlatformCancelDialog: () => null }));

const i18n = (await import('../../../i18n/init')).default;
const { TakeawayOrderCard } = await import('./TakeawayOrderCard');
const t = (key: string, o?: Record<string, unknown>): string => String(i18n.t(key, o as never));

const row = (platform: NonNullable<OpenTakeawayOrderRow['platform']> | null): OpenTakeawayOrderRow => ({
  id: 'order-1', orderNo: 7, customerId: null, customerName: 'Trendyol Go 42', totalCents: 48000,
  takeawayStage: 'out_for_delivery', plannedPaymentType: null, createdAt: new Date().toISOString(), platform,
});
const platform = (door: { collectCents: number; collectExtraCents: number; type: 'cash' | 'card' | null } | null) => ({ orderId: 'p-1', cancelReasons: [], door });
const CASH = { collectCents: 48000, collectExtraCents: 0, type: 'cash' as const };

let container: HTMLDivElement;
let root: Root;

const flush = async (): Promise<void> => {
  for (let i = 0; i < 4; i++) await act(async () => new Promise((r) => setTimeout(r, 0)));
};
const show = async (order: OpenTakeawayOrderRow): Promise<void> => {
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <TakeawayOrderCard order={order} />
      </QueryClientProvider>,
    ),
  );
};
const dialog = (): HTMLElement | null => document.body.querySelector('[role="dialog"]');
const submit = (): HTMLButtonElement => dialog()!.querySelector('button[type="submit"]')!;
const press = async (el: HTMLElement): Promise<void> => {
  await act(async () => el.click());
  await flush();
};
const delivered = async (): Promise<void> => {
  await press(Array.from(container.querySelectorAll('button')).find((b) => b.textContent === t('takeaway.actions.delivered'))!);
};
const pick = (label: string): Promise<void> =>
  press(Array.from(dialog()!.querySelectorAll<HTMLElement>('[role="radio"]')).find((b) => b.textContent === label)!);
const type = async (value: string): Promise<void> => {
  const input = dialog()!.querySelector('input')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
};
const refuse = (status: number, code: string): AxiosError =>
  new AxiosError('x', undefined, undefined, undefined, { status, data: { error: { code } } } as AxiosResponse);

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  h.role = 'cashier';
  for (const f of [h.patch, h.info, h.error]) f.mockReset();
  h.patch.mockResolvedValue({ data: { data: {} } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('the door of a platform order (ADR-067 Amd9)', () => {
  it('as the platform said: one more press, the focus is already on it', async () => {
    await show(row(platform(CASH)));
    await delivered();
    expect(h.patch).not.toHaveBeenCalled();
    expect(submit().textContent).toBe(t('platformOrders.door.confirm.cash', { amount: '₺480,00' }));
    expect(document.activeElement).toBe(submit());
    await press(submit());
    expect(h.patch).toHaveBeenCalledWith('/orders/order-1/takeaway-stage', { stage: 'delivered', collected: { amountCents: 48000, type: 'cash' } });
    expect(dialog()).toBeNull();
  });

  it('less and by card: waits for a reason, then sends all three', async () => {
    await show(row(platform(CASH)));
    await delivered();
    await pick(t('dashboard.paymentType.card'));
    await type('400');
    expect(dialog()!.textContent).toContain(t('platformOrders.door.shortLabel', { amount: '₺80,00' }));
    expect([submit().disabled, submit().textContent]).toEqual([true, t('platformOrders.door.chooseReason')]);
    await pick(t('platformOrders.door.reason.not_delivered'));
    await press(submit());
    expect(h.patch.mock.calls[0]![1]).toEqual({ stage: 'delivered', collected: { amountCents: 40000, type: 'card', shortReason: 'not_delivered' } });
  });

  it('a reason chosen before the amount was put right is not sent', async () => {
    await show(row(platform(CASH)));
    await delivered();
    await type('400');
    await pick(t('platformOrders.door.reason.other'));
    await type('480');
    await press(submit());
    expect(h.patch.mock.calls[0]![1]).toEqual({ stage: 'delivered', collected: { amountCents: 48000, type: 'cash' } });
  });

  it.each(['481', '0', '', 'abc'])('"%s" cannot be sent', async (value) => {
    await show(row(platform(CASH)));
    await delivered();
    await type(value);
    expect([submit().disabled, submit().textContent]).toEqual([true, t('platformOrders.door.fixAmount')]);
  });

  it('a product was cancelled there: the amount is of before, so Enter does not close the package', async () => {
    await show(row({ ...platform(CASH), hasCancelledItems: true }));
    await delivered();
    expect(document.activeElement).toBe(dialog()!.querySelector('input'));
    expect(dialog()!.textContent).toContain(t('platformOrders.door.itemCancelled'));
  });

  it('the second click of a double click does not answer the question', async () => {
    await show(row(platform(CASH)));
    await delivered();
    await act(async () => void submit().dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 2 })));
    await flush();
    expect(h.patch).not.toHaveBeenCalled();
  });

  it('the way is not known: nothing is chosen for the cashier', async () => {
    await show(row(platform({ ...CASH, type: null })));
    await delivered();
    expect([submit().disabled, submit().textContent]).toEqual([true, t('platformOrders.door.chooseType')]);
  });

  it.each([
    ['paid online', platform(null), 'cashier'],
    ['our own package', null, 'cashier'],
    ['a waiter', platform(CASH), 'waiter'],
  ])('%s: no question, no amount', async (_name, p, role) => {
    h.role = role;
    await show(row(p));
    await delivered();
    expect(dialog()).toBeNull();
    expect(h.patch).toHaveBeenCalledWith('/orders/order-1/takeaway-stage', { stage: 'delivered' });
  });

  it('refused: the window stays with what was typed; closed meanwhile elsewhere: it goes away', async () => {
    await show(row(platform(CASH)));
    await delivered();
    h.patch.mockRejectedValueOnce(refuse(409, 'PLATFORM_ORDER_CANCELLED'));
    await press(submit());
    expect(h.error).toHaveBeenCalledTimes(1);
    expect(dialog()).not.toBeNull();
    h.patch.mockRejectedValueOnce(refuse(409, 'INVALID_TRANSITION'));
    await press(submit());
    expect(h.info).toHaveBeenCalledTimes(1);
    expect(dialog()).toBeNull();
  });
});
