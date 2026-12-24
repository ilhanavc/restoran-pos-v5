import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { Pool } from 'pg';
import { createKysely, type DB } from '@restoran-pos/db';
import { createAppTenantPool } from './helpers/appTenantPool';
import { createCronPurgerPool } from './helpers/cronPurgerPool';
import {
  createKyselyEmailLedger,
  type EmailLedger,
  type LedgerClaim,
  type ReserveCaps,
  type ReserveOutcome,
} from '../email/email-ledger.js';
import { createEmailSender } from '../email/email-sender.js';
import { createFakeEmailProvider } from '../email/fake-provider.js';
import { recipientHmac } from '../email/recipient-hmac.js';
import { purgeEmailDeliveries } from '../cron/ttl-cleanup.js';

/**
 * ADR-056 PR-1 — `email_deliveries` (mig 077) against real PostgreSQL, with the
 * PROD roles: the ledger runs as `app_tenant`, the purge as `cron_purger`;
 * fixtures and assertions use the superuser pool.
 */

const DATABASE_URL = process.env['DATABASE_URL'];
const describeDb = DATABASE_URL ? describe : describe.skip;

const PEPPER = 'p'.repeat(40);
const DAY_MS = 24 * 60 * 60 * 1000;
const RUN = randomUUID().slice(0, 8);
const key = (suffix: string): string => `test.ledger:${RUN}:${suffix}`;
const hmacOf = (address: string): string => recipientHmac(PEPPER, address);

function pgCode(err: unknown): unknown {
  return typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined;
}

describeDb('email_deliveries ledger (ADR-056 K3.2-K3.3)', () => {
  let pool: Pool;
  let db: Kysely<DB>;
  let appPool: Pool;
  let appDb: Kysely<DB>;
  let cronPool: Pool;
  let cronDb: Kysely<DB>;
  let ledger: EmailLedger;
  const tenantId = randomUUID();

  beforeAll(async () => {
    pool = new Pool({ connectionString: DATABASE_URL });
    db = new Kysely<DB>({ dialect: new PostgresDialect({ pool }) });
    appPool = createAppTenantPool(DATABASE_URL ?? '');
    appDb = createKysely(appPool);
    cronPool = createCronPurgerPool(DATABASE_URL ?? '');
    cronDb = createKysely(cronPool);
    ledger = createKyselyEmailLedger(appDb);
    await db
      .insertInto('tenants')
      .values({ id: tenantId, name: 'E-posta Defter Testi', slug: `email-ledger-${RUN}` })
      .execute();
  });

  afterAll(async () => {
    await db.deleteFrom('email_deliveries').where('idempotency_key', 'like', `test.ledger:${RUN}:%`).execute();
    await db.deleteFrom('tenants').where('id', '=', tenantId).execute();
    await appDb.destroy();
    await cronDb.destroy();
    await db.destroy();
  });

  const open = (): ReserveCaps => ({ since: new Date(Date.now() - DAY_MS), global: 1_000_000, perRecipient: 1_000_000 });
  const claim = (c: LedgerClaim): Promise<ReserveOutcome> => ledger.reserve(c, open());
  const quietLogger = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };
  /** Rows counted by the global cap right now (same predicate as the ledger). */
  async function globalCountNow(): Promise<number> {
    const row = await db
      .selectFrom('email_deliveries')
      .select(sql<string>`count(*)`.as('n'))
      .where('last_queued_at', '>=', new Date(Date.now() - DAY_MS))
      .where((eb) => eb.or([eb('error_code', 'is', null), eb('error_code', '<>', 'queue_full')]))
      .executeTakeFirstOrThrow();
    return Number(row.n);
  }

  it('reserve inserts a queued row; an unsent key is re-queued and last_queued_at moves (MEDIUM-2)', async () => {
    const c = { idempotencyKey: key('a'), template: 'signup.verify' as const, recipientHmac: hmacOf('a@example.test'), tenantId };
    await expect(claim(c)).resolves.toMatchObject({ kind: 'claimed' });
    await expect(ledger.findStatus(key('a'))).resolves.toBe('queued');
    await ledger.markUnsent(key('a'), 'failed', 'provider_unavailable', true);
    await sql`UPDATE email_deliveries SET last_queued_at = now() - interval '2 days', created_at = now() - interval '2 days' WHERE idempotency_key = ${key('a')}`.execute(db);
    await expect(claim(c)).resolves.toMatchObject({ kind: 'claimed' });
    const row = await db.selectFrom('email_deliveries').selectAll().where('idempotency_key', '=', key('a')).executeTakeFirstOrThrow();
    expect(row).toMatchObject({ status: 'queued', error_code: null, attempts: 1, tenant_id: tenantId });
    expect(Date.now() - new Date(row.last_queued_at).getTime()).toBeLessThan(60_000);
    expect(Date.now() - new Date(row.created_at).getTime()).toBeGreaterThan(DAY_MS);
  });

  it('a sent key cannot be reserved again (→ duplicate)', async () => {
    const c = { idempotencyKey: key('b'), template: 'signup.verify' as const, recipientHmac: hmacOf('b@example.test'), tenantId: null };
    await claim(c);
    await ledger.markSent(key('b'), 'msg-1');
    await expect(claim(c)).resolves.toEqual({ kind: 'duplicate' });
    const row = await db.selectFrom('email_deliveries').selectAll().where('idempotency_key', '=', key('b')).executeTakeFirstOrThrow();
    expect(row).toMatchObject({ status: 'sent', attempts: 1, provider_message_id: 'msg-1' });
    expect(row.sent_at).not.toBeNull();
  });

  it('per-recipient cap excludes owner.newSignup and queue_full rows', async () => {
    const h = hmacOf(`count-${RUN}@example.test`);
    const caps = (): ReserveCaps => ({ ...open(), perRecipient: 2 });
    await ledger.reserve({ idempotencyKey: key('c1'), template: 'signup.verify', recipientHmac: h, tenantId: null }, caps());
    await ledger.reserve({ idempotencyKey: key('c2'), template: 'owner.newSignup', recipientHmac: h, tenantId: null }, { ...open(), perRecipient: null });
    await ledger.reserve({ idempotencyKey: key('c3'), template: 'signup.verify', recipientHmac: h, tenantId: null }, caps());
    await ledger.markUnsent(key('c3'), 'dropped', 'queue_full', false);
    // counted: c1 only → a second one fits, a third does not.
    await expect(ledger.reserve({ idempotencyKey: key('c4'), template: 'signup.verify', recipientHmac: h, tenantId: null }, caps())).resolves.toMatchObject({ kind: 'claimed' });
    await expect(ledger.reserve({ idempotencyKey: key('c5'), template: 'signup.verify', recipientHmac: h, tenantId: null }, caps())).resolves.toEqual({ kind: 'rate_limited', scope: 'recipient' });
  });

  it('ADR-062: sign-in codes stop at 30 per recipient and 40 per business; other mail is not affected', async () => {
    const sender = createEmailSender({ provider: createFakeEmailProvider(), ledger, pepper: PEPPER, logger: quietLogger, captureError: () => undefined, limits: { globalPer24h: 1_000_000 } });
    let n = 0;
    const code = (who: string) =>
      sender.send({
        template: 'login.code',
        to: `${who}-${RUN}@example.test`,
        vars: { tenantName: 'Lezzet Pide', code: '042917' },
        idempotencyKey: key(`code-${String((n += 1))}`),
        tenantId,
      });
    const first: string[] = [];
    for (let i = 0; i < 31; i += 1) first.push(await code('code-a'));
    expect(first.filter((s) => s === 'queued')).toHaveLength(30);
    expect(first.at(-1)).toBe('rate_limited');
    const second: string[] = [];
    for (let i = 0; i < 11; i += 1) second.push(await code('code-b'));
    expect(second.filter((s) => s === 'queued')).toHaveLength(10);
    // The exhausted recipient still gets the password-reset mail.
    await expect(
      sender.send({
        template: 'password.reset',
        to: `code-a-${RUN}@example.test`,
        vars: { tenantName: 'Lezzet Pide', token: 'A'.repeat(43) },
        idempotencyKey: key('reset-after-codes'),
        tenantId,
      }),
    ).resolves.toBe('queued');
    await sender.drain(5_000);
  });

  it('HIGH-1: 20 parallel sends to one recipient (app_tenant, real DB) → exactly 10 queued', async () => {
    const sender = createEmailSender({ provider: createFakeEmailProvider(), ledger, pepper: PEPPER, logger: quietLogger, captureError: () => undefined });
    const to = `race-${RUN}@example.test`;
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        sender.send({ template: 'signup.verify', to, vars: { token: 'T'.repeat(30) }, idempotencyKey: key(`race${String(i)}`), tenantId: null }),
      ),
    );
    expect(results.filter((r) => r === 'queued')).toHaveLength(10);
    expect(results.filter((r) => r === 'rate_limited')).toHaveLength(10);
    await sender.drain(5_000);
  });

  it('HIGH-1: 20 parallel sends to distinct recipients → global cap holds exactly', async () => {
    const cap = (await globalCountNow()) + 5;
    const sender = createEmailSender({
      provider: createFakeEmailProvider(),
      ledger,
      pepper: PEPPER,
      logger: quietLogger,
      captureError: () => undefined,
      limits: { globalPer24h: cap },
    });
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        sender.send({ template: 'signup.verify', to: `g${String(i)}-${RUN}@example.test`, vars: { token: 'T'.repeat(30) }, idempotencyKey: key(`glob${String(i)}`), tenantId: null }),
      ),
    );
    expect(results.filter((r) => r === 'queued')).toHaveLength(5);
    await sender.drain(5_000);
  });

  it('end to end through EmailSender with the fake provider: duplicate on the second send', async () => {
    const provider = createFakeEmailProvider();
    const sender = createEmailSender({
      provider,
      ledger,
      pepper: PEPPER,
      logger: quietLogger,
      captureError: () => undefined,
    });
    const input = { template: 'subscription.locked' as const, to: 'yonetici@example.test', vars: { tenantName: 'Lezzet Pide' }, idempotencyKey: key('e2e'), tenantId };
    await expect(sender.send(input)).resolves.toBe('queued');
    await sender.drain(2_000);
    await expect(ledger.findStatus(key('e2e'))).resolves.toBe('sent');
    const again = createEmailSender({
      provider,
      ledger,
      pepper: PEPPER,
      logger: quietLogger,
      captureError: () => undefined,
    });
    await expect(again.send(input)).resolves.toBe('duplicate');
    expect(provider.delivered).toHaveLength(1);
  });

  it('app_tenant cannot DELETE (42501)', async () => {
    await claim({ idempotencyKey: key('d'), template: 'signup.verify', recipientHmac: hmacOf('d@example.test'), tenantId: null });
    const err = await appDb.deleteFrom('email_deliveries').where('idempotency_key', '=', key('d')).execute().catch((e: unknown) => e);
    expect(pgCode(err)).toBe('42501');
  });

  it('cron_purger cannot INSERT or UPDATE (42501)', async () => {
    const insertErr = await cronDb
      .insertInto('email_deliveries')
      .values({ idempotency_key: key('x'), template: 'signup.verify', recipient_hmac: hmacOf('x@example.test') })
      .execute()
      .catch((e: unknown) => e);
    expect(pgCode(insertErr)).toBe('42501');
    const updateErr = await cronDb
      .updateTable('email_deliveries')
      .set({ status: 'sent' })
      .where('idempotency_key', '=', key('d'))
      .execute()
      .catch((e: unknown) => e);
    expect(pgCode(updateErr)).toBe('42501');
  });

  it('CHECK constraints keep plain addresses out of the text columns (23514)', async () => {
    const attempts = [
      { idempotency_key: `signup.verify:a@example.test`, template: 'signup.verify', recipient_hmac: hmacOf('z@example.test') },
      { idempotency_key: key('y1'), template: 'a@example.test', recipient_hmac: hmacOf('z@example.test') },
      { idempotency_key: key('y2'), template: 'signup.verify', recipient_hmac: 'z@example.test' },
    ];
    for (const values of attempts) {
      const err = await appDb.insertInto('email_deliveries').values(values).execute().catch((e: unknown) => e);
      expect(pgCode(err)).toBe('23514');
    }
    await claim({ idempotencyKey: key('y3'), template: 'signup.verify', recipientHmac: hmacOf('y3@example.test'), tenantId: null });
    const err = await appDb
      .updateTable('email_deliveries')
      .set({ error_code: 'Rejected: y3@example.test' })
      .where('idempotency_key', '=', key('y3'))
      .execute()
      .catch((e: unknown) => e);
    expect(pgCode(err)).toBe('23514');
  });

  it('purgeEmailDeliveries (cron_purger) deletes rows older than 90 days only', async () => {
    await claim({ idempotencyKey: key('old'), template: 'signup.verify', recipientHmac: hmacOf('old@example.test'), tenantId: null });
    await claim({ idempotencyKey: key('new'), template: 'signup.verify', recipientHmac: hmacOf('new@example.test'), tenantId: null });
    await sql`UPDATE email_deliveries SET created_at = now() - interval '91 days' WHERE idempotency_key = ${key('old')}`.execute(db);

    await purgeEmailDeliveries({ pool: cronPool, db: cronDb });

    const left = await db
      .selectFrom('email_deliveries')
      .select('idempotency_key')
      .where('idempotency_key', 'in', [key('old'), key('new')])
      .execute();
    expect(left.map((r) => r.idempotency_key)).toEqual([key('new')]);
  });
});
