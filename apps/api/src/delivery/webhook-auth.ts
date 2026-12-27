import { createHash, timingSafeEqual } from 'node:crypto';
import jwt from 'jsonwebtoken';

/**
 * ADR-067 K6.2 — who is knocking. Neither secret names a restaurant and neither signs the
 * body: this alone is never enough to act on an order (K6.1).
 */
const MAX_TOKEN_LENGTH = 4096;

/** Yemeksepeti: `Authorization: Bearer <JWT>`, HS512, claim `service: middleware`. */
export function isYemeksepeti(header: string | undefined, secrets: readonly string[]): boolean {
  const token = /^Bearer ([A-Za-z0-9._-]+)$/.exec(header ?? '')?.[1];
  if (token === undefined || token.length > MAX_TOKEN_LENGTH) return false;
  return secrets.some((secret) => {
    try {
      // The algorithm is ours, never the one the token asks for. `exp`/`nbf` count when present.
      const claims = jwt.verify(token, secret, { algorithms: ['HS512'] });
      return typeof claims === 'object' && claims['service'] === 'middleware';
    } catch {
      return false;
    }
  });
}

/** Trendyol Go: a header we choose when the webhook is registered. */
export const TRENDYOL_GO_SECRET_HEADER = 'x-webhook-secret';

const digest = (value: string): Buffer => createHash('sha256').update(value, 'utf8').digest();

export function isTrendyolGo(header: string | undefined, secrets: readonly string[]): boolean {
  if (header === undefined || header === '') return false;
  const given = digest(header);
  // Every secret is compared, so the time does not tell which one was close.
  return secrets.map((secret) => timingSafeEqual(given, digest(secret))).includes(true);
}
