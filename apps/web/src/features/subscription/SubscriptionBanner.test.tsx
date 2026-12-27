/**
 * @vitest-environment jsdom
 *
 * ADR-053 PR-5 (K8.2-3) — web subscription banner: which state shows what,
 * admin-only fetch, dismiss rules, the contact line from server config, and
 * the 403 `SUBSCRIPTION_LOCKED` event refreshing the banner.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';

const apiGet = vi.fn();
vi.mock('../../lib/api', () => ({
  api: {
    get: (...args: unknown[]) => apiGet(...args) as unknown,
  },
}));

const i18n = (await import('../../i18n/init')).default;
const { SubscriptionBanner } = await import('./SubscriptionBanner');
const { bannerKindFor } = await import('./api');
const { SUBSCRIPTION_LOCKED_EVENT } = await import('../../lib/subscription-events');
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
    email: 'patron@example.test',
    tenantId: 't-1',
    role,
  });
}

function sub(partial: Record<string, unknown>) {
  return {
    status: 'trial',
    trialEndsAt: null,
    paidUntil: null,
    lockPending: false,
    daysLeft: null,
    ...partial,
  };
}

/** `canExport: false` → the server has no export directory (404, ADR-066). */
function respond(subscription: unknown, support: unknown = null, canExport = false): void {
  apiGet.mockImplementation((url: string) => {
    if (url !== '/account/exports') return Promise.resolve({ data: { data: { subscription, support } } });
    return canExport
      ? Promise.resolve({ data: { data: { exports: [], requestsLeft: 3 } } })
      : Promise.reject(new Error('404'));
  });
}

const callsTo = (url: string): number => apiGet.mock.calls.filter(([called]) => called === url).length;

function render(): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  act(() => {
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <SubscriptionBanner />
        </MemoryRouter>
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

beforeEach(() => {
  apiGet.mockReset();
  asRole('admin');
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

describe('bannerKindFor (ADR-053 K8.2)', () => {
  it('maps each state to the right banner', () => {
    expect(bannerKindFor(null)).toBeNull();
    expect(bannerKindFor(sub({ status: 'complimentary' }) as never)).toBeNull();
    expect(bannerKindFor(sub({ status: 'trial', daysLeft: 10 }) as never)).toBeNull();
    expect(bannerKindFor(sub({ status: 'trial', daysLeft: 3 }) as never)).toBe('trialEnding');
    expect(bannerKindFor(sub({ status: 'trial', daysLeft: 1 }) as never)).toBe('trialEnding');
    expect(bannerKindFor(sub({ status: 'trial', daysLeft: 0, lockPending: true }) as never)).toBe('lockTonight');
    expect(bannerKindFor(sub({ status: 'active', daysLeft: 2 }) as never)).toBeNull();
    expect(bannerKindFor(sub({ status: 'active', lockPending: true }) as never)).toBe('lockTonight');
    expect(bannerKindFor(sub({ status: 'locked' }) as never)).toBe('locked');
  });
});

describe('SubscriptionBanner', () => {
  it('locked → alert with the locked text and the contact line; it cannot be dismissed', async () => {
    respond(sub({ status: 'locked' }), { phone: '0500 000 00 00', email: 'destek@example.test' });
    render();
    await flush();

    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain(t('subscription.banner.locked'));
    expect(alert?.textContent).toContain('0500 000 00 00 · destek@example.test');
    expect(container.querySelector('button')).toBeNull();
    // The export feature is off on this server: no link that leads nowhere.
    expect(container.querySelector('a')).toBeNull();
  });

  it('locked and warned → the day of the deletion, in Turkish; before the warning nothing', async () => {
    respond(sub({ status: 'locked', dataDeletesOn: '2027-03-07' }));
    render();
    await flush();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('verileriniz 7 Mart 2027 tarihinden sonra silinecek');
  });

  it('locked, no date from the server → no word about deletion', async () => {
    respond(sub({ status: 'locked', dataDeletesOn: null }));
    render();
    await flush();
    expect(container.textContent).not.toContain('silinecek');
  });

  it('locked and the export feature is on → a link to "Verilerimi indir"', async () => {
    respond(sub({ status: 'locked' }), null, true);
    render();
    await flush();

    const link = container.querySelector('a');
    expect(link?.getAttribute('href')).toBe('/settings#verilerim');
    expect(link?.textContent).toBe(t('subscription.banner.exportData'));
  });

  it('not locked → the export list is not even asked for', async () => {
    respond(sub({ status: 'trial', daysLeft: 2 }), null, true);
    render();
    await flush();

    expect(callsTo('/account/exports')).toBe(0);
    expect(container.querySelector('a')).toBeNull();
  });

  it('locked without server contact config → a fallback line still says whom to contact', async () => {
    respond(sub({ status: 'locked' }), null);
    render();
    await flush();

    expect(container.textContent).toContain(t('subscription.banner.locked'));
    expect(container.textContent).toContain(t('subscription.banner.contactFallback'));
  });

  it.each([
    ['trial', 'Deneme süreniz bitti'],
    ['active', 'Ödediğiniz süre bitti'],
  ])('period over, lock pending: a %s account reads "%s"', async (status, text) => {
    respond(sub({ status, lockPending: true }));
    render();
    await flush();

    expect(container.querySelector('[role="status"]')?.textContent).toContain(text);
  });

  it('trial ending (2 days) → status banner with the count; the close button hides it', async () => {
    respond(sub({ status: 'trial', daysLeft: 2 }));
    render();
    await flush();

    expect(container.textContent).toContain(t('subscription.banner.trialEnding', { daysLeft: 2 }));
    const close = container.querySelector(`button[aria-label="${t('subscription.banner.close')}"]`);
    expect(close).not.toBeNull();
    act(() => {
      (close as HTMLButtonElement).click();
    });
    expect(container.querySelector('[role="status"]')).toBeNull();
  });

  it('lock pending → the "locked tonight" text', async () => {
    respond(sub({ status: 'trial', daysLeft: 0, lockPending: true }));
    render();
    await flush();

    expect(container.textContent).toContain(t('subscription.banner.lockTonight'));
  });

  it('complimentary / healthy trial → nothing rendered', async () => {
    respond(sub({ status: 'complimentary' }));
    render();
    await flush();
    expect(container.innerHTML).toBe('');
  });

  it('non-admin → the endpoint is never called (it is admin-only)', async () => {
    asRole('waiter');
    respond(sub({ status: 'locked' }));
    render();
    await flush();

    expect(apiGet).not.toHaveBeenCalled();
    expect(container.innerHTML).toBe('');
  });

  it('a 403 SUBSCRIPTION_LOCKED event refreshes the banner at once', async () => {
    respond(sub({ status: 'trial', daysLeft: 10 }));
    render();
    await flush();
    expect(container.innerHTML).toBe('');
    expect(callsTo('/subscription')).toBe(1);

    respond(sub({ status: 'locked' }));
    act(() => {
      window.dispatchEvent(new Event(SUBSCRIPTION_LOCKED_EVENT));
    });
    await flush();

    expect(callsTo('/subscription')).toBe(2);
    expect(container.textContent).toContain(t('subscription.banner.locked'));
  });
});
