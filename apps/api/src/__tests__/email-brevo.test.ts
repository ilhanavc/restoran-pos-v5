import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import pino from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Kysely, PostgresDialect } from 'kysely';
import { Pool } from 'pg';
import { createKysely, type DB } from '@restoran-pos/db';
import { safeErrSerializer } from '../logger.js';
import { createBrevoProvider } from '../email/brevo-provider.js';
import { createKyselyEmailLedger, type EmailLedger } from '../email/email-ledger.js';
import { createEmailSender, type EmailSender, type EmailSenderLogger } from '../email/email-sender.js';
import { createAppTenantPool } from './helpers/appTenantPool';
import { startFakeBrevoServer, type FakeBrevoServer } from './helpers/fakeBrevoServer.js';

/**
 * ADR-056 PR-2 — EmailSender + Brevo adapter + real ledger (`app_tenant`, real
 * PostgreSQL) + a local fake Brevo server. Retries use millisecond waits (the
 * production 5 s / 30 s / 2 min are injected away); no real network is touched.
 */

const DATABASE_URL = process.env['DATABASE_URL'];
const describeDb = DATABASE_URL ? describe : describe.skip;

const PEPPER = 'p'.repeat(40);
const API_KEY = 'xkeysib-INTEGRATION-0123456789abcdef';
const ADDRESS = 'ayse.yilmaz@example.test';
const TOKEN = 'tok_SECRET_abcdefghijklmnopqrstuvwxyz012345';
const RUN = randomUUID().slice(0, 8);
const key = (suffix: string): string => `test.brevo:${RUN}:${suffix}`;

describeDb('EmailSender × Brevo adapter × ledger (ADR-056 PR-2)', () => {
  let pool: Pool;
  let db: Kysely<DB>;
  let appPool: Pool;
  let appDb: Kysely<DB>;
  let ledger: EmailLedger;
  let server: FakeBrevoServer;
  const logLines: string[] = [];
  const alarms: string[] = [];

  beforeAll(async () => {
    pool = new Pool({ connectionString: DATABASE_URL });
    db = new Kysely<DB>({ dialect: new PostgresDialect({ pool }) });
    appPool = createAppTenantPool(DATABASE_URL ?? '');
    appDb = createKysely(appPool);
    ledger = createKyselyEmailLedger(appDb);
    server = await startFakeBrevoServer();
  });

  afterAll(async () => {
    await server.close();
    await db.deleteFrom('email_deliveries').where('idempotency_key', 'like', `test.brevo:${RUN}:%`).execute();
    await appDb.destroy();
    await db.destroy();
  });

  function sender(requestTimeoutMs = 2_000): EmailSender {
    // Real pino with the app's serializers: the assertions read the exact bytes
    // that would reach out.log.
    const logger = pino(
      { level: 'trace', serializers: { err: safeErrSerializer } },
      new Writable({
        write(chunk: Buffer, _encoding, callback) {
          logLines.push(chunk.toString('utf8'));
          callback();
        },
      }),
    );
    return createEmailSender({
      provider: createBrevoProvider({
        apiKey: API_KEY,
        fromName: 'Restoran POS',
        fromAddress: 'bildirim@posta.example.test',
        replyTo: 'destek@example.test',
        render: (message) => ({
          subject: 'E-posta adresinizi doğrulayın',
          html: `<a href="https://web.example.test/kayit/dogrula#${message.vars['token'] ?? ''}">Doğrula</a>`,
          text: `https://web.example.test/kayit/dogrula#${message.vars['token'] ?? ''}`,
        }),
        baseUrl: server.baseUrl,
      }),
      ledger,
      pepper: PEPPER,
      logger: logger as EmailSenderLogger,
      captureError: (err) => alarms.push(err instanceof Error ? err.message : String(err)),
      limits: { retryDelaysMs: [5, 5, 5], requestTimeoutMs },
    });
  }

  async function sendAndWait(s: EmailSender, suffix: string): Promise<void> {
    await expect(
      s.send({ template: 'signup.verify', to: ADDRESS, vars: { token: TOKEN }, idempotencyKey: key(suffix), tenantId: null }),
    ).resolves.toBe('queued');
    // Not drain(): that is the shutdown path and stops retries on purpose.
    for (let i = 0; i < 500; i += 1) {
      if ((await ledger.findStatus(key(suffix))) !== 'queued') return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('delivery did not settle');
  }

  async function row(suffix: string) {
    return db.selectFrom('email_deliveries').selectAll().where('idempotency_key', '=', key(suffix)).executeTakeFirstOrThrow();
  }

  it('201 → sent, provider_message_id = response messageId only, one request', async () => {
    server.script({ status: 201, body: '{"messageId":"<201798300811.5787683@relay.domain.com>"}' });
    await sendAndWait(sender(), 'ok');
    expect(await row('ok')).toMatchObject({
      status: 'sent',
      attempts: 1,
      error_code: null,
      provider_message_id: '<201798300811.5787683@relay.domain.com>',
    });
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]?.headers['api-key']).toBe(API_KEY);
  });

  it('400 → dropped/provider_rejected, NOT retried', async () => {
    server.script({ status: 400, body: '{"code":"invalid_parameter","message":"email is not valid"}' });
    await sendAndWait(sender(), 'bad');
    expect(await row('bad')).toMatchObject({ status: 'dropped', attempts: 1, error_code: 'provider_rejected' });
    expect(server.requests).toHaveLength(1);
  });

  it('401 → failed/provider_auth, NOT retried', async () => {
    server.script({ status: 401, body: '{"code":"unauthorized","message":"Key not found"}' });
    await sendAndWait(sender(), 'auth');
    expect(await row('auth')).toMatchObject({ status: 'failed', attempts: 1, error_code: 'provider_auth' });
    expect(server.requests).toHaveLength(1);
  });

  it('429 then 500 then 201 → retried, sent on the third attempt', async () => {
    server.script(
      { status: 429, body: '{"code":"too_many_requests","message":"slow down"}' },
      { status: 500, body: '' },
      { status: 201, body: '{"messageId":"<retry@relay.test>"}' },
    );
    await sendAndWait(sender(), 'retry');
    expect(await row('retry')).toMatchObject({ status: 'sent', attempts: 3, error_code: null, provider_message_id: '<retry@relay.test>' });
    expect(server.requests).toHaveLength(3);
  });

  it('500 every time → 1 call + 3 retries, then failed/provider_unavailable', async () => {
    server.script({ status: 500, body: '' });
    await sendAndWait(sender(), 'down');
    expect(await row('down')).toMatchObject({ status: 'failed', attempts: 4, error_code: 'provider_unavailable', sent_at: null });
    expect(server.requests).toHaveLength(4);
  });

  it('timeout (server never answers) → retried, then sent', async () => {
    server.script({ hang: true }, { status: 201, body: '{"messageId":"<late@relay.test>"}' });
    await sendAndWait(sender(100), 'slow');
    expect(await row('slow')).toMatchObject({ status: 'sent', attempts: 2, provider_message_id: '<late@relay.test>' });
    expect(server.requests).toHaveLength(2);
  });

  it('K6.4: provider error bodies with an address and a token, and the api-key, reach neither logs nor Sentry', async () => {
    const leaky = JSON.stringify({ code: 'invalid_parameter', message: `${ADDRESS} rejected, link https://web.example.test/kayit/dogrula#${TOKEN}` });
    server.script({ status: 500, body: leaky }, { status: 400, body: leaky });
    await sendAndWait(sender(), 'leak');
    expect(await row('leak')).toMatchObject({ status: 'dropped', attempts: 2, error_code: 'provider_rejected' });

    const logs = logLines.join('\n');
    const sentry = alarms.join('\n');
    expect(logLines.length).toBeGreaterThan(0);
    for (const secret of [ADDRESS, TOKEN, 'web.example.test', 'invalid_parameter', API_KEY, 'destek@example.test', 'doğrulayın']) {
      expect(logs).not.toContain(secret);
      expect(sentry).not.toContain(secret);
    }
    // Only the K6.4 fields on every email log line.
    const allowed = new Set(['template', 'idempotencyKey', 'status', 'error_code', 'attempt', 'durationMs']);
    for (const line of logLines) {
      const extra = Object.keys(JSON.parse(line) as Record<string, unknown>).filter(
        (k) => !allowed.has(k) && !['level', 'time', 'pid', 'hostname', 'msg'].includes(k),
      );
      expect(extra).toEqual([]);
    }
  });

  it('K8.3: summarizeSince counts this run per template and status (app_tenant can read it)', async () => {
    const rows = await ledger.summarizeSince(new Date(Date.now() - 60 * 60 * 1000));
    const verify = rows.filter((r) => r.template === 'signup.verify');
    expect(verify.find((r) => r.status === 'sent')?.count ?? 0).toBeGreaterThanOrEqual(3);
    expect(verify.find((r) => r.status === 'dropped')?.count ?? 0).toBeGreaterThanOrEqual(2);
    expect(verify.find((r) => r.status === 'failed')?.count ?? 0).toBeGreaterThanOrEqual(2);
  });
});
