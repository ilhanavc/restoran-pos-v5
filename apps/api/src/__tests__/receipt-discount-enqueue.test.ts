/**
 * ADR-064 K9 (PR-3) — the discount of a real order on the till and package receipts.
 * Real DB, as `app_tenant` inside `withTenant` (see `receipt-text-enqueue.test.ts`).
 * There is no discount endpoint yet (PR-7), so the rule is written as test data.
 */
import { randomUUID } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createKysely, createPool, withTenant, type DB } from '@restoran-pos/db';
import { applyDiscount, type DiscountRule } from '@restoran-pos/shared-domain';
import { enqueueBillJob } from '../print/enqueue-bill-job.js';
import { enqueuePackingJob } from '../print/enqueue-packing-job.js';
import { ReceiptCanvas } from '../print/raster/canvas-render.js';
import { createAppTenantPool } from './helpers/appTenantPool';

const DB_URL = process.env['DATABASE_URL'];
const TENANT_ID = randomUUID();
const CUSTOMER_ID = randomUUID();
const GIVER = 'İndirimi Yapan Kişi';

interface Item {
  name: string;
  cents: number;
  comped?: boolean;
  cancelled?: boolean;
}
const ITEMS: Item[] = [
  { name: 'Kıymalı Pide', cents: 20000 },
  { name: 'Ayran', cents: 3333 },
];

describe.skipIf(DB_URL === undefined || DB_URL.length === 0)('ADR-064 PR-3 — fişte indirim', () => {
  let db: Kysely<DB>;
  let appDb: Kysely<DB>;
  let orderNo = 800;

  beforeAll(async () => {
    db = createKysely(createPool({ connectionString: DB_URL! }));
    appDb = createKysely(createAppTenantPool(DB_URL ?? ''));
    const slug = `receipt-disc-${TENANT_ID.slice(0, 8)}`;
    await db.insertInto('tenants').values({ id: TENANT_ID, name: 'İndirim Fişi', slug }).execute();
    await db
      .insertInto('tenant_settings')
      .values({ tenant_id: TENANT_ID, timezone: 'Europe/Istanbul' })
      .execute();
    await db
      .insertInto('customers')
      .values({ id: CUSTOMER_ID, tenant_id: TENANT_ID, full_name: 'Test Müşteri' })
      .execute();
  });

  afterAll(async () => {
    for (const table of ['print_jobs', 'payments', 'order_items', 'orders', 'customers', 'tenant_settings'] as const) {
      await db.deleteFrom(table).where('tenant_id', '=', TENANT_ID).execute();
    }
    await db.deleteFrom('tenants').where('id', '=', TENANT_ID).execute();
    await db.destroy();
    await appDb.destroy();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function seedOrder(items: Item[], rule: DiscountRule | null): Promise<string> {
    const id = randomUUID();
    const subtotal = items
      .filter((i) => i.comped !== true && i.cancelled !== true)
      .reduce((s, i) => s + i.cents, 0);
    const { totalCents, discountCents } = applyDiscount(subtotal, rule);
    await db
      .insertInto('orders')
      .values({
        id,
        tenant_id: TENANT_ID,
        order_no: ++orderNo,
        store_date: '2026-12-26',
        order_type: 'takeaway',
        takeaway_stage: 'preparing',
        customer_id: CUSTOMER_ID,
        status: 'open',
        total_cents: totalCents,
        discount_cents: discountCents,
        ...(rule === null
          ? {}
          : {
              discount_type: rule.type,
              discount_value: rule.value,
              discount_by_name: GIVER,
              discounted_at: sql<Date>`now()`,
            }),
      })
      .execute();
    for (const i of items) {
      await db
        .insertInto('order_items')
        .values({
          id: randomUUID(),
          tenant_id: TENANT_ID,
          order_id: id,
          product_name: i.name,
          category_name_snapshot: 'TEST',
          quantity: 1,
          unit_price_cents: i.cents,
          total_cents: i.cents,
          status: i.cancelled === true ? 'cancelled' : 'sent',
          is_comped: i.comped ?? false,
        })
        .execute();
    }
    return id;
  }

  /** Prints for real and returns every text drawn, plus the queued job as text. */
  async function print(kind: 'bill' | 'packing', orderId: string) {
    const rows: string[][] = [];
    const prices: string[] = [];
    for (const method of ['centered', 'left', 'leftRight', 'itemRow'] as const) {
      const original = ReceiptCanvas.prototype[method] as (...a: unknown[]) => unknown;
      vi.spyOn(ReceiptCanvas.prototype, method).mockImplementation(function (
        this: ReceiptCanvas,
        ...args: unknown[]
      ) {
        rows.push(args.filter((a): a is string => typeof a === 'string'));
        if (method === 'itemRow') prices.push(args[2] as string);
        return original.apply(this, args);
      } as never);
    }
    const ok = await withTenant(appDb, TENANT_ID, (trx) =>
      kind === 'bill'
        ? enqueueBillJob(trx, { orderId, tenantId: TENANT_ID, actorUserId: 'test' })
        : enqueuePackingJob(trx, { orderId, tenantId: TENANT_ID, actorUserId: null, trigger: 'auto' }),
    );
    expect(ok).toBe(true);
    const jobs = await db.selectFrom('print_jobs').select('payload').where('tenant_id', '=', TENANT_ID).execute();
    const job = jobs.map((j) => JSON.stringify(j.payload)).find((p) => p.includes(orderId));
    expect(job).toBeDefined();
    const amount = (label: string): string | undefined => rows.find((r) => r[0] === label)?.[1];
    return { rows, prices, job: job!, amount };
  }

  for (const kind of ['bill', 'packing'] as const) {
    describe(kind === 'bill' ? 'kasa fişi' : 'paket fişi', () => {
      it('yüzde indirim: ara toplam − indirim = TUTAR; yapanın adı hiçbir yerde yok', async () => {
        const r = await print(kind, await seedOrder(ITEMS, { type: 'percent', value: 10 }));
        const at = r.rows.findIndex((row) => row[0] === 'Ara Toplam');
        expect(r.rows.slice(at, at + 3)).toEqual([
          ['Ara Toplam', '233,33 ₺'],
          ['İndirim (%10)', '-23,33 ₺'],
          ['TUTAR', '210,00 ₺'],
        ]);
        expect(r.prices).toEqual(['200,00', '33,33']); // the items keep their list price
        expect(JSON.stringify(r.rows)).not.toContain(GIVER);
        expect(r.job).not.toContain(GIVER);
      });

      it('TL indirim hesaptan büyükse yalnız düşülen kadarı yazılır', async () => {
        const r = await print(kind, await seedOrder(ITEMS, { type: 'amount', value: 50000 }));
        expect(r.amount('Ara Toplam')).toBe('233,33 ₺');
        expect(r.amount('İndirim')).toBe('-233,33 ₺');
        expect(r.amount('TUTAR')).toBe('0,00 ₺');
      });

      // What the total leaves out is proven in `orders-discount-total.test.ts`; here: the paper adds up.
      it('ikram ve iptal varken basılan satırların toplamı ara toplama eşittir', async () => {
        const items = [
          ...ITEMS,
          { name: 'Künefe', cents: 9000, comped: true },
          { name: 'Kola', cents: 4000, cancelled: true },
        ];
        const r = await print(kind, await seedOrder(items, { type: 'amount', value: 3333 }));
        expect(r.prices).toEqual(['200,00', '33,33', '0,00']);
        expect(r.amount('Ara Toplam')).toBe('233,33 ₺');
        expect(r.amount('TUTAR')).toBe('200,00 ₺');
      });

      it('indirim yoksa satır da yok', async () => {
        const r = await print(kind, await seedOrder(ITEMS, null));
        expect(r.amount('TUTAR')).toBe('233,33 ₺');
        expect(r.rows.flat().filter((t) => /Ara Toplam|İndirim \(|^İndirim$/.test(t))).toEqual([]);
      });
    });
  }

  it('kasa fişi, kısmi ödeme: Kalan indirimli tutardan hesaplanır', async () => {
    const orderId = await seedOrder(ITEMS, { type: 'percent', value: 10 });
    await db
      .insertInto('payments')
      .values({
        id: randomUUID(),
        tenant_id: TENANT_ID,
        order_id: orderId,
        payment_type: 'cash',
        payment_scope: 'partial',
        amount_cents: 10000,
        idempotency_key: randomUUID(),
      })
      .execute();
    const r = await print('bill', orderId);
    expect(r.amount('TUTAR')).toBe('210,00 ₺');
    expect(r.amount('Tahsil Edilen')).toBe('100,00 ₺');
    expect(r.amount('Kalan')).toBe('110,00 ₺');
  });
});
