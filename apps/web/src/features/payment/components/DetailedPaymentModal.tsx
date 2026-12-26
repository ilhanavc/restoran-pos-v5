import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowLeftRight,
  Ban,
  Banknote,
  Check,
  CreditCard,
  Loader2,
  Printer,
  Save,
  X,
} from 'lucide-react';
import { isAxiosError } from 'axios';
import { toast } from 'sonner';
import { formatMoney } from '@restoran-pos/shared-domain';
import {
  Dialog,
  DialogContent,
} from '../../../components/ui/dialog';
import { useAuthStore } from '../../../store/auth';
import {
  useCloseOrderAsPaid,
  useCreatePayment,
  usePrintBill,
  useSplitState,
  type PaymentType,
} from '../api';
import { useOrderById } from '../../orders/api';
import { discountLabel, savedTotals } from '../../orders/orderTotals';
import { DiscountButton, DiscountDialog } from '../../orders/components/DiscountDialog';
import { PrintTargetDialog } from '../../orders/components/PrintTargetDialog';
import { SplitPaymentModal } from './SplitPaymentModal';
import { VoidPaymentDialog } from './VoidPaymentDialog';
import { amountInputToCents, centsToAmountInput } from '../lib/amount-input';

/**
 * DetailedPaymentModal — v3 `client/src/components/payments/PaymentScreen.jsx`
 * birebir paritesi (ADR-014 §11 Karar 11.1).
 *
 * Tetikleyiciler (Karar 11.2):
 *   - 3-nokta menü "Öde"
 *   - OrderScreen "Ödeme" butonu
 *
 * Layout (v3 ekran 1+2):
 *   - Header: "DETAYLI ÖDEME" + Masa N + chip'ler + X
 *   - 2-pane:
 *     * Sol: Kalemler kart + "Ayrı ayrı öde" buton
 *     * Sağ: Sayaç bloğu (Sipariş Toplamı/Ödenen + büyük KALAN/Hesap Tamamlandı)
 *            + 4 İşlem Aksiyonu + Nakit/Kart + ALINACAK TUTAR + BAHŞIŞ
 *   - Footer: "Ödeme Ekranını Kapat" + tek BÜYÜK selectedAction butonu
 */

interface DetailedPaymentModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  tableCode: string;
  orderId: string | null;
  hasTable?: boolean;
  onCompleted?: (closed: boolean) => void;
}

type ActionKey = 'save' | 'pay-close' | 'pay-print' | 'pay-print-close';

type LucideIconType = typeof Save;

interface PaymentAction {
  key: ActionKey;
  i18nLabelKey: string;
  closeOrder: boolean;
  printReceipt: boolean;
  tone: 'primary' | 'success' | 'secondary';
  Icon: LucideIconType;
}

const PAYMENT_ACTIONS: ReadonlyArray<PaymentAction & { i18nHelperKey: string }> = [
  {
    key: 'save',
    i18nLabelKey: 'payment.detailed.action.save',
    i18nHelperKey: 'payment.quick.opPayDesc',
    closeOrder: false,
    printReceipt: false,
    tone: 'primary',
    Icon: Save,
  },
  {
    key: 'pay-close',
    i18nLabelKey: 'payment.detailed.action.payAndClose',
    i18nHelperKey: 'payment.quick.opPayCloseDesc',
    closeOrder: true,
    printReceipt: false,
    tone: 'success',
    Icon: Check,
  },
  {
    key: 'pay-print',
    i18nLabelKey: 'payment.detailed.action.payAndPrint',
    i18nHelperKey: 'payment.quick.opPayPrintDesc',
    closeOrder: false,
    printReceipt: true,
    tone: 'secondary',
    Icon: Printer,
  },
  {
    key: 'pay-print-close',
    i18nLabelKey: 'payment.detailed.action.payPrintClose',
    i18nHelperKey: 'payment.quick.opAllDesc',
    closeOrder: true,
    printReceipt: true,
    tone: 'secondary',
    Icon: Printer,
  },
];

export function DetailedPaymentModal({
  open,
  onOpenChange,
  tableCode,
  orderId,
  hasTable = true,
  onCompleted,
}: DetailedPaymentModalProps) {
  const { t } = useTranslation();
  const [paymentType, setPaymentType] = useState<PaymentType>('cash');
  const [actionKey, setActionKey] = useState<ActionKey>('save');
  const [amountInput, setAmountInput] = useState<string>('');
  const [tipInput, setTipInput] = useState<string>('');
  const [splitOpen, setSplitOpen] = useState(false);
  const [voidListOpen, setVoidListOpen] = useState(false);
  const [discountOpen, setDiscountOpen] = useState(false);
  const [idempotencyKey, setIdempotencyKey] = useState<string>(() =>
    crypto.randomUUID(),
  );

  // S107 canlı bulgu — ADR-033 K4 "full VEYA split/item" void'i açıkça
  // destekler (backend zaten açık siparişte de void'e izin verir), ama tam-
  // tutar ("Ödeme" ekranından direkt) yapılan ödemeler hiçbir yerde
  // görünmüyordu: SplitPaymentModal yalnız item-scope allocations gösterir,
  // ClosedOrdersPanel yalnız KAPANMIŞ siparişleri. Açık siparişte kısmi
  // full-scope ödemeyi geri almanın yolu yoktu. VoidPaymentDialog zaten
  // paymentId'siz (seçim listeli) çalışıyor — burada da aynı şekilde bağlanır.
  const role = useAuthStore((s) => s.user?.role);
  const canVoid = role === 'admin' || role === 'cashier';

  const splitStateQuery = useSplitState(open ? orderId : null);
  const orderQuery = useOrderById(open ? orderId : null);
  const totals = splitStateQuery.data?.totals;
  const items = orderQuery.data?.items ?? [];
  const visibleItems = items.filter((it) => it.status !== 'cancelled');

  const orderTotal = totals?.order_total_cents ?? 0;
  const paidTotal = totals?.paid_total_cents ?? 0;
  // ADR-064 — kalemler liste fiyatıyla listelenir; indirim varsa aradaki fark yazılır.
  const billTotals = orderQuery.data ? savedTotals(orderQuery.data.order) : null;
  const totalDue = totals?.remaining_total_cents ?? 0;
  // Exact kuruş, same rule as the server (paid === total). A zero-total order
  // has nothing to collect, so it goes straight to the close action too.
  const isFullyPaid = totals !== undefined && totalDue <= 0;
  // F4 — fazla tahsilat görünürlüğü: ödeme sonrası adisyon toplamı düşünce
  // (kalem iptali) `remaining_total_cents` 0'a clamp'lenir ve fazla ödeme
  // gizlenir. Ham totals'tan türetip AÇIKÇA gösteririz (kasiyer elle iade eder).
  const overpaidCents = Math.max(0, paidTotal - orderTotal);

  // Modal her açılışta state reset + yeni idempotencyKey
  useEffect(() => {
    if (open) {
      setIdempotencyKey(crypto.randomUUID());
      setActionKey('save');
      setPaymentType('cash');
      setAmountInput('');
      setTipInput('');
    }
  }, [open]);

  const selectedAction = useMemo(
    () => PAYMENT_ACTIONS.find((a) => a.key === actionKey) ?? PAYMENT_ACTIONS[0]!,
    [actionKey],
  );

  // ADR-014 §11 Karar 11.6 — payAmount clamp [0, totalDue]
  const requestedAmountCents = useMemo(() => {
    return amountInputToCents(amountInput) ?? totalDue;
  }, [amountInput, totalDue]);
  const payAmountCents = Math.min(Math.max(0, requestedAmountCents), totalDue);

  // ADR-014 §11 Karar 11.4 — tipAmount + cashReceived = payAmount + tip
  const tipAmountCents = useMemo(() => {
    return amountInputToCents(tipInput) ?? 0;
  }, [tipInput]);

  const totalCollectionCents = payAmountCents + tipAmountCents;

  const createPayment = useCreatePayment();
  const closeAsPaid = useCloseOrderAsPaid();
  const printBill = usePrintBill();
  // Kullanıcı talebi (S113) — "Ayrı Ayrı Öde" ile tam ödenmiş hesap artık
  // düz "Masayı Kapat" yerine normal ödemedeki "Öde, Yazdır ve Kapat"
  // komboya paralel bir "Hesabı Kapat ve Yazdır" ile kapanır. Yeni ödeme
  // OLUŞMADIĞI için (para zaten split ile toplandı) `createPayment`'ın
  // operation=pay_and_print_close bayrağı burada kullanılamaz — mevcut
  // print-bill ucu (ADR-027 Faz A + ADR-032 Amd4 hedef-yazıcı) ayrı
  // çağrılır, ardından closeAsPaid. Basma best-effort: başarısız olsa da
  // masa kapanışı ENGELLENMEZ (yazıcı kuyruk felsefesiyle tutarlı).
  const [printCloseRequested, setPrintCloseRequested] = useState(false);
  // hci-review bulgusu — tıklama ile gerçek mutation başlangıcı arasında
  // (yazıcı listesi fetch + kullanıcının PrintTargetDialog'da seçim yapması)
  // hiçbir mutation pending değildi → X/Ödeme-Ekranını-Kapat aktif kalıp
  // arkada "ne oldu" belirsizliği yaratıyordu. printCloseRequested de artık
  // isProcessing'e dahil.
  const isProcessing =
    createPayment.isPending ||
    closeAsPaid.isPending ||
    printBill.isPending ||
    printCloseRequested;

  // ADR-064 K6 — a discount is given by the same two roles that void a payment.
  const discountButton = canVoid ? (
    <DiscountButton
      order={orderQuery.data?.order}
      disabledReason={isProcessing || totals === undefined ? t('order.discount.wait') : null}
      onClick={() => setDiscountOpen(true)}
    />
  ) : null;

  const extractError = (err: unknown, fallback: string): string => {
    if (isAxiosError(err)) {
      const data = err.response?.data as
        | { error?: { code?: string; message?: string } }
        | undefined;
      const code = data?.error?.code;
      if (code !== undefined) {
        const localized = t(`payment.errors.${code}`, { defaultValue: '' });
        if (localized !== '') return localized;
      }
      return data?.error?.message ?? fallback;
    }
    return fallback;
  };

  // ADR-032 Amd4 uzantısı — "Hesabı Kapat ve Yazdır" önce hedef yazıcıyı sorar
  // (PrintTargetDialog; tek yazıcı/liste hatasında modal hiç açılmaz). Kararı
  // verdikten sonra buraya `targetPrinterId` ile gelir: önce fiş (best-effort,
  // hata masa kapanışını ENGELLEMEZ), sonra kapanış (gerçek hata burada
  // gösterilir — modal AÇIK kalır, kullanıcı tekrar deneyebilir).
  const runPrintAndClose = async (targetPrinterId: string | undefined) => {
    setPrintCloseRequested(false);
    if (orderId === null) return;
    try {
      await printBill.mutateAsync({ orderId, targetPrinterId });
    } catch (err) {
      toast.error(extractError(err, t('payment.tableActions.printError')));
    }
    try {
      await closeAsPaid.mutateAsync({ orderId });
      toast.success(
        hasTable
          ? t('payment.quick.tableClosedSuccess')
          : t('payment.quick.orderClosedSuccess'),
      );
      onCompleted?.(true);
      onOpenChange(false);
    } catch (err) {
      toast.error(extractError(err, t('payment.quick.closeError')));
    }
  };

  // ADR-014 §11 Karar 11.5 — guards
  const handleSubmit = async () => {
    if (orderId === null) return;
    // ADR-014 §13 (S90) — "Kaydet" ödeme ALMAZ: yalnız ödeme ekranını kapatıp
    // masa tahtasına döner (onCompleted → invalidateTables + close). Kök neden:
    // boş tutar alanı tüm kalanı tek ödemede tahsil ediyordu (footgun). Gerçek
    // tahsilat "Ayrı Ayrı Öde" + "Öde ve Kapat/Yazdır" aksiyonlarıyla yapılır.
    if (selectedAction.key === 'save') {
      onCompleted?.(false);
      onOpenChange(false);
      return;
    }
    // isFullyPaid artık handleSubmit'e hiç ulaşmaz — footer'da doğrudan
    // closePaidOrder tetiklenir (yukarı bkz., S107 fix).
    if (payAmountCents <= 0) {
      toast.error(t('payment.detailed.amountMustBePositive'));
      return;
    }
    if (selectedAction.closeOrder && payAmountCents < totalDue) {
      toast.error(t('payment.detailed.closeRequiresFullPayment'));
      return;
    }

    try {
      const result = await createPayment.mutateAsync({
        orderId,
        paymentType,
        paymentScope: 'full',
        amountCents: payAmountCents,
        idempotencyKey,
        operation: selectedAction.closeOrder
          ? selectedAction.printReceipt
            ? 'pay_and_print_close'
            : 'pay_and_close'
          : selectedAction.printReceipt
            ? 'pay_and_print'
            : 'pay',
        cashReceivedCents: totalCollectionCents, // = payAmount + tip (v3 paritesi)
        ...(tipAmountCents > 0 ? { tipAmountCents } : {}),
      });
      // 'save' bu yola artık ulaşmaz (yukarıda erken-return); yalnız
      // "Öde ..." aksiyonları buraya gelir → tek başarı mesajı.
      toast.success(
        result.replay
          ? t('payment.replayDetected')
          : t('payment.paymentSuccess'),
      );
      // Yeni idempotencyKey (modal açık kalırsa ek payment için)
      setIdempotencyKey(crypto.randomUUID());
      setAmountInput('');
      setTipInput('');
      onCompleted?.(selectedAction.closeOrder);
      if (selectedAction.closeOrder) {
        onOpenChange(false);
      } else {
        // Refresh state
        void splitStateQuery.refetch();
        void orderQuery.refetch();
      }
    } catch (err) {
      toast.error(extractError(err, t('payment.paymentError')));
      // Audit N-02 — the earlier attempt with this key was written: start a new
      // attempt and show what is really left to pay.
      if (
        isAxiosError(err) &&
        (err.response?.data as { error?: { code?: string } } | undefined)?.error
          ?.code === 'IDEMPOTENCY_KEY_REUSED'
      ) {
        setIdempotencyKey(crypto.randomUUID());
        void splitStateQuery.refetch();
        void orderQuery.refetch();
      }
    }
  };

  const isLoading = splitStateQuery.isLoading || orderQuery.isLoading;

  return (
    <>
      <Dialog open={open && !splitOpen} onOpenChange={(v) => !isProcessing && onOpenChange(v)}>
        <DialogContent
          overlayClassName="!bg-[rgba(17,35,63,0.18)]"
          className="flex flex-col gap-0 overflow-hidden p-0"
          showCloseButton={false}
          style={{
            // v3 paritesi (PaymentScreen.jsx:217-218) — birebir ölçü
            width: 'min(1180px, 96vw)',
            maxWidth: 'min(1180px, 96vw)',
            height: 'min(820px, 94vh)',
            maxHeight: 'min(820px, 94vh)',
          }}
        >
          {/* Header — v3 modal-header (kendi X'i aşağıda; DialogContent'in otomatik X'i showCloseButton={false} ile kapatıldı) */}
          <div
            className="flex items-start justify-between border-b px-5 py-4"
            style={{ borderColor: 'var(--v3-border-subtle)' }}
          >
            <div>
              <div
                className="mb-1 text-[11px] font-extrabold uppercase tracking-wider"
                style={{ color: 'var(--v3-text-muted)' }}
              >
                {t('payment.detailed.title')}
              </div>
              <h1
                className="text-[26px] font-extrabold"
                style={{ color: 'var(--v3-text-primary)', lineHeight: 1.15 }}
              >
                {tableCode}
              </h1>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                {/* Garson chip — siparişi oluşturan kullanıcının ismi (Migration 019
                    actor snapshot). items[0].created_by_name = ilk kalemi giren = sipariş açan. */}
                {items[0]?.created_by_name !== null &&
                  items[0]?.created_by_name !== undefined && (
                    <span
                      className="inline-flex items-center rounded-lg border text-[12px]"
                      style={{
                        padding: '4px 8px',
                        background: 'var(--v3-surface-2, #F1F5FB)',
                        borderColor: 'var(--v3-border-subtle)',
                        color: 'var(--v3-text-secondary)',
                      }}
                    >
                      {t('payment.detailed.waiterChip', {
                        name: items[0]!.created_by_name,
                      })}
                    </span>
                  )}
                <span
                  className="inline-flex items-center rounded-md border px-2.5 py-1 text-[11px] font-medium"
                  style={{
                    background: 'var(--v3-surface-2, #F1F5FB)',
                    borderColor: 'var(--v3-border-subtle)',
                    color: 'var(--v3-text-secondary)',
                  }}
                >
                  {t('payment.detailed.itemCount', { count: visibleItems.length })}
                </span>
              </div>
            </div>
            <button
              type="button"
              onClick={() => onOpenChange(false)}
              disabled={isProcessing}
              className="inline-flex h-8 w-8 items-center justify-center rounded-md hover:bg-stone-100 disabled:opacity-50"
              aria-label={t('payment.detailed.close')}
            >
              <X size={16} />
            </button>
          </div>

          {isLoading ? (
            <div className="flex flex-1 items-center justify-center py-12">
              <Loader2 size={28} className="animate-spin" style={{ color: 'var(--v3-text-muted)' }} />
            </div>
          ) : (
            <div
              className="grid flex-1 overflow-hidden"
              style={{
                minHeight: 0,
                padding: 16,
                gap: 16,
                gridTemplateColumns: 'minmax(360px, 1.05fr) minmax(380px, 0.95fr)',
              }}
            >
              {/* Sol panel — Kalemler kart wrap (v3 paritesi: 1px border) */}
              <section className="flex flex-col overflow-hidden">
                <div
                  className="flex flex-1 flex-col overflow-hidden rounded-lg"
                  style={{
                    border: '1px solid var(--v3-border-subtle)',
                    background: '#fff',
                  }}
                >
                <div
                  className="flex items-center justify-between border-b px-4 py-4"
                  style={{ borderColor: 'var(--v3-border-subtle)' }}
                >
                  <div>
                    <div
                      className="text-[15px] font-extrabold"
                      style={{ color: 'var(--v3-text-primary)' }}
                    >
                      {t('payment.itemsTitle')}
                    </div>
                    <div
                      className="mt-0.5 text-[12px]"
                      style={{ color: 'var(--v3-text-muted)' }}
                    >
                      {t('payment.itemsSubtitle')}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setSplitOpen(true)}
                      disabled={isFullyPaid || isProcessing}
                      className="inline-flex h-9 items-center gap-1.5 rounded-md bg-white px-3 text-[12px] font-semibold disabled:opacity-50"
                      style={{ border: '1.5px solid var(--v3-border-subtle)' }}
                    >
                      <ArrowLeftRight size={14} />
                      {t('payment.splitByPerson')}
                    </button>
                    {canVoid && paidTotal > 0 && (
                      // hci-reviewer bulgusu (PR #508) — "Ayrı ayrı öde" (rutin
                      // navigasyon) ile aynı ghost-stil + boyutta yan yana durunca
                      // rush-hour'da yanlış-tıklama riski; finansal void açıkça
                      // farklı sınıf aksiyon olarak ayrışsın diye dolgu kırmızı +
                      // sol ayırıcı boşluk (bkz. ClosedOrdersPanel'in hover:bg-red-50
                      // deseni de yetersiz bulunmuştu, burada dolgu kullanıldı).
                      <button
                        type="button"
                        onClick={() => setVoidListOpen(true)}
                        disabled={isProcessing}
                        className="ml-1 inline-flex h-9 items-center gap-1.5 rounded-md border-2 px-3 text-[12px] font-semibold disabled:opacity-50"
                        style={{
                          borderColor: 'var(--v3-danger, #D64545)',
                          background: 'var(--v3-danger-soft, rgba(214, 69, 69, 0.10))',
                          color: 'var(--v3-danger, #D64545)',
                        }}
                      >
                        <Ban size={14} />
                        {t('payment.void.actionLong')}
                      </button>
                    )}
                  </div>
                </div>

                <div className="flex-1 overflow-y-auto p-3">
                  <div className="flex flex-col gap-2">
                  {visibleItems.map((it) => {
                    const lineTotal = it.unit_price_cents * it.quantity;
                    const isComped = it.is_comped;
                    return (
                      <div
                        key={it.id}
                        className="grid items-center rounded-lg"
                        style={{
                          background: 'var(--v3-bg-card, #FFFFFF)',
                          border: '1px solid var(--v3-border-subtle)',
                          gridTemplateColumns: 'auto minmax(0, 1fr) auto',
                          gap: 12,
                          padding: 12,
                          opacity: isComped ? 0.55 : 1,
                        }}
                      >
                        <span
                          className="inline-flex items-center justify-center rounded-lg tabular-nums"
                          style={{
                            width: 36,
                            height: 36,
                            background: 'var(--v3-surface-2, #F1F5FB)',
                            color: 'var(--v3-text-primary)',
                            fontWeight: 850,
                            fontSize: 14,
                          }}
                        >
                          {it.quantity}x
                        </span>
                        <div className="min-w-0">
                          <div
                            className="truncate text-[14px]"
                            style={{
                              color: 'var(--v3-text-primary)',
                              fontWeight: 800,
                              lineHeight: 1.25,
                            }}
                          >
                            {it.product_name}
                          </div>
                          <div
                            className="text-[12px]"
                            style={{
                              color: 'var(--v3-text-muted)',
                              marginTop: 3,
                            }}
                          >
                            {it.variant_name_snapshot ?? 'Tam'}
                          </div>
                        </div>
                        <strong
                          className="shrink-0 text-[14px] tabular-nums"
                          style={{
                            color: 'var(--v3-text-primary)',
                            whiteSpace: 'nowrap',
                            textDecoration: isComped ? 'line-through' : 'none',
                          }}
                        >
                          {formatMoney(lineTotal)}
                        </strong>
                      </div>
                    );
                  })}
                  </div>
                  {visibleItems.length === 0 && (
                    <div
                      className="m-4 rounded-md border border-dashed p-6 text-center text-sm"
                      style={{
                        borderColor: 'var(--v3-border-subtle)',
                        color: 'var(--v3-text-muted)',
                      }}
                    >
                      {t('payment.noItems')}
                    </div>
                  )}
                </div>

                <div
                  className="border-t px-4 py-3 text-[12px]"
                  style={{
                    background: 'var(--v3-surface-2, #F1F5FB)',
                    borderColor: 'var(--v3-border-subtle)',
                    color: 'var(--v3-text-muted)',
                  }}
                >
                  {t('payment.splitHint')}
                </div>
                </div>
              </section>

              {/* Sağ panel — Sayaçlar + İşlem Aksiyonu + Tip + Alınacak Tutar + Bahşiş */}
              <section
                className="flex flex-col overflow-y-auto"
                style={{ gap: 14 }}
              >
                {/* Sayaç bloğu — v3 paritesi */}
                <div
                  className="rounded-lg p-4"
                  style={{
                    background: 'var(--v3-surface-2, #F1F5FB)',
                    border: '1px solid var(--v3-border-subtle)',
                  }}
                >
                  {billTotals?.discount && (
                    <dl
                      className="mb-3 flex flex-col gap-1 text-[13px]"
                      style={{ color: 'var(--v3-text-secondary)' }}
                    >
                      <div className="flex justify-between">
                        <dt>{t('order.bottomBar.subtotal')}</dt>
                        <dd className="tabular-nums">{formatMoney(billTotals.subtotalCents)}</dd>
                      </div>
                      <div className="flex items-center justify-between">
                        <dt className="flex items-center gap-2">
                          {discountLabel(t, billTotals.discount)}
                          {discountButton}
                        </dt>
                        <dd className="tabular-nums">{formatMoney(-billTotals.discount.cents)}</dd>
                      </div>
                    </dl>
                  )}
                  {!billTotals?.discount && discountButton && (
                    <div className="mb-3 flex">{discountButton}</div>
                  )}
                  <div className="mb-3 grid grid-cols-2 gap-2.5">
                    <SmallCounter
                      label={t('payment.summary.orderTotal')}
                      value={formatMoney(orderTotal)}
                    />
                    <SmallCounter
                      label={t('payment.summary.paid')}
                      value={formatMoney(paidTotal)}
                      color={paidTotal > 0 ? 'success' : 'neutral'}
                    />
                  </div>
                  <BigRemainingCard
                    label={
                      overpaidCents > 0
                        ? t('payment.overpaidLabel')
                        : isFullyPaid
                          ? t('payment.detailed.accountSettled')
                          : t('payment.split.remaining')
                    }
                    value={formatMoney(overpaidCents > 0 ? overpaidCents : totalDue)}
                    isFullyPaid={isFullyPaid}
                    isOverpaid={overpaidCents > 0}
                  />
                  {overpaidCents > 0 && (
                    <div
                      className="mt-3 rounded-lg px-3 py-2 text-[13px] font-semibold"
                      style={{
                        background: 'var(--v3-danger-soft, rgba(214, 69, 69, 0.12))',
                        color: 'var(--v3-danger, #D64545)',
                        border: '1px solid var(--v3-danger, #D64545)',
                      }}
                    >
                      {t('payment.overpaidWarning', {
                        amount: formatMoney(overpaidCents),
                      })}
                    </div>
                  )}
                </div>

                {/* 4 İşlem Aksiyonu — yalnız !isFullyPaid'de anlamlı (seçim
                    submit tetiklemez, tek submit yolu footer'daki büyük
                    buton; isFullyPaid'de o buton "Masayı Kapat"a döner ve
                    bu grid'in seçili hali hiçbir işe yaramaz — S107 canlı
                    bulgu, bkz. showFooterButton/closePaidOrder). */}
                {!isFullyPaid && (
                <div
                  className="rounded-lg p-4"
                  style={{
                    background: '#fff',
                    border: '1px solid var(--v3-border-subtle)',
                  }}
                >
                  <div
                    className="text-[12px] uppercase"
                    style={{
                      color: 'var(--v3-text-muted)',
                      fontWeight: 850,
                      marginBottom: 10,
                    }}
                  >
                    {t('payment.actionTitle')}
                  </div>
                  <div className="grid grid-cols-2" style={{ gap: 8 }}>
                    {PAYMENT_ACTIONS.map((act) => {
                      const selected = act.key === actionKey;
                      const Icon = act.Icon;
                      // v3 PaymentScreen.jsx:430 paritesi:
                      // selected → btn-primary (mor), default → btn-ghost
                      // minHeight 48, fontWeight selected 850 / default 750
                      // helper text + radio dot YOK
                      return (
                        <button
                          key={act.key}
                          type="button"
                          onClick={() => setActionKey(act.key)}
                          aria-pressed={selected}
                          className="inline-flex items-center justify-center gap-2 rounded-lg text-[15px] transition-colors"
                          style={{
                            minHeight: 48,
                            padding: '14px 24px',
                            background: selected
                              ? 'var(--v3-accent, #6C63FF)'
                              : 'transparent',
                            color: selected
                              ? '#fff'
                              : 'var(--v3-text-secondary)',
                            border: selected
                              ? 'none'
                              : '1px solid var(--v3-border-subtle)',
                            fontWeight: selected ? 850 : 750,
                          }}
                        >
                          <Icon size={16} />
                          {t(act.i18nLabelKey)}
                        </button>
                      );
                    })}
                  </div>
                </div>
                )}

                {/* Ödeme Tipi (Nakit / Kart) — sadece !isFullyPaid */}
                {!isFullyPaid && (
                  <div
                    className="rounded-lg p-4"
                    style={{
                      background: '#fff',
                      border: '1px solid var(--v3-border-subtle)',
                    }}
                  >
                    <div className="grid grid-cols-2 gap-2">
                      <PaymentTypeBtn
                        active={paymentType === 'cash'}
                        icon={<Banknote size={18} />}
                        label={t('payment.type.cash')}
                        onClick={() => setPaymentType('cash')}
                      />
                      <PaymentTypeBtn
                        active={paymentType === 'card'}
                        icon={<CreditCard size={18} />}
                        label={t('payment.type.card')}
                        onClick={() => setPaymentType('card')}
                      />
                    </div>
                  </div>
                )}

                {/* ALINACAK TUTAR — sadece !isFullyPaid */}
                {!isFullyPaid && (
                  <div
                    className="rounded-lg p-4"
                    style={{
                      background: 'var(--v3-surface-2, #F1F5FB)',
                      border: '1px solid var(--v3-border-subtle)',
                    }}
                  >
                    <label
                      className="block text-[12px] uppercase"
                      style={{
                        color: 'var(--v3-text-muted)',
                        fontWeight: 850,
                        marginBottom: 10,
                      }}
                    >
                      {t('payment.detailed.amountToCollect')}
                    </label>
                    <div
                      className="grid"
                      style={{
                        gridTemplateColumns: 'minmax(0, 1fr) auto auto',
                        gap: 8,
                      }}
                    >
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        value={amountInput}
                        onChange={(e) => setAmountInput(e.target.value)}
                        placeholder={centsToAmountInput(totalDue)}
                        className="rounded-lg border text-center tabular-nums"
                        style={{
                          borderColor: 'var(--v3-border-subtle)',
                          background: '#fff',
                          minHeight: 48,
                          padding: '0 12px',
                          fontSize: 22,
                          fontWeight: 850,
                          color: 'var(--v3-text-primary)',
                        }}
                      />
                      <button
                        type="button"
                        onClick={() => setAmountInput(centsToAmountInput(totalDue))}
                        className="inline-flex items-center rounded-lg border text-[13px]"
                        style={{
                          borderColor: 'var(--v3-border-subtle)',
                          background: 'transparent',
                          color: 'var(--v3-text-secondary)',
                          minHeight: 40,
                          padding: '10px 18px',
                          fontWeight: 600,
                        }}
                      >
                        {t('payment.detailed.takeRemaining')}
                      </button>
                      <button
                        type="button"
                        onClick={() => setAmountInput(centsToAmountInput(orderTotal))}
                        className="inline-flex items-center rounded-lg border text-[13px]"
                        style={{
                          borderColor: 'var(--v3-border-subtle)',
                          background: 'transparent',
                          color: 'var(--v3-text-secondary)',
                          minHeight: 40,
                          padding: '10px 18px',
                          fontWeight: 600,
                        }}
                      >
                        {t('payment.detailed.takeAll')}
                      </button>
                    </div>
                    <div
                      className="text-[12px]"
                      style={{ color: 'var(--v3-text-muted)', marginTop: 10 }}
                    >
                      {t('payment.detailed.processingAmount')}:{' '}
                      <strong style={{ color: 'var(--v3-text-primary)' }}>
                        {formatMoney(payAmountCents)}
                      </strong>
                    </div>
                  </div>
                )}

                {/* BAHŞIŞ — sadece !isFullyPaid (v3 paritesi) */}
                {!isFullyPaid && (
                  <div
                    className="rounded-lg p-4"
                    style={{
                      background: 'var(--v3-surface-2, #F1F5FB)',
                      border: '1px solid var(--v3-border-subtle)',
                    }}
                  >
                    <label
                      className="block text-[12px] uppercase"
                      style={{
                        color: 'var(--v3-text-muted)',
                        fontWeight: 850,
                        marginBottom: 10,
                      }}
                    >
                      {t('payment.detailed.tip')}
                    </label>
                    <input
                      type="number"
                      min="0"
                      step="0.01"
                      value={tipInput}
                      onChange={(e) => setTipInput(e.target.value)}
                      placeholder="0,00"
                      className="w-full rounded-lg border text-center tabular-nums"
                      style={{
                        borderColor: 'var(--v3-border-subtle)',
                        background: '#fff',
                        minHeight: 48,
                        padding: '0 12px',
                        fontSize: 18,
                        fontWeight: 850,
                        color: 'var(--v3-text-primary)',
                      }}
                    />
                    <div
                      className="text-[12px]"
                      style={{ color: 'var(--v3-text-muted)', marginTop: 10 }}
                    >
                      {t('payment.detailed.totalCollection')}:{' '}
                      <strong style={{ color: 'var(--v3-text-primary)' }}>
                        {formatMoney(totalCollectionCents)}
                      </strong>
                    </div>
                  </div>
                )}
              </section>
            </div>
          )}

          {/* Footer — Ödeme Ekranını Kapat + (selectedAction varsa) tek BÜYÜK buton */}
          <div
            className="flex items-center justify-between gap-3 border-t px-5 py-4"
            style={{ borderColor: 'var(--v3-border-subtle)' }}
          >
            <button
              type="button"
              onClick={() => onOpenChange(false)}
              disabled={isProcessing}
              className="inline-flex h-11 items-center rounded-md border bg-white px-4 text-[13px] font-semibold disabled:opacity-50"
              style={{ borderColor: 'var(--v3-border-subtle)' }}
            >
              {t('payment.closeScreen')}
            </button>
            {isFullyPaid ? (
              // S107 canlı bulgu — eskiden bu durumda footer TAMAMEN gizliydi
              // (showFooterButton = !isFullyPaid): "Ayrı Ayrı Öde" ile tam
              // ödenip closeOrder hiç gönderilmemiş bir adisyon burada
              // kilitli kalıyordu (kapatma yolu yok). QuickPaymentModal Mod B
              // paritesi (ADR-014 §10 Karar 10.6) — doğrudan closePaidOrder.
              <button
                type="button"
                onClick={() => setPrintCloseRequested(true)}
                disabled={isProcessing}
                className="inline-flex h-12 min-w-[240px] items-center justify-center gap-2 rounded-md text-[15px] font-extrabold text-white disabled:cursor-not-allowed disabled:opacity-60"
                style={{ background: 'var(--v3-purple, #7C5CFA)' }}
              >
                {closeAsPaid.isPending || printBill.isPending ? (
                  <Loader2 size={18} className="animate-spin" />
                ) : (
                  <Printer size={18} />
                )}
                {hasTable
                  ? t('payment.quick.closeTableAndPrint')
                  : t('payment.quick.closeOrderAndPrint')}
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void handleSubmit()}
                disabled={isProcessing}
                className="inline-flex h-12 min-w-[240px] items-center justify-center gap-2 rounded-md text-[15px] font-extrabold text-white disabled:cursor-not-allowed disabled:opacity-60"
                style={{
                  background:
                    selectedAction.tone === 'success'
                      ? 'var(--v3-success, #1F9D68)'
                      : 'var(--v3-purple, #7C5CFA)',
                }}
              >
                {isProcessing ? (
                  <Loader2 size={18} className="animate-spin" />
                ) : (
                  <selectedAction.Icon size={18} />
                )}
                {t(selectedAction.i18nLabelKey)}
              </button>
            )}
          </div>
        </DialogContent>
      </Dialog>

      <SplitPaymentModal
        open={splitOpen}
        onOpenChange={setSplitOpen}
        tableCode={tableCode}
        orderId={orderId}
        onPayerCommitted={() => {
          void splitStateQuery.refetch();
          void orderQuery.refetch();
        }}
        onAllPaidDone={() => {
          // "Kaydet" (split ekranı, tüm ödemeler alındı) — save-aksiyonuyla
          // aynı davranış: masayı KAPATMAZ/ÖDEMEZ, yalnız ekranı kapatıp masa
          // detay (adisyon) ekranına döner (2026-07-30 kullanıcı isteği).
          onCompleted?.(false);
          onOpenChange(false);
        }}
      />

      <DiscountDialog
        open={open && discountOpen}
        onOpenChange={setDiscountOpen}
        order={orderQuery.data?.order}
        paidCents={paidTotal}
      />

      <VoidPaymentDialog
        orderId={voidListOpen ? orderId : null}
        tableCode={tableCode}
        onOpenChange={(v) => {
          if (!v) {
            setVoidListOpen(false);
            void splitStateQuery.refetch();
            void orderQuery.refetch();
          }
        }}
      />

      <PrintTargetDialog
        requested={printCloseRequested}
        onResolved={(targetPrinterId) =>
          void runPrintAndClose(targetPrinterId)
        }
        onCancel={() => setPrintCloseRequested(false)}
      />
    </>
  );
}

function SmallCounter({
  label,
  value,
  color = 'neutral',
}: {
  label: string;
  value: string;
  color?: 'neutral' | 'success';
}) {
  const valueColor =
    color === 'success'
      ? 'var(--v3-success, #1F9D68)'
      : 'var(--v3-text-primary)';
  return (
    <div
      className="rounded-lg"
      style={{
        background: 'var(--v3-bg-card, #FFFFFF)',
        border: '1px solid var(--v3-border-subtle)',
        padding: 12,
      }}
    >
      <div
        className="text-[11px] uppercase"
        style={{ color: 'var(--v3-text-muted)', fontWeight: 800 }}
      >
        {label}
      </div>
      <div
        className="text-[19px] tabular-nums"
        style={{ color: valueColor, fontWeight: 850, marginTop: 5 }}
      >
        {value}
      </div>
    </div>
  );
}

function BigRemainingCard({
  label,
  value,
  isFullyPaid,
  isOverpaid = false,
}: {
  label: string;
  value: string;
  isFullyPaid: boolean;
  // F4 — fazla tahsilat: "Hesap Tamamlandı" yeşili yanıltıcı; kırmızı alarm.
  isOverpaid?: boolean;
}) {
  const accent = isOverpaid
    ? 'var(--v3-danger, #D64545)'
    : isFullyPaid
      ? 'var(--v3-success, #1F9D68)'
      : 'var(--v3-warning, #D48806)';
  const bg = isOverpaid
    ? 'var(--v3-danger-soft, rgba(214, 69, 69, 0.12))'
    : isFullyPaid
      ? 'var(--v3-success-soft, rgba(31, 157, 104, 0.12))'
      : 'var(--v3-warning-soft, rgba(212, 136, 6, 0.14))';
  return (
    <div
      className="rounded-md p-4 text-center"
      style={{ border: `1px solid ${accent}`, background: bg }}
    >
      <div
        className="text-[12px] uppercase"
        style={{ color: accent, fontWeight: 850 }}
      >
        {label}
      </div>
      <div
        className="text-[38px] tabular-nums"
        style={{
          color: isFullyPaid || isOverpaid ? accent : 'var(--v3-text-primary)',
          lineHeight: 1.1,
          fontWeight: 900,
          marginTop: 4,
        }}
      >
        {value}
      </div>
    </div>
  );
}

function PaymentTypeBtn({
  active,
  icon,
  label,
  onClick,
}: {
  active: boolean;
  icon: React.ReactNode;
  label: string;
  onClick: () => void;
}) {
  // v3 PaymentScreen.jsx:475 paritesi: btn-primary/btn-ghost, minHeight 54
  return (
    <button
      type="button"
      onClick={onClick}
      className="inline-flex items-center justify-center gap-2 rounded-lg text-[13px]"
      style={{
        minHeight: 54,
        background: active ? 'var(--v3-accent, #6C63FF)' : 'transparent',
        color: active ? '#fff' : 'var(--v3-text-secondary)',
        border: active ? 'none' : '1px solid var(--v3-border-subtle)',
        fontWeight: 600,
      }}
    >
      {icon}
      {label}
    </button>
  );
}
