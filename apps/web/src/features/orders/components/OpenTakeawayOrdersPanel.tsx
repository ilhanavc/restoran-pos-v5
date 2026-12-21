import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { Loader2 } from 'lucide-react';
import {
  useOpenTakeawayOrders,
  useOpenTakeawayRealtimeInvalidate,
} from '../api';
import { ErrorState } from '../../../components/ErrorState';
import { useSocketEvent } from '../../../lib/socket';
import { TakeawayOrderCard } from './TakeawayOrderCard';

interface OpenTakeawayOrdersPanelProps {
  /** Query'yi kapatmak için (örn. panel gizliyken fetch yapma). */
  enabled?: boolean;
}

/**
 * Masalar sağ paneli — açık paket siparişler (ADR-017 §Frontend, ekran 5).
 *
 * - GET /orders?type=takeaway&status=open hook'u.
 * - Canlılık realtime `orders.*` event'lerinden (ADR-010 §11.6) — masa
 *   tahtasıyla aynı desen. ADR-017 §6'nın 5sn polling stopgap'i KALDIRILDI:
 *   takeaway lifecycle emit'leri PR-5d'de tanımlandı, #229'da test edildi.
 * - Dış container (TablesListPage'deki <aside>) layout sorumlusu —
 *   bu panel sadece içeriği üretir.
 */
export function OpenTakeawayOrdersPanel({
  enabled = true,
}: OpenTakeawayOrdersPanelProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();

  const query = useOpenTakeawayOrders(enabled);
  const invalidate = useOpenTakeawayRealtimeInvalidate();

  // Açık paket kuyruğu canlılığı orders.* event'lerinden (ADR-010 §11.6):
  // yeni paket → orders.created; stage/ödeme → orders.statusChanged; iptal →
  // orders.cancelled. Her biri kuyruğa ekler/çıkarır → invalidate + refetch.
  // Reconnect resync (ADR-010 §5.2 + DD MIM-8): socket koparsa kaçan orders.*
  // event'leri replay EDİLMEZ → paket kuyruğu stale kalır. `connect` her
  // reconnect'te tetiklenir → kuyruğu REST'ten tazele (KDS deseni).
  useSocketEvent('connect', () => invalidate());
  useSocketEvent('orders.created', () => invalidate());
  useSocketEvent('orders.statusChanged', () => invalidate());
  useSocketEvent('orders.cancelled', () => invalidate());

  // Karta tıklayınca paket düzenleme ekranına yönlendir (v3 paritesi:
  // App.jsx L167 — `navigate('/order/takeaway', { state: { existingOrderId } })`).
  // v5 URL kontratı: ?type=takeaway&orderId=<uuid>. OrderScreenPage
  // orderId varsa düzenleme moduna geçer (persistedItems yükler, picker'lar
  // kapalı, müşteri+ödeme tipi zaten siparişte kayıtlı).
  const handleOpen = (orderId: string) => {
    navigate(`/orders/new?type=takeaway&orderId=${orderId}`);
  };

  if (query.isPending && enabled) {
    return (
      <div className="flex min-h-[80px] items-center justify-center">
        <Loader2
          className="h-4 w-4 animate-spin"
          style={{ color: 'var(--v3-text-muted)' }}
        />
      </div>
    );
  }

  const orders = query.data ?? [];
  // Audit N-129 — a failed request is not an empty queue: saying "no open
  // orders" would hide waiting deliveries. Known orders stay on screen.
  if (query.isError && orders.length === 0) {
    return (
      <div role="alert">
        <ErrorState
          description={t('takeaway.panel.loadFailed')}
          onRetry={() => {
            void query.refetch();
          }}
        />
      </div>
    );
  }
  if (orders.length === 0) {
    return (
      <p
        style={{
          fontSize: '12px',
          color: 'var(--v3-text-muted)',
          lineHeight: 1.5,
        }}
      >
        {t('takeaway.panel.empty')}
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      {orders.map((order) => (
        <TakeawayOrderCard key={order.id} order={order} onOpen={handleOpen} />
      ))}
    </div>
  );
}
