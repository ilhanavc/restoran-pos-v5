/**
 * ADR-057 K3.3/K3.4/K5.2 — the ONLY way a legal text version enters the DB
 * register `legal_document_versions` (mig 078). Flow: file → manifest → register.
 *
 * Modes:
 *   status                                                   read-only: register rows + manifest comparison
 *   publish --kind terms|privacy_notice --operator <kısa ad>
 *           (--approved-by-lawyer YYYY-MM-DD | --owner-approved-without-lawyer YYYY-MM-DD)
 *           [--reconsent-adr ADR-NNN] [--dry-run]
 *   Exactly one approval flag is required. The owner variant (ADR-057 Amd 2026-12-08)
 *   is the honest record of a temporary text published WITHOUT a lawyer's review.
 *   A real publish prints the row for the "Yayın kaydı" table in docs/legal/README.md.
 *
 * `publish` registers the manifest's CURRENT entry for the kind
 * (`LEGAL_DOCUMENTS` in shared-types). It refuses:
 *   · a text carrying `<!-- TASLAK -->` (K3.4-i)
 *   · a missing / malformed / future approval date, or both approval flags (K3.4-i, Amd 2026-12-08)
 *   · a file whose SHA-256 differs from the manifest digest
 *   · a second version while the kind already has a current one, unless
 *     `--reconsent-adr` names the ADR that designed re-consent (K5.2)
 *   · `--reconsent-adr` on a first publication (nothing to re-consent to)
 *   · a version already in the register
 * Retiring the old version (`superseded_at = now()`) and inserting the new one
 * happen in ONE transaction; `--dry-run` really rolls it back.
 *
 * Connects ONLY via MIGRATOR_DATABASE_URL and requires the table owner
 * (`migrator`); a superuser is tolerated outside production (dev/test), exactly
 * like the bootstrap preflight. Unknown, misspelt or repeated flags are refused.
 * Files are read from the release directory this script runs from
 * (`/srv/restoran-pos/current/docs/legal` in production).
 *
 * Usage (from apps/api) — in production load api.env first (NODE_ENV=production):
 *   ( set -a; . /etc/restoran-pos/api.env; . /root/pos-secrets.env; set +a
 *     MIGRATOR_DATABASE_URL="postgresql://migrator:${PG_MIGRATOR_PASSWORD}@127.0.0.1:5432/pos_prod" \
 *     ./node_modules/.bin/tsx scripts/legal-publish.ts status )
 *   Full runbook: docs/ops/deploy.md §15.
 */
import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { sql, type Kysely } from 'kysely';
import { createPool, createKysely, type DB } from '@restoran-pos/db';
import {
  LEGAL_DOCUMENT_KINDS,
  LEGAL_DOCUMENTS,
  LegalDocumentKindSchema,
  LegalDocumentVersionSchema,
  Sha256HexSchema,
  isDraftLegalText,
  type LegalDocumentKind,
  type LegalDocumentManifest,
} from '@restoran-pos/shared-types';
import { assertBypassRlsRole, BootstrapRefusedError, resolveMigratorConnectionString } from './bootstrap-prod.js';

const MODES = ['status', 'publish'] as const;
type Mode = (typeof MODES)[number];
const TZ = 'Europe/Istanbul';
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ADR_RE = /^ADR-\d{3}$/;
/** Same handle rule as the subscription script (ADR-053 K7): never a person's full name. */
const OPERATOR_RE = /^[a-z][a-z0-9_-]{1,31}$/;
const LAWYER_FLAG = '--approved-by-lawyer';
const OWNER_FLAG = '--owner-approved-without-lawyer';

/**
 * Who approved the text and when. `owner_without_lawyer` = ADR-057 Amd 2026-12-08:
 * the product owner published a temporary text no lawyer has reviewed — the
 * record must say so; a lawyer date is never invented.
 */
export type LegalApproval =
  | { readonly by: 'lawyer'; readonly date: string }
  | { readonly by: 'owner_without_lawyer'; readonly date: string };

export type LegalPublishCommand =
  | { mode: 'status' }
  | {
      mode: 'publish';
      kind: LegalDocumentKind;
      approval: LegalApproval;
      reconsentAdr: string | null;
      operator: string;
      dryRun: boolean;
    };

export interface LegalPublishDeps {
  readonly manifest: LegalDocumentManifest;
  /** Directory that contains `docs/legal` (the repo / release root). */
  readonly rootDir: string;
}

type Db = Kysely<DB>;

/** Operator-facing refusal: printed without a stack, exit code 1. */
export class LegalPublishRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LegalPublishRefusedError';
  }
}

function refuse(message: string): never {
  throw new LegalPublishRefusedError(message);
}

/** Value flags per mode; `--dry-run` (no value) is allowed for `publish` only. */
const VALUE_FLAGS: Record<Mode, readonly string[]> = {
  status: [],
  publish: ['--kind', LAWYER_FLAG, OWNER_FLAG, '--reconsent-adr', '--operator'],
};

/** A typo'd `--dry-run` must never turn into a real, irreversible register write. */
function assertKnownFlags(mode: Mode, argv: readonly string[]): void {
  const allowed = VALUE_FLAGS[mode];
  const seen = new Set<string>();
  for (let i = 1; i < argv.length; i += 1) {
    const token = argv[i] ?? '';
    if (token === '--dry-run' && mode === 'publish') {
      if (seen.has(token)) refuse('--dry-run iki kez verilmiş.');
      seen.add(token);
      continue;
    }
    if (!allowed.includes(token)) {
      const valid = mode === 'publish' ? [...allowed, '--dry-run'].join(' ') : 'bayrak yok';
      refuse(`Tanınmayan argüman "${token}" (${mode} için geçerli: ${valid}) — hiçbir şey yapılmadı.`);
    }
    if (seen.has(token)) refuse(`${token} iki kez verilmiş.`);
    seen.add(token);
    i += 1; // skip the value (presence is checked by get())
  }
}

/** Istanbul calendar date, `YYYY-MM-DD`. */
function localDate(now: Date): string {
  return now.toLocaleDateString('en-CA', { timeZone: TZ });
}

/** A real calendar date (no 2026-02-30), not later than today in Istanbul. */
function assertApprovalDate(flag: string, raw: string, now: Date): void {
  const parsed = new Date(`${raw}T00:00:00Z`);
  const isRealDate = DATE_RE.test(raw) && !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(raw);
  if (!isRealDate) refuse(`${flag} geçerli bir tarih olmalı (YYYY-MM-DD).`);
  if (raw > localDate(now)) refuse(`${flag} gelecekte olamaz — onay verilmiş olmalı.`);
}

/** Exactly one of the two approval flags (ADR-057 Amd 2026-12-08). */
function resolveApproval(lawyerDate: string | undefined, ownerDate: string | undefined, now: Date): LegalApproval {
  if (lawyerDate !== undefined && ownerDate !== undefined) {
    refuse(`${LAWYER_FLAG} ile ${OWNER_FLAG} birlikte verilemez — yalnız biri.`);
  }
  if (lawyerDate !== undefined) {
    assertApprovalDate(LAWYER_FLAG, lawyerDate, now);
    return { by: 'lawyer', date: lawyerDate };
  }
  if (ownerDate !== undefined) {
    assertApprovalDate(OWNER_FLAG, ownerDate, now);
    return { by: 'owner_without_lawyer', date: ownerDate };
  }
  return refuse(`Onay zorunlu: ${LAWYER_FLAG} YYYY-MM-DD ya da ${OWNER_FLAG} YYYY-MM-DD (yalnız biri).`);
}

export function parseLegalPublishArgs(argv: readonly string[], now: Date = new Date()): LegalPublishCommand {
  const mode = argv[0];
  if (mode === undefined || !(MODES as readonly string[]).includes(mode)) {
    refuse(`Kip şunlardan biri olmalı: ${MODES.join(' | ')}.`);
  }
  const m = mode as Mode;
  assertKnownFlags(m, argv);
  if (m === 'status') return { mode: 'status' };

  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    if (i === -1) return undefined;
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) refuse(`${flag} bir değer bekliyor.`);
    return v;
  };
  const need = (flag: string): string => get(flag) ?? refuse(`${flag} zorunlu.`);

  const kind = LegalDocumentKindSchema.safeParse(need('--kind'));
  if (!kind.success) refuse(`--kind şunlardan biri olmalı: ${LEGAL_DOCUMENT_KINDS.join(' | ')}.`);
  const approval = resolveApproval(get(LAWYER_FLAG), get(OWNER_FLAG), now);
  const reconsentAdr = get('--reconsent-adr') ?? null;
  if (reconsentAdr !== null && !ADR_RE.test(reconsentAdr)) refuse('--reconsent-adr ADR-NNN biçiminde olmalı.');
  const operator = need('--operator');
  if (!OPERATOR_RE.test(operator)) refuse('--operator kısa ad olmalı (küçük harf, ör. ilhan) — ad-soyad yazılmaz.');
  return {
    mode: 'publish',
    kind: kind.data,
    approval,
    reconsentAdr,
    operator,
    dryRun: argv.includes('--dry-run'),
  };
}

/**
 * The register is owned by `migrator` (mig 078); only it publishes. Runs after
 * `assertBypassRlsRole`, which already refuses `app_tenant` and a production
 * superuser; this one also refuses any other BYPASSRLS role.
 */
export async function assertRegisterOwnerRole(db: Db): Promise<void> {
  const result = await sql<{ role: string; rolsuper: boolean }>`
    select current_user::text as role, r.rolsuper
      from pg_roles r
     where r.rolname = current_user
  `.execute(db);
  const row = result.rows[0];
  if (row?.role === 'migrator') return;
  // Fail closed: a superuser only on an explicit dev/test machine — an unset
  // NODE_ENV (operator forgot to load api.env) is treated like production.
  const nodeEnv = process.env['NODE_ENV'];
  if (row?.rolsuper === true && (nodeEnv === 'development' || nodeEnv === 'test')) return;
  refuse(
    `bağlı rol "${row?.role ?? 'bilinmiyor'}" migrator değil — kütüğe yalnız migrator (tablo sahibi) yazar; ` +
      'hiçbir şey yapılmadı (docs/ops/deploy.md §15).',
  );
}

type FileState = 'ok' | 'draft' | 'missing' | 'symlink' | 'invalid_utf8' | 'digest_mismatch';

interface ManifestFileCheck {
  readonly state: FileState;
  readonly actualSha256: string | null;
}

async function checkManifestFile(kind: LegalDocumentKind, deps: LegalPublishDeps): Promise<ManifestFileCheck> {
  const entry = deps.manifest[kind];
  const path = join(deps.rootDir, entry.file);
  let bytes: Buffer;
  try {
    // A symlink could point the published digest at a file outside the reviewed tree.
    if ((await lstat(path)).isSymbolicLink()) return { state: 'symlink', actualSha256: null };
    bytes = await readFile(path);
  } catch {
    return { state: 'missing', actualSha256: null };
  }
  const actualSha256 = createHash('sha256').update(bytes).digest('hex');
  let text: string;
  try {
    // Lossy decoding could hide the draft marker behind replacement characters.
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return { state: 'invalid_utf8', actualSha256 };
  }
  if (isDraftLegalText(text)) return { state: 'draft', actualSha256 };
  if (actualSha256 !== entry.sha256) return { state: 'digest_mismatch', actualSha256 };
  return { state: 'ok', actualSha256 };
}

function assertManifestEntry(kind: LegalDocumentKind, deps: LegalPublishDeps): void {
  const entry = deps.manifest[kind];
  const isWellFormed =
    LegalDocumentVersionSchema.safeParse(entry.version).success &&
    Sha256HexSchema.safeParse(entry.sha256).success &&
    entry.file === `docs/legal/${kind}/${entry.version}.md`;
  if (!isWellFormed) refuse(`manifestteki ${kind} kaydı bozuk (sürüm/özet/dosya yolu) — hiçbir şey yazılmadı.`);
}

export interface PublishResult {
  readonly kind: LegalDocumentKind;
  readonly version: string;
  readonly sha256: string;
  readonly approval: LegalApproval;
  readonly publishedAt: string;
  readonly operator: string;
  readonly supersededVersion: string | null;
  readonly reconsentAdr: string | null;
  /** Markdown row for the "Yayın kaydı" table in docs/legal/README.md. */
  readonly publicationLogRow: string;
}

/**
 * Checks + writes for one `publish`, on a transaction the caller owns (the
 * runner commits or rolls back; tests roll back — register rows are immutable).
 */
export async function publishLegalDocument(
  trx: Db,
  cmd: Extract<LegalPublishCommand, { mode: 'publish' }>,
  deps: LegalPublishDeps,
): Promise<PublishResult> {
  const { kind } = cmd;
  assertManifestEntry(kind, deps);
  const entry = deps.manifest[kind];
  const file = await checkManifestFile(kind, deps);
  if (file.state === 'missing') refuse(`${entry.file} bulunamadı — hiçbir şey yazılmadı.`);
  if (file.state === 'symlink') refuse(`${entry.file} sembolik bağlantı — yalnız gerçek dosya yayınlanır.`);
  if (file.state === 'invalid_utf8') refuse(`${entry.file} geçerli UTF-8 değil — hiçbir şey yazılmadı.`);
  if (file.state === 'draft') refuse(`${entry.file} TASLAK işaretli — taslak metin yayınlanamaz (ADR-057 K3.4).`);
  if (file.state === 'digest_mismatch') {
    refuse(`${entry.file} özeti manifestle uyuşmuyor (dosya ${file.actualSha256 ?? '?'}) — hiçbir şey yazılmadı.`);
  }

  const sameVersion = await trx
    .selectFrom('legal_document_versions')
    .select('document_version')
    .where('document_kind', '=', kind)
    .where('document_version', '=', entry.version)
    .executeTakeFirst();
  if (sameVersion !== undefined) refuse(`${kind} ${entry.version} zaten kütükte — yeni sürüm yeni dosya ister.`);

  const current = await trx
    .selectFrom('legal_document_versions')
    .select(['document_version', 'content_sha256'])
    .where('document_kind', '=', kind)
    .where('superseded_at', 'is', null)
    .forUpdate()
    .executeTakeFirst();
  if (current !== undefined && cmd.reconsentAdr === null) {
    refuse(
      `${kind} için güncel sürüm (${current.document_version}) var — ikinci sürüm yalnız yeniden onay akışını ` +
        'tasarlayan ADR ile yayınlanır: --reconsent-adr ADR-NNN (ADR-057 K5.2).',
    );
  }
  if (current === undefined && cmd.reconsentAdr !== null) {
    refuse(`${kind} için yayınlanmış sürüm yok — ilk yayında --reconsent-adr verilmez.`);
  }

  if (current !== undefined) {
    await trx
      .updateTable('legal_document_versions')
      .set({ superseded_at: sql<Date>`now()` })
      .where('document_kind', '=', kind)
      .where('document_version', '=', current.document_version)
      .where('content_sha256', '=', current.content_sha256)
      .execute();
  }
  const inserted = await trx
    .insertInto('legal_document_versions')
    .values({ document_kind: kind, document_version: entry.version, content_sha256: entry.sha256 })
    .returning('published_at')
    .executeTakeFirstOrThrow();
  const publishedAt = new Date(inserted.published_at).toISOString();

  return {
    kind,
    version: entry.version,
    sha256: entry.sha256,
    approval: cmd.approval,
    publishedAt,
    operator: cmd.operator,
    supersededVersion: current?.document_version ?? null,
    reconsentAdr: cmd.reconsentAdr,
    publicationLogRow: publicationLogRow(kind, entry.version, entry.sha256, cmd.approval, publishedAt, cmd.operator),
  };
}

/**
 * Security review S2 — the lawyer's approval date has no DB column; its evidence
 * is the "Yayın kaydı" table in docs/legal/README.md (signed approval kept
 * offline). The script prints exactly the row to paste there. An owner-only
 * approval (ADR-057 Amd 2026-12-08) is written as "YOK — ürün sahibi onayı <date>"
 * in the "Hukukçu onayı" column, so the record can never read as a lawyer's approval.
 */
export function publicationLogRow(
  kind: LegalDocumentKind,
  version: string,
  sha256: string,
  approval: LegalApproval,
  publishedAt: string,
  operator: string,
): string {
  return `| ${kind} | ${version} | \`${sha256}\` | ${approvalCell(approval)} | ${publishedAt} | ${operator} |`;
}

/** "Hukukçu onayı" column: the lawyer's date, or an explicit "YOK" for an owner-only approval. */
export function approvalCell(approval: LegalApproval): string {
  return approval.by === 'lawyer'
    ? approval.date
    : `YOK — ürün sahibi onayı ${approval.date} (ADR-057 Amd 2026-12-08)`;
}

export interface LegalStatusView {
  readonly register: ReadonlyArray<{
    kind: string;
    version: string;
    sha256: string;
    publishedAt: string;
    supersededAt: string | null;
  }>;
  readonly kinds: ReadonlyArray<{
    kind: LegalDocumentKind;
    manifest: { version: string; sha256: string; file: string; fileState: FileState };
    registerCurrent: { version: string; sha256: string } | null;
    inSync: boolean;
  }>;
}

/** Read-only view: every register row + manifest vs current row, per kind. */
export async function readLegalStatus(db: Db, deps: LegalPublishDeps): Promise<LegalStatusView> {
  const rows = await db
    .selectFrom('legal_document_versions')
    .select(['document_kind', 'document_version', 'content_sha256', 'published_at', 'superseded_at'])
    .orderBy('document_kind')
    .orderBy('published_at')
    .execute();
  const kinds: Array<LegalStatusView['kinds'][number]> = [];
  for (const kind of LEGAL_DOCUMENT_KINDS) {
    const entry = deps.manifest[kind];
    const current = rows.find((r) => r.document_kind === kind && r.superseded_at === null);
    const registerCurrent =
      current === undefined ? null : { version: current.document_version, sha256: current.content_sha256 };
    const fileState = (await checkManifestFile(kind, deps)).state;
    kinds.push({
      kind,
      manifest: { version: entry.version, sha256: entry.sha256, file: entry.file, fileState },
      registerCurrent,
      inSync: registerCurrent?.version === entry.version && registerCurrent.sha256 === entry.sha256,
    });
  }
  return {
    register: rows.map((r) => ({
      kind: r.document_kind,
      version: r.document_version,
      sha256: r.content_sha256,
      publishedAt: new Date(r.published_at).toISOString(),
      supersededAt: r.superseded_at === null ? null : new Date(r.superseded_at).toISOString(),
    })),
    kinds,
  };
}

class DryRunRollback extends Error {
  constructor(readonly result: PublishResult) {
    super('dry-run rollback');
  }
}

/** Runs one command; `publish --dry-run` always rolls back. */
export async function runLegalPublishCommand(
  db: Db,
  cmd: LegalPublishCommand,
  deps: LegalPublishDeps,
): Promise<LegalStatusView | PublishResult> {
  if (cmd.mode === 'status') return readLegalStatus(db, deps);
  try {
    return await db.transaction().execute(async (trx) => {
      const result = await publishLegalDocument(trx, cmd, deps);
      if (cmd.dryRun) throw new DryRunRollback(result);
      return result;
    });
  } catch (err) {
    if (err instanceof DryRunRollback) return err.result;
    throw err;
  }
}

async function main(): Promise<void> {
  const cmd = parseLegalPublishArgs(process.argv.slice(2));
  const db = createKysely(createPool({ connectionString: resolveMigratorConnectionString(process.env), max: 1 }));
  try {
    await assertBypassRlsRole(db);
    await assertRegisterOwnerRole(db);
    // apps/api/scripts → release (or repo) root, which carries docs/legal.
    const rootDir = fileURLToPath(new URL('../../..', import.meta.url));
    const result = await runLegalPublishCommand(db, cmd, { manifest: LEGAL_DOCUMENTS, rootDir });
    const note = cmd.mode === 'status' ? '' : cmd.dryRun ? ' (DRY-RUN — hiçbir şey yazılmadı)' : ' — kütüğe yazıldı';
    console.log(`[legal-publish] ${cmd.mode} tamam${note}.`);
    console.log(JSON.stringify(result, null, 2));
    if (cmd.mode === 'publish' && cmd.approval.by === 'owner_without_lawyer') {
      console.log(
        `[legal-publish] DİKKAT: hukukçu onayı yok — ürün sahibi onayı ${cmd.approval.date} ile geçici yayın ` +
          '(ADR-057 Amd 2026-12-08); hukukçu incelemesinden sonra yeni sürüm + yeniden onay gerekir.',
      );
    }
    if (cmd.mode === 'publish' && !cmd.dryRun && 'publicationLogRow' in result) {
      console.log('[legal-publish] ZORUNLU: şu satırı docs/legal/README.md "Yayın kaydı" tablosuna ekleyin:');
      console.log(result.publicationLogRow);
    }
  } finally {
    await db.destroy();
  }
}

const isDirectRun = process.argv[1]?.endsWith('legal-publish.ts') === true;
if (isDirectRun) {
  main().catch((err: unknown) => {
    if (err instanceof LegalPublishRefusedError || err instanceof BootstrapRefusedError) {
      // The shared role checks word their messages for bootstrap; keep one prefix.
      const message = err.message.replace(/^\[bootstrap\] reddedildi: /, '');
      console.error(`[legal-publish] reddedildi: ${message}`);
    } else {
      console.error('[legal-publish] hata:', err instanceof Error ? err.message : String(err));
    }
    process.exit(1);
  });
}
