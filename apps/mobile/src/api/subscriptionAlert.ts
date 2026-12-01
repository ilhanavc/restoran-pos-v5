import { isApiError } from './errors';

/**
 * ADR-053 K8.3 (PR-5b) — the waiter app has no subscription banner; when a
 * write is refused because the account is locked (403 `SUBSCRIPTION_LOCKED`)
 * or a trial account hit its write quota (429 `TRIAL_RATE_LIMITED`), one
 * native alert explains WHY. The screen keeps its own inline error.
 *
 * Pure decision (the vitest suite is node-only, no RN): which alert, if any,
 * and throttled so a burst of refused writes shows it once.
 */
export const SUBSCRIPTION_LOCKED_CODE = 'SUBSCRIPTION_LOCKED';
export const TRIAL_RATE_LIMITED_CODE = 'TRIAL_RATE_LIMITED';

/** The same alert is not shown again within this window. */
export const SUBSCRIPTION_ALERT_THROTTLE_MS = 30_000;

export interface SubscriptionAlert {
  code: typeof SUBSCRIPTION_LOCKED_CODE | typeof TRIAL_RATE_LIMITED_CODE;
  titleKey: string;
  messageKey: string;
}

const ALERTS: Record<string, SubscriptionAlert> = {
  [SUBSCRIPTION_LOCKED_CODE]: {
    code: SUBSCRIPTION_LOCKED_CODE,
    titleKey: 'subscription.lockedTitle',
    messageKey: 'subscription.lockedMessage',
  },
  [TRIAL_RATE_LIMITED_CODE]: {
    code: TRIAL_RATE_LIMITED_CODE,
    titleKey: 'subscription.rateLimitedTitle',
    messageKey: 'subscription.rateLimitedMessage',
  },
};

/** Remembers when each alert was last shown (module state in the app). */
export class SubscriptionAlertGate {
  readonly #lastShownAt = new Map<string, number>();

  /** The alert to show for `error` now, or `null` (other error / throttled). */
  decide(error: unknown, now: number): SubscriptionAlert | null {
    if (!isApiError(error)) return null;
    const alert = ALERTS[error.code];
    if (alert === undefined) return null;
    const last = this.#lastShownAt.get(alert.code);
    if (last !== undefined && now - last < SUBSCRIPTION_ALERT_THROTTLE_MS) return null;
    this.#lastShownAt.set(alert.code, now);
    return alert;
  }
}
