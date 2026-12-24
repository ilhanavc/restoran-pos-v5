import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createKysely, createPool, type DB } from '@restoran-pos/db';
import type { EmailSendStatus, UserRole } from '@restoran-pos/shared-types';
import { sql, type Kysely } from 'kysely';
import type { Pool } from 'pg';
import type { Express } from 'express';
import { buildApp } from '../app';
import { hashPassword, verifyPassword } from '../auth/password';
import { purgeAccountLinkTokens } from '../cron/ttl-cleanup';
import type { EmailSender } from '../email/email-sender';
import { createAppTenantPool } from './helpers/appTenantPool';

/**
 * ADR-061 — password reset + confirmed admin email change, over HTTP with the
 * `app_tenant` role (force-RLS active) and a sender that records what it is given.
 */
const DB_URL = process.env['DATABASE_URL'];
const ACCESS_SECRET = 'test-secret-min-32-chars-please-be-long-enough';
const OLD_PASSWORD = 'eski-sifre-1234';
const NEW_PASSWORD = 'yeni-sifre-5678';
const TENANT_A = randomUUID();
const TENANT_B = randomUUID();
const SLUG_A = `al-a-${randomUUID().slice(0, 8)}`;
const SLUG_B = `al-b-${randomUUID().slice(0, 8)}`;

interface Mail {
  template: string;
  to: string;
  vars: Record<string, string>;
  tenantId: string | null;
}
const mails: Mail[] = [];
let sendStatus: EmailSendStatus = 'queued';
const sender: EmailSender & { isEnabled: boolean } = {
  isEnabled: true,
  send: (input) => {
    mails.push({ template: input.template, to: input.to, vars: input.vars as Record<string, string>, tenantId: input.tenantId });
    return Promise.resolve(sendStatus);
  },
  drain: () => Promise.resolve(),
};

const sha256 = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');

describe.skipIf(DB_URL === undefined)('ADR-061 account links', () => {
  let pool: Pool;
  let db: Kysely<DB>;
  let appPool: Pool;
  let appDb: Kysely<DB>;
  let app: Express;
  let limitedApp: Express;
  let oldHash: string;

  const makeApp = (accountLinkLimits?: Record<string, number>): Express =>
    buildApp({
      pool,
      db: appDb,
      accessSecret: ACCESS_SECRET,
      agentSecret: 'test-agent-secret-min-32-chars-please-long',
      tenantId: TENANT_A,
      webOrigin: 'http://localhost:5173',
      emailSender: sender,
      ...(accountLinkLimits !== undefined ? { accountLinkLimits } : {}),
    });

  /** Each test works on its own user, so nothing leaks between them. */
  const addUser = async (role: UserRole = 'waiter', tenantId = TENANT_A, email = `u-${randomUUID()}@example.com`) => {
    const id = randomUUID();
    await db
      .insertInto('users')
      .values({ id, tenant_id: tenantId, email, username: `u-${id.slice(0, 13)}`, password_hash: oldHash, role })
      .execute();
    return { id, email };
  };
  const ip = (): string => `10.${[0, 0, 0].map(() => Math.floor(Math.random() * 254) + 1).join('.')}`;
  const post = (path: string, body: object, target: Express = app, from = ip()) =>
    request(target).post(path).set('X-Forwarded-For', from).send(body);
  const login = (email: string, password: string, tenantSlug = SLUG_A) => post('/auth/login', { email, password, tenantSlug });
  /** The work happens after the 202 — wait for it, bounded. */
  const waitForMail = async (count = 1): Promise<void> => {
    for (let i = 0; i < 100 && mails.length < count; i += 1) await new Promise((r) => setTimeout(r, 20));
    expect(mails).toHaveLength(count);
  };
  /** The row is written right after the mail is accepted (mail first, row second). */
  const waitForRow = async (token: string): Promise<void> => {
    const stored = () =>
      db.selectFrom('account_link_tokens').select('id').where('token_hash', '=', sha256(token)).executeTakeFirst();
    for (let i = 0; i < 100 && (await stored()) === undefined; i += 1) await new Promise((r) => setTimeout(r, 20));
    expect(await stored()).toBeDefined();
  };
  const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 250));
  const requestToken = async (email: string, tenantSlug = SLUG_A): Promise<string> => {
    mails.length = 0;
    expect((await post('/auth/password-reset/request', { email, tenantSlug })).status).toBe(202);
    await waitForMail();
    const token = mails[0]?.vars['token'] ?? '';
    if (sendStatus === 'queued') await waitForRow(token);
    return token;
  };
  const linkCount = async (userId: string): Promise<number> =>
    (await db.selectFrom('account_link_tokens').select('id').where('user_id', '=', userId).execute()).length;
  const userRow = (id: string) => db.selectFrom('users').selectAll().where('id', '=', id).executeTakeFirstOrThrow();

  beforeAll(async () => {
    pool = createPool({ connectionString: DB_URL as string });
    db = createKysely(pool);
    appPool = createAppTenantPool(DB_URL as string);
    appDb = createKysely(appPool);
    oldHash = await hashPassword(OLD_PASSWORD);
    for (const [id, slug, name] of [[TENANT_A, SLUG_A, 'Pide A'], [TENANT_B, SLUG_B, 'Pide B']] as const) {
      await db.insertInto('tenants').values({ id, name, slug }).execute();
      await db.insertInto('tenant_settings').values({ tenant_id: id, timezone: 'Europe/Istanbul' }).execute();
    }
    app = makeApp({ requestIpPerHour: 1000, requestAccountPerHour: 1000, requestAccountPerDay: 1000, confirmIpPerHour: 1000 });
    limitedApp = makeApp();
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

  describe('POST /auth/password-reset/request', () => {
    it('known, unknown and wrong-business requests get the same 202; only the known one is mailed', async () => {
      const user = await addUser('waiter');
      const answers = [
        await post('/auth/password-reset/request', { email: `yok-${randomUUID()}@example.com`, tenantSlug: SLUG_A }),
        await post('/auth/password-reset/request', { email: user.email, tenantSlug: 'boyle-bir-isletme-yok' }),
        await post('/auth/password-reset/request', { email: user.email, tenantSlug: SLUG_B }),
      ];
      await settle();
      expect(mails).toEqual([]);
      const known = await post('/auth/password-reset/request', { email: user.email.toUpperCase(), tenantSlug: SLUG_A });
      await waitForMail();
      for (const res of [...answers, known]) {
        expect(res.status).toBe(202);
        expect(res.body).toEqual({ accepted: true });
      }
      expect(mails[0]).toMatchObject({ template: 'password.reset', to: user.email, tenantId: TENANT_A });
      expect(mails[0]?.vars['tenantName']).toBe('Pide A');
    });

    it('stores only the digest, valid for one hour; without a business code the default tenant is used', async () => {
      const user = await addUser('admin');
      await post('/auth/password-reset/request', { email: user.email });
      await waitForMail();
      const token = mails[0]?.vars['token'] ?? '';
      await waitForRow(token);
      const row = await sql<{ token_hash: string; minutes: number }>`
        SELECT token_hash, round(extract(epoch FROM expires_at - now()) / 60)::int AS minutes
          FROM account_link_tokens WHERE user_id = ${user.id}`.execute(db);
      expect(row.rows).toEqual([{ token_hash: sha256(token), minutes: 60 }]);
    });

    it('503 for everybody while email cannot be sent', async () => {
      sender.isEnabled = false;
      const user = await addUser();
      for (const email of [user.email, `yok-${randomUUID()}@example.com`]) {
        const res = await post('/auth/password-reset/request', { email, tenantSlug: SLUG_A });
        expect(res.status).toBe(503);
        expect(res.body.error.code).toBe('EMAIL_UNAVAILABLE');
      }
      expect(await linkCount(user.id)).toBe(0);
    });

    it('the per-account limit counts unknown accounts the same way; padding with spaces opens no fresh bucket', async () => {
      const user = await addUser();
      for (const email of [user.email, `yok-${randomUUID()}@example.com`]) {
        const from = ip();
        const statuses: number[] = [];
        for (let i = 0; i < 4; i += 1) {
          const body = { email: ' '.repeat(240 + i) + email, tenantSlug: ' '.repeat(i * 9) + SLUG_A };
          statuses.push((await post('/auth/password-reset/request', body, limitedApp, from)).status);
        }
        expect(statuses).toEqual([202, 202, 202, 429]);
        // Somebody else's attempts do not lock the owner out.
        expect((await post('/auth/password-reset/request', { email, tenantSlug: SLUG_A }, limitedApp)).status).toBe(202);
      }
      // Mails go out after the answer: let them land here, not in the next test.
      await waitForMail(4);
    });

    it('a refused mail leaves the previous link alive', async () => {
      const user = await addUser();
      const token = await requestToken(user.email);
      sendStatus = 'rate_limited';
      await requestToken(user.email);
      expect((await post('/auth/password-reset/confirm', { token, newPassword: NEW_PASSWORD })).status).toBe(200);
    });

    it('the per-IP limit stops one address trying many accounts', async () => {
      const from = ip();
      const statuses: number[] = [];
      for (let i = 0; i < 6; i += 1) {
        const body = { email: `yok-${randomUUID()}@example.com`, tenantSlug: SLUG_A };
        statuses.push((await post('/auth/password-reset/request', body, limitedApp, from)).status);
      }
      expect(statuses).toEqual([202, 202, 202, 202, 202, 429]);
    });
  });

  describe('POST /auth/password-reset/confirm', () => {
    it('sets the password, ends every session, writes the audit row; the link works once', async () => {
      const user = await addUser('cashier');
      const session = await request(app)
        .post('/auth/login')
        .set('X-Forwarded-For', ip())
        .set('X-Client', 'mobile')
        .send({ email: user.email, password: OLD_PASSWORD, tenantSlug: SLUG_A });
      expect(session.status).toBe(200);
      const token = await requestToken(user.email);

      const res = await post('/auth/password-reset/confirm', { token, newPassword: NEW_PASSWORD });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ tenantSlug: SLUG_A });
      expect((await login(user.email, OLD_PASSWORD)).status).toBe(401);
      const sessions = await db.selectFrom('refresh_tokens').select('id').where('user_id', '=', user.id).execute();
      expect(sessions).toEqual([]);
      expect((await login(user.email, NEW_PASSWORD)).status).toBe(200);

      const audit = await db.selectFrom('audit_logs').selectAll().where('entity_id', '=', user.id).execute();
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ event_type: 'user.updated', actor_user_id: user.id });
      expect(audit[0]?.payload).toMatchObject({ changed_fields: ['password'], via: 'email_link' });

      const again = await post('/auth/password-reset/confirm', { token, newPassword: 'baska-sifre-9999' });
      expect(again.status).toBe(400);
      expect(again.body.error.code).toBe('ACCOUNT_LINK_INVALID');
    });

    it('two simultaneous uses: exactly one succeeds', async () => {
      const user = await addUser();
      const token = await requestToken(user.email);
      const passwords = ['ayni-anda-bir-1', 'ayni-anda-iki-2'];
      const results = await Promise.all(
        passwords.map((newPassword) => post('/auth/password-reset/confirm', { token, newPassword })),
      );
      expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
      const winner = passwords[results.findIndex((r) => r.status === 200)] ?? '';
      expect(await verifyPassword(winner, (await userRow(user.id)).password_hash)).toBe(true);
    });

    it('expired, superseded, tampered and junk links all get the same refusal and change nothing', async () => {
      const user = await addUser();
      const superseded = await requestToken(user.email);
      const token = await requestToken(user.email);
      const otherTenant = token.replace(TENANT_A.replaceAll('-', ''), TENANT_B.replaceAll('-', ''));
      expect(otherTenant).not.toBe(token);
      const refused = async (value: string): Promise<void> => {
        const res = await post('/auth/password-reset/confirm', { token: value, newPassword: NEW_PASSWORD });
        expect(res.status, value.slice(0, 4)).toBe(400);
        expect(res.body.error.code).toBe('ACCOUNT_LINK_INVALID');
      };
      for (const bad of [superseded, otherTenant, token.replace(/^pr1/, 'ec1'), `${token.slice(0, -1)}!`, 'cop']) {
        await refused(bad);
      }
      await sql`UPDATE account_link_tokens SET expires_at = now() - interval '1 second' WHERE user_id = ${user.id}`.execute(db);
      await refused(token);
      expect((await login(user.email, OLD_PASSWORD)).status).toBe(200);
    });

    it('a short password is refused without using up the link', async () => {
      const user = await addUser();
      const token = await requestToken(user.email);
      expect((await post('/auth/password-reset/confirm', { token, newPassword: 'kisa' })).status).toBe(400);
      expect((await post('/auth/password-reset/confirm', { token, newPassword: NEW_PASSWORD })).status).toBe(200);
    });

    it('works for a locked business: the owner has to get in to pay', async () => {
      const tenantId = randomUUID();
      const slug = `al-l-${randomUUID().slice(0, 8)}`;
      await db.insertInto('tenants').values({ id: tenantId, name: 'Kilitli Pide', slug }).execute();
      await sql`INSERT INTO tenant_subscriptions (tenant_id, status, locked_at, lock_reason)
                VALUES (${tenantId}, 'locked', now(), 'trial_expired')`.execute(db);
      const user = await addUser('admin', tenantId);
      const token = await requestToken(user.email, slug);
      expect((await post('/auth/password-reset/confirm', { token, newPassword: NEW_PASSWORD })).status).toBe(200);
      await db.deleteFrom('audit_logs').where('tenant_id', '=', tenantId).execute();
      await db.deleteFrom('users').where('tenant_id', '=', tenantId).execute();
      await db.deleteFrom('tenants').where('id', '=', tenantId).execute();
    });
  });

  describe('admin email change', () => {
    const adminSession = async (role: UserRole = 'admin', tenantId = TENANT_A, slug = SLUG_A) => {
      const user = await addUser(role, tenantId);
      const res = await login(user.email, OLD_PASSWORD, slug);
      expect(res.status).toBe(200);
      return { ...user, token: res.body.accessToken as string };
    };
    const change = (token: string, body: object) =>
      request(app).post('/users/me/email-change').set('Authorization', `Bearer ${token}`).send(body);
    const patch = (token: string, id: string, body: object) =>
      request(app).patch(`/users/${id}`).set('Authorization', `Bearer ${token}`).send(body);

    it('PATCH /users/:id cannot change an admin address; the same address and other fields still pass', async () => {
      const admin = await adminSession();
      const other = await addUser('admin');
      for (const id of [admin.id, other.id]) {
        const res = await patch(admin.token, id, { email: `yeni-${randomUUID()}@example.com` });
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('USER_EMAIL_CHANGE_REQUIRES_CONFIRMATION');
      }
      // Demoting in the same request is not a way around it.
      expect((await patch(admin.token, other.id, { email: 'x@example.com', role: 'waiter', currentPassword: OLD_PASSWORD })).status).toBe(409);
      expect((await userRow(other.id)).email).toBe(other.email);
      const name = `ad-${randomUUID().slice(0, 8)}`;
      expect((await patch(admin.token, other.id, { email: other.email.toUpperCase(), name })).status).toBe(200);
    });

    it('PATCH on a staff address stays direct and voids the link mailed to the old address', async () => {
      const admin = await adminSession();
      const waiter = await addUser('waiter');
      const token = await requestToken(waiter.email);
      expect((await patch(admin.token, waiter.id, { email: `yeni-${randomUUID()}@example.com` })).status).toBe(200);
      expect(await linkCount(waiter.id)).toBe(0);
      expect((await post('/auth/password-reset/confirm', { token, newPassword: NEW_PASSWORD })).status).toBe(400);
    });

    it('a password set by the admin voids a pending reset link', async () => {
      const admin = await adminSession();
      const waiter = await addUser('waiter');
      await requestToken(waiter.email);
      const res = await request(app)
        .patch(`/users/${waiter.id}/password`)
        .set('Authorization', `Bearer ${admin.token}`)
        .set('X-Forwarded-For', ip())
        .send({ newPassword: NEW_PASSWORD });
      expect(res.status).toBe(200);
      expect(await linkCount(waiter.id)).toBe(0);
    });

    it('request → link → the address changes, sessions end, the old address is told', async () => {
      const admin = await adminSession();
      const newEmail = `yeni-${randomUUID()}@example.com`;
      expect((await change(admin.token, { newEmail, currentPassword: OLD_PASSWORD })).status).toBe(202);
      expect(mails).toHaveLength(1);
      expect(mails[0]).toMatchObject({ template: 'email.changeConfirm', to: newEmail });
      const token = mails[0]?.vars['token'] ?? '';
      // K3.3: nothing changes before the link is used.
      expect((await userRow(admin.id)).email).toBe(admin.email);

      mails.length = 0;
      const res = await post('/auth/email-change/confirm', { token });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ tenantSlug: SLUG_A });
      await waitForMail();
      expect(mails[0]).toMatchObject({ template: 'email.changedNotice', to: admin.email });
      expect((await db.selectFrom('refresh_tokens').select('id').where('user_id', '=', admin.id).execute())).toEqual([]);
      expect((await login(admin.email, OLD_PASSWORD)).status).toBe(401);
      expect((await login(newEmail, OLD_PASSWORD)).status).toBe(200);
      const audit = await db.selectFrom('audit_logs').selectAll().where('entity_id', '=', admin.id).execute();
      expect(audit).toHaveLength(1);
      expect(audit[0]?.payload).toMatchObject({ changed_fields: ['email'], via: 'email_link' });
      expect(JSON.stringify(audit[0]?.payload)).not.toContain('@');
      expect((await post('/auth/email-change/confirm', { token })).status).toBe(400);
    });

    it('refuses a wrong own password, a taken address, a non-admin and an unsendable mail', async () => {
      const admin = await adminSession();
      const waiter = await adminSession('waiter');
      const newEmail = `yeni-${randomUUID()}@example.com`;
      const wrong = await change(admin.token, { newEmail, currentPassword: 'yanlis-sifre' });
      expect([wrong.status, wrong.body.error.code]).toEqual([403, 'USER_CURRENT_PASSWORD_INVALID']);
      const taken = await change(admin.token, { newEmail: waiter.email.toUpperCase(), currentPassword: OLD_PASSWORD });
      expect([taken.status, taken.body.error.code]).toEqual([409, 'USER_EMAIL_ALREADY_EXISTS']);
      expect((await change(waiter.token, { newEmail, currentPassword: OLD_PASSWORD })).status).toBe(403);
      expect(mails).toEqual([]);
      sendStatus = 'rate_limited';
      expect((await change(admin.token, { newEmail, currentPassword: OLD_PASSWORD })).status).toBe(503);
    });

    it('a demoted admin cannot finish a pending address change', async () => {
      const admin = await adminSession();
      const other = await adminSession();
      await change(other.token, { newEmail: `yeni-${randomUUID()}@example.com`, currentPassword: OLD_PASSWORD });
      const token = mails[0]?.vars['token'] ?? '';
      expect((await patch(admin.token, other.id, { role: 'waiter', currentPassword: OLD_PASSWORD })).status).toBe(200);
      expect(await linkCount(other.id)).toBe(0);
      expect((await post('/auth/email-change/confirm', { token })).status).toBe(400);
    });

    it('at most 5 change requests an hour per user and 10 a day per business', async () => {
      const statuses: number[][] = [];
      for (const tries of [6, 5, 1]) {
        const admin = await adminSession('admin', TENANT_B, SLUG_B);
        const own: number[] = [];
        for (let i = 0; i < tries; i += 1) {
          own.push((await change(admin.token, { newEmail: 'x@example.com', currentPassword: 'yanlis' })).status);
        }
        statuses.push(own);
      }
      expect(statuses).toEqual([[403, 403, 403, 403, 403, 429], [403, 403, 403, 403, 403], [429]]);
    });

    it('an address taken after the request → 409, and the old address stays', async () => {
      const admin = await adminSession();
      const newEmail = `yeni-${randomUUID()}@example.com`;
      await change(admin.token, { newEmail, currentPassword: OLD_PASSWORD });
      const token = mails[0]?.vars['token'] ?? '';
      await addUser('waiter', TENANT_A, newEmail);
      const res = await post('/auth/email-change/confirm', { token });
      expect([res.status, res.body.error.code]).toEqual([409, 'USER_EMAIL_ALREADY_EXISTS']);
      expect((await userRow(admin.id)).email).toBe(admin.email);
    });

    it('a password reset voids a pending address change (the owner takes the account back)', async () => {
      const admin = await adminSession();
      await change(admin.token, { newEmail: `saldirgan-${randomUUID()}@example.com`, currentPassword: OLD_PASSWORD });
      const changeToken = mails[0]?.vars['token'] ?? '';
      const resetToken = await requestToken(admin.email);
      expect((await post('/auth/password-reset/confirm', { token: resetToken, newPassword: NEW_PASSWORD })).status).toBe(200);
      expect((await post('/auth/email-change/confirm', { token: changeToken })).status).toBe(400);
      expect((await userRow(admin.id)).email).toBe(admin.email);
    });
  });

  it('one tenant cannot read another tenant link rows; the nightly cleanup deletes only expired ones', async () => {
    const live = await addUser('waiter');
    const expired = await addUser('waiter');
    await requestToken(live.email);
    await requestToken(expired.email);
    await sql`UPDATE account_link_tokens SET expires_at = now() - interval '1 minute' WHERE user_id = ${expired.id}`.execute(db);
    const seenBy = (tenantId: string): Promise<number> =>
      appDb.transaction().execute(async (trx) => {
        await sql`SELECT set_config('app.current_tenant_id', ${tenantId}, true)`.execute(trx);
        return (await trx.selectFrom('account_link_tokens').select('id').where('user_id', '=', live.id).execute()).length;
      });
    expect([await seenBy(TENANT_A), await seenBy(TENANT_B)]).toEqual([1, 0]);
    await purgeAccountLinkTokens({ pool, db });
    expect([await linkCount(live.id), await linkCount(expired.id)]).toEqual([1, 0]);
  });
});
