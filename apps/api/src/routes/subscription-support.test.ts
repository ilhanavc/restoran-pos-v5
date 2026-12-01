import { describe, expect, it } from 'vitest';
import { readSupportContact } from './subscription';

describe('readSupportContact (ADR-053 K8.2 / S3)', () => {
  it('neither variable set (or blank) → null: the banner hides the contact line', () => {
    expect(readSupportContact({})).toBeNull();
    expect(readSupportContact({ SUPPORT_PHONE: '  ', SUPPORT_EMAIL: '' })).toBeNull();
  });

  it('either or both set → trimmed values, the missing one null', () => {
    expect(readSupportContact({ SUPPORT_PHONE: ' 0500 000 00 00 ' })).toEqual({
      phone: '0500 000 00 00',
      email: null,
    });
    expect(readSupportContact({ SUPPORT_PHONE: '0500', SUPPORT_EMAIL: 'destek@example.test' })).toEqual({
      phone: '0500',
      email: 'destek@example.test',
    });
  });
});
