import { createHmac } from 'node:crypto';

/** Domains where dots in the local part are ignored by the mailbox provider. */
const DOT_INSENSITIVE_DOMAINS: ReadonlySet<string> = new Set(['gmail.com', 'googlemail.com']);

/**
 * Canonical mailbox for the per-recipient limit (K6.5), NOT for delivery: the
 * provider still gets the address as entered. Without this, `ali+1@…`, `ali+2@…`
 * or `a.l.i@gmail.com` would each get their own 10/24 h budget while landing in
 * the same inbox (security review MEDIUM-3).
 *
 * - lower-case, trimmed
 * - local part cut at the first `+` (sub-addressing; widely supported)
 * - gmail.com / googlemail.com: dots removed, domain unified to `gmail.com`
 */
export function canonicalizeAddress(address: string): string {
  const lower = address.trim().toLowerCase();
  const at = lower.lastIndexOf('@');
  if (at <= 0) return lower;
  let local = lower.slice(0, at);
  let domain = lower.slice(at + 1);
  const plus = local.indexOf('+');
  if (plus > 0) local = local.slice(0, plus);
  if (DOT_INSENSITIVE_DOMAINS.has(domain)) {
    local = local.replaceAll('.', '');
    domain = 'gmail.com';
  }
  return `${local}@${domain}`;
}

/**
 * ADR-056 K3.2 — `recipient_hmac` = HMAC-SHA256(SIGNUP_HMAC_PEPPER, 'email:' ||
 * canonical address), hex. The `email:` context prefix keeps these digests
 * distinct from ADR-055's signup fingerprints that share the same pepper, so no
 * new secret is needed. The plain address is never stored.
 *
 * Deviation from the ADR text ("küçük harf adres"): the canonical form above is a
 * superset of lower-casing, chosen so sub-addressing cannot bypass the limit.
 */
export function recipientHmac(pepper: string, address: string): string {
  return createHmac('sha256', pepper)
    .update(`email:${canonicalizeAddress(address)}`)
    .digest('hex');
}
