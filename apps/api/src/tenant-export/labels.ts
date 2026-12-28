/**
 * Turkish words the export file writes instead of a stored code (ADR-066 K3.2),
 * keyed by `table.column`. A test compares them with the database's own lists.
 */
const PAYMENT_TYPE = { cash: 'Nakit', card: 'Kart', transfer: 'Havale', platform: 'Platform alacağı' };
const PLATFORM = { yemeksepeti: 'Yemeksepeti', trendyol_go: 'Trendyol Go' };

export const EXPORT_LABELS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  'orders.order_type': { dine_in: 'Salon', takeaway: 'Paket', delivery: 'Adrese teslim' },
  'orders.status': {
    open: 'Açık',
    sent_to_kitchen: 'Mutfağa gönderildi',
    partially_served: 'Kısmen servis edildi',
    served: 'Servis edildi',
    billed: 'Hesap istendi',
    paid: 'Ödendi',
    cancelled: 'İptal',
    void: 'Silindi',
    merged: 'Birleştirildi',
  },
  'orders.channel': PLATFORM,
  'platform_connections.platform': PLATFORM,
  'platform_orders.status': {
    pending: 'Cevap bekliyor',
    accepting: 'Onaylanıyor',
    accepted: 'Kabul edildi',
    rejecting: 'Reddediliyor',
    rejected: 'Reddedildi',
    expired: 'Süresi doldu',
    cancelled: 'İptal',
  },
  'platform_orders.delivery_mode': { vendor: 'Restoran kuryesi', platform: 'Platform kuryesi', pickup: 'Müşteri alır' },
  'platform_orders.collect_type': PAYMENT_TYPE,
  'platform_orders.decided_source': { user: 'Personel', auto: 'Otomatik kabul', system: 'Program' },
  'orders.takeaway_stage': {
    preparing: 'Hazırlanıyor',
    out_for_delivery: 'Yolda',
    delivered: 'Teslim edildi',
  },
  'orders.planned_payment_type': PAYMENT_TYPE,
  'orders.discount_type': { percent: 'Yüzde', amount: 'Tutar (TL)' },
  'order_items.status': {
    new: 'Yeni',
    sent: 'Mutfağa gönderildi',
    preparing: 'Hazırlanıyor',
    ready: 'Hazır',
    served: 'Servis edildi',
    cancelled: 'İptal',
  },
  'payments.payment_type': PAYMENT_TYPE,
  'payments.payment_scope': { full: 'Tamamı', item: 'Ürün seçerek', partial: 'Bir kısmı' },
  'payments.void_reason_code': {
    wrong_payment_type: 'Yanlış ödeme türü',
    wrong_amount: 'Yanlış tutar',
    wrong_table: 'Yanlış masa',
    duplicate: 'Mükerrer ödeme',
    other: 'Diğer',
  },
  'refunds.refund_type': PAYMENT_TYPE,
  'refunds.reason_code': {
    overcharge: 'Fazla veya yanlış tahsilat',
    duplicate: 'Aynı ödeme iki kez alındı',
    complaint: 'Müşteri şikâyeti',
    not_delivered: 'Teslim edilmedi veya eksik',
    other: 'Diğer',
  },
  'attribute_groups.selection_type': { single: 'Tekli seçim', multiple: 'Çoklu seçim' },
  'users.role': { admin: 'Yönetici', cashier: 'Kasiyer', waiter: 'Garson', kitchen: 'Mutfak' },
};

export const YES_NO = { true: 'Evet', false: 'Hayır' };

/** "Nasıl okunur" lines of the Özet sheet. */
export const HOW_TO_READ: readonly string[] = [
  'Tutarlar Türk lirasıdır, saatler işletmenizin saat dilimindedir.',
  'Toplam ciro: "Siparişler" sayfasında durumu "Ödendi" olan satırların "Toplam (TL)" sütunu.',
  '"Platform alacağı" yemek platformunun size sonradan ödeyeceği paradır, komisyon düşülmemiştir.',
  '"Ödemeler" sayfasında "İptal zamanı" dolu olan ödeme geri alınmıştır, paraya sayılmaz.',
  'Ürünün seçenekleri ve ödemenin ürünleri, ait oldukları satırın hemen altındaki satırlardadır.',
  'Silinen müşterilerin adı, adresi ve notları dosyada yoktur; siparişleri bu bilgiler boş olarak durur.',
  'Bu dosyada müşterilerinizin telefonu ve adresi var, güvenli saklayın.',
];
