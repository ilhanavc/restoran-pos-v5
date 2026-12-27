/**
 * ADR-065 PR-7, migration 089 — `cron_purger` bypasses RLS; the triggers keep it
 * from writing payment evidence or deleting it before its time.
 */
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '@restoran-pos/db';

const DB_URL = process.env['DATABASE_URL'];
const TENANT = randomUUID();

describe.skipIf(!DB_URL)('audit evidence and cron_purger (migration 089)', () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = createPool({ connectionString: DB_URL ?? '', max: 2 });
    await pool.query('INSERT INTO tenants (id, name, slug) VALUES ($1, $2, $2)', [TENANT, `aeg-${TENANT.slice(0, 8)}`]);
  });
  afterAll(async () => {
    await pool.query('DELETE FROM audit_logs WHERE tenant_id = $1', [TENANT]);
    await pool.query('DELETE FROM tenants WHERE id = $1', [TENANT]);
    await pool.end();
  });

  /** Runs as the real role inside a transaction that is always rolled back. */
  async function asPurger<T>(work: (c: PoolClient) => Promise<T>, prepare = ''): Promise<T> {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      if (prepare !== '') await c.query(prepare);
      await c.query('SET LOCAL ROLE cron_purger');
      expect((await c.query<{ u: string }>('SELECT current_user AS u')).rows[0]?.u).toBe('cron_purger');
      return await work(c);
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  }
  const insert = (event: string, ageDays = 0): string =>
    `INSERT INTO audit_logs (id, tenant_id, event_type, entity_type, payload, created_at)
     VALUES (gen_random_uuid(), '${TENANT}', '${event}', 'tenant_subscription', '{}', now() - interval '${ageDays} days')`;
  const DELETE_ALL = `DELETE FROM audit_logs WHERE tenant_id = '${TENANT}'`;
  const refused = { code: '42501', message: expect.stringContaining('cron_purger abonelik kaydı') as string };

  it('cannot write a subscription event, can write its own cleanup row', async () => {
    await expect(asPurger((c) => c.query(insert('subscription.payment_recorded')))).rejects.toMatchObject(refused);
    expect((await asPurger((c) => c.query(insert('audit.purge')))).rowCount).toBe(1);
  });

  it('cannot delete a payment before 730 days, can delete it afterwards and any other event', async () => {
    const recent = insert('subscription.payment_recorded', 728);
    await expect(asPurger((c) => c.query(DELETE_ALL), recent)).rejects.toMatchObject(refused);
    for (const row of [insert('subscription.payment_recorded', 731), insert('order.paid', 5)]) {
      expect((await asPurger((c) => c.query(DELETE_ALL), row)).rowCount).toBe(1);
    }
  });

  it('negative control: without the triggers both go through', async () => {
    const off = 'DROP TRIGGER audit_logs_subscription_insert_guard ON audit_logs; DROP TRIGGER audit_logs_subscription_delete_guard ON audit_logs;';
    expect((await asPurger((c) => c.query(insert('subscription.payment_recorded')), off)).rowCount).toBe(1);
    const recent = `${off} ${insert('subscription.payment_recorded', 1)}`;
    expect((await asPurger((c) => c.query(DELETE_ALL), recent)).rowCount).toBe(1);
  });

  it('the lock sweep still records its event through lock_subscription()', async () => {
    // Businesses are locked between 04:00 and 06:59 of their own day: pick a zone where it is 05 now.
    const ahead = 5 - new Date().getUTCHours();
    const offset = ahead < -12 ? ahead + 24 : ahead;
    const zone = `Etc/GMT${offset > 0 ? '-' : '+'}${Math.abs(offset)}`; // POSIX sign: GMT-3 is UTC+3
    const expired = `INSERT INTO tenant_settings (tenant_id, timezone) VALUES ('${TENANT}', '${zone}');
      INSERT INTO tenant_subscriptions (tenant_id, status, trial_ends_at) VALUES ('${TENANT}', 'trial', now() - interval '1 day')`;
    const events = await asPurger(async (c) => {
      await c.query('SELECT * FROM lock_subscription($1)', [TENANT]);
      await c.query('RESET ROLE');
      return (await c.query<{ event_type: string }>('SELECT event_type FROM audit_logs WHERE tenant_id = $1', [TENANT])).rows;
    }, expired);
    expect(events).toEqual([{ event_type: 'subscription.locked' }]);
  });
});
