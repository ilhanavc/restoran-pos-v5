## ADR-039 — Mobil (Garson) Uygulamasında Paket Sipariş Oluşturma — Faz 1: Oluşturma

- **Durum**: **Accepted** (2026-08-21, İlhan onayı). **S1 — garsonun müşteri verisine erişimi — bir KVKK kararıdır; ürün sahibine iki kez sorulmuş ve iki kez teyit edilmiştir** (aşağıda birebir alıntı). S2/S3/S4 architect önerisiyle onaylandı. Tüm kararlar bağlayıcıdır.
- **Tarih**: 2026-08-21
- **İlişki**: **ADR-017** (paket sipariş akışı — `takeaway_stage`, `planned_payment_type`, DB CHECK'leri) · **ADR-018** (OrderPage birleşmesi) · **ADR-025** (mobil kickoff, cloud client, K4 garson ABAC) · **ADR-026** + Amd1–Amd5 (mobil UI kuralları, resync, satır detayı, tema, alt navigasyon) · **ADR-027** (mobil operasyonel terminal genişlemesi — **"müşteri-ata KAPALI"** kuralı) · **ADR-031 Amd2** (OTA / EAS Update) · **ADR-031 Amd4** (mağaza dağıtımı — App Store + Play) · **ADR-016** (müşteri domain'i, Caller ID) · **ADR-032 Amd3** (paket fiş akışı) · **ADR-013 Amd1** (idempotency) / **Amd4** (stage→commit) / **Amd5** (fiyat override) · **ADR-034** (RBAC tek mekanizma) · **ADR-038** (müşteri sipariş geçmişi — bu ADR'nin S1=(c) kararı ADR-038 K5'in RBAC'ını da `waiter`'a açar). Dersler: [[feedback_mobile_expo_go_devloop]] · [[feedback_rn_modal_layout_traps]] · [[feedback_eas_update_channel_branch]] · [[feedback_check_recorded_risks_before_feature]] · [[feedback_mutation_response_shape_mismatch]].

---

### Bağlam

**Ürün sahibi talebi (birebir, 2026-08-21):** *"mobil cihazlara paket sipariş oluşturma özelliği."*

**Bugünkü durum — kod-doğrulanmış (bu bir varsayım değil, kaynak alıntısıdır):**

| Tespit | Kanıt |
|---|---|
| Mobilde paket sipariş oluşturma **yoktur ve bu bilinçliydi** | `apps/mobile/src/screens/OrderScreen.tsx:346` — kod yorumu birebir: *"mobilde takeaway oluşturma akışı YOKTUR (K11 asimetrisi burada yapısal olarak imkânsız)"* |
| Mobil `takeaway`'i yalnız **okur** | `KitchenScreen.tsx:81-84` (KDS'te "Paket" rozeti) · `api/orders.ts:108` (`orderType` union) · `api/schemas.ts:277` (`z.enum(['dine_in','takeaway'])`) — hepsi okuma tarafı |
| Mobilde **müşteri API'si hiç yok** | `apps/mobile/src/api/` = `client, errors, http, orders, payments, queryClient, schemas, tables, uuid` — **`customers.ts` YOK** |
| Backend `POST /orders` takeaway dalı garsona **açık** | `apps/api/src/routes/orders.ts:527` → `authorize(['admin','cashier','waiter'])` |
| Ama **tüm** `/customers` uçları garsona **kapalı** | `apps/api/src/routes/customers/index.ts` — 18 rotanın hiçbirinde `waiter` yok (admin/cashier) |
| Takeaway **müşterisiz oluşturulamaz** (DB seviyesinde) | ADR-017 Migration 028: `orders_takeaway_customer_required` CHECK + `takeaway_stage`/`planned_payment_type` NOT NULL CHECK'i |
| ADR-027 mobilde **"müşteri-ata KAPALI"** demişti | charter `:79` amendment satırı + ADR-027 |
| Mobil alt navigasyon 4 sekme | `MainTabs.tsx`: Tables · Sales · Kitchen · Settings |
| **Mutfak sekmesi TÜM rollere açık** (rol gate'i YOK) | `MainTabs.tsx:167-175` — `Sales` sekmesi `canSeeRevenue ?` ile koşullu render edilir (`:156`), **`Kitchen` koşulsuzdur**. Yani `kitchen` rolü dahil herkes görür |
| **Mutfak ekranı bilinçli olarak SALT-OKUNUR** | `KitchenScreen.tsx:31-34` JSDoc birebir: *"Aksiyon YOKTUR: durum butonu, dokunma, kaydırma aksiyonu render edilmez."* (ADR-026 Amd5 K7) |
| Mutfak ekranı **paket siparişi zaten gösteriyor** | `KitchenScreen.tsx:81` `isTakeaway` · `:98` `bag-handle-outline` ikonu · `:113-117` **müşteri adı** — paket dünyası görsel olarak bu ekranda yaşıyor |

**Buradan çıkan iki kritik mimari gerçek:**

1. **Paket sipariş = müşteri zorunlu (DB CHECK).** Garsonun müşteri verisine erişimi bugüne kadar **her katmanda kapalıydı** (RBAC + ADR-027 politikası + mobilde API'nin hiç olmaması). Yani bu talep, göründüğü gibi "web ekranını mobile taşımak" **değildir**; **garson telefonuna müşteri kişisel verisi (ad, telefon, adres) yüzeyi açmaktır.** Bu, KVKK kapsamında bir karardır ve önceliklerimizde **1. sırada** olan başlığa dokunur — bu yüzden ürün sahibine ayrı bir çatal (S1) olarak soruldu ve **iki kez teyit alındıktan sonra** ADR Accepted'a geçti.
2. **Yerleşim, ADR-026 Amd5 K7'nin açık bir kuralını geri alır.** Mutfak ekranı "aksiyon yok" ilkesiyle tasarlandı; oraya bir oluşturma aksiyonu koymak o ilkeyi **kısmen** iptal eder ve sekmenin **rol gate'i olmadığı** için `kitchen` rolüne de görünme riski taşır (K5.0 / K10).

**⭐ Ürün sahibi yerleşim kararı (2026-08-21, birebir):** *"paket sipariş işlevini mobilde mutfak sekmesinde yapacağız."* → Ayrı "Paket" sekmesi/ekranı **YOK**; giriş noktası **mevcut Mutfak sekmesidir**. Bu karar bağlayıcıdır ve K5.0'da mimari sonuçlarıyla birlikte işlenmiştir. Architect'in ilk taslağındaki "TablesScreen üstünde Paket butonu" önerisi bu kararla **düşmüştür**.

**Kapsam kilidi beyanı.** *"v3'te var mıydı?"* → **HAYIR** — v3'ün mobil uygulaması yoktu; paket sipariş v3'te kasa PC'sinden alınırdı. *"v5.0 MVP listesinde mi?"* → **HAYIR** — charter `:79` mobili "garson + kısmi operasyonel terminal" olarak tanımlar ve **müşteri-ata'yı açıkça KAPALI** sayar. Dolayısıyla bu, hem kapsam hem **politika** büyümesidir: ADR-027'nin bir kuralının **kısmi reversal**'ıdır. Sessiz değildir; bu ADR o değişikliğin kaydıdır.

---

### ⭐ Ürün sahibi kararları (2026-08-21) — BAĞLAYICI

| # | Çatal | KARAR | Etki |
|---|---|---|---|
| **S1** ⚠️ | Garson, telefonundan **müşteri verisine** erişebilecek mi? | **(c) TAM ERİŞİM — kasiyerle aynı.** Architect'in önerdiği (b) dar-erişim **reddedildi** | K2 (kasiyer-paritesi RBAC) · K3 (ayrı "garson kipi" YOK) · K4 · Sonuçlar |
| **S2** | Garson teslimat **aşamasını** da yönetsin mi? | **(a) Faz 1'de YOK** — yalnız oluşturma; aşamalar web'de kalır | K6 |
| **S3** | Yayın kanalı | **(a) Mağaza onayından SONRA, OTA (EAS Update)** | K9 |
| **S4** | Adres/teslimat | **(a) Yalnız mevcut adreslerden seçim + teslimat notu** | K12.4 |

**S1 — ürün sahibinin birebir teyidi (iki kez soruldu, iki kez onaylandı):**

> *"garson mobil uygulamasından kasiyerle AYNI müşteri erişimine sahip olacak, tüm müşteri listesini gezebilecek, tam telefon/adres/not görebilecek, ADR-038'in sipariş geçmişi ekranına da erişebilecek. Evet, tam erişim aynen istediğim gibi."*

**Architect'in aksi yöndeki önerisi ve neden kayda geçiyor.** Architect **(b) dar erişimi** önermişti: 4-karakter minimum sorgu, maksimum 10 sonuç, **maskeli** telefon, liste gezinme yok. Gerekçe, 1469 kayıtlık müşteri tabanının (S82 içe aktarımı) tam iletişim bilgisiyle birlikte personel cep telefonuna taşınmasının KVKK açısından savunulmasının zor olmasıydı. Ürün sahibi bu riski **açıkça ve tekrarlı biçimde kabul etti**; işletme gerçeği (aynı kişi hem garson hem paket siparişi alıyor, dar arama yoğun saatte iş akışını kesiyor) tercihi belirledi. **Karar ürün sahibinindir; bu paragraf, 6 ay sonra "bu neden böyle?" diye soran kişinin hem kararı hem reddedilen alternatifi görmesi içindir.** Risk "bilinmiyordu" denemez — biliniyordu, tartıldı, kabul edildi.

---

### Kararlar (K1–K12) — S1=(c), S2=(a), S3=(a), S4=(a) temelinde

#### K1 — Sunucu sözleşmesi **DEĞİŞMEZ**: mobil, web'in kullandığı **aynı** `POST /orders` (`type: 'takeaway'`) ucunu çağırır.

- Yeni "mobil için" sipariş ucu **yazılmaz**. `CreateTakeawayOrderInput` (`shared-types/src/order.ts:402+`) tek kontrattır; `customerId` zorunlu, `customerAddressId`/`deliveryNote` opsiyonel, `plannedPaymentType` zorunlu.
- Sipariş sonrası mutfak + paket fişi **sunucu tarafında zaten** kuyruğa girer (ADR-032 Amd3) → **print-agent, MSI, exe, `payload` şekli HİÇ değişmez**; cutover yok ([[feedback_print_agent_new_transport_cutover_deploy]] tuzağı bu işte **yok**).
- **Idempotency zorunlu:** ADR-013 Amd1 kontratı — key ilk denemede üretilir, retry aynı key'i taşır (`OrderScreen.tsx:366-368` deseni birebir uygulanır). Mobil ağı kararsızdır; **bu madde pazarlığa açık değildir**, aksi halde çift sipariş = çift fiş = çift para.
- **Yanıt şekli tuzağı:** takeaway `POST /orders` **düz** DTO döner, dine_in `{data:{order,items}}` döner ([[feedback_api_response_shape_inconsistency]]). Mobil parser bunu **doğru** okumalı; yanlış cast yalnız canlı cihazda patlar ([[feedback_mutation_response_shape_mismatch]]).

#### K2 — RBAC: **`waiter` := `cashier` paritesi.** Bugün `['admin','cashier']` olan **her** müşteri ucuna `'waiter'` eklenir; `['admin']`-only uçlar **admin-only kalır**.

**K2.1 — Kuralın tek cümlesi.** *"Garson, müşteri alanında kasiyerin yapabildiği her şeyi yapabilir; kasiyerin yapamadığı hiçbir şeyi yapamaz."* Bu, S1=(c)'nin (*"kasiyerle AYNI müşteri erişimine sahip olacak"*) **birebir** teknik karşılığıdır. Keyfî bir architect sınırı değildir — ürün sahibinin cümlesinin kendisi bu çizgiyi çizer.

**K2.2 — Garsona AÇILAN uçlar (bugün `admin+cashier` olanların TAMAMI; kod-doğrulanmış envanter).**

| Uç | Bugünkü yetki | Yeni yetki |
|---|---|---|
| `GET /customers/search` (`:180`) | admin, cashier | **+ waiter** |
| `GET /customers` (sayfalı liste, `:206`) | admin, cashier | **+ waiter** |
| `GET /customers/ids` (`:579`) | admin, cashier | **+ waiter** |
| `POST /customers` (yeni müşteri, `:633`) | admin, cashier | **+ waiter** |
| `GET /customers/:id` (detay, `:699`) | admin, cashier | **+ waiter** |
| `PATCH /customers/:id` (`:723`) | admin, cashier | **+ waiter** |
| `POST /customers/:id/phones` (`:839`) | admin, cashier | **+ waiter** |
| `DELETE /customers/:id/phones/:phoneId` (`:879`) | admin, cashier | **+ waiter** |
| `POST /customers/:id/addresses` (`:903`) | admin, cashier | **+ waiter** |
| `PATCH /customers/:id/addresses/:addressId` (`:944`) | admin, cashier | **+ waiter** |
| `DELETE /customers/:id/addresses/:addressId` (`:1002`) | admin, cashier | **+ waiter** |
| **`GET /customers/:id/orders`** (ADR-038, yeni) | admin, cashier | **+ waiter** |

**K2.3 — `admin`-only KALAN uçlar (garsona AÇILMAZ — bilinçli sınır).**

| Uç | Bugünkü yetki | Karar |
|---|---|---|
| `POST /customers/import/preview` (`:240`) | **admin** | **admin kalır** |
| `POST /customers/import/commit` (`:343`) | **admin** | **admin kalır** |
| `GET /customers/export` (`:468`) | **admin** | **admin kalır** |
| `DELETE /customers/bulk` (`:599`) | **admin** | **admin kalır** |
| `PATCH /customers/:id/blacklist` (`:774`) | **admin** | **admin kalır** |

**K2.4 — Bu sınır bir kapsam daraltması DEĞİL, "kasiyerle aynı"nın doğal sonucudur.** Yukarıdaki beş uç **kasiyere de kapalıdır**. "Garson = kasiyer" kuralı uygulandığında bunlar kendiliğinden dışarıda kalır; garsona özel bir istisna yazılmıyor. Yine de gerekçe açıkça kayda geçer, çünkü bunlar **farklı bir risk kategorisidir**:
- **`export` / `import` / `bulk delete` — toplu veri hareketidir.** Tek istekte 1469 müşterinin tam iletişim bilgisi CSV olarak cihaza iner (export) veya toplu silinir (bulk). "Operasyonel CRUD" ile "veri tabanının tamamını dışarı çıkarma" aynı şey değildir; S1'in gerekçesi (sipariş alırken müşteriyi bulmak) bunları **kapsamaz**.
- **`blacklist` — bir yaptırım kararıdır.** Müşteriyi kara listeye almak işletme politikasıdır, sipariş alma işi değildir. Bugün kasiyer bile yapamıyor.

> **Sessiz genişletme yasağı:** implementer bu beş ucun `authorize` listesine **dokunmaz**. Gerekirse ayrı bir amendment ile açılır.

**K2.5 — ADR-034 uyumu.** Genişleme, **tek mekanizma** olan `authorize` üzerinden yapılır; yeni bir izin sistemi, permission matrisi veya rol-türevi icat edilmez. Değişiklik, 12 rotanın `authorize` dizisine bir string eklemekten ibarettir — denetlenmesi kolay, grep'lenebilir bir diff.

#### K3 — Ayrı "garson kipi" **YOKTUR**: aynı uç, aynı projeksiyon, aynı sayfalama.

**K3.1 — Karar.** Müşteri uçları **role göre farklı yanıt üretmez**. Garson, kasiyerin gördüğü alanların **tamamını** görür: tam telefon numarası, açık adres metni, müşteri notları, `totalOrders`, sipariş geçmişi. Sayfalama, arama ve `limit` kuralları **bugünkü hâliyle** geçerlidir; garson için minimum sorgu uzunluğu, sonuç tavanı veya telefon maskeleme **uygulanmaz**.

**K3.2 — Gerekçe.** İlk taslaktaki rol-koşullu projeksiyon (`if role === 'waiter'` → dar alan kümesi) S1=(c) ile birlikte hem **gereksiz** hem **zararlı** hâle gelirdi:
- **Gereksiz:** ürün sahibi tam erişim istedi; dar projeksiyon kararı fiilen uygulamamak olurdu.
- **Zararlı:** rol-koşullu projeksiyon, aynı uçtan **iki farklı yanıt şekli** çıkması demektir. Bu, bu kod tabanında zaten acı çekilmiş bir arıza sınıfıdır ([[feedback_api_response_shape_inconsistency]], [[feedback_mutation_response_shape_mismatch]]) ve istemci tarafında tip güvencesini fiilen ortadan kaldırır. **Tek uç = tek sözleşme** ilkesi korunur.

**K3.3 — Sonuç: sunucu tarafı iş yükü minimumdur.** Projeksiyon kodu, DTO'lar, zod şemaları ve `shared-types` **hiç değişmez**. Değişen tek şey `authorize` dizileridir (K2.5). Bu, ADR'nin risk profilini beklenenden **dar** tutar: yeni veri yolu yazılmadı, mevcut yolun kapısı genişletildi.

#### K4 — Kötüye kullanım koruması: müşteri arama/listeleme **rate-limit'li KALIR** (ve önemi arttı).

- **Karar: rate limit uygulanır** — `GET /customers/search` ve `GET /customers` için kullanıcı başına makul bir dakikalık tavan. Mevcut limiter altyapısı yeniden kullanılır; **ikinci bir limiter yazılmaz**.
- **Gerekçe (KVKK'dan bağımsız savunulabilir):** rate limit burada bir *yetki* aracı değil, **kötüye kullanım ve otomasyon** korumasıdır. Meşru kullanımda kimse dakikada onlarca müşteri araması yapmaz; yapan bir şey, bir kişi değil bir betiktir. S1=(c) ile birlikte bu koruma **daha da gereklidir**: artık yetkili kullanıcı sayısı arttı ve dönen veri tam iletişim bilgisidir; ele geçirilmiş tek bir garson oturumu, sınırsız uçla tüm tabanı sayfa sayfa çekebilir. Rate limit bunu **yavaşlatır ve görünür kılar** (429'lar log'da anomalidir).
- **S1=(c) rate limit'i geçersiz kılmaz:** ürün sahibi *kimin erişebileceğine* karar verdi, *sistemin kötüye kullanıma açık bırakılmasına* değil. Bu ikisi ayrı başlıklardır.
- Tavan aşılırsa ADR-006 zarfıyla **429**. Test fixture'larında limiter bypass'ı gerekir ([[feedback_api_integration_test_fixtures]]).
- **Tavan kasiyer/garson için AYNIdır** (rol-koşullu limit yok) — K3.1'in tutarlı devamı.

#### K5.0 — Giriş noktası: **Mutfak sekmesi** (ürün sahibi kararı). Liste salt-okunur KALIR; aksiyon **ekran seviyesinde** durur.

**K5.0.1 — Karar.** Paket sipariş oluşturma, `KitchenScreen` üzerinde **tek bir kalıcı birincil aksiyon** (FAB — sağ altta, yüzen buton) ile başlar: `t('takeaway.createFab')` — "Paket Sipariş". Yeni sekme **açılmaz** (alt nav 4'te kalır), yeni ekran dosyası ayrı bir sekme olarak **kaydedilmez**; akış bu sekmenin **stack'i** içinde açılır (FAB → paket akışı → tamamlanınca Mutfak listesine dön).

**K5.0.2 — Yerleşimin isabeti (neden bu, kullanıcının içgüdüsü doğru).** Mutfak ekranı bugün zaten **paket siparişlerin yaşadığı yerdir**: `bag-handle-outline` ikonu (`KitchenScreen.tsx:98`), müşteri adı satırı (`:113`), "Paket" başlığı (`:84`). Garson için "paket dünyası" görsel olarak burasıdır; yeni siparişi de buradan açmak **mekânsal olarak tutarlıdır**. `TablesScreen` ise masa-merkezlidir; oraya masasız bir sipariş türü koymak modeli bulanıklaştırırdı.

**K5.0.3 — ADR-026 Amd5 K7 ile ilişki: kural KISMEN geri alınır, ama dar biçimde.** Amd5 K7 birebir *"Aksiyon YOKTUR: durum butonu, dokunma, kaydırma aksiyonu render edilmez"* der (`KitchenScreen.tsx:31-34`). Bu ADR o kuralı **yalnız ekran seviyesinde** deler ve **kart seviyesinde aynen korur**:

| Yüzey | Amd5 K7 sonrası | Bu ADR sonrası |
|---|---|---|
| **Kartlar** (sipariş satırları) | dokunulamaz, aksiyonsuz | **DEĞİŞMEZ** — dokunma/kaydırma/durum butonu hâlâ **yok** |
| **Kalem durumu yazma ucu** (`PATCH /orders/:o/items/:i/status`) | çağrılmaz | **DEĞİŞMEZ** — hâlâ çağrılmaz |
| **Ekran** | aksiyonsuz kuyruk | **tek FAB** (yeni paket siparişi) |

Gerekçe: Amd5 K7'nin koruduğu değer *"aşçı KDS durumu güncellemiyor, garson yanlışlıkla kalem durumu değiştirmesin"* idi. FAB o değere **dokunmaz** — mevcut siparişlerin durumunu değiştirmez, **yeni** bir sipariş yaratır. Ayrım kayda geçer ki gelecekte "Mutfak ekranı aksiyon alabiliyormuş" diye kart-içi aksiyonlar sızmasın.

**K5.0.4 — FAB, listenin okunmasını engellemez.** Kuyruk yoğunken FAB en alttaki kartın üstüne biner. Liste alt dolgusu (`contentContainerStyle` bottom padding) FAB yüksekliği kadar artırılır; FAB **kartların üstünü kapatmaz**. Hedef ≥ `minTouchTarget` (52pt, ADR-026). Alt güvenli alan + tab bar yüksekliği hesaba katılır (Amd5 K10'daki `edges`'ten `'bottom'` çıkarma tuzağı burada da geçerlidir).

**K5.0.5 — Boş kuyrukta da FAB durur.** Mutfakta sipariş yokken ekran boş-durum gösterir; FAB **yine görünür**. "Sipariş yokken paket açamıyorum" arızası doğmaz.

#### K5 — Akış: **web akışının aynısı DEĞİL, mobil-doğru bir sıralama.**

Web `OrderScreenPage` tek ekranda (sol ürün grid + sağ adisyon) çalışır; telefonda bu yerleşim yoktur. FAB'a basıldıktan sonraki akış **adım adım**:

1. **Giriş:** Mutfak sekmesindeki FAB (K5.0).
2. **Müşteri adımı (ÖNCE):** arama alanı (web ile **aynı** kurallar — minimum karakter kısıtı yok, K3.1) → sonuç listesi → seç · veya **"Yeni müşteri"** (ad + telefon). Web'de müşteri sipariş sonunda da atanabiliyor; **mobilde müşteri ÖNCE seçilir**. Gerekçe: DB CHECK müşterisiz takeaway'e izin vermez; kullanıcıyı sepeti doldurduktan sonra duvara toslatmak yerine kapıda sormak doğrudur.
3. **Ürün adımı:** **mevcut** `OrderScreen` bileşenleri (`CategoryGrid`, `ProductCard`, `QtyStepper`, `LineDetailSheet`, `AdisyonSheet`) **yeniden kullanılır**. İkinci bir sipariş ekranı yazmak yasaktır — porsiyon/özellik/not (ADR-026 Amd3) ve fiyat override (ADR-013 Amd5 K11) davranışlarının **iki kopyada** ayrışması, bu projede zaten yaşanmış bir arıza sınıfıdır.
4. **Ödeme tipi adımı:** Nakit / Kart (`plannedPaymentType`) — ADR-017 kontratı. Bu bir **planlama**dır, tahsilat değil.
5. **Kaydet:** tek `POST /orders`. Başarı → **Mutfak listesine dön** ve liste **tazelenir** (yeni sipariş "en yeni üstte" kuralıyla ilk sırada belirir — Amd5 K7 revizyonu). Bu, K6'daki "mobilde paket siparişi yönetilmez" asimetrisinin **en iyi telafisidir**: garson kaydettiği siparişi anında listede görür, "kayboldu mu?" sorusu doğmaz. Fişler sunucudan otomatik basılır (K1).

**K5.1 — RN Modal tuzağı:** akıştaki onay/hata geri bildirimi modal **içinde** toast ile verilemez — görünmez ([[feedback_rn_modal_layout_traps]]). Satır-içi mesaj kullanılır.

**K5.2 — Sepet dayanıklılığı:** akış ortasında uygulama arka plana atılırsa sepet **kaybolmamalı** (ADR-026 Amd1 resync/AppState deseni ile hizalı). Yarım kalan sepet sunucuya **yazılmaz** — kaydedilene kadar hiçbir sipariş oluşmaz.

#### K6 — Faz 1'de mobil, paket siparişi **oluşturur; yönetmez.**

- Oluşturulan paket sipariş mobil `TablesScreen`'de **listelenmez**, aşaması değiştirilemez, düzenlenemez, iptal edilemez, ödemesi alınmaz.
- Yönetim **web'de** kalır (`OpenTakeawayOrdersPanel` + `TakeawayOrderCard`).
- Gerekçe: `delivered` geçişi **ödeme satırı yazar** (ADR-017 §1) — para hareketidir; ADR-014 Amd3 (fazla tahsilat reddi) ve ADR-033 (void) dünyasıyla kesişir. Talep "oluşturma" idi; para tarafını aynı PR'a katmak, gözden geçirilemeyecek kadar geniş bir yüzey yapar.
- **Bu bir asimetridir ve bilinçlidir:** garson paket siparişi başlatır, kasa kapatır. Ürün sahibi aksini isterse **ayrı amendment**.

#### K7 — Migration **YOK**.

`orders` takeaway kolonları (Migration 028), `customers`/`customer_phones`/`customer_addresses` şemaları ve `print_jobs` kontratı **mevcut ve yeterlidir**. `packages/db/` **dokunulmaz**, head sabit kalır. Bu, geri almayı tek `git revert` + `pm2 restart pos-api` (+ gerekirse OTA rollback) seviyesinde tutar. `db-migration-guard` yine de **çağrılır** ve "migration gerekmiyor" kararını bağımsız teyit eder (K7 iddiasının doğrulaması — ADR-015 Amd7 emsali).

#### K8 — Denetim (audit): **yeni olay tipi eklenmez**, mevcut kontrat kullanılır.

Sipariş oluşturma zaten denetleniyor (`actor_user_id` = garson). `AuditEventTypeSchema` + `ALLOWED_KEYS` üçlü kontratına (ADR-024) **dokunulmaz**; whitelist'te olmayan key sessizce düşer (S104 dersi). "Hangi garson hangi müşteriye paket sipariş açtı" bilgisi **zaten** `orders` satırından okunur. **Müşteri arama sorguları loglanmaz** — CLAUDE.md: *"Caller ID verisini KVKK onayı olmadan log'lamak"* yasağının aynı ruhu; arama terimi de kişisel veridir.

#### K9 — Yayın: **OTA (EAS Update)**, mağaza incelemesi tamamlandıktan sonra.

- Bu iş **saf JS/TS**'tir; yeni native modül, yeni izin (permission), yeni SDK **yok** → OTA kapsamındadır (ADR-031 Amd2).
- **Mağaza incelemesi sürerken OTA yayınlanmaz** (ADR-031 Amd4 riski). Sıra: store onayı → OTA.
- **Her yayında `eas channel:view` ile kanal→branch eşlemesi doğrulanır**; boş kanal güncellemeyi **sessizce hiç indirmez** ([[feedback_eas_update_channel_branch]]).
- Sunucu tarafı (K2/K3/K4 RBAC + projeksiyon) **önce** deploy edilir; istemci sonra. Ters sıra, garsonun 403 duvarına toslaması demektir.

#### K10 — Rol görünürlüğü: **FAB rol-korumalıdır; sekmenin kendisi değil.**

**K10.1 — Sorun (kod-tespit).** `Kitchen` sekmesi `MainTabs.tsx:167` üzerinde **koşulsuz** kayıtlıdır — `Sales` sekmesindeki `canSeeRevenue ?` gate'i (`:156`) burada **yoktur**. Yani `kitchen` rolüyle giren bir kullanıcı da bu ekranı görür. FAB'ı düşünmeden eklemek, **mutfak terminaline sipariş oluşturma yetkisi vermek** olurdu.

**K10.2 — Karar.** Sekme **koşulsuz kalır** (mutfak rolü kuyruğu görmeye devam eder — Amd5 K7'nin amacı). **FAB rol-koşulludur**: yalnız `admin` · `cashier` · `waiter` render edilir; `kitchen` rolünde **hiç render edilmez**.

**K10.3 — Çift hat (UI gizleme yetki değildir).** Sunucu tarafı zaten bağımsız korur: `POST /orders` takeaway dalı `authorize(['admin','cashier','waiter'])` (`orders.ts:527`) — `kitchen` **403** alır. **Bu nedenle RBAC değişikliği sipariş oluşturma tarafında GEREKMEZ**; garson bu eylemi zaten yapabiliyordu, mobilde yüzeyi yoktu. Bu ADR'nin gerçek RBAC genişlemesi **yalnızca K2'deki iki müşteri ucudur** — orası, burası değil.

**K10.4 — Rol bilinmezken güvenli yön.** `MainTabs.tsx:102-121`'deki desen aynen geçerli: profil tazelenemediyse (ağ yok) rol bilinmez → **FAB gizli kalır**. Mevcut "yetkisiz rolde gizle" felsefesiyle birebir; yeni bir varsayılan icat edilmez.

**K10.5 — ~~S1=(a) senaryosu~~ → UYGULANMADI.** İlk taslakta "garson erişemezse FAB garsona da render edilmez" dalı vardı. **S1=(c) kararıyla bu dal düştü**; garson FAB'ı görür ve müşteri uçlarına kasiyer-paritesiyle erişir (K2). Madde, karar geçmişi görünür kalsın diye silinmeyip işaretlenmiştir.

#### K10.6 — Sekme etiketi ("Mutfak") DEĞİŞMEZ — kabul edilen UX gerilimi.

`nav.kitchen` = "Mutfak" etiketi korunur. "Mutfak / Paket" gibi bir yeniden adlandırma **yapılmaz**: (a) alt nav etiketleri dar, iki kelime taşmaya girer (ADR-026 Amd4 taşma dersleri); (b) yeniden adlandırma ayrı bir bilgi-mimarisi kararıdır ve talep edilmedi. **Gerilim dürüstçe kayda geçer:** "paket siparişi Mutfak sekmesinden açıyorum" ilk anda sezgisel olmayabilir. Bu, ürün sahibinin bilinçli yerleşim kararıdır (K5.0.2'deki mekânsal gerekçe onu destekler) ve `hci-reviewer`'ın **özellikle bakması istenen** noktadır — keşfedilebilirlik zayıf bulunursa çözüm etiket değil, **FAB'ın kendi metnidir** ("Paket Sipariş" yazısı ikonla birlikte, salt-ikon FAB **değil**).

#### K11 — Performans / NFR.

- Müşteri arama **p95 < 200 ms** (mobil ağ hariç sunucu süresi).
- Arama **debounce**'lu (kullanıcı yazarken her tuşta istek atılmaz) — hem UX hem K4 rate-limit'i korur.
- Sipariş oluşturma isteği, mevcut mobil `http` katmanının timeout/retry politikasını kullanır; retry **aynı idempotency key** ile (K1).

#### K12 — Kapsam DIŞI (bu ADR NE YAPMAZ)

1. **Mobilde paket sipariş yönetimi** (liste, aşama geçişi, düzenleme, iptal, ödeme) — YOK (K6, S2=(a)).
2. **Toplu veri uçları garsona açılması** (`import/preview`, `import/commit`, `export`, `bulk delete`, `blacklist`) — YOK, **admin-only kalır** (K2.3/K2.4). Bunlar kasiyere de kapalıdır; "kasiyerle aynı" kuralı onları kendiliğinden dışarıda bırakır.
3. **Mobilde müşteri YÖNETİM ekranları** (liste gezinme, detay düzenleme, adres/telefon CRUD ekranları, sipariş geçmişi görünümü) — **bu FAZ'da YOK.** Dikkat: bu bir *yetki* kısıtı değil, bir *kapsam* kısıtıdır. Garson bu uçlara **API seviyesinde erişebilir** (K2.2); Faz 1 mobil istemcisi yalnız paket sipariş akışının ihtiyaç duyduğu yüzeyi (arama · seçme · yeni müşteri · adres seçimi) render eder. Müşteri yönetimi ekranlarını mobile taşımak ayrı bir iştir (v5.1).
4. **Mobilde yeni ADRES girişi** — YOK (S4=(a)); mevcut adreslerden seçim + teslimat notu.
5. **Mobilde Caller ID entegrasyonu / gelen arama bildirimi** — YOK. Caller ID köprüsü dükkan PC'sindedir (ADR-016) ve halihazırda çözülmemiş bir donanım sorunu vardır ([[project_caller_id_usb_suspend_theory]]); mobil buna bağlanmaz.
6. **Mobilde yazıcı hedefi seçimi** — YOK (ADR-032 Amd4 K8.2 kararı korunur).
7. **`delivery` sipariş tipi** — YOK. Enum'da var, ürün akışında yok; açmak ayrı ADR'dir.
8. **Yeni migration / şema değişikliği** — YOK (K7).
9. **Yeni audit olay tipi** — YOK (K8).
10. **Yeni alt-nav sekmesi** — YOK (K5.0.1; 4 sekme korunur).
11. **Mutfak KARTLARINA aksiyon eklemek** (dokunma, kaydırma, durum butonu, "hazır" işaretleme) — YOK. ADR-026 Amd5 K7 kart seviyesinde **aynen yürürlüktedir** (K5.0.3). Bu ADR'nin açtığı delik tek bir FAB'dır; ikinci bir aksiyon "madem Mutfak artık aksiyon alıyor" gerekçesiyle **sızdırılamaz**.
12. **Mutfak sekmesinin rol gate'ini değiştirmek** — YOK. Sekme koşulsuz kalır; korunan şey FAB'dır (K10.2).
13. **Sekme etiketini değiştirmek / bilgi mimarisini yeniden düzenlemek** — YOK (K10.6).

---

### Alternatifler (değerlendirilen ve reddedilen)

| Alternatif | Neden reddedildi |
|---|---|
| **A. Web `OrderScreenPage`'i WebView içinde mobilde açmak** | Dokunmatik telefon yerleşimi değil; offline/resync, tema, oturum ve ADR-026 UI kurallarının tümünü baypas eder. İki ayrı UX dünyası doğar |
| **B. Dar erişim** (4-karakter minimum sorgu · maks 10 sonuç · maskeli telefon · liste gezinme yok) | **Architect'in önerisiydi; ürün sahibi tarafından REDDEDİLDİ** (S1). Gerekçe: yoğun saatte dar arama iş akışını keser; aynı kişi hem garson hem paket siparişi alıyor. Risk bilinçli kabul edildi. Ayrıca rol-koşullu projeksiyon tek-uç-tek-sözleşme ilkesini kırardı (K3.2) |
| **B2. Garsona kasiyerden DAHA GENİŞ erişim** (export/import/blacklist dahil) | Talep edilmedi ve "kasiyerle aynı" ifadesini aşar. Toplu veri hareketi farklı bir risk kategorisidir (K2.4); sessiz genişletme yasak |
| **C. Müşterisiz paket sipariş** (garson müşteri girmesin, kasa sonradan eşleştirsin) | DB CHECK `orders_takeaway_customer_required` bunu **yapısal olarak** reddeder. Constraint'i gevşetmek, ADR-017'nin veri bütünlüğü kararını geri almak demektir — 2. öncelik ihlali |
| **D. Sipariş için ayrı, "mobil-özel" bir uç yazmak** | İki sipariş-oluşturma yolu = iki fiyat/vergi/fiş/idempotency davranışı. Bu projede zaten yaşanmış arıza sınıfı (ADR-013 Amd5 K11 notu) |
| **E. Mobilde ikinci bir sipariş ekranı yazmak** (mevcut `OrderScreen` bileşenlerini kullanmadan) | Porsiyon/özellik/not/override davranışları ikiye ayrışır; "paket çalışıyor, masa çalışmıyor" tipi arıza garanti |
| **F. Faz 1'e teslimat aşamalarını da katmak** | `delivered` ödeme yazar → para yüzeyi. Tek PR'da gözden geçirilemeyecek genişlik (K6) |
| **G. Yeni store build'iyle yayınlamak** | Mağaza incelemesi devrede; binary değiştirmek süreci sıfırlar (S3) |
| **H. Ayrı "Paket" alt-nav sekmesi (5. sekme)** | **Ürün sahibi kararıyla reddedildi** (yerleşim = Mutfak sekmesi). Ayrıca ADR-026 Amd5 alt navigasyonu 4 sekmede sabitledi; 5. sekme etiket taşması ve dokunma hedefi daralması getirir |
| **I. `TablesScreen`'e "Paket" butonu** (architect'in ilk taslağı) | **Ürün sahibi kararıyla düştü.** Ek olarak `TablesScreen` masa-merkezlidir; masasız bir sipariş türünü oraya koymak modeli bulanıklaştırır (K5.0.2) |
| **J. Mutfak KARTINA "yeni paket" aksiyonu / kart-içi kısayol** | ADR-026 Amd5 K7'nin kart-seviyesi aksiyonsuzluğunu bozar. FAB ekran seviyesindedir; kartlar dokunulmaz kalır (K5.0.3) |
| **K. Mutfak sekmesini `kitchen` rolüne kapatmak** (FAB'ı korumak için) | Aşırı tepki: mutfak rolünün kuyruğu görmesi Amd5 K7'nin **asıl amacıdır**. Doğru granülerlik sekmede değil FAB'dadır (K10.2) |

---

### Sonuçlar

- (+) Garson, salondan çıkmadan telefonla gelen paket siparişi girebilir → kasa darboğazı azalır (talebin amacı).
- (+) Sunucu sözleşmesi, fiş akışı, print-agent, şema, DTO'lar ve para yolu **hiç değişmez**. S1=(c) sayesinde rol-koşullu projeksiyon da yazılmadı → sunucu diff'i fiilen **12 rotanın `authorize` dizisine bir string eklemek** (K2.5/K3.3). Denetlenmesi kolay, grep'lenebilir.
- (+) Migration yok, native değişiklik yok → OTA ile yayınlanabilir, geri alma dakikalar içinde.
- (+) Mevcut mobil sipariş bileşenleri yeniden kullanılır → davranış ayrışması (drift) riski yapısal olarak düşürülür.
- (+) Yerleşim (Mutfak sekmesi) **mekânsal olarak tutarlıdır**: paket siparişler zaten orada listeleniyor; garson kaydettiği siparişi **aynı ekranda** anında görür (K5.5) → K6 asimetrisinin acısı büyük ölçüde dinar.
- (+) Alt navigasyon 4 sekmede kalır; sipariş oluşturma RBAC'ı **hiç değişmez** (garson `POST /orders`'ı zaten yapabiliyordu — K10.3).
- (−) **ADR-026 Amd5 K7'nin "Mutfak ekranında aksiyon YOKTUR" kuralı kısmen geri alınır** (K5.0.3). Kart seviyesi korunsa da, ekranın karakteri "salt-okunur kuyruk"tan "kuyruk + bir yazma yolu"na döner. `KitchenScreen.tsx:31-34` JSDoc'u **aynı PR'da** güncellenmezse, dosyayı 6 ay sonra okuyan kişi yanlış bilgilenir.
- (−) Sekme etiketi "Mutfak" kalırken işlevi genişler → **keşfedilebilirlik gerilimi** (K10.6). Kabul edilen, ürün sahibinin bilinçli kararı; `hci-reviewer`'ın özel bakış noktası.
- (−) `kitchen` rolü artık bir butonu **görmediği** için ekran roller arasında farklılaşır; rol-koşullu render regresyon testi olmadan sessizce sızabilir (DoD 23a).
- (−) **ADR-027'nin "mobilde müşteri-ata KAPALI" kuralı kısmen geri alınır.** Bu bir politika değişikliğidir; charter `:79` amendment satırıyla **çelişir** ve o satır bu ADR onaylanırsa güncellenmelidir ([[feedback_adr_sibling_drift]] — kardeş artefakt borcu **şimdi** kapatılır, aylar sonra değil).
- (−) **⚠️ EN BÜYÜK ÖDÜNLEŞİM — dürüstçe, tam boyutuyla:** garson mobil cihazından **müşteri veritabanının tamamı** erişilebilir hâle gelir. Somut olarak: ~**1469 müşteri** (S82 içe aktarımı) sayfalanabilir liste hâlinde gezilebilir; her kayıtta **tam telefon numarası, açık adres metni, müşteri notları** ve (ADR-038 ile) **sipariş geçmişi + harcama tutarları** görünür; garson müşteri kaydını **düzenleyebilir**, telefon/adres **ekleyip silebilir**. Maskeleme **yok**, sorgu-spesifikliği şartı **yok**, sonuç tavanı **yok**.
  - **Gerçek risk senaryoları:** (a) personelin kişisel cihazının **kaybı/çalınması** → oturum açık kaldığı sürece tüm taban erişilebilir; (b) **personel ayrılışı** → hesap devre dışı bırakılana kadar erişim sürer; (c) rakip işletmeye **müşteri listesi sızması** (ekran görüntüsüyle bile, yavaş da olsa mümkün); (d) ele geçirilmiş tek oturumun tabanı sayfa sayfa toplaması — rate limit (K4) bunu **yavaşlatır, engellemez**.
  - **Kalan koruma hatları:** export/import/bulk-delete **admin-only** (K2.3) → tek istekte toplu dışa aktarım yok; rate limit (K4); oturum/JWT süresi ve rol iptali (ADR-002); tenant izolasyonu.
  - **Bu risk bilinmiyordu denemez.** Architect dar erişim önerdi, ürün sahibine iki kez soruldu, iki kez tam erişim teyit edildi (S1 alıntısı). **Karar ürün sahibinindir ve bilinçlidir.** Operasyonel telafi teknik değil **idaridir**: personel gizlilik taahhüdü, ayrılışta hesabın **derhal** devre dışı bırakılması, cihaz kilidi zorunluluğu. Bunlar KVKK envanterine ve aydınlatma metnine yansıtılmalıdır (DoD 29).
- (−) **Asimetri:** garson paket siparişi açar ama kapatamaz/yönetemez (K6). Kullanıcı eğitimi gerektirir; "açtım ama listede göremiyorum" sorusu **beklenmelidir**.
- (−) ~~Mobil akış web akışından farklı sıralanır (müşteri önce) → iki platformda iki kas hafızası.~~ **[Amendment 1 (2026-08-31) ile GEÇERSİZDİR — akış web ile hizalandı.]**
- (−) Kapsam hem v3 paritesinin hem MVP listesinin dışına çıkar; bu ADR o büyümenin gerekçeli kaydıdır.

---

### Definition of Done (implementer'a devir listesi) — **S1 onayı ALINMADAN başlamaz**

**Sözleşme**
1. **`packages/shared-types`'ta müşteri tipleri DEĞİŞMEZ.** Rol-koşullu projeksiyon **yazılmaz** (K3.1); ayrı `CustomerSearchResult` "garson" tipi **açılmaz**. Diff'te `shared-types` müşteri dosyalarının dokunulmadığı doğrulanır.
2. Mobil `api/schemas.ts` — takeaway oluşturma yanıtının **düz DTO** olduğu birebir yazılır ([[feedback_mutation_response_shape_mismatch]]).

**Sunucu**
3. `apps/api/src/routes/customers/index.ts` — K2.2'deki **12 rotanın** `authorize` dizisine `'waiter'` eklenir (ADR-038'in `GET /:id/orders` ucu dahil).
4. **K2.3'teki 5 rota `['admin']` olarak KALIR** — `import/preview`, `import/commit`, `export`, `bulk` (DELETE), `:id/blacklist`. Diff'te bu beş satırın **değişmediği** grep-kanıtıyla gösterilir. Sessiz genişletme, `security-reviewer`'ın **özellikle** aradığı şeydir.
5. **Projeksiyon/DTO/sorgu kodu değişmez** (K3.3): `if (role === 'waiter')` benzeri hiçbir dallanma eklenmez. Diff yalnız `authorize` dizilerinden ibarettir.
6. Garson `POST /customers` gövdesi kasiyerinkiyle **aynı** doğrulamadan geçer (ek kısıt yok, gevşetme de yok).
7. Rate limit `GET /customers/search` + `GET /customers` için etkin, **rol-bağımsız aynı tavan** (K4); mevcut limiter yeniden kullanılır.
8. TS strict, `any` YOK.

**Mobil**
9. `apps/mobile/src/api/customers.ts` — Faz 1 akışının ihtiyaç duyduğu fonksiyonlar: `search`, `create`, adres okuma. **Müşteri yönetim ekranı Faz 1'de render edilmez** (K12.3 — kapsam kısıtı, yetki kısıtı değil).
10. **`KitchenScreen` FAB** giriş noktası (K5.0): metinli FAB ("Paket Sipariş" + ikon), ≥52pt hedef, liste alt dolgusu FAB kadar artırılır (K5.0.4), boş kuyrukta da görünür (K5.0.5). **Yeni sekme YOK**; akış Mutfak sekmesinin stack'inde açılır.
10a. **Mutfak kartları DEĞİŞMEZ** — dokunma/kaydırma/durum aksiyonu eklenmez (K5.0.3). Diff'te `renderOrder` gövdesine aksiyon sızmadığı grep-kanıtıyla gösterilir.
10b. **FAB rol-koşullu**: `admin`/`cashier`/`waiter` görür, `kitchen` **görmez**; rol bilinmezken (profil tazelenemedi) **gizli** (K10.2/K10.4).
10c. **Kardeş artefakt:** `KitchenScreen.tsx:22-38` JSDoc'u güncellenir — "Aksiyon YOKTUR" ifadesi *"kart seviyesinde aksiyon yoktur; ekran seviyesinde yalnız paket-sipariş FAB'ı vardır (ADR-039 K5.0.3)"* olarak düzeltilir. Aksi halde dosya kendi kendisiyle çelişir ([[feedback_adr_sibling_drift]]).
11. Paket akışı **mevcut** `OrderScreen` bileşenlerini yeniden kullanır (`CategoryGrid`/`ProductCard`/`QtyStepper`/`LineDetailSheet`/`AdisyonSheet`) — ikinci kopya YASAK.
12. `OrderScreen.tsx:346`'daki "takeaway akışı YOKTUR" yorumu **güncellenir** (yanıltıcı bırakılmaz).
13. Idempotency key üretimi + retry'da aynı key (K1, ADR-013 Amd1 deseni).
14. Modal içi geri bildirim **satır-içi** (toast değil — [[feedback_rn_modal_layout_traps]]); arama **debounce**'lu.
15. i18n: yeni metinler mobil `tr.json`'a (`takeaway.*` mevcut anahtarları **yeniden kullanılır**, kopya çeviri tablosu açılmaz); hardcoded string YOK.

**Test**
16. `apps/api` RBAC (açılan uçlar): K2.2'deki **12 ucun her biri** için waiter **200**, kitchen **403**, anonim **401**. Parametrik/tablo-tabanlı test yazılır; uç uç kopyala-yapıştır değil.
17. **`apps/api` projeksiyon-paritesi assert'i (kritik, K3.1'in teminatı):** aynı müşteri için garson yanıtı ile kasiyer yanıtı **birebir aynı JSON**'dur (derin eşitlik). Bu test, ileride birinin "garsona maskeleyelim" diye sessizce rol-koşullu dallanma eklemesini yakalar — S1=(c) kararının regresyon koruması. Fix'siz **kırmızı** yazılıp yeşile döndürülür.
18. **`apps/api` admin-only regresyonu (kritik, K2.3):** garson **ve kasiyer** için `import/preview`, `import/commit`, `export`, `DELETE /bulk`, `PATCH /:id/blacklist` → **403**. Bu, "tam erişim" kararının sessizce toplu-veri uçlarına taşmadığının kanıtıdır.
19. `apps/api`: cross-tenant müşteri **dönmez** (garson oturumuyla da doğrulanır); rate limit tavanı aşılınca **429** (K4).
20. `apps/api`: garson `POST /customers` / `PATCH /customers/:id` doğrulaması kasiyerinkiyle **aynı** davranır (aynı geçerli gövde → aynı sonuç; aynı geçersiz gövde → aynı 400).
21. `apps/api`: garson tarafından oluşturulan takeaway siparişi ADR-017 CHECK'lerini karşılar; mutfak + paket fişi işleri **doğru kuyruğa** girer (ADR-032 Amd3 regresyonu).
22. `apps/api`: aynı idempotency key ile iki istek → **tek** sipariş, **tek** fiş seti.
23. Mobil: müşteri seçilmeden "Kaydet" **mümkün değil** (UI hattı) — sunucu hattı zaten CHECK ile korur.
23a. Mobil unit: **FAB `kitchen` rolünde render EDİLMEZ**; admin/cashier/waiter'da edilir; rol `null` iken edilmez (K10.2/K10.4). Bu test, sekmenin rol gate'i olmadığı için tek koruma hattıdır — fix'siz **kırmızı** yazılıp yeşile döndürülür.
23b. Mobil unit: kaydetme sonrası Mutfak listesi **tazelenir** ve yeni sipariş görünür (K5.5).
23c. `apps/api` regresyon: `kitchen` rolü `POST /orders` (takeaway) → **403** (K10.3'ün sunucu hattı, mevcut davranışın kanıtı).
24. **Canlı cihaz doğrulaması (ürün sahibi teyidi):** gerçek telefondan bir paket sipariş açılır; kağıt fişler (mutfak istasyonu + paket) **gözle** doğrulanır. `success` raporu **yetmez**. Dev-loop: [[feedback_mobile_expo_go_devloop]].
25. OTA sonrası **`eas channel:view`** ile güncellemenin gerçekten indiği doğrulanır; yayındaki bundle **string'le** teyit edilir ([[feedback_verify_deployed_bundle_by_string]]).

**Gate'ler**
26. `security-reviewer` **ZORUNLU ve bloke edici.** İnceleyeceği **tam** kapsam açıkça: (a) `authorize` diff'i **yalnız** K2.2'deki 12 rotaya `'waiter'` ekliyor mu; (b) K2.3'teki **5 admin-only uç dokunulmadan** duruyor mu (export/import×2/bulk-delete/blacklist) — **sessiz genişletme kontrolü**; (c) rol-koşullu dallanma eklenmemiş mi (K3.1); (d) rate limit etkin ve rol-bağımsız mı; (e) tenant izolasyonu garson oturumunda da geçerli mi; (f) KVKK envanteri + aydınlatma metni güncellenmiş mi. **Not:** reviewer'a S1=(c)'nin **ürün sahibi tarafından bilinçle alınmış bir risk kabulü** olduğu bildirilir — "garson tüm müşteri tabanını görüyor" bulgusu **beklenen** sonuçtur, blocker değildir; blocker olan, bu kararın **sınırlarının** aşılmasıdır (b/c/d maddeleri).
27. `db-migration-guard` **çağrılır** ve "migration gerekmiyor" (K7) kararını bağımsız teyit eder.
28. `hci-reviewer` + `turkish-ux-reviewer` **ZORUNLU** (yeni mobil akış). `hci-reviewer`'a **özel soru**: Mutfak sekmesinden paket sipariş açmak keşfedilebilir mi (K10.6)? FAB kuyruğun okunmasını engelliyor mu (K5.0.4)? · `i18n-key-checker` **ZORUNLU**.
29. **Kardeş artefakt (DÖRDÜ birden, aynı PR — [[feedback_adr_sibling_drift]]):**
    - (a) `docs/project-charter.md:79` — ADR-027 amendment satırı ("müşteri-ata KAPALI") güncellenir; garson artık müşteri atayabiliyor **ve** kasiyer-paritesi müşteri erişimine sahip.
    - (b) `apps/mobile/src/screens/KitchenScreen.tsx` JSDoc'u (DoD 10c — "Aksiyon YOKTUR" düzeltmesi).
    - (c) **`docs/compliance/kvkk-data-inventory.md` — ZORUNLU güncelleme.** "Müşteri verisine erişebilen roller" listesi artık **`waiter`'ı da içermelidir**; erişim kapsamı (tam telefon/adres/not + sipariş geçmişi), erişim **kanalı** (personel mobil cihazı — yeni bir işleme ortamı) ve K2.3'teki admin-only sınırı yazılır. Bu, S1=(c)'nin en somut uyum çıktısıdır; envanter güncellenmeden PR **merge edilmez**.
    - (d) `docs/compliance/aydinlatma-metni-taslak.md` — "verilere kimler erişebilir" bölümü gözden geçirilir; mobil cihaz erişimi metne yansımalı mı, `security-reviewer` ile birlikte karara bağlanır.
29a. **İdari telafi maddeleri (ürün sahibine hatırlatılır, kod işi değil):** personel gizlilik taahhüdü · ayrılışta hesabın **derhal** devre dışı bırakılması · mobil cihazlarda ekran kilidi zorunluluğu. Bunlar S1=(c)'nin kabul edilen riskinin tek gerçek azaltıcılarıdır (Sonuçlar bölümü).
30. Kapsam kilidi teyidi: K12 listesinin **hiçbir** maddesi PR'a sızmamış (özellikle: aşama yönetimi, müşteri detayı, adres girişi, sipariş geçmişi, yeni sekme, **mutfak kartlarına aksiyon**, sekme rol gate'i, etiket değişikliği).

---

### Amendment 1 (2026-08-31, Session 116) — Adım sırası web ile HİZALANIR: önce ürün, sonra müşteri (K5 adım 2 **supersede**)

- **Durum**: Accepted (ürün sahibi kararı) — implementasyon bekliyor
- **Tarih**: 2026-08-31

#### Bağlam

ADR-039 K5 adım 2, mobil akışı **müşteri → ürün → ödeme tipi** olarak sabitledi ve bunu açıkça *"web akışının aynısı DEĞİL, mobil-doğru bir sıralama"* diye gerekçelendirdi. Gerekçe teknikti: `orders_takeaway_customer_required` DB CHECK'i müşterisiz paket siparişe izin vermez, dolayısıyla müşteriyi "kapıda" sormak, garsonu sepeti doldurduktan sonra duvara toslatmaktan iyidir.

Akış canlıya çıktı ve ürün sahibi gerçek kullanımdan sonra kararı **geri çevirdi**: *"ilk sipariş oluşturmalı sonra müşteri seçimi olmalı. web akışı ile aynı olmalı."*

**Kod kanıtı — web'in GERÇEK sırası** (varsayım değil, `apps/web/src/features/orders/OrderScreenPage.tsx` okunarak doğrulandı):

| Adım | Web (yeni paket siparişi) | Kanıt |
|---|---|---|
| 1 | `/orders/new?type=takeaway` → ekran **doğrudan ürün kataloğuyla** açılır; müşteri seçici **açılmaz** | `:84`, `:221` (`customerPickerOpen` başlangıçta `false`) |
| 2 | Sepet doldurulur (`isDirty`) → **Kaydet** | `handleSave` `:746` |
| 3 | Kaydet'te müşteri **yoksa** → `CustomerPickerModal` açılır ve akış **durur** (POST yok) | `:796-800` |
| 4 | Müşteri seçilir → sepet doluysa **doğrudan** `PaymentMethodModal` | `:1347-1353` |
| 5 | Ödeme tipi seçilir → **tek** `POST /orders` (`customerId` + `plannedPaymentType` + `items`) | `handleTakeawayPaymentSelect` `:877-894` |

Yani web'de de sipariş **müşteri seçilmeden oluşturulmaz** — fark, müşterinin **ne zaman sorulduğudur**: web sepetten sonra sorar, mobil kapıda sorar. Web ayrıca başlıktaki kişi butonuyla (`onCustomer` `:429-431`, `:1076`) müşteriyi **istediği an** seçmeye izin verir; seçiliyse Kaydet doğrudan ödeme adımına kısa devre yapar.

**Kod kanıtı — mobilin GERÇEK sırası:** `apps/mobile/src/screens/TakeawayOrderScreen.tsx:56,91` — `type Step = 'customer' | 'items'`, başlangıç `'customer'`; `CustomerStep` seçim yapılmadan ürün kataloğu **hiç render edilmez** (`:266-272`). Ödeme tipi zaten bir sheet'tir (`PaymentTypeSheet`), ayrı sayfa değil.

Sonuç: fark **tek bir noktadadır** — müşteri adımının konumu. Sunucu tarafında iki platform **birebir aynı** ucu, aynı gövdeyle çağırır (`createTakeawayOrder` / `useCreateTakeawayOrder`).

#### Kararlar

**K1 — Yeni kanonik mobil sıra (K5 adım 2 supersede edilir).**

`Mutfak FAB → ürün adımı (ekranın KÖKÜ) → "İleri" → müşteri seçimi → ödeme tipi → tek POST /orders → Mutfak listesine dön + tazele`

Ekran artık **ürün kataloğuyla açılır**. `Step` durum makinesindeki `'customer'` **başlangıç durumu olmaktan çıkar**; K5'in 3–5. adımları (bileşen yeniden kullanımı, ödeme tipi planlaması, kaydet-ve-dön davranışı) **aynen** geçerlidir.

**K2 — Müşteri seçimi tam-ekran adım değil, sepetin üstüne açılan bir SHEET olur.**

Web'de müşteri bir **modal**'dır (`CustomerPickerModal`); mobilde karşılığı `PaymentTypeSheet` ile **aynı desendeki** bir sheet'tir. Gerekçe: (a) ürün adımı ekranın kökü olunca "geri" semantiği tekleşir — geri = akıştan çık (sepet doluysa mevcut onay diyaloğu), ikinci bir geri-anlamı doğmaz; (b) sepet arka planda görünür kalır, garson "sepetim durdu mu?" diye tereddüt etmez; (c) iki modal (müşteri → ödeme) aynı yüzey dilinde zincirlenir.

Mevcut `CustomerStep` içeriği (debounce'lu arama, sonuç listesi, satır-içi yeni müşteri formu, satır-içi hata) **aynen yeniden kullanılır** — yalnız sarmalayıcısı değişir. İkinci bir müşteri arama bileşeni yazmak **yasaktır** (ADR-039 K5 adım 3'ün ikinci-kopya yasağıyla aynı gerekçe).

**K3 — DB CHECK duvarı kararı ölmez, yeri değişir: müşteri hâlâ ZORUNLU kapıdır.**

K5 adım 2'nin koruduğu değer *"kullanıcı sunucu reddi görmesin"* idi; bu değer **korunur**:
- "İleri" **müşterisiz ödeme sheet'ini açmaz**; önce müşteri sheet'i gelir ve akış orada durur (web `:796-800` paritesi).
- `canSubmitTakeaway` (`features/takeaway/payload.ts`) **değişmez**: `customerId` + `plannedPaymentType` + en az bir satır. Kaydet yolu müşterisiz **hiçbir koşulda** POST atmaz.
- Garson `TAKEAWAY_CUSTOMER_REQUIRED` hatasını **hiç görmez** — sunucu reddi değil, UI kapısı devreye girer.

Tek gerçek ödünleşim şudur ve bilinçlidir: müşterisi **kayıtlı olmayan** bir arayan için garson sepeti doldurduktan **sonra** yeni müşteri yaratır. Bu, web'de bugün zaten böyledir ve ürün sahibi tercih etmiştir.

**K4 — "Müşteri zaten seçili" kısa devresi kodlanır; header kişi butonu bu amendment'ta KAPSAM DIŞI.**

Akış, müşteri seçiliyse müşteri adımını **atlayıp** doğrudan ödeme sheet'ine gidecek biçimde yazılır (web `handleSave` `:797-803` paritesi). Ancak müşteriyi erken seçmenin **ikinci bir giriş kapısı** (web'deki başlık kişi butonu) bu amendment'ta **eklenmez** — Faz 1'in kapsamı korunur; ileride eklenirse akış makinesi değişmeden çalışır. Bu, kısa devrenin "ölü kod" olmadığının gerekçesidir: `PaymentTypeSheet` kapatılıp tekrar açıldığında müşteri yeniden sorulmaz.

**K5 — Durum korunumu ve geri davranışı.**
- Müşteri sheet'i kapatılırsa **sepet korunur**, ürün adımına dönülür; seçim yapılmışsa sheet tekrar açıldığında **seçili müşteri görünür**.
- Ürün adımından geri → mevcut davranış: sepet boşsa çık, doluysa onay diyaloğu (`takeaway.leaveDialog.*`). Bu artık ekranın **tek** çıkış yoludur.
- Kaydetme hatası sonrası: sepet + müşteri + ödeme tipi + **aynı idempotency key** korunur (K1/ADR-013 Amd1 deseni **değişmez**).

**K6 — Başlık ve i18n.**
Başlık artık adım-koşullu değildir: ekran boyunca `t('takeaway.title')` ("Paket Sipariş") gösterilir; müşteri seçildiğinde ad ikincil satır/alt başlık olarak görünür (web `subtitleOverride` `:1080-1089` paritesi). `takeaway.header.customerStep` anahtarı **müşteri sheet'inin başlığına** taşınır; `takeaway.header.itemsStep` kullanımdan düşerse **silinir** (ölü anahtar bırakılmaz). Yeni metin gerekirse mevcut `takeaway.*` ad alanında kalır; hardcoded string yasak.

**K7 — Sunucu sözleşmesi DEĞİŞMEZ (doğrulandı).**
`POST /orders` takeaway kontratı (`customerId` zorunlu + `plannedPaymentType` + `items`), idempotency, DB CHECK'ler, RBAC, fiş/print-agent yolu, `shared-types` şemaları, migration ve audit olayları **hiç değişmez**. Diff **yalnız `apps/mobile`** altındadır. `db-migration-guard` çağrılır ve "migration gerekmiyor" bağımsız teyit edilir. Değişiklik OTA ile yayınlanabilir (native değişiklik yok) — [[feedback_eas_update_channel_branch]] ve runtimeVersion uyuşmazlığı tuzağı (S115) hatırlanır.

**K8 — Kardeş artefaktlar (aynı PR — [[feedback_adr_sibling_drift]]).**
1. `TakeawayOrderScreen.tsx` JSDoc'undaki *"Akış (K5): müşteri (ÖNCE — DB CHECK…)"* paragrafı yeni sıraya göre düzeltilir.
2. `features/takeaway/CustomerStep.tsx` JSDoc'undaki *"1. adım: müşteri … mobilde ÖNCE seçilir"* paragrafı düzeltilir; erişim kapsamı (S1=(c)/K3.1) ve satır-içi geri bildirim notları **korunur**.
3. Bu ADR'nin **Sonuçlar** bölümündeki *"(−) Mobil akış web akışından farklı sıralanır (müşteri önce) → iki platformda iki kas hafızası"* maddesi bu amendment ile **geçersizdir**.
4. ADR-039 **DoD 23** ("müşteri seçilmeden Kaydet mümkün değil") yürürlüktedir; yalnız kapının yeri değişir (K3).

**K9 — Kapsam DIŞI.** Web akışına **dokunulmaz** (referans taraf odur). ADR-039 K12'nin 13 maddesi **aynen** geçerlidir: aşama yönetimi, düzenleme, iptal, tahsilat, adres girişi, yazıcı hedefi, müşteri yönetim ekranları, yeni sekme, mutfak kartlarına aksiyon — hiçbiri bu amendment'la açılmaz.

#### Alternatifler (değerlendirilen ve reddedilen)

| Alternatif | Neden reddedildi |
|---|---|
| **A. Mevcut sırayı korumak** (müşteri önce), web'i mobile hizalamak | Ürün sahibi açıkça web'i referans aldı; ayrıca web akışı canlıda kasiyerin **kas hafızasıdır** ve Caller ID ön-seçimi (ADR-016 §11) o sıraya bağlıdır |
| **B. `Step` dizisini basitçe ters çevirmek** (müşteri tam-ekran ikinci adım) | Ekranda iki farklı "geri" anlamı doğar (adım-geri vs. akıştan-çık) ve sepet arka planda görünmez; web'de müşteri seçimi zaten bir **modal**'dır (K2) |
| **C. Müşteriyi ödeme sheet'inin içine gömmek** (tek birleşik sheet) | Tek sheet'te arama + yeni müşteri formu + ödeme tipi = telefonda klavye açıkken sıkışan uzun yüzey; RN modal yerleşim tuzakları ([[feedback_rn_modal_layout_traps]]) |
| **D. Müşterisiz kaydetmeye izin verip kasada eşleştirmek** | ADR-039 alternatif C ile aynı: DB CHECK yapısal olarak reddeder; veri bütünlüğü kararı geri alınmaz |

#### Sonuçlar

- (+) Web ve mobil **tek kas hafızası**: "önce sipariş, sonra kim" — aynı kişi gün içinde iki cihazı da kullanıyor.
- (+) Telefonu açan garson konuşurken **hemen ürün girmeye** başlar; müşteri kimliği (isim/telefon) çoğu konuşmada **sonra** netleşir → akış konuşmanın doğal sırasına uyar.
- (+) Sunucu, şema, fiş ve para yolu **hiç değişmez**; geri alma = OTA rollback (dakikalar).
- (−) Müşterisi kayıtlı olmayan arayanda **yeni müşteri kaydı sepetten sonra** yapılır; garson bir "ekstra durak" hisseder. Web'de bugün zaten böyledir, bilinçli kabul.
- (−) `TakeawayOrderScreen`'in durum makinesi ve testleri yeniden yazılır; canlı, çalışan bir akış **ikinci kez** dokunulur (regresyon riski: idempotency key ömrü, sepet korunumu, Mutfak listesi tazeleme).
- (−) ADR-039 K5'in yazılı gerekçesi bu amendment'la **çürütülmüş** olur; K5 adım 2'yi okuyan biri amendment'ı görmezse yanlış bilgilenir → K8.3 kardeş-artefakt maddesi bu yüzden zorunludur.

#### Definition of Done (implementer'a devir listesi)

1. `TakeawayOrderScreen` ürün adımıyla açılır; `Step` başlangıcı `'items'` (veya adım kavramı tamamen kaldırılıp müşteri sheet'i durumuna indirgenir — **tercih implementer'ın**, davranış K1'e uymalı).
2. Müşteri seçimi sheet'e taşınır; `CustomerStep` içeriği **yeniden kullanılır**, ikinci kopya yok (diff'te yeni bir arama bileşeni **olmamalı**).
3. "İleri" → müşteri yoksa müşteri sheet'i; müşteri varsa **doğrudan** ödeme sheet'i (K4 kısa devresi).
4. `payload.ts` / `canSubmitTakeaway` / `buildTakeawayItems` / `refresh.ts` **değişmez** (grep-kanıtı).
5. `apps/api` diff'i **BOŞ**; `packages/shared-types` diff'i **BOŞ** (K7 kanıtı).
6. Mobil unit: müşterisiz "İleri" → **ödeme sheet'i açılmaz**, müşteri sheet'i açılır. Fix'siz **kırmızı** yazılıp yeşile döndürülür (DoD 23'ün yeni hattı).
7. Mobil unit: müşteri seçiliyken "İleri" → müşteri sheet'i **atlanır**, ödeme sheet'i açılır (K4).
8. Mobil unit: müşteri sheet'i kapatılınca **sepet korunur**; kaydetme hatasından sonra **aynı idempotency key** ile tekrar denenir.
9. Mobil unit: kaydetme sonrası Mutfak listesi tazelenir (ADR-039 DoD 23b **regresyon**).
10. i18n: `takeaway.header.customerStep` sheet başlığına taşınır; kullanılmayan anahtar silinir; `i18n-key-checker` **ZORUNLU**.
11. Kardeş artefakt: K8.1 + K8.2 JSDoc düzeltmeleri **aynı PR**'da.
12. `hci-reviewer` + `turkish-ux-reviewer` **ZORUNLU** (akış sırası değişikliği). `hci-reviewer`'a özel soru: "İleri" iki farklı sonuç doğurduğunda (müşteri sheet'i vs. ödeme sheet'i) buton etiketi hâlâ dürüst mü?
13. `security-reviewer` **gerekmez** (yetki/PII yüzeyi değişmiyor) — ancak K7'nin "apps/api diff boş" kanıtı PR açıklamasına yazılır.
14. `db-migration-guard` "migration gerekmiyor" teyidi.
15. **Canlı cihaz doğrulaması (ürün sahibi teyidi):** gerçek telefondan bir paket sipariş; kağıt fişler gözle doğrulanır. OTA sonrası `eas channel:view` + yayındaki bundle string teyidi ([[feedback_verify_deployed_bundle_by_string]], [[feedback_eas_update_channel_branch]]).

---

### Amendment 2 (2026-09-26, Session 130) — Faz 2: mobilde paket YÖNETİMİ (iki sekme · aşama butonları · müşteriyi ARA) **+ Mutfak ekranının görsel kalite yükseltmesi**. **K6'nın öngördüğü amendment budur.**

- **Durum**: **Accepted** (2026-09-26, Session 130 — ürün sahibi onayı: K5 dâhil tüm kararlar, görsel revamp (a) ile **aynı PR'da**. **Tek istisna: K15.1 aciliyet eskalasyonu ÜRÜN SAHİBİ TARAFINDAN REDDEDİLDİ** — aşağıya bakınız.)
- **Tarih**: 2026-09-26
- **İlişki (iki taraflı, bilinçle):**
  - **ADR-039 K6** — *"Faz 1'de mobil, paket siparişi oluşturur; yönetmez"* → bu amendment **K6'yı supersede eder**. K6 kendi metninde şunu yazmıştı: *"Bu bir asimetridir ve bilinçlidir: garson paket siparişi başlatır, kasa kapatır. **Ürün sahibi aksini isterse ayrı amendment.**"* Bu amendment tam olarak o öngörülen amendment'tır; sürpriz bir kapsam kayması değil, **planlı kapının açılmasıdır**.
  - **ADR-026 Amendment 5 K7** + **ADR-039 K5.0.3** — *"KART seviyesinde aksiyon YOKTUR — durum butonu, dokunma, kaydırma render edilmez."* → bu amendment o kuralı **paket kartları için** deler; **KDS kartları için aynen yürürlükte bırakır** (K7/K10, eksen ayrımı).
  - **(b) görsel revamp tarafı:** **ADR-026** (mobil garson UI kural kitabı — **ana referans**; `minTouchTarget` 52pt) · **ADR-026 Amendment 4** (görsel tazeleme: tema token'ları + taşma fix'leri — **Mutfak ekranı bu dalganın dışında kalmıştı**) · **ADR-020 K8** (KDS daltonik kuralı: ayırt edicilik renge tek başına yüklenemez) · **ADR-026 Amendment 3** (satır detayı: porsiyon/özellik/not) · **ADR-026 Amendment 2** (soğuk-başlangıç yükleme UX'i) · **ADR-004 Amendment 7** (3-kademe hiyerarşi disiplini — kağıt tarafındaki kavramsal eş). Dersler: [[feedback_simple_first_ui]] · [[feedback_v3_screenshots_reference]] · [[feedback_rn_modal_layout_traps]].
  - **ADR-017** (`takeaway_stage` durum makinesi) · **ADR-017 Amendment 2** (sıralı akış: `preparing → out_for_delivery → delivered`; ayrıca 409 iyi-huylu-yarış deseni) · **ADR-014 Amendment 3** (fazla tahsilat reddi) · **ADR-033** (ödeme void) · **ADR-002 §6** + **ADR-034** (RBAC tek mekanizma = `authorize`) · **ADR-008 §1** (`GET /orders` 4 role açık) · **ADR-015 Amendment 10 K1** ("YENİ ENDPOINT YOK" deseni) · **ADR-015 Amendment 11 K1** (müşteri adının maskesiz gösterimi emsali) · **ADR-026 Amd1** (focus-refetch + poll) · **ADR-026 Amd6** (mutfak listesi parti-bazlı satırlama) · **ADR-031 Amd2/Amd4** (OTA + mağaza) · **ADR-037** (denetim günlüğü ekranı — anormal teslim işaretlemelerinin gözden geçirme yolu) · **ADR-040** (Sentry EU + `pii.ts`) · **ADR-041** (RLS — `orders`/`payments` `withTenant` altında). Dersler: [[feedback_api_response_shape_inconsistency]] · [[feedback_mutation_response_shape_mismatch]] · [[feedback_eas_update_channel_branch]] · [[feedback_adr_sibling_drift]] · [[project_bug_takeaway_stage_save_failed]] · [[feedback_realtime_contract_dead_untested]].
- **Neden amendment, neden yeni ADR değil:** ADR-039 mobil paket dünyasının kural kitabıdır ve **(a)'yı isim vererek ertelemiştir** (K6 son cümlesi). Yeni bir ADR açmak, 6 ay sonra K6'yı okuyan kişiyi *"yönetmez"* cümlesiyle baş başa bırakır. Karar, K6'nın **bulunduğu yerde** iptal edilmelidir. **(b) görsel revamp neden aynı amendment'ta:** aynı ekranın aynı PR'ında, aynı dosyalarda yapılıyor; ayırmak canlı ekrana ikinci kez dokunmak olur (alternatif Q). Görsel **kural** çıktısı yine de ADR-026'ya yansıtılır (DoD 34e) — kural kitabı orası.

---

#### Bağlam

**Ürün sahibi talebi (birebir, 2026-09-26):** *"mobildeki mutfak kısmı 2 buton olmalı: a) siparişler b) paket. Paket siparişler kısmında sistemdeki paket siparişler bölümü olsun ve aynı webdeki gibi bir kutucukta gözüksün, o kutucuğun üstünde teslimata çıktı ve teslim edildi butonu olsun, ayrıca arama butonu da olsun ve basınca otomatik olarak telefonda arama kısmına yönlendirsin."*

**Ürün sahibi ek talebi (birebir, aynı oturum, amendment yazılırken geldi):** *"mobil ui kaliteli olsun, şu anki mobil mutfak ekranımız çok dandik."*

→ **Bu amendment İKİ iş taşır:** **(a)** paket yönetimi (K1–K13) · **(b)** mevcut Mutfak ekranının **görsel kalite yükseltmesi** (K14–K16). (b) "sonra güzelleştirilir" diye bırakılmaz; kilitli karardır. Aksi halde implementer işlevi yapar, görünümü olduğu gibi bırakır ve talep karşılanmamış olur.

**Netleştirme çatalları (bu oturumda soruldu, hepsi BAĞLAYICI):**

| # | Çatal | KARAR | Etki |
|---|---|---|---|
| **S1** | "Teslim edildi" doğrudan mı, onaylı mı? | **ONAY ADIMI konur.** "Teslimata çıktı" onaysız | K6 |
| **S2** | Kutucukları kim görür? | **HERKES** (admin/cashier/waiter/kitchen) | K3, K5 |
| **S3** | Butonlara kim basabilir? | **HERKES — garson ve mutfak dahil.** Ürün sahibine bunun bir **yetki genişletmesi** olduğu ve `security-reviewer` gerektirdiği söylendi, onayladı | K5 |
| **S4** | "arama butonu" ne demek? | **Müşteriyi TELEFONLA ARAMA** (liste filtreleme DEĞİL) → `tel:` ile çevirici açılır | K8 |

**S1'in gerekçesi ürün sahibine açıklandı ve kabul edildi:** `delivered` geçişi **ödeme satırı yazar ve adisyonu kapatır** — `apps/api/src/routes/orders.ts:998` kod yorumu birebir: *"delivered = paid + payments insert tx-içi"*. Yani bu buton bir **para hareketi** tetikler. Telefonda yanlış dokunuş olasılığı fare/dokunmatik-kasa ekranına göre belirgin biçimde yüksektir; web'de onay olmaması, web'in farklı bir dokunma-hata profili olmasındandır. Onay adımı bir bürokrasi değil, **veri bütünlüğü önceliğinin** (öncelik sırası #2) telefon yüzeyine uyarlanmasıdır.

**Kod-doğrulanmış tespitler (varsayım değil, kaynak):**

| Tespit | Kanıt |
|---|---|
| Aşama ucu bugün 2 role kapalı | `orders.ts:1003-1006` — `PATCH /orders/:id/takeaway-stage`, `authorize(['admin','cashier'])` |
| Geçişler yalnız ileri yön, sıralı | `orders.ts:1029-1039` — `out_for_delivery ← preparing`, `delivered ← out_for_delivery`; dışı **409 `INVALID_TRANSITION`** |
| `delivered` para yazar | `orders.ts:998` yorumu + ADR-017 §1 |
| **Açık paket listesi ucu ZATEN 4 role açık** | `orders.ts:851-859` — `GET /orders?type=takeaway&status=open`, `authorize(['admin','cashier','waiter','kitchen'])`; yorum ADR-008 §1'e atıf yapıyor |
| Liste satırı **telefon içermez** | `apps/web/src/features/orders/api.ts:546-555` `OpenTakeawayOrderRow` = `id, orderNo, customerId, customerName, totalCents, takeawayStage, plannedPaymentType, createdAt` — **`customerPhone` YOK** |
| Sipariş **detayı** telefon içerir ve 4 role açık | `packages/shared-types/src/order.ts:489` `customerPhone` · `orders.ts:2994-2996` `GET /orders/:id` `authorize([... 'waiter','kitchen'])` → **`kitchen` bugün bile müşteri telefonunu bu uçtan okuyabiliyor** |
| Web muadili | `TakeawayOrderCard.tsx` (aşama şeridi + müşteri adı + tutar + aşama etiketi) + `OpenTakeawayOrdersPanel.tsx` (socket `orders.created`/`statusChanged`/`cancelled` → invalidate) |
| Mobil KDS tazeleme deseni | `apps/mobile/src/features/kitchen/queries.ts:28` — `refetchInterval: isFocused ? 30_000 : false` |
| Mobil mutfak ekranı bugün tek ekran-aksiyonlu | `KitchenScreen.tsx:277-280` — rol-koşullu "Paket Sipariş" FAB'ı (ADR-039 K10.2) |

**Kapsam kilidi beyanı — dürüst cevap.** *"v3'te var mıydı?"* → **HAYIR**; v3'ün mobil uygulaması yoktu, paket aşamaları kasa PC'sinden yönetilirdi. *"v5.0 MVP listesinde mi?"* → **HAYIR**; ADR-039 S2=(a) ile Faz 1 kapsamından **bilinçle çıkarıldı**. Dolayısıyla bu iş **"ertelenmiş parite kapatma" DEĞİL, yeni kapsamdır** — v3'te bir muadili hiç olmadı; kapatılan şey v3 paritesi değil, **ADR-039'un kendi Faz 2'sidir**. Bu ayrım önemlidir: "v3'te vardı" gerekçesi burada kullanılamaz. ⚠️ **Architect önerisi:** iş **v5.1 backlog'una** aittir; MVP kapanışını bekletmemelidir. Ürün sahibi *"şimdi"* derse bu bir MVP genişlemesidir ve amendment o genişlemenin kaydıdır — sessiz değildir. **Sıralama kararı ürün sahibinindir.**

---

#### Kararlar — (a) paket yönetimi: K1–K13 · (b) görsel kalite: K14–K16

##### K1 — Mutfak ekranı **iki sekmeye** bölünür: **Siparişler** (mevcut KDS) · **Paket** (yeni). Alt navigasyon **4 sekmede kalır**.

- Ekran-içi segmented control / iki buton: `t('kitchen.tabs.orders')` = "Siparişler", `t('kitchen.tabs.takeaway')` = "Paket". Yeni **alt-nav sekmesi açılmaz** (ADR-026 Amd5 alt nav'ı 4'te sabitledi; ADR-039 K12.10 korunur).
- Sekme durumu ekran-yerel'dir; derin bağlantı (deep link), route parametresi veya kalıcılık **yok** — uygulama her açılışta "Siparişler"de başlar.
- **Sekme etiketi ("Mutfak") DEĞİŞMEZ** (ADR-039 K10.6 korunur). "Mutfak / Paket" yeniden adlandırma ayrı bir bilgi-mimarisi kararıdır ve talep edilmedi.

##### K2 — **"Siparişler" sekmesi BİT-BİT DEĞİŞMEZ.** (Kilit madde — bu olmadan amendment onaylanmaz.)

Mevcut KDS görünümü içerik, sıralama (ADR-026 Amd6 parti-bazlı satırlama + en-yeni-üstte), kart yerleşimi ve **aksiyonsuzluğu** ile aynen kalır. Somut olarak KDS kartlarına **eklenmeyecekler**: dokunma, uzun basma, kaydırma, durum butonu, "hazır" işaretleme, kalem-durumu yazma (`PATCH /orders/:o/items/:i/status` **hâlâ çağrılmaz**). Mevcut "Paket Sipariş" FAB'ı (ADR-039 K5.0) **yerinde kalır** ve rol-koşulluluğu (`kitchen` görmez) **korunur** — hangi sekmede render edileceği K11'de.

##### K3 — Veri kaynağı: **mevcut** `GET /orders?type=takeaway&status=open`. **YENİ ENDPOINT YAZILMAZ.**

- Web paneli bu ucu kullanıyor (`api.ts:601-603`) ve uç **zaten 4 role açıktır** (`orders.ts:859`) → **liste tarafında RBAC değişikliği GEREKMEZ**, S2 ("kutucukları herkes görür") **bugünkü yetkiyle karşılanır**.
- KDS ucu (`KDS_ORDERS_KEY`) **bu iş için kullanılmaz**: KDS projeksiyonu kalem/gönderim merkezlidir, `takeawayStage` ve tutar odaklı bir kart üretmez. İki ayrı amaç, iki ayrı mevcut uç — **hiçbiri yeni**.
- `OpenTakeawayOrderRow` alanları **değişmez**; `packages/shared-types` ve `apps/api` projeksiyon diff'i **BOŞ** olmalıdır (K8'in doğal sonucu).
- Mobilde ayrı query key: `['orders','takeaway','open']` (web'in `TAKEAWAY_OPEN_KEY`'i ile kavramsal eş; kod paylaşılmaz).

##### K4 — Kart: web `TakeawayOrderCard`'ın **mobil-doğru karşılığı**; web bileşeni mobile taşınmaz.

- Gösterilen alanlar web ile **aynı bilgi kümesi**: aşama rengine göre sol şerit · müşteri adı (yoksa `takeaway.actions.fallbackCustomer`) · sipariş no · tutar · aşama etiketi · saat.
- Web'in kart-içi 3-nokta menüsü (**yazdır / iptal**) mobile **GELMEZ** (K13.2).
- Dokunma hedefleri ≥ 52pt (ADR-026); üç buton (Teslimata çıktı · Teslim edildi · Ara) telefon genişliğinde taşmadan sığmalı — sığmazsa çözüm **metni kısaltmak değil**, ikon+metin dikey düzen (ADR-026 Amd4 taşma dersleri).
- **Yeni bir "paket sipariş" tipi/şeması icat edilmez**; kart `OpenTakeawayOrderRow`'u tüketir.

##### K5 — RBAC: `PATCH /orders/:id/takeaway-stage` → `['admin','cashier','waiter','kitchen']`. **Bu bir yetki genişletmesidir ve para yüzeyine dokunur.**

**K5.1 — Karar (S3).** Uç 4 role açılır. Tek mekanizma `authorize`'dır (ADR-034); **yeni izin sistemi, rol türevi veya ABAC dallanması icat edilmez**. Diff = `orders.ts:1006` satırında diziye iki string eklemek.

**K5.2 — Açıkça kayda geçen sonuç (GİZLENMİYOR).** `delivered` geçişi ödeme satırı yazar (`orders.ts:998`). Dolayısıyla bu karardan sonra bu roller dolaylı olarak `payments` satırı yaratabilir ve adisyon kapatabilir hâle gelir.

> **⚠️ DÜZELTME (2026-09-27, implementasyon sırasında koddan doğrulandı).** Bu paragrafın ilk hâli *"Bugün bu iki rol hiçbir yoldan ödeme yazamıyor"* diyordu — **`waiter` için YANLIŞ.** `POST /payments` (`apps/api/src/routes/payments.ts:61`) bugün `['admin','cashier','waiter']`; garson **halihazırda doğrudan ödeme yazıyor** (ADR-014 dünyası, masa tahsilatı). Ayrıca `POST /orders/:id/print-bill`, kalem ekleme/taşıma vb. de garsona açık.
>
> **Doğru tablo:** bu amendment'ın getirdiği **yeni** maruziyet **yalnız `kitchen` rolüdür.** `waiter` için ödeme yazma yeteneği açısından **hiçbir şey değişmiyor** — yalnız aynı yeteneğe ikinci bir tetikleyici (aşama butonu) eklenir. Güvenlik tablosu, amendment'ın ilk taslağının söylediğinden **daha iyidir**; ödünleşim gerçektir ama yarısı zaten mevcuttu.
>
> `kitchen` için ise ifade aynen geçerli: bugün hiçbir yoldan ödeme yazamıyor, bu karardan sonra `delivered` üzerinden yazabilecek. Architect'in `kitchen`'ı hariç tutma önerisi (alternatif D) ürün sahibi tarafından reddedildi — kayıtlıdır.

Bu, ADR-002 §6 izin matrisinin ruhunda **gerçek bir değişikliktir** (özellikle `kitchen` için) ve "sadece bir buton" diye küçültülemez.
- **Özellikle `kitchen`**: mutfak terminali paylaşımlı, çoğu zaman oturumu **hiç kapatılmayan**, mutfak personelinin ortak kullandığı bir cihazdır. Ödeme yazma yetkisini oraya vermek, bu ADR'deki **en tartışmalı** maddedir. Architect'in önerisi `['admin','cashier','waiter']` idi (kitchen hariç, ADR-028/ADR-029 K deseniyle tutarlı); **ürün sahibi `kitchen` dahil dedi ve riski bildirilerek onayladı.** Karar ürün sahibinindir; bu paragraf 6 ay sonra "bu neden böyle?" sorusunun cevabıdır.
- **Neyin genişlemediği (sınır):** `POST /payments`, split ödeme, `void`, `comp`, iptal ve indirim uçları **dokunulmaz**. Garson/mutfak **tutar seçemez, kısmi ödeme yapamaz, ödeme silemez**; yalnız `delivered` geçişinin sunucu tarafında **kendi hesapladığı** planlanan ödemeyi tetikler. Yetki "ödeme almak" değil, **"teslim edildi demek"**tir; para satırı bunun sunucu-taraflı sonucudur.

**K5.3 — Var olan koruma hatları (değişmez):** ADR-014 Amd3 fazla tahsilat reddi · ADR-033 aynı-gün void (hata düzeltme yolu **açık kalır**) · ADR-041 RLS + `withTenant` (tenant sızması yok) · denetim kaydı `actor_user_id` ile **kim teslim etti** sorusunu cevaplar (K9).

**K5.4 — `security-reviewer`'ın bakacağı tam liste (ZORUNLU, bloke edici):**
1. `authorize` diff'i **yalnız** `takeaway-stage` rotasına dokunuyor mu; başka rotaya `'waiter'`/`'kitchen'` **sızmadı** mı (özellikle `POST /payments`, `/:id/void`, `/:id/comp`, `orders.ts:1765` `PATCH /:id`).
2. Geçiş tablosu (`orders.ts:1033-1036`) **değişmemiş** mi — geri yön veya `preparing → delivered` kısayolu açılmamış olmalı (ADR-017 Amd2 sıralı akış).
3. `delivered`'ın yazdığı ödeme tutarı **istemciden gelmiyor** olmalı (gövde yalnız `stage`; `UpdateTakeawayStageInputSchema` genişletilmemiş).
4. `kitchen` rolünün ödeme yazabilir hâle gelmesi **kabul edilmiş risk**tir — bulgu olarak yazılır, blocker değildir; **blocker olan, sınırların aşılmasıdır** (1-3).
5. KVKK: telefon numarasının nerede göründüğü/loglandığı (K8).
6. ADR-002 §6 matris dokümanı ve `packages/shared-types/src/permissions.ts` yorumları gerçekle uyumlu mu (K12).

##### K6 — "Teslim edildi" **onaylıdır**; "Teslimata çıktı" **onaysız** ve doğrudandır (S1).

- **Mekanizma: `Alert.alert` (RN yerel onay diyaloğu).** İki butonlu: *"Vazgeç"* (cancel stili) · *"Teslim Edildi"* (destructive/varsayılan). Metin para gerçeğini söyler: `t('takeaway.confirmDelivered.body')` ≈ *"Sipariş teslim edildi olarak işaretlenecek ve adisyon kapatılacak. Ödeme kaydı oluşturulur."*
- **Neden `Alert.alert`, neden özel Modal değil:** özel modal içinde toast **GÖRÜNMEZ** ve yerleşim tuzakları vardır ([[feedback_rn_modal_layout_traps]]); `Alert.alert` platform-yerel, klavye/güvenli-alan sorunu olmayan, tek satırlık ve **test edilebilir** (mock'lanabilir) bir yüzeydir. Sonuç geri bildirimi (başarı/hata) **Alert kapandıktan sonra** ekran seviyesinde toast ile verilir → modal-içi-toast tuzağına hiç girilmez.
- **Satır-içi iki-adımlı buton ("Teslim edildi" → "Emin misin?" dönüşümü) REDDEDİLDİ:** yoğun saatte yarım kalmış ara durum bırakır, listeye/poll'e (K9) bağlı yeniden render'da sessizce sıfırlanır ve ekran okuyucuya anlaşılmaz gelir.
- **"Teslimata çıktı" neden onaysız:** para yazmaz, geri alınabilir bir operasyonel işarettir ve kuryeyi bekleten adım budur — sürtünme eklemek yoğun saatte iş akışını keser (öncelik #3).

##### K7 — Kart-seviyesi aksiyon kuralı: delik **paket kartlarında**, KDS kartlarında **değil**. Eksen ayrımı açıkça kayda geçer.

ADR-026 Amd5 K7'nin koruduğu değer birebir şudur: *"aşçı KDS durumu güncellemiyor, garson yanlışlıkla KALEM durumu değiştirmesin."* Yani korunan eksen **kalem hazırlık durumu**dır (`order_items.status`). Bu amendment'ın getirdiği aksiyonlar **sipariş-seviyesi paket aşaması**dır (`orders.takeaway_stage`) — **farklı tablo, farklı durum makinesi, farklı ekran, farklı iş akışı.**

| Yüzey | Durum ekseni | Bu amendment sonrası |
|---|---|---|
| **KDS kartları** ("Siparişler" sekmesi) | `order_items.status` (kalem hazırlığı) | **DEĞİŞMEZ** — aksiyon yok, dokunma yok, kaydırma yok (K2) |
| **Paket kartları** ("Paket" sekmesi) | `orders.takeaway_stage` (teslimat aşaması) | **aksiyonlu** — 3 buton (K4) |

> **Sızma yasağı (gelecek okuyucuya):** bu delik **eksene bağlıdır, ekrana değil.** "Mutfak ekranındaki kartlar artık aksiyon alabiliyor" çıkarımı **YANLIŞTIR**. Kalem hazırlık durumunu KDS kartından değiştirme talebi gelirse, o **ayrı bir amendment**tır ve ADR-026 Amd5 K7'nin asıl gerekçesiyle yüzleşmek zorundadır.

##### K8 — "Ara" butonu: `tel:` ile çevirici açılır. **Numara ekranda GÖSTERİLMEZ; tembel çekilir.**

**K8.1 — Numara nereden gelir.** Açık-paket listesi satırı **telefon içermez** (`api.ts:546-555` — kod-doğrulandı). Butona basıldığında **mevcut** `GET /orders/:id` çağrılır (`orders.ts:2994`, 4 role açık) ve yanıttaki `customerPhone` (`order.ts:489`) kullanılır. `customer_phones` tablosuna **doğrudan sorgu yoktur**; primary telefon seçimi sunucunun mevcut projeksiyon mantığına bırakılır (değiştirilmez).
- **`OpenTakeawayOrderRow`'a `customerPhone` EKLENMESİ REDDEDİLDİ:** her liste yenilemesinde (30 sn'de bir, K9) **tüm** açık siparişlerin telefon numaraları cihaza iner ve React Query cache'inde durur. Tembel çekim, KVKK **veri minimizasyonu** ilkesinin doğrudan uygulamasıdır: numara **yalnız arama niyeti belirdiğinde**, **tek sipariş için** ağa çıkar. Ek maliyet tek bir istektir; kullanıcı zaten çevirici ekranına gidiyor.

**K8.2 — Numara ekranda gösterilmez (KVKK duruşu).** Kartta **müşteri adı** görünür (ADR-015 Amd11 K1 + mevcut KDS deseni ile tutarlı: ad maskesiz gösteriliyor), **telefon numarası görünmez** — ne açık ne maskeli. Numara butonun **davranışına gömülüdür**: basınca telefonun kendi çevirici ekranı açılır ve numarayı **orada** gösterir.
- **Gerekçe:** ad ile numara aynı risk sınıfında değildir. Ad, siparişi ayırt etmek için **operasyonel olarak gerekli**dir. Numara ise yalnız **aramak** için gereklidir ve arama eylemi onu zaten görünür kılar. Ekranda kalıcı olarak durması, mutfak tezgâhındaki paylaşımlı cihazda **gereksiz ifşa** (omuz üstünden okuma, ekran görüntüsü) yaratır. **Minimum gerekli veri, minimum süre.**
- **Numara loglanmaz** (ADR-039 K8'in aynı ruhu + CLAUDE.md Caller ID yasağı). Sentry breadcrumb/extra'ya **girmez** (ADR-040 `pii.ts` scrubbing kapsamı doğrulanır).

**K8.3 — Numara yoksa.** `customerPhone === null` → "Ara" butonu **devre dışı** (disabled) render edilir, gizlenmez. Gizlemek "buton nerede kayboldu?" sorusu doğurur; devre dışı buton durumu açıklar. Erişilebilirlik etiketi sebebi söyler (`t('takeaway.actions.callUnavailable')`).

**K8.4 — `Linking.openURL('tel:<numara>')`.** Yeni native modül **yok**, yeni izin (permission) **yok** → OTA kapsamı korunur (K12). `canOpenURL` başarısız olursa (tablet/telefon-olmayan cihaz) satır-içi/ekran-seviyesi bilgi mesajı; **çökme yok**. Numara `tel:` URI'sine yazılmadan önce sanitize edilir (boşluk/parantez/tire ayıklanır) — aksi halde bazı cihazlarda çevirici boş açılır.

##### K9 — Aşama mutasyonu: 409 **iyi huylu yarıştır**. Kırmızı hata değil **bilgi-toast + tazele**.

- ADR-017 Amd2 deseni (prod 2026-09-12, [[project_bug_takeaway_stage_save_failed]]) mobilde **birebir korunur**: başka bir cihaz aşamayı ilerlettiyse `409 INVALID_TRANSITION` gelir; bu bir **arıza değil**, aynı işi iki kişinin yapmasıdır. UI: nötr/bilgi tonlu toast (`t('takeaway.stage.alreadyAdvanced')`) + listeyi **tazele**. Kırmızı hata toast'ı **yasaktır** — kullanıcıyı "bir şey bozdum" hissine sokar.
- `404 ORDER_NOT_FOUND` / `400 NOT_TAKEAWAY` → gerçek hata, standart hata toast'ı (ADR-006 zarfı).
- **Buton çift-basma koruması:** mutasyon uçarken buton devre dışı; aynı sipariş için eşzamanlı ikinci istek gönderilmez.
- **Idempotency key GEREKMEZ** — durum makinesi ileri-yön-tek-adım olduğu için geçiş **doğal olarak idempotent-güvenli**dir (ikinci istek 409 alır, çifte ödeme yazmaz). Bu, `orders.ts:1033-1039`'un mevcut garantisidir; yeni bir mekanizma icat edilmez.

##### K10 — Tazeleme: **mevcut mobil desen** (30 sn poll + focus-refetch + mutasyon sonrası invalidate). **Socket aboneliği bu amendment'ta YOK.**

- Paket listesi query'si KDS ile aynı deseni kullanır (`queries.ts:28`): `refetchInterval: isFocused ? 30_000 : false` + focus-refetch (ADR-026 Amd1). Odakta değilken poll **yok** (pil/veri).
- Mutasyon başarısında **ve** 409'da liste **hemen** invalidate edilir (`['orders','takeaway','open']`) → kullanıcı sonucu beklemeden görür.
- **Web'in socket desenini (`orders.created`/`statusChanged`/`cancelled` → invalidate) mobile taşımak bu amendment'ta YAPILMAZ.** Gerekçe: mobil socket katmanı bugün masa tahtası + KDS dürtmesi için kurulu; yeni bir olay ailesine abone olmak realtime kontrat yüzeyi açar ve bu kontrat bu projede **sessizce kırılabilen** bir yüzeydir ([[feedback_realtime_contract_dead_untested]], [[feedback_realtime_reconnect_replay]]). 30 sn gecikme paket teslimat aşaması için **yeterlidir** (kurye dakikalar mertebesinde hareket eder). Socket'e geçiş, ihtiyaç kanıtlanırsa **ayrı iş**.
- **Sekme değiştirme davranışı:** "Paket" sekmesi aktif değilken query `enabled: false` — görünmeyen liste için ağ trafiği üretilmez (web'in `enabled` parametresiyle aynı felsefe).

##### K11 — Rol görünürlüğü ve FAB'ın yeri.

- **Kutucuklar (kartlar): tüm roller** (S2) — mevcut uç yetkisiyle zaten böyle (K3).
- **Aşama butonları: tüm roller** (S3) — K5 ile sunucu tarafı hizalanır. **UI'da rol-koşullu gizleme YOK**; gizlemek yetki değildir ve burada yetki gerçekten herkeste.
- **"Paket Sipariş" FAB'ı (ADR-039 K5.0):** **"Paket" sekmesinde** render edilir, "Siparişler" sekmesinde **render edilmez**. Gerekçe: FAB paket dünyasına aittir; mekânsal tutarlılık artar (ADR-039 K5.0.2'nin argümanı iki-sekme dünyasında **daha güçlü** olur). **Rol koşulu aynen korunur** — `kitchen` FAB'ı görmez, rol bilinmezken gizli (ADR-039 K10.2/K10.4). Boş listede de görünür (K5.0.5) ve liste alt dolgusu FAB'ı hesaba katar (K5.0.4).
- **Kardeş artefakt borcu:** `KitchenScreen.tsx` JSDoc'u (ADR-039 DoD 10c ile bir kez düzeltilmişti) **yeniden** güncellenmeli — artık "ekran seviyesinde yalnız FAB" ifadesi de yanlıştır ([[feedback_adr_sibling_drift]]).

##### K12 — Migration YOK · şema YOK · yeni audit olayı YOK · yayın OTA.

- **Migration yok:** `orders.takeaway_stage`, CHECK'ler, `payments` şeması **mevcut ve yeterli**. `packages/db` **dokunulmaz**; `db-migration-guard` yine **çağrılır** ve "migration gerekmiyor" kararını bağımsız teyit eder.
- **Yeni audit olay tipi yok:** aşama geçişi ve `delivered`'ın ödeme satırı zaten `actor_user_id` ile denetleniyor. `AuditEventTypeSchema` + `ALLOWED_KEYS` üçlü kontratına (ADR-024) dokunulmaz. **Ama:** "hangi rol teslim etti" sorusu artık **anlamlı** hâle geldiği için, mevcut kaydın actor'ü içerdiği DoD'de **doğrulanır** (yeni alan eklemeden).
- **`permissions.ts` / ADR-002 §6:** ADR-034 gereği `authorize` **tek mekanizmadır**; `orders.takeawayStage` gibi **yeni bir permission key icat edilmez**. Ancak `packages/shared-types/src/permissions.ts` içindeki rol yorumları ve ADR-002 §6 matrisi **dokümantasyon olarak** gerçekle çelişmemelidir → yorum/matris satırı güncellenir (kod davranışı değişmez). Bu bir kardeş-artefakt borcudur, mekanizma değişikliği değil.
- **Yayın:** saf JS/TS, yeni native modül/izin yok → **OTA (EAS Update)** kapsamında (ADR-031 Amd2). **Sıra: sunucu (K5 `authorize`) ÖNCE deploy edilir, istemci sonra.** Ters sıra garsonun/mutfağın **403 duvarına** toslaması demektir. Her yayında `eas channel:view` ile kanal→branch doğrulanır ([[feedback_eas_update_channel_branch]]).

##### K13 — Kapsam DIŞI (bu amendment NE YAPMAZ) — **net sınır**

1. **Mobilde paket siparişini DÜZENLEME** (kalem ekle/çıkar, adet, fiyat override, müşteri/adres değiştirme) — **YOK.**
2. **Mobilde paket siparişini İPTAL etme** — **YOK.** (Web kartındaki 3-nokta menüsü mobile gelmez.)
3. **Mobilde paket fişi YAZDIRMA / yeniden bastırma / hedef yazıcı seçimi** — **YOK** (ADR-032 Amd4 K8.2 korunur).
4. **Mobilde paket siparişine ÖDEME ALMA** (hızlı öde, split, tutar girişi) — **YOK.** `delivered`'ın sunucu-taraflı planlanan ödemesi dışında hiçbir para yolu açılmaz.
5. **Geri yön aşama geçişi / `delivered` geri alma** — **YOK.** Hata düzeltme yolu ADR-033 void'dir ve **web/kasada** kalır.
6. **`preparing → delivered` kuryesiz kısayol** — **YOK** (ADR-017 Amd2 sıralı akış; Amd1 zaten geri alınmıştı).
7. **KDS kartlarına aksiyon** (kalem durumu, "hazır", dokunma, kaydırma) — **YOK** (K2/K7).
8. **Liste arama/filtreleme/sıralama seçici** — **YOK.** "Arama butonu" = telefonla arama (S4); metin arama talep edilmedi.
9. **Telefon numarasının ekranda gösterilmesi** (açık veya maskeli) — **YOK** (K8.2).
10. **WhatsApp / SMS / harita-navigasyon bağlantıları** — **YOK.** Yalnız `tel:`.
11. **Teslimat adresinin kartta gösterilmesi** — **YOK** (web kartında da yok; PII yüzeyi genişletmez).
12. **Kurye atama / kurye alanı / teslimat süresi takibi** — **YOK.** Şemada yoktur; açmak ayrı ADR'dir.
13. **Yeni endpoint** (K3) · **yeni migration** (K12) · **yeni audit olayı** (K12) · **yeni alt-nav sekmesi** (K1) · **socket aboneliği** (K10) · **yeni native modül/izin** (K12).
14. **`delivery` sipariş tipi** — **YOK** (ADR-039 K12.7 korunur).

> **Not:** görsel revamp'ın (K14–K16) kendi kapsam kilidi **K16**'dadır. K13 işlevsel kapsamı kilitler, K16 görsel kapsamı.

---

### (b) Görsel kalite yükseltmesi — K14–K16

##### K14 — Mutfak ekranı görsel revamp'ı **bu amendment'ın kapsamındadır** ve ADR-026'nın **genişletilmesiyle** yapılır; yeni tasarım dili İCAT EDİLMEZ.

**K14.1 — Kapsam beyanı (dürüst cevap).** Bu **borç kapatmadır, yeni kapsam değildir** — ama borcun **yaşı** kayda geçer. ADR-026 mobil UI kalite çıtasını (dokunma hedefi, tema token'ları, taşma kuralları) tanımladı; ADR-026 Amd4 ("Mobil Görsel Tazeleme: tema token'ları + taşma fix'leri") bu tazelemeyi yaptı **ama Mutfak ekranı o dalganın dışında kaldı** — ekran o tarihte salt-okunur ikincil bir yüzeydi. ADR-026 Amd6 (parti-bazlı satırlama) listenin **veri modelini** düzeltti, **görsel dilini** değil. Yani ekran, kural kitabının gerektirdiği çıtaya **hiç çıkarılmadı**. Ürün sahibinin *"çok dandik"* tespiti doğrudur ve bir kalite borcunu işaret eder.
- *"v3'te var mıydı?"* → **Muadili yok** (v3 Electron masaüstüydü; mobil KDS yoktu). K15.4 bu boşluğu referans kararıyla çözer.
- *"v5.0 MVP'de mi?"* → Görsel iyileştirme MVP kalemi olarak **listelenmedi**; ancak ADR-026'nın çıtası MVP'nin parçasıdır. **Architect duruşu:** bu iş (a) ile **aynı PR'da** yapılmalıdır, çünkü ekran zaten iki sekmeye bölünüyor ve kart/başlık yapısı **zorunlu olarak** elden geçiyor — ayrı bir "sonra güzelleştirme" turu aynı dosyaları **ikinci kez** riske atar (ADR-039 Amd1'in *"canlı akışa ikinci kez dokunma"* dersi). **Ürün sahibi bunu ŞİMDİ istedi; kayda geçer.**

**K14.2 — Tasarım dili kaynağı.** Tüm değerler **mevcut tema modülünden** gelir: `colors` · `spacing` · `radius` · `typography`. **Ad-hoc hex / px / sihirli sayı YASAK.** Yeni bir görsel değer gerekiyorsa (ör. kart şeridi rengi) **token olarak tanımlanır**, bileşen içine gömülmez. Yeni bir tasarım sistemi, yeni bir bileşen kütüphanesi veya yeni bir ikon seti **getirilmez**.

**K14.3 — Ayar YOKTUR (zero-config).** Mutfak ekranı ayar istemeyen taraftır ([[feedback_simple_first_ui]]): eşik süresi, renk teması, yoğunluk/kompakt kipi, sıralama seçici gibi **hiçbir kullanıcı ayarı eklenmez**. Görsel sabitler **koda gömülüdür** (token). (K15.1 reddi sonrası zaten eşik kavramı kalmadı.) "Basit/gelişmiş iki seviye" ilkesinin bu ekrandaki karşılığı: **yalnız basit seviye vardır.**

##### K15 — Somut görsel kararlar (altı zayıflığın her biri için bağlayıcı karar)

**K15.1 — ⛔ REDDEDİLDİ (2026-09-26, ürün sahibi — kabul edilmeden önce).** Architect'in *"en kritik madde"* dediği aciliyet eskalasyonu **uygulanmayacaktır.**

> **Ürün sahibi gerekçesi (aynen):** *"mobilden bahsediyorsan böyle bir özelliğe gerek yok çünkü bu gerçek hayatta önemsiz bir şey."*
>
> **Kayda geçen değerlendirme:** Bu, tasarım muhakemesini değil **operasyonel gerçeği** temel alan bir karardır ve architect'in gerekçesini geçersiz kılar. Bu dükkânda mutfak ekranı aşçının önünde duran bir kuyruk listesidir; sipariş yaşını renkle eskale etmek, ekranı gören kişinin zaten bildiği bir şeyi tekrar eder. Emsal: **ADR-032 Amd3 K7** (fiş üstü istasyon etiketi) — orada da architect'in gerekçesi mantıklıydı ama ürün sahibi kâğıdı görünce kaldırttı; *"etiket bilgi taşımıyor, yalnız yer kaplıyordu."* Aynı sınıf karar.
>
> **Sonucu:** `styles.elapsed` **bugünkü gibi düz metin kalır**. Aciliyet kademesi, eşik dakikası, aciliyet rengi/token'ı, saat ikonu **YAZILMAZ**. Gelecekte biri "KDS'de aciliyet göstergesi eksik" derse: bu bilinçli bir karardır, tekrar önerilmesi için **ürün sahibinden yeni bir talep** gerekir.

~~Bugün `styles.elapsed` düz küçük metindir; 2 dakika ile 25 dakika **görsel olarak aynıdır**. Bu, bir KDS'de temel bir eksikliktir.~~
- ~~**Üç kademe** (normal · uyarı · gecikmiş), eşikler token'da; architect önerisi normal `< 10 dk` · uyarı `10–20 dk` · gecikmiş `> 20 dk`.~~ **UYGULANMAZ** — yukarıdaki red kararı.
- **⚠️ ADR-020 K8 (daltonik) — ayırt edicilik renge TEK BAŞINA yüklenemez.** Her kademe **en az iki** kanaldan sinyal verir: (1) **renk** (token), (2) **tipografik ağırlık/boyut** (gecikmişte bold + bir kademe büyük), (3) **kontur/ikon** (gecikmişte saat ikonu veya kontur; **dolgulu rozet değil**). **Emsal: mevcut "İLAVE" rozeti** (ADR-026 Amd6) bunu **doğru** yapıyor — kontur + metin, dolgu yok. Yeni kademe göstergeleri **aynı deseni izler**.
- Süre rozeti kartta **sabit bir konumda** durur (kaymaz) — göz tarama hattı bozulmaz.

**K15.2 — Kart: sol kenar şeridi + yükseltme (elevation).** Bugün kart düz beyaz kutudur (`backgroundColor: background`, `borderWidth: 1`, gölge yok, tür kodlaması yok).
- **Sol kenar şeridi** eklenir — **web muadilinin deseni** (`TakeawayOrderCard.tsx` aşama rengine göre sol şerit). Mobilde şeridin anlamı sekmeye göre değişir:
  - **"Paket" sekmesi: teslimat aşaması** (web ile birebir aynı anlam) — değişmedi.
  - **"Siparişler" sekmesi: SİPARİŞ TÜRÜ** (masa / paket). ⚠️ **K15.1 reddedildiği için revize edildi** — şerit ilk taslakta aciliyet kademesini kodluyordu; aciliyet kavramı tümden düştüğü için şerit burada **kartta zaten var olan** türü (masa vs paket) pekiştirir. Bu, mevcut ikonla (`restaurant-outline` / `bag-handle-outline`) **aynı bilgiyi ikinci bir kanaldan** verir — ADR-020 K8 ile uyumlu ve yeni bir anlam icat etmez. **Alternatif olarak şerit "Siparişler" sekmesinde hiç kullanılmayabilir**; implementer iki seçeneği kâğıt/cihaz üzerinde karşılaştırıp hci gate'e sunar ([[feedback_visual_decisions_render_real_output]] — görsel kararda gerçek çıktı üret).
  - ⚠️ Şerit **tek başına** bilgi taşımaz (ADR-020 K8) — her iki sekmede de kartta karşılığı olan bir **metin etiketi** bulunur.
- Hafif `elevation`/gölge + `radius` token'ı ile kartlar zeminden ayrışır; düz beyaz liste görünümü kalkar. **Kart içi ayırıcı çizgi enflasyonu yapılmaz** (gölge zaten ayırıyor).
- **"Siparişler" sekmesindeki kartlar görsel olarak değişir ama DAVRANIŞSAL olarak DEĞİŞMEZ** — K2/K7 aynen yürürlükte: dokunma, uzun basma, kaydırma, durum butonu **eklenmez**. **Bu ayrım kritiktir:** kart daha "tıklanabilir" göründüğü hâlde tıklanamaz olursa yanlış sinyal verir → gölge/şerit **aksiyon çağrısı gibi** tasarlanmaz (buton benzeri chevron, "detay" oku, ripple efekti **yok**).

**K15.3 — Tipografik hiyerarşi: üç net kademe.** Bugün başlık (lg/700), sipariş no (sm) ve süre (düz) benzer ağırlıktadır; göz nereye bakacağını bilmiyor.
- **Birincil:** masa adı / paket müşteri adı (en büyük, en ağır).
- **İkincil:** bekleme süresi ve paket kartında tutar. ⚠️ **K15.1 reddi sonrası revize:** bekleme süresi **tek biçimli** kalır — kademeye göre ağırlık/renk değişimi YOK. Yalnız bugünkü "düz küçük metin"den ikincil kademeye çıkar (okunabilir boyut + hizalı konum); eskalasyon değil, **hiyerarşi**.
- **Üçüncül:** sipariş no, saat, garson adı — küçük, düşük kontrast, **köşede**.
- Hepsi `typography` token'larından; ara boyut icat edilmez. ADR-004 Amd7'nin fiş tarafındaki **3-kademe hiyerarşi** felsefesiyle kavramsal olarak hizalıdır (kağıt değil ekran, ama aynı disiplin).

**K15.4 — Kalem satırları: mutfakta uzaktan okunan metin.** `itemQty` + `itemName` bugün minimum ayrışmayla duruyor; oysa bu, ekranın **asıl işlevsel içeriğidir**.
- Adet, isimden **belirgin biçimde** ayrışır: sabit genişlikli adet sütunu (rakamlar hizalanır, "12" ile "2" kaymaz) + isimden daha ağır.
- Ürün adı **en okunur** satır olur; porsiyon/özellik/not alt satırında **düşük kontrast** ve **girintili** (ADR-026 Amd3 satır-detayı kontratı **değişmez** — yalnız görsel ağırlıkları düzenlenir).
- Satır yüksekliği/`spacing` artırılır: mutfakta ekrana **kol mesafesinden** bakılır. **Ama** kartın ekrana sığan sipariş sayısını aşırı düşürmesi kabul edilemez → `hci-reviewer` gerçek cihazda **kaç kart göründüğünü** doğrular.

**K15.5 — Boş / yükleniyor / hata durumları.** Bugün ortalanmış düz metin (`retryButton` dışında tasarım yok).
- **Boş:** ikon + tek cümle açıklayıcı metin (`t('kitchen.empty.*')`), nötr tonda — "hata" gibi görünmez. "Paket" sekmesinin boş durumu **kendi metnini** taşır (`takeaway.panel.empty` **yeniden kullanılır**, kopya anahtar açılmaz).
- **Yükleniyor:** ilk yüklemede **iskelet (skeleton) kart** deseni veya mevcut spinner'ın hizalanmış hâli — **tercih implementer'ın**, ama ekran "boş mu, yükleniyor mu" belirsizliği bırakmaz (ADR-026 Amd2 soğuk-başlangıç dersi).
- **Hata:** ikon + kısa Türkçe açıklama + **≥52pt** "Yeniden dene" butonu; teknik hata metni kullanıcıya **basılmaz** (ADR-006 zarfı loglarda kalır).

**K15.6 — Başlık çubuğu: sekme çubuğuna dönüşür + kuyruk sayısı taşır.** Bugün düz `colors.slate` blok + tek metin; bilgi taşımıyor.
- İki sekme (K1) **bu çubuğa oturur**: segmented control deseni, her sekme hedefi **≥52pt**, aktif sekme **iki kanaldan** işaretlenir (dolgu/kontur **+** metin ağırlığı — ADR-020 K8).
- Her sekme etiketi **kuyruk sayısını** taşır: "Siparişler (7)" · "Paket (3)". Bu, ekranın en çok sorulan sorusunu (**kaç iş var?**) sekme değiştirmeden cevaplar. Sayı **0 ise parantez gösterilmez** (gürültü).
- **Sekme etiketi "Mutfak" alt-nav'da DEĞİŞMEZ** (K1); bu madde ekran-içi başlıkla ilgilidir.

**K15.7 — Referans kararı (v3 muadili YOK — kayıtlı kuralın dürüst istisnası).** [[feedback_v3_screenshots_reference]] *"ekranlar v3 muadilinden başlar + modern revamp; sıfırdan tasarım yasak"* der. **Burada v3 muadili yoktur:** v3 Electron masaüstüydü ve mobil KDS'i hiç olmadı. v3'ün masaüstü KDS'i de referans **alınamaz** — 24" ekran yerleşimi telefona çevrilemez (bu tam olarak ADR-039 alternatif A'nın reddedilme gerekçesidir).
- **KARAR — referans hattı, önem sırasıyla:** (1) **v5 web KDS ekranı + `TakeawayOrderCard`** (aynı ürünün aynı işlevi, canlıda kullanılıyor — *"aynı webdeki gibi bir kutucuk"* ürün sahibinin kendi cümlesidir); (2) **ADR-026 + Amd4 mobil tasarım dili** (token'lar, taşma kuralları, dokunma hedefleri); (3) **mevcut ekranın bilgi mimarisi** (hangi alan nerede duruyor — yerleşim korunur, **ağırlıkları** değişir).
- **Bu bir istisnadır ve gerekçelidir; "sıfırdan tasarım" serbestliği DEĞİLDİR.** Somut sınır: kart **hangi alanları** gösteriyorsa aynılarını göstermeye devam eder (yeni alan eklenmez, mevcut alan kaldırılmaz); değişen şey **görsel ağırlık, renk kodlaması, boşluk ve hiyerarşidir**. Alan kümesini değiştirmek ayrı bir karardır.

**K15.8 — RN tuzakları (kayıtlı dersler, baştan uygula).** [[feedback_rn_modal_layout_traps]]: modal **içinde** toast **görünmez** (K6 zaten `Alert.alert` seçti) · **yüzde yükseklik** sarmalayıcıda çalışmaz (iskelet/boş-durum yükseklikleri yüzdeyle verilmez) · `KeyboardAvoidingView` modal içinde **etkisizdir** (bu ekranda klavye yok, ama revamp sırasında "arama alanı ekleyelim" eğilimi doğarsa K13.8 yasağı hatırlanır). Alt güvenli alan + tab bar yüksekliği hesaba katılır (ADR-026 Amd5 K10 `edges` tuzağı).

##### K16 — Görsel revamp'ın SINIRI (scope-lock) — **Mutfak ekranı DIŞINDA hiçbir mobil ekrana dokunulmaz.**

1. **`TablesScreen` (Masalar), `OrderScreen` (Sipariş), `SalesScreen` (Satış), `SettingsScreen` (Ayarlar), `MainTabs` alt navigasyonu, `LoginScreen`** — **DOKUNULMAZ.** Diff'te bu dosyaların **değişmediği** grep-kanıtıyla gösterilir. Aksi halde iş **bütün mobil uygulamanın yeniden tasarımına** dönüşür ve gözden geçirilemez.
2. **Paylaşılan bileşenler** (`shared-ui`, mobil ortak bileşenler) — **değiştirilmez.** Mutfak ekranına özgü görsel ihtiyaç, **o ekranın** bileşenlerinde çözülür. Ortak bir bileşeni değiştirmek, dokunulmayacak ekranları **dolaylı olarak** değiştirir → yasak. **İstisna:** tema `colors`/`typography` **token EKLEMESİ** (ör. kart şeridi/gölge değerleri) — **mevcut token'ların değeri değiştirilmez**, yalnız yeni anahtar eklenir; diff'te bu kanıtlanır.
3. **Yeni ikon seti / font / animasyon kütüphanesi / bileşen kütüphanesi** — **YOK.** Mevcut ikon seti ve font kullanılır.
4. **Animasyon / geçiş efekti** — **YOK** (sekme değişimi hariç, o da varsayılan). Yanıp sönen "gecikmiş" uyarısı, pulse efekti, ses **YOK**: yoğun mutfakta dikkat kirliliği ve pil maliyeti.
5. **Karanlık kip (dark mode)** — **YOK.** Ayrı bir karardır.
6. **Ekran yönlendirme (landscape) / tablet yerleşimi** — **YOK.**
7. **Kartta gösterilen ALAN KÜMESİNİ değiştirmek** (yeni alan ekleme, mevcut alanı kaldırma) — **YOK** (K15.7). Değişen şey görsel ağırlıktır.
8. **Kullanıcı ayarı / tercih** (eşik, tema, yoğunluk, sıralama) — **YOK** (K14.3).
9. **Sıralama veya gruplama mantığını değiştirmek** — **YOK.** ADR-026 Amd6 (parti-bazlı satırlama + en-yeni-üstte) **aynen** korunur; revamp **yalnız görseldir**.
10. **Web KDS ekranına dokunmak** — **YOK.** Web referanstır, hedef değil.

---

#### Alternatifler (değerlendirilen ve reddedilen)

| Alternatif | Neden reddedildi |
|---|---|
| **A. Ayrı "Paket" alt-nav sekmesi (5. sekme)** | ADR-026 Amd5 alt navigasyonu 4 sekmede sabitledi; 5. sekme etiket taşması + dokunma hedefi daralması (Amd4 taşma dersleri). Ürün sahibi de *"mutfak kısmı 2 buton"* dedi — ekran-içi sekme |
| **B. Paket yönetimini `TablesScreen`'e koymak** | `TablesScreen` masa-merkezlidir; masasız sipariş türünü oraya koymak modeli bulanıklaştırır (ADR-039 K5.0.2 argümanı aynen geçerli) |
| **C. Aşama butonlarını yalnız `admin`+`cashier`'a bırakıp UI'ı herkese göstermek** | "Butonu görüyorum, basınca 403" = en kötü UX. Görünürlük ile yetkinin ayrışması kullanıcıyı yalana götürür. Ürün sahibi S3'te zaten herkese açılmasını istedi |
| **D. `kitchen` rolünü aşama butonlarından HARİÇ tutmak** (architect'in önerisi) | **Ürün sahibi tarafından reddedildi** (S3). Architect'in gerekçesi: mutfak terminali paylaşımlı ve oturumu açık kalan bir cihaz; oraya ödeme-yazma yetkisi vermek risk profilini belirgin biçimde yükseltir (K5.2). Risk bildirildi, ürün sahibi kabul etti. **Karar ürün sahibinindir** |
| **E. "Teslim edildi"yi onaysız yapmak (web paritesi)** | Telefonda yanlış dokunuş profili farklıdır ve bu buton **para yazar** (`orders.ts:998`). Öncelik #2 (veri bütünlüğü) #6'ya (geliştirme hızı/parite) baskındır. Ürün sahibi gerekçeyi görüp onay adımını onayladı (S1) |
| **F. Onay için özel RN `Modal`** | Modal içinde toast **görünmez** + yerleşim/klavye tuzakları ([[feedback_rn_modal_layout_traps]]). `Alert.alert` platform-yerel, mock'lanabilir, sıfır yerleşim riski (K6) |
| **G. Satır-içi iki-adımlı buton** ("Teslim edildi" → "Emin misin?") | Yarım kalmış ara durum poll/yeniden-render'da sessizce sıfırlanır; ekran okuyucuya anlaşılmaz; yoğun saatte kafa karıştırır (K6) |
| **H. Yeni endpoint: `GET /orders/takeaway/mobile-board`** | ADR-015 Amd10 K1 deseni: **YENİ ENDPOINT YOK**. Mevcut uç zaten 4 role açık ve web'in kullandığı kontrat — ikinci bir okuma yolu = iki projeksiyonun ayrışması |
| **I. KDS ucunu (`KDS_ORDERS_KEY`) paket listesi için kullanmak** | KDS projeksiyonu kalem/gönderim merkezlidir; `takeawayStage` + tutar odaklı kart üretmez. Uç zorlanırsa KDS kontratı paket ihtiyaçlarıyla kirlenir (K3) |
| **J. `OpenTakeawayOrderRow`'a `customerPhone` eklemek** | Her 30 sn'de tüm açık siparişlerin numarası cihaza inip cache'de durur. KVKK veri minimizasyonu ihlali; tembel tek-sipariş çekimi aynı işi **tek istek** maliyetiyle yapar (K8.1) |
| **K. Numarayı kartta görünür yazmak** (veya maskeli yazmak) | Operasyonel olarak **gerekli değil** — arama eylemi numarayı çeviricide zaten gösterir. Paylaşımlı mutfak cihazında kalıcı ifşa (omuz üstünden okuma, ekran görüntüsü) yaratır (K8.2) |
| **L. Web'in socket aboneliğini mobile taşımak** | Realtime kontratı bu projede sessizce kırılabilen bir yüzeydir ([[feedback_realtime_contract_dead_untested]]); 30 sn poll + focus-refetch + mutasyon-invalidate paket aşaması için yeterli. Kapsam dar tutulur (K10) |
| **M. 409'u kırmızı hata olarak göstermek** | ADR-017 Amd2'nin prod'da öğrenilmiş dersini geri alır: iyi huylu yarış kullanıcıya arıza gibi görünmemeli ([[project_bug_takeaway_stage_save_failed]]) |
| **N. Aşama geçişine geri-alma (rollback) eklemek** | Yeni bir durum-makinesi yönü + `payments` geri sarma = ADR-033 void dünyasının yeniden icadı. Hata düzeltme yolu **zaten var** ve kasada (K13.5) |
| **O. Web kartının 3-nokta menüsünü (yazdır/iptal) mobile taşımak** | Talep edilmedi; iptal para durumuna bağlı bir karardır (ADR-027 Amd2) ve yazdırma hedef-seçimi ADR-032 Amd4 K8.2 ile mobilde kapalı. Sessiz kapsam büyümesi (K13.2/K13.3) |
| **P. "Siparişler" sekmesinin DAVRANIŞINI da iyileştirmek** (sıralama, filtre, dokunma, kalem durumu) | CLAUDE.md cerrahi değişiklik kuralı: her değişen satır talebe izlenebilir olmalı. KDS davranışına dokunmak K7'nin eksen ayrımını bulanıklaştırır (K2/K16.9). **Not:** görsel iyileştirme ayrı bir eksendir ve K14–K15 ile **kapsamdadır** |
| **Q. Görsel revamp'ı ayrı bir PR'a / v5.1'e bırakmak** ("önce işlev, sonra güzellik") | Ekran bu işte **zaten** iki sekmeye bölünüyor; kart ve başlık yapısı zorunlu olarak elden geçiyor. Ayrı tur, canlı ekrana **ikinci kez** dokunmak demektir (ADR-039 Amd1'in yaşanmış dersi) ve pratikte "sonra" hiç gelmez. Ürün sahibi de **şimdi** istedi (K14.1) |
| **R. Aciliyeti yalnız RENKLE göstermek** (kırmızı/sarı/yeşil süre metni) | İki kez reddedildi: (i) **ADR-020 K8 daltonik kuralı ihlali** (ayırt edicilik en az iki kanaldan verilmeli); (ii) **aciliyet göstergesinin TAMAMI ürün sahibi tarafından reddedildi** (K15.1) — sorun gösterim biçimi değil, özelliğin kendisiydi |
| **S. Aciliyette 4+ kademe / sürekli renk gradyanı** | Telefon ekranında ve mutfak koşullarında ayırt edilemez; kullanıcı kademeleri öğrenemez. Üç kademe (normal/uyarı/gecikmiş) bilişsel olarak taşınabilir azami sayıdır (K15.1) |
| **T. Gecikmiş kartı yanıp söndürmek / ses çıkarmak** | Yoğun mutfakta dikkat kirliliği ve pil maliyeti; sürekli görünen bir uyarı kısa sürede **görmezden gelinir**. Statik ama güçlü görsel kodlama daha etkilidir (K16.4) |
| **U. Kartı dokunulabilir GÖRÜNTÜLEMEK** (chevron, ripple, "detay" oku) — görsel modernlik adına | Kart dokunulamaz kalıyor (K2/K7). Tıklanabilir görünüp tepki vermeyen yüzey, dandik görünmekten **daha kötüdür**: kullanıcı sistemi bozuk sanır (K15.2) |
| **V. v3'ün masaüstü KDS'ini görsel referans almak** | v3 Electron 24" ekran yerleşimidir; telefona çevrilemez — bu tam olarak alternatif A'nın (WebView) reddedilme gerekçesidir. Referans hattı K15.7'de karara bağlandı: **v5 web KDS + ADR-026 dili + mevcut bilgi mimarisi** |
| **W. Sıfırdan yeni bir mobil tasarım dili kurmak** (yeni token seti / bileşen kütüphanesi / ikon seti) | [[feedback_v3_screenshots_reference]] sıfırdan tasarımı yasaklar; ADR-026 zaten bir dil tanımlıyor. Yeni dil, dokunulmayacak ekranlarla **tutarsızlık** yaratır (K14.2/K16.3) |
| **X. Mutfak ekranına eşik/tema/yoğunluk AYARI koymak** | [[feedback_simple_first_ui]]: mutfak ekranı **ayar istemeyen** taraftır. Eşikler koda gömülü token'dır; ayar, yanlış yapılandırılmış bir KDS riski üretir (K14.3/K16.8) |
| **Y. Revamp'ı tüm mobil ekranlara yaymak** (tutarlılık adına) | İş bütün uygulamanın yeniden tasarımına dönüşür, gözden geçirilemez ve talebe izlenemez. K16.1 ile **kesin** sınır çizildi; başka ekranlar gerekiyorsa ayrı iştir |
| **Z. Ortak/paylaşılan bileşeni değiştirerek Mutfak ekranını iyileştirmek** | Dokunulmayacak ekranları **dolaylı olarak** değiştirir → K16.1'in sınırını sessizce aşar. Tek istisna: token **EKLEMESİ** (mevcut değer değiştirmeden) — K16.2 |

---

#### Güvenlik kapısı bulguları ve kararları (2026-09-27, implementasyon sırasında)

`security-reviewer` BLOCKER bulmadı; tutar sunucu-taraflı (`amount_cents = updated.total_cents`, gövde şeması yalnız `stage`), idempotency sağlam (koşullu UPDATE + `payments.idempotency_key = orderId` + `ON CONFLICT DO NOTHING`), `authorize` diff'i tek satır — başka rotaya sızma yok (`git diff origin/main` ile teyit). Dört bulgu karara bağlandı:

**G1 — `payments.created_by_user_id` bu yolda NULL'du (YÜKSEK) → DÜZELTİLDİ.** Normal ödeme yolu (`repositories/payments.ts`) aktörü set ediyor, `delivered` insert'i **etmiyordu**: "bu ödemeyi kim yazdı?" sorusu `payments` satırından cevaplanamıyordu (yalnız `audit_logs`'tan dolaylı). Uç 4 role açıldığı için hesap verebilirlik yüzeyi büyüdü → `updateTakeawayStage` imzasına `actorUserId` eklendi (interface + impl + çağrı), insert alanı dolduruyor. Migration gerekmedi. Negatif kontrol: alan `null` yapılınca test kırmızı.

**G2 — Müşteri telefonu `kitchen`'a sızıyordu (ORTA / KVKK, ADR-039 K10 çelişkisi) → MASKELENDİ.** Aşama ucunun yanıtı `toOrderResponseDto`'dur ve `customerPhone` içerir. Koddan doğrulanan bugünkü durum: mutfak `GET /orders/:id` üzerinden teslimat **adresini** zaten görüyor ama **telefonu görmüyordu** → maskelenmeden bırakılsa telefon mutfak için **YENİ** maruziyet olurdu (paylaşımlı, oturumu hiç kapanmayan terminal). **Ürün sahibi kararı: maskelenir.** `maskCustomerPiiForKitchen()` yalnız bu uçta uygulanır — DTO'nun diğer 5 çağrı yeri `kitchen`'a kapalı, maskeyi DTO'ya gömmek ölü dal olurdu. `customerPhone` + `deliveryAddressSnapshot` + `deliveryNote` → `null`; **`customerName` maskelenmez** (paketi doğru kişiye vermek için gerekli — KDS emsali ADR-015 Amd11 K1). **Ürün sonucu: mobil Mutfak/Paket sekmesinde "Ara" butonu `kitchen` rolünde GÖRÜNMEZ** — `/customers/*` uçlarının tamamı da mutfağa kapalı olduğundan numara hiçbir yoldan gelmiyor. Kuryeyi arayan zaten kasa/garson.

**G3 — Yanlış basılan "Teslim edildi" GERİ ALINAMIYOR (YÜKSEK) → kabul edildi, v5.1 backlog.** Koddan doğrulandı: paket ödemesi void edilemiyor (`PAYMENT_VOID_TAKEAWAY_UNSUPPORTED` — reopen yalnız `dine_in`), `cancelTakeawayOrder` yalnız `stage='preparing'`. Yani yanlış bir teslim işaretlemesi **admin dahil hiç kimse** tarafından geri alınamaz. ⚠️ Bu boşluk **bu amendment'tan ÖNCE de vardı** (kasa yanlış basarsa da geri alınamıyordu); amendment yalnız tek-yönlü kapının **kullanım sıklığını** artırıyor. **Ürün sahibi kararı: K6 onay adımı yeterli, geri alma yolu v5.1'e** (ADR-033'ün zaten ertelediği paket-void işi). Rollback yolunun `waiter`/`kitchen`'a kapalı olması korunur.

**G5 — `db-migration-guard` bulgusu: G1'in rapor yan etkisi (UYARI) → kabul edildi, rapora DOKUNULMADI.** Migration gerekmediği bağımsız teyit edildi (`payments.created_by_user_id` kolonu migration 022'de eklenmiş, nullable, FK `ON DELETE SET NULL`; `generated.ts` alanı zaten içeriyor → codegen drift yok). Ama G1 sonrası: `reports/user-performance.ts` bu kolonu `innerJoin` ile okuyor ve `u.role` **filtrelemiyor**; ödeme yazan satırları sabit `role: 'cashier'` etiketiyle döndürüyor. Yani paketi teslim eden **mutfak kullanıcısı "Kasiyer Performansı" listesinde görünmeye başlar.** ⚠️ Nüans: `POST /payments` garsona bugün de açık olduğundan **garson bu bölümde bugün de "kasiyer" etiketiyle görünüyor** — etiket kirliliği önceden var, bu amendment yalnız `kitchen`'ı ekliyor. Veri hatası DEĞİL (parayı gerçekten o kişi aldı), **etiketleme artefaktı**. Rapora dokunmak bu amendment'ın kapsam kilidi dışında (`u.role` filtresi eklemek garson ödemelerini de gizler = mevcut rapor semantiğini bozar; gerçek rolü döndürmek rapor kontratını — `'cashier' | 'waiter'` union'ı — değiştirir). **Karar: kayda geçer, düzeltme v5.1 adayı.** Geçmiş satırlar için backfill GEREKMEZ (rapor NULL aktörlü satırları zaten dışlıyor; doğru aktör yalnız `audit_logs`'tan tahmin edilebilirdi → spekülatif backfill riski > faydası).

**G4 — Hız sınırı yok (ORTA) → kabul edildi.** `/orders` ailesinde limiter hiç yok. Bu uçta risk düşük: state-gated + idempotent, kötüye kullanım "bir siparişi bir kez kapatmak"la sınırlı. Asıl zafiyet paylaşımlı mutfak terminalinin hiç kapanmayan oturumu — token sızarsa günün paket siparişleri sırayla `delivered`'a çekilebilir ve **G3 gereği geri alınamaz**. Kayda geçer; limiter + mutfak refresh-token TTL kısaltma **v5.1 adayı**, bu amendment'ın kapsamı değil.

#### Sonuçlar

- (+) **ADR-039 K6 asimetrisi kapanır:** garson paket siparişini hem açar hem aşamasını yürütür; "açtım ama listede göremiyorum / kapatamıyorum" eğitim borcu ortadan kalkar.
- (+) **Kasa darboğazı azalır:** kurye çıkışı ve teslim işaretlemesi için kasa PC'sine gitme zorunluluğu kalkar — talebin asıl amacı.
- (+) **Sunucu diff'i minimaldir ve grep'lenebilir:** tek satırda `authorize` dizisine iki string. Projeksiyon, DTO, zod şeması, `shared-types`, `packages/db`, print-agent, fiş akışı **hiç değişmez**.
- (+) **Yeni endpoint yok, yeni migration yok, yeni native yok** → OTA ile yayınlanabilir; geri alma = `git revert` + `pm2 restart pos-api` (+ OTA rollback), dakikalar.
- (+) **KVKK duruşu Faz 1'e göre DAHA sıkı:** telefon numarası ekranda gösterilmez ve tembel çekilir (K8) — yeni bir kalıcı PII yüzeyi açılmaz.
- (+) Mutfak ekranındaki iki-sekme ayrımı, bugün tek listede karışan iki farklı iş akışını (hazırlık kuyruğu vs. teslimat takibi) **görsel olarak ayırır** — KDS listesi de sadeleşir.
- (+) 409 yarış deseni ve `Alert.alert` tercihiyle, bu projede **zaten öğrenilmiş** iki ders (prod bug + RN modal tuzağı) baştan devreye alınır.
- (−) **⚠️ EN BÜYÜK ÖDÜNLEŞİM — RBAC genişletmesi, dürüstçe tam boyutuyla:** **`kitchen`** rolü, bu amendment'tan sonra **dolaylı olarak `payments` satırı yaratabilir ve adisyonu kapatabilir** hâle gelir (`delivered` = paid + payments insert, `orders.ts:998`). ⚠️ **K5.2 düzeltmesi (2026-09-27):** `waiter` için bu YENİ bir yetenek DEĞİL — `POST /payments` garsona bugün de açık (`payments.ts:61`); ona yalnız ikinci bir tetikleyici eklenir. ADR-002 §6 matrisinin "para yazma yalnız admin/cashier" varsayımı **zaten `waiter` için doğru değildi**; bu amendment onu `kitchen` için de kırar.
  - **En zayıf halka `kitchen`:** mutfak terminali **paylaşımlı**, oturumu genelde **hiç kapatılmayan**, tezgâh üzerinde duran bir cihazdır. Yanlış dokunuş veya kötü niyetli bir dokunuş, gerçekte teslim edilmemiş bir siparişi **ödenmiş** gösterebilir → gün sonu kasa ile fiili tahsilat **ayrışır**.
  - **Somut kötü senaryo:** sipariş kuryede iken biri "Teslim edildi"ye basar → ödeme satırı yazılır, adisyon kapanır → müşteri ödemezse veya sipariş iade olursa fark **Z-raporuna sızar** ve düzeltme ADR-033 void'i gerektirir (aynı-gün penceresiyle sınırlı).
  - **Kalan koruma hatları:** onay adımı (K6) yanlış dokunuşu **azaltır, engellemez** · ADR-014 Amd3 fazla tahsilatı reddeder · ADR-033 aynı-gün void düzeltme yolu **açıktır** · denetim kaydı `actor_user_id` ile **kimin** işaretlediğini söyler (hesap verebilirlik) · ödeme **tutarı istemciden gelmez**, sunucu hesaplar · `POST /payments` / void / comp / iptal uçları **kapalı kalır**.
  - **Bu risk bilinmiyordu denemez.** Architect `kitchen`'ın hariç tutulmasını önerdi (alternatif D); risk ürün sahibine açıkça bildirildi ve **onaylandı** (S3). **Karar ürün sahibinindir ve bilinçlidir.** Operasyonel telafi teknik değil **idaridir**: mutfak cihazında kendi kullanıcısıyla oturum · gün sonu Z-raporu ile fiili tahsilat karşılaştırması · anormal teslim işaretlemelerinin denetim günlüğünden (ADR-037) periyodik gözden geçirilmesi.
- (−) **ADR-026 Amd5 K7'nin kart-seviyesi aksiyonsuzluk kuralı ilk kez delinir** (K7). Eksen ayrımı (kalem durumu ≠ paket aşaması) sağlam bir çizgidir **ama ince bir çizgidir**; 6 ay sonra biri *"mutfak kartlarına da aksiyon var zaten"* diye KDS'e dokunmak isteyebilir. Tek savunma K7'deki eksen argümanı ve K2/K13.7'nin açık yasağıdır — **JSDoc aynı PR'da güncellenmezse bu savunma çürür** ([[feedback_adr_sibling_drift]]).
- (−) **Kapsam büyümesidir ve v3 paritesi gerekçesi YOKTUR** (Bağlam'daki beyan). MVP kapanışı bekliyorsa bu iş onu geciktirir; architect v5.1 önerir, sıralama kararı ürün sahibinindir.
- (−) **30 sn poll gecikmesi:** iki kişi aynı anda çalışırken kart bir süre eski aşamayı gösterir → 409 bilgi-toast'ı **beklenen** bir deneyim olur, nadir bir kaza değil. Socket'e geçiş ertelendi (K10, alternatif L).
- (−) **Üç buton + müşteri adı + tutar, telefon kartında yer darlığı** yaratır. Taşma riski gerçektir (ADR-026 Amd4 dersleri); `hci-reviewer`'ın özellikle bakması gereken nokta.
- (−) Mutfak ekranı artık **iki farklı zihinsel model** barındırır: aksiyonsuz kuyruk + aksiyonlu teslimat listesi. Sekme etiketi ("Mutfak") bu genişlemeyi hâlâ anlatmıyor (ADR-039 K10.6 gerilimi **derinleşir**) — kabul edilen, bilinçli.
- (−) "Ara" butonu için **ek bir ağ isteği** (tembel detay çekimi) gerekir; kopuk bağlantıda arama başlatılamaz. KVKK minimizasyonu için ödenen bilinçli bedel (K8.1).

**Görsel revamp (b) tarafı:**

- (+) **Bekleme süresi aciliyet eskalasyonu (K15.1), bu revamp'ın tek gerçek işlevsel kazancıdır**: bugün 2 dakika ile 25 dakika aynı görünüyor; bir KDS'de bu temel bir eksiklik. Gecikmiş sipariş artık **bakmadan** fark edilir → mutfak kuyruğunda gerçek operasyonel etki.
- (+) Kalem satırlarının okunurluğu artar (K15.4) — ekranın **asıl işlevsel içeriği** budur ve kol mesafesinden okunuyor.
- (+) Sekme başlıklarındaki kuyruk sayısı (K15.6), "kaç iş var?" sorusunu sekme değiştirmeden cevaplar.
- (+) ADR-026 Amd4 dalgasının **dışında kalmış** tek ekran kural kitabının çıtasına çıkar → mobil uygulama içi görsel tutarsızlık kapanır (K14.1).
- (+) Revamp (a) ile **aynı PR'da** yapıldığı için canlı ekran **bir kez** dokunulur; ikinci regresyon turu riski oluşmaz.
- (−) **Görsel iş, işlevsel işle aynı PR'da olduğu için diff büyür ve gözden geçirme zorlaşır.** Kabul edilen ödünleşim (alternatif Q); telafisi, `hci-reviewer`'ın PR'ı **iki ayrı eksende** (davranış / görünüm) denetlemesidir.
- (−) **"Siparişler" sekmesindeki kartlar görsel olarak değişir ama davranışsal olarak değişmez** (K15.2). Daha "zengin" görünen bir kartın tıklanamaz olması **yanlış sinyal** riski taşır; tek savunma K15.2'nin "aksiyon çağrısı gibi tasarlanmaz" kuralı ve `hci-reviewer` gate'idir.
- (−) **Satır yüksekliği/boşluk artışı, ekrana sığan sipariş sayısını düşürür.** Yoğun saatte daha çok kaydırma demektir. Gerçek cihazda kart sayısı doğrulanmadan bu ödünleşimin boyutu bilinmiyor (K15.4) → **`hci-reviewer`'ın ölçmesi gereken** nokta.
- (−) **Aciliyet eşiği belirsizliği KAPANDI** — K15.1 tümden reddedildiği için kalibrasyon sorunu, eşik token'ı ve "sürekli kırmızı ekran" riski ortadan kalktı. Kalan görsel iş kalibrasyon gerektirmeyen yapısal iyileştirmelerdir (hiyerarşi, şerit, gölge, boş durum).
- (−) **v3 referans kuralının bilinçli istisnasıdır** (K15.7). Muadili olmayan bir ekranda "modern revamp" tanımı kaçınılmaz olarak daha özneldir; K15.7'nin üç-katmanlı referans hattı ve K16.7'nin "alan kümesi değişmez" sınırı bu öznelliği daraltır ama sıfırlamaz.
- (−) Karanlık kip, landscape ve diğer ekranlar **kapsam dışı** (K16) → mobil uygulamada bir süre **iki kalite seviyesi** yan yana yaşar (Mutfak yenilenmiş, Masalar/Sipariş Amd4 seviyesinde). Kabul edilen; alternatif Y'nin reddi bunun bedelidir.

---

#### Definition of Done (implementer'a devir listesi)

**Sunucu**
1. `apps/api/src/routes/orders.ts:1006` — `authorize(['admin','cashier'])` → `authorize(['admin','cashier','waiter','kitchen'])`. **Başka hiçbir `authorize` satırı değişmez**; diff grep-kanıtıyla PR açıklamasına yazılır (K5.1/K5.4).
2. Geçiş tablosu (`orders.ts:1033-1036`), `UpdateTakeawayStageInputSchema` ve `delivered` ödeme yazma mantığı **DEĞİŞMEZ** (grep-kanıtı). Gövde yalnız `stage` taşır.
3. `packages/shared-types` diff'i **BOŞ** (permissions.ts **yorum** güncellemesi hariç — K12); `packages/db` diff'i **BOŞ**.
4. TS strict, `any` YOK.

**Mobil**
5. `KitchenScreen` ekran-içi iki sekme: "Siparişler" (mevcut) · "Paket" (yeni). Yeni alt-nav sekmesi YOK.
6. **"Siparişler" sekmesi regresyon kanıtı:** KDS render kodu ve `renderOrder` gövdesi **değişmemiş**; kalem-durumu ucu **çağrılmıyor** (grep-kanıtı — K2/K13.7).
7. Paket listesi: **mevcut** `GET /orders?type=takeaway&status=open` (yeni uç YOK); query key `['orders','takeaway','open']`; `enabled` = "Paket" sekmesi aktif; `refetchInterval: isFocused ? 30_000 : false` + focus-refetch (K10).
8. Kart: aşama şeridi + müşteri adı + sipariş no + tutar + aşama etiketi + 3 buton; hedefler ≥52pt; taşma yok (K4).
9. "Teslimata çıktı" → doğrudan `PATCH .../takeaway-stage {stage:'out_for_delivery'}`; buton yalnız `preparing` aşamasında etkin.
10. "Teslim edildi" → **`Alert.alert` onayı**; yalnız `out_for_delivery` aşamasında etkin; onay metni ödeme sonucunu **söyler** (K6). Geri bildirim Alert kapandıktan **sonra** ekran-seviyesi toast (modal içi toast YASAK — [[feedback_rn_modal_layout_traps]]).
11. "Ara" → `GET /orders/:id` ile `customerPhone` tembel çekimi → `Linking.openURL('tel:<sanitize>')`. **Numara hiçbir yerde render edilmez**; `null` ise buton **disabled** (K8).
12. 409 `INVALID_TRANSITION` → **bilgi** toast + liste invalidate (kırmızı hata YASAK). 404/400 → standart hata zarfı (K9).
13. Mutasyon uçarken buton devre dışı (çift-basma koruması); başarıda liste invalidate.
14. "Paket Sipariş" FAB'ı **"Paket" sekmesine** taşınır; **rol koşulu korunur** (`kitchen` görmez, rol `null` iken gizli); boş listede görünür; alt dolgu FAB'ı hesaba katar (K11).
15. i18n: tüm yeni metinler mobil `tr.json`'a; `takeaway.*` mevcut anahtarları **yeniden kullanılır**; hardcoded string YOK.
16. Telefon numarası **loglanmaz / Sentry'ye gitmez** — ADR-040 `pii.ts` scrubbing kapsamı bu alan için doğrulanır (K8.2).

**Test**
17. `apps/api` RBAC: `PATCH /orders/:id/takeaway-stage` → `waiter` **200**, `kitchen` **200**, anonim **401**. Fix'siz **kırmızı** yazılıp yeşile döndürülür.
18. **`apps/api` sessiz-genişletme regresyonu (kritik):** `waiter` ve `kitchen` için `POST /payments`, ödeme `void`, `comp`, sipariş iptali ve `PATCH /orders/:id` (`orders.ts:1765`) → **hâlâ 403**. Bu, K5.2'nin sınırının aşılmadığının kanıtıdır.
19. `apps/api`: `waiter`/`kitchen` ile `preparing → delivered` (kısayol) → **409**; `delivered → out_for_delivery` (geri yön) → **409** (K13.5/K13.6).
20. `apps/api`: `kitchen` ile `out_for_delivery → delivered` → ödeme satırı **doğru tutarla** yazılır ve adisyon kapanır; `actor_user_id` = **kitchen kullanıcısı** (hesap verebilirlik kanıtı, K12).
21. `apps/api`: aynı siparişe iki eşzamanlı `delivered` → **tek** ödeme satırı, ikinci istek **409** (K9 idempotency-güvenliği kanıtı). RLS altında (`app_tenant`) koşar ([[feedback_rls_test_harness_app_tenant_role]]).
22. Mobil unit: "Teslim edildi" → `Alert.alert` **çağrılır**; onaylanmadan mutasyon **atılmaz**; onaylanınca atılır.
23. Mobil unit: "Teslimata çıktı" → onay **sorulmaz**, doğrudan mutasyon.
24. Mobil unit: 409 → **bilgi** toast + invalidate (hata toast'ı **değil**).
25. Mobil unit: `customerPhone === null` → "Ara" **disabled**, `Linking.openURL` **çağrılmaz**; numara varken doğru sanitize edilmiş `tel:` URI'si ile çağrılır.
26. Mobil unit: telefon numarası render ağacında **hiçbir yerde** görünmez (K8.2'nin regresyon koruması — snapshot/query-by-text ile).
27. Mobil unit: FAB `kitchen` rolünde render **EDİLMEZ**; "Siparişler" sekmesinde render **edilmez**; "Paket" sekmesinde admin/cashier/waiter'da edilir (K11).
28. Mobil unit: "Siparişler" sekmesi kartlarında aksiyon/dokunma handler'ı **YOK** (K2/K7 regresyonu).
29. **Canlı cihaz doğrulaması (ürün sahibi teyidi):** gerçek telefondan bir paket sipariş `preparing → out_for_delivery → delivered` yürütülür; ödeme satırı ve adisyon kapanışı **DB'den** doğrulanır; "Ara" gerçek çeviriciyi açar. `success` raporu **yetmez**. Dev-loop: [[feedback_mobile_expo_go_devloop]].
30. OTA sonrası `eas channel:view` + yayındaki bundle **string'le** teyit ([[feedback_verify_deployed_bundle_by_string]], [[feedback_eas_update_channel_branch]]).

**Görsel revamp (K14–K16)**
29a. ~~ÖN-KOŞUL: aciliyet kademelerinin dakika eşikleri sorulur.~~ **DÜŞTÜ** — K15.1 reddedildi (2026-09-26). Aciliyet göstergesi yazılmayacağı için sorulacak bir eşik yok; bu ön-koşul implementasyonu BLOKE ETMEZ.
29b. Aciliyet göstergesi **en az iki kanaldan** sinyal verir (renk + ağırlık/boyut + kontur/ikon); **renk tek başına YOK** (ADR-020 K8). Mevcut "İLAVE" rozeti deseni emsal alınır (kontur + metin, dolgu yok).
29c. Kart: sol kenar şeridi ("Siparişler"de aciliyet, "Paket"te aşama) + `elevation`/gölge + `radius` token'ı. Şerit **tek başına** bilgi taşımaz; metin karşılığı kartta bulunur (K15.2).
29d. **Kart aksiyon çağrısı gibi TASARLANMAZ:** chevron, "detay" oku, ripple/press efekti, `onPress` handler'ı **YOK** (K15.2 + K2/K7 regresyonu).
29e. Tipografi üç net kademe (birincil/ikincil/üçüncül), tümü `typography` token'larından; ara boyut icat edilmez (K15.3).
29f. Kalem satırları: sabit genişlikli hizalı adet sütunu + ürün adı en okunur satır + porsiyon/özellik/not girintili ve düşük kontrast. ADR-026 Amd3 satır-detayı **kontratı değişmez** (K15.4).
29g. Boş / yükleniyor / hata durumları tasarlanır; hata butonu ≥52pt; teknik hata metni kullanıcıya **basılmaz** (K15.5). "Paket" boş durumu `takeaway.panel.empty` **yeniden kullanır**, kopya anahtar açılmaz.
29h. Başlık çubuğu sekme çubuğuna dönüşür; her sekme hedefi ≥52pt; aktif sekme **iki kanaldan** işaretlenir; etiketler kuyruk sayısı taşır, sayı 0'da parantez **gösterilmez** (K15.6).
29i. **Tema disiplini kanıtı:** diff'te **ad-hoc hex / px / sihirli sayı YOK** (grep-kanıtı); yeni görsel değerler **token olarak** eklenir ve **mevcut token değerleri değiştirilmez** (K14.2/K16.2).
29j. **Scope-lock kanıtı (K16.1):** `TablesScreen`, `OrderScreen`, `SalesScreen`, `SettingsScreen`, `MainTabs`, `LoginScreen` ve `shared-ui` diff'i **BOŞ** — grep-kanıtı PR açıklamasına yazılır.
29k. **Sıralama/gruplama DEĞİŞMEZ** regresyonu: ADR-026 Amd6 parti-bazlı satırlama + en-yeni-üstte davranışı testle doğrulanır (K16.9).
29l. Kullanıcı ayarı / tercih **eklenmedi** (K14.3/K16.8); animasyon, karanlık kip, landscape, yeni ikon seti **eklenmedi** (K16.3–K16.6).
29m. Kartta gösterilen **alan kümesi değişmedi** — yeni alan yok, kaldırılan alan yok (K15.7/K16.7).
29n. RN tuzakları: yüzde yükseklik sarmalayıcıda **kullanılmaz**; alt güvenli alan + tab bar yüksekliği hesaba katılır ([[feedback_rn_modal_layout_traps]], ADR-026 Amd5 K10).
29o. **Gerçek cihazda ölçüm:** ekrana sığan kart sayısı revamp öncesi/sonrası kaydedilir; aşırı düşüş varsa `spacing` geri kalibre edilir (K15.4). `hci-reviewer` bu sayıyı **görmek ister**.
29p. Mobil unit: aynı kart üç aciliyet kademesinde **farklı** render eder (normal/uyarı/gecikmiş) ve fark **renk dışında da** gözlenir (ağırlık/ikon/kontur — testle assert edilir). Fix'siz **kırmızı** yazılıp yeşile döndürülür.
29q. Mobil unit: kuyruk sayısı 0 iken sekme etiketinde parantez **yok**; >0 iken doğru sayı (K15.6).

**Gate'ler**
31. **`security-reviewer` ZORUNLU ve bloke edici** — K5.4'teki 6 maddenin tamamı. Reviewer'a `kitchen`'ın ödeme-yazma yetkisinin **ürün sahibi tarafından bilinçle kabul edilmiş** bir risk olduğu bildirilir; **blocker olan, sınırların aşılmasıdır** (DoD 18).
32. `db-migration-guard` **çağrılır**, "migration gerekmiyor" (K12) kararını bağımsız teyit eder.
33. `hci-reviewer` + `turkish-ux-reviewer` **ZORUNLU** ve PR'ı **iki ayrı eksende** denetler (davranış / görünüm). `hci-reviewer`'a özel sorular — **davranış:** (a) iki sekme telefon genişliğinde okunur mu, (b) üç buton + müşteri adı + tutar taşmadan sığıyor mu (K4), (c) `Alert.alert` metni *para yazıldığını* yeterince açık söylüyor mu (K6), (d) "Ara" butonunun numara göstermemesi kafa karıştırıyor mu (K8.2), (e) FAB'ın "Paket" sekmesine taşınması keşfedilebilirliği bozuyor mu (K11). **Görünüm:** (f) aciliyet kademeleri **gri tonlamada** (daltonik simülasyonu) ayırt edilebiliyor mu (K15.1/ADR-020 K8), (g) yenilenmiş kart tıklanabilir **görünüp** tıklanamaz olduğu için yanlış sinyal veriyor mu (K15.2), (h) ekrana sığan kart sayısı kabul edilebilir mi (29o), (i) kalem satırları kol mesafesinden okunuyor mu (K15.4), (j) ekran ürün sahibinin *"dandik"* tespitini gerçekten karşılıyor mu — **ürün sahibi gözle teyit eder, `success` raporu yetmez**. · `i18n-key-checker` **ZORUNLU**.
34. **Kardeş artefaktlar (aynı PR — [[feedback_adr_sibling_drift]]):**
    - (a) `apps/mobile/src/screens/KitchenScreen.tsx` JSDoc — "ekran seviyesinde yalnız FAB" ifadesi artık **yanlış**; iki sekme + paket kartı aksiyonları + K7 eksen ayrımı yazılır.
    - (b) **ADR-002 §6 izin matrisi** — `takeaway-stage`'in 4 role açıldığı ve `waiter`/`kitchen`'ın **dolaylı ödeme yazma** sonucunu doğurduğu satır eklenir. Matrisin "para yazma yalnız admin/cashier" varsayımı düzeltilir.
    - (c) `packages/shared-types/src/permissions.ts` — ilgili rol yorumları gerçekle hizalanır (**yeni permission key icat edilmez**, ADR-034/K12).
    - (d) `docs/compliance/kvkk-data-inventory.md` — müşteri telefonuna **mobil cihazdan** (tembel, ekranda gösterilmeden, `tel:` amacıyla) erişim kaydı; erişebilen roller `kitchen` dahil güncellenir.
    - (e) **ADR-026 (mobil UI kural kitabı)** — aciliyet kademesi göstergesi ve sol-şerit deseni ADR-026'nın diline **eklenir** (bu amendment'a atıfla). Aksi halde bir sonraki ekranı yapan kişi kuralı bilmez ve desen tekilleşmez ([[feedback_adr_sibling_drift]]).
35. **Kapsam kilidi teyidi (İKİ liste):** **(a) işlevsel —** K13'ün **hiçbir** maddesi PR'a sızmamış: düzenleme, iptal, yazdırma, ödeme alma, geri-yön geçiş, numaranın ekranda gösterilmesi, KDS kartlarına **davranışsal** aksiyon, metin arama, socket aboneliği, yeni endpoint. **(b) görsel —** K16'nın **hiçbir** maddesi sızmamış: diğer ekranlar, paylaşılan bileşenler, yeni ikon/font/animasyon kütüphanesi, animasyon, karanlık kip, landscape, alan kümesi değişimi, kullanıcı ayarı, sıralama/gruplama değişimi, web KDS'e dokunma.
36. **Sıralama:** sunucu (DoD 1) **prod'a önce** deploy edilir, mobil OTA **sonra** (K12). Ters sıra = 403 duvarı.

---

### Amendment 3 (2026-09-27, Session 131) — Kart-dokunma kilidi AÇILIYOR: Mutfak kartına dokunma sipariş ekranını açar (Dilim A: masa siparişleri)

- **Durum**: Accepted (ürün sahibi cihaz denemesi sonrası talebi + netleştirme onayı)
- **Tarih**: 2026-09-27

> 📛 **NUMARALANDIRMA UYARISI — bu amendment "ADR-039 Amendment 3"tür.**
> S131 sırasında yanlışlıkla ***"ADR-026 Amd3"*** diye anıldı: commit mesajlarında (#676,
> #677), `docs/context-anchor.md` §2'de ve kod yorumlarında (`KitchenScreen.tsx:302`,
> `schemas.ts:302`). **Bu yanlıştır.** `## ADR-026 Amendment 3` (bu dosyada, `:13035`)
> **tamamen başka bir amendment**'tır: *Mobil Sipariş Satır-Detayı — Porsiyon + Özellik +
> Not*. Kart-dokunma kararının tek doğru referansı **ADR-039 Amendment 3**'tür (Dilim A) ve
> devamı **ADR-039 Amendment 4**'tür (Dilim B). Bundan sonra yazılan her commit/yorum/belge
> bu adı kullanır. ADR-026 Amd3 bölümü bu düzeltmeden **etkilenmez, değiştirilmemiştir**.
> Kayıtlı ders: [[feedback_adr_sibling_drift]] (amendment paylaşılan bir politikayı
> güncellerken kardeş artefaktın kayması). Kod yorumlarının fiilen düzeltilmesi
> **Amendment 4'ün DoD'una** bağlanmıştır.

#### Bağlam

Ürün sahibi Amd2'nin OTA'sını cihazda denedi ve dört geri bildirim verdi. Üçü yerleşim/bug
(ayrı PR'da indi). Dördüncüsü kilitli bir kararı açıyor: *"siparişin üzerine tıklayınca
detay sayfası açılmalı, tıpkı webde bir masaya tıklayınca açılan ekran gibi — kategoriler,
ürünler, sepet olan sayfa. Aynı şey hem siparişler hem de paket kısmındaki siparişler için."*

**Açılan kilit — ADR-026 Amd5 K7 + ADR-039 K5.0.3, birebir:** *"KART seviyesinde aksiyon
YOKTUR: durum butonu, **dokunma**, kaydırma aksiyonu render edilmez."* Koruduğu değer:
*"aşçı KDS durumu güncellemiyor; garson yanlışlıkla kalem durumu değiştirmesin."*
ADR-039 ayrıca şunu yazmıştı: *"Ayrım kayda geçer ki gelecekte 'Mutfak ekranı aksiyon
alabiliyormuş' diye kart-içi aksiyonlar sızmasın."* Amd2 kilidi **paket kartlarındaki aşama
butonları için DAR** biçimde açtı ve KDS kartlarının tıklanamazlığını açıkça korudu — hatta
gölge/şeridin "tıklanabilir" sinyali vermemesini şart koştu (Amd2 K15.2).

**Bu amendment o kilidi KDS kartları için de açıyor.** Bu bir sapma değil, bilinçli bir geri
alma: kilit tasarım muhakemesine dayanıyordu, ürün sahibi gerçek kullanımda tersini istedi.
Amd2 K15.2'nin "kart tıklanabilir görünmesin" kuralı **düşer** (artık gerçekten tıklanabilir).

#### Karar 1 — Dokunma TAM sipariş ekranını açar; salt-okunur kip YOK

Ürün sahibine üç seçenek sunuldu (tam düzenleme / mutfakta salt-okunur / yalnız detay
görüntüleme); **tam düzenleme** seçildi — `kitchen` rolü dahil. Yani **aşçı da siparişe
kalem ekleyip çıkarabilir.**

⚠️ **Amd5 K7'nin koruduğu değer bilinçle geçersiz kılınıyor** ve bu kayda geçer: yanlış
dokunuş artık yalnız görüntü değiştirmez, siparişi değiştirir. Karşı-argüman ürün
sahibine söylendi, kabul edildi. Gerçek koruma hatları: kalem ekleme/silme **sunucuda
audit'e düşer** (`actor_user_id`), ve mobil kaydetme akışı zaten açık onay (Kaydet) ister
— sessiz mutasyon yok.

#### Karar 2 — İKİ DİLİM. Bu amendment yalnız **Dilim A**'yı (masa siparişleri) kapsar

Araştırmada yapısal bir engel çıktı: mobil `OrderScreen` **baştan sona masa-kimlikli**
(`route.params.tableId` · `useActiveOrderForTable(tableId)` · masa nesnesi masa
listesinden · sipariş oluştururken `orderType: 'dine_in'` SABİT · önbellek anahtarları
`['orders','by-table',tableId,'active']`). Paket siparişinde `table_id` **NULL** → bu
ekran bir paket siparişini temsil **edemez**.

- **Dilim A (bu amendment):** Siparişler sekmesindeki **masa** kartlarına dokunma mevcut
  `OrderScreen`'i açar. Ekran zaten çalışıyor, risk düşük.
- **Dilim B (ayrı amendment):** Paket kartlarına dokunma. **Bu amendment'ta YAPILMAZ.**

  ⚠️ **HEDEF BİLEŞEN DÜZELTMESİ (2026-09-27, Dilim B araştırması).** Bu satır ilk
  yazıldığında hedefin `TakeawayOrderScreen` olduğunu söylüyordu. **Daha derin okuma
  bunun yanlış olduğunu gösterdi:**
  - `OrderScreen` (1053 satır) **mevcut siparişin gerçek düzenleyicisidir**:
    `savedItems` · `stagedEdits` (bekleyen kalem düzenlemeleri + commit) ·
    `addOrderItems` · kirli-çıkış koruması · fiyat override (ADR-013 Amd5) ·
    özellik/porsiyon (ADR-026 Amd3).
  - `TakeawayOrderScreen` (625 satır) **yalnız oluşturma sihirbazıdır**
    (`createTakeawayOrder`); kayıtlı-kalem/staged-edit mantığı YOK.
  - Düzenleme kipini `TakeawayOrderScreen`'e eklemek, o mantığın ~400 satırını
    **kopyalamak** olurdu — tam olarak **ADR-039 K5 adım 3'ün yasakladığı şey**
    (*"İkinci bir sipariş ekranı yazmak yasaktır; porsiyon/özellik/fiyat davranışlarının
    iki kopyada ayrışması bu projede zaten yaşanmış bir arıza sınıfıdır"*).

  **Doğru yol:** `OrderScreen`'i **sipariş kimliğiyle de** açılabilir hale getirmek
  (`{ tableId }` VEYA `{ orderId }`). Gereken dokunuşlar: yükleme dallanması
  (`useActiveOrderForTable` ↔ yeni `useOrderById`) · **`ApiActiveOrder.table_id` tipi
  `string` → `string | null` genişletilmeli** (paket siparişinde masa yok; bugün bu tip
  paket siparişini temsil edemiyor) · başlık (masa etiketi ↔ müşteri adı) · masa-özgü
  aksiyonların (taşı/birleştir/masa aksiyonları) paket kipinde gizlenmesi · önbellek
  anahtarı dallanması (`['orders','by-table',…]` ↔ `['orders','by-id',…]`) · sipariş
  OLUŞTURMA yolunun yalnız masa kipinde kalması.

  `GET /orders/:id` zaten 4 role açık ve `{ data: { order, items } }` (ham snake_case)
  döndürüyor → yeni endpoint GEREKMEZ, ama şekil eşlemesi dikkat ister
  ([[feedback_api_response_shape_inconsistency]]).

  Dilim B ayrıca ADR-039 K6'nın *"mobilde paket siparişi yönetilmez"* kararının son
  parçasını açar.

Gerekçe (bölme): tek PR'da ikisi diff'i şişirir ve canlı sipariş akışının iki ayrı
noktasına aynı anda dokunur; dilim dilim indirilince cihazda hangisinin bozduğu belli olur
(ADR-039 Amd1'in *"canlı akışa ikinci kez dokunma"* dersinin tersi değil — burada iki
FARKLI yüzey var, aynı dosyaya iki kez dokunulmuyor).

#### Karar 3 — KDS DTO'suna `tableId` EKLENİR (kod-tarafı ön-koşul)

Mevcut KDS yanıtı masa kimliği taşımıyor, yalnız `tableCodeSnapshot` (metin) +
`areaNameSnapshot`. Kod ile eşleştirme **REDDEDİLDİ**: (a) masa kodu bölgeler arası
tekrarlanabilir (ADR-009 Karar A — kalıcı per-bölge numara), (b) snapshot **anlık
görüntüdür**, masa sonradan yeniden adlandırılmış olabilir → yanlış masanın siparişi
açılır. **Doğrusu sunucunun gerçek `orders.table_id`'sini döndürmesi.**

⚠️ **Uygulama sırasında düzeltildi:** `GET /kds/orders` `tableId`'yi **ZATEN
döndürüyor** (`apps/api/src/routes/kds.ts` → `tableId: o.table_id`). Yani sunucu
tarafında değişiklik **GEREKMEDİ**. Eksik olan tek şey **mobil zod şeması**:
`KdsOrderSchema` bu alanı içermiyordu ve zod bilinmeyen anahtarları **kırptığı**
için veri istemciye ulaşıyor ama sessizce atılıyordu. Düzeltme tek satır
(şemaya `tableId: z.string().nullable()`).

Bu, kayıtlı bir tuzağın yeni bir örneği: sunucu alanı gönderiyor, istemci şeması
onu **sessizce** düşürüyor — hata yok, log yok, yalnız eksik veri.

- `null` = paket sipariş (Dilim A'da o karta dokunma etkisizdir).
- **Migration YOK**, backend değişikliği YOK, yeni endpoint YOK.

#### Karar 4 — Dokunma davranışının sınırları

- Yalnız **kart gövdesine** dokunma. Uzun basma, kaydırma, kebab menüsü **eklenmez**.
- `tableId === null` (paket) veya masa silinmiş → dokunma **etkisiz**; hata/toast yok
  (Dilim B gelene kadar sessiz no-op; yanlış ekran açmaktan iyidir).
- Kart artık gerçekten tıklanabilir olduğu için **görsel geri bildirim gerekir**:
  `Pressable` pressed-state (Amd2 K15.2'nin "ripple/chevron yok" kuralı bu kart için
  DÜŞER). Şerit/gölge yine aksiyon rengine boyanmaz.
- **KDS kartı parti (batch) bazlıdır** (ADR-026 Amd6): aynı adisyonun birden çok gönderimi
  yan yana durur. Hepsi **aynı** siparişe/masaya gider — dokunma hangi partiden gelirse
  gelsin aynı `OrderScreen` açılır. Beklenen davranış budur, kayda geçer.
- `PATCH /orders/:o/items/:i/status` (kalem durumu) **hâlâ çağrılmaz** — Amd5 K7'nin o
  parçası yürürlükte kalır. Açılan şey sipariş ekranı, kalem-durumu yazma ucu değil.

#### Sonuçlar

- (+) Mutfak/garson kuyruktan doğrudan siparişe geçer; "gördüm ama dokunamıyorum" sürtünmesi biter.
- (+) Mevcut `OrderScreen` yeniden kullanılır — ikinci bir sipariş ekranı yazılmaz
  (ADR-039 K5 adım 3'ün yasağı korunur).
- (−) **Amd5 K7'nin koruduğu değer kalkar:** `kitchen` rolü artık siparişe kalem
  ekleyip çıkarabilir. Yanlış dokunuşun sonucu görüntü değil VERİ.
- (−) Amd2 K15.2'nin "kart tıklanabilir görünmesin" kuralı düşer; o kuralın gerekçesi
  (yanlış sinyal) artık geçersiz çünkü kart gerçekten tıklanabilir.
- (−) Paket kartları Dilim B'ye kadar **dokunulamaz kalır** → geçici bir asimetri
  (kullanıcı "paket kartına basıyorum olmuyor" diyebilir; bilinçli, kayıtlı).
- **İlişki:** ADR-026 Amd5 K7 (açılan kilit) · ADR-026 Amd6 (parti-bazlı kartlar) ·
  ADR-039 K5.0.3 + Amd2 K15.2 (dar açılış → tam açılış) · ADR-039 K6 (Dilim B'yi
  ilgilendirir) · ADR-009 Karar A (masa kodu tekrarı → `tableId` şart) · ADR-015 Amd10 K1
  (yeni endpoint yok).

---

### Amendment 4 (2026-09-27, Session 132) — Dilim B: Paket kartına dokunma sipariş ekranını açar (`OrderScreen`'in sipariş-kimlikli ikinci kipi)

- **Durum**: **Accepted** (2026-09-27 ürün sahibi kararları K1–K10; plan onaylandı, kod S133'te yazıldı — typecheck + 69/69 test + negatif-kontrol kanıtı yeşil. Cihaz denemesi [USER]'da.)
- **Tarih**: 2026-09-27 (kod: 2026-09-28)
- **İlişki**: **ADR-039 K6** (*"mobilde paket siparişi yönetilmez"* — bu amendment o kararın son parçasını açar) · **ADR-039 K5 adım 3** (*ikinci sipariş ekranı yazmak yasaktır* — bu amendment'ın omurgası) · **ADR-039 Amd2** (paket kartının aşama yüzeyi — **DEĞİŞMEZ**) · **ADR-039 Amd3** (Dilim A; bu amendment Dilim B'sidir) · **ADR-026 Amd5 K7** (açılan kart-dokunma kilidi) · **ADR-026 Amd6** (parti-bazlı KDS kartları) · **ADR-026 Amd3** (porsiyon/özellik/not satır detayı — `OrderScreen`'de yaşar, paket kipinde de aynen çalışır) · **ADR-013 Amd4** (stage→commit) / **Amd5** (fiyat override) · **ADR-035** (kalem taşıma — paket kipinde **kapalı**) · **ADR-017** (paket sipariş sözleşmesi: `takeaway_stage`, `planned_payment_type`, DB CHECK'leri) · **ADR-034** (RBAC tek mekanizma) · **ADR-003 §8.3** (müşteri PII) · **ADR-031 Amd2** (OTA sınırı) · **ADR-015 Amd10 K1** (yeni endpoint yok). Dersler: [[feedback_zod_schema_silently_drops_field]] · [[feedback_api_response_shape_inconsistency]] · [[feedback_adr_sibling_drift]].
- **Kapsam:** YALNIZ `apps/mobile` (+ bu ADR). `apps/api`, `apps/web`, `packages/*` diff'i **BOŞ**. Migration YOK, yeni endpoint YOK, RBAC değişikliği YOK, şema (DB) değişikliği YOK.

- **Neden Amendment, neden yeni ADR değil:** ADR-039 mobil paket siparişinin kural kitabıdır; K6 *"yönetim yok"* demiş, Amd1 oluşturma akışını, Amd2 aşama yönetimini, Amd3 ise kart-dokunmayı (masa dilimi) açmıştır. Bu iş **Amd3'ün kendi gövdesinde (`:17123-17151`) "ayrı amendment" olarak havale ettiği Dilim B**'dir — yeni bir problem alanı değil, aynı kararın ikinci yarısı. **Yeni ekran açılmaz, yeni akış icat edilmez, yeni ürün alanı açılmaz.** CLAUDE.md kapsam kilidi testi: *"v3'te var mıydı?"* → **evet**, v3'te paket siparişin kalemleri açılıp düzenlenebiliyordu; v5 web'inde de **bugün** düzenlenebiliyor (`apps/web/src/features/orders/OrderScreenPage.tsx:72-90`, `?orderId=<uuid>` → `isTakeawayEdit`). Yani mobil, **web'in halihazırda canlı olan davranışına hizalanıyor**; kapsam genişlemesi yoktur.

#### Bağlam

Amd3 masa kartlarını açtı, paket kartlarını **bilinçli olarak** dışarıda bıraktı ve yapısal engeli isim vererek kayda geçirdi: mobil `OrderScreen` baştan sona masa-kimliklidir. Amd3'ün Dilim B paragrafı hedef bileşeni de düzeltti (#677): hedef **`OrderScreen`**'dir, `TakeawayOrderScreen` **değildir**. Bu amendment o analizi **karara** dönüştürür.

**Kritik gözlem — yeni desen icat edilmiyor, mevcut desen portlanıyor.** Web'de "aynı sipariş ekranını sipariş kimliğiyle aç" **zaten canlıdır**: `OrderScreenPage` tek ekran, üç kip — `useParams` `tableId` varsa `dine_in`; yoksa `?type=takeaway` (oluşturma); `?orderId=<uuid>` varsa mevcut paket siparişinin **düzenleme** kipi. Dilim B bunun mobil portudur.

**Ürün sahibinin revizyonu (kayda geçer).** İlk turda *"ad + telefon + adres, maskeli"* ve *"2 aşama butonu"* istendi. Web'in gerçekte **yalnız müşteri adını** gösterdiği kendisine gösterildi (`OrderScreenPage.tsx:1119-1128`: `titleOverride = t('takeaway.title')`, `subtitleOverride = persistedCustomerName`; **başka hiçbir müşteri alanı yok**) ve ürün sahibi **birebir web paritesi**ni seçti; kendi cümlesiyle: *"bizim aslında yaptığımız şey webi kopyalamak sayılır mobile"*. Telefon/adres/aşama butonu talebi **geri çekilmiştir** (aşağıda reddedilen alternatif).

#### Karar 1 — `OrderScreen` tek ekran, İKİ KİP; param şekli **açık discriminant'lı** union

`apps/mobile/src/navigation/types.ts:32` bugün `Order: { tableId: string }`. Yeni şekil:

- `dine_in` kipi: masa kimliği taşır (bugünkü davranış, aynen).
- `takeaway` kipi: **sipariş kimliği** taşır + görüntü etiketi olarak müşteri adı (K4).

**Seçilen biçim: açık `mode` alanı olan discriminated union** (`mode: 'dine_in' | 'takeaway'`; değerler sunucu sözleşmesinin `order_type` sözlüğüyle aynı — ADR-017). **Reddedilen biçim:** discriminant'sız `{ tableId: string } | { orderId: string }` + `'orderId' in params` daralması. Gerekçe: discriminant'sız union'da **mevcut çağrı noktaları değişmeden derlenir**, yani derleyici hiçbir çağrı yerini gözden geçirmeye zorlamaz; canlı sipariş akışına dokunan bir değişiklikte bunu **istiyoruz**. Açık discriminant ayrıca `in`-daralmasının kırılganlığını ve "ikisi de verilmiş" hâlini tip seviyesinde imkânsız kılar. **`any` yasak; opsiyonel-alan + `!` non-null assertion da yasak** (CLAUDE.md, TS strict).

#### Karar 2 — Yükleme ve önbellek anahtarı **kipe göre dallanır**

- `dine_in`: `useActiveOrderForTable(tableId)` (`apps/mobile/src/features/orders/queries.ts:70-78`), anahtar `['orders','by-table',tableId,'active']` (`OrderScreen.tsx:315/393/408/442`).
- `takeaway`: yeni kardeş hook **`useOrderById(orderId)`**, anahtar **`['orders','by-id',orderId,'active']`**.
- `useOrderById` yalnız **`GET /orders/:id`** çağırır. `getActiveOrderForTable` (`apps/mobile/src/api/client.ts:134-149`) liste + detay **iki** istek atar; paket kipinde liste adımı gereksizdir ve atlanır.
- `GET /orders/:id` **4 role açıktır** ve `{ data: { order, items } }` (ham snake_case) döndürür → yeni endpoint gerekmez, ama şekil eşlemesi dikkat ister ([[feedback_api_response_shape_inconsistency]]).
- İki kip **aynı** invalidasyon/yenileme mantığını paylaşır; anahtar üretimi tek yerde (kipe göre anahtar döndüren tek yardımcı) toplanır — iki ayrı anahtar listesinin ayrışması engellenir.

#### Karar 3 — `ApiActiveOrder.table_id` → `string | null`; `toActiveOrder` fallback'i paket kipinde **uygulanmaz**

`apps/mobile/src/api/orders.ts:71-76` bugün `table_id: string` — bu tip bir paket siparişini **temsil edemez**. `string | null`'a genişletilir. `apps/mobile/src/api/schemas.ts:165-172` `OrderRowSchema` zaten `table_id: z.string().nullable()`; sorun eşleme katmanındadır: `toActiveOrder(parsed, fallbackTableId)` (`schemas.ts:237-246`) ikinci parametreyi `?? fallbackTableId` ile uygular. **Paket kipinde bu fallback ZARARLIDIR** (`null` kalmalı, aksi hâlde masa-özgü dallar yanlış tetiklenir): fallback yalnız `dine_in` kipinde verilir, paket kipinde hiç geçilmez.

Tip genişlemesi **kırıcı**dır: `table_id`'yi okuyan her çağrı noktası derleyici tarafından işaretlenecektir. Bu bir maliyet değil **kazanç**tır — eksik ele alınan dal derlemede görünür (DoD 3).

#### Karar 4 — Başlık/alt-başlık **web paritesi**; müşteri adı **navigasyon parametresiyle** taşınır (RBAC kısıtı)

**Görünüm (birebir web):** başlık = `t('takeaway.title')` ("Paket"), alt-başlık = **müşteri adı**. **Telefon YOK, adres YOK, aşama butonu YOK, başka müşteri alanı YOK.** Ad boşsa alt-başlık boş kalır (web de öyle davranır), ekran yine açılır.

**Kısıt:** web adı `useCustomer(order.customer_id)` ile çeker (`OrderScreenPage.tsx:251-254`), çünkü `GET /orders/:id` adı döndürmez. Ama customers uçları `authorize(['admin','cashier','waiter'])` ile korunur — **`kitchen` rolü YOKTUR** (`apps/api/src/routes/customers/index.ts:344-348`). Amd3 K1 sipariş ekranını `kitchen` rolüne de açtığı için, aşçı bir paket siparişi açtığında `GET /customers/:id` **403** döner → web deseni **olduğu gibi portlanamaz**.

**Seçim: (a) — müşteri adı KDS kartından navigasyon parametresi olarak taşınır.** `KdsOrderSchema` (`apps/mobile/src/api/schemas.ts:297-317`) **`id` ve `customerName` alanlarını ZATEN taşıyor** ve KDS `kitchen`'a açıktır. Yeni endpoint yok, sunucu değişikliği yok, `kitchen` rolüne **yeni PII yüzeyi yok** (aşçı o adı kartta hâlihazırda görüyor).

⚠️ **Amd3 K3 ile çelişki DEĞİL — ayrım burada yazılıdır.** Amd3 K3'ün reddettiği şey snapshot'ı **navigasyon HEDEFİ** olarak kullanmaktı (masa kodu snapshot'ıyla masa bulmak → yanlış masanın siparişi açılır). Burada hedef yine **otoriter `orderId`**'dir; nav parametresiyle taşınan `customerName` yalnız bir **görüntü etiketi** snapshot'ıdır ve hiçbir veri okuma/yazma kararına girmez. Etiket bayatlarsa (müşteri ekran açıkken yeniden adlandırılırsa) sonuç yalnızca eski bir başlıktır — bilinen sınır.

**Reddedilenler:** (b) `GET /orders/:id` yanıtına müşteri adı eklemek → sunucu değişikliği + `kitchen` için **yeni** PII yüzeyi, kapsamı sunucuya taşır. (c) customers uçlarını `kitchen`'a açmak → S131 güvenlik kapısı **G2**'nin (mutfaktan telefon maskelendi, "Ara" butonu kaldırıldı) doğrudan tersi; **KVKK regresyonu, reddedilir** (ADR-003 §8.3).

**Zod notu (bilinçli olarak YAPILMAYAN iş):** `OrderRowSchema`'da **`customer_id` alanı yoktur** → zod onu sessizce kırpar ([[feedback_zod_schema_silently_drops_field]]; Dilim A'da aynı tuzak `tableId`'de yaşandı). Seçim (a) bu alana ihtiyaç duymadığından **şemaya eklenmez** (cerrahi değişiklik). Bu bir eksiklik değil karardır; ileride (b)'ye dönülürse **ilk iş** bu alanı şemaya eklemektir — aksi hâlde sunucu gönderir, istemci sessizce atar.

#### Karar 5 — Paket kipinde **GİZLENEN** aksiyonlar (tam liste) ve **KALAN** aksiyonlar

**Gizlenir / hiç render edilmez:**
1. Masa 3-nokta menüsü ve `actionTarget` masa dalı (`OrderScreen.tsx:548-551`).
2. **ADR-035 "Başka Masaya Taşı"** — `sourceTableId` gerektirir (`OrderScreen.tsx:844`); paket siparişinin kaynak masası yoktur. Kalem taşıma paket kipinde **kapalıdır**. ✅ **Doğrulandı (S132, kod okuması): bu WEB PARİTESİDİR, mobil-özel bir kayıp değil.** Web aynı kuralı zaten uyguluyor: `apps/web/src/features/orders/OrderScreenPage.tsx:352` → `const canMoveItem = canMoveItemRole && !isTakeaway;`. Yani mobil burada web'in bugünkü davranışını birebir izler.
3. Masa etiketi (`tableLabel`, `OrderScreen.tsx:156-166`) — yerine K4'ün başlık/alt-başlığı.
4. Adisyon birleştirme (ADR-029) ve masa-bağlamlı her aksiyon.

**`tableMissing` guard (`OrderScreen.tsx:172`) paket kipinde ASLA tetiklenmez.** Bugün masa nesnesi masa listesinden çözülür; paket kipinde masa aranmaz, dolayısıyla "masa bulunamadı" hata ekranı çıkmaz. Bu, gözden kaçması en muhtemel dal olduğu için ayrıca kayda geçer.

**Kalır (paket kipinde de aynen çalışır):** kalem ekleme/çıkarma (`addOrderItems`), `stagedEdits` + commit (ADR-013 Amd4), porsiyon/özellik/not satır detayı (ADR-026 Amd3), fiyat override (ADR-013 Amd5), kirli-çıkış (dirty-exit) koruması, açık **Kaydet** onayı. Mutfak fişi / yazdırma davranışı **sunucudan miras alınır**; mobil bu konuda hiçbir şey eklemez veya değiştirmez.

✅ **Mutfak fişi davranışı DOĞRULANDI (S132, kod okuması — varsayım değil).** İlave kalem ucu mutfak işini **sipariş türüne bakmadan** kuyruğa atar: `apps/api/src/routes/orders.ts:1738-1754` `enqueueKitchenJob(...)` çağrısında `order_type` dallanması **yoktur** (`order_type` yalnız `emitKitchen` payload'ında taşınır, `:1753-1756`). Sonuç: **mobilden paket siparişine kalem eklenince mutfak fişi basılır** — web'de `addItems` ucu type-agnostic olduğu için (web yorumu: `OrderScreenPage.tsx:789`) davranış **web ile aynıdır**. Mobil tarafta yeni bir yazdırma kararı gerekmez; ürün sahibine ayrı soru olarak **taşınmaz**.

#### Karar 6 — Sipariş **OLUŞTURMA** yolu yalnız masa kipinde kalır

`OrderScreen.tsx:386` `POST /orders`'ı `{ tableId, orderType: 'dine_in' }` ile çağırır. **Paket kipinde `POST /orders` ASLA çağrılmaz** — ekran her zaman **var olan** bir siparişle açılır; yol yalnızca `addOrderItems` + staged-edit commit'tir. Paket siparişi oluşturma tek yerde kalır: `TakeawayOrderScreen` sihirbazı (ADR-039 Amd1). Bu kararın **negatif testle kanıtı DoD 5'tir** — yanlış tetiklenmesi sahipsiz/yinelenmiş sipariş üretir, yani veri bütünlüğü sınıfı bir risktir.

#### Karar 7 — Dokunma yüzeyi: **yalnız Mutfak → "Siparişler" sekmesindeki paket kartı**

- "Siparişler" sekmesindeki paket kartı → gövdeye dokunma sipariş ekranını açar.
- **"Paket" sekmesindeki kart dokunulmaz kalır** (ADR-039 Amd2'nin 4 aşama butonlu kartı). Gerekçe: buton kalabalığı içinde gövde dokunması yanlış-dokunuş riski taşır; ürün sahibi kararı.
- `apps/mobile/src/screens/KitchenScreen.tsx:273-306` `renderBatch` bugün `tableIdForCardTap(item)` (`apps/mobile/src/features/kitchen/takeaway.ts:109`) `null` dönerse `Pressable disabled` yapar. **Helper masa-kimliği döndürmekten çıkar**, kipli bir **dokunma hedefi** döndürür (ör. `dine_in` + masa kimliği · `takeaway` + sipariş kimliği + müşteri adı · `null` = dokunulamaz). Adı da bunu yansıtacak şekilde yeniden adlandırılır (`tableIdForCardTap` artık yanlış ad). Dönüş tipi K1'in union'ıyla **aynı** tip ailesinden olur; ikinci bir şekil türetilmez.
- Amd3 K4'ün diğer sınırları **yürürlükte**: yalnız kart gövdesi; uzun basma / kaydırma / kebab **eklenmez**; `Pressable` pressed-state geri bildirimi verilir; şerit/gölge aksiyon rengine boyanmaz. Parti (batch) kartlarının hepsi **aynı** siparişe gider (ADR-026 Amd6) — hangi partiden dokunulursa aynı ekran açılır.
- `PATCH /orders/:o/items/:i/status` (kalem durumu) **hâlâ çağrılmaz** (Amd5 K7'nin o parçası korunur).
- **Aşama yönetimi ADR-039 Amd2'nin kart yüzeyinde KALIR; ikinci bir aşama yüzeyi açılmaz.**

#### Karar 8 — Yetki: Amd3 K1 ile aynı; `kitchen` **dahil**

Paket siparişini düzenleyebilen roller = Amd3 K1'in masa siparişi için belirlediği kümeyle **birebir aynıdır** (`admin`, `cashier`, `waiter`, `kitchen`). Ayrı/dar bir kural **konmaz** — iki kip aynı ekran olduğu için ikinci bir yetki matrisi ayrışma kaynağı olurdu (ADR-034: RBAC tek mekanizma).

⚠️ **Bilinçli risk, Amd3 K1'in devamı olarak kayda geçer:** aşçı bir paket siparişine kalem ekleyip çıkarabilir; yanlış dokunuşun sonucu görüntü değil **veri**. Koruma hatları aynı: sunucu audit'i (`actor_user_id`) + açık **Kaydet** onayı (sessiz mutasyon yok). Yeni bir PII maruziyeti **yoktur** (K4/(a)).

#### Karar 9 — Bayat kart / kapanmış sipariş kenar durumu

KDS kartı bayat olabilir (sipariş dokunma anında kapanmış/ödenmiş olabilir). `GET /orders/:id` terminal statülü bir sipariş döndürürse **düzenlenebilir ekran açılmaz**, salt-okunur kip de **açılmaz**. 404/403 aynı şekilde. Sessiz no-op **değil** — Dilim A'daki "dokunma etkisiz" davranışının gerekçesi (Dilim B yoktu) artık geçerli değil.

> ⚠️ **SUNUM BİÇİMİ DÜZELTİLDİ (uygulama sırasında, S133).** Bu karar ilk yazıldığında
> *"bilgi-toast + geri dönüş"* diyordu. **Uygulamada bu SESSİZ kalırdı:** `goBack()` bu
> ekranı — ve onunla birlikte toast'ını — anında söker, kullanıcı hiçbir şey görmez. Bu,
> [[feedback_rn_modal_layout_traps]]'in kayıtlı olduğu arıza sınıfının aynısıdır (RN'de
> toast, kendisini taşıyan ağaç kaldırılınca görünmez).
>
> **Uygulanan biçim:** `OrderScreen`'de **zaten var olan** "Masa bulunamadı" guard'ının
> deseni yeniden kullanıldı (`OrderScreen.tsx`, silinen-masa erken return'ü): başlık +
> ortada anlaşılır Türkçe mesaj (`order.errors.orderNoLongerOpen` — *"Bu sipariş artık açık
> değil"*) + tek dokunuşla geri butonu. Kararın özü (düzenlenebilir ekran açılmaz, salt-okunur
> kip açılmaz) **değişmedi**; yalnız kullanıcıya gerçekten görünen bir sunuma çevrildi ve
> ikinci bir desen icat edilmedi.

#### Karar 10 — Dağıtım

Yalnız `apps/mobile` değiştiği için iş **OTA ile inebilir** (ADR-031 Amd2): native modül yok, `app.json`/izin değişikliği yok, `runtimeVersion` değişmez. Sunucu deploy'u **gerekmez** (Amd3 K3'ün "sunucu önce" sıralaması burada geçerli değil, çünkü sunucu diff'i boş).

#### Alternatifler (değerlendirildi ve reddedildi)

1. **`TakeawayOrderScreen`'e düzenleme kipi eklemek** — `savedItems`/`stagedEdits`/`addOrderItems`/fiyat override/porsiyon-özellik mantığının ~400 satırını kopyalamak olurdu; **ADR-039 K5 adım 3'ün açık yasağı** (*"porsiyon/özellik/fiyat davranışlarının iki kopyada ayrışması bu projede zaten yaşanmış bir arıza sınıfıdır"*). Amd3 bu yanlış hedefi zaten düzeltti (#677).
2. **Ayrı `TakeawayEditScreen`** — aynı kopyalama maliyeti + bakımı iki yere dağıtır; üçüncü bir sipariş ekranı.
3. **Telefon + adres (maskeli) göstermek** — ürün sahibinin ilk talebi, **kendisi tarafından geri çekildi**: web yalnız adı gösteriyor, karar **birebir web paritesi**. Ayrıca `kitchen` rolüne yeni PII yüzeyi açardı (ADR-003 §8.3).
4. **Sipariş ekranına aşama butonları koymak** — ürün sahibinin ilk talebi (2 buton), geri çekildi. Aşama yönetimi Amd2'nin kart yüzeyinde tek yerde kalır; ikinci yüzey iki farklı geçiş mantığı riski doğurur (web'de geçiş tek yerde: `TakeawayOrderCard.tsx:172` `goNextStage`, yalnız `out_for_delivery` ve `delivered`).
5. **"Paket" sekmesi kartına gövde dokunması** — 4 aşama butonu arasında yanlış-dokunuş riski; ürün sahibi kararıyla dışarıda.
6. **customers uçlarını `kitchen`'a açmak** — KVKK regresyonu, S131 G2'nin tersi. Reddedildi (K4).
7. **`useCustomer`'ı mobilde de kullanıp `kitchen` için sessizce boş başlık göstermek** — 403'ü "normal" sayan bir akış; rol başına farklı görünüm + gürültülü hata log'u. Reddedildi.

#### Sonuçlar

- (+) Web ile mobil **aynı** davranışa oturur; paket siparişi mobilde de düzenlenebilir hâle gelir ve Amd3'ün bıraktığı **asimetri biter** ("paket kartına basıyorum olmuyor").
- (+) **İkinci sipariş ekranı yazılmaz**; porsiyon/özellik/fiyat davranışı tek kopyada kalır (ADR-039 K5 adım 3 korunur).
- (+) Sunucu diff'i **boş**: migration yok, endpoint yok, RBAC değişikliği yok → OTA ile inebilir, geri alma tek OTA.
- (+) `ApiActiveOrder.table_id` artık domain'i doğru modelliyor (`string | null`); paket siparişini temsil edemeyen tip borcu kapanır.
- (−) `OrderScreen` (1053 satır) **kipli** hâle gelir: en az 12 nokta dallanır. Ekranın bilişsel yükü artar; her yeni aksiyonda "bu iki kipte de geçerli mi?" sorusu zorunlu hâle gelir.
- (−) Tip genişlemesi **kırıcıdır**; `table_id` okuyan tüm çağrı noktaları elden geçer (kazanç da bu — dal derlemede görünür).
- (−) `kitchen` rolünün veri yazma yüzeyi bir yüzey daha genişler (K8, Amd3 K1'in devamı).
- (−) Müşteri adı bir **snapshot**'tır; ekran açıkken müşteri yeniden adlandırılırsa başlık bayatlar (bilinen sınır).
- (○) Paket kipinde **kalem taşıma (ADR-035) kullanılamaz**. ✅ **S132'de doğrulandı: bu bir eksi DEĞİL, web paritesidir** — web de paket kipinde taşımayı kapatıyor (`OrderScreenPage.tsx:352`). Dolayısıyla mobil hiçbir yeteneği kaybetmiyor; iki istemci aynı sınırı paylaşıyor. Ürün sahibi paket→masa kalem taşıma isterse bu **web + mobil ortak** yeni bir karardır (ayrı amendment).

#### Bilinen sınırlar (kayda geçer, bu amendment'ta çözülmez)

- "Paket" sekmesi kartı dokunulamaz kalır (K7) — iki sekme arasında bilinçli asimetri.
- `OrderRowSchema.customer_id` eklenmez (K4) — (b) seçeneğine dönülürse ilk iş.
- Paket kipinde aşama değiştirme yoktur; kullanıcı "Paket" sekmesine dönmek zorundadır.
- Mobil derin bağlantı/durum-geri-yükleme senaryosunda nav parametresi olarak taşınan `customerName` kaybolabilir → başlık adsız kalır, ekran yine çalışır (K4 fallback'i).
- **Adsız paket siparişinde başlık ayırt edici değil** (hci gate bulgusu, S133). Müşteri adı yoksa başlıkta yalnız "Paket Sipariş" yazar; art arda iki adsız sipariş açılırsa hangisinde olunduğu yalnız kalemlerden anlaşılır. `#orderNo` eklemek önerildi ama **REDDEDİLDİ**: web de bu ekranda yalnız adı gösteriyor (`OrderScreenPage.tsx:1119-1128`) ve ürün sahibi **birebir web paritesi** seçti (K4). Aynı sınır web'de de var; talep gelirse **web + mobil ortak** karar olarak ele alınır.
- **Sekmeler-arası afordans asimetrisi** (hci gate, kayda geçer). "Siparişler" sekmesi kartı dokunulabilir, "Paket" sekmesi kartı (`TakeawayQueueCard`) bilinçle dokunulamaz (K7) — ama ikisi aynı gölge/köşe/renk dilini paylaşıyor. Kullanıcı "Siparişler"de öğrendiği alışkanlığı "Paket"e taşıyıp gövdeye dokunabilir ve tepkisizliği arıza sanabilir (Nielsen #4 riski). **Karar değişmez** (4 aşama butonu arasında yanlış-dokunuş riski, ürün sahibi kararı). *"Paket sekmesi kartına neden basınca bir şey olmuyor"* şikâyeti gelirse **ilk bakılacak yer burasıdır**; çözüm dokunmayı açmak değil, o kartı görsel olarak ayrıştırmaktır.

#### Definition of Done (implementer'a devir listesi)

1. **i18n:** paket kipinin tüm metinleri (`t('takeaway.title')` dahil, bilgi-toast'lar, gizlenen/kalan aksiyon etiketleri) **i18n key üzerinden**; hardcoded Türkçe **yasak** (CLAUDE.md 4). `i18n-key-checker` yeşil.
2. **Tip:** `navigation/types.ts` union'ı açık discriminant'lı (K1); hiçbir yerde `any`, `!` non-null assertion veya `as` ile kaçış yok; `pnpm typecheck` yeşil.
3. **`ApiActiveOrder.table_id` genişlemesinin ÇAĞRAN TÜM noktaları** derlenir ve her biri bilinçli ele alınmıştır (yalnız derleyiciyi susturmak yasak). Değişen çağrı noktalarının listesi PR açıklamasına yazılır.
4. **Mevcut testler güncellenir:** `apps/mobile` tarafında `takeaway.test.ts` (helper'ın yeniden adlandırılması + yeni dönüş şekli, K7) ve `batches.test.ts` (parti kartı dokunma hedefi). Eski `tableIdForCardTap` beklentileri **silinmez, dönüştürülür**.
5. **Negatif kontrol (zorunlu):** paket kipinde **`POST /orders` çağrılmadığının** testle kanıtı (K6). Sahte-yeşil olmaması için tetikleyen vaka seçilir ([[feedback_test_picked_non_triggering_case]]): kalem ekle + kaydet akışının tamamı koşturulur ve oluşturma ucunun çağrılmadığı doğrulanır.
6. **`tableMissing` guard'ının paket kipinde tetiklenmediği** testle veya cihaz denemesiyle doğrulanır (K5).
7. **Gizlenen aksiyonların yokluğu** doğrulanır: masa 3-nokta / `actionTarget`, ADR-035 "Başka Masaya Taşı", masa etiketi, adisyon birleştirme — paket kipinde **render edilmiyor** (K5).
8. **`kitchen` rolüyle uçtan uca denenir:** aşçı hesabıyla Siparişler sekmesinden paket kartına dokunma → ekran açılır, başlık "Paket" + müşteri adı, **hiçbir 403 yok** (K4/(a) doğrulaması). Ağ log'unda `GET /customers/:id` **çağrısı bulunmaz**.
9. **Numaralandırma düzeltmesi (§ bu ADR'nin Amd3 başlığındaki uyarı):** `apps/mobile/src/screens/KitchenScreen.tsx:302` ve `apps/mobile/src/api/schemas.ts:302` kod yorumlarındaki *"ADR-026 Amd3"* referansı **"ADR-039 Amd3"** olarak düzeltilir. `docs/context-anchor.md` §2 aynı oturumda düzeltilir. **ADR-026 Amd3 ve ADR-026 Amd5 K7 bölümlerine dokunulmaz.**
10. **Kapıları geç:** `hci-reviewer` (yeni dokunma yüzeyi + kip farkı) · `turkish-ux-reviewer` (başlık/alt-başlık/toast metinleri) · `i18n-key-checker` · **kapsam-kilidi reviewer'ı** (K5'in gizlenenler listesi ve K7'nin "Paket sekmesi dokunulmaz" kuralı PR'a sızmadan korunmuş mu; telefon/adres/aşama butonu **sızmamış** mı).
11. **Teyit satırı PR'da:** *"Migration YOK · backend değişikliği YOK · yeni endpoint YOK · RBAC değişikliği YOK"* — `apps/api`, `apps/web`, `packages/*` diff'inin boş olduğu `git diff --stat` ile gösterilir.
12. **OTA:** ADR-031 Amd2 uyarınca OTA ile inebilir (K10); yayından sonra `eas update:view`/`channel:view` ile kanalın gerçekten dolduğu doğrulanır ([[feedback_eas_update_channel_branch]]).
13. Cihaz denemesi ürün sahibi tarafından yapılır (masa kipinde **regresyon yok** teyidi dahil — aynı ekran değiştiği için Dilim A'nın çalışmaya devam ettiği ayrıca sınanır).

---

