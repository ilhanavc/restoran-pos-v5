/**
 * ADR-066 PR-4, migration 090 — the groundwork for deleting a locked business: the
 * protection list, the order of the stages, and the warning stamp that believes only
 * the e-mail ledger. Every test runs in a transaction that is rolled back.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '@restoran-pos/db';

const DB_URL = process.env['DATABASE_URL'];
const MIGRATION = fileURLToPath(
  new URL('../../../../packages/db/migrations/090_create_tenant_closures.sql', import.meta.url),
);
const DAY_MS = 86_400_000;
const daysAgo = (days: number): Date => new Date(Date.now() - days * DAY_MS);
const plusDays = (from: Date, days: number): Date => new Date(from.getTime() + days * DAY_MS);

describe.skipIf(!DB_URL)('tenant closure schema (migration 090)', () => {
  let pool: Pool;

  beforeAll(() => {
    pool = createPool({ connectionString: DB_URL ?? '', max: 3 });
  });
  afterAll(async () => {
    await pool.end();
  });

  async function rolledBack<T>(work: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      return await work(c);
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  }

  async function addTenant(c: PoolClient, status: 'locked' | 'complimentary' | 'active', lockedAt?: Date): Promise<string> {
    const id = randomUUID();
    await c.query('INSERT INTO tenants (id, name, slug) VALUES ($1, $2, $2)', [id, `tcs-${id.slice(0, 8)}`]);
    await c.query(
      `INSERT INTO tenant_subscriptions (tenant_id, status, paid_until, locked_at, lock_reason)
       VALUES ($1, $2, now(), $3, $4)`,
      [id, status, status === 'locked' ? (lockedAt ?? daysAgo(100)) : null, status === 'locked' ? 'trial_expired' : null],
    );
    return id;
  }

  /** The key PR-5 will write: template, business, second of the lock, kind, admin. */
  const noticeKey = (tenant: string, lockedAt: Date, kind: number): string =>
    `subscription.deletionNotice:${tenant}:${Math.floor(lockedAt.getTime() / 1000)}:${kind}:${randomUUID()}`;

  async function addMail(
    c: PoolClient,
    tenant: string,
    key: string,
    mail: { sentAt?: Date; status?: string; template?: string } = {},
  ): Promise<void> {
    await c.query(
      `INSERT INTO email_deliveries (idempotency_key, template, recipient_hmac, tenant_id, status, sent_at)
       VALUES ($1, $2, repeat('a', 64), $3, $4, $5)`,
      [key, mail.template ?? 'subscription.deletionNotice', tenant, mail.status ?? 'sent', mail.sentAt ?? daysAgo(1)],
    );
  }

  /** As the role of the nightly job, not as the superuser of the test. */
  async function record(c: PoolClient, tenant: string, kind: number | null, days: number | null = 90): Promise<Date> {
    await c.query('SET LOCAL ROLE cron_purger');
    const { rows } = await c.query<{ due: Date }>('SELECT record_deletion_notice($1, $2, $3) AS due', [tenant, kind, days]);
    await c.query('RESET ROLE');
    return rows[0]!.due;
  }

  const refused = (text: string): { message: string } => ({ message: expect.stringContaining(text) as string });

  describe('protection list (K6)', () => {
    async function protectedTenant(c: PoolClient): Promise<string> {
      const id = await addTenant(c, 'complimentary');
      await c.query('INSERT INTO protected_tenants (tenant_id) VALUES ($1)', [id]);
      return id;
    }

    it('the migration lists every complimentary business and no other', async () => {
      const insert = /^INSERT INTO public\.protected_tenants[\s\S]*?;$/m.exec(readFileSync(MIGRATION, 'utf8'))?.[0];
      if (insert === undefined) throw new Error('backfill not found in migration 090');
      await rolledBack(async (c) => {
        const internal = await addTenant(c, 'complimentary');
        const others = [await addTenant(c, 'locked'), await addTenant(c, 'active')];
        await c.query(insert);
        const { rows } = await c.query('SELECT tenant_id FROM protected_tenants WHERE tenant_id = ANY($1)', [[internal, ...others]]);
        expect(rows).toEqual([{ tenant_id: internal }]);
      });
    });

    it.each([
      ['closing', 'UPDATE tenants SET deleted_at = now() WHERE id = $1'],
      ['closing every business at once', 'UPDATE tenants SET deleted_at = now() WHERE id = $1 OR true'],
      ['a new id', 'UPDATE tenants SET id = gen_random_uuid() WHERE id = $1'],
      ['deleting', 'DELETE FROM tenants WHERE id = $1'],
    ])('refuses %s, even to a superuser', async (_what, statement) => {
      await expect(rolledBack(async (c) => c.query(statement, [await protectedTenant(c)]))).rejects.toMatchObject({
        code: '23001',
        ...refused('korunan işletme'),
      });
    });

    it('refuses to empty the table while a protected business exists', async () => {
      await expect(
        rolledBack(async (c) => {
          await protectedTenant(c);
          await c.query('TRUNCATE tenants CASCADE');
        }),
      ).rejects.toMatchObject({ code: '23001' });
    });

    it('leaves everything else alone: renaming it, closing and deleting others', async () => {
      await rolledBack(async (c) => {
        const id = await protectedTenant(c);
        expect((await c.query(`UPDATE tenants SET name = 'Yeni ad' WHERE id = $1`, [id])).rowCount).toBe(1);
        const other = await addTenant(c, 'locked');
        expect((await c.query('UPDATE tenants SET deleted_at = now() WHERE id = $1', [other])).rowCount).toBe(1);
        expect((await c.query('DELETE FROM tenants WHERE id = $1', [other])).rowCount).toBe(1);
      });
    });

    it.each([
      'UPDATE protected_tenants SET tenant_id = gen_random_uuid()',
      'DELETE FROM protected_tenants',
      'TRUNCATE protected_tenants',
    ])('the list itself cannot be changed: %s', async (statement) => {
      await expect(
        rolledBack(async (c) => {
          await protectedTenant(c);
          await c.query(statement);
        }),
      ).rejects.toMatchObject({ code: '23001', ...refused('protected_tenants değiştirilemez') });
    });

    it('negative control: without the triggers the business can be closed', async () => {
      await rolledBack(async (c) => {
        const id = await protectedTenant(c);
        await c.query('DROP TRIGGER tenants_protected_close ON tenants');
        expect((await c.query('UPDATE tenants SET deleted_at = now() WHERE id = $1', [id])).rowCount).toBe(1);
      });
    });
  });

  describe('order of the stages (K1)', () => {
    const LOCKED = daysAgo(200);
    const WARNED = {
      notice_30_sent_at: daysAgo(100),
      notice_30_via: 'email',
      purge_due_at: daysAgo(70),
    };
    const APPROVED = {
      ...WARNED,
      notice_7_sent_at: daysAgo(77),
      notice_7_via: 'phone',
      confirmed_at: daysAgo(69),
      confirmed_by: 'ilhan',
    };
    const CLOSED = { ...APPROVED, closed_at: daysAgo(68) };
    const PURGED = { ...CLOSED, purged_at: daysAgo(66), purged_counts: { orders: 3 } };

    function insertRow(c: PoolClient, row: Record<string, unknown>): Promise<unknown> {
      const values = { tenant_id: randomUUID(), locked_at: LOCKED, tenant_created_at: LOCKED, ...row };
      const names = Object.keys(values);
      return c.query(
        `INSERT INTO tenant_closures (${names.join(', ')}) VALUES (${names.map((_, i) => `$${i + 1}`).join(', ')})`,
        Object.values(values),
      );
    }

    it.each([
      ['only on hold', { held_at: daysAgo(1), hold_reason: 'legal' }],
      ['warned', WARNED],
      ['approved', APPROVED],
      ['closed', CLOSED],
      ['closed, then on hold', { ...CLOSED, held_at: daysAgo(1), hold_reason: 'dispute' }],
      ['deleted', PURGED],
    ])('accepts: %s', async (_what, row) => {
      await rolledBack((c) => insertRow(c, row));
    });

    it.each<[string, Record<string, unknown>, string]>([
      ['a due date without a warning', { purge_due_at: daysAgo(1) }, 'tenant_closures_pairs'],
      ['a hold without a reason', { held_at: daysAgo(1) }, 'tenant_closures_pairs'],
      ['an unknown hold reason', { held_at: daysAgo(1), hold_reason: 'tatil' }, 'tenant_closures_hold_reason_check'],
      ['a warning from before the lock', { ...WARNED, notice_30_sent_at: daysAgo(201) }, 'tenant_closures_due'],
      ['a due date 29 days after the warning', { ...WARNED, purge_due_at: daysAgo(71) }, 'tenant_closures_due'],
      ['the second warning alone', { notice_7_sent_at: daysAgo(5), notice_7_via: 'email' }, 'tenant_closures_second_notice'],
      ['approval without a warning', { confirmed_at: daysAgo(1), confirmed_by: 'ilhan' }, 'tenant_closures_confirmed'],
      ['an e-mail address as the approver', { ...APPROVED, confirmed_by: 'a@b.test' }, 'tenant_closures_confirmed_by_check'],
      ['closing without approval', { ...CLOSED, confirmed_at: null, confirmed_by: null }, 'tenant_closures_closed'],
      ['closing without the second warning', { ...CLOSED, notice_7_sent_at: null, notice_7_via: null }, 'tenant_closures_closed'],
      ['closing 6 days after the second warning', { ...CLOSED, notice_7_sent_at: daysAgo(74) }, 'tenant_closures_closed'],
      ['approval dated before the first warning', { ...APPROVED, confirmed_at: daysAgo(101) }, 'tenant_closures_confirmed'],
      ['closing before the approval', { ...CLOSED, confirmed_at: daysAgo(67) }, 'tenant_closures_closed'],
      ['closing while on hold', { ...CLOSED, held_at: daysAgo(69), hold_reason: 'legal' }, 'tenant_closures_closed'],
      ['closing before the due date', { ...CLOSED, confirmed_at: daysAgo(75), closed_at: daysAgo(70.5) }, 'tenant_closures_closed'],
      ['deleting without closing', { ...PURGED, closed_at: null }, 'tenant_closures_purged'],
      ['deleting 23 hours after closing', { ...PURGED, purged_at: plusDays(CLOSED.closed_at, 23 / 24) }, 'tenant_closures_purged'],
      ['deleting while on hold', { ...PURGED, held_at: daysAgo(67), hold_reason: 'legal' }, 'tenant_closures_purged'],
      ['deleting without the counts', { ...PURGED, purged_counts: null }, 'tenant_closures_pairs'],
    ])('refuses: %s', async (_what, row, constraint) => {
      await expect(rolledBack((c) => insertRow(c, row))).rejects.toMatchObject({ code: '23514', constraint });
    });

    it('a deleted business stays on record: no change, no delete, no truncate', async () => {
      for (const statement of ['UPDATE tenant_closures SET confirmed_by = NULL', 'DELETE FROM tenant_closures', 'TRUNCATE tenant_closures']) {
        await expect(
          rolledBack(async (c) => {
            await insertRow(c, PURGED);
            await c.query(statement);
          }),
          statement,
        ).rejects.toMatchObject({ code: '23001' });
      }
      // Before that the owner may still withdraw.
      await rolledBack(async (c) => {
        const id = randomUUID();
        await insertRow(c, { ...CLOSED, tenant_id: id });
        const undo = 'UPDATE tenant_closures SET closed_at = NULL, confirmed_at = NULL, confirmed_by = NULL WHERE tenant_id = $1';
        expect((await c.query(undo, [id])).rowCount).toBe(1);
      });
    });
  });

  describe('record_deletion_notice (K1.3, K2.3)', () => {
    const LOCKED = daysAgo(50);

    it('stamps the time of the e-mail and computes the due date from the lock', async () => {
      await rolledBack(async (c) => {
        const id = await addTenant(c, 'locked', LOCKED);
        const sentAt = daysAgo(2);
        await addMail(c, id, noticeKey(id, LOCKED, 30), { sentAt });

        expect(await record(c, id, 30, 90)).toEqual(plusDays(LOCKED, 90));
        const { rows } = await c.query('SELECT * FROM tenant_closures WHERE tenant_id = $1', [id]);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          locked_at: LOCKED,
          notice_30_sent_at: sentAt,
          notice_30_via: 'email',
          notice_7_sent_at: null,
          confirmed_at: null,
          closed_at: null,
        });
      });
    });

    it('a business locked for months still gets 30 days after the first warning', async () => {
      await rolledBack(async (c) => {
        const locked = daysAgo(400);
        const id = await addTenant(c, 'locked', locked);
        const sentAt = daysAgo(1);
        await addMail(c, id, noticeKey(id, locked, 30), { sentAt: daysAgo(3) });
        await addMail(c, id, noticeKey(id, locked, 30), { sentAt }); // the later of two admins counts

        expect(await record(c, id, 30, 90)).toEqual(plusDays(sentAt, 30));
      });
    });

    it('the date does not move: not by a second call, a shorter setting or a later e-mail', async () => {
      await rolledBack(async (c) => {
        const id = await addTenant(c, 'locked', LOCKED);
        await addMail(c, id, noticeKey(id, LOCKED, 30), { sentAt: daysAgo(3) });
        const due = await record(c, id, 30, 365);
        await addMail(c, id, noticeKey(id, LOCKED, 30), { sentAt: daysAgo(1) });

        expect(await record(c, id, 30, 30)).toEqual(due);
        const { rows } = await c.query('SELECT notice_30_sent_at FROM tenant_closures WHERE tenant_id = $1', [id]);
        expect(rows).toHaveLength(1);
      });
    });

    it('the second warning needs the first one, then is stamped beside it', async () => {
      await rolledBack(async (c) => {
        const locked = daysAgo(85); // due in 5 days
        const id = await addTenant(c, 'locked', locked);
        await addMail(c, id, noticeKey(id, locked, 7), { sentAt: daysAgo(1) });
        await c.query('SAVEPOINT before');
        await expect(record(c, id, 7)).rejects.toMatchObject(refused('önce 30 gün uyarısı'));
        await c.query('ROLLBACK TO before');

        await addMail(c, id, noticeKey(id, locked, 30), { sentAt: daysAgo(26) });
        const due = await record(c, id, 30);
        expect(await record(c, id, 7)).toEqual(due);
        expect(await record(c, id, 7)).toEqual(due); // again: no error, nothing changes
        const { rows } = await c.query<{ notice_7_via: string }>('SELECT notice_7_via FROM tenant_closures WHERE tenant_id = $1', [id]);
        expect(rows).toEqual([{ notice_7_via: 'email' }]);
      });
    });

    it('a second warning sent weeks too early is not the "7 days left" one', async () => {
      await rolledBack(async (c) => {
        const id = await addTenant(c, 'locked', LOCKED); // due in 40 days
        await addMail(c, id, noticeKey(id, LOCKED, 30));
        await addMail(c, id, noticeKey(id, LOCKED, 7));
        await record(c, id, 30);
        await c.query('SAVEPOINT before');
        await expect(record(c, id, 7)).rejects.toMatchObject({ code: '55000', ...refused('silme tarihine 8 günden çok') });
        await c.query('ROLLBACK TO before');
        const { rows } = await c.query('SELECT notice_7_sent_at FROM tenant_closures WHERE tenant_id = $1', [id]);
        expect(rows).toEqual([{ notice_7_sent_at: null }]);
      });
    });

    it('a business put on hold before any warning keeps its hold', async () => {
      await rolledBack(async (c) => {
        const id = await addTenant(c, 'locked', LOCKED);
        await c.query(
          `INSERT INTO tenant_closures (tenant_id, locked_at, tenant_created_at, held_at, hold_reason)
           SELECT s.tenant_id, s.locked_at, now(), now(), 'legal' FROM tenant_subscriptions s WHERE s.tenant_id = $1`,
          [id],
        );
        await addMail(c, id, noticeKey(id, LOCKED, 30));
        await record(c, id, 30);
        const { rows } = await c.query('SELECT hold_reason, notice_30_via FROM tenant_closures WHERE tenant_id = $1', [id]);
        expect(rows).toEqual([{ hold_reason: 'legal', notice_30_via: 'email' }]);
      });
    });

    it('paid and locked again: the old warning does not count, a new row starts', async () => {
      await rolledBack(async (c) => {
        const id = await addTenant(c, 'locked', LOCKED);
        await addMail(c, id, noticeKey(id, LOCKED, 30), { sentAt: daysAgo(10) });
        await record(c, id, 30);
        const again = daysAgo(5);
        await c.query('UPDATE tenant_subscriptions SET locked_at = $2 WHERE tenant_id = $1', [id, again]);
        // Even an e-mail sent after the new lock, if it carries the key of the old one.
        await addMail(c, id, noticeKey(id, LOCKED, 30), { sentAt: daysAgo(1) });
        await c.query('SAVEPOINT before');
        await expect(record(c, id, 30)).rejects.toMatchObject(refused('gönderilmiş uyarı kaydı yok'));
        await c.query('ROLLBACK TO before');

        await addMail(c, id, noticeKey(id, again, 30), { sentAt: daysAgo(1) });
        await record(c, id, 30);
        const { rows } = await c.query('SELECT locked_at FROM tenant_closures WHERE tenant_id = $1 ORDER BY locked_at', [id]);
        expect(rows).toEqual([{ locked_at: LOCKED }, { locked_at: again }]);
      });
    });

    it.each<[string, (c: PoolClient, id: string) => Promise<void>]>([
      ['no e-mail at all', () => Promise.resolve()],
      ['still queued', (c, id) => addMail(c, id, noticeKey(id, LOCKED, 30), { status: 'queued' })],
      ['failed', (c, id) => addMail(c, id, noticeKey(id, LOCKED, 30), { status: 'failed' })],
      ['another template', (c, id) => addMail(c, id, noticeKey(id, LOCKED, 30), { template: 'subscription.locked' })],
      ['the other kind', (c, id) => addMail(c, id, noticeKey(id, LOCKED, 7))],
      ['sent before the lock', (c, id) => addMail(c, id, noticeKey(id, LOCKED, 30), { sentAt: daysAgo(51) })],
      ['the key of another business', (c, id) => addMail(c, id, noticeKey(randomUUID(), LOCKED, 30))],
      ['the row of another business', async (c, id) => addMail(c, await addTenant(c, 'locked', LOCKED), noticeKey(id, LOCKED, 30))],
    ])('writes nothing: %s', async (_what, prepare) => {
      await rolledBack(async (c) => {
        const id = await addTenant(c, 'locked', LOCKED);
        await prepare(c, id);
        await c.query('SAVEPOINT before');
        await expect(record(c, id, 30)).rejects.toMatchObject({ code: '55000', ...refused('gönderilmiş uyarı kaydı yok') });
        await c.query('ROLLBACK TO before');
        expect((await c.query('SELECT 1 FROM tenant_closures WHERE tenant_id = $1', [id])).rowCount).toBe(0);
      });
    });

    it.each([null, 0, -5, 29, 3651])('refuses a retention of %s days', async (days) => {
      await rolledBack(async (c) => {
        const id = await addTenant(c, 'locked', LOCKED);
        await addMail(c, id, noticeKey(id, LOCKED, 30));
        await expect(record(c, id, 30, days)).rejects.toMatchObject({ code: '22023', ...refused('saklama süresi') });
      });
    });

    it.each([null, 0, 14])('refuses the kind %s', async (kind) => {
      await expect(rolledBack((c) => record(c, randomUUID(), kind))).rejects.toMatchObject({ code: '22023' });
    });

    it('refuses a business that is not locked, is protected, is closed or does not exist', async () => {
      const cases: ReadonlyArray<[string, (c: PoolClient) => Promise<string>]> = [
        ['kilitli değil', (c) => addTenant(c, 'complimentary')],
        ['kilitli değil', (c) => addTenant(c, 'active')],
        ['kilitli değil', () => Promise.resolve(randomUUID())],
        [
          'korunan işletme',
          async (c) => {
            const id = await addTenant(c, 'locked', LOCKED);
            await c.query('INSERT INTO protected_tenants (tenant_id) VALUES ($1)', [id]);
            return id;
          },
        ],
        [
          'işletme kapanmış',
          async (c) => {
            const id = await addTenant(c, 'locked', LOCKED);
            await c.query('UPDATE tenants SET deleted_at = now() WHERE id = $1', [id]);
            return id;
          },
        ],
      ];
      for (const [message, prepare] of cases) {
        await expect(
          rolledBack(async (c) => {
            const id = await prepare(c);
            await addMail(c, await addTenant(c, 'locked', LOCKED), noticeKey(id, LOCKED, 30));
            await record(c, id, 30);
          }),
          message,
        ).rejects.toMatchObject({ code: '55000', ...refused(message) });
      }
    });

    it('waits for a payment that is being written, then refuses', async () => {
      const payer = await pool.connect();
      const job = await pool.connect();
      let id = '';
      try {
        id = await addTenant(payer, 'locked', LOCKED); // committed: two connections must see it
        await addMail(payer, id, noticeKey(id, LOCKED, 30));
        await payer.query('BEGIN');
        await payer.query(
          `UPDATE tenant_subscriptions SET status = 'active', locked_at = NULL, lock_reason = NULL,
                  paid_until = now() + interval '30 days' WHERE tenant_id = $1`,
          [id],
        );
        await job.query('BEGIN');
        const { rows } = await job.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
        const outcome = record(job, id, 30).then(
          () => 'stamped',
          (err: Error) => err.message,
        );
        await expect
          .poll(async () => (await payer.query('SELECT pg_blocking_pids($1) AS by', [rows[0]!.pid])).rows[0].by.length)
          .toBeGreaterThan(0);
        await payer.query('COMMIT');
        expect(await outcome).toContain('kilitli değil');
      } finally {
        await job.query('ROLLBACK');
        await payer.query('ROLLBACK');
        await payer.query('DELETE FROM email_deliveries WHERE tenant_id = $1', [id]);
        await payer.query('DELETE FROM tenants WHERE id = $1', [id]);
        job.release();
        payer.release();
      }
    });
  });

  describe('who may do what', () => {
    async function as(role: string, statement: string): Promise<unknown> {
      return rolledBack(async (c) => {
        await c.query(`SET LOCAL ROLE ${role}`);
        expect((await c.query<{ u: string }>('SELECT current_user AS u')).rows[0]?.u).toBe(role);
        return c.query(statement);
      });
    }
    const NOTICE = `SELECT record_deletion_notice(gen_random_uuid(), 30, 90)`;

    it.each(['app_tenant', 'app_platform', 'app_signup', 'app_admin', 'ops_readonly'])('%s cannot stamp a warning', async (role) => {
      await expect(as(role, NOTICE)).rejects.toMatchObject({ code: '42501' });
    });

    it.each(['app_tenant', 'app_platform', 'app_signup', 'app_admin', 'ops_readonly', 'cron_purger'])(
      '%s cannot approve, hold, close or protect',
      async (role) => {
        for (const statement of [
          `UPDATE tenant_closures SET confirmed_at = now(), confirmed_by = 'ilhan'`,
          'UPDATE tenant_closures SET held_at = NULL, hold_reason = NULL',
          'INSERT INTO tenant_closures (tenant_id, locked_at, tenant_created_at) VALUES (gen_random_uuid(), now(), now())',
          'DELETE FROM tenant_closures',
          'INSERT INTO protected_tenants (tenant_id) VALUES (gen_random_uuid())',
          'DELETE FROM protected_tenants',
          'UPDATE tenants SET deleted_at = now()',
        ]) {
          await expect(as(role, statement), statement).rejects.toMatchObject({ code: '42501' });
        }
      },
    );

    it('app_tenant reads the due date and nothing else', async () => {
      await as('app_tenant', 'SELECT tenant_id, locked_at, purge_due_at FROM tenant_closures');
      for (const statement of ['SELECT confirmed_by FROM tenant_closures', 'SELECT hold_reason FROM tenant_closures', 'SELECT tenant_id FROM protected_tenants']) {
        await expect(as('app_tenant', statement), statement).rejects.toMatchObject({ code: '42501' });
      }
    });
  });
});
