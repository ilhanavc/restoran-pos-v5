/**
 * ADR-066 PR-5 — deletion warnings under the REAL roles: fixture = superuser ·
 * list + stamp = `cron_purger` · addresses + ledger = `app_tenant`. Real sender and
 * ledger, fake provider. The local hour cannot be moved, so each business gets an
 * `Etc/GMT±N` zone in which it is 09 (mail hour) or 05 now.
 */
import { randomUUID } from 'node:crypto';
import express from 'express';
import type { Kysely } from 'kysely';
import type { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createKysely, createPool, type DB } from '@restoran-pos/db';
import { signAccessToken } from '../auth/jwt';
import { createKyselyEmailLedger } from '../email/email-ledger';
import { createEmailSender, type EmailSender } from '../email/email-sender';
import { createFakeEmailProvider } from '../email/fake-provider';
import { subscriptionRouter } from '../routes/subscription';
import { localDate } from '../subscriptions/subscription-notices';
import { runClosureNotices, type ClosureNoticeDeps, type ClosureNoticeResult } from '../tenant-closure/closure-notices';
import { createAppTenantPool } from './helpers/appTenantPool';
import { createCronPurgerPool } from './helpers/cronPurgerPool';

const DB_URL = process.env['DATABASE_URL'];
const ACCESS_SECRET = 'test-access-secret-min-32-chars-please-long';
const DAY_MS = 86_400_000;
const daysAgo = (days: number): Date => new Date(Date.now() - days * DAY_MS);
const inDays = (days: number): Date => daysAgo(-days);

describe.skipIf(!DB_URL)('deletion warnings (ADR-066 K2)', () => {
  let pool: Pool;
  let appPool: Pool;
  let cronPool: Pool;
  let appDb: Kysely<DB>;
  let cronDb: Kysely<DB>;
  let zone9 = '';
  let zone5 = '';
  let sender: EmailSender;
  let tenants: string[] = [];
  const failFor = new Set<string>();
  const refuseFor = new Set<string>();
  const provider = createFakeEmailProvider({
    respond: (message) =>
      Promise.resolve(
        refuseFor.has(message.to)
          ? { ok: false, errorCode: 'invalid_recipient', permanent: true }
          : failFor.has(message.to)
            ? { ok: false, errorCode: 'provider_unavailable', permanent: false }
            : { ok: true, providerMessageId: 'fake' },
      ),
  });
  const capture = vi.fn();
  const log = { info: vi.fn(), error: vi.fn() };

  beforeAll(async () => {
    pool = createPool({ connectionString: DB_URL ?? '', max: 3 });
    appPool = createAppTenantPool(DB_URL ?? '');
    cronPool = createCronPurgerPool(DB_URL ?? '');
    appDb = createKysely(appPool);
    cronDb = createKysely(cronPool);
    sender = createEmailSender({
      provider,
      ledger: createKyselyEmailLedger(appDb),
      pepper: 'closure-pepper-'.padEnd(40, 'x'),
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      captureError: vi.fn(),
      limits: { retryDelaysMs: [], globalPer24h: 100_000 },
    });
    const zoneAt = async (hour: number): Promise<string> => {
      const { rows } = await pool.query<{ name: string }>(
        `SELECT name FROM pg_timezone_names WHERE name ~ '^Etc/GMT[+-][0-9]+$'
            AND extract(hour FROM now() AT TIME ZONE name) = $1 ORDER BY name LIMIT 1`,
        [hour],
      );
      return rows[0]!.name;
    };
    zone9 = await zoneAt(9);
    zone5 = await zoneAt(5);
  });

  beforeEach(async () => {
    await cleanUp();
    failFor.clear();
    refuseFor.clear();
    capture.mockClear();
    log.error.mockClear();
  });

  async function cleanUp(): Promise<void> {
    for (const table of ['email_deliveries', 'tenant_closures', 'users', 'tenant_settings', 'tenant_subscriptions']) {
      await pool.query(`DELETE FROM ${table} WHERE tenant_id = ANY($1::uuid[])`, [tenants]);
    }
    await pool.query('DELETE FROM tenants WHERE id = ANY($1::uuid[])', [tenants]);
    tenants = [];
  }
  afterAll(async () => {
    await cleanUp();
    await Promise.all([pool.end(), appPool.end(), cronPool.end()]);
  });

  const address = (tenant: string, n: number): string => `yonetici${n}-${tenant.slice(0, 8)}@example.test`;

  async function addTenant(lockedAt: Date, opts: { admins?: number; zone?: string } = {}): Promise<string> {
    const id = randomUUID();
    tenants.push(id);
    await pool.query('INSERT INTO tenants (id, name, slug) VALUES ($1, $2, $3)', [id, 'Kilitli Pide', `cln-${id.slice(0, 8)}`]);
    await pool.query('INSERT INTO tenant_settings (tenant_id, timezone) VALUES ($1, $2)', [id, opts.zone ?? zone9]);
    await pool.query(
      `INSERT INTO tenant_subscriptions (tenant_id, status, locked_at, lock_reason) VALUES ($1, 'locked', $2, 'paid_period_expired')`,
      [id, lockedAt],
    );
    const people: Array<[string, string | null]> = [['cashier', `kasa-${id.slice(0, 8)}@example.test`], ['admin', null]];
    for (let n = 1; n <= (opts.admins ?? 1); n += 1) people.push(['admin', address(id, n)]);
    for (const [index, [role, email]] of people.entries()) {
      await pool.query(
        `INSERT INTO users (id, tenant_id, username, password_hash, role, email) VALUES ($1, $2, $3, 'x', $4::user_role, $5)`,
        [randomUUID(), id, `u${index}-${id.slice(0, 8)}`, role, email],
      );
    }
    return id;
  }

  /** One hourly run; waits until the queue has answered for our businesses. */
  async function run(overrides: Partial<ClosureNoticeDeps> = {}): Promise<ClosureNoticeResult> {
    const result = await runClosureNotices({
      cronDb, appDb, sender, liveTenantId: null, retentionDays: 90, captureError: capture, logger: log, ...overrides,
    });
    for (let i = 0; i < 100; i += 1) {
      const { rows } = await pool.query(
        `SELECT 1 FROM email_deliveries WHERE tenant_id = ANY($1::uuid[]) AND status = 'queued'`, [tenants]);
      if (rows.length === 0) return result;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('e-mail queue did not settle');
  }

  const mailsTo = (tenant: string): typeof provider.delivered =>
    provider.delivered.filter((mail) => mail.idempotencyKey.includes(tenant));
  async function closureOf(tenant: string): Promise<Record<string, Date | null> | undefined> {
    const { rows } = await pool.query('SELECT * FROM tenant_closures WHERE tenant_id = $1 ORDER BY locked_at DESC LIMIT 1', [tenant]);
    return rows[0] as Record<string, Date | null> | undefined;
  }
  async function firstWarningDone(tenant: string, sentAt: Date, dueAt: Date, extra = ''): Promise<void> {
    await pool.query(
      `INSERT INTO tenant_closures (tenant_id, locked_at, tenant_created_at, notice_30_sent_at, notice_30_via, purge_due_at)
       SELECT tenant_id, locked_at, now(), $2, 'email', $3 FROM tenant_subscriptions WHERE tenant_id = $1`,
      [tenant, sentAt, dueAt],
    );
    if (extra !== '') await pool.query(`UPDATE tenant_closures SET ${extra} WHERE tenant_id = $1`, [tenant]);
  }

  it('30 days ahead: every admin gets the mail, the stamp follows on the next run', async () => {
    const id = await addTenant(daysAgo(61), { admins: 2 });
    await run();

    expect(mailsTo(id).map((mail) => mail.to).sort()).toEqual([address(id, 1), address(id, 2)]);
    // 90 days after the lock is 29 days away; the 30 days of notice are longer.
    expect(mailsTo(id)[0]?.vars).toEqual({ tenantName: 'Kilitli Pide', deletesOn: localDate(inDays(30), zone9) });
    expect(await closureOf(id)).toBeUndefined();

    await run();
    const row = await closureOf(id);
    expect(row).toMatchObject({ notice_30_via: 'email', notice_7_sent_at: null, confirmed_at: null, closed_at: null });
    expect(row!['purge_due_at']!.getTime()).toBe(row!['notice_30_sent_at']!.getTime() + 30 * DAY_MS);

    await run();
    expect(mailsTo(id)).toHaveLength(2); // and nobody is written to twice
  });

  it('the stamp waits for the second admin, so nobody gets less than 30 days', async () => {
    const id = await addTenant(daysAgo(61), { admins: 2 });
    failFor.add(address(id, 2));
    await run();
    await run();
    expect(await closureOf(id)).toBeUndefined();

    // Six hours later the failed one is tried again and arrives.
    failFor.clear();
    await pool.query(`UPDATE email_deliveries SET last_queued_at = now() - interval '7 hours' WHERE tenant_id = $1 AND status = 'failed'`, [id]);
    await run();
    await run();
    const { rows } = await pool.query<{ last: Date }>('SELECT max(sent_at) AS last FROM email_deliveries WHERE tenant_id = $1', [id]);
    expect((await closureOf(id))?.['notice_30_sent_at']).toEqual(rows[0]?.last);
    expect(mailsTo(id)).toHaveLength(2);
  });

  it('an address that fails for three days does not hold up the others', async () => {
    const id = await addTenant(daysAgo(61), { admins: 2 });
    failFor.add(address(id, 2));
    await run();
    await pool.query(`UPDATE email_deliveries SET created_at = now() - interval '73 hours' WHERE tenant_id = $1 AND status = 'failed'`, [id]);
    await run();
    expect(await closureOf(id)).toBeDefined();
  });

  it('days on which nothing was tried do not count: the address is tried again first', async () => {
    const id = await addTenant(daysAgo(61), { admins: 2 });
    failFor.add(address(id, 2));
    await run();
    // The sender was off, or the business on hold, for four days.
    await pool.query(
      `UPDATE email_deliveries SET created_at = now() - interval '4 days', last_queued_at = now() - interval '4 days'
        WHERE tenant_id = $1 AND status = 'failed'`,
      [id],
    );
    failFor.clear();
    await run();
    expect(mailsTo(id).map((mail) => mail.to)).toContain(address(id, 2));
    expect(await closureOf(id)).toBeUndefined();
  });

  it('keeps room in the daily e-mail limit for sign-in codes: 50 warnings a day', async () => {
    const id = await addTenant(daysAgo(61), { admins: 2 });
    const fill = (count: number): Promise<unknown> =>
      pool.query(
        `INSERT INTO email_deliveries (idempotency_key, template, recipient_hmac, tenant_id, status, sent_at)
         SELECT 'fill:' || gen_random_uuid(), 'subscription.deletionNotice', repeat('b', 64), $1, 'sent', now()
           FROM generate_series(1, $2::int)`,
        [id, count],
      );
    const { rows } = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM email_deliveries
        WHERE template = 'subscription.deletionNotice' AND last_queued_at > now() - interval '24 hours'`,
    );
    await fill(49 - rows[0]!.n);
    await run();
    expect(mailsTo(id)).toHaveLength(1);
    expect(await closureOf(id)).toBeUndefined();

    await pool.query(`UPDATE email_deliveries SET last_queued_at = now() - interval '25 hours' WHERE idempotency_key LIKE 'fill:%'`);
    await run();
    expect(mailsTo(id)).toHaveLength(2);
  });

  it.each([
    ['no admin has an address', 0],
    ['the only address is refused', 1],
  ])('%s → nothing is stamped, one alarm', async (_what, admins) => {
    const id = await addTenant(daysAgo(61), { admins });
    refuseFor.add(address(id, 1));
    await run();
    capture.mockClear();
    const result = await run();

    expect(result.unreachable).toBeGreaterThanOrEqual(1);
    expect(await closureOf(id)).toBeUndefined();
    expect(capture).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('hiçbir yöneticiye') }));
    expect(JSON.stringify(log.error.mock.calls)).not.toContain('@');
  });

  it('7 days ahead: the second warning, stamped beside the first', async () => {
    const id = await addTenant(daysAgo(83.5));
    const due = inDays(6.5);
    await firstWarningDone(id, daysAgo(24), due);
    await run();
    expect(mailsTo(id)).toHaveLength(1);
    expect(mailsTo(id)[0]?.idempotencyKey).toContain(':7:');
    expect(mailsTo(id)[0]?.vars).toMatchObject({ deletesOn: localDate(inDays(7), zone9) });

    await run();
    const row = await closureOf(id);
    expect(row).toMatchObject({ notice_7_via: 'email', purge_due_at: due });
    await run();
    expect(mailsTo(id)).toHaveLength(1); // both warnings are out: nothing left to do
  });

  describe('sends nothing', () => {
    const quiet = async (id: string, overrides: Partial<ClosureNoticeDeps> = {}): Promise<void> => {
      await run(overrides);
      expect(mailsTo(id)).toEqual([]);
    };

    it('more than 30 days before the end of the period', async () => quiet(await addTenant(daysAgo(59))));

    it('before 09:00 of its own day', async () => quiet(await addTenant(daysAgo(61), { zone: zone5 })));

    it('between the two warnings', async () => {
      const id = await addTenant(daysAgo(80));
      await firstWarningDone(id, daysAgo(20), inDays(10));
      await quiet(id);
    });

    it('when the setting was made longer after the first warning', async () => {
      const id = await addTenant(daysAgo(85));
      await firstWarningDone(id, daysAgo(26), inDays(5));
      await quiet(id, { retentionDays: 365 });
    });

    it('while the business is on hold', async () => {
      const id = await addTenant(daysAgo(85));
      await firstWarningDone(id, daysAgo(26), inDays(5), `held_at = now(), hold_reason = 'payment_talks'`);
      await quiet(id);
    });

    it('paid and locked again: the old warning does not carry over', async () => {
      const id = await addTenant(daysAgo(85));
      await firstWarningDone(id, daysAgo(26), inDays(5));
      await pool.query('UPDATE tenant_subscriptions SET locked_at = $2 WHERE tenant_id = $1', [id, daysAgo(3)]);
      await quiet(id);
    });

    it('for a closed business', async () => {
      const id = await addTenant(daysAgo(61));
      await pool.query('UPDATE tenants SET deleted_at = now() WHERE id = $1', [id]);
      await quiet(id);
    });

    it('for the live restaurant, and says so', async () => {
      const id = await addTenant(daysAgo(61));
      await quiet(id, { liveTenantId: id.toUpperCase() });
      expect(capture).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('Canlı işletme') }));
    });

    it('while e-mail is switched off', async () => {
      const id = await addTenant(daysAgo(61));
      await quiet(id, { sender: { ...sender, isEnabled: false } });
    });
  });

  it('a protected business is not even listed', async () => {
    // Protection cannot be undone, so this runs in a transaction that is rolled back.
    const superDb = createKysely(pool);
    const counts: number[] = [];
    await superDb
      .transaction()
      .execute(async (trx) => {
        const id = randomUUID();
        await trx.insertInto('tenants').values({ id, name: 'Korunan', slug: `cln-${id.slice(0, 8)}` }).execute();
        await trx
          .insertInto('tenant_subscriptions')
          .values({ tenant_id: id, status: 'locked', locked_at: daysAgo(61), lock_reason: 'trial_expired' })
          .execute();
        const due = async (): Promise<number> =>
          (await runClosureNotices({
            cronDb: trx, appDb, sender: { ...sender, isEnabled: true, send: () => Promise.resolve('queued') },
            liveTenantId: null, retentionDays: 90, captureError: vi.fn(), logger: log,
          })).due;
        counts.push(await due());
        await trx.insertInto('protected_tenants').values({ tenant_id: id }).execute();
        counts.push(await due());
        throw new Error('rollback');
      })
      .catch((err: Error) => expect(err.message).toBe('rollback'));
    expect(counts[1]).toBe(counts[0]! - 1);
  });

  describe('GET /subscription tells the day (K2.6)', () => {
    async function deletesOn(tenant: string, retentionDays: number | null): Promise<string | null> {
      const app = express().use('/', subscriptionRouter({ db: appDb, accessSecret: ACCESS_SECRET, support: null, retentionDays }));
      const token = signAccessToken({ sub: randomUUID(), tenant_id: tenant, role: 'admin' }, ACCESS_SECRET);
      const res = await request(app).get('/').set('Authorization', `Bearer ${token}`);
      expect(res.status).toBe(200);
      return (res.body as { data: { subscription: { dataDeletesOn: string | null } } }).data.subscription.dataDeletesOn;
    }

    it('only after the first warning of THIS lock and only while a period is set', async () => {
      const id = await addTenant(daysAgo(80));
      expect(await deletesOn(id, 90)).toBeNull();
      const due = inDays(12);
      await firstWarningDone(id, daysAgo(18), due);
      expect(await deletesOn(id, 90)).toBe(localDate(due, zone9));
      expect(await deletesOn(id, null)).toBeNull();
      // A longer setting moves the day back, a shorter one never forward.
      expect(await deletesOn(id, 120)).toBe(localDate(inDays(40), zone9));
      expect(await deletesOn(id, 30)).toBe(localDate(due, zone9));

      await pool.query('UPDATE tenant_subscriptions SET locked_at = now() WHERE tenant_id = $1', [id]);
      expect(await deletesOn(id, 90)).toBeNull();
    });
  });
});
