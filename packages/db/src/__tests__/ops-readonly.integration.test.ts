import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql, type Kysely, type Transaction } from 'kysely';
import { createKysely, createPool, type DB } from '../index.js';
import { checkOpsReadonly, readOpsReadonlyFacts } from '../ops-readonly.js';

/** ADR-060 K1 — the read-only diagnosis role sees exactly the listed columns, nothing else. */
const DB_URL = process.env['DATABASE_URL'];

describe.skipIf(DB_URL === undefined || DB_URL.length === 0)('ops_readonly', () => {
  let db: Kysely<DB>;
  const A = randomUUID();
  const CUSTOMER = randomUUID();

  beforeAll(async () => {
    db = createKysely(createPool({ connectionString: DB_URL! }));
    const slug = `ops-${A.slice(0, 8)}`;
    await db.insertInto('tenants').values({ id: A, name: slug, slug }).execute();
    await db.insertInto('customers').values({ id: CUSTOMER, tenant_id: A, full_name: 'Gizli Ad' }).execute();
  });
  afterAll(async () => {
    await db.deleteFrom('customers').where('tenant_id', '=', A).execute();
    await db.deleteFrom('tenants').where('id', '=', A).execute();
    await db.destroy();
  });

  /** Runs in one transaction that is always rolled back. */
  async function inTrx<T>(fn: (trx: Transaction<DB>) => Promise<T>): Promise<T> {
    let result: { value: T } | undefined;
    const undo = new Error('undo');
    await db
      .transaction()
      .execute(async (trx) => {
        result = { value: await fn(trx) };
        throw undo;
      })
      .catch((err: unknown) => {
        if (err !== undo) throw err;
      });
    return result!.value;
  }
  const asOps = <T>(query: string, tenant?: string): Promise<{ rows: T[] }> =>
    inTrx(async (trx) => {
      if (tenant !== undefined) {
        await sql`select set_config('app.current_tenant_id', ${tenant}, true)`.execute(trx);
      }
      await sql`set local role ops_readonly`.execute(trx);
      return sql.raw<T>(query).execute(trx);
    });
  const findingsAfter = (statement: string): Promise<string[]> =>
    inTrx(async (trx) => {
      await sql.raw(statement).execute(trx);
      return checkOpsReadonly(await readOpsReadonlyFacts(trx));
    });

  it('migrated database matches the column list exactly', async () => {
    const facts = await readOpsReadonlyFacts(db);
    expect(facts.readable.length).toBeGreaterThan(100);
    expect(checkOpsReadonly(facts)).toEqual([]);
  });

  it('reads one tenant at a time, and nothing without a chosen tenant', async () => {
    const query = 'select id from customers';
    expect((await asOps<{ id: string }>(query, A)).rows).toEqual([{ id: CUSTOMER }]);
    expect((await asOps(query)).rows).toEqual([]);
  });

  it.each([
    'select full_name from customers',
    'select normalized_phone from customer_phones',
    'select address_line from customer_addresses',
    'select delivery_address_snapshot from orders',
    'select raw_phone from call_logs',
    'select payload from print_jobs',
    'select payload from audit_logs',
    'select password_hash from users',
    'select email from users',
    'select token_hash from refresh_tokens',
    'select * from orders',
    "select id from customers where full_name = 'x'",
    'update orders set order_no = 1',
    'delete from customers',
    "insert into tenants (id, name, slug) values (gen_random_uuid(), 'x', 'x')",
    'create table public.x (id int)',
  ])('refused: %s', async (query) => {
    await expect(asOps(query, A)).rejects.toMatchObject({ code: '42501' });
  });

  it.each([
    ['GRANT SELECT (full_name) ON customers TO ops_readonly', 'izinsiz okuma: customers.full_name'],
    ['GRANT SELECT (event_type) ON platform_events TO ops_readonly', 'izinsiz okuma: platform_events.event_type'],
    ['GRANT INSERT ON orders TO ops_readonly', 'yazma yetkisi: orders: INSERT'],
    ['GRANT CREATE ON SCHEMA public TO ops_readonly', 'yazma yetkisi: schema public: CREATE'],
    ['GRANT UPDATE ON SEQUENCE pgmigrations_id_seq TO ops_readonly', 'yazma yetkisi: sequence pgmigrations_id_seq: UPDATE'],
    ['GRANT EXECUTE ON FUNCTION lock_subscription(uuid) TO ops_readonly', 'fonksiyon yetkisi: lock_subscription(uuid)'],
    ['GRANT app_admin TO ops_readonly', 'ops_readonly başka bir rolün üyesi'],
    ['ALTER ROLE ops_readonly BYPASSRLS', 'ops_readonly yükseltilmiş yetki taşıyor (SUPERUSER/BYPASSRLS/CREATE…)'],
    ['REVOKE SELECT (status) ON orders FROM ops_readonly', 'beklenen okuma yok: orders.status'],
  ])('drift is reported: %s', async (statement, finding) => {
    expect(await findingsAfter(statement)).toContain(finding);
  });
});
