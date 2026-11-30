import { z } from 'zod';

/**
 * ADR-053 K1 — subscription state of a tenant, stored in
 * `tenant_subscriptions.status` (mig 075). Same four values as the DB CHECK;
 * TEXT + CHECK there, not a Postgres ENUM.
 *
 * - `trial`         15-day trial, `trial_ends_at` set
 * - `active`        paid period, `paid_until` set
 * - `locked`        soft lock: reads open, writes refused (`SUBSCRIPTION_LOCKED`)
 * - `complimentary` free without end (internal accounts); the sweep never touches it
 */
export const SubscriptionStatusSchema = z.enum(['trial', 'active', 'locked', 'complimentary']);
export type SubscriptionStatus = z.infer<typeof SubscriptionStatusSchema>;

/** ADR-053 K2 — `tenant_subscriptions.lock_reason` (only set while `locked`). */
export const SubscriptionLockReasonSchema = z.enum(['trial_expired', 'paid_period_expired']);
export type SubscriptionLockReason = z.infer<typeof SubscriptionLockReasonSchema>;

/**
 * ADR-053 K3.8 — the ONLY new error code of the subscription feature (403).
 * There are deliberately no separate "trial over" / "payment late" codes: the
 * client reads the reason from `GET /subscription` (K8, PR-2).
 */
export const SUBSCRIPTION_LOCKED_ERROR_CODE = 'SUBSCRIPTION_LOCKED' as const;
