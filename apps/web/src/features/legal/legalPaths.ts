import type { LegalDocumentKind } from '@restoran-pos/shared-types';

/**
 * Web paths of the two subscriber legal text pages (ADR-057), linked from the
 * signup consent boxes. Kept apart from `legalTexts.ts` so the router can use
 * them without pulling the bundled texts into the entry chunk.
 */
export const LEGAL_TEXT_PATHS: Readonly<Record<LegalDocumentKind, string>> = {
  terms: '/kayit/metin/kullanim-sozlesmesi',
  privacy_notice: '/kayit/metin/aydinlatma-metni',
};
