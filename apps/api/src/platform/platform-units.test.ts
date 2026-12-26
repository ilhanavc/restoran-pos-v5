/** ADR-065 PR-3 — TOTP, secret sealing, settings and the M8 startup check. */
import { randomBytes, randomUUID } from 'node:crypto';
import { clientIpKey } from '../utils/client-ip-key.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolvePlatformConfig } from './config.js';
import { PlatformDbError } from './identity.js';
import { openSecret, sealSecret } from './secret-seal.js';
import { startPlatform, type PlatformStartup } from './startup.js';
import { base32, generateTotpSecret, hotp, matchTotp, otpauthUri, totpStep } from './totp.js';

describe('TOTP (RFC 6238)', () => {
  const secret = Buffer.from('12345678901234567890', 'ascii');

  it.each([
    [59, '94287082'],
    [1_111_111_109, '07081804'],
    [1_111_111_111, '14050471'],
    [1_234_567_890, '89005924'],
    [2_000_000_000, '69279037'],
    [20_000_000_000, '65353130'],
  ])('appendix B, SHA-1, T = %d s → %s', (seconds, code) => {
    const step = totpStep(new Date(seconds * 1000));
    expect(hotp(secret, step, 8)).toBe(code);
    expect(hotp(secret, step)).toBe(code.slice(2));
  });

  it('accepts the step before and after and names the step; two away, or a wrong length, is refused', () => {
    const now = new Date(1_234_567_890_000);
    const step = totpStep(now);
    for (const offset of [-1, 0, 1]) expect(matchTotp(secret, hotp(secret, step + offset), now)).toBe(step + offset);
    for (const offset of [-2, 2]) expect(matchTotp(secret, hotp(secret, step + offset), now)).toBeNull();
    expect(matchTotp(secret, '', now)).toBeNull();
    expect(matchTotp(secret, '0059240', now)).toBeNull();
  });

  it('base32 matches RFC 4648 §10; the QR content carries the handle, not an address', () => {
    expect(['f', 'fo', 'foo', 'foob', 'fooba', 'foobar'].map((s) => base32(Buffer.from(s)))).toEqual([
      'MY', 'MZXQ', 'MZXW6', 'MZXW6YQ', 'MZXW6YTB', 'MZXW6YTBOI',
    ]);
    const url = new URL(otpauthUri(secret, 'ilhan'));
    expect(decodeURIComponent(url.pathname)).toMatch(/Restoran POS Yönetim:ilhan$/);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      secret: base32(secret), issuer: 'Restoran POS Yönetim', algorithm: 'SHA1', digits: '6', period: '30',
    });
    expect(generateTotpSecret()).toHaveLength(20);
  });
});

describe('secret sealing (K1.4)', () => {
  const key = randomBytes(32);
  const secret = randomBytes(20);
  const operatorId = randomUUID();
  const setup = { use: 'setup', operatorId, tokenHash: 'a'.repeat(64) } as const;

  it('opens for its own purpose only: not for another account, link, use or key', () => {
    const sealed = sealSecret(key, secret, setup);
    expect(openSecret(key, sealed, setup)).toEqual(secret);
    expect(sealed).not.toContain(secret.toString('base64url'));
    expect(openSecret(key, sealed, { ...setup, operatorId: randomUUID() })).toBeNull();
    expect(openSecret(key, sealed, { ...setup, tokenHash: 'b'.repeat(64) })).toBeNull();
    expect(openSecret(key, sealed, { use: 'rest', operatorId })).toBeNull();
    expect(openSecret(randomBytes(32), sealed, setup)).toBeNull();
    // Accepted by the CHECK of mig 087.
    expect(sealSecret(key, secret, { use: 'rest', operatorId })).toMatch(/^[A-Za-z0-9+/=_.:-]{16,255}$/);
  });

  it('a changed byte, a shortened tag or garbage → null, no exception', () => {
    const [v, iv, body, tag] = sealSecret(key, secret, setup).split('.');
    const flipped = Buffer.from(body ?? '', 'base64url');
    flipped[0] = (flipped[0] ?? 0) ^ 1;
    const short = Buffer.from(tag ?? '', 'base64url').subarray(0, 4).toString('base64url');
    for (const bad of [`${v}.${iv}.${flipped.toString('base64url')}.${tag}`, `${v}.${iv}.${body}.${short}`, `v2.${iv}.${body}.${tag}`, '', 'x.y.z']) {
      expect(openSecret(key, bad, setup)).toBeNull();
    }
  });
});

it.each([
  ['192.0.2.7', '192.0.2.7'],
  ['::ffff:192.0.2.7', '192.0.2.7'],
  ['2001:db8:1:2:3:4:5:6', '2001:db8:1:2::/64'],
  ['2001:0DB8:0001:2::9', '2001:db8:1:2::/64'],
  ['2001:db8::9', '2001:db8:0:0::/64'],
  ['2001:db8:0:1::', '2001:db8:0:1::/64'],
  ['::1', '0:0:0:0::/64'],
  ['64:ff9b::192.0.2.7', '64:ff9b:0:0::/64'],
  [undefined, '<no-ip>'],
])('rate-limit key of %s → %s', (ip, key) => {
  expect(clientIpKey(ip)).toBe(key);
});

it('a driver error that quotes the row travels on as its SQLSTATE only', () => {
  const driver = Object.assign(new Error('Failing row contains (gizli@example.com, $2b$12$abc)'), { code: '23514', detail: 'gizli@example.com' });
  const err = new PlatformDbError('platform_session_open', driver);
  expect(err.message).toBe('platform_session_open failed (SQLSTATE 23514)');
  expect(JSON.stringify(err, Object.getOwnPropertyNames(err))).not.toContain('gizli');
});

const KEY = randomBytes(32).toString('base64');
const ENV = {
  NODE_ENV: 'production',
  PLATFORM_ENABLED: '1',
  PLATFORM_ORIGIN: 'https://yonetim.example.test',
  PLATFORM_TOTP_KEY: KEY,
  PLATFORM_DATABASE_URL: 'postgresql://app_platform@127.0.0.1:1/none',
  WEB_ORIGIN: 'https://example.test',
};

describe('settings', () => {
  it('off unless the flag is exactly 1; complete settings give host and key', () => {
    for (const flag of [undefined, '', '0', 'true']) {
      expect(resolvePlatformConfig({ ...ENV, PLATFORM_ENABLED: flag })).toEqual({ state: 'off' });
    }
    expect(resolvePlatformConfig(ENV)).toMatchObject({
      state: 'ok', config: { origin: 'https://yonetim.example.test', host: 'yonetim.example.test' },
    });
  });

  it.each([
    ['http in production', { PLATFORM_ORIGIN: 'http://yonetim.example.test' }, 'PLATFORM_ORIGIN'],
    ['an address with a path', { PLATFORM_ORIGIN: 'https://yonetim.example.test/x' }, 'PLATFORM_ORIGIN'],
    ['the restaurant address', { PLATFORM_ORIGIN: 'https://example.test' }, 'WEB_ORIGIN'],
    ['a short key', { PLATFORM_TOTP_KEY: 'c2hvcnQ=' }, 'PLATFORM_TOTP_KEY'],
    ['a key with a stray character', { PLATFORM_TOTP_KEY: `*${KEY}` }, 'PLATFORM_TOTP_KEY'],
    ['no database', { PLATFORM_DATABASE_URL: '' }, 'PLATFORM_DATABASE_URL'],
  ])('%s → invalid; the value is not repeated in the problem', (_name, change, mentions) => {
    const result = resolvePlatformConfig({ ...ENV, ...change });
    expect(result.state).toBe('invalid');
    const text = result.state === 'invalid' ? result.problems.join(' ') : '';
    expect(text).toContain(mentions);
    for (const value of Object.values(change)) if (value !== '') expect(text).not.toContain(value);
  });
});

describe('startup check M8 (K3.7): a wrong setting closes the screen, never the process', () => {
  const DB_URL = process.env['DATABASE_URL'];
  const started: PlatformStartup[] = [];
  afterEach(async () => {
    for (const s of started.splice(0)) await s.pool?.end();
  });

  async function start(databaseUrl: string, change: Record<string, string> = {}) {
    const env: Record<string, string | undefined> = { ...ENV, PLATFORM_DATABASE_URL: databaseUrl, ...change };
    const alarms: string[] = [];
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    const startup = startPlatform({
      env,
      logger: { info: vi.fn(), error: vi.fn() },
      captureError: (err) => alarms.push(err.message),
    });
    started.push(startup);
    const openBefore = startup.runtime?.isOpen();
    await startup.ready;
    expect(exit).not.toHaveBeenCalled();
    exit.mockRestore();
    return { env, alarms, openBefore, open: startup.runtime?.isOpen() ?? false };
  }

  it('flag off → no pool, no alarm; the secrets leave the environment all the same', async () => {
    const r = await start('postgresql://geheim@127.0.0.1:1/x', { PLATFORM_ENABLED: '0' });
    expect(r).toMatchObject({ alarms: [], open: false });
    expect(r.env).not.toHaveProperty('PLATFORM_DATABASE_URL');
    expect(r.env).not.toHaveProperty('PLATFORM_TOTP_KEY');
  });

  it('invalid settings or an unreachable database → closed, one alarm without the connection string', async () => {
    const invalid = await start('postgresql://geheim@127.0.0.1:1/x', { PLATFORM_TOTP_KEY: 'x' });
    const unreachable = await start('postgresql://geheim:geheim@127.0.0.1:1/x');
    for (const r of [invalid, unreachable]) {
      expect(r.open).toBe(false);
      expect(r.alarms).toHaveLength(1);
      expect(r.alarms[0]).toContain('API yeniden başlatılmalı');
      expect(r.alarms[0]).not.toContain('geheim');
    }
  });

  it.skipIf(DB_URL === undefined)('app_platform → open, but only after the check; any other role → closed + alarm', async () => {
    const as = (role: string): string => {
      const url = new URL(DB_URL ?? '');
      url.searchParams.set('options', `-c role=${role}`);
      return url.toString();
    };
    const good = await start(as('app_platform'));
    expect(good).toMatchObject({ openBefore: false, open: true, alarms: [] });
    for (const role of ['app_tenant', 'cron_purger', 'postgres']) {
      const bad = await start(as(role));
      expect(bad.open, role).toBe(false);
      expect(bad.alarms, role).toEqual([expect.stringContaining('M8 FAIL')]);
    }
  });
});
