import { createWriteStream } from 'node:fs';
import { once } from 'node:events';
import { statfs } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import ExcelJS from 'exceljs';
import { sql, type Kysely } from 'kysely';
import { withTenant, type DB } from '@restoran-pos/db';
import { HOW_TO_READ, YES_NO } from './labels.js';
import {
  countRows,
  loadSheets,
  readBatch,
  readChildren,
  type CellKind,
  type ExportRow,
  type SheetColumn,
  type SheetSource,
  type TableSource,
} from './sheets.js';

/** ADR-066 K3.7, K3.11. */
export interface ExportLimits {
  batchRows: number;
  maxRows: number;
  maxBytes: number;
  /** Excel's own limit, the heading row included. */
  sheetRows: number;
  /** Free disk space without which nothing is written. */
  reserveBytes: number;
}
export const EXPORT_LIMITS: ExportLimits = {
  batchRows: 1_000,
  maxRows: 500_000,
  maxBytes: 200 * 1024 * 1024,
  sheetRows: 1_048_576,
  // PostgreSQL writes to the same disk: ten times the largest file stays free for it.
  reserveBytes: 2 * 1024 * 1024 * 1024,
};

/** K3.11 — more rows or a bigger file than this program produces. */
export class ExportTooLargeError extends Error {
  constructor(what: 'rows' | 'bytes', actual: number) {
    super(`tenant-export: sınır aşıldı (${what}: ${actual})`);
    this.name = 'ExportTooLargeError';
  }
}

export class ExportDiskFullError extends Error {
  constructor(freeBytes: number) {
    super(`tenant-export: diskte ${freeBytes} bayt boş`);
    this.name = 'ExportDiskFullError';
  }
}

/** The API answers other requests after this many rows (K3.12). */
const ROWS_PER_TURN = 50;
/** Excel refuses a file with a longer cell. */
const MAX_CELL_LENGTH = 32_767;

/** `@` = text: a value like `=1+1` stays text even when somebody edits the cell. */
const FORMATS: Readonly<Record<CellKind, string>> = {
  text: '@',
  number: '0',
  money: '#,##0.00',
  date: 'dd.mm.yyyy',
  datetime: 'dd.mm.yyyy hh:mm',
  yesNo: '@',
};

interface Written {
  rowCount: number;
  sizeBytes: number;
}

/**
 * Writes the tenant's whole data to `file` (must not exist). Everything is read in
 * one repeatable-read transaction under the tenant's RLS context, so the file is a
 * photograph of one moment. Throws on `signal`; the caller removes the file.
 */
export async function writeTenantWorkbook(
  db: Kysely<DB>,
  tenantId: string,
  file: string,
  signal: AbortSignal,
  limits: ExportLimits = EXPORT_LIMITS,
): Promise<Written> {
  signal.throwIfAborted();
  const disk = await statfs(dirname(file));
  const freeBytes = disk.bavail * disk.bsize;
  if (freeBytes < limits.reserveBytes) throw new ExportDiskFullError(freeBytes);
  const out = createWriteStream(file, { flags: 'wx', mode: 0o600 });
  // Rejects as soon as the disk fails or the job is stopped; never left unhandled.
  const broken = new Promise<never>((_, reject) => {
    out.on('error', reject);
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  broken.catch(() => undefined);
  try {
    await Promise.race([once(out, 'open'), broken]);
    const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({
      stream: out,
      useStyles: true,
      useSharedStrings: false,
    });
    const check = (): void => {
      signal.throwIfAborted();
      if (out.errored !== null) throw out.errored;
      if (out.bytesWritten > limits.maxBytes) throw new ExportTooLargeError('bytes', out.bytesWritten);
    };
    const rowCount = await withTenant(
      db,
      tenantId,
      (trx) => writeSheets(trx, tenantId, workbook, limits, check),
      { consistentRead: true },
    );
    await Promise.race([workbook.commit(), broken]);
    check();
    return { rowCount, sizeBytes: out.bytesWritten };
  } finally {
    // Closed for sure, so that the caller can rename or remove the file.
    if (!out.closed) {
      await new Promise<void>((resolve) => {
        out.once('close', resolve);
        out.destroy();
      });
    }
  }
}

async function writeSheets(
  trx: Kysely<DB>,
  tenantId: string,
  workbook: ExcelJS.stream.xlsx.WorkbookWriter,
  limits: ExportLimits,
  check: () => void,
): Promise<number> {
  const settings = await trx
    .selectFrom('tenant_settings')
    .select('timezone')
    .where('tenant_id', '=', tenantId)
    .executeTakeFirstOrThrow();
  const [summary, ...sheets] = await loadSheets(trx, settings.timezone);
  if (summary === undefined) throw new Error('tenant-export: kayıtta sayfa yok');

  // Counted first: the summary is the first sheet, and the file may be refused.
  const counts = new Map<string, number>();
  for (const { source, children } of sheets.flatMap((sheet) => sheet.tables)) {
    for (const each of [source, ...children]) counts.set(each.table, await countRows(trx, each, tenantId));
  }
  const total = [...counts.values()].reduce((sum, n) => sum + n, 0);
  if (total > limits.maxRows) throw new ExportTooLargeError('rows', total);

  await writeSummary(trx, tenantId, workbook, summary, sheets, counts, settings.timezone);
  for (const sheet of sheets) await writeSheet(trx, tenantId, workbook, sheet, counts, limits, check);
  return total;
}

async function writeSummary(
  trx: Kysely<DB>,
  tenantId: string,
  workbook: ExcelJS.stream.xlsx.WorkbookWriter,
  summary: SheetSource,
  sheets: readonly SheetSource[],
  counts: ReadonlyMap<string, number>,
  timeZone: string,
): Promise<void> {
  const { rows } = await sql<{ now: string; first: string | null; last: string | null }>`
    SELECT to_char(now() AT TIME ZONE ${timeZone}::text, 'DD.MM.YYYY HH24:MI') AS now,
           to_char(min(store_date), 'DD.MM.YYYY') AS first, to_char(max(store_date), 'DD.MM.YYYY') AS last
    FROM public.orders WHERE tenant_id = ${tenantId}::uuid`.execute(trx);
  const sheet = workbook.addWorksheet(summary.name);
  sheet.columns = [
    { width: 32, style: { numFmt: FORMATS.text } },
    { width: 90, style: { numFmt: FORMATS.text } },
  ];
  const add = (label: string, value: string | number, bold = false): void => {
    const row = sheet.addRow([label, value]);
    row.getCell(1).font = { bold: true };
    if (bold) row.getCell(2).font = { bold: true };
    if (typeof value === 'number') row.getCell(2).numFmt = FORMATS.number;
    row.getCell(2).alignment = { horizontal: 'left' };
    row.commit();
  };
  for (const { source } of summary.tables) {
    for (const row of await readBatch(trx, source, tenantId, null, 1)) {
      source.columns.forEach(({ heading }, i) => add(heading, String(row.cells[i] ?? '')));
    }
  }
  add('Dosyanın hazırlandığı an', rows[0]?.now ?? '');
  add('İlk sipariş günü', rows[0]?.first ?? '');
  add('Son sipariş günü', rows[0]?.last ?? '');
  add('', '');
  add('Sayfa', 'Satır sayısı', true);
  for (const { name, tables } of sheets) {
    const all = tables.flatMap(({ source, children }) => [source, ...children]);
    add(name, all.reduce((sum, { table }) => sum + (counts.get(table) ?? 0), 0));
  }
  add('', '');
  HOW_TO_READ.forEach((line, i) => add(i === 0 ? 'Nasıl okunur' : '', line));
  sheet.commit();
}

async function writeSheet(
  trx: Kysely<DB>,
  tenantId: string,
  workbook: ExcelJS.stream.xlsx.WorkbookWriter,
  sheet: SheetSource,
  counts: ReadonlyMap<string, number>,
  limits: ExportLimits,
  check: () => void,
): Promise<void> {
  const target = new SheetWriter(workbook, sheet.name, sheet.columns, limits.sheetRows);
  for (const { source, children } of sheet.tables) {
    const place = placer(source, sheet.columns);
    const placeChild = children.map((child) => placer(child, sheet.columns));
    const written = new Map<string, number>([source, ...children].map(({ table }) => [table, 0]));
    const count = (table: string): void => void written.set(table, (written.get(table) ?? 0) + 1);

    let after: readonly string[] | null = null;
    for (;;) {
      check();
      const batch: ExportRow[] = await readBatch(trx, source, tenantId, after, limits.batchRows);
      if (batch.length === 0) break;
      const ids = batch.flatMap(({ id }) => (id === null ? [] : [id]));
      const below: Map<string, ExportRow[]>[] = [];
      for (const child of children) below.push(await readChildren(trx, child, tenantId, ids));
      for (const row of batch) {
        const cells = place(row);
        await target.add(cells);
        count(source.table);
        for (const [i, child] of children.entries()) {
          for (const childRow of below[i]?.get(row.id ?? '') ?? []) {
            await target.add(placeChild[i]?.(childRow, cells) ?? []);
            count(child.table);
          }
        }
      }
      after = batch.at(-1)?.keys ?? null;
      if (batch.length < limits.batchRows) break;
    }
    // A row lost between two batches or without a parent would be missing in silence.
    for (const [table, n] of written) {
      if (n !== counts.get(table)) {
        throw new Error(`tenant-export: ${table} için ${counts.get(table)} satır beklendi, ${n} yazıldı`);
      }
    }
  }
  target.commit();
}

type Cell = string | number | null;

/** Turns a table's row into a sheet row; a child repeats what names its parent. */
function placer(source: TableSource, columns: readonly SheetColumn[]): (row: ExportRow, parent?: readonly Cell[]) => Cell[] {
  const at = source.columns.map(({ heading }) => columns.findIndex((column) => column.heading === heading));
  const repeated = (source.plan.parent?.repeat ?? []).map((heading) =>
    columns.findIndex((column) => column.heading === heading),
  );
  return (row, parent) => {
    const cells: Cell[] = columns.map(() => null);
    for (const i of repeated) cells[i] = parent?.[i] ?? null;
    row.cells.forEach((value, i) => {
      const index = at[i];
      if (index !== undefined) cells[index] = toCell(value);
    });
    return cells;
  };
}

/** Only strings and numbers reach the file, so no value can become a formula. */
function toCell(value: unknown): Cell {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return value;
  if (typeof value === 'boolean') return value ? YES_NO.true : YES_NO.false;
  // exceljs drops control characters but not these two, which XML forbids as well.
  return String(value).replace(/[\uFFFE\uFFFF]/g, '').slice(0, MAX_CELL_LENGTH);
}

/** One topic; continues on "<name> 2" at Excel's row limit (K3.1). */
class SheetWriter {
  private sheet: ExcelJS.Worksheet;
  private rows = 0;
  private part = 1;
  private sinceTurn = 0;

  constructor(
    private readonly workbook: ExcelJS.stream.xlsx.WorkbookWriter,
    private readonly name: string,
    private readonly columns: readonly SheetColumn[],
    private readonly maxRows: number,
  ) {
    this.sheet = this.open();
  }

  private open(): ExcelJS.Worksheet {
    const sheet = this.workbook.addWorksheet(this.part === 1 ? this.name : `${this.name} ${this.part}`, {
      views: [{ state: 'frozen', ySplit: 1 }],
    });
    sheet.columns = this.columns.map(({ heading, kind }) => ({
      width: Math.max(heading.length + 2, kind === 'text' ? 24 : 14),
      style: { numFmt: FORMATS[kind] },
    }));
    const header = sheet.addRow(this.columns.map(({ heading }) => heading));
    header.eachCell((cell) => {
      cell.numFmt = FORMATS.text;
      cell.font = { bold: true };
    });
    header.commit();
    this.rows = 1;
    return sheet;
  }

  async add(cells: readonly Cell[]): Promise<void> {
    if (this.rows >= this.maxRows) {
      this.commit();
      this.part += 1;
      this.sheet = this.open();
    }
    this.sheet.addRow([...cells]).commit();
    this.rows += 1;
    this.sinceTurn += 1;
    if (this.sinceTurn >= ROWS_PER_TURN) {
      this.sinceTurn = 0;
      await nextTurn();
    }
  }

  commit(): void {
    this.sheet.commit();
  }
}
