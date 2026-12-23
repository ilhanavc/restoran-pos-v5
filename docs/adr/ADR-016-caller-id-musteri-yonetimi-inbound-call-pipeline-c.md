## ADR-016 — Caller ID + Müşteri Yönetimi (Inbound Call Pipeline + Customer Domain)

<!-- Status drift düzeltme (Session 70, 2026-06-27): Aşağıdaki "Durum: Proposed" STALE. Bu ADR PR-8a..PR-8e (PR #99 "Caller ID + müşteri yönetimi" + PR #100 "caller-bridge PR-8d .NET 8") ile TAM implement edildi (Sprint 8). Karar kesinleşmiş + shipped → de-facto Accepted; "Proposed" hiç güncellenmemişti. v5.1 backlog item'ları (çoklu hat, arama geçmişi raporu, KVKK silme UI, veresiye) bilinçli ertelenmiş, kabulü bloke etmez. → DURUM: Accepted. -->


- **Durum**: Accepted (2026-05-03 yazıldı; Session 70 2026-06-27'de Proposed→Accepted status-drift düzeltmesi — PR-8a..8e #99/#100 shipped)
- **Tarih**: 2026-05-03

### Bağlam

v3'te (`D:\dev\restoran-pos-v3\server\callerid\`, `client\src\components\callerid\`) çalışan caller-id + müşteri kartı + adres defteri sistemi paket-servisli pide/lokanta operasyonunun temelidir: telefon çaldığında numara ekrana düşer, müşteriyse adres + son sipariş geçmişi prefill, değilse "yeni müşteri" akışı. v3 davranışı `docs/v3-reference/caller-id-and-customer.md`'de özetlendi (3 tablo: customers/customer_phones/customer_addresses, paralel polling bridge'leri, KVKK boşlukları, regex maske bypass eksikliği).

v5'te bu pipeline **push tabanlı** (Socket.IO, ADR-010) ve **KVKK-uyumlu** (retention + minimization + bypass) yeniden inşa edilir. Donanım kullanıcı tarafından **CIDShow C812A** (1 hat USB, `cid.dll` SDK) olarak sabitlendi (Mimari A; Whozz/Twilio reddedildi). Restoran tek bilgisayarlı/tek-station MVP'dir; popup yalnız "ana bilgisayar" (primary station) kullanıcısına gider — broadcast yok.

KVKK riski: telefon = PII. Ham numara minimal süre (30 gün) tutulur, maskeli platform numaraları (Yemeksepeti/Getir/Trendyol Yemek) call_log'a hiç yazılmaz. Kara liste (`is_blacklisted`) operasyonel risk yönetimi (sahte sipariş, taciz) için tutulur — UI'da kırmızı uyarı zorunlu.

Kapsam kilidi: v5.0 MVP içi (CRUD + popup + KVKK retention). v5.1 backlog: çoklu hat (4/8 portlu CIDShow), arama geçmişi raporu, müşteri segmentasyonu, kampanya SMS, sadakat puanı.

### Mimari Diyagramı

```
[PSTN telefon hattı]
        │
        ▼
[CIDShow C812A USB] ── cid.dll (Win32 native)
        │
        ▼
[Restoran PC — Windows]
   ┌──────────────────────────────────────┐
   │  Print Agent (Node.js, mevcut)       │  ← print job pull (ayrı kanal)
   │                                      │
   │  Caller Bridge (.NET 8 Worker Svc)   │  ← YENİ — cid.dll wrapper
   │   • cid.dll event subscribe          │
   │   • normalize TR phone               │
   │   • HTTP POST → Cloud API            │
   │     (X-Bridge-Token header)          │
   └──────────────────────────────────────┘
        │ HTTPS
        ▼
[Cloud API — Hetzner / Express 5]
   POST /bridge/caller-id/incoming
        │
        ├─ 1. Normalize (re-validate)
        ├─ 2. Mask bypass filter (regex array, tenant_settings)
        │       └─ match → 200 { accepted:false, reason:'masked' } EXIT
        ├─ 3. Customer lookup (customer_phones.normalized_phone UNIQUE)
        ├─ 4. INSERT call_logs
        └─ 5. Socket.IO emit → room `tenant:{id}:caller-station`
                                    │
                                    ▼
                          [Web UI — primary station]
                          IncomingCallPopup
                            • bilinen → info + "Sipariş Aç"
                            • bilinmeyen → "Yeni Müşteri Ekle" prefill
                            • is_blacklisted → KIRMIZI + "KARA LİSTE"
```

### Karar

#### Karar 1 — Caller Bridge: Ayrı .NET 8 Windows Service

Bridge **Print Agent'ın PARÇASI DEĞİL**, ayrı Windows Service olarak deploy edilir. Service adı: `restoran-pos-caller-bridge`, binary `CallerBridge.exe`. Repo konumu: `apps/caller-bridge/` (yeni).

Trade-off:
- **A) Print Agent içinde Node.js + node-ffi-napi:** ✗ Reddedildi. node-ffi-napi Windows arm64'te kararsız; Node 22 + native binding ABI rebuild zorunluluğu deployment'ı kırılganlaştırır; Print Agent'ın tek sorumluluk prensibini bozar.
- **B) Ayrı .NET 8 Windows Service + cid.dll P/Invoke:** ✓ **SEÇİLDİ.** CIDShow SDK örnekleri zaten C# (`/tmp/caller-id-sdk/cidshow_CSharp_x64_x86/`); .NET 8 self-contained publish (`dotnet publish -r win-x64 --self-contained`) tek `.exe` üretir; Windows Service host (`Microsoft.Extensions.Hosting.WindowsServices`) battle-tested. 2. servis = 2. update path eksisi var ama ikisi de aynı installer'a paketlenebilir (v5.1: WiX bundle).
- **C) edge-js (Node ↔ .NET hibrit):** ✗ Reddedildi. CLR-in-Node hosting kompleks, debug zor, Print Agent crash → caller bridge ölür.

Yapı: Worker `BackgroundService`, `ICallerIdDevice` abstraction (mock + real), `IBridgeApiClient` (HTTP). Config: `appsettings.json` (`BridgeToken`, `ApiBaseUrl`, `LineCount=1`).

#### Karar 2 — DB Şeması (Migration 027)

Tek migration 4 yeni tablo + 3 ALTER. Tüm tablolar `tenant_id UUID NOT NULL` (ADR-002 multi-tenant RLS).

```sql
CREATE TABLE customers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id),
  full_name VARCHAR(120) NOT NULL,
  is_blacklisted BOOLEAN NOT NULL DEFAULT false,
  blacklist_reason TEXT,                   -- KVKK: kara listeye alma gerekçesi (zorunlu UI'da)
  notes TEXT,
  total_orders INT NOT NULL DEFAULT 0,     -- denormalize counter, sipariş paid'e geçince ++
  last_order_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_customers_tenant_name ON customers(tenant_id, full_name);
CREATE INDEX idx_customers_tenant_blacklist ON customers(tenant_id) WHERE is_blacklisted = true;

CREATE TABLE customer_phones (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id UUID NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  tenant_id UUID NOT NULL REFERENCES tenants(id),
  normalized_phone VARCHAR(20) NOT NULL,   -- '05xxxxxxxxx' canonical
  is_primary BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, normalized_phone)     -- aynı tenant'ta 1 numara → 1 müşteri
);
CREATE INDEX idx_customer_phones_lookup ON customer_phones(tenant_id, normalized_phone);

CREATE TABLE customer_addresses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id UUID NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  tenant_id UUID NOT NULL REFERENCES tenants(id),
  label VARCHAR(50),                       -- "Ev", "İş"
  address_line TEXT NOT NULL,
  district VARCHAR(80),
  neighborhood VARCHAR(80),
  delivery_note TEXT,                      -- "kapı şifresi 1234"
  is_default BOOLEAN NOT NULL DEFAULT false,
  deleted_at TIMESTAMPTZ,                  -- soft delete (Karar 6)
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_customer_addresses_active ON customer_addresses(customer_id) WHERE deleted_at IS NULL;

CREATE TABLE call_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id),
  raw_phone VARCHAR(30),
  normalized_phone VARCHAR(20),
  customer_id UUID REFERENCES customers(id) ON DELETE SET NULL,
  status VARCHAR(20) NOT NULL CHECK (status IN ('ringing','dismissed','opened_order','completed','blacklisted')),
  opened_order_id UUID REFERENCES orders(id) ON DELETE SET NULL,
  station_user_id UUID REFERENCES users(id),  -- popup hangi user'a gitti
  received_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_call_logs_retention ON call_logs(received_at);  -- cron DELETE için
CREATE INDEX idx_call_logs_tenant_recent ON call_logs(tenant_id, received_at DESC);

-- ALTERs
ALTER TABLE orders ADD COLUMN customer_id UUID REFERENCES customers(id) ON DELETE SET NULL;
CREATE INDEX idx_orders_customer ON orders(customer_id) WHERE customer_id IS NOT NULL;

ALTER TABLE tenant_settings ADD COLUMN caller_id_station_user_id UUID REFERENCES users(id);
ALTER TABLE tenant_settings ADD COLUMN caller_id_bypass_patterns TEXT[] NOT NULL DEFAULT ARRAY[
  '^08502\d+',   -- Yemeksepeti
  '^08503\d+',   -- Getir
  '^08504\d+',   -- Trendyol Yemek
  '^03129\d+'    -- platform geri arama (örnek)
]::TEXT[];
```

`call_logs.raw_phone` 30 gün sonra silineceği için "data minimization" prensibi karşılanır (debug/trace için kısa süreli kabul edilebilir).

#### Karar 3 — Telefon Normalize (TR)

Helper: `packages/shared-domain/src/phone.ts` → `normalizeTrPhone(raw: string): string | null`.

Kurallar:
- Tüm boşluk/dash/parantez strip → digit-only
- `+90` veya `0090` prefix → strip → `0` ekle
- 10 hane + `5` ile başlıyor → `0` prefix ekle (`5xxxxxxxxx` → `05xxxxxxxxx`)
- Sonuç regex `^0[2-5]\d{9}$` match ediyorsa döndür, değilse `null`
- Boş/çok kısa/çok uzun → `null`

Test paritesi: `+90 555 123 45 67`, `0(555) 123-4567`, `5551234567`, `00905551234567`, `905551234567`, `0212 555 12 34` → hepsi normalize. Geçersizler: `123`, `+1 555 123 4567` (US), `0900...` (premium).

Bridge ham telefonu API'ye gönderir; API normalize eder (bridge'e güvenmeyiz). Mismatch durumunda raw_phone log'lanır, normalize null ise call_log status `dismissed` + reason `invalid_format`.

#### Karar 4 — Maskeli Numara Bypass (Erken Filtre)

`tenant_settings.caller_id_bypass_patterns TEXT[]` regex array'i (default seed Karar 2). Pipeline:

1. `normalizeTrPhone(raw)` → `normalized` (null ise dismiss)
2. **`if patterns.some(p => new RegExp(p).test(normalized || raw))` → 200 `{ accepted: false, reason: 'masked' }` EXIT** (call_log YAZMA, popup yok)
3. Customer lookup
4. call_logs INSERT
5. Socket.IO emit

Pattern editor UI (admin) v5.1 backlog; MVP'de seed default + manuel SQL UPDATE yeterli.

#### Karar 5 — Primary Station Seçimi: tenant_settings.caller_id_station_user_id

Şema: `tenant_settings.caller_id_station_user_id UUID NULLABLE FK users(id)` (Karar 2).

Gerekçe: Tek tenant + tek station MVP. Kolon `users` tablosuna boolean koymaktan daha temiz çünkü "kim alıcı?" tenant-level karar (admin değiştirir), user-level değil. Multi-station genişlemesi v5.1'de `caller_id_stations UUID[]` ile yapılır (additive).

Frontend: `IncomingCallProvider` mount olduğunda `GET /settings` → `caller_id_station_user_id === currentUser.id` ise Socket.IO `tenant:{tenantId}:caller-station` room'una join eder. Diğer kullanıcılar bu room'a girmez → Socket.IO emit broadcast etmez (ADR-010 §3 namespace+room kuralı).

NULL ise (admin atamamış) hiçbir popup gösterilmez; admin Settings sayfasında uyarı görür ("Caller ID alıcı atanmamış").

#### Karar 6 — Backend Endpoint'leri (10 yeni)

| # | Method + Path | RBAC | Notes |
|---|---|---|---|
| 1 | `POST /bridge/caller-id/incoming` | X-Bridge-Token (env `BRIDGE_TOKEN`, Print Agent ile aynı pattern; `bridgeAuth` middleware reuse) | Body `{ rawPhone, lineNumber?, receivedAt }`. 200 `{ accepted, reason?, callLogId? }`. Tenant ID token'dan resolve edilir (Print Agent gibi tenant-bound token). ➡️ *İleri-referans (2026-11-28):* Amd2 tenant'ı başlıktan aldı; bu satırdaki asıl niyet **ADR-052** ile uygulandı (`cb1_` tenant'a bağlı köprü anahtarı, tenant anahtardan çözülür). |
| 2 | `GET /customers?search=&limit=20` | admin, cashier, waiter | `search` telefon prefix VEYA isim ILIKE. Limit max 50. |
| 3 | `POST /customers` | admin, cashier | Body: `{ fullName, phones: [{ normalizedPhone, isPrimary? }], addresses?: [...] }`. Telefon zorunlu (en az 1), `fullName` zorunlu, addresses opsiyonel. |
| 4 | `GET /customers/:id` | admin, cashier, waiter | Detay + son 10 sipariş + adresler (deleted_at IS NULL). |
| 5 | `PATCH /customers/:id` | admin (blacklist), cashier (notes/name) | `is_blacklisted` set ederken `blacklist_reason` zorunlu. |
| 6 | `POST /customers/:id/addresses` | admin, cashier | Adres ekle. is_default true ise diğerleri auto false. |
| 7 | `PATCH /customers/:id/addresses/:addressId` | admin, cashier | Default toggle + alan güncelleme. |
| 8 | `DELETE /customers/:id/addresses/:addressId` | admin, cashier (**+ waiter** — ADR-039 K2) | **Soft delete** — işaretçi `is_deleted = true` (**boolean**). ⚠️ S141 düzeltmesi: bu satır *"`deleted_at = now()`"* diyordu; `customer_addresses` tablosunda **`deleted_at` kolonu YOK**, `is_deleted` var. Geçmiş siparişler `delivery_address` snapshot tuttuğu için hard delete gereksiz; referansiyel temizlik gelecekte. **İdempotency kontratı (S141'de yazıya geçti — S138 silme denetiminin "ADR'de yazılı değil" bulgusu):** uç **koşulsuz `204`** döner. `softDeleteAddress` satır-sayısı kontrolü yapmayan düz bir UPDATE'tir → var olmayan, **zaten silinmiş** veya **başka müşteriye ait** `addressId` için de `204` gelir, `404` **YOKTUR**. Sonuç olarak idempotenttir (tekrar çağrı durumu değiştirmez) ama **audit olarak değildir**: her çağrı `customer.address_removed` kaydı yazar, yani tekrar çağrı hiçbir şey silmemiş olsa bile ikinci bir denetim kaydı düşer (`remaining_count` aynı kalır). Davranış **bilinçli**; değiştirilmedi, yalnız belgelendi. |
| 9 | `GET /call-logs?limit=50&since=ISO` | admin, cashier | Çağrı geçmişi (max 30 gün). Pagination cursor v5.1. |
| 10 | `POST /orders` | (mevcut) — body'ye `customerId?: UUID` eklenir | Migration 027 FK ile bağ. Snapshot için `delivery_address?: string` da kabul (paket servisinde). |

Tüm zod şemaları: `packages/shared-types/src/customers.ts` + `packages/shared-types/src/call-logs.ts` + `packages/shared-types/src/bridge.ts` (caller-id incoming contract).

Error envelope ADR-006 §5 ile uyumlu (generic 400/403/404, yeni kod yok).

#### Karar 7 — Frontend Mimari

- **`IncomingCallProvider`** (`apps/web/src/features/caller-id/IncomingCallProvider.tsx`) — React context, root level mount. Socket.IO subscribe (yalnız primary station). Audio cue (ringtone mp3 `apps/web/public/sounds/ringtone.mp3`, kullanıcı ilk etkileşim sonrası autoplay unlock). Browser Notification API permission (opsiyonel).
- **`IncomingCallPopup`** — `<Dialog>` modal. State'ler:
  - **Bilinen müşteri:** isim + son sipariş tarihi + default adres + butonlar `Sipariş Aç` (POST /orders prefill `customerId` + `deliveryAddress`) | `Reddet`
  - **Bilinmeyen:** "Yeni müşteri ekle" CTA → `CustomerForm` modal prefill `phone`
  - **Kara liste:** `bg-red-600 text-white`, ikon `⚠️`, başlık "KARA LİSTE — `{reason}`", tek buton `Reddet` (sipariş açma butonu yok)
- **`CustomersPage`** (`/customers`) — MVP içi: liste (search input + tablo) + "Yeni Ekle" buton + satıra tıkla → detay. Pagination v5.1.
- **`CustomerDetailPage`** (`/customers/:id`) — bilgi kartı + adresler grid + son siparişler + blacklist toggle (admin only) + sil yok (KVKK silme talebi v5.1, manuel SQL şimdilik).
- **i18n keys (yeni):** `caller.incoming.title`, `caller.incoming.unknownCta`, `caller.blacklist.title`, `caller.blacklist.reject`, `customer.form.fullName`, `customer.form.phoneRequired`, `customer.list.search`, `customer.list.empty`, `customer.detail.blacklistToggle`, `customer.address.label`, `customer.address.default`, `customer.address.delete`, `customer.address.deliveryNote`. Türkçe glossary'ye ekle: "arayan numara", "müşteri", "kara liste", "teslimat notu".

#### Karar 8 — KVKK + Retention

- **Retention cron:** `apps/api/src/jobs/call-logs-retention.ts` — günde 1 kez (03:00 TR), `DELETE FROM call_logs WHERE received_at < NOW() - INTERVAL '30 days'`. node-cron (lightweight) — pg_cron extension Hetzner managed PG'de yok varsayımı. Job log'u `app_logs` (varsa) veya stdout.
- **Data inventory:** `docs/compliance/kvkk-data-inventory.md` (yeni, MVP içi minimum tablo) — customers (PII: ad+telefon+adres, retention: account-life), call_logs (PII: telefon, retention: 30 gün), customer_addresses (PII: adres, retention: account-life veya soft delete).
- **Minimization tartışması:** `raw_phone` saklamak gerekli mi? Karar: **EVET (30 gün)** — bridge bug'ı debug + maske bypass yanlış pozitif tespit için. 30 gün sonra silinir → kabul edilebilir.
- **Blacklist `blacklist_reason` zorunlu** (Karar 6 #5) — KVKK işleme amacı belgelemesi.
- **Silme talebi (KVKK madde 11):** v5.1 backlog (admin "müşteri sil" → cascade soft delete + call_logs anonymize).
- **Ham telefon log'lama yasağı (CLAUDE.md):** Application log'larına `console.log(rawPhone)` YASAK; sadece DB'ye yazılır.

#### Karar 9 — Test Stratejisi

- **Caller Bridge unit (.NET):** `ICallerIdDevice` mock (event simulator) → `IBridgeApiClient` HTTP recorder → end-to-end "ring → POST" smoke. Gerçek `cid.dll` integration testi manual (donanım gerektirir, CI'da çalışmaz).
- **Backend integration (Vitest + supertest):**
  - 10 endpoint happy path
  - Multi-tenant isolation (tenant A müşterisi tenant B'den görünmez)
  - RBAC matrix (waiter PATCH `is_blacklisted` → 403)
  - Bypass pattern: maskeli numara → 200 `{accepted:false}`, call_log YOK
  - UNIQUE constraint: aynı tenant'ta aynı normalized_phone 2. INSERT → 409
  - Telefon normalize 15+ format
- **Frontend (Vitest + RTL):** `CustomerForm` validation, `IncomingCallPopup` 3 state render, blacklist kırmızı bg snapshot.
- **E2E (Playwright):** Mock Socket.IO emit `caller:incoming` → popup görünür → "Yeni Müşteri Ekle" → kayıt → liste'de görünür.

#### Karar 10 — Migration ve PR Sırası

PR-8 mini-sprint sırası (önerilen):
1. **PR-8a:** Migration 027 + shared-types (customers, call-logs, bridge) + `phone.ts` helper + unit testleri
2. **PR-8b:** Backend — `POST /bridge/caller-id/incoming` + Socket.IO emit + bypass + 10 endpoint backend + integration test
3. **PR-8c:** Frontend — `IncomingCallProvider` + `IncomingCallPopup` + `CustomersPage` + `CustomerDetailPage` + i18n
4. **PR-8d:** `apps/caller-bridge/` — .NET 8 Worker Service + cid.dll wrapper + HTTP client + appsettings + Windows Service install script
5. **PR-8e:** Retention cron job + KVKK data inventory dokümanı

Her PR bağımsız mergeable; PR-8d donanım gerektirdiği için manuel kabul testi (kullanıcı restoranda).

### Alternatifler

- **A) v3 polling pattern (file-based bridge → DB poll):** ✗ Reddedildi. Push (Socket.IO, ADR-010) zaten mevcut altyapı; polling latency + DB yükü gereksiz.
- **B) Whozz Looker Ethernet caller-id (network appliance):** ✗ Reddedildi. Kullanıcı CIDShow donanımını zaten satın aldı; ek maliyet + mimari kompleksite gereksiz.
- **C) Twilio cloud caller-id (PSTN forward → cloud webhook):** ✗ Reddedildi. KVKK (yurtdışı veri transferi) + aylık maliyet (~$30/ay) + telefon hattı port riski.
- **D) Print Agent içinde node-ffi-napi ile cid.dll:** ✗ Reddedildi (Karar 1).
- **E) edge-js hibrit (Node ↔ .NET):** ✗ Reddedildi (Karar 1).
- **F) Tek toplu `/customers/full` GraphQL benzeri endpoint:** ✗ Reddedildi. ADR-001 REST convention; widget bağımsızlığı (ADR-015 paritesi).
- **G) `users.is_caller_id_receiver BOOLEAN`:** ✗ Reddedildi. Tenant-level karar (Karar 5), user-level değil.
- **H) call_logs sonsuz retention:** ✗ Reddedildi. KVKK minimization ihlali; 30 gün yeterli.
- **I) Maskeli numara için call_log YAZ ama popup gösterme:** ✗ Reddedildi. PII minimization → hiç yazma daha temiz.
- **J) Blacklist'i ayrı tablo (`blocked_phones`):** ✗ Reddedildi. Müşteri-level davranış (kişi kara listede, numara değil); customer.is_blacklisted yeterli.

### Sonuçlar

- (+) KVKK uyumlu (30 gün retention, minimization, bypass, blacklist gerekçe zorunlu)
- (+) Push tabanlı (ADR-010 ile uyumlu, latency düşük, DB yükü yok)
- (+) Primary station room → broadcast yok, gereksiz UI gürültüsü minimal
- (+) Maskeli numara bypass → platform spam'i temizlenir, gerçek müşteri trafiği görünür
- (+) Kara liste UI'da agresif (kırmızı bg) → kasiyer hata yapamaz
- (+) `customer_addresses.deleted_at` soft delete → geçmiş sipariş referans bütünlüğü korunur
- (+) `tenant_settings.caller_id_bypass_patterns TEXT[]` → yeni platform numaraları seed güncellemesiyle eklenir, kod deploy gerektirmez
- (−) **2. native servis (Caller Bridge .NET)** deployment + güncelleme yükü; v5.1'de WiX bundle ile Print Agent + Caller Bridge tek installer
- (−) **cid.dll Windows-only** → Linux dev makinede integration test edilemez; mock device + CI'da Windows runner
- (−) `raw_phone` 30 gün saklanması "minimal minimization" eleştirisine açık — kabul: debug için gerekli, kısa süre
- (−) Multi-station MVP'de yok → restoran 2. PC eklerse v5.1 bekler (kabul: kullanıcı tek-PC operasyonunu doğruladı)
- (−) Browser autoplay policy → ringtone ilk kullanıcı etkileşimi sonrası açılır; cold-start ilk çağrıda sessiz olabilir (workaround: login sonrası "test ses" buton)

### Referanslar

- ADR-001 (monorepo — `apps/caller-bridge/` yeni paket)
- ADR-002 §3 (multi-tenant tenant_id RLS — tüm yeni tablolar)
- ADR-003 §7 (snapshot invariant — orders.delivery_address snapshot)
- ADR-004 (Print Agent — bridge token pattern reuse, ayrı servis ayrımı)
- ADR-006 §5 (error taxonomy — generic 400/403/404/409 yeterli)
- ADR-010 §3 (Socket.IO room scoping — `tenant:{id}:caller-station`)
- ADR-014 (orders — `orders.customer_id` FK Migration 027)
- ADR-015 (dashboard — RBAC matrix paritesi)
- v3 READ-ONLY: `D:\dev\restoran-pos-v3\server\callerid\`, `client\src\components\callerid\`, `server\routes\customers.js`
- `docs/v3-reference/caller-id-and-customer.md` (davranış özeti)
- `docs/research/caller-id-pos-best-practices.md` (sektör pratikleri)
- CIDShow SDK: `/tmp/caller-id-sdk/cidshow_CSharp_x64_x86/` (C# referans örnekleri)
- Migration 027 (yeni) — `packages/db/migrations/027_caller_id_customers.sql`
- Yeni paketler: `apps/caller-bridge/` (.NET 8), `apps/web/src/features/caller-id/`, `apps/web/src/features/customers/`
- Yeni shared-types: `packages/shared-types/src/{customers,call-logs,bridge}.ts`
- Yeni shared-domain: `packages/shared-domain/src/phone.ts`
- KVKK: `docs/compliance/kvkk-data-inventory.md` (yeni)

#### §11 — Amendment 1 (2026-05-03 — Excel veri analizi + v3 phone normalize)

**Bağlam:** Kullanıcı v3 müşteri Excel listesini (1398 kayıt) sağladı. Analiz: telefon %74, mahalle %2, adres %9 doluluk. Bakiye/total_amount/discount kolonları Excel'de var ama v3 migration 0007 ile DROP edilmiş — v3 kendisi bu counter'ları kaldırmış.

**Karar 11.1 — Bakiye/cari hesap MVP dışı**
`customers.balance_cents` EKLENMEZ. Veresiye iş akışı v5.1 backlog. Excel'deki Bakiye kolonu import sırasında okunur ama yazılmaz (silently dropped).

**Karar 11.2 — total_amount_cents / total_discount_cents EKLENMEZ**
v3 migration 0007'de DROP edilmiş counter'lar; v5'te de eklenmiyor. Sadece `total_orders` + `last_order_at` denormalized. "Yaşam boyu ciro" ileride raporlar üzerinden hesaplanır (gerçek-zaman, denormalize edilmez).

**Karar 11.3 — Telefon normalize v3 paritesi**
`packages/shared-domain/src/phone.ts` (yeni) — `normalizePhoneTr(input): string`:
- 12 hane `905...` → `0` + slice(2)
- 11 hane `05...` → kalır
- 10 hane `5...` → `0` + input
- 13+ hane `90...` → 90 strip et + 5'le başlıyor + 10 hane → `0` + slice
- Sabit hat / kısa / yabancı (5-9 hane veya 5 ile başlamayan) → rakamlar aynen
- Boş/geçersiz → ""

`isTurkishMobile(input): boolean` — regex `^05\d{9}$`.

Test paritesi: 15+ farklı format input (Excel verisinden örnek alınmalı).

`customer_phones`:
- `raw_phone VARCHAR(30) NOT NULL` (girilen orijinal — debug/trace için)
- `normalized_phone VARCHAR(20) NOT NULL` (canonical)
- `is_mobile BOOLEAN GENERATED` (Postgres) veya app-side türet — `isTurkishMobile(normalized_phone)`
- `UNIQUE (tenant_id, normalized_phone)` — sabit hat + cep aynı normalize ise unique tutar (sabit hat normalize=rakam aynen olduğu için collision riski düşük; pratikte 7-9 hane vs 11 hane çakışmaz)

**Karar 11.4 — Müşteri formu zorunlu alanlar**
- ZORUNLU: full_name (min 2 char), en az 1 telefon (normalize sonrası boş değil)
- OPSİYONEL: notlar, adresler (0+), blacklist (admin only)
- Adres formu (opsiyonel; eklenirse zorunlu alanlar):
  - ZORUNLU: address_line (TEXT, min 5 char)
  - OPSİYONEL: title (default 'Ev'), district, neighborhood, address_note, is_default

**Karar 11.5 — V3 import scripti (yeni alt-PR 8f)**
`apps/api/scripts/import-v3-customers.ts` (yeni dosya):
- Excel okur (`xlsx` veya `exceljs` kütüphanesi — Node.js)
- Her satır:
  1. `full_name` boş veya `<2 char` → SKIP + log
  2. `Telefon` normalize → boş ise customer_phones EKLENMEZ ama customer kaydı yapılır (telefonsuz müşteri)
  3. `Adres` dolu ise customer_addresses INSERT (default true)
  4. `legacy_v3_no` (Excel'in `No` kolonu) → customers tablosuna yazılır, UNIQUE constraint ile idempotent
- Çakışma stratejisi: `INSERT ... ON CONFLICT (tenant_id, legacy_v3_no) DO NOTHING` (idempotent)
- Çıktı raporu: toplam, başarı, skip (sebepleriyle), telefonsuz, adressiz
- CLI: `pnpm --filter @restoran-pos/api exec tsx scripts/import-v3-customers.ts --tenant <uuid> --file <path.xlsx>`
- Parse hata toleransı: telefon float64 (Excel sayıya çevirmiş) → `String(value).split('.')[0]` ile fix

**Karar 11.6 — Migration 027 final şema**
4 yeni tablo (önceki Karar 2'deki şemaya ek):
- `customers.legacy_v3_no BIGINT NULLABLE UNIQUE (tenant_id, legacy_v3_no)` ← import için
- `customer_phones.raw_phone VARCHAR(30) NOT NULL` ← girilen orijinal
- `customer_phones.is_mobile BOOLEAN` (app-side türet veya generated column)
- `customer_addresses.is_deleted BOOLEAN DEFAULT false` ← soft delete (sipariş geçmişi için)

3 ALTER:
- `orders.customer_id UUID NULLABLE FK customers(id)` (CASCADE NULL on customer delete)
- `tenant_settings.caller_id_station_user_id UUID NULLABLE FK users(id)` (primary station)
- `tenant_settings.caller_id_bypass_patterns TEXT[] DEFAULT ARRAY['^0850\d+', '^0440\d+']` (Yemeksepeti/Getir/Trendyol seed)

**Karar 11.7 — 6 alt-PR sırası** (önceki 5'ten 6'ya çıktı):
- 8a: Migration 027 + phone normalize util + shared-types
- 8b: Backend (9 endpoint + RBAC + zod + bypass filter pipeline)
- 8c: Frontend (IncomingCallProvider + Popup + CustomersPage + CustomerDetail + i18n)
- 8d: .NET 8 Caller Bridge servisi (apps/caller-bridge/, cid.dll P/Invoke, HTTP POST + X-Bridge-Token)
- 8e: KVKK retention cron (`call_logs` 30 gün) + docs/compliance/kvkk-data-inventory.md
- 8f: V3 import scripti + 1398 kayıt verify (manuel test sonra)


#### §12 — Amendment 2 (2026-07-07, Session 85) — Caller Bridge Pilot Cutover + Donanım Kilidi (A5)

- **Durum**: Accepted (2026-07-07, Session 85)
- **İlişki**: ADR-016 Karar 1 + §11 (Caller Bridge = .NET 8 Windows Service) amendment'ı. **Yeni runtime kararı DEĞİL** — Karar 1 zaten .NET 8'i seçti ve **kod PR-8d/#100 ile shipped** (`apps/caller-bridge/`, 21 dosya, testli). Bu amendment yalnız *operasyonel pilot cutover* + *donanım varsayım kilidi* getirir. Emsal: ADR-004 Amendment 3 (shipped-ama-donanımda-doğrulanmamış bir yeteneği pilota çekerken go/no-go + `Doğrulanmamış:` disiplini).

##### Bağlam

`active-plan.md` A5 "Caller Bridge (.NET8; blocker değil)" + P5-4 "Caller Bridge ⏳" satırları bridge'i BEKLİYOR gösteriyor; brief de "PowerShell (v3-kanıtlı) vs .NET8 (robust) gerilimini çöz" diye soruyor. **Bu premise bayat.** Gerçeklik doğrulandı (Session 85 kod denetimi):

1. **Runtime kararı KAPALI.** ADR-016 Karar 1 (2026-05-03) .NET 8 Worker Service'i gerekçeli seçti (PowerShell/clipboard = v3 referansı ve reddedilen alternatif A; node-ffi-napi/edge-js reddedildi). Kod var: `apps/caller-bridge/src/` — `Program.cs`, `Devices/CidShowDevice.cs` (P/Invoke `cid.dll`), `Devices/MockCallerIdDevice.cs`, `Http/BridgeApiClient.cs` (Polly retry, `X-Bridge-Token`), `Workers/CallerBridgeWorker.cs` (bounded Channel, drop-oldest), `Logging/PhoneMasking.cs` (`055******67`), `install-service.ps1` (LocalSystem auto-start + failure=restart/5s), Serilog rolling 14 gün, `tests/`.
2. **`.claude/skills/caller-id-bridge/SKILL.md` STALE** — clipboard-poll PowerShell + `apps/desktop/...` (Electron) yollarını gösteriyor; v5'te Electron yok (CLAUDE.md), endpoint adı da yanlış (`/api/caller-id/incoming` yerine gerçek yol `/bridge/caller-id/incoming`). Skill v3 hafızası; v5 gerçeği = bu amendment + `apps/caller-bridge/README.md`.
3. **Bridge donanımda HİÇ çalıştırılmadı.** `cid.dll` P/Invoke imzaları (`cidOpen/cidClose/cidIsRing/cidGetCallerNumber`) vendor C# örneğinden türetildi ama fiziksel C812A'da doğrulanmadı → **`Doğrulanmamış:`** (ADR-004 Amd3'teki codepage-scan emsali gibi, ilk donanım bağlantısında teyit edilecek).

Dolayısıyla açık iş = kod değil, **pilot cutover kararları**: PowerShell'e geri dönülmez (aşağıda gerekçe); donanım varsayımı kilitlenir; deploy/config/token/log spec'i netleşir; OPS'a go/no-go checklist verilir.

##### Karar

**A2.1 — Runtime: .NET 8 TEYİT, PowerShell REDDEDİLDİ (reopen yok).**
Bridge `apps/caller-bridge/` .NET 8 Worker Service olarak kalır. PowerShell clipboard-listener'a dönmek REDDEDİLDİ çünkü: (a) Karar 1 zaten .NET 8'i seçti + kod shipped → ADR-before-code tersine döner, çalışan+testli kod atılır; (b) clipboard-poll kasiyerin panosunu kirletir (v3 zayıf yanı, `caller-id-and-customer.md §1A`), 250-300ms CPU polling; (c) `cid.dll` event modeli line-metadata (çoklu hat) verir, clipboard vermez; (d) self-contained `dotnet publish` tek `.exe` + Windows Service host battle-tested. PowerShell "hızlı/kanıtlı" argümanı v3 için geçerliydi; v5'te kod zaten .NET ve pilotu bloke etmiyor → hız avantajı yok. **`.claude/skills/caller-id-bridge/SKILL.md` bayat işaretlenmeli** (implementer değil, bir doc-hygiene chip'i; bu amendment tek doğru kaynak).

**A2.2 — Donanım varsayımı KİLİTLE: CIDShow C812A, USB-HID, `cid.dll` P/Invoke. Seri-port AT/`RING`+`NMBR=` modem DEĞİL.**
v5 bridge USB-HID cihazı `cid.dll` üzerinden poll eder (`cidIsRing(line)` → `cidGetCallerNumber`), **COM/serial port AÇMAZ**, AT komutu/`RING`/`NMBR=` parse ETMEZ. Config'de COM-port alanı **YOKTUR** (`BridgeOptions`: `ApiBaseUrl`, `BridgeToken`, `LineCount`, `UseMockDevice`, `MockEmitEverySeconds` — hepsi bu). Bu ADR-016 Karar 1 donanım seçimiyle (CIDShow C812A, Whozz/Twilio reddi) tutarlıdır. **⚠️ [USER doğrulaması gerekli]:** Restoranda fiilen bu USB-HID CIDShow cihazı mı var, yoksa RJ11 seri-modem mi? Seri-modem çıkarsa `cid.dll` yolu geçersiz → yeni `ICallerIdDevice` implementasyonu (`SerialPort` + AT parse) gerekir ve bu **ayrı bir amendment** olur (kapsam kilidi). Pilot bu doğrulama olmadan başlamaz.

**A2.3 — API iletim kontratı DEĞİŞMEZ (kod-teyitli).**
Bridge → `POST {ApiBaseUrl}/bridge/caller-id/incoming`. Auth: `X-Bridge-Token` (tenant-bound shared secret) + API tarafı `X-Tenant-Id` header'ı **bridge'den beklemez** — token'dan resolve eder... **DÜZELTME (kod denetimi):** Mevcut API `bridgeCallerIdRouter` `requireBridgeToken` + `requireTenantHeader()` ZİNCİRİ kullanıyor (`routes/caller-id/index.ts:189-191`) → yani **`X-Tenant-Id` UUID header ZORUNLU**. Fakat shipped .NET `BridgeApiClient` YALNIZ `X-Bridge-Token` gönderiyor (`BridgeApiClient.cs:34`), tenant header GÖNDERMİYOR → **canlı olsaydı her POST 400 `TENANT_HEADER_INVALID` alırdı.** Bu bir uçtan-uca kontrat kırığı (memory `feedback_realtime_contract_dead_untested` paterni: shipped ama hiç uçtan-uca koşulmadı). **Karar:** bu bir *bug*, mimari boşluk değil → implementer chip A5-fix: `BridgeApiClient`'a `X-Tenant-Id` header ekle + `BridgeOptions.TenantId` (Guid, appsettings). Bridge tek-tenant olduğu için TenantId statik config'ten gelir. (Alternatif — API'yi token→tenant çözecek şekilde değiştirmek — REDDEDİLDİ: Print Agent ADR-004 pattern'i header-tenant kullanıyor, tutarlılık + agents tablosunda token→tenant lookup yok.) Body şeması SABİT: `{ rawPhone: string(1..30), lineNumber?: int(1..8), receivedAt: ISO-8601 }` = `BridgeIncomingCallSchema`. Yanıt her durumda **200** `{ accepted, reason, callLogId }` (bridge'i bloke etmemek için hata bile 200); bridge sadece `IsSuccessStatusCode`'a bakar.

**A2.4 — Maskeli platform-no filtresi API'DE (köprüde DEĞİL) — kod-teyitli.**
`isMaskedNumber(normalized, tenant_settings.caller_id_bypass_patterns)` API pipeline'ında (`routes/caller-id/index.ts:209`, `utils/caller-id.ts`); köprü HAM numarayı gönderir, filtre/normalize/dedupe hepsi sunucuda (bridge'e güvenilmez — Karar 3). Bridge yalnız KVKK için **log'da** maskeler (`PhoneMasking.Mask`); DB'ye ham gider, retention cron 30 gün siler. Bu doğru seam — DEĞİŞMEZ.

**A2.5 — Dayanıklılık modeli DEĞİŞMEZ (kod-teyitli, yeterli):**
- **Retry:** README Polly (1s/2s/4s) diyor; `BridgeApiClient` timeout 10s. *Not:* Polly policy DI'da bağlı mı implementer teyit etsin (README iddia ediyor, `Program.cs` okunmadı) — bağlı değilse A5-fix ile `AddPolicyHandler` ekle.
- **Duplicate/broadcast:** İki kat — cihaz poll `cidIsRing` bir çağrıyı bir kez verir; asıl dedupe API'de `findRecentDuplicate(5s)` (`index.ts:217`) → aynı numara 5sn içinde `reason='duplicate'`, yeni call_log YOK. Client-side debounce v5'te GEREKSİZ (v3 çift-debounce karmaşası kaldırıldı — `caller-id-and-customer.md §2C`).
- **Tek-örnek (çift-popup önleme):** Windows Service tekil (aynı servis adı iki kez kurulamaz). Popup tek "primary station"a gider (`caller_id_station_user_id` room), broadcast yok → v3'ün "herkese düşer + yarış" sorunu yapısal olarak yok (Karar 5).
- **Offline (API/ağ kopuk):** Bounded Channel(128, DropOldest) → ağ yavaşken cihaz thread bloke olmaz; kalıcı kuyruk YOK → servis restart'ında bekleyen çağrılar KAYBOLUR. **Karar:** pilot için KABUL (paket-servis; kaçan çağrı = müşteri tekrar arar; call_log kalıcı-kuyruk KVKK'da ekstra PII-at-rest riski). Disk-persist dead-letter kuyruğu **v5.1 backlog**. Bu bilinçli bir sadelik, ADR-023 (DB backup) kapsamında değil.

**A2.6 — Yapılandırma + dağıtım (kod-teyitli, tek değişiklik = A2.3 tenant header):**
- Config: `appsettings.json` `Bridge` section — `ApiBaseUrl` (no trailing slash), `BridgeToken`, **`TenantId`** (A2.3 ile YENİ), `LineCount=1`, `UseMockDevice=false`. Secret'lar repoya girmez (`REPLACE_ME` placeholder).
- Token kaynağı: prod'da agent key `/root/pos-secrets.env` `PRINT_AGENT_API_KEY` paterni gibi bridge için ayrı tenant-bound token — **API env `BRIDGE_TOKEN`** ile eşleşmeli (memory `project_prod_server_provisioned`). Bridge ve Print Agent AYNI `BRIDGE_TOKEN`'ı mı paylaşır yoksa ayrı mı? **Karar:** AYRI token önerilir (ilke: minimum yetki + rotasyon izolasyonu) ama MVP'de tek `BRIDGE_TOKEN` env paylaşımı KABUL (tek-tenant, iki lokal servis); ayrıştırma v5.1. **[USER/OPS doğrulaması]:** prod'da hangi env değişkeni set edilecek. ➡️ *İleri-referans (2026-11-28):* "ayrı tenant-bound token" **ADR-052** ile uygulandı (`cb1_` anahtarı, `caller_bridge_keys`; reçete `deploy.md` §12.5). Print Agent bu sırrı hiç kullanmadı (ADR-052 bulgu k).
- Windows'ta çalışma: `install-service.ps1 -ExePath ...` → LocalSystem, `start=auto`, failure=restart/5s×3. `services.msc`'de "Restoran POS — Caller ID Bridge".
- Deploy: `dotnet publish -c Release -r win-x64 --self-contained -p:PublishSingleFile=true` → `C:\restoran-pos\caller-bridge\`; **`cid.dll` (x64) elle kopyalanır** (repoya commit'lenmez — lisans + binary; `.gitignore`'da). WiX bundle (Print Agent + Caller Bridge tek installer) **v5.1** (ADR-016 §Karar 1 eksi + active-plan kapsam-dışı).
- **KVKK log kilidi (CLAUDE.md:125):** Ham telefon uygulama log'una YAZILMAZ. Kod uyumlu (`PhoneMasking` her log'da; `BridgeApiClient`/`Worker` yalnız `masked` basar). İhlal denetimi implementer DoD'unda: `grep -i "rawPhone\|RawPhone" apps/caller-bridge/src` → yalnız HTTP body + mask input'unda görünmeli, `Log*` çağrısında ASLA.

**A2.7 — Kapsam kilidi (v3 paritesi + ertelenenler):**
- Pilot MVP: tek hat (`LineCount=1`), USB-HID C812A, tek primary station popup, 30 gün retention (mevcut Karar 8 cron). = v3 paritesi (v3'ün clipboard+SDK ikili yolu, çift-debounce, legacy `incoming_calls` tablosu, "herkese popup" REDDEDİLDİ — hepsi v5'te sadeleşti).
- **v5.1 backlog (bu amendment'la teyit):** çoklu hat (C814A 4-port), disk-persist offline kuyruk, ayrı bridge token, C#-SDK-imza-versiyonlama, WiX bundle, seri-modem `ICallerIdDevice` (donanım seri çıkarsa), arama-geçmişi raporu, KVKK silme UI. (ADR-016 §Karar 1 + Amd1 backlog'una eklenir, çakışma yok.)

##### Alternatifler (bu amendment'a özel)

- **Yeni "ADR-034: Caller Bridge Runtime" yaz (PowerShell vs .NET yeniden değerlendir).** REDDEDİLDİ: karar zaten Accepted (Karar 1) + kod shipped; yeni ADR shipped kodla çelişir, ADR-before-code'u tersine çevirir. Amendment doğru araç (ADR-004 Amd3 emsali).
- **PowerShell clipboard bridge'e dön (brief'in "hız/kanıtlanmışlık" hissi).** REDDEDİLDİ (A2.1): clipboard kirliliği + polling + line-metadata kaybı + çalışan .NET kodu çöpe. Hız avantajı yok (kod hazır).
- **API'yi token→tenant çözecek şekilde değiştir (bridge tenant header göndermesin).** REDDEDİLDİ (A2.3): Print Agent ADR-004 header-tenant pattern'iyle tutarsız; token→tenant lookup tablosu yok; bridge'e tek satır header eklemek daha ucuz + defansif (`requireTenantHeader` fail-closed kalır).
- **Kalıcı disk-persist offline kuyruğu pilota koy.** REDDEDİLDİ (A2.5): ekstra PII-at-rest (KVKK), paket-serviste kaçan çağrı = tekrar aranır; DropOldest channel yeterli. v5.1.
- **Bridge ve Print Agent için tek paylaşılan `BRIDGE_TOKEN`.** KISMEN KABUL (A2.6): MVP tek-tenant iki-lokal-servis'te paylaşım kabul; ayrı token (minimum yetki) v5.1.

##### Sonuçlar

- (+) Runtime belirsizliği kapandı: .NET 8 teyit, PowerShell/clipboard kapı kapandı; skill bayat işaretlendi → gelecekte tekrar açılmaz.
- (+) Donanım varsayımı yazılı kilit (USB-HID cid.dll, seri-modem değil) → USER doğrulaması net bir go/no-go kapısı.
- (+) **Sessiz kontrat kırığı yakalandı** (bridge `X-Tenant-Id` göndermiyor → canlıda 400); pilot ilk donanım denemesinde saatler kaybetmeden düzeltilecek (implementer chip A5-fix).
- (+) Deploy/config/token/log spec tek yerde; OPS go/no-go checklist'i çıktı olarak var.
- (−) Bridge hâlâ donanımda doğrulanmadı — `cid.dll` imzaları + tenant-header fix + Polly bağlanması ilk fiziksel bağlantıda birlikte test edilecek (`Doğrulanmamış:` üç kalem).
- (−) Offline kalıcı kuyruk yok → servis restart'ında bekleyen çağrı kaybı (kabul: paket-servis, v5.1).
- (−) `active-plan.md`/skill güncelleme borcu doğdu (bu amendment ile doc-code drift düzeltilmeli).

##### İmplementer için net spec (A5-fix chip'i — bu bir DAVRANIŞ değişikliği değil, kontrat düzeltmesi)

**Dosyalar + değişiklikler (yalnızca bunlar; cerrahi — CLAUDE.md directive 7):**
1. `apps/caller-bridge/src/Configuration/BridgeOptions.cs` → `public Guid TenantId { get; set; }` ekle (default `Guid.Empty`).
2. `apps/caller-bridge/src/Http/BridgeApiClient.cs` → ctor'da `X-Tenant-Id` guard: `if (_options.TenantId == Guid.Empty) throw new InvalidOperationException("Bridge:TenantId is required.");` + `_http.DefaultRequestHeaders.Add("X-Tenant-Id", _options.TenantId.ToString());` (mevcut `X-Bridge-Token` satırının yanına).
3. `apps/caller-bridge/src/appsettings.json` → `"Bridge"` section'a `"TenantId": "REPLACE_ME_TENANT_UUID"` ekle (placeholder).
4. `apps/caller-bridge/src/Program.cs` (OKU + teyit) → Polly retry policy (`AddPolicyHandler`, 1s/2s/4s) `HttpClient` DI'ına bağlı DEĞİLSE ekle (README iddia ediyor; değilse README ile kod ayrışık — düzelt).
5. `apps/caller-bridge/README.md` → §3 appsettings örneğine `TenantId` ekle; §5 doğrulama adımına "400 alırsan TenantId/token kontrol et" satırı.
6. `apps/caller-bridge/tests/CallerBridgeWorkerTests.cs` (OKU) → `IBridgeApiClient` recorder mock'ta gönderilen header setinde `X-Tenant-Id` bekleyen assert ekle (qa-engineer teslimi; kontrat regression guard).

**Env/config spec (OPS, cutover günü):**
- API sunucu env: `BRIDGE_TOKEN=<tenant-bound-secret>` (mevcut; Print Agent ile paylaşım kabul veya ayrı — A2.6).
- Bridge `appsettings.json`: `ApiBaseUrl=https://restoranpos.org/api` (**S86 doğrulandı — `/api` prefix ŞART**: API `app.use('/bridge/caller-id', …)` `apps/api/src/app.ts:180` + Nginx `/api/` prefix STRIP `deploy.md`§1 → istek `…/api/bridge/caller-id/incoming`, API `/bridge/caller-id/incoming` görür; çıplak domain SPA'ya düşer/404. `feedback_cookie_path_behind_nginx_strip` emsali — bridge cookie kullanmaz), `BridgeToken=<BRIDGE_TOKEN ile aynı>`, `TenantId=<tenant UUID — api.env TENANT_ID>`, `LineCount=1`, `UseMockDevice=false`.
- Deploy: publish + `cid.dll` x64 kopyala + `install-service.ps1`.

**Go/no-go checklist (pilot, donanım eşliğinde — USER + OPS):**
- [ ] **[USER]** Fiziksel cihaz teyidi: USB-HID CIDShow C812A mı? (Seri-modem ise DUR — A2.2, ayrı amendment.)
- [ ] Mock smoke (donanımsız): `UseMockDevice=true`+`MockEmitEverySeconds=30` → API `tenant:{id}:caller-station` room'una emit + web popup görünür + call_log yazılır.
- [ ] Tenant-header fix doğrulandı: gerçek POST 200 (400 DEĞİL) döner.
- [ ] `cid.dll` x64 yerleşti + `cidOpen rc==0` (log). rc≠0 → README sorun-giderme.
- [ ] Kendini ara → log'da `Ring detected (phone=055******67 line=1)` + `Incoming call posted` + web'de doğru müşteri/bilinmeyen popup.
- [ ] Maskeli platform no (0850…) → popup YOK, call_log YOK (bypass).
- [ ] KVKK log denetimi: log dosyasında ham numara YOK, yalnız maskeli.
- [ ] Servis restart → auto-start + tekrar bağlanır.

##### Amendment 3 (2026-07-07, Session 86) — Cihaz P/Invoke düzeltmesi: fabricated polling → gerçek `SetEvents` callback

- **Durum**: Accepted (2026-07-07, Session 86)
- **Tetikleyici**: Kullanıcı Caller pilotuna başladı (cihaz USB-bağlı doğrulandı) + SDK dosyalarının yerini verdi (`D:\dev\restoran-pos-v3\tools\callerid-sdk-helper` + `store-bridge`). SDK'ya karşı doğrulama yapıldı.

**Bulgu (`Kodda tespit:` — Claude ana-context'te v3 `Program.cs`'i birebir okuyarak teyit etti):** Shipped `CidShowDevice.cs`'in 4 P/Invoke export'u (`cidOpen`/`cidClose`/`cidIsRing`/`cidGetCallerNumber`, StdCall, ANSI, polling) **UYDURMA** — kaynağı bir `/tmp/caller-id-sdk/...` yorumuydu; gerçek SDK'da bu isimler YOK. Gerçek `cid.dll` **tek export** sunar: `SetEvents(callerIdCb, signalCb)` — **cdecl**, **BSTR** string, **callback-push** (DLL çağrıyı iter, poll edilmez). CallerID callback = 5 BSTR (deviceSerial, line, phoneNumber, dateTime, other). İlk donanım çalıştırmasında `cidOpen()` → `EntryPointNotFoundException` → servis anında ölürdü. Yer gerçeği: v3 StoreBridge helper (`tools/callerid-sdk-helper/Program.cs`, net8.0, `NativeLibrary.Load`+`GetExport("SetEvents")`) — çalışan referans; gerçek `cid.dll` de orada (`cidshow_x64\cid.dll` 4.1MB + x86).

**Dürüstlük notu:** §12 Amd2 "kod shipped, yalnız donanım doğrulaması kaldı" premise'i bu katman için fazla iyimserdi — P/Invoke "doğrulanmamış" değil "yanlış"tı. PR #291 readiness HTTP/kontrat katmanını gerçekten test etti (12/12) ama cihaz P/Invoke'u SDK'ya karşı doğrulanmadı (`DllImport` runtime-çözümlü, derleme/mock-test yakalamaz).

**Karar (kullanıcı "direkt yeniden yaz" seçti):** `CidShowDevice.cs` cihaz modeli **polling → `SetEvents` callback** olarak düzeltilir. İmzalar v3 helper'ının kanıtlı yüzeyini yansıtır (**davranış referansı, kopya DEĞİL**):
- 3 `[UnmanagedFunctionPointer(Cdecl)]` delegate: `CallerIdCallback` (5×BStr), `SignalCallback` (2×BStr+4×int), `SetEventsDelegate`.
- `NativeLibrary.Load(dllPath)` → `GetExport("SetEvents")` → `Marshal.GetDelegateForFunctionPointer` → **rooted** delegate field'lar (GC-pin; native pointer'ı tutar) → `_setEvents(callerId, signal)`.
- DLL yolu: `cidshow_x64\cid.dll` / `cidshow_x86\cid.dll` **alt-klasör** (vendor konvansiyonu), düz kök değil.
- `cidOpen/cidClose/cidIsRing/cidGetCallerNumber` + poll-loop **SİLİNİR**.
- Callback yalnız **HAM numarayı** `CallReceived` ile fırlatır; normalize/filtre/dedupe API'de (A2.4 değişmez). Log maskeli (`PhoneMasking`, KVKK).
- **`ICallerIdDevice` DEĞİŞMEZ** (zaten event-tabanlı); `Worker`/HTTP/`BridgeApiClient` DEĞİŞMEZ.

**Kapsam:** tek-dosya rewrite + README cihaz bölümü (alt-klasör + SetEvents + troubleshooting). Native yol için birim test YOK (donanım gerektirir; #291 mock/HTTP testleri geçerli kalır).

**Doğrulama sınırı (`Doğrulanmamış:`):** SetEvents cdecl/BStr imzası vendor örneklerinden **"imply"** (v3 `Program.cs:8`; ampirik değil) — v5 aynı belirsizliği miras alır. Ayrıca v3'ün gerçek ÜRETİM yolu `store-bridge\callerid\Cid812Provider.js` = **`node-hid` doğrudan HID okuma**; SetEvents v3'te "aday" kaldı. Yani bu rewrite **derleme-doğru ama donanım-doğrulanmamış**; ilk fiziksel çağrı gerçek testtir. SetEvents patlarsa fallback = .NET HID-read → **ayrı amendment**.

**Alternatifler (reddedildi):** (1) Önce v3 helper'ı cihazda test et — kullanıcı reddetti ("direkt yaz"), risk kabul; (2) doğrudan HID-read yaz — SetEvents daha az kod + v3 net referans, HID gerekirse ayrı amendment.

**✅ DOĞRULAMA KAPANDI (2026-07-16, S97-devamı — C12-A-01):** SetEvents cdecl/BStr imzası fiziksel **C812A (seri 4C27A9624)** üzerinde ampirik teyit edildi. Kanıt zinciri: dükkan-PC logu `CidShowDevice registered SetEvents` (07.07'den beri; bugün yeni build'de yeniden) + gerçek çağrılarda `Ring detected (phone=053******NN line=2)` **maskeli-log** (KVKK ✓) + `Incoming call posted` + prod `call_logs` satırları (16:57:04/16:57:55) + web popup [USER-teyit]. Cutover aynı gün: #307 (Serilog-CWD) + #362 (StartAsync-guard/HostOptions/OnSignal-signal-log) canlı — `CidShow signal` satırları yeni gözlemlenebilirliğin çalıştığının doğrudan kanıtı (eski exe No-op'tu). Gözlemler: cihaz çalma başına `Ring detected`'ı ms-arayla çift tetikleyebiliyor (API 5s dedupe tek kayda indirir, davranış doğru) · çağrısız hat-aktivitesi yalnız `signal` üretir, POST edilmez (tasarım). HID-read fallback GEREKMEDİ.

---

#### §12 — Amendment 4 (2026-09-05, Session 120) — Taşınabilir USB-Recovery / Bağlantı Dayanıklılığı (C12-USB-01)

- **Durum**: Accepted (2026-09-05, Session 120) — implementasyon onaylı; **üretim pilotu donanım go/no-go bekliyor** (aşağı Doğrulama). [USER] pilot kararları K6'da.
- **İlişki**: ADR-016 §11 + §12 Amd3 amendment'ı. Yeni runtime/donanım kararı DEĞİL — cihaz modeli (SetEvents callback, Amd3) korunur; bu amendment yalnız **kopma-tespit + kurtarma** katmanı ekler. Emsal: donanım-varsayım disiplini için ADR-004 Amd3 + ADR-016 §12 Amd2/Amd3 (`Doğrulanmamış:` + go/no-go gate). **Farklı katman uyarısı:** S117 PR #565 tarayıcı↔API **socket** sağlık-kontrolü (`project_caller_id_no_reconnect_gap` çizgisi) tamamen ayrı bir seam'dir — bu amendment köprü↔**USB donanım** kopmasını kapsar, onu değil.

##### Bağlam

Caller Bridge aralıklı olarak gelen aramayı **sessizce** kaçırıyor (`project_caller_id_usb_suspend_theory`). Kanıt (2026-08-12 20:51, no 05363260886): `call_logs`'ta **sıfır kayıt** + nginx'te `POST /api/bridge/caller-id/incoming` için **sıfır istek** → istek hiç gönderilmedi (API reddi değil). Maskeli-numara bypass ekarte. Kullanıcı gözlemi: servis "Running" ama bir süre sonra pasifleşiyor; makineye dokununca (fare/klavye) tekrar çalışıyor — yani "sayfa yenileme düzeltiyor" bir yanılsama, asıl tetik makinenin **uyanması**.

**En olası kök neden (`Doğrulanmamış:` — donanımda teyit edilmedi):** Windows **USB Selective Suspend** makine boştayken CIDShow C812A'yı düşük-güce alıyor; suspend penceresinde gelen çalma kaçıyor ve/veya `cid.dll` binding'i resume sonrası geçersiz kalıyor. **Kod-tarafı boşluk (gerçek, `CidShowDevice.cs`):** cihaz tamamen **push-only** — `StartAsync` bir kez `SetEvents()` çağırır, sonra heartbeat/liveness/reconnect YOK; `cid.dll` sağlık-API'si sunmaz (tek export = `SetEvents`). Kopmayı C# tarafı asla fark edemez çünkü hiç sormaz. Kullanıcı sorunun **hâlâ tekrarladığını** teyit etti (S120).

**Bağlayıcı ürün kısıtı (kullanıcı kararı):** Çözüm **taşınabilir ve kod-tabanlı** olmalı. Kullanıcının sözleri: *"yarın başka işletmelere satarsak herkesin bilgisayarında bu ayarları yapamayız."* → Per-makine manuel Windows ayarı (Aygıt Yöneticisi güç yönetimi / powercfg GUI) KABUL EDİLEBİLİR ÇÖZÜM DEĞİL. Kurulumla otomatik gelmeli, operatör müdahalesi gerektirmemeli (charter: "ileride 2-3 işletme daha").

##### Karar

**Defense-in-depth, üç katman — hepsi kod-tabanlı, kurulumla otomatik gelir, GUI ayarı gerektirmez.** Ana mekanizma: **başlangıçta programatik selective-suspend kapatma (önleme) + periyodik watchdog (tespit) + kademeli re-register / servis-restart (kurtarma).** Tek katmana güvenilmez çünkü seçici-askı cihazı PnP'den düşürmeyebilir (present-ama-uyuyor) ve `cid.dll` sağlık-API'si yok → hiçbir katman tek başına %100 kanıtlı değil; katmanlar birbirini telafi eder.

**K1 — Katman 1: Önleme (birincil, doğrudan hedefli cure).** Servis başlangıcında (`StartAsync` öncesi/başında) selective-suspend **programatik** kapatılır:
- (a) **Global, taşınabilir:** aktif güç şemasında `powercfg /setacvalueindex SCHEME_CURRENT SUB_USB USBSELECTIVESUSPEND 0` (AC+DC) + `powercfg /setactive SCHEME_CURRENT`. LocalSystem admin haklarıyla çalışır (servis zaten LocalSystem — Amd2). **Best-effort:** başarısızlık FATAL DEĞİL, yalnız loglanır (servis çalışmaya devam eder, K2/K3 telafi eder).
- (b) **Per-device (varsa hedefli):** cihazın VID:PID/hardware-id'si bilindiğinde SetupDi ile o cihaz örneğinin power-management "bilgisayarın kapatmasına izin ver" registry flag'i kapatılır. Hardware-id [USER] doğrulamasına bağlı (Açık soru 4); yoksa yalnız (a) uygulanır.
- Bu, THIS kök-nedene (cihazı uyanık tut) en doğrudan yanıt; ama tek başına kanıtlanmış değil → K2/K3 şart.

**K2 — Katman 2: Watchdog (tespit — güvenlik ağı).** Worker'da periyodik zamanlayıcı (`WatchdogIntervalSeconds`, varsayılan **60s**):
- (a) **Cihaz varlığı yoklaması (taşınabilir liveness):** WMI `Win32_PnPEntity` / SetupDi ile CIDShow hardware-id'sinin sistemde enumerated olup olmadığı kontrol edilir. `present→absent→present` geçişi (hard-disconnect/driver-reset sınıfı) → kurtarma tetikler.
- (b) **Opportunistic beat:** her `OnCallerId` **ve** `OnSignal` çağrısında `_lastNativeActivityUtc` güncellenir. Bu YALNIZ destekleyici pozitif-liveness ipucudur — **tek başına "ölü" kararı VERMEZ** (aramalar doğal olarak seyrek; boş saatte "callback yok" ≠ "kopuk", yanlış-pozitif kaynağı). `OnSignal` semantiği donanımda doğrulanmadı → buna BAĞIMLI karar alınmaz (Amd3 `Doğrulanmamış:` mirası).
- (c) **Proaktif tazeleme (opsiyonel, config-gated, varsayılan KAPALI):** `ProactiveReRegisterMinutes` set edilirse binding N dakikada bir kör-tazelenir (present-ama-uyuyor senaryosuna karşı). Varsayılan kapalı çünkü kör-Free+reload native-thread riski taşır (K3'teki thread-güvenlik koşulu geçerli); pilot verisine göre açılır.

**K3 — Katman 3: Kurtarma (kademeli).**
- **Önce in-process re-register:** `NativeLibrary.Free` → `Load` → `GetExport("SetEvents")` → yeni **rooted** delegate'ler → `SetEvents`. **Thread-güvenlik koşulu (zorunlu):** callback'ler native thread'den gelir; re-register bir `SemaphoreSlim`/lock ile serialize edilir, eski `_libHandle` yalnız yeni delegate'ler root'landıktan ve kısa bir quiescence sonrası Free edilir (freed-memory'ye callback = crash riski, Amd3 rooting notu). Re-register kendi içinde try/catch — native'e exception sızmaz.
- **Kademe:** `MaxReRegisterAttempts` (varsayılan **3**, `ReRegisterCooldownSeconds`=**30** aralıkla) başarısız olursa in-process kurtarma bırakılır → **host-stop** (~~temiz süreç sonu~~ hata koduyla süreç sonu, Amd5) → Windows Service recovery (`install-service.ps1` failure=restart/5s×3, Amd2) süreci yeniden başlatır = garantili temiz-durum yolu, yeni altyapı gerektirmez. Süreç-restart'ta bekleyen kuyruk kaybı zaten kabul edilmişti (A2.5, paket-servis).

**K4 — Konfig (`BridgeOptions` — yeni alanlar, hepsi güvenli-varsayılan):**
- `UsbResilienceEnabled` (bool, default **true**) — tüm katmanları tek anahtarla kapatma (mock/dev + acil geri-alma).
- `DisableUsbSelectiveSuspend` (bool, default **true**) — K1.
- `WatchdogIntervalSeconds` (int, default **60**) — K2.
- `ProactiveReRegisterMinutes` (int?, default **null=kapalı**) — K2c.
- `MaxReRegisterAttempts` (int, default **3**) + `ReRegisterCooldownSeconds` (int, default **30**) — K3.
- `DeviceHardwareId` (string?, default **null**) — K1b/K2a; [USER] VID:PID verince doldurulur, boşsa presence-poll devre dışı + K1 yalnız global.
- Mock/non-Windows'ta tüm katman no-op (P/Invoke yok; watchdog `MockCallerIdDevice` ile davranışsal test edilebilir — Doğrulama'ya bkz).

**K5 — KVKK:** yeni loglar (powercfg sonucu, presence-poll, re-register, restart) YALNIZ cihaz kimliği + sayısal durum içerir; telefon numarası ASLA. Mevcut `PhoneMasking` disiplini (CLAUDE.md:125) değişmez.

**K6 — [USER] pilot kararları (S120, 2026-09-05):**
- **Kurtarma (K3): pilot için RESTART-ONLY.** In-process re-register (Free+reload) pilotta UYGULANMAZ — `cid.dll`'in Free+reload'a tepkisi donanımda görülmeden native-crash riski alınmaz. Watchdog "ölü/kopuk" tespit edince doğrudan host-stop → Windows Service recovery (Amd2: failure=restart/5s×3). `MaxReRegisterAttempts`/`ReRegisterCooldownSeconds` alanları config'te kalır ama pilot yolu bunları by-pass eder (in-process aşaması gelecekte, donanım-teyidi sonrası açılabilir — Amd3 `Doğrulanmamış:` mirası). `ProactiveReRegisterMinutes` (K2c) da kapalı kalır (aynı Free+reload riski).
- **Önleme (K1): GLOBAL powercfg.** Adanmış POS PC → tüm-makine selective-suspend kapatma kabul (K1a). Per-device (K1b) yalnız `DeviceHardwareId` doldurulunca EK katman olarak uygulanır; şart değil.
- **Watchdog eşikleri (K2/K3): VARSAYILANLAR** (60s poll / 3 / 30s) onaylandı.
- **Kısıt hatırlatma:** presence-poll (K2a) `DeviceHardwareId` gerektirir; [USER] restorandaki Aygıt Yöneticisi'nden VID:PID verene kadar pilotta presence-poll devre-dışı olabilir → o durumda K1 (önleme) tek başına test edilir, hardware-id gelince K2a açılır. Bu implementasyonu BLOKLAMAZ (config alanı hazır).

##### Gerekçe

- **Neden önleme birincil ama tek değil:** selective-suspend'i kapatmak THIS kök-nedene doğrudan yanıttır (cihazı uyandır → çalmayı kaçırma). Ama (i) kanıtlanmadı, (ii) suspend cihazı PnP'den düşürmeyebildiği için presence-poll onu yakalamayabilir, (iii) driver-reset/hard-disconnect gibi diğer sessiz-kopma sınıfları için kurtarma yine gerekir. → katmanlı.
- **Neden watchdog "no-callback timeout" değil presence-poll merkezli:** aramalar seyrek; "N dk callback yok = ölü" yanlış-pozitif üretir ve gerçek müşteri aramasında re-register yaparak (kör Free+reload) çalışan bağlantıyı bozabilir. Presence-poll `cid.dll` içine bağımlı değil, taşınabilir, yanlış-pozitif üretmez.
- **Neden kademeli kurtarma (in-process önce, restart sonra):** in-process re-register hızlı + servis "Running" kalır (gözlemlenebilirlik); ama native Free+reload riskli → K başarısızlıkta zaten yapılandırılmış Service-recovery'ye düş, garantili temiz durum, yeni cron/altyapı yok.
- **Neden taşınabilir:** powercfg + WMI/SetupDi + kod-içi watchdog kurulumla gelir; yeni PC'de sıfır-config çalışır (`feedback_simple_first_ui` zero-config ilkesi). Manuel per-makine ayar ölçeklenmez (kullanıcı kısıtı).

##### Alternatifler

- **Sadece manuel Windows ayarı (Aygıt Yöneticisi/powercfg GUI).** REDDEDİLDİ: ürün kısıtı — taşınabilir değil, her müşteri makinesinde unutulur/bozulur.
- **Sadece önleme (powercfg), tespit/kurtarma yok.** REDDEDİLDİ: kanıtlanmadı + diğer kopma sınıflarını kaçırır; sessiz-ölüm riski sürer.
- **Sadece "no-callback timeout" watchdog.** REDDEDİLDİ: seyrek-arama yanlış-pozitifi + çalışan bağlantıyı kör-re-register ile bozma riski.
- **WM_DEVICECHANGE / RegisterDeviceNotification olay-tabanlı tespit.** ERTELENDİ (opsiyonel gelecek): selective-suspend genelde removal olayı ÜRETMEZ (present-ama-uyuyor) → bu kök-neden için güvenilmez; ayrıca serviste mesaj-pump/HandlerEx karmaşası. Presence-poll daha basit + yeterli.
- **Sadece süreç-restart (in-process re-register yok).** KISMEN — K3 fallback'i bu. In-process'i önce denemek daha hafif; ama [USER] pilotta "restart-only daha güvenli" derse K3 sadeleşir (Açık soru 1).
- **`OnSignal` semantiğine dayalı liveness.** REDDEDİLDİ ana-mekanizma olarak: donanımda doğrulanmadı; yalnız opportunistic beat (K2b).

##### Sonuçlar

- (+) Taşınabilir, zero-config USB-dayanıklılığı → yeni işletme makinesinde manuel ayar gerekmez (ürün kısıtı karşılandı).
- (+) Katmanlı → tek katman kanıtlanmazsa diğerleri telafi eder; sessiz-ölüm görünür hale gelir (loglar + restart).
- (+) Watchdog/kurtarma mantığı mock device + unit test ile doğrulanabilir (donanımsız CI).
- (−) Gerçek USB-recovery yalnız restoran donanımında doğrulanır (`Doğrulanmamış:` çok kalem) → go/no-go gate.
- (−) In-process re-register native-thread crash riski taşır → thread-güvenlik koşulu + kademeli fallback zorunlu; yanlış implemente edilirse yeni bir kararsızlık kaynağı olur (adversarial review şart).
- (−) Global powercfg tüm makineyi etkiler (adanmış POS PC'de kabul; per-device K1b tercih edilse de hardware-id'ye bağlı).
- (−) Yeni config yüzeyi + kod karmaşası (kabul: veri-bütünlüğü/UX > basitlik; kaçan çağrı = kayıp müşteri).
- (−) **Restart-storm riski (S120 QA bulgusu — kabul edilmiş sonuç, pilotta izlenecek):** K2a `present→absent→present` döngüsünü (tek poll'de bile) "device-reconnect-cycle" sayıp restart tetikler. Titrek/marjinal bir USB kablosu düzenli blip verirse cihaz kendini toparlasa dahi servis tekrar tekrar restart edilir; frekans yalnız Windows SCM recovery politikasıyla (Amd2: 3×/5s, sonra SCM pes eder → sessiz-ölüm) sınırlıdır — süreç-içi/süreçler-arası bir cooldown YOK (restart-only pilotta bilinçli). **Neden şimdi kod eklenmedi:** süreçler-arası backoff kalıcı-durum + recovery-yolu karmaşası getirir (security-reviewer: "yanlış implemente edilirse yeni kararsızlık kaynağı") ve blip davranışı donanımda henüz gözlenmedi → spekülatif azaltma yerine pilot verisine bağlandı. **İleride gerekirse:** reserved `MaxReRegisterAttempts`/`ReRegisterCooldownSeconds` alanları süreçler-arası backoff için (kalıcı sayaç ile) kullanılabilir.

##### Açık sorular (donanım + [USER] kararı)

1. **Kurtarma stratejisi — [USER]:** pilot için K3 "in-process re-register → sonra restart" mı, yoksa daha güvenli **restart-only** mı? (`cid.dll`'in Free+reload'a nasıl tepki verdiği donanımda görülmeden kesinleşmez.)
2. **Global powercfg kabul mü — [USER]:** selective-suspend'i tüm makine için kapatmak kabul mü (adanmış POS PC), yoksa yalnız per-device (K1b, hardware-id gerekli) mi?
3. **Watchdog eşikleri — [USER]:** 60s poll / 3 deneme / 30s cooldown varsayılanları uygun mu?
4. **Hardware-id — [USER, donanım]:** CIDShow C812A'nın Aygıt Yöneticisi'ndeki VID:PID/hardware-id'si nedir? (K1b per-device targeting + K2a presence-poll bunu gerektirir; yoksa K1 yalnız global + presence-poll kapalı.)
5. **`Doğrulanmamış:` — donanım:** selective-suspend cihazı PnP'den düşürüyor mu (presence-poll yakalar mı) yoksa present-ama-uyuyor mu (yalnız K1 önleme + K2c proaktif-tazeleme yakalar)? İlk pilot bunu ampirik belirleyecek.

##### Doğrulama

- **Mock + unit test (donanımsız, CI):** watchdog zamanlayıcısı, presence-poll karar mantığı (present/absent/geçiş → kurtarma tetikleme), kademe sayacı (MaxReRegisterAttempts → host-stop), config-gate (`UsbResilienceEnabled=false` → no-op) `MockCallerIdDevice` + enjekte-edilebilir presence-probe soyutlaması ile test edilir. Native P/Invoke (powercfg/SetupDi/Free+reload) **derleme-doğru ama donanım-doğrulanmamış** kalır.
- **Go/no-go gate (pilot, donanım eşliğinde — [USER]+OPS, Amd2 checklist'ine ek):**
  - [ ] Servis başlangıç logunda `USB selective-suspend disabled (scheme=…, result=OK)` (K1 uygulandı).
  - [ ] Makineyi bilerek boşta bırak (uyku penceresi) → sonra ara → çağrı POST edildi mi? (K1 kök-neden testi.)
  - [ ] Cihaz USB'den çıkar/tak → watchdog `device absent`→`device present` → `re-register OK` loglar + sonraki çağrı yakalanır (K2a+K3).
  - [ ] Re-register K kez başarısız → `escalating to service restart` + servis auto-restart + tekrar bağlanır (K3 kademe).
  - [ ] KVKK: tüm yeni loglarda ham numara YOK (yalnız cihaz-id + durum).
  - [ ] `Doğrulanmamış:` soru 5 sonucu kaydedilir (suspend PnP'den düşürüyor mu).
  - [ ] **Restart-storm izleme (S120 QA):** pilot süresince servis-restart sıklığı gözlenir. Titrek-kablo/marjinal-bağlantı kaynaklı tekrarlı restart görülürse → süreçler-arası backoff (reserved cooldown alanları) ayrı iş olarak açılır. Görülmezse mevcut restart-only yeterli sayılır.

##### Pilot sonucu (S120, 2026-09-05 — restoran PC'sine cutover yapıldı)
Kod restoran PC'sine (`C:\restoran-pos\caller-bridge`) 3 cutover ile indirildi (self-contained win-x64 + `cutover-caller-bridge.ps1`; yedekler `.bak-*`). Canlı bulgular ve düzeltmeler:
- **[x] K1 GERÇEKTEN uygulandı** — ama ilk denemede powercfg `exitCode=1 "Invalid Parameters"` verdi: `SUB_USB`/`USBSELECTIVESUSPEND` alias'ları bu Windows build'inde kayıtlı değil. Fix (#581): **GUID hedefleme** (`2a737441-…`/`48e6b7a6-…`, locale-bağımsız) + başarı logu artık koşulsuz değil (3 çağrı da exit=0 şartı). v3 cutover'da WRN yok, `powercfg /QUERY` USB selective-suspend=0 (Devre dışı) doğruladı.
- **[x] K2 watchdog başladı** (`hardwareId=VID_1A86&PID_E008`; cihaz serial=4C27A9624 PnP ile eşleşti).
- **[x] KVKK** — yeni loglarda ham numara yok (security-reviewer + canlı log teyidi).
- **Yeni donanım bulgusu:** C812A `OnSignal`'ı ~16/sn PUSH ediyor → INFO log taşması (fix #580: →DEBUG, beat korundu). Bu yüksek-frekanslı sinyal aynı zamanda güvenilir kalp-atışı → gelecekte "sinyal-kesildi" watchdog'u present-ama-uyuyor (soru 5) için ayrı ADR amendment adayı.
- **[ ] KALAN [USER]:** gerçek-dünya testi (makine boşta → ara → kaçmıyor mu) + restart-storm gözlemi.

#### §12 — Amendment 5 (2026-12-23) — Kopmada süreç hata koduyla biter

- **Durum**: Accepted (hata düzeltmesi; K3/K6 kararı aynı: kopmada servis yeniden başlar).
- **Sorun**: Amd4 K3 kopmada `StopApplication()` ile kapanıyordu. Bu, Windows'a "normal durdum" (çıkış kodu 0) der; `sc failure` kurtarması yalnız süreç durdu bildirmeden bittiğinde çalışır. Sonuç: kablo bir kez oynarsa köprü, bilgisayar yeniden başlayana ya da servis elle başlatılana kadar kapalı kalırdı. Yerel denemede çıkış kodu 0 görüldü. Canlıda iz yok (29 Kas – 23 Ara arası her gün çağrı kaydı var).
- **Karar**: kopmada süreç günlüğü yazıp **çıkış kodu 1** ile biter (`ExitCodeServiceRestarter`, `Environment.Exit(1)`; Microsoft'un servis kurtarması için belgelediği yol). Elle durdurma ve bilgisayar kapanışı değişmez (kod 0). Kurulu servis ayarı yeterlidir; yalnız yeni exe gerekir.
- **Sonuç**: Windows üç denemeden sonra vazgeçmez, son eylemi (5 sn sonra başlat) yineler; Amd4 "SCM pes eder" ifadesi yanlıştı. Cihaz takılı değilken servis kabaca iki dakikada bir yeniden başlar ve cihaz takılınca kendiliğinden bağlanır. Bu sırada kuyruktaki çağrı kaybolabilir (A2.5 kabulü).
- **Doğrulanmamış:** gerçek Windows servisinde çıkar-tak denemesi dükkânda yapılacak (`caller-bridge-kurulum-smoke.md` §5.1 d).

---

---

**ADR-016 Amendment (2026-12-23) — Caller ID ayarları ve uzun numara (denetim N-27, N-49)**

- `PATCH /settings` istasyon kullanıcısını ve atlama kalıplarını gerçekten yazar, `GET /settings` döndürür. İstasyon aynı işletmenin yöneticisi ya da kasiyeri olmak zorunda (404 `USER_NOT_FOUND`); rolü sonradan mutfağa/garsona çevrilen istasyon arama almaz. Kalıp yalnız "şununla başlayan" olabilir (`^0850`, `^0850\d+`): serbest düzenli ifade tek süreci kilitleyebilirdi. Yeni istasyon, ekranı yeniden bağlanınca çalışır. Ekranı henüz yok.
- 12 haneden uzun numara kısaltılıp eşleştirilmez (§11 v3 paritesinden bilinçli sapma): birleşmiş numara yanlış müşteriyi açardı.

**ADR-016 Amendment (2026-12-23, denetim N-47):** Cihaz açılışta başlatılamazsa (cid.dll yok, sürücü henüz hazır değil) köprü 60 saniyede bir yeniden dener (`Bridge:DeviceStartRetrySeconds`) ve her denemede hata yazar. Eskiden servis "çalışıyor" görünür, bir daha hiç dinlemezdi. Ancak yeni köprü sürümü kurulunca geçerli olur.