/**
 * ADR-067 K9 — what a guest of a delivery platform is and wrote is gone after 30 days; the sale
 * stays. Runs under the REAL role (`cron_purger`).
 */
import { randomUUID } from 'node:crypto';
import type { Kysely } from 'kysely';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createKysely, readPlatformBoard, withTenant, type DB } from '@restoran-pos/db';
import { runRetentionWatchdog } from '../../cron/retention-watchdog.js';
import { purgePlatformOrderContacts } from '../../cron/ttl-cleanup.js';
import { createAppTenantPool } from '../helpers/appTenantPool';
import { createCronPurgerPool } from '../helpers/cronPurgerPool';

const DATABASE_URL = process.env['DATABASE_URL'];
const describeDb = DATABASE_URL ? describe : describe.skip;

describeDb('personal data of platform orders (ADR-067 K9)', () => {
  let pool: Pool;
  let cronPool: Pool;
  let cronDb: Kysely<DB>;
  let appPool: Pool;
  let appDb: Kysely<DB>;
  const [T, CLOSED] = [randomUUID(), randomUUID()];
  const connection = new Map<string, string>([[T, randomUUID()], [CLOSED, randomUUID()]]);
  const LINE = { kind: 'food', externalProductId: 'p1', name: 'Pide', quantity: 1, unitPriceCents: 1000, note: 'zile basmayın', options: [{ kind: 'extra', name: 'Kaşar', quantity: 1 }], orderItemId: 'x' };
  const PLAIN = { ...LINE, name: 'Ayran', note: null };

  async function order(tenantId: string, age: string, over: { status?: string; items?: unknown[] } = {}): Promise<string> {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO platform_orders (id, tenant_id, connection_id, external_id, external_code, status, delivery_mode, placed_at, sale_total_cents, collect_cents, platform_due_cents,
         items, customer_name, customer_phone, delivery_address, delivery_directions, customer_note, callback_urls, created_at, updated_at)
       VALUES ($1::uuid, $2, $3, $1::uuid::text, '42', $4, 'vendor', now(), 1000, 0, 1000, $5, 'Ayşe', '0555', 'Gizli Sokak', 'arka kapı', 'acele', '{"accepted": "https://x.example/1"}',
         now() - $6::interval, now() - $6::interval)`,
      [id, tenantId, connection.get(tenantId), over.status ?? 'expired', JSON.stringify(over.items ?? [LINE, PLAIN]), age],
    );
    return id;
  }
  const read = async (id: string): Promise<Record<string, unknown>> => (await pool.query('SELECT * FROM platform_orders WHERE id = $1', [id])).rows[0] as Record<string, unknown>;
  const purge = (): Promise<void> => purgePlatformOrderContacts({ pool: cronPool, db: cronDb });

  beforeAll(async () => {
    pool = new Pool({ connectionString: DATABASE_URL, max: 2 });
    cronPool = createCronPurgerPool(DATABASE_URL ?? '');
    cronDb = createKysely(cronPool);
    appPool = createAppTenantPool(DATABASE_URL ?? '');
    appDb = createKysely(appPool);
    for (const id of [T, CLOSED]) {
      await pool.query('INSERT INTO tenants (id, name, slug) VALUES ($1, $2, $2)', [id, `pc-${id.slice(0, 8)}`]);
      await pool.query(`INSERT INTO platform_connections (id, tenant_id, platform, external_vendor_id) VALUES ($1, $2, 'yemeksepeti', 'v')`, [connection.get(id), id]);
    }
    await pool.query('UPDATE tenants SET deleted_at = now() WHERE id = $1', [CLOSED]);
  });
  beforeEach(async () => {
    await pool.query('DELETE FROM platform_orders WHERE tenant_id = ANY($1)', [[T, CLOSED]]);
    await pool.query(`DELETE FROM audit_logs WHERE tenant_id IS NULL AND payload->>'table' = 'platform_orders'`);
  });
  afterAll(async () => {
    await pool.query('DELETE FROM platform_orders WHERE tenant_id = ANY($1)', [[T, CLOSED]]);
    await pool.query('DELETE FROM platform_connections WHERE tenant_id = ANY($1)', [[T, CLOSED]]);
    await pool.query('DELETE FROM tenants WHERE id = ANY($1)', [[T, CLOSED]]);
    await pool.query(`DELETE FROM audit_logs WHERE tenant_id IS NULL AND payload->>'table' = 'platform_orders'`);
    await Promise.all([pool.end(), cronPool.end(), appPool.end()]);
  });

  it('31 days old: everything personal is empty, the products and the money are not; 29 days old: untouched', async () => {
    const [old, young, closed] = [await order(T, '31 days'), await order(T, '29 days'), await order(CLOSED, '31 days')];
    await purge();
    for (const id of [old, closed]) {
      expect(await read(id)).toMatchObject({
        customer_name: null, customer_phone: null, delivery_address: null, delivery_directions: null, customer_note: null, callback_urls: null,
        contact_purged_at: expect.any(Date) as Date, items: [{ ...LINE, note: null }, PLAIN], sale_total_cents: 1000, external_code: '42', status: 'expired',
      });
    }
    expect(await read(young)).toMatchObject({ customer_name: 'Ayşe', items: [LINE, PLAIN], contact_purged_at: null });
    const trace = async (): Promise<unknown[]> =>
      (await pool.query(`SELECT payload->>'deleted_count' AS n, payload->>'operation' AS how FROM audit_logs WHERE tenant_id IS NULL AND payload->>'table' = 'platform_orders' ORDER BY created_at`)).rows;
    expect(await trace()).toEqual([{ n: '2', how: 'anonymize' }]);
    // Emptied once; the next night has nothing to do.
    const at = (await read(old))['contact_purged_at'];
    await purge();
    expect((await read(old))['contact_purged_at']).toEqual(at);
    expect(await trace()).toEqual([{ n: '2', how: 'anonymize' }, { n: '0', how: 'anonymize' }]);
  });

  it('an order without products does not stop the others', async () => {
    const [empty, old] = [await order(T, '40 days', { items: [] }), await order(T, '31 days')];
    await purge();
    expect(await read(empty)).toMatchObject({ customer_name: null, items: [] });
    expect(await read(old)).toMatchObject({ customer_name: null });
  });

  it('a month-old warning does not come back to the counter screen', async () => {
    const [old, today] = [await order(T, '31 days'), await order(T, '1 minute')];
    const shown = async (): Promise<string[]> => (await withTenant(appDb, T, (trx) => readPlatformBoard(trx, T))).rows.map((r) => r.id);
    expect(await shown()).toEqual([today]);
    await purge();
    // The clean-up has touched the row just now.
    expect(Date.now() - ((await read(old))['updated_at'] as Date).getTime()).toBeLessThan(60_000);
    expect(await shown()).toEqual([today]);
  });

  it('the watchdog: a night that emptied nothing alarms only when something was overdue', async () => {
    const about = async (): Promise<string[]> => (await runRetentionWatchdog({ pool: cronPool, db: cronDb })).filter((a) => a.includes("'platform_orders'"));
    expect((await about())[0]).toContain('BIRAKMADI');
    await purge();
    expect(await about()).toEqual([]);
    // Turned 30 days old after last night's run: not late yet.
    await order(T, '30 days 12 hours');
    expect(await about()).toEqual([]);
    await order(T, '32 days');
    expect((await about())[0]).toContain('deleted_count=0');
    await purge();
    expect(await about()).toEqual([]);
  });

  it('the job cannot read who the guest was, nor change an amount', async () => {
    const id = await order(T, '31 days');
    for (const sql of ['SELECT customer_name FROM platform_orders', 'SELECT customer_phone FROM platform_orders', `UPDATE platform_orders SET sale_total_cents = 1 WHERE id = '${id}'`, 'DELETE FROM platform_orders']) {
      await expect(cronPool.query(sql)).rejects.toMatchObject({ code: '42501' });
    }
  });
});
