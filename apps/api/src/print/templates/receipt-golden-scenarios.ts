/**
 * ADR-045 K3.3 — altın çizim kaydının sabit senaryoları (test yardımcısı,
 * üretim kodu DEĞİL).
 *
 * Bu dosya fiş şablonları değişmeden ÖNCE commit edildi; aynı girdiler
 * şablonlar değiştikten sonra da çizilir ve kayıt birebir aynı kalmalıdır.
 * Senaryolar bilerek "dolu" seçildi: porsiyon, seçenek, kalem notu, sipariş
 * notu, bölge, çok ödemeli döküm, müşterisiz paket — bir şablon değişikliğinin
 * dokunabileceği her dal en az bir senaryoda çalışır.
 */

import { DEFAULT_RECEIPT_TEXT } from '@restoran-pos/shared-domain';
import type { BillReceiptParams } from './bill-receipt.js';
import type { KitchenReceiptParams } from './kitchen-receipt.js';
import type { PackingReceiptParams } from './packing-receipt.js';

export const BILL_SCENARIOS: Readonly<Record<string, BillReceiptParams>> = {
  'bill-dine-in-split-payment': {
    tenant_header: 'Pide Salonu',
    order_no: 42,
    order_type: 'dine_in',
    server_name: 'İlhan',
    table_label: 'Masa 5',
    area_label: 'Bahçe',
    items: [
      {
        name: 'Kıymalı Pide',
        qty: 2,
        variantName: 'Bir buçuk',
        lineTotalCents: 54000,
        note: 'az pişmiş',
        modifiers: ['Acılı', 'Bol soğan'],
      },
      {
        name: 'Ayran',
        qty: 3,
        variantName: null,
        lineTotalCents: 9000,
        note: null,
        modifiers: [],
      },
    ],
    totalCents: 63000,
    payments: [
      { type: 'cash', amountCents: 30000 },
      { type: 'card', amountCents: 20000 },
    ],
    paidTotalCents: 50000,
    remainingCents: 13000,
    created_at_local: '17.11.2026  20:35',
    order_note: 'Doğum günü masası',
    receipt_text: DEFAULT_RECEIPT_TEXT,
  },
  'bill-takeaway-single-payment': {
    tenant_header: 'Pide Salonu',
    order_no: 7,
    order_type: 'takeaway',
    server_name: null,
    table_label: null,
    area_label: null,
    items: [
      {
        name: 'Lahmacun',
        qty: 4,
        variantName: null,
        lineTotalCents: 32000,
        note: null,
        modifiers: [],
      },
    ],
    totalCents: 32000,
    payments: [{ type: 'cash', amountCents: 32000 }],
    paidTotalCents: 32000,
    remainingCents: 0,
    created_at_local: '17.11.2026  12:05',
    order_note: null,
    receipt_text: DEFAULT_RECEIPT_TEXT,
  },
};

const PLATFORM_PACKAGE: PackingReceiptParams = {
  tenant_header: 'Pide Salonu',
  order_type: 'takeaway',
  order_no: 23,
  server_name: 'Kasa',
  created_at_local: '28.12.2026  19:10',
  items: [{ name: 'Karışık Pide', qty: 1, variantName: null, lineTotalCents: 36000, modifiers: [], note: null }],
  customer_name: 'Ayşe Yılmaz',
  customer_phone: '0212 000 00 00',
  delivery_address: 'Cumhuriyet Mah. Atatürk Cad. No: 12 Daire: 4',
  delivery_note: null,
  planned_payment_type: 'cash',
  total_cents: 36000,
  order_note: null,
  receipt_text: DEFAULT_RECEIPT_TEXT,
};

export const PACKING_SCENARIOS: Readonly<Record<string, PackingReceiptParams>> = {
  // ADR-067 K3 — the guest pays 320 at the door, the platform 40; the restaurant sold 360.
  'packing-platform-cash': {
    ...PLATFORM_PACKAGE,
    platform: {
      name: 'Yemeksepeti',
      code: '42 (n0s1-w0k1)',
      payment: { delivery_mode: 'vendor', collect_cents: 32000, collect_extra_cents: 0, collect_type: 'cash', platform_due_cents: 4000 },
    },
  },
  'packing-platform-paid': {
    ...PLATFORM_PACKAGE,
    customer_phone: '0212 000 00 00 (11999999999)',
    planned_payment_type: null,
    platform: {
      name: 'Trendyol Go',
      code: '047 (11999999999)',
      payment: { delivery_mode: 'vendor', collect_cents: 0, collect_extra_cents: 0, collect_type: null, platform_due_cents: 36000 },
    },
  },
  'packing-delivery-full-customer': {
    tenant_header: 'Pide Salonu',
    order_type: 'delivery',
    order_no: 15,
    server_name: 'Kasa',
    created_at_local: '17.11.2026  19:10',
    items: [
      {
        name: 'Karışık Pide',
        qty: 1,
        variantName: 'Tam',
        lineTotalCents: 28000,
        modifiers: ['Kaşarlı'],
        note: 'dilimlensin',
      },
      {
        name: 'Kola',
        qty: 2,
        variantName: null,
        lineTotalCents: 8000,
        modifiers: [],
        note: null,
      },
    ],
    customer_name: 'Ayşe Yılmaz',
    customer_phone: '0532 000 00 00',
    delivery_address: 'Cumhuriyet Mah. Atatürk Cad. No: 12 Daire: 4',
    delivery_note: 'Zile basmayın',
    planned_payment_type: 'card',
    total_cents: 36000,
    order_note: 'Çatal bıçak istemiyor',
    receipt_text: DEFAULT_RECEIPT_TEXT,
  },
  'packing-takeaway-no-customer': {
    tenant_header: 'Pide Salonu',
    order_type: 'takeaway',
    order_no: 16,
    server_name: null,
    created_at_local: '17.11.2026  19:20',
    items: [
      {
        name: 'Ayran',
        qty: 1,
        variantName: null,
        lineTotalCents: 3000,
        modifiers: [],
        note: null,
      },
    ],
    customer_name: null,
    customer_phone: null,
    delivery_address: null,
    delivery_note: null,
    planned_payment_type: null,
    total_cents: 3000,
    order_note: null,
    receipt_text: DEFAULT_RECEIPT_TEXT,
  },
};

const KITCHEN_TABLE: KitchenReceiptParams = {
  order_type: 'dine_in',
  tenant_header: 'Pide Salonu',
  order_no: 42,
  table_label: 'Masa 5',
  area_label: 'Bahçe',
  server_name: 'İlhan',
  created_at_local: '17.11.2026 20:35:12',
  items: [
    { name: 'Kıymalı Pide', qty: 2, variantName: 'Bir buçuk', modifiers: ['Acılı', 'Bol soğan'], note: 'az pişmiş' },
    { name: 'Lahmacun', qty: 3, variantName: null, modifiers: [], note: null },
  ],
  customer_name: null,
  customer_phone: null,
  delivery_address: null,
  delivery_note: null,
  planned_payment_type: null,
  order_note: 'Doğum günü masası',
};

export const KITCHEN_SCENARIOS: Readonly<Record<string, KitchenReceiptParams>> = {
  // Recorded BEFORE ADR-004 Amd16 changed the package slips: the table slip stays as it was.
  'kitchen-dine-in': KITCHEN_TABLE,
  'kitchen-package': {
    ...KITCHEN_TABLE,
    order_type: 'takeaway',
    table_label: null,
    area_label: null,
    customer_name: 'Ayşe Yılmaz',
    order_note: 'Çatal bıçak istemiyor',
  },
  'kitchen-platform': {
    ...KITCHEN_TABLE,
    order_type: 'takeaway',
    table_label: null,
    area_label: null,
    server_name: null,
    items: [{ name: 'Kaşarlı Pide', qty: 1, variantName: null, modifiers: ['1.5 Porsiyon'], note: null }],
    order_note: null,
    platform: { name: 'Trendyol Go', code: '047 (11999999999)' },
  },
};
