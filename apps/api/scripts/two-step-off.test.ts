/**
 * ADR-062 PR-4 — support tool (`scripts/two-step-off.ts`).
 *
 * Unit: argument parsing, masking, the notice never undoing the change.
 * Integration (real DB, the superuser pool standing in for `migrator`): the
 * option, codes and trusted devices of the target go — and ONLY the target's —
 * with one audit row; `--dry-run` and every refusal write nothing.
 */
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import type { Kysely } from 'kysely';
import type { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createKysely, createPool, type DB } from '@restoran-pos/db';
import {
  maskEmail,
  parseTwoStepOffArgs,
  readTwoStepStatus,
  sendTwoStepOffNotice,
  turnTwoStepOff,
  TwoStepOffRefusedError,
  type TwoStepOffCommand,
} from './two-step-off.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const T = '11111111-2222-4333-8444-555555555555';
const U = '66666666-7777-4888-8999-aaaaaaaaaaaa';
const FULL = [
  'off', '--tenant-id', T, '--user-id', U, '--operator', 'ilhan',
  '--reason', 'mailbox_lost', '--verified-via', 'phone_call',
];
const without = (flag: string): string[] => FULL.filter((_, i) => FULL[i] !== flag && FULL[i - 1] !== flag);
const withValue = (flag: string, value: string): string[] => FULL.map((v, i) => (FULL[i - 1] === flag ? value : v));

describe('parseTwoStepOffArgs', () => {
  it('parses both modes', () => {
    expect(parseTwoStepOffArgs(['status', '--tenant-id', T])).toEqual({ mode: 'status', tenantId: T });
    expect(parseTwoStepOffArgs([...FULL, '--dry-run'])).toEqual({
      mode: 'off', tenantId: T, userId: U, operator: 'ilhan',
      reason: 'mailbox_lost', verifiedVia: 'phone_call', dryRun: true,
    });
  });

  it.each(['--tenant-id', '--user-id', '--operator', '--reason', '--verified-via'])('needs %s', (flag) => {
    expect(() => parseTwoStepOffArgs(without(flag))).toThrow(`${flag} zorunlu`);
  });

  it('refuses e-mail as the way the person was identified, and free text', () => {
    expect(() => parseTwoStepOffArgs(withValue('--verified-via', 'email'))).toThrow('--verified-via');
    expect(() => parseTwoStepOffArgs(withValue('--reason', 'kutusunu kaybetti'))).toThrow('--reason');
    expect(() => parseTwoStepOffArgs(withValue('--operator', 'İlhan Avcı'))).toThrow('--operator');
  });

  it('refuses a misspelt or repeated flag instead of writing', () => {
    expect(() => parseTwoStepOffArgs([...FULL, '--dryrun'])).toThrow('Tanınmayan argüman');
    expect(() => parseTwoStepOffArgs([...FULL, '--user-id', U])).toThrow('iki kez');
    expect(() => parseTwoStepOffArgs([...FULL, '--dry-run', '--dry-run'])).toThrow('iki kez');
    expect(() => parseTwoStepOffArgs(['status', '--tenant-id', T, '--dry-run'])).toThrow('Tanınmayan');
    expect(() => parseTwoStepOffArgs(['of', '--tenant-id', T])).toThrow('Kip');
    expect(() => parseTwoStepOffArgs(withValue('--user-id', 'x'))).toThrow('uuid');
  });
});

describe('notice to the account (K6)', () => {
  const cmd = { tenantId: T, userId: U };
  const result = { tenantName: 'Deneme', email: 'kisi@example.com' };
  const sender = (send: () => Promise<'queued'>) => ({ isEnabled: true, send, drain: async () => undefined });

  it('is true only when the provider took the mail', async () => {
    const send = vi.fn(async () => 'queued' as const);
    const ok = { sender: sender(send), findDelivery: async () => ({ status: 'sent' }) };
    expect(await sendTwoStepOffNotice(ok, cmd, result)).toBe(true);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ template: 'account.twoStepOff', to: result.email, tenantId: T }));
    const failed = { ...ok, findDelivery: async () => ({ status: 'failed' }) };
    expect(await sendTwoStepOffNotice(failed, cmd, result)).toBe(false);
  });

  it('never throws: the change is already committed', async () => {
    const broken = { sender: sender(() => Promise.reject(new Error('down'))), findDelivery: async () => null };
    expect(await sendTwoStepOffNotice(broken, cmd, result)).toBe(false);
    expect(await sendTwoStepOffNotice(broken, cmd, { ...result, email: null })).toBe(false);
  });

  it('masks the address on screen', () => {
    expect(maskEmail('kisi@example.com')).toBe('k***@example.com');
    expect(maskEmail(null)).toBe('(e-posta yok)');
  });
});

describe.skipIf(DATABASE_URL === undefined || DATABASE_URL.length === 0)('two-step-off on a real database', () => {
  const tenantA = randomUUID();
  const tenantB = randomUUID();
  const target = randomUUID();
  const colleague = randomUUID();
  const stranger = randomUUID();
  let pool: Pool;
  let db: Kysely<DB>;

  const off = (over: Partial<Extract<TwoStepOffCommand, { mode: 'off' }>> = {}) =>
    turnTwoStepOff(db, {
      mode: 'off', tenantId: tenantA, userId: target, operator: 'ilhan',
      reason: 'mailbox_lost', verifiedVia: 'phone_call', dryRun: false, ...over,
    });

  /** Everything the tool may touch, per user. */
  const state = async () =>
    (
      await pool.query<{ id: string; on: boolean; live_codes: number; devices: number; audits: number }>(
        `SELECT u.id, u.two_step_enabled_at IS NOT NULL AS on,
                (SELECT count(*)::int FROM login_challenges c
                  WHERE c.user_id = u.id AND c.consumed_at IS NULL AND c.expires_at > now()) AS live_codes,
                (SELECT count(*)::int FROM trusted_devices d WHERE d.user_id = u.id) AS devices,
                (SELECT count(*)::int FROM audit_logs a
                  WHERE a.entity_id = u.id AND a.event_type = 'user.two_step_disabled') AS audits
           FROM users u WHERE u.tenant_id = ANY($1) ORDER BY u.username`,
        [[tenantA, tenantB]],
      )
    ).rows;

  const cleanup = async (): Promise<void> => {
    await pool.query('DELETE FROM audit_logs WHERE tenant_id = ANY($1)', [[tenantA, tenantB]]);
    await pool.query('DELETE FROM users WHERE tenant_id = ANY($1)', [[tenantA, tenantB]]);
  };

  beforeAll(async () => {
    pool = createPool({ connectionString: DATABASE_URL ?? '', max: 2 });
    db = createKysely(pool);
    for (const id of [tenantA, tenantB]) {
      await pool.query('INSERT INTO tenants (id, name, slug) VALUES ($1, $2, $2)', [id, `tsoff-${id.slice(0, 8)}`]);
    }
  });

  beforeEach(async () => {
    await cleanup();
    for (const [id, tenant, name] of [
      [target, tenantA, 'a-target'],
      [colleague, tenantA, 'b-colleague'],
      [stranger, tenantB, 'c-stranger'],
    ]) {
      await pool.query(
        `INSERT INTO users (id, tenant_id, email, username, password_hash, role, two_step_enabled_at)
         VALUES ($1, $2, $3, $4, 'x', 'admin', now())`,
        [id, tenant, `${name}-${id}@example.com`, `${name}-${id}`],
      );
      await pool.query(
        `INSERT INTO login_challenges (tenant_id, user_id, purpose, challenge_hash, code_hash, expires_at)
         VALUES ($1, $2, 'login', md5($3) || md5($3), md5($3) || md5($3), now() + interval '10 minutes')`,
        [tenant, id, randomUUID()],
      );
      await pool.query(
        `INSERT INTO trusted_devices (tenant_id, user_id, token_hash, expires_at)
         VALUES ($1, $2, md5($3) || md5($3), now() + interval '30 days')`,
        [tenant, id, randomUUID()],
      );
    }
  });

  afterAll(async () => {
    await cleanup();
    await pool.query('DELETE FROM tenants WHERE id = ANY($1)', [[tenantA, tenantB]]);
    await db.destroy();
  });

  it('turns off the target only and records who, why and how it was verified', async () => {
    await off();
    const on = { on: true, live_codes: 1, devices: 1, audits: 0 };
    expect(await state()).toEqual([
      { id: target, on: false, live_codes: 0, devices: 0, audits: 1 },
      { id: colleague, ...on },
      { id: stranger, ...on },
    ]);
    const audit = await pool.query(
      `SELECT tenant_id, actor_user_id, payload FROM audit_logs WHERE entity_id = $1`,
      [target],
    );
    expect(audit.rows).toEqual([
      {
        tenant_id: tenantA,
        actor_user_id: null,
        payload: {
          target_user_id: target, via: 'ops_script', operator: 'ilhan',
          reason_code: 'mailbox_lost', verified_via: 'phone_call',
        },
      },
    ]);
  });

  it('--dry-run writes nothing', async () => {
    const before = await state();
    await off({ dryRun: true });
    expect(await state()).toEqual(before);
  });

  it('refuses another business, an unknown business and an account that is already off', async () => {
    const before = await state();
    await expect(off({ userId: stranger })).rejects.toThrow(TwoStepOffRefusedError);
    await expect(off({ tenantId: randomUUID() })).rejects.toThrow('işletme yok');
    expect(await state()).toEqual(before);
    await off();
    await expect(off()).rejects.toThrow('zaten kapalı');
    expect((await state())[0]?.audits).toBe(1);
  });

  it('status lists who has it on with a masked address and the number of admins', async () => {
    await off();
    const status = await readTwoStepStatus(db, tenantA);
    expect(status.adminCount).toBe(2);
    expect(status.enabled).toEqual([
      { userId: colleague, email: 'b***@example.com', since: expect.any(String) },
    ]);
  });

  describe('command line', () => {
    const TSX_CLI = createRequire(import.meta.url).resolve('tsx/cli');
    const SCRIPT = fileURLToPath(new URL('./two-step-off.ts', import.meta.url));
    // Node itself needs a few of these on Windows; nothing else of this process leaks in.
    const base = Object.fromEntries(
      ['PATH', 'Path', 'SystemRoot', 'TEMP', 'TMP', 'HOME', 'USERPROFILE'].flatMap((key) => {
        const value = process.env[key];
        return value === undefined ? [] : [[key, value]];
      }),
    );
    const run = (env: Record<string, string>) =>
      spawnSync(process.execPath, [TSX_CLI, SCRIPT, ...withValue('--tenant-id', tenantA)], {
        env: { ...base, ...env },
        encoding: 'utf8',
        timeout: 30_000,
      });

    it('does not fall back to DATABASE_URL and refuses app_tenant', () => {
      const missing = run({ DATABASE_URL: DATABASE_URL ?? '' });
      expect(missing.status).toBe(1);
      expect(missing.stderr).toContain('MIGRATOR_DATABASE_URL tanımlı değil');
      const url = new URL(DATABASE_URL ?? '');
      url.searchParams.set('options', '-c role=app_tenant');
      const wrongRole = run({ MIGRATOR_DATABASE_URL: url.toString() });
      expect(wrongRole.status).toBe(1);
      expect(wrongRole.stderr).toContain('BYPASSRLS değil');
    }, 60_000);
  });
});
