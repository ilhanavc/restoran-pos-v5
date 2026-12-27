/**
 * ADR-066 K4 — the owner's decisions about deleting a locked business. The API cannot
 * write any of them; this script runs as `migrator`, by hand, on the server.
 *
 *   durum          [--tenant-id <uuid>]                         where the process stands (read-only)
 *   onizle         --tenant-id <uuid>                           what would be deleted (read-only)
 *   onayla         --tenant-id <uuid> --operator <kısa ad>      approve; prints the preview and
 *                                                               asks for the business code
 *   beklet         --tenant-id <uuid> --operator <ad> --sebep dispute|legal|payment_talks|other
 *   devam          --tenant-id <uuid> --operator <ad>           ends the hold
 *   vazgec         --tenant-id <uuid> --operator <ad>           withdraws the approval; within the
 *                                                               24 hours it also reopens the account
 *   bildirim-elle  --tenant-id <uuid> --operator <ad> --tur 30|7 --tarih YYYY-AA-GG
 *                  --yol phone|letter|in_person|other           a warning given another way (K2.4)
 *   silinenler                                                  one line per deleted business, for:
 *   yeniden-uygula --liste <dosya>                              after a restore: deletes them again
 *                                                               (tenant-closure-replay.ts)
 *   … [--dry-run]                                               writes nothing
 *
 * Approving deletes nothing by itself: the nightly job closes the business once its date
 * has come, and deletes it 24 hours later at the earliest. There is no `--force`.
 *
 * Refused for the live restaurant (TENANT_ID) and every protected business. `locked_at` is
 * always copied inside SQL: a JavaScript date drops its microseconds, and a hold written
 * beside the real row would have no effect (Amendment 3).
 *
 * Unknown, misspelt or repeated flags are refused. Usage (from apps/api): as
 * `scripts/subscription.ts`; runbook: docs/ops/deploy.md §21.
 */
import { readFileSync } from 'node:fs';
import process from 'node:process';
import { createInterface } from 'node:readline/promises';
import { sql, type Transaction } from 'kysely';
import { createKysely, createPool, type DB } from '@restoran-pos/db';
import type { AuditEventType } from '@restoran-pos/shared-types';
import { writeAudit } from '../src/audit/writeAudit.js';
import { assertOperatorHandle, SubscriptionRefusedError } from '../src/subscriptions/service.js';
import { tenantIdKey } from '../src/subscriptions/cache.js';
import { resolveTenantRetention } from '../src/tenant-closure/config.js';
import { assertBypassRlsRole, BootstrapRefusedError, resolveMigratorConnectionString } from './bootstrap-prod.js';
import { parsePurgedList, printPurged, ReplayRefusedError, replayPurged } from './tenant-closure-replay.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HOLD_REASONS = ['dispute', 'legal', 'payment_talks', 'other'] as const;
const NOTICE_WAYS = ['phone', 'letter', 'in_person', 'other'] as const;
/** K4 — above this the single transaction was never measured. */
export const MAX_ROWS = 2_000_000;

const VALUE_FLAGS = {
  durum: ['--tenant-id'],
  onizle: ['--tenant-id'],
  onayla: ['--tenant-id', '--operator'],
  beklet: ['--tenant-id', '--operator', '--sebep'],
  devam: ['--tenant-id', '--operator'],
  vazgec: ['--tenant-id', '--operator'],
  'bildirim-elle': ['--tenant-id', '--operator', '--tur', '--tarih', '--yol'],
  silinenler: [],
  'yeniden-uygula': ['--liste'],
} as const;
type Mode = keyof typeof VALUE_FLAGS;
const READ_ONLY: readonly Mode[] = ['durum', 'onizle', 'silinenler'];

export interface ClosureCommand {
  mode: Mode;
  tenantId: string | null;
  operator: string;
  dryRun: boolean;
  reason?: string;
  notice?: { kind: 30 | 7; day: string; via: string };
  /** File of `yeniden-uygula`. */
  list?: string;
}

export class ClosureRefusedError extends Error {}
function refuse(message: string): never {
  throw new ClosureRefusedError(message);
}

export function parseClosureArgs(argv: readonly string[]): ClosureCommand {
  const mode = (Object.keys(VALUE_FLAGS) as Mode[]).find((m) => m === argv[0]);
  if (mode === undefined) return refuse(`Kip şunlardan biri olmalı: ${Object.keys(VALUE_FLAGS).join(' | ')}.`);
  const allowed: readonly string[] = VALUE_FLAGS[mode];
  const readOnly = READ_ONLY.includes(mode);
  const values = new Map<string, string>();
  let dryRun = false;
  for (let i = 1; i < argv.length; i += 1) {
    const flag = argv[i] ?? '';
    if (flag === '--dry-run' && !readOnly) {
      if (dryRun) refuse('--dry-run iki kez verilmiş.');
      dryRun = true;
      continue;
    }
    if (!allowed.includes(flag)) refuse(`Tanınmayan argüman "${flag}" — hiçbir şey yapılmadı.`);
    if (values.has(flag)) refuse(`${flag} iki kez verilmiş.`);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) return refuse(`${flag} bir değer bekliyor.`);
    values.set(flag, value);
    i += 1;
  }
  const need = (flag: string): string => values.get(flag) ?? refuse(`${flag} zorunlu.`);
  if (mode === 'silinenler') return { mode, tenantId: null, operator: '', dryRun: false };
  if (mode === 'yeniden-uygula') return { mode, tenantId: null, operator: '', dryRun, list: need('--liste') };
  const tenantId = mode === 'durum' ? (values.get('--tenant-id') ?? null) : need('--tenant-id');
  if (tenantId !== null && !UUID_RE.test(tenantId)) refuse('--tenant-id geçerli bir uuid olmalı.');
  if (readOnly) return { mode, tenantId, operator: '', dryRun: false };

  const operator = need('--operator');
  try {
    assertOperatorHandle(operator);
  } catch (err) {
    refuse((err as Error).message);
  }
  const oneOf = (flag: string, options: readonly string[]): string => {
    const value = need(flag);
    return options.includes(value) ? value : refuse(`${flag} şunlardan biri olmalı: ${options.join(' | ')}.`);
  };
  if (mode === 'beklet') return { mode, tenantId, operator, dryRun, reason: oneOf('--sebep', HOLD_REASONS) };
  if (mode === 'bildirim-elle') {
    const day = need('--tarih');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day) {
      refuse('--tarih YYYY-AA-GG biçiminde gerçek bir gün olmalı.');
    }
    return {
      mode, tenantId, operator, dryRun,
      notice: { kind: oneOf('--tur', ['30', '7']) === '30' ? 30 : 7, day, via: oneOf('--yol', NOTICE_WAYS) },
    };
  }
  return { mode, tenantId, operator, dryRun };
}

interface State {
  tenant_id: string;
  name: string;
  slug: string;
  status: string;
  locked_at: Date | null;
  protected: boolean;
  closed: boolean;
  notice_30_sent_at: Date | null;
  notice_7_sent_at: Date | null;
  purge_due_at: Date | null;
  held_at: Date | null;
  hold_reason: string | null;
  confirmed_at: Date | null;
  confirmed_by: string | null;
  closed_at: Date | null;
  purged_at: Date | null;
}

export interface ClosureDeps {
  liveTenantId: string;
  retentionDays: number | null;
  /** Asks the person at the terminal; `null` = no terminal, approving is refused. */
  ask: ((question: string) => Promise<string>) | null;
  print: (line: string) => void;
}

type Trx = Transaction<DB>;

/** The row of the CURRENT lock period, if there is one. */
const STATE = sql`
  SELECT s.tenant_id, t.name, t.slug, s.status, s.locked_at, t.deleted_at IS NOT NULL AS closed,
         EXISTS (SELECT 1 FROM protected_tenants p WHERE p.tenant_id = s.tenant_id) AS protected,
         c.notice_30_sent_at, c.notice_7_sent_at, c.purge_due_at, c.held_at, c.hold_reason,
         c.confirmed_at, c.confirmed_by, c.closed_at, c.purged_at
    FROM tenant_subscriptions s
    JOIN tenants t ON t.id = s.tenant_id
    LEFT JOIN tenant_closures c ON c.tenant_id = s.tenant_id AND c.locked_at = s.locked_at`;

/** Same lock order as the functions and the payment path: the subscription row first. */
async function loadTarget(trx: Trx, tenantId: string, deps: ClosureDeps): Promise<State> {
  if (tenantIdKey(tenantId) === tenantIdKey(deps.liveTenantId)) refuse('Hedef canlı işletme (TENANT_ID) — silinemez, hiçbir şey yazılmadı.');
  await sql`SELECT 1 FROM tenant_subscriptions WHERE tenant_id = ${tenantId}::uuid FOR UPDATE`.execute(trx);
  const { rows } = await sql<State>`${STATE} WHERE s.tenant_id = ${tenantId}::uuid`.execute(trx);
  const state = rows[0];
  if (state === undefined) return refuse('Bu kimlikle aboneliği olan bir işletme yok.');
  if (state.protected) refuse('İşletme koruma listesinde — silinemez, hiçbir şey yazılmadı.');
  if (state.status !== 'locked') refuse(`İşletme kilitli değil (${STATUS_TR[state.status] ?? state.status}) — silme süreci yalnız kilitli hesapta işler.`);
  if (state.purged_at !== null) refuse('İşletmenin verisi zaten silinmiş.');
  return state;
}

async function audit(trx: Trx, tenantId: string, event: AuditEventType, payload: Record<string, unknown>): Promise<void> {
  await writeAudit(trx, { tenantId, eventType: event, entityType: 'tenant', entityId: tenantId, rawPayload: payload });
}

/** Every write names the lock period inside SQL and must hit exactly one row. */
async function updateClosure(trx: Trx, tenantId: string, set: ReturnType<typeof sql>): Promise<void> {
  const res = await sql`
    UPDATE tenant_closures c SET ${set}
      FROM tenant_subscriptions s
     WHERE s.tenant_id = ${tenantId}::uuid AND c.tenant_id = s.tenant_id AND c.locked_at = s.locked_at`.execute(trx);
  if (res.numAffectedRows !== 1n) refuse('Bu kilit dönemi için kapanış kaydı yok — önce uyarı gitmeli.');
}

/** A hold or a warning by hand may come before any e-mail did. */
async function ensureClosure(trx: Trx, tenantId: string): Promise<void> {
  await sql`
    INSERT INTO tenant_closures (tenant_id, locked_at, tenant_created_at)
    SELECT s.tenant_id, s.locked_at, t.created_at
      FROM tenant_subscriptions s JOIN tenants t ON t.id = s.tenant_id WHERE s.tenant_id = ${tenantId}::uuid
    ON CONFLICT (tenant_id, locked_at) DO NOTHING`.execute(trx);
}

const STATUS_TR: Readonly<Record<string, string>> = { trial: 'deneme', active: 'ödenmiş', complimentary: 'ücretsiz hesap' };
const MAIL_TR: Readonly<Record<string, string>> = { sent: 'gitti', queued: 'kuyrukta', failed: 'başarısız', dropped: 'reddedildi' };
/** The day in Istanbul, as the owner reads it. */
const day = (value: Date | string | null): string =>
  value === null ? 'yok' : new Date(value).toLocaleDateString('tr-TR', { timeZone: 'Europe/Istanbul' });

interface Preview {
  deleted: Record<string, number>;
  total: number;
  kept_audit_rows: number;
  last_order_at: string | null;
  last_download_at: string | null;
}

async function printPreview(trx: Trx, state: State, deps: ClosureDeps): Promise<Preview> {
  const { rows } = await sql<{ p: Preview }>`SELECT tenant_purge_preview(${state.tenant_id}::uuid) AS p`.execute(trx);
  const preview = rows[0]!.p;
  const mails = await sql<{ status: string; n: number }>`
    SELECT status, count(*)::int AS n FROM email_deliveries
     WHERE tenant_id = ${state.tenant_id}::uuid AND template = 'subscription.deletionNotice' GROUP BY 1 ORDER BY 1`.execute(trx);
  deps.print(`İşletme        : ${state.name} (kod: ${state.slug})`);
  deps.print(`Kilitlendi     : ${day(state.locked_at)} · son sipariş: ${day(preview.last_order_at)}`);
  deps.print(`Uyarılar       : 30 gün: ${day(state.notice_30_sent_at)} · 7 gün: ${day(state.notice_7_sent_at)} · silme tarihi: ${day(state.purge_due_at)}`);
  deps.print(`Uyarı iletileri: ${mails.rows.map((m) => `${MAIL_TR[m.status] ?? m.status} ${m.n}`).join(' · ') || 'yok'}`);
  deps.print(preview.last_download_at === null
    ? '⚠️ Bu müşteri verisini HİÇ İNDİRMEDİ. Silmeden önce bir kez arayın.'
    : `Son indirme    : ${day(preview.last_download_at)}`);
  deps.print(`Silinecek satır: ${preview.total} (kalan denetim kaydı: ${preview.kept_audit_rows})`);
  for (const [table, count] of Object.entries(preview.deleted)) if (count > 0) deps.print(`  ${table}: ${count}`);
  return preview;
}

class DryRunRollback extends Error {}

export async function runClosureCommand(db: ReturnType<typeof createKysely>, cmd: ClosureCommand, deps: ClosureDeps): Promise<void> {
  if (cmd.mode === 'durum') {
    const { rows } = await sql<State>`${STATE} WHERE s.status = 'locked' AND (${cmd.tenantId}::uuid IS NULL OR s.tenant_id = ${cmd.tenantId}::uuid) ORDER BY s.locked_at`.execute(db);
    if (rows.length === 0) deps.print('Kilitli işletme yok.');
    for (const row of rows) {
      deps.print(`${row.name} (kod: ${row.slug}) · ${stageOf(row)} · kilit: ${day(row.locked_at)} · silme tarihi: ${day(row.purge_due_at)}`);
      deps.print(`  --tenant-id ${row.tenant_id}`);
    }
    return;
  }
  if (cmd.mode === 'silinenler') return printPurged(db, deps.print);
  if (cmd.mode === 'yeniden-uygula') return replayPurged(db, parsePurgedList(readFileSync(cmd.list!, 'utf8')), deps, cmd.dryRun);
  const tenantId = cmd.tenantId!;
  try {
    await db.transaction().execute(async (trx) => {
      const state = await loadTarget(trx, tenantId, deps);
      await apply(trx, cmd, state, deps);
      if (cmd.dryRun) throw new DryRunRollback();
    });
  } catch (err) {
    if (!(err instanceof DryRunRollback)) throw err;
  }
}

function stageOf(row: State): string {
  if (row.purged_at !== null) return 'silindi';
  if (row.protected) return 'korunuyor';
  if (row.held_at !== null) return 'bekletiliyor';
  if (row.closed_at !== null) return 'kapandı';
  if (row.confirmed_at !== null) return 'onaylandı';
  if (row.notice_30_sent_at !== null) return 'uyarıldı';
  return 'bekleme';
}

async function apply(trx: Trx, cmd: ClosureCommand, state: State, deps: ClosureDeps): Promise<void> {
  const tenantId = state.tenant_id;
  switch (cmd.mode) {
    case 'durum':
    case 'silinenler':
    case 'yeniden-uygula':
      return;
    case 'onizle':
      await printPreview(trx, state, deps);
      return;
    case 'onayla': {
      if (state.confirmed_at !== null) refuse(`Zaten onaylanmış (${state.confirmed_by}).`);
      if (state.notice_30_sent_at === null) refuse('İlk uyarı henüz gitmemiş — onay verilemez.');
      if (state.held_at !== null) refuse('İşletme bekletiliyor — önce "devam".');
      const preview = await printPreview(trx, state, deps);
      if (preview.total > MAX_ROWS) refuse(`Satır sayısı ${MAX_ROWS} sınırını aşıyor — tek işlemde silme bu boyutta ölçülmedi (ADR-066 K4).`);
      if (cmd.dryRun) return;
      if (deps.ask === null) return refuse('Onay bir terminalde verilir (işletme kodu elle yazılır).');
      const typed = await deps.ask('Veri silindikten sonra geri getirilemez. Onaylamak için işletme kodunu yazın: ');
      if (typed.trim() !== state.slug) refuse('İşletme kodu uyuşmuyor — onay VERİLMEDİ.');
      await updateClosure(trx, tenantId, sql`confirmed_at = now(), confirmed_by = ${cmd.operator}`);
      await audit(trx, tenantId, 'tenant.closure_confirmed', { operator: cmd.operator });
      deps.print('Onaylandı. Günü gelince gece görevi hesabı kapatır, en erken 24 saat sonra siler. Veri silinene kadar "vazgec" ile dönebilirsiniz; silindikten sonra dönüş yoktur.');
      return;
    }
    case 'beklet':
      if (state.held_at !== null) refuse('Zaten bekletiliyor.');
      await ensureClosure(trx, tenantId);
      await updateClosure(trx, tenantId, sql`held_at = now(), hold_reason = ${cmd.reason ?? null}`);
      await audit(trx, tenantId, 'tenant.closure_held', { operator: cmd.operator, held: true, reason: cmd.reason });
      deps.print('Bekletiliyor: uyarı gitmez, kapanış ve silme olmaz. Sürdürmek için: devam.');
      return;
    case 'devam':
      if (state.held_at === null) refuse('İşletme bekletilmiyor.');
      await updateClosure(trx, tenantId, sql`held_at = NULL, hold_reason = NULL`);
      await audit(trx, tenantId, 'tenant.closure_held', { operator: cmd.operator, held: false });
      deps.print('Süreç kaldığı yerden sürer; geçmiş bir silme tarihi varsa bir sonraki gece işler.');
      return;
    case 'vazgec': {
      if (state.confirmed_at === null) refuse('Geri alınacak bir onay yok.');
      const reopened = state.closed_at !== null;
      await updateClosure(trx, tenantId, sql`closed_at = NULL, confirmed_at = NULL, confirmed_by = NULL`);
      if (reopened) await sql`UPDATE tenants SET deleted_at = NULL WHERE id = ${tenantId}::uuid`.execute(trx);
      await audit(trx, tenantId, 'tenant.closure_cancelled', { operator: cmd.operator, reopened });
      deps.print(reopened
        ? 'Vazgeçildi: hesap yeniden açıldı (hâlâ kilitli), veri tam. Kullanıcılar yeniden giriş yapar.'
        : 'Onay geri alındı. Veri tam, hesap kilitli kalır.');
      return;
    }
    case 'bildirim-elle':
      await stampByHand(trx, cmd, state, deps);
  }
}

/** K2.4 — the same 30 and 7 days count from the day the business was really told. */
async function stampByHand(trx: Trx, cmd: ClosureCommand, state: State, deps: ClosureDeps): Promise<void> {
  const notice = cmd.notice!;
  const days = deps.retentionDays;
  if (days === null) return refuse('TENANT_DATA_RETENTION_DAYS yok ya da geçersiz — silme süreci kapalı, uyarı kaydedilmez.');
  // The END of that day, or now if it is today: the business never gets less time.
  const at = sql`least(now(), (${notice.day}::date + 1)::timestamp AT TIME ZONE 'Europe/Istanbul')`;
  const { rows } = await sql<{ future: boolean; before_lock: boolean; early: boolean | null; before_first: boolean | null }>`
    SELECT ${notice.day}::date > (now() AT TIME ZONE 'Europe/Istanbul')::date AS future,
           ${at} < s.locked_at AS before_lock,
           ${at} < c.purge_due_at - interval '192 hours' AS early,
           ${at} < c.notice_30_sent_at AS before_first
      FROM tenant_subscriptions s LEFT JOIN tenant_closures c ON c.tenant_id = s.tenant_id AND c.locked_at = s.locked_at
     WHERE s.tenant_id = ${state.tenant_id}::uuid`.execute(trx);
  const check = rows[0]!;
  if (check.future) refuse('--tarih gelecekte olamaz.');
  if (check.before_lock) refuse('--tarih kilitten önce olamaz.');
  if (notice.kind === 30) {
    if (state.notice_30_sent_at !== null) refuse('İlk uyarı zaten kayıtlı.');
    await ensureClosure(trx, state.tenant_id);
    await updateClosure(trx, state.tenant_id, sql`
      notice_30_sent_at = ${at}, notice_30_via = ${notice.via},
      purge_due_at = greatest(c.locked_at + make_interval(hours => ${days * 24}::int), ${at} + interval '720 hours')`);
  } else {
    if (state.notice_30_sent_at === null) refuse('Önce ilk uyarı (--tur 30) kaydedilmeli.');
    if (state.notice_7_sent_at !== null) refuse('İkinci uyarı zaten kayıtlı.');
    if (check.before_first === true) refuse('--tarih ilk uyarıdan önce olamaz.');
    if (check.early === true) refuse('İkinci uyarı silme tarihine en çok 8 gün kala verilir.');
    await updateClosure(trx, state.tenant_id, sql`notice_7_sent_at = ${at}, notice_7_via = ${notice.via}`);
  }
  // This statement stands in for the e-mail ledger, so it says who made it.
  await audit(trx, state.tenant_id, 'tenant.closure_notice_recorded', {
    operator: cmd.operator, kind: notice.kind, day: notice.day, way: notice.via,
  });
  deps.print(`Kaydedildi: ${notice.kind} gün uyarısı, ${notice.day}, ${notice.via}.`);
}

async function main(): Promise<void> {
  const cmd = parseClosureArgs(process.argv.slice(2));
  const live = process.env['TENANT_ID'];
  if (live === undefined || !UUID_RE.test(live)) return refuse('TENANT_ID (canlı işletme) geçerli bir uuid olarak verilmeli.');
  const db = createKysely(createPool({ connectionString: resolveMigratorConnectionString(process.env), max: 1 }));
  const terminal = process.stdin.isTTY === true ? createInterface({ input: process.stdin, output: process.stdout }) : null;
  try {
    await assertBypassRlsRole(db);
    const listed = await sql`SELECT 1 FROM protected_tenants WHERE tenant_id = ${live}::uuid`.execute(db);
    if (listed.rows.length !== 1) refuse('TENANT_ID koruma listesinde değil — güvenlik koruması eksik, hiçbir şey yapılmadı (ADR-066 K6).');
    await runClosureCommand(db, cmd, {
      liveTenantId: live,
      retentionDays: resolveTenantRetention(process.env, true).days,
      ask: terminal === null ? null : (question) => terminal.question(question),
      print: (line) => console.log(line),
    });
    if (cmd.dryRun) console.log('[tenant-closure] DRY-RUN — hiçbir şey yazılmadı.');
  } finally {
    terminal?.close();
    await db.destroy();
  }
}

if (process.argv[1]?.endsWith('tenant-closure.ts') === true) {
  main().catch((err: unknown) => {
    const refused = err instanceof ClosureRefusedError || err instanceof ReplayRefusedError || err instanceof BootstrapRefusedError || err instanceof SubscriptionRefusedError;
    console.error(
      refused
        ? `[tenant-closure] reddedildi: ${err.message.replace(/^\[bootstrap\] reddedildi: /, '')}`
        : `[tenant-closure] hata: ${err instanceof Error ? err.message : String(err)} — hiçbir şey yazılmadı.`,
    );
    process.exit(1);
  });
}
