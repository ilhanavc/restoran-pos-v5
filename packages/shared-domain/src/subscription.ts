import {
  OrderStatusSchema,
  type OrderStatus,
  type SubscriptionLockReason,
  type SubscriptionStatus,
} from '@restoran-pos/shared-types';

/**
 * ADR-053 — subscription rules as pure functions (no DB, no clock, no I/O).
 *
 * The lock itself is applied by the DB function `lock_subscription()` (mig 075)
 * so that counting open orders, the conditional UPDATE and the audit row share
 * one transaction. These functions state the SAME rules for the app side:
 * display (`GET /subscription`, PR-2), the sweep's bookkeeping (PR-3) and the
 * ops script's date arithmetic (PR-4). Constants below are mirrored in mig 075;
 * change both together.
 *
 * Time handling follows `apps/api/src/utils/business-day.ts`: Intl only, no
 * date library (stack lock). All instants are UTC `Date`s; "local" always means
 * the tenant's IANA time zone (`tenant_settings.timezone`).
 */

/** ADR-046 K9 / ADR-053 S5: the trial is 15 calendar days, signup day = day 1. */
export const TRIAL_LENGTH_DAYS = 15;

/** ADR-053 K4.2: quiet hours (local) in which a lock may be applied: 04:00–06:59. */
export const LOCK_QUIET_HOUR_FIRST = 4;
export const LOCK_QUIET_HOUR_LAST = 6;

/**
 * ADR-053 K4.4 / S1: an open order defers the lock by at most one night. A fixed
 * 24 h (not "one calendar day", which is 23/25 h across DST); mig 075 uses
 * `interval '24 hours'` for the same reason.
 */
export const LOCK_DEFER_MAX_MS = 24 * 60 * 60 * 1000;

/**
 * ADR-053 K4.2 / SF4 — which order statuses close an order ("terminal").
 *
 * A `Record` over the enum, so adding a value to `OrderStatusSchema` fails the
 * typecheck here until someone decides consciously whether it is terminal.
 * Mig 075 counts open orders as `status NOT IN (<terminal>)` — keep in sync.
 */
const ORDER_STATUS_IS_TERMINAL: Readonly<Record<OrderStatus, boolean>> = {
  open: false,
  sent_to_kitchen: false,
  partially_served: false,
  served: false,
  billed: false,
  paid: true,
  cancelled: true,
  void: true,
  merged: true,
};

/** Terminal order statuses, in enum order. */
export const TERMINAL_ORDER_STATUSES: readonly OrderStatus[] = OrderStatusSchema.options.filter(
  (status) => ORDER_STATUS_IS_TERMINAL[status],
);

/** `true` when the order is closed; any non-terminal order blocks (defers) a lock. */
export function isTerminalOrderStatus(status: OrderStatus): boolean {
  return ORDER_STATUS_IS_TERMINAL[status];
}

// ── local calendar arithmetic ────────────────────────────────────────────────

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

interface LocalParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
}

function localParts(instant: Date, timeZone: string): LocalParts {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const parts = fmt.formatToParts(instant);
  const get = (type: Intl.DateTimeFormatPartTypes): number => {
    const part = parts.find((p) => p.type === type);
    if (part === undefined) throw new Error(`subscription: missing ${type} part for tz=${timeZone}`);
    return Number.parseInt(part.value, 10);
  };
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour: get('hour'),
    minute: get('minute'),
    second: get('second'),
  };
}

/** Local UTC offset (ms) of `timeZone` at `instant` (whole seconds). */
function offsetMs(timeZone: string, instantMs: number): number {
  const wholeSecond = instantMs - (((instantMs % 1000) + 1000) % 1000);
  const p = localParts(new Date(wholeSecond), timeZone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - wholeSecond;
}

/** Day number of a calendar date (UTC-normalised), for day differences. */
function dayNumber(year: number, month: number, day: number): number {
  return Date.UTC(year, month - 1, day) / DAY_MS;
}

/**
 * First instant of the local calendar day (year, month, day) in `timeZone`.
 *
 * Usually local 00:00. Where a DST jump skips midnight (e.g. 00:00 → 01:00) it
 * is the first instant that exists on that day. Candidates are "UTC midnight
 * minus the zone offset half a day before / after"; the earliest candidate whose
 * local date is the target date wins (covers spring gaps and autumn repeats).
 */
function startOfLocalDay(year: number, month: number, day: number, timeZone: string): Date {
  const base = Date.UTC(year, month - 1, day);
  const target = dayNumber(year, month, day);
  const candidates = [offsetMs(timeZone, base - DAY_MS / 2), offsetMs(timeZone, base + DAY_MS / 2)]
    .map((offset) => base - offset)
    .filter((candidate) => {
      const p = localParts(new Date(candidate), timeZone);
      return dayNumber(p.year, p.month, p.day) === target;
    });
  if (candidates.length === 0) {
    throw new Error(`subscription: cannot resolve start of ${year}-${month}-${day} in tz=${timeZone}`);
  }
  return new Date(Math.min(...candidates));
}

/**
 * ADR-053 K1.3 — end of a period of `days` local calendar days that starts on
 * the local day of `start` (that day counts as day 1). The end is the first
 * instant of local day `days + 1`.
 *
 * @example signup 1 Dec (any hour, Istanbul), 15 days → 16 Dec 00:00 Istanbul.
 */
export function endOfLocalDayPeriod(start: Date, days: number, timeZone: string): Date {
  if (!Number.isInteger(days) || days < 1) {
    throw new RangeError(`subscription: days must be a positive integer, got ${days}`);
  }
  const p = localParts(start, timeZone);
  const end = new Date(Date.UTC(p.year, p.month - 1, p.day + days));
  return startOfLocalDay(end.getUTCFullYear(), end.getUTCMonth() + 1, end.getUTCDate(), timeZone);
}

/** ADR-053 K1.3 / S5 — `trial_ends_at` for a tenant that signed up at `signupAt`. */
export function trialEndsAt(signupAt: Date, timeZone: string): Date {
  return endOfLocalDayPeriod(signupAt, TRIAL_LENGTH_DAYS, timeZone);
}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * ADR-053 K1.3 — `paid_until` for "paid up to and including `lastCoveredDay`"
 * (`YYYY-MM-DD`, local): the end of that local day.
 */
export function endOfLocalDate(lastCoveredDay: string, timeZone: string): Date {
  const match = ISO_DATE.exec(lastCoveredDay);
  if (match === null) {
    throw new RangeError(`subscription: expected YYYY-MM-DD, got "${lastCoveredDay}"`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() + 1 !== month || check.getUTCDate() !== day) {
    throw new RangeError(`subscription: not a calendar date: "${lastCoveredDay}"`);
  }
  const next = new Date(Date.UTC(year, month - 1, day + 1));
  return startOfLocalDay(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), timeZone);
}

/** ADR-053 K4.2 — is `now` inside the tenant's local quiet hours (04:00–06:59)? */
export function isLockQuietHour(now: Date, timeZone: string): boolean {
  const { hour } = localParts(now, timeZone);
  return hour >= LOCK_QUIET_HOUR_FIRST && hour <= LOCK_QUIET_HOUR_LAST;
}

// ── state rules ──────────────────────────────────────────────────────────────

/** The stored row, as far as the rules need it. */
export interface SubscriptionStateInput {
  readonly status: SubscriptionStatus;
  readonly trialEndsAt: Date | null;
  readonly paidUntil: Date | null;
}

/**
 * The instant the current period ends: `trial_ends_at` for `trial`,
 * `paid_until` for `active`; `null` for `locked` / `complimentary` (nothing is due).
 */
export function subscriptionDueAt(row: SubscriptionStateInput): Date | null {
  if (row.status === 'trial') return row.trialEndsAt;
  if (row.status === 'active') return row.paidUntil;
  return null;
}

/**
 * ADR-053 K1.2 — "lock pending": the period is over but the night sweep has not
 * locked yet. Display only (K8 banner); NOT a stored state, never a gate.
 */
export function isLockPending(row: SubscriptionStateInput, now: Date): boolean {
  const dueAt = subscriptionDueAt(row);
  return dueAt !== null && dueAt.getTime() <= now.getTime();
}

/**
 * ADR-053 K8.1 `daysLeft` — local calendar days left INCLUDING today (signup day
 * of a fresh trial → 15, last day → 1, after the end → 0). `null` when nothing
 * is due (`locked`, `complimentary`).
 */
export function subscriptionDaysLeft(row: SubscriptionStateInput, now: Date, timeZone: string): number | null {
  const dueAt = subscriptionDueAt(row);
  if (dueAt === null) return null;
  if (dueAt.getTime() <= now.getTime()) return 0;
  const last = localParts(new Date(dueAt.getTime() - 1), timeZone);
  const today = localParts(now, timeZone);
  return dayNumber(last.year, last.month, last.day) - dayNumber(today.year, today.month, today.day) + 1;
}

export type SubscriptionTransition =
  | {
      readonly kind: 'unchanged';
      readonly reason: 'not_lockable' | 'not_due' | 'outside_quiet_hours';
    }
  | { readonly kind: 'deferred'; readonly dueAt: Date; readonly openOrderCount: number }
  | {
      readonly kind: 'lock';
      readonly lockReason: SubscriptionLockReason;
      readonly forced: boolean;
      readonly dueAt: Date;
      readonly openOrderCount: number;
    };

/**
 * ADR-053 K4.3-4.4 / K5.1 — what the sweep would do with this row at `now`.
 * Same decision order as `lock_subscription()` (mig 075):
 *
 * 1. only `trial` / `active` can be locked (`complimentary`, `locked` never);
 * 2. the period must be over (`due_at <= now`);
 * 3. only in the tenant's local quiet hours;
 * 4. an open (non-terminal) order defers the lock — until `due_at + 24 h`,
 *    after which it locks anyway (`forced`).
 *
 * @param openOrderCount number of non-terminal orders of the tenant (≥ 0).
 */
export function nextSubscriptionState(
  row: SubscriptionStateInput,
  now: Date,
  timeZone: string,
  openOrderCount: number,
): SubscriptionTransition {
  if (!Number.isInteger(openOrderCount) || openOrderCount < 0) {
    throw new RangeError(`subscription: openOrderCount must be a non-negative integer, got ${openOrderCount}`);
  }
  const dueAt = subscriptionDueAt(row);
  if (row.status !== 'trial' && row.status !== 'active') {
    return { kind: 'unchanged', reason: 'not_lockable' };
  }
  if (dueAt === null || dueAt.getTime() > now.getTime()) {
    return { kind: 'unchanged', reason: 'not_due' };
  }
  if (!isLockQuietHour(now, timeZone)) {
    return { kind: 'unchanged', reason: 'outside_quiet_hours' };
  }
  if (openOrderCount > 0 && now.getTime() < dueAt.getTime() + LOCK_DEFER_MAX_MS) {
    return { kind: 'deferred', dueAt, openOrderCount };
  }
  return {
    kind: 'lock',
    lockReason: row.status === 'trial' ? 'trial_expired' : 'paid_period_expired',
    forced: openOrderCount > 0,
    dueAt,
    openOrderCount,
  };
}
