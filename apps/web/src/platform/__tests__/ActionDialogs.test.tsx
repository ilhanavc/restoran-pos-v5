/**
 * @vitest-environment jsdom
 *
 * ADR-065 PR-6 — the three actions from the browser's side (K6).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import {
  answers, click, ENDED, flush, ID, input, open, refusal, requests, SESSION, t, TENANTS, text, type, type Answer,
} from './harness';

const ACTIVE = `/tenants/${ID(2)}`;
const LOCKED = `/tenants/${ID(3)}`;
const TRIAL = `/tenants/${ID(4)}`;
const EVENTS = (createdAt: string, amountCents: number): Answer => ({
  status: 200,
  data: { events: [{ createdAt, eventType: 'subscription.payment_recorded', amountCents, reference: 'D-0', performedBy: 'ilk' }] },
});
const NO_EVENTS: Answer = { status: 200, data: { events: [] } };
const recorded = (lastDay: string): Answer => ({ status: 200, data: { lastDay, tenant: TENANTS[1] } });
const CONFIRM = 'Evet, 1.250,00 TL alındı';

interface Sent {
  requestId: string;
  version: string;
}
const sent = (path: string): (Sent & Record<string, unknown>)[] => requests(path).map((call) => call.body as Sent & Record<string, unknown>);
const dialog = (): string => document.querySelector('[role="dialog"]')?.textContent ?? '';
const alerts = (): string[] => [...document.querySelectorAll('[role="dialog"] [role="alert"]')].map((e) => e.textContent ?? '');

beforeEach(() => {
  // 22:30 in London is already the 27th in Istanbul.
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-26T22:30:00Z') });
  for (const path of [ACTIVE, LOCKED, TRIAL, `/tenants/${ID(1)}`]) answers[`GET ${path}/history`] = NO_EVENTS;
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** The confirm button wakes up after 600 ms; only the test of that waits for it. */
function skipReadingTime(): void {
  const wait = globalThis.setTimeout;
  vi.stubGlobal('setTimeout', (run: () => void, ms?: number) => wait(run, ms === 600 ? 0 : ms));
}

async function openAction(business: string, action: string): Promise<void> {
  skipReadingTime();
  await open();
  await click(business);
  await click(action);
}
async function toSummary(amount = '1.250', reference = 'EFT-1'): Promise<void> {
  await type('amount', amount);
  await type('reference', reference);
  await click(t('platform.payment.toSummary'));
}

describe('buttons', () => {
  const buttons = (): string[] =>
    [...document.querySelectorAll('section button')].map((b) => b.textContent ?? '');

  it('follow the state of the business; a free account has a sentence instead', async () => {
    await open();
    await click('Kilitli Kebap');
    expect(buttons()).toEqual(['Ödeme alındı', 'Denemeyi uzat', 'Ödemesiz aç']);
    await click('Uzun Pide');
    expect(buttons()).toEqual(['Ödeme alındı']);
    await click('Bedava Lokanta');
    expect(buttons()).toEqual([]);
    expect(text()).toContain(t('platform.actions.noneComplimentary'));
  });
});

describe('payment', () => {
  it('fills in the last day from the days left and says how', async () => {
    await openAction('Uzun Pide', 'Ödeme alındı');
    expect(input('until').value).toBe('2027-02-26');
    expect(dialog()).toContain('Şu anki son gün 26.01.2027. Önerilen tarih bir ay sonrası: 26.02.2027.');
    expect(input('amount').value).toBe('');
  });

  it('a locked account starts today, the Istanbul day', async () => {
    await openAction('Kilitli Kebap', 'Ödeme alındı');
    expect(input('until').value).toBe('2027-01-27');
    expect(dialog()).toContain('Bugünden bir ay sonrası önerildi: 27.01.2027.');
  });

  it('shows everything on the summary, puts the focus on "Geri dön" and sends integer kuruş', async () => {
    answers[`POST ${ACTIVE}/payments`] = recorded('2027-02-26');
    await openAction('Uzun Pide', 'Ödeme alındı');
    await toSummary('1.250', ' EFT-1 ');
    for (const part of ['Uzun Pide', 'uzun-pide', '1.250,00 TL', 'EFT-1', '26 Şubat 2027 (31 gün eklenir)', 'Bu kayıt ekrandan geri alınamaz.']) {
      expect(dialog()).toContain(part);
    }
    expect(document.activeElement?.textContent).toBe('Geri dön');
    expect(alerts()).toEqual([]);
    expect(sent(`${ACTIVE}/payments`)).toEqual([]);

    await click(CONFIRM);
    expect(sent(`${ACTIVE}/payments`)).toEqual([
      { amountCents: 125000, reference: 'EFT-1', until: '2027-02-26', version: '1', requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) as string },
    ]);
    expect(dialog()).toContain('Kaydedildi. Son gün: 26 Şubat 2027');
    expect(dialog()).toContain('30 saniye');
    expect(document.querySelector('[role="dialog"] h2')?.textContent).toBe(t('platform.change.recordedTitle'));
    // The row and its history are read again.
    expect([requests('/tenants').length, requests(`${ACTIVE}/history`).length]).toEqual([2, 2]);
    await click(t('platform.change.done'));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement?.textContent).toBe('Ödeme alındı');
  });

  it.each([
    ['', 'amountUnreadable'],
    ['bin', 'amountUnreadable'],
    ['1.25.0', 'amountUnreadable'],
    ['-5', 'amountUnreadable'],
  ])('amount "%s" is an error, not a number', async (amount, key) => {
    await openAction('Uzun Pide', 'Ödeme alındı');
    await toSummary(amount);
    expect(alerts()).toEqual([t(`platform.payment.${key}`)]);
    expect(document.activeElement).toBe(input('amount'));
  });

  it('refuses 0, a missing receipt and a day that shortens the period', async () => {
    await openAction('Uzun Pide', 'Ödeme alındı');
    await type('until', '2027-01-26');
    await toSummary('0', ' ');
    expect(alerts()).toEqual([
      t('error.PLATFORM_INVALID_AMOUNT'),
      t('platform.payment.referenceMissing'),
      t('error.PLATFORM_PERIOD_SHORTENED'),
    ]);
  });

  it('warns three times and still lets the payment through', async () => {
    answers[`GET ${ACTIVE}/history`] = EVENTS('2026-12-20T10:00:00Z', 150000);
    answers[`POST ${ACTIVE}/payments`] = recorded('2027-06-26');
    await openAction('Uzun Pide', 'Ödeme alındı');
    await type('until', '2027-06-26');
    await toSummary();
    expect(alerts()).toEqual([
      t('platform.payment.warning.recent', { date: '20.12.2026' }),
      t('platform.payment.warning.long', { days: 151 }),
      t('platform.payment.warning.amount', { amount: '1.500,00 TL' }),
    ]);
    await click(CONFIRM);
    expect(sent(`${ACTIVE}/payments`)).toHaveLength(1);
  });

  it('says so when the earlier payments could not be read', async () => {
    answers[`GET ${ACTIVE}/history`] = 'offline';
    await openAction('Uzun Pide', 'Ödeme alındı');
    await toSummary();
    expect(alerts()).toEqual([t('platform.payment.warning.unchecked')]);
  });

  it('the second half of a double click on "Devam et" cannot record the payment', async () => {
    answers[`POST ${ACTIVE}/payments`] = recorded('2027-02-26');
    await openAction('Uzun Pide', 'Ödeme alındı');
    vi.unstubAllGlobals();
    await toSummary();
    await click(CONFIRM);
    expect(sent(`${ACTIVE}/payments`)).toEqual([]);
    await act(async () => new Promise((resolve) => setTimeout(resolve, 650)));
    await click(CONFIRM);
    expect(sent(`${ACTIVE}/payments`)).toHaveLength(1);
  });

  it('"Geri dön" leads to the amount', async () => {
    await openAction('Uzun Pide', 'Ödeme alındı');
    await toSummary();
    await click('Geri dön');
    expect(document.activeElement).toBe(input('amount'));
  });

  it('two clicks at once send one request', async () => {
    answers[`POST ${ACTIVE}/payments`] = recorded('2027-02-26');
    await openAction('Uzun Pide', 'Ödeme alındı');
    await toSummary();
    const button = [...document.querySelectorAll('button')].find((b) => b.textContent === CONFIRM);
    await act(async () => {
      button?.click();
      button?.click();
    });
    await flush();
    expect(sent(`${ACTIVE}/payments`)).toHaveLength(1);
  });

  it.each([
    ['no answer', 'offline'],
    ['a gateway error', { status: 502, data: '<html></html>' }],
    ['a success that cannot be read', { status: 200, data: '<html></html>' }],
  ] as [string, Answer][])('%s is not called a failure; the repeat carries the same id', async (_name, answer) => {
    answers[`POST ${ACTIVE}/payments`] = answer;
    await openAction('Uzun Pide', 'Ödeme alındı');
    await toSummary();
    await click(CONFIRM);
    expect(alerts()).toEqual([t('platform.change.lost')]);
    answers[`POST ${ACTIVE}/payments`] = recorded('2027-02-26');
    await click(CONFIRM);
    const [first, second] = sent(`${ACTIVE}/payments`);
    expect(second).toEqual(first);
    expect(dialog()).toContain('Kaydedildi');
  });

  it('a changed content gets a new id, the old content its old one', async () => {
    answers[`POST ${ACTIVE}/payments`] = 'offline';
    await openAction('Uzun Pide', 'Ödeme alındı');
    await toSummary();
    await click(CONFIRM);
    await click('Geri dön');
    // Still unknown whether the first one was recorded: said on every page.
    expect(alerts()).toEqual([t('platform.change.lost')]);
    await toSummary('1.300');
    expect(alerts()).toEqual([t('platform.change.lost')]);
    await click('Evet, 1.300,00 TL alındı');
    await click('Geri dön');
    await toSummary('1.250,00');
    await click(CONFIRM);
    const [a, b, c] = sent(`${ACTIVE}/payments`).map((body) => body.requestId);
    expect(b).not.toBe(a);
    expect(c).toBe(a);
  });

  it.each(['Escape', 'X'])('closing with %s after a lost answer reads the list again and leaves a sentence in the row', async (way) => {
    answers[`POST ${ACTIVE}/payments`] = 'offline';
    await openAction('Uzun Pide', 'Ödeme alındı');
    await toSummary();
    await click(CONFIRM);
    expect(requests('/tenants')).toHaveLength(1);
    await act(async () => {
      if (way === 'X') document.querySelector<HTMLButtonElement>(`[role="dialog"] [aria-label="${t('common.close')}"]`)?.click();
      else document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await flush();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(requests('/tenants')).toHaveLength(2);
    expect(document.querySelector('section [role="alert"]')?.textContent).toBe(t('platform.change.checkHistory'));

    // A recorded action answers the question.
    answers[`POST ${ACTIVE}/payments`] = recorded('2027-02-26');
    await click('Ödeme alındı');
    await toSummary();
    await click(CONFIRM);
    await click(t('platform.change.done'));
    expect(document.querySelector('section [role="alert"]')).toBeNull();
  });

  it('closing without a lost answer leaves nothing in the row', async () => {
    await openAction('Uzun Pide', 'Ödeme alındı');
    await act(async () => {
      document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await flush();
    expect(document.querySelector('section [role="alert"]')).toBeNull();
  });
});

describe('refusals of the server', () => {
  async function pay(answer: Answer): Promise<void> {
    answers[`POST ${ACTIVE}/payments`] = answer;
    await openAction('Uzun Pide', 'Ödeme alındı');
    await toSummary();
    await click(CONFIRM);
  }

  it('a used receipt names the business and the date, back on the form', async () => {
    const details = { business: { name: 'Komşu Pide', slug: 'komsu' }, recordedAt: '2026-12-05T10:00:00.000Z' };
    await pay({ status: 409, data: { error: { code: 'PLATFORM_REFERENCE_USED', details } } });
    expect(alerts()).toEqual([t('platform.change.referenceUsed', { date: '05.12.2026', name: 'Komşu Pide', slug: 'komsu' })]);
    expect(document.activeElement).toBe(input('reference'));
    expect(input('amount').value).toBe('1.250');
  });

  it('a used receipt of a closed business', async () => {
    await pay({ status: 409, data: { error: { code: 'PLATFORM_REFERENCE_USED', details: { business: null, recordedAt: '2026-12-05T10:00:00.000Z' } } } });
    expect(alerts()).toEqual([t('platform.change.referenceUsedByClosed', { date: '05.12.2026' })]);
  });

  it.each([
    ['PLATFORM_INVALID_AMOUNT', 'amount'],
    ['PLATFORM_INVALID_REFERENCE', 'reference'],
    ['PLATFORM_REFERENCE_IS_IBAN', 'reference'],
    ['PLATFORM_INVALID_DATE', 'until'],
    ['PLATFORM_PERIOD_IN_PAST', 'until'],
    ['PLATFORM_PERIOD_TOO_FAR', 'until'],
    ['PLATFORM_PERIOD_SHORTENED', 'until'],
    ['PLATFORM_TRIAL_SHORTENED', 'until'],
  ])('%s leads back to the field "%s"', async (code, field) => {
    await pay(refusal(400, code));
    expect(alerts()).toEqual([t(`error.${code}`)]);
    expect(document.activeElement).toBe(input(field));
  });

  it('a stale screen: nothing written, the list is read again, only closing is left', async () => {
    await pay(refusal(409, 'PLATFORM_STATE_CHANGED'));
    expect(alerts()).toEqual([t('platform.change.stateChanged')]);
    expect(requests('/tenants')).toHaveLength(2);
    expect(dialog()).not.toContain(CONFIRM);
  });

  it.each([
    'PLATFORM_REQUEST_MISMATCH',
    'PLATFORM_TENANT_NOT_FOUND',
    'PLATFORM_LIVE_TENANT',
    'PLATFORM_COMPLIMENTARY',
    'PLATFORM_ACTION_NOT_ALLOWED',
  ])('%s ends the dialog with its text', async (code) => {
    await pay(refusal(409, code));
    expect(alerts()).toEqual([t(`error.${code}`)]);
    expect(dialog()).toContain(t('platform.change.done'));
  });

  it('after a lost answer a changed state may be our own doing: points to the history', async () => {
    await pay('offline');
    await click('Geri dön');
    answers[`POST ${ACTIVE}/payments`] = refusal(409, 'PLATFORM_STATE_CHANGED');
    await toSummary('1.300');
    await click('Evet, 1.300,00 TL alındı');
    expect(alerts()).toEqual([t('error.PLATFORM_REQUEST_MISMATCH')]);
  });

  it('too many requests: stays on the summary with the reason', async () => {
    await pay(refusal(429, 'PLATFORM_RATE_LIMITED'));
    expect(alerts()).toEqual([t('error.PLATFORM_RATE_LIMITED')]);
    expect(dialog()).toContain(CONFIRM);
  });

  it('an ended session leads to the sign-in', async () => {
    await pay(ENDED);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(text()).toContain(t('error.PLATFORM_SESSION_INVALID'));
  });
});

describe('without a payment', () => {
  const newEnd = (): string => document.querySelector('[data-testid="new-end"]')?.textContent ?? '';

  it.each([
    ['Yakın Çorba', 'Denemeyi uzat'],
    ['Kilitli Kebap', 'Ödemesiz aç'],
  ])('%s, %s: the focus starts on the dialog, so one Enter writes nothing', async (business, action) => {
    await openAction(business, action);
    expect(document.activeElement?.getAttribute('role')).toBe('dialog');
  });

  it('keeps the warning over an ended session: at the sign-in and in the row after it', async () => {
    answers[`POST ${TRIAL}/trial-extension`] = 'offline';
    await openAction('Yakın Çorba', 'Denemeyi uzat');
    await click('Denemeyi 7 gün uzat');
    answers[`POST ${TRIAL}/trial-extension`] = ENDED;
    await click('Denemeyi 7 gün uzat');
    expect(text()).toContain(t('error.PLATFORM_SESSION_INVALID'));
    expect(text()).toContain(t('platform.change.checkAfterSignIn', { name: 'Yakın Çorba', slug: 'yakin' }));

    answers['POST /sign-in'] = SESSION;
    await type('email', 'ali@example.com');
    await type('password', 'pw-for-test');
    await type('code', '123456');
    await click(t('auth.login.submit'));
    await click('Uzun Pide');
    expect(document.querySelector('section [role="alert"]')).toBeNull();
    await click('Yakın Çorba');
    expect(document.querySelector('section [role="alert"]')?.textContent).toBe(t('platform.change.checkHistory'));
  });

  it('a day that has changed since the dialog opened is shown before anything is sent', async () => {
    answers[`POST ${LOCKED}/unlock`] = recorded('2027-01-03');
    await openAction('Kilitli Kebap', 'Ödemesiz aç');
    expect(newEnd()).toBe('02.01.2027');
    vi.setSystemTime(new Date('2026-12-27T21:00:30Z'));
    await click('Ödemesiz aç');
    expect(sent(`${LOCKED}/unlock`)).toEqual([]);
    expect(newEnd()).toBe('03.01.2027');
    expect(alerts()).toEqual([t('platform.period.dayChanged')]);
    await click('Ödemesiz aç');
    expect(sent(`${LOCKED}/unlock`)).toHaveLength(1);
  });

  it('midnight does not matter to a trial that still runs', async () => {
    answers[`POST ${TRIAL}/trial-extension`] = recorded('2027-01-09');
    await openAction('Yakın Çorba', 'Denemeyi uzat');
    vi.setSystemTime(new Date('2026-12-27T21:00:30Z'));
    await click('Denemeyi 7 gün uzat');
    expect(sent(`${TRIAL}/trial-extension`)).toHaveLength(1);
  });

  it.each([
    ['Yakın Çorba', 'Denemeyi uzat', 'Denemeyi 7 gün uzat', `${TRIAL}/trial-extension`],
    ['Kilitli Kebap', 'Ödemesiz aç', 'Ödemesiz aç', `${LOCKED}/unlock`],
  ])('%s, %s: a double click on the row\'s button writes nothing', async (business, action, confirm, path) => {
    answers[`POST ${path}`] = recorded('2027-01-09');
    await open();
    await click(business);
    await click(action);
    await click(confirm);
    expect(sent(path)).toEqual([]);
    await act(async () => new Promise((resolve) => setTimeout(resolve, 650)));
    await click(confirm);
    expect(sent(path)).toHaveLength(1);
  });

  it('extends a trial and shows the old and the new end', async () => {
    answers[`POST ${TRIAL}/trial-extension`] = recorded('2027-01-12');
    await openAction('Yakın Çorba', 'Denemeyi uzat');
    expect(dialog()).toContain('02.01.2027');
    await type('days', '31');
    expect([newEnd(), alerts()]).toEqual(['—', [t('error.PLATFORM_INVALID_DAYS')]]);
    await type('days', '10');
    expect(newEnd()).toBe('12.01.2027');
    await click('Denemeyi 10 gün uzat');
    expect(sent(`${TRIAL}/trial-extension`)).toEqual([{ days: 10, version: '1', requestId: expect.any(String) as string }]);
    expect(dialog()).toContain('Kaydedildi. Son gün: 12 Ocak 2027');
  });

  it('a lost extension is repeated with the same id, another number of days is not', async () => {
    answers[`POST ${TRIAL}/trial-extension`] = 'offline';
    await openAction('Yakın Çorba', 'Denemeyi uzat');
    await click('Denemeyi 7 gün uzat');
    await click('Denemeyi 7 gün uzat');
    await type('days', '8');
    await click('Denemeyi 8 gün uzat');
    const [a, b, c] = sent(`${TRIAL}/trial-extension`).map((body) => body.requestId);
    expect(b).toBe(a);
    expect(c).not.toBe(a);
  });

  it('opens a locked account as a trial, today being the first day', async () => {
    answers[`POST ${LOCKED}/unlock`] = recorded('2027-01-02');
    await openAction('Kilitli Kebap', 'Ödemesiz aç');
    expect(dialog()).toContain('Ödeme kaydı oluşmaz.');
    expect(newEnd()).toBe('02.01.2027');
    await click('Ödemesiz aç');
    expect(sent(`${LOCKED}/unlock`)).toEqual([{ to: 'trial', days: 7, version: '1', requestId: expect.any(String) as string }]);
    expect(dialog()).toContain(t('platform.change.opensSoon'));
  });

  it('opens a locked account until a day; no day is filled in', async () => {
    answers[`POST ${LOCKED}/unlock`] = recorded('2027-01-15');
    await openAction('Kilitli Kebap', 'Ödemesiz aç');
    await act(async () => document.querySelectorAll<HTMLInputElement>('input[type="radio"]')[1]?.click());
    await click('Ödemesiz aç');
    expect(alerts()).toEqual([t('error.PLATFORM_INVALID_DATE')]);
    expect(sent(`${LOCKED}/unlock`)).toEqual([]);
    await type('until', '2027-01-15');
    expect(newEnd()).toBe('15.01.2027');
    await click('Ödemesiz aç');
    expect(sent(`${LOCKED}/unlock`)).toEqual([{ to: 'active', until: '2027-01-15', version: '1', requestId: expect.any(String) as string }]);
  });
});
