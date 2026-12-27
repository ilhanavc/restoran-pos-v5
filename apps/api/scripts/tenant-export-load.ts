/**
 * ADR-066 K3.12 — load gate of "Verilerimi indir": makes a tenant with 200 000 rows
 * and measures the event loop delay of this process (= the API's) while its file is
 * written. p99 above 50 ms → the generator has to move to a worker thread.
 *
 *   DATABASE_URL=…/pos_test… npx tsx scripts/tenant-export-load.ts
 *
 * Runs only on a database whose name starts with `pos_test`; removes what it made.
 */
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { sql } from 'kysely';
import { createKysely, createPool } from '@restoran-pos/db';
import { writeTenantWorkbook } from '../src/tenant-export/workbook.js';

const ORDERS = 40_000;
const LIMIT_MS = 50;

const connectionString = process.env['DATABASE_URL'] ?? '';
if (!/^\/pos_test/.test(connectionString === '' ? '' : new URL(connectionString).pathname)) {
  throw new Error('DATABASE_URL yalnız pos_test ile başlayan bir veritabanını gösterebilir');
}

const print = (line: string): void => void process.stdout.write(`${line}\n`);
const ms = (nanoseconds: number): string => (nanoseconds / 1e6).toFixed(1);

async function measure(work: () => Promise<unknown>): Promise<{ text: string; p99: number }> {
  const delay = monitorEventLoopDelay({ resolution: 5 });
  delay.enable();
  await work();
  delay.disable();
  const p99 = delay.percentile(99);
  return { text: `p50 ${ms(delay.percentile(50))} ms · p99 ${ms(p99)} ms · en çok ${ms(delay.max)} ms`, p99: p99 / 1e6 };
}

const db = createKysely(createPool({ connectionString, max: 2, statementTimeoutMillis: 120_000 }));
const tenant = randomUUID();
const dir = await mkdtemp(join(tmpdir(), 'tenant-export-load-'));
try {
  await db.transaction().execute(async (trx) => {
    const run = (query: ReturnType<typeof sql>): Promise<unknown> => query.execute(trx);
    await run(sql`INSERT INTO tenants (id, name, slug) VALUES (${tenant}, 'Yük', ${`yuk-${tenant.slice(0, 8)}`})`);
    await run(sql`INSERT INTO tenant_settings (tenant_id) VALUES (${tenant})`);
    await run(sql`INSERT INTO categories (id, tenant_id, name) VALUES (${tenant}, ${tenant}, 'Pide')`);
    await run(sql`INSERT INTO products (id, tenant_id, category_id, name, price_cents)
      VALUES (${tenant}, ${tenant}, ${tenant}, 'Kıymalı pide', 25000)`);
    await run(sql`INSERT INTO orders (id, tenant_id, order_type, status, order_no, store_date, total_cents, note, table_code_snapshot, area_name_snapshot, created_at)
      SELECT gen_random_uuid(), ${tenant}, 'dine_in', 'paid', n, DATE '2026-01-01' + n / 200, 62500, 'Az pişmiş olsun, soğan istemiyor', 'M' || n % 25, 'Salon',
             TIMESTAMPTZ '2026-01-01 09:00Z' + n * interval '7 minutes'
      FROM generate_series(1, ${ORDERS}::int) n`);
    await run(sql`INSERT INTO order_items (id, tenant_id, order_id, product_id, product_name, category_name_snapshot, unit_price_cents, quantity, total_cents, note, created_by_name, created_at)
      SELECT gen_random_uuid(), ${tenant}, o.id, ${tenant}, 'Kıymalı pide', 'Pide', 12500, 2, 25000, 'Bol limon', 'ayse', o.created_at
      FROM orders o, generate_series(1, 3) WHERE o.tenant_id = ${tenant}`);
    await run(sql`INSERT INTO payments (id, tenant_id, order_id, payment_type, payment_scope, amount_cents, idempotency_key, created_at)
      SELECT gen_random_uuid(), ${tenant}, id, 'cash', 'full', 62500, gen_random_uuid(), created_at FROM orders WHERE tenant_id = ${tenant}`);
  });
  await sql`ANALYZE orders, order_items, payments`.execute(db);

  const idle = await measure(() => sleep(5_000));
  print(`boşta:     ${idle.text}`);
  let peak = 0;
  const memory = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 100);
  const startedAt = Date.now();
  let result = { rowCount: 0, sizeBytes: 0 };
  const busy = await measure(async () => {
    result = await writeTenantWorkbook(db, tenant, join(dir, 'load.xlsx'), AbortSignal.timeout(600_000));
  });
  clearInterval(memory);
  print(`üretirken: ${busy.text}`);
  print(
    `${result.rowCount} satır · ${(result.sizeBytes / 1e6).toFixed(1)} MB · ${((Date.now() - startedAt) / 1000).toFixed(1)} sn · en yüksek bellek ${Math.round(peak / 1e6)} MB`,
  );
  print(busy.p99 > LIMIT_MS ? `KAPI GEÇİLMEDİ: p99 ${LIMIT_MS} ms üstünde` : 'Kapı geçildi');
  if (busy.p99 > LIMIT_MS) process.exitCode = 1;
} finally {
  await rm(dir, { recursive: true, force: true });
  for (const table of ['payments', 'order_items', 'orders', 'products', 'categories', 'tenant_settings']) {
    await sql`DELETE FROM ${sql.table(table)} WHERE tenant_id = ${tenant}`.execute(db);
  }
  await db.deleteFrom('tenants').where('id', '=', tenant).execute();
  await db.destroy();
}
