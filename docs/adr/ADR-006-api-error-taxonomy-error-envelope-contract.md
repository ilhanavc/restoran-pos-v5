## ADR-006 — API Error Taxonomy + Error Envelope Contract

- **Durum**: Accepted
- **Tarih**: 2026-04-26

### §1 — Bağlam

Phase 2 Sprint 1 endpoint'leri (POST /tables, POST /menu/categories, POST /orders, vb.) için tutarlı bir hata yanıtı sözleşmesi gerekiyor. Şu an:

- **ADR-002 §2** auth domain'inde 7 error code tanımlamış (`AUTH_INVALID_CREDENTIALS`, `AUTH_REFRESH_INVALID`, `AUTH_RATE_LIMITED`, `AUTH_CSRF_CHECK_FAILED`, `AUTH_TOKEN_INVALID`, `AUTH_BAD_REQUEST`, `INTERNAL_ERROR`). Bu kodlar **korunur** — bu ADR yalnız genişletir, rename veya silme yapmaz.
- **ADR-003 §10.5 C6** DB `RAISE EXCEPTION` çıktısının UI'a ham sızdırılmaması kuralını forward-ref bırakmıştı.
- **ADR-003 §11.10 (db-migration-guard checklist)** `23505 unique_violation` mapping ve `40001 serialization_failure` retry pattern'ı forward-ref bırakmıştı.
- **`apps/api/src/auth/auth.ts`** içinde inline `try/catch + console.error` blokları var (login, refresh, logout, me) — `errorHandler` middleware'i yok.
- **Phase 2 Sprint 0** active-plan'da bu ADR'yi "🔴 zorunlu" olarak ilk endpoint öncesi gate'i ediyor.

API contract kararlılığı: hata kodları bir kez yayınlandıktan sonra minor version'da (v5.x) değişmez — backend + istemci (web, mobile, print-agent) entegrasyonlarını korur.

### §2 — Error Envelope Format

Tüm hata yanıtlarının (4xx + 5xx) standart JSON şekli:

```typescript
interface ErrorEnvelope {
  error: {
    code: string;          // SCREAMING_SNAKE_CASE, makine-okunabilir, stable contract
    message_key: string;   // 'error.<domain>.<camelCase>', UI t() için i18n key
    details?: unknown;     // validation: per-field map; conflict: çakışan alan adı; vb.
  }
}
```

Örnek:
```json
{ "error": { "code": "AUTH_INVALID_CREDENTIALS", "message_key": "error.auth.invalidCredentials" } }
```

```json
{ "error": { "code": "VALIDATION_ERROR", "message_key": "error.validation.failed",
  "details": { "fields": { "email": "invalid_format", "password": "too_short" } } } }
```

**i18n boundary:** `message_key` naming convention (`error.<domain>.<camelCase>`) bu ADR'de tanımlanır. Key dosya yapısı (`packages/shared-i18n/...`?), UI tüketim paterni (`t(envelope.message_key, envelope.details)`?) ve fallback davranışı **Phase 2 UI ADR'sine** bırakılır — bu ADR yalnız contract sınırını çeker.

> #### §2 Amendment (2026-10-11, Session 141) — kullanıcıya görünen metnin kontratı **`code`**'dur; `message_key` okunmuyor
>
> Yukarıdaki *"Phase 2 UI ADR'sine bırakılır"* maddesi **hiç karara bağlanmadı** ve bu boşlukta istemciler kendi yollarını buldu. S141'de dört istemcinin tamamı tarandı — **`message_key`'i okuyan İSTEMCİ YOK:**
>
> | İstemci | `message_key` | Fiilen kullandığı |
> |---|---|---|
> | web | **yok** | `error.{CODE}` (`apps/web/src/lib/error.ts`, arama sırasında **ilk**) + `admin.users.errors.{CODE}` (ekrana özel, `UsersPage.tsx`) |
> | mobil | **yok** | kendi kod sabitleri (`apps/mobile/src/api/errors.ts`) → `auth.error.*` |
> | print-agent | **yok** (19 `.ts`) | — |
> | caller-bridge | **yok** (21 `.cs`) | — |
>
> Dahası: `errors.ts`'deki **98 `message_key` değerinin 98'i de** istemci sözlüğünde çözülmüyor. Yani alan 98 girdilik, beyan edilmiş ama **hiç okunmayan** bir yüzeydi — ve `errors.test.ts`'in format testi okunmayan bir sözleşmeyi koruyarak **yanlış güven** üretiyordu.
>
> **Karar (ürün sahibi, 2026-10-11): `code` tek kaynaktır.** İstemciler kullanıcıya görünen metni **`error.{CODE}`** üzerinden çözer; `message_key` **geriye-dönük/tavsiye** alanı olarak zarfta **KALIR** ama hiçbir istemci ona güvenmez.
>
> - ✅ `message_key` zarftan **kaldırılmadı** — kaldırmak 98 girdi + format testi + her satır-içi handler + `domainError` imzası demekti; çalışan hiçbir şeyi iyileştirmiyordu.
> - ✅ Naming convention (`error.<domain>.<camelCase>`) ve format testi **kalır** — artık *"okunan metnin kaynağı"* değil, *"beyan edilen anahtarın biçimi"* sözleşmesini korur.
> - ⚠️ **Yeni bir kod eklerken yapılması gereken: istemci sözlüğüne `error.{CODE}` yazmak.** Yalnız `AUTH_MESSAGE_KEYS`'e girdi eklemek kullanıcıya metin **göstermez** — sessizce `error._unknown` ("Beklenmeyen hata oluştu") görünür. S141'de #708 tam bu yüzden `error.AUTH_BASELINE_RATE_LIMITED` ekledi.
> - ⚠️ **Guard sınırı (S141 güvenlik kapısı):** `errors.test.ts`'in registry-completeness testi yalnız `domainError('CODE'` literallerini tarar. **19 kod** satır-içi yanıt gövdelerinde yazılıyor (rate-limit handler'ları, middleware) ve bu taramanın **dışındadır**. S141'de hepsi elle sayıldı → kayıtsız **ger­çek** bulgu **YOK** (`AUTH_REFRESH_REUSE` istemciye hiç gitmiyor — `routes/auth.ts` onu 401 `AUTH_REFRESH_INVALID`'e çeviriyor, *"ayrım sızdırılmaz"*; `MALFORMED_REQUEST_BODY` kendi sabit `message_key`'ini taşıyor). Guard'ı genişletmek isteyen iki yanlış-pozitif tuzağına dikkat etsin: **TS birleşim tipi anotasyonları** (`code: 'A' | 'B'`) ve **kendi `message_key`'ini taşıyan** satır-içi gövdeler.
> - 🟡 **Bilinen küçük boşluk:** `error.MALFORMED_REQUEST_BODY` web sözlüğünde yok → bozuk JSON gönderilirse kullanıcı generic metin görür. Düşük önem (bozuk JSON kullanıcı eylemi değil, istemci hatası), bilinçli bırakıldı.

> #### §2 Amendment (2026-11-05, Session 148) — 5xx log satırındaki `route` alanı **mount DESENİNİ** taşır; `req.baseUrl`'e asla dayanmaz
>
> ##### Bağlam
>
> S145/#746 ile 5xx log satırı teşhis edilebilir hâle geldi (`method`, path şablonu, `tenantId`/`userId`, `pg.{code,constraint,table}`). Kalan eksik: **satırda mount öneki yok.** `errorHandler.ts`'in `routeTemplate(req)` fonksiyonu `${req.baseUrl}${route.path}` döndürüyor, ama Express hata app seviyesindeki error middleware'e ulaşmadan önce router'dan çıkarken `req.baseUrl`'i restore ediyor → alan `''`. Log `/:orderId/items` basıyor; bunun `/orders` mu `/kds` mi olduğu belirsiz. **Bu mekanizma gerçek Express 5.2.1 ile ölçüldü** (varsayım değil) ve `errorHandler.ts`'in kendi JSDoc'unda yazılı.
>
> 🔴 **Bayat güvence düzeltmesi.** Aynı JSDoc *"Mount path'leri PARAMETRESİZ kalmalı… Bugün tüm mount'lar sabit (app.ts)"* diyor. **Bu iddia yanlış.** 2026-11-05'te `apps/api/src/app.ts` koddan sayıldı: **20 mount** var (`/auth` · `/attribute-groups` · `/menu/categories/:id/attribute-groups` · `/products/:id/attribute-groups` · `/tables` · `/menu` · `/orders` · `/kds` · `/users` · `/products` · `/areas` · `/settings` · `/payments` · `/reports` · `/customers` · `/caller-id` · `/bridge/caller-id` · `/print/v1` · `/printers` · `/audit-logs`) ve **ikisi parametreli**: `app.ts:107` + `app.ts:111` (ADR-012 attribute-groups router'ları). Yani yazılı güvence **zaten ihlal edilmiş** durumdaydı — bir "dikkat edin" notu 20 çağrı yerini korumadı. Bu, [[feedback_declared_policy_not_implemented]] dersinin bu ADR'deki örneğidir.
>
> Sonuç tasarımı belirliyor: `req.baseUrl`'i (veya `req.originalUrl`'i) okuyan naif bir düzeltme bu iki router'da **gerçek kategori/ürün UUID'si** basar → log'a takma adlı kişisel veri sızar. Bu hem CLAUDE.md'nin log'a PII yasağına hem `errorHandler`'ın kendi *"ham URL log'a girmez"* kuralına aykırıdır. Çözüm **eşleşen metni değil, `app.use`'a verilen literal deseni** taşımak zorundadır.
>
> ##### Karar
>
> **K1 — Mekanizma: tek giriş kapısı `mount(app, pattern, router)` yardımcısı.** `app.ts` artık `app.use('<path>', router)` çağırmaz; tüm 20 mount tek bir yardımcıdan geçer. Yardımcı içeride `app.use(pattern, recordMount(pattern), router)` yapar; `recordMount` kapanışta tuttuğu **literal deseni** isteğe yazar. Desen derleme zamanında sabittir, istekten türetilmez.
>
> - Alan adı: `req.mountPattern?: string`. Tip genişletmesi `declare global { namespace Express { interface Request { mountPattern?: string } } }` ile yapılır — `apps/api/src/middleware/authenticate.ts` / `bridge-token.ts` / `print-agent-auth.ts`'deki mevcut paterne birebir uyar. **`any` yok** (anayasa); `req.route` daraltması bugünkü `unknown` yaklaşımıyla kalır.
> - `routeTemplate(req)` artık `${req.mountPattern ?? ''}${route.path}` üretir. **`req.baseUrl` okuması tamamen kaldırılır** — fonksiyon gövdesinde hiç geçmez.
> - **Verilen garanti:** *"`mount()` üzerinden kayıtlı her router'ın 5xx satırı tam önekli basar."* Bu garanti bir disiplin notu değil, **K4'teki iki testle** kapatılır. `mount()` dışından eklenen bir router sessizce öneksiz kalacağı için, "atlanan çağrı yeri" riski kod tarama testiyle kırmızıya çevrilir.
>
> **K2 — PII kuralı yapısal, uyarı değil.** Log'a giren değer `app.use`'a verilen desendir; parametreli mount'ta bu **`:id`**'dir, çalışma zamanındaki UUID değil. Yani `/products/:id/attribute-groups/:groupId` basılır, `/products/8f3a…/attribute-groups/…` **asla**. Bu bir *konvansiyon* değil **mekanizma**: `recordMount` isteğe erişmeden deseni kapatır, sızdıracak veriyi hiç görmez. JSDoc'taki *"mount path'leri parametresiz kalmalı"* uyarısı **kaldırılır** (yanlış ve gereksiz); yerine *"mount deseni serbest; parametreli olabilir, log'a desen olarak girer"* yazılır.
>
> **K3 — Route eşleşmeden fırlayan hata.** `route` tek alan kalır (yeni alan açılmaz), üç değerli:
> 1. **Tam** — `mountPattern + route.path` (ör. `/orders/:orderId/items`): route eşleşmiş.
> 2. **Yalnız mount deseni** — (ör. `/orders`): istek router'a girdi ama route eşleşmedi (router-level middleware hatası, router içi 404).
> 3. **`undefined`** — istek hiçbir mount'a girmedi (body-parser/`MALFORMED_REQUEST_BODY`, app seviyesi 404, CORS reddi). Bugünkü davranışla aynı; bu durumda `method` + `pg` alanları teşhisin tek dayanağı kalır ve bu **kabul edilen** sınırdır.
>
> **K4 — Test stratejisi (iki test, ikisi de POZİTİF kontrol).** [[feedback_negative_guarantee_stays_green]]: *"UUID yok"* bir güvence değildir, çünkü alan `undefined` olsa da yeşil kalır.
> - **T1 — davranış testi (`apps/api` entegrasyon):** **parametreli** mount'tan (`/products/:id/attribute-groups`, en riskli vaka) bilinçli 500 fırlatılır; pino çıktısı bir in-memory stream'e alınır ve satırdaki `route` **tam eşitlikle** assert edilir (`toBe('/products/:id/attribute-groups/…')`). Ek olarak: ① önek **var** (`startsWith('/products/')`), ② `:id` **var**, ③ istekte kullanılan gerçek UUID **yok**. ①+② pozitif, ③ destekleyici. Sabit mount'tan (`/orders`) ikinci bir vaka önekin genel durumda da bastığını gösterir.
> - **T2 — kapsam testi (20/20):** `app.ts` kaynağı taranır ve `mount()` dışından yapılan doğrudan `app.use('/…', router)` çağrısı **0** olmalı; ayrıca kayıtlı desen sayısı mount sayısıyla eşleşmeli. Yeni bir router `mount()` atlanarak eklenirse test kırılır — garanti böylece zamana dayanır. Not: `errors.test.ts` registry guard'ının literal-tarama sınırı burada da geçerli (ADR-006 §2 S141 Amendment "Guard sınırı"), bu yüzden T2 **sayıyı** da doğrular, yalnız kalıbı değil.
>
> **K5 — Geriye dönük uyum: hata ZARFI DEĞİŞMİYOR.** §6 stability guarantee'ye dokunulmuyor. `error.code`, `message_key`, HTTP status, `details`, `reference` — hiçbiri değişmez; yeni error code yok, yeni endpoint yok, istemci (web/mobile/print-agent/caller-bridge) tarafında değişiklik gerekmez. **Zenginleşen tek şey sunucu log satırıdır.** Sentry tag/scope şeması da bu amendment'ın kapsamı dışıdır (ADR-040 olduğu gibi kalır).
>
> **K6 — Çoklu-tenant Faz 3 ileriye dönüklüğü (ADR-042).** O faz `/tenants/:tenantId/...` gibi parametreli bir mount getirirse **ek bir karar gerekmez**: desen taşındığı için log `:tenantId` basar, gerçek tenant id'si yoluna girmez (tenant kimliği log'da zaten ayrı `tenantId` alanında, bilinçli ve PII'siz). Faz 3'ün tek yükümlülüğü yeni router'ı `mount()` üzerinden eklemek — ki T2 bunu zorunlu kılar. Bu, bu amendment'ın [[feedback_adr_prewritten_inventory_restale]] dersine cevabıdır: envanter sayısı (20) bayatlasa bile garantiyi test taşır, metin değil.
>
> ##### Gerekçe (değerlendirilen alternatifler)
>
> | Seçenek | Neden reddedildi / seçildi |
> |---|---|
> | **A. `mount()` yardımcısı + `recordMount` (SEÇİLDİ)** | Desen tek yerde yazılır, tek giriş kapısı test edilebilir, PII yapısal olarak imkânsız. Maliyet: `app.ts`'de 20 çağrı yerinin mekanik dönüşümü. |
> | B. Her router dosyasında `router.use(recordMount('/orders'))` | Deseni **iki yere** yazar (mount + router içi) → drift. Birinin değişip diğerinin kalması sessiz yanlış önek üretir; yanlış önek, önek yokluğundan **daha kötü** teşhis. |
> | C. `app.use`'u monkey-patch etmek | Kapsamı otomatik (atlanacak çağrı yeri yok) ama sihirli; 6 ay sonra okunamaz, tip güvenliği zayıf, test harness'ında Express sürümüne bağlı kırılganlık. Anayasa "sürdürülebilirlik > geliştirme hızı". |
> | D. Error middleware'de `req.originalUrl`'ü şablona çevirmek (regex) | Ham URL'den desen üretmek tahmindir; [[feedback_negative_guarantee_stays_green]] tam bu sınıf. UUID'yi kaçırırsa KVKK ihlali log'a yazılır. Reddedildi. |
> | E. Her router'a özel error middleware (`router.use(errorHandler)`) | 20 kopya; ADR-006 §2'nin *"tek merkezi error middleware"* kararını bozar. Envelope tutarlılığı riski. |
>
> ##### Cross-ref
>
> - **`apps/api/src/middleware/errorHandler.ts`** — `routeTemplate` yeniden yazılır; JSDoc'taki iki ifade düzeltilir: ① *"tam öneki basmak ayrı middleware gerektirir (bu PR'ın kapsamı dışı)"* → artık yapıldı, ② *"mount path'leri PARAMETRESİZ kalmalı… bugün tüm mount'lar sabit"* → **yanlıştı**, kaldırılır.
> - **`apps/api/src/app.ts`** — 20 mount `mount()` üzerinden geçer; `app.ts:107` + `app.ts:111` parametreli vakalar.
> - **ADR-006 §2 (S141 Amendment)** — guard'ın literal-tarama sınırı T2'nin tasarımını belirledi.
> - **ADR-006 §6** — stability guarantee **değişmedi** (K5).
> - **ADR-040** — 5xx Sentry raporlaması + `reference` alanı aynen korunur.
> - **ADR-042 Faz 3** — parametreli tenant mount'u ek karar gerektirmez (K6).
> - **ADR-012** — attribute-groups router'ları parametreli mount'un kaynağı.
> - **`docs/audit/23514-teshis-2026-09-27.md` §3 F1** — bu amendment F1'in kapanış parçası (#746'nın tamamlayıcısı).
> - **Kapsam kilidi:** teşhis iyileştirmesi; v5.0 MVP içi. Yeni error code / envelope değişikliği / yeni endpoint **yok**.
>
> <!-- ADR-006 §2 Amendment (2026-11-05, S148) — architect sub-agent; 5xx log `route` alanı mount DESENİNİ taşır: `mount(app, pattern, router)` + `recordMount` → `req.mountPattern`, `req.baseUrl` okuması kaldırılır (Express 5.2.1 router çıkışında restore ediyor, ölçüldü); errorHandler JSDoc'undaki "tüm mount'lar parametresiz" güvencesi YANLIŞTI — 20 mount'tan 2'si parametreli (app.ts:107, app.ts:111) → naif `baseUrl` çözümü log'a UUID sızdırırdı (KVKK); PII güvencesi yapısal (desen = `:id`), iki pozitif test (T1 parametreli mount'tan 500 → `route` tam eşitlik + `:id` var; T2 `app.ts`'de doğrudan `app.use` 0 + 20/20 kapsam); hata zarfı + §6 stability guarantee DEĞİŞMEDİ, yalnız log satırı zenginleşti; ADR-042 Faz 3 parametreli tenant mount'u ek karar gerektirmez. -->

**Stack trace yasağı:** Production'da `error.message`, stack trace, raw SQL veya raw PG error metni envelope'a girmez. Dev ortamında opsiyonel `error.debug` field'ı eklenebilir (Sprint 0 errorHandler kararı; bu ADR'de zorunlu değil).

### §3 — HTTP Status Conventions

| HTTP Status | Error code sınıfı |
|-------------|-------------------|
| 400 Bad Request | `VALIDATION_ERROR`, `AUTH_BAD_REQUEST` (zod parse fail, eksik field, type uyumsuzluğu) |
| 401 Unauthorized | `AUTH_*` ailesi (credentials geçersiz, token expired/invalid, refresh invalid) |
| 403 Forbidden | `ACCESS_DENIED` (authenticate OK, role/scope yetersiz — ADR-002 §6 role matrix) |
| 404 Not Found | `*_NOT_FOUND` (resource yok, soft-deleted) |
| 409 Conflict | `*_CONFLICT`, `RESOURCE_CONFLICT`, `ORDER_INVARIANT_VIOLATED`, `TABLE_ALREADY_OCCUPIED` (DB constraint, business invariant ihlali) |
| 422 Unprocessable Entity | (rezerv — şu an kullanılmıyor; semantic validation için Phase 2 sonrası değerlendirme) |
| 429 Too Many Requests | `AUTH_RATE_LIMITED` (rate limit aşımı) |
| 500 Internal Server Error | `INTERNAL_ERROR` (beklenmeyen hata; production'da stack trace yok) |
| 503 Service Unavailable | (rezerv — DB pool exhaustion / circuit breaker, v5.1+) |

**Kural:** Aynı `error.code` her zaman aynı HTTP status ile döner. `error.code` + HTTP status çiftinin değişmezliği §6'da contract olarak kilitlenir.

### §4 — DB Error → Domain Error Mapping

PG error code → repository exception → HTTP status eşlemeleri (kesin kararlar):

| PG ERRCODE | Repository Exception | HTTP | error.code | Notlar |
|------------|---------------------|------|------------|--------|
| `23505 unique_violation` | `ConflictError` | 409 | `RESOURCE_CONFLICT` | Çakışan alan adı `details.field` içinde döner. (ADR-003 §11.10 resolve.) |
| `40001 serialization_failure` | (yutulur, retry) | — | — | Server-side şeffaf retry **maks 3 deneme**, exponential backoff yok (sabit 50ms). 3 başarısız → 500 `INTERNAL_ERROR`. order_no counter ve payment sequence için kritik (ADR-003 §11.5 + §11.10 resolve). |
| `23502 not_null_violation` | `ValidationError` | 400 | `VALIDATION_ERROR` | DB-side son savunma; bu noktaya gelmesi normalde zod schema bug'ı işareti. Log'a WARN yazılır. |
| `23514 check_violation` | `DomainConstraintError` | 409 | `ORDER_INVARIANT_VIOLATED` | ADR-003 §10 CHECK constraint'leri (ör. `amount_cents > 0`, `is_comp = false OR comp_reason IS NOT NULL`). Constraint adı `details.constraint`'te döner. |

**Açık karar — İlhan'ın seçimi (ADR Accepted ama bu iki noktada karar boş; yanıt geldikten sonra implementer Sprint 0 Madde 2'de bu eşlemeyi koda alır):**

**P0001 RAISE EXCEPTION mapping:**
- **Alternatif A** — DB `RAISE EXCEPTION USING MESSAGE = 'order.invariant.violated'` formatında **sabit İngilizce key** taşır. Service katmanı `err.message`'ı doğrudan `message_key` olarak envelope'a koyar.
  - (+) Tek kaynak (key değişikliği DB migration ile gelir, kod değişmez)
  - (+) Yeni invariant eklenirken yalnız trigger + i18n dosyası güncellenir, service kodu intact
  - (−) DB'ye string format bağımlılığı (i18n kuralı DB layer'a sızar)
  - (−) Migration'da typo riski runtime'da yakalanır, lint zor
- **Alternatif B** — DB `RAISE EXCEPTION` mesajını insan-okunur Türkçe bırakır; **service katmanı pg error mesajını pattern-match** ederek (regex veya tablo lookup) `message_key`'e map eder.
  - (+) DB layer i18n'den tamamen bağımsız (saf SQL), code-style temiz ayrım
  - (+) Eşleme tablosu service'te → unit test ile coverage kolay
  - (−) Eşleme tablosu drift riski (DB'de mesaj değişir, service tablosu güncellenmez → 500)
  - (−) Pattern-match brittle (regex/locale)
- **[x] İlhan kararı (2026-04-26): Alt A — DB `RAISE EXCEPTION USING MESSAGE = '<i18n-key>'` formatında sabit İngilizce key taşır. Service katmanı `err.message`'ı doğrudan `message_key` olarak envelope'a koyar.**

**`23503 foreign_key_violation` mapping:**
- **Alternatif A** — Yeni `ReferenceError extends RepositoryError` sınıfı. errorHandler `ReferenceError` → 409 `REFERENCE_INVALID` mapping yapar.
  - (+) Semantik ayrım net (`ConflictError` = unique çakışma, `ReferenceError` = orphan FK)
  - (+) HTTP 409 vs 500 ayrımı kolaylaşır (FK ihlali genellikle client bug = 409, race condition = 500 ayrımı log'tan yapılır)
  - (−) Hata sınıfı patlaması (her PG error kategorisi için yeni sınıf riski)
  - (−) Repository layer büyür
- **Alternatif B** — Mevcut `RepositoryError` içinde `cause: 'foreign_key' | 'unique' | 'check'` discriminator field'ı taşı. errorHandler `cause`'a göre mapping yapar.
  - (+) Sınıf patlaması yok, repository API kompakt
  - (+) Yeni cause eklemek tek satır
  - (−) Type narrowing daha az ergonomik (instanceof yerine string check)
  - (−) Phase 2 sonrası geri dönmek gerekirse refactor maliyeti
- **[x] İlhan kararı (2026-04-26): Alt B — `RepositoryError` içinde `cause` discriminator. TypeScript discriminated union ile type-safe yapılır:**
```typescript
type RepositoryErrorCause = 'unique' | 'foreign_key' | 'check' | 'not_null' | 'unknown';
interface RepositoryError extends Error { cause: RepositoryErrorCause; }
```

### §5 — Error Code Registry

#### §5.1 — ADR-002 §2 mevcut auth kodları (KORUNUR — rename yok, silme yok)

```
AUTH_INVALID_CREDENTIALS    AUTH_REFRESH_INVALID    AUTH_RATE_LIMITED
AUTH_CSRF_CHECK_FAILED      AUTH_TOKEN_INVALID      AUTH_BAD_REQUEST
INTERNAL_ERROR
```

#### §5.2 — Phase 2 Sprint 0-1 yeni kodlar

**Naming convention:** Domain-specific tercih edilir (ör. `MENU_PRODUCT_NOT_FOUND` vs generic `RESOURCE_NOT_FOUND`). Gerekçe: i18n-key 1:1 eşleme okunabilirliği — `error.menu.productNotFound` UI tarafında doğrudan domain-bağlamlı çeviri verir, generic key'lerin context-aware yorumu zorlaşır. Architect aksini gerekçeli önerebilir; gerekçesiz drift yasak.

Sprint 1 endpoint setine göre **gerçekten kullanılacak** kodlar (active-plan §169-225 Sprint 0 + Sprint 1 brief'leri taranarak; Sprint 1 endpoint'leri henüz brief edilmediği için POST /tables, POST /menu/categories, POST /orders ana hedef alındı):

| Kod | HTTP | Ne zaman fırlatılır | Sprint |
|-----|------|---------------------|--------|
| `VALIDATION_ERROR` | 400 | Request body zod schema parse'ı başarısız — eksik field, tip uyumsuzluğu, format hatası. `details.fields` per-field hata haritası içerir. | Sprint 0 |
| `ACCESS_DENIED` | 403 | JWT geçerli (authenticate OK) ama kullanıcının rolü bu endpoint için ADR-002 §6 role matrix'te yetkisiz. | Sprint 0 |
| `RESOURCE_CONFLICT` | 409 | **Fallback — domain-specific çakışma kodu tanımlıysa O kullanılır, bu kod kullanılmaz.** PG `23505 unique_violation` geldiğinde hangi tabloya/alana ait olduğu belirlenemiyor ise generic fallback. `details.field` çakışan sütun adını içerir (mümkünse). | Sprint 0 |
| `RESOURCE_NOT_FOUND` | 404 | **Fallback — domain-specific 404 kodu tanımlıysa O kullanılır, bu kod kullanılmaz.** `GET /:id` rotasında hangi resource'a ait olduğu belirlenemiyor ise generic fallback. `RepositoryError('not_found')` → bu kod. | Sprint 0 |
| `TABLE_NOT_FOUND` | 404 | `GET /tables/:id` veya `PATCH /tables/:id` — belirtilen `id` o tenant'ta mevcut değil veya soft-deleted. | Sprint 1 |
| `TABLE_ALREADY_EXISTS` | 409 | `POST /tables` — aynı tenant'ta aynı `label` (masa adı, ör. "Masa 3") zaten var. `(tenant_id, label)` UNIQUE constraint çakışması. Yeni masa oluşturma sırasında fırlatılır. | Sprint 1 |
| `TABLE_ALREADY_OCCUPIED` | 409 | `POST /orders` — hedef masada zaten açık bir sipariş var (`orders.status` = 'open' olan satır mevcut — ADR-003 §14.2.B partial UNIQUE). Masa fiziksel olarak meşgul olduğu için yeni sipariş açılamaz. | Sprint 1 |
| `MENU_CATEGORY_NOT_FOUND` | 404 | `GET /menu/categories/:id`, `PATCH /menu/categories/:id` veya bir ürünün `category_id` resolve'u başarısız — o tenant'ta kategori yok veya soft-deleted. | Sprint 1 |
| `MENU_CATEGORY_ALREADY_EXISTS` | 409 | `POST /menu/categories` — aynı tenant'ta aynı isimde kategori zaten var. `(tenant_id, name)` UNIQUE constraint çakışması. | Sprint 1 |
| `MENU_CATEGORY_HAS_PRODUCTS` | 409 | `DELETE /menu/categories/:id` — kategori altında aktif (`deleted_at IS NULL`) `products` satırı var. Cascade soft delete YAPILMAZ (ADR-003 §8.6 Amendment 2026-04-28b — Seçenek A). Admin önce ürünleri başka kategoriye taşımalı veya soft delete etmeli. | Sprint 4 |
| `AREA_NOT_FOUND` | 404 | `PATCH /areas/:id`, `DELETE /areas/:id` veya `PATCH /tables/:id/area` (`area_id` non-null) — belirtilen `id` o tenant'ta mevcut değil veya soft-deleted. Cross-tenant id de aynı kod (no enumeration). ADR-009 Karar 4. | Sprint 5 |
| `AREA_NAME_ALREADY_EXISTS` | 409 | `POST /areas` veya `PATCH /areas/:id` — aynı tenant'ta aynı (case-insensitive, trimmed) isimde aktif bölge var. Migration 007 partial UNIQUE `(tenant_id, lower(trim(name))) WHERE deleted_at IS NULL` ihlali. | Sprint 5 |
| `ATTRIBUTE_GROUP_NOT_FOUND` | 404 | `POST/GET/PATCH/DELETE /attribute-groups/:id` — o tenant'ta yok veya soft-deleted. ADR-012 Karar 12. | Sprint 8c |
| `ATTRIBUTE_GROUP_NAME_ALREADY_EXISTS` | 409 | `POST /attribute-groups` veya `PATCH /attribute-groups/:id` — aynı tenant'ta aynı (case-insensitive trimmed) isimde aktif grup var. Migration 008 partial UNIQUE ihlali. | Sprint 8c |
| `ATTRIBUTE_OPTION_NOT_FOUND` | 404 | `PATCH/DELETE /attribute-groups/:id/options/:optId` — option o tenant'ta veya o grupta yok. | Sprint 8c |
| `ATTRIBUTE_OPTION_NAME_ALREADY_EXISTS` | 409 | `POST/PATCH /attribute-groups/:id/options` — aynı grupta aynı isimde aktif option. Migration 009 partial UNIQUE ihlali. | Sprint 8c |
| `ATTRIBUTE_OPTION_DEFAULT_INVALID` | 422 | `POST/PATCH /attribute-groups/:id/options` — tekli (selection_type='single') grup içinde 2. is_default=true atanması. ADR-012 Karar 7 application-level enforcement. | Sprint 8c |
| `SETTINGS_NOT_FOUND` | 404 | `GET /settings` veya `PATCH /settings` — `tenant_settings` satırı yok. Defansif kod (seed `tenant_settings` satırını garanti eder); bootstrap drift veya manuel DELETE durumunda fırlatılır. | Sprint 6 |
| `SETTINGS_INVALID_TIMEZONE` | 400 | `PATCH /settings` — `timezone` alanı zod IANA regex'i geçtikten sonra DB trigger `validate_timezone` `pg_timezone_names` lookup'ında reddetti (örn. `"Mars/Olympus"` regex pass ama gerçek bir tz değil). Çift savunma: zod erken yakalar, DB trigger son hat. | Sprint 6 |
| `MENU_PRODUCT_NOT_FOUND` | 404 | `POST /orders` — item listesindeki `product_id` o tenant'ta mevcut değil veya soft-deleted. | Sprint 1 |
| `ORDER_NOT_FOUND` | 404 | `GET /orders/:id`, `PATCH /orders/:id` veya sipariş üzerindeki alt işlem — belirtilen `id` o tenant'ta mevcut değil veya hard-deleted. | Sprint 1 |
| `ORDER_INVARIANT_VIOLATED` | 409 | Sipariş iş kuralı DB seviyesinde ihlal edildi — örn. kapalı siparişe ikram ekleme, sıfır item ile sipariş açma (ADR-003 §10.5 C6 resolve). DB `RAISE EXCEPTION` fırlatır; P0001 → Alt A kararına göre `err.message` doğrudan `message_key` olarak kullanılır. | Sprint 1 |
| `ORDER_ITEM_INVALID_STATUS_TRANSITION` | 422 | `PATCH /orders/:orderId/items/:itemId/status` — geçersiz state transition. ADR-020 K3 state machine: `sent → preparing → ready` izinli; `new → preparing/ready` direkt geçiş yasak (POST handler `'sent'` set eder); `served \| cancelled` terminal state'lerden geçiş yok; aynı status idempotent (200 no-op, fail değil). Kitchen rolü PATCH yapar. | Sprint 12 |
| `USER_LAST_ADMIN_PROTECTED` | 409 | `DELETE /users/:id` — silinmek istenen kullanıcı tenant'ın **son aktif admin'i**. Tenant invariant'ı "en az bir admin" — RFC 9110 §15.5.10 state conflict (kaynak state'i isteği reddediyor). ADR-002 §10.3 + §10.4 atomicity kontratı (FOR UPDATE) tarafından fırlatılır. | Sprint 3b |
| `USER_CANNOT_DELETE_SELF`   | 403 | `DELETE /users/:id` — `req.user.sub === id`. Kendini silme reddi RFC 9110 §15.5.4 (actor=target ABAC kuralı); 422 değil çünkü body parse hatası yok, 409 değil çünkü state conflict değil ilişki kuralı. ADR-002 §10.2 tarafından fırlatılır. | Sprint 3b |
| `USER_USERNAME_ALREADY_EXISTS` | 409 | `POST /users` veya `PATCH /users/:id` — aynı tenant'ta aynı (case-insensitive) `username` ile aktif user var. Migration 033 `users_tenant_username_ci_idx` UNIQUE ihlali. ADR-002 §10.11 amendment. | Sprint 0/1 borç (2026-05-08 kapatıldı) |
| `USER_EMAIL_ALREADY_EXISTS` | 409 | `POST /users` veya `PATCH /users/:id` — aynı tenant'ta aynı (case-insensitive) `email` ile aktif user var. Migration 003 `users_tenant_email_ci_idx` UNIQUE ihlali (önceden runtime'da silent 500 → bu amendment application-level handler ekledi). ADR-002 §10.11 amendment. | Sprint 0/1 borç (2026-05-08 kapatıldı) |
| `MENU_CATEGORY_INVALID_ICON` | 400 | `POST /menu/categories` veya `PATCH /menu/categories/:id` — `icon` alanı ADR-011 Amendment 2026-05-01 Karar 2 whitelist'inde (`Pizza`, `UtensilsCrossed`, `Beef`, `Salad`, `Coffee`, `Cake`, `Wine`, `Beer`, `Cookie`, `IceCreamBowl`, `Soup`, `Sandwich`, `Croissant`, `Egg`, `Apple`, `Cherry`, `Fish`, `Drumstick`) yok. zod katmanında pre-DB enforcement; DB'ye string string geçer, CHECK constraint kullanılmaz (whitelist genişlemesi migration'sız ADR amendment ile yapılır). | Sprint 8c |
| `MENU_CATEGORY_INVALID_COLOR` | 400 | `POST /menu/categories` veya `PATCH /menu/categories/:id` — `color` alanı ADR-011 Amendment 2026-05-01 Karar 3 paletinde (`#dc2626`, `#ea580c`, `#d97706`, `#16a34a`, `#0891b2`, `#2563eb`, `#7c3aed`, `#db2777`) yok veya HEX format ihlali. Çift savunma: zod (palet whitelist, 8 renk) + DB CHECK constraint `categories_color_format_check` (HEX format `^#[0-9a-f]{6}$`). zod hatası → 400 burası; DB CHECK ihlali → fallback 400 yine bu kod (palet drift erken yakalanır). | Sprint 8c |

**[x] İlhan onayı (2026-04-26):** Registry §5.2 tamamı onaylandı (naming convention domain-specific tercihi, table/menu/order için 11 kod listesi).

- **Sprint 14 PR-4a (2026-05-11):** `REPORT_TOO_LARGE` (400) eklendi — ADR-021 100k row cap aşımı, CSV export `?format=csv` istemi limit dışına çıktığında. i18n key `error.report.tooLarge`. Domain-specific naming kuralına uygun (`RESOURCE_TOO_LARGE` jenerik fallback yerine raporlar için ayrı kod). HTTP 400 seçimi: response büyüklüğü problemi olduğu için 413 Payload Too Large semantik olarak yanlış (413 request body için), client'ın yapacağı düzeltme `range` daraltmak — RFC 9110 §15.5.1 client error.

- **ADR-014 §12 (2026-06-27, Session 70):** `PAYMENT_EXCEEDS_TOTAL` (400) eklendi — `/payments *_close` overpaid (close anında `SUM(amount_cents) > payable`). i18n key `error.payment.exceedsTotal`. Domain-specific naming (§5.3 rezervindeki generic `PAYMENT_AMOUNT_MISMATCH` yerine close-spesifik kod). underpaid karşılığı mevcut `PAYMENT_INSUFFICIENT_FOR_CLOSE` (Sprint 13, errors.ts). HTTP 400: client düzeltmesi tutarı tam toplama eşitlemek — RFC 9110 §15.5.1. **Drift notu:** Sprint 13 payment kodları registry tablosuna backfill edilmemişti — `apps/api/src/errors.ts` `AUTH_MESSAGE_KEYS` otoriter kaynak, bu tablo temsilî.

- **Sprint 13 backfill (2026-06-27, Session 70 hijyen):** aşağıdaki ADR-014 PR-7 payment kodları (errors.ts'te mevcuttu, tabloda yoktu) kayda geçti:
  - `COMP_ITEM_IN_PAYMENT` (409) — ikram (comped) kalem ödemeye eklenemez. DB trigger C1 (`block_comped_item_in_payment`, ADR-003 §10.5.2) + domain pre-check. `error.payment.compItemInPayment`.
  - `PAYMENT_QTY_EXCEEDS_ORDER_ITEM` (409) — partial-qty allocation `SUM(existing+new) > order_items.quantity` (Migration 023 cross-row guard). `error.payment.qtyExceedsOrderItem`.
  - `PAYMENT_INSUFFICIENT_FOR_CLOSE` (400) — Mod B "Masayı Kapat" (`payOrder`) + `/payments *_close` (ADR-014 §12) underpaid. `error.payment.insufficientForClose`.
  - (`ORDER_ITEM_ALREADY_PAID` errors.ts'te tanımlı ama runtime'da fırlatılmıyor — rezerv; backfill kapsamı dışı.)

#### §5.3 — Phase 2 Sprint 2+ rezervi (YAGNI — bu ADR'de Accepted DEĞİL, kullanılacağı sprint başında tek satır ekleme ile kilitlenir)

| Kod (öneri) | HTTP (öneri) | Sprint |
|-------------|--------------|--------|
| `ORDER_ITEM_NOT_FOUND` | 404 | Sprint 2 (item-level edit) |
| `ORDER_ALREADY_PAID` | 409 | Sprint 2 (payment guard) |
| `PAYMENT_AMOUNT_MISMATCH` | 409 | Sprint 3 (split payment validation) |
| `PAYMENT_TYPE_INVALID` | 400 | Sprint 3 |
| `PRINT_JOB_NOT_FOUND` | 404 | Phase 4 Sprint 1 (print job lookup) |
| `PRINT_PAYLOAD_TOO_LARGE` | 400 | Phase 4 Sprint 1 (ADR-004 Soru #7 — 64 KB sınır) |

Bu tablo **referans amaçlıdır**; her kod ait olduğu sprint başında bu ADR'ye eklenir (rename değil ekleme — §6 stability guarantee).

### §6 — Error Code Stability Guarantee

> **`error.code` + HTTP status çifti API contract'ının parçasıdır. Minor version'da (v5.x) değişmez.** Mevcut bir durumun davranışı değişse bile mevcut kod silinmez veya yeniden atanmaz — yeni davranış yeni bir kod gerektirir. Bu kural backend + istemci (web, mobile, print-agent) entegrasyonlarını korur.

Pratik sonuçlar:
- Bir kod yanlış HTTP status ile yayınlandıysa: yeni kod açılır + eskisi deprecated marker ile en az 1 minor cycle korunur.
- `message_key` değişebilir (UI sahibidir, çeviri sahibidir — i18n key rename minor change). `error.code` değişemez.
- Major version (v6.x) bump'ında envelope format değişebilir; v5.x içinde değişmez.

### §7 — Auth Endpoint Migration Notu

`apps/api/src/auth/auth.ts` içindeki inline `try/catch + console.error` blokları (login, refresh, logout, me — Phase 1 Görev 12'de yazıldı, commit `e3c4a7f`) Sprint 0 Madde 2 brief'inde yazılacak `errorHandler` (`apps/api/src/errors.ts` + `app.use(errorHandler)` 4-arg signature) tarafından devralınır. Geçiş sırasında:

- ADR-002 §2'deki 7 error code envelope'a `code` + `message_key` formunda taşınır (mevcut response'lar `{ error: { code: '...' } }` formundaydı; envelope'a `message_key` eklenir).
- Inline `console.error` çağrıları logger (Sprint 0 Madde 5 — pino) altyapısına devredilir.
- Mevcut auth.test.ts integration testleri (login → me → refresh → logout zinciri, smoke 6/6) **kırılmadan** geçişin tamamlanması gerekir. Bu Sprint 0 DoD'unun parçasıdır (active-plan L218-223).

Detaylı uygulama haritası (hangi try/catch nereye gidecek, hangi error sınıfı throw edilecek) **Sprint 0 Madde 2 brief'inde** yazılır — bu ADR yalnız sözleşme sınırını çeker.

### §8 — Kapsam Dışı (YAGNI — bu ADR'de tanımlanmaz)

- **i18n key dosya yapısı + UI tüketim paterni** — Phase 2 UI ADR (key dosyaları nerede yaşar, fallback davranışı, `t()` API)
- **Socket.IO error events** — Phase 2 ilk realtime endpoint'inde (KDS / order push); WebSocket error envelope HTTP envelope'tan farklı semantik gerektirebilir, ayrı karar
- **Print Agent hata kodları** — Phase 4 Agent kod sprint'inde (ADR-004 §6 endpoint'leri için: `AGENT_REVOKED`, `PRINT_PAYLOAD_TOO_LARGE` zaten ADR-004'te flag'lendi, taxonomy'ye Phase 4 Sprint 1'de eklenir)
- **Daily-closeout error codes** — Phase 4 daily-closeout ADR
- **Refund error codes** — v5.1 refund ADR
- **Rate limit per-user / per-endpoint matrix** — şu an yalnız login'de `AUTH_RATE_LIMITED`; genel matrix Phase 2 ortası (active-plan L228 erteleme)
- **Circuit breaker / 503 davranışı** — v5.1 (DB pool exhaustion senaryosu)
- **JTI denylist (token revoke before expiry)** — ADR-002 v5.1 backlog
- **KVKK / DSAR error codes** — v5.1 KVKK veri haritası ADR
- **GraphQL / gRPC contract** — REST-only v5.0 (kapsam kilidi; charter)

### §9 — Sonuçlar

- (+) Phase 2 Sprint 1 endpoint'leri tutarlı envelope ile yazılır; her endpoint kendi error format'ını icat etmez.
- (+) ADR-002 §2 + ADR-003 §10.5 C6 + §11.10 forward-ref'leri tek noktada resolve edildi.
- (+) Stability guarantee (§6) backend + 3 istemci (web, mobile, print-agent) sözleşmesini koruyor.
- (+) i18n boundary net: API `message_key` yayınlar, UI çevirir — backend Türkçe metin üretmez (CLAUDE.md "API katmanı `error.code` döner, çeviri UI'da" kuralıyla uyumlu).
- (−) `message_key` API'den geliyor olması, key rename'in iki tarafı koordine etmesini gerektirir (UI key dosyası + API). Mitigation: §6 `message_key` değişebilir kuralı + Phase 2 UI ADR'sinde versioning.
- (−) Domain-specific naming (`MENU_PRODUCT_NOT_FOUND` vs generic) error code sayısını şişirir; Sprint 5+ otomasyon (codegen veya enum üretimi) gerekebilir. Şimdilik manuel registry kabul.
- (+) §4'teki iki açık karar (P0001 Alt A + 23503 Alt B) 2026-04-26'da İlhan kararıyla kilitlendi. Blok kalkmadı.

### §10 — Cross-reference

- **ADR-002 §2**: 7 auth error code korundu, envelope formatı bu ADR'de standartlaştırıldı.
- **ADR-003 §10.5 C6**: DB `RAISE EXCEPTION` → i18n key forward-ref bu ADR §4 (P0001 mapping kararı)'nde resolve.
- **ADR-003 §11.10**: `23505` + `40001` retry pattern forward-ref bu ADR §4 tablosunda resolve.
- **ADR-004 §4 + Soru #7**: `PRINT_PAYLOAD_TOO_LARGE` 400 kodu Phase 4 Sprint 1'de §5.3 rezerv listesinden taxonomy'ye geçecek.
- **CLAUDE.md**: "API katmanı `error.code` döner, çeviri UI'da" kuralı bu ADR'de envelope contract olarak somutlaştı.
- **`active-plan.md` Phase 2 Sprint 0**: Madde 1 bu ADR'nin yazımı; Madde 2 bu ADR'nin implementasyonu (`errors.ts` + `errorHandler`); Madde 4 (`validateBody`) bu ADR §3 `VALIDATION_ERROR` üreticisi.

<!-- ADR-006 Accepted (2026-04-26) — architect sub-agent; envelope { code, message_key, details? } + HTTP status conventions + DB→Domain error mapping (23505/40001/23502/23514 kilit + P0001 Alt A + 23503 Alt B Accepted 2026-04-26) + 7 auth code korundu + 11 Sprint 1 yeni code + 6 Sprint 2+ rezerv + stability guarantee + auth.ts errorHandler migration notu; numbering collision çözüldü (otomasyon ADR-005 olarak kaldı, Error Taxonomy ADR-006). -->

