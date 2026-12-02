import cron, { type ScheduledTask } from 'node-cron';
import type { EmailDeliveryStatus, EmailTemplate } from '@restoran-pos/shared-types';
import type { EmailLedger } from './email-ledger.js';

/**
 * ADR-056 K8.3 — one summary log line per day: per template, how many messages
 * were sent / failed / dropped (and still queued) in the last 24 h. Counts only —
 * no recipient, key or provider data (K6.4). Read from the ledger (not in-memory
 * counters) so a restart during the day does not distort it.
 */

type StatusCounts = Record<EmailDeliveryStatus, number>;
export type EmailDailySummary = Partial<Record<EmailTemplate, StatusCounts>>;

export interface EmailSummaryLogger {
  info(fields: { readonly templates: EmailDailySummary; readonly windowHours: number }, msg: string): void;
  error(fields: { readonly status: string }, msg: string): void;
}

export interface EmailDailySummaryDeps {
  readonly ledger: Pick<EmailLedger, 'summarizeSince'>;
  readonly logger: EmailSummaryLogger;
  readonly captureError: (err: unknown) => unknown;
  readonly now?: () => number;
}

const WINDOW_HOURS = 24;
/** 08:00 Istanbul, before the 09:00 retention watchdog; the window is the previous 24 h. */
const SCHEDULE_EXPR = '0 0 8 * * *';
const TIMEZONE = 'Europe/Istanbul';

export async function logEmailDailySummary(deps: EmailDailySummaryDeps): Promise<void> {
  const now = deps.now ?? Date.now;
  try {
    const rows = await deps.ledger.summarizeSince(new Date(now() - WINDOW_HOURS * 60 * 60 * 1000));
    const templates: EmailDailySummary = {};
    for (const row of rows) {
      const counts = templates[row.template] ?? { queued: 0, sent: 0, failed: 0, dropped: 0 };
      counts[row.status] += row.count;
      templates[row.template] = counts;
    }
    deps.logger.info({ templates, windowHours: WINDOW_HOURS }, 'email.daily_summary');
  } catch {
    // The error object may quote SQL/driver text; only a fixed message is kept.
    deps.logger.error({ status: 'summary_failed' }, 'email.daily_summary_failed');
    deps.captureError(new Error('E-posta günlük özeti üretilemedi (ADR-056 K8.3)'));
  }
}

export function startEmailDailySummary(deps: EmailDailySummaryDeps): ScheduledTask {
  return cron.schedule(SCHEDULE_EXPR, () => void logEmailDailySummary(deps), { timezone: TIMEZONE });
}
