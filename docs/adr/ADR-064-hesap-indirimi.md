## ADR-064: Hesap indirimi — `orders` üzerinde kural + tutar; `total_cents` indirim sonrası ödenecek tutar olarak kalır; yalnız yönetici ve kasiyer

- **Durum**: Accepted (2026-12-25, ürün sahibi; iki soru da önerildiği gibi cevaplandı)
- **Tarih**: 2026-12-25
- **İlişki**: ADR-014 (ödeme, kapanış, bölünmüş ödeme) · ADR-033 (geri alma) · ADR-024 (denetim) · ADR-013 Amd3–6 (fiyat değiştirme, iki aşamalı kayıt) · ADR-017 Amd4 (paket ödemesi teslimde) · ADR-029, ADR-035 (birleştirme, kalem taşıma) · ADR-015 Amd12–15 (raporlar; bu ADR → Amd16) · ADR-045 (fiş) · ADR-041 (RLS) · ADR-049 (additive) · ADR-053 K3 (kilit) · ADR-063 (iade)
- **Kapsam kapısı (ADR-046)**: v3'te veritabanı alanı vardı, ekranı yoktu. ADR-046 "zaten kapsamda olanlar" bölümünde ve charter v5.1 listesinde (`project-charter.md:88`) adıyla var; PUSULA Katman 3 "İndirim" satırı sırada. "Hedef değil" listesinde değil. Yemek platformu entegrasyonunun da ön koşulu.

### Bağlam

Hesabın tamamına indirim yapmanın yolu yok. Bugün kasiyer ya ürün fiyatını elle değiştiriyor ya ürünü ikram ediyor; ikisi de "indirim" diye görünmüyor.

`repo` = `packages/db/src/repositories`, `rotalar` = `apps/api/src/routes`.

| # | Kodda tespit | Yer |
|---|---|---|
| a | `orders.total_cents` **zaten ödenecek tutardır**: iptal ve ikram kalemleri dışlar. `shared-domain/payment.ts:94`'teki "GROSS" yorumu koda uymuyor | `repo/orders.ts:843-860` |
| b | Bu toplamı tetikleyici değil uygulama hesaplıyor; **aynı SQL dört yerde ayrı yazılı** | `repo/orders.ts:850`, `:1403`, `:2428`, `:2743` |
| c | Kapanış: ödemelerin toplamı `total_cents`'e tam eşit olmalı; fazla tahsilat da reddedilir | `repo/payments.ts:499-546`, `repo/orders.ts:1514-1534` |
| d | Kalem bazlı ödemede tutar, seçilen ürünlerin **liste bedeline tam eşit** olmalı; veritabanı da satır için `adet × birim fiyat` istiyor | `repo/payments.ts:425-436`, `023_payment_items_quantity.sql:63` |
| e | Paket tesliminde tahsilat, siparişin o anki `total_cents`'inden hesaplanıyor | `repo/orders.ts:1914-1967` |
| f | Kalem değişikliği toplamı ödenmiş tutarın altına düşüremiyor (`ORDER_TOTAL_BELOW_PAID`) | `repo/orders.ts:1450` |
| g | Ödemesi olan hesap birleştirilemiyor; birleştirme ve kalem taşıma **garsona açık** | `repo/orders.ts:2399`, `rotalar/orders.ts:2391`, `:2543` |
| h | Garson dahil herkes ürün fiyatını sınırsız değiştirebiliyor (ürün sahibi kararı, 23 Temmuz) | ADR-013 Amd3 K3–K4; rol denetimi yalnız ikramda: `rotalar/orders.ts:2699` |
| i | Bekleyen değişiklik varken web ve telefon toplamı kalemlerden kendisi topluyor | `OrderScreenPage.tsx:1135-1139`, mobil `OrderScreen.tsx:323-328`, `AdisyonSheet.tsx:124` |
| j | `is_fully_comped` kolonunu yazan kod yok; tamamı ikram hesap `0 = 0` ile kapanıyor | `packages/db/src` ve `apps/api/src` araması; `repo/orders.ts:1514` |
| k | Saf fonksiyon `calculateOrderDiscount` var, testler dışında çağıran yok | `shared-domain/order.ts:80` |

### Ürün sahibi kararları (2026-12-25, yeniden açılmaz)

Hesabın tamamına, yüzde veya TL · yönetici ve kasiyer sınırsız (kasiyere %10 sınırı önerildi, kabul edilmedi) · garson ve mutfak yapamaz · her indirim, yapanın adıyla kaydedilir · **garson ürün fiyatını düşürmeye devam edebilir** · **indirimli hesap, indirim kaldırılmadan birleştirilemez ve ürünü taşınamaz.** *(Charter'ın "kasiyer limit altı, üstü admin onayı" cümlesi böylece geçersiz.)*

### K1 — `orders` tablosuna kolon (mig 086, additive)

```sql
ALTER TABLE orders
  ADD COLUMN discount_type       text NULL CHECK (discount_type IN ('percent','amount')),
  ADD COLUMN discount_value      integer NULL,             -- percent: 1..100 · amount: kuruş, >= 1
  ADD COLUMN discount_cents      integer NOT NULL DEFAULT 0 CHECK (discount_cents >= 0),
  ADD COLUMN discount_by_user_id uuid NULL,                -- FK (…, tenant_id) ON DELETE SET NULL (discount_by_user_id)
  ADD COLUMN discount_by_name    text NULL,                -- yapanın adı, o anki hâliyle
  ADD COLUMN discounted_at       timestamptz NULL;
-- type, value, by_name, discounted_at: ya hepsi boş ya hepsi dolu; boşsa discount_cents = 0
-- percent ise value 1..100, amount ise value >= 1
```

- `discount_type/value` **girilen kural**, `discount_cents` kuralın o anki **sonucu**. Hesap başına tek indirim; yenisi eskisinin yerine geçer, geçmişi denetim kaydındadır.
- `discount_by_user_id` "hepsi dolu" kuralına **girmez**: kullanıcı silinince boşalır, kural kullanıcı silmeyi kilitlerdi (`044_payments_void_reopen.sql:40-52` dersi). Ad kalır (`order_items.created_by_name` deseni, mig 019).
- Yeni RLS politikası gerekmez, kolonlar `orders`'ın politikasına girer. `ops_readonly` kolon kolon yetkilidir (`082:89-93`): `discount_by_name` dışındakiler eklenir, `ops-readonly.ts` aynı PR'da.

### K2 — Yüzde, kalemler değiştikçe yeniden hesaplanır; TL sabit kalır

- **Yüzde:** ürün eklenir, silinir, ikram edilir ya da fiyatı değişirse indirim yeni toplam üzerinden yeniden hesaplanır. Fişte "%10" yazıp başka oranda düşmek yanlış olurdu.
- **TL:** girilen tutar sabit; ara toplam onun altına inerse `discount_cents = min(tutar, ara toplam)`, sonra yükselirse kendiliğinden geri gelir.
- **Yuvarlama:** `yüzde → (ara_toplam × yüzde + 50) / 100`, tamsayı bölme (yarım kuruş müşteri lehine). SQL'de çarpım `bigint`. Hesap tam liraya yuvarlanmaz.
- **Sıra:** önce iptal ve ikram çıkar, kalan **ara toplama** indirim uygulanır. İkram edilmiş ürüne indirim yazılmaz, aynı para iki kez düşmez.

### K3 — `orders.total_cents` indirim sonrası **ödenecek tutar** olur

`ara toplam = total_cents + discount_cents`; ayrı ara toplam kolonu yok. Bütün ödeme, kapanış, masa ve ciro kodu bu sayıyı zaten "müşterinin ödeyeceği" olarak okuyor (bulgu a). Brüt yapılsaydı aşağıdaki her satır değişirdi; unutulan biri müşteriden fazla para alırdı ve **eski telefon sürümleri** yanlış tutar gösterirdi.

| Okuyan | Orada anlamı | Değişiklik |
|---|---|---|
| Kapanış, fazla tahsilat, `split-state`, `Masayı Kapat` (bulgu c; `rotalar/payments.ts:523-530`) | ödenecek | yok |
| Paket teslim tahsilatı (bulgu e), açık paket listesi (`repo/orders.ts:1874`) | ödenecek | yok |
| Masa kartı web/mobil (`repo/tables.ts:172`), telefonda Hızlı Öde (`split-state` kalanı) | ödenecek | yok |
| Kasa ve paket fişi "TUTAR" (`enqueue-bill-job.ts:180`, `enqueue-packing-job.ts:272`) | ödenecek | satır eklenir (K9) |
| Ciro, ortalama, trend, garson cirosu, açık hesap toplamı, son ve kapanan siparişler | indirim sonrası satış | K8 |
| Müşteri geçmişi (`rotalar/customers/index.ts:1041`), `order.paid` ve `order.reopened` denetimi | ödenen / ödenecek | yok |
| `toOrderResponseDto` `subtotalCents` (`rotalar/orders.ts:661`) | bugün toplamla aynı | `total + discount`; yeni `discountCents` |
| Paket oluşturmada yerel `totalCents`: denetim, soket yayını (`rotalar/orders.ts:882`, `:906`) | kalem toplamı | **net değer DB'den okunur** |
| Web kapanmış hesap penceresi ara toplamı (`ClosedOrderDetailModal.tsx:50`; ikramı da sayıyor) | kalem toplamı | `total + discount` okunur |
| Bekleyen değişiklik önizlemesi (bulgu i) | kalem toplamı | ortak saf fonksiyonla indirim düşülür |

**Tek hesap noktası:** dört kopya (bulgu b) tek `recalcOrderTotalTx`'e iner; `total_cents` ile `discount_cents`'i **aynı UPDATE'te** yazar. İptal, toplamı sıfırlarken `discount_cents`'i de sıfırlar (`repo/orders.ts:1617`, `:2060`). `shared-domain`'e aynı formülün saf hâli konur; ikisinin eşitliği testle kilitlenir.

### K4 — Kalem bazlı bölünmüş ödeme: indirim payı kalan üzerinden dağıtılır, toplam kuruşu kuruşuna tutar

Bugünkü kural (bulgu d) indirimli hesapta **son kişinin ödemesini reddeder** ve masa kapanmaz. Yeni kural, sipariş kilidi altında:

```
kalanBrüt = (total_cents + discount_cents) − Σ(aktif kalem ödemelerinin line_total_cents'i)
kalanNet  =  total_cents                    − Σ(aktif kalem ödemelerinin amount_cents'i)
pay       =  yuvarla(seçilenBrüt × kalanNet / kalanBrüt)
```

- Son kişi kalanın tamamını seçtiğinde pay tam `kalanNet` olur: **parçalar her sırada ve geri almadan sonra da tam toplar.** Kapanışta kuruş düzeltmesi yok.
- **İndirimsiz hesapta** `kalanNet = kalanBrüt` olduğundan pay liste bedelinin aynısıdır; bugünkü davranış değişmez. Dağıtılmamış (`full`) ödeme formüle girmez, onu bugünkü fazla tahsilat tavanı durdurur.
- `payment_items.line_total_cents` **liste bedeli** kalır (kısıt değişmez); indirimli olan `payments.amount_cents`'tir. Ekran kişi kartında "İndirim payı" satırı gösterir.
- Çarpım 2^53'ü aşabilir → saf fonksiyon `BigInt` kullanır. Sunucu ve web **aynı** fonksiyonu çağırır; `split-state`'e `items_remaining_gross_cents` ve `items_remaining_net_cents` eklenir.
- Ödeme satırı kalem denetiminden **önce** yazılıyor (`repo/payments.ts:297`): toplamlar yeni satırı hariç tutmalı, yoksa herkesin payı yanlış çıkar.
- 🔴 **Tekrar anahtarı:** `SplitPaymentModal.tsx:380-405` deneme imzasına tutarı da koyuyor. İndirimde pay, cevap kaybolup ekran tazelenince 1 kuruş oynayabilir → yeni anahtar → aynı kişiden **iki kez tahsilat** (adedi 1'den fazla olan üründe adet kontrolü de durdurmaz). Bu yüzden imza yalnız sipariş, kişi, tür ve kalemlerden oluşur; **tutar anahtarla birlikte dondurulur** ve tekrarda aynen gönderilir. Kesin ret (`PAYMENT_ITEMS_MISMATCH` gibi) denemeyi bitirir. *(PR-5: denemeler kişi başına ayrı tutulur, kalem sırası imzayı değiştirmez; yazılıp geri alınmış ödemenin anahtarı yeniden kullanılmaz.)*

### K5 — Ödeme alınmış hesapta indirim; %100 indirim

- **İlk kez verme ve artırma** serbest, ama yeni toplam ödenenin altına inemez (`ORDER_TOTAL_BELOW_PAID`; bu ekrana özel metin). Tam eşitse hesap açık kalır, "Masayı Kapat" ile kapanır. İndirimin tamamı henüz ödemeyenlere yarar; önceki kişinin ödemesi değişmez.
- **Azaltma ve kaldırma**, geri alınmamış ödeme varken kapalı (`ORDER_HAS_PAYMENTS`). Yoksa ilk kişi indirimli öder, indirim kalkınca farkı son kişi kendi ürününün bedelinin **üstünde** öderdi. Yol: önce ödemeyi geri al.
- **%100:** toplam 0, ödeme satırı oluşmaz, "Masayı Kapat" (yönetici/kasiyer) ile kapanır; bugün tamamı ikram hesapta olan yol. Pakette teslim ödeme yazmadan kapatır. Raporda sipariş sayılır, ciro 0.

### K6 — Uç, yetki, eşzamanlılık, denetim

- `PUT /orders/:id/discount`, gövde `{ discount: { type, value } | null, expectedTotalCents }`; `null` kaldırır. `authorize(['admin','cashier'])`, yeni eylem **`orders.discount`**.
- Tek transaction, sipariş `FOR UPDATE` (ödeme, kalem, teslim ve geri alma da bu satırı kilitliyor). Sıra: (1) kapanmış → `ORDER_ALREADY_CLOSED`; (2) istenen kural **zaten yazılı** → 200, yazma ve denetim yok; (3) `expectedTotalCents` ≠ güncel toplam → `ORDER_TOTAL_CHANGED` 409, ekran tazelenir; (4) TL ara toplamdan büyük ya da ara toplam 0 → `DISCOUNT_EXCEEDS_TOTAL`; (5) K5; (6) yaz + denetim.
- Ayrı tekrar anahtarı yok: istek "şu olsun" der, iki kez gelmesi iki indirim yapmaz. (3), kasiyer yazarken garsonun ürün eklemesini ve iki kasiyerin birbirini ezmesini yakalar.
- Kayıttan sonra `orders.statusChanged` yayılır (web zaten `orders`, `tables`, `payments`'ı tazeliyor: `OrderScreenPage.tsx:336-341`).
- **Sebep sorulmaz.** Kasiyere sınır konmaması istendi; her indirimde bir soru daha yoğun saatte akışı yavaşlatır ve çoğu "diğer" olurdu. Kim, ne zaman, ne kadar zaten kayıtlı. Serbest metin hiç eklenmez (müşteri adı yazılabilir). İstenirse liste sonradan additive kolonla gelir.
- **Denetim:** `order.discount_applied`, `order.discount_removed`. Anahtarlar: `order_id, discount_type, discount_value, discount_cents, discount_type_before, discount_value_before, discount_cents_before, total_cents`. Kişisel veri yok; yapan, kaydın kendi alanında. Kalem değişince yüzdenin yeniden hesaplanması ayrı olay yazmaz.

### K7 — Taşıma, birleştirme, geri alma, iade, paket, kilit

- **Masayı değiştirme:** serbest, indirim hesapla gider.
- **Birleştirme ve tek ürün taşıma:** iki hesaptan **birinde bile** indirim varsa kapalı (`ORDER_HAS_DISCOUNT` 409): önce indirim kaldırılır. Bu yollar garsona açık (bulgu g); serbest olsa garson, ürünü %100 indirimli masaya taşıyarak indirim yapmış olurdu ve birleştirmede hangi indirimin kalacağı sessizce değişirdi. Ödemeli hesabın birleştirilememesiyle aynı ilke (ADR-029 K3).
- **Garson indirimli hesaba ürün ekleyebilir;** yüzde yeni ürüne de uygulanır. Bilinçli: indirim hesabın tamamınadır, ürün ekleme durmamalı.
- **Geri alma (ADR-033):** hesap indirimiyle açılır, toplam değişmez; `ödemeler = toplam` bozulup yeniden kurulur.
- **İade (ADR-063):** çakışma yok, iddia doğru. İndirim yalnız açık, iade yalnız ödenmiş hesapta yapılır; iadenin sınırı gerçekten alınan paradır, indirimsiz tutar iade edilemez.
- **Paket:** teslime kadar her aşamada verilebilir; teslim ucu net tutarı tahsil eder. Teslimle yarışırsa kilit sıraya sokar: ya tahsilat yeni tutarla yazılır ya indirim `ORDER_ALREADY_CLOSED` alır. İndirim değişince paket fişi **otomatik yeniden basılır** (`trigger: 'auto'`, adet değişikliği gibi); aşama `out_for_delivery` ise ekran "Kurye yolda, yeni tutarı kuryeye bildirin" der. Paket oluşturma isteği isteğe bağlı `discount` alır (garson gönderirse 403) → ilk fiş doğru çıkar. Teslimden sonrası yalnız iade.
- **Abonelik kilidi:** uç kilitliyken kapalı, `allowWhenLocked` listesine eklenmez. ADR-053 K3.3 kilitte açık kalan hesabın "tutarı sabittir" diyor. İndirim yapılmış hesap kilitliyken de ödenip kapatılabilir.

### K8 — Raporlar

**İlke:** ciro alanlarının anlamı "iadeden önceki satış" olarak kalır (ADR-063 K8) ve artık indirim sonrasıdır. `ciro = ödemelerin toplamı` korunur. Yanına `discountCents` ve `discountCount` eklenir; aynı sorguda, aynı satırlardan okunur. İadeyle iki kez düşülmez.

| Rapor | Kaynağı | Değişiklik |
|---|---|---|
| `today-revenue`, `daily-close` (Z), `snapshot` (X), `trend-daily` | sipariş toplamı | + `discountCents, discountCount`; CSV'de iki kolon **sona** |
| `closed-orders` | sipariş | satıra `discountCents`; CSV'de kolon sona |
| `anomalies` (İptal ve Düzeltmeler) | — | yeni tür `discount`: ödenmiş siparişler, tutar, saat, **yapanın adı** (`actorName`; ekran bugün yapanı göstermiyor). `totalLossCents`'e katılmaz: kampanya kayıp ya da hata değildir. Toplamı `today-revenue` ile eşittir |
| `average-bill`, `user-performance`, `recent-orders`, `open-orders-total` | sipariş toplamı | yok; kendiliğinden net |
| `payment-distribution`, `trend-payment-mix`, `hourly-revenue` | ödeme | yok; kendiliğinden net |
| `top-selling`, `category-sales`, `trend-product-mix`, Z'deki ilk 5 kategori | **kalem** | hesap değişmez; ekranda "İndirimler düşülmeden". İndirimi ürünlere bölmek kuruş artığı üretir ve "bu ürün kaça satıldı" sorusunu bozar; bu toplamlar ciroya zaten eşitlenmiyor (`trend-product-mix.ts:34-37`) |
| `order-count`, `tips` | — | yok |

**Geçmiş günler değişmez:** eski siparişlerde `discount_cents = 0`; kapanmış hesaba indirim verilemez. Eski günün CSV'sine yalnız sıfır dolu kolon eklenir, rakam oynamaz.

### K9 — Fiş ve ekranlar

- **Kasa ve paket fişi:** indirim varsa TUTAR'ın üstünde `Ara Toplam` ve `İndirim (%10)` / `İndirim` satırı. İndirim yoksa çizim kaydı **birebir bugünkü**; altın testler değişmez. Yapanın adı müşteri fişine basılmaz. Mutfak fişinde ve mutfak ekranında değişiklik yok (fiyat göstermiyorlar).
- *(Amendment 1 değiştirdi: indirim Kaydet'i bekler, ödeme penceresindeki giriş kalktı.)* **Web:** tek `DiscountDialog` (yüzde/TL, eski ve yeni toplam önizlemesi, "İndirimi Kaldır"); girişi sipariş ekranının toplam alanında ve Detaylı Ödeme penceresinde. Kaydedilmemiş değişiklik varken kapalı (ödeme kapısıyla aynı, ADR-013 Amd4 K7). Garson düğmeyi görmez, indirimi görür. %100'de onay cümlesi: "Hesap ücretsiz kapanacak."
- **Telefon: yalnız gösterir, indirim yaptırmaz.** Kaydedilmiş toplam eski sürümde de doğrudur; kaydedilmemiş değişiklik önizlemesi (bulgu i) düzeltilir. Yeni alanlar varsayılan 0 ile okunur.

### Amendment 1 (2026-12-26, ürün sahibi, ilk canlı kullanım) — indirim "Kaydet" ile yazılır

Ürün sahibi: "indirim tuşuna bastığımız gibi indirim yapılmasın, kaydet butonu olması gerekiyor."

- **Bekleyen indirim:** pencere artık sunucuya yazmaz; indirim (ya da kaldırılması) adisyonda "Kaydedilmedi" olarak bekler, toplam önizlenir, **Kaydet** yazar, "Geri Al" vazgeçirir. Ürün düzenlemesiyle aynı düzen (ADR-013 Amd4): beklerken ödeme, yazdırma, taşıma ve birleştirme kapalı, ekrandan çıkarken sorulur.
- **Sıra:** indirim ürün değişikliklerinden **önce** gider (`expectedTotalCents` = ekrandaki kayıtlı toplam); yüzde yeni ürüne sunucuda uygulanır (K2). Başarısızsa ürünler gönderilmez. İstisna: pakette yalnız fiş bastırmayan düzenleme varsa indirim en son gider, yoksa fiş eski fiyatı basardı.
- **Tek fiş:** `PUT` gövdesi isteğe bağlı `printPacking` alır (kalem uçlarındaki gibi); arkasından fiş basan istek gelecekse `false`.
- **Kaydedilmemiş ürün varken** pencere yine kapalıdır (K9); bekleyen indirimin üstüne ürün eklenebilir.
- **Ödeme penceresinde düğme yok** (K9'daki ikinci giriş kalktı), indirim yalnız gösterilir: oradaki "Kaydet" ödemeyi yazar, iki "Kaydet" yan yana yanlış tahsilat demektir.
- Sunucu kuralları (K5, K6) değişmez. Kaybolan cevapta hesap yeniden okununca indirim zaten yazılıysa bekleyen kendiliğinden düşer.

### Hata kodları

Yeni (409): `DISCOUNT_EXCEEDS_TOTAL` · `ORDER_TOTAL_CHANGED` · `ORDER_HAS_DISCOUNT` (web ve mobilde birleştirme/taşıma metni; iki rotanın kod listesi elle eşleniyor, eklenmezse genel hataya düşer). Yeniden kullanılan: `ORDER_TOTAL_BELOW_PAID`, `ORDER_HAS_PAYMENTS`, `ORDER_ALREADY_CLOSED`.

### Reddedilen alternatifler

- **A — Ayrı `order_discounts` tablosu:** hesap başına tek indirim var, geçmişi denetim kaydı tutuyor; toplam iki tabloya bağlanırdı. Aynı hesapta iki indirim (platform + restoran) gerekirse o entegrasyonun ADR'si ekler, kolonlar engel olmaz.
- **B — Yüzdeyi verildiği anda kuruşa dondurmak:** sonradan eklenen ürün indirimsiz kalır, silinen ürünün indirimi hesapta kalır; fişteki yüzde yanlış olur.
- **C — `total_cents` brüt + ayrı net kolon:** K3. Ödeme alan her yer ve eski telefonlar değişmek zorunda kalır.
- **D — İndirimi eksi fiyatlı kalem yapmak:** `unit_price_cents >= 0` kısıtı kalkar; mutfak, ürün raporu ve bölünmüş ödeme sahte ürün görür.
- **E — İndirimi kalemlere dağıtıp `unit_price_cents`'i düşürmek:** satılan fiyatın kaydı kaybolur, her değişiklikte bütün satırlar yeniden yazılır, ödenmiş kalemin fiyatı değişemez.
- **F — Kalem bazlı ödemeyi indirimli hesapta kapatmak:** en basit yol; ama "ayrı ayrı ödeyelim" ile indirim aynı masada olağan bir durum.
- **G — Tetikleyiciyle hesaplamak:** toplamın bugünkü sahibi uygulama; ikinci otorite doğardı.

### Uygulama PR'ları (düğme en son)

1. **PR-1 Şema + saf fonksiyonlar:** mig 086, `generated.ts`, `ops-readonly.ts`, indirim ve pay hesabı.
2. **PR-2 Toplam:** `recalcOrderTotalTx`, K4 sunucu tarafı, K7 korumaları, `split-state` ve sipariş yanıtı alanları. Uç yok → canlıda davranış aynı. Bazı uçlar ham `orders` satırı döndürüyor: `discount_by_name` garsona gitmesin diye yanıtlar bu alanı yönetici ve kasiyer dışında çıkarır (PR-1 incelemesi).
3. **PR-3 Fişler** · 4. **PR-4 Raporlar** (web satırlarıyla; ADR-015 Amd16).
5. **PR-5 Web gösterimi:** toplam alanı, önizleme, kapanmış hesap, bölünmüş ödeme ve K4'teki deneme anahtarı.
6. **PR-6 Telefon gösterimi + OTA** (OTA onayla). Düğme, OTA indikten sonra açılır.
7. **PR-7 Uç:** `PUT`, paket oluşturmada `discount`, denetim olayları, izin · 8. **PR-8 Web düğmesi ve penceresi.**

### Testler

- **Yarış:** aynı anda indirim + tam ödeme; indirim + ürün ekleme; indirim + paket teslimi; iki kasiyer. Her sonuçta `total + discount = kalem toplamı` ve ödenen ≤ toplam. **Negatif kontrol:** `FOR UPDATE` çıkarılınca kırmızı.
- **Eşitlik:** SQL ile saf fonksiyon rastgele sepetlerde aynı kuruşu verir; toplamı yazan **her** yoldan sonra eşitlik tutar. Negatif kontrol: bir yola eski SQL geri konunca kırmızı.
- **Bölünmüş ödeme:** 3 × 33,33 ₺ ve %10; rastgele sıra ve kişi sayısında toplam tam; ortadaki ödeme geri alınıp yeniden alınınca tam; kısmi `full` ödeme sonrası; ödemeden sonra ilk indirim; indirimsiz hesapta tutarlar bugünküyle aynı. Negatif kontrol: pay liste bedelinden alınınca son ödeme `PAYMENT_EXCEEDS_TOTAL` vermeli.
- **Kayıp cevap (web):** ilk istek yazıldı, cevap gelmedi, ekran tazelendi, pay 1 kuruş oynadı → aynı anahtar ve aynı tutar gider, tek ödeme satırı.
- **Kural:** ekleme, iptal, ikram, ikramdan vazgeçme, fiyat; TL indirim ara toplamı aşınca ve geri gelince; %100 masa ve paket; ödeme varken azaltma ve kaldırma ret; birleştirme ve taşıma **iki yönde** ret; masa değiştirme serbest.
- **Yetki:** garson ve mutfak 403 (uç ve paket oluşturma); kilitli abonelik 403; başka işletme 404; aynı istek iki kez → tek denetim kaydı; kullanıcı silinince ad kalır.
- **Rapor:** indirimsiz günün JSON rakamları önce/sonra aynı; `today-revenue = payment-distribution = trend-daily`; `anomalies` indirim toplamı = `today-revenue.discountCents`; indirim + kısmi iadede net doğru.
- **Fiş:** indirimsiz altın çizim birebir; indirimlide ara toplam − indirim = TUTAR.
- **Bekçiler:** `rbac-parity`, `route-auth-coverage`, `subscription-gate`, `audit-coverage`; izinli anahtar, web ve mobil çeviri.

### Geri alma

- Migration **additive**, down yazılmaz (ADR-049 K3); kolonlar kalır. Yalnız özelliği kapatmak için **PR-8 geri alınır**, verilmiş indirimler doğru işlemeye devam eder. İlk tercih budur.
- 🔴 **PR-2'den öncesine dönüş para etkiler:** eski kod indirimi bilmez; açık hesaba ürün eklenince toplam **indirimsiz** yazılır, `discount_cents` eski hâliyle kalır, bölünmüş ödemenin son kişisi reddedilir. Dönmeden önce açık indirimli hesaplar kapatılır ya da indirimleri kaldırılır: `SELECT id, order_no FROM orders WHERE discount_type IS NOT NULL AND status NOT IN ('paid','cancelled','void','merged')` → 0 satır. İleri dönünce `total + discount ≠ kalem toplamı` olan açık hesap taranır.
- `ops_readonly` alarmı 085'teki gibi beklenir (yalnız alarm). Üçü de `deploy.md` §11'e yazılır.

### Riskler ve sonuçlar

- (+) İndirim kasa, fiş, rapor ve denetimde aynı rakamla görünür; platform kampanyası TL indirim olarak taşınabilir.
- (−) **Kasiyer sınırsız indirim yapabilir** (ürün sahibi kararı); denge, yapanın adını gösteren liste ve denetim kaydıdır.
- (−) Bölünmüş ödemede indirimsiz hesaplar da yeni koddan geçer → "bugünküyle aynı" testi zorunlu.
- (−) Kalem ödemesinden sonra ürün iptal edilirse yüzde yuvarlaması 1 kuruş fark bırakabilir; eksikse "Öde" ile alınır, fazlaysa iptal reddedilir ve önce ödeme geri alınır. Tam liralık fiyatlarda oluşmaz.
- (−) Yayın anında açık kalmış eski web sekmesi indirimli hesapta kalem ödemesini `PAYMENT_ITEMS_MISMATCH` ile reddedilmiş görür; yanlış para alınmaz, sayfa yenilenir.
- *Doğrulanmamış:* müşteri fişindeki indirim satırının mali belge açısından bir şartı olup olmadığı (muhasebeciye sorulur).

### Zorunlu incelemeler

PR-1 `db-migration-guard` · PR-2 `security-reviewer` + `qa-engineer` · PR-3 ve PR-4 `qa-engineer` + `turkish-ux-reviewer` (PR-4 ayrıca `hci-reviewer`) · PR-5 `security-reviewer` (çift tahsilat) + `hci-reviewer` + `turkish-ux-reviewer` · PR-6 `hci-reviewer` + `turkish-ux-reviewer` · PR-7 `security-reviewer` + `qa-engineer` · PR-8 `hci-reviewer` + `turkish-ux-reviewer`.

### Ürün sahibine sorulanlar (cevaplandı, 2026-12-25)

1. Garson indirim yapamazken ürün fiyatını düşürebilsin mi? → **Kalsın** (ADR-013 Amd3 K3–K4 değişmez).
2. İndirimli hesap birleştirilmek ya da ürünü taşınmak istenirse? → **Önce indirim kaldırılsın** (K7).

### Kardeş artefakt checklist

- [x] `decisions.md` satırı · PUSULA "İndirim" · charter satır 51 ve 88 · `glossary.md` "İndirim"
- [x] ADR-013 Amd3 K5, ADR-014, ADR-029, ADR-035 ileri notları (PR-2)
- [x] `shared-domain/payment.ts` "GROSS" yorumu (PR-2) · `deploy.md` §11 (PR-2)
- [x] ADR-015 **Amd16** (PR-4)
- [x] `ORDER_HAS_DISCOUNT` metni (birleştirme ve ürün taşıma): web PR-5, telefon PR-6. PR-2 yalnız sunucu kodunu ekledi
- [x] Paket oluşturmada denetim ve soket tutarı DB'den okunur (`rotalar/orders.ts`, K3 tablosu): PR-7
- [x] Web metinleri: `DISCOUNT_EXCEEDS_TOTAL`, `ORDER_TOTAL_CHANGED` ve indirim penceresine özel `ORDER_TOTAL_BELOW_PAID`, `ORDER_HAS_PAYMENTS`: PR-8
- [x] *(PR-8'de gerekmedi: ekran indirimi yalnız kayıtlı siparişe verir, oluşturma isteğinde göndermez. Oluşturmada gönderen bir ekran eklenirse şart geçerlidir.)* Paket kaydetme denemesi **indirimi de** tekrar anahtarıyla birlikte dondurur: cevap kaybolup kasiyer indirimi değiştirirse aynı anahtar ilk siparişi döndürür ve yeni indirim sessizce düşer (PR-7 güvenlik incelemesi): PR-8
