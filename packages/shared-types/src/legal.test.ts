import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  LEGAL_DOCUMENT_KINDS,
  LEGAL_DOCUMENTS,
  LegalDocumentVersionSchema,
  SignupConsentsSchema,
  isDraftLegalText,
} from './legal.js';

/**
 * ADR-057 K3.1/K3.2 — the manifest digest is the real digest of the file's raw
 * bytes; legal files are LF-only; a published (or placeholder) file NEVER
 * changes — every file under `docs/legal/<kind>/` is pinned below. Adding a file
 * means adding a line here; changing one means a new version instead.
 * K6.1 — `SignupConsentsSchema` (the `p_consents` contract with ADR-055).
 */

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const LEGAL_DIR = join(REPO_ROOT, 'docs', 'legal');

/** Repo-relative path → SHA-256 of raw bytes. Never edit a line; only add. */
const PUBLISHED_DIGESTS: Readonly<Record<string, string>> = {
  'docs/legal/privacy_notice/2026-12-03.md': '22ef925eae0f0a54b7c48ec8690d75d3ac3899bd5368c8948203550f5930ba1e',
  'docs/legal/terms/2026-12-03.md': '6fbdc11fb2d251dc4406bfee6f2e2d6e5558407ee05afea99feef0089bb1ccdb',
};

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function legalVersionFiles(): string[] {
  const files: string[] = [];
  for (const kind of LEGAL_DOCUMENT_KINDS) {
    for (const name of readdirSync(join(LEGAL_DIR, kind))) files.push(`docs/legal/${kind}/${name}`);
  }
  return files.sort();
}

describe('docs/legal ↔ LEGAL_DOCUMENTS manifest (ADR-057 K3)', () => {
  it('manifest digest = SHA-256 of the file raw bytes, for every kind', () => {
    for (const kind of LEGAL_DOCUMENT_KINDS) {
      const entry = LEGAL_DOCUMENTS[kind];
      expect(entry.file).toBe(`docs/legal/${kind}/${entry.version}.md`);
      expect(LegalDocumentVersionSchema.safeParse(entry.version).success).toBe(true);
      const actual = sha256(readFileSync(join(REPO_ROOT, entry.file)));
      expect(actual, `${entry.file}: manifest özeti dosyanın gerçek özetiyle uyuşmuyor`).toBe(entry.sha256);
    }
  });

  it('every legal file is LF-only (no CR byte) — CRLF would change the digest per machine', () => {
    for (const file of [...legalVersionFiles(), 'docs/legal/README.md']) {
      const bytes = readFileSync(join(REPO_ROOT, file));
      expect(bytes.includes(0x0d), `${file} CR (\\r) baytı içeriyor`).toBe(false);
    }
  });

  it('every file under docs/legal/<kind>/ is pinned and unchanged (published files never change)', () => {
    const files = legalVersionFiles();
    expect(files, 'docs/legal altında yeni/eksik dosya: PUBLISHED_DIGESTS listesine satır ekleyin').toEqual(
      Object.keys(PUBLISHED_DIGESTS).sort(),
    );
    for (const file of files) {
      expect(sha256(readFileSync(join(REPO_ROOT, file))), `${file} değişmiş — yeni sürüm dosyası açın`).toBe(
        PUBLISHED_DIGESTS[file],
      );
    }
  });

  it('docs/legal holds only README.md and one directory per kind; version files are named <version>.md', () => {
    const top = readdirSync(LEGAL_DIR).sort();
    expect(top).toEqual(['README.md', ...LEGAL_DOCUMENT_KINDS].sort());
    for (const kind of LEGAL_DOCUMENT_KINDS) {
      expect(statSync(join(LEGAL_DIR, kind)).isDirectory()).toBe(true);
    }
    for (const file of legalVersionFiles()) {
      const name = file.split('/').at(-1) ?? '';
      expect(name.endsWith('.md'), file).toBe(true);
      expect(LegalDocumentVersionSchema.safeParse(name.slice(0, -3)).success, file).toBe(true);
    }
  });

  // Deliberately pins TODAY's state. When the lawyer's text lands (ADR-057 PR-3) the
  // manifest points at a non-draft file and this assertion must be removed/inverted.
  it('today both manifest entries are TASLAK placeholders (nothing publishable yet, ADR-057 S5)', () => {
    for (const kind of LEGAL_DOCUMENT_KINDS) {
      const text = readFileSync(join(REPO_ROOT, LEGAL_DOCUMENTS[kind].file), 'utf8');
      expect(isDraftLegalText(text)).toBe(true);
    }
  });
});

describe('isDraftLegalText', () => {
  it('detects the marker anywhere, not only on the first line', () => {
    expect(isDraftLegalText('<!-- TASLAK -->\n# Metin')).toBe(true);
    expect(isDraftLegalText('# Metin\n\n<!-- TASLAK -->\n')).toBe(true);
    expect(isDraftLegalText('# Metin\n\nTaslak değil.\n')).toBe(false);
  });

  it('detects any spelling: no spaces, lower case, extra spaces, NBSP, decomposed text around it', () => {
    for (const marker of ['<!--TASLAK-->', '<!-- taslak -->', '<!--  TASLAK -->', '<!-- TASLAK -->', '<!--\tTaslak\n-->']) {
      expect(isDraftLegalText(`# Metin\n${marker}\n`), JSON.stringify(marker)).toBe(true);
    }
    expect(isDraftLegalText('Şözleşme <!-- TASLAK -->')).toBe(true);
    expect(isDraftLegalText('<!-- TASLAK değil -->')).toBe(false);
  });
});

describe('SignupConsentsSchema (ADR-057 K6.1)', () => {
  const HEX_A = 'a'.repeat(64);
  const HEX_B = 'b'.repeat(64);
  const terms = { kind: 'terms', version: '2027-01-15', sha256: HEX_A };
  const privacy = { kind: 'privacy_notice', version: '2027-01-15.2', sha256: HEX_B };

  it('accepts exactly one item per kind, in any order', () => {
    expect(SignupConsentsSchema.safeParse([terms, privacy]).success).toBe(true);
    expect(SignupConsentsSchema.safeParse([privacy, terms]).success).toBe(true);
  });

  it('refuses 1 or 3 items, and the same kind twice', () => {
    expect(SignupConsentsSchema.safeParse([terms]).success).toBe(false);
    expect(SignupConsentsSchema.safeParse([terms, privacy, terms]).success).toBe(false);
    expect(SignupConsentsSchema.safeParse([terms, { ...terms, sha256: HEX_B }]).success).toBe(false);
  });

  it('refuses an extra or missing key (exact key set)', () => {
    expect(SignupConsentsSchema.safeParse([{ ...terms, accepted: true }, privacy]).success).toBe(false);
    const { sha256: _omit, ...noDigest } = terms;
    expect(SignupConsentsSchema.safeParse([noDigest, privacy]).success).toBe(false);
  });

  it('refuses a bad digest (upper-case, short, non-hex) and a bad version / unknown kind', () => {
    for (const sha256 of ['A'.repeat(64), 'a'.repeat(63), 'g'.repeat(64)]) {
      expect(SignupConsentsSchema.safeParse([{ ...terms, sha256 }, privacy]).success).toBe(false);
    }
    for (const version of ['2027-1-15', '2027-01-15.', 'v1', '2027-01-15.x']) {
      expect(SignupConsentsSchema.safeParse([{ ...terms, version }, privacy]).success).toBe(false);
    }
    expect(SignupConsentsSchema.safeParse([{ ...terms, kind: 'marketing' }, privacy]).success).toBe(false);
  });

  it('refuses a payload larger than 1 KB before parsing items', () => {
    const padded = [{ ...terms, note: 'x'.repeat(2000) }, privacy];
    const result = SignupConsentsSchema.safeParse(padded);
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toContain('1024 bytes');
  });

  it('size limit is exactly 1024 UTF-8 bytes (multi-byte ş counts 2) — measured before item parsing', () => {
    const base = JSON.stringify([{ ...terms, pad: '' }, privacy]);
    // Mostly 'ş' (2 bytes each), topped up with ASCII to land exactly on 1024 / 1025.
    const n = Math.floor((1024 - Buffer.byteLength(base)) / 2);
    const at1024 = [{ ...terms, pad: 'ş'.repeat(n) + 'x'.repeat(1024 - Buffer.byteLength(base) - 2 * n) }, privacy];
    const at1025 = [{ ...terms, pad: 'ş'.repeat(n) + 'x'.repeat(1025 - Buffer.byteLength(base) - 2 * n) }, privacy];
    expect(Buffer.byteLength(JSON.stringify(at1024))).toBe(1024);
    expect(Buffer.byteLength(JSON.stringify(at1025))).toBe(1025);
    // Both fail overall (extra key), but only 1025 fails on SIZE.
    const sizeIssue = (value: unknown) =>
      SignupConsentsSchema.safeParse(value).error?.issues.some((i) => i.message.includes('1024 bytes')) ?? false;
    expect(sizeIssue(at1024)).toBe(false);
    expect(sizeIssue(at1025)).toBe(true);
  });

  it('unserialisable input (BigInt, circular) → a failed parse, never a throw', () => {
    const circular: Record<string, unknown> = { ...terms };
    circular['self'] = circular;
    for (const value of [[{ ...terms, sha256: 1n }, privacy], [circular, privacy]]) {
      expect(() => SignupConsentsSchema.safeParse(value)).not.toThrow();
      expect(SignupConsentsSchema.safeParse(value).success).toBe(false);
    }
  });

  it('refuses null / string items, trailing newline in version or digest, numeric version', () => {
    for (const value of [
      [null, null],
      [terms, 'x'],
      [{ ...terms, version: '2027-01-15\n' }, privacy],
      [{ ...terms, sha256: `${HEX_A}\n` }, privacy],
      [{ ...terms, version: 20270115 }, privacy],
    ]) {
      expect(SignupConsentsSchema.safeParse(value).success, JSON.stringify(value)).toBe(false);
    }
  });

  it('refuses non-arrays', () => {
    for (const value of [null, {}, 'terms', { 0: terms, 1: privacy }]) {
      expect(SignupConsentsSchema.safeParse(value).success).toBe(false);
    }
  });
});
