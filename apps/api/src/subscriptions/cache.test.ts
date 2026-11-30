import { describe, expect, it } from 'vitest';
import { SubscriptionCache } from './cache.js';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const LIVE = '33333333-3333-4333-8333-333333333333';

describe('SubscriptionCache (ADR-053 K3.4-K3.6)', () => {
  it('cold start (never loaded) → nobody is locked (fail-open)', () => {
    const cache = new SubscriptionCache();
    expect(cache.loaded).toBe(false);
    expect(cache.isLocked(A)).toBe(false);
  });

  it('locked row → locked; other statuses and missing rows → not locked', () => {
    const cache = new SubscriptionCache();
    cache.replaceAll(
      [
        { tenantId: A, status: 'locked' },
        { tenantId: B, status: 'trial' },
      ],
      cache.snapshotSeq(),
    );
    expect(cache.loaded).toBe(true);
    expect(cache.isLocked(A)).toBe(true);
    expect(cache.isLocked(B)).toBe(false);
    expect(cache.isLocked(LIVE)).toBe(false); // no row → allowed
    expect(cache.statusOf(LIVE)).toBeUndefined();
  });

  it('live tenant (TENANT_ID) is never locked, whatever its row says (K3.6 belt)', () => {
    const cache = new SubscriptionCache();
    cache.setLiveTenantId(LIVE);
    cache.replaceAll([{ tenantId: LIVE, status: 'locked' }], cache.snapshotSeq());
    expect(cache.statusOf(LIVE)).toBe('locked');
    expect(cache.isLocked(LIVE)).toBe(false);
    cache.markLocked(LIVE);
    expect(cache.isLocked(LIVE)).toBe(false);
  });

  it('live-tenant belt matches any uuid spelling Postgres accepts (braces, upper case, no hyphens)', () => {
    const cache = new SubscriptionCache();
    cache.setLiveTenantId(`{${LIVE.toUpperCase().replace(/-/g, '')}}`);
    cache.replaceAll([{ tenantId: LIVE, status: 'locked' }], cache.snapshotSeq());
    expect(cache.isLocked(LIVE)).toBe(false);
  });

  it('markLocked bites immediately, even before the first load (sweep hook, N2)', () => {
    const cache = new SubscriptionCache();
    cache.markLocked(A);
    expect(cache.isLocked(A)).toBe(true);
    expect(cache.isLocked(B)).toBe(false);
  });

  it('a refresh whose query started BEFORE markLocked keeps the lock; a later one follows the DB', () => {
    const cache = new SubscriptionCache();
    cache.replaceAll([{ tenantId: A, status: 'trial' }], cache.snapshotSeq());

    const seqBeforeQuery = cache.snapshotSeq();
    cache.markLocked(A); // sweep locks while the refresh query is in flight
    cache.replaceAll([{ tenantId: A, status: 'trial' }], seqBeforeQuery); // stale snapshot
    expect(cache.isLocked(A)).toBe(true);

    // The next refresh starts after the lock: the DB row is the truth again
    // (e.g. the ops script unlocked meanwhile).
    cache.replaceAll([{ tenantId: A, status: 'active' }], cache.snapshotSeq());
    expect(cache.isLocked(A)).toBe(false);
  });

  it('a full reload drops tenants that no longer have a row', () => {
    const cache = new SubscriptionCache();
    cache.replaceAll([{ tenantId: A, status: 'locked' }], cache.snapshotSeq());
    cache.replaceAll([], cache.snapshotSeq());
    expect(cache.isLocked(A)).toBe(false);
  });
});
