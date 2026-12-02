import type { Kysely } from 'kysely';
import { describe, expect, it } from 'vitest';
import type { DB } from '@restoran-pos/db';
import { buildEmailSender, isEmailSendingAvailable, type BuildEmailSenderDeps } from './build-email-sender.js';
import { WEB_ORIGIN_INVALID_PROBLEM, WEB_ORIGIN_MISSING_PROBLEM } from './email-renderer.js';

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
  WEB_ORIGIN: 'https://restoranpos.example.test',
};
const SIGNUP_ALARM =
  '[email] SIGNUP_ENABLED=1 ama e-posta göndericisi kapalı — kayıt uçları 404 davranır (ADR-056 K4.5, ADR-055 K9)';

function build(env: Record<string, string | undefined>) {
  const errors: string[] = [];
  const alarms: string[] = [];
  const noop = (): void => undefined;
  const deps: BuildEmailSenderDeps = {
    env,
    // Never queried in these tests (disabled sender / no send()).
    db: {} as Kysely<DB>,
    logger: { debug: noop, info: noop, warn: noop, error: (msg: unknown) => errors.push(String(msg)) },
    captureError: (err) => alarms.push(err instanceof Error ? err.message : String(err)),
  };
  return { sender: buildEmailSender(deps), errors, alarms };
}

describe('buildEmailSender (ADR-056 K4.5, PR-2/PR-3)', () => {
  it('brevo with complete settings and an https WEB_ORIGIN → enabled, no alarm', () => {
    const { sender, alarms } = build({ ...BREVO_ENV, SIGNUP_ENABLED: '1', NODE_ENV: 'production' });
    expect(isEmailSendingAvailable(sender)).toBe(true);
    expect(alarms).toEqual([]);
  });

  it.each([
    ['missing', undefined, WEB_ORIGIN_MISSING_PROBLEM],
    ['http in production', 'http://restoranpos.example.test', WEB_ORIGIN_INVALID_PROBLEM],
    ['with a path', 'https://restoranpos.example.test/app', WEB_ORIGIN_INVALID_PROBLEM],
    ['not a URL', 'restoranpos', WEB_ORIGIN_INVALID_PROBLEM],
  ])('brevo with WEB_ORIGIN %s → disabled, constant alarm, no crash', (_case, webOrigin, problem) => {
    const { sender, alarms, errors } = build({ ...BREVO_ENV, NODE_ENV: 'production', WEB_ORIGIN: webOrigin });
    expect(isEmailSendingAvailable(sender)).toBe(false);
    expect(alarms).toEqual([`[email] ${problem}`]);
    expect(errors).toEqual([`[email] ${problem}`]);
  });

  it('SIGNUP_ENABLED=1 while the sender is disabled → alarm (signup routes must answer 404)', () => {
    const { sender, alarms, errors } = build({ SIGNUP_ENABLED: '1' });
    expect(isEmailSendingAvailable(sender)).toBe(false);
    expect(alarms).toEqual([SIGNUP_ALARM]);
    expect(errors).toEqual([SIGNUP_ALARM]);
  });

  it('SIGNUP_ENABLED unset and email off → quiet (prod default)', () => {
    const { alarms } = build({});
    expect(alarms).toEqual([]);
  });

  it('the API key never appears in a problem line, even when it is the broken setting', () => {
    const { alarms } = build({ ...BREVO_ENV, EMAIL_PROVIDER_API_KEY: `${API_KEY} trailing` });
    expect(alarms.length).toBeGreaterThan(0);
    expect(alarms.join(' ')).not.toContain(API_KEY);
  });
});
