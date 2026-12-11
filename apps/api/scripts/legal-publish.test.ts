/**
 * ADR-057 PR-2 — legal text register script (`scripts/legal-publish.ts`).
 *
 * Unit: argument parsing (strict flags, approval date, ADR id, operator handle).
 * Integration (real DB, the superuser pool standing in for `migrator`): every
 * refusal the ADR and the security review name (TASLAK in any spelling, invalid
 * UTF-8, symlink, digest ≠ manifest, malformed manifest, second version without
 * `--reconsent-adr`, same or superseded version again) and the happy paths.
 *
 * 🔴 Register rows are IMMUTABLE (mig 078 triggers): no test may ever commit
 * one. Every writing test runs inside a transaction that is always rolled back;
 * the real runner is only called with `--dry-run` or on a refusal; spawned CLI
 * publish runs always pass `--dry-run`.
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Kysely } from 'kysely';
import { createPool, createKysely, type DB } from '@restoran-pos/db';
import {
  LEGAL_DOCUMENT_KINDS,
  LEGAL_DOCUMENTS,
  isDraftLegalText,
  type LegalDocumentKind,
  type LegalDocumentManifest,
} from '@restoran-pos/shared-types';
import {
  LegalPublishRefusedError,
  parseLegalPublishArgs,
  publicationLogRow,
  publishLegalDocument,
  readLegalStatus,
  runLegalPublishCommand,
  type LegalPublishCommand,
  type LegalPublishDeps,
} from './legal-publish.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const HAS_DB = DATABASE_URL !== undefined && DATABASE_URL.length > 0;
const NOW = new Date('2026-12-03T10:00:00Z');

describe('parseLegalPublishArgs', () => {
  const base = ['publish', '--kind', 'terms', '--approved-by-lawyer', '2026-12-01', '--operator', 'ilhan'];

  it('parses status and publish (with and without --reconsent-adr / --dry-run)', () => {
    expect(parseLegalPublishArgs(['status'], NOW)).toEqual({ mode: 'status' });
    expect(parseLegalPublishArgs(base, NOW)).toEqual({
      mode: 'publish', kind: 'terms', approval: { by: 'lawyer', date: '2026-12-01' }, reconsentAdr: null,
      operator: 'ilhan',
      dryRun: false,
    });
    expect(parseLegalPublishArgs([...base, '--reconsent-adr', 'ADR-061', '--dry-run'], NOW)).toMatchObject({
      reconsentAdr: 'ADR-061', dryRun: true,
    });
  });

  it('a misspelt / unknown / repeated flag is REFUSED — a typo never turns a dry-run into a write', () => {
    for (const typo of ['--dryrun', '–dry-run', '--dry_run', '--force', '--approved_by_lawyer']) {
      expect(() => parseLegalPublishArgs([...base, typo], NOW)).toThrow('Tanınmayan argüman');
    }
    expect(() => parseLegalPublishArgs([...base, '--kind', 'privacy_notice'], NOW)).toThrow('iki kez');
    expect(() => parseLegalPublishArgs([...base, '--dry-run', '--dry-run'], NOW)).toThrow('iki kez');
    expect(() => parseLegalPublishArgs(['status', '--dry-run'], NOW)).toThrow('Tanınmayan argüman');
    expect(() => parseLegalPublishArgs(['status', '--kind', 'terms'], NOW)).toThrow('Tanınmayan argüman');
  });

  it('refuses unknown mode, missing/unknown kind, flag without value', () => {
    expect(() => parseLegalPublishArgs(['delete'], NOW)).toThrow('Kip');
    expect(() => parseLegalPublishArgs([], NOW)).toThrow('Kip');
    expect(() => parseLegalPublishArgs(['publish', '--approved-by-lawyer', '2026-12-01'], NOW)).toThrow('--kind zorunlu');
    expect(() =>
      parseLegalPublishArgs(['publish', '--kind', 'marketing', '--approved-by-lawyer', '2026-12-01'], NOW),
    ).toThrow('--kind');
    expect(() => parseLegalPublishArgs(['publish', '--approved-by-lawyer', '2026-12-01', '--kind'], NOW)).toThrow(
      'bir değer bekliyor',
    );
    // A value-less flag in the middle shifts the next token into a "flag" slot → still refused.
    expect(() => parseLegalPublishArgs(['publish', '--kind', '--approved-by-lawyer', '2026-12-01'], NOW)).toThrow(
      LegalPublishRefusedError,
    );
  });

  it('--approved-by-lawyer is required, a real date, and not in the future (Istanbul calendar)', () => {
    const withDate = (d: string) => ['publish', '--kind', 'terms', '--approved-by-lawyer', d, '--operator', 'ilhan'];
    for (const bad of ['2026-02-30', '2026-13-01', '01.12.2026', '2026-12-1', 'dün']) {
      expect(() => parseLegalPublishArgs(withDate(bad), NOW)).toThrow('--approved-by-lawyer geçerli bir tarih');
    }
    expect(() => parseLegalPublishArgs(withDate('2026-12-04'), NOW)).toThrow('gelecekte');
    // 2026-12-03T22:30Z is already 2026-12-04 in Istanbul (UTC+3).
    const lateEvening = new Date('2026-12-03T22:30:00Z');
    expect(parseLegalPublishArgs(withDate('2026-12-04'), lateEvening)).toMatchObject({
      approval: { by: 'lawyer', date: '2026-12-04' },
    });
  });

  describe('approval flag: exactly one of lawyer / owner-without-lawyer (ADR-057 Amd 2026-12-08)', () => {
    const noApproval = ['publish', '--kind', 'terms', '--operator', 'ilhan'];
    const owner = (d: string) => [...noApproval, '--owner-approved-without-lawyer', d];

    it('neither flag → refused', () => {
      expect(() => parseLegalPublishArgs(noApproval, NOW)).toThrow('Onay zorunlu');
    });

    it('both flags → refused (an owner approval never sits next to a lawyer date)', () => {
      expect(() => parseLegalPublishArgs([...owner('2026-12-01'), '--approved-by-lawyer', '2026-12-01'], NOW)).toThrow(
        'birlikte verilemez',
      );
    });

    it('owner flag alone → accepted as an owner-only approval', () => {
      expect(parseLegalPublishArgs(owner('2026-12-01'), NOW)).toEqual({
        mode: 'publish', kind: 'terms', approval: { by: 'owner_without_lawyer', date: '2026-12-01' },
        reconsentAdr: null, operator: 'ilhan', dryRun: false,
      });
    });

    it('owner flag with a bad or future date → refused', () => {
      for (const bad of ['2026-02-30', '08.12.2026', 'bugün']) {
        expect(() => parseLegalPublishArgs(owner(bad), NOW)).toThrow(
          '--owner-approved-without-lawyer geçerli bir tarih',
        );
      }
      expect(() => parseLegalPublishArgs(owner('2026-12-04'), NOW)).toThrow('gelecekte');
      expect(() => parseLegalPublishArgs([...noApproval, '--owner-approved-without-lawyer'], NOW)).toThrow(
        'bir değer bekliyor',
      );
    });
  });

  it('--reconsent-adr must look like ADR-NNN', () => {
    for (const bad of ['61', 'ADR-61', 'adr-061', 'ADR-0611']) {
      expect(() => parseLegalPublishArgs([...base, '--reconsent-adr', bad], NOW)).toThrow('ADR-NNN');
    }
  });

  it('--operator is required and must be a short handle, never a full name', () => {
    expect(() => parseLegalPublishArgs(base.slice(0, 5), NOW)).toThrow('--operator zorunlu');
    for (const bad of ['İlhan Avcı', 'Ilhan', 'i', 'ilhan@example.com']) {
      expect(() => parseLegalPublishArgs([...base.slice(0, 5), '--operator', bad], NOW)).toThrow('--operator kısa ad');
    }
  });
});

describe('publicationLogRow (security review S2)', () => {
  it('prints exactly one markdown row for the README "Yayın kaydı" table', () => {
    const lawyer = { by: 'lawyer', date: '2027-01-14' } as const;
    expect(publicationLogRow('terms', '2027-01-15', 'a'.repeat(64), lawyer, '2027-01-15T08:00:00.000Z', 'ilhan')).toBe(
      `| terms | 2027-01-15 | \`${'a'.repeat(64)}\` | 2027-01-14 | 2027-01-15T08:00:00.000Z | ilhan |`,
    );
  });

  it('owner-only approval: the "Hukukçu onayı" column says YOK — never a lawyer date (Amd 2026-12-08)', () => {
    const owner = { by: 'owner_without_lawyer', date: '2026-12-08' } as const;
    expect(publicationLogRow('privacy_notice', '2026-12-08', 'b'.repeat(64), owner, '2026-12-08T09:00:00.000Z', 'ilhan'))
      .toBe(
        `| privacy_notice | 2026-12-08 | \`${'b'.repeat(64)}\` | YOK — ürün sahibi onayı 2026-12-08 (ADR-057 Amd 2026-12-08) ` +
          '| 2026-12-08T09:00:00.000Z | ilhan |',
      );
  });
});

// ── fixture texts (temp dir; the real docs/legal is never touched) ─────────

const APPROVED_V1 = '# Abonelik Sözleşmesi\n\nOnaylı test metni, sürüm 1.\n';
const APPROVED_V2 = '# Abonelik Sözleşmesi\n\nOnaylı test metni, sürüm 2.\n';
const DRAFT = '<!-- TASLAK -->\n# Aydınlatma Metni\n\nTaslak.\n';
const DRAFT_LOWER = '# Aydınlatma Metni\n\n<!--taslak-->\n';
const INVALID_UTF8 = Buffer.from([0x23, 0x20, 0xff, 0xfe, 0x0a]);
const V1 = '2026-11-01';
const V2 = '2026-11-02';
const V3 = '2026-11-03'; // holds V1's bytes: "only the version differs"
const V_LOWER = '2026-11-04';
const V_BAD_UTF8 = '2026-11-05';
const V_LINK = '2026-11-06';

function sha256(content: string | Buffer): string {
  return createHash('sha256').update(typeof content === 'string' ? Buffer.from(content, 'utf8') : content).digest('hex');
}

function entry(kind: LegalDocumentKind, version: string, content: string | Buffer) {
  return { version, sha256: sha256(content), file: `docs/legal/${kind}/${version}.md` };
}

function publishCmd(
  kind: LegalDocumentKind,
  reconsentAdr: string | null = null,
): Extract<LegalPublishCommand, { mode: 'publish' }> {
  return {
    mode: 'publish', kind, approval: { by: 'lawyer', date: '2026-12-01' }, reconsentAdr, operator: 'ilhan', dryRun: false,
  };
}

class Rollback extends Error {}

describe.skipIf(!HAS_DB)('legal-publish — register writes under a BYPASSRLS owner role (always rolled back)', () => {
  let db: Kysely<DB>;
  let rootDir: string;
  let hasSymlink = false;

  /** Runs `fn` in a transaction that is ALWAYS rolled back — register rows cannot be deleted later. */
  async function withRollback(fn: (trx: Kysely<DB>) => Promise<void>): Promise<void> {
    try {
      await db.transaction().execute(async (trx) => {
        await fn(trx);
        throw new Rollback('rollback');
      });
    } catch (err) {
      if (err instanceof Rollback) return;
      throw err;
    }
  }

  function deps(manifest: Partial<Record<LegalDocumentKind, ReturnType<typeof entry>>>): LegalPublishDeps {
    const full: LegalDocumentManifest = {
      terms: manifest.terms ?? entry('terms', V1, APPROVED_V1),
      privacy_notice: manifest.privacy_notice ?? entry('privacy_notice', V1, DRAFT),
    };
    return { manifest: full, rootDir };
  }

  async function registerRows(trx: Kysely<DB>, kind: LegalDocumentKind) {
    return trx
      .selectFrom('legal_document_versions')
      .select(['document_version', 'content_sha256', 'superseded_at'])
      .where('document_kind', '=', kind)
      .orderBy('published_at')
      .orderBy('document_version')
      .execute();
  }

  beforeAll(async () => {
    db = createKysely(createPool({ connectionString: DATABASE_URL ?? '', max: 2 }));
    rootDir = mkdtempSync(join(tmpdir(), 'legal-publish-'));
    const termsDir = join(rootDir, 'docs', 'legal', 'terms');
    const privacyDir = join(rootDir, 'docs', 'legal', 'privacy_notice');
    mkdirSync(termsDir, { recursive: true });
    mkdirSync(privacyDir, { recursive: true });
    writeFileSync(join(termsDir, `${V1}.md`), APPROVED_V1);
    writeFileSync(join(termsDir, `${V2}.md`), APPROVED_V2);
    writeFileSync(join(termsDir, `${V3}.md`), APPROVED_V1);
    writeFileSync(join(privacyDir, `${V1}.md`), DRAFT);
    writeFileSync(join(privacyDir, `${V_LOWER}.md`), DRAFT_LOWER);
    writeFileSync(join(privacyDir, `${V_BAD_UTF8}.md`), INVALID_UTF8);
    try {
      symlinkSync(join(termsDir, `${V1}.md`), join(termsDir, `${V_LINK}.md`), 'file');
      hasSymlink = true;
    } catch {
      hasSymlink = false; // Windows without symlink privilege
    }
    // The register must start empty in the test DB: nothing here ever commits.
    for (const kind of LEGAL_DOCUMENT_KINDS) expect(await registerRows(db, kind)).toEqual([]);
  });

  afterAll(async () => {
    rmSync(rootDir, { recursive: true, force: true });
    await db.destroy();
  });

  it('TASLAK text in any spelling → refused, nothing written (K3.4, review S1)', async () => {
    await withRollback(async (trx) => {
      await expect(publishLegalDocument(trx, publishCmd('privacy_notice'), deps({}))).rejects.toThrow(
        'TASLAK işaretli',
      );
      const lower = deps({ privacy_notice: entry('privacy_notice', V_LOWER, DRAFT_LOWER) });
      await expect(publishLegalDocument(trx, publishCmd('privacy_notice'), lower)).rejects.toThrow('TASLAK işaretli');
      expect(await registerRows(trx, 'privacy_notice')).toEqual([]);
    });
  });

  it('invalid UTF-8 file → refused (review S1)', async () => {
    await withRollback(async (trx) => {
      const bad = deps({ privacy_notice: entry('privacy_notice', V_BAD_UTF8, INVALID_UTF8) });
      await expect(publishLegalDocument(trx, publishCmd('privacy_notice'), bad)).rejects.toThrow('geçerli UTF-8 değil');
    });
  });

  it('symlinked file → refused (review S4)', async (ctx) => {
    if (!hasSymlink) ctx.skip();
    await withRollback(async (trx) => {
      const link = deps({ terms: entry('terms', V_LINK, APPROVED_V1) });
      await expect(publishLegalDocument(trx, publishCmd('terms'), link)).rejects.toThrow('sembolik bağlantı');
      expect(await registerRows(trx, 'terms')).toEqual([]);
    });
  });

  it('file digest ≠ manifest → refused; missing file → refused; malformed manifest → refused', async () => {
    await withRollback(async (trx) => {
      const wrong = { ...entry('terms', V1, APPROVED_V1), sha256: sha256('başka metin') };
      await expect(publishLegalDocument(trx, publishCmd('terms'), deps({ terms: wrong }))).rejects.toThrow(
        'özeti manifestle uyuşmuyor',
      );
      const missing = entry('terms', '2026-10-01', APPROVED_V1);
      await expect(publishLegalDocument(trx, publishCmd('terms'), deps({ terms: missing }))).rejects.toThrow(
        'bulunamadı',
      );
      const good = entry('terms', V1, APPROVED_V1);
      for (const bad of [
        { ...good, file: 'docs/legal/terms/../../../secret.md' },
        { ...good, version: '2026-11-1', file: 'docs/legal/terms/2026-11-1.md' },
        { ...good, sha256: good.sha256.toUpperCase() },
        { ...good, sha256: 'abc' },
      ]) {
        await expect(publishLegalDocument(trx, publishCmd('terms'), deps({ terms: bad }))).rejects.toThrow(
          'manifestteki terms kaydı bozuk',
        );
      }
      expect(await registerRows(trx, 'terms')).toEqual([]);
    });
  });

  it('--reconsent-adr on a FIRST publication → refused', async () => {
    await withRollback(async (trx) => {
      await expect(publishLegalDocument(trx, publishCmd('terms', 'ADR-061'), deps({}))).rejects.toThrow(
        'ilk yayında --reconsent-adr verilmez',
      );
    });
  });

  it('first publication → one current row + the README row; same version again → refused', async () => {
    await withRollback(async (trx) => {
      const result = await publishLegalDocument(trx, publishCmd('terms'), deps({}));
      expect(result).toMatchObject({ kind: 'terms', version: V1, sha256: sha256(APPROVED_V1), supersededVersion: null });
      expect(result.publicationLogRow).toBe(
        publicationLogRow('terms', V1, sha256(APPROVED_V1), { by: 'lawyer', date: '2026-12-01' }, result.publishedAt, 'ilhan'),
      );
      expect(await registerRows(trx, 'terms')).toEqual([
        { document_version: V1, content_sha256: sha256(APPROVED_V1), superseded_at: null },
      ]);
      await expect(publishLegalDocument(trx, publishCmd('terms', 'ADR-061'), deps({}))).rejects.toThrow(
        'zaten kütükte',
      );

      const status = await readLegalStatus(trx, deps({}));
      expect(status.kinds.find((k) => k.kind === 'terms')).toMatchObject({
        inSync: true,
        registerCurrent: { version: V1 },
        manifest: { fileState: 'ok' },
      });
      expect(status.kinds.find((k) => k.kind === 'privacy_notice')).toMatchObject({
        inSync: false,
        registerCurrent: null,
        manifest: { fileState: 'draft' },
      });
      // inSync needs BOTH version and digest: one differing field is enough to be false.
      const onlyVersion = await readLegalStatus(trx, deps({ terms: entry('terms', V3, APPROVED_V1) }));
      expect(onlyVersion.kinds.find((k) => k.kind === 'terms')?.inSync).toBe(false);
      const onlyDigest = await readLegalStatus(trx, deps({ terms: { ...entry('terms', V1, APPROVED_V1), sha256: 'e'.repeat(64) } }));
      expect(onlyDigest.kinds.find((k) => k.kind === 'terms')?.inSync).toBe(false);
    });
  });

  it('second version WITHOUT --reconsent-adr → refused, first stays current (K5.2)', async () => {
    await withRollback(async (trx) => {
      await publishLegalDocument(trx, publishCmd('terms'), deps({}));
      const v2 = deps({ terms: entry('terms', V2, APPROVED_V2) });
      await expect(publishLegalDocument(trx, publishCmd('terms'), v2)).rejects.toThrow('--reconsent-adr ADR-NNN');
      expect(await registerRows(trx, 'terms')).toEqual([
        { document_version: V1, content_sha256: sha256(APPROVED_V1), superseded_at: null },
      ]);
    });
  });

  it('second version WITH --reconsent-adr → old superseded, new current; the superseded one can never return', async () => {
    await withRollback(async (trx) => {
      await publishLegalDocument(trx, publishCmd('terms'), deps({}));
      const v2 = deps({ terms: entry('terms', V2, APPROVED_V2) });
      const result = await publishLegalDocument(trx, publishCmd('terms', 'ADR-061'), v2);
      expect(result).toMatchObject({ version: V2, supersededVersion: V1, reconsentAdr: 'ADR-061' });
      const rows = await registerRows(trx, 'terms');
      expect(rows).toHaveLength(2);
      expect(rows.find((r) => r.document_version === V1)?.superseded_at).not.toBeNull();
      expect(rows.find((r) => r.document_version === V2)?.superseded_at).toBeNull();
      await expect(publishLegalDocument(trx, publishCmd('terms', 'ADR-061'), deps({}))).rejects.toThrow('zaten kütükte');
    });
  });

  it('--dry-run through the real runner → result returned, NO row left', async () => {
    const result = await runLegalPublishCommand(db, { ...publishCmd('terms'), dryRun: true }, deps({}));
    expect(result).toMatchObject({ kind: 'terms', version: V1 });
    expect(await registerRows(db, 'terms')).toEqual([]);
  });

  it('a refusal through the real runner leaves nothing behind', async () => {
    await expect(runLegalPublishCommand(db, publishCmd('privacy_notice'), deps({}))).rejects.toBeInstanceOf(
      LegalPublishRefusedError,
    );
    expect(await registerRows(db, 'privacy_notice')).toEqual([]);
  });
});

describe.skipIf(!HAS_DB)('legal-publish CLI (spawned; publish ALWAYS with --dry-run)', { timeout: 60_000 }, () => {
  const require = createRequire(import.meta.url);
  const TSX_CLI = require.resolve('tsx/cli');
  const SCRIPT = fileURLToPath(new URL('./legal-publish.ts', import.meta.url));
  const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
  const TERMS = LEGAL_DOCUMENTS.terms;
  const PUBLISH_DRY = ['publish', '--kind', 'terms', '--approved-by-lawyer', '2026-12-01', '--operator', 'ilhan', '--dry-run'];
  const isDraft = (kind: LegalDocumentKind) =>
    isDraftLegalText(readFileSync(join(REPO_ROOT, LEGAL_DOCUMENTS[kind].file), 'utf8'));

  function runCli(env: Record<string, string>, args: readonly string[]) {
    const baseEnv: Record<string, string> = {};
    for (const key of ['PATH', 'Path', 'SystemRoot', 'TEMP', 'TMP', 'HOME', 'USERPROFILE']) {
      const value = process.env[key];
      if (value !== undefined) baseEnv[key] = value;
    }
    return spawnSync(process.execPath, [TSX_CLI, SCRIPT, ...args], {
      env: { ...baseEnv, ...env },
      encoding: 'utf8',
      timeout: 30_000,
    });
  }

  function asRole(role: string): string {
    const url = new URL(DATABASE_URL ?? '');
    url.searchParams.set('options', `-c role=${role}`);
    return url.toString();
  }

  const SUPERUSER_TEST = { MIGRATOR_DATABASE_URL: DATABASE_URL ?? '', NODE_ENV: 'test' };

  it('no MIGRATOR_DATABASE_URL → refused before connecting (no DATABASE_URL fallback)', () => {
    const r = runCli({ DATABASE_URL: DATABASE_URL ?? '' }, ['status']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('[legal-publish] reddedildi: MIGRATOR_DATABASE_URL tanımlı değil');
  });

  it('app_tenant role → refused by the BYPASSRLS preflight', () => {
    const r = runCli({ MIGRATOR_DATABASE_URL: asRole('app_tenant'), NODE_ENV: 'test' }, PUBLISH_DRY);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('BYPASSRLS değil');
  });

  it('a BYPASSRLS role that is not the owner (cron_purger) → refused: only migrator publishes', () => {
    const r = runCli({ MIGRATOR_DATABASE_URL: asRole('cron_purger'), NODE_ENV: 'test' }, PUBLISH_DRY);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('[legal-publish] reddedildi: bağlı rol "cron_purger" migrator değil');
  });

  it('a superuser is refused in production AND with NODE_ENV unset (fail-closed, review S3)', () => {
    const prod = runCli({ MIGRATOR_DATABASE_URL: DATABASE_URL ?? '', NODE_ENV: 'production' }, ['status']);
    expect(prod.status).toBe(1);
    expect(prod.stderr).toContain('süper kullanıcı');
    const unset = runCli({ MIGRATOR_DATABASE_URL: DATABASE_URL ?? '' }, ['status']);
    expect(unset.status).toBe(1);
    expect(unset.stderr).toContain('migrator değil');
  });

  it('status → read-only view of the real manifest; fileState draft for every TASLAK entry', () => {
    const r = runCli(SUPERUSER_TEST, ['status']);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('[legal-publish] status tamam.');
    const drafts = LEGAL_DOCUMENT_KINDS.filter(isDraft).length;
    expect(r.stdout.match(/"fileState": "draft"/g)?.length ?? 0).toBe(drafts);
  });

  it('publish --dry-run of the real manifest entry: refused while TASLAK, otherwise a dry run (never a write)', () => {
    const r = runCli(SUPERUSER_TEST, PUBLISH_DRY);
    // Today the entry is a TASLAK placeholder; once the lawyer text lands this takes the dry-run branch.
    if (isDraft('terms')) {
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(`[legal-publish] reddedildi: ${TERMS.file} TASLAK işaretli`);
    } else {
      expect(r.stdout).toContain('DRY-RUN');
    }
  });

  it('owner-approved publish (Amd 2026-12-08): TASLAK still refused; otherwise the run says "hukukçu onayı yok"', () => {
    const args = ['publish', '--kind', 'terms', '--owner-approved-without-lawyer', '2026-12-01', '--operator', 'ilhan',
      '--dry-run'];
    const r = runCli(SUPERUSER_TEST, args);
    if (isDraft('terms')) {
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(`[legal-publish] reddedildi: ${TERMS.file} TASLAK işaretli`);
    } else {
      expect(r.stdout).toContain('DRY-RUN');
      expect(r.stdout).toContain('hukukçu onayı yok');
    }
  });
});
