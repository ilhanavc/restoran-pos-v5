import type { UserRole } from './user.js';

/**
 * Role-based access control matrix per ADR-002 §6.
 *
 * Pure type module — no HTTP/DB imports, no side effects.
 * Default-deny: any role/action pair not explicitly listed is denied.
 *
 * ABAC (Attribute-Based Access Control) refinements happen in route
 * handlers AFTER this RBAC check passes. ABAC notes are documented
 * inline as comments next to relevant actions.
 */

type Role = UserRole;

export type Action =
  | 'orders.create'
  | 'orders.update' // ABAC: waiter only for own orders (req.user.sub === order.created_by)
  | 'orders.cancel'
  | 'orders.comp'
  | 'orders.move' // ADR-028: aktif dine_in siparişi boş masaya taşı (admin/cashier/waiter; kitchen HARİÇ)
  | 'orders.merge' // ADR-029: dolu masanın adisyonunu başka DOLU masaya aktar/merge (admin/cashier/waiter; kitchen HARİÇ)
  | 'orders.discount' // ADR-064 K6: discount on the whole bill (admin/cashier, no limit; waiter and kitchen excluded)
  | 'orders.read' // ABAC: waiter for own orders; kitchen for kitchen-routed items only
  | 'payments.create'
  // payments.refund: ADR-063 — geri alınamayan ödemenin iadesi (günü geçmiş, paket
  // ya da masası silinmiş). POST /payments/:paymentId/refunds. Yalnız admin.
  | 'payments.refund'
  // payments.void: ADR-033 K6 — aynı-gün operasyonel ödeme düzeltmesi (yanlış tutar/
  // yöntem geri-al → adisyon reopen). POST /payments/:paymentId/void. admin + cashier;
  // waiter/kitchen HARİÇ. refund'dan KASITLI asimetri: void = aynı-gün düzeltme
  // (kasiyer kendi hatasını anında düzeltir), refund = idari para-iade (ADR-063).
  | 'payments.void'
  | 'tables.read'
  | 'tables.manage'
  | 'menu.manage'
  | 'menu.read'
  | 'menu.price.update'
  | 'users.manage'
  | 'users.password.change' // ABAC: non-admin only for self (req.user.sub === target.id)
  // reports.run: v5.1 "ağır rapor" (async üretim / export) rezervi — hiçbir route buna
  // map DEĞİLDİR. Tüm aktif GET rapor endpoint'i (reports/*) reports.read'e map olur
  // (admin + cashier). ADR-002 §6 anchor'ı olarak korunur (ADR-034 B2).
  | 'reports.run'
  | 'reports.read'
  // reports.tips.read: ADR-015 Amd8 K9 (2026-08-11) — GET /reports/tips ADMIN-ONLY.
  // `reports.read`'ten KASITLI ayrım: bahşiş personel geliridir (ciro değil), işletme
  // sahibi dışında görünmemesi ürün sahibi kararıdır. `reports.run`'ı kullanmak
  // REDDEDİLDİ (o eylem v5.1 ağır/async rapor rezervi — semantiğini çalmak matrisi
  // yalanlar). Bu, `reports/` ailesinin tek-tip RBAC'ini bilinçli olarak kıran ilk
  // eylemdir; rbac-parity.test REPORTS_EXCEPTIONS haritası bunu kayıt altına alır.
  | 'reports.tips.read'
  // kds.read: ADR-026 Amd5 K7 (2026-07-26) — SALT-OKUNUR mutfak kuyruğu tüm
  // operasyonel rollere açıldı (admin + kitchen + cashier + waiter). ADR-020 K7'nin
  // "cashier/waiter denied" kısıtı yalnız GET için geri alındı: garson mutfağın
  // sırasını telefonundan görmeli. Yazma (`kds.itemStatusUpdate`) DEĞİŞMEDİ.
  | 'kds.read'
  | 'kds.itemStatusUpdate' // ABAC: kitchen + admin only — Phase 3 KDS item status transitions (ADR-020 K7)
  | 'printer.settings'
  | 'print.bill' // ADR-027 §7e: on-demand adisyon baskısı (admin/cashier/waiter; kitchen HARİÇ)
  | 'tenant.settings' // PATCH semantic — admin only
  | 'tenant.settings.read' // GET semantic — admin + cashier (ADR-002 §6 amendment, Sprint 6 Görev 24)
  | 'audit.read'
  | 'caller.read'
  // caller.log.update: ADR-016 §11 — operatör telefon-popup aksiyonu (çağrıyı kapat /
  // gelen siparişe bağla). PATCH /caller-id/logs/:id/status buna map olur. admin +
  // cashier (telefonu yanıtlayan operatör). ADR-034 Drift-3a: KORU.
  | 'caller.log.update'
  // caller.manage: gelecek istasyon/hat YAPILANDIRMA endpoint'i için REZERVE; admin.
  // Hiçbir mevcut route buna map DEĞİLDİR — operatör popup aksiyonu caller.log.update'e
  // ayrıldı (yapılandırma ≠ operasyonel aksiyon).
  | 'caller.manage';

export type PermissionMap = Readonly<Record<Role, ReadonlySet<Action>>>;

export const PERMISSIONS: PermissionMap = {
  admin: new Set<Action>([
    'orders.create',
    'orders.update',
    'orders.cancel',
    'orders.comp',
    'orders.move',
    'orders.merge',
    'orders.discount',
    'orders.read',
    'payments.create',
    'payments.refund',
    'payments.void',
    'print.bill',
    'tables.read',
    'tables.manage',
    'menu.manage',
    'menu.read',
    'menu.price.update',
    'users.manage',
    'users.password.change',
    'reports.run',
    'reports.read',
    'reports.tips.read', // ADR-015 Amd8 K9 — bahşiş raporu YALNIZ admin
    'kds.read',
    'kds.itemStatusUpdate',
    'printer.settings',
    'tenant.settings',
    'tenant.settings.read',
    'audit.read',
    'caller.read',
    'caller.log.update',
    'caller.manage',
  ]),
  cashier: new Set<Action>([
    'orders.create',
    'orders.update',
    // ADR-027 Amendment 2 (2026-07-20): 'orders.cancel' GERİ KONDU.
    //
    // ADR-034 B2 (2026-07-12) bunu "parasal/operasyonel etki" gerekçesiyle
    // admin-only yapmıştı. Ürün sahibi kararı o gerekçeyi çürütmedi, KAPIYI
    // DEĞİŞTİRDİ: asıl risk "kim iptal ediyor" değil, "PARASI ALINMIŞ adisyon
    // iptal ediliyor" idi. Artık `cancelOrderTx` aktif ödemesi olan adisyonu
    // TÜM roller için reddediyor (ORDER_HAS_PAYMENTS) — bu kontrol ADR-034 B2
    // yazıldığında YOKTU. Parasal koruma rolde değil, para durumunda.
    'orders.cancel',
    'orders.comp', // ABAC: item-toggle (orders.update route) + inline; cashier izinli
    'orders.move',
    'orders.merge',
    'orders.discount', // ADR-064: no limit for the cashier (owner's decision)
    'orders.read',
    'payments.create',
    'payments.void', // ADR-033 K6 / ADR-034 Drift-2a: aynı-gün ödeme düzeltmesi
    'print.bill',
    'tables.read',
    'menu.read',
    'users.password.change',
    'reports.read',
    'kds.read', // ADR-026 Amd5 K7: salt-okunur mutfak kuyruğu (yazma HARİÇ)
    'caller.read',
    'caller.log.update', // ADR-016 §11 / ADR-034 Drift-3a: operatör popup aksiyonu
    'tenant.settings.read',
  ]),
  waiter: new Set<Action>([
    'orders.create',
    'orders.update', // ABAC: only own orders
    // ADR-027 Amendment 2 (2026-07-20) — garson sipariş iptali AÇILDI.
    // ADR-027 K2 ve ADR-008 §7c "garson iptal edemez" kararını geri alır.
    // Ürün sahibi (restoran sahibi) kararı: garson masaya gidip "müşteri gitti /
    // yanlış masaya girdim" durumunu kendi çözebilmeli.
    // KORUMA rolde değil PARA DURUMUNDA: aktif ödemesi olan adisyonu kimse
    // iptal edemez (`ORDER_HAS_PAYMENTS`, cancelOrderTx). Sipariş TÜRÜ kısıtı
    // YOK (paket dahil — ürün sahibi kararı). Sebep zorunlu (mobil UI), audit'e
    // enum olarak yazılır.
    // KABUL EDİLEN RİSK: garson nakit alıp kaydetmeden iptal edebilir — teknik
    // engel yok, görünürlük mutfak iptal fişi + audit ile sağlanır. ADR-027'nin
    // garsona ödeme almayı açan kararıyla aynı risk sınıfı.
    'orders.cancel',
    'orders.move', // ADR-028: masa taşıma parasal-olmayan operasyonel aksiyon (ADR-008 §7e)
    'orders.merge', // ADR-029: adisyon birleştirme parasal-olmayan operasyonel aksiyon (ADR-008 §7e)
    'orders.read', // ABAC: only own orders
    'payments.create', // ADR-027 §7e: mobil operasyonel terminal — garson ödeme alır (refund/comp/iptal HARİÇ)
    'print.bill', // ADR-027 §7e: on-demand adisyon baskısı
    'tables.read',
    'menu.read',
    'users.password.change',
    'kds.read', // ADR-026 Amd5 K7: garson mutfak kuyruğunu GÖRÜR, güncelleyemez
  ]),
  kitchen: new Set<Action>([
    'orders.read', // ABAC: only kitchen-routed items
    'tables.read',
    'menu.read',
    'users.password.change',
    'kds.read',
    'kds.itemStatusUpdate',
  ]),
};

/**
 * RBAC check: does the given role grant the action?
 *
 * Returns true when the role/action pair is allowed by the matrix.
 * ABAC ownership/scoping is enforced separately in the route handler
 * after this check passes.
 */
export function hasPermission(role: Role, action: Action): boolean {
  return PERMISSIONS[role].has(action);
}
