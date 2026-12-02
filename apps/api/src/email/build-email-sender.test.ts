import type { Kysely } from 'kysely';
import { describe, expect, it } from 'vitest';
import type { DB } from '@restoran-pos/db';
import { buildEmailSender, isEmailSendingAvailable, type BuildEmailSenderDeps } from './build-email-sender.js';

/**
 * ADR-056 K4.5 / K8.3 — startup wiring. No DB is touched: in every case below the
 * sender is either disabled (never reads the ledger) or not asked to send.
 */

const API_KEY = 'xkeysib-TEST-0123456789abcdef';
const BREVO_ENV = {
  EMAIL_PROVIDER: 'brevo',
  SIGNUP_HMAC_PEPPER: 'p'.repeat(40),
  EMAIL_PROVIDER_API_KEY: API_KEY,
  EMAIL_FROM_ADDRESS: 'bildirim@posta.example.test',
  SUPPORT_EMAIL: 'destek@example.test',
};
const SIGNUP_ALARM =
  '[email] SIGNUP_ENABLED=1 ama e-posta göndericisi kapalı — kayıt uçları 404 davranır (ADR-056 K4.5, ADR-055 K9)';

function build(env: Record<string, string | undefined>, withRenderer: boolean) {
  const errors: string[] = [];
  const alarms: string[] = [];
  const noop = (): void => undefined;
  const deps: BuildEmailSenderDeps = {
    env,
    // Never queried in these tests (disabled sender / no send()).
    db: {} as Kysely<DB>,
    logger: { debug: noop, info: noop, warn: noop, error: (msg: unknown) => errors.push(String(msg)) },
    captureError: (err) => alarms.push(err instanceof Error ? err.message : String(err)),
    ...(withRenderer ? { renderer: () => ({ subject: 's', html: 'h', text: 't' }) } : {}),
  };
  return { sender: buildEmailSender(deps), errors, alarms };
}

describe('buildEmailSender (ADR-056 K4.5, PR-2)', () => {
  it('brevo with complete settings and a renderer → enabled, no alarm', () => {
    const { sender, alarms } = build({ ...BREVO_ENV, SIGNUP_ENABLED: '1' }, true);
    expect(isEmailSendingAvailable(sender)).toBe(true);
    expect(alarms).toEqual([]);
  });

  it('brevo without a renderer (PR-3 not wired) → disabled with a logged reason', () => {
    const { sender, alarms } = build(BREVO_ENV, false);
    expect(isEmailSendingAvailable(sender)).toBe(false);
    expect(alarms).toEqual([expect.stringContaining('PR-3')]);
  });

  it('SIGNUP_ENABLED=1 while the sender is disabled → alarm (signup routes must answer 404)', () => {
    const { sender, alarms, errors } = build({ SIGNUP_ENABLED: '1' }, true);
    expect(isEmailSendingAvailable(sender)).toBe(false);
    expect(alarms).toEqual([SIGNUP_ALARM]);
    expect(errors).toEqual([SIGNUP_ALARM]);
  });

  it('SIGNUP_ENABLED unset and email off → quiet (prod default)', () => {
    const { alarms } = build({}, false);
    expect(alarms).toEqual([]);
  });

  it('the API key never appears in a problem line, even when it is the broken setting', () => {
    const { alarms } = build({ ...BREVO_ENV, EMAIL_PROVIDER_API_KEY: `${API_KEY} trailing` }, true);
    expect(alarms.length).toBeGreaterThan(0);
    expect(alarms.join(' ')).not.toContain(API_KEY);
  });
});
