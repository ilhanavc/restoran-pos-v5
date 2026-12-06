import type { Kysely } from 'kysely';
import type { DB } from '@restoran-pos/db';
import { createBrevoProvider } from './brevo-provider.js';
import { resolveEmailConfig, type EmailConfig } from './email-config.js';
import { createKyselyEmailLedger } from './email-ledger.js';
import type { EmailProvider } from './email-provider.js';
import { createEmailRenderer, resolveEmailWebOrigin } from './email-renderer.js';
import { createEmailSender, type EmailSender, type EmailSenderLogger } from './email-sender.js';
import { createFakeEmailProvider } from './fake-provider.js';

export interface BuildEmailSenderDeps {
  readonly env: Readonly<Record<string, string | undefined>>;
  /** APP pool (`app_tenant`) — ADR-056 K3.3. */
  readonly db: Kysely<DB>;
  readonly logger: EmailSenderLogger & { error(msg: string): void };
  readonly captureError: (err: unknown) => unknown;
  /** Tests only: a local fake Brevo server. */
  readonly brevoBaseUrl?: string;
}

const SIGNUP_WITHOUT_EMAIL_PROBLEM =
  'SIGNUP_ENABLED=1 ama e-posta göndericisi kapalı — kayıt uçları 404 davranır (ADR-056 K4.5, ADR-055 K9)';

/**
 * Startup wiring. A misconfiguration is logged (and reported to Sentry with a
 * fixed message) but never stops the API (K4.5): the sender then runs in
 * `disabled` mode. Default (`EMAIL_PROVIDER` unset) is `disabled`.
 */
export function buildEmailSender(deps: BuildEmailSenderDeps): EmailSender {
  const config = resolveEmailConfig(deps.env);
  const problems = [...config.problems];
  const provider = buildProvider(config, deps, problems);
  const sender = createEmailSender({
    provider,
    ledger: createKyselyEmailLedger(deps.db),
    pepper: config.pepper ?? '',
    logger: deps.logger,
    captureError: deps.captureError,
  });
  // K8.3 alarm: the configuration cannot change at runtime, so checking once at
  // startup covers "signup open while the sender is disabled".
  if (deps.env['SIGNUP_ENABLED'] === '1' && !isEmailSendingAvailable(sender)) {
    problems.push(SIGNUP_WITHOUT_EMAIL_PROBLEM);
  }
  for (const problem of problems) {
    deps.logger.error(`[email] ${problem}`);
    deps.captureError(new Error(`[email] ${problem}`));
  }
  return sender;
}

/**
 * ADR-056 K4.5 / ADR-055 K9 — the signup routes (ADR-055 PR-2) must behave as 404
 * whenever this is `false`, even with `SIGNUP_ENABLED=1`: a signup that cannot
 * send its verification link must not be reachable. Read on every request: the
 * ADR-055 Amd 2-1 breaker turns it off at runtime after a `provider_auth` answer.
 */
export function isEmailSendingAvailable(sender: Pick<EmailSender, 'isEnabled'>): boolean {
  return sender.isEnabled;
}

function buildProvider(config: EmailConfig, deps: BuildEmailSenderDeps, problems: string[]): EmailProvider | null {
  if (config.effective === 'fake') return createFakeEmailProvider();
  if (config.effective !== 'brevo' || config.brevo === null) return null;
  // K4.2: links come from WEB_ORIGIN only; without a valid one nothing is sent.
  const webOrigin = resolveEmailWebOrigin(deps.env);
  if (!webOrigin.ok) {
    problems.push(webOrigin.problem);
    return null;
  }
  return createBrevoProvider({
    ...config.brevo,
    render: createEmailRenderer({ webOrigin: webOrigin.origin }),
    ...(deps.brevoBaseUrl !== undefined ? { baseUrl: deps.brevoBaseUrl } : {}),
  });
}
