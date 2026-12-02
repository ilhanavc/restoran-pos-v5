import { describe, expect, it } from 'vitest';
import { resolveEmailConfig } from './email-config.js';

const PEPPER = 'x'.repeat(32);
const API_KEY = 'xkeysib-0123456789abcdef-TESTONLY';
const BREVO_ENV = {
  EMAIL_PROVIDER: 'brevo',
  SIGNUP_HMAC_PEPPER: PEPPER,
  EMAIL_PROVIDER_API_KEY: API_KEY,
  EMAIL_FROM_ADDRESS: 'bildirim@posta.example.test',
  SUPPORT_EMAIL: 'destek@example.test',
};

describe('resolveEmailConfig (ADR-056 K4.5)', () => {
  it('unset / empty → disabled without a problem (prod default unchanged)', () => {
    expect(resolveEmailConfig({})).toEqual({ requested: null, effective: 'disabled', pepper: null, brevo: null, problems: [] });
    expect(resolveEmailConfig({ EMAIL_PROVIDER: '  ' }).effective).toBe('disabled');
    expect(resolveEmailConfig({ EMAIL_PROVIDER: 'disabled' }).problems).toEqual([]);
  });

  it.each(['test', 'development'])(
    'fake with NODE_ENV=%s and a pepper → fake (case-insensitive)',
    (nodeEnv) => {
      expect(
        resolveEmailConfig({ EMAIL_PROVIDER: 'FAKE', NODE_ENV: nodeEnv, SIGNUP_HMAC_PEPPER: PEPPER }),
      ).toEqual({
        requested: 'fake',
        effective: 'fake',
        pepper: PEPPER,
        brevo: null,
        problems: [],
      });
    },
  );

  it('fake with NODE_ENV unset → disabled (positive allowlist, a forgotten NODE_ENV is not "dev")', () => {
    const config = resolveEmailConfig({ EMAIL_PROVIDER: 'fake', SIGNUP_HMAC_PEPPER: PEPPER });
    expect(config.effective).toBe('disabled');
    expect(config.problems).toHaveLength(1);
  });

  it('fake in production → disabled + problem', () => {
    const config = resolveEmailConfig({
      EMAIL_PROVIDER: 'fake',
      NODE_ENV: 'production',
      SIGNUP_HMAC_PEPPER: PEPPER,
    });
    expect(config.effective).toBe('disabled');
    expect(config.problems).toEqual([expect.stringContaining('üretimde kullanılamaz')]);
  });

  it('ses → disabled + problem: only Brevo is implemented (K2)', () => {
    const config = resolveEmailConfig({ ...BREVO_ENV, EMAIL_PROVIDER: 'ses' });
    expect(config).toMatchObject({ requested: 'ses', effective: 'disabled', pepper: null, brevo: null });
    expect(config.problems).toEqual([expect.stringContaining('yalnız brevo')]);
  });

  describe('brevo (PR-2)', () => {
    it('complete settings → brevo; sender name defaults to "Restoran POS"; Reply-To = SUPPORT_EMAIL', () => {
      expect(resolveEmailConfig({ ...BREVO_ENV, NODE_ENV: 'production' })).toEqual({
        requested: 'brevo',
        effective: 'brevo',
        pepper: PEPPER,
        brevo: {
          apiKey: API_KEY,
          fromName: 'Restoran POS',
          fromAddress: 'bildirim@posta.example.test',
          replyTo: 'destek@example.test',
        },
        problems: [],
      });
      expect(resolveEmailConfig({ ...BREVO_ENV, EMAIL_FROM_NAME: ' Başka Ad ' }).brevo?.fromName).toBe('Başka Ad');
    });

    it('every missing setting is reported at once, none echoes a value, and the result is disabled', () => {
      const config = resolveEmailConfig({
        EMAIL_PROVIDER: 'brevo',
        SIGNUP_HMAC_PEPPER: 'short-secret',
        EMAIL_PROVIDER_API_KEY: 'has space secret-value',
        EMAIL_FROM_ADDRESS: 'not-an-address',
        EMAIL_FROM_NAME: 'Evil\r\nBcc: x',
      });
      expect(config).toMatchObject({ effective: 'disabled', pepper: null, brevo: null });
      expect(config.problems).toHaveLength(5);
      const text = config.problems.join(' ');
      for (const secret of ['short-secret', 'secret-value', 'not-an-address']) expect(text).not.toContain(secret);
    });

    it.each(['EMAIL_PROVIDER_API_KEY', 'EMAIL_FROM_ADDRESS', 'SUPPORT_EMAIL', 'SIGNUP_HMAC_PEPPER'])(
      'without %s → disabled with exactly one problem',
      (name) => {
        const config = resolveEmailConfig({ ...BREVO_ENV, [name]: undefined });
        expect(config.effective).toBe('disabled');
        expect(config.problems).toHaveLength(1);
      },
    );
  });

  it('typo → disabled + problem, never throws', () => {
    const config = resolveEmailConfig({ EMAIL_PROVIDER: 'brevoo' });
    expect(config).toMatchObject({ requested: null, effective: 'disabled' });
    expect(config.problems).toHaveLength(1);
  });

  it('missing or short pepper → disabled + problem that does not echo the value', () => {
    expect(resolveEmailConfig({ EMAIL_PROVIDER: 'fake' }).effective).toBe('disabled');
    const short = resolveEmailConfig({ EMAIL_PROVIDER: 'fake', SIGNUP_HMAC_PEPPER: 'short-secret' });
    expect(short.effective).toBe('disabled');
    expect(short.problems.join(' ')).not.toContain('short-secret');
  });
});
