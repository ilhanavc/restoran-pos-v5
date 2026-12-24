import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Kysely } from 'kysely';
import {
  createAccountLinkTokensRepository,
  createRefreshTokensRepository,
  createUsersRepository,
  withTenant,
  type AccountLinkPurpose,
  type DB,
  type UserRow,
} from '@restoran-pos/db';
import { writeAudit } from '../audit/writeAudit.js';
import type { EmailSender } from '../email/email-sender.js';
import { hashPassword } from './password.js';

/**
 * ADR-061 — emailed single-use account links: password reset (every user with an
 * email address) and the confirmed change of an admin's own email address.
 *
 * The token names its tenant (`pr1_<32 hex tenant>_<43 base64url>`), so an
 * unauthenticated request is looked up inside ONE tenant under force-RLS. The
 * prefix only selects where to look; the right comes from the SHA-256 of the
 * whole string being stored there (ADR-042 K2). Nothing here logs an address or
 * a token.
 */

/** Owner decision S2 (reset) / ADR-061 K3.3 (email change). */
export const PASSWORD_RESET_TTL_MINUTES = 60;
export const EMAIL_CHANGE_TTL_MINUTES = 24 * 60;

const TOKEN_PREFIX: Record<AccountLinkPurpose, string> = {
  password_reset: 'pr1',
  email_change: 'ec1',
};
const TOKEN_RE = /^(pr1|ec1)_([0-9a-f]{8})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{12})_[A-Za-z0-9_-]{43}$/;

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function createToken(purpose: AccountLinkPurpose, tenantId: string): { token: string; tokenHash: string } {
  const secret = randomBytes(32).toString('base64url');
  const token = `${TOKEN_PREFIX[purpose]}_${tenantId.replaceAll('-', '').toLowerCase()}_${secret}`;
  return { token, tokenHash: sha256Hex(token) };
}

interface ActiveTenant {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
}

async function findActiveTenant(db: Kysely<DB>, tenantId: string): Promise<ActiveTenant | null> {
  const row = await db
    .selectFrom('tenants')
    .select(['id', 'name', 'slug'])
    .where('id', '=', tenantId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst();
  return row ?? null;
}

/** Shape + purpose check, then the tenant the token names. `null` = invalid link. */
async function resolveToken(
  db: Kysely<DB>,
  purpose: AccountLinkPurpose,
  token: string,
): Promise<{ tenant: ActiveTenant; tokenHash: string } | null> {
  const match = TOKEN_RE.exec(token);
  if (match === null || match[1] !== TOKEN_PREFIX[purpose]) return null;
  const tenant = await findActiveTenant(db, match.slice(2, 7).join('-'));
  return tenant === null ? null : { tenant, tokenHash: sha256Hex(token) };
}

type LinkSender = Pick<EmailSender, 'send'>;

/**
 * Stores a link that has just been accepted for sending. The order is on purpose:
 * mail first, row second. A refused mail (daily caps) must leave the previous
 * link alive, and `send()` uses its own pool client, so it must not run inside
 * our transaction. The user row is locked and compared with what the caller saw:
 * a password or address change in between voids the link instead of being
 * survived by it (K3.5).
 */
async function storeLink(
  db: Kysely<DB>,
  seen: UserRow,
  link: { purpose: AccountLinkPurpose; tokenHash: string; newEmail: string | null; ttlMinutes: number },
): Promise<boolean> {
  return withTenant(db, seen.tenant_id, async (trx) => {
    const current = await trx
      .selectFrom('users')
      .select(['email', 'password_hash', 'role'])
      .where('tenant_id', '=', seen.tenant_id)
      .where('id', '=', seen.id)
      .forUpdate()
      .executeTakeFirst();
    if (
      current === undefined ||
      current.email !== seen.email ||
      current.password_hash !== seen.password_hash ||
      current.role !== seen.role
    ) {
      return false;
    }
    await createAccountLinkTokensRepository(trx).replace({
      tenantId: seen.tenant_id,
      userId: seen.id,
      ...link,
    });
    return true;
  });
}

/**
 * K2.2 — runs AFTER the response, so neither its result nor its duration can
 * tell the caller whether the account exists. The link goes to the STORED address.
 */
export async function sendPasswordResetLink(
  deps: { db: Kysely<DB>; sender: LinkSender },
  input: { tenantId: string; email: string },
): Promise<void> {
  const tenant = await findActiveTenant(deps.db, input.tenantId);
  if (tenant === null) return;
  const { token, tokenHash } = createToken('password_reset', tenant.id);
  const user = await withTenant(deps.db, tenant.id, (trx) =>
    createUsersRepository(trx).findByEmail(tenant.id, input.email),
  );
  if (user === null || user.email === null) return;
  const status = await deps.sender.send({
    template: 'password.reset',
    to: user.email,
    vars: { tenantName: tenant.name, token },
    idempotencyKey: `password.reset:${randomUUID()}`,
    tenantId: tenant.id,
  });
  if (status !== 'queued') return;
  await storeLink(deps.db, user, {
    purpose: 'password_reset',
    tokenHash,
    newEmail: null,
    ttlMinutes: PASSWORD_RESET_TTL_MINUTES,
  });
}

/**
 * K3.3 — `users.email` stays the old address until the link is used. `user` is the
 * row whose password the caller has just verified; `stale` = it changed meanwhile.
 */
export async function sendEmailChangeLink(
  deps: { db: Kysely<DB>; sender: LinkSender },
  user: UserRow,
  newEmail: string,
): Promise<'sent' | 'not_sent' | 'stale'> {
  const tenant = await findActiveTenant(deps.db, user.tenant_id);
  if (tenant === null) throw new Error('email change: tenant of an authenticated user not found');
  const { token, tokenHash } = createToken('email_change', tenant.id);
  const status = await deps.sender.send({
    template: 'email.changeConfirm',
    to: newEmail,
    vars: { tenantName: tenant.name, token },
    idempotencyKey: `email.changeConfirm:${randomUUID()}`,
    tenantId: tenant.id,
  });
  if (status !== 'queued') return 'not_sent';
  const stored = await storeLink(deps.db, user, {
    purpose: 'email_change',
    tokenHash,
    newEmail,
    ttlMinutes: EMAIL_CHANGE_TTL_MINUTES,
  });
  return stored ? 'sent' : 'stale';
}

/** Rolls the transaction back when another request used (or voided) the link first. */
class LinkGoneError extends Error {}

async function orNullWhenGone<T>(run: () => Promise<T>): Promise<T | null> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof LinkGoneError) return null;
    throw err;
  }
}

/**
 * K2.4 — `null` = invalid link (unknown, expired, used, other purpose: one answer).
 * bcrypt runs outside the transaction and only for a link that is live, so an
 * unauthenticated caller can neither hold a pool client nor burn CPU with junk.
 * Lock order is users → account_link_tokens, the same as `PATCH /users/:id/password`.
 */
export async function completePasswordReset(
  db: Kysely<DB>,
  input: { token: string; newPassword: string },
): Promise<{ userId: string; tenantSlug: string } | null> {
  const resolved = await resolveToken(db, 'password_reset', input.token);
  if (resolved === null) return null;
  const { tenant, tokenHash } = resolved;
  const live = await withTenant(db, tenant.id, (trx) =>
    createAccountLinkTokensRepository(trx).findLive(tenant.id, 'password_reset', tokenHash),
  );
  if (live === null) return null;
  const { userId } = live;
  const passwordHash = await hashPassword(input.newPassword);

  return orNullWhenGone(() =>
    withTenant(db, tenant.id, async (trx) => {
      await createUsersRepository(trx).updatePassword(tenant.id, userId, passwordHash);
      const links = createAccountLinkTokensRepository(trx);
      if ((await links.consume(tenant.id, 'password_reset', tokenHash)) === null) throw new LinkGoneError();
      await links.deleteAllForUser(tenant.id, userId);
      await createRefreshTokensRepository(trx).deleteAllForUser(tenant.id, userId);
      await writeAudit(trx, {
        tenantId: tenant.id,
        eventType: 'user.updated',
        actorUserId: userId,
        entityType: 'user',
        entityId: userId,
        rawPayload: { target_user_id: userId, changed_fields: ['password'], via: 'email_link' },
      });
      return { userId, tenantSlug: tenant.slug };
    }),
  );
}

export interface CompletedEmailChange {
  readonly userId: string;
  readonly tenantId: string;
  readonly tenantName: string;
  readonly tenantSlug: string;
  /** Where the "your address was changed" notice goes (K3.4); `null` = there was none. */
  readonly oldEmail: string | null;
}

/** K3.4 — a taken address surfaces as `RepositoryError('unique')` → 409. */
export async function completeEmailChange(db: Kysely<DB>, token: string): Promise<CompletedEmailChange | null> {
  const resolved = await resolveToken(db, 'email_change', token);
  if (resolved === null) return null;
  const { tenant, tokenHash } = resolved;
  return orNullWhenGone(() =>
    withTenant(db, tenant.id, async (trx) => {
      const links = createAccountLinkTokensRepository(trx);
      const users = createUsersRepository(trx);
      const live = await links.findLive(tenant.id, 'email_change', tokenHash);
      if (live === null || live.newEmail === null) return null;
      const { userId, newEmail } = live;
      const before = await users.findById(tenant.id, userId);
      // Staff addresses are the admin's to change (K1): a demoted admin's link is void.
      if (before === null || before.role !== 'admin') return null;
      await users.update(tenant.id, userId, { email: newEmail });
      if ((await links.consume(tenant.id, 'email_change', tokenHash)) === null) throw new LinkGoneError();
      await links.deleteAllForUser(tenant.id, userId);
      await createRefreshTokensRepository(trx).deleteAllForUser(tenant.id, userId);
      await writeAudit(trx, {
        tenantId: tenant.id,
        eventType: 'user.updated',
        actorUserId: userId,
        entityType: 'user',
        entityId: userId,
        rawPayload: { target_user_id: userId, changed_fields: ['email'], via: 'email_link' },
      });
      return {
        userId,
        tenantId: tenant.id,
        tenantName: tenant.name,
        tenantSlug: tenant.slug,
        oldEmail: before.email,
      };
    }),
  );
}
