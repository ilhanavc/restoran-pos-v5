/**
 * ADR-065 K1.3 — `scripts/platform-operator.ts`. Unit: argument parsing. Integration
 * (superuser standing in for `migrator`): create / reset / disable. Spawned CLI: what
 * is printed, and the refusals before any write.
 */
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import type { Kysely } from 'kysely';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createKysely, createPool, type DB } from '@restoran-pos/db';
import { sha256Hex } from '../src/signup/digests.js';
import {
  parsePlatformOperatorArgs,
  runCli,
  PlatformOperatorRefusedError,
  runPlatformOperatorCommand,
  setupLink,
  type PlatformOperatorCommand,
} from './platform-operator.js';

const DB_URL = process.env['DATABASE_URL'];
const BCRYPT = `$2b$12$${'a'.repeat(53)}`;

describe('parsePlatformOperatorArgs', () => {
  it('reads the three modes; the e-mail is lower-cased', () => {
    expect(parsePlatformOperatorArgs(['create', '--handle', 'ilhan', '--email', 'Ben@Example.com'])).toEqual({
      mode: 'create', handle: 'ilhan', email: 'ben@example.com',
    });
    expect(parsePlatformOperatorArgs(['reset', '--handle', 'ilhan'])).toEqual({ mode: 'reset', handle: 'ilhan' });
    expect(parsePlatformOperatorArgs(['disable', '--handle', 'ilhan'])).toEqual({ mode: 'disable', handle: 'ilhan' });
  });

  it.each([
    ['unknown mode', ['delete', '--handle', 'ilhan'], 'Kip'],
    ['no mode', [], 'Kip'],
    ['no handle', ['reset'], '--handle zorunlu'],
    ['no e-mail', ['create', '--handle', 'ilhan'], '--email zorunlu'],
    ['broken e-mail', ['create', '--handle', 'ilhan', '--email', 'ilhan'], 'geçerli bir e-posta'],
    ['a full name as handle', ['reset', '--handle', 'İlhan Avcı'], '--handle bir kısa ad'],
    ['a flag of another mode', ['reset', '--handle', 'ilhan', '--email', 'a@b.co'], 'Tanınmayan argüman'],
    ['a misspelt flag', ['disable', '--handel', 'ilhan'], 'Tanınmayan argüman'],
    ['a repeated flag', ['disable', '--handle', 'ilhan', '--handle', 'veli'], 'iki kez'],
    ['a flag without a value', ['disable', '--handle'], 'bir değer bekliyor'],
  ])('%s → refused', (_name, argv, message) => {
    expect(() => parsePlatformOperatorArgs(argv)).toThrow(PlatformOperatorRefusedError);
    expect(() => parsePlatformOperatorArgs(argv)).toThrow(message);
  });

  it('the link opens the only page there is (`/`) and carries the token in the fragment', () => {
    const url = new URL(setupLink('https://yonetim.example.test', 'abc'));
    expect([url.pathname, url.search, url.hash]).toEqual(['/', '', '#kurulum=abc']);
  });
});

describe.skipIf(DB_URL === undefined || DB_URL.length === 0)('platform-operator against the database', { timeout: 60_000 }, () => {
  let pool: Pool;
  let db: Kysely<DB>;
  const handles: string[] = [];
  const newHandle = (): string => {
    const handle = `ops-${randomUUID().slice(0, 8)}`;
    handles.push(handle);
    return handle;
  };
  const row = async (handle: string): Promise<Record<string, unknown>> =>
    (await pool.query<Record<string, unknown>>('SELECT * FROM platform_operators WHERE handle = $1', [handle])).rows[0] ?? {};
  const run = (cmd: PlatformOperatorCommand): Promise<string | null> =>
    runPlatformOperatorCommand(db, cmd).then((r) => r.token);

  /** An account as it is after set-up, with an open session. */
  async function enrolled(): Promise<string> {
    const handle = newHandle();
    await run({ mode: 'create', handle, email: `${handle}@example.com` });
    await pool.query(
      `UPDATE platform_operators SET password_hash = $2, totp_secret_enc = repeat('x', 32), last_totp_step = 7,
              code_fail_count = 3, code_fail_since = now(), enroll_token_hash = NULL, enroll_expires_at = NULL WHERE handle = $1`,
      [handle, BCRYPT],
    );
    await pool.query(
      `INSERT INTO platform_sessions (token_hash, operator_id, expires_at)
       SELECT $2, id, now() + interval '8 hours' FROM platform_operators WHERE handle = $1`,
      [handle, sha256Hex(handle)],
    );
    return handle;
  }
  const sessions = async (handle: string): Promise<number> =>
    (await pool.query('SELECT 1 FROM platform_sessions s JOIN platform_operators o ON o.id = s.operator_id WHERE o.handle = $1', [handle])).rowCount ?? -1;

  beforeAll(() => {
    pool = createPool({ connectionString: DB_URL ?? '', max: 2 });
    db = createKysely(pool);
  });
  afterAll(async () => {
    await pool.query('DELETE FROM platform_operators WHERE handle = ANY($1)', [handles]);
    await db.destroy();
  });

  it('create: only the digest of the token is stored, valid 30 minutes; a taken name or address is refused', async () => {
    const handle = newHandle();
    const token = await run({ mode: 'create', handle, email: `${handle}@example.com` });
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const made = await row(handle);
    expect(made).toMatchObject({ enroll_token_hash: sha256Hex(token ?? ''), password_hash: null, totp_secret_enc: null });
    expect(JSON.stringify(made)).not.toContain(token);
    const left = (made['enroll_expires_at'] as Date).getTime() - Date.now();
    expect(left).toBeGreaterThan(29 * 60_000);
    expect(left).toBeLessThanOrEqual(30 * 60_000);

    await expect(run({ mode: 'create', handle, email: 'baska@example.com' })).rejects.toThrow('zaten var');
    await expect(run({ mode: 'create', handle: newHandle(), email: `${handle}@example.com` })).rejects.toThrow('zaten var');
    expect(await row(handle)).toEqual(made);
  });

  it.each(['reset', 'disable'] as const)('%s: password, code secret, link and sessions go together', async (mode) => {
    const handle = await enrolled();
    const token = await run({ mode, handle });
    const after = await row(handle);
    expect(after).toMatchObject({ password_hash: null, totp_secret_enc: null, last_totp_step: null, code_fail_count: 0 });
    expect(await sessions(handle)).toBe(0);
    if (mode === 'reset') {
      expect(after).toMatchObject({ enroll_token_hash: sha256Hex(token ?? ''), disabled_at: null });
    } else {
      expect(token).toBeNull();
      expect(after).toMatchObject({ enroll_token_hash: null, disabled_at: expect.any(Date) });
      // The way back.
      await run({ mode: 'reset', handle });
      expect(await row(handle)).toMatchObject({ disabled_at: null });
    }
  });

  it('a failure in the middle changes nothing: the sessions cannot go without the credentials, or stay behind', async () => {
    const handle = await enrolled();
    const before = await row(handle);
    await pool.query(`CREATE FUNCTION public.nc_keep_sessions() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'boom'; END $$`);
    try {
      await pool.query('CREATE TRIGGER nc_keep BEFORE DELETE ON platform_sessions FOR EACH ROW EXECUTE FUNCTION public.nc_keep_sessions()');
      await expect(run({ mode: 'reset', handle })).rejects.toThrow('boom');
    } finally {
      await pool.query('DROP FUNCTION public.nc_keep_sessions() CASCADE');
    }
    expect(await row(handle)).toEqual(before);
    expect(await sessions(handle)).toBe(1);
  });

  it('an unknown handle is refused', async () => {
    await expect(run({ mode: 'reset', handle: 'ops-nobody' })).rejects.toThrow('yok');
  });

  describe('CLI', () => {
    const TSX_CLI = createRequire(import.meta.url).resolve('tsx/cli');
    const SCRIPT = fileURLToPath(new URL('./platform-operator.ts', import.meta.url));
    function cli(args: readonly string[], env: Record<string, string>): { status: number | null; out: string; err: string } {
      const base: Record<string, string> = {};
      for (const key of ['PATH', 'Path', 'SystemRoot', 'TEMP', 'TMP', 'HOME', 'USERPROFILE']) {
        const value = process.env[key];
        if (value !== undefined) base[key] = value;
      }
      const r = spawnSync(process.execPath, [TSX_CLI, SCRIPT, ...args], { env: { ...base, ...env }, encoding: 'utf8', timeout: 30_000 });
      return { status: r.status, out: r.stdout, err: r.stderr };
    }
    const as = (role: string): string => {
      const url = new URL(DB_URL ?? '');
      url.searchParams.set('options', `-c role=${role}`);
      return url.toString();
    };
    const ORIGIN = 'https://yonetim.example.test';

    /** The same command as if a person sat at the terminal. */
    async function atTerminal(args: readonly string[]): Promise<string> {
      const lines: string[] = [];
      const env = { MIGRATOR_DATABASE_URL: DB_URL ?? '', PLATFORM_ORIGIN: ORIGIN };
      await runCli(args, env, { isTTY: true, print: (line) => lines.push(line) });
      return lines.join('\n');
    }

    it('create / reset with the output going into a pipe → refused before anything is written; disable works', async () => {
      const env = { MIGRATOR_DATABASE_URL: DB_URL ?? '', PLATFORM_ORIGIN: ORIGIN };
      const handle = await enrolled();
      const before = await row(handle);
      const made = newHandle();
      for (const args of [['reset', '--handle', handle], ['create', '--handle', made, '--email', `${made}@example.com`]]) {
        const r = cli(args, env);
        expect(r).toMatchObject({ status: 1, out: '' });
        expect(r.err).toContain('terminal değil');
      }
      expect(await row(handle)).toEqual(before);
      expect(await sessions(handle)).toBe(1);
      expect(await row(made)).toEqual({});
      expect(cli(['disable', '--handle', handle], env)).toMatchObject({ status: 0, out: expect.stringContaining('KAPATILDI') });
    });

    it('reset says when it reopened a disabled account, and only then', async () => {
      const handle = await enrolled();
      expect(await atTerminal(['reset', '--handle', handle])).not.toContain('yeniden açtı');
      await run({ mode: 'disable', handle });
      expect(await atTerminal(['reset', '--handle', handle])).toContain('Hesap KAPALIYDI, bu işlem onu yeniden açtı');
    });

    it('reset prints one link and neither password, secret nor address', async () => {
      const handle = await enrolled();
      const out = await atTerminal(['reset', '--handle', handle]);
      const links = out.match(/https:\/\/yonetim\.example\.test\/#kurulum=([A-Za-z0-9_-]{43})/g) ?? [];
      expect(links).toHaveLength(1);
      expect((await row(handle))['enroll_token_hash']).toBe(sha256Hex(links[0]?.split('=')[1] ?? ''));
      for (const secret of [BCRYPT, 'xxxx', `${handle}@example.com`]) expect(out).not.toContain(secret);
    });

    it('no PLATFORM_ORIGIN, or a role that cannot bypass RLS → refused, the account untouched', async () => {
      const handle = await enrolled();
      const before = await row(handle);
      const reset = (env: NodeJS.ProcessEnv): Promise<void> =>
        runCli(['reset', '--handle', handle], env, { isTTY: true, print: () => undefined });
      await expect(reset({ MIGRATOR_DATABASE_URL: DB_URL ?? '' })).rejects.toThrow('PLATFORM_ORIGIN');
      await expect(reset({ DATABASE_URL: DB_URL ?? '', PLATFORM_ORIGIN: ORIGIN })).rejects.toThrow('MIGRATOR_DATABASE_URL');
      await expect(reset({ MIGRATOR_DATABASE_URL: as('app_platform'), PLATFORM_ORIGIN: ORIGIN })).rejects.toThrow('BYPASSRLS değil');
      const wrongRole = cli(['disable', '--handle', handle], { MIGRATOR_DATABASE_URL: as('app_platform') });
      expect(wrongRole.status).toBe(1);
      expect(wrongRole.err).toContain('[platform-operator] reddedildi');
      expect(await row(handle)).toEqual(before);
    });
  });
});
