import { describe, expect, it } from 'vitest';
import { resolveEmailConfig } from './email-config.js';

const PEPPER = 'x'.repeat(32);

describe('resolveEmailConfig (ADR-056 K4.5)', () => {
  it('unset / empty → disabled without a problem (prod default unchanged)', () => {
    expect(resolveEmailConfig({})).toEqual({ requested: null, effective: 'disabled', pepper: null, problems: [] });
    expect(resolveEmailConfig({ EMAIL_PROVIDER: '  ' }).effective).toBe('disabled');
    expect(resolveEmailConfig({ EMAIL_PROVIDER: 'disabled' }).problems).toEqual([]);
  });

  it('fake outside production with a pepper → fake (case-insensitive)', () => {
    expect(resolveEmailConfig({ EMAIL_PROVIDER: 'FAKE', SIGNUP_HMAC_PEPPER: PEPPER })).toEqual({
      requested: 'fake',
      effective: 'fake',
      pepper: PEPPER,
      problems: [],
    });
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

  it.each(['brevo', 'ses'])('%s before the PR-2 adapter → disabled + problem', (name) => {
    const config = resolveEmailConfig({ EMAIL_PROVIDER: name, SIGNUP_HMAC_PEPPER: PEPPER });
    expect(config).toMatchObject({ requested: name, effective: 'disabled', pepper: null });
    expect(config.problems).toEqual([expect.stringContaining('PR-2')]);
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
