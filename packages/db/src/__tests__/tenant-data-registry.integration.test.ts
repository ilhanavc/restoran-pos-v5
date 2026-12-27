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

/** ON DELETE CASCADE / SET NULL from a kept table to a deleted one: the purge would change the evidence. */
async function readEvidenceLosses(db: Kysely<DB>): Promise<string[]> {
  const rules: Readonly<Record<string, { purge: string }>> = TENANT_DATA_REGISTRY;
  const { rows } = await sql<{ child: string; parent: string; name: string }>`
    SELECT child.relname::text AS child, parent.relname::text AS parent, con.conname::text AS name
    FROM pg_constraint con
    JOIN pg_class child ON child.oid = con.conrelid
    JOIN pg_class parent ON parent.oid = con.confrelid
    WHERE con.contype = 'f' AND con.confdeltype IN ('c', 'n', 'd')
      AND parent.relnamespace = 'public'::regnamespace
    ORDER BY child.relname, con.conname`.execute(db);
  return rows
    .filter(({ child, parent }) => rules[child]?.purge === 'keep' && rules[parent]?.purge === 'delete')
    .map(({ child, parent, name }) => `${child} kalacak, ama ${parent} silinince satırı değişir ya da gider (${name}) (ADR-066 K5)`);
}

/** Events that only a database function writes (as in migration 087) are in no TypeScript list. */
async function readEventsInFunctions(db: Kysely<DB>): Promise<string[]> {
  const { rows } = await sql<{ event: string }>`
    SELECT DISTINCT m[1] AS event
    FROM pg_proc p, regexp_matches(p.prosrc, '''((?:subscription|tenant)\\.[a-z_]+)''', 'g') AS m
    WHERE p.pronamespace = 'public'::regnamespace`.execute(db);
  return rows.map((row) => row.event);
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
  constructor() {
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

  /** Runs `statement`, reads in the SAME transaction, always rolls back. */
  async function readAfter<T>(statement: string, read: (trx: Kysely<DB>) => Promise<T>): Promise<T> {
    let result: T | undefined;
    try {
      await db.transaction().execute(async (trx) => {
        await sql.raw(statement).execute(trx);
        result = await read(trx);
        throw new RollbackSignal();
      });
    } catch (err) {
      if (err instanceof RollbackSignal && result !== undefined) return result;
      throw err;
    }
    throw new Error('transaction unexpectedly committed');
  }
  const catalogAfter = (statement: string): Promise<TenantCatalog> => readAfter(statement, readTenantCatalog);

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

  describe('what is kept', () => {
    it('no kept table changes when a deleted one goes', async () => {
      expect(await readEvidenceLosses(db)).toEqual([]);
    });

    it('names a kept table that would lose its rows', async () => {
      const losses = await readAfter(
        'ALTER TABLE public.legal_acceptances ADD CONSTRAINT zz_fk FOREIGN KEY (id) REFERENCES public.orders (id) ON DELETE CASCADE NOT VALID',
        readEvidenceLosses,
      );
      expect(losses).toEqual(['legal_acceptances kalacak, ama orders silinince satırı değişir ya da gider (zz_fk) (ADR-066 K5)']);
    });

    it('decides every event that a database function writes', async () => {
      const events = await readEventsInFunctions(db);
      expect(events).toContain('subscription.payment_recorded'); // the reading itself works
      expect(auditEventProblems(events)).toEqual([]);
    });

    it.each(Object.entries(TENANT_DATA_REGISTRY).flatMap(([table, rule]) => ('keepWhen' in rule ? [[table, rule.keepWhen] as const] : [])))(
      '%s: the condition is valid SQL on the real table',
      async (table, keepWhen) => {
        await sql`SELECT 1 FROM ${sql.table(table)} WHERE ${sql.raw(keepWhen)} LIMIT 0`.execute(db);
      },
    );
  });

  describe('4. deletion order (foreign keys)', () => {
    it('lists every table marked "delete" exactly once', () => {
      const deleted = Object.entries(TENANT_DATA_REGISTRY)
        .filter(([, rule]) => rule.purge === 'delete')
        .map(([table]) => table);

      expect([...TENANT_PURGE_ORDER].sort()).toEqual(deleted.sort());
    });

    it('the database function uses the same tables, order and kept events', async () => {
      const { rows } = await sql<{ tables: string[]; events: string[] }>`
        SELECT tenant_purge_tables() AS tables, tenant_purge_kept_events() AS events`.execute(db);
      expect(rows[0]?.tables).toEqual([...TENANT_PURGE_ORDER]);
      expect([...(rows[0]?.events ?? [])].sort()).toEqual([...AUDIT_EVENTS_KEPT].sort());
    });

    it('the tables it leaves alone are exactly the kept ones', async () => {
      const { rows } = await sql<{ def: string }>`
        SELECT pg_get_functiondef('public.tenant_purge_run(uuid, integer)'::regprocedure) AS def`.execute(db);
      const list = /v_untouched CONSTANT text\[\] := ARRAY\[([\s\S]*?)\]/.exec(rows[0]?.def ?? '')?.[1] ?? '';
      const kept = Object.entries(TENANT_DATA_REGISTRY)
        .filter(([table, rule]) => rule.purge === 'keep' && table !== 'tenants') // checked by itself at the end
        .map(([table]) => table);
      expect([...list.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]).sort()).toEqual(kept.sort());
    });

    it('every DELETE and UPDATE in the two functions reports whose rows it touched (K6)', async () => {
      const { rows } = await sql<{ def: string }>`
        SELECT pg_get_functiondef(p.oid) AS def FROM pg_proc p
         WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN ('tenant_purge_close', 'tenant_purge_run')`.execute(db);
      expect(rows).toHaveLength(2);
      for (const { def } of rows) {
        const writes = [...def.matchAll(/\b(DELETE FROM|UPDATE) public\.[\s\S]*?(?=\n?\s*\)\s*(?:\n|\s)*SELECT)/g)];
        const all = def.match(/\b(DELETE FROM|UPDATE) public\./g) ?? [];
        expect(writes).toHaveLength(all.length);
        for (const [statement] of writes) expect(statement).toMatch(/RETURNING (tenant_id|id)$/);
      }
    });

    it('tenant_purger may read and delete every listed table, and a policy lets it', async () => {
      const { rows } = await sql<{ table: string; ok: boolean }>`
        SELECT t AS "table",
               has_table_privilege('tenant_purger', 'public.' || t, 'SELECT')
               AND has_table_privilege('tenant_purger', 'public.' || t, 'DELETE')
               AND EXISTS (SELECT 1 FROM pg_policy p
                            WHERE p.polrelid = ('public.' || t)::regclass AND p.polcmd IN ('d', '*')
                              AND (p.polroles = '{0}' OR 'tenant_purger'::regrole = ANY (p.polroles))) AS ok
          FROM unnest(tenant_purge_tables()) AS t`.execute(db);
      expect(rows.filter((row) => !row.ok)).toEqual([]);
      expect(rows).toHaveLength(TENANT_PURGE_ORDER.length);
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
