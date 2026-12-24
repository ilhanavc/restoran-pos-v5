import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createKysely, createPool, type DB } from '@restoran-pos/db';
import type { EmailSendStatus, UserRole } from '@restoran-pos/shared-types';
import { sql, type Kysely } from 'kysely';
import type { Pool } from 'pg';
import type { Express } from 'express';
import { buildApp } from '../app';
import { hashPassword } from '../auth/password';
import { purgeLoginChallenges, purgeTrustedDevices } from '../cron/ttl-cleanup';
import type { EmailSender } from '../email/email-sender';
import { createAppTenantPool } from './helpers/appTenantPool';

/**
 * ADR-062 — two-step sign-in and the own-password rule (K5), over HTTP with the
 * `app_tenant` role (force-RLS active) and a sender that records what it is given.
 */
const DB_URL = process.env['DATABASE_URL'];
const OWN = 'a'.repeat(12);
const OTHER = 'b'.repeat(12);
const TENANT_A = randomUUID();
const TENANT_B = randomUUID();
const SLUG_A = `ts-a-${randomUUID().slice(0, 8)}`;
const SLUG_B = `ts-b-${randomUUID().slice(0, 8)}`;

interface Mail {
  template: string;
  to: string;
  vars: Record<string, string>;
}
const mails: Mail[] = [];
let sendStatus: EmailSendStatus = 'queued';
const sender: EmailSender & { isEnabled: boolean } = {
  isEnabled: true,
  send: (input) => {
    mails.push({ template: input.template, to: input.to, vars: input.vars as Record<string, string> });
    return Promise.resolve(sendStatus);
  },
  drain: () => Promise.resolve(),
};

const sha256 = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');
/** A well-formed code that is certainly not the mailed one. */
const wrongOf = (code: string): string => (code === '000000' ? '000001' : '000000');

describe.skipIf(DB_URL === undefined)('ADR-062 two-step sign-in', () => {
  let pool: Pool;
  let db: Kysely<DB>;
  let appPool: Pool;
  let appDb: Kysely<DB>;
  let app: Express;
  let ownHash: string;

  const ip = (): string => `10.${[0, 0, 0].map(() => Math.floor(Math.random() * 254) + 1).join('.')}`;
  const post = (path: string, body: object, cookie?: string) => {
    const req = request(app).post(path).set('X-Forwarded-For', ip());
    return (cookie === undefined ? req : req.set('Cookie', cookie)).send(body);
  };
  const addUser = async (role: UserRole = 'admin', twoStep = false, tenantId = TENANT_A) => {
    const id = randomUUID();
    const email = `u-${id}@example.com`;
    await db
      .insertInto('users')
      .values({
        id,
        tenant_id: tenantId,
        email,
        username: `u-${id.slice(0, 13)}`,
        password_hash: ownHash,
        role,
        two_step_enabled_at: twoStep ? new Date() : null,
      })
      .execute();
    return { id, email };
  };
  const login = (email: string, password = OWN, cookie?: string, tenantSlug = SLUG_A) =>
    post('/auth/login', { email, password, tenantSlug }, cookie);
  const session = async (role: UserRole = 'admin', tenantId = TENANT_A, slug = SLUG_A) => {
    const user = await addUser(role, false, tenantId);
    const res = await login(user.email, OWN, undefined, slug);
    expect(res.status).toBe(200);
    return { ...user, token: res.body.accessToken as string };
  };
  /** Right password of a two-step user → the challenge and the mailed code. */
  const begin = async (email: string): Promise<{ challenge: string; code: string }> => {
    mails.length = 0;
    const res = await login(email);
    expect([res.status, res.body.error?.code]).toEqual([403, 'AUTH_CODE_REQUIRED']);
    return { challenge: res.body.error.details.challenge as string, code: mails[0]?.vars['code'] ?? '' };
  };
  const as = (token: string, method: 'post' | 'patch' | 'delete', path: string, body: object = {}) =>
    request(app)[method](path).set('Authorization', `Bearer ${token}`).set('X-Forwarded-For', ip()).send(body);
  const deviceCookie = (res: request.Response): string | undefined =>
    (res.headers['set-cookie'] as unknown as string[] | undefined)?.find((c) => c.startsWith('pos_td_'));
  const userRow = (id: string) => db.selectFrom('users').selectAll().where('id', '=', id).executeTakeFirst();
  const events = async (entityId: string): Promise<string[]> =>
    (await db.selectFrom('audit_logs').select('event_type').where('entity_id', '=', entityId).orderBy('created_at').execute())
      .map((r) => r.event_type);

  beforeAll(async () => {
    pool = createPool({ connectionString: DB_URL as string });
    db = createKysely(pool);
    appPool = createAppTenantPool(DB_URL as string);
    appDb = createKysely(appPool);
    ownHash = await hashPassword(OWN);
    for (const [id, slug] of [[TENANT_A, SLUG_A], [TENANT_B, SLUG_B]] as const) {
      await db.insertInto('tenants').values({ id, name: 'Pide', slug }).execute();
      await db.insertInto('tenant_settings').values({ tenant_id: id, timezone: 'Europe/Istanbul' }).execute();
    }
    app = buildApp({
      pool,
      db: appDb,
      accessSecret: 'test-secret-min-32-chars-please-be-long-enough',
      agentSecret: 'test-agent-secret-min-32-chars-please-long',
      tenantId: TENANT_A,
      webOrigin: 'http://localhost:5173',
      emailSender: sender,
    });
  });

  afterAll(async () => {
    for (const id of [TENANT_A, TENANT_B]) {
      await db.deleteFrom('audit_logs').where('tenant_id', '=', id).execute();
      await db.deleteFrom('users').where('tenant_id', '=', id).execute();
      await db.deleteFrom('tenant_settings').where('tenant_id', '=', id).execute();
      await db.deleteFrom('tenants').where('id', '=', id).execute();
    }
    await appPool.end();
    await pool.end();
  });

  beforeEach(() => {
    mails.length = 0;
    sender.isEnabled = true;
    sendStatus = 'queued';
  });

  describe('sign-in', () => {
    it('without the setting nothing changes: one step, no mail', async () => {
      const user = await addUser('admin');
      const res = await login(user.email);
      expect(res.status).toBe(200);
      expect(res.body.user.twoStepEnabled).toBe(false);
      expect(mails).toEqual([]);
    });

    it('with it: no session before the code, a full one after; the code works once', async () => {
      const user = await addUser('admin', true);
      const first = await login(user.email);
      expect(first.status).toBe(403);
      expect(first.body.accessToken).toBeUndefined();
      expect(first.headers['set-cookie']).toBeUndefined();
      expect(mails).toHaveLength(1);
      expect(mails[0]).toMatchObject({ template: 'login.code', to: user.email });
      const challenge = first.body.error.details.challenge as string;
      const code = mails[0]?.vars['code'] ?? '';
      expect(code).toMatch(/^\d{6}$/);

      const res = await post('/auth/login/code', { challenge, code: `${code.slice(0, 3)} ${code.slice(3)}` });
      expect(res.status).toBe(200);
      expect(res.body.user).toMatchObject({ id: user.id, twoStepEnabled: true });
      expect(deviceCookie(res)).toBeUndefined();
      const again = await post('/auth/login/code', { challenge, code });
      expect([again.status, again.body.error.code]).toEqual([400, 'LOGIN_CHALLENGE_EXPIRED']);
    });

    it('a wrong password never mails a code and never says that two steps are on', async () => {
      const user = await addUser('admin', true);
      const res = await login(user.email, OTHER);
      expect([res.status, res.body.error.code]).toEqual([401, 'AUTH_INVALID_CREDENTIALS']);
      expect(mails).toEqual([]);
    });

    it('the database holds neither the code nor a digest of the code alone', async () => {
      const user = await addUser('admin', true);
      const { challenge, code } = await begin(user.email);
      const row = await db.selectFrom('login_challenges').selectAll().where('user_id', '=', user.id).executeTakeFirstOrThrow();
      expect(row.challenge_hash).toBe(sha256(challenge));
      expect(row.code_hash).toBe(sha256(`${challenge}:${code}`));
      expect(row.code_hash).not.toBe(sha256(code));
    });

    it('five wrong tries kill the code, also when they arrive together', async () => {
      const user = await addUser('admin', true);
      const { challenge, code } = await begin(user.email);
      const tries = await Promise.all(
        Array.from({ length: 8 }, () => post('/auth/login/code', { challenge, code: wrongOf(code) })),
      );
      const codes = tries.map((r) => r.body.error.code as string);
      expect(codes.filter((c) => c === 'LOGIN_CODE_INVALID')).toHaveLength(5);
      expect(codes.filter((c) => c === 'LOGIN_CHALLENGE_EXPIRED')).toHaveLength(3);
      expect((await post('/auth/login/code', { challenge, code })).status).toBe(400);
      // A new code would revive it with five fresh tries.
      const resend = await post('/auth/login/code/resend', { challenge });
      expect([resend.status, resend.body.error?.code]).toEqual([400, 'LOGIN_CHALLENGE_EXPIRED']);
    });

    it('two simultaneous right codes open one session', async () => {
      const user = await addUser('admin', true);
      const body = await begin(user.email);
      const results = await Promise.all([post('/auth/login/code', body), post('/auth/login/code', body)]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
    });

    it('expired, foreign-tenant, tampered and junk challenges are refused', async () => {
      const user = await addUser('admin', true);
      const { challenge, code } = await begin(user.email);
      const foreign = challenge.replace(TENANT_A.replaceAll('-', ''), TENANT_B.replaceAll('-', ''));
      for (const bad of [foreign, challenge.replace(/^lc1/, 'pr1'), `${challenge.slice(0, -1)}!`, 'cop']) {
        const res = await post('/auth/login/code', { challenge: bad, code });
        expect([res.status, res.body.error.code]).toEqual([400, 'LOGIN_CHALLENGE_EXPIRED']);
      }
      await sql`UPDATE login_challenges SET expires_at = now() - interval '1 second' WHERE user_id = ${user.id}`.execute(db);
      expect((await post('/auth/login/code', { challenge, code })).status).toBe(400);
    });

    it('resend: a new code twice, the old one stops working, then no more', async () => {
      const user = await addUser('admin', true);
      const { challenge, code } = await begin(user.email);
      expect((await post('/auth/login/code/resend', { challenge })).status).toBe(202);
      const second = mails[1]?.vars['code'] ?? '';
      if (second !== code) {
        expect((await post('/auth/login/code', { challenge, code })).body.error.code).toBe('LOGIN_CODE_INVALID');
      }
      expect((await post('/auth/login/code/resend', { challenge })).status).toBe(202);
      const third = await post('/auth/login/code/resend', { challenge });
      expect([third.status, third.body.error.code]).toEqual([400, 'LOGIN_CHALLENGE_EXPIRED']);
      expect((await post('/auth/login/code', { challenge, code: mails[2]?.vars['code'] })).status).toBe(200);
    });

    it('at most 5 codes an hour per user, resends included; right passwords do not use up the guess limit', async () => {
      const user = await addUser('admin', true);
      const { challenge } = await begin(user.email);
      await post('/auth/login/code/resend', { challenge });
      await post('/auth/login/code/resend', { challenge });
      const from = ip();
      const again = () =>
        request(app).post('/auth/login').set('X-Forwarded-For', from).send({ email: user.email, password: OWN, tenantSlug: SLUG_A });
      const statuses: number[] = [];
      for (let i = 0; i < 7; i += 1) statuses.push((await again()).status);
      // Two more codes fit, then "too many codes" from OUR limit — never the strict login bucket (5).
      expect(statuses).toEqual([403, 403, 429, 429, 429, 429, 429]);
      expect((await again()).body.error.code).toBe('LOGIN_CODE_RATE_LIMITED');
      expect(mails).toHaveLength(5);
    });

    it('changing the password lets the owner in again after a thief used up the codes', async () => {
      const user = await addUser('admin', true);
      for (let i = 0; i < 5; i += 1) await begin(user.email);
      expect((await login(user.email)).status).toBe(429);
      const second = await session();
      const reset = await as(second.token, 'patch', `/users/${user.id}/password`, { newPassword: OTHER, currentPassword: OWN });
      expect(reset.status).toBe(200);
      expect((await login(user.email, OTHER)).body.error.code).toBe('AUTH_CODE_REQUIRED');
    });

    it('no mail, no way in (K3): sender off or refusing → 503, never the password alone', async () => {
      const user = await addUser('admin', true);
      sendStatus = 'rate_limited';
      const limited = await login(user.email);
      expect([limited.status, limited.body.error.code]).toEqual([429, 'LOGIN_CODE_RATE_LIMITED']);
      sendStatus = 'disabled';
      const refused = await login(user.email);
      expect([refused.status, refused.body.error.code]).toEqual([503, 'EMAIL_UNAVAILABLE']);
      sender.isEnabled = false;
      expect((await login(user.email)).status).toBe(503);
      expect(await db.selectFrom('login_challenges').select('id').where('user_id', '=', user.id).execute()).toEqual([]);
    });
  });

  describe('trusted device (K2.5)', () => {
    const trust = async (email: string): Promise<string> => {
      const res = await post('/auth/login/code', { ...(await begin(email)), trustDevice: true });
      const cookie = deviceCookie(res);
      expect(cookie).toMatch(/HttpOnly/);
      expect(cookie).toMatch(/SameSite=Strict/);
      return cookie?.split(';')[0] ?? '';
    };

    it('skips the code on that device only, for that user only, and still asks the password', async () => {
      const user = await addUser('admin', true);
      const other = await addUser('admin', true);
      const cookie = await trust(user.email);
      mails.length = 0;
      expect((await login(user.email, OWN, cookie)).status).toBe(200);
      expect(mails).toEqual([]);
      expect((await login(user.email, OTHER, cookie)).status).toBe(401);
      expect((await login(user.email)).status).toBe(403);
      // The same token under the other user's cookie name.
      const stolen = cookie.replace(/^pos_td_[^=]+/, `pos_td_${other.id.slice(0, 8)}`);
      expect((await login(other.email, OWN, stolen)).status).toBe(403);
    });

    it('ends after 30 days, and at once with a password change', async () => {
      const user = await addUser('admin', true);
      const cookie = await trust(user.email);
      const row = await sql<{ days: number }>`
        SELECT round(extract(epoch FROM expires_at - now()) / 86400)::int AS days FROM trusted_devices WHERE user_id = ${user.id}`.execute(db);
      expect(row.rows).toEqual([{ days: 30 }]);
      const signedIn = await login(user.email, OWN, cookie);
      const changed = await as(signedIn.body.accessToken, 'patch', `/users/${user.id}/password`, {
        currentPassword: OWN,
        newPassword: OTHER,
      });
      expect(changed.status).toBe(200);
      expect((await login(user.email, OTHER, cookie)).status).toBe(403);
    });

    it('the mobile app gets the session in the body and no device row', async () => {
      const user = await addUser('admin', true);
      const body = { ...(await begin(user.email)), trustDevice: true };
      const res = await request(app).post('/auth/login/code').set('X-Client', 'mobile').set('X-Forwarded-For', ip()).send(body);
      expect(res.status).toBe(200);
      expect(typeof res.body.refreshToken).toBe('string');
      expect(await db.selectFrom('trusted_devices').select('id').where('user_id', '=', user.id).execute()).toEqual([]);
    });
  });

  it('a password reset keeps the setting but voids devices and codes on their way', async () => {
    const user = await addUser('admin', true);
    const pending = await begin(user.email);
    mails.length = 0;
    await post('/auth/password-reset/request', { email: user.email, tenantSlug: SLUG_A });
    let token: string | undefined;
    for (let i = 0; i < 100 && token === undefined; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
      const stored = await db.selectFrom('account_link_tokens').select('id').where('user_id', '=', user.id).executeTakeFirst();
      if (stored !== undefined) token = mails.find((m) => m.template === 'password.reset')?.vars['token'];
    }
    expect((await post('/auth/password-reset/confirm', { token, newPassword: OTHER })).status).toBe(200);
    expect((await post('/auth/login/code', pending)).status).toBe(400);
    expect((await login(user.email, OTHER)).body.error.code).toBe('AUTH_CODE_REQUIRED');
  });

  describe('switching on and off (K1)', () => {
    it('on: needs the mailed code; writes the audit row; staff cannot', async () => {
      const admin = await session();
      const res = await as(admin.token, 'post', '/users/me/two-step/request');
      expect(res.status).toBe(202);
      const { challenge } = res.body as { challenge: string };
      const code = mails[0]?.vars['code'] ?? '';
      const enable = (body: object) => as(admin.token, 'post', '/users/me/two-step/enable', body);
      expect((await enable({ challenge, code: wrongOf(code) })).body.error.code).toBe('LOGIN_CODE_INVALID');
      // An "enable" code opens no session.
      expect((await post('/auth/login/code', { challenge, code })).status).toBe(400);
      expect((await enable({ challenge, code })).status).toBe(200);
      expect((await userRow(admin.id))?.two_step_enabled_at).not.toBeNull();
      expect(await events(admin.id)).toEqual(['user.two_step_enabled']);
      const waiter = await session('waiter');
      expect((await as(waiter.token, 'post', '/users/me/two-step/request')).status).toBe(403);
    });

    it('another admin cannot redeem my code for me', async () => {
      const mine = await session();
      const other = await session();
      const { challenge } = (await as(mine.token, 'post', '/users/me/two-step/request')).body as { challenge: string };
      const res = await as(other.token, 'post', '/users/me/two-step/enable', { challenge, code: mails[0]?.vars['code'] });
      expect(res.status).toBe(400);
      expect((await userRow(mine.id))?.two_step_enabled_at).toBeNull();
      expect((await userRow(other.id))?.two_step_enabled_at).toBeNull();
    });

    it('off: always with the own password; the other person is told', async () => {
      const admin = await session();
      const target = await addUser('admin', true);
      const off = (body: object) => as(admin.token, 'post', `/users/${target.id}/two-step/disable`, body);
      expect((await off({})).status).toBe(400);
      expect((await off({ currentPassword: OTHER })).body.error.code).toBe('USER_CURRENT_PASSWORD_INVALID');
      expect((await off({ currentPassword: OWN })).status).toBe(200);
      for (let i = 0; i < 100 && mails.length < 1; i += 1) await new Promise((r) => setTimeout(r, 20));
      expect(mails).toMatchObject([{ template: 'account.twoStepOff', to: target.email }]);
      expect(await events(target.id)).toEqual(['user.two_step_disabled']);
      expect((await login(target.email)).status).toBe(200);
    });

    it('does not reach into another business', async () => {
      const admin = await session();
      const foreign = await addUser('admin', true, TENANT_B);
      const res = await as(admin.token, 'post', `/users/${foreign.id}/two-step/disable`, { currentPassword: OWN });
      expect(res.status).toBe(404);
      expect((await userRow(foreign.id))?.two_step_enabled_at).not.toBeNull();
    });
  });

  describe('own password for lasting power (K5)', () => {
    const REQUIRED = [403, 'USER_CURRENT_PASSWORD_REQUIRED'];
    const outcome = (res: request.Response) => [res.status, res.body.error?.code];

    it('creating, promoting, demoting, resetting and deleting an admin', async () => {
      const admin = await session();
      const waiter = await addUser('waiter');
      const second = await addUser('admin', true);
      const fresh = () => ({ email: `n-${randomUUID()}@example.com`, name: `n-${randomUUID().slice(0, 8)}`, password: OTHER, role: 'admin' });
      const actions = [
        (extra: object) => as(admin.token, 'post', '/users', { ...fresh(), ...extra }),
        (extra: object) => as(admin.token, 'patch', `/users/${waiter.id}`, { role: 'admin', ...extra }),
        (extra: object) => as(admin.token, 'patch', `/users/${second.id}/password`, { newPassword: OTHER, ...extra }),
        (extra: object) => as(admin.token, 'patch', `/users/${second.id}`, { role: 'waiter', ...extra }),
      ];
      for (const act of actions) {
        expect(outcome(await act({}))).toEqual(REQUIRED);
        expect((await act({ currentPassword: OWN })).status).toBeLessThan(300);
      }
      // Demoted: the setting went with the role (K1).
      expect(await userRow(second.id)).toMatchObject({ role: 'waiter', two_step_enabled_at: null });
      expect(outcome(await as(admin.token, 'delete', `/users/${waiter.id}`))).toEqual(REQUIRED);
      expect((await as(admin.token, 'delete', `/users/${waiter.id}`, { currentPassword: OWN })).status).toBe(204);
    });

    it('staff management, and an admin edit that keeps the role, ask nothing', async () => {
      const admin = await session();
      const waiter = await addUser('waiter');
      const second = await addUser('admin');
      expect((await as(admin.token, 'patch', `/users/${waiter.id}`, { role: 'cashier' })).status).toBe(200);
      expect((await as(admin.token, 'patch', `/users/${waiter.id}/password`, { newPassword: OTHER })).status).toBe(200);
      expect((await as(admin.token, 'patch', `/users/${second.id}`, { role: 'admin', name: `y-${second.id.slice(0, 8)}` })).status).toBe(200);
      expect((await as(admin.token, 'delete', `/users/${waiter.id}`)).status).toBe(204);
    });

    it('a demoted admin cannot use the old token to climb back', async () => {
      const demoted = await session();
      const waiter = await addUser('waiter');
      await db.updateTable('users').set({ role: 'waiter' }).where('id', '=', demoted.id).execute();
      for (const id of [demoted.id, waiter.id]) {
        const res = await as(demoted.token, 'patch', `/users/${id}`, { role: 'admin', currentPassword: OWN });
        expect(outcome(res)).toEqual([403, 'AUTH_FORBIDDEN']);
        expect((await userRow(id))?.role).toBe('waiter');
      }
    });

    it('a user promoted while the new password is being hashed is protected as well', async () => {
      const admin = await session();
      const target = await addUser('waiter');
      const pending = as(admin.token, 'patch', `/users/${target.id}/password`, { newPassword: OTHER }).then((res) => res);
      // Hold the row so that the handler's update has to wait for the promotion.
      await db.transaction().execute(async (trx) => {
        await trx.updateTable('users').set({ role: 'admin' }).where('id', '=', target.id).execute();
        await new Promise((r) => setTimeout(r, 1500));
      });
      expect(outcome(await pending)).toEqual(REQUIRED);
      expect((await userRow(target.id))?.password_hash).toBe(ownHash);
    });

    it('guesses through the password endpoint count too, whatever IP they come from', async () => {
      const admin = await session();
      const second = await addUser('admin');
      const guess = (id: string) =>
        as(admin.token, 'patch', `/users/${id}/password`, { newPassword: OTHER, currentPassword: OTHER });
      const statuses: number[] = [];
      for (const id of [second.id, admin.id, second.id, admin.id, second.id, second.id]) statuses.push((await guess(id)).status);
      expect(statuses).toEqual([403, 401, 403, 401, 403, 429]);
    });

    it('five wrong own passwords stop further guesses; the password never reaches the audit row', async () => {
      const admin = await session();
      const waiter = await addUser('waiter');
      const promote = (currentPassword: string) => as(admin.token, 'patch', `/users/${waiter.id}`, { role: 'admin', currentPassword });
      const statuses: number[] = [];
      for (let i = 0; i < 6; i += 1) statuses.push((await promote(OTHER)).status);
      expect(statuses).toEqual([403, 403, 403, 403, 403, 429]);
      const second = await session();
      expect((await as(second.token, 'patch', `/users/${waiter.id}`, { role: 'admin', currentPassword: OWN })).status).toBe(200);
      const row = await db.selectFrom('audit_logs').select('payload').where('entity_id', '=', waiter.id).executeTakeFirstOrThrow();
      expect(row.payload).toMatchObject({ changed_fields: ['role'] });
    });
  });

  it('nightly cleanup: attempts after 24 h, devices after their 30 days', async () => {
    const user = await addUser('admin', true);
    const hash = () => sha256(randomUUID());
    const challenge = (age: string) => sql`
      INSERT INTO login_challenges (tenant_id, user_id, purpose, challenge_hash, code_hash, expires_at, created_at)
      VALUES (${TENANT_A}, ${user.id}, 'login', ${hash()}, ${hash()}, now(), now() - ${age}::interval)`.execute(db);
    const device = (left: string) => sql`
      INSERT INTO trusted_devices (tenant_id, user_id, token_hash, expires_at)
      VALUES (${TENANT_A}, ${user.id}, ${hash()}, now() + ${left}::interval)`.execute(db);
    await challenge('25 hours');
    await challenge('23 hours');
    await device('-1 minute');
    await device('1 day');
    await purgeLoginChallenges({ pool, db });
    await purgeTrustedDevices({ pool, db });
    const left = async (table: 'login_challenges' | 'trusted_devices') =>
      (await db.selectFrom(table).select('id').where('user_id', '=', user.id).execute()).length;
    expect([await left('login_challenges'), await left('trusted_devices')]).toEqual([1, 1]);
  });
});
