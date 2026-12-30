import { ArrowLeft, Loader2, Printer, Search, User } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Input } from '../../../components/ui/input';

interface OrderScreenHeaderProps {
  tableCode: string;
  areaName: string | null;
  /** Persisted order varsa Print butonu görünür (ekran 5 paritesi). */
  hasPersistedOrder: boolean;
  /** Arama input controlled value. PR-2: ProductCatalog filter'ına bağlı. */
  searchTerm: string;
  onSearchChange: (value: string) => void;
  /** ADR-067 Amd8 — a platform order: nothing to search for, no customer to change. */
  locked?: boolean;
  onBack: () => void;
  onCustomer: () => void;
  onPrint: () => void;
  /**
   * Yazdır butonu disabled (persisted yok / kaydedilmemiş cart / print pending).
   * Buton görünür kalır (hasPersistedOrder) ama pasifleşir — ödeme aksiyonlarıyla
   * aynı "önce kaydet" dili + çift-basma/çoklu print-job önlenir (W9-HCI-01).
   */
  printDisabled: boolean;
  /** Print job enqueue in-flight → spinner + çift-tık kilidi. */
  printPending: boolean;
  /**
   * Takeaway modunda (ADR-017): tableCode yerine "Paket Sipariş" başlığı
   * gösterilir. Verildiyse `tableCode` ve `areaName` yok sayılır.
   */
  titleOverride?: string;
  /** Takeaway modunda customer name (subtitle). Verilmediyse subtitle gizli. */
  subtitleOverride?: string | null;
}

/**
 * Masa detay header — ADR-013 §4 (3-pane layout, üst pane).
 *
 * Layout (soldan sağa):
 *   ← geri | Masa kodu + bölge chip | 👤 müşteri | arama input (flex-1) | 🖨 yazdır
 *
 * v3 paritesi: shell-level × yok — sağ panel header'ındaki × tek kapatma yolu.
 *
 * Müşteri + Yazdır butonları parent callback'lerine bağlı (onCustomer =
 * müşteri picker; onPrint = on-demand adisyon fişi, W9-HCI-01).
 */
export function OrderScreenHeader({
  tableCode,
  areaName,
  hasPersistedOrder,
  searchTerm,
  onSearchChange,
  locked = false,
  onBack,
  onCustomer,
  onPrint,
  printDisabled,
  printPending,
  titleOverride,
  subtitleOverride,
}: OrderScreenHeaderProps) {
  const { t } = useTranslation();
  const titleText =
    titleOverride !== undefined
      ? titleOverride
      : t('order.header.tableLabel', { code: tableCode });
  const subtitleText =
    titleOverride !== undefined ? subtitleOverride ?? null : areaName;

  /**
   * S105 (ürün sahibi, canlı kullanım): eskiden header'ın sol bölümünün TAMAMI
   * (geri ok + başlık + alt etiket) tek bir `<button onClick={onBack}>` idi
   * (v3 paritesi gerekçesiyle). Sonuç: paket siparişte alt etiket MÜŞTERİ ADI
   * olduğu için, ada dokunmak ekrandan çıkarıyordu — "isim de geri butonu gibi
   * davranıyor". Artık YALNIZ ok butonu geri döner; başlık/müşteri adı düz
   * metindir (tıklanamaz).
   */
  return (
    <header className="flex min-h-[68px] items-center gap-3 border-b bg-white px-4 py-3"
      style={{ borderColor: 'var(--v3-border-subtle)' }}
    >
      <button
        type="button"
        onClick={onBack}
        aria-label={t('order.header.back')}
        className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-500/40"
      >
        <ArrowLeft className="h-5 w-5" />
      </button>

      <div className="flex shrink-0 flex-col leading-tight">
        <span
          className="text-[16px] font-bold"
          style={{ color: 'var(--v3-text-primary)' }}
        >
          {titleText}
        </span>
        {subtitleText !== null && subtitleText !== '' && (
          <span
            className="mt-0.5 inline-flex w-fit items-center rounded-md px-2 py-0.5 text-[11px]"
            style={{
              background: 'var(--v3-surface-1)',
              color: 'var(--v3-text-muted)',
            }}
          >
            {subtitleText}
          </span>
        )}
      </div>

      {locked ? (
        <div className="flex-1" />
      ) : (
        <>
          <button
            type="button"
            onClick={onCustomer}
            aria-label={t('order.header.customer')}
            className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border bg-white text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-500/40"
            style={{ borderColor: 'var(--v3-border-subtle)' }}
          >
            <User className="h-4 w-4" />
          </button>

          {/* Arama — flex-1 ile orta alanı kapsar (v3 paritesi: header'ın orta-sağı). */}
          <div className="relative flex-1">
            <Search
              size={16}
              className="absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
              style={{ color: 'var(--v3-text-muted)' }}
              aria-hidden="true"
            />
            <Input
              type="search"
              value={searchTerm}
              onChange={(e) => onSearchChange(e.target.value)}
              placeholder={t('order.header.searchPlaceholder')}
              aria-label={t('order.header.searchPlaceholder')}
              className="h-10 pl-9"
            />
          </div>
        </>
      )}

      {hasPersistedOrder && (
        <button
          type="button"
          onClick={onPrint}
          disabled={printDisabled}
          aria-label={t('order.header.print')}
          title={
            printDisabled && !printPending
              ? t('order.adisyon.saveBeforePrint')
              : undefined
          }
          className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border bg-white text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-500/40 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-white disabled:hover:text-muted-foreground"
          style={{ borderColor: 'var(--v3-border-subtle)' }}
        >
          {printPending ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : (
            <Printer className="h-4 w-4" />
          )}
        </button>
      )}
    </header>
  );
}
