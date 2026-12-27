import type { PlatformHistoryResponse, PlatformTenant } from '@restoran-pos/shared-types';
import { addDays, addMonth, daysBetween, isDay, istanbulDay } from './days';
import { periodOf } from './tenants';

/**
 * ADR-065 K6 — what the screen offers and shows before an action. Only proposals and
 * previews: the rules themselves are the server's (`service.ts`), which decides again.
 */
export type ActionKind = 'payment' | 'extendTrial' | 'unlock';
/** A business as the operator saw it; `version` goes back to the server (K6.3). */
export type ActionTenant = PlatformTenant & { version: string };

/** Which buttons a business has (table in K6). */
export function actionsOf(tenant: PlatformTenant): readonly ActionKind[] {
  switch (tenant.status) {
    case 'trial':
      return ['payment', 'extendTrial'];
    case 'active':
      return ['payment'];
    case 'locked':
      return tenant.lockReason === 'trial_expired' ? ['payment', 'extendTrial', 'unlock'] : ['payment', 'unlock'];
    case 'complimentary':
    case null:
      return [];
  }
}

export function hasVersion(tenant: PlatformTenant): tenant is ActionTenant {
  return tenant.version !== null;
}

/** The last day that is still covered, or null when the account is locked or its time is over. */
function runningDay(tenant: PlatformTenant, today: string): string | null {
  const lastDay = tenant.status === 'locked' ? null : (periodOf(tenant)?.lastDay ?? null);
  return lastDay !== null && lastDay >= today ? lastDay : null;
}

/**
 * Answer S2 of the owner: an account that still runs keeps its days, a month is put on
 * top; otherwise the month starts today. `from` is the day the added days count from.
 */
export function paymentPeriod(tenant: PlatformTenant, today: string): { from: string; isRunning: boolean; until: string } {
  const running = runningDay(tenant, today);
  const from = running ?? today;
  return { from, isRunning: running !== null, until: addMonth(from) };
}

/** Error code of a last day that would make the summary nonsense, or null. */
export function untilProblem(tenant: PlatformTenant, until: string, today: string): string | null {
  if (!isDay(until)) return 'PLATFORM_INVALID_DATE';
  if (until < today) return 'PLATFORM_PERIOD_IN_PAST';
  const running = runningDay(tenant, today);
  if (running === null) return null;
  if (tenant.status === 'active' && until <= running) return 'PLATFORM_PERIOD_SHORTENED';
  return until < running ? 'PLATFORM_TRIAL_SHORTENED' : null;
}

/** Last day of the trial after N more days; a new period counts today as its first day. */
export function trialEndAfter(tenant: PlatformTenant, days: number, today: string): string {
  const running = runningDay(tenant, today);
  return running === null ? addDays(today, days - 1) : addDays(running, days);
}

const RECENT_DAYS = 20;
const LONG_DAYS = 62;

export type PaymentWarning =
  | { readonly kind: 'recent'; readonly day: string }
  | { readonly kind: 'long'; readonly days: number }
  | { readonly kind: 'amount'; readonly previousCents: number };

/** K6.1 — reasons to look twice; none of them blocks. */
export function paymentWarnings(
  events: PlatformHistoryResponse['events'],
  payment: { amountCents: number; addedDays: number },
  today: string,
): PaymentWarning[] {
  const warnings: PaymentWarning[] = [];
  // Newest first, as the server sends them.
  const previous = events.find((event) => event.eventType === 'subscription.payment_recorded');
  if (previous !== undefined) {
    const day = istanbulDay(previous.createdAt);
    if (daysBetween(day, today) <= RECENT_DAYS) warnings.push({ kind: 'recent', day });
  }
  if (payment.addedDays > LONG_DAYS) warnings.push({ kind: 'long', days: payment.addedDays });
  const previousCents = previous?.amountCents ?? null;
  if (previousCents !== null && previousCents !== payment.amountCents) warnings.push({ kind: 'amount', previousCents });
  return warnings;
}
