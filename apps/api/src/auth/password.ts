import bcrypt from 'bcryptjs';

/**
 * Bcrypt cost = 12 (ADR-002). Daha düşük cost compile-time'da reddedilir.
 */
const BCRYPT_COST = 12;

/**
 * Timing-safe email enumeration defense — compared when the account is not found,
 * result discarded. Must be a valid bcrypt hash to avoid bcrypt format errors.
 */
export const DUMMY_HASH =
  '$2b$12$AAAAAAAAAAAAAAAAAAAAAAuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuu';

export async function hashPassword(plain: string): Promise<string> {
  return bcrypt.hash(plain, BCRYPT_COST);
}

export async function verifyPassword(
  plain: string,
  hash: string,
): Promise<boolean> {
  return bcrypt.compare(plain, hash);
}
