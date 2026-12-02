import type { Kysely } from 'kysely';
import type { DB } from '@restoran-pos/db';
import { resolveEmailConfig } from './email-config.js';
import { createKyselyEmailLedger } from './email-ledger.js';
import { createEmailSender, type EmailSender, type EmailSenderLogger } from './email-sender.js';
import { createFakeEmailProvider } from './fake-provider.js';

export interface BuildEmailSenderDeps {
  readonly env: Readonly<Record<string, string | undefined>>;
  /** APP pool (`app_tenant`) — ADR-056 K3.3. */
  readonly db: Kysely<DB>;
  readonly logger: EmailSenderLogger & { error(msg: string): void };
  readonly captureError: (err: unknown) => unknown;
}

/**
 * Startup wiring for ADR-056 PR-1. A misconfiguration is logged (and reported to
 * Sentry with a fixed message) but never stops the API (K4.5): the sender then
 * runs in `disabled` mode. Default (`EMAIL_PROVIDER` unset) is `disabled`.
 */
export function buildEmailSender(deps: BuildEmailSenderDeps): EmailSender {
  const config = resolveEmailConfig(deps.env);
  for (const problem of config.problems) {
    deps.logger.error(`[email] ${problem}`);
    deps.captureError(new Error(`[email] ${problem}`));
  }
  const provider = config.effective === 'fake' ? createFakeEmailProvider() : null;
  return createEmailSender({
    provider,
    ledger: createKyselyEmailLedger(deps.db),
    pepper: config.pepper ?? '',
    logger: deps.logger,
    captureError: deps.captureError,
  });
}
