/**
 * @vitest-environment jsdom
 *
 * ADR-065 PR-5 — the platform page from the browser's side: everything below the HTTP
 * call is real (axios, zod, react-query), only the network is replaced.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import axios, { AxiosError, type AxiosResponse, type InternalAxiosRequestConfig } from 'axios';

interface Call {
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
}
type Answer = { status: number; data?: unknown } | 'offline';

let calls: Call[] = [];
let answers: Record<string, Answer | ((call: Call) => Answer)> = {};

axios.defaults.adapter = (config: InternalAxiosRequestConfig): Promise<AxiosResponse> => {
  const body: unknown = typeof config.data === 'string' ? JSON.parse(config.data) : undefined;
  const call = { method: (config.method ?? '').toUpperCase(), path: `${config.baseURL ?? ''}${config.url ?? ''}`, body };
  calls.push(call);
  const found = answers[`${call.method} ${call.path.replace('/api/platform', '')}`];
  const answer = typeof found === 'function' ? found(call) : (found ?? { status: 404 });
  if (answer === 'offline') return Promise.reject(new AxiosError('Network Error', 'ERR_NETWORK', config));
  const response: AxiosResponse = { status: answer.status, statusText: '', headers: {}, config, data: answer.data ?? '' };
  return config.validateStatus?.(answer.status) === false
    ? Promise.reject(new AxiosError('refused', 'ERR_BAD_REQUEST', config, undefined, response))
    : Promise.resolve(response);
};

const i18n = (await import('../i18n')).default;
const { PlatformApp } = await import('../PlatformApp');
const { takeSetupToken } = await import('../setupToken');

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const t = (key: string, vars: Record<string, unknown> = {}): string => i18n.t(key, vars);
const refusal = (status: number, code: string): Answer => ({ status, data: { error: { code } } });
const ENDED = refusal(401, 'PLATFORM_SESSION_INVALID');
const SESSION: Answer = { status: 200, data: { handle: 'ilk', expiresAt: '2026-12-27T18:00:00.000Z' } };
const TOKEN = 'T'.repeat(43);
const SETUP = {
  handle: 'ilk',
  otpauthUri: 'otpauth://totp/Test:ilk?secret=ABCDEFGHIJKLMNOP',
  secret: 'ABCDEFGHIJKLMNOP',
  sealedSecret: 'sealed-1',
};
const ID = (n: number): string => `00000000-0000-4000-8000-00000000000${n}`;
const BASE = {
  createdAt: '2026-12-01T22:30:00.000Z', // 2 December in Istanbul
  trialLastDay: '2027-01-02',
  paidLastDay: null,
  lockedAt: null,
  lockReason: null,
  version: '1',
};
const TENANTS = [
  { ...BASE, id: ID(1), name: 'Bedava Lokanta', slug: 'bedava', status: 'complimentary', trialLastDay: null, daysLeft: null },
  { ...BASE, id: ID(2), name: 'Uzun Pide', slug: 'uzun-pide', status: 'active', paidLastDay: '2027-01-26', daysLeft: 31 },
  { ...BASE, id: ID(3), name: 'Kilitli Kebap', slug: 'kilitli', status: 'locked', daysLeft: null, lockedAt: '2026-12-20T01:00:00.000Z', lockReason: 'trial_expired' },
  { ...BASE, id: ID(4), name: 'Yakın Çorba', slug: 'yakin', status: 'trial', daysLeft: 5 },
];

let container: HTMLDivElement;
let root: Root;

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}
async function open(url = '/'): Promise<void> {
  window.history.replaceState(null, '', url);
  const token = takeSetupToken();
  await act(async () => {
    root.render(
      <StrictMode>
        <PlatformApp initialSetupToken={token} />
      </StrictMode>,
    );
  });
  await flush();
}
const text = (): string => container.textContent ?? '';
function input(id: string): HTMLInputElement {
  const found = container.querySelector<HTMLInputElement>(`input[id="${id}"], input[type="${id}"]`);
  if (found === null) throw new Error(`no input ${id}`);
  return found;
}
async function type(id: string, value: string): Promise<void> {
  const element = input(id);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function click(label: string): Promise<void> {
  const button = [...container.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes(label));
  if (button === undefined) throw new Error(`no button "${label}" in: ${text()}`);
  await act(async () => button.click());
  await flush();
}
const cellsOf = (row: Element): string[] => [...row.children].map((cell) => cell.textContent ?? '');
const rowNames = (): string[] =>
  [...container.querySelectorAll('[data-testid="tenant-row"] button .font-semibold')].map((e) => e.textContent ?? '');
const requests = (path: string): Call[] => calls.filter((call) => call.path === `/api/platform${path}`);

async function signIn(): Promise<void> {
  await type('email', 'ali@example.com');
  await type('password', 'pw-for-test');
  await type('code', '123 456');
  await click(t('auth.login.submit'));
}

beforeEach(() => {
  calls = [];
  answers = { 'GET /me': SESSION, 'GET /tenants': { status: 200, data: { tenants: TENANTS } } };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  window.history.replaceState(null, '', '/');
});

describe('set-up from the link', () => {
  beforeEach(() => {
    answers['POST /setup/start'] = { status: 200, data: SETUP };
  });
  async function fill(password = 'uzun-parola-1', repeat = password): Promise<void> {
    await type('new-password', password);
    await type('new-password-repeat', repeat);
    await type('code', '123456');
    await click(t('platform.setup.submit'));
  }

  it('takes the token out of the address bar and shows the QR code and the secret as text', async () => {
    await open(`/#kurulum=${TOKEN}`);
    expect(window.location.href).not.toContain(TOKEN);
    expect(window.location.hash).toBe('');
    // Once, StrictMode included: a second call would replace the secret behind the QR code.
    expect(requests('/setup/start').map((call) => call.body)).toEqual([{ token: TOKEN }]);
    expect(container.querySelector('svg[role="img"] path')?.getAttribute('d')?.length).toBeGreaterThan(1000);
    expect(container.querySelector('[data-testid="setup-secret"]')?.textContent).toBe('ABCD EFGH IJKL MNOP');
    expect(requests('/me')).toEqual([]);
  });

  it('takes the token as well when the link is opened in a tab that already shows the page', async () => {
    answers['GET /me'] = ENDED;
    await open();
    window.location.hash = `kurulum=${TOKEN}`;
    await flush();
    expect(window.location.hash).toBe('');
    expect(text()).toContain(t('platform.setup.title'));
  });

  it('sends password, code and sealed secret once and leads to the sign-in', async () => {
    answers['POST /setup/complete'] = { status: 204 };
    answers['GET /me'] = ENDED;
    await open(`/#kurulum=${TOKEN}`);
    await fill();
    expect(requests('/setup/complete').map((call) => call.body)).toEqual([
      { token: TOKEN, password: 'uzun-parola-1', code: '123456', sealedSecret: 'sealed-1' },
    ]);
    expect(text()).toContain(t('platform.setup.doneTitle'));
    await click(t('platform.setup.goToSignIn'));
    expect(input('email')).toBeTruthy();
  });

  it('sends nothing while the passwords differ or the password is short', async () => {
    await open(`/#kurulum=${TOKEN}`);
    await fill('uzun-parola-1', 'uzun-parola-2');
    expect(text()).toContain(t('auth.resetPassword.mismatch'));
    await fill('kisa');
    expect(input('new-password').getAttribute('aria-invalid')).toBe('true');
    expect(requests('/setup/complete')).toEqual([]);
  });

  it('moves the focus to the first field that is wrong', async () => {
    await open(`/#kurulum=${TOKEN}`);
    await click(t('platform.setup.submit'));
    expect(document.activeElement).toBe(input('new-password'));
    await fill('uzun-parola-1', 'uzun-parola-2');
    expect(document.activeElement).toBe(input('new-password-repeat'));
  });

  it('a signed-in owner who opens a dead link gets back to the list, not to the sign-in', async () => {
    answers['POST /setup/start'] = refusal(400, 'PLATFORM_LINK_INVALID');
    await open(`/#kurulum=${TOKEN}`);
    await click(t('platform.setup.goToSignIn'));
    expect(rowNames()).toHaveLength(4);
  });

  it('offers the same secret as a link for the app on this phone', async () => {
    await open(`/#kurulum=${TOKEN}`);
    expect(container.querySelector(`a[href="${SETUP.otpauthUri}"]`)?.textContent).toBe(t('platform.setup.openApp'));
  });

  it('a page that answers 200 instead of 204 is not a finished set-up', async () => {
    answers['POST /setup/complete'] = { status: 200, data: '<html></html>' };
    await open(`/#kurulum=${TOKEN}`);
    await fill();
    expect(text()).not.toContain(t('platform.setup.doneTitle'));
  });

  it('keeps the passwords after a wrong code', async () => {
    answers['POST /setup/complete'] = refusal(400, 'PLATFORM_CODE_INVALID');
    await open(`/#kurulum=${TOKEN}`);
    await fill();
    expect(text()).toContain(t('error.PLATFORM_CODE_INVALID'));
    expect(input('new-password').value).toBe('uzun-parola-1');
    expect(input('code').value).toBe('');
    expect(document.activeElement).toBe(input('code'));
  });

  it('fetches a new QR code when the secret is stale', async () => {
    answers['POST /setup/complete'] = refusal(400, 'PLATFORM_SETUP_STALE');
    await open(`/#kurulum=${TOKEN}`);
    answers['POST /setup/start'] = { status: 200, data: { ...SETUP, secret: 'QRSTUVWXYZ234567', sealedSecret: 'sealed-2' } };
    await fill();
    expect(text()).toContain(t('platform.setup.renewed'));
    expect(container.querySelector('[data-testid="setup-secret"]')?.textContent).toBe('QRST UVWX YZ23 4567');
  });

  it('says that a used link is dead; a cut-off one is not even sent', async () => {
    answers['POST /setup/start'] = refusal(400, 'PLATFORM_LINK_INVALID');
    await open(`/#kurulum=${TOKEN}`);
    expect(text()).toContain(t('error.PLATFORM_LINK_INVALID'));

    await act(async () => root.unmount());
    root = createRoot(container);
    calls = [];
    await open('/#kurulum=short');
    expect(text()).toContain(t('platform.setup.invalidTitle'));
    expect(calls).toEqual([]);
  });
});

describe('sign-in and session', () => {
  it('first visit: plain sign-in form, one request with all three fields, then the list', async () => {
    answers['GET /me'] = ENDED;
    answers['POST /sign-in'] = SESSION;
    await open();
    expect(text()).not.toContain(t('error.PLATFORM_SESSION_INVALID'));
    await signIn();
    expect(requests('/sign-in').map((call) => call.body)).toEqual([
      { email: 'ali@example.com', password: 'pw-for-test', code: '123456' },
    ]);
    expect(rowNames()).toHaveLength(4);
  });

  it('a refused sign-in keeps e-mail and password, asks for a new code, and is no "session ended"', async () => {
    answers['GET /me'] = ENDED;
    answers['POST /sign-in'] = refusal(401, 'PLATFORM_INVALID_CREDENTIALS');
    await open();
    await signIn();
    expect(text()).toContain(t('error.PLATFORM_INVALID_CREDENTIALS'));
    expect(text()).not.toContain(t('error.PLATFORM_SESSION_INVALID'));
    expect([input('email').value, input('password').value, input('code').value]).toEqual(['ali@example.com', 'pw-for-test', '']);
  });

  it('an ended session leads back to the sign-in and says so; no customer stays on screen', async () => {
    await open();
    expect(rowNames()).toHaveLength(4);
    answers['GET /tenants'] = ENDED;
    await click(t('platform.refresh'));
    expect(text()).toContain(t('error.PLATFORM_SESSION_INVALID'));
    expect(input('email')).toBeTruthy();
    expect(text()).not.toContain('Uzun Pide');
  });

  it('an ended session is noticed when a row is opened, too', async () => {
    await open();
    answers[`GET /tenants/${ID(2)}/history`] = ENDED;
    await click('Uzun Pide');
    expect(text()).toContain(t('error.PLATFORM_SESSION_INVALID'));
  });

  it('asks for the session once and never by itself again', async () => {
    await open();
    await act(async () => {
      window.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('online'));
    });
    await flush();
    expect(calls.map((call) => call.path)).toEqual(['/api/platform/me', '/api/platform/tenants']);
  });

  it('signs out only when the server says so', async () => {
    answers['POST /sign-out'] = 'offline';
    await open();
    await click(t('platform.signOut'));
    expect(text()).toContain(t('auth.error.networkError'));
    expect(rowNames()).toHaveLength(4);
    answers['POST /sign-out'] = { status: 204 };
    await click(t('platform.signOut'));
    expect(requests('/sign-out').at(-1)?.body).toEqual({});
    expect(text()).toContain(t('platform.signIn.signedOut'));
  });

  it('a failure that is not a 401 offers a retry instead of the sign-in form', async () => {
    answers['GET /me'] = 'offline';
    await open();
    expect(text()).toContain(t('platform.openFailed'));
    answers['GET /me'] = SESSION;
    await click(t('common.retry'));
    expect(rowNames()).toHaveLength(4);
  });
});

describe('business list', () => {
  it('has exactly the K5 columns and tells the states apart by text', async () => {
    await open();
    expect(cellsOf(container.querySelector('thead tr')!)).toEqual([
      'İşletme', 'Durum', 'Kalan gün', 'Son gün', 'Kayıt tarihi', 'Kilitlenme tarihi',
    ]);
    expect([...container.querySelectorAll('[data-testid="tenant-row"]')].map(cellsOf)).toEqual([
      ['Kilitli Kebapkilitli', 'Kilitli', '—', '02.01.2027Deneme bitişi', '02.12.2026', '20.12.2026Deneme süresi bitti'],
      ['Yakın Çorbayakin', 'Deneme', '5 günYakında bitiyor', '02.01.2027Deneme bitişi', '02.12.2026', '—'],
      ['Uzun Pideuzun-pide', 'Aktif', '31 gün', '26.01.2027Ödenen son gün', '02.12.2026', '—'],
      ['Bedava Lokantabedava', 'Ücretsiz hesap', 'Süresiz', '—', '02.12.2026', '—'],
    ]);
  });

  it('refuses an answer with a field it does not know', async () => {
    answers['GET /tenants'] = { status: 200, data: { tenants: [{ ...TENANTS[0], email: 'x@example.com' }] } };
    await open();
    expect(text()).toContain(t('platform.tenants.loadFailed'));
  });

  it('sorts by a clicked column, turns round on the second click, and searches without a request', async () => {
    await open();
    await click(t('platform.tenants.columns.name'));
    expect(rowNames()).toEqual(['Bedava Lokanta', 'Kilitli Kebap', 'Uzun Pide', 'Yakın Çorba']);
    await click(t('platform.tenants.columns.name'));
    expect(rowNames()[0]).toBe('Yakın Çorba');
    expect(container.querySelector('th[aria-sort="descending"]')?.textContent).toBe('İşletme');

    await type('search', 'KİLİT');
    expect(rowNames()).toEqual(['Kilitli Kebap']);
    await type('search', 'zzz');
    expect(text()).toContain(t('platform.tenants.noResults'));
    await click(t('platform.tenants.clearSearch'));
    expect(rowNames()).toHaveLength(4);
    expect(requests('/tenants')).toHaveLength(1);
  });

  it('empty, failed and failed-refresh states', async () => {
    answers['GET /tenants'] = 'offline';
    await open();
    expect(text()).toContain(t('platform.tenants.loadFailed'));
    answers['GET /tenants'] = { status: 200, data: { tenants: [] } };
    await click(t('common.retry'));
    expect(text()).toContain(t('platform.tenants.empty'));
    answers['GET /tenants'] = 'offline';
    // The refresh button stays busy for a moment, so that the click is visible.
    await act(async () => new Promise((resolve) => setTimeout(resolve, 500)));
    await click(t('platform.refresh'));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(t('auth.error.networkError'));
    expect(text()).toContain(t('platform.tenants.empty'));
  });
});

describe('history of one business', () => {
  it('opens under the row with date, event, amount, reference and who', async () => {
    answers[`GET /tenants/${ID(2)}/history`] = {
      status: 200,
      data: {
        events: [
          { createdAt: '2026-12-26T21:15:00.000Z', eventType: 'subscription.payment_recorded', amountCents: 150000, reference: 'D-1', performedBy: 'ilk' },
          { createdAt: '2026-12-20T01:00:00.000Z', eventType: 'subscription.locked', amountCents: null, reference: null, performedBy: null },
          { createdAt: '2026-12-01T09:00:00.000Z', eventType: 'subscription.created', amountCents: null, reference: null, performedBy: 'signup' },
        ],
      },
    };
    await open();
    await click('Uzun Pide');
    expect(container.querySelector('button[aria-expanded="true"]')?.textContent).toContain('Uzun Pide');
    expect([...container.querySelectorAll('[data-testid="history-row"]')].map(cellsOf)).toEqual([
      ['27.12.2026 00:15', 'Abonelik ödemesi kaydedildi', '₺1.500,00', 'D-1', 'ilk'],
      ['20.12.2026 04:00', 'Hesap kilitlendi', '—', '—', 'Otomatik'],
      ['01.12.2026 12:00', 'Abonelik kaydı oluşturuldu', '—', '—', 'Kayıt formu'],
    ]);
    await click('Uzun Pide');
    expect(container.querySelector('[data-testid="history-row"]')).toBeNull();
  });

  it('offers a retry when the history cannot be loaded', async () => {
    answers[`GET /tenants/${ID(2)}/history`] = 'offline';
    await open();
    await click('Uzun Pide');
    expect(text()).toContain(t('platform.history.loadFailed'));
    answers[`GET /tenants/${ID(2)}/history`] = { status: 200, data: { events: [] } };
    await click(t('common.retry'));
    expect(text()).toContain(t('platform.history.empty'));
  });
});
