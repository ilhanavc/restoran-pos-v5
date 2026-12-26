## ADR-013 — Sipariş Alma UI Mimarisi (Phase 2 Order Screen)

**Bağlam:** v3'ün `OrderScreen.jsx` ~1400 satır tek component; v5 web tarafı sıfırdan. v3 davranışsal paritesi (Sub-agent v3-reference raporu, Session 49 2026-05-01 keşfi) baz alınır. 5 ekran görüntüsü referans.

### Karar 1 — Pending changes saf local state

`Kaydet` basılmamış kalemler React state'inde (`useCart` hook); sunucuda "draft order" YOK. F5 = pending kayıp.

**Gerekçe:** v3 paritesi; sunucu state karmaşası önlenir; idempotency POST /orders ile zaten korunuyor. Restoran pratiğinde Kaydet sonrası başka iş yapılır, F5 risk düşük.

**v5.1 forward-ref:** localStorage auto-save opsiyonu.

### Karar 2 — Snapshot zamanı = Kaydet anında server-side

`Kaydet` → POST /orders/:id/items. Sunucu o anki `unit_price_cents`, `vat_rate_snapshot`, `name_snapshot`, `extra_price_cents_snapshot` değerlerini hesaplar ve order_items satırına yazar. UI hesabı (cart total) yalnız ön-gösterim; otorite sunucu.

**Gerekçe:** Tampering önleme, idempotent replay safety, audit kanıt.

### Karar 3 — Concurrency: Socket warning (B varyantı)

Aynı masaya 2+ kullanıcı eş zamanlı girerse Socket.IO emit `order:edit_session_started` event'i diğer açık session'lara duyurur. UI banner: "X kullanıcısı bu masada da yazıyor". Blokaj YOK; sunucu append-only kabul eder.

**Reddedilen alternatifler:** Optimistic locking (paralel masaya yazma neredeyse olmuyor — kullanıcı gözlemi); pessimistic lock (UX yıkıcı).

### Karar 4 — Component yapısı

```
OrderScreenLayout (3-pane: header / catalog+adisyon / sticky bottom)
├─ ProductCatalog       — kategori sekmeleri + arama + ürün kartları grid
├─ AdisyonPanel         — sağ panel: empty / pending / persisted modları
├─ BottomActionBar      — sticky: Ara toplam + Toplam + state-based buttons
└─ Modals (PR-6+)       — AttributePicker, OrderProductDetail, QuickPayment

Hook'lar:
- useCart()             — pending kalem state (lokal)
- useOrder(orderId)     — sunucu state (react-query)
- useCatalog()          — kategori + ürün listesi
```

### Karar 5 — Adisyon panel: persisted üstte, pending altta

Sağ panel layout (top→bottom):
1. Header: "Adisyon" + "X kayıtlı ürün" + Taşı + ×
2. **MEVCUT ÜRÜNLER** (varsa) — persisted satırlar, her birinde actor rozeti (`username · HH:mm`)
3. **YENİ ÜRÜNLER** (varsa) — pending satırlar, üst sınırda mor border-left accent
4. Empty state: clipboard ikonu + "Ürün ekleyin"

Actor = `users.username + order_items.created_at`. Username artık doğru değer (Görev 35 backend bug fix).

### Karar 6 — Quantity 0 davranışı

- **Pending kalem qty 0:** lokal state'ten çıkar (filter), UI'dan kaybolur.
- **Persisted kalem qty 0 girilemez** (min=1); silmek için **void aksiyonu** = `PATCH /orders/:orderId/items/:itemId { status: 'cancelled' }`. Soft delete, audit korunur.

**Yetki (v3 paritesi):**
- `status='new'` → her rol cancel
- `status !== 'new'` (mutfağa gönderilmiş) → admin/cashier

### Karar 7 — Routing

- `/tables` — masalar listesi (PR-11 genişler)
- `/tables/:tableId/order` — masa detay (PR-1)
- Geri butonu `/tables` (NavLink, deep link)
- `/tables/:tableId/order/payment` — split ödeme (PR-7)
- Paket sipariş routing PR-12'de netleşir

### Karar 8 — i18n key namespace

- `order.*` — sipariş alma genel
- `order.cart.*` — pending sepet (qty stepper, Kaydet)
- `order.adisyon.*` — sağ panel (MEVCUT ÜRÜNLER, empty state, actor format)
- `order.attributes.*` — varyant + özellik modal (PR-6)
- `order.takeaway.*` — paket siparişler (PR-12)
- `payment.*` — ödeme akışı (ADR-014)

### Cross-ref

- ADR-003 §7 (snapshot), §8 (soft delete), §10 (orders/payments invariant)
- ADR-002 §10.4 (audit transaction atomicity)
- ADR-004 (Print Agent — mutfak ticket routing)
- ADR-009 (Areas — masa listesi bölge sekmesi)
- ADR-010 (Socket.IO — concurrency banner)
- ADR-012 (Attribute Groups — varyant + özellik modal datası)
- v3 READ-ONLY: `D:\dev\restoran-pos-v3\client\src\components\orders\OrderScreen.jsx`, `useCart.js`, `orderActionPolicy.js`

<!-- ADR-013 Accepted (2026-05-01, Session 49). 8 karar onaylandı: pending local, snapshot server, concurrency=B socket warn, component yapısı, persisted üstte, qty0 pending-vs-persisted ayrımı, /tables/:id/order routing, i18n namespace. -->

#### §9 — Amendment 2026-05-02 (PR-4 öncesi netleştirmeler)

v3 backend deep-dive (Session 49+, `docs/v3-reference/order-backend-deep.md`) sonrası kullanıcı 4 karar onaylandı:

**Karar 9.1 — `orders.status` default = `'open'` (v3 `'saved'` yerine)**

Yeni sipariş `INSERT` anında `status='open'`. v3'ün `'saved'` etiketi tarihsel yamadan kalma; mimari değer üretmiyor. Türkçe karşılığı "açık" — kasiyerlerin sözlü dili ile eşleşiyor. Status FSM (ADR-013/v3 paritesi):

```
open → in_kitchen → preparing → ready → served → closed
open → cancelled
served → closed | cancelled
closed/cancelled → terminal
```

Backend `POST /orders` handler `status='open'` insert eder.

**Karar 9.2 — Comp (ikram) toggle yetkisi: admin + cashier (kitchen HARIÇ)**

v3'te `staffAndKitchen` (admin|cashier|waiter|kitchen) izinli; v5'te kitchen rolü hariç tutulur. İkram = parasal/ticari karar, mutfak personeli sözlü olarak söyler, kasiyer/yönetici onaylar. Suistimal yüzeyi daralır (mutfak kendi hatasını ikram edip gizleyemez).

Endpoint: `PATCH /orders/:orderId/items/:itemId { is_comped: true }` — `authorize(['admin','cashier'])`.

**Karar 9.3 — `orders.comped_amount_cents` kolonu YOK (v5.1 backlog)**

İkram tutarı raporda gerekirse runtime SUM hesaplanır (`SUM(unit_price_cents * quantity) WHERE is_comped=true`). v5.0 MVP'de gün sonu raporu basit; ayrı kolon "ölü kod" riski. Performans sorunu çıkarsa v5.1 amendment ile eklenir.

**Karar 9.4 — `pricing_policy_version` mekanizması YOK (v5.1+ backlog)**

İndirim/kampanya/promosyon altyapısı v5.0 MVP scope'u dışı (anchor: "Adisyo değil, küçük restoran"). Bu kolon eklemek = ölü kod. İndirim sistemi ayrı ADR (v5.1+) ile geleceğin işi.

**Cross-ref:** `docs/v3-reference/order-backend-deep.md` "Kritik v3↔v5 Uyumsuzluklar" tablosu güncellenir; PR-4 (`POST /orders` schema + service) bu kararları implement eder.

<!-- ADR-013 §9 Amendment Accepted (2026-05-02, Session 49 devamı). 4 karar: status='open' default, comp admin/cashier only, comped_amount kolonu v5.1, pricing_policy_version v5.1. -->

#### §10 — Amendment 2026-05-02 (PR-6 öncesi: özellik/varyant modal kapsamı)

v3 OrderScreen + AttributePickerModal + OrderProductDetailModal kaynak okumasından çıkan davranış paritesi. PR-6 öncesi 5 karar onaylandı:

**Karar 10.1 — Ürün kartı tıklaması: modal AÇMAZ (v3 paritesi)**

Ürün katalogundaki karta tıklamak → `quickAdd(product)` → sepete `+1`, default porsiyon (varsa `is_default=1`, yoksa ilk), boş özellik. Zorunlu özellik olsa bile modal açılmaz; kasiyer/garson sonra **sepetteki satıra tıklayıp** düzenler.

**Gerekçe:** v3 davranışı; rush-hour'da hızlı ekleme (parmakla "tık-tık-tık" 5 ürün); zorunlu özellik validasyonu Kaydet anında (POST `/orders/:id/items`) sunucu tarafında zaten yapılıyor (Karar 10.4).

**Karar 10.2 — Satır tıklaması: `OrderProductDetailModal` (porsiyon + özellik + not)**

Sepetteki pending kalem veya persisted kalem satırına tıklama → `OrderProductDetailModal` açılır. Tek modal hem porsiyon, hem özellik grupları, hem note düzenler. Persisted + comp olmayan kalemde de düzenleme açık (qty/portion düzenleme = void+yeniden ekle değil; note serbest, porsiyon kısıtı `canEditOrderItem` ADR-013 §6 kuralı).

**Reddedilen alternatif:** Ayrı `AttributePickerModal` — v3'te kodda var ama hiçbir yerden çağrılmıyor (ölü kod). v5'e taşımıyoruz; v5.1 backlog'a gönderilebilir, MVP'de YOK.

**Karar 10.3 — Özellik UI: kart-buton grid (v3 görsel paritesi)**

Modal içinde her özellik grubu için seçenekler **180px+ minmax grid** ile kart-buton olarak çıkar. Seçili → mor border + arka plan tonu + sağ üstte ✓ daire. Her butonun içinde: özellik adı (üst, fw 600), fiyat alt satır ("Ücretsiz" yeşil veya "+25,00 ₺" gri).

**Reddedilen alternatifler:** Checkbox listesi (sıkışık, dokunmatikte zor), küçük çip (fiyat sığmaz). v3 kart-buton zaten kanıtlı dokunmatik UI.

`is_required` zorunlu grup seçilmezse: grup başlığı kırmızı border-bottom + altında hata yazısı. Hata Kaydet anında değil, modal `Onayla` anında.

**Karar 10.4 — Composite row key: 4-tuple (modifiers v3 legacy → v5'te yok)**

Sepette aynı ürünün ikinci kez eklenebilmesi `(product_id, portion_id, attributes_hash, note)` 4-tuple eşleşmesine bağlı. v3 `modifiers` (legacy mod_groups) v5'te attribute_groups'a sıkıştırıldı (ADR-012); ayrı `modifiers_hash` slot'u YOK.

`attributes_hash` = `selected_attributes` array'inin `(group_id, option_id)` çiftlerinin sıralı JSON serializasyonunun hash'i (deterministik karşılaştırma için sıralama gerek). Frontend `useCart` hook'unda hesaplanır.

**Karar 10.5 — Sunucu otoritesi: `resolveAttributes()` POST `/orders/:id/items` içinde**

Frontend payload: `selected_attributes: [{ group_id, option_id }]`. Sunucu:

1. Ürünün attribute_groups + options ilişkisini DB'den çek (tenant-scoped).
2. `is_required=true` her grup için `selected_attributes`'ta en az 1 option olmalı; yoksa `400 MISSING_REQUIRED_ATTRIBUTE { group_id, group_name }`.
3. `selection_type='single'` grup için >1 option seçimi → `400 INVALID_ATTRIBUTE_SELECTION`.
4. Her seçili option için `extra_price_cents`'i DB'den oku, snapshot'la `order_item_attributes` satırlarına insert (Migration 017 tablosu).
5. `unit_price_cents = base_price + portion.delta_cents + Σ option.extra_price_cents` — sunucu hesaplar, frontend cart total yalnız ön-gösterim.

**Cross-ref:** ADR-012 (Attribute Groups Domain — selection_type, is_required, options), ADR-013 §2 (snapshot otoritesi sunucu), Migration 017 (`order_item_attributes` snapshot tablosu); v3 READ-ONLY: `D:\dev\restoran-pos-v3\client\src\components\orders\AttributePickerModal.jsx` (UI deseni referansı), `OrderProductDetailModal.jsx` (modal düzeni), `OrderScreen.jsx:1340-1395` (modal callback yolu); `docs/v3-reference/order-flow-deep.md:42-46` (composite key v3 5-tuple → v5 4-tuple uyarı).

<!-- ADR-013 §10 Amendment Accepted (2026-05-02, Session 51 PR-6 önü). 5 karar: kart→quickAdd modal yok, satır→OrderProductDetailModal, özellik UI kart-buton grid, 4-tuple row key (modifiers v5 yok), resolveAttributes sunucu otoritesi. -->

#### §11 — Amendment 2026-05-02 (PR-6 manuel test sonrası: porsiyon MVP)

§10.4 Karar 4 (4-tuple row key) ve §10.2 Karar 2 (modal kapsamı) "porsiyon UI v5.1 backlog" dedi; manuel test sonrası kullanıcı **v3 paritesi koruma** gerekçesiyle porsiyonu MVP'ye geri çekti. 3 karar onaylandı:

**Karar 11.1 — Porsiyon (variant) MVP'ye dahil**

`product_variants` (Migration 006) DB hazır; `ApiProduct.variants[]` zaten frontend'e geliyor. v3'te modal'da porsiyon seçici; pide gibi 1+ varyantlı ürünlerde **zorunlu**. Atlama = pratik kullanılamazlık.

OrderProductDetailModal'da **Adet ↔ Not arasında** porsiyon picker satırı (variants.length ≥ 1 ise). Kart-buton grid (özelliklerle aynı pattern), label + delta fiyat. Default = `is_default=true` veya ilk variant.

**Karar 11.2 — Composite row key 5-tuple'a yükseldi**

`rowId = productId|variantId|attributesHash(sorted)|note` — 5-tuple (variantId NULL yoksa boş string). v3 paritesi: aynı ürün farklı porsiyonla ayrı satır. Backend `resolveItemSnapshots` `variantId` opsiyonel parametresini alır, `product_variants.price_delta_cents` ile `unit_price_cents`'i ayarlar.

**Karar 11.3 — Snapshot kolonu order_items üstünde (3 yeni alan)**

Migration 021 `order_items` tablosuna ekler:
- `variant_id_snapshot UUID NULL` — FK YOK (variant soft-deleted olsa snapshot kalır, ADR-003 §7 paritesi)
- `variant_name_snapshot VARCHAR(80) NULL` — variant ad anlık kopyası
- `variant_price_delta_cents_snapshot INTEGER NULL` — fiyat farkı kopyası (audit + recalc bağımsızlığı)

`order_item_attributes` benzeri ayrı tablo değil; tek varyant satırı, kolon yeterli. Cross-ref: ADR-003 §7 snapshot invariant.

**Cross-ref:** §10 amendment row key 4-tuple → 5-tuple'a override; v3 `OrderProductDetailModal.jsx` portion picker görsel paritesi; `D:\dev\restoran-pos-v3\client\src\components\orders\OrderProductDetailModal.jsx:285-309` (showPortionPicker).

<!-- ADR-013 §11 Amendment Accepted (2026-05-02, Session 51 PR-6 manuel test). 3 karar: porsiyon MVP, 5-tuple row key, Migration 021 variant snapshot kolonları. -->

---

## ADR-013 Amendment 1 — Sipariş Oluşturma + Kalem-Ekleme Idempotency Kontratı (FAZ 1 / PR-3)

- **Durum**: Proposed (2026-07-12, FAZ 1 / PR-3 — derin denetim BLOCKER M10-A-01 kapatma; architect taslağı, İlhan onayı bekliyor; tasarım kilitli + execute-hazır, implementer paralel çalışacak)
- **Tarih**: 2026-07-12

### Bağlam

ADR-013 Karar 1 gerekçesi "idempotency POST /orders ile zaten korunuyor" der — **ama korunmuyor.** `apps/api/src/routes/orders.ts:872` yorumu bunu itiraf ediyor: "Idempotency key YOK (v5.1 forward-ref)". O erteleme ADR-013 döneminde (go-live ÖNCESİ, tek istemci yok) mantıklıydı. Bugün (2026-07-12) prod CANLI ve İKİ istemci de retry üretiyor:

- **Mobil** (`apps/mobile/src/screens/OrderScreen.tsx:148-193` `handleSave`): catch → Alert "Tekrar Dene" → aynı cart yeniden gönderilir. `http.ts:25` 15sn `AbortController` **"yanıt kayboldu"yu "istek hiç gitmedi"den ayıramaz** — istek sunucuya ulaşıp commit olmuş ama yanıt timeout'a takılmış olabilir; retry o durumu bilemez.
- **Web** (`apps/web/src/features/orders/` OrderScreenPage `handleSave`): aynı iki endpoint, elle yeniden-tıklama.

Sonuç, iki yolda farklı:
- **Açık-masa yolu (`POST /orders/:id/items`, `addItems`):** her retry kalemleri **deterministik duplike eder** → 2× mutfak fişi + şişmiş adisyon → müşteri fazla öder. DB'de hiçbir guard yok; her istek yeni satırlar açar.
- **Boş-masa yolu (`POST /orders`, create):** `orders (tenant_id, table_id)` open-dine_in unique index kısmi koruma verir → ikinci create `TABLE_ALREADY_OCCUPIED` (409). Ama istemci bu 409'u "ilk denemem başarılı mıydı yoksa gerçekten başkası mı oturdu?" diye **yorumlayamıyor** → belirsizlik.

**Emsal (birebir):** ADR-014 §4 + §10 Karar 10.10 ödeme idempotency'si. Migration `022_payments_idempotency_actor.sql` (`idempotency_key UUID NOT NULL` + `UNIQUE (tenant_id, idempotency_key)`), route header-VEYA-body middleware (`payments.ts:61-71`), repo `createTx` tek-satır guard: **`INSERT ... ON CONFLICT (tenant_id, idempotency_key) DO NOTHING`** → 0 satır dönerse tx sağlıklı kalır, replay SELECT güvenli (PR-2'de rafine edildi, DB-TX-05 dersi: eski catch-23505+recovery-SELECT deseni aborted-tx'te 25P02 ile patlıyordu). Bu Amendment o deseni sipariş yazımına taşır.

**Neden Amendment (yeni ADR-034 değil):** bu iş ADR-013 Karar 1'in **var-sayılan-ama-inşa-edilmemiş** idempotency garantisini fiilen teslim eder — ADR-013'ün kendi false-premise'ini kapatır. 6 ay sonra Karar 1'i okuyan biri garantinin kanıtını hemen altında bulur. ADR-004 Amd3/4/5 + ADR-027 Amd1 zaten "yeni-runtime-kontratı-yok ama davranış tamamlanıyor" işlerini Amendment tutuyor; bu da öyle (yeni endpoint yok, mevcut iki endpoint'in kontratı sertleşiyor).

### Karar 1 — Saklama modeli: iki endpoint, iki mekanizma (her ikisi tek-satır guard)

İki endpoint'in doğası farklı; tek generic çözüm yerine her birine doğal-guard verilir:

- **`POST /orders` (create, 1:1 sipariş):** `orders.idempotency_key UUID NULL` kolonu (022 paritesi). Guard satırı = **sipariş satırının kendisi** (ekstra tablo gerekmez). `UNIQUE (tenant_id, idempotency_key) WHERE idempotency_key IS NOT NULL` (partial → NULL legacy satırları indekslemez, NULL'lar çakışmaz).
- **`POST /orders/:id/items` (addItems, 1:N — bir sipariş N kez kalem-ekleme alır):** key order'a değil **İSTEĞE/BATCH'e** aittir. `order_items` çok-satırlı olduğu için üstüne unique konamaz (bir batch = birden çok satır). Bu yüzden **tek-satırlık batch işaretçi tablosu** `order_item_batches` (id, tenant_id, order_id, batch_key, created_by_user_id, created_at) + `UNIQUE (tenant_id, batch_key)`. Guard satırı = batch marker (payments'ın "payment satırı = guard" deseninin birebir analogu). Replay'de kalemler yeniden **eklenmez**; güncel sipariş `findByIdWithItems` ile döner.

**Not:** `order_items.batch_id` FK kolonu EKLENMEZ (gereksiz) — replay yanıtı zaten tüm güncel siparişi döndürüyor, "yalnız bu batch'in kalemleri"ni izole etmeye MVP'de gerek yok; marker tablonun tek işi race-safe guard. Migration net: **1 yeni tablo + 1 yeni kolon**, JSONB snapshot makinesi YOK.

### Karar 2 — Reddedilen: generic `idempotency_keys` tablosu (tenant, key, endpoint, response_snapshot JSONB)

REDDEDİLDİ. (a) **Snapshot bayatlama:** addItems sonrası sipariş total'i değişirse (başka batch, ödeme, void) replay'de dönen JSONB snapshot bayat olur → istemci yanlış total görür. Domain-özel guard'da kaynak-doğruluk hep canlı `findByIdWithItems`. (b) **Yeni generic altyapı + serialization/versiyonlama yükü** — kapsam kilidi: bu 1-restoranlık POS; ADR-014 bile generic tablo değil kolon+unique kullandı. Emsal parite = domain-özel. (c) Domain-özel batch tablosu generic-infra DEĞİL; tek-amaçlı, cerrahi — anayasa §7 "cerrahi değişiklik" ile uyumlu.

### Karar 3 — Reddedilen: `order_items.batch_key` kolonu + partial-unique hilesi

REDDEDİLDİ. Batch çok-satırlı; `UNIQUE (tenant_id, order_id, batch_key)` **ikinci kalemi reddeder** (aynı batch'te iki farklı ürün var). Sadece-ilk-satırı guard'layan partial index / composite-with-product unique kırılgan (aynı üründen 2 satır, attribute farkları). Tek-satırlık marker tablosu temiz ve race-safe.

### Karar 4 — Replay yanıt semantiği + istemci farkındalığı (şeffaf + gözlemlenebilir)

- **create replay** → `200` (201 DEĞİL) + `{ data: { order, items, replayed: true } }` (mevcut sipariş).
- **addItems replay** → `200` + `{ data: { order, items, replayed: true } }` (güncel tam sipariş; `findByIdWithItems`). Replay yolunda KDS enqueue YOK + realtime emit YOK (aşağıda Karar 6).
- **İstemci farkındalığı:** şeffaf — normal akış 200'ü başarı sayar, `replayed` alanını okumak zorunda değil. Ama alan **body'de mevcut** (payments `{ payment, replay: true }` paritesi; gözlem/debug + gelecekte "sunucu tekrarı yuttu" telemetri). Ekstra `X-Idempotency-Replay` HTTP header EKLENMEZ (payments header set etmiyor; body-flag paritesi yeterli, iki-yol tutarsızlığı olmasın). `replayed?: boolean` opsiyonel alan → geriye-uyumlu.

### Karar 5 — Key zorunluluğu: OPSİYONEL-BAŞLA (guard yalnız key varsa), NOT NULL v5.1'e ertelenir

**Deploy gerçeği:** monorepo tek-sürüm API + eşzamanlı deploy AMA **APK sideload → mobil güncellemesi kullanıcı elinde; ESKİ APK bir süre yaşayabilir.** Web taze servis edilir (anında yeni). Bu yüzden 022'nin `NOT NULL` yolunu **taklit etmeyiz**:

- `orders.idempotency_key` **NULLABLE başlar.** Key gönderen istemci → guard çalışır; key göndermeyen (eski APK) → legacy yol (bugünkü davranış, guard yok, duplikasyon riski ESKİ APK'da sürer ama sistem kırılmaz). Partial UNIQUE `WHERE idempotency_key IS NOT NULL` → çoklu NULL çakışmaz.
- `order_item_batches.batch_key` tablo-içi **NOT NULL** (satır YALNIZ key'li istek için yaratılır; keysiz eski istemci → marker tablosuna hiç girmez, kalemler doğrudan eklenir = legacy).
- **v5.1 takip:** eski APK filosu güncellendiği doğrulandıktan sonra (tek tenant → kolay teyit) ayrı migration ile `orders.idempotency_key` `NOT NULL`'a çevrilir + istemci key'i zorunlu kılınır. Bu Amendment'ta DEĞİL.

### Karar 6 — addItems replay'de yan-etki bastırma (KDS enqueue + realtime emit ROUTE'ta)

Mevcut kod: `repo.addItems` çağrısından SONRA, ROUTE içinde (`orders.ts:1095-1157`) KDS enqueue + `kitchen.orderSent` emit + tenant total emit yapılıyor. **Replay'de bunlar TEKRARLANMAMALI** (yoksa idempotency yarım kalır: kalem duplike olmaz ama 2. mutfak fişi yine basılır). Çözüm: repo `addItems` yerine `addItemsTx` `{ order, items, replayed }` döndürür; route KDS/emit bloğunu **`if (!result.replayed)`** ile sarar (payments'ın `replayed` sinyali paterni birebir). create tarafında replay zaten yeni sipariş insert etmediği için dine_in KDS hook'u (l.~1000) çalışmaz — ama create replay yolunda da hook `if (!replayed)` guard'ıyla korunur (savunmacı).

### Karar 7 — Repo değişiklikleri (aborted-tx-safe ON CONFLICT deseni — PR-2 dersini referans al)

`packages/db/src/repositories/orders.ts`:

- **`createTx`** (create'i tx'e sar): (1) key varsa tx-içi pre-check SELECT (tenant, idempotency_key) → varsa `{ order, items, replayed: true }`. (2) INSERT orders `...onConflict(['tenant_id','idempotency_key']).doNothing()`. (3) 0 satır dönerse → replay SELECT (payments.ts:282-297 deseni; **catch-23505 recovery-SELECT KULLANMA** — aborted-tx'te 25P02 patlar; conflict yutulduğu için tx sağlıklı, düz SELECT güvenli). (4) `TABLE_ALREADY_OCCUPIED` unique'i ayrı `catch`'te kalır (idempotency-dışı ihlal; `mapPgError` → RepositoryError). Guard sırası: idempotency pre-check ÖNCE → başarılı-create'in retry'ı 200 replay döner, **409 DEĞİL** (Bağlam belirsizliği çözülür).
- **`addItemsTx`** (mevcut `addItems`'i tx-wrap + batch guard): key varsa (1) INSERT `order_item_batches` `...onConflict(['tenant_id','batch_key']).doNothing()`. (2) 0 satır → replay: kalem insert ETME, `findByIdWithItems` → `{ order, items, replayed: true }`. (3) satır girdiyse → mevcut kalem-insert mantığı + `replayed: false`. Key yoksa → legacy: bugünkü doğrudan insert, `replayed: false`.
- Actor FK: `order_item_batches.created_by_user_id UUID NULL REFERENCES users(id) ON DELETE SET NULL` — **all-or-none CHECK'e KOYMA** (soft-void dersi: actor-FK + hard-delete = 23503/23514; nullable SET NULL + CHECK'siz doğru).

### Karar 8 — Route değişiklikleri (header/body middleware paritesi)

`apps/api/src/routes/orders.ts`:

- Her iki endpoint'e payments'taki header→body middleware (`payments.ts:61-71` birebir): `Idempotency-Key` header varsa + body'de yoksa → `req.body.idempotencyKey` (create) / `req.body.batchKey` (addItems) doldur.
- `POST /`: repo `createTx` çağır; `replayed` → 200 + `{ order, items, replayed:true }`, yeni → 201 + `{ order, items }`. Yorum `orders.ts:872` "Idempotency key YOK (v5.1 forward-ref)" **SİLİNİR/güncellenir**.
- `POST /:id/items`: `addItemsTx` çağır; KDS enqueue + emit bloğunu `if (!result.replayed)` ile sar (Karar 6); replay → 200, yeni → 200/201 + `replayed` alanı.

### Karar 9 — Shared-types + istemci kontratı

- `packages/shared-types`: `OrderCreateApiRequestSchema` → `idempotencyKey: z.string().uuid().optional()`; `OrderAddItemsRequestSchema` → `batchKey: z.string().uuid().optional()`.
- **İki istemcide de attempt-sabit key** (QuickPaySheet `useRef` deseni): key `useRef`'te tutulur, `Kaydet`/`Tekrar Dene` retry'ları **aynı** key'i gönderir, `Kaydet` BAŞARISINDA (veya replay) yenilenir (bir sonraki batch için taze). create → `idempotencyKey`; addItems → `batchKey`. `crypto.randomUUID()` (web) / RN eşleniği (mobil).
  - **Web:** `apps/web/src/features/orders/` OrderScreenPage `handleSave`.
  - **Mobil:** `apps/mobile/src/screens/OrderScreen.tsx` `handleSave` + `features/orders`.
- **Mobil cache düzeltmesi (Blok 10 bulgusu):** retry'da `activeOrderQuery.data` CACHE'ten okunuyor → bayat. **Replay yanıtı otoriter tam siparişi döndürüyor** → istemci başarı/replay'de yanıtı `queryClient.setQueryData(activeOrderKey, resp)` ile cache'e YAZAR (bayatlık kapanır + "hangi siparişteyim" belirsizliği çözülür). Belt-and-suspenders: sonrasında `invalidateQueries` opsiyonel (setQueryData yeterli). `http.ts:25` timeout/abort → retry aynı key → replay güvenli.

### Karar 10 — Migration 045 (numara-çakışması ön-koşulu + FK cleanup zinciri)

- **Sıradaki numara 045** (head 044). ANCAK merge-çakışması dersi: **implementer önce `gh pr list --state open` + açık PR'ların `packages/db/migrations/` dosyalarını grep'lemeli** — başka açık PR 045 kullanıyorsa numara kaydır.
- İçerik (forward-only, idempotent `IF NOT EXISTS`, ADR-003 §15):
  1. `ALTER TABLE orders ADD COLUMN IF NOT EXISTS idempotency_key UUID NULL;` (NOT NULL flip YOK — Karar 5).
  2. `CREATE UNIQUE INDEX IF NOT EXISTS orders_tenant_idempotency_key_uq ON orders (tenant_id, idempotency_key) WHERE idempotency_key IS NOT NULL;` (partial; enum-migration index-predicate WHITELIST dersi — predicate açık).
  3. `CREATE TABLE IF NOT EXISTS order_item_batches (...)`: `id UUID PK`, `tenant_id UUID NOT NULL`, `order_id UUID NOT NULL`, `batch_key UUID NOT NULL`, `created_by_user_id UUID NULL REFERENCES users(id) ON DELETE SET NULL`, `created_at timestamptz NOT NULL DEFAULT now()`; **composite tenant FK** `(tenant_id, order_id) REFERENCES orders (tenant_id, id) ON DELETE CASCADE` (ADR-003 çok-tenant FK konvansiyonu + **CASCADE ŞART** — cross-FK test cleanup zinciri dersi: `DELETE FROM tenants/orders` 23503 vermesin); `UNIQUE (tenant_id, batch_key)`.
  - 022 backfill'e gerek YOK (partial-unique NULL'ları indekslemiyor; NOT NULL flip ertelendi).
  - **db-migration-guard ZORUNLU** (yeni tablo + FK CASCADE + partial unique + actor SET NULL).

### Değerlendirilen alternatifler (reddedilenler — özet)

- **Generic `idempotency_keys` + JSONB snapshot:** RED (Karar 2 — bayatlama + generic-infra gold-plating).
- **`order_items.batch_key` + partial-unique:** RED (Karar 3 — çok-satırlı batch, kırılgan).
- **create'i de `orders.idempotency_key` yerine ortak `order_write_keys` tablosuna koy:** RED — create'in doğal guard'ı zaten sipariş satırı (ekstra tablo bedava değil); 022 paritesi kolon. İki-mekanizma kabul (her biri tek-satır guard).
- **`NOT NULL` zorunlu başlat (022 birebir):** RED — APK sideload eski-istemci gerçeği (Karar 5); zorunluluk v5.1 filosu güncellenince.
- **`X-Idempotency-Replay` header:** RED — body-flag paritesi yeterli (Karar 4).
- **Replay'de "yalnız o batch'in kalemleri"ni izole döndür (order_items.batch_id FK):** RED — güncel tam sipariş dönmek istemci için daha faydalı (cache tazeler) + kolon tasarrufu (Karar 1 notu).

### Sonuçlar

- (+) **BLOCKER M10-A-01 kapanır:** açık-masa retry'ı artık kalem duplike ETMEZ (2× fiş + fazla ödeme biter); boş-masa retry'ı 200 replay döner (409 belirsizliği çözülür). Veri bütünlüğü (öncelik #2) korunur.
- (+) Emsal-paritesi: ADR-014 idempotency deseninin aynısı (kolon+unique+ON CONFLICT DO NOTHING+`replayed` sinyal) → tutarlı mimari, bakım kolay. PR-2'nin aborted-tx-safe rafinesi yeniden-kullanılır.
- (+) ADR-013 Karar 1'in false-premise'i fiilen kapanır (doc-code drift giderilir).
- (+) Eski APK kırılmaz (Karar 5 opsiyonel-başla); web anında korunur.
- (+) Mobil bayat-cache (Blok 10) replay yanıtı + `setQueryData` ile düzelir.
- (−) **1 yeni tablo (`order_item_batches`) + 1 yeni kolon (`orders.idempotency_key`) + Migration 045** — DB yüzeyi büyür; db-migration-guard + FK CASCADE dikkatli test edilmeli.
- (−) İki-mekanizma (kolon + marker tablo) → tek yerine iki kod-yolu; ama her ikisi aynı ON CONFLICT deseni (kavramsal tek).
- (−) Opsiyonel-başla → eski APK'da duplikasyon riski KVKK/finansal olarak sıfırlanmaz; v5.1 NOT-NULL flip'e kadar operasyonel dikkat gerekir (tek tenant, düşük risk).
- (−) İki endpoint route'unda yan-etki guard (`if (!replayed)`) unutulursa idempotency yarım kalır → test bunu explicit kapsamalı (KDS enqueue sayısı).

### Definition of Done (implementer — bu Amendment Accepted olduktan SONRA)

- [ ] **Migration 045** (numara `gh pr list --state open` ile teyit): `orders.idempotency_key UUID NULL` + partial `orders_tenant_idempotency_key_uq WHERE ... IS NOT NULL` + `order_item_batches` tablosu (composite tenant FK → orders ON DELETE CASCADE + `UNIQUE (tenant_id, batch_key)` + actor SET NULL). **db-migration-guard ZORUNLU.**
- [ ] `packages/shared-types`: `OrderCreateApiRequestSchema.idempotencyKey` + `OrderAddItemsRequestSchema.batchKey` (`z.string().uuid().optional()`). Codegen doğrula (`git diff generated.ts`).
- [ ] `packages/db/src/repositories/orders.ts`: `createTx` (pre-check + ON CONFLICT DO NOTHING + aborted-tx-safe replay SELECT + TABLE_ALREADY_OCCUPIED ayrı catch); `addItemsTx` (batch marker guard + replay = insert-yok + `findByIdWithItems`, `{ order, items, replayed }` döner). PR-2 payments deseni referans (catch-23505 recovery-SELECT KULLANMA).
- [ ] `apps/api/src/routes/orders.ts`: iki endpoint'e header→body middleware (payments.ts:61-71 paritesi); `POST /` replay→200 / yeni→201; `POST /:id/items` KDS enqueue + emit bloğunu `if (!result.replayed)` ile sar; `orders.ts:872` yorumunu güncelle/sil.
- [ ] `apps/web/src/features/orders/` OrderScreenPage `handleSave`: attempt-sabit key `useRef` (create=idempotencyKey, addItems=batchKey), retry aynı key, başarıda yenile; success/replay yanıtını `setQueryData`.
- [ ] `apps/mobile/src/screens/OrderScreen.tsx` + `features/orders`: aynı useRef key deseni (QuickPaySheet paritesi); "Tekrar Dene" aynı key; **replay yanıtı → `setQueryData(activeOrder)`** (Blok 10 bayat-cache fix); `http.ts` timeout retry aynı key.
- [ ] **Test (regresyon çekirdeği):** (a) create aynı key 2× → TEK sipariş, 2. çağrı 200 replay + aynı order.id, duplikasyon YOK; (b) addItems aynı batchKey 2× → kalem TEK, 2. çağrı 200 replay, duplikasyon YOK + **`print_jobs` sayısı DEĞİŞMEZ** (KDS re-enqueue yok) + realtime emit yok; (c) eski istemci (keysiz) create+addItems → legacy insert, bugünkü davranış (guard yok) — degradation belgeli; (d) paralel aynı-key iki create → biri kazanır diğeri replay (500 DEĞİL — DB-TX-05 ON CONFLICT yolu); (e) başarılı create retry (aynı key) → 200 replay, **409 DEĞİL** (belirsizlik fix); (f) FK cleanup: `DELETE FROM tenants` → order_item_batches CASCADE (23503 yok); (g) actor hard-delete → `order_item_batches.created_by_user_id` SET NULL. Lokal `pos_test` DB'de koş (testler `DELETE FROM tenants` yapar).
- [ ] i18n-gate: yeni kullanıcı-metni YOK (idempotency şeffaf; hata metinleri mevcut taksonomi). Uygulanmaz.
- [ ] `any` yok; strict geçer; integer kuruş (dokunulmaz); cerrahi (yalnız whitelist dosyalar).
- [ ] Deploy notu: Migration 045 (prod'a apply — deploy.md §6 migrator tablo-sahipliği ön-koşulu) + api reload + web build + APK yeni sürüm (eski APK legacy yolda çalışır). shared-types dist build ŞART (prod).

<!-- ADR-013 Amendment 1 PROPOSED (2026-07-12, FAZ 1/PR-3) — SİPARİŞ OLUŞTURMA + KALEM-EKLEME IDEMPOTENCY. BLOCKER M10-A-01 (docs/audit/00-summary §1 + 10-mobile). Bağlam: orders.ts:872 "idempotency YOK v5.1 forward-ref" ADR-013-dönemi erteleme; bugün prod CANLI + mobil handleSave(OrderScreen:148-193 Tekrar-Dene aynı-cart)+web elle-retry + http.ts:25 15s Abort yanıt-kaybı≠hiç-gitmedi. addItems retry DETERMİNİSTİK duplike(2×fiş+şişik adisyon); create TABLE_ALREADY_OCCUPIED 409 belirsiz. Emsal ADR-014§4/§10.10 mig022(idempotency_key UUID NOTNULL+UNIQUE tenant,key)+payments.ts:61-71 header/body-middleware+createTx ON CONFLICT DO NOTHING(PR-2 rafine: 0-satır→tx-sağlıklı→replay-SELECT; catch-23505-recovery-SELECT aborted-tx 25P02 patlar DB-TX-05). ADR-013 Karar-1 false-premise(idempotency 'zaten korunuyor' AMA yok)→Amendment(yeni-runtime-yok, ADR-004 Amd3/4/5+ADR-027 Amd1 paterni). KARARLAR: K1 iki-endpoint-iki-mekanizma her-ikisi tek-satır-guard: create=orders.idempotency_key UUID NULL(guard=sipariş satırı, ekstra-tablo-yok)+partial UNIQUE(tenant,key)WHERE NOT NULL; addItems=key İSTEĞE-ait(1:N)→yeni tablo order_item_batches(id,tenant_id,order_id,batch_key,created_by_user_id,created_at)+UNIQUE(tenant,batch_key)(payments 'payment-satırı=guard' analog); order_items.batch_id EKLENMEZ(replay tam-sipariş döner). K2 RED generic idempotency_keys+JSONB(snapshot-bayatlama+generic-gold-plating; ADR-014 kolon-kullandı). K3 RED order_items.batch_key+partial-unique(çok-satırlı batch kırılgan). K4 replay: create→200(201değil)+{order,items,replayed:true}; addItems→200+{order,items,replayed:true}(findByIdWithItems); şeffaf+body-flag(payments {payment,replay:true} paritesi); X-header YOK. K5 OPSİYONEL-BAŞLA(guard yalnız-key-varsa) NOT-NULL v5.1'e ertelenir — APK sideload eski-APK yaşar(mobil-güncelleme user-elinde); orders.idempotency_key NULLABLE+partial-unique(çoklu-NULL çakışmaz); order_item_batches.batch_key NOT NULL(satır yalnız key'li); web taze anında; v5.1 filo-güncel→NOT-NULL migration. K6 addItems replay yan-etki bastır: KDS enqueue+emit ROUTE'ta(orders.ts:1095-1157)→repo addItemsTx {replayed} döner+route if(!replayed) sar(payments replayed-sinyal paritesi). K7 repo orders.ts: createTx(pre-check+ON CONFLICT DO NOTHING+aborted-tx-safe replay-SELECT+TABLE_ALREADY_OCCUPIED ayrı-catch; idempotency-precheck ÖNCE→retry 200 replay not-409); addItemsTx(batch-marker guard+replay insert-yok+findByIdWithItems). actor FK ON DELETE SET NULL+CHECK'siz(soft-void dersi 23503/23514). K8 route: header→body middleware iki-endpoint(payments:61-71); POST/ replay-200/yeni-201; POST/:id/items if(!replayed) KDS+emit sar; :872 yorum sil. K9 shared-types OrderCreateApiRequestSchema.idempotencyKey+OrderAddItemsRequestSchema.batchKey(uuid optional); iki-istemci attempt-sabit-key useRef(QuickPaySheet paterni) retry-aynı-key başarıda-yenile; mobil replay→setQueryData(activeOrder) Blok-10 bayat-cache-fix; http.ts:25 timeout-retry aynı-key. K10 Migration 045(head 044; gh pr list --state open TEYİT numara-çakışma dersi): orders.idempotency_key NULL+partial unique WHERE NOT NULL+order_item_batches(composite tenant-FK→orders ON DELETE CASCADE[cross-FK cleanup 23503 dersi]+UNIQUE tenant,batch_key+actor SET NULL); forward-only idempotent; db-migration-guard ZORUNLU. Alternatifler RED: generic-JSONB/order_items.batch_key/create-ortak-tablo/NOT-NULL-zorunlu-başla/X-header/batch_id-izole. Sonuç(−): 1-tablo+1-kolon+mig045; iki-mekanizma; opsiyonel-başla eski-APK dup-riski v5.1'e; if(!replayed) unutma-riski→test print_jobs-sayısı. DoD: mig045(guard)+shared-types+repo createTx/addItemsTx+route middleware+if(!replayed)+web/mobil useRef-key+setQueryData+test(retry-aynı-key dup-YOK/print_jobs sabit/keysiz-legacy/paralel-replay-not-500/başarılı-retry-200-not-409/FK-cascade/actor-SET-NULL, pos_test DB). Kod-doğrulandı: orders.ts(:872 idempotency-yok yorum, :874 create+TABLE_ALREADY_OCCUPIED unique :1044, :1066 addItems, :1095-1157 KDS enqueue+emit route-içi), payments.ts(:61-71 middleware, :81-88 pre-check, :113-297 createTx ON CONFLICT DO NOTHING refined), payments repo(createTx :192-297 replayed sinyal), mig022. Bağlı: ADR-013 K1/K2/K4 · ADR-014 §4/§10.10 · ADR-003 §15 · ADR-024 K3 · Mig022/044. Durum Proposed→İlhan onayı; implementer paralel. -->

---

## ADR-013 Amendment 2 — Web'de Parti Modeli: Kart Gövdesi HER ZAMAN Yeni Satır Açar

- **Durum**: Accepted (2026-07-22)
- **Tarih**: 2026-07-22
- **İlişki**: ADR-013 §10.1 (kart tıklama = modalsız hızlı ekleme) · **ADR-026 Amendment 3** (aynı kararın mobil karşılığı, 2026-07-20) · ADR-010 §11 (sipariş ekranı)

### Bağlam

Mobil, 2026-07-20'de **parti modeline** geçti: kart gövdesine her dokunuş **yeni bir adisyon satırı** açar, stepper `+` ise o ürünün **en yeni hızlı-ekleme satırını** büyütür. Gerekçe, Adisyo fişindeki "Lahmacun 1 / 3 / 2" davranışıydı — aynı ürünün ayrı partileri mutfağa ayrı satır olarak gider.

Web bu değişikliği almadı; `useOrderCart` hâlâ **v3 paritesindeydi**: `rowId = productId|variantId|attributesHash|note` bir **birleştirme anahtarıydı** ve aynı 4-tuple `quantity++` ediyordu. Sonuç: kart gövdesi ile şerit `+` **aynı işi** yapıyordu.

Ürün sahibi (2026-07-22, cutover'dan 2 gün önce): web de mobil gibi davransın. **Asıl gerekçe tutarlılık:** garson mobilde "her dokunuş yeni satır", kasiyer web'de "dokunuş miktar artırır" mantığıyla çalışırsa cutover gecesi aynı ekip iki farklı model öğrenir.

### Kararlar

- **K1 — Kart gövdesi = HER ZAMAN yeni satır.** `addItem` birleştirme yapmaz; sepete koşulsuz yeni satır eklenir (mobil `addProduct` paritesi).
- **K2 — Şerit `+` = en yeni hızlı-ekleme satırını büyüt; `−` = LIFO azalt.** Hızlı-ekleme satırı: varsayılan varyant + özellik yok + not yok. Öyle bir satır yoksa `+` yeni satır açar (mobil `incrementProduct`/`decrementProduct` paritesi).
- **K3 — `rowId` OPAK satır kimliğidir** (`line-N` sayaç, `useRef`), içerikten türetilen birleştirme anahtarı **değildir**. Sayaç sepetle aynı yaşam döngüsünde (remount'ta sıfırlanır).
- **K4 — `editItem`'daki çakışma-birleştirmesi KALDIRILDI.** Düzenleme yalnız kendi satırını günceller; aynı içerikli iki satır **meşrudur** (mobil Amd3 K4 paritesi).
- **K5 — `addItemDetailed` de birleştirmez** (modalden ekleme her zaman yeni satır).
- **K6 — Kartta görünen sayı DEĞİŞMEZ:** `pendingQtyByProductId` o ürünün **tüm satırlarının toplamı** olarak kalır (mobil `quantity` prop'u da toplamdır). Kart "bu üründen sepette kaç adet var" sorusunu cevaplamayı sürdürür.
- **K7 — API sözleşmesi DEĞİŞMEZ:** `toApiItems` zaten satır bazlı gönderiyor; birleşik satır yerine iki satır gitmesi backend için normal akıştır. **Migration yok, backend dokunulmadı.**

### Sonuçlar

- (+) Web ve mobil **tek etkileşim modeli** — cutover eğitiminde tek mantık anlatılır.
- (+) Aynı ürünün partileri mutfak fişinde ayrı satır olarak görünür (Adisyo/v3 davranışı).
- (+) Değişiklik **tek dosyada yoğun** (`useOrderCart.ts`) + iki bağlantı noktası; geri alma tek revert.
- (−) Sepette aynı ürün birden çok satır işgal eder → uzun adisyonlarda kaydırma artar.
- (−) "Yanlışlıkla iki kez dokundum" durumu artık iki satır bırakır; düzeltme satır bazlı silme ile yapılır (mobilde de böyle, kabul edilmiş davranış).

### Riskler

- **R1 — Cutover'a 2 gün kala sipariş alma ekranının çekirdek etkileşimi değişiyor.** Kasiyerin en çok kullandığı yer. Azaltım: tarayıcıda canlı doğrulama (ekle/artır/azalt/sil/düzenle + gönderim), geri alma tek revert.
- **R2 — `apps/web`'de gerçek test koşumu YOK** (`"test": "echo 'test: ok'"`), bu yüzden regresyon güvencesi otomatik testten değil **canlı doğrulamadan** gelir. Aynı sınır mobilde de var.

### Kapsam dışı (v5.0'da yok)

Satırları elle birleştirme düğmesi · sepette ürün-bazlı gruplama/katlama · "aynı ürünü tekrar eklediniz" uyarısı · satır sıralama/sürükleme.

---

## ADR-013 Amendment 3 — Kalem Detay Ekranı + Satır-İçi Birim Fiyat Override

> **İleri not (ADR-064, 2026-12-25):** K5'teki toplam hesabı artık tek yerde (`recalcOrderTotalTx`) yapılır ve hesaptaki indirimi de uygular: `total_cents` = iptal ve ikram hariç kalemler − indirim.

- **Durum**: Accepted (2026-07-23, Session 104 — ürün sahibi 3 kararı onayladı). **KOD YAZILMADI**; cutover (24-26 Tem) sonrası sevk edilir.
- **İlişki**: **ADR-013 §2** (server-side fiyat otoritesi — bu amendment ona DAR bir istisna açar) · ADR-013 §11 (porsiyon) · **ADR-027 Amd2 K1/K5** (S104'te kalem-düzeyi sahiplik + gönderilmiş-durum kapıları kaldırıldı — bu ekranın ön-koşuluydu) · ADR-004 Amd6 + ADR-032 Amd1 K14 (iptal fişi istasyon yönlendirmesi) · ADR-014 Amd1 K3 (ödemeli siparişte kalem iptali serbest).
- **Kapsam (dosya, planlanan)**: `packages/shared-types/src/order.ts` (`OrderItemUpdateSchema`) · `apps/api/src/routes/orders.ts` (PATCH item) · `packages/db/src/repositories/orders.ts` (`updateItemTx` + recalc) · `apps/web/.../AdisyonPanel.tsx` (+ yeni detay modal) · `apps/mobile/.../LineDetailSheet.tsx` (mevcut sheet yeniden kullanılır).
- **Migration**: YOK (fiyat zaten `order_items.unit_price_cents`; snapshot kolonu mevcut).

**Neden ADR gerekiyor:** ADR-013 §2 "UI değerleri YOK SAYILIR, fiyat otoritesi sunucudadır" v5'in çekirdek kurallarından. Bu özellik istemciden fiyat kabul etmeyi gerektiriyor → kural **açık bir istisnayla** delinir, sessizce değil.

### Bağlam

Ürün sahibi (S104): adisyon listesinde **kaydedilmiş** bir kaleme tıklayınca Adisyo'daki gibi bir detay ekranı açılsın; önce web, sonra mobil. Referans ekranlar sohbette. Talep edilen altı işlem + elenen iki kavram: `.claude/plans/kalem-detay-ekrani-brief.md`.

### Kararlar

**K1 — Ekran altı işlem taşır:** adet `+/−` · ürün notu · porsiyon değiştirme · **birim fiyat override** · ürünü sil (void) · ikram et. **Reddedilen:** "2. Marş'a gönder" (v5'te marş kavramı yok) · "ürünü farklı siparişe taşı" (ADR-029 adisyonun TAMAMINI aktarır; kalem-bölümlü aktarım kapsam dışı) · sipariş grubu.

**K2 — Birim fiyat override YALNIZ O SATIRA yazılır.** `order_items.unit_price_cents` güncellenir, `total_cents = yeni_birim × adet` yeniden hesaplanır, `orders.total_cents` mevcut recalc zinciriyle toplanır. **Ürün kataloğu fiyatı (`products.price_cents`) DEĞİŞMEZ** — sonraki siparişler etkilenmez. ADR-013 §2 istisnası bu satırla sınırlıdır.

**K3 — Fiyatı GARSON DAHİL HERKES değiştirebilir** (ürün sahibi kararı). Gerekçe: sahada pazarlık/düzeltme kasaya koşmadan yapılabilmeli; ADR-027 Amd2'nin "koruma rolde değil PARA DURUMUNDA" çizgisiyle aynı yön. ⚠️ **Bilinçli risk:** kasa denetimi olmadan tutar düşürülebilir; tek kontrol **audit**'tir. İkram (`isComped`) yetkisi bu karara DAHİL DEĞİL — o admin/kasiyerde kalır (§9.2 değişmez).

**K4 — Fiyat sınırı YOK** (ürün sahibi kararı). Negatif/aşırı değer teknik olarak engellenmez; sapma gün-sonu raporunda ve audit'te görünür. Reddedilen: `>= 0` alt sınırı · katalog ±%50 bandı (ADR-012 Amd1 tavanı emsaliydi). ⚠️ Parmak hatası (150 yerine 15) **engellenmez** — v5.1 izleme listesi.

**K5 — Audit ZORUNLU.** Fiyat/adet/porsiyon değişiminde `order_item.updated` benzeri kayıt: `before`/`after` değerleri + actor + kalem id. ADR-024 PII-safe payload kuralları geçerli. Fiyat override'ı raporda **indirim** değil **satır fiyat düzeltmesi** olarak izlenir.

**K6 — Yazıcı davranışı İKİYE AYRILIR** (ürün sahibi kararı):
- **Adet · not · porsiyon · fiyat** → **fiş BASILMAZ.** Ürün sahibi: *"burada yapılan değişikliklerin yazıcıdan çıkmasına gerek yok, sistemde gözükmesi yeterli."*
- **Ürünü sil (void)** → **iptal fişi BUGÜNKÜ GİBİ BASILIR** (ADR-004 Amd6 + ADR-032 Amd1 K14 istasyon yönlendirmesi **değişmez**). Gerekçe: mutfağa gitmiş ürün sessizce silinirse aşçı pişirmeye devam eder ve zayi olur — iptal fişinin varlık sebebi budur.

**K7 — Ödeme durumu kalem düzenlemesini ENGELLEMEZ.** ADR-014 Amd1 K3 uyarınca ödemesi olan siparişte kalem iptali belgeli/test edilmiş akıştır; S104'te `ORDER_HAS_PAYMENTS` kapısını kalem yoluna eklemek denendi ve o testi kırdığı için **geri alındı**. Aynı kural fiyat/adet değişimi için de geçerlidir. ⚠️ Kalan risk kayda geçti (v5.1).

### Sonuçlar

- (+) Kasiyer/garson kaydedilmiş bir kalemi iptal-edip-yeniden-girmeden düzeltir; v3/Adisyo paritesi.
- (+) Fiyat override satırla sınırlı olduğu için katalog ve sonraki siparişler korunur.
- (−) **ADR-013 §2 delinir** — istemci artık fiyat gönderebilir. Dar kapsam + audit ile dengelenir; `security-reviewer` gate ZORUNLU.
- (−) Sınırsız fiyat + herkese açık yetki = denetimsiz tutar düşürme yüzeyi. **Bilerek kabul edildi**; tespit yolu gün-sonu raporu.
- (−) PATCH item sözleşmesi genişler (`quantity`, `variantId`, `unitPriceCents`) → şema + handler + repo recalc + testler.

<!-- ADR-013 Amendment 3 Accepted (2026-07-23, S104) — KALEM DETAY EKRANI + SATIR-İÇİ BİRİM FİYAT OVERRIDE. KOD YAZILMADI (cutover sonrası). Talep: kaydedilmiş kaleme tıklayınca Adisyo-tarzı detay ekranı; önce web sonra mobil. K1-altı işlem (adet+/- · not · porsiyon · FİYAT · sil · ikram); RED: 2.marş (kavram yok) · kalem taşıma (ADR-029 tamamını aktarır) · sipariş grubu. K2-fiyat YALNIZ O SATIRA (order_items.unit_price_cents; total=birim×adet; products.price_cents DEĞİŞMEZ) → ADR-013 §2 istisnası satırla sınırlı. K3-fiyatı GARSON DAHİL HERKES değiştirir (ürün sahibi; "koruma rolde değil para durumunda"); İKRAM yetkisi HARİÇ (admin/cashier kalır). K4-fiyat SINIRI YOK (ürün sahibi); RED: >=0 alt sınır · katalog ±%50; parmak hatası ENGELLENMEZ (v5.1). K5-audit ZORUNLU before/after+actor; rapor "indirim" değil "satır fiyat düzeltmesi". K6-YAZICI İKİYE AYRILIR: adet/not/porsiyon/fiyat → fiş BASILMAZ (ürün sahibi "sistemde gözükmesi yeterli"); SİL → iptal fişi BUGÜNKÜ GİBİ basılır (ADR-004 Amd6 + ADR-032 Amd1 K14 değişmez; aşçı pişirmeye devam etmesin). K7-ödeme durumu kalem düzenlemesini ENGELLEMEZ (ADR-014 Amd1 K3; S104'te ORDER_HAS_PAYMENTS kalem yoluna eklendi→testi kırdı→GERİ ALINDI). Ön-koşul: S104 #462 kalem-düzeyi sahiplik+gönderilmiş-durum kapıları kaldırıldı. Kapsam: OrderItemUpdateSchema + PATCH item + updateItemTx recalc + web AdisyonPanel yeni modal + mobil LineDetailSheet yeniden kullanımı. MIGRATION YOK. GATE: security-reviewer ZORUNLU (parasal + IDOR) + hci + turkish-ux + i18n. Gereksinim yakalaması: .claude/plans/kalem-detay-ekrani-brief.md -->

---

<!-- ADR-027 Amendment 3 Accepted (2026-07-23, Session 104) — KASA FİŞİ + ÖDEME EKRANI PORSİYONU GÖSTERİR. Bağlam: ürün sahibi canlı gözlem "isim 1 gözüktü ama tutar 1.5 tutarıydı" → veri katmanı DOĞRU (prod order 59 variant_name_snapshot='Bir buçuk' unit=525=350+175), eksik olan GÖSTERİM; enqueue-bill-job SELECT etmiyor + bill-receipt render etmiyor + web payment göstermiyor (kitchen-receipt/packing-receipt/AdisyonPanel ZATEN gösteriyordu). "Bazen oluyor" izlenimi buradan (ekrana bakınca var, fişe bakınca yok). Yerleşim: ADR-027 Amd1'in içerik genişlemesi (Amd1 gerekçesinin devamı — fiş içeriği ADR-027 feature'ı); ADR-004 §7 pure-render kontratı tür-olarak DEĞİŞMEZ, Amd3-codepage61/Amd4-spooler/Amd9-raster DOKUNULMAZ; yeni runtime kontratı YOK → amendment. MIGRATION YOK. K1-porsiyon ADET KOLONUNDA "2 Bir buçuk" (mutfak ADR-004-Amd5-K4 + paket ADR-032-Amd3 ile BİREBİR; üç fiş tek desen); iki aday GERÇEK RENDERER'la (ReceiptCanvas 576px) PNG basılıp yan yana karşılaştırıldı, ürün sahibi B seçti; RED: ad-yanında "Kıymalı Pide (Bir buçuk)" (hiza iyi ama üç-fiş desenini böler). K2-itemRow adet kolonu kalemler arası ORTAK genişlik (opsiyonel qtyColPx; çağıran max hesaplar) — bugünkü per-satır max(qtyW+14,40) TIRTIKLI SOL KENAR üretiyor (K1 kağıt karşılaştırmasında görüldü); OPT-IN → kitchen/packing/cancel şablonları DEĞİŞMEZ. K3-enqueue-bill-job tek-fetch otoritesi (Amd1-D) korunur, variant_name_snapshot mevcut order_items SELECT'ine tek alan, YENİ JOIN/MIGRATION YOK. K4-web ödeme ekranı kalem listeleri aynı "adet porsiyon" metni (ekran↔kağıt ayrışmaz). K5-KAPSAM DIŞI v5.1: mutfak/paket fişi hiza (bugün de tırtıklı, operasyonel) · fişte delta dökümü (taban+delta ayrı satır) · mobil ödeme ekranı (AdisyonPanel zaten gösteriyor). SONUÇ(−): uzun ürün adı alt satıra sarkabilir (ürün sahibi kağıt-eşdeğerinde GÖRDÜ, bilerek kabul) · paylaşılan itemRow'a opsiyonel param. NOT: paket siparişte porsiyonun HİÇ KAYDEDİLMEMESİ AYRI bug'dı → S104 #444 (takeaway handler ortak resolveItemSnapshots'a alındı). -->

---

## ADR-013 Amendment 3 — K6 REVİZYONU: adet değişimi mutfağa DELTA fiş basar (kasa güncel yeniden)

- **Durum**: Accepted (2026-07-24, Session 104 — GO-LIVE sonrası canlı operasyonel bulgu; ürün sahibi kararı)
- **İlişki**: ADR-013 Amendment 3 K6'nın (kalem detay ekranında "adet/fiyat/not değişikliği yazıcıya gitmez") **kısmi geri alınması**. ADR-004 Amd6 (iptal fişi) + ADR-032 Amd1 K14 (istasyon yönlendirmesi) + ADR-032 Amd3 K5 (paket kasa fişi yeniden basımı) paterni.
- **Kapsam (dosya)**: `apps/api/src/routes/orders.ts` (PATCH item handler) · `apps/api/src/print/enqueue-kitchen-job.ts` + `enqueue-cancel-job.ts` (opsiyonel `quantityOverrides`) · `apps/api/src/__tests__`. Migration YOK.

### Bağlam

Go-live sonrası ürün sahibi: paket siparişte lahmacunu 4→5 yaptı, **hiçbir fiş çıkmadı**. Audit doğruladı: `order_item.updated` qty 4→5 (kalem detay modalı, PATCH item). K6 tam da bunu yapıyordu — sessiz. Ama **canlı operasyonda mutfak fazladan üretmesi gerektiğini bilmiyor** (4 yaptı, 5 sipariş). K6'nın "sistemde gözükmesi yeterli" kararı fiyat/not için doğru, **adet için yanlış**.

### Kararlar (ürün sahibi, birebir)

**K6.1 — Adet ARTIŞI** (4→5): mutfağa **İLAVE fiş** (yalnız DELTA = eklenen adet, "1 Lahmacun") + **paket ise kasa fişi TÜM güncel siparişle yeniden**. Reddedilen: tüm kalemi yeniden bas (çift-pişirme + kâğıt israfı).

**K6.2 — Adet AZALTMA** (5→4): mutfağa **İPTAL fişi** (DELTA = azalan adet) + **paket ise kasa güncel siparişle yeniden**. (İptal fişi zaten istasyona yönlenir — ADR-032 Amd1 K14.)

**K6.3 — PORSİYON değişimi**: **hiçbir yerde fiş YOK** (ürün sahibi açık kararı — mutfak porsiyon farkını üretimde görür; kâğıt gürültüsü istenmiyor). Bu, Amd3 K1 kapsamındaki porsiyon-düzenlemenin sessiz kalması demek.

**K6.4 — Fiyat/not**: sessiz kalır (orijinal K6 korunur).

**K6.5 — Teknik: DELTA basımı `quantityOverrides`.** `enqueueKitchenJob`/`enqueueCancelJob` adedi DB'den okur (tam adet). Delta için opsiyonel `quantityOverrides: Map<itemId, number>` eklenir; verilirse o itemId'nin adedi override edilir. **Opt-in** — mevcut çağıranlar (create/add-items/void) DEĞİŞMEZ. Kitchen ilave fişi item `status='sent'` filtresini geçmeli (kalem zaten mutfağa gitmişti); `new` (henüz gönderilmemiş) kalemde delta fiş YOK (normal Kaydet'te basılacak).

**K6.6 — Kapsam:** yalnız `categories.kitchen_print=true` kalemler mutfak/iptal fişi üretir (içecek vb. üretmez — #460 paritesi). Kasa yeniden basımı yalnız `order_type != 'dine_in'` (paket/gel-al; masa siparişinde kasa fişi ödeme/Yazdır ile çıkar).

### Sonuçlar

- (+) Canlı mutfak doğru adedi üretir; go-live'ın ilk operasyonel açığı kapanır.
- (+) İlave/iptal DELTA olduğu için kâğıt minimal, çift-pişirme yok.
- (−) K6'nın "her değişiklik sessiz" sadeliği bölünür (adet≠fiyat/not≠porsiyon farklı davranır) — ama operasyonel gerçek bunu gerektiriyor.
- (−) `quantityOverrides` iki paylaşılan enqueue fonksiyonuna opsiyonel param ekler (opt-in, düşük risk).

<!-- ADR-013 Amendment 3 K6 REVİZYONU Accepted (2026-07-24, S104 GO-LIVE sonrası) — ADET DEĞİŞİMİ MUTFAĞA DELTA FİŞ. Bağlam: paket lahmacun 4→5 (kalem detay PATCH item, audit order_item.updated doğruladı) hiç fiş basmadı çünkü K6 "adet/fiyat/not sessiz" diyordu; canlıda mutfak fazla üretimi bilmiyor. K6.1-ARTIŞ: mutfak İLAVE fiş DELTA(eklenen adet) + paket kasa TÜM güncel yeniden; RED tüm-kalem-yeniden(çift-pişirme). K6.2-AZALMA: mutfak İPTAL fişi DELTA(azalan) + paket kasa güncel yeniden. K6.3-PORSİYON: HİÇBİR YER fiş YOK (ürün sahibi). K6.4-fiyat/not sessiz (orijinal K6). K6.5-TEKNİK quantityOverrides:Map<itemId,number> opsiyonel enqueueKitchen/Cancel'a (opt-in; create/add/void DEĞİŞMEZ); kitchen ilave status='sent' filtresi geçmeli, 'new'de delta yok. K6.6-yalnız kitchen_print=true kalem + kasa yalnız order_type!=dine_in. Migration YOK. Gate: hci(kağıt smoke)+turkish-ux. -->

---

## ADR-013 Amendment 4 — Kayıtlı Kalem Düzenlemesinde İki-Aşamalı Kaydet (stage → commit; web + mobil)

- **Durum**: **Accepted** (2026-07-26, Session 105 — ürün sahibi İlhan kararları KİLİTLİ [aşağıda "Kilitli veri"]; architect'in çözdüğü 3 tasarım kararı [K4 onay-anı · K5 kısmi-hata+sıra · K7 ödeme-kapısı] ürün sahibi tarafından **teyit edildi** 2026-07-26). **KOD YAZILMADI**; implementer'a sevk edilir (önce web, sonra mobil — Amd3 sıralaması).
- **Tarih**: 2026-07-26
- **İlişki**: **ADR-013 §1** (pending değişiklikler saf local state, sunucuda draft YOK — bu amendment aynı ilkeyi KAYITLI-kalem düzenlemesine genişletir) · **ADR-013 §2** (fiyat otoritesi sunucu; §2 istisnası Amd3 K2 fiyat-override DEĞİŞMEZ) · **ADR-013 §3** (concurrency = socket-warning/append-only; staging YENİ kilit getirmez) · **ADR-013 Amendment 2** (parti modeli / opak `rowId` / hook-local cart) · **ADR-013 Amendment 3 K1-K7** (kalem detay ekranı + fiyat override + K5 audit + K6/K6-rev fiş davranışı — hepsi DEĞİŞMEZ, yalnız COMMIT anına kayar) · **ADR-014 Karar 1 / Amd1 K3** (ödeme kapıları; auto-cancel) · **ADR-004 Amd6** (iptal fişi — void commit'te basar) · **ADR-032 Amd3** (kasa paket fişi).
- **Kapsam (dosya, planlanan — İSTEMCİ-SALT)**: web `apps/web/src/features/orders/OrderScreenPage.tsx` (`handleDetailSave`/`handleDetailComp`/`handleVoidConfirm` → stage; `handleSave` → commit) + `ItemDetailModal` (Kaydet = stage) + hook-local staged state (`useOrderCart.ts` paterni) · mobil `apps/mobile/src/screens/OrderScreen.tsx` (`patchSavedItem` → stage; `handleSave` → commit) + `SavedItemSheet.tsx` (Kaydet = stage) + `features/orders/cart.ts` paterni. **Backend/şema/endpoint DEĞİŞMEZ.**
- **Migration**: YOK.
- **Neden ADR gerekiyor:** Bu, kaydedilmiş kalem düzenlemesinin uygulanma ANINI değiştiren bir davranış revizyonudur (anlık PATCH → iki-aşamalı stage/commit). Sipariş ekranının çekirdek etkileşimini ve fiş/audit/ödeme sıralamasını etkilediğinden ADR ile sabitlenir. **Kapsam kilidi:** yeni-ürün paterniyle TUTARLILIK; yeni kavram YOK → MVP içi davranış düzeltmesi (S105 backlog #7 web + #11 mobil birleşimi, ürün sahibi tek-ADR onayı).

### Bağlam (reframe dahil)

**Kritik reframe (S105 canlı yürüyüş + ağ trafiği kanıtı):** "Yeni ürün ekleme mutfağa anında gidiyor" tarifi YANLIŞ çıktı. Kart tıklama + ilave modalı (web `handleModalConfirm` → `cart.addItemDetailed/editItem`; mobil `addProduct`/`updateLine`) **sıfır sunucu çağrısı** yapar — yalnız hook-local sepet. Mutfağa gitme yalnız ana mor **Kaydet** ile olur (web `handleSave` → `createOrder`/`addItems`; mobil `handleSave`). **Yeni-ürün ekleme akışı ZATEN doğru ve iki-aşamalıdır — DOKUNULMAZ.**

**Gerçek sorun = KAYITLI (mutfağa gitmiş) kalem düzenlemesi ANINDA uygulanıyor.** Kanıt:
- Web `OrderScreenPage.tsx:423` `handleDetailSave` → `updateItem.mutateAsync` → **anlık `PATCH /orders/:id/items/:itemId`**; `handleDetailComp` (:449, ikram) ve `handleVoidConfirm` (:464, silme) de anlık. Ağ kanıtı: kayıtlı kalemde adet 2 → `PATCH … 200` **ana Kaydet basılmadan.**
- Mobil `OrderScreen.tsx:265` `patchSavedItem` → `updateOrderItem` → **anlık PATCH**; `SavedItemSheet` Kaydet/`onVoid`/`onToggleComp` hepsi anlık.

Sonuç: yeni-ürün akışı (stage sonra commit) ile kayıtlı-kalem akışı (anlık) **iki farklı zihinsel model**. Ürün sahibi (S105, KİLİTLİ): **hiçbir değişiklik ana adisyon Kaydet'e basılmadan aktifleşmez** — kayıtlı-kalem düzenlemesi de yeni-ürün gibi iki-aşamalı olsun; web + mobil birebir aynı.

**Kilitli veri (ürün sahibi kararları — bu amendment veri kabul eder, yeniden tartışılmaz):**
1. Staged olan = TÜM değişiklikler: adet · porsiyon (variant) · birim fiyat · not · **ikram** · **silme (void)**. Modal/sheet Kaydet = stage; ana Kaydet = commit.
2. SİLME de STAGED (önceki "silme anlık" duruşunu GEÇERSİZ kılar); ana Kaydet'te `status=cancelled` uygulanır ve iptal fişi O AN basılır.
3. Commit tetikleyici = ana Kaydet; bekleyen yeni ürün VEYA herhangi staged düzenleme/silme varken görünür.
4. Adisyon kapatılırsa (X/geri) staged değişiklikler — pending sepet gibi — atılır.
5. Web + mobil davranışı BİREBİR aynı.

### Kararlar

**K1 — Staged veri modeli: `itemId → pendingPatch` haritası, HOOK-LOCAL (Zustand değil).** Kaydedilmiş kalemlerin üstüne bir bekleyen-yama katmanı: `Map<itemId, StagedItemPatch>`. `StagedItemPatch` = mevcut PATCH sözleşmesi alanları (`quantity` · `variantId`+`variantName`+`unitPriceCents` [porsiyon] · `unitPriceCents` [fiyat override] · `note` · `isComped` · `status:'cancelled'` [void]) — YENİ tip değil, `OrderItemPatch`/`UpdateOrderItemInput.patch` yeniden kullanılır. Bu harita, mevcut sepet (`useOrderCart`/`useCart`) ile **aynı yaşam döngüsünde** yaşar (React hook-local state; masadan çıkış/remount = sıfırlanır; sunucuda draft YOK — ADR-013 §1 ilkesinin genişlemesi). react-query cache'indeki KAYITLI sipariş verisi commit'e kadar MUTASYONA UĞRAMAZ. **Görüntü = kayıtlı kalem + staged patch birleşik (merged):** aynı kaleme ikinci kez tıklanınca modal/sheet STAGED değeri ön-doldurur (sunucu değerini değil).

**K2 — İki-aşama: modal/sheet Kaydet = STAGE, ana adisyon Kaydet = COMMIT (web+mobil birebir).** Web `ItemDetailModal` / mobil `SavedItemSheet` "Kaydet"i artık PATCH çağırmaz → staged haritaya yazar + kapanır (yeni-ürün `handleModalConfirm`→`cart.editItem` paritesi). Tek commit noktası ana mor **Kaydet**tir (web `handleSave`; mobil `handleSave`). Anlık-PATCH yolları (`handleDetailSave`/`handleDetailComp`/`handleVoidConfirm`/`patchSavedItem`) COMMIT'e taşınır.

**K3 — Silme (void) de STAGED — işaretle, commit'te uygula + iptal fişi O AN.** Void, kalemi "silinecek" olarak staged işaretler (`status:'cancelled'` haritada). Ana Kaydet'te `PATCH status=cancelled` uygulanır **ve mutfağa iptal fişi O AN basılır** (ADR-004 Amd6 + ADR-013 Amd3 K6/K6-rev DEĞİŞMEZ; adet-azaltma delta fişi de commit'te). Bu, "silme anlık" duruşunu geçersiz kılar (kilitli veri #2).

**K4 — Void ONAY akışı: onay STAGE anında, commit SESSİZ (architect kararı).** `VoidItemConfirmDialog` (web) / `Alert` (mobil) mevcut haliyle **stage anında** çıkar; kullanıcı onaylayınca kalem "silinecek" işaretlenir (henüz sunucuya gitmez). Commit'te ikinci onay YOK — işaretlenmiş silmeler sessizce uygulanır. Gerekçe: kalem-başına net onay UX'i korunur ("bu satırı silmeye karar verdim"), commit anında ikinci modal yığılması önlenir. **Geri alınabilir:** commit'ten önce silme-işareti kaldırılarak (un-stage) iptal edilebilir. Reddedilen: commit anında toplu tek onay (hangi kalemlerin sileneceği belirsizleşir, rush-hour'da yanlış-onay riski).

**K5 — Commit semantiği: ÖNCE yeni ürün (POST/addItems), SONRA staged düzenleme/silme (PATCH); kısmi hata = best-effort + başarısızları staged tut.** Ana Kaydet sırası:
- **(a) Pending YENİ ürünler** `POST /orders` (yeni sipariş) veya `addItems` (mevcut sipariş) ile eklenir — BUGÜNKÜ `handleSave` akışı.
- **(b) Staged düzenleme + silmeler** her biri AYRI `PATCH` ile uygulanır (mevcut sözleşme). Void = `status=cancelled` → iptal fişi (Amd6); adet değişimi → delta mutfak/kasa fişi (Amd3 K6-rev); fiyat/not/porsiyon → sessiz (Amd3 K6/K6.3).
- **Sıra gerekçesi:** yeni ürünler ÖNCE eklenirse sipariş commit boyunca ≥1 canlı kalem taşır → tüm kayıtlı kalemler staged-void edilse bile ADR-014 Amd1 auto-cancel yanlışlıkla tetiklenmez (yeni kalemler canlı). Yalnız-void (yeni ürün yok) + son canlı kalem → auto-cancel meşru olarak çalışır (Amd1 K7 leaveScreen).
- **Kısmi hata:** PATCH'ler bağımsız + atomik + audit'li + fiş-etkili (kağıt geri alınamaz) → **best-effort:** hepsi denenir, BAŞARISIZ olanlar staged haritada KALIR, başarılılar temizlenir; toast başarısız kalem(ler)i bildirir; uygulanmış PATCH'ler geri ALINMAZ (sunucu otorite). Ekran taze sunucu yanıtından uzlaştırılır. Yeni-ürün POST'u patlarsa staged edit'ler uygulanmaz + sepet korunur (mobil retry / web toast paterni).

**K6 — Porsiyon fiyat projeksiyonu: staged satır toplamı YEREL, `packages/shared-domain` ile; sunucu commit'te fiyatı yeniden kurar.** Porsiyon değişince sunucu fiyatı yeniden inşa eder (Amd3: eski delta düş + yeni delta ekle) — otorite sunucudadır (§2). Staged GÖSTERİMDE satır toplamı yerel hesaplanır ama **mantık kopyalanmaz:** `unitPriceCents` projeksiyonu = base + yeni varyant delta + Σ extra (sepet hook'larındaki mevcut `computeUnit`/`makeQuickAddLine` ile AYNI formül) ve satır toplamı `shared-domain` `calculateItemSubtotal({unitPriceCents, quantity, isComp, isCancelled})` ile üretilir (ikram/iptal işaretli satır 0 gösterir). Gösterim yalnız ön-izleme; sunucu fiyat otoritesi (§2; Amd3 K2 fiyat-override istisnası DEĞİŞMEZ).

**K7 — Ödeme etkileşimi: staged değişiklik varken Ödeme yerine Kaydet (architect kararı; commit-önce-öde).** Commit edilmemiş staged düzenleme/silme varken ödeme yolu (Ödeme / Hızlı Öde) yeni-ürün paterniyle AYNI şekilde kapatılır: alt aksiyon çubuğu Öde değil **Kaydet** gösterir. Önce commit, sonra öde. Gerekçe: staged (uncommitted) değişikliklerle uyuşmayan bir tutarın tahsil edilmesi engellenir; ADR-014 ödeme-kapılarıyla tutarlı. (Not: Amd3 K7 "ödeme durumu kalem düzenlemesini engellemez" — o, sunucudaki ödeme varlığının düzenlemeyi bloklamamasıdır; bu K7 ise uncommitted staged değişiklik varken ÖDEME butonunu geciktirir — farklı yönler, çelişmez.)

**K8 — Commit tetikleyici / dirty predicate genişler.** Ana Kaydet bugün yalnız pending yeni ürün varken görünür (`cart.isDirty = items.length > 0`). Genişletilir: **`isDirty = pendingYeniÜrün.length > 0 || stagedEdits.size > 0`** (web `useOrderCart` + mobil `useCart`, ya da ekran ikisini birleştirir). Böylece yalnız-düzenleme (yeni ürün yok) durumunda da Kaydet çıkar.

**K9 — Adisyon terk edilirse staged değişiklikler ATILIR (pending sepet paritesi).** X/geri ile ekrandan çıkış staged düzenleme/silmeleri atar (hook-local, remount sıfırlar). Commit edilmediği için sunucu verisi dokunulmamıştır.

> **K9 REVİZYONU (2026-07-26, S105 — ürün sahibi onayı, hci-reviewer bulgusu üzerine):** Terk-onayı artık kapsam DIŞI DEĞİL. Atma davranışı korunur ama **yalnız STAGED KAYITLI-KALEM değişikliği varken** (`stagedEdits.isDirty`) çıkışta onay sorulur (`LeaveStagedConfirmDialog`, `handleBack`). **Yeni ürün sepeti bu uyarıyı TETİKLEMEZ** — S84'ün "kaydedilmemiş sepet uyarısı kaldırıldı" kararı aynen geçerli. Gerekçe (hci): kayıtlı kalemde kullanıcı ya onaydan geçmiş bir SİLME kararı vermiştir ya da mutfağa gitmiş kalemi düzeltmiştir; sessiz kayıp yoğun saatte fark edilmez ve fiş/tutar yanlış kalır — oysa yeni ürünün kaybı iki dokunuşla telafi edilir. Asimetri kasıtlıdır. Sekme kapatma/yenileme (`beforeunload`) hâlâ kapsam dışı.

**K10 — Dirty görsel gösterim ilkesi (hci detaylandırır).** Bekleyen değişiklik taşıyan kayıtlı satır görsel olarak "kaydedilmemiş değişiklik var" belli eder; silinecek satır "silinecek" işaretlenir. Kullanıcı "Kaydet'e basmam gerek" olduğunu ANLAMALI. ADR yalnız ilkeyi koyar; rozet/etiket/renk `hci-reviewer` + `turkish-ux-reviewer` işidir. Yeni tüm metin `t()` key üzerinden (`order.itemDetail.*` / `order.adisyon.*`), hardcoded string YASAK.

**K11 — Reprint/audit korunumu: Amd3 K5 (audit ZORUNLU) + K6/K6-rev (fiş davranışı) + Amd6 (iptal fişi) DEĞİŞMEZ, yalnız COMMIT anına kayar.** Staging audit'i ETKİLEMEZ — yalnız geciktirir. Commit'teki her PATCH kendi audit'ini (`order_item.updated`/`order_item.voided`) ve kendi fiş davranışını (adet→delta fiş; void→iptal fişi; fiyat/not/porsiyon→sessiz) TAM olarak Amd3/Amd6'daki gibi tetikler. **Staging YENİ audit olayı üretmez** ("staged" diye kayıt yok). ADR-024 PII-safe payload kuralları geçerli.

**K12 — DEĞİŞMEZ kontratlar + istemci-salt değişim.** PATCH `/orders/:id/items/:itemId` sözleşmesi (`OrderItemPatch`: quantity/variantId/unitPriceCents/note/status/isComped) · POST `/orders` · `addItems` · backend · şema · RBAC · shared-domain fonksiyonları DEĞİŞMEZ. **YENİ MIGRATION YOK. YENİ ENDPOINT YOK.** Değişim yalnız istemci (web OrderScreenPage + ItemDetailModal + hook-local staged state; mobil OrderScreen + SavedItemSheet + cart paterni). Backend dokunulmadığından web deploy ve mobil dağıtım (OTA — ADR-031 Amd2 / yeni build) BAĞIMSIZ. Uygulanır: dine_in + takeaway (order_type bağımsız, Amd3 paritesi). Concurrency ADR-013 §3'ten miras: staging YENİ kilit getirmez; commit PATCH'i o kalemde last-write-wins (append-only model korunur). i18n / integer-kuruş / TS-strict (`any` yok) kısıtları geçerli.

### Kabul edilen risk

- **Void/iptal sinyali commit'e kadar gecikir** → mutfak iptal fişi geç basar (kullanıcı Kaydet'e hemen basacağı için pratikte kısa). Ürün sahibi tutarlılık için KABUL (kilitli veri #2).
- **Kısmi commit hatası** siparişi karışık durumda bırakabilir (bazı PATCH geçti, bazısı geçmedi); azaltım: başarısızları staged tut + toast + sunucu-otoriteli uzlaşma; istemci-taraflı geri-alma YOK (K5).
- **`apps/web` ve `apps/mobile`'da otomatik test koşumu YOK** (`"test": "echo …"`) → regresyon güvencesi canlı doğrulamadan gelir (Amd2/Amd3 ile aynı sınır). Canlı üretim postürü: cerrahi + geri-alınabilir (tek revert).
- **Mobil değişiklik yeni build/OTA gerektirir** (ADR-031 Amd2 OTA kapsamda); web deploy'dan bağımsız iner.

### Sonuçlar / Sonraki adım

- (+) Kayıtlı-kalem düzenlemesi yeni-ürün zihinsel modeliyle hizalanır (tek commit noktası) → web+mobil TEK etkileşim modeli; rush-hour'da yanlışlıkla anlık mutasyon önlenir.
- (+) Kullanıcı staged değişiklikleri mutfağa/kasaya inmeden ÖNCE gözden geçirip düzeltebilir/iptal edebilir (K9 un-stage).
- (+) Backend/migration/exe DEĞİŞMEZ → cutover riski yok; değişim tek katmanda (istemci) yoğun, geri alma tek revert.
- (−) Commit yolu karmaşıklaşır (sıralı POST→PATCH + kısmi-hata yönetimi + auto-cancel etkileşimi).
- (−) İptal sinyali gecikir (kabul); kısmi-hata geri-alınamaz (kabul).
- **Sonraki adım:** owner accept (Durum → Accepted) → implementer **önce web, sonra mobil** (Amd3 sıralaması). Gate'ler: `hci-reviewer` (dirty gösterim + iki-aşama akışı) + `turkish-ux-reviewer` + i18n-key-checker; `security-reviewer` HAFİF (yeni kontrat yok; fiyat-override yolu Amd3'te zaten gate'lendi). Migration/exe YOK.

<!-- ADR-013 Amendment 4 ACCEPTED (2026-07-26, S105; owner 3 architect-kararını K4/K5/K7 teyit etti) — KAYITLI KALEM DÜZENLEMESİNDE İKİ-AŞAMALI KAYDET (stage→commit, web+mobil birebir). KOD YAZILMADI (önce web sonra mobil). REFRAME: "yeni ürün mutfağa anında gider" YANLIŞ — yeni-ürün akışı ZATEN iki-aşamalı (handleModalConfirm→cart local; handleSave→POST), DOKUNULMAZ. GERÇEK SORUN: kayıtlı-kalem düzenlemesi ANLIK PATCH (web handleDetailSave:423/handleDetailComp:449/handleVoidConfirm:464 → updateItem.mutateAsync; mobil patchSavedItem:265 → updateOrderItem). KİLİTLİ VERİ(ürün sahibi): 1-staged=TÜM değişiklik(adet/porsiyon/fiyat/not/ikram/SİLME); modal Kaydet=stage ana Kaydet=commit; 2-SİLME de STAGED("silme anlık" GEÇERSİZ), commit'te status=cancelled + iptal fişi O AN; 3-commit tetik=ana Kaydet(pending yeni ÜRÜN VEYA staged düzenleme/silme); 4-terk edilirse staged ATILIR; 5-web+mobil birebir. KARARLAR: K1 staged model=Map<itemId,StagedItemPatch> HOOK-LOCAL(useOrderCart/useCart paterni, Zustand DEĞİL; OrderItemPatch yeniden kullan; react-query cache commit'e kadar mutasyonsuz; merged display re-edit staged değeri ön-doldurur). K2 iki-aşama modal/sheet Kaydet=STAGE ana Kaydet=COMMIT(anlık-PATCH yolları commit'e taşınır). K3 void STAGED→commit'te PATCH cancelled + iptal fişi O AN(Amd6+Amd3 K6/K6-rev DEĞİŞMEZ). K4[architect] void ONAY stage-anında(VoidItemConfirmDialog/Alert korunur) commit SESSİZ; un-stage geri-alınabilir; RED commit-anı-toplu-onay. K5[architect] commit sırası ÖNCE yeni ürün POST/addItems SONRA staged PATCH(sıra: yeni-ürün-önce → commit boyunca ≥1 canlı kalem → ADR-014 Amd1 auto-cancel yanlış tetiklenmez; yalnız-void son-kalem→auto-cancel meşru Amd1 K7); kısmi-hata BEST-EFFORT(hepsi denenir, başarısız staged KALIR, başarılı temizlenir, toast bildirir, geri-alma YOK sunucu-otorite, taze yanıttan uzlaş). K6 porsiyon fiyat projeksiyonu YEREL ama mantık kopyalanmaz: unitPriceCents=base+varyantDelta+Σextra(computeUnit paterni) + satır toplamı shared-domain calculateItemSubtotal; gösterim ön-izleme sunucu otorite(§2; Amd3 K2 fiyat-override istisnası DEĞİŞMEZ). K7[architect] staged varken ÖDEME yerine KAYDET(commit-önce-öde; Amd3 K7'yle çelişmez—o sunucu-ödeme-varlığı bloklamaz, bu uncommitted-staged ödeme-butonunu geciktirir). K8 dirty predicate genişler isDirty=pendingYeni>0 || stagedEdits.size>0. K9 terk→staged ATILIR(hook-local remount reset; leave-confirm kapsam-dışı). K10 dirty görsel İLKE(hci/turkish-ux detaylandırır; t() key order.itemDetail.*/order.adisyon.*). K11 audit(Amd3 K5)+fiş(K6/K6-rev)+iptal-fişi(Amd6) DEĞİŞMEZ yalnız COMMIT anına kayar; staging YENİ audit üretmez; ADR-024 PII-safe. K12 DEĞİŞMEZ: PATCH sözleşmesi(OrderItemPatch)/POST/addItems/backend/şema/RBAC/shared-domain; MIGRATION YOK ENDPOINT YOK; İSTEMCİ-SALT(web OrderScreenPage+ItemDetailModal+staged state; mobil OrderScreen+SavedItemSheet+cart); dine_in+takeaway; concurrency §3 miras(yeni kilit yok, last-write-wins); i18n/kuruş/strict. KABUL RİSK: void sinyali gecikir(kabul) · kısmi-hata geri-alınamaz(kabul) · apps/web+mobile test-koşumu YOK→canlı doğrulama · mobil yeni build/OTA(ADR-031 Amd2). SONUÇ(+): tek etkileşim modeli, mutasyon-önizleme, cutover-riski-yok; (−): commit karmaşık, sinyal-gecikir. SONRAKİ: owner accept→implementer önce-web-sonra-mobil; gate hci+turkish-ux+i18n; security HAFİF(yeni kontrat yok). Kaynak brief: .claude/plans/session-105-adr-013-amd4-brief.md -->

---

## ADR-013 Amendment 5 — Kaydedilmemiş (pending) Sepet Kaleminde Birim Fiyat Override

- **Durum**: **Accepted** (2026-08-01, Session 109 — ürün sahibi İlhan canlı talebi + UX tercihi alındı; risk özeti [herkes/sınırsız/yalnız-audit] AskUserQuestion ile açıkça onaylandı)
- **Tarih**: 2026-08-01
- **İlişki**: **ADR-013 §1** (pending sepet = saf local state, sunucuda draft YOK — bu amendment o katmana fiyat alanı ekler) · **ADR-013 §2** (fiyat otoritesi sunucuda, UI değerleri yok sayılır — bu amendment §2'nin **İKİNCİ dar istisnasını** açar, Amd3 K2 ile AYNI ilke üzerine) · **ADR-013 Amendment 2** (opak `rowId`, parti modeli, hook-local sepet) · **ADR-013 Amendment 3 K2/K3/K4/K5** (kayıtlı kalemde satır-içi fiyat override; yetki=herkes; sınır yok; audit zorunlu — bu amendment aynı politikayı oluşturma anına taşır) · **ADR-013 Amendment 3 K6 + K6-revizyonu** (fiş davranışı) · **ADR-013 Amendment 4 K1/K2/K8** (stage→commit; dirty predicate; dirty görsel ilke) · **ADR-013 Amendment 1** (idempotency: `idempotencyKey`/`batchKey` replay) · **ADR-012** (özellik ek ücreti) · **ADR-017** (takeaway akışı) · **ADR-024** (PII-safe audit payload) · **ADR-027 Amd1-D** (fiş tek-fetch otoritesi: fişler fiyatı DB'den okur → yazıcı tarafında değişiklik YOK).
- **Kapsam (dosya, planlanan)**: `packages/shared-types/src/order.ts` (`OrderItemCreateInputSchema`) · `apps/api/src/routes/orders.ts` (`resolveItemSnapshots` + `order.created` / add-items audit payload) · `apps/web/src/features/orders/useOrderCart.ts` (`CartItem` + `CartItemEditPayload` + `toApiItems`) · `apps/web/src/features/orders/components/OrderProductDetailModal.tsx` (fiyat alanı) · `apps/web/src/features/orders/components/AdisyonPanel.tsx` (`PendingRow` override göstergesi) · `apps/web/src/features/orders/OrderScreenPage.tsx` (dine_in payload'una alan taşıma) · `apps/web/src/i18n/locales/tr.json` · `apps/api/src/__tests__/orders*.test.ts`.
- **Migration**: **YOK** (fiyat zaten `order_items.unit_price_cents`; yeni kolon gerekmez).
- **Neden Amendment (yeni ADR değil):** ADR-013 sipariş alma UI'sinin kural kitabıdır; bu iş §1 (pending sepet) ve §2 (fiyat otoritesi) maddelerini genişletir, yeni bir ürün alanı açmaz. Yeni endpoint YOK, yeni tablo YOK, breaking change YOK (yeni alan **opsiyonel**, eski istemciler etkilenmez). Ancak §2'yi ikinci kez deldiği ve parasal olduğu için **ADR'siz kod yazılamaz** (Amd3'ün yazılma gerekçesiyle birebir aynı).
- **Kapsam kilidi:** "v3'te var mıydı?" → v3'te adisyon satırında fiyat düzeltmesi vardı (Amd3 bu pariteyi kayıtlı kalem için zaten kabul etti); bu amendment **yeni bir yetenek eklemez**, mevcut yeteneğin **erişilemeyen anını** (kalem henüz kaydedilmemişken) kapatır. "v5.0 MVP'de mi?" → Amd3 kabul edildiğinde kapsamdaydı; pending katmanı gözden kaçmıştı → **eksik-kapsam düzeltmesi**, kapsam büyümesi değil.

### Bağlam

**Ürün sahibi talebi (canlı, 2026-08-01):** *"paket sipariş girerken ürünlerin birim fiyatı değişmiyor… yalnızca girilen o sipariş için birim fiyatı düzenleme özelliği paket siparişlerde de olmalı"* → kendi düzeltmesi: *"aslında bu bahsettiğim şey masa siparişlerinde de varmış, sipariş kaydetmeden de adisyon listesinden birim fiyat değiştirilebilmeli."*

**Kod envanteri (doğrulanmış):**
- Amd3 akışı (**KAYITLI** kalem) çalışıyor: `ItemDetailModal.tsx` → `PATCH /orders/:id/items/:itemId`; `apps/api/src/routes/orders.ts:2228` istemcinin `unitPriceCents`'ini **KABUL EDİYOR**; şema `OrderItemUpdateSchema.unitPriceCents` (`packages/shared-types/src/order.ts:275`, `nonnegative`, üst sınır yok).
- **Pending (kaydedilmemiş) katmanda böyle bir alan YOK:** `useOrderCart.ts:37` `CartItem.unitPriceCents` yalnız **türetilmiş** değerdir (`computeUnit` = base + variantDelta + Σ extra); `CartItemEditPayload` (:44-49) fiyat taşımaz; `OrderProductDetailModal.tsx:160` fiyatı hesaplar ve :504'te salt-okunur `formatMoney` ile **gösterir** — düzenlenebilir input yoktur.
- **Sunucu oluşturma anında istemci fiyatını YOK SAYAR:** `orders.ts:201` `const unitPriceCents = p.price_cents + variantDelta` — tek ortak resolver `resolveItemSnapshots` (`orders.ts:121`) üç yolun da fiyatını kurar: dine_in `POST /orders` (:1085), takeaway `POST /orders` (:553), `POST /orders/:id/items` (:1301). `OrderItemCreateInputSchema` (`order.ts:84-92`) fiyat alanı **hiç taşımaz**.
- **Adisyon paneli tıklama hedefi zaten hazır:** `AdisyonPanel.tsx` `PendingRow` (:618) gövde tıklaması → `onEdit` → `onPendingEdit(item)` → **`OrderProductDetailModal` (edit modu)**. Yani ürün sahibinin istediği "satıra dokununca aç" etkileşimi ZATEN vardır; eksik olan yalnız o ekranda **fiyat alanı**dır.

**Naif çözümün sessiz arızası:** yalnız local state'e override eklenip `POST /orders`'a gönderilirse sunucu (:201) kataloğa geri döner; kullanıcı fiyatı değiştirdiğini sanır, kaydedilen fiyat değişmez. Bu **sessiz veri/para bütünlüğü hatası**dır — bu amendment'ın varlık sebebi budur.

### Kararlar

**K1 — Sunucu, oluşturma anında opsiyonel satır-içi fiyat override KABUL EDER (Seçenek A).** `OrderItemCreateInputSchema`'ya `unitPriceOverrideCents: z.number().int().nonnegative().optional()` eklenir. **Uygulama noktası TEK:** ortak `resolveItemSnapshots` — üç yol (dine_in `POST /orders`, takeaway `POST /orders`, `POST /orders/:id/items`) böylece **ayrışamaz** (S104'ün "takeaway kendi daraltılmış döngüsü vardı → sessizce alan düşürdü" dersi). Alan **opsiyonel**: göndermeyen istemci (mobil, eski APK) bugünkü davranışı aynen alır → **breaking change YOK**.

**K2 — Override MUTLAK nihai birim fiyattır ve EN SON uygulanır.** Sıra: base `products.price_cents` → `+ variant.price_delta_cents` → `+ Σ extra_price_cents` (`applyAttributeSnapshot`) → **override varsa hepsinin yerine geçer**. `unit_price_cents = override`, `total_cents = override × quantity`. Varyant/özellik **snapshot'ları DEĞİŞMEZ** (porsiyon adı, seçili özellikler kayıtta ve fişte görünmeye devam eder — yalnız fiyata katkıları nihai tutarda erimiştir). Reddedilen: "override = base fiyat, extra'lar üstüne eklenir" — kullanıcı ekranda gördüğü nihai tutarı yazar, ekranla kayıt ayrışmamalıdır; ayrıca Amd3'ün kayıtlı-kalem semantiği de nihai-fiyattır → **iki katman aynı anlamı taşır**.

**K3 — Ürün kataloğu ASLA değişmez (Amd3 K2 aynen geçerli).** `products.price_cents` ve `product_variants.price_delta_cents` yazılmaz; override yalnız o `order_items` satırındadır. Aynı üründen ikinci satır normal katalog fiyatıyla açılır (parti modeli — Amd2 K3).

**K4 — Yetki: Amd3 K3 ile AYNI — garson dahil herkes.** Gerekçe: kısıtlamak **sıfır güvenlik** üretir çünkü kullanıcı kalemi normal fiyatla kaydedip hemen ardından Amd3 yoluyla fiyatı değiştirebilir; iki katmanda farklı yetki kuralı yalnız keyfi sürtünme yaratır. ⚠️ Amd3 K3'ün bilinçli riski (denetimsiz tutar düşürme) aynen devralınır; tek kontrol **audit**tir.

**K5 — Sınır: Amd3 K4 ile AYNI — üst sınır YOK, negatif reddedilir** (`nonnegative`, integer kuruş). Parmak hatası bilinçli olarak engellenmez; sapma audit + gün-sonu raporunda görünür. Reddedilen: katalog ±%50 bandı · `>0` alt sınırı (0 = fiili ikram girişi olarak meşru).

**K6 — Audit ZORUNLU: oluşturma olayının payload'una fiyat sapması yazılır.** `order.created` ve add-items audit kaydına — **yalnız en az bir override varsa** — `priceOverrides: [{ itemId, catalogUnitPriceCents, overrideUnitPriceCents }]` alanı eklenir. Böylece "bu sipariş katalog dışı fiyatla açıldı" sorusu tek kayıttan yanıtlanır. ADR-024 PII-safe kuralları geçerli (müşteri verisi YOK). Reddedilen: her override için sahte `order_item.updated` olayı üretmek (olmamış bir düzenleme geçmişi uydurur) · audit'siz bırakmak (K4 sınırsız yetkisinin **tek** kontrolü audit'tir → kabul edilemez).

**K7 — Fiş davranışı DEĞİŞMEZ; ek basım YOK.** Mutfak/iptal fişi fiyat basmaz (ADR-032 Amd3); kasa/paket fişi fiyatı **DB'den okur** (ADR-027 Amd1-D tek-fetch) → override'lı fiyat kendiliğinden doğru basar. Amd3 K6.4 ("fiyat değişimi sessiz") ile tutarlı: fiyat override'ı **hiçbir ek fiş üretmez**. Print-agent/exe/render kontratı DOKUNULMAZ.

**K8 — İstemci tarafı: YENİ MODAL YOK — fiyat alanı mevcut `OrderProductDetailModal`'a eklenir, `ItemDetailModal` görsel dili birebir kopyalanır.** Gerekçe: (i) sepet satırına dokununca **zaten** bu modal açılıyor (`AdisyonPanel` `PendingRow.onEdit`) → ürün sahibinin "satıra dokununca aç, aynı desen" isteği **etkileşim olarak zaten karşılanmış**, eksik olan alan; (ii) pending kalemde özellik/porsiyon seçimi **şart**tır — `ItemDetailModal` bunu yapmaz, dolayısıyla onu generic'leştirmek ya da klonlamak **işlev kaybı** veya **üçüncü bir modal** demektir; (iii) `ItemDetailModal`'ı iki farklı veri şekline (`ApiOrderItem` vs `CartItem`) açmak `onSave` davranışını da çatallar (PATCH vs local state) → tek component'te iki zihinsel model, Amd4'ün tam da kaçındığı şey. **Görsel tutarlılık zorunlu:** aynı etiket/`order.itemDetail.unitPrice` key'i, aynı input tipi/hizası, aynı kapsam-uyarısı (`order.itemDetail.priceScopeHint` — "yalnız bu sipariş"), aynı satır-toplamı gösterimi (`order.itemDetail.lineTotal`). Reddedilen: `CartItemDetailModal` (yeni dosya — kod tekrarı + ikinci bakım noktası) · generic `ItemDetailModal` (prop-branching + özellik seçimi kaybı).

**K9 — Modal içinde porsiyon/özellik değişirse override SIFIRLANIR (hesaplanan değere döner).** "Yarım porsiyon 90 TL" niyeti tam porsiyona taşınmaz; kullanıcı yeni bileşimde fiyatı yeniden yazabilir. Fiyat alanı her açılışta mevcut değerle (override varsa override, yoksa hesaplanan) ön-dolar. Reddedilen: override'ı sabit tutmak (kullanıcı porsiyonu değiştirince fiyatın neden değişmediğini anlamaz — sessiz yanlış tutar).

**K10 — Sepet modeli: `CartItem`'a `unitPriceOverrideCents: number | null` eklenir; `unitPriceCents` türetilmiş kalır.** İki alan ayrı tutulur ki (a) "katalog fiyatı neydi" bilgisi UI'da kaybolmasın (gösterge + K6 audit karşılaştırması), (b) K9 sıfırlaması saf bir işlem olsun. `CartItemEditPayload` de aynı opsiyonel alanı taşır. `subtotalCents` ve satır toplamı **efektif fiyattan** (override ?? hesaplanan) üretilir; mantık kopyalanmaz — mevcut `computeUnit` genişletilir, satır toplamı `shared-domain` yardımcılarıyla (Amd4 K6 paterni).

**K11 — Gönderim: `toApiItems()` (takeaway) VE dine_in payload'u override'ı taşımak ZORUNDA.** İki ayrı yer olduğu için implementer **ikisini de** kapatır; birini unutmak "paket çalışıyor, masa çalışmıyor" (veya tersi) tipik hatasıdır — bu talebin doğuş sebebi zaten aynı asimetriydi.

**K12 — Görsel gösterge (ilke): fiyatı değiştirilmiş pending satır bunu belli eder.** Adisyon panelinde override taşıyan satır ayırt edilebilir olmalı (Amd4 K10 dirty-gösterim paterninin kardeşi). Rozet/renk/etiket kararı `hci-reviewer` + `turkish-ux-reviewer` işidir; ADR yalnız ilkeyi koyar. Tüm yeni metin `t()` key üzerinden (`order.itemDetail.*` yeniden kullanılır), hardcoded string YASAK.

**K13 — Kapsam: dine_in + takeaway AYNI ANDA; web ÖNCE, mobil SONRA.** İkisi aynı hook + aynı modal + aynı sunucu resolver'ını kullandığından ayırmak **daha pahalı ve daha riskli**dir (asimetri üretir). Mobil (`apps/mobile` cart + ürün detay sheet'i) bu amendment'ın **birinci teslimatına GİRMEZ** — sunucu alanı opsiyonel olduğu için mobil sonradan **yeni ADR gerekmeden** benimseyebilir (Amd3/Amd4 sıralaması: önce web, sonra mobil).

**K14 — DEĞİŞMEZ kontratlar.** `PATCH /orders/:id/items/:itemId` (Amd3) · Amd4 stage→commit akışı · idempotency (`idempotencyKey`/`batchKey` — override request gövdesinin parçası, replay orijinal yanıtı döner) · RBAC · print-agent · `products` tablosu · **MIGRATION YOK, YENİ ENDPOINT YOK.**

### Değerlendirilen alternatifler

- **(B) İki-aşamalı: normal fiyatla oluştur, hemen ardından istemci Amd3 PATCH'i atsın.** ❌ **REDDEDİLDİ.** (i) Kalem bir an **yanlış fiyatla** DB'de var olur; iki round-trip arasında ödeme/rapor/fiş okunursa yanlış tutar görür. (ii) PATCH başarısız olursa (ağ/5xx) sipariş **sessizce katalog fiyatıyla** kalır — tam da kaçındığımız sessiz arıza, üstelik kullanıcı "Kaydet başarılı" görmüştür. (iii) Sahte bir `order_item.updated` audit geçmişi üretir (hiç var olmamış bir "düzenleme"). (iv) N override'lı sipariş = N ek PATCH (rush-hour'da gereksiz gecikme). (v) Amd4 K5 commit sırasını daha da karmaşıklaştırır. Fiş riski yoktur (mutfak fişi fiyat basmaz) — ama diğer beş gerekçe tek başına yeterlidir.
- **(C) Ürün kataloğunda geçici fiyat / indirim kalemi.** ❌ REDDEDİLDİ — katalog fiyatını değiştirmek sonraki siparişleri etkiler (K3 ihlali); ayrı "indirim" kavramı v5 MVP'de yoktur ve Amd3 K5 fiyat düzeltmesini bilinçli olarak **indirim değil** diye sınıflandırmıştır.
- **(D) Yalnız istemci: sepet gösteriminde fiyatı değiştir, sunucuya gönderme.** ❌ REDDEDİLDİ — ekran/DB ayrışması; kasada tahsil edilen tutar farklı olur. Kabul edilemez.
- **(E) Fiyat düzenlemesini `ItemDetailModal`'a taşıyıp pending kalemleri de oradan aç.** ❌ REDDEDİLDİ — K8 gerekçeleri (özellik seçimi kaybı + `onSave` çatallanması).

### Sonuçlar

- (+) Kullanıcı fiyatı **kaydetmeden önce** düzeltir; "kaydet → tekrar aç → düzelt" iki-adımlı dolambacı kalkar (paket siparişte fiili engel de kalkar).
- (+) Tek resolver noktası → dine_in/takeaway/add-items **ayrışamaz**; S104'teki "takeaway sessizce alan düşürdü" sınıfı hata yapısal olarak engellenir.
- (+) Override satırla sınırlı → katalog ve sonraki siparişler korunur; migration/exe/fiş kontratı dokunulmaz → geri alma tek revert.
- (−) **ADR-013 §2 ikinci kez delinir** — istemci artık **oluşturma** anında da fiyat gönderebilir. Dar kapsam (tek satır) + audit (K6) + `security-reviewer` gate ile dengelenir.
- (−) Sınırsız fiyat + herkese açık yetki, denetimsiz tutar düşürme yüzeyini **oluşturma anına** genişletir (Amd3 K3/K4 riskinin devamı; bilerek kabul).
- (−) `CartItem`'da türetilmiş/override ikili alan → sepet hesaplarında "efektif fiyat" kavramına dikkat gerekir (tek yardımcıda toplanır).
- (−) Web ve mobil geçici olarak ayrışır (mobil override göndermez → mobilden girilen kalemde katalog fiyatı). Kabul: K13, takip işi.

### Definition of Done (implementer'a devir listesi)

**Sözleşme + sunucu**
1. `packages/shared-types/src/order.ts` — `OrderItemCreateInputSchema`'ya `unitPriceOverrideCents` (int, nonnegative, optional) + JSDoc'ta §2 istisnası ve K2 semantiği (nihai fiyat, en son uygulanır) yazılı.
2. `apps/api/src/routes/orders.ts` `resolveItemSnapshots` — override **`applyAttributeSnapshot` SONRASI** uygulanır; `unit_price_cents = override`, `total_cents = override × quantity`; varyant/özellik snapshot alanları korunur.
3. Üç yolun da (dine_in `POST /orders`, takeaway `POST /orders`, `POST /orders/:id/items`) tek resolver üzerinden geçtiği doğrulanır — hiçbir yolda paralel fiyat hesabı bırakılmaz.
4. Audit (K6): `order.created` + add-items payload'una `priceOverrides[]` (yalnız override varken); ADR-024 PII-safe.
5. TS strict; `any` yok; tüm tutarlar integer kuruş.

**Web istemci**
6. `useOrderCart.ts` — `CartItem.unitPriceOverrideCents: number | null` + `CartItemEditPayload` karşılığı; `computeUnit`/efektif-fiyat tek yardımcıda; `subtotalCents` efektif fiyattan.
7. `useOrderCart.toApiItems()` override'ı payload'a taşır (takeaway).
8. `OrderScreenPage.tsx` dine_in `POST /orders` + `addItems` payload'u override'ı taşır (K11 — iki yol da).
9. `OrderProductDetailModal.tsx` — birim fiyat input'u (`ItemDetailModal` görsel dili birebir: etiket, hizalama, `priceScopeHint`, `lineTotal`); negatif/boş giriş engellenir; K9 sıfırlaması (porsiyon/özellik değişince hesaplanan değere dön).
10. `AdisyonPanel.tsx` `PendingRow` — override göstergesi (K12 ilkesi; görsel hci/turkish-ux ile netleşir).
11. i18n: yeni metin yok/varsa `order.itemDetail.*` altında; `tr.json` güncel; hardcoded string YOK.

**Test**
12. `apps/api` entegrasyon: (a) dine_in `POST /orders` override → `order_items.unit_price_cents` = override, `total_cents` doğru; (b) takeaway `POST /orders` aynısı; (c) `POST /orders/:id/items` aynısı; (d) override + variant + attributes birlikte → snapshot alanları korunur, fiyat override'a eşit; (e) negatif override → 400; (f) override YOK → bugünkü katalog davranışı (regresyon); (g) `products.price_cents` **değişmedi** assert'i.
13. Audit testi: override'lı siparişte `order.created` payload'unda `priceOverrides` var, override'sızda YOK.
14. `packages/shared-domain` etkileniyorsa unit test; `apps/web` otomatik koşum olmadığından (Amd4 kabul edilen risk) **canlı doğrulama** zorunlu: masa + paket siparişinde override'lı kalem kaydedilir, DB'den `unit_price_cents` doğrulanır, kasa fişinde doğru tutar basılır.

**Gate'ler**
15. `security-reviewer` **ZORUNLU** — **PASS.** 1 orta bulgu: `unitPriceOverrideCents` üst sınırsız + `quantity` max 99 → `total_cents` DB `integer` kolonunu taşırıp 400 yerine generic 500 üretebilir. Düzeltildi: `MAX_UNIT_PRICE_CENTS = 21_691_754` (`floor(2147483647/99)`) hem yeni `unitPriceOverrideCents` hem Amd3'ün mevcut `OrderItemUpdateSchema.unitPriceCents`'ine eklendi (parite) — bu **iş-kuralı tavanı DEĞİL**, yalnız DB kolon tipi taşmasını önleyen teknik sınır; K4/K5'in "üst sınır yok" politikası DEĞİŞMEDİ. Ayrıca `allowed-keys.ts` yorum drift'i (camelCase kod vs snake_case yorum) düzeltildi + replay-audit regresyon testi eklendi.
16. `hci-reviewer` — **2 blocker bulundu, düzeltildi.** (1) K9 sıfırlaması sessizdi (kullanıcı elle yazdığı fiyat porsiyon/özellik değişince hiçbir uyarı olmadan kayboluyordu) → proaktif statik ipucu eklendi (`priceResetOnChangeHint`, transient toast yerine — modal kapanınca doğrulanamaz riski). (2) Geçersiz fiyatta Save sessizce disabled oluyordu, hata mesajı yoktu → kırmızı border + `priceInvalidError` mesajı eklendi. Küçük: input 44px→48px (`ItemDetailModal` pattern'iyle tutarlılık).
    `turkish-ux-reviewer` — rozet metni "Fiyat değişti" (etken) ile footer ipucu "Fiyat değiştirildi" (edilgen) arasındaki gramer tutarsızlığı + rozetin dar alanda (10px) 2 kelimeye sığmama riski bulundu → rozet **"ÖZEL FİYAT"**'a değiştirildi (kısa, bağlamca ayrı, POS'ta tanıdık terim).
    `i18n-key-checker` — **temiz** (kapsam dışı, önceden var olan bir hardcoded string not düşüldü, bu PR'ın parçası değil).
17. `db-migration-guard` **gereksiz** (migration yok) — PR açıklamasında açıkça belirtilir.
18. Kapsam kilidi teyidi: mobil bu PR'da **yok**; PR açıklamasında takip maddesi olarak yazılır.

**Sonuç: PR #518 merge edildi (2026-08-01), prod'a deploy edildi (`66ab675`).** İlk CI turu 5 test başarısız oldu — kök neden **test-fixture hatası, üretim kodu değil**: dine_in `POST /orders` yanıtı `{data:{order,items}}` iç içe döner (`orders.ts:1299`), 6 yerde yanlışlıkla `data.id` okunuyordu (`data.order.id` olmalıydı) + takeaway senaryosunda zorunlu `customerId` eksikti. Düzeltildi (`335ba8d`), 2. CI turu tam yeşil (950 test). Deploy doğrulaması: health ok, `pm2` restart 76→77, hata logu temiz. **[USER] KALAN:** masa + paket siparişinde override'lı kalem canlıda denenip DB'den `unit_price_cents` + kasa fişi tutarı doğrulanmalı (madde 14).

<!-- ADR-013 Amendment 5 PROPOSED (2026-08-01, S109) — PENDING (KAYDEDİLMEMİŞ) SEPET KALEMİNDE BİRİM FİYAT OVERRIDE. Talep (owner canlı): "paket siparişte birim fiyat değişmiyor" + düzeltme "masa siparişinde de, KAYDETMEDEN adisyon listesinden değiştirilebilmeli". FARK: Amd3 = KAYITLI kalem (PATCH item, çalışıyor); bu = henüz POST edilmemiş CartItem (useOrderCart local state). KANIT: orders.ts:201 unitPriceCents=p.price_cents+variantDelta (istemci fiyatı YOK SAYILIR) · OrderItemCreateInputSchema fiyat taşımaz · useOrderCart.ts:37 unitPriceCents türetilmiş · OrderProductDetailModal:504 salt-okunur · AdisyonPanel PendingRow:618 gövde tıklaması ZATEN OrderProductDetailModal açıyor. NAİF ÇÖZÜM SESSİZ ARIZA: local override + POST → sunucu kataloğa döner, kullanıcı fiyatı değiştirdiğini sanır. KARARLAR: K1 SEÇENEK-A OrderItemCreateInputSchema.unitPriceOverrideCents (int nonnegative OPSİYONEL → breaking yok); uygulama TEK NOKTA resolveItemSnapshots (3 yol: dine_in POST, takeaway POST, add-items — S104 "takeaway ayrı döngü alan düşürdü" dersi). K2 override = MUTLAK NİHAİ fiyat, applyAttributeSnapshot SONRASI uygulanır; total=override×qty; varyant/özellik SNAPSHOT'LARI KORUNUR; RED base-override. K3 products.price_cents ASLA değişmez (Amd3 K2). K4 yetki = Amd3 K3 HERKES (kısıtlamak sıfır güvenlik: kaydet+PATCH ile aşılır). K5 sınır = Amd3 K4 ÜST SINIR YOK, negatif red (0 meşru=ikram). K6 AUDIT ZORUNLU: order.created + add-items payload'una priceOverrides[{itemId,catalogUnitPriceCents,overrideUnitPriceCents}] YALNIZ override varken; RED sahte order_item.updated · audit'siz. K7 FİŞ DEĞİŞMEZ, EK BASIM YOK (mutfak fiyat basmaz; kasa DB'den okur ADR-027 Amd1-D; Amd3 K6.4 sessiz). K8 UI: YENİ MODAL YOK — fiyat alanı mevcut OrderProductDetailModal'a, ItemDetailModal görsel dili birebir (order.itemDetail.unitPrice/priceScopeHint/lineTotal); RED CartItemDetailModal(kod tekrarı) · generic ItemDetailModal(özellik seçimi kaybı + onSave çatallanması PATCH vs local). K9 porsiyon/özellik değişince override SIFIRLANIR (hesaplanana döner). K10 CartItem.unitPriceOverrideCents:number|null ayrı alan (katalog fiyatı görünür kalsın + K9 saf olsun); subtotal efektif fiyattan. K11 toApiItems (takeaway) VE dine_in payload İKİSİ DE taşımalı. K12 override'lı pending satır görsel gösterge (Amd4 K10 kardeşi; hci/turkish-ux detaylandırır; t() zorunlu). K13 dine_in+takeaway AYNI ANDA, WEB ÖNCE MOBİL SONRA (mobil ADR'siz benimseyebilir, alan opsiyonel). K14 DEĞİŞMEZ: PATCH item(Amd3)/Amd4 stage-commit/idempotency/RBAC/print-agent; MIGRATION YOK ENDPOINT YOK. RED-B iki-aşamalı POST+otomatik-PATCH: kalem bir an YANLIŞ fiyatla DB'de · PATCH patlarsa SESSİZCE katalog fiyatı kalır(tam da kaçınılan) · sahte audit geçmişi · N ek round-trip · Amd4 K5 sırasını karmaşıklaştırır. RED-C katalog/indirim kalemi. RED-D yalnız-istemci. RED-E ItemDetailModal'a taşıma. SONUÇ(−): §2 İKİNCİ KEZ delinir(oluşturma anı) · denetimsiz tutar düşürme yüzeyi genişler(bilerek) · web/mobil geçici asimetri. DoD 18 madde; GATE: security-reviewer ZORUNLU + hci + turkish-ux + i18n; db-migration-guard GEREKSİZ. -->

---

## ADR-013 Amendment 6 — Fiyat Aritmetiğini `shared-domain`'e Tekilleştirme (web↔mobil duplikasyon hardening; DD Kova A / KOD-4)

- **Durum**: **Accepted** (2026-09-11, Session 123, #628 — satın-alma DD raporu Kova A bulgusu KOD-4; implementer + security-reviewer PASS + qa-engineer PASS, 280/280 test)
- **Tarih**: 2026-09-10
- **İlişki**: **ADR-013 §2** (sunucu fiyat otoritesi — bu amendment §2'yi **korur**, delmez; istemci hesapları yalnız DISPLAY) · **ADR-013 Amendment 5 K10** (web `CartItem.unitPriceOverrideCents` + türetilmiş `unitPriceCents`; efektif fiyat = override ?? hesaplanan) · **ADR-013 Amendment 4 K6** ("satır toplamı `shared-domain` yardımcılarıyla" — bu amendment o ilkeyi **oluşturma-anı sepet aritmetiğine** de genişletir) · **ADR-012** (özellik ek ücreti / `extraPriceCents`) · **ADR-011/§11** (varyant `priceDeltaCents`) · `packages/shared-domain/src/order.ts` (`calculateItemSubtotal` mevcut; staged-edit yolları zaten kullanıyor).
- **Kapsam (dosya, planlanan)**: `packages/shared-domain/src/order.ts` (**3 yeni saf fonksiyon**) + `packages/shared-domain/src/index.ts` (export) · `apps/web/src/features/orders/useOrderCart.ts` (`sumExtra` + `computeUnit` + `effectiveUnitPriceCents` + subtotal reduce → shared-domain çağrılarına delege) · `apps/mobile/src/features/orders/cart.ts` (satır-kurulum fold + subtotal reduce → shared-domain çağrılarına delege) · `packages/shared-domain/src/__tests__/order.test.ts` (yeni parite testleri). **Değişecek üretim dosyası: 4** (shared-domain order.ts + index.ts + web useOrderCart.ts + mobil cart.ts).
- **Migration**: **YOK.** Bu saf hesap tekilleştirmesidir; şema, kolon, endpoint, enum, print kontratı DEĞİŞMEZ. `db-migration-guard` gereksiz.
- **Neden Amendment (yeni ADR değil):** Yeni yetenek, yeni alan, yeni endpoint YOK. Mevcut ve doğru çalışan fiyat aritmetiğinin **tek-kaynağa** taşınması — ADR-013'ün kural kitabı içinde §2 (fiyat) + Amd5 (override temsili) maddelerinin **hardening**'idir. Davranış birebir korunur (regresyon yok).
- **Kapsam kilidi:** "v3'te var mıydı?" → fiyat hesabı v3 paritesidir; bu bir kod-kalitesi sertleştirmesi, yeni özellik değil. "v5.0 MVP'de mi?" → evet, mevcut davranış. **Kapsam büyümesi YOK** — DD Kova A teknik-borç kapatması.

### Bağlam

**DD Kova A / KOD-4 bulgusu:** Birim fiyat aritmetiği (efektif fiyat, extra toplamı, katalog birim fiyatı, satır alt-toplamı) web ve mobilde **ayrı ayrı** yazılmış. Formül (ör. yeni bir fiyat bileşeni, yuvarlama kuralı) ileride değişirse iki app arasında **kuruş sapması** riski doğar.

**VERIFY-FIRST — bu CANLI BUG DEĞİLDİR (doğrulandı, 2026-09-10):** Web ve mobil **farklı temsil** kullanır ama **aynı toplama** varır:
- **Web** (`apps/web/src/features/orders/useOrderCart.ts`): override'ı satırda AYRI tutar; efektif fiyatı OKUMA-zamanında hesaplar. Doğrulanan satırlar: `effectiveUnitPriceCents = item.unitPriceOverrideCents ?? item.unitPriceCents` (:55-56) · `sumExtra = Σ extraPriceCents` (:97-98) · `computeUnit = product.priceCents + (variant?.priceDeltaCents ?? 0) + sumExtra(...)` (:209-215) · subtotal `items.reduce((acc,it)=>acc + effectiveUnitPriceCents(it)*it.quantity, 0)` (:305-306).
- **Mobil** (`apps/mobile/src/features/orders/cart.ts`): efektif fiyatı satır KURULUM-zamanında `unitPriceCents`'e KATLAR. Doğrulanan satırlar: yeni-satır `unitPriceCents = product.priceCents + (defaultVariant?.priceDeltaCents ?? 0)` (:156; extra'lar seçim anında eklenir) · subtotal `lines.reduce((acc,line)=>acc + line.unitPriceCents*line.quantity, 0)` (:270) · override referans için `unitPriceOverrideCents` (:64/:159).
- **Staged-edit yolları ZATEN tek-kaynak:** `apps/web/.../useStagedItemEdits.ts:2,209` ve `apps/mobile/.../useStagedItemEdits.ts` `calculateItemSubtotal` (shared-domain) çağırır. Bu amendment **oluşturma-anı** (pending cart) yolunu aynı hizaya çeker.
- **Sunucu fiyat otoritesidir (§2 / Amd5 K1):** `apps/api/src/routes/orders.ts` `resolveItemSnapshots` fiyatı sunucuda yeniden kurar; istemci hesapları DISPLAY-ONLY. Bu amendment bunu DEĞİŞTİRMEZ.

### Kararlar

**K1 — Aritmetiği tekilleştir, cart-modelini BİRLEŞTİRME (cerrahi sınır).** Yalnız hesap fonksiyonları `shared-domain`'e taşınır. Web (override ayrı, read-time fold) ve mobil (build-time fold) kendi `CartItem`/`CartLine` temsilini AYNEN korur. İki app'in sepet tipini birleştirmek bu amendment'ın kapsamı DIŞINDADIR (gereksiz büyük refactor → CLAUDE.md cerrahi-değişiklik kuralı).

**K2 — `shared-domain`'e 3 yeni saf fonksiyon eklenir** (tümü integer `MoneyCents`, float YASAK, yan-etkisiz):
- `sumExtraPriceCents(selections: ReadonlyArray<{ extraPriceCents: MoneyCents }>): MoneyCents` — seçili özelliklerin ek ücret toplamı.
- `computeUnitPriceCents(basePriceCents: MoneyCents, variantDeltaCents: MoneyCents, extrasSumCents: MoneyCents): MoneyCents` — katalog birim fiyatı = base + variant delta + extras. (Sıra ADR-012/§11 ile aynı.)
- `resolveEffectiveUnitPriceCents(overrideCents: MoneyCents | null, computedCents: MoneyCents): MoneyCents` — override varsa mutlak nihai fiyat, yoksa hesaplanan (Amd5 K2 semantiği: override EN SON, mutlak).

**K3 — Her iki app bu fonksiyonlara DELEGE eder; kendi temsilini korur.**
- Web: `sumExtra` → `sumExtraPriceCents`; `computeUnit` gövdesi → `computeUnitPriceCents`; `effectiveUnitPriceCents` gövdesi → `resolveEffectiveUnitPriceCents`; subtotal reduce → `resolveEffectiveUnitPriceCents(it.unitPriceOverrideCents, it.unitPriceCents) * it.quantity` (mevcut anlam birebir).
- Mobil: satır-kurulum fold (`product.priceCents + variantDelta [+ extras]`) → `computeUnitPriceCents`; override çözümü gereken yerlerde `resolveEffectiveUnitPriceCents`; subtotal, satır bazlı `calculateItemSubtotal` (mevcut, comp/cancel guard'lı) veya `line.unitPriceCents * quantity` semantiği DEĞİŞMEDEN korunur.

**K4 — Sunucu otoritesi DOKUNULMAZ (§2 korunur).** Paylaşılan modül istemci-display'de kullanılır; sunucu (`resolveItemSnapshots`) fiyatı **kendisi** yeniden hesaplamaya devam eder ve otoritedir. İstemci hesapları DISPLAY-ONLY kalır. (Sunucunun aynı `shared-domain` fonksiyonlarını benimsemesi mümkündür ama bu amendment bunu ZORUNLU kılmaz — cerrahi sınır; ayrı iş.)

**K5 — Davranış birebir korunur (REGRESYON YOK).** Bu bir refactor; hiçbir kullanıcıya görünen tutar, sıra veya yuvarlama değişmez. Override semantiği (Amd5 K2: mutlak, en son), comp/cancel guard (`calculateItemSubtotal`) ve extra/variant sırası aynen kalır.

**K6 — DEĞİŞMEYECEK call-site'lar (net sınır):** staged-edit yolları (zaten `calculateItemSubtotal`), `apps/api` server-authority (`resolveItemSnapshots`), print/receipt render (DB'den okur), `shared-types` şemaları, mobil/web cart-modeli tipleri (K1). Aşağıdaki tablo bağlayıcıdır.

### Değişecek / Değişmeyecek call-site tablosu

| Dosya | Durum | Ne yapılır |
|---|---|---|
| `packages/shared-domain/src/order.ts` | **DEĞİŞİR** | 3 yeni saf fonksiyon (K2) |
| `packages/shared-domain/src/index.ts` | **DEĞİŞİR** | 3 fonksiyon export |
| `apps/web/.../useOrderCart.ts` | **DEĞİŞİR** | `sumExtra`/`computeUnit`/`effectiveUnitPriceCents`/subtotal → delege (K3) |
| `apps/mobile/.../cart.ts` | **DEĞİŞİR** | satır-kurulum fold + subtotal → delege (K3) |
| `apps/web/.../useStagedItemEdits.ts` | **DOKUNULMAZ** | zaten `calculateItemSubtotal` |
| `apps/mobile/.../useStagedItemEdits.ts` | **DOKUNULMAZ** | zaten `calculateItemSubtotal` |
| `apps/api/.../routes/orders.ts` (`resolveItemSnapshots`) | **DOKUNULMAZ** | server fiyat otoritesi (§2) |
| receipt/print render + `shared-types` | **DOKUNULMAZ** | kapsam dışı |
| web `CartItem` / mobil `CartLine` tipleri | **DOKUNULMAZ** | temsil birleştirilmez (K1) |

### `shared-domain`'e eklenecek fonksiyon imzaları

```ts
export function sumExtraPriceCents(
  selections: ReadonlyArray<{ extraPriceCents: MoneyCents }>,
): MoneyCents;

export function computeUnitPriceCents(
  basePriceCents: MoneyCents,
  variantDeltaCents: MoneyCents,
  extrasSumCents: MoneyCents,
): MoneyCents;

export function resolveEffectiveUnitPriceCents(
  overrideCents: MoneyCents | null,
  computedCents: MoneyCents,
): MoneyCents;
```

### Test kapsamı (qa-engineer taslağı — `packages/shared-domain/src/__tests__/order.test.ts`)

1. `sumExtraPriceCents`: boş seçim = 0; tek extra; çoklu extra toplamı; negatif/0 extra (varsa) doğru toplanır.
2. `computeUnitPriceCents`: yalnız base; base + variant delta (pozitif/negatif/0 delta); base + variant + çoklu extra parite tablosu.
3. `resolveEffectiveUnitPriceCents`: override=null → computed döner; override verilmiş → override döner (0 dahil, mutlak); computed'ı YOK SAYAR.
4. **Parite (web↔mobil eşdeğerlik):** aynı girdiyle "web read-time fold" ve "mobil build-time fold" akışlarının aynı efektif birim fiyatı ve satır toplamını ürettiğini kanıtlayan tablo (override var/yok × variant delta × çoklu extra × comp/cancel).
5. `calculateItemSubtotal` ile bileşim: comp/cancel guard'ının efektif fiyattan bağımsız 0 döndürdüğü teyidi (regresyon).
6. Tümü integer `MoneyCents`; float sızıntısı olmadığı assert.

> `apps/web` / `apps/mobile` için yeni unit test zorunlu değil (delegasyon); ancak PR'da web sepeti + mobil sepetinde bir kalem eklenip subtotal'in değişmediği (regresyon) **canlı/manuel doğrulama** yapılır.

### Değerlendirilen alternatifler

- **(A) Cart-modelini birleştir (web+mobil ortak `CartItem`).** ❌ REDDEDİLDİ — geniş refactor, iki app'in UI durumuna dokunur, regresyon yüzeyi büyük; KOD-4 yalnız aritmetik duplikasyonu, temsil değil. K1 cerrahi sınır.
- **(B) Aritmetiği sunucuya taşı, istemci hiç hesaplamasın.** ❌ REDDEDİLDİ — istemci anlık DISPLAY için fiyata ihtiyaç duyar (her tuşta round-trip UX'i bozar; CLAUDE.md öncelik #3). §2 zaten sunucuyu otorite tutuyor; sorun bu değil.
- **(C) Olduğu gibi bırak (duplikasyonu kabul et).** ❌ REDDEDİLDİ — DD bulgusu; formül drifti gelecekte kuruş sapması riski. Tek-kaynak düşük maliyetle riski kapatır.

### Sonuçlar

- (+) Fiyat aritmetiği TEK yerde; formül değişimi tek dosyada, web↔mobil kuruş sapması yapısal olarak imkânsız.
- (+) Staged-edit + pending-cart yolları artık AYNI `shared-domain` kaynağını kullanır (tutarlılık tamamlanır).
- (+) Migration/endpoint/print/şema dokunulmaz → geri alma tek revert; regresyon yüzeyi minimal.
- (−) `shared-domain`'e 3 yeni fonksiyon (küçük API genişlemesi; test ile kapatılır).
- (−) İki app'in temsili hâlâ farklı (read-time vs build-time fold) — birleştirilmedi (bilinçli, K1); aritmetik ortak ama fold-noktası app'e özel kalır.

### Definition of Done (implementer'a devir listesi)

1. `shared-domain/src/order.ts` — 3 saf fonksiyon (K2 imzaları), integer `MoneyCents`, `any` yok, JSDoc'ta §2 (server-authority DISPLAY-only) + Amd5 K2 (override mutlak) notu.
2. `shared-domain/src/index.ts` — export.
3. `useOrderCart.ts` — 4 nokta delege (K3); mevcut anlam birebir; orphan kalan yerel yardımcı temizlenir.
4. `cart.ts` (mobil) — satır-kurulum fold + subtotal delege (K3).
5. `shared-domain` unit testleri (yukarıdaki 6 madde) yeşil.
6. Web + mobil sepetinde manuel regresyon: örnek kalem (variant + çoklu extra + override) → subtotal değişmedi.
7. Kapsam kilidi teyidi: server-authority + cart-model + print DOKUNULMADI (tablo).

**Gate'ler:** `qa-engineer` (yeni unit test) · `security-reviewer` — para dokunuyor ama davranış değişmiyor, hızlı pass beklenir (§2 korunur teyidi) · `db-migration-guard` GEREKSİZ (migration yok) · UI değişmediği için `hci-reviewer`/`turkish-ux-reviewer` GEREKSİZ (kullanıcıya görünen metin/etkileşim yok).

<!-- ADR-013 Amendment 6 ACCEPTED (2026-09-11, S123, #628) — FİYAT ARİTMETİĞİ shared-domain'e TEKİLLEŞTİRME (DD Kova A / KOD-4). UYGULANDI: 3 saf fonksiyon shared-domain/order.ts; web useOrderCart + mobil cart.ts delege; 4 dosya + order.test.ts 12→36 (parite + negatif-extra). Gate: security-reviewer PASS (para tamsayı/§2 otorite/override server-clamp) + qa-engineer PASS (negatif-extra gap yakaladı). 280/280 test, typecheck+lint temiz, migration yok. VERIFY-FIRST: CANLI BUG DEĞİL — web (override ayrı, read-time fold: effectiveUnitPriceCents:55-56, sumExtra:97-98, computeUnit:209-215, subtotal:305-306) ve mobil (build-time fold: unitPriceCents=priceCents+variantDelta cart.ts:156, subtotal:270) FARKLI TEMSİL ama AYNI TOPLAMA. Staged-edit yolları ZATEN calculateItemSubtotal (shared-domain) kullanıyor. Server (resolveItemSnapshots) fiyat OTORİTESİ — DOKUNULMAZ (§2 korunur, istemci DISPLAY-only). KARARLAR: K1 aritmetiği tekilleştir, cart-modeli BİRLEŞTİRME (cerrahi sınır). K2 3 saf fonksiyon: sumExtraPriceCents(selections) / computeUnitPriceCents(base,variantDelta,extrasSum) / resolveEffectiveUnitPriceCents(override|null,computed) — hepsi integer MoneyCents float YASAK. K3 web+mobil DELEGE eder, kendi temsilini korur. K4 server otorite DOKUNULMAZ. K5 davranış BİREBİR (regresyon yok). K6 DEĞİŞMEYEN: staged-edit/server/print/shared-types/cart-tipleri. DEĞİŞECEK ÜRETİM DOSYASI: 4 (shared-domain order.ts + index.ts + web useOrderCart.ts + mobil cart.ts). RED-A cart-model birleştir(geniş refactor). RED-B tümünü sunucuya(UX round-trip). RED-C bırak(drift riski). MIGRATION YOK. TEST: shared-domain unit + parite tablosu (override var/yok × variant × çoklu extra × comp/cancel). GATE: qa + security(hızlı, §2 korunur) ; hci/turkish-ux/migration-guard GEREKSİZ. -->

---

## ADR-013 Amendment 7 — Tek anahtar, tek kalem yazımı: "oluştur → yanıt kayboldu → kalem ekle" tekrarında sepet ikinci kez eklenmez (denetim N-03 / F2-03)

- **Durum**: **Accepted** (2026-12-15 — bağımsız denetim (Codex) bulgusu N-03, ekip tarafından kodda doğrulandı; ürün sahibi onayladı: "Onaylıyorum")
- **Tarih**: 2026-12-15
- **İlişki**: **Amendment 1** K1/K6/K7/K9 (bu amendment K1'in "iki endpoint, iki mekanizma" kararındaki **boşluğu** kapatır, mekanizmaları değiştirmez) · **ADR-039 K1** (mobil paket oluşturma anahtarı — web paket oluşturma bu kurala hizalanır) · Migration 045.
- **Kapsam kilidi (ADR-046 kapısı):** v3'te var (sipariş kaydetme) · K3 kalemi değil, gerek yok · "Hedef değil" listesinde değil · PUSULA sırası gerekmez — mevcut kapsam içinde **veri bütünlüğü hatası düzeltmesi**.
- **Migration**: **YOK.** `order_item_batches` (045) ve `orders.idempotency_key` mevcut; yalnız yazma kuralı değişir.

### Bağlam

Amendment 1 anahtarı iki ayrı yerde arar: oluşturma `orders.idempotency_key`'de, kalem ekleme `order_item_batches.batch_key`'de. İstemci aynı denemede **aynı anahtarı** taşır ama denemeler arasında **yolu değiştirebilir**:

- **Kodda tespit:** web `OrderScreenPage.tsx` `handleSave` (~845–883) her denemede masayı yeniden okur (`tablesQuery.refetch()`). İlk deneme `POST /orders` ile siparişi yaratıp yanıtı kaybederse, ikinci deneme masada açık sipariş görür ve **aynı anahtarla** `addItems`'a gider. `addItemsTx` (`packages/db/src/repositories/orders.ts` ~1049–1086) anahtarı yalnız `order_item_batches`'te arar → bulamaz → kalemler **ikinci kez** eklenir, route ikinci mutfak fişini kuyruğa alır. Adisyon şişer, mutfak aynı siparişi iki kez yapar.
- **Kodda tespit:** mobil `OrderScreen.tsx` `handleSave` (~427–476) aynı oluştur/ekle dallanmasını taşır; aktif sipariş sorgusu arka planda tazelenirse aynı kusura düşer.
- **Kodda tespit:** web paket oluşturma (`handleTakeawayPaymentSelect`, ~916–925) **hiç anahtar göndermez** → yanıt kaybında "Tekrar" ikinci paket siparişi açar. Sunucu tarafı zaten hazır (`createTakeawayOrder` ~1468, ADR-039 K1 — mobil anahtarlı gönderiyor).

### Kararlar

**K1 — Kural: bir anahtar en fazla BİR kez kalem yazar, hangi uçtan gelirse gelsin.** Anahtar ad alanı tektir; "kalem yazdım" kaydı `order_item_batches`'tir. Oluşturmanın ilk kalemleri de bir partidir.

**K2 — Oluşturma da parti işaretçisi yazar.** `create` ve `createTakeawayOrder`, anahtar doluysa ve **yeni** sipariş yazdıysa (replay dalında değil), aynı transaction'da `order_item_batches` satırı ekler (`order_id` = yeni sipariş, `batch_key` = aynı anahtar, `created_by_user_id` = siparişi açan kullanıcı ya da `NULL`). Böylece sonradan aynı anahtarla gelen `addItems`, Amendment 1 K7'nin **mevcut** `ON CONFLICT (tenant_id, batch_key) DO NOTHING` yolunda çakışır → kalem eklenmez, güncel sipariş `replayed: true` döner, route K6 gereği mutfak fişi/realtime yaymaz. `addItemsTx` kodu **değişmez**.

**K3 — Ters yön de kapanır.** `create`'in mevcut ön-kontrolü (`orders.idempotency_key`) yanına `order_item_batches.batch_key` ön-kontrolü eklenir: anahtar daha önce bir `addItems` partisi yazmışsa yeni sipariş açılmaz, o partinin siparişi `replayed: true` ile döner. (Senaryo: ilk deneme `addItems` başarılı, yanıt kayboldu, arada adisyon kapandı, ikinci deneme boş masa görüp oluşturmaya gitti.) İşaretçi ekleme düz `INSERT`'tür; beklenmedik eşzamanlı çakışma `23505` → işlem geri alınır, kalem **çoğalmaz** (güvenli hata).

**K4 — İstemci: anahtar deneme boyunca sabit, yalnız başarıda yenilenir.** Web dine_in (`saveKeyRef`, ~215/882) ve mobil (`saveKeyRef`, ~427–474) bugün zaten böyle — korunur, yorumla sabitlenir. **Web paket oluşturma** `useRef` ile deneme-sabit `idempotencyKey` gönderir (mobil `resolveIdempotencyKey` paritesi: ilk denemede üret, hata/yeniden denemede aynısı, başarıda sıfırla); `apps/web/src/features/orders/api.ts` paket oluşturma girdisine `idempotencyKey` alanı eklenir.

**Sepet değişirse (ürün sahibi onayıyla kapsama alındı, 2026-12-15):** hata ile yeniden deneme arasında sepete kalem eklenirse aynı anahtar ilk denemenin sonucunu döndürür. Bu yüzden istemci başarıda sepeti toptan **temizlemez**: denemenin gönderdiği satırların anlık görüntüsünü (snapshot) tutar, başarı/replay sonrası **yalnız o satırları** sepetten düşer. Sonradan eklenen satırlar sepette bekler ve bir sonraki Kaydet'te **yeni** anahtarla gider. Böylece kalem sessizce kaybolmaz (web dine_in + takeaway, mobil). Test: başarısız kayıt → kalem ekle → tekrar dene → ilk kalemler bir kez yazılır, yeni kalem sepette kalır ve sonraki Kaydet'te tek kez yazılır.

**K5 — Değişen satır sessizce kaybolmaz (Amd 2026-12-23, PR #917 Codex yorumu).** Hata ile yeniden deneme arasında gönderilmiş bir satır düzenlenir ya da silinirse sunucuya yine ilk hâli yazılır (anahtar ve satırlar sabit, K4). İstemci farkı söyler ve sipariş ekranında kalır; kullanıcı düzeltmeyi kayıtlı kalem üzerinden yapar. Farkı kendiliğinden göndermek reddedildi: düzeltme mutfağa ikinci fiş demektir, kararı kullanıcı verir. Mobil yeni paket ekranı da (ADR-039) artık bu kurala uyar; ekran kapanır, uyarı çıkar. Yeni paket oluştururken çözülmemiş deneme, sepetin tamamı değişse bile aynı anahtarla gider: yeni anahtar ikinci sipariş açabilirdi. **Sınır:** arada değiştirilen ödeme tipi veya müşteri için uyarı yoktur.

### Alternatifler

- **(A) `addItemsTx`'te "anahtar = hedef siparişin `orders.idempotency_key`'i ise replay" karşılaştırması** (ekibin ilk önerisi). Çalışır ve daha küçüktür, ama yalnız **hedef siparişe** bakar: arada masa birleştirme/taşıma olmuşsa ya da ters yön (K3) yaşanmışsa kaçırır; iki tabloyu özel bir kuralla birbirine bağlar. **Reddedildi** — K2 aynı maliyete yakın ve kuralı tek yere (parti işaretçisi) toplar.
- **(B) İstemcide oluştur/ekle dalını ilk denemeye kilitlemek** (retry hep aynı uca gider). Reddedildi: aynı anahtarla tekrar oluşturma sunucuda replay döndürür ama masaya o arada başkası sipariş açtıysa `TABLE_ALREADY_OCCUPIED` belirsizliği geri gelir; eski mobil sürümleri korumaz. Sunucu kuralı her istemciyi korur.
- **(C) Ortak `order_write_keys` tablosu + migration.** Reddedildi: mevcut `order_item_batches` zaten tam bu işi görüyor; migration gereksiz.

### Gerekli testler (fix'siz KIRMIZI doğrulanır; `pos_test`)

1. **Oluştur → yanıt kayboldu → aynı anahtarla `addItems`:** sipariş tek, kalem seti tek, `total_cents` değişmez, ikinci çağrı `200 replayed: true`, **`print_jobs` mutfak işi sayısı 1** kalır, realtime yayını yok.
2. **Ters yön (K3):** `addItems(K)` işlenir, sipariş kapatılır, aynı masaya `create(K)` → yeni sipariş **açılmaz**, `replayed: true`, mutfak işi eklenmez.
3. **Çift tıklama / paralel:** aynı anahtarla eşzamanlı iki `create` → tek sipariş, tek kalem seti, tek mutfak işi, 500 yok.
4. **Web paket oluşturma tekrarı:** aynı anahtarla iki `POST /orders type=takeaway` → tek sipariş, tek mutfak işi; web birim testi: başarısız denemeden sonra ikinci çağrı **aynı** anahtarı taşır, başarıdan sonra anahtar yenilenir.
5. **Regresyon:** Amendment 1 testleri (a)–(g) yeşil kalır; anahtarsız eski istemci (legacy) davranışı değişmez; `DELETE FROM tenants` CASCADE ile işaretçiler temizlenir.
6. **Web `handleSave` bileşen testi:** ilk `createOrder` ağ hatası + masa yenilemesi açık sipariş gösteriyor → ikinci deneme `addItems`'a **aynı** `batchKey` ile gider (istemci sözleşmesi kanıtı).

### Geri alma

Migration yok → tek PR revert + API yeniden yükleme + web build. Yeni kodun yazdığı işaretçi satırları eski kodla uyumludur (eski `addItemsTx` onları zaten "işlenmiş parti" sayar = yine güvenli). Veri düzeltmesi gerekmez.

### Sonuçlar

- (+) Sepet tekrar eklenmesi ve ikinci mutfak fişi her iki yönde de biter; web paket tekrarında çift sipariş biter. Veri bütünlüğü (öncelik #2).
- (+) `addItemsTx` dokunulmaz; mevcut, test edilmiş çakışma yolu yeniden kullanılır.
- (−) Her anahtarlı oluşturma bir işaretçi satırı daha yazar (sipariş başına 1 küçük satır).
- (−) Yeniden denemede değişen sepetin farkı gönderilmez; K5 ile kullanıcıya söylenir.
- **Kapılar:** `security-reviewer` (sipariş/para bütünlüğü) · `qa-engineer` · `db-migration-guard` gerekmez (şema yok) · web değişikliği görünür metin eklemez → `hci-reviewer` hızlı geçiş.

---

## Amendment 8 — Tekrar edilen istek, sonradan değişen koşullara takılmaz (2026-12-23)

**Durum:** Accepted · **Kaynak:** bağımsız denetim N-87

**Bağlam.** Sipariş yazılır, yanıt yolda kaybolur; araya ürünün satışa kapatılması ya da adisyonun kapanması girer. İstemci aynı anahtarla tekrar dener ve ret alır: sunucu önce ürünü ve adisyon durumunu denetliyor, "bunu zaten yazmıştım" kontrolüne sonra geliyordu. İkinci kayıt oluşmuyordu ama kasiyer yazılmış siparişi yazılmadı sanıyordu.

**Karar.**
- **K1.** Anahtarlı üç uçta (`POST /orders` masa ve paket, `POST /orders/:id/items`) anahtarın sonucu ürün, müşteri, adres ve durum denetimlerinden **önce** aranır; varsa 200 ile döner, yan etki üretilmez.
- **K2.** `addItemsTx` içinde aynı arama sipariş satırı kilidi altında, durum denetiminden önce bir kez daha yapılır (yarış). Yalnız **bu siparişe** yazılmış parti sayılır.
- **K3.** Yetki denetimi önce kalır. Yeni anahtar için hiçbir kural değişmez: kapalı adisyona ekleme yine 409.

**Geri alma.** Tek PR revert; şema ve veri değişmez.

---

## Amendment 9 — Tekrar edilen istek, ilk denemede eksik kalan mutfak fişini tamamlar (2026-12-25)

**Durum:** Accepted (bilinen hatanın düzeltmesi; yeni ürün kararı yok)

**Bağlam.** Siparişin yazılması ile kalemlerin mutfağa gönderilmesi iki ayrı işlemdir. Sunucu ikisinin arasında durursa sipariş yazılmış, mutfak fişi hiç oluşmamış olur. İstemci aynı anahtarla tekrar dener ve Amendment 8 gereği 200 alır: kasiyer siparişi gitti sanır, mutfak hiç görmez.

**Karar.**
- **K1.** Anahtarlı üç uçta (`POST /orders` masa ve paket, `POST /orders/:id/items`) tekrar yanıtı dönmeden önce siparişin hâlâ `new` duran mutfak kalemleri alınır (`claimNewKitchenItemsTx`) ve fişleri yazılır. Amendment 8 K1'deki "yan etki üretilmez" kuralının tek istisnası budur.
- **K2.** Çift fiş çıkmaz: `new` → `sent` geçişi tek atomik güncellemedir. İlk deneme bitmişse, ya da o an bitiyorsa, tekrar eden istek hiçbir kalem alamaz.
- **K3.** Kapanmış veya iptal edilmiş sipariş için fiş üretilmez.
- **K4.** Kasa paket fişi tamamlanmaz: basılıp basılmadığı kalem durumundan anlaşılamaz, otomatik basım çift kâğıt çıkarabilir. Kasiyer "Yazdır" ile basar.

**Reddedilen:** sipariş ile mutfak fişini tek işlemde yazmak. Fiş üretimindeki bir hata siparişin kendisini de yazılamaz hâle getirirdi.

**Sınır.** Tekrar denemesi gelmezse (istemci vazgeçti) fiş eksik kalır; aynı adisyona yapılan bir sonraki kalem ekleme bekleyen kalemleri de mutfağa gönderir.

**Geri alma.** Tek PR revert; şema ve veri değişmez.
