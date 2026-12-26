/**
 * ADR-065 PR-3 — `/platform/*` over HTTP through the whole app, the database as the
 * REAL role `app_platform` (mig 087). ADR test headings: "Kimlik ayrımı", "Köken",
 * "Giriş ve oturum". The functions themselves: `platform-schema.test.ts`.
 *
 * `verifyPassword` is counted (the real one runs), logs and alarms are captured.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import bcrypt from 'bcryptjs';
import type { Express } from 'express';
import type { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createKysely, createPool } from '@restoran-pos/db';
import type { EmailSendStatus } from '@restoran-pos/shared-types';
import { runPlatformOperatorCommand } from '../../scripts/platform-operator.js';
import { buildApp } from '../app';
import { signAccessToken } from '../auth/jwt';
import * as passwords from '../auth/password';
import { logger } from '../logger.js';
import { openSecret, sealSecret } from '../platform/secret-seal.js';
import type { PlatformRuntime } from '../platform/startup.js';
import { generateTotpSecret, hotp, matchTotp, totpStep } from '../platform/totp.js';
import type { PlatformRouterDeps } from '../routes/platform.js';
import { sha256Hex } from '../signup/digests.js';
import { createAppPlatformPool } from './helpers/appPlatformPool';
import { createAppTenantPool } from './helpers/appTenantPool';

vi.mock('../auth/password', async (importActual) => {
  const actual = await importActual<typeof passwords>();
  return { ...actual, verifyPassword: vi.fn(actual.verifyPassword), hashPassword: vi.fn(actual.hashPassword) };
});

const DB_URL = process.env['DATABASE_URL'];
const HOST = 'yonetim.example.test';
const ORIGIN = `https://${HOST}`;
const RESTAURANT = 'https://example.test';
const ACCESS_SECRET = 'test-secret-min-32-chars-please-be-long-enough';
const COOKIE = '__Host-platform_session';
const PASSWORD = 'Guclu-Sifre-2026';
const NO_LIMITS = { perMinute: 100_000, signInPer15Min: 100_000, setupPerHour: 100_000 };

describe.skipIf(DB_URL === undefined || DB_URL.length === 0)('ADR-065 PR-3 — platform identity over HTTP', () => {
  let pool: Pool;
  let platformPool: Pool;
  let appPool: Pool;
  let app: Express;
  let passwordHash = '';
  let mailStatus: EmailSendStatus = 'queued';
  const totpKey = randomBytes(32);
  const operatorIds: string[] = [];
  const tenantId = randomUUID();
  const adminId = randomUUID();
  const alarms: string[] = [];
  const mails: Array<{ template: string; to: string; tenantId: string | null }> = [];
  const logged: string[] = [];

  const emailSender = {
    isEnabled: true,
    send: (input: { template: string; to: string; tenantId: string | null }): Promise<EmailSendStatus> => {
      mails.push({ template: input.template, to: input.to, tenantId: input.tenantId });
      return Promise.resolve(mailStatus);
    },
    drain: () => Promise.resolve(),
  };

  function makeApp(over: Partial<PlatformRouterDeps> = {}, runtime: Partial<PlatformRuntime> = {}): Express {
    return buildApp({
      pool,
      db: createKysely(appPool),
      accessSecret: ACCESS_SECRET,
      agentSecret: 'test-agent-secret-min-32-chars-please-long',
      tenantId,
      webOrigin: RESTAURANT,
      emailSender,
      platform: {
        runtime: { origin: ORIGIN, host: HOST, totpKey, db: createKysely(platformPool), isOpen: () => true, ...runtime },
        limits: NO_LIMITS,
        captureError: (err) => alarms.push(err.message),
        ...over,
      },
    });
  }

  beforeAll(async () => {
    pool = createPool({ connectionString: DB_URL ?? '', max: 4 });
    platformPool = createAppPlatformPool(DB_URL ?? '');
    appPool = createAppTenantPool(DB_URL ?? '');
    passwordHash = await bcrypt.hash(PASSWORD, 10); // the lowest cost mig 087 accepts, for speed
    app = makeApp();
    await pool.query('INSERT INTO tenants (id, name, slug) VALUES ($1, $2, $2)', [tenantId, `pid-${tenantId.slice(0, 8)}`]);
    await pool.query("INSERT INTO tenant_subscriptions (tenant_id, status) VALUES ($1, 'complimentary')", [tenantId]);
    await pool.query(
      "INSERT INTO users (id, tenant_id, role, username, email, password_hash) VALUES ($1, $2, 'admin', 'admin', $3, $4)",
      [adminId, tenantId, `${adminId}@example.com`, passwordHash],
    );
    for (const level of ['debug', 'info', 'warn', 'error'] as const) {
      vi.spyOn(logger, level).mockImplementation((...args: unknown[]) =>
        // JSON drops what an Error says; the test must see it.
        void logged.push(JSON.stringify(args, (_key, value: unknown) => (value instanceof Error ? { text: String(value) } : value))),
      );
    }
  });

  beforeEach(async () => {
    alarms.length = 0;
    mails.length = 0;
    logged.length = 0;
    mailStatus = 'queued';
    vi.mocked(passwords.verifyPassword).mockClear();
    await pool.query('DELETE FROM platform_sign_in_failures');
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await pool.query('DELETE FROM platform_events WHERE operator_id = ANY($1::uuid[])', [operatorIds]);
    await pool.query('DELETE FROM platform_operators WHERE id = ANY($1::uuid[])', [operatorIds]);
    await pool.query('DELETE FROM platform_sign_in_failures');
    await pool.query('DELETE FROM audit_logs WHERE tenant_id = $1', [tenantId]);
    await pool.query('DELETE FROM users WHERE tenant_id = $1', [tenantId]);
    await pool.query('DELETE FROM tenants WHERE id = $1', [tenantId]);
    for (const p of [platformPool, appPool, pool]) await p.end();
  });

  // ── fixtures ─────────────────────────────────────────────────────────────

  interface Operator {
    id: string;
    handle: string;
    email: string;
    secret: Buffer;
  }
  async function enrolledOperator(): Promise<Operator> {
    const id = randomUUID();
    const handle = `op-${id.slice(0, 8)}`;
    const secret = generateTotpSecret();
    operatorIds.push(id);
    await pool.query(
      'INSERT INTO platform_operators (id, handle, email, password_hash, totp_secret_enc) VALUES ($1, $2, $3, $4, $5)',
      [id, handle, `${handle}@example.com`, passwordHash, sealSecret(totpKey, secret, { use: 'rest', operatorId: id })],
    );
    return { id, handle, email: `${handle}@example.com`, secret };
  }
  async function pendingOperator(): Promise<Omit<Operator, 'secret'> & { token: string }> {
    const handle = `op-${randomUUID().slice(0, 8)}`;
    const email = `${handle}@example.com`;
    const { token } = await runPlatformOperatorCommand(createKysely(pool), { mode: 'create', handle, email });
    const row = await pool.query<{ id: string }>('SELECT id FROM platform_operators WHERE handle = $1', [handle]);
    const id = row.rows[0]?.id ?? '';
    operatorIds.push(id);
    return { id, handle, email, token: token ?? '' };
  }
  const operatorRow = async (id: string): Promise<Record<string, unknown>> =>
    (await pool.query<Record<string, unknown>>('SELECT * FROM platform_operators WHERE id = $1', [id])).rows[0] ?? {};

  /** The code `offset` steps from now; a later one is still fresh after a sign-in. */
  const codeAt = (secret: Buffer, offset = 0): string => hotp(secret, totpStep(new Date()) + offset);
  /** Six digits that fit none of the accepted steps. */
  function wrongCode(secret: Buffer): string {
    const near = new Set([-2, -1, 0, 1, 2].map((o) => codeAt(secret, o)));
    for (let i = 0; ; i += 1) {
      const code = String(i).padStart(6, '0');
      if (!near.has(code)) return code;
    }
  }

  // ── requests as the page sends them ──────────────────────────────────────

  const post = (path: string, body: object, cookie?: string, target: Express = app): request.Test => {
    const r = request(target).post(`/platform${path}`).set({ Host: HOST, Origin: ORIGIN, 'Sec-Fetch-Site': 'same-origin' });
    return (cookie === undefined ? r : r.set('Cookie', cookie)).send(body);
  };
  const me = (cookie: string, target: Express = app): request.Test =>
    request(target).get('/platform/me').set({ Host: HOST, 'Sec-Fetch-Site': 'same-origin', Cookie: cookie });
  const signIn = (op: Operator, over: { email?: string; password?: string; code?: string } = {}, target?: Express): request.Test =>
    post('/sign-in', { email: op.email, password: PASSWORD, code: codeAt(op.secret), ...over }, undefined, target);
  const setCookie = (res: request.Response): string => String(res.headers['set-cookie'] ?? '');
  const cookieOf = (res: request.Response): string => setCookie(res).split(';')[0] ?? '';
  const code = (res: request.Response): unknown => (res.body as { error?: { code?: string } }).error?.code;

  // ── Köken ────────────────────────────────────────────────────────────────

  describe('origin (K4.2)', () => {
    let cookie = '';
    beforeAll(async () => {
      cookie = cookieOf(await signIn(await enrolledOperator()));
      expect((await me(cookie)).status).toBe(200);
    });

    it('a page of the restaurant, cookie attached: GET, POST and preflight refused, never a CORS header', async () => {
      const from = { Host: HOST, Origin: RESTAURANT, 'Sec-Fetch-Site': 'same-site', Cookie: cookie };
      const answers = [
        await request(app).get('/platform/me').set(from),
        await request(app).post('/platform/sign-out').set(from).send({}),
        await request(app).options('/platform/sign-out').set({ ...from, 'Access-Control-Request-Method': 'POST' }),
        await request(app).get('/platform/unknown').set({ ...from, Origin: ORIGIN, 'Sec-Fetch-Site': 'same-origin' }),
      ];
      expect(answers.map((r) => r.status)).toEqual([403, 403, 404, 404]);
      for (const r of answers) {
        expect(Object.keys(r.headers).filter((h) => h.startsWith('access-control-'))).toEqual([]);
        expect(r.headers['cache-control']).toBe('no-store');
      }
      expect((await me(cookie)).status).toBe(200); // the sign-out did nothing
      // The same origin IS allowed on the restaurant's own routes: the check above can fail.
      const own = await request(app).get('/health').set('Origin', RESTAURANT);
      expect(own.headers['access-control-allow-origin']).toBe(RESTAURANT);
    });

    it.each([
      ['no Sec-Fetch-Site', { Origin: ORIGIN }, 403],
      ['Sec-Fetch-Site: same-site', { Origin: ORIGIN, 'Sec-Fetch-Site': 'same-site' }, 403],
      ['no Origin on a write', { 'Sec-Fetch-Site': 'same-origin' }, 403],
      ['foreign Origin claiming same-origin', { Origin: RESTAURANT, 'Sec-Fetch-Site': 'same-origin' }, 403],
      ['wrong Host, right X-Forwarded-Host', { Host: 'example.test', 'X-Forwarded-Host': HOST, Origin: ORIGIN, 'Sec-Fetch-Site': 'same-origin' }, 404],
    ])('%s → refused', async (_name, headers, status) => {
      const res = await request(app).post('/platform/sign-out').set({ Host: HOST, Cookie: cookie, ...headers }).send({});
      expect(res.status).toBe(status);
      expect((await me(cookie)).status).toBe(200);
    });

    it('body: over 8 KB → 413, not JSON or broken JSON → 400', async () => {
      const big = await post('/sign-in', { email: 'x'.repeat(9_000), password: 'x', code: '123456' });
      expect([big.status, code(big)]).toEqual([413, 'PLATFORM_BODY_TOO_LARGE']);
      const headers = { Host: HOST, Origin: ORIGIN, 'Sec-Fetch-Site': 'same-origin' };
      for (const type of ['text/plain', 'application/json']) {
        const res = await request(app).post('/platform/sign-in').set({ ...headers, 'Content-Type': type }).send('{"email":');
        expect(res.status, type).toBe(400);
      }
    });

    it('closed (no runtime, or M8 not passed) → 404 for everything, body unread, no CORS header', async () => {
      for (const target of [makeApp({ runtime: null }), makeApp({}, { isOpen: () => false })]) {
        const answers = [await me(cookie, target), await post('/sign-in', { email: 'x'.repeat(9_000) }, undefined, target)];
        for (const r of answers) {
          expect(r.status).toBe(404); // the 413 of an open screen would mean the body was read
          expect(r.headers).not.toHaveProperty('access-control-allow-origin');
        }
      }
    });
  });

  // ── Kimlik ayrımı ────────────────────────────────────────────────────────

  describe('two kinds of session never meet', () => {
    const jwt = (): string => `Bearer ${signAccessToken({ sub: adminId, tenant_id: tenantId, role: 'admin' }, ACCESS_SECRET)}`;

    it('a restaurant admin JWT opens nothing here; it works on its own routes', async () => {
      const headers = { Host: HOST, Origin: ORIGIN, 'Sec-Fetch-Site': 'same-origin', Authorization: jwt() };
      expect(code(await request(app).get('/platform/me').set(headers))).toBe('PLATFORM_SESSION_INVALID');
      expect((await request(app).post('/platform/sign-out').set(headers).send({})).status).toBe(401);
      const asCookie = `${COOKIE}=${jwt().slice(7)}; refresh_token=${jwt().slice(7)}`;
      expect((await me(asCookie)).status).toBe(401);
      expect((await request(app).get('/users').set('Authorization', jwt())).status).toBe(200);
    });

    it('a platform session opens no restaurant route', async () => {
      const cookie = cookieOf(await signIn(await enrolledOperator()));
      const token = cookie.split('=')[1] ?? '';
      for (const path of ['/orders', '/users', '/reports/daily-close', '/subscription']) {
        const res = await request(app).get(path).set({ Cookie: cookie, Authorization: `Bearer ${token}` });
        expect(res.status, path).toBe(401);
      }
    });

    it('the restaurant user routes cannot make a platform account', async () => {
      const count = async (): Promise<unknown> => (await pool.query('SELECT count(*)::int AS n FROM platform_operators')).rows[0];
      const before = await count();
      const make = (role: string): request.Test =>
        request(app).post('/users').set('Authorization', jwt()).send({
          email: `${randomUUID()}@example.com`, name: `u-${randomUUID().slice(0, 8)}`, password: PASSWORD, role, currentPassword: PASSWORD,
        });
      expect((await make('platform_admin')).status).toBe(400);
      expect((await make('admin')).status).toBe(201);
      expect(await count()).toEqual(before);
    });
  });

  // ── Kurulum ──────────────────────────────────────────────────────────────

  describe('set-up (K1.3, K1.4)', () => {
    const start = async (token: string): Promise<{ status: number; sealedSecret: string; secret: Buffer; body: Record<string, string> }> => {
      const res = await post('/setup/start', { token });
      const body = res.body as Record<string, string>;
      const id = (await pool.query<{ id: string }>('SELECT id FROM platform_operators WHERE enroll_token_hash = $1', [sha256Hex(token)])).rows[0]?.id;
      const secret = openSecret(totpKey, body['sealedSecret'] ?? '', { use: 'setup', operatorId: id ?? '', tokenHash: sha256Hex(token) });
      return { status: res.status, sealedSecret: body['sealedSecret'] ?? '', secret: secret ?? Buffer.alloc(0), body };
    };
    const complete = (token: string, s: { sealedSecret: string; secret: Buffer }, over: object = {}): request.Test =>
      post('/setup/complete', { token, password: PASSWORD, code: codeAt(s.secret), sealedSecret: s.sealedSecret, ...over });

    it('a new secret per visit, a wrong first code writes nothing, then set-up, mail and sign-in', async () => {
      const op = await pendingOperator();
      const before = await operatorRow(op.id);
      const [first, s] = [await start(op.token), await start(op.token)];
      expect(s.status).toBe(200);
      expect(s.body['handle']).toBe(op.handle);
      expect(s.body['otpauthUri']).toContain(`secret=${s.body['secret'] ?? '?'}&`);
      expect(s.secret).not.toEqual(first.secret);

      const wrong = await complete(op.token, s, { code: wrongCode(s.secret) });
      expect([wrong.status, code(wrong)]).toEqual([400, 'PLATFORM_CODE_INVALID']);
      expect(await operatorRow(op.id)).toEqual(before);

      const used = codeAt(s.secret);
      expect((await complete(op.token, s, { code: used })).status).toBe(204);
      const row = await operatorRow(op.id);
      expect(row).toMatchObject({ enroll_token_hash: null });
      expect(await passwords.verifyPassword(PASSWORD, String(row['password_hash']))).toBe(true);
      expect(String(row['totp_secret_enc'])).not.toContain(s.sealedSecret);
      expect(openSecret(totpKey, String(row['totp_secret_enc']), { use: 'rest', operatorId: op.id })).toEqual(s.secret);
      await vi.waitFor(() => expect(mails).toEqual([{ template: 'platform.operatorEnrolled', to: op.email, tenantId: null }]));

      // Used link; the code of the set-up does not work again, the next one does.
      expect(code(await complete(op.token, s))).toBe('PLATFORM_LINK_INVALID');
      expect((await post('/setup/start', { token: op.token })).status).toBe(400);
      expect((await signIn({ ...op, secret: s.secret }, { code: used })).status).toBe(401);
      expect((await signIn({ ...op, secret: s.secret }, { code: codeAt(s.secret, 1) })).status).toBe(200);
    });

    it('the sealed secret of another account or another link → refused, nothing written', async () => {
      const [a, b] = [await pendingOperator(), await pendingOperator()];
      const [sa, before] = [await start(a.token), await operatorRow(b.id)];
      const foreign = await complete(b.token, sa);
      expect([foreign.status, code(foreign)]).toEqual([400, 'PLATFORM_SETUP_STALE']);
      expect(await operatorRow(b.id)).toEqual(before);
      // The same account after `reset`: the page opened with the old link is worthless.
      const { token } = await runPlatformOperatorCommand(createKysely(pool), { mode: 'reset', handle: a.handle });
      expect(code(await complete(token ?? '', sa))).toBe('PLATFORM_SETUP_STALE');
      expect(code(await complete(a.token, sa))).toBe('PLATFORM_LINK_INVALID');
    });

    it('expired after 30 minutes; an unknown token looks the same', async () => {
      const op = await pendingOperator();
      const s = await start(op.token);
      const { rows } = await pool.query<{ left: number }>(
        'SELECT extract(epoch FROM enroll_expires_at - now())::int AS left FROM platform_operators WHERE id = $1',
        [op.id],
      );
      expect(rows[0]?.left).toBeGreaterThan(29 * 60);
      expect(rows[0]?.left).toBeLessThanOrEqual(30 * 60);
      await pool.query("UPDATE platform_operators SET enroll_expires_at = now() - interval '1 second' WHERE id = $1", [op.id]);
      const answers = [
        await complete(op.token, s),
        await post('/setup/start', { token: op.token }),
        await post('/setup/start', { token: randomBytes(32).toString('base64url') }),
      ];
      for (const r of answers) expect([r.status, code(r)]).toEqual([400, 'PLATFORM_LINK_INVALID']);
    });

    it('the connection is cut while the password is hashed → the account is set up AND the mail goes out', async () => {
      const op = await pendingOperator();
      const s = await start(op.token);
      const body = JSON.stringify({ token: op.token, password: PASSWORD, code: codeAt(s.secret), sealedSecret: s.sealedSecret });
      const server = createServer(app);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const socket = connect((server.address() as AddressInfo).port, '127.0.0.1');
      socket.on('error', () => undefined);
      const gone = new Promise<void>((resolve) => server.once('connection', (s2) => s2.once('close', () => resolve())));
      const { hashPassword } = await vi.importActual<typeof passwords>('../auth/password');
      vi.mocked(passwords.hashPassword).mockImplementationOnce(async (plain) => {
        socket.destroy();
        await gone; // the server has seen it before the work goes on
        return hashPassword(plain);
      });
      socket.write(
        `POST /platform/setup/complete HTTP/1.1\r\nHost: ${HOST}\r\nOrigin: ${ORIGIN}\r\nSec-Fetch-Site: same-origin\r\n` +
          `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
      );
      try {
        await vi.waitFor(async () => expect((await operatorRow(op.id))['password_hash']).not.toBeNull(), { timeout: 5000 });
        await vi.waitFor(() => expect(mails).toEqual([{ template: 'platform.operatorEnrolled', to: op.email, tenantId: null }]));
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    });

    it('a sender that throws → set-up stands, alarm', async () => {
      const send = vi.spyOn(emailSender, 'send').mockRejectedValueOnce(new Error('boom'));
      const op = await pendingOperator();
      expect((await complete(op.token, await start(op.token))).status).toBe(204);
      await vi.waitFor(() => expect(alarms).toEqual([expect.stringContaining('Kurulum bildirimi gönderilemedi')]));
      send.mockRestore();
    });

    it('the notice cannot go out → set-up stands, alarm; also when it was queued but never delivered', async () => {
      for (const [status, isMailSent] of [
        ['disabled', undefined],
        ['queued', () => Promise.resolve(false)],
      ] as const) {
        alarms.length = 0;
        mailStatus = status;
        const target = makeApp({ noticeCheckMs: 10, ...(isMailSent !== undefined ? { isMailSent } : {}) });
        const op = await pendingOperator();
        const s = await start(op.token);
        const res = await post('/setup/complete', { token: op.token, password: PASSWORD, code: codeAt(s.secret), sealedSecret: s.sealedSecret }, undefined, target);
        expect(res.status).toBe(204);
        await vi.waitFor(() => expect(alarms).toEqual([expect.stringContaining('Kurulum bildirimi gönderilemedi')]));
      }
    });
  });

  // ── Giriş ────────────────────────────────────────────────────────────────

  describe('sign-in (K1.4, K1.5, K8)', () => {
    it('cookie: __Host-, HttpOnly, Secure, SameSite=Strict, no Domain; the database keeps only the digest', async () => {
      const op = await enrolledOperator();
      const res = await signIn(op, { email: op.email.toUpperCase() });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ handle: op.handle, expiresAt: expect.any(String) });
      const cookie = setCookie(res);
      expect(cookie).toMatch(new RegExp(`^${COOKIE}=[A-Za-z0-9_-]{43};`));
      for (const part of ['Path=/;', 'HttpOnly', 'Secure', 'SameSite=Strict']) expect(cookie).toContain(part);
      expect(cookie).not.toContain('Domain');
      const token = cookieOf(res).split('=')[1] ?? '';
      const { rows } = await pool.query('SELECT token_hash FROM platform_sessions WHERE operator_id = $1', [op.id]);
      expect(rows).toEqual([{ token_hash: sha256Hex(token) }]);
      expect(res.text).not.toContain(token);
    });

    it('unknown e-mail, wrong password, wrong code, locked: the same answer after one password check each', async () => {
      const op = await enrolledOperator();
      const locked = await enrolledOperator();
      await pool.query('UPDATE platform_operators SET code_fail_count = 5, code_fail_since = now() WHERE id = $1', [locked.id]);
      const texts: string[] = [];
      for (const attempt of [
        () => signIn(op, { email: 'nobody@example.com' }),
        () => signIn(op, { password: 'Baska-Sifre-2026' }),
        () => signIn(op, { code: wrongCode(op.secret) }),
        () => signIn(locked),
      ]) {
        vi.mocked(passwords.verifyPassword).mockClear();
        const res = await attempt();
        expect(res.status).toBe(401);
        expect(setCookie(res)).toBe('');
        expect(passwords.verifyPassword).toHaveBeenCalledTimes(1);
        texts.push(res.text);
      }
      expect(new Set(texts).size).toBe(1);
      expect(code({ body: JSON.parse(texts[0] ?? '{}') as unknown } as request.Response)).toBe('PLATFORM_INVALID_CREDENTIALS');
    });

    it('what was typed into the e-mail field reaches no table, log line, alarm or answer', async () => {
      const typed = `Gizli-Sifrem-${randomUUID().slice(0, 8)}`;
      const op = await enrolledOperator();
      const answers = [
        await signIn(op, { email: typed }),
        await signIn(op, { email: `${typed}@example.com` }),
        await signIn(op, { email: typed, code: 'x' }),
        await signIn(op, { email: `${typed}\u0000` }),
        await signIn(op, { password: typed }),
      ];
      expect(answers.map((r) => r.status)).toEqual([401, 401, 400, 400, 401]);
      for (const table of ['platform_operators', 'platform_sessions', 'platform_events', 'platform_sign_in_failures', 'audit_logs', 'email_deliveries']) {
        const { rows } = await pool.query(`SELECT 1 FROM ${table} t WHERE t::text ILIKE $1`, [`%${typed}%`]);
        expect(rows, table).toEqual([]);
      }
      expect([...logged, ...alarms, ...answers.map((r) => r.text)].join('\n').toLowerCase()).not.toContain(typed.toLowerCase());
    });

    it('a database error leaves only its SQLSTATE behind', async () => {
      const typed = `Gizli-${randomUUID().slice(0, 8)}`;
      const down = createPool({ connectionString: DB_URL ?? '', max: 1 }); // superuser …
      const db = createKysely(down);
      await down.query('SET search_path TO pg_catalog; SET default_transaction_read_only TO on'); // … that cannot write
      const res = await signIn(await enrolledOperator(), { email: typed }, makeApp({}, { db }));
      await down.end();
      expect(res.status).toBe(500);
      expect(logged.join('\n')).toContain('PlatformDbError');
      expect(logged.join('\n') + res.text).not.toContain(typed);
    });

    it('the same code: refused after sign-out, and for the second of two simultaneous sign-ins', async () => {
      const op = await enrolledOperator();
      const once = codeAt(op.secret);
      const cookie = cookieOf(await signIn(op, { code: once }));
      const out = await post('/sign-out', {}, cookie);
      expect(out.status).toBe(204);
      expect(setCookie(out)).toMatch(new RegExp(`^${COOKIE}=; Max-Age=0;`));
      expect((await me(cookie)).status).toBe(401);
      expect((await signIn(op, { code: once })).status).toBe(401);

      const other = await enrolledOperator();
      const same = codeAt(other.secret);
      const both = await Promise.all([signIn(other, { code: same }), signIn(other, { code: same })]);
      expect(both.map((r) => r.status).sort()).toEqual([200, 401]);
    });

    it('20 simultaneous wrong codes → 5 are compared; then even the right code is refused, one alarm', async () => {
      const op = await enrolledOperator();
      const compareCode = vi.fn(matchTotp);
      const target = makeApp({ compareCode });
      const bad = wrongCode(op.secret);
      const statuses = (await Promise.all(Array.from({ length: 20 }, () => signIn(op, { code: bad }, target)))).map((r) => r.status);
      expect(statuses).toEqual(Array.from({ length: 20 }, () => 401));
      expect(compareCode).toHaveBeenCalledTimes(5);
      expect((await signIn(op, {}, target)).status).toBe(401);
      expect(compareCode).toHaveBeenCalledTimes(5);
      expect(alarms.filter((a) => a.includes('5 yanlış kod'))).toHaveLength(1);

      await pool.query("UPDATE platform_operators SET code_fail_since = now() - interval '16 minutes' WHERE id = $1", [op.id]);
      expect((await signIn(op, {}, target)).status).toBe(200);
    });

    it('the attempt is committed BEFORE the comparison: a crash there does not give it back', async () => {
      const op = await enrolledOperator();
      const target = makeApp({
        compareCode: () => {
          throw new Error('boom');
        },
      });
      expect((await signIn(op, {}, target)).status).toBe(500);
      expect(await operatorRow(op.id)).toMatchObject({ code_fail_count: 1 });
    });

    it('50 wrong passwords: the account stays open, one alarm for the hour', async () => {
      const op = await enrolledOperator();
      for (let i = 0; i < 5; i += 1) {
        await Promise.all(Array.from({ length: 10 }, () => signIn(op, { password: 'Baska-Sifre-2026' })));
      }
      expect((await signIn(op)).status).toBe(200);
      expect(alarms).toEqual([expect.stringContaining('Bir saatte 10')]);
    });

    it('nine failures raise no hourly alarm, the tenth does', async () => {
      const target = makeApp();
      const op = await enrolledOperator();
      for (let i = 0; i < 9; i += 1) await signIn(op, { password: 'Baska-Sifre-2026' }, target);
      expect(alarms).toEqual([]);
      await signIn(op, { password: 'Baska-Sifre-2026' }, target);
      expect(alarms).toHaveLength(1);
    });

    it('per IP: 5 failures in 15 minutes, the sixth is 429 whatever it carries; successes are not counted', async () => {
      const target = makeApp({ limits: { ...NO_LIMITS, signInPer15Min: 5 } });
      const op = await enrolledOperator();
      expect((await signIn(op, {}, target)).status).toBe(200);
      for (let i = 0; i < 5; i += 1) expect((await signIn(op, { password: 'yanlis' }, target)).status).toBe(401);
      const sixth = await signIn(op, { code: codeAt(op.secret, 1) }, target);
      expect([sixth.status, code(sixth)]).toEqual([429, 'PLATFORM_RATE_LIMITED']);
    });

    it('per IP: one IPv6 /64 is one client, another /64 is not', async () => {
      const target = makeApp({ limits: { ...NO_LIMITS, signInPer15Min: 2 } });
      const op = await enrolledOperator();
      const from = async (ip: string): Promise<number> =>
        (await signIn(op, { password: 'yanlis' }, target).set('X-Forwarded-For', ip)).status;
      expect(await from('2001:db8:1:2::1')).toBe(401);
      expect(await from('2001:db8:1:2:aaaa:bbbb:cccc:dddd')).toBe(401);
      expect(await from('2001:db8:1:2:ffff::9')).toBe(429);
      expect(await from('2001:db8:1:3::1')).toBe(401);
    });
  });

  // ── Oturum ───────────────────────────────────────────────────────────────

  describe('session (K2)', () => {
    const age = (op: Operator, column: 'last_seen_at' | 'created_at', minutes: number): Promise<unknown> =>
      pool.query(
        column === 'last_seen_at'
          ? 'UPDATE platform_sessions SET last_seen_at = now() - make_interval(mins => $2) WHERE operator_id = $1'
          : `UPDATE platform_sessions SET created_at = now() - make_interval(mins => $2),
                                          expires_at = now() - make_interval(mins => $2) + interval '8 hours' WHERE operator_id = $1`,
        [op.id, minutes],
      );

    it('ends after 30 idle minutes and 8 hours after sign-in, even in use', async () => {
      const op = await enrolledOperator();
      const cookie = cookieOf(await signIn(op));
      await age(op, 'last_seen_at', 29);
      expect((await me(cookie)).status).toBe(200);
      await age(op, 'last_seen_at', 31);
      const idle = await me(cookie);
      expect([idle.status, code(idle)]).toEqual([401, 'PLATFORM_SESSION_INVALID']);
      expect(setCookie(idle)).toContain(`${COOKIE}=;`);
      await age(op, 'last_seen_at', 0);
      await age(op, 'created_at', 8 * 60 - 1);
      expect((await me(cookie)).status).toBe(200);
      await age(op, 'created_at', 8 * 60 + 1);
      expect((await me(cookie)).status).toBe(401);
    });

    it('a sign-in still running while the account is reset and set up again gets no session', async () => {
      const op = await enrolledOperator();
      const resetting = await pool.connect();
      try {
        await resetting.query('BEGIN');
        const pid = (await resetting.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid;
        // The old password was already checked when the new credentials arrive.
        await resetting.query('SELECT 1 FROM platform_operators WHERE id = $1 FOR UPDATE', [op.id]);
        const pending = signIn(op).then((r) => r);
        await vi.waitFor(async () => {
          const blocked = await pool.query('SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [pid]);
          expect(blocked.rowCount).toBe(1);
        });
        await resetting.query('UPDATE platform_operators SET password_hash = $2, totp_secret_enc = $3 WHERE id = $1', [
          op.id,
          await bcrypt.hash('another password', 10),
          sealSecret(totpKey, generateTotpSecret(), { use: 'rest', operatorId: op.id }),
        ]);
        await resetting.query('COMMIT');
        const res = await pending;
        expect([res.status, code(res), setCookie(res)]).toEqual([401, 'PLATFORM_INVALID_CREDENTIALS', '']);
        const open = await pool.query('SELECT 1 FROM platform_sessions WHERE operator_id = $1', [op.id]);
        expect(open.rowCount).toBe(0);
      } finally {
        await resetting.query('ROLLBACK');
        resetting.release();
      }
    });

    it('`reset` and `disable` act at once: session, password and code are dead before the new link is used', async () => {
      for (const mode of ['reset', 'disable'] as const) {
        const op = await enrolledOperator();
        const cookie = cookieOf(await signIn(op));
        expect((await me(cookie)).status).toBe(200);
        await runPlatformOperatorCommand(createKysely(pool), { mode, handle: op.handle });
        expect((await me(cookie)).status, mode).toBe(401);
        expect((await signIn(op, { code: codeAt(op.secret, 1) })).status, mode).toBe(401);
      }
    });
  });
});
