## ADR-067: Yemek platformu siparişleri — onaya kadar ayrı tabloda bekler, kabul edilince normal paket siparişi olur; platformun ödeyeceği para ayrı ödeme türüdür

- **Durum**: Accepted (2026-12-27, ürün sahibi; otomatik kabul onun isteğiyle eklendi → K14)
- **Tarih**: 2026-12-27
- **İnceleme**: `security-reviewer`, 27 Aralık: 1 kritik, 7 yüksek, 4 orta bulgu; hepsi bu metne işlendi. Kritik bulgunun önerdiği "bağlantı başına webhook adresi" Trendyol Go'nun "tek entegratör" kuralına uymadığı için yerine K6.1 (siparişi platformdan yeniden okuma) kondu.
- **İlişki**: ADR-046 K5/K10 (kapsam) · ADR-017 Amd4 (paket ödemesi teslimde) · ADR-064 (indirim) · ADR-063 (iade) · ADR-015 (raporlar; bu ADR → Amd17) · ADR-013 Amd1 (tekrar koruması) · ADR-041 (RLS) · ADR-052 (işletme başına dış anahtar) · ADR-053 (kilit) · ADR-065 K1.4 (şifreli sır) · ADR-066 (veri kayıt defteri) · ADR-047 K5 (additive)
- **Kapsam kapısı (ADR-046)**: v3'te yok. "Yemek platformu entegrasyonları" ADR-046'da **hedefe alındı, sırası en sonda** (satır 83). PUSULA'da ondan önceki satırlar (silme, imza, kendini güncelleme, kart tahsilatı) dışarıdan cevap bekliyor; 26 Aralık kuralı "bekleyen satır atlanır" (`active-plan.md`). Ön koşulları (indirim, iade, sürümlü yayın) canlıda.
- **Kaynak**: `docs/research/yemek-platformlari.md`; platform belgeleri 27 Aralık 2026'da okundu.

### Bağlam

Platform siparişi bugün platformun tabletinden okunup programa elle giriliyor ya da hiç girilmiyor. Yemeksepeti 27 Aralık'ta belgelerini gönderdi; Uber Eats Trendyol Go'nun belgesi zaten açık.

**Platformların dayattıkları (Resmî):**

| # | Kural | Yemeksepeti (Delivery Hero) | Uber Eats Trendyol Go |
|---|---|---|---|
| 1 | Bize nasıl gelir | `POST /order/{remoteId}`; HS512 imzalı JWT, içinde `service: middleware` | `POST` webhook; bizim belirlediğimiz başlık |
| 2 | Beklediği cevap | 200/202 + **zorunlu** `remoteOrderId`, birkaç saniyede | yalnız **200**; en çok 5 sn |
| 3 | Cevap alamazsa | 429/5xx'te 10 kez dener, araları 30–240 sn | dakikada bir, 3 kez; sonra sipariş **bize hiç gelmez** |
| 4 | Aynı sipariş iki kez gelebilir mi | evet | evet |
| 5 | Kabul süresi | `expiryDate`; geçerse kendiliğinden iptal, sık olursa dükkân kapatılır | belgede yok |
| 6 | Kabul | `callbackUrls.orderAcceptedUrl` + teslim saati (en az 2 dk sonrası) | `packages/picked` + hazırlama süresi |
| 7 | 409 cevabı | sipariş iptal edilmiş **ya da** henüz hazır değil (10 sn arayla 5 dk denenir) | — |
| 8 | Müşteriden alınacak para | `price.collectFromCustomer` | `payment.paymentType = PAY_WITH_ON_DELIVERY` + türü |
| 9 | İndirim payları | `PLATFORM` / `VENDOR` / `THIRD_PARTY`; ürün indirimi üst toplama **dâhil** | `seller` / `trendyol`; platform payı boş gelebilir |
| 10 | Deneme siparişi | `test: true` → mutfakta **hazırlanmamalı** | `testPackage` |
| 11 | Kimlik bilgisi | programa **tek** (kullanıcı, şifre, sır), PGP ile şifreli gelir | **her restoranın kendi** API anahtarı |
| 12 | Yeni alan | haber vermeden eklenir, yok sayılmalı | aynı |

**Kodda tespit:**

| # | Tespit | Yer |
|---|---|---|
| a | Paket siparişi müşteri kaydı olmadan yazılamaz (`orders_takeaway_customer_when_takeaway`) | `031_orders_takeaway_stage.sql` |
| b | Açık paket listesi müşteriye `LEFT JOIN` yapar; web ve telefon müşteri adının ve ödeme türünün boş olmasını kabul ediyor → müşterisiz paket eski telefonda da görünür | `repositories/orders.ts:2013-2054`, mobil `schemas.ts:374-383` |
| c | Ödeme türü boşsa teslimde **sessizce nakit** yazılır | `repositories/orders.ts:2110` |
| d | Hesap, ödemelerin toplamı `total_cents`'e tam eşitse kapanır | ADR-064 bulgu c |
| e | 🔴 Ürünü boş kalem yazılabilir ama **mutfağa gitmez**: fiş talebi `product_id IN (mutfak ürünleri)` arar, mutfak ekranı `products`'a `INNER JOIN` yapar | `000_init.sql:284`, `repositories/orders.ts:1797-1808`, `routes/kds.ts:135-144` |
| f | `payment_type` = `cash`, `card`, `transfer`; gün sonu bu türe göre gruplar | `reports/daily-close-aggregate.ts:141-159` |
| g | Yoldaki paket iptal edilemez, yalnız `preparing` iptal edilir | `repositories/orders.ts:1742`, `:2195` |
| h | Genel JSON gövde sınırı 10 MB; `/platform` ve `/signup` ondan önce kendi 8 KB sınırıyla bağlanır | `apps/api/src/app.ts:115-146` |
| i | 🔴 `POST /payments` garsona açık ve ortak `PaymentTypeSchema`'yı kullanıyor. Enum'a `platform` eklenirse garson **masa hesabını** `platform` diye kapatıp nakdi alabilir | `shared-types/payment.ts:7`, `:112`, `routes/payments.ts:80` |
| j | İade türü ödemenin türüyle karşılaştırılmıyor | `repositories/refunds.ts:161-174` |
| k | Teslim, tek ödeme satırı yazar; tekrar anahtarı `orderId`'dir. İkinci satır aynı anahtarla yazılamaz | `repositories/orders.ts:2111-2142` |
| l | `order.paid` denetim kaydı da türü boşsa `cash` yazar | `routes/orders.ts:1326` |
| m | Yoldaki paketin ödeme satırı yoktur; iade yalnız `paid` hesapta çalışır | `repositories/refunds.ts:138` |
| n | İptal ve kalem uçlarını garson ve eski telefonlar doğrudan çağırabiliyor | `routes/orders.ts:1387`, `:2064` |

### K1 — Sipariş önce `platform_orders`'a düşer; `orders` satırı yalnız kabul edilince doğar

Akış: **geldi → kabul ediliyor → kabul edildi** ya da **reddedildi / iptal / süresi doldu**.

- Gelen sipariş `platform_orders`'a `pending` yazılır. Sipariş numarası almaz, fiş basmaz, rapora girmez.
- **Kabul:** satır `accepting` olur → platforma kabul gönderilir → platform "tamam" derse **tek işlemde** paket siparişi açılır, `accepted` yazılır, mutfak ve paket fişi basılır.
- Sebep: önce fiş basıp sonra sorsaydık, o arada iptal edilmiş siparişin yemeği pişerdi.
- Platform cevap vermezse satır `accepting` kalır ve sunucu denemeyi sürdürür (Yemeksepeti'nin istediği gibi 10 sn arayla 5 dk). Ekranda "Onaylanıyor" yazar. Süre dolarsa **kırmızı uyarı**; sessizce düşmez.
- Sunucu tam arada kapanırsa açılışta `accepting` satırları platforma yeniden sorulur. İki kez açılmayı `orders.platform_order_id` **tekilliği** önler (istemcinin yazabildiği `idempotency_key` değil).
- **Yarış kuralları.** Her geçiş satır `FOR UPDATE` kilitliyken ve beklenen durum koşuluyla yapılır; 0 satır → 409. Ağ çağrısı işlem **dışında** yapılır, `orders` açılmadan satır yeniden kilitlenip okunur. `accepting` sırasında gelen iptal `cancel_requested_at` yazar; doluysa paket açılmaz. Siparişinden önce iptal gelemez: Yemeksepeti iptali bizim verdiğimiz `remoteOrderId` ile yollar, Trendyol Go siparişinin güncel durumu zaten platformdan okunur (K6.1) ve iptal edilmişse satır doğrudan `cancelled` doğar. Zaman aşımı "ret" sayılmaz.
- Reddedilen ve süresi dolan sipariş `orders`'a hiç girmez; sipariş sayısı ve iptal raporu kirlenmez.

### K2 — Kabul edilen sipariş bildiğimiz **paket siparişidir**

`order_type = 'takeaway'`. Mutfak ekranı, fişler, paket listesi, aşamalar, gün sonu aynen çalışır; ikinci bir sipariş türü yazılmaz.

- **Müşteri kaydı açılmaz.** Platform numarası siparişe göre değişen bir aracı numaradır, müşteri numarası da kalıcı değildir: müşteri listesi çöp kayıtla dolardı. (a)'daki kısıt gevşetilir: `customer_id IS NOT NULL OR platform_order_id IS NOT NULL`.
- `orders`'a iki kolon: `platform_order_id` (tekil, birleşik FK) ve `channel` (`yemeksepeti` | `trendyol_go`, boş = kendi siparişimiz).
- Ad, telefon ve adres yalnız `platform_orders`'ta durur (K9); fişe ve ekrana oradan gelir.
- Platform siparişinin **kalemleri değiştirilemez, indirimi değiştirilemez, birleştirilemez** (409). Müşteri o tutarı platformda onayladı. Ürün yoksa sipariş reddedilir; kısmi iptal ilk sürümde yok.
- **Kilit repository katmanındadır**, ekranda düğme gizlemek yetmez (bulgu n). `platform_order_id` dolu siparişte iptal (`cancelOrderTx`, `cancelTakeawayOrder`), kalem ekleme/değiştirme/taşıma, indirim, birleştirme ve müşteri atama 409 `PLATFORM_ORDER_LOCKED` verir. Tek istisna K5 akışının açık parametresidir. Her yol için ayrı test yazılır. Restoranın kendi sipariş notu (`updateNote`) açık kalır: paraya ve ürüne dokunmaz.

### K3 — Para: `total_cents` = restoranın satışı; platformun ödeyeceği kısım `platform` ödeme türüdür

**Kural:** `total_cents` = müşterinin ödediği + platformun (ve üçüncü tarafın) karşıladığı indirim. Yani yalnız **restoranın kendi indirimi** düşülür.

Örnek: 100 TL'lik yemek, 10 TL restoran indirimi, 10 TL platform indirimi; müşteri 80 TL öder.

| | İnternetten ödendi | Kapıda nakit |
|---|---|---|
| `discount_cents` (restoranın payı) | 10 | 10 |
| `total_cents` | 90 | 90 |
| Teslimde yazılan ödeme | `platform` 90 | `cash` 80 + `platform` 10 |

- Toplamlar tam tutar, (d)'deki kapanış kuralı değişmez. **Kasadaki nakit platform parasıyla karışmaz.**
- Restoranın payı ADR-064 kolonlarına `amount` kuralıyla, `discount_by_name` = platform adıyla yazılır. İndirim raporları kendiliğinden doğru olur.
- Pay bilgisi eksikse (Trendyol Go boş gönderebiliyor) oran kullanılır; o da yoksa indirimin tamamı **restoranın** sayılır ve sipariş "indirim payı belirsiz" işaretlenir. Satışı olduğundan yüksek göstermeyiz.
- Ürün indirimi üst toplamın içindedir; **yalnız üst liste** toplanır, iki kez düşülmez.
- **Kapıda yemek kartı** ilk sürümde `card` sayılır; hangi kart olduğu `platform_orders`'ta durur.
- Teslimat ücreti restorana aitse "Teslimat ücreti" kalemi olur. Kurye bahşişi satışa girmez; kapıda alınıyorsa `collect_extra_cents`'e yazılır (alınan para satıştan fazla olabilir).
- Tutarlar metinden (`"25.50"`) **ondalık sayıya çevrilmeden** kuruşa çevrilir. Trendyol Go JSON'da ondalık sayı gönderiyor; ayrıştırıcı iki haneden fazlasını reddeder.
- Kalemlerin toplamı platformun toplamını tutmazsa sipariş **yine gelir**: aradaki fark "Platform farkı" kalemi (ya da indirim) olarak yazılır, ekranda ve günlükte işaretlenir. Müşteriden alınacak para her zaman platformun söylediğidir.
- (c)'deki "boşsa nakit" kuralı platform siparişinde **çalışmaz**: ödeme satırları `platform_orders`'tan kurulur, eksikse teslim 409 verir. Her satırın ayrı ve belirlenimli tekrar anahtarı vardır (bulgu k); toplamları `total_cents`'e eşit değilse işlem geri alınır. `order.paid` kaydı gerçek satırları (tür + tutar) yazar (bulgu l).
- 🔴 **`platform` türünü yalnız sunucu, platform siparişinin tesliminde yazar.** İstek şemaları ayrı kalır (`cash | card | transfer`); `POST /payments` ve planlanan ödeme türü `platform`'u reddeder. Veritabanı tetikleyicisi, `platform_order_id` boş siparişe `platform` ödemesi yazdırmaz (bulgu i).
- `platform` ödemesi yalnız `platform` olarak iade edilir, başka ödeme asla `platform` olarak iade edilemez; kural `refundPaymentTx`'tedir (bulgu j).

### K4 — Raporlar (ADR-015 Amd17)

Ciro ve satılan ürün platform siparişini de sayar. Gün sonunda ödeme dağılımına **"Platform alacağı"** satırı eklenir, kasadaki nakit ve kart toplamına girmez. Sipariş listesinde platform adı görünür. **Komisyon hesaplanmaz ve gösterilmez**; ekranda "komisyon düşülmemiş" yazar.

### K5 — Kabulden sonraki durumlar

- Paket "Yola çıktı" ve "Teslim edildi" olunca platforma bildirilir (kendi kuryemizde). Platform kuryesinde bu aşamaları platformun haberi ilerletir. Bildirim gidemezse kuyrukta yeniden denenir; ekrandaki işlem beklemez.
- **Platform iptal ederse:** `preparing` ise paket iptal edilir, mutfağa iptal fişi basılır, ekranda sesli uyarı çıkar. **Teslim edildiyse** paraya dokunulmaz, uyarı kalır, yönetici iadeyi (ADR-063) kendisi yapar. **Yoldaysa** ödeme satırı yoktur, iade de yapılamaz (bulgu m): yönetici "Platform iptal etti, kapat" der; paket **ödeme yazılmadan** `cancelled` olur. İptal kaydı varken "Teslim edildi" reddedilir (409 `PLATFORM_ORDER_CANCELLED`): alınmamış para kasaya yazılmaz. Bu geçiş yalnız platformun iptal ettiği siparişte açıktır (ADR-017 Amd5).
- **Biz iptal edersek** yalnız yönetici ve kasiyer başlatır, sebep zorunludur ve önce platforma gider; platform reddederse paket iptal olmaz.
- Platform kuryesinin ilerlettiği aşamada kullanıcı boş, kaynak `platform` yazılır.

### K6 — Dışarıya açılan kapı

`/webhooks/yemeksepeti/*` ve `/webhooks/trendyol-go/*`; giriş gerektiren yollardan ayrı.

1. **Webhook tek başına yetki sayılmaz.** Yemeksepeti'nin belirteci gövdeyi imzalamaz, süresi yoktur ve bütün restoranlar için aynıdır. Trendyol Go programa **tek** webhook tanımlatır, yani oradaki sır da ortaktır. Birini ele geçiren, istediği restorana sahte sipariş ya da sahte iptal yollayabilirdi. Bu yüzden:
   - **Trendyol Go:** gelen haberden yalnız paket numarası ve mağaza kimliği alınır; sipariş, **o restoranın kendi API anahtarıyla** platformdan okunur (`GET packages/{packageId}`). Ekrana düşen her zaman bu cevaptır.
   - **Yemeksepeti:** kabul edilmemiş siparişi soracak uç yok. Koruma K1'dir: platform kabulü onaylamadan paket açılmaz, fiş basılmaz; sahte siparişin kabulü platformda "böyle sipariş yok" döner. **İptal haberi** uygulanmadan önce sipariş raporundan doğrulanır; doğrulanamazsa paket iptal edilmez, uyarı çıkar.
2. **Kimlik:** Yemeksepeti'nde imza `HS512`'ye **sabitlenir** (belirtecin söylediği algoritmaya bakılmaz), `service: middleware` aranır, `exp`/`nbf` varsa denetlenir. Trendyol Go'da en az 32 baytlık gizli başlık, sabit süreli karşılaştırma. Sırrı ayarlı olmayan platformun yolu hiç açılmaz (404). Yemeksepeti yolu nginx'te platformun IP listesiyle sınırlanır; liste platformdan teyit edilmeden bağlantı `active` olmaz. Sır değişiminde kısa süre iki sır birden geçerlidir. `Authorization` hiçbir günlüğe yazılmaz.
3. **İşletme eşleme:** `remoteId` = `platform_connections.id` (rastgele); gövdedeki `platformRestaurant.id` bağlantıdakiyle aynı olmalıdır. Trendyol Go'da `supplierId + storeId`. `(platform, dış kimlik)` **doğrulanmış bağlantılar arasında bütün işletmelerde tekildir** (doğrulanmamış kayıt kimseyi engellemez, yoksa numara yazan herkes bir dükkânı kilitleyebilirdi); bağlantı, girilen anahtarla o mağazanın siparişleri okunabildiği görülmeden `active` olamaz (başkasının mağazası sahiplenilemez). Yemeksepeti'nde restoranın kendi anahtarı yoktur → doğrulamayı, Delivery Hero `remoteId`'yi o dükkâna tanımladığını bildirince **ürün sahibi** yapar. `verified_at`'i restoran tarafı yazamaz; damgayı yalnız PR 5'in dar fonksiyonu basar (bağlantıyı açan ekranla birlikte gelir). Mağaza başkasındaysa ekrana tek tip hata döner, kimde olduğu söylenmez. RLS'ten önceki eşlemeyi yalnız `tenant_id, connection_id` döndüren dar bir `SECURITY DEFINER` fonksiyon yapar (`search_path` sabit, `pg_temp` en sonda); `off` bağlantıyı ve silinmiş işletmeyi döndürmez, EXECUTE yalnız uygulama rolündedir. Bilinmeyen kimlik ile yanlış sır aynı cevabı alır.
4. **Giden adres:** kabul/ret adresini **siparişin içinden** alıyoruz ve oraya giriş anahtarımızı gönderiyoruz. Alan adları **tam ad** olarak listelenir (joker yok). Adres hem kaydederken hem **her gönderimden önce** denetlenir: `https`, 443, kullanıcı bilgisi yok, özel ya da yerel IP'ye çözülmez, yönlendirme yok, 10 sn süre, 64 KB yanıt sınırı.
5. **Gövde:** sınır 256 KB, genel ayrıştırıcıdan **önce** bağlanır (bulgu h); kimlik doğrulanmadan gövde okunmaz. Bilinmeyen alan yok sayılır, bilinen alan zod'dan geçer, tutar sunucuda yeniden hesaplanır.
6. **Tekrar:** `(connection_id, external_id)` tekildir. İkinci gelişte aynı `remoteOrderId` ile 200.
7. **Okunamayan sipariş sessizce atılmaz:** sipariş başına **bir** alarm düşer; alarm alan yolunu ve hata kodunu taşır, değeri taşımaz. Yemeksepeti'ne 400, Trendyol Go'ya 500.
8. **Hız sınırı** iki katlıdır: kimlikten önce IP başına, sonra bağlantı başına. Aşılırsa 429 ve alarm.

### K7 — Kaçan sipariş

Trendyol Go üç denemeden sonra bırakıyor; internet ya da sunucu dört dakika giderse sipariş kaybolur. Bu yüzden her etkin Trendyol Go bağlantısında **10 saniyede bir liste çekilir** (Amd6; son 2 saatte değişenler) ve bizde olmayan sipariş webhook'la gelmiş gibi işlenir. **Bizde olan siparişin durumu da karşılaştırılır:** kaçmış iptal, yola çıkma ya da teslim haberi K1 ve K5'teki aynı korumalı geçişlerle uygulanır; yoksa platformun iptal ettiği yemek pişmeye devam ederdi. Sınır 10 saniyede 50 istek; bir işletme 1 harcar. Aynı anda iki kopya koşmasın diye veritabanı kilidi kullanılır.

Yemeksepeti'nin listesi yalnız kabul ve iptal edilmişleri veriyor: açılışta ve 5 dakikada bir **kaçmış iptalleri** yakalamak için okunur.

### K8 — Ekran

- Yeni sipariş, web'de hangi sayfada olunursa olunsun öne çıkar: platform adı, kalemler, not, tutar, **ödeme şekli büyük yazıyla** ("Ödendi" / "Kapıda nakit 80,00 TL"), kalan süre. Kabul ya da ret olana kadar **ses çalar**.
- Kabulde hazırlama süresi (hazır düğmeler, varsayılan dolu), rette sebep zorunlu.
- **Yönetici ve kasiyer** kabul/ret eder. Telefon ilk sürümde yalnız kabul edilmiş siparişi normal paket gibi görür.
- Süresi dolan sipariş ekranda kalır: "Yemeksepeti siparişi süresinde cevaplanmadı". Kaçan sipariş görünmeden kaybolmaz.
- Otomatik kabul açıksa sipariş onay beklemez; ekranda kısa bir ses ve "otomatik kabul edildi" bilgisi çıkar (K14).
- Ekranı `hci-reviewer` ve `turkish-ux-reviewer` onaylar.

### K9 — Kişisel veri

- Ham sipariş gövdesi **saklanmaz**; yalnız kullandığımız alanlar saklanır. Hiçbiri günlüğe, Sentry'ye ya da `ops_readonly`'ye çıkmaz.
- Ad, telefon, adres, tarif, sipariş notu ve **kalem notları** siparişten **30 gün** sonra silinir (`call_logs` ve fiş içeriğiyle aynı süre); tutar ve kalemler kalır. Avukat başka süre derse değişir. Temizlik `retention-watchdog`'a eklenir.
- Bu alanlar `orders` ve `order_items`'a **kopyalanmaz** (`delivery_address_snapshot`, `delivery_note`, `note` boş kalır); fiş `platform_orders`'tan okur. Mutfak rolüne iletişim alanı dönmez.
- Yedeklerde kopya **180 güne kadar** kalır; aydınlatma metni bunu söyler, geri yüklemeden sonra temizlik hemen koşar.
- Yönetici tek bir siparişin kişisel bilgisini süre dolmadan silebilir (müşteri silme aracı bu siparişleri göremez, müşteri kaydı yoktur).
- Yeni tablolar ADR-066 kayıt defterine eklenir (indirme ve silme); eklenmezse CI kırmızıdır.

### K10 — Ürün eşleme

- `platform_product_links`: platform ürünü → bizim ürün (ve porsiyon). Kabulde eşleşen kalem `product_id` alır; doğru istasyona ve ürün raporuna gider.
- **Eşleşmeyen ürün siparişi durdurmaz:** platformdaki adıyla, `product_id` boş yazılır. Bugünkü kod böyle kalemi mutfağa **göndermezdi** (bulgu e). Bu yüzden `order_items.kitchen_override` kolonu eklenir: eşleşmeyen yemek varsayılan istasyona gider, "Teslimat ücreti" ve "Platform farkı" gitmez. Fiş talebi ve mutfak ekranı bu kolonu okur. Test: hiç eşlemesi olmayan siparişin mutfak fişi basılır.
- Ayarlarda "Eşleşmeyen ürünler" listesi son siparişlerden kendiliğinden dolar. Kurulumda hiçbir eşleme zorunlu değildir.
- Fiyat ve menü göndermek ilk sürümde **yok**.

### K11 — Şema (hepsi additive, FORCE RLS, komut bazında politika)

| Tablo / kolon | İçerik |
|---|---|
| `platform_connections` | işletme, platform, dış kimlikler, durum (`off`, `test`, `active`), otomatik kabul ve hazırlama süresi (K14), Trendyol Go anahtarı **şifreli** (`secret-seal.ts` deseni, ayrı anahtar; AAD'de `platform + tenant_id + connection_id`, yanında anahtar sürümü; hiçbir uçtan geri okunmaz) |
| `platform_orders` | bağlantı, `external_id`, görünen kod, durum, süre sonu, teslimat türü, tutar ve indirim payları (kuruş), ödeme şekli, iletişim alanları, kalemler (JSONB), işaretler, `is_test` |
| `platform_outbox` | platforma gidecek bildirimler: tür, deneme sayısı, sonraki deneme, son hata (yalnız durum ve hata kodu, cevap gövdesi değil) |
| `platform_product_links` | K10 |
| `orders` | `channel`, `platform_order_id` (tekil), gevşetilmiş kısıt |
| `order_items` | `kitchen_override` (K10) |
| `payment_type` | yeni değer `platform` — **kendi migration'ında** (PostgreSQL yeni değeri aynı işlemde kullandırmaz, `042` dersi) |

Yemeksepeti'nin üç kimlik bilgisi programa tek olduğu için `api.env`'dedir ve sır rotasyonu listesine girer.

### K12 — Açma sırası ve geri dönüş

1. `DELIVERY_PLATFORMS_ENABLED` kapalıyken `/webhooks/*` 404 döner ve hiçbir ekran görünmez.
2. **`payment_type = platform` yazan kod, onu tanıyan web ve telefon yayınından sonra açılır.** Eski telefon listesi tek tanımadığı değerde bütün listeyi okuyamaz (denetim N-40).
3. Her bağlantı `off` → `test` → `active`. **İki koşuldan biri yeter:** `is_test` olan sipariş `active` bağlantıda da, `test` durumundaki bağlantıya gelen her sipariş işareti olmasa da **fiş basmaz, satış yazmaz**.
4. Bir kez `platform` ödemesi yazıldıktan sonra bu ADR'den eski sürüme dönülürse gün sonu o günleri okuyamaz → `deploy.md` §11'e satır eklenir.
5. **Kilitli işletme (ADR-053):** gelen sipariş "kapalı" sebebiyle kendiliğinden reddedilir ve yöneticiye haber gider. Cevapsız bırakmak dükkânı platformda cezalandırır.
6. Yayın sırasındaki ~10 saniyelik kopmayı iki platformun yeniden denemesi karşılar.

### K13 — Denetim kaydı

Şu olaylar değişiklikle aynı işlemde yazılır: `platform_order.` `accepted`, `rejected`, `expired`, `cancelled_by_platform`, `cancelled_by_us`, `closed_on_road`; `platform_connection.` `created`, `status_changed`, `credentials_changed`; `platform_product_link.changed`. İçerik yalnız kimlik, sebep kodu ve tutardır. Kullanıcısız olayda kaynak (`webhook`, `poll`, `system`) yazılır.

### K14 — Otomatik kabul (ürün sahibi isteği, 2026-12-27)

- Ayar **bağlantı başınadır** (Yemeksepeti açık, Trendyol Go kapalı olabilir): `auto_accept` ve otomatik kabulde kullanılacak hazırlama süresi. **Kapalı başlar**, yalnız yönetici açar; değişiklik denetim kaydına yazılır.
- Kabul yolu tektir: otomatik kabul, elle kabulün çağırdığı aynı işlemi sunucudan çağırır. Platform onaylamadan fiş basılmaz (K1), sipariş alındı cevabından **sonra** çalışır.
- Şu durumlarda otomatik kabul **çalışmaz**, sipariş sesli uyarıyla elle onaya düşer; sebep ekranda yazar:
  1. tutarlar tutmuyor, indirim payı ya da ödeme şekli belirsiz (K3);
  2. yazıcı programı bağlı değil: kimsenin görmediği siparişe söz verilmiş olurdu;
  3. deneme siparişi;
  4. işletme kilitli (K12.5 geçerli) ya da kabul süresinin bitmesine 1 dakikadan az kalmış.
- Eşleşmeyen ürün otomatik kabulü **durdurmaz**: mutfağa platformdaki adıyla düşer (K10).
- Denetim kaydında kullanıcı boş, kaynak `auto` yazılır; siparişte "Otomatik kabul" görünür.
- Ürün bittiğinde ya da mutfak doluyken restoran otomatik kabulü tek dokunuşla durdurabilir; düğme gelen sipariş ekranındadır (yönetici ve kasiyer **durdurabilir**, yeniden açmak yöneticidedir).

### PR sırası

| PR | İçerik | Bekler |
|---|---|---|
| 1 | Şema + `payment_type` değeri + istek şemalarının ayrılması ve tetikleyici (K3) + web ve telefonun yeni değeri tanıması | kabul |
| 2 | Saf fonksiyonlar (`shared-domain`): iki platformun siparişini ortak biçime çevirme, kuruş, indirim payı, sipariş türü. TDD, belgedeki örneklerle | — |
| 3 | Kapı: kimlik, işletme eşleme (mig 094), tekrar koruması, `platform_orders` yazımı, Trendyol Go siparişini platformdan okuma | 1, 2 |
| 4a | Kabul edilmiş siparişten hesap açma (ürün eşleme, indirim, mutfak), platform siparişinin kilidi, teslimde ödeme satırları, iptalin hesap tarafı, fiş ve mutfak ekranının kişisel bilgiyi `platform_orders`'tan okuması (ADR-017 Amd5). Dışarıya istek yok | 3 |
| 4b | Kabul (elle ve otomatik; ödeme şekli belirsizse kabul eden nakit/kart seçer ve bu, platforma "kabul" demeden **önce** yazılır; doğrulanmayan Yemeksepeti iptalinde `cancel_requested_at` geri temizlenir; ilk kez hazırlanıyor ya da teslim edilmiş durumda görülen Trendyol Go paketi kabul edilmez, `packageStatus` denetlenir; kilitli işletmede kendiliğinden ret, K12.5), Yemeksepeti iptalinin doğrulanması (PR 3 yalnız `cancel_requested_at` yazar), giden adresin her gönderimde yeniden denetimi (K6.4), ret, `platform_outbox`, iptalin uçları ve fişleri; `platform` ödemesinin iadesi (tür denetimi 4a'da; iade penceresinde nakit/kart seçimi gizlenir, "iade platform alacağından düşülür" yazar; bugün seçenekler seçilemeden duruyor); sahte platform sunucusuyla uçtan uca test | 4a |
| 5 | `PLATFORM_ORDER_LOCKED`, `PLATFORM_ORDER_CANCELLED`, `PLATFORM_PAYMENT_UNCLEAR`, `REFUND_TYPE_MISMATCH` için web ve telefon metinleri; bağlantı doğrulama fonksiyonu ve uçları (K6.3); web ekranı: gelen sipariş, ses, süre, bağlantı ayarları, otomatik kabul anahtarı | 4 |
| 6 | Raporlar (gün sonunda satırın adı "Platform alacağı"; iade ve eğilim raporundaki sabit tür listeleri dâhil), fişte platform bilgisi, indirme dosyasında platform siparişi (093 kolonları) | 4 |
| 7 | Trendyol Go çekme görevi, Yemeksepeti kaçmış iptal taraması, 30 günlük temizlik | 4 |
| 8 | Ürün eşleme ekranı; tek siparişin kişisel bilgisini erken silme düğmesi (K9) | 5 |
| 9 | Deneme ortamı, sonra kendi restoranında canlı | platform izinleri **[USER]** |

🔴 **Kapı, PR 5, 6 ve 7 canlıda olmadan açılmaz:** 5 olmadan sipariş görünmez, 6 olmadan paket fişinde "ödendi / kapıda alınacak" yazmaz (kurye yanlış para ister), 7 olmadan kişisel bilgi silinmez.

1–8 hiçbir izin beklemeden yazılır ve sahte platform sunucusuyla sınanır. PR 3, 4 ve 7 `security-reviewer`; PR 1 `db-migration-guard` ister.

### Amendment 1 (2026-12-28) — PR 4b'nin ayrıntısı

Platform belgeleri yeniden okundu (`pos-middleware-api`, `pos-plugin-api`; Trendyol Go "Siparişi Kabul Etme", "Paket Modelleri", "Yola Çıkma", "Teslim", "Sipariş İptali").

1. **Bir işçi, bir kuyruk.** Kullanıcının kararı ile `platform_outbox` satırı aynı işlemde yazılır; isteği arka plandaki işçi yollar; aynı siparişin bildirimleri sırayla, farklı siparişlerinki aynı anda gider. Satır, gönderilmeden önce 90 sn'liğine ayrılır (`next_attempt_at`): aynı istek iki kez çıkmaz, sunucu ortada kapanırsa kendiliğinden yeniden denenir. İşçi yalnız kapı açıkken çalışır.
2. **Hangi işletmede iş var?** RLS'ten önce sorulması gerekir → mig 095 `delivery_work_tenants()`: `SECURITY DEFINER`, yalnız işletme kimliği döner, EXECUTE yalnız `app_tenant`.
3. **Kabulün süresi:** karardan sonra en az 5 dk, siparişin `expires_at`'i daha geçse ona kadar; süresi olmayan siparişte 15 dk. Dolarsa `expired` + `ACCEPT_FAILED`, alarm. Yemeksepeti 409'unda `currentState` `CANCELLED` ise iptal, `ASSIGNED_TO_TRANSPORT` / `WAITING_FOR_ACKNOWLEDGEMENT` ise yeniden dene; başka her durumda **sipariş raporuna sorulur** (cevabı kaybolmuş kabul ikinci kez gidince böyle görünür). Yemeksepeti'nde cevap adresi siparişin **kendi numarasını** taşımalıdır, yoksa gönderilmez: sahte bir sipariş başka bir siparişin adresini verip "kabul edildi" cevabı alabilirdi (güvenlik incelemesi, 28 Aralık). Trendyol Go'da önce paket okunur: `Created` ise kabul gider, önceki denememizden sonra `Picking` ise kabul edilmiş sayılır.
4. **Başka yerde ele alınmış Trendyol Go paketi** (ilk görüldüğünde ya da karar verilmeden önce `Created` değil): `expired` + `HANDLED_ELSEWHERE`. Hesap açılmaz, ekranda kalır.
5. **Teslim saati (`acceptanceTime`)** = platformun beklediği saat, karar anı + hazırlama süresi ve şimdi + 2 dk'nın en geçi.
6. **Yemeksepeti iptal haberi** kuyruğa `verify_cancel` olarak girer (mig 095 izin listesini genişletir) ve sipariş raporundan doğrulanır. Doğrulanana kadar sipariş ne kabul ne teslim edilebilir. Rapor üç kez "iptal değil" derse ya da 5 dk okunamazsa `cancel_requested_at` temizlenir, satır `failed` kalır (ekran uyarıyı buradan gösterir), alarm düşer.
7. **Sebepler** bizim kendi kısa listemizdir, platformun koduna çevrilir; platformun o aşamada kabul etmediği sebep 409 `PLATFORM_REASON_NOT_ALLOWED`. Yemeksepeti kabulden sonra "ürün yok" sebebini tanımaz.
8. **Biz iptal edersek** yalnız `preparing` aşamasında; yoldaki paketi platform iptal eder, yönetici kapatır (K5). Cevap beklenirken paket yola çıkarsa ve platform iptali onaylarsa iptal kaydı yazılır, paket yöneticiyi bekler.
9. **Durum bildirimi:** kendi kuryemizde "yola çıktı" ve (Trendyol Go) "teslim edildi"; Yemeksepeti'nin "teslim edildi" ucu yok. Trendyol Go paketi eksik adımlar tamamlanarak hedefe getirilir (`Picking → Invoiced → Shipped → Delivered`). Platform kuryesinde yalnız "hazır" bildirilir; platform kuryesinin haberiyle aşama ilerletmek PR 7'dedir (aynı durum karşılaştırması).
10. **Otomatik kabulde "yazıcı bağlı"** = son 60 saniyede görülmüş, iptal edilmemiş bir mutfak ve bir kasa yazıcısı. Koşul ilk 2 dakikada düzelirse sipariş yine kendiliğinden kabul edilir; sonra elle onaya kalır.
11. **Kilitli işletmenin** kendiliğinden reddi yöneticiye ekranda görünür (PR 5); e-posta gitmez.
12. **Yeni ortam ayarları:** `YEMEKSEPETI_API_URL`, `YEMEKSEPETI_USERNAME`, `YEMEKSEPETI_PASSWORD`, `YEMEKSEPETI_CHAIN_CODE` (raporun adresinde geçer, Delivery Hero kurulumda verir).

### Amendment 2 (2026-12-28) — PR 5'in ayrıntısı

Ekran taslağı ürün sahibine gösterildi ve kabul edildi; ses olarak **"Uyarı" (üç kısa bip, 3 saniyede bir)** seçildi.

1. **Tek liste ucu:** `GET /platform-orders` (yönetici, kasiyer) bekleyen siparişleri ve uyarıları birlikte verir. Kapı kapalıyken 404; web bunu "özellik yok" sayar, bir daha sormaz ve hiçbir ekran göstermez.
2. **"Gördüm"** `platform_orders.acknowledged_version` kolonudur (mig 096): görülen uyarının özeti. Sipariş değişince özet tutmaz, uyarı yeniden görünür. Saat karşılaştırılmaz: işlem, ekran okunmadan önce başlamışsa görülmemiş bir iptal gizlenebilirdi (güvenlik incelemesi, 28 Aralık). Yoldayken iptal edilmiş paketin uyarısı "Gördüm" ile kapanmaz; yönetici paketi kapatınca gider. Uyarılar 24 saat görünür.
3. **Ses** onay bekleyen sipariş varken 3 saniyede bir çalar. Yeni bir uyarıda bir kez, otomatik kabulde tek kısa bip çalar. Ses dosyası yoktur, tarayıcı üretir. Tarayıcı sayfaya dokunulmadan ses çaldırmaz; bu durumda ekranda "Ses kapalı" yazar.
4. **Pencere küçültülebilir** (ince kırmızı şerit); ses ve süre sürer. Arayan penceresi üstte kalır.
5. **Trendyol Go bağlantısı** yönetici satıcı numarasını ve API anahtarını yazınca kurulur. Kanıt, bu anahtarla okunan mağaza listesidir (`GET store/meal/suppliers/{supplierId}/stores`): mağaza listede yoksa kayıt **hiç yazılmaz**. Birden çok mağaza varsa ekran seçtirir. Damgayı `delivery_connection_prove()` basar (mig 096; EXECUTE yalnız `app_tenant`, yalnız kendi işletmesi, yalnız Trendyol Go).
6. **Yemeksepeti bağlantısı** restoranın dükkân koduyla `off` ve doğrulanmamış açılır. Delivery Hero dükkânı tanımladığını bildirince ürün sahibi `delivery_connection_confirm()` çalıştırır (`deploy.md` §22; EXECUTE hiçbir uygulama rolünde değil). Kod, doğrulanana kadar düzeltilebilir; doğrulanmış bağlantının dış kimliği değişmez (tetikleyici).
7. **Otomatik kabulü durdurma** yönetici ve kasiyerde, açma yalnız yöneticide (K14). Değişiklik `platform_connection.auto_accept_changed` olarak yazılır (K13 listesine ek).
8. **Paket kartında** platform siparişinin adı "Yemeksepeti 42" görünür; karttaki "İptal" platforma sorulacak sebebi seçtirir (K5). Taslakta yoktu; bu yol olmadan kart 409 verirdi.

### Amendment 3 (2026-12-28) — PR 7'nin ayrıntısı

Belgeler yeniden okundu: Trendyol Go "Sipariş Paketlerini Çekme" (`GET packages`: `storeId`, `packageModificationStartDate`, sayfa başına en çok 50), Delivery Hero "POS Order Report" (`GET /v2/chains/{chainCode}/orders/ids`: `status=cancelled`, en çok 24 saat, `vendorId` = bizim `remoteId`).

1. **Kim, ne zaman okur?** Kilit yerine tek cümlelik bir veritabanı fonksiyonu: `delivery_poll_claim()` (mig 097) sırası gelen dükkânı hem işaretler hem döndürür. İki kopya aynı dükkânı alamaz ve platform cevap verene kadar veritabanı bağlantısı tutulmaz (danışma kilidi tutardı). Trendyol Go dakikada bir, Yemeksepeti 5 dakikada bir.
2. **Ne kadar geriye?** Son 2 saat; son başarılı okuma daha eskiyse ondan itibaren, en çok 24 saat. İstekte bitiş saati yoktur: platformun saati bizimkinden ileriyse son siparişler düşerdi.
3. **Platformun "yola çıktı / teslim edildi" bilgisi paketi yalnız platform kuryesinde ilerletir.** Kendi kuryemizde platformda "teslim edildi" görünmesi kapıdaki parayı kasaya yazdırmaz; paketi bizim düğmelerimiz ilerletir. Trendyol Go kuryesinin kapıda aldığı para platformundur, ödeme satırı yalnız `platform`'dur.
4. **Yemeksepeti kuryesinin adımları** kendiliğinden ilerlemez: sipariş raporu yalnız "kabul" ve "iptal" söyler, webhook ise tek başına kanıt değildir (K6.1). Bu dükkânlarda paketi personel ilerletir.
5. **Bağlantı açılmadan önce başka yerde bitmiş sipariş** kaçmış sayılmaz (`platform_connections.on_since`); hâlâ cevap bekleyen sipariş ne kadar eski olursa olsun alınır.
6. **Yemeksepeti'nin iptal listesi** paketi doğrudan iptal ettirmez; `verify_cancel` kuyruğa girer ve rapora sorulur (webhook ile aynı yol). Rapor doğrulamazsa liste aynı siparişi 1 saat yeniden sordurmaz: yoksa sipariş her 5 dakikada kısa süre kilitlenirdi (güvenlik incelemesi).
7. **Alarm:** tek kayıp cevap sessizdir, 10 dakika okunamazsa alarm. Listede okunamayan bir sipariş için bir alarm.
8. **30 günlük temizlik** gece 03:30 görevindedir (`purgePlatformOrderContacts`), kapı kapalıyken ve kapanmış işletmede de koşar. `cron_purger` ad, telefon ve adresi okuyamaz, yalnız boşaltabilir. `callback_urls` da boşalır (siparişin numarasını taşır). Yedekten dönüşte `backup-strategy.md` 5c. **Bilinen sınır:** eski bir siparişin fişi yeniden bastırılırsa fişin kopyası (`print_jobs`) basıldığı günden 30 gün sonra silinir; bütün paketlerde böyledir.

### Amendment 4 (2026-12-28) — PR 6'nın ayrıntısı

1. **Raporlar:** ADR-015 Amendment 17.
2. **Paket fişi:** başlığın altında büyük yazıyla "Yemeksepeti 42"; "Sipariş Kanalı" platformun adıdır, "Müşteri" yalnız kişinin adı. TUTAR'ın altında ödeme satırı: "ÖDENDİ", ya da "KAPIDA NAKİT / KAPIDA KART" + alınacak tutar (müşteri gelip alıyorsa "KASADA …"). TUTAR ile alınacak para farklıysa "Kalan (platformdan)" satırı, bahşiş varsa ayrı satır basılır. Platform kuryesinde "ÖDEME PLATFORMDA / Restoran para almaz" yazar; Yemeksepeti kuryesi parayı bize nakit veriyorsa (`payRestaurant`) "KURYEDEN NAKİT" ve tutar yazar: müşteri kuryeye nakit veriyor olabilir, "ÖDENDİ" yanlış olurdu.
3. **Mutfak fişi** platform adını ve kodunu büyük basar; para ve kişi bilgisi basmaz (ADR-032 Amd3).
4. **İndirme dosyası:** yeni "Platform siparişleri" sayfası (reddedilen ve süresi dolanlar dâhil); "Siparişler" sayfasında "Platform" ve "Platform sipariş kodu" sütunları.

### Amendment 5 (2026-12-28) — PR 8'in ayrıntısı

Taslak ürün sahibine gösterildi ve kabul edildi. Başka programların çözümleri incelendi (`docs/research/yemek-platformlari.md`).

1. **Ürün listesi** son 30 günün siparişlerinden ve kayıtlı eşlemelerden dolar, en çok satılan üstte. Dükkân kartındaki "Ürünleri Eşle" ile açılır, yalnız yönetici görür.
2. **Öneri** ada bakılarak ekranda hesaplanır: platformdaki ad bizim ürünün (ve porsiyonun) bütün kelimelerini taşıyorsa ve en iyi uyan tek ürünse gösterilir. Kendiliğinden **hiçbir zaman kaydedilmez**: yanlış eşleme yanlış yemek pişirir.
3. **Porsiyonu olan ürün porsiyonuyla seçilir.** Porsiyonun o ürüne ait olduğunu sunucu denetler. Silinmiş ürüne ya da porsiyona bağlı eşleme yok sayılır.
4. Eşleme **sonraki** siparişten itibaren geçerlidir; fiyat her zaman müşterinin platformda onayladığıdır. Değişiklik `platform_product_link.changed` olarak yazılır, aynı seçim ikinci kez yazılmaz.
5. **Müşteri bilgisini erken silme:** yönetici, müşterinin söylediği sipariş koduyla arar (kısa ya da uzun kod; tam eşleşme). Bitmemiş sipariş silinmez (409 `PLATFORM_ORDER_STILL_OPEN`), kurye adrese muhtaçtır. Siparişin bütün fişleri (`print_jobs`, bekleyenler dâhil) da silinir; o anda basılan fiş varsa 409 `PLATFORM_SLIP_PRINTING`. Kilitli işletmede de çalışır (KVKK, ADR-053 K3.3). Silmeden sonra platformdan gelen haber uyarı olarak görünmeye devam eder. Denetim kaydı: `platform_order.contact_erased`, yalnız kimlik ve platform.
6. **Logo kullanılmaz**, platformun adı yazıyla geçer: Uber ve Delivery Hero markaları için ön izin istiyor.

### Amendment 6 (2026-12-28) — Trendyol Go'nun listesi 10 saniyede bir okunur

**Neden:** ilk gerçek siparişte panelde 5 dakikalık bir sayaç göründü. Dakikada bir okumada sipariş 1–2 dakikada düştü; sürenin üçte birine kadarı gidebilir. Webhook bunu kaldırırdı, ama Trendyol onu canlıdan önce kendi deneme ortamında sınatıyor ve oraya giriş ayrı bir izin istiyor.

**Karar (ürün sahibi, 28 Aralık):** Trendyol Go listesi **10 saniyede bir** okunur (`delivery_poll_claim`, mig 098: 55 sn → 9 sn; bakan döngü zaten 10 saniyede bir). Webhook kaydı ertelendi; gelen haberi alan kod durur. Yemeksepeti değişmez (5 dakika).

- **Sınır:** Trendyol aynı uca 10 saniyede 50 istek tanıyor. Belge bunun satıcı başına mı, programın tamamına mı olduğunu yazmıyor; ikincisi sayılır. Dükkân başına bakışta bir istek (50'den çok değişen sipariş varsa sayfa başına bir) gider. **25 dükkânda** webhook'a geçilir ya da aralık açılır.
- **Üst üste binme:** aynı süreçte bir dükkânın okuması bitmeden ikincisi başlamaz (`running`). İki ayrı süreç yavaş bir cevapta aynı dükkânı birlikte okuyabilir; zararsızdır, sipariş bir kez yazılır (`onConflict`). Canlıda tek süreç koşar.
- **Yavaşlatmak** yeni bir migration ister: kod geri dönüşü aralığı geri almaz, 429'da kendiliğinden bekleme yoktur. Acil hâlde bağlantı "Kapalı" yapılır.
- **Değişmeyenler:** son 2 saate bakma, 10 dakika okunamazsa alarm, K14'ün otomatik kabul koşulları.
- **Bedel:** okunamayan dükkân günlüğe dakikada 1 yerine 6 satır yazar; alarm sınırı aynıdır.

### Amendment 7 (2026-12-29) — Trendyol Go siparişinin süresi 7 dakikadır

**Neden:** ekrandaki geri sayım (K6) Trendyol Go'da hiç görünmüyordu: platform siparişin içinde süre sonu göndermiyor, `expires_at` boş yazılıyordu. Trendyol Go 29 Aralık'ta e-postayla bildirdi: kabul süresi **7 dakika**, geçerse sipariş iptal olur.

**Karar (ürün sahibi, 29 Aralık):** Trendyol Go siparişinde `expires_at` = siparişin verildiği an (`packageCreationDate`) + 7 dakika. Süre bizim gördüğümüz andan değil, müşterinin verdiği andan sayılır. Şema ve ekran değişmez; süre sonu olan siparişin var olan kuralları Trendyol Go için de işler:

- Elle cevap bekleyen siparişte kalan süre görünür, son 2 dakikada kırmızıdır.
- Süre dolunca sipariş `NO_ANSWER` ile kapanır, programdan artık kabul edilemez, "süresinde cevaplanmadı" uyarısı çıkar. Platform hâlâ "yeni" dese de böyledir; sipariş o zaman platformun ekranından alınır.
- Bitmesine 1 dakikadan az kalmışsa otomatik kabul çalışmaz (K14).
- Trendyol'a iletilemeyen kabul 15 dakika yerine en az 5 dakika, süre daha geç doluyorsa o ana kadar yeniden denenir (PR 4b ekindeki kural).
- Bu yayından önce yazılmış siparişlerin süresi boş kalır; geriye dönük doldurulmaz.

**Doğrulanmamış:** 28 Aralık'ta panelde görünen 5 dakikalık sayaç. Panel sipariş verildikten 2 dakika sonra açıldıysa 7 dakikayla uyuşur. Sonraki siparişte panele hemen bakılır; süre başka çıkarsa tek sabit değişir (`ANSWER_WITHIN_MS`, `trendyol-go.ts`).

### Amendment 8 (2026-12-30) — Kilit baştan görünür, tek ürün iptali uyarır, indirim tek satırdır

Ürün sahibi 30 Aralık'ta planın P1–P9 satırlarına "başla" dedi. Bu ek P1, P4 ve P9'un kararıdır; P2, P3, P6 ve P7 kendi eklerini alır.

**1. Kilit ekranda baştan görünür (P1).** Sunucu platform siparişinin ürününü, indirimini ve müşterisini zaten değiştirtmez (K2), ama kasa bunu ancak "Kaydet"te öğreniyordu.
- Web sipariş ekranında platform siparişi açılınca ürün listesinin yerine "Platform siparişinin ürünleri değiştirilemez. Müşteri ek ürün isterse yeni bir paket siparişi açın." yazar. Kalem düzenleme, silme, ikram, indirim ve müşteri düğmeleri görünmez; başlıkta platformun adı yazar.
- Sipariş notu ve **Yazdır** açık kalır: ikisi de müşterinin onayladığı tutarı değiştirmez, sunucu da engellemez.
- Garson uygulaması aynı kuralı uygular.

**2. Panelden yapılan tek ürün iptali uyarı olur (P4).** Trendyol Go belgesi (`ymk-siparis-iptali`, 30 Aralık'ta okundu): kısmi iptal aynı pakette ürünün `isCancelled` alanını değiştirir, paket numarası aynı kalır.
- 10 saniyede bir okunan listede, **kabul edilmiş ve adisyonu açık** siparişin canlı ürün sayısı bizdekinden azsa farkı `platform_orders.cancelled_items`'a yazarız (mig 099, additive; ürün adı ve adet, kişisel bilgi yok) ve kasada uyarı çıkar: hangi üründen kaç adet iptal edilmiş.
- **Adisyon, fiş ve tutar değişmez.** Platformun iptalden sonra tutar alanlarını güncelleyip güncellemediği *doğrulanmamış*; uyarı bu yüzden yeni tutarı söylemez, "platformun ekranından bakın" der. Tutarı teslimde düzeltmek P2'nin işidir.
- "Gördüm" denen uyarı, aynı siparişte **yeni** bir ürün iptal edilirse yeniden çıkar.
- Yemeksepeti'nde kısmi iptal haberi yoktur.

**3. Yemeksepeti siparişinde indirim tek satırdır (P9).** Taahhütnamenin 12. maddesi indirimin payını ve dağılımını kullanıcının gördüğü fiş, adisyon ve benzerinde yasaklar, tek "Toplam İndirim Bedeli" satırı ister.
- Yalnız Yemeksepeti siparişinde: fişte, adisyon ekranında ve gelen sipariş penceresinde indirim = restoranın payı + platformun payı, tek satır; altındaki tutar müşterinin ödediği toplamdır. "Kalan (platformdan)" satırı basılmaz.
- İndirme dosyasında iki pay sütunu Yemeksepeti satırında boş kalır, yanında bütün platformlar için "Toplam indirim" sütunu vardır.
- Kapanmış adisyon, raporlar ve dosyanın "Siparişler" sayfası satışı gösterir: bunlar muhasebe kaydıdır (taahhütname md. 13). Bu yorum avukata sorulacak; bağlantı açılmadan önce kesinleşir.
- Avukata aynı anda: indirme dosyasının "Platform siparişleri" sayfasında "Satış tutarı", "Teslimde alınacak" ve "Platform alacağı" yan yana durur; kapıda ödenen siparişte son sütun platformun indirim payına eşittir (güvenlik incelemesi, 30 Ara). Pay sütunları boşaltılmış olsa da pay buradan hesaplanabilir.
- Veritabanı payları ayrı tutmayı sürdürür: ciro ve platform alacağı onlarsız hesaplanamaz. Trendyol Go'da bugünkü gösterim değişmez.

**Kapsam:** ADR-046'nın "yemek platformu entegrasyonları" kalemi; yeni özellik değil, K2, K3 ve K8'in tamamlanması.

### Amendment 9 (2026-12-30) — Teslimde alınan para sorulur, kapıda ödenen de platform alacağından iade edilir

Planın P2 ve P3 satırları (ürün sahibinin 30 Aralık'taki "başla"sı).

**1. Teslim penceresi (P2).** Kasa, kapıda para alınan platform siparişinde "Teslim edildi"ye basınca "Kuryeden ne kadar, nasıl aldınız?" sorulur. Tutar ve tür dolu gelir; değişiklik yoksa tek dokunuş daha gerekir.
- `PATCH /orders/:id/takeaway-stage` gövdesine isteğe bağlı `collected: { amountCents, type, shortReason? }` eklenir; yalnız `stage = 'delivered'` ve kapıda parası olan platform siparişinde geçerlidir. Alan yoksa bugünkü davranış aynen sürer (telefon ve eski web).
- **Tür değişirse** (nakit yerine kart) ödeme satırı gerçekten alınan türle yazılır. Kapıda ödeme şekli belirsizse pencere seçtirir; `PLATFORM_PAYMENT_UNCLEAR` çıkmazı kapanır.
- **Tutar eksikse sebep zorunludur** (eksik ürün, müşteri şikâyeti, diğer). Satış ve ödeme satırı **tam** yazılır, eksik kısım aynı işlemde `refunds` defterine aynı türden iade olarak düşer. Kasadaki net nakit doğru çıkar, "ciro = ödeme toplamı" kuralı bozulmaz, eksik İptal/Düzeltme listesinde sebebiyle görünür.
- Bahşiş satışa yazılmadığı için (K3) eksik önce bahşişten düşer. Beklenenden **fazla** ya da sıfır tutar kabul edilmez.
- **Yetki:** `collected` yalnız yönetici ve kasiyerden kabul edilir (garson ve mutfak 403); tutarın istemciden gelmediği ADR-039 Amd2 sınırı onlar için durur. Eksik tutarı kasiyerin de yazabilmesi ADR-063'ün "iade yalnız yönetici" kararına **istisnadır**: kasadan para çıkmaz, zaten alınmamış para kayda geçer. Şifre sorulmaz. **Ürün sahibi 30 Aralık'ta onayladı** (kasiyer de, sınırsız ve şifresiz).
- İki denetim kaydı yazılır: `order.paid` (gerçek satırlar + platformun istediği ve kasanın yazdığı tutar ile tür) ve eksik varsa `payment.refunded`.
- Platformda ürün iptal edilmişse dolu gelen tutar eskidir: uyarı çıkar, odak onay düğmesinde değil tutardadır.
- Abonelik kilitliyken de çalışır: açık hesabı kapatmanın parçasıdır (ADR-053 K3.3).

**2. "Platform hesabımdan düştü" iadesi (P3).** Platform, kapıda ödenmiş siparişin iadesini de restoranın hesabından kesebiliyor; nakit yazmak kasayı bozardı.
- Platform siparişinin nakit ya da kart ödemesi `platform` türüyle de iade edilebilir; o günün "Platform alacağı" eksilir, kasa değişmez. Yetki ve şifre ADR-063'teki gibidir (yalnız yönetici).
- Değişmeyenler: `platform` ödemesi yalnız `platform` olarak iade edilir; platform siparişi **olmayan** ödeme hiçbir zaman `platform` olarak iade edilemez. Kural hem `refundPaymentTx`'te hem veritabanı tetikleyicisindedir (mig 100, additive).

**Kapsam dışı:** internetten ödenmiş siparişte eksik ürün. Platformun ücreti nasıl düştüğü *doğrulanmamış*; o zamana kadar yönetici var olan iade penceresini kullanır. Telefon beklenen tutar ve türü yazmayı sürdürür.

### Amendment 10 (2026-12-30) — Dükkânın yazıcı bağlantısı koparsa dükkân platformda kapatılır

**Kapsam:** planın P6 satırı; ürün sahibi 30 Aralık'ta açıkça "yap" dedi. Yemeksepeti'nin Direct izni için de gerekli ("ulaşılamıyor / yeniden ulaşılıyor" bildirimi).

**Neden:** dükkânın interneti ya da bilgisayarı giderse sipariş gelir ama fiş basılmaz, kimse görmez; Trendyol Go 7 dakikada iptal eder (Amd7) ve müşteri boşuna bekler.

**Belgeler (30 Aralık'ta okundu):**

| | Trendyol Go | Yemeksepeti |
|---|---|---|
| Durumu okuma | `GET stores` → `workingStatus`, `workingHours` | `GET …/remoteVendors/{posVendorId}/availability`; 204 = sonra sor |
| Değiştirme | `PUT stores/{storeId}/status` `OPEN` / `CLOSED` | aynı adrese `PUT`; yalnız `changeable` ise ve GET'in saydığı durum ve sebeplerle |
| Kendiliğinden açılma | belgede yok: **biz açmazsak kapalı kalır** | yalnız süreli kapatmada |

**Kararlar**

1. **Ayar dükkân başınadır, kapalı başlar, yalnız yönetici açar.** Açılırken mutfak ve kasa yazıcısının programı bağlı değilse 409 `DELIVERY_PRINTER_OFFLINE`: hiç bağlanmamış bir işletme ayarı açar açmaz kapanırdı.
2. **Ne kopma sayılır?** Otomatik kabulün ölçütü (Amd1 md. 10): son 60 saniyede görülmüş mutfak **ve** kasa yazıcı programı yok. Sunucu bunu **2 dakika kesintisiz** görürse kapatır; son temastan yaklaşık 3 dakika sonra. Geri geldiği 1 dakika kesintisiz görülünce açar. Kısa kopma dükkânı açıp kapatmaz.
3. **Sayaç sunucunun belleğindedir.** Sunucu yeniden başlarsa ya da bir süre bakamamışsa baştan sayar: sunucunun kendi kesintisi "dükkân koptu" sanılıp herkesi kapatmaz.
4. **Yalnız açık dükkân, yalnız çalışma saatinde kapatılır.** Önce platforma sorulur; `OPEN` değilse ya da saat dışındaysa dokunulmaz. Akşam bilgisayarın kapatılması bu yüzden bir şey yapmaz.
5. **Yalnız bizim kapattığımız açılır.** `platform_connections.shop_closing` istekten **önce** yazılır (`closing` → `closed`): sunucu tam arada kapanırsa kapalı dükkân unutulmaz. Platform kapatmayı açıkça reddederse işaret geri alınır; cevap gelmediyse kalır (güvenlik incelemesi). Açarken önce sorulur: biri açmışsa yalnız işaret silinir. Bağlantı kopukken biri panelden açarsa yeniden kapatmayız.
6. **Açma da çalışma saatini bekler.** Sabah bilgisayar açılış saatinden önce açılırsa dükkân saatinde açılır; o gün panelde kapalıysa açılmaz.
7. **Ayar kapatılırsa ya da bağlantı `active` olmaktan çıkarsa** bizim kapattığımız dükkân yazıcı beklenmeden açılır; yoksa kapalı unutulurdu. Aboneliği kilitli işletmenin dükkânı ne kapatılır ne açılır (siparişi zaten kendiliğinden reddediliyor, K12.5).
8. **Unutulmasın:** kapalıyken kasada kapatma saatiyle uyarı durur ve "Gördüm" ile gitmez. Platform kapatma ya da açma isteğini kabul etmezse dakikada bir denenir; yazıcılar 10 dakikadır bağlıyken dükkân hâlâ açılamadıysa alarm düşer.
9. **Denetim kaydı:** `platform_connection.shop_closed`, `shop_opened`, `close_when_offline_changed`.
10. Açık siparişlere, otomatik kabul ayarına ve fişlere dokunulmaz.

**Sınırlar (bilinerek kabul edildi)**
- **Sunucunun kendisi durursa dükkânı kapatamaz.** O durumda sipariş platformun ekranından alınır.
- Yalnız **programın** bağlantısı izlenir; prizi çekili ya da kâğıdı bitmiş yazıcı anlaşılmaz.
- Biz kapattıktan sonra restoran da kapalı kalsın isterse program bunu bilemez, bağlantı gelince açar. O gün kapalı kalacaksa çalışma saati panelden kapatılır; saat dışında açmayız.
- Kopmadan hemen önce gelmiş sipariş yine cevapsız kalabilir.
- Yemeksepeti yalnız süreli kapatmaya izin verirse en uzun süre seçilir; süre bitince dükkân kendiliğinden açılır ve aynı kopmada yeniden kapatılmaz.

**Şema (mig 101, additive):** `platform_connections.close_when_offline`, `shop_closing`, `shop_closing_since`; RLS'ten önce hangi dükkâna bakılacağını söyleyen `delivery_shops_to_watch()` (yalnız iki kimlik; `SECURITY DEFINER`, EXECUTE yalnız `app_tenant`).

🔴 **Eski sürüme dönüş:** eski sürüm işareti okumaz, bizim kapattığımız dükkânı açmaz. Dönmeden önce açık işaret aranır, varsa dükkân panelden açılır (`deploy.md` §22.9).

**Doğrulanmamış:** `workingStatus`'un `OPEN` dışındaki değerleri ve saat dışında ne yazdığı · çalışma saati dışında gönderilen `OPEN`'ın etkisi (bu yüzden göndermiyoruz) · platformun kendi kapattığı dükkânı bu ucun açıp açmadığı · Yemeksepeti'nin bu ucu bize açıp açmadığı ve `platformRestaurantId`'nin dükkân koduyla aynı olup olmadığı (birden çok kayıt gelirse eşitlik aranıyor, tek kayıt gelirse aranmıyor; test restoranında bakılır). Ayar canlıda açılmadan önce gerçek dükkânda ürün sahibiyle bir kez denenir.

### Amendment 11 (2027-01-02) — Tükenen ürün ve dükkâna ara verme

> 🔴 **Ekran 2 Ocak'ta geri alındı (ürün sahibi).** İlk canlı denemede Trendyol Go kapatma isteğine 200 döndü, ama menü ucu ürünü hemen ardından hâlâ satışta gösterdi; nedeni ölçülmedi. "Tükendi" yazısı da düğme değil durum gibi okundu. Sunucu tarafı (uçlar, mig 102, kendiliğinden açma) yerinde durur, hiçbir ekran çağırmaz. Yeniden açmadan önce: Trendyol'un gerçek cevabı okunur, kapatmanın işlediği kanıtlanır, `on` isteği eski listeye bakıp atlanmaz, ekran yeniden onaylanır.

**Kapsam:** planın P7 satırı ("tükenen ürün / dükkânı kapatma"); ürün sahibi 30 Aralık'ta P1–P9'a "başla" dedi, ekran taslağını 2 Ocak'ta onayladı.

**Neden:** lahmacun bitince bugün tek yol Trendyol panelidir. Panelin varsayılanı ertesi güne kadar kapatmaktır; kasadaki kişinin panele girmesi gerekir ve o arada gelen sipariş reddedilir. Mutfak yetişemediğinde de yalnız otomatik kabul durdurulabiliyor (K14), sipariş gelmeye devam ediyor.

**Belgeler (2 Ocak 2027'de Trendyol Go belgesinden okundu):**

| | Uç | Not |
|---|---|---|
| Menüyü okuma | `GET …/product/meal/suppliers/{s}/stores/{m}/products` | ürün, bölüm ve `status` (`ACTIVE` / `PASSIVE`); sayfalama yazmıyor |
| Ürünü kapatma / açma | `PUT …/products/{id}/status` | tek ürün, sonuç hemen 200; **süre yok: biz açmazsak kapalı kalır**; 409 = şubede başka değişiklik var, tekrar dene; 429 = dakikalık sınır |
| Dükkân | Amd10'daki uçlar | |

**Kararlar**

1. **Liste platformun kendi menüsüdür**, ekran açılınca okunur. Ürün eşlemesi (K10) gerekmez; canlıda eşleme sayısı 0.
2. **Kapatırken süre seçilir:** *Bugünlük* (varsayılan, ertesi sabah 05:00'te kendiliğinden açılır) ya da *Ben açana kadar*.
3. Ekran: sol menüde *Platformda Satış*. **Yönetici ve kasiyer** kullanır: siparişi kabul edebilen kapatabilir de. Garson kullanamaz. Her kapatma ve açma kişinin adıyla denetim kaydına yazılır.
4. **Yalnız bizim kapattığımız ürün kendiliğinden açılır.** Satır istekten önce yazılır (Amd10 md. 5 ile aynı sebep). Panelden kapatılmış ürün ekranda "Panelden kapatılmış" görünür; elle açılabilir, kendiliğinden açılmaz. Açma sırası gelince ürün zaten açıksa yalnız bizim satırımız silinir.
5. **Ara ver:** dükkân 30 dakika, 1 saat ya da bugünlük kapatılır. Süre dolunca açılır, istenirse erken açılır. Kapalıyken kasada bitiş saatiyle uyarı durur.
6. **Ara verme Amd10'un bekçisini kullanır**, ikinci bir açma-kapama yolu yazılmaz: bekçi, yazıcı kopuksa (ayar açıksa) **ya da** ara verilmişse kapatır; **iki sebep de bitince** açar. Dükkân panelden kapatılmışsa ya da çalışma saati dışındaysa ara verilemez (409): ara bitince restoranın kendi kapattığı dükkân açılırdı. Yazıcı geri geldi diye ara verilmiş dükkân açılmaz, ara bitti diye yazıcısı kopuk dükkân açılmaz.
7. **Ekran basışı hemen uygulanır**, "Kaydet" beklemez: sipariş taslağının parçası değildir. Platform reddederse ürün eski hâlinde görünür ve sebep yazılır; başarı, platform "evet" demeden gösterilmez. Cevap kaybolursa menü yeniden okunur; o da okunamazsa satır kalır (kapalı ürün unutulmasın).
8. Kendiliğinden açma başarısız olursa dakikada bir denenir; 10 dakika açılamazsa alarm düşer. Aboneliği kilitli işletmede kendiliğinden açma yapılmaz (Amd10 md. 7).
9. Gelmiş siparişlere dokunulmaz.

**Dışında:** kategori kapatma · fiyat ve menü gönderme (K10) · seçenek kapatma · kendi menümüzde "tükendi" işareti ve garson ekranına yansıması (ayrı karar) · telefon · Yemeksepeti (ürün ucu ayrıca açtırılır; dükkânı bu ekranda görünmez).

**Sınırlar (bilinerek kabul edildi):** bugünlük kapattığımız ürünü biri panelden açıp aynı gün yeniden kapatırsa sabah açarız; ayırt edecek bilgi platformda yok; cevabı kaybolmuş kapatma isteği de böyle sayılır · sabah menüde bulunmayan ürün bir gün beklenir (10. dakikada alarm), sonra unutulur · kapalı bir bölümün (kategori) ürünü listede görünmez, ama bizim kapattığımızsa sabah yine açılır.

**Şema (mig 102, additive):** `platform_closed_products` (`tenant_id`, `connection_id`, `external_product_id`, `reopen_at` NULL = elle, `closed_by_user_id`, FORCE RLS, komut bazında politika); `platform_connections.shop_paused_until`; `delivery_shops_to_watch()` ara verilmiş dükkânı da döndürür; açılma zamanı gelen ürünleri söyleyen, yalnız kimlik döndüren bir `SECURITY DEFINER` fonksiyon (EXECUTE yalnız `app_tenant`).

🔴 **Eski sürüme dönüş:** eski sürüm bu satırları okumaz: ürünleri açmaz, ara verilmiş dükkânı 101'li sürüm erken açar, daha eskisi hiç açmaz. Dönmeden önce açık satırlar aranır, ürünler ve dükkân panelden açılır (`deploy.md` §22.10). Canlı açılmadan önce ürün sahibiyle bir ürün kapatılıp açılarak denenir.

**Doğrulanmamış:** canlı anahtarın menü uçlarına yetkisi olup olmadığı · menü cevabının gerçek boyutu ve sayfalanıp sayfalanmadığı · `PASSIVE` ile panelin "Süresiz kapat"ının aynı şey olup olmadığı · dakikalık sınırın sayısı · onay bekleyen ürünün nasıl göründüğü.

### Reddedilenler

- **A — Gelen siparişi doğrudan `orders`'a "onay bekliyor" durumuyla yazmak:** sipariş durumunu okuyan her sorgu, rapor ve eski telefon yeni durumu öğrenmek zorunda kalırdı.
- **B — Boştaki `order_type = 'delivery'`:** paket listesi, aşama kısıtı ve ekranlar `takeaway`'e bağlı; aynı işin ikinci kopyası olurdu.
- **C — İnternetten ödeneni `card` yazmak:** gün sonunda kart toplamı POS cihazıyla tutmaz.
- **D — `transfer` türünü kullanmak:** şema değişmezdi ama platform parası gerçek havaleyle karışırdı.
- **E — Aracı firma:** sipariş başına ücret ve müşteri verisinin üçüncü firmadan geçmesi; izinler çok uzarsa yedek plan.
- **F — Otomatik kabulü sonraki sürüme bırakmak:** ilk taslaktaki öneriydi; ürün sahibi istedi, K14 korumalarıyla ilk sürüme girdi.

### Sonuçlar

**İyi:** platform siparişi elle yazılmaz; kasadaki para ile platform alacağı ayrılır; üçüncü platform yalnız bir çevirici ister.
**Bedel:** dışarıya açık ilk kapı; cevap süresi olan ilk iş akışı (kasada ekran açık ve sesi duyulur olmalı); dört yeni tablo.

### Doğrulanmamış (deneme ortamında ölçülecek)

- Yemeksepeti: `paidPrice` ek malzemeyi içeriyor mu (belgedeki örnek içerdiğini düşündürüyor); Türkiye'de `platformKey` değeri; kabul süresinin gerçek uzunluğu (belge "genellikle 15 dk" diyor); ~~3 IP izni hâlâ geçerli mi~~ → 29 Aralık'ta cevaplandı: platform sabit IP listesi vermiyor. **K6.2'deki IP sınırı bu hâliyle uygulanamaz**; bağlantı açılmadan önce yerine ne konacağı `security-reviewer` ile ayrı bir ekte kararlaştırılır. 24 saat bakım bildirimi 28 Aralık'ta belgede doğrulandı (`deploy.md` §22.7).
- Yemeksepeti, **çalışma yöntemi:** kod yalnız Direct Flow'da çalışır; Direct'i platform tek tek onaylar, onay 28 Aralık'ta soruldu. Indirect'te kabul adresi gelmez, sipariş bizde açılamaz (`NO_ADDRESS`).
- Yemeksepeti, PR 4b: cevap adresleri gerçekten siparişin numarasını taşıyor mu (belgede öyle; taşımıyorsa hiçbir kabul gitmez); sipariş raporu iptali kaç saniyede gösteriyor; kabulü tekrarlayınca hangi `currentState` dönüyor.
- Trendyol Go: `totalPrice` indirimden önceki tutar mı (belgedeki iki örnekten hesaplandı: birim fiyat ek malzemeyi içeriyor, `totalPrice` teslimat ücretini içermiyor); kabul süresi; programa ayrı sözleşme gerekip gerekmediği.
- **Trendyol Go, ilk gerçek sipariş (28 Aralık 2026, canlı, "Deneme" durumu, kapıda nakit, kendi kurye):** canlıda IP izni ve ek onay istenmedi. Sipariş listeden düştü (sipariş dakikası 21:57, bizde 21:58:46); porsiyon seçimi, adet, not, tam adres ve tutar panelle aynı. `totalPrice` indirimden **önceki** tutar çıktı; satıcı indirimi doğru düşüldü. Müşteri iptali (604) sonraki okumada geldi. Panelde yeni siparişin yanında **5 dakikalık** sayaç göründü: kabul süresi olduğu sanılıyor, dolması beklenmedi. Bulunan hata: telefonun önüne ikinci ülke kodu yazılıyordu. Denenmeyen: programdan kabul ve ret, fiş, yola çıkış ve teslim bildirimi, internetten ödeme, platformun karşıladığı indirim.
- Migros Yemek: belgesi elimizde yok, bu ADR'nin dışında.

### Ürün sahibi kararları (2026-12-27)

1. Elle onayı **yönetici ve kasiyer** verir. Buna ek olarak **otomatik kabul özelliği** olur (K14).
2. Ciro komisyon düşülmeden, yanında "komisyon düşülmemiş" yazısıyla görünür. *Öneriydi, ayrıca cevaplanmadı; öneri uygulanır, PR 6'dan önce teyit edilir.*
3. Müşterinin adı, telefonu ve adresi 30 gün sonra silinir; satış kaydı kalır.
4. Teslimatı şu an **restoranın kendi kuryesi** yapıyor → önce bu yol (platformda "Vendor Delivery" / "Model 1") yazılır ve denenir.
