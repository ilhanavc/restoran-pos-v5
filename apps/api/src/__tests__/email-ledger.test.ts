import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { Pool } from 'pg';
import { createKysely, type DB } from '@restoran-pos/db';
import { createAppTenantPool } from './helpers/appTenantPool';
import { createCronPurgerPool } from './helpers/cronPurgerPool';
import { createKyselyEmailLedger, type EmailLedger } from '../email/email-ledger.js';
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

  it('claim inserts a queued row; a second claim of an unsent key re-queues it', async () => {
    const claim = { idempotencyKey: key('a'), template: 'signup.verify' as const, recipientHmac: hmacOf('a@example.test'), tenantId };
    await expect(ledger.claim(claim)).resolves.toBe(true);
    await expect(ledger.findStatus(key('a'))).resolves.toBe('queued');
    await ledger.markUnsent(key('a'), 'failed', 'provider_unavailable', true);
    await expect(ledger.claim(claim)).resolves.toBe(true);
    const row = await db.selectFrom('email_deliveries').selectAll().where('idempotency_key', '=', key('a')).executeTakeFirstOrThrow();
    expect(row).toMatchObject({ status: 'queued', error_code: null, attempts: 1, tenant_id: tenantId });
  });

  it('a sent key cannot be claimed again (→ duplicate)', async () => {
    const claim = { idempotencyKey: key('b'), template: 'signup.verify' as const, recipientHmac: hmacOf('b@example.test'), tenantId: null };
    await ledger.claim(claim);
    await ledger.markSent(key('b'), 'msg-1');
    await expect(ledger.claim(claim)).resolves.toBe(false);
    const row = await db.selectFrom('email_deliveries').selectAll().where('idempotency_key', '=', key('b')).executeTakeFirstOrThrow();
    expect(row).toMatchObject({ status: 'sent', attempts: 1, provider_message_id: 'msg-1' });
    expect(row.sent_at).not.toBeNull();
  });

  it('counts: per recipient excludes owner.newSignup and queue_full; global excludes queue_full', async () => {
    const h = hmacOf(`count-${RUN}@example.test`);
    const since = new Date(Date.now() - 60_000);
    const globalBefore = await ledger.countAllSince(since);
    await ledger.claim({ idempotencyKey: key('c1'), template: 'signup.verify', recipientHmac: h, tenantId: null });
    await ledger.claim({ idempotencyKey: key('c2'), template: 'owner.newSignup', recipientHmac: h, tenantId: null });
    await ledger.claim({ idempotencyKey: key('c3'), template: 'signup.verify', recipientHmac: h, tenantId: null });
    await ledger.markUnsent(key('c3'), 'dropped', 'queue_full', false);
    await expect(ledger.countRecipientSince(h, since)).resolves.toBe(1);
    await expect(ledger.countAllSince(since)).resolves.toBe(globalBefore + 2);
  });

  it('end to end through EmailSender with the fake provider: duplicate on the second send', async () => {
    const provider = createFakeEmailProvider();
    const sender = createEmailSender({
      provider,
      ledger,
      pepper: PEPPER,
      logger: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined },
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
      logger: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined },
      captureError: () => undefined,
    });
    await expect(again.send(input)).resolves.toBe('duplicate');
    expect(provider.delivered).toHaveLength(1);
  });

  it('app_tenant cannot DELETE (42501)', async () => {
    await ledger.claim({ idempotencyKey: key('d'), template: 'signup.verify', recipientHmac: hmacOf('d@example.test'), tenantId: null });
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
    await ledger.claim({ idempotencyKey: key('y3'), template: 'signup.verify', recipientHmac: hmacOf('y3@example.test'), tenantId: null });
    const err = await appDb
      .updateTable('email_deliveries')
      .set({ error_code: 'Rejected: y3@example.test' })
      .where('idempotency_key', '=', key('y3'))
      .execute()
      .catch((e: unknown) => e);
    expect(pgCode(err)).toBe('23514');
  });

  it('purgeEmailDeliveries (cron_purger) deletes rows older than 90 days only', async () => {
    await ledger.claim({ idempotencyKey: key('old'), template: 'signup.verify', recipientHmac: hmacOf('old@example.test'), tenantId: null });
    await ledger.claim({ idempotencyKey: key('new'), template: 'signup.verify', recipientHmac: hmacOf('new@example.test'), tenantId: null });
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
