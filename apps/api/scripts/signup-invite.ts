/**
 * ADR-055 K9 / K5.2 (PR-6) — the ONLY way an invite enters `signup_invites`
 * (mig 079) for the invite-only pilot (`SIGNUP_MODE=invite`).
 *
 * Modes:
 *   create [--days N] [--note <kısa not>] [--dry-run]
 *       Generates a single-use invite code (100 bits of randomness), stores ONLY
 *       its SHA-256 (`inviteCodeHash`, the same function the signup route uses)
 *       and prints the code ONCE plus the `/kayit?davet=<kod>` link built from
 *       WEB_ORIGIN. `--days` 1–30, default 7. `--note` is NOT stored (the table
 *       has no such column — K2 data minimisation); it is echoed on the output
 *       line so the operator can file the code under their own label.
 *   list
 *       Read-only: hash prefix, created, expires, state, used tenant id.
 *       Codes are never shown — the DB does not have them.
 *   revoke <hash-prefix> [--dry-run]
 *       Deletes ONE unused invite whose hash starts with the prefix (≥ 8 hex).
 *       A used invite is refused (the business is already open; revoking the
 *       code changes nothing), an ambiguous prefix is refused.
 * `--dry-run` really runs the write and rolls it back; no code is printed.
 *
 * Connects ONLY via MIGRATOR_DATABASE_URL and requires `migrator`; a superuser
 * is tolerated only with NODE_ENV=development|test (same rule as
 * legal-publish). Unknown, misspelt or repeated flags are refused.
 *
 * Usage (from apps/api) — production runbook: docs/ops/deploy.md §16.
 */
import { randomBytes } from 'node:crypto';
import process from 'node:process';
import { sql, type Kysely } from 'kysely';
import { createPool, createKysely, type DB } from '@restoran-pos/db';
import { SignupInviteCodeSchema } from '@restoran-pos/shared-types';
import { inviteCodeHash } from '../src/signup/digests.js';
import { resolveEmailWebOrigin } from '../src/email/email-renderer.js';
import { BootstrapRefusedError, resolveMigratorConnectionString } from './bootstrap-prod.js';

const MODES = ['create', 'list', 'revoke'] as const;
type Mode = (typeof MODES)[number];

export const DEFAULT_INVITE_DAYS = 7;
const MIN_INVITE_DAYS = 1;
const MAX_INVITE_DAYS = 30;
const MIN_PREFIX_LENGTH = 8;
const LIST_PREFIX_LENGTH = 12;
const PREFIX_RE = /^[0-9a-f]+$/;
const DAYS_RE = /^\d{1,2}$/;
/**
 * Short label only (≤ 40 letters/digits/space/`._-`). No `@` → no e-mail address;
 * a phone number written with spaces/dashes still fits the charset, so 7 or more
 * digits in total are refused separately (NOTE_MAX_DIGITS).
 */
const NOTE_RE = /^[\p{L}\p{N} ._-]{1,40}$/u;
const NOTE_MAX_DIGITS = 6;

/**
 * Crockford base32 (no I, L, O, U): unambiguous when read aloud or retyped, and
 * case-insensitive — `inviteCodeHash` upper-cases before hashing, so a code
 * retyped in lower case still matches the stored digest.
 * 32 symbols → every random byte masked to 5 bits is uniform (256 % 32 = 0).
 */
const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const CODE_GROUPS = 4;
const CODE_GROUP_LENGTH = 5;
/** 20 symbols × 5 bits = 100 bits ≥ the K5.2 floor of 80. */
export const INVITE_CODE_BITS = CODE_GROUPS * CODE_GROUP_LENGTH * 5;

export type SignupInviteCommand =
  | { mode: 'create'; days: number; note: string | null; dryRun: boolean }
  | { mode: 'list' }
  | { mode: 'revoke'; hashPrefix: string; dryRun: boolean };

type Db = Kysely<DB>;

/** Operator-facing refusal: printed without a stack, exit code 1. */
export class SignupInviteRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SignupInviteRefusedError';
  }
}

function refuse(message: string): never {
  throw new SignupInviteRefusedError(message);
}

/** Value flags per mode; `revoke` also takes one positional argument (the prefix). */
const VALUE_FLAGS: Record<Mode, readonly string[]> = {
  create: ['--days', '--note'],
  list: [],
  revoke: [],
};
const DRY_RUN_MODES: readonly Mode[] = ['create', 'revoke'];

/** A typo'd `--dry-run` must never turn into a real write. */
function assertKnownFlags(mode: Mode, argv: readonly string[]): string[] {
  const allowed = VALUE_FLAGS[mode];
  const seen = new Set<string>();
  const positionals: string[] = [];
  for (let i = 1; i < argv.length; i += 1) {
    const token = argv[i] ?? '';
    if (token === '--dry-run' && DRY_RUN_MODES.includes(mode)) {
      if (seen.has(token)) refuse('--dry-run iki kez verilmiş.');
      seen.add(token);
      continue;
    }
    if (allowed.includes(token)) {
      if (seen.has(token)) refuse(`${token} iki kez verilmiş.`);
      seen.add(token);
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) refuse(`${token} bir değer bekliyor.`);
      i += 1;
      continue;
    }
    if (mode === 'revoke' && !token.startsWith('-') && positionals.length === 0) {
      positionals.push(token);
      continue;
    }
    const valid = [...allowed, ...(DRY_RUN_MODES.includes(mode) ? ['--dry-run'] : [])];
    refuse(
      `Tanınmayan argüman "${token}" (${mode} için geçerli: ${valid.length > 0 ? valid.join(' ') : 'bayrak yok'}) — hiçbir şey yapılmadı.`,
    );
  }
  return positionals;
}

function flagValue(argv: readonly string[], flag: string): string | undefined {
  const i = argv.indexOf(flag);
  return i === -1 ? undefined : argv[i + 1];
}

function parseDays(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_INVITE_DAYS;
  const days = DAYS_RE.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isInteger(days) || days < MIN_INVITE_DAYS || days > MAX_INVITE_DAYS) {
    refuse(`--days ${String(MIN_INVITE_DAYS)}-${String(MAX_INVITE_DAYS)} arası tam sayı olmalı (varsayılan ${String(DEFAULT_INVITE_DAYS)}).`);
  }
  return days;
}

export function parseSignupInviteArgs(argv: readonly string[]): SignupInviteCommand {
  const mode = argv[0];
  if (mode === undefined || !(MODES as readonly string[]).includes(mode)) {
    refuse(`Kip şunlardan biri olmalı: ${MODES.join(' | ')}.`);
  }
  const m = mode as Mode;
  const positionals = assertKnownFlags(m, argv);
  const dryRun = argv.includes('--dry-run');
  if (m === 'list') return { mode: 'list' };
  if (m === 'revoke') {
    const prefix = positionals[0]?.toLowerCase();
    if (prefix === undefined) refuse('revoke bir özet öneki bekliyor (list çıktısındaki "hash" sütunu).');
    if (!PREFIX_RE.test(prefix) || prefix.length < MIN_PREFIX_LENGTH || prefix.length > 64) {
      refuse(`Özet öneki ${String(MIN_PREFIX_LENGTH)}-64 onaltılık karakter olmalı (0-9, a-f).`);
    }
    return { mode: 'revoke', hashPrefix: prefix, dryRun };
  }
  const note = flagValue(argv, '--note') ?? null;
  if (note !== null && (!NOTE_RE.test(note) || (note.match(/\p{N}/gu)?.length ?? 0) > NOTE_MAX_DIGITS)) {
    refuse('--note en çok 40 karakterlik kısa etiket olmalı (harf, rakam, boşluk, . _ -) — e-posta/telefon yazılmaz.');
  }
  return { mode: 'create', days: parseDays(flagValue(argv, '--days')), note, dryRun };
}

/**
 * K5.2: a fresh invite code — 4 groups of 5 Crockford base32 symbols
 * (`XXXXX-XXXXX-XXXXX-XXXXX`, 100 bits). `random` is injectable for tests.
 */
export function generateInviteCode(random: (size: number) => Buffer = randomBytes): string {
  const bytes = random(CODE_GROUPS * CODE_GROUP_LENGTH);
  const symbols = Array.from(bytes, (b) => CODE_ALPHABET[b & 31] ?? '');
  const groups: string[] = [];
  for (let g = 0; g < CODE_GROUPS; g += 1) {
    groups.push(symbols.slice(g * CODE_GROUP_LENGTH, (g + 1) * CODE_GROUP_LENGTH).join(''));
  }
  const code = groups.join('-');
  // The signup route parses the code with this schema; a generated code must pass it unchanged.
  if (SignupInviteCodeSchema.safeParse(code).data !== code) throw new Error('generated invite code fails the schema');
  return code;
}

/** The link handed to the invitee; origin comes from WEB_ORIGIN only (ADR-056 K4.2). */
export function buildInviteLink(webOrigin: string, code: string): string {
  return `${webOrigin}/kayit?davet=${encodeURIComponent(code)}`;
}

/**
 * `signup_invites` is owned by `migrator` (mig 079, PR-1 note: only the ops
 * script writes it). The table has no RLS, so BYPASSRLS is NOT required (the
 * bootstrap guard demanded it; CI's migrator lacks it). The only accepted
 * identity is `migrator`; every other role — `app_tenant`, `cron_purger`, a
 * production superuser — is refused. A superuser passes only in dev/test.
 */
export async function assertInviteOwnerRole(db: Db): Promise<void> {
  const result = await sql<{ role: string; rolsuper: boolean }>`
    select current_user::text as role, r.rolsuper
      from pg_roles r
     where r.rolname = current_user
  `.execute(db);
  const row = result.rows[0];
  if (row?.role === 'migrator') return;
  // Fail closed: an unset NODE_ENV (api.env not loaded) counts as production.
  const nodeEnv = process.env['NODE_ENV'];
  if (row?.rolsuper === true && (nodeEnv === 'development' || nodeEnv === 'test')) return;
  refuse(
    `bağlı rol "${row?.role ?? 'bilinmiyor'}" migrator değil — davetleri yalnız migrator yazar; ` +
      'hiçbir şey yapılmadı (docs/ops/deploy.md §16).',
  );
}

export interface CreatedInvite {
  /** 🔴 The secret. Returned only so the CLI prints it once; never logged or stored. */
  readonly code: string;
  readonly hashPrefix: string;
  readonly expiresAt: string;
}

export async function createInvite(db: Db, days: number, code: string = generateInviteCode()): Promise<CreatedInvite> {
  const inviteHash = inviteCodeHash(code);
  const result = await sql<{ expires_at: Date }>`
    insert into public.signup_invites (invite_hash, expires_at)
    values (${inviteHash}, now() + make_interval(days => ${days}))
    returning expires_at
  `.execute(db);
  const expiresAt = result.rows[0]?.expires_at;
  if (expiresAt === undefined) throw new Error('signup_invites insert returned no row');
  return { code, hashPrefix: inviteHash.slice(0, LIST_PREFIX_LENGTH), expiresAt: expiresAt.toISOString() };
}

export type InviteState = 'gecerli' | 'kullanildi' | 'suresi_doldu';

export interface InviteListRow {
  readonly hash: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly state: InviteState;
  readonly usedAt: string | null;
  readonly usedTenantId: string | null;
}

export async function listInvites(db: Db): Promise<InviteListRow[]> {
  const result = await sql<{
    hash: string;
    created_at: Date;
    expires_at: Date;
    used_at: Date | null;
    used_tenant_id: string | null;
    expired: boolean;
  }>`
    select left(invite_hash, ${LIST_PREFIX_LENGTH}) as hash, created_at, expires_at, used_at, used_tenant_id,
           expires_at <= now() as expired
      from public.signup_invites
     order by created_at desc
  `.execute(db);
  return result.rows.map((r) => ({
    hash: r.hash,
    createdAt: r.created_at.toISOString(),
    expiresAt: r.expires_at.toISOString(),
    state: r.used_at !== null ? 'kullanildi' : r.expired ? 'suresi_doldu' : 'gecerli',
    usedAt: r.used_at?.toISOString() ?? null,
    usedTenantId: r.used_tenant_id,
  }));
}

export interface RevokedInvite {
  readonly hash: string;
  readonly wasExpired: boolean;
}

/** Deletes exactly one UNUSED invite matching the prefix; refuses otherwise. */
export async function revokeInvite(db: Db, hashPrefix: string): Promise<RevokedInvite> {
  const matches = await sql<{ invite_hash: string; used_at: Date | null; expired: boolean }>`
    select invite_hash, used_at, expires_at <= now() as expired
      from public.signup_invites
     where starts_with(invite_hash, ${hashPrefix})
     for update
  `.execute(db);
  if (matches.rows.length === 0) refuse(`"${hashPrefix}" ile başlayan davet yok — hiçbir şey yapılmadı.`);
  if (matches.rows.length > 1) {
    refuse(`"${hashPrefix}" ${String(matches.rows.length)} davetle eşleşiyor — daha uzun önek verin; hiçbir şey yapılmadı.`);
  }
  const row = matches.rows[0];
  if (row === undefined) throw new Error('unreachable');
  if (row.used_at !== null) {
    refuse('Bu davet zaten kullanılmış (işletme açıldı) — iptal edilecek bir şey yok; hiçbir şey yapılmadı.');
  }
  await sql`delete from public.signup_invites where invite_hash = ${row.invite_hash} and used_at is null`.execute(db);
  return { hash: row.invite_hash.slice(0, LIST_PREFIX_LENGTH), wasExpired: row.expired };
}

class DryRunRollback<T> extends Error {
  constructor(readonly result: T) {
    super('dry-run rollback');
  }
}

/** Runs `write` in one transaction; with `dryRun` it is always rolled back. */
async function inTransaction<T>(db: Db, dryRun: boolean, write: (trx: Db) => Promise<T>): Promise<T> {
  try {
    return await db.transaction().execute(async (trx) => {
      const result = await write(trx);
      if (dryRun) throw new DryRunRollback(result);
      return result;
    });
  } catch (err) {
    if (err instanceof DryRunRollback) return err.result as T;
    throw err;
  }
}

export type SignupInviteResult =
  | { mode: 'create'; dryRun: boolean; invite: CreatedInvite }
  | { mode: 'list'; invites: InviteListRow[] }
  | { mode: 'revoke'; dryRun: boolean; revoked: RevokedInvite };

export async function runSignupInviteCommand(db: Db, cmd: SignupInviteCommand): Promise<SignupInviteResult> {
  switch (cmd.mode) {
    case 'list':
      return { mode: 'list', invites: await listInvites(db) };
    case 'create':
      return { mode: 'create', dryRun: cmd.dryRun, invite: await inTransaction(db, cmd.dryRun, (trx) => createInvite(trx, cmd.days)) };
    case 'revoke':
      return { mode: 'revoke', dryRun: cmd.dryRun, revoked: await inTransaction(db, cmd.dryRun, (trx) => revokeInvite(trx, cmd.hashPrefix)) };
  }
}

/** WEB_ORIGIN is checked BEFORE any write: a code without a working link is useless. */
function resolveWebOrigin(): string {
  const origin = resolveEmailWebOrigin(process.env);
  if (!origin.ok) refuse(`${origin.problem} — davet bağlantısı kurulamaz; hiçbir şey yapılmadı.`);
  return origin.origin;
}

function printResult(result: SignupInviteResult, cmd: SignupInviteCommand, webOrigin: string | null): void {
  const tag = '[signup-invite]';
  if (result.mode === 'list') {
    console.log(`${tag} ${String(result.invites.length)} davet (kod gösterilmez, yalnız özet öneki):`);
    console.table(result.invites);
    return;
  }
  if (result.mode === 'revoke') {
    const note = result.dryRun ? ' (DRY-RUN — hiçbir şey silinmedi)' : ' — silindi, kod artık kabul edilmez';
    console.log(`${tag} revoke hash=${result.revoked.hash}${result.revoked.wasExpired ? ' (süresi zaten dolmuştu)' : ''}${note}.`);
    return;
  }
  const label = cmd.mode === 'create' && cmd.note !== null ? ` · not: ${cmd.note}` : '';
  if (result.dryRun) {
    console.log(`${tag} create DRY-RUN — davet yazılmadı, kod gösterilmez (bitiş ${result.invite.expiresAt} olurdu)${label}.`);
    return;
  }
  // 🔴 THE SECRET, ONCE. It exists nowhere else (DB holds only the SHA-256).
  console.log('');
  console.log('=== DAVET KODU (BİR KEZ GÖSTERİLİR) ===');
  console.log(result.invite.code);
  console.log(buildInviteLink(webOrigin ?? '', result.invite.code));
  console.log('=======================================');
  console.log(`${tag} hash=${result.invite.hashPrefix} · bitiş=${result.invite.expiresAt} · tek kullanımlık${label}`);
}

async function main(): Promise<void> {
  const cmd = parseSignupInviteArgs(process.argv.slice(2));
  const webOrigin = cmd.mode === 'create' ? resolveWebOrigin() : null;
  const db = createKysely(createPool({ connectionString: resolveMigratorConnectionString(process.env), max: 1 }));
  try {
    await assertInviteOwnerRole(db);
    printResult(await runSignupInviteCommand(db, cmd), cmd, webOrigin);
  } finally {
    await db.destroy();
  }
}

const isDirectRun = process.argv[1]?.endsWith('signup-invite.ts') === true;
if (isDirectRun) {
  main().catch((err: unknown) => {
    if (err instanceof SignupInviteRefusedError || err instanceof BootstrapRefusedError) {
      // The shared role checks word their messages for bootstrap; keep one prefix.
      const message = err.message.replace(/^\[bootstrap\] reddedildi: /, '');
      console.error(`[signup-invite] reddedildi: ${message}`);
    } else {
      console.error('[signup-invite] hata:', err instanceof Error ? err.message : String(err));
    }
    process.exit(1);
  });
}
