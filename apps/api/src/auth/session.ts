import type { Request, Response } from 'express';
import type { Kysely } from 'kysely';
import type { DB, UserRow } from '@restoran-pos/db';
import type { LoginResponse, UserPublic, UserRole } from '@restoran-pos/shared-types';
import { setRefreshCookie } from './cookie.js';
import { signAccessToken } from './jwt.js';
import { issueRefreshToken } from './refresh.js';

export const ACCESS_TTL_SECONDS = 30 * 60;

/** UserRow → UserPublic projection. password_hash gibi hassas alanlar düşürülür. */
export function toUserPublic(row: UserRow): UserPublic {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    email: row.email,
    role: row.role as UserRole,
    name: row.username,
    createdAt: row.created_at.toISOString(),
    twoStepEnabled: row.two_step_enabled_at !== null,
  };
}

/** The one place a sign-in becomes a session: after the password, or after the emailed code. */
export async function startSession(
  deps: { db: Kysely<DB>; accessSecret: string },
  req: Request,
  res: Response,
  user: UserRow,
): Promise<LoginResponse> {
  const ip = req.ip;
  const ua = req.header('user-agent');
  const plain = await issueRefreshToken({
    db: deps.db,
    userId: user.id,
    tenantId: user.tenant_id,
    ...(ua !== undefined && { userAgent: ua }),
    ...(ip !== undefined && { ipAddress: ip }),
  });
  setRefreshCookie(res, plain);

  const accessToken = signAccessToken(
    { sub: user.id, tenant_id: user.tenant_id, role: user.role },
    deps.accessSecret,
  );

  // Mobil (RN) cookie-jar tutmaz → refresh'i body'den alır. `X-Client:
  // mobile` header'ı bu akışı gate'ler. Web bu header'ı göndermez →
  // refresh yalnız HttpOnly cookie'de kalır (XSS'e kapalı, davranış birebir).
  // Gate login'de yeterli: saldırgan email+şifre olmadan login olamaz.
  const wantsBodyRefresh = req.header('X-Client') === 'mobile';
  return {
    accessToken,
    expiresIn: ACCESS_TTL_SECONDS,
    user: toUserPublic(user),
    ...(wantsBodyRefresh && { refreshToken: plain }),
  };
}
