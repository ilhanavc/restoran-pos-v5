/**
 * ADR-041 (Tenant İzolasyon — Defense-in-Depth) Faz 1 entegrasyon testleri.
 *
 * F1 KAPSAMI: yalnız altyapı. Henüz RLS policy YOK → davranış birebir aynı.
 * Bu dosya F2-F4'te aile-aile cross-tenant izolasyon matrisiyle BÜYÜYECEK
 * (her RLS-açılan tablo bir satır ekler; RLS'siz tablo merge edilmez — DoD).
 *
 * F1'de kanıtlanan invariant'lar:
 *  1. withTenant içinde current_setting('app.current_tenant_id', true) === tenantId.
 *  2. is_local=true → transaction dışında (havuzdaki client) context BOŞ döner
 *     (pool-sızıntısı yok; session-level SET kullanılmıyor).
 *  3. Geçersiz tenantId fail-fast (transaction hiç açılmaz).
 *  4. app_tenant (uygulama rolü, NOBYPASSRLS) grant kanıtı: RLS'siz `tenants`'ta
 *     yalnız SELECT (ADR-054 K1 — INSERT/UPDATE/DELETE geri alındı).
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { createPool, createKysely, withTenant, type DB } from '@restoran-pos/db';
import type { Kysely, Transaction } from 'kysely';
import type { Pool } from 'pg';
import { createAppTenantPool } from './helpers/appTenantPool';
import { resolveTenantTimezone } from '../routes/reports/tz';
import { getTenantInfo } from '../utils/tenant-info';
import { resolveOrderListTimezone } from '../routes/orders';
import { resolveCallerStationUserId } from '../realtime/caller-station-lookup';

const DB_URL = process.env['DATABASE_URL'];
const TENANT_A = randomUUID();

interface Ctx {
  pool: Pool;
  db: Kysely<DB>;
}
const ctx: Partial<Ctx> = {};

describe.skipIf(DB_URL === undefined || DB_URL.length === 0)(
  'ADR-041 F1 — tenant context altyapısı',
  () => {
    beforeAll(async () => {
      const pool = createPool({ connectionString: DB_URL ?? '' });
      ctx.pool = pool;
      ctx.db = createKysely(pool);
      // Grant kanıtı için tenant satırı (FK bağımlılığı olmadan izole).
      await ctx.db
        .insertInto('tenants')
        .values({
          id: TENANT_A,
          name: `iso-${TENANT_A.slice(0, 8)}`,
          slug: `iso-${TENANT_A.slice(0, 8)}`,
        })
        .execute();
    });

    afterAll(async () => {
      if (ctx.db && ctx.pool) {
        await ctx.db.deleteFrom('tenants').where('id', '=', TENANT_A).execute();
        await ctx.pool.end();
      }
    });

    it('withTenant içinde current_setting beklenen tenantId döner', async () => {
      const db = ctx.db!;
      const value = await withTenant(db, TENANT_A, async (trx) => {
        const row = await sql<{ v: string | null }>`
          select current_setting('app.current_tenant_id', true) as v
        `.execute(trx);
        return row.rows[0]?.v ?? null;
      });
      expect(value).toBe(TENANT_A);
    });

    it('is_local kanıtı: aynı bağlantı (max:1) yeniden kullanılınca context boş', async () => {
      // KRİTİK: max:1 havuz → withTenant'ın kullandığı fiziksel bağlantı, sonraki
      // "dışarıdaki" sorguda GARANTİ yeniden kullanılır. Böylece boş sonuç yalnız
      // is_local=true reset'ini kanıtlar. (Default max:10 havuzda dışarı sorgusu
      // farklı — hiç dokunulmamış — bağlantıya düşüp "vakum-yeşil" verebilirdi;
      // session-level SET sızıntısı o hâlde yakalanmazdı — security-review MED.)
      const pool1 = createPool({ connectionString: DB_URL ?? '', max: 1 });
      const db1 = createKysely(pool1);
      try {
        // withTenant context'i set eder + COMMIT'te is_local ile sıfırlar.
        await withTenant(db1, TENANT_A, async () => undefined);
        // AYNI bağlantıda düz sorgu: is_local reset çalışıyorsa boş; session-level
        // SET sızıntısı olsaydı bu tek bağlantı kirli kalır → TENANT_A dönerdi.
        const outside = await sql<{ v: string | null }>`
          select current_setting('app.current_tenant_id', true) as v
        `.execute(db1);
        const v = outside.rows[0]?.v ?? null;
        expect(v === null || v === '').toBe(true);
      } finally {
        await pool1.end();
      }
    });

    it('iç içe çağrı dış işleme katılır (birlikte geri alınır); farklı işletme reddedilir', async () => {
      const db = ctx.db!;
      const areaId = randomUUID();
      await expect(
        withTenant(db, TENANT_A, async (outer) => {
          await withTenant(outer, TENANT_A, (inner) =>
            inner
              .insertInto('areas')
              .values({ id: areaId, tenant_id: TENANT_A, name: `iç-${areaId.slice(0, 6)}` })
              .execute(),
          );
          throw new Error('geri al');
        }),
      ).rejects.toThrow('geri al');
      const rows = await db.selectFrom('areas').select('id').where('id', '=', areaId).execute();
      expect(rows).toEqual([]);

      await expect(
        withTenant(db, TENANT_A, (outer) => withTenant(outer, randomUUID(), async () => 1)),
      ).rejects.toThrow(TypeError);
    });

    it('geçersiz tenantId fail-fast (transaction açılmaz)', async () => {
      const db = ctx.db!;
      await expect(withTenant(db, 'not-a-uuid', async () => 1)).rejects.toThrow(
        TypeError,
      );
      await expect(withTenant(db, '', async () => 1)).rejects.toThrow(TypeError);
    });

    it('app_tenant rolü grant kanıtı (ADR-054 K1): tenants yalnız SELECT, yazma yok', async () => {
      const db = ctx.db!;
      const priv = await sql<{
        can_select: boolean;
        can_insert: boolean;
        can_update: boolean;
        can_delete: boolean;
      }>`
        select
          has_table_privilege('app_tenant', 'public.tenants', 'SELECT') as can_select,
          has_table_privilege('app_tenant', 'public.tenants', 'INSERT') as can_insert,
          has_table_privilege('app_tenant', 'public.tenants', 'UPDATE') as can_update,
          has_table_privilege('app_tenant', 'public.tenants', 'DELETE') as can_delete
      `.execute(db);
      expect(priv.rows[0]).toEqual({
        can_select: true,
        can_insert: false,
        can_update: false,
        can_delete: false,
      });
    });

    it('app_tenant rolü davranışsal kanıt: SET LOCAL ROLE ile SELECT çalışır (RLS yok)', async () => {
      const db = ctx.db!;
      // Tek transaction içinde app_tenant'ın gerçek runtime yetkisini kanıtla:
      // SET LOCAL ROLE app_tenant → o rolün privilege'larıyla SELECT. RLS henüz
      // yok → satır görünür (grant + erişim çalışıyor). is_local: COMMIT'te reset.
      const count = await db.transaction().execute(async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        const res = await sql<{ n: number }>`
          select count(*)::int as n from tenants where id = ${TENANT_A}
        `.execute(trx);
        return res.rows[0]?.n ?? 0;
      });
      expect(count).toBe(1);
    });
  },
);

/**
 * ADR-041 F2 — PİLOT RLS cross-tenant izolasyon matrisi (`tables` + `areas`).
 *
 * ⚠️ Süperuser tuzağı: testler `postgres` süperuser bağlantısıyla koşar →
 * süperuser RLS'i BYPASS eder. RLS'i GERÇEKTEN sınamak için sorgular
 * `SET LOCAL ROLE app_tenant` (NOBYPASSRLS runtime rolü) altında koşturulur.
 * Aksi halde test RLS'i hiç exercise etmez → sahte-yeşil.
 *
 * Ön-koşul: migration 054 (RLS ENABLE+FORCE+policy) pos_test'te koşmuş olmalı.
 * Seed satırları süperuser (BYPASSRLS) ile yazılır — bilerek; izolasyon yalnız
 * app_tenant rolü altında beklenir.
 */
describe.skipIf(DB_URL === undefined || DB_URL.length === 0)(
  'ADR-041 F2 — pilot RLS izolasyonu (tables + areas)',
  () => {
    const T_A = randomUUID();
    const T_B = randomUUID();
    const TABLE_A = randomUUID();
    const TABLE_B = randomUUID();
    const AREA_A = randomUUID();
    const AREA_B = randomUUID();

    const rlsCtx: Partial<Ctx> = {};

    /**
     * Verilen (opsiyonel) tenant context'i is_local set_config ile enjekte eder,
     * ardından `SET LOCAL ROLE app_tenant` ile rolü RLS'e-tabi role düşürür ve
     * `fn`'i o transaction'da koşar. `tenantId === null` → context set edilmez
     * (fail-closed / boş-context senaryosu).
     */
    async function asAppTenant<T>(
      db: Kysely<DB>,
      tenantId: string | null,
      fn: (trx: Transaction<DB>) => Promise<T>,
    ): Promise<T> {
      return db.transaction().execute(async (trx) => {
        if (tenantId !== null) {
          await sql`select set_config('app.current_tenant_id', ${tenantId}, true)`.execute(
            trx,
          );
        }
        await sql`set local role app_tenant`.execute(trx);
        return fn(trx);
      });
    }

    beforeAll(async () => {
      const pool = createPool({ connectionString: DB_URL ?? '' });
      rlsCtx.pool = pool;
      rlsCtx.db = createKysely(pool);
      const db = rlsCtx.db;
      // Seed (süperuser → RLS bypass): iki tenant + her birine 1 masa + 1 bölge.
      await db
        .insertInto('tenants')
        .values([
          { id: T_A, name: `rls-a-${T_A.slice(0, 8)}`, slug: `rls-a-${T_A.slice(0, 8)}` },
          { id: T_B, name: `rls-b-${T_B.slice(0, 8)}`, slug: `rls-b-${T_B.slice(0, 8)}` },
        ])
        .execute();
      await db
        .insertInto('tables')
        .values([
          { id: TABLE_A, tenant_id: T_A, code: 'RA1' },
          { id: TABLE_B, tenant_id: T_B, code: 'RB1' },
        ])
        .execute();
      await db
        .insertInto('areas')
        .values([
          { id: AREA_A, tenant_id: T_A, name: 'Bölge A' },
          { id: AREA_B, tenant_id: T_B, name: 'Bölge B' },
        ])
        .execute();
    });

    afterAll(async () => {
      if (rlsCtx.db && rlsCtx.pool) {
        // Süperuser cleanup (RLS bypass): önce çocuk satırlar, sonra tenants.
        await rlsCtx.db.deleteFrom('tables').where('tenant_id', 'in', [T_A, T_B]).execute();
        await rlsCtx.db.deleteFrom('areas').where('tenant_id', 'in', [T_A, T_B]).execute();
        await rlsCtx.db.deleteFrom('tenants').where('id', 'in', [T_A, T_B]).execute();
        await rlsCtx.pool.end();
      }
    });

    it('tables: A context içinde app_tenant yalnız A satırını görür, B görünmez', async () => {
      const db = rlsCtx.db!;
      const seen = await withTenant(db, T_A, async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        const res = await sql<{ id: string }>`select id from tables`.execute(trx);
        return res.rows.map((r) => r.id);
      });
      expect(seen).toContain(TABLE_A);
      expect(seen).not.toContain(TABLE_B);
    });

    it('areas: A context içinde app_tenant yalnız A satırını görür, B görünmez', async () => {
      const db = rlsCtx.db!;
      const seen = await withTenant(db, T_A, async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        const res = await sql<{ id: string }>`select id from areas`.execute(trx);
        return res.rows.map((r) => r.id);
      });
      expect(seen).toContain(AREA_A);
      expect(seen).not.toContain(AREA_B);
    });

    it('tables: B context içinde A satırına UPDATE 0 satır etkiler (policy USING)', async () => {
      const db = rlsCtx.db!;
      const affected = await withTenant(db, T_B, async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        const res = await sql<{ id: string }>`
          update tables set capacity = 9 where id = ${TABLE_A} returning id
        `.execute(trx);
        return res.rows.length;
      });
      expect(affected).toBe(0);
    });

    it('areas: B context içinde A satırına DELETE 0 satır etkiler (policy USING)', async () => {
      const db = rlsCtx.db!;
      const affected = await withTenant(db, T_B, async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        const res = await sql<{ id: string }>`
          delete from areas where id = ${AREA_A} returning id
        `.execute(trx);
        return res.rows.length;
      });
      expect(affected).toBe(0);
    });

    it('tables: A context içinde B tenant_id ile INSERT WITH CHECK ihlali (reddedilir)', async () => {
      const db = rlsCtx.db!;
      await expect(
        withTenant(db, T_A, async (trx) => {
          await sql`set local role app_tenant`.execute(trx);
          await sql`
            insert into tables (id, tenant_id, code)
            values (${randomUUID()}, ${T_B}, 'HACK')
          `.execute(trx);
        }),
      ).rejects.toThrow();
    });

    it('fail-closed: boş context + app_tenant → tables sıfır satır', async () => {
      const db = rlsCtx.db!;
      const n = await asAppTenant(db, null, async (trx) => {
        const res = await sql<{ n: number }>`
          select count(*)::int as n from tables
        `.execute(trx);
        return res.rows[0]?.n ?? -1;
      });
      expect(n).toBe(0);
    });

    it('fail-closed: boş context + app_tenant → areas sıfır satır', async () => {
      const db = rlsCtx.db!;
      const n = await asAppTenant(db, null, async (trx) => {
        const res = await sql<{ n: number }>`
          select count(*)::int as n from areas
        `.execute(trx);
        return res.rows[0]?.n ?? -1;
      });
      expect(n).toBe(0);
    });

    // Regresyon guard — orders.ts:1237 dine-in snapshot consumer'ı (tables⋈areas).
    // Bu tablolar iki router DIŞINDA yalnız burada okunur; wrap unutulursa RLS
    // altında (app_tenant) 0 satır → tableCodeSnapshot/areaNameSnapshot sessizce
    // null kalırdı. Süperuser test bağlantısı bunu maskeler; bu yüzden desen
    // burada app_tenant + withTenant context altında açıkça doğrulanır.
    it('orders snapshot deseni: withTenant+app_tenant altında tables⋈areas satırı döner', async () => {
      const db = rlsCtx.db!;
      const row = await withTenant(db, T_A, async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        return trx
          .selectFrom('tables')
          .leftJoin('areas', (join) =>
            join
              .onRef('areas.id', '=', 'tables.area_id')
              .onRef('areas.tenant_id', '=', 'tables.tenant_id'),
          )
          .select(['tables.code as t_code', 'areas.name as a_name'])
          .where('tables.tenant_id', '=', T_A)
          .where('tables.id', '=', TABLE_A)
          .executeTakeFirst();
      });
      expect(row?.t_code).toBe('RA1');
    });
  },
);

/**
 * ADR-041 F3a — ÇEKİRDEK RLS cross-tenant izolasyon matrisi (`orders`).
 *
 * F2 (tables+areas) satırının orders muadili. Seed süperuser (BYPASSRLS) ile
 * iki tenant'a birer sipariş yazar; izolasyon yalnız app_tenant (NOBYPASSRLS)
 * + withTenant context altında beklenir. Ön-koşul: migration 055
 * (orders ENABLE+FORCE+policy) pos_test'te koşmuş olmalı.
 */
describe.skipIf(DB_URL === undefined || DB_URL.length === 0)(
  'ADR-041 F3a — çekirdek RLS izolasyonu (orders)',
  () => {
    const O_TA = randomUUID();
    const O_TB = randomUUID();
    const ORDER_A = randomUUID();
    const ORDER_B = randomUUID();

    const oc: Partial<Ctx> = {};

    beforeAll(async () => {
      const pool = createPool({ connectionString: DB_URL ?? '' });
      oc.pool = pool;
      oc.db = createKysely(pool);
      const db = oc.db;
      await db
        .insertInto('tenants')
        .values([
          { id: O_TA, name: `o-a-${O_TA.slice(0, 8)}`, slug: `o-a-${O_TA.slice(0, 8)}` },
          { id: O_TB, name: `o-b-${O_TB.slice(0, 8)}`, slug: `o-b-${O_TB.slice(0, 8)}` },
        ])
        .execute();
      // store_date trigger tenant_settings.business_day_cutoff_hour okur.
      await db
        .insertInto('tenant_settings')
        .values([{ tenant_id: O_TA }, { tenant_id: O_TB }])
        .execute();
      const now = new Date();
      await db
        .insertInto('orders')
        .values([
          {
            id: ORDER_A,
            tenant_id: O_TA,
            table_id: null,
            customer_id: null,
            order_type: 'dine_in',
            takeaway_stage: null,
            status: 'open',
            order_no: 9001,
            total_cents: 1000,
            store_date: now,
            created_at: now,
            updated_at: now,
            waiter_user_id: null,
          },
          {
            id: ORDER_B,
            tenant_id: O_TB,
            table_id: null,
            customer_id: null,
            order_type: 'dine_in',
            takeaway_stage: null,
            status: 'open',
            order_no: 9002,
            total_cents: 2000,
            store_date: now,
            created_at: now,
            updated_at: now,
            waiter_user_id: null,
          },
        ])
        .execute();
    });

    afterAll(async () => {
      if (oc.db && oc.pool) {
        await oc.db.deleteFrom('orders').where('tenant_id', 'in', [O_TA, O_TB]).execute();
        await oc.db
          .deleteFrom('tenant_settings')
          .where('tenant_id', 'in', [O_TA, O_TB])
          .execute();
        await oc.db.deleteFrom('tenants').where('id', 'in', [O_TA, O_TB]).execute();
        await oc.pool.end();
      }
    });

    it('orders: A context içinde app_tenant yalnız A siparişini görür, B görünmez', async () => {
      const db = oc.db!;
      const seen = await withTenant(db, O_TA, async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        const res = await sql<{ id: string }>`select id from orders`.execute(trx);
        return res.rows.map((r) => r.id);
      });
      expect(seen).toContain(ORDER_A);
      expect(seen).not.toContain(ORDER_B);
    });

    it('orders: B context içinde yalnız B siparişini görür, A görünmez', async () => {
      const db = oc.db!;
      const seen = await withTenant(db, O_TB, async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        const res = await sql<{ id: string }>`select id from orders`.execute(trx);
        return res.rows.map((r) => r.id);
      });
      expect(seen).toContain(ORDER_B);
      expect(seen).not.toContain(ORDER_A);
    });

    it('orders: B context içinde A siparişine UPDATE 0 satır etkiler (policy USING)', async () => {
      const db = oc.db!;
      const affected = await withTenant(db, O_TB, async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        const res = await sql<{ id: string }>`
          update orders set total_cents = 5 where id = ${ORDER_A} returning id
        `.execute(trx);
        return res.rows.length;
      });
      expect(affected).toBe(0);
    });

    it('orders: A context içinde B tenant_id ile INSERT WITH CHECK ihlali (reddedilir)', async () => {
      const db = oc.db!;
      await expect(
        withTenant(db, O_TA, async (trx) => {
          await sql`set local role app_tenant`.execute(trx);
          await sql`
            insert into orders
              (id, tenant_id, order_type, status, order_no, total_cents, store_date, created_at, updated_at)
            values
              (${randomUUID()}, ${O_TB}, 'dine_in', 'open', 9999, 100, now(), now(), now())
          `.execute(trx);
        }),
      ).rejects.toThrow();
    });

    it('fail-closed: boş context + app_tenant → orders sıfır satır', async () => {
      const db = oc.db!;
      const n = await db.transaction().execute(async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        const res = await sql<{ n: number }>`
          select count(*)::int as n from orders
        `.execute(trx);
        return res.rows[0]?.n ?? -1;
      });
      expect(n).toBe(0);
    });
  },
);

/**
 * ADR-041 F4a — order-family children + call_logs cross-tenant izolasyon matrisi.
 *
 * order_item_attributes/order_item_batches izolasyonu orders entegrasyon suite'i
 * (app_tenant harness) ile uçtan uca doğrulanır (F3b/F3c order_items/payments
 * deseni); burada standalone iki tablo — call_logs (yeni withTenant sarımlı) +
 * order_no_counters — DB-düzeyi matrisle kanıtlanır. Ön-koşul: migration 058
 * (ENABLE+FORCE+policy) pos_test'te koşmuş olmalı. Seed süperuser (BYPASSRLS);
 * izolasyon yalnız app_tenant (NOBYPASSRLS) + withTenant context altında beklenir.
 */
describe.skipIf(DB_URL === undefined || DB_URL.length === 0)(
  'ADR-041 F4a — order-children + call_logs RLS izolasyonu',
  () => {
    const F_TA = randomUUID();
    const F_TB = randomUUID();
    const CALL_A = randomUUID();
    const CALL_B = randomUUID();
    const BIZ_DATE = '2026-01-15';

    const fc: Partial<Ctx> = {};

    beforeAll(async () => {
      const pool = createPool({ connectionString: DB_URL ?? '' });
      fc.pool = pool;
      fc.db = createKysely(pool);
      const db = fc.db;
      await db
        .insertInto('tenants')
        .values([
          { id: F_TA, name: `f-a-${F_TA.slice(0, 8)}`, slug: `f-a-${F_TA.slice(0, 8)}` },
          { id: F_TB, name: `f-b-${F_TB.slice(0, 8)}`, slug: `f-b-${F_TB.slice(0, 8)}` },
        ])
        .execute();
      await db
        .insertInto('call_logs')
        .values([
          { id: CALL_A, tenant_id: F_TA, raw_phone: '05001112233', normalized_phone: '05001112233', status: 'ringing' },
          { id: CALL_B, tenant_id: F_TB, raw_phone: '05004445566', normalized_phone: '05004445566', status: 'ringing' },
        ])
        .execute();
      await db
        .insertInto('order_no_counters')
        .values([
          { tenant_id: F_TA, business_date: BIZ_DATE, last_no: 5 },
          { tenant_id: F_TB, business_date: BIZ_DATE, last_no: 7 },
        ])
        .execute();
    });

    afterAll(async () => {
      if (fc.db && fc.pool) {
        await fc.db.deleteFrom('call_logs').where('tenant_id', 'in', [F_TA, F_TB]).execute();
        await fc.db.deleteFrom('order_no_counters').where('tenant_id', 'in', [F_TA, F_TB]).execute();
        await fc.db.deleteFrom('tenants').where('id', 'in', [F_TA, F_TB]).execute();
        await fc.pool.end();
      }
    });

    it('call_logs: A context yalnız A satırını görür, B görünmez', async () => {
      const db = fc.db!;
      const seen = await withTenant(db, F_TA, async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        const res = await sql<{ id: string }>`select id from call_logs`.execute(trx);
        return res.rows.map((r) => r.id);
      });
      expect(seen).toContain(CALL_A);
      expect(seen).not.toContain(CALL_B);
    });

    it('call_logs: B context içinde A satırına UPDATE 0 satır (policy USING)', async () => {
      const db = fc.db!;
      const affected = await withTenant(db, F_TB, async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        const res = await sql<{ id: string }>`
          update call_logs set status = 'dismissed' where id = ${CALL_A} returning id
        `.execute(trx);
        return res.rows.length;
      });
      expect(affected).toBe(0);
    });

    it('call_logs: A context içinde B tenant_id ile INSERT WITH CHECK ihlali (reddedilir)', async () => {
      const db = fc.db!;
      await expect(
        withTenant(db, F_TA, async (trx) => {
          await sql`set local role app_tenant`.execute(trx);
          await sql`
            insert into call_logs (id, tenant_id, normalized_phone, status)
            values (${randomUUID()}, ${F_TB}, '05009998877', 'ringing')
          `.execute(trx);
        }),
      ).rejects.toThrow();
    });

    it('call_logs: fail-closed — boş context + app_tenant → sıfır satır', async () => {
      const db = fc.db!;
      const n = await db.transaction().execute(async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        const res = await sql<{ n: number }>`select count(*)::int as n from call_logs`.execute(trx);
        return res.rows[0]?.n ?? -1;
      });
      expect(n).toBe(0);
    });

    it('order_no_counters: A context yalnız A sayacını görür, B görünmez', async () => {
      const db = fc.db!;
      const seen = await withTenant(db, F_TA, async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        const res = await sql<{ tenant_id: string }>`select tenant_id from order_no_counters`.execute(trx);
        return res.rows.map((r) => r.tenant_id);
      });
      expect(seen).toContain(F_TA);
      expect(seen).not.toContain(F_TB);
    });

    it('order_no_counters: B context içinde A sayacına UPDATE 0 satır (policy USING)', async () => {
      const db = fc.db!;
      const affected = await withTenant(db, F_TB, async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        const res = await sql<{ tenant_id: string }>`
          update order_no_counters set last_no = 99
          where tenant_id = ${F_TA}::uuid and business_date = ${BIZ_DATE}::date
          returning tenant_id
        `.execute(trx);
        return res.rows.length;
      });
      expect(affected).toBe(0);
    });

    it('order_no_counters: A context içinde B tenant_id ile INSERT WITH CHECK ihlali', async () => {
      const db = fc.db!;
      await expect(
        withTenant(db, F_TA, async (trx) => {
          await sql`set local role app_tenant`.execute(trx);
          await sql`
            insert into order_no_counters (tenant_id, business_date, last_no)
            values (${F_TB}::uuid, '2026-02-01'::date, 1)
          `.execute(trx);
        }),
      ).rejects.toThrow();
    });

    it('order_no_counters: fail-closed — boş context + app_tenant → sıfır satır', async () => {
      const db = fc.db!;
      const n = await db.transaction().execute(async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        const res = await sql<{ n: number }>`select count(*)::int as n from order_no_counters`.execute(trx);
        return res.rows[0]?.n ?? -1;
      });
      expect(n).toBe(0);
    });
  },
);

/**
 * ADR-041 F4b — menü/katalog cross-tenant izolasyon matrisi (products + categories).
 *
 * F4b'nin 7 tablosunun tamamı route-seviyesi entegrasyon suite'lerinde (app_tenant
 * harness) egzersiz edilir (products.test.ts, menu.test.ts, orders-attributes.test.ts);
 * burada iki temsilci tablo — products (FK'li) + categories (parent) — DB-düzeyi
 * matrisle kanıtlanır. Ön-koşul: migration 059. Seed süperuser (BYPASSRLS).
 */
describe.skipIf(DB_URL === undefined || DB_URL.length === 0)(
  'ADR-041 F4b — menu/catalog RLS izolasyonu (products + categories)',
  () => {
    const M_TA = randomUUID();
    const M_TB = randomUUID();
    const CAT_A = randomUUID();
    const CAT_B = randomUUID();
    const PROD_A = randomUUID();
    const PROD_B = randomUUID();
    const AG_A = randomUUID();
    const AG_B = randomUUID();
    const AO_A = randomUUID();
    const AO_B = randomUUID();

    const mc: Partial<Ctx> = {};

    beforeAll(async () => {
      const pool = createPool({ connectionString: DB_URL ?? '' });
      mc.pool = pool;
      mc.db = createKysely(pool);
      const db = mc.db;
      await db
        .insertInto('tenants')
        .values([
          { id: M_TA, name: `m-a-${M_TA.slice(0, 8)}`, slug: `m-a-${M_TA.slice(0, 8)}` },
          { id: M_TB, name: `m-b-${M_TB.slice(0, 8)}`, slug: `m-b-${M_TB.slice(0, 8)}` },
        ])
        .execute();
      await db
        .insertInto('categories')
        .values([
          { id: CAT_A, tenant_id: M_TA, name: 'Kategori A' },
          { id: CAT_B, tenant_id: M_TB, name: 'Kategori B' },
        ])
        .execute();
      await db
        .insertInto('products')
        .values([
          { id: PROD_A, tenant_id: M_TA, category_id: CAT_A, name: 'Ürün A', price_cents: 1000 },
          { id: PROD_B, tenant_id: M_TB, category_id: CAT_B, name: 'Ürün B', price_cents: 2000 },
        ])
        .execute();
      await db
        .insertInto('attribute_groups')
        .values([
          { id: AG_A, tenant_id: M_TA, name: 'Grup A', selection_type: 'single' },
          { id: AG_B, tenant_id: M_TB, name: 'Grup B', selection_type: 'single' },
        ])
        .execute();
      await db
        .insertInto('attribute_options')
        .values([
          { id: AO_A, tenant_id: M_TA, group_id: AG_A, name: 'Seçenek A' },
          { id: AO_B, tenant_id: M_TB, group_id: AG_B, name: 'Seçenek B' },
        ])
        .execute();
    });

    afterAll(async () => {
      if (mc.db && mc.pool) {
        await mc.db.deleteFrom('attribute_options').where('tenant_id', 'in', [M_TA, M_TB]).execute();
        await mc.db.deleteFrom('attribute_groups').where('tenant_id', 'in', [M_TA, M_TB]).execute();
        await mc.db.deleteFrom('products').where('tenant_id', 'in', [M_TA, M_TB]).execute();
        await mc.db.deleteFrom('categories').where('tenant_id', 'in', [M_TA, M_TB]).execute();
        await mc.db.deleteFrom('tenants').where('id', 'in', [M_TA, M_TB]).execute();
        await mc.pool.end();
      }
    });

    it('products: A context yalnız A ürününü görür, B görünmez', async () => {
      const db = mc.db!;
      const seen = await withTenant(db, M_TA, async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        const res = await sql<{ id: string }>`select id from products`.execute(trx);
        return res.rows.map((r) => r.id);
      });
      expect(seen).toContain(PROD_A);
      expect(seen).not.toContain(PROD_B);
    });

    it('products: B context içinde A ürününe UPDATE 0 satır (policy USING)', async () => {
      const db = mc.db!;
      const affected = await withTenant(db, M_TB, async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        const res = await sql<{ id: string }>`
          update products set price_cents = 5 where id = ${PROD_A}::uuid returning id
        `.execute(trx);
        return res.rows.length;
      });
      expect(affected).toBe(0);
    });

    it('products: A context içinde B tenant_id ile INSERT WITH CHECK ihlali', async () => {
      const db = mc.db!;
      await expect(
        withTenant(db, M_TA, async (trx) => {
          await sql`set local role app_tenant`.execute(trx);
          await sql`
            insert into products (id, tenant_id, category_id, name, price_cents)
            values (${randomUUID()}::uuid, ${M_TB}::uuid, ${CAT_B}::uuid, 'HACK', 1)
          `.execute(trx);
        }),
      ).rejects.toThrow();
    });

    it('categories: A context yalnız A kategorisini görür, B görünmez', async () => {
      const db = mc.db!;
      const seen = await withTenant(db, M_TA, async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        const res = await sql<{ id: string }>`select id from categories`.execute(trx);
        return res.rows.map((r) => r.id);
      });
      expect(seen).toContain(CAT_A);
      expect(seen).not.toContain(CAT_B);
    });

    it('categories: B context içinde A kategorisine UPDATE 0 satır (policy USING)', async () => {
      const db = mc.db!;
      const affected = await withTenant(db, M_TB, async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        const res = await sql<{ id: string }>`
          update categories set name = 'HACK' where id = ${CAT_A}::uuid returning id
        `.execute(trx);
        return res.rows.length;
      });
      expect(affected).toBe(0);
    });

    it('categories: A context içinde B tenant_id ile INSERT WITH CHECK ihlali', async () => {
      const db = mc.db!;
      await expect(
        withTenant(db, M_TA, async (trx) => {
          await sql`set local role app_tenant`.execute(trx);
          await sql`
            insert into categories (id, tenant_id, name)
            values (${randomUUID()}::uuid, ${M_TB}::uuid, 'HACK')
          `.execute(trx);
        }),
      ).rejects.toThrow();
    });

    it('attribute_groups: A context yalnız A grubunu görür, B görünmez', async () => {
      const db = mc.db!;
      const seen = await withTenant(db, M_TA, async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        const res = await sql<{ id: string }>`select id from attribute_groups`.execute(trx);
        return res.rows.map((r) => r.id);
      });
      expect(seen).toContain(AG_A);
      expect(seen).not.toContain(AG_B);
    });

    it('attribute_options: A context yalnız A seçeneğini görür, B görünmez', async () => {
      const db = mc.db!;
      const seen = await withTenant(db, M_TA, async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        const res = await sql<{ id: string }>`select id from attribute_options`.execute(trx);
        return res.rows.map((r) => r.id);
      });
      expect(seen).toContain(AO_A);
      expect(seen).not.toContain(AO_B);
    });

    it('menü/katalog 4 tablo: fail-closed — boş context + app_tenant → sıfır satır', async () => {
      const db = mc.db!;
      const counts = await db.transaction().execute(async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        const p = await sql<{ n: number }>`select count(*)::int as n from products`.execute(trx);
        const c = await sql<{ n: number }>`select count(*)::int as n from categories`.execute(trx);
        const ag = await sql<{ n: number }>`select count(*)::int as n from attribute_groups`.execute(trx);
        const ao = await sql<{ n: number }>`select count(*)::int as n from attribute_options`.execute(trx);
        return {
          products: p.rows[0]?.n ?? -1,
          categories: c.rows[0]?.n ?? -1,
          attribute_groups: ag.rows[0]?.n ?? -1,
          attribute_options: ao.rows[0]?.n ?? -1,
        };
      });
      expect(counts.products).toBe(0);
      expect(counts.categories).toBe(0);
      expect(counts.attribute_groups).toBe(0);
      expect(counts.attribute_options).toBe(0);
    });
  },
);

/**
 * ADR-041 F4c — müşteri PII cross-tenant izolasyon matrisi.
 *
 * KVKK-kritik dilim: customers + customer_phones + customer_addresses. Üç
 * tablonun tamamı burada DB-düzeyi matrisle kanıtlanır (route seviyesi
 * customers.test.ts / customers-waiter-rbac.test.ts / customer-order-history.test.ts
 * app_tenant harness'ında ayrıca egzersiz edilir). Ön-koşul: migration 060.
 * Seed süperuser (BYPASSRLS).
 */
describe.skipIf(DB_URL === undefined || DB_URL.length === 0)(
  'ADR-041 F4c — müşteri PII RLS izolasyonu (customers + phones + addresses)',
  () => {
    const C_TA = randomUUID();
    const C_TB = randomUUID();
    const CUS_A = randomUUID();
    const CUS_B = randomUUID();
    const PH_A = randomUUID();
    const PH_B = randomUUID();
    const AD_A = randomUUID();
    const AD_B = randomUUID();

    const cc: Partial<Ctx> = {};

    beforeAll(async () => {
      const pool = createPool({ connectionString: DB_URL ?? '' });
      cc.pool = pool;
      cc.db = createKysely(pool);
      const db = cc.db;
      await db
        .insertInto('tenants')
        .values([
          { id: C_TA, name: `c-a-${C_TA.slice(0, 8)}`, slug: `c-a-${C_TA.slice(0, 8)}` },
          { id: C_TB, name: `c-b-${C_TB.slice(0, 8)}`, slug: `c-b-${C_TB.slice(0, 8)}` },
        ])
        .execute();
      await db
        .insertInto('customers')
        .values([
          { id: CUS_A, tenant_id: C_TA, full_name: 'Müşteri A' },
          { id: CUS_B, tenant_id: C_TB, full_name: 'Müşteri B' },
        ])
        .execute();
      await db
        .insertInto('customer_phones')
        .values([
          {
            id: PH_A,
            tenant_id: C_TA,
            customer_id: CUS_A,
            raw_phone: '0555 111 11 11',
            normalized_phone: `9055511111${C_TA.slice(0, 2)}`,
            is_primary: true,
          },
          {
            id: PH_B,
            tenant_id: C_TB,
            customer_id: CUS_B,
            raw_phone: '0555 222 22 22',
            normalized_phone: `9055522222${C_TB.slice(0, 2)}`,
            is_primary: true,
          },
        ])
        .execute();
      await db
        .insertInto('customer_addresses')
        .values([
          { id: AD_A, tenant_id: C_TA, customer_id: CUS_A, address_line: 'Adres A' },
          { id: AD_B, tenant_id: C_TB, customer_id: CUS_B, address_line: 'Adres B' },
        ])
        .execute();
    });

    afterAll(async () => {
      if (cc.db && cc.pool) {
        await cc.db.deleteFrom('customer_addresses').where('tenant_id', 'in', [C_TA, C_TB]).execute();
        await cc.db.deleteFrom('customer_phones').where('tenant_id', 'in', [C_TA, C_TB]).execute();
        await cc.db.deleteFrom('customers').where('tenant_id', 'in', [C_TA, C_TB]).execute();
        await cc.db.deleteFrom('tenants').where('id', 'in', [C_TA, C_TB]).execute();
        await cc.pool.end();
      }
    });

    it('customers: A context yalnız A müşterisini görür, B görünmez', async () => {
      const db = cc.db!;
      const seen = await withTenant(db, C_TA, async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        const res = await sql<{ id: string }>`select id from customers`.execute(trx);
        return res.rows.map((r) => r.id);
      });
      expect(seen).toContain(CUS_A);
      expect(seen).not.toContain(CUS_B);
    });

    it('customers: B context içinde A müşterisine UPDATE 0 satır (policy USING)', async () => {
      const db = cc.db!;
      const affected = await withTenant(db, C_TB, async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        const res = await sql<{ id: string }>`
          update customers set full_name = 'HACK' where id = ${CUS_A}::uuid returning id
        `.execute(trx);
        return res.rows.length;
      });
      expect(affected).toBe(0);
    });

    it('customers: B context içinde A müşterisine DELETE 0 satır (KVKK toplu-silme sınırı)', async () => {
      const db = cc.db!;
      const affected = await withTenant(db, C_TB, async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        const res = await sql<{ id: string }>`
          delete from customers where id = ${CUS_A}::uuid returning id
        `.execute(trx);
        return res.rows.length;
      });
      expect(affected).toBe(0);
    });

    it('customers: A context içinde B tenant_id ile INSERT WITH CHECK ihlali', async () => {
      const db = cc.db!;
      await expect(
        withTenant(db, C_TA, async (trx) => {
          await sql`set local role app_tenant`.execute(trx);
          await sql`
            insert into customers (id, tenant_id, full_name)
            values (${randomUUID()}::uuid, ${C_TB}::uuid, 'HACK')
          `.execute(trx);
        }),
      ).rejects.toThrow();
    });

    it('customer_phones: A context yalnız A telefonunu görür (KVKK — numara sızıntısı yok)', async () => {
      const db = cc.db!;
      const seen = await withTenant(db, C_TA, async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        const res = await sql<{ id: string }>`select id from customer_phones`.execute(trx);
        return res.rows.map((r) => r.id);
      });
      expect(seen).toContain(PH_A);
      expect(seen).not.toContain(PH_B);
    });

    it('customer_phones: B context içinde A telefonuna UPDATE 0 satır', async () => {
      const db = cc.db!;
      const affected = await withTenant(db, C_TB, async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        const res = await sql<{ id: string }>`
          update customer_phones set raw_phone = '0000' where id = ${PH_A}::uuid returning id
        `.execute(trx);
        return res.rows.length;
      });
      expect(affected).toBe(0);
    });

    it('customer_addresses: A context yalnız A adresini görür (KVKK — adres sızıntısı yok)', async () => {
      const db = cc.db!;
      const seen = await withTenant(db, C_TA, async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        const res = await sql<{ id: string }>`select id from customer_addresses`.execute(trx);
        return res.rows.map((r) => r.id);
      });
      expect(seen).toContain(AD_A);
      expect(seen).not.toContain(AD_B);
    });

    it('customer_addresses: A context içinde B tenant_id ile INSERT WITH CHECK ihlali', async () => {
      const db = cc.db!;
      await expect(
        withTenant(db, C_TA, async (trx) => {
          await sql`set local role app_tenant`.execute(trx);
          await sql`
            insert into customer_addresses (id, tenant_id, customer_id, address_line)
            values (${randomUUID()}::uuid, ${C_TB}::uuid, ${CUS_B}::uuid, 'HACK')
          `.execute(trx);
        }),
      ).rejects.toThrow();
    });

    it('müşteri PII 3 tablo: fail-closed — boş context + app_tenant → sıfır satır', async () => {
      const db = cc.db!;
      const counts = await db.transaction().execute(async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        const c = await sql<{ n: number }>`select count(*)::int as n from customers`.execute(trx);
        const p = await sql<{ n: number }>`select count(*)::int as n from customer_phones`.execute(trx);
        const a = await sql<{ n: number }>`select count(*)::int as n from customer_addresses`.execute(trx);
        return {
          customers: c.rows[0]?.n ?? -1,
          customer_phones: p.rows[0]?.n ?? -1,
          customer_addresses: a.rows[0]?.n ?? -1,
        };
      });
      expect(counts.customers).toBe(0);
      expect(counts.customer_phones).toBe(0);
      expect(counts.customer_addresses).toBe(0);
    });
  },
);

/**
 * ADR-041 F4d — `tenant_settings` cross-tenant izolasyon matrisi (1/2, migration 061).
 *
 * Bu tablo diğerlerinden iki noktada farklı, ikisi de burada kanıtlanır:
 *
 *   (1) `tenant_id` PRIMARY KEY (ADR-003 §4.3 singleton-per-tenant) — tenant
 *       başına TEK satır. Politika yine aynı kolona bakar.
 *   (2) **DB trigger tüketicisi:** `populate_order_store_date` (028) order INSERT
 *       sırasında `SELECT timezone FROM tenant_settings` yapar. ADR-041 Amd2
 *       Karar 2 "trigger uyumlu" diyor — çünkü trigger, order INSERT'inin AYNI
 *       transaction'ında ve AYNI rolle koşar, dolayısıyla withTenant'ın kurduğu
 *       context'i miras alır. Aşağıdaki son iki test bu iddianın pozitif VE
 *       negatif kanıtını verir; bu, F4d'nin en değerli regresyon kapanı.
 *
 * Ön-koşul: migration 061. Seed süperuser (BYPASSRLS).
 */
describe.skipIf(DB_URL === undefined || DB_URL.length === 0)(
  'ADR-041 F4d — tenant_settings RLS izolasyonu (+ store_date trigger uyumu)',
  () => {
    const S_TA = randomUUID();
    const S_TB = randomUUID();

    const sc: Partial<Ctx> = {};

    beforeAll(async () => {
      const pool = createPool({ connectionString: DB_URL ?? '' });
      sc.pool = pool;
      sc.db = createKysely(pool);
      const db = sc.db;
      await db
        .insertInto('tenants')
        .values([
          { id: S_TA, name: `s-a-${S_TA.slice(0, 8)}`, slug: `s-a-${S_TA.slice(0, 8)}` },
          { id: S_TB, name: `s-b-${S_TB.slice(0, 8)}`, slug: `s-b-${S_TB.slice(0, 8)}` },
        ])
        .execute();
      // Ayırt edici timezone'lar: trigger'ın DOĞRU satırı okuduğunu kanıtlamak
      // için A ve B farklı TZ taşır (ikisi de seed default'undan farklı).
      await db
        .insertInto('tenant_settings')
        .values([
          { tenant_id: S_TA, timezone: 'Europe/Berlin' },
          { tenant_id: S_TB, timezone: 'America/New_York' },
        ])
        .execute();
    });

    afterAll(async () => {
      if (sc.db && sc.pool) {
        await sc.db.deleteFrom('orders').where('tenant_id', 'in', [S_TA, S_TB]).execute();
        await sc.db
          .deleteFrom('tenant_settings')
          .where('tenant_id', 'in', [S_TA, S_TB])
          .execute();
        await sc.db.deleteFrom('tenants').where('id', 'in', [S_TA, S_TB]).execute();
        await sc.pool.end();
      }
    });

    it('tenant_settings: A context yalnız A satırını görür, B görünmez', async () => {
      const db = sc.db!;
      const seen = await withTenant(db, S_TA, async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        const r = await sql<{ tenant_id: string; timezone: string }>`
          select tenant_id, timezone from tenant_settings order by tenant_id
        `.execute(trx);
        return r.rows;
      });
      expect(seen).toHaveLength(1);
      expect(seen[0]?.tenant_id).toBe(S_TA);
      expect(seen[0]?.timezone).toBe('Europe/Berlin');
    });

    it('tenant_settings: B context içinde A satırına UPDATE 0 satır (policy USING)', async () => {
      const db = sc.db!;
      const affected = await withTenant(db, S_TB, async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        const r = await sql<{ tenant_id: string }>`
          update tenant_settings set timezone = 'Europe/Istanbul'
          where tenant_id = ${S_TA}::uuid returning tenant_id
        `.execute(trx);
        return r.rows.length;
      });
      expect(affected).toBe(0);
      // A satırı gerçekten korundu mu (süperuser ile teyit)
      const row = await db
        .selectFrom('tenant_settings')
        .select('timezone')
        .where('tenant_id', '=', S_TA)
        .executeTakeFirst();
      expect(row?.timezone).toBe('Europe/Berlin');
    });

    it('tenant_settings: A context içinde B tenant_id ile INSERT WITH CHECK ihlali', async () => {
      const db = sc.db!;
      // The tenant exists, so a foreign key error (23503) cannot stand in for
      // the policy: only the row-level-security refusal counts.
      const thirdTenant = randomUUID();
      const slug = `s-c-${thirdTenant.slice(0, 8)}`;
      await db.insertInto('tenants').values({ id: thirdTenant, name: slug, slug }).execute();
      try {
        await expect(
          withTenant(db, S_TA, async (trx) => {
            await sql`set local role app_tenant`.execute(trx);
            await sql`
              insert into tenant_settings (tenant_id, timezone)
              values (${thirdTenant}::uuid, 'Europe/Istanbul')
            `.execute(trx);
          }),
        ).rejects.toMatchObject({ code: '42501' });
      } finally {
        await db.deleteFrom('tenants').where('id', '=', thirdTenant).execute();
      }
    });

    it('tenant_settings: fail-closed — boş context + app_tenant → sıfır satır', async () => {
      const db = sc.db!;
      const n = await db.transaction().execute(async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        const r = await sql<{ n: number }>`
          select count(*)::int as n from tenant_settings
        `.execute(trx);
        return r.rows[0]?.n ?? -1;
      });
      expect(n).toBe(0);
    });

    /**
     * ⚠️ SESSİZ-BOZULMA KAPANI — bu iki test F4d'nin en kritik regresyon ağı.
     *
     * `resolveTenantTimezone` ve `getTenantInfo` satır bulamazsa HATA FIRLATMAZ,
     * `?? 'Europe/Istanbul'` default'una düşer. Dolayısıyla mevcut rapor
     * suite'leri (tenant'ları seed default'u olan Europe/Istanbul'u kullanır)
     * sarım SÖKÜLDÜĞÜNDE BİLE YEŞİL KALIR — ampirik olarak doğrulandı (S130
     * negatif kontrolü: tz.ts sarımı sökülünce reports-day-boundary +
     * reports-window-axis 12/12 yeşil kaldı).
     *
     * Bu yüzden burada tenant TZ'si bilinçli olarak default'tan FARKLI
     * ('Europe/Berlin'): sarım olmadan helper default'a düşer → beklenen değer
     * tutmaz → KIRMIZI. Kapsamın tek kesin kanıtı budur.
     *
     * Yeni bir `tenant_settings` okuyucusu eklenirse aynı deseni izle: app_tenant
     * bağlantısı + default-DIŞI bir değer + eşitlik assert'i.
     */
    it('resolveTenantTimezone: app_tenant altında GERÇEK tz döner (default değil)', async () => {
      const appPool = createAppTenantPool(DB_URL ?? '');
      const appDb = createKysely(appPool);
      try {
        const tz = await resolveTenantTimezone(appDb, S_TA);
        // Sarım yoksa RLS satırı gizler → 'Europe/Istanbul' default'u döner.
        expect(tz).toBe('Europe/Berlin');
        const tzB = await resolveTenantTimezone(appDb, S_TB);
        expect(tzB).toBe('America/New_York');
      } finally {
        await appDb.destroy();
      }
    });

    it('getTenantInfo: app_tenant altında leftJoin GERÇEK tz döner (null→default değil)', async () => {
      const appPool = createAppTenantPool(DB_URL ?? '');
      const appDb = createKysely(appPool);
      try {
        // Bu yol tz.ts'ten daha sinsi: `tenants` RLS'siz olduğu için satır
        // DÖNER, yalnız ts.timezone null olur → default sessizce devreye girer.
        const info = await getTenantInfo(appDb, S_TA);
        expect(info.timezone).toBe('Europe/Berlin');
        expect(info.slug).toBe(`s-a-${S_TA.slice(0, 8)}`);
      } finally {
        await appDb.destroy();
      }
    });

    it('resolveOrderListTimezone: app_tenant altında GERÇEK tz döner (UTC default değil)', async () => {
      const appPool = createAppTenantPool(DB_URL ?? '');
      const appDb = createKysely(appPool);
      try {
        // Sarım yoksa RLS satırı gizler → `?? 'UTC'` devreye girer. UTC ile
        // Europe/Berlin çoğu saatte AYNI takvim günü verir, bu yüzden route
        // seviyesindeki `200 + Array.isArray` testleri regresyonu YAKALAMAZ;
        // burada TZ değerinin kendisi assert edilir.
        const tz = await resolveOrderListTimezone(appDb, S_TA);
        expect(tz).toBe('Europe/Berlin');
      } finally {
        await appDb.destroy();
      }
    });

    it('resolveCallerStationUserId: app_tenant altında istasyon kullanıcısını bulur', async () => {
      const db = sc.db!;
      const stationUserId = randomUUID();
      // Fixture (süperuser): istasyon kullanıcısı + tenant_settings'e bağla.
      await db
        .insertInto('users')
        .values({
          id: stationUserId,
          tenant_id: S_TA,
          email: `station-${stationUserId.slice(0, 8)}@example.com`,
          username: `station-${stationUserId.slice(0, 8)}`,
          password_hash: 'x'.repeat(60),
          role: 'cashier',
        })
        .execute();
      await db
        .updateTable('tenant_settings')
        .set({ caller_id_station_user_id: stationUserId })
        .where('tenant_id', '=', S_TA)
        .execute();

      const appPool = createAppTenantPool(DB_URL ?? '');
      const appDb = createKysely(appPool);
      try {
        // Sarım yoksa null döner → Caller ID popup'ı SESSİZCE ölür (S86).
        const found = await resolveCallerStationUserId(appDb, S_TA);
        expect(found).toBe(stationUserId);
        // Başka tenant'ın istasyonu görünmez (cross-tenant izolasyon).
        const other = await resolveCallerStationUserId(appDb, S_TB);
        expect(other).toBeNull();
      } finally {
        await appDb.destroy();
        await db
          .updateTable('tenant_settings')
          .set({ caller_id_station_user_id: null })
          .where('tenant_id', '=', S_TA)
          .execute();
        await db.deleteFrom('users').where('id', '=', stationUserId).execute();
      }
    });

    it('store_date trigger UYUMU: withTenant+app_tenant altında order INSERT store_date doldurur', async () => {
      const db = sc.db!;
      const orderId = randomUUID();
      const now = new Date();
      // Trigger `SELECT timezone FROM tenant_settings` yapar. RLS altında bu
      // okuma yalnız context miras alındığı için çalışır — ADR-041 Amd2
      // Karar 2'nin "trigger uyumlu" iddiasının pozitif kanıtı.
      const inserted = await withTenant(db, S_TA, async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        const r = await sql<{ id: string; store_date: string }>`
          insert into orders (
            id, tenant_id, table_id, customer_id, order_type, takeaway_stage,
            status, order_no, total_cents, created_at, updated_at, waiter_user_id
          ) values (
            ${orderId}::uuid, ${S_TA}::uuid, null, null, 'dine_in', null,
            'open', 9401, 1500, ${now}, ${now}, null
          ) returning id, store_date::text as store_date
        `.execute(trx);
        return r.rows[0];
      });
      expect(inserted?.id).toBe(orderId);
      // store_date trigger tarafından dolduruldu (NOT NULL kolon; trigger
      // patlarsa insert 0 satır dönmez, exception atar → test kırmızı).
      expect(inserted?.store_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });

    it('store_date trigger NEGATİF: context YOK + app_tenant → order INSERT reddedilir', async () => {
      const db = sc.db!;
      const orderId = randomUUID();
      const now = new Date();
      // Context'siz insert iki kapıdan birine takılır: orders WITH CHECK (F3a)
      // veya trigger'ın `tenant_settings missing` exception'ı (F4d). Hangisi
      // önce ısırırsa ısırsın, sessizce GEÇMEMESİ kanıtlanır.
      await expect(
        db.transaction().execute(async (trx) => {
          await sql`set local role app_tenant`.execute(trx);
          await sql`
            insert into orders (
              id, tenant_id, table_id, customer_id, order_type, takeaway_stage,
              status, order_no, total_cents, created_at, updated_at, waiter_user_id
            ) values (
              ${orderId}::uuid, ${S_TA}::uuid, null, null, 'dine_in', null,
              'open', 9402, 1500, ${now}, ${now}, null
            )
          `.execute(trx);
        }),
      ).rejects.toThrow();
    });
  },
);

/**
 * ADR-041 F4d-2 — `print_jobs` RLS izolasyonu (2/2, migration 062).
 *
 * `print_jobs.payload` paket fişinde müşteri adı/telefon/adres taşır (KVKK) —
 * kuyruk tenant'lar arası sızarsa bir restoranın fişi başka restoranın
 * yazıcısından çıkar. Bu blok migration 062'nin policy'sini ve onu tüketen
 * kod yollarını (claim/reclaim, KVKK retention cron) kanıtlar.
 *
 * Ön-koşul: migration 062. Seed süperuser (BYPASSRLS).
 */
describe.skipIf(DB_URL === undefined || DB_URL.length === 0)(
  'ADR-041 F4d-2 — print_jobs RLS izolasyonu',
  () => {
    const PJ_TA = randomUUID();
    const PJ_TB = randomUUID();
    const JOB_A = randomUUID();
    const JOB_B = randomUUID();
    const JOB_A_OLD = randomUUID();
    const JOB_B_OLD = randomUUID();

    const pjc: Partial<Ctx> = {};

    /**
     * ⚠️ SESSİZ-BOZULMA KAPANI (ADR-041 Amd4 K5) — bu bloğun tanımlayıcı özelliği:
     * eksik bir `withTenant` sarımının dört sonucundan HİÇBİRİ exception üretmez;
     * hepsi "normal" bir HTTP/log yanıtıdır:
     *   (1) claim sarımsız      → 0 satır → sonsuza dek 204 → TÜM BASKI SESSİZCE DURUR.
     *   (2) result handler sarımsız → 404 → job sonsuza dek 'printing' → 90 s sonra
     *       reclaim → AYNI FİŞ TEKRAR TEKRAR BASILIR.
     *   (3) cron sarımsız       → DELETE 0 satır, exception YOK → KVKK retention
     *       sessizce ölür, audit `deleted_count: 0` yazar (görünüşte "sağlıklı").
     *   (4) printers kuyruk derinliği sarımsız → operatör her zaman 0/0 görür.
     * Bu yüzden kapsamın kanıtı BU TESTLERİN YEŞİL OLMASI DEĞİL, ilgili sarım
     * söküldüğünde KIRMIZIYA DÖNMESİDİR (negatif kontrol — F4d-1/S130 emsali).
     * Yeni bir `print_jobs` okuyucusu/yazıcısı eklenirse aynı desen izlenmeli:
     * app_tenant bağlantısı + policy'nin satırı gerçekten gizlediğini/reddettiğini
     * gösteren bir assert — defansif bir default'a güvenmeden.
     */

    beforeAll(async () => {
      const pool = createPool({ connectionString: DB_URL ?? '' });
      pjc.pool = pool;
      pjc.db = createKysely(pool);
      const db = pjc.db;
      await db
        .insertInto('tenants')
        .values([
          { id: PJ_TA, name: `pj-a-${PJ_TA.slice(0, 8)}`, slug: `pj-a-${PJ_TA.slice(0, 8)}` },
          { id: PJ_TB, name: `pj-b-${PJ_TB.slice(0, 8)}`, slug: `pj-b-${PJ_TB.slice(0, 8)}` },
        ])
        .execute();
      await db
        .insertInto('print_jobs')
        .values([
          { id: JOB_A, tenant_id: PJ_TA, status: 'queued' },
          { id: JOB_B, tenant_id: PJ_TB, status: 'queued' },
        ])
        .execute();
      // Terminal-statülü + retention cutoff'un (30 gün) ötesinde fixture'lar —
      // yalnız cron purge testinde kullanılır, claim testlerine karışmaz.
      const oldUpdatedAt = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
      await db
        .insertInto('print_jobs')
        .values([
          { id: JOB_A_OLD, tenant_id: PJ_TA, status: 'success', updated_at: oldUpdatedAt },
          { id: JOB_B_OLD, tenant_id: PJ_TB, status: 'success', updated_at: oldUpdatedAt },
        ])
        .execute();
    });

    afterAll(async () => {
      if (pjc.db && pjc.pool) {
        await pjc.db
          .deleteFrom('print_jobs')
          .where('tenant_id', 'in', [PJ_TA, PJ_TB])
          .execute();
        await pjc.db.deleteFrom('tenants').where('id', 'in', [PJ_TA, PJ_TB]).execute();
        await pjc.pool.end();
      }
    });

    it('print_jobs: A context içinde app_tenant yalnız A satırını görür, B görünmez', async () => {
      const db = pjc.db!;
      const seen = await withTenant(db, PJ_TA, async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        const r = await sql<{ id: string }>`
          select id from print_jobs where id = ${JOB_A}::uuid or id = ${JOB_B}::uuid
        `.execute(trx);
        return r.rows.map((row) => row.id);
      });
      expect(seen).toContain(JOB_A);
      expect(seen).not.toContain(JOB_B);
    });

    it('print_jobs: claim UPDATE — B context içinde A satırına 0 satır etkiler (policy USING)', async () => {
      const db = pjc.db!;
      const affected = await withTenant(db, PJ_TB, async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        const r = await sql<{ id: string }>`
          update print_jobs set status = 'printing' where id = ${JOB_A}::uuid returning id
        `.execute(trx);
        return r.rows.length;
      });
      expect(affected).toBe(0);
      // A'nın job'u gerçekten korundu mu (süperuser ile teyit) — hâlâ queued.
      const row = await db
        .selectFrom('print_jobs')
        .select('status')
        .where('id', '=', JOB_A)
        .executeTakeFirst();
      expect(row?.status).toBe('queued');
    });

    it('print_jobs: A context içinde B tenant_id ile INSERT WITH CHECK ihlali', async () => {
      const db = pjc.db!;
      const rogueJobId = randomUUID();
      await expect(
        withTenant(db, PJ_TA, async (trx) => {
          await sql`set local role app_tenant`.execute(trx);
          await sql`
            insert into print_jobs (id, tenant_id) values (${rogueJobId}::uuid, ${PJ_TB}::uuid)
          `.execute(trx);
        }),
      ).rejects.toThrow();
    });

    it('print_jobs: fail-closed — boş context + app_tenant → sıfır satır', async () => {
      const db = pjc.db!;
      const n = await db.transaction().execute(async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        const r = await sql<{ n: number }>`
          select count(*)::int as n from print_jobs
        `.execute(trx);
        return r.rows[0]?.n ?? -1;
      });
      expect(n).toBe(0);
    });

    it('print_jobs: pozitif yol — A context içinde kendi kaydını claim eder (1 satır, status printing)', async () => {
      const db = pjc.db!;
      const claimed = await withTenant(db, PJ_TA, async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        const r = await sql<{ id: string; status: string }>`
          update print_jobs set status = 'printing'
          where id = ${JOB_A}::uuid and status = 'queued'
          returning id, status
        `.execute(trx);
        return r.rows;
      });
      expect(claimed).toHaveLength(1);
      expect(claimed[0]?.status).toBe('printing');
    });

    it('print_jobs: cron purge — A context terminal+eski kaydı siler, diğer tenant kaydı silinmez', async () => {
      const db = pjc.db!;
      const cutoffIso = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
      // Yüklem apps/api/src/cron/ttl-cleanup.ts `batchDeletePrintJobs`'tan birebir.
      const deletedIds = await withTenant(db, PJ_TA, async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        const r = await sql<{ deleted_id: string }>`
          with victims as (
            select id from print_jobs
             where status in ('success', 'failed', 'cancelled')
               and updated_at < ${cutoffIso}::timestamptz
               and tenant_id = ${PJ_TA}::uuid
             limit 10000
          )
          delete from print_jobs using victims
           where print_jobs.id = victims.id
           returning print_jobs.id as deleted_id
        `.execute(trx);
        return r.rows.map((row) => row.deleted_id);
      });
      expect(deletedIds).toEqual([JOB_A_OLD]);
      // Diğer tenant'ın aynı yaştaki terminal kaydı dokunulmadan kaldı mı
      // (süperuser teyidi — cross-tenant purge sızıntısı olmadığının kanıtı).
      const stillThere = await db
        .selectFrom('print_jobs')
        .select('id')
        .where('id', '=', JOB_B_OLD)
        .executeTakeFirst();
      expect(stillThere?.id).toBe(JOB_B_OLD);
    });
  },
);

/**
 * ADR-041 Amd5 — `audit_logs` RLS izolasyonu (SON DATA-FAZI, migration 063).
 *
 * Bu tablo kampanyanın en sonuna bırakıldı çünkü `writeAudit` **çapraz-kesen**:
 * her mutasyon domain'i audit yazar (71 çağrı noktası). Policy diğer 22 tablodan
 * **tek noktada** ayrılır: INSERT'e `AND tenant_id IS NOT NULL` koşulu eklenir —
 * yani app_tenant sistem-actor satırı YAZAMAZ; NULL yazımı yalnız BYPASSRLS'in
 * ayrıcalığıdır. DELETE policy'si ise HİÇ YOKTUR: app_tenant denetim izini
 * silemez (fail-closed), silme yalnız `cron_purger` ile.
 *
 * ⚠️ İKİ SINIF KIRILMA (Amd5 risk bölümü) — negatif kontrol ikisini de kapsar:
 *   (A) GÜRÜLTÜLÜ: context'siz INSERT → WITH CHECK ihlali → **500**. Müşteri
 *       CRUD (9 site), kullanıcı yönetimi (4), yazıcı ayarı (1), tüm rapor
 *       CSV'leri (1) anında durur. Ampirik doğrulandı: sarım söküldüğünde
 *       ilgili testler `expected 500 to be 201/200` verdi.
 *   (B) SESSİZ (yeşil test kanıt DEĞİL): `customer.history_viewed` (yanıt
 *       sonrası + try/catch → KVKK m.12 PII-okuma izi kaybolur) · üç cron
 *       self-audit (try/catch) · denetim ekranı okuması (0 satır + HTTP 200 →
 *       ekran sessizce boşalır; ampirik: `expected [] to have a length of 9`).
 *
 * Bu yüzden kapsamın kanıtı bu testlerin yeşil olması değil, ilgili sarım
 * söküldüğünde KIRMIZIYA dönmesidir. Yeni bir `writeAudit` çağrısı eklenirse:
 * ⚠️ `writeAudit`'in imzası `Kysely<DB> | Transaction<DB>` kabul eder, yani tip
 * sistemi sarımı ZORLAMAZ — `deps.db` geçmek derlenir. Aynı tuzağa düşmemek
 * için çağrıyı `withTenant` altına al ve app_tenant testiyle kanıtla.
 *
 * Ön-koşul: migration 063. Seed süperuser (BYPASSRLS).
 */
describe.skipIf(DB_URL === undefined || DB_URL.length === 0)(
  'ADR-041 Amd5 — audit_logs RLS izolasyonu',
  () => {
    const AL_TA = randomUUID();
    const AL_TB = randomUUID();
    const LOG_A = randomUUID();
    const LOG_B = randomUUID();
    const LOG_A_OLD = randomUUID();
    const LOG_NULL = randomUUID();

    const alc: Partial<Ctx> = {};

    beforeAll(async () => {
      const pool = createPool({ connectionString: DB_URL ?? '' });
      alc.pool = pool;
      alc.db = createKysely(pool);
      const db = alc.db;
      await db
        .insertInto('tenants')
        .values([
          { id: AL_TA, name: `al-a-${AL_TA.slice(0, 8)}`, slug: `al-a-${AL_TA.slice(0, 8)}` },
          { id: AL_TB, name: `al-b-${AL_TB.slice(0, 8)}`, slug: `al-b-${AL_TB.slice(0, 8)}` },
        ])
        .execute();
      // Seed süperuser ile (RLS'e tabi değil) — app_tenant NULL satır yazamaz,
      // bu yüzden sistem-actor fixture'ı buradan gelir.
      await sql`
        INSERT INTO audit_logs (id, tenant_id, event_type, payload, actor, created_at)
        VALUES
          (${LOG_A}::uuid,     ${AL_TA}::uuid, 'auth.login',  '{}'::jsonb, '{}'::jsonb, now()),
          (${LOG_B}::uuid,     ${AL_TB}::uuid, 'auth.login',  '{}'::jsonb, '{}'::jsonb, now()),
          (${LOG_A_OLD}::uuid, ${AL_TA}::uuid, 'auth.login',  '{}'::jsonb, '{}'::jsonb, now() - interval '3 years'),
          (${LOG_NULL}::uuid,  NULL,           'audit.purge', '{}'::jsonb, '{}'::jsonb, now())
      `.execute(db);
    });

    afterAll(async () => {
      const db = alc.db;
      if (db !== undefined) {
        await db.deleteFrom('audit_logs').where('id', '=', LOG_NULL).execute();
        await db
          .deleteFrom('audit_logs')
          .where('tenant_id', 'in', [AL_TA, AL_TB])
          .execute();
        await db.deleteFrom('tenants').where('id', 'in', [AL_TA, AL_TB]).execute();
        await db.destroy();
      }
    });

    it('audit_logs: A context içinde app_tenant yalnız A satırlarını görür', async () => {
      const db = alc.db!;
      const rows = await db.transaction().execute(async (trx) => {
        await sql`select set_config('app.current_tenant_id', ${AL_TA}, true)`.execute(trx);
        await sql`set local role app_tenant`.execute(trx);
        return sql<{ id: string }>`select id from audit_logs`.execute(trx);
      });
      const ids = rows.rows.map((r) => r.id);
      expect(ids).toContain(LOG_A);
      expect(ids).not.toContain(LOG_B);
      // Sistem-actor (NULL) satırı da GÖRÜNMEZ — policy eşitlik yüklemi NULL ile
      // eşleşmez. Bu bir davranış değişikliği DEĞİL: repositories/audit-logs.ts
      // zaten `.where('tenant_id','=',tenantId)` ile onları dışlıyordu (Amd5 K1).
      expect(ids).not.toContain(LOG_NULL);
    });

    it('audit_logs: A context içinde B tenant_id ile INSERT WITH CHECK ihlali', async () => {
      const db = alc.db!;
      await expect(
        db.transaction().execute(async (trx) => {
          await sql`select set_config('app.current_tenant_id', ${AL_TA}, true)`.execute(trx);
          await sql`set local role app_tenant`.execute(trx);
          await sql`
            INSERT INTO audit_logs (id, tenant_id, event_type, payload, actor)
            VALUES (${randomUUID()}::uuid, ${AL_TB}::uuid, 'auth.login', '{}'::jsonb, '{}'::jsonb)
          `.execute(trx);
        }),
      ).rejects.toThrow();
    });

    it('audit_logs: app_tenant NULL-tenant (sistem-actor) satır YAZAMAZ', async () => {
      // Policy'nin generic şablondan tek sapması: `AND tenant_id IS NOT NULL`.
      // Bu, cron'un self-audit'ini app pool'uyla yazmayı İMKÂNSIZ kılar — Amd5
      // K2'nin (CRON_DATABASE_URL fail-fast) ve K3'ün (M5 assertion) varlık
      // sebebi tam olarak budur.
      const db = alc.db!;
      await expect(
        db.transaction().execute(async (trx) => {
          await sql`select set_config('app.current_tenant_id', ${AL_TA}, true)`.execute(trx);
          await sql`set local role app_tenant`.execute(trx);
          await sql`
            INSERT INTO audit_logs (id, tenant_id, event_type, payload, actor)
            VALUES (${randomUUID()}::uuid, NULL, 'audit.purge', '{}'::jsonb, '{}'::jsonb)
          `.execute(trx);
        }),
      ).rejects.toThrow();
    });

    it('audit_logs: cron_purger NULL-tenant satır YAZABİLİR (BYPASSRLS + GRANT INSERT)', async () => {
      // Pozitif yol: policy'yi yalnız engellediğini değil, doğru rolde
      // ÇALIŞTIĞINI da kanıtlar. ⚠️ İki şey birlikte gerekli: BYPASSRLS (policy
      // atlanır) VE `GRANT INSERT ON audit_logs TO cron_purger` (mig 063) —
      // BYPASSRLS tablo GRANT'ini atlamaz, bu yüzden Amd3'ün S128 tespiti
      // olmadan bu test 42501 verirdi.
      const db = alc.db!;
      const probe = randomUUID();
      await db.transaction().execute(async (trx) => {
        await sql`set local role cron_purger`.execute(trx);
        await sql`
          INSERT INTO audit_logs (id, tenant_id, event_type, payload, actor)
          VALUES (${probe}::uuid, NULL, 'audit.purge', '{}'::jsonb, '{}'::jsonb)
        `.execute(trx);
      });
      const written = await db
        .selectFrom('audit_logs')
        .select('id')
        .where('id', '=', probe)
        .executeTakeFirst();
      expect(written?.id).toBe(probe);
      await db.deleteFrom('audit_logs').where('id', '=', probe).execute();
    });

    it('audit_logs: app_tenant DELETE YAPAMAZ (DELETE policy YOK → 0 satır)', async () => {
      // Denetim izi uygulamadan silinemez. Policy yokluğu fail-closed'dur:
      // hata değil, sessiz 0 satır — bu yüzden satırın HÂLÂ ORADA olduğu
      // süperuser ile teyit edilir (silinmediğinin kanıtı).
      const db = alc.db!;
      await db.transaction().execute(async (trx) => {
        await sql`select set_config('app.current_tenant_id', ${AL_TA}, true)`.execute(trx);
        await sql`set local role app_tenant`.execute(trx);
        await sql`delete from audit_logs where id = ${LOG_A}::uuid`.execute(trx);
      });
      const survivor = await db
        .selectFrom('audit_logs')
        .select('id')
        .where('id', '=', LOG_A)
        .executeTakeFirst();
      expect(survivor?.id).toBe(LOG_A);
    });

    it('audit_logs: cron_purger per-tenant VE NULL-tenant satırı silebilir', async () => {
      // Retention'ın iki pass'i (ttl-cleanup.ts :245 per-tenant, :274 NULL).
      const db = alc.db!;
      const nullProbe = randomUUID();
      await sql`
        INSERT INTO audit_logs (id, tenant_id, event_type, payload, actor, created_at)
        VALUES (${nullProbe}::uuid, NULL, 'audit.purge', '{}'::jsonb, '{}'::jsonb, now() - interval '3 years')
      `.execute(db);

      await db.transaction().execute(async (trx) => {
        await sql`set local role cron_purger`.execute(trx);
        await sql`delete from audit_logs where id = ${LOG_A_OLD}::uuid`.execute(trx);
        await sql`delete from audit_logs where id = ${nullProbe}::uuid`.execute(trx);
      });

      const remaining = await db
        .selectFrom('audit_logs')
        .select('id')
        .where('id', 'in', [LOG_A_OLD, nullProbe])
        .execute();
      expect(remaining).toHaveLength(0);
    });

    it('audit_logs: fail-closed — boş context + app_tenant → sıfır satır', async () => {
      const db = alc.db!;
      const rows = await db.transaction().execute(async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        return sql<{ n: number }>`select count(*)::int as n from audit_logs`.execute(trx);
      });
      expect(rows.rows[0]?.n).toBe(0);
    });
  },
);

/**
 * ADR-041 F4e-1 (Amendment 7) — `agents` RLS izolasyon matrisi (mig 064).
 *
 * `audit_logs`'un (F4e öncesi son faz) komut-spesifik policy'sinin aksine
 * `agents` **generic `FOR ALL`** policy kullanır — bilinçli seçim (Amd7 K2):
 * tablo mutable'dır, UPDATE (yazıcı adı, `last_seen_at`, `declared_kinds`) ve
 * DELETE (revoke/silme) normal uygulama işlemleridir. Bu blok, generic
 * policy'nin UPDATE/DELETE'i **tenant sınırında** durdurduğunu da kanıtlar —
 * yani "FOR ALL" kendi tenant'ında serbest, karşı tenant'ta kapalı.
 *
 * ⚠️ Rol teyidi (Amd7 K7 ek kural 1): ilk test `current_user`'ın gerçekten
 * `app_tenant` olduğunu doğrular. `SET LOCAL ROLE` transaction DIŞINDA
 * sessizce etkisizdir → sorgu süperuser olarak koşar ve tüm blok sahte-yeşil
 * olur. S134'te bu tuzağa üç kez düşüldü.
 */
describe.skipIf(DB_URL === undefined || DB_URL.length === 0)(
  'ADR-041 F4e-1 — agents RLS izolasyonu',
  () => {
    const AG_TA = randomUUID();
    const AG_TB = randomUUID();
    const AGENT_A = randomUUID();
    const AGENT_B = randomUUID();

    const agc: Partial<Ctx> = {};

    beforeAll(async () => {
      const pool = createPool({ connectionString: DB_URL ?? '' });
      agc.pool = pool;
      agc.db = createKysely(pool);
      const db = agc.db;
      await db
        .insertInto('tenants')
        .values([
          { id: AG_TA, name: `ag-a-${AG_TA.slice(0, 8)}`, slug: `ag-a-${AG_TA.slice(0, 8)}` },
          { id: AG_TB, name: `ag-b-${AG_TB.slice(0, 8)}`, slug: `ag-b-${AG_TB.slice(0, 8)}` },
        ])
        .execute();
      // Seed süperuser (BYPASSRLS) ile — izolasyon yalnız app_tenant altında
      // beklenir. `api_key_hash` gerçek bcrypt gerektirmez (bu blok register
      // akışını değil policy'yi sınar).
      await db
        .insertInto('agents')
        .values([
          {
            id: AGENT_A,
            tenant_id: AG_TA,
            device_fingerprint: `fp-ag-a-${AG_TA.slice(0, 8)}`,
            api_key_hash: 'x'.repeat(60),
          },
          {
            id: AGENT_B,
            tenant_id: AG_TB,
            device_fingerprint: `fp-ag-b-${AG_TB.slice(0, 8)}`,
            api_key_hash: 'x'.repeat(60),
          },
        ])
        .execute();
    });

    afterAll(async () => {
      if (agc.db && agc.pool) {
        await agc.db.deleteFrom('agents').where('tenant_id', 'in', [AG_TA, AG_TB]).execute();
        await agc.db.deleteFrom('tenants').where('id', 'in', [AG_TA, AG_TB]).execute();
        await agc.pool.end();
      }
    });

    it('ROL TEYİDİ: withTenant + SET LOCAL ROLE içinde current_user = app_tenant', async () => {
      const db = agc.db!;
      const who = await withTenant(db, AG_TA, async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        const r = await sql<{ u: string }>`select current_user as u`.execute(trx);
        return r.rows[0]?.u;
      });
      expect(who).toBe('app_tenant');
    });

    it('agents: force-RLS gerçekten AÇIK (relrowsecurity + relforcerowsecurity)', async () => {
      const db = agc.db!;
      const r = await sql<{
        enabled: boolean;
        forced: boolean;
      }>`select relrowsecurity as enabled, relforcerowsecurity as forced
         from pg_class where oid = 'public.agents'::regclass`.execute(db);
      expect(r.rows[0]?.enabled).toBe(true);
      expect(r.rows[0]?.forced).toBe(true);
    });

    it('agents: A context içinde app_tenant yalnız A satırını görür, B görünmez', async () => {
      const db = agc.db!;
      const seen = await withTenant(db, AG_TA, async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        const r = await sql<{ id: string }>`
          select id from agents where id = ${AGENT_A}::uuid or id = ${AGENT_B}::uuid
        `.execute(trx);
        return r.rows.map((row) => row.id);
      });
      expect(seen).toContain(AGENT_A);
      expect(seen).not.toContain(AGENT_B);
    });

    it('agents: B context içinde A satırına UPDATE 0 satır etkiler (generic policy USING)', async () => {
      const db = agc.db!;
      const affected = await withTenant(db, AG_TB, async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        const r = await sql<{ id: string }>`
          update agents set last_seen_at = now() where id = ${AGENT_A}::uuid returning id
        `.execute(trx);
        return r.rows.length;
      });
      expect(affected).toBe(0);
      const row = await db
        .selectFrom('agents')
        .select('last_seen_at')
        .where('id', '=', AGENT_A)
        .executeTakeFirst();
      expect(row?.last_seen_at).toBeNull();
    });

    it('agents: A context içinde KENDİ satırına UPDATE ÇALIŞIR (generic FOR ALL — istenen davranış)', async () => {
      // audit_logs'tan BİLİNÇLİ fark (Amd7 K2): orada UPDATE/DELETE policy'si
      // YOKTUR (immutable denetim izi); burada vardır ve olmalıdır.
      const db = agc.db!;
      const affected = await withTenant(db, AG_TA, async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        const r = await sql<{ id: string }>`
          update agents set display_name = 'Mutfak' where id = ${AGENT_A}::uuid returning id
        `.execute(trx);
        return r.rows.length;
      });
      expect(affected).toBe(1);
    });

    it('agents: B context içinde A satırına DELETE 0 satır etkiler', async () => {
      const db = agc.db!;
      const affected = await withTenant(db, AG_TB, async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        const r = await sql<{ id: string }>`
          delete from agents where id = ${AGENT_A}::uuid returning id
        `.execute(trx);
        return r.rows.length;
      });
      expect(affected).toBe(0);
      const row = await db
        .selectFrom('agents')
        .select('id')
        .where('id', '=', AGENT_A)
        .executeTakeFirst();
      expect(row?.id).toBe(AGENT_A);
    });

    it('agents: A context içinde B tenant_id ile INSERT WITH CHECK ihlali', async () => {
      const db = agc.db!;
      const rogueId = randomUUID();
      await expect(
        withTenant(db, AG_TA, async (trx) => {
          await sql`set local role app_tenant`.execute(trx);
          await sql`
            insert into agents (id, tenant_id, device_fingerprint, api_key_hash)
            values (${rogueId}::uuid, ${AG_TB}::uuid, ${'fp-rogue-' + rogueId}, ${'x'.repeat(60)})
          `.execute(trx);
        }),
      ).rejects.toThrow();
    });

    it('agents: fail-closed — boş context + app_tenant → sıfır satır', async () => {
      const db = agc.db!;
      const rows = await db.transaction().execute(async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        return sql<{ n: number }>`select count(*)::int as n from agents`.execute(trx);
      });
      expect(rows.rows[0]?.n).toBe(0);
    });

    it('agents: AYNI device_fingerprint iki tenant\'ta YAN YANA var olabilir (Amd7 K6 kanıtı)', async () => {
      // 037_create_agents_table.sql → UNIQUE (tenant_id, device_fingerprint),
      // GLOBAL DEĞİL. Silinen 409 AGENT_FINGERPRINT_CONFLICT dalı, DB'nin hiç
      // talep etmediği küresel benzersizliği uygulamaya çalışıyordu; bu test
      // silmenin 23505 riski ÜRETMEDİĞİNİ ampirik olarak gösterir.
      const db = agc.db!;
      const sharedFp = `fp-shared-${randomUUID().slice(0, 8)}`;
      const idA = randomUUID();
      const idB = randomUUID();
      await withTenant(db, AG_TA, async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        await sql`
          insert into agents (id, tenant_id, device_fingerprint, api_key_hash)
          values (${idA}::uuid, ${AG_TA}::uuid, ${sharedFp}, ${'x'.repeat(60)})
        `.execute(trx);
      });
      await withTenant(db, AG_TB, async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        await sql`
          insert into agents (id, tenant_id, device_fingerprint, api_key_hash)
          values (${idB}::uuid, ${AG_TB}::uuid, ${sharedFp}, ${'x'.repeat(60)})
        `.execute(trx);
      });
      const rows = await db
        .selectFrom('agents')
        .select(['id'])
        .where('device_fingerprint', '=', sharedFp)
        .execute();
      expect(rows).toHaveLength(2);
    });
  },
);

/**
 * ADR-041 F4e-2 (Amendment 7) — `users` + `refresh_tokens` RLS izolasyon
 * matrisi (mig 065). **RLS kampanyasının son dilimi (26 tablo).**
 *
 * İki tablo da **generic `FOR ALL`** policy kullanır — bilinçli seçim
 * (Amd7 K2): ikisi de mutable'dır. `users`'ta UPDATE (rol/e-posta/parola) ve
 * soft-delete, `refresh_tokens`'ta rotasyon INSERT'i + soft-revoke UPDATE'i ve
 * parola sıfırlamanın `deleteAllForUser` HARD-DELETE'i normal uygulama
 * işlemleridir. `audit_logs`'un (mig 063) komut-spesifik deseni buraya
 * TAŞINMAZ. Bu blok generic policy'nin UPDATE/DELETE'i **tenant sınırında**
 * durdurduğunu da kanıtlar.
 *
 * ⚠️ Rol teyidi (Amd7 K7 ek kural 1): ilk test `current_user`'ın gerçekten
 * `app_tenant` olduğunu doğrular. `SET LOCAL ROLE` transaction DIŞINDA
 * sessizce etkisizdir → sorgu süperuser olarak koşar ve tüm blok sahte-yeşil
 * olur. S134'te bu tuzağa üç kez düşüldü.
 */
describe.skipIf(DB_URL === undefined || DB_URL.length === 0)(
  'ADR-041 F4e-2 — users + refresh_tokens RLS izolasyonu',
  () => {
    const U_TA = randomUUID();
    const U_TB = randomUUID();
    const USER_A = randomUUID();
    const USER_B = randomUUID();
    const TOK_A = randomUUID();
    const TOK_B = randomUUID();
    const FAM_A = randomUUID();
    const FAM_B = randomUUID();
    /** Hash'ler global unique olmak zorunda (refresh_tokens_token_hash_uq). */
    const HASH_A = randomBytes(32);
    const HASH_B = randomBytes(32);
    const DUMMY_HASH = `$2b$12$${'x'.repeat(53)}`;

    const uc: Partial<Ctx> = {};

    beforeAll(async () => {
      const pool = createPool({ connectionString: DB_URL ?? '' });
      uc.pool = pool;
      uc.db = createKysely(pool);
      const db = uc.db;
      await db
        .insertInto('tenants')
        .values([
          { id: U_TA, name: `u-a-${U_TA.slice(0, 8)}`, slug: `u-a-${U_TA.slice(0, 8)}` },
          { id: U_TB, name: `u-b-${U_TB.slice(0, 8)}`, slug: `u-b-${U_TB.slice(0, 8)}` },
        ])
        .execute();
      // Seed süperuser (BYPASSRLS) ile — izolasyon yalnız app_tenant altında
      // beklenir. `password_hash` gerçek bcrypt gerektirmez (bu blok login
      // akışını değil policy'yi sınar).
      await db
        .insertInto('users')
        .values([
          {
            id: USER_A,
            tenant_id: U_TA,
            email: `u-a-${USER_A}@example.com`,
            username: `u-a-${USER_A.slice(0, 8)}`,
            password_hash: DUMMY_HASH,
            role: 'admin',
          },
          {
            id: USER_B,
            tenant_id: U_TB,
            email: `u-b-${USER_B}@example.com`,
            username: `u-b-${USER_B.slice(0, 8)}`,
            password_hash: DUMMY_HASH,
            role: 'admin',
          },
        ])
        .execute();
      await db
        .insertInto('refresh_tokens')
        .values([
          {
            id: TOK_A,
            tenant_id: U_TA,
            user_id: USER_A,
            token_hash: HASH_A,
            family_id: FAM_A,
            expires_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
          },
          {
            id: TOK_B,
            tenant_id: U_TB,
            user_id: USER_B,
            token_hash: HASH_B,
            family_id: FAM_B,
            expires_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
          },
        ])
        .execute();
    });

    afterAll(async () => {
      if (uc.db && uc.pool) {
        await uc.db
          .deleteFrom('refresh_tokens')
          .where('tenant_id', 'in', [U_TA, U_TB])
          .execute();
        await uc.db.deleteFrom('users').where('tenant_id', 'in', [U_TA, U_TB]).execute();
        await uc.db.deleteFrom('tenants').where('id', 'in', [U_TA, U_TB]).execute();
        await uc.pool.end();
      }
    });

    it('ROL TEYİDİ: withTenant + SET LOCAL ROLE içinde current_user = app_tenant', async () => {
      const db = uc.db!;
      const who = await withTenant(db, U_TA, async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        const r = await sql<{ u: string }>`select current_user as u`.execute(trx);
        return r.rows[0]?.u;
      });
      expect(who).toBe('app_tenant');
    });

    it('users + refresh_tokens: force-RLS gerçekten AÇIK (mig 065)', async () => {
      const db = uc.db!;
      const r = await sql<{
        t: string;
        enabled: boolean;
        forced: boolean;
      }>`select relname as t, relrowsecurity as enabled, relforcerowsecurity as forced
         from pg_class
         where oid in ('public.users'::regclass, 'public.refresh_tokens'::regclass)
         order by relname`.execute(db);
      expect(r.rows).toHaveLength(2);
      for (const row of r.rows) {
        expect(row.enabled, row.t).toBe(true);
        expect(row.forced, row.t).toBe(true);
      }
    });

    // ── users ──────────────────────────────────────────────────────────────
    it('users: A context içinde app_tenant yalnız A satırını görür, B görünmez', async () => {
      const db = uc.db!;
      const seen = await withTenant(db, U_TA, async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        const r = await sql<{ id: string }>`
          select id from users where id = ${USER_A}::uuid or id = ${USER_B}::uuid
        `.execute(trx);
        return r.rows.map((row) => row.id);
      });
      expect(seen).toContain(USER_A);
      expect(seen).not.toContain(USER_B);
    });

    it('users: B context içinde A kullanıcısının e-postasıyla lookup 0 satır (login tenant-ötesi KAPALI)', async () => {
      // Bu, fazın birincil güvenlik iddiası: uygulama-katmanı tenant yüklemi
      // tek bir yerde unutulsa bile başka tenant'ın kullanıcısıyla giriş
      // yapılamaz, çünkü satır DB'de görünmez.
      const db = uc.db!;
      const rows = await withTenant(db, U_TB, async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        const r = await sql<{ id: string }>`
          select id from users where email = ${`u-a-${USER_A}@example.com`}
        `.execute(trx);
        return r.rows;
      });
      expect(rows).toHaveLength(0);
    });

    it('users: B context içinde A satırına UPDATE 0 satır etkiler (generic policy USING)', async () => {
      const db = uc.db!;
      const affected = await withTenant(db, U_TB, async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        const r = await sql<{ id: string }>`
          update users set role = 'waiter' where id = ${USER_A}::uuid returning id
        `.execute(trx);
        return r.rows.length;
      });
      expect(affected).toBe(0);
      const row = await db
        .selectFrom('users')
        .select('role')
        .where('id', '=', USER_A)
        .executeTakeFirst();
      expect(row?.role).toBe('admin');
    });

    it('users: A context içinde KENDİ satırına UPDATE ÇALIŞIR (generic FOR ALL — istenen davranış)', async () => {
      // audit_logs'tan BİLİNÇLİ fark (Amd7 K2): orada UPDATE/DELETE policy'si
      // YOKTUR (immutable denetim izi); burada vardır ve olmalıdır.
      const db = uc.db!;
      const affected = await withTenant(db, U_TA, async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        const r = await sql<{ id: string }>`
          update users set username = ${`u-a2-${USER_A.slice(0, 8)}`} where id = ${USER_A}::uuid returning id
        `.execute(trx);
        return r.rows.length;
      });
      expect(affected).toBe(1);
    });

    it('users: B context içinde A satırına DELETE 0 satır etkiler', async () => {
      const db = uc.db!;
      const affected = await withTenant(db, U_TB, async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        const r = await sql<{ id: string }>`
          delete from users where id = ${USER_A}::uuid returning id
        `.execute(trx);
        return r.rows.length;
      });
      expect(affected).toBe(0);
      const row = await db
        .selectFrom('users')
        .select('id')
        .where('id', '=', USER_A)
        .executeTakeFirst();
      expect(row?.id).toBe(USER_A);
    });

    it('users: A context içinde B tenant_id ile INSERT WITH CHECK ihlali', async () => {
      const db = uc.db!;
      const rogueId = randomUUID();
      await expect(
        withTenant(db, U_TA, async (trx) => {
          await sql`set local role app_tenant`.execute(trx);
          await sql`
            insert into users (id, tenant_id, email, username, password_hash, role)
            values (${rogueId}::uuid, ${U_TB}::uuid, ${`rogue-${rogueId}@example.com`},
                    ${`rogue-${rogueId.slice(0, 8)}`}, ${DUMMY_HASH}, 'admin')
          `.execute(trx);
        }),
      ).rejects.toThrow();
    });

    it('users: fail-closed — boş context + app_tenant → sıfır satır', async () => {
      const db = uc.db!;
      const rows = await db.transaction().execute(async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        return sql<{ n: number }>`select count(*)::int as n from users`.execute(trx);
      });
      expect(rows.rows[0]?.n).toBe(0);
    });

    // ── refresh_tokens ─────────────────────────────────────────────────────
    it('refresh_tokens: A context içinde yalnız A ailesinin satırı görünür', async () => {
      const db = uc.db!;
      const seen = await withTenant(db, U_TA, async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        const r = await sql<{ id: string }>`
          select id from refresh_tokens where id = ${TOK_A}::uuid or id = ${TOK_B}::uuid
        `.execute(trx);
        return r.rows.map((row) => row.id);
      });
      expect(seen).toContain(TOK_A);
      expect(seen).not.toContain(TOK_B);
    });

    it('refresh_tokens: B context içinde A token_hash lookup 0 satır (hash GLOBAL unique olsa bile)', async () => {
      // `refresh_tokens_token_hash_uq` global'dir (ADR-002 §4.2) — yani hash
      // bilen biri tenant filtresi olmadan satırı bulabilirdi. RLS bunu
      // DB'de kapatır: çalınmış bir token başka tenant context'inde ÇÖZÜLEMEZ.
      const db = uc.db!;
      const rows = await withTenant(db, U_TB, async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        const r = await sql<{ id: string }>`
          select id from refresh_tokens where token_hash = ${HASH_A}
        `.execute(trx);
        return r.rows;
      });
      expect(rows).toHaveLength(0);
    });

    it('refresh_tokens: B context A ailesini revoke edemez (tenant-ötesi oturum DoS kapalı)', async () => {
      const db = uc.db!;
      const affected = await withTenant(db, U_TB, async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        const r = await sql<{ id: string }>`
          update refresh_tokens set revoked_at = now(), revoked_reason = 'reuse_detected'
          where family_id = ${FAM_A}::uuid returning id
        `.execute(trx);
        return r.rows.length;
      });
      expect(affected).toBe(0);
      const row = await db
        .selectFrom('refresh_tokens')
        .select('revoked_at')
        .where('id', '=', TOK_A)
        .executeTakeFirst();
      expect(row?.revoked_at).toBeNull();
    });

    it('refresh_tokens: B context içinde A satırına DELETE 0 satır etkiler', async () => {
      const db = uc.db!;
      const affected = await withTenant(db, U_TB, async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        const r = await sql<{ id: string }>`
          delete from refresh_tokens where id = ${TOK_A}::uuid returning id
        `.execute(trx);
        return r.rows.length;
      });
      expect(affected).toBe(0);
    });

    it('refresh_tokens: A context KENDİ satırını DELETE edebilir (generic FOR ALL — istenen)', async () => {
      // `deleteAllForUser` (parola sıfırlama, ADR-002 §10.4) HARD-DELETE'tir →
      // DELETE policy'si gerçekten gereklidir.
      const db = uc.db!;
      const tmpId = randomUUID();
      await db
        .insertInto('refresh_tokens')
        .values({
          id: tmpId,
          tenant_id: U_TA,
          user_id: USER_A,
          token_hash: randomBytes(32),
          family_id: randomUUID(),
          expires_at: new Date(Date.now() + 60_000),
        })
        .execute();
      const affected = await withTenant(db, U_TA, async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        const r = await sql<{ id: string }>`
          delete from refresh_tokens where id = ${tmpId}::uuid returning id
        `.execute(trx);
        return r.rows.length;
      });
      expect(affected).toBe(1);
    });

    it('refresh_tokens: A context içinde B tenant_id ile INSERT WITH CHECK ihlali', async () => {
      const db = uc.db!;
      const rogueId = randomUUID();
      await expect(
        withTenant(db, U_TA, async (trx) => {
          await sql`set local role app_tenant`.execute(trx);
          await sql`
            insert into refresh_tokens (id, tenant_id, user_id, token_hash, family_id, expires_at)
            values (${rogueId}::uuid, ${U_TB}::uuid, ${USER_B}::uuid, ${randomBytes(32)},
                    ${randomUUID()}::uuid, now() + interval '1 day')
          `.execute(trx);
        }),
      ).rejects.toThrow();
    });

    it('refresh_tokens: fail-closed — boş context + app_tenant → sıfır satır', async () => {
      const db = uc.db!;
      const rows = await db.transaction().execute(async (trx) => {
        await sql`set local role app_tenant`.execute(trx);
        return sql<{ n: number }>`select count(*)::int as n from refresh_tokens`.execute(
          trx,
        );
      });
      expect(rows.rows[0]?.n).toBe(0);
    });
  },
);

/**
 * ADR-054 K6.3 — RLS'siz platform tabloları (`tenants`, `pgmigrations`) davranış
 * kanıtı. RLS yokken tablo yetkisi TEK sınırdır: uygulama rolü (`app_tenant`)
 * ve BYPASSRLS `cron_purger` `tenants`'ı yalnız OKUR, `pgmigrations`'a hiç
 * erişemez. Uygulama havuzu prod-sadık `createAppTenantPool` (connect-time
 * `role=app_tenant`); fixture süper kullanıcı havuzuyla yazılır.
 */
const PT_TENANT = randomUUID();

describe.skipIf(DB_URL === undefined || DB_URL.length === 0)(
  'ADR-054 — RLS\'siz platform tablolarında en az yetki (42501)',
  () => {
    const pc: Partial<Ctx & { appPool: Pool; appDb: Kysely<DB> }> = {};

    beforeAll(async () => {
      pc.pool = createPool({ connectionString: DB_URL ?? '' });
      pc.db = createKysely(pc.pool);
      pc.appPool = createAppTenantPool(DB_URL ?? '');
      pc.appDb = createKysely(pc.appPool);
      await pc.db
        .insertInto('tenants')
        .values({
          id: PT_TENANT,
          name: `pt-${PT_TENANT.slice(0, 8)}`,
          slug: `pt-${PT_TENANT.slice(0, 8)}`,
        })
        .execute();
    });

    afterAll(async () => {
      await pc.appDb?.destroy();
      if (pc.db) {
        await pc.db.deleteFrom('tenants').where('id', '=', PT_TENANT).execute();
        await pc.db.destroy();
      }
    });

    const permissionDenied = { code: '42501' };

    it('app_tenant havuzu: rol gerçekten app_tenant (sahte-yeşil değil)', async () => {
      const res = await sql<{ u: string }>`select current_user as u`.execute(pc.appDb!);
      expect(res.rows[0]?.u).toBe('app_tenant');
    });

    it('app_tenant: tenants slug ile SELECT çalışır (tenant çözümü kırılmaz)', async () => {
      const row = await pc
        .appDb!.selectFrom('tenants')
        .select(['id'])
        .where('slug', '=', `pt-${PT_TENANT.slice(0, 8)}`)
        .executeTakeFirst();
      expect(row?.id).toBe(PT_TENANT);
    });

    it('app_tenant: tenants INSERT → 42501', async () => {
      const id = randomUUID();
      await expect(
        pc
          .appDb!.insertInto('tenants')
          .values({ id, name: `pt-${id.slice(0, 8)}`, slug: `pt-${id.slice(0, 8)}` })
          .execute(),
      ).rejects.toMatchObject(permissionDenied);
    });

    it('app_tenant: tenants UPDATE (deleted_at / ad) → 42501, satır değişmedi', async () => {
      await expect(
        pc
          .appDb!.updateTable('tenants')
          .set({ name: 'ele-gecirildi', deleted_at: null })
          .where('id', '=', PT_TENANT)
          .execute(),
      ).rejects.toMatchObject(permissionDenied);
      const row = await pc
        .db!.selectFrom('tenants')
        .select(['name'])
        .where('id', '=', PT_TENANT)
        .executeTakeFirst();
      expect(row?.name).toBe(`pt-${PT_TENANT.slice(0, 8)}`);
    });

    it('app_tenant: tenants DELETE → 42501, satır duruyor (CASCADE kaçışı kapalı)', async () => {
      await expect(
        pc.appDb!.deleteFrom('tenants').where('id', '=', PT_TENANT).execute(),
      ).rejects.toMatchObject(permissionDenied);
      const row = await pc
        .db!.selectFrom('tenants')
        .select(['id'])
        .where('id', '=', PT_TENANT)
        .executeTakeFirst();
      expect(row?.id).toBe(PT_TENANT);
    });

    it('app_tenant: tenants TRUNCATE → 42501', async () => {
      await expect(sql`truncate table tenants cascade`.execute(pc.appDb!)).rejects.toMatchObject(
        permissionDenied,
      );
    });

    it('app_tenant: pgmigrations SELECT / INSERT / UPDATE / DELETE → 42501', async () => {
      const db = pc.appDb!;
      await expect(sql`select count(*) from pgmigrations`.execute(db)).rejects.toMatchObject(
        permissionDenied,
      );
      await expect(sql`select name from pgmigrations limit 1`.execute(db)).rejects.toMatchObject(
        permissionDenied,
      );
      await expect(
        sql`insert into pgmigrations (name, run_on) values ('999_sahte', now())`.execute(db),
      ).rejects.toMatchObject(permissionDenied);
      await expect(
        sql`update pgmigrations set run_on = now() where false`.execute(db),
      ).rejects.toMatchObject(permissionDenied);
      await expect(sql`delete from pgmigrations where false`.execute(db)).rejects.toMatchObject(
        permissionDenied,
      );
    });

    it('cron_purger: tenants SELECT çalışır, UPDATE / DELETE → 42501', async () => {
      const db = pc.db!;
      const seen = await db.transaction().execute(async (trx) => {
        await sql`set local role cron_purger`.execute(trx);
        const res = await sql<{ n: number }>`
          select count(*)::int as n from tenants where id = ${PT_TENANT}
        `.execute(trx);
        return res.rows[0]?.n ?? 0;
      });
      expect(seen).toBe(1);
      await expect(
        db.transaction().execute(async (trx) => {
          await sql`set local role cron_purger`.execute(trx);
          await sql`update tenants set deleted_at = now() where id = ${PT_TENANT}`.execute(trx);
        }),
      ).rejects.toMatchObject(permissionDenied);
      await expect(
        db.transaction().execute(async (trx) => {
          await sql`set local role cron_purger`.execute(trx);
          await sql`delete from tenants where id = ${PT_TENANT}`.execute(trx);
        }),
      ).rejects.toMatchObject(permissionDenied);
    });

    it('cron_purger: pgmigrations SELECT → 42501', async () => {
      await expect(
        pc.db!.transaction().execute(async (trx) => {
          await sql`set local role cron_purger`.execute(trx);
          await sql`select count(*) from pgmigrations`.execute(trx);
        }),
      ).rejects.toMatchObject(permissionDenied);
    });
  },
);
