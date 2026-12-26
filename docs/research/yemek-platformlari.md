# Yemek platformları: ne yapmamız gerekiyor

> **Yalnız araştırma.** Kod, şema ve başvuru yok; iş PUSULA'da en sonda ve kendi ADR'sini ister (ADR-046 K10).
> **Erişim tarihi:** bütün kaynaklar 2026-12-26. Etiketler: **Resmî** = platformun kendi sayfası · **Üçüncü taraf** = POS firması ya da haber · **Doğrulanmamış** = açılamadı ya da tek kaynak.

## Kısa sonuç

1. **Dört platform değil, iki kapı var.** Getir ve Trendyol'un yemek işi Uber'de toplanıyor. GetirYemek kendi API başvurularını kapatmış ve işletmeleri Uber Eats Trendyol Go'ya yönlendiriyor (Resmî [1]). Geriye **Uber Eats Trendyol Go** ve **Yemeksepeti** kalıyor.
2. **Önce Uber Eats Trendyol Go.** Belgeleri herkese açık, anahtarı restoran kendi panelinden alıyor, test ortamı var. Okunan sayfalarda yazılım firmasından ayrı sözleşme istendiğine rastlanmadı (Resmî [2][3]); yokluğu doğrulanmış değil.
3. **Yemeksepeti'nde süre bizim elimizde değil.** Erişim Delivery Hero temsilcisinden geçiyor (Resmî [8][9]). Bu yüzden başvurusu koddan çok önce başlamalı.
4. **Kod için beklemek kazançlı.** Uber geçişinde sipariş modeli değişiyor; 2026 sonuna kadar yalnız Bilecik'te uygulanıyor, diğer illerin takvimi açıklanmadı (Resmî [4]). Bugün yazılan kod iki modeli de tanımak zorunda.

## Platformlar

| | Uber Eats Trendyol Go | GetirYemek | Yemeksepeti (Delivery Hero) |
|---|---|---|---|
| Erişim | Satıcı panelinden `supplierId`, API anahtarı ve gizli anahtar; bütün şubelerde aynı [2] | **Yeni API başvurusu kapalı** [1] | Temsilci üzerinden; doğrudan kabul akışı "duruma göre" [8] |
| Test ortamı | Var. Sunucu IP'si tanıtılır, talep 0850 210 7555 [3] | — | Var; Partner Portal'dan açılır [10] |
| Sipariş gelişi | Webhook ya da çekme (sayfa başı en çok 50) [5][6] | Uber Eats Trendyol Go üzerinden | Webhook [8][9] |
| Kabul | `picked`, hazırlama süresiyle [7] | — | Dolaylı akışta sipariş, tablette kabul edildikten sonra gelir; doğrudan akışta POS kabul eder [8] |
| İptal | Tam ya da kısmi; sebep numarası zorunlu [11] | — | POS ret sebebi ve teslim süresi gönderir [8] |
| Menü, aç-kapa | Menü ve Restoran bölümleri var; içerikleri okunmadı [12] | — | Katalog ve uygunluk uçları var [8] |

**Uber Eats'in uluslararası API'si** ayrı bir yol: gizlilik ve lisans sözleşmesi ile Uber'in yazılı onayını istiyor, tam entegrasyon için 4–8 hafta öngörüyor (Resmî [13]). Türkiye'de geçerli yolun Trendyol Go belgeleri olduğu anlaşılıyor.

## Uber Eats Trendyol Go — tasarımı etkileyecek ayrıntılar (Resmî)

- **Ödeme:** kapıda ödeme ayrı türde gelir (nakit, kart, yemek kartları) [5]. Bizim nakit/kart ayrımımız yemek kartını karşılamıyor.
- **Teslimat:** Model 1'de restoranın kuryesi, Model 2'de platformunki. Model 2'de gerçek adres gelmez [5].
- **İndirim:** promosyon satırında `amount.seller` ve `amount.trendyol` ayrı, yanında `sellerCoverageRatio` var [6]. Örnekten okunan anlam: restoranın ve platformun payı ayrı geliyor. Uber geçişinde kupon alanı boş kalır, hepsi promosyondan okunur [4].
- **Müşteri telefonu:** gerçek numara değil, çağrı merkezi ve kod. Geçişten sonra numara siparişten siparişe değişir, 8 haneli kod eklenir [4].
- **Müşteri numarası** geçişte değişir [4] → müşteri eşleştirme anahtarı olarak kullanılamaz.
- **Durumlar:** `Created → Picking → Invoiced → Shipped → Delivered`; iptalde `Cancelled` (bizden kaynaklanmayan) ya da `UnSupplied` (restoran) [11]. Geçişten sonra platform `Invoiced`'a kendiliğinden geçirebilir [4].
- **Webhook:** yalnız HTTP 200 kabul edilir [6]; ulaşılamazsa dakikada bir, **yalnız üç kez** denenir [14]. Sunucu birkaç dakika kapalı kalırsa sipariş kaybolur → webhook'un yanında çekme de şart.
- **Hız sınırı:** aynı uca 10 saniyede en çok 50 istek [2].
- **İade ve yorum uçları** geçişten sonra desteklenmiyor [4][15] → bu ikisine iş yazılmamalı.

## Bizde eksik olan

| Gerekli | Durum |
|---|---|
| İndirim (TL, hesabın tamamına) | ADR-064; sunucu tarafı bu hafta tamamlanıyor |
| İade | ✅ canlıda (ADR-063) |
| Sürümlü yayın ve geri alma | ✅ (ADR-047) |
| **Sipariş kanalı:** hangi platform, platform sipariş numarası | Yok; şema kararı |
| **Platformun ödediği indirim payı:** restoranın alacağı ile müşterinin ödediği ayrı | Yok; ADR-064 K1 tek indirim tutuyor, reddedilen A maddesi bunu bu ADR'ye bıraktı |
| **Ödeme türü:** çevrimiçi ödendi, yemek kartı | Yok |
| **Dışarıdan gelen istek kapısı:** kimlik, tekrar gelen olay, işletme eşleme | Yok; `security-reviewer` zorunlu |
| **Ürün eşleme** ekranı | Yok |
| Anahtarların işletme başına şifreli saklanması | Yok |

## Kim, ne zaman

**Ürün sahibi — şimdi başlayabilir (bekleme süresi uzun):**
1. Yemeksepeti hesap yöneticisine sor: "Kendi adisyon programımı bağlamak istiyorum; POS entegrasyonu için kime ve hangi belgelerle başvurulur, süre ve ücret nedir?"
2. Uber Eats Trendyol Go panelinde "Hesap Bilgilerim → Entegrasyon Bilgileri" sayfasının açık olduğuna bak. **Anahtarı kimseyle paylaşma, sohbete yazma.**
3. Aynı firmaya sor: "Yazılımım başka restoranlara da satılacak; entegratör olarak ayrı kayıt ya da sözleşme gerekir mi? Uber geçişi benim ilimde ne zaman?"
4. GetirYemek'te satış varsa: hesabın Uber Eats Trendyol Go'ya ne zaman taşınacağını sor.

**Biz — sırası gelince:** ADR (kanal, platform indirim payı, ödeme türü, webhook + çekme, müşteri verisi) → önce tek platform, kendi restoranında → sonra Yemeksepeti.

## Cevabı bulunamayanlar

- Ücret, sözleşme koşulları ve onay süresi (hiçbir resmî sayfada yok). Komisyon için internette dolaşan oranlar satıcı bloglarından; **kullanılmamalı**.
- Siparişin kaç dakika içinde kabul edilmesi gerektiği.
- Uber–Getir devrinin kapanış günü: Rekabet Kurulu 2026-06-19'da onayladı [16]; tamamlanma tarihi tek ikincil kaynakta geçiyor (Doğrulanmamış).
- Yemeksepeti sipariş içeriği: indirim payı, ödeme türü, müşteri verisi.
- KVKK: platformdan gelen müşteri verisinde kimin sorumlu olduğu → avukata sorulacak listeye.

## Kaynaklar

1. https://developers.getir.com/food/documentation/giris/entegrasyon-yapisi
2. https://developers.tgoapps.com/docs/authorization
3. https://developers.tgoapps.com/docs/canli-test-ortam-bilgileri
4. https://developers.tgoapps.com/docs/uber-eats-gecisi/ymk-uber-eats-gecisi-degisiklikleri
5. https://developers.tgoapps.com/docs/trendyol-go-yemek-entegrasyonu/siparis-entegrasyonu/ymk-siparis-paketlerini.cekme
6. https://developers.tgoapps.com/docs/trendyol-go-yemek-entegrasyonu/webhook-entegrasyonu/ymk-webhook-event-tipleri-ve-payloadlar
7. https://developers.tgoapps.com/docs/trendyol-go-yemek-entegrasyonu/siparis-entegrasyonu/ymk-siparisi-kabul-etme
8. https://developers.deliveryhero.com/documentation/pos.html
9. https://developer.yemeksepeti.com/en/documentation/pos-pelican-picking-how-to-integrate (market toplama akışı; restoran akışı için 8 esas)
10. https://developer.yemeksepeti.com/en/documentation/sandbox-sandbox-testing
11. https://developers.tgoapps.com/docs/trendyol-go-yemek-entegrasyonu/siparis-entegrasyonu/ymk-paket-modelleri ve `…/ymk-siparis-iptali`
12. https://developers.tgoapps.com/docs/category/8-uber-eats-trendyol-go---yemek-entegrasyonu
13. https://developer.uber.com/docs/eats/introduction ve https://developer.uber.com/docs/eats/guides/getting-started
14. https://developers.tgoapps.com/docs/trendyol-go-yemek-entegrasyonu/webhook-entegrasyonu/ymk-webhook-sss
15. https://developers.tgoapps.com/docs/uber-eats-gecisi/desteklenmeyecek-endpointler
16. https://thenextweb.com/news/turkey-clears-ubers-acquisition-of-getirs-delivery-business
