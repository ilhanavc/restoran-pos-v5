import { randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Kysely, Transaction } from 'kysely';
import {
  createTwoStepRepository,
  withTenant,
  type DB,
  type LoginChallengePurpose,
  type UserRow,
} from '@restoran-pos/db';
import type { EmailSender } from '../email/email-sender.js';
import { createTenantToken, findActiveTenant, sha256Hex, tenantIdOfToken } from './tenant-token.js';

/**
 * ADR-062 — optional two-step sign-in: a 6-digit code mailed to the user, bound to
 * an opaque challenge only the client holds. Codes, challenges and addresses are
 * never logged.
 */

/** K6 — codes mailed per user (rows in `login_challenges`, so a restart resets nothing). */
export const LOGIN_CODES_PER_HOUR = 5;
export const LOGIN_CODES_PER_DAY = 15;

export interface TwoStepDeps {
  readonly db: Kysely<DB>;
  readonly sender: Pick<EmailSender, 'send'>;
}

export type SendCodeResult = 'sent' | 'limited' | 'not_sent';

/** The code alone would be guessable from its digest; the challenge makes it 256 bits. */
function codeHashOf(challenge: string, code: string): string {
  return sha256Hex(`${challenge}:${code}`);
}

function newCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, '0');
}

/**
 * Lock order is users → login_challenges / trusted_devices everywhere (no deadlock
 * with a password change). `NO KEY`: orders and payments that reference the user
 * must not wait for it.
 */
async function lockUser(
  trx: Transaction<DB>,
  tenantId: string,
  userId: string,
): Promise<Pick<UserRow, 'email' | 'password_hash' | 'role'> | undefined> {
  return trx
    .selectFrom('users')
    .select(['email', 'password_hash', 'role'])
    .where('tenant_id', '=', tenantId)
    .where('id', '=', userId)
    .forNoKeyUpdate()
    .executeTakeFirst();
}

/** Call it under `lockUser`: the lock serialises parallel requests, so the count cannot be overtaken. */
async function mayMailAnotherCode(trx: Transaction<DB>, tenantId: string, userId: string): Promise<boolean> {
  const sent = await createTwoStepRepository(trx).countSent(tenantId, userId);
  return sent.lastHour < LOGIN_CODES_PER_HOUR && sent.lastDay < LOGIN_CODES_PER_DAY;
}

async function mailCode(
  deps: TwoStepDeps,
  tenant: { id: string; name: string },
  to: string,
  code: string,
): Promise<SendCodeResult> {
  const status = await deps.sender.send({
    template: 'login.code',
    to,
    vars: { tenantName: tenant.name, code },
    idempotencyKey: `login.code:${randomUUID()}`,
    tenantId: tenant.id,
  });
  if (status === 'queued') return 'sent';
  return status === 'rate_limited' ? 'limited' : 'not_sent';
}

/**
 * Creates a challenge for `user` (the row whose password the caller has just checked)
 * and mails its code. No code mailed → no challenge (K3). `stale` = password, address
 * or role changed meanwhile: the code must not go to what is now the old mailbox.
 */
export async function startChallenge(
  deps: TwoStepDeps,
  user: UserRow,
  purpose: LoginChallengePurpose,
): Promise<{ challenge: string } | Exclude<SendCodeResult, 'sent'> | 'stale'> {
  const tenant = await findActiveTenant(deps.db, user.tenant_id);
  if (tenant === null || user.email === null) return 'not_sent';
  const { token: challenge, tokenHash: challengeHash } = createTenantToken('lc1', tenant.id);
  const code = newCode();
  const key = { tenantId: tenant.id, purpose, challengeHash };

  const stored = await withTenant(deps.db, tenant.id, async (trx) => {
    const current = await lockUser(trx, tenant.id, user.id);
    if (
      current === undefined ||
      current.email !== user.email ||
      current.password_hash !== user.password_hash ||
      current.role !== user.role
    ) {
      return 'stale' as const;
    }
    if (!(await mayMailAnotherCode(trx, tenant.id, user.id))) return 'limited' as const;
    await createTwoStepRepository(trx).createChallenge({
      ...key,
      userId: user.id,
      codeHash: codeHashOf(challenge, code),
    });
    return 'stored' as const;
  });
  if (stored !== 'stored') return stored;

  const mailed = await mailCode(deps, tenant, user.email, code);
  if (mailed === 'sent') return { challenge };
  await withTenant(deps.db, tenant.id, (trx) => createTwoStepRepository(trx).deleteChallenge(key));
  return mailed;
}

/** K2.3 — a new code for the same attempt; the previous one stops working. */
export async function resendCode(
  deps: TwoStepDeps,
  purpose: LoginChallengePurpose,
  challenge: string,
): Promise<SendCodeResult | 'expired'> {
  const tenantId = tenantIdOfToken('lc1', challenge);
  const tenant = tenantId === null ? null : await findActiveTenant(deps.db, tenantId);
  if (tenant === null) return 'expired';
  const key = { tenantId: tenant.id, purpose, challengeHash: sha256Hex(challenge) };
  const code = newCode();

  const outcome = await withTenant(deps.db, tenant.id, async (trx) => {
    const repo = createTwoStepRepository(trx);
    const found = await repo.findResendable(key);
    if (found === null) return 'expired' as const;
    const user = await lockUser(trx, tenant.id, found.userId);
    if (!(await mayMailAnotherCode(trx, tenant.id, found.userId))) return 'limited' as const;
    if (!(await repo.replaceCode(key, codeHashOf(challenge, code)))) return 'expired' as const;
    return user?.email == null ? ('expired' as const) : { email: user.email };
  });
  if (typeof outcome === 'string') return outcome;
  return mailCode(deps, tenant, outcome.email, code);
}

/**
 * Checks a code. The try is booked in its own transaction, so it counts even when
 * everything after it fails. `onAccepted` runs in ONE transaction with the
 * single-use mark; returning `null` from it (user gone) reads as expired.
 */
export async function acceptCode<T>(
  db: Kysely<DB>,
  purpose: LoginChallengePurpose,
  input: { challenge: string; code: string },
  onAccepted: (trx: Transaction<DB>, tenantId: string, userId: string) => Promise<T | null>,
): Promise<{ accepted: T } | 'wrong' | 'expired'> {
  const tenantId = tenantIdOfToken('lc1', input.challenge);
  if (tenantId === null || (await findActiveTenant(db, tenantId)) === null) return 'expired';
  const attempt = await withTenant(db, tenantId, (trx) =>
    createTwoStepRepository(trx).takeAttempt({
      tenantId,
      purpose,
      challengeHash: sha256Hex(input.challenge),
    }),
  );
  if (attempt === null) return 'expired';
  const given = codeHashOf(input.challenge, input.code);
  if (!timingSafeEqual(Buffer.from(given, 'hex'), Buffer.from(attempt.codeHash, 'hex'))) return 'wrong';

  const accepted = await withTenant(db, tenantId, async (trx) => {
    await lockUser(trx, tenantId, attempt.userId);
    if (!(await createTwoStepRepository(trx).consume(tenantId, attempt.id))) return null;
    return onAccepted(trx, tenantId, attempt.userId);
  });
  return accepted === null ? 'expired' : { accepted };
}

/** K2.5 — stores a new trusted device; the returned token goes into the cookie only. */
export async function trustThisDevice(
  trx: Transaction<DB>,
  tenantId: string,
  userId: string,
): Promise<string> {
  const { token, tokenHash } = createTenantToken('td1', tenantId);
  await createTwoStepRepository(trx).trustDevice({ tenantId, userId, tokenHash });
  return token;
}

export async function isDeviceTrusted(db: Kysely<DB>, user: UserRow, token: string | undefined): Promise<boolean> {
  if (token === undefined || tenantIdOfToken('td1', token) !== user.tenant_id) return false;
  return withTenant(db, user.tenant_id, (trx) =>
    createTwoStepRepository(trx).isTrustedDevice({
      tenantId: user.tenant_id,
      userId: user.id,
      tokenHash: sha256Hex(token),
    }),
  );
}

/**
 * K2.5 — after a password, address or role change nothing proven earlier counts:
 * trusted devices are forgotten and codes on their way stop working. The user's own
 * send count restarts with it: an owner who has just locked a thief out by changing
 * the password must get a code (the ledger's caps still hold).
 */
export async function voidSignInProofs(trx: Transaction<DB>, tenantId: string, userId: string): Promise<void> {
  const repo = createTwoStepRepository(trx);
  await repo.forgetDevices(tenantId, userId);
  await repo.deleteChallenges(tenantId, userId);
}

/** K1 / K3 — switch off, with everything that belongs to it. */
export async function switchTwoStepOff(trx: Transaction<DB>, tenantId: string, userId: string): Promise<void> {
  await createTwoStepRepository(trx).setEnabled(tenantId, userId, false);
  await voidSignInProofs(trx, tenantId, userId);
}
