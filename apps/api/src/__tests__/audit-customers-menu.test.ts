import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type { Pool } from 'pg';
import type { Kysely } from 'kysely';
import { createPool, createKysely, type DB } from '@restoran-pos/db';
import { buildApp } from '../app';
import { createAppTenantPool } from './helpers/appTenantPool';
import { hashPassword } from '../auth/password';

process.env['E2E_BYPASS_LOGIN_LIMIT'] = '1';
process.env['E2E_BYPASS_REPORTS_LIMIT'] = '1';

/** Independent audit, customers / settings / list contracts (N-26…N-30, N-40, N-52). */
const DB_URL = process.env['DATABASE_URL'];
const SKIP = DB_URL === undefined || DB_URL.length === 0;
const TENANT = randomUUID();
const OTHER = randomUUID();
const ADMIN = randomUUID();
const FOREIGN_USER = randomUUID();
const KITCHEN = randomUUID();
const PASSWORD = 'adminpass1234';

describe.skipIf(SKIP)('audit: customers, settings and list contracts', () => {
  let pool: Pool;
  let db: Kysely<DB>;
  let appDb: Kysely<DB>;
  let app: Express;
  let token: string;
  const auth = (r: request.Test): request.Test => r.set('Authorization', `Bearer ${token}`);

  beforeAll(async () => {
    pool = createPool({ connectionString: DB_URL! });
    db = createKysely(pool);
    const appPool = createAppTenantPool(DB_URL!);
    appDb = createKysely(appPool);
    app = buildApp({
      pool: appPool,
      db: appDb,
      accessSecret: 'test-secret-min-32-chars-please-be-long-enough',
      agentSecret: 'test-agent-secret-min-32-chars-please-long',
      tenantId: TENANT,
      webOrigin: 'http://localhost:5173',
    });
    for (const [id, user] of [
      [TENANT, ADMIN],
      [OTHER, FOREIGN_USER],
    ] as const) {
      const slug = `acm-${id.slice(0, 8)}`;
      await db.insertInto('tenants').values({ id, name: slug, slug }).execute();
      await db.insertInto('tenant_settings').values({ tenant_id: id }).execute();
      await db
        .insertInto('users')
        .values({
          id: user,
          tenant_id: id,
          email: `${slug}@example.com`,
          username: slug,
          password_hash: await hashPassword(PASSWORD),
          role: 'admin',
        })
        .execute();
    }
    await db
      .insertInto('users')
      .values({
        id: KITCHEN,
        tenant_id: TENANT,
        email: `mutfak-${TENANT.slice(0, 8)}@example.com`,
        username: `mutfak-${TENANT.slice(0, 8)}`,
        password_hash: 'x',
        role: 'kitchen',
      })
      .execute();
    const res = await request(app)
      .post('/auth/login')
      .send({ email: `acm-${TENANT.slice(0, 8)}@example.com`, password: PASSWORD });
    token = res.body.accessToken as string;
  });

  afterAll(async () => {
    if (db === undefined) return;
    for (const id of [TENANT, OTHER]) {
      for (const t of [
        'audit_logs',
        'customer_phones',
        'customer_addresses',
        'customers',
        'refresh_tokens',
        'tenant_settings',
        'users',
      ] as const) {
        await db.deleteFrom(t).where('tenant_id', '=', id).execute();
      }
      await db.deleteFrom('tenants').where('id', '=', id).execute();
    }
    await pool.end();
    await appDb.destroy();
  });

  async function importRows(
    rows: { rowNumber: number; fullName: string; phone?: string; address?: string }[],
  ): Promise<request.Response> {
    const preview = await auth(request(app).post('/customers/import/preview')).send({ rows });
    expect(preview.status).toBe(200);
    return auth(request(app).post('/customers/import/commit')).send({
      previewToken: preview.body.data.previewToken,
    });
  }

  it('N-26: a phone that already belongs to someone does not stop the import', async () => {
    const taken = '05550000001';
    await auth(request(app).post('/customers')).send({
      fullName: 'Eski',
      phones: [{ rawPhone: taken }],
    });
    const res = await importRows([
      { rowNumber: 2, fullName: 'Çakışan', phone: taken },
      { rowNumber: 3, fullName: 'Sonraki', phone: '05550000002', address: 'Uzun Sokak 1' },
      { rowNumber: 4, fullName: 'Dosya içi tekrar', phone: '05550000002' },
    ]);
    expect([res.status, res.body.data?.created, res.body.data?.errors]).toEqual([200, 3, 0]);
    const rows = await db
      .selectFrom('customers as c')
      .leftJoin('customer_phones as p', 'p.customer_id', 'c.id')
      .select(['c.full_name', 'p.normalized_phone'])
      .where('c.tenant_id', '=', TENANT)
      .where('c.full_name', 'in', ['Çakışan', 'Sonraki', 'Dosya içi tekrar'])
      .execute();
    expect(Object.fromEntries(rows.map((r) => [r.full_name, r.normalized_phone]))).toEqual({
      Çakışan: null,
      Sonraki: '05550000002',
      'Dosya içi tekrar': null,
    });
  });

  it('N-28: rows sharing a row number keep their own data', async () => {
    await importRows([
      { rowNumber: 2, fullName: 'Bir', phone: '05550000011' },
      { rowNumber: 2, fullName: 'İki', phone: '05550000012' },
    ]);
    const names = await db
      .selectFrom('customers')
      .select('full_name')
      .where('tenant_id', '=', TENANT)
      .where('full_name', 'in', ['Bir', 'İki'])
      .execute();
    expect(names.map((n) => n.full_name).sort()).toEqual(['Bir', 'İki']);
  });

  describe('N-27: Caller ID settings', () => {
    it('are stored and returned', async () => {
      const patch = { callerIdStationUserId: ADMIN, callerIdBypassPatterns: ['^0850'] };
      expect((await auth(request(app).patch('/settings')).send(patch)).status).toBe(200);
      const res = await auth(request(app).get('/settings'));
      expect(res.body.data.settings).toMatchObject(patch);
    });

    it('refuse another business’s user, the kitchen, and a free or broken pattern', async () => {
      for (const id of [FOREIGN_USER, KITCHEN]) {
        const res = await auth(request(app).patch('/settings')).send({ callerIdStationUserId: id });
        expect([res.status, res.body.error.code]).toEqual([404, 'USER_NOT_FOUND']);
      }
      const patterns = async (p: string): Promise<number> =>
        (await auth(request(app).patch('/settings')).send({ callerIdBypassPatterns: [p] })).status;
      expect(await patterns('(')).toBe(400);
      expect(await patterns('\\d*\\d*\\d*x')).toBe(400);
      expect(await patterns('^0850\\d+')).toBe(200);
    });
  });

  it('N-29: the general list accepts every order status; the takeaway queue refuses what it ignores', async () => {
    expect((await auth(request(app).get('/orders?status=merged'))).status).toBe(200);
    expect((await auth(request(app).get('/orders?type=takeaway&status=open'))).status).toBe(200);
    expect((await auth(request(app).get('/orders?type=takeaway&status=paid'))).status).toBe(400);
    expect((await auth(request(app).get('/orders?type=takeaway&offset=50'))).status).toBe(400);
  });

  it('N-30: ?format=CSV exports everything, not only the first page', async () => {
    await db
      .insertInto('audit_logs')
      .values(
        Array.from({ length: 60 }, () => ({
          id: randomUUID(),
          tenant_id: TENANT,
          event_type: 'user.updated',
          entity_type: 'user',
          entity_id: ADMIN,
          payload: JSON.stringify({}),
        })),
      )
      .execute();
    const lines = async (format: string): Promise<number> =>
      (await auth(request(app).get(`/audit-logs?format=${format}`))).text.trim().split('\n').length;
    expect(await lines('CSV')).toBeGreaterThan(60);
  });

  it('N-40: a takeaway cannot be planned with bank transfer', async () => {
    const res = await auth(request(app).post('/orders')).send({
      type: 'takeaway',
      customerId: randomUUID(),
      plannedPaymentType: 'transfer',
      items: [{ productId: randomUUID(), quantity: 1 }],
    });
    expect([res.status, res.body.error.code]).toEqual([400, 'VALIDATION_ERROR']);
  });

  it('N-52: an X report cannot be taken for a past hour', async () => {
    const at = new Date(Date.now() - 3_600_000).toISOString();
    expect((await auth(request(app).get(`/reports/snapshot?at=${at}`))).status).toBe(400);
    expect((await auth(request(app).get('/reports/snapshot'))).status).toBe(200);
  });
});
