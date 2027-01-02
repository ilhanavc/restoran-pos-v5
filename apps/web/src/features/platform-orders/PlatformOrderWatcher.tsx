import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import type { PlatformOrderAlert, WaitingPlatformOrder } from '@restoran-pos/shared-types';
import { getErrorMessage } from '../../lib/error';
import { alertTextKey, bodyOf } from './PlatformOrderAlerts';
import { PlatformOrderPopup, clockText, timeLeft, useNow } from './PlatformOrderPopup';
import { ABOVE_DIALOGS } from './press';
import { useAcceptPlatformOrder, usePlatformBoard, useRejectPlatformOrder, type Board } from './api';
import { RING_EVERY_MS, beep, unlockSound, useSoundBlocked } from './sound';
import { usePlatformOrdersStore } from './store';

const TOP = 'pointer-events-auto fixed left-1/2 top-3 z-[10040] w-[min(680px,calc(100vw-24px))] -translate-x-1/2';

/**
 * ADR-067 K8, Amd2 — watches the orders of the delivery platforms on every page, for admin
 * and cashier. It rings until each waiting order has an answer. Without the feature, or
 * without a shop, it draws nothing and makes no sound.
 */
export function PlatformOrderWatcher(): JSX.Element | null {
  const { data: board } = usePlatformBoard();
  if (!board) return null;
  return <Watching board={board} />;
}

function Watching({ board }: { board: Board }): JSX.Element {
  const { t } = useTranslation();
  const { minimized, setMinimized, heard, hasBanner, underWay, closedShops, remember } = usePlatformOrdersStore();
  const accept = useAcceptPlatformOrder();
  const reject = useRejectPlatformOrder();
  const isSoundBlocked = useSoundBlocked();

  const pending = board.waiting.filter((o) => o.status === 'pending');
  const answering = board.waiting.filter((o) => o.status !== 'pending');
  // The order on the screen stays there until it has an answer; then the oldest one that can
  // be answered. One under inquiry must not hold up the others.
  const shownId = useRef<string | null>(null);
  const open = pending.filter((o) => !o.cancelBeingChecked);
  const current = open.find((o) => o.id === shownId.current) ?? open[0] ?? pending[0];
  useEffect(() => {
    shownId.current = current?.id ?? null;
  }, [current?.id]);
  // While a cancellation is being checked nobody can do anything: no reason to ring.
  const isRinging = pending.some((o) => !o.cancelBeingChecked);

  useEffect(() => {
    if (!isRinging) return;
    beep(3);
    const handle = setInterval(() => beep(3), RING_EVERY_MS);
    return () => clearInterval(handle);
  }, [isRinging]);

  useEffect(() => {
    window.addEventListener('pointerdown', unlockSound, true);
    window.addEventListener('keydown', unlockSound, true);
    return () => {
      window.removeEventListener('pointerdown', unlockSound, true);
      window.removeEventListener('keydown', unlockSound, true);
    };
  }, []);

  // Every warning is heard once, also across pages.
  useEffect(() => {
    // All that is said about it: something added to a warning still open is news as well.
    const keyOf = (a: PlatformOrderAlert): string => [a.id, a.kind, ...a.also, bodyOf(a).items].join(':');
    const keys = board.alerts.map(keyOf);
    const fresh = board.alerts.filter((a) => !heard.has(keyOf(a)));
    if (fresh.length === 0 && keys.length === heard.size) return;
    remember({ heard: new Set(keys) });
    if (fresh.length > 0) beep(fresh.every((a) => a.kind === 'auto_accepted') ? 1 : 3);
    if (hasBanner) return;
    // A sound without words would only frighten: on the order page the warning comes as a note,
    // and stays on top of the other pages until somebody presses "Gördüm".
    for (const a of fresh.filter((x) => x.kind !== 'auto_accepted').slice(-3)) {
      const key = `platformOrders.alerts.${alertTextKey(a)}`;
      toast.warning(t(`${key}.title`, { order: `${t(`platformOrders.platform.${a.platform}`)} ${a.code}` }), { description: t(`${key}.body`, bodyOf(a)), duration: 20_000 });
    }
  }, [board.alerts, heard, hasBanner, remember, t]);

  // The platform has answered: said once. If it said no, the warning says it.
  useEffect(() => {
    const now = new Map(answering.map((o) => [o.id, o.status as 'accepting' | 'rejecting']));
    if (now.size === underWay.size && [...now].every(([id, status]) => underWay.get(id) === status)) return;
    for (const [id, status] of underWay) {
      if (now.has(id) || board.alerts.some((a) => a.id === id) || pending.some((o) => o.id === id)) continue;
      toast.success(t(status === 'accepting' ? 'platformOrders.accepted' : 'platformOrders.rejected'));
    }
    remember({ underWay: now });
  }, [answering, board.alerts, pending, underWay, remember, t]);

  // Amd10 — the shop was closed by the program: heard once, and said where no page shows it. The
  // opening is said everywhere, there the warning only disappears.
  useEffect(() => {
    // A break (Amd11) was asked for by somebody here: no news, and its end is said as well.
    const isBreak = new Set(board.closedShops.filter((s) => s.pausedUntil || s.isPauseOver).map((s) => s.connectionId));
    const now = new Map(board.closedShops.map((s) => [s.connectionId, s.platform]));
    const fresh = [...now].filter(([id]) => !closedShops.has(id) && !isBreak.has(id));
    const gone = [...closedShops].filter(([id]) => !now.has(id));
    if (now.size === closedShops.size && gone.length === 0) return;
    remember({ closedShops: now });
    if (fresh.length > 0) beep(3);
    for (const [, platform] of hasBanner ? [] : fresh) {
      toast.warning(t('platformOrders.shopClosed.title', { platform: t(`platformOrders.platform.${platform}`) }), { description: t('platformOrders.shopClosed.body'), duration: 20_000 });
    }
    for (const [, platform] of gone) toast.success(t('platformOrders.shopClosed.opened', { platform: t(`platformOrders.platform.${platform}`) }));
  }, [board.closedShops, closedShops, hasBanner, remember, t]);

  // The next first order opens the window again only if it was closed by being answered.
  useEffect(() => {
    if (pending.length === 0 && minimized) setMinimized(false);
  }, [pending.length, minimized, setMinimized]);

  const failed = (err: unknown): void => {
    toast.error(getErrorMessage(err));
  };

  return (
    <>
      {/* The window takes no focus, so a screen reader is told here. */}
      <p className="sr-only" role="status">
        {current === undefined ? '' : t('platformOrders.announce', { order: `${t(`platformOrders.platform.${current.platform}`)} ${current.code}` })}
      </p>
      {current !== undefined && minimized && (
        <Minimized order={current} count={pending.length} skewMs={board.skewMs} onOpen={() => setMinimized(false)} />
      )}
      {current !== undefined && !minimized && (
        <PlatformOrderPopup
          key={current.id}
          order={current}
          next={pending.filter((o) => o.id !== current.id)}
          skewMs={board.skewMs}
          isSending={accept.isPending || reject.isPending}
          onAccept={(input) => accept.mutate({ id: current.id, ...input }, { onError: failed })}
          onReject={(reason) => reject.mutate({ id: current.id, reason }, { onError: failed })}
          onMinimize={() => setMinimized(true)}
        />
      )}
      {current === undefined && answering.length > 0 && (
        <p role="status" className={`${TOP} rounded-lg border border-indigo-300 bg-white px-4 py-3 text-center text-sm font-semibold text-indigo-900 shadow-lg`}>
          {t(answering[0]!.status === 'accepting' ? 'platformOrders.accepting' : 'platformOrders.rejecting', {
            order: `${t(`platformOrders.platform.${answering[0]!.platform}`)} ${answering[0]!.code}`,
          })}
        </p>
      )}
      {isSoundBlocked && isRinging && (
        <button
          type="button"
          onClick={unlockSound}
          onPointerDown={ABOVE_DIALOGS.onPointerDown}
          className="pointer-events-auto fixed bottom-4 left-1/2 z-[10041] inline-flex min-h-12 -translate-x-1/2 items-center rounded-lg bg-amber-500 px-5 text-[15px] font-bold text-stone-950 shadow-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
        >
          {t('platformOrders.soundBlocked')}
        </button>
      )}
    </>
  );
}

function Minimized({ order, count, skewMs, onOpen }: { order: WaitingPlatformOrder; count: number; skewMs: number; onOpen: () => void }): JSX.Element {
  const { t } = useTranslation();
  const left = timeLeft(order, skewMs, useNow());
  return (
    <div onPointerDown={ABOVE_DIALOGS.onPointerDown} className={`${TOP} flex items-center justify-between gap-3 rounded-lg bg-red-700 py-2 pl-4 pr-2 font-bold text-white shadow-lg`}>
      <p className="min-w-0 truncate" aria-live="off">
        {[t('platformOrders.waitingCount', { orderCount: count }), `${t(`platformOrders.platform.${order.platform}`)} ${order.code}`, left === null ? null : clockText(left)]
          .filter((part) => part !== null)
          .join(' · ')}
      </p>
      <button
        type="button"
        onClick={onOpen}
        className="inline-flex min-h-11 shrink-0 items-center rounded-md bg-white px-4 text-sm font-bold text-red-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
      >
        {t('platformOrders.open')}
      </button>
    </div>
  );
}
