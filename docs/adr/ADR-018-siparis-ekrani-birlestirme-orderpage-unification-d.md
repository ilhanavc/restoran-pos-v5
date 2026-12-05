## ADR-018 — Sipariş Ekranı Birleştirme (OrderPage Unification, dine_in + takeaway)

- **Durum**: Accepted
- **Tarih**: 2026-05-04
- **İlgili**: ADR-013 (Phase 2 dine_in OrderScreen), ADR-017 (Takeaway flow)

### Bağlam

v5'te sipariş alma iki ayrı sayfaya bölünmüş durumda:

- `apps/web/src/features/orders/OrderScreenPage.tsx` (455 satır) — dine_in tam özellikli (persisted+pending kalemler, AdisyonPanel, edit/void/save/payment), ADR-013 kapsamı.
- `apps/web/src/features/orders/TakeawayOrderPage.tsx` (303 satır) — takeaway basit (müşteri picker + ödeme modal + status state machine), ADR-017 kapsamı.

İki sayfa arasında kategori tab + arama + ürün grid + sepet (qty +/−, sil, subtotal/total, save) görsel ve davranış olarak büyük oranda aynı; sadece çevresel akış farklı (masa header vs müşteri picker, persisted order load vs yok, edit/void modal vs payment method modal).

v3 referansı: `D:\dev\restoran-pos-v3\client\src\components\orders\OrderScreen.jsx` (1758 satır) **tek dosya, tek bileşen** olarak `orderType` prop'uyla iki akışı yönetir. 24 yerde `orderType === 'takeaway'` / `=== 'dine_in'` branching mevcut (ör. L129 existing order delivery_address load, L140-155 customer effect, L259 customer required guard, L287 planned payment field, L331/L367 cancel-redirect, L435 takeaway arama gate, L474/L486/L508 save akışı). v3 davranışı kullanıcı tarafından "tek ekran" olarak biliniyor; v5'te iki sayfa olması kullanıcı zihnindeki modeli bozuyor ve bakım borcu yaratıyor (iki sepet hook'u, iki ürün grid'i, iki kategori tab'ı).

Kapsam kilidi: ADR-013 dine_in özellikleri **regresyonsuz korunur**, ADR-017 takeaway akışı **birebir aynı**, kullanıcıya görünen davranış değişmez. Yalnız iç organizasyon değişir.

### Karar

**1. Tek orchestration page + paylaşılan alt-component'ler.**

Yeni `apps/web/src/features/orders/OrderPage.tsx` tek orchestrator olarak yazılır. URL query parametresi `orderType`'ı belirler:

- `/orders/new?type=takeaway` → `orderType = 'takeaway'`
- `/orders/new?tableId=<uuid>` → `orderType = 'dine_in'`
- Geriye dönük: `/tables/:tableId/order` → 301 redirect to `/orders/new?tableId=:tableId` (route alias, eski linkler kırılmaz).

OrderPage state ownership:
- Sepet state (items, qty, notes) — OrderPage local; shared CartPanel'a prop drill.
- Müşteri state — OrderPage local, sadece `orderType==='takeaway'` iken anlamlı; dine_in'de daima null.
- Persisted order load (open order fetch + pending items merge) — OrderPage `useEffect`, sadece `orderType==='dine_in' && tableId` iken tetiklenir.
- Modal state'leri (CustomerPickerModal, PaymentMethodModal, EditItemModal, VoidModal) — OrderPage local; `orderType`-conditional render.

**2. Yeni dosya yapısı.**

```
apps/web/src/features/orders/
├── OrderPage.tsx                        (yeni, orchestrator)
├── api.ts                               (mevcut, genişletilir — dine_in + takeaway endpoints)
├── useOrderCart.ts                      (yeni, useTakeawayCart genişletilmiş orderType-aware)
├── components/
│   ├── shared/
│   │   ├── ProductCatalogSection.tsx    (kategori tab + arama + ürün grid)
│   │   ├── CartPanel.tsx                (TakeawayCartPanel + dine_in AdisyonPanel birleşim)
│   │   └── OrderScreenHeader.tsx        (back arrow + title + customer/table info conditional)
│   ├── takeaway/
│   │   ├── CustomerPickerModal.tsx      (mevcut, taşınır)
│   │   └── PaymentMethodModal.tsx       (mevcut, taşınır)
│   ├── dine-in/
│   │   ├── EditItemModal.tsx            (OrderScreenPage'den çıkarılır)
│   │   └── VoidModal.tsx                (mevcut varsa taşınır)
│   └── panels/
│       ├── OpenTakeawayOrdersPanel.tsx  (mevcut, taşınır)
│       └── TakeawayOrderCard.tsx        (mevcut, taşınır)
└── (eski OrderScreenPage.tsx + TakeawayOrderPage.tsx silinir)
```

**3. Shared CartPanel kontratı.**

CartPanel orderType-agnostic olur; davranış prop'lar üzerinden enjekte edilir:

```ts
interface CartPanelProps {
  items: CartItem[];                          // pending items
  persistedItems?: PersistedOrderItem[];      // sadece dine_in
  onQtyChange(itemId: string, qty: number): void;
  onRemove(itemId: string): void;
  onEditPersisted?(item: PersistedOrderItem): void;  // dine_in only
  onVoidPersisted?(item: PersistedOrderItem): void;  // dine_in only
  onSave(): void;
  saveLabel: string;                          // 'Mutfağa Gönder' | 'Kaydet'
  totals: { subtotalCents: number; totalCents: number };
}
```

dine_in'de `persistedItems` + `onEditPersisted/onVoidPersisted` dolu; takeaway'de `undefined`. CartPanel internal'da conditional render yapar (persistedItems varsa "Adisyon" başlığı + edit/void aksiyonları, yoksa düz sepet).

**4. ProductCatalogSection kontratı.**

Tamamen orderType-agnostic; aynı arama + kategori + grid davranışı. Tek fark: takeaway'de v3'teki `q.length < 2` arama gate (L435) **MVP'de uygulanmaz** — dine_in ile birebir aynı UX, MVP sadelik için. Bu davranış sapması kullanıcı görünür değil (her iki akışta tüm kategori grid mevcut).

**5. Geriye dönük uyumluluk + regresyon kontrolü.**

- ADR-013 tanımlı dine_in özellikleri **KORUNUR**: persisted+pending kalemler, AdisyonPanel görsel hiyerarşisi, save+payment butonları, edit/void modalları, kategori tab davranışı, masa header.
- ADR-017 takeaway akışı **AYNEN**: müşteri picker zorunlu, ödeme tipi modal, status state machine (preparing→out_for_delivery→delivered).
- Kullanıcıya görünen davranış birebir aynı; sadece dosya organizasyonu değişir.
- Smoke test (manuel): dine_in masaya sipariş gönderme + takeaway müşteri+ödeme akışı, her ikisi de Phase 2/Phase 1 işlevini sürdürmeli.

### Alternatifler

**A) Kozmetik rename only** — iki dosyayı `OrderPageDineIn.tsx` ve `OrderPageTakeaway.tsx` olarak yeniden adlandırmak.
- (−) Gerçek unification yok, kod duplikasyonu sürer (kategori tab, ürün grid, sepet hook'u iki kere).
- (−) Kullanıcının zihinsel modeli (tek ekran) ile kod modeli (iki ekran) ayrışmaya devam eder.
- **Reddedildi.**

**B) Tek dosya 1700+ satır v3 paritesi** — v3'teki gibi tek `OrderPage.tsx` içinde tüm state + tüm branching.
- (−) Bakım borcu: 24 conditional branch tek bileşende, test edilmesi zor.
- (−) v5 zaten React 18 + hooks; v3 class component biçimi bizim için anti-pattern.
- (−) HCI checklist gate (component < 300 satır hedefi) ihlal edilir.
- **Reddedildi.**

**C) Shared sub-component + tek orchestration page** — yukarıdaki karar.
- (+) State ownership tek yerde (OrderPage), shared component'ler stateless/dump.
- (+) ProductCatalogSection ve CartPanel başka akışlarda (ileride masa transfer, split bill) reuse edilebilir.
- (+) Her shared component < 200 satır → HCI + test kolaylığı.
- (+) URL kontratı tek noktadan (`/orders/new?...`) → router temizliği.
- (−) Implementer için 5 adımlı sıralı iş; ara state'te (Phase 2'de) iki page bir arada yaşamak mümkün değil — tek atomic PR önerilir.
- **Seçilen.**

### Sonuçlar

- (+) Kullanıcı zihin modeli ile kod modeli hizalanır (tek "Sipariş Ekranı" konsepti).
- (+) Ortak iyileştirmeler (örn. ürün grid sanal scroll, sepet animasyonu) tek yerde.
- (+) Phase 3'te delivery (`order_type='delivery'`) eklenince üçüncü branch küçük: aynı OrderPage + delivery-specific modal/header.
- (+) Test yüzeyi azalır: ProductCatalogSection + CartPanel için RTL unit; OrderPage için integration smoke.
- (−) Geçiş PR'ı atomic ve büyük (yeni 6-7 dosya + 2 silme + router değişimi). Tek session'da bitirilmeli, ara state instabil.
- (−) Eski dosya yollarına dış referans varsa (bookmark, log, doc) güncellenmeli.

### Implementer teslim listesi (file-level, sıralı)

**Faz 1 — Shared component'leri çıkar:**
1. `apps/web/src/features/orders/components/shared/ProductCatalogSection.tsx` (yeni; dine_in'in kategori+arama+grid bloğu + takeaway'in aynı bloğu birleşim).
2. `apps/web/src/features/orders/components/shared/CartPanel.tsx` (yeni; TakeawayCartPanel + OrderScreenPage AdisyonPanel birleşim, persistedItems opsiyonel).
3. `apps/web/src/features/orders/components/shared/OrderScreenHeader.tsx` (yeni; back arrow + title + table/customer info conditional).
4. `apps/web/src/features/orders/useOrderCart.ts` (yeni; useTakeawayCart genelleştirme — persistedItems desteği).

**Faz 2 — Modal'ları taşı:**
5. `apps/web/src/features/orders/components/takeaway/CustomerPickerModal.tsx` (mevcut path'ten taşı).
6. `apps/web/src/features/orders/components/takeaway/PaymentMethodModal.tsx` (mevcut path'ten taşı).
7. `apps/web/src/features/orders/components/dine-in/EditItemModal.tsx` (OrderScreenPage'den çıkar, ADR-013 davranışı korunur).
8. `apps/web/src/features/orders/components/dine-in/VoidModal.tsx` (mevcut varsa taşı).
9. `apps/web/src/features/orders/components/panels/{OpenTakeawayOrdersPanel,TakeawayOrderCard}.tsx` (mevcut path'ten taşı).

**Faz 3 — Orchestrator yaz:**
10. `apps/web/src/features/orders/OrderPage.tsx` (yeni; URL parse → orderType → conditional state + render).

**Faz 4 — Routing:**
11. `apps/web/src/router.tsx` — `/orders/new` route OrderPage'e bağla; `/tables/:tableId/order` 301 redirect ekle.

**Faz 5 — Eski dosyaları sil:**
12. `apps/web/src/features/orders/OrderScreenPage.tsx` (sil).
13. `apps/web/src/features/orders/TakeawayOrderPage.tsx` (sil).

**Faz 6 — Test + smoke:**
14. Mevcut OrderScreenPage testleri varsa OrderPage'e port (regresyon kontrolü).
15. ProductCatalogSection + CartPanel için RTL unit test (kalem ekle/sil, kategori filtre, arama).
16. Manuel smoke: dine_in (masa→sipariş→mutfağa gönder) + takeaway (müşteri→ödeme→masalar dönüş) — her iki akış birebir aynı çalışmalı.

### Out of scope (v5.1+)

- Dine_in'e müşteri ekleme (v3'te de yok).
- Takeaway'e masa atama.
- Modifiers / options / comp UI (Phase 3+).
- Delivery (`order_type='delivery'`) — şema hazır, UI Phase 3'te eklenecek (aynı OrderPage'e üçüncü branch olarak).


