import type { Kysely, Transaction } from 'kysely';
import {
  claimDeliveryPolls,
  markDeliverySynced,
  notePlatformCancel,
  readDeliveryConnection,
  readDeliverySync,
  readKnownPlatformOrders,
  recentlyUnconfirmedCancels,
  withTenant,
  type DB,
  type DeliveryConnection,
  type DeliveryConnectionRef,
} from '@restoran-pos/db';
import { DeliveryOrderFormatError } from '@restoran-pos/shared-domain';
import { z } from 'zod';
import { logger } from '../logger.js';
import type { TrendyolGoConfig } from './config.js';
import { describeError } from './describe-error.js';
import type { DeliveryDesk } from './desk.js';
import { DeliveryPlatformError } from './http.js';
import { fetchTrendyolGoChanges, readTrendyolGoPackage } from './trendyol-go-client.js';
import { isTrendyolGoNews, newlyCancelledItems, takeTrendyolGoPackage } from './trendyol-go-intake.js';
import type { YemeksepetiClient } from './yemeksepeti-client.js';

/**
 * ADR-067 K7 — what no webhook told us about. Trendyol Go gives up after three attempts, so
 * its list of changes is read every ten seconds; Yemeksepeti lists its cancelled orders, read every
 * five. How often is decided by the database (mig 098), which also keeps two processes apart.
 */
const LOOK_EVERY_MS = 10_000;
const MINUTE = 60_000;
/** What changed in the last two hours, or since the last look that worked if that is longer ago. */
const LOOK_BACK_MS = 120 * MINUTE;
const LOOK_BACK_AT_MOST_MS = 24 * 60 * MINUTE;
/** Our clock and theirs, and a list that was read while it changed. */
const OVERLAP_MS = 10 * MINUTE;
/** One lost answer is nothing: the next look reads the same list. */
const SILENT_FOR_MS = 10 * MINUTE;
const MAX_REMEMBERED = 1_000;

/** All that is needed to see whether there is anything to do; most packages have no news. */
const HeaderSchema = z.object({ id: z.string().regex(/^[A-Za-z0-9]{1,128}$/), packageStatus: z.string(), packageCreationDate: z.number() });

export interface DeliveryPoller {
  poll(): Promise<void>;
  start(): void;
  stop(): Promise<void>;
}

export function createDeliveryPoller(deps: {
  db: Kysely<DB>;
  desk: DeliveryDesk;
  yemeksepeti: YemeksepetiClient | null;
  trendyolGo: { config: TrendyolGoConfig; fetch: typeof fetch } | null;
  /** Of the worker: a few per business and reason in a quarter of an hour. */
  alarm: (key: string, message: string) => void;
  kick: (tenantId: string) => void;
}): DeliveryPoller {
  const { db, desk, yemeksepeti, trendyolGo, alarm } = deps;
  const platforms = [...(trendyolGo === null ? [] : (['trendyol_go'] as const)), ...(yemeksepeti === null ? [] : (['yemeksepeti'] as const))];

  /** The same package comes back with every look for hours: one alarm for it is enough (K6.7). */
  const reported = new Set<string>();
  const reportOnce = (connection: DeliveryConnection, packageId: string, code: string): void => {
    const id = `${connection.connectionId}|${packageId}|${code}`;
    if (reported.has(id)) return;
    if (reported.size >= MAX_REMEMBERED) reported.delete(reported.values().next().value ?? '');
    reported.add(id);
    const message = `[delivery] ${connection.platform}: listedeki sipariş alınamadı (${code})`;
    logger.error({ platform: connection.platform, connectionId: connection.connectionId, code }, message);
    alarm(connection.connectionId, message);
  };

  async function lookAtTrendyolGo(
    client: NonNullable<typeof trendyolGo>, connection: DeliveryConnection, sync: { syncedAt: Date | null; onSince: Date | null }, now: Date,
  ): Promise<{ isDone: boolean }> {
    const inTenant = <T>(run: (trx: Transaction<DB>) => Promise<T>): Promise<T> => withTenant(db, connection.tenantId, run);
    const since = Math.min(now.getTime() - LOOK_BACK_MS, (sync.syncedAt ?? now).getTime() - OVERLAP_MS);
    const from = new Date(Math.max(since, now.getTime() - LOOK_BACK_AT_MOST_MS));
    const { packages: listed, isCut } = await fetchTrendyolGoChanges(client, connection, from);
    // Dealt with all the same: throwing it away would find the same list again ten seconds later.
    if (isCut) reportOnce(connection, `cut-${String(Math.floor(now.getTime() / (15 * MINUTE)))}`, 'LIST_TOO_LONG');
    const packages = listed.flatMap((value) => {
      const header = HeaderSchema.safeParse(value);
      if (header.success) return [{ ...header.data, value }];
      // Only to tell them apart; without a number, once in a quarter of an hour. Never logged.
      const id = (value as { id?: unknown } | null)?.id;
      reportOnce(connection, typeof id === 'string' ? id.slice(0, 128) : `quarter-${String(Math.floor(now.getTime() / (15 * MINUTE)))}`, 'HEADER_UNREADABLE');
      return [];
    });
    const known = await inTenant((trx) => readKnownPlatformOrders(trx, connection, [...new Set(packages.map((p) => p.id))]));
    let created = false;
    let isDone = true;
    for (const { id, packageStatus, packageCreationDate, value } of packages) {
      const here = known.get(id);
      // Dealt with elsewhere before the shop was switched on here: no missed order. One that
      // still waits for an answer is taken, however old.
      const ours = packageStatus === 'Created' || (sync.onSince !== null && packageCreationDate >= sync.onSince.getTime());
      const wanted = here === undefined ? ours : isTrendyolGoNews(here, packageStatus) || newlyCancelledItems(here, value) !== null;
      if (!wanted) continue;
      try {
        const taken = await takeTrendyolGoPackage({ db, desk }, connection, readTrendyolGoPackage(connection, value), 'poll');
        created ||= taken.created;
      } catch (err) {
        // One bad package must not hide the next one.
        if (err instanceof DeliveryOrderFormatError) reportOnce(connection, id, `FIELD_${err.path}`);
        else if (err instanceof DeliveryPlatformError) reportOnce(connection, id, err.code);
        else {
          // Mostly the database: it is tried again, however old the change is by then.
          isDone = false;
          logger.error({ err: describeError(err), connectionId: connection.connectionId }, '[delivery] listedeki sipariş yazılamadı, yeniden denenecek');
          alarm(connection.connectionId, '[delivery] listedeki sipariş yazılamadı');
        }
      }
    }
    if (created) {
      desk.changed(connection.tenantId);
      deps.kick(connection.tenantId);
    }
    return { isDone };
  }

  /** The list is not proof enough to throw food away: the report is asked, as after a webhook (K6.1). */
  async function lookAtYemeksepeti(client: YemeksepetiClient, connection: DeliveryConnection): Promise<void> {
    const cancelled = await client.listCancelled(connection.connectionId);
    const missed = await withTenant(db, connection.tenantId, async (trx) => {
      const known = await readKnownPlatformOrders(trx, connection, [...new Set(cancelled)]);
      const open = [...known.values()].filter((o) => !o.cancelRequested && !['rejected', 'expired', 'cancelled'].includes(o.status));
      const denied = await recentlyUnconfirmedCancels(trx, connection.tenantId, open.map((o) => o.id));
      const news = open.filter((o) => !denied.has(o.id));
      for (const { id } of news) await notePlatformCancel(trx, { tenantId: connection.tenantId, connectionId: connection.connectionId, id });
      return news.length;
    });
    if (missed === 0) return;
    logger.info({ connectionId: connection.connectionId, missed }, '[delivery] kaçmış iptal haberi bulundu');
    desk.changed(connection.tenantId);
    deps.kick(connection.tenantId);
  }

  async function look(ref: DeliveryConnectionRef): Promise<void> {
    const now = new Date();
    const { connection, sync } = await withTenant(db, ref.tenantId, async (trx) => ({
      connection: await readDeliveryConnection(trx, ref), sync: await readDeliverySync(trx, ref),
    }));
    if (connection === null) return;
    try {
      if (connection.platform === 'trendyol_go' && trendyolGo !== null) {
        const { isDone } = await lookAtTrendyolGo(trendyolGo, connection, sync, now);
        if (!isDone) return;
      }
      else if (connection.platform === 'yemeksepeti' && yemeksepeti !== null) await lookAtYemeksepeti(yemeksepeti, connection);
      else return;
      await withTenant(db, ref.tenantId, (trx) => markDeliverySynced(trx, ref, now));
    } catch (err) {
      const code = err instanceof DeliveryPlatformError ? err.code : 'UNEXPECTED';
      const message = `[delivery] ${connection.platform}: sipariş listesi okunamıyor (${code})`;
      logger.warn({ platform: connection.platform, connectionId: ref.connectionId, code, ...(code === 'UNEXPECTED' ? { err: describeError(err) } : {}) }, message);
      if (sync.syncedAt === null || now.getTime() - sync.syncedAt.getTime() > SILENT_FOR_MS) alarm(ref.connectionId, message);
    }
  }

  const running = new Map<string, Promise<void>>();
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;

  const poll = async (): Promise<void> => {
    if (stopped) return;
    try {
      const due = await claimDeliveryPolls(db, platforms);
      // A platform that hangs in one shop must not hold up the others, nor be asked twice there.
      await Promise.all(
        due.filter((ref) => !running.has(ref.connectionId)).map((ref) => {
          const round = look(ref)
            .catch((err: unknown) => {
              logger.error({ err: describeError(err), connectionId: ref.connectionId }, '[delivery] sipariş listesi işlenemedi');
              alarm(ref.connectionId, '[delivery] sipariş listesi işlenemedi');
            })
            .finally(() => running.delete(ref.connectionId));
          running.set(ref.connectionId, round);
          return round;
        }),
      );
    } catch (err) {
      logger.error({ err: describeError(err) }, '[delivery] okunacak dükkânlar bulunamadı');
      alarm('', '[delivery] okunacak dükkânlar bulunamadı');
    }
  };

  return {
    poll,
    start() {
      // At once: the program may have been away while the platforms were talking to it.
      void poll();
      timer = setInterval(() => void poll(), LOOK_EVERY_MS);
      timer.unref();
    },
    async stop() {
      stopped = true;
      if (timer !== null) clearInterval(timer);
      await Promise.all(running.values());
    },
  };
}
