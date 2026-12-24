import { describe, expect, it } from 'vitest';
import { passwordResetUrl } from './passwordResetUrl';

const ORIGIN = 'https://pos.example.test';

describe('passwordResetUrl (ADR-061 K6)', () => {
  it('carries a normalised business code', () => {
    expect(passwordResetUrl(ORIGIN, ' LEZZET-PİDE ')).toBe(`${ORIGIN}/sifremi-unuttum?isletme=lezzet-pide`);
  });

  it.each(['', '   ', 'a b', 'x&y=1', 'ali@example.com'])('leaves an empty or unusable code out (%j)', (slug) => {
    expect(passwordResetUrl(ORIGIN, slug)).toBe(`${ORIGIN}/sifremi-unuttum`);
  });
});
