import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * ADR-065 K1.4 — AES-256-GCM for the authenticator secret. What the box is for is
 * authenticated with it (AAD), so a box opens only in the place it was made for:
 *   · during set-up: this account AND this link (the browser holds it, no row does);
 *   · at rest (`platform_operators.totp_secret_enc`): this account.
 */
export type SealPurpose =
  | { readonly use: 'setup'; readonly operatorId: string; readonly tokenHash: string }
  | { readonly use: 'rest'; readonly operatorId: string }
  /** ADR-067 K11: the API key of one restaurant at one platform; opens in that row only. */
  | { readonly use: 'delivery'; readonly platform: string; readonly tenantId: string; readonly connectionId: string };

const VERSION = 'v1';
const IV_BYTES = 12;
const TAG_BYTES = 16;

function aad(purpose: SealPurpose): Buffer {
  if (purpose.use === 'delivery') {
    return Buffer.from(['delivery-credentials', VERSION, purpose.platform, purpose.tenantId, purpose.connectionId].join('|'), 'utf8');
  }
  const parts = ['platform-totp', VERSION, purpose.use, purpose.operatorId];
  if (purpose.use === 'setup') parts.push(purpose.tokenHash);
  return Buffer.from(parts.join('|'), 'utf8');
}

export function sealSecret(key: Buffer, secret: Buffer, purpose: SealPurpose): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad(purpose));
  const body = Buffer.concat([cipher.update(secret), cipher.final()]);
  return [VERSION, ...[iv, body, cipher.getAuthTag()].map((part) => part.toString('base64url'))].join('.');
}

/** null = not made with this key for this purpose (or not a box at all). */
export function openSecret(key: Buffer, sealed: string, purpose: SealPurpose): Buffer | null {
  const [version, ivText, bodyText, tagText, ...rest] = sealed.split('.');
  if (version !== VERSION || ivText === undefined || bodyText === undefined || tagText === undefined || rest.length > 0) {
    return null;
  }
  const iv = Buffer.from(ivText, 'base64url');
  const tag = Buffer.from(tagText, 'base64url');
  // Node accepts shorter tags, which are easier to forge.
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) return null;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(aad(purpose));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(Buffer.from(bodyText, 'base64url')), decipher.final()]);
  } catch {
    return null;
  }
}
