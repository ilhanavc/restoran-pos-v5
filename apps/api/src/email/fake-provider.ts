import type { EmailMessage, EmailProvider, ProviderResult } from './email-provider.js';

/**
 * ADR-056 K4.5 — `EMAIL_PROVIDER=fake`: nothing leaves the process. Delivered
 * messages are kept in memory (tests, local dev). Refused in production by
 * `resolveEmailConfig`.
 */
export interface FakeEmailProvider extends EmailProvider {
  readonly delivered: readonly EmailMessage[];
}

export interface FakeEmailProviderOptions {
  /** Override the outcome (or throw) to simulate provider failures in tests. */
  readonly respond?: (message: EmailMessage, signal: AbortSignal) => Promise<ProviderResult>;
}

export function createFakeEmailProvider(options: FakeEmailProviderOptions = {}): FakeEmailProvider {
  const delivered: EmailMessage[] = [];
  let counter = 0;
  return {
    delivered,
    async deliver(message, signal) {
      if (options.respond !== undefined) {
        const result = await options.respond(message, signal);
        if (result.ok) delivered.push(message);
        return result;
      }
      delivered.push(message);
      counter += 1;
      return { ok: true, providerMessageId: `fake-${String(counter)}` };
    },
  };
}
