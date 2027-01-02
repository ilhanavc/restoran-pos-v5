import type { Kysely } from 'kysely';
import {
  listShopsToWatch,
  moveShopClosingTx,
  readDeliveryConnection,
  readWatchedShop,
  withTenant,
  type DB,
  type DeliveryConnection,
  type DeliveryConnectionRef,
  type DeliveryPlatform,
  type ShopClosing,
} from '@restoran-pos/db';
import { writeAudit } from '../audit/writeAudit.js';
import { logger } from '../logger.js';
import { describeError } from './describe-error.js';
import type { DeliveryDesk } from './desk.js';
import { DeliveryPlatformError, mayHaveArrived } from './http.js';

/** What the platform says about one shop, and the way to change exactly that. */
export interface ShopView {
  /** `other`: neither open nor closed by hand, as far as we know. */
  state: 'open' | 'closed' | 'other';
  /** Outside these hours nothing is changed: the platform keeps the shop shut by itself. */
  isWorkingTime: boolean;
  /** Throws `DeliveryPlatformError` unless the platform has said yes. */
  change(to: 'open' | 'closed'): Promise<void>;
}
export type LookAtShop = (connection: DeliveryConnection, now: Date) => Promise<ShopView>;

const LOOK_EVERY_MS = 20_000;
const MINUTE = 60_000;
/** On top of the minute after which a printer program counts as gone: three since its last word. */
const OFFLINE_FOR_MS = 2 * MINUTE;
const ONLINE_FOR_MS = MINUTE;
/** Not looked for longer than this (restart, database away): what was before says nothing. */
const GAP_MS = MINUTE;
/** Closed already, or outside its hours: the platform is not asked every time. */
const ASK_AGAIN_MS = 5 * MINUTE;
const RETRY_MS = MINUTE;
const STILL_CLOSED_MS = 10 * MINUTE;

export interface ShopGuard {
  look(): Promise<void>;
  /** The same for one shop, at once: somebody has just asked for a break, or ended it. */
  lookNow(connectionId: string): Promise<void>;
  start(): void;
  stop(): Promise<void>;
}

/**
 * ADR-067 Amd10 — nobody would see an order of a restaurant whose printers cannot be reached, so
 * its shop is closed on the platform until they are back. How long is counted HERE, in memory:
 * after an outage of our own every count starts again, or it would close every shop.
 *
 * Amd11 — a break somebody asked for closes it as well, at once. Whatever closed it, the shop is
 * opened only when NEITHER reason is left.
 */
export function createShopGuard(deps: {
  db: Kysely<DB>;
  desk: DeliveryDesk;
  shops: Readonly<Record<DeliveryPlatform, LookAtShop | null>>;
  isLocked: (tenantId: string) => boolean;
  /** Of the worker: a few per business and reason in a quarter of an hour. */
  alarm: (key: string, message: string) => void;
  now?: () => number;
}): ShopGuard {
  const { db, desk, alarm } = deps;
  const clock = deps.now ?? Date.now;
  const seen = new Map<string, { online: boolean; since: number; at: number; askAfter: number; wants: 'closed' | 'open' | null }>();

  /** Our mark moves together with its audit row. `false` = somebody else had moved it. */
  const move = (c: DeliveryConnection, from: ShopClosing | null, to: ShopClosing | null, event?: { type: 'shop_closed' | 'shop_opened'; reason: string }): Promise<boolean> =>
    withTenant(db, c.tenantId, async (trx) => {
      if (!(await moveShopClosingTx(trx, c, from, to, new Date(clock())))) return false;
      if (event !== undefined) {
        await writeAudit(trx, {
          tenantId: c.tenantId, eventType: `platform_connection.${event.type}`, actorUserId: null, entityType: 'platform_connection', entityId: c.connectionId,
          rawPayload: { connection_id: c.connectionId, platform: c.platform, reason: event.reason },
        });
      }
      return true;
    });

  async function close(c: DeliveryConnection, view: ShopView, closing: 'closing' | null, reason: string): Promise<boolean> {
    // Not open: closed by the restaurant or by the platform, and not ours to open later. With
    // our mark on it, our own request had arrived after all.
    if (closing === null && view.state !== 'open') return false;
    if (view.state === 'other') throw new DeliveryPlatformError('SHOP_STATE_UNKNOWN');
    if (!view.isWorkingTime) return false;
    // Before the request: whoever finds the mark knows that the shop may be closed by us.
    if (closing === null && !(await move(c, null, 'closing'))) return false;
    if (view.state === 'open') {
      try {
        await view.change('closed');
      } catch (err) {
        // A plain no: the shop is open, and if somebody closes it now, that is not ours to undo.
        if (!mayHaveArrived(err)) await move(c, 'closing', null);
        throw err;
      }
    }
    // Without our mark nobody would open it again.
    if (!(await move(c, 'closing', 'closed', { type: 'shop_closed', reason }))) throw new DeliveryPlatformError('MARK_LOST');
    logger.warn({ platform: c.platform, connectionId: c.connectionId, reason }, '[delivery] dükkân platformda kapatıldı');
    desk.changed(c.tenantId);
    return true;
  }

  async function open(c: DeliveryConnection, view: ShopView, closing: ShopClosing, reason: string): Promise<boolean> {
    if (view.state === 'open') {
      // Somebody opened it on the platform's own screen, or our last request had arrived.
      if (await move(c, closing, null, closing === 'closed' ? { type: 'shop_opened', reason: 'already_open' } : undefined)) desk.changed(c.tenantId);
      return true;
    }
    if (!view.isWorkingTime) return false;
    if (view.state !== 'closed') throw new DeliveryPlatformError('SHOP_STATE_UNKNOWN');
    await view.change('open');
    if (await move(c, closing, null, { type: 'shop_opened', reason })) {
      logger.info({ platform: c.platform, connectionId: c.connectionId, reason }, '[delivery] dükkân platformda yeniden açıldı');
      desk.changed(c.tenantId);
    }
    return true;
  }

  async function lookAt(ref: DeliveryConnectionRef): Promise<void> {
    const { shop, connection } = await withTenant(db, ref.tenantId, async (trx) => ({
      shop: await readWatchedShop(trx, ref), connection: await readDeliveryConnection(trx, ref),
    }));
    if (shop === null || connection === null) return;
    const now = clock();
    let state = seen.get(ref.connectionId);
    if (state === undefined || state.online !== shop.printersOnline || now - state.at > GAP_MS) {
      state = { online: shop.printersOnline, since: now, at: now, askAfter: 0, wants: null };
      seen.set(ref.connectionId, state);
    }
    state.at = now;
    // K12.5 — its orders are turned down by themselves; opening it would only collect more.
    if (deps.isLocked(ref.tenantId)) return;
    const { closing } = shop;
    const lasted = now - state.since;
    const isPaused = shop.pausedUntil !== null && shop.pausedUntil.getTime() > now;
    const wantsClosed = closing !== 'closed' && (isPaused || (shop.isGuarded && !state.online && lasted >= OFFLINE_FOR_MS));
    // Switched off meanwhile: opened at once, or it would stay closed for good.
    const wantsOpen = closing !== null && !isPaused && (!shop.isGuarded || (state.online && lasted >= ONLINE_FOR_MS));
    const wants = wantsClosed ? 'closed' : wantsOpen ? 'open' : null;
    // The waiting below was for the other wish.
    if (wants !== state.wants) Object.assign(state, { wants, askAfter: 0 });
    if ((!wantsClosed && !wantsOpen) || now < state.askAfter) return;
    // It was closed before that break ended.
    const isPauseOver = shop.pausedUntil !== null && shop.closingSince !== null && shop.pausedUntil >= shop.closingSince;
    try {
      const lookAtShop = deps.shops[connection.platform as DeliveryPlatform];
      if (lookAtShop === null) throw new DeliveryPlatformError('PLATFORM_OFF');
      const view = await lookAtShop(connection, new Date(now));
      const isDone =
        closing !== null && wantsOpen
          ? await open(connection, view, closing, isPauseOver ? 'pause_over' : shop.isGuarded ? 'printers_back' : 'switched_off')
          : await close(connection, view, closing === 'closing' ? closing : null, isPaused ? 'paused' : 'printers_offline');
      state.askAfter = now + (isDone ? 0 : wantsOpen ? RETRY_MS : ASK_AGAIN_MS);
    } catch (err) {
      state.askAfter = now + RETRY_MS;
      const code = err instanceof DeliveryPlatformError ? err.code : 'UNEXPECTED';
      const message = `[delivery] ${connection.platform}: dükkân platformda ${wantsOpen ? 'açılamıyor' : 'kapatılamıyor'} (${code})`;
      logger.warn({ platform: connection.platform, connectionId: ref.connectionId, code, ...(code === 'UNEXPECTED' ? { err: describeError(err) } : {}) }, message);
      // The first failures of an opening are ordinary: the line has only just come back.
      if (wantsClosed || !shop.isGuarded || code === 'PLATFORM_OFF' || lasted >= STILL_CLOSED_MS) alarm(ref.connectionId, message);
    }
  }

  const running = new Map<string, Promise<void>>();
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;

  const look = async (only?: string): Promise<void> => {
    if (stopped) return;
    try {
      const refs = await listShopsToWatch(db);
      const listed = new Set(refs.map((r) => r.connectionId));
      for (const id of seen.keys()) if (!listed.has(id)) seen.delete(id);
      // A platform that hangs for one shop must not hold up the others.
      await Promise.all(
        refs.filter((ref) => !running.has(ref.connectionId) && (only === undefined || ref.connectionId === only)).map((ref) => {
          const round = lookAt(ref)
            .catch((err: unknown) => {
              logger.error({ err: describeError(err), connectionId: ref.connectionId }, '[delivery] dükkânın yazıcı bağlantısına bakılamadı');
              alarm(ref.connectionId, '[delivery] dükkânın yazıcı bağlantısına bakılamadı');
            })
            .finally(() => running.delete(ref.connectionId));
          running.set(ref.connectionId, round);
          return round;
        }),
      );
    } catch (err) {
      logger.error({ err: describeError(err) }, '[delivery] izlenecek dükkânlar bulunamadı');
      alarm('', '[delivery] izlenecek dükkânlar bulunamadı');
    }
  };

  return {
    look: () => look(),
    lookNow: look,
    start() {
      timer = setInterval(() => void look(), LOOK_EVERY_MS);
      timer.unref();
    },
    async stop() {
      stopped = true;
      if (timer !== null) clearInterval(timer);
      await Promise.all(running.values());
    },
  };
}
