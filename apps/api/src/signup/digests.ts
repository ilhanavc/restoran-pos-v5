import { createHash, createHmac, randomBytes } from 'node:crypto';
import { recipientHmac } from '../email/recipient-hmac.js';

/**
 * ADR-055 K6.2 / K4.2 — the digests the signup routes hand to the DB functions.
 * Every value is 64 lower-case hex characters (the functions' own format check).
 */

/**
 * Email digest = ADR-056 `recipient_hmac` (same pepper, `email:` prefix, canonical
 * address: lower-case, `+tag` dropped, Gmail dots dropped — K5.4).
 */
export function signupEmailHmac(pepper: string, email: string): string {
  return recipientHmac(pepper, email);
}

/** IP digest = HMAC-SHA256(pepper, `ip:` || IP). The plain IP is never stored or logged. */
export function signupIpHmac(pepper: string, ip: string): string {
  return createHmac('sha256', pepper).update(`ip:${ip}`).digest('hex');
}

/** SHA-256 hex of a UTF-8 string (verification token, invite code). */
export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/**
 * K4.2: the verification link token — 32 random bytes (256 bit) from the server,
 * base64url (43 characters). Only its SHA-256 is stored; the token itself exists
 * only in the email link's `#fragment`.
 */
export function generateVerificationToken(): { token: string; tokenHash: string } {
  const token = randomBytes(32).toString('base64url');
  return { token, tokenHash: sha256Hex(token) };
}

/**
 * K9 invite code → `p_invite_hash`: SHA-256 hex of the trimmed, UPPER-CASED code.
 * Codes are Crockford base32 (case-insensitive), so a code retyped in lower case
 * must still match (PR-6 security review). The ops script that creates invites
 * (`scripts/signup-invite.ts`) stores exactly this digest.
 */
export function inviteCodeHash(code: string): string {
  return sha256Hex(code.trim().toUpperCase());
}
