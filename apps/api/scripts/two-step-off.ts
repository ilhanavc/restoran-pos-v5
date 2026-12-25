/**
 * ADR-062 K3 — support tool: turns the two-step sign-in of ONE user off when the
 * mailbox that receives the codes is lost and the business has no other admin
 * who could do it from the Kullanıcılar screen.
 *
 * Modes (the tenant is always explicit):
 *   status --tenant-id <uuid>                              read-only: who has it on
 *   off    --tenant-id <uuid> --user-id <uuid> --operator <kısa ad>
 *          --reason mailbox_lost|mail_not_arriving|other
 *          --verified-via phone_call|in_person|video_call  [--dry-run]
 *
 * 🔴 `--verified-via` records HOW the person was identified. E-mail is not an
 * option on purpose: whoever asks may be the one holding the mailbox. The tool
 * cannot check it — the procedure in docs/ops/deploy.md §19 does.
 *
 * It only removes the second step. The password stays, open sessions stay, codes
 * and trusted devices of the user are voided (the same `switchTwoStepOff()` the
 * API uses). The account's address is told (K6), so a tricked operator is noticed.
 *
 * Connects ONLY via MIGRATOR_DATABASE_URL; the notice goes out through the
 * ordinary sender over DATABASE_URL (`app_tenant`, api.env). Unknown, misspelt or
 * repeated flags are refused: a typo'd `--dry-run` must never become a write.
 */
import { randomUUID } from 'node:crypto';
import process from 'node:process';
import { createKysely, createPool } from '@restoran-pos/db';
import { writeAudit } from '../src/audit/writeAudit.js';
import { switchTwoStepOff } from '../src/auth/two-step.js';
import { buildEmailSender } from '../src/email/build-email-sender.js';
import { createKyselyEmailLedger } from '../src/email/email-ledger.js';
import type { EmailSender } from '../src/email/email-sender.js';
import { assertOperatorHandle, SubscriptionRefusedError } from '../src/subscriptions/service.js';
import { assertBypassRlsRole, BootstrapRefusedError, resolveMigratorConnectionString } from './bootstrap-prod.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Enum codes, never free text: the audit row must not carry personal data. */
const REASONS = ['mailbox_lost', 'mail_not_arriving', 'other'] as const;
const VERIFIED_VIA = ['phone_call', 'in_person', 'video_call'] as const;
const NOTICE_WAIT_MS = 15_000;

type Db = ReturnType<typeof createKysely>;

export class TwoStepOffRefusedError extends Error {}

export type TwoStepOffCommand =
  | { mode: 'status'; tenantId: string }
  | {
      mode: 'off';
      tenantId: string;
      userId: string;
      operator: string;
      reason: (typeof REASONS)[number];
      verifiedVia: (typeof VERIFIED_VIA)[number];
      dryRun: boolean;
    };

function refuse(message: string): never {
  throw new TwoStepOffRefusedError(message);
}

const VALUE_FLAGS = {
  status: ['--tenant-id'],
  off: ['--tenant-id', '--user-id', '--operator', '--reason', '--verified-via'],
} as const;

export function parseTwoStepOffArgs(argv: readonly string[]): TwoStepOffCommand {
  const mode = argv[0];
  if (mode !== 'status' && mode !== 'off') return refuse('Kip şunlardan biri olmalı: status | off.');

  const allowed: readonly string[] = VALUE_FLAGS[mode];
  const values = new Map<string, string>();
  let dryRun = false;
  for (let i = 1; i < argv.length; i += 1) {
    const token = argv[i] ?? '';
    if (token === '--dry-run' && mode === 'off') {
      if (dryRun) refuse('--dry-run iki kez verilmiş.');
      dryRun = true;
      continue;
    }
    if (!allowed.includes(token)) refuse(`Tanınmayan argüman "${token}" — hiçbir şey yapılmadı.`);
    if (values.has(token)) refuse(`${token} iki kez verilmiş.`);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) return refuse(`${token} bir değer bekliyor.`);
    values.set(token, value);
    i += 1;
  }
  const need = (flag: string): string => values.get(flag) ?? refuse(`${flag} zorunlu.`);
  const uuid = (flag: string): string => {
    const value = need(flag);
    return UUID_RE.test(value) ? value : refuse(`${flag} geçerli bir uuid olmalı.`);
  };
  const oneOf = <T extends string>(flag: string, options: readonly T[]): T => {
    const value = need(flag);
    return options.find((option) => option === value) ?? refuse(`${flag} şunlardan biri olmalı: ${options.join(' | ')}.`);
  };

  const tenantId = uuid('--tenant-id');
  if (mode === 'status') return { mode, tenantId };
  const operator = need('--operator');
  assertOperatorHandle(operator);
  return {
    mode,
    tenantId,
    userId: uuid('--user-id'),
    operator,
    reason: oneOf('--reason', REASONS),
    verifiedVia: oneOf('--verified-via', VERIFIED_VIA),
    dryRun,
  };
}

/** Enough to recognise the account in a call, not the address itself. */
export function maskEmail(email: string | null): string {
  if (email === null) return '(e-posta yok)';
  const at = email.lastIndexOf('@');
  return `${email.slice(0, 1)}***${email.slice(at)}`;
}

async function requireTenant(db: Db, tenantId: string): Promise<{ name: string }> {
  const tenant = await db
    .selectFrom('tenants')
    .select('name')
    .where('id', '=', tenantId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst();
  return tenant ?? refuse('Bu kimlikte açık bir işletme yok.');
}

export interface TwoStepStatus {
  tenantName: string;
  /** Another admin can do it from the screen: then this tool is not needed. */
  adminCount: number;
  enabled: Array<{ userId: string; email: string; since: string }>;
}

export async function readTwoStepStatus(db: Db, tenantId: string): Promise<TwoStepStatus> {
  const tenant = await requireTenant(db, tenantId);
  const users = await db
    .selectFrom('users')
    .select(['id', 'email', 'role', 'two_step_enabled_at'])
    .where('tenant_id', '=', tenantId)
    .orderBy('created_at')
    .execute();
  return {
    tenantName: tenant.name,
    adminCount: users.filter((user) => user.role === 'admin').length,
    enabled: users.flatMap((user) =>
      user.two_step_enabled_at === null
        ? []
        : [{ userId: user.id, email: maskEmail(user.email), since: user.two_step_enabled_at.toISOString() }],
    ),
  };
}

class DryRunRollback extends Error {}

export interface TwoStepOffResult {
  tenantName: string;
  /** For the notice only — never printed. */
  email: string | null;
}

/** Everything or nothing in one transaction; `--dry-run` really rolls back. */
export async function turnTwoStepOff(
  db: Db,
  cmd: Extract<TwoStepOffCommand, { mode: 'off' }>,
): Promise<TwoStepOffResult> {
  const tenant = await requireTenant(db, cmd.tenantId);
  let email: string | null = null;
  try {
    await db.transaction().execute(async (trx) => {
      const user = await trx
        .selectFrom('users')
        .select(['email', 'two_step_enabled_at'])
        .where('tenant_id', '=', cmd.tenantId)
        .where('id', '=', cmd.userId)
        // NO KEY: a plain FOR UPDATE would block orders that reference this user.
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (user === undefined) return refuse('Bu işletmede böyle bir kullanıcı yok.');
      if (user.two_step_enabled_at === null) return refuse('Bu kullanıcının iki adımlı girişi zaten kapalı.');
      email = user.email;
      await switchTwoStepOff(trx, cmd.tenantId, cmd.userId);
      await writeAudit(trx, {
        tenantId: cmd.tenantId,
        eventType: 'user.two_step_disabled',
        entityType: 'user',
        entityId: cmd.userId,
        rawPayload: {
          target_user_id: cmd.userId,
          via: 'ops_script',
          operator: cmd.operator,
          reason_code: cmd.reason,
          verified_via: cmd.verifiedVia,
        },
      });
      if (cmd.dryRun) throw new DryRunRollback();
    });
  } catch (err) {
    if (!(err instanceof DryRunRollback)) throw err;
  }
  return { tenantName: tenant.name, email };
}

/** K6 — tell the account's address. The change is already committed: never throws. */
export async function sendTwoStepOffNotice(
  deps: {
    sender: Pick<EmailSender, 'isEnabled' | 'send' | 'drain'>;
    findDelivery: (key: string) => Promise<{ status: string } | null>;
  },
  cmd: { tenantId: string; userId: string },
  result: TwoStepOffResult,
): Promise<boolean> {
  if (result.email === null || !deps.sender.isEnabled) return false;
  try {
    const idempotencyKey = `account.twoStepOff:${cmd.userId}:${randomUUID()}`;
    await deps.sender.send({
      template: 'account.twoStepOff',
      to: result.email,
      vars: { tenantName: result.tenantName },
      idempotencyKey,
      tenantId: cmd.tenantId,
    });
    await deps.sender.drain(NOTICE_WAIT_MS);
    return (await deps.findDelivery(idempotencyKey))?.status === 'sent';
  } catch {
    return false;
  }
}

async function notifyOwner(cmd: { tenantId: string; userId: string }, result: TwoStepOffResult): Promise<boolean> {
  const connectionString = process.env['DATABASE_URL'];
  if (connectionString === undefined || connectionString === '') return false;
  const db = createKysely(createPool({ connectionString, max: 1 }));
  const silent = (): void => undefined;
  try {
    const sender = buildEmailSender({
      env: process.env,
      db,
      logger: { debug: silent, info: silent, warn: silent, error: silent },
      captureError: silent,
    });
    const ledger = createKyselyEmailLedger(db);
    return await sendTwoStepOffNotice({ sender, findDelivery: (key) => ledger.findDelivery(key) }, cmd, result);
  } catch {
    return false;
  } finally {
    await db.destroy();
  }
}

async function main(): Promise<void> {
  const cmd = parseTwoStepOffArgs(process.argv.slice(2));
  const db = createKysely(createPool({ connectionString: resolveMigratorConnectionString(process.env), max: 1 }));
  try {
    await assertBypassRlsRole(db);
    if (cmd.mode === 'status') {
      console.log(JSON.stringify(await readTwoStepStatus(db, cmd.tenantId), null, 2));
      return;
    }
    const { adminCount } = await readTwoStepStatus(db, cmd.tenantId);
    if (adminCount > 1) {
      console.log(
        `[two-step-off] ⚠️ İşletmede ${adminCount} yönetici var: önce diğer yönetici Kullanıcılar ekranından kapatmayı denesin.`,
      );
    }
    const result = await turnTwoStepOff(db, cmd);
    if (cmd.dryRun) {
      console.log(`[two-step-off] Deneme (--dry-run) tamam (${result.tenantName}, ${maskEmail(result.email)}) — hiçbir şey yazılmadı.`);
      return;
    }
    console.log(`[two-step-off] İki adımlı giriş KAPATILDI (${result.tenantName}, ${maskEmail(result.email)}).`);
    console.log(
      (await notifyOwner(cmd, result))
        ? '[two-step-off] Hesabın e-postasına haber gitti.'
        : '[two-step-off] ⚠️ Haber e-postası GİTMEDİ — kapatma geçerli. İşletmeye önceden kayıtlı kişi üzerinden haber ver, isteği yapanın kanalından değil (deploy.md §19.2).',
    );
  } finally {
    await db.destroy();
  }
}

if (process.argv[1]?.endsWith('two-step-off.ts') === true) {
  main().catch((err: unknown) => {
    const refused =
      err instanceof TwoStepOffRefusedError ||
      err instanceof SubscriptionRefusedError ||
      err instanceof BootstrapRefusedError;
    const message = err instanceof Error ? err.message : String(err);
    console.error(
      refused
        ? `[two-step-off] reddedildi: ${message.replace(/^\[bootstrap\] reddedildi: /, '')}`
        : `[two-step-off] hata: ${message}`,
    );
    process.exit(1);
  });
}
