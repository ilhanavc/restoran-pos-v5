import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startFakeBrevoServer, type FakeBrevoServer } from '../__tests__/helpers/fakeBrevoServer.js';
import { createBrevoProvider, mapBrevoError } from './brevo-provider.js';
import type { EmailMessage, EmailProvider } from './email-provider.js';

/**
 * ADR-056 PR-2 — Brevo adapter against a local fake HTTP server (no real network).
 * Request shape and the status → closed `error_code` mapping (K4.4, K6.4).
 */

const API_KEY = 'xkeysib-TEST-0123456789abcdef';
const MESSAGE: EmailMessage = {
  template: 'signup.verify',
  to: 'ayse@example.test',
  vars: { token: 'T'.repeat(30) },
  idempotencyKey: 'signup.verify:r1:1',
};

let server: FakeBrevoServer;
let provider: EmailProvider;

beforeAll(async () => {
  server = await startFakeBrevoServer();
  provider = createBrevoProvider({
    apiKey: API_KEY,
    fromName: 'Restoran POS',
    fromAddress: 'bildirim@posta.example.test',
    replyTo: 'destek@example.test',
    render: () => ({ subject: 'Konu', html: '<p>Gövde</p>', text: 'Gövde' }),
    baseUrl: server.baseUrl,
  });
});

afterAll(async () => {
  await server.close();
});

beforeEach(() => {
  server.script({ status: 201, body: '{"messageId":"<201798300811.5787683@relay.domain.com>"}' });
});

const deliver = (timeoutMs = 2_000) => provider.deliver(MESSAGE, AbortSignal.timeout(timeoutMs));

describe('Brevo adapter (ADR-056 K2, PR-2)', () => {
  it('201 → ok with messageId; POST /v3/smtp/email with api-key and the documented body', async () => {
    await expect(deliver()).resolves.toEqual({
      ok: true,
      providerMessageId: '<201798300811.5787683@relay.domain.com>',
    });
    const [request] = server.requests;
    expect(request?.method).toBe('POST');
    expect(request?.url).toBe('/v3/smtp/email');
    expect(request?.headers['api-key']).toBe(API_KEY);
    expect(request?.headers['content-type']).toBe('application/json');
    expect(JSON.parse(request?.body ?? '')).toEqual({
      sender: { name: 'Restoran POS', email: 'bildirim@posta.example.test' },
      to: [{ email: 'ayse@example.test' }],
      replyTo: { email: 'destek@example.test' },
      subject: 'Konu',
      htmlContent: '<p>Gövde</p>',
      textContent: 'Gövde',
    });
  });

  it.each([
    ['no body', ''],
    ['not JSON', 'ok'],
    ['messageId too long', JSON.stringify({ messageId: 'x'.repeat(201) })],
  ])('201 with %s → still ok, providerMessageId null', async (_name, body) => {
    server.script({ status: 201, body });
    await expect(deliver()).resolves.toEqual({ ok: true, providerMessageId: null });
  });

  it.each([
    [400, '{"code":"invalid_parameter","message":"email is not valid"}', 'provider_rejected', true],
    [400, '{"code":"not_enough_credits","message":"x"}', 'provider_quota', false],
    [400, '{"code":"account_under_validation","message":"x"}', 'provider_auth', false],
    [401, '{"code":"unauthorized","message":"Key not found"}', 'provider_auth', false],
    [402, '{"code":"not_enough_credits","message":"x"}', 'provider_quota', false],
    [403, '{"code":"permission_denied","message":"x"}', 'provider_auth', false],
    [404, '', 'provider_rejected', false],
    [429, '{"code":"too_many_requests","message":"x"}', 'provider_throttled', false],
    [500, 'oops', 'provider_unavailable', false],
    [503, '', 'provider_unavailable', false],
  ] as const)('%i %s → %s (permanent %s)', async (status, body, errorCode, permanent) => {
    server.script({ status, body });
    await expect(deliver()).resolves.toEqual({ ok: false, errorCode, permanent });
  });

  it('no answer within the deadline → timeout (never throws)', async () => {
    server.script({ hang: true });
    await expect(deliver(100)).resolves.toEqual({ ok: false, errorCode: 'timeout', permanent: false });
  });

  it('connection refused → network', async () => {
    const closedPort = await freePort();
    const offline = createBrevoProvider({
      apiKey: API_KEY,
      fromName: 'Restoran POS',
      fromAddress: 'bildirim@posta.example.test',
      replyTo: 'destek@example.test',
      render: () => ({ subject: 's', html: 'h', text: 't' }),
      baseUrl: `http://127.0.0.1:${String(closedPort)}`,
    });
    await expect(offline.deliver(MESSAGE, AbortSignal.timeout(2_000))).resolves.toEqual({
      ok: false,
      errorCode: 'network',
      permanent: false,
    });
  });

  it('201 whose body never completes → still ok (no retry, no duplicate e-mail)', async () => {
    server.script({ status: 201, hangBody: true });
    await expect(deliver(300)).resolves.toEqual({ ok: true, providerMessageId: null });
    expect(server.requests).toHaveLength(1);
  });

  it('a subject with CR/LF is never sent (header injection guard)', async () => {
    const injected = createBrevoProvider({
      apiKey: API_KEY,
      fromName: 'Restoran POS',
      fromAddress: 'bildirim@posta.example.test',
      replyTo: 'destek@example.test',
      render: () => ({ subject: 'Konu\r\nBcc: kurban@example.test', html: 'h', text: 't' }),
      baseUrl: server.baseUrl,
    });
    await expect(injected.deliver(MESSAGE, AbortSignal.timeout(2_000))).resolves.toEqual({
      ok: false,
      errorCode: 'internal',
      permanent: true,
    });
    expect(server.requests).toHaveLength(0);
  });

  it('a redirect is not followed (the api-key must not travel elsewhere)', async () => {
    server.script({ status: 307, body: '' });
    const result = await deliver();
    expect(result.ok).toBe(false);
    expect(server.requests).toHaveLength(1);
  });

  it('mapBrevoError: an unknown 400 code is a message-level rejection', () => {
    expect(mapBrevoError(400, null)).toEqual({ ok: false, errorCode: 'provider_rejected', permanent: true });
  });
});

/** A port that was free a moment ago and has nothing listening now. */
async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}
