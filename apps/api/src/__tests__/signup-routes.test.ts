/**
 * ADR-055 PR-2 — `POST /signup` + `POST /signup/verify` against a REAL PostgreSQL,
 * the API running as `app_signup` ([[feedback_rls_test_harness_app_tenant_role]]).
 *
 * Harness: `legal_document_versions` / `legal_acceptances` are immutable (mig 078),
 * so every test runs on ONE superuser connection inside BEGIN … ROLLBACK: the
 * register rows (the manifest's current versions) are inserted as superuser, then
 * `SET LOCAL ROLE app_signup` and the same connection is handed to the API as its
 * signup pool. Assertions switch back with `RESET ROLE` for a moment (`asSuper`).
 *
 * Covered: happy path end-to-end (token captured from the fake sender → verify →
 * business/admin/trial/consents/fingerprint/audit rows, welcome + owner emails) ·
 * invite mode · identical status + body for every rejection branch · timing ·
 * explicit refusals (400 / 409 / 422) · closed gate → 404 (flag, pool, email
 * unavailable, breaker tripped, register stale) · 8 KB → 413 · limiters → 429 ·
 * no email/IP/name/token in the logs · emails are sent after the response.
 */
import { randomUUID } from 'node:crypto';
import express, { type Express } from 'express';
import { sql, type Kysely } from 'kysely';
import { Pool } from 'pg';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createKysely, createPool, type DB } from '@restoran-pos/db';
import { LEGAL_DOCUMENTS, type EmailSendStatus, type EmailTemplate } from '@restoran-pos/shared-types';
import { buildApp } from '../app';
import { verifyPassword } from '../auth/password';
import type { EmailLedger } from '../email/email-ledger.js';
import { createEmailSender, type EmailSender, type EmailSenderLogger, type SendInput } from '../email/email-sender.js';
import { createFakeEmailProvider } from '../email/fake-provider.js';
import { logger } from '../logger.js';
import { errorHandler } from '../middleware/errorHandler.js';
import { signupRouter, type SignupLimits } from '../routes/signup.js';
import type { SignupConfig } from '../signup/config.js';
import { inviteCodeHash, signupEmailHmac, signupIpHmac } from '../signup/digests.js';

const DB_URL = process.env['DATABASE_URL'];

const PEPPER = 'signup-route-test-pepper-0123456789abcdef';
const SUPPORT = 'destek@example.test';
const OPEN: SignupConfig = { enabled: true, mode: 'open', pepper: PEPPER, supportEmail: SUPPORT, problems: [] };
const INVITE: SignupConfig = { ...OPEN, mode: 'invite' };
const NO_LIMITS: SignupLimits = {
  ipPerHour: 10_000,
  ipPerDay: 10_000,
  emailPer24h: 10_000,
  globalPerHour: 10_000,
  verifyIpPerHour: 10_000,
};
const CONSENTS = [
  { kind: 'terms', version: LEGAL_DOCUMENTS.terms.version, sha256: LEGAL_DOCUMENTS.terms.sha256 },
  {
    kind: 'privacy_notice',
    version: LEGAL_DOCUMENTS.privacy_notice.version,
    sha256: LEGAL_DOCUMENTS.privacy_notice.sha256,
  },
];
const PASSWORD = 'Guclu-Sifre-2026';
const TENANT_NAME = 'Lezzet Pide Salonu';

interface Sent {
  template: EmailTemplate;
  to: string;
  vars: Readonly<Record<string, unknown>>;
  idempotencyKey: string;
  tenantId: string | null;
}

/** Fake `EmailSender`: records every call; `hang` makes `send()` never settle. */
function capturingSender(options: { hang?: boolean; enabled?: boolean } = {}): { sender: EmailSender; sent: Sent[] } {
  const sent: Sent[] = [];
  const sender: EmailSender = {
    isEnabled: options.enabled ?? true,
    send<T extends EmailTemplate>(input: SendInput<T>): Promise<EmailSendStatus> {
      const vars: Readonly<Record<string, unknown>> = input.vars;
      sent.push({ template: input.template, to: input.to, vars, idempotencyKey: input.idempotencyKey, tenantId: input.tenantId });
      return options.hang === true ? new Promise<EmailSendStatus>(() => undefined) : Promise.resolve('queued');
    },
    drain: () => Promise.resolve(),
  };
  return { sender, sent };
}

async function waitFor(check: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${label}`);
}

const settleBriefly = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 60));

let uniq = 0;
function application(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  uniq += 1;
  return {
    tenantName: TENANT_NAME,
    email: `kayit-${randomUUID().slice(0, 8)}-${String(uniq)}@lokanta.example`,
    password: PASSWORD,
    consents: CONSENTS,
    website: '',
    elapsedMs: 9_000,
    ...overrides,
  };
}

interface Ctx {
  appPool: Pool;
  appDb: Kysely<DB>;
  /** ONE connection (max 1): the test transaction lives on it between checkouts. */
  txPool: Pool;
  signupDb: Kysely<DB>;
}
const ctx: Partial<Ctx> = {};
function must<K extends keyof Ctx>(key: K): Ctx[K] {
  const value = ctx[key];
  if (value === undefined) throw new Error(`${key} not initialised`);
  return value;
}

interface AppOptions {
  config?: SignupConfig;
  sender?: EmailSender;
  db?: Kysely<DB> | null;
  legalCurrent?: () => boolean;
  limits?: Partial<SignupLimits>;
}

function makeApp(options: AppOptions = {}): Express {
  return buildApp({
    pool: must('appPool'),
    db: must('appDb'),
    accessSecret: 'signup-route-test-access-secret-min-32-chars',
    agentSecret: 'signup-route-test-agent-secret-min-32-chars',
    tenantId: '00000000-0000-0000-0000-000000000001',
    webOrigin: 'http://localhost:5173',
    emailSender: options.sender ?? capturingSender().sender,
    legalRegister: { isLegalRegisterCurrent: options.legalCurrent ?? (() => true) },
    signup: {
      db: options.db === undefined ? must('signupDb') : options.db,
      config: options.config ?? OPEN,
      limits: options.limits ?? NO_LIMITS,
    },
  });
}

/** Runs one statement as the superuser inside the open test transaction. */
async function asSuper<R extends Record<string, unknown>>(text: string, values: unknown[] = []): Promise<R[]> {
  const client = await must('txPool').connect();
  try {
    await client.query('RESET ROLE');
    try {
      return (await client.query<R>(text, values)).rows;
    } finally {
      await client.query('SET LOCAL ROLE app_signup');
    }
  } finally {
    client.release();
  }
}

async function insertFingerprint(emailHmac: string, ipHmac: string | null): Promise<void> {
  await asSuper('INSERT INTO signup_fingerprints (email_hmac, ip_hmac, tenant_id) VALUES ($1, $2, $3)', [
    emailHmac,
    ipHmac,
    randomUUID(),
  ]);
}

async function insertInvite(code: string): Promise<void> {
  await asSuper("INSERT INTO signup_invites (invite_hash, expires_at) VALUES ($1, now() + interval '7 days')", [
    inviteCodeHash(code),
  ]);
}

async function pendingCount(email: string): Promise<number> {
  const rows = await asSuper<{ n: number }>('SELECT count(*)::int AS n FROM signup_requests WHERE email = $1', [email]);
  return rows[0]?.n ?? -1;
}

let ipCounter = 0;
/** A fresh documentation-range IP per call (TEST-NET-3), set through X-Forwarded-For (trust proxy = 1). */
function freshIp(): string {
  ipCounter += 1;
  return `203.0.113.${String((ipCounter % 250) + 1)}`;
}

function postSignup(app: Express, body: unknown, ip = freshIp()): request.Test {
  return request(app).post('/signup').set('X-Forwarded-For', ip).send(body as object);
}

describe.skipIf(DB_URL === undefined || DB_URL.length === 0)('ADR-055 PR-2 — signup routes', () => {
  beforeAll(() => {
    ctx.appPool = createPool({ connectionString: DB_URL ?? '', max: 1 });
    ctx.appDb = createKysely(ctx.appPool);
    // Same physical connection for every checkout → BEGIN / SET LOCAL ROLE survive
    // between the API's queries and the assertions (idle timeout off).
    ctx.txPool = new Pool({ connectionString: DB_URL ?? '', max: 1, idleTimeoutMillis: 0 });
    ctx.signupDb = createKysely(ctx.txPool);
  });

  afterAll(async () => {
    await ctx.appDb?.destroy();
    await ctx.signupDb?.destroy();
  });

  beforeEach(async () => {
    const client = await must('txPool').connect();
    await client.query('BEGIN');
    for (const item of CONSENTS) {
      await client.query(
        `INSERT INTO legal_document_versions (document_kind, document_version, content_sha256)
         VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
        [item.kind, item.version, item.sha256],
      );
    }
    await client.query('SET LOCAL ROLE app_signup');
    client.release();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    const client = await must('txPool').connect();
    await client.query('ROLLBACK');
    client.release();
  });

  it('the signup pool really runs as app_signup', async () => {
    const res = await sql<{ u: string }>`SELECT current_user AS u`.execute(must('signupDb'));
    expect(res.rows[0]?.u).toBe('app_signup');
  });

  describe('happy path (K1)', () => {
    it('application → link email → verify → business, admin, trial, consents, fingerprint, audit; welcome + owner emails', async () => {
      const logged: string[] = [];
      for (const level of ['info', 'warn', 'error'] as const) {
        vi.spyOn(logger, level).mockImplementation((...args: unknown[]) => {
          logged.push(JSON.stringify(args));
        });
      }
      const { sender, sent } = capturingSender();
      const app = makeApp({ sender });
      const body = application();
      const email = String(body['email']);
      const ip = '198.51.100.23';

      const applied = await postSignup(app, body, ip);
      expect(applied.status).toBe(202);
      expect(applied.body).toEqual({ accepted: true });
      await waitFor(() => sent.length === 1, 'verification email');
      const verifyMail = sent[0];
      expect(verifyMail).toMatchObject({ template: 'signup.verify', to: email, tenantId: null });
      const token = String(verifyMail?.vars['token']);
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(verifyMail?.idempotencyKey).not.toContain(token);
      expect(await pendingCount(email)).toBe(1);

      const verified = await request(app).post('/signup/verify').set('X-Forwarded-For', ip).send({ token });
      expect(verified.status).toBe(200);
      const slug = String((verified.body as { tenantSlug: string }).tenantSlug);
      expect(slug).toMatch(/^lezzet-pide-salonu-[a-z0-9]{4}$/);

      const tenant = await asSuper<{ id: string; name: string }>('SELECT id, name FROM tenants WHERE slug = $1', [slug]);
      expect(tenant).toEqual([{ id: expect.any(String), name: TENANT_NAME }]);
      const tenantId = tenant[0]?.id ?? '';
      const users = await asSuper<{ role: string; email: string; password_hash: string }>(
        'SELECT role, email, password_hash FROM users WHERE tenant_id = $1',
        [tenantId],
      );
      expect(users).toHaveLength(1);
      expect(users[0]).toMatchObject({ role: 'admin', email });
      expect(users[0]?.password_hash).toMatch(/^\$2[aby]\$12\$/);
      expect(await verifyPassword(PASSWORD, users[0]?.password_hash ?? '')).toBe(true);
      const trial = await asSuper<{ status: string; days: number }>(
        `SELECT status, extract(epoch FROM trial_ends_at - now()) / 86400 AS days
           FROM tenant_subscriptions WHERE tenant_id = $1`,
        [tenantId],
      );
      expect(trial[0]?.status).toBe('trial');
      expect(Number(trial[0]?.days)).toBeGreaterThan(14);
      expect(Number(trial[0]?.days)).toBeLessThanOrEqual(16);
      const consents = await asSuper<{ document_kind: string; ip_hmac: string }>(
        'SELECT document_kind, ip_hmac FROM legal_acceptances WHERE tenant_id = $1 ORDER BY document_kind',
        [tenantId],
      );
      expect(consents.map((c) => c.document_kind)).toEqual(['privacy_notice', 'terms']);
      expect(consents[0]?.ip_hmac).toBe(signupIpHmac(PEPPER, ip));
      const fingerprint = await asSuper<{ email_hmac: string; ip_hmac: string }>(
        'SELECT email_hmac, ip_hmac FROM signup_fingerprints WHERE tenant_id = $1',
        [tenantId],
      );
      expect(fingerprint).toEqual([{ email_hmac: signupEmailHmac(PEPPER, email), ip_hmac: signupIpHmac(PEPPER, ip) }]);
      const audit = await asSuper<{ event_type: string }>(
        'SELECT event_type FROM audit_logs WHERE tenant_id = $1 ORDER BY event_type',
        [tenantId],
      );
      expect(audit.map((a) => a.event_type)).toEqual(['subscription.created', 'tenant.created']);
      expect(await pendingCount(email)).toBe(0);

      await waitFor(() => sent.length === 3, 'welcome + owner emails');
      expect(sent[1]).toEqual({
        template: 'signup.welcome',
        to: email,
        vars: { tenantName: TENANT_NAME, tenantSlug: slug },
        idempotencyKey: `signup.welcome:${tenantId}`,
        tenantId,
      });
      expect(sent[2]).toEqual({
        template: 'owner.newSignup',
        to: SUPPORT,
        vars: { tenantName: TENANT_NAME, tenantSlug: slug, signupEmail: email },
        idempotencyKey: `owner.newSignup:${tenantId}`,
        tenantId,
      });

      // The link is single-use.
      const again = await request(app).post('/signup/verify').send({ token });
      expect(again.status).toBe(400);
      expect(again.body).toMatchObject({ error: { code: 'SIGNUP_LINK_INVALID' } });

      // K8.2 counters only: no address, IP, name, token or password in any log line.
      const all = logged.join('\n');
      expect(all).toContain('signup.requested');
      expect(all).toContain('signup.verified');
      for (const secret of [email, ip, TENANT_NAME, token, PASSWORD, email.split('@')[0] ?? email]) {
        expect(all, secret).not.toContain(secret);
      }
    });

    it('the response never waits for the email (a send that never settles)', async () => {
      const { sender, sent } = capturingSender({ hang: true });
      const res = await postSignup(makeApp({ sender }), application());
      expect(res.status).toBe(202);
      await waitFor(() => sent.length === 1, 'send call after the response');
    });

    it('unknown / malformed verification token → 400 SIGNUP_LINK_INVALID, no email', async () => {
      const { sender, sent } = capturingSender();
      const app = makeApp({ sender });
      for (const token of ['A'.repeat(43), 'short', 42]) {
        const res = await request(app).post('/signup/verify').send({ token });
        expect(res.status).toBe(400);
        expect(res.body).toMatchObject({ error: { code: 'SIGNUP_LINK_INVALID' } });
      }
      await settleBriefly();
      expect(sent).toEqual([]);
    });
  });

  describe('invite mode (K9)', () => {
    it('a valid invite code opens the business and marks the invite used', async () => {
      const { sender, sent } = capturingSender();
      const app = makeApp({ sender, config: INVITE });
      await insertInvite('PILOT-ABC-123456789');
      const res = await postSignup(app, application({ inviteCode: '  PILOT-ABC-123456789 ' }));
      expect(res.status).toBe(202);
      await waitFor(() => sent.length === 1, 'verification email');
      const token = String(sent[0]?.vars['token']);
      const verified = await request(app).post('/signup/verify').send({ token });
      expect(verified.status).toBe(200);
      const invite = await asSuper<{ used: boolean }>(
        'SELECT used_at IS NOT NULL AS used FROM signup_invites WHERE invite_hash = $1',
        [inviteCodeHash('PILOT-ABC-123456789')],
      );
      expect(invite).toEqual([{ used: true }]);
    });

    it('open mode ignores an invite code (NULL to the DB)', async () => {
      const { sender, sent } = capturingSender();
      const body = application({ inviteCode: 'NOT-A-REAL-CODE' });
      const res = await postSignup(makeApp({ sender, config: OPEN }), body);
      expect(res.status).toBe(202);
      await waitFor(() => sent.length === 1, 'verification email');
      expect(sent[0]?.template).toBe('signup.verify');
    });
  });

  describe('identical response for every rejection branch (K1.4, security S3-2)', () => {
    type Branch = {
      name: string;
      mode: SignupConfig;
      email: 'signup.verify' | 'signup.contactUs' | null;
      arrange: () => Promise<{ body: Record<string, unknown>; ip: string }>;
    };

    const usedEmail = 'deneme-kullanmis@lokanta.example';
    const quotaIp = '192.0.2.77';
    const branches: Branch[] = [
      { name: 'ok', mode: OPEN, email: 'signup.verify', arrange: () => Promise.resolve({ body: application(), ip: freshIp() }) },
      {
        name: 'email_trial_used',
        mode: OPEN,
        email: 'signup.contactUs',
        arrange: async () => {
          await insertFingerprint(signupEmailHmac(PEPPER, usedEmail), null);
          return { body: application({ email: usedEmail }), ip: freshIp() };
        },
      },
      {
        name: 'ip_quota',
        mode: OPEN,
        email: 'signup.contactUs',
        arrange: async () => {
          for (let i = 0; i < 3; i += 1) await insertFingerprint(signupEmailHmac(PEPPER, `q${String(i)}@x.example`), signupIpHmac(PEPPER, quotaIp));
          return { body: application(), ip: quotaIp };
        },
      },
      {
        name: 'invite_invalid',
        mode: INVITE,
        email: null,
        arrange: () => Promise.resolve({ body: application({ inviteCode: 'UNKNOWN-INVITE' }), ip: freshIp() }),
      },
      { name: 'invite_missing', mode: INVITE, email: null, arrange: () => Promise.resolve({ body: application(), ip: freshIp() }) },
      {
        name: 'honeypot',
        mode: OPEN,
        email: null,
        arrange: () => Promise.resolve({ body: application({ website: 'http://spam.example' }), ip: freshIp() }),
      },
      { name: 'too_fast', mode: OPEN, email: null, arrange: () => Promise.resolve({ body: application({ elapsedMs: 800 }), ip: freshIp() }) },
      {
        name: 'no fill time at all',
        mode: OPEN,
        email: null,
        arrange: () => {
          const body = application();
          delete body['elapsedMs'];
          return Promise.resolve({ body, ip: freshIp() });
        },
      },
    ];

    it('every branch: status 202 and byte-identical body; only the email differs', async () => {
      const answers: Array<{ name: string; status: number; text: string }> = [];
      for (const branch of branches) {
        const { sender, sent } = capturingSender();
        const { body, ip } = await branch.arrange();
        const res = await postSignup(makeApp({ sender, config: branch.mode }), body, ip);
        answers.push({ name: branch.name, status: res.status, text: res.text });
        await settleBriefly();
        expect(sent.map((s) => s.template), branch.name).toEqual(branch.email === null ? [] : [branch.email]);
        // Only the accepted application leaves a pending row.
        expect(await pendingCount(String(body['email'])), branch.name).toBe(branch.name === 'ok' ? 1 : 0);
      }
      const reference = answers[0];
      for (const answer of answers) {
        expect({ status: answer.status, text: answer.text }, answer.name).toEqual({
          status: 202,
          text: reference?.text,
        });
      }
      expect(reference?.text).toBe('{"accepted":true}');
    });

    it('timing: every branch pays the bcrypt cost (fastest median ≥ 50 % of the slowest)', async () => {
      const medians: Record<string, number> = {};
      for (const branch of branches) {
        const app = makeApp({ config: branch.mode });
        const durations: number[] = [];
        for (let run = 0; run < 3; run += 1) {
          const { body, ip } = await branch.arrange();
          const started = performance.now();
          const res = await postSignup(app, body, ip);
          durations.push(performance.now() - started);
          expect(res.status).toBe(202);
        }
        durations.sort((a, b) => a - b);
        medians[branch.name] = durations[1] ?? 0;
      }
      const values = Object.values(medians);
      const slowest = Math.max(...values);
      const fastest = Math.min(...values);
      // A branch that skipped bcrypt (cost 12 ≈ hundreds of ms) would sit near 0.
      expect(fastest, JSON.stringify(medians)).toBeGreaterThan(50);
      expect(fastest / slowest, JSON.stringify(medians)).toBeGreaterThan(0.5);
    }, 120_000);
  });

  describe('explicit refusals (depend on the input, not on a person)', () => {
    it.each<[string, Record<string, unknown>]>([
      ['password shorter than 10', { password: 'kisa' }],
      ['not an email', { email: 'not-an-email' }],
      ['non-ASCII email', { email: 'çiğdem@lokanta.example' }],
      ['business name with a zero-width space', { tenantName: 'Pi​de' }],
      ['business name of 81 characters', { tenantName: 'a'.repeat(81) }],
      ['one consent only', { consents: [CONSENTS[0]] }],
    ])('%s → 400 VALIDATION_ERROR, nothing stored, no email', async (_case, overrides) => {
      const { sender, sent } = capturingSender();
      const body = application(overrides);
      const res = await postSignup(makeApp({ sender }), body);
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
      await settleBriefly();
      expect(sent).toEqual([]);
    });

    it('stale consent texts → 409 SIGNUP_CONSENT_STALE (ADR Amd 2026-12-03 b)', async () => {
      const stale = [{ ...CONSENTS[0], version: '2020-01-01' }, CONSENTS[1]];
      const res = await postSignup(makeApp(), application({ consents: stale }));
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ error: { code: 'SIGNUP_CONSENT_STALE' } });
    });

    it('disposable domain (and sub-domain) → 422 SIGNUP_EMAIL_DISPOSABLE (K1.4, K5.3)', async () => {
      const app = makeApp();
      for (const email of ['ali@mailinator.com', 'ali@eu.mailinator.com']) {
        const res = await postSignup(app, application({ email }));
        expect(res.status, email).toBe(422);
        expect(res.body).toMatchObject({ error: { code: 'SIGNUP_EMAIL_DISPOSABLE' } });
        expect(await pendingCount(email)).toBe(0);
      }
    });
  });

  describe('closed gate → the ordinary 404 (K9)', () => {
    async function expectNotFound(app: Express): Promise<void> {
      const apply = await postSignup(app, application());
      expect(apply.status).toBe(404);
      expect(apply.text).toContain('Cannot POST /signup');
      const verify = await request(app).post('/signup/verify').send({ token: 'A'.repeat(43) });
      expect(verify.status).toBe(404);
      expect(verify.text).toContain('Cannot POST /signup/verify');
    }

    it('flag off (default config)', async () => {
      await expectNotFound(makeApp({ config: { ...OPEN, enabled: false } }));
    });

    it('no signup pool', async () => {
      await expectNotFound(makeApp({ db: null }));
    });

    it('pepper unusable', async () => {
      await expectNotFound(makeApp({ config: { ...OPEN, pepper: null } }));
    });

    it('email sender disabled', async () => {
      await expectNotFound(makeApp({ sender: capturingSender({ enabled: false }).sender }));
    });

    it('legal register not current', async () => {
      await expectNotFound(makeApp({ legalCurrent: () => false }));
    });

    it('buildApp without any signup wiring (every existing caller)', async () => {
      const app = buildApp({
        pool: must('appPool'),
        db: must('appDb'),
        accessSecret: 'signup-route-test-access-secret-min-32-chars',
        agentSecret: 'signup-route-test-agent-secret-min-32-chars',
        tenantId: '00000000-0000-0000-0000-000000000001',
        webOrigin: 'http://localhost:5173',
      });
      await expectNotFound(app);
    });

    it('a closed gate does not apply the 8 KB limit (the body is not even read by the router)', async () => {
      const res = await postSignup(makeApp({ config: { ...OPEN, enabled: false } }), application({ tenantName: 'x'.repeat(20_000) }));
      expect(res.status).toBe(404);
    });

    it('Amd 2-1: the breaker trips on provider_auth → the next request is a 404', async () => {
      const ledger: EmailLedger = {
        findStatus: () => Promise.resolve(null),
        findDelivery: () => Promise.resolve(null),
        reserve: () => Promise.resolve({ kind: 'claimed', globalCountBefore: 0 }),
        markSent: () => Promise.resolve(),
        recordRetry: () => Promise.resolve(),
        summarizeSince: () => Promise.resolve([]),
        markUnsent: () => Promise.resolve(),
      };
      const quiet: EmailSenderLogger = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };
      const alarms: unknown[] = [];
      const sender = createEmailSender({
        provider: createFakeEmailProvider({
          respond: () => Promise.resolve({ ok: false, errorCode: 'provider_auth', permanent: false }),
        }),
        ledger,
        pepper: PEPPER,
        logger: quiet,
        captureError: (err) => alarms.push(err),
        limits: { retryDelaysMs: [] },
      });
      const app = makeApp({ sender });
      const first = await postSignup(app, application());
      expect(first.status).toBe(202);
      await waitFor(() => !sender.isEnabled, 'breaker to trip');
      await expectNotFound(app);
      expect(alarms).toHaveLength(1);
    });
  });

  it('body over 8 KB → 413 SIGNUP_BODY_TOO_LARGE (K5.1), nothing stored', async () => {
    const body = application({ tenantName: 'x'.repeat(9_000) });
    const res = await postSignup(makeApp(), body);
    expect(res.status).toBe(413);
    expect(res.body).toMatchObject({ error: { code: 'SIGNUP_BODY_TOO_LARGE' } });
    expect(await pendingCount(String(body['email']))).toBe(0);
  });

  describe('rate limits (K5.1) → 429 SIGNUP_RATE_LIMITED', () => {
    // Passes the bot checks, fails zod → a fast 400 the limiter still counts (no bcrypt).
    const invalid = { email: 'x', elapsedMs: 9_000 };

    it('per IP per hour', async () => {
      const app = makeApp({ limits: { ...NO_LIMITS, ipPerHour: 2 } });
      const ip = '198.51.100.50';
      expect((await postSignup(app, invalid, ip)).status).toBe(400);
      expect((await postSignup(app, invalid, ip)).status).toBe(400);
      const third = await postSignup(app, invalid, ip);
      expect(third.status).toBe(429);
      expect(third.body).toMatchObject({ error: { code: 'SIGNUP_RATE_LIMITED' } });
      expect((await postSignup(app, invalid, '198.51.100.51')).status).toBe(400);
    });

    it('per IP per day', async () => {
      const app = makeApp({ limits: { ...NO_LIMITS, ipPerDay: 1 } });
      expect((await postSignup(app, invalid, '198.51.100.60')).status).toBe(400);
      expect((await postSignup(app, invalid, '198.51.100.60')).status).toBe(429);
    });

    it('same canonical email from different IPs (sub-address and Gmail dots share a bucket)', async () => {
      const app = makeApp({ limits: { ...NO_LIMITS, emailPer24h: 2 } });
      expect((await postSignup(app, { email: 'Ali.Veli+1@gmail.com', elapsedMs: 9_000 })).status).toBe(400);
      expect((await postSignup(app, { email: 'aliveli+2@GMAIL.com', elapsedMs: 9_000 })).status).toBe(400);
      expect((await postSignup(app, { email: 'a.l.i.veli@gmail.com', elapsedMs: 9_000 })).status).toBe(429);
      expect((await postSignup(app, { email: 'baska@gmail.com', elapsedMs: 9_000 })).status).toBe(400);
    });

    it('verify per IP per hour', async () => {
      const app = makeApp({ limits: { ...NO_LIMITS, verifyIpPerHour: 1 } });
      const ip = '198.51.100.70';
      expect((await request(app).post('/signup/verify').set('X-Forwarded-For', ip).send({ token: 'x' })).status).toBe(400);
      expect((await request(app).post('/signup/verify').set('X-Forwarded-For', ip).send({ token: 'x' })).status).toBe(429);
    });

    it('global: 429 + ONE Sentry alarm per hour, logs carry the bucket only', async () => {
      const capture = vi.fn();
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
      const app = express();
      app.set('trust proxy', 1);
      app.use(
        '/signup',
        signupRouter({
          db: must('signupDb'),
          config: OPEN,
          emailSender: capturingSender().sender,
          legalRegister: { isLegalRegisterCurrent: () => true },
          limits: { ...NO_LIMITS, globalPerHour: 2 },
          captureError: capture,
        }),
      );
      app.use(errorHandler);
      expect((await postSignup(app, invalid)).status).toBe(400);
      expect((await postSignup(app, invalid)).status).toBe(400);
      expect((await postSignup(app, invalid)).status).toBe(429);
      expect((await postSignup(app, invalid)).status).toBe(429);
      expect(capture).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(warn.mock.calls)).toContain('"bucket":"global"');
      expect(JSON.stringify(warn.mock.calls)).not.toContain('203.0.113.');
    });
  });
});
