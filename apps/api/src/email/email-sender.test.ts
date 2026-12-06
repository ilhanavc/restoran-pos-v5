import { Writable } from 'node:stream';
import pino from 'pino';
import { describe, expect, it } from 'vitest';
import type { EmailDeliveryStatus, EmailErrorCode, EmailTemplate } from '@restoran-pos/shared-types';
import { safeErrSerializer } from '../logger.js';
import type {
  EmailLedger,
  LedgerClaim,
  LedgerDelivery,
  LedgerSummaryRow,
  ReserveCaps,
  ReserveOutcome,
} from './email-ledger.js';
import type { EmailMessage, ProviderResult } from './email-provider.js';
import {
  createEmailSender,
  type EmailSender,
  type EmailSenderDeps,
  type EmailSenderLimits,
  type EmailSenderLogger,
} from './email-sender.js';
import { createFakeEmailProvider, type FakeEmailProvider } from './fake-provider.js';
import { recipientHmac } from './recipient-hmac.js';

/**
 * ADR-056 PR-1 — EmailSender unit tests against an in-memory ledger fake with the
 * same semantics as `createKyselyEmailLedger` (the real one is covered by
 * `__tests__/email-ledger.test.ts` against PostgreSQL).
 */

const PEPPER = 'p'.repeat(40);
const TOKEN = 'tok_SECRET_abcdefghijklmnopqrstuvwxyz012345';
const ADDRESS = 'ayse.yilmaz@example.test';

interface LedgerRow {
  template: EmailTemplate;
  recipientHmac: string;
  status: EmailDeliveryStatus;
  errorCode: EmailErrorCode | null;
  attempts: number;
  /** = `last_queued_at` in the real table. */
  createdAt: number;
  providerMessageId: string | null;
}

class InMemoryLedger implements EmailLedger {
  readonly rows = new Map<string, LedgerRow>();
  failing = false;
  constructor(private readonly clock: () => number) {}

  private guard(): void {
    if (this.failing) throw new Error(`db down while handling ${ADDRESS}`);
  }
  private counted(row: LedgerRow, since: Date): boolean {
    return row.createdAt >= since.getTime() && row.errorCode !== 'queue_full';
  }
  findStatus(key: string): Promise<EmailDeliveryStatus | null> {
    this.guard();
    return Promise.resolve(this.rows.get(key)?.status ?? null);
  }
  findDelivery(key: string): Promise<LedgerDelivery | null> {
    this.guard();
    const row = this.rows.get(key);
    return Promise.resolve(
      row === undefined
        ? null
        : { status: row.status, errorCode: row.errorCode, lastQueuedAt: new Date(row.createdAt) },
    );
  }
  countAllSince(since: Date): Promise<number> {
    this.guard();
    return Promise.resolve([...this.rows.values()].filter((r) => this.counted(r, since)).length);
  }
  countRecipientSince(hmac: string, since: Date): Promise<number> {
    this.guard();
    return Promise.resolve(
      [...this.rows.values()].filter(
        (r) => r.recipientHmac === hmac && r.template !== 'owner.newSignup' && this.counted(r, since),
      ).length,
    );
  }
  /** Stands in for `pg_advisory_xact_lock`: one reserve at a time, with real awaits inside. */
  private lock: Promise<unknown> = Promise.resolve();
  reserve(row: LedgerClaim, caps: ReserveCaps): Promise<ReserveOutcome> {
    const run = this.lock.then(async (): Promise<ReserveOutcome> => {
      if ((await this.findStatus(row.idempotencyKey)) === 'sent') return { kind: 'duplicate' };
      const globalCount = await this.countAllSince(caps.since);
      if (globalCount >= caps.global) return { kind: 'rate_limited', scope: 'global' };
      if (caps.perRecipient !== null && (await this.countRecipientSince(row.recipientHmac, caps.since)) >= caps.perRecipient) {
        return { kind: 'rate_limited', scope: 'recipient' };
      }
      return (await this.claim(row)) ? { kind: 'claimed', globalCountBefore: globalCount } : { kind: 'duplicate' };
    });
    this.lock = run.catch(() => undefined);
    return run;
  }
  claim(row: LedgerClaim): Promise<boolean> {
    this.guard();
    const existing = this.rows.get(row.idempotencyKey);
    if (existing?.status === 'sent') return Promise.resolve(false);
    if (existing !== undefined) {
      existing.status = 'queued';
      existing.errorCode = null;
      existing.createdAt = this.clock();
      return Promise.resolve(true);
    }
    this.rows.set(row.idempotencyKey, {
      template: row.template,
      recipientHmac: row.recipientHmac,
      status: 'queued',
      errorCode: null,
      attempts: 0,
      createdAt: this.clock(),
      providerMessageId: null,
    });
    return Promise.resolve(true);
  }
  markSent(key: string, providerMessageId: string | null): Promise<void> {
    this.guard();
    const row = this.rows.get(key);
    if (row !== undefined) {
      row.status = 'sent';
      row.errorCode = null;
      row.attempts += 1;
      row.providerMessageId = providerMessageId;
    }
    return Promise.resolve();
  }
  recordRetry(key: string, errorCode: EmailErrorCode): Promise<void> {
    this.guard();
    const row = this.rows.get(key);
    if (row?.status === 'queued') {
      row.errorCode = errorCode;
      row.attempts += 1;
    }
    return Promise.resolve();
  }
  summarizeSince(since: Date): Promise<LedgerSummaryRow[]> {
    this.guard();
    const counts = new Map<string, LedgerSummaryRow>();
    for (const row of this.rows.values()) {
      if (row.createdAt < since.getTime()) continue;
      const id = `${row.template}|${row.status}`;
      const previous = counts.get(id)?.count ?? 0;
      counts.set(id, { template: row.template, status: row.status, count: previous + 1 });
    }
    return Promise.resolve([...counts.values()]);
  }
  markUnsent(
    key: string,
    status: 'failed' | 'dropped',
    errorCode: EmailErrorCode,
    attempted: boolean,
  ): Promise<void> {
    this.guard();
    const row = this.rows.get(key);
    if (row !== undefined) {
      row.status = status;
      row.errorCode = errorCode;
      if (attempted) row.attempts += 1;
    }
    return Promise.resolve();
  }
}

interface Harness {
  sender: EmailSender;
  ledger: InMemoryLedger;
  provider: FakeEmailProvider;
  alarms: string[];
  logLines: string[];
}

function buildHarness(
  options: {
    provider?: FakeEmailProvider | null;
    limits?: Partial<EmailSenderLimits>;
  } = {},
): Harness {
  const clock = (): number => Date.UTC(2026, 11, 2, 9, 0, 0);
  const ledger = new InMemoryLedger(clock);
  const provider = options.provider === undefined ? createFakeEmailProvider() : options.provider;
  const alarms: string[] = [];
  const logLines: string[] = [];
  // Real pino with the app's serializers, writing into memory: the assertion
  // checks the exact bytes that would reach out.log.
  const logger = pino(
    { level: 'trace', serializers: { err: safeErrSerializer } },
    new Writable({
      write(chunk: Buffer, _encoding, callback) {
        logLines.push(chunk.toString('utf8'));
        callback();
      },
    }),
  );
  const deps: EmailSenderDeps = {
    provider,
    ledger,
    pepper: PEPPER,
    logger: logger as EmailSenderLogger,
    captureError: (err) => {
      alarms.push(err instanceof Error ? err.message : String(err));
    },
    now: clock,
    // PR-1 tests assert single-call outcomes; retries (K4.4) opt in per test.
    limits: { retryDelaysMs: [], ...options.limits },
  };
  return {
    sender: createEmailSender(deps),
    ledger,
    provider: provider ?? createFakeEmailProvider(),
    alarms,
    logLines,
  };
}

function verify(key: string, to = ADDRESS) {
  return {
    template: 'signup.verify' as const,
    to,
    vars: { token: TOKEN },
    idempotencyKey: key,
    tenantId: null,
  };
}

/**
 * Waits until no ledger row is `queued` any more. Not `drain()`: that is the
 * shutdown path and closes the sender for good.
 */
async function settle(h: Harness): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (![...h.ledger.rows.values()].some((r) => r.status === 'queued')) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error('queue did not settle');
}

describe('EmailSender (ADR-056 K4)', () => {
  describe('disabled mode', () => {
    it('returns disabled and touches neither the ledger nor a provider', async () => {
      const h = buildHarness({ provider: null });
      expect(h.sender.isEnabled).toBe(false);
      await expect(h.sender.send(verify('signup.verify:r1:1'))).resolves.toBe('disabled');
      expect(h.ledger.rows.size).toBe(0);
    });
  });

  describe('happy path', () => {
    it('queues, delivers after returning, and records sent in the ledger with an HMAC only', async () => {
      const h = buildHarness();
      await expect(h.sender.send(verify('signup.verify:r1:1'))).resolves.toBe('queued');
      await settle(h);
      expect(h.provider.delivered).toEqual([
        { template: 'signup.verify', to: ADDRESS, vars: { token: TOKEN }, idempotencyKey: 'signup.verify:r1:1' },
      ]);
      const row = h.ledger.rows.get('signup.verify:r1:1');
      expect(row).toMatchObject({ status: 'sent', attempts: 1, providerMessageId: 'fake-1' });
      expect(row?.recipientHmac).toBe(recipientHmac(PEPPER, ADDRESS));
      expect(row?.recipientHmac).toMatch(/^[0-9a-f]{64}$/);
    });

    it('recipient HMAC is case-insensitive and context-prefixed', () => {
      expect(recipientHmac(PEPPER, ' Ayse.Yilmaz@Example.TEST ')).toBe(recipientHmac(PEPPER, ADDRESS));
      expect(recipientHmac(PEPPER, ADDRESS)).not.toBe(recipientHmac('q'.repeat(40), ADDRESS));
    });
  });

  describe('idempotency (K4.3)', () => {
    it('same key after sent → duplicate, provider called once', async () => {
      const h = buildHarness();
      await h.sender.send(verify('signup.verify:r1:1'));
      await settle(h);
      const again = createEmailSender({
        provider: h.provider,
        ledger: h.ledger,
        pepper: PEPPER,
        logger: pino({ level: 'silent' }) as EmailSenderLogger,
        captureError: () => undefined,
      });
      await expect(again.send(verify('signup.verify:r1:1'))).resolves.toBe('duplicate');
      expect(h.provider.delivered).toHaveLength(1);
    });

    it('same key while still in flight → queued once, delivered once', async () => {
      const h = buildHarness();
      const [a, b] = await Promise.all([
        h.sender.send(verify('signup.verify:r1:1')),
        h.sender.send(verify('signup.verify:r1:1')),
      ]);
      expect([a, b]).toEqual(['queued', 'queued']);
      await settle(h);
      expect(h.provider.delivered).toHaveLength(1);
    });

    it('a failed key can be sent again (unsent rows are re-claimed)', async () => {
      let fail = true;
      const provider = createFakeEmailProvider({
        respond: () =>
          Promise.resolve<ProviderResult>(
            fail ? { ok: false, errorCode: 'provider_unavailable', permanent: false } : { ok: true, providerMessageId: 'x' },
          ),
      });
      const h = buildHarness({ provider });
      await h.sender.send(verify('subscription.locked:t:2026-12-02'));
      await settle(h);
      expect(h.ledger.rows.get('subscription.locked:t:2026-12-02')?.status).toBe('failed');
      fail = false;
      await expect(h.sender.send(verify('subscription.locked:t:2026-12-02'))).resolves.toBe('queued');
      await settle(h);
      expect(h.ledger.rows.get('subscription.locked:t:2026-12-02')).toMatchObject({ status: 'sent', attempts: 2 });
    });
  });

  describe('never throws (K4.1)', () => {
    it('ledger failure → disabled, alarm with a fixed message, no address in it', async () => {
      const h = buildHarness();
      h.ledger.failing = true;
      await expect(h.sender.send(verify('signup.verify:r1:1'))).resolves.toBe('disabled');
      expect(h.alarms).toEqual(['E-posta kabul edilemedi: iç hata (ADR-056 K4.1)']);
    });

    it.each([
      ['bad address', { ...verify('signup.verify:r1:1'), to: 'not-an-address' }],
      ['extra variable', { ...verify('signup.verify:r1:1'), vars: { token: TOKEN, verifyUrl: 'https://evil.test' } }],
      ['short token', { ...verify('signup.verify:r1:1'), vars: { token: 'abc' } }],
      ['address in the key', verify(`signup.verify:${ADDRESS}`)],
      ['non-uuid tenant', { ...verify('signup.verify:r1:1'), tenantId: 'tenant-1' }],
    ])('invalid input (%s) → disabled, nothing queued', async (_name, input) => {
      const h = buildHarness();
      await expect(h.sender.send(input as ReturnType<typeof verify>)).resolves.toBe('disabled');
      expect(h.ledger.rows.size).toBe(0);
      expect(h.logLines.join('')).not.toContain(ADDRESS);
    });

    it('provider throws → ledger failed/internal; permanent rejection → dropped', async () => {
      const provider = createFakeEmailProvider({
        respond: (message: EmailMessage) =>
          message.idempotencyKey.endsWith(':throw')
            ? Promise.reject(new Error('boom'))
            : Promise.resolve<ProviderResult>({ ok: false, errorCode: 'invalid_recipient', permanent: true }),
      });
      const h = buildHarness({ provider });
      await h.sender.send(verify('k:throw'));
      await h.sender.send(verify('k:perm', 'b@example.test'));
      await settle(h);
      expect(h.ledger.rows.get('k:throw')).toMatchObject({ status: 'failed', errorCode: 'internal', attempts: 1 });
      expect(h.ledger.rows.get('k:perm')).toMatchObject({ status: 'dropped', errorCode: 'invalid_recipient' });
    });

    it('provider timeout (AbortSignal) → timeout', async () => {
      const provider = createFakeEmailProvider({
        respond: (_message, signal) =>
          new Promise<ProviderResult>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason as Error));
          }),
      });
      const h = buildHarness({ provider, limits: { requestTimeoutMs: 20 } });
      await h.sender.send(verify('k:slow'));
      await settle(h);
      expect(h.ledger.rows.get('k:slow')).toMatchObject({ status: 'failed', errorCode: 'timeout' });
    });
  });

  describe('limits (K6.5)', () => {
    it('per recipient: 10 per 24 h, the 11th is rate_limited; another recipient is not affected', async () => {
      const h = buildHarness();
      for (let i = 1; i <= 10; i += 1) {
        await expect(h.sender.send(verify(`signup.verify:r${String(i)}:1`))).resolves.toBe('queued');
      }
      await expect(h.sender.send(verify('signup.verify:r11:1'))).resolves.toBe('rate_limited');
      await expect(h.sender.send(verify('signup.verify:r12:1', 'other@example.test'))).resolves.toBe('queued');
      expect(h.ledger.rows.has('signup.verify:r11:1')).toBe(false);
      expect(h.alarms).toEqual([]);
    });

    it('owner.newSignup is exempt from the per-recipient limit', async () => {
      const h = buildHarness();
      for (let i = 1; i <= 10; i += 1) await h.sender.send(verify(`k:${String(i)}`));
      const owner = {
        template: 'owner.newSignup' as const,
        to: ADDRESS,
        vars: { tenantName: 'Lezzet Pide', tenantSlug: 'lezzet-pide', signupEmail: 'sahip@example.test' },
        idempotencyKey: 'owner.newSignup:t1',
        tenantId: '00000000-0000-4000-8000-000000000001',
      };
      await expect(h.sender.send(owner)).resolves.toBe('queued');
    });

    it('global cap: at the cap → rate_limited + alarm; half-way → warning alarm', async () => {
      const h = buildHarness({ limits: { globalPer24h: 4 } });
      await h.sender.send(verify('k:1', 'a1@example.test'));
      expect(h.alarms).toEqual([]);
      await h.sender.send(verify('k:2', 'a2@example.test'));
      expect(h.alarms).toEqual(['E-posta küresel günlük tavanının yarısına ulaşıldı (ADR-056 K6.5)']);
      await h.sender.send(verify('k:3', 'a3@example.test'));
      await h.sender.send(verify('k:4', 'a4@example.test'));
      await expect(h.sender.send(verify('k:5', 'a5@example.test'))).resolves.toBe('rate_limited');
      expect(h.alarms.at(-1)).toBe('E-posta küresel günlük tavanı doldu (ADR-056 K6.5)');
    });
  });

  describe('security review fixes', () => {
    it('HIGH-1: 20 parallel sends to one recipient → exactly 10 queued', async () => {
      const h = buildHarness();
      const results = await Promise.all(
        Array.from({ length: 20 }, (_, i) => h.sender.send(verify(`signup.verify:p${String(i)}:1`))),
      );
      expect(results.filter((r) => r === 'queued')).toHaveLength(10);
      expect(results.filter((r) => r === 'rate_limited')).toHaveLength(10);
    });

    it('HIGH-1: 20 parallel sends to distinct recipients with global cap 5 → exactly 5 queued', async () => {
      const h = buildHarness({ limits: { globalPer24h: 5 } });
      const results = await Promise.all(
        Array.from({ length: 20 }, (_, i) => h.sender.send(verify(`k:g${String(i)}`, `g${String(i)}@example.test`))),
      );
      expect(results.filter((r) => r === 'queued')).toHaveLength(5);
    });

    it('MEDIUM-3: +tag and gmail dots share one per-recipient budget', async () => {
      const h = buildHarness();
      const variants = [
        'ali@gmail.com',
        'a.l.i@gmail.com',
        'ALI+1@gmail.com',
        'ali+2@googlemail.com',
        'a.li+x@GoogleMail.com',
      ];
      for (let i = 0; i < 10; i += 1) {
        await expect(h.sender.send(verify(`k:v${String(i)}`, variants[i % variants.length]))).resolves.toBe('queued');
      }
      await expect(h.sender.send(verify('k:v10', 'al.i+spam@gmail.com'))).resolves.toBe('rate_limited');
      // Outside gmail dots are significant, +tags are not.
      expect(recipientHmac(PEPPER, 'a.li@example.test')).not.toBe(recipientHmac(PEPPER, 'ali@example.test'));
      expect(recipientHmac(PEPPER, 'ali+x@example.test')).toBe(recipientHmac(PEPPER, 'ali@example.test'));
    });

    it.each([
      ['short', 'x'.repeat(31)],
      ['leading space', ` ${'x'.repeat(40)}`],
      ['trailing newline', `${'x'.repeat(40)}\n`],
    ])('LOW-4/5: real provider with an unusable pepper (%s) → disabled', async (_name, pepper) => {
      const alarms: string[] = [];
      const ledger = new InMemoryLedger(() => 0);
      const sender = createEmailSender({
        provider: createFakeEmailProvider(),
        ledger,
        pepper,
        logger: pino({ level: 'silent' }) as EmailSenderLogger,
        captureError: (err) => alarms.push(err instanceof Error ? err.message : String(err)),
      });
      expect(sender.isEnabled).toBe(false);
      await expect(sender.send(verify('k:1'))).resolves.toBe('disabled');
      expect(ledger.rows.size).toBe(0);
      expect(alarms).toHaveLength(1);
      expect(alarms[0]).not.toContain(pepper.trim());
    });

    it('LOW-6: an idempotency key that embeds the link token is rejected and never logged', async () => {
      const h = buildHarness();
      await expect(h.sender.send(verify(`signup.verify:${TOKEN}`))).resolves.toBe('disabled');
      expect(h.ledger.rows.size).toBe(0);
      expect(h.logLines.join('')).not.toContain(TOKEN);
    });

    it('LOW-7: the 50 % warning fires once per day even when the exact half is skipped', async () => {
      const h = buildHarness({ limits: { globalPer24h: 4 } });
      // Pre-existing rows put the count straight past the half on the first send.
      for (let i = 0; i < 2; i += 1) {
        await h.ledger.claim({ idempotencyKey: `pre:${String(i)}`, template: 'signup.verify', recipientHmac: 'a'.repeat(64), tenantId: null });
      }
      await h.sender.send(verify('k:1', 'w1@example.test'));
      await h.sender.send(verify('k:2', 'w2@example.test'));
      expect(h.alarms).toEqual(['E-posta küresel günlük tavanının yarısına ulaşıldı (ADR-056 K6.5)']);
    });
  });

  describe('queue (K3.1)', () => {
    it('full queue → rate_limited, ledger dropped/queue_full, alarm; dropped rows do not count toward limits', async () => {
      const release: Array<() => void> = [];
      const provider = createFakeEmailProvider({
        respond: () =>
          new Promise<ProviderResult>((resolve) => {
            release.push(() => resolve({ ok: true, providerMessageId: null }));
          }),
      });
      const h = buildHarness({ provider, limits: { concurrency: 1, queueCapacity: 2 } });
      // 1 in flight + 2 waiting = full.
      expect(await h.sender.send(verify('k:1', 'q1@example.test'))).toBe('queued');
      expect(await h.sender.send(verify('k:2', 'q2@example.test'))).toBe('queued');
      expect(await h.sender.send(verify('k:3', 'q3@example.test'))).toBe('queued');
      expect(await h.sender.send(verify('k:4', 'q4@example.test'))).toBe('rate_limited');
      expect(h.ledger.rows.get('k:4')).toMatchObject({ status: 'dropped', errorCode: 'queue_full', attempts: 0 });
      expect(h.alarms).toContain('E-posta kuyruğu dolu, ileti reddedildi (ADR-056 K3.1)');
      expect(await h.ledger.countAllSince(new Date(0))).toBe(3);

      while (release.length > 0 || h.provider.delivered.length < 3) {
        const next = release.shift();
        if (next === undefined) await new Promise((r) => setTimeout(r, 1));
        else next();
      }
      await settle(h);
      expect(h.provider.delivered.map((m) => m.idempotencyKey)).toEqual(['k:1', 'k:2', 'k:3']);
    });

    it('drain waits for the queue, then send() answers disabled', async () => {
      const h = buildHarness();
      await h.sender.send(verify('k:1'));
      await h.sender.drain(1_000);
      expect(h.ledger.rows.get('k:1')?.status).toBe('sent');
      await expect(h.sender.send(verify('k:2'))).resolves.toBe('disabled');
    });
  });

  describe('PII-free logging (K6.4)', () => {
    it('provider error text with an address and a token reaches neither the logs nor Sentry', async () => {
      const providerBody = `{"code":"invalid_parameter","message":"${ADDRESS} rejected, link https://restoranpos.org/kayit#${TOKEN}"}`;
      const provider = createFakeEmailProvider({
        respond: (message: EmailMessage) =>
          message.idempotencyKey.endsWith(':throw')
            ? Promise.reject(Object.assign(new Error(providerBody), { code: providerBody, cause: providerBody }))
            : Promise.resolve({
                ok: false,
                // An adapter bug returning free text instead of a closed code.
                errorCode: providerBody as EmailErrorCode,
                permanent: false,
              }),
      });
      const h = buildHarness({ provider });
      await h.sender.send(verify('signup.verify:r1:throw'));
      await h.sender.send(verify('signup.verify:r2:text'));
      await settle(h);

      const logs = h.logLines.join('\n');
      const sentry = h.alarms.join('\n');
      expect(h.logLines.length).toBeGreaterThan(0);
      for (const secret of [ADDRESS, TOKEN, 'restoranpos.org', 'invalid_parameter']) {
        expect(logs).not.toContain(secret);
        expect(sentry).not.toContain(secret);
      }
      expect(h.ledger.rows.get('signup.verify:r2:text')?.errorCode).toBe('internal');

      // Only the K6.4 fields are present on every email log line.
      expectOnlyK64Fields(h.logLines);
    });
  });

  describe('retries (K4.4, PR-2)', () => {
    /** A provider answering from a script; the last entry repeats. */
    function scripted(...answers: ProviderResult[]): { provider: FakeEmailProvider; calls: () => number } {
      let calls = 0;
      const provider = createFakeEmailProvider({
        respond: () => {
          const answer = answers[Math.min(calls, answers.length - 1)];
          calls += 1;
          return answer === undefined ? Promise.reject(new Error('no answer')) : Promise.resolve(answer);
        },
      });
      return { provider, calls: () => calls };
    }
    const fail = (errorCode: EmailErrorCode, permanent = false): ProviderResult => ({ ok: false, errorCode, permanent });

    it('429 and 5xx are retried with the configured waits, then sent; every attempt is counted', async () => {
      const s = scripted(fail('provider_throttled'), fail('provider_unavailable'), { ok: true, providerMessageId: 'm-1' });
      const h = buildHarness({ provider: s.provider, limits: { retryDelaysMs: [1, 1, 1] } });
      await h.sender.send(verify('k:retry'));
      await settle(h);
      expect(s.calls()).toBe(3);
      expect(h.ledger.rows.get('k:retry')).toMatchObject({ status: 'sent', attempts: 3, errorCode: null, providerMessageId: 'm-1' });
      const retries = h.logLines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l['msg'] === 'email.retry_scheduled');
      expect(retries.map((l) => [l['attempt'], l['error_code']])).toEqual([
        [1, 'provider_throttled'],
        [2, 'provider_unavailable'],
      ]);
      expectOnlyK64Fields(h.logLines);
    });

    it('network errors and timeouts: at most 3 retries (4 calls), then failed with the last code', async () => {
      const s = scripted(fail('timeout'), fail('network'));
      const h = buildHarness({ provider: s.provider, limits: { retryDelaysMs: [1, 1, 1] } });
      await h.sender.send(verify('k:down'));
      await settle(h);
      expect(s.calls()).toBe(4);
      expect(h.ledger.rows.get('k:down')).toMatchObject({ status: 'failed', errorCode: 'network', attempts: 4 });
    });

    it.each([
      ['provider_rejected', true, 'dropped'],
      ['provider_auth', false, 'failed'],
      ['provider_quota', false, 'failed'],
      ['invalid_recipient', true, 'dropped'],
      ['internal', false, 'failed'],
    ] as const)('%s is final on the first answer (no retry) → %s', async (code, permanent, status) => {
      const s = scripted(fail(code, permanent));
      const h = buildHarness({ provider: s.provider, limits: { retryDelaysMs: [1, 1, 1] } });
      await h.sender.send(verify('k:final'));
      await settle(h);
      expect(s.calls()).toBe(1);
      expect(h.ledger.rows.get('k:final')).toMatchObject({ status, errorCode: code, attempts: 1 });
    });

    it('drain() during a retry wait gives up at once; the attempt is counted once', async () => {
      const s = scripted(fail('provider_unavailable'));
      const h = buildHarness({ provider: s.provider, limits: { retryDelaysMs: [60_000] } });
      await h.sender.send(verify('k:shutdown'));
      for (let i = 0; i < 200 && h.ledger.rows.get('k:shutdown')?.attempts !== 1; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      const startedAt = Date.now();
      await h.sender.drain(5_000);
      expect(Date.now() - startedAt).toBeLessThan(1_000);
      expect(s.calls()).toBe(1);
      expect(h.ledger.rows.get('k:shutdown')).toMatchObject({ status: 'failed', errorCode: 'provider_unavailable', attempts: 1 });
    });
  });

  describe('alarms (K8.3, PR-2)', () => {
    const FAILURE_RATE_ALARM = "E-posta sağlayıcısında son bir saatte denemelerin %20'sinden fazlası başarısız (ADR-056 K8.3)";
    const STREAK_ALARM = 'E-posta art arda 3 kez gönderilemedi (ADR-056 K8.3)';

    function byKeySuffix(outcomes: Record<string, ProviderResult>): FakeEmailProvider {
      return createFakeEmailProvider({
        respond: (message: EmailMessage) =>
          Promise.resolve(outcomes[message.idempotencyKey.split(':')[1] ?? ''] ?? { ok: true, providerMessageId: null }),
      });
    }

    async function sendInOrder(h: Harness, names: readonly string[]): Promise<void> {
      for (const [i, name] of names.entries()) {
        await h.sender.send(verify(`k:${name}:${String(i)}`, `r${String(i)}@example.test`));
        await settle(h);
      }
    }

    it('three final `failed` in a row → exactly one alarm; `sent` resets the streak, `dropped` does not count', async () => {
      const provider = byKeySuffix({
        f: { ok: false, errorCode: 'provider_auth', permanent: false },
        d: { ok: false, errorCode: 'provider_rejected', permanent: true },
      });
      const h = buildHarness({ provider });
      await sendInOrder(h, ['f', 'f', 'ok', 'f', 'd', 'f']);
      expect(h.alarms.filter((a) => a === STREAK_ALARM)).toHaveLength(0);
      await sendInOrder(h, ['f', 'f', 'f']);
      expect(h.alarms.filter((a) => a === STREAK_ALARM)).toHaveLength(1);
      expect(h.logLines.join('')).toContain('email.alarm.consecutive_failed');
    });

    it('≥ 5 attempts in an hour with > 20 % failing → one alarm per hour; exactly 20 % does not alarm', async () => {
      const provider = byKeySuffix({ d: { ok: false, errorCode: 'provider_rejected', permanent: true } });
      const h = buildHarness({ provider });
      await sendInOrder(h, ['ok', 'ok', 'ok', 'ok', 'd']);
      expect(h.alarms).not.toContain(FAILURE_RATE_ALARM);
      await sendInOrder(h, ['d', 'd', 'd']);
      expect(h.alarms.filter((a) => a === FAILURE_RATE_ALARM)).toHaveLength(1);
    });
  });

  describe('ADR-055 Amd 2-1 — provider_auth circuit breaker', () => {
    const AUTH_ALARM = 'E-posta sağlayıcısı anahtarı reddetti (provider_auth) — kayıt kapandı, yeniden başlatmaya dek (ADR-055 Amd 2-1)';
    const authFailure: ProviderResult = { ok: false, errorCode: 'provider_auth', permanent: false };

    it('a provider_auth result turns isEnabled off for the rest of the process, with ONE alarm', async () => {
      const provider = createFakeEmailProvider({ respond: () => Promise.resolve(authFailure) });
      const h = buildHarness({ provider });
      expect(h.sender.isEnabled).toBe(true);
      await h.sender.send(verify('signup.verify:a1:1'));
      await settle(h);
      expect(h.sender.isEnabled).toBe(false);
      await h.sender.send(verify('signup.verify:a2:1', 'b@example.test'));
      await settle(h);
      expect(h.alarms.filter((a) => a === AUTH_ALARM)).toHaveLength(1);
      expect(h.logLines.join('')).toContain('email.alarm.provider_auth');
      expect(h.logLines.join('')).not.toContain(ADDRESS);
      expectOnlyK64Fields(h.logLines);
    });

    it('other failures (quota, rejected, unavailable) do not trip it', async () => {
      const results: ProviderResult[] = [
        { ok: false, errorCode: 'provider_quota', permanent: false },
        { ok: false, errorCode: 'provider_rejected', permanent: true },
        { ok: false, errorCode: 'provider_unavailable', permanent: false },
      ];
      let i = 0;
      const provider = createFakeEmailProvider({
        respond: () => Promise.resolve(results[i++ % results.length] ?? authFailure),
      });
      const h = buildHarness({ provider });
      for (let n = 1; n <= 3; n += 1) await h.sender.send(verify(`signup.verify:o${String(n)}:1`, `o${String(n)}@example.test`));
      await settle(h);
      expect(h.sender.isEnabled).toBe(true);
      expect(h.alarms).not.toContain(AUTH_ALARM);
    });
  });

  describe('ADR-055 Amd 2-2 — the signer address in owner.newSignup never reaches logs or Sentry', () => {
    const SIGNER = 'imza.sahibi+etiket@lezzetpide.example';
    const owner = (key: string) => ({
      template: 'owner.newSignup' as const,
      to: 'destek@example.test',
      vars: { tenantName: 'Lezzet Pide', tenantSlug: 'lezzet-pide-k7m2', signupEmail: SIGNER },
      idempotencyKey: key,
      tenantId: '00000000-0000-4000-8000-000000000001',
    });

    it.each<[string, ProviderResult | null]>([
      ['delivered', null],
      ['failed (retryable, retries used up)', { ok: false, errorCode: 'provider_unavailable', permanent: false }],
      ['dropped', { ok: false, errorCode: 'provider_rejected', permanent: true }],
      ['provider_auth (breaker alarm)', { ok: false, errorCode: 'provider_auth', permanent: false }],
    ])('%s: the address is in the message only', async (_case, result) => {
      const provider =
        result === null
          ? createFakeEmailProvider()
          : createFakeEmailProvider({ respond: () => Promise.resolve(result) });
      const h = buildHarness({ provider });
      await h.sender.send(owner('owner.newSignup:t-amd2'));
      await settle(h);
      expect(JSON.stringify(h.logLines)).not.toContain('imza.sahibi');
      expect(JSON.stringify(h.alarms)).not.toContain('imza.sahibi');
      expect(JSON.stringify([...h.ledger.rows.values()])).not.toContain('imza.sahibi');
      if (result === null) expect(h.provider.delivered[0]?.vars).toMatchObject({ signupEmail: SIGNER });
    });

    it('a throwing provider: the thrown text (which may quote the address) is not logged', async () => {
      const provider = createFakeEmailProvider({
        respond: () => Promise.reject(new Error(`Brevo said: bad recipient ${SIGNER}`)),
      });
      const h = buildHarness({ provider });
      await h.sender.send(owner('owner.newSignup:t-amd2-throw'));
      await settle(h);
      expect(JSON.stringify(h.logLines)).not.toContain('imza.sahibi');
      expect(JSON.stringify(h.alarms)).not.toContain('imza.sahibi');
    });
  });
});

/** K6.4: only the allowed fields appear on every email log line. */
function expectOnlyK64Fields(logLines: readonly string[]): void {
  const allowed = new Set(['template', 'idempotencyKey', 'status', 'error_code', 'attempt', 'durationMs']);
  for (const line of logLines) {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    const extra = Object.keys(parsed).filter(
      (k) => !allowed.has(k) && !['level', 'time', 'pid', 'hostname', 'msg'].includes(k),
    );
    expect(extra).toEqual([]);
  }
}
