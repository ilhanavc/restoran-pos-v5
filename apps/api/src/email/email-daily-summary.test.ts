import { Writable } from 'node:stream';
import pino from 'pino';
import { describe, expect, it } from 'vitest';
import { logEmailDailySummary, type EmailSummaryLogger } from './email-daily-summary.js';
import type { LedgerSummaryRow } from './email-ledger.js';

/** ADR-056 K8.3 — the daily summary line: per-template counts, nothing else. */

function capture(): { logger: EmailSummaryLogger; lines: Array<Record<string, unknown>> } {
  const lines: Array<Record<string, unknown>> = [];
  const logger = pino(
    { level: 'trace' },
    new Writable({
      write(chunk: Buffer, _encoding, callback) {
        lines.push(JSON.parse(chunk.toString('utf8')) as Record<string, unknown>);
        callback();
      },
    }),
  );
  return { logger, lines };
}

describe('logEmailDailySummary (ADR-056 K8.3)', () => {
  it('one line with sent/failed/dropped/queued per template over the last 24 h', async () => {
    const { logger, lines } = capture();
    const asked: Date[] = [];
    const rows: LedgerSummaryRow[] = [
      { template: 'signup.verify', status: 'sent', count: 7 },
      { template: 'signup.verify', status: 'dropped', count: 1 },
      { template: 'subscription.locked', status: 'failed', count: 2 },
    ];
    await logEmailDailySummary({
      ledger: {
        summarizeSince: (since) => {
          asked.push(since);
          return Promise.resolve(rows);
        },
      },
      logger,
      captureError: () => undefined,
      now: () => Date.UTC(2026, 11, 2, 5, 0, 0),
    });
    expect(asked).toEqual([new Date(Date.UTC(2026, 11, 1, 5, 0, 0))]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      msg: 'email.daily_summary',
      windowHours: 24,
      templates: {
        'signup.verify': { queued: 0, sent: 7, failed: 0, dropped: 1 },
        'subscription.locked': { queued: 0, sent: 0, failed: 2, dropped: 0 },
      },
    });
    const extra = Object.keys(lines[0] ?? {}).filter(
      (k) => !['level', 'time', 'pid', 'hostname', 'msg', 'templates', 'windowHours'].includes(k),
    );
    expect(extra).toEqual([]);
  });

  it('a failing query → error line + fixed Sentry message, never throws, no driver text', async () => {
    const { logger, lines } = capture();
    const alarms: string[] = [];
    await logEmailDailySummary({
      ledger: { summarizeSince: () => Promise.reject(new Error('connection to ayse@example.test lost')) },
      logger,
      captureError: (err) => alarms.push(err instanceof Error ? err.message : String(err)),
    });
    expect(alarms).toEqual(['E-posta günlük özeti üretilemedi (ADR-056 K8.3)']);
    expect(JSON.stringify(lines)).not.toContain('ayse@example.test');
  });
});
