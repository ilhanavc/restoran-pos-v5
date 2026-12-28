# Aktif Plan — PUSULA'yı bitirme

> Üzerinde çalışılan işin tek kaynağı. Faz değişince **tamamen yenilenir**; önceki içerik git geçmişindedir.
> Oturum durumu: `docs/context-anchor.md` §2 · Yol haritası: `docs/roadmap-v51-coklu-sube.md` (PUSULA) · Kararlar: `.claude/memory/decisions.md`.

**Son güncelleme:** 2026-12-28 · **Ürün sahibi talebi:** PUSULA hızlı ve kaliteli tamamlansın, açık iş kalmasın.

## Ürün sahibi kararları (2026-12-25)

| Konu | Karar |
|---|---|
| İade | Yalnız yönetici; tam veya kısmi, sebep yazılır. Yapıldığı günün raporunda eksi görünür, eski günlerin raporu değişmez |
| İndirim | Hesabın tamamına, yüzde veya TL. Yönetici ve kasiyer **sınırsız** (öneri kasiyerde %10 sınırdı); garson yapamaz. Her indirim yapanın adıyla kaydedilir |
| Abonelik ücreti | Satış **havaleyle** başlar, yönetim ekranından "alındı" işaretlenir. Kartla otomatik çekim sözleşme hazır olunca eklenir; satış onu beklemez |
| Yazıcı programının imzası | Sertifika **ilk müşteriden önce** alınır; o güne kadar güncelleme elle kurulur |

## Sıra

Her satır: kendi ADR'si → kod → testler → incelemeler → birleştirme → onayla yayın. Ürün sahibi 26 Ara'da birden çok işin aynı anda yürümesini istedi: birbirine dokunmayan satırlar birlikte ilerler; dışarıyı bekleyen satır atlanır, sırası gelince dönülür.

| # | İş | Beklediği | Durum |
|---|---|---|---|
| 0 | Bilinen dört küçük hata | — | ✅ canlıda 26 Ara (#975) |
| 1 | **İade** (ADR-063, 5 PR) | — | ✅ canlıda 26 Ara, web + telefon (#978, #979, #982) |
| 2 | **İndirim** (ADR-064, 8 PR) | — | ✅ canlıda 26 Ara, düğme dâhil (#984, #986, #988–#991, #993, #995; Kaydet'i bekler #997) + OTA |
| 3 | **Platform yönetim ekranı** (S6): işletme listesi, deneme uzatma, kilit açma, havale "alındı" | — | ✅ canlıda ve açık 27 Ara (#1006–#1009, #1012–#1015; `deploy.md` §20) |
| 4 | **Veri yaşam döngüsü** (S7): saklama, dışa aktarma, silme | saklama süresi avukattan | 7/8 parça canlıda 27 Ara (#1011, #1015, #1017, #1018, #1020, #1022, #1024); "Verilerimi indir" **açık**, silme **kapalı**; kalan PR-8 avukatın cevabını bekler |
| 5 | **Yazıcı programının imzası** (OPS-9, ADR-048 / #822) | sertifika satın alma [USER] | ADR-048 Accepted 26 Ara: SSL.com IV + eSigner, yılda ~309 $ |
| 6 | **Yazıcı programının kendini güncellemesi** (OPS-2b) | 5 | |
| 7 | **Kartla otomatik tahsilat** (S5) | ödeme kuruluşu sözleşmesi [USER] | |
| 8 | **Yemek platformları** (Katman 4, ADR-067) | Yemeksepeti cevabı | **kod bitti 28 Ara** (PR-1…8: #1027–#1035, canlıda). **Trendyol Go 28 Ara'da gerçek hesapla bağlandı**, ilk sipariş ve iptal doğru düştü; kalan: yayın, telefon OTA'sı, "Açık" denemesi. Yemeksepeti başvurusu gönderildi, cevap bekleniyor |

## Önümüzdeki günler (ürün sahibi onayladı 28 Ara; dükkân 31 Ara – 2 Oca kapalı)

| Gün | İş | Kim |
|---|---|---|
| 29 Ara Salı | İlk fişleri kontrol · onayla yayın: aranabilir telefon + 10 saniyede bir okuma · "Deneme"de sipariş süresini yeniden ölç | Claude + ürün sahibi |
| 30 Ara Çarşamba | Telefon güncellemesi: bir garsonun Android telefonunda dene, onayla gönder · sakin saatte Trendyol "Açık" (otomatik kabul açık): kapıda nakit ve internetten ödenmiş birer sipariş, fişler, gün sonu | birlikte |
| 31 Ara Perşembe | Dükkân kapalı. Canlıya dokunulmaz. Programda "kalan süre" göstergesinin tasarımı | Claude |
| 1 Oca Cuma | Dükkân kapalı. Aylık yedek tatbikatı | Claude |
| 2 Oca Cumartesi | Dükkân kapalı. Yemeksepeti cevabı geldiyse kurulum hazırlığı | Claude |
| 3–8 Oca | 🔴 Trendyol panelinde **Cumartesi yeniden açılır** (11:30–19:00) · Trendyol ilk günlerinin bulguları · Yemeksepeti denemesi | birlikte |

Ardından 4 Oca: sır rotasyonu.

## Yalnız ürün sahibinin yapabileceği işler

Bekleme süresi uzun olanlar önce başlamalı; kod bunları beklerken durmaz.

1. Avukat (sözleşme, aydınlatma metni, kilitli hesabın saklama süresi) ve mali müşavir → kayıt ekranı bunlarsız açılamaz.
2. Yemek platformları: **Yemeksepeti başvurusu 28 Ara'da gönderildi**, cevap bekleniyor. Trendyol Go aranacak (0850 210 75 55: kabul süresi); Migros aranacak (0850 319 29 29: "Pos Firması" listesi). Sözleşme imzadan önce avukata.
3. Ödeme kuruluşu başvurusu (kart tahsilatı).
4. İmza sertifikası (fiyat ve sağlayıcı karşılaştırması 5. işin başında hazırlanır).
5. Dükkân ziyareti: yazıcı programı 0.0.8, arayan numara köprüsü.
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

## Aday fikirler (kapsam kararı ürün sahibinde)

- Dükkânı platformda süreli kapatma ("ara ver") · tükenen ürünü platformda kapatma · bağlantı kartında "son okuma" saati (`docs/research/yemek-platformlari.md`, 28 Ara).

## Bekleyen teknik borç

- İstemci refresh geri çekilmesi (ADR-002 Amd8 C-2) · osv kalanı (xlsx, zod 4, kysely) · `docs/audit/low-nit-devir.md`.

## Değişmeyen kurallar

- Yayın GitHub birleştirmesiyle **olmaz**: `git push prod` + sunucuda `pos-release deploy main` (`docs/ops/deploy.md` §11). Yayın, sunucu ayarı ve OTA her seferinde onay ister.
- `main`'e doğrudan push yok; birleştirme yalnız head SHA'da `ci` + `Playwright Smoke (Chromium)` yeşilken.
- Geçişli yayından önce yedek; canlı veri indeksleri restoran kapalıyken.
