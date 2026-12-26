# Aktif Plan — PUSULA'yı bitirme

> Üzerinde çalışılan işin tek kaynağı. Faz değişince **tamamen yenilenir**; önceki içerik git geçmişindedir.
> Oturum durumu: `docs/context-anchor.md` §2 · Yol haritası: `docs/roadmap-v51-coklu-sube.md` (PUSULA) · Kararlar: `.claude/memory/decisions.md`.

**Son güncelleme:** 2026-12-26 · **Ürün sahibi talebi:** PUSULA hızlı ve kaliteli tamamlansın, açık iş kalmasın.

## Ürün sahibi kararları (2026-12-25)

| Konu | Karar |
|---|---|
| İade | Yalnız yönetici; tam veya kısmi, sebep yazılır. Yapıldığı günün raporunda eksi görünür, eski günlerin raporu değişmez |
| İndirim | Hesabın tamamına, yüzde veya TL. Yönetici ve kasiyer **sınırsız** (öneri kasiyerde %10 sınırdı); garson yapamaz. Her indirim yapanın adıyla kaydedilir |
| Abonelik ücreti | Satış **havaleyle** başlar, yönetim ekranından "alındı" işaretlenir. Kartla otomatik çekim sözleşme hazır olunca eklenir; satış onu beklemez |
| Yazıcı programının imzası | Sertifika **ilk müşteriden önce** alınır; o güne kadar güncelleme elle kurulur |

## Sıra

Her satır: kendi ADR'si → kod → testler → incelemeler → birleştirme → onayla yayın. Bir satır bitmeden sonraki açılmaz; dışarıyı bekleyen satır atlanır, sırası gelince dönülür.

| # | İş | Beklediği | Durum |
|---|---|---|---|
| 0 | Bilinen dört küçük hata | — | ✅ canlıda 26 Ara (#975) |
| 1 | **İade** (ADR-063, 5 PR) | — | ✅ canlıda 26 Ara, web + telefon (#978, #979, #982) |
| 2 | **İndirim** (ADR-064 Accepted, 8 PR) | — | PR-1 ✅ #984 (canlıda, kullanılmıyor); PR-2 (toplam) ✅ #986; PR-3 (fişler) ✅ #988; PR-4 (raporlar) ✅ #989; PR-5 (web gösterimi) ✅ #990; PR-6 (telefon gösterimi) ✅ #991; PR-7 (uç) → #993; **PR-2…PR-6 ✅ canlıda + telefonda (26 Ara)**; sırada PR-8 (düğme), PR-7 onunla iner |
| 3 | **Platform yönetim ekranı** (S6): işletme listesi, deneme uzatma, kilit açma, havale "alındı" | — | |
| 4 | **Veri yaşam döngüsü** (S7): saklama, dışa aktarma, silme | saklama süresi avukattan; kod süreyi ayardan okur, beklemez | |
| 5 | **Yazıcı programının imzası** (OPS-9, ADR-048 / #822) | sertifika satın alma [USER] | |
| 6 | **Yazıcı programının kendini güncellemesi** (OPS-2b) | 5 | |
| 7 | **Kartla otomatik tahsilat** (S5) | ödeme kuruluşu sözleşmesi [USER] | |
| 8 | **Yemek platformları** (Katman 4) | 1, 2 + sipariş kanalı alanı + ortaklık başvuruları [USER] | araştırma yazıldı 26 Ara → `docs/research/yemek-platformlari.md`: önce Uber Eats Trendyol Go, sonra Yemeksepeti (GetirYemek yeni bağlantı vermiyor); kod yok |

## Yalnız ürün sahibinin yapabileceği işler

Bekleme süresi uzun olanlar önce başlamalı; kod bunları beklerken durmaz.

1. Avukat (sözleşme, aydınlatma metni, kilitli hesabın saklama süresi) ve mali müşavir → kayıt ekranı bunlarsız açılamaz.
2. Yemek platformları: Yemeksepeti'ne ve Uber Eats Trendyol Go'ya sorulacaklar `docs/research/yemek-platformlari.md` "Kim, ne zaman" bölümünde.
3. Ödeme kuruluşu başvurusu (kart tahsilatı).
4. İmza sertifikası (fiyat ve sağlayıcı karşılaştırması 5. işin başında hazırlanır).
5. Dükkân ziyareti: yazıcı programı 0.0.8, arayan numara köprüsü, kasaya kasiyer hesabı.
6. İki adımlı girişin gerçek kutuyla denenmesi · Sentry geçmişine birlikte bakış.

## Bitiş ölçütü

1–8. satırlar kapandığında PUSULA biter. Şunlar bilerek ölçütün **dışındadır**, tetikleyicisi gelince açılır:

- `MIM-3` (Redis): yalnız ikinci sunucu gerekirse. `OPS-1` ikinci sunucu: ADR-051'deki tetikleyici.
- `KOD-2`, `KOD-6`, `KOD-8`, `TEST-1`: yalnız o modüle zaten dokunulurken.
- `GUV-5` (argon2id), `TEST-2` (mobil otomatik test): güvenlik ya da hata gerekçesi doğarsa.
- Tanıtım sitesi: ayrı proje, bu depoya girmez.

## Tarihi olan bakım işleri

- **4 Oca 2027:** sır rotasyonu (`docs/ops/deploy.md`, ADR-050) · **Ocak gecesi:** sunucuda Node 24 (ADR-058 kademe 2).
- **Şubat 2027:** Google Play kod karartma (R8) eşiği; bir sonraki mağaza sürümünden önce. RN'de küçültme çalışma zamanını bozabilir → cihazda dene.
- Her ay ~14'ü: Hetzner ödemesi elle [USER] · her ayın 1'i: yedek tatbikatı.

## Bekleyen teknik borç

- İstemci refresh geri çekilmesi (ADR-002 Amd8 C-2) · osv kalanı (axios, react-router, xlsx, exceljs, zod 4, kysely) · `docs/audit/low-nit-devir.md`.

## Değişmeyen kurallar

- Yayın GitHub birleştirmesiyle **olmaz**: `git push prod` + sunucuda `pos-release deploy main` (`docs/ops/deploy.md` §11). Yayın, sunucu ayarı ve OTA her seferinde onay ister.
- `main`'e doğrudan push yok; birleştirme yalnız head SHA'da `ci` + `Playwright Smoke (Chromium)` yeşilken.
- Geçişli yayından önce yedek; canlı veri indeksleri restoran kapalıyken.
