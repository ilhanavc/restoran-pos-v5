## ADR-038 — Müşteri Sipariş Geçmişi (okuma modeli + müşteri detayında ve paket sipariş akışında görünürlük)

- **Durum**: **Accepted** (2026-08-21, İlhan onayı — S1/S2/S3 çatallarının üçü de architect önerisiyle onaylandı). Tüm kararlar **bağlayıcıdır**; implementer tahmin yapmadan uygulayabilir.
- **Tarih**: 2026-08-21
- **RBAC güncellemesi (2026-08-21, ADR-039 S1=(c) sonrası):** K5'teki "waiter HARİÇ" kararı **geçersizdir**. ADR-039 ürün sahibi kararıyla garsona kasiyer-paritesi müşteri erişimi verdiğinden, bu ADR'nin `GET /customers/:id/orders` ucu da **`['admin','cashier','waiter']`** olur. Ayrıntı ve gerekçe: **ADR-039 K2**. Bu satır, iki ADR'nin aynı oturumda ayrışmasını (kardeş-artefakt drift'i) önlemek için buraya yazılmıştır.
- **ABAC tamamlaması (2026-08-23, architect):** K3/K7.3'ün "satıra dokun → `GET /orders/:id`" kuralı ile mevcut garson ABAC'ı (`isOwn || isOpen`) çelişiyordu (garson için sistematik 404). Çözüm **K5.1**: `GET /orders/:id` garson koşuluna `|| customer_id IS NOT NULL` eklenir. "Dokunma özelliğini kaldır" ve "yeni dar detay ucu" seçenekleri K5.1 tablosunda reddedildi. Bu madde bağlayıcıdır.
- **İlişki**: **ADR-016** (Caller ID + Müşteri Domain'i; `CustomerDetailPage` §11) · **ADR-017** (paket sipariş akışı, `takeaway_stage`, `orders.customer_id` zorunluluğu) · **ADR-018** (OrderPage birleşmesi) · **ADR-008** + **ADR-025 K4** (GET /orders ABAC: garson yalnız AÇIK adisyonları görür) · **ADR-015 Amd7** (tek eksen `orders.store_date`) · **ADR-033** (`payments.voided_at`) · **ADR-006** (hata zarfı) · **ADR-011** (web UI kuralları) · **ADR-003 §9.5c** (forward-only migration) · **ADR-034** (RBAC tek mekanizma `authorize`). Dersler: [[feedback_api_response_shape_inconsistency]] · [[feedback_pr_merge_collision_avoidance]] · [[feedback_adr_sibling_drift]].

---

### Bağlam

**Ürün sahibi talebi (birebir, 2026-08-21):** *"paket müşteri ekranından geçmiş siparişleri görüntüleme ekranı."*

**Bugünkü durum — kod-doğrulanmış:**

| Tespit | Kanıt |
|---|---|
| Müşteri sipariş geçmişi **hiçbir yerde yok** — ne admin ekranında ne sipariş akışında | `apps/web/src/features/customers/CustomerDetailPage.tsx:609` — açık TODO: *"Son siparişler tablosu — backend endpoint (orders by customer_id) hazırlandığında PR-9 kapsamında eklenecek."* Aynı dosyanın başlık JSDoc'u (`:46`) de "PR-9'da bağlanacak (TODO)" diyor. **PR-9 hiç açılmadı.** |
| Backend'de müşteri-bazlı sipariş okuma ucu **yok** | `OrderListQuerySchema` (`packages/shared-types/src/order.ts:375-380`) yalnız `status`/`tableId`/`storeDate`/`orderType` kabul eder — `customerId` **yok** |
| Bugün müşteri hakkında gösterilen tek geçmiş sinyali bir **sayaç** | `CustomerDetailPage.tsx:318` `customers.detail.totalOrders` · `CustomerPickerModal.tsx:323` `takeaway.customer.orderCount` — "kaç kez sipariş verdi" görünür, **ne sipariş verdiği görünmez** |
| `/customers` uçlarının tamamı **admin + cashier** | `apps/api/src/routes/customers/index.ts` — `authorize` listelerinde **hiçbir yerde `waiter` yok** |

**Neden şimdi (operasyonel gerekçe).** Telefonla gelen paket siparişte müşteri çoğu zaman *"her zamankinden"* der. Bugün kasiyerin bunu bilmesinin tek yolu hafızasıdır. Caller ID pipeline'ı (ADR-016) müşteriyi zaten tanıyor ve `CustomerPickerModal`'a ön-doldurma yapıyor; eksik olan tek halka, tanınan müşterinin **ne yediğidir**. Bu, sipariş alma süresini kısaltan ve sipariş hatasını azaltan bir bilgidir — "güzel olur" değil.

**Kapsam kilidi beyanı (CLAUDE.md 6. direktif).** *"v3'te var mıydı?"* → **HAYIR.** v3'te müşteri-bazlı sipariş geçmişi ekranı yoktur; v3 CallerId ekranı (`D:\dev\restoran-pos-v3\client\src\components\callerid\CallerIdScreen.jsx:84`) yalnız **arama geçmişi** (`call_logs`) gösterir — bu farklı bir şeydir (kim aradı, ne sipariş etti değil). *"v5.0 MVP listesinde mi?"* → **HAYIR** (charter'da geçmiyor). Dolayısıyla bu **bilinçli kapsam büyümesidir** ve gerekçesi: (a) ürün sahibinin doğrudan talebi; (b) mevcut kod tabanında zaten **yarım bırakılmış** bir taahhüdün kapatılması (`CustomerDetailPage.tsx:609` TODO'su — CLAUDE.md "TODO bırakıp merge etme" kuralının geriye dönük borcu); (c) maliyet dar: **bir okuma ucu + bir index + iki görünüm**, yazma yolu ve para akışı **hiç** değişmez.

---

### ⭐ Ürün sahibi kararları (2026-08-21) — BAĞLAYICI

| # | Çatal | KARAR | Etki |
|---|---|---|---|
| **S1** | Geçmiş **nerede** görünsün? | **(c) İkisi de — tek paylaşılan bileşen** (`CustomerDetailPage` + paket sipariş akışı) | K7.1 / K7.2 |
| **S2** | Kaç sipariş, ne kadar geriye? | **(b) Son 10 + "daha fazla"** | K1.3 (`limit` default 10) · K2 (keyset) |
| **S3** | Geçmiş siparişten **"Aynısını tekrarla"** | **(a) Bu ADR'de YOK** — ayrı sipariş-yazma yolu demektir (snapshot'ın bugüne taşınması, ADR-013 override kuralları, idempotency). İstenirse ayrı ADR | K10.1 |

---

### Kararlar (K1–K10)

#### K1 — Yeni, amaca özel okuma ucu: `GET /customers/:id/orders`. `GET /orders`'a `customerId` filtresi **EKLENMEZ**.

**K1.1 — Karar.** Müşteri sipariş geçmişi kendi ucundan okunur: `GET /api/customers/:id/orders`.

**K1.2 — Gerekçe (neden `GET /orders?customerId=` reddedildi).** `GET /orders` bir **pano (board) ucudur**, geçmiş ucu değil. Üç yapısal uyumsuzluk var, üçü de gerçek:
1. **Gün-kapsamı:** varsayılanı tenant TZ'sine göre **bugün**dür (`orders.ts:2802`, ADR-015 Amd7 tek-eksen). Geçmiş sorgusu tam tersine **gün-bağımsızdır**; "bugün" varsayılanını müşteri filtresi varken sessizce kapatmak, tek ucun iki çelişkili varsayılanı olması demektir — sonradan kimsenin hatırlamayacağı bir tuzak.
2. **ABAC çelişkisi:** aynı uçta garson **yalnız açık adisyonları** görür (ADR-008 / ADR-025 K4, `orders.ts:2786-2792`); geçmiş ise tanımı gereği **kapalı** siparişlerdir. Aynı uçta iki zıt görünürlük kuralı işletmek, yetki hatasının en kolay ekildiği yerdir.
3. **Şekil:** pano ucu kalemleriyle birlikte şişkin satır döner ve **sayfalama yoktur**. 1469 içe aktarılmış müşteri (S82) arasında çok siparişli olanlarda sayfalamasız sorgu er ya da geç ısırır.

**K1.3 — Uç sözleşmesi.**
```
GET /api/customers/:id/orders?limit=10&cursor=<opaque>
```
- `limit`: `z.coerce.number().int().min(1).max(50).default(10)`
- `cursor`: opsiyonel, **opak string** (K2)
- Yanıt (ADR-006 zarfı; şekil **birebir** budur — [[feedback_api_response_shape_inconsistency]] dersi gereği ADR'de sabitlenir):
```jsonc
{ "data": { "items": [ /* CustomerOrderSummary[] */ ], "nextCursor": "..." | null } }
```
- Müşteri yok / cross-tenant / `deleted_at IS NOT NULL` → **404 `CUSTOMER_NOT_FOUND`** (mevcut hata kodu; yeniden tanımlanmaz, enumeration sızdırmaz).

#### K2 — Sayfalama: **keyset (cursor)**, offset DEĞİL.

- Sıralama **`(created_at DESC, id DESC)`** — en yeni sipariş üstte. `id` ikinci anahtar olarak deterministik sıra garantisi verir (aynı milisaniyede iki sipariş).
- `nextCursor` = son satırın `(created_at, id)` çiftinin base64url kodlaması. İstemci için **opaktır**; içeriği sözleşme değildir, sunucu tek başına yorumlar. Bozuk/çözülemeyen cursor → **400 `VALIDATION_ERROR`** (sessizce başa sarmak yasak: kullanıcı "daha fazla" derken listenin başına dönerse veri kaybı sanır).
- **Offset reddedildi:** yeni sipariş araya girerse sayfa kayar ve aynı sipariş iki kez görünür. Ayrıca `store_date` eksenli değil `created_at` eksenli okuduğumuz için gün sınırı bir anlam taşımaz.
- **`store_date` eksen notu (ADR-015 Amd7 ile hizalama):** bu uç bir **rapor değildir**, ciro toplamaz. Sıralama `created_at` üzerindendir; `store_date` yalnız **gösterim** alanı olarak döner ("hangi iş günü"). Bu bilinçli bir ayrımdır ve Amd7'nin tek-eksen kuralını ihlal etmez çünkü burada hiçbir ciro/gün toplaması yapılmaz.

#### K3 — Yanıt projeksiyonu: **özet satır**, kalemler DEĞİL (N+1 ve şişme yasağı).

`CustomerOrderSummary` (`packages/shared-types/src/customer.ts` — yeni dosya açılmaz):

| Alan | Kaynak | Not |
|---|---|---|
| `id` | `orders.id` | |
| `orderNo` | `orders.order_no` | kullanıcının tanıdığı numara |
| `createdAt` | `orders.created_at` | ISO; **sıralama anahtarı** |
| `storeDate` | `orders.store_date` | yalnız gösterim (K2) |
| `orderType` | `orders.order_type` | `dine_in`/`takeaway`/`delivery` — geçmiş **tüm tipleri** kapsar (K4) |
| `status` | `orders.status` | |
| `takeawayStage` | `orders.takeaway_stage` | takeaway dışı `null` |
| `totalCents` | `orders.total_cents` | **integer kuruş** (CLAUDE.md: float yasak) |
| `itemCount` | `COUNT(order_items)` — iptal edilmemiş kalemler | tek `LEFT JOIN ... GROUP BY`, **N+1 YOK** |
| `itemsPreview` | ilk 3 kalemin ürün adı | tek satırlık özet: "Kıymalı Pide, Ayran, +2" |

- **Kalemlerin tamamı bu uçtan DÖNMEZ.** Kullanıcı bir satıra dokunduğunda **mevcut** `GET /orders/:id` (`orders.ts:2753`) çağrılır. Yeni detay ucu yazılmaz; ikinci bir sipariş-detay okuma modeli üretmek kardeş-artefakt drift'idir ([[feedback_adr_sibling_drift]]). **Bu uç için garson ABAC'ı K5.1'de genişletilir** — aksi halde garson için sistematik 404 üretirdi.
- `itemsPreview` **lateral subquery** ile hesaplanır (her sipariş için ilk 3 kalem adı); ana sorgu tek round-trip kalır.
- **PII sızıntısı yok:** projeksiyon müşteri telefonu/adresi **taşımaz** — çağıran zaten o müşterinin bağlamındadır, tekrarlamak gereksiz yüzeydir.

#### K4 — Kapsam: **müşteriye bağlı TÜM siparişler** (yalnız paket değil) · iptaller **dahil ama işaretli**.

- `orders.customer_id = :id` olan her sipariş döner. Gerekçe: bir müşteri hem paket sipariş verip hem salona oturmuş olabilir (dine_in siparişine müşteri atama akışı **zaten var** — `orders-assign-customer.test.ts`). "Yalnız takeaway" filtrelemek, kullanıcının gördüğü sayacı (`totalOrders`) listeyle **çelişkiye** düşürürdü — sayaç 12 der, liste 7 satır gösterir; bu bir hata raporu doğurur.
- `status = 'cancelled' | 'void'` siparişler **listelenir**, ancak UI'da görsel olarak ayrışır (K7.3) ve `totalCents` üstü çizili gösterilir. Gizlemek, "geçen hafta verdiğim siparişi göremiyorum" sorusunu doğurur; dürüst liste daha iyidir.
- **Soft-delete edilmiş müşterinin geçmişi:** müşteri `deleted_at IS NOT NULL` ise uç **404** döner (K1.3). Siparişler DB'de kalır (denetim izi), yalnız bu okuma yüzeyinden erişilmez.

#### K5 — RBAC: **admin + cashier + waiter**. `kitchen` **HARİÇ**.

- `authorize(['admin','cashier','waiter'])` — `/customers` ailesinin **cashier-paritesi** kuralıyla birebir aynı (ADR-039 K2). Yeni bir yetki modeli icat edilmez; ADR-034'ün "RBAC tek mekanizma = `authorize`" kuralı geçerlidir.
- **Karar geçmişi (dürüstçe kayda geçer):** bu ADR'nin ilk taslağında uç **waiter'a kapalıydı**; gerekçe "müşteri harcama geçmişini garsona açmak ayrı bir KVKK kararıdır" idi. O ayrı karar **ADR-039 S1'de verildi ve ürün sahibi (c) tam erişimi seçti** → burada da waiter açılır. İki ADR'yi ayrışık bırakmak, aylar sonra "web'de garson göremiyor ama mobilde görüyor" tipi bir tutarsızlık üretirdi ([[feedback_adr_sibling_drift]]).
- **`kitchen` hariçtir** — mutfak terminalinin müşteri verisiyle hiçbir işi yoktur (ADR-039 K10 ile hizalı).
- **Bu ADR yine de mobil uygulamaya kod EKLEMEZ** (K10.2): uç garsona açıktır ama mobil istemcide geçmiş ekranı bu ADR kapsamında yazılmaz; mobil yüzey ADR-039'un işidir.

#### K5.1 — `GET /orders/:id` garson ABAC'ı **dar biçimde genişletilir**: `isOwn || isOpen || (customer_id IS NOT NULL)`.

**Sorun (implementer tespiti, 2026-08-23 — gerçek).** `apps/api/src/routes/orders.ts:2768-2774` bugün garson için `!isOwn && !isOpen → 404` uygular; yani garson yalnız **kendi açtığı** veya **hâlâ açık** siparişin detayını görür. K3'ün "satıra dokun → `GET /orders/:id`" kuralı ise tanımı gereği **kapalı/terminal** ve çoğu zaman **başkasının açtığı** siparişlere uygulanır. İkisi bir arada bırakılırsa garson için **sistematik 404** üretir: liste satırı görünür, dokununca "sipariş bulunamadı" der. Bu, en kötü hata sınıfıdır — yetki reddi değil, **kırık ürün** gibi görünür.

**Karar.** `GET /orders/:id` içindeki garson kontrolüne **üçüncü bir izin koşulu** eklenir:

```
waiter erişebilir  ⟺  isOwn  ||  isOpen  ||  order.customer_id !== null
```

Kısıtlamanın gerekçesi ve sınırı:
- **Yeni yetki verilmiyor, mevcut yetki tutarlı hale getiriliyor** — erişim KOŞULU açısından. K5 gereği garson `GET /customers/:id/orders`'ı zaten çağırabiliyor ve o siparişlerin varlığını/tipini/tutarını/ilk 3 kalemini görebiliyor; `customer_id IS NOT NULL` koşulu bu listeyle **hangi siparişlere dokunabileceği** açısından çakışır.
- **Düzeltme (2026-08-24, security-reviewer bulgusu — CONFIRMED, kayıt doğruluğu).** "Garson, listeleyebildiğinden fazlasına erişemez" cümlesi **içerik** açısından yanlıştır: `GET /orders/:id` `.selectAll()` ile tam satırı döner — `delivery_address_snapshot` ve `delivery_note` dahil (K3'ün özet listesi bunları **bilinçli olarak taşımaz**, K3.3/K3'e bkz). Yani garson artık, geçmiş+müşteri-bağlantılı bir siparişe dokunduğunda, o siparişin **tam teslimat adresini** de görür — yalnız var-olma/tutar/kalem değil. **Bu, ADR-039 S1=(c) "tam erişim" kararıyla (ürün sahibi, 2026-08-21, iki kez teyit) TUTARLIDIR** ve o kararın kapsamına zaten dahildir (garson kasiyerle eş müşteri-verisi erişimine sahip olacak, adres dahil) — ayrı bir onay gerektirmez. Yanlış olan yalnız **bu paragrafın ifadesiydi**, davranış değil; şimdi doğru kaydedilmiştir. Adres maskeleme **YAPILMAZ** (S1=(c) kapsamında zaten açık).
- **`customer_id IS NULL` olan siparişler (tipik salon adisyonları) kapalıysa garsona KAPALI kalır.** ADR-008/ADR-025 K4'ün "garson geçmiş salon adisyonlarını kurcalayamaz" ilkesi **korunur**; yalnız müşteri-bağlantılı siparişler istisnadır.
- **Sipariş ID'si UUID'dir**; enumeration yolu yoktur. Garsonun bir ID'ye ulaşmasının tek meşru yolu, kendisine açık olan müşteri-geçmişi listesidir.
- **Yanıt şekli ve içeriği DEĞİŞMEZ** — role göre ayrı projeksiyon **üretilmez** (ADR-034 ruhu: tek mekanizma, tek şekil).
- **Yalnız okuma.** Bu genişletme **yalnız `GET /orders/:id`** içindir. Sipariş üzerinde yazma yapan hiçbir uç (`PATCH`, kalem ekleme, ödeme, iptal, void) bu koşulu **almaz**; onların ABAC'ı olduğu gibi kalır. Kod incelemesinde bu açıkça doğrulanır.

**Neden diğer iki seçenek reddedildi:**

| Seçenek | Neden reddedildi |
|---|---|
| **(a) "Dokun → detay"ı tamamen kaldır** (satırlar tıklanmaz) | Garsonu kurtarmak için **kasiyeri de** sakatlar. Asıl operasyonel talep, telefondaki müşterinin *"her zamankinden"* dediğinde kasiyerin **ne yediğini** görmesidir; `itemsPreview` 3 kalemle kesilir. Detayı kapatmak talebin özünü yarım bırakır ve kullanıcıyı ayrı bir ekrana yollar — sipariş alırken bu yapılamaz (sepet riski, K7.2/F alternatifi) |
| **(c) Müşteri-geçmişine özel yeni dar detay ucu** (`GET /customers/:id/orders/:orderId`) | **İkinci bir sipariş-detay okuma modeli** demektir; K3'ün ve [[feedback_adr_sibling_drift]] dersinin doğrudan ihlali. İki uç zamanla ayrışır (ADR-033 void alanları, ADR-013 override alanları biri güncellenir diğeri unutulur). Ayrıca güvenlik kazancı **yok**: aynı veriyi aynı role gösterir |

**KVKK notu.** Bu genişletme, ADR-039 S1=(c) ile ürün sahibinin verdiği "garsona kasiyer-paritesi müşteri erişimi" kararının **doğal sonucudur**; yeni bir risk sınıfı açmaz. Yine de `security-reviewer` gate'i bu maddeyi ayrıca denetler (DoD 25).

#### K6 — Migration 053: **yalnız index** (kolon/constraint/backfill YOK).

| Öğe | Tanım |
|---|---|
| Dosya | `packages/db/migrations/053_orders_customer_history_idx.sql` — **PR açmadan önce `gh pr list --state open` ile 053 numarasının boş olduğu doğrulanır** ([[feedback_pr_merge_collision_avoidance]]) |
| Index | `CREATE INDEX IF NOT EXISTS orders_tenant_customer_created_idx ON orders (tenant_id, customer_id, created_at DESC, id DESC) WHERE customer_id IS NOT NULL` |
| Neden kısmi | Salon siparişlerinin çoğunda `customer_id IS NULL`; kısmi index hem küçük kalır hem INSERT maliyetini (sıcak yol: sipariş oluşturma) minimumda tutar |
| Neden bu kolon sırası | Sorgu birebir `WHERE tenant_id=? AND customer_id=? ORDER BY created_at DESC, id DESC LIMIT n` — index bu erişimi tam karşılar, keyset cursor dahil |
| DEFAULT / NOT NULL / CHECK / backfill / yeni kolon | **HİÇBİRİ YOK.** Tablo yeniden yazımı yok |
| Yön | **Forward-only, DOWN YOK** (ADR-003 §9.5c) |
| Geri alma | Kod revert + `pm2 restart pos-api`. Index nötrdür, düşürülmez |
| Incremental test | **Lokal `pos_dev` (mevcut veri, güncel head) üzerinde** koşturulur — fresh-CI yeşili yanıltıcıdır ([[feedback_enum_migration_incremental_test]], [[feedback_local_dev_db_migration_drift]]). Test DB'si `pos_test`, `pos_dev` **değil** ([[feedback_local_test_db_separate]]) |
| `generated.ts` | Index şema tipi üretmez → codegen çıktısı **değişmemeli**; `git diff generated.ts` boş olmalı |

#### K7 — Web UI: **tek paylaşılan bileşen, iki tetikleyici** (S1=(c) varsayımıyla).

**K7.1 — Bileşen:** `CustomerOrderHistory` (`apps/web/src/features/customers/components/`). Tek kopya; iki yerden kullanılır. İkinci bir liste yazılması **yasak**.

**K7.2 — İki tetikleyici:**
1. **`CustomerDetailPage`** (admin/müşteriler ekranı): `:609`'daki TODO yorumunun yerine "SON SİPARİŞLER" bölümü. Mevcut `section` deseniyle (Notlar/Telefonlar/Adresler kartlarıyla aynı görsel dil). **TODO yorumu silinir** — CLAUDE.md borcu kapanır.
2. **Paket sipariş akışı** (talebin kendisi): `OrderScreenPage` müşteri butonunun yanında / `CustomerPickerModal`'da seçili müşteri satırında **"Geçmiş"** aksiyonu → aynı bileşeni bir **drawer/modal** içinde açar. Sepet durumu **korunur** (kapanınca kullanıcı bıraktığı yere döner; hiçbir navigasyon `OrderScreenPage`'i unmount etmez — sepet sızıntısı dersi, S112).

**K7.3 — Satır anatomisi (yoğun saatte 2 saniyede okunur):** 1. satır **tarih + tip rozeti** (Salon/Paket) + **tutar** (sağda, `tabular-nums`); 2. satır `itemsPreview` (tek satır, taşma `…`). İptal/void satırı soluk + üstü çizili tutar + `t('customers.orderHistory.cancelledBadge')`. Satıra dokunma → kalem detayı (`GET /orders/:id`, K3) — **üç rol için de aynı davranış**; garson erişimi K5.1 ile güvence altındadır, role göre şartlı tıklanabilirlik **yazılmaz**. Detay salt-okunurdur: içinde hiçbir aksiyon (yeniden bas, düzenle, iptal, tekrarla) **yoktur** (K10.1/K10.7).

**K7.4 — Boş durum dürüsttür:** "Bu müşterinin geçmiş siparişi yok." Sahte iskelet/placeholder satır **yok**.

**K7.5 — Yükleme geçmişi baskı ALTINDA olmamalı:** bileşen kendi `isPending` durumunu gösterir; müşteri seçimini veya sipariş almayı **asla bloke etmez**. Uç hata verirse bölüm satır-içi hata gösterir (toast değil — [[feedback_transient_ui_live_verification]]) ve sipariş akışı normal devam eder. Geçmiş bir **kolaylıktır**; sipariş almayı durdurma yetkisi yoktur.

**K7.6 — i18n:** tüm metinler `customers.orderHistory.*` altında `tr.json`'da. Hardcoded string YOK (CLAUDE.md 4. direktif). Tip rozetleri için **mevcut** anahtarlar yeniden kullanılır (`takeaway.*` / sipariş tipi etiketleri); ikinci çeviri tablosu açmak drift'tir.

#### K8 — Realtime YOK.

Geçmiş listesi socket olayına abone **olmaz**. Açıldığı anda taze çekilir (`staleTime` kısa), gerisi statiktir. Gerekçe: geçmiş tanımı gereği geçmiştir; canlı abone etmek ADR-010 emit kontratına yeni bir yüzey ekler ve karşılığı sıfırdır.

#### K9 — Performans hedefi (NFR).

`GET /customers/:id/orders` **p95 < 150 ms** (limit=10, index-only erişimle). DoD'de `EXPLAIN (ANALYZE)` çıktısı `orders_tenant_customer_created_idx` kullanımını göstermelidir — index'in "yazıldı" olması değil **kullanıldığı** kanıtlanır.

#### K10 — Kapsam DIŞI (bu ADR NE YAPMAZ)

1. **"Aynısını tekrarla" / geçmiş siparişi sepete kopyalama** — YOK (S3=(a)). Ayrı ADR gerektirir.
2. **Mobil uygulamada geçmiş görünümü (istemci kodu)** — bu ADR'de YOK. Uç garsona **açıktır** (K5), ancak mobil ekranı ADR-039'un kapsamındadır; burada RN kodu yazılmaz.
3. **`GET /orders`'a `customerId` filtresi** — YOK (K1.2).
4. **Yeni sipariş-detay ucu** — YOK; mevcut `GET /orders/:id` kullanılır (K3), yalnız garson ABAC'ı K5.1 ile dar biçimde genişletilir. Rol-bazlı ikinci projeksiyon da YOK.
5. **Müşteri harcama istatistiği** (toplam ciro, ortalama sepet, favori ürün) — YOK. Bu bir **rapor**tur, ADR-015 dünyasına aittir; istenirse v5.1.
6. **Tarih aralığı filtresi / arama** liste içinde — YOK (S2=(b): son 10 + "daha fazla" yeter).
7. **Geçmişten fiş yeniden basma** — YOK. Baskı yolu ADR-004/ADR-032 otoritesindedir; buraya ikinci bir tetikleyici konmaz.
8. **Yeni audit olayı** — YOK. Okuma ucudur; `AuditEventTypeSchema` + `ALLOWED_KEYS` üçlü kontratına (ADR-024) dokunulmaz.
9. **`customers.totalOrders` sayacının hesaplanma biçimi** — DEĞİŞMEZ. Liste ile sayaç arasında küçük tutarsızlık çıkarsa (ör. iptaller) bu ayrı bir bulgudur, burada düzeltilmez; DoD'de **gözlenip raporlanır**.

---

### Alternatifler (değerlendirilen ve reddedilen)

| Alternatif | Neden reddedildi |
|---|---|
| **A. `GET /orders?customerId=`** (mevcut ucu genişlet) | Üç yapısal çelişki: bugün-varsayılanı, garson ABAC'ı (açık-adisyon-only) ve sayfalamasız pano şekli. K1.2'de ayrıntılı |
| **B. Sipariş kalemlerini de aynı yanıtta döndür** | Yanıt boyutu müşteri başına doğrusal büyür; kullanıcı 10 siparişin 10 kalem listesini **aynı anda okumaz**. Detay isteğe bağlı çekilir (K3) |
| **C. Offset sayfalama** | Yeni sipariş araya girince sayfa kayar, tekrar/atlama üretir (K2) |
| **D. Yalnız `CustomerDetailPage`'e ekle (admin-only)** | Talebin özü **sipariş alma akışında** görmek; admin ekranına gömmek talebi karşılamaz |
| **E. Yalnız sipariş akışına ekle** | `CustomerDetailPage:609` TODO'su açık kalırdı; ileride ikinci bir geçmiş bileşeni doğardı (drift) |
| **F. Ayrı bir "Müşteri Geçmişi" sayfası/route** | Yeni pencere-durumu + navigasyon maliyeti; kasiyer sipariş alırken sayfadan **çıkamaz** (sepet riski). Drawer doğru kaptır |
| **G. Materialized view / özet tablo** | Erken optimizasyon. Tek tenant, sipariş hacmi düşük; kısmi index yeterli (K6/K9). Ek yazma yolu = ek tutarsızlık kaynağı |

---

### Sonuçlar

- (+) Kasiyer, telefondaki müşterinin ne yediğini **sipariş alırken** görür → sipariş süresi ve hata oranı düşer (talebin asıl amacı).
- (+) `CustomerDetailPage.tsx:609`'daki **açık TODO borcu kapanır** — CLAUDE.md "TODO bırakıp merge etme" kuralının geriye dönük ihlali giderilir.
- (+) Yazma yolu, para akışı, baskı, realtime ve mobil **hiç değişmez** → risk profili dar; geri alma tek revert + restart.
- (+) Migration additive ve yalnız kısmi index → canlı tabloda kilit ~ms, backfill yok, `generated.ts` değişmez.
- (−) Yeni bir okuma yüzeyi: kasiyer **ve garson** artık müşteri harcama geçmişini görüyor (ADR-039 S1=(c) sonrası). Kasiyer için bu doğaldır (zaten ödeme alıyor); garson için **bilinçli bir KVKK risk kabulüdür** ve gerekçesi ADR-039'da kayıtlıdır.
- (−) Kapsam v3 paritesinin dışına çıkar; bu ADR o büyümenin gerekçeli kaydıdır.
- (−) K5.1 ile `GET /orders/:id`'nin garson ABAC'ı **genişler**: müşteri-bağlantılı kapalı siparişlerin detayı garsona açılır. Bilinçli ve dar (salon `customer_id IS NULL` siparişleri korunur), ancak "garson yalnız kendi/açık siparişini görür" cümlesi artık **koşulsuz doğru değildir** — ADR-008/ADR-025 K4 okunurken bu istisna hatırlanmalıdır.
- (−) Keyset cursor, offset'ten daha fazla kod ve daha fazla test ister (bozuk cursor, aynı-timestamp beraberliği). Doğruluk için ödenen bilinçli maliyet.
- (−) `itemsPreview` lateral subquery, sorguyu basit bir `SELECT`'ten karmaşıklaştırır. `EXPLAIN` kanıtı DoD'de bu yüzden zorunlu (K9).

---

### Definition of Done (implementer'a devir listesi)

**Şema**
1. Migration `053_orders_customer_history_idx.sql` — K6 tablosundaki **tam** tanım (kısmi index, DOWN yok). PR öncesi açık PR'larda 053 numarası kullanılmamış olduğu doğrulanır.
2. `pnpm codegen` çalıştırılır; `git diff generated.ts` **boş** (index tip üretmez). Elle düzenleme YOK.
3. Migration **lokal `pos_dev` (mevcut verili, güncel head)** üzerinde incremental koşturulur; testler `pos_test`'e koşar.

**Sözleşme**
4. `packages/shared-types/src/customer.ts` — `CustomerOrderSummarySchema` + `CustomerOrderHistoryQuerySchema` + `CustomerOrderHistoryResponseSchema` (K1.3/K3). **Yeni dosya açılmaz**, mevcut customer dosyasına eklenir.
5. Yanıt şekli JSDoc'ta **birebir** yazılı: `{ data: { items, nextCursor } }` — [[feedback_api_response_shape_inconsistency]] dersi.
6. `totalCents` integer kuruş; hiçbir yerde float yok.

**Sunucu**
7. `apps/api/src/routes/customers/index.ts` — `GET /:id/orders`; `authorize(['admin','cashier','waiter'])` (K5); `/:id` alt-rotalarının mevcut mount sırasına uyulur.
8. Müşteri varlık + tenant + `deleted_at` kontrolü → 404 `CUSTOMER_NOT_FOUND` (mevcut kod, yeniden tanımlanmaz).
9. Keyset sorgusu **tek** round-trip: kalem sayısı `LEFT JOIN ... GROUP BY`, `itemsPreview` lateral. **N+1 YOK** (kod incelemesinde açıkça doğrulanır).
10. Bozuk `cursor` → 400 `VALIDATION_ERROR`; sessiz başa-sarma **yok**.
11. TS strict, `any` YOK.
11a. `apps/api/src/routes/orders.ts:2768-2774` — garson koşulu `!isOwn && !isOpen && result.order.customer_id === null → 404` biçimine getirilir (K5.1). **Yalnız bu `GET` handler'ı** değişir; sipariş üzerinde yazan hiçbir uç dokunulmaz. Değişen satır sayısı tek haneli olmalı (cerrahi değişiklik).

**Web**
12. `CustomerOrderHistory` **tek** bileşen; `CustomerDetailPage` (`:609` TODO'su **silinir**) + paket akışı drawer'ı aynı bileşeni kullanır (K7.1/K7.2).
13. Drawer açılıp kapanması `OrderScreenPage`'i unmount **etmez**, sepet korunur (S112 sepet sızıntısı regresyonu).
14. Uç hatası/boş liste → satır-içi mesaj; sipariş alma akışı **bloke olmaz** (K7.5).
15. i18n: `customers.orderHistory.*` `tr.json`'a; tip rozetleri için mevcut anahtarlar yeniden kullanılır; hardcoded string YOK.

**Test**
16. `apps/api`: sayfalama (limit sınırı, `nextCursor` round-trip, **aynı `created_at`'li iki siparişte tekrar/atlama yok**), bozuk cursor → 400.
17. `apps/api`: RBAC — admin **200**, cashier **200**, **waiter 200** (ADR-039 S1=(c)), kitchen **403**, anonim **401**. Garson yanıtı admin/cashier yanıtıyla **birebir aynı** (ayrı projeksiyon yok).
17a. `apps/api` (K5.1 — `GET /orders/:id` ABAC): (i) garson + **kapalı** + **başka garsonun açtığı** + `customer_id` **dolu** sipariş → **200**; (ii) aynı koşullarda `customer_id` **NULL** → **404** (salon geçmişi kapalı kalır — regresyon koruması); (iii) garson yanıtı admin yanıtıyla **birebir aynı** (ayrı projeksiyon yok); (iv) cross-tenant sipariş → **404**.
17b. `apps/api`: garsonun **yazma** uçlarındaki (kalem ekleme / ödeme / iptal) yetkisi K5.1'den **etkilenmemiş** — mevcut testler yeşil kalır, yeni bir izin sızmaz.
18. `apps/api`: **cross-tenant müşteri → 404** ve başka tenant'ın siparişi listede **yok** (izolasyon assert'i).
19. `apps/api`: sıralama en-yeni-önce; `cancelled`/`void` sipariş **listede** ve doğru işaretli (K4); soft-delete müşteri → 404.
20. `apps/api`: yanıt **PII taşımıyor** (telefon/adres alanı yok) — alan-sızıntısı assert'i.
21. `apps/web` unit: boş durum metni; hata durumunda sipariş akışının çalışmaya devam etmesi.
22. **`EXPLAIN (ANALYZE)` çıktısı** `orders_tenant_customer_created_idx` kullanımını gösterir (K9); DoD'ye yapıştırılır.
23. FK/cleanup zinciri: test fixture'ları `customers`+`orders` çaprazını kırmadan temizler ([[feedback_cross_fk_test_cleanup_chain]], [[feedback_api_integration_test_fixtures]]).

**Gate'ler**
24. `db-migration-guard` **ZORUNLU** (Migration 053 — canlı tabloya index).
25. `security-reviewer` **ZORUNLU** — yeni okuma yüzeyi + RBAC + tenant izolasyonu + PII projeksiyonu (KVKK: müşteri harcama geçmişi kişisel veridir).
26. `hci-reviewer` + `turkish-ux-reviewer` **ZORUNLU** (iki yeni görünüm, biri sıcak sipariş akışında) · `i18n-key-checker` **ZORUNLU**.
27. Kapsam kilidi teyidi: K10 listesinin **hiçbir** maddesi PR'a sızmamış (özellikle: "aynısını tekrarla", mobil, harcama istatistiği, geçmişten fiş basma).

---

