import { describe, expect, it, vi } from 'vitest';
import type { EmailDeliveryStatus, EmailErrorCode } from '@restoran-pos/shared-types';
import type { LedgerDelivery } from '../src/email/email-ledger.js';
import type { SendInput } from '../src/email/email-sender.js';
import { runEmailSmoke, type EmailSmokeDeps } from './email-smoke.js';

const ENV = { WEB_ORIGIN: 'https://restoranpos.org' };
const RECIPIENT = 'owner@example.test';

function delivery(status: EmailDeliveryStatus, errorCode: EmailErrorCode | null = null): LedgerDelivery {
  return { status, errorCode, lastQueuedAt: new Date('2026-12-03T08:00:00Z') };
}

function buildDeps(overrides: {
  isEnabled?: boolean;
  sendResult?: 'queued' | 'duplicate' | 'rate_limited' | 'disabled';
  ledgerSequence?: Array<LedgerDelivery | null>;
  recipient?: string;
  env?: Record<string, string | undefined>;
}) {
  const sent: Array<SendInput<'signup.verify'>> = [];
  const lines: string[] = [];
  const sequence = [...(overrides.ledgerSequence ?? [delivery('sent')])];
  const drain = vi.fn(async () => undefined);
  const deps: EmailSmokeDeps = {
    sender: {
      isEnabled: overrides.isEnabled ?? true,
      send: vi.fn(async (input) => {
        sent.push(input as SendInput<'signup.verify'>);
        return overrides.sendResult ?? 'queued';
      }),
      drain,
    },
    ledger: {
      findDelivery: vi.fn(async () => (sequence.length > 1 ? sequence.shift() ?? null : sequence[0] ?? null)),
    },
    env: overrides.env ?? ENV,
    readRecipient: async () => overrides.recipient ?? RECIPIENT,
    print: (line) => lines.push(line),
    sleep: async () => undefined,
    waitMs: 10,
    pollMs: 2,
  };
  return { deps, sent, lines, drain };
}

describe('runEmailSmoke (ADR-056 PR-5)', () => {
  describe('when the provider accepts the mail', () => {
    it('sends signup.verify with a fresh token and prints the expected fragment link', async () => {
      const { deps, sent, lines } = buildDeps({ ledgerSequence: [delivery('queued'), delivery('sent')] });

      const result = await runEmailSmoke(deps);

      expect(result).toEqual({ exitCode: 0, status: 'sent', errorCode: null });
      expect(sent).toHaveLength(1);
      const input = sent[0]!;
      expect(input.template).toBe('signup.verify');
      expect(input.tenantId).toBeNull();
      expect(input.idempotencyKey).toMatch(/^smoke:signup\.verify:[0-9a-f-]{36}$/);
      expect(input.vars.token).toMatch(/^[A-Za-z0-9_-]{32}$/);
      const output = lines.join('\n');
      expect(output).toContain(`https://restoranpos.org/kayit/dogrula#${input.vars.token}`);
    });

    it('never prints the recipient address', async () => {
      const { deps, lines } = buildDeps({});

      await runEmailSmoke(deps);

      expect(lines.join('\n')).not.toContain(RECIPIENT);
    });

    it('uses a new token and key on every run', async () => {
      const first = buildDeps({});
      const second = buildDeps({});

      await runEmailSmoke(first.deps);
      await runEmailSmoke(second.deps);

      expect(first.sent[0]!.vars.token).not.toBe(second.sent[0]!.vars.token);
      expect(first.sent[0]!.idempotencyKey).not.toBe(second.sent[0]!.idempotencyKey);
    });
  });

  describe('when it must refuse before sending', () => {
    it('refuses while the sender is disabled', async () => {
      const { deps, sent, lines } = buildDeps({ isEnabled: false });

      const result = await runEmailSmoke(deps);

      expect(result.exitCode).toBe(1);
      expect(result.status).toBe('refused');
      expect(sent).toHaveLength(0);
      expect(lines.join('\n')).toContain('[email-smoke] reddedildi');
    });

    it('refuses an invalid address', async () => {
      const { deps, sent } = buildDeps({ recipient: 'not-an-address' });

      const result = await runEmailSmoke(deps);

      expect(result.status).toBe('refused');
      expect(sent).toHaveLength(0);
    });

    it('refuses without a usable WEB_ORIGIN', async () => {
      const { deps, sent } = buildDeps({ env: {} });

      const result = await runEmailSmoke(deps);

      expect(result.status).toBe('refused');
      expect(sent).toHaveLength(0);
    });
  });

  describe('when the mail does not get through', () => {
    it('fails with the ledger error code when delivery failed', async () => {
      const { deps, drain } = buildDeps({ ledgerSequence: [delivery('failed', 'provider_auth')] });

      const result = await runEmailSmoke(deps);

      expect(result).toEqual({ exitCode: 1, status: 'failed', errorCode: 'provider_auth' });
      expect(drain).toHaveBeenCalledTimes(1);
    });

    it('fails when the sender does not queue (e.g. a cap is hit)', async () => {
      const { deps } = buildDeps({ sendResult: 'rate_limited' });

      const result = await runEmailSmoke(deps);

      expect(result).toEqual({ exitCode: 1, status: 'not_queued', errorCode: null });
    });

    it('times out while the row stays queued, draining only after the wait', async () => {
      const { deps, drain } = buildDeps({ ledgerSequence: [delivery('queued')] });

      const result = await runEmailSmoke(deps);

      expect(result.status).toBe('timeout');
      expect(result.exitCode).toBe(1);
      expect(drain).toHaveBeenCalledTimes(1);
      expect(vi.mocked(deps.ledger.findDelivery).mock.calls.length).toBeGreaterThan(1);
    });
  });
});
