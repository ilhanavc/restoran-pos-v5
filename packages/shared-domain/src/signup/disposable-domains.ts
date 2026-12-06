import { DISPOSABLE_EMAIL_DOMAINS_SOURCE } from './disposable-domains.data.js';

/**
 * ADR-055 K5.3 — disposable email domain check (domain AND sub-domain match).
 *
 * The list is vendored (`disposable-domains.data.ts`, CC0); there is no MX/DNS
 * lookup — the verification link already proves deliverability. A refusal is
 * stated openly to the user (K1.4: it says something about a service, not about
 * a person), so this check may run before the identical-response branches.
 */
const DISPOSABLE_DOMAINS: ReadonlySet<string> = new Set(
  DISPOSABLE_EMAIL_DOMAINS_SOURCE.split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0),
);

/** Number of vendored domains (tests pin that the list actually loaded). */
export const DISPOSABLE_DOMAIN_COUNT = DISPOSABLE_DOMAINS.size;

/**
 * `true` when the address's domain, or any parent domain of it, is on the list
 * (`x@mailinator.com` and `x@eu.mailinator.com` both match; `x@notmailinator.com`
 * matches only because that exact domain is listed). Case-insensitive; a value
 * without `@` or with an empty domain is `false` (the schema refuses it anyway).
 */
export function isDisposableEmailDomain(email: string): boolean {
  const at = email.lastIndexOf('@');
  if (at < 0) return false;
  const domain = email
    .slice(at + 1)
    .trim()
    .toLowerCase()
    .replace(/\.$/, '');
  if (domain.length === 0) return false;
  const labels = domain.split('.');
  // Stop before the bare TLD: no entry is a single label.
  for (let i = 0; i < labels.length - 1; i += 1) {
    if (DISPOSABLE_DOMAINS.has(labels.slice(i).join('.'))) return true;
  }
  return false;
}
