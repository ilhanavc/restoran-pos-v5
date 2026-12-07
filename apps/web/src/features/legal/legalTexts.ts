import { LEGAL_DOCUMENTS, type LegalDocumentKind } from '@restoran-pos/shared-types';

/**
 * ADR-057 K3.1 — the web signup page shows the legal texts straight from the
 * canonical files (`docs/legal/<kind>/<version>.md`), bundled at build time with
 * Vite's `?raw` import. The text the user reads is therefore byte-for-byte the
 * file whose SHA-256 the consent carries (`legalTexts.test.ts` pins that).
 *
 * The glob covers every version so the manifest alone decides which one is
 * current — publishing a new version needs no change here.
 */
const RAW_FILES = import.meta.glob<string>('../../../../../docs/legal/*/*.md', {
  query: '?raw',
  import: 'default',
  eager: true,
});

/** Glob keys are relative to this file; manifest paths are repo-relative. */
const REPO_ROOT_PREFIX = '../../../../../';

/** Raw text of the current version of `kind`, or `null` if the file is missing from the bundle. */
export function currentLegalText(kind: LegalDocumentKind): string | null {
  return RAW_FILES[`${REPO_ROOT_PREFIX}${LEGAL_DOCUMENTS[kind].file}`] ?? null;
}
