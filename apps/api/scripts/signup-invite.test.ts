/**
 * ADR-055 PR-6 — invite script (`scripts/signup-invite.ts`).
 *
 * Unit: argument parsing (strict flags, days range, note shape, hash prefix),
 * code generation (format, ≥ 80 bits, schema round trip, `inviteCodeHash`).
 * Integration (real DB): create / list / revoke inside rolled-back transactions,
 * and the decisive check — a created code is accepted by the real
 * `signup_request_create` invite gate as `app_signup`, a revoked one is not.
 * CLI (spawned): role refusals, WEB_ORIGIN refusal, dry-run writes nothing.
 * Rows a spawned real `create` writes are deleted in `afterAll`.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql, type Kysely } from 'kysely';
import { createPool, createKysely, type DB } from '@restoran-pos/db';
import { SignupInviteCodeSchema } from '@restoran-pos/shared-types';
import { inviteCodeHash } from '../src/signup/digests.js';
import {
  INVITE_CODE_BITS,
  SignupInviteRefusedError,
  buildInviteLink,
  createInvite,
  generateInviteCode,
  listInvites,
  parseSignupInviteArgs,
  revokeInvite,
  runSignupInviteCommand,
} from './signup-invite.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const HAS_DB = DATABASE_URL !== undefined && DATABASE_URL.length > 0;
const CODE_RE = /^[0-9A-HJKMNP-TV-Z]{5}(-[0-9A-HJKMNP-TV-Z]{5}){3}$/;

describe('parseSignupInviteArgs', () => {
  it('parses create (defaults and flags), list, revoke', () => {
    expect(parseSignupInviteArgs(['create'])).toEqual({ mode: 'create', days: 7, note: null, dryRun: false });
    expect(parseSignupInviteArgs(['create', '--days', '14', '--note', 'Kebapçı pilot', '--dry-run'])).toEqual({
      mode: 'create', days: 14, note: 'Kebapçı pilot', dryRun: true,
    });
    expect(parseSignupInviteArgs(['list'])).toEqual({ mode: 'list' });
    expect(parseSignupInviteArgs(['revoke', 'ABCDEF0123', '--dry-run'])).toEqual({
      mode: 'revoke', hashPrefix: 'abcdef0123', dryRun: true,
    });
  });

  it('a misspelt / unknown / repeated flag is REFUSED — a typo never turns a dry-run into a write', () => {
    for (const typo of ['--dryrun', '–dry-run', '--dry_run', '--force', '--day']) {
      expect(() => parseSignupInviteArgs(['create', typo])).toThrow('Tanınmayan argüman');
    }
    expect(() => parseSignupInviteArgs(['create', '--days', '3', '--days', '4'])).toThrow('iki kez');
    expect(() => parseSignupInviteArgs(['create', '--dry-run', '--dry-run'])).toThrow('iki kez');
    expect(() => parseSignupInviteArgs(['list', '--dry-run'])).toThrow('Tanınmayan argüman');
    expect(() => parseSignupInviteArgs(['revoke', 'abcdef01', 'abcdef02'])).toThrow('Tanınmayan argüman');
    expect(() => parseSignupInviteArgs(['revoke', 'abcdef01', '--days', '3'])).toThrow('Tanınmayan argüman');
  });

  it('refuses unknown mode, bad days, bad note, bad prefix, flag without value', () => {
    expect(() => parseSignupInviteArgs([])).toThrow('Kip');
    expect(() => parseSignupInviteArgs(['delete'])).toThrow('Kip');
    for (const days of ['0', '31', '-3', '2.5', '7d', '']) {
      expect(() => parseSignupInviteArgs(['create', '--days', days])).toThrow(SignupInviteRefusedError);
    }
    expect(() => parseSignupInviteArgs(['create', '--days'])).toThrow('bir değer bekliyor');
    expect(() => parseSignupInviteArgs(['create', '--days', '--dry-run'])).toThrow('bir değer bekliyor');
    for (const note of ['ali@example.com', '+90 555 000 00 00', '0555 000 00 00', '555-123-4567', 'pilot 1234567', 'x'.repeat(41)]) {
      expect(() => parseSignupInviteArgs(['create', '--note', note])).toThrow('--note');
    }
    // Up to 6 digits stays a label (dates, short numbers).
    expect(parseSignupInviteArgs(['create', '--note', 'pilot 2026-12'])).toMatchObject({ note: 'pilot 2026-12' });
    expect(() => parseSignupInviteArgs(['revoke'])).toThrow('özet öneki');
    for (const prefix of ['abc1234', 'xyz12345', 'a'.repeat(65)]) {
      expect(() => parseSignupInviteArgs(['revoke', prefix])).toThrow('Özet öneki');
    }
  });
});

describe('generateInviteCode', () => {
  it('is ≥ 80 bits, grouped Crockford base32, and passes the signup schema unchanged', () => {
    expect(INVITE_CODE_BITS).toBeGreaterThanOrEqual(80);
    const code = generateInviteCode();
    expect(code).toMatch(CODE_RE);
    expect(SignupInviteCodeSchema.parse(code)).toBe(code);
  });

  it('uses every random byte (two different inputs → two different codes; all symbols reachable)', () => {
    const zeros = generateInviteCode((n) => Buffer.alloc(n, 0));
    const ones = generateInviteCode((n) => Buffer.alloc(n, 31));
    expect(zeros).toBe('00000-00000-00000-00000');
    expect(ones).toBe('ZZZZZ-ZZZZZ-ZZZZZ-ZZZZZ');
    const seen = new Set<string>();
    for (let i = 0; i < 50; i += 1) seen.add(generateInviteCode());
    expect(seen.size).toBe(50);
  });

  it('round trip: the hash of the code as typed / pasted with whitespace is the same digest the route computes', () => {
    const code = generateInviteCode();
    const stored = inviteCodeHash(code);
    expect(stored).toMatch(/^[0-9a-f]{64}$/);
    // The route parses with the schema (trim) and then hashes — same digest.
    expect(inviteCodeHash(SignupInviteCodeSchema.parse(`  ${code}\n`))).toBe(stored);
    // Crockford is case-insensitive: a code retyped in lower case passes the schema and hashes the same.
    expect(inviteCodeHash(SignupInviteCodeSchema.parse(code.toLowerCase()))).toBe(stored);
    // The link carries the code verbatim (URL-safe alphabet).
    const link = new URL(buildInviteLink('https://restoranpos.org', code));
    expect(link.pathname).toBe('/kayit');
    expect(inviteCodeHash(link.searchParams.get('davet') ?? '')).toBe(stored);
  });
});

class Rollback extends Error {}

describe.skipIf(!HAS_DB)('signup-invite — DB writes (always rolled back)', () => {
  let db: Kysely<DB>;

  beforeAll(() => {
    db = createKysely(createPool({ connectionString: DATABASE_URL ?? '', max: 2 }));
  });
  afterAll(async () => {
    await db.destroy();
  });

  async function inRolledBackTx(body: (trx: Kysely<DB>) => Promise<void>): Promise<void> {
    await expect(
      db.transaction().execute(async (trx) => {
        await body(trx);
        throw new Rollback('rollback');
      }),
    ).rejects.toBeInstanceOf(Rollback);
  }

  /** The real invite gate, as `app_signup`: `invite_invalid` or anything after it. */
  async function requestOutcome(trx: Kysely<DB>, inviteHash: string): Promise<string> {
    await sql`savepoint as_signup`.execute(trx);
    await sql`set local role app_signup`.execute(trx);
    const hex = (): string => randomBytes(32).toString('hex');
    const consents = JSON.stringify([
      { kind: 'terms', version: '2026-12-04', sha256: hex() },
      { kind: 'privacy_notice', version: '2026-12-04', sha256: hex() },
    ]);
    const res = await sql<{ outcome: string }>`
      select public.signup_request_create(
        ${`davet-${randomUUID().slice(0, 8)}@example.com`}, ${`$2b$12$${'a'.repeat(22)}${'b'.repeat(31)}`},
        ${'Davet Lokanta'}, ${consents}::jsonb, ${hex()}, ${hex()}, ${hex()}, ${inviteHash}
      ) as outcome`.execute(trx);
    await sql`rollback to savepoint as_signup`.execute(trx);
    return res.rows[0]?.outcome ?? 'no-row';
  }

  it('create stores ONLY the SHA-256 of the code; the invite gate accepts it; revoke makes it invalid', async () => {
    await inRolledBackTx(async (trx) => {
      const invite = await createInvite(trx, 7);
      const hash = inviteCodeHash(invite.code);
      const rows = await sql<{ invite_hash: string; days: number; used_at: Date | null }>`
        select invite_hash, round(extract(epoch from expires_at - created_at) / 86400)::int as days, used_at
          from signup_invites where invite_hash = ${hash}`.execute(trx);
      expect(rows.rows).toEqual([{ invite_hash: hash, days: 7, used_at: null }]);
      // Nothing that looks like the code itself is stored anywhere in the row.
      const raw = await sql<{ row: string }>`select t::text as row from signup_invites t where invite_hash = ${hash}`.execute(trx);
      expect(raw.rows[0]?.row).not.toContain(invite.code);

      // Accepted by the gate (it then stops on the consent check or succeeds — never `invite_invalid`).
      expect(await requestOutcome(trx, hash)).not.toBe('invite_invalid');
      expect(await requestOutcome(trx, inviteCodeHash(invite.code.toLowerCase()))).not.toBe('invite_invalid');
      expect(await requestOutcome(trx, inviteCodeHash(generateInviteCode()))).toBe('invite_invalid');

      const listed = (await listInvites(trx)).find((r) => r.hash === invite.hashPrefix);
      expect(listed).toMatchObject({ state: 'gecerli', usedAt: null, usedTenantId: null });
      expect(JSON.stringify(await listInvites(trx))).not.toContain(invite.code);

      expect(await revokeInvite(trx, hash.slice(0, 10))).toEqual({ hash: invite.hashPrefix, wasExpired: false });
      expect(await requestOutcome(trx, hash)).toBe('invite_invalid');
      await expect(revokeInvite(trx, hash.slice(0, 10))).rejects.toThrow('davet yok');
    });
  });

  it('revoke refuses a used invite and an ambiguous prefix; list reports used / expired states', async () => {
    await inRolledBackTx(async (trx) => {
      const usedTenant = randomUUID();
      // Two hashes sharing a 9-char prefix, one used, one expired.
      const used = `abcabcabc${'1'.repeat(55)}`;
      const expired = `abcabcabc${'2'.repeat(55)}`;
      await sql`delete from signup_invites where starts_with(invite_hash, 'abcabcabc')`.execute(trx);
      await sql`insert into signup_invites (invite_hash, created_at, expires_at, used_at, used_tenant_id) values
        (${used}, now() - interval '2 days', now() + interval '5 days', now() - interval '1 day', ${usedTenant}::uuid),
        (${expired}, now() - interval '9 days', now() - interval '2 days', null, null)`.execute(trx);

      await expect(revokeInvite(trx, 'abcabcabc')).rejects.toThrow('2 davetle eşleşiyor');
      await expect(revokeInvite(trx, used.slice(0, 12))).rejects.toThrow('zaten kullanılmış');
      expect(await revokeInvite(trx, expired.slice(0, 12))).toEqual({ hash: expired.slice(0, 12), wasExpired: true });

      const list = await listInvites(trx);
      expect(list.find((r) => r.hash === used.slice(0, 12))).toMatchObject({ state: 'kullanildi', usedTenantId: usedTenant });
    });
  });

  it('create --dry-run really rolls back', async () => {
    const before = await sql<{ n: number }>`select count(*)::int as n from signup_invites`.execute(db);
    const result = await runSignupInviteCommand(db, { mode: 'create', days: 3, note: null, dryRun: true });
    expect(result.mode).toBe('create');
    const after = await sql<{ n: number }>`select count(*)::int as n from signup_invites`.execute(db);
    expect(after.rows[0]?.n).toBe(before.rows[0]?.n);
  });
});

describe.skipIf(!HAS_DB)('signup-invite CLI (spawned)', { timeout: 60_000 }, () => {
  const require = createRequire(import.meta.url);
  const TSX_CLI = require.resolve('tsx/cli');
  const SCRIPT = fileURLToPath(new URL('./signup-invite.ts', import.meta.url));
  const createdHashes: string[] = [];

  /**
   * Async on purpose: a blocking `spawnSync` starves the vitest worker's RPC
   * (≈ 6 s per tsx start on this machine → "Timeout calling onTaskUpdate").
   */
  function runCli(
    env: Record<string, string>,
    args: readonly string[],
  ): Promise<{ status: number; stdout: string; stderr: string }> {
    const baseEnv: Record<string, string> = {};
    for (const key of ['PATH', 'Path', 'SystemRoot', 'TEMP', 'TMP', 'HOME', 'USERPROFILE']) {
      const value = process.env[key];
      if (value !== undefined) baseEnv[key] = value;
    }
    return new Promise((resolve) => {
      execFile(
        process.execPath,
        [TSX_CLI, SCRIPT, ...args],
        { env: { ...baseEnv, ...env }, encoding: 'utf8', timeout: 30_000 },
        (err, stdout, stderr) => {
          const code = err === null ? 0 : typeof err.code === 'number' ? err.code : -1;
          resolve({ status: code, stdout, stderr });
        },
      );
    });
  }

  function asRole(role: string): string {
    const url = new URL(DATABASE_URL ?? '');
    url.searchParams.set('options', `-c role=${role}`);
    return url.toString();
  }

  const MIGRATOR = { MIGRATOR_DATABASE_URL: asRole('migrator'), NODE_ENV: 'production', WEB_ORIGIN: 'https://restoranpos.org' };

  afterAll(async () => {
    if (createdHashes.length === 0) return;
    const db = createKysely(createPool({ connectionString: DATABASE_URL ?? '', max: 1 }));
    try {
      for (const h of createdHashes) await sql`delete from signup_invites where invite_hash = ${h}`.execute(db);
    } finally {
      await db.destroy();
    }
  });

  it('no MIGRATOR_DATABASE_URL → refused before connecting (no DATABASE_URL fallback)', async () => {
    const r = await runCli({ DATABASE_URL: DATABASE_URL ?? '' }, ['list']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('[signup-invite] reddedildi: MIGRATOR_DATABASE_URL tanımlı değil');
  });

  it('app_tenant / cron_purger / production superuser / NODE_ENV unset superuser → refused', async () => {
    const [tenant, cron, prod, unset] = await Promise.all([
      runCli({ MIGRATOR_DATABASE_URL: asRole('app_tenant'), NODE_ENV: 'test' }, ['list']),
      runCli({ MIGRATOR_DATABASE_URL: asRole('cron_purger'), NODE_ENV: 'test' }, ['list']),
      runCli({ MIGRATOR_DATABASE_URL: DATABASE_URL ?? '', NODE_ENV: 'production' }, ['list']),
      runCli({ MIGRATOR_DATABASE_URL: DATABASE_URL ?? '' }, ['list']),
    ]);
    expect(tenant.status).toBe(1);
    expect(tenant.stderr).toContain('bağlı rol "app_tenant" migrator değil');
    expect(cron.status).toBe(1);
    expect(cron.stderr).toContain('bağlı rol "cron_purger" migrator değil');
    expect(prod.status).toBe(1);
    expect(prod.stderr).toContain('migrator değil');
    expect(unset.status).toBe(1);
    expect(unset.stderr).toContain('migrator değil');
  });

  it('create without a valid WEB_ORIGIN → refused before any write', async () => {
    for (const origin of [undefined, 'http://restoranpos.org', 'https://restoranpos.org/kayit']) {
      const env: Record<string, string> = { MIGRATOR_DATABASE_URL: asRole('migrator'), NODE_ENV: 'production' };
      if (origin !== undefined) env['WEB_ORIGIN'] = origin;
      const r = await runCli(env, ['create']);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('WEB_ORIGIN');
      expect(r.stdout).not.toContain('DAVET KODU');
    }
  });

  it('as migrator: create prints the code once + link; list shows only the hash; revoke deletes it', async () => {
    const dry = await runCli(MIGRATOR, ['create', '--dry-run']);
    expect(dry.status, dry.stderr).toBe(0);
    expect(dry.stdout).toContain('DRY-RUN');
    expect(dry.stdout).not.toMatch(new RegExp(CODE_RE.source.slice(1, -1)));

    const created = await runCli(MIGRATOR, ['create', '--days', '2', '--note', 'test']);
    expect(created.status, created.stderr).toBe(0);
    const code = /\b([0-9A-Z]{5}(?:-[0-9A-Z]{5}){3})\b/.exec(created.stdout)?.[1] ?? '';
    expect(code).toMatch(CODE_RE);
    const hash = inviteCodeHash(code);
    createdHashes.push(hash);
    expect(created.stdout).toContain(`https://restoranpos.org/kayit?davet=${code}`);
    expect(created.stdout.split(code).length - 1).toBe(2); // the code line + the link, nothing else

    const listed = await runCli(MIGRATOR, ['list']);
    expect(listed.status, listed.stderr).toBe(0);
    expect(listed.stdout).toContain(hash.slice(0, 12));
    expect(listed.stdout).not.toContain(code);

    const revoked = await runCli(MIGRATOR, ['revoke', hash.slice(0, 16)]);
    expect(revoked.status, revoked.stderr).toBe(0);
    expect(revoked.stdout).toContain('silindi');
    expect((await runCli(MIGRATOR, ['list'])).stdout).not.toContain(hash.slice(0, 12));
  });
});
