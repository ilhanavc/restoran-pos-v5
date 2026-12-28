/**
 * @vitest-environment jsdom
 *
 * ADR-067 PR-5 — the window, the sound and the warnings of the platform orders, over a fake
 * API. The rules behind the list are tested in the API (`platform-screen.test.ts`).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AxiosError, type AxiosResponse } from 'axios';
import type { PlatformOrderAlert, PlatformOrderBoard, WaitingPlatformOrder } from '@restoran-pos/shared-types';

const h = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), success: vi.fn(), error: vi.fn(), sockets: new Map<string, () => void>() }));
vi.mock('../../lib/api', () => ({ api: { get: h.get, post: h.post } }));
vi.mock('../../lib/socket', () => ({ useSocketEvent: (event: string, handler: () => void) => void h.sockets.set(event, handler) }));
vi.mock('sonner', () => ({ toast: { success: h.success, error: h.error } }));

/** Counts beeps; starts silent when the page has not been touched, like a browser. */
const audio = { state: 'running' as 'running' | 'suspended', beeps: 0, allowed: true };
class FakeAudioContext {
  currentTime = 0;
  destination = {};
  get state(): string {
    return audio.state;
  }
  resume(): Promise<void> {
    if (audio.allowed) audio.state = 'running';
    return Promise.resolve();
  }
  createGain(): object {
    return { gain: { setValueAtTime: () => undefined, exponentialRampToValueAtTime: () => undefined }, connect: () => undefined };
  }
  createOscillator(): object {
    return { frequency: {}, connect: () => undefined, stop: () => undefined, start: () => (audio.beeps += 1) };
  }
}
vi.stubGlobal('AudioContext', FakeAudioContext);

const i18n = (await import('../../i18n/init')).default;
const { PlatformOrderWatcher } = await import('./PlatformOrderWatcher');
const { PlatformOrderAlerts } = await import('./PlatformOrderAlerts');
const { PlatformCancelDialog } = await import('./PlatformCancelDialog');
const { usePlatformOrdersStore } = await import('./store');
const { useAuthStore } = await import('../../store/auth');

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const t = (key: string, o: Record<string, unknown> = {}): string => i18n.t(`platformOrders.${key}`, o);
const ID = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const waiting = (n: number, over: Partial<WaitingPlatformOrder> = {}): WaitingPlatformOrder => ({
  id: ID(n), platform: 'yemeksepeti', code: String(40 + n), status: 'pending', isTest: false, deliveryMode: 'vendor', receivedAt: new Date(Date.now() - 125_000).toISOString(),
  expiresAt: new Date(Date.now() + 521_500).toISOString(), saleTotalCents: 48000, collectCents: 48000, collectType: 'cash', needsCollectType: false, discountCents: 0, flags: [],
  items: [{ kind: 'food', name: 'Kıymalı Pide', quantity: 2, totalCents: 36000, note: 'az pişmiş', options: [{ kind: 'removed', name: 'Soğan', quantity: 1 }] }],
  customerName: 'Ayşe K.', customerPhone: null, address: 'Örnek Sokak 12', directions: null, note: 'zile basmayın', waitsBecause: null, cancelBeingChecked: false,
  rejectReasons: ['item_unavailable', 'closed'], ...over,
});
const warning = (n: number, kind: PlatformOrderAlert['kind'], over: Partial<PlatformOrderAlert> = {}): PlatformOrderAlert => ({
  id: ID(n), kind, platform: 'trendyol_go', code: String(40 + n), at: '2026-12-28T11:30:00.000Z', saleTotalCents: 21000, collectType: null, prepMinutes: 30, connectionId: ID(900), hadBill: false, ...over,
});

let container: HTMLDivElement;
let root: Root;
let board: PlatformOrderBoard;

const flush = async (): Promise<void> => {
  await act(async () => vi.advanceTimersByTimeAsync(20));
};
const render = async (role: 'admin' | 'cashier' | 'waiter' = 'cashier', what = <><PlatformOrderAlerts /><PlatformOrderWatcher /></>): Promise<void> => {
  useAuthStore.getState().setAuth('token', { id: 'u', email: 'k@example.test', tenantId: 't', role });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => root.render(<QueryClientProvider client={client}>{what}</QueryClientProvider>));
  await flush();
};
/** The server has news. */
const show = async (next: Partial<PlatformOrderBoard>): Promise<void> => {
  board = { ...board, ...next };
  await act(async () => h.sockets.get('platform_orders.changed')?.());
  await flush();
};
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
const beepsDuring = async (ms: number): Promise<number> => {
  const before = audio.beeps;
  await act(async () => vi.advanceTimersByTimeAsync(ms));
  return audio.beeps - before;
};
const refused = (status: number, code: string): AxiosError =>
  new AxiosError('refused', 'ERR', undefined, undefined, { status, data: { error: { code } } } as AxiosResponse);

beforeEach(async () => {
  vi.useFakeTimers({ now: new Date('2026-12-28T12:00:00Z') });
  await i18n.changeLanguage('tr');
  [h.get, h.post, h.success, h.error].forEach((f) => f.mockReset());
  h.sockets.clear();
  board = { connected: true, asOf: new Date().toISOString(), waiting: [], alerts: [] };
  h.get.mockImplementation(() => Promise.resolve({ data: { data: { ...board, asOf: new Date().toISOString() } } }));
  h.post.mockResolvedValue({ data: {} });
  Object.assign(audio, { state: 'running', beeps: 0, allowed: true });
  usePlatformOrdersStore.setState({ minimized: false, heard: new Set(), underWay: new Map() });
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

describe('a new order', () => {
  it('shows what has to be known, the payment first, and accepts with one press', async () => {
    board.waiting = [waiting(1)];
    await render();
    for (const piece of ['Yemeksepeti 41', '8:4', t('pay.cash'), '480,00', '2 x Kıymalı Pide', 'ÇIKAR: Soğan', 'az pişmiş', 'zile basmayın', 'Örnek Sokak 12']) expect(text()).toContain(piece);
    // Somebody may be typing an order: the window takes no focus.
    expect(document.activeElement).toBe(document.body);
    await press(t('accept'));
    expect(h.post.mock.calls).toEqual([[`/platform-orders/${ID(1)}/accept`, { prepMinutes: 30 }]]);
  });

  it('rings every three seconds until it is answered, also on the next page', async () => {
    board.waiting = [waiting(1)];
    await render();
    expect(audio.beeps).toBe(3);
    expect(await beepsDuring(6_000)).toBe(6);
    await show({ waiting: [waiting(1, { status: 'accepting' })] });
    expect(await beepsDuring(9_000)).toBe(0);
    expect(text()).toContain(t('accepting', { order: 'Yemeksepeti 41' }));
    await show({ waiting: [] });
    expect(h.success).toHaveBeenCalledWith(t('accepted'));
    expect(h.success).toHaveBeenCalledTimes(1);
  });

  it('the platform said no: a warning, never "accepted"', async () => {
    board.waiting = [waiting(1, { status: 'accepting' })];
    await render();
    await show({ waiting: [], alerts: [warning(1, 'accept_failed')] });
    expect(h.success).not.toHaveBeenCalled();
    expect(text()).toContain(t('alerts.accept_failed.title', { order: 'Trendyol Go 41' }));
  });

  it('folded: one red line that still counts and still rings; open again for the next order', async () => {
    board.waiting = [waiting(1), waiting(2, { platform: 'trendyol_go' })];
    await render();
    expect(text()).toContain(t('next', { orderCount: 1, first: 'Trendyol Go 42' }));
    await press(t('minimize'));
    expect(text()).toContain(t('waitingCount', { orderCount: 2 }));
    expect(text()).not.toContain('Kıymalı Pide');
    expect(await beepsDuring(3_000)).toBe(3);
    await press(t('open'));
    expect(text()).toContain('Kıymalı Pide');
    await press(t('minimize'));
    await show({ waiting: [] });
    await show({ waiting: [waiting(3)] });
    expect(text()).toContain('Kıymalı Pide');
  });

  it('payment unknown: accepting waits for the answer and sends it', async () => {
    board.waiting = [waiting(1, { collectType: null, needsCollectType: true })];
    await render();
    expect(button(t('pay.chooseFirst')).disabled).toBe(true);
    await press(t('pay.choice.card'));
    await press(t('minutes', { minutes: 45 }));
    await press(t('accept'));
    expect(h.post.mock.calls).toEqual([[`/platform-orders/${ID(1)}/accept`, { prepMinutes: 45, collectType: 'card' }]]);
  });

  it('rejecting needs a reason, and only those the platform takes are offered', async () => {
    board.waiting = [waiting(1)];
    await render();
    await press(t('reject.open'));
    expect(document.querySelectorAll('[role=radio]')).toHaveLength(2);
    expect(button(t('reject.chooseFirst')).disabled).toBe(true);
    await press(t('reason.closed'));
    await press(t('reject.confirm'));
    expect(h.post.mock.calls).toEqual([[`/platform-orders/${ID(1)}/reject`, { reason: 'closed' }]]);
  });

  it('what was chosen for one order is not carried to the next', async () => {
    board.waiting = [waiting(1), waiting(2)];
    await render();
    await press(t('reject.open'));
    await press(t('reason.closed'));
    await show({ waiting: [waiting(2)] });
    expect(text()).toContain('Yemeksepeti 42');
    expect(button(t('accept')).disabled).toBe(false);
  });

  it('a cancellation is being checked: no button works, it is silent, and it does not hold up the next order', async () => {
    board.waiting = [waiting(1, { cancelBeingChecked: true })];
    await render();
    expect(text()).toContain(t('cancelBeingChecked'));
    expect(button(t('accept')).disabled).toBe(true);
    expect(audio.beeps).toBe(0);
    await show({ waiting: [waiting(1, { cancelBeingChecked: true }), waiting(2)] });
    expect(text()).toContain('Yemeksepeti 42');
    expect(button(t('accept')).disabled).toBe(false);
  });

  it('somebody else was faster: said in words, and the list is read again', async () => {
    board.waiting = [waiting(1)];
    await render();
    h.post.mockRejectedValue(refused(409, 'PLATFORM_ORDER_NOT_PENDING'));
    const reads = h.get.mock.calls.length;
    await press(t('accept'));
    expect(h.error).toHaveBeenCalledWith(i18n.t('error.PLATFORM_ORDER_NOT_PENDING'));
    expect(h.get.mock.calls.length).toBeGreaterThan(reads);
  });

  it('the clock of this computer is ten minutes fast: the remaining time is still right', async () => {
    const server = Date.now();
    board.waiting = [waiting(1, { expiresAt: new Date(server + 300_500).toISOString() })];
    h.get.mockImplementation(() => Promise.resolve({ data: { data: { ...board, asOf: new Date(Date.now() - 600_000).toISOString() } } }));
    vi.setSystemTime(server + 600_000);
    await render();
    expect(text()).toMatch(/(5:00|4:59)/);
  });

  it('no limit named (Trendyol Go): says when it arrived instead', async () => {
    board.waiting = [waiting(1, { expiresAt: null })];
    await render();
    expect(text()).toContain(t('arrived', { minutes: 2 }));
    expect(text()).not.toContain(t('timeLeft'));
  });
});

describe('the browser keeps it silent', () => {
  it('says so, and one click brings the sound', async () => {
    Object.assign(audio, { state: 'suspended', allowed: false });
    board.waiting = [waiting(1)];
    await render();
    await beepsDuring(500);
    expect(audio.beeps).toBe(0);
    expect(text()).toContain(t('soundBlocked'));
    audio.allowed = true;
    await press(t('soundBlocked'));
    expect(text()).not.toContain(t('soundBlocked'));
    expect(await beepsDuring(3_000)).toBe(3);
  });
});

describe('who and when', () => {
  it('waiter: nothing is even asked', async () => {
    board.waiting = [waiting(1)];
    await render('waiter');
    expect(h.get).not.toHaveBeenCalled();
    expect(text()).toBe('');
  });

  it('a server without delivery platforms: asked once, then never again (K12.1)', async () => {
    h.get.mockRejectedValue(refused(404, 'NOT_FOUND'));
    await render();
    await act(async () => h.sockets.get('connect')?.());
    await act(async () => vi.advanceTimersByTimeAsync(120_000));
    expect(h.get).toHaveBeenCalledTimes(1);
    expect(text()).toBe('');
  });

  it('without a shop nothing is polled; with one every ten seconds, the event only makes it faster', async () => {
    board.connected = false;
    await render();
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(h.get).toHaveBeenCalledTimes(1);
    await show({ connected: true });
    const before = h.get.mock.calls.length;
    await act(async () => vi.advanceTimersByTimeAsync(30_500));
    expect(h.get.mock.calls.length - before).toBe(3);
  });
});

describe('warnings', () => {
  it('heard once, closed by "Gördüm" with the time of the reading', async () => {
    board.alerts = [warning(1, 'no_answer')];
    await render();
    expect(audio.beeps).toBe(3);
    expect(await beepsDuring(30_000)).toBe(0);
    const read = (await (h.get.mock.results.at(-1)!.value as Promise<{ data: { data: PlatformOrderBoard } }>)).data.data.asOf;
    await press(t('alerts.seen'));
    expect(h.post.mock.calls).toEqual([['/platform-orders/acknowledge', { ids: [ID(1)], asOf: read }]]);
  });

  it.each(['no_answer', 'accept_failed', 'bill_failed', 'reject_failed', 'handled_elsewhere', 'rejected_locked', 'cancelled', 'cancelled_delivered', 'cancel_unconfirmed', 'cancel_refused', 'stage_failed'] as const)(
    '%s has its own words',
    async (kind) => {
      board.alerts = [warning(1, kind)];
      await render();
      expect(text()).toContain(t(`alerts.${kind}.title`, { order: 'Trendyol Go 41' }));
      expect(text()).not.toContain('platformOrders.');
    },
  );

  it('cancelled while it was being cooked: says that the kitchen must stop', async () => {
    board.alerts = [warning(1, 'cancelled', { hadBill: true })];
    await render();
    expect(text()).toContain(t('alerts.cancelled_in_kitchen.title', { order: 'Trendyol Go 41' }));
  });

  it('on the road: no "Gördüm"; the admin closes it after a question, the cashier is told who can', async () => {
    board.alerts = [warning(1, 'cancelled_on_road')];
    await render('cashier');
    expect(text()).toContain(t('closeOnRoad.adminOnly'));
    expect(text()).not.toContain(t('alerts.seen'));
    await render('admin');
    await press(t('closeOnRoad.open'));
    expect(h.post).not.toHaveBeenCalled();
    const confirm = Array.from(document.querySelectorAll<HTMLButtonElement>('[role=dialog] button')).find((b) => b.textContent === t('closeOnRoad.confirm'))!;
    await act(async () => confirm.click());
    expect(h.post.mock.calls[0]?.[0]).toBe(`/platform-orders/${ID(1)}/close-on-road`);
  });

  it('many: the newest two, the rest on demand', async () => {
    board.alerts = [1, 2, 3, 4, 5].map((n) => warning(n, 'no_answer'));
    await render();
    expect(document.querySelectorAll('li')).toHaveLength(2);
    expect(text()).toContain('Trendyol Go 45');
    expect(text()).not.toContain('Trendyol Go 41');
    await press(t('alerts.more', { alertCount: 3 }));
    expect(document.querySelectorAll('li')).toHaveLength(5);
  });

  it('accepted automatically: one short beep, one line, and a button to stop it', async () => {
    board.alerts = [warning(1, 'auto_accepted'), warning(2, 'auto_accepted')];
    await render();
    expect(audio.beeps).toBe(1);
    expect(text()).toContain(t('auto.title', { order: 'Trendyol Go 42' }));
    expect(text()).toContain(t('auto.more', { orderCount: 1 }));
    await press(t('auto.stop'));
    expect(h.post.mock.calls[0]?.[0]).toBe(`/platform-connections/${ID(900)}/stop-auto-accept`);
  });
});

it('cancelling an accepted order asks for a reason; without one the platform takes, it says what to do', async () => {
  const dialog = (reasons: Array<'late'>): JSX.Element => <PlatformCancelDialog orderId={ID(1)} name="Yemeksepeti 41" reasons={reasons} open onOpenChange={() => undefined} />;
  await render('cashier', dialog([]));
  expect(text()).toContain(t('cancel.notPossible'));
  await render('cashier', dialog(['late']));
  await press(t('reason.late'));
  await press(t('cancel.confirm'));
  expect(h.post.mock.calls).toEqual([[`/platform-orders/${ID(1)}/cancel`, { reason: 'late' }]]);
});
