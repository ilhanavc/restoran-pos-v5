import { createHash, randomBytes } from 'node:crypto';
import type { Kysely } from 'kysely';
import type { DB } from '@restoran-pos/db';

/**
 * Opaque single-purpose tokens that name their tenant:
 * `<prefix>_<32 hex tenant>_<43 base64url>` (ADR-042 K2, ADR-061 K4, ADR-062 K2).
 * An unauthenticated request can so be looked up inside ONE tenant under
 * force-RLS. The prefix only selects where to look; the right comes from the
 * SHA-256 of the whole string being stored there.
 */
export type TenantTokenPrefix =
  /** password reset link */ | 'pr1'
  /** email change link */ | 'ec1'
  /** two-step sign-in attempt */ | 'lc1'
  /** trusted device cookie */ | 'td1';

const TOKEN_RE = /^([a-z]{2}1)_([0-9a-f]{8})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{12})_[A-Za-z0-9_-]{43}$/;

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function createTenantToken(
  prefix: TenantTokenPrefix,
  tenantId: string,
): { token: string; tokenHash: string } {
  const secret = randomBytes(32).toString('base64url');
  const token = `${prefix}_${tenantId.replaceAll('-', '').toLowerCase()}_${secret}`;
  return { token, tokenHash: sha256Hex(token) };
}

/** The tenant a well-formed token of this kind names, or `null`. */
export function tenantIdOfToken(prefix: TenantTokenPrefix, token: string): string | null {
  const match = TOKEN_RE.exec(token);
  return match === null || match[1] !== prefix ? null : match.slice(2, 7).join('-');
}

export interface ActiveTenant {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
}

export async function findActiveTenant(db: Kysely<DB>, tenantId: string): Promise<ActiveTenant | null> {
  const row = await db
    .selectFrom('tenants')
    .select(['id', 'name', 'slug'])
    .where('id', '=', tenantId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst();
  return row ?? null;
}
