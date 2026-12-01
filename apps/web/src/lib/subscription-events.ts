/**
 * ADR-053 K8.3 — window event fired by the axios interceptor (`lib/api.ts`)
 * when a write comes back 403 `SUBSCRIPTION_LOCKED`; the subscription banner
 * listens and refreshes at once. Lives in `lib/` so `lib/api.ts` does not
 * import from a feature that itself imports `lib/api.ts`.
 */
export const SUBSCRIPTION_LOCKED_EVENT = 'subscription:locked';
