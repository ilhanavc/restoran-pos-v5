/**
 * @vitest-environment jsdom
 *
 * ADR-004 Amendment 15 PR-3 (K6/K7) — lost kitchen ticket strip: who sees it,
 * what each row says, folding, "Gördüm" closing only the listed ids, reprint,
 * and refetching on socket (re)connect / `print_alerts.changed`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { PrintAlertDto } from '@restoran-pos/shared-types';

const apiGet = vi.fn();
const apiPost = vi.fn();
vi.mock('../../lib/api', () => ({
  api: {
    get: (...args: unknown[]) => apiGet(...args) as unknown,
    post: (...args: unknown[]) => apiPost(...args) as unknown,
  },
}));

// Socket handlers are captured so a test can fire `connect` / the event.
const socketHandlers = new Map<string, () => void>();
vi.mock('../../lib/socket', () => ({
  useSocketEvent: (event: string, handler: () => void) => {
    socketHandlers.set(event, handler);
  },
}));

const toastSuccess = vi.fn();
const toastError = vi.fn();
vi.mock('sonner', () => ({
  toast: {
    success: (...args: unknown[]) => toastSuccess(...args) as unknown,
    error: (...args: unknown[]) => toastError(...args) as unknown,
  },
}));

const i18n = (await import('../../i18n/init')).default;
const { PrintAlertBanner } = await import('./PrintAlertBanner');
const { useAuthStore } = await import('../../store/auth');

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

const t = (key: string, opts: Record<string, unknown> = {}): string => i18n.t(key, opts);

function asRole(role: 'admin' | 'cashier' | 'waiter' | 'kitchen'): void {
  useAuthStore.getState().setAuth('token', {
    id: 'u-1',
    email: 'kasa@example.test',
    tenantId: 't-1',
    role,
  });
}

let seq = 0;
function buildAlert(partial: Partial<PrintAlertDto> = {}): PrintAlertDto {
  seq += 1;
  return {
    jobId: `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
    kind: 'kitchen',
    variant: 'order',
    orderId: '10000000-0000-4000-8000-000000000001',
    orderNo: 40 + seq,
    orderType: 'dine_in',
    tableLabel: '5',
    areaLabel: 'Bahçe',
    failedAt: '2026-12-01T09:30:00.000Z',
    lastError: 'TCP timeout',
    reprintOf: null,
    reprintable: true,
    ...partial,
  };
}

function respond(alerts: PrintAlertDto[]): void {
  apiGet.mockResolvedValue({ data: { data: { alerts } } });
}

function render(): void {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  act(() => {
    root.render(
      <QueryClientProvider client={client}>
        <PrintAlertBanner />
      </QueryClientProvider>,
    );
  });
}

async function flush(turns = 5): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

function buttonByText(text: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button')).find(
    (button) => button.textContent === text,
  );
}

function click(element: HTMLElement | undefined): void {
  if (element === undefined) throw new Error('element not found');
  act(() => {
    element.click();
  });
}

beforeEach(() => {
  apiGet.mockReset();
  apiPost.mockReset();
  toastSuccess.mockReset();
  toastError.mockReset();
  socketHandlers.clear();
  asRole('cashier');
  container = document.createElement('div');
  document.body.appendChild(container);
  act(() => {
    root = createRoot(container);
  });
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  useAuthStore.getState().clearAuth();
});

describe('PrintAlertBanner — visibility', () => {
  it('waiter → no request, nothing rendered', async () => {
    asRole('waiter');
    respond([buildAlert()]);
    render();
    await flush();

    expect(apiGet).not.toHaveBeenCalled();
    expect(container.innerHTML).toBe('');
  });

  it('kitchen → no request, nothing rendered', async () => {
    asRole('kitchen');
    respond([buildAlert()]);
    render();
    await flush();

    expect(apiGet).not.toHaveBeenCalled();
    expect(container.innerHTML).toBe('');
  });

  it('cashier with an empty list → nothing rendered', async () => {
    respond([]);
    render();
    await flush();

    expect(apiGet).toHaveBeenCalledWith('/print-alerts');
    expect(container.innerHTML).toBe('');
  });

  it('admin with an alert → strip shown', async () => {
    asRole('admin');
    respond([buildAlert()]);
    render();
    await flush();

    expect(container.querySelector('[role="alert"]')?.textContent).toContain(t('printAlert.title'));
  });
});

describe('PrintAlertBanner — rows', () => {
  it('dine-in row: order no · table (area) · station · time; title carries the count; lastError never shown', async () => {
    const alert = buildAlert({
      orderNo: 42,
      tableLabel: '5',
      areaLabel: 'Bahçe',
      kind: 'grill',
    });
    respond([alert]);
    render();
    await flush();

    const text = container.textContent ?? '';
    expect(text).toContain(t('printAlert.count', { jobCount: 1 }));
    expect(text).toContain(t('printAlert.orderNo', { orderNo: 42 }));
    expect(text).toContain(t('printAlert.tableWithArea', { table: '5', area: 'Bahçe' }));
    expect(text).toContain(t('printAlert.station.grill'));
    expect(text).not.toContain(t('printAlert.cancelTicket'));
    expect(text).not.toContain('TCP timeout');
  });

  it('takeaway/delivery → "Paket"; cancel variants carry the cancel-ticket label', async () => {
    respond([
      buildAlert({
        orderType: 'takeaway',
        tableLabel: null,
        areaLabel: null,
        variant: 'item-cancel',
      }),
      buildAlert({
        orderType: 'delivery',
        tableLabel: null,
        areaLabel: null,
        variant: 'order-cancel',
      }),
    ]);
    render();
    await flush();

    const rows = Array.from(container.querySelectorAll('li'));
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.textContent).toContain(t('printAlert.takeaway'));
      expect(row.textContent).toContain(t('printAlert.cancelTicket'));
    }
  });

  it('reprintOf set → "printed again, failed again" note', async () => {
    respond([buildAlert({ reprintOf: '20000000-0000-4000-8000-000000000001' })]);
    render();
    await flush();

    expect(container.textContent).toContain(t('printAlert.reprintFailedAgain'));
  });

  it('reprintable false → no "Tekrar bas" button on that row', async () => {
    respond([buildAlert({ reprintable: false }), buildAlert()]);
    render();
    await flush();

    const rows = Array.from(container.querySelectorAll('li'));
    expect(rows[0]?.querySelector('button')).toBeNull();
    expect(rows[0]?.textContent).toContain(t('printAlert.orderCancelled'));
    expect(rows[1]?.querySelector('button')?.textContent).toBe(t('printAlert.reprint'));
  });

  it('more than 3 rows fold behind "+N daha" and unfold on click', async () => {
    respond([buildAlert(), buildAlert(), buildAlert(), buildAlert(), buildAlert()]);
    render();
    await flush();

    expect(container.querySelectorAll('li')).toHaveLength(3);
    click(buttonByText(t('printAlert.more', { jobCount: 2 })));
    expect(container.querySelectorAll('li')).toHaveLength(5);
    click(buttonByText(t('printAlert.less')));
    expect(container.querySelectorAll('li')).toHaveLength(3);
  });
});

describe('PrintAlertBanner — actions', () => {
  it('"Gördüm" sends only the rows on screen (folded ones stay open), once on a double click', async () => {
    const alerts = [buildAlert(), buildAlert(), buildAlert(), buildAlert()];
    respond(alerts);
    let resolvePost: (value: unknown) => void = () => undefined;
    apiPost.mockReturnValue(new Promise((resolve) => (resolvePost = resolve)));
    render();
    await flush();

    const ack = buttonByText(t('printAlert.acknowledge'));
    click(ack);
    await flush(1);
    expect(ack?.disabled).toBe(true);
    click(ack);
    await flush(1);

    expect(apiPost).toHaveBeenCalledTimes(1);
    const shown = alerts.slice(0, 3).map((alert) => alert.jobId);
    expect(apiPost).toHaveBeenCalledWith('/print-alerts/acknowledge', { jobIds: shown });

    // The folded 4th alert was never seen: it stays and moves up.
    respond(alerts.slice(3));
    await act(async () => {
      resolvePost({ data: { data: { acknowledgedJobIds: shown } } });
      await Promise.resolve();
    });
    await flush();
    expect(container.querySelectorAll('li')).toHaveLength(1);
  });

  it('"Tekrar bas" posts the row job id, shows "Basılıyor…" while pending, toasts on success', async () => {
    const alert = buildAlert();
    respond([alert]);
    let resolvePost: (value: unknown) => void = () => undefined;
    apiPost.mockReturnValue(new Promise((resolve) => (resolvePost = resolve)));
    render();
    await flush();

    click(buttonByText(t('printAlert.reprint')));
    await flush(1);

    const pending = buttonByText(t('printAlert.reprinting'));
    expect(pending?.disabled).toBe(true);
    expect(apiPost).toHaveBeenCalledWith(`/print-alerts/${alert.jobId}/reprint`);

    await act(async () => {
      resolvePost({
        data: {
          data: {
            reprintJobId: '30000000-0000-4000-8000-000000000001',
            created: true,
          },
        },
      });
      await Promise.resolve();
    });
    await flush();
    expect(toastSuccess).toHaveBeenCalledWith(t('printAlert.reprintSent'), expect.anything());
  });

  it('reprint 409 PRINT_ALERT_NOT_REPRINTABLE → Turkish error toast', async () => {
    const { AxiosError } = await import('axios');
    respond([buildAlert()]);
    const err = new AxiosError('conflict');
    err.response = {
      status: 409,
      data: { error: { code: 'PRINT_ALERT_NOT_REPRINTABLE' } },
    } as never;
    apiPost.mockRejectedValue(err);
    render();
    await flush();

    click(buttonByText(t('printAlert.reprint')));
    await flush();

    expect(toastError).toHaveBeenCalledWith(t('error.PRINT_ALERT_NOT_REPRINTABLE'));
  });
});

describe('PrintAlertBanner — realtime (K7)', () => {
  it('socket connect and print_alerts.changed both refetch the list', async () => {
    respond([buildAlert()]);
    render();
    await flush();
    expect(apiGet).toHaveBeenCalledTimes(1);

    await act(async () => {
      socketHandlers.get('connect')?.();
      await Promise.resolve();
    });
    await flush();
    expect(apiGet).toHaveBeenCalledTimes(2);

    await act(async () => {
      socketHandlers.get('print_alerts.changed')?.();
      await Promise.resolve();
    });
    await flush();
    expect(apiGet).toHaveBeenCalledTimes(3);
  });
});
