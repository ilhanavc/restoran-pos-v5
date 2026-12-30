/**
 * Fiş metin yardımcıları (etiketler + para biçimi).
 *
 * ADR-027 Amd1'de bill-receipt.ts içinde doğdu; ADR-004 Amd5 K1 ile buraya
 * çıkarıldı. ADR-004 Amd9 (raster render) sonrası 48-kolon string-yerleşim
 * helper'ları (WIDTH/MAJOR/MINOR/twoCol/threeCol/threeColFit/centerLabel/moneyTL)
 * tüketicisiz kaldı ve kaldırıldı — hizalama artık canvas'ta measureText ile
 * (apps/api/src/print/raster/canvas-render.ts). Pure helpers: IO yapmaz.
 */

import { formatMoney, normalizePhoneTr } from '@restoran-pos/shared-domain';
import type { OrderType, PaymentType } from '@restoran-pos/shared-types';
import { SIZES, type ReceiptCanvas } from '../raster/canvas-render.js';
import { drawTakeawayIcon } from '../raster/icons.js';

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
  /** "42 (n0s1-w0k1)" — the number the kitchen and the courier call out, then the long one. */
  code: string;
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

/** "x (y)" → x and y, "(y)" → y alone, anything else is x. Platform codes and their phone numbers come so. */
export function splitTrailingCode(text: string): { main: string; code: string | null } {
  const m = /^(?:(.*\S) )?\(([^()]+)\)$/.exec(text);
  return m === null ? { main: text, code: null } : { main: m[1] ?? '', code: m[2] as string };
}

/** "5390000000" → "0539 000 00 00", to be read and dialled; a number of another length stays as it was typed. */
export function readablePhone(raw: string): string {
  const digits = normalizePhoneTr(raw);
  return /^0\d{10}$/.test(digits) ? digits.replace(/^(\d{4})(\d{3})(\d{2})(\d{2})$/, '$1 $2 $3 $4') : raw;
}

/** ADR-004 Amd16 — the bicycle: a package is told from a table slip at a glance. */
export function pushPackageIcon(rc: ReceiptCanvas): void {
  // The wheels reach lower than the handlebar: moved up, no empty strip above it.
  rc.icon((ctx, cx, cy) => drawTakeawayIcon(ctx, cx, cy - 11), 68);
}

/** ADR-004 Amd17 — whose order it is and, on the same line, the number the bag is found by. */
export function pushPackageHead(rc: ReceiptCanvas, platform: ReceiptPlatform | null | undefined, orderNo: number): void {
  const parts = splitTrailingCode(platform?.code ?? String(orderNo));
  const number = parts.main || (parts.code ?? '');
  // A platform that sent no short number: the long one in one line.
  rc.rule('solid');
  rc.edges(
    { text: platform ? platform.name.toLocaleUpperCase('tr-TR') : 'PAKET', size: SIZES.source },
    { text: number, size: number.length > 6 ? SIZES.header : SIZES.bagNumber },
  );
  rc.rule('solid');
}

/** ADR-004 Amd16 K6 — what the slips always said about the order, in one block under the number. */
export function pushPackageInfo(
  rc: ReceiptCanvas,
  order: { orderNo: number; createdAtLocal: string; staffName: string | null; orderType: OrderType; platform: ReceiptPlatform | null | undefined },
): void {
  const line = { size: SIZES.small, bold: true };
  rc.leftRight(`Adisyon No: ${order.orderNo}`, order.createdAtLocal, line);
  // Nobody entered an order that was accepted by itself (ADR-067 K14).
  rc.left(`Personel: ${order.staffName ?? (order.platform ? 'Otomatik kabul' : '-')}`, line);
  rc.left(`Sipariş Kanalı: ${order.platform?.name ?? ORDER_TYPE_LABELS[order.orderType]}`, line);
}

/** ADR-004 Amd16 — the note of the whole order, framed, right above the products. */
export function pushBoxedNote(rc: ReceiptCanvas, note: string | null): void {
  if (note === null || note.length === 0) return;
  rc.gap(6);
  rc.boxed(`NOT: ${note.toLocaleUpperCase('tr-TR')}`, { size: SIZES.meta, bold: true });
  rc.gap(6);
}

/** Beside the quantity a portion longer than this would leave no room for the names of all products. */
const PORTION_BESIDE_QTY_MAX = 12;

/**
 * ADR-004 Amd17 K4 — "1 Tam", as before Amd16: the portion costs no line of its own. A long one
 * (the menu allows 64 letters) goes under the name, with the options.
 */
export function qtyAndDetails(item: { qty: number; variantName: string | null; modifiers: readonly string[] }): { qty: string; details: string[] } {
  const portion = item.variantName ?? '';
  if (portion === '') return { qty: String(item.qty), details: [...item.modifiers] };
  return portion.length <= PORTION_BESIDE_QTY_MAX
    ? { qty: `${item.qty} ${portion}`, details: [...item.modifiers] }
    : { qty: String(item.qty), details: [portion, ...item.modifiers] };
}

const DOOR_LABELS: Readonly<Record<string, string>> = { cash: 'NAKİT', card: 'KART', transfer: 'HAVALE/EFT' };

/** ADR-004 Amd17 — what the courier has to know about the money, in a frame: black wears the print head. */
function pushMoneyFrame(rc: ReceiptCanvas, where: string, type: string | null, cents: number): void {
  rc.gap(8);
  rc.edges(
    { text: `${where} ${DOOR_LABELS[type ?? ''] ?? 'ÖDEME'}`, size: SIZES.itemBig },
    { text: `${moneyDigits(cents)} ₺`, size: SIZES.doorAmount },
    true,
  );
  rc.gap(8);
}

/** Our own package: the whole bill is paid at the door, as it was agreed on the phone. */
export function pushDoorPayment(rc: ReceiptCanvas, type: PaymentType, totalCents: number): void {
  pushMoneyFrame(rc, 'KAPIDA', type, totalCents);
}

/** A slip printed again after the delivery: the money is in, nobody asks for it twice. */
export function pushPaid(rc: ReceiptCanvas): void {
  rc.gap(8);
  rc.boxedCentered([{ text: 'ÖDENDİ', size: SIZES.callout }]);
  rc.gap(8);
}

/** Under TUTAR, because the two can differ: the platform may pay a part of it (K3). */
export function pushPlatformPayment(rc: ReceiptCanvas, payment: ReceiptPlatformPayment): void {
  const small = { size: SIZES.meta, bold: true };
  const nothingToTake = (title: string, detail: string): void => {
    rc.gap(8);
    rc.boxedCentered([
      { text: title, size: SIZES.callout },
      { text: detail, size: SIZES.meta },
    ]);
    rc.gap(8);
  };
  if (payment.delivery_mode === 'platform' && payment.collect_cents === 0) {
    nothingToTake('ÖDEME PLATFORMDA', 'Restoran para almaz');
  } else if (payment.collect_cents === 0) {
    nothingToTake('ÖDENDİ', 'Müşteriden para alınmaz');
  } else {
    const where = payment.delivery_mode === 'pickup' ? 'KASADA' : payment.delivery_mode === 'platform' ? 'KURYEDEN' : 'KAPIDA';
    pushMoneyFrame(rc, where, payment.collect_type, payment.collect_cents);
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
  /** Instead of "İndirim" (ADR-067 Amd8). */
  label?: string;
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
    discount.label ?? (discount.percent === null ? 'İndirim' : `İndirim (%${discount.percent})`),
    `${moneyDigits(-discount.cents)} ₺`,
    opts,
  );
}
