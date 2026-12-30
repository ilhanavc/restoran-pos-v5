import { Ionicons } from '@expo/vector-icons';
import {
  formatMoney,
  planTakeawaySave,
  tableDisplayNo,
} from '@restoran-pos/shared-domain';
import type { ProductWithVariants } from '@restoran-pos/shared-types';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { addOrderItems, createOrder } from '../api/client';
import type {
  ApiActiveOrder,
  ApiOrderItem,
  OrderItemInput,
} from '../api/orders';
import { genIdempotencyKey } from '../api/uuid';
import { useTables } from '../features/tables/queries';
import { hasQuickAddLine, useCart, type CartLine } from '../features/orders/cart';
import {
  isAmbiguousSaveFailure,
  linesChangedAfterSave,
  linesLeftAfterSave,
  isMissingRequiredOption,
  isPlatformOrderLocked,
  resolveSaveAttempt,
  type SaveAttempt,
} from '../features/orders/saveAttempt';
import {
  useStagedItemEdits,
  mergeStagedItem,
} from '../features/orders/useStagedItemEdits';
import { orderTotals } from '../features/orders/orderTotals';
import { CategoryGrid } from '../features/orders/components/CategoryGrid';
import { ProductCard } from '../features/orders/components/ProductCard';
import { AdisyonSheet } from '../features/orders/components/AdisyonSheet';
import { LineDetailSheet } from '../features/orders/components/LineDetailSheet';
import { MoveItemToTableSheet } from '../features/orders/components/MoveItemToTableSheet';
import { SavedItemSheet } from '../features/orders/components/SavedItemSheet';
import { Toast } from '../components/Toast';
import { updateOrderItem, type OrderItemPatch } from '../api/client';
import {
  useActiveOrderForTable,
  useMenuCategories,
  useMenuProducts,
  useOrderById,
} from '../features/orders/queries';
import {
  activeOrderQueryKey,
  canCreateOrder,
  canMoveItemInMode,
  isDifferentOrder,
  resolvesTable,
  showsTableActions,
} from '../features/orders/orderScreenMode';
import {
  TableActionsController,
  type TableActionTarget,
} from '../features/payments/TableActionsController';
import type { RootStackParamList } from '../navigation/types';
import { useAuthStore } from '../store/auth';
import { useCanMoveItem, useCanUseTableActions } from '../store/permissions';
import { useSettingsStore } from '../store/settings';
import {
  buttonHeight,
  colors,
  minTouchTarget,
  radius,
  shadow,
  spacing,
  typography,
} from '../theme';

type Props = NativeStackScreenProps<RootStackParamList, 'Order'>;

const H_PADDING = spacing.md;
// A tight inter-card gap keeps the cards as wide as possible so the name fits
// beside the right-rail stepper. The column count is a user preference (ADR-026
// Amendment 2026-06-29 C): 2 = roomy, 3 = dense.
const GAP = spacing.sm;

/**
 * Sipariş (Order) screen — catalog + cart (ADR-026 K2/K3/K4/K6/K7).
 *
 * Dark-slate header [back · table · cart icon+badge] over a fixed search box and
 * a colour category grid, then a 3-column product catalog. Tapping a product
 * adds its default variant straight to the local cart (no modal — ADR-013 §10.1).
 * The cart icon opens the Adisyon bottom-sheet (saved items read-only + pending
 * additions with steppers). A persistent dark "Kaydet" bar appears while the
 * cart is dirty; saving persists + auto-sends to the kitchen (K7) — mocked here,
 * real transport in PR-5d. Leaving with a dirty cart prompts a confirm (K4).
 * No payment / cancel / comp / transfer / print affordances are rendered (K6).
 */
export function OrderScreen({ route, navigation }: Props): React.JSX.Element {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  // ADR-039 Amd4 K1 — ekran İKİ kipli: masa siparişi (`dine_in`, masa
  // kimliğiyle) veya mevcut paket siparişi (`takeaway`, sipariş kimliğiyle).
  // Kipe göre dallanan tüm kararlar `orderScreenMode` modülünde saf fonksiyon
  // olarak yaşar; bu ekran onları UYGULAR, ikinci bir kural koymaz.
  const target = route.params;
  const isTakeaway = target.mode === 'takeaway';
  const tableId = target.mode === 'dine_in' ? target.tableId : null;
  // `takeawayOrderId` adı bilinçli: aşağıdaki `commitStagedEdits(orderId)`
  // parametresini gölgelemesin (no-shadow + okuyucu kafası karışmasın).
  const takeawayOrderId = target.mode === 'takeaway' ? target.orderId : null;

  const tablesQuery = useTables();
  const categoriesQuery = useMenuCategories();
  const productsQuery = useMenuProducts();
  // İki yükleme hook'u da her render'da çağrılır (hook sırası sabit kalmalı);
  // kipe ait olmayan sorgu `enabled: false` ile kapalıdır.
  const tableOrderQuery = useActiveOrderForTable(tableId);
  const orderByIdQuery = useOrderById(takeawayOrderId);
  const activeOrderQuery = isTakeaway ? orderByIdQuery : tableOrderQuery;
  const cart = useCart();
  // ADR-013 Amd3 K3 — ikram yalnız admin/kasiyer; buton aksi hâlde gizli.
  const canComp = useAuthStore(
    (state) => state.user?.role === 'admin' || state.user?.role === 'cashier',
  );
  // ADR-035 S9 — kalem taşıma admin/kasiyer/GARSON (kitchen hariç); yetkisiz
  // rolde buton hiç render edilmez (canComp ile aynı ilke, ADR-026 K6).
  //
  // ADR-039 Amd4 K5: rol yetkisi YETMEZ, kip de uygun olmalı. Paket siparişinin
  // kaynak masası yoktur (`sourceTableId` verilemez). Bu WEB PARİTESİDİR:
  // `apps/web/.../OrderScreenPage.tsx:352` → `canMoveItemRole && !isTakeaway`.
  const canMoveItem = useCanMoveItem() && canMoveItemInMode(target);

  // Column count is a user preference (ADR-026 Amendment C); card width follows
  // the live window width so it stays correct on rotation / different devices.
  const numColumns = useSettingsStore((state) => state.productColumns);
  const insets = useSafeAreaInsets();
  const { width: windowWidth } = useWindowDimensions();
  const cardWidth = Math.floor(
    (windowWidth - H_PADDING * 2 - GAP * (numColumns - 1)) / numColumns,
  );

  const [selectedCategoryId, setSelectedCategoryId] = useState<string | null>(
    null,
  );
  const [searchQuery, setSearchQuery] = useState('');
  const [sheetVisible, setSheetVisible] = useState(false);
  // ADR-026 Amendment 3 K1 — pending satır-detay modalı hedefi; null = kapalı.
  const [editingLine, setEditingLine] = useState<CartLine | null>(null);
  // ADR-013 Amd3 — kayıtlı kalem detay sheet'i. Amd4: hedef ID ile tutulur —
  // liste artık bekleyen yama uygulanmış (merged) kalemler taşıdığı için nesneyi
  // saklamak yamanın İKİNCİ kez uygulanmasına yol açardı (fiyat projeksiyonu
  // bozulurdu). Base kalem her zaman sunucu listesinden çözülür.
  const [editingSavedItemId, setEditingSavedItemId] = useState<string | null>(
    null,
  );
  // ADR-035 S13 — "Başka Masaya Taşı" hedef seçicisinin kalemi; null = kapalı.
  const [movingItemId, setMovingItemId] = useState<string | null>(null);
  // Taşıma sonucu — sheet KAPANDIKTAN sonra gösterilir (RN'de Modal toast'ı
  // örter; sheet içindeyken toast görünmez, kullanıcı "olmadı" sanar).
  const [moveToast, setMoveToast] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // ADR-013 Amd4 K1 — KAYITLI kalem düzenlemelerinin bekleyen katmanı. Sheet
  // "Kaydet" buraya yazar; sunucuya yalnız adisyon "Kaydet"i gönderir (K2).
  const stagedEdits = useStagedItemEdits();
  // Masa 3-nokta menüsü hedefi (ADR-027 K4); null = kapalı.
  const canUseTableActions = useCanUseTableActions();
  const [actionTarget, setActionTarget] = useState<TableActionTarget | null>(
    null,
  );

  const categories = useMemo(
    () => categoriesQuery.data ?? [],
    [categoriesQuery.data],
  );
  const products = useMemo(
    () => productsQuery.data ?? [],
    [productsQuery.data],
  );

  // Default to the first category once the menu loads (web parity: first tab).
  useEffect(() => {
    const first = categories[0];
    if (selectedCategoryId === null && first !== undefined) {
      setSelectedCategoryId(first.id);
    }
  }, [categories, selectedCategoryId]);

  // Kalıcı per-bölge display_no etiketi (ADR-009 Amendment 2026-06-30 Karar A),
  // tıklanan masa kartı + web board + fiş + KDS ile birebir aynı. Bölgesiz
  // orphan (null) → ham code. Eski pozisyonel ordinal drift'i giderildi.
  const table = useMemo(
    () => (tablesQuery.data ?? []).find((tbl) => tbl.id === tableId) ?? null,
    [tablesQuery.data, tableId],
  );
  const tableLabel = useMemo(() => {
    if (table === null) {
      return '';
    }
    const n = tableDisplayNo(table);
    return n !== null ? t('tables.tableLabel', { number: n }) : table.code;
  }, [table, t]);

  // Ekran başlığı — ADR-039 Amd4 K4, WEB PARİTESİ
  // (`OrderScreenPage.tsx:1119-1128`: başlık "Paket Sipariş", alt satır müşteri
  // adı, BAŞKA müşteri alanı YOK). Telefon/adres/aşama butonu bu ekranda
  // bilinçle yoktur: telefon+adres ürün sahibi tarafından geri çekildi
  // (kitchen rolüne yeni PII yüzeyi açardı), aşama yönetimi ADR-039 Amd2'nin
  // "Paket" sekmesi kartında tek yerde kalır.
  const screenTitle = isTakeaway ? t('takeaway.title') : tableLabel;
  // Müşteri adı navigasyon parametresiyle gelir (Amd4 K4): sunucudan çekmenin
  // yolu `GET /customers/:id` ve o uç `kitchen` rolüne KAPALI (403). KDS kartı
  // adı zaten taşıyor → yeni uç/PII yüzeyi açılmadan web paritesi sağlanır.
  //
  // ⚠️ `null` DEĞİL, "boş mu" sorulur: `customerName` boş/yalnız-boşluk string
  // olabilir (`KdsOrderSchema.customerName` buna izin verir) ve `??` onu
  // yakalamaz. Tek bir türetilmiş değer tutulur — aynı kural iki yerde ayrı
  // yazılırsa biri düzeltilip öteki unutulur ve "Adisyon: " kesik başlığı geri
  // gelir (hci gate bu sızıntıyı bu dosyada yakaladı).
  const customerLabel =
    target.mode === 'takeaway' ? (target.customerName?.trim() ?? '') : '';
  const hasCustomerLabel = customerLabel !== '';
  // Adisyon sheet başlığı ("Adisyon: {{table}}") — paket kipinde masa etiketi
  // BOŞ olurdu ve başlık "Adisyon: " diye kesik görünürdü.
  const adisyonLabel = isTakeaway
    ? hasCustomerLabel
      ? customerLabel
      : t('takeaway.title')
    : tableLabel;

  // Silinen-masa guard (web OrderScreenPage paritesi): masa listesi yüklendikten
  // SONRA hedef masa yoksa (navigasyon ile render arası admin masayı sildi),
  // sipariş ekranı boş/çökük görünmesin — Türkçe "Masa bulunamadı" + Masalara
  // dön. Liste henüz yüklenirken (isPending) beklenir, erken tetiklenmez.
  //
  // ⚠️ ADR-039 Amd4 K5: paket kipinde bu guard ASLA tetiklenmez (`resolvesTable`
  // false). Dallanma atlanırsa HER paket siparişi "Masa bulunamadı" ekranında
  // açılırdı — bu dosyadaki en sinsi dal.
  const tableMissing =
    resolvesTable(target) && tablesQuery.isSuccess && table === null;

  // Search across all products when a query is typed; otherwise the selected
  // category (ADR-026 K2). Turkish-aware case folding.
  const visibleProducts = useMemo(() => {
    const query = searchQuery.trim().toLocaleLowerCase('tr');
    if (query.length > 0) {
      return products.filter((p) =>
        p.name.toLocaleLowerCase('tr').includes(query),
      );
    }
    return products.filter((p) => p.categoryId === selectedCategoryId);
  }, [products, searchQuery, selectedCategoryId]);

  const activeOrder = activeOrderQuery.data ?? null;
  // ADR-067 Amd8 — an order of a delivery platform is only read here; the server refuses the rest.
  const isPlatformOrder = activeOrder?.is_platform === true;

  // Denetim N-39 — bayat mutfak kartı: masada artık başka adisyon var (ya da
  // hiç yok). Karar ilk TAZE yanıtta bir kez verilir; sonrası ekranın kendi işi.
  const cardCheckedRef = useRef(false);
  const freshOrderId =
    activeOrderQuery.isSuccess &&
    activeOrderQuery.isFetchedAfterMount &&
    !activeOrderQuery.isFetching
      ? (activeOrderQuery.data?.id ?? null)
      : undefined;
  useEffect(() => {
    if (cardCheckedRef.current || freshOrderId === undefined) return;
    cardCheckedRef.current = true;
    if (isDifferentOrder(target, freshOrderId)) {
      Alert.alert(t('order.staleCard.title'), t('order.staleCard.body'));
    }
  }, [freshOrderId, target, t]);

  const savedItems = useMemo(() => activeOrder?.items ?? [], [activeOrder]);

  /** Kalemin ürünü (porsiyon listesi + Amd4 K6 fiyat ön-gösterimi için). */
  const productOfItem = (item: ApiOrderItem): ProductWithVariants | null =>
    item.product_id === null
      ? null
      : products.find((p) => p.id === item.product_id) ?? null;

  // Amd4 K1 "merged display" — ekranda kayıtlı kalem + bekleyen yama gösterilir.
  // Sunucu cache'i (react-query) commit'e kadar DEĞİŞMEZ; birleşim burada türetilir.
  const existingItems = useMemo(
    () =>
      savedItems.map((it) =>
        mergeStagedItem(
          it,
          stagedEdits.staged.get(it.id),
          it.product_id === null
            ? null
            : products.find((p) => p.id === it.product_id) ?? null,
        ),
      ),
    [savedItems, stagedEdits.staged, products],
  );

  /** Detay sheet'inin BASE kalemi — daima sunucu listesinden (merged değil). */
  const editingSavedItem =
    editingSavedItemId === null
      ? null
      : savedItems.find((it) => it.id === editingSavedItemId) ?? null;

  /** Taşınan kalem de SUNUCU gerçeğinden çözülür (bekleyen yama uygulanmaz —
   *  taşıma anlıktır ve zaten bekleyen değişiklik varken kapalıdır). */
  const movingItem =
    movingItemId === null
      ? null
      : savedItems.find((it) => it.id === movingItemId) ?? null;

  /** ADR-035 S13 — taşımanın kapalılık ölçüsü, Kaydet çubuğuyla AYNI kaynak:
   *  yeni ürün sepeti VEYA bekleyen kalem yaması (Amd4 K8). */
  const orderDirty = cart.lines.length > 0 || stagedEdits.isDirty;

  // Amd4 K6: bekleyen düzenleme yokken SUNUCU toplamı otoritedir (bugünkü
  // davranış). Bekleyen varken toplam merged satırlardan, indirim kuralı yeni ara
  // toplama uygulanarak ön-gösterilir (ADR-064 K2).
  const totals = orderTotals({
    order: activeOrder,
    mergedItems: existingItems,
    hasStagedEdits: stagedEdits.isDirty,
    cartSubtotalCents: cart.subtotalCents,
  });

  /**
   * Adisyona KAYDEDİLMİŞ adetler, ürün bazında (S104 — ürün sahibi talebi,
   * Adisyo paritesi: masaya girince kartta "hangi üründen kaç tane" görünsün).
   *
   * `cancelled` kalemler SAYILMAZ (iptal edilen ürün adisyonda yok). `product_id`
   * null olabilir (silinmiş ürün snapshot'ı) → atlanır. Sepet (`pendingQty`) ile
   * TOPLANMAZ; kart ikisini ayrı gösterir.
   */
  const savedQtyByProductId = useMemo(() => {
    const map = new Map<string, number>();
    for (const it of existingItems) {
      if (it.status === 'cancelled' || it.product_id === null) continue;
      map.set(it.product_id, (map.get(it.product_id) ?? 0) + it.quantity);
    }
    return map;
  }, [existingItems]);

  // ADR-013 Amendment 1 K9 + Amendment 7 K4 — attempt-sabit idempotency key
  // VE taşıdığı sepet satırları (snapshot). İlk Kaydet denemesinde üretilir;
  // Alert "Tekrar Dene" retry'ı AYNI key'i ve AYNI satırları gönderir (create ↔
  // addItems arasında uç değişse bile sunucu kalemleri en fazla bir kez yazar).
  // Başarıda null'a çekilir; arada eklenen satırlar sepette kalır ve sonraki
  // Kaydet'te taze key ile gider.
  const pendingSaveRef = useRef<SaveAttempt<CartLine> | null>(null);
  // Güncel sepet — `await` sonrası "arada eklenen satır var mı" hesabı için.
  const cartLinesRef = useRef<CartLine[]>(cart.lines);
  useEffect(() => {
    cartLinesRef.current = cart.lines;
  }, [cart.lines]);

  // Audit N-38 (F9-01): the Alert "Tekrar Dene" buttons must call the LATEST
  // handleSave. A handleSave captured by an earlier render still sees the
  // cart lines that were already saved (and cleared) — retrying it resent
  // them under a fresh idempotency key, so the items were added twice.
  const handleSaveRef = useRef(handleSave);
  handleSaveRef.current = handleSave;

  /**
   * Amd4 K9 revizyonu (S105 ürün sahibi kararı) — KAYITLI kaleme dokunulmuşsa
   * (düzenleme veya "silinecek" işareti) Kaydet'siz çıkışta onay sorulur.
   * Yeni ürün sepeti bu uyarıyı TETİKLEMEZ: sepetin sessiz atılması S84
   * kararıdır ve kaybı iki dokunuşla telafi edilir; kayıtlı kalemde ise ya
   * onaydan geçmiş bir silme kararı ya da mutfağa gitmiş kalemin düzeltmesi
   * kaybolur.
   *
   * `beforeRemove` hem başlıktaki geri okunu hem Android donanım geri tuşunu
   * hem iOS kaydırma jestini kapsar. Kendi programatik çıkışlarımız (Kaydet
   * sonrası) bayrakla muaftır — aksi halde commit sonrası uyarı çıkardı.
   */
  const allowLeaveRef = useRef(false);
  useEffect(() => {
    const unsubscribe = navigation.addListener('beforeRemove', (e) => {
      if (allowLeaveRef.current || !stagedEdits.isDirty) return;
      e.preventDefault();
      Alert.alert(
        t('order.leaveDialog.title'),
        t('order.leaveDialog.body'),
        [
          { text: t('order.leaveDialog.stay'), style: 'cancel' },
          {
            text: t('order.leaveDialog.confirm'),
            style: 'destructive',
            onPress: () => {
              allowLeaveRef.current = true;
              navigation.dispatch(e.data.action);
            },
          },
        ],
      );
    });
    return unsubscribe;
  }, [navigation, stagedEdits.isDirty, t]);

  /**
   * Amd4 K5 (b) — bekleyen kalem yamalarını sunucuya uygular.
   *
   * Her yama BAĞIMSIZ, atomik, audit'li ve fiş etkilidir (basılan kâğıt geri
   * alınamaz) → **best-effort**: hepsi denenir, başarısız olanlar bekleyen
   * katmanda KALIR (garson tekrar deneyebilir), başarılı olanlar temizlenir.
   * Uygulanmış yamalar GERİ ALINMAZ — sunucu otoritedir.
   */
  async function commitStagedEdits(
    orderId: string,
    entries: readonly { itemId: string; patch: OrderItemPatch }[],
    printOnLast: boolean,
  ): Promise<{ failed: number; emptied: boolean }> {
    const committed: string[] = [];
    let failed = 0;
    let emptied = false;
    for (const [i, { itemId, patch }] of entries.entries()) {
      try {
        const updated = await updateOrderItem(
          orderId,
          itemId,
          patch,
          printOnLast && i === entries.length - 1,
        );
        committed.push(itemId);
        queryClient.setQueryData(activeOrderQueryKey(target), updated);
        // Kalem iptaliyle sipariş boşaldıysa kalan yamaların hedefi kalmaz.
        if (patch.status === 'cancelled' && updated.items.length === 0) {
          emptied = true;
          break;
        }
      } catch {
        failed += 1;
      }
    }
    stagedEdits.clearMany(committed);
    return { failed, emptied };
  }

  async function handleSave(): Promise<void> {
    // Kaydet (K7): persist the pending cart, then refresh the board and return
    // to Masalar silently — no success popup (owner: the board update is the
    // confirmation). New table → POST /orders; already-open table → add items.
    // The backend auto-sends to the kitchen on save (no separate action).
    // Amd4 K8: Kaydet artık yalnız yeni ürünle değil, bekleyen kalem
    // düzenlemesi/silmesiyle de anlamlı.
    if (saving || (cart.lines.length === 0 && !stagedEdits.isDirty)) {
      return;
    }
    // ADR-026 Amendment 3 K5 — tam payload (variantId + selectedAttributes +
    // note). Fiyatı normalde sunucu belirler (otorite); TEK istisna ADR-013
    // Amendment 5 K1: kullanıcı satır-detayında birim fiyatı elle yazdıysa
    // `unitPriceOverrideCents` gönderilir. Bu tek map hem yeni sipariş
    // (`createOrder`, dine_in) hem de mevcut adisyona ekleme (`addOrderItems`)
    // yolunu besler. Bu ekran YALNIZ masa (dine_in) akışıdır; paket sipariş
    // oluşturma ADR-039 ile mobile geldi ve AYRI bir ekranda yaşar
    // (`TakeawayOrderScreen`, girişi Mutfak sekmesindeki FAB). Kalem eşleme
    // kuralları iki akışta ayrışmasın diye paket tarafı aynı mantığı saf bir
    // modülde tekrar eder: `features/takeaway/payload.ts#buildTakeawayItems`.
    // ADR-013 Amd7 K4 — retry'da bekleyen denemenin satırları (snapshot) gider.
    const attempt =
      cart.lines.length > 0
        ? resolveSaveAttempt(pendingSaveRef.current, cart.lines, genIdempotencyKey)
        : null;
    pendingSaveRef.current = attempt;
    const items: OrderItemInput[] = (attempt?.lines ?? []).map((line) => ({
      productId: line.productId,
      quantity: line.quantity,
      ...(line.variantId !== null ? { variantId: line.variantId } : {}),
      ...(line.note !== null ? { note: line.note } : {}),
      ...(line.selectedAttributes.length > 0
        ? {
            selectedAttributes: line.selectedAttributes.map((a) => ({
              groupId: a.groupId,
              optionId: a.optionId,
            })),
          }
        : {}),
      ...(line.unitPriceOverrideCents !== null
        ? { unitPriceOverrideCents: line.unitPriceOverrideCents }
        : {}),
    }));
    setSaving(true);
    let leftover = 0;
    let changed = 0;
    try {
      const activeOrder = activeOrderQuery.data ?? null;
      const staged = [...stagedEdits.staged.entries()].map(([itemId, patch]) => ({
        itemId,
        patch,
        current: activeOrder?.items.find((it) => it.id === itemId) ?? {
          quantity: 0,
          status: 'cancelled',
        },
      }));
      // Denetim N-32 — düzenlenen adisyon bu arada kapandı/aktarıldı: yamaların
      // hedefi yok. Hiçbir şey yazılmaz ve söylenir; yamalar bırakılır ki yeni
      // ürünler sonraki Kaydet ile gidebilsin.
      if (
        staged.length > 0 &&
        !staged.some((s) => activeOrder?.items.some((it) => it.id === s.itemId))
      ) {
        stagedEdits.clear();
        Alert.alert(
          t('order.save.errorTitle'),
          t('order.save.orderClosedMeanwhile'),
        );
        return;
      }
      // Denetim N-137 — pakette tek Kaydet = tek paket fişi. Fişi basan istek
      // EN SON gider (fiş o anki veritabanından çizilir): fiş bastırmayan
      // yamalar → yeni ürünler → silme/adet. Masada sıra değişmez (web ile ortak).
      const { beforeAdd, afterAdd } =
        isTakeaway && activeOrder !== null
          ? planTakeawaySave(staged)
          : { beforeAdd: [], afterAdd: staged };
      let earlyFailed = 0;
      if (activeOrder !== null && beforeAdd.length > 0) {
        const early = await commitStagedEdits(activeOrder.id, beforeAdd, false);
        earlyFailed = early.failed;
      }
      // Amd4 K5 (a): ÖNCE yeni ürünler. Sıra kasıtlı — yeni kalemler önce
      // eklenince sipariş commit boyunca en az bir canlı kalem taşır, böylece
      // tüm kayıtlı kalemler "silinecek" işaretli olsa bile ADR-014 Amd1
      // auto-cancel yanlışlıkla tetiklenmez.
      let orderIdForEdits = activeOrder?.id ?? null;
      if (attempt !== null && items.length > 0) {
        let saved: ApiActiveOrder;
        if (activeOrder !== null) {
          saved = await addOrderItems(
            activeOrder.id,
            items,
            attempt.key,
            afterAdd.length === 0,
          );
        } else if (canCreateOrder(target) && tableId !== null) {
          saved = await createOrder(
            { tableId, orderType: 'dine_in', items },
            attempt.key,
          );
        } else {
          // ADR-039 Amd4 K6 — PAKET kipinde sipariş OLUŞTURMA yolu KAPALIDIR.
          // Buraya düşmek "ekran paket siparişiyle açıldı ama sipariş henüz
          // yüklenmedi ya da artık yok" demektir. `createOrder` çağırmak
          // sahipsiz bir dine_in siparişi (masasız, sahibi belirsiz) üretirdi —
          // veri bütünlüğü hatası, bu yüzden çağrılmaz.
          //
          // SESSİZ dönülmez (hci gate, Nielsen #9): garson "Kaydet'e bastım,
          // hiçbir şey olmadı" deyip tekrar tekrar basar. Sepet KORUNUR, tek
          // dokunuşta yeniden denenebilir.
          setSaving(false);
          pendingSaveRef.current = null;
          await queryClient.invalidateQueries({
            queryKey: activeOrderQueryKey(target),
          });
          Alert.alert(
            t('order.save.errorTitle'),
            t('order.save.orderUnavailable'),
          );
          return;
        }
        // ADR-013 Amd1 K9 — otoriter yanıtı (replay dahil) active-order
        // cache'ine yaz: bayat-cache + "hangi siparişteyim" belirsizliğini
        // kapatır (Blok 10).
        queryClient.setQueryData(activeOrderQueryKey(target), saved);
        orderIdForEdits = saved.id;
        // Amd7 K4 — başarı/replay: sepet toptan temizlenmez; yalnız bu
        // denemenin satırları düşer, arada eklenenler sonraki Kaydet'e (taze
        // key) kalır.
        pendingSaveRef.current = null;
        changed = linesChangedAfterSave(cartLinesRef.current, attempt).length;
        for (const line of attempt.lines) cart.remove(line.rowId);
        leftover = linesLeftAfterSave(cartLinesRef.current, attempt).length;
      }

      // K5 (b): SONRA bekleyen kalem yamaları (yalnız kayıtlı sipariş varken
      // anlamlı — staged düzenleme zaten kayıtlı kalem gerektirir).
      if (stagedEdits.isDirty && orderIdForEdits !== null) {
        const { failed: lateFailed, emptied } = await commitStagedEdits(
          orderIdForEdits,
          afterAdd,
          true,
        );
        const failed = earlyFailed + lateFailed;
        if (failed > 0) {
          await queryClient.invalidateQueries({ queryKey: ['tables'] });
          await queryClient.invalidateQueries({
            queryKey: activeOrderQueryKey(target),
          });
          // hci gate: her hata bir aksiyon önermeli. Başarısız yamalar staged
          // kaldığı için tekrar denemek güvenli (uygulananlar haritadan düştü).
          Alert.alert(
            t('order.itemDetail.saveFailed'),
            [
              t('order.adisyon.partialSaveError', { count: failed }),
              ...(changed > 0
                ? [t('order.save.editsLost', { lineCount: changed })]
                : []),
            ].join('\n\n'),
            [
              { text: t('common.close'), style: 'cancel' },
              {
                text: t('common.retry'),
                onPress: () => {
                  void handleSaveRef.current();
                },
              },
            ],
          );
          return;
        }
        // Son canlı kalem iptal edildiyse backend siparişi kapatır (ADR-014
        // Amd1 K7) → adisyon boş, masaya dön.
        if (emptied) {
          await queryClient.invalidateQueries({ queryKey: ['tables'] });
          setSheetVisible(false);
          allowLeaveRef.current = true; // kendi çıkışımız — K9 uyarısı sorulmaz
          navigation.goBack();
          return;
        }
      }

      // Refetch the board + this order; the realtime orders.created event also
      // invalidates ['tables'], so the masa card fills either way. Paket kipinde
      // masa board'u değişmez ama ['tables'] invalidate'i zararsızdır (paket
      // sipariş masa doluluğunu etkilemez) — kip başına ikinci bir yol açmamak
      // için ortak bırakıldı.
      await queryClient.invalidateQueries({ queryKey: ['tables'] });
      await queryClient.invalidateQueries({
        queryKey: activeOrderQueryKey(target),
      });
      // Amd7 K4 — kayıt sürerken eklenen satırlar varsa ekranda kalınır;
      // garson onları bir sonraki Kaydet ile (taze key) gönderir.
      if (changed > 0) {
        // Amd7 K5 — sunucuya satırın ilk hâli yazıldı; fark söylenir.
        Alert.alert(
          t('order.save.editsLostTitle'),
          t('order.save.editsLost', { lineCount: changed }),
        );
      }
      if (leftover > 0 || changed > 0) return;
      setSheetVisible(false);
      allowLeaveRef.current = true; // kendi çıkışımız — K9 uyarısı sorulmaz
      navigation.goBack();
    } catch (error) {
      // Amd7 K4 — kesin ret (domain kodu) hiçbir şey yazmadı → sonraki deneme
      // düzeltilmiş sepetten başlar; belirsiz hatada deneme (key + satırlar) kalır.
      if (!isAmbiguousSaveFailure(error)) pendingSaveRef.current = null;
      // No PII in the message; the cart is preserved so the waiter can retry
      // straight from the alert (HCI: one-tap recovery during rush hour).
      // Denetim N-135 — kesin ret bağlantı hatası gibi gösterilmez; zorunlu
      // seçim eksikse yeniden denemek işe yaramaz, adisyon açılır.
      if (isMissingRequiredOption(error)) {
        Alert.alert(t('order.save.errorTitle'), t('order.save.requiredOption'), [
          { text: t('common.close'), style: 'cancel' },
          {
            text: t('order.save.openAdisyon'),
            onPress: () => setSheetVisible(true),
          },
        ]);
        return;
      }
      if (isPlatformOrderLocked(error)) {
        Alert.alert(t('order.save.errorTitle'), t('order.save.platformLocked'));
        return;
      }
      Alert.alert(t('order.save.errorTitle'), t('order.save.error'), [
        { text: t('common.close'), style: 'cancel' },
        {
          text: t('common.retry'),
          onPress: () => {
            void handleSaveRef.current();
          },
        },
      ]);
    } finally {
      setSaving(false);
    }
  }

  /**
   * ADR-013 Amendment 4 K2 — kayıtlı kalem düzenlemesi artık SUNUCUYA GİTMEZ:
   * bekleyen yama olarak biriktirilir (Amd3'teki anlık PATCH kaldırıldı).
   * Mutfağa/kasaya iniş adisyondaki "Kaydet" ile olur (K5 commit).
   */
  function stageSavedItem(patch: OrderItemPatch): void {
    const target = editingSavedItem;
    if (target === null) return;
    stagedEdits.stageEdit(target, patch);
    setEditingSavedItemId(null);
    setSheetVisible(true);
  }

  const isLoading = categoriesQuery.isLoading || productsQuery.isLoading;
  // ADR-026 Amendment 1 (hci-gate bulgusu, TablesScreen ile aynı aile) — menü
  // katalogu yalnız İLK yüklemede hataya düşer; cache'liyken başarısız bir
  // focus-refetch (K1) sipariş ortasında katalogu tam-ekran hatayla SİLMEZ.
  const isError = categoriesQuery.isLoadingError || productsQuery.isLoadingError;

  // Silinen-masa guard (web paritesi) — TÜM hook'lardan SONRA erken return
  // (hook sırası sabit kalır). Boş/çökük ekran yerine anlaşılır Türkçe mesaj +
  // tek dokunuşla Masalara dönüş.
  if (tableMissing) {
    return (
      <View style={styles.safe}>
        <View style={styles.header}>
          <Pressable
            style={styles.iconButton}
            onPress={() => navigation.goBack()}
            accessibilityRole="button"
            accessibilityLabel={t('order.header.back')}
          >
            <Ionicons name="chevron-back" size={26} color={colors.slateText} />
          </Pressable>
          <Text style={styles.headerTitle} numberOfLines={1}>
            {t('order.errors.tableNotFound')}
          </Text>
          <View style={styles.iconButton} />
        </View>
        <View style={styles.centerBox}>
          <Text style={styles.centerText}>
            {t('order.errors.tableNotFound')}
          </Text>
          <Pressable
            style={styles.retryBtn}
            onPress={() => navigation.goBack()}
            accessibilityRole="button"
            accessibilityLabel={t('order.errors.backToTables')}
          >
            <Ionicons
              name="arrow-back"
              size={18}
              color={colors.slateText}
            />
            <Text style={styles.retryText}>
              {t('order.errors.backToTables')}
            </Text>
          </Pressable>
        </View>
      </View>
    );
  }

  // ADR-039 Amd4 K9 — bayat KDS kartı: dokunma anında sipariş kapanmış/ödenmiş/
  // iptal edilmiş olabilir (`getOrderForEditing` o durumda null döner).
  // Düzenlenebilir ekran AÇILMAZ.
  //
  // ⚠️ ADR "bilgi-toast + geri dönüş" diyordu; uygulamada bu SESSİZ kalırdı:
  // `goBack()` bu ekranı (ve toast'ını) anında söker, kullanıcı hiçbir şey
  // görmez ([[feedback_rn_modal_layout_traps]] ile aynı sınıf hata). Bunun
  // yerine yukarıdaki silinen-masa guard'ının YERLEŞİK deseni yeniden
  // kullanılıyor: anlaşılır Türkçe mesaj + tek dokunuşla geri. Aynı sonuç,
  // gerçekten görünür. Sapma ADR'ye işlendi.
  if (isTakeaway && orderByIdQuery.isSuccess && orderByIdQuery.data === null) {
    return (
      <View style={styles.safe}>
        <View style={styles.header}>
          <Pressable
            style={styles.iconButton}
            onPress={() => navigation.goBack()}
            accessibilityRole="button"
            accessibilityLabel={t('order.header.back')}
          >
            <Ionicons name="chevron-back" size={26} color={colors.slateText} />
          </Pressable>
          <Text style={styles.headerTitle} numberOfLines={1}>
            {t('takeaway.title')}
          </Text>
          <View style={styles.iconButton} />
        </View>
        <View style={styles.centerBox}>
          <Text style={styles.centerText}>
            {t('order.errors.orderNoLongerOpen')}
          </Text>
          <Pressable
            style={styles.retryBtn}
            onPress={() => navigation.goBack()}
            accessibilityRole="button"
            accessibilityLabel={t('order.errors.goBack')}
          >
            <Ionicons name="arrow-back" size={18} color={colors.slateText} />
            <Text style={styles.retryText}>{t('order.errors.goBack')}</Text>
          </Pressable>
        </View>
      </View>
    );
  }

  return (
    <View style={styles.safe}>
      <View style={styles.header}>
        <Pressable
          style={styles.iconButton}
          onPress={() => navigation.goBack()}
          accessibilityRole="button"
          accessibilityLabel={t('order.header.back')}
        >
          <Ionicons name="chevron-back" size={26} color={colors.slateText} />
        </Pressable>
        {/* Başlık — ADR-039 Amd4 K4 (web paritesi): masa kipinde masa etiketi,
            paket kipinde "Paket Sipariş" + altında müşteri adı. */}
        <View style={styles.headerTitleBox}>
          <Text style={styles.headerTitleText} numberOfLines={1}>
            {screenTitle}
          </Text>
          {hasCustomerLabel ? (
            <Text style={styles.headerSubtitle} numberOfLines={1}>
              {customerLabel}
            </Text>
          ) : null}
        </View>
        <View style={styles.headerRight}>
          {/* 3-nokta operasyonel menü — yalnız aktif sipariş varsa (ADR-027 K4:
              garson masaya gitmeden ödeme/baskı yapabilir). ADR-039 Amd4 K5:
              paket kipinde HİÇ render edilmez (menü masa-bağlamlıdır). */}
          {activeOrder !== null &&
          canUseTableActions &&
          showsTableActions(target) &&
          tableId !== null ? (
            <Pressable
              style={styles.iconButton}
              onPress={() =>
                setActionTarget({ orderId: activeOrder.id, tableLabel, tableId })
              }
              accessibilityRole="button"
              accessibilityLabel={t('order.actions.open', { table: tableLabel })}
            >
              <Ionicons
                name="ellipsis-vertical"
                size={22}
                color={colors.slateText}
              />
            </Pressable>
          ) : null}
          <Pressable
            style={styles.iconButton}
            onPress={() => setSheetVisible(true)}
            accessibilityRole="button"
            accessibilityLabel={t('order.header.cartLabel', {
              count: cart.totalQuantity,
            })}
          >
            {/* Sepet doluyken dolu (filled) varyant — tek bakışta "bekleyen
                kalem var" sinyali; boşken ince outline (6. bulgu: ikon kalitesi). */}
            <Ionicons
              name={cart.totalQuantity > 0 ? 'receipt' : 'receipt-outline'}
              size={26}
              color={colors.slateText}
            />
            {cart.totalQuantity > 0 ? (
              <View style={styles.badge}>
                <Text style={styles.badgeText}>{cart.totalQuantity}</Text>
              </View>
            ) : null}
          </Pressable>
        </View>
      </View>

      {isPlatformOrder ? null : (
      <View style={styles.controls}>
        <View style={styles.searchBox}>
          <Ionicons name="search" size={18} color={colors.textSecondary} />
          <TextInput
            style={styles.searchInput}
            value={searchQuery}
            onChangeText={setSearchQuery}
            placeholder={t('order.header.searchPlaceholder')}
            placeholderTextColor={colors.textSecondary}
            returnKeyType="search"
            clearButtonMode="while-editing"
          />
        </View>
        {searchQuery.trim().length === 0 ? (
          <CategoryGrid
            categories={categories}
            selectedId={selectedCategoryId}
            onSelect={setSelectedCategoryId}
          />
        ) : null}
      </View>
      )}

      {isPlatformOrder ? (
        <View style={styles.centerBox}>
          <Ionicons name="lock-closed-outline" size={40} color={colors.textSecondary} />
          <Text style={styles.lockTitle}>{t('order.platformLock.title')}</Text>
          <Text style={styles.lockBody}>{t('order.platformLock.body')}</Text>
          <Pressable
            style={styles.retryBtn}
            onPress={() => setSheetVisible(true)}
            accessibilityRole="button"
          >
            <Ionicons name="receipt-outline" size={18} color={colors.slateText} />
            <Text style={styles.retryText}>{t('order.save.openAdisyon')}</Text>
          </Pressable>
        </View>
      ) : isError ? (
        <View style={styles.centerBox}>
          <Text style={styles.centerText}>{t('order.catalog.error')}</Text>
          <Pressable
            style={styles.retryBtn}
            onPress={() => {
              void categoriesQuery.refetch();
              void productsQuery.refetch();
            }}
            accessibilityRole="button"
            accessibilityLabel={t('common.retry')}
          >
            <Ionicons name="refresh" size={18} color={colors.slateText} />
            <Text style={styles.retryText}>{t('common.retry')}</Text>
          </Pressable>
        </View>
      ) : isLoading || (isTakeaway && orderByIdQuery.isPending) ? (
        <View style={styles.centerBox}>
          <Text style={styles.centerText}>{t('common.loading')}</Text>
        </View>
      ) : (
        <FlatList<ProductWithVariants>
          // Remount when the column count changes — FlatList cannot switch
          // numColumns in place.
          key={`cols-${numColumns}`}
          data={visibleProducts}
          keyExtractor={(item) => item.id}
          numColumns={numColumns}
          columnWrapperStyle={styles.columnWrapper}
          contentContainerStyle={styles.listContent}
          keyboardShouldPersistTaps="handled"
          renderItem={({ item }) => (
            <ProductCard
              product={item}
              quantity={cart.pendingQtyByProductId.get(item.id) ?? 0}
              savedQuantity={savedQtyByProductId.get(item.id) ?? 0}
              width={cardWidth}
              onAdd={() => cart.addProduct(item)}
              onIncrement={() => cart.incrementProduct(item)}
              onDecrement={() => {
                // Denetim N-140 — kartın "−"si yalnız sade satırı azaltır; ürünün
                // sepette yalnız notlu/seçenekli satırı varsa adisyon açılır.
                if (hasQuickAddLine(cart.lines, item)) cart.decrementProduct(item);
                else setSheetVisible(true);
              }}
            />
          )}
          ListEmptyComponent={
            <View style={styles.centerBox}>
              <Text style={styles.centerText}>
                {searchQuery.trim().length > 0
                  ? t('order.catalog.noSearchResults')
                  : t('order.catalog.empty')}
              </Text>
            </View>
          }
        />
      )}

      {/* Amd4 K8 — bar yeni ürün VEYA bekleyen kalem düzenlemesi/silmesi varken
          görünür (yalnız-düzenleme durumunda da Kaydet'e ulaşılabilmeli). */}
      {cart.isDirty || stagedEdits.isDirty ? (
        // Bar'ın KENDİSİ dokunmaz — yalnız sağdaki buton kaydeder.
        // Daha önce tüm bar Pressable'dı: özet yazısına ("3 ürün · ₺240") dokunmak
        // da siparişi gönderiyordu. Yanlışlıkla mutfağa sipariş düşmesi demek
        // olduğu için ürün sahibi bunu ilk bulgu olarak bildirdi (2026-07-20).
        <View
          // Bar'ı telefonun alt çentiğinin (home indicator) ötesine kadar doldur,
          // içerik güvenli alanda kalsın. Math.max, insets.bottom=0 olan
          // cihazlarda (Android) davranışı değiştirmez.
          style={[
            styles.saveBar,
            { paddingBottom: Math.max(insets.bottom, spacing.md) },
          ]}
        >
          <Text style={styles.saveSummary} numberOfLines={1}>
            {/* Amd4 + hci gate: garson Kaydet'e basmadan ÖNCE ne kadarlık ve
                kaç kalemlik iş yapacağını bardan görsün. Sepet boşken "0 ürün ·
                ₺0,00" yanıltıcıydı; ikisi birlikte dirtyken staged bilgisi
                tamamen kayboluyordu. */}
            {cart.isDirty && stagedEdits.isDirty
              ? t('order.bar.summaryWithStaged', {
                  count: cart.totalQuantity,
                  total: formatMoney(totals.totalCents),
                  changes: stagedEdits.staged.size,
                })
              : cart.isDirty
                ? t('order.bar.summary', {
                    count: cart.totalQuantity,
                    total: formatMoney(cart.subtotalCents),
                  })
                : t('order.bar.stagedSummary', {
                    count: stagedEdits.staged.size,
                    total: formatMoney(totals.totalCents),
                  })}
          </Text>
          <Pressable
            style={({ pressed }) => [
              styles.saveButton,
              saving && styles.saveButtonDisabled,
              pressed && !saving && styles.saveButtonPressed,
            ]}
            onPress={() => {
              void handleSave();
            }}
            disabled={saving}
            accessibilityRole="button"
            accessibilityState={{ disabled: saving }}
            accessibilityLabel={t('order.bar.save')}
          >
            {saving ? (
              <>
                <ActivityIndicator color={colors.slateText} />
                <Text style={styles.saveText}>{t('order.bar.saving')}</Text>
              </>
            ) : (
              <>
                <Text style={styles.saveText}>{t('order.bar.save')}</Text>
                <Ionicons
                  name="checkmark-circle"
                  size={22}
                  color={colors.slateText}
                />
              </>
            )}
          </Pressable>
        </View>
      ) : null}

      <AdisyonSheet
        visible={sheetVisible}
        onClose={() => setSheetVisible(false)}
        tableLabel={adisyonLabel}
        existingItems={existingItems}
        stagedItemIds={stagedEdits.staged}
        onUnstageSavedItem={stagedEdits.unstage}
        totals={totals}
        cartLines={cart.lines}
        onIncrement={cart.increment}
        onDecrement={cart.decrement}
        onRemove={cart.remove}
        // Alt bardaki Kaydet ile AYNI eylem — sheet'ten de kaydedilebilsin
        // (garson geri bildirimi 2026-07-20; handleSave sheet'i kendisi kapatır).
        onSave={() => {
          void handleSave();
        }}
        saving={saving}
        onEditLine={(line) => {
          // K1: adisyonu kapat, satır-detay modalını aç (kapanışta geri açılır).
          setSheetVisible(false);
          setEditingLine(line);
        }}
        {...(isPlatformOrder
          ? {}
          : {
              onEditSavedItem: (item: ApiOrderItem) => {
                setSheetVisible(false);
                setEditingSavedItemId(item.id);
              },
            })}
      />

      {/* ADR-013 Amendment 3 — kayıtlı kalem detay (adet/porsiyon/fiyat/not/
          sil/ikram). PATCH yolu; başarıda aktif sipariş + masa tahtası tazelenir. */}
      {/* Amd4 K1 — sheet BEKLEYEN değeri ön-doldurur (merged), sunucudakini
          değil: garson ikinci kez açtığında kendi değişikliğini görür. */}
      <SavedItemSheet
        item={
          editingSavedItem === null
            ? null
            : mergeStagedItem(
                editingSavedItem,
                stagedEdits.staged.get(editingSavedItem.id),
                productOfItem(editingSavedItem),
              )
        }
        product={
          editingSavedItem !== null ? productOfItem(editingSavedItem) : null
        }
        canComp={canComp}
        canMove={canMoveItem}
        // ADR-035 S13 — taşıma ANLIK; adisyonda bekleyen (kaydedilmemiş)
        // değişiklik varken kapalı.
        moveBlocked={orderDirty}
        // Amd4 K2: sheet Kaydet'i artık ağ çağrısı yapmaz (stage senkron) →
        // bekleme durumu yok.
        isSaving={false}
        onClose={() => {
          setEditingSavedItemId(null);
          setSheetVisible(true);
        }}
        onSave={(patch) => stageSavedItem(patch)}
        onVoid={() => {
          // S104 (ürün sahibi): silme ANINDA olmasın — onay iste.
          // Amd4 K3/K4: onay STAGE anında alınır; satır "silinecek" işaretlenir,
          // iptal fişi adisyon Kaydet'inde basılır (uyarıda böyle yazar).
          const target = editingSavedItem;
          if (target === null) return;
          Alert.alert(
            t('order.itemDetail.deleteConfirmTitle', {
              name: target.product_name,
            }),
            t('order.itemDetail.deleteConfirmBody'),
            [
              { text: t('order.itemDetail.deleteConfirmKeep'), style: 'cancel' },
              {
                text: t('order.itemDetail.deleteStageConfirm'),
                style: 'destructive',
                onPress: () => {
                  stagedEdits.stageVoid(target.id);
                  setEditingSavedItemId(null);
                  setSheetVisible(true);
                },
              },
            ],
          );
        }}
        onToggleComp={() => {
          const target = editingSavedItem;
          if (target === null) return;
          const merged = mergeStagedItem(
            target,
            stagedEdits.staged.get(target.id),
            productOfItem(target),
          );
          stageSavedItem({ isComped: !merged.is_comped });
        }}
        onMove={() => {
          // Hedef masa seçicisine devreder (silme onayı deseninin ikizi):
          // aynı anda tek Modal görünür.
          const targetId = editingSavedItemId;
          setEditingSavedItemId(null);
          setMovingItemId(targetId);
        }}
      />

      {/* ADR-035 S13/S14 — "Ürünü Başka Masaya Taşı" (mobil). Başarıda ekranda
          KALINIR: yalnız bir kalem gitti, garson bu masayla işine devam eder
          (web ile aynı karar). Adisyon sheet'i BİLEREK geri açılmaz — açılsaydı
          Modal, sonucu bildiren toast'ı örterdi. Son kalem taşındıysa kaynak
          adisyon kapanır; invalidate sonrası ekran boş adisyona düşer. */}
      {/* ADR-039 Amd4 K5 — `tableId !== null` yalnız tip daraltması DEĞİL, aynı
          zamanda kip güvencesi: paket kipinde bu sheet hiç render edilmez. */}
      {movingItem !== null && tableId !== null ? (
        <MoveItemToTableSheet
          visible
          item={movingItem}
          sourceOrderId={activeOrder?.id ?? null}
          sourceTableId={tableId}
          sourceTableLabel={tableLabel}
          onClose={() => {
            setMovingItemId(null);
            setSheetVisible(true);
          }}
          onMoved={(targetTableLabel) => {
            const movedName = movingItem.product_name;
            setMovingItemId(null);
            setMoveToast(
              t('order.moveItem.success', {
                item: movedName,
                target: targetTableLabel,
              }),
            );
          }}
        />
      ) : null}

      {/* ADR-026 Amendment 3 — porsiyon/özellik/not modalı (yalnız pending, K3).
          Kaydet cart.updateLine ile 5-tuple birleştirme yapar (K4). */}
      <LineDetailSheet
        line={editingLine}
        product={
          editingLine !== null
            ? products.find((p) => p.id === editingLine.productId) ?? null
            : null
        }
        onClose={() => {
          setEditingLine(null);
          setSheetVisible(true);
        }}
        onSave={(edit) => {
          if (editingLine !== null) {
            cart.updateLine(editingLine.rowId, edit);
          }
          setEditingLine(null);
          setSheetVisible(true);
        }}
      />

      <TableActionsController
        target={actionTarget}
        onClose={() => setActionTarget(null)}
        onPaid={() => navigation.goBack()}
        unsavedChanges={orderDirty}
      />

      {/* Taşıma sonucu — sheet kapandıktan SONRA (modal üstünde toast görünmez). */}
      <Toast message={moveToast} onDismiss={() => setMoveToast(null)} />
    </View>
  );
}

const styles = StyleSheet.create({
  safe: {
    flex: 1,
    // Warm cream canvas (Adisyo reference) — white cards + pastel category
    // tiles read as their own layers on top; keeps card separation in bright
    // light (cards carry border + shadow).
    backgroundColor: colors.canvas,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: colors.slate,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.sm,
  },
  headerTitle: {
    flex: 1,
    textAlign: 'center',
    color: colors.slateText,
    fontSize: 18,
    fontWeight: '700',
  },
  // ADR-039 Amd4 K4 — iki satırlı başlık (paket kipinde ad alt satırda). Ayrı
  // sarmalayıcı gerekti: `headerTitle` flex:1 taşıyor ve tek-satır hata
  // ekranlarında öyle kalması gerekiyor; kolon içinde flex:1 dikey yayılma
  // yapardı. Yüzde yükseklik KULLANILMADI ([[feedback_rn_modal_layout_traps]]).
  headerTitleBox: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerTitleText: {
    textAlign: 'center',
    color: colors.slateText,
    fontSize: 18,
    fontWeight: '700',
  },
  // Paket kipinde müşteri adı — `sm` (13) DEĞİL `md` (15) kullanılır.
  // `docs/hci/pos-checklist.md:113` minimum 14pt diyor; bu etiket dekoratif
  // değil, ekranın hangi siparişe ait olduğunu söyleyen TEK bilgidir (yoğun
  // saatte hızlı göz atma). Diğer ikincil etiketlerin 13pt kalması sistemik
  // bir token sorunu — bu PR'ın kapsamı dışında, ayrı ele alınır.
  headerSubtitle: {
    textAlign: 'center',
    color: colors.slateText,
    fontSize: typography.fontSize.md,
    opacity: 0.85,
  },
  iconButton: {
    width: minTouchTarget,
    height: minTouchTarget,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerRight: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  badge: {
    position: 'absolute',
    top: 2,
    right: 2,
    minWidth: 20,
    height: 20,
    borderRadius: 10,
    paddingHorizontal: 5,
    backgroundColor: colors.danger,
    alignItems: 'center',
    justifyContent: 'center',
    // Koyu başlık üzerinde rozeti ikondan ayıran halka (6. bulgu).
    borderWidth: 2,
    borderColor: colors.slate,
  },
  badgeText: {
    color: colors.slateText,
    fontSize: 11,
    fontWeight: '700',
  },
  controls: {
    paddingHorizontal: H_PADDING,
    paddingTop: spacing.sm,
  },
  searchBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    // white-on-surface like TablesScreen pills — surface-on-surface made the
    // box invisible once the page background changed (Amd4 gate finding).
    backgroundColor: colors.background,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    paddingHorizontal: spacing.sm,
    height: 44,
    marginBottom: spacing.sm,
  },
  searchInput: {
    flex: 1,
    fontSize: 15,
    color: colors.textPrimary,
    paddingVertical: 0,
  },
  centerBox: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: spacing.lg,
  },
  centerText: {
    fontSize: 15,
    color: colors.textSecondary,
    textAlign: 'center',
  },
  lockTitle: {
    marginTop: spacing.md,
    fontSize: 18,
    fontWeight: '700',
    color: colors.textPrimary,
    textAlign: 'center',
  },
  lockBody: {
    marginTop: spacing.xs,
    marginBottom: spacing.md,
    fontSize: 16,
    color: colors.textPrimary,
    textAlign: 'center',
  },
  retryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    marginTop: spacing.md,
    minHeight: minTouchTarget,
    paddingHorizontal: spacing.lg,
    borderRadius: radius.md,
    backgroundColor: colors.slate,
  },
  retryText: {
    color: colors.slateText,
    fontSize: 15,
    fontWeight: '700',
  },
  columnWrapper: {
    gap: GAP,
    paddingHorizontal: H_PADDING,
  },
  listContent: {
    paddingTop: spacing.xs,
    paddingBottom: spacing.xl,
    gap: GAP,
  },
  // Bar artık nötr bir yüzey: aksan rengi butonun kendisine ait, böylece
  // "buton nerede" sorusu tek bakışta cevaplanıyor (önceden tüm bar aksandı ve
  // ortada buton şekli yoktu — ürün sahibi 6. bulguda bunu bildirdi).
  saveBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.md,
    backgroundColor: colors.background,
    borderTopWidth: 1,
    borderTopColor: colors.border,
    paddingHorizontal: spacing.md,
    paddingTop: spacing.md,
  },
  saveSummary: {
    flex: 1,
    color: colors.textSecondary,
    fontSize: typography.fontSize.md,
    fontWeight: typography.weight.semibold,
  },
  saveButton: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.xs,
    minHeight: buttonHeight,
    paddingHorizontal: spacing.lg,
    borderRadius: radius.lg,
    backgroundColor: colors.accent,
    ...shadow,
  },
  saveButtonPressed: {
    opacity: 0.85,
  },
  saveButtonDisabled: {
    opacity: 0.6,
  },
  saveText: {
    color: colors.slateText,
    fontSize: typography.fontSize.lg,
    // Token'lardaki en kalın değer '700'; bu ekranın birincil eylemi olduğu için
    // bilinçli olarak daha kalın (ADR-026 Amd4 K1 "yalnız dokunulan component").
    fontWeight: '800',
  },
});
