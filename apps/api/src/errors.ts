import { z } from 'zod';
import { RepositoryError, PlatformOrderLockedError } from '@restoran-pos/db';

/**
 * ADR-006: Tüm HTTP hata yanıtları bu zarfı kullanır.
 * `code` makine-okur kararlı; `message_key` UI'da i18n lookup için.
 * Kullanıcıya gösterilen serbest metin asla bu zarfta dönmez.
 */
export interface ErrorEnvelope {
  error: {
    code: string;
    message_key: string;
    details?: unknown;
    /**
     * ADR-040 / code-style §81 — sunucu hatalarında (5xx) Sentry event id.
     * Kullanıcıya i18n mesajıyla birlikte gösterilir; destek bu referansla
     * hatayı Sentry'de bulur. Sentry devre dışıysa alan hiç eklenmez.
     */
    reference?: string;
  };
}

/**
 * Auth katmanına özgü, route handler'ların `next(err)` ile fırlattığı domain hatası.
 * `httpStatus` doğrudan response status'una map edilir; tüm map mantığı `toHttpError`'da.
 */
export class AuthError extends Error {
  constructor(
    public readonly code: string,
    public readonly messageKey: string,
    public readonly httpStatus: number,
    public readonly details?: unknown,
  ) {
    super(code);
    this.name = 'AuthError';
  }
}

/**
 * Domain code → AuthError envelope kısayolu. Tek satırda fırlatma için.
 * `messageKey` `AUTH_MESSAGE_KEYS` sözlüğünde yoksa `error.internal`'a düşer.
 *
 * Tüm route'larda bu helper kullanılır (ADR-006 §5.2 message key registry'sini
 * tek nokta üzerinden tüketir; route'lardaki yerel duplicate'ler kaldırıldı).
 */
export function domainError(
  code: string,
  status: number,
  details?: unknown,
): AuthError {
  return new AuthError(
    code,
    AUTH_MESSAGE_KEYS[code] ?? 'error.internal',
    status,
    details,
  );
}

/**
 * Auth code → i18n `message_key` sözlüğü. Format: `error.<domain>.<camelCase>`
 * (`errors.test.ts` ile garanti edilir).
 *
 * ⚠️ **BU ANAHTARLAR İSTEMCİDE OKUNMUYOR — kullanıcıya görünen metnin kontratı
 * `code`'dur** (ADR-006 §2 Amendment, 2026-10-11/S141). Bu docblock S141'e kadar
 * *"UI tarafında `t(key)` ile çevrilir"* diyordu; **çevrilmiyordu.** S141'de dört
 * istemci tarandı ve `message_key`'i okuyan **tek bir istemci bile** bulunamadı
 * (web `error.{CODE}` arar, mobil kendi kod sabitlerini kullanır, print-agent ve
 * caller-bridge hiç bakmaz); buradaki 98 değerin 98'i de istemci sözlüğünde
 * çözülmüyor. Alan zarfta **geriye-dönük/tavsiye** olarak kalır.
 *
 * 🔑 **Yeni kod eklerken:** buraya girdi eklemek kullanıcıya metin GÖSTERMEZ.
 * Metin için **istemci sözlüğüne `error.{CODE}`** yazılmalı — aksi hâlde sessizce
 * `error._unknown` ("Beklenmeyen hata oluştu") görünür, hata/log YOK.
 */
export const AUTH_MESSAGE_KEYS: Record<string, string> = {
  AUTH_INVALID_CREDENTIALS: 'error.auth.invalidCredentials',
  AUTH_REFRESH_INVALID: 'error.auth.refreshInvalid',
  // 15 DAKİKALIK kovalar: loginStrict / loginVolume (auth.ts) + passwordChange
  // (users.ts). Kullanıcı metni "15 dakika" der ve bu üçü için DOĞRUdur.
  AUTH_RATE_LIMITED: 'error.auth.rateLimited',
  // ADR-002 Amd8 (S141) — taban kova AYRI kod döndürür: penceresi 60 SANİYE,
  // yani "15 dakika sonra deneyin" metni onun için yanıltıcıydı. Emsal:
  // REPORTS_RATE_LIMITED metni de 60 sn'lik penceresi için "1 dakika" der.
  AUTH_BASELINE_RATE_LIMITED: 'error.auth.baselineRateLimited',
  // R7-DOS-01 (Session 94 denetim fix) — /reports rate-limit (ADR-015 hardening).
  REPORTS_RATE_LIMITED: 'error.reports.rateLimited',
  // ADR-038 — `GET /customers/:id/orders` rate-limit (security-reviewer HIGH).
  CUSTOMER_HISTORY_RATE_LIMITED: 'error.customer.historyRateLimited',
  AUTH_CSRF_CHECK_FAILED: 'error.auth.csrfCheckFailed',
  AUTH_TOKEN_INVALID: 'error.auth.tokenInvalid',
  AUTH_BAD_REQUEST: 'error.auth.badRequest',
  AUTH_FORBIDDEN: 'error.auth.forbidden',
  INTERNAL_ERROR: 'error.internal',
  ACCESS_DENIED: 'error.auth.accessDenied',
  // ADR-006 §5.2 user lifecycle codes
  USER_NOT_FOUND: 'error.user.notFound',
  USER_LAST_ADMIN_PROTECTED: 'error.user.lastAdminProtected',
  USER_CANNOT_DELETE_SELF: 'error.user.cannotDeleteSelf',
  // ADR-002 Amd8 (S141) — userDeleteLimiter penceresi 60 SANİYE, bu yüzden
  // paylaşılan "15 dakika" metninden ayrıldı (AUTH_BASELINE_RATE_LIMITED ile
  // aynı gerekçe). passwordChangeLimiter 15 dk olduğu için AYRILMADI.
  USER_DELETE_RATE_LIMITED: 'error.user.deleteRateLimited',
  // ADR-045 PR-2a — deneme fişi ucu iş dışı bir yol: kâğıt/kuyruk/DB şişmesine
  // karşı işletme başına dakikada 10 (security-reviewer, orta bulgu 1).
  RECEIPT_TEST_PRINT_RATE_LIMITED: 'error.settings.receiptTestPrintRateLimited',
  // ADR-006 §5.2 menu/product lifecycle codes (Görev 18)
  MENU_PRODUCT_NOT_FOUND: 'error.menu.productNotFound',
  MENU_CATEGORY_NOT_FOUND: 'error.menu.categoryNotFound',
  // ADR-006 §5.2 menu category lifecycle (Sprint 4 Görev 20 — DELETE guard)
  MENU_CATEGORY_HAS_PRODUCTS: 'error.menu.categoryHasProducts',
  // ADR-006 §5.2 table lifecycle codes (Sprint 4 Görev 19)
  TABLE_NOT_FOUND: 'error.table.notFound',
  TABLE_ALREADY_OCCUPIED: 'error.table.alreadyOccupied',
  // ADR-028 — PATCH /orders/:orderId/table (Masayı Değiştir). Yeni kodlar
  // (TABLE_NOT_FOUND + TABLE_ALREADY_OCCUPIED zaten VAR, reuse edilir):
  //   ORDER_NOT_DINE_IN (409) — takeaway/delivery siparişin masası yok.
  //   ORDER_ALREADY_CLOSED (409) — terminal status (paid|cancelled|void).
  //   TABLE_MOVE_SAME_TABLE (409) — hedef masa = mevcut masa (no-op reddi).
  ORDER_NOT_DINE_IN: 'error.order.notDineIn',
  ORDER_ALREADY_CLOSED: 'error.order.alreadyClosed',
  TABLE_MOVE_SAME_TABLE: 'error.table.moveSameTable',
  // ADR-029 — POST /orders/:sourceOrderId/merge (Adisyon Birleştir). Yeni kodlar
  // (ORDER_NOT_FOUND + ORDER_NOT_DINE_IN + ORDER_ALREADY_CLOSED zaten VAR, reuse):
  //   MERGE_SAME_ORDER (409) — hedef masa = kaynak siparişin masası (no-op reddi).
  //   MERGE_TARGET_NOT_OCCUPIED (409) — hedef masa boş (Masayı Değiştir kullan).
  //   ORDER_HAS_PAYMENTS (409) — kaynak veya hedefte ödeme kaydı var (K3).
  MERGE_SAME_ORDER: 'error.order.mergeSameOrder',
  MERGE_TARGET_NOT_OCCUPIED: 'error.order.mergeTargetNotOccupied',
  ORDER_HAS_PAYMENTS: 'error.order.hasPayments',
  // ADR-064 K7 — merge and item move, a discount on either bill.
  ORDER_HAS_DISCOUNT: 'error.order.hasDiscount',
  // ADR-067 K2 — items, discount, customer, merge and cancel of a delivery platform's order.
  PLATFORM_ORDER_LOCKED: 'error.order.platformLocked',
  // ADR-067 K3 — how the money at the door is paid is not known yet.
  PLATFORM_PAYMENT_UNCLEAR: 'error.order.platformPaymentUnclear',
  // ADR-067 K5 — the platform cancelled it: a manager closes the package, it is not "delivered".
  PLATFORM_ORDER_CANCELLED: 'error.order.platformCancelled',
  // ADR-067 PR-4b — deciding on a platform order (`/platform-orders/*`).
  PLATFORM_ORDER_NOT_FOUND: 'error.order.platformNotFound',
  PLATFORM_ORDER_NOT_PENDING: 'error.order.platformNotPending',
  PLATFORM_REASON_NOT_ALLOWED: 'error.order.platformReasonNotAllowed',
  // ADR-067 PR-5 — the shops on the delivery platforms (`/platform-connections/*`).
  DELIVERY_CONNECTION_NOT_FOUND: 'error.delivery.connectionNotFound',
  DELIVERY_KEY_REFUSED: 'error.delivery.keyRefused',
  DELIVERY_NOT_VERIFIED: 'error.delivery.notVerified',
  DELIVERY_PRINTER_OFFLINE: 'error.delivery.printerOffline',
  DELIVERY_PLATFORM_UNREACHABLE: 'error.delivery.platformUnreachable',
  DELIVERY_RATE_LIMITED: 'error.delivery.rateLimited',
  DELIVERY_SHOP_FIXED: 'error.delivery.shopFixed',
  DELIVERY_PRODUCT_NOT_FOUND: 'error.delivery.productNotFound',
  DELIVERY_PRODUCT_CHANGED: 'error.delivery.productChanged',
  DELIVERY_SHOP_NOT_OPEN: 'error.delivery.shopNotOpen',
  PLATFORM_ORDER_STILL_OPEN: 'error.platformOrder.stillOpen',
  PLATFORM_SLIP_PRINTING: 'error.platformOrder.slipPrinting',
  DELIVERY_SHOP_UNAVAILABLE: 'error.delivery.shopUnavailable',
  DELIVERY_STORE_NOT_FOUND: 'error.delivery.storeNotFound',
  REFUND_TYPE_MISMATCH: 'error.payment.refundTypeMismatch',
  // ADR-064 K6 — PUT /orders/:id/discount.
  DISCOUNT_EXCEEDS_TOTAL: 'error.order.discountExceedsTotal',
  ORDER_TOTAL_CHANGED: 'error.order.totalChanged',
  // ADR-035 — POST /orders/:orderId/items/:itemId/move (Ürün-Bazlı Adisyon
  // Taşıma). Reuse: ORDER_NOT_FOUND · ORDER_ITEM_NOT_FOUND (S12 ikinci istek) ·
  // ORDER_NOT_DINE_IN (S1) · ORDER_ALREADY_CLOSED · ORDER_ITEM_ALREADY_PAID
  // (S5) · ORDER_TOTAL_BELOW_PAID (ADR-014 Amd3) · TABLE_NOT_FOUND. Yeni:
  //   ITEM_MOVE_SAME_ORDER (409) — hedef masa = kalemin kendi masası (no-op).
  //   ORDER_ITEM_NOT_MOVABLE (409) — iptal edilmiş kalem taşınamaz (S6/S7).
  //   ORDER_MOVE_CROSS_DAY (409) — kaynak/hedef farklı iş günü (S10; gün
  //     cirosu kaymasın). Adlandırma PAYMENT_VOID_CROSS_DAY paritesi.
  ITEM_MOVE_SAME_ORDER: 'error.order.itemMoveSameOrder',
  ORDER_ITEM_NOT_MOVABLE: 'error.order.itemNotMovable',
  ORDER_MOVE_CROSS_DAY: 'error.order.moveCrossDay',
  // Session 78 (task_7f45a99d) — sipariş 404'ü. Registry'de eksikti; orders.ts +
  // payments.ts'teki 19 domainError('ORDER_NOT_FOUND', 404) çağrısı message_key
  // olarak generic 'error.internal' basıyordu (code alanı zaten doğruydu).
  ORDER_NOT_FOUND: 'error.order.notFound',
  // Session 78 (task_56cd16fe) — registry-completeness: kalan 9 domainError kodu
  // eklendi (generic 'error.internal' fallback sınıfı kapandı). Generic'ler
  // toHttpError kanonik anahtarlarıyla HİZALI (aynı kod → aynı message_key,
  // kaynağı domainError veya RepositoryError olsun): VALIDATION_ERROR (ZodError
  // dalı), RESOURCE_NOT_FOUND (not_found dalı), ORDER_INVARIANT_VIOLATED (check
  // dalı). Order-domain olanlar error.order.<camelCase>. errors.test.ts
  // kaynak-tarama lint testi bu sınıfı kalıcı kapatır.
  INVALID_STATE: 'error.order.invalidState',
  INVALID_TRANSITION: 'error.order.invalidTransition',
  NOT_TAKEAWAY: 'error.order.notTakeaway',
  ORDER_ITEM_NOT_FOUND: 'error.order.itemNotFound',
  PRODUCT_INACTIVE: 'error.order.productInactive',
  PRODUCT_NOT_FOUND: 'error.order.productNotFound',
  ORDER_INVARIANT_VIOLATED: 'error.db.checkConstraint',
  RESOURCE_NOT_FOUND: 'error.resource.notFound',
  VALIDATION_ERROR: 'error.validation.failed',
  // ADR-006 §5.2 area lifecycle codes (Sprint 5 Görev 23, ADR-009 Karar 4)
  AREA_NOT_FOUND: 'error.area.notFound',
  AREA_NAME_ALREADY_EXISTS: 'error.area.nameAlreadyExists',
  AREA_SYNC_OCCUPIED: 'error.area.syncOccupied',
  // ADR-009 Amendment 2026-06-30 Karar C(a) — bölge-silme guard. Bölgede
  // aktif-siparişli masa varsa DELETE engellenir (409). Açık adisyonun
  // bölgesiz orphan'a düşüp tahtadan kaybolmasını önler.
  AREA_HAS_ACTIVE_TABLES: 'error.area.hasActiveTables',
  // ADR-006 §5.2 attribute groups codes (Sprint 8c PR-F1, ADR-012)
  ATTRIBUTE_GROUP_NOT_FOUND: 'error.attribute.groupNotFound',
  ATTRIBUTE_GROUP_NAME_ALREADY_EXISTS: 'error.attribute.groupNameDuplicate',
  ATTRIBUTE_OPTION_NOT_FOUND: 'error.attribute.optionNotFound',
  ATTRIBUTE_OPTION_NAME_ALREADY_EXISTS: 'error.attribute.optionNameDuplicate',
  ATTRIBUTE_OPTION_DEFAULT_INVALID: 'error.attribute.optionDefaultInvalid',
  // ADR-013 §10 (PR-6) order item attribute resolution
  MISSING_REQUIRED_ATTRIBUTE: 'error.order.missingRequiredAttribute',
  INVALID_ATTRIBUTE_SELECTION: 'error.order.invalidAttributeSelection',
  // ADR-013 §11 — variant ownership check
  VARIANT_NOT_FOUND: 'error.order.variantNotFound',
  // ADR-014 (PR-7) — payments
  COMP_ITEM_IN_PAYMENT: 'error.payment.compItemInPayment',
  ORDER_ITEM_ALREADY_PAID: 'error.payment.orderItemAlreadyPaid',
  PAYMENT_QTY_EXCEEDS_ORDER_ITEM: 'error.payment.qtyExceedsOrderItem',
  // ADR-014 §9 Karar 9.6 — sipariş iptali
  ORDER_CANCEL_NOT_ALLOWED: 'error.order.cancelNotAllowed',
  // ADR-017 / audit N-15 — out-for-delivery takeaway cannot be cancelled
  // through any path (last-item void, PATCH /orders/:id).
  TAKEAWAY_CANCEL_NOT_PREPARING: 'error.order.takeawayCancelNotPreparing',
  // ADR-014 §10 Karar 10.4 — Mod B "Masayı Kapat"
  PAYMENT_INSUFFICIENT_FOR_CLOSE: 'error.payment.insufficientForClose',
  // ADR-014 §12 — /payments *_close overpaid (ödenen > sipariş toplamı).
  // S105: artık kapatmayan (`operation='pay'`) ödemelerde de tavan — fazla
  // tahsilat tüm yollarda reddedilir.
  PAYMENT_EXCEEDS_TOTAL: 'error.payment.exceedsTotal',
  // Denetim N-01 — kalem bazlı ödemede tutar ≠ seçilen kalemlerin bedeli.
  PAYMENT_ITEMS_MISMATCH: 'error.payment.itemsMismatch',
  // Denetim N-02 — aynı tekrar anahtarı farklı bir ödemeyle geldi.
  IDEMPOTENCY_KEY_REUSED: 'error.payment.idempotencyKeyReused',
  // The payment of this key was taken back (ADR-033): not a success, and not a new payment.
  PAYMENT_REPLAY_VOIDED: 'error.payment.replayVoided',
  // Denetim N-16 — masası silinmiş adisyon yeniden açılamaz.
  PAYMENT_VOID_TABLE_DELETED: 'error.payment.voidTableDeleted',
  // S105 (ADR-014 Amd1 K3 revizyonu) — kalem ikram/silme adisyon toplamını
  // tahsil edilen tutarın ALTINA düşüremez; önce ödeme iptali gerekir.
  ORDER_TOTAL_BELOW_PAID: 'error.order.totalBelowPaid',
  // ADR-033 — POST /payments/:paymentId/void (aynı-gün ödeme void + reopen).
  // TABLE_ALREADY_OCCUPIED zaten VAR (reuse) — reopen'da masa dolu → tam rollback.
  //   PAYMENT_NOT_FOUND (404) — payment yok / cross-tenant.
  //   PAYMENT_ALREADY_VOIDED (409) — çift void reddi.
  //   PAYMENT_VOID_CROSS_DAY (409) — order.store_date < bugün → iade (ADR-063).
  //   PAYMENT_VOID_ORDER_TERMINAL (409) — order cancelled/void/merged.
  //   PAYMENT_VOID_TAKEAWAY_UNSUPPORTED (409) — reopen yalnız dine_in (K5).
  PAYMENT_NOT_FOUND: 'error.payment.notFound',
  PAYMENT_ALREADY_VOIDED: 'error.payment.alreadyVoided',
  PAYMENT_VOID_CROSS_DAY: 'error.payment.voidCrossDay',
  PAYMENT_VOID_ORDER_TERMINAL: 'error.payment.voidOrderTerminal',
  PAYMENT_VOID_TAKEAWAY_UNSUPPORTED: 'error.payment.voidTakeawayUnsupported',
  // ADR-063 — POST /payments/:paymentId/refunds.
  //   REFUND_SAME_DAY (409) — bugünün masa siparişi → geri alma kullanılır.
  //   REFUND_ORDER_NOT_PAID (409) — adisyon kapanmamış.
  //   REFUND_EXCEEDS_PAID (409) — iadelerin toplamı ödemeyi aşar.
  //   PAYMENT_VOID_HAS_REFUND (409) — iadesi olan ödeme geri alınamaz.
  REFUND_SAME_DAY: 'error.payment.refundSameDay',
  REFUND_ORDER_NOT_PAID: 'error.payment.refundOrderNotPaid',
  REFUND_EXCEEDS_PAID: 'error.payment.refundExceedsPaid',
  PAYMENT_VOID_HAS_REFUND: 'error.payment.voidHasRefund',
  // ADR-017 Amd4 K3 — takeaway is paid only at the delivered stage; every
  // generic payment/close path (POST /payments, PATCH status=paid) → 409.
  TAKEAWAY_PAYMENT_AT_DELIVERY_ONLY: 'error.payment.takeawayAtDeliveryOnly',
  // ADR-020 K3 (Sprint 12 PR-2) — KDS state machine geçersiz transition.
  // sent → preparing → ready (skip preparing OK). Diğer geçişler 422.
  ORDER_ITEM_INVALID_STATUS_TRANSITION:
    'error.order.itemInvalidStatusTransition',
  // ADR-006 §5.2 tenant settings codes (Sprint 6 Görev 24)
  // SETTINGS_NOT_FOUND defansif (404) — seed garantili olduğundan normal akışta tetiklenmez.
  // SETTINGS_INVALID_TIMEZONE (400) — DB trigger validate_timezone IANA olmayan TZ reject eder.
  SETTINGS_NOT_FOUND: 'error.settings.notFound',
  SETTINGS_INVALID_TIMEZONE: 'error.settings.invalidTimezone',
  // ADR-016 §11 — Customers + Caller ID
  CUSTOMER_NOT_FOUND: 'error.customer.notFound',
  // Session 53 — PATCH /orders/:id/customer; kara listedeki müşteri reddi.
  CUSTOMER_BLACKLISTED: 'error.customer.blacklisted',
  // Session 53 — Migration 028 CHECK defansı; takeaway müşteri kaldırma reddi.
  TAKEAWAY_CUSTOMER_REQUIRED: 'error.order.takeawayCustomerRequired',
  PHONE_INVALID: 'error.customer.phoneInvalid',
  PHONE_NOT_FOUND: 'error.customer.phoneNotFound',
  PHONE_ALREADY_EXISTS: 'error.customer.phoneAlreadyExists',
  CUSTOMER_LAST_PHONE_REQUIRED: 'error.customer.lastPhoneRequired',
  CUSTOMER_ADDRESS_NOT_FOUND: 'error.customer.addressNotFound',
  INVALID_PHONE: 'error.customer.phoneInvalid',
  BRIDGE_TOKEN_INVALID: 'error.bridge.tokenInvalid',
  TENANT_HEADER_INVALID: 'error.bridge.tenantHeaderInvalid',
  // GUV-3 (DD triyajı A) — bridge /incoming rate-limit (KVKK/DoS). Token
  // sızarsa sınırsız call_logs PII enjeksiyonu/DoS'u yavaşlatır.
  BRIDGE_RATE_LIMITED: 'error.bridge.rateLimited',
  CALL_LOG_NOT_FOUND: 'error.callerId.logNotFound',
  CALL_LOG_INVALID_STATUS: 'error.callerId.invalidStatus',
  // PR-8c-3 — Excel import preview cache hataları
  IMPORT_PREVIEW_NOT_FOUND: 'error.customer.importPreviewNotFound',
  IMPORT_PREVIEW_EXPIRED: 'error.customer.importPreviewExpired',
  IMPORT_PREVIEW_FORBIDDEN: 'error.customer.importPreviewForbidden',
  // ADR-021 (Sprint 14 PR-4a) — CSV export 100k row cap aşımı.
  // Client error: range daralt + tekrar dene. 413 değil çünkü request body
  // değil, response büyüklüğü; 400 (RFC 9110 §15.5.1) semantik olarak doğru.
  REPORT_TOO_LARGE: 'error.report.tooLarge',
  // ADR-037 — denetim günlüğü okuma endpoint'i (GET /audit-logs).
  //   INVALID_CURSOR (400) — opak keyset cursor çözülemedi; sessizce başa
  //     sarmak yerine hata: kullanıcı yanlış sayfayı okuduğunu fark etmeli.
  //   ENTITY_TYPE_REQUIRED (400) — `entityId` tek başına gönderildi;
  //     `tenant_entity_idx` leading kolonu `entity_type` (K3).
  //   INVALID_DATE_RANGE (400) — `from > to`.
  //   AUDIT_RATE_LIMITED (429) — 60 istek/dk/IP (K5, toplu sıyırma yavaşlatma).
  INVALID_CURSOR: 'error.audit.invalidCursor',
  ENTITY_TYPE_REQUIRED: 'error.audit.entityTypeRequired',
  INVALID_DATE_RANGE: 'error.audit.invalidDateRange',
  AUDIT_RATE_LIMITED: 'error.audit.rateLimited',
  // ADR-004 Amendment 1 (Session 63 PR-2) — Print Agent result callback.
  // 404: jobId tenant scope'unda yok. 400: result POST geldi ama job
  // `printing` durumda değil ve idempotent no-op koşuluna da uymuyor
  // (ör. queued/retry/failed durumda result almak).
  PRINT_JOB_NOT_FOUND: 'error.print.jobNotFound',
  PRINT_JOB_NOT_IN_PRINTING_STATE: 'error.print.jobNotInPrintingState',
  // ADR-004 Amendment 2 (Session 62 PR-3a) — Print Agent auth backbone.
  // AUTH_TOKEN_MISSING (401) — Authorization header yok / Bearer prefix yok.
  // AGENT_REVOKED (401) — JWT geçerli ama agents.revoked_at IS NOT NULL.
  // AGENT_FINGERPRINT_CONFLICT (409) — aynı device fingerprint başka tenant'ta.
  //   🚫 DEPRECATED / ULAŞILAMAZ (ADR-041 Amd7 K6, mig 064): bu kodu döndüren
  //   tek dal silindi. Sorgu artık tenant-scoped olduğu için tenant-ötesi
  //   fingerprint hiç görülmez; aynı fingerprint farklı tenant'ta artık
  //   BAŞARIYLA kaydolur (DB kısıtı zaten `UNIQUE (tenant_id,
  //   device_fingerprint)` — global değil). Katalogdan SİLİNMEDİ: kod istemci
  //   sözleşmesinin parçasıdır ve eski bir print-agent sürümü hâlâ tanıyor
  //   olabilir. **Yeni kullanım EKLENMEZ.**
  // AUTH_TOKEN_INVALID / AUTH_REFRESH_INVALID zaten ADR-002 §2'den reuse.
  AUTH_TOKEN_MISSING: 'error.auth.tokenMissing',
  AGENT_REVOKED: 'error.printAgent.revoked',
  AGENT_FINGERPRINT_CONFLICT: 'error.printAgent.fingerprintConflict',
  // ADR-032 Amendment 2 — yazıcı yönetim ekranı (admin).
  //   PRINTER_NOT_FOUND (404) — yazıcı yok / cross-tenant (enumeration sızmaz).
  //   PRINTER_CATEGORY_NOT_KITCHEN (409) — mutfağa gitmeyen (kitchen_print=false)
  //     kategoriye istasyon ataması reddi (yazıcı paneli yalnız mutfak kategorisi).
  //   PRINTER_STATION_MISMATCH (409) — istasyon, hedef yazıcının bildirdiği iş
  //     türleri arasında değil. UI bunu zaten kısıtlar; uç kısıtlamayınca kasa
  //     yazıcısının id'siyle 'grill' ataması kabul edilip audit'e yanıltıcı
  //     entity_id yazılabiliyordu (ADR-024 inkâr-edilemezlik). Yalnız
  //     declared_kinds DOLU iken uygulanır — NULL (bekleyen/filtresiz yazıcı)
  //     serbesttir, çünkü K2 gereği declared_kinds gözlemdir, otorite değil.
  // ADR-032 Amendment 4 — "Yazdır" butonunda hedef yazıcı seçimi.
  //   PRINTER_REVOKED (409) — hedef olarak seçilen yazıcı devre dışı bırakılmış
  //     (agents.revoked_at IS NOT NULL). Basamayacak bir yazıcıya iş hedeflemek
  //     sessizce sonsuza dek kuyrukta bekleyen bir job üretirdi. Çevrimdışı
  //     hedef bu hatayı VERMEZ (2xx; iş bekler — kuyruk felsefesi).
  PRINTER_NOT_FOUND: 'error.printer.notFound',
  PRINTER_CATEGORY_NOT_KITCHEN: 'error.printer.categoryNotKitchen',
  PRINTER_STATION_MISMATCH: 'error.printer.stationMismatch',
  PRINTER_REVOKED: 'error.printer.revoked',
  // ADR-004 Amd14 K1 — iptal ucu idempotent DEĞİL: zaten iptal edilmiş
  // yazıcıyı tekrar iptal etmek 409 verir. Gerekçe: iptal operasyonel bir
  // karar ve "zaten kapalıydı" bilgisi yöneticiye gösterilmeli; sessiz 200
  // "ben kapattım" yanılgısı üretirdi.
  PRINTER_ALREADY_REVOKED: 'error.printer.alreadyRevoked',
  PRINTER_NOT_REMOVABLE: 'error.printer.notRemovable',
  // ADR-004 Amd14 K2 — iptal edilmiş `device_fingerprint` yeniden kaydolamaz.
  // Bu kod PRINT-AGENT'a döner (tarayıcıya değil): kurulu exe'nin log'unda
  // "bu cihaz iptal edilmiş" görünsün, sessizce yeniden kaydolmasın.
  AGENT_FINGERPRINT_REVOKED: 'error.agent.fingerprintRevoked',
  // ADR-004 Amd14 K1 — `/unrevoke` revoke ile simetrik: zaten aktif bir
  // yaziciyi geri almaya calismak 409 verir ("geri aldim" yanilgisi yok).
  PRINTER_NOT_REVOKED: 'error.printer.notRevoked',
  // ADR-053 K3.8 — 403 on a write while the tenant's subscription is `locked`
  // (`SUBSCRIPTION_LOCKED_ERROR_CODE`, shared-types). The gate that throws it
  // and the web/mobile Turkish texts arrive with PR-2 / PR-5.
  SUBSCRIPTION_LOCKED: 'error.subscription.locked',
  // ADR-053 K9.1 — 429 when a TRIAL tenant exceeds its per-minute write quota
  // (`authenticate()`); Turkish web/mobile text arrives with PR-5, like the above.
  TRIAL_RATE_LIMITED: 'error.subscription.trialRateLimited',
  // ADR-055 K7 — 403 when a TRIAL tenant would exceed its customers/products/
  // users/tables quota (`subscriptions/trial-quota.ts`); details `{ kind, limit }`.
  TRIAL_QUOTA_EXCEEDED: 'error.subscription.trialQuotaExceeded',
  // ADR-004 Amd15 K5 — "Tekrar bas" on a job that is not a cancelled
  // kitchen-station ticket from the last 24 h (409). K4 — per-user reprint
  // quota, 30/min (429). Turkish web texts arrive with PR-3.
  PRINT_ALERT_NOT_REPRINTABLE: 'error.printAlert.notReprintable',
  PRINT_ALERT_RATE_LIMITED: 'error.printAlert.rateLimited',
  // ADR-055 PR-2 — self-service signup (`/signup`, `/signup/verify`). The web
  // Turkish texts (`error.{CODE}`) arrive with the signup pages (PR-5).
  // 429 from any K5.1 signup bucket (IP hourly/daily, same email, global, verify).
  SIGNUP_RATE_LIMITED: 'error.signup.rateLimited',
  // 409 — the accepted text versions are not the current ones (ADR-055 Amd
  // 2026-12-03 (b): the one allowed exception to the identical 202; "refresh the page").
  SIGNUP_CONSENT_STALE: 'error.signup.consentStale',
  // 422 — disposable email domain (K1.4 / K5.3: said openly, it is about a service).
  SIGNUP_EMAIL_DISPOSABLE: 'error.signup.emailDisposable',
  // 400 — verification link unknown, expired, already used or malformed (one code for all).
  SIGNUP_LINK_INVALID: 'error.signup.linkInvalid',
  // 413 — signup body over the route's own 8 KB limit (K5.1).
  SIGNUP_BODY_TOO_LARGE: 'error.signup.bodyTooLarge',
  // ADR-061 — emailed account links. The web texts arrive with its PR-2.
  // 400 — link unknown, expired, used, voided or for another purpose (one code for all).
  ACCOUNT_LINK_INVALID: 'error.accountLink.invalid',
  // 429 — any hourly/daily bucket of the reset / email-change endpoints.
  ACCOUNT_LINK_RATE_LIMITED: 'error.accountLink.rateLimited',
  // 409 — the address already belongs to another user of the same business.
  USER_EMAIL_ALREADY_EXISTS: 'error.user.emailAlreadyExists',
  // 503 — email sending is off or refused: nobody is told "we sent it".
  EMAIL_UNAVAILABLE: 'error.email.unavailable',
  // 409 — an admin's address changes only through the link mailed to the new one.
  USER_EMAIL_CHANGE_REQUIRES_CONFIRMATION: 'error.user.emailChangeRequiresConfirmation',
  // 403 — wrong own password while changing the address (the session itself is valid).
  USER_CURRENT_PASSWORD_INVALID: 'error.user.currentPasswordInvalid',
  // ADR-062 — two-step sign-in. The web texts arrive with its PR-2.
  // 403 — right password, the mailed code is still missing; details `{ challenge }`.
  AUTH_CODE_REQUIRED: 'error.auth.codeRequired',
  // 400 — wrong code, tries left.
  LOGIN_CODE_INVALID: 'error.auth.loginCodeInvalid',
  // 400 — expired, used, unknown or out of tries: sign in again.
  LOGIN_CHALLENGE_EXPIRED: 'error.auth.loginChallengeExpired',
  // 429 — too many codes mailed to this user (5/hour, 15/day).
  LOGIN_CODE_RATE_LIMITED: 'error.auth.loginCodeRateLimited',
  // 403 — K5: this action needs the caller's own password, none was sent.
  USER_CURRENT_PASSWORD_REQUIRED: 'error.user.currentPasswordRequired',
  // ADR-065 PR-3 — platform admin identity. The web texts arrive with its PR-5.
  // 401 — wrong e-mail, password or code, a used code, or a locked account: never told apart.
  PLATFORM_INVALID_CREDENTIALS: 'error.platform.invalidCredentials',
  // 401 — no session, or it ended (30 min idle, 8 h, signed out, account reset).
  PLATFORM_SESSION_INVALID: 'error.platform.sessionInvalid',
  // 403 — the request does not come from the screen's own page (K4.2).
  PLATFORM_ORIGIN_REJECTED: 'error.platform.originRejected',
  // 400 — set-up link unknown, used or expired (one code for all).
  PLATFORM_LINK_INVALID: 'error.platform.linkInvalid',
  // 400 — the sealed secret does not belong to this link: reload the page.
  PLATFORM_SETUP_STALE: 'error.platform.setupStale',
  // 400 — wrong first code during set-up; nothing was written.
  PLATFORM_CODE_INVALID: 'error.platform.codeInvalid',
  // 429 — any /platform bucket.
  PLATFORM_RATE_LIMITED: 'error.platform.rateLimited',
  // 413 — body over the router's own 8 KB limit.
  PLATFORM_BODY_TOO_LARGE: 'error.platform.bodyTooLarge',
  // ADR-065 PR-4 — `PLATFORM_` + refusal code of `subscriptions/service.ts` (K6.6).
  PLATFORM_INVALID_REFERENCE: 'error.platform.invalidReference',
  PLATFORM_REFERENCE_IS_IBAN: 'error.platform.referenceIsIban',
  PLATFORM_INVALID_AMOUNT: 'error.platform.invalidAmount',
  PLATFORM_INVALID_DAYS: 'error.platform.invalidDays',
  PLATFORM_INVALID_DATE: 'error.platform.invalidDate',
  PLATFORM_PERIOD_IN_PAST: 'error.platform.periodInPast',
  PLATFORM_PERIOD_TOO_FAR: 'error.platform.periodTooFar',
  PLATFORM_TENANT_NOT_FOUND: 'error.platform.tenantNotFound',
  PLATFORM_LIVE_TENANT: 'error.platform.liveTenant',
  PLATFORM_COMPLIMENTARY: 'error.platform.complimentary',
  PLATFORM_ACTION_NOT_ALLOWED: 'error.platform.actionNotAllowed',
  PLATFORM_PERIOD_SHORTENED: 'error.platform.periodShortened',
  PLATFORM_TRIAL_SHORTENED: 'error.platform.trialShortened',
  PLATFORM_REFERENCE_USED: 'error.platform.referenceUsed',
  PLATFORM_STATE_CHANGED: 'error.platform.stateChanged',
  PLATFORM_REQUEST_MISMATCH: 'error.platform.requestMismatch',
  // ADR-066 K3 — data export of a business (`/account/exports`).
  EXPORT_NOT_AVAILABLE: 'error.export.notAvailable',
  EXPORT_IN_PROGRESS: 'error.export.inProgress',
  EXPORT_LIMIT_REACHED: 'error.export.limitReached',
  EXPORT_NOT_FOUND: 'error.export.notFound',
  EXPORT_NOT_READY: 'error.export.notReady',
  EXPORT_EXPIRED: 'error.export.expired',
  EXPORT_DOWNLOAD_LIMIT_REACHED: 'error.export.downloadLimitReached',
};

/**
 * Tek error → HTTP envelope mapper. Hiçbir zaman fırlatmaz, daima
 * `{status, body}` döner. Bilinmeyen hata 500 INTERNAL_ERROR'a düşer.
 */
export function toHttpError(err: unknown): {
  status: number;
  body: ErrorEnvelope;
} {
  if (err instanceof AuthError) {
    return {
      status: err.httpStatus,
      body: {
        error: {
          code: err.code,
          message_key: err.messageKey,
          ...(err.details !== undefined && { details: err.details }),
        },
      },
    };
  }

  if (err instanceof PlatformOrderLockedError) {
    return {
      status: 409,
      body: { error: { code: err.code, message_key: AUTH_MESSAGE_KEYS[err.code] ?? 'error.internal' } },
    };
  }

  // Audit N-85 — an amount past the INTEGER column (PostgreSQL 22003), from any
  // write that adds up money: nothing was written, and repeating the same input
  // cannot work. A 5xx would make clients resend it.
  if (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: unknown }).code === '22003'
  ) {
    return {
      status: 400,
      body: {
        error: {
          code: 'AMOUNT_OUT_OF_RANGE',
          message_key: 'error.validation.failed',
        },
      },
    };
  }

  if (err instanceof RepositoryError) {
    switch (err.cause) {
      case 'unique':
        return {
          status: 409,
          body: {
            error: {
              code: err.messageKey ?? 'RESOURCE_CONFLICT',
              message_key: 'error.resource.conflict',
              ...(err.detail !== undefined && {
                details: { field: err.detail },
              }),
            },
          },
        };
      case 'foreign_key': {
        const fkStatus = err.messageKey === 'TABLE_NOT_FOUND' ? 404 : 409;
        return {
          status: fkStatus,
          body: {
            error: {
              code: err.messageKey ?? 'RESOURCE_CONFLICT',
              message_key: err.messageKey
                ? `error.resource.${err.messageKey.toLowerCase()}`
                : 'error.resource.foreignKeyViolation',
            },
          },
        };
      }
      case 'check':
        return {
          status: 409,
          body: {
            error: {
              code: 'ORDER_INVARIANT_VIOLATED',
              message_key: err.messageKey ?? 'error.db.checkConstraint',
              ...(err.detail !== undefined && {
                details: { constraint: err.detail },
              }),
            },
          },
        };
      case 'not_found':
        return {
          status: 404,
          body: {
            error: {
              code: 'RESOURCE_NOT_FOUND',
              message_key: 'error.resource.notFound',
            },
          },
        };
      case 'not_null':
      case 'unknown':
      default:
        return {
          status: 500,
          body: {
            error: { code: 'INTERNAL_ERROR', message_key: 'error.internal' },
          },
        };
    }
  }

  if (err instanceof z.ZodError) {
    const fields: Record<string, string> = {};
    for (const issue of err.issues) {
      const path = issue.path.join('.');
      fields[path || '_'] = issue.message;
    }
    return {
      status: 400,
      body: {
        error: {
          code: 'VALIDATION_ERROR',
          message_key: 'error.validation.failed',
          details: { fields },
        },
      },
    };
  }

  // Denetim N-115 — sınırı aşan gövde istemci hatasıdır, sunucu arızası değil.
  if (
    typeof err === 'object' &&
    err !== null &&
    (err as { type?: unknown }).type === 'entity.too.large'
  ) {
    return {
      status: 413,
      body: {
        error: {
          code: 'REQUEST_TOO_LARGE',
          message_key: 'error.request.tooLarge',
        },
      },
    };
  }

  if (isMalformedBodyError(err) || isUnreadableBodyError(err)) {
    return {
      status: 400,
      body: {
        error: {
          code: 'MALFORMED_REQUEST_BODY',
          message_key: 'error.request.malformedBody',
        },
      },
    };
  }

  return {
    status: 500,
    body: { error: { code: 'INTERNAL_ERROR', message_key: 'error.internal' } },
  };
}

/**
 * `express.json()` bozuk JSON gövdesinde `type: 'entity.parse.failed'` taşıyan
 * bir `SyntaxError` fırlatır (body-parser / http-errors nesnesi). Kendi hata
 * sınıflarımızdan biri olmadığı için `instanceof` ile ayırt edilemez; `type`
 * alanına bakılır. Bu bir İSTEMCİ hatasıdır — fallback 500'e düşerse istemci
 * geçerli bir "geçersiz istek" yanıtını "sunucu çöktü" gibi gösterir.
 */
function isMalformedBodyError(err: unknown): boolean {
  if (!(err instanceof SyntaxError)) return false;
  const { type } = err as SyntaxError & { type?: unknown };
  return type === 'entity.parse.failed';
}

/**
 * The body never became text: corrupt or truncated compression, an unknown
 * content encoding or charset, a connection cut mid-body. body-parser marks
 * exactly these with `expose: true` next to 400/415; `status` alone is not
 * enough, an upstream client error can carry a 4xx too and that one is ours.
 */
function isUnreadableBodyError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const { expose, status } = err as Error & { expose?: unknown; status?: unknown };
  return expose === true && (status === 400 || status === 415);
}
