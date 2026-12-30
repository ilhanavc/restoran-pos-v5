import { z } from 'zod';
import { MoneyCentsSchema, PositiveCentsSchema } from './money.js';
import { PaymentTypeSchema, RefundReasonSchema } from './payment.js';
import { yyyyMmDd } from './reports.js';

/**
 * security-reviewer bulgusu (ADR-013 Amendment 5 review) — `unit_price_cents`/
 * `total_cents` DB kolonları PostgreSQL `integer` (000_init.sql), üst sınır
 * YOK denip sınırsız bırakılırsa `override × quantity` (quantity max 99)
 * int4'ü taşırıp 400 yerine generic 500 üretebilir (22003, mapping yok).
 * `floor(2147483647 / 99)` — bu tavan aşılsa bile `total_cents` int4 içinde
 * kalır. Amd3 K4 "üst sınır YOK" kararını İHLAL ETMEZ — bu bir teknik/fiziksel
 * tavan (DB kolon tipi), ürün/iş kuralı tavanı değil (Amd3 K4'ün reddettiği
 * "katalog ±%50 bandı" gibi bir politika tavanı değil).
 */
export const MAX_UNIT_PRICE_CENTS = 21_691_754;

export const OrderStatusSchema = z.enum([
  'open', 'sent_to_kitchen', 'partially_served',
  'served', 'billed', 'paid', 'cancelled', 'void',
  // ADR-029 — kaynak sipariş başka adisyona birleştirilince aldığı yeni
  // TERMİNAL durum (DB order_status enum + generated.ts ile hizalı).
  'merged',
]);
export type OrderStatus = z.infer<typeof OrderStatusSchema>;

export const OrderTypeSchema = z.enum(['dine_in', 'takeaway', 'delivery']);

/**
 * ADR-027 Amendment 2 K7 — adisyon iptal sebebi (ENUM, serbest metin DEĞİL).
 *
 * `PaymentVoidReasonSchema` (ADR-033 K6) emsalinin aynısı, aynı gerekçelerle:
 * (a) serbest metin müşteri adı/telefonu içerebilir → denetim kaydı PII'ye
 * bulaşır (KVKK), (b) yoğun saatte klavye açmak akışı keser — garson 5 çipten
 * birine dokunup geçer, (c) enum kodu audit'e ve raporlara güvenle girer.
 *
 * Sebep API'de opsiyonel (web'in mevcut PATCH yolunu kırmamak için), mobil
 * arayüzde ZORUNLU (seçim yapılmadan "İptal Et" butonu pasiftir).
 */
export const OrderCancelReasonSchema = z.enum([
  'customer_left', // Müşteri gitti
  'wrong_table', // Yanlış masaya girildi
  'wrong_order', // Yanlış sipariş girildi
  'test_entry', // Deneme / hatalı kayıt
  'other', // Diğer
]);
export type OrderCancelReason = z.infer<typeof OrderCancelReasonSchema>;
export type OrderType = z.infer<typeof OrderTypeSchema>;

export const OrderItemSchema = z.object({
  id: z.string().uuid(),
  orderId: z.string().uuid(),
  productId: z.string().uuid().nullable(),
  productName: z.string(),
  categoryNameSnapshot: z.string(),
  unitPriceCents: MoneyCentsSchema,
  quantity: z.number().int().positive(),
  totalCents: MoneyCentsSchema,
  isComped: z.boolean(),
  note: z.string().nullable(),
  /** ADR-013 §11 (Migration 021) — porsiyon snapshot. */
  variantIdSnapshot: z.string().uuid().nullable(),
  variantNameSnapshot: z.string().nullable(),
  variantPriceDeltaCentsSnapshot: z.number().int().nullable(),
  /** Actor rozeti — ADR-013 §5; PR-4 Migration 019 ile eklendi.
   *  FK ON DELETE SET NULL (ADR-002 §10.10 hard delete) sonrası user_id
   *  NULL olabilir; createdByName text snapshot forensic kanıt korur. */
  createdByUserId: z.string().uuid().nullable(),
  createdByName: z.string().nullable(),
  createdAt: z.string().datetime(),
});
export type OrderItem = z.infer<typeof OrderItemSchema>;

/**
 * Seçilen özellik — PR-6 (ADR-013 §10 Karar 10.5). Frontend yalnız
 * (groupId, optionId) gönderir; sunucu DB'den extra_price_cents +
 * group/option name snapshot'larını resolve eder.
 */
export const SelectedAttributeInputSchema = z.object({
  groupId: z.string().uuid(),
  optionId: z.string().uuid(),
});
export type SelectedAttributeInput = z.infer<typeof SelectedAttributeInputSchema>;

/**
 * POST /orders body içindeki nested item input — PR-4 + PR-6 (ADR-013 §1+§2+§10).
 *
 * Kapsam (PR-4): productId + quantity + note.
 * Kapsam (PR-6): selectedAttributes opsiyonel; sunucu `is_required` validate
 * eder, `selection_type='single'` grupta >1 seçim 400, extra_price_cents
 * snapshot'la unit_price_cents'e eklenir.
 *
 * Porsiyon (variantId): Migration 021 + ADR-013 §11 ile MVP kapsamına alındı —
 * aşağıda tanımlıdır (web + mobil kullanır; ADR-026 Amendment 3).
 */
export const OrderItemCreateInputSchema = z.object({
  productId: z.string().uuid(),
  quantity: z.number().int().positive().max(99),
  note: z.string().max(280).optional(),
  selectedAttributes: z.array(SelectedAttributeInputSchema).max(20).optional(),
  /** ADR-013 §11 — porsiyon (product_variants.id). Backend variant'a göre
   *  price_delta_cents'i unit_price_cents'e ekler ve snapshot'lar. */
  variantId: z.string().uuid().optional(),
  /**
   * ADR-013 Amendment 5 K1/K2 — §2'nin ("fiyat otoritesi sunucuda, UI
   * değerleri yok sayılır") İKİNCİ dar istisnası (birincisi Amendment 3,
   * kayıtlı kalem PATCH'i). Gönderilirse bu satırın **mutlak nihai** birim
   * fiyatıdır: base + variant delta + özellik ek ücretleri hesaplandıktan
   * SONRA hepsinin yerine geçer (`unit_price_cents = override`,
   * `total_cents = override × quantity`). Varyant/özellik snapshot'ları
   * DEĞİŞMEZ — yalnız fiyata katkıları nihai tutarda erir. İş-kuralı üst
   * sınırı YOK (Amendment 3 K4 ile aynı politika); yalnız negatif reddedilir
   * (`0` = fiili ikram girişi, meşru). `.max(MAX_UNIT_PRICE_CENTS)` politika
   * tavanı DEĞİL — yalnız `total_cents` DB `integer` kolonunun taşmasını
   * (quantity max 99) önleyen teknik tavan (security-review bulgusu).
   * Opsiyonel → göndermeyen istemci (mobil, eski APK) bugünkü davranışı
   * aynen alır, breaking change YOK.
   */
  unitPriceOverrideCents: z
    .number()
    .int()
    .nonnegative()
    .max(MAX_UNIT_PRICE_CENTS)
    .optional(),
});
export type OrderItemCreateInput = z.infer<typeof OrderItemCreateInputSchema>;

export const OrderRowSchema = z.object({
  id: z.string().uuid(),
  tenantId: z.string().uuid(),
  tableId: z.string().uuid().nullable(),
  orderType: OrderTypeSchema,
  status: OrderStatusSchema,
  storeDate: z.string(),
  orderNo: z.number().int().positive(),
  waiterUserId: z.string().uuid().nullable(),
  note: z.string().nullable(),
  totalCents: MoneyCentsSchema,
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type OrderRow = z.infer<typeof OrderRowSchema>;

export const OrderCreateRequestSchema = z.object({
  tenantId: z.string().uuid(),
  tableId: z.string().uuid().nullable(),
  orderType: OrderTypeSchema,
  waiterUserId: z.string().uuid().nullable(),
  note: z.string().optional(),
});
export type OrderCreateRequest = z.infer<typeof OrderCreateRequestSchema>;

/**
 * POST /orders body — atomik order + items insert (ADR-013 §1+§2 Karar 9.1).
 *
 * `items[]` opsiyonel: boş array veya undefined → header-only sipariş
 * (PR-3 öncesi davranış geriye uyumluluk). Doluysa server tek transaction'da
 * order + order_items insert eder; snapshot (productName, unitPriceCents,
 * categoryNameSnapshot, totalCents) server-side hesaplanır (UI değerleri
 * gönderebilir ama otorite sunucu).
 */
export const OrderCreateApiRequestSchema = z.object({
  tableId: z.string().uuid().nullable(),
  orderType: OrderTypeSchema,
  note: z.string().max(500).optional(),
  customerId: z.string().uuid().optional(),
  items: z.array(OrderItemCreateInputSchema).max(99).optional(),
  /**
   * ADR-013 Amendment 1 — per-attempt idempotency token (retry-safe create).
   * OPSİYONEL (Karar 5): key gönderen istemci guard'lanır (retry → 200 replay,
   * tek sipariş); göndermeyen eski APK legacy yolda çalışır (guard yok). Header
   * `Idempotency-Key` de kabul (route middleware body'ye kopyalar).
   */
  idempotencyKey: z.string().uuid().optional(),
}).refine(
  (data) => data.orderType !== 'dine_in' || data.tableId !== null,
  { message: 'order.tableRequiredForDineIn', path: ['tableId'] }
);
export type OrderCreateApiRequest = z.infer<typeof OrderCreateApiRequestSchema>;

/**
 * POST /orders/:id/items body — mevcut siparişe kalem ekleme (ADR-013 §1).
 * En az 1 item zorunlu; closed/cancelled siparişlere ekleme handler'da reddedilir.
 */
export const OrderAddItemsRequestSchema = z.object({
  items: z.array(OrderItemCreateInputSchema).min(1).max(99),
  /**
   * ADR-013 Amendment 1 — per-attempt idempotency token (retry-safe add-items).
   * Key İSTEĞE/BATCH'e ait (1:N). OPSİYONEL (Karar 5): key varsa retry kalemleri
   * duplike ETMEZ (200 replay); yoksa eski APK legacy yolda doğrudan ekler.
   * Header `Idempotency-Key` de kabul (route middleware body'ye kopyalar).
   */
  batchKey: z.string().uuid().optional(),
  /**
   * ADR-032 Amd3 K5 — PAKET siparişte kalem değişince kasa fişi otomatik
   * yeniden basılır. Varsayılan `true` (geriye uyumlu). İstemci, aynı
   * "Kaydet" içinde BAŞKA kalem mutasyonları (ör. bekleyen silmeler) da
   * göndereceğini biliyorsa `false` geçer — böylece ara-basım atlanır, yalnız
   * son mutasyonun fişi basılır (canlı bug fix 2026-08-02: silme+ekleme aynı
   * Kaydet'te olduğunda önceden HER adımda ayrı fiş basılıyordu, ilki de
   * henüz işlenmemiş silmeden ÖNCE alındığı için yanlış çıkıyordu).
   */
  printPacking: z.boolean().optional(),
});
export type OrderAddItemsRequest = z.infer<typeof OrderAddItemsRequestSchema>;

/**
 * PATCH /orders/:orderId/items/:itemId body — persisted kalem partial update.
 *
 * PR-5 kapsamı (ADR-013 §6, §9.2 + v3 `canVoidOrderItem` paritesi):
 *   - `note` partial update (her rol)
 *   - `status` partial update — yalnız `'cancelled'` (void) izinli MVP'de;
 *     diğer FSM geçişleri Phase 3 KDS scope (sent → preparing → ready → served)
 *   - `is_comped` (ikram toggle) — admin/cashier yetkisi (ADR-013 §9.2)
 *
 * Boş body yasak — en az bir alan dolu olmalı.
 *
 * Yetki (handler'da uygulanır, schema role-agnostic):
 *   - `is_comped: true` → admin/cashier only (kitchen + waiter 403 AUTH_FORBIDDEN)
 *   - `status: 'cancelled'` + item.status='new' → her rol void edebilir
 *   - `status: 'cancelled'` + item.status !== 'new' → admin/cashier only
 */
/**
 * PATCH /orders/:id body — sipariş düzeyinde güncelleme.
 * MVP (ADR-014 §9.6 + §10.4):
 *   - 'cancelled' → 3-nokta menü "Siparişi İptal Et"
 *   - 'paid' → QuickPaymentModal Mod B "Masayı Kapat" (zaten ödenmiş sipariş close)
 *
 * Backend transitions (handler authoritative):
 *   - 'paid' → SUM(payments.amount_cents) >= orders.total_cents zorunlu;
 *     eksikse 400 PAYMENT_INSUFFICIENT_FOR_CLOSE
 *   - Her ikisi de terminal status (paid|cancelled|void) reddi
 *   - RBAC: admin/cashier
 */
export const OrderUpdateSchema = z.object({
  status: z.enum(['cancelled', 'paid']),
});
export type OrderUpdate = z.infer<typeof OrderUpdateSchema>;

/**
 * PATCH /orders/:id/customer body — persisted siparişe müşteri ata/kaldır.
 *
 * Session 53 (v3 paritesi). Genel kural:
 *   - dine_in: customerId nullable (atanabilir, kaldırılabilir)
 *   - takeaway: customerId NOT NULL — Migration 028 CHECK constraint
 *     (`orders_takeaway_customer_when_takeaway`) null'a inmesini engeller;
 *     handler 400 TAKEAWAY_CUSTOMER_REQUIRED ile erken reddeder.
 *   - delivery: nullable (delivery snapshot ayrı domain).
 *
 * order_type bu endpoint'te DEĞİŞMEZ. Sadece customer_id UPDATE edilir.
 *
 * RBAC: admin / cashier / waiter (sipariş alma sırasında waiter da müşteri
 * atayabilir; ADR-016 customers.read 4 rolde mevcut).
 */
export const OrderAssignCustomerSchema = z.object({
  customerId: z.string().uuid().nullable(),
});
export type OrderAssignCustomer = z.infer<typeof OrderAssignCustomerSchema>;

/**
 * PATCH /orders/:id/note body — sipariş-seviyesi not (2026-08-03 canlı talep).
 * Kalem notundan (`OrderItemUpdateSchema.note`, tek kaleme ait) FARKLI —
 * adisyonun TAMAMINA ait tek not; dört fiş şablonunun (kitchen/bill/packing/
 * cancel) ÜST BİLGİ bölümünde basılır. `null` = notu temizle.
 */
export const OrderNoteUpdateSchema = z.object({
  note: z.string().max(500).nullable(),
});
export type OrderNoteUpdate = z.infer<typeof OrderNoteUpdateSchema>;

/**
 * PATCH /orders/:orderId/table body — ADR-028 "Masayı Değiştir".
 *
 * Aktif dine_in siparişi aynı tenant içinde BAŞKA bir BOŞ masaya taşır.
 * `tableId` = hedef masa (UUID). order_type DEĞİŞMEZ; sadece `table_id` +
 * snapshot kolonları UPDATE edilir (Karar A/C). Swap/merge kapsam DIŞI.
 */
export const OrderMoveTableRequestSchema = z.object({
  tableId: z.string().uuid(),
});
export type OrderMoveTableRequest = z.infer<typeof OrderMoveTableRequestSchema>;

/**
 * POST /orders/:sourceOrderId/merge body — ADR-029 "Adisyon Birleştir".
 *
 * Kaynak (path'teki :sourceOrderId) dolu masanın adisyonunu, `targetTableId`
 * ile seçilen BAŞKA bir DOLU masanın adisyonuna aktarır: kaynak `order_items`
 * hedef siparişe re-parent edilir, kaynak sipariş terminal (`merged`) olur.
 * `OrderMoveTableRequestSchema` ikizi; alan adı `targetTableId` (hedef DOLU).
 */
export const OrderMergeRequestSchema = z.object({
  targetTableId: z.string().uuid(),
});
export type OrderMergeRequest = z.infer<typeof OrderMergeRequestSchema>;

/**
 * POST /orders/:orderId/items/:itemId/move body — ADR-035 "Ürün-Bazlı Adisyon
 * Taşıma" (tek kalemi başka masanın adisyonuna aktar).
 *
 * `OrderMergeRequestSchema` ile aynı şekil (yalnız hedef masa): kalemin TAMAMI
 * taşınır (adet bölme S2 ile v5.1'e ertelendi → `quantity` alanı YOK). Hedef
 * masada açık adisyon yoksa sunucu otomatik açar (S3) → merge'ün aksine "dolu
 * hedef" ön-koşulu yoktur.
 */
export const OrderItemMoveRequestSchema = z.object({
  targetTableId: z.string().uuid(),
});
export type OrderItemMoveRequest = z.infer<typeof OrderItemMoveRequestSchema>;

export const OrderItemUpdateSchema = z
  .object({
    note: z.string().max(280).nullable().optional(),
    status: z.enum(['cancelled']).optional(),
    isComped: z.boolean().optional(),
    // ── ADR-013 Amendment 3 — kalem detay ekranı ─────────────────────────
    /** Yeni adet. Üst sınır kalem-ekleme ile aynı (99). */
    quantity: z.number().int().positive().max(99).optional(),
    /** Porsiyon değişimi; `null` = porsiyonu kaldır. */
    variantId: z.string().uuid().nullable().optional(),
    /**
     * Satır-içi birim fiyat override (kuruş) — ADR-013 §2 "sunucu fiyat
     * otoritesi" kuralının **DAR İSTİSNASI** (Amd3 K2): yalnız bu `order_items`
     * satırına yazılır, `products.price_cents` DEĞİŞMEZ.
     *
     * **Amd3 K4: ÜST SINIR YOK** (ürün sahibi kararı) — yalnız negatif değer
     * reddedilir (integer kuruş invaryantı). Sapma denetimi audit + gün-sonu
     * raporundadır; parmak hatası (150 yerine 15) BİLİNÇLİ olarak engellenmez.
     * `.max(MAX_UNIT_PRICE_CENTS)` iş-kuralı tavanı DEĞİL — yalnız DB `integer`
     * kolonunun taşmasını (ADR-013 Amendment 5 security-review bulgusu) önler.
     */
    unitPriceCents: z.number().int().nonnegative().max(MAX_UNIT_PRICE_CENTS).optional(),
    /**
     * ADR-032 Amd3 K5 ikizi (bkz. `OrderAddItemsRequestSchema`) — PAKET
     * siparişte kalem silinince/adet azalınca kasa fişi otomatik yeniden
     * basılır. Varsayılan `true`. İstemci aynı "Kaydet" içinde birden fazla
     * kalem yaması gönderiyorsa yalnız SONUNCUDA `true` bırakır, öncekilere
     * `false` geçer — tek ve DOĞRU fiş (canlı bug fix 2026-08-02: önceden her
     * silme kendi (o ana kadar kısmi) fişini basıyordu, N silme = N fiş).
     * Bu alan "boş body" sayılmaz — yalnız side-effect kontrolü, gerçek bir
     * alan değişimi değil.
     */
    printPacking: z.boolean().optional(),
  })
  .refine(
    (v) =>
      v.note !== undefined ||
      v.status !== undefined ||
      v.isComped !== undefined ||
      v.quantity !== undefined ||
      v.variantId !== undefined ||
      v.unitPriceCents !== undefined,
    { message: 'patch:empty_body' },
  );
export type OrderItemUpdate = z.infer<typeof OrderItemUpdateSchema>;

/**
 * ADR-020 K3 (Sprint 12 PR-2) — KDS state machine.
 *
 * KDS state transitions (`PATCH /orders/:orderId/items/:itemId/status`):
 *   sent → preparing → ready
 *   sent → ready (skip preparing, hızlı kalemler için)
 *
 * Bu endpoint **yalnız KDS aksiyonlarını** taşır; void (`cancelled`) ve
 * comp (`isComped`) için ayrı handler `PATCH /orders/:orderId/items/:itemId`
 * (OrderItemUpdateSchema) kullanılır. Kasa-tarafı `served` transition'ı
 * Phase 4'te (`Sprint 13 mobile waiter`) tanımlanacak — burada yok.
 */
export const OrderItemStatusUpdateSchema = z
  .object({
    status: z.enum(['preparing', 'ready']),
  })
  .strict();
export type OrderItemStatusUpdate = z.infer<typeof OrderItemStatusUpdateSchema>;

export const OrderListQuerySchema = z.object({
  status: OrderStatusSchema.optional(),
  tableId: z.string().uuid().optional(),
  storeDate: yyyyMmDd.optional(),
  orderType: OrderTypeSchema.optional(),
});
export type OrderListQuery = z.infer<typeof OrderListQuerySchema>;

// =====================================================================
// ADR-017 — Paket servis (takeaway) akışı
// =====================================================================

/** ADR-017 §2 — takeaway sipariş üç aşaması.
 *  preparing → out_for_delivery → delivered (terminal). */
export const TakeawayStageSchema = z.enum([
  'preparing',
  'out_for_delivery',
  'delivered',
]);
export type TakeawayStage = z.infer<typeof TakeawayStageSchema>;

/** ADR-017 takeaway için planlanan ödeme tipi.
 *  Yalnız nakit/kart: DB enum'undaki `transfer` paket için sunulmaz ve mobil
 *  liste şeması onu tanımaz — tek bir satır bütün kuyruğu okunamaz kılardı
 *  (denetim N-40). */
export const PlannedPaymentTypeSchema = PaymentTypeSchema.extract(['cash', 'card']);
export type PlannedPaymentType = z.infer<typeof PlannedPaymentTypeSchema>;

/** ADR-064 — a discount on the whole bill, as entered: whole percent, or kuruş. */
export const DiscountRuleSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('percent'), value: z.number().int().min(1).max(100) }),
  // Upper bound = the int4 column; more than the bill is DISCOUNT_EXCEEDS_TOTAL.
  z.object({ type: z.literal('amount'), value: z.number().int().min(1).max(2_147_483_647) }),
]);
export type DiscountRuleInput = z.infer<typeof DiscountRuleSchema>;

/**
 * PUT /orders/:id/discount (ADR-064 K6). `null` removes the discount.
 * `expectedTotalCents` is the total on the cashier's screen: if the bill changed in the
 * meantime nothing is written (409 ORDER_TOTAL_CHANGED).
 */
export const OrderDiscountRequestSchema = z.object({
  discount: DiscountRuleSchema.nullable(),
  expectedTotalCents: MoneyCentsSchema,
  /** `false` = a later request of the same save prints the package receipt (Amd 1). */
  printPacking: z.boolean().optional(),
});
export type OrderDiscountRequest = z.infer<typeof OrderDiscountRequestSchema>;

/** ADR-017 §3 — takeaway sipariş oluşturma input'u (POST /orders).
 *  - customerId zorunlu (DB CHECK constraint orders_takeaway_customer_when_takeaway)
 *  - customerAddressId opsiyonel (paketçi gel-al senaryosu için yok); route
 *    handler verilirse müşteri adresinden snapshot çıkarır.
 *  - deliveryNote opsiyonel (ADR §3 — adres yokken bile zorunlu DEĞİL). */
export const CreateTakeawayOrderInputSchema = z.object({
  type: z.literal('takeaway'),
  customerId: z.string().uuid(),
  customerAddressId: z.string().uuid().optional(),
  deliveryNote: z.string().max(500).optional(),
  /**
   * Sipariş-seviyesi not (`orders.note`, 2026-08-03 canlı talep genişlemesi)
   * — `deliveryNote`'tan (kurye/adres tarifi, yalnız paket fişinde "Tarif:")
   * FARKLI: bu genel not dört fiş şablonunun (kitchen/bill/packing/cancel)
   * ÜST BİLGİ bölümünde basılır. Kullanıcı sipariş KAYDEDİLMEDEN (ilk
   * "Kaydet"ten önce) not girebilir — bu durumda oluşturma anında yazılır.
   */
  note: z.string().max(500).optional(),
  plannedPaymentType: PlannedPaymentTypeSchema,
  items: OrderItemCreateInputSchema.array().min(1).max(99),
  /** ADR-064 K7 — managers and cashiers only; the first receipt already shows it. */
  discount: DiscountRuleSchema.optional(),
  /**
   * ADR-013 Amd1 / ADR-039 K1 — deneme-başına idempotency token'ı.
   *
   * OPSİYONEL (Amd1 Karar 5 "opsiyonel-başla"): key göndermeyen eski istemci
   * bugünkü davranışta kalır. Dolu ise sunucu aynı (tenant, key) ile gelen
   * ikinci isteği YENİ sipariş yaratmadan 200 replay ile yanıtlar. Mobil paket
   * akışı için pazarlığa açık değildir: telefon ağı kararsızdır ve retry'da
   * çift sipariş = çift mutfak fişi + çift paket fişi + çift para demektir.
   * `Idempotency-Key` header'ı da kabul edilir (payments/dine_in paritesi).
   */
  idempotencyKey: z.string().uuid().optional(),
});
export type CreateTakeawayOrderInput = z.infer<
  typeof CreateTakeawayOrderInputSchema
>;

/** Discriminated union — Phase 3'te dine_in variant eklenir. */
export const CreateOrderRequestSchema = z.discriminatedUnion('type', [
  CreateTakeawayOrderInputSchema,
]);
export type CreateOrderRequest = z.infer<typeof CreateOrderRequestSchema>;

/** PATCH /orders/:id/takeaway-stage — sadece ileri geçişler.
 *  preparing → out_for_delivery, out_for_delivery → delivered.
 *  Geri dönüş + 'preparing' set yasak (route handler enforce eder). */
/** ADR-067 Amd9 — why less money came back from the door than the platform asked for. */
export const DoorShortReasonSchema = RefundReasonSchema.extract(['not_delivered', 'complaint', 'other']);
export type DoorShortReason = z.infer<typeof DoorShortReasonSchema>;

/** ADR-067 Amd9 — what the courier really brought back for a platform order paid at the door. */
export const DoorCollectedSchema = z
  .object({
    amountCents: PositiveCentsSchema,
    type: PaymentTypeSchema.extract(['cash', 'card']),
    shortReason: DoorShortReasonSchema.optional(),
  })
  .strict();
export type DoorCollected = z.infer<typeof DoorCollectedSchema>;

export const UpdateTakeawayStageInputSchema = z
  .object({
    stage: z.enum(['out_for_delivery', 'delivered']),
    /** Absent → the amount and the type the platform named (phones, older screens). */
    collected: DoorCollectedSchema.optional(),
  })
  .refine((d) => d.collected === undefined || d.stage === 'delivered', { path: ['collected'] });
export type UpdateTakeawayStageInput = z.infer<
  typeof UpdateTakeawayStageInputSchema
>;

/** Takeaway listeleme query — açık paket servis kuyruğu için. */
export const TakeawayListQuerySchema = z
  .object({
    type: z.literal('takeaway'),
    // The queue lists open orders only; filters it cannot honour are refused
    // instead of being silently ignored (audit N-29).
    status: z.literal('open').optional(),
  })
  .strict();
export type TakeawayListQuery = z.infer<typeof TakeawayListQuerySchema>;

/** ADR-017 §4 — order detail response item shape (read model). */
export const OrderItemResponseSchema = z.object({
  id: z.string().uuid(),
  productId: z.string().uuid().nullable(),
  productName: z.string(),
  quantity: z.number().int(),
  unitPriceCents: MoneyCentsSchema,
  lineTotalCents: MoneyCentsSchema,
  notes: z.string().nullable(),
  /** Actor rozeti (ADR-013 §5) — AdisyonPanel "İLHAN · 16:46" chip için.
   *  FK ON DELETE SET NULL sonrası user_id NULL olabilir; createdByName
   *  text snapshot forensic kanıt korur. */
  createdByUserId: z.string().uuid().nullable(),
  createdByName: z.string().nullable(),
});
export type OrderItemResponse = z.infer<typeof OrderItemResponseSchema>;

/** ADR-017 §4 — order detail response (takeaway + dine_in birleşik shape). */
export const OrderResponseSchema = z.object({
  id: z.string().uuid(),
  tenantId: z.string().uuid(),
  type: OrderTypeSchema,
  status: OrderStatusSchema,
  takeawayStage: TakeawayStageSchema.nullable(),
  customerId: z.string().uuid().nullable(),
  customerName: z.string().nullable(),
  customerPhone: z.string().nullable(),
  deliveryAddressSnapshot: z.string().nullable(),
  deliveryNote: z.string().nullable(),
  plannedPaymentType: PlannedPaymentTypeSchema.nullable(),
  items: OrderItemResponseSchema.array(),
  /** Before the discount (ADR-064 K3): `totalCents + discountCents`. */
  subtotalCents: MoneyCentsSchema,
  /** Default 0: a server older than ADR-064 does not send it. */
  discountCents: MoneyCentsSchema.default(0),
  taxCents: MoneyCentsSchema,
  totalCents: MoneyCentsSchema,
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type OrderResponse = z.infer<typeof OrderResponseSchema>;
