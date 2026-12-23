import { afterEach, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { signAccessToken } from '../auth/jwt';
import { subscriptionCache } from '../subscriptions/cache';
import { trialWriteLimiter } from '../subscriptions/trial-write-limiter';
import { authenticate } from './authenticate';

const SECRET = 'test-secret-min-32-chars-please-be-long-enough';

afterEach(() => vi.restoreAllMocks());

/** Audit N-100 — `POST /orders` runs `authenticate` in both of its branches. */
it('one request uses one unit of the trial quota although two branches authenticate it', async () => {
  vi.spyOn(subscriptionCache, 'isTrial').mockReturnValue(true);
  vi.spyOn(subscriptionCache, 'isLocked').mockReturnValue(false);
  const take = vi.spyOn(trialWriteLimiter, 'take').mockReturnValue('allowed');
  const app = express();
  app.post('/orders', authenticate(SECRET), (_req, _res, next) => next('route'));
  app.post('/orders', authenticate(SECRET), (_req, res) => {
    res.status(201).end();
  });
  const token = signAccessToken(
    { sub: randomUUID(), tenant_id: randomUUID(), role: 'admin' },
    SECRET,
  );
  const post = () => request(app).post('/orders').set('Authorization', `Bearer ${token}`);

  expect((await post()).status).toBe(201);
  expect(take).toHaveBeenCalledTimes(1);
  await post();
  expect(take).toHaveBeenCalledTimes(2);
});
