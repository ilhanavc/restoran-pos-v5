/**
 * @vitest-environment jsdom
 *
 * ADR-055 PR-5 — `/kayit` signup form: client validation (K2), the bot signals
 * the API reads (K5.2 honeypot + fill time), the one identical "check your
 * email" screen (K1.4), the closed-signup screen (K9 → 404), the inline error
 * codes, and the Amd 2-3 "send again" fallback.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AxiosError, AxiosHeaders, type AxiosResponse } from 'axios';
import { LEGAL_DOCUMENTS, SIGNUP_MIN_FILL_MS } from '@restoran-pos/shared-types';

const apiPost = vi.fn();
vi.mock('../../lib/api', () => ({
  api: { post: (...args: unknown[]) => apiPost(...args) as unknown },
}));

const i18n = (await import('../../i18n/init')).default;
const { default: SignupPage, MAX_RESENDS } = await import('./SignupPage');

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const t = (key: string): string => i18n.t(key);

let container: HTMLDivElement;
let root: Root;
let client: QueryClient;
let now = 1_000_000;

/** Shows the router's current query string (the invite code must be gone). */
function SearchProbe(): JSX.Element {
  return <p data-testid="search-probe">{useLocation().search}</p>;
}

function httpError(status: number, code?: string): AxiosError {
  const response = {
    status,
    statusText: '',
    headers: {},
    config: { headers: new AxiosHeaders() },
    data: code === undefined ? {} : { error: { code } },
  } as AxiosResponse;
  return new AxiosError('request failed', 'ERR_BAD_REQUEST', undefined, undefined, response);
}

async function flush(turns = 5): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function render(url = '/kayit?davet=DAVET-123'): Promise<void> {
  client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[url]}>
          <SignupPage />
          <SearchProbe />
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });
}

function input(id: string): HTMLInputElement {
  const el = container.querySelector<HTMLInputElement>(`#${id}`);
  if (el === null) throw new Error(`missing #${id}`);
  return el;
}

async function type(id: string, value: string): Promise<void> {
  const el = input(id);
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => {
    setter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function click(el: Element): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

async function submit(): Promise<void> {
  const button = container.querySelector('button[type="submit"]');
  if (button === null) throw new Error('missing submit button');
  await click(button);
  await flush();
}

async function fillValid(email = 'patron@ornek.com'): Promise<void> {
  await type('tenantName', 'Lezzet Pide');
  await type('email', email);
  await type('password', 'cok-gizli-sifre');
  await click(input('consent-terms'));
  await click(input('consent-privacy_notice'));
  // Past the K5.2 floor, so the page sends at once (no wait).
  now += SIGNUP_MIN_FILL_MS + 1_000;
}

function buttonByText(text: string): HTMLButtonElement {
  const button = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes(text));
  if (button === undefined) throw new Error(`missing button "${text}"`);
  return button;
}

const text = (): string => container.textContent ?? '';

beforeEach(() => {
  apiPost.mockReset();
  now = 1_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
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
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('SignupPage — form (ADR-055 K2)', () => {
  it('prefills the invite code from ?davet= and starts with both consent boxes unchecked', async () => {
    await render();

    expect(input('inviteCode').value).toBe('DAVET-123');
    expect(input('consent-terms').checked).toBe(false);
    expect(input('consent-privacy_notice').checked).toBe(false);
  });

  it('links each consent box to its own text page, opened in a new tab', async () => {
    await render();

    const links = [...container.querySelectorAll('a')].map((a) => [a.getAttribute('href'), a.target]);
    expect(links).toEqual([
      ['/kayit/metin/kullanim-sozlesmesi', '_blank'],
      ['/kayit/metin/aydinlatma-metni', '_blank'],
    ]);
  });

  it('blocks an empty submit with inline errors and sends nothing', async () => {
    await render('/kayit');

    await submit();

    expect(apiPost).not.toHaveBeenCalled();
    for (const key of [
      'signup.form.tenantName.invalid',
      'signup.form.email.invalid',
      'signup.form.password.invalid',
      'signup.form.inviteCode.required',
      'signup.form.consent.termsRequired',
      'signup.form.consent.privacyRequired',
    ]) {
      expect(text()).toContain(t(key));
    }
  });

  it('refuses a 9-character password and a missing consent', async () => {
    await render();
    await type('tenantName', 'Lezzet Pide');
    await type('email', 'patron@ornek.com');
    await type('password', '123456789');
    await click(input('consent-terms'));

    await submit();

    expect(apiPost).not.toHaveBeenCalled();
    expect(text()).toContain(t('signup.form.password.invalid'));
    expect(text()).toContain(t('signup.form.consent.privacyRequired'));
    expect(text()).not.toContain(t('signup.form.consent.termsRequired'));
  });
});

describe('SignupPage — request body (ADR-055 K5.2, ADR-057 K6.1)', () => {
  it('has an off-screen honeypot out of the tab order and hidden from assistive tech', async () => {
    await render();

    const honeypot = input('website');
    expect(honeypot.tabIndex).toBe(-1);
    expect(honeypot.closest('[aria-hidden="true"]')).not.toBeNull();
  });

  it('posts the fields, the manifest consents, the empty honeypot and the fill time', async () => {
    apiPost.mockResolvedValue({ status: 202, data: { accepted: true } });
    await render();
    await fillValid('Patron@Ornek.com');

    await submit();

    expect(apiPost).toHaveBeenCalledTimes(1);
    expect(apiPost).toHaveBeenCalledWith('/signup', {
      tenantName: 'Lezzet Pide',
      email: 'patron@ornek.com',
      password: 'cok-gizli-sifre',
      inviteCode: 'DAVET-123',
      consents: [
        { kind: 'terms', version: LEGAL_DOCUMENTS.terms.version, sha256: LEGAL_DOCUMENTS.terms.sha256 },
        {
          kind: 'privacy_notice',
          version: LEGAL_DOCUMENTS.privacy_notice.version,
          sha256: LEGAL_DOCUMENTS.privacy_notice.sha256,
        },
      ],
      website: '',
      elapsedMs: SIGNUP_MIN_FILL_MS + 1_000,
    });
  });

  it('removes ?davet= from the address after reading it', async () => {
    await render();

    expect(input('inviteCode').value).toBe('DAVET-123');
    expect(container.querySelector('[data-testid="search-probe"]')?.textContent).toBe('');
  });

  it('keeps no password in the mutation cache once the request is settled', async () => {
    apiPost.mockResolvedValue({ status: 202, data: { accepted: true } });
    await render();
    await fillValid();

    await submit();

    expect(container.querySelector('[data-testid="signup-sent"]')).not.toBeNull();
    expect(JSON.stringify(client.getMutationCache().getAll().map((m) => m.state))).not.toContain(
      'cok-gizli-sifre',
    );
  });

  it('waits out the K5.2 floor instead of sending a too-fast (autofilled) form', async () => {
    apiPost.mockResolvedValue({ status: 202, data: { accepted: true } });
    await render();
    await fillValid();
    now -= SIGNUP_MIN_FILL_MS + 1_000; // back to "filled in under a second"
    now += 500;
    vi.useFakeTimers({ toFake: ['setTimeout'] });

    const button = container.querySelector('button[type="submit"]')!;
    await click(button);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(apiPost).not.toHaveBeenCalled();

    now += SIGNUP_MIN_FILL_MS;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SIGNUP_MIN_FILL_MS);
    });
    vi.useRealTimers();
    await flush();

    expect(apiPost).toHaveBeenCalledTimes(1);
    const body = apiPost.mock.calls[0]?.[1] as { elapsedMs: number };
    expect(body.elapsedMs).toBeGreaterThanOrEqual(SIGNUP_MIN_FILL_MS);
  });
});

describe('SignupPage — outcomes', () => {
  it('shows the same "check your email" screen whatever the address (K1.4) — only the typed address differs', async () => {
    apiPost.mockResolvedValue({ status: 202, data: { accepted: true } });
    await render();
    await fillValid('yeni@ornek.com');
    await submit();
    const first = container.innerHTML.replace('yeni@ornek.com', '<EMAIL>');

    act(() => root.unmount());
    act(() => {
      root = createRoot(container);
    });
    await render();
    await fillValid('zaten-kayitli@ornek.com');
    await submit();

    expect(container.querySelector('[data-testid="signup-sent"]')).not.toBeNull();
    expect(text()).toContain(t('signup.sent.body'));
    expect(container.innerHTML.replace('zaten-kayitli@ornek.com', '<EMAIL>')).toBe(first);
  });

  it('shows the closed screen on 404 (K9)', async () => {
    apiPost.mockRejectedValue(httpError(404));
    await render();
    await fillValid();

    await submit();

    expect(container.querySelector('[data-testid="signup-closed"]')).not.toBeNull();
    expect(text()).toContain(t('signup.closed.title'));
  });

  it('puts the disposable-address refusal under the email field (422)', async () => {
    apiPost.mockRejectedValue(httpError(422, 'SIGNUP_EMAIL_DISPOSABLE'));
    await render();
    await fillValid();

    await submit();

    expect(input('email').getAttribute('aria-invalid')).toBe('true');
    expect(text()).toContain(t('error.SIGNUP_EMAIL_DISPOSABLE'));
  });

  it.each([
    [409, 'SIGNUP_CONSENT_STALE'],
    [429, 'SIGNUP_RATE_LIMITED'],
    [413, 'SIGNUP_BODY_TOO_LARGE'],
  ])('shows error.%s text for %s and keeps the form', async (status, code) => {
    apiPost.mockRejectedValue(httpError(status, code));
    await render();
    await fillValid();

    await submit();

    expect(container.querySelector('[role="alert"]')?.textContent).toBe(t(`error.${code}`));
    expect(input('tenantName').value).toBe('Lezzet Pide');
  });
});

describe('SignupPage — send again (ADR-055 Amd 2-3)', () => {
  async function reachSentScreen(): Promise<void> {
    apiPost.mockResolvedValue({ status: 202, data: { accepted: true } });
    await render();
    await fillValid();
    await submit();
  }

  it('re-posts the same application and, after the last attempt, asks the user to contact us', async () => {
    await reachSentScreen();

    for (let i = 1; i <= MAX_RESENDS; i++) {
      await click(buttonByText(t('signup.sent.resend')));
      await flush();
    }

    expect(apiPost).toHaveBeenCalledTimes(1 + MAX_RESENDS);
    const bodies = apiPost.mock.calls.map((call) => (call[1] as { email: string }).email);
    expect(new Set(bodies)).toEqual(new Set(['patron@ornek.com']));
    expect(text()).toContain(t('signup.sent.contactSupport'));
    expect(text()).not.toContain(t('signup.sent.resend'));
  });

  it('counts only delivered re-sends: a network failure leaves the attempt available', async () => {
    await reachSentScreen();
    apiPost.mockRejectedValueOnce(new AxiosError('offline', 'ERR_NETWORK'));

    await click(buttonByText(t('signup.sent.resend')));
    await flush();
    expect(text()).toContain(t('auth.error.networkError'));

    for (let i = 1; i <= MAX_RESENDS - 1; i++) {
      await click(buttonByText(t('signup.sent.resend')));
      await flush();
    }
    expect(text()).not.toContain(t('signup.sent.contactSupport'));

    await click(buttonByText(t('signup.sent.resend')));
    await flush();
    expect(apiPost).toHaveBeenCalledTimes(2 + MAX_RESENDS);
    expect(text()).toContain(t('signup.sent.contactSupport'));
  });

  it('switches to the contact note as soon as the per-address limit answers 429', async () => {
    await reachSentScreen();
    apiPost.mockRejectedValue(httpError(429, 'SIGNUP_RATE_LIMITED'));

    await click(buttonByText(t('signup.sent.resend')));
    await flush();

    expect(text()).toContain(t('signup.sent.contactSupport'));
  });
});

describe('SignupPage — fix the email', () => {
  it('shows the address the link went to and returns to the filled form with an empty password', async () => {
    apiPost.mockResolvedValue({ status: 202, data: { accepted: true } });
    await render();
    await fillValid('yanlis@ornek.com');
    await submit();

    expect(container.querySelector('[data-testid="signup-sent-to"]')?.textContent).toContain(
      'yanlis@ornek.com',
    );

    await click(buttonByText(t('signup.sent.editEmail')));

    expect(input('email').value).toBe('yanlis@ornek.com');
    expect(input('tenantName').value).toBe('Lezzet Pide');
    expect(input('password').value).toBe('');
  });
});

describe('SignupPage — accessibility', () => {
  it('links inputs and consent boxes to their error and hint texts', async () => {
    await render('/kayit');
    expect(input('password').getAttribute('aria-describedby')).toBe('password-hint');

    await submit();

    expect(input('password').getAttribute('aria-describedby')).toBe('password-hint password-error');
    expect(input('tenantName').getAttribute('aria-describedby')).toBe('tenantName-error');
    expect(input('consent-terms').getAttribute('aria-describedby')).toBe('consent-terms-error');
    expect(container.querySelector('#consent-terms-error')?.textContent).toBe(
      t('signup.form.consent.termsRequired'),
    );
  });

  it('toggles password visibility with a labelled button', async () => {
    await render();
    const toggle = container.querySelector<HTMLButtonElement>('button[aria-controls="password"]')!;
    expect(toggle.getAttribute('aria-label')).toBe(t('signup.form.password.show'));

    await click(toggle);

    expect(input('password').type).toBe('text');
    expect(toggle.getAttribute('aria-label')).toBe(t('signup.form.password.hide'));
  });

  it('announces that the legal links open in a new tab', async () => {
    await render();

    const names = [...container.querySelectorAll('a')].map((a) => a.textContent);
    expect(names).toEqual([
      `${t('signup.form.consent.readTerms')} ${t('signup.form.consent.newTab')}`,
      `${t('signup.form.consent.readPrivacy')} ${t('signup.form.consent.newTab')}`,
    ]);
  });
});
