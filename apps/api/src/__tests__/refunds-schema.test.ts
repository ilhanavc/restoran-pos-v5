/**
 * ADR-063 PR-1 — `refunds` (mig 085) under the REAL roles
 * ([[feedback_rls_test_harness_app_tenant_role]]): fixtures through the superuser
 * pool, everything else as `app_tenant` / `cron_purger`.
 *
 * The ledger is append-only: UPDATE and DELETE must fail with 42501, not report
 * zero rows — a silent zero would look like a successful correction.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool, type PoolClient } from 'pg';
import { createAppTenantPool } from './helpers/appTenantPool';
import { createCronPurgerPool } from './helpers/cronPurgerPool';

const DATABASE_URL = process.env['DATABASE_URL'];
const describeDb = DATABASE_URL ? describe : describe.skip;

interface Fixture {
  tenantId: string;
  userId: string;
  paymentId: string;
}

async function codeOf(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
    return undefined;
  } catch (err: unknown) {
    return typeof err === 'object' && err !== null && 'code' in err ? err.code : err;
  }
}

describeDb('refunds schema (ADR-063 mig 085)', () => {
  let pool: Pool;
  let appPool: Pool;
  let cronPool: Pool;
  let a: Fixture;
  let b: Fixture;

  async function seedTenant(): Promise<Fixture> {
    const f = { tenantId: randomUUID(), userId: randomUUID(), paymentId: randomUUID() };
    const orderId = randomUUID();
    const slug = `ref-${f.tenantId.slice(0, 8)}`;
    await pool.query('INSERT INTO tenants (id, name, slug) VALUES ($1, $2, $2)', [f.tenantId, slug]);
    await pool.query('INSERT INTO tenant_settings (tenant_id) VALUES ($1)', [f.tenantId]);
    await pool.query(
      `INSERT INTO users (id, tenant_id, email, username, password_hash, role)
       VALUES ($1, $2, $3, $4, 'x', 'admin')`,
      [f.userId, f.tenantId, `${slug}@example.com`, slug],
    );
    await pool.query(
      `INSERT INTO orders (id, tenant_id, order_type, status, order_no, total_cents)
       VALUES ($1, $2, 'dine_in', 'paid', 1, 10000)`,
      [orderId, f.tenantId],
    );
    await pool.query(
      `INSERT INTO payments (id, tenant_id, order_id, payment_type, payment_scope, amount_cents, idempotency_key)
       VALUES ($1, $2, $3, 'cash', 'full', 10000, $4)`,
      [f.paymentId, f.tenantId, orderId, randomUUID()],
    );
    return f;
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: DATABASE_URL, max: 2 });
    appPool = createAppTenantPool(DATABASE_URL ?? '');
    cronPool = createCronPurgerPool(DATABASE_URL ?? '');
    a = await seedTenant();
    b = await seedTenant();
  });

  afterAll(async () => {
    const ids = [a.tenantId, b.tenantId];
    for (const table of ['refunds', 'payments', 'orders', 'users', 'tenant_settings']) {
      await pool.query(`DELETE FROM ${table} WHERE tenant_id = ANY($1)`, [ids]);
    }
    await pool.query('DELETE FROM tenants WHERE id = ANY($1)', [ids]);
    await Promise.all([pool.end(), appPool.end(), cronPool.end()]);
  });

  /** One app_tenant transaction with the tenant context set, committed unless it throws. */
  async function asTenant<T>(tenantId: string, run: (c: PoolClient) => Promise<T>): Promise<T> {
    const client = await appPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [tenantId]);
      const result = await run(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  const insertRefund = (
    c: PoolClient,
    f: Fixture,
    over: Partial<{ tenantId: string; amount: number; reason: string; key: string; type: string }> = {},
  ): Promise<{ rows: Array<{ id: string }> }> =>
    c.query<{ id: string }>(
      `INSERT INTO refunds
         (tenant_id, payment_id, amount_cents, refund_type, reason_code, store_date, idempotency_key, created_by_user_id)
       VALUES ($1, $2, $3, $4, $5, '2026-12-25', $6, $7) RETURNING id`,
      [
        over.tenantId ?? f.tenantId,
        f.paymentId,
        over.amount ?? 1000,
        over.type ?? 'cash',
        over.reason ?? 'complaint',
        over.key ?? randomUUID(),
        f.userId,
      ],
    );

  it('app_tenant adds and reads its own rows; another tenant and no context see nothing', async () => {
    const role = await appPool.query<{ u: string }>('SELECT current_user AS u');
    expect(role.rows[0]?.u).toBe('app_tenant');

    const { rows } = await asTenant(a.tenantId, (c) => insertRefund(c, a));
    const id = rows[0]!.id;
    const byId = 'SELECT id FROM refunds WHERE id = $1';
    expect((await asTenant(a.tenantId, (c) => c.query(byId, [id]))).rows).toHaveLength(1);
    expect((await asTenant(b.tenantId, (c) => c.query(byId, [id]))).rows).toHaveLength(0);
    expect((await appPool.query(byId, [id])).rows).toHaveLength(0);
  });

  it.each([
    'UPDATE refunds SET amount_cents = 1',
    "UPDATE refunds SET reason_code = 'other'",
    'DELETE FROM refunds',
    'TRUNCATE refunds',
  ])('app_tenant: %s → 42501', async (statement) => {
    expect(await codeOf(() => asTenant(a.tenantId, (c) => c.query(statement)))).toBe('42501');
  });

  it('cron_purger has no access at all', async () => {
    for (const statement of ['SELECT 1 FROM refunds', 'DELETE FROM refunds']) {
      expect(await codeOf(() => cronPool.query(statement)), statement).toBe('42501');
    }
  });

  it('exact table grants and command-specific policies', async () => {
    const grants = await pool.query<{ role: string; privs: string[] }>(
      `SELECT r.role, array_agg(p.priv ORDER BY p.priv) FILTER (
                WHERE has_table_privilege(r.role, 'public.refunds', p.priv)
                   OR (p.priv IN ('SELECT','INSERT','UPDATE') AND r.role <> 'ops_readonly'
                       AND has_any_column_privilege(r.role, 'public.refunds', p.priv))) AS privs
         FROM unnest(ARRAY['app_admin','app_signup','app_tenant','cron_purger','ops_readonly']) AS r(role),
              unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE']) AS p(priv)
        GROUP BY r.role ORDER BY r.role`,
    );
    expect(grants.rows).toEqual([
      { role: 'app_admin', privs: null },
      { role: 'app_signup', privs: null },
      { role: 'app_tenant', privs: ['INSERT', 'SELECT'] },
      { role: 'cron_purger', privs: null },
      { role: 'ops_readonly', privs: null }, // column-level only, compared in ops-readonly.integration
    ]);
    const policies = await pool.query<{ cmd: string; roles: string[] }>(
      `SELECT cmd, roles::text[] AS roles FROM pg_policies WHERE schemaname = 'public' AND tablename = 'refunds' ORDER BY cmd`,
    );
    // Deleting is open to one role only, the owner of the purge functions (ADR-066 K4).
    expect(policies.rows).toEqual([
      { cmd: 'DELETE', roles: ['tenant_purger'] },
      { cmd: 'INSERT', roles: ['public'] },
      { cmd: 'SELECT', roles: ['public'] },
    ]);
  });

  it('a row for another tenant is refused by the policy, a foreign payment by the key', async () => {
    // A's context, B's tenant id.
    expect(await codeOf(() => asTenant(a.tenantId, (c) => insertRefund(c, b)))).toBe('42501');
    // A's context and tenant id, B's payment.
    expect(
      await codeOf(() =>
        asTenant(a.tenantId, (c) => insertRefund(c, { ...a, paymentId: b.paymentId })),
      ),
    ).toBe('23503');
    // A's context, tenant id and payment, B's user.
    expect(
      await codeOf(() => asTenant(a.tenantId, (c) => insertRefund(c, { ...a, userId: b.userId }))),
    ).toBe('23503');
  });

  it('zero, negative and unknown values are refused', async () => {
    const attempt = (over: Parameters<typeof insertRefund>[2]): Promise<unknown> =>
      codeOf(() => asTenant(a.tenantId, (c) => insertRefund(c, a, over)));
    expect(await attempt({ amount: 0 })).toBe('23514');
    expect(await attempt({ amount: -100 })).toBe('23514');
    expect(await attempt({ reason: 'müşteri Ahmet istedi' })).toBe('23514');
    expect(await attempt({ type: 'cheque' })).toBe('22P02');
  });

  it('one idempotency key per tenant; the same key in another tenant is free', async () => {
    const key = randomUUID();
    await asTenant(a.tenantId, (c) => insertRefund(c, a, { key }));
    expect(await codeOf(() => asTenant(a.tenantId, (c) => insertRefund(c, a, { key })))).toBe('23505');
    expect(await codeOf(() => asTenant(b.tenantId, (c) => insertRefund(c, b, { key })))).toBeUndefined();
  });

  it('a refunded payment cannot be deleted; deleting the person keeps the row without a name', async () => {
    const { rows } = await asTenant(b.tenantId, (c) => insertRefund(c, b));
    expect(await codeOf(() => pool.query('DELETE FROM payments WHERE id = $1', [b.paymentId]))).toBe('23503');

    // The app deletes users as app_tenant, which has no UPDATE on refunds.
    await asTenant(b.tenantId, (c) => c.query('DELETE FROM users WHERE id = $1', [b.userId]));
    const row = await pool.query<{ tenant_id: string; created_by_user_id: string | null }>(
      'SELECT tenant_id, created_by_user_id FROM refunds WHERE id = $1',
      [rows[0]!.id],
    );
    expect(row.rows).toEqual([{ tenant_id: b.tenantId, created_by_user_id: null }]);
  });
});
