import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useLocation } from 'react-router-dom';
import { toast } from 'sonner';
import type { PlatformOrderAlert } from '@restoran-pos/shared-types';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../../components/ui/dialog';
import { getErrorMessage } from '../../lib/error';
import { useAuthStore } from '../../store/auth';
import { formatDateTimeShort, formatTimeHm } from '../dashboard/lib/format';
import { money } from './PlatformOrderPopup';
import { usePressGuard } from './press';
import { usePlatformOrdersStore } from './store';
import { useAcknowledgePlatformOrders, useClosePlatformOrderOnRoad, usePlatformBoard, useStopAutoAccept, type Board } from './api';

/** Good to know, nothing is lost. */
const CALM: ReadonlySet<PlatformOrderAlert['kind']> = new Set(['handled_elsewhere', 'cancel_unconfirmed', 'stage_failed']);
/** The page below keeps most of a small till; the rest is one press away. */
const VISIBLE_ROWS = 2;

const FRAME =
  'inline-flex h-11 shrink-0 items-center justify-center rounded-md border bg-white px-3 text-sm font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 disabled:cursor-not-allowed disabled:opacity-60';
const BUTTON = `${FRAME} border-stone-300 text-stone-800 hover:bg-stone-50`;

/**
 * ADR-067 Amd2 item 2 — what went wrong with a platform order, on top of every page like the
 * lost kitchen slips. Each row stays until somebody has pressed its button.
 */
export function PlatformOrderAlerts(): JSX.Element | null {
  const { data: board } = usePlatformBoard();
  const remember = usePlatformOrdersStore((s) => s.remember);
  useEffect(() => {
    remember({ hasBanner: true });
    return () => remember({ hasBanner: false });
  }, [remember]);
  if (!board || (board.alerts.length === 0 && board.closedShops.length === 0)) return null;
  return <Alerts board={board} />;
}

/** "14:30", and with the day when it is another one. */
export const whenText = (iso: string): string =>
  new Date(iso).toDateString() === new Date().toDateString() ? formatTimeHm(iso) : formatDateTimeShort(iso);

function Alerts({ board }: { board: Board }): JSX.Element {
  const { t } = useTranslation();
  const { pathname } = useLocation();
  const [isExpanded, setIsExpanded] = useState(false);
  const autoAccepted = board.alerts.filter((a) => a.kind === 'auto_accepted');
  const others = board.alerts.filter((a) => a.kind !== 'auto_accepted').reverse();
  const visible = isExpanded ? others : others.slice(0, VISIBLE_ROWS);
  const hidden = others.length - VISIBLE_ROWS;
  // Rows move up when one is closed and down when one arrives: a second press must not close
  // a warning nobody has read.
  const isMeant = usePressGuard([...board.closedShops.map((s) => s.connectionId), ...visible.map((a) => a.id + a.version)].join());
  const connections = [...new Set(autoAccepted.map((a) => a.connectionId))];
  return (
    <section aria-label={t('platformOrders.alerts.title')} className="max-h-[45vh] overflow-y-auto border-b border-stone-200 bg-stone-50 py-2 pl-16 pr-4 text-sm">
      <div role="alert">
        <ul className="space-y-2">
          {/* No "Gördüm": it goes when the shop is open again. */}
          {board.closedShops.map((shop) => shop.pausedUntil || shop.isPauseOver ? (
            <li key={shop.connectionId} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-l-[5px] border-amber-300 border-l-amber-500 bg-white px-3 py-2">
              <div className="min-w-0 flex-1">
                <p className="font-bold text-stone-900">{t(shop.pausedUntil ? 'platformOrders.pause.alertTitle' : 'platformOrders.pause.openingTitle', { platform: t(`platformOrders.platform.${shop.platform}`) })}</p>
                <p className="text-[13px] text-stone-700">{shop.pausedUntil ? t('platformOrders.pause.alertBody', { when: whenText(shop.pausedUntil) }) : t('platformOrders.pause.opening')}</p>
              </div>
              {pathname !== '/platformda-satis' && <Link to="/platformda-satis" className={BUTTON}>{t('platformOrders.pause.manage')}</Link>}
            </li>
          ) : (
            <li key={shop.connectionId} className="rounded-lg border border-l-[5px] border-red-300 border-l-red-700 bg-white px-3 py-2">
              <p className="font-bold text-stone-900">
                {t('platformOrders.shopClosed.title', { platform: t(`platformOrders.platform.${shop.platform}`) })}{' '}
                <span className="font-normal text-stone-600">{formatTimeHm(shop.since)}</span>
              </p>
              <p className="text-[13px] text-stone-700">{t('platformOrders.shopClosed.body')}</p>
            </li>
          ))}
          {visible.map((alert) => (
            <Row key={`${alert.id}:${alert.kind}`} alert={alert} isMeant={isMeant} />
          ))}
        </ul>
      </div>
      {hidden > 0 && (
        <button
          type="button"
          aria-expanded={isExpanded}
          onClick={() => setIsExpanded((v) => !v)}
          className="mt-1 inline-flex h-11 items-center rounded-md px-2 font-semibold underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
        >
          {isExpanded ? t('platformOrders.alerts.less') : t('platformOrders.alerts.more', { alertCount: hidden })}
        </button>
      )}
      {connections.map((id) => (
        <AutoAccepted key={id} alerts={autoAccepted.filter((a) => a.connectionId === id)} />
      ))}
    </section>
  );
}

export const alertTextKey = (alert: PlatformOrderAlert): string => (alert.kind === 'cancelled' && alert.hadBill ? 'cancelled_in_kitchen' : alert.kind);
/** What the words of a warning may name: "2× Kıymalı Pide, 1× Ayran". */
export const bodyOf = (alert: PlatformOrderAlert): { items: string } => ({
  // A server of before this field (after a rollback) does not send it.
  items: ((alert.cancelledItems as PlatformOrderAlert['cancelledItems'] | undefined) ?? []).map((item) => `${String(item.quantity)}× ${item.name}`).join(', '),
});
const seenOf = ({ id, version }: PlatformOrderAlert): { id: string; version: string } => ({ id, version });

const useName = (): ((a: PlatformOrderAlert) => string) => {
  const { t } = useTranslation();
  return (a) => `${t(`platformOrders.platform.${a.platform}`)} ${a.code}`;
};

function Row({ alert, isMeant }: { alert: PlatformOrderAlert; isMeant: () => boolean }): JSX.Element {
  const { t } = useTranslation();
  const nameOf = useName();
  const isAdmin = useAuthStore((s) => s.user?.role === 'admin');
  const acknowledge = useAcknowledgePlatformOrders();
  const close = useClosePlatformOrderOnRoad();
  const [isConfirming, setIsConfirming] = useState(false);
  const order = nameOf(alert);
  const onError = (err: unknown): void => {
    toast.error(getErrorMessage(err));
  };
  const textKey = alertTextKey(alert);

  return (
    <li
      className={`flex flex-wrap items-center justify-between gap-3 rounded-lg border border-l-[5px] bg-white px-3 py-2 ${
        CALM.has(alert.kind) ? 'border-amber-300 border-l-amber-500' : 'border-red-300 border-l-red-700'
      }`}
    >
      <div className="min-w-0 flex-1">
        <p className="font-bold text-stone-900">
          {t(`platformOrders.alerts.${textKey}.title`, { order })} <span className="font-normal text-stone-600">{formatTimeHm(alert.at)}</span>
        </p>
        <p className="text-[13px] text-stone-700">{t(`platformOrders.alerts.${textKey}.body`, bodyOf(alert))}</p>
        {alert.also.map((kind) => (
          <p key={kind} className="text-[13px] text-stone-700">
            <strong>{t(`platformOrders.alerts.${kind}.title`, { order })}.</strong> {t(`platformOrders.alerts.${kind}.body`, bodyOf(alert))}
          </p>
        ))}
      </div>
      {alert.kind !== 'cancelled_on_road' ? (
        <button type="button" className={BUTTON} disabled={acknowledge.isPending} onClick={() => isMeant() && acknowledge.mutate([seenOf(alert)], { onError })}>
          {t('platformOrders.alerts.seen')}
        </button>
      ) : isAdmin ? (
        <button
          type="button"
          onClick={() => isMeant() && setIsConfirming(true)}
          className="inline-flex h-11 shrink-0 items-center rounded-md bg-red-700 px-3 text-sm font-bold text-white hover:bg-red-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
        >
          {t('platformOrders.closeOnRoad.open')}
        </button>
      ) : (
        <p className="shrink-0 text-[13px] font-semibold text-stone-700">{t('platformOrders.closeOnRoad.adminOnly')}</p>
      )}
      <Dialog open={isConfirming} onOpenChange={(open) => !close.isPending && setIsConfirming(open)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('platformOrders.closeOnRoad.title', { order })}</DialogTitle>
            <DialogDescription>{t('platformOrders.closeOnRoad.body', { total: money(alert.saleTotalCents) })}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={close.isPending} onClick={() => setIsConfirming(false)}>
              {t('platformOrders.closeOnRoad.keep')}
            </Button>
            <Button
              type="button"
              disabled={close.isPending}
              style={{ background: 'var(--v3-danger, #dc2626)', color: '#fff' }}
              onClick={() => close.mutate(alert.id, { onError, onSuccess: () => setIsConfirming(false) })}
            >
              {t(close.isPending ? 'platformOrders.sending' : 'platformOrders.closeOnRoad.confirm')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </li>
  );
}

/** One line per shop however many there are: with automatic acceptance on, they are the ordinary case. */
function AutoAccepted({ alerts }: { alerts: readonly PlatformOrderAlert[] }): JSX.Element {
  const { t } = useTranslation();
  const nameOf = useName();
  const acknowledge = useAcknowledgePlatformOrders();
  const stop = useStopAutoAccept();
  const last = alerts[alerts.length - 1]!;
  const onError = (err: unknown): void => {
    toast.error(getErrorMessage(err));
  };
  const details = [
    money(last.saleTotalCents),
    t(`platformOrders.pay.${last.collectType ?? 'online'}`),
    last.prepMinutes === null ? null : t('platformOrders.minutes', { minutes: last.prepMinutes }),
    alerts.length > 1 ? t('platformOrders.auto.more', { orderCount: alerts.length - 1 }) : null,
  ].filter((part) => part !== null);
  return (
    <div role="status" className="mt-2 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-l-[5px] border-green-300 border-l-green-700 bg-white px-3 py-2 first:mt-0">
      <div className="min-w-0 flex-1">
        <p className="font-bold text-stone-900">{t('platformOrders.auto.title', { order: nameOf(last) })}</p>
        <p className="text-[13px] text-stone-700">{details.join(' · ')}</p>
      </div>
      {/* Apart from "Gördüm": the cashier cannot switch it on again. */}
      <button
        type="button"
        className={`${FRAME} mr-8 border-red-300 text-red-700 hover:bg-red-50`}
        disabled={stop.isPending}
        onClick={() =>
          stop.mutate(last.connectionId, {
            onError,
            onSuccess: () => toast.success(t('platformOrders.auto.stopped', { platform: t(`platformOrders.platform.${last.platform}`) })),
          })
        }
      >
        {t('platformOrders.auto.stop')}
      </button>
      <button type="button" className={BUTTON} disabled={acknowledge.isPending} onClick={() => acknowledge.mutate(alerts.map(seenOf), { onError })}>
        {t('platformOrders.alerts.seen')}
      </button>
    </div>
  );
}
