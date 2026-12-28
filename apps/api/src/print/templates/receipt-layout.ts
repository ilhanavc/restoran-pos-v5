/**
 * Fiş metin yardımcıları (etiketler + para biçimi).
 *
 * ADR-027 Amd1'de bill-receipt.ts içinde doğdu; ADR-004 Amd5 K1 ile buraya
 * çıkarıldı. ADR-004 Amd9 (raster render) sonrası 48-kolon string-yerleşim
 * helper'ları (WIDTH/MAJOR/MINOR/twoCol/threeCol/threeColFit/centerLabel/moneyTL)
 * tüketicisiz kaldı ve kaldırıldı — hizalama artık canvas'ta measureText ile
 * (apps/api/src/print/raster/canvas-render.ts). Pure helpers: IO yapmaz.
 */

import { formatMoney } from '@restoran-pos/shared-domain';
import type { OrderType, PaymentType } from '@restoran-pos/shared-types';
import { SIZES, type ReceiptCanvas } from '../raster/canvas-render.js';

/** "Sipariş Kanalı" satırı — order_type Türkçe etiketi. */
export const ORDER_TYPE_LABELS: Readonly<Record<OrderType, string>> = {
  dine_in: 'Masa Siparişi',
  takeaway: 'Paket / Gel-Al',
  delivery: 'Paket / Adrese Teslim',
};

/** Ödeme satırları — payment_type Türkçe etiketi. */
export const PAYMENT_TYPE_LABELS: Readonly<Record<PaymentType, string>> = {
  cash: 'Nakit',
  card: 'Kredi Kartı',
  transfer: 'Havale/EFT',
  platform: 'Platform ödemesi',
};

/** ADR-067 K4 — on the slips of a delivery platform's order. */
export interface ReceiptPlatform {
  /** "Yemeksepeti" */
  name: string;
  /** "Yemeksepeti 42" — what the courier and the kitchen call out. */
  label: string;
}

/** Who pays what when the package is handed over. */
export interface ReceiptPlatformPayment {
  /** `vendor` our courier · `pickup` the guest comes · `platform` their courier, who may pay us in cash. */
  delivery_mode: string;
  /** What we take, kuruş; 0 = nothing. */
  collect_cents: number;
  /** Part of it that is no sale, e.g. a tip. */
  collect_extra_cents: number;
  collect_type: string | null;
  /** What the platform pays later of an order that is partly paid at the door. */
  platform_due_cents: number;
}

/** The order number of the platform, as large as the title: the bag is found by it. */
export function pushPlatformLabel(rc: ReceiptCanvas, platform: ReceiptPlatform | null | undefined): void {
  if (platform === null || platform === undefined) return;
  rc.centered(platform.label, { size: SIZES.header, bold: true });
}

/** Under TUTAR, because the two can differ: the platform may pay a part of it (K3). */
export function pushPlatformPayment(rc: ReceiptCanvas, payment: ReceiptPlatformPayment): void {
  const small = { size: SIZES.meta, bold: true };
  if (payment.delivery_mode === 'platform' && payment.collect_cents === 0) {
    rc.centered('ÖDEME PLATFORMDA', { size: SIZES.header, bold: true });
    rc.centered('Restoran para almaz', small);
  } else if (payment.collect_cents === 0) {
    rc.centered('ÖDENDİ', { size: SIZES.callout, bold: true });
    rc.centered('Müşteriden para alınmaz', small);
  } else {
    const where = payment.delivery_mode === 'pickup' ? 'KASADA' : payment.delivery_mode === 'platform' ? 'KURYEDEN' : 'KAPIDA';
    const how = payment.collect_type === 'cash' ? 'NAKİT' : payment.collect_type === 'card' ? 'KART' : 'ÖDEME';
    rc.leftRight(`${where} ${how}`, `${moneyDigits(payment.collect_cents)} ₺`, { size: SIZES.callout, bold: true });
    if (payment.collect_extra_cents > 0) rc.leftRight('Bahşiş (içinde)', `${moneyDigits(payment.collect_extra_cents)} ₺`, small);
    if (payment.platform_due_cents > 0) rc.leftRight('Kalan (platformdan)', `${moneyDigits(payment.platform_due_cents)} ₺`, small);
  }
}

/** Sembolsüz para: "1.234,56" (raster şablonları ₺'yi kendisi ekler). */
export function moneyDigits(cents: number): string {
  // formatMoney → "₺1.234,56"; sembol + olası NBSP'yi at.
  return formatMoney(cents).replace(/[^\d.,-]/g, '');
}

/** The discount as printed; `percent` is `null` for one typed in TL. */
export interface ReceiptDiscount {
  /** What came off the bill (`orders.discount_cents`), kuruş, above zero. */
  cents: number;
  percent: number | null;
}

/** The discount of an order row; `null` when nothing came off — no lines then. */
export function receiptDiscount(order: {
  discount_type: string | null;
  discount_value: number | null;
  discount_cents: number;
}): ReceiptDiscount | null {
  if (order.discount_cents === 0) return null;
  return {
    cents: order.discount_cents,
    percent: order.discount_type === 'percent' ? order.discount_value : null,
  };
}

/**
 * ADR-064 K9 — "Ara Toplam" and "İndirim (%10)" right above TUTAR, the same on the till
 * and the package receipt. Without a discount nothing is drawn (golden record).
 */
export function pushDiscountLines(
  rc: ReceiptCanvas,
  totalCents: number,
  discount: ReceiptDiscount | null | undefined,
): void {
  if (discount === null || discount === undefined) return;
  const opts = { size: SIZES.meta, bold: true };
  rc.leftRight('Ara Toplam', `${moneyDigits(totalCents + discount.cents)} ₺`, opts);
  rc.leftRight(
    discount.percent === null ? 'İndirim' : `İndirim (%${discount.percent})`,
    `${moneyDigits(-discount.cents)} ₺`,
    opts,
  );
}
