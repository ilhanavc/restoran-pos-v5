/**
 * ADR-066 K4/K6 — the nightly job (04:40 Istanbul) that closes approved businesses and
 * deletes ONE closed business a night. It decides nothing: `tenant_purge_close()` and
 * `tenant_purge_run()` (mig 091) measure every condition themselves, and only the owner's
 * approval, written with the ops script as `migrator`, lets them pass.
 *
 * Runs on the `cron_purger` pool, whose only right here is to call the two functions. The
 * admins' addresses for the closing mail are read with the APP pool, as everywhere.
 *
 * Not started at all without `TENANT_DATA_RETENTION_DAYS`: emptying that setting and
 * restarting the API is the off switch.
 */
import cron, { type ScheduledTask } from 'node-cron';
import { sql, type Kysely } from 'kysely';
import type { DB } from '@restoran-pos/db';
import { CRON_LOCK_IDS } from '@restoran-pos/shared-domain';
import type { EmailSender } from '../email/email-sender.js';
import { logger as defaultLogger } from '../logger.js';
import { tenantIdKey } from '../subscriptions/cache.js';
import { localHour, readTenantContext } from '../subscriptions/subscription-notices.js';

export const CLOSURE_JOB_SCHEDULE = '0 40 4 * * *';
const TIMEZONE = 'Europe/Istanbul';
const DAY_MS = 86_400_000;
/** Closed for longer than this and still there: several nights have failed (K6). */
export const STUCK_AFTER_DAYS = 4;

interface JobLogger {
  info(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

export interface ClosureJobDeps {
  /** `cron_purger` pool. */
  readonly cronDb: Kysely<DB>;
  /** APP pool, for the addresses of the closing mail. */
  readonly appDb: Kysely<DB>;
  readonly sender: EmailSender;
  /** `SUPPORT_EMAIL`: who is reminded of a decision; `null` → alarm only. */
  readonly ownerEmail: string | null;
  readonly liveTenantId: string | null;
  readonly retentionDays: number;
  readonly captureError: (err: unknown) => unknown;
  readonly logger?: JobLogger;
  readonly now?: () => Date;
}

export interface ClosureJobResult {
  /** False: the protection list and TENANT_ID do not agree, nothing was touched. */
  ran: boolean;
  closed: number;
  purged: number;
  failed: number;
  /** Past their date and waiting for the owner. */
  pending: number;
}

interface Row {
  tenant_id: string;
  name: string;
  slug: string;
  lock_second: string;
  closed_at: Date | null;
  /** The second of the approval; null while there is none. */
  approval_second: string | null;
  due_at: Date;
}

/** One night. Never throws for a single business. */
export async function runClosureJob(deps: ClosureJobDeps): Promise<ClosureJobResult> {
  const result: ClosureJobResult = { ran: false, closed: 0, purged: 0, failed: 0, pending: 0 };
  const log = deps.logger ?? defaultLogger;
  const clock = deps.now ?? (() => new Date());
  const now = clock();
  const alarm = (message: string, details: object): void => {
    log.error(details, message);
    deps.captureError(new Error(message));
  };

  // K6.1.3 — without a protected live restaurant one belt is missing: do nothing at all.
  if (!(await isLiveTenantProtected(deps))) {
    alarm('[closure-job] TENANT_ID yok ya da koruma listesinde değil — silme görevi hiç çalışmadı (ADR-066 K6)', {});
    return result;
  }
  result.ran = true;
  const live = tenantIdKey(deps.liveTenantId ?? '');

  // Deletion first: at most one a night, but a broken one must not block the others.
  for (const row of await listRows(deps, sql`c.closed_at IS NOT NULL AND c.confirmed_at IS NOT NULL AND c.closed_at <= now() - interval '24 hours'`)) {
    if (tenantIdKey(row.tenant_id) === live) continue;
    if (row.closed_at !== null && now.getTime() - row.closed_at.getTime() > STUCK_AFTER_DAYS * DAY_MS) {
      alarm('[closure-job] Kapanmış işletme günlerdir silinemiyor — günlüğe bakın (ADR-066 K6)', { tenantId: row.tenant_id });
    }
    // A long deletion would run into opening hours. Read again for every attempt: one that
    // failed may have taken a quarter of an hour.
    if (localHour(clock(), TIMEZONE) !== 4) {
      log.info({ tenantId: row.tenant_id }, '[closure-job] Saat uygun değil, silme ertesi geceye kaldı');
      break;
    }
    if (await attempt(deps, alarm, result, row, 'tenant_purge_run')) {
      result.purged += 1;
      break;
    }
  }

  for (const row of await listRows(deps, sql`c.closed_at IS NULL AND c.confirmed_at IS NOT NULL`)) {
    if (tenantIdKey(row.tenant_id) === live) continue;
    if (await attempt(deps, alarm, result, row, 'tenant_purge_close')) {
      result.closed += 1;
      await sendClosingMail(deps, row, log);
    }
  }

  for (const row of await listRows(deps, sql`c.confirmed_at IS NULL`)) {
    result.pending += 1;
    await remindOwner(deps, row, now, alarm);
  }

  log.info({ ...result }, '[closure-job] Koşum tamam');
  return result;
}

async function isLiveTenantProtected(deps: ClosureJobDeps): Promise<boolean> {
  if (deps.liveTenantId === null) return false;
  const res = await sql`SELECT 1 FROM protected_tenants WHERE tenant_id = ${deps.liveTenantId}::uuid`.execute(deps.cronDb);
  return res.rows.length === 1;
}

/**
 * Businesses warned twice and past their date, of the CURRENT lock period. Only a list:
 * the functions check all of it again under a lock.
 */
async function listRows(deps: ClosureJobDeps, stage: ReturnType<typeof sql>): Promise<Row[]> {
  const res = await sql<Row>`
    SELECT c.tenant_id, t.name, t.slug, c.closed_at, d.due_at,
           floor(extract(epoch FROM c.locked_at))::bigint::text AS lock_second,
           floor(extract(epoch FROM c.confirmed_at))::bigint::text AS approval_second
      FROM tenant_closures c
      JOIN tenant_subscriptions s ON s.tenant_id = c.tenant_id AND s.locked_at = c.locked_at AND s.status = 'locked'
      JOIN tenants t ON t.id = c.tenant_id
     CROSS JOIN LATERAL (SELECT greatest(
             c.purge_due_at,
             c.locked_at + make_interval(hours => ${deps.retentionDays * 24}::int),
             c.notice_7_sent_at + interval '168 hours') AS due_at) d
     WHERE c.purged_at IS NULL AND c.held_at IS NULL AND c.notice_7_sent_at IS NOT NULL
       AND d.due_at <= now()
       AND NOT EXISTS (SELECT 1 FROM protected_tenants p WHERE p.tenant_id = c.tenant_id)
       AND ${stage}
     ORDER BY c.closed_at NULLS LAST, d.due_at, c.tenant_id`.execute(deps.cronDb);
  return res.rows;
}

/** One function call in its own transaction; a second process finds the lock taken. */
async function attempt(
  deps: ClosureJobDeps,
  alarm: (message: string, details: object) => void,
  result: ClosureJobResult,
  row: Row,
  fn: 'tenant_purge_close' | 'tenant_purge_run',
): Promise<boolean> {
  const log = deps.logger ?? defaultLogger;
  const startedAt = Date.now();
  try {
    const done = await deps.cronDb.transaction().execute(async (trx) => {
      await sql`SET LOCAL statement_timeout = '15min'`.execute(trx);
      await sql`SET LOCAL lock_timeout = '3s'`.execute(trx);
      const lock = await sql<{ ok: boolean }>`
        SELECT pg_try_advisory_xact_lock(${CRON_LOCK_IDS.TENANT_PURGE.toString()}::bigint) AS ok`.execute(trx);
      if (lock.rows[0]?.ok !== true) return false;
      await sql`SELECT ${sql.id(fn)}(${row.tenant_id}::uuid, ${deps.retentionDays}::int)`.execute(trx);
      return true;
    });
    // Only after the COMMIT: until then nothing has happened.
    if (done) {
      log.info(
        { tenantId: row.tenant_id, ms: Date.now() - startedAt },
        fn === 'tenant_purge_run' ? 'tenant.purged' : 'tenant.closed',
      );
    }
    return done;
  } catch (err) {
    result.failed += 1;
    // An answer of the database (SQLSTATE) means a full rollback. Without one the
    // connection broke, possibly at the COMMIT itself: then nobody knows yet.
    const refused = typeof (err as { code?: unknown }).code === 'string' && /^[0-9A-Z]{5}$/.test((err as { code: string }).code)
      && !/^(08|57P)/.test((err as { code: string }).code);
    const message = refused
      ? '[closure-job] İşletme kapatılamadı ya da silinemedi — hiçbir şey değişmedi, ertesi gece yeniden denenecek (ADR-066 K6)'
      : '[closure-job] Bağlantı koptu, kapanış ya da silmenin sonucu bilinmiyor — betikle "durum"a bakın (ADR-066 K6)';
    // The function's own message: no data of the business is ever in it.
    alarm(message, {
      tenantId: row.tenant_id, fn, err: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

/**
 * K2.5 — on the day of closing. The deletion 24 hours later does not wait for it. The key
 * holds the approval: withdrawn and approved again is a new closing, and is told again.
 */
async function sendClosingMail(deps: ClosureJobDeps, row: Row, log: JobLogger): Promise<void> {
  try {
    const { recipients } = await readTenantContext(deps.appDb, row.tenant_id);
    let queued = 0;
    for (const recipient of recipients) {
      const status = await deps.sender.send({
        template: 'subscription.dataDeletion',
        to: recipient.email,
        vars: { tenantName: row.name },
        idempotencyKey: `subscription.dataDeletion:${row.tenant_id}:${row.approval_second ?? row.lock_second}:${recipient.userId}`,
        tenantId: row.tenant_id,
      });
      if (status === 'queued') queued += 1;
    }
    log.info({ tenantId: row.tenant_id, recipients: recipients.length, queued }, '[closure-job] Kapanış iletisi');
  } catch (err) {
    log.error({ tenantId: row.tenant_id }, '[closure-job] Kapanış iletisi hazırlanamadı');
    deps.captureError(err);
  }
}

/** K6 "Unutulan onay" — on the due day and every week after, by alarm and by mail. */
async function remindOwner(
  deps: ClosureJobDeps,
  row: Row,
  now: Date,
  alarm: (message: string, details: object) => void,
): Promise<void> {
  const days = Math.floor((now.getTime() - row.due_at.getTime()) / DAY_MS);
  if (days % 7 !== 0) return;
  alarm('[closure-job] Silme tarihi geçmiş işletme onay bekliyor (ADR-066 K6)', { tenantId: row.tenant_id, days });
  if (deps.ownerEmail === null) return;
  await deps.sender.send({
    template: 'owner.closurePending',
    to: deps.ownerEmail,
    vars: { tenantName: row.name, tenantSlug: row.slug },
    idempotencyKey: `owner.closurePending:${row.tenant_id}:${row.lock_second}:${days / 7}`,
    tenantId: row.tenant_id,
  });
}

export function startClosureJob(deps: ClosureJobDeps): ScheduledTask {
  const task = cron.schedule(
    CLOSURE_JOB_SCHEDULE,
    () => {
      runClosureJob(deps).catch((err: unknown) => {
        (deps.logger ?? defaultLogger).error({ err }, '[closure-job] Koşum başarısız');
        deps.captureError(err);
      });
    },
    { timezone: TIMEZONE },
  );
  (deps.logger ?? defaultLogger).info({ retentionDays: deps.retentionDays }, '[closure-job] scheduled');
  return task;
}
