## ADR-015 — Anasayfa Rapor Endpoint'leri (Dashboard Reporting API)

- **Durum**: Accepted
- **Tarih**: 2026-05-03
- **Supersedes**: Sprint 6 settings `business_day_cutoff_hour` kararı (Görev 24). Kolon Migration 026 ile DROP edilir.

### Bağlam

Phase 3 (sipariş + ödeme PR #92-#97) tamamlandı. `apps/web/src/features/dashboard/DashboardPage.tsx` v3 layout'unda 8 widget hazır ama `phaseLocked` placeholder. Widget'lar gerçek API'ye bağlanmalı.

v3'te benzer rapor ekranı `RaporScreen.jsx` + `server/routes/reports.js` mevcut; davranışsal referans olarak okundu (kod taşıma yok). v3'te tek toplu `GET /reports/dashboard` endpoint kullanılıyor — v5'te bilinçli olarak parçalanır (Karar 1).

Kullanıcı kararı: "Bugün" = takvim günü (00:00–23:59 local TZ), `order.created_at` filter; `business_day_cutoff_hour` (Sprint 6) konsept olarak terkediliyor — kasa kapanışı saat-tabanlı kayan iş günü ile değil, takvim günü ile yapılır. Bu küçük restoran pratiğine uyar; muğlak "iş günü" mantığı raporları zorlaştırıyordu.

Kapsam: v5.0 MVP içi (kullanıcı onayladı).

### Karar

#### Karar 1 — Endpoint topolojisi: PARÇALI (per-widget)

8 widget = 8 endpoint. Tek toplu `/reports/dashboard` YOK. Her widget kendi başına refresh olur, bağımsız stale-while-revalidate yapabilir, ağır query birinin yavaşlığı diğerini bloklamaz.

**Gerekçe:**
- Sipariş listesi (recent/closed) WebSocket invalidate ile sık refresh; KPI'lar 60s polling — farklı cache karakteristikleri.
- Bir widget hatası diğerlerini düşürmez (HTTP 500 izole).
- Endpoint başına RBAC + ABAC daha temiz.

**Karşı maliyet:** ilk paint'te 8 paralel HTTP request. Kabul: HTTP/2 multiplex + tek tenant + p95 < 200ms hedefi (NFR §3) ile sorun değil.

#### Karar 2 — "Bugün" tanımı: takvim günü, tenant timezone

Tüm endpoint'ler `tenant_settings.timezone` (IANA, örn. `Europe/Istanbul`) okur ve `[start_of_day_local, end_of_day_local)` aralığını UTC'ye çevirir. Filter: `orders.created_at >= ? AND orders.created_at < ?`.

`business_day_cutoff_hour` **kullanılmaz** (deprecate — Karar 7 + Migration 026).

`closed-orders` endpoint'inde "bugün kapanmış" = `payments.created_at` (en son `payment_scope='full'` veya `pay_and_close` operation) takvim günü içinde — orders tablosunda `closed_at` kolonu yok, payments aggregate ile türetilir. (Migration 027 backlog: `orders.closed_at TIMESTAMPTZ NULL` denormalize — v5.1.)

#### Karar 3 — 8 endpoint contract'ları

Tümü `Authorization: Bearer <jwt>` zorunlu. Tenant scoping mevcut auth middleware (`requireTenant`) ile RLS otomatik. Cache yok (her çağrı fresh DB query — Karar 6).

**Path konvansiyonu:** `/reports/<kategori>/<metrik>` veya `/reports/<liste-adı>`. Versioning yok (mevcut API genelinde unversioned; breaking change ADR ile ayrı ele alınır).

##### 3.1 — `GET /reports/kpi/today-revenue`

Bugünkü toplam ciro (kuruş integer).

**Query:** yok.

**Response (zod):**
```ts
TodayRevenueResponseSchema = z.object({
  totalRevenueCents: MoneyCentsSchema,           // SUM(orders.total_cents) bugün açılan paid (Amendment 2026-05-03)
  paidOrderCount: z.number().int().min(0),       // bugün açılan paid order sayısı
  asOf: z.string().datetime(),                   // server time (ISO UTC)
  windowStart: z.string().datetime(),            // bugün 00:00 local → UTC
  windowEnd: z.string().datetime(),              // bugün 23:59:59.999 local → UTC
});
```

**SQL özet (Amendment 2026-05-03):** `SELECT SUM(total_cents), COUNT(*) FROM orders WHERE tenant_id=? AND status='paid' AND created_at >= ? AND created_at < ?`.

**Notlar:** İptal/açık siparişler dahil değil. `tip_amount_cents` `orders.total_cents`'e dahil değil (Karar 8).

**Amendment 2026-05-03 (Seçenek A — KPI tutarlılığı):** ~~Önceki tasarım `payments.created_at` filter kullanıyordu... 3 KPI da `orders` tablosu ve `orders.created_at` filtresi kullanır.~~ **REVERTED — Amendment 2 aşağıda.**

**Amendment 3 (2026-05-03 — math tutarlılığı + iptal hariç):** Kullanıcı `Ciro / Sipariş = Ortalama` tutarlılığı istedi + iptal sipariş "Toplam Sipariş"e dahil edilmemeli kuralı. 3 KPI da aynı küme:
- §3.1 today-revenue: SUM(orders.total_cents) WHERE bugün AND status != 'cancelled' (v3 payments-based reverted)
- §3.2 order-count: totalOrders = open + paid (cancelled byStatus'ta gösterilir ama toplama dahil değil)
- §3.3 average-bill: SUM/COUNT WHERE bugün AND status != 'cancelled'

Sonuç: math tutarlı (Ciro = Ortalama × Sipariş). Açık masaların pending tutarı ciroya dahil (bugünkü iş hacmi). Dünden bugün ödenenler ciroya dahil değil. §3.4 (hourly), §3.5 (payment-distribution) hala payments-based — gerçek nakit akışı görünümü.

**Amendment 2 (2026-05-03 — v3 paritesi):** ~~Kullanıcı v3 davranışıyla karşılaştırma yaptıktan sonra v3 mantığını seçti. Üç widget v3'e çekildi~~ **PARTIALLY REVERTED — Amendment 3 yukarıda.** Sadece §3.7 (recent-orders, status filtresi yok) Amendment 2'den korundu.
- **§3.1 today-revenue:** SUM(payments.amount_cents) WHERE payments.created_at bugün — gerçek nakit akışı, dünden sarkıp bugün ödenenler dahil. Math tutarlılığı (Seçenek A) feda edildi; gerçek operasyonel ciro tercih edildi.
- **§3.3 average-bill:** SUM(orders.total_cents) / COUNT(*) WHERE created_at bugün — TÜM siparişler dahil (open + paid + cancelled). Açık masalar henüz para getirmediği için ortalamayı düşürür; v3'te işletmeci için daha gerçekçi sinyal olarak tercih edilmiş.
- **§3.7 recent-orders:** status filtresi kaldırıldı — tüm status'ler (open + paid + cancelled) akışta görünür. Operasyonel "şu an açık" görünümü yerine v3 tarihçe akışı.

`totalOpenCount` field adı (§3.7) legacy — değer artık tüm sipariş sayısı. Schema migration v5.1'e ertelendi (UI'da kullanılmıyor).

**Amendment v2 (Session 53c) — paid-only ciro matrisi (nihai):** Kullanıcı şikayeti (kısmi ödeme/açık masa ciroya girmesin) sonrası ciro/sayım endpoint'leri `status != 'cancelled'`'dan `status = 'paid'`'e çekildi. Yukarıdaki §3.1 şema yorumundaki (`status='paid'`) ile hizalı; Amendment 2/3'teki `!= 'cancelled'` ara-durumunu supersede eder. (Bu tablo Session 53c reports merge'inde yanlışlıkla ADR-017 Bağlam bölgesine düşmüştü; Session 78'de buraya taşındı — `task_0484571c`.)

| Endpoint | Eski | Yeni |
|---|---|---|
| `GET /reports/kpi/today-revenue` | `SUM(orders.total_cents)` WHERE `status != 'cancelled'` (open dahil) | WHERE `status = 'paid'` (Amendment v2: kullanıcı şikayeti — kısmi ödeme/açık masa ciroya girmesin) |
| `GET /reports/kpi/order-count` | `totalOrders = open + paid` | `totalOrders = paid` (semantik: "kapanmış sipariş sayısı"). `byStatus.{open, paid, cancelled}` breakdown korunur (forensic). |
| `GET /reports/kpi/average-bill` | `SUM(orders.total) / COUNT(*)` WHERE `status != 'cancelled'` | WHERE `status = 'paid'` (open hariç) |
| `GET /reports/closed-orders` | WHERE `status = 'paid'` ✅ | DEĞİŞMEZ ✅ |
| `GET /reports/recent-orders` | tüm status'ler | WHERE `status = 'paid'` (anasayfa "Son Siparişler" artık "Son Kapanan Siparişler") |
| `GET /reports/top-selling` | `oi.status != 'cancelled' AND o.status != 'cancelled'` (open dahil) | `o.status = 'paid'` AND `oi.status != 'cancelled'` (cancel'lanmış kalemler hariç tutulur) |
| `GET /reports/hourly-revenue` | payments-based, status filter YOK | payments JOIN orders + WHERE `o.status = 'paid'` (Amendment v2) |
| `GET /reports/payment-distribution` | payments-based, status filter YOK | payments JOIN orders + WHERE `o.status = 'paid'` (Amendment v2) |

##### 3.2 — `GET /reports/kpi/order-count`

Bugünkü sipariş sayısı (açılan).

**Response:**
```ts
OrderCountResponseSchema = z.object({
  totalOrders: z.number().int().min(0),
  byStatus: z.object({
    open: z.number().int().min(0),
    paid: z.number().int().min(0),
    cancelled: z.number().int().min(0),
  }),
  asOf: z.string().datetime(),
  windowStart: z.string().datetime(),
  windowEnd: z.string().datetime(),
});
```

**SQL:** `SELECT status, COUNT(*) FROM orders WHERE tenant_id=? AND created_at >= ? AND created_at < ? GROUP BY status`.

##### 3.3 — `GET /reports/kpi/average-bill`

Bugünkü ortalama adisyon tutarı.

**Response:**
```ts
AverageBillResponseSchema = z.object({
  averageBillCents: MoneyCentsSchema,            // round(SUM/COUNT)
  sampleSize: z.number().int().min(0),           // paid order count
  asOf: z.string().datetime(),
});
```

**Hesap:** `SUM(orders.total_cents) / COUNT(*)` `WHERE status='paid'` ve `created_at` bugün. `sampleSize=0` ise `averageBillCents=0` (NaN değil, frontend "—" gösterir). Banker's rounding değil, integer division (kuruş düzeyinde).

##### 3.4 — `GET /reports/hourly-revenue`

24 saatlik bucket array (saat 0-23 local TZ).

**Query:** yok (varsayılan: bugün).

**Response:**
```ts
HourlyRevenueResponseSchema = z.object({
  buckets: z.array(z.object({
    hour: z.number().int().min(0).max(23),       // local hour
    revenueCents: MoneyCentsSchema,
    orderCount: z.number().int().min(0),
  })).length(24),                                // her zaman 24 (boş saat 0)
  asOf: z.string().datetime(),
  timezone: z.string(),                          // tenant TZ — frontend tooltip için
});
```

**SQL:** `SELECT EXTRACT(HOUR FROM payments.created_at AT TIME ZONE ?) AS hr, SUM(amount_cents), COUNT(DISTINCT order_id) FROM payments WHERE tenant_id=? AND created_at >= ? AND created_at < ? GROUP BY hr`. Backend boş saatleri `revenueCents=0` ile doldurur (24-element guarantee).

##### 3.5 — `GET /reports/payment-distribution`

Ödeme tipine göre dağılım.

**Response:**
```ts
PaymentDistributionResponseSchema = z.object({
  segments: z.array(z.object({
    paymentType: PaymentTypeSchema,              // 'cash' | 'card' | 'transfer' (ADR-014)
    totalCents: MoneyCentsSchema,
    count: z.number().int().min(0),              // payment satır sayısı
    sharePct: z.number().min(0).max(100),        // toplam içindeki %, 1 ondalık
  })),
  totalCents: MoneyCentsSchema,                  // tüm tiplerin toplamı
  asOf: z.string().datetime(),
});
```

`sharePct` server tarafında `round(total*1000/grand)/10` ile hesaplanır (frontend float aritmetiği yapmaz). Toplam 100±0.1 olabilir (rounding); UI tolere eder. Toplam=0 ise `segments=[]`, `sharePct` hesaplanmaz.

##### 3.6 — `GET /reports/top-selling?limit=N`

Bugünün en çok satan ürünleri.

**Query:**
```ts
TopSellingQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(10),
});
```

**Response:**
```ts
TopSellingResponseSchema = z.object({
  items: z.array(z.object({
    productId: z.string().uuid(),
    productNameSnapshot: z.string(),             // order_items snapshot (ADR-003 §7)
    totalQuantity: z.number().int().min(1),
    totalRevenueCents: MoneyCentsSchema,         // SUM(line_total_cents)
  })),
  asOf: z.string().datetime(),
});
```

**SQL:** `order_items` JOIN `orders` (status IN paid|open). `cancelled` order_items hariç (`oi.status != 'cancelled'`). `GROUP BY product_id, product_name_snapshot` (snapshot ile group — aynı ürün ismi değişmişse v3 paritesi olarak ayrı satır; %99 vakada problem değil).

##### 3.7 — `GET /reports/recent-orders?limit=N`

Şu an açık olan siparişler.

**Query:**
```ts
RecentOrdersQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(10),
});
```

**Response:**
```ts
OpenOrderSummarySchema = z.object({
  orderId: z.string().uuid(),
  tableId: z.string().uuid().nullable(),         // takeaway null
  tableCode: z.string().nullable(),              // 'M5' veya 'PAKET'
  totalCents: MoneyCentsSchema,
  itemCount: z.number().int().min(0),
  createdAt: z.string().datetime(),
  waiterName: z.string().nullable(),             // users.full_name JOIN
});

RecentOrdersResponseSchema = z.object({
  orders: z.array(OpenOrderSummarySchema),
  totalOpenCount: z.number().int().min(0),       // limit'ten bağımsız toplam
  asOf: z.string().datetime(),
});
```

**Filter:** `orders.status='open'` (takvim günü filtresi YOK — dünden açık sipariş olabilir, bilinçli). Sıralama: `created_at DESC`.

##### 3.8 — `GET /reports/closed-orders?limit=N`

Bugün kapanmış (status='paid') siparişler.

**Query:** Karar 3.7 ile aynı.

**Response:**
```ts
ClosedOrderSummarySchema = z.object({
  orderId: z.string().uuid(),
  tableCode: z.string().nullable(),
  totalCents: MoneyCentsSchema,
  paidAt: z.string().datetime(),                 // SUM-final payment.created_at
  paymentTypeMix: z.array(PaymentTypeSchema),    // distinct types ['cash','card']
});

ClosedOrdersResponseSchema = z.object({
  orders: z.array(ClosedOrderSummarySchema),
  totalClosedCount: z.number().int().min(0),
  asOf: z.string().datetime(),
});
```

**Filter:** `orders.status='paid'` AND son `payments.created_at` bugün takvim günü içinde. Backend hesabı: `MAX(payments.created_at)` per order. Sıralama: `paidAt DESC`.

#### Karar 4 — Klasör yapısı: `apps/api/src/routes/reports/` per-file

Tek `reports.routes.ts` ~600 satır olur, okunabilirliği zayıf. 8 endpoint = 8 dosya + bir `index.ts`:

```
apps/api/src/routes/reports/
├── index.ts                   (router compose)
├── today-revenue.ts
├── order-count.ts
├── average-bill.ts
├── hourly-revenue.ts
├── payment-distribution.ts
├── top-selling.ts
├── recent-orders.ts
└── closed-orders.ts
```

Mevcut `apps/api/src/routes/payments.ts` (tek dosya) konvansiyonundan sapma: yalnız reports için. Gerekçe: payments tek domain, reports 8 bağımsız metric. `apps/api/src/routes/index.ts`'e tek mount: `app.use('/reports', reportsRouter)`.

#### Karar 5 — Shared types: `packages/shared-types/src/reports.ts` tek dosya

Mevcut convention (her domain tek dosya: `payment.ts`, `order.ts`...) takip edilir. 8 schema tek dosyada (~250 satır beklentisi). `index.ts`'e `export * from './reports.js'` eklenir.

#### Karar 6 — Cache yok (her refresh fresh DB query)

**Gerekçe:**
- Tek tenant, küçük data volume (<1000 order/gün) — query süreleri p95 < 50ms hedefli (Karar 9 indexler).
- Cache invalidation karmaşıklığı (sipariş kapanışı → 5 farklı KPI etkilenir) yarardan fazla maliyet.
- Frontend zaten widget başına 30-60s polling yapacak (HCI checklist § "fresh data on dashboard").
- Stale data UX riski > performans kazancı (yoğun saatte kasiyer eski rakama bakar).

**v5.1 forward-ref:** Çok-tenant ölçek geldiğinde Redis (TTL 30s, key `reports:{tenant}:{endpoint}:{date}`) eklenir; o zaman ayrı ADR.

#### Karar 7 — Auth/RBAC: `reports.read` action (admin + cashier)

8 endpoint hepsi `requirePermission('reports.read')`. Mevcut PERMISSIONS matrix (ADR-002 §6):
- `admin` → ALLOW
- `cashier` → ALLOW (zaten 'reports.read' içerir)
- `waiter` → DENY (403)
- `kitchen` → DENY (403)

**Gerekçe:**
- Garson ciro/ortalama adisyon görmesin — başka garsonun performansı, müşteri masrafı bilgisi gizli kalır (insider risk + KVKK aile-restoran beklentisi).
- Mutfak finansal veri görmesin — operasyonel ihtiyaç yok.
- Kasiyer raporları kasa kapanışı için lazım — ALLOW.

`reports.run` (ağır rapor — v5.1) ayrı action; bu MVP'de kullanılmaz.

ABAC: yok (hepsi tenant-scoped, kişi-bazlı kısıt yok).

#### Karar 8 — Para semantiği: bahşiş ciro DEĞİL

`payments.amount_cents` = sipariş tutarı. `payments.tip_amount_cents` (ADR-014 §11.3) bahşiş — **rapor toplamlarına dahil edilmez**. Gerekçe: ciro = restoran geliri, bahşiş = personel geliri. v3 paritesi.

`changes_amount_cents` (para üstü) zaten `amount_cents` etkilemiyor — sorun yok.

İptal (`status='cancelled'`) siparişlerin `total_cents` rapor dışı — `orders.status='paid'` filter (3.3) veya `payments` JOIN (3.1, 3.4, 3.5) ile otomatik hariç.

#### Karar 9 — Index gereksinimleri

Mevcut `000_init.sql` zaten şunları içeriyor (varsayılan; doğrulama implementer'a):
- `idx_orders_tenant_status` `(tenant_id, status)` — yes
- `idx_payments_tenant_created` `(tenant_id, created_at)` — eğer yoksa Migration 028 olarak eklenir (implementer doğrular; bu ADR PRD-level, ek migration backlog kaydı)

**Bu ADR ile gereken index'ler (Migration 028 candidate, implementer karar verir):**
- `orders (tenant_id, created_at DESC)` — KPI today-revenue/order-count/recent-orders
- `orders (tenant_id, status, created_at DESC)` — recent-orders + closed-orders (partial index `WHERE status IN ('open','paid')` opsiyonel)
- `payments (tenant_id, created_at DESC)` — today-revenue, hourly-revenue, payment-distribution
- `order_items (tenant_id, product_id, status)` — top-selling (partial `WHERE status != 'cancelled'`)

`EXPLAIN ANALYZE` ile p95 doğrulaması QA gate (DoD §performance).

#### Karar 10 — Migration 026: `tenant_settings.business_day_cutoff_hour` DROP

`packages/db/migrations/026_drop_business_day_cutoff_hour.sql`:

```sql
-- 026_drop_business_day_cutoff_hour.sql
-- ADR-015 — anasayfa raporları takvim günü kullanır; cutoff_hour terk edildi.
-- Sprint 6 Görev 24'teki `business_day_cutoff_hour SMALLINT NOT NULL DEFAULT 6`
-- kolonu kaldırılır. Yerine: orders.created_at + tenant timezone.
--
-- Forward-only (ADR-003 §15). DROP COLUMN destructive — backup gerekli (deploy hook).

ALTER TABLE tenant_settings
  DROP COLUMN IF EXISTS business_day_cutoff_hour;
```

**shared-types değişiklikleri (eş zamanlı PR):**
- `TenantSettingsSchema.businessDayCutoffHour` field SİLİNİR
- `TenantSettingsUpdateSchema.businessDayCutoffHour` SİLİNİR
- `apps/api/src/routes/settings.ts` PATCH handler ilgili dal kaldırılır
- `apps/web/src/features/admin/settings/api.ts` ilgili input + form alanı kaldırılır
- `apps/api/src/__tests__/settings.test.ts` cutoff_hour case'leri silinir

**i18n:** `settings.cutoffHour.label`, `settings.cutoffHour.help` key'leri silinir (`i18n-key-checker` orphan tarar).

**Audit kaydı:** Migration 026 deploy öncesi mevcut tenant'ın `business_day_cutoff_hour` değeri (default 6) `audit_logs` event_type='tenant_settings.cutoff_deprecated' ile snapshot'lanır (forensic).

### Alternatifler

- **A: Tek toplu `GET /reports/dashboard` endpoint**
  - Artıları: Tek HTTP roundtrip, atomic snapshot (tüm KPI'lar aynı anlık görüntüden).
  - Eksileri: Bir widget hata/yavaş diğerlerini bloklar; widget başına refresh yok; cache stratejisi heterojen veriler için zor; payload büyür (~10-30 KB).
  - Neden reddedildi: Kullanıcı kararı (parçalı). Atomic snapshot küçük restoranda zorunluluk değil — saniye-içi tutarsızlık tolere edilebilir.

- **B: GraphQL endpoint `/reports/graphql`**
  - Artıları: Frontend gerektiği kadarını çeker, over-fetching yok.
  - Eksileri: Yeni teknoloji (CLAUDE.md stack lock değil), öğrenme + tooling maliyeti; auth/RBAC field-level karmaşıklığı; debug zorlaşır.
  - Neden reddedildi: Stack drift. REST 8 endpoint zaten yeterli granülerlik veriyor.

- **C: `business_day_cutoff_hour` tutarak rapor pencerelerini ona göre hesaplamak**
  - Artıları: "Gece yarısından sonra gelen sipariş hangi güne sayılır?" muğlaklığı çözer (saat 03:00 sipariş = dünkü iş günü).
  - Eksileri: Pidemiz/lokantamız 23:00'te kapanır — gece servisi yok; cutoff_hour pratikte gereksiz; iki farklı "gün" kavramı (raporlar vs. UI takvimi) mental yük; muhasebe takvim günü ile uyumlu olmalı.
  - Neden reddedildi: Kullanıcı kararı; küçük restoran pratiğine uymuyor. v5.1'de gece-servisi olan restoran gelirse yeniden ele alınır (ayrı ADR).

- **D: Cache + invalidation event'leri (Redis + Socket.IO trigger)**
  - Artıları: p95 daha düşük (DB query başına 50ms değil, cache hit 1ms).
  - Eksileri: Invalidation bug riski (eski rakam gösterimi → yanlış kasa kapanışı); altyapı ekleme; tek tenant ölçekte gereksiz.
  - Neden reddedildi: Karar 6 gerekçeleri. v5.1 ölçek geldiğinde tekrar değerlendir.

- **E: `business_day_cutoff_hour`'u korumak ve sadece deprecate olarak işaretlemek (DROP COLUMN değil)**
  - Artıları: Olası rollback'te veri kaybı yok.
  - Eksileri: Dead column, maintenance yükü, schema noise; audit/migration testleri yıllarca taşımak; "neden duruyor" sorusu 6 ay sonra muğlak.
  - Neden reddedildi: ADR-003 §15 forward-only; kararlı silme tercih edilir. Audit snapshot (Karar 10 son maddesi) forensic ihtiyacı karşılar.

### Sonuçlar

- (+) Anasayfa widget'ları gerçek veri gösterir; phaseLocked kalkar.
- (+) Settings tablosu sadeleşir; "iş günü vs. takvim günü" mental yükü yok olur.
- (+) Endpoint başına izolasyon — bir metric çökse diğeri ayakta.
- (+) RBAC matrix mevcut `reports.read` action ile temiz çözüldü; yeni permission eklenmedi.
- (+) Para semantiği (bahşiş ciro değil; iptal hariç) açıkça belgelendi — gelecekteki "ciro neden tutmuyor" soruları için referans.
- (−) İlk paint'te 8 paralel HTTP request — HTTP/2 multiplex zorunlu (mevcut Hetzner reverse proxy nginx ile OK).
- (−) Cache yok → her widget refresh DB query — index hijyeni kritik (Karar 9 mandatory).
- (−) `business_day_cutoff_hour` DROP destructive — gece-servisi senaryosu gelirse yeni ADR + migration gerekir.
- (−) `closed-orders` `paidAt` türetilmiş (MAX payment.created_at) — `orders.closed_at` denormalize kolon (v5.1) eklenince query basitleşir.

### Referanslar

- ADR-002 §6 (RBAC matrix — `reports.read`)
- ADR-003 §7 (snapshot invariant — order_items.product_name_snapshot top-selling için)
- ADR-003 §15 (forward-only migration)
- ADR-006 §5 (error taxonomy — generic 400/403 yeterli, yeni kod yok)
- ADR-013 (sipariş alma — order/items domain)
- ADR-014 (ödeme — payment_type, payment_scope, tip_amount_cents semantiği)
- v3 READ-ONLY: `D:\dev\restoran-pos-v3\client\src\components\reports\RaporScreen.jsx`, `server\routes\reports.js` (davranışsal referans, kod taşıma yok)
- Migration 026 (yeni) — `packages/db/migrations/026_drop_business_day_cutoff_hour.sql`
- Yeni dosyalar: `apps/api/src/routes/reports/{8 file}.ts`, `packages/shared-types/src/reports.ts`
- Sprint 6 Görev 24 (superseded — settings cutoff_hour kaldırıldı)

<!-- ADR-015 Accepted (2026-05-03, Session 52). 10 karar: parçalı 8 endpoint, takvim günü TZ-aware, 8 contract zod schema'sı, routes/reports/ klasör, shared-types/reports.ts tek dosya, no-cache (v5.1 Redis backlog), reports.read RBAC (admin+cashier), bahşiş ciro değil, index gereksinimleri (Migration 028 candidate), Migration 026 cutoff_hour DROP (Sprint 6 supersede). -->

### Amendment 1 (2026-05-11, Session 58 — Sprint 14 kapsamı)

- **Durum**: Accepted (2026-05-11, kullanıcı onayı Session 58 PR #129)
- **Tarih**: 2026-05-11

#### Bağlam

Charter Phase 3 madde 5 (raporlar) MVP listesinin yarısı eksik (audit raporu — Session 58 scratchpad). Mevcut 8 endpoint dashboard widget'larına hizmet ediyor; ek 5 endpoint **operasyonel rapor ekranı** (`/raporlar` route'u) ihtiyacını karşılar. Mevcut ADR-015 kararları (per-file route, RBAC `admin+cashier`, tenant scope, paid-only filter, no-cache, TZ-aware bugün) **bozulmaz** — yeni endpoint'ler aynı pattern'i izler.

#### Karar A1.1 — 5 yeni endpoint (per-file route, mevcut pattern)

1. **`GET /reports/category-sales?range=today|week|month`** — kategori bazlı satış. Response: `categories: [{categoryId, categoryName, qty, revenueCents, sharePct}]`. SQL: `JOIN order_items oi ON ... JOIN products p ON oi.product_id=p.id JOIN categories c ON p.category_id=c.id GROUP BY c.id`. Filter: `orders.status='paid' AND orders.created_at IN [range]`.
2. **`GET /reports/anomalies?range=today|week|month`** — iptal/void/comp özeti. Response: `summary: {cancelCount, voidCount, compCount, totalLossCents}`, `details: [{type, orderId, amountCents, reason, occurredAt, actorUserId}]`. Cancel = `orders.status='cancelled'`, void = `order_items` removed (audit_logs `order.item_void`), comp = `audit_logs action IN ('order.comp_item','order.comp_full')` (ADR-003 §11.05).
3. **`GET /reports/user-performance?range=today|week|month&role=cashier|waiter`** — kullanıcı bazlı sipariş/ciro. Response: `users: [{userId, name, role, orderCount, revenueCents, avgBillCents}]`. `role` opsiyonel — yoksa tüm roller; cashier için `orders.cashier_id`, waiter için `orders.waiter_id` (ADR-013).
   - **Implementasyon notu (Sprint 14 PR-2c, 2026-05-11):** Schema audit gösterdi ki `orders.cashier_id` kolonu **mevcut değil** (sadece `orders.waiter_user_id` var, Migration 005). Cashier semantiği "ödemeyi alan" → `payments.created_by_user_id` (ADR-014). Implementasyon iki SQL union: **waiter** (`orders.waiter_user_id` GROUP BY, paid-only) + **cashier** (`payments.created_by_user_id` GROUP BY, payments → paid orders JOIN). Bu yorum Karar 3'ün operasyonel doğru karşılığıdır; ADR-014 amendment veya yeni migration gerektirmez.
4. **`GET /reports/daily-close?date=YYYY-MM-DD`** — Z-Report semantik snapshot. Response: `{date, totalRevenueCents, orderCount, avgBillCents, paymentBreakdown[], topCategories[], anomalySummary, hourlyBuckets[]}` — tek atışta tüm KPI'lar. Real-time hesap (cache yok, paid data zaten immutable; snapshot table v5.1).
5. **`GET /reports/snapshot?at=ISO8601`** — X raporu (ara kapanış, herhangi bir an). `daily-close` ile aynı response şekli ama window `[start_of_day, at)` — gün ortasında "şu ana kadar ne oldu?" görünümü.

#### Karar A1.2 — Range parameter semantiği

`range` enum (`today`/`week`/`month`) **birincil**; opsiyonel `from`/`to` ISO date override. Default: `today`. Tanımlar:
- `today` = takvim günü (00:00–23:59 local TZ, `tenant_settings.timezone`). `business_day_cutoff_hour` kullanılmaz (Karar 7 — DROP'lu).
- `week` = mevcut ISO haftası (Pazartesi 00:00 → Pazar 23:59 local).
- `month` = mevcut takvim ayı (1. gün 00:00 → ay sonu 23:59 local).
- `from`/`to` verilirse `range` ignore — tam kontrolde işletmeci.

Window response field'ları (`windowStart`, `windowEnd` UTC ISO) tüm 5 endpoint'te döner — UI tooltip + saat dilimi şeffaflığı (ADR-015 §3 kararı uzantısı).

#### Karar A1.3 — Daily-close idempotency: real-time hesap

Aynı `date` ile tekrar çağrı → her seferinde fresh DB query. Snapshot tablo eklenmedi — paid data immutable (cancellation öncesi audit_log'da görünür); cache yok prensibi (Karar 6) korunur. Gelecekte `daily_close_snapshots` tablosu (denormalize Z-Report) v5.1 backlog — ay sonu raporu hızı gerekirse.

#### Karar A1.4 — User-performance role filter: opsiyonel

`role` query param yoksa tüm roller (cashier + waiter) tek listede döner; her satırda `role` field'ı var. Bu, "kim en çok sipariş aldı?" sorusunu role-blind cevaplar. Filter verilince scope daralır. RBAC: rapor sayfasını yine `admin+cashier` görür (cashier kendi performansını görmek meşru — kıyaslama). Self-only kısıtı yok (admin tüm liste görür, cashier de — bilinçli — küçük restoran şeffaflığı).

#### Karar A1.5 — Anomalies kapsamı: 3 tip MVP (cancel + void + comp)

`refund` (iade) ve `dispute` v5.1 backlog — refund domain'i ADR-014'te yok (ödeme geri alma akışı v5.1). MVP 3 tip: `cancel` (sipariş iptali), `void` (item silme — audit_log), `comp` (ikram). UI'da 3 sütunlu tablo + toplam zarar (kuruş).

#### Karar A1.6 — Snapshot endpoint şekli

`/reports/snapshot?at=ISO8601` response **`daily-close` ile aynı schema** — sadece window farkı (`windowStart`=start_of_day, `windowEnd`=at). Frontend tek `DailyCloseSchema` import eder; snapshot ayrı schema yok. Bu, X raporu ↔ Z raporu mental modelini kod düzeyinde yansıtır (X = gün içi snapshot, Z = gün sonu snapshot — aynı şekil).

#### Sonuçlar (Amendment 1)

- (+) Charter Phase 3 madde 5 MVP listesi 8/10 → 10/10 kapanır (CSV ADR-021'de ayrı).
- (+) Mevcut ADR-015 pattern'i bozulmaz — RBAC, tenant scope, no-cache, TZ semantiği aynı.
- (+) `daily-close` ↔ `snapshot` ortak schema = frontend basitliği.
- (−) `daily-close` real-time hesap → ay sonu büyük restoran p95 risk (v5.1 snapshot table'a ertelendi; tek tenant MVP'de sorun değil).
- (−) `anomalies` 3 tipi 3 farklı kaynaktan toplar (`orders.status`, `order_items` audit, `audit_logs.action`) → tek SQL karışık, repo helper gerek.
- (−) Range enum `today`/`week`/`month` opinionated; "yıl bazlı" ileride istenirse breaking değil ama enum genişler.

#### Açık DB ihtiyaçları

- Yeni migration **gerekmeyebilir** — mevcut indeks set (Migration 028 candidate) `category-sales` JOIN'ini kapsamalı; verify gerekir.
- `audit_logs (action, created_at)` composite index `anomalies` query'si için kritik (ADR-003 §12 — composite index var mı doğrula).
- `orders (cashier_id, created_at)` ve `orders (waiter_id, created_at)` için indeksler — mevcut ADR-003 §6 kontrol et.

#### Cross-ref (Amendment 1)

- ADR-003 §11.05 (comp audit), §12 (audit_logs şema)
- ADR-014 §10 (Mod B "Masayı Kapat" — paid filter ile uyum)
- ADR-021 (CSV export — bu amendment'ın ürettiği endpoint'ler de export olacak)
- charter Phase 3 madde 5 (rapor MVP listesi)

<!-- ADR-015 Amendment 1 Proposed (2026-05-11, Session 58 Sprint 14 prep). 6 karar: 5 yeni endpoint (category-sales, anomalies, user-performance, daily-close, snapshot), range enum + from/to override, daily-close real-time hesap, user-performance role opsiyonel, anomalies 3 tip MVP, snapshot ↔ daily-close shared schema. -->

### Amendment 2 (2026-05-12, Sprint 15 PR-1 — Range standardization)

- **Durum**: Proposed
- **Tarih**: 2026-05-12

#### Bağlam

Sprint 14 sonunda rapor endpoint topolojisi parçalı bir range modeli sergiliyor:

- **8 KPI endpoint** (`kpi/today-revenue`, `kpi/order-count`, `kpi/average-bill`, `hourly-revenue`, `payment-distribution`, `top-selling`, `recent-orders`, `closed-orders`) → range parametresi **yok**, sabit "bugün" döner. Window hesabı her dosyada inline `getCalendarDayWindow(tz)` çağrısı.
- **3 detail endpoint** (`category-sales`, `user-performance`, `anomalies`) → kendi enum'u var: `['today', 'week', 'month']` + `from`/`to` override (Amendment 1 §A1.2).
- **2 Z/X endpoint** (`daily-close`, `snapshot`) → `date` (YYYY-MM-DD) ve `at` (ISO8601) — tek-gün/tek-an semantiği; range mantığına uymuyor.

Sprint 14 PR-5b1'de web tarafında `RangeFilter` component eklendi (`today|yesterday|last7|last30|custom`). 8 KPI endpoint range desteklemediği için Sprint 14 PR-5e cleanup'ında **silindi** (Nielsen #5 — sahte UI). UI ile backend arasındaki bu uçurum kapanmalı; aksi halde Sprint 15 PR-2'de RangeFilter geri eklenemez.

Ayrıca detail endpoint enum'ı (`week`/`month`) UX standardı değil — "bu hafta" ve "bu ay" gibi takvim sınırına yapışık pencereler raporda az kullanışlı; pratikte işletmeci "son 7 gün" / "son 30 gün" / "dün" gibi rolling pencereleri ister (cüzdan dönüm noktalarına bağlı kalmadan). UX standardını ve frontend pattern'ini buluşturmanın zamanı.

#### Karar A2.1 — Tek standart range enum: `today|yesterday|last7|last30|custom`

5 preset değer + custom için `from`/`to` override:

- `today` = bugünün takvim günü pencereleri (tenant TZ, `[00:00, 24:00)`). Mevcut KPI default davranışı.
- `yesterday` = dünün takvim günü pencereleri (tenant TZ, `[önceki 00:00, bugünkü 00:00)`).
- `last7` = bugün dahil son 7 gün (`[bugün-6 00:00, bugün 24:00)`). Rolling.
- `last30` = bugün dahil son 30 gün (`[bugün-29 00:00, bugün 24:00)`). Rolling.
- `custom` = `from` + `to` (YYYY-MM-DD) zorunlu; window `[from 00:00, to+1 00:00)` (tenant TZ, `to` dahil).

Default tüm endpoint'lerde `today` (geriye uyumlu — mevcut KPI sabit-bugün davranışını korur).

**Gerekçe (`today/yesterday/last7/last30/custom` > `today/yesterday/week/month/custom`):**
- v3 paritesi: v3 raporlarında "son N gün" pattern'i baskın (`D:\dev\restoran-pos-v3\client\src\components\reports\` davranış özeti — ISO hafta/ay az tercih edilmiş).
- UX standardı: Adisyo/Toast/SambaPOS rapor filtrelerinde "Son 7 gün" / "Son 30 gün" dominant; "Bu hafta" / "Bu ay" daha az.
- Rolling pencereler aynı saatte alınınca aynı uzunluğu garanti eder — kıyaslama (week-over-week) için güvenli.
- Frontend `RangeFilter` (Sprint 14 PR-5b1) zaten bu enum'u kullanıyor — uyumlu hale gelir.
- ISO-hafta sınırı (Pazartesi 00:00) ve takvim-ayı sınırı (1. gün 00:00) tek-tenant MVP'de iş ihtiyacı olarak çıkmadı.

#### Karar A2.2 — 8 KPI endpoint'e range desteği

Ortak query schema `KpiRangeQuerySchema` (`packages/shared-types/src/reports.ts` paylaşımı):

```ts
export const KpiRangeQuerySchema = z
  .object({
    range: z
      .enum(['today', 'yesterday', 'last7', 'last30', 'custom'])
      .optional()
      .default('today'),
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  })
  .refine(
    (v) => (v.range === 'custom' ? v.from !== undefined && v.to !== undefined : true),
    { message: "range='custom' için from ve to zorunlu", path: ['from'] },
  )
  .refine((v) => (v.from === undefined) === (v.to === undefined), {
    message: 'from ve to birlikte verilmeli',
    path: ['from'],
  })
  .refine(
    (v) => v.from === undefined || v.to === undefined || v.from <= v.to,
    { message: 'from <= to olmalı', path: ['from'] },
  )
  .refine(
    (v) => {
      if (v.from === undefined || v.to === undefined) return true;
      const start = new Date(`${v.from}T00:00:00Z`).getTime();
      const end = new Date(`${v.to}T00:00:00Z`).getTime();
      const days = (end - start) / 86_400_000;
      return days <= 90;
    },
    { message: 'custom range en fazla 90 gün olabilir', path: ['to'] },
  );
```

Bu schema 8 KPI endpoint'in tümünde **opsiyonel** olarak eklenir — istemci hiç vermezse default `today` (mevcut davranışla bit-identical). Endpoint'in iç davranışı:

1. `compute()` başlangıcında `KpiRangeQuerySchema.safeParse(req.query)` — 400 VALIDATION_ERROR davranışı (ADR-015 §6).
2. `resolveTenantTimezone(deps.db, tenantId)` → TZ string.
3. `resolveRangeWindow({ range, from, to, tz, now: new Date() })` → `{ startUtc, endUtc }`.
4. Mevcut SQL'in `WHERE created_at >= $startUtc AND created_at < $endUtc` filtresi.
5. Response'a `windowStart` / `windowEnd` UTC ISO8601 field'ları eklenir (ADR-015 §3, mevcut detail endpoint pariteti).

Response schema'ları breaking değil — sadece **opsiyonel** `windowStart`/`windowEnd` field eklenir. Mevcut bazı schema'lar (`AverageBillResponseSchema`, `TopSellingResponseSchema`, `RecentOrdersResponseSchema`, `ClosedOrdersResponseSchema`, `PaymentDistributionResponseSchema`, `HourlyRevenueResponseSchema`) bu alanları henüz dönmüyor — Sprint 15 PR-1'de hepsine eklenir. `TodayRevenueResponseSchema` ve `OrderCountResponseSchema`'da zaten var.

#### Karar A2.3 — Detail endpoint enum migration: breaking, alias yok

3 detail endpoint (`category-sales`, `user-performance`, `anomalies`) Amendment 1 ile **Sprint 14'te eklendi** (PR-2a/2b/2c, 2026-05-11). Production'da henüz frontend tüketicisi yok (Sprint 14 PR-5b1 RangeFilter cleanup edildi). Geriye uyumluluk borcu sıfır — **breaking değişiklik güvenli ve tercih edilir**:

- Mevcut enum: `['today', 'week', 'month']` → yeni: `['today', 'yesterday', 'last7', 'last30', 'custom']`.
- Alias mapping yok (`week → last7`, `month → last30` reddedildi — alias 6 ay sonra kaldırmak ekstra iş; UX semantiği farklı: ISO hafta ≠ rolling 7 gün).
- Eski değerlerle gelen request → 400 VALIDATION_ERROR (`Invalid enum value`). Frontend tek seferde geçiş yapar.
- `custom` artık enum içinde (Amendment 1'de "yalnız `from`/`to` verilirse override" idi); `range='custom'` zorunluluğu `from`+`to` ile birlikte gelir (yukarıdaki refine).

Migration etkisi: `CategorySalesQuerySchema`, `UserPerformanceQuerySchema`, `AnomaliesQuerySchema` enum'u `['today', 'yesterday', 'last7', 'last30', 'custom']` ile değiştirilir. Endpoint kodu `getRangeWindow` çağrı sözleşmesi `resolveRangeWindow`'a göç eder (Karar A2.4).

#### Karar A2.4 — Window helper: single source of truth `resolveRangeWindow`

Yer: **`apps/api/src/utils/business-day.ts`** (mevcut dosyaya ek). `packages/shared-domain`'e taşınmaz — DB tarafı değil, API helper'ı; mevcut `getCalendarDayWindow` + `getRangeWindow` zaten burada. Amendment 1'de eklenen `getRangeWindow({kind:'range'|'explicit'})` yerini **`resolveRangeWindow`** alır:

```ts
export type RangeKind = 'today' | 'yesterday' | 'last7' | 'last30' | 'custom';

export interface ResolveRangeInput {
  range: RangeKind;
  from?: string;   // YYYY-MM-DD, sadece range='custom' için
  to?: string;     // YYYY-MM-DD, sadece range='custom' için
  tz: string;      // IANA TZ
  now?: Date;      // test injection, default new Date()
}

export interface RangeWindow {
  startUtc: Date;
  endUtc: Date;
}

export function resolveRangeWindow(input: ResolveRangeInput): RangeWindow;
```

**Davranış kontratı:**
- `today` → `getCalendarDayWindow(tz, now)` (mevcut helper).
- `yesterday` → `getCalendarDayWindow(tz, now)` sonucunu 24 saat geri kaydır (DST-aware: günü `day-1` yaparak `localMidnightToUtc` ile yeniden hesapla — basit `-86400000` yanlış olur).
- `last7` → start = `getCalendarDayWindow(tz, now-6gün).startUtc`, end = `getCalendarDayWindow(tz, now).endUtc`.
- `last30` → start = `getCalendarDayWindow(tz, now-29gün).startUtc`, end = `getCalendarDayWindow(tz, now).endUtc`.
- `custom` → `getCalendarDayWindow(tz, from).startUtc` + `getCalendarDayWindow(tz, to).endUtc`. Validasyon (from<=to, max 90 gün, ikisi de var) schema seviyesinde garanti.

Geriye uyumluluk: mevcut `getRangeWindow({kind:'range', range:'week'|'month'})` çağrıları detail endpoint'lerde — Karar A2.3 breaking ile `resolveRangeWindow`'a göç edilirken silinir. `getRangeWindow` export'u export'tan kaldırılır (tek-PR breaking, dış kullanıcı yok).

#### Karar A2.5 — Z/X endpoint'lere dokunma

`daily-close?date=YYYY-MM-DD` ve `snapshot?at=ISO8601` semantik olarak **tek-gün/tek-an** raporu — range mantığı uygulanamaz. Mevcut `DailyCloseQuerySchema` ve `SnapshotQuerySchema` korunur, değişmez. Bu Amendment 1 Karar A1.4 + A1.5 ile uyumlu.

#### Karar A2.6 — Custom range max 90 gün

Validation: `range='custom'` ve `(to - from) <= 90 gün`. Gerekçe:

- p95 latency hedefi (NFR <500ms) — küçük tenant 90 gün ≈ 10-25k siparişte güvenli; 1 yıl request'i index olmadan timeout riski.
- KVKK + CSV export (ADR-021) — 100k row cap ile uyumlu; 90 gün × ortalama günlük sipariş = MVP cap altında.
- 90 gün üstü ihtiyaç → ay-bazlı snapshot tablosu (v5.1 backlog, Amendment 1 Karar A1.3 zaten not).

90 gün aşılırsa 400 VALIDATION_ERROR; hata mesajı: `"custom range en fazla 90 gün olabilir"`.

#### Test stratejisi (Amendment 2)

**Unit testler** (`apps/api/src/utils/business-day.test.ts` ek):
- `resolveRangeWindow` × 5 preset × 2 TZ (Europe/Istanbul UTC+3, Pacific/Apia UTC+13 — dateline edge) = 10 test.
- `custom` range × edge case (from===to → 1 gün; from+89 gün to → 90 gün PASS; from+90 gün to → 91 gün FAIL).
- DST sınırı (Avrupa için `yesterday` clock-forward günü `getCalendarDayWindow(now-1day)` 23 saatlik gün — yine doğru window dönmeli).
- `last7` referans gün → start.endUtc - start.startUtc = 7 takvim günü (yine DST testi: 168±1 saat).

**Integration testler** (`apps/api/src/routes/reports/*.test.ts`):
- Her 8 KPI endpoint için 1 test: `?range=yesterday` + seed (dün satılan sipariş) → response.totalRevenueCents>0; `?range=today` → 0 (bugün seed yok).
- `?range=custom&from=2026-01-01&to=2026-04-01` → 91 gün → 400.
- `?range=custom&from=2026-01-02&to=2026-01-01` → 400 ("from <= to").
- `?range=custom` (from/to yok) → 400.
- Detail endpoint'lerde eski `?range=week` → 400 (breaking validation regression test).

**Toplam yeni test sayısı:** ~25–30 (unit ~12 + integration ~16).

#### Frontend implikasyon (Sprint 15 PR-2)

- `RangeFilter` component geri eklenir (`apps/web/src/components/reports/RangeFilter.tsx`). Sprint 14 PR-5b1 implementasyonunu git history'den restore et — değişiklik yok, yeni endpoint'ler artık destekliyor.
- Hook'lar (`useTodayRevenue`, `useOrderCount`, vs.) imza değişimi: `(args?: { range?: RangeKind; from?: string; to?: string })`. Default `today` ile geriye uyumlu.
- ADR-011 PageHeader Amendment 2026-05-12 ile uyumlu — `centerActions` slot'unda RangeFilter yerleşir.
- Detail endpoint hook'larında (`useCategorySales`, `useUserPerformance`, `useAnomalies`) eski `'week'`/`'month'` referansları kaldırılır; tüm hook'lar tek `RangeKind` tip imza kullanır.

#### Sonuçlar (Amendment 2)

- (+) Tek range enum → tüm 11 detail/KPI endpoint'inde uyumlu davranış. Frontend `RangeFilter` tek state ile tüm widget'ları yönetir.
- (+) Window helper tek dosyada (`resolveRangeWindow`) — DST/TZ logic tek yerde test edilir. Endpoint kodu cleaner (5 satır → 3 satır).
- (+) v3 paritesi (rolling "son N gün") + UX standardı (Adisyo/Toast pattern).
- (+) Breaking değişim (detail enum) tek frontend tüketicisi olmayan endpoint'ler için ZERO maliyet — alias borç yok.
- (+) Default `today` geriye uyumlu — mevcut 8 KPI istemcileri (dashboard widget'ları) sıfır breaking.
- (−) `getRangeWindow` → `resolveRangeWindow` rename + signature değişimi = tek-PR commit'i biraz kabarık (3 detail endpoint dosyası + 8 KPI endpoint dosyası + helper + test'ler ~14 dosya).
- (−) DST edge case (yıl içinde 2 gün) için ekstra test gerekir; yanlış kurulursa "dün" cevabı 1 saat kaymış görünür. resolveRangeWindow Intl-bazlı (`localMidnightToUtc`) → riski sınırlı ama test gerekli.
- (−) Custom range 90 gün cap — 91+ gün ihtiyacı olan kullanıcı bug raporlayabilir; v5.1 snapshot tablo planı bunu kapsar.

#### Açık DB / index ihtiyaçları

- `last7` / `last30` query'leri için `orders (tenant_id, status, created_at)` composite index (mevcut Migration 028 candidate) zaten kapsıyor — yeni migration gerekmez.
- Audit gerek: `payments (tenant_id, created_at)` index — `payment-distribution` endpoint `last30` ile EXPLAIN ANALYZE.

#### Cross-ref (Amendment 2)

- ADR-015 + Amendment 1 (rapor endpoint pattern, range semantiği)
- ADR-011 PageHeader Amendment 2026-05-12 (RangeFilter slot)
- ADR-021 (CSV export — 90 gün cap uyumlu)
- Sprint 14 PR-5b1 (silinen RangeFilter, restore kaynağı)
- charter Phase 3 madde 5 (rapor MVP listesi)

<!-- ADR-015 Amendment 2 Proposed (2026-05-12, Sprint 15 PR-1). 6 karar: tek range enum (today/yesterday/last7/last30/custom), 8 KPI endpoint range desteği, detail endpoint enum migration (breaking, alias yok), resolveRangeWindow helper (business-day.ts), Z/X dokunulmaz, custom max 90 gün. -->

---

### Amendment 3 (2026-05-13, Session 61 — Anomaly endpoint scope: cancel + void + comp)

- **Durum**: Accepted
- **Tarih**: 2026-05-13

#### Bağlam

`GET /reports/anomalies` Sprint 14 PR-2c'de **cancel-only** olarak kapatıldı (anomalies.ts:26 yorum: "MVP scope: CANCEL-ONLY. void + comp domain emit'leri henüz YOK"). Schema 3 tipi destekliyor (`AnomalyDetailSchema.type ∈ ['cancel','void','comp']`), ama compute fonksiyonu yalnız `audit_logs.event_type='order.cancelled'` + `orders.status='cancelled'` sorguluyor. Response: `voidCount:0, compCount:0` sabit.

Mevcut durumda iki gerçek var:

1. **`order_items.is_comped` kolonu mevcut ve aktif kullanımda** (Migration 000_init.sql:290). Toggle endpoint `PATCH /orders/:orderId/items/:itemId { isComped: boolean }` admin/cashier'a açık (orders.ts:1133, ADR-013 §9.2). **Ama bu toggle audit yazmıyor** (orders.ts:1109-1175 incelendi — `writeAudit` çağrısı yok, silent boolean update). Yani: ikram veri olarak diskte var, sorgulanabilir; event olarak yok.
2. **`order_status` enum'a `'void'` eklenmiş** (Migration 001:10), repository terminal-status listesinde yer alıyor. **Ama hiçbir endpoint void status'a geçiş yapmıyor** — emit eden domain endpoint v5 MVP'de YOK. Sadece schema/enum hazır, future-proof.

v3 paritesi (`docs/v3-reference/domain-rules.md:49`, `modules.md:612, 1028`): kalem-bazlı ikram (`is_comped` + `comp_reason`) v3'te kesin; sipariş-bazlı ikram v3'te belirsiz/doğrulanmamış. v3 raporlarında "iptal–refund–ikram denetimi" var (Amendment 1 §10 ile aynı pozisyon). v5'te `comp_reason` kolonu YOK — v3'ten gelmemiş, ADR'lerde eklenmemiş.

Sprint 14 raporlar UI'ı (PR-5) anomaly kartını gösteriyor ama yalnız iptal sayılarını çiziyor; **ikram (comp) sayacı her zaman 0**. Müdür ekranında "Bugün 2 iptal, 0 ikram" yazıyor ama kasiyer aslında 3 kalemi ikram etmiş olabilir → **rapor yanlış**. void için durum farklı: emit yok, beklenti yok, 0 doğru cevap. comp için 0 yanlış cevap.

Bu Amendment cancel-only kısıtını kaldırıp anomaly endpoint scope'unu **cancel + comp + void (future-proof)** üçlüsüne genişletir. Yeni domain endpoint AÇILMAZ; sadece rapor sorgu kapsamı genişler.

#### Karar A3.1 — Scope: cancel + comp + void (rapor okuma, domain emit eklenmez)

Anomaly endpoint compute() fonksiyonu **3 tip** üretir:

- **cancel** (mevcut, değişmez): `audit_logs.event_type='order.cancelled'` join `order_items` → SUM(total_cents). `reason` audit payload'tan.
- **comp** (yeni): `order_items.is_comped=true` doğrudan DB sorgusu (audit event YOK olduğu için tek mümkün kaynak). Her ikram-edilmiş item **1 satır** üretir (item-level granularity, order-level grup değil — Karar A3.4).
- **void** (yeni, future-proof): `orders.status='void'` doğrudan DB sorgusu. Bugün 0 satır döner (emit eden endpoint yok), ileride `PATCH /orders/:id { status:'void' }` endpoint açıldığında otomatik dolar.

Yeni `PATCH /orders/:id { status:'void' }` endpoint AÇILMAZ — bu ayrı bir domain feature (sipariş-iptal sonrası muhasebe-dışı silme). v5.1 backlog'a aktarılır (Karar A3.7). Anomaly endpoint sadece **rapor okuma** scope'unda; yeni domain emit eklemez.

**Neden ADR-015 Amendment (ADR-014 değil):** ADR-014 ödeme akışı/Mod A/B bağlamı. Anomaly endpoint pure RAPORLAMA — sorgu okur, agregat döner. Yeni mutasyon eklenmiyor, yeni domain event açılmıyor. Scope ADR-015'in (rapor endpoint topolojisi) doğal uzantısı; ADR-014'e iliştirmek yanlış kategorize olur.

#### Karar A3.2 — comp veri kaynağı: DB direkt (audit YOK)

`order_items WHERE is_comped=true` doğrudan sorgulanır. Audit event çıkarmak (örn. `order_item.comped` yeni event_type) v5 MVP scope'unun dışında çünkü:

- Yeni event_type tasarımı domain işi (audit format, payload schema, version, replay senaryosu) — ADR-014/§domain'in genişlemesi.
- Mevcut PATCH endpoint'i değiştirmek (audit yazacak şekilde) **yeni audit yazımı** demek — ADR-005 audit subsystem'i etkiler, geriye dönük replay testleri gerekir.
- v5.1'de comp_reason kolonu + audit event birlikte gelmesi daha temiz (tek migration + tek ADR amendment).

**Bugünkü kısıt:** DB direkt query yaklaşımı 2 limit getirir:
- (a) `occurredAt` = `order_items.updated_at` (item satırı son güncellenme); item'ın ne zaman ikram edildiği değil (item not değişimi de bu kolonu günceller). **Tolerans:** comp toggle dışında item update sık değil (status değişimi ayrı kolon, note nadir); operatör için "yaklaşık" anlamlı kabul edilir.
- (b) `actorUserId` = NULL döner (kim ikram etti bilinmiyor; item'ı oluşturan ≠ ikramı yapan). Mevcut schema `actorUserId: z.string().uuid().nullable()` → null değer schema-uyumlu.

Bu kısıtlar response'ta NOT olarak gizlenmez; v5.1 audit event eklenince hem `occurredAt` (audit_logs.created_at) hem `actorUserId` (audit_logs.actor_user_id) gerçek değerle dolar. **Hangi alanlarda ne döndüğü** Amendment 3 kapsamında dokümanteler (Karar A3.5).

**Önbilgi düzeltme (2026-05-13, Session 61 code-implement sırasında):**

Amendment 3 ilk yazıldığında `order_items.updated_at` kolonunun mevcut olduğu varsayıldı. **Generated.ts doğrulaması: kolon YOK** (`000_init.sql:280-295` + Migration 019/020/021 hiçbiri eklemiyor; `orders`'da var, `order_items`'da yok). Düzeltme: **Migration 035 prereq olarak eklendi:**

- **Dosya:** `packages/db/migrations/035_order_items_updated_at.sql`
- **İçerik:** `ALTER TABLE order_items ADD COLUMN updated_at TIMESTAMPTZ NOT NULL DEFAULT now()` + backfill `UPDATE order_items SET updated_at = created_at` (mevcut satırlar `created_at` zamanına çekilir; comp anomaly yaklaşıklığı korunur) + `BEFORE UPDATE` trigger `order_items_set_updated_at` `set_updated_at()` fonksiyonunu çağırır (`000_init.sql:35` mevcut function, orders pattern paritesi).
- **Domain emit değil** — yalnız audit kolonu eklemesi. `is_comped` toggle (`PATCH /orders/:id/items/:itemId`) sonrası kolon otomatik güncellenir.
- **Kapsam kilidi:** Migration 035 Amendment 3'ün doğrudan prereq'idir — yeni feature değil, mevcut kararın doğru çalışması için DB gap kapatması.

#### Karar A3.3 — void veri kaynağı: DB direkt (future-proof)

`orders WHERE status='void'` doğrudan sorgulanır. cancel ile aynı pattern (order-level grup, SUM(items.total_cents)). Bugün 0 row döner ama query çalışır → ileride emit endpoint açıldığında **kod değişikliği gerekmez**. 

void satırı için:
- `occurredAt` = `orders.updated_at` (status='void' güncellemesinin zamanı; status değişimi tek DB write olduğu için kolon güvenli).
- `actorUserId` = NULL (mevcut schema'da `orders.cancelled_by_user_id` benzeri kolon yok — v5.1'de eklenecek).
- `reason` = NULL (`orders.void_reason` kolonu yok; v5.1).
- `amountCents` = `SUM(order_items.total_cents)` (cancel ile bit-identical).

#### Karar A3.4 — comp granularity: item-level satırlar (order-level grup değil)

Bir sipariş içinde 3 kalem ikram edildiyse anomaly detail array'inde **3 satır** döner (aynı `orderId`, farklı `amountCents`). Order-level grup yapılmaz çünkü:

- v3 paritesi (`modules.md:612`): "Toplam hesabında is_comped kalemler atlanır — fiş/raporda görünür ama tutara katılmaz." v3 fiş bazlı, kalem bazlı — gruplamadan listeler.
- Operasyonel sorgu: müdür "Hangi kalem ikram edildi?" sorar (ürün adı raporun bir sonraki versiyonunda eklenebilir), "Sipariş bazında toplam kaç TL ikram?" değil.
- summary.compCount = **kalem sayısı** (toplam ikram-item adedi, sipariş adedi değil). cancel ile asimetri var (cancelCount = order adedi) ama bu kabul: cancel order-level event, comp item-level domain.
- totalLossCents = cancel-toplam + void-toplam + comp-toplam (item-level toplam, üç tip aritmetik olarak toplanır).

**Edge:** Aynı order'da hem `status='void'` hem `is_comped=true` item'ler varsa → **çift satır** döner (1 void row order-level + N comp row item-level). Mantıken void = sipariş silinmiş, içindeki ikramlar ayrı sayılmaz. **Karar:** void satırı bu durumda comp satırlarını **bastırmaz** çünkü void semantiği belirsiz (henüz emit yok). v5.1'de void emit eklenince: void row varsa o order'ın comp row'larını filtrele (mutex). Bugün için dual-row toleranslı (0 row dönecek zaten).

#### Karar A3.5 — Response field semantiği (alan-bazlı dolum)

Mevcut `AnomalyDetailSchema` 6 field (type/orderId/amountCents/reason/occurredAt/actorUserId). Üç tip için doluş matrisi:

| Field | cancel | comp | void |
|---|---|---|---|
| `type` | `'cancel'` | `'comp'` | `'void'` |
| `orderId` | audit_logs.entity_id | order_items.order_id | orders.id |
| `amountCents` | SUM(items.total_cents) order-level | item.unit_price_cents × quantity (=total_cents) | SUM(items.total_cents) order-level |
| `reason` | audit_logs.payload→>'reason' | NULL (v5'te comp_reason kolonu yok) | NULL (orders.void_reason kolonu yok) |
| `occurredAt` | audit_logs.created_at | order_items.updated_at | orders.updated_at |
| `actorUserId` | audit_logs.actor_user_id | NULL (audit event yok) | NULL (orders.cancelled_by_user_id benzeri yok) |

Schema değişmez (Sprint 14'te 3 tipe hazırdı). CSV export `csvSpec` değişmez — `reason` ve `actor_user_id` NULL field'ları zaten boş string olarak basılıyor (`format-csv` helper davranışı, ADR-021).

Summary güncellenir:
- `cancelCount` = mevcut (orders.status='cancelled' DISTINCT count)
- `compCount` = **yeni** (order_items.is_comped=true COUNT — item adedi)
- `voidCount` = **yeni** (orders.status='void' DISTINCT count)
- `totalLossCents` = SUM(cancel) + SUM(comp items) + SUM(void) tek alan (üç kaynağı toplar)

#### Karar A3.6 — RBAC + range + format=csv değişmez

- RBAC: admin + cashier ALLOW (mevcut Amendment 1 §A1.2 ve route auth değişmez)
- Range: tüm 5 preset + custom (Amendment 2'den miras)
- `?format=csv`: çalışır, satırlar yeni tipleri içerir (ADR-021 toCsv map'i 3 tipi de basıyor zaten)
- 100k row cap (ADR-021 REPORT_TOO_LARGE): item-level comp satırları cap'i hızlandırabilir → 100k geçilirse 413 (yine ADR-021)

#### Karar A3.7 — Scope-dışı (v5.1 backlog'a)

Aşağıdaki konular bu Amendment kapsamı **dışında**, v5.1 backlog'a aktarıldı:

1. **`order_items.is_comped` toggle audit event** (`event_type='order_item.comped'`, payload before/after + comp_reason) — comp anomaly satırlarında `actorUserId` + `occurredAt` doğru kaynaklı hale gelir.
2. **`comp_reason` kolonu** (`order_items` üzerine TEXT NULL) + UI alanı — v3 paritesi.
3. **`PATCH /orders/:id { status:'void' }` endpoint** — admin/cashier, void_reason zorunlu, audit event_type='order.voided'.
4. **`orders.void_reason` + `orders.voided_by_user_id` kolonları** — void anomaly satırlarında `reason` ve `actorUserId` dolması için.
5. **Anomaly endpoint ürün-adı join'i** — comp satırlarında "Hangi ürün ikram?" görünür (mevcut schema'ya `productName` field eklemek gerekir, Amendment 4).
6. **void emit edildiğinde comp suppression** (Karar A3.4 edge case).

Bu maddeler `.claude/memory/scratchpad.md`'e açık soru olarak işlenir.

#### Sonuçlar (Amendment 3)

- (+) Rapor doğruluğu: müdür ekranı bugün "ikram = 0 (yanlış)" yerine gerçek ikram sayısını ve tutarını gösterir.
- (+) Schema breaking yok — `AnomalyDetailSchema.type` 3 değeri zaten kabul ediyor; sadece response'ta yeni satırlar görünür.
- (+) v3 paritesi tamam: kalem-bazlı ikram raporda görünür.
- (+) void future-proof: emit endpoint v5.1'de eklendiğinde rapor otomatik dolar (yeni Amendment gerekmez).
- (+) Yeni domain endpoint açılmadı — kapsam kilidi korundu (CLAUDE.md MVP scope).
- (−) comp `actorUserId` + `occurredAt` yaklaşık dönüyor (audit event olmadığı için). v5.1 audit event eklenince netleşir; bu Amendment'ta açıkça not.
- (−) comp item-level granularity → aynı order'dan çoklu satır; CSV row sayısı büyür (100k cap önemi artar). Big-tenant tehlikesi MVP kapsamında değil.
- (−) totalLossCents 3 kaynağı toplayan tek alan → drill-down isteyen kullanıcı için summary'de tip-ayrımı yok. Detail array zaten tip-ayrımlı; summary aritmetik toplam yeterli MVP için.

#### Test stratejisi (Amendment 3)

**Integration testler** (`apps/api/src/__tests__/reports.test.ts` ek):

- Seed: 1 cancelled order (1 item, 50 TL) + 1 voided order (2 item, 30+40 TL) + 1 active order with 2 comp items (10 + 20 TL) → detail rows = 1 cancel + 1 void + 2 comp = **4 satır**, summary: cancelCount=1, voidCount=1, compCount=2, totalLossCents = 5000+7000+1000+2000 = **15000**.
- Empty window: 3 tip de 0 → detail=[], summary all-zero.
- Range filtresi: comp item'ı window dışına çıkarsa → 0 satır (order_items.updated_at filter).
- CSV export: 4 satırın 3 farklı type değeri içerdiği doğrulanır (`type` kolonu).
- Mevcut "cancel-only" regression testi (Sprint 14 PR-2c'den) → 1 cancel + 0 comp + 0 void → 1 satır, hâlâ PASS.
- RBAC regression: waiter 403 (Sprint 14 mevcut), schema değişmediği için aynı.

**Toplam yeni test sayısı:** ~6-8 (cancel-only regression hâlâ PASS, ek tipler için 4-5 yeni testcase + edge).

#### Implementer talimatları

1. **`apps/api/src/routes/reports/anomalies.ts`** — compute() içinde:
   - Mevcut cancel sorgusunu KORU.
   - Yeni comp sorgusu: `order_items` from + join orders + `where is_comped=true and tenant_id=$tid and updated_at in window`. SELECT: order_id, updated_at as occurred_at, total_cents as amount_cents, NULL as reason, NULL as actor_user_id. type='comp' map.
   - Yeni void sorgusu: `orders where status='void' and tenant_id and updated_at in window` + items SUM. type='void' map.
   - Summary: 3 ayrı COUNT/SUM birleşik; totalLossCents = cancel_loss + comp_loss + void_loss.
   - Detail array: 3 array concat + occurredAt DESC sort.
2. **`packages/shared-types/src/reports.ts`** — schema değişmez. anomalies.ts top-doc comment güncelle (cancel-only → 3 tip).
3. **csvSpec değişmez** — toCsv mevcut map 3 tipi zaten basıyor.
4. **Test**: `apps/api/src/__tests__/reports.test.ts` — ~6 yeni testcase, seed 3 tip + edge.
5. **Frontend dokunma yok** — Sprint 14 PR-5 anomaly kartı zaten 3 tipi gösterecek hazır; sadece backend gerçek değer dönmeye başlayınca otomatik dolacak.

#### Cross-ref (Amendment 3)

- ADR-013 §9.2 (comp toggle RBAC — admin/cashier only)
- ADR-014 §12 (comp/void domain bağlamı — bu Amendment domain emit eklemez, sadece rapor okur)
- ADR-015 + Amendment 1 (rapor endpoint pattern) + Amendment 2 (range)
- ADR-021 (CSV export — toCsv 3 tipi basıyor)
- v3 reference: `domain-rules.md:49`, `modules.md:612, 1028`
- Migration 000_init.sql:290 (`is_comped`), Migration 001:10 (void enum)

<!-- ADR-015 Amendment 3 Accepted (2026-05-13, Session 61). 7 karar: scope=cancel+comp+void / comp DB-direct query / void DB-direct future-proof / item-level comp granularity / field-by-field doluş matrisi / RBAC+range+CSV değişmez / 6 madde v5.1 backlog. Domain emit eklenmez, sadece rapor okuma kapsamı genişler. Merged in PR #158 (sha `6442822`, 2026-05-13) — Migration 035 + anomalies.ts 3 sorgu birleşik + reports.test 6 yeni integration test. -->

### Amendment 5 (2026-07-15, Session 96) — Gün-sınırı tutarlılığı: Z-raporu pencere kaynağı `store_date` + order_no sayacı aynı-kaynak (R7-TZ-12/13)

> Amendment 4 numarası v5.1 anomaly-audit-okuma işine rezerve (yukarıda §A3.7 forward-ref); bu amendment 5 olarak alındı.
> Denetim bulguları: **R7-TZ-12** (daily-close gelir `orders.created_at` / ödeme-dökümü+saatlik `payments.created_at` → geç kapanan masada `totalRevenueCents` ↔ `paymentBreakdown` uyuşmaz) + **R7-TZ-13** (`order_no_counters.business_date` JS-hesaplı `params.storeDate`, `orders.store_date` DB-trigger-hesaplı → gece yarısı ırkında sayaç günü ≠ rapor günü).

**Kararlar:**

1. **K1 — Z-raporu (daily-close) pencere kaynağı = `orders.store_date`.** `computeDailyCloseAggregate`'in 5 sorgusunun tümü `o.store_date = :date` filtreler; ödemeler (breakdown + hourly) **siparişinin iş-gününe** atfedilir (`p.created_at` penceresi kalkar; `p.voided_at IS NULL` ADR-033 filtresi korunur). Sipariş-sorguları için `store_date = D` ⟺ `created_at ∈ [günbaşı(D), günsonu(D))` birebir aynı küme (trigger aynı tz-matematiği; denklik Migration 026 sonrası yazılan satırlar için — prod go-live'da sıfırdan bootstrap edildiğinden tüm prod verisi kapsam içinde) → davranışsal fark YALNIZ gece-yarısı-sarkan ödemelerde; `SUM(revenue) == SUM(paymentBreakdown)` invariantı gün-sınırında korunur.
2. **K2 — X-raporu (snapshot) DEĞİŞMEZ.** `[günbaşı(at), at)` zaman-kesiti semantiği kendi içinde tutarlıdır (sağ kenar timestamp, gün değil). Motor iki moda ayrılır: `window: { kind:'businessDay'; date } | { kind:'timeRange'; startUtc; endUtc }` — Z businessDay, X timeRange. **Not:** X-raporunda `SUM(revenue)==SUM(payments)` invariantı GARANTİ EDİLMEZ (gece-sarkan ödemeler kesit kenarlarında ayrışabilir); invariant yalnız Z (businessDay) modundadır.
3. **K3 — order_no sayacı tarih kaynağı = DB (tx-içi SQL).** `createTx` sayaç upsert'i `business_date`'i `store_date(now(), 0, tenant_tz)` ile **tx içinde SQL'de** hesaplar — repo'daki takeaway-create sitesinin (orders.ts ~1199) MEVCUT deseni; PG `now()` tx-sabiti olduğundan trigger'ın kullandığı `created_at` ile aynı âna kilitlenir → ayrışma yapısal olarak imkânsız. `CreateOrderParams.storeDate` parametresi KALDIRILIR (tek tüketicisi sayaçtı; route'taki `todayStoreDate` hesabı düşer). Insert'e explicit `store_date` verilmeye devam edilebilir ama otorite trigger'dır.
4. **K4 — void→reopen köşesi:** D gününün siparişi D+n'de void→reopen→re-pay edilirse yeni ödeme D'nin Z-raporuna düşer (sipariş-günü atfı). Invariant öncelikli; kasa-fiziksel sapma ADR-033 dünyasında bilinçli kabul.
5. **K5 — hourly bucket saati `p.created_at AT TIME ZONE tz` kalır** (görüntü gerçeği): 00:10'daki ödeme D gününün `hour=0` kovasında görünür — dürüst gösterim, yorum satırıyla belgelenir. (Sonuç: hour=0 kovası D'nin başındaki VE sonundaki gece-yarısı ödemelerini birlikte içerir; SUM invariantı etkilenmez.)
6. **K6 — kapsam sınırı:** diğer rapor endpoint'leri (today-revenue, hourly-revenue, payment-distribution, ...) kendi içlerinde tutarlı `created_at` penceresi kullanır — DOKUNULMAZ (cerrahi sınır). Z-raporu ile aralarındaki gün-sınırı mikro-farkı kabul; gerekirse v5.1'de aynı desene çekilir. ⛔ **SUPERSEDED → Amd7 (2026-08-10):** "kendi içlerinde tutarlı" varsayımı kod-denetimiyle YANLIŞLANDI (endpoint'ler arası eksen ayrışması gerçek); Amd7 tüm range-tabanlı raporları `orders.store_date`'e taşır.
7. **K7 — index:** `store_date` sorguları `UNIQUE(tenant_id, store_date, order_no)` prefix'ini kullanır; Migration 047 `(tenant_id, created_at)` index'i diğer raporlar için yerinde kalır. Migration GEREKMEZ.
8. **K8 — kontrat:** `DailyCloseResponseSchema` değişmez; `windowStart/windowEnd` alanları nominal tz-gün penceresini basmaya devam eder (değerler aynı; etiket ile sorgu günü TEK `now` kaynağından türer — gate AMD5-KR-02).
9. **K9 — geçersiz tarih:** regex'ten geçen ama takvim-dışı `date` (örn. `2026-13-99`) artık **400 VALIDATION_ERROR** (eski davranış sessiz Date-normalize idi). Kullanıcı-görünür tek kontrat değişikliği budur.
10. **K10 — DATE bağlama TZ-bağımsızlığı (gate SQL-TZ-01):** `businessDay.date` pg'ye **`YYYY-MM-DD` STRING + `::date` cast** olarak bağlanır — JS `Date` bağlaması node-postgres'te süreç-TZ'siyle serialize edilir; UTC-batısı host'ta Z-raporu sessizce D-1 okurdu. (Aynı desenin pre-existing kullanımı — GET /orders `storeDate` liste-filtresi — kapsam dışı; ayrı sertleştirme işi.)

**Reddedilenler:** (a) ödemeyi kendi gününe yazmak — iki günün de invariantını kırar; (b) tüm raporları store_date'e taşımak — kapsam patlaması, TZ-12 yalnız Z-raporu-içi tutarsızlık; (c) sayaç için JS-Date senkronizasyonu — iki saat kaynağı kaldıkça ırk kapanmaz, DB-tek-kaynak yapısal çözüm.

<!-- ADR-015 Amendment 5 Accepted (2026-07-15, Session 96) — ana-context (ultracode Workflow-gate ile doğrulanacak); R7-TZ-12/13 fix'i; kod: daily-close-aggregate.ts window-union + daily-close.ts businessDay + snapshot.ts timeRange (davranış aynı) + repositories/orders.ts createTx sayaç SQL-store_date + CreateTxParams.storeDate kaldırıldı; kırmızı-test: 23:50/00:10 ödeme-atfı + sayaç-gün-ayrışması -->

---

### Amendment 6 (2026-07-28, Session 106) — CSV export admin-only (KVKK minimizasyonu, R7-AZ-01)

> Denetim bulgusu R7-AZ-01 (Blok 7, S91): 12 rapor route'unun tümü `authorize(['admin','cashier'])` ile hem JSON görünüm hem `?format=csv` export'unu AYNI yetkiyle veriyordu. `user-performance` personel adı+rol+kişi-bazlı ciro (KVKK-hassas) verisini kasiyerin diskine/USB'sine/e-postasına kalıcı dosya olarak çıkarabiliyordu. Ürün sahibi kararı (S106): **CSV yalnız admin; ekran görünümü (JSON) admin+cashier'da değişmeden kalır.**

**Kararlar:**

1. **K1 — Tek nokta:** tüm 12 route ortak `withCsvFormat` sarmalayıcısını (`apps/api/src/utils/csv-format-handler.ts`) kullanıyor — `authorize(['admin','cashier'])` route seviyesinde JSON görünümü için KALIR (değişmez), CSV-özel kısıt sarmalayıcının İÇİNE eklenir. 12 route dosyasının hiçbirine dokunulmaz (cerrahi, tek dosya).
2. **K2 — Davranış:** `format=csv` + `req.user.role !== 'admin'` → **403 `AUTH_FORBIDDEN`** (`compute()` çağrılmadan, `writeAudit` çağrılmadan — yetkisiz istek için gereksiz DB/sorgu maliyeti yok, erken red). `format` yoksa veya JSON path'inde davranış TAMAMEN AYNI (cashier ekranda görmeye devam eder).
3. **K3 — Kapsam:** `open-orders-total.ts` zaten CSV desteklemiyor (K6, ADR-026 Amd5) — bu Amendment'tan etkilenmez. `anomalies`, `average-bill`, `category-sales`, `closed-orders`, `daily-close`, `hourly-revenue`, `order-count`, `payment-distribution`, `recent-orders`, `snapshot`, `today-revenue`, `top-selling`, `user-performance` — 12 route'un tümü tek merkezi noktadan kapsanır.
4. **K4 — Migration YOK.** RBAC daraltma yalnız kod-seviyesinde (permission matrisi genişlemez, mevcut `authorize` dizileri değişmez); yeni bir `Action` türü eklenmez (mevcut `reports.run`/`reports.read` ayrımı yeterli değildi çünkü ikisi de zaten aynı satırdaydı — CSV-özel kontrol matris dışında, doğrudan handler'da).
5. **K5 — Test:** her route için (a) admin CSV → 200, (b) cashier CSV → 403 `AUTH_FORBIDDEN`, (c) cashier JSON (format yok) → 200 (regresyon-yok kanıtı — cashier ekran erişimi bozulmadı).

**Reddedilenler:** (a) yeni `reports.export` permission action'ı eklemek — matris zaten route'larda enforce edilmiyor (API-AZ-01, ayrı kayıtlı mimari borç), yeni bir aksiyon eklemek matrisi büyütür ama gerçek kontrolü değiştirmez; (b) her route'a ayrı ayrı kontrol eklemek — 12 dosyada tekrar, `withCsvFormat` tam bu tekrarı önlemek için var.

<!-- ADR-015 Amendment 6 Accepted (2026-07-28, Session 106) — R7-AZ-01 fix; kod: csv-format-handler.ts withCsvFormat içine admin-only guard (format==='csv' && role!=='admin' → 403 AUTH_FORBIDDEN, compute/audit öncesi erken red); 12 route dosyasına dokunulmadı (tek merkezi nokta); migration yok -->

---

### Amendment 7 (2026-08-10, Session 111) — Rapor gün-penceresi TEK EKSEN: tüm range-tabanlı endpoint'ler `orders.store_date` (Amd5 K6 supersede) + anomalies özet↔detay birleşimi

- **Durum**: Accepted (2026-08-10, İlhan onayı — implementer'a devredildi)
- **Tarih**: 2026-08-10
- **İlişki**: ADR-015 Amd2 (`resolveRangeWindow` tek pencere kaynağı) · Amd5 K1/K2/K5/K8/K10 (store_date deseni, `::date` bağlama) · Amd5 **K6 SUPERSEDE** · ADR-033 (`payments.voided_at IS NULL` filtresi — DEĞİŞMEZ)
- **Denetim etiketleri**: **R11-TZ-01** (BLOCKER — cross-endpoint pencere ekseni ayrışması) · **R11-TZ-02** (HIGH — `anomalies` özet↔detay pencere kaynağı farkı)

#### A7.1 — Bağlam: mevcut eksen envanteri (kod-doğrulanmış, 2026-08-10)

`resolveRangeWindow` (`apps/api/src/utils/business-day.ts:142`) **merkezidir** — 12 route aynı helper'ı çağırır ve aynı `[startUtc, endUtc)` UTC-instant çiftini alır. Tutarsızlık pencerenin **hesabında** değil, her route'un o pencereyi **hangi kolona uyguladığında**:

| Route | Pencere ekseni (bugün) | Amd7 sonrası |
|---|---|---|
| `today-revenue.ts:59` | `orders.created_at` | `orders.store_date` |
| `order-count.ts:56` | `orders.created_at` | `orders.store_date` |
| `average-bill.ts:57` | `orders.created_at` | `orders.store_date` |
| `top-selling.ts:67` | `o.created_at` | `o.store_date` |
| `recent-orders.ts:69` (+`:80` count) | `o.created_at` | `o.store_date` |
| `category-sales.ts:92` (JOIN ON) | `o.created_at` | `o.store_date` |
| `user-performance.ts:87` (sipariş bloğu) | `o.created_at` | `o.store_date` |
| `user-performance.ts:130` (ödeme bloğu) | **`p.created_at`** | `o.store_date` (join) |
| `payment-distribution.ts:69` | **`p.created_at`** | `o.store_date` (join) |
| `hourly-revenue.ts:70` | **`p.created_at`** | `o.store_date` (join) |
| `closed-orders.ts:77/124` | **`MAX(payments.created_at)`** (`paid_at` türev) | `o.store_date` (pencere); `paid_at` sıralama/gösterim olarak KALIR |
| `anomalies.ts:112` (cancel+void özeti) | `o.created_at` | `o.store_date` |
| `anomalies.ts:127` (comp özeti) | **`order_items.updated_at`** | `o.store_date` (join) |
| `anomalies.ts:163` (cancel detayı) | **`audit_logs.created_at`** | `o.store_date` (join) |
| `anomalies.ts:195` (void detayı) | `o.created_at` | `o.store_date` |
| `anomalies.ts:210` (comp detayı) | **`order_items.updated_at`** | `o.store_date` (join) |
| `daily-close-aggregate.ts` (Z) | `o.store_date` (Amd5) | değişmez |
| `snapshot.ts` / `daily-close-aggregate` timeRange (X) | `created_at` kesiti (Amd5 K2) | **değişmez** (K5) |
| `open-orders-total.ts` | pencere YOK (canlı açık adisyon) | **değişmez** (K5) |

**Somut hasar 1 (R11-TZ-01):** 23:50'de açılan, 00:10'da ödenen masa → "bugünkü ciro" (sipariş ekseni) D gününe, "bugünkü ödeme dağılımı" + "saatlik ciro" + "kapanan adisyonlar" (ödeme ekseni) D+1 gününe yazar. Dashboard'ın iki paneli aynı parayı iki farklı güne koyar; `user-performance` bunu **tek endpoint içinde** yapar (siparişleri D'den, ödemeleri D+1'den okuyup aynı satırda gösterir) — denetimin listelemediği, envanterde çıkan ek bulgu.

**Somut hasar 2 (R11-TZ-02):** D gününde açılıp D+1'de iptal edilen sipariş `anomalies` **özetinde sayılır** (`o.created_at`) ama **detay listesinde yoktur** (`al.created_at`) → "5 iptal var" der, 4 satır listeler. Ayrıca comp ekseni `order_items.updated_at`'tir; bu kolon `updated_at` bump-trigger'ıyla **her** satır güncellemesinde ilerler → ikram anının kanıtı DEĞİLDİR (bugün ikram edilip yarın not eklenen kalem yarına kayar).

**Denetim özetine düzeltme:** brief `closed-orders.ts`'i sipariş-ekseni olarak listeliyordu; kod ödeme-ekseni (`MAX(payments.created_at)`) kullanıyor. `user-performance.ts`'in karma ekseni ise brief'te hiç yoktu.

#### A7.2 — Kararlar

1. **K1 — Tek eksen: `orders.store_date`.** Range-tabanlı TÜM rapor sorguları pencereyi `o.store_date BETWEEN :startDate AND :endDate` (kapalı aralık, `DATE`) ile kurar. Gerekçe: `store_date` DB-trigger-populated (`populate_order_store_date`, Migration 026/028) + **append-only guard**'lı (000_init.sql:94) tek otoritedir; `created_at` ise sorgu-anında TZ matematiği gerektiren türev. "Para hangi güne yazılır" sorusunun tek cevabı **siparişin iş-günü**dür (Amd5 K1 ile aynı ilke — artık Z-raporuna özel değil, sistem-geneli).
2. **K2 — Merkezi helper genişler, route'lar hesap yapmaz.** `resolveRangeWindow` dönüşüne **`startDate: string; endDate: string`** (`YYYY-MM-DD`, `endDate` DAHİL) eklenir; mevcut `startUtc/endUtc` alanları **kalır** (etiket + X-raporu + non-range tüketiciler için). Beş preset'in tümü (today/yesterday/last7/last30/custom) zaten tam-takvim-günü hizalıdır → kapalı tarih aralığına **kayıpsız** çevrilir. DST-aware yol (`getCalendarDayByOffset`) tek kaynak olarak korunur; yeni tarih string'i aynı Y/M/D parçalarından türetilir, `startUtc`'den geri-hesaplanmaz (süreç-TZ sızıntısı yasağı).
3. **K3 — Bağlama biçimi (Amd5 K10 deseni ZORUNLU):** tarihler pg'ye **`YYYY-MM-DD` STRING + `::date` cast** olarak bağlanır (`sql\`${startDate}::date\``). JS `Date` bağlaması node-postgres'te süreç-TZ'siyle serialize olur → UTC-batısı host'ta rapor sessizce D-1 okur. Bu, Amd5'in yalnız Z-raporunda uyguladığı sertleştirmenin tüm raporlara yayılmasıdır (brief'in talebi).
4. **K4 — Ödeme-bazlı raporlar `orders`'a JOIN eder; `payments` tablosuna `store_date` kolonu EKLENMEZ. → MIGRATION YOK.** `payment-distribution`, `hourly-revenue`, `closed-orders`, `user-performance` ödeme bloğu: `payments p JOIN orders o ON o.id = p.order_id AND o.tenant_id = p.tenant_id`, pencere `o.store_date` üzerinde. `payments (tenant_id, order_id)` index'i (000_init.sql:451) zaten var; `daily-close-aggregate.ts:127` bu joini Amd5'ten beri koşuyor (kanıtlı desen). ADR-033 `p.voided_at IS NULL` filtresi her sorguda AYNEN kalır.
5. **K5 — Kapsam dışı (dokunulmaz):** (a) `snapshot` / X-raporu `timeRange` modu — sağ kenarı **timestamp**tır (gün değil), tarih aralığına çevrilemez, Amd5 K2 geçerli; (b) `open-orders-total` — canlı açık adisyon, pencere yok; (c) `daily-close-aggregate` businessDay modu — zaten hedef durumda; (d) `GET /orders` liste filtresi ve rapor-dışı sorgular.
6. **K6 — `anomalies` özet↔detay TEK KAYNAK: `o.store_date`.** Altı sorgunun (3 özet + 3 detay) tümü aynı eksene çekilir; `comp` sorguları `order_items oi JOIN orders o` ile pencerelenir, `cancel` detayı `audit_logs al JOIN orders o ON o.id = al.entity_id AND o.tenant_id = al.tenant_id` ile. Sonuç: **özet sayısı = detay satır sayısı** yapısal invariant olur (bugün değil). Reddedilen alternatif (olay-anı ekseninde birleştirme) K12'de.
7. **K7 — `occurredAt` DEĞİŞMEZ, ama anlamı belgelenir.** Detay satırlarındaki `occurredAt` **gerçek olay anını** göstermeye devam eder (`al.created_at` / `o.updated_at` / `oi.updated_at`) — Amd5 K5'in "görüntü gerçeği" ilkesi. Kabul edilen sonuç: bir satırın `occurredAt`'i rapor penceresinin DIŞINDA olabilir (D gününün siparişi D+1'de iptal edildiğinde). Bu kafa karışıklığı bugünküyle aynı değil, **daha az**: bugün satır ya kayboluyor ya çift-görünüyor; Amd7 sonrası satır doğru günde, yalnız saati dürüstçe farklı. `void` satırlarının `o.updated_at` kullanması (brief'in kozmetik notu) **bilinçle korunur** — sipariş-düzeyi void bugün 0 satır üretiyor (Amd3 K3 future-proof sorgusu); gerçek void-anı kolonu geldiğinde ayrı iş.
8. **K8 — `closed-orders` iki eksenlidir ve öyle kalır:** pencere `o.store_date` (hangi güne ait), sıralama + `paidAt` alanı `MAX(p.created_at)` (ne zaman kapandı). Bu çelişki değil; "D gününün kapanan adisyonları, kapanış saatine göre sıralı" doğru okumadır.
9. **K9 — `hourly-revenue` kova saati DEĞİŞMEZ:** `EXTRACT(HOUR FROM p.created_at AT TIME ZONE tz)` (Amd5 K5). D gününün 00:10 ödemesi D'nin `hour=0` kovasında görünür; kova toplamı = D'nin toplam cirosu invariantı korunur.
10. **K10 — Kontrat DEĞİŞMEZ, `windowStart`/`windowEnd` nominal etiket kalır** (Amd5 K8 emsali): değerler bugünküyle **birebir aynı** UTC ISO instant'lardır, yalnız artık "sorgunun uyguladığı filtre" değil "pencerenin nominal tz-gün sınırları" anlamına gelir. `packages/shared-types/src/reports.ts` içindeki hiçbir zod şeması, hiçbir response alanı, `ReportRangeQuerySchema` sorgu kontratı ve CSV kolon başlıkları DEĞİŞMEZ → web/mobil istemci kodu ve CSV tüketicileri etkilenmez.
11. **K11 — Index: yeni migration GEREKMEZ.** `orders_tenant_store_date_order_no_uq (tenant_id, store_date, order_no)` (000_init.sql:414) prefix'i `tenant_id =` + `store_date BETWEEN` erişimini karşılar. Migration 047'nin `(tenant_id, created_at)` index'i **KALDIRILMAZ** (`GET /orders`, X-raporu ve rapor-dışı tüketicileri var; silmek cerrahi sınırın dışı). Performans doğrulaması DoD'da `EXPLAIN` ile yapılır; sıralı tarama görülürse ayrı index ADR-notu açılır — bu amendment index eklemez.
12. **K12 — Reddedilen alternatifler.**
    - **(a) `payments.store_date` snapshot kolonu + trigger + backfill:** RED. İkinci bir tarih otoritesi yaratır — tam olarak R7-TZ-13'ün (Amd5 K3) kapattığı ırk sınıfı. Ayrıca void→reopen→re-pay akışında (Amd5 K4) sipariş günü ile ödeme snapshot'ı kalıcı ayrışır ve `SUM(revenue)==SUM(payments)` invariantı **veri düzeyinde** kırılır; join ile bu imkânsız. Backfill + append-only guard + migration maliyeti de cabası.
    - **(b) Her şeyi ödeme-anına çekmek:** RED. Sipariş bazlı raporların (`order-count`, `top-selling`, `category-sales`) ödeme anı yoktur (ödenmemiş/iptal sipariş) — eksen kurulamaz.
    - **(c) `?windowBasis=order|payment` sorgu parametresi:** RED. Kapsam kilidi + doğru cevabı kullanıcıya sormak; iki cevap üretmek tutarsızlığı kurumsallaştırır.
    - **(d) `anomalies`'i olay-anı ekseninde birleştirmek** (özeti de `al.created_at`/`oi.updated_at`'e çekmek): RED. `order_items.updated_at` bump-mutable'dır (olay kanıtı değil) ve `comp` için audit kaydı ADR-036 öncesi eksiktir; ayrıca kayıp tutarı (`totalLossCents`) ciroyla aynı gün ekseninde olmalı ki "D günü cirosu X, kaybı Y" cümlesi kurulabilsin.
13. **K13 — Amd5 K6 SUPERSEDE.** "Diğer raporlar kendi içlerinde tutarlı, dokunulmaz" kaydı yanlıştı; yukarıdaki envanter aksini gösteriyor. K6 üstüne supersede notu düşüldü.

#### A7.3 — Geriye dönük etki ve test

14. **K14 — Davranış-etki matrisi (implementer'ın regresyon beklentisi).** Siparişler için `store_date = D` ⟺ `created_at ∈ [günbaşı(D), günsonu(D))` **birebir aynı kümedir** (trigger aynı tz-matematiğini koşar; denklik Migration 026 sonrası yazılan satırlar için — prod go-live'da sıfırdan bootstrap edildiğinden tüm prod verisi kapsam içi, Amd5 K1 gerekçesi aynen geçerli). Sonuç:
    - **Sıfır davranış değişikliği** (yalnız semantik sertleştirme + `::date` TZ-bağımsızlığı): `today-revenue`, `order-count`, `average-bill`, `top-selling`, `recent-orders`, `category-sales`, `user-performance` sipariş bloğu, `anomalies` void detayı.
    - **Gerçek davranış değişikliği** (yalnız gece-yarısı-sarkan kayıtlarda): `payment-distribution`, `hourly-revenue`, `closed-orders`, `user-performance` ödeme bloğu, `anomalies` cancel detayı + comp özeti/detayı.
    Bu ayrım riski küçültür: BLOCKER'ın çözümü 5 sorgunun ekseninde, geri kalanı ifade-netleştirmesidir.
15. **K15 — Mevcut testler.** `reports-rate-limit.test.ts`: pencere-bağımsız, **etkilenmez**. `reports-day-boundary.test.ts`: yalnız Z/X ve sayaç sınar (Amd5), **etkilenmez** — Amd7 sonrası bu dosyanın Z-testi ile diğer raporlar aynı ekseni paylaşır. `reports.test.ts`: fixture'lar `orders`'ı explicit `created_at` ile insert eder ve trigger `store_date`'i ondan hesaplar → sipariş-eksenli testler **yeşil kalır**. **Bilinçli kırılacak tek yer:** comp fixture'ı (`seedCompedOrder`, ~satır 1245-1268) `created_at: createdAt` ile `updated_at: compedAt`'i **kasten farklı günlere** koyar; bu ayrımı doğrulayan comp testi K6 gereği güncellenir (ikram artık siparişin gününde sayılır). Bu bir regresyon değil, kontratın kendisidir — testin güncellenmesi ADR onayının parçasıdır.
16. **K16 — Yeni kırmızı testler (implementer + qa-engineer, DoD şartı):** (a) 23:50 sipariş / 00:10 ödeme → `today-revenue`, `payment-distribution`, `hourly-revenue`, `closed-orders`, `user-performance` **hepsi aynı günü** raporlar (cross-endpoint invariant testi — tek senaryo, beş assertion); (b) D'de açılıp D+1'de iptal edilen sipariş → `anomalies` özet sayısı **=** detay satır sayısı, her ikisi de D'de; (c) `TZ=America/New_York` süreç-TZ'siyle koşulan bir pencere testi (`::date` bağlama kanıtı, Amd5 K10 emsali).
17. **K17 — Prod veri etkisi:** okuma-yolu değişikliği; hiçbir satır yazılmaz/güncellenmez. Geçmiş günlerin raporları **yeniden hesaplandığında değişebilir** (gece-sarkan ödemeler doğru güne kayar) — bu düzeltmenin amacıdır. Basılmış/CSV-alınmış eski raporlarla küçük farklar oluşabilir; kabul (Amd5 K4 retroaktivite emsali).

#### A7.4 — Sonuçlar

- (+) Dashboard'ın tüm panelleri **aynı parayı aynı güne** yazar; "rakamlar tutmuyor" sınıfı kapanır (öncelik #2 veri bütünlüğü, #3 kullanıcı güveni).
- (+) `anomalies` özet↔detay uyuşmazlığı **yapısal olarak** imkânsızlaşır (aynı WHERE, aynı join).
- (+) Amd5 K10 `::date` sertleştirmesi tüm raporlara yayılır → süreç-TZ'si rapor doğruluğunu artık hiçbir endpoint'te etkilemez.
- (+) **Migration yok, kontrat yok, index yok** — risk yüzeyi yalnız SQL WHERE/JOIN katmanı.
- (−) Ödeme-bazlı 4 rapora `orders` join'i eklenir (sorgu maliyeti + kod hacmi); `EXPLAIN` doğrulaması DoD'a girer.
- (−) Geçmiş günlerin raporları geriye dönük değişebilir (K17) — kapanmış günün sayısı "dondurulmuş" değildir.
- (−) `occurredAt` pencere dışına düşebilir (K7) — kullanıcıya açıklama gerekebilir; UI ipucu **v5.1 backlog**, bu amendment'ın kapsamı değil.
- (−) `resolveRangeWindow` dönüş tipi büyür (4 alan); tüm çağıranlar tip-uyumlu kalır (alan eklemek breaking değil).

#### A7.5 — DoD ek şartları (implementer'a devir koşulu)

- [ ] 12 route + `business-day.ts` değişikliği; `snapshot.ts` / `open-orders-total.ts` / `daily-close*.ts` **diff'te görünmemeli** (K5 kanıtı).
- [ ] Her sorguda ADR-033 `p.voided_at IS NULL` filtresinin korunduğu grep-kanıtı.
- [ ] K16'daki 3 kırmızı test önce **kırmızı** yazılıp sonra yeşile döndürülür.
- [ ] `EXPLAIN` çıktısı: `store_date` sorguları `orders_tenant_store_date_order_no_uq` prefix'ini kullanıyor (K11).
- [ ] `db-migration-guard` **çağrılır ve "migration gerekmiyor" kararını teyit eder** (K4/K11 iddiasının bağımsız doğrulaması).
- [ ] UI değişikliği YOK → `hci-reviewer` gerekmez; kullanıcıya görünen metin değişmediği için i18n-gate uygulanmaz.

<!-- ADR-015 Amendment 7 Proposed (2026-08-10, Session 111) — R11-TZ-01/02 fix; salt-okunur denetim + architect kod-envanteri; 13+4 karar: tek eksen orders.store_date / resolveRangeWindow'a startDate+endDate / YYYY-MM-DD::date bağlama / payments'a kolon YOK join VAR / anomalies 6 sorgu tek kaynak / occurredAt olay-anı kalır / closed-orders iki-eksen / hourly kova saati aynı / kontrat+migration+index YOK / Amd5 K6 supersede; bilinçli test güncellemesi: seedCompedOrder comp-günü testi -->

---

### Amendment 8 (2026-08-11, Session 112) — v5.1 açılışı: Trend raporu (7/30 gün zaman serisi) + Bahşiş raporu (yalnız toplam, admin-only)

- **Durum**: Accepted (2026-08-11, İlhan onayı — kapsam bu oturumda netleşti, implementer'a devir)
- **Tarih**: 2026-08-11
- **İlişki**: ADR-015 Karar 1 (per-widget endpoint topolojisi) · Karar 2 (takvim günü + tenant TZ) · Amd2 (`resolveRangeWindow`, 5 preset, custom ≤90 gün) · **Amd7 K1/K2/K3/K4/K10/K11 (tek eksen `orders.store_date` + `YYYY-MM-DD::date` bağlama + payments JOIN orders)** · Amd6 (CSV admin-only) · ADR-014 §11.3 (Migration 025 `payments.tip_amount_cents`) · ADR-033 (`p.voided_at IS NULL`) · ADR-021 (CSV export) · ADR-034 B2 (RBAC parite testi)
- **Kapsam kaydı**: `docs/project-charter.md:84` ve `:206` — "7 gün / 30 gün ciro trendi ... bahşiş raporu" **v5.1 backlog'unda onaylı**. v3'te bu iki rapor **yoktu** (v3 `RaporScreen` tek-gün/aralık toplamları gösterir); yani bu bir v3-paritesi işi değil, charter'da açıkça listelenmiş v5.1 büyütmesidir. Kapsam kilidi ihlali yok, kapsam **genişletilmez**: vardiya raporu, iskonto raporu, ay-ay karşılaştırma bu amendment'ın DIŞINDA (charter'da ayrı maddeler).

#### A8.1 — Bağlam

Bugünkü 14 rapor endpoint'inin tamamı **tek pencere → tek skaler/liste** üretir: `range=last7` seçildiğinde `today-revenue` 7 günün TOPLAMINI, `hourly-revenue` 7 günün saat-kovalarını ÜST ÜSTE toplar (dosyadaki "UYARI (multi-day range)" notu). Yani sistemde **gün ekseni yok** — "son 7 gün nasıl gitti" sorusunun cevabı üretilemiyor. Trend raporu bu boşluğu doldurur: çıktı tekil sayı değil **gün-gün dizidir**.

İkinci iş: `payments.tip_amount_cents` (Migration 025, `INTEGER NULL CHECK (>= 0)`) **kolon olarak mevcut ve yazılıyor** (`packages/db/src/repositories/payments.ts:266`, `apps/api/src/routes/payments.ts:129`) ama **hiçbir rapor okumuyor**. ADR-015 §3 notu (`decisions.md:7874`) gereği bahşiş ciro toplamlarına DAHİL DEĞİLDİR (ciro = restoran geliri, bahşiş = personel geliri) — dolayısıyla bugün hiçbir ekranda görünmüyor. Ürün sahibi kararı: **yalnız toplam, yalnız admin; personel-bazlı kırılım YOK** (bilinçli red — KVKK + personel ilişkileri).

**Kod-doğrulanmış altyapı envanteri (2026-08-11):**

| Bileşen | Durum | Amd8'e etkisi |
|---|---|---|
| `resolveRangeWindow` (`utils/business-day.ts:162`) | `{startUtc,endUtc,startDate,endDate}` döner (Amd7 K2) | **Aynen kullanılır**, imzası değişmez |
| `storeDateBound()` (`business-day.ts:218`) | `${str}::date` (Amd7 K3) | Yeni sorgular da bunu kullanır — zorunlu |
| `ReportRangeQuerySchema` | 5 preset + custom ≤90 gün | **Değişmez**, yeni endpoint'ler aynı sözleşmeyi tüketir |
| `withCsvFormat` (`utils/csv-format-handler.ts`) | JSON/CSV çatalı + admin-only CSV (Amd6) + audit | Yeni endpoint'ler bu sarmalayıcıya girer |
| `reportsLimiter` (`reports/index.ts:58`) | 120 istek/dk-IP | Yeni panel istekleri bu bütçeye sığar (aşağıda K13) |
| `rbac-parity.test.ts:251-258, 320-330` | **`reports/` ailesi UNIFORM**: her route dosyası `authorize(['admin','cashier'])` olmak ZORUNDA, aksi halde test KIRAR | Bahşiş admin-only → **testin registry yapısı genişletilmeli** (K9) |
| `payments_tenant_order_idx`, `order_items_order_id_idx` (047), `orders_tenant_store_date_order_no_uq` | Mevcut | Yeni index gerekmez (K12) |
| `orders.order_type` | `'dine_in' \| 'takeaway' \| 'delivery'` (generated.ts:30) | Kanal kırılımı 3 değerli (K5) |

**Veri-kapsamı uyarısı (kod-tespit, ürün sahibine bildirilmeli):** bahşiş bugün YALNIZ web `DetailedPaymentModal` üzerinden giriliyor (`tipAmountCents` gönderen tek istemci sitesi). Web Hızlı Öde ve mobil ödeme akışları bahşiş göndermiyor → prod'da `tip_amount_cents` satırlarının büyük kısmı `NULL` olabilir. Rapor **doğru** olur ama **düşük/sıfır** görünebilir; bu bir rapor hatası değil, giriş-kapsamı gerçeğidir (K11).

#### A8.2 — Kararlar

**Trend — topoloji ve pencere**

1. **K1 — Trend AYRI endpoint ailesidir; mevcut endpoint'lere `granularity=daily` parametresi EKLENMEZ.** Yeni prefix: `/reports/trend/*`. Gerekçe: (a) `granularity` parametresi mevcut 12 endpoint'in **yanıt şeklini polimorfik** yapardı (skaler ↔ dizi) — zod discriminated union + `withCsvFormat` başlık kilidi + tüm istemci tiplerinin dallanması demek; (b) Amd7 K10 "kontrat değişmez" taahhüdünü doğrudan deler; (c) ADR-015 Karar 1'in per-widget ilkesi zaten "her panel kendi endpoint'i" der. `hourly-revenue`'nun 24-kova deseni (boş kovaları 0 ile doldurma, `Map` + `Array.from`) **desen olarak kopyalanır**, dosyası değiştirilmez.
2. **K2 — Üç trend endpoint'i (tek mega endpoint DEĞİL):**
   - `GET /reports/trend/daily` — **yalnız `orders` taraması**: gün-gün ciro, sipariş sayısı, ortalama adisyon, kanal (dine_in/takeaway/delivery) kırılımı. Tek SQL, `FILTER (WHERE ...)` agregasyonlarıyla.
   - `GET /reports/trend/payment-mix` — `payments p JOIN orders o`: gün × ödeme türü.
   - `GET /reports/trend/product-mix?dimension=category|product&limit=N` — `order_items oi JOIN products/categories JOIN orders o`: gün × varlık.
   Gerekçe: üç farklı tablo-tarama profili; tek endpoint'te birleştirmek en yavaş sorguyu tüm panele bulaştırır (Karar 1 gerekçesinin aynısı) ve 30 gün × 3 boyut yükünü tek yanıta yığar.
3. **K3 — Pencere ekseni: `o.store_date` (Amd7 K1), gruplama anahtarı da `o.store_date`.** `GROUP BY o.store_date` + `WHERE o.store_date BETWEEN storeDateBound(startDate) AND storeDateBound(endDate)`. **Hiçbir yerde `created_at`'ten gün türetilmez** (`DATE(created_at AT TIME ZONE tz)` YASAK — ikinci eksen doğurur). Sonuç: `trend/daily`'nin bir günü, o gün için `range=custom&from=D&to=D` çağrılan `today-revenue` ile **birebir aynı** sayıyı verir (K15 testi).
4. **K4 — Boş gün doldurma backend'de, tam seri garantisi:** yanıt `[startDate, endDate]` kapalı aralığındaki **her takvim gününü** artan sırada içerir; veri olmayan gün `0` değerleriyle basılır (`hourly-revenue`'nun 24-kova garantisinin gün karşılığı). Yeni saf yardımcı: `enumerateCalendarDates(startDate, endDate): string[]` (`utils/business-day.ts`) — **string/`Date.UTC` aritmetiği**, tenant TZ'ye veya süreç TZ'sine dokunmaz (tarihler zaten tenant-TZ takvim günleridir; DST bu seviyede yoktur). SQL `generate_series` tercih EDİLMEDİ: TZ'siz `::date` serisi doğru olurdu ama boş-doldurmayı JS'te tutmak `hourly-revenue` desen paritesini ve testedilebilirliği korur.
5. **K5 — Kırılımlar sabit-anahtarlı ve sıfır-dolgulu dizidir** (skaler alan değil): her gün için `channels: [{orderType, revenueCents, orderCount}]` üç `order_type` değerinin **hepsini** (0 olsa bile) içerir; `paymentTypes: [{paymentType, totalCents, count}]` üç ödeme türünün hepsini içerir. Gerekçe: enum genişlerse yanıt **additive** büyür (alan adı icat edilmez), `payment-distribution`'ın `segments` deseniyle uyumlu, CSV long-format'a doğrudan çevrilir. `delivery` kanalı bugün 0 üretse de bastırılmaz (dürüst gösterim; UI "Paket" etiketi altında `takeaway`+`delivery` toplayabilir — **toplama UI'da tek yerde, server iki kez hesaplamaz**).
6. **K6 — Filtre kümesi mevcut raporlarla AYNI** (yeni semantik icat edilmez): `o.status = 'paid'` (Amd v2 paid-only matrisi), `oi.status != 'cancelled'` (kalem bazlı), `p.voided_at IS NULL` (ADR-033). `averageBillCents` = `SUM/COUNT` **integer division** (§3.3 kuralı), `sampleSize=0` → `0`.
7. **K7 — `product-mix` sınırlaması ve dürüstlük notu:** varlıklar pencere **geneli** toplamına göre Top-N seçilir (N: `limit`, default 10, max 25), kalan tüm varlıklar günlük olarak tek `{entityId: null, entityName: 'other'}` kovasına toplanır → yanıt boyutu `gün × (N+1)` ile sınırlı (30×26 = 780 satır tavan). **Uyarı (kontrata yazılır):** `order_items` toplamları `orders.total_cents` ile eşit OLMAK ZORUNDA DEĞİLDİR (ikram/iptal kalem, sipariş düzeyi düzeltmeler) — mevcut `category-sales` ile aynı özellik; UI trend cirosuyla ürün-mix'i toplamsal olarak eşitlemeye ÇALIŞMAZ.
8. **K8 — Sorgu sözleşmesi `ReportRangeQuerySchema`'dır (değişmez).** Endpoint tüm preset'leri kabul eder (`today` → 1 elemanlı seri; `custom` → ≤90 eleman, mevcut 90-gün refine'ı tavan olarak yeterlidir → **ayrı bir kova tavanı eklenmez**). UI yalnız `last7|last30` sunar (K14) ama API genelliğini kaybetmez.

**Bahşiş**

9. **K9 — `GET /reports/tips`, ADMIN-ONLY; yeni RBAC eylemi `reports.tips.read`.** Yanıt: `totalTipCents`, `tipPaymentCount` (tip>0 olan ödeme satırı sayısı), `byDay: [{date, tipCents, paymentCount}]` (K4 sıfır-dolgu kuralıyla), + `asOf/windowStart/windowEnd/timezone`. **Personel/kullanıcı kırılımı YOK** (ürün sahibi reddi; ayrıca `user-performance`'ın KVKK profiline girmemesi bilinçli). Route dosyası `apps/api/src/routes/reports/tips.ts` — URL topolojisi bozulmaz.
   **Zorunlu yan-etki (aksi halde CI kırar):** `rbac-parity.test.ts`'in `REPORTS` kaydı bugün "`reports/` altındaki HER `authorize()` dizisi `[admin,cashier]`" der (satır 320-330). Registry, dosya-bazlı **istisna haritasıyla** genişletilir: `REPORTS_EXCEPTIONS = { 'reports/tips.ts': { roles: ['admin'], action: 'reports.tips.read' } }`; drift-guard sıkılığı **korunur** (kayıtlı olmayan farklı rol dizisi hâlâ testi kırar). Ek olarak `packages/shared-types/src/permissions.ts` (yeni `Action` + yalnız `admin` setine ekleme) ve `permissions.test.ts` tam-matris tablosu güncellenir. **Reddedilen:** rezerv `reports.run` eylemini kullanmak — o eylem "v5.1 ağır/async rapor üretimi" için ayrılmış (permissions.ts:41-43 anchor'ı), semantiği çalmak matrisi yalanlar.
10. **K10 — Bahşiş penceresi de `o.store_date`** (Amd7 K4 deseniyle `payments p JOIN orders o ON o.id=p.order_id AND o.tenant_id=p.tenant_id`), `o.status='paid'`, `p.voided_at IS NULL`, `p.tip_amount_cents IS NOT NULL AND > 0`. Void'lenen ödemenin bahşişi **sayılmaz** (para geri alındı). Bahşiş **hiçbir ciro toplamına eklenmez** — ADR-015 §3 notu (`decisions.md:7874`) aynen geçerli; UI'da da ciro kartlarından **ayrı** bir panelde, "Ciroya dahil değildir" alt-metniyle gösterilir.
11. **K11 — Dürüst boş durum:** `totalTipCents = 0` ve tüm günler 0 ise UI "Bu aralıkta bahşiş kaydı yok" + açıklayıcı ipucu gösterir (bahşiş yalnız Detaylı Ödeme ekranından giriliyor — A8.1 kapsam uyarısı). Ödeme akışlarına bahşiş girişi eklemek **bu amendment'ın kapsamı DIŞINDA** (ADR-014 dünyası; gerekirse ayrı v5.1 maddesi).

**Ortak / cross-cutting**

12. **K12 — MIGRATION YOK, INDEX YOK.** Gereken tüm kolonlar mevcut (`orders.store_date`, `orders.order_type`, `orders.total_cents`, `order_items.*`, `payments.amount_cents`, `payments.tip_amount_cents` — Migration 025 **kod-doğrulandı**: `025_payments_tip_amount.sql:16-21`). Erişim yolları: `orders_tenant_store_date_order_no_uq` prefix'i (`tenant_id` + `store_date` aralığı), `payments_tenant_order_idx`, `order_items_order_id_idx` (Migration 047). **`GROUP BY store_date` sıralı-tarama riski `EXPLAIN` ile doğrulanır (DoD şartı)**; 30 gün × tek-tenant hacminde (günde ~10²) index-only/bitmap beklenir. Sıralı tarama + p95 > 300 ms görülürse **ayrı ADR notu** açılır, bu amendment index eklemez (Amd7 K11 emsali).
13. **K13 — CSV: EVET, üç trend endpoint'i + bahşiş `withCsvFormat`'a bağlanır** (tutarlılık: 12/14 rapor zaten CSV veriyor; muafiyet yalnız pencere-siz `open-orders-total`). CSV **long-format**: `trend/daily` → gün başına 1 satır + kanal kolonları; `payment-mix`/`product-mix` → `date × anahtar` başına 1 satır (Excel pivot dostu). Amd6 gereği **CSV zaten admin-only**; bahşişte bu ikinci bir kilit olur (route admin-only + CSV admin-only). Yeni `audit_logs` allowed-key GEREKMEZ (`reports.csv_export` anahtarları yeterli). Yeni route'larda `auditQueryKeys: ['range','from','to','dimension','limit','format']` **explicit** verilir (PII sızıntısı sertleştirmesi, ADR-037 deseni).
14. **K14 — Web UI: yeni sekme/route YOK; mevcut `ReportsPage`'e iki yeni panel.** `TrendPanel` + `TipsPanel`, mevcut `CollapsibleSection` + panel deseniyle (`CategorySalesPanel`/`UserPerformancePanel` emsali). Gerekçe: `RangeFilter` durumu ve KPI bağlamı zaten bu sayfada; ayrı route ikinci bir pencere-durumu ve gezinme maliyeti doğurur. İki sapma bilinçlidir:
    - **TrendPanel kendi 7/30 gün anahtarını taşır** (sayfa `RangeFilter`'ına BAĞLI DEĞİL): trend `range=today` için anlamsızdır (tek çubuk). Varsayılan `last7`.
    - **TipsPanel yalnız `role === 'admin'` ise render edilir** (kasiyerde hiç görünmez — 403 hata kutusu göstermek kötü UX). Sunucu tarafı yetki tek gerçek kilittir; client gizleme yalnız UX.
    Tüm metinler i18n-key üzerinden: `reports.trend.*`, `reports.tips.*` (yeni namespace; hardcoded string yasak). Panel içi grafik/tablo seçimi, renk ve etiketler **implementer + hci-reviewer** işidir; bu ADR yalnız yerleşimi ve veri sözleşmesini sabitler. **Mobil: kapsam DIŞI** (mobil rapor yüzeyi ayrı iş).
15. **K15 — Veri tazeliği: trend panelleri POLL ETMEZ.** Diğer panellerin 60 sn polling'i "bugün" içindir; trend geçmiş günleri okur ve nadiren değişir → `staleTime` 5 dk, refetch yalnız mount + aralık değişimi. Sonuç: `reportsLimiter` (120/dk-IP) bütçesine sayfa açılışında +4 istek (~12-17 toplam) — bol headroom, limiter değişmez.
16. **K16 — Kontrat yeri:** tüm yeni zod şemaları `packages/shared-types/src/reports.ts` sonuna eklenir (`TrendDailyResponseSchema`, `TrendPaymentMixResponseSchema`, `TrendProductMixQuerySchema/ResponseSchema`, `TipsReportResponseSchema`); mevcut şemaların **hiçbiri değişmez** (additive). `windowStart/windowEnd` alanları Amd7 K10 anlamıyla (nominal tz-gün sınırı etiketi) basılır; gün etiketleri `date: YYYY-MM-DD` (tenant TZ) + yanıt kökünde `timezone`.

#### A8.3 — Reddedilen alternatifler

- **(a) Mevcut endpoint'lere `granularity=day|total`** — K1'de gerekçelendirildi: polimorfik yanıt + kontrat/CSV kilidi kırılması + 12 dosyaya dokunma (cerrahi sınır ihlali).
- **(b) Tek `GET /reports/trend` mega-yanıt** — üç tarama profili tek yanıtta; en yavaş sorgu tüm paneli bloklar, 30 gün × tüm kırılımlar tek payload, kısmi hata izolasyonu yok (ADR-015 Karar 1'e aykırı).
- **(c) Materyalize günlük özet tablosu (`daily_sales_rollup`) + cron/trigger** — RED: ikinci bir gerçeklik kaynağı + backfill + tazelik yönetimi; tek-tenant günlük ~10² sipariş hacminde canlı agregasyon fazlasıyla yeterli. (Kırmızı bayrak: yeni cron job → bu ADR bilinçle ondan kaçınıyor.)
- **(d) `DATE(o.created_at AT TIME ZONE tz)` ile gün türetmek** — RED: Amd7'nin tek-eksen kararını (ve `::date` TZ-sertleştirmesini) yeni endpoint'lerde geri getirirdi; gece-sarkan ödeme sınıfı tekrar açılırdı.
- **(e) Bahşişte personel kırılımı** — ürün sahibi reddi + KVKK veri-minimizasyonu (`user-performance` CSV'sinin Amd6'da daraltılmasıyla aynı gerekçe hattı). İleride istenirse **ayrı ADR + KVKK envanter güncellemesi** gerekir; sessizce eklenemez.
- **(f) Bahşişi ciroya/`today-revenue`'ya eklemek veya `payment-distribution`'a yeni segment olarak koymak** — RED: `decisions.md:7874` kuralı (bahşiş restoran geliri değildir) ve mevcut tüm geçmiş raporların anlamı değişirdi.
- **(g) Bahşişi `[admin,cashier]` yapıp RBAC testine dokunmamak** — RED: ürün sahibi kararı admin-only; kolay yol (uniform aileyi korumak) yetki kararını belirlemez.

#### A8.4 — Sonuçlar

- (+) Sistemde ilk kez **gün ekseni** oluşur; "son 7/30 gün nasıl gitti" sorusu tek panelden yanıtlanır (charter v5.1 madde 1).
- (+) Trend rakamları mevcut KPI'larla **yapısal olarak** uyumludur (aynı `store_date` ekseni, aynı `paid` kümesi) → "rakamlar tutmuyor" sınıfı yeniden açılmaz.
- (+) **Migration yok, index yok, mevcut kontratlarda değişiklik yok** — risk yüzeyi yeni dosyalar + iki registry (permissions, rbac-parity) ile sınırlı.
- (+) Ölü veri canlanır: `tip_amount_cents` Migration 025'ten beri yazılıyordu, ilk kez okunuyor.
- (−) `reports/` ailesinin "tek tip RBAC" sadeliği biter; istisna haritası bakım yükü doğurur (K9) — bedeli kabul, çünkü alternatifi yanlış yetki.
- (−) 4 yeni endpoint + 2 yeni panel: rapor yüzeyi büyür (test + i18n + CSV başlık bakımı).
- (−) `product-mix` toplamları `trend/daily` cirosuna eşit olmayabilir (K7) — kullanıcıya açıklama gerekebilir; UI ipucu implementer'ın işi.
- (−) Bahşiş raporu ilk sürümde düşük/sıfır görünebilir (K11 giriş-kapsamı gerçeği) — beklenti yönetimi gerekir.

#### A8.5 — DoD ek şartları (implementer'a devir koşulu)

- [ ] **Yeni dosyalar:** `apps/api/src/routes/reports/trend-daily.ts`, `trend-payment-mix.ts`, `trend-product-mix.ts`, `tips.ts` + `reports/index.ts` mount'ları. Mevcut 14 rapor dosyasından **hiçbiri diff'te görünmemeli** (K1 kanıtı; `business-day.ts` yalnız `enumerateCalendarDates` eklenmesiyle değişir).
- [ ] **Eksen kanıtı (grep):** yeni sorguların tamamında `storeDateBound(...)` kullanımı; `created_at` **hiçbir pencere/gruplama** ifadesinde geçmiyor.
- [ ] **Filtre kanıtı (grep):** `o.status='paid'`, `p.voided_at IS NULL`, `oi.status != 'cancelled'` ilgili sorgularda mevcut.
- [ ] **Kırmızı testler (önce kırmızı, sonra yeşil):**
  (a) *Cross-report invariant*: `trend/daily`'nin D günü `revenueCents`'i, `today-revenue?range=custom&from=D&to=D` ile **birebir eşit**; `trend/payment-mix` D günü toplamı `payment-distribution` D günü `totalCents`'ine eşit.
  (b) *Tam seri*: veri olmayan aralıkta `last7` → **7 eleman**, hepsi 0; `last30` → 30 eleman; sıralama artan.
  (c) *Gün sınırı*: 23:50 açılıp 00:10 ödenen adisyon `trend/daily` VE `trend/payment-mix` VE `tips`'te **aynı güne** düşer (Amd7 K16 senaryosunun trend karşılığı).
  (d) *RBAC*: `GET /reports/tips` → admin 200, cashier/waiter/kitchen **403 AUTH_FORBIDDEN**; `rbac-parity` ve `permissions.test.ts` yeşil.
  (e) *Bahşiş doğruluğu*: void'lenmiş ödemenin bahşişi toplama **girmez**; `NULL` tip satırları sayıma girmez; bahşiş `today-revenue`/`trend/daily` cirosunu **değiştirmez**.
  (f) *CSV*: her yeni endpoint için admin CSV 200 + kilitli başlık sırası, cashier CSV 403 (Amd6 paritesi).
  (g) *Süreç-TZ bağımsızlığı*: `TZ=America/New_York` altında koşan bir seri testi doğru günleri döner (Amd5 K10 / Amd7 K3 emsali).
- [ ] **`EXPLAIN` çıktısı** `trend/daily` ve `trend/product-mix` için rapora eklenir (K12); sıralı tarama görülürse bulgu **ADR notu** olarak kaydedilir (index bu PR'da eklenmez).
- [ ] **`db-migration-guard` çağrılır** ve "migration gerekmiyor" kararını bağımsız teyit eder (K12 iddiasının doğrulaması).
- [ ] **`security-reviewer` çağrılır** (yeni RBAC eylemi + admin-only yüzey + Amd6 CSV kesişimi).
- [ ] **UI değişikliği VAR** → `hci-reviewer` + `turkish-ux-reviewer` onayı zorunlu; tüm metinler `reports.trend.*` / `reports.tips.*` i18n key'leri üzerinden, hardcoded string sıfır.
- [ ] `docs/engineering/nfr.md` p95 hedefi: trend endpoint'leri **≤ 400 ms p95** (30 gün, tek tenant) — ölçüm DoD raporuna yazılır; aşılırsa index/rollup tartışması ayrı ADR.

<!-- ADR-015 Amendment 8 Accepted (2026-08-11, Session 112) — v5.1 açılışı: 3 trend endpoint'i (/reports/trend/daily, /payment-mix, /product-mix) + /reports/tips (admin-only, yeni Action reports.tips.read, rbac-parity REPORTS istisna haritası). Eksen Amd7 K1 store_date + GROUP BY store_date; sıfır-dolgulu tam gün serisi (enumerateCalendarDates); granularity=daily REDDEDİLDİ (kontrat polimorfizmi); rollup tablosu/cron REDDEDİLDİ; bahşiş personel kırılımı REDDEDİLDİ (KVKK+ürün sahibi); migration YOK, index YOK, mevcut kontrat değişmez; CSV long-format + Amd6 admin-only; UI = ReportsPage'e 2 panel (trend kendi 7/30 toggle'ı, tips admin-only render) -->

<!-- ADR-015 Amendment 9 GERİ ALINDI / REVERTED (2026-09-04, Session 119) — Amd9 (masa-performansı + kanal-dağılımı analitiği; GET /reports/table-performance + /reports/channel-mix + 2 ReportsPage paneli, #572 sha 090e1b4) YANLIŞ KAPSAM nedeniyle geri alındı. Kullanıcı S118'de "kapanan masalar ve paket siparişler için rapor" derken asıl istediği **kapanan siparişlerin HEPSİNİ görebilmekti** (tarih-aralıklı, sayfalanabilir TAM LİSTE — masa+paket adisyonları birlikte), masa-bazlı performans ANALİTİĞİ değil. Amd9 prod'a deploy edildikten SONRA yanlış anlaşıldığı belirlendi → git revert (branch revert/adr015-amd9-table-analytics, PR #574 sha a888d1d). Amd9 kod+kontrat+test tümü kaldırıldı (endpoint'ler, paneller, shared-types tipleri, i18n anahtarları). Doğru özellik ayrı bir Amendment (Amd10) + PR ile "Kapanan Siparişler" tam-liste sayfası olarak gelir; mevcut /reports/closed-orders endpoint'i (limit+range zaten var) sayfalama ile genişletilir. Ders: [[feedback_list_vs_analytics_scope_mismatch]] — "hepsini görmek istiyorum" = liste/browse; araştırma bunu analitiğe çevirmemeli. -->

<!-- ADR-015 Amendment 10 Accepted (2026-09-04, Session 119) — KAPANAN SİPARİŞLER TAM LİSTE SAYFASI (Amd9 revert'inin doğru özelliği). BAĞLAM: ürün sahibi kapanan siparişlerin (masa adisyonları + paket) HEPSİNİ tek ekranda, tarih-aralıklı, sayfalanabilir biçimde görmek istiyor. Bugün yalnız Dashboard'da 5-limitli özet panel (ClosedOrdersPanel) var; tam liste yok. KARARLAR: K1-YENİ ENDPOINT YOK — mevcut GET /reports/closed-orders (ADR-015 §3.8 + Amd2/Amd7 K8: pencere o.store_date, sıralama+paidAt = MAX(payments.created_at)) genişletilir; tek eklenen kontrat alanı `offset` (z.coerce.number().int().min(0).default(0)); `limit` zaten var (1..50, default 10). Sayfalama offset-tabanlı (cursor DEĞİL — tek tenant, günlük hacim düşük, totalClosedCount zaten yanıtta → toplam sayfa istemcide türetilir). K2-YANIT ŞEKLİ AYNI — ClosedOrdersResponse (orders[] + totalClosedCount + windowStart/End + asOf) DEĞİŞMEZ; totalClosedCount penceredeki TÜM kapanan adisyon sayısı (offset/limit'ten bağımsız, zaten öyle) → sayfalama için yeterli. K3-ALAN KÜMESİ AYNI (kapsam kilidi) — ClosedOrderSummary (orderId, tableCode|null, totalCents, paidAt, paymentTypeMix[]) v1 için yeterli; kalem-düzeyi DRILL-DOWN (adisyonda ne sipariş edildi) v1'DE YOK → v5.1 (ayrı order-detail görünümü/endpoint gerektirir, cerrahi sınır dışı). Paket satırı tableCode=null → 'Paket' rozeti (mevcut panel deseni). paidAt tam ISO damga → liste TARİH+SAAT gösterir (panel yalnız saat gösteriyordu çünkü today-only; liste çok-günlü aralık taşıyabilir). K4-UI: yeni sayfa /kapanan-siparisler (ClosedOrdersPage), ProtectedRoute admin+cashier (endpoint authorize(['admin','cashier']) ile PARİTE; defense-in-depth KDS/audit/printers deseni). İçerik: mevcut RangeFilter (yeniden kullanım) + sayfalanmış liste + toplam sayı ('N kayıt') + önceki/sonraki sayfalama + void/reopen aksiyonu KORUNUR (ClosedOrdersPanel ile tutarlı, admin+cashier, ADR-033 K7a — paket satırında buton yok). Sayfa boyutu 25. CSV DIŞA AKTARMA v1'DE YOK → v5.1: closed-orders endpoint'inde limit max 50 ve CSV yolu da bu limit'e tabi (compute() paylaşımlı); format=csv butonu koyarsak "tümünü dışa aktar" sessizce ≤50 satırda kesilir (footgun). Doğru CSV export'u sınırsız-pencere yolu gerektirir (compute'u CSV için limit'siz çalıştırmak — ayrı iş). Ekran-içi sayfalama "hepsini gör" ihtiyacını zaten tam karşılar. K5-KEŞFEDİLEBİLİRLİK: (a) Sidebar futureNav'e Raporlar'dan HEMEN SONRA yeni öğe (label sidebar.closedOrders, admin+cashier gate); (b) Dashboard ClosedOrdersPanel SectionCard başlığına 'Tümünü gör →' linki (/kapanan-siparisler). K6-i18n: tüm metinler t() anahtarı (closedOrdersPage.* + sidebar.closedOrders); hardcoded string YOK. K7-MIGRATION YOK, index YOK (store_date + payments join zaten Amd7'de kullanılıyor, mevcut plan yeterli); yeni domain event YOK; yeni RBAC Action YOK (mevcut reports okuma yetkisi). SCOPE-LOCK: yalnız kapanan-sipariş LİSTELEME + sayfalama; analitik YOK (Amd9 dersi), drill-down v5.1, filtre yalnız tarih-aralığı (masa/kanal/ödeme-tipi filtresi v5.1). ALTERNATİF-RED: (a) cursor pagination — tek tenant düşük hacim, offset yeterli+basit, totalClosedCount zaten var; (b) Dashboard panelini genişlet (ayrı sayfa yerine) — panel dashboard bağlamında özet olarak kalmalı, tam liste ayrı rota daha temiz+CSV/sayfalama için yer; (c) drill-down v1'e — cerrahi sınır dışı, order-detail endpoint gerektirir. NEDEN Amendment (yeni ADR değil): mevcut endpoint'e additif tek query param + mevcut yanıt/plan/RBAC değişmez → ADR-015 rapor-endpoint topolojisinin doğal uzantısı. İlişki: ADR-015 §3.8/Amd2/Amd7-K8 (closed-orders iki-eksen) · ADR-021 (CSV format=csv) · ADR-033 K7a (reopen/void) · [[feedback_list_vs_analytics_scope_mismatch]]. DoD: shared-types offset + backend .offset() + backend offset-pagination testi + ClosedOrdersPage + route + sidebar + dashboard 'Tümünü gör' link + api hook + i18n + web test + hci/turkish-ux/i18n gate + any-yok/strict/cerrahi/CI-yeşil + prod deploy (Amd9 revert ile birlikte tek push). -->
<!-- ADR-015 §3.8 kontrat güncelleme notu (Amd10): GET /reports/closed-orders?limit=N&offset=M&range=...&format=csv — offset default 0, limit default 10 (max 50). -->

---

**ADR-015 Amendment 10 — Kapanan Siparişler Tam Liste Sayfası (özet)**

Amd9 revert'inin *doğru* karşılığı. Ürün sahibi kapanan tüm adisyonları (masa + paket) tarih-aralıklı, sayfalanabilir tek ekranda görmek istiyor.

- **Endpoint:** mevcut `GET /reports/closed-orders` genişletilir — **tek yeni alan `offset`** (default 0). `limit` (1..50, default 10) ve `range` zaten var; yanıt şekli (`orders[] + totalClosedCount`) **değişmez** → toplam sayfa istemcide türetilir.
- **UI:** yeni `/kapanan-siparisler` sayfası (admin+cashier), `RangeFilter` + sayfalanmış liste + toplam sayı + reopen/void (ADR-033 K7a). Sidebar'da Raporlar'dan sonra öğe + Dashboard panelinde "Tümünü gör →" linki.
- **Kapsam kilidi:** yalnız **listeleme + sayfalama**. Analitik YOK (Amd9 dersi). CSV dışa aktarma, kalem-düzeyi drill-down ve masa/kanal/ödeme filtreleri **v5.1** (CSV: limit-50 cap → sessiz truncation footgun'ı, sınırsız-pencere yolu gerekir). Migration/RBAC/domain-event **yok**.

---

<!-- ADR-015 Amendment 11 Accepted (2026-09-04, Session 119) — SİPARİŞ-LİSTE SATIRI KİMLİK + DETAY (Amd10 sonrası ürün-sahibi geri bildirimi, aynı gün). BAĞLAM: ürün sahibi 3 rapor liste satırında (ClosedOrdersPanel, ClosedOrdersPage, RecentOrdersPanel) üç iyileştirme istedi: (1) paket satırları jenerik 'Paket' yerine MÜŞTERİ ADI göstersin; (2) masa satırları ham kod yerine 'Masa N' (kanonik display_no) göstersin; (3) kapanan sipariş satırına tıklayınca ADİSYON DETAYI (kalemler) açılsın. KARARLAR: K1-MÜŞTERİ ADI (paket): kaynak customers.full_name via orders.customer_id LEFT JOIN; takeaway'de customer_id ZORUNLU (ADR-017 §2 / migration 031 CHECK) → ad her zaman var; dine_in customer_id NULL → customerName null. Ekranda TAM ad gösterilir (maskesiz) — KDS emsali (kds.ts:99 customers.full_name → KdsOrderCard:147 takeaway müşteri adı maskesiz); admin+cashier operasyonel ekran, KVKK duruşu KDS ile TUTARLI. K2-KVKK/CSV: ADR-021 'CSV export'ta müşteri adı ZORUNLU maskelenir' → customerName rapor CSV'lerine EKLENMEZ (yalnız ekran/JSON); recent-orders CSV kolonları DEĞİŞMEZ, PII footprint büyümez. security-reviewer düşüncesi: yeni PII yalnız ekranda, mevcut KDS ile aynı hassasiyet; export'a sızmaz. K3-MASA ETİKETİ 'Masa N': tableDisplayNumber `display_no` gerektirir (ham code DEĞİL, ADR-009 Karar A kalıcı per-bölge numara) → endpoint'ler tableDisplayNo (number|null) da döner (t.display_no select); istemci n!=null ? t('tables.tableLabel',{number:n}) : tableCode (mevcut desen OrderScreenPage:123). display_no null (orphan) → ham code fallback. Etiket 'Masa {{number}}' (mevcut i18n; kullanıcı 'MASA' yazdı ama uygulama konvansiyonu title-case). K4-ORTAK BİLEŞEN: web `OrderIdentityBadge` (DRY 3 ekran): tableCode!=null → dine_in yeşil pill 'Masa N'; tableCode==null → takeaway gök-mavi chip + çanta ikonu + customerName (truncate, fallback t('dashboard.takeaway')). Görsel ayrım (masa vs paket) korunur. K5-DRILL-DOWN (Amd10 K3'ü GEÇERSİZ KILAR — 'drill-down v5.1' ertelemesi ürün sahibi talebiyle GERİ ALINDI): ClosedOrdersPage satırına tıklama → ClosedOrderDetailModal(orderId). Kaynak: MEVCUT GET /orders/:id (useOrderById) — yeni endpoint YOK; IDOR guard yalnız waiter'ı kısıtlar (orders.ts:2837), admin+cashier her adisyonu (kapalı dahil) görür. Modal SALT-OKUNUR: başlık (kimlik + order_no + tarih/saat + durum) + kalemler (ad, adet×birim, satır toplam, cancelled=üstü-çizili, not, attributes, variant snapshot) + genel toplam. Ödeme dökümü satırda zaten var (paymentTypeMix) → modalde tekrar yok. void/reopen butonu satırda KALIR + tıklamada stopPropagation (modal açmaz). K6-BACKEND: closed-orders + recent-orders endpoint'lerine customerName + tableDisplayNo eklenir (2 additif alan); customers LEFT JOIN + t.display_no. Yanıt şekli additif (mevcut alanlar değişmez). Migration YOK (customers + orders.customer_id + tables.display_no zaten var), yeni RBAC/domain-event YOK. K7-i18n: modal + badge tüm metinler t() (closedOrdersPage.detail.* + tables.tableLabel + dashboard.takeaway yeniden kullanım). SCOPE-LOCK: yalnız bu 3 rapor satırı + detay modalı; KDS zaten müşteri adı gösteriyor (dokunulmaz); mobil kitchen ayrı iş (istenmedi); detay modalı SALT-OKUNUR (düzenleme yok — o OrderScreen'in işi). ALTERNATİF-RED: (a) müşteri adını maskele — operatör paketi doğru kişiye vermeli, maskeli ad amacı bozar, KDS de maskesiz; (b) 'Masa' önekini sunucuda üret — Türkçe UI metni sunucuda hardcode = CLAUDE.md ihlali, i18n istemcide; (c) yeni order-detail endpoint — GET /orders/:id zaten var+yeterli; (d) detay modalinde düzenleme — kapsam+güvenlik dışı (kapalı adisyon reopen ayrı akış). NEDEN Amendment: mevcut 2 endpoint'e additif alan + mevcut endpoint yeniden kullanımı + mevcut i18n/util yeniden kullanımı; yeni endpoint/migration/RBAC yok. İlişki: ADR-015 Amd10 (bu onun K3 drill-down ertelemesini geçersiz kılar + aynı 3 satırı iyileştirir) · ADR-017 §2 (takeaway customer_id zorunlu) · ADR-009 Karar A (display_no) · ADR-021 (CSV PII mask — customerName CSV'ye girmez) · ADR-038 K5.1 (GET /orders/:id IDOR guard, admin/cashier serbest) · KDS kds.ts:99 (müşteri adı emsali). DoD: shared-types (closed+recent'e customerName+tableDisplayNo) + 2 backend endpoint (customers join + display_no) + backend test (takeaway'de customerName dolu/dine_in null + tableDisplayNo) + OrderIdentityBadge + 3 satır güncelle + ClosedOrderDetailModal + ClosedOrdersPage satır-tıklama + i18n + web test + hci/turkish-ux/i18n gate + any-yok/strict/cerrahi/CI-yeşil + prod deploy. -->

**ADR-015 Amendment 11 — Sipariş-liste satırı kimlik + detay (özet)**

Amd10'dan sonra ürün sahibinin aynı gün verdiği 3 iyileştirme (aynı 3 rapor satırı):
- **Paket satırı → müşteri adı** (jenerik "Paket" yerine). Kaynak `customers.full_name` (takeaway'de `customer_id` zorunlu → ad hep var). Ekranda maskesiz (KDS emsali); **CSV'ye eklenmez** (ADR-021 KVKK).
- **Masa satırı → "Masa N"** (ham kod yerine kanonik `display_no`; endpoint `tableDisplayNo` döner, istemci `tables.tableLabel` ile formatlar).
- **Satıra tıklama → adisyon detayı** (Amd10'un "drill-down v5.1" ertelemesini **geri alır**). Mevcut `GET /orders/:id` (`useOrderById`) + salt-okunur `ClosedOrderDetailModal` (kalemler + toplam). Yeni endpoint/migration yok.
- Ortak `OrderIdentityBadge` (3 ekran DRY). Migration/RBAC/domain-event **yok**.

---


<!-- ADR-015 Amendment 12 Accepted (2026-12-22) — KATEGORİ RAPORLARI SATIŞ ANINDAKİ KATEGORİYE BAĞLANIR (denetim N-164). -->

**ADR-015 Amendment 12 — Kategori raporları satış anındaki kategoriye bağlanır**

Bağlam: `category-sales`, `daily-close`/`snapshot` (`topCategories`) ve `trend/product-mix?dimension=category` satışı ürünün **bugünkü** kategorisine yazıyordu; ilk ikisi silinmiş ürünün veya kategorinin satışını hiç saymıyordu. ADR-003 §7.3 (raporlar snapshot kullanır) ile çelişir. Ciro ve ödeme raporları etkilenmez.

- **K1 — Satışın kategorisi:** kalemin `category_name_snapshot` adını taşıyan kategori (önce silinmemiş, yoksa en son silinen; eşleşme `lower(name)`, 004'ün tekil indeksiyle aynı). Ad hiçbir kategoride yoksa (kategori sonradan yeniden adlandırılmış) ürünün bugünkü kategorisi.
- **K2 — Silinmiş ürün/kategori** satışı düşürülmez. Silinmiş kategori yalnız aralıkta satışı varsa listelenir; satışsız aktif kategoriler eskisi gibi 0 ile gelir.
- **K3 — Yanıt şekli değişmez** (`categoryId` UUID kalır). ADR-003 §7.3'ün `GROUP BY category_name_snapshot` biçimi bu yüzden birebir uygulanmaz: yeniden adlandırılan kategori iki satıra bölünmez, güncel adıyla tek satır kalır.
- **Bilinen sınır:** ne adı eşleşen kategorisi ne ürünü olan kalem `category-sales`/`topCategories`'te görünmez, `product-mix`'te `other`'a düşer (bugünkü davranış). Eski adı yeni bir kategoriye verilirse eski satışlar o kategoride görünür.
- Migration ve RBAC değişikliği yok. §3 (Amd1 Karar 1) içindeki `GROUP BY c.id` SQL taslağının yerine geçer.

<!-- ADR-015 Amendment 13 Accepted (2026-12-23) — denetim N-08, N-09, N-55. -->

**ADR-015 Amendment 13 — İkram, birleşen adisyon ve tek kalem iptali raporlarda**

- **K1 — İkram 0 sayılır:** ürün ve kategori ciroları (`top-selling`, `category-sales`, `daily-close`/`snapshot`, `trend/product-mix`) ikram kalemi 0 ₺ ile toplar; adet değişmez. Adisyon fişinde ikram satırı "(İKRAM)" ve 0 ₺ basılır (paket fişi kuralı).
- **K2 — Birleşen (`merged`) adisyon** "açık adisyon" sayılmaz; kalemleri hedef adisyonda yaşar.
- **K3 — İptal ve Düzeltmeler** iki yeni tür içerir: `item_void` (kapanmamış/iptal edilmemiş siparişte tek kalem iptali; `reason` = ürün adı) ve `payment_void` (geri alınan ödeme). Geri alınan ödeme kayıp toplamına girmez.

**K4 (denetim N-52):** `GET /reports/snapshot?at=` geçmiş bir saat kabul etmez (400): hesap siparişlerin şu anki durumundan yapılır, sonradan ödenen masa eski saate yazılırdı. Web bu parametreyi göndermiyor.

## Amendment 14 — Tek anlık görüntü, ödemesiz kapanış ve gün sayımı (2026-12-23)

**Durum:** Accepted · **Kaynak:** bağımsız denetim N-160…N-163, N-166, N-195, N-231, N-232

- **K1.** Birden çok sorgudan toplanan raporlar (gün sonu, anlık X, kapanan siparişler, iptal/ikram) sorgularını **tek veritabanı görüntüsünde** okur: `withTenant(..., { consistentRead: true })` (repeatable read). Satırlar ile toplam ayrışamaz.
- **K2.** Tamamı ikram edilip ödemesiz kapanan adisyon "Kapanan Siparişler"de görünür; ödeme türü yerine "Ücretsiz kapatıldı" yazar, kapanış anı siparişin son güncellemesidir, ödeme iptali sunulmaz. Amd7 K8 (ödemeli adisyonda sıra ve saat = son aktif ödeme) değişmez.
- **K3.** Gün sonu özetindeki `compCount` gerçek sayıdır (iptal/ikram raporuyla aynı tanım). `voidCount` 0 kalır: siparişe o durumu yazan bir yol yok.
- **K4.** `GET /orders` açık adisyon isterken (veya garson istediğinde) gün süzgeci uygulamaz; gece yarısını aşan masa listede kalır.
- **K5.** Özel aralık sınırı iki uç dahil 90 gündür. Denetim günlüğünün hazır aralıkları raporlarla aynı günleri kapsar. CSV dosya adı yerel günü taşır.

**Bilinçli dışarıda:** saat dilimi sonradan değiştirilirse eski günlerin yeniden hesaplanması (N-165) — ürün yalnız Türkiye'de satılıyor, tek dilim var. Anormallik ve ürün eğilimi raporlarının sıralamasını veritabanına taşımak (N-196) — aralık 90 günle sınırlı.

---

## Amendment 15 — İade, yapıldığı günün raporundan düşülür (2026-12-25)

**Durum:** Accepted (ADR-063 K8'in rapor karşılığı)

- **K1.** Mevcut ciro alanları brüt satış olarak kalır. İadeyi düşen raporlara `refundCents` (artı), `refundCount` ve net alan (`netRevenueCents` / `netTotalCents`, eksi olabilir) eklenir: `today-revenue`, `daily-close` (Z), `snapshot` (X), `payment-distribution`, `trend/daily`, `trend/payment-mix`. CSV'de yeni kolonlar sona eklenir.
- **K2.** Gün, `refunds.store_date`'tir (iadenin yapıldığı gün). X raporu zaman kesiti olduğu için `refunds.created_at` kullanır. Geçmiş günün hiçbir raporu değişmez.
- **K3.** Tek sorgu: `apps/api/src/routes/reports/refund-totals.ts`, satışla aynı anlık görüntüde okunur. Yeni bir ciro raporu iadeyi buradan okur ve `refund-reports.test.ts` listelerine eklenir.
- **K4.** İade, paranın **geri verildiği** türden düşer. Yalnız iadesi olan tür `payment-distribution` CSV'sinde kendi satırını alır.
- **K5.** "İptal ve Düzeltmeler" iadeyi `refund` türüyle listeler; `totalLossCents`'e katılmaz (Amd13 K3 ile aynı gerekçe).
- **K6.** Ekranda iade varsa büyük rakam nettir, altında "İade düşüldü: ₺…" yazar, brüt kalan grafikler "İadeler düşülmeden" der; iade yoksa ekran değişmez.

---

## Amendment 16 — İndirim raporda ayrıca görünür, cirodan ikinci kez düşülmez (2026-12-26)

**Durum:** Accepted (ADR-064 K8'in rapor karşılığı)

- **K1.** Ciro alanları indirim **sonrası** satıştır; `orders.total_cents` zaten ödenecek tutardır. `today-revenue`, `daily-close` (Z), `snapshot` (X) ve `trend/daily` yanıtına `discountCents` ve `discountCount` eklenir; ciroyla **aynı sorguda, aynı satırlardan** okunur. Hiçbir net alan indirimi yeniden düşmez.
- **K2.** `discountCount`, `discount_cents > 0` olan ödenmiş siparişlerin sayısıdır. Tutarı sıfıra inmiş kural (tamamı ikram) ve açık ya da iptal hesap sayılmaz.
- **K3.** Tek tanım: `apps/api/src/routes/reports/discount-totals.ts`. Yeni bir ciro raporu indirimi buradan okur ve `discount-reports.test.ts` listesine eklenir.
- **K4.** `closed-orders` satırına `discountCents` eklenir.
- **K5.** "İptal ve Düzeltmeler" indirimi `discount` türüyle listeler: tutar, indirimin yapıldığı saat ve yapanın adı (`actorName`, diğer türlerde `null`). Pencere siparişin iş günüdür. `totalLossCents`'e katılmaz; toplamı `today-revenue.discountCents`'e eşittir. Ad, siparişte saklanan addır; kullanıcı silinse de kalır.
- **K6.** Kalemden toplanan raporlar (`top-selling`, `category-sales`, `trend/product-mix`, Z'deki ilk 5 kategori) liste fiyatıyla kalır. İndirim olan dönemde ekranda "İndirimler düşülmeden" yazar.
- **K7.** CSV'de yeni kolonlar **en sondadır** (Amd15 kolonlarının arkasında). Geçmiş günlerin rakamı değişmez, yalnız sıfır dolu kolon eklenir. İndirim yoksa ekran da değişmez.

---

## Amendment 17 — Platform siparişi ciroda sayılır, parası ayrı satırdır (2026-12-28)

**Durum:** Accepted (ADR-067 K4'ün rapor karşılığı; cironun komisyon düşülmeden gösterimi öneri olarak uygulandı)

- **K1.** Platform siparişi teslim edilince ciroya, sipariş sayısına ve satılan ürüne girer; ek bir kural yoktur, çünkü bildiğimiz paket siparişidir. **Sınır:** menümüzle eşleşmemiş platform ürünü ciroda vardır ama "En çok satanlar" ve kategori raporunda görünmez (bizim ürünümüz değildir); eşleme ekranı (ADR-067 PR-8) bunu söyler.
- **K2.** Platformun ödeyeceği para `platform` ödeme türüdür, ekranda **"Platform alacağı"** yazar. Nakit ve kart toplamlarına girmez. İade kendi türünden düşer (`refund-totals.ts` listesine eklendi).
- **K3.** `trend/payment-mix` günlük kırılımında `platform`, yalnız pencerede platform ödemesi ya da iadesi olan işletmede dördüncü satırdır. Diğerlerinde yanıt ve CSV değişmez.
- **K4.** `today-revenue` yanıtına `platformSalesCents` eklenir: cironun içinde platformdan gelen satış. Sıfırdan büyükse ciro kartının altında "Platform siparişi: ₺… (komisyon düşülmemiş)" yazar. Komisyon hesaplanmaz.
- **K5.** Gün sonu (Z) ve anlık (X) CSV'sine **en sona** `platform_receivable_cents` eklenir: platform ödemelerinin toplamı, iade düşülmeden.
- **K6.** Kapanan ve son siparişler listesinde platform siparişinin adı müşteri adı yerine "Yemeksepeti 42" görünür. Müşterinin kendi adı raporda görünmez. `closed-orders` CSV'si değişmez.
