import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertTriangle,
  BarChart3,
  Receipt,
  ShoppingBag,
  ShoppingCart,
  TrendingUp,
} from 'lucide-react';
import type { ReportRangeQuery } from '@restoran-pos/shared-types';
import { AppShell } from '../../components/layout/AppShell';
import { PageHeader } from '../../components/layout/PageHeader';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '../../components/ui/tooltip';
import { KpiCard } from '../dashboard/components/KpiCard';
import { SectionCard } from '../dashboard/components/SectionCard';
import { HourlyRevenueChart } from '../dashboard/components/HourlyRevenueChart';
import { PaymentDistributionPanel } from '../dashboard/components/PaymentDistributionPanel';
import { TopSellingPanel } from '../dashboard/components/TopSellingPanel';
import { formatTryFromCents } from '../dashboard/lib/format';
import { netOfRefunds } from '../dashboard/lib/refunds';
import { cn } from '../../lib/utils';
import {
  useAverageBill,
  useOpenOrdersTotal,
  useOrderCount,
  useTodayRevenue,
} from '../dashboard/api/reports';
import { useAnomalies } from './api';
import { CategorySalesPanel } from './components/CategorySalesPanel';
import { UserPerformancePanel } from './components/UserPerformancePanel';
import { TrendPanel, type TrendRange } from './components/TrendPanel';
import { TipsPanel, type TipsRange } from './components/TipsPanel';
import { AnomaliesDetailPanel } from './components/AnomaliesDetailPanel';
import { CsvDownloadButton } from './components/CsvDownloadButton';
import { SnapshotButton } from './components/SnapshotButton';
import { DailyCloseButton } from './components/DailyCloseButton';
import { RangeFilter } from './components/RangeFilter';
import { todayStamp } from './lib/downloadCsv';
import { useAuthStore } from '../../store/auth';

/** Fallback string shown when a KPI query has no data yet. */
const VALUE_FALLBACK = '—';

/** Shown while a query is pending — animate-pulse on the tile communicates loading. */
const LOADING_PLACEHOLDER = '…';

interface KpiTileProps {
  label: string;
  value: string;
  note?: string | undefined;
  icon: ReactNode;
  iconGradient: string;
  isLoading: boolean;
  isError: boolean;
  onRetry: () => void;
  className?: string;
  tooltip?: string;
}

/**
 * Wrapper around `KpiCard` adding loading/error/tooltip affordances:
 *   - `isLoading`: tile gets `animate-pulse`, value is replaced with "…".
 *   - `isError`: tile dims and an inline Türkçe retry button appears below.
 *   - `tooltip`: Radix Tooltip primitive (PR-7) — touch-friendly long-press
 *     replaces the native `title` attribute (which never fired on tablets).
 */
function KpiTile({
  label,
  value,
  note,
  icon,
  iconGradient,
  isLoading,
  isError,
  onRetry,
  className,
  tooltip,
}: KpiTileProps): JSX.Element {
  const { t } = useTranslation();
  const displayValue = isLoading ? LOADING_PLACEHOLDER : value;
  const card = (
    <KpiCard
      label={label}
      value={displayValue}
      note={isLoading ? undefined : note}
      icon={icon}
      iconGradient={iconGradient}
      className={cn('flex-1', isLoading && 'animate-pulse', isError && 'opacity-60')}
    />
  );
  const cardSlot = tooltip ? (
    <TooltipProvider delayDuration={200}>
      <Tooltip>
        <TooltipTrigger asChild>
          <span
            tabIndex={0}
            className="block rounded-2xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-stone-500"
          >
            {card}
          </span>
        </TooltipTrigger>
        <TooltipContent>{tooltip}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  ) : (
    card
  );
  return (
    <div className={cn('flex flex-col gap-2', className)}>
      {cardSlot}
      {isError ? (
        <button
          type="button"
          onClick={onRetry}
          className="inline-flex min-h-[44px] items-center self-start rounded px-3 py-2 text-xs font-medium text-red-700 underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-500/40"
        >
          {t('reports.kpi.error.retry')}
        </button>
      ) : null}
    </div>
  );
}

/**
 * `/raporlar` page — Sprint 14 PR-5b1 (initial) + PR-5b2a (HCI fixes) +
 * Sprint 15 PR-2 (RangeFilter wired to KPI hooks).
 *
 * Range scope (Sprint 15 PR-2):
 *   - `rangeQuery` state drives the four KPI tiles (today-revenue / order-count
 *     / average-bill / anomalies).
 *   - Panels (HourlyRevenueChart / PaymentDistributionPanel / TopSellingPanel
 *     / CategorySalesPanel / UserPerformancePanel / AnomaliesDetailPanel) call
 *     their own hooks internally and **still default to today**. Plumbing the
 *     range into those panels requires touching shared Dashboard components,
 *     which is out of scope for this PR; that work is queued for Sprint 15
 *     PR-3 (or a dedicated panels PR).
 *
 * PR-5b2a additions (HCI feedback from PR-5b1 review):
 *   1. Loading: tiles render `animate-pulse` + placeholder "…" while pending.
 *   2. Error: dimmed tile + inline "Tekrar Dene" button (refetch).
 *   3. Hierarchy: revenue tile spans 2 cols on lg with an emerald ring.
 *   4. Tooltip: cancel-count tile carries a `title` explaining the scope
 *      (void/comp items land in PR-5c).
 */
export default function ReportsPage(): JSX.Element {
  const { t } = useTranslation();

  const [rangeQuery, setRangeQuery] = useState<ReportRangeQuery>({ range: 'today' });

  // ADR-015 Amd8 K14 — bahşiş paneli YALNIZ admin'e render edilir. Sunucu
  // tarafı yetki (authorize(['admin']) + reports.tips.read) tek gerçek kilittir;
  // buradaki gizleme yalnız UX (kasiyere 403 kutusu göstermemek).
  const isAdmin = useAuthStore((s) => s.user?.role) === 'admin';

  // Trend/bahşiş panelleri sayfanın `RangeFilter`'ından BAĞIMSIZ pencere taşır
  // (K14): trend `range=today` için anlamsızdır (tek çubuk). Durum burada
  // tutulur ki CSV butonları ekranda görünen aralığı indirsin.
  const [trendRange, setTrendRange] = useState<TrendRange>('last7');
  const [tipsRange, setTipsRange] = useState<TipsRange>('last7');

  const todayRevenue = useTodayRevenue(rangeQuery);
  const orderCount = useOrderCount(rangeQuery);
  const averageBill = useAverageBill(rangeQuery);
  const anomalies = useAnomalies(rangeQuery);
  // 2026-11-26 (ürün sahibi) — masa + paket "Tahsil Edilecek". RangeFilter'a
  // BAĞLI DEĞİL (canlı gösterge) → etiket "Şu An" der, tooltip açıklar.
  const openOrders = useOpenOrdersTotal();

  const revenue = todayRevenue.data
    ? netOfRefunds(t, {
        grossCents: todayRevenue.data.totalRevenueCents,
        refundCents: todayRevenue.data.refundCents,
        discountCents: todayRevenue.data.discountCents,
        platformSalesCents: todayRevenue.data.platformSalesCents,
      })
    : { value: VALUE_FALLBACK };
  // ADR-064 K8 — lists made of items show list prices; said only when it matters.
  const itemListNote =
    (todayRevenue.data?.discountCents ?? 0) > 0
      ? { description: t('reports.beforeDiscounts') }
      : {};
  const orderCountValue = orderCount.data
    ? String(orderCount.data.totalOrders)
    : VALUE_FALLBACK;
  const averageBillValue = averageBill.data
    ? formatTryFromCents(averageBill.data.averageBillCents)
    : VALUE_FALLBACK;
  const cancelCountValue = anomalies.data
    ? String(anomalies.data.summary.cancelCount)
    : VALUE_FALLBACK;
  const openOrdersValue = openOrders.data
    ? formatTryFromCents(openOrders.data.openTotalCents)
    : VALUE_FALLBACK;

  return (
    <AppShell>
      <PageHeader
        title={t('reports.title')}
        subtitle={t('reports.subtitle')}
        icon={BarChart3}
        actions={
          <>
            <SnapshotButton />
            <DailyCloseButton />
          </>
        }
      />

      <div className="flex-1 space-y-6 overflow-auto p-6">
        <RangeFilter value={rangeQuery} onChange={setRangeQuery} />

        {/* 2026-11-26 — 5. kart ("Şu An Tahsil Edilecek") ile 5→6 sütun denendi:
            kart genişliği 216 px'e iniyor, içerik 232 px → simge taşıyor (ölçüldü).
            3 sütun: ciro 2 hücre + 4 kart = 6 hücre = iki dolu satır; sm'de 2×3. */}
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          <KpiTile
            label={t('reports.kpi.todayRevenue')}
            value={revenue.value}
            note={revenue.note}
            icon={<TrendingUp className="h-6 w-6" />}
            iconGradient="from-emerald-500 to-emerald-700"
            isLoading={todayRevenue.isPending}
            isError={todayRevenue.isError}
            onRetry={() => void todayRevenue.refetch()}
            className="sm:col-span-2 lg:col-span-2"
          />
          <KpiTile
            label={t('reports.kpi.orderCount')}
            value={orderCountValue}
            icon={<ShoppingCart className="h-6 w-6" />}
            iconGradient="from-blue-500 to-blue-700"
            isLoading={orderCount.isPending}
            isError={orderCount.isError}
            onRetry={() => void orderCount.refetch()}
          />
          <KpiTile
            label={t('reports.kpi.averageBill')}
            value={averageBillValue}
            icon={<Receipt className="h-6 w-6" />}
            iconGradient="from-amber-500 to-amber-700"
            isLoading={averageBill.isPending}
            isError={averageBill.isError}
            onRetry={() => void averageBill.refetch()}
          />
          <KpiTile
            label={t('reports.kpi.cancelCount')}
            value={cancelCountValue}
            icon={<AlertTriangle className="h-6 w-6" />}
            iconGradient="from-red-500 to-red-700"
            isLoading={anomalies.isPending}
            isError={anomalies.isError}
            onRetry={() => void anomalies.refetch()}
            tooltip={t('reports.kpi.cancelCountInfo')}
          />
          <KpiTile
            label={t('reports.kpi.openOrders')}
            value={openOrdersValue}
            icon={<ShoppingBag className="h-6 w-6" />}
            iconGradient="from-orange-400 to-amber-500"
            isLoading={openOrders.isPending}
            isError={openOrders.isError}
            onRetry={() => void openOrders.refetch()}
            tooltip={t('reports.kpi.openOrdersInfo')}
          />
        </div>

        <SectionCard
          title={t('dashboard.panels.hourlyRevenue')}
          {...((todayRevenue.data?.refundCents ?? 0) > 0
            ? { description: t('reports.beforeRefunds') }
            : {})}
          rightSlot={
            <CsvDownloadButton
              endpoint="/reports/hourly-revenue"
              filename={`saatlik-ciro-${todayStamp()}.csv`}
              range={rangeQuery}
            />
          }
        >
          <HourlyRevenueChart range={rangeQuery} />
        </SectionCard>

        {/* ADR-015 Amd8 — gün eksenli trend. Kendi 7/30 anahtarını taşır (K14);
            CSV butonu sayfanın RangeFilter'ını DEĞİL bu pencereyi indirir. */}
        <SectionCard
          title={t('reports.trend.title')}
          rightSlot={
            <CsvDownloadButton
              endpoint="/reports/trend/daily"
              filename={`gunluk-trend-${todayStamp()}.csv`}
              range={{ range: trendRange }}
            />
          }
        >
          <TrendPanel value={trendRange} onChange={setTrendRange} />
        </SectionCard>

        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          <SectionCard
            title={t('dashboard.panels.paymentDistribution')}
            rightSlot={
              <CsvDownloadButton
                endpoint="/reports/payment-distribution"
                filename={`odeme-dagilimi-${todayStamp()}.csv`}
                range={rangeQuery}
              />
            }
          >
            <PaymentDistributionPanel range={rangeQuery} />
          </SectionCard>
          <SectionCard
            title={t('dashboard.panels.topSelling')}
            {...itemListNote}
            rightSlot={
              <CsvDownloadButton
                endpoint="/reports/top-selling"
                filename={`en-cok-satan-${todayStamp()}.csv`}
                range={rangeQuery}
              />
            }
          >
            <TopSellingPanel range={rangeQuery} />
          </SectionCard>
        </div>

        {/* Detail panels (PR-5c) — category sales + user performance side by
            side, anomaly feed full-width below since rows can carry long
            reason text. */}
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          <SectionCard
            title={t('reports.tables.categorySales.title')}
            {...itemListNote}
            rightSlot={
              <CsvDownloadButton
                endpoint="/reports/category-sales"
                filename={`kategori-satislari-${todayStamp()}.csv`}
                range={rangeQuery}
              />
            }
          >
            <CategorySalesPanel range={rangeQuery} />
          </SectionCard>
          <SectionCard
            title={t('reports.tables.userPerformance.title')}
            rightSlot={
              <CsvDownloadButton
                endpoint="/reports/user-performance"
                filename={`kullanici-performansi-${todayStamp()}.csv`}
                range={rangeQuery}
              />
            }
          >
            <UserPerformancePanel range={rangeQuery} />
          </SectionCard>
        </div>

        {/* ADR-015 Amd8 K9/K14 — bahşiş YALNIZ admin'de render edilir; ciro
            kartlarından AYRI panelde (bahşiş restoran geliri değildir). */}
        {isAdmin ? (
          <SectionCard
            title={t('reports.tips.title')}
            rightSlot={
              <CsvDownloadButton
                endpoint="/reports/tips"
                filename={`bahsis-${todayStamp()}.csv`}
                range={{ range: tipsRange }}
              />
            }
          >
            <TipsPanel value={tipsRange} onChange={setTipsRange} />
          </SectionCard>
        ) : null}

        <SectionCard
          title={t('reports.tables.anomalies.title')}
          rightSlot={
            <CsvDownloadButton
              endpoint="/reports/anomalies"
              filename={`iptal-duzeltmeler-${todayStamp()}.csv`}
              range={rangeQuery}
            />
          }
        >
          <AnomaliesDetailPanel range={rangeQuery} />
        </SectionCard>
      </div>
    </AppShell>
  );
}
