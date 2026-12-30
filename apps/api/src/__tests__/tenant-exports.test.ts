import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ExcelJS from 'exceljs';
import type { Express } from 'express';
import { sql, type Kysely } from 'kysely';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createKysely, createPool, type DB } from '@restoran-pos/db';
import { buildApp } from '../app';
import { signAccessToken } from '../auth/jwt';
import { subscriptionCache } from '../subscriptions/cache.js';
import { EXPORT_LABELS } from '../tenant-export/labels.js';
import { createTenantExports, type TenantExports, type TenantExportsDeps } from '../tenant-export/tenant-exports.js';
import { EXPORT_LIMITS } from '../tenant-export/workbook.js';
import { createAppTenantPool } from './helpers/appTenantPool';

/**
 * ADR-066 PR-2 — "Verilerimi indir". The app runs as `app_tenant`, fixtures are
 * written by the superuser. Tenant A has at least one row in every exported table
 * and one of everything K3.4 leaves out; tenant B carries a marker that must never
 * reach A's file.
 */
const DB_URL = process.env['DATABASE_URL'];
const SECRET = 'test-secret-min-32-chars-please-be-long-enough';
const PASSWORD = 'dogru-sifre-1234';
const GONE = 'SILINMIS-KISI';
const FOREIGN = 'BASKA-ISLETME';
/** Child before parent. */
const SEEDED = [
  'tenant_exports', 'refunds', 'payment_items', 'payments', 'order_item_attributes', 'order_items', 'orders',
  'customer_phones', 'customer_addresses', 'customers', 'product_attribute_groups', 'category_attribute_groups',
  'product_variants', 'products', 'attribute_options', 'attribute_groups', 'categories', 'tables', 'areas',
  'audit_logs', 'users', 'tenant_settings',
];

interface Fixture {
  tenant: string;
  users: Record<'admin' | 'cashier' | 'waiter' | 'kitchen', string>;
  username: string;
}

describe.skipIf(!DB_URL)('tenant data export (ADR-066 K3)', () => {
  let db: Kysely<DB>;
  let appDb: Kysely<DB>;
  let hash: string;
  let dir: string;
  let app: Express;
  let exports: TenantExports;
  let a: Fixture;
  let b: Fixture;
  const captureError = vi.fn();
  const logger = { info: vi.fn(), error: vi.fn() };

  beforeAll(async () => {
    db = createKysely(createPool({ connectionString: DB_URL ?? '', max: 3 }));
    appDb = createKysely(createAppTenantPool(DB_URL ?? ''));
    hash = await bcrypt.hash(PASSWORD, 4); // the lowest cost: every request checks the password
    dir = mkdtempSync(join(tmpdir(), 'tenant-export-'));
  });

  beforeEach(async () => {
    captureError.mockClear();
    a = await seed('Köşe Pide');
    b = await seed(FOREIGN);
    start();
  });

  afterEach(async () => {
    await exports.idle();
    subscriptionCache.reset();
    for (const { tenant } of [a, b]) {
      for (const table of SEEDED) {
        await sql`DELETE FROM ${sql.table(table)} WHERE tenant_id = ${tenant}`.execute(db);
      }
      await db.deleteFrom('tenants').where('id', '=', tenant).execute();
    }
    for (const name of readdirSync(dir)) rmSync(join(dir, name));
  });

  afterAll(async () => {
    rmSync(dir, { recursive: true, force: true });
    await appDb.destroy();
    await db.destroy();
  });

  /** A fresh process: new job slot, new password counter. */
  function start(options: Partial<TenantExportsDeps> = {}): void {
    exports = createTenantExports({ db: appDb, dir, logger, captureError, ...options });
    app = build(exports);
  }

  function build(tenantExports: TenantExports | null): Express {
    return buildApp({
      pool: undefined as never,
      db: appDb,
      accessSecret: SECRET,
      agentSecret: SECRET,
      tenantId: a.tenant,
      webOrigin: 'http://localhost:5173',
      tenantExports,
    });
  }

  function bearer(fixture: Fixture, role: keyof Fixture['users'] = 'admin'): string {
    return `Bearer ${signAccessToken({ sub: fixture.users[role], tenant_id: fixture.tenant, role }, SECRET)}`;
  }

  const ask = (fixture: Fixture, body: object = { currentPassword: PASSWORD }): request.Test =>
    request(app).post('/account/exports').set('Authorization', bearer(fixture)).send(body);
  const list = (fixture: Fixture): request.Test =>
    request(app).get('/account/exports').set('Authorization', bearer(fixture));
  const download = (fixture: Fixture, id: string, body: object = { currentPassword: PASSWORD }): request.Test =>
    request(app)
      .post(`/account/exports/${id}/file`)
      .set('Authorization', bearer(fixture))
      .send(body)
      .buffer(true)
      .parse((res, done) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => done(null, Buffer.concat(chunks)));
      });
  const codeOf = (res: request.Response): unknown =>
    (Buffer.isBuffer(res.body) ? JSON.parse(res.body.toString('utf8')) : res.body).error.code;

  async function make(fixture: Fixture): Promise<string> {
    const res = await ask(fixture);
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    await exports.idle();
    return res.body.data.export.id as string;
  }

  const row = (id: string): Promise<{ status: string; row_count: number | null; download_count: number }> =>
    db.selectFrom('tenant_exports').selectAll().where('id', '=', id).executeTakeFirstOrThrow();

  /** Holds a lock until `waiting` sessions wait for one, then runs `meanwhile` and lets go. */
  async function whileHolding<T>(
    lock: ReturnType<typeof sql>,
    waiting: number,
    work: () => Promise<T>,
    meanwhile: () => Promise<void> = () => Promise.resolve(),
  ): Promise<T> {
    let running: Promise<T> | undefined;
    await db.transaction().execute(async (trx) => {
      await lock.execute(trx);
      running = work();
      await vi.waitFor(
        async () => {
          const { rows } = await sql<{ n: number }>`
            SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE wait_event_type = 'Lock' AND datname = current_database()`.execute(db);
          expect(rows[0]?.n).toBe(waiting);
        },
        { timeout: 10_000, interval: 20 },
      );
      await meanwhile();
    });
    return running as Promise<T>;
  }

  /** sheet name → rows as `{ heading: value }`. */
  async function readFile(bytes: Buffer): Promise<{ workbook: ExcelJS.Workbook; sheets: Record<string, Record<string, unknown>[]> }> {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(bytes as unknown as ArrayBuffer);
    const sheets: Record<string, Record<string, unknown>[]> = {};
    for (const sheet of workbook.worksheets) {
      const headings = (sheet.getRow(1).values as unknown[]).slice(1).map(String);
      sheets[sheet.name] = [];
      sheet.eachRow((line, number) => {
        if (number === 1) return;
        sheets[sheet.name]?.push(
          Object.fromEntries(headings.map((heading, i) => [heading, line.getCell(i + 1).value])),
        );
      });
    }
    return { workbook, sheets };
  }

  async function seed(name: string): Promise<Fixture> {
    const tenant = randomUUID();
    const id = Object.fromEntries(
      ['admin', 'cashier', 'waiter', 'kitchen', 'live', 'gone', 'category', 'product', 'oldProduct', 'group', 'option', 'area', 'dineIn', 'merged', 'open', 'goneOrder', 'item', 'goneItem', 'payment', 'voided', 'gonePayment'].map(
        (key) => [key, randomUUID()],
      ),
    ) as Record<string, string>;
    const username = `ayse-${tenant.slice(0, 8)}`;
    await db.transaction().execute(async (trx) => {
      const run = (query: ReturnType<typeof sql>): Promise<unknown> => query.execute(trx);
      await run(sql`INSERT INTO tenants (id, name, slug) VALUES (${tenant}, ${name}, ${`t-${tenant.slice(0, 8)}`})`);
      // Not Istanbul, so that a time written in the server's zone is caught.
      await run(sql`INSERT INTO tenant_settings (tenant_id, timezone, receipt_header_lines) VALUES (${tenant}, 'Asia/Tokyo', ARRAY['Köşe', 'Pide'])`);
      for (const role of ['admin', 'cashier', 'waiter', 'kitchen']) {
        await run(sql`INSERT INTO users (id, tenant_id, role, username, password_hash) VALUES (${id[role]}, ${tenant}, ${role}, ${role === 'admin' ? username : `${role}-${tenant}`}, ${hash})`);
      }
      await run(sql`INSERT INTO customers (id, tenant_id, full_name, note, is_blacklisted, blacklist_reason, deleted_at) VALUES
        (${id['live']}, ${tenant}, ${`Ali Veli ${name}`}, 'acı sevmez', true, 'ödemedi', NULL),
        (${id['gone']}, ${tenant}, ${GONE}, ${GONE}, false, NULL, now())`);
      await run(sql`INSERT INTO customer_phones (id, tenant_id, customer_id, normalized_phone, raw_phone) VALUES
        (gen_random_uuid(), ${tenant}, ${id['live']}, '5321112233', '0532 111 22 33'),
        (gen_random_uuid(), ${tenant}, ${id['live']}, '5329998877', '')`);
      await run(sql`INSERT INTO customer_addresses (id, tenant_id, customer_id, address_line, is_deleted) VALUES
        (gen_random_uuid(), ${tenant}, ${id['live']}, 'Çınar Sk. 5', false),
        (gen_random_uuid(), ${tenant}, ${id['live']}, ${GONE}, true)`);
      await run(sql`INSERT INTO categories (id, tenant_id, name) VALUES (${id['category']}, ${tenant}, 'Pideler')`);
      await run(sql`INSERT INTO products (id, tenant_id, category_id, name, price_cents, sort_order, deleted_at) VALUES
        (${id['product']}, ${tenant}, ${id['category']}, '=1+1', 12550, 1, NULL),
        (${id['oldProduct']}, ${tenant}, ${id['category']}, 'Eski pide', 100, 2, now())`);
      await run(sql`INSERT INTO product_variants (id, tenant_id, product_id, name, price_delta_cents) VALUES (gen_random_uuid(), ${tenant}, ${id['product']}, 'Büyük', 2000)`);
      await run(sql`INSERT INTO attribute_groups (id, tenant_id, name, selection_type) VALUES (${id['group']}, ${tenant}, 'Acı', 'single')`);
      await run(sql`INSERT INTO attribute_options (id, tenant_id, group_id, name) VALUES (${id['option']}, ${tenant}, ${id['group']}, 'Az acı')`);
      await run(sql`INSERT INTO product_attribute_groups (id, tenant_id, product_id, group_id) VALUES (gen_random_uuid(), ${tenant}, ${id['product']}, ${id['group']})`);
      await run(sql`INSERT INTO category_attribute_groups (id, tenant_id, category_id, group_id) VALUES (gen_random_uuid(), ${tenant}, ${id['category']}, ${id['group']})`);
      await run(sql`INSERT INTO areas (id, tenant_id, name) VALUES (${id['area']}, ${tenant}, 'Bahçe')`);
      await run(sql`INSERT INTO tables (id, tenant_id, code, area_id) VALUES (gen_random_uuid(), ${tenant}, 'B1', ${id['area']}), (gen_random_uuid(), ${tenant}, 'X9', NULL)`);
      await run(sql`INSERT INTO orders (id, tenant_id, order_type, status, order_no, store_date, total_cents, note, created_at, customer_id, takeaway_stage, delivery_address_snapshot, delivery_note, waiter_user_id, merged_into_order_id, discount_type, discount_value, discount_cents, discount_by_name, discount_by_user_id, discounted_at) VALUES
        (${id['dineIn']}, ${tenant}, 'dine_in', 'paid', 1, '2026-03-02', 23100, '+90 ara', '2026-03-01 20:30:15.123456Z', NULL, NULL, NULL, NULL, ${id['waiter']}, NULL, 'amount', 2000, 2000, 'eski ad', ${id['admin']}, now()),
        (${id['merged']}, ${tenant}, 'dine_in', 'merged', 2, '2026-03-02', 0, NULL, '2026-03-01 21:00Z', NULL, NULL, NULL, NULL, NULL, ${id['dineIn']}, NULL, NULL, 0, NULL, NULL, NULL),
        (${id['open']}, ${tenant}, 'takeaway', 'open', 3, '2026-03-02', 500, 'zil bozuk', '2026-03-01 22:00Z', ${id['live']}, 'preparing', 'Çınar Sk. 5', 'arka kapı', NULL, NULL, NULL, NULL, 0, NULL, NULL, NULL),
        (${id['goneOrder']}, ${tenant}, 'takeaway', 'paid', 1, '2026-03-03', 7000, ${GONE}, '2026-03-02 20:00Z', ${id['gone']}, 'delivered', ${GONE}, ${GONE}, NULL, NULL, NULL, NULL, 0, NULL, NULL, NULL)`);
      await run(sql`INSERT INTO order_items (id, tenant_id, order_id, product_id, product_name, category_name_snapshot, unit_price_cents, quantity, total_cents, note, created_by_user_id, created_by_name) VALUES
        (${id['item']}, ${tenant}, ${id['dineIn']}, ${id['product']}, '=1+1', 'Pideler', 12550, 2, 25100, '@not', ${id['waiter']}, 'o günkü ad'),
        (${id['goneItem']}, ${tenant}, ${id['goneOrder']}, ${id['product']}, '=1+1', 'Pideler', 7000, 1, 7000, ${GONE}, ${id['admin']}, NULL)`);
      await run(sql`INSERT INTO order_item_attributes (id, tenant_id, order_item_id, attribute_group_id, attribute_option_id, group_name_snapshot, option_name_snapshot, extra_price_cents_snapshot) VALUES (gen_random_uuid(), ${tenant}, ${id['item']}, ${id['group']}, ${id['option']}, 'Acı', 'Az acı', 0)`);
      await run(sql`INSERT INTO payments (id, tenant_id, order_id, payment_type, payment_scope, amount_cents, idempotency_key, note, payer_label, voided_at, void_reason_code, voided_by_user_id, created_by_user_id) VALUES
        (${id['payment']}, ${tenant}, ${id['dineIn']}, 'cash', 'item', 23100, gen_random_uuid(), '-5 TL', 'Ayşe', NULL, NULL, NULL, ${id['admin']}),
        (${id['voided']}, ${tenant}, ${id['dineIn']}, 'card', 'full', 23100, gen_random_uuid(), NULL, NULL, now(), 'wrong_table', ${id['admin']}, NULL),
        (${id['gonePayment']}, ${tenant}, ${id['goneOrder']}, 'cash', 'full', 7000, gen_random_uuid(), ${GONE}, ${GONE}, NULL, NULL, NULL, NULL)`);
      await run(sql`INSERT INTO payment_items (tenant_id, payment_id, order_item_id, quantity, unit_price_cents_snapshot, line_total_cents, payer_label) VALUES
        (${tenant}, ${id['payment']}, ${id['item']}, 2, 11550, 23100, 'Ayşe'),
        (${tenant}, ${id['gonePayment']}, ${id['goneItem']}, 1, 7000, 7000, ${GONE})`);
      await run(sql`INSERT INTO refunds (tenant_id, payment_id, amount_cents, refund_type, reason_code, store_date, idempotency_key) VALUES (${tenant}, ${id['payment']}, 1000, 'cash', 'complaint', '2026-03-04', gen_random_uuid())`);
    });
    return {
      tenant,
      username,
      users: { admin: id['admin'] ?? '', cashier: id['cashier'] ?? '', waiter: id['waiter'] ?? '', kitchen: id['kitchen'] ?? '' },
    };
  }

  describe('who may ask', () => {
    it.each(['cashier', 'waiter', 'kitchen'] as const)('refuses %s on every endpoint', async (role) => {
      const id = await make(a);
      const token = bearer(a, role);

      const answers = await Promise.all([
        request(app).post('/account/exports').set('Authorization', token).send({ currentPassword: PASSWORD }),
        request(app).get('/account/exports').set('Authorization', token),
        request(app).post(`/account/exports/${id}/file`).set('Authorization', token).send({ currentPassword: PASSWORD }),
      ]);

      expect(answers.map((res) => res.status)).toEqual([403, 403, 403]);
      expect((await row(id)).download_count).toBe(0);
    });

    it('needs the own password, and a wrong one makes nothing', async () => {
      const missing = await ask(a, {});
      const wrong = await ask(a, { currentPassword: 'yanlis' });

      expect([missing.status, codeOf(missing)]).toEqual([403, 'USER_CURRENT_PASSWORD_REQUIRED']);
      expect([wrong.status, codeOf(wrong)]).toEqual([403, 'USER_CURRENT_PASSWORD_INVALID']);
      expect((await list(a)).body.data).toEqual({ exports: [], requestsLeft: 3 });
    });

    it('counts wrong passwords together with the refund route', async () => {
      const refund = (): request.Test =>
        request(app)
          .post(`/payments/${randomUUID()}/refunds`)
          .set('Authorization', bearer(a))
          .send({ amountCents: 1, refundType: 'cash', reasonCode: 'other', idempotencyKey: randomUUID(), currentPassword: 'yanlis' });
      for (let i = 0; i < 5; i += 1) expect((await refund()).status).toBe(403);

      const res = await ask(a);

      expect([res.status, codeOf(res)]).toEqual([429, 'AUTH_RATE_LIMITED']);
    });

    it('asks for the own password again at the download', async () => {
      const id = await make(a);

      const missing = await download(a, id, {});
      const wrong = await download(a, id, { currentPassword: 'yanlis' });
      const link = await request(app).get(`/account/exports/${id}/file`).set('Authorization', bearer(a));

      expect([missing.status, codeOf(missing)]).toEqual([403, 'USER_CURRENT_PASSWORD_REQUIRED']);
      expect([wrong.status, codeOf(wrong)]).toEqual([403, 'USER_CURRENT_PASSWORD_INVALID']);
      expect(link.status).toBe(404);
      expect((await row(id)).download_count).toBe(0);
    });

    it('counts wrong passwords of the request and the download together', async () => {
      const id = await make(a);
      for (let i = 0; i < 5; i += 1) expect((await ask(a, { currentPassword: 'yanlis' })).status).toBe(403);

      const res = await download(a, id);

      expect([res.status, codeOf(res)]).toEqual([429, 'AUTH_RATE_LIMITED']);
    });

    it('refuses the download to an admin who was demoted after signing in', async () => {
      const id = await make(a);
      await db.updateTable('users').set({ role: 'cashier' }).where('id', '=', a.users.admin).execute();

      const res = await download(a, id);

      expect([res.status, codeOf(res)]).toEqual([403, 'AUTH_FORBIDDEN']);
    });

    it('lets the admin of a locked tenant ask and download, but not write', async () => {
      subscriptionCache.markLocked(a.tenant);

      const id = await make(a);
      const file = await download(a, id);
      const write = await request(app).post('/areas').set('Authorization', bearer(a)).send({ name: 'Teras' });

      expect(file.status).toBe(200);
      expect([write.status, codeOf(write)]).toEqual([403, 'SUBSCRIPTION_LOCKED']);
    });

    it("answers 404 for another tenant's file", async () => {
      const id = await make(a);

      const res = await download(b, id);

      expect([res.status, codeOf(res)]).toEqual([404, 'EXPORT_NOT_FOUND']);
      expect((await list(b)).body.data.exports).toEqual([]);
      expect((await row(id)).download_count).toBe(0);
    });

    it('says so when no directory is configured', async () => {
      app = build(null);

      const answers = [await ask(a), await list(a), await download(a, randomUUID())];

      expect(answers.map((res) => [res.status, codeOf(res)])).toEqual(Array(3).fill([404, 'EXPORT_NOT_AVAILABLE']));
    });
  });

  describe('the file', () => {
    /** Batches of two rows, so that every table is read in several steps. */
    async function fileOf(fixture: Fixture, limits = { ...EXPORT_LIMITS, batchRows: 2 }): ReturnType<typeof readFile> {
      start({ limits });
      const id = await make(fixture);
      const res = await download(fixture, id);
      expect(res.status).toBe(200);
      return readFile(res.body as Buffer);
    }

    it('has the sheets of K3.2 with exactly the rows of the database', async () => {
      const { sheets } = await fileOf(a);
      // Counted here by hand, not with the generator's own conditions.
      const n = async (table: string, where = 'true'): Promise<number> => {
        const { rows } = await sql<{ n: number }>`SELECT count(*)::int AS n FROM ${sql.table(table)} WHERE tenant_id = ${a.tenant} AND ${sql.raw(where)}`.execute(db);
        return rows[0]?.n ?? 0;
      };
      const expected = {
        Siparişler: await n('orders'),
        'Sipariş ürünleri': (await n('order_items')) + (await n('order_item_attributes')),
        'Platform siparişleri': await n('platform_orders'),
        Ödemeler: (await n('payments')) + (await n('payment_items')),
        İadeler: await n('refunds'),
        Müşteriler: await n('customers', 'deleted_at IS NULL'),
        Telefonlar: await n('customer_phones'),
        Adresler: await n('customer_addresses', 'NOT is_deleted'),
        Kategoriler: await n('categories'),
        'Ürünler ve porsiyonlar': (await n('products')) + (await n('product_variants')),
        Özellikler:
          (await n('attribute_groups')) + (await n('attribute_options')) +
          (await n('product_attribute_groups')) + (await n('category_attribute_groups')),
        'Bölgeler ve masalar': (await n('areas')) + (await n('tables')),
        Personel: await n('users'),
        Ayarlar: 1,
      };

      expect(Object.keys(sheets)).toEqual(['Özet', ...Object.keys(expected)]);
      const { Özet: summary = [], ...topics } = sheets;
      expect(Object.fromEntries(Object.entries(topics).map(([name, rows]) => [name, rows.length]))).toEqual(expected);
      // The summary announces the same numbers.
      const announced = new Map(summary.map((line) => Object.values(line) as [unknown, unknown]));
      expect(Object.keys(expected).map((name) => [name, announced.get(name)])).toEqual(Object.entries(expected));
    });

    it("carries nothing of a deleted customer, a deleted address or another tenant", async () => {
      const { sheets } = await fileOf(a);
      const text = JSON.stringify(sheets);

      expect(text).not.toContain(GONE);
      expect(text).not.toContain(FOREIGN);
      // The blanked order itself is there, with everything that is not personal.
      const order = sheets['Siparişler']?.find((line) => line['Toplam (TL)'] === 70);
      expect(order).toMatchObject({ Durum: 'Ödendi', Müşteri: null, 'Sipariş notu': null, 'Teslimat adresi': null, 'Adres tarifi': null });
      expect(sheets['Ödemeler']?.find((line) => line['Tutar (TL)'] === 70)).toMatchObject({ Ödeyen: null, 'Ödeme notu': null });
      expect(sheets['Ödemeler']?.find((line) => line['Ödenen ürün tutarı (TL)'] === 70)).toMatchObject({ 'Ürünü ödeyen': null });
      expect(sheets['Sipariş ürünleri']?.find((line) => line['Tutar (TL)'] === 70)).toMatchObject({ 'Ürün notu': null });
    });

    it('platform orders: names instead of codes, the rejected ones too (ADR-067)', async () => {
      const { rows: [shop] } = await sql<{ id: string }>`INSERT INTO platform_connections (tenant_id, platform, external_vendor_id) VALUES (${a.tenant}, 'yemeksepeti', 'indir') RETURNING id`.execute(db);
      const insert = (code: string, status: string): Promise<unknown> => sql`
        INSERT INTO platform_orders (tenant_id, connection_id, external_id, external_code, status, delivery_mode, placed_at, sale_total_cents, collect_cents, collect_type, platform_due_cents, items, customer_name, vendor_discount_cents, platform_discount_cents)
        VALUES (${a.tenant}, ${shop!.id}, ${`t-${code}`}, ${code}, ${status}, 'vendor', now(), 9000, 8000, 'cash', 1000, '[]', 'Platform Misafiri', 700, 1000)`.execute(db);
      await insert('42', 'accepted');
      await insert('43', 'rejected');
      await sql`
        INSERT INTO orders (id, tenant_id, order_no, store_date, status, order_type, takeaway_stage, channel, platform_order_id, total_cents)
        SELECT gen_random_uuid(), tenant_id, 9042, '2026-01-02', 'open', 'takeaway', 'preparing', 'yemeksepeti', id, 9000 FROM platform_orders WHERE tenant_id = ${a.tenant} AND external_code = '42'`.execute(db);
      try {
        const { sheets } = await fileOf(a);
        expect(sheets['Platform siparişleri']).toMatchObject([
          { Platform: 'Yemeksepeti', 'Platform sipariş kodu': '42', Durum: 'Kabul edildi', 'Teslim eden': 'Restoran kuryesi', 'Teslimde alınacak (TL)': 80, 'Platform alacağı (TL)': 10, 'Teslimde ödeme türü': 'Nakit', Müşteri: 'Platform Misafiri',
            // Who gave how much of it is not said (Amd8 item 3).
            'Restoran indirimi (TL)': null, 'Platform indirimi (TL)': null, 'Toplam indirim (TL)': 17 },
          { 'Platform sipariş kodu': '43', Durum: 'Reddedildi' },
        ]);
        expect(sheets['Siparişler']?.find((line) => line['Sipariş no'] === 9042)).toMatchObject({ Platform: 'Yemeksepeti', 'Platform sipariş kodu': '42', Müşteri: null });
      } finally {
        await sql`DELETE FROM orders WHERE tenant_id = ${a.tenant} AND order_no = 9042`.execute(db);
        await sql`DELETE FROM platform_orders WHERE tenant_id = ${a.tenant}`.execute(db);
        await sql`DELETE FROM platform_connections WHERE tenant_id = ${a.tenant}`.execute(db);
      }
    });

    it('gives a living customer completely', async () => {
      const { sheets } = await fileOf(a);

      expect(sheets['Müşteriler']).toMatchObject([
        { Müşteri: 'Ali Veli Köşe Pide', 'Müşteri notu': 'acı sevmez', 'Kara listede': 'Evet', 'Kara liste sebebi': 'ödemedi' },
      ]);
      // A phone stored before `raw_phone` existed is not lost.
      expect(sheets['Telefonlar']?.map((line) => line['Telefon']).sort()).toEqual(['0532 111 22 33', '5329998877']);
      expect(sheets['Adresler']).toMatchObject([{ Müşteri: 'Ali Veli Köşe Pide', Adres: 'Çınar Sk. 5' }]);
      expect(sheets['Siparişler']?.find((line) => line['Durum'] === 'Açık')).toMatchObject({
        Müşteri: 'Ali Veli Köşe Pide', 'Teslimat adresi': 'Çınar Sk. 5', 'Adres tarifi': 'arka kapı', 'Sipariş notu': 'zil bozuk',
      });
    });

    it('keeps text that looks like a formula as text', async () => {
      const { workbook, sheets } = await fileOf(a);

      expect(sheets['Sipariş ürünleri']?.[0]).toMatchObject({ Ürün: '=1+1', 'Ürün notu': '@not' });
      expect(sheets['Siparişler']?.[0]).toMatchObject({ 'Sipariş notu': '+90 ara' });
      expect(sheets['Ödemeler']?.some((line) => line['Ödeme notu'] === '-5 TL')).toBe(true);
      for (const sheet of workbook.worksheets) {
        sheet.eachRow((line) =>
          line.eachCell((cell) => {
            expect(cell.formula, cell.address).toBeUndefined();
            // Text format: editing the cell in Excel does not turn it into a formula either.
            if (typeof cell.value === 'string') expect(cell.numFmt, `${sheet.name} ${cell.address}`).toBe('@');
          }),
        );
      }
    });

    it('shows the kuruş of an amount discount', async () => {
      await sql`UPDATE orders SET discount_value = 2050, discount_cents = 2050 WHERE tenant_id = ${a.tenant} AND discount_type = 'amount'`.execute(db);

      const { workbook, sheets } = await fileOf(a);

      expect(sheets['Siparişler']?.[0]).toMatchObject({ 'İndirim değeri': 20.5, 'İndirim (TL)': 20.5 });
      const sheet = workbook.getWorksheet('Siparişler');
      const column = (sheet?.getRow(1).values as unknown[]).indexOf('İndirim değeri');
      expect(sheet?.getRow(2).getCell(column).numFmt).toBe('#,##0.00');
    });

    it('drops the characters an Excel file cannot hold', async () => {
      await sql`UPDATE customers SET note = ${'a\u0001b\uFFFEc\uFFFFd 🍕'} WHERE tenant_id = ${a.tenant} AND deleted_at IS NULL`.execute(db);

      const { sheets } = await fileOf(a);

      expect(sheets['Müşteriler']?.[0]?.['Müşteri notu']).toBe('abcd 🍕');
    });

    it('writes lira, the business time zone, names instead of ids and Turkish words', async () => {
      const { sheets } = await fileOf(a);
      const [first, merged] = sheets['Siparişler'] ?? [];

      expect(first).toMatchObject({
        'Sipariş no': 1, 'Sipariş türü': 'Salon', Durum: 'Ödendi', 'Toplam (TL)': 231, Garson: `waiter-${a.tenant}`,
        'İndirim türü': 'Tutar (TL)', 'İndirim değeri': 20, 'İndirim (TL)': 20, 'İndirim yapan': 'eski ad',
      });
      expect(first?.['Tarih']).toEqual(new Date('2026-03-02T00:00:00Z'));
      // 20:30 UTC on 1 March is 05:30 on 2 March in Tokyo.
      expect((first?.['Açılış zamanı'] as Date).toISOString()).toMatch(/^2026-03-02T05:30:15/);
      expect(merged).toMatchObject({ Durum: 'Birleştirildi', 'Birleştiği sipariş no': 1 });
      expect(merged?.['Birleştiği sipariş tarihi']).toEqual(new Date('2026-03-02T00:00:00Z'));
      expect(sheets['Sipariş ürünleri']?.slice(0, 2)).toMatchObject([
        { 'Sipariş no': 1, Ürün: '=1+1', Kaydeden: 'o günkü ad' },
        { 'Sipariş no': 1, Ürün: '=1+1', Adet: null, Özellik: 'Acı', Seçenek: 'Az acı', 'Ek ücret (TL)': 0 },
      ]);
      expect(sheets['Sipariş ürünleri']?.[2]).toMatchObject({ Kaydeden: a.username });
      expect(sheets['Ödemeler']?.find((line) => line['İptal eden'] !== null)).toMatchObject({ 'İptal eden': a.username, 'İptal sebebi': 'Yanlış masa' });
      expect(sheets['İadeler']).toMatchObject([{ 'Sipariş no': 1, 'İade tutarı (TL)': 10, 'İade sebebi': 'Müşteri şikâyeti' }]);
      expect(sheets['Ürünler ve porsiyonlar']).toMatchObject([
        { Ürün: '=1+1', 'Fiyat (TL)': 125.5, Silinmiş: 'Hayır' },
        { Ürün: '=1+1', Porsiyon: 'Büyük', 'Porsiyon farkı (TL)': 20 },
        { Ürün: 'Eski pide', Silinmiş: 'Evet' },
      ]);
      expect(sheets['Bölgeler ve masalar']).toMatchObject([{ Bölge: 'Bahçe' }, { Bölge: 'Bahçe', Masa: 'B1' }, { Bölge: null, Masa: 'X9' }]);
      expect(sheets['Ayarlar']).toMatchObject([{ 'Saat dilimi': 'Asia/Tokyo', 'Fiş üst metni': 'Köşe\nPide' }]);
      expect(JSON.stringify(sheets)).not.toContain(hash);
    });

    it('adds up to the takings of the report', async () => {
      const { sheets } = await fileOf(a);
      const report = await request(app)
        .get('/reports/kpi/today-revenue?range=custom&from=2026-03-01&to=2026-03-31')
        .set('Authorization', bearer(a));

      const lira = (sheets['Siparişler'] ?? [])
        .filter((line) => line['Durum'] === 'Ödendi')
        .reduce((sum, line) => sum + Number(line['Toplam (TL)']), 0);

      expect(report.status, JSON.stringify(report.body)).toBe(200);
      expect(Math.round(lira * 100)).toBe(30_100);
      expect(report.body.data.totalRevenueCents).toBe(30_100);
    });

    it("continues on a second sheet at Excel's row limit", async () => {
      const { sheets } = await fileOf(a, { ...EXPORT_LIMITS, batchRows: 2, sheetRows: 4 });

      expect(sheets['Siparişler']?.length).toBe(3);
      expect(sheets['Siparişler 2']?.length).toBe(1);
    });
  });

  describe('limits', () => {
    it('gives the file five times, each time on record with counts only', async () => {
      const id = await make(a);

      const statuses: number[] = [];
      for (let i = 0; i < 6; i += 1) statuses.push((await download(a, id)).status);

      expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);
      const audit = await db.selectFrom('audit_logs').select(['event_type', 'payload', 'actor_user_id', 'entity_id'])
        .where('tenant_id', '=', a.tenant).orderBy('created_at').execute();
      const { row_count } = await row(id);
      expect(audit.map((line) => line.event_type)).toEqual(['tenant.export_requested', ...Array(5).fill('tenant.export_downloaded')]);
      expect(audit[0]?.payload).toEqual({});
      expect(audit[5]?.payload).toEqual({ row_count, size_bytes: expect.any(Number), download_no: 5 });
      expect(new Set(audit.map((line) => `${line.actor_user_id} ${line.entity_id}`))).toEqual(new Set([`${a.users.admin} ${id}`]));
    });

    it('sends the file uncached, with its size and a plain name', async () => {
      const res = await download(a, await make(a));

      expect(res.headers).toMatchObject({
        'cache-control': 'no-store',
        'content-length': String((res.body as Buffer).length),
        'content-disposition': expect.stringMatching(/^attachment; filename="verilerim-\d{4}-\d{2}-\d{2}\.xlsx"$/),
      });
    });

    it('takes three requests in 24 hours, also when some of them failed', async () => {
      const first = await make(a);
      await db.updateTable('tenant_exports').set({ status: 'failed' }).where('id', '=', first).execute();
      await make(a);
      await make(a);

      const fourth = await ask(a);

      expect([fourth.status, codeOf(fourth)]).toEqual([429, 'EXPORT_LIMIT_REACHED']);
      await sql`UPDATE tenant_exports SET created_at = now() - interval '25 hours' WHERE id = ${first}`.execute(db);
      expect((await ask(a)).status).toBe(202);
    });

    it('makes one file for two clicks at the same moment', async () => {
      // Both wait at the tenant's lock, so neither has seen the other's row.
      const answers = await whileHolding(
        sql`SELECT pg_advisory_xact_lock(hashtext(${`tenant-export:${a.tenant}`}))`,
        2,
        () => Promise.all([ask(a), ask(a)]),
      );

      expect(answers.map((res) => res.status).sort()).toEqual([202, 409]);
      expect(answers.filter((res) => res.status === 409).map(codeOf)).toEqual(['EXPORT_IN_PROGRESS']);
    });

    it('works on one file at a time for the whole server', async () => {
      await Promise.all([ask(a), ask(b)]);
      let most = 0;
      let done = false;
      void exports.idle().then(() => (done = true));
      while (!done) {
        most = Math.max(most, readdirSync(dir).filter((name) => name.endsWith('.part')).length);
        await new Promise((resolve) => setTimeout(resolve, 2));
      }

      expect(most).toBe(1);
      expect((await list(a)).body.data.exports[0].status).toBe('ready');
      expect((await list(b)).body.data.exports[0].status).toBe('ready');
    });

    it.each([
      ['rows', { ...EXPORT_LIMITS, maxRows: 5 }],
      ['bytes', { ...EXPORT_LIMITS, maxBytes: 500 }],
    ])('refuses too many %s, raises an alarm and leaves no file', async (_, limits) => {
      start({ limits });

      const id = await make(a);

      expect((await row(id)).status).toBe('too_large');
      expect(captureError).toHaveBeenCalledOnce();
      expect(readdirSync(dir)).toEqual([]);
      expect(codeOf(await download(a, id))).toBe('EXPORT_NOT_READY');
    });

    it('writes nothing when the disk is nearly full, and says why in the alarm', async () => {
      start({ limits: { ...EXPORT_LIMITS, reserveBytes: Number.MAX_SAFE_INTEGER } });

      const id = await make(a);

      expect((await row(id)).status).toBe('failed');
      expect(captureError.mock.calls).toEqual([[expect.objectContaining({ message: expect.stringMatching(/Diskte yeterli boş yer yok/) })]]);
      expect(readdirSync(dir)).toEqual([]);
    });

    it('gives up after the time limit and leaves no file', async () => {
      start({ maxDurationMs: 0 });

      const id = await make(a);

      expect((await row(id)).status).toBe('failed');
      expect(readdirSync(dir)).toEqual([]);
    });
  });

  describe('cleaning up', () => {
    it('removes the expired file from the disk and refuses it even before that', async () => {
      const id = await make(a);
      await sql`UPDATE tenant_exports SET expires_at = now() - interval '1 second' WHERE id = ${id}`.execute(db);

      const res = await download(a, id);
      expect([res.status, codeOf(res)]).toEqual([410, 'EXPORT_EXPIRED']);
      expect((await list(a)).body.data.exports[0].status).toBe('expired');
      expect(existsSync(join(dir, `${id}.xlsx`))).toBe(true);
      await exports.cleanUp();

      expect(existsSync(join(dir, `${id}.xlsx`))).toBe(false);
      expect((await row(id)).status).toBe('expired');
    });

    it('removes files without an owner and keeps the rest', async () => {
      const id = await make(a);
      const orphans = [`${randomUUID()}.xlsx`, `${randomUUID()}.part`];
      for (const name of [...orphans, 'baskasinin-dosyasi.txt']) writeFileSync(join(dir, name), 'x');

      await exports.cleanUp();

      expect(readdirSync(dir).sort()).toEqual([`${id}.xlsx`, 'baskasinin-dosyasi.txt'].sort());
      expect((await download(a, id)).status).toBe(200);
    });

    it('closes the job of a process that died, and leaves a living one alone', async () => {
      const dead = randomUUID();
      await db.insertInto('tenant_exports').values({ id: dead, tenant_id: b.tenant, status: 'running' }).execute();
      let id = '';
      let during = '';

      // The living job stands still at `orders` while the cleanup runs.
      await whileHolding(
        sql`LOCK TABLE orders IN ACCESS EXCLUSIVE MODE`,
        1,
        async () => {
          id = (await ask(a)).body.data.export.id as string;
          await exports.idle();
        },
        async () => {
          await exports.cleanUp();
          during = (await row(id)).status;
        },
      );

      expect((await row(dead)).status).toBe('failed');
      expect(during).toBe('running');
      expect((await row(id)).status).toBe('ready');
    });

    it('leaves a job alone that became ready while the cleanup was looking', async () => {
      const id = randomUUID();
      await db.insertInto('tenant_exports').values({ id, tenant_id: b.tenant, status: 'running' }).execute();

      // The cleanup reads "running", then waits for this change to commit.
      await whileHolding(
        sql`UPDATE tenant_exports SET status = 'ready', row_count = 1, size_bytes = 1, expires_at = now() + interval '1 day' WHERE id = ${id}`,
        1,
        () => exports.cleanUp(),
      );

      expect((await row(id)).status).toBe('ready');
    });

    it('stops with the server and starts nothing more', async () => {
      const res = await ask(a);

      await exports.stop();

      expect((await row(res.body.data.export.id as string)).status).not.toBe('ready');
      expect(readdirSync(dir)).toEqual([]);
    });
  });

  describe('database', () => {
    it('lets app_tenant change only the progress of a job, and delete nothing', async () => {
      const id = await make(a);
      const as = (statement: string): Promise<unknown> =>
        appDb.transaction().execute(async (trx) => {
          await sql`SELECT set_config('app.current_tenant_id', ${a.tenant}, true)`.execute(trx);
          return sql.raw(statement).execute(trx);
        });

      await expect(as(`DELETE FROM tenant_exports WHERE id = '${id}'`)).rejects.toMatchObject({ code: '42501' });
      await expect(as(`UPDATE tenant_exports SET created_at = now() WHERE id = '${id}'`)).rejects.toMatchObject({ code: '42501' });
      await expect(as(`UPDATE tenant_exports SET requested_by_user_id = NULL WHERE id = '${id}'`)).rejects.toMatchObject({ code: '42501' });
      await expect(as(`UPDATE tenant_exports SET download_count = 6 WHERE id = '${id}'`)).rejects.toMatchObject({ code: '23514' });
      await expect(as(`INSERT INTO tenant_exports (tenant_id) VALUES ('${b.tenant}')`)).rejects.toMatchObject({ code: '42501' });
    });

    it('has a Turkish word for every code the database allows', async () => {
      const { rows } = await sql<{ name: string; values: string[] }>`
        SELECT c.relname || '.' || a.attname AS name, coalesce(
          (SELECT array_agg(e.enumlabel::text) FROM pg_enum e WHERE e.enumtypid = a.atttypid),
          (SELECT array_agg(m[1]) FROM pg_constraint k, regexp_matches(pg_get_constraintdef(k.oid), '''([a-z_]+)''::text', 'g') m
            WHERE k.conrelid = c.oid AND k.contype = 'c' AND k.conkey @> ARRAY[a.attnum])) AS values
        FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid
        WHERE c.relnamespace = 'public'::regnamespace AND c.relname || '.' || a.attname = ANY(${Object.keys(EXPORT_LABELS)})`.execute(db);
      const words = (codes: readonly string[] | null): string[] => [...new Set(codes ?? [])].sort();

      const inDatabase = Object.fromEntries(rows.map((line) => [line.name, words(line.values)]));

      expect(inDatabase).toEqual({
        ...Object.fromEntries(Object.entries(EXPORT_LABELS).map(([name, labels]) => [name, words(Object.keys(labels))])),
      });
    });
  });
});
