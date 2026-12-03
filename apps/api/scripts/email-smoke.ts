/**
 * ADR-056 PR-5 — live smoke test of the transactional e-mail path (ops script).
 *
 * Sends ONE `signup.verify` mail, with a random throw-away token, to an address
 * the operator types in, then waits for the ledger to record the outcome. Its
 * purpose is the PR-5 acceptance check that no automated test can make: does
 * the link still work after it passed through the provider (Brevo rewrites
 * links for its anonymous click tracking on the free plan), and is the `#…`
 * fragment — where the real token will travel — preserved? The operator opens
 * the received mail, clicks the button and compares the browser's address bar
 * with the `expectedLink` this script prints. Until that check passes,
 * `SIGNUP_ENABLED=1` is NOT set (ADR-056 "Uygulama notu", K7.3).
 *
 * Why `signup.verify`: it is the only template whose link carries a fragment;
 * the hourly subscription notices never send it and signup is still closed.
 *
 * The token is random and matches nothing (no signup table exists yet), so the
 * link is harmless. The recipient is read from the terminal, never from argv,
 * so the address does not land in the server's shell history or `ps` output;
 * it is not printed back. Output = PII-free fields only (K6.4).
 *
 * Runs with the APP pool (`app_tenant` — the ledger's grants, ADR-056 K3.3) and
 * the very same `api.env` the API reads, so it proves the live configuration.
 * The send counts toward the per-recipient (10/24 h) and global (200/day) caps.
 *
 * Usage (`/srv/restoran-pos/current/apps/api`, root — deploy.md §14.4):
 *   ( set -a; . /etc/restoran-pos/api.env; set +a
 *     ./node_modules/.bin/tsx scripts/email-smoke.ts )
 */
import process from 'node:process';
import { randomBytes, randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { sql } from 'kysely';
import { z } from 'zod';
import { createPool, createKysely } from '@restoran-pos/db';
import type { EmailDeliveryStatus, EmailErrorCode } from '@restoran-pos/shared-types';
import { buildEmailSender, isEmailSendingAvailable } from '../src/email/build-email-sender.js';
import { createKyselyEmailLedger, type EmailLedger } from '../src/email/email-ledger.js';
import { resolveEmailWebOrigin, SIGNUP_VERIFY_PATH } from '../src/email/email-renderer.js';
import type { EmailSender, EmailSenderLogger } from '../src/email/email-sender.js';

/** Worst case of K4.4: 4 calls × 10 s timeout + 5 s + 30 s + 120 s back-off ≈ 195 s. */
const DEFAULT_WAIT_MS = 240_000;
const DEFAULT_POLL_MS = 2_000;
const DRAIN_MS = 5_000;

const RecipientSchema = z.string().trim().email().max(254);

export interface EmailSmokeDeps {
  readonly sender: Pick<EmailSender, 'isEnabled' | 'send' | 'drain'>;
  readonly ledger: Pick<EmailLedger, 'findDelivery'>;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly readRecipient: () => Promise<string>;
  readonly print: (line: string) => void;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly waitMs?: number;
  readonly pollMs?: number;
}

export interface EmailSmokeResult {
  readonly exitCode: 0 | 1;
  readonly status: EmailDeliveryStatus | 'refused' | 'not_queued' | 'timeout';
  readonly errorCode: EmailErrorCode | null;
}

export async function runEmailSmoke(deps: EmailSmokeDeps): Promise<EmailSmokeResult> {
  const sleep = deps.sleep ?? defaultSleep;
  const refuse = (reason: string): EmailSmokeResult => {
    deps.print(`[email-smoke] reddedildi: ${reason}`);
    return { exitCode: 1, status: 'refused', errorCode: null };
  };

  if (!isEmailSendingAvailable(deps.sender)) {
    return refuse('e-posta göndericisi kapalı — yukarıdaki [email] satırları eksik ayarı söyler (deploy.md §14.1)');
  }
  const origin = resolveEmailWebOrigin(deps.env);
  if (!origin.ok) return refuse(origin.problem);

  const recipient = RecipientSchema.safeParse(await deps.readRecipient());
  if (!recipient.success) return refuse('geçerli bir e-posta adresi girilmedi');

  // ≥ 128 bit, base64url (ADR-056 K6.3) — the same shape a real verify token has.
  const token = randomBytes(24).toString('base64url');
  const idempotencyKey = `smoke:signup.verify:${randomUUID()}`;
  const expectedLink = `${origin.origin}${SIGNUP_VERIFY_PATH}#${token}`;

  const queued = await deps.sender.send({
    template: 'signup.verify',
    to: recipient.data,
    vars: { token },
    idempotencyKey,
    tenantId: null,
  });
  if (queued !== 'queued') {
    deps.print(JSON.stringify({ idempotencyKey, status: queued }));
    await deps.sender.drain(DRAIN_MS);
    return { exitCode: 1, status: 'not_queued', errorCode: null };
  }

  // Poll the ledger BEFORE draining: `drain()` stops further retries (closing).
  const waitMs = deps.waitMs ?? DEFAULT_WAIT_MS;
  const pollMs = deps.pollMs ?? DEFAULT_POLL_MS;
  let delivery = await deps.ledger.findDelivery(idempotencyKey);
  for (let waited = 0; (delivery === null || delivery.status === 'queued') && waited < waitMs; waited += pollMs) {
    await sleep(pollMs);
    delivery = await deps.ledger.findDelivery(idempotencyKey);
  }
  await deps.sender.drain(DRAIN_MS);

  const status = delivery === null || delivery.status === 'queued' ? 'timeout' : delivery.status;
  const errorCode = delivery?.errorCode ?? null;
  deps.print(JSON.stringify({ idempotencyKey, status, errorCode, expectedLink }, null, 2));
  if (status === 'sent') {
    deps.print(
      '[email-smoke] Sağlayıcı kabul etti. Gelen kutusunda postayı aç, düğmeye bas; adres çubuğu yukarıdaki expectedLink ile — # sonrası dahil — AYNI olmalı.',
    );
    return { exitCode: 0, status, errorCode };
  }
  return { exitCode: 1, status, errorCode };
}

async function main(): Promise<void> {
  const connectionString = process.env['DATABASE_URL'];
  if (connectionString === undefined || connectionString === '') {
    console.error('DATABASE_URL gerekli (app_tenant bağlantısı — api.env).');
    process.exit(1);
  }

  const db = createKysely(createPool({ connectionString, max: 1 }));
  try {
    const who = await sql<{ u: string }>`SELECT current_user AS u`.execute(db);
    const role = who.rows[0]?.u;
    if (role !== 'app_tenant') {
      console.error(`Bağlantı rolü app_tenant değil (${role ?? 'bilinmiyor'}) — reddedildi.`);
      process.exitCode = 1;
      return;
    }

    const sender = buildEmailSender({
      env: process.env,
      db,
      logger: createPrintLogger(),
      // The API reports misconfiguration to Sentry; a hand-run smoke test does not.
      captureError: () => undefined,
    });
    const result = await runEmailSmoke({
      sender,
      ledger: createKyselyEmailLedger(db),
      env: process.env,
      readRecipient: readRecipientFromTerminal,
      print: (line) => console.log(line),
    });
    process.exitCode = result.exitCode;
  } finally {
    await db.destroy();
  }
}

/** The sender only ever logs the K6.4 fields (template, key, status, code) — no PII. */
function createPrintLogger(): EmailSenderLogger & { error(msg: string): void } {
  const line =
    (level: string) =>
    (fieldsOrMessage: object | string, message?: string): void => {
      const entry =
        typeof fieldsOrMessage === 'string'
          ? { level, msg: fieldsOrMessage }
          : { level, msg: message, ...fieldsOrMessage };
      console.log(JSON.stringify(entry));
    };
  return {
    debug: () => undefined,
    info: line('info'),
    warn: line('warn'),
    error: line('error'),
  };
}

async function readRecipientFromTerminal(): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question('Alıcı e-posta adresi (yalnız bu test için, kaydedilmez): ');
  } finally {
    rl.close();
  }
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

if (process.argv[1]?.endsWith('email-smoke.ts') === true) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
