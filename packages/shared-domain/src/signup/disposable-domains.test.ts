import { describe, expect, it } from 'vitest';
import { DISPOSABLE_DOMAIN_COUNT, isDisposableEmailDomain } from './disposable-domains.js';

describe('isDisposableEmailDomain (ADR-055 K5.3)', () => {
  it('the vendored list loaded (thousands of entries, not an empty string)', () => {
    expect(DISPOSABLE_DOMAIN_COUNT).toBeGreaterThan(5_000);
  });

  it.each(['ali@mailinator.com', 'ali@yopmail.com', 'ali@guerrillamail.com'])('%s → disposable', (email) => {
    expect(isDisposableEmailDomain(email)).toBe(true);
  });

  it('matches a sub-domain of a listed domain', () => {
    expect(isDisposableEmailDomain('ali@eu.mailinator.com')).toBe(true);
    expect(isDisposableEmailDomain('ali@a.b.yopmail.com')).toBe(true);
  });

  it('is case-insensitive and ignores a trailing dot', () => {
    expect(isDisposableEmailDomain('Ali@MAILINATOR.COM')).toBe(true);
    expect(isDisposableEmailDomain('ali@mailinator.com.')).toBe(true);
  });

  it.each(['ali@gmail.com', 'ali@example.com', 'ali@restoran.com.tr', 'ali@hotmail.com'])(
    '%s → not disposable',
    (email) => {
      expect(isDisposableEmailDomain(email)).toBe(false);
    },
  );

  it('does not match on a suffix that is not a whole label (mymailinator.example)', () => {
    expect(isDisposableEmailDomain('ali@mymailinator.example')).toBe(false);
  });

  it('never matches the bare TLD and refuses malformed input as "not disposable"', () => {
    expect(isDisposableEmailDomain('ali@com')).toBe(false);
    expect(isDisposableEmailDomain('no-at-sign')).toBe(false);
    expect(isDisposableEmailDomain('ali@')).toBe(false);
  });
});
