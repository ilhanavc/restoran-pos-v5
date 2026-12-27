/**
 * ADR-066 K4 — acceptance measurement: how long does the single-transaction deletion of a
 * large business take, and does another restaurant feel it? Development tool, never run in
 * production: it refuses any database whose name does not end in `_load`.
 *
 *   createdb pos_purge_load && DATABASE_URL=…/pos_purge_load pnpm --filter @restoran-pos/db migrate
 *   DATABASE_URL=…/pos_purge_load ORDERS=100000 ./node_modules/.bin/tsx scripts/tenant-purge-load.ts
 *
 * Conditions of the ADR: ≤ 5 minutes · the other restaurant never waits for a lock · its
 * p95 is at most 1.2 times what it is without a deletion.
 */
import { randomUUID } from 'node:crypto';
import { createKysely, createPool } from '@restoran-pos/db';
import { writeAudit } from '../src/audit/writeAudit.js';

const url = process.env['DATABASE_URL'] ?? '';
if (!/_load(\?|$)/.test(url)) throw new Error('DATABASE_URL adı _load ile biten bir veritabanını göstermeli');
const ORDERS = Number(process.env['ORDERS'] ?? '100000');
const pool = createPool({ connectionString: url, max: 6 });
const db = createKysely(pool);
const q = (text: string, values: unknown[] = []) => pool.query(text, values);

async function fill(orders: number, closed: boolean): Promise<string> {
  const t = randomUUID();
  await q('INSERT INTO tenants (id, name, slug, deleted_at) VALUES ($1, $2, $2, $3)', [t, `load-${t.slice(0, 8)}`, closed ? new Date(Date.now() - 3 * 86_400_000) : null]);
  await q('INSERT INTO tenant_settings (tenant_id) VALUES ($1)', [t]);
  await q(`INSERT INTO users (id, tenant_id, role, username, password_hash) SELECT gen_random_uuid(), $1, 'waiter', $2 || n, 'x' FROM generate_series(1, 12) n`, [t, `u-${t}-`]);
  await q(`INSERT INTO categories (id, tenant_id, name) VALUES (gen_random_uuid(), $1, 'K')`, [t]);
  await q(`INSERT INTO products (id, tenant_id, category_id, name, price_cents) SELECT gen_random_uuid(), $1, c.id, 'Ü' || n, 1000 FROM categories c, generate_series(1, 200) n WHERE c.tenant_id = $1`, [t]);
  await q(`INSERT INTO customers (id, tenant_id, full_name) SELECT gen_random_uuid(), $1, 'M' || n FROM generate_series(1, $2::int) n`, [t, Math.ceil(orders / 10)]);
  await q(`INSERT INTO customer_phones (id, tenant_id, customer_id, normalized_phone) SELECT gen_random_uuid(), $1, id, '90' || row_number() OVER () FROM customers WHERE tenant_id = $1`, [t]);
  await q(`INSERT INTO customer_addresses (id, tenant_id, customer_id, address_line) SELECT gen_random_uuid(), $1, id, 'A' FROM customers WHERE tenant_id = $1`, [t]);
  await q(`INSERT INTO orders (id, tenant_id, order_no, store_date, status, total_cents, created_at, waiter_user_id)
    SELECT gen_random_uuid(), $1, n, '2025-01-01'::date + (n / 300), 'paid', 3000, now() - interval '300 days', (SELECT id FROM users WHERE tenant_id = $1 LIMIT 1)
      FROM generate_series(1, $2::int) n`, [t, orders]);
  await q(`UPDATE orders o SET status = 'merged', merged_into_order_id = (SELECT id FROM orders WHERE tenant_id = $1 AND order_no = 1 ORDER BY id LIMIT 1) WHERE tenant_id = $1 AND order_no % 100 = 0`, [t]);
  await q(`INSERT INTO order_item_batches (id, tenant_id, order_id, batch_key) SELECT gen_random_uuid(), $1, id, gen_random_uuid() FROM orders WHERE tenant_id = $1`, [t]);
  await q(`INSERT INTO order_items (id, tenant_id, order_id, product_id, product_name, category_name_snapshot, unit_price_cents, total_cents)
    SELECT gen_random_uuid(), $1, o.id, (SELECT id FROM products WHERE tenant_id = $1 LIMIT 1), 'Ü', 'K', 1000, 1000 FROM orders o, generate_series(1, 3) WHERE o.tenant_id = $1`, [t]);
  await q(`INSERT INTO payments (id, tenant_id, order_id, payment_type, payment_scope, amount_cents, idempotency_key) SELECT gen_random_uuid(), $1, id, 'cash', 'full', 3000, gen_random_uuid() FROM orders WHERE tenant_id = $1`, [t]);
  await q('ANALYZE orders, order_items, payments'); // fresh tables: without it the join below may crawl
  await q(`INSERT INTO payment_items (tenant_id, payment_id, order_item_id, quantity, unit_price_cents_snapshot, line_total_cents)
    SELECT $1, p.id, i.id, 1, 1000, 1000 FROM payments p JOIN order_items i ON i.order_id = p.order_id WHERE p.tenant_id = $1`, [t]);
  // Through the one sanctioned writer, a few at a time (the pool holds six).
  let left = orders * 2;
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (left-- > 0) await writeAudit(db, { tenantId: t, eventType: 'order.paid', rawPayload: {} });
  }));
  await q(`INSERT INTO print_jobs (id, tenant_id, status) SELECT gen_random_uuid(), $1, 'success' FROM generate_series(1, $2::int)`, [t, Math.ceil(orders / 10)]);
  await q(`INSERT INTO call_logs (id, tenant_id, normalized_phone, status) SELECT gen_random_uuid(), $1, '90', 'completed' FROM generate_series(1, $2::int)`, [t, Math.ceil(orders / 50)]);
  await q(
    `INSERT INTO tenant_subscriptions (tenant_id, status, locked_at, lock_reason) VALUES ($1, $2, $3, $4)`,
    closed ? [t, 'locked', new Date(Date.now() - 200 * 86_400_000), 'trial_expired'] : [t, 'complimentary', null, null],
  );
  if (closed) {
    await q(`INSERT INTO tenant_closures (tenant_id, locked_at, tenant_created_at, notice_30_sent_at, notice_30_via, notice_7_sent_at, notice_7_via, purge_due_at, confirmed_at, confirmed_by, closed_at)
      SELECT $1, locked_at, now(), now() - interval '120 days', 'email', now() - interval '97 days', 'email', now() - interval '90 days', now() - interval '80 days', 'yuk', now() - interval '3 days'
        FROM tenant_subscriptions WHERE tenant_id = $1`, [t]);
  }
  return t;
}

/** What a till does all day: an order with three items, then its payment. */
async function oneSale(tenant: string, no: number): Promise<number> {
  const c = await pool.connect();
  const started = performance.now();
  try {
    await c.query('BEGIN');
    await c.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [tenant]);
    await c.query('SET LOCAL ROLE app_tenant');
    const order = randomUUID();
    await c.query(`INSERT INTO orders (id, tenant_id, order_no, store_date, status, total_cents) VALUES ($1, $2, $3, CURRENT_DATE, 'open', 3000)`, [order, tenant, no]);
    await c.query(`INSERT INTO order_items (id, tenant_id, order_id, product_id, product_name, category_name_snapshot, unit_price_cents, total_cents)
      SELECT gen_random_uuid(), $1, $2, (SELECT id FROM products WHERE tenant_id = $1 LIMIT 1), 'Ü', 'K', 1000, 1000 FROM generate_series(1, 3)`, [tenant, order]);
    await c.query(`INSERT INTO payments (id, tenant_id, order_id, payment_type, payment_scope, amount_cents, idempotency_key) VALUES (gen_random_uuid(), $1, $2, 'cash', 'full', 3000, gen_random_uuid())`, [tenant, order]);
    await c.query(`UPDATE orders SET status = 'paid' WHERE tenant_id = $1 AND id = $2`, [tenant, order]);
    await c.query(`SELECT sum(amount_cents) FROM payments WHERE tenant_id = $1 AND order_id = $2`, [tenant, order]);
    await c.query('COMMIT');
    return performance.now() - started;
  } finally {
    c.release();
  }
}
let saleNo = 1_000_000;
async function sellWhile(tenant: string, active: () => boolean): Promise<number[]> {
  const times: number[] = [];
  while (active()) {
    times.push(await oneSale(tenant, (saleNo += 1)));
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  return times.sort((a, b) => a - b);
}
const at = (times: number[], p: number): string => (times[Math.min(times.length - 1, Math.floor(times.length * p))] ?? 0).toFixed(1);

const target = await fill(ORDERS, true);
const other = await fill(20_000, false);
await q('ANALYZE');
await q('CHECKPOINT');

const until = Date.now() + 15_000;
const quiet = await sellWhile(other, () => Date.now() < until);

const lsn = (await q('SELECT pg_current_wal_lsn() AS l')).rows[0].l as string;
let running = true;
let lockWaits = 0;
const watcher = (async () => {
  while (running) {
    const { rows } = await q(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
    lockWaits += rows[0].n as number;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
})();
const job = await pool.connect();
const started = Date.now();
const deletion = (async () => {
  await job.query('BEGIN');
  await job.query(`SET LOCAL statement_timeout = '15min'`);
  await job.query('SET LOCAL ROLE cron_purger');
  const { rows } = await job.query('SELECT tenant_purge_run($1, 90) AS counts', [target]);
  await job.query('COMMIT');
  return rows[0].counts as Record<string, number>;
})().finally(() => { running = false; });
const busy = await sellWhile(other, () => running);
const counts = await deletion;
const seconds = (Date.now() - started) / 1000;
await watcher;
job.release();
const wal = (await q('SELECT pg_wal_lsn_diff(pg_current_wal_lsn(), $1)::bigint AS b', [lsn])).rows[0].b as string;

console.log(JSON.stringify({
  orders: ORDERS,
  deletedRows: Object.values(counts).reduce((a, b) => a + b, 0),
  seconds,
  walMb: Math.round(Number(wal) / 1e6),
  lockWaitsSeen: lockWaits,
  saleMsWithout: { n: quiet.length, p50: at(quiet, 0.5), p95: at(quiet, 0.95), max: at(quiet, 1) },
  saleMsDuring: { n: busy.length, p50: at(busy, 0.5), p95: at(busy, 0.95), max: at(busy, 1) },
}, null, 2));
await pool.end();
