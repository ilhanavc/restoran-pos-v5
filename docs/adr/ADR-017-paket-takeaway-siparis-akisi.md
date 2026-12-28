## ADR-017 — Paket (Takeaway) Sipariş Akışı

- **Durum**: Accepted
- **Tarih**: 2026-05-04

### Bağlam

v3'te paket sipariş akışı, salon (dine_in) akışından **ayrı bir ekran** üzerinden yürür: Masalar üst-orta yeşil "Paket" butonu → "Paket Sipariş" sayfası (sol arama+kategori+ürün grid, sağ adisyon, alt "Kaydet") → müşteri zorunlu (modal) → ödeme tipi (nakit/kart) seçimi (modal) → sipariş kaydı + Masalar ekranına dönüş + sağ panelde "Paket siparişler" kartları (timer, status badge, "Teslimata Çıkarıldı"/"Teslim Edildi" butonları). v3 davranışı kullanıcı tarafından ekran görüntüleriyle teyit edildi; v3 koduna bakıldı (`D:\dev\restoran-pos-v3\server\services\orderService.js:354+` `createOrder`, `:817+` `updateTakeawayDelivery`, `:156+` `recordTakeawayDeliveryPaymentIfNeeded`).

v3'teki şema bilgileri:
- `orders.order_type IN ('dine_in','takeaway')`, `takeaway_out_at`, `takeaway_delivered_at`, `takeaway_planned_payment_type ('cash'|'card')`, `delivery_address`, `delivery_note` kolonları (`server/migrations/run.js:205, 217, 670–673`)
- Teslim anında `recordTakeawayDeliveryPaymentIfNeeded` çağrılıyor; planlanan ödeme tipi ile **`payments` satırı atomik insert** ediliyor (idempotency key: `takeaway-delivery:${orderId}`)
- `updateTakeawayDelivery` action ∈ {`out_for_delivery`, `delivered`}; ileri-dönüş yok, geri dönüş kuralları sıkı (delivered olduktan sonra out_for_delivery hata)

v5 mevcut durum (`packages/db/migrations/000_init.sql`):
- `order_type` ENUM **zaten** `('dine_in','takeaway','delivery')` içeriyor (sat 105) — yeni tip eklenmeyecek
- `order_status` ENUM `('open','sent_to_kitchen','served','paid','cancelled','partially_served','billed','void')` (000_init + 001_fix)
- `orders.customer_id` FK var (sat 251), `orders.table_id` NULL paket için (sat 250)
- `payments` + `payment_items` + idempotency (mig 022) + split (024) + tip (025) **zaten mevcut**
- `order_items` snapshot pattern + status enum (mig 020) hazır
- `orders` repo (`packages/db/src/repositories/orders.ts`) ve `payments` repo mevcut

Sipariş alma mini-sprint (PR-5/12) salon (dine_in) akışını sürüyor. Bu sprint **takeaway-only** subset'i kapatır; salon flow'u Phase 3'e bırakılır. ADR-013 (sipariş ekran mimarisi) ve ADR-014 (ödeme akışı) ortak prensiplerini takip eder.

### Karar

**1. Tip ve Status modeli (kod EN, UI TR i18n).**

Takeaway için iki ayrık eksen: `orders.status` (yaşam döngüsü) + yeni `orders.takeaway_stage` (teslimat alt-fazı).

- `status` (mevcut enum'dan):
  - `open` → yeni oluşturulduğunda
  - `paid` → teslim anında otomatik (planlanan ödeme tipi ile payment row insert)
  - `cancelled` → iptal (audit)
  - `void` → tam comp (bu sprint kapsam dışı; Phase 3)
- `takeaway_stage` ENUM (yeni): `('preparing','out_for_delivery','delivered')`
  - UI label: "HAZIRLANIYOR" / "TESLİMATA ÇIKARILDI" / "TESLİM EDİLDİ" (i18n keys `takeaway.stage.*`)
  - Geçiş matrisi (yalnız ileri):
    - `preparing` → `out_for_delivery` ✓
    - `preparing` → `delivered` ✗ **(Amendment 2, S124 ile GERİ ALINDI — artık 409; sıralı akış zorunlu. Amd1'de geçici olarak ✓ idi.)**
    - `out_for_delivery` → `delivered` ✓
    - Diğer tüm geçişler → 409 `state_transition_invalid`
  - `delivered` set edildiğinde aynı transaction içinde:
    - `orders.status = 'paid'`
    - `payments` row insert (idempotency_key=`takeaway:${orderId}`, type=planned_payment_method, scope='full', amount=order.total_cents)
    - `payment_items` tüm order_items ile bağlanır (mevcut split-payment kontratıyla uyum)

**Gerekçe:** v3'teki `takeaway_out_at`/`takeaway_delivered_at` timestamp ikilisi yerine açık enum kullanılıyor — sorgulanabilirlik (filter `WHERE takeaway_stage='out_for_delivery'`) ve tip güvencesi. Timestamp'ler audit kaydından zaten elde edilebilir.

**2. Migration 028 (`028_orders_takeaway_stage.sql`).**

```sql
CREATE TYPE takeaway_stage AS ENUM ('preparing','out_for_delivery','delivered');

ALTER TABLE orders
  ADD COLUMN takeaway_stage takeaway_stage,
  ADD COLUMN planned_payment_type payment_type,
  ADD COLUMN delivery_address_snapshot TEXT,
  ADD COLUMN delivery_note TEXT;

-- CHECK: takeaway tipindeki siparişlerde stage zorunlu, dine_in'de NULL
ALTER TABLE orders ADD CONSTRAINT orders_takeaway_stage_check
  CHECK (
    (order_type = 'takeaway' AND takeaway_stage IS NOT NULL AND planned_payment_type IS NOT NULL)
    OR (order_type <> 'takeaway' AND takeaway_stage IS NULL AND planned_payment_type IS NULL)
  );

-- Takeaway için customer_id zorunlu (delivery için de geçerli, ileride)
ALTER TABLE orders ADD CONSTRAINT orders_takeaway_customer_required
  CHECK (order_type <> 'takeaway' OR customer_id IS NOT NULL);

CREATE INDEX idx_orders_takeaway_open
  ON orders (tenant_id, takeaway_stage, created_at DESC)
  WHERE order_type = 'takeaway' AND status NOT IN ('paid','cancelled','void');
```

**3. Endpoint'ler.**

`POST /orders` (takeaway path bu sprintte aktif; dine_in 400/501 değil — Phase 3'e kadar zod ayrımıyla discriminated union):

```ts
// shared-types/src/orders.ts
const CreateTakeawayOrderInput = z.object({
  type: z.literal('takeaway'),
  customerId: z.string().uuid(),
  items: z.array(z.object({
    productId: z.string().uuid(),
    quantity: z.number().int().min(1).max(99),
    note: z.string().max(200).optional(),
  })).min(1).max(50),
  plannedPaymentType: z.enum(['cash','card']),
  deliveryAddressSnapshot: z.string().max(500).optional(),
  deliveryNote: z.string().max(200).optional(),
  note: z.string().max(500).optional(),
});
```

Validation hataları:
- `customerId` eksik → 400 `customer_required` (UI'de modal tetikler)
- `plannedPaymentType` eksik → 400 `payment_method_required`
- `items.length === 0` → 400 `items_required`
- Multi-tenant: tüm `productId` ve `customerId` aynı tenant doğrulaması (`tenant_id` filter ile JOIN)

Server tarafı (`apps/api/src/routes/orders.ts`):
- Tek transaction:
  1. `products` JOIN → `unit_price_cents`, `product_name`, `category_name` snapshot al (mevcut shared-domain `calculateOrderTotal` ile total hesapla)
  2. `orders` insert (`order_type='takeaway'`, `status='open'`, `takeaway_stage='preparing'`, `customer_id`, `planned_payment_type`, snapshots)
  3. `order_items` batch insert (snapshot kolonları doldur)
  4. `audit.append('order.created', { orderId, type:'takeaway', customerId, totalCents })`
  5. Socket.IO emit `order:created` namespace tenant
- Response: `{ id, orderNo, status:'open', takeawayStage:'preparing', totalCents, items, customer }`

`GET /orders?type=takeaway&status=open` — Masalar sağ paneli için açık paket listesi. Filter: `order_type='takeaway' AND status NOT IN ('paid','cancelled','void')`. Response sırası: `created_at DESC`. Pagination cursor-based (mevcut pattern, limit 100). Customer adı + telefon ek alanlarda (left join).

`PATCH /orders/:id/takeaway-stage` — body `{ stage: 'out_for_delivery'|'delivered' }`:
- Transition validation (yukarıdaki matris)
- `delivered` ise transaction içinde payment + payment_items + status='paid'
- Idempotency: aynı stage tekrar set → 200 no-op (response identical)
- Audit: `order.takeaway_stage_changed { from, to }`, `delivered`'da ek `order.paid { paymentId, type, amountCents }`
- Socket.IO emit `order:status_changed`

`POST /orders/:id/cancel` — sadece `takeaway_stage='preparing'` iken izinli; `out_for_delivery` ve sonrası → 409. `status='cancelled'`, audit `order.cancelled { reason }`. (v3'te paket iptali nadirdi; safety-first: sadece henüz çıkmamış.)

**4. Audit allowedKeys whitelist eklenecekler.**

`order.created`, `order.takeaway_stage_changed`, `order.paid` (existing), `order.cancelled` (existing). Payload sabit shape, PII (telefon/adres) audit'e yazılmaz — sadece `customerId` ve `addressSnapshotHash`.

**5. Customer denormalize.**

`orders.customer_id` FK zaten var. Adres KVKK uyumlu snapshot:
- `delivery_address_snapshot TEXT` — sipariş anındaki adresin **string snapshot**'ı (`customer.addresses[0]` formatlı)
- Müşteri sonradan adres değişirse veya silerse, sipariş satırı korunur
- Snapshot zorunlu **değil** (gel-al paket olabilir); NULL ise UI "Müşteri kendi alacak" gösterir
- Audit'e snapshot **yazılmaz** (yalnız hash); KVKK retention DSAR sırasında order tarafından değil customer tarafından silinmez (yasal saklama)

**6. Frontend (apps/web).**

Yeni route: `/takeaway/new` (tek ekran, full-screen). v3 piksel paritesi hedefi — v3 ekran görüntüsü temel referans, Tailwind class'larıyla **sıfırdan** yazılır (kopya-yapıştır yok).

Komponentler (yeni):
- `apps/web/src/features/takeaway/pages/NewTakeawayPage.tsx` — root layout
- `apps/web/src/features/takeaway/components/ProductCatalog.tsx` — sol panel (arama input + kategori tab + ürün grid card). Mevcut `apps/web/src/features/orders/components/*` (sipariş alma sprint'inden) ortak ise re-use; ayrımı net olmalı (takeaway'a özel davranış: gramaj/varyant minimal).
- `apps/web/src/features/takeaway/components/AdisyonPanel.tsx` — sağ panel (item list + qty − / + / sil + ara toplam + toplam + mor "Kaydet")
- `apps/web/src/features/takeaway/components/CustomerPickerModal.tsx` — müşteri eksikse zorunlu modal (mevcut `customers` arama API'sini reuse: `GET /customers?q=`)
- `apps/web/src/features/takeaway/components/PaymentMethodModal.tsx` — nakit / kredi kartı iki büyük kart + Vazgeç
- `apps/web/src/features/takeaway/components/OpenTakeawayOrdersPanel.tsx` — Masalar sağ paneline mount edilir
- `apps/web/src/features/takeaway/components/TakeawayOrderCard.tsx` — timer (live tick `Math.floor((now-createdAt)/1000)`), status badge, action butonları
- `apps/web/src/features/tables/components/TakeawayQuickButton.tsx` — Masalar üst yeşil "Paket" butonu

State management:
- Sepet (cart): `useReducer` (mevcut sipariş alma sprint'inden pattern); Zustand kullanılmıyor (proje kararı)
- Server state: TanStack Query (`useTakeawayOrders`, `useCreateTakeawayOrder`, `useUpdateTakeawayStage`)
- Socket.IO subscribe: `OpenTakeawayOrdersPanel` mount'ta `order:created` ve `order:status_changed` event'lerinde `queryClient.invalidateQueries(['orders','takeaway','open'])`

i18n: `apps/web/src/i18n/tr.json` `takeaway.*` namespace:
- `takeaway.title`, `takeaway.subtotal`, `takeaway.total`, `takeaway.save`, `takeaway.customerRequired.toast`, `takeaway.customerRequired.modalTitle`, `takeaway.searchCustomer`, `takeaway.newCustomer`, `takeaway.paymentTitle`, `takeaway.paymentSubtitle`, `takeaway.paymentCash`, `takeaway.paymentCard`, `takeaway.cancel`, `takeaway.savedToast`, `takeaway.openOrdersTitle`, `takeaway.stage.preparing` ("HAZIRLANIYOR"), `takeaway.stage.outForDelivery` ("TESLİMATA ÇIKARILDI"), `takeaway.stage.delivered` ("TESLİM EDİLDİ"), `takeaway.action.outForDelivery` ("Teslimata Çıkarıldı"), `takeaway.action.delivered` ("Teslim Edildi")

**7. shared-types ve shared-domain.**

`packages/shared-types/src/orders.ts`:
- `CreateTakeawayOrderInput` zod schema (yukarıda)
- `UpdateTakeawayStageInput` zod schema
- `TakeawayStage` type union

`packages/shared-domain/src/order-totals.ts`:
- Mevcut `calculateOrderTotal(items)` fonksiyonu reuse edilir
- KDV mevcut tax module ile (kategori bazlı; bu sprintte değişiklik yok)

### Alternatifler

- **A: Tek `status` enum'una stage değerleri eklemek (`preparing`,`out_for_delivery`,`delivered`).**
  - Artıları: tek enum.
  - Eksileri: `paid` ve `delivered` aynı anda doğru olamıyor; status semantiği bulanıklaşıyor; salon ile takeaway durum graph'ı karışıyor.
  - Reddedildi: yaşam-döngüsü ile teslimat-fazı ortogonal eksenler — ayrı tutmak daha temiz.

- **B: v3'teki gibi `takeaway_out_at` + `takeaway_delivered_at` timestamp kolonları.**
  - Artıları: v3 paritesi.
  - Eksileri: state implicit (üç farklı NULL kombinasyonu); query karmaşık; tip güvencesi yok.
  - Reddedildi: explicit enum daha sürdürülebilir; timestamp'ler audit'ten elde edilebilir.

- **C: Ödeme ayrı endpoint (`POST /orders/:id/payments`) — order create ödemeden bağımsız.**
  - Artıları: salon flow ile simetri (ADR-014 split payment endpoint'i var).
  - Eksileri: v3 davranışı "delivered olduğunda otomatik payment" — kullanıcı için tek tıkla bitmesi kritik; ayrı endpoint eklenirse UI iki ardışık call yapmak zorunda, hata yönetimi karmaşıklaşır.
  - Reddedildi (kısmen): order CREATE'de payment oluşmaz (planned_payment_type kaydedilir); ama `delivered` PATCH'inde server tarafı atomik insert eder. Mevcut `POST /orders/:id/payments` endpoint'i salon flow'u için açık kalır.

- **D: Salon ve takeaway tek `POST /orders` endpoint'inde discriminated union (zod) yerine ayrı endpoint (`POST /takeaway-orders`).**
  - Artıları: route ayrımı net.
  - Eksileri: gelecekteki delivery / dine_in için aynı pattern üç route'a çıkar.
  - Reddedildi: discriminated union daha sürdürülebilir; OpenAPI/zod'da otomatik validation.

- **E: Modifier/options sipariş anında zorunlu.**
  - Reddedildi: bu sprint kapsam dışı — `note` alanı yeterli MVP'de.

### Sonuçlar

- (+) v3 paritesi davranış olarak sağlanır; piksel paritesi UI ekran görüntüleriyle hedeflendi.
- (+) Atomik teslim+ödeme (tek transaction) — kasiyer tek tıkla bitirir.
- (+) Multi-tenant izolasyon DB CHECK + repo filter ile garantili.
- (+) KVKK: adres snapshot, audit'te PII yok.
- (+) Mevcut payments + audit + Socket.IO altyapısı reuse edildi (ADR-010, ADR-014).
- (−) `orders` tablosuna 4 yeni kolon + 2 CHECK eklendi — paket-spesifik şişme; ileride normalize edilebilir (`takeaway_orders_meta` tablosu) ama bu sprintte gereksiz.
- (−) Salon flow'u henüz hazır değil; aynı `POST /orders` route'unu Phase 3'te genişletmek gerekecek (zod union'u büyür).
- (−) Frontend'de `OpenTakeawayOrdersPanel` Masalar sayfasına entegre olur — mevcut `TablesListPage` layout'una bir yan panel daha eklemek gerekir.

### Out of Scope (v5.1 backlog)

- Modifiers / options / variants seçim akışı (sipariş alma sprint'inde Phase 3)
- İndirim / ikram (comp) takeaway'da
- Adres düzenleme sipariş içinde (snapshot değişmez; yeni sipariş gerekir)
- Print agent integration (fiş + mutfak fişi basımı — ayrı PR)
- Çoklu paket sipariş tek müşteriye batch (basitçe ayrı kayıtlar; UI batch yok)
- Salon (dine_in) akışı — Phase 3
- Delivery (kuryeli, takeaway'dan farklı) — Phase 3+
- Takeaway için hazırlama süresi tahmini (timer dışı)
- Müşteri "telefonda söylediği toplam" / pre-auth tutarsızlık akışı

### Test stratejisi

Backend integration (Vitest + supertest), `apps/api/src/routes/__tests__/orders.takeaway.test.ts`:
1. POST happy path → 201, audit row, socket emit
2. POST `customerId` eksik → 400 `customer_required`
3. POST `plannedPaymentType` eksik → 400 `payment_method_required`
4. POST farklı tenant'ın `productId`'si → 404 (tenant isolation)
5. PATCH stage `preparing→out_for_delivery` → 200
6. PATCH stage `preparing→delivered` (skip out_for_delivery) → 200, payment + payment_items + status='paid' transaction'da
7. PATCH stage `delivered→preparing` → 409 `state_transition_invalid`
8. PATCH stage idempotent (aynı stage tekrar) → 200 no-op
9. POST cancel `out_for_delivery` aşamasında → 409
10. GET takeaway open list → tenant filter + status filter doğru

Frontend (Vitest + RTL):
- Cart reducer (add, remove, qty change, clear)
- CustomerPickerModal "müşteri seçilmeden Kaydet" → toast + modal aç
- PaymentMethodModal flow → useCreateTakeawayOrder.mutate

E2E (Playwright, sonraki sprint): tam akış Masalar → Paket → ürün ekle → müşteri seç → ödeme → Masalar dönüş.

### Implementer teslim listesi (file-level)

**Backend:**
- `packages/db/migrations/028_orders_takeaway_stage.sql` (yeni)
- `packages/db/src/generated.ts` (regen)
- `packages/db/src/repositories/orders.ts` (createTakeaway, updateStage, listOpenTakeaway methodları)
- `packages/shared-types/src/orders.ts` (CreateTakeawayOrderInput, UpdateTakeawayStageInput, TakeawayStage)
- `apps/api/src/routes/orders.ts` (POST takeaway path, PATCH /:id/takeaway-stage, GET filter, POST /:id/cancel guard)
- `apps/api/src/services/audit.ts` allowedKeys whitelist ekleme
- `apps/api/src/realtime/orders.ts` socket emit (varsa pattern reuse)
- `apps/api/src/routes/__tests__/orders.takeaway.test.ts`

**Frontend:**
- `apps/web/src/features/takeaway/pages/NewTakeawayPage.tsx`
- `apps/web/src/features/takeaway/components/{ProductCatalog,AdisyonPanel,CustomerPickerModal,PaymentMethodModal,OpenTakeawayOrdersPanel,TakeawayOrderCard}.tsx`
- `apps/web/src/features/takeaway/hooks/{useTakeawayCart,useCreateTakeawayOrder,useUpdateTakeawayStage,useOpenTakeawayOrders}.ts`
- `apps/web/src/features/tables/components/TakeawayQuickButton.tsx`
- `apps/web/src/features/tables/pages/TablesListPage.tsx` (yan panel mount)
- `apps/web/src/i18n/tr.json` `takeaway.*` keys
- `apps/web/src/router.tsx` `/takeaway/new` route
- Vitest spec'leri reducer + modal için

### Amendment 1 (2026-09-07, Session 121) — Kod düzeltmesi: `preparing→delivered` (kuryesiz direkt teslim) yeniden etkinleştirildi

**Yeni karar YOK — kabul edilen §1 geçiş matrisini kod'a geri hizalar.** §1 (yukarıda,
matris) ve "Test stratejisi" #6, `preparing → delivered`'ı (kuryesiz direkt teslim →
`status='paid'` + payment insert) **geçerli** olarak tanımlıyordu. Davranışsal denetimde
(Session 120, Akış Kusuru **F5**) bulundu ki implementasyon bundan **sapmıştı**:

- `apps/api/src/routes/orders.ts` `validFrom` tablosu `delivered`'ı yalnız
  `out_for_delivery`'den kabul ediyordu → `preparing→delivered` **409 INVALID_TRANSITION**.
- `orders.takeaway.test.ts` test 11 bu **yanlış** davranışı (409) doğruluyordu.
- Web `TakeawayOrderCard` "Teslim Edildi" butonu `preparing`'de **disabled** idi → operatör
  için çalışan direkt-teslim yolu hiç yoktu.

**Ürün sahibi teyidi (2026-09-07):** kuryesiz direkt teslim gerçek bir operasyon (müşteri
tezgahtan alır / kuryeye hiç girmeden teslim) → **korunur.**

**Düzeltme:** (a) API `validFrom.delivered = ['out_for_delivery','preparing']`; repo
`updateTakeawayStage` `delivered` yan etkisi (status=paid + payment) kaynak stage'den zaten
bağımsızdı, değişmedi. (b) Web `canMarkDelivered` `preparing`'de de aktif; "İşleniyor"
etiketi uçuştaki mutasyonun hedef aşamasına göre ayrıştı (iki buton `preparing`'de aynı anda
aktif). (c) Test 11 → direkt-teslim başarısı (200 + status=paid + payment); gerçek geçersiz
geçiş için test 11b (`out_for_delivery→out_for_delivery` → 409). Migration/şema/RBAC değişmez.
Mobil kapsam dışı (paket-stage ilerletme yalnız web'de). Ders: [[feedback_parallel_claude_session_conflict]] (kod-ADR drift).

### Amendment 2 (2026-09-13, Session 124) — Kuryesiz direkt teslim (Amd1) GERİ ALINDI: sıralı akış zorunlu

**Ürün sahibi kararı (2026-09-13):** Amendment 1'de yeniden etkinleştirilen `preparing→delivered` (kuryesiz direkt teslim) kısayolu **kaldırıldı.** Artık **sıralı akış zorunlu:** `preparing → out_for_delivery → delivered`. `preparing`'den doğrudan `delivered` **409 INVALID_TRANSITION** döner.

**Bağlam:** `preparing`'de "Teslim Edildi" butonunun (Amd1 ile) sürekli aktif olması, iki ileri-butonun aynı anda basılabilmesi + stale-view yarışıyla birleşince kasada karışıklık yarattı. **Prod bulgusu (2026-09-12):** takeaway-stage'de 2× 409 INVALID_TRANSITION (16:18 + 16:29); nginx logu 36×200 + 2×409, **hiç 5xx yok**; her iki sipariş de `delivered+paid` tamamlanmış → **iyi huylu yarış** (veri kaybı yok). Ürün sahibi bu ekranda tek, net ileri-yön istedi.

**Kararın sonucu (kabul edildi):** kuryesiz/gel-al siparişte bile önce "Teslimata çıkar" gerekir. Amd1'in F5 gerekçesi (kuryesiz operasyon) ürün-sahibi tarafından bu tekilleştirme lehine feda edildi.

**Düzeltme:** (a) API `validFrom.delivered = ['out_for_delivery']` (`preparing` çıkarıldı). (b) Web `canMarkDelivered = isOut && !isBusy` (`preparing`'de "Teslim edildi" görünmez). (c) Test 11 → `preparing→delivered` artık **409 INVALID_TRANSITION** + yan etki yok (stage=preparing, ödeme yok, audit yazılmadı) doğrular; test 9/10/11b değişmez. `delivered` yan etkisi (status=paid + payment, `out_for_delivery`'den) dokunulmadı. Migration/şema/RBAC değişmez. Mobil kapsam dışı.

**Ayrıca — iyi huylu 409 UX'i (aynı PR):** stale-view yarışında kasa artık korkutucu "Aşama güncellenemedi" yerine bilgi toast'ı (`takeaway.info.alreadyUpdated` = "Bu sipariş zaten güncellenmiş.") görür + mutation `onError` listeyi tazeler (kart doğru aşamaya oturur). Eksik `error.INVALID_TRANSITION` çevirisi de eklendi (diğer ekranlar için genel fallback). Server kontratı değişmez. Ders: [[feedback_diagnose_before_fixing_infra]] (prod log+DB ile korelasyon kanıtlandı, körlemesine düzeltme yok).

### Amendment 3 (2026-10-12, Session 142) — ❌ **GERİ ALINDI (SUPERSEDED)** — Paket kartı dokunma hedefleri 52 px'e çıkarıldı, **ürün sahibi canlıda görüp REDDETTİ**

> # ❌ DURUM: UYGULANDI → PROD'A İNDİ → **GERİ ALINDI** (2026-10-12, aynı gün)
>
> **Ürün sahibi kararı:** *"butonların büyüklüğünü ve görünümünü hiç beğenmedim, eski haline geri dönelim."* Kart `TakeawayOrderCard.tsx`, #709 (toast kaldırma) sonrası hâline döndürüldü; **#717 ve #719'un TÜM boyut değişiklikleri geri alındı**: aşama butonları 30 px / `fontSize: 11`, üç-nokta 32×32, ikon 17, başlık sağ padding 48, menü `top: 38`, menüdeki 8 px boşluk kalktı. Yani **v3 btnBase paritesi geri geldi**.
>
> **Bu amendment SİLİNMEDİ çünkü asıl değeri ölçümlerinde.** Aşağıdaki sayılar geçerli ve biri aynı şeyi yeniden denemek isterse başlangıç noktasıdır. ⚠️ **Ama önce şunu bil: bu yol bir kez denendi ve ÜRÜN SAHİBİ GÖRSEL OLARAK REDDETTİ.** Checklist uyumu tek başına yeterli gerekçe değildi; kartın görünümü ürün sahibinin kabul etmediği bir hâle geldi. Tekrar denenecekse **görünüm** sorunu çözülmeden boyuta dokunulmasın (ör. butonları büyütmek yerine kartın bütün tipografi/boşluk dengesini birlikte ele alan bir revizyon).
>
> 🔑 **Kalıcı ders:** dokunma hedefi ölçüsü doğru hesaplanmış olsa bile (aşağıda hepsi ölçüldü, hiçbiri tahmin değil) **görsel kabul ürün sahibinin kararıdır** ve ölçümle ikna edilmez. Görsel değişikliklerde ölçümden önce/ölçümle birlikte **gerçek çıktı gösterilmeli** — ve "checklist diyor" argümanı görünümü kurtarmaz. [[feedback_visual_decisions_render_real_output]]
>
> ### ❗ Bu amendment'ın GEREKÇESİ de yanlıştı — kayıtlı bir istisnayla çelişiyordu (S142 sonrası tespit)
>
> Amendment'ın dayanağı *"v3 masaüstü-FARE uygulamasıydı; v5 aynı ekranı **dokunmatik kiosk**ta kullanıyor, checklist eşikleri parmak için konmuş"* idi. **Bu yanlış.** `docs/hci/exceptions.md` **madde 2** (kaynak: **ADR-026 Amendment 4 K8**, 2026-07-18, S99 + `hci-reviewer` PR #394) zaten şunu kayda geçirmiş:
>
> > **Sapma:** `apps/web` buton konvansiyonu **44px** (`h-11`). **Gerekçe:** 52pt eşiği **parmak-öncelikli mobil** (garson terminali) için tanımlıdır. Web = dükkan-PC'de **FARE-ÖNCELİKLİ** kasa/kiosk (ADR-031 K1); imleç isabeti parmaktan hassas, 44px WCAG 2.5.5 (AAA) üstünde. **Gözden geçirme koşulu:** kasa **dokunmatik-ekranlı** donanıma taşınırsa 52pt'e yükseltilir.
>
> Yani 52 hedefi bu yüzey için **zaten geçerli değildi** ve ürün sahibinin görsel reddi **kayıtlı mimari kararla tutarlıdır** — 52 px bu uygulamanın web yüzeyinde fazla iri. Kod tabanı da bunu doğruluyor: `h-11`/`min-h-[44px]` **51 yerde**, `h-10`/`min-h-[40px]` **44 yerde**, `min-h-[52px]` **yalnız 1 yerde**.
>
> **Süreç hatası:** ne ben ne de iki `hci-reviewer` koşumu `exceptions.md`'yi okumadı — oysa dosyanın başlığı *"`hci-reviewer` bu dosyayı istisna-kaynağı olarak okur; burada kayıtlı bir sapma yeni PR'larda blocker sayılmaz"* diyor. **UI eşiği tartışmasına girmeden önce `docs/hci/exceptions.md` okunmalı.**
>
> 📌 **Geriye kalan GERÇEK boşluk (yeni, daha küçük):** paket kartının aşama butonları **30 px** ve üç-nokta **32×32** — bunlar 52'nin değil **44'ün de altında**, yani web konvansiyonunun kendisine aykırı. Bir gün ele alınırsa hedef **44** olmalı (52 değil): kart ~14 px uzar (ölçüldü), uygulamanın geri kalanıyla **tutarlı** hale gelir ve "fazla iri" itirazını doğurmaz. ⚠️ Ama bu da **ürün sahibi onayı** ister ve **görünüm önce gösterilir** — bu amendment'ın asıl dersi budur.
>
> **Checklist durumu bu yüzden AÇIK kaldı:** `docs/hci/pos-checklist.md` §Fitts (52×52) ve §Okunabilirlik (min 14pt) bu kart için **karşılanmıyor** ve bilinçli olarak öyle bırakıldı. İstisna kaydı gerekiyorsa `docs/hci/exceptions.md`'ye ürün-sahibi gerekçesiyle yazılmalı.

---

**Aşağıdaki özgün amendment metni, ölçüm kaydı olarak korunur (karar kısmı artık geçersiz):**

**Bağlam.** S141'de `hci-reviewer`, paket kartındaki Fitts ihlallerini ölçtü (`docs/hci/pos-checklist.md` §Fitts: **minimum 52×52 pt**, Apple HIG 44 + 8):

| Öğe | Ölçülen | Durum |
|---|---|---|
| üç-nokta menü düğmesi | 32×32 | **S141'de 52×52 yapıldı** (#717) |
| aşama butonları (`btnBase`) | **30 px** yükseklik (`padding '8px 10px'`, `fontSize 11`, `minHeight` YOK) | bu amendment |
| menü satırları (`menuItemStyle`) | ~35 px (`padding '9px 10px'`, `fontSize 13`) | bu amendment |

#717 sonrası kartta **52 px ikincil kontrol** (menü) ile **30 px birincil eylemler** yan yana kaldı → `hci-reviewer` bunu **"ters hiyerarşi"** olarak onayladı ve kabulü bu takip kaydına bağladı.

**v3 paritesi — kırıldığı açıkça kayda geçer.** `btnBase` yorumu *"v3 btnBase paritesi (TablesScreen.jsx L510-518)"* diyor ve teyit edildi: `D:\dev\restoran-pos-v3\client\src\components\tables\TablesScreen.jsx:510-518` **birebir aynı** değerleri taşıyor (`padding: '8px 10px'`, `borderRadius: 8`, `fontSize: 11`, `fontWeight: 700`, `flex: 1`). Restoran yıllardır v3'ü bu butonlarla kullandı. CLAUDE.md "v3 muadilinden başla + revamp" kuralı gereği bu **sapma** sayılır ve gerekçesi budur: v3 bir **masaüstü-fare** uygulamasıydı; v5 aynı ekranı **dokunmatik kiosk**ta kullanıyor ve checklist'in eşiği fare için değil parmak için konmuştur.

**🔑 KARAR İLKESİ (ürün sahibi yönlendirmesi, 2026-10-12 — çoklu şube ileriye dönük):**
> **Dokunma hedefi ERGONOMİK SABİTTİR, ekran boyutunun fonksiyonu DEĞİLDİR.** Parmak genişliği 1024×768'de de 1920×1080'de de aynıdır. Hedefi küçük ekranda küçültmek Fitts'i tersine çevirir — üstelik küçük ekranlı cihazın dokunmatik olma olasılığı daha yüksektir. Bu yüzden **52 px koşulsuzdur**; ekrana göre değişen şey **yoğunluk**tur ve onu **kaydırma emer**, hedef küçültmek değil. Responsive buton boyutu (kısa ekranda 44, uzunda 52) **REDDEDİLDİ**.

**Yoğunluk bedeli — ölçüldü (kararın DAYANAĞI değil, bugünkü bedelin KANITI).** Panel `TablesListPage.tsx` içinde **340 px sabit** `aside` (`padding 16` → kart genişliği **308 px**), kartlar `flex flex-col gap-2` (8 px) ile alt alta. Tarayıcıda ölçülen (literal CSS replikası):

| | aşama butonu | kart | kart adımı (+8 gap) |
|---|---|---|---|
| bugün | 30 | 228 | 236 |
| 44 | 44 | 242 | 250 |
| **52 (seçilen)** | **52** | **250** | **258** |

Mevcut şubenin ekranı **1024×768** (ürün sahibi teyidi). Panel yüksekliği ≈ 768 − başlık − `aside` padding 32 − başlık metni − gap ≈ **~632 px** → **bugün 2, 44'te 2, 52'de 2 kart**. 3 karta çıkmak bugünkü adımla ≥708 px panel gerektirir (sıfır başlık yüksekliği = imkânsız). **Yani bu şubede bedel SIFIR.** Diğer bantlarda bedel en kötü **1 kart**; ilkeye göre bu kabul edilir, hedef küçültülmez.

**🚧 İlkenin TABANI (`hci-reviewer` eklemesi, S142) — çoklu şube tetikleyici koşulu.** "Yoğunluğu kaydırma emer" sınırsız değildir: **panelde sığan kart sayısı 1'e düşerse** kaydırma tek başına yeterli çözüm **sayılmaz** — kasiyer o noktada kuyruğu hiç göremez, tek kart penceresinden kaydırmak zorunda kalır. Eşik: `panel yüksekliği < 2 × 258 px + başlık payı` (**yaklaşık 550 px altı**). Bu banda düşen bir şubede çözüm **hedefi küçültmek DEĞİL**, yoğunluğu **kartın kendi içeriğinden** çıkarmaktır (ör. ikincil satırların — zamanlayıcı rozeti, tutar punto — sıkıştırıldığı bir kompakt kart varyantı). Yeni bir şube açılırken panel yüksekliği ölçülüp bu eşiğe karşı kontrol edilsin.

**Uygulama.** `btnBase` → `minHeight: 52` + `fontSize` 11→**14** (checklist min 14pt **tam** karşılanır); `menuItemStyle` → `minHeight: 52`; menü kapsayıcısına **`gap: 8`** (checklist §Dokunma hedefi "aralarında min 8 pt" — satırlar 52'ye çıkınca iki büyük hedef bitişik kalmıştı ve biri **yıkıcı** olan "İptal"di). `flex: 1` genişliği hallediyor; sorun yalnız dikey eksen ve fonttu. Migration/şema/API/i18n **değişmez**; yalnız `apps/web` stil değerleri. Mobil kapsam dışı (kart web-only).

**❌ Menü satır fontu 13'te BIRAKILDI — ölçülerek reddedildi.** Checklist min 14 istiyor ama menü `width: 148` ve satırda ikon (15) + `gap` (8) + padding (20) var → metne kalan **93 px**. Canlı sayfada gerçek fontla ölçüm: en uzun etiket **"İptal ediliyor…"** 13 px'te **92 px** (yani bugün **1 px pay** ile kılpayı sığıyor), **14 px'te 99 px → TAŞAR**. Dolayısıyla font artışı tek başına imkânsız; **menünün genişlemesi** gerekir (148 → ~160; kart 308 px olduğu için yer var). Bu ayrı bir karar, bu amendment'ın kapsamı değil. ⚠️ Bugünkü 1 px tolerans kayda geçer: menü genişliği veya font metriği azıcık değişirse o etiket **bugün bile** kırpılır.

**⚠️ ÇOKLU ŞUBE İÇİN AYRI RİSK (bu amendment'ın kapsamı değil, kayda geçer):** paket paneli `hidden shrink-0 lg:flex` ile sarılı ve `tailwind.config` `screens`'i **override etmiyor** → `lg` = **1024 px**. Mevcut şubenin ekranı **tam 1024**, yani panel **eşiğin üzerinde kılpayı duruyor**: sayfa seviyesinde bir dikey kaydırma çubuğu viewport'u ~1009'a düşürürse **paket paneli tamamen kaybolur** (hata yok, sessizce yok olur). Daha dar ekranlı bir şube paneli hiç görmez. Çözüm adayı: eşiği `md` (768) yapmak — 1024 genişlikte sidebar 340 + tahta 684 ile zaten çalışıyor. **Ayrı iş.**

**Kapılar:** `hci-reviewer` (yoğunluk + hiyerarşi) · `i18n-key-checker` (`apps/web` dokunuluyor) · `turkish-ux-reviewer` (yeni metin yok, font değişikliği okunurluğu etkilediği için bilgilendirme). Ders: [[feedback_v3_screenshots_reference]] (v3'ten sapma gerekçelendirilir, sessizce yapılmaz).

### Amendment 4 (2026-12-15) — Paket siparişin ödemesi YALNIZ teslimde alınır: genel ödeme/kapatma yolları paket siparişi reddeder (denetim N-10 / F2-10)

- **Durum**: **Accepted** (2026-12-15 — ürün sahibi kararı *"Ödeme yalnız teslimde alınsın"*; teknik ayrıntı onaylandı: "Onaylıyorum")
- **İlişki**: bu ADR §1 (`paid` ← yalnız `delivered` geçişi) · **ADR-014** (genel ödeme akışı; Amd3 "kapanış kuralı tek") · **ADR-033 K5** (paket ödemesi geri alınamaz — `PAYMENT_VOID_TAKEAWAY_UNSUPPORTED`) · **ADR-039 Amd4 K5** (mobil paket kipinde ödeme menüsü zaten yok) · **ADR-003** (ön ödeme v5.1).
- **Neden bu ADR'de (ADR-014'te değil):** kusur ödeme mekaniğinde değil, **paket yaşam döngüsünde**: §1 "`paid` yalnız teslimde" der; genel ödeme yolları bu değişmezi delip siparişi `takeaway_stage` ilerlemeden `paid` yapıyor. Kuralın sahibi bu ADR; ADR-014 yalnız ihlal edilen yoldur.
- **Kapsam kilidi (ADR-046 kapısı):** v3'te var (paket teslimde tahsilat) · K3 kalemi değil · "Hedef değil" listesinde değil · PUSULA sırası gerekmez — mevcut kapsam içinde hata düzeltmesi. **Ön ödeme (teslimden önce tahsilat) v5.1'de kalır; bu amendment onu açmaz.**
- **Migration**: YOK.

**Bağlam (kodda tespit):** web paket düzenleme ekranı (`OrderScreenPage.tsx`, ~1025–1051) kalemler kayıtlıyken **Ödeme / Hızlı Öde** gösterir; dine_in/paket ayrımı yok. `payments.ts` `createTx` (`closeOrder=true` dalı, ~488–497) ve `orders.ts` `payOrderTx` (~1384–1389, `PATCH status=paid`) siparişi `status='paid'` yapar, `takeaway_stage`'e dokunmaz. Açık paket listesi (`orders.ts` ~1667), KDS (`apps/api/src/routes/kds.ts` ~108) ve aşama geçişi (`updateTakeawayStage` ~1701–1713) `status='open'` ister → sipariş listeden ve mutfaktan **kaybolur**, bir daha "Teslim edildi"ye ulaşamaz. Paket ödemesi geri alınamadığı için (ADR-033 K5) kasiyer hatayı da düzeltemez.

**K1 — Sunucu kuralı: paket siparişte genel ödeme yolu YOK.** Tek tahsilat noktası `updateTakeawayStage(→delivered)`'dir (kendi `payments` satırını yazar, bu kurala tabi değildir). Şunlar `order_type='takeaway'` ise **sipariş durumundan bağımsız** reddedilir:
- `paymentsRepo.createTx` — **her operasyon** (`pay`, `pay_and_close`, kalem bazlı / ayrı ayrı). Kontrol, sipariş satırı `FOR UPDATE` kilitlendikten hemen sonra, mevcut durum kontrolünün yanında (`select`'e `order_type` eklenir).
- `ordersRepo.payOrderTx` (`PATCH /orders/:id status=paid`, "Masayı Kapat").

**K2 — Kısmi ödeme de reddedilir.** Gerekçe: (a) ürün kuralı "ödeme yalnız teslimde" — kısmi ödeme de teslimden önce tahsilattır; (b) paket ödemesi geri alınamaz (ADR-033 K5), yanlış alınan kısmi ödeme düzeltilemez; (c) ADR-014'ün ayrı-ayrı/kalem bazlı akışları masa (dine_in) senaryosu için tasarlandı. `updateTakeawayStage`'deki "teslimden önce alınmış ödemeleri düş" mantığı (2026-11-26) **silinmez** — canlıda kalmış olası eski kısmi ödemeler için savunma olarak kalır.

**K3 — Hata kodu: `TAKEAWAY_PAYMENT_AT_DELIVERY_ONLY` (409, yeni).** Mevcut kodlardan hiçbiri anlamı taşımıyor (`ORDER_INVARIANT_VIOLATED` genel ve kasiyere yol göstermez; `PAYMENT_VOID_TAKEAWAY_UNSUPPORTED` void'e özel). `RepositoryError('check', 'TAKEAWAY_PAYMENT_AT_DELIVERY_ONLY')`; ADR-014 Amd3 K4 dersi gereği iki route'ta (`payments`, `orders` PATCH) **özel eşlenir** (yoksa `check` dalı `ORDER_INVARIANT_VIOLATED`'a düzleştirir). `apps/api/src/errors.ts` → `message_key: 'error.payment.takeawayAtDeliveryOnly'`; web ve mobil `tr.json` `error.TAKEAWAY_PAYMENT_AT_DELIVERY_ONLY` = *"Paket siparişin ödemesi teslimde alınır. Siparişi teslim edildi olarak işaretleyin."* (metin `turkish-ux-reviewer` onayına tabi; hata kodu listesi/enum'u varsa shared-types ve `errors.test.ts` kaynak taraması da güncellenir).

**K4 — Web: paket siparişte Ödeme / Hızlı Öde gösterilmez.** `OrderScreenPage` `actionsSlot`: `isTakeaway` iken kayıtlı-ve-temiz durumda iki düğme yerine tek satır bilgi metni (`order.adisyon.takeawayPaysOnDelivery` = *"Ödeme teslimde alınır."*) — kullanıcı düğmenin neden olmadığını görür. Kaydet (kirli durum) aynen kalır. Görünüm `hci-reviewer` + `turkish-ux-reviewer` onayına tabi. **Mobil:** paket kipinde ödeme menüsü zaten render edilmiyor (ADR-039 Amd4 K5, `OrderScreen.tsx` ~676–679) → UI değişikliği yok; sunucu kuralı her istemciyi korur.

**K5 — Canlı veri:** yayından önce salt-okur sayım: `order_type='takeaway' AND status='paid' AND takeaway_stage IS DISTINCT FROM 'delivered'`. Sonuç ürün sahibine raporlanır; **veri düzeltmesi bu amendment'ta yok**, gerekirse ayrı onayla.

**Reddedilen alternatifler:** (a) ödeme yollarında paket siparişi otomatik `delivered`'a çekmek — aşamayı atlatır (Amd2 "sıralı akış zorunlu" kararını deler) ve kurye dönmeden "teslim edildi" yazar; (b) yalnız UI'da gizlemek — eski web sekmesi/istemci veya doğrudan API çağrısı kusuru yeniden üretir; (c) ön ödeme desteği — v5.1, kapsam dışı (ADR-046 kapısı).

**Gerekli testler (fix'siz KIRMIZI; `pos_test`):** (1) açık paket siparişe `POST /payments operation=pay_and_close` → 409 `TAKEAWAY_PAYMENT_AT_DELIVERY_ONLY`, sipariş `open`, aşama değişmedi, `payments` satırı yok; (2) aynı, `operation=pay` (kısmi) → 409, satır yok; (3) `PATCH /orders/:id status=paid` paket → 409, sipariş `open`; (4) red sonrası sipariş açık paket listesinde ve KDS'de görünür, `preparing→out_for_delivery→delivered` başarıyla tamamlanır, teslimde tek ödeme satırı = `total_cents`; (5) dine_in regresyonu: Hızlı Öde / Ödeme / Masayı Kapat aynen çalışır; (6) teslimden önce eski kısmi ödemesi olan sipariş (fixture ile doğrudan DB'ye) → teslimde yalnız kalan tahsil edilir (2026-11-26 savunması korunur); (7) web bileşen testi: paket düzenlemede Ödeme/Hızlı Öde düğmeleri yok, bilgi satırı var; dine_in'de düğmeler var; (8) hata kodu `error.<KOD>` çevirisi web + mobil `tr.json`'da mevcut (i18n kapısı).

**Geri alma:** migration yok → PR revert + API yeniden yükleme + web build. Revert, kusurlu eski davranışı geri getirir (paket erken kapanabilir) ama veri kaybı yaratmaz.

**Sonuçlar:** (+) Paket sipariş teslim edilmeden kapanamaz; listeden/mutfaktan kaybolma biter; tahsilat tek noktada. (−) Kasiyer teslimden önce para alamaz (bilinçli ürün kuralı; ön ödeme v5.1). (−) Yeni hata kodu dört yere işlenir (errors.ts, iki route eşlemesi, web+mobil tr.json). **Kapılar:** `security-reviewer` (ödeme) · `qa-engineer` · `hci-reviewer` + `turkish-ux-reviewer` (web düğme/metin) · `db-migration-guard` gerekmez.

### Amendment 5 (2026-12-27, ADR-067 PR-4a) — platform siparişi de pakettir, iki kuralı farklıdır

ADR-067'nin ürün sahibi kabulüyle (27 Aralık) gelir; restoranın kendi paketlerinde **hiçbir şey değişmez**.

1. **Müşteri zorunluluğu:** platform siparişinde müşteri kaydı açılmaz; paketin ya müşterisi ya `platform_order_id`'si vardır.
2. **Yoldaki paket:** kural "yoldaki paket iptal edilemez" olarak kalır. Tek istisna, **platformun iptal ettiği** siparişi yöneticinin kapatmasıdır: paket ödeme yazılmadan `cancelled` olur. Platform siparişi iptal edilmemişse bu geçiş veritabanı katmanında reddedilir (`cancelPlatformBillTx`).
3. **Teslim ödemesi:** platform siparişinde ödeme satırları `platform_orders`'tan kurulur (kapıda alınan + platform alacağı). "Ödeme türü boşsa nakit" kuralı yalnız restoranın kendi paketinde geçerlidir.
4. **Kilit:** platform siparişinin kalemi, indirimi, müşterisi değiştirilemez, buradan iptal edilemez (409 `PLATFORM_ORDER_LOCKED`).
