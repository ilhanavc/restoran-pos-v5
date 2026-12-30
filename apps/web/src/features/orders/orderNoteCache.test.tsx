/**
 * @vitest-environment jsdom
 *
 * ADR-067 Amd8 — saving the note of a platform order must not bring back the amounts of the
 * sale: the difference to what is shown is the share of the platform.
 */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ patch: vi.fn() }));
vi.mock('../../lib/api', () => ({ api: { patch: h.patch } }));

const { useUpdateOrderNote } = await import('./api');

it('keeps the shown amounts and the platform, takes the note', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const qc = new QueryClient();
  const shown = { id: 'o1', total_cents: 40000, discount_cents: 8000, platform_label: 'Yemeksepeti 7', note: null };
  qc.setQueryData(['orders', 'o1'], { order: shown, items: [] });
  h.patch.mockResolvedValue({
    data: { data: { order: { id: 'o1', total_cents: 43000, discount_cents: 5000, note: 'Zil bozuk' }, items: [] } },
  });

  let save: ReturnType<typeof useUpdateOrderNote> | undefined;
  function Probe(): null {
    save = useUpdateOrderNote();
    return null;
  }
  const root = createRoot(document.createElement('div'));
  act(() => root.render(<QueryClientProvider client={qc}><Probe /></QueryClientProvider>));
  await act(async () => {
    await save!.mutateAsync({ orderId: 'o1', note: 'Zil bozuk' });
  });

  expect(qc.getQueryData(['orders', 'o1'])).toEqual({ order: { ...shown, note: 'Zil bozuk' }, items: [] });
  act(() => root.unmount());
});
