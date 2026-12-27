/**
 * ADR-066 PR-7 — the two ways back. After a restore: what was deleted is deleted again,
 * and nothing else. After a wrong deletion: the business is copied back from the backup.
 * A database cannot be restored inside a test, so the "restored" state is built by hand;
 * the drill with a real dump is in docs/ops/backup-strategy.md §7.4.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Kysely } from 'kysely';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createKysely, createPool, TENANT_PURGE_ORDER, type DB } from '@restoran-pos/db';
import { parseClosureArgs } from '../../scripts/tenant-closure';
import { parsePurgedList, printPurged, replayPurged, type PurgedList, type PurgedRow } from '../../scripts/tenant-closure-replay';
import { createFullTenant, type FullTenant } from './helpers/fullTenant';

const DB_URL = process.env['DATABASE_URL'];

const LINE: PurgedRow = {
  tenant_id: randomUUID(), tenant_created_at: '2026-01-01T10:00:00.123456+00:00', locked_at: '2026-06-01T10:00:00.000123+00:00',
  lock_reason: 'trial_expired', notice_30_sent_at: '2026-08-01T10:00:00+00:00', notice_30_via: 'email',
  notice_7_sent_at: '2026-08-24T10:00:00+00:00', notice_7_via: 'phone', purge_due_at: '2026-08-31T10:00:00+00:00',
  confirmed_at: '2026-08-25T10:00:00+00:00', confirmed_by: 'ilhan', closed_at: '2026-09-01T01:40:00+00:00', purged_at: '2026-09-02T01:40:00+00:00',
};

const END = { end: true, database: 'pos_prod', generated_at: '2026-12-27T10:00:00.5+00:00' };
/** The file `silinenler` writes. */
const fileOf = (...rows: unknown[]): string => [...rows, { ...END, count: rows.length }].map((row) => JSON.stringify(row)).join('\n');
const listOf = (rows: PurgedRow[]): PurgedList => ({ rows, database: 'pos_prod', generatedAt: END.generated_at });

describe('the list of deletions', () => {
  it('comes back exactly, blank lines aside', () => {
    expect(parsePurgedList(`${fileOf(LINE).replace('\n', '\r\n')}\n\n`)).toEqual(listOf([LINE]));
    expect(parsePurgedList(fileOf()).rows).toEqual([]);
  });
  it.each<[string, string]>([
    ['empty', ''],
    ['cut off at the end of a line', JSON.stringify(LINE)],
    ['cut off in the middle', JSON.stringify(LINE).slice(0, -20)],
    ['a line missing', `${JSON.stringify(LINE)}\n${JSON.stringify({ ...END, count: 2 })}`],
    ['joined from two files', `${fileOf(LINE)}\n${fileOf()}`],
    ['a field missing', fileOf({ ...LINE, confirmed_by: undefined })],
    ['a field too many', fileOf({ ...LINE, note: 'x' })],
    ['no approval', fileOf({ ...LINE, confirmed_at: null })],
    ['a date only', fileOf({ ...LINE, locked_at: '2026-06-01' })],
    ['the same business twice', fileOf(LINE, { ...LINE, tenant_id: LINE.tenant_id.toUpperCase() })],
  ])('%s → the whole list is refused', (_name, text) => {
    expect(() => parsePurgedList(text)).toThrow('hiçbir şey yapılmadı');
  });
  it('arguments', () => {
    expect(() => parseClosureArgs(['yeniden-uygula'])).toThrow('--liste zorunlu');
    expect(() => parseClosureArgs(['yeniden-uygula', '--liste', 'x', '--tenant-id', randomUUID()])).toThrow('Tanınmayan');
    expect(() => parseClosureArgs(['silinenler', '--dry-run'])).toThrow('Tanınmayan');
    expect(parseClosureArgs(['yeniden-uygula', '--liste', 'x', '--dry-run'])).toMatchObject({ mode: 'yeniden-uygula', list: 'x', dryRun: true });
  });
});

describe.skipIf(!DB_URL)('getting back after a restore or a wrong deletion', () => {
  const live = randomUUID();
  let pool: Pool;
  let db: Kysely<DB>;
  let made: string[] = [];
  let lines: string[] = [];

  beforeAll(async () => {
    pool = createPool({ connectionString: DB_URL ?? '', max: 3 });
    db = createKysely(pool);
    await pool.query('INSERT INTO protected_tenants (tenant_id) VALUES ($1)', [live]);
    await pool.query(`INSERT INTO platform_operators (handle, email) SELECT 'restore-test', 'restore@example.test' WHERE NOT EXISTS (SELECT 1 FROM platform_operators)`);
  });
  async function cleanUp(): Promise<void> {
    if (made.length > 0) {
      const { rows } = await pool.query<{ sha: string }>('SELECT content_sha256 AS sha FROM legal_acceptances WHERE tenant_id = ANY ($1::uuid[])', [made]);
      // Evidence cannot be deleted; the test database gets it out of the way as superuser.
      for (const table of ['legal_acceptances', 'legal_document_versions', 'tenant_closures', 'platform_events']) await pool.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
      for (const table of [...TENANT_PURGE_ORDER, 'legal_acceptances', 'platform_events', 'email_deliveries', 'signup_fingerprints', 'tenant_closures', 'tenant_subscriptions']) {
        await pool.query(`DELETE FROM ${table} WHERE tenant_id = ANY ($1::uuid[])`, [made]);
      }
      await pool.query('DELETE FROM legal_document_versions WHERE content_sha256 = ANY ($1)', [rows.map((row) => row.sha)]);
      await pool.query('DELETE FROM signup_invites WHERE used_tenant_id = ANY ($1::uuid[])', [made]);
      for (const table of ['legal_acceptances', 'legal_document_versions', 'tenant_closures', 'platform_events']) await pool.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
      await pool.query('DELETE FROM tenants WHERE id = ANY ($1::uuid[])', [made]);
    }
    made = [];
    lines = [];
  }
  beforeEach(cleanUp);
  afterAll(async () => {
    await cleanUp();
    await pool.query(`DELETE FROM platform_operators WHERE handle = 'restore-test'`);
    await pool.end();
  });

  async function inTransaction<T>(work: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const result = await work(c);
      await c.query('COMMIT');
      return result;
    } catch (err) {
      await c.query('ROLLBACK');
      throw err;
    } finally {
      c.release();
    }
  }
  async function business(stage: 'closed' | 'open'): Promise<FullTenant> {
    const full = await inTransaction((c) => createFullTenant(c, stage));
    made.push(full.id);
    // The closing record keeps the creation time of the business.
    await pool.query('UPDATE tenant_closures c SET tenant_created_at = t.created_at FROM tenants t WHERE t.id = c.tenant_id AND t.id = $1', [full.id]);
    return full;
  }
  const purge = (id: string): Promise<unknown> =>
    inTransaction(async (c) => {
      await c.query('SET LOCAL ROLE cron_purger');
      return c.query('SELECT tenant_purge_run($1, 90)', [id]);
    });
  async function content(id: string, tables: readonly string[] = TENANT_PURGE_ORDER): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const table of tables) {
      const { rows } = await pool.query<{ x: string }>(
        `SELECT count(*) || ':' || coalesce(md5(string_agg(t::text, '|' ORDER BY t::text)), '') AS x FROM ${table} t WHERE tenant_id = $1`, [id]);
      out[table] = rows[0]!.x;
    }
    return out;
  }
  const nameOf = async (id: string): Promise<string> => (await pool.query<{ name: string }>('SELECT name FROM tenants WHERE id = $1', [id])).rows[0]!.name;
  async function list(): Promise<PurgedRow[]> {
    const out: string[] = [];
    await printPurged(db, (line) => out.push(line));
    return parsePurgedList(out.join('\n')).rows.filter((row) => made.includes(row.tenant_id));
  }
  /** What the list says after the deletion, while the data is there: a restored database. */
  async function restored(stage: 'before the lock' | 'already closed'): Promise<{ target: FullTenant; rows: PurgedRow[] }> {
    const target = await business('closed');
    const { rows: [record] } = await pool.query<{ line: PurgedRow }>(
      `SELECT to_jsonb(c) - ARRAY['held_at','hold_reason','purged_counts','created_at'] || jsonb_build_object('lock_reason', s.lock_reason, 'purged_at', now()) AS line
         FROM tenant_closures c JOIN tenant_subscriptions s USING (tenant_id) WHERE c.tenant_id = $1`, [target.id]);
    if (stage === 'before the lock') {
      await pool.query('DELETE FROM tenant_closures WHERE tenant_id = $1', [target.id]);
      await pool.query('UPDATE tenants SET deleted_at = NULL WHERE id = $1', [target.id]);
      await pool.query(`UPDATE tenant_subscriptions SET status = 'active', paid_until = now() + interval '5 days', locked_at = NULL, lock_reason = NULL WHERE tenant_id = $1`, [target.id]);
    }
    return { target, rows: parsePurgedList(fileOf(record!.line)).rows };
  }
  const replay = (rows: PurgedRow[], answer: string | null, dryRun = false, liveTenantId = live): Promise<void> =>
    replayPurged(db, listOf(rows), { liveTenantId, ask: answer === null ? null : () => Promise.resolve(answer), print: (line) => lines.push(line) }, dryRun);

  describe('yeniden-uygula', () => {
    it.each(['before the lock', 'already closed'] as const)('backup from %s: gone again, the other business untouched, the record is back', async (stage) => {
      const { target, rows } = await restored(stage);
      const other = await business('open');
      const otherBefore = await content(other.id, [...TENANT_PURGE_ORDER, 'tenant_subscriptions', 'legal_acceptances']);
      await replay(rows, '1');
      expect(await nameOf(target.id)).toBe('Silinmiş işletme');
      const after = await content(target.id);
      for (const table of TENANT_PURGE_ORDER.filter((name) => name !== 'audit_logs')) expect(after[table], table).toBe('0:');
      expect(await content(other.id, [...TENANT_PURGE_ORDER, 'tenant_subscriptions', 'legal_acceptances'])).toEqual(otherBefore);
      // Microseconds included: the same lock period, so the next list is the same.
      expect(await list()).toEqual([{ ...rows[0], purged_at: expect.any(String) }]);
      // A second run finds nothing to do.
      lines = [];
      await replay(rows, null);
      expect(lines).toEqual([expect.stringContaining('Liste: 1 silinmiş işletme · pos_prod'), expect.stringContaining('zaten silinmiş')]);
    });

    it('nothing is written with --dry-run, a wrong number, or without a terminal', async () => {
      const { target, rows } = await restored('before the lock');
      const before = await content(target.id, [...TENANT_PURGE_ORDER, 'tenant_subscriptions', 'tenant_closures']);
      await replay(rows, '1', true);
      expect(lines.slice(1)).toEqual([expect.stringMatching(/^Silinecek .* satır · son sipariş: \d{4}-/)]);
      await expect(replay(rows, '2')).rejects.toThrow('Sayı uyuşmuyor');
      await expect(replay(rows, null)).rejects.toThrow('terminalde');
      expect(await content(target.id, [...TENANT_PURGE_ORDER, 'tenant_subscriptions', 'tenant_closures'])).toEqual(before);
    });

    it('refuses to start where the live restaurant is not protected', async () => {
      const { target, rows } = await restored('before the lock');
      await expect(replay(rows, '1', false, randomUUID())).rejects.toThrow('koruma listesi');
      expect(await nameOf(target.id)).not.toBe('Silinmiş işletme');
    });

    it('skips and reports: another creation time, a protected business, the live one, one that is alive; the rest goes', async () => {
      const wrongTime = await restored('before the lock');
      wrongTime.rows[0]!.tenant_created_at = wrongTime.rows[0]!.tenant_created_at.replace(/^\d{4}/, '2019');
      const alive = await restored('before the lock');
      await pool.query(`INSERT INTO orders (id, tenant_id, order_no, store_date) VALUES (gen_random_uuid(), $1, 99, CURRENT_DATE)`, [alive.target.id]);
      const good = await restored('before the lock');
      const gone = { ...LINE, tenant_id: randomUUID() };
      const rows = [...wrongTime.rows, { ...LINE, tenant_id: live }, ...alive.rows, gone, ...good.rows];
      const aliveBefore = await content(alive.target.id, [...TENANT_PURGE_ORDER, 'tenant_subscriptions', 'tenant_closures']);

      await expect(replay(rows, '2')).rejects.toThrow('3 işletme atlandı');
      expect(lines.filter((line) => line.startsWith('ATLANDI'))).toEqual([
        expect.stringContaining('kuruluş zamanı tutmuyor'),
        expect.stringContaining('canlı işletme'),
        expect.stringContaining('işletme yaşıyor'),
      ]);
      expect(lines).toContainEqual(expect.stringContaining(`${gone.tenant_id}: bu veritabanında yok`));
      expect(await nameOf(good.target.id)).toBe('Silinmiş işletme');
      expect(await nameOf(wrongTime.target.id)).not.toBe('Silinmiş işletme');
      expect(await content(alive.target.id, [...TENANT_PURGE_ORDER, 'tenant_subscriptions', 'tenant_closures'])).toEqual(aliveBefore);
    });

    it('a protected business in the list is skipped', async () => {
      const { target, rows } = await restored('before the lock');
      await pool.query('INSERT INTO protected_tenants (tenant_id) VALUES ($1)', [target.id]);
      try {
        await expect(replay(rows, '1')).rejects.toThrow('1 işletme atlandı');
        expect(await nameOf(target.id)).not.toBe('Silinmiş işletme');
      } finally {
        await pool.query('ALTER TABLE protected_tenants DISABLE TRIGGER USER');
        await pool.query('DELETE FROM protected_tenants WHERE tenant_id = $1', [target.id]);
        await pool.query('ALTER TABLE protected_tenants ENABLE TRIGGER USER');
      }
    });
  });

  describe('copying a wrongly deleted business back', () => {
    const file = (name: string): string => readFileSync(new URL(`../../scripts/ops/${name}`, import.meta.url), 'utf8');
    async function runSql(name: string, tenant: string, dir: string): Promise<void> {
      await inTransaction(async (c) => {
        await c.query(`SELECT set_config('copy.tenant_id', $1, true), set_config('copy.dir', $2, true), set_config('copy.operator', 'ilhan', true)`, [tenant, dir]);
        await c.query(file(name));
      });
    }
    /** The database server itself writes the files, so: its own folder, which it empties at every start. */
    async function folder(): Promise<string> {
      const { rows } = await pool.query<{ d: string }>(`SELECT current_setting('data_directory') || '/pg_stat_tmp' AS d`);
      return rows[0]!.d;
    }

    it('every row is back, byte for byte; locked with a new period; the proof stays; not on the list', async () => {
      const target = await business('closed');
      const other = await business('open');
      const auditOf = async (): Promise<unknown[]> => (await pool.query(`SELECT * FROM audit_logs WHERE tenant_id = $1 AND event_type = 'user.created'`, [target.id])).rows;
      await pool.query(`INSERT INTO audit_logs (id, tenant_id, actor_user_id, event_type, payload) VALUES (gen_random_uuid(), $1, $2, 'user.created', '{"n":1}')`, [target.id, target.adminId]);
      const audit = await auditOf();
      expect(audit).toHaveLength(1);
      // Closing signs everybody out; an older backup still has the sign-ins and they must not return.
      const SIGN_INS = ['trusted_devices', 'login_challenges', 'account_link_tokens', 'refresh_tokens'];
      // A day the trigger would not compute from `created_at` and today's timezone.
      await inTransaction(async (c) => {
        await c.query('SET LOCAL session_replication_role = replica'); // the column is append-only
        await c.query(`UPDATE orders SET store_date = '2025-01-01' WHERE tenant_id = $1 AND order_no = 1`, [target.id]);
      });
      const before = await content(target.id);
      const otherBefore = await content(other.id);
      const jobs = async (): Promise<unknown[]> => (await pool.query('SELECT status, count(*)::int AS n FROM print_jobs WHERE tenant_id = $1 GROUP BY 1', [target.id])).rows;
      expect(await jobs()).toEqual([{ status: 'queued', n: 1 }]);
      const { rows: [tenant] } = await pool.query('SELECT name, slug FROM tenants WHERE id = $1', [target.id]);
      const dir = await folder();
      await runSql('tenant-copy-out.sql', target.id, dir);
      await expect(runSql('tenant-copy-in.sql', target.id, dir)).rejects.toThrow('silinmiş durumda değil');
      await purge(target.id);
      expect((await list()).map((row) => row.tenant_id)).toEqual([target.id]);
      await expect(runSql('tenant-copy-out.sql', target.id, dir)).rejects.toThrow('işletmenin verisi yok');

      await runSql('tenant-copy-in.sql', target.id, dir);

      const after = await content(target.id);
      for (const table of TENANT_PURGE_ORDER.filter((name) => !['audit_logs', 'print_jobs'].includes(name))) expect(after[table], table).toBe(SIGN_INS.includes(table) ? '0:' : before[table]);
      // An old slip must not come out of the printer now.
      expect(await jobs()).toEqual([{ status: 'cancelled', n: 1 }]);
      const { rows: off } = await pool.query(`SELECT tgname FROM pg_trigger WHERE NOT tgisinternal AND tgenabled = 'D'`);
      expect(off).toEqual([]);
      expect(await auditOf()).toEqual(audit);
      expect(await content(other.id)).toEqual(otherBefore);
      const { rows } = await pool.query(
        `SELECT t.name, t.slug, t.deleted_at, s.status, s.locked_at > now() - interval '1 minute' AS fresh,
                (SELECT count(*)::int FROM tenant_closures c WHERE c.tenant_id = t.id AND c.purged_at IS NOT NULL) AS proof
           FROM tenants t JOIN tenant_subscriptions s ON s.tenant_id = t.id WHERE t.id = $1`, [target.id]);
      expect(rows).toEqual([{ ...tenant, deleted_at: null, status: 'locked', fresh: true, proof: 1 }]);
      expect(await list()).toEqual([]);
      await expect(purge(target.id)).rejects.toThrow('kapanış kaydı yok');
    });

    it('files of another business change nothing', async () => {
      const target = await business('closed');
      const wrong = await business('open');
      const dir = await folder();
      await runSql('tenant-copy-out.sql', wrong.id, dir);
      await purge(target.id);
      const before = await content(target.id);
      const wrongBefore = await content(wrong.id);
      await expect(runSql('tenant-copy-in.sql', target.id, dir)).rejects.toThrow();
      expect(await content(target.id)).toEqual(before);
      expect(await content(wrong.id)).toEqual(wrongBefore);
    });
  });
});
