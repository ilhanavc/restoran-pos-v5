/**
 * ADR-066 K2 — the two e-mails that warn a locked business before its data is
 * deleted: 30 and 7 days ahead, to every admin with an address. Rides the hourly
 * subscription sweep; the first run at/after 09:00 of the business's own day sends.
 *
 * A warning is two steps, usually an hour apart:
 *   1. send to each admin (the queue answers later, through the e-mail ledger);
 *   2. once EVERY admin's mail is settled and at least one was sent, stamp it with
 *      `record_deletion_notice()`. That function checks the ledger itself and fixes
 *      the due date; its stamp is final and takes the latest mail sent so far, so
 *      stamping early would give a second admin less than 30 days (Amendment 3).
 *
 * No admin can be reached → nothing is stamped, so nothing is ever deleted, and an
 * alarm asks the owner to reach the business another way (K2.4).
 *
 * Two pools, as in `subscription-notices.ts`: `cron_purger` lists and stamps (only it
 * reads the hold and the stamps), the APP pool reads the admins' addresses.
 *
 * Never: a protected or live business, one on hold, one already closed. Without
 * `TENANT_DATA_RETENTION_DAYS` this module is not even called.
 */
import { sql, type Kysely } from 'kysely';
import type { DB } from '@restoran-pos/db';
import type { EmailSender } from '../email/email-sender.js';
import { logger as defaultLogger } from '../logger.js';
import { tenantIdKey } from '../subscriptions/cache.js';
import {
  FAILED_REQUEUE_AFTER_HOURS,
  localDate,
  localHour,
  readTenantContext,
  TRIAL_ENDING_NOTICE_HOUR,
  type Recipient,
} from '../subscriptions/subscription-notices.js';

/** 09:00, the hour of the trial mails. */
const NOTICE_HOUR = TRIAL_ENDING_NOTICE_HOUR;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** An address that keeps failing must not hold up the others for ever. */
export const GIVE_UP_AFTER_DAYS = 3;
/**
 * All mail shares one daily limit (200, ADR-056 K6.5) with sign-in codes and password
 * resets. The first run after the setting is written may find many businesses at once;
 * the rest simply waits for the next day, which only moves their deletion back.
 */
export const WARNINGS_PER_DAY = 50;
const TEMPLATE = 'subscription.deletionNotice';

export type NoticeKind = 30 | 7;

interface NoticeLogger {
  info(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

export interface ClosureNoticeDeps {
  /** `cron_purger` pool: reads the closing process, stamps the warning. */
  readonly cronDb: Kysely<DB>;
  /** APP pool (`app_tenant`): the admins' addresses, one business at a time. */
  readonly appDb: Kysely<DB>;
  readonly sender: EmailSender;
  readonly liveTenantId: string | null;
  /** `TENANT_DATA_RETENTION_DAYS`, already checked (30–3650). */
  readonly retentionDays: number;
  readonly captureError: (err: unknown) => unknown;
  readonly logger?: NoticeLogger;
  readonly now?: () => Date;
}

export interface ClosureNoticeResult {
  /** Businesses that a warning is due for. */
  due: number;
  queued: number;
  stamped: number;
  /** No admin can be reached; the process stands still. */
  unreachable: number;
  /** Errors of a single business, tried again next hour. */
  failed: number;
}

interface CandidateRow {
  tenant_id: string;
  name: string;
  locked_at: Date;
  /** The second of the lock: same expression as in `record_deletion_notice()`. */
  lock_second: string;
  purge_due_at: Date | null;
  first_sent: boolean;
}

interface DeliveryRow {
  idempotency_key: string;
  status: string;
  error_code: string | null;
  created_at: Date;
  last_queued_at: Date;
}

/** One pass. Never throws for a single business; the caller catches a failed list. */
export async function runClosureNotices(deps: ClosureNoticeDeps): Promise<ClosureNoticeResult> {
  const result: ClosureNoticeResult = { due: 0, queued: 0, stamped: 0, unreachable: 0, failed: 0 };
  if (!deps.sender.isEnabled) return result;
  const log = deps.logger ?? defaultLogger;
  const now = (deps.now ?? (() => new Date()))();
  const live = deps.liveTenantId === null ? null : tenantIdKey(deps.liveTenantId);

  const budget = { left: WARNINGS_PER_DAY - (await countRecentWarnings(deps.cronDb)), refused: 0 };

  for (const row of await listCandidates(deps.cronDb, deps.retentionDays, now)) {
    if (tenantIdKey(row.tenant_id) === live) {
      const message = '[closure-notices] Canlı işletme (TENANT_ID) silme uyarısı adayı çıktı — dokunulmadı (ADR-066 K2.8)';
      log.error({ tenantId: row.tenant_id }, message);
      deps.captureError(new Error(message));
      continue;
    }
    result.due += 1;
    try {
      await handle(deps, row, now, log, result, budget);
    } catch (err) {
      result.failed += 1;
      log.error(
        { tenantId: row.tenant_id, err: err instanceof Error ? err.message : String(err) },
        '[closure-notices] Silme uyarısı işlenemedi — sonraki saat yeniden denenecek',
      );
      deps.captureError(err);
    }
  }
  log.info({ ...result }, '[closure-notices] Koşum tamam');
  return result;
}

async function handle(
  deps: ClosureNoticeDeps,
  row: CandidateRow,
  now: Date,
  log: NoticeLogger,
  result: ClosureNoticeResult,
  budget: { left: number; refused: number },
): Promise<void> {
  const kind: NoticeKind = row.first_sent ? 7 : 30;
  const { timeZone, recipients } = await readTenantContext(deps.appDb, row.tenant_id);
  const hour = localHour(now, timeZone);
  const prefix = `${TEMPLATE}:${row.tenant_id}:${row.lock_second}:${kind}:`;
  const deliveries = await readDeliveries(deps.cronDb, row.tenant_id, prefix);
  const states = recipients.map((recipient) => ({
    recipient,
    state: stateOf(deliveries.get(`${prefix}${recipient.userId}`), now),
  }));

  if (states.every(({ state }) => state === 'sent' || state === 'given_up')) {
    if (states.some(({ state }) => state === 'sent')) {
      await sql`SELECT record_deletion_notice(${row.tenant_id}::uuid, ${kind}::int, ${deps.retentionDays}::int)`.execute(
        deps.cronDb,
      );
      result.stamped += 1;
      log.info({ tenantId: row.tenant_id, kind }, 'tenant.deletion_notice_recorded');
      return;
    }
    result.unreachable += 1;
    // Once a day: this can stand for weeks until the owner has reached the business.
    if (hour === NOTICE_HOUR) {
      const message =
        '[closure-notices] Silme uyarısı hiçbir yöneticiye ulaştırılamadı — süreç durdu, işletmeye başka yolla ulaşın (ADR-066 K2.4)';
      log.error({ tenantId: row.tenant_id, kind, recipients: recipients.length }, message);
      deps.captureError(new Error(message));
    }
    return;
  }

  if (hour < NOTICE_HOUR) return;
  const deletesOn = localDate(deletionDate(row, kind, deps.retentionDays, now), timeZone);
  for (const { recipient, state } of states) {
    if (state !== 'to_send') continue;
    if (budget.left <= 0) return;
    const status = await send(deps.sender, row, recipient, deletesOn, `${prefix}${recipient.userId}`);
    if (status === 'queued') {
      result.queued += 1;
      budget.left -= 1;
    }
    // One refusal may be that address's own limit; several mean the shared one is used
    // up, and asking on would only raise an alarm per address.
    if (status === 'rate_limited') budget.refused += 1;
    if (budget.refused >= 3) budget.left = 0;
  }
}

function send(
  sender: EmailSender,
  row: CandidateRow,
  recipient: Recipient,
  deletesOn: string,
  idempotencyKey: string,
): ReturnType<EmailSender['send']> {
  return sender.send({
    template: TEMPLATE,
    to: recipient.email,
    vars: { tenantName: row.name, deletesOn },
    idempotencyKey,
    tenantId: row.tenant_id,
  });
}

/**
 * K1.3, K1.4 — the date the mail tells: never earlier than the setting asks today,
 * than the recorded date, or than the notice period counted from now.
 */
function deletionDate(row: CandidateRow, kind: NoticeKind, retentionDays: number, now: Date): Date {
  return new Date(
    Math.max(
      row.locked_at.getTime() + retentionDays * DAY_MS,
      row.purge_due_at?.getTime() ?? 0,
      now.getTime() + kind * DAY_MS,
    ),
  );
}

type RecipientState = 'to_send' | 'waiting' | 'sent' | 'given_up';

/** The re-queue rule of `subscription-notices.ts`, plus an end after three days. */
function stateOf(delivery: DeliveryRow | undefined, now: Date): RecipientState {
  if (delivery === undefined) return 'to_send';
  if (delivery.status === 'sent') return 'sent';
  if (delivery.status === 'dropped' && delivery.error_code !== 'queue_full') return 'given_up';
  // Queued: lost in a restart, or still in this process, where the sender drops the copy.
  if (delivery.status !== 'failed') return 'to_send';
  // First to LAST attempt, not to now: days on which the sender was off or the business
  // on hold are no attempts, and the address is tried again before it is given up.
  const triedFor = delivery.last_queued_at.getTime() - delivery.created_at.getTime();
  if (triedFor >= GIVE_UP_AFTER_DAYS * DAY_MS) return 'given_up';
  const sinceLast = now.getTime() - delivery.last_queued_at.getTime();
  return sinceLast < FAILED_REQUEUE_AFTER_HOURS * HOUR_MS ? 'waiting' : 'to_send';
}

/**
 * Locked businesses whose first or second warning is due. The row of an earlier lock
 * does not match on `locked_at`, so a new lock starts from the beginning (K1.5).
 * Second warnings first: their date has been told already.
 */
async function listCandidates(db: Kysely<DB>, retentionDays: number, now: Date): Promise<CandidateRow[]> {
  const res = await sql<CandidateRow>`
    SELECT s.tenant_id, t.name, s.locked_at,
           floor(extract(epoch FROM s.locked_at))::bigint::text AS lock_second,
           c.purge_due_at, c.notice_30_sent_at IS NOT NULL AS first_sent
      FROM tenant_subscriptions s
      JOIN tenants t ON t.id = s.tenant_id
      LEFT JOIN tenant_closures c ON c.tenant_id = s.tenant_id AND c.locked_at = s.locked_at
     WHERE s.status = 'locked'
       AND t.deleted_at IS NULL
       AND c.held_at IS NULL
       AND c.notice_7_sent_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM protected_tenants p WHERE p.tenant_id = s.tenant_id)
       AND CASE WHEN c.notice_30_sent_at IS NULL
             THEN s.locked_at + make_interval(hours => ${(retentionDays - 30) * 24}::int) <= ${now}::timestamptz
             ELSE greatest(c.purge_due_at, s.locked_at + make_interval(hours => ${retentionDays * 24}::int))
                  - interval '168 hours' <= ${now}::timestamptz
           END
     ORDER BY first_sent DESC, s.tenant_id`.execute(db);
  return res.rows;
}

async function countRecentWarnings(db: Kysely<DB>): Promise<number> {
  const res = await sql<{ n: number }>`
    SELECT count(*)::int AS n FROM email_deliveries
     WHERE template = ${TEMPLATE} AND last_queued_at > now() - interval '24 hours'`.execute(db);
  return res.rows[0]?.n ?? 0;
}

async function readDeliveries(
  db: Kysely<DB>,
  tenantId: string,
  prefix: string,
): Promise<ReadonlyMap<string, DeliveryRow>> {
  const rows = await db
    .selectFrom('email_deliveries')
    .select(['idempotency_key', 'status', 'error_code', 'created_at', 'last_queued_at'])
    .where('tenant_id', '=', tenantId)
    .where('template', '=', TEMPLATE)
    .where(sql<boolean>`starts_with(idempotency_key, ${prefix})`)
    .execute();
  return new Map(rows.map((row) => [row.idempotency_key, row]));
}
