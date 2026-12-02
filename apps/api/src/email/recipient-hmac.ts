import { createHmac } from 'node:crypto';

/**
 * ADR-056 K3.2 — `recipient_hmac` = HMAC-SHA256(SIGNUP_HMAC_PEPPER, 'email:' ||
 * lower-case address), hex. The `email:` context prefix keeps these digests
 * distinct from ADR-055's signup fingerprints that share the same pepper, so no
 * new secret is needed. The plain address is never stored.
 */
export function recipientHmac(pepper: string, address: string): string {
  return createHmac('sha256', pepper)
    .update(`email:${address.trim().toLowerCase()}`)
    .digest('hex');
}
