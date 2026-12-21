/**
 * @vitest-environment jsdom
 *
 * Audit N-129 — a failed request must not look like "no open takeaway orders":
 * the cashier would miss orders that are waiting.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';

const h = vi.hoisted(() => ({
  query: {} as { data?: unknown[]; isPending: boolean; isError: boolean; refetch: () => void },
}));
vi.mock('../api', () => ({
  useOpenTakeawayOrders: () => h.query,
  useOpenTakeawayRealtimeInvalidate: () => () => undefined,
}));
vi.mock('../../../lib/socket', () => ({ useSocketEvent: () => undefined }));
vi.mock('./TakeawayOrderCard', () => ({
  TakeawayOrderCard: (p: { order: { id: string } }) => <div>{p.order.id}</div>,
}));

const i18n = (await import('../../../i18n/init')).default;
const { OpenTakeawayOrdersPanel } = await import('./OpenTakeawayOrdersPanel');
const t = (key: string): string => String(i18n.t(key as never));

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}

let container: HTMLDivElement;
let root: Root;
const refetch = vi.fn();

function render(query: { data?: unknown[]; isPending?: boolean; isError?: boolean }): void {
  h.query = { isPending: false, isError: false, refetch, ...query };
  act(() =>
    root.render(
      <MemoryRouter>
        <OpenTakeawayOrdersPanel />
      </MemoryRouter>,
    ),
  );
}

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  refetch.mockReset();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('OpenTakeawayOrdersPanel (audit N-129)', () => {
  it('failed load: shows the error with retry, never the empty text', () => {
    render({ isError: true });
    expect(container.textContent).not.toContain(t('takeaway.panel.empty'));
    expect(container.textContent).toContain(t('takeaway.panel.loadFailed'));
    act(() => container.querySelector('button')!.click());
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it('failed refresh of a list that was empty: also an error (it may no longer be empty)', () => {
    render({ data: [], isError: true });
    expect(container.textContent).not.toContain(t('takeaway.panel.empty'));
    expect(container.textContent).toContain(t('takeaway.panel.loadFailed'));
  });

  it('failed refresh keeps showing the known orders', () => {
    render({ data: [{ id: 'order-1' }], isError: true });
    expect(container.textContent).toContain('order-1');
  });

  it('loaded and empty: empty text', () => {
    render({ data: [] });
    expect(container.textContent).toContain(t('takeaway.panel.empty'));
  });
});
