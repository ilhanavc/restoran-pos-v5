import { sql, type Kysely, type RawBuilder } from 'kysely';
import {
  TENANT_DATA_REGISTRY,
  type DB,
  type ExportColumn,
  type ExportSheet,
  type TenantTableRule,
} from '@restoran-pos/db';
import { EXPORT_LABELS } from './labels.js';

/**
 * ADR-066 K3 — which rows and columns go on which sheet. Headings, blanks and
 * substitutes come from `tenant-data-registry.ts`; only what the registry cannot
 * say (joins, row order, which rows are left out) lives here. All SQL text in this
 * file is constant; values are always parameters.
 */

export type CellKind = 'text' | 'number' | 'money' | 'date' | 'datetime' | 'yesNo';
export interface SheetColumn {
  heading: string;
  kind: CellKind;
}
interface SourceColumn extends SheetColumn {
  /** Alias `m` is the table itself. */
  value: RawBuilder<unknown>;
  labels?: Readonly<Record<string, string>>;
}

type Registry = typeof TENANT_DATA_REGISTRY;
/** A new exported table does not compile until it has a plan below. */
type ExportedTable = {
  [T in keyof Registry]: Registry[T]['export'] extends { sheet: string } ? T : never;
}[keyof Registry];

interface TablePlan {
  joins?: string;
  /** Rows that are left out. */
  where?: string;
  /** Unique, non-null order; every batch continues after the last row's keys. */
  keys: readonly (readonly [expression: string, type: string])[];
  /** Rows are written right under their parent row. */
  parent?: { table: ExportedTable; column: string; repeat: readonly string[] };
}

const ORDER_JOIN = `JOIN public.orders o ON o.id = m.order_id AND o.tenant_id = m.tenant_id
  LEFT JOIN public.customers dc ON dc.id = o.customer_id AND dc.tenant_id = o.tenant_id`;
const CUSTOMER_JOIN = 'JOIN public.customers c ON c.id = m.customer_id AND c.tenant_id = m.tenant_id';
const BY_SORT = [['m.sort_order', 'int'], ['m.id', 'uuid']] as const;

/** `dc` = the order's customer; columns with `blankIfCustomerDeleted` need it. */
const PLANS: Readonly<Record<ExportedTable, TablePlan>> = {
  tenants: { keys: [['m.id', 'uuid']] },
  orders: {
    joins: 'LEFT JOIN public.customers dc ON dc.id = m.customer_id AND dc.tenant_id = m.tenant_id',
    keys: [['m.store_date', 'date'], ['m.order_no', 'int']],
  },
  order_items: {
    joins: ORDER_JOIN,
    keys: [['o.store_date', 'date'], ['o.order_no', 'int'], ['m.created_at', 'timestamptz'], ['m.id', 'uuid']],
  },
  order_item_attributes: {
    keys: [['m.created_at', 'timestamptz'], ['m.id', 'uuid']],
    parent: { table: 'order_items', column: 'order_item_id', repeat: ['Sipariş no', 'Sipariş tarihi', 'Ürün'] },
  },
  platform_orders: { keys: [['m.placed_at', 'timestamptz'], ['m.id', 'uuid']] },
  payments: {
    joins: ORDER_JOIN,
    keys: [['o.store_date', 'date'], ['o.order_no', 'int'], ['m.created_at', 'timestamptz'], ['m.id', 'uuid']],
  },
  payment_items: {
    joins: `JOIN public.payments p ON p.id = m.payment_id AND p.tenant_id = m.tenant_id
      JOIN public.orders o ON o.id = p.order_id AND o.tenant_id = p.tenant_id
      LEFT JOIN public.customers dc ON dc.id = o.customer_id AND dc.tenant_id = o.tenant_id`,
    keys: [['m.order_item_id', 'uuid']],
    parent: { table: 'payments', column: 'payment_id', repeat: ['Sipariş no', 'Sipariş tarihi'] },
  },
  refunds: {
    joins: 'JOIN public.payments p ON p.id = m.payment_id AND p.tenant_id = m.tenant_id',
    keys: [['m.created_at', 'timestamptz'], ['m.id', 'uuid']],
  },
  // K3.4 / Amendment 1: a deleted customer and a deleted address are not in the file.
  customers: { where: 'm.deleted_at IS NULL', keys: [['m.full_name', 'text'], ['m.id', 'uuid']] },
  customer_phones: {
    joins: CUSTOMER_JOIN,
    where: 'c.deleted_at IS NULL',
    keys: [['c.full_name', 'text'], ['m.id', 'uuid']],
  },
  customer_addresses: {
    joins: CUSTOMER_JOIN,
    where: 'c.deleted_at IS NULL AND NOT m.is_deleted',
    keys: [['c.full_name', 'text'], ['m.id', 'uuid']],
  },
  categories: { keys: BY_SORT },
  products: { keys: BY_SORT },
  product_variants: { keys: BY_SORT, parent: { table: 'products', column: 'product_id', repeat: [] } },
  attribute_groups: { keys: BY_SORT },
  attribute_options: { keys: BY_SORT, parent: { table: 'attribute_groups', column: 'group_id', repeat: [] } },
  product_attribute_groups: { keys: [['m.product_id', 'uuid'], ['m.sort_order', 'int'], ['m.id', 'uuid']] },
  category_attribute_groups: { keys: [['m.category_id', 'uuid'], ['m.sort_order', 'int'], ['m.id', 'uuid']] },
  areas: { keys: BY_SORT },
  tables: { keys: [['m.code', 'text'], ['m.id', 'uuid']] },
  users: { keys: [['m.username', 'text'], ['m.id', 'uuid']] },
  tenant_settings: { keys: [['m.tenant_id', 'uuid']] },
};

const IS_YEMEKSEPETI = `(${lookup('platform_connections', 'platform', 'm.connection_id')} = 'yemeksepeti')`;

/** Columns whose value is not simply "the column" or "the name behind the id". */
const VALUES: Readonly<Record<string, string>> = {
  // Stored name of whoever did it; older rows have only the user.
  'orders.discount_by_name': `coalesce(m.discount_by_name, ${lookup('users', 'username', 'm.discount_by_user_id')})`,
  'order_items.created_by_name': `coalesce(m.created_by_name, ${lookup('users', 'username', 'm.created_by_user_id')})`,
  // Rows older than the `raw_phone` column have it empty.
  'customer_phones.raw_phone': `coalesce(nullif(m.raw_phone, ''), m.normalized_phone)`,
  // ADR-067 Amd8: Yemeksepeti forbids showing who gives how much of a discount.
  'platform_orders.vendor_discount_cents': `(CASE WHEN ${IS_YEMEKSEPETI} THEN NULL ELSE m.vendor_discount_cents END)`,
  'platform_orders.platform_discount_cents': `(CASE WHEN ${IS_YEMEKSEPETI} THEN NULL ELSE m.platform_discount_cents END)`,
  // Percent, or kuruş when the discount is an amount.
  'orders.discount_value': `(CASE m.discount_type WHEN 'amount' THEN m.discount_value::float8 / 100 ELSE m.discount_value END)`,
};

/** Where an `orders.order_no` column finds its order. */
const ORDER_ID: Readonly<Record<string, string>> = { 'refunds.payment_id': 'p.order_id' };

function lookup(table: string, column: string, id: string): string {
  return `(SELECT t.${column} FROM public.${table} t WHERE t.id = ${id} AND t.tenant_id = m.tenant_id)`;
}

export interface TableSource {
  table: string;
  plan: TablePlan;
  columns: SourceColumn[];
}
export interface SheetSource {
  name: ExportSheet;
  columns: SheetColumn[];
  /** Tables in registry order; the rows of `children` go under their parent row. */
  tables: { source: TableSource; children: TableSource[] }[];
}

/** Every sheet of the file in registry order (= the order of K3.2). */
export async function loadSheets(db: Kysely<DB>, timeZone: string): Promise<SheetSource[]> {
  const types = await readColumnTypes(db);
  const bySheet = new Map<ExportSheet, TableSource[]>();
  for (const [table, rule] of Object.entries<TenantTableRule>(TENANT_DATA_REGISTRY)) {
    if (rule.export.columns === undefined) continue;
    const columns = Object.entries(rule.export.columns).flatMap(([column, c]) =>
      sourceColumns(table, column, c, types.get(`${table}.${column}`), timeZone).map((source) =>
        'blankIfCustomerDeleted' in c && c.blankIfCustomerDeleted === true
          ? { ...source, value: sql`CASE WHEN dc.deleted_at IS NULL THEN ${source.value} END` }
          : source,
      ),
    );
    const source = { table, plan: PLANS[table as ExportedTable], columns };
    bySheet.set(rule.export.sheet, [...(bySheet.get(rule.export.sheet) ?? []), source]);
  }
  return [...bySheet].map(([name, sources]) => ({
    name,
    columns: mergeColumns(sources),
    tables: sources
      .filter((source) => source.plan.parent === undefined)
      .map((source) => ({
        source,
        children: sources.filter((child) => child.plan.parent?.table === source.table),
      })),
  }));
}

/** The same heading twice on one sheet is one column (registry rule). */
function mergeColumns(sources: readonly TableSource[]): SheetColumn[] {
  const merged = new Map<string, SheetColumn>();
  for (const { heading, kind } of sources.flatMap((source) => source.columns)) {
    const known = merged.get(heading);
    if (known !== undefined && known.kind !== kind) {
      throw new Error(`tenant-export: "${heading}" iki ayrı türde yazılamaz (${known.kind}, ${kind})`);
    }
    merged.set(heading, { heading, kind });
  }
  return [...merged.values()];
}

async function readColumnTypes(db: Kysely<DB>): Promise<Map<string, string>> {
  const { rows } = await sql<{ name: string; type: string }>`
    SELECT c.relname || '.' || a.attname AS name, format_type(a.atttypid, NULL) AS type
    FROM pg_class c
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
    WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')`.execute(db);
  return new Map(rows.map((row) => [row.name, row.type]));
}

function sourceColumns(
  table: string,
  column: string,
  rule: ExportColumn,
  type: string | undefined,
  timeZone: string,
): SourceColumn[] {
  if (rule.skip !== undefined) return [];
  const { heading, writes } = rule;
  const name = `${table}.${column}`;
  const stored = VALUES[name] ?? `m.${column}`;

  if (writes === 'orders.order_no') {
    const orderId = ORDER_ID[name] ?? stored;
    return [
      { heading, kind: 'number', value: sql.raw(lookup('orders', 'order_no', orderId)) },
      // Order numbers restart every day, so the day goes beside the number.
      {
        heading: heading.replace(/no$/, 'tarihi'),
        kind: 'date',
        value: excelDate(lookup('orders', 'store_date', orderId)),
      },
    ];
  }
  if (writes === 'Evet / Hayır') {
    return [{ heading, kind: 'yesNo', value: sql.raw(`(${stored} IS NOT NULL)`) }];
  }
  if (writes !== undefined) {
    const [target = '', targetColumn = ''] = writes.split('.');
    const words = EXPORT_LABELS[writes];
    return [{ heading, kind: 'text', value: sql.raw(lookup(target, targetColumn, stored)), ...(words === undefined ? {} : { labels: words }) }];
  }

  const labels = EXPORT_LABELS[name];
  if (labels !== undefined) return [{ heading, kind: 'text', value: sql.raw(`${stored}::text`), labels }];
  // An amount discount may have kuruş; a whole-number format would show 20,50 as 21.
  if (name === 'orders.discount_value') return [{ heading, kind: 'money', value: sql.raw(stored) }];
  if (name === 'platform_orders.platform_discount_cents') {
    return [
      { heading, kind: 'money', value: sql.raw(`${stored}::float8 / 100`) },
      { heading: 'Toplam indirim (TL)', kind: 'money', value: sql.raw('(m.vendor_discount_cents + m.platform_discount_cents)::float8 / 100') },
    ];
  }
  if (column.includes('_cents')) return [{ heading, kind: 'money', value: sql.raw(`${stored}::float8 / 100`) }];
  switch (type) {
    case 'boolean':
      return [{ heading, kind: 'yesNo', value: sql.raw(stored) }];
    case 'date':
      return [{ heading, kind: 'date', value: excelDate(stored) }];
    case 'timestamp with time zone':
      return [
        {
          heading,
          kind: 'datetime',
          // Excel counts days from 1899-12-30 and knows no time zone.
          value: sql`(extract(epoch FROM (${sql.raw(stored)} AT TIME ZONE ${timeZone}::text)) / 86400 + 25569)::float8`,
        },
      ];
    case 'smallint':
    case 'integer':
      return [{ heading, kind: 'number', value: sql.raw(stored) }];
    case 'text[]':
      return [{ heading, kind: 'text', value: sql.raw(`array_to_string(${stored}, E'\\n')`) }];
    case 'text':
    case 'character varying':
      return [{ heading, kind: 'text', value: sql.raw(stored) }];
    default:
      throw new Error(`tenant-export: ${name} kolonunun türü (${type ?? 'yok'}) dosyaya yazılamıyor`);
  }
}

function excelDate(expression: string): RawBuilder<unknown> {
  return sql.raw(`(${expression} - DATE '1899-12-30')`);
}

type SourceRow = Record<string, unknown> & { __id: string | null; __parent: string | null };
export interface ExportRow {
  id: string | null;
  parentId: string | null;
  /** Same order as `source.columns`. */
  cells: unknown[];
  keys: string[];
}

function from(source: TableSource, tenantId: string): RawBuilder<unknown> {
  const { table, plan } = source;
  const tenantColumn = table === 'tenants' ? 'm.id' : 'm.tenant_id';
  return sql`FROM ${sql.raw(`public.${table} m ${plan.joins ?? ''}`)}
    WHERE ${sql.raw(tenantColumn)} = ${tenantId}::uuid AND (${sql.raw(plan.where ?? 'true')})`;
}

export async function countRows(db: Kysely<DB>, source: TableSource, tenantId: string): Promise<number> {
  const { rows } = await sql<{ n: number }>`SELECT count(*)::int AS n ${from(source, tenantId)}`.execute(db);
  return rows[0]?.n ?? 0;
}

/** The next `limit` rows after `after` (K3.7: keyset, never OFFSET). */
export async function readBatch(
  db: Kysely<DB>,
  source: TableSource,
  tenantId: string,
  after: readonly string[] | null,
  limit: number,
): Promise<ExportRow[]> {
  const { keys } = source.plan;
  const bounds = (after ?? []).map((value, i) => sql`${value}::${sql.raw(keys[i]?.[1] ?? 'text')}`);
  // The first key alone lets an index on a joined table find the start.
  const condition =
    after === null
      ? sql``
      : sql`AND ${sql.raw(keys[0]?.[0] ?? '')} >= ${bounds[0]}
            AND (${sql.raw(keys.map(([key]) => key).join(', '))}) > (${sql.join(bounds)})`;
  return select(db, source, sql`${from(source, tenantId)} ${condition}
    ORDER BY ${sql.raw(keys.map(([key]) => key).join(', '))} LIMIT ${limit}`);
}

/** All rows that hang on the given parents, grouped by parent. */
export async function readChildren(
  db: Kysely<DB>,
  source: TableSource,
  tenantId: string,
  parentIds: readonly string[],
): Promise<Map<string, ExportRow[]>> {
  const { keys, parent } = source.plan;
  const rows = await select(db, source, sql`${from(source, tenantId)}
    AND ${sql.raw(`m.${parent?.column ?? ''}`)} = ANY(${parentIds}::uuid[])
    ORDER BY ${sql.raw(keys.map(([key]) => key).join(', '))}`);
  const grouped = new Map<string, ExportRow[]>();
  for (const row of rows) {
    const key = row.parentId ?? '';
    const group = grouped.get(key);
    if (group === undefined) grouped.set(key, [row]);
    else group.push(row);
  }
  return grouped;
}

async function select(db: Kysely<DB>, source: TableSource, rest: RawBuilder<unknown>): Promise<ExportRow[]> {
  const { table, plan, columns } = source;
  const cells = columns.map((column, i) => sql`${column.value} AS ${sql.raw(`c${i}`)}`);
  // Keys travel as text: a JavaScript date would lose the microseconds.
  const keys = plan.keys.map(([key], i) => sql.raw(`${key}::text AS k${i}`));
  // Two tables have no `id` column and no children either.
  const id = table === 'payment_items' || table === 'tenant_settings' ? 'NULL' : 'm.id';
  const parent = plan.parent === undefined ? 'NULL' : `m.${plan.parent.column}`;
  const { rows } = await sql<SourceRow>`
    SELECT ${sql.join([...cells, ...keys])}, ${sql.raw(`${id}::text AS __id, ${parent}::text AS __parent`)}
    ${rest}`.execute(db);
  return rows.map((row) => ({
    id: row.__id,
    parentId: row.__parent,
    cells: columns.map(({ labels }, i) => {
      const value = row[`c${i}`];
      return labels !== undefined && typeof value === 'string' ? (labels[value] ?? value) : value;
    }),
    keys: plan.keys.map((_, i) => String(row[`k${i}`])),
  }));
}
