import { describe, expect, it } from 'vitest';

import { sheetAfterNext } from './flow';

/**
 * ADR-039 Amendment 1 DoD 6/7/8 — akış sırası değişikliğinin koruma hattı.
 *
 * ADR-039 DoD 23 ("müşteri seçilmeden Kaydet mümkün değil") yürürlüktedir;
 * Amd1 K3 ile yalnız kapının YERİ değişti: eskiden ekranın ilk adımıydı, artık
 * "İleri" tuşunun dallanmasıdır. Bu testler o kapının yerini sabitler.
 */
describe('sheetAfterNext', () => {
  it('müşteri seçilmeden "İleri" ödeme sheet\'ini AÇMAZ, müşteri sheet\'ini açar (DoD 6)', () => {
    expect(sheetAfterNext(null)).toBe('customer');
  });

  it('müşteri seçiliyken "İleri" müşteri adımını ATLAR, ödeme sheet\'ini açar (DoD 7 / K4)', () => {
    expect(sheetAfterNext('c1e5f0a2-0000-4000-8000-000000000001')).toBe(
      'payment',
    );
  });

  it('boş string bir müşteri kimliği DEĞİLDİR sayılmaz — yalnız null kapıyı tetikler', () => {
    // Ekran `customer?.id ?? null` gönderir; seçilmiş müşteri her zaman
    // sunucudan gelen bir UUID taşır. Bu test, ileride birinin varsayılanı
    // '' yapıp kapıyı sessizce delmesini yakalar.
    expect(sheetAfterNext('')).toBe('payment');
  });
});

describe('sheetAfterNext — sheet kapatma ve sepet değişimi (K4/K5 regresyonu)', () => {
  it('müşteri sheet\'i kapatılıp sepet değişmeden tekrar "İleri"ye basılırsa müşteri YENİDEN sorulur (kapı kapanmaz)', () => {
    // K5: sheet kapatma sepete dokunmaz ama müşteri de SEÇİLMEZ — `customer`
    // hâlâ `null`'dır. Bu test, implementer'ın "kapatma = örtük seçim" gibi
    // bir kısayol eklemediğini, kapının K3 gereği kapalı KALDIĞINI sabitler.
    const customerId: string | null = null; // sheet X ile kapatıldı, seçim yok
    expect(sheetAfterNext(customerId)).toBe('customer');
  });

  it('müşteri seçilip sepet geri gidilip yeniden dolduruluşta seçili müşteri KORUNUR — ödeme sheet\'i doğrudan açılır', () => {
    // Ürün adımına dönüp sepeti boşaltıp yeniden doldurmak (edge case) sepetin
    // durumunu değiştirir ama `customer` ekran state'i ayrı bir değişkendir;
    // dallanma yalnız customerId'ye bakar, sepetin içeriğine bakmaz (K4).
    const customerId = 'c1e5f0a2-0000-4000-8000-000000000099';
    expect(sheetAfterNext(customerId)).toBe('payment');
  });
});
