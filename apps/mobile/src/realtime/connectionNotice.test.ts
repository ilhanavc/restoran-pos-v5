import { describe, expect, it } from 'vitest';

import { connectionNotice } from './connectionNotice';

describe('connectionNotice (ADR-026 Amd8)', () => {
  it('nothing is shown while all is well', () => {
    expect(connectionNotice({ offline: false, signedIn: true, status: 'connected' })).toBeNull();
  });

  it('no internet is the reason, whatever the server connection says', () => {
    for (const status of ['connected', 'connecting', 'disconnected'] as const) {
      expect(connectionNotice({ offline: true, signedIn: true, status })).toBe('offline');
    }
  });

  it('internet but no server', () => {
    expect(connectionNotice({ offline: false, signedIn: true, status: 'connecting' })).toBe('connecting');
    expect(connectionNotice({ offline: false, signedIn: true, status: 'disconnected' })).toBe('disconnected');
  });

  it('login screen: no server connection yet is normal, no internet is not', () => {
    expect(connectionNotice({ offline: false, signedIn: false, status: 'disconnected' })).toBeNull();
    expect(connectionNotice({ offline: true, signedIn: false, status: 'disconnected' })).toBe('offline');
  });
});
