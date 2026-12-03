import { z } from 'zod';

/**
 * ADR-057 — legal texts shown to subscribers at signup (terms + privacy notice).
 *
 * `LEGAL_DOCUMENTS` is the single source of the "current version" for the API
 * and the web app (K3.2). The canonical text lives in `docs/legal/<kind>/<version>.md`;
 * the proof of WHICH text was accepted is the SHA-256 of that file's raw bytes.
 * The DB register (`legal_document_versions`, mig 078) is written only by
 * `apps/api/scripts/legal-publish.ts` (K3.3). Flow: file → manifest → register.
 *
 * Changing a published file is forbidden — a change is a new file + new version;
 * `legal.test.ts` pins every file's digest.
 */

/** Same set as the mig 078 CHECK `legal_document_versions_kind_check`. */
export const LEGAL_DOCUMENT_KINDS = ['terms', 'privacy_notice'] as const;
export const LegalDocumentKindSchema = z.enum(LEGAL_DOCUMENT_KINDS);
export type LegalDocumentKind = z.infer<typeof LegalDocumentKindSchema>;

/** Same pattern as the mig 078 CHECK `legal_document_versions_version_format` (publication date). */
export const LegalDocumentVersionSchema = z.string().regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}(\.[0-9]+)?$/);

/** Lower-case hex SHA-256, as stored in `content_sha256`. */
export const Sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/);

export interface LegalDocumentManifestEntry {
  readonly version: string;
  readonly sha256: string;
  /** Repo-relative path, always `docs/legal/<kind>/<version>.md`. */
  readonly file: string;
}

export type LegalDocumentManifest = Readonly<Record<LegalDocumentKind, LegalDocumentManifestEntry>>;

/**
 * Current version per kind. Today both entries point at `TASLAK` placeholders:
 * `legal-publish.ts` refuses them, so the register stays empty and signup cannot
 * complete (K3.4, ADR-057 S5) until the lawyer's texts arrive.
 */
export const LEGAL_DOCUMENTS: LegalDocumentManifest = {
  terms: {
    version: '2026-12-03',
    sha256: '6fbdc11fb2d251dc4406bfee6f2e2d6e5558407ee05afea99feef0089bb1ccdb',
    file: 'docs/legal/terms/2026-12-03.md',
  },
  privacy_notice: {
    version: '2026-12-03',
    sha256: '22ef925eae0f0a54b7c48ec8690d75d3ac3899bd5368c8948203550f5930ba1e',
    file: 'docs/legal/privacy_notice/2026-12-03.md',
  },
};

/** Canonical spelling of the draft marker written into placeholder files. */
export const LEGAL_DRAFT_MARKER = '<!-- TASLAK -->';

/**
 * Any spelling of the marker (spacing incl. NBSP, letter case) on NFC text:
 * a hand-typed `<!--TASLAK-->` must refuse publication just like the canonical one.
 */
const DRAFT_MARKER_RE = /<!--\s*TASLAK\s*-->/iu;

/** A text carrying the marker anywhere is a draft and can never be published (K3.4). */
export function isDraftLegalText(text: string): boolean {
  return DRAFT_MARKER_RE.test(text.normalize('NFC'));
}

/** K6.1 — total size limit of the `p_consents` payload. */
export const SIGNUP_CONSENTS_MAX_BYTES = 1024;

export const SignupConsentItemSchema = z
  .object({
    kind: LegalDocumentKindSchema,
    version: LegalDocumentVersionSchema,
    sha256: Sha256HexSchema,
  })
  .strict();
export type SignupConsentItem = z.infer<typeof SignupConsentItemSchema>;

/**
 * ADR-057 K6.1 — exactly two items (one per kind), exact key set, ≤ 1 KB.
 * The size is measured on the raw input first, so an oversized body is refused
 * before any element is parsed.
 */
export const SignupConsentsSchema = z
  .custom<unknown>((value) => jsonByteLength(value) <= SIGNUP_CONSENTS_MAX_BYTES, {
    message: `consents must be at most ${SIGNUP_CONSENTS_MAX_BYTES} bytes`,
  })
  .pipe(
    z
      .array(SignupConsentItemSchema)
      .length(LEGAL_DOCUMENT_KINDS.length)
      .refine((items) => new Set(items.map((item) => item.kind)).size === items.length, {
        message: 'each document kind must appear exactly once',
      }),
  );
export type SignupConsents = z.infer<typeof SignupConsentsSchema>;

/** UTF-8 length of the JSON form; anything that cannot be serialised counts as too large. */
function jsonByteLength(value: unknown): number {
  try {
    const json = JSON.stringify(value);
    return json === undefined ? 0 : new TextEncoder().encode(json).length;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}
