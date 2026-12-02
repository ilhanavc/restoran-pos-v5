/**
 * ADR-056 PR-4 — trial-ending / locked e-mails produced by the subscription
 * sweep, under the REAL roles: fixture = superuser pool · sweep = `cron_purger`
 * · notices + ledger = `app_tenant` (users' e-mails are read RLS-scoped, never
 * with the BYPASSRLS cron role). Real `EmailSender` + real ledger, fake provider.
 *
 * Quiet hours use the DB's `now()`; tenants get an `Etc/GMT±N` zone whose
 * current local hour is 5, as in `subscription-sweep.test.ts`.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Kysely } from "kysely";
import type { Pool } from "pg";
import { createKysely, createPool, type DB } from "@restoran-pos/db";
import type {
  EmailSendStatus,
  EmailTemplate,
} from "@restoran-pos/shared-types";
import { createAppTenantPool } from "./helpers/appTenantPool";
import { createCronPurgerPool } from "./helpers/cronPurgerPool";
import { runSubscriptionSweep } from "../cron/subscription-sweep";
import { createKyselyEmailLedger } from "../email/email-ledger";
import {
  createEmailSender,
  type EmailSender,
  type SendInput,
} from "../email/email-sender";
import { createFakeEmailProvider } from "../email/fake-provider";
import { SubscriptionCache } from "../subscriptions/cache";
import {
  lastTrialDay,
  runSubscriptionNotices,
} from "../subscriptions/subscription-notices";

const DB_URL = process.env["DATABASE_URL"];

const T_ENDING = randomUUID(); // trial ends in 2 days → trialEnding to each admin
const T_EARLY = randomUUID(); // trial ends in 3.5 days → daysLeft 4–5, banner not yet → no mail
const T_COMP = randomUUID(); // complimentary → never
const T_ACTIVE = randomUUID(); // active, paid_until in 2 days → never (S5 is the trial)
const T_LIVE = randomUUID(); // TENANT_ID with a trial ending in 2 days → never
const T_LOCK = randomUUID(); // due trial, quiet hours, no open bill → locked → one locked mail
const T_DEFER = randomUUID(); // due trial, open bill → lock deferred → no locked mail yet
const T_RETRY = randomUUID(); // trial ending; provider fails on the first run → re-queued next run
const ALL = [
  T_ENDING,
  T_EARLY,
  T_COMP,
  T_ACTIVE,
  T_LIVE,
  T_LOCK,
  T_DEFER,
  T_RETRY,
];

const PEPPER = "notice-pepper-".padEnd(40, "x");
const short = (id: string): string => id.slice(0, 8);
const addr = (role: string, id: string): string =>
  `${role}-${short(id)}@example.test`;

interface Ctx {
  pool: Pool;
  db: Kysely<DB>;
  appPool: Pool;
  appDb: Kysely<DB>;
  cronPool: Pool;
  cronDb: Kysely<DB>;
}
const ctx: Partial<Ctx> = {};
function must<K extends keyof Ctx>(key: K): Ctx[K] {
  const value = ctx[key];
  if (value === undefined) throw new Error(`${key} not initialised`);
  return value;
}

interface SendCall {
  readonly template: EmailTemplate;
  readonly to: string;
  readonly key: string;
  readonly tenantId: string | null;
  readonly vars: unknown;
  readonly result: EmailSendStatus;
}

const provider = { failFor: new Set<string>() };
const fake = createFakeEmailProvider({
  respond: (message) =>
    Promise.resolve(
      provider.failFor.has(message.to)
        ? { ok: false, errorCode: "provider_unavailable", permanent: false }
        : {
            ok: true,
            providerMessageId: `fake-${message.idempotencyKey.length}`,
          },
    ),
});
const calls: SendCall[] = [];
const noticeLogger = { info: vi.fn(), error: vi.fn() };

/** Records every `send()` and its answer; delegates to the real sender. */
function recording(real: EmailSender): EmailSender {
  return {
    isEnabled: real.isEnabled,
    drain: (ms) => real.drain(ms),
    async send<T extends EmailTemplate>(
      input: SendInput<T>,
    ): Promise<EmailSendStatus> {
      const result = await real.send(input);
      calls.push({
        template: input.template,
        to: input.to,
        key: input.idempotencyKey,
        tenantId: input.tenantId,
        vars: input.vars,
        result,
      });
      return result;
    },
  };
}

async function zoneWithLocalHour(hour: number): Promise<string> {
  const res = await must("pool").query<{ name: string }>(
    `SELECT name FROM pg_timezone_names
      WHERE name ~ '^Etc/GMT[+-][0-9]+$'
        AND EXTRACT(HOUR FROM now() AT TIME ZONE name) = $1
      ORDER BY name LIMIT 1`,
    [hour],
  );
  const name = res.rows[0]?.name;
  if (name === undefined)
    throw new Error(`no Etc/GMT zone with local hour ${hour}`);
  return name;
}

async function ledgerRows(): Promise<
  Array<{ idempotency_key: string; status: string; attempts: number }>
> {
  const res = await must("pool").query<{
    idempotency_key: string;
    status: string;
    attempts: number;
  }>(
    "SELECT idempotency_key, status, attempts FROM email_deliveries WHERE tenant_id = ANY($1::uuid[])",
    [ALL],
  );
  return res.rows;
}

/** The in-memory queue is asynchronous: wait until no row of ours is `queued`. */
async function settle(): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    if ((await ledgerRows()).every((row) => row.status !== "queued")) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("email queue did not settle");
}

function callsFor(tenantId: string, from = 0): SendCall[] {
  return calls.slice(from).filter((call) => call.tenantId === tenantId);
}

describe.skipIf(DB_URL === undefined || DB_URL.length === 0)(
  "ADR-056 PR-4 — subscription e-mails from the sweep",
  () => {
    let sender: EmailSender;
    let firstRunCalls = 0;
    let trialEndsAt: Date;
    let zone: string;

    function sweepDeps() {
      return {
        db: must("cronDb"),
        liveTenantId: T_LIVE,
        cache: new SubscriptionCache(),
        logger: { info: vi.fn(), error: vi.fn() },
        captureError: vi.fn(),
        notices: {
          db: must("appDb"),
          sender,
          ledger: createKyselyEmailLedger(must("appDb")),
          liveTenantId: T_LIVE,
          captureError: vi.fn(),
          logger: noticeLogger,
        },
      };
    }

    beforeAll(async () => {
      ctx.pool = createPool({ connectionString: DB_URL ?? "", max: 3 });
      ctx.db = createKysely(ctx.pool);
      ctx.appPool = createAppTenantPool(DB_URL ?? "");
      ctx.appDb = createKysely(ctx.appPool);
      ctx.cronPool = createCronPurgerPool(DB_URL ?? "");
      ctx.cronDb = createKysely(ctx.cronPool);

      sender = recording(
        createEmailSender({
          provider: fake,
          ledger: createKyselyEmailLedger(ctx.appDb),
          pepper: PEPPER,
          logger: {
            debug: vi.fn(),
            info: vi.fn(),
            warn: vi.fn(),
            error: vi.fn(),
          },
          captureError: vi.fn(),
          // No retry waits; caps far above what other test files leave in the ledger.
          limits: { retryDelaysMs: [], globalPer24h: 100_000 },
        }),
      );

      zone = await zoneWithLocalHour(5);
      const q = (text: string, values: unknown[]) =>
        must("pool").query(text, values);
      for (const id of ALL) {
        await ctx.db
          .insertInto("tenants")
          .values({ id, name: `Pide ${short(id)}`, slug: `ntc-${short(id)}` })
          .execute();
        await q(
          "INSERT INTO tenant_settings (tenant_id, timezone) VALUES ($1, $2)",
          [id, zone],
        );
        // Two admins with an address, one admin without, one cashier/waiter/kitchen each.
        const users: Array<[string, string, string | null]> = [
          ["admin", "admin1", addr("admin1", id)],
          ["admin", "admin2", addr("admin2", id)],
          ["admin", "admin3", null],
          ["cashier", "cashier", addr("cashier", id)],
          ["waiter", "waiter", addr("waiter", id)],
          ["kitchen", "kitchen", addr("kitchen", id)],
        ];
        for (const [role, name, email] of users) {
          await q(
            `INSERT INTO users (id, tenant_id, username, password_hash, role, email)
             VALUES ($1, $2, $3, 'x', $4::user_role, $5)`,
            [randomUUID(), id, `${name}-${short(id)}`, role, email],
          );
        }
      }
      for (const id of [T_ENDING, T_LIVE, T_RETRY]) {
        await q(
          `INSERT INTO tenant_subscriptions (tenant_id, status, trial_ends_at) VALUES ($1, 'trial', now() + interval '2 days')`,
          [id],
        );
      }
      await q(
        `INSERT INTO tenant_subscriptions (tenant_id, status, trial_ends_at) VALUES ($1, 'trial', now() + interval '3 days 12 hours')`,
        [T_EARLY],
      );
      await q(
        `INSERT INTO tenant_subscriptions (tenant_id, status) VALUES ($1, 'complimentary')`,
        [T_COMP],
      );
      await q(
        `INSERT INTO tenant_subscriptions (tenant_id, status, paid_until) VALUES ($1, 'active', now() + interval '2 days')`,
        [T_ACTIVE],
      );
      for (const id of [T_LOCK, T_DEFER]) {
        await q(
          `INSERT INTO tenant_subscriptions (tenant_id, status, trial_ends_at) VALUES ($1, 'trial', now() - interval '1 hour')`,
          [id],
        );
      }
      await q(
        `INSERT INTO orders (id, tenant_id, order_no, store_date, status) VALUES ($1, $2, 7001, CURRENT_DATE, 'open'::order_status)`,
        [randomUUID(), T_DEFER],
      );
      const ends = await q(
        "SELECT trial_ends_at FROM tenant_subscriptions WHERE tenant_id = $1",
        [T_ENDING],
      );
      trialEndsAt = (ends.rows[0] as { trial_ends_at: Date }).trial_ends_at;

      provider.failFor.add(addr("admin1", T_RETRY));
      await runSubscriptionSweep(sweepDeps(), { checkOrphans: false });
      await settle();
      firstRunCalls = calls.length;
    });

    afterAll(async () => {
      if (ctx.pool !== undefined) {
        await ctx.pool.query(
          "DELETE FROM email_deliveries WHERE tenant_id = ANY($1::uuid[])",
          [ALL],
        );
        await ctx.pool.query(
          "DELETE FROM orders WHERE tenant_id = ANY($1::uuid[])",
          [ALL],
        );
        await ctx.pool.query(
          "DELETE FROM audit_logs WHERE tenant_id = ANY($1::uuid[])",
          [ALL],
        );
        await ctx.pool.query(
          "DELETE FROM users WHERE tenant_id = ANY($1::uuid[])",
          [ALL],
        );
        await ctx.pool.query(
          "DELETE FROM tenant_settings WHERE tenant_id = ANY($1::uuid[])",
          [ALL],
        );
        await ctx.pool.query("DELETE FROM tenants WHERE id = ANY($1::uuid[])", [
          ALL,
        ]);
      }
      await ctx.cronDb?.destroy();
      await ctx.appDb?.destroy();
      await ctx.db?.destroy();
    });

    it("trial ending in 2 days → one trialEnding per admin with an address, K4.3 key + user id", () => {
      const sent = callsFor(T_ENDING);
      expect(sent.map((c) => c.to).sort()).toEqual(
        [addr("admin1", T_ENDING), addr("admin2", T_ENDING)].sort(),
      );
      for (const call of sent) {
        expect(call.template).toBe("subscription.trialEnding");
        expect(call.result).toBe("queued");
        expect(call.key).toMatch(
          new RegExp(
            `^subscription\\.trialEnding:${T_ENDING}:${trialEndsAt.toISOString().slice(0, 10)}:[0-9a-f-]{36}$`,
          ),
        );
        expect(call.vars).toEqual({
          tenantName: `Pide ${short(T_ENDING)}`,
          trialEndsOn: lastTrialDay(trialEndsAt, zone),
        });
      }
      const delivered = fake.delivered.filter((m) =>
        m.idempotencyKey.includes(T_ENDING),
      );
      expect(delivered).toHaveLength(2);
    });

    it("cashier / waiter / kitchen and an admin without an address get nothing", () => {
      const recipients = calls.map((c) => c.to);
      for (const id of ALL) {
        for (const role of ["cashier", "waiter", "kitchen"])
          expect(recipients).not.toContain(addr(role, id));
      }
    });

    it("never for complimentary, active, the live tenant (TENANT_ID), or before the banner window", () => {
      for (const id of [T_COMP, T_ACTIVE, T_LIVE, T_EARLY])
        expect(callsFor(id)).toEqual([]);
      expect(noticeLogger.error).toHaveBeenCalledWith(
        { tenantId: T_LIVE },
        expect.stringContaining("TENANT_ID"),
      );
    });

    it("lock in this run → one locked mail per admin, keyed on locked_at", async () => {
      const row = await must("pool").query<{ status: string; locked_at: Date }>(
        "SELECT status, locked_at FROM tenant_subscriptions WHERE tenant_id = $1",
        [T_LOCK],
      );
      expect(row.rows[0]?.status).toBe("locked");
      const lockedOn = row.rows[0]?.locked_at.toISOString().slice(0, 10) ?? "";
      const sent = callsFor(T_LOCK);
      expect(sent).toHaveLength(2);
      for (const call of sent) {
        expect(call.template).toBe("subscription.locked");
        expect(
          call.key.startsWith(`subscription.locked:${T_LOCK}:${lockedOn}:`),
        ).toBe(true);
        expect(call.vars).toEqual({ tenantName: `Pide ${short(T_LOCK)}` });
      }
    });

    it("deferred lock (open bill) → no locked mail yet", async () => {
      const row = await must("pool").query<{ status: string }>(
        "SELECT status FROM tenant_subscriptions WHERE tenant_id = $1",
        [T_DEFER],
      );
      expect(row.rows[0]?.status).toBe("trial");
      expect(callsFor(T_DEFER)).toEqual([]);
    });

    it("provider failure → ledger row `failed`; the next sweep re-queues it, the sent ones answer `duplicate`", async () => {
      const failingKey =
        callsFor(T_RETRY).find((c) => c.to === addr("admin1", T_RETRY))?.key ??
        "";
      expect(
        (await ledgerRows()).find((r) => r.idempotency_key === failingKey)
          ?.status,
      ).toBe("failed");

      provider.failFor.clear();
      await runSubscriptionSweep(sweepDeps(), { checkOrphans: false });
      await settle();

      const second = calls.slice(firstRunCalls);
      const retried = second.find((c) => c.key === failingKey);
      expect(retried?.result).toBe("queued");
      expect(
        (await ledgerRows()).find((r) => r.idempotency_key === failingKey)
          ?.status,
      ).toBe("sent");

      for (const id of [T_ENDING, T_LOCK]) {
        const again = callsFor(id, firstRunCalls);
        expect(again).toHaveLength(2);
        expect(again.every((c) => c.result === "duplicate")).toBe(true);
      }
      // Still exactly one delivered message per (tenant, admin).
      expect(
        fake.delivered.filter((m) => m.idempotencyKey.includes(T_ENDING)),
      ).toHaveLength(2);
      expect(
        fake.delivered.filter((m) => m.idempotencyKey.includes(T_LOCK)),
      ).toHaveLength(2);
      expect(
        fake.delivered.filter((m) => m.idempotencyKey.includes(T_RETRY)),
      ).toHaveLength(2);
    });

    it("K6.4: the producer never logs an e-mail address", () => {
      const logged = JSON.stringify([
        ...noticeLogger.info.mock.calls,
        ...noticeLogger.error.mock.calls,
      ]);
      expect(logged).not.toContain("@");
    });
  },
);

describe("runSubscriptionNotices — disabled sender (prod today)", () => {
  it("is a no-op: no DB query, no send", async () => {
    const executeQuery = vi.fn();
    const send = vi.fn();
    const db = {
      executeQuery,
      selectFrom: vi.fn(),
      transaction: vi.fn(),
    } as unknown as Kysely<DB>;
    const result = await runSubscriptionNotices({
      db,
      sender: { isEnabled: false, send, drain: vi.fn() },
      ledger: { findStatus: vi.fn() },
      liveTenantId: null,
      captureError: vi.fn(),
      logger: { info: vi.fn(), error: vi.fn() },
    });
    expect(result).toEqual({
      tenants: 0,
      queued: 0,
      duplicate: 0,
      notSent: 0,
      failed: 0,
    });
    expect(executeQuery).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});

describe("lastTrialDay — the day the mail says the trial ends", () => {
  it("trial_ends_at is the first instant of day 16 → shows day 15 (ADR-053 S5)", () => {
    // 16 Dec 2026 00:00 Istanbul = 15 Dec 21:00 UTC.
    expect(
      lastTrialDay(new Date("2026-12-15T21:00:00Z"), "Europe/Istanbul"),
    ).toBe("2026-12-15");
    expect(lastTrialDay(new Date("2026-12-15T21:00:00Z"), "UTC")).toBe(
      "2026-12-15",
    );
    expect(
      lastTrialDay(new Date("2026-12-16T05:00:00Z"), "America/New_York"),
    ).toBe("2026-12-15");
  });
});
