/**
 * @vitest-environment jsdom
 *
 * ADR-064 K8 / ADR-015 Amd16 — discounts on the report screens: revenue is already
 * after them, so the number does not move; lists made of items say they are not.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}

const apiGet = vi.hoisted(() => vi.fn());
vi.mock('../../lib/api', () => ({ api: { get: apiGet } }));
vi.mock('../../components/layout/AppShell', () => ({
  AppShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

const i18n = (await import('../../i18n/init')).default;
const { AnomaliesDetailPanel } = await import('./components/AnomaliesDetailPanel');
const { TrendPanel } = await import('./components/TrendPanel');
const { netOfRefunds } = await import('../dashboard/lib/refunds');
const { formatTryFromCents } = await import('../dashboard/lib/format');
const ReportsPage = (await import('./ReportsPage')).default;
const DashboardPage = (await import('../dashboard/DashboardPage')).default;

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

/** Every path not named here fails; the panel then shows its own error text. */
async function show(ui: JSX.Element, answers: Record<string, unknown>): Promise<void> {
  apiGet.mockImplementation((path: string) => {
    const hit = Object.entries(answers).find(([p]) => path.startsWith(p));
    return hit === undefined
      ? Promise.reject(new Error(path))
      : Promise.resolve({ data: { data: hit[1] } });
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter>{ui}</MemoryRouter>
      </QueryClientProvider>,
    );
  });
  for (let i = 0; i < 5; i++) await act(async () => new Promise((r) => setTimeout(r, 0)));
}
/** Titles of the sections that carry this line under them. */
const sectionsSaying = (text: string): string[] =>
  Array.from(container.querySelectorAll('section'))
    .filter((s) => s.querySelector('header')?.textContent?.includes(text) === true)
    .map((s) => s.querySelector('h2')?.textContent ?? '');

const BEFORE = 'İndirimler düşülmeden';
const NOTE = `İndirim düşüldü: ${formatTryFromCents(2333)}`;

describe('revenue card text', () => {
  const t = i18n.t.bind(i18n);
  it('a discount is named, the number stays', () => {
    expect(netOfRefunds(t, { grossCents: 21000, refundCents: 0, discountCents: 2333 })).toEqual({
      value: formatTryFromCents(21000),
      note: NOTE,
    });
  });
  it('with a refund too: only the refund comes off', () => {
    expect(netOfRefunds(t, { grossCents: 21000, refundCents: 1000, discountCents: 2333 })).toEqual({
      value: formatTryFromCents(20000),
      note: `İade düşüldü: ${formatTryFromCents(1000)}\n${NOTE}`,
    });
  });
});

for (const [name, page, sections] of [
  ['Raporlar', <ReportsPage key="r" />, ['dashboard.panels.topSelling', 'reports.tables.categorySales.title']],
  ['Ana sayfa', <DashboardPage key="d" />, ['dashboard.panels.topSelling']],
] as const) {
  describe(name, () => {
    const revenue = (discountCents: number): Record<string, unknown> => ({
      '/reports/kpi/today-revenue': { totalRevenueCents: 21000, refundCents: 0, discountCents },
    });

    it('names the discount and marks only the item lists', async () => {
      await show(page, revenue(2333));
      expect(container.textContent).toContain(formatTryFromCents(21000));
      expect(container.textContent).toContain(NOTE);
      expect(sectionsSaying(BEFORE)).toEqual(sections.map((k) => i18n.t(k)));
    });

    it('without discounts nothing is added', async () => {
      await show(page, revenue(0));
      expect(container.textContent).toContain(formatTryFromCents(21000));
      expect(container.textContent).not.toContain('İndirim');
    });
  });
}

describe('trend panel', () => {
  const answers = (discountCents: number): Record<string, unknown> => ({
    '/reports/trend/daily': {
      points: [{ date: '2026-12-26', revenueCents: 21000, orderCount: 1, averageBillCents: 0, channels: [] }],
      totalRevenueCents: 21000,
      totalOrderCount: 1,
      refundCents: 0,
      discountCents,
    },
    '/reports/trend/product-mix': {
      entities: [{ entityId: null, entityName: null, qty: 1, revenueCents: 23333 }],
      points: [],
    },
  });

  it('names the discount; the product list says it is before discounts', async () => {
    await show(<TrendPanel value="last7" onChange={() => undefined} />, answers(2333));
    const text = container.textContent ?? '';
    expect(text).toContain(NOTE);
    expect(text.split(BEFORE).length - 1).toBe(1);
    expect(text.indexOf(BEFORE)).toBeGreaterThan(text.indexOf(i18n.t('reports.trend.mix.title')));
  });

  it('without discounts nothing is added', async () => {
    await show(<TrendPanel value="last7" onChange={() => undefined} />, answers(0));
    expect(container.textContent).toContain(formatTryFromCents(23333));
    expect(container.textContent).not.toContain('İndirim');
  });
});

describe('cancellations and corrections', () => {
  it('a discount shows who gave it', async () => {
    await show(<AnomaliesDetailPanel />, {
      '/reports/anomalies': {
        details: [
          {
            type: 'discount',
            orderId: 'o',
            amountCents: 2333,
            reason: null,
            occurredAt: '2026-12-26T10:00:00.000Z',
            actorUserId: null,
            actorName: 'Kasiyer Ayşe',
          },
        ],
      },
    });
    expect(container.querySelector('li')?.textContent).toMatch(/^İndirim.*23,33.* · Kasiyer Ayşe$/);
  });
});
