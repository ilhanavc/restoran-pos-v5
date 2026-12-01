/**
 * ADR-053 K9.1 — per-tenant write quota for `trial` tenants (in-memory, one
 * process, ADR-010 §5). `active` / `complimentary` are never limited: a quota
 * error must not stop a paying restaurant's rush hour.
 *
 * Value from measurement (2026-12-01, prod nginx access logs, 15 days, every
 * non-GET/HEAD/OPTIONS `/api/*` request of the live restaurant): busiest
 * minute = 10 writes (p99 of active minutes = 8). K9.1: × 5 → 50 per minute.
 * The count includes print-agent results and the developer's own traffic
 * (same IP as the shop), which can only inflate it — the quota errs generous.
 */

/** K9.1 — 5 × the measured busiest minute (10). */
export const TRIAL_WRITES_PER_MINUTE = 50;
export const TRIAL_WRITE_WINDOW_MS = 60_000;

/** Above this many tracked tenants, expired windows are swept on the next take. */
const PRUNE_THRESHOLD = 1_000;

export type TrialWriteDecision = 'allowed' | 'limited_first' | 'limited';

interface Window {
  start: number;
  count: number;
}

/**
 * Fixed one-minute window per tenant. `limited_first` marks the first refusal
 * of a window so the caller logs once per tenant per minute, not per request.
 */
export class TrialWriteLimiter {
  readonly #windows = new Map<string, Window>();

  constructor(
    private readonly limit: number = TRIAL_WRITES_PER_MINUTE,
    private readonly windowMs: number = TRIAL_WRITE_WINDOW_MS,
    private readonly now: () => number = Date.now,
  ) {}

  take(tenantId: string): TrialWriteDecision {
    const at = this.now();
    if (this.#windows.size > PRUNE_THRESHOLD) this.#prune(at);
    const current = this.#windows.get(tenantId);
    if (current === undefined || at - current.start >= this.windowMs) {
      this.#windows.set(tenantId, { start: at, count: 1 });
      return 'allowed';
    }
    current.count += 1;
    if (current.count <= this.limit) return 'allowed';
    return current.count === this.limit + 1 ? 'limited_first' : 'limited';
  }

  /** Seconds until the tenant's current window ends (for `Retry-After`). */
  retryAfterSeconds(tenantId: string): number {
    const current = this.#windows.get(tenantId);
    if (current === undefined) return 0;
    return Math.max(1, Math.ceil((current.start + this.windowMs - this.now()) / 1000));
  }

  /** Test-only. */
  reset(): void {
    this.#windows.clear();
  }

  #prune(at: number): void {
    for (const [tenantId, w] of this.#windows) {
      if (at - w.start >= this.windowMs) this.#windows.delete(tenantId);
    }
  }
}

/** The process-wide limiter read by `authenticate()`. */
export const trialWriteLimiter = new TrialWriteLimiter();
