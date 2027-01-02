import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import type { PlatformMenuProduct, PlatformPause, PlatformSale, PlatformShop } from '@restoran-pos/shared-types';
import { AppShell } from '../../components/layout/AppShell';
import { PageHeader } from '../../components/layout/PageHeader';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { Label } from '../../components/ui/label';
import { getErrorMessage } from '../../lib/error';
import { whenText } from './PlatformOrderAlerts';
import { usePausePlatformShop, usePlatformMenu, usePlatformShops, useSetPlatformSale } from './api';

const PAUSES = ['half_hour', 'hour', 'until_morning'] as const satisfies readonly PlatformPause[];
const failed = (err: unknown): void => {
  toast.error(getErrorMessage(err));
};

/**
 * ADR-067 Amd11 — a dish has run out, or the kitchen needs a break: closed on the platform from
 * the counter. Every press is sent at once; "closed" is shown only when the platform says so.
 */
export default function PlatformSalesPage(): JSX.Element {
  const { t } = useTranslation();
  const shops = usePlatformShops();
  return (
    <AppShell>
      <PageHeader title={t('platformOrders.sales.title')} />
      <div className="min-h-0 flex-1 overflow-y-auto px-6 pb-6 pt-4">
        {shops.data === undefined ? (
          shops.isError ? <Failed text={t('platformOrders.sales.loadFailed')} isBusy={shops.isFetching} onRetry={() => void shops.refetch()} /> : <Waiting />
        ) : shops.data.length === 0 ? (
          <p className="text-sm text-stone-700">{t('platformOrders.sales.noShop')}</p>
        ) : (
          <div className="flex max-w-2xl flex-col gap-6">
            {shops.isError && <p role="status" className="text-sm font-semibold text-red-800">{t('platformOrders.sales.stale')}</p>}
            {shops.data.map((shop) => (
              <Shop key={shop.connectionId} shop={shop} />
            ))}
          </div>
        )}
      </div>
    </AppShell>
  );
}

const Waiting = (): JSX.Element => (
  <div className="flex min-h-[120px] items-center justify-center">
    <Loader2 className="h-6 w-6 animate-spin" style={{ color: 'var(--v3-text-muted)' }} />
  </div>
);

function Failed({ text, isBusy, onRetry }: { text: string; isBusy: boolean; onRetry: () => void }): JSX.Element {
  const { t } = useTranslation();
  return (
    <div role="alert" className="flex flex-col items-center gap-3 rounded-md border border-dashed p-8 text-center text-sm">
      <p>{text}</p>
      <Button type="button" variant="outline" className="h-11" disabled={isBusy} onClick={onRetry}>{t('common.retry')}</Button>
    </div>
  );
}

/** The pressed button is replaced by others: the keyboard goes on from the first of them. */
function Actions({ stage, children }: { stage: string; children: ReactNode }): JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  const before = useRef(stage);
  useEffect(() => {
    if (before.current === stage) return;
    before.current = stage;
    if (document.activeElement === document.body) ref.current?.querySelector('button')?.focus();
  }, [stage]);
  return <div ref={ref} className="flex flex-wrap justify-end gap-2">{children}</div>;
}

function Shop({ shop }: { shop: PlatformShop }): JSX.Element {
  const { t } = useTranslation();
  const ids = { title: useId(), search: useId() };
  const menu = usePlatformMenu(shop.connectionId);
  const [query, setQuery] = useState('');
  const platform = t(`platformOrders.platform.${shop.platform}`);
  const wanted = query.trim().toLocaleLowerCase('tr');
  const found = (menu.data ?? []).filter((p) => p.name.toLocaleLowerCase('tr').includes(wanted));
  return (
    <section aria-labelledby={ids.title} className="rounded-lg border bg-white p-4 text-sm shadow-sm" style={{ borderColor: 'var(--v3-border-subtle)' }}>
      <h2 id={ids.title} className="text-base font-bold text-stone-900">{platform}</h2>
      <Break shop={shop} platform={platform} />
      <p className="mt-4 text-stone-700">{t('platformOrders.sales.help', { platform })}</p>
      {menu.data === undefined ? (
        menu.isError ? <Failed text={t('platformOrders.sales.menuFailed', { platform })} isBusy={menu.isFetching} onRetry={() => void menu.refetch()} /> : <Waiting />
      ) : menu.data.length === 0 ? (
        <p className="mt-3 text-stone-700">{t('platformOrders.sales.empty', { platform })}</p>
      ) : (
        <>
          <Label htmlFor={ids.search} className="mb-1.5 mt-3 block">{t('platformOrders.sales.search')}</Label>
          <Input id={ids.search} value={query} onChange={(e) => setQuery(e.target.value)} autoComplete="off" className="h-11" />
          {menu.isError && <p role="status" className="mt-2 font-semibold text-red-800">{t('platformOrders.sales.stale')}</p>}
          <ul className="mt-2 divide-y" style={{ borderColor: 'var(--v3-border-subtle)' }}>
            {found.map((product) => (
              <Product key={product.externalProductId} product={product} connectionId={shop.connectionId} platform={platform} />
            ))}
          </ul>
          {found.length === 0 && <p className="mt-3 text-stone-700">{t('platformOrders.sales.noneFound')}</p>}
        </>
      )}
    </section>
  );
}

function Break({ shop, platform }: { shop: PlatformShop; platform: string }): JSX.Element {
  const { t } = useTranslation();
  const pause = usePausePlatformShop(shop.connectionId);
  const [isChoosing, setIsChoosing] = useState(false);
  const isPaused = shop.pausedUntil !== null;
  const send = (length: PlatformPause): void =>
    pause.mutate(length, {
      onError: failed,
      // Not open yet: the line above the buttons says why.
      onSuccess: (now) => {
        if (length === 'none' && now.state === 'open') toast.success(t('platformOrders.pause.ended'));
      },
      onSettled: () => setIsChoosing(false),
    });
  const state =
    shop.state === 'closing' ? t('platformOrders.pause.closing', { platform })
    : shop.pausedUntil !== null ? t('platformOrders.pause.paused', { when: whenText(shop.pausedUntil) })
    : shop.state === 'opening' ? t('platformOrders.pause.opening')
    : t(shop.state === 'closed' ? 'platformOrders.pause.offline' : 'platformOrders.pause.open');
  return (
    <div className="mt-1 flex flex-wrap items-center justify-between gap-3">
      <p role="status" className={`min-w-0 flex-1 ${shop.state === 'open' ? 'text-stone-700' : 'font-semibold text-red-800'}`}>
        {isChoosing ? t('platformOrders.pause.question', { platform }) : state}
      </p>
      <Actions stage={`${String(isPaused)}${String(isChoosing)}`}>
        {pause.isPending ? (
          <Button type="button" variant="outline" className="h-11" disabled>{t('platformOrders.sales.sending')}</Button>
        ) : isPaused ? (
          <Button type="button" variant="outline" className="h-11" onClick={() => send('none')}>{t('platformOrders.pause.end')}</Button>
        ) : isChoosing ? (
          <>
            {PAUSES.map((length) => (
              <Button key={length} type="button" variant="outline" className="h-11" onClick={() => send(length)}>{t(`platformOrders.pause.${length}`)}</Button>
            ))}
            <Button type="button" variant="ghost" className="h-11" onClick={() => setIsChoosing(false)}>{t('common.cancel')}</Button>
          </>
        ) : (
          <Button type="button" variant="outline" className="h-11" onClick={() => setIsChoosing(true)}>{t('platformOrders.pause.start')}</Button>
        )}
      </Actions>
    </div>
  );
}

function Product({ product: p, connectionId, platform }: { product: PlatformMenuProduct; connectionId: string; platform: string }): JSX.Element {
  const { t } = useTranslation();
  const sale = useSetPlatformSale(connectionId);
  const [isChoosing, setIsChoosing] = useState(false);
  const { name } = p;
  const send = (to: PlatformSale): void =>
    sale.mutate({ externalProductId: p.externalProductId, sale: to }, {
      onError: failed,
      onSuccess: () => toast.success(t(to === 'on' ? 'platformOrders.sales.opened' : 'platformOrders.sales.closed', { name })),
      onSettled: () => setIsChoosing(false),
    });
  const state =
    p.isOnSale ? t('platformOrders.sales.state.on')
    : !p.isClosedByUs ? t('platformOrders.sales.state.elsewhere', { platform })
    : p.reopenAt === null ? t('platformOrders.sales.state.off')
    : t('platformOrders.sales.state.today', { when: whenText(p.reopenAt) });
  return (
    <li className="flex min-h-[60px] flex-wrap items-center justify-between gap-3 py-2">
      <div className="min-w-0 flex-1">
        <p className="font-semibold text-stone-900">{name}</p>
        <p className={`text-[13px] ${p.isOnSale ? 'text-stone-600' : 'font-semibold text-red-800'}`}>{state}</p>
      </div>
      <Actions stage={`${String(p.isOnSale)}${String(isChoosing)}`}>
        {sale.isPending ? (
          <Button type="button" variant="outline" className="h-11" disabled>{t('platformOrders.sales.sending')}</Button>
        ) : !p.isOnSale ? (
          <Button type="button" variant="outline" className="h-11" aria-label={t('platformOrders.sales.putOnSaleOf', { name })} onClick={() => send('on')}>
            {t('platformOrders.sales.putOnSale')}
          </Button>
        ) : isChoosing ? (
          <>
            <Button type="button" variant="outline" className="h-11" aria-label={t('platformOrders.sales.forTodayOf', { name })} onClick={() => send('off_until_morning')}>
              {t('platformOrders.sales.forToday')}
            </Button>
            <Button type="button" variant="outline" className="h-11" aria-label={t('platformOrders.sales.untilOpenedOf', { name })} onClick={() => send('off')}>
              {t('platformOrders.sales.untilOpened')}
            </Button>
            <Button type="button" variant="ghost" className="h-11" onClick={() => setIsChoosing(false)}>{t('common.cancel')}</Button>
          </>
        ) : (
          <Button type="button" variant="outline" className="h-11" aria-label={t('platformOrders.sales.soldOutOf', { name })} onClick={() => setIsChoosing(true)}>
            {t('platformOrders.sales.soldOut')}
          </Button>
        )}
      </Actions>
    </li>
  );
}
