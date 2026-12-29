# Yemek platformları: ne yapmamız gerekiyor

> **Araştırma.** Tasarım kararı: [ADR-067](../adr/ADR-067-yemek-platformu-siparisleri.md) (27 Aralık 2026). Kod yok.
> **Erişim tarihi:** 2026-12-26, ikinci tur. Etiketler: **Resmî** = platformun ya da kamunun kendi belgesi · **Üçüncü taraf** = POS firması, haber · **Doğrulanmamış** = açılamadı ya da tek kaynak.
> **İlk sürümden düzeltilenler:** (1) `developer.yemeksepeti.com` market tarafıdır, restoran için geçerli belge [Y1]'dir. (2) Uber geçişinde iade bilgisi kalkmıyor, akışı değişiyor. (3) Migros Yemek listede yoktu.

## Kısa sonuç

1. **Üç kapı var:** Uber Eats Trendyol Go (GetirYemek de buraya bağlandı), Yemeksepeti, Migros Yemek. GetirYemek yeni API başvurusu almıyor (Resmî [G1]).
2. **Teknik olarak hepsi yapılabilir** ve birbirine benziyor: sipariş bize gelir, kabul ederiz, durumunu bildiririz. Zor olan izin ve test süreci.
3. **Yemeksepeti başvurusu en önce başlamalı:** gizlilik sözleşmesi (NDA) imzalanmadan geliştirme başlamıyor, Yemeksepeti ile uçtan uca test ve pilot restoran isteniyor (Resmî [Y1]).
4. **İlk kod Uber Eats Trendyol Go için yazılmalı:** belgesi açık, anahtarı restoran kendi panelinden alıyor.
5. **Aracı firma seçeneği var:** tek bağlantıyla birkaç platform, sipariş başına ücretle. Hızlı ama müşteri verisi üçüncü firmadan geçer.

## Karşılaştırma

| | Uber Eats Trendyol Go | Yemeksepeti | Migros Yemek |
|---|---|---|---|
| İzin | Anahtar satıcı panelinden [T1]. Yazılım firması için ayrı sözleşme şartına rastlanmadı; yokluğu doğrulanmadı | **NDA + talep formu + onay**; bilgiler PGP ile şifreli gelir [Y1] | Anahtar panelden, ama **"POS firması" listesinden seçilerek** [M1] → önce listeye girmemiz gerekir |
| Test | Var; sunucu IP'si tanıtılır, 0850 210 7555 [T2] | Test entegrasyonu, uçtan uca test, pilot restoran [Y1] | Bulunamadı; belge entegratörlere veriliyor (Üçüncü taraf [M1]) |
| Sipariş gelişi | Webhook ya da çekme [T3][T4] | Webhook; ayrıca son 24 saatin siparişleri sorulabilir [Y1] | Doğrulanmamış |
| Kabul | `picked` + hazırlama süresi [T5] | **Direct:** tamamen bizim ekrandan. **Indirect:** önce Yemeksepeti tabletinden [Y1][Y2] | Doğrulanmamış |
| **Kabul süresi** | Resmî sayfada yok | Siparişin içinde gelir (`expiryDate`); geçerse sipariş **kendiliğinden iptal** [Y2] | Doğrulanmamış |
| Dükkân aç-kapa | `OPEN` / `CLOSED` [T6] | Açık, kapalı, yoğun [Y1] | Doğrulanmamış |
| Menü ve fiyat | Fiyat, ürün ve kategori aç-kapa; toplu işlem sonucu ayrıca sorulur [T7] | Katalog gönderme; istenmezse temsilciyle elle eşleme [Y1] | Doğrulanmamış |
| Bizim sunucudan beklenen | HTTPS, tekrara dayanıklı, yalnız HTTP 200 [T4] | Geçerli SSL, birkaç saniyede cevap, 3 IP'ye izin [Y1][Y2] | Doğrulanmamış |
| Canlı sonrası yükümlülük | — | Bakım **24 saat önce** İngilizce e-postayla; ulaşılabilir sorumlu; aksi hâlde sipariş alımı durdurulabilir [Y1] | — |

**Yemeksepeti'nde Direct akış** bize uygun olan (tablet gerekmez), ama kabul, ret sebebi ve iptali bizim ekranımız karşılamak zorunda.

## Para: tasarımı belirleyen bulgular

**İndirimi kimin karşıladığı siparişte ayrı geliyor.**
- Yemeksepeti altyapısı: her indirimde `PLATFORM` / `VENDOR` / `THIRD_PARTY` payları, ürün düzeyinde de var; ürün indirimleri üstteki toplama dâhil [Y2] → **iki kez düşülmemeli**.
- Uber Eats Trendyol Go: `amount.seller`, `amount.trendyol`, `sellerCoverageRatio` [T4]. Örnekte platform payı boş gelebiliyor → pay okunamazsa oran kullanılmalı, o da yoksa sipariş elle incelenmeli.

**Ödeme:** internetten ödenmiş, kapıda nakit/kart ve yemek kartları ayrı geliyor [T3][T8]. İnternetten ödenen siparişte **kasaya para girmez**, platform sonra öder: gün sonu nakit/kart toplamına karışmamalı.

**Komisyon kuralı (Resmî, Ticaret Bakanlığı Genelge 2026/1, 13 Mart 2026 [K1]):**
- İndirim yoksa komisyon ürün bedelinden; yalnız restoran indirim yaptıysa **müşterinin gerçekten ödediği tutardan**; platform da katıldıysa ödenen tutar + platformun karşıladığı pay üzerinden hesaplanır.
- Platform kesintileri panelde **kalem kalem** göstermek zorunda (1 Nisan 2026'dan beri); siparişi iletmek ve ödemeyi işletmek için ayrıca ücret alamaz.
- Restoran kampanya, indirim ya da reklama **zorlanamaz**, reddettiği için yaptırım uygulanamaz.
- *Bizim için anlamı:* indirim payını kaydedersek programımız "komisyon doğru kesilmiş mi" kontrolü yapabilir. Kapsam kararı ADR'ye ve ürün sahibine ait.

## Uber'e geçişte değişecekler (Resmî [T9])

2026 sonuna kadar yalnız **Bilecik**; diğer iller için tarih yok. İnternetteki 2027 tahminleri blog yorumu. Bugün yazılan kod iki hâli de tanımalı:
- Sipariş kodu 3 → 5 karakter; `appName` = `UberEats`; ek `uberPackageId`.
- Müşteri telefonu gerçek numara değil: siparişe göre değişen numara + 8 haneli kod.
- Müşteri numarası değişiyor → eşleştirme anahtarı yapılamaz.
- Kupon alanı boş kalıyor, bütün indirim `promotions` içinde.
- Platform siparişi kendiliğinden "hazır" durumuna geçirebilir.
- **İade:** kabul/ret uçları kalkıyor; iadeler `Accepted` olarak gelir, kimin ödediği `sellerPaid` alanında; itiraz yalnız Uber panelinden.

## Aracı firma seçeneği

| | Doğrudan bağlanmak | Aracı firma |
|---|---|---|
| Süre | Platform başına ayrı izin, geliştirme, test | Tek geliştirme |
| Ücret | Bağlantı ücreti resmî sayfalarda yazmıyor | Örnek: API Merkezi **sipariş başı 1,5 ₺ + KDV, en az 5.000 sipariş** (7.500 ₺ + KDV); iptal ve gel-al sayılmaz [A1] |
| Kapsam | Seçtiğimiz kadar | API Merkezi: Trendyol, Getir, Yemeksepeti, Migros, Tıkla Gelsin [A2]; Uber geçişini destekleyip desteklemediği yazmıyor |
| Risk | Bakım bizde | Müşteri adı, adresi, telefonu üçüncü firmadan geçer (KVKK sözleşmesi); o firma durursa bütün platformlar durur |

**Öneri:** ana yol doğrudan bağlantı. Aracı firma, Yemeksepeti izni çok uzarsa ya da Migros listesine giremezsek yedek. Ürün başkalarına da satılacağı için sipariş başına ücret her yeni müşteride büyür.

## Bizde eksik olan

| Gerekli | Durum |
|---|---|
| İndirim, iade, sürümlü yayın | ✅ canlıda (ADR-064, ADR-063, ADR-047) |
| **Sipariş kanalı**: platform, platform sipariş numarası, ekranda görünen kod | Yok; şema |
| **İndirim payları**: restoran / platform / üçüncü taraf | Yok; ADR-064 tek indirim tutuyor, reddedilen A maddesi bunu bu ADR'ye bıraktı |
| **Ödeme türü**: internetten ödendi, yemek kartı; gün sonunda ayrı satır | Yok; rapor kuralları değişir (ADR-015) |
| **Dışarıdan gelen istek kapısı**: kimlik, tekrar gelen siparişi tek yazma, işletme eşleme | Yok; `security-reviewer` zorunlu |
| **Kaybolan siparişi yakalama**: Trendyol Go webhook'u yalnız 3 kez dener [T10] → belirli aralıkla listeden de çekmek | Yok |
| **Kabul ekranı**: sesli uyarı, geri sayım, ret sebebi, hazırlama süresi | Yok |
| **Ürün eşleme** ekranı; eşleşmeyen ürün gelirse sipariş yine basılmalı | Yok |
| Platform anahtarlarının işletme başına şifreli saklanması | Yok |
| **Kesintisiz sunucu**: yayın sırasındaki ~10 saniyelik kopma ve Yemeksepeti'nin 24 saat bildirimi | Yayınlar bakım saatine alınmalı ya da kopmasız yayın |

## Önerilen sıra

1. **Şimdi [USER]:** Yemeksepeti NDA ve erişim talebi; Migros'a "POS firması listesine nasıl girilir"; Uber Eats Trendyol Go'ya entegratör sorusu.
2. ADR: kanal, indirim payları, ödeme türü, gelen istek kapısı, KVKK, kabul ekranı.
3. Ortak altyapı + **Uber Eats Trendyol Go**, önce kendi restoranında.
4. **Yemeksepeti** (Direct); izin geldiğinde.
5. **Migros Yemek**; satış yapıldığı ve listeye girildiği takdirde.

**Süre:** Yemeksepeti ve Migros izin süreleri resmî belgelerde yok. Uber'in uluslararası belgesi POS bağlantısı için 4–8 hafta diyor [U1]; Türkiye için geçerliliği doğrulanmadı.

## Cevaplar

- **Yemeksepeti (27 Aralık 2026, 19:00):** talep kayda alındı ve belgeler geldi. Sıradaki adım **başvuru [USER]**: https://developers.deliveryhero.com/documentation/pos.html sayfasındaki "Get Credentials" formu. Form bir **PGP açık anahtarı** ister; onaydan sonra kullanıcı adı, şifre ve sır bu anahtarla şifrelenmiş gelir. Başvurudan sonra `pos-tr-support@deliveryhero.com`'a "Tümünü yanıtla" ile haber verilir. NDA, süre ve ücret soruları hâlâ **cevapsız**.
- **Yemeksepeti teknik belgesi okundu (Resmî [Y2]):** ham dosyalar `/apidocs/pluginApi.yaml`, `pluginOrder.yaml`, `middlewareExternalApi.yaml`, `shared-components.yaml`. Kabul süresi siparişte `expiryDate` ile gelir, belge "genellikle 15 dakika" diyor. Direct bağlantıya **yerel ekip tek tek izin veriyor**. Menü için eski "Menu Import" yeni bağlantılara kapalı, yerine "Catalog Import".
- **Yemeksepeti (28 Aralık 2026):** "Get Credentials" formu ve haber e-postası gönderildi; Direct onayı, kabul süresi, IP listesi, yedek tablet ve kısa güncellemelerin bakım sayılıp sayılmadığı soruldu. Cevap bekleniyor.
- **Yemeksepeti (29 Aralık 2026):** ilk form ellerine ulaşmamıştı; Türkçe karaktersiz yeniden gönderildi ve **onaylandı**. Giriş bilgileri PGP ile geldi. Test siparişleri canlıda görünmeyen bir test restoranından verilecek; marka ve Remote ID (bizde `platform_connections.id`) istiyorlar. Canlıdan önce güvenlik anketi ve ıslak imzalı KVKK/gizlilik taahhütnamesi şart. Direct izni ayrıca soruldu.
- **Yemeksepeti cevabı (29 Aralık 2026, 17:55):**
  - Bizden **Base URL** ve **Remote ID** istediler. Chain code test restoranı kurulunca gelir. Kabul süresi için kesin dakika yok, siparişin `expiryDate` alanı esas.
  - **Sabit IP listesi yok**; istek imzalı belirteç (JWT) ve HTTPS ile doğrulanır.
  - **Direct** tek tek değerlendirilir. Belgede (yeniden okundu) zorunlu olanlardan **yalnız biri bizde yok:** dükkân ulaşılamaz / yeniden ulaşılır bildirimi. Bunun ucu (`posReachabilityStatus`) kullanımdan kalkmış, "yeni entegrasyonlar kullanmasın" yazıyor; yerine `POS vendor availability status` öneriliyor ve platform tarafından açtırılması gerekiyor. Dükkânı süreli kapatma ve gecikme bildirme isteğe bağlı.
  - **Taahhütname testlerden önce imzalanır**, işletme sahibi imzalar, imza beyannamesi eklenir. Ek-A'da küçük işletme istisnası yok (sertifika, 6 ayda bir sızma testi, yıllık tatbikat). Almanya'daki sunucu ve yedek için ön yazılı onay gerekir; güvenlik anketinden sonra değerlendirecekler.
- **Uber Eats Trendyol Go (29 Aralık):** cevap geldi: kabul süresi **7 dakika**, geçerse iptal · programa ayrı kayıt ya da sözleşme gerekmiyor · entegrasyon ücretsiz · deneme ortamı için IPv4 adresi e-postayla bildirilir · Tekirdağ'ın Uber Eats altyapısına geçiş tarihi belli değil.
- **Uber Eats Trendyol Go (28 Aralık):** 26 Aralık'taki e-postaya cevap yok. Belgesinin yemek sayfalarının tamamı okundu (Resmî):
  - Canlıda IP izni gerekmiyor, restoranın kendi anahtarından başka şart yazmıyor. **Anında haber (webhook)** ise önce deneme ortamında test ister; kaydı bizde yazılmadı. Liste okuma bu şarta bağlı değil → deneme onunla başlar (`deploy.md` §22.8).
  - Deneme ortamı için "statik IP'ler için yetkilendirme sağlanamamaktadır" yazıyor; anlamı sorulacak.
  - İade talebine **4 saat** içinde cevap gerekiyor; programımız iadeleri göstermiyor.
  - Kabul süresi yazmıyor; iptal sebepleri arasında 625 "Kabul edilmedi" var.
  - GetirYemek siparişleri aynı bağlantıdan gelir (`appName = Galaxy`). Sunucu "belirli bir süre" kapalı kalırsa webhook kaydını kapatabilirler.
- **Migros Yemek (28 Aralık):** açık teknik belge bulunamadı. Programın paneldeki "Pos Firması" listesinde olması gerekiyor (Üçüncü taraf: Akınsoft, Dinosoft, PaketServiste, Kitchrest). Onaylanmayan sipariş 10 dakikada iptal (yalnız Kitchrest). 0850 319 29 29 Migros'un başvuru sayfasında yazıyor (Resmî). Dilan Pide Tekirdağ listesinde yok; Şarköy merkezden 7 restoran var, Mürefte'den yok.

## Sorulacaklar (kopyala, gönder)

**Yemeksepeti temsilcisi:** "Kendi restoranımda kullandığım adisyon programını POS sağlayıcı olarak Yemeksepeti'ne bağlamak istiyorum (Direct entegrasyon). NDA ve erişim talebi için kiminle görüşmeliyim, hangi belgeler gerekli, süreç ne kadar sürüyor, ücreti var mı? Aynı programı ileride başka restoranlar da kullanacak; ayrıca bir koşul var mı?"

**Uber Eats Trendyol Go destek:** "Adisyon programımı API ile bağlayacağım. Programımı başka restoranlar da kullanacaksa entegratör olarak kayıt ya da sözleşme gerekiyor mu? Gelen siparişi kaç dakika içinde kabul etmem gerekiyor? İlim Uber Eats altyapısına ne zaman geçecek?"

**Migros Yemek (0850 319 29 29 — Resmî, başvuru sayfasında):** "Kendi adisyon programımın POS Entegrasyonları listesine eklenmesi için ne yapmam gerekiyor? Teknik belgeyi nereden alabilirim?"

**Avukat:** platformdan gelen müşteri adı, adresi ve telefonunda sorumlu kim; ne kadar saklanabilir; aracı firma kullanılırsa hangi sözleşme gerekir. **Mali müşavir:** internetten ödenen platform siparişinde fiş/fatura ve platform indiriminin gösterimi.

⚠️ API anahtarı, NDA ya da panel şifresi sohbete ve depoya yazılmaz.

## Cevabı bulunamayanlar

- Entegrasyon ücreti, NDA koşulları ve onay süreleri. İnternetteki komisyon oranları satıcı bloglarından; **kullanılmamalı**.
- Uber Eats Trendyol Go'da kabul süresi. Bir POS firmasının "10 dakika" ifadesi kendi ayarıdır, platform kuralı değil.
- Migros'un teknik belgesi.
- Trendyol Go cari hesap ekstresinin alanları (sayfa boş açıldı).
- [Y1] belgesinin güncelliği: canlı site erişim anında kapalıydı (522), 6 Temmuz 2025 arşiv kopyası okundu. Koşullar başvuruda doğrulanmalı.

## Kaynaklar

- **G1** https://developers.getir.com/food/documentation/giris/entegrasyon-yapisi
- **T1** https://developers.tgoapps.com/docs/authorization
- **T2** https://developers.tgoapps.com/docs/canli-test-ortam-bilgileri
- **T3** https://developers.tgoapps.com/docs/trendyol-go-yemek-entegrasyonu/siparis-entegrasyonu/ymk-siparis-paketlerini.cekme
- **T4** https://developers.tgoapps.com/docs/trendyol-go-yemek-entegrasyonu/webhook-entegrasyonu/ymk-webhook-event-tipleri-ve-payloadlar
- **T5** https://developers.tgoapps.com/docs/trendyol-go-yemek-entegrasyonu/siparis-entegrasyonu/ymk-siparisi-kabul-etme
- **T6** https://developers.tgoapps.com/docs/trendyol-go-yemek-entegrasyonu/restoran-entegrasyonu/ymk-restoranin-calisma-durumu-guncellemesi
- **T7** https://developers.tgoapps.com/docs/category/men%C3%BC-entegrasyonu
- **T8** https://developers.tgoapps.com/docs/duyurular
- **T9** https://developers.tgoapps.com/docs/uber-eats-gecisi/ymk-uber-eats-gecisi-degisiklikleri · https://developers.tgoapps.com/docs/uber-eats-gecisi/desteklenmeyecek-endpointler
- **T10** https://developers.tgoapps.com/docs/trendyol-go-yemek-entegrasyonu/webhook-entegrasyonu/ymk-webhook-sss
- **Y1** https://integration.yemeksepeti.com/ (okunan kopya: https://web.archive.org/web/20250706200524/https://integration.yemeksepeti.com/)
- **Y2** https://integration-middleware.stg.restaurant-partners.com/apidocs/pos-plugin-api · https://integration-middleware.stg.restaurant-partners.com/apidocs/pos-middleware-api (Delivery Hero'nun ortak belgesi; Y1 buna bağlantı verir)
- **M1** https://kitchrest.com/blog/migros-yemek-restoran-paneli · https://bilgibankasi.akinsoft.net/tr/home/makale/3691-migros-yemek-entegrasyonu-yardim-dokumani (Üçüncü taraf)
- **K1** Genelge metni: https://www.alomaliye.com/2026/03/13/ticaret-bakanligindan-yemek-siparis-platformlarina-seffaflik-genelgesi/ (mevzuat sitesindeki tam metin; Bakanlığın kendi sayfası aranmadı)
- **A1** https://www.apimerkezi.com/fiyatlandirma.html · **A2** https://www.apimerkezi.com/platformlar.html
- **U1** https://developer.uber.com/docs/eats/introduction

## Başka programlar nasıl yapıyor? (28 Aralık 2026)

Çoğu satıcıların kendi tanıtım ve yardım sayfasından; hiçbiri çalışırken görülmedi. *(ö)* = yalnız arama özeti.

| Konu | Bulunan | Bizde |
|---|---|---|
| Mutfak fişi | Kitchrest fişin başına "Getir Yemek · #kod" yazıyor ([kaynak](https://kitchrest.com/getir-yemek-entegrasyonu)) | platform adı + kod, büyük punto |
| Paket fişi | Padisyon, kendi kuryede müşteri PIN'ini büyük basıyor ([kaynak](https://padisyon.com/entegrasyonlar/trendyol-yemek)); "ödendi / kapıda nakit" basan örnek bulunamadı | PIN telefonun yanında; ödeme satırı büyük |
| Logo | Fişte ya da ekranda platform logosu kullanan resmî örnek bulunamadı. Uber markası yazılı izinsiz kullanılamaz ([kaynak](https://www.uber.com/ca/en/legal/uber-eats-api-terms-of-use/)); Delivery Hero ön yetki istiyor *(ö)* | yalnız ad |
| Eşleşmeyen ürün | Deliverect'te sipariş "Failed" olur ([kaynak](https://help.deliverect.com/en/articles/7979018-solve-invalid-plu-order-issues)); HubRise'da siparişin tamamı gelmez ([kaynak](https://www.hubrise.com/apps/uber-eats/troubleshooting)) | sipariş durmaz, platformdaki adla mutfağa gider |
| Eşleme | Padisyon ada göre öneri sunup onay istiyor | aynı yöntem |
| Yönetim | Toast ve Square: süreli duraklatma, tükenen ürünü platformda kapatma, menü gönderme ([Toast](https://support.toasttab.com/en/article/Getting-Started-Uber-Eats-Integration), [Square](https://squareup.com/help/us/en/article/8515)); Kitchrest "ara ver" düğmesi ([kaynak](https://kitchrest.com/trendyol-go-entegrasyonu)) | otomatik kabulü durdurma var, ötekiler yok |

**Aday fikirler (kapsam kararı ürün sahibinde, ADR-067'de yok):** dükkânı platformda süreli kapatma ("ara ver") · tükenen ürünü platformda kapatma · bağlantı kartında "son okuma" saati.
