/**
 * Kitchen receipt (mutfak fişi) template.
 *
 * ADR-004 §7 — pure render: KitchenReceiptParams -> Uint8Array of ESC/POS bytes.
 * Caller selects kitchen destination and queues the buffer; NO IO here.
 *
 * ADR-004 Amendment 5 — İKİ yerleşim (K1): `order_type` dallanır — dine_in →
 * Layout A (masa kompakt), takeaway/delivery → Layout B (paket kurye fişi).
 *
 * ADR-004 Amendment 9 (2026-07-19) — RASTER render: `@napi-rs/canvas` 576px
 * bitmap → `GS v 0`. Alan İÇERİĞİ + 2-layout ayrımı AYNI; yalnız render
 * mekanizması text→raster. Yumuşak font + Türkçe doğrudan → `sanitizeForCP857`/
 * `encodeCP857`/ESC-t codepage GEREKMEZ (K3/K4). Ürün-adı+adet BÜYÜK punto
 * (uzaktan-okunur); günlük-sıra "- N -" ortalı büyük.
 *
 * Layout A (dine_in, kompakt — İŞLETME BAŞLIĞI/FİYAT YOK; K2/K3):
 *   tarih-saat (sol küçük) / bold "Adisyon No: N" ....... "Bölge | Masa N" /
 *   bold çalışan → çizgi → per item BÜYÜK "<ad> ...... <adet porsiyon>" +
 *   modifiye/not alt-satır → çizgi → ortalı büyük "- N -".
 *
 * Layout B (paket; ADR-004 Amd16): bisiklet → işletme adı → aynı satırda platform
 *   adı ya da "PAKET" ve çok büyük sipariş numarası → adisyon no, tarih-saat, personel,
 *   sipariş kanalı → (yalnız kendi paketimizde) müşteri adı → çerçeveli sipariş notu → per item adet · ad + altında porsiyon/
 *   seçenek/not. Fiyat, telefon, adres ve ödeme YOK (ADR-032 Amd3 K3/K14).
 *
 * ADR-032 Amendment 3 (2026-07-21): fiyat/TUTAR Layout B'den KALDIRILDI (K3 —
 * "mutfak fişinde tutar bilgisi olmasına gerek yok").
 *
 * ADR-032 Amd1 K16 (istasyon etiketi + "Fiş 1/2" parça göstergesi) 2026-07-21
 * kağıt-smoke'unda GERİ ALINDI. K16'nın gerekçesi "iki fiş yan yana gelirse
 * çift sipariş sanılır" idi; bu restoranın fiziksel yerleşiminde iki fiş ASLA
 * yan yana gelmiyor — ayrı istasyonlarda, ayrı yazıcılardan çıkıyorlar. Her
 * aşçı yalnız kendi yazıcısının fişini görüyor, dolayısıyla istasyon adı da
 * gereksiz tekrar. Ürün sahibi kağıda bakarak kaldırılmasını istedi.
 */

import type { OrderType, PaymentType } from '@restoran-pos/shared-types';
import { PAD_X_PACKAGE, ReceiptCanvas, SIZES } from '../raster/canvas-render.js';
import {
  encodeRaster,
  wrapPrintJob,
  KITCHEN_TAIL_FEED_LINES,
} from '../raster/raster-encode.js';
import {
  pushBoxedNote,
  pushPackageHead,
  pushPackageIcon,
  channelLabel,
  qtyWithPortion,
  staffLabel,
  type ReceiptPlatform,
} from './receipt-layout.js';

/** Kalem girdisi — ADR-004 Amd5 K4/K5/K6. */
export interface KitchenReceiptItem {
  name: string;
  qty: number;
  /** Porsiyon (`order_items.variant_name_snapshot`) — null → yalnız adet (K4). */
  variantName: string | null;
  /** Seçenekler (`order_item_attributes.option_name_snapshot`) — K6. */
  modifiers: string[];
  /** Kalem notu — BÜYÜK HARF + bold ayrı satır basılır (K5). */
  note: string | null;
}

/** Input shape for {@link renderKitchenReceipt} — ADR-004 Amd5. */
export interface KitchenReceiptParams {
  /** Yerleşim seçici (K1): dine_in → A, takeaway/delivery → B. */
  order_type: OrderType;
  /** İşletme adı — yalnız Layout B basar (K3). */
  tenant_header: string;
  /** Günlük sıra (per-tenant per-store_date) — A'da altta büyük punto. */
  order_no: number;
  /**
   * Kanonik masa etiketi (ADR-009 Amendment Karar A) — "Masa 2"; paket için
   * null. Layout A sağ-üst "Bölge | Masa N" bloğunda kullanılır.
   */
  table_label: string | null;
  /** Bölge adı (`order.area_name_snapshot`) — null ise yalnız masa basılır. */
  area_label: string | null;
  /** Çalışan adı — null → "-". */
  server_name: string | null;
  /** Pre-formatted yerel tarih-saat (K9 formatReceiptDateTime çıktısı). */
  created_at_local: string;
  items: KitchenReceiptItem[];
  /** Layout B — müşteri adı (canlı `customers.full_name`); null → satır yok. */
  customer_name: string | null;
  /** Layout B — müşteri telefonu (primary); null → satır yok. */
  customer_phone: string | null;
  /** Layout B — `orders.delivery_address_snapshot`; null → blok yok (K8). */
  delivery_address: string | null;
  /** Layout B — `orders.delivery_note` (kurye/adres tarifi); null → yok. */
  delivery_note: string | null;
  /** Layout B — `orders.planned_payment_type` (kapıda tahsilat türü; K7). */
  planned_payment_type: PaymentType | null;
  /**
   * Sipariş-seviyesi not (`orders.note`, 2026-08-03 canlı talep) — kalem
   * notundan FARKLI, adisyonun TAMAMINA ait tek not. ÜST BİLGİ bloğunda
   * "NOT: <metin>" olarak basılır; null/boş → satır düşer. Dört şablonda
   * (kitchen/bill/packing/cancel) aynı alan adı ve aynı yerleşim.
   */
  order_note: string | null;
  /** ADR-067 K4 — Layout B; verilmezse fiş birebir eski fiştir. Ödeme bilgisi mutfağa basılmaz. */
  platform?: ReceiptPlatform | null;
}

/** K4 — "adet + porsiyon" ("5 Tam"); variant null → yalnız adet. */
function qtyLabel(item: KitchenReceiptItem): string {
  const variant =
    item.variantName !== null && item.variantName.length > 0
      ? ` ${item.variantName}`
      : '';
  return `${item.qty}${variant}`;
}

/**
 * Sipariş-seviyesi not — ÜST BİLGİ bloğunun son satırı (meta rule'undan
 * önce). Büyük harf + bold: kalem notuyla aynı dikkat-çekme dili (K5).
 */
function pushOrderNote(rc: ReceiptCanvas, order_note: string | null): void {
  if (order_note !== null && order_note.length > 0) {
    rc.left(`NOT: ${order_note.toLocaleUpperCase('tr-TR')}`, {
      size: SIZES.meta,
      bold: true,
    });
  }
}

/** Kalem alt-satırları: seçenekler (K6) + BÜYÜK HARF bold not (K5). */
function pushItemSubLines(rc: ReceiptCanvas, item: KitchenReceiptItem): void {
  if (item.modifiers.length > 0) {
    rc.left(`[${item.modifiers.join(', ')}]`, { size: SIZES.meta, indentPx: 24 });
  }
  if (item.note !== null && item.note.length > 0) {
    // Türkçe-doğru büyük harf (i→İ, ı→I) — mutfak dikkat çekmesi (K5).
    // Parantez (S104, ürün sahibi): not, ürün adından görsel olarak ayrılsın —
    // kasa fişindeki "(not)" deseniyle hizalı; büyük harf + kalın KORUNUR.
    rc.left(`(${item.note.toLocaleUpperCase('tr-TR')})`, {
      size: SIZES.meta,
      bold: true,
      indentPx: 24,
    });
  }
}

/**
 * Render a kitchen receipt to an ESC/POS byte buffer (raster; ADR-004 Amd9).
 *
 * Pure function: no IO, no clock, no randomness.
 */
export function renderKitchenReceipt(params: KitchenReceiptParams): Uint8Array {
  const rc =
    params.order_type === 'dine_in'
      ? buildLayoutA(params)
      : buildLayoutB(params);
  // Mutfak yazıcılarında otomatik kesici yok → koparma payı (ADR-032 Amd1).
  return wrapPrintJob(encodeRaster(rc.build()), KITCHEN_TAIL_FEED_LINES);
}

/** Layout A — masa (dine_in) kompakt fişi (K2). */
function buildLayoutA(params: KitchenReceiptParams): ReceiptCanvas {
  const rc = new ReceiptCanvas();

  rc.left(params.created_at_local, { size: SIZES.small });

  // Çapa satırı: "Adisyon No: N" + sağda "BÖLGE | MASA N" (Adisyo paritesi).
  // Aşçı fişe bakınca önce masayı arar → bu satır meta'dan büyük (headerAnchor)
  // ve masa etiketi Türkçe-doğru BÜYÜK harf (i→İ, ı→I) ile vurgulanır.
  // Ürün sahibi geri bildirimi 2026-07-20: üst-bilgi "daha görünür ve kaliteli".
  const tableText =
    params.table_label === null
      ? '-'
      : params.area_label !== null
        ? `${params.area_label} | ${params.table_label}`
        : params.table_label;
  rc.leftRight(
    `Adisyon No: ${params.order_no}`,
    tableText.toLocaleUpperCase('tr-TR'),
    { size: SIZES.headerAnchor, bold: true },
  );
  rc.left(`Garson: ${params.server_name ?? '-'}`, {
    size: SIZES.meta,
    bold: true,
  });
  pushOrderNote(rc, params.order_note);
  rc.rule('solid');

  // Kalemler: ürün-adı + adet BÜYÜK (uzaktan-okunur) + alt-satırlar (K4/K5/K6).
  for (const item of params.items) {
    rc.leftRight(item.name, qtyLabel(item), { size: SIZES.itemBig, bold: true });
    pushItemSubLines(rc, item);
  }
  rc.rule('solid');

  // Günlük sıra — ortada büyük "- 109 -" (mutfak seslenişi).
  rc.centered(`- ${params.order_no} -`, { size: SIZES.callout, bold: true });
  return rc;
}

/** Layout B — paket (takeaway/delivery) mutfak fişi; düzen: ADR-004 Amd16. */
function buildLayoutB(params: KitchenReceiptParams): ReceiptCanvas {
  const rc = new ReceiptCanvas({ padX: PAD_X_PACKAGE });

  pushPackageIcon(rc);
  rc.centered(params.tenant_header, { size: SIZES.itemBig, bold: true });
  pushPackageHead(rc, params.platform, params.order_no, SIZES.bagNumberKitchen);
  // Amd17 K5 — nothing left out, but thin and on two lines: bold is what is cooked.
  const info = { size: SIZES.small };
  rc.leftRight(`Adisyon No: ${params.order_no}`, params.created_at_local, info);
  rc.leftRight(`Personel: ${staffLabel(params.server_name, params.platform)}`, channelLabel(params.order_type, params.platform), info);
  // ADR-032 Amd3 K14 — müşterinin yalnız ADI: poşetleri ayırt etmenin yolu. Telefon, adres
  // ve ödeme kuryenin fişindedir (kişisel veri her istasyonda çoğalmasın). Platform
  // siparişinde ad da yoktur, poşet büyük numarayla bulunur (ADR-067 K9).
  if (params.customer_name !== null && params.customer_name.length > 0) {
    rc.left(`Müşteri: ${params.customer_name}`, { size: SIZES.meta });
  }
  if (params.order_note === null || params.order_note.length === 0) rc.rule('solid');
  pushBoxedNote(rc, params.order_note);

  // Kalemler — fiyatsız (ADR-032 Amd3 K3: mutfak fişi NE PİŞECEĞİNİ söyler). Porsiyon adedin
  // yanında, seçenekler altında, kalın ve büyük harf: pişirmeyi değiştiren bilgi odur.
  const opts = { size: SIZES.itemBig, bold: true };
  const qtyCol = rc.qtyColumnWidth(params.items.map(qtyWithPortion), opts);
  params.items.forEach((item) => {
    rc.itemRow(qtyWithPortion(item), item.name, '', opts, qtyCol);
    if (item.modifiers.length > 0) {
      rc.left(item.modifiers.join(', ').toLocaleUpperCase('tr-TR'), { size: SIZES.meta, bold: true, indentPx: 40 });
    }
    if (item.note !== null && item.note.length > 0) {
      rc.left(`(${item.note.toLocaleUpperCase('tr-TR')})`, { size: SIZES.meta, bold: true, indentPx: 40 });
    }
  });
  rc.rule('solid');
  rc.centered('AFİYET OLSUN', { size: SIZES.small });
  return rc;
}
