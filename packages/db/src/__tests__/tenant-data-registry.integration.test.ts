import { ALLOWED_KEYS } from '@restoran-pos/shared-domain';
import { sql, type Kysely } from 'kysely';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '../connection.js';
import type { DB } from '../generated.js';
import { createKysely } from '../kysely.js';
import {
  AUDIT_EVENTS_KEPT,
  AUDIT_EVENTS_NOT_KEPT,
  TENANT_DATA_REGISTRY,
  TENANT_PURGE_ORDER,
} from '../tenant-data-registry.js';

/**
 * ADR-066 K7 — the registry against the real, fully migrated database:
 * test 1 (completeness), test 2 (columns) and the foreign key half of test 4.
 * Each check has a negative control that really changes the catalog (rolled
 * back) or the order, and asserts the exact message.
 */

const DB_URL = process.env['DATABASE_URL'];

/** table → columns, for every tenant-bound table plus `tenants` itself (K6). */
type TenantCatalog = ReadonlyMap<string, readonly string[]>;

interface BlockingForeignKey {
  name: string;
  child: string;
  parent: string;
}

async function readTenantCatalog(db: Kysely<DB>): Promise<TenantCatalog> {
  const { rows } = await sql<{ table: string; columns: string[] }>`
    SELECT c.relname::text AS "table", array_agg(a.attname::text ORDER BY a.attnum) AS columns
    FROM pg_class c
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
    WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')
    GROUP BY c.relname
    HAVING c.relname = 'tenants' OR bool_or(a.attname ~ '(^|_)tenant_id$')
    ORDER BY c.relname`.execute(db);
  return new Map(rows.map((row) => [row.table, row.columns]));
}

/** A self-reference is not an ordering problem: one statement deletes all rows (K5). */
async function readBlockingForeignKeys(db: Kysely<DB>): Promise<BlockingForeignKey[]> {
  const { rows } = await sql<BlockingForeignKey>`
    SELECT con.conname::text AS name, child.relname::text AS child, parent.relname::text AS parent
    FROM pg_constraint con
    JOIN pg_class child ON child.oid = con.conrelid
    JOIN pg_class parent ON parent.oid = con.confrelid
    WHERE con.contype = 'f' AND con.confdeltype IN ('a', 'r') AND con.conrelid <> con.confrelid
      AND parent.relnamespace = 'public'::regnamespace
    ORDER BY child.relname, con.conname`.execute(db);
  return rows;
}

function completenessProblems(catalog: TenantCatalog): string[] {
  const registered = Object.keys(TENANT_DATA_REGISTRY);
  return [
    ...[...catalog.keys()]
      .filter((table) => !registered.includes(table))
      .map(
        (table) =>
          `${table} tablosu silme ve indirme kaydında yok; \`tenant-data-registry.ts\`'e satır ekleyin (ADR-066 K7)`,
      ),
    ...registered
      .filter((table) => !catalog.has(table))
      .map((table) => `${table} kayıtta var ama veritabanında işletmeye bağlı böyle bir tablo yok (ADR-066 K7)`),
  ];
}

function columnProblems(catalog: TenantCatalog): string[] {
  return Object.entries(TENANT_DATA_REGISTRY).flatMap(([table, rule]) => {
    if (!('columns' in rule.export)) return [];
    const registered = Object.keys(rule.export.columns);
    const actual = catalog.get(table) ?? [];
    return [
      ...actual
        .filter((column) => !registered.includes(column))
        .map(
          (column) =>
            `${table}.${column} kolonu indirme kaydında yok; \`tenant-data-registry.ts\`'te "dosyada" ya da "dosyada değil, sebebi" yazın (ADR-066 K7)`,
        ),
      ...registered
        .filter((column) => !actual.includes(column))
        .map((column) => `${table}.${column} kayıtta var ama veritabanında yok (ADR-066 K7)`),
    ];
  });
}

/** Also catches a kept or unregistered child that would block the purge. */
function orderProblems(foreignKeys: readonly BlockingForeignKey[], order: readonly string[]): string[] {
  return foreignKeys
    .filter(({ child, parent }) => {
      const parentAt = order.indexOf(parent);
      const childAt = order.indexOf(child);
      return parentAt !== -1 && (childAt === -1 || childAt > parentAt);
    })
    .map(
      ({ name, child, parent }) =>
        `${child}, ${parent} tablosundan önce silinmeli (${name}); TENANT_PURGE_ORDER'ı düzeltin (ADR-066 K5)`,
    );
}

class RollbackSignal extends Error {
  constructor(readonly catalog: TenantCatalog) {
    super('negative control rollback');
  }
}

/** Known events (ALLOWED_KEYS has one key per shared-types event) not decided exactly once. */
function auditEventProblems(known: readonly string[]): string[] {
  const kept: readonly string[] = AUDIT_EVENTS_KEPT;
  return known
    .filter((event) => /^(subscription|tenant)\./.test(event))
    .filter((event) => kept.includes(event) === event in AUDIT_EVENTS_NOT_KEPT)
    .map(
      (event) =>
        `${event} olayı silmede kalsın mı: AUDIT_EVENTS_KEPT ya da AUDIT_EVENTS_NOT_KEPT'ten tam birine yazın (ADR-066 K5)`,
    );
}

describe('audit events that survive the purge (ADR-066 K5)', () => {
  it('decides every subscription.* and tenant.* event', () => {
    expect(auditEventProblems(Object.keys(ALLOWED_KEYS))).toEqual([]);
  });

  it('names a new event', () => {
    expect(auditEventProblems([...Object.keys(ALLOWED_KEYS), 'subscription.zz_new'])).toEqual([
      "subscription.zz_new olayı silmede kalsın mı: AUDIT_EVENTS_KEPT ya da AUDIT_EVENTS_NOT_KEPT'ten tam birine yazın (ADR-066 K5)",
    ]);
  });
});

describe.skipIf(!DB_URL)('tenant data registry (ADR-066 K7)', () => {
  let pool: Pool;
  let db: Kysely<DB>;

  beforeAll(() => {
    pool = createPool({ connectionString: DB_URL ?? '', max: 2 });
    db = createKysely(pool);
  });

  afterAll(async () => {
    await db.destroy();
  });

  /** Runs `statement`, reads the catalog in the SAME transaction, always rolls back. */
  async function catalogAfter(statement: string): Promise<TenantCatalog> {
    try {
      await db.transaction().execute(async (trx) => {
        await sql.raw(statement).execute(trx);
        throw new RollbackSignal(await readTenantCatalog(trx));
      });
    } catch (err) {
      if (err instanceof RollbackSignal) return err.catalog;
      throw err;
    }
    throw new Error('transaction unexpectedly committed');
  }

  describe('1. completeness', () => {
    it('registers exactly the tenant-bound tables of the database', async () => {
      expect(completenessProblems(await readTenantCatalog(db))).toEqual([]);
    });

    it.each(['tenant_id', 'used_tenant_id'])('names a new table bound through %s', async (column) => {
      const catalog = await catalogAfter(`CREATE TABLE public.zz_forgotten (${column} uuid)`);

      expect(completenessProblems(catalog)).toEqual([
        "zz_forgotten tablosu silme ve indirme kaydında yok; `tenant-data-registry.ts`'e satır ekleyin (ADR-066 K7)",
      ]);
    });
  });

  describe('2. columns', () => {
    it('decides every column of every exported table', async () => {
      expect(columnProblems(await readTenantCatalog(db))).toEqual([]);
    });

    it('names a new column of an exported table', async () => {
      const catalog = await catalogAfter('ALTER TABLE public.areas ADD COLUMN zz_new text');

      expect(columnProblems(catalog)).toEqual([
        'areas.zz_new kolonu indirme kaydında yok; `tenant-data-registry.ts`\'te "dosyada" ya da "dosyada değil, sebebi" yazın (ADR-066 K7)',
      ]);
    });
  });

  describe('4. deletion order (foreign keys)', () => {
    it('lists every table marked "delete" exactly once', () => {
      const deleted = Object.entries(TENANT_DATA_REGISTRY)
        .filter(([, rule]) => rule.purge === 'delete')
        .map(([table]) => table);

      expect([...TENANT_PURGE_ORDER].sort()).toEqual(deleted.sort());
    });

    it('deletes the child before the parent for every blocking foreign key', async () => {
      expect(orderProblems(await readBlockingForeignKeys(db), TENANT_PURGE_ORDER)).toEqual([]);
    });

    it('names both tables when the parent comes first', async () => {
      const reversed = TENANT_PURGE_ORDER.map((table) =>
        table === 'refunds' ? 'payments' : table === 'payments' ? 'refunds' : table,
      );

      const problems = orderProblems(await readBlockingForeignKeys(db), reversed);

      expect(problems).toContainEqual(
        expect.stringMatching(/^refunds, payments tablosundan önce silinmeli \(.+\); TENANT_PURGE_ORDER'ı düzeltin/),
      );
    });

    it('names a child that is not deleted at all', async () => {
      const withoutRefunds = TENANT_PURGE_ORDER.filter((table) => table !== 'refunds');

      const problems = orderProblems(await readBlockingForeignKeys(db), withoutRefunds);

      expect(problems).toEqual([expect.stringMatching(/^refunds, payments tablosundan önce silinmeli/)]);
    });
  });
});
