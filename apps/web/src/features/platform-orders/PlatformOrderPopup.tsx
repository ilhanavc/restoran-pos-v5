import { useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatMoney, isOneDiscount } from '@restoran-pos/shared-domain';
import type { PlatformOrderReason, WaitingPlatformOrder } from '@restoran-pos/shared-types';
import { Choices } from './Choices';
import { ABOVE_DIALOGS, usePressGuard } from './press';

export const PREP_CHOICES = [15, 30, 45, 60] as const;
const DEFAULT_PREP = 30;
/** From here on the remaining time is shown in red. */
const HURRY_MS = 2 * 60_000;

const BUTTON =
  'inline-flex min-h-12 items-center justify-center rounded-lg px-4 text-[15px] font-bold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 disabled:cursor-not-allowed disabled:border-stone-200 disabled:bg-stone-200 disabled:text-stone-600';

export const money = (cents: number): string => formatMoney(cents as never);

/** Milliseconds left on the clock of the server; `null` = the platform names no limit. */
export const timeLeft = (order: WaitingPlatformOrder, skewMs: number, now: number): number | null =>
  order.expiresAt === null ? null : Math.max(0, new Date(order.expiresAt).getTime() - (now + skewMs));

export const clockText = (ms: number): string => {
  const seconds = Math.floor(ms / 1000);
  return `${String(Math.floor(seconds / 60))}:${String(seconds % 60).padStart(2, '0')}`;
};

export function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const handle = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(handle);
  }, []);
  return now;
}

interface PopupProps {
  order: WaitingPlatformOrder;
  /** Others that wait for a decision too. */
  next: readonly WaitingPlatformOrder[];
  skewMs: number;
  isSending: boolean;
  onAccept: (input: { prepMinutes: number; collectType?: 'cash' | 'card' }) => void;
  onReject: (reason: PlatformOrderReason) => void;
  onMinimize: () => void;
}

/**
 * ADR-067 K8 — a new order of a delivery platform, over whatever page is open; the place and
 * the frame of the caller window, one layer below it. It takes no focus: somebody may be
 * typing an order. Accepting needs one press, rejecting a reason the platform understands.
 */
export function PlatformOrderPopup({ order, next, skewMs, isSending, onAccept, onReject, onMinimize }: PopupProps): JSX.Element {
  const { t } = useTranslation();
  const now = useNow();
  const ids = { title: useId(), pay: useId(), prep: useId(), reason: useId() };
  const [prep, setPrep] = useState<number>(DEFAULT_PREP);
  const [collectType, setCollectType] = useState<'cash' | 'card' | null>(null);
  const [isRejecting, setIsRejecting] = useState(false);
  const [reason, setReason] = useState<PlatformOrderReason | null>(null);

  const isMeant = usePressGuard(order.id);

  const left = timeLeft(order, skewMs, now);
  const isBusy = isSending || order.cancelBeingChecked;
  const payMissing = order.needsCollectType && collectType === null;
  const name = `${t(`platformOrders.platform.${order.platform}`)} ${order.code}`;
  const payKey = order.collectCents === 0 ? 'online' : (order.collectType ?? collectType ?? 'unclear');

  return (
    <section
      role="alertdialog"
      aria-labelledby={ids.title}
      aria-describedby={ids.pay}
      data-testid="platform-order-popup"
      onPointerDown={ABOVE_DIALOGS.onPointerDown}
      className="pointer-events-auto fixed left-1/2 top-3 z-[10040] flex max-h-[calc(100vh-24px)] w-[min(520px,calc(100vw-24px))] -translate-x-1/2 flex-col rounded-xl border-2 border-[#6C63FF] bg-white text-stone-900 shadow-[0_20px_48px_rgba(2,6,23,0.34)]"
    >
      <header className="flex items-start justify-between gap-3 px-4 pt-3.5">
        <div className="min-w-0">
          <h2 id={ids.title} className="truncate text-[19px] font-extrabold leading-snug">{name}</h2>
          <p className="text-[13px] text-stone-600">
            {t(`platformOrders.delivery.${order.deliveryMode}`)}
            {order.isTest && <strong className="ml-2 rounded bg-amber-100 px-1.5 py-0.5 text-amber-900">{t('platformOrders.test')}</strong>}
          </p>
        </div>
        <p className="shrink-0 text-right">
          {left === null ? (
            <span className="text-[13px] text-stone-600">
              {t('platformOrders.arrived', { minutes: Math.max(0, Math.floor((now + skewMs - new Date(order.receivedAt).getTime()) / 60_000)) })}
            </span>
          ) : (
            <>
              <strong className={`block text-2xl font-extrabold leading-none tabular-nums ${left < HURRY_MS ? 'text-red-700' : ''}`}>{clockText(left)}</strong>
              <span className="text-[13px] text-stone-600">{t('platformOrders.timeLeft')}</span>
            </>
          )}
        </p>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto px-4">
        <p
          id={ids.pay}
          className={`my-3 flex items-baseline justify-between gap-3 rounded-lg px-3 py-2.5 text-[19px] font-extrabold ${
            payKey === 'online' ? 'bg-green-100 text-green-900' : 'bg-amber-100 text-amber-900'
          }`}
        >
          <span>{t(`platformOrders.pay.${payKey}`)}</span>
          <span className="tabular-nums">{money(order.collectCents === 0 ? order.saleTotalCents : order.collectCents)}</span>
        </p>

        {isRejecting ? (
          <div className="pb-1">
            <p id={ids.reason} className="mb-2 text-[13px] font-bold text-stone-700">{t('platformOrders.reject.question')}</p>
            <Choices
              labelId={ids.reason}
              columns={2}
              value={reason}
              onChange={setReason}
              disabled={isBusy}
              options={order.rejectReasons.map((r) => ({ value: r, label: t(`platformOrders.reason.${r}`) }))}
            />
          </div>
        ) : (
          <>
            {/* Before the items: a long order would push them out of sight. */}
            {order.waitsBecause === null && order.flags.some((f) => f !== 'payment_unclear') && (
              <p className="mb-3 rounded-md bg-amber-50 px-3 py-2 text-[13px] text-amber-900">{t('platformOrders.amountsUnclear')}</p>
            )}
            {order.waitsBecause !== null && (
              <p className="mb-3 rounded-md bg-amber-50 px-3 py-2 text-[13px] text-amber-900">
                {t(`platformOrders.waitsBecause.${order.waitsBecause}`, { defaultValue: t('platformOrders.waitsBecause.other') })}
              </p>
            )}
            {order.note !== null && <p className="mb-3 text-[15px]"><strong>{t('platformOrders.guestNote')}</strong> {order.note}</p>}
            <ul className="border-t border-stone-200">
              {order.items.map((item, i) => (
                // Two equal lines are two lines; the list never changes while it is shown.
                <li key={i} className="flex justify-between gap-3 border-b border-stone-200 py-2 text-[15px] font-semibold">
                  <span className="min-w-0">
                    {item.kind === 'food' ? `${String(item.quantity)} x ${item.name ?? ''}` : t(`platformOrders.line.${item.kind}`)}
                    {item.options.map((o, k) => (
                      <small key={k} className={`block text-[13px] ${o.kind === 'removed' ? 'font-bold text-red-700' : 'text-stone-600'}`}>
                        {t(`platformOrders.option.${o.kind}`, { name: o.quantity > 1 ? `${String(o.quantity)} x ${o.name}` : o.name })}
                      </small>
                    ))}
                    {item.note !== null && <small className="block text-[13px] text-amber-900">{t('platformOrders.itemNote', { note: item.note })}</small>}
                  </span>
                  <span className="shrink-0 tabular-nums">{money(item.totalCents)}</span>
                </li>
              ))}
              {order.discountCents > 0 && (
                <li className="flex justify-between gap-3 border-b border-stone-200 py-2 text-[15px] font-semibold">
                  <span>{t(isOneDiscount(order.platform) ? 'platformOrders.discountTotal' : 'platformOrders.discount')}</span>
                  <span className="shrink-0 tabular-nums">{money(-order.discountCents)}</span>
                </li>
              )}
            </ul>
            <p className="my-2 text-[13px] text-stone-600">
              {[order.customerName, order.customerPhone, order.address, order.directions].filter((v) => v !== null && v !== '').join(' · ')}
            </p>
          </>
        )}
        {order.cancelBeingChecked && (
          <p role="status" className="mt-3 rounded-md bg-amber-50 px-3 py-2 text-sm font-semibold text-amber-900">{t('platformOrders.cancelBeingChecked')}</p>
        )}
      </div>

      <footer className="border-t border-stone-200 px-4 pb-3 pt-3">
        {/* Outside the scrolling part: what has to be answered is always on the screen. */}
        {!isRejecting && (
          <div className="mb-3.5">
            {order.needsCollectType && (
              <div className="mb-3">
                <p id={`${ids.pay}-ask`} className="mb-1.5 text-[13px] font-bold text-stone-700">{t('platformOrders.pay.question')}</p>
                <Choices
                  labelId={`${ids.pay}-ask`}
                  columns={2}
                  value={collectType}
                  onChange={setCollectType}
                  disabled={isBusy}
                  options={(['cash', 'card'] as const).map((v) => ({ value: v, label: t(`platformOrders.pay.choice.${v}`) }))}
                />
              </div>
            )}
            <div>
              <p id={ids.prep} className="mb-1.5 text-[13px] font-bold text-stone-700">{t('platformOrders.prepQuestion')}</p>
              <Choices
                labelId={ids.prep}
                columns={4}
                value={prep}
                onChange={setPrep}
                disabled={isBusy}
                options={PREP_CHOICES.map((m) => ({ value: m, label: t('platformOrders.minutes', { minutes: m }) }))}
              />
            </div>
          </div>
        )}
        {isRejecting ? (
          <div className="flex gap-2.5">
            <button type="button" onClick={() => setIsRejecting(false)} disabled={isSending} className={`${BUTTON} border border-stone-300 text-stone-700`}>
              {t('platformOrders.reject.back')}
            </button>
            <button
              type="button"
              disabled={reason === null || isBusy}
              onClick={() => reason !== null && isMeant() && onReject(reason)}
              className={`${BUTTON} flex-1 bg-red-700 text-white hover:bg-red-800`}
            >
              {t(reason === null ? 'platformOrders.reject.chooseFirst' : 'platformOrders.reject.confirm')}
            </button>
          </div>
        ) : (
          <div className="flex gap-2.5">
            <button type="button" onClick={() => isMeant() && setIsRejecting(true)} disabled={isBusy} className={`${BUTTON} border border-red-300 text-red-700 hover:bg-red-50`}>
              {t('platformOrders.reject.open')}
            </button>
            <button
              type="button"
              disabled={payMissing || isBusy}
              onClick={() => isMeant() && onAccept({ prepMinutes: prep, ...(order.needsCollectType && collectType !== null ? { collectType } : {}) })}
              className={`${BUTTON} flex-1 bg-green-800 text-white hover:bg-green-900`}
            >
              {t(payMissing ? 'platformOrders.pay.chooseFirst' : isSending ? 'platformOrders.sending' : 'platformOrders.accept')}
            </button>
          </div>
        )}
        <div className="mt-1 flex items-center justify-between gap-3">
          <p className="min-w-0 truncate text-[13px] font-semibold text-indigo-800">
            {next.length > 0 &&
              t('platformOrders.next', { orderCount: next.length, first: `${t(`platformOrders.platform.${next[0]!.platform}`)} ${next[0]!.code}` })}
          </p>
          <button
            type="button"
            onClick={onMinimize}
            className="inline-flex min-h-11 shrink-0 items-center rounded-md px-2 text-[13px] font-semibold text-stone-700 underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
          >
            {t('platformOrders.minimize')}
          </button>
        </div>
      </footer>
    </section>
  );
}
