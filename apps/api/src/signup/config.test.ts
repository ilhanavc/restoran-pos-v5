import { describe, expect, it } from 'vitest';
import { resolveSignupConfig } from './config.js';
import { inviteCodeHash, generateVerificationToken, sha256Hex, signupEmailHmac, signupIpHmac } from './digests.js';

const PEPPER = 'p'.repeat(40);

describe('resolveSignupConfig (ADR-055 K9)', () => {
  it('defaults: closed, invite mode, no problems reported while closed', () => {
    const config = resolveSignupConfig({});
    expect(config).toMatchObject({ enabled: false, mode: 'invite', pepper: null, problems: [] });
  });

  it('only the exact value 1 opens it', () => {
    for (const value of ['true', 'yes', ' 1', '0', '']) {
      expect(resolveSignupConfig({ SIGNUP_ENABLED: value }).enabled, value).toBe(false);
    }
    expect(resolveSignupConfig({ SIGNUP_ENABLED: '1' }).enabled).toBe(true);
  });

  it('SIGNUP_MODE: open only when asked; a typo falls back to invite with a problem', () => {
    expect(resolveSignupConfig({ SIGNUP_MODE: 'open' }).mode).toBe('open');
    const typo = resolveSignupConfig({ SIGNUP_ENABLED: '1', SIGNUP_MODE: 'opne', SIGNUP_HMAC_PEPPER: PEPPER, SUPPORT_EMAIL: 'd@example.test' });
    expect(typo.mode).toBe('invite');
    expect(typo.problems).toHaveLength(1);
  });

  it('SIGNUP_MODE=open is locked until PoW (PR-3) + verify-time password: enabled forced off, problem raised', () => {
    const config = resolveSignupConfig({ SIGNUP_ENABLED: '1', SIGNUP_MODE: 'open', SIGNUP_HMAC_PEPPER: PEPPER, SUPPORT_EMAIL: 'd@example.test' });
    expect(config.enabled).toBe(false);
    expect(config.problems.join(' ')).toContain('SIGNUP_MODE=open');
    const invite = resolveSignupConfig({ SIGNUP_ENABLED: '1', SIGNUP_MODE: 'invite', SIGNUP_HMAC_PEPPER: PEPPER, SUPPORT_EMAIL: 'd@example.test' });
    expect(invite.enabled).toBe(true);
  });

  it('enabled without a usable pepper or SUPPORT_EMAIL → problems, pepper null', () => {
    const config = resolveSignupConfig({ SIGNUP_ENABLED: '1', SIGNUP_HMAC_PEPPER: 'short' });
    expect(config.pepper).toBeNull();
    expect(config.supportEmail).toBeNull();
    expect(config.problems).toHaveLength(2);
    expect(config.problems.join(' ')).not.toContain('short');
  });

  it('a pepper with surrounding whitespace is refused, never trimmed (ADR-056 LOW-5)', () => {
    expect(resolveSignupConfig({ SIGNUP_ENABLED: '1', SIGNUP_HMAC_PEPPER: ` ${PEPPER}` }).pepper).toBeNull();
  });
});

describe('signup digests (ADR-055 K6.2 / K4.2)', () => {
  it('email digest = ADR-056 recipient HMAC on the canonical address (K5.4)', () => {
    const a = signupEmailHmac(PEPPER, 'Ali.Veli+deneme@GMAIL.com');
    expect(a).toBe(signupEmailHmac(PEPPER, 'aliveli@gmail.com'));
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });

  it('IP digest is context-prefixed: never equal to an email digest of the same text', () => {
    expect(signupIpHmac(PEPPER, '203.0.113.7')).toMatch(/^[0-9a-f]{64}$/);
    expect(signupIpHmac(PEPPER, 'a@b.co')).not.toBe(signupEmailHmac(PEPPER, 'a@b.co'));
  });

  it('verification token: 32 random bytes base64url (43 chars), stored only as SHA-256', () => {
    const first = generateVerificationToken();
    const second = generateVerificationToken();
    expect(first.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(first.token).not.toBe(second.token);
    expect(first.tokenHash).toBe(sha256Hex(first.token));
    expect(first.tokenHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('invite code hash ignores surrounding whitespace and letter case (Crockford base32)', () => {
    expect(inviteCodeHash('  PILOT-1  ')).toBe(inviteCodeHash('PILOT-1'));
    expect(inviteCodeHash('pilot-1')).toBe(inviteCodeHash('PILOT-1'));
    expect(inviteCodeHash('PILOT-1')).toBe(sha256Hex('PILOT-1'));
    expect(inviteCodeHash('PILOT-2')).not.toBe(inviteCodeHash('PILOT-1'));
  });
});
