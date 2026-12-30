import { describe, expect, it } from 'vitest';
import {
  PAD_X_PACKAGE,
  ReceiptCanvas,
  RECEIPT_WIDTH,
  SIZES,
  computeLineHeight,
  wrapToWidth,
} from './canvas-render.js';

/**
 * ADR-004 Amendment 9 — raster çizim katmanı birim testleri. `wrapToWidth` ve
 * `computeLineHeight` saf (font-ölçümü enjekte edilir). `ReceiptCanvas.build`
 * gerçek canvas üretir (yapısal: genişlik sabit, içerik arttıkça yükseklik artar).
 */

describe('computeLineHeight', () => {
  it('boyut × 1.35 (yuvarlanmış)', () => {
    expect(computeLineHeight(20)).toBe(27); // 27.0
    expect(computeLineHeight(24)).toBe(32); // 32.4 → 32
    expect(computeLineHeight(40)).toBe(54); // 54.0
  });

  it('her SIZES ölçeği pozitif satır-yüksekliği üretir', () => {
    for (const size of Object.values(SIZES)) {
      expect(computeLineHeight(size)).toBeGreaterThan(size);
    }
  });
});

describe('wrapToWidth (enjekte edilen ölçümle)', () => {
  // Sahte ölçüm: her karakter 10 birim → maxWidth=100 ⇒ satır başına 10 karakter.
  const measure = (s: string): number => s.length * 10;

  it('sığan kısa metin tek satır', () => {
    expect(wrapToWidth(measure, 'kisa metin', 200)).toEqual(['kisa metin']);
  });

  it('uzun metni kelime sınırında böler (her satır maxWidth içinde)', () => {
    const lines = wrapToWidth(measure, 'aaaa bbbb cccc dddd', 100);
    expect(lines.length).toBeGreaterThan(1);
    for (const ln of lines) expect(measure(ln)).toBeLessThanOrEqual(100);
  });

  it('kolon genişliğini aşan tek kelimeyi sert böler', () => {
    const lines = wrapToWidth(measure, 'aaaaaaaaaaaaaaaa', 100); // 16 char
    expect(lines.length).toBeGreaterThan(1);
    for (const ln of lines) expect(measure(ln)).toBeLessThanOrEqual(100);
    expect(lines.join('')).toBe('aaaaaaaaaaaaaaaa'); // içerik korunur
  });

  it('boş metin tek boş satır döner (çökmz)', () => {
    expect(wrapToWidth(measure, '', 100)).toEqual(['']);
    expect(wrapToWidth(measure, '   ', 100)).toEqual(['']);
  });
});

describe('ReceiptCanvas.build', () => {
  it('genişlik daima RECEIPT_WIDTH (576) ve yükseklik > 0', () => {
    const canvas = new ReceiptCanvas()
      .centered('DİLAN PİDE', { size: SIZES.header, bold: true })
      .build();
    expect(canvas.width).toBe(RECEIPT_WIDTH);
    expect(canvas.height).toBeGreaterThan(0);
  });

  it('daha çok içerik → daha yüksek canvas (yükseklik-hesap birikimli)', () => {
    const short = new ReceiptCanvas()
      .centered('X', { size: SIZES.meta })
      .build().height;
    const tall = new ReceiptCanvas()
      .centered('X', { size: SIZES.meta })
      .left('bir', { size: SIZES.meta })
      .left('iki', { size: SIZES.meta })
      .rule('solid')
      .leftRight('sol', 'sag', { size: SIZES.meta })
      .build().height;
    expect(tall).toBeGreaterThan(short);
  });

  it('Türkçe + ₺ çizimi THROW etmez (font glyph var)', () => {
    expect(() =>
      new ReceiptCanvas()
        .centered('Çiğ köfte ş/ı/İ/ğ/Ğ/ö/ü — 1.234,56 ₺', { size: SIZES.itemName })
        .build(),
    ).not.toThrow();
  });

  // ADR-004 Amendment 10 — saf vektör-ikon builder adımı.
  describe('icon (ADR-004 Amd10)', () => {
    it('heightPx toplam yüksekliğe eklenir (ölç-sonra-çiz akışı korunur)', () => {
      const without = new ReceiptCanvas()
        .centered('X', { size: SIZES.meta })
        .build().height;
      const withIcon = new ReceiptCanvas()
        .icon(() => undefined, 90)
        .centered('X', { size: SIZES.meta })
        .build().height;
      expect(withIcon).toBe(without + 90);
    });

    it('draw closure merkez koordinatını (RECEIPT_WIDTH/2, top+heightPx/2) alır', () => {
      const seen: Array<{ cx: number; cy: number }> = [];
      new ReceiptCanvas()
        .icon((_ctx, cx, cy) => seen.push({ cx, cy }), 90)
        .build();
      expect(seen).toEqual([{ cx: RECEIPT_WIDTH / 2, cy: 16 + 45 }]); // PAD_TOP=16
    });

    it('çizim THROW etmez ve pikselleri değiştirir (boş canvas değil)', () => {
      const blank = new ReceiptCanvas().icon(() => undefined, 90).build();
      const drawn = new ReceiptCanvas()
        .icon((ctx, cx, cy) => {
          ctx.fillStyle = '#000000';
          ctx.fillRect(cx - 20, cy - 20, 40, 40);
        }, 90)
        .build();
      expect(
        blank.toBuffer('image/png').equals(drawn.toBuffer('image/png')),
      ).toBe(false);
    });
  });

  // ADR-004 Amendment 16 + 17 — paket fişinin çerçeveleri.
  describe('edges + boxed + boxedCentered (ADR-004 Amd16, Amd17)', () => {
    const pixel = (canvas: ReturnType<ReceiptCanvas['build']>, x: number, y: number): number =>
      canvas.getContext('2d').getImageData(x, y, 1, 1).data[0] as number;

    /** Share of black dots in a picture. */
    const blackShare = (canvas: ReturnType<ReceiptCanvas['build']>): number => {
      const { data } = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
      return data.filter((v, i) => i % 4 === 0 && v < 128).length / (canvas.width * canvas.height);
    };
    const DOOR = [{ text: 'KAPIDA NAKİT', size: SIZES.itemBig }, { text: '1.347,50 ₺', size: SIZES.doorAmount }] as const;

    it('para çerçevede yazar, siyah dolgu yoktur (Amd17)', () => {
      const canvas = new ReceiptCanvas({ padX: PAD_X_PACKAGE }).edges(...DOOR, true).build();
      const middle = Math.floor(canvas.height / 2);
      expect(pixel(canvas, PAD_X_PACKAGE, middle)).toBe(0); // the frame, at the edge of the paper
      expect(pixel(canvas, RECEIPT_WIDTH - PAD_X_PACKAGE - 1, middle)).toBe(0);
      expect(pixel(canvas, PAD_X_PACKAGE + 7, middle)).toBe(255); // white inside it
      expect(blackShare(canvas)).toBeLessThan(0.3);
    });

    it('platform adı ile numara bir satıra sığmazsa alt alta yazılır, taşmaz', () => {
      const name = { text: 'YEMEKSEPETİ', size: SIZES.source };
      const height = (number: string): number => new ReceiptCanvas({ padX: PAD_X_PACKAGE }).edges(name, { text: number, size: SIZES.bagNumber }).build().height;
      expect(height('1015')).toBe(height('7'));
      expect(height('101534')).toBeGreaterThan(height('7'));
      // Wider than the paper: more lines, nothing drawn outside it.
      expect(height('N0S1W0K1X7Y2Z9Q4')).toBeGreaterThan(height('101534'));
    });

    it('ÖDENDİ çerçevesi: Ö ve İ noktaları üst çizgiye değmez', () => {
      const canvas = new ReceiptCanvas().boxedCentered([{ text: 'ÖDENDİ', size: SIZES.callout }]).build();
      const { data } = canvas.getContext('2d').getImageData(30, 16 + 4, RECEIPT_WIDTH - 60, 3); // PAD_TOP=16, border 4
      expect(data.filter((_, i) => i % 4 === 0).every((v) => v === 255)).toBe(true);
    });

    it('uzun not çerçevenin içinde satırlara bölünür, çerçeve büyür', () => {
      const one = new ReceiptCanvas().boxed('NOT: ACI SOS', { size: SIZES.meta, bold: true }).build();
      const many = new ReceiptCanvas().boxed('NOT: ' + 'ZİLE BASMAYIN '.repeat(12), { size: SIZES.meta, bold: true }).build();
      expect(many.height).toBeGreaterThan(one.height * 2);
      expect(pixel(many, 21, Math.floor(many.height / 2))).toBe(0); // left edge of the frame
      expect(pixel(many, RECEIPT_WIDTH - 10, Math.floor(many.height / 2))).toBe(255); // nothing outside it
    });
  });

  // ADR-027 Amendment 3 K2 — ortak adet-kolonu (kasa fişi hizası).
  describe('qtyColumnWidth (ADR-027 Amd3 K2)', () => {
    const opts = { size: SIZES.itemName, bold: true };

    it('en GENİŞ adet metnine göre hesaplar', () => {
      const rc = new ReceiptCanvas();
      const mixed = rc.qtyColumnWidth(['1', '2 Bir buçuk'], opts);
      const widestOnly = rc.qtyColumnWidth(['2 Bir buçuk'], opts);
      expect(mixed).toBe(widestOnly);
      expect(mixed).toBeGreaterThan(rc.qtyColumnWidth(['1', '2'], opts));
    });

    it('taban genişliğin (40px) altına inmez', () => {
      const rc = new ReceiptCanvas();
      expect(rc.qtyColumnWidth(['1'], opts)).toBeGreaterThanOrEqual(40);
      expect(rc.qtyColumnWidth([], opts)).toBe(40);
    });

    it('qtyColPx geçilen itemRow, satırın kendi genişliğini YOK SAYAR', () => {
      // Aynı kalem iki kez: biri dar, biri geniş ortak kolonla → çıktı farklı.
      const narrow = new ReceiptCanvas()
        .itemRow('1', 'Ayran', '25,00', opts, 40)
        .build();
      const wide = new ReceiptCanvas()
        .itemRow('1', 'Ayran', '25,00', opts, 200)
        .build();
      expect(narrow.toBuffer('image/png').equals(wide.toBuffer('image/png'))).toBe(
        false,
      );
    });
  });
});
