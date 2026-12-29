/**
 * Paket (kasa) fişi — ADR-032 Amendment 3 K4.
 *
 * ADR-004 §7 saf-render sözleşmesi: `params → Uint8Array`, IO yok.
 *
 * NE İŞE YARAR: paket siparişi girildiği anda KASA yazıcısından çıkar;
 * paketleyici ve kurye bu kâğıda bakar. İçeriği kasıtlı olarak mutfak fişinin
 * TERSİDİR — burada **fiyat, tutar, telefon, adres** vardır; mutfak fişinde
 * (Amd3 K3/K14) bunların hiçbiri yoktur.
 *
 * NEDEN AYRI ŞABLON (iki alternatif reddedildi, ADR K4):
 *  - Mevcut **adisyon fişini** (`bill-receipt.ts`) sipariş anında basmak
 *    reddedildi: o fiş bilinçli **PII-safe**'tir (müşteri verisi SELECT bile
 *    edilmez) ve ödeme dökümü + "Kalan" satırı basar → sipariş anında
 *    tahsil=0 olduğu için müşteriye anlamsız "kalan borç" izlenimi verir.
 *  - **Layout B'yi bir `show_prices` bayrağıyla** kasaya da göndermek
 *    reddedildi: K3 fiyatı YAPISAL olarak kaldırıyor; bayrak onu koşullu
 *    hale getirir — bayrak ters geçilirse mutfağa fiyat gider ve kimse fark
 *    etmez (fiş kâğıdı, test kapsamı dışı).
 *
 * `payload.kind='bill'` kullanılır (kasa agent'ı zaten `jobKinds:['bill']`)
 * → agent/exe/config/enum'a HİÇ dokunulmaz. Ayırt etme `meta.variant`'ladır.
 *
 * Kuyruk davranışı `bill-receipt` ile aynıdır: kasa yazıcısının **kesicisi
 * var**, o yüzden mutfağın koparma payı (`KITCHEN_TAIL_FEED_LINES`) burada
 * KULLANILMAZ — varsayılan besleme yeterlidir.
 */

import type { ResolvedReceiptText } from '@restoran-pos/shared-domain';
import type { OrderType, PaymentType } from '@restoran-pos/shared-types';
import { ReceiptCanvas, SIZES } from '../raster/canvas-render.js';
import { encodeRaster, wrapPrintJob } from '../raster/raster-encode.js';
import {
  moneyDigits,
  pushBoxedNote,
  pushDiscountLines,
  pushDoorPayment,
  pushPackageHead,
  pushPackageIcon,
  pushPackageInfo,
  pushPaid,
  pushPlatformPayment,
  readablePhone,
  splitTrailingCode,
  type ReceiptDiscount,
  type ReceiptPlatform,
  type ReceiptPlatformPayment,
} from './receipt-layout.js';

/** Kalem girdisi — mutfak fişinden farkı: tutar BASILIR. */
export interface PackingReceiptItem {
  name: string;
  qty: number;
  /** Porsiyon (`order_items.variant_name_snapshot`) — null → yalnız adet. */
  variantName: string | null;
  /** Kalem tutarı (`order_items.total_cents`) — sağ kolonda basılır. */
  lineTotalCents: number;
  /** Seçenekler (`order_item_attributes.option_name_snapshot`). */
  modifiers: string[];
  /** Kalem notu — BÜYÜK HARF + bold ayrı satır. */
  note: string | null;
}

/** Input shape for {@link renderPackingReceipt}. */
export interface PackingReceiptParams {
  /** İşletme adı — ortalı başlık. */
  tenant_header: string;
  /** Sipariş kanalı etiketi için (`takeaway` | `delivery`). */
  order_type: OrderType;
  /** Günlük sıra numarası. */
  order_no: number;
  /** Siparişi giren çalışan — null → "-". */
  server_name: string | null;
  /** Pre-formatted yerel tarih-saat (K9 `formatReceiptDateTime` çıktısı). */
  created_at_local: string;
  items: PackingReceiptItem[];
  customer_name: string | null;
  customer_phone: string | null;
  delivery_address: string | null;
  delivery_note: string | null;
  planned_payment_type: PaymentType | null;
  /** The bill is closed (a package is paid at its delivery): a second print asks for no money. */
  paid?: boolean;
  /** Sipariş toplamı — "TUTAR" satırı. */
  total_cents: number;
  /** ADR-064 K9 — verilmezse ya da `null` ise fiş birebir indirimsiz fiştir. */
  discount?: ReceiptDiscount | null;
  /**
   * Sipariş-seviyesi not (`orders.note`, 2026-08-03 canlı talep) — kalem
   * notundan FARKLI, adisyonun TAMAMINA ait tek not. ÜST BİLGİ bloğunda
   * "NOT: <metin>" olarak basılır; null/boş → satır düşer.
   */
  order_note: string | null;
  /**
   * ADR-045 K2/K3 — işletmenin kendi fiş metni (`resolveReceiptText` çıktısı;
   * şablon DB okumaz). `DEFAULT_RECEIPT_TEXT` → bugünkü fiş birebir.
   */
  receipt_text: ResolvedReceiptText;
  /** ADR-067 K4 — verilmezse fiş birebir eski fiştir. */
  platform?: (ReceiptPlatform & { payment: ReceiptPlatformPayment }) | null;
}

/**
 * Paket fişini ESC/POS byte akışına render eder (raster; ADR-004 Amd9, düzen Amd16).
 *
 * Pure function: no IO, no clock, no randomness.
 */
export function renderPackingReceipt(params: PackingReceiptParams): Uint8Array {
  const rc = new ReceiptCanvas();
  const { platform } = params;
  const phone = splitTrailingCode(params.customer_phone ?? '');

  pushPackageIcon(rc);
  rc.centered(params.tenant_header, { size: SIZES.header, bold: true });
  // ADR-045 K2 — işletmenin üst bilgisi adın hemen altında (kasa fişiyle aynı
  // yer); tek punto, kalın değil. Boş dizi → çizim yok.
  for (const line of params.receipt_text.header) {
    rc.centered(line, { size: SIZES.meta });
  }
  pushPackageHead(rc, platform, params.order_no);
  pushPackageInfo(rc, {
    orderNo: params.order_no,
    createdAtLocal: params.created_at_local,
    staffName: params.server_name,
    orderType: params.order_type,
    platform,
  });
  // The long number is what the platform's support asks for; Trendyol Go prints it by the phone.
  const longCode = platform ? splitTrailingCode(platform.code).code : null;
  if (longCode !== null && longCode !== phone.code) rc.left(`Sipariş kodu: ${longCode}`, { size: SIZES.small, bold: true });
  rc.rule('solid');

  // Müşteri/teslimat bloğu — YALNIZ dolu alanlar (müşterisiz paket çökmez).
  const big = { size: SIZES.itemBig, bold: true };
  const who = ([['Müşteri', params.customer_name], ['Adres', params.delivery_address]] as const).filter(([, t]) => t !== null && t.length > 0);
  for (const [label, text] of who) rc.left(`${label}: ${text}`, big);
  const hasDirections = params.delivery_note !== null && params.delivery_note.length > 0;
  if (hasDirections) rc.left(`Tarif: ${params.delivery_note}`, { size: SIZES.meta, bold: true });
  const hasPhone = phone.main.length > 0 || phone.code !== null;
  if (hasPhone) {
    if (who.length > 0 || hasDirections) rc.rule('dashed');
    if (phone.main.length > 0) rc.centered(`Telefon: ${readablePhone(phone.main)}`, { size: SIZES.total, bold: true });
    if (phone.code !== null) rc.centered(`Arama kodu: ${phone.code}`, { size: SIZES.meta, bold: true });
  }
  const hasNote = params.order_note !== null && params.order_note.length > 0;
  if (hasNote) pushBoxedNote(rc, params.order_note);
  else if (who.length > 0 || hasDirections || hasPhone) rc.rule('solid');

  // Kalemler — adet · ad · TUTAR (mutfak fişinin aksine fiyatlı).
  const qtyCol = rc.qtyColumnWidth(params.items.map((i) => String(i.qty)), big);
  params.items.forEach((item, index) => {
    if (index > 0) rc.rule('dotted');
    rc.itemRow(String(item.qty), item.name, moneyDigits(item.lineTotalCents), big, qtyCol);
    const details = [item.variantName, ...item.modifiers].filter((d): d is string => d !== null && d.length > 0);
    if (details.length > 0) rc.left(details.join(', '), { size: SIZES.meta, indentPx: 40 });
    if (item.note !== null && item.note.length > 0) {
      // Parantez (S104, ürün sahibi) — kasa/mutfak fişleriyle hizalı;
      // büyük harf + kalın vurgu KORUNUR.
      rc.left(`(${item.note.toLocaleUpperCase('tr-TR')})`, { size: SIZES.meta, bold: true, indentPx: 40 });
    }
  });

  rc.rule('solid');
  pushDiscountLines(rc, params.total_cents, params.discount);
  rc.leftRight('TUTAR', `${moneyDigits(params.total_cents)} ₺`, {
    size: SIZES.total,
    bold: true,
  });
  if (params.paid === true) pushPaid(rc);
  else if (platform) pushPlatformPayment(rc, platform.payment);
  else if (params.planned_payment_type !== null) pushDoorPayment(rc, params.planned_payment_type, params.total_cents);

  // ADR-045 K3.2: `default` → gömülü kapanış; `custom` → işletmenin satırları
  // yerine (boş dizi = hiç alt bilgi).
  if (params.receipt_text.footer.kind === 'default') {
    rc.centered('AFİYET OLSUN', { size: SIZES.meta, bold: true });
  } else {
    for (const line of params.receipt_text.footer.lines) {
      rc.centered(line, { size: SIZES.meta });
    }
  }

  // Kasa yazıcısının kesicisi var → varsayılan kuyruk beslemesi (mutfağın
  // koparma payı BURADA kullanılmaz; her fişte boşa kâğıt olurdu).
  return wrapPrintJob(encodeRaster(rc.build()));
}
