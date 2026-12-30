import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  useLocation,
  useNavigate,
  useParams,
  useSearchParams,
} from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { ClipboardList, CreditCard, Loader2, Save, Zap } from 'lucide-react';
import { isAxiosError } from 'axios';
import { toast } from 'sonner';
import { useQueryClient } from '@tanstack/react-query';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import { formatMoney, planTakeawaySave, type DiscountRule } from '@restoran-pos/shared-domain';
import { useSocketEvent } from '../../lib/socket';
import { CONFIRM_TOAST_MS } from '../../lib/toast-duration';
import { getErrorMessage } from '../../lib/error';
import { useMediaQuery } from '../../hooks/useMediaQuery';
import { useTables, useAreas } from '../tables/api';
import { tableDisplayNumber } from '../tables/utils/tableLabel';
import { readCallPhone } from '../caller-id/orderRoute';
import { useCustomer } from '../customers/api/customers';
import { useCategoriesAdmin } from '../admin/menu-categories/api';
import { useProductsAdmin, type ApiProduct } from '../admin/menu-products/api';
import { OrderScreenHeader } from './components/OrderScreenHeader';
import { AdisyonPanel } from './components/AdisyonPanel';
import { PlatformLockNotice } from './components/PlatformLockNotice';
import { ProductCatalog } from './components/ProductCatalog';
import { VoidItemConfirmDialog } from './components/VoidItemConfirmDialog';
import { LeaveStagedConfirmDialog } from './components/LeaveStagedConfirmDialog';
import { ItemDetailModal } from './components/ItemDetailModal';
import { MoveItemToTableModal } from './components/MoveItemToTableModal';
import { PrintTargetDialog } from './components/PrintTargetDialog';
import { useAuthStore } from '../../store/auth';
import { OrderProductDetailModal } from './components/OrderProductDetailModal';
import {
  CustomerPickerModal,
  type PickedCustomer,
} from './components/CustomerPickerModal';
import { PaymentMethodModal } from './components/PaymentMethodModal';
import { QuickPaymentModal } from '../payment/components/QuickPaymentModal';
import { DetailedPaymentModal } from '../payment/components/DetailedPaymentModal';
import { usePrintBill, useSplitState } from '../payment/api';
import { MoveTableModal } from '../tables/components/MoveTableModal';
import { MergeTableModal } from '../tables/components/MergeTableModal';
import { useOrderCart, type CartItem } from './useOrderCart';
import {
  isDefiniteRejection,
  linesChangedAfterSave,
  linesLeftAfterSave,
  resolveSaveAttempt,
  type SaveAttempt,
} from './saveAttempt';
import {
  useStagedItemEdits,
  mergeStagedItem,
} from './useStagedItemEdits';
import { adisyonTotals } from './orderTotals';
import {
  useAddOrderItems,
  useAssignCustomer,
  useCreateOrder,
  useSetOrderDiscount,
  useCreateTakeawayOrder,
  useOrderById,
  useUpdateOrderItem,
  useUpdateOrderNote,
  type ApiOrderItem,
  type OrderItemPatch,
} from './api';
import { OrderNoteModal } from './components/OrderNoteModal';
import { DiscountControls, DiscountDialog } from './components/DiscountDialog';
import { useStagedDiscount } from './useStagedDiscount';

/** What one save attempt left behind (ADR-013 Amd7 K4/K5). */
interface SaveOutcome {
  leftover: number;
  changed: number;
}
const NOTHING_LOST: SaveOutcome = { leftover: 0, changed: 0 };
const LOSS_TOAST_MS = 15_000;

/**
 * Masa Detay / Sipariş Alma — ADR-013 (Phase 2).
 *
 * 3-pane layout (ADR-013 §4):
 *   - Üst: OrderScreenHeader (sol sütun)
 *   - Orta sol: ProductCatalog (PR-2)
 *   - Sağ: AdisyonPanel (PR-3 pending + PR-4 persisted + Kaydet butonu)
 *
 * PR-4 (Kaydet) akışı (ADR-013 §1+§2):
 *   1. tables refetch → active_order_id: masada açık sipariş var mı (status='open')
 *   2. Pending varsa Kaydet butonu görünür
 *   3. Save akışı:
 *      - Açık sipariş varsa → POST /orders/:id/items (mevcut siparişe ekle)
 *      - Yoksa → POST /orders (yeni sipariş + items atomik)
 *   4. Snapshot server-side (productName, unitPriceCents, categoryNameSnapshot,
 *      createdByName) — UI değerleri yok sayılır.
 *   5. Success → cart.clear() + react-query invalidate (persisted listesi yenilenir).
 */
export default function OrderScreenPage() {
  const { tableId } = useParams<{ tableId: string }>();
  const [searchParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const { t } = useTranslation();

  // ADR-017 §Frontend: aynı ekran iki modda. tableId varsa dine_in,
  // yoksa search params'tan type=takeaway. Default safety dine_in.
  const orderType: 'dine_in' | 'takeaway' =
    tableId !== undefined
      ? 'dine_in'
      : searchParams.get('type') === 'takeaway'
        ? 'takeaway'
        : 'dine_in';
  const isTakeaway = orderType === 'takeaway';
  // ADR-013 Amd7 K4 — a takeaway was created while newer lines were added to
  // the cart (failed save → line added → retry). The screen continues as that
  // order's edit view so the leftover lines go to it via addItems with a new
  // key. Kept in state, NOT in the URL (router.tsx: a URL change remounts the
  // screen and would drop the cart).
  const [createdTakeawayOrderId, setCreatedTakeawayOrderId] = useState<
    string | null
  >(null);
  // ADR-017 + v3 paritesi (App.jsx:167): paket kartına tıklayınca
  // ?orderId=<uuid> ile mevcut siparişi düzenleme moduna açılır.
  // dine_in modunda göz ardı edilir.
  const takeawayEditOrderId = isTakeaway
    ? (searchParams.get('orderId') ?? createdTakeawayOrderId)
    : null;
  const isTakeawayEdit = isTakeaway && takeawayEditOrderId !== null;

  // Caller ID "Sipariş Aç" (ADR-016 §11) — yeni paket siparişte müşteri
  // ön-seçim/ön-doldurma: bilinen müşteri (customerId) çekilip ön-seçilir;
  // bilinmeyen arayan (phone) → müşteri seçici telefonla ön-dolu açılır.
  const callCustomerId =
    isTakeaway && !isTakeawayEdit ? searchParams.get('customerId') : null;
  const callPhone =
    isTakeaway && !isTakeawayEdit ? readCallPhone(location.state) : null;

  const queryClient = useQueryClient();
  const tablesQuery = useTables();
  const areasQuery = useAreas();
  const printBill = usePrintBill();

  const table = useMemo(
    () =>
      tableId === undefined
        ? null
        : tablesQuery.data?.find((tbl) => tbl.id === tableId) ?? null,
    [tablesQuery.data, tableId],
  );

  const areaName = useMemo(() => {
    if (!table?.area_id) return null;
    return areasQuery.data?.find((a) => a.id === table.area_id)?.name ?? null;
  }, [areasQuery.data, table?.area_id]);

  // ADR-009 Amendment 2026-06-30 Karar A: header + ödeme modali etiketi masa
  // board'u ile birebir aynı = kalıcı per-bölge display_no (i18n key). Bölgesiz
  // orphan → ham code. Pozisyonel ordinal drift'i giderildi.
  const tableLabel = useMemo(() => {
    if (table === null) return '';
    const n = tableDisplayNumber(table);
    return n !== null ? t('tables.tableLabel', { number: n }) : table.code;
  }, [table, t]);

  const [searchTerm, setSearchTerm] = useState('');
  // ADR-013 §10 — kategori sekmeleri. Default davranış: kategoriler
  // yüklendiğinde ilk gerçek kategori (sort_order ASC) seçilir; kullanıcı
  // "Tümü"ye veya başka kategoriye geçtikten sonra otomatik set yapılmaz.
  // (v3 paritesi — OrderScreen ilk kategoriyi pre-selected gösterir.)
  const [activeCategoryId, setActiveCategoryId] = useState<string | null>(null);
  const userPickedCategoryRef = useRef(false);

  const categoriesQuery = useCategoriesAdmin();
  useEffect(() => {
    if (userPickedCategoryRef.current) return;
    if (activeCategoryId !== null) return;
    const categories = categoriesQuery.data;
    if (categories === undefined || categories.length === 0) return;
    const sorted = [...categories].sort(
      (a, b) => a.sort_order - b.sort_order || a.name.localeCompare(b.name, 'tr'),
    );
    const first = sorted[0];
    if (first === undefined) return;
    setActiveCategoryId(first.id);
  }, [categoriesQuery.data, activeCategoryId]);

  const handleChangeCategory = (categoryId: string | null) => {
    userPickedCategoryRef.current = true;
    setActiveCategoryId(categoryId);
  };

  const cart = useOrderCart();
  // ADR-013 Amd4 K1 — KAYITLI kalem düzenlemelerinin bekleyen katmanı. Modal
  // "Kaydet" buraya yazar; sunucuya yalnız ana adisyon "Kaydet"i gönderir (K2).
  const stagedEdits = useStagedItemEdits();
  // Amd4 K8 — "kaydedilmemiş değişiklik var" tek yerden: yeni ürün VEYA kayıtlı
  // kalem düzenlemesi/silmesi. Kaydet butonu, ödeme kapısı ve Yazdır kilidi
  // bunu okur.
  const hasUnsavedItems = cart.isDirty || stagedEdits.isDirty;

  // Açık sipariş id'si — useTables baseQuery active_order_id projection'undan
  // gelir (storeDate filter'ı YOK; eski tarihli aktif sipariş de görünür).
  // Race koruma için handleSave öncesi tablesQuery.refetch() yapılır.
  //
  // dine_in: table.active_order_id
  // takeaway "yeni" akış: null (her POST yeni sipariş, ADR-017)
  // takeaway "düzenleme" akış: ?orderId search param (v3 paritesi)
  const persistedOrderId = isTakeaway
    ? takeawayEditOrderId
    : table?.active_order_id ?? null;
  const persistedQuery = useOrderById(persistedOrderId);
  const persistedItems = persistedQuery.data?.items ?? [];
  // ADR-067 Amd8 — an order of a delivery platform is only read here; the server refuses the rest.
  const platformChannel = persistedQuery.data?.order.channel ?? null;
  // ADR-064 Amd 1 — indirim de "Kaydet"i bekler (ürün düzenlemesiyle aynı düzen).
  const stagedDiscount = useStagedDiscount(persistedQuery.data?.order);
  const pendingDiscount = stagedDiscount.pending;
  const isDirty = hasUnsavedItems || pendingDiscount !== null;
  // Kısmi/ayrı-ayrı ödeme sonrası masa AÇIK kalabilir (ADR-014 §12 — split
  // payment_scope='item' closeOrder göndermez); adisyon ekranında alınan
  // tutarın kaybolmaması için split-state'ten okunur (2026-07-30 kullanıcı
  // isteği — "kapanmayan masanın adisyon sayfasında alınan tutar yazılmalı").
  const splitStateQuery = useSplitState(persistedOrderId);
  const paidTotalCents = splitStateQuery.data?.totals.paid_total_cents ?? 0;
  /**
   * ADR-013 Amd2 paritesi (S104, mobil #454) — ürün bazında ADİSYONA KAYITLI
   * adet; ürün kartında `saved + pending` gösterilir. `cancelled` sayılmaz;
   * `product_id` null (silinmiş ürün snapshot'ı) atlanır.
   */
  const savedQtyByProductId = useMemo(() => {
    const map = new Map<string, number>();
    for (const it of persistedItems) {
      if (it.status === 'cancelled' || it.product_id === null) continue;
      map.set(it.product_id, (map.get(it.product_id) ?? 0) + it.quantity);
    }
    return map;
  }, [persistedItems]);
  // Server otorite (ADR-013 §2 + Migration 020 recalc): orders.total_cents zaten
  // cancelled + is_comped satırlarını dışlıyor. UI sadece okur.
  const persistedTotalCents = persistedQuery.data?.order.total_cents ?? 0;

  const createOrder = useCreateOrder();
  const createTakeaway = useCreateTakeawayOrder();
  const setDiscount = useSetOrderDiscount();
  const addItems = useAddOrderItems();
  const updateItem = useUpdateOrderItem();
  // Amd4 K5: commit artık kalem yamalarını da içeriyor → updateItem de sayılır
  // (aksi halde commit ortasında Kaydet tekrar basılabilirdi).
  const isSaving =
    createOrder.isPending ||
    addItems.isPending ||
    createTakeaway.isPending ||
    updateItem.isPending ||
    setDiscount.isPending;

  // ADR-013 Amendment 1 K9 + Amendment 7 K4 — attempt-sabit idempotency key
  // VE bu key'in taşıdığı sepet satırları (snapshot). Aynı Kaydet denemesinin
  // retry'ları (hata sonrası tekrar Kaydet) AYNI key'i ve AYNI satırları
  // gönderir — hangi uca (create / addItems) düşerse düşsün sunucu bir key
  // ile kalemleri en fazla bir kez yazar. Key yalnız başarıda (veya kesin 4xx
  // retinde) yenilenir. create = idempotencyKey, addItems = batchKey.
  const pendingSaveRef = useRef<SaveAttempt<CartItem> | null>(null);
  // Güncel sepet satırları — `await` sonrası hesap için (handleSave closure'ı
  // tıklama anındaki sepeti görür; kayıt sürerken eklenen satır kaybolmasın).
  const cartItemsRef = useRef<CartItem[]>(cart.items);
  useEffect(() => {
    cartItemsRef.current = cart.items;
  }, [cart.items]);

  // Müşteri picker state — v3 paritesi: hem dine_in hem takeaway'de
  // kullanılır. Takeaway için zorunlu (ADR-017), dine_in için opsiyonel
  // (yeni sipariş aşamasında atanabilir; persisted dine_in için PATCH v5.1).
  const [selectedCustomer, setSelectedCustomer] =
    useState<PickedCustomer | null>(null);
  const [customerPickerOpen, setCustomerPickerOpen] = useState(false);
  const [paymentMethodOpen, setPaymentMethodOpen] = useState(false);

  // Caller ID (ADR-016 §11): bilinen müşteriyi çek + paket siparişe ön-seç
  // (picker açılmaz). Zaten seçili ise override etme (idempotent).
  const callCustomerQuery = useCustomer(callCustomerId);
  useEffect(() => {
    const c = callCustomerQuery.data;
    if (c === undefined || c === null) return;
    const primary = c.phones.find((p) => p.isPrimary) ?? c.phones[0] ?? null;
    setSelectedCustomer(
      (prev) =>
        prev ?? {
          id: c.id,
          fullName: c.fullName,
          primaryPhone: primary?.normalizedPhone ?? null,
        },
    );
  }, [callCustomerQuery.data]);

  // Bilinmeyen arayan (phone var, müşteri YOK) → seçiciyi telefonla ön-dolu aç.
  // S105: `callToTakeawayRoute` artık bilinen müşteride de `phone` geçiriyor
  // (Kişi butonu ön-doldurması için) → burada `callCustomerId` kontrolü ŞART,
  // aksi halde müşterisi belli arayanda seçici gereksiz yere açılırdı.
  useEffect(() => {
    if (callCustomerId !== null) return;
    if (callPhone !== null && callPhone.length > 0) setCustomerPickerOpen(true);
  }, [callPhone, callCustomerId]);

  // Persisted dine_in / takeaway-edit modunda müşteri zaten siparişe bağlı;
  // header subtitle için isim çekilir. Müşteri silinmiş ise (customer_id null)
  // header fallback gösterir.
  const persistedCustomerId = persistedQuery.data?.order.customer_id ?? null;
  const persistedCustomerQuery = useCustomer(persistedCustomerId);
  const persistedCustomerName = persistedCustomerQuery.data?.fullName ?? null;

  /**
   * S105 — "Kişi" butonuna basıldığında seçicinin göstereceği müşteri.
   * Kaydedilmiş siparişte müşteri SUNUCUDAN gelir (`selectedCustomer` state'i
   * o akışta boştur); yeni sipariş aşamasında seçilen state'ten. Seçici artık
   * bu değeri "seçili" gösterip arama kutusunu ön-doldurur — eskiden her
   * açılışta bomboş başlıyordu.
   */
  const activeCustomer = useMemo<PickedCustomer | null>(() => {
    const c = persistedCustomerQuery.data;
    if (c !== undefined && c !== null) {
      const primary = c.phones.find((p) => p.isPrimary) ?? c.phones[0] ?? null;
      return {
        id: c.id,
        fullName: c.fullName,
        primaryPhone: primary?.normalizedPhone ?? null,
      };
    }
    return selectedCustomer;
  }, [persistedCustomerQuery.data, selectedCustomer]);

  // Canlı çok-terminal senkron (ADR-010 §11.6): başka bir terminal bu açık
  // siparişi değiştirirse (kalem ekleme/void/comp, ödeme/kapanış, müşteri atama)
  // backend orders.* yayınlar → açık adisyonu (['orders']) + masa tahtasını
  // (['tables']) tazele. invalidate yalnız mount'lu (aktif) query'yi refetch eder.
  // Reconnect resync (ADR-010 §5.2 + DD MIM-8): socket koparsa kaçan orders.*/
  // katalog event'leri replay EDİLMEZ → adisyon/katalog stale kalır. `connect`
  // her reconnect'te tetiklenir → dinlenen tüm query'leri REST'ten tazele
  // (KDS `useKitchenRealtime` deseni).
  useSocketEvent('connect', () => {
    void queryClient.invalidateQueries({ queryKey: ['orders'] });
    void queryClient.invalidateQueries({ queryKey: ['payments'] });
    void queryClient.invalidateQueries({ queryKey: ['tables'] });
    void queryClient.invalidateQueries({ queryKey: ['products'] });
    void queryClient.invalidateQueries({ queryKey: ['categories'] });
  });
  useSocketEvent('orders.statusChanged', () => {
    void queryClient.invalidateQueries({ queryKey: ['orders'] });
    void queryClient.invalidateQueries({ queryKey: ['tables'] });
    // Audit N-82 — keeps the balance in an open payment dialog current.
    void queryClient.invalidateQueries({ queryKey: ['payments'] });
  });
  useSocketEvent('orders.cancelled', () => {
    void queryClient.invalidateQueries({ queryKey: ['orders'] });
    void queryClient.invalidateQueries({ queryKey: ['tables'] });
  });
  useSocketEvent('orders.customerAssigned', () => {
    void queryClient.invalidateQueries({ queryKey: ['orders'] });
  });
  // Canlı katalog senkron (ADR-010 §11.6 Amendment 3): başka bir terminalde
  // admin ürün/kategori CRUD yaparsa backend products.changed/categories.changed
  // yayınlar → sipariş ekranının katalog query'lerini tazele (invalidate-only).
  useSocketEvent('products.changed', () => {
    void queryClient.invalidateQueries({ queryKey: ['products'] });
  });
  useSocketEvent('categories.changed', () => {
    void queryClient.invalidateQueries({ queryKey: ['categories'] });
    // Kategori değişimi ürün üyeliğini/sıralamasını etkileyebilir → admin
    // invalidate kontratıyla (useDeleteCategory) simetri için ['products'] da.
    void queryClient.invalidateQueries({ queryKey: ['products'] });
  });

  // Amd4: hedefler ID ile tutulur — böylece hem sunucu tazelemesi hem bekleyen
  // yama değişimi modal açıkken doğru satıra yansır (kopya nesne bayatlamaz).
  const [voidTargetId, setVoidTargetId] = useState<string | null>(null);
  // Amd4 — kayıtlı kalem değişikliği bekliyorken çıkış onayı (K9 revizyonu).
  const [leaveConfirmOpen, setLeaveConfirmOpen] = useState(false);
  // ADR-013 Amd3 — kayıtlı kalem detay modalı.
  const [detailTargetId, setDetailTargetId] = useState<string | null>(null);
  // 2026-08-03 canlı talep — sipariş-seviyesi not modalı. Not butonu HER ZAMAN
  // görünür (sipariş henüz kaydedilmemiş olsa BİLE) — kullanıcı isteği: "not
  // ekleme özelliği sonradan değil hep orada olmalı". Sipariş henüz DB'de yoksa
  // (`persistedOrderId === null`) not yalnız yerelde (`pendingNote`) tutulur ve
  // ilk "Kaydet"te oluşturma isteğine eklenir; sipariş zaten kayıtlıysa mevcut
  // PATCH /orders/:id/note akışı (anında sunucuya yazar) kullanılır.
  const [noteModalOpen, setNoteModalOpen] = useState(false);
  const [discountOpen, setDiscountOpen] = useState(false);
  /** From the click on Kaydet to its end, also between two requests. */
  const [saveRunning, setSaveRunning] = useState(false);
  const [pendingNote, setPendingNote] = useState<string | null>(null);
  const updateOrderNote = useUpdateOrderNote();
  const effectiveOrderNote =
    persistedOrderId !== null
      ? (persistedQuery.data?.order.note ?? null)
      : pendingNote;
  // ADR-035 S13 — "Başka Masaya Taşı" hedef seçici; detay modalinden devralır.
  const [moveItemTargetId, setMoveItemTargetId] = useState<string | null>(null);
  // Amd3 K3: fiyat/adet/not HERKESE açık, İKRAM admin/kasiyerde kaldı (§9.2)
  // → yetkisiz butonu hiç render etme (ADR-026 K6).
  const canComp = useAuthStore(
    (st) => st.user?.role === 'admin' || st.user?.role === 'cashier',
  );
  // ADR-035 S9 — kalem taşıma admin/kasiyer/GARSON (kitchen hariç; "koruma
  // rolde değil ödeme kuralında"). Yetkisiz rolde buton hiç render edilmez
  // (canComp ile aynı ilke, ADR-026 K6). S1: yalnız masa siparişleri.
  const canMoveItemRole = useAuthStore(
    (st) =>
      st.user?.role === 'admin' ||
      st.user?.role === 'cashier' ||
      st.user?.role === 'waiter',
  );
  const canMoveItem = canMoveItemRole && !isTakeaway;
  /** PR-6 (ADR-013 §10 Karar 10.2): ürün detay modal — yeni ekleme veya
   *  pending satır düzenleme. `editingRowId` null ise yeni ekleme; doluysa
   *  o rowId'li pending satırı editle. */
  const [modalProduct, setModalProduct] = useState<ApiProduct | null>(null);
  const [editingRowId, setEditingRowId] = useState<string | null>(null);
  const editingItem = useMemo<CartItem | null>(
    () =>
      editingRowId === null
        ? null
        : cart.items.find((it) => it.rowId === editingRowId) ?? null,
    [cart.items, editingRowId],
  );
  // 🐛 Canlı bug fix (2026-08-02) — eskiden `OrderProductDetailModal`'a bu
  // obje JSX'te INLINE literal olarak geçiyordu, yani her OrderScreenPage
  // render'ında YENİ bir referans üretiyordu (editingItem'ın kendisi
  // değişmese bile). Modal'ın populate-effect'i bunu bağımlılık olarak
  // izlediğinden, sayfa herhangi bir sebeple (realtime event, başka bir
  // query) yeniden render olunca kullanıcının modal içinde yaptığı özellik
  // seçimi sessizce sıfırlanıyordu. `useMemo` ile referans yalnız
  // `editingItem` gerçekten değişince değişir.
  const modalInitial = useMemo(
    () =>
      editingItem === null
        ? null
        : {
            selectedAttributes: editingItem.selectedAttributes,
            variant: editingItem.variant,
            note: editingItem.note,
            quantity: editingItem.quantity,
            unitPriceOverrideCents: editingItem.unitPriceOverrideCents,
          },
    [editingItem],
  );

  // Order kapanırsa cart'ı koru — kullanıcı yine yazmaya devam edebilir.
  // Ama tab değişimi/refresh sonrası cart YOK (saf local state ADR-013 §1).
  const persistedHasError = persistedQuery.isError;
  useEffect(() => {
    if (!persistedHasError) return;
    // Sipariş kapanmış olabilir (404). Tables query'yi refetch — fresh
    // active_order_id (null'a düşmüş olabilir) için.
    void tablesQuery.refetch();
  }, [persistedHasError, tablesQuery]);

  const assignCustomer = useAssignCustomer();

  // ADR-014 §10 Karar 10.1 — "Ödeme" SplitPaymentModal state.
  // ADR-014 §1 + §9 Karar 9.5 — "Hızlı Öde" modal state.
  // NOT: Bu iki useState erken return'lerin (Loader / tableNotFound) ÜSTÜNDE
  // tutulmalı; aksi halde hooks count render'lar arasında değişir ve
  // "Rendered more hooks than during the previous render" hatası fırlar.
  const [splitOpen, setSplitOpen] = useState(false);
  const [quickPayOpen, setQuickPayOpen] = useState(false);
  // ADR-028 "Masayı Değiştir" (Karar H) — sipariş ekranından da açılabilir.
  // Yalnız dine_in + persisted sipariş için (buton koşulu handleTransferTable).
  const [moveOpen, setMoveOpen] = useState(false);
  // ADR-029 "Adisyon Aktar" (Karar H) — sipariş ekranından da açılabilir.
  // Yalnız dine_in + persisted sipariş için (buton koşulu handleMergeTable).
  // NOT: early return'lerin (Loader / tableNotFound) ÜSTÜNDE — hooks count sabit.
  const [mergeOpen, setMergeOpen] = useState(false);
  // Mobil (<768px) AdisyonPanel bottom-sheet — chip task_341abb30 responsive ayağı.
  // md+ değişmez (v3 paritesi 2 sütun); <md tek sütun + sheet.
  const [adisyonSheetOpen, setAdisyonSheetOpen] = useState(false);
  const isDesktop = useMediaQuery('(min-width: 768px)');
  // hci-reviewer blocker (2026-09-03): global toast konumu bottom-right, ama bu
  // ekranda mobilde (<768px) sayfanın en altında sabit tam-genişlik bir bar var
  // (adisyon tutarı — en kritik dokunma hedefi, bkz. aşağıda `!isDesktop` bloğu).
  // Dar viewport'ta sonner toast'ı tabana yaydığı için bar tamamen örtülüyor.
  // Çözüm: bu sayfadaki toast'lar mobilde toast-BAŞINA `position` ile üste alınır;
  // sonner tek Toaster içinde her farklı pozisyon için ayrı liste konteyneri açar
  // (`sonner/dist/index.mjs:1143`). Masaüstünde `undefined` → global bottom-right
  // korunur, sayfadan çıkınca da geriye bir şey kalmaz (state global değil).
  // NOT: ikinci bir <Toaster> mount etmek ÇÖZÜM DEĞİL — sonner 2.0.7'de her
  // Toaster global store'a ayrı abone olur (`index.mjs:957`) ve aynı toast İKİ
  // KEZ render edilir; "son mount kazanır" diye bir davranış yok.
  const toastOpts = useMemo(
    () => (isDesktop ? undefined : ({ position: 'top-center' } as const)),
    [isDesktop],
  );
  /**
   * "İşlem oldu" onayları için kısa ömür (S130 ürün sahibi kararı) —
   * `CONFIRM_TOAST_MS`. Durum bilgisi taşıyan bildirimler (`autoCancelled`,
   * `saveBeforePayment`) ve `toast.promise` yazıcı akışı düz `toastOpts` ile
   * kalır: onlar bir şeyin olduğunu değil, akışın değiştiğini söylüyor.
   */
  const confirmToastOpts = useMemo(
    () => ({ ...(toastOpts ?? {}), duration: CONFIRM_TOAST_MS }),
    [toastOpts],
  );
  /** Kaydedilmeyen değişikliğin tek izi bu bildirim → uzun kalır (hci). */
  const lossToastOpts = useMemo(
    () => ({ ...(toastOpts ?? {}), duration: LOSS_TOAST_MS }),
    [toastOpts],
  );

  const leaveScreen = () => navigate('/tables');
  // Geri/kapat: yeni ürün sepeti için DOĞRUDAN çıkılır — kaydedilmemiş sepet
  // uyarısı kullanıcı talebiyle kaldırılmıştı (S84) ve öyle kalır.
  // Amd4 (S105 ürün sahibi kararı): KAYITLI kaleme dokunulmuşsa (düzenleme veya
  // "silinecek" işareti) sessiz kayıp riskli — silme kararı onaydan geçmiştir,
  // düzeltilen kalem zaten mutfağa gitmiştir → yalnız bu durumda onay sorulur.
  const handleBack = () => {
    if (stagedEdits.isDirty || pendingDiscount !== null) {
      setLeaveConfirmOpen(true);
      return;
    }
    leaveScreen();
  };
  // Müşteri butonu — v3 paritesi: hem dine_in hem takeaway'de aktif.
  //   - takeaway yeni sipariş     → picker aç
  //   - takeaway düzenleme        → picker AÇILMAZ (müşteri siparişe bağlı, sabit)
  //   - dine_in yeni sipariş      → picker aç (henüz persist edilmemiş cart)
  //   - dine_in persisted sipariş → picker aç → PATCH /orders/:id/customer (Session 53).
  // S105 [USER]: paket siparişi düzenlerken de açılır. Eskiden sessizce
  // `return` ediyordu — buton hiç tepki vermiyordu ve yanlış müşteriye açılmış
  // paket siparişi düzeltmenin yolu yoktu. Seçici artık mevcut müşteriyi
  // seçili gösterir; farklı biri seçilirse PATCH ile değiştirilir.
  const handleCustomer = () => {
    setCustomerPickerOpen(true);
  };
  // W9-HCI-01: Yazdır artık on-demand adisyon fişi bastırır (TablesListPage
  // "Yazdır" paritesi). Fiş SUNUCU (persisted) durumunu basar. Buton disabled
  // iken (persisted yok / kaydedilmemiş cart / print pending) tıklanamaz —
  // guard defensif + persistedOrderId null-narrowing (bayat/çift fiş önlenir).
  // Amd4 K8: bekleyen kalem düzenlemesi de fişi bayatlatır (fiş SUNUCU
  // durumunu basar) → Yazdır o durumda da kilitli.
  const printDisabled =
    persistedOrderId === null || isDirty || printBill.isPending;
  // ADR-032 Amd4 — "Yazdır" artık önce HEDEF YAZICI sorar (birden fazla yazıcı
  // varsa). Tıklama yalnız isteği işaretler; asıl baskı PrintTargetDialog
  // kararını verdikten sonra `runPrint` ile gider (tek yazıcı / liste hatası
  // durumunda modal hiç açılmaz — K6.3/K6.5).
  const [printRequested, setPrintRequested] = useState(false);
  const handlePrint = () => {
    if (printDisabled || persistedOrderId === null) return;
    setPrintRequested(true);
  };
  const runPrint = useCallback(
    (targetPrinterId: string | undefined) => {
      setPrintRequested(false);
      if (persistedOrderId === null) return;
      // toast.promise → tıklama anında "gönderiliyor…" (async enqueue görünürlüğü);
      // otomatik başarılı/hata (hci gate, TablesListPage deseni).
      void toast.promise(
        printBill.mutateAsync({ orderId: persistedOrderId, targetPrinterId }),
        {
          ...toastOpts,
          loading: t('payment.tableActions.printing'),
          success: t('payment.tableActions.printSuccess'),
          error: (err: unknown) =>
            extractError(err, t('payment.tableActions.printError')),
        },
      );
    },
    [persistedOrderId, printBill, t, toastOpts],
  );
  const cancelPrint = useCallback(() => setPrintRequested(false), []);
  // ADR-028: taşıma yalnız persisted dine_in siparişinde anlamlı. Buton zaten
  // dine_in + hasPersisted koşuluyla render edilir; guard belt-and-suspenders.
  const handleTransferTable = () => {
    if (isTakeaway || persistedOrderId === null) return;
    // Denetim N-36 — taşıma/aktarma ekrandan çıkar, kaydedilmemişler kaybolurdu.
    if (isDirty) {
      toast.info(t('order.adisyon.saveBeforeMove'), toastOpts);
      return;
    }
    setMoveOpen(true);
  };
  // ADR-029: birleştirme yalnız persisted dine_in siparişinde anlamlı. Buton
  // zaten dine_in + hasPersisted koşuluyla render edilir; guard belt-and-suspenders.
  const handleMergeTable = () => {
    if (isTakeaway || persistedOrderId === null) return;
    if (isDirty) {
      toast.info(t('order.adisyon.saveBeforeMove'), toastOpts);
      return;
    }
    setMergeOpen(true);
  };

  // ADR-013 §10 Karar 10.1 + Amendment 2 K1: kart GÖVDESİ → modal yok, her
  // dokunuş YENİ satır (parti modeli — mobil ADR-026 Amd3 paritesi).
  const handleAddProduct = (product: ApiProduct) => cart.addItem(product);
  // Amd2 K2: stepper "+"/"−" en yeni hızlı-ekleme satırını hedefler. Satır
  // seçimi cart'ın içinde (opak rowId dışarıdan üretilemez).
  const handleIncrementProduct = (product: ApiProduct) =>
    cart.incrementProduct(product);
  const handleDecrementProduct = (product: ApiProduct) =>
    cart.decrementProduct(product);

  // ADR-013 §10 Karar 10.2 + §11: pending satır tıklama → modal düzenleme.
  // Modal porsiyon picker için product.variants ve özellik gruplari için id'yi
  // kullanır; bu yüzden tam ApiProduct şekli (variants[]) gerek. Cart cevabı
  // taşımıyor, useProductsAdmin cache'inden çek.
  const productsListQuery = useProductsAdmin();
  const productsById = useMemo(() => {
    const m = new Map<string, ApiProduct>();
    for (const p of productsListQuery.data ?? []) m.set(p.id, p);
    return m;
  }, [productsListQuery.data]);

  /** Kalemin ÜRÜNÜNE ait porsiyonlar — hem detay modalı hem Amd4 K6 fiyat
   *  ön-gösterimi bunu kullanır (katalog cache'inden; ek istek yok). */
  const variantsOfItem = (item: ApiOrderItem) =>
    item.product_id === null
      ? []
      : productsById.get(item.product_id)?.variants ?? [];

  // Amd4 K1 "merged display" — ekranda kayıtlı kalem + bekleyen yama gösterilir.
  // Sunucu cache'i (react-query) commit'e kadar DEĞİŞMEZ; birleşim burada türetilir.
  const mergedPersistedItems = useMemo(
    () =>
      persistedItems.map((it) =>
        mergeStagedItem(
          it,
          stagedEdits.staged.get(it.id),
          it.product_id === null
            ? []
            : productsById.get(it.product_id)?.variants ?? [],
        ),
      ),
    [persistedItems, stagedEdits.staged, productsById],
  );

  const detailTarget =
    detailTargetId === null
      ? null
      : persistedItems.find((it) => it.id === detailTargetId) ?? null;
  const voidTarget =
    voidTargetId === null
      ? null
      : mergedPersistedItems.find((it) => it.id === voidTargetId) ?? null;
  // ADR-035 — taşıma SUNUCU gerçeğiyle çalışır (bekleyen yama uygulanmaz):
  // detailTarget gibi ham persistedItems'tan okunur.
  const moveItemTarget =
    moveItemTargetId === null
      ? null
      : persistedItems.find((it) => it.id === moveItemTargetId) ?? null;

  const handlePendingEdit = (item: CartItem) => {
    const fullProduct = productsById.get(item.productId);
    if (fullProduct === undefined) {
      // Fallback — ürün cache'de yoksa minimum şekil; porsiyon picker boş gelir
      // ama not + adet düzenlenebilir.
      setModalProduct({
        id: item.productId,
        name: item.productName,
        priceCents: item.productPriceCents,
        variants: [],
      } as unknown as ApiProduct);
    } else {
      setModalProduct(fullProduct);
    }
    setEditingRowId(item.rowId);
  };

  const handleModalConfirm = (payload: import('./useOrderCart').CartItemEditPayload) => {
    if (modalProduct === null) return;
    if (editingRowId !== null) {
      cart.editItem(editingRowId, modalProduct, payload);
    } else {
      cart.addItemDetailed(modalProduct, payload);
    }
    setModalProduct(null);
    setEditingRowId(null);
  };

  const handleModalClose = () => {
    setModalProduct(null);
    setEditingRowId(null);
  };

  const extractError = (err: unknown, fallback: string): string => {
    if (isAxiosError(err)) {
      const data = err.response?.data as
        | { error?: { code?: string; message?: string } }
        | undefined;
      const code = data?.error?.code;
      if (code) {
        const localized = t(`order.errors.${code}`, { defaultValue: '' });
        if (localized) return localized;
      }
      return data?.error?.message ?? fallback;
    }
    return fallback;
  };

  /** ADR-013 Amd3 — kalem detay kaydet (adet/fiyat/not). Fiş BASILMAZ (K6). */
  /**
   * Amd4 K2 — detay modalının "Kaydet"i artık SUNUCUYA GİTMEZ: değişikliği
   * bekleyen yama olarak biriktirir. Mutfağa/kasaya inmesi ana adisyon
   * "Kaydet"i ile olur (K5 commit).
   */
  const handleDetailSave = (patch: OrderItemPatch) => {
    if (detailTarget === null) return;
    stagedEdits.stageEdit(detailTarget, patch);
    setDetailTargetId(null);
    toast.success(t('order.itemDetail.staged'), toastOpts);
  };

  /** Amd3 — modaldan ikram toggle (yetki backend'de; buton yalnız admin/kasiyerde).
   *  Amd4 K2: ikram da bekleyen yamaya yazılır, commit'te uygulanır. */
  const handleDetailComp = () => {
    if (detailTarget === null) return;
    const merged = mergeStagedItem(
      detailTarget,
      stagedEdits.staged.get(detailTarget.id),
      variantsOfItem(detailTarget),
    );
    stagedEdits.stageEdit(detailTarget, { isComped: !merged.is_comped });
    setDetailTargetId(null);
    toast.success(t('order.itemDetail.staged'), toastOpts);
  };

  /**
   * Amd4 K3/K4 — silme onayı STAGE anında alınır; satır "silinecek" işaretlenir.
   * Sunucuya (ve mutfağa iptal fişi olarak) ana "Kaydet" ile iner; o ana kadar
   * geri alınabilir. ADR-014 Amd1 K7 auto-cancel commit'te değerlendirilir.
   */
  const handleVoidConfirm = () => {
    if (voidTargetId === null) return;
    stagedEdits.stageVoid(voidTargetId);
    setVoidTargetId(null);
    toast.success(t('order.adisyon.voidStaged'), toastOpts);
  };

  /**
   * Pending cart -> server payload. dine_in + takeaway için ortak şekil
   * (TakeawayOrderItemInput dine_in OrderItemCreateInput superset'idir).
   */
  const buildItemsPayload = (lines: readonly CartItem[]) =>
    lines.map((it) => ({
      productId: it.productId,
      quantity: it.quantity,
      ...(it.note !== null ? { note: it.note } : {}),
      ...(it.variant !== null ? { variantId: it.variant.variantId } : {}),
      ...(it.selectedAttributes.length > 0
        ? {
            selectedAttributes: it.selectedAttributes.map((a) => ({
              groupId: a.groupId,
              optionId: a.optionId,
            })),
          }
        : {}),
      // ADR-013 Amendment 5 K1/K11 — dine_in + takeaway TEK ortak yol
      // (buildItemsPayload), override otomatik ikisine de taşınır.
      ...(it.unitPriceOverrideCents !== null
        ? { unitPriceOverrideCents: it.unitPriceOverrideCents }
        : {}),
    }));

  const stagedEntries = () =>
    [...stagedEdits.staged.entries()].map(([itemId, patch]) => ({
      itemId,
      patch,
      current: persistedItems.find((it) => it.id === itemId) ?? {
        quantity: 0,
        status: 'cancelled',
      },
    }));

  /**
   * Amd4 K5 (b) — bekleyen kalem yamalarını sunucuya uygular.
   *
   * Her yama BAĞIMSIZ, atomik, audit'li ve fiş etkilidir (basılan kâğıt geri
   * alınamaz) → **best-effort**: hepsi denenir, başarılı olanlar temizlenir.
   * Uygulanmış yamalar GERİ ALINMAZ — sunucu otoritedir.
   *
   * Başarısızlıkta (S106 fix): sunucu KESİN reddettiyse (4xx yanıt — istek
   * işlendi, belirsizlik yok) yama da geri alınır (ekran sunucu gerçeğine
   * döner, "SİLİNECEK"/değişmiş rozeti kalıcı asılı kalmaz). Belirsiz hatada
   * (ağ kopması/timeout/5xx — istek sunucuda aslında uygulanmış olabilir)
   * yama bilerek bekleyen katmanda KALIR — geri alıp kullanıcıya "tekrar gir"
   * dersek `updateItem` idempotency-key taşımadığı için mükerrer adet/fiyat
   * riski doğar.
   */
  const commitStagedEdits = async (
    orderId: string,
    entries: ReturnType<typeof stagedEntries>,
    printOnLast: boolean,
  ): Promise<{
    failed: number;
    autoCancelled: boolean;
    errorMessage: string | null;
  }> => {
    const committed: string[] = [];
    const failedIds: string[] = [];
    const definiteRejectionIds: string[] = [];
    let autoCancelled = false;
    // S106 canlı denetim bulgusu — eskiden bare `catch {}` hatayı tamamen
    // yutuyordu (ör. ORDER_TOTAL_BELOW_PAID sebebi hiç görünmüyordu) ve
    // başarısız kalem `stagedEdits` haritasında SONSUZA DEK asılı kalıyordu
    // (yalnız `committed` id'leri temizleniyordu) — ekranda "SİLİNECEK"
    // rozeti + yanlış (düşük) toplam kalıcı görünüyordu, sunucu DB'si
    // aslında tamamen tutarlıydı (yalnız istemci-yanılsaması).
    let firstError: unknown = null;
    // 🐛 Canlı bug fix (2026-08-02) — birden fazla kalem yaması (ör. iki ayrı
    // silme) aynı Kaydet'te tek tek gönderiliyordu, HER biri kendi kasa fişini
    // basıyordu (N yama = N fiş, ilki de henüz sıradaki yamalar işlenmeden
    // basılıyordu). Yalnız SON istek kasa fişini basar (`printPacking`);
    // öncekiler atlar — tek ve DOĞRU (tüm yamalar uygulanmış) fiş. Pakette
    // sırayı `planTakeawaySave` belirler.
    for (let i = 0; i < entries.length; i++) {
      const { itemId, patch } = entries[i]!;
      const isLast = i === entries.length - 1;
      try {
        const { order } = await updateItem.mutateAsync({
          orderId,
          itemId,
          patch: { ...patch, printPacking: printOnLast && isLast },
        });
        committed.push(itemId);
        // ADR-014 Amd1 K7 — son canlı kalem iptal edilince sipariş backend'de
        // otomatik kapanır; kalan yamaların hedefi kalmadığı için durulur.
        if (order.status === 'cancelled') {
          autoCancelled = true;
          break;
        }
      } catch (err) {
        failedIds.push(itemId);
        firstError ??= err;
        // security-review bulgusu — KESİN ret (sunucu 4xx yanıtı verdi, ör.
        // ORDER_TOTAL_BELOW_PAID) ile BELİRSİZ hata (ağ kopması/timeout/5xx)
        // AYNI muamele görmemeli: timeout'ta istek sunucuda aslında BAŞARILI
        // olmuş olabilir — o durumda yamayı geri alıp kullanıcıya "tekrar gir"
        // dersek `updateItem` idempotency-key TAŞIMADIĞI için mükerrer
        // adet/fiyat riski doğar. Yalnız sunucunun GERÇEKTEN yanıtladığı
        // (4xx — istek işlendi ve reddedildi, belirsizlik yok) durumda geri al.
        if (
          isAxiosError(err) &&
          err.response !== undefined &&
          err.response.status < 500
        ) {
          definiteRejectionIds.push(itemId);
        }
      }
    }
    stagedEdits.clearMany(committed);
    // Yalnız KESİN reddedilenleri geri al (yukarıdaki ayrım) — belirsiz
    // hatalı kalem bilerek staged bırakılır (eski davranış, güvenli taraf).
    stagedEdits.clearMany(definiteRejectionIds);
    return {
      failed: failedIds.length,
      autoCancelled,
      errorMessage:
        failedIds.length > 0
          ? extractError(
              firstError,
              t('order.adisyon.partialSaveError', {
                count: failedIds.length,
              }),
            )
          : null,
    };
  };

  /**
   * ADR-064 Amd 1 — writes the waiting discount. `false` = it failed and the person was
   * told; the caller then sends nothing else.
   *
   * After a success the choice is not cleared here: it goes by itself when the order, read
   * again, has it (`useStagedDiscount`). A definite refusal drops it, like a refused item
   * edit — except when only the bill had changed: the new total is on the screen now and
   * the same choice can be saved again.
   */
  const commitDiscount = async (
    orderId: string,
    rule: DiscountRule | null,
    expectedTotalCents: number,
    printPacking: boolean,
    productsHeldBack: boolean,
  ): Promise<boolean> => {
    try {
      await setDiscount.mutateAsync({ orderId, discount: rule, expectedTotalCents, printPacking });
      return true;
    } catch (err) {
      const code = isAxiosError(err)
        ? (err.response?.data as { error?: { code?: string } } | undefined)?.error?.code
        : undefined;
      if (isDefiniteRejection(err) && code !== 'ORDER_TOTAL_CHANGED') stagedDiscount.clear();
      const reason = t(`order.discount.errors.${code ?? '_'}`, {
        defaultValue: getErrorMessage(err),
      });
      // Without this the person would think the products went to the kitchen.
      toast.error(
        productsHeldBack ? `${reason} ${t('order.discount.productsNotSaved')}` : reason,
        lossToastOpts,
      );
      return false;
    }
  };

  /** Amd7 K4 — start (or resume, on retry) the attempt for the current cart. */
  const beginSaveAttempt = (): SaveAttempt<CartItem> => {
    const attempt = resolveSaveAttempt(pendingSaveRef.current, cart.items, () =>
      crypto.randomUUID(),
    );
    pendingSaveRef.current = attempt;
    return attempt;
  };
  /**
   * Amd7 K4 — success or replay: the cart is NOT cleared wholesale; only the
   * lines this attempt sent leave it. `leftover` lines were added in the
   * meantime — they stay and go with a NEW key on the next Save. `changed`
   * lines were edited/removed meanwhile: the server wrote the original (K5).
   */
  const settleSaveAttempt = (attempt: SaveAttempt<CartItem>): SaveOutcome => {
    pendingSaveRef.current = null;
    const outcome = {
      leftover: linesLeftAfterSave(cartItemsRef.current, attempt).length,
      changed: linesChangedAfterSave(cartItemsRef.current, attempt).length,
    };
    for (const line of attempt.lines) cart.removeItem(line.rowId);
    // Told here, not with the final result: a failing item patch must not hide it.
    if (outcome.changed > 0) {
      toast.warning(
        t('order.adisyon.saveSuccessEditsLost', { lineCount: outcome.changed }),
        lossToastOpts,
      );
    }
    return outcome;
  };
  /** Tells what was saved; true = everything was, the screen may close. */
  const reportSaved = (
    { leftover, changed }: SaveOutcome,
    successText: string,
  ): boolean => {
    if (changed === 0) {
      toast.success(
        leftover > 0
          ? t('order.adisyon.saveSuccessLeftover', { lineCount: leftover })
          : successText,
        confirmToastOpts,
      );
    }
    return leftover === 0 && changed === 0;
  };
  /** Amd7 K4 — a definite 4xx wrote nothing → next Save starts fresh. */
  const dropSaveAttemptIfRejected = (err: unknown) => {
    if (isDefiniteRejection(err)) pendingSaveRef.current = null;
  };

  const handleSave = async () => {
    setSaveRunning(true);
    try {
      await runSave();
    } finally {
      setSaveRunning(false);
    }
  };
  const runSave = async () => {
    if (!isDirty || isSaving) return;

    // The discount goes first, against the saved total it was chosen on; the server applies
    // the rule to the products that follow. Nothing else is sent if it is refused.
    // Exception: on a package whose other edits print nothing (price, note), the discount
    // prints the receipt, so it goes after them.
    const packagePlan = isTakeawayEdit ? planTakeawaySave(stagedEntries()) : null;
    const receiptFollows =
      packagePlan !== null && (cart.items.length > 0 || packagePlan.afterAdd.length > 0);
    const discountLast =
      packagePlan !== null && !receiptFollows && packagePlan.beforeAdd.length > 0;
    if (pendingDiscount !== null && persistedOrderId !== null && !discountLast) {
      const written = await commitDiscount(
        persistedOrderId,
        pendingDiscount.rule,
        persistedTotalCents,
        !receiptFollows,
        hasUnsavedItems,
      );
      if (!written) return;
    }
    // The discount is written and left its receipt to a request that then failed: the
    // courier could be holding the old total.
    const receiptUnsure =
      pendingDiscount !== null && receiptFollows ? ` ${t('order.discount.receiptUnsure')}` : '';

    if (isTakeaway) {
      // Düzenleme modu: mevcut sipariş — pending kalemleri ekle (POST
      // /orders/:id/items). Müşteri ve ödeme tipi zaten siparişe bağlı,
      // tekrar sorulmaz. Backend addItems takeaway'i de kapsıyor (type-agnostic).
      if (isTakeawayEdit && persistedOrderId !== null) {
        const attempt = cart.items.length > 0 ? beginSaveAttempt() : null;
        let outcome: SaveOutcome = NOTHING_LOST;
        try {
          // Denetim N-83/N-137: fişi basan istek EN SON gider (fiş o anki
          // veritabanından çizilir). Sıra: fiş bastırmayan yamalar → yeni
          // ürünler (K5 (a): silmelerden önce) → silme/adet yamaları.
          const { beforeAdd, afterAdd } = planTakeawaySave(stagedEntries());
          const early = await commitStagedEdits(persistedOrderId, beforeAdd, false);
          if (pendingDiscount !== null && discountLast && early.failed === 0) {
            const written = await commitDiscount(
              persistedOrderId,
              pendingDiscount.rule,
              totalWithoutPendingDiscountCents,
              true,
              false,
            );
            if (!written) return;
          }
          if (attempt !== null) {
            await addItems.mutateAsync({
              orderId: persistedOrderId,
              items: buildItemsPayload(attempt.lines),
              batchKey: attempt.key,
              printPacking: afterAdd.length === 0,
            });
            outcome = settleSaveAttempt(attempt);
          }
          if (stagedEdits.isDirty) {
            const late = await commitStagedEdits(persistedOrderId, afterAdd, true);
            const { autoCancelled } = late;
            const failed = early.failed + late.failed;
            const errorMessage = early.errorMessage ?? late.errorMessage;
            if (autoCancelled) {
              toast.success(t('order.adisyon.autoCancelled'), toastOpts);
              void queryClient.invalidateQueries({ queryKey: ['tables'] });
              navigate('/tables');
              return;
            }
            if (failed > 0) {
              toast.error(
                (errorMessage ??
                  t('order.adisyon.partialSaveError', { count: failed })) + receiptUnsure,
                receiptUnsure === '' ? toastOpts : lossToastOpts,
              );
              return;
            }
          }
          const complete = reportSaved(outcome, t('order.adisyon.saveSuccess'));
          void queryClient.invalidateQueries({ queryKey: ['tables'] });
          // Amd7 K4/K5 — unsaved lines or edits keep the screen open.
          if (complete) navigate('/tables');
        } catch (err) {
          dropSaveAttemptIfRejected(err);
          toast.error(
            extractError(err, t('order.adisyon.saveError')) + receiptUnsure,
            receiptUnsure === '' ? toastOpts : lossToastOpts,
          );
        }
        return;
      }
      // Yeni sipariş akışı (ADR-017 ekran 3): müşteri zorunlu — yoksa picker'ı aç.
      if (selectedCustomer === null) {
        setCustomerPickerOpen(true);
        return;
      }
      // Müşteri seçili → ödeme tipi modal'ı (ekran 4) → seçim handler.
      setPaymentMethodOpen(true);
      return;
    }

    // dine_in flow — ADR-013 §1+§2.
    if (!table) return;
    const attempt = cart.items.length > 0 ? beginSaveAttempt() : null;
    let outcome: SaveOutcome = NOTHING_LOST;
    try {
      // Race koruma: cache'deki active_order_id stale olabilir.
      // Save öncesi tables refetch — fresh aktif sipariş id'si.
      const fresh = await tablesQuery.refetch();
      const freshTable = fresh.data?.find((tbl) => tbl.id === table.id);
      const targetOrderId = freshTable?.active_order_id ?? null;

      // Denetim N-32 — düzenlenen adisyon bu arada kapandı/aktarıldı: yamaların
      // hedefi yok. Hiçbir şey yazılmaz ve söylenir; yamalar bırakılır ki yeni
      // ürünler sonraki Kaydet ile gidebilsin.
      if (
        stagedEdits.isDirty &&
        (targetOrderId !== persistedOrderId ||
          !persistedItems.some((it) => stagedEdits.staged.has(it.id)))
      ) {
        stagedEdits.clear();
        toast.error(t('order.adisyon.orderClosedMeanwhile'), lossToastOpts);
        return;
      }

      // Amd4 K5 (a): ÖNCE yeni ürünler. Sıra kasıtlı — yeni kalemler önce
      // eklenince sipariş commit boyunca en az bir canlı kalem taşır, böylece
      // tüm kayıtlı kalemler "silinecek" işaretli olsa bile ADR-014 Amd1
      // auto-cancel yanlışlıkla tetiklenmez.
      // Amd7 K4: the retry of a failed attempt may land on the OTHER endpoint
      // (create ↔ addItems, after the table refetch) — it still carries the
      // same key and lines, so the server writes them at most once.
      if (attempt !== null) {
        const items = buildItemsPayload(attempt.lines);
        if (targetOrderId !== null) {
          await addItems.mutateAsync({
            orderId: targetOrderId,
            items,
            batchKey: attempt.key,
          });
        } else {
          await createOrder.mutateAsync({
            tableId: table.id,
            orderType: 'dine_in',
            items,
            idempotencyKey: attempt.key,
            // v3 paritesi: dine_in siparişine de müşteri atanabilir.
            // Yalnız yeni sipariş aşamasında — persisted sipariş için PATCH v5.1.
            ...(selectedCustomer !== null
              ? { customerId: selectedCustomer.id }
              : {}),
            // 2026-08-03 canlı talep — sipariş kaydedilmeden ÖNCE girilen not
            // (pendingNote) ilk oluşturmada gönderilir.
            ...(pendingNote !== null ? { note: pendingNote } : {}),
          });
        }
        outcome = settleSaveAttempt(attempt);
      }

      // K5 (b): SONRA bekleyen kalem yamaları (yalnız kayıtlı sipariş varken
      // anlamlı — staged düzenleme zaten kayıtlı kalem gerektirir).
      if (stagedEdits.isDirty && targetOrderId !== null) {
        const { failed, autoCancelled, errorMessage } =
          await commitStagedEdits(targetOrderId, stagedEntries(), true);
        if (autoCancelled) {
          toast.success(t('order.adisyon.autoCancelled'), toastOpts);
          void queryClient.invalidateQueries({ queryKey: ['tables'] });
          navigate('/tables');
          return;
        }
        if (failed > 0) {
          toast.error(
            errorMessage ??
              t('order.adisyon.partialSaveError', { count: failed }),
            toastOpts,
          );
          return;
        }
      }

      const complete = reportSaved(outcome, t('order.adisyon.saveSuccess'));
      // Masa listesi taze (status='occupied' + tutar güncellemesi için).
      void queryClient.invalidateQueries({ queryKey: ['tables'] });
      // Amd7 K4/K5 — unsaved lines or edits keep the screen open.
      if (complete) navigate('/tables');
    } catch (err) {
      dropSaveAttemptIfRejected(err);
      toast.error(extractError(err, t('order.adisyon.saveError')), toastOpts);
    }
  };

  /** Takeaway ekran 4: ödeme tipi seçildi -> POST /orders type=takeaway. */
  const handleTakeawayPaymentSelect = async (method: 'cash' | 'card') => {
    if (selectedCustomer === null || cart.items.length === 0) return;
    // ADR-013 Amd7 K4 / ADR-039 K1 paritesi — attempt-fixed key: a retry after
    // a lost response replays the first order instead of opening a second one.
    // An unresolved attempt is re-sent even when every line was replaced: a new
    // key could open a second order (nothing on screen would show the first).
    const attempt = pendingSaveRef.current ?? beginSaveAttempt();
    try {
      const created = await createTakeaway.mutateAsync({
        customerId: selectedCustomer.id,
        plannedPaymentType: method,
        items: buildItemsPayload(attempt.lines),
        idempotencyKey: attempt.key,
        // 2026-08-03 canlı talep — sipariş kaydedilmeden ÖNCE girilen not.
        ...(pendingNote !== null ? { note: pendingNote } : {}),
      });
      const complete = reportSaved(
        settleSaveAttempt(attempt),
        t('takeaway.success.created'),
      );
      setPaymentMethodOpen(false);
      if (!complete) {
        // Lines added meanwhile go to THIS order on the next Save (addItems).
        setCreatedTakeawayOrderId(created.id);
        return;
      }
      navigate('/tables');
    } catch (err) {
      dropSaveAttemptIfRejected(err);
      toast.error(extractError(err, t('takeaway.errors.saveFailed')), toastOpts);
    }
  };

  if (tablesQuery.isPending || areasQuery.isPending) {
    return (
      <div className="flex h-screen items-center justify-center">
        <Loader2
          className="h-8 w-8 animate-spin"
          style={{ color: 'var(--v3-text-muted)' }}
        />
      </div>
    );
  }

  if (!isTakeaway && !table) {
    return (
      <div className="flex h-screen flex-col items-center justify-center gap-3 px-6 text-center">
        <p
          className="text-base font-medium"
          style={{ color: 'var(--v3-text-primary)' }}
        >
          {t('order.errors.tableNotFound')}
        </p>
        <button
          type="button"
          onClick={handleBack}
          className="inline-flex h-10 items-center rounded-lg border bg-white px-4 text-[13px] font-semibold transition-colors hover:bg-accent"
          style={{ borderColor: 'var(--v3-border-subtle)' }}
        >
          {t('order.errors.backToTables')}
        </button>
      </div>
    );
  }

  // Persisted aktif kalemler (cancelled hariç) — header rozeti + Print buton
  // koşulu. Amd4: "silinecek" işaretli satırlar da düşülür (merged görünüm).
  const activePersistedCount = mergedPersistedItems.filter(
    (it) =>
      it.status !== 'cancelled' &&
      stagedEdits.staged.get(it.id)?.status !== 'cancelled',
  ).length;
  // Amd4 K6: bekleyen düzenleme yokken SUNUCU toplamı otoritedir (bugünkü
  // davranış). Bekleyen varken toplam merged satırlardan ön-gösterilir —
  // saf domain fonksiyonuyla (mergeStagedItem → calculateItemSubtotal), indirim
  // kuralı yeni ara toplama uygulanarak (ADR-064 K2).
  const totalsInput = {
    order: persistedQuery.data?.order,
    mergedItems: mergedPersistedItems,
    hasStagedEdits: stagedEdits.isDirty,
    cartSubtotalCents: cart.subtotalCents,
  };
  const { subtotalCents, totalCents, discount } = adisyonTotals({ ...totalsInput, pendingDiscount });
  const totalWithoutPendingDiscountCents = adisyonTotals(totalsInput).totalCents;
  const hint = isDirty ? t('order.adisyon.saveHint') : null;
  // ADR-064 K9 — indirim yönetici ve kasiyerde (canComp ile aynı roller); kaydedilmemiş
  // ürün varken kapalı: indirim kayıtlı hesaba verilir.
  const discountAction =
    platformChannel === null && canComp && (activePersistedCount > 0 || cart.items.length > 0) ? (
      <DiscountControls
        order={persistedQuery.data?.order}
        pending={pendingDiscount}
        disabledReason={
          hasUnsavedItems
            ? t('order.discount.saveFirst')
            : persistedQuery.data === undefined
              ? t('order.discount.wait')
              : null
        }
        saving={saveRunning}
        onOpen={() => setDiscountOpen(true)}
        onUndo={stagedDiscount.clear}
      />
    ) : null;

  // Bottom action butonları — v3 ekran 5 paritesi state machine:
  //   pending varsa → mor Kaydet (full-width)
  //   !pending && persisted → Ödeme (mor outline) + Hızlı Öde (yeşil) yan yana
  //   empty → null
  // splitOpen / quickPayOpen state'leri yukarıda hook bloğunda; aşağı sadece
  // handler'lar (saf fonksiyon, hook çağrısı yok).
  const handleOpenPayment = () => {
    if (persistedOrderId === null) {
      toast.info(t('order.adisyon.saveBeforePayment'), toastOpts);
      return;
    }
    setSplitOpen(true);
  };
  const handleQuickPay = () => {
    if (persistedOrderId === null) {
      toast.info(t('order.adisyon.saveBeforePayment'), toastOpts);
      return;
    }
    setQuickPayOpen(true);
  };

  // Amd4 K7 — bekleyen değişiklik varken ödeme yolu KAPALI: önce commit, sonra
  // öde (uncommitted tutarla tahsilat önlenir). Yeni-ürün paterniyle aynı.
  let actionsSlot: React.ReactNode = null;
  if (isDirty) {
    actionsSlot = (
      <button
        type="button"
        onClick={handleSave}
        disabled={isSaving}
        className="inline-flex w-full items-center justify-center gap-2 rounded-lg text-[14px] font-bold text-white shadow-sm transition-all duration-[120ms] hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-500/40 disabled:cursor-not-allowed disabled:opacity-60"
        style={{ minHeight: 46, background: 'var(--v3-purple, #7c3aed)' }}
      >
        {isSaving ? (
          <Loader2 className="h-5 w-5 animate-spin" />
        ) : (
          <Save className="h-5 w-5" />
        )}
        {t('order.adisyon.save')}
      </button>
    );
  } else if (activePersistedCount > 0 && isTakeaway) {
    // ADR-017 Amd4 K4 — paket siparişin ödemesi YALNIZ teslimde alınır: Ödeme /
    // Hızlı Öde yerine kullanıcıya düğmenin neden olmadığını söyleyen bilgi satırı.
    actionsSlot = (
      <p
        className="flex items-center justify-center text-center text-[14px] font-semibold"
        style={{ minHeight: 46, color: 'var(--v3-text-muted)' }}
      >
        {t('order.adisyon.takeawayPaysOnDelivery')}
      </p>
    );
  } else if (activePersistedCount > 0) {
    actionsSlot = (
      <div className="grid grid-cols-2" style={{ gap: 8 }}>
        <button
          type="button"
          onClick={handleOpenPayment}
          className="inline-flex items-center justify-center gap-2 rounded-lg border-2 text-[14px] font-bold transition-all duration-[120ms] hover:bg-purple-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-500/40"
          style={{
            minHeight: 46,
            borderColor: 'var(--v3-purple, #7c3aed)',
            color: 'var(--v3-purple, #7c3aed)',
            background: 'transparent',
          }}
        >
          <CreditCard className="h-5 w-5" />
          {t('order.adisyon.payment')}
        </button>
        <button
          type="button"
          onClick={handleQuickPay}
          className="inline-flex items-center justify-center gap-2 rounded-lg text-[14px] font-bold text-white shadow-sm transition-all duration-[120ms] hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-500/40"
          style={{ minHeight: 46, background: 'var(--v3-success, #10b981)' }}
        >
          <Zap className="h-5 w-5" />
          {t('order.adisyon.quickPay')}
        </button>
      </div>
    );
  }

  // AdisyonPanel md+ inline (3fr sütun) ile <md bottom-sheet arasında tek kaynak.
  // onClose bağlama-göre değişir: md+ = ekrandan çık (guard'lı); sheet = toparla.
  const renderAdisyonPanel = (onClose: () => void) => (
    <AdisyonPanel
      persistedItems={mergedPersistedItems}
      stagedItemIds={stagedEdits.staged}
      pendingItems={cart.items}
      subtotalCents={subtotalCents}
      totalCents={totalCents}
      discount={discount}
      discountAction={discountAction}
      paidTotalCents={paidTotalCents}
      hint={hint}
      actionsSlot={actionsSlot}
      onPendingIncrement={cart.incrementItem}
      onPendingDecrement={cart.decrementItem}
      onPendingRemove={cart.removeItem}
      onPendingEdit={handlePendingEdit}
      {...(platformChannel === null
        ? {
            onPersistedVoid: (item: ApiOrderItem) => setVoidTargetId(item.id),
            onPersistedEdit: (item: ApiOrderItem) => setDetailTargetId(item.id),
          }
        : {})}
      onPersistedUnstage={stagedEdits.unstage}
      {...(!isTakeaway ? { onTransferTable: handleTransferTable } : {})}
      {...(!isTakeaway ? { onMergeTable: handleMergeTable } : {})}
      orderNote={effectiveOrderNote}
      onEditNote={() => setNoteModalOpen(true)}
      onClose={onClose}
    />
  );

  // Mobil bar rozeti: siparişteki TÜM görünür kalem sayısı (kayıtlı + pending).
  // Bar total'i (pending + persisted) ile AYNI kapsam → "yüksek tutar / boş rozet"
  // yanlış okumasını önler (hci task_341abb30 review).
  const orderItemCount = activePersistedCount + cart.items.length;

  return (
    <div
      // S104 (ürün sahibi): adisyon paneli %30'du, dar ve sıkışık görünüyordu —
      // "Adisyo'da daha geniş, ferah ve okunabilir". %40'a çıkarıldı; ürün
      // ızgarası zaten geniş boşlukla çalışıyordu (kiosk ekranında sol taraf
      // büyük ölçüde boştu).
      className="grid h-screen w-full grid-cols-1 md:grid-cols-[6fr_4fr]"
      style={{
        background: 'var(--v3-bg-app, #F4F7FB)',
        borderBottom: '3px solid var(--v3-purple, #7C5CFA)',
        // Tek satırı viewport'a sabitle (minmax min-0). Aksi halde implicit satır
        // `auto` olur → sağ AdisyonPanel (aside, grid-item düzeyinde min-h-0 yok)
        // içerikle büyür → `h-full` sınırsız → iç `overflow-y-auto` liste
        // scroll etmez → BottomActionBar (Kaydet) ekran altına kayar. min-0 ile
        // satır viewport'a sabitlenir; çok kalemli siparişte liste scroll eder,
        // Kaydet her zaman görünür.
        gridTemplateRows: 'minmax(0, 1fr)',
      }}
    >
      {/* Sol sütun: header + catalog. <md: sabit alt-bar için pb-14 pay. */}
      <div className="grid min-h-0 grid-rows-[auto_1fr] overflow-hidden pb-14 md:pb-0">
        <OrderScreenHeader
          tableCode={tableLabel}
          areaName={areaName}
          hasPersistedOrder={activePersistedCount > 0}
          searchTerm={searchTerm}
          onSearchChange={setSearchTerm}
          locked={platformChannel !== null}
          onBack={handleBack}
          onCustomer={handleCustomer}
          onPrint={handlePrint}
          printDisabled={printDisabled}
          printPending={printBill.isPending}
          {...(isTakeaway
            ? {
                titleOverride: t('takeaway.title'),
                // Düzenleme modunda müşteri siparişten gelir; yeni akışta
                // picker sonrası state'ten gelir.
                subtitleOverride:
                  platformChannel !== null
                    ? (persistedQuery.data?.order.platform_label ?? t(`platformOrders.platform.${platformChannel}`))
                    : ((isTakeawayEdit
                        ? persistedCustomerName
                        : selectedCustomer?.fullName) ?? null),
              }
            : {})}
        />

        {platformChannel !== null ? (
          <PlatformLockNotice />
        ) : isTakeawayEdit && persistedQuery.isPending ? (
          // Whose package it is decides whether products may be offered at all.
          <div className="flex h-full items-center justify-center" role="status" aria-label={t('order.platformLock.loading')}>
            <Loader2 className="h-8 w-8 animate-spin" style={{ color: 'var(--v3-text-muted)' }} />
          </div>
        ) : (
          <ProductCatalog
            searchTerm={searchTerm}
            activeCategoryId={activeCategoryId}
            onChangeCategory={handleChangeCategory}
            onAddProduct={handleAddProduct}
            onIncrementProduct={handleIncrementProduct}
            onDecrementProduct={handleDecrementProduct}
            pendingQtyByProductId={cart.pendingQtyByProductId}
            savedQtyByProductId={savedQtyByProductId}
          />
        )}
      </div>

      {/* Sağ sütun (md+): AdisyonPanel inline — 3fr sütun, v3 paritesi. */}
      {isDesktop && renderAdisyonPanel(handleBack)}

      {/* Mobil (<768px): sabit alt-bar (canlı ürün sayısı + tutar) + AdisyonPanel
          bottom-sheet. Sheet ✕ = toparla (non-destructive); ekrandan çıkış YALNIZ
          header "Geri" (kaydedilmemiş sepet guard'ı ile). chip task_341abb30. */}
      {!isDesktop && (
        <>
          <button
            type="button"
            onClick={() => setAdisyonSheetOpen(true)}
            aria-label={t('order.adisyon.openSheet')}
            className="fixed inset-x-0 bottom-0 z-40 flex items-center justify-between gap-3 border-t bg-white px-4"
            style={{
              minHeight: 56,
              borderColor: 'var(--v3-border-subtle)',
              boxShadow: '0 -2px 8px rgba(0, 0, 0, 0.06)',
            }}
          >
            <span
              className="flex items-center gap-2"
              style={{
                fontSize: 15,
                fontWeight: 600,
                color: 'var(--v3-text-primary)',
              }}
            >
              <ClipboardList
                className="h-5 w-5"
                style={{ color: 'var(--v3-purple, #7C5CFA)' }}
              />
              {t('order.adisyon.title')}
              {orderItemCount > 0 && (
                <span
                  className="inline-flex items-center justify-center rounded-full text-white tabular-nums"
                  style={{
                    minWidth: 20,
                    height: 20,
                    padding: '0 6px',
                    fontSize: 12,
                    fontWeight: 700,
                    background: 'var(--v3-purple, #7C5CFA)',
                  }}
                >
                  {orderItemCount}
                </span>
              )}
            </span>
            <span
              className="tabular-nums"
              style={{
                fontSize: 16,
                fontWeight: 700,
                color: 'var(--v3-text-primary)',
              }}
            >
              {formatMoney(totalCents)}
            </span>
          </button>

          <DialogPrimitive.Root
            open={adisyonSheetOpen}
            onOpenChange={setAdisyonSheetOpen}
          >
            <DialogPrimitive.Portal>
              <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/50" />
              <DialogPrimitive.Content
                className="fixed inset-x-0 bottom-0 z-50 grid max-h-[88vh] overflow-hidden rounded-t-2xl bg-white shadow-xl"
                // The panel is `h-full`: without a track that may shrink it grows with the
                // list and pushes the total and Kaydet out of the sheet.
                style={{ gridTemplate: 'minmax(0, 1fr) / minmax(0, 1fr)' }}
                aria-describedby={undefined}
              >
                <DialogPrimitive.Title className="sr-only">
                  {t('order.adisyon.title')}
                </DialogPrimitive.Title>
                {renderAdisyonPanel(() => setAdisyonSheetOpen(false))}
              </DialogPrimitive.Content>
            </DialogPrimitive.Portal>
          </DialogPrimitive.Root>
        </>
      )}

      {/* Amd4 K1 — modal BEKLEYEN değeri ön-doldurur (merged), sunucudakini
          değil: kullanıcı ikinci kez açtığında kendi değişikliğini görür. */}
      <ItemDetailModal
        item={
          detailTarget === null
            ? null
            : mergeStagedItem(
                detailTarget,
                stagedEdits.staged.get(detailTarget.id),
                variantsOfItem(detailTarget),
              )
        }
        onOpenChange={(open) => !open && setDetailTargetId(null)}
        canComp={canComp}
        canMove={canMoveItem}
        // ADR-035 S13 — taşıma ANLIK; bekleyen (kaydedilmemiş) değişiklik varken
        // kapalı. Ölçü, ödeme/Yazdır kapılarıyla AYNI kaynak: Amd4 K8 isDirty
        // (yeni ürün sepeti VEYA kayıtlı kalem yaması).
        moveBlocked={isDirty}
        onMove={() => {
          // Hedef masa seçicisine devreder (silme onayı deseninin ikizi).
          const targetId = detailTargetId;
          setDetailTargetId(null);
          setMoveItemTargetId(targetId);
        }}
        variants={detailTarget === null ? [] : variantsOfItem(detailTarget)}
        basePriceCents={
          detailTarget === null || detailTarget.product_id === null
            ? 0
            : productsById.get(detailTarget.product_id)?.priceCents ?? 0
        }
        isSaving={false}
        onSave={handleDetailSave}
        onVoid={() => {
          // Silme onay diyaloguna devreder (K4: onay STAGE anında alınır).
          const targetId = detailTargetId;
          setDetailTargetId(null);
          setVoidTargetId(targetId);
        }}
        onToggleComp={handleDetailComp}
      />

      <VoidItemConfirmDialog
        target={voidTarget}
        onOpenChange={(v) => !v && setVoidTargetId(null)}
        onConfirm={handleVoidConfirm}
        isVoiding={false}
      />

      {/* Amd4 K9 revizyonu — kayıtlı kaleme dokunulmuş ve kaydedilmemişken
          çıkış onayı. Yeni ürün sepeti bu uyarıyı TETİKLEMEZ (S84 kararı). */}
      <LeaveStagedConfirmDialog
        open={leaveConfirmOpen}
        onOpenChange={setLeaveConfirmOpen}
        onConfirm={() => {
          setLeaveConfirmOpen(false);
          leaveScreen();
        }}
      />

      {/* ADR-032 Amd4 — "Yazdır" hedef yazıcı seçimi (K6). */}
      <PrintTargetDialog
        requested={printRequested}
        onResolved={runPrint}
        onCancel={cancelPrint}
      />

      <OrderNoteModal
        open={noteModalOpen}
        onOpenChange={setNoteModalOpen}
        initialNote={effectiveOrderNote}
        isSaving={updateOrderNote.isPending}
        isPersisted={persistedOrderId !== null}
        onSave={(note) => {
          // Sipariş henüz kaydedilmedi — yerelde tut, ilk "Kaydet" oluşturma
          // isteğine ekler (2026-08-03 canlı talep: buton hep aktif olmalı).
          if (persistedOrderId === null) {
            setPendingNote(note);
            setNoteModalOpen(false);
            return;
          }
          updateOrderNote.mutate(
            { orderId: persistedOrderId, note },
            {
              onSuccess: () => {
                setNoteModalOpen(false);
                toast.success(t('order.adisyon.noteModal.saveSuccess'), confirmToastOpts);
              },
              onError: () => {
                toast.error(t('order.adisyon.noteModal.saveError'), toastOpts);
              },
            },
          );
        }}
      />

      <DiscountDialog
        open={discountOpen}
        onOpenChange={setDiscountOpen}
        order={persistedQuery.data?.order}
        pending={pendingDiscount}
        paidCents={paidTotalCents}
        onChoose={stagedDiscount.stage}
      />

      <QuickPaymentModal
        open={quickPayOpen}
        onOpenChange={setQuickPayOpen}
        orderId={persistedOrderId}
        amountCents={persistedTotalCents}
        hasTable={true}
        onSuccess={(closed) => {
          void queryClient.invalidateQueries({ queryKey: ['tables'] });
          if (closed) {
            navigate('/tables');
          }
        }}
      />

      <DetailedPaymentModal
        open={splitOpen}
        onOpenChange={setSplitOpen}
        tableCode={tableLabel}
        orderId={persistedOrderId}
        hasTable={true}
        onCompleted={() => {
          void queryClient.invalidateQueries({ queryKey: ['tables'] });
          void persistedQuery.refetch();
        }}
      />

      {/* CustomerPickerModal: hem dine_in hem takeaway için (v3 paritesi). */}
      <CustomerPickerModal
        open={customerPickerOpen}
        onOpenChange={setCustomerPickerOpen}
        initialPhone={callPhone ?? activeCustomer?.primaryPhone ?? null}
        selectedCustomer={activeCustomer}
        onPick={async (customer) => {
          setCustomerPickerOpen(false);
          // Aynı müşteri yeniden seçildiyse sunucuya gitme (gereksiz PATCH +
          // audit kaydı üretmez).
          if (customer.id === activeCustomer?.id) return;
          // Kaydedilmiş sipariş (dine_in VEYA takeaway-edit): PATCH
          // /orders/:id/customer (Session 53). S105 [USER]: paket siparişte de
          // müşteri değiştirilebilir — yanlış müşteriye açılmış paketi
          // düzeltmenin tek yolu buydu. Backend takeaway'de yalnız null'a
          // düşürmeyi reddeder, değiştirmeye izin verir.
          if (persistedOrderId !== null) {
            try {
              await assignCustomer.mutateAsync({
                orderId: persistedOrderId,
                customerId: customer.id,
              });
              toast.success(t('order.customer.assignSuccess'), confirmToastOpts);
            } catch (err) {
              const code =
                isAxiosError(err) &&
                typeof (err.response?.data as { code?: string } | undefined)
                  ?.code === 'string'
                  ? ((err.response!.data as { code: string }).code)
                  : '';
              const msg =
                code !== ''
                  ? t(`order.errors.${code}`, {
                      defaultValue: t('order.customer.assignError'),
                    })
                  : t('order.customer.assignError');
              toast.error(msg, toastOpts);
            }
            return;
          }
          // Yeni sipariş akışı (henüz persist edilmemiş cart): state'e set.
          setSelectedCustomer(customer);
          // Takeaway yeni siparişte: müşteri seçildikten sonra cart doluysa
          // direkt ödeme tipi modal'ına geç (ADR-017 ekran 3→4).
          if (isTakeaway && !isTakeawayEdit && cart.items.length > 0) {
            setPaymentMethodOpen(true);
          }
        }}
      />

      {/* PaymentMethodModal yalnız takeaway yeni sipariş akışında. */}
      {isTakeaway && (
        <PaymentMethodModal
          open={paymentMethodOpen}
          onOpenChange={setPaymentMethodOpen}
          onSelect={(method) => {
            void handleTakeawayPaymentSelect(method);
          }}
          isSubmitting={createTakeaway.isPending}
        />
      )}

      {/* ADR-028 "Masayı Değiştir" — aktif dine_in siparişini boş masaya taşı.
          BAŞARIDA board'a dön: bu ekran kaynak masayı gösteriyordu, taşındıktan
          sonra burada kalmak anlamsız. YARIŞ-KAYBINDA (hedef doldu) picker'da
          kal (task_47cd76cb) — toast "başka masa seç" ile uyumlu. */}
      <MoveTableModal
        open={moveOpen}
        onOpenChange={setMoveOpen}
        sourceLabel={tableLabel}
        orderId={persistedOrderId}
        sourceTableId={table?.id ?? null}
        allTables={tablesQuery.data ?? []}
        areas={areasQuery.data ?? []}
        onMoved={(reason) => {
          void queryClient.invalidateQueries({ queryKey: ['tables'] });
          if (reason === 'moved') navigate('/tables');
        }}
      />

      {/* ADR-029 "Adisyon Aktar" — aktif dine_in siparişini başka DOLU masaya
          birleştir. BAŞARIDA board'a dön (kaynak masa boşaldı, burada kalmak
          anlamsız). YARIŞ-KAYBINDA (hedef boşaldı) picker'da kal (onMerged
          'occupied', #244 ikizi) — toast "başka masa seç" ile uyumlu. */}
      <MergeTableModal
        open={mergeOpen}
        onOpenChange={setMergeOpen}
        sourceLabel={tableLabel}
        sourceOrderId={persistedOrderId}
        sourceTableId={table?.id ?? null}
        allTables={tablesQuery.data ?? []}
        areas={areasQuery.data ?? []}
        onMerged={(reason) => {
          void queryClient.invalidateQueries({ queryKey: ['tables'] });
          if (reason === 'merged') navigate('/tables');
        }}
      />

      {/* ADR-035 "Ürünü Başka Masaya Taşı" — TEK kalemi hedef masanın
          adisyonuna aktarır (hedef boşsa sunucu yeni adisyon açar, S3).
          BAŞARIDA ekranda KALINIR: yalnız bir kalem gitti, kullanıcı bu masayla
          işine devam edebilir (ADR-028/029'da siparişin TAMAMI gittiği için
          board'a dönülür — buradaki fark bilinçli). Kaynak adisyonun son kalemi
          taşındıysa masa boşalır ve ekran boş adisyona düşer; invalidate bunu
          zaten yansıtır. */}
      <MoveItemToTableModal
        open={moveItemTargetId !== null}
        onOpenChange={(open) => !open && setMoveItemTargetId(null)}
        item={moveItemTarget}
        sourceOrderId={persistedOrderId}
        sourceTableId={table?.id ?? null}
        sourceLabel={tableLabel}
        allTables={tablesQuery.data ?? []}
        areas={areasQuery.data ?? []}
        onMoved={() => {
          // Hem başarıda hem yarış-kaybında board tazelenir (hook başarıda
          // zaten invalidate eder; 'stale' yolunda picker gerçeği görsün diye
          // burada da yapılır — MoveTableModal parent deseni).
          void queryClient.invalidateQueries({ queryKey: ['tables'] });
        }}
      />

      <OrderProductDetailModal
        product={modalProduct}
        initial={modalInitial}
        onClose={handleModalClose}
        onConfirm={handleModalConfirm}
      />
    </div>
  );
}
