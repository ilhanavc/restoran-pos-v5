import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gunzipSync } from 'node:zlib';
import express from 'express';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { errorHandler } from '../middleware/errorHandler.js';
import { initSentry } from './sentry.js';

/**
 * Security review 2026-12-24 — the SDK attaches the incoming request BODY to every
 * event by default (`sendDefaultPii: false` does not stop it), as one raw JSON
 * string that key-based redaction cannot see into. A 5xx on `/auth/login` so sent
 * the plain password. Checked end to end: real `initSentry`, real `errorHandler`,
 * and a local server in Sentry's place that records what leaves the process.
 */
const received: string[] = [];
let sink: Server;
let api: Server;
const portOf = (server: Server): number => (server.address() as AddressInfo).port;
const listen = (server: Server): Promise<void> => new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

beforeAll(async () => {
  sink = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      received.push((req.headers['content-encoding'] === 'gzip' ? gunzipSync(raw) : raw).toString('utf8'));
      res.end('{}');
    });
  });
  await listen(sink);
  process.env['SENTRY_DSN'] = `http://key@127.0.0.1:${portOf(sink)}/1`;
  initSentry();
  delete process.env['SENTRY_DSN'];

  const app = express();
  app.use(express.json());
  app.post('/auth/login', (_req, _res, next) => next(new Error('database is down')));
  app.use(errorHandler);
  api = createServer(app);
  await listen(api);
});

afterAll(() => {
  sink.close();
  api.close();
});

it('a server error reports neither the request body nor any cookie or shared secret', async () => {
  const res = await fetch(`http://127.0.0.1:${portOf(api)}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: 'some_cookie=COOKIEVALUE', 'x-webhook-secret': 'WEBHOOKVALUE', 'x-bridge-token': 'BRIDGEVALUE' },
    body: JSON.stringify({ tenantSlug: 'BODYVALUE', customer: 'NAMEVALUE' }),
  });
  expect(res.status).toBe(500);
  for (let i = 0; i < 100 && received.length === 0; i += 1) await new Promise((r) => setTimeout(r, 50));
  const sent = received.join('\n');
  // The event itself must still arrive, otherwise the checks below prove nothing.
  expect(sent).toContain('database is down');
  expect(sent).toContain('/auth/login');
  for (const secret of ['BODYVALUE', 'NAMEVALUE', 'COOKIEVALUE', 'WEBHOOKVALUE', 'BRIDGEVALUE']) expect(sent).not.toContain(secret);
});
