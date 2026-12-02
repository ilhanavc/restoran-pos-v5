/**
 * ADR-056 PR-4 (S5) — subscription e-mails produced by the hourly sweep:
 *   - `subscription.trialEnding`: a `trial` whose `daysLeft` is 1..3 — the very
 *     rule (and tenant time zone) of the web banner (ADR-053 K8.2, `bannerKindFor`),
 *     so the mail goes out on the day the banner starts warning;
 *   - `subscription.locked`: a row the sweep locked for `trial_expired` within
 *     the last 24 h (the lock is only ever set in the 04:00–06:59 quiet hours →
 *     "the morning of the lock").
 *
 * Recipients: the tenant's `admin` users with an e-mail; never cashier, waiter
 * or kitchen. Users are hard-deleted (`DELETE /users/:id`), so an existing row
 * is an active account. A soft-deleted tenant gets nothing.
 *
 * DB role: the APP pool (`app_tenant`). `tenant_subscriptions` and `tenants`
 * are RLS-free with SELECT for `app_tenant`; `users` and `tenant_settings` are
 * read inside `withTenant`, one tenant at a time. The sweep's BYPASSRLS
 * `cron_purger` gets NO access to users' e-mails (ADR-053 bulgu c / ADR-054).
 *
 * Never: `complimentary` (not selected), `active` (S5 is about the trial; the
 * locked template says "deneme süresi doldu"), the live restaurant `TENANT_ID`
 * (skipped here too — independent belt, ADR-053 K4.7).
 *
 * Re-queue (ADR-056 K3.4): every run sends again whatever is not `sent` yet
 * while the tenant is still in its window; `send()` answers `duplicate` once the
 * ledger says `sent`. A `dropped` key (the provider refused the address for
 * good) is not retried — hammering a bouncing address hurts the domain.
 *
 * Idempotency key (K4.3 + recipient): `<template>:<tenant_id>:<UTC date of
 * trial_ends_at | locked_at>:<user_id>`. The user id is needed because the key
 * is unique in the ledger — without it a second admin would collapse into the
 * first one's row. It is an opaque uuid, no PII.
 *
 * Logging: tenant ids and counters only, never an address (K6.4).
 */
import { sql, type Kysely } from "kysely";
import { withTenant, type DB } from "@restoran-pos/db";
import { subscriptionDaysLeft } from "@restoran-pos/shared-domain";
import type { EmailSendStatus } from "@restoran-pos/shared-types";
import { logger as defaultLogger } from "../logger.js";
import type { EmailLedger } from "../email/email-ledger.js";
import type { EmailSender } from "../email/email-sender.js";
import { tenantIdKey } from "./cache.js";

/** ADR-053 K8.2 / ADR-056 S5 — same window as the web banner (`TRIAL_BANNER_DAYS`). */
export const TRIAL_ENDING_NOTICE_DAYS = 3;
/** The lock mail is re-tried only on the lock day; a "locked this morning" mail days later is wrong. */
export const LOCKED_NOTICE_WINDOW_HOURS = 24;
const DEFAULT_TIMEZONE = "Europe/Istanbul";

interface NoticeLogger {
  info(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

export interface SubscriptionNoticeDeps {
  /** APP pool (`app_tenant`) — never the `cron_purger` pool. */
  readonly db: Kysely<DB>;
  readonly sender: EmailSender;
  readonly ledger: Pick<EmailLedger, "findStatus">;
  /** `TENANT_ID` of the live restaurant — never mailed. */
  readonly liveTenantId: string | null;
  readonly captureError: (err: unknown) => unknown;
  readonly logger?: NoticeLogger;
  readonly now?: () => Date;
}

export interface SubscriptionNoticeResult {
  /** Tenants that called for a mail this run. */
  tenants: number;
  queued: number;
  duplicate: number;
  /** `rate_limited` / `disabled` answers and `dropped` keys left alone. */
  notSent: number;
  /** Per-tenant read errors (retried next hour). */
  failed: number;
}

interface CandidateRow {
  tenant_id: string;
  name: string;
  status: string;
  trial_ends_at: Date | null;
  locked_at: Date | null;
}

interface Recipient {
  readonly userId: string;
  readonly email: string;
}

type Notice =
  | {
      readonly template: "subscription.trialEnding";
      readonly dateKey: string;
      readonly trialEndsAt: Date;
    }
  | { readonly template: "subscription.locked"; readonly dateKey: string };

/** One pass. Never throws for a single tenant; the caller catches a failed candidate query. */
export async function runSubscriptionNotices(
  deps: SubscriptionNoticeDeps,
): Promise<SubscriptionNoticeResult> {
  const result: SubscriptionNoticeResult = {
    tenants: 0,
    queued: 0,
    duplicate: 0,
    notSent: 0,
    failed: 0,
  };
  // `disabled` (prod today): no DB work at all.
  if (!deps.sender.isEnabled) return result;
  const log = deps.logger ?? defaultLogger;
  const now = (deps.now ?? (() => new Date()))();
  const live =
    deps.liveTenantId === null ? null : tenantIdKey(deps.liveTenantId);

  for (const row of await listNoticeCandidates(deps.db)) {
    if (tenantIdKey(row.tenant_id) === live) {
      log.error(
        { tenantId: row.tenant_id },
        "[subscription-notices] Canlı işletme (TENANT_ID) bildirim adayı çıktı — e-posta gönderilmedi (ADR-053 K4.7)",
      );
      continue;
    }
    try {
      const { timeZone, recipients } = await readTenantContext(
        deps.db,
        row.tenant_id,
      );
      const notice = noticeFor(row, now, timeZone);
      if (notice === null) continue;
      result.tenants += 1;
      for (const recipient of recipients) {
        const status = await sendNotice(deps, row, notice, recipient, timeZone);
        if (status === "queued") result.queued += 1;
        else if (status === "duplicate") result.duplicate += 1;
        else result.notSent += 1;
      }
    } catch (err) {
      result.failed += 1;
      log.error(
        { tenantId: row.tenant_id },
        "[subscription-notices] Bildirim hazırlanamadı — sonraki saat yeniden denenecek",
      );
      deps.captureError(err);
    }
  }

  log.info({ ...result }, "[subscription-notices] Koşum tamam");
  return result;
}

/**
 * Trials ending within 4 days (cheap prefilter; the exact banner rule runs in
 * `noticeFor` with the tenant's time zone) and trial locks of the last 24 h.
 */
async function listNoticeCandidates(db: Kysely<DB>): Promise<CandidateRow[]> {
  const res = await sql<CandidateRow>`
    SELECT s.tenant_id, t.name, s.status, s.trial_ends_at, s.locked_at
      FROM tenant_subscriptions s
      JOIN tenants t ON t.id = s.tenant_id
     WHERE t.deleted_at IS NULL
       AND (   (s.status = 'trial'
                AND s.trial_ends_at > now()
                AND s.trial_ends_at <= now() + interval '4 days')
            OR (s.status = 'locked'
                AND s.lock_reason = 'trial_expired'
                AND s.locked_at >= now() - make_interval(hours => ${LOCKED_NOTICE_WINDOW_HOURS})))
     ORDER BY s.tenant_id`.execute(db);
  return res.rows;
}

/** RLS-scoped read of the tenant's time zone and admin addresses. */
async function readTenantContext(
  db: Kysely<DB>,
  tenantId: string,
): Promise<{ timeZone: string; recipients: Recipient[] }> {
  return withTenant(db, tenantId, async (trx) => {
    const settings = await trx
      .selectFrom("tenant_settings")
      .select("timezone")
      .where("tenant_id", "=", tenantId)
      .executeTakeFirst();
    const admins = await trx
      .selectFrom("users")
      .select(["id", "email"])
      .where("tenant_id", "=", tenantId)
      .where("role", "=", "admin")
      .where("email", "is not", null)
      .orderBy("id")
      .execute();
    const recipients = admins.flatMap((user) =>
      user.email !== null && user.email.trim() !== ""
        ? [{ userId: user.id, email: user.email.trim() }]
        : [],
    );
    return { timeZone: settings?.timezone ?? DEFAULT_TIMEZONE, recipients };
  });
}

function noticeFor(
  row: CandidateRow,
  now: Date,
  timeZone: string,
): Notice | null {
  if (row.status === "locked" && row.locked_at !== null) {
    return { template: "subscription.locked", dateKey: utcDate(row.locked_at) };
  }
  if (row.status !== "trial" || row.trial_ends_at === null) return null;
  const daysLeft = subscriptionDaysLeft(
    { status: "trial", trialEndsAt: row.trial_ends_at, paidUntil: null },
    now,
    timeZone,
  );
  if (daysLeft === null || daysLeft < 1 || daysLeft > TRIAL_ENDING_NOTICE_DAYS)
    return null;
  return {
    template: "subscription.trialEnding",
    dateKey: utcDate(row.trial_ends_at),
    trialEndsAt: row.trial_ends_at,
  };
}

async function sendNotice(
  deps: SubscriptionNoticeDeps,
  row: CandidateRow,
  notice: Notice,
  recipient: Recipient,
  timeZone: string,
): Promise<EmailSendStatus | "dropped"> {
  const idempotencyKey = `${notice.template}:${row.tenant_id}:${notice.dateKey}:${recipient.userId}`;
  if ((await deps.ledger.findStatus(idempotencyKey)) === "dropped")
    return "dropped";
  if (notice.template === "subscription.locked") {
    return deps.sender.send({
      template: "subscription.locked",
      to: recipient.email,
      vars: { tenantName: row.name },
      idempotencyKey,
      tenantId: row.tenant_id,
    });
  }
  return deps.sender.send({
    template: "subscription.trialEnding",
    to: recipient.email,
    vars: {
      tenantName: row.name,
      trialEndsOn: lastTrialDay(notice.trialEndsAt, timeZone),
    },
    idempotencyKey,
    tenantId: row.tenant_id,
  });
}

/** Stable key date: the stored instant's UTC date (a time zone change cannot re-send). */
function utcDate(instant: Date): string {
  return instant.toISOString().slice(0, 10);
}

/**
 * The last local day the trial can be used (`trial_ends_at` is the first instant
 * of the next local day, ADR-053 K1.3) — what the mail shows as "bitiyor".
 */
export function lastTrialDay(trialEndsAt: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(trialEndsAt.getTime() - 1));
  const get = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((part) => part.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}
