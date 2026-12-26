import { useEffect, useMemo, useReducer, useState, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowLeft,
  Ban,
  Banknote,
  Check,
  CreditCard,
  Loader2,
  Plus,
  RotateCcw,
  Undo2,
  UserPlus,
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
  useCreatePayment,
  usePaymentsForOrder,
  useSplitState,
  type ApiPayment,
  type PaymentType,
  type SplitStateAllocation,
  type SplitStateItem,
} from '../api';
import { VoidPaymentDialog } from './VoidPaymentDialog';
import { amountInputToCents, centsToAmountInput } from '../lib/amount-input';
import { payerShare } from '../lib/payer-share';

/**
 * SplitPaymentModal — v3 `client/src/components/payments/SplitPaymentModal.jsx`
 * görsel + davranış birebir paritesi (ADR-014 §10 Karar 10.7).
 *
 * Layout:
 *   - modal-md (max-w 720px), max-h 92vh
 *   - Header: "Ayrı Ayrı Öde" + subtitle "Masa N · Ürünleri kişilere paylaştırın"
 *   - 4-sayaç bar: Sipariş Toplamı / Ödenen / Kalan / Dağıtımda
 *   - has_unallocated_payments banner (kırmızı tonlu)
 *   - Body 2-pane:
 *     * Sol: Kalan ürünler (qty + ad + remaining + birim/total + `+` buton)
 *     * Sağ: toolbar (Geri Al / Bölmeyi Sıfırla / Kişi Ekle) + paid groups +
 *       draft payer kartları (Nakit/Kart + cashReceived/Tam/Para üstü +
 *       Bu kişiden ödemeyi al yeşil buton)
 *
 * State: useReducer (payers, history max 24, activePayerId).
 */

interface SplitPaymentModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  tableCode: string;
  orderId: string | null;
  onPayerCommitted?: () => void;
  /**
   * Kalan ₺0 olduğunda (tüm kalemler dağıtılıp ödendiğinde) görünen "Kaydet"
   * butonu — split + üst Detaylı Ödeme ekranını kapatıp masa detay (adisyon)
   * ekranına döner. Masayı KAPATMAZ/ÖDEMEZ (o ayrı bir aksiyon — Detaylı
   * Ödeme'deki "Masayı Kapat"); yalnız navigasyon (2026-07-30 kullanıcı isteği).
   */
  onAllPaidDone?: () => void;
}

interface Payer {
  id: string;
  no: number;
  items: Record<string, number>;
  paymentType: PaymentType;
  cashReceivedInput: string; // string for empty/decimal control
}

interface SplitState {
  payers: Payer[];
  activePayerId: string;
  history: Array<{ payers: Payer[]; activePayerId: string }>;
}

type Action =
  | { type: 'ADD_ITEM'; payerId: string; orderItemId: string }
  | { type: 'REMOVE_ITEM'; payerId: string; orderItemId: string }
  | { type: 'ADD_PAYER' }
  | { type: 'REMOVE_PAYER'; payerId: string }
  | { type: 'SET_ACTIVE'; payerId: string }
  | { type: 'SET_PAYMENT_TYPE'; payerId: string; paymentType: PaymentType }
  | { type: 'SET_CASH_RECEIVED'; payerId: string; value: string }
  | { type: 'UNDO' }
  | { type: 'RESET'; nextNo?: number }
  | { type: 'COMMIT_PAYER'; payerId: string; nextNo: number };

/**
 * ADR-027 Amendment 3 K4 — kalem etiketi porsiyonu taşır ("Kıymalı Pide ·
 * Bir buçuk"). Kasiyerin ekranda gördüğü, müşteriye verdiği kasa fişiyle
 * ayrışmasın. Porsiyon yoksa yalın ürün adı (yoğun listede gürültü yapmaz).
 */
function itemLabel(name: string, variantName: string | null): string {
  return variantName !== null && variantName.length > 0
    ? `${name} · ${variantName}`
    : name;
}

function makePayer(no: number): Payer {
  return {
    id: `p${no}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    no,
    items: {},
    paymentType: 'cash',
    cashReceivedInput: '',
  };
}

function snapshot(state: SplitState): {
  payers: Payer[];
  activePayerId: string;
} {
  return {
    payers: JSON.parse(JSON.stringify(state.payers)) as Payer[],
    activePayerId: state.activePayerId,
  };
}

function pushHistory(state: SplitState): SplitState['history'] {
  return [...state.history.slice(-23), snapshot(state)];
}

function reducer(state: SplitState, action: Action): SplitState {
  switch (action.type) {
    case 'ADD_ITEM': {
      const history = pushHistory(state);
      const payers = state.payers.map((p) =>
        p.id === action.payerId
          ? {
              ...p,
              items: {
                ...p.items,
                [action.orderItemId]: (p.items[action.orderItemId] ?? 0) + 1,
              },
            }
          : p,
      );
      return { ...state, payers, history };
    }
    case 'REMOVE_ITEM': {
      const history = pushHistory(state);
      const payers = state.payers.map((p) => {
        if (p.id !== action.payerId) return p;
        const cur = p.items[action.orderItemId] ?? 0;
        if (cur <= 1) {
          const items = { ...p.items };
          delete items[action.orderItemId];
          return { ...p, items };
        }
        return { ...p, items: { ...p.items, [action.orderItemId]: cur - 1 } };
      });
      return { ...state, payers, history };
    }
    case 'ADD_PAYER': {
      const history = pushHistory(state);
      const maxNo = state.payers.reduce((m, p) => Math.max(m, p.no), 0);
      const np = makePayer(maxNo + 1);
      return {
        payers: [...state.payers, np],
        activePayerId: np.id,
        history,
      };
    }
    case 'REMOVE_PAYER': {
      if (state.payers.length <= 1) return state;
      const history = pushHistory(state);
      const payers = state.payers.filter((p) => p.id !== action.payerId);
      const activePayerId =
        state.activePayerId === action.payerId
          ? payers[0]!.id
          : state.activePayerId;
      return { payers, activePayerId, history };
    }
    case 'SET_ACTIVE':
      return { ...state, activePayerId: action.payerId };
    case 'SET_PAYMENT_TYPE': {
      const payers = state.payers.map((p) =>
        p.id === action.payerId ? { ...p, paymentType: action.paymentType } : p,
      );
      return { ...state, payers };
    }
    case 'SET_CASH_RECEIVED': {
      const payers = state.payers.map((p) =>
        p.id === action.payerId ? { ...p, cashReceivedInput: action.value } : p,
      );
      return { ...state, payers };
    }
    case 'UNDO': {
      const last = state.history[state.history.length - 1];
      if (last === undefined) return state;
      return {
        payers: last.payers,
        activePayerId: last.activePayerId,
        history: state.history.slice(0, -1),
      };
    }
    case 'RESET': {
      const fresh = makePayer(action.nextNo ?? 1);
      return { payers: [fresh], activePayerId: fresh.id, history: [] };
    }
    case 'COMMIT_PAYER': {
      // v3 paritesi: commit sonrası history reset (irreversible).
      const remaining = state.payers.filter((p) => p.id !== action.payerId);
      if (remaining.length === 0) {
        const fresh = makePayer(action.nextNo);
        return { payers: [fresh], activePayerId: fresh.id, history: [] };
      }
      return {
        payers: remaining,
        activePayerId: remaining[0]!.id,
        history: [],
      };
    }
    default:
      return state;
  }
}

/** List price of the chosen items, before any discount. */
function grossOf(payer: Payer, itemMap: Map<string, SplitStateItem>): number {
  return Object.entries(payer.items).reduce(
    (sum, [itemId, qty]) => sum + (itemMap.get(itemId)?.unit_price_cents ?? 0) * qty,
    0,
  );
}

/**
 * One collection being tried. The amount is FROZEN with the key (ADR-064 K4): on a
 * discounted bill the share can move by a kuruş when the screen refreshes after a lost
 * response. A new amount would mean a new key, and the guest would pay twice.
 */
interface PaymentAttempt {
  key: string;
  amountCents: number;
}

/** Who pays what, and how. NOT the amount: it follows from these. */
function attemptSignature(orderId: string | null, payer: Payer): string {
  // Sorted: the same items put back in another order are still the same payment.
  const items = Object.entries(payer.items).sort(([a], [b]) => (a < b ? -1 : 1));
  return JSON.stringify([orderId, payer.id, payer.paymentType, items]);
}

/**
 * The server looked the key up, found nothing and refused THIS amount or these items →
 * nothing was written, and the next try needs a fresh amount. Everything else (no answer,
 * 5xx, 401, 429 …) says nothing about an earlier try with the same key.
 * PAYMENT_REPLAY_VOIDED: it was written and then taken back, so that key is spent.
 */
const REFUSED_FOR_GOOD: ReadonlySet<string> = new Set([
  'PAYMENT_ITEMS_MISMATCH',
  'PAYMENT_EXCEEDS_TOTAL',
  'PAYMENT_QTY_EXCEEDS_ORDER_ITEM',
  'COMP_ITEM_IN_PAYMENT',
  'ORDER_ITEM_NOT_FOUND',
  'PAYMENT_REPLAY_VOIDED',
]);

const initialPayer = makePayer(1);
const initialState: SplitState = {
  payers: [initialPayer],
  activePayerId: initialPayer.id,
  history: [],
};

export function SplitPaymentModal({
  open,
  onOpenChange,
  tableCode,
  orderId,
  onPayerCommitted,
  onAllPaidDone,
}: SplitPaymentModalProps) {
  const { t } = useTranslation();
  const [state, dispatch] = useReducer(reducer, initialState);
  const [processingPayerId, setProcessingPayerId] = useState<string | null>(
    null,
  );

  const splitStateQuery = useSplitState(orderId);
  const splitData = splitStateQuery.data;

  // ADR-033 K7b — ödeme satırı "Geri Al". RBAC admin+cashier (K6; waiter
  // butonu görmez, backend zaten 403 döner). Voided satırlar split-state
  // allocations'tan DÜŞER (aritmetik) — üstü-çizili gösterim GET /payments'tan.
  const role = useAuthStore((s) => s.user?.role);
  const canVoid = role === 'admin' || role === 'cashier';
  const [voidPaymentId, setVoidPaymentId] = useState<string | null>(null);
  const orderPaymentsQuery = usePaymentsForOrder(open ? orderId : null);
  const voidedPayments = useMemo(
    () => (orderPaymentsQuery.data ?? []).filter((p) => p.voided_at !== null),
    [orderPaymentsQuery.data],
  );

  // HCI-1 (DD triyajı A) — "Bölmeyi Sıfırla" yıkıcı ve geri-alınamaz (history'yi
  // de siler). Yanındaki "Geri Al" ile aynı görünümde → rush-hour'da mis-tap tüm
  // taslağı kaybettirir. İki-tık onay: ilk tık butonu kırmızı "Emin misiniz?"e
  // çevirir, ikinci tık sıfırlar. 3sn sonra kendiliğinden geri döner.
  const [resetArmed, setResetArmed] = useState(false);
  useEffect(() => {
    if (!resetArmed) return;
    const timer = setTimeout(() => setResetArmed(false), 3000);
    return () => clearTimeout(timer);
  }, [resetArmed]);

  // Modal her açılışta YALNIZ BİR KEZ reset (open=true geçişinde).
  // splitData dependency'si KALDIRILDI — server-side allocations refetch olduğunda
  // (örn 'Bu kişiden ödemeyi al' commit sonrası) draft state'i override etmesin.
  // Manuel "Bölmeyi Sıfırla" butonu da kullanıcı eylemi olarak çalışsın.
  useEffect(() => {
    if (!open) return;
    setResetArmed(false);
    // The last answer may have been lost together with the refresh after it: an old
    // screen would offer items that are already paid.
    void splitStateQuery.refetch();
    const maxPayerNo = (splitStateQuery.data?.allocations ?? [])
      .map((a) => a.payer_no ?? 0)
      .reduce((m, n) => Math.max(m, n), 0);
    dispatch({ type: 'RESET', nextNo: maxPayerNo + 1 });
  }, [open]); // intentional: yalnızca modal açılış geçişinde reset

  const items = splitData?.items ?? [];
  const allocations = splitData?.allocations ?? [];
  const totals = splitData?.totals ?? {
    order_total_cents: 0,
    paid_total_cents: 0,
    remaining_total_cents: 0,
    has_unallocated_payments: false,
  };

  const itemMap = useMemo(
    () => new Map(items.map((it) => [it.id, it])),
    [items],
  );

  // Kalan qty per item — server remaining_quantity'den draft düş
  const draftQtyByItem = useMemo(() => {
    const m = new Map<string, number>();
    for (const p of state.payers) {
      for (const [itemId, qty] of Object.entries(p.items)) {
        m.set(itemId, (m.get(itemId) ?? 0) + qty);
      }
    }
    return m;
  }, [state.payers]);

  const draftTotalCents = payerShare(
    state.payers.reduce((sum, p) => sum + grossOf(p, itemMap), 0),
    splitData,
  );

  const activePayer =
    state.payers.find((p) => p.id === state.activePayerId) ?? state.payers[0]!;

  /**
   * Audit N-02 — one key per payment attempt: a retry after a lost response
   * re-sends the SAME key, so the server cannot take the payment twice. Any
   * change to what is being paid starts a new attempt.
   *
   * Kept per signature: a payment taken from somebody else in between must not lose
   * the key of the first person.
   */
  const [attempts, setAttempts] = useState<ReadonlyMap<string, PaymentAttempt>>(new Map());
  const forgetAttempt = (signature: string): void =>
    setAttempts((all) => new Map([...all].filter(([s]) => s !== signature)));
  const attemptOf = (payer: Payer): PaymentAttempt | undefined => {
    const attempt = attempts.get(attemptSignature(orderId, payer));
    // Written and then taken back: replaying its key would only report the voided
    // payment as paid (ADR-033), so the next collection is a new one.
    return attempt !== undefined &&
      voidedPayments.some((p) => p.idempotency_key === attempt.key)
      ? undefined
      : attempt;
  };
  /** What this person pays: the frozen amount while an attempt is open. */
  const amountOf = (payer: Payer): number =>
    attemptOf(payer)?.amountCents ?? payerShare(grossOf(payer, itemMap), splitData);
  const activePayerTotal = amountOf(activePayer);

  // Cash received & change calc (v3 paritesi)
  const cashReceivedCents = useMemo(() => {
    // boşsa = total (varsayılan)
    return amountInputToCents(activePayer.cashReceivedInput) ?? activePayerTotal;
  }, [activePayer.cashReceivedInput, activePayerTotal]);

  const changeCents =
    activePayer.paymentType === 'cash'
      ? Math.max(0, cashReceivedCents - activePayerTotal)
      : 0;

  const createPayment = useCreatePayment();
  const committingRef = useRef(false);

  const handleCommitPayer = async () => {
    // One collection at a time: a second one started while the first is still
    // in flight would share (and clear) the same busy state and attempt key.
    if (committingRef.current) return;
    if (orderId === null || activePayerTotal <= 0) return;
    if (
      activePayer.paymentType === 'cash' &&
      cashReceivedCents < activePayerTotal
    ) {
      toast.error(t('payment.split.cashReceivedTooLow'));
      return;
    }
    const allocations = Object.entries(activePayer.items)
      .filter(([, qty]) => qty > 0)
      .map(([orderItemId, quantity]) => ({ orderItemId, quantity }));
    if (allocations.length === 0) {
      toast.error(t('payment.split.noItemsForPayer'));
      return;
    }
    // S105 — bu kişinin tutarı KALANI aşamaz. Sunucu artık fazla tahsilatı
    // reddediyor (PAYMENT_EXCEEDS_TOTAL); kasiyer ham 400 görmesin diye burada
    // Türkçe açıklamayla önden durdurulur. Aşım tipik olarak şöyle oluşuyordu:
    // adisyona dağıtılmamış (scope='full') bir kısmi ödeme alınmış olur, split
    // ekranı kalemleri hâlâ "ödenmemiş" gösterir, kasiyer hepsini dağıtır.
    // An unchanged retry skips this check: the lost attempt may already be in
    // `remaining`, and the server then answers with the recorded payment.
    const signature = attemptSignature(orderId, activePayer);
    const openAttempt = attemptOf(activePayer);
    const isRetry = openAttempt !== undefined;
    const remainingNow = splitData?.totals.remaining_total_cents ?? 0;
    if (!isRetry && activePayerTotal > remainingNow) {
      toast.error(
        t('payment.split.exceedsRemaining', {
          remaining: formatMoney(remainingNow),
        }),
      );
      return;
    }

    const maxPayerNo = (splitData?.allocations ?? [])
      .map((a) => a.payer_no ?? 0)
      .reduce((m, n) => Math.max(m, n), 0);

    const current: PaymentAttempt = openAttempt ?? {
      key: crypto.randomUUID(),
      amountCents: activePayerTotal,
    };
    setAttempts((all) => new Map(all).set(signature, current));

    committingRef.current = true;
    setProcessingPayerId(activePayer.id);
    try {
      const result = await createPayment.mutateAsync({
        orderId,
        paymentType: activePayer.paymentType,
        paymentScope: 'item',
        amountCents: current.amountCents,
        idempotencyKey: current.key,
        operation: 'pay',
        itemAllocations: allocations,
        ...(activePayer.paymentType === 'cash'
          ? { cashReceivedCents }
          : {}),
        payerNo: activePayer.no,
        payerLabel: t('payment.split.payerLabel', { no: activePayer.no }),
      });
      toast.success(
        result.replay
          ? t('payment.replayDetected')
          : t('payment.split.payerCommitted', {
              label: t('payment.split.payerLabel', { no: activePayer.no }),
            }),
      );
      forgetAttempt(signature);
      onPayerCommitted?.();
      void splitStateQuery.refetch();
      dispatch({
        type: 'COMMIT_PAYER',
        payerId: activePayer.id,
        nextNo: Math.max(activePayer.no + 1, maxPayerNo + 2),
      });
    } catch (err) {
      const code = isAxiosError(err)
        ? (err.response?.data as { error?: { code?: string } } | undefined)
            ?.error?.code
        : null;
      if (code && REFUSED_FOR_GOOD.has(code)) forgetAttempt(signature);
      const localized = code
        ? t(`payment.errors.${code}`, { defaultValue: '' })
        : '';
      toast.error(
        localized !== ''
          ? localized
          : isAxiosError(err) && err.response === undefined
            ? t('payment.split.noResponse')
            : t('payment.split.commitError'),
      );
      // The payment may have been written although the response was lost.
      void splitStateQuery.refetch();
    } finally {
      committingRef.current = false;
      setProcessingPayerId(null);
    }
  };

  const isProcessing = processingPayerId !== null;
  const remainingTotal = totals.remaining_total_cents;
  // Exact kuruş: the server closes only on paid === total, so 1–2 kuruş left
  // is still a debt the cashier must be able to collect.
  const remainingTooLow = remainingTotal <= 0;
  // F4 — fazla tahsilat görünürlüğü: `remaining_total_cents` 0'a clamp'lendiği
  // için fazla ödeme (paid > order total, ör. tahsilat sonrası kalem iptali)
  // "Kalan 0" olarak gizlenir. Ham totals'tan türetip AÇIKÇA uyarırız.
  const overpaidCents = Math.max(
    0,
    totals.paid_total_cents - totals.order_total_cents,
  );

  return (
    <Dialog open={open} onOpenChange={(v) => !isProcessing && onOpenChange(v)}>
      <DialogContent
        overlayClassName="!bg-[rgba(17,35,63,0.18)]"
        className="flex flex-col gap-0 overflow-hidden p-0"
        showCloseButton={false}
        style={{
          // v3 paritesi (SplitPaymentModal.jsx:496-497) — birebir ölçü
          width: 'min(1180px, 96vw)',
          maxWidth: 'min(1180px, 96vw)',
          height: 'min(820px, 94vh)',
          maxHeight: 'min(820px, 94vh)',
        }}
      >
        {/* Header (v3 modal-header; kendi X'i var, DialogContent'in otomatik X'i showCloseButton={false} ile kapatıldı) */}
        <div className="flex items-start justify-between border-b px-5 py-4" style={{ borderColor: 'var(--v3-border-subtle)' }}>
          <div>
            <h2 className="text-[18px] font-extrabold" style={{ color: 'var(--v3-text-primary)' }}>
              {t('payment.split.title')}
            </h2>
            <div className="mt-1 text-[12px]" style={{ color: 'var(--v3-text-muted)' }}>
              {t('payment.split.subtitle', { code: tableCode })}
            </div>
          </div>
          <button
            type="button"
            onClick={() => onOpenChange(false)}
            disabled={isProcessing}
            className="inline-flex h-8 w-8 items-center justify-center rounded-md hover:bg-stone-100 disabled:opacity-50"
            aria-label={t('payment.split.close')}
          >
            <X size={16} />
          </button>
        </div>

        {/* 4-sayaç bar (v3 split-payment-summary) — her sayaç ayrı kart içinde */}
        <div
          className="grid grid-cols-4 gap-3 border-b px-5 py-4"
          style={{
            background: 'var(--v3-bg-app, #F4F7FB)',
            borderColor: 'var(--v3-border-subtle)',
          }}
        >
          <CounterCell
            label={t('payment.summary.orderTotal')}
            value={formatMoney(totals.order_total_cents)}
          />
          <CounterCell
            label={t('payment.summary.paid')}
            value={formatMoney(totals.paid_total_cents)}
            color="success"
          />
          <CounterCell
            label={t('payment.split.remaining')}
            value={formatMoney(remainingTotal)}
            color={remainingTooLow ? 'success' : 'warning'}
          />
          <CounterCell
            label={t('payment.split.draft')}
            value={formatMoney(draftTotalCents)}
            color="purple"
          />
        </div>

        {/* ADR-064 — kalemler liste fiyatıyla görünür; kişi tutarının neden daha
            az olduğu burada söylenir. */}
        {(splitData?.order.discount_cents ?? 0) > 0 && (
          <div
            className="border-b px-5 py-2 text-[12px]"
            style={{
              color: 'var(--v3-text-secondary)',
              borderColor: 'var(--v3-border-subtle)',
            }}
          >
            {t('payment.split.discountHint', {
              amount: formatMoney(splitData!.order.discount_cents),
            })}
          </div>
        )}

        {/* has_unallocated_payments uyarı banner */}
        {totals.has_unallocated_payments && (
          <div
            className="border-b px-5 py-2 text-[12px]"
            style={{
              background: 'var(--v3-warning-soft, rgba(212, 136, 6, 0.14))',
              color: 'var(--v3-warning, #D48806)',
              borderColor: 'var(--v3-border-subtle)',
            }}
          >
            {t('payment.split.unallocatedWarning')}
          </div>
        )}

        {/* F4 — fazla tahsilat uyarı banner (kalan 0'a clamp'lendiği için gizli);
            iade borcu → kırmızı (unallocated'ın amber "bilgi"sinden ayrışsın). */}
        {overpaidCents > 0 && (
          <div
            className="border-b px-5 py-2 text-[12px] font-semibold"
            style={{
              background: 'var(--v3-danger-soft, rgba(214, 69, 69, 0.12))',
              color: 'var(--v3-danger, #D64545)',
              borderColor: 'var(--v3-border-subtle)',
            }}
          >
            {t('payment.overpaidWarning', { amount: formatMoney(overpaidCents) })}
          </div>
        )}

        {/* Body 2-pane */}
        <div className="grid flex-1 grid-cols-2 gap-0 overflow-hidden">
          {/* Sol — Kalan ürünler */}
          <section
            className="flex flex-col overflow-hidden border-r"
            style={{ borderColor: 'var(--v3-border-subtle)' }}
          >
            <div
              className="flex items-center justify-between border-b px-4 py-3"
              style={{ borderColor: 'var(--v3-border-subtle)' }}
            >
              <span className="text-[12px] font-bold" style={{ color: 'var(--v3-text-primary)' }}>
                {t('payment.split.remainingItemsTitle')}
              </span>
              <span className="text-[12px]" style={{ color: 'var(--v3-text-muted)' }}>
                {t('payment.split.addToPayer', {
                  label: t('payment.split.payerLabel', { no: activePayer.no }),
                })}
              </span>
            </div>
            <div className="flex flex-1 flex-col gap-2 overflow-y-auto p-4">
              {items.map((it) => (
                <RemainingItemRow
                  key={it.id}
                  item={it}
                  draft={draftQtyByItem.get(it.id) ?? 0}
                  remainingTooLow={remainingTooLow}
                  onAdd={() =>
                    dispatch({
                      type: 'ADD_ITEM',
                      payerId: activePayer.id,
                      orderItemId: it.id,
                    })
                  }
                  disabled={isProcessing}
                />
              ))}
              {/* S106 canlı denetim bulgusu — `items` backend'in HAM listesi
                  (remaining=0 satırlar da dahil, satır 264); bu yüzden
                  `items.length===0` fiilen HİÇBİR ZAMAN gerçekleşmiyordu ve
                  "tüm ürünler dağıtıldı" mesajı hiç görünmüyordu. Doğru koşul:
                  hiçbir kalemde ALINABİLİR miktar kalmadı mı (satır render'ı
                  DEĞİŞMEDİ — dağıtılmış kalemler yine görünür/disabled kalır,
                  yalnız banner'ın tetikleme koşulu düzeltildi). */}
              {items.length > 0 &&
                items.every((it) => it.remaining_quantity <= 0) && (
                <div
                  className="m-3 rounded-md border border-dashed p-6 text-center text-sm"
                  style={{
                    borderColor: 'var(--v3-border-subtle)',
                    color: 'var(--v3-text-muted)',
                  }}
                >
                  {t('payment.split.allDistributed')}
                </div>
              )}
            </div>
          </section>

          {/* Sağ — Payer paneli */}
          <section className="flex flex-col overflow-hidden">
            {/* Toolbar */}
            <div
              className="flex items-center gap-2 border-b px-4 py-2"
              style={{ borderColor: 'var(--v3-border-subtle)' }}
            >
              <button
                type="button"
                onClick={() => {
                  setResetArmed(false);
                  dispatch({ type: 'UNDO' });
                }}
                disabled={state.history.length === 0 || isProcessing}
                className="inline-flex h-10 items-center gap-2 rounded-lg border bg-transparent px-4 text-[13px] font-semibold disabled:opacity-50 hover:bg-[var(--v3-surface-2,#F1F5FB)]"
                style={{ borderColor: 'var(--v3-border-subtle)', color: 'var(--v3-text-secondary)' }}
              >
                <Undo2 size={13} />
                {t('payment.split.undo')}
              </button>
              <button
                type="button"
                onClick={() => {
                  // HCI-1: ilk tık yalnız "silahlar" (onay ister), ikinci tık siler.
                  if (!resetArmed) {
                    setResetArmed(true);
                    return;
                  }
                  // ADR-014 §11 — manuel reset: server allocations'taki en yüksek
                  // payer_no + 1 ile yeni Kişi N olarak başla (v3 paritesi).
                  const maxPayerNo = allocations
                    .map((a) => a.payer_no ?? 0)
                    .reduce((m, n) => Math.max(m, n), 0);
                  dispatch({ type: 'RESET', nextNo: maxPayerNo + 1 });
                  setResetArmed(false);
                }}
                disabled={isProcessing}
                aria-pressed={resetArmed}
                className="inline-flex h-10 items-center gap-2 rounded-lg border bg-transparent px-4 text-[13px] font-semibold disabled:opacity-50 hover:bg-[var(--v3-surface-2,#F1F5FB)]"
                style={
                  resetArmed
                    ? { borderColor: 'var(--v3-danger, #DC2626)', color: 'var(--v3-danger, #DC2626)' }
                    : { borderColor: 'var(--v3-border-subtle)', color: 'var(--v3-text-secondary)' }
                }
              >
                <RotateCcw size={13} />
                {resetArmed
                  ? t('payment.split.resetConfirm')
                  : t('payment.split.reset')}
              </button>
              <button
                type="button"
                onClick={() => {
                  setResetArmed(false);
                  dispatch({ type: 'ADD_PAYER' });
                }}
                disabled={isProcessing}
                className="ml-auto inline-flex h-10 items-center gap-2 rounded-lg px-4 text-[13px] font-semibold text-white disabled:opacity-50"
                style={{ background: 'var(--v3-accent, #6C63FF)' }}
              >
                <UserPlus size={14} />
                {t('payment.split.addPayer')}
              </button>
            </div>

            <div className="flex-1 overflow-y-auto px-4 py-3">
              {/* Mevcut allocations (paid groups) */}
              {allocations.length > 0 && (
                <div className="mb-4 flex flex-col gap-2">
                  {allocations.map((g) => (
                    <PaidGroup
                      key={g.payment_id}
                      group={g}
                      itemMap={itemMap}
                      onVoid={
                        canVoid && !isProcessing
                          ? () => setVoidPaymentId(g.payment_id)
                          : undefined
                      }
                    />
                  ))}
                </div>
              )}

              {/* Geri alınmış ödemeler — üstü çizili, silinmez (ADR-033 K7) */}
              {voidedPayments.length > 0 && (
                <div className="mb-4 flex flex-col gap-2">
                  {voidedPayments.map((p) => (
                    <VoidedPaymentCard key={p.id} payment={p} />
                  ))}
                </div>
              )}

              {/* Draft payerlar */}
              <div className="flex flex-col gap-2">
                {state.payers.map((payer) => (
                  <DraftPayerCard
                    key={payer.id}
                    payer={payer}
                    grossCents={grossOf(payer, itemMap)}
                    amountCents={amountOf(payer)}
                    isActive={payer.id === activePayer.id}
                    canRemove={state.payers.length > 1}
                    isProcessing={processingPayerId === payer.id}
                    itemMap={itemMap}
                    cashReceivedCents={
                      payer.id === activePayer.id ? cashReceivedCents : null
                    }
                    changeCents={
                      payer.id === activePayer.id ? changeCents : 0
                    }
                    onSelect={() =>
                      dispatch({ type: 'SET_ACTIVE', payerId: payer.id })
                    }
                    onRemove={() =>
                      dispatch({ type: 'REMOVE_PAYER', payerId: payer.id })
                    }
                    onRemoveItem={(orderItemId) =>
                      dispatch({
                        type: 'REMOVE_ITEM',
                        payerId: payer.id,
                        orderItemId,
                      })
                    }
                    onSetType={(pt) =>
                      dispatch({
                        type: 'SET_PAYMENT_TYPE',
                        payerId: payer.id,
                        paymentType: pt,
                      })
                    }
                    onSetCash={(v) =>
                      dispatch({
                        type: 'SET_CASH_RECEIVED',
                        payerId: payer.id,
                        value: v,
                      })
                    }
                    onCommit={() => void handleCommitPayer()}
                  />
                ))}
              </div>
            </div>
          </section>
        </div>

        {/* Tüm ödemeler alındığında (kalan ₺0) — masa detay ekranına dönüş
            (2026-07-30 kullanıcı isteği). Masayı KAPATMAZ; yalnız navigasyon.
            hci-reviewer bulgusu: mor+Check+"Kaydet" bu ekranda ödeme-alan/
            kapatan butonlarla (aynı renk+ikon) karışıyordu — rush-hour
            yanlış-tıklama riski. Nötr/ikincil stil + ArrowLeft + navigasyona
            özgü metin ile ayrıştırıldı (Check YALNIZ tahsilat anlamına gelir
            bu modalde — "Bu kişiden ödemeyi al"). */}
        {remainingTooLow && (
          <div
            className="flex items-center justify-end gap-3 border-t px-5 py-4"
            style={{ borderColor: 'var(--v3-border-subtle)' }}
          >
            <button
              type="button"
              onClick={() => {
                onOpenChange(false);
                onAllPaidDone?.();
              }}
              className="inline-flex h-11 items-center gap-2 rounded-md border bg-white px-6 text-[14px] font-bold"
              style={{
                borderColor: 'var(--v3-border-subtle)',
                color: 'var(--v3-text-primary)',
              }}
            >
              <ArrowLeft size={16} />
              {t('payment.split.backToOrder')}
            </button>
          </div>
        )}

        {/* ADR-033 K7b — ödeme geri alma onayı (iç-içe modal pattern'i,
            DetailedPaymentModal→SplitPaymentModal paritesi) */}
        <VoidPaymentDialog
          orderId={voidPaymentId !== null ? orderId : null}
          paymentId={voidPaymentId}
          tableCode={tableCode}
          onOpenChange={(v) => {
            if (!v) setVoidPaymentId(null);
          }}
        />
      </DialogContent>
    </Dialog>
  );
}

function CounterCell({
  label,
  value,
  color = 'neutral',
}: {
  label: string;
  value: string;
  color?: 'neutral' | 'success' | 'warning' | 'purple';
}) {
  const valueColor =
    color === 'success'
      ? 'var(--v3-success, #1F9D68)'
      : color === 'warning'
        ? 'var(--v3-warning, #D48806)'
        : color === 'purple'
          ? 'var(--v3-purple, #7C5CFA)'
          : 'var(--v3-text-primary)';
  // v3 paritesi — split-payment-summary > div: 1px border, padding 10px 12px
  return (
    <div
      className="flex flex-col rounded-lg"
      style={{
        background: '#fff',
        border: '1px solid var(--v3-border-subtle)',
        padding: '10px 12px',
      }}
    >
      <span
        className="block text-[12px] font-bold uppercase"
        style={{ color: 'var(--v3-text-muted)' }}
      >
        {label}
      </span>
      <strong
        className="mt-1 block text-[20px] tabular-nums"
        style={{ color: valueColor, lineHeight: 1.1 }}
      >
        {value}
      </strong>
    </div>
  );
}

function RemainingItemRow({
  item,
  draft,
  remainingTooLow,
  onAdd,
  disabled,
}: {
  item: SplitStateItem;
  draft: number;
  remainingTooLow: boolean;
  onAdd: () => void;
  disabled: boolean;
}) {
  const { t } = useTranslation();
  const available = Math.max(0, item.remaining_quantity - draft);
  const isDisabled = disabled || available <= 0 || remainingTooLow;
  return (
    <div
      className="grid items-center gap-2.5 rounded-lg p-3"
      style={{
        background: '#fff',
        border: '1px solid var(--v3-border-subtle)',
        opacity: isDisabled ? 0.55 : 1,
        minHeight: 72,
        gridTemplateColumns: 'minmax(0, 1fr) auto auto',
      }}
    >
      {/* Sol kolon (split-item-main) — ad + meta */}
      <div className="min-w-0">
        <div
          className="truncate text-[15px] uppercase"
          style={{
            color: 'var(--v3-text-primary)',
            fontWeight: 850,
            lineHeight: 1.25,
          }}
        >
          {item.total_quantity}× {itemLabel(item.product_name, item.variant_name_snapshot)}
        </div>
        <div
          className="mt-1 text-[12px] font-bold"
          style={{ color: 'var(--v3-text-muted)' }}
        >
          {t('payment.split.remainingCount', { count: available })}
        </div>
      </div>
      {/* Orta kolon (split-item-price) — unit + line_total */}
      <div className="text-right" style={{ minWidth: 112 }}>
        <div
          className="text-[14px] tabular-nums"
          style={{ color: 'var(--v3-text-primary)', fontWeight: 850 }}
        >
          {formatMoney(item.unit_price_cents)}
        </div>
        <div
          className="mt-1 text-[12px] font-bold tabular-nums"
          style={{ color: 'var(--v3-text-muted)' }}
        >
          {formatMoney(available * item.unit_price_cents)}
        </div>
      </div>
      <button
        type="button"
        onClick={onAdd}
        disabled={isDisabled}
        aria-label={t('payment.split.addOne')}
        className="inline-flex h-11 w-11 items-center justify-center rounded-lg text-white disabled:opacity-50"
        style={{ background: 'var(--v3-accent, #6C63FF)' }}
      >
        <Plus size={16} />
      </button>
    </div>
  );
}

function PaidGroup({
  group,
  itemMap,
  onVoid,
}: {
  group: SplitStateAllocation;
  itemMap: Map<string, SplitStateItem>;
  /** undefined = yetki yok / işlem sürüyor → buton render edilmez (ADR-033 K6). */
  onVoid?: (() => void) | undefined;
}) {
  const { t } = useTranslation();
  // ADR-014 §11 Karar 11.8 — v3 .split-payer-card.is-paid paritesi:
  // bg success-muted + border success + "Ödendi · ₺X" badge
  return (
    <div
      className="rounded-lg p-3"
      style={{
        background: 'var(--v3-success-soft, rgba(31, 157, 104, 0.12))',
        border: '1.5px solid var(--v3-success, #1F9D68)',
        cursor: 'default',
      }}
    >
      <div className="mb-2 flex items-center justify-between gap-2.5">
        <strong
          className="text-[13px] font-extrabold"
          style={{ color: 'var(--v3-text-primary)' }}
        >
          {group.payer_label ?? t('payment.split.payerLabel', { no: group.payer_no ?? '' })}
        </strong>
        <span className="flex items-center gap-2">
          <span
            className="text-[12px] font-extrabold tabular-nums"
            style={{ color: 'var(--v3-success, #1F9D68)' }}
          >
            {t('payment.split.paidAmount', { amount: formatMoney(group.amount_cents) })}
          </span>
          {/* hci/turkish-ux bulgusu: toolbar draft-undo da "Geri Al" (Undo2) —
              finansal void tetikleyicisi ikon+metinle ayrışır (Ban + uzun ad) */}
          {onVoid !== undefined && (
            <button
              type="button"
              onClick={onVoid}
              className="inline-flex h-9 items-center gap-1 rounded-md border bg-white px-2.5 text-[12px] font-semibold"
              style={{
                borderColor: 'var(--v3-border-subtle)',
                color: 'var(--v3-danger, #D64545)',
              }}
            >
              <Ban size={12} />
              {t('payment.void.actionLong')}
            </button>
          )}
        </span>
      </div>
      <div className="flex flex-col gap-0.5">
        {group.items.map((it) => {
          const oi = itemMap.get(it.order_item_id);
          return (
            <div
              key={it.order_item_id}
              className="flex items-center justify-between text-[12px]"
              style={{ color: 'var(--v3-text-primary)' }}
            >
              <span>
                {oi === undefined
                  ? '—'
                  : itemLabel(oi.product_name, oi.variant_name_snapshot)}{' '}
                × {it.quantity}
              </span>
              <strong className="tabular-nums">
                {formatMoney(it.line_total_cents)}
              </strong>
            </div>
          );
        })}
        <DiscountShareRow
          cents={
            group.items.reduce((sum, it) => sum + it.line_total_cents, 0) - group.amount_cents
          }
        />
      </div>
    </div>
  );
}

/**
 * Geri alınmış ödeme kartı — ADR-033 K7: voided satır silinmez, üstü çizili
 * gösterilir. Kaynak GET /payments (split-state voided'ı aritmetikten düşer,
 * satırı döndürmez).
 */
function VoidedPaymentCard({ payment }: { payment: ApiPayment }) {
  const { t } = useTranslation();
  return (
    <div
      className="rounded-lg p-3"
      style={{
        background: 'var(--v3-surface-2, #F1F5FB)',
        border: '1px dashed var(--v3-border-subtle)',
      }}
    >
      <div className="flex items-center justify-between gap-2.5">
        <span
          className="truncate text-[13px] font-bold line-through"
          style={{ color: 'var(--v3-text-muted)' }}
        >
          {payment.payer_label !== null && payment.payer_label !== ''
            ? `${payment.payer_label} · `
            : ''}
          {t(`dashboard.paymentType.${payment.payment_type}`)}
        </span>
        <span className="flex shrink-0 items-center gap-2">
          <span
            className="text-[12px] font-extrabold tabular-nums line-through"
            style={{ color: 'var(--v3-text-muted)' }}
          >
            {formatMoney(payment.amount_cents)}
          </span>
          <span
            className="rounded px-1.5 py-0.5 text-[11px] font-bold"
            style={{
              background: '#fff',
              color: 'var(--v3-text-muted)',
              border: '1px solid var(--v3-border-subtle)',
            }}
          >
            {t('payment.void.dialog.voidedTag')}
            {payment.void_reason_code !== null
              ? ` · ${t(`payment.void.reason.${payment.void_reason_code}`)}`
              : ''}
          </span>
        </span>
      </div>
    </div>
  );
}

/** ADR-064 K4 — why the amount is below the sum of the items above it. */
function DiscountShareRow({ cents }: { cents: number }) {
  const { t } = useTranslation();
  if (cents <= 0) return null;
  return (
    <div
      className="flex items-center justify-between text-[12px]"
      style={{ color: 'var(--v3-text-secondary)' }}
    >
      <span>{t('payment.split.discountShare')}</span>
      <span className="tabular-nums">{formatMoney(-cents)}</span>
    </div>
  );
}

function DraftPayerCard({
  payer,
  grossCents,
  amountCents,
  isActive,
  canRemove,
  isProcessing,
  itemMap,
  cashReceivedCents,
  changeCents,
  onSelect,
  onRemove,
  onRemoveItem,
  onSetType,
  onSetCash,
  onCommit,
}: {
  payer: Payer;
  /** List price of this person's items. */
  grossCents: number;
  /** What this person pays. */
  amountCents: number;
  isActive: boolean;
  canRemove: boolean;
  isProcessing: boolean;
  itemMap: Map<string, SplitStateItem>;
  cashReceivedCents: number | null;
  changeCents: number;
  onSelect: () => void;
  onRemove: () => void;
  onRemoveItem: (orderItemId: string) => void;
  onSetType: (pt: PaymentType) => void;
  onSetCash: (v: string) => void;
  onCommit: () => void;
}) {
  const { t } = useTranslation();

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onSelect}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onSelect();
        }
      }}
      className="cursor-pointer rounded-lg p-3"
      style={{
        background: '#fff',
        border: `1px solid ${isActive ? 'var(--v3-accent, #6C63FF)' : 'var(--v3-border-subtle)'}`,
        boxShadow: isActive ? 'inset 0 0 0 1px var(--v3-accent, #6C63FF)' : 'none',
      }}
    >
      <div className="mb-2.5 flex items-center justify-between gap-2.5">
        {/* v3 .split-payer-label: button-chip (40 min-h, 160 min-w, surface-2 bg, border) */}
        <span
          className="inline-flex items-center rounded-lg"
          style={{
            minHeight: 40,
            minWidth: 160,
            border: '1px solid var(--v3-border-subtle)',
            background: 'var(--v3-surface-2, #F1F5FB)',
            padding: '0 14px',
            fontSize: 14,
            fontWeight: 850,
            color: 'var(--v3-text-primary)',
          }}
        >
          {t('payment.split.payerLabel', { no: payer.no })}
        </span>
        <div className="flex items-center gap-2">
          <span
            className="text-[13px] tabular-nums"
            style={{
              color: 'var(--v3-text-secondary)',
              fontWeight: 800,
              whiteSpace: 'nowrap',
            }}
          >
            {formatMoney(amountCents)}
          </span>
          {canRemove && (
            <span
              role="button"
              tabIndex={0}
              onClick={(e) => {
                e.stopPropagation();
                onRemove();
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.stopPropagation();
                  onRemove();
                }
              }}
              aria-label={t('payment.split.removePayer')}
              className="inline-flex cursor-pointer items-center justify-center rounded-lg"
              style={{
                // HCI-3 (DD triyajı A) — Fitts: 44px dokunma hedefi (ıslak/hızlı
                // parmakla yanlış payer silme → yanlış tahsilat riskini azaltır).
                width: 44,
                height: 44,
                border: '1px solid var(--v3-border-subtle)',
                background: 'transparent',
                color: 'var(--v3-danger, #D64545)',
              }}
            >
              <X size={18} />
            </span>
          )}
        </div>
      </div>

      {/* Allocated items */}
      {Object.keys(payer.items).length === 0 ? (
        <div
          className="rounded-lg border border-dashed text-center"
          style={{
            borderColor: 'var(--v3-border-subtle)',
            color: 'var(--v3-text-muted)',
            padding: 12,
            fontSize: 13,
            fontWeight: 700,
          }}
        >
          {t('payment.split.emptyPayer')}
        </div>
      ) : (
        <div className="mb-2.5 flex flex-col" style={{ gap: 6 }}>
          {Object.entries(payer.items).map(([itemId, qty]) => {
            const oi = itemMap.get(itemId);
            if (oi === undefined || qty <= 0) return null;
            return (
              <div
                key={itemId}
                className="flex items-center justify-between rounded-lg"
                style={{
                  background: 'var(--v3-surface-2, #F1F5FB)',
                  minHeight: 34,
                  padding: '7px 9px',
                  fontSize: 13,
                  gap: 10,
                }}
              >
                <span style={{ color: 'var(--v3-text-primary)' }}>
                  {qty}× {itemLabel(oi.product_name, oi.variant_name_snapshot)}
                </span>
                <div className="flex items-center" style={{ gap: 8 }}>
                  <span className="tabular-nums" style={{ color: 'var(--v3-text-secondary)' }}>
                    {formatMoney(oi.unit_price_cents * qty)}
                  </span>
                  {isActive && (
                    <span
                      role="button"
                      tabIndex={0}
                      onClick={(e) => {
                        e.stopPropagation();
                        onRemoveItem(itemId);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.stopPropagation();
                          onRemoveItem(itemId);
                        }
                      }}
                      className="inline-flex cursor-pointer items-center justify-center rounded-lg"
                      style={{
                        // HCI-3 (DD triyajı A) — Fitts: 44px dokunma hedefi
                        // (yanlış kalem çıkarma → yanlış tahsilat riskini azaltır).
                        width: 44,
                        height: 44,
                        border: '1px solid var(--v3-border-subtle)',
                        background: 'transparent',
                        color: 'var(--v3-danger, #D64545)',
                      }}
                      aria-label={t('payment.split.removeOne')}
                    >
                      <X size={16} />
                    </span>
                  )}
                </div>
              </div>
            );
          })}
          <DiscountShareRow cents={grossCents - amountCents} />
        </div>
      )}

      {isActive && (
        <div className="flex flex-col gap-2">
          {/* Nakit/Kart 2-buton */}
          <div className="grid grid-cols-2 gap-2">
            <span
              role="button"
              tabIndex={0}
              onClick={(e) => {
                e.stopPropagation();
                onSetType('cash');
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.stopPropagation();
                  onSetType('cash');
                }
              }}
              className="inline-flex h-9 cursor-pointer items-center justify-center gap-1.5 rounded-md text-[12px] font-bold"
              style={{
                background:
                  payer.paymentType === 'cash' ? 'var(--v3-purple, #7C5CFA)' : '#fff',
                color: payer.paymentType === 'cash' ? '#fff' : 'var(--v3-text-primary)',
                border:
                  payer.paymentType === 'cash'
                    ? 'none'
                    : '1px solid var(--v3-border-subtle)',
              }}
            >
              <Banknote size={14} /> {t('payment.type.cash')}
            </span>
            <span
              role="button"
              tabIndex={0}
              onClick={(e) => {
                e.stopPropagation();
                onSetType('card');
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.stopPropagation();
                  onSetType('card');
                }
              }}
              className="inline-flex h-9 cursor-pointer items-center justify-center gap-1.5 rounded-md text-[12px] font-bold"
              style={{
                background:
                  payer.paymentType === 'card' ? 'var(--v3-purple, #7C5CFA)' : '#fff',
                color: payer.paymentType === 'card' ? '#fff' : 'var(--v3-text-primary)',
                border:
                  payer.paymentType === 'card'
                    ? 'none'
                    : '1px solid var(--v3-border-subtle)',
              }}
            >
              <CreditCard size={14} /> {t('payment.type.card')}
            </span>
          </div>

          {/* Cash received + Tam buton + Para üstü (v3 paritesi) */}
          {payer.paymentType === 'cash' && amountCents > 0 && (
            <div
              className="flex flex-wrap items-center gap-2"
              onClick={(e) => e.stopPropagation()}
            >
              {/* HCI-4 (DD triyajı A) — 44px dokunma hedefi + inputMode=decimal
                  (küçük native input ıskalanıyordu). Ortak durum "Tam" butonuyla
                  sıfır-tuşla çözülür; elle giriş için hedef büyütüldü. */}
              <input
                type="text"
                inputMode="decimal"
                autoComplete="off"
                value={payer.cashReceivedInput}
                onChange={(e) => onSetCash(e.target.value)}
                placeholder={centsToAmountInput(amountCents)}
                className="h-11 w-32 rounded-md border px-3 text-base tabular-nums"
                style={{ borderColor: 'var(--v3-border-subtle)' }}
              />
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onSetCash(centsToAmountInput(amountCents));
                }}
                className="inline-flex h-11 items-center rounded-md border bg-white px-3 text-[13px] font-semibold"
                style={{ borderColor: 'var(--v3-border-subtle)' }}
              >
                {t('payment.split.fillFull')}
              </button>
              <span className="ml-auto text-[12px]" style={{ color: 'var(--v3-text-muted)' }}>
                {t('payment.split.changeLabel')}{' '}
                <strong style={{ color: 'var(--v3-text-primary)' }}>
                  {formatMoney(changeCents)}
                </strong>
              </span>
            </div>
          )}

          {/* Bu kişiden ödemeyi al */}
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onCommit();
            }}
            disabled={isProcessing || amountCents <= 0}
            className="inline-flex h-11 w-full items-center justify-center gap-2 rounded-md text-[13px] font-bold text-white disabled:cursor-not-allowed disabled:opacity-50"
            style={{ background: 'var(--v3-success, #1F9D68)' }}
          >
            {isProcessing ? (
              <Loader2 size={14} className="animate-spin" />
            ) : (
              <Check size={14} />
            )}
            {t('payment.split.commitPayer')}
          </button>
        </div>
      )}
    </div>
  );
}
