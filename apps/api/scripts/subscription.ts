/**
 * ADR-053 K6 — subscription ops script: the manual way to change a tenant's
 * subscription; it stays as the fallback of the platform screen (ADR-065 K8).
 *
 * Modes (target tenant is always explicit, `--operator` always required):
 *   status            --tenant-id <uuid>                                  read-only
 *   extend-trial      --tenant-id <uuid> --days N (1-30)
 *   record-payment    --tenant-id <uuid> --until YYYY-MM-DD --amount-cents N
 *                     --method transfer --reference <dekont no>          (havale/EFT alındı; kilidi de açar)
 *   unlock            --tenant-id <uuid> --to trial --days N
 *   unlock            --tenant-id <uuid> --to active --until YYYY-MM-DD   (ödeme kaydı OLMADAN açar)
 *   set-complimentary --tenant-id <uuid> --reason reference_customer|demo|goodwill|other
 *   … --operator <kısa ad> [--dry-run]
 *
 * All rules (no reopening into the past, live-tenant barrier, IBAN refusal,
 * integer kuruş) live in `src/subscriptions/service.ts` — this file only parses
 * arguments. Connects ONLY via MIGRATOR_DATABASE_URL (the `migrator` role is
 * the only writer of `tenant_subscriptions` besides `lock_subscription()`), and
 * needs TENANT_ID (the live restaurant), which must name an existing tenant.
 * `--dry-run` really rolls the transaction back.
 *
 * The API notices a change on its next cache refresh (≤ 30 s, ADR-053 K3.4).
 *
 * Unknown, misspelt or repeated flags are refused (a typo'd `--dry-run` must
 * never turn into a real write).
 *
 * Usage (from apps/api) — in production load api.env first, so NODE_ENV and
 * TENANT_ID are set (NODE_ENV=production is what refuses a superuser):
 *   ( set -a; . /etc/restoran-pos/api.env; . /root/pos-secrets.env; set +a
 *     MIGRATOR_DATABASE_URL="postgresql://migrator:${PG_MIGRATOR_PASSWORD}@127.0.0.1:5432/pos_prod" \
 *     ./node_modules/.bin/tsx scripts/subscription.ts <mode> --tenant-id <uuid> --operator <ad> … )
 *   Full runbook: docs/ops/deploy.md §13.
 */
import process from 'node:process';
import { sql } from 'kysely';
import { createPool, createKysely } from '@restoran-pos/db';
import {
  directStore,
  extendTrial,
  readSubscription,
  recordPayment,
  setComplimentary,
  SubscriptionRefusedError,
  unlock,
  type ChangeContext,
} from '../src/subscriptions/service.js';
import {
  assertBypassRlsRole,
  BootstrapRefusedError,
  resolveMigratorConnectionString,
} from './bootstrap-prod.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MODES = ['status', 'extend-trial', 'record-payment', 'unlock', 'set-complimentary'] as const;
type Mode = (typeof MODES)[number];

export type SubscriptionCommand =
  | { mode: 'status'; tenantId: string }
  | { mode: 'extend-trial'; tenantId: string; operator: string; days: number; dryRun: boolean }
  | {
      mode: 'record-payment';
      tenantId: string;
      operator: string;
      until: string;
      amountCents: number;
      method: 'transfer';
      reference: string;
      dryRun: boolean;
    }
  | { mode: 'unlock'; tenantId: string; operator: string; to: 'trial'; days: number; dryRun: boolean }
  | { mode: 'unlock'; tenantId: string; operator: string; to: 'active'; until: string; dryRun: boolean }
  | { mode: 'set-complimentary'; tenantId: string; operator: string; reason: string; dryRun: boolean };

function refuse(message: string): never {
  throw new SubscriptionRefusedError('INVALID_ARGUMENT', message);
}

/** Integer-only parse: "1500.00" / "1e3" / "15,5" are refused (K6.2). */
function parseIntStrict(flag: string, raw: string): number {
  if (!/^\d+$/.test(raw)) refuse(`${flag} tam sayı olmalı (ondalık, virgül, nokta yok).`);
  return Number(raw);
}

/** Value flags per mode; `--dry-run` (no value) is allowed for every mode but `status`. */
const VALUE_FLAGS: Record<Mode, readonly string[]> = {
  status: ['--tenant-id'],
  'extend-trial': ['--tenant-id', '--operator', '--days'],
  'record-payment': ['--tenant-id', '--operator', '--until', '--amount-cents', '--method', '--reference'],
  unlock: ['--tenant-id', '--operator', '--to', '--days', '--until'],
  'set-complimentary': ['--tenant-id', '--operator', '--reason'],
};

/**
 * Security review 2026-11-30: an unknown, misspelt (`--dryrun`, `–dry-run`)
 * or repeated flag is REFUSED — otherwise a typo'd dry-run silently writes.
 */
function assertKnownFlags(mode: Mode, argv: readonly string[]): void {
  const allowed = VALUE_FLAGS[mode];
  const seen = new Set<string>();
  for (let i = 1; i < argv.length; i += 1) {
    const token = argv[i] ?? '';
    if (token === '--dry-run' && mode !== 'status') {
      if (seen.has(token)) refuse('--dry-run iki kez verilmiş.');
      seen.add(token);
      continue;
    }
    if (!allowed.includes(token)) {
      refuse(`Tanınmayan argüman "${token}" (${mode} için geçerli: ${[...allowed, ...(mode === 'status' ? [] : ['--dry-run'])].join(' ')}) — hiçbir şey yapılmadı.`);
    }
    if (seen.has(token)) refuse(`${token} iki kez verilmiş.`);
    seen.add(token);
    i += 1; // skip the value (presence is checked by get())
  }
}

export function parseSubscriptionArgs(argv: readonly string[]): SubscriptionCommand {
  const mode = argv[0];
  if (mode === undefined || !(MODES as readonly string[]).includes(mode)) {
    refuse(`Kip şunlardan biri olmalı: ${MODES.join(' | ')}.`);
  }
  assertKnownFlags(mode as Mode, argv);
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    if (i === -1) return undefined;
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) refuse(`${flag} bir değer bekliyor.`);
    return v;
  };
  const need = (flag: string): string => get(flag) ?? refuse(`${flag} zorunlu.`);

  const tenantId = need('--tenant-id');
  if (!UUID_RE.test(tenantId)) refuse('--tenant-id geçerli bir uuid olmalı.');
  const m = mode as Mode;
  if (m === 'status') return { mode: 'status', tenantId };

  const operator = need('--operator');
  const dryRun = argv.includes('--dry-run');
  switch (m) {
    case 'extend-trial':
      return { mode: m, tenantId, operator, days: parseIntStrict('--days', need('--days')), dryRun };
    case 'record-payment': {
      const method = need('--method');
      if (method !== 'transfer') refuse("--method şimdilik yalnız 'transfer' (havale/EFT).");
      return {
        mode: m,
        tenantId,
        operator,
        until: need('--until'),
        amountCents: parseIntStrict('--amount-cents', need('--amount-cents')),
        method,
        reference: need('--reference'),
        dryRun,
      };
    }
    case 'unlock': {
      const to = need('--to');
      if (to === 'trial') {
        return { mode: m, tenantId, operator, to, days: parseIntStrict('--days', need('--days')), dryRun };
      }
      if (to === 'active') return { mode: m, tenantId, operator, to, until: need('--until'), dryRun };
      return refuse("--to 'trial' ya da 'active' olmalı.");
    }
    case 'set-complimentary':
      return { mode: m, tenantId, operator, reason: need('--reason'), dryRun };
  }
}

class DryRunRollback extends Error {
  constructor(readonly result: unknown) {
    super('dry-run rollback');
  }
}

type Db = ReturnType<typeof createKysely>;

/** Runs one command; `status` and `--dry-run` always roll back. */
export async function runSubscriptionCommand(
  db: Db,
  cmd: SubscriptionCommand,
  liveTenantId: string,
  now: Date = new Date(),
): Promise<unknown> {
  const rollback = cmd.mode === 'status' || cmd.dryRun;
  try {
    return await db.transaction().execute(async (trx) => {
      let result: unknown;
      if (cmd.mode === 'status') {
        result = await readSubscription(trx, cmd.tenantId, liveTenantId);
      } else {
        const ctx: ChangeContext = { operator: cmd.operator, via: 'ops_script', liveTenantId, now };
        const store = directStore(trx, ctx);
        switch (cmd.mode) {
          case 'extend-trial':
            result = await extendTrial(store, cmd.tenantId, cmd.days, ctx);
            break;
          case 'record-payment':
            result = await recordPayment(
              store,
              cmd.tenantId,
              { until: cmd.until, amountCents: cmd.amountCents, method: cmd.method, reference: cmd.reference },
              ctx,
            );
            break;
          case 'unlock':
            result = await unlock(
              store,
              cmd.tenantId,
              cmd.to === 'trial' ? { to: 'trial', days: cmd.days } : { to: 'active', until: cmd.until },
              ctx,
            );
            break;
          case 'set-complimentary':
            result = await setComplimentary(trx, cmd.tenantId, cmd.reason, ctx);
            break;
        }
      }
      if (rollback) throw new DryRunRollback(result);
      return result;
    });
  } catch (err) {
    if (err instanceof DryRunRollback) return err.result;
    throw err;
  }
}

/** K6.3 needs a real TENANT_ID: a typo would silently disable the barrier. */
async function resolveLiveTenantId(db: Db): Promise<string> {
  const live = process.env['TENANT_ID'];
  if (live === undefined || !UUID_RE.test(live)) {
    refuse('TENANT_ID (canlı işletme) geçerli bir uuid olarak verilmeli — canlı işletme bariyeri onsuz çalışmaz.');
  }
  const row = await sql<{ ok: number }>`
    SELECT 1 AS ok FROM tenants WHERE id = ${live}::uuid AND deleted_at IS NULL`.execute(db);
  if (row.rows.length === 0) refuse('TENANT_ID hiçbir işletmeyi göstermiyor — reddedildi.');
  return live;
}

async function main(): Promise<void> {
  const cmd = parseSubscriptionArgs(process.argv.slice(2));
  const db = createKysely(createPool({ connectionString: resolveMigratorConnectionString(process.env), max: 1 }));
  try {
    await assertBypassRlsRole(db);
    const liveTenantId = await resolveLiveTenantId(db);
    const result = await runSubscriptionCommand(db, cmd, liveTenantId);
    const note =
      cmd.mode === 'status' ? '' : cmd.dryRun ? ' (DRY-RUN — hiçbir şey yazılmadı)' : ' — API ≤ 30 sn içinde görür';
    console.log(`[subscription] ${cmd.mode} tamam${note}.`);
    console.log(JSON.stringify(result, null, 2));
  } finally {
    await db.destroy();
  }
}

const isDirectRun = process.argv[1]?.endsWith('subscription.ts') === true;
if (isDirectRun) {
  main().catch((err: unknown) => {
    if (err instanceof SubscriptionRefusedError || err instanceof BootstrapRefusedError) {
      // The shared role checks word their messages for bootstrap; keep one prefix.
      const message = err.message.replace(/^\[bootstrap\] reddedildi: /, '');
      console.error(`[subscription] reddedildi: ${message}`);
    } else {
      console.error('[subscription] hata:', err instanceof Error ? err.message : String(err));
    }
    process.exit(1);
  });
}
