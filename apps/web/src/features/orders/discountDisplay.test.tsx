/**
 * @vitest-environment jsdom
 *
 * ADR-064 PR-5 — the discount on the order screen, the closed bill and the payment
 * window, and the message when a discounted bill cannot be merged or moved.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { formatMoney } from '@restoran-pos/shared-domain';

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}

const apiGet = vi.hoisted(() => vi.fn());
vi.mock('../../lib/api', async (original) => ({
  ...(await original<object>()),
  api: { get: apiGet },
}));

const i18n = (await import('../../i18n/init')).default;
const { BottomActionBar } = await import('./components/BottomActionBar');
const { ClosedOrderDetailModal } = await import('../reports/components/ClosedOrderDetailModal');
const { DetailedPaymentModal } = await import('../payment/components/DetailedPaymentModal');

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

const base = {
  id: 'i',
  product_name: 'Pide',
  quantity: 1,
  status: 'sent',
  is_comped: false,
  attributes: [],
  note: null,
  variant_name_snapshot: null,
  created_at: '2026-12-26T10:00:00.000Z',
  created_by_name: null,
};
const ITEMS = [
  { ...base, id: 'a', unit_price_cents: 23333, total_cents: 23333 },
  { ...base, id: 'b', product_name: 'Künefe', unit_price_cents: 9000, total_cents: 9000, is_comped: true },
];
const TEN = { discount_type: 'percent', discount_value: 10, discount_cents: 2333, total_cents: 21000 };
const PLAIN = { discount_type: null, discount_value: null, discount_cents: 0, total_cents: 23333 };

async function show(ui: JSX.Element, order: object = PLAIN): Promise<string> {
  apiGet.mockImplementation((path: string) => {
    const total = (order as typeof TEN).total_cents;
    if (path.includes('split-state')) {
      return Promise.resolve({
        data: {
          data: {
            order: { id: 'o', status: 'open', table_id: 't', ...order },
            items: [],
            allocations: [],
            totals: {
              order_total_cents: total,
              paid_total_cents: 0,
              remaining_total_cents: total,
              items_remaining_gross_cents: 23333,
              items_remaining_net_cents: total,
              has_unallocated_payments: false,
            },
          },
        },
      });
    }
    if (path.startsWith('/orders/')) {
      return Promise.resolve({ data: { data: { order: { id: 'o', ...order }, items: ITEMS } } });
    }
    return Promise.reject(new Error(path));
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => root.render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>));
  for (let i = 0; i < 5; i++) await act(async () => new Promise((r) => setTimeout(r, 0)));
  return document.body.textContent ?? '';
}
const BLOCK = `Ara toplam${formatMoney(23333)}İndirim (%10)${formatMoney(-2333)}`;

describe('order screen total', () => {
  const totals = { subtotalCents: 23333, totalCents: 21000 };
  it('the discount stands between the subtotal and the total', async () => {
    expect(await show(<BottomActionBar {...totals} discount={{ cents: 2333, percent: 10 }} />)).toBe(
      `${BLOCK}Toplam${formatMoney(21000)}`,
    );
  });
  it('the shares of a platform and the restaurant together have the name the platform wants', async () => {
    expect(await show(<BottomActionBar {...totals} discount={{ cents: 2333, percent: null, combined: true }} />)).toContain(
      `Toplam İndirim Bedeli${formatMoney(-2333)}`,
    );
  });
  it('one given in TL has no rate; none → no line', async () => {
    expect(await show(<BottomActionBar {...totals} discount={{ cents: 2333, percent: null }} />)).toContain(
      `İndirim${formatMoney(-2333)}`,
    );
    expect(await show(<BottomActionBar {...totals} discount={null} />)).not.toContain('İndirim');
  });
});

describe('closed bill', () => {
  const row = {
    orderId: 'o',
    tableCode: 'M1',
    tableDisplayNo: 1,
    customerName: null,
    totalCents: 0,
    discountCents: 0,
    paidAt: '2026-12-26T10:00:00.000Z',
    paymentTypeMix: [],
    paymentVoidAllowed: false,
    refundedCents: 0,
    refundAllowed: false,
    fromPlatform: false,
  };
  const modal = <ClosedOrderDetailModal order={row} onOpenChange={() => undefined} />;
  it('subtotal − discount = total; a comped item is in neither', async () => {
    expect(await show(modal, TEN)).toContain(`${BLOCK}Toplam${formatMoney(21000)}`);
  });
  it('without a discount: subtotal = total', async () => {
    const text = await show(modal, PLAIN);
    expect(text).toContain(`Ara toplam${formatMoney(23333)}Toplam${formatMoney(23333)}`);
    expect(text).not.toContain('İndirim');
  });
});

describe('payment window', () => {
  const modal = (
    <DetailedPaymentModal open onOpenChange={() => undefined} tableCode="M1" orderId="o" hasTable />
  );
  it('subtotal, discount and then the order total, in that order', async () => {
    expect(await show(modal, TEN)).toContain(`${BLOCK}Sipariş Toplamı${formatMoney(21000)}`);
  });
  it('without a discount nothing is added', async () => {
    const text = await show(modal, PLAIN);
    expect(text).toContain(formatMoney(23333));
    expect(text).not.toMatch(/Ara toplam|İndirim/);
  });
});

it('a merge or a move refused because of a discount has its own message', () => {
  for (const key of ['error.ORDER_HAS_DISCOUNT', 'order.moveItem.errors.ORDER_HAS_DISCOUNT']) {
    expect(i18n.t(key)).toMatch(/indirim/);
  }
});
