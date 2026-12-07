import { describe, expect, it } from 'vitest';
import { LEGAL_DOCUMENT_KINDS, LEGAL_DOCUMENTS } from '@restoran-pos/shared-types';
import { currentLegalText } from './legalTexts';

/**
 * ADR-057 K3.1 — the text the signup page shows must be byte-for-byte the file
 * whose SHA-256 the consent records. The bundled `?raw` string is hashed as
 * UTF-8 and compared with the manifest: a BOM, a line-ending conversion or a
 * wrong glob path turns this red.
 */
async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

describe('currentLegalText (ADR-057 K3.1)', () => {
  it.each(LEGAL_DOCUMENT_KINDS)('bundles the current %s file exactly as hashed in the manifest', async (kind) => {
    const text = currentLegalText(kind);

    expect(text).not.toBeNull();
    expect(await sha256Hex(text ?? '')).toBe(LEGAL_DOCUMENTS[kind].sha256);
  });
});
