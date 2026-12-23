import { randomUUID } from 'node:crypto';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type { Pool, PoolClient } from 'pg';
import type { Kysely } from 'kysely';
import { io as ioClient, type Socket } from 'socket.io-client';
import { createPool, createKysely, type DB } from '@restoran-pos/db';
import { buildApp } from '../app';
import { createRealtimeServer, type RealtimeServer } from '../realtime/server.js';
import { createAppTenantPool } from './helpers/appTenantPool';
import { signAccessToken } from '../auth/jwt.js';
import { hashPassword } from '../auth/password';

process.env['E2E_BYPASS_LOGIN_LIMIT'] = '1';

/** Independent audit, session & personal-data findings (N-19, N-20, N-21, N-50). */
const DB_URL = process.env['DATABASE_URL'];
const SKIP = DB_URL === undefined || DB_URL.length === 0;
const SECRET = 'test-secret-min-32-chars-please-be-long-enough';
const TENANT = randomUUID();
const PASSWORD = 'adminpass1234';
const slug = `asp-${TENANT.slice(0, 8)}`;

describe.skipIf(SKIP)('audit: sessions and personal data', () => {
  let pool: Pool;
  let db: Kysely<DB>;
  let appDb: Kysely<DB>;
  let app: Express;
  let http: HttpServer;
  let realtime: RealtimeServer;
  let port: number;
  const users: Record<'admin' | 'waiter' | 'kitchen', { id: string; token: string }> = {
    admin: { id: randomUUID(), token: '' },
    waiter: { id: randomUUID(), token: '' },
    kitchen: { id: randomUUID(), token: '' },
  };

  const as = (role: keyof typeof users, r: request.Test): request.Test =>
    r.set('Authorization', `Bearer ${users[role].token}`);

  async function customer(): Promise<string> {
    const id = randomUUID();
    await db
      .insertInto('customers')
      .values({
        id,
        tenant_id: TENANT,
        full_name: 'Test Müşteri',
        is_blacklisted: true,
        blacklist_reason: 'serbest metin',
      })
      .execute();
    return id;
  }

  beforeAll(async () => {
    pool = createPool({ connectionString: DB_URL! });
    db = createKysely(pool);
    const appPool = createAppTenantPool(DB_URL!);
    appDb = createKysely(appPool);
    http = createServer();
    realtime = createRealtimeServer({
      httpServer: http,
      accessSecret: SECRET,
      webOrigin: 'http://localhost:5173',
    });
    app = buildApp({
      pool: appPool,
      db: appDb,
      accessSecret: SECRET,
      agentSecret: 'test-agent-secret-min-32-chars-please-long',
      tenantId: TENANT,
      webOrigin: 'http://localhost:5173',
      io: realtime.io,
    });
    await new Promise<void>((r) => http.listen(0, '127.0.0.1', () => r()));
    port = (http.address() as AddressInfo).port;
    await db.insertInto('tenants').values({ id: TENANT, name: 'Asp', slug }).execute();
    await db.insertInto('tenant_settings').values({ tenant_id: TENANT }).execute();
    for (const role of ['admin', 'waiter', 'kitchen'] as const) {
      const email = `${role}-${slug}@example.com`;
      await db
        .insertInto('users')
        .values({
          id: users[role].id,
          tenant_id: TENANT,
          email,
          username: `${role}-${slug}`,
          password_hash: await hashPassword(PASSWORD),
          role,
        })
        .execute();
      const res = await request(app).post('/auth/login').send({ email, password: PASSWORD });
      users[role].token = res.body.accessToken as string;
    }
  });

  afterAll(async () => {
    if (db === undefined) return;
    await realtime.shutdown();
    await new Promise<void>((r) => http.close(() => r()));
    for (const t of [
      'audit_logs',
      'print_jobs',
      'order_items',
      'orders',
      'order_no_counters',
      'customer_phones',
      'customer_addresses',
      'customers',
      'refresh_tokens',
      'users',
      'tenant_settings',
    ] as const) {
      await db.deleteFrom(t).where('tenant_id', '=', TENANT).execute();
    }
    await db.deleteFrom('tenants').where('id', '=', TENANT).execute();
    await pool.end();
    await appDb.destroy();
  });

  function connect(token: string): Promise<Socket> {
    return new Promise((resolve, reject) => {
      const s = ioClient(`http://127.0.0.1:${String(port)}/realtime`, {
        auth: { token },
        transports: ['websocket'],
        reconnection: false,
        forceNew: true,
      });
      s.once('connect', () => resolve(s));
      s.once('connect_error', reject);
    });
  }
  const closed = (s: Socket): Promise<string> =>
    new Promise((resolve) => {
      s.once('disconnect', (reason) => resolve(reason));
    });

  it('N-20: a role change and a password reset cut only that user’s live connections', async () => {
    const nextSecond = (): Promise<void> => new Promise((r) => setTimeout(r, 1_050));
    await nextSecond();
    const other = await connect(users.kitchen.token);
    for (const change of [
      () => as('admin', request(app).patch(`/users/${users.waiter.id}`)).send({ role: 'cashier' }),
      () =>
        as('admin', request(app).patch(`/users/${users.waiter.id}/password`)).send({
          newPassword: 'another-pass-1234',
        }),
    ]) {
      const s = await connect(users.waiter.token);
      const reason = closed(s);
      expect((await change()).status).toBe(200);
      expect(await reason).toBe('io server disconnect');
      // The token from before the cut must not open the connection again.
      await expect(connect(users.waiter.token)).rejects.toMatchObject({
        data: { code: 'AUTH_TOKEN_INVALID' },
      });
      users.waiter.token = signAccessToken(
        { sub: users.waiter.id, tenant_id: TENANT, role: 'cashier' },
        SECRET,
      );
      await nextSecond();
    }
    // Saving the user without a role change keeps the connection.
    const same = await connect(users.waiter.token);
    const res = await as('admin', request(app).patch(`/users/${users.waiter.id}`)).send({
      role: 'cashier',
      name: `yeni-${slug}`,
    });
    expect(res.status).toBe(200);
    await nextSecond();
    expect(same.connected).toBe(true);
    same.disconnect();
    expect(other.connected).toBe(true);
    other.disconnect();
  });

  it('N-21: the kitchen does not receive the delivery address or note', async () => {
    const customerId = await customer();
    const orderId = randomUUID();
    await db
      .insertInto('orders')
      .values({
        id: orderId,
        tenant_id: TENANT,
        order_type: 'takeaway',
        takeaway_stage: 'preparing',
        customer_id: customerId,
        status: 'open',
        order_no: 1,
        total_cents: 100,
        store_date: new Date(),
        delivery_address_snapshot: 'Gizli Sokak 1',
        delivery_note: 'zili çalma',
      })
      .execute();
    const read = async (role: 'admin' | 'kitchen'): Promise<unknown[]> => {
      const one = await as(role, request(app).get(`/orders/${orderId}`));
      const list = await as(role, request(app).get('/orders'));
      const row = (list.body.data.orders as { id: string }[]).find((o) => o.id === orderId);
      return [one.body.data.order, row].map((o) => [
        (o as Record<string, unknown>)['delivery_address_snapshot'],
        (o as Record<string, unknown>)['delivery_note'],
      ]);
    };
    expect(await read('admin')).toEqual([
      ['Gizli Sokak 1', 'zili çalma'],
      ['Gizli Sokak 1', 'zili çalma'],
    ]);
    expect(await read('kitchen')).toEqual([
      [null, null],
      [null, null],
    ]);
  });

  describe('N-19: a phone or address added while the customer is being deleted', () => {
    it.each([
      ['phones', { rawPhone: '05551112233' }],
      ['addresses', { addressLine: 'Sokak 1' }],
    ])('%s: is refused, nothing stays behind', async (path, body) => {
      const id = await customer();
      const c: PoolClient = await pool.connect();
      try {
        await c.query('BEGIN');
        await c.query(`UPDATE customers SET deleted_at = now() WHERE id = $1`, [id]);
        const pending = as('admin', request(app).post(`/customers/${id}/${path}`))
          .send(body)
          .then((r) => r);
        await new Promise((r) => setTimeout(r, 400));
        await c.query('COMMIT');
        expect((await pending).status).toBe(404);
      } finally {
        c.release();
      }
      const left = await pool.query(
        `SELECT 1 FROM customer_phones WHERE customer_id = $1
         UNION ALL SELECT 1 FROM customer_addresses WHERE customer_id = $1`,
        [id],
      );
      expect(left.rowCount).toBe(0);
    });
  });

  it('N-50: deleting a customer also clears the blacklist text', async () => {
    const id = await customer();
    const res = await as('admin', request(app).delete('/customers/bulk')).send({ customerIds: [id] });
    expect(res.status).toBe(200);
    const row = await db
      .selectFrom('customers')
      .select(['full_name', 'is_blacklisted', 'blacklist_reason'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ full_name: 'Anonim', is_blacklisted: false, blacklist_reason: null });
  });
});
