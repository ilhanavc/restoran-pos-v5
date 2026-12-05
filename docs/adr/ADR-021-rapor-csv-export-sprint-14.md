## ADR-021 — Rapor CSV Export (Sprint 14)

- **Durum**: Accepted (2026-05-11, kullanıcı onayı Session 58 PR #129)
- **Tarih**: 2026-05-11

### Bağlam

ADR-015 (+ Amendment 1) ile 13 rapor endpoint'i tanımlı; charter Phase 3 madde 5 son maddesi "CSV export" eksik. İşletmeci dış muhasebe (e-mali müşavir) ve kişisel arşiv için Excel'de açabileceği export ister. Bu cross-cutting concern (PII/KVKK, retention, format versioning, audit izi) — ayrı ADR meşru.

v3'te (`D:\dev\restoran-pos-v3\server\routes\reports.js`) rudimentary CSV export yok; v5'te sıfırdan tasarlanır. Kapsam: **server-side CSV üretimi**, anlık download, server'da dosya saklama yok.

### Karar

#### Karar 1 — Endpoint pattern: query param `?format=csv`

**Mevcut endpoint'lere `?format=csv` query param eklenir** — ayrı `/export` route'u **YOK**. JSON default; CSV opt-in. Örnek: `GET /reports/category-sales?range=today&format=csv`.

**Gerekçe:**
- Tek route, tek RBAC, tek auth — duplicate yok.
- Frontend rapor ekranında "İndir" butonu aynı path'e farklı `Accept`/`format` ile request atar.
- Ek route → ek migration footprint, ek shared-types entry → bakım yükü.

**Karşı argüman:** `GET` query param ile content negotiation alışılmış değil (REST'te `Accept` header tercih). Ancak CSV `Accept: text/csv` browser'da fetch ile zor (download trigger için `<a href>` lazım, header set edilmez). Query param browser indirimi için pragmatik.

**Alternatif (reddedildi):** `GET /reports/<name>/export?format=csv` — gereksiz path nesting, RBAC duplikasyonu.

#### Karar 2 — Response format

- `Content-Type: text/csv; charset=utf-8`
- `Content-Disposition: attachment; filename="<filename>"`
- **Encoding: UTF-8 + BOM** (`﻿` başta) — Excel TR Türkçe karakterleri (`ç`, `ğ`, `ı`, `ş`, `ü`, `ö`) BOM olmadan bozar.
- **Delimiter: `;` (noktalı virgül)** — Türkiye Excel default ayraçtır, tıkla-aç gerek (TR locale'de virgül = ondalık ayırıcı, çakışma yaratır). Uluslararası tooling için `?delimiter=,` opsiyonu eklenebilir (v5.1 backlog).
- **Line ending: `\r\n`** (CRLF) — Windows + Excel standardı.
- **Quoting:** RFC 4180 — alan içinde `;`, `"` veya CRLF varsa çift tırnağa al, içindeki `"`'yi `""` ile escape et.

#### Karar 3 — Filename şeması

`<report-name>-<tenant-slug>-<YYYY-MM-DD>-<HHmmss>.csv`

Örnek: `category-sales-myrestaurant-2026-05-11-143022.csv`

- `<tenant-slug>`: `tenants.slug` (URL-safe, lowercase, dash-separated). Multi-tenant geleceği için ayraç.
- `<YYYY-MM-DD>` ve `<HHmmss>`: server time (UTC değil — tenant TZ; raporu indiren kullanıcı için anlamlı).
- ASCII only — Türkçe karakter yok (browser/OS download path uyumu).

#### Karar 4 — PII maskeleme (KVKK)

**Mecburi maskeleme alanları:**
- **Telefon** (`recent-orders`, `closed-orders`, `daily-close` order detayında geçerse): `5XX***1234` (ilk 3 + son 4, ortası `***`).
- **Müşteri adı**: `Ahmet K***` (ilk isim tam + soyad ilk harfi + `***`).
- **Adres**: tam blok yerine **mahalle düzeyi** (`Kızılay Mah., Çankaya/Ankara`) — sokak/no maskelenir.

**Maskeleme YAPILMAZ:**
- `cashier_id`, `waiter_id` → personel adı (iç operasyon, KVKK çalışan rıza kapsamında).
- Sipariş id, tutar, ödeme tipi, kategori (PII değil).

**Implementasyon:** `packages/shared-domain/src/pii-mask.ts` saf fonksiyonlar — JSON response'unda da KVKK için kullanılabilecek temel; CSV'de **mecburi**, JSON'da **rol bazlı** (admin tam görür, cashier maskeli — bu ayrı ADR konusu, CSV'de tutar sıkı).

#### Karar 5 — Retention: server cache yok

ADR-015 Karar 6 (no-cache) ile uyumlu — CSV her request'te bellek üzerinde streaming üretilir, response gönderildikten sonra GC'ye bırakılır. Disk yazma yok, S3 yok, presigned URL yok. **Maksimum row limiti 100k** — daha fazlası rate-limit 400 (`REPORT_TOO_LARGE`); büyük export için `range` daraltılır.

Bellek baskısı: streaming CSV writer (`csv-stringify` Node.js stream) → row-by-row write, full result-set bellek tutulmaz.

#### Karar 6 — Audit log zorunlu

Her CSV download `audit_logs` tablosuna yazılır:
- `action='reports.export.csv'`
- `details JSONB`: `{reportName, range/from/to, rowCount, filename, ipAddress}`
- `actor_user_id`: indiren kullanıcı (JWT)

ADR-003 §12 audit_logs şeması mevcut (Sinyal #39); yeni migration **gerekmez**. KVKK denetimi için "kim ne export etti" izlenebilir olmalı — özellikle PII içeren rapor (recent-orders, daily-close customer details).

#### Karar 7 — Format versioning

CSV header satırı **versioned** — ilk satır `# format: v1` yorumu **YOK** (Excel parser'ı bozar). Bunun yerine:
- **Filename suffix**: schema değişirse yeni endpoint adı (örn. `category-sales-v2`) — breaking change ADR ile.
- **Header row** = stable column adları; eklemek **non-breaking** (eski tüketici fazla kolonu ignore), kaldırmak **breaking**.
- v1 header satırı her endpoint için Sprint 14 PR-4'te kilitlenir (`docs/api/csv-schemas.md`).

`?version=v1` query param **şimdi yok** — ihtiyaç olunca eklenir (YAGNI).

### Alternatifler (reddedildi)

1. **Ayrı `/export` route prefix**: `/reports/<name>/export?format=csv` — RBAC duplikasyonu, route şişmesi.
2. **Excel (.xlsx) native**: SheetJS dependency ağır (~1MB), TR muhasebe standardı CSV; xlsx v5.1 backlog.
3. **PDF rapor export**: müşteri PDF (mevcut adisyon) farklı domain — rapor PDF v5.1 backlog.
4. **Email/cron scheduled export**: SMTP gerek, queue gerek; manuel "İndir" MVP'ye yeter.
5. **Server-side cache (Redis snapshot)**: ADR-015 no-cache prensibi tutarlılığını bozar; tek tenant MVP'de gereksiz.

### Sonuçlar

- (+) Charter Phase 3 madde 5 son alt-madde kapanır (CSV export ✅).
- (+) Mevcut endpoint pattern bozulmadan tek kavşaktan content negotiation.
- (+) KVKK uyumlu (PII mask + audit log) — denetimde "kim indirdi" net.
- (+) Server disk/cache yok → operasyonel basitlik.
- (−) `;` delimiter TR-opinionated → uluslararası tüketici manuel ayar yapar (v5.1 `?delimiter=`).
- (−) PII mask iki yerde (CSV + JSON role-based) — kod tekrarını önlemek için `pii-mask.ts` shared-domain modülü zorunlu.
- (−) 100k row hard cap → büyük tarihçe export için "range böl" UX'i gerekir; UI'da uyarı mesajı.
- (−) Audit log her export'ta yazılır → audit_logs hacim artışı; retention cron (Sinyal #44, 2 yıl) hâlihazırda kapsar.

### Kapsam dışı (v5.1 backlog)

- Excel (.xlsx) export
- PDF rapor export (müşteri PDF dışında)
- Email/cron scheduled export
- `?delimiter=,` parametre desteği
- Format versioning `?version=vN`
- Server-side cache / pre-generated daily snapshot CSV

### Açık sorular (architect ↔ ilhan)

1. **Delimiter `;` mi `,` mi?** — Önerim `;` (TR Excel default), karşı görüş varsa `,` evrensel.
2. **PII mask: rol bazlı JSON da maskelensin mi?** — MVP'de CSV mecburi, JSON full (admin/cashier ayrımı v5.1). Şu an admin+cashier ikisi de tam görüyor.
3. **Row hard cap 100k mı, daha düşük mü?** — Tek tenant MVP'de yıllık ~50k sipariş tahmini; 100k güvenli rezerv.
4. **Filename TZ — server UTC mi, tenant TZ mi?** — Önerim tenant TZ (operatör için anlamlı saat).
5. **Audit log row limit aşımı 400 mü 413 mü?** — `REPORT_TOO_LARGE` 400 (client error: range daralt). 413 (Payload Too Large) request body için.

### Cross-ref

- ADR-003 §12 (audit_logs şema)
- ADR-006 §5 (error envelope — `REPORT_TOO_LARGE` yeni kod)
- ADR-015 + Amendment 1 (rapor endpoint'leri)
- charter Phase 3 madde 5 (rapor MVP listesi son alt-madde)
- KVKK çerçevesi (`docs/security/kvkk-checklist.md` — varsa, yoksa Sprint 14'te oluştur)
- Yeni dosya: `packages/shared-domain/src/pii-mask.ts`
- Yeni dosya: `apps/api/src/lib/csv-stream.ts`
- Yeni dosya: `docs/api/csv-schemas.md` (v1 column locks)

<!-- ADR-021 Draft (2026-05-11, Session 58 Sprint 14 prep). 7 karar: query param ?format=csv (route şişmeden), UTF-8 BOM + ; delimiter + CRLF + RFC 4180 quoting, filename pattern with tenant slug, PII mecburi mask (telefon/isim/adres), no server cache + 100k row cap, audit_logs zorunlu, format versioning filename-based (header non-breaking add). 5 alternatif reddedildi (Excel/PDF/email/cache/separate route). 5 açık soru architect/ilhan onayı bekliyor. -->

---

