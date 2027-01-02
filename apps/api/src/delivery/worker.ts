import type { Kysely, Transaction } from 'kysely';
import {
  autoAcceptBlocker,
  claimOutboxTx,
  clearCancelNewsTx,
  dropCancelRequestTx,
  listDeliveryWorkTenants,
  listPendingPlatformOrders,
  readPlatformOrderWork,
  retryOutboxTx,
  settleOutboxTx,
  withTenant,
  type DB,
  type DeliveryPlatform,
  type OutboxItem,
  type OutboxKind,
  type PlatformOrderWork,
} from '@restoran-pos/db';
import { DeliveryOrderFormatError } from '@restoran-pos/shared-domain';
import { logger } from '../logger.js';
import { createAlarmBudget } from './alarm-budget.js';
import type { PlatformAnswer, PlatformClient, StageNews } from './answer.js';
import type { DeliveryConfig } from './config.js';
import type { DeliveryDesk } from './desk.js';
import { describeError } from './describe-error.js';
import { DeliveryPlatformError, resolveHost, type ResolveHost } from './http.js';
import { createDeliveryPoller } from './poller.js';
import { reopenProducts } from './product-sales.js';
import { createShopGuard } from './shop-guard.js';
import { createTrendyolGoClient, createTrendyolGoMenu, createTrendyolGoShops } from './trendyol-go-client.js';
import { createYemeksepetiClient } from './yemeksepeti-client.js';

/**
 * ADR-067 Amd1 — the only place that talks to the platforms about our decisions. Looks
 * every few seconds, and at once when somebody pressed a button (`kick`). No request is
 * made inside a transaction, and every message is reserved before it is sent.
 */
const TICK_MS = 5_000;
/** Longer than the slowest message: two sign-ins and three requests of 10 s each. */
const LEASE_SECONDS = 90;
const PER_ROUND = 5;
const RETRY_SECONDS = 10;
/** The messages of ONE order go one after the other, in the order the platform expects them. */
const SEQUENCE: readonly OutboxKind[] = ['verify_cancel', 'accept', 'reject', 'prepared', 'picked_up', 'delivered', 'cancel'];
const MINUTE = 60_000;
/** Amd1 item 3. */
const ACCEPT_AT_LEAST_MS = 5 * MINUTE;
const ACCEPT_WITHOUT_EXPIRY_MS = 15 * MINUTE;
/** ~5 minutes at one attempt every 10 s. */
const MAX_ATTEMPTS = 30;
/** The report says "alive": asked three times, it may only have been slow. */
const ALIVE_ANSWERS = 3;
const MAX_STAGE_ATTEMPTS = 12;
const AUTO_ACCEPT_FRESH_SECONDS = 120;
const REOPEN_EVERY_MS = MINUTE;

export interface DeliveryWorker {
  /** Something changed for this business. Never throws, never waits. */
  kick(tenantId: string): void;
  /** The same, for whoever wants to wait: everything that is due for this business. */
  workFor(tenantId: string): Promise<void>;
  /** One look at everything that is due; settles when it is done. */
  tick(): Promise<void>;
  /** Reads the lists of the shops that are due (K7); settles when they have been dealt with. */
  poll(): Promise<void>;
  /** Closes and opens the shops whose printers are watched (Amd10). */
  guardShops(): Promise<void>;
  /** One of them at once, after a break was asked for or ended (Amd11). */
  guardShop(connectionId: string): Promise<void>;
  /** Puts the products back on sale that were closed for the day (Amd11). */
  reopenProducts(): Promise<void>;
  start(): void;
  stop(): Promise<void>;
}

export interface DeliveryWorkerDeps {
  db: Kysely<DB>;
  desk: DeliveryDesk;
  config: DeliveryConfig;
  isLocked: (tenantId: string) => boolean;
  alarm: (err: Error) => unknown;
  fetch?: typeof fetch;
  resolveHost?: ResolveHost;
  /** Tests let minutes pass. */
  now?: () => number;
}

export function createDeliveryWorker(deps: DeliveryWorkerDeps): DeliveryWorker {
  const { db, desk, config } = deps;
  const send = deps.fetch ?? fetch;
  const alarm = createAlarmBudget(deps.alarm);
  // One client for both jobs: a second sign-in might end the first one.
  const yemeksepeti = config.yemeksepeti && createYemeksepetiClient({ config: config.yemeksepeti, fetch: send, resolveHost: deps.resolveHost ?? resolveHost });
  const clients: Record<DeliveryPlatform, PlatformClient | null> = {
    yemeksepeti,
    trendyol_go: config.trendyolGo && createTrendyolGoClient({ config: config.trendyolGo, fetch: send }),
  };

  /** Ids and codes only: nothing of the order, nothing the platform answered. */
  const report = (order: PlatformOrderWork, what: string, code: string): void => {
    const message = `[delivery] ${order.platform}: ${what} (${code})`;
    logger.error({ platform: order.platform, platformOrderId: order.id, code }, message);
    alarm(order.connection.connectionId, message);
  };

  const ask = async (order: PlatformOrderWork, run: (client: PlatformClient) => Promise<PlatformAnswer>): Promise<PlatformAnswer> => {
    const client = clients[order.platform];
    if (client === null) return { kind: 'retry', code: 'PLATFORM_OFF' };
    try {
      return await run(client);
    } catch (err) {
      if (err instanceof DeliveryPlatformError) return { kind: 'retry', code: err.code };
      if (err instanceof DeliveryOrderFormatError) return { kind: 'retry', code: 'ANSWER_UNREADABLE' };
      throw err;
    }
  };

  async function handle(tenantId: string, item: OutboxItem): Promise<void> {
    const inTenant = <T>(run: (trx: Transaction<DB>) => Promise<T>): Promise<T> => withTenant(db, tenantId, run);
    const done = (trx: Transaction<DB>): Promise<void> => settleOutboxTx(trx, tenantId, item.id, { status: 'done' });
    const failed = (code: string) => (trx: Transaction<DB>): Promise<void> => settleOutboxTx(trx, tenantId, item.id, { status: 'failed', error: code });
    const later = (code: string, delaySeconds = RETRY_SECONDS): Promise<void> =>
      inTenant((trx) => retryOutboxTx(trx, tenantId, item, { delaySeconds, error: code }));
    const cancelled = (reasonCode: string | null): Promise<void> =>
      desk.cancelled({
        tenantId, platformOrderId: item.platformOrderId, reasonCode, source: 'system', also: done,
      });

    const order = await inTenant((trx) => readPlatformOrderWork(trx, tenantId, item.platformOrderId));
    if (order === null) return;

    const accept = async (): Promise<void> => {
      if (order.status !== 'accepting') return inTenant(done);
      const decided = order.decidedAt?.getTime() ?? Date.now();
      const deadline = Math.max(decided + ACCEPT_AT_LEAST_MS, order.expiresAt?.getTime() ?? decided + ACCEPT_WITHOUT_EXPIRY_MS);
      const giveUp = async (reasonCode: string, code: string): Promise<void> => {
        const closed = await desk.close({
          tenantId, platformOrderId: order.id, from: 'accepting', to: 'expired', reasonCode, source: 'system', also: failed(code),
        });
        if (closed) report(order, 'kabul iletilemedi', code);
      };
      // Its cancellation is being checked. Asking now could accept what the guest gave up.
      if (order.cancelRequestedAt !== null) {
        if (Date.now() >= deadline) return giveUp('ACCEPT_FAILED', 'CANCEL_UNCHECKED');
        return inTenant((trx) => retryOutboxTx(trx, tenantId, item, { delaySeconds: 5, error: null, counted: false }));
      }
      const answer = await ask(order, (c) => c.accept(order, item.attempts > 1));
      if (answer.kind === 'ok') {
        let code = 'CANCEL_UNCHECKED';
        try {
          const opened = await desk.open(tenantId, order.id, done);
          if (opened !== null) return;
          const now = await inTenant((trx) => readPlatformOrderWork(trx, tenantId, order.id));
          if (now?.status !== 'accepting') return inTenant(done);
        } catch (err) {
          // The platform counts on us and there is no bill: the loudest case there is.
          code = 'BILL_FAILED';
          logger.error({ err: describeError(err), platformOrderId: order.id }, '[delivery] platform siparişinin hesabı açılamadı');
        }
        if (Date.now() >= deadline) return giveUp(code, code);
        if (code === 'BILL_FAILED' && item.attempts === 1) report(order, 'hesap açılamadı', code);
        return later(code);
      }
      if (answer.kind === 'cancelled') return cancelled(answer.reasonCode);
      if (answer.kind === 'elsewhere') {
        await desk.close({ tenantId, platformOrderId: order.id, from: 'accepting', to: 'expired', reasonCode: 'HANDLED_ELSEWHERE', source: 'system', also: done });
        return;
      }
      if (answer.kind === 'refused' || Date.now() >= deadline) return giveUp('ACCEPT_FAILED', answer.code);
      return later(answer.code);
    };

    const reject = async (): Promise<void> => {
      if (order.status !== 'rejecting') return inTenant(done);
      const answer = await ask(order, (c) => c.reject(order, item.attempts > 1));
      const base = { tenantId, platformOrderId: order.id, from: 'rejecting', source: 'system' } as const;
      if (answer.kind === 'ok' || answer.kind === 'cancelled') {
        await desk.close({ ...base, to: 'rejected', also: done });
      } else if (answer.kind === 'elsewhere') {
        await desk.close({ ...base, to: 'expired', reasonCode: 'HANDLED_ELSEWHERE', also: done });
      } else if (answer.kind === 'refused' || item.attempts >= MAX_ATTEMPTS) {
        if (await desk.close({ ...base, to: 'expired', reasonCode: 'REJECT_FAILED', also: failed(answer.code) })) report(order, 'ret iletilemedi', answer.code);
      } else {
        await later(answer.code);
      }
    };

    const cancel = async (): Promise<void> => {
      if (order.status !== 'accepted') return inTenant(done);
      const answer = await ask(order, (c) => c.cancel(order));
      if (answer.kind === 'ok' || answer.kind === 'cancelled') {
        // `applyPlatformCancelTx` sees our queued request and writes it down as ours.
        return cancelled(answer.kind === 'ok' ? order.reasonCode : answer.reasonCode);
      }
      const code = answer.kind === 'elsewhere' ? 'TOO_LATE' : answer.code;
      if (answer.kind === 'retry' && item.attempts < MAX_ATTEMPTS) return later(code);
      await inTenant(async (trx) => {
        await failed(code)(trx);
        await dropCancelRequestTx(trx, tenantId, order.id);
      });
      desk.changed(tenantId);
      report(order, 'iptal isteğini platform kabul etmedi', code);
    };

    const verify = async (): Promise<void> => {
      if (order.cancelRequestedAt === null || ['rejected', 'expired', 'cancelled'].includes(order.status)) return inTenant(done);
      const answer = await ask(order, (c) => c.checkCancelled(order));
      if (answer.kind === 'cancelled') return cancelled(answer.reasonCode);
      const code = answer.kind === 'ok' || answer.kind === 'elsewhere' ? 'NOT_CANCELLED' : answer.code;
      if (item.attempts < (code === 'NOT_CANCELLED' ? ALIVE_ANSWERS : MAX_ATTEMPTS)) return later(code);
      if (!(await inTenant((trx) => clearCancelNewsTx(trx, tenantId, item, code)))) return;
      desk.changed(tenantId);
      report(order, 'iptal haberi doğrulanamadı, sipariş sürüyor', code);
    };

    const tellStage = async (to: StageNews): Promise<void> => {
      if (order.status !== 'accepted') return inTenant(done);
      const answer = await ask(order, (c) => c.advance(order, to));
      if (answer.kind === 'ok') return inTenant(done);
      if (answer.kind === 'cancelled') return cancelled(answer.reasonCode);
      const code = answer.kind === 'elsewhere' ? 'TOO_LATE' : answer.code;
      if (answer.kind === 'retry' && item.attempts < MAX_STAGE_ATTEMPTS) {
        return later(code, Math.min(300, RETRY_SECONDS * 2 ** (item.attempts - 1)));
      }
      await inTenant(failed(code));
      report(order, 'paket durumu platforma bildirilemedi', code);
    };

    switch (item.kind) {
      case 'accept': return accept();
      case 'reject': return reject();
      case 'cancel': return cancel();
      case 'verify_cancel': return verify();
      default: return tellStage(item.kind);
    }
  }

  /** Orders nobody has decided on: too late, a locked business, automatic acceptance. */
  async function sweepPending(tenantId: string): Promise<void> {
    const pending = await withTenant(db, tenantId, (trx) => listPendingPlatformOrders(trx, tenantId, AUTO_ACCEPT_FRESH_SECONDS));
    for (const { id: platformOrderId, overdue, fresh } of pending) {
      try {
        if (overdue) {
          await desk.close({ tenantId, platformOrderId, from: 'pending', to: 'expired', reasonCode: 'NO_ANSWER', source: 'system' });
        } else if (deps.isLocked(tenantId)) {
          // K12.5 — silence would get the restaurant punished on the platform.
          await desk.decide({ tenantId, platformOrderId, decision: { kind: 'reject', reason: 'closed' }, source: 'system', actorUserId: null });
        } else if (fresh) {
          const verdict = await withTenant(db, tenantId, async (trx) => {
            const order = await readPlatformOrderWork(trx, tenantId, platformOrderId);
            return order === null ? { blocker: 'gone' } : autoAcceptBlocker(trx, tenantId, order);
          });
          if ('prepMinutes' in verdict) {
            await desk.decide({
              tenantId, platformOrderId, decision: { kind: 'accept', prepMinutes: verdict.prepMinutes, collectType: null }, source: 'auto', actorUserId: null,
            });
          }
        }
      } catch (err) {
        // Mostly a person who was faster. The order is still there for the next look.
        logger.warn({ platformOrderId, err: describeError(err) }, '[delivery] kendiliğinden karar verilemedi');
      }
    }
  }

  async function work(tenantId: string): Promise<void> {
    for (;;) {
      // Every round, not once: while one platform hangs, orders of the other one keep coming.
      await sweepPending(tenantId);
      const items = await withTenant(db, tenantId, (trx) => claimOutboxTx(trx, tenantId, { leaseSeconds: LEASE_SECONDS, limit: PER_ROUND }));
      if (items.length === 0) return;
      const byOrder = new Map<string, OutboxItem[]>();
      for (const item of items) byOrder.set(item.platformOrderId, [...(byOrder.get(item.platformOrderId) ?? []), item]);
      await Promise.all(
        [...byOrder.values()].map(async (ofOneOrder) => {
          for (const item of ofOneOrder.sort((x, y) => SEQUENCE.indexOf(x.kind) - SEQUENCE.indexOf(y.kind))) {
            try {
              await handle(tenantId, item);
            } catch (err) {
              // Mostly the database. The reservation runs out and the message is tried again.
              logger.error({ kind: item.kind, platformOrderId: item.platformOrderId, err: describeError(err) }, '[delivery] iş yarım kaldı, yeniden denenecek');
              alarm(tenantId, `[delivery] iş yarım kaldı (${item.kind})`);
            }
          }
        }),
      );
    }
  }

  /** One round at a time per business; a kick during a round means one more round. */
  const running = new Map<string, { again: boolean; round: Promise<void> }>();
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;

  function run(tenantId: string): Promise<void> {
    const current = running.get(tenantId);
    if (current !== undefined) {
      current.again = true;
      return current.round;
    }
    if (stopped) return Promise.resolve();
    const state = { again: false, round: Promise.resolve() };
    running.set(tenantId, state);
    state.round = (async () => {
      try {
        do {
          state.again = false;
          await work(tenantId);
        } while (state.again && !stopped);
      } catch (err) {
        logger.error({ err: describeError(err) }, '[delivery] işletmenin platform işleri okunamadı');
        alarm('', '[delivery] platform işleri okunamadı');
      } finally {
        running.delete(tenantId);
      }
    })();
    return state.round;
  }

  const tick = async (): Promise<void> => {
    try {
      const tenants = await listDeliveryWorkTenants(db);
      // A platform that hangs in one business must not hold up the others.
      await Promise.all(tenants.map(run));
    } catch (err) {
      logger.error({ err: describeError(err) }, '[delivery] iş listesi okunamadı');
      alarm('', '[delivery] platform işleri okunamadı');
    }
  };

  const poller = createDeliveryPoller({
    db, desk, yemeksepeti, trendyolGo: config.trendyolGo && { config: config.trendyolGo, fetch: send }, alarm, kick: (tenantId) => void run(tenantId),
  });

  const guard = createShopGuard({
    db, desk, isLocked: deps.isLocked, alarm,
    shops: {
      yemeksepeti: yemeksepeti && yemeksepeti.lookAtShop,
      trendyol_go: config.trendyolGo && createTrendyolGoShops({ config: config.trendyolGo, fetch: send }),
    },
    ...(deps.now === undefined ? {} : { now: deps.now }),
  });

  const menu = config.trendyolGo && createTrendyolGoMenu({ config: config.trendyolGo, fetch: send });
  const reopening = new Set<Promise<void>>();
  let reopenTimer: NodeJS.Timeout | null = null;
  // A round passes over a shop the last one is still waiting for; the others are not held up.
  const reopen = async (): Promise<void> => {
    const round = reopenProducts({ db, menu, isLocked: deps.isLocked, alarm, now: new Date((deps.now ?? Date.now)()) });
    reopening.add(round);
    await round.finally(() => reopening.delete(round));
  };
  return {
    kick: (tenantId) => void run(tenantId),
    workFor: run,
    tick,
    poll: poller.poll,
    guardShops: guard.look,
    guardShop: guard.lookNow,
    reopenProducts: reopen,
    start() {
      timer = setInterval(() => void tick(), TICK_MS);
      timer.unref();
      poller.start();
      guard.start();
      reopenTimer = setInterval(() => void reopen(), REOPEN_EVERY_MS);
      reopenTimer.unref();
    },
    async stop() {
      stopped = true;
      if (timer !== null) clearInterval(timer);
      if (reopenTimer !== null) clearInterval(reopenTimer);
      // First: what it finds may still start a round.
      await poller.stop();
      await guard.stop();
      await Promise.all(reopening);
      await Promise.all([...running.values()].map((r) => r.round));
    },
  };
}
