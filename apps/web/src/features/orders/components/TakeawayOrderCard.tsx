import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { Clock, MoreVertical, Printer, Undo2 } from 'lucide-react';
import { toast } from 'sonner';
import { isAxiosError } from 'axios';
import { formatMoney } from '@restoran-pos/shared-domain';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '../../../components/ui/dialog';
import { Button } from '../../../components/ui/button';
import { getErrorMessage } from '../../../lib/error';
import { usePrintBill } from '../../payment/api';
import type { DoorCollected } from '@restoran-pos/shared-types';
import { DoorPaymentDialog } from '../../platform-orders/DoorPaymentDialog';
import { PlatformCancelDialog } from '../../platform-orders/PlatformCancelDialog';
import { useAuthStore } from '../../../store/auth';
import { PrintTargetDialog } from './PrintTargetDialog';
import {
  useCancelTakeawayOrder,
  useUpdateTakeawayStage,
  type OpenTakeawayOrderRow,
  type TakeawayStage,
} from '../api';

interface TakeawayOrderCardProps {
  order: OpenTakeawayOrderRow;
  /** Karta tıklayınca detay (ileride sipariş düzenleme ekranı). Şu an opsiyonel. */
  onOpen?: (orderId: string) => void;
}

/**
 * Açık paket sipariş kartı — v3 paritesi (TablesScreen.jsx L880-1126 referans).
 *
 * Sorumluluklar:
 * - 1sn refresh ile elapsed timer ("X sa Y dk Z sn" formatı, v3 paritesi)
 * - Sol şerit: preparing → warning, out_for_delivery → info
 * - Gradient arka plan: preparing (warm) / out_for_delivery (cool blue)
 * - 3-nokta menü: Yazdır (stub, print agent ayrı PR) + İptal (POST /orders/:id/cancel)
 * - Outside-click ile menü kapanır
 * - Aksiyon butonları: "Teslimata Çıkarıldı" (preparing aktif) /
 *   "Teslim Edildi" (out_for_delivery aktif). delivered statüsü liste
 *   filtresinden dolayı bu karta düşmez.
 *
 * Not: Görsel v3 ile birebir aynıdır; CSS değişkenleri (`--warning`,
 * `--info-soft` vb.) `apps/web/src/styles/globals.css` :root altında
 * v3 light theme'inden port edilmiştir.
 */
export function TakeawayOrderCard({ order, onOpen }: TakeawayOrderCardProps) {
  const { t } = useTranslation();
  const updateStage = useUpdateTakeawayStage();
  const cancelOrder = useCancelTakeawayOrder();
  const printBill = usePrintBill();

  /** İptal onay diyaloğu (S104 — tek dokunuşla iptal footgun'ı kapatıldı). */
  const [confirmOpen, setConfirmOpen] = useState(false);

  /**
   * ADR-067 Amd9 — the counter says what came back from the door of a platform order. The
   * other roles close the package with what the platform said; the server allows no more.
   */
  const canCount = useAuthStore((st) => st.user?.role === 'admin' || st.user?.role === 'cashier');
  const door = canCount ? (order.platform?.door ?? null) : null;
  const [doorOpen, setDoorOpen] = useState(false);

  /** ADR-032 Amd4 — hedef yazıcı seçim modali istendi mi. */
  const [printRequested, setPrintRequested] = useState(false);

  // 1sn tick — timer'ı canlı tutar.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const handle = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(handle);
  }, []);

  // Menü state + outside-click handler.
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!menuOpen) return;
    const handler = (e: MouseEvent) => {
      if (!menuRef.current) return;
      if (e.target instanceof Node && menuRef.current.contains(e.target)) {
        return;
      }
      setMenuOpen(false);
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [menuOpen]);

  const stage: TakeawayStage = order.takeawayStage;
  const isOut = stage === 'out_for_delivery';

  const isPending = updateStage.isPending;
  const isCancelling = cancelOrder.isPending;
  const isPrinting = printBill.isPending;
  const isBusy = isPending || isCancelling || isPrinting;

  const customerName = order.customerName?.trim() || t('takeaway.actions.fallbackCustomer');
  const elapsedLabel = formatOrderElapsed(order.createdAt, now, t);

  /**
   * 3-nokta → "Yazdır": kasa fişini (müşteri adisyonu) yeniden bastırır.
   * POST /orders/:id/print-bill (ADR-027 Faz A) — masa ekranındaki "Yazdır"
   * ile aynı akış. toast.promise ile tıklama anında "gönderiliyor…" görünür
   * (async enqueue), sonuç otomatik başarılı/hata (hci gate).
   */
  const handlePrint = () => {
    setMenuOpen(false);
    // ADR-032 Amd4 — önce hedef yazıcı sorulur (birden fazla yazıcı varsa);
    // tek yazıcı / liste hatası durumunda modal açılmadan basılır (K6.3/K6.5).
    setPrintRequested(true);
  };

  const runPrint = useCallback(
    (targetPrinterId: string | undefined) => {
      setPrintRequested(false);
      void toast.promise(
        printBill.mutateAsync({ orderId: order.id, targetPrinterId }),
        {
          loading: t('takeaway.print.printing'),
          success: t('takeaway.print.printSuccess'),
          error: (err: unknown) =>
            getErrorMessage(err) || t('takeaway.print.printError'),
        },
      );
    },
    [order.id, printBill, t],
  );

  const cancelPrint = useCallback(() => setPrintRequested(false), []);

  /**
   * 3-nokta → "İptal" artık DOĞRUDAN iptal etmez, onay ister (S104 ürün
   * sahibi talebi). Tek dokunuşla geri alınamaz iptal, yoğun saatte
   * yanlış-dokunuş riskiydi; mobildeki sebep-ekranının web karşılığı.
   */
  const handleCancelClick = () => {
    setMenuOpen(false);
    setConfirmOpen(true);
  };

  const handleCancel = async () => {
    setConfirmOpen(false);
    try {
      await cancelOrder.mutateAsync(order.id);
      toast.success(t('takeaway.cancelSuccess'));
    } catch (err) {
      const fallback = t('takeaway.cancelFailed');
      if (isAxiosError(err)) {
        // Envelope { error: { code, message_key } } — `message` alanı YOK; eski
        // `data.error.message` okuması ölü daldı, hep fallback'e düşerdi
        // (task_56cd16fe). Kod-bazlı global error.{code} lookup + takeaway
        // fallback (getErrorMessage kod-öncelik paritesi).
        const code = (
          err.response?.data as { error?: { code?: string } } | undefined
        )?.error?.code;
        const localized = code ? t(`error.${code}`, { defaultValue: '' }) : '';
        toast.error(localized !== '' ? localized : fallback);
      } else {
        toast.error(fallback);
      }
    }
  };

  const goNextStage = async (next: 'out_for_delivery' | 'delivered', collected?: DoorCollected) => {
    try {
      await updateStage.mutateAsync({ orderId: order.id, stage: next, ...(collected !== undefined ? { collected } : {}) });
      setDoorOpen(false);
      // ONAY TOAST'I YOK (ürün sahibi kararı, S141). S130'da süresi 1600 ms'ye
      // çekilmişti; gerekçe ("aşama zaten kartın kendisinde renk+etiketle
      // görünür, yoğun servisi meşgul etmesin") tamamen kaldırmayı da
      // gerektiriyordu: başarı geri bildirimi kartın kendi aşama rozetinden
      // geliyor, ikinci bir sinyale ihtiyaç yok.
      // ⚠️ Yalnız BAŞARI sessiz. Aşağıdaki 409 bilgi-toast'ı ve hata toast'ı
      // DURUYOR — sessiz başarısızlık yasak.
    } catch (err) {
      const fallback = t('takeaway.errors.stageFailed');
      if (isAxiosError(err)) {
        // Envelope kod-bazlı lookup (ölü `error.message` dalı düzeltildi,
        // task_56cd16fe) — bkz handleCancel açıklaması.
        const code = (
          err.response?.data as { error?: { code?: string } } | undefined
        )?.error?.code;
        // İyi huylu yarış (prod 2026-09-12, 2 vaka): sipariş aşaması başka bir
        // tık/cihaz tarafından zaten ilerletilmiş → 409 INVALID_TRANSITION.
        // Veri kaybı YOK (siparişler delivered+paid tamamlandı); mutation
        // onError listeyi tazeler. Korkutucu kırmızı hata yerine bilgi toast'ı
        // (kasa gereksiz panik/tekrar-deneme yapmasın).
        if (err.response?.status === 409 && code === 'INVALID_TRANSITION') {
          toast.info(t('takeaway.info.alreadyUpdated'));
          setDoorOpen(false);
          return;
        }
        const localized = code ? t(`error.${code}`, { defaultValue: '' }) : '';
        toast.error(localized !== '' ? localized : fallback);
      } else {
        toast.error(fallback);
      }
    }
  };

  const canMarkOut = stage === 'preparing' && !isBusy;
  // ADR-017 Amd2 — sıralı akış: `delivered` YALNIZ `out_for_delivery`'den
  // işaretlenebilir. `preparing`'den direkt teslim (kuryesiz kısayol, Amd1/#586)
  // ürün-sahibi kararıyla geri alındı → `preparing`'de yalnız "Teslimata çıkar".
  const canMarkDelivered = isOut && !isBusy;
  // İki buton `preparing`'de aynı anda aktif olabildiği için "İşleniyor"
  // etiketini tıklanan butona göre ayır (uçuştaki mutasyonun hedef aşaması).
  const pendingStage = isPending ? updateStage.variables?.stage : undefined;

  // v3 btnBase paritesi (TablesScreen.jsx L510-518).
  const btnBase = {
    padding: '8px 10px',
    borderRadius: 8,
    fontSize: 11,
    fontWeight: 700 as const,
    flex: 1,
  };

  // Gradient + border, stage'e göre.
  const containerStyle: React.CSSProperties = {
    position: 'relative',
    borderRadius: 8,
    minHeight: 184,
    border: `1px solid ${isOut ? 'var(--info)' : 'var(--v3-border-subtle)'}`,
    background: isOut
      ? 'linear-gradient(145deg, var(--info-soft), var(--surface-1) 46%, var(--surface-2))'
      : 'linear-gradient(145deg, var(--accent-soft), var(--surface-1) 44%, var(--success-soft))',
    boxShadow: menuOpen ? 'var(--shadow-lg)' : 'var(--shadow-soft)',
    overflow: 'hidden',
    flexShrink: 0,
    transition: 'transform 120ms ease, border-color 120ms ease',
  };

  return (
    <div
      data-testid={`takeaway-order-card-${order.id}`}
      style={containerStyle}
      onMouseEnter={(e) => {
        e.currentTarget.style.transform = 'translateY(-1px)';
        e.currentTarget.style.borderColor = 'var(--border-light)';
      }}
      onMouseLeave={(e) => {
        e.currentTarget.style.transform = 'translateY(0)';
        e.currentTarget.style.borderColor = isOut
          ? 'var(--info)'
          : 'var(--v3-border-subtle)';
      }}
    >
      {/* Sol kenar şerit — stage rengi (v3 L899-910). */}
      <div
        aria-hidden="true"
        style={{
          position: 'absolute',
          left: 0,
          top: 0,
          bottom: 0,
          width: 4,
          background: isOut ? 'var(--info)' : 'var(--warning)',
          opacity: 0.95,
        }}
      />

      {/* 3-nokta menü (sağ üst). v3 L911-1009. */}
      <div
        ref={menuRef}
        style={{ position: 'absolute', top: 8, right: 8, zIndex: 3 }}
        onClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          aria-label={t('takeaway.actions.menuAriaLabel')}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          disabled={isBusy}
          onClick={(e) => {
            e.stopPropagation();
            setMenuOpen((v) => !v);
          }}
          style={{
            width: 32,
            height: 32,
            minHeight: 32,
            padding: 0,
            borderRadius: 8,
            background: menuOpen ? 'var(--bg-tertiary)' : 'var(--surface-overlay)',
            border: '1px solid var(--v3-border-subtle)',
            color: 'var(--text-primary)',
            opacity: isBusy ? 0.55 : 1,
            cursor: isBusy ? 'not-allowed' : 'pointer',
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <MoreVertical size={17} />
        </button>
        {menuOpen && (
          <div
            role="menu"
            aria-label={t('takeaway.actions.menuAriaLabel')}
            style={{
              position: 'absolute',
              top: 38,
              right: 0,
              width: 148,
              padding: 6,
              borderRadius: 8,
              border: '1px solid var(--v3-border-subtle)',
              background: 'var(--bg-tertiary)',
              boxShadow: 'var(--shadow-lg)',
            }}
          >
            <button
              type="button"
              role="menuitem"
              disabled={isBusy}
              onClick={handlePrint}
              style={menuItemStyle('var(--text-primary)', isBusy)}
            >
              <Printer size={15} color="#6C63FF" />
              {isPrinting ? t('takeaway.actions.printing') : t('takeaway.actions.print')}
            </button>
            <button
              type="button"
              role="menuitem"
              disabled={isBusy}
              onClick={handleCancelClick}
              style={menuItemStyle('var(--danger)', isBusy)}
            >
              <Undo2 size={15} />
              {isCancelling
                ? t('takeaway.actions.cancelling')
                : t('takeaway.actions.cancel')}
            </button>
          </div>
        )}
      </div>

      {/* Card body — clickable. v3 L1010-1082. */}
      <button
        type="button"
        onClick={() => onOpen?.(order.id)}
        style={{
          width: '100%',
          textAlign: 'left',
          padding: '14px 48px 10px 16px',
          border: 'none',
          background: 'transparent',
          color: 'var(--text-primary)',
          cursor: onOpen ? 'pointer' : 'default',
          fontFamily: 'inherit',
        }}
      >
        {/* Timer */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, paddingRight: 4 }}>
          {elapsedLabel && (
            <div
              style={{
                fontSize: 11,
                color: 'var(--warning)',
                fontWeight: 800,
                whiteSpace: 'nowrap',
              }}
            >
              {elapsedLabel}
            </div>
          )}
        </div>

        {/* Müşteri adı */}
        <div style={{ marginTop: 12, minHeight: 42, paddingRight: 2 }}>
          <div
            style={{
              fontSize: 19,
              // 1.18 clipped descenders (ğ, y, ş) under overflow:hidden:
              // box 22.4px vs 24px text rect for Plus Jakarta Sans 19px.
              lineHeight: 1.32,
              fontWeight: 850,
              color: 'var(--text-primary)',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {customerName}
          </div>
        </div>

        {/* Tutar */}
        <div
          style={{
            marginTop: 14,
            fontSize: 28,
            fontWeight: 900,
            letterSpacing: 0,
            lineHeight: 1,
            color: 'var(--text-primary)',
          }}
        >
          {formatMoney(order.totalCents)}
        </div>

        {/* Status badge */}
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 12, minHeight: 22 }}>
          <span
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              borderRadius: 8,
              padding: '4px 8px',
              border: `1px solid ${isOut ? 'var(--info)' : 'var(--warning)'}`,
              background: isOut ? 'var(--info-muted)' : 'var(--warning-muted)',
              color: isOut ? 'var(--info)' : 'var(--warning)',
              fontSize: 10,
              fontWeight: 850,
              textTransform: 'uppercase',
            }}
          >
            <Clock size={11} />
            {isOut
              ? t('takeaway.card.stage.outForDelivery')
              : t('takeaway.card.stage.preparing')}
          </span>
          {order.platform?.hasCancelledItems === true && (
            <span className="inline-flex items-center rounded-lg border border-red-300 bg-red-50 px-2 py-1 text-[12px] font-bold leading-none text-red-700">
              {t('takeaway.card.itemCancelled')}
            </span>
          )}
        </div>
      </button>

      {/* Aksiyon butonları. v3 L1083-1124. */}
      <div
        style={{
          display: 'flex',
          gap: 8,
          padding: '0 12px 12px 16px',
          flexWrap: 'wrap',
          position: 'relative',
          zIndex: 2,
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          disabled={!canMarkOut}
          onClick={() => goNextStage('out_for_delivery')}
          style={{
            ...btnBase,
            background: isOut ? 'var(--bg-tertiary)' : 'var(--warning-muted)',
            color: isOut ? 'var(--text-muted)' : 'var(--warning)',
            border: `1px solid ${isOut ? 'var(--v3-border-subtle)' : 'var(--warning)'}`,
            cursor: canMarkOut ? 'pointer' : 'not-allowed',
            opacity: canMarkOut ? 1 : 0.65,
          }}
        >
          {pendingStage === 'out_for_delivery'
            ? t('takeaway.actions.processing')
            : t('takeaway.actions.outForDelivery')}
        </button>
        <button
          type="button"
          disabled={!canMarkDelivered}
          onClick={() => (door === null ? void goNextStage('delivered') : setDoorOpen(true))}
          style={{
            ...btnBase,
            background: canMarkDelivered ? 'var(--success-muted)' : 'var(--bg-tertiary)',
            color: canMarkDelivered ? 'var(--success)' : 'var(--text-muted)',
            border: `1px solid ${canMarkDelivered ? 'var(--success)' : 'var(--v3-border-subtle)'}`,
            cursor: canMarkDelivered ? 'pointer' : 'not-allowed',
            opacity: canMarkDelivered ? 1 : 0.65,
          }}
        >
          {pendingStage === 'delivered'
            ? t('takeaway.actions.processing')
            : t('takeaway.actions.delivered')}
        </button>
      </div>

      {/* ADR-032 Amd4 — hedef yazıcı seçimi (sipariş ekranıyla AYNI bileşen). */}
      <PrintTargetDialog
        requested={printRequested}
        onResolved={runPrint}
        onCancel={cancelPrint}
      />

      {door !== null && (
        <DoorPaymentDialog
          name={customerName}
          door={door}
          hasCancelledItems={order.platform?.hasCancelledItems === true}
          open={doorOpen}
          pending={isPending}
          onOpenChange={setDoorOpen}
          onSubmit={(collected) => void goNextStage('delivered', collected)}
        />
      )}

      {/* İptal onayı — geri alınamaz aksiyon, tek dokunuşla tetiklenmez. */}
      {order.platform ? (
        <PlatformCancelDialog
          orderId={order.platform.orderId}
          name={customerName}
          reasons={order.platform.cancelReasons}
          open={confirmOpen}
          onOpenChange={setConfirmOpen}
        />
      ) : (
        <Dialog
          open={confirmOpen}
          onOpenChange={(v) => !isCancelling && setConfirmOpen(v)}
        >
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{t('takeaway.cancelDialog.title')}</DialogTitle>
              <DialogDescription>
                {t('takeaway.cancelDialog.body', {
                  customer: customerName,
                  total: formatMoney(order.totalCents),
                })}
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setConfirmOpen(false)}
                disabled={isCancelling}
              >
                {t('takeaway.cancelDialog.keep')}
              </Button>
              <Button
                type="button"
                onClick={() => void handleCancel()}
                disabled={isCancelling}
                style={{ background: 'var(--v3-danger, #dc2626)', color: '#fff' }}
              >
                {isCancelling
                  ? t('takeaway.actions.cancelling')
                  : t('takeaway.cancelDialog.confirm')}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}

/**
 * v3 paritesi: "X sa Y dk Z sn" / "X dk Y sn" / "Y sn" formatı.
 * 24sa+ olunca "N gün ..." prefix'i eklenir.
 *
 * @param dateIso ISO timestamp (order.createdAt)
 * @param now epoch ms (state'ten gelen "şimdi")
 * @param t i18n translator
 */
function formatOrderElapsed(
  dateIso: string,
  now: number,
  t: TFunction,
): string {
  const startedAt = new Date(dateIso).getTime();
  if (!Number.isFinite(startedAt)) return '';
  const totalSeconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  const seconds = totalSeconds % 60;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const minutes = totalMinutes % 60;
  const totalHours = Math.floor(totalMinutes / 60);
  if (totalHours >= 24) {
    const days = Math.floor(totalHours / 24);
    const hours = totalHours % 24;
    return t('takeaway.timer.withDays', {
      d: days,
      h: hours,
      m: minutes,
      s: seconds,
    });
  }
  if (totalHours >= 1) {
    return t('takeaway.timer.withHours', {
      h: totalHours,
      m: minutes,
      s: seconds,
    });
  }
  return t('takeaway.timer.short', { m: totalMinutes, s: seconds });
}

function menuItemStyle(color: string, disabled: boolean): React.CSSProperties {
  return {
    width: '100%',
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    padding: '9px 10px',
    border: 'none',
    borderRadius: 7,
    background: 'transparent',
    color,
    cursor: disabled ? 'not-allowed' : 'pointer',
    fontFamily: 'inherit',
    fontSize: 13,
    fontWeight: 700,
    textAlign: 'left',
  };
}
