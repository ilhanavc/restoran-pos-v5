import { randomUUID } from 'node:crypto';
import { open, readdir, rename, rm, stat, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import cron, { type ScheduledTask } from 'node-cron';
import { sql, type Kysely, type Selectable } from 'kysely';
import { withTenant, type DB } from '@restoran-pos/db';
import { TenantExportStatusSchema, type TenantExport, type TenantExportList } from '@restoran-pos/shared-types';
import { writeAudit } from '../audit/writeAudit.js';
import { domainError } from '../errors.js';
import { EXPORT_LIMITS, ExportTooLargeError, writeTenantWorkbook, type ExportLimits } from './workbook.js';

/** ADR-066 K3.7–K3.11. */
const REQUESTS_PER_DAY = 3;
const MAX_DOWNLOADS = 5;
const MAX_DURATION_MS = 10 * 60_000;
const FILE_LIFETIME_MS = 24 * 60 * 60_000;

/** Only names this program gives; anything else in the directory is not ours to delete. */
const OUR_FILE = /^([0-9a-f-]{36})\.(xlsx|part)$/;

interface ExportLogger {
  info(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

export interface TenantExportsDeps {
  /** APP pool: every read and write runs under the tenant's RLS context. */
  db: Kysely<DB>;
  dir: string;
  logger: ExportLogger;
  captureError: (err: unknown) => unknown;
  /** Test seams. */
  limits?: ExportLimits;
  maxDurationMs?: number;
}

export interface TenantExportFile {
  handle: FileHandle;
  sizeBytes: number;
  createdAt: Date;
}

export interface TenantExports {
  list(tenantId: string): Promise<TenantExportList>;
  /** 409 `EXPORT_IN_PROGRESS`, 429 `EXPORT_LIMIT_REACHED`. The file is made after the answer. */
  request(tenantId: string, userId: string): Promise<TenantExport>;
  /** Counts the download; the caller closes the handle. */
  openFile(tenantId: string, userId: string, id: string): Promise<TenantExportFile>;
  /** Hourly and at startup: rows of a dead process, expired and ownerless files. */
  cleanUp(): Promise<void>;
  schedule(): ScheduledTask;
  /** Resolves once nothing runs any more. */
  idle(): Promise<void>;
  /** Shutdown: stops the running job and starts no other. */
  stop(): Promise<void>;
}

type Row = Selectable<DB['tenant_exports']>;

function toExport(row: Row): TenantExport {
  const expired = row.status === 'ready' && row.expires_at !== null && row.expires_at <= new Date();
  return {
    id: row.id,
    status: expired ? 'expired' : TenantExportStatusSchema.parse(row.status),
    createdAt: row.created_at.toISOString(),
    rowCount: row.row_count,
    sizeBytes: row.size_bytes,
    expiresAt: row.expires_at?.toISOString() ?? null,
    downloadsLeft: MAX_DOWNLOADS - row.download_count,
  };
}

function lastDay(trx: Kysely<DB>, tenantId: string): Promise<Row[]> {
  return trx
    .selectFrom('tenant_exports')
    .selectAll()
    .where('tenant_id', '=', tenantId)
    .where('created_at', '>', sql<Date>`now() - interval '24 hours'`)
    .orderBy('created_at', 'desc')
    .execute();
}

/** ADR-066 K3 — one instance per process: it holds the server's single job slot. */
export function createTenantExports(deps: TenantExportsDeps): TenantExports {
  const { db, dir, logger, captureError } = deps;
  /** Queued or running in THIS process; a row in those states and not here is dead. */
  const alive = new Set<string>();
  const shutdown = new AbortController();
  let queue: Promise<void> = Promise.resolve();

  const path = (id: string, extension: 'xlsx' | 'part'): string => join(dir, `${id}.${extension}`);
  const alarm = (message: string, details: object): void => {
    logger.error(details, message);
    // Constant text: one Sentry issue, no tenant data in it.
    captureError(new Error(message));
  };

  async function setStatus(
    tenantId: string,
    id: string,
    values: { status: string; row_count?: number; size_bytes?: number },
  ): Promise<void> {
    await withTenant(db, tenantId, (trx) =>
      trx
        .updateTable('tenant_exports')
        .set({
          ...values,
          ...(values.status === 'ready' ? { expires_at: sql<Date>`now() + interval '24 hours'` } : {}),
        })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', id)
        .execute(),
    );
  }

  async function run(tenantId: string, id: string): Promise<void> {
    const startedAt = Date.now();
    try {
      if (shutdown.signal.aborted) return; // the next start marks the row as failed
      await setStatus(tenantId, id, { status: 'running' });
      const { rowCount, sizeBytes } = await writeTenantWorkbook(
        db,
        tenantId,
        path(id, 'part'),
        AbortSignal.any([shutdown.signal, AbortSignal.timeout(deps.maxDurationMs ?? MAX_DURATION_MS)]),
        deps.limits ?? EXPORT_LIMITS,
      );
      await rename(path(id, 'part'), path(id, 'xlsx'));
      await setStatus(tenantId, id, { status: 'ready', row_count: rowCount, size_bytes: sizeBytes });
      logger.info(
        { tenantId, exportId: id, rowCount, sizeBytes, ms: Date.now() - startedAt },
        '[tenant-export] Dosya hazır',
      );
    } catch (err) {
      const tooLarge = err instanceof ExportTooLargeError;
      if (!shutdown.signal.aborted) {
        alarm(
          tooLarge
            ? '[tenant-export] İşletmenin verisi indirme sınırını aşıyor (ADR-066 K3.11)'
            : '[tenant-export] Dosya hazırlanamadı',
          { tenantId, exportId: id, err: err instanceof Error ? err.message : String(err) },
        );
      }
      await Promise.all([rm(path(id, 'part'), { force: true }), rm(path(id, 'xlsx'), { force: true })]);
      await setStatus(tenantId, id, { status: tooLarge ? 'too_large' : 'failed' });
    } finally {
      alive.delete(id);
    }
  }

  async function cleanUp(): Promise<void> {
    // Files first: one that appears later belongs to a job started meanwhile.
    const files = (await readdir(dir)).flatMap((name) => {
      const id = OUR_FILE.exec(name)?.[1];
      return id === undefined || alive.has(id) ? [] : [{ name, id }];
    });
    const ready = new Set<string>();
    let complete = true;
    try {
      const tenants = await db.selectFrom('tenants').select('id').execute();
      for (const { id: tenantId } of tenants) {
        const rows = await withTenant(db, tenantId, async (trx) => {
          const dead = await trx
            .selectFrom('tenant_exports')
            .select('id')
            .where('tenant_id', '=', tenantId)
            .where('status', 'in', ['queued', 'running'])
            .execute();
          const ids = dead.map(({ id }) => id).filter((id) => !alive.has(id));
          if (ids.length > 0) {
            await trx
              .updateTable('tenant_exports')
              .set({ status: 'failed' })
              .where('tenant_id', '=', tenantId)
              .where('id', 'in', ids)
              .execute();
          }
          await trx
            .updateTable('tenant_exports')
            .set({ status: 'expired' })
            .where('tenant_id', '=', tenantId)
            .where('status', '=', 'ready')
            .where('expires_at', '<=', sql<Date>`now()`)
            .execute();
          return trx
            .selectFrom('tenant_exports')
            .select('id')
            .where('tenant_id', '=', tenantId)
            .where('status', '=', 'ready')
            .execute();
        });
        for (const { id } of rows) ready.add(id);
      }
    } catch (err) {
      // Without the database only the age of a file is known; that must still hold.
      complete = false;
      alarm('[tenant-export] Temizlik indirme kayıtlarını okuyamadı', {
        err: err instanceof Error ? err.message : String(err),
      });
    }
    for (const { name, id } of files) {
      const file = join(dir, name);
      const aged = Date.now() - (await stat(file)).mtimeMs >= FILE_LIFETIME_MS;
      const owned = name.endsWith('.xlsx') && ready.has(id);
      if (aged || (complete && !owned)) await rm(file, { force: true });
    }
  }

  return {
    async list(tenantId) {
      const rows = await withTenant(db, tenantId, (trx) => lastDay(trx, tenantId));
      return {
        exports: rows.map(toExport),
        requestsLeft: Math.max(0, REQUESTS_PER_DAY - rows.length),
      };
    },

    async request(tenantId, userId) {
      const id = randomUUID();
      alive.add(id); // before the row exists, so that a cleanup never takes it for dead
      try {
        const row = await withTenant(db, tenantId, async (trx) => {
          // Two requests at once must not both see the same count.
          await sql`SELECT pg_advisory_xact_lock(hashtext(${`tenant-export:${tenantId}`}))`.execute(trx);
          const recent = await lastDay(trx, tenantId);
          if (recent.some(({ status }) => status === 'queued' || status === 'running')) {
            throw domainError('EXPORT_IN_PROGRESS', 409);
          }
          if (recent.length >= REQUESTS_PER_DAY) throw domainError('EXPORT_LIMIT_REACHED', 429);
          const inserted = await trx
            .insertInto('tenant_exports')
            .values({ id, tenant_id: tenantId, requested_by_user_id: userId })
            .returningAll()
            .executeTakeFirstOrThrow();
          await writeAudit(trx, {
            tenantId,
            eventType: 'tenant.export_requested',
            actorUserId: userId,
            entityType: 'tenant_export',
            entityId: id,
            rawPayload: {},
          });
          return inserted;
        });
        queue = queue
          .then(() => run(tenantId, id))
          .catch((err: unknown) =>
            alarm('[tenant-export] İndirme kaydı güncellenemedi', {
              tenantId,
              exportId: id,
              err: err instanceof Error ? err.message : String(err),
            }),
          );
        return toExport(row);
      } catch (err) {
        alive.delete(id);
        throw err;
      }
    },

    async openFile(tenantId, userId, id) {
      let handle: FileHandle | undefined;
      try {
        return await withTenant(db, tenantId, async (trx) => {
          // The role in the token may be 30 minutes old (as in own-password.ts).
          const actor = await trx
            .selectFrom('users')
            .select('role')
            .where('tenant_id', '=', tenantId)
            .where('id', '=', userId)
            .executeTakeFirst();
          if (actor?.role !== 'admin') throw domainError('AUTH_FORBIDDEN', 403);
          const row = await trx
            .selectFrom('tenant_exports')
            .selectAll()
            .where('tenant_id', '=', tenantId)
            .where('id', '=', id)
            .forUpdate()
            .executeTakeFirst();
          if (row === undefined) throw domainError('EXPORT_NOT_FOUND', 404);
          const { status } = toExport(row);
          if (status === 'expired') throw domainError('EXPORT_EXPIRED', 410);
          if (status !== 'ready') throw domainError('EXPORT_NOT_READY', 409);
          if (row.download_count >= MAX_DOWNLOADS) throw domainError('EXPORT_DOWNLOAD_LIMIT_REACHED', 429);
          handle = await open(path(id, 'xlsx'), 'r').catch((err: NodeJS.ErrnoException) => {
            if (err.code !== 'ENOENT') throw err;
            throw domainError('EXPORT_EXPIRED', 410);
          });
          await trx
            .updateTable('tenant_exports')
            .set({ download_count: row.download_count + 1 })
            .where('tenant_id', '=', tenantId)
            .where('id', '=', id)
            .execute();
          await writeAudit(trx, {
            tenantId,
            eventType: 'tenant.export_downloaded',
            actorUserId: userId,
            entityType: 'tenant_export',
            entityId: id,
            rawPayload: {
              row_count: row.row_count,
              size_bytes: row.size_bytes,
              download_no: row.download_count + 1,
            },
          });
          return { handle, sizeBytes: (await handle.stat()).size, createdAt: row.created_at };
        });
      } catch (err) {
        await handle?.close();
        throw err;
      }
    },

    cleanUp,

    schedule() {
      return cron.schedule('0 25 * * * *', () => {
        void cleanUp().catch((err: unknown) =>
          alarm('[tenant-export] Temizlik koşamadı', { err: err instanceof Error ? err.message : String(err) }),
        );
      });
    },

    idle: () => queue,

    async stop() {
      shutdown.abort(new Error('tenant-export: API kapanıyor'));
      await queue;
    },
  };
}
