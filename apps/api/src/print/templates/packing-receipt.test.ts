import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_TAIL_FEED_LINES } from '../raster/raster-encode.js';
import { renderPackingReceipt, type PackingReceiptParams } from './packing-receipt.js';
import { ReceiptCanvas } from '../raster/canvas-render.js';
import { pushPlatformPayment, qtyAndDetails, type ReceiptPlatformPayment } from './receipt-layout.js';
import { PACKING_SCENARIOS } from './receipt-golden-scenarios.js';

/**
 * Paket fişi (ADR-032 Amd3 K4) — yapısal zarf testleri.
 *
 * ADR-045 PR-1'den önce bu şablonun HİÇ testi yoktu. Çıktı bitmap olduğu için
 * bayt içeriği değil sözleşme sınanır: ESC @ + buzzer + GS v 0 + varsayılan
 * kuyruk beslemesi + CUT (kasa yazıcısının kesicisi var → mutfağın koparma
 * payı KULLANILMAZ). İçeriğin kendisi `receipt-golden.test.ts`'in çizim
 * kaydıyla çivili.
 */

const ESC_AT = [0x1b, 0x40];
const BUZZER = [0x1b, 0x42, 0x03, 0x02];
const GS_V0 = [0x1d, 0x76, 0x30];
const DEFAULT_FEED = [0x1b, 0x64, DEFAULT_TAIL_FEED_LINES];
const CUT_FULL = [0x1d, 0x56, 0x42, 0x00];

function containsSub(hay: Uint8Array, needle: number[]): boolean {
  outer: for (let i = 0; i <= hay.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (hay[i + j] !== needle[j]) continue outer;
    }
    return true;
  }
  return false;
}

function baseParams(overrides: Partial<PackingReceiptParams> = {}): PackingReceiptParams {
  return { ...PACKING_SCENARIOS['packing-delivery-full-customer']!, ...overrides };
}

describe('renderPackingReceipt (raster; ADR-032 Amd3 K4)', () => {
  it('ESC @ + buzzer + GS v 0 zarfıyla açılır, varsayılan besleme + CUT_FULL ile biter', () => {
    const out = renderPackingReceipt(baseParams());
    expect(Array.from(out.subarray(0, 2))).toEqual(ESC_AT);
    expect(Array.from(out.subarray(2, 6))).toEqual(BUZZER);
    expect(Array.from(out.subarray(6, 9))).toEqual(GS_V0);
    expect(Array.from(out.subarray(out.length - 4))).toEqual(CUT_FULL);
    expect(containsSub(out, DEFAULT_FEED)).toBe(true);
  });

  it('makul boyutta non-empty bitmap üretir', () => {
    const out = renderPackingReceipt(baseParams());
    expect(out).toBeInstanceOf(Uint8Array);
    expect(out.length).toBeGreaterThan(1000);
  });

  it('müşterisiz paket (tüm müşteri alanları null) THROW etmez', () => {
    expect(() =>
      renderPackingReceipt(PACKING_SCENARIOS['packing-takeaway-no-customer']!),
    ).not.toThrow();
  });

  it('Türkçe glyph + ₺ + uzun adres (wrap) + boş liste ile THROW etmez', () => {
    expect(() =>
      renderPackingReceipt(
        baseParams({
          delivery_address:
            'Çok Uzun Mahalle Adı Mahallesi Şehit Öğretmen İsmail Ğündüz Caddesi No: 123/45 Daire: 6',
          items: [
            {
              name: 'Çiğ Köfte Ğ ş/ı/İ Ekstra Uzun Ürün Adı Kaşarlı',
              qty: 2,
              variantName: 'Bir buçuk',
              lineTotalCents: 99000,
              modifiers: ['ekstra kaşar', 'ince hamur'],
              note: 'az acılı',
            },
          ],
        }),
      ),
    ).not.toThrow();
    expect(() => renderPackingReceipt(baseParams({ items: [] }))).not.toThrow();
  });

  describe('platform siparişinde ödeme satırı (ADR-067 K4)', () => {
    const said = (payment: Partial<ReceiptPlatformPayment>): string[] => {
      const lines: string[] = [];
      const rc = {
        gap: () => undefined,
        boxedCentered: (rows: ReadonlyArray<{ text: string }>) => lines.push(rows.map((r) => r.text).join(' | ')),
        edges: (l: { text: string }, r: { text: string }) => lines.push(`${l.text} | ${r.text}`),
        leftRight: (l: string, r: string) => lines.push(`${l} | ${r}`),
      } as unknown as ReceiptCanvas;
      pushPlatformPayment(rc, { delivery_mode: 'vendor', collect_cents: 0, collect_extra_cents: 0, collect_type: null, platform_due_cents: 0, ...payment });
      return lines;
    };
    it.each([
      ['internetten ödendi', { platform_due_cents: 9000 }, ['ÖDENDİ | Müşteriden para alınmaz']],
      ['kapıda nakit, bir kısmını platform öder', { collect_cents: 8000, collect_type: 'cash', platform_due_cents: 1000 }, ['KAPIDA NAKİT | 80,00 ₺', 'Kalan (platformdan) | 10,00 ₺']],
      ['kapıda kart, bahşişli', { collect_cents: 8500, collect_extra_cents: 500, collect_type: 'card' }, ['KAPIDA KART | 85,00 ₺', 'Bahşiş (içinde) | 5,00 ₺']],
      ['müşteri gelip alır', { delivery_mode: 'pickup', collect_cents: 8000, collect_type: 'cash' }, ['KASADA NAKİT | 80,00 ₺']],
      ['platform kuryesi, para platformda', { delivery_mode: 'platform', platform_due_cents: 9000 }, ['ÖDEME PLATFORMDA | Restoran para almaz']],
      ['platform kuryesi bize nakit verir', { delivery_mode: 'platform', collect_cents: 8000, collect_type: 'cash' }, ['KURYEDEN NAKİT | 80,00 ₺']],
    ])('%s', (_name, payment, lines) => {
      expect(said(payment)).toEqual(lines);
    });
  });

  describe('ADR-004 Amd16 + Amd17 — paket fişinin düzeni', () => {
    /** Every text of the slip, in the order it is drawn. */
    const drawn = (params: PackingReceiptParams): string[] => {
      const texts: string[] = [];
      for (const method of ['centered', 'left', 'boxed'] as const) {
        const original = ReceiptCanvas.prototype[method];
        vi.spyOn(ReceiptCanvas.prototype, method).mockImplementation(function (this: ReceiptCanvas, text, opts) {
          texts.push(text);
          return original.call(this, text, opts);
        });
      }
      const leftRight = ReceiptCanvas.prototype.leftRight;
      vi.spyOn(ReceiptCanvas.prototype, 'leftRight').mockImplementation(function (this: ReceiptCanvas, l, r, opts) {
        texts.push(`${l} | ${r}`);
        return leftRight.call(this, l, r, opts);
      });
      const { boxedCentered, edges } = ReceiptCanvas.prototype;
      vi.spyOn(ReceiptCanvas.prototype, 'boxedCentered').mockImplementation(function (this: ReceiptCanvas, lines) {
        texts.push(`[${lines.map((l) => l.text).join(' | ')}]`);
        return boxedCentered.call(this, lines);
      });
      vi.spyOn(ReceiptCanvas.prototype, 'edges').mockImplementation(function (this: ReceiptCanvas, l, r, frame) {
        const text = `${l.text} | ${r.text}`;
        texts.push(frame === true ? `[${text}]` : text);
        return edges.call(this, l, r, frame);
      });
      try {
        renderPackingReceipt(params);
      } finally {
        vi.restoreAllMocks();
      }
      return texts;
    };

    it('telefonla gelen paket: PAKET, büyük sıra numarası, telefon ayrı, alınacak para en altta', () => {
      expect(drawn(baseParams())).toEqual([
        'Pide Salonu',
        'PAKET | 15',
        'Adisyon No: 15 | 17.11.2026  19:10',
        'Personel: Kasa',
        'Sipariş Kanalı: Paket / Adrese Teslim',
        'Müşteri: Ayşe Yılmaz',
        'Adres: Cumhuriyet Mah. Atatürk Cad. No: 12 Daire: 4',
        'Tarif: Zile basmayın',
        'Telefon: 0532 000 00 00',
        'NOT: ÇATAL BIÇAK İSTEMİYOR',
        'Kaşarlı',
        '(DİLİMLENSİN)',
        'TUTAR | 360,00 ₺',
        '[KAPIDA KART | 360,00 ₺]',
        'AFİYET OLSUN',
      ]);
    });

    it('Trendyol Go: kısa numara büyük, arama kodu telefonun altında, uzun numara ikinci kez yazılmaz', () => {
      const texts = drawn(PACKING_SCENARIOS['packing-platform-paid']!);
      expect(texts.slice(1, 5)).toEqual([
        'TRENDYOL GO | 047',
        'Adisyon No: 23 | 28.12.2026  19:10',
        'Personel: Kasa',
        'Sipariş Kanalı: Trendyol Go',
      ]);
      expect(texts).toContain('Telefon: 0212 000 00 00');
      expect(texts).toContain('Arama kodu: 11999999999');
      expect(texts.some((t) => t.startsWith('Sipariş kodu'))).toBe(false);
      expect(texts).toContain('[ÖDENDİ | Müşteriden para alınmaz]');
    });

    it('Yemeksepeti: uzun kod kaybolmaz', () => {
      const texts = drawn(PACKING_SCENARIOS['packing-platform-cash']!);
      expect(texts[1]).toBe('YEMEKSEPETİ | 42');
      expect(texts).toContain('Sipariş kodu: n0s1-w0k1');
    });

    it('telefon boş, yalnız arama kodu gelirse kod telefon numarası gibi basılmaz', () => {
      const texts = drawn({ ...PACKING_SCENARIOS['packing-platform-paid']!, customer_phone: '(11999999999)' });
      expect(texts).toContain('Arama kodu: 11999999999');
      expect(texts).not.toContain('(11999999999)');
    });

    it('porsiyon adedin yanında, ürün başına tek satır; ürünlerin arasında çizgi yok (Amd17 K4)', () => {
      const rows: string[] = [];
      const { itemRow, rule } = ReceiptCanvas.prototype;
      vi.spyOn(ReceiptCanvas.prototype, 'itemRow').mockImplementation(function (this: ReceiptCanvas, qty, name, ...rest) {
        rows.push(`${qty} ${name}`);
        return itemRow.call(this, qty, name, ...rest);
      });
      vi.spyOn(ReceiptCanvas.prototype, 'rule').mockImplementation(function (this: ReceiptCanvas, style) {
        rows.push(style ?? 'solid');
        return rule.call(this, style);
      });
      renderPackingReceipt(baseParams());
      expect(rows.slice(-4)).toEqual(['solid', '1 Tam Karışık Pide', '2 Kola', 'solid']);
      expect(rows).not.toContain('dotted');
    });

    it('uzun porsiyon adı ürün adına yer bırakmaz: seçeneklerle birlikte alta yazılır', () => {
      const long = 'Bir buçuk porsiyon, ince hamur';
      const item = { ...baseParams().items[0]!, variantName: long };
      expect(qtyAndDetails(item)).toEqual({ qty: '1', details: [long, 'Kaşarlı'] });
      expect(qtyAndDetails({ ...item, variantName: 'Bir buçuk' })).toEqual({ qty: '1 Bir buçuk', details: ['Kaşarlı'] });
      expect(drawn(baseParams({ items: [item] }))).toContain(`${long}, Kaşarlı`);
    });

    it('para alınmışsa yeniden basılan fiş para istemez; kapıda ödenen platform siparişinde de', () => {
      const bands = (p: PackingReceiptParams): string[] => drawn(p).filter((t) => t.startsWith('['));
      expect(bands(baseParams({ paid: true }))).toEqual(['[ÖDENDİ]']);
      expect(bands({ ...PACKING_SCENARIOS['packing-platform-cash']!, paid: true })).toEqual(['[ÖDENDİ]']);
    });

    it('kendiliğinden kabul edilen platform siparişinde personel yerine bunu yazar; personelsiz kendi paketimizde "-"', () => {
      expect(drawn({ ...PACKING_SCENARIOS['packing-platform-paid']!, server_name: null })).toContain('Personel: Otomatik kabul');
      expect(drawn(baseParams({ server_name: null }))).toContain('Personel: -');
    });

    it.each([
      ['5390000000', '0539 000 00 00'],
      ['+90 539 000 0000', '0539 000 00 00'],
      ['02120000000', '0212 000 00 00'],
      ['53900000000', '53900000000'], // typed wrong: shown as it is, not repaired
      ['444 0 000', '444 0 000'],
    ])('telefon %s → %s', (raw, shown) => {
      expect(drawn(baseParams({ customer_phone: raw }))).toContain(`Telefon: ${shown}`);
    });

    it('ödeme türü bilinmiyorsa para çerçevesi basılmaz', () => {
      expect(drawn(baseParams({ planned_payment_type: null })).filter((t) => t.startsWith('['))).toEqual([]);
    });
  });

  it('tüm paket kanalları ve ödeme türleri ile THROW etmez', () => {
    for (const order_type of ['takeaway', 'delivery'] as const) {
      for (const planned_payment_type of ['cash', 'card', 'transfer', null] as const) {
        expect(() =>
          renderPackingReceipt(baseParams({ order_type, planned_payment_type })),
        ).not.toThrow();
      }
    }
  });
});
