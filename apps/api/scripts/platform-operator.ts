/**
 * ADR-065 K1.3 — accounts of the platform admin screen. The ONLY way to make one:
 * the API has no endpoint for it.
 *
 *   create  --handle <kısa ad> --email <e-posta>   new account + set-up link
 *   reset   --handle <kısa ad>                     lost phone or password: closes the
 *                                                  account at once, then a new link
 *   disable --handle <kısa ad>                     closes the account at once
 *
 * `reset` also reopens a disabled account (it is the only way back).
 *
 * 🔴 The printed link IS the account for 30 minutes: whoever opens it first owns it.
 * The owner sits at the computer and uses it at once. The token rides in the `#`
 * part, which never reaches a server log; the database keeps its SHA-256 only.
 * No password and no code secret is ever printed. `create` and `reset` refuse to run
 * when the output is not a terminal (pipe, file, `ssh host command` without `-t`):
 * the link would stay behind in a log.
 *
 * Connects ONLY via MIGRATOR_DATABASE_URL and needs PLATFORM_ORIGIN for the link.
 * Unknown, misspelt or repeated flags are refused. Usage (from apps/api): as
 * `scripts/subscription.ts`, docs/ops/deploy.md §13.
 */
import process from 'node:process';
import { createKysely, createPool } from '@restoran-pos/db';
import { z } from 'zod';
import { resolvePlatformOrigin } from '../src/platform/config.js';
import { generateVerificationToken } from '../src/signup/digests.js';
import { assertOperatorHandle, SubscriptionRefusedError } from '../src/subscriptions/service.js';
import { assertBypassRlsRole, BootstrapRefusedError, resolveMigratorConnectionString } from './bootstrap-prod.js';

const LINK_MINUTES = 30;
const VALUE_FLAGS = {
  create: ['--handle', '--email'],
  reset: ['--handle'],
  disable: ['--handle'],
} as const;
type Mode = keyof typeof VALUE_FLAGS;

export type PlatformOperatorCommand =
  | { mode: 'create'; handle: string; email: string }
  | { mode: 'reset' | 'disable'; handle: string };

export class PlatformOperatorRefusedError extends Error {}

function refuse(message: string): never {
  throw new PlatformOperatorRefusedError(message);
}

export function parsePlatformOperatorArgs(argv: readonly string[]): PlatformOperatorCommand {
  const mode = (Object.keys(VALUE_FLAGS) as Mode[]).find((m) => m === argv[0]);
  if (mode === undefined) return refuse('Kip şunlardan biri olmalı: create | reset | disable.');
  const allowed: readonly string[] = VALUE_FLAGS[mode];
  const values = new Map<string, string>();
  for (let i = 1; i < argv.length; i += 2) {
    const flag = argv[i] ?? '';
    if (!allowed.includes(flag)) refuse(`Tanınmayan argüman "${flag}" — hiçbir şey yapılmadı.`);
    if (values.has(flag)) refuse(`${flag} iki kez verilmiş.`);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) return refuse(`${flag} bir değer bekliyor.`);
    values.set(flag, value);
  }
  const need = (flag: string): string => values.get(flag) ?? refuse(`${flag} zorunlu.`);

  const handle = need('--handle');
  assertHandle(handle);
  if (mode !== 'create') return { mode, handle };
  const email = z.string().trim().toLowerCase().email().max(254).safeParse(need('--email'));
  return email.success ? { mode, handle, email: email.data } : refuse('--email geçerli bir e-posta adresi olmalı.');
}

function assertHandle(handle: string): void {
  try {
    assertOperatorHandle(handle);
  } catch (err) {
    if (err instanceof SubscriptionRefusedError) refuse(err.message.replace('--operator', '--handle'));
    throw err;
  }
}

type Db = ReturnType<typeof createKysely>;

export interface PlatformOperatorResult {
  /** Set-up token; null for `disable`. */
  token: string | null;
  /** `reset` found the account disabled and opened it again. */
  reopened: boolean;
}

/** Runs one command in one transaction. */
export async function runPlatformOperatorCommand(
  db: Db,
  cmd: PlatformOperatorCommand,
  now: Date = new Date(),
): Promise<PlatformOperatorResult> {
  const { token, tokenHash } = generateVerificationToken();
  const link = { enroll_token_hash: tokenHash, enroll_expires_at: new Date(now.getTime() + LINK_MINUTES * 60_000) };

  let reopened = false;
  await db.transaction().execute(async (trx) => {
    if (cmd.mode === 'create') {
      const made = await trx
        .insertInto('platform_operators')
        .values({ handle: cmd.handle, email: cmd.email, ...link })
        .onConflict((oc) => oc.doNothing())
        .returning('id')
        .executeTakeFirst();
      if (made === undefined) refuse('Bu kısa ad ya da e-posta ile bir hesap zaten var (yeni bağlantı için: reset).');
      return;
    }
    const account = await trx
      .selectFrom('platform_operators')
      .select(['id', 'disabled_at'])
      .where('handle', '=', cmd.handle)
      .forUpdate()
      .executeTakeFirst();
    if (account === undefined) return refuse('Bu kısa adla bir yönetim hesabı yok.');
    reopened = cmd.mode === 'reset' && account.disabled_at !== null;
    // Everything that opens the door goes in this one statement and the delete below,
    // before the link is even shown: a stolen phone is worthless from here on.
    await trx
      .updateTable('platform_operators')
      .set({
        password_hash: null,
        totp_secret_enc: null,
        last_totp_step: null,
        code_fail_count: 0,
        code_fail_since: null,
        ...(cmd.mode === 'reset'
          ? { ...link, disabled_at: null }
          : { enroll_token_hash: null, enroll_expires_at: null, disabled_at: now }),
      })
      .where('id', '=', account.id)
      .execute();
    await trx.deleteFrom('platform_sessions').where('operator_id', '=', account.id).execute();
  });
  return { token: cmd.mode === 'disable' ? null : token, reopened };
}

/** The page is served at `/` only (K4.1), so the token names itself in the fragment. */
export function setupLink(origin: string, token: string): string {
  return `${origin}/#kurulum=${token}`;
}

export interface Terminal {
  readonly isTTY: boolean;
  readonly print: (line: string) => void;
}

export async function runCli(argv: readonly string[], env: NodeJS.ProcessEnv, terminal: Terminal): Promise<void> {
  const cmd = parsePlatformOperatorArgs(argv);
  if (cmd.mode !== 'disable' && !terminal.isTTY) {
    return refuse('Çıktı bir terminal değil (yönlendirme ya da -t olmadan ssh) — bağlantı bir kayda düşerdi, hiçbir şey yapılmadı.');
  }
  const origin = resolvePlatformOrigin(env);
  if (origin === null && cmd.mode !== 'disable') {
    return refuse('PLATFORM_ORIGIN yok ya da geçersiz (https://alan-adı) — bağlantı kurulamaz, hiçbir şey yapılmadı.');
  }
  const db = createKysely(createPool({ connectionString: resolveMigratorConnectionString(env), max: 1 }));
  try {
    await assertBypassRlsRole(db);
    const { token, reopened } = await runPlatformOperatorCommand(db, cmd);
    if (token === null || origin === null) {
      terminal.print('[platform-operator] Hesap KAPATILDI: şifre, kod sırrı ve açık oturumlar silindi.');
      return;
    }
    if (cmd.mode === 'reset') {
      terminal.print('[platform-operator] Eski şifre, kod sırrı ve açık oturumlar silindi.');
    }
    if (reopened) terminal.print('[platform-operator] ⚠️ Hesap KAPALIYDI, bu işlem onu yeniden açtı.');
    terminal.print(`[platform-operator] Kurulum bağlantısı (${LINK_MINUTES} dakika, tek kullanım) — kimseye göndermeyin, hemen açın:`);
    terminal.print(setupLink(origin.origin, token));
  } finally {
    await db.destroy();
  }
}

if (process.argv[1]?.endsWith('platform-operator.ts') === true) {
  runCli(process.argv.slice(2), process.env, {
    isTTY: process.stdout.isTTY === true,
    print: (line) => console.log(line),
  }).catch((err: unknown) => {
    const refused = err instanceof PlatformOperatorRefusedError || err instanceof BootstrapRefusedError;
    // A driver error may quote the row (e-mail) → only its SQLSTATE is printed.
    const code = typeof err === 'object' && err !== null && 'code' in err ? String(err.code) : 'bilinmiyor';
    console.error(
      refused
        ? `[platform-operator] reddedildi: ${err.message.replace(/^\[bootstrap\] reddedildi: /, '')}`
        : `[platform-operator] hata (kod: ${code}) — hiçbir şey yazılmadı.`,
    );
    process.exit(1);
  });
}
