import { useTranslation } from 'react-i18next';
import { formatMoney } from '@restoran-pos/shared-domain';
import { discountLabel, type ShownDiscount } from '../orderTotals';

interface BottomActionBarProps {
  /** Sipariş ara toplamı (cent). PR-1'de 0; pending+persisted toplamı PR-3+'da. */
  subtotalCents: number;
  /** Toplam (indirim sonrası, vergi dahil). PR-1'de 0. */
  totalCents: number;
  /** ADR-064 — verilmezse ya da `null` ise satır render edilmez. */
  discount?: ShownDiscount | null;
  /** ADR-064 K9 — the button that opens the discount window; managers and cashiers only. */
  discountAction?: React.ReactNode;
  /**
   * Bu siparişte şimdiye kadar tahsil edilmiş toplam (kısmi/ayrı-ayrı ödeme).
   * 0 veya verilmezse satır render edilmez (2026-07-30 kullanıcı isteği —
   * kapanmayan masanın adisyon ekranında alınan tutar görünmeli).
   */
  paidTotalCents?: number;
  /**
   * State-based render slot — PR-1'de boş.
   *   pending → Kaydet butonu (PR-4)
   *   persisted → Ödeme + Hızlı Öde (PR-7)
   *   empty → null
   */
  actionsSlot?: React.ReactNode;
  /**
   * Bilgilendirme mesajı (örn. "Yeni ürünleri kaydettikten sonra ödeme açılır").
   * Boş bırakılırsa render edilmez.
   */
  hint?: string | null;
}

/**
 * Sticky bottom action bar — ADR-013 §4 (3-pane bottom).
 *
 * Her zaman: Ara toplam + Toplam; indirim varsa ikisinin arasında satırı.
 * State-based: actionsSlot (Kaydet / Ödeme+Hızlı Öde / boş).
 */
export function BottomActionBar({
  subtotalCents,
  totalCents,
  discount,
  discountAction,
  paidTotalCents,
  actionsSlot,
  hint,
}: BottomActionBarProps) {
  const { t } = useTranslation();

  return (
    <footer
      style={{
        padding: '12px 16px',
        borderTop: '1px solid var(--v3-border-subtle)',
        background: 'white',
        boxShadow: '0 -10px 28px rgba(0, 0, 0, 0.08)',
      }}
    >
      <div style={{ marginBottom: 10 }}>
        {/* Ara toplam — v3: fontSize 13, muted, marginBottom 6 */}
        <div
          className="flex items-center justify-between"
          style={{
            fontSize: 13,
            color: 'var(--v3-text-muted)',
            marginBottom: 6,
          }}
        >
          <span>{t('order.bottomBar.subtotal')}</span>
          <span className="tabular-nums">{formatMoney(subtotalCents)}</span>
        </div>
        {(discount != null || discountAction != null) && (
          <div
            className="flex items-center justify-between"
            style={{ fontSize: 13, color: 'var(--v3-text-muted)', marginBottom: 6 }}
          >
            <span className="flex items-center gap-2">
              {discount != null && <span>{discountLabel(t, discount)}</span>}
              {discountAction}
            </span>
            {discount != null && (
              <span className="tabular-nums">{formatMoney(-discount.cents)}</span>
            )}
          </div>
        )}
        {/* Toplam — v3: fontSize 20, fontWeight 850, gap 16 */}
        <div
          className="flex items-center justify-between"
          style={{
            fontSize: 20,
            fontWeight: 850,
            gap: 16,
            color: 'var(--v3-text-primary)',
          }}
        >
          <span>{t('order.bottomBar.total')}</span>
          <span className="tabular-nums">{formatMoney(totalCents)}</span>
        </div>
        {/* Kısmi/ayrı-ayrı ödeme sonrası masa açık kalabilir (ADR-014 §12) —
            alınan tutar burada kaybolmasın (2026-07-30 kullanıcı isteği). */}
        {paidTotalCents !== undefined && paidTotalCents > 0 && (
          <div
            className="flex items-center justify-between"
            style={{
              fontSize: 13,
              fontWeight: 700,
              marginTop: 6,
              color: 'var(--v3-success, #1F9D68)',
            }}
          >
            <span>{t('payment.summary.paid')}</span>
            <span className="tabular-nums">{formatMoney(paidTotalCents)}</span>
          </div>
        )}
      </div>

      {hint && (
        <p
          style={{
            fontSize: 11,
            color: 'var(--v3-text-muted)',
            marginBottom: 10,
            margin: '0 0 10px 0',
          }}
        >
          {hint}
        </p>
      )}

      {actionsSlot}
    </footer>
  );
}
