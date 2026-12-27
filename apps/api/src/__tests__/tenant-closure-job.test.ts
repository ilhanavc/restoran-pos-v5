/**
 * ADR-066 PR-6 — the owner's script and the nightly job together, under the real roles
 * (script = migrator's rights, job = `cron_purger`, addresses = `app_tenant`). What the
 * database functions refuse is proven in `tenant-purge.test.ts`; here: who starts what,
 * how often, and what people are told.
 */
import { randomUUID } from 'node:crypto';
import type { Kysely } from 'kysely';
import type { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createKysely, createPool, type DB } from '@restoran-pos/db';
import { CRON_LOCK_IDS } from '@restoran-pos/shared-domain';
import { parseClosureArgs, runClosureCommand, type ClosureDeps } from '../../scripts/tenant-closure';
import type { EmailSender, SendInput } from '../email/email-sender';
import { runClosureJob, type ClosureJobDeps, type ClosureJobResult } from '../tenant-closure/closure-job';
import { createAppTenantPool } from './helpers/appTenantPool';
import { createCronPurgerPool } from './helpers/cronPurgerPool';

const DB_URL = process.env['DATABASE_URL'];
const LIVE = randomUUID();
const HOUR_MS = 3_600_000;
const hoursAgo = (hours: number): Date => new Date(Date.now() - hours * HOUR_MS);
const daysAgo = (days: number): Date => hoursAgo(days * 24);
/** The last 04:45 in Istanbul (UTC+3, no summer time). */
function night(): Date {
  const at = new Date();
  at.setUTCHours(1, 45, 0, 0);
  return at.getTime() > Date.now() ? new Date(at.getTime() - 24 * HOUR_MS) : at;
}

describe('arguments of the script', () => {
  const ID = randomUUID();
  it.each<[string[], string]>([
    [[], 'Kip'],
    [['sil', '--tenant-id', ID], 'Kip'],
    [['onayla', '--operator', 'ilhan'], '--tenant-id zorunlu'],
    [['onayla', '--tenant-id', ID], '--operator zorunlu'],
    [['onayla', '--tenant-id', ID, '--operator', 'ilhan', '--force'], 'Tanınmayan'],
    [['onayla', '--tenant-id', ID, '--operator', 'ilhan', '--dryrun'], 'Tanınmayan'],
    [['onayla', '--tenant-id', ID, '--tenant-id', ID, '--operator', 'ilhan'], 'iki kez'],
    [['onayla', '--tenant-id', ID, '--operator', 'İlhan Avcı'], 'kısa ad'],
    [['beklet', '--tenant-id', ID, '--operator', 'ilhan', '--sebep', 'tatil'], '--sebep'],
    [['bildirim-elle', '--tenant-id', ID, '--operator', 'ilhan', '--tur', '14', '--tarih', '2026-12-01', '--yol', 'phone'], '--tur'],
    [['bildirim-elle', '--tenant-id', ID, '--operator', 'ilhan', '--tur', '30', '--tarih', '2026-02-31', '--yol', 'phone'], '--tarih'],
    [['bildirim-elle', '--tenant-id', ID, '--operator', 'ilhan', '--tur', '30', '--tarih', '2026-12-01', '--yol', 'email'], '--yol'],
    [['durum', '--dry-run'], 'Tanınmayan'],
  ])('%j → refused', (argv, message) => {
    expect(() => parseClosureArgs(argv)).toThrow(message);
  });
});

describe.skipIf(!DB_URL)('closing a business: script and nightly job (ADR-066 PR-6)', () => {
  let pool: Pool;
  let appPool: Pool;
  let cronPool: Pool;
  let db: Kysely<DB>;
  let appDb: Kysely<DB>;
  let cronDb: Kysely<DB>;
  let tenants: string[] = [];
  const sent: Array<{ template: string; to: string; key: string }> = [];
  const capture = vi.fn();
  const sender: EmailSender = {
    isEnabled: true,
    drain: () => Promise.resolve(),
    send: (input: SendInput<never>) => {
      const key = input.idempotencyKey;
      if (sent.some((mail) => mail.key === key)) return Promise.resolve('duplicate');
      sent.push({ template: input.template, to: input.to, key });
      return Promise.resolve('queued');
    },
  };

  beforeAll(async () => {
    pool = createPool({ connectionString: DB_URL ?? '', max: 3 });
    appPool = createAppTenantPool(DB_URL ?? '');
    cronPool = createCronPurgerPool(DB_URL ?? '');
    db = createKysely(pool);
    appDb = createKysely(appPool);
    cronDb = createKysely(cronPool);
    // Protection cannot be undone: this id belongs to no business and stays in the test database.
    await pool.query('INSERT INTO protected_tenants (tenant_id) VALUES ($1)', [LIVE]);
  });
  async function cleanUp(): Promise<void> {
    for (const table of ['orders', 'audit_logs', 'users', 'tenant_settings', 'tenant_subscriptions']) {
      await pool.query(`DELETE FROM ${table} WHERE tenant_id = ANY($1::uuid[])`, [tenants]);
    }
    await pool.query('DELETE FROM tenant_closures WHERE purged_at IS NULL AND tenant_id = ANY($1::uuid[])', [tenants]);
    await pool.query('DELETE FROM tenants WHERE id = ANY($1::uuid[])', [tenants]);
    tenants = [];
  }
  beforeEach(async () => {
    await cleanUp();
    sent.length = 0;
    capture.mockClear();
  });
  afterAll(async () => {
    await cleanUp();
    await Promise.all([pool.end(), appPool.end(), cronPool.end()]);
  });

  interface Setup { lockedDaysAgo?: number; notices?: boolean; confirmed?: boolean; closedHoursAgo?: number; dueAt?: Date }
  async function addTenant(setup: Setup = {}): Promise<{ id: string; slug: string }> {
    const id = randomUUID();
    const slug = `clj-${id.slice(0, 8)}`;
    tenants.push(id);
    const lockedAt = daysAgo(setup.lockedDaysAgo ?? 200);
    const closedAt = setup.closedHoursAgo === undefined ? null : hoursAgo(setup.closedHoursAgo);
    await pool.query('INSERT INTO tenants (id, name, slug, deleted_at) VALUES ($1, $2, $3, $4)', [id, `Kapanan ${slug}`, slug, closedAt]);
    await pool.query('INSERT INTO tenant_settings (tenant_id) VALUES ($1)', [id]);
    await pool.query(`INSERT INTO users (id, tenant_id, username, password_hash, role, email) VALUES (gen_random_uuid(), $1, $2, 'x', 'admin', $3)`, [id, `y-${slug}`, `${slug}@example.test`]);
    // Microseconds on purpose: a JavaScript date would lose them.
    await pool.query(
      `INSERT INTO tenant_subscriptions (tenant_id, status, locked_at, lock_reason) VALUES ($1, 'locked', $2::timestamptz + interval '123 microseconds', 'trial_expired')`,
      [id, lockedAt],
    );
    if (setup.notices !== false) {
      await pool.query(
        `INSERT INTO tenant_closures (tenant_id, locked_at, tenant_created_at, notice_30_sent_at, notice_30_via, notice_7_sent_at, notice_7_via, purge_due_at, confirmed_at, confirmed_by, closed_at)
         SELECT tenant_id, locked_at, now(), $2, 'email', $3, 'email', $4, $5, $6, $7 FROM tenant_subscriptions WHERE tenant_id = $1`,
        [id, daysAgo(150), daysAgo(127), setup.dueAt ?? daysAgo(100), setup.confirmed === true ? daysAgo(95) : null, setup.confirmed === true ? 'ilhan' : null, closedAt],
      );
    }
    return { id, slug };
  }
  const run = (overrides: Partial<ClosureJobDeps> = {}): Promise<ClosureJobResult> =>
    runClosureJob({
      cronDb, appDb, sender, ownerEmail: 'patron@example.test', liveTenantId: LIVE, retentionDays: 90,
      captureError: capture, logger: { info: vi.fn(), error: vi.fn() }, now: night, ...overrides,
    });
  async function stateOf(id: string): Promise<{ name: string; closed: boolean; purged: boolean; orders: number }> {
    const { rows } = await pool.query(
      `SELECT t.name, t.deleted_at IS NOT NULL AS closed, coalesce(bool_or(c.purged_at IS NOT NULL), false) AS purged,
              (SELECT count(*)::int FROM orders o WHERE o.tenant_id = t.id) AS orders
         FROM tenants t LEFT JOIN tenant_closures c ON c.tenant_id = t.id WHERE t.id = $1 GROUP BY t.id`, [id]);
    return rows[0] as { name: string; closed: boolean; purged: boolean; orders: number };
  }
  /** An order after the lock: the function will refuse this business. */
  const makeAlive = (id: string): Promise<unknown> =>
    pool.query(`INSERT INTO orders (id, tenant_id, order_no, store_date) VALUES (gen_random_uuid(), $1, 1, CURRENT_DATE)`, [id]);
  const alarms = (): string[] => capture.mock.calls.map(([err]) => (err as Error).message);

  describe('the nightly job', () => {
    it('one belt missing (no TENANT_ID, or it is not protected) → does nothing and says so', async () => {
      const { id } = await addTenant({ confirmed: true });
      for (const liveTenantId of [null, randomUUID()]) {
        expect(await run({ liveTenantId })).toMatchObject({ ran: false, closed: 0, purged: 0 });
      }
      expect((await stateOf(id)).closed).toBe(false);
      expect(alarms()).toEqual([expect.stringContaining('koruma listesinde değil'), expect.stringContaining('koruma listesinde değil')]);
    });

    it('first night: closed, the admins are told; the data goes 24 hours later, not before', async () => {
      const { id, slug } = await addTenant({ confirmed: true });
      expect(await run()).toMatchObject({ closed: 1, purged: 0, failed: 0 });
      expect(await stateOf(id)).toMatchObject({ closed: true, purged: false });
      expect(sent).toEqual([{ template: 'subscription.dataDeletion', to: `${slug}@example.test`, key: expect.stringContaining(id) }]);

      expect(await run()).toMatchObject({ closed: 0, purged: 0, failed: 0 });
      await pool.query(`UPDATE tenant_closures SET closed_at = now() - interval '25 hours' WHERE tenant_id = $1`, [id]);
      expect(await run()).toMatchObject({ purged: 1, failed: 0 });
      expect(await stateOf(id)).toMatchObject({ name: 'Silinmiş işletme', purged: true });
      expect(sent).toHaveLength(1);
    });

    it('one deletion a night; a business that cannot be deleted does not block the next', async () => {
      const broken = await addTenant({ confirmed: true, closedHoursAgo: 60 });
      await makeAlive(broken.id);
      const first = await addTenant({ confirmed: true, closedHoursAgo: 50 });
      const second = await addTenant({ confirmed: true, closedHoursAgo: 40 });
      expect(await run()).toMatchObject({ purged: 1, failed: 1 });
      expect((await stateOf(broken.id)).purged).toBe(false);
      expect((await stateOf(first.id)).purged).toBe(true);
      expect((await stateOf(second.id)).purged).toBe(false);
      expect(alarms()).toEqual([expect.stringContaining('hiçbir şey değişmedi')]);
    });

    it('closed for days and still there → its own alarm', async () => {
      const { id } = await addTenant({ confirmed: true, closedHoursAgo: 24 * 6 });
      await makeAlive(id);
      await run();
      expect(alarms()).toContainEqual(expect.stringContaining('günlerdir silinemiyor'));
    });

    it('does not start a deletion outside the night', async () => {
      const { id } = await addTenant({ confirmed: true, closedHoursAgo: 50 });
      expect(await run({ now: () => new Date(night().getTime() + 2 * HOUR_MS) })).toMatchObject({ purged: 0, failed: 0 });
      expect((await stateOf(id)).purged).toBe(false);
    });

    it('looks at the clock before every attempt, not once', async () => {
      const broken = await addTenant({ confirmed: true, closedHoursAgo: 60 });
      await makeAlive(broken.id);
      const next = await addTenant({ confirmed: true, closedHoursAgo: 50 });
      // Start, first attempt at 04:45; that one took until after five.
      const times = [night(), night(), new Date(night().getTime() + HOUR_MS / 2)];
      expect(await run({ now: () => times.shift() ?? new Date(night().getTime() + HOUR_MS / 2) })).toMatchObject({ purged: 0, failed: 1 });
      expect((await stateOf(next.id)).purged).toBe(false);
    });

    it('a second process finds the lock taken and leaves everything alone', async () => {
      const { id } = await addTenant({ confirmed: true, closedHoursAgo: 50 });
      const other = await pool.connect();
      try {
        await other.query('BEGIN');
        await other.query('SELECT pg_advisory_xact_lock($1)', [CRON_LOCK_IDS.TENANT_PURGE.toString()]);
        expect(await run()).toMatchObject({ purged: 0, failed: 0 });
        expect((await stateOf(id)).purged).toBe(false);
      } finally {
        await other.query('ROLLBACK');
        other.release();
      }
    });

    it('nobody approved: nothing happens, the owner is reminded on the day and once a week', async () => {
      const { id } = await addTenant({ dueAt: hoursAgo(5) });
      const now = (): Date => new Date();
      expect(await run({ now, retentionDays: 30 })).toMatchObject({ closed: 0, purged: 0, pending: 1 });
      expect(sent).toEqual([{ template: 'owner.closurePending', to: 'patron@example.test', key: expect.stringContaining(id) }]);
      expect(alarms()).toEqual([expect.stringContaining('onay bekliyor')]);

      const later = (days: number) => () => new Date(Date.now() + days * 24 * HOUR_MS);
      for (const days of [1, 6]) await run({ now: later(days), retentionDays: 30 });
      expect(sent).toHaveLength(1);
      await run({ now: later(7), retentionDays: 30 });
      expect(sent).toHaveLength(2);
      expect((await stateOf(id)).closed).toBe(false);
    });

    it('a business on hold is neither closed nor mentioned', async () => {
      const { id } = await addTenant({ confirmed: true });
      await pool.query(`UPDATE tenant_closures SET held_at = now(), hold_reason = 'legal' WHERE tenant_id = $1`, [id]);
      expect(await run()).toMatchObject({ closed: 0, pending: 0, failed: 0 });
      expect(sent).toEqual([]);
    });
  });

  describe('the owner\'s script', () => {
    const lines: string[] = [];
    async function script(argv: string, answer: string | null = null, deps: Partial<ClosureDeps> = {}): Promise<void> {
      lines.length = 0;
      await runClosureCommand(db, parseClosureArgs(argv.split(' ')), {
        liveTenantId: LIVE, retentionDays: 90, print: (line) => lines.push(line),
        ask: answer === null ? null : () => Promise.resolve(answer), ...deps,
      });
    }
    async function row(id: string): Promise<Record<string, unknown>> {
      const { rows } = await pool.query('SELECT * FROM tenant_closures WHERE tenant_id = $1', [id]);
      expect(rows.length).toBeLessThanOrEqual(1); // never a second row beside the real one
      return (rows[0] ?? {}) as Record<string, unknown>;
    }
    const events = async (id: string): Promise<unknown[]> =>
      (await pool.query('SELECT event_type, payload FROM audit_logs WHERE tenant_id = $1 ORDER BY created_at', [id])).rows;

    it('approving needs the business code typed by hand, at a terminal', async () => {
      const { id, slug } = await addTenant();
      const approve = `onayla --tenant-id ${id} --operator ilhan`;
      await expect(script(approve)).rejects.toThrow('terminalde');
      await expect(script(approve, `${slug}x`)).rejects.toThrow('VERİLMEDİ');
      await script(`${approve} --dry-run`, slug);
      expect((await row(id))['confirmed_at']).toBeNull();
      expect(lines.join('\n')).toContain('HİÇ İNDİRMEDİ');
      expect(lines.join('\n')).toMatch(/Silinecek satır: \d+/);

      await script(approve, slug);
      expect(await row(id)).toMatchObject({ confirmed_by: 'ilhan', confirmed_at: expect.any(Date) });
      expect(await events(id)).toEqual([{ event_type: 'tenant.closure_confirmed', payload: { operator: 'ilhan' } }]);
      await expect(script(approve, slug)).rejects.toThrow('Zaten onaylanmış');
    });

    it('approve → closed by the job → withdraw: open again, nothing lost', async () => {
      const { id, slug } = await addTenant();
      await script(`onayla --tenant-id ${id} --operator ilhan`, slug);
      await run();
      expect((await stateOf(id)).closed).toBe(true);
      await script(`vazgec --tenant-id ${id} --operator ilhan`);
      expect(await stateOf(id)).toMatchObject({ closed: false, purged: false });
      expect(await row(id)).toMatchObject({ confirmed_at: null, closed_at: null, notice_30_via: 'email' });
      expect((await events(id)).at(-1)).toEqual({ event_type: 'tenant.closure_cancelled', payload: { operator: 'ilhan', reopened: true } });
      await expect(script(`vazgec --tenant-id ${id} --operator ilhan`)).rejects.toThrow('onay yok');
    });

    it('withdrawn and approved again: the customer is told of the second closing too', async () => {
      const { id, slug } = await addTenant();
      const approve = `onayla --tenant-id ${id} --operator ilhan`;
      await script(approve, slug);
      await run();
      await script(`vazgec --tenant-id ${id} --operator ilhan`);
      await new Promise((resolve) => setTimeout(resolve, 1_050)); // the key counts in seconds
      await script(approve, slug);
      await run();
      expect(sent.filter((mail) => mail.template === 'subscription.dataDeletion')).toHaveLength(2);
    });

    it('a hold lands on the real row although JavaScript cannot name its microseconds', async () => {
      const { id } = await addTenant({ confirmed: true });
      await script(`beklet --tenant-id ${id} --operator ilhan --sebep payment_talks`);
      expect(await row(id)).toMatchObject({ hold_reason: 'payment_talks', confirmed_by: 'ilhan' });
      expect(await run()).toMatchObject({ closed: 0 });
      await expect(script(`beklet --tenant-id ${id} --operator ilhan --sebep other`)).rejects.toThrow('Zaten');
      await script(`devam --tenant-id ${id} --operator ilhan`);
      expect(await row(id)).toMatchObject({ held_at: null, hold_reason: null });
      expect(await run()).toMatchObject({ closed: 1 });
    });

    it('a hold can come before any warning', async () => {
      const { id } = await addTenant({ notices: false });
      await script(`beklet --tenant-id ${id} --operator ilhan --sebep dispute`);
      expect(await row(id)).toMatchObject({ hold_reason: 'dispute', notice_30_sent_at: null });
    });

    it('a warning by hand follows the same rules as an e-mail', async () => {
      const { id } = await addTenant({ notices: false, lockedDaysAgo: 100 });
      const day = (ago: number): string => daysAgo(ago).toISOString().slice(0, 10);
      const tell = (kind: number, ago: number): string => `bildirim-elle --tenant-id ${id} --operator ilhan --tur ${kind} --tarih ${day(ago)} --yol phone`;
      await expect(script(tell(7, 1))).rejects.toThrow('Önce ilk uyarı');
      await expect(script(tell(30, -2))).rejects.toThrow('gelecekte');
      await expect(script(tell(30, 102))).rejects.toThrow('kilitten önce');
      await expect(script(tell(30, 26), null, { retentionDays: null })).rejects.toThrow('kapalı');

      await script(tell(30, 26));
      const first = await row(id);
      expect(first).toMatchObject({ notice_30_via: 'phone' });
      const told = first['notice_30_sent_at'] as Date;
      expect((first['purge_due_at'] as Date).getTime()).toBe(told.getTime() + 30 * 24 * HOUR_MS);
      await expect(script(tell(30, 20))).rejects.toThrow('zaten kayıtlı');
      await expect(script(tell(7, 20))).rejects.toThrow('en çok 8 gün');
      await script(tell(7, 0));
      expect(await row(id)).toMatchObject({ notice_7_via: 'phone' });
      // Who said so stays on record, also after the deletion.
      expect(await events(id)).toEqual([
        { event_type: 'tenant.closure_notice_recorded', payload: { operator: 'ilhan', kind: 30, day: day(26), way: 'phone' } },
        { event_type: 'tenant.closure_notice_recorded', payload: { operator: 'ilhan', kind: 7, day: day(0), way: 'phone' } },
      ]);
    });

    it('refuses the live restaurant, a business that is not locked, and one without a warning', async () => {
      await expect(script(`onizle --tenant-id ${LIVE.toUpperCase()}`)).rejects.toThrow('canlı işletme');
      const open = await addTenant();
      await pool.query(`UPDATE tenant_subscriptions SET status = 'active', paid_until = now() + interval '9 days', locked_at = NULL, lock_reason = NULL WHERE tenant_id = $1`, [open.id]);
      await expect(script(`beklet --tenant-id ${open.id} --operator ilhan --sebep legal`)).rejects.toThrow('kilitli değil');
      const early = await addTenant({ notices: false });
      await expect(script(`onayla --tenant-id ${early.id} --operator ilhan`, early.slug)).rejects.toThrow('İlk uyarı');
      await expect(script(`onizle --tenant-id ${randomUUID()}`)).rejects.toThrow('işletme yok');
    });

    it('shows where every locked business stands', async () => {
      const { id, slug } = await addTenant({ confirmed: true });
      await script(`durum --tenant-id ${id}`);
      expect(lines[0]).toContain(`(kod: ${slug}) · onaylandı · kilit: `);
      expect(lines[1]).toContain(id);
    });
  });
});
