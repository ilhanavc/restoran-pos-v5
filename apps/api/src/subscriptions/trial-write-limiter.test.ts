import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import { signAccessToken } from '../auth/jwt';
import { authenticate, TRIAL_RATE_LIMITED_ERROR_CODE } from '../middleware/authenticate';
import { errorHandler } from '../middleware/errorHandler.js';
import { subscriptionCache } from './cache.js';
import { TrialWriteLimiter, TRIAL_WRITES_PER_MINUTE, trialWriteLimiter } from './trial-write-limiter.js';

const SECRET = 'trial-limit-test-secret-0123456789abcdef';
const TRIAL = '11111111-1111-4111-8111-111111111111';
const ACTIVE = '22222222-2222-4222-8222-222222222222';
const LIVE = '33333333-3333-4333-8333-333333333333';

describe('TrialWriteLimiter (ADR-053 K9.1)', () => {
  it(`allows ${TRIAL_WRITES_PER_MINUTE}/min, flags the first refusal once, resets with the window`, () => {
    let now = 0;
    const limiter = new TrialWriteLimiter(3, 60_000, () => now);
    expect([limiter.take(TRIAL), limiter.take(TRIAL), limiter.take(TRIAL)]).toEqual(['allowed', 'allowed', 'allowed']);
    expect(limiter.take(TRIAL)).toBe('limited_first');
    expect(limiter.take(TRIAL)).toBe('limited');
    expect(limiter.take(ACTIVE)).toBe('allowed'); // per tenant
    now = 30_000;
    expect(limiter.retryAfterSeconds(TRIAL)).toBe(30);
    now = 60_000;
    expect(limiter.take(TRIAL)).toBe('allowed');
  });

  it('the measured value: 5 × busiest minute (10)', () => {
    expect(TRIAL_WRITES_PER_MINUTE).toBe(50);
  });
});

describe('authenticate() trial write quota', () => {
  const app = express();
  app.use(express.json());
  app.post('/w', authenticate(SECRET), (_req, res) => {
    res.sendStatus(201);
  });
  app.post('/kvkk', authenticate(SECRET, { allowWhenLocked: true }), (_req, res) => {
    res.sendStatus(204);
  });
  app.get('/r', authenticate(SECRET), (_req, res) => {
    res.sendStatus(200);
  });
  app.use(errorHandler);

  const auth = (tenantId: string) =>
    `Bearer ${signAccessToken({ sub: '44444444-4444-4444-8444-444444444444', tenant_id: tenantId, role: 'admin' }, SECRET)}`;

  beforeEach(() => {
    subscriptionCache.reset();
    subscriptionCache.setLiveTenantId(LIVE);
    subscriptionCache.replaceAll(
      [
        { tenantId: TRIAL, status: 'trial' },
        { tenantId: ACTIVE, status: 'active' },
        { tenantId: LIVE, status: 'trial' }, // misconfigured live row: still never limited
      ],
      subscriptionCache.snapshotSeq(),
    );
    trialWriteLimiter.reset();
  });
  afterEach(() => {
    subscriptionCache.reset();
    trialWriteLimiter.reset();
  });

  async function writes(tenantId: string, n: number): Promise<number[]> {
    const statuses: number[] = [];
    for (let i = 0; i < n; i += 1) {
      statuses.push((await request(app).post('/w').set('Authorization', auth(tenantId)).send({})).status);
    }
    return statuses;
  }

  it('trial tenant: write 51 → 429 TRIAL_RATE_LIMITED + Retry-After; handler not reached', async () => {
    const first = await writes(TRIAL, TRIAL_WRITES_PER_MINUTE);
    expect(first.every((s) => s === 201)).toBe(true);
    const over = await request(app).post('/w').set('Authorization', auth(TRIAL)).send({});
    expect(over.status).toBe(429);
    expect(over.body.error.code).toBe(TRIAL_RATE_LIMITED_ERROR_CODE);
    expect(Number(over.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('allowWhenLocked writes share the same quota (deliberate, ADR-053 K9.1 amendment)', async () => {
    await writes(TRIAL, TRIAL_WRITES_PER_MINUTE);
    const kvkk = await request(app).post('/kvkk').set('Authorization', auth(TRIAL)).send({});
    expect(kvkk.status).toBe(429);
  });

  it('reads are never counted or limited', async () => {
    await writes(TRIAL, TRIAL_WRITES_PER_MINUTE);
    const read = await request(app).get('/r').set('Authorization', auth(TRIAL));
    expect(read.status).toBe(200);
  });

  it('active tenant and the live tenant are never limited', async () => {
    const active = await writes(ACTIVE, TRIAL_WRITES_PER_MINUTE + 5);
    expect(active.every((s) => s === 201)).toBe(true);
    const live = await writes(LIVE, TRIAL_WRITES_PER_MINUTE + 5);
    expect(live.every((s) => s === 201)).toBe(true);
  });
});
