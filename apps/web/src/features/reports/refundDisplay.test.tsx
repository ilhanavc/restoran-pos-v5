/**
 * @vitest-environment jsdom
 *
 * ADR-063 K8 — refunds on the report screens: net as the big number, a day with
 * refunds but no sales is not "empty", and no raw reason code reaches the screen.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}

const apiGet = vi.hoisted(() => vi.fn());
vi.mock('../../lib/api', () => ({ api: { get: apiGet } }));

const i18n = (await import('../../i18n/init')).default;
const { PaymentDistributionPanel } = await import('../dashboard/components/PaymentDistributionPanel');
const { AnomaliesDetailPanel } = await import('./components/AnomaliesDetailPanel');
const { TrendPanel } = await import('./components/TrendPanel');
const { netOfRefunds } = await import('../dashboard/lib/refunds');
const { formatTryFromCents } = await import('../dashboard/lib/format');

let container: HTMLDivElement;
let root: Root;
beforeEach(async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  await i18n.changeLanguage('tr');
  apiGet.mockReset();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function show(panel: JSX.Element, data: unknown): Promise<string> {
  apiGet.mockResolvedValue({ data: { data } });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(<QueryClientProvider client={client}>{panel}</QueryClientProvider>);
  });
  for (let i = 0; i < 5; i++) await act(async () => new Promise((r) => setTimeout(r, 0)));
  return container.textContent ?? '';
}

describe('revenue card text', () => {
  const t = i18n.t.bind(i18n);
  it('without refunds: the plain total, no extra line', () => {
    expect(netOfRefunds(t, { grossCents: 4000, refundCents: 0, discountCents: 0 })).toEqual({
      value: formatTryFromCents(4000),
    });
  });
  it('with refunds: what is left, and how much went back', () => {
    expect(netOfRefunds(t, { grossCents: 4000, refundCents: 6500, discountCents: 0 })).toEqual({
      value: formatTryFromCents(-2500),
      note: `İade düşüldü: ${formatTryFromCents(6500)}`,
    });
  });
});

describe('payment distribution', () => {
  it('only refunds today → still shown, with the net total', async () => {
    const text = await show(<PaymentDistributionPanel />, {
      segments: [],
      totalCents: 0,
      refunds: [{ paymentType: 'cash', count: 2, totalCents: 3500 }],
      refundCents: 3500,
      asOf: 'x',
    });
    expect(text).not.toContain(i18n.t('dashboard.empty.noPaymentToday'));
    expect(text).toContain(i18n.t('reports.refundOfType', { type: 'Nakit' }));
    expect(text).toContain(`${i18n.t('reports.afterRefunds')}${formatTryFromCents(-3500)}`);
  });

  it('sales and refunds → the gross subtotal stands between shares and net', async () => {
    const text = await show(<PaymentDistributionPanel />, {
      segments: [{ paymentType: 'cash', totalCents: 10000, count: 1, sharePct: 100 }],
      totalCents: 10000,
      refunds: [{ paymentType: 'card', count: 1, totalCents: 2500 }],
      refundCents: 2500,
      asOf: 'x',
    });
    expect(text).toContain(`${i18n.t('reports.salesTotal')}${formatTryFromCents(10000)}`);
    expect(text).toContain(`${i18n.t('reports.afterRefunds')}${formatTryFromCents(7500)}`);
  });

  it('no sales and no refunds → the empty message', async () => {
    const text = await show(<PaymentDistributionPanel />, {
      segments: [],
      totalCents: 0,
      refunds: [],
      refundCents: 0,
      asOf: 'x',
    });
    expect(text).toContain(i18n.t('dashboard.empty.noPaymentToday'));
  });

  it('sales without refunds → the panel as before', async () => {
    const text = await show(<PaymentDistributionPanel />, {
      segments: [{ paymentType: 'cash', totalCents: 10000, count: 1, sharePct: 100 }],
      totalCents: 10000,
      refunds: [],
      refundCents: 0,
      asOf: 'x',
    });
    expect(text).toContain(`${i18n.t('dashboard.total')}${formatTryFromCents(10000)}`);
    expect(text).not.toContain(i18n.t('reports.salesTotal'));
  });
});

describe('trend panel', () => {
  const point = { date: '2026-01-10', orderCount: 1, averageBillCents: 0, channels: [], paymentTypes: [] };
  async function trend(sales: number, refunds: number): Promise<string> {
    apiGet.mockImplementation((path: string) => {
      if (path.startsWith('/reports/trend/daily')) {
        return Promise.resolve({
          data: {
            data: {
              points: [{ ...point, revenueCents: sales }, { ...point, date: '2026-01-11', revenueCents: 0 }],
              totalRevenueCents: sales,
              refundCents: refunds,
              totalOrderCount: 1,
            },
          },
        });
      }
      if (path.startsWith('/reports/trend/payment-mix')) {
        return Promise.resolve({
          data: { data: { points: [{ ...point, totalCents: sales }], totalCents: sales, refundCents: refunds } },
        });
      }
      return Promise.reject(new Error('not needed'));
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <TrendPanel value="last7" onChange={() => undefined} />
        </QueryClientProvider>,
      );
    });
    for (let i = 0; i < 5; i++) await act(async () => new Promise((r) => setTimeout(r, 0)));
    return container.textContent ?? '';
  }
  const count = (text: string, part: string): number => text.split(part).length - 1;

  it('total and average are net and say so, both charts are marked gross', async () => {
    const text = await trend(10000, 2500);
    expect(text).toContain(formatTryFromCents(7500));
    expect(text).toContain(formatTryFromCents(3750)); // two days
    expect(text).toContain(i18n.t('reports.refundNote', { amount: formatTryFromCents(2500) }));
    expect(count(text, i18n.t('reports.beforeRefunds'))).toBe(2);
  });

  it('without refunds nothing is added', async () => {
    const text = await trend(10000, 0);
    expect(text).toContain(formatTryFromCents(10000));
    expect(text).not.toContain(i18n.t('reports.refundDeducted'));
    expect(text).not.toContain(i18n.t('reports.beforeRefunds'));
  });

  it('a period with refunds but no payments still shows the refunds in both sections', async () => {
    const text = await trend(0, 2500);
    expect(text).toContain(formatTryFromCents(-2500));
    expect(count(text, i18n.t('reports.refundNote', { amount: formatTryFromCents(2500) }))).toBe(2);
  });
});

describe('cancellations and corrections', () => {
  it('a refund shows its reason in Turkish, never the code', async () => {
    const detail = { orderId: 'o', amountCents: 1000, occurredAt: '2026-12-25T10:00:00.000Z', actorUserId: null };
    const text = await show(<AnomaliesDetailPanel />, {
      details: [
        { ...detail, type: 'refund', reason: 'not_delivered' },
        { ...detail, type: 'item_void', reason: 'Kaşarlı Pide' },
      ],
    });
    expect(text).toContain('İade');
    expect(text).toContain(i18n.t('reports.refundReason.not_delivered'));
    expect(text).not.toContain('not_delivered');
    expect(text).toContain('Kaşarlı Pide');
  });

  it('every reason the server accepts has a Turkish text', async () => {
    const { RefundReasonSchema } = await import('@restoran-pos/shared-types');
    for (const code of RefundReasonSchema.options) {
      expect(i18n.exists(`reports.refundReason.${code}`), code).toBe(true);
    }
  });
});
