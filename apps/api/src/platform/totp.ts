import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * ADR-065 K1.4 — TOTP (RFC 6238 over RFC 4226): SHA-1, 30 seconds, 6 digits, the
 * only combination every authenticator app supports.
 */
const STEP_SECONDS = 30;
const DIGITS = 6;
/** One step before and after: clocks differ, and typing takes time. */
const WINDOW = [0, -1, 1] as const;
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const ISSUER = 'Restoran POS Yönetim';

/** 160 bits, the length RFC 4226 recommends for SHA-1. */
export function generateTotpSecret(): Buffer {
  return randomBytes(20);
}

export function totpStep(now: Date): number {
  return Math.floor(now.getTime() / 1000 / STEP_SECONDS);
}

/** RFC 4226 §5.3. */
export function hotp(secret: Buffer, counter: number, digits: number = DIGITS): string {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac('sha1', secret).update(message).digest();
  const offset = (mac[mac.length - 1] ?? 0) & 0x0f;
  const value = (mac.readUInt32BE(offset) & 0x7fffffff) % 10 ** digits;
  return String(value).padStart(digits, '0');
}

/** The step the code belongs to, or null. The caller must burn the step (K1.4). */
export function matchTotp(secret: Buffer, code: string, now: Date): number | null {
  const given = Buffer.from(code, 'utf8');
  let matched: number | null = null;
  for (const offset of WINDOW) {
    const step = totpStep(now) + offset;
    const expected = Buffer.from(hotp(secret, step), 'utf8');
    if (given.length === expected.length && timingSafeEqual(given, expected)) matched ??= step;
  }
  return matched;
}

/** RFC 4648 base32 without padding, as authenticator apps expect it. */
export function base32(data: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of data) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    value &= (1 << bits) - 1;
  }
  return bits > 0 ? out + BASE32[(value << (5 - bits)) & 31] : out;
}

/** QR content. The label is the short handle, not the e-mail address. */
export function otpauthUri(secret: Buffer, handle: string): string {
  const issuer = encodeURIComponent(ISSUER);
  return (
    `otpauth://totp/${issuer}:${encodeURIComponent(handle)}?secret=${base32(secret)}` +
    `&issuer=${issuer}&algorithm=SHA1&digits=${DIGITS}&period=${STEP_SECONDS}`
  );
}
