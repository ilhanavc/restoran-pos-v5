import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { ReportRangeQuery } from '@restoran-pos/shared-types';
import { api } from '../../../lib/api';
import { TABLES_KEY } from '../../tables/api';

/**
 * ADR-015 — Anasayfa Rapor API hooks (8 endpoint).
 *
 * Backend: apps/api/src/routes/reports/. Tümü tenant-scoped, admin+cashier RBAC.
 * Polling 60s; window-focus refetch açık. Cache yok server tarafında (Karar 6).
 */

// ─── Types (server response shapes) ────────────────────────────────────────

export type PaymentType = 'cash' | 'card' | 'transfer' | 'platform';

export interface TodayRevenue {
  /** Gross; refunds are beside it, not inside (ADR-063 K8). */
  totalRevenueCents: number;
  refundCents: number;
  /** ADR-064 K8 — already out of the revenue; shown beside it. */
  discountCents: number;
  /** ADR-015 Amd17 — inside the revenue; commission not taken off. */
  platformSalesCents: number;
  paidOrderCount: number;
  asOf: string;
  windowStart: string;
  windowEnd: string;
}

export interface OrderCount {
  totalOrders: number;
  byStatus: { open: number; paid: number; cancelled: number };
  asOf: string;
  windowStart: string;
  windowEnd: string;
}

export interface AverageBill {
  averageBillCents: number;
  sampleSize: number;
  asOf: string;
}

export interface HourlyRevenueBucket {
  hour: number;
  revenueCents: number;
  orderCount: number;
}
export interface HourlyRevenue {
  buckets: HourlyRevenueBucket[];
  asOf: string;
  timezone: string;
}

export interface PaymentDistributionSegment {
  paymentType: PaymentType;
  totalCents: number;
  count: number;
  sharePct: number;
}
export interface PaymentDistribution {
  segments: PaymentDistributionSegment[];
  totalCents: number;
  /** ADR-063 K8 — by the way the money went back; only refunded types. */
  refunds: { paymentType: PaymentType; count: number; totalCents: number }[];
  refundCents: number;
  asOf: string;
}

export interface TopSellingItem {
  productId: string;
  productNameSnapshot: string;
  totalQuantity: number;
  totalRevenueCents: number;
}
export interface TopSelling {
  items: TopSellingItem[];
  asOf: string;
}

export interface OpenOrderSummary {
  orderId: string;
  tableId: string | null;
  tableCode: string | null;
  // ADR-015 Amd11 — 'Masa N' etiketi (display_no) + paket müşteri adı.
  tableDisplayNo: number | null;
  customerName: string | null;
  totalCents: number;
  itemCount: number;
  createdAt: string;
  waiterName: string | null;
}
export interface RecentOrders {
  orders: OpenOrderSummary[];
  totalOpenCount: number;
  asOf: string;
}

/**
 * `GET /reports/kpi/open-orders-total` (ADR-026 Amd5 K6) — şu an açık TÜM
 * siparişlerin (masa + paket) ödenmemiş kalanı. Pencere YOK (canlı); mobil
 * Satış ekranı da aynı uçtan beslenir → üç yüzey aynı rakamı gösterir.
 */
export interface OpenOrdersTotal {
  openTotalCents: number;
  openOrderCount: number;
  asOf: string;
}

export interface ClosedOrderSummary {
  orderId: string;
  tableCode: string | null;
  // ADR-015 Amd11 — 'Masa N' etiketi (display_no) + paket müşteri adı.
  tableDisplayNo: number | null;
  customerName: string | null;
  totalCents: number;
  /** ADR-064 K8 — came off this bill; `totalCents` is already after it. */
  discountCents: number;
  paidAt: string;
  paymentTypeMix: PaymentType[];
  /** Audit N-54 — server's ADR-033 K2/K5 verdict (today's dine-in bill). */
  paymentVoidAllowed: boolean;
  /** ADR-063 — given back so far, and whether an admin may give back (more). */
  refundedCents: number;
  refundAllowed: boolean;
  /** Of a delivery platform: a refund may also come out of what it owes (ADR-067 Amd9). */
  fromPlatform: boolean;
}
export interface ClosedOrders {
  orders: ClosedOrderSummary[];
  totalClosedCount: number;
  asOf: string;
}

// ─── Query keys ────────────────────────────────────────────────────────────

const REPORTS_KEY = ['reports'] as const;
const POLL_MS = 60_000;

/**
 * Serialize ReportRangeQuery to a `?range=…&from=…&to=…` string (or empty).
 *
 * Sprint 15 PR-1 backend contract: every report endpoint accepts an optional
 * `range` query. Preset kinds drop `from`/`to`; `custom` requires both.
 */
export function buildRangeQS(query?: ReportRangeQuery): string {
  if (!query) return '';
  const params = new URLSearchParams();
  if (query.range) params.set('range', query.range);
  if (query.from) params.set('from', query.from);
  if (query.to) params.set('to', query.to);
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

/** Append range params onto an existing query string (preserves the leading separator). */
function appendRangeQS(base: string, query?: ReportRangeQuery): string {
  if (!query) return base;
  const params = new URLSearchParams();
  if (query.range) params.set('range', query.range);
  if (query.from) params.set('from', query.from);
  if (query.to) params.set('to', query.to);
  const extra = params.toString();
  if (!extra) return base;
  return base.includes('?') ? `${base}&${extra}` : `${base}?${extra}`;
}

function makeQuery<T>(suffix: readonly unknown[], path: string) {
  return {
    queryKey: [...REPORTS_KEY, ...suffix],
    queryFn: async (): Promise<T> => {
      const res = await api.get<{ data: T }>(path);
      return res.data.data;
    },
    refetchInterval: POLL_MS,
    staleTime: 30_000,
  };
}

// ─── Hooks ─────────────────────────────────────────────────────────────────

/** Stable key fragment so two callers with the same range share cache. */
function rangeKey(query?: ReportRangeQuery): readonly unknown[] {
  return [query?.range ?? 'today', query?.from ?? null, query?.to ?? null];
}

export function useTodayRevenue(query?: ReportRangeQuery) {
  return useQuery(
    makeQuery<TodayRevenue>(
      ['today-revenue', ...rangeKey(query)],
      `/reports/kpi/today-revenue${buildRangeQS(query)}`,
    ),
  );
}
export function useOrderCount(query?: ReportRangeQuery) {
  return useQuery(
    makeQuery<OrderCount>(
      ['order-count', ...rangeKey(query)],
      `/reports/kpi/order-count${buildRangeQS(query)}`,
    ),
  );
}
export function useAverageBill(query?: ReportRangeQuery) {
  return useQuery(
    makeQuery<AverageBill>(
      ['average-bill', ...rangeKey(query)],
      `/reports/kpi/average-bill${buildRangeQS(query)}`,
    ),
  );
}
/**
 * Masa + paket "Tahsil Edilecek" (2026-11-26, ürün sahibi). Tarih aralığı
 * ALMAZ — canlı gösterge; `REPORTS_KEY` altında olduğu için Yenile düğmesi
 * ve 60 sn yoklaması bunu da tazeler.
 */
export function useOpenOrdersTotal() {
  return useQuery(
    makeQuery<OpenOrdersTotal>(['open-orders-total'], '/reports/kpi/open-orders-total'),
  );
}
export function useHourlyRevenue(query?: ReportRangeQuery) {
  return useQuery(
    makeQuery<HourlyRevenue>(
      ['hourly-revenue', ...rangeKey(query)],
      `/reports/hourly-revenue${buildRangeQS(query)}`,
    ),
  );
}
export function usePaymentDistribution(query?: ReportRangeQuery) {
  return useQuery(
    makeQuery<PaymentDistribution>(
      ['payment-distribution', ...rangeKey(query)],
      `/reports/payment-distribution${buildRangeQS(query)}`,
    ),
  );
}
export function useTopSelling(limit = 5, query?: ReportRangeQuery) {
  return useQuery(
    makeQuery<TopSelling>(
      ['top-selling', limit, ...rangeKey(query)],
      appendRangeQS(`/reports/top-selling?limit=${limit}`, query),
    ),
  );
}
export function useRecentOrders(limit = 5, query?: ReportRangeQuery) {
  return useQuery(
    makeQuery<RecentOrders>(
      ['recent-orders', limit, ...rangeKey(query)],
      appendRangeQS(`/reports/recent-orders?limit=${limit}`, query),
    ),
  );
}
export function useClosedOrders(
  limit = 5,
  query?: ReportRangeQuery,
  offset = 0,
) {
  return useQuery({
    ...makeQuery<ClosedOrders>(
      ['closed-orders', limit, offset, ...rangeKey(query)],
      appendRangeQS(
        `/reports/closed-orders?limit=${limit}&offset=${offset}`,
        query,
      ),
    ),
    // ADR-015 Amd10 — sayfalama sırasında önceki sayfayı koru (flicker yok);
    // 5-limitli dashboard paneli offset=0 sabit → placeholderData'nın etkisi yok.
    placeholderData: (prev) => prev,
  });
}

/**
 * Tüm reports query'lerini **ve masa projeksiyonunu** invalidate eder
 * (Yenile butonu).
 *
 * `TABLES_KEY` de invalidate edilir: "Açık hesap" KPI'sı masa
 * projeksiyonundan beslenir (DashboardPage S105 notu) ama anahtarı
 * `REPORTS_KEY` DEĞİL — bu yüzden Yenile'ye basmak o kartı tazelemiyordu.
 * 2026-10-16'da prod erişim log'uyla ölçüldü: Yenile turlarında (12:24:58,
 * 12:25:02) `/api/reports/*` gitti, `/api/tables` **gitmedi**.
 *
 * Promise döner ki çağıran refetch'in bittiğini bilsin (düğme spinner'ı —
 * `useRefreshFeedback`).
 */
export function useRefreshReports() {
  const qc = useQueryClient();
  return () =>
    Promise.all([
      qc.invalidateQueries({ queryKey: REPORTS_KEY }),
      qc.invalidateQueries({ queryKey: TABLES_KEY }),
    ]);
}
