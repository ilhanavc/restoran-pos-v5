/**
 * ADR-066 K6 "Geri yükleme" — a backup brings a deleted business back. Before the API is
 * opened, the list of deletions is taken from the newest source (`silinenler`) and applied
 * to the restored database (`yeniden-uygula`). Runbook: docs/ops/backup-strategy.md §7.2.
 *
 * The state checks of `tenant_purge_run` are fed from the list here, so this mode has its
 * own: the live restaurant must be protected in THIS database, id and `created_at` must
 * both match, and the number of businesses is typed by hand. One transaction per business;
 * a row that fails is skipped, reported, and makes the script end with an error.
 */
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { createKysely, DB } from '@restoran-pos/db';
import { tenantIdKey } from '../src/subscriptions/cache.js';
import type { ClosureDeps } from './tenant-closure.js';

type Db = ReturnType<typeof createKysely>;

/** Text, never a JavaScript date: that would drop the microseconds of the lock period. */
const timestamp = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?([+-]\d{2}:\d{2}|Z)$/);
const via = z.enum(['email', 'phone', 'letter', 'in_person', 'other']);
const rowSchema = z
  .object({
    tenant_id: z.string().uuid(),
    tenant_created_at: timestamp,
    locked_at: timestamp,
    lock_reason: z.enum(['trial_expired', 'paid_period_expired']),
    notice_30_sent_at: timestamp,
    notice_30_via: via,
    notice_7_sent_at: timestamp,
    notice_7_via: via,
    purge_due_at: timestamp,
    confirmed_at: timestamp,
    confirmed_by: z.string().regex(/^[a-z][a-z0-9_-]{1,31}$/),
    closed_at: timestamp,
    purged_at: timestamp,
  })
  .strict();
export type PurgedRow = z.infer<typeof rowSchema>;

/** Last line of the file. Without it an empty or cut file would read as "nothing was deleted". */
const endSchema = z.object({ end: z.literal(true), count: z.number().int().min(0), database: z.string().min(1), generated_at: timestamp }).strict();
export interface PurgedList {
  rows: PurgedRow[];
  database: string;
  generatedAt: string;
}

/**
 * The deletion was legitimate when it ran. Only the lower bound of the setting is asked
 * again: a period made longer since then must not bring the data back.
 */
const REPLAY_RETENTION_DAYS = 30;

/**
 * One JSON line per business that is deleted NOW, then the closing line. A business that was copied back after a
 * wrong deletion (`tenant-copy-in.sql`) has a new lock period and is not on the list, or
 * the next restore would delete it again.
 */
export async function printPurged(db: Db, print: (line: string) => void): Promise<void> {
  const { rows } = await sql<{ line: string }>`
    SELECT json_build_object(
             'tenant_id', c.tenant_id, 'tenant_created_at', c.tenant_created_at,
             'locked_at', c.locked_at, 'lock_reason', s.lock_reason,
             'notice_30_sent_at', c.notice_30_sent_at, 'notice_30_via', c.notice_30_via,
             'notice_7_sent_at', c.notice_7_sent_at, 'notice_7_via', c.notice_7_via,
             'purge_due_at', c.purge_due_at, 'confirmed_at', c.confirmed_at, 'confirmed_by', c.confirmed_by,
             'closed_at', c.closed_at, 'purged_at', c.purged_at)::text AS line
      FROM tenant_closures c
      JOIN tenant_subscriptions s ON s.tenant_id = c.tenant_id AND s.locked_at = c.locked_at
      JOIN tenants t ON t.id = c.tenant_id AND t.deleted_at IS NOT NULL
     WHERE c.purged_at IS NOT NULL
     ORDER BY c.purged_at`.execute(db);
  for (const row of rows) print(row.line);
  const { rows: end } = await sql<{ line: string }>`
    SELECT json_build_object('end', true, 'count', ${rows.length}::int, 'database', current_database(), 'generated_at', now())::text AS line`.execute(db);
  print(end[0]!.line);
}

/** The whole file or nothing: a damaged line means that the list cannot be trusted. */
export function parsePurgedList(text: string): PurgedList {
  const lines = text
    .split(/\r?\n/)
    .map((line, index) => ({ line: line.trim(), number: index + 1 }))
    .filter(({ line }) => line !== '')
    .map(({ line, number }): { value: unknown; number: number } => {
      try {
        return { value: JSON.parse(line), number };
      } catch {
        throw new ReplayRefusedError(`Listenin ${number}. satırı okunamıyor — hiçbir şey yapılmadı.`);
      }
    });
  const end = endSchema.safeParse(lines.pop()?.value);
  if (!end.success) throw new ReplayRefusedError('Listenin bitiş satırı yok: dosya boş ya da yarım — hiçbir şey yapılmadı.');
  if (end.data.count !== lines.length) throw new ReplayRefusedError(`Listede ${end.data.count} işletme olmalıydı, ${lines.length} var — hiçbir şey yapılmadı.`);
  const rows = lines.map(({ value, number }) => {
    const parsed = rowSchema.safeParse(value);
    if (!parsed.success) throw new ReplayRefusedError(`Listenin ${number}. satırı eksik ya da bozuk (${parsed.error.issues[0]?.path.join('.') ?? ''}) — hiçbir şey yapılmadı.`);
    return parsed.data;
  });
  if (new Set(rows.map((row) => tenantIdKey(row.tenant_id))).size !== rows.length) {
    throw new ReplayRefusedError('Listede aynı işletme iki kez var — hiçbir şey yapılmadı.');
  }
  return { rows, database: end.data.database, generatedAt: end.data.generated_at };
}

export class ReplayRefusedError extends Error {}

interface Found {
  name: string;
  slug: string;
  same: boolean;
  protected: boolean;
  purged: boolean;
}

/** `null` = nothing to do; throws when the row must not be applied. */
async function look(db: Db | Transaction<DB>, row: PurgedRow, liveTenantId: string): Promise<Found | null> {
  if (tenantIdKey(row.tenant_id) === tenantIdKey(liveTenantId)) throw new ReplayRefusedError('canlı işletme (TENANT_ID)');
  const { rows } = await sql<Found>`
    SELECT t.name, t.slug, t.created_at = ${row.tenant_created_at}::timestamptz AS same,
           EXISTS (SELECT 1 FROM protected_tenants p WHERE p.tenant_id = t.id) AS protected,
           EXISTS (SELECT 1 FROM tenant_closures c WHERE c.tenant_id = t.id
                      AND c.locked_at = ${row.locked_at}::timestamptz AND c.purged_at IS NOT NULL) AS purged
      FROM tenants t WHERE t.id = ${row.tenant_id}::uuid`.execute(db);
  const found = rows[0];
  if (found === undefined) return null;
  if (!found.same) throw new ReplayRefusedError('kimlik tutuyor ama kuruluş zamanı tutmuyor (yanlış veritabanı ya da liste)');
  if (found.protected) throw new ReplayRefusedError('korunan işletme');
  return found.purged ? null : found;
}

async function replayOne(trx: Transaction<DB>, row: PurgedRow, liveTenantId: string): Promise<number> {
  await sql`SELECT 1 FROM tenant_subscriptions WHERE tenant_id = ${row.tenant_id}::uuid FOR UPDATE`.execute(trx);
  if ((await look(trx, row, liveTenantId)) === null) throw new ReplayRefusedError('işletme bu arada değişti');
  const locked = await sql`
    UPDATE tenant_subscriptions SET status = 'locked', locked_at = ${row.locked_at}::timestamptz, lock_reason = ${row.lock_reason}
     WHERE tenant_id = ${row.tenant_id}::uuid`.execute(trx);
  if (locked.numAffectedRows !== 1n) throw new ReplayRefusedError('abonelik kaydı yok');
  await sql`DELETE FROM tenant_closures WHERE tenant_id = ${row.tenant_id}::uuid AND locked_at = ${row.locked_at}::timestamptz`.execute(trx);
  await sql`
    INSERT INTO tenant_closures (tenant_id, locked_at, tenant_created_at, notice_30_sent_at, notice_30_via, notice_7_sent_at,
                                 notice_7_via, purge_due_at, confirmed_at, confirmed_by, closed_at)
    VALUES (${row.tenant_id}::uuid, ${row.locked_at}::timestamptz, ${row.tenant_created_at}::timestamptz,
            ${row.notice_30_sent_at}::timestamptz, ${row.notice_30_via}, ${row.notice_7_sent_at}::timestamptz,
            ${row.notice_7_via}, ${row.purge_due_at}::timestamptz, ${row.confirmed_at}::timestamptz,
            ${row.confirmed_by}, ${row.closed_at}::timestamptz)`.execute(trx);
  await sql`UPDATE tenants SET deleted_at = ${row.closed_at}::timestamptz WHERE id = ${row.tenant_id}::uuid`.execute(trx);
  // The same function as every night, with all its guards; only its owner and `cron_purger` may call it.
  await sql`SET LOCAL ROLE tenant_purger`.execute(trx);
  const { rows } = await sql<{ counts: Record<string, number> }>`
    SELECT tenant_purge_run(${row.tenant_id}::uuid, ${REPLAY_RETENTION_DAYS}::int) AS counts`.execute(trx);
  await sql`RESET ROLE`.execute(trx);
  return Object.values(rows[0]!.counts).reduce((sum, n) => sum + n, 0);
}

export async function replayPurged(
  db: Db,
  list: PurgedList,
  deps: Pick<ClosureDeps, 'liveTenantId' | 'ask' | 'print'>,
  dryRun: boolean,
): Promise<void> {
  const { rows: guard } = await sql`SELECT 1 FROM protected_tenants WHERE tenant_id = ${deps.liveTenantId}::uuid`.execute(db);
  if (guard.length !== 1) throw new ReplayRefusedError('Bu veritabanında koruma listesi boş ya da TENANT_ID\'yi içermiyor — hiçbir şey yapılmadı.');

  const failed: string[] = [];
  const todo: PurgedRow[] = [];
  const fail = (row: PurgedRow, err: unknown): void => {
    failed.push(row.tenant_id);
    deps.print(`ATLANDI ${row.tenant_id}: ${err instanceof Error ? err.message : String(err)}`);
  };
  deps.print(`Liste: ${list.rows.length} silinmiş işletme · ${list.database} veritabanından, ${list.generatedAt.slice(0, 16).replace('T', ' ')} (${list.generatedAt.slice(-6)})`);
  for (const row of list.rows) {
    try {
      const found = await look(db, row, deps.liveTenantId);
      if (found === null) {
        deps.print(`Yapılacak iş yok ${row.tenant_id}: bu veritabanında yok ya da zaten silinmiş.`);
        continue;
      }
      const { rows: preview } = await sql<{ p: { total: number; last_order_at: string | null } }>`
        SELECT tenant_purge_preview(${row.tenant_id}::uuid) AS p`.execute(db);
      const last = preview[0]!.p.last_order_at;
      deps.print(`Silinecek ${row.tenant_id}: ${found.name} (kod: ${found.slug}) · ${preview[0]!.p.total} satır · son sipariş: ${last === null ? 'yok' : last.slice(0, 10)} · ilk silinişi: ${row.purged_at.slice(0, 10)}`);
      todo.push(row);
    } catch (err) {
      fail(row, err);
    }
  }

  if (todo.length > 0 && !dryRun) {
    if (deps.ask === null) throw new ReplayRefusedError('Onay bir terminalde verilir (işletme sayısı elle yazılır).');
    const typed = await deps.ask('Bu işletmelerin verisi yeniden silinecek ve geri getirilemez. Onaylamak için "Silinecek" satırlarının sayısını yazın: ');
    if (typed.trim() !== String(todo.length)) throw new ReplayRefusedError('Sayı uyuşmuyor — hiçbir şey silinmedi.');
    for (const row of todo) {
      try {
        const total = await db.transaction().execute((trx) => replayOne(trx, row, deps.liveTenantId));
        deps.print(`Silindi ${row.tenant_id}: ${total} satır.`);
      } catch (err) {
        fail(row, err);
      }
    }
  }
  if (failed.length > 0) {
    throw new ReplayRefusedError(`${failed.length} işletme atlandı, verisi bu veritabanında DURUYOR. Sebebi giderip kipi yeniden çalıştırın; API'yi ondan önce açmayın.`);
  }
}
