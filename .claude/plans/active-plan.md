# Aktif Plan — PUSULA'yı bitirme

> Üzerinde çalışılan işin tek kaynağı. Faz değişince **tamamen yenilenir**; önceki içerik git geçmişindedir.
> Oturum durumu: `docs/context-anchor.md` §2 · Yol haritası: `docs/roadmap-v51-coklu-sube.md` (PUSULA) · Kararlar: `.claude/memory/decisions.md`.

**Son güncelleme:** 2026-12-30 · **Ürün sahibi talebi:** PUSULA hızlı ve kaliteli tamamlansın, açık iş kalmasın.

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
| 8 | **Yemek platformları** (Katman 4, ADR-067) | Yemeksepeti belgeleri | **kod bitti 28 Ara** (PR-1…8: #1027–#1035, canlıda). **Trendyol Go 28 Ara'da gerçek hesapla bağlandı**, **29 Ara'da açıldı** (yayın `e1d7c56`), kapıda nakit ilk sipariş kabulden teslime doğru çalıştı; kalan: internetten ödenmiş sipariş, telefon OTA'sı, aşağıdaki P1–P9. **Yemeksepeti başvuruyu 29 Ara'da onayladı**, kullanıcı adı bildirildi; Direct izni, test restoranı ve belgeler bekleniyor |

## İş paketleri (ürün sahibi, 30 Ara: "hepsini 5'li paketlere ayır ve 5 5 hallet")

Sırayla yürür; dışarıyı ya da bir tarihi bekleyen satır paketini durdurmaz. "Başla" P1–P9 için de verildi; davranışı değiştiren satırdan önce ADR-067'ye ek yazılır. Canlı yayın, posta ve OTA her seferinde ayrıca onay ister.

| Paket | 1 | 2 | 3 | 4 | 5 |
|---|---|---|---|---|---|
| **1 — ✅ canlıda 30 Ara** (köprü anahtarı ve posta hariç) | Yemeksepeti'ye yedek bilgisinin düzeltmesi + anket taslağı | P1 ekran kilidi | P4 tek ürün iptali uyarısı | P9 tek indirim satırı | Eski ortak köprü anahtarının kaldırılması (ADR-052 PR-5; #1053 taslak, canlı sayaç ölçülecek) |
| **2 — sürüyor, platform** | ✅ P2 teslim penceresi (#1061, canlıda 30 Ara 21:10) | ✅ P3 "platform hesabımdan düştü" iadesi (#1061, canlıda 30 Ara 21:10) | ✅ P6 bağlantı kopunca dükkânı kapatma (#1063, canlıda 2 Oca 13:26; ayar kapalı başlar, canlıda ilk deneme ürün sahibiyle, `deploy.md` §22.9) | ✅ P7 tükenen ürün ve dükkâna ara verme (ADR-067 Amd11, #1066, canlıda 2 Oca 13:26; canlıda ilk deneme ürün sahibiyle, `deploy.md` §22.10) | K6.2 IP sınırının yerine geçecek karar |
| **3 — ürün** | P8 platforma göre rapor | Kayıtta robot koruması (ADR-055 PR-3) | Denetimin satışa bağlı kod işleri | Mutfak fişi kuyruğa girmeden çökme boşluğu | xlsx, kysely, zod güncellemeleri |
| **4 — birlikte, tarihli** | ✅ Telefon OTA'sı (30 Ara, `48455502`) | İnternetten ödenmiş sipariş | Yeni fişin kâğıtta kontrolü | ✅ Canlı yedek denemesi (2 Oca, #1065); deneme e-postası Şubat'ta | Trendyol'da Cumartesi (3–8 Oca) |
| **5 — sunucu, dükkân kapalıyken** | Bekleyen yeniden başlatma | Sır yenileme (4 Oca) | Node 24 (ADR-058 kademe 2) | Parolalı yeni root anahtarı | Yeni sunucuya dönüş tatbikatı (ADR-051 PR-1) |
| **6 — izleme ve kararlar** | UptimeRobot [USER] | Hetzner dışı ikinci yedek kararı [USER] | Sentry geçmiş taraması | DMARC sıkılaştırma (en erken 31 Ara) | GitHub deposu gizli mi [USER] |
| **7 — dükkânda** | Yazıcı programı 0.0.8 | Arayan numara programı | Kasa yazıcısının kafası | Ürünleri Eşle | İki adımlı giriş denemesi |
| **8 — [USER], dışarıda** | Avukat | Mali müşavir + firma | İmza sertifikası | Ödeme kuruluşu | Trendyol paneli + Migros |
| **9 — cevap gelince** | Kaydın açılması | S7 PR-8 (silme) | İmzalı yayın + kendini güncelleme | S5 kartla tahsilat | Yemeksepeti denemesi ve açılışı |

## Önümüzdeki günler (ürün sahibi onayladı 28 Ara; dükkân 31 Ara – 2 Oca kapalı)

| Gün | İş | Kim |
|---|---|---|
| 29 Ara Salı | ✅ Üç yayın · Trendyol "Açık" · kapıda nakit sipariş uçtan uca · yeni paket fişleri · Yemeksepeti onayı | Claude + ürün sahibi |
| 30 Ara Çarşamba | Telefon güncellemesi: bir garsonun Android telefonunda dene, onayla gönder · internetten ödenmiş bir sipariş, fişi ve gün sonu | birlikte |
| 31 Ara Perşembe | Dükkân kapalı. Canlıya dokunulmaz. ("Kalan süre" göstergesi 29 Ara'da öne alındı: ekran hazırdı, süre yazılmıyordu; ADR-067 Amd7, ✅ canlıda 29 Ara 22:06) | Claude |
| 1 Oca Cuma | Dükkân kapalı. Aylık yedek tatbikatı | Claude |
| 2 Oca Cumartesi | Dükkân kapalı. Yemeksepeti cevabı geldiyse kurulum hazırlığı | Claude |
| 3–8 Oca | 🔴 Trendyol panelinde **Cumartesi yeniden açılır** (11:30–19:00) · Trendyol ilk günlerinin bulguları · Yemeksepeti denemesi | birlikte |

Ardından 4 Oca: sır rotasyonu.

## Platform siparişi iyileştirmeleri (ürün sahibi, 29 Ara: "plana yaz")

İlk gerçek siparişten ve başka bir programı kullanan bir restoranın cevaplarından çıktı. P1 (#1052), P4 (#1054) ve P9'un indirim satırı (#1055) canlıda (30 Ara). Kalanı paket 2 ve 3'te; davranışı değiştiren her satırdan önce ADR-067'ye ek yazılır.

| # | İş | Neden | Ön koşul |
|---|---|---|---|
| P1 | **Ekranda kilit:** platform siparişinde ürün, adet, fiyat, indirim ve müşteri değişikliği baştan kapalı; "ek ürün için yeni paket açın" yazar | Sunucu zaten reddediyor (K2), ekran Kaydet'e kadar söylemiyor | HCI + Türkçe incelemesi |
| P2 | **Teslim penceresi:** "Ne kadar aldın, nasıl aldın?" Tutar ve tür dolu gelir; eksik ürün için tutar düşer, nakit/kart değişir, sebep seçilir | Eksik ürünün ücreti elle düşülüyor; nakit seçen müşteri kart verebiliyor. Bugün tam tutar ve platformun dediği tür yazılıyor | ADR eki (K3) · internetten ödenende ücretin nasıl düşüldüğü ve komisyonun hangi tutardan kesildiği sorulacak |
| P3 | **"Platform hesabımdan düştü" iadesi:** kapıda ödenmiş siparişte de | Platform iadeyi restoranın hesabından kesiyor; bugün `REFUND_TYPE_MISMATCH`, nakit yazmak kasayı bozar | ADR-063 + ADR-067 K3 eki |
| P4 | **Panelden tek ürün iptali** programda en az uyarı verir | Fark edilmiyor, kurye eski tutarı ister | — |
| P5 | **Fiş düzeni:** platform adı şeritte, büyük numara, not çerçevede, telefon ayrı, alınacak para siyah şeritte, bisiklet iki paket fişinde de | Ürün sahibi iki fişi düzensiz buldu; üçüncü taslağı onayladı (29 Ara) | ADR-004 Amd16; ✅ canlıda 29 Ara (#1046, eski bilgilerle #1047), son hâli **kâğıtta kontrol** bekliyor |
| P6 | **İnternet kesilince dükkânı platformda kapatma** (izin verilmişse) | Yazıcı bağlantısı koparsa otomatik kabul durur, Trendyol 7 dakikada iptal eder | 🔶 kapsam: ADR-067'de yok, ek + açık onay. **29 Ara: Yemeksepeti'nin Direct izni için gerekli** (belgede zorunlu; `POS vendor availability status` ucuyla) |
| P7 | **Tükenen ürünü / dükkânı programdan kapatma** | Tek yerden kapatmak platformda da geçerli olsun | 🔶 kapsam: P6 ile aynı |
| P8 | **Platforma göre rapor** (adet, ciro, iptal) | Bugün yalnız toplam platform satışı var | ikinci platform bağlanınca; ADR-015 eki |
| P9 | **Yemeksepeti açılmadan önce:** fişte, ekranda ve indirme dosyasında indirimin platform/restoran dağılımı görünmez, tek toplam satırı yazılır | Platformun şartı; bugün fişte "Kalan (platformdan)", indirme dosyasında iki ayrı indirim sütunu var | platformun belgeleri netleşince; ADR-067 K3/K4 eki |

Kodsuz iş [USER]: *Yemek Platformları → Ürünleri Eşle*. Eşleme yokken platform ürünleri "En çok satanlar" ve kategori raporuna girmez.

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

- Dükkânı platformda süreli kapatma ("ara ver") · bağlantı kartında "son okuma" saati (`docs/research/yemek-platformlari.md`, 28 Ara).

## Bekleyen teknik borç

- İstemci refresh geri çekilmesi (ADR-002 Amd8 C-2) · osv kalanı (xlsx, zod 4, kysely) · `docs/audit/low-nit-devir.md`.

## Değişmeyen kurallar

- Yayın GitHub birleştirmesiyle **olmaz**: `git push prod` + sunucuda `pos-release deploy main` (`docs/ops/deploy.md` §11). Yayın, sunucu ayarı ve OTA her seferinde onay ister.
- `main`'e doğrudan push yok; birleştirme yalnız head SHA'da `ci` + `Playwright Smoke (Chromium)` yeşilken.
- Geçişli yayından önce yedek; canlı veri indeksleri restoran kapalıyken.
