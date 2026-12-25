import { describe, expect, it } from 'vitest';
import { normalizeSlug, slugRateLimitKey } from './tenantResolution.js';

describe('normalizeSlug — rate-limit key cannot be split with padding', () => {
  // The login schema trims the whole value before resolving the tenant, so every
  // padded variant below signs in to the SAME business. Cutting to 32 characters
  // before trimming gave each amount of padding its own strict-limit bucket.
  it.each([0, 1, 23, 28, 31, 32, 200])('%i leading spaces → same key', (padding) => {
    expect(slugRateLimitKey(`${' '.repeat(padding)}dilan-pide`)).toBe('dilan-pide');
  });

  it('other whitespace the schema also trims → same key', () => {
    expect(slugRateLimitKey(`${'\t\n\u00a0'.repeat(10)}Dilan-Pide  `)).toBe('dilan-pide');
  });

  it('key length stays bounded for an oversized value', () => {
    expect(normalizeSlug(` ${'a'.repeat(1_000_000)}`)).toHaveLength(32);
  });
});
