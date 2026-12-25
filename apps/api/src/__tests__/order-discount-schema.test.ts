/**
 * ADR-064 PR-1 — discount columns on `orders` (mig 086): the constraints that keep
 * rule, result and giver together, and the user deletion they must not block.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { createAppTenantPool } from './helpers/appTenantPool';

const DATABASE_URL = process.env['DATABASE_URL'];
const describeDb = DATABASE_URL ? describe : describe.skip;

describeDb('order discount schema (ADR-064 mig 086)', () => {
  const T = randomUUID();
  const USER = randomUUID();
  let pool: Pool;
  let appPool: Pool;
  let no = 1;

  beforeAll(async () => {
    pool = new Pool({ connectionString: DATABASE_URL, max: 2 });
    appPool = createAppTenantPool(DATABASE_URL ?? '');
    const slug = `disc-${T.slice(0, 8)}`;
    await pool.query('INSERT INTO tenants (id, name, slug) VALUES ($1, $2, $2)', [T, slug]);
    await pool.query('INSERT INTO tenant_settings (tenant_id) VALUES ($1)', [T]);
    await pool.query(
      `INSERT INTO users (id, tenant_id, email, username, password_hash, role)
       VALUES ($1, $2, $3, 'Kasiyer', 'x', 'cashier')`,
      [USER, T, `${slug}@example.com`],
    );
  });

  afterAll(async () => {
    await pool.query('DELETE FROM orders WHERE tenant_id = $1', [T]);
    await pool.query('DELETE FROM users WHERE tenant_id = $1', [T]);
    await pool.query('DELETE FROM tenant_settings WHERE tenant_id = $1', [T]);
    await pool.query('DELETE FROM tenants WHERE id = $1', [T]);
    await Promise.all([pool.end(), appPool.end()]);
  });

  async function order(): Promise<string> {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO orders (id, tenant_id, order_type, status, order_no, total_cents)
       VALUES ($1, $2, 'dine_in', 'open', $3, 10000)`,
      [id, T, no++],
    );
    return id;
  }

  const FULL = {
    discount_type: 'percent',
    discount_value: 10,
    discount_cents: 1000,
    discount_by_name: 'Kasiyer',
    discounted_at: new Date(),
  };

  /** As app_tenant: undefined = written, otherwise the violated constraint. */
  async function set(id: string, values: Record<string, unknown>): Promise<string | undefined> {
    const client = await appPool.connect();
    const assignments = Object.keys(values)
      .map((key, i) => `${key} = $${i + 2}`)
      .join(', ');
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [T]);
      const res = await client.query(`UPDATE orders SET ${assignments} WHERE id = $1`, [
        id,
        ...Object.values(values),
      ]);
      expect(res.rowCount).toBe(1);
      await client.query('COMMIT');
      return undefined;
    } catch (err) {
      await client.query('ROLLBACK');
      if (typeof err === 'object' && err !== null && 'constraint' in err) {
        return String(err.constraint);
      }
      throw err;
    } finally {
      client.release();
    }
  }

  it('an order starts without a discount', async () => {
    const { rows } = await pool.query(
      `SELECT discount_type, discount_value, discount_cents, discount_by_name, discounted_at
         FROM orders WHERE id = $1`,
      [await order()],
    );
    expect(rows).toEqual([
      {
        discount_type: null,
        discount_value: null,
        discount_cents: 0,
        discount_by_name: null,
        discounted_at: null,
      },
    ]);
  });

  it('app_tenant writes, changes and removes a whole discount', async () => {
    const id = await order();
    expect(await set(id, FULL)).toBeUndefined();
    expect(
      await set(id, { discount_type: 'amount', discount_value: 2500, discount_cents: 2500 }),
    ).toBeUndefined();
    // Every item cancelled: the rule stays, its result is nothing.
    expect(await set(id, { discount_cents: 0 })).toBeUndefined();
    expect(
      await set(id, {
        discount_type: null,
        discount_value: null,
        discount_cents: 0,
        discount_by_name: null,
        discounted_at: null,
      }),
    ).toBeUndefined();
  });

  it.each<[string, Record<string, unknown>, string]>([
    ['0 %', { ...FULL, discount_value: 0 }, 'orders_discount_rule_check'],
    ['101 %', { ...FULL, discount_value: 101 }, 'orders_discount_rule_check'],
    [
      'amount 0',
      { ...FULL, discount_type: 'amount', discount_value: 0, discount_cents: 0 },
      'orders_discount_rule_check',
    ],
    ['unknown type', { ...FULL, discount_type: 'coupon' }, 'orders_discount_rule_check'],
    ['negative result', { ...FULL, discount_cents: -1 }, 'orders_discount_cents_check'],
    ['result without a rule', { discount_cents: 100 }, 'orders_discount_cents_check'],
    [
      'more than the entered amount',
      { ...FULL, discount_type: 'amount', discount_value: 500, discount_cents: 501 },
      'orders_discount_cents_check',
    ],
    ['a giver without a discount', { discount_by_user_id: USER }, 'orders_discount_all_or_none'],
    ['no giver',{ ...FULL, discount_by_name: null }, 'orders_discount_all_or_none'],
    ['no time', { ...FULL, discounted_at: null }, 'orders_discount_all_or_none'],
    ['only a name', { discount_by_name: 'Kasiyer' }, 'orders_discount_all_or_none'],
    // NULL makes the range check "unknown", which PostgreSQL lets pass; the
    // all-or-none rule has to catch it.
    ['type without a value', { ...FULL, discount_value: null }, 'orders_discount_all_or_none'],
  ])('refused: %s', async (_name, values, constraint) => {
    expect(await set(await order(), values)).toBe(constraint);
  });

  it('deleting the person keeps the discount and the name', async () => {
    const id = await order();
    expect(await set(id, { ...FULL, discount_by_user_id: USER })).toBeUndefined();
    await pool.query('DELETE FROM users WHERE id = $1', [USER]);
    const { rows } = await pool.query(
      `SELECT discount_by_user_id, discount_by_name, discount_cents, tenant_id
         FROM orders WHERE id = $1`,
      [id],
    );
    expect(rows).toEqual([
      { discount_by_user_id: null, discount_by_name: 'Kasiyer', discount_cents: 1000, tenant_id: T },
    ]);
  });
});
