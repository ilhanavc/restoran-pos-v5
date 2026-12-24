## ADR-002: Auth Stratejisi — JWT, Token Taşıma, Refresh Rotation ve Role Matrix

- **Durum**: Accepted
- **Tarih**: 2026-04-25

### Bağlam

v5 üç tip insan istemcisine (web tarayıcı: kasiyer/müdür/mutfak; mobil: garson; admin paneli aynı web) ve iki tip makine istemcisine (Print Agent — restoran PC'sinde Windows hizmeti; Kitchen Display — sabit tablet/PC) hizmet verecek. CLAUDE.md auth seçimini kilitlemiş: **JWT (access + refresh) + bcrypt**. Bu ADR kilitli olmayan kararları belirler: token taşıma (cookie vs header), token süreleri, refresh stratejisi (stateless vs DB-backed vs RTR), logout akışları, role × endpoint matrisi, makine kimliği, password politikası, JWT payload şeması.

Kısıt: **Redis yok** — token storage = PostgreSQL (ADR-003 §6 multi-tenant ilkesine uygun). Roller kilitli: `admin | cashier | waiter | kitchen` (+ bu ADR'de eklenen makine rolleri). MVP tek tenant; ileride 2-3 işletme. Super-admin v5.0 kapsam dışı.

ADR-003 §6.5 iki forward-ref bıraktı: (a) `users` tenant-scoped mi global mi, (b) `audit_logs.ip_address` doldurma kuralı. Bu ADR (a)'yı resolve eder; (b) §9 sonunda kısa kuralla bağlanır, detayı middleware implementer'a kalır.

### Karar

Aşağıdaki dokuz bölümde kararlar verildi. Özet:

1. **Users tenant-scoped** (`users.tenant_id NOT NULL`), UNIQUE `(tenant_id, username)`. Junction tablo MVP'de yok.
2. **Token taşıma**: web + mobile **her ikisi de Authorization Bearer header**. Web'de access token in-memory, refresh token HttpOnly+Secure+SameSite=Strict cookie'de. Mobil'de her ikisi de `expo-secure-store` (Keychain/Keystore).
3. **Access token süresi**: **30 dakika**. Vardiya boyu sürekli yenileme + revoke responsiveness dengesi.
4. **Refresh token**: **DB-backed + Rotation on Use (RTR) + reuse detection**. Süre **30 gün** (sliding). PostgreSQL'de `refresh_tokens` tablosu, token değeri **SHA-256 hash** olarak saklanır.
5. **Logout**: Üç akış — single-session, all-sessions, admin-force-logout. Hepsi `refresh_tokens` üzerinden.
6. **Role permissions matrix**: Aşağıda tablo. Default-deny.
7. **Makine kimliği**: Print Agent + Kitchen Display için **ayrı `device_credentials` tablosu + uzun ömürlü API key (bcrypt hash, rotateable)**. Insan JWT akışından ayrı.
8. **Password**: bcrypt cost **12**, min **10 karakter**, NIST 800-63B uyumlu (karmaşıklık kuralı yok, breach-list kontrolü v5.1).
9. **JWT payload**: `sub, tenant_id, role, jti, iat, exp, type`. HS256 + 256-bit secret (env). `kid: "v1"` header'da. Audience/issuer claim eklendi.

---

### §1 — Users scope (ADR-003 §6.5 resolve)

**Karar**: **Seçenek A — Tenant-scoped users**.

`users` tablosu:
- `tenant_id UUID NOT NULL REFERENCES tenants(id)`
- `UNIQUE (tenant_id, username)` — aynı `ahmet` kullanıcı adı iki ayrı tenant'ta var olabilir
- `UNIQUE (tenant_id, email)` — email opsiyonel ama varsa tenant içinde tek

**Gerekçe**:
- MVP tek tenant; A ile B arasında pratik fark yok ama A daha basit (junction tablo yok, yetkilendirme middleware tek `tenant_id` claim'iyle çalışır).
- İleride 2-3 işletme: her işletme bağımsız sahip — kullanıcılar paylaşılmaz. Aynı insan iki işletmede çalışacaksa **iki ayrı user satırı** açılır (ayrı şifre, ayrı vardiya). Bu ihtimal nadir (3 işletme × ortalama 8 personel = 24 user, çakışma sıfıra yakın).
- Junction tablo (Seçenek B) super-admin / cross-tenant raporlama gerektirir → v5.0 kapsam dışı (CLAUDE.md ürün sınırı).
- ADR-003 §6 her business tabloda `tenant_id NOT NULL` ilkesini korur, RLS hazırlığı bozulmaz.

**B'ye geçiş yolu** (gerekirse v6'da): `users` global olur, `user_tenant_roles(user_id, tenant_id, role, primary_user_id)` eklenir, mevcut user'lar kendi tenant'ında pivot kayıt alır. Migration karmaşık ama mümkün — bu ADR yolu kapatmıyor.

---

### §2 — Token taşıma stratejisi (web + mobile)

**Karar**:

**Web (React + Vite)**:
- **Access token**: in-memory (React context / Zustand store). Sayfa reload'da kaybolur, refresh ile yenilenir. localStorage **yasak** (XSS'te tüm token sızar).
- **Refresh token**: **HttpOnly + Secure + SameSite=Strict cookie**, `Path=/auth/refresh`. JS okuyamaz (XSS'e kapalı). SameSite=Strict CSRF'i kapatır. CORS açıldıysa `credentials: 'include'`.
- Refresh isteği: `POST /auth/refresh` — cookie otomatik gider, yeni access döner (body'de) + yeni refresh cookie set edilir (RTR).

**Mobile (React Native + Expo)**:
- **Hem access hem refresh token**: `expo-secure-store` (iOS Keychain / Android Keystore — OS-level şifreli).
- Her istek için `Authorization: Bearer <access>` header.
- Cookie kullanmıyoruz — RN'de cookie yönetimi platforma göre değişir, secure-store native ve daha güvenli.

**Neden iki farklı transport**:
- Web'de XSS > CSRF risk profili (XSS yaygın, CSRF SameSite ile çözülür) → HttpOnly cookie en güvenli.
- Mobil'de XSS yok (WebView değil), cookie yönetimi karmaşık → Keychain en güvenli.
- API endpoint aynı (`POST /auth/refresh`); fark sadece transport. Backend `req.cookies.refresh_token ?? req.body.refresh_token` order'ıyla okur.

**CSRF ek savunma**: Web'de `POST /auth/refresh` dışındaki state-changing endpoint'ler header'daki access token ile çalışır → CSRF zaten yok (cookie auth değil). `/auth/refresh` SameSite=Strict + custom header (`X-Refresh-Request: 1`) gerektirir. **Bu header zorunludur** — eksikse backend 403 döner, "savunma var" yanılsamasına yer bırakılmaz.

**CORS kuralı (security-reviewer A1):** `Access-Control-Allow-Credentials: true` ile birlikte `Access-Control-Allow-Origin: *` **kesinlikle yasak**. CORS allowlist tek explicit web origin'e kilitlenir (örn. `https://pos.restoran.com`). Geliştirme ortamında `http://localhost:5173` eklenir; wildcard hiçbir env'de açılmaz.

#### §2.1 — Amendment (2026-06-28) — Mobil body-refresh implementasyonu (ADR-025 K6 ön-koşulu)

**Bağlam:** Yukarıda tasarlanan `req.cookies.refresh_token ?? req.body.refresh_token` ikili-okuma **karara bağlıydı ama implement edilmemişti**: `/auth/login` refresh'i yalnız HttpOnly cookie'de dönüyordu (body'de yok), `/auth/refresh` ise cookie-only okuyordu. React Native cookie-jar tutmadığından mobil garson app (ADR-025) refresh'i alamıyordu. ADR-025 K6 bu amendment'ı ön-koşul olarak işaretledi. Bu amendment §2 tasarımını **uygular**; tasarımı değiştirmez.

**Karar:**

1. **`POST /auth/login` — body-return gate (header-based):** İstek `X-Client: mobile` header'ı taşırsa response body'ye `refreshToken` (plain) eklenir → `{ accessToken, expiresIn, user, refreshToken }`. Header yoksa (web) body'de refresh **yer almaz** — mevcut davranış birebir korunur. `setRefreshCookie` her iki akışta da çağrılır (web kullanır, mobil yok sayar). Header-gate login'de **yeterlidir**: login email+şifre ister; saldırgan kimlik bilgisi olmadan login olamaz.

2. **`POST /auth/refresh` — token-source gate (KRİTİK güvenlik):** Token kaynağı `cookie ?? body` (cookie öncelikli). `X-Refresh-Request: 1` zorunluluğu **korunur** (mobil de gönderir; yoksa 403). Yeni rotated refresh-token'ı response body'de döndürme koşulu **token'ın BODY'den gelmesidir** (`isBodySourced = !cookieTok && !!bodyTok`), `X-Client` header'ı **DEĞİL**:
   - **body-kaynaklı (mobil):** `{ accessToken, expiresIn, refreshToken: <yeniRotatedPlain> }`; cookie SET EDİLMEZ.
   - **cookie-kaynaklı (web):** `setRefreshCookie(res, yeniRefresh)` + body `{ accessToken, expiresIn }` (refresh body'de YOK — mevcut davranış).

3. **Neden token-source, header değil (XSS HttpOnly-bypass önlemi):** Eğer body-return yalnız `X-Client: mobile` header'ına bağlansaydı, tarayıcıdaki XSS HttpOnly cookie'yi `credentials:include` ile otomatik göndertip `X-Client: mobile` header'ı ekleyerek yeni refresh'i JSON yanıtından okuyabilir → HttpOnly korumasını **delerdi**. Token-source gate bunu kapatır: cookie-kaynaklı refresh **ASLA** body'de dönmez; saldırgan body token'ı sağlayamaz (HttpOnly cookie'yi JS okuyamaz).

4. **Değişmeyenler:** Web cookie-only HttpOnly + SameSite=Strict davranışı aynı. `rotateRefreshToken` (RTR + reuse detection) **transport-agnostiktir, dokunulmadı** — reuse detection body-yolunda da çalışır (aynı mobil refresh token 2. kez → family revoke → 401, test ile kanıtlı). Para/DB şeması dokunulmadı. Hata kodları (`AUTH_REFRESH_INVALID` 401, `AUTH_CSRF_CHECK_FAILED` 403) değişmedi.

5. **shared-types drift kapanışı (cerrahi):** `LoginResponseSchema`'ya `expiresIn` (route zaten dönüyordu, şemada eksikti) + `refreshToken?` eklendi; yeni `RefreshResponseSchema` (`{ accessToken, expiresIn, refreshToken? }`) tanımlandı; `RefreshRequestSchema` (`{ refreshToken? }`) route'ta `validateBody` ile tüketildi.

**Cross-ref:** ADR-025 K6, `apps/api/src/routes/auth.ts` (login + refresh handler), `apps/api/src/auth/cookie.ts` (değişmedi), `packages/shared-types/src/auth.ts`, `apps/api/src/__tests__/auth.test.ts` (+9 test). PIN giriş + cihaz fingerprint = v5.1 (ADR-025 K6). İş Kalemi 2b (ABAC/orders) **bu PR kapsamı dışı**.

---

### §3 — Access token süresi

**Karar**: **30 dakika**.

**Gerekçe**:
- 15 dk: Vardiya boyunca (8-12 saat) çok sık refresh — ağ kesintisinde UX riski. Mobile'da garson menü gezerken token süresi dolarsa istek başarısız → fakir UX.
- 1 saat: Çalınan access token 1 saat geçerli — kasiyer telefonu kayıp/çalınma senaryosunda kabul edilemez pencere.
- 24 saat: Stateless revoke imkânsızlığıyla birleşince çok riskli. Reddedildi.
- **30 dk**: Tipik kasa/garson işlem aralığında çoğu istek tek access ile biter. Refresh otomatik (axios interceptor / RN equivalent), kullanıcı görmez. Çalınma penceresi 30 dk — kabul edilebilir.

Otomatik yenileme stratejisi: client `exp - 60s` kala proaktif refresh; 401 dönerse reactive refresh + tek retry.

**Access token revoke edilemezliği (kabul edilmiş risk — DD GUV-6, dokümante 2026-09-12):** Access token stateless bir JWT'dir; verildikten sonra TTL'i (30 dk) dolana dek **tekil olarak iptal edilemez** — DB'de tutulmaz, her istekte yalnız imza + `exp` doğrulanır. Kullanıcı çıkışı / rol değişikliği / hesap askıya alma yalnız **yeni access üretimini** durdurur (refresh token DB-backed + RTR ile anında revoke edilir, §4); halihazırda verilmiş access token kalan ≤30 dk boyunca geçerli kalır. **Azaltım:** kısa TTL (maruziyet penceresi ≤30 dk), refresh revoke + reuse-detection (§4), client logout access'i bellekten (web) / `expo-secure-store`'dan (mobil) siler. Bu 30 dk pencere tek-tenant pilotta **bilinçli kabul edilen risk**tir; anlık-revoke ihtiyacı (token deny-list veya kısa-TTL introspection) doğarsa v5.1 hardening. Kod değişikliği gerekmez — mevcut tasarımın açık kaydı.

---

### §4 — Refresh token stratejisi ve DB şeması

#### §4.1 — Strateji seçimi

**Karar**: **DB-backed + Rotation on Use (RTR) + reuse detection** (Seçenek B + C kombinasyonu).

- **Stateless (A) red**: Logout yok, çalınan token revoke edilemez, "tüm cihazlardan çıkış" imkânsız. Restoran ortamında garson işten ayrılınca anında çıkış şart.
- **Sade DB-backed (B) yetersiz**: Revoke var ama çalınan refresh token'ın kullanıldığı tespit edilemez. Saldırgan + meşru kullanıcı paralel kullanır.
- **B + C (RTR)**: Her refresh kullanımında yeni token üret, eskisini `revoked_at` damgala. Eski token tekrar gelirse → **reuse detected** → o kullanıcının **tüm aktif refresh token'ları invalidate edilir** (ihlal sinyali, security log).

#### §4.2 — refresh_tokens tablosu şeması

> 🔄 **ADR-042 (2026-10-13) — token BİÇİMİ değişti, şema değişmedi.** Plain token artık
> kendini tanımlar: `rt1_<32hex tenant uuid>_<43 karakter base64url>` (eski: yalnız 43
> karakter). Amaç, `/refresh` ve `/logout`'un tenant'ı **sunucu sabitinden değil token'dan**
> çözebilmesi. **Bu bölümün kararları aynen geçerli:** `token_hash` **tam dizge** üzerinden
> alınır (önek kriptografik olarak token'a bağlıdır), plaintext asla saklanmaz,
> `token_hash` global UNIQUE korunur. Öneksiz (cutover öncesi) token'lar varsayılan tenant'a
> düşer ve token ömrü boyunca (azami 37 gün) çalışmaya devam eder.

```sql
CREATE TABLE refresh_tokens (
  id              UUID PRIMARY KEY,                      -- uuidv7 app-side (ADR-003 §3)
  tenant_id       UUID NOT NULL REFERENCES tenants(id),
  user_id         UUID NOT NULL REFERENCES users(id),
  token_hash      BYTEA NOT NULL,                        -- SHA-256(token), 32 byte
  parent_id       UUID NULL REFERENCES refresh_tokens(id),  -- RTR zinciri (önceki token)
  family_id       UUID NOT NULL,                         -- aynı login session'ının tüm token'ları
  device_label    TEXT NULL,                             -- "iPhone 15 - Garson Ahmet" gibi (UI için)
  user_agent      TEXT NULL,
  ip_address      INET NULL,                             -- KVKK: anomali tespiti amaçlı; retention max 37 gün (30g expires + 7g TTL cron); aydınlatma metnine eklenmesi implementer DoD item'ı
  issued_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at      TIMESTAMPTZ NOT NULL,                  -- issued_at + 30 gün
  last_used_at    TIMESTAMPTZ NULL,
  revoked_at      TIMESTAMPTZ NULL,
  revoked_reason  TEXT NULL,                             -- 'logout' | 'rotated' | 'rotated_grace' (§11.6.1) | 'reuse_detected' | 'admin_force' | 'all_sessions' | 'user_deleted'
  CONSTRAINT refresh_tokens_token_hash_uq UNIQUE (token_hash)
);

CREATE INDEX refresh_tokens_user_active_idx
  ON refresh_tokens (tenant_id, user_id)
  WHERE revoked_at IS NULL;

CREATE INDEX refresh_tokens_family_idx
  ON refresh_tokens (family_id)
  WHERE revoked_at IS NULL;

CREATE INDEX refresh_tokens_expires_idx
  ON refresh_tokens (expires_at)
  WHERE revoked_at IS NULL;
```

ADR-003 konvansiyonları:
- `id` UUID v7 app-side (DB default yok).
- `TIMESTAMPTZ NOT NULL` zaman kolonları için.
- `tenant_id` her business tabloda — refresh_tokens dahil.
- Soft delete yok; `revoked_at` istek tarihçesini kayıtta tutar (audit). TTL cron (ADR-003 §13) `expires_at < now() - 7 gün` olanları hard delete eder.

**Token değeri**: 256-bit cryptographic random (Node `crypto.randomBytes(32)`), base64url-encode → 43 karakter string. **Plaintext asla DB'ye yazılmaz**, sadece SHA-256 hash. (bcrypt değil — refresh token zaten yüksek-entropy random; bcrypt overhead'e gerek yok, SHA-256 yeterli.)

#### §4.3 — Rotation on use (RTR) mekanizması

`POST /auth/refresh` akışı:

1. Token al (cookie: web, body: mobile).
2. SHA-256 hash hesapla → `refresh_tokens` lookup.
3. **Token bulunamadı** → 401 (saldırı veya bug; log'a "unknown token attempt").
4. **Token bulundu ama `revoked_at IS NOT NULL`** → **REUSE DETECTED**:
   - O `family_id`'nin **tüm aktif token'larını** revoke et (`revoked_reason = 'reuse_detected'`).
   - Security log: "refresh reuse detected for user X family Y".
   - 401 dön. Kullanıcı tekrar login olmak zorunda.
5. **Token bulundu, `expires_at < now()`** → 401 ("expired").
6. **Token geçerli**:
   - Yeni refresh token üret (random 32 byte), aynı `family_id`, `parent_id = eski.id`, `expires_at = now() + 30 gün` (sliding).
   - Eski token: `revoked_at = now(), revoked_reason = 'rotated'`.
   - Yeni access token üret.
   - Response: `{ access_token, expires_in: 1800 }` + (web: Set-Cookie refresh; mobile: body'de refresh_token).

Bu işlem **tek transaction**'da, `SELECT ... FOR UPDATE` ile race-condition korumalı.

---

### §5 — Logout akışı

Üç endpoint:

1. **`POST /auth/logout`** (single-session): İstekteki refresh token'ı `revoked_at = now(), revoked_reason = 'logout'` yapar. Web'de cookie clear. Diğer cihazlar etkilenmez.

2. **`POST /auth/logout-all`** (all-sessions): O `user_id`'ye ait tüm aktif refresh token'ları revoke eder (`revoked_reason = 'all_sessions'`). Şifre değişikliği sonrası **otomatik tetiklenir**.

3. **`POST /admin/users/:id/force-logout`** (admin only): Admin başka bir kullanıcının tüm token'larını revoke eder (`revoked_reason = 'admin_force'`). Garson işten ayrıldı senaryosu. `audit_logs`'a yazılır.

**Access token revoke**: 30 dk pencere açık kalır. Hassas endpoint'ler (örn. ödeme iptali, kullanıcı silme) için ek "fresh auth" kontrolü eklenebilir (v5.1). MVP'de 30 dk kabul edilebilir.

---

### §6 — Role permissions matrix

Default-deny. Endpoint grubu × rol matrisi. ✓ = izinli, — = yasak, R = read-only.

| Endpoint grubu                           | admin | cashier | waiter | kitchen |
|------------------------------------------|:-----:|:-------:|:------:|:-------:|
| Sipariş oluştur (POST /orders)           | ✓     | ✓       | ✓      | —       |
| Sipariş güncelle (kalem ekle/çıkar)      | ✓     | ✓       | ✓ (kendi açtığı) | — |
| Sipariş iptal / kalem iptal              | ✓     | ✓       | —      | —       |
| İkram işaretle (is_comped)               | ✓     | ✓       | —      | —       |
| Ödeme al (POST /payments)                | ✓     | ✓       | —      | —       |
| Ödeme iptal / iade                       | ✓     | —       | —      | —       |
| Adisyon görüntüle (GET /orders)          | ✓     | ✓       | ✓ (kendi)| R (mutfak)|
| Masa durumu                              | ✓     | ✓       | ✓      | R       |
| Masa yönetimi (ekle/düzenle/sil)         | ✓     | —       | —      | —       |
| Menü okuma (kategori/ürün listesi)       | ✓     | ✓       | ✓      | ✓       |
| Menü yönetimi (CRUD ürün/kategori)       | ✓     | —       | —      | —       |
| Özellik grupları okuma (`attributes.read`) | ✓   | ✓       | ✓      | ✓       |
| Özellik grupları yönetimi (`attributes.manage`) | ✓ | —     | —      | —       |
| Fiyat değiştirme                         | ✓     | —       | —      | —       |
| Personel yönetimi (user CRUD)            | ✓     | —       | —      | —       |
| Şifre değiştir (kendi)                   | ✓     | ✓       | ✓      | ✓       |
| Rapor / günlük kapanış                   | ✓     | R       | —      | —       |
| Mutfak ekranı (KDS)                      | ✓     | R       | R      | ✓       |
| Yazıcı ayarları                          | ✓     | —       | —      | —       |
| Tenant ayarları (cutoff, vergi vb.)      | ✓     | —       | —      | —       |
| Audit log görüntüle                      | ✓     | —       | —      | —       |
| Caller ID logları                        | ✓     | R       | —      | —       |

**Implementation notu**:
- Express middleware: `requireRole('admin', 'cashier')` decorator.
- "Kendi açtığı sipariş" gibi ABAC kuralları middleware sonrası handler içinde — `order.created_by === req.user.sub` kontrolü.
- Permission constants: `packages/shared-types/src/permissions.ts` — string union tipi, `any` yok.
- Yeni endpoint eklendiğinde: bu tabloya satır eklenmesi DoD checklist item'ı.

**Amendment 2026-04-29 (Sprint 6, Görev 24 — settings endpoint):**
"Tenant ayarları" satırı write-only `tenant.settings` action olarak kalır (admin-only). Read için ayrı action eklenir: **`tenant.settings.read`** (admin + cashier). Gerekçe: kasiyer dashboard'unda restoran adı + iş günü cutoff saatinin görünmesi gerek (UI ihtiyacı, Sprint 8a/8d). Action permissions.ts matrix'inde:
- `admin`: `tenant.settings` (write) + `tenant.settings.read` (read)
- `cashier`: yalnız `tenant.settings.read`
- `waiter`/`kitchen`: ikisi de yok

Cross-ref: ADR-006 §5.2 yeni kodlar `SETTINGS_NOT_FOUND` (404) + `SETTINGS_INVALID_TIMEZONE` (400, DB trigger `validate_timezone` çift savunma).

---

### §7 — Print Agent ve Kitchen Display kimliği

**Karar**: **Seçenek A — Uzun ömürlü API key + ayrı `device_credentials` tablosu**. Insan JWT akışından ayrı.

**Gerekçe**:
- Print Agent Windows hizmeti olarak çalışır — her gün login eden kullanıcı yok. Refresh akışı burada gereksiz karmaşa.
- Kitchen Display sabit cihaz; vardiya kavramı yok.
- mTLS (C) operasyonel maliyet (cert yönetimi, rotation) MVP için aşırı.
- Machine JWT (B) üretmek için yine bir credential gerekir → API key'i JWT'ye çevirmek katman ekler, fayda yok.

**Şema**:

```sql
CREATE TYPE device_kind AS ENUM ('print_agent', 'kitchen_display');

CREATE TABLE device_credentials (
  id            UUID PRIMARY KEY,                 -- uuidv7
  tenant_id     UUID NOT NULL REFERENCES tenants(id),
  kind          device_kind NOT NULL,
  label         TEXT NOT NULL,                    -- "Mutfak Yazıcısı 1", "KDS Pide Bölümü"
  api_key_hash  TEXT NOT NULL,                    -- bcrypt(api_key), cost 12
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at  TIMESTAMPTZ NULL,
  revoked_at    TIMESTAMPTZ NULL,
  CONSTRAINT device_credentials_label_uq UNIQUE (tenant_id, label)
);

CREATE INDEX device_credentials_active_idx
  ON device_credentials (tenant_id, kind)
  WHERE revoked_at IS NULL;
```

**API key formatı**: `pos_<env>_<32-byte-base64url>` (örn. `pos_prod_aB3xK...`). Prefix sayesinde sızdığında grep'le tespit edilebilir (GitHub secret scanning uyumlu).

**Transport**: `Authorization: Bearer <api_key>` header. Cookie yok.

**Doğrulama**: Header'daki key prefix'ten kind çıkarılmaz; `device_credentials` üzerinden bcrypt compare. Performans için tablo küçük (tek tenant ~3-5 row), in-memory cache (60 sn TTL) eklenebilir.

**Rotation**: Admin UI'dan "yeni key üret" → eski `revoked_at` damgalanır, yeni key admin'e bir kere gösterilir (plaintext kayıtsız). Print Agent config dosyasına manuel girilir.

**Roller**: `print_agent` ve `kitchen_display` insan rolü değil — middleware ayrı: `requireDevice('print_agent')`. JWT permission matrix'ine (§6) **eklenmez**, ayrı endpoint scope:
- `print_agent`: yalnız `/print-jobs/*` (claim, ack, fail).
- `kitchen_display`: yalnız `/kds/*` (read orders, mark item ready).

---

### §8 — Password politikası

**Karar**:
- **Hash**: bcrypt, cost factor **12** (~250-300ms/hash, OWASP 2024 önerisi).
- **Min uzunluk**: **10 karakter**. Restoran personeli için (kasiyer, garson) telefonda yazılabilir; >12 karakter dirençle karşılaşır.
- **Karmaşıklık kuralı yok** (NIST 800-63B): büyük/küçük/sayı/sembol zorunluluğu kullanıcıyı `Sifre1!` benzeri zayıf paternlere iter. Uzunluk + breach-list daha etkili.
- **Breach-list kontrolü**: `haveibeenpwned` API entegrasyonu **v5.1** (k-anonymity, prefix endpoint). MVP'de yok ama kapı açık.
- **Timing attack koruması (security-reviewer A3):** Kullanıcı bulunamasa bile **her zaman** sabit-cost bcrypt compare (`bcrypt.compare(password, DUMMY_HASH)`) çalıştırılır. "User not found" ile "wrong password" response süresi eşitlenir → user enumeration imkânsız. `DUMMY_HASH` uygulama başlangıcında bir kere bcrypt ile üretilir, env'den okunur.
- **Lockout**: 5 başarısız denemeden sonra 15 dk lock. **Öncelik: per IP** (saldırgan farklı kullanıcı adı dener → IP engellenir). Per username: exponential backoff (5 deneme → 1dk, 10 → 5dk, 15 → 15dk) — sabit lockout değil, meşru kullanıcıyı DoS'a kapatmaz. `failed_login_attempts` tablosu (TTL 24 saat, ADR-003 §13).
- **Şifre değişikliği**: eski şifre + yeni şifre alır. Başarılı olunca **otomatik logout-all** (§5) — diğer cihazlar zorla çıkar.
- **Şifre sıfırlama**: MVP'de admin manual reset (admin yeni şifre belirler, kullanıcı ilk girişte değiştirmek zorunda — `must_change_password BOOLEAN`). Email-based reset v5.1 → **ADR-061** (2026-12-24).

**`users` tablosu auth kolonları**:
```sql
password_hash             TEXT NOT NULL,
password_changed_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
must_change_password      BOOLEAN NOT NULL DEFAULT false,
last_login_at             TIMESTAMPTZ NULL,
failed_login_count        SMALLINT NOT NULL DEFAULT 0,
locked_until              TIMESTAMPTZ NULL
```

---

### §9 — JWT payload

**Algoritma**: **HS256** (HMAC-SHA256). RS256 değil — tek issuer (kendi API'miz), JWKS dağıtımına gerek yok, simetrik secret operasyonel olarak basit. Secret 256-bit, env'den (`JWT_SECRET`).

**`kid` claim (security-reviewer A5):** Access token header'ına `kid: "v1"` eklenir. MVP'de tek key (`"v1"`), ileride ikinci key (`"v2"`) paralel kullanılır → graceful rotation kesinti yaratmaz. Maliyet sıfır; atlanırsa rotation her kullanıcıyı logout eder. `jsonwebtoken.sign(..., secret, { keyid: process.env.JWT_KID })` — `JWT_KID=v1` env'den okunur.

**Access token claims**:
```json
{
  "iss": "restoran-pos-v5",
  "aud": "restoran-pos-v5-api",
  "sub": "<user_id UUID v7>",
  "tenant_id": "<tenant_id UUID v7>",
  "role": "admin | cashier | waiter | kitchen",
  "jti": "<random UUID v7>",
  "iat": 1714000000,
  "exp": 1714001800,
  "type": "access"
}
```

**Refresh token**: JWT **değil**, opaque random string (§4.2). Backend SHA-256 hash ile lookup yapar.

**Açıklamalar**:
- `iss` + `aud`: token misuse'a karşı (başka servisin token'ı kabul edilmez). Doğrulama `jsonwebtoken.verify(..., { issuer, audience })`.
- `tenant_id` claim: her istekte DB lookup'a gerek yok — multi-tenant izolasyon middleware'i bu claim'i kullanır. **Asla request body / query'den alınmaz** (IDOR riski).
- `role` claim: tek role (kullanıcı tek rol taşır — §1 tenant-scoped users). Multi-role v5.1+.
- `jti`: log korelasyonu, ileride access token denylist (revoke list) için kapı.
- `type`: `access | refresh` ayrımı — refresh JWT olmasa da audit log'da type kullanılır.
- **Hassas veri yok**: email, phone, password — hiçbiri claim'e girmez. JWT base64-decode edilebilir, PII içermemeli (KVKK).

**Audit log IP doldurma kuralı (ADR-003 §6.5 forward-ref kısmi resolve)**:
- `audit_logs.ip_address` Express `req.ip` ile doldurulur (trust proxy = 1, Hetzner Caddy/nginx önünde).
- KVKK: IP kişisel veridir; retention 2 yıl (ADR-003 §13'e uygun), erişim sadece `admin`. Anonimleştirme (son oktet maskeleme) v5.1'e ertelendi (operasyonel ihtiyaç çıkarsa).

---

### Alternatifler

- **Users global + junction table** (§1 alternatif B): Reddedildi — MVP'de aşırı, super-admin yok. Geçiş yolu açık.
- **Web'de cookie-only (access dahil cookie)**: Reddedildi — access token'ı cookie'de tutmak CSRF surface'i genişletir, custom header korumasını her endpoint'te zorlar. In-memory access daha temiz.
- **Web'de localStorage Bearer**: Reddedildi — XSS'te tüm token sızar. SameSite=Strict cookie XSS'e dayanıklı.
- **Stateless refresh JWT** (§4 alternatif A): Reddedildi — revoke imkânsız, restoran ortamında kabul edilemez (işten ayrılan personel).
- **Sade DB-backed refresh** (§4 alternatif B): Reddedildi — çalınan token'ın kullanıldığı tespit edilemez, RTR şart.
- **Machine JWT for Print Agent** (§7 alternatif B): Reddedildi — refresh akışı makine için anlamsız, API key daha basit ve operasyonel olarak doğru araç.
- **mTLS** (§7 alternatif C): Reddedildi — cert yönetimi MVP için aşırı.
- **bcrypt cost 10**: Reddedildi — 2026'da OWASP minimum 12 öneriyor; ~250ms login penalty kabul edilebilir.
- **Password karmaşıklık kuralları**: Reddedildi — NIST 800-63B'ye aykırı, kullanıcıyı zayıf paternlere iter.
- **15 dk access token**: Reddedildi — restoran vardiyasında çok sık refresh, ağ kesintisinde UX kırılır.
- **24 saat access token**: Reddedildi — çalınma penceresi kabul edilemez.
- **RS256 JWT**: Reddedildi — tek issuer, simetrik secret yeterli, operasyonel basitlik.

### Sonuçlar

**Pozitif**:
- (+) Web'de XSS ve CSRF her ikisine de savunma (HttpOnly cookie + SameSite=Strict + in-memory access).
- (+) Mobil'de OS-level secure storage (Keychain/Keystore).
- (+) RTR + reuse detection: çalınan refresh token kullanıldığında otomatik tespit + tüm session invalidate.
- (+) "Tüm cihazlardan çıkış" + "admin force-logout" mümkün — restoran personel turnover'ına uygun.
- (+) Makine kimliği insan auth'tan ayrı — Print Agent'a JWT refresh karmaşıklığı yüklenmez.
- (+) Tenant izolasyonu JWT claim'inden gelir, her istekte DB lookup yok — performans iyi.
- (+) ADR-003 §6.5 (a) resolve edildi: tenant-scoped users.
- (+) NIST 800-63B uyumlu password policy — modern ve kullanıcı dostu.
- (+) JWT payload PII içermez (KVKK).

**Negatif / Ödünleşim**:
- (−) Access token 30 dk → revoke gecikme penceresi 30 dk. Kabul edilebilir; hassas işlemler için ileride "fresh auth" eklenebilir.
- (−) Web ve mobile farklı transport → backend `req.cookies.refresh_token ?? req.body.refresh_token` ikili okuma. Kod karmaşıklığı küçük.
- (−) `refresh_tokens` tablosu büyür: 30 gün × N user × M cihaz. TTL cron (ADR-003 §13) revoke+expired olanları temizler. Tek tenant + ~10 user × ~3 cihaz = ~900 satır steady-state, sorunsuz.
- (−) RTR race condition riski: aynı refresh token paralel iki istek geldiğinde biri 401 alır. `SELECT FOR UPDATE` ile çözüldü ama client retry mantığı dikkatli yazılmalı (qa-engineer test yazacak).
- (−) Junction tablosu eklenirse (v6) migration karmaşık — ama kapı açık, dokümante edildi.
- (−) bcrypt cost 12: login ~300ms. 5 paralel login senaryosunda Node event loop bloklanmaz (worker thread / native bcrypt async). Yine de monitor edilmeli.
- (−) HS256 tek shared secret — key compromise tüm tenant'ı etkiler. `kid: "v1"` ile graceful rotation kapısı açık (§9), ikinci key ekleme v5.1.
- (−) Audit IP retention 2 yıl, KVKK aydınlatma metnine eklenmeli (admin UI'da "Veri saklama politikası" sayfası — implementer gate).

### Açık takip maddeleri

1. JWT secret rotation için ikinci key (`kid: "v2"`) paralel kullanımı — v5.1 (`kid: "v1"` §9'da zaten mevcut).
2. Email-based password reset — v5.1.
3. haveibeenpwned breach-list entegrasyonu — v5.1.
4. Audit IP anonimleştirme (son oktet) — operasyonel ihtiyaç çıkarsa.
5. Access token denylist (jti tabanlı) — hassas işlem revoke için, v5.1.
6. KVKK aydınlatma metni admin UI'da — implementer DoD item'ı.

---

### §10 — User Lifecycle: Soft Delete + Token Revoke + Last Admin Guard

**Bağlam**: §1-9 user'ın yaratılması ve auth akışını tanımladı; silinmesi tanımsız kaldı. Phase 2 Sprint 3b `DELETE /users/:id` endpoint'i bu kararı bağlayıcı kabul eder. ADR-003 §8 (soft vs hard delete) `users` için "referans varsa soft" kuralı koymuş — `audit_logs.actor_user_id` FK mevcut (ADR-003 §12), dolayısıyla soft delete zorunlu.

#### §10.1 — Soft delete davranışı

**Karar**: `users` üzerinde **soft delete** — `deleted_at TIMESTAMPTZ NULL` kolonu set edilir. Hard delete yok.

- `password_hash` **silinmez / null'lanmaz** — audit kanıtı (silinen kullanıcının o tarihteki credential izi, "şifre buydu" kanıtlamaz ama "kullanıcı vardı" kanıtlar).
- `email` ve `username` korunur. Mevcut `users_tenant_email_ci_idx` (migration 003: `UNIQUE (tenant_id, lower(email))`) **full UNIQUE** — partial değil. Soft delete sonrası aynı email yeniden register edilemez; bu MVP'de **kabul edilen kısıt** (hesap silindi → aynı email yeni kullanıcıya verilmez, denetim izi korunur). Email UNIQUE partial-leştirmesi (yeniden kullanılabilirlik) **v5.1 forward-ref**.
- `username` üzerinde UNIQUE constraint **mevcut şemada yok** (000_init users tablosu yalnız `(id, tenant_id)` composite PK UNIQUE'i taşır). Bu §10 kapsamı dışı ayrı bir tutarsızlık — Sprint 0/1 borç olarak ayrı issue açılır, §10'da çözülmez (context-anchor §2 'Açık stratejik borçlar' listesinde takip edilir).
- KVKK anonimize akışı (silinen kullanıcının PII'sini hash veya null'lama) **v5.1 backlog** — MVP'de retention ADR-003 §13 business-record kuralı geçerli (kalıcı).

#### §10.2 — Self-delete guard

**Karar**: `req.user.sub === id` ise **403 `USER_CANNOT_DELETE_SELF`** dönülür.

- **Neden 403, 422 değil**: 422 (Unprocessable Entity, RFC 9110 §15.5.21) request body'nin **semantic parse** hatası içindir (ör. zod refine başarısız). Burada body geçerli; reddedilen şey **actor=target** ABAC kuralı. Bu ABAC reddi RFC 9110 §15.5.4 (403 Forbidden) tanımına uyar: "server understood the request but refuses to authorize it".
- **Neden 403, 409 değil**: 409 (Conflict, RFC 9110 §15.5.10) **kaynağın mevcut state'iyle** çatışmayı ifade eder (ör. başka transaction kaydı değiştirdi). Self-delete reddedilmesi state çatışması değil — kaynak müsait, aktör uygun değil. İlişki kuralı 403 ile ifade edilir.

#### §10.3 — Last admin guard

**Karar**: Bir tenant'ta **aktif (deleted_at IS NULL) admin sayısı 1 ise**, son admin'in soft-delete'i reddedilir → **409 `USER_LAST_ADMIN_PROTECTED`**.

- **Neden 409**: RFC 9110 §15.5.10 — "request could not be completed due to a conflict with the current state of the target resource". Tenant'ın "en az bir admin" invariant'ı kaynak state'inin parçasıdır; bu invariant'ı bozan istek state conflict üretir. 422 (semantic parse) değil; 403 (aktör yetkisiz) değil — aktör admin, izin var, fakat sistem invariant'ı engelliyor.

#### §10.4 — Atomicity kontratı (race condition)

İki admin paralel olarak birbirini (veya kendini) silmeye kalkarsa naif kontrol (önce SELECT count, sonra UPDATE) yarış üretir: ikisi de "2 admin var" görür, ikisi de UPDATE atar, son admin sıfırlanır. Önlem: **tek transaction + satır kilidi**.

```sql
BEGIN;

-- 1) Self-delete guard handler katmanında zaten reddedildi (§10.2).

-- 2) Hedef kullanıcı admin mi? Aktif admin sayısını kilitleyerek say.
SELECT count(*) AS active_admin_count
FROM users
WHERE tenant_id = $1
  AND role     = 'admin'
  AND deleted_at IS NULL
FOR UPDATE;
-- count = 1 ve hedef admin ise → ROLLBACK + 409 USER_LAST_ADMIN_PROTECTED

-- 3) Soft delete.
UPDATE users
SET deleted_at = now()
WHERE id = $2
  AND tenant_id = $1
  AND deleted_at IS NULL;
-- affected_rows = 0 ise → ROLLBACK + 404 RESOURCE_NOT_FOUND (hedef yok / zaten silinmiş)

-- 4) Refresh token revoke (§10.5).
UPDATE refresh_tokens
SET revoked_at     = now(),
    revoked_reason = 'user_deleted'
WHERE user_id = $2
  AND revoked_at IS NULL;

-- 5) Audit log entry (§10.7) — gerçek audit_logs şemasıyla.
INSERT INTO audit_logs (id, tenant_id, actor_user_id, actor, event_type, entity_type, entity_id, payload, created_at)
VALUES ($auditId, $1, $actorAdminId, $actorJson, 'user.soft_delete', 'user', $2, $payloadJson, now());

COMMIT;
```

`FOR UPDATE` ikinci paralel transaction'ı bloklar; ilk COMMIT'te ikinci transaction güncel sayıyı görür (`count = 0` veya hedef satır artık `deleted_at IS NOT NULL`) → 409 veya 404 döner. Default-deny garanti.

#### §10.5 — Refresh token revoke

**Karar**: Soft delete COMMIT'inden önce `refreshTokens.revokeAllForUser(userId, reason='user_deleted')` çağrılır (transaction içinde — §10.4 step 4). `refresh_tokens.revoked_reason` kolonu **TEXT** (ENUM değil; 002_add_refresh_tokens.sql doğrulandı), dolayısıyla yeni değer için migration gerekmez — `'user_deleted'` standart değer kümesine eklenir (002 dosyasındaki yorum satırı `'logout'|'rotated'|'reuse_detected'|'admin_force'|'all_sessions'|'user_deleted'` olarak güncellenir).

**Merged migration disiplin notu**: Migration 002 zaten merged ve prod fresh DB'ler bu dosyayla geliyor. Bu güncelleme **yalnız SQL yorum satırı (`--`) değişikliğidir** — CREATE TABLE / CREATE INDEX / GRANT ifadeleri dokunulmaz, runtime SQL semantiği değişmez, migration idempotency korunur, geçmiş prod uygulamaları geriye dönük etkilenmez. "Merged migration dokunulmaz" prensibi runtime davranışı içindir; dökümantasyon yorumu istisnadır. db-migration-guard review bu istisnayı doğrular.

**Refresh akışı davranışı (§10 self-contained, §4.3 metni dokunulmaz):** Silinmiş kullanıcı `POST /auth/refresh` isteği gönderirse — token DB'de bulunur ama `revoked_at IS NOT NULL`. §4.3 step 4 ("REUSE DETECTED" → family-wide revoke) branch'inden **önce** §10.5 ek-kontrolü çalışır: `revoked_at IS NOT NULL AND revoked_reason = 'user_deleted'` ise 401 `AUTH_REFRESH_INVALID` döner, family-wide revoke tetiklenmez (zaten hepsi revoked). §4.3 sözleşmesi genişletilir, değiştirilmez — §10.5 §4.3'ün üstüne yeni branch tanımlar.

#### §10.6 — Login filter

**Karar**: `usersRepository.findByEmail(email)` ve `findById(id)` query'lerine `AND deleted_at IS NULL` filtresi eklenir.

- Silinmiş kullanıcının login denemesi → user "bulunamamış" gibi davranılır → §8 timing-attack koruması gereği **dummy bcrypt compare çalışır** → 401 `AUTH_INVALID_CREDENTIALS` (mevcut kod, ADR-006 §5.1).
- **Neden ayrı `ACCOUNT_DISABLED` kodu yok**: User enumeration sızıntısı — saldırgan "hesap silindi" cevabı ile "şifre yanlış" cevabını ayırt ederse hangi email'in sistemde **olduğunu** öğrenir. KVKK ve OWASP ASVS V2 (auth) gereği auth hata yüzeyi tek mesaj olmalı. Timing eşitliği §8'de zaten kuruldu.

#### §10.7 — Audit log entry

**Karar**: Soft delete operasyonu `audit_logs` tablosuna kayıt edilir (§10.4 step 5). Gerçek şema (000_init.sql) kolonlarıyla:

- `id` = uuidv7 (app-side, ADR-003 §3)
- `tenant_id` = silinen kullanıcının tenant'ı
- `actor_user_id` = silen admin (`req.user.sub`)
- `actor` (JSONB) = `{ "role": "admin" }` — sanitize edilmiş aktör metadata. **Yalnız `role`** saklanır (forensic context: "kim sildi" sorusunun rolünü ayırmak için, audit_user_id zaten kim'i veriyor; role audit retention süresince stabil snapshot). JTI saklanmaz — access token'ın benzersiz id'si forensic değer üretmez (audit zaten user_id + timestamp + event_type ile kim/ne/ne zaman'ı kapsar), JTI denylist senaryosu MVP'de yok (§10.8 v5.1 forward-ref). YAGNI: gerekçesiz alan eklenmez.
- `event_type` = `'user.soft_delete'` — TEXT kolonu, CHECK regex `^[a-z_]+\.[a-z_]+$` ile uyumlu (000_init.sql doğrulandı)
- `entity_type` = `'user'`
- `entity_id` = silinen user id
- `payload` (JSONB) = `{}` boş bırakılır; silinen kullanıcının PII'sini buraya koymak deny-list ihlali (`email`, `password_hash`, `phone` vd. yasak, `audit_logs_payload_no_pii` CHECK constraint reddeder)

**IP adresi `audit_logs`'a yazılmaz** — şemada IP kolonu yok ve `payload` JSONB deny-list'i `'ip'` ve `'ip_address'` anahtarlarını yasaklar (000_init.sql `audit_logs_payload_no_pii` CHECK). IP application log'a (pino) yazılır, audit'e değil. Bu mimari bir karar (§12 deny-list ile uyumlu).

Retention ADR-003 §13 audit-log kuralına tabi (2 yıl).

#### §10.8 — Access token risk window — kabul edilen risk

**Karar**: Access token TTL 30dk (§3). Soft delete sonrası mevcut access token, süresi dolana kadar (max 30dk) handler'ları çalıştırabilir. Refresh akışı kesilmiş olduğundan (§10.5) yeni access üretilemez; risk penceresi tek access token ömrüyle sınırlıdır.

- **Neden kabul edilebilir**: §3 gerekçesinde 30dk çalınma penceresi tüm token'lar için zaten kabul edildi; soft delete bu pencerenin özel bir vakası. Stateless JWT performansı (her istekte DB lookup yok) korunur.
- **Reddedilen alternatif — JTI denylist**: Her access verify'da `revoked_jti` lookup yapılması istek başına +1 DB roundtrip getirir (~5-15ms p50 yük altında). MVP'de gerekçesiz maliyet → **v5.1 forward-ref**: §5 "force-logout" + hassas işlem "fresh auth" ihtiyacıyla birlikte gündeme gelir.
- **Reddedilen alternatif — Compensating control ("zorla çıkar" admin UI butonu)**: Admin'e "30dk beklemek istemiyorum, hemen at" UX'i v5.1 backlog. MVP'de **yok** — sessiz feda değil, kabul edilen risk olarak işaretli.

Bu pencerenin bilinçli kabulü §10'un parçasıdır; "unutuldu" yorumlanmasın diye explicit yazıldı.

#### §10.9 — Handler dışı precondition

`DELETE /users/:id` rotası ADR-002 §6 role matrix'te **admin-only** ("Personel yönetimi (user CRUD)" satırı). §10 bu yetkinin önceden doğrulandığını kabul eder; §10.2-10.3 guard'ları rol kontrolünden sonra çalışır. Yetkisiz aktör 403 `ACCESS_DENIED` (ADR-006 §5.2) ile zaten reddedilir.

#### §10.10 — Amendment 2026-05-01: Soft delete → Hard delete

**Bağlam:** Sprint 6'da yazılan §10.1 soft delete kararı, Görev 35 (Users UI, Session 49) manuel testinde UX problemi üretti: silinmiş kullanıcının email'i `users_tenant_email_ci_idx` UNIQUE constraint'i nedeniyle yeniden kullanılamıyor. Restoran operasyonunda bu yaygın senaryo (personel ayrılır, aynı email ile yeni hesap açılır). Soft delete'in audit/recovery faydası bu UX maliyetini karşılamıyor.

**Karar:** `users` üzerinde **hard delete** — `DELETE FROM users WHERE id = $1` doğrudan satırı kaldırır. `deleted_at` kolonu kaldırılır.

**FK ON DELETE davranışları:**
- `audit_logs.actor_user_id` → **SET NULL** ✅ (000_init.sql line 358, mevcut) — audit kaydı kalır, "kim sildi" NULL olur
- `orders.waiter_user_id` → **SET NULL** ✅ (005 migration, mevcut) — sipariş geçmişi korunur, garson NULL
- `refresh_tokens (user_id, tenant_id)` → **CASCADE** (Migration 018'de RESTRICT default'undan değiştirilir) — refresh token satırları otomatik silinir

**§10.1 / §10.4-10.7 etkileri:**
- §10.1 (`deleted_at` damgalama) → `DELETE FROM users`. `deleted_at` kolonu schema'dan kaldırılır.
- §10.4 atomicity transaction'ı: FOR UPDATE + count guard korunur; UPDATE `SET deleted_at = now()` yerine `DELETE FROM users`. Self-delete (§10.2) + last admin (§10.3) guard'ları **aynen kalır**.
- §10.5 refresh token revoke transaction step → kaldırılır (CASCADE otomatik). `'user_deleted'` `revoked_reason` enum değeri ölü kalır (refresh_tokens satırı CASCADE ile zaten yok olur).
- §10.6 login filter `deleted_at IS NULL` → kaldırılır (silinen satır yok). `findByEmail` / `findById` filtresiz çalışır. Timing-attack korumasını etkilemez.
- §10.7 audit event_type → `'user.soft_delete'` → `'user.deleted'` (yeni event_type, eski mevcut kayıtlar tarihsel veri olarak kalır).

**Recovery imkânsızlığı (kabul edilen risk):** Yanlışlıkla silme geri alınamaz. UI delete dialog'u "kalıcı silinir, geri alınamaz" sert tonu kullanır (Görev 35 PR'ı). Operasyonel önlem: admin-only + last-admin guard + self-delete guard + rate-limit (mevcut, korunur). Bu kombinasyon kazara silmeyi pratik düzeyde önler.

**KVKK perspektifi:** Hard delete varsayılan davranış olarak "kullanıcı kaydı yok edilir" beklentisini doğrudan karşılar. `audit_logs.actor_user_id` SET NULL → audit kaydı kalır ama silinmiş kullanıcının PII'si yok (audit_logs payload deny-list zaten PII'yi engelliyor — §10.7). Resmi "veri silme talebi" akışı (kullanıcı portalı + 30 gün cooldown) v5.1+ ekstrası, MVP scope dışı.

**Reddedilen alternatifler:**
- **A. Partial UNIQUE index** (`WHERE deleted_at IS NULL`): email reuse problemini çözer ama soft delete'in tüm karmaşıklığı (filter, recovery yok, KVKK belirsiz) korunur. Ek değer üretmez.
- **B. Soft delete + "undelete" UI**: recovery hayali, MVP'de gerçek talep yok. UI ekstra ekran/onay/audit gerektirir. YAGNI.

**Migration 018 (DoD):**
1. `ALTER TABLE refresh_tokens DROP CONSTRAINT refresh_tokens_user_id_tenant_id_fkey, ADD … ON DELETE CASCADE`
2. `DELETE FROM users WHERE deleted_at IS NOT NULL` (mevcut soft-deleted satırlar gerçekten silinir; CASCADE refresh_tokens'ı otomatik temizler)
3. `ALTER TABLE users DROP COLUMN deleted_at`
4. `db-migration-guard` review

**Backend etkileri:**
- `packages/db/src/repositories/users.ts`: `softDelete` → `hardDelete` (DELETE FROM); `findMany` / `findById` / `countActiveAdmins` query'lerinden `deleted_at IS NULL` filtreleri kaldırılır
- `apps/api/src/routes/users.ts`: DELETE handler'ında manuel `refresh_tokens` revoke UPDATE'i kaldırılır (CASCADE); audit event_type `'user.deleted'`

**Cross-ref:** Görev 35 (PR pending), Migration 018, ADR-003 §8 ("referans varsa soft" kuralı bu amendment ile **users özelinde override** edilir — gerekçe: FK ON DELETE SET NULL/CASCADE birlikte kanıt + recovery'i çözüyor).

#### §10.11 — Amendment 2026-05-08: Username Uniqueness (Sprint 0/1 borç kapanışı)

**Bağlam:** §10.1 (Sprint 6) `username` UNIQUE eksikliğini açıkça borç işaretledi: "username üzerinde UNIQUE constraint mevcut şemada yok... bu §10 kapsamı dışı ayrı bir tutarsızlık — Sprint 0/1 borç olarak ayrı issue açılır." Migration 018 (Session 49) `users.deleted_at` kolonunu DROP edip hard-delete davranışına geçirdiğinden, "soft-delete edilmiş duplicate username" karmaşıklığı ortadan kalktı. Bu amendment borcu kapatır.

**Karar:** `users (tenant_id, lower(username))` üzerinde **full UNIQUE index** — case-insensitive, hard-delete pattern ile uyumlu (partial WHERE clause gerekmez).

- **Index adı:** `users_tenant_username_ci_idx` (Migration 003 email index `users_tenant_email_ci_idx` ile paralel naming).
- **Email index** (`users_tenant_email_ci_idx`, Migration 003) zaten full UNIQUE — username bu sözleşmeye katılır.
- **Login akışı `findByEmail`** üzerinden çalışmaya devam eder; `username` yalnız display + audit (orders.waiter snapshot). Yine de duplicate username yaratımı UI'da kafa karışıklığı doğurur ("Garson Ali" iki kişi) → app-level guard zorunlu.
- **Storage:** `username` AS-IS saklanır (case korunur); UNIQUE check `lower()` ile (current pattern korunur).

**Error code (ADR-006 §5.2):**
- `USER_USERNAME_ALREADY_EXISTS` (409) — `POST /users` veya `PATCH /users/:id` UNIQUE violation.
- `USER_EMAIL_ALREADY_EXISTS` (409) — paralel olarak bu amendment ile eklenir; mevcut Migration 003 email index'i runtime'da silent DB error (500) riski taşıyordu, application-level handler eksik.

**Reddedilen alternatif:** Partial UNIQUE `WHERE deleted_at IS NULL` — geçersiz, kolon Migration 018 ile DROP edildi.

**Cross-ref:** Migration 033 `033_users_username_unique.sql`, ADR-006 §5.2 amendment (+2 kod), anchor §2 borç kapanışı.

---

### §11 — Amendment 5 (2026-08-19, Session 113) — RTR reuse-detection grace window: iyi-niyetli çift-refresh garsonu oturumdan atmasın

**Durum:** Accepted (ürün sahibi: "düzeltelim"; canlı vaka kanıtlı, teknik parametreler architect yargısı) · **Tarih:** 2026-08-19 · **Numaralandırma:** ADR-002'nin önceki 4 amendment'ı tarih-bazlıydı (§2.1 2026-06-28, §6 2026-04-29, §10.10 2026-05-01, §10.11 2026-05-08); bu beşincisi ve ilk numaralı olanıdır.

#### §11.1 — Bağlam: canlı vaka (prod, 2026-08-19)

Aynı gün iki garson **servis ortasında** oturumdan atıldı; kullanıcı adı/şifre doğru olmasına rağmen yeniden login zorunlu kaldı:

| Saat | Olay | Kanıt |
|---|---|---|
| 14:18 | Kadir — oturum düştü | `refresh_tokens.revoked_reason='reuse_detected'` |
| 18:25:19 | Ceren'in `family_id`'sinde **aynı saniyede aynı ebeveynden İKİ çocuk** üretildi (çatallanma / fork) | `refresh_tokens` `parent_id` + `issued_at` |
| 19:10:54 | Aynı ailenin **daha önce rotate edilmiş** bir token'ı tekrar sunuldu → `apps/api/src/auth/refresh.ts:105-107` `revokeFamilyAll(family_id,'reuse_detected')` → ailenin **geçerli mevcut token'ı dahil** her şey iptal → oturum düştü | Nginx access log + `refresh_tokens` |

Frekans: son 7 günde `reuse_detected` **2** (Ceren + Kadir, ikisi de bugün), `rotated` (normal rotasyon) **3063**. Yani sorun rotasyonun kendisinde değil; **nadir ama gerçek ve tekrarlayan** bir çatallanma senaryosunda.

**Kök-neden (mimari olarak EN OLASI — KESİN KANITLANMADI, log bu ayrıntıyı vermiyor):** Hem web (`apps/web/src/lib/api.ts:36,73`) hem mobil (`apps/mobile/src/api/http.ts:50,144`) istemcisi **single-flight refresh** (`refreshPromise ??= performRefresh()`) uyguluyor — tek app-instance içinde eşzamanlı refresh yarışı yapısal olarak imkânsız. Buna rağmen fork oluştuğuna göre: garson mobil app'i servis sırasında arka plana atılıp/OS tarafından öldürülüp yeniden açıldığında (ya da ağ kopması + retry), **yeni token istemci tarafında kalıcı depoya (SecureStore) yazılamadan** yeni process/mount kendi single-flight'ını sıfırdan başlatıp **eski token ile ikinci bir refresh** atmış olabilir. İstemci tarafı doğru; kırılganlık **sunucunun sıfır-toleranslı reuse yorumunda**.

**Gerilim.** §4.3 reuse detection'ı (RFC 6819 refresh-token-theft imzası) **bilinçli ve doğru** tasarlandı; gerçek hırsızlığa karşı tek gerçek korumamız. Onu zayıflatmadan, iyi-niyetli çift-refresh'in yoğun serviste garsonu dışarı atmasını önlemek gerekiyor. Öncelik hiyerarşisi (CLAUDE.md): güvenlik (1) > UX (3) — bu yüzden çözüm "reuse detection'ı gevşetmek" değil, **dar ve zaman-sınırlı bir kurtarma penceresi** tanımlamaktır.

#### §11.2 — K1: Grace window süresi = **60 saniye** (`REFRESH_GRACE_WINDOW_MS = 60_000`)

Bir token `revoked_reason='rotated'` (veya `'rotated_grace'`) ile iptal edildikten sonra **60 saniye** içinde tekrar sunulursa hırsızlık **sayılmaz**, kurtarma yoluna girer.

**Gerekçe:**
- Kapsanması gereken gerçek gecikmeler: HTTP istemci timeout + retry (mobilde 10-30 sn), 3G/kötü Wi-Fi'de yanıtın kaybı, iOS/Android process-kill sonrası soğuk açılış (birkaç saniye). 2-5 sn bunların bir kısmını **kapsamaz** (retry timeout'u tek başına 30 sn olabilir) → vaka tekrarlar.
- Üst sınır: çalınmış token tipik olarak **offline sızdırılıp dakikalar-saatler sonra** oynatılır; 60 sn saldırgana anlamlı bir pencere vermez ve K5'teki tavan ile ayrıca sınırlanır.
- Sabit **koda gömülü değil**, `apps/api/src/config` üzerinden env ile ayarlanabilir olacak (`AUTH_REFRESH_GRACE_MS`, default 60000), üst sınır 300000 (5 dk) — üstü reddedilir (yanlış-yapılandırma koruması).
- Dakikalar mertebesi (≥5 dk) **reddedildi**: hırsızlık penceresini gerçek oynatma zamanlarına yaklaştırır → güvenlik regresyonu.

**Artık risk (kabul edildi, açıkça kayıt):** İstemci yeni token'ı kalıcı yazamayıp **60 sn'den sonra** eski token ile gelirse grace onu kurtarmaz — o durumda mevcut davranış (aile iptali + re-login) devam eder. Bunu pencereyi büyüterek değil, **gözlemleyerek** (K5 alarmı) yönetiriz; tekrar ederse ayrı bir amendment'ta istemci-taraflı "token'ı yaz-sonra-kullan" (write-ahead) protokolü değerlendirilir.

#### §11.3 — K2: Kurtarma mekanizması = **aile başına yeniden çapalama (re-anchor)**, "çocuğu aynen geri döndürme" DEĞİL

**Brief'teki öneriye düzeltme (architect kararı):** "Eski token'ın zaten ürettiği ÇOCUK token'ı tekrar döndür" **uygulanamaz** — §4.2 gereği DB'de yalnız `token_hash` (SHA-256) tutulur, plaintext **asla** saklanmaz. Var olan çocuğun plain değeri sunucuda **yoktur**; onu geri döndürmenin tek yolu plaintext/geri-çevrilebilir saklamaktır ki bu §4.2'nin çekirdek güvenlik kararını bozar. **Red.**

**Kabul edilen mekanizma — `rotateRefreshToken` akışına ekleme (`apps/api/src/auth/refresh.ts`):**

1. Hash → lookup. Bulunamadı → 401 `AUTH_REFRESH_INVALID` (değişmez).
2. `revoked_at IS NOT NULL` ise:
   - **2a. Grace koşulu:** `revoked_reason IN ('rotated','rotated_grace')` **VE** `now() - revoked_at <= GRACE` → kurtarma yolu (3. adım).
   - **2b. Aksi halde** (`logout` / `reuse_detected` / `admin_force` / `all_sessions` / `user_deleted` reason'ları **veya** pencere dışı) → **MEVCUT DAVRANIŞ AYNEN**: `revokeFamilyAll(family_id,'reuse_detected')` + 401 `AUTH_REFRESH_REUSE`.
3. **Kurtarma (re-anchor):** Tek transaction içinde ailenin **aktif başını** (head: `family_id` + `revoked_at IS NULL` + `expires_at > now()`) bul.
   - Head **varsa** → head'i normal RTR ile döndür: head'i `revoked_reason='rotated_grace'` ile revoke et, yeni token üret (`parent_id = head.id`, aynı `family_id`, `expires_at = now()+30g`) + yeni access token. İstemci sorunsuz devam eder, **aile iptal edilmez**.
   - Head **yoksa** (aile tamamen revoke/expire) → 401 `AUTH_REFRESH_INVALID`. **Aile yeniden revoke EDİLMEZ** (zaten ölü; gereksiz `reuse_detected` gürültüsü üretmeyiz).

**Neden head'i döndürüyoruz, sunulan token'dan yeni rotasyon yapmıyoruz:** Sunulan (eski) token'dan ikinci bir çocuk üretmek **tam olarak canlı vakadaki çatallanmayı** (aynı ebeveynden iki çocuk) yeniden üretir. Head'e çapalayarak zincir **doğrusal** kalır: aile invaryantı "her `family_id` için **en fazla bir** aktif token" korunur (K4 kilidi bunu garanti eder). Kural **özyinelemeli olarak tutarlıdır**: grace ile revoke edilmiş bir token pencere içinde tekrar sunulursa yine head'e çapalanır — sonsuz döngü yok, her istek **tam bir** rotasyon üretir.

#### §11.4 — K3: Grace penceresi DIŞINDA davranış **DEĞİŞMEZ** — güvenlik regresyonu YOK

Açık taahhüt: gerçek reuse senaryosunda (pencere dışı eski token, `logout`/`reuse_detected`/`admin_force`/`all_sessions` ile iptal edilmiş token, veya hiç tanınmayan token) **`revokeFamilyAll` + 401 + zorunlu re-login aynen korunur**. §4.3 adım 3/5 metni geçerliliğini sürdürür; bu amendment yalnız "revoked_reason='rotated' ve ≤60 sn" dar dilimini oyar. `logout` sonrası token'ın grace ile dirilmemesi bilinçlidir (kullanıcı niyeti = çıkış).

#### §11.5 — K4: Race-safety — DB seviyeli kilit **zorunlu**

Kurtarma yolunun kendisi eşzamanlı çağrılara karşı güvenli olmalı. **Zorunlu:** tüm reuse/kurtarma/rotasyon kararı **tek transaction** içinde ve aile satırları üzerinde **`SELECT ... FOR UPDATE`** (`WHERE family_id = $1`, tercihen head sorgusunda) ile serileştirilir; kilit alındıktan **sonra** token durumu (revoked_at / reason / head) **yeniden okunur** (lock-then-recheck). §4.3 zaten "tek transaction + `SELECT ... FOR UPDATE`" diyordu; mevcut kod (`refresh.ts:100-137`) lookup'ı transaction dışında yapıyor — bu amendment o borcu da kapatır.

**Beklenen davranış (iki eşzamanlı "eski token" isteği):** kilit sayesinde biri önce girer, head'i rotate eder; ikincisi kilidi aldığında sunulan token'ı yine "grace içinde rotated" görür, **yeni head'e** çapalanır ve onu rotate eder. Her iki istek de **geçerli** bir çift alır, **hiçbiri aile iptali tetiklemez**, çatallanma **oluşmaz** (zincir doğrusal). Not: brief'in "ikisi de aynı çocuğu alır" hedefi K2'deki plaintext kısıtı nedeniyle imkânsızdır; işlevsel eşdeğeri "ikisi de kesintisiz devam eder + tek doğrusal zincir" olarak karşılanır.

Kilit kapsamı dar (tek aile, birkaç satır); p95 etkisi ihmal edilebilir — `/auth/refresh` düşük hacimli (3063/7 gün ≈ 0,005 rps).

#### §11.6 — K5: Gözlemlenebilirlik + suistimal tavanı

1. **Yeni `revoked_reason` değeri: `'rotated_grace'`** — kurtarma sırasında revoke edilen head bu değerle işaretlenir. Davranışsal etkisi yoktur (grace koşulunda `'rotated'` ile eşdeğer kabul edilir); tek amacı **ayırt edilebilir iz** bırakmaktır: "bu rotasyon normal akışta değil, kurtarma sırasında oldu".
2. **Structured log (zorunlu):** `auth.refresh.grace_recovered` — alanlar: `user_id`, `family_id`, `age_ms` (revoked_at → şimdi), `tenant_id`. **KVKK:** plain token / hash / tam IP **loglanmaz** (mevcut auth log politikası korunur).
3. **`audit_logs` yazılmaz** — bu bir operasyonel kurtarma olayı, iş-olayı değil (ADR-003 §12 kontratı korunur). `reuse_detected` için mevcut security log davranışı **değişmez**.
4. **Suistimal tavanı (güvenlik tarafı sıkılaştırma):** Bir `family_id` için **son 10 dakikada 5'ten fazla** `rotated_grace` kaydı varsa, bu artık "yarış" değil "oynatma" imzasıdır → o istek kurtarılmaz, **`revokeFamilyAll(family_id,'reuse_detected')` + 401** uygulanır. Meşru istemci bu eşiğe asla yaklaşmaz (7 günde 2 olay). Sayaç ek kolon gerektirmez — `COUNT(*) WHERE family_id=? AND revoked_reason='rotated_grace' AND revoked_at > now()-'10 min'`.

#### §11.7 — K6: Kapsam + migration

- **Kapsam: yalnız backend.** `apps/api/src/auth/refresh.ts` (`rotateRefreshToken` akışı) + `packages/db/src/repositories/refresh-tokens.ts` (yeni: `findActiveByFamilyForUpdate(familyId)`, `countGraceRecoveries(familyId, sinceMs)`; mevcut `revokeByTokenHash` reason parametresi `'rotated_grace'` değerini kabul eder).
- **İstemci kodu DEĞİŞMEZ:** web (`apps/web/src/lib/api.ts`) ve mobil (`apps/mobile/src/api/http.ts`) single-flight refresh zaten doğru; dokunulmaz. `/auth/refresh` **request/response kontratı değişmez** (aynı `{ access_token, expires_in }` + cookie/body refresh) → API version bump yok, mobil OTA/store yayını **gerekmez**.
- **Migration: GEREKMEZ.** `refresh_tokens.revoked_reason` şeması `TEXT NULL` (`packages/db/migrations/002_add_refresh_tokens.sql:21`) — CHECK/enum kısıtı yok, yeni `'rotated_grace'` değeri şemaya dokunmadan yazılabilir. Yapılacak tek doküman-işi: 002 migration'ındaki değer listesi yorumunun ve §4.2 şema bloğundaki `revoked_reason` yorum satırının `'rotated_grace'` eklenerek güncellenmesi (yorum güncellemesi migration değildir; `db-migration-guard` gate'i **gerekmez**). Yeni kolon (ör. `recovered` bayrağı) **reddedildi** — `revoked_reason` zaten bu amaç için tasarlanmış serbest-metin ayrımı sağlıyor; gereksiz şema yüzeyi açmıyoruz.
- **Aile invaryantı:** "her `family_id` için en fazla bir aktif token" bu amendment ile **açık invaryant** hâline gelir (K2 + K4 ile korunur). İhlali gösteren mevcut çatallanmış satırlar (Ceren 18:25) **veri temizliği gerektirmez** — zamanla `expires_at` + TTL cron ile düşer.

#### §11.8 — Alternatifler (değerlendirildi, reddedildi)

- **A: Reuse detection'ı tamamen kaldır / sadece o token'ı reddet.** Token hırsızlığına karşı tek gerçek korumayı silerdi. **Red** (öncelik 1: güvenlik).
- **B: Aile yerine yalnız "sunulan token"ı revoke et.** Saldırgan meşru kullanıcı ile paralel çalışmaya devam eder — §4.1'de zaten reddedilmiş "sade DB-backed" seçeneğine geri dönüş. **Red.**
- **C: Çocuğun plain token'ını kısa süreli sakla (cache/kolon) ve aynen geri döndür.** §4.2 "plaintext asla saklanmaz" kararını bozar; ayrıca yeni sır-saklama yüzeyi (cache) açar. **Red** (K2).
- **D: Refresh'i idempotency-key ile eşleştir (istemci `Idempotency-Key` gönderir).** İstemci değişikliği + mobil store yayını gerektirir; process-kill senaryosunda key de kaybolabilir. **Red** (kapsam + etkinlik).
- **E: Grace window 2-5 sn.** Retry/soğuk-açılış gecikmelerini kapsamaz → vaka tekrarlar. **Red** (K1).

#### §11.9 — Definition of Done (implementer)

- [ ] `rotateRefreshToken` tek transaction + aile üzerinde `SELECT ... FOR UPDATE` + lock-then-recheck (K4).
- [ ] Grace yolu (K2/K3) + `'rotated_grace'` reason + suistimal tavanı (K5.4) implement.
- [ ] `AUTH_REFRESH_GRACE_MS` config (default 60000, üst sınır 300000, aşımı başlangıçta reddedilir).
- [ ] Structured log `auth.refresh.grace_recovered` (K5.2) — token/hash/PII yok.
- [ ] Unit/integration testleri (`apps/api/src/__tests__` + `packages/db/src/repositories/__tests__`):
  - (a) **Grace içi:** rotate edilmiş token 60 sn içinde tekrar → 200, yeni geçerli çift döner, aile **İPTAL EDİLMEZ** (`reuse_detected` yok), zincir doğrusal (aynı ebeveynden iki aktif çocuk **yok**).
  - (b) **Grace dışı:** rotate edilmiş token pencereden sonra → 401 `AUTH_REFRESH_REUSE`, `revokeFamilyAll('reuse_detected')` çalışır (mevcut davranış birebir).
  - (c) **Eşzamanlı iki "eski token" isteği:** race-safe — ikisi de başarılı, çatallanma yok, ailede tek aktif token kalır, aile iptal edilmez.
  - (d) **Regresyon:** normal rotasyon akışı (taze token) hiç etkilenmez; `logout`/`admin_force`/`all_sessions` ile revoke edilmiş token grace içinde bile → 401 + aile iptali.
  - (e) **Tavan:** aynı ailede 10 dk içinde 6. grace denemesi → `reuse_detected` + 401.
- [ ] §4.2 şema yorumu + `002_add_refresh_tokens.sql` yorum listesi `'rotated_grace'` ile güncellendi (yorum-only).
- [ ] **`security-reviewer` gate ZORUNLU** (CLAUDE.md: auth/güvenlik değişikliği). İnceleme odağı: grace penceresinin saldırı yüzeyi, aile invaryantı, log'da PII yokluğu.
- [ ] Prod'a çıktıktan sonra 7 gün `reuse_detected` sayacı izlenir (hedef: 0) ve `rotated_grace` sayacı raporlanır (gerçek yarış frekansı ölçümü).

#### §11.10 — Sonuçlar

- (+) Yoğun serviste garsonun iyi-niyetli çift-refresh yüzünden oturumdan atılması ortadan kalkar (öncelik 3: UX kesintisizliği).
- (+) Gerçek token hırsızlığına karşı koruma **aynen** korunur; pencere dar + tavanlı (öncelik 1: güvenlik regresyonu yok).
- (+) §4.3'ün "tek transaction + FOR UPDATE" tasarım borcu kapanır; aile invaryantı açık hâle gelir.
- (+) `rotated_grace` izi ile gerçek yarış frekansı ilk kez ölçülebilir.
- (−) 60 sn'lik dar bir oynatma penceresi bilinçli olarak kabul edilir (tavan + log ile sınırlanmış).
- (−) Refresh yolunda satır kilidi (düşük hacim, ihmal edilebilir maliyet).
- (−) İstemcinin token'ı kalıcı yazamadığı ve >60 sn sonra döndüğü artık senaryo çözülmez; gözlemle takip edilir (§11.2).

---

### §12 — Amendment 6 (2026-10-07, Session 137) — `logout` refresh token'ı GERÇEKTEN revoke eder: cookie `Path` daraltması §5'i sessizce etkisizleştirmişti (+ mobil sunucuyu hiç çağırmıyordu)

**Durum:** Accepted (güvenlik düzeltmesi; prod'da üç bağımsız ölçümle kanıtlı, teknik parametreler architect yargısı) · **Tarih:** 2026-10-07 · **Numaralandırma:** Amendment 5 (§11) sonrası altıncı amendment.

#### §12.1 — Bağlam: §5'in single-session logout'u prod'da hiç çalışmıyor

`POST /auth/logout` (§5 akış 1) **refresh token'ı hiç revoke etmiyor**. Prod'da canlı. Üç bağımsız ölçüm (2026-10-07):

| # | Ölçüm | Kanıt |
|---|---|---|
| 1 | Zamanlama | Nginx erişim log'u: `POST /api/auth/logout 200 rt=0.003` → **3 ms**. Kıyas: `/api/auth/refresh` 12-13 ms (DB turu var), `/api/auth/login` ~400 ms (bcrypt). 3 ms = DB'ye **hiç gidilmedi**. |
| 2 | Veri | `refresh_tokens` 4483 satır (2026-07-04 → 2026-10-07) ve **tek bir `revoked_reason='logout'` satırı YOK**. Dağılım: `rotated` 4439 · `reuse_detected` 10 · `rotated_grace` 1 · aktif 39. |
| 3 | Tek vaka | Kullanıcı 16:20:05 UTC'de çıkış yaptı; o anda canlı token (`issued_at` 16:19:59) çıkıştan **sonra** hâlâ `revoked_at IS NULL`, `expires_at = 2026-11-06`. |

**İki ayrı kök neden, iki ayrı istemci:**

**(a) Web — cookie `Path`.** `apps/api/src/auth/cookie.ts:8` `REFRESH_PATH = '/api/auth/refresh'`. Cookie `Path`'i tam olarak refresh ucuna kilitli; tarayıcı cookie'yi yalnız istek yolu `Path` ile eşleşirse gönderir → `/api/auth/logout` **eşleşmez**. Sonuç `apps/api/src/routes/auth.ts:265-282`: `cookies[REFRESH_COOKIE_NAME]` **`undefined`** → `revokeRefreshToken` hiç çağrılmaz → yanıt **200**. Akış sessizce başarılı görünür (sunucu mantığı doğru, kusur **transport** katmanında).

**(b) Mobil — sunucu hiç çağrılmıyor.** `apps/mobile/src/store/auth.ts:96-108` `logout` yalnız `SecureStore.deleteItemAsync` ×3 yapıp state'i sıfırlıyor; `POST /auth/logout` çağrısı **YOK**. Mobil refresh'i gövdede taşır (`apps/mobile/src/api/http.ts:71-79`), cookie kullanmaz.

**Etki.** `clearRefreshCookie` aynı daraltılmış path'i kullandığı için **tarayıcı** token'ı unutur ama **sunucu** 30 gün daha kabul eder → çıkış sonrası kopyalanmış/çalınmış refresh token hâlâ yeni access token üretebilir. Ayrıca `logout` için hiçbir denetim/telemetri izi üretilmez → olay incelemesinde "kullanıcı çıkış yaptı" kaydı yok. §3'ün "client logout access'i siler" azaltımı ve §5'in "diğer cihazlar etkilenmez, bu oturum kapanır" taahhüdü **yazılı ama uygulanmamıştı**.

#### §12.2 — Neden kaçtı (ders — bu amendment'ın en değerli kısmı)

1. **Testi var, geçiyor, yine de kaçırdı.** `apps/api/src/__tests__/auth.test.ts:248` tam bu riski hedefliyor ("GÜVENLİK: logout sonrası aynı refresh cookie → 401 (revoke GERÇEKTEN yazıldı)") ve **GEÇİYOR**: supertest `.set('Cookie', newRefresh!)` ile cookie'yi **elle** koyuyor → tarayıcının `Path`-eşleştirmesini **bypass ediyor**. Sunucu mantığı doğru olduğu için test yeşil; hata o testin göremediği katmanda. **Ders:** transport-katmanı kusurları transport'u taklit eden testle yakalanmaz.
2. **Risk yazılıydı, kapatılmamıştı.** `apps/api/src/auth/refresh.ts:358-380` docblock'u bu senaryoyu açıkça kaydetmiş ("logout sessizce hiçbir şey revoke etmez ve çalınmış bir refresh token 30 gün daha geçerli kalır") ve **RLS** sebebine karşı sağlamlaştırılmış (ADR-041 Amd7 Düzeltme 1) — ama **cookie-path** sebebi gözden kaçmış. **Yazılı risk ≠ kapatılmış risk** ([[feedback_declared_policy_not_implemented]]).
3. **E2E boşluğu.** `apps/web/e2e/tests/` altında 7 spec var, **logout akışını test eden hiçbiri yok**.

#### §12.3 — K1: `REFRESH_PATH = '/api/auth'` (bir seviye yukarı, PUBLIC prefix KORUNUR)

**Karar:** `apps/api/src/auth/cookie.ts` içinde `REFRESH_PATH` `'/api/auth/refresh'` → **`'/api/auth'`**.

**S82 dersi bozulmuyor — açıkça kayıt:** `cookie.ts:4-7` yorumu şunu anlatıyor: Nginx `/api` strip'i `Set-Cookie`'nin `Path`'ini **yeniden yazmaz**, dolayısıyla cookie path'i API-iç route (`/auth/refresh`) değil **PUBLIC** path olmalı; aksi halde tarayıcı cookie'yi hiç göndermez → her reload'da `/login` (S82'de yaşanmış **prod-only** bug). Yeni değer hâlâ **`/api` prefix'li public path**tir; yalnız en-özel yoldan **bir seviye** yukarı çıkılıyor. Yorum, bu amendment'ın gerekçesiyle güncellenir (prefix kuralı + neden `/refresh` segmentinin kaldırıldığı).

**Maruziyet analizi (keşifle doğrulandı):** `/api/auth` altında dört uç var — `POST /login` (`routes/auth.ts:112`), `POST /refresh` (:189), `POST /logout` (:265), `GET /me` (:284). Hiçbiri cookie/header log'lamıyor; **global request-logger YOK** (`morgan`/`pino-http` bağımlılığı yok); `apps/api/src/logger.ts:37` `req.headers.cookie` ve `:44` `res.headers["set-cookie"]` zaten `[REDACTED]`. Repoda Nginx config **yok** → `proxy_cookie_path` rewrite'ı da yok. → **Yeni log maruziyeti YOK.** Tek bedel: cookie artık `/me` ve `/login` isteklerinde de taşınır (HttpOnly + Secure + SameSite=Strict korunur; `/login`'de sunucu onu kullanmaz).

#### §12.4 — K2: Geçiş — legacy path'i AYNI yanıtta sil (deploy anında canlı oturum düşürme tuzağı)

**Path'i naif genişletmek bug'dan DAHA KÖTÜ olurdu.** Zincir, adım adım:

1. Deploy öncesi tarayıcıda cookie **A**: `Path=/api/auth/refresh`, değer `T1` (geçerli).
2. Deploy. İlk refresh: A gönderilir, rotate olur → `T2`; yeni kod `Path=/api/auth` ile cookie **B**'yi yazar. **A SİLİNMEZ** (cookie silme `Path` **tam** eşleşmesi ister) → tarayıcıda **aynı isimli iki cookie**.
3. Sonraki refresh: ikisi birlikte gider. RFC 6265 §5.4 **daha uzun path'i öne koyar** → A (eski `T1`) **önce**.
4. `cookie@0.7.2` (`cookie-parser@1.4.7` altında; kurulum `apps/api/src/app.ts:68`, secret YOK) — paket kaynağı okundu: `// only assign once` + `if (!__hasOwnProperty.call(obj, key))` → **ilk gelen kazanır**, sonraki sessizce atılır. Sunucu **`T1`**'i görür.
5. `T1` zaten `rotated` → reuse detection → **`revokeFamilyAll('reuse_detected')`** → kullanıcının **canlı oturumu düşer** + güvenlik alarmı çalar. Servis saatinde **tüm web oturumları**. (§11 grace penceresi bunu kurtarmaz: `T1` dakikalar/günler önce rotate edilmiş olabilir.)

**Karar:** `setRefreshCookie` **VE** `clearRefreshCookie`, yeni cookie'ye **ek olarak** eski path (`/api/auth/refresh`) için `Max-Age=0` bir **ikinci `Set-Cookie`** yazar (aynı `httpOnly`/`secure`/`sameSite`). Böylece ikili durum **hiç oluşmaz**; geçiş ilk login/refresh/logout'ta **kendi kendini onarır**.

**Kaldırma koşulu — ÇIPLAK TARİH DEĞİL KURAL (güvenlik denetimi notu):** legacy temizlik
satırı **prod deploy tarihi + 30 gün (refresh TTL, `cookie.ts` `THIRTY_DAYS_MS`) + pay**
geçmeden kaldırılamaz. 2026-10-08 deploy'u için bu **en erken 2026-11-15**'tir; **deploy
kayarsa tarih de kayar** — mutlak tarihe güvenilmez, deploy tarihi `docs/ops/deploy.md`
§5.1 koşum kaydından okunur. Daha önce kaldırılırsa eski cookie'si olan tarayıcılar
yukarıdaki 5 adımlı zincire girer.

**⚠️ ÖN KOŞUL — CSRF gerekçesi `SameSite=Strict`'e BAĞLI (güvenlik denetimi notu).**
§12.8(a) `/logout`'a CSRF-lite header eklemeyi "gereksiz" diye kapsam dışı bıraktı; o
gerekçe **yalnızca** cookie `SameSite=Strict` olduğu sürece geçerlidir (cross-site POST'ta
cookie hiç gönderilmez). Biri `SameSite`'ı `Lax`'a gevşetirse zorla-çıkış CSRF'i
gerçekleşebilir hâle gelir → o değişiklik §12.8(a) kararını **yeniden açmak zorundadır**.

#### §12.5 — K3: `logout` transport'u `refresh` ile AYNI deseni izler (cookie ?? body)

**Karar:** `POST /auth/logout` token'ı `cookie ?? body.refreshToken` sırasıyla okur — `refresh` ucundaki emsalin (`routes/auth.ts:201-203`) birebir aynısı. **İdempotent kalır:** token yok veya tanınmıyorsa **200 + no-op** (çıkış istemci tarafında her hâlükârda tamamlanır). Mobil bu sayede aynı ucu kullanabilir (K4).

⚠️ **Uyarı — `refresh`'in güvenlik gate'i buraya KOPYALANMAZ ama gerekçesi kayıtta kalır:** `refresh` ucunda kritik bir gate var (`routes/auth.ts:216-220`, `isBodySourced`) — yeni refresh token **yalnız gövde-kaynaklı** istekte gövdede döner, cookie-kaynaklıda **asla**; sebebi XSS'in HttpOnly'yi delmesini engellemek (§2.1 K3). `logout` **hiçbir token döndürmediği** için bu gate'e ihtiyaç duymaz. **Ancak `logout`'a gelecekte bir yanıt gövdesi (token veya sır içeren) eklenirse aynı muhakeme baştan yapılmalıdır.**

#### §12.6 — K4: Mobil `logout` sunucuyu çağırır — best-effort, yerel temizlik koşulsuz

**Karar (uygulama sırasında İKİ noktada düzeltildi — aşağıdaki "Sapmalar" bölümü):**
`apps/mobile/src/api/http.ts` → `logoutAndRevoke()`: **yerel temizlik ÖNCE**, `POST /auth/logout`
+ gövdede `{ refreshToken }` **SONRA** (best-effort, arkada). Hata/timeout **yutulur**;
yerel temizlik her hâlükârda yapılmış olur.

**Gerekçe:** Çevrimdışı bir garson çıkış yapamazsa uygulama kullanılamaz hâle gelir (öncelik 3: yoğun saatte iş akışı kesilmez); ayrıca yerel token silindiği için **o cihazdan** erişim zaten biter.

> **⚠️ SAPMA 1 — KONUM: `store/auth.ts` DEĞİL `api/http.ts`.**
> ADR ilk yazımda mantığı store'un `logout`'una koymuştu. **Uygulanamaz:** `http.ts`
> zaten `store/auth`'u import ediyor (`http.ts:4`); store'dan HTTP katmanını import
> etmek **döngüsel bağımlılık** olurdu. Çözüm: revoke `http.ts`'te `logoutAndRevoke()`
> olarak durur, store'un bare `logout()`'u yalnız yerel temizlik yapar.
> Yan fayda: revoke'un **tek merkezi noktası** olur — yeni bir çıkış düğmesi
> `logout()` değil `logoutAndRevoke()` çağırır.
>
> **⚠️ SAPMA 2 — SIRA TERSİNE ÇEVRİLDİ (güvenlik denetimi C-2).** ADR "SecureStore
> temizliğinden ÖNCE sunucuya git" diyordu. O sırayla `fetch` `REQUEST_TIMEOUT_MS`
> (**15 sn**) kadar bekler ve ekran o süre boyunca Ayarlar'da kilitli kalır: garson
> "Çıkış"a basar, hiçbir şey olmaz, **sahipsiz telefon 15 sn kullanılabilir durumda
> durur**. Beklemenin güvenlik faydası YOK (erişimi kesen şey yerel temizliktir).
> → `logout()` önce, revoke arkada. Token temizlikten önce değişkene alınır.
>
> **🔑 EK KARAR — ZORUNLU ÇIKIŞ DA REVOKE EDER (güvenlik denetimi C-3).**
> ADR ilk yazımda `http.ts`'teki zorunlu çıkışı (refresh başarısızlığı) muaf
> tutuyordu; gerekçe "refresh zaten başarısız, token geçersizdir" idi. **Bu gerekçe
> yalnız 401 için doğru:** `performRefresh`'in `fetch`'i try'ın İÇİNDE olduğu için
> **ağ hatası** da aynı `catch`'e düşer ve o durumda token sunucuda **CANLIDIR**.
> → Zorunlu çıkış da `logoutAndRevoke()` çağırır. 401 hâlinde revoke ucuz bir
> no-op'tur (`revokeByTokenHash` `revoked_at IS NULL` ile filtreler).

**Bedel (açık kayıt):** Çevrimdışı çıkışta sunucudaki refresh token **30 gün** yaşamaya devam eder. Kuyruğa alma (retry) **kapsam dışı** (§12.8). Gerçek "cihaz kayıp/çalındı" senaryosunun doğru aracı `logout-all` / `admin-force-logout`'tur (§5 akış 2-3).

#### §12.7 — Alternatifler (değerlendirildi, reddedildi)

- **A: Cookie adını değiştir (`refresh_token_v2`).** Aynı-isim belirsizliğini (K2 adım 3-4) tamamen kaldırır; ama daha invazif — iki ad bir süre birlikte yaşar, test/E2E'de daha çok dokunuş, `REFRESH_COOKIE_NAME` tüketicileri çift-okumaya zorlanır. **Red:** K2 ikili durumu zaten imkânsız kıldığı için gerekmez.
- **B: Access token üzerinden family revoke (`authenticate` + `revokeFamilyAll` / `deleteAllForUser`).** Access token süresi geçmişse (30 dk, §3) çıkış **hiçbir şeyi** revoke edemez; ayrıca `deleteAllForUser` "tüm oturumlar" semantiğidir → §5 akış 1 ("bu cihazdan çık") ile akış 2'yi karıştırır. **Red.**
- **C: Path'i sadece genişlet, legacy temizliği yapma.** §12.4'teki 5 adımlı zincir → servis saatinde toplu oturum düşmesi + yanlış `reuse_detected` alarmı. **Red.**

#### §12.8 — Kapsam dışı (v5.1 backlog — yazılı kayıt)

- **`logout`'a `X-Refresh-Request` CSRF-lite header'ı.** `SameSite=Strict` cross-site'ı zaten kapatıyor ve zorla-çıkış bir yetki yükseltmesi değil (rahatsızlık seviyesi). İstemci değişikliği gerektirir → bu dalgada yapılmaz.
- **"Tüm oturumlardan çık" (UI).** §5 akış 2 endpoint'i tasarımda var; UI yüzeyi bu amendment'ın kapsamında değil.
- **Mobil çevrimdışı çıkışta revoke'u kuyruğa alma** (yeniden-bağlanınca gönderme).

#### §12.9 — Definition of Done / kabul kriterleri (implementer + qa)

- [ ] `cookie.ts`: `REFRESH_PATH = '/api/auth'` (K1) + `setRefreshCookie`/`clearRefreshCookie` legacy-path `Max-Age=0` ikinci cookie'si (K2) + kaldırma tarihi (**en erken 2026-11-15**) yorumda.
- [ ] `routes/auth.ts` `logout`: `cookie ?? body.refreshToken`, idempotent 200 (K3). Gövde şeması shared-types'ta tanımlı olmalı — **zod şeması alanı sessizce kırpar** ([[feedback_zod_schema_silently_drops_field]]).
- [ ] Mobil `logout`: best-effort sunucu çağrısı, hata yutulur, yerel temizlik koşulsuz (K4).
- [ ] **`apps/api/src/__tests__/auth.test.ts:171` `expect(refreshCookie).toContain('Path=/api/auth/refresh')` assertion'ı bu değişiklikle KIRILIR → `Path=/api/auth`'a güncellenecek.** Bu bir uyarı değil, **beklenen sonuç**; kırılmazsa değişiklik canlıya inmemiştir. Ayrıca legacy `Max-Age=0` ikinci cookie'si için pozitif assertion eklenir.
- [ ] **Yeni Playwright E2E şart (web logout akışı).** Bu bug'ı yakalayabilecek **tek** katman odur: supertest `Path`-eşleştirmesini bypass ediyor (§12.2). **Negatif kontrol zorunlu:** path eski hâline alınınca E2E **kırmızı** olmalı — kanıt PR'a yazılır.
- [ ] Mobil için integration/unit: sunucu 500/timeout dönse bile yerel temizlik yapılır + state sıfırlanır.
- [ ] **Prod kabul kanıtı:** gerçek çıkış sonrası DB'de `revoked_reason='logout'` satırı. **"Ekranda sorun yok" kanıt DEĞİLDİR** — bug tam öyle kaçtı ([[feedback_verify_completion_claims]]).
- [ ] **Deploy sonrası izlenecek metrik:** `reuse_detected` sayısı (2026-10-07 itibarıyla **10**) **artmamalı**. Artıyorsa legacy-temizlik çalışmıyor (§12.4 zinciri) → **derhal rollback**.
- [ ] **`security-reviewer` gate ZORUNLU** (CLAUDE.md: auth değişikliği). Odak: path genişlemesinin maruziyeti, legacy-temizlik doğruluğu, `logout` idempotency'sinin yeni bir oracle açmaması.
- [ ] `refresh.ts:358-380` docblock'u + §5 akış 1 metni gerçekle hizalanır (artık "revoke gerçekten yazılır" + hangi transport'tan okunduğu).

#### §12.10 — Sonuçlar

- (+) §5 akış 1 **ilk kez gerçekten çalışır**: çıkış sonrası kopyalanmış refresh token 30 gün değil **anında** ölür (öncelik 1: güvenlik).
- (+) `revoked_reason='logout'` izi doğar → olay incelemesinde "kullanıcı çıkış yaptı" kaydı ilk kez var (gözlemlenebilirlik).
- (+) Mobil ve web aynı `logout` kontratını paylaşır (§2.1'in cookie-?-body desenine paralel).
- (+) Deploy anında oturum düşmesi **tasarımla** engellenir (K2); geçiş kendi kendini onarır.
- (−) Cookie artık `/api/auth/me` ve `/api/auth/login` isteklerinde de taşınır (maruziyet analizi §12.3: yeni log/leak yüzeyi yok, ama yüzey **bir seviye** genişledi).
- (−) Geçici legacy-temizlik kodu **2026-11-15'e kadar** taşınır (tarihi yazılı borç; kaldırılması takip edilmeli).
- (−) Mobil çevrimdışı çıkışta sunucu tarafı token 30 gün yaşar (K4 bedeli, kabul edildi).
- (−) Web logout için E2E bakım maliyeti doğar — ama §12.2'ye göre bu katman olmadan sınıfın tamamı görünmez.

### §13 — Amendment 7 (2026-10-08, Session 138) — Refresh başarısızlığında **ağ hatası ile 401 ayrılır**: titreyen ağ oturumu düşürmez + timeout yokluğu single-flight promise'i kilitliyordu

**Durum:** Accepted (dayanıklılık + UX düzeltmesi; kusurlar koddan doğrulandı, sahadaki sıklık ölçülemedi — §13.1 tabloya bak) · **Tarih:** 2026-10-08 · **Numaralandırma:** Amendment 6 (§12) sonrası yedinci amendment.

#### §13.1 — Bağlam: `performRefresh` üç şeyi yapmıyor

Her iki istemcide refresh yolu, **refresh'in başarısız olma SEBEBİNİ** hiç ayırt etmiyor. Üç kusur, iki dosya:

| # | Kusur | Kanıt (dosya) | Kullanıcıya etkisi |
|---|---|---|---|
| 1a | Mobil: `performRefresh()`'in `fetch`'i **AbortController/timeout'suz**; hatası `apiRequest`'in 401 bloğundaki `catch`'e düşüyor, orada `logoutAndRevoke()` çağrılıyor | `apps/mobile/src/api/http.ts` | **Garson oturumdan atılır, oysa token sunucuda geçerli** |
| 1b | Web: `performRefresh()` düz `axios.post` kullanıyor; interceptor'ın `catch (refreshErr)` bloğu ayrım yapmadan `clearAuth()` + `window.location.href = '/login'` | `apps/web/src/lib/api.ts` | Kasiyer **sipariş ortasında tam sayfa reload** + in-memory state kaybı |
| 2 | Web: `api` instance'ı `timeout: 15_000` ile kurulu ama refresh çağrısı **düz `axios.post`** → instance config'ini almaz → axios varsayılanı **sınırsız** | `apps/web/src/lib/api.ts` | Sınırsız bekleme |
| 3 | 🔴 **Kimsenin rapor etmediği kusur:** iki uygulamada da desen `refreshPromise ??= performRefresh().finally(() => { refreshPromise = null })`. `finally` yalnız promise **settle** olunca koşar. Timeout olmadığı için takılan bağlantıda promise settle **olmaz** → `refreshPromise` null'a **dönmez** → sonraki her 401 aynı **ölü promise**'i bekler | iki dosyada da aynı desen | **Uygulama sessizce kilitlenir**; kullanıcıya hiçbir şey görünmez, hiçbir hata çıkmaz |

**Kıyas — doğru desen aynı dosyada zaten var.** `apiRequest`'in **kendi** fetch'i bunu doğru yapıyor (`apps/mobile/src/api/http.ts` ~169-187: AbortController + `REQUEST_TIMEOUT_MS` + `catch` → `ApiError(NETWORK_ERROR)`). **Yalnız refresh yolu bu korumadan muaf kalmış** — yani kural projede yazılı ve uygulanmış, sadece bir yol atlanmış.

**Ölçüm — kaynaklar ayrı etiketli (CLAUDE.md v3-referans kuralı):**

- `Kodda tespit:` Yukarıdaki üç kusur, iki dosya okunarak doğrulandı. Spekülasyon değil.
- `Doğrulanmamış:` **Sahada yaşandı mı bilinmiyor.** İstemci tarafı ağ hatası sunucuda **iz bırakmaz** → log'dan ölçülemez. Ürün sahibi "hatırlamıyorum / fark etmedim" dedi.
- `Kodda tespit:` Prod Nginx log'u — `/api/auth/refresh`: **103× `200`, 6× `401`, 1× `403`**. 401'lerin **hepsi bot** (`66.249.*` Googlebot, `40.77.*` / `16.216.*` Bingbot; cookie'siz SPA taraması). → **Gerçek personel pratikte hiç meşru oturum-sona-ermesi yaşamamış.**

**Bu ölçümün karara etkisi (dürüst kayıt):** "Oturumunuz sona erdi" bilgilendirmesi **nadiren** görünecek. Değeri yine de sıfır değil: `reuse_detected` prod'da **10 kez** tetiklenmiş (§12.1 ölçüm 2), her biri bir istemciyi **sessizce** giriş ekranına atmış. Amendment'ın asıl değeri bilgilendirme metni değil, **kusur 1 ve 3**: kanıtsız oturum düşürmenin ve sessiz kilitlenmenin ortadan kalkması.

#### §13.2 — K1: Karar mantığı SAF bir modüle çekilir

**Karar:** Yeni dosya `packages/shared-domain/src/auth/refresh-failure.ts` (+ kardeş `refresh-failure.test.ts`).

```
classifyRefreshFailure(f: RefreshFailure): 'keep-session' | 'session-ended'
```

**Gerekçe — test altyapısı gerçeği (keşifle doğrulandı):** Her iki uygulamanın HTTP test altyapısı zayıf. `apps/web`'de `lib/api.ts` için test **YOK** ve axios mock bağımlılığı (`axios-mock-adapter` / `msw`) **kurulu değil**; `apps/mobile` vitest'i yalnız `src/**/*.test.ts` topluyor (RN render altyapısı yok, `.tsx` dahil değil). Mantık interceptor'ın içinde kalırsa **test edilemez**. Saf fonksiyona çekilirse (a) **gerçek kapsama orada** olur, (b) iki uygulama **tek karardan** beslendiği için davranış ayrışamaz.

**Emsal:** S133'te `OrderScreen` için yapılan saf `orderScreenMode` modülü — aynı muhakeme, aynı sebep.

**Yeni bağımlılık YOK (kırmızı bayrak kontrolü):** `shared-domain` mobilde **zaten bağımlılık ve fiilen import ediliyor** (`apps/mobile/package.json:20`). `auth/` alt dizini mevcut `audit/` · `cron/` · `printer/` desenini izler.

#### §13.3 — K2: Sınıflandırma tablosu — her satırın gerekçesi yazılı

| Girdi | Karar | Gerekçe |
|---|---|---|
| `{kind:'network'}` (fetch reject / abort / timeout) | `keep-session` | Token'ın geçerliliği hakkında **hiçbir bilgi yok**; oturumu düşürmek **kanıtsız ceza** |
| `{kind:'http', status:401}` | `session-ended` | Sunucu token'ı **açıkça** reddetti |
| `{kind:'http', status:403}` | `session-ended` | `AUTH_CSRF_CHECK_FAILED` (istemci hatalı kurulmuş) — oturumu sürdürmek anlamsız |
| `{kind:'http', status:5xx}` | `keep-session` | **Sunucu arızası, kimlik sorunu değil.** Token muhtemelen geçerli; 5xx'te tüm personeli çıkışa zorlamak **arızayı büyütür** |
| **diğer her şey** (404, 400, 422, 429, <400 …) | **`keep-session`** | Yalnız **401/403** "oturumun bitti" demektir; gerisi altyapı/kontrat sorunudur (↓ düzeltme) |

> **🔁 DÜZELTME (güvenlik kapısı CONCERN-2, aynı gün) — ilk tablo KENDİ GEREKÇESİYLE ÇELİŞİYORDU.**
> İlk hâli "diğer 4xx → `session-ended`" diyordu ("muhafazakâr varsayılan"). Kapı somut
> senaryoyla çürüttü: **Nginx yanlış route / eksik build → `/auth/refresh` 404** → tüm personel
> servis ortasında çıkışa zorlanır **ve** token'ları revoke edilir. Bu, aynı tabloda 5xx ve
> 2xx-bozuk-gövde için **açıkça reddedilen** senaryonun birebir aynısıdır (deploy uyumsuzluğu,
> kimlik sorunu değil). "Muhafazakâr" olan taraf yanlış seçilmişti: **oturumu düşürmek**
> yıkıcı aksiyondur, korumak değil.
>
> **Yeni kural tek cümle:** *oturum yalnız sunucu token'ı açıkça reddettiğinde (401/403) biter;
> diğer her başarısızlıkta oturum KORUNUR.* Daha basit ve fail-safe. Güvenlik kapısı yetki
> açısından onayladı: istemci hiçbir yetki kararı vermiyor, her istek sunucuda yeniden
> doğrulanıyor → `keep-session` yalnız **yerel UI durumunu** korur, yetki kazancı sıfırdır.
>
> **429 artık `keep-session`** (eski tablo `session-ended` diyordu). Bugün bu uçta limiter
> olmadığı için 429 zaten gelmiyor; limiter eklenirse 429 **geçici** bir durumdur ve
> `keep-session` doğru cevaptır → eski "yeniden değerlendir" notu gereksizleşti.
> ⚠️ Kapının haklı yan uyarısı: limiter YOKKEN `keep-session`, kesinti sırasında her isteğin
> bir refresh denemesi üretmesine yol açabilir (thundering herd). Cooldown **kapsam dışı**
> (§13.8'deki retry/backoff maddesiyle aynı aile) — rate-limit chip'iyle birlikte ele alınır.

> **🔴 DÜZELTME 2 (güvenlik kapısı CONCERN-3) — "iki uygulama ayrışamaz" İDDİASI YANLIŞTI.**
> §13.2 "iki uygulama TEK karardan beslendiği için davranışları ayrışamaz" diyordu. Kapı bir
> karşı örnek buldu: **web `performRefresh` yanıt gövdesini hiç doğrulamıyordu.**
> `res.data.accessToken` `undefined` ise promise **başarıyla çözülüyor**, store'a geçersiz token
> yazılıyor, kullanıcı ne mesaj görüyor ne çıkıyor → **sonsuz 401 döngüsü**. Aynı girdi mobilde
> `keep-session` veriyordu (mobil `RefreshResponseSchema.safeParse` kullanıyor).
> Sınıflandırıcı paylaşılsa bile **girdi üretimi** paylaşılmazsa davranış ayrışır.
> → Web'e de `RefreshResponseSchema.safeParse` eklendi; bozuk gövde
> `{kind:'http', status: res.status}` olarak sınıflandırıcıya verilir (2xx → `keep-session`).
> Ders: ortak karar fonksiyonu, **girdinin her iki tarafta aynı titizlikle üretilmesini**
> garanti etmez.

> **⚠️ BİLİNEN SONUÇ (güvenlik kapısı CONCERN-1) — `keep-session` `reuse_detected`'i kirletebilir.**
> Senaryo: refresh isteği sunucuya **ULAŞIR**, token rotate edilir (eski satır `rotated`), ama
> yanıt yolda kaybolur / timeout olur → istemci `{kind:'network'}` görür → `keep-session` →
> istemci **bayat** token'ı saklamaya devam eder. Grace penceresi (60 sn, `authConfig.ts`)
> geçtikten sonra yapılan ilk aksiyon aynı bayat token'ı sunar →
> `revokeFamilyAll('reuse_detected')` + `auth.refresh.reuse_detected` izi → kullanıcı **yine**
> çıkışa düşer (yalnız daha geç) ve S134/S136'da değerli bulunan **reuse sinyali kirlenir**.
> **Kabul ediliyor, kapsam dışı:** proaktif yeniden deneme §13.8'de v5.1'e bırakıldı.
> 🔎 **TRİYAJ NOTU (ops):** bundan sonra bir `reuse_detected` incelemesinde ilk soru
> *"ağ kaynaklı olabilir mi?"* olmalı — her `reuse_detected` artık token hırsızlığı demek
> değildir. Sinyal hâlâ değerli ama **tek başına kanıt değil**.

> **🟡 Küçük, kabul edilen:** mobil `keep-session` dalı 5xx ve bozuk-gövde için de
> `NETWORK_ERROR` metnini ("Sunucuya bağlanılamadı…") gösterir. Teknik olarak yanıltıcı
> (bağlantı kuruldu, sunucu hatalı yanıt verdi) ama kullanıcının yapacağı şey aynı ve yeni
> i18n metni eklemek kapsam büyümesi olur → v5.1.

#### §13.4 — K3: Timeout — asıl kazanç bekleme süresi değil, **promise'in settle olması**

**Karar:** Her iki `performRefresh`'e timeout eklenir. Mobilde mevcut `REQUEST_TIMEOUT_MS` (**15 sn**) yeniden kullanılır; web'de `axios.post`'a **açık** `timeout` verilir (instance config'i almadığı için — kusur 2).

**Gerekçe (kusur 3 — bu kararın gerçek sebebi):** Timeout'un işi yalnız kullanıcının beklemesini kısaltmak **değil**; single-flight promise'in **settle olmasını garanti etmektir**. Timeout yoksa `finally` hiç koşmaz, `refreshPromise` null'a dönmez ve uygulama kalıcı olarak ölü bir promise'i bekler. Yani timeout burada bir **UX ayarı değil, canlılık (liveness) güvencesidir**.

**Değer gerekçesi:** `apiRequest` zaten 15 sn kullanıyor → **tutarlılık**. Refresh'i daha kısa tutmak (ör. 5 sn) ayrı bir karar ister ve bu dalgada alınmıyor.

#### §13.5 — K4: Web'de bilgi reload'dan nasıl taşınır — `sessionStorage`

**Kısıt (koddan):** `useAuthStore` persist **edilmiyor** (`apps/web/src/store/auth.ts:4-5` yorumu bunu açıkça söylüyor) ve `window.location.href` **tam reload** yapıyor → bayrak store ile taşınamaz.

**Karar:** Bayrak `sessionStorage`'a yazılır; `LoginPage` mount'ta **okuyup siler** (tek-kullanımlık). Yazma/okuma **`try/catch` ile sarılır** — private-mode veya engellenmiş depolamada `sessionStorage` erişimi fırlatabilir; **bayrak yazılamazsa akış bozulmamalı** (çıkış yine tamamlanır, yalnız bilgilendirme görünmez).

**Değerlendirildi / reddedildi:** `window.location.href` reload'unu tamamen kaldırıp yönlendirmeyi `ProtectedRoute` redirect'ine bırakmak **daha temiz UX** olurdu (flash yok, in-memory state korunur, `sessionStorage` hiç gerekmezdi) **ama navigasyon davranışını değiştirir** → bu dalganın cerrahi sınırının dışında, **v5.1**.

#### §13.6 — K5: Mobilde bilgi taşıma — store'da bellek-içi `logoutReason`

**Kısıt (koddan):** Navigasyon `apps/mobile/App.tsx`'te **koşullu render** (`isAuthenticated ? ... : Login`) → **reload yok**, yalnız remount → store yaşar. Dolayısıyla **persist gerekmez**; bellek-içi alan yeterli.

**Karar:** `logoutReason` store'da tutulur; `logout()` bu alanı **korur** (`lastEmail`'i koruduğu gibi — `apps/mobile/src/store/auth.ts:96-108` emsali), `login()` **temizler**.

> **⚠️ SIRA TUZAĞI (implementer'a bağlayıcı).** `logoutAndRevoke()` içindeki `logout()` store'u sıfırlıyor → `logoutReason` **ya sıfırlamadan SONRA yazılmalı** ya da `logout()` onu **açıkça korumalı**. Yanlış sırada yazılırsa bayrak sessizce silinir ve kusur "düzeltildi" görünür, bilgilendirme hiç çıkmaz.

#### §13.7 — K6: Kullanıcıya görünen metin — MEVCUT anahtarlar yeniden kullanılır

- **Web:** `auth.error.tokenInvalid` = *"Oturumunuz sona erdi. Yeniden giriş yapın."* **ZATEN VAR** → **yeni i18n anahtarı gerekmez**.
- **Mobil:** bu anahtar **YOK** → **aynı anahtar**, **birebir aynı Türkçe metinle** eklenir (iki istemci arasında metin tutarlılığı).
- **Ağ hatası metni** iki tarafta da zaten var: `auth.error.networkError`.

**Gösterim: kalıcı inline öğe, toast DEĞİL.**

- **Mobil:** mevcut `formError` alanı yeniden kullanılır (`LoginScreen.tsx` state :57, render :242-246) — yeni bileşen yazılmaz.
- **Web:** `LoginPage` içinde küçük bir şerit; mevcut `text-destructive` + `role="alert"` paterni (`LoginPage.tsx:82-86`).

**Gerekçe:** Toast **reload/remount sonrası kaybolur** (web'de tam reload var) ve RN'de **Modal içinde görünmez** — ikisi de kayıtlı tuzaklar ([[feedback_rn_modal_layout_traps]]). Bilgilendirmenin tek işi kullanıcının *neden* giriş ekranında olduğunu anlaması; o yüzden **kalıcı** olmalı.

#### §13.8 — Kapsam dışı (v5.1 backlog — yazılı kayıt)

- **Web redirect mekanizmasını değiştirmek** (`window.location.href` → router redirect) — §13.5'te gerekçeli reddedildi.
- **`useAuthBootstrap` / `AuthBootstrapGate` sessiz-refresh yolu** (`apps/web/src/features/auth/api.ts:43`, **boş `catch`**): ağ hatasında kullanıcı yine `/login` görür. Zararı düşük çünkü sayfa **yeni yüklenmiş** — korunacak in-memory state yok. Aynı sınıf kusur, ama farklı risk profili → ayrı dalga.
- **Mobilde merkezî `code → metin` eşlemesi.**
- **Ağ hatasında refresh'i yeniden denemek** (retry / backoff) — bu amendment yalnız "oturumu düşürme" kararını düzeltir, yeniden deneme eklemez.
- **`robots.txt` / POS'un arama motorlarınca taranması** (§13.1'deki bot 401'lerinin kaynağı; güvenlik sorunu değil, gürültü).

#### §13.9 — Definition of Done / kabul kriterleri (implementer + qa)

- [ ] **Gerçek kapsama saf modül testinde** (`refresh-failure.test.ts`). Matris: `network` · `abort` · `401` · `403` · `500` · `503` · `429` · `400`. (K2 tablosunun her satırı en az bir vakayla temsil edilmeli.)
- [ ] **Karar verici katman Playwright** (web). `page.route()` ile `/api/auth/refresh` **abort** edilir → kullanıcı çıkışa **ATILMAMALI**. Ayrı spec `/api/auth/refresh` için **401** döndürür → `/login` **ve** bilgilendirme şeridi görünmeli. Saf-modül testi yeşil olup entegrasyonun kırık olması mümkündür; §12.2'nin dersi birebir geçerli.
- [ ] **Negatif kontrol İKİ YÖNLÜ zorunlu** (abort → keep-session kırılmalı; 401 → session-ended kırılmalı) ve **her iki yönde hata mesajı okunmalı** — *beklenen assertion mı kırıldı?* Tek bir sabiti kurcalamak gerçek mekanizmayı üretmeyebilir; kanıt (kırmızı çıktının mesajı) PR'a yazılır.
- [ ] **Timeout'un ampirik kanıtı (kusur 3'ün asıl testi).** Refresh yanıtsız geciktirilir → timeout sonunda istek **sonlanmalı** ve **bir sonraki istek YENİ bir refresh denemeli** (ölü promise'e takılmamalı). Bu olmadan kusur 3 düzeltildi sayılmaz; `finally`'nin koştuğunu *gözlemleyen* bir assertion gerekir.
- [ ] K5 sıra tuzağı için mobil test: zorunlu çıkış sonrası `logoutReason` **okunabilir** olmalı (`logout()` onu silmemiş).
- [ ] K4 için: `sessionStorage` erişimi fırlatsa bile çıkış akışı tamamlanır (try/catch kanıtı).
- [ ] **`security-reviewer` gate ZORUNLU** (CLAUDE.md: auth değişikliği). Odak: `keep-session` kararının bir **oturum-uzatma oracle'ı** açmaması (5xx/network'te token hiçbir koşulda "yenilenmiş" sayılmamalı, yalnız mevcut oturum korunur) + §12 Amd6'nın "zorunlu çıkış da revoke eder" kararıyla kesişim (artık ağ hatasında çıkış **olmayacağı** için o yoldaki revoke da çağrılmayacak — bu **doğru**, çünkü token canlı).
- [ ] **`hci-reviewer` + `turkish-ux-reviewer`** (UI metni + görünür şerit; CLAUDE.md).
- [ ] **Deploy:** migration **YOK**. **Web build GEREKLİ** (bu dalga `apps/web/src`'e dokunuyor — [[project_white_screen_cache_incident]] reçetesi geçerli). Mobil **EAS OTA** + **`channel:view` teyidi** ([[feedback_eas_update_channel_branch]]).

#### §13.10 — Sonuçlar

- (+) **Ağ titremesi artık oturum düşürmez** — garson servis ortasında, kasiyer sipariş ortasında çıkışa atılmaz (öncelik 3: yoğun saatte iş akışı kesilmez).
- (+) **Sessiz kilitlenme sınıfı kapanır** (kusur 3): timeout, single-flight promise'in settle olmasını garanti eder → "uygulama donuyor, hata da vermiyor" senaryosu ortadan kalkar.
- (+) 5xx'te sunucu arızası **tüm personeli çıkışa zorlamaz** → arıza büyümez.
- (+) Karar mantığı **test edilebilir** hâle gelir ve iki istemci **tek kaynaktan** beslenir → davranış ayrışması yapısal olarak engellenir (K1).
- (+) Meşru oturum-sonu (401/403, `reuse_detected` dahil) ilk kez **kullanıcıya açıklanır**; sessiz login-ekranı sürprizi biter.
- (−) `keep-session` kararı, gerçekten geçersiz bir token'la geçen süreyi **uzatabilir** (ağ geri geldiğinde ilk refresh 401 verir ve oturum o anda kapanır). Pencere kısa ve access token zaten 30 dk ile sınırlı (§3) → kabul edildi.
- (−) Yeni paket alt dizini + iki istemcide ek dallanma → **küçük karmaşıklık artışı**; karşılığı test edilebilirlik.
- (−) Bilgilendirme metni **nadiren** görünecek (§13.1 ölçümü: prod'da meşru 401 yok) → yatırımın görünür getirisi düşük; asıl getiri kusur 1 ve 3'tedir. Bu **bilinçli** kabul.
- (−) Kusur 1'in sahada **yaşandığı kanıtlanamadı** (`Doğrulanmamış:`) — istemci-taraflı ağ hataları sunucuda iz bırakmadığı için bu amendment'ın etkisi de **prod log'undan ölçülemeyecek**. Kabul kanıtı test + E2E katmanında kalır.

### §14 — Amendment 8 (2026-10-10, Session 139) — `/auth/*` rate-limit: tek uçta duran `loginLimiter` **router katmanına** çıkarılır, `/login` **(IP + e-posta)** anahtarına geçer, **zayıf bypass deseni** sertleştirilmiş emsale hizalanır

**Durum:** **Accepted** (ürün sahibi onayı 2026-10-10, Session 139; sertleştirme — yeni özellik DEĞİL) · **Tarih:** 2026-10-10 · **Numaralandırma:** Amendment 7 (§13) sonrası sekizinci amendment.

**Bu amendment, §13.3'te açıkça bırakılan "rate-limit chip"idir.** Amd7 düzeltmesi *"429 artık `keep-session`… limiter eklenirse 429 geçici bir durumdur"* diyordu; o öncül burada gerçekleniyor ve §14.6'da birebir teyit ediliyor.

#### §14.1 — Bağlam: koruma var ama **tek uçta**, ve bypass'ı ailenin en zayıfı

`Kodda tespit:` (ölçüldü, türetilmedi)

| # | Tespit | Kanıt |
|---|---|---|
| 1 | `loginStrictLimiter` yok; tek limiter `loginLimiter` = `express-rate-limit`, `windowMs: 15*60*1000`, `limit: 5`, **yalnız `/login`'e takılı** | `apps/api/src/routes/auth.ts:95` (tanım) · `:114` (tek kullanım) |
| 2 | `/refresh` · `/logout` · `/me` → **hiç limiter yok** | `auth.ts:189` · `:265` · `:304` |
| 3 | `loginLimiter.skip = () => bypassLimit`; `bypassLimit` **yalnız** `E2E_BYPASS_LOGIN_LIMIT` env'ine bakıyor → **`NODE_ENV !== 'production'` guard'ı YOK** | `auth.ts` çevresi |
| 4 | 🔴 **Kod tabanı bu deseni kendisi "eski zayıf desen" diye adlandırmış:** *"audit-logs.ts sertleştirilmiş deseni: `NODE_ENV !== 'production'` guard'ı ŞART — tek env değişkeni prod'da PII/DoS korumasını KAPATAMAZ (security-reviewer GUV-3 HIGH-1; loginLimiter'ın eski zayıf deseni bilerek kullanılmadı)"* | `apps/api/src/routes/caller-id/index.ts:200-204` |
| 5 | Sertleştirilmiş emsaller: `bridgeIncomingLimiter` (60/dk) · `customerDataLimiter` (60/dk) · `auditLimiter` | `caller-id/index.ts:209` · `customers/index.ts:296` · `audit-logs.ts:250` |
| 6 | `app.set('trust proxy', 1)` → `req.ip`, X-Forwarded-For'dan **gerçek istemci IP'si** | `apps/api/src/app.ts:65` |

**Tespit 4 bu amendment'ın gerçek gerekçesidir:** sertleştirilmiş desen ailenin **geri kalanına** uygulanmış, **kaynağına** uygulanmamış. Yani bu bir "keşif" değil, **yazılı ama tamamlanmamış bir politika** ([[feedback_declared_policy_not_implemented]] sınıfı).

#### §14.2 — Prod ölçümü (Nginx access log, 2026-10-01 → 10-10, ~10 gün)

| Uç | İstek | Not |
|---|---|---|
| `POST /api/auth/refresh` | 686 | **en yoğun dakika: 4** · kırılım (S139): **620×200 / 74×401 / 1×403**; 65 farklı IP, baskın IP 510 istek (tepe yine 4/dk), baskın-IP dışından **116 başarılı** → trafiğin tamamı meşru değil ama çoğu meşru; tavan payı **baskın IP'nin 4/dk tepesine** göre belirlenir |
| `GET /api/auth/me` | 108 | |
| `POST /api/auth/signin` | **88** | **BİZİM UCUMUZ DEĞİL → 404; tarama trafiği** |
| `POST /api/auth/login` | 12 | 6×`200`, 6×`401` |
| `POST /api/auth/logout` | 5 | |
| **Tüm uçlarda `429`** | **0** | hiçbir limiter prod'da **hiç** tetiklenmedi |

**Prod env:** `E2E_BYPASS_LOGIN_LIMIT` ne `/etc/restoran-pos/api.env`'de ne de çalışan process env'inde **set DEĞİL**; `NODE_ENV=production`. → Tespit 3/4'teki zayıf bypass **gizil** bir risktir, **yaşanmış değildir**. Bu amendment acil müdahale değil, **yazılı borç kapatma** olarak sunulur.

**Ölçümün ilk ve en önemli sonucu:** meşru auth trafiği **çok düşük** (≈90 istek/gün, tüm uçlar toplamı), çünkü 30 günlük refresh token'ları personelin pratikte hiç yeniden giriş yapmasını gerektirmiyor (10 günde **12** login). Dolayısıyla **tavanı sıkmanın güvenlik getirisi küçük, kilitlenme bedeli büyüktür.** Aşağıdaki tüm tavanlar bu asimetriye göre seçildi.

#### §14.3 — K1: Anahtar — `/login` **(IP + normalize e-posta)**, geri kalan **per-IP**

> 🔄 **ADR-042 AMEND (2026-10-13): sıkı kova anahtarı artık `(IP + slug + normalize e-posta)`.**
> 🔴 Kozmetik değil güvenlik şartı: aynı e-posta iki tenant'ta **iki ayrı hesaptır**. Slug
> anahtara girmezse A işletmesindeki yanlış şifre denemeleri B işletmesindeki aynı e-postalı
> kullanıcıyı kilitler → **çapraz-tenant DoS**. Slug da e-posta gibi **önce kırpılır** sonra
> normalize edilir (anahtar-şişme koruması, C-1). Hacim kovası (per-IP) ve taban kova
> **değişmedi**. Bilinen artık risk: varsayılan tenant'ın slug'ı ile slug'sız istek farklı
> anahtar üretir → o hesaba 2× bütçe; ADR-042 K3 adım 5'te kanonikleştirilecek.

**Karar:**
- `/login` **sıkı kovası**: anahtar = `req.ip` **+** gövdedeki e-postanın normalize hâli (`trim().toLowerCase()`).
- `/login` **hacim kovası** ve router-seviyesi **taban kova**: anahtar = `req.ip` (varsayılan `keyGenerator`).

**Gerekçe (ölçüme dayalı, "güvenli olsun diye" değil):** `trust proxy=1` ile restoranın **tüm** cihazları tek NAT public IP'si paylaşır → saf per-IP bir kova **tüm personeli ortak kovaya** koyar. Bugün bu sorun **değil** (10 günde 12 login, 0×`429`) ama bugünkü rahatlığın sebebi güvenlik tasarımı değil, **30 günlük refresh token'ı**: personel neredeyse hiç yeniden giriş yapmıyor. Bu rahatlık **kırılgandır** — uygulama yeniden kurulumu, telefon değişimi, `reuse_detected` sonrası zorunlu çıkış (§12.1: prod'da **10 kez** olmuş) veya bir deploy sonrası vardiya başı **toplu giriş** üretebilir. O anda per-IP `limit:5` ile: 4 kişi × 1 giriş + 2 yanlış şifre = **6 > 5** → restoran servis başında kilitlenir.

✅ **MEKANİZMA AMPİRİK OLARAK GÖSTERİLDİ (S139, negatif kontrol):** Amd8 öncesi kod git'ten geri yüklenip test koşulduğunda *"10 ardışık BAŞARILI giriş"* senaryosu **`expected 429 to be 200`** ile kırmızıya düştü — yani bugünkü kodda **aynı IP'den 6. ardışık başarılı giriş 429 alıyor**. Aynı koşumda *"A kilitlenince B giriş yapabilir"* testi de **`expected 429 to be 200`** verdi → per-IP anahtarın ikinci kullanıcıyı da kilitlediği doğrulandı. Yani senaryo artık "mekanik olarak mümkün" değil, **ölçülmüş**. (`Doğrulanmamış:` sahada **yaşandığı** hâlâ gösterilemedi — prod log'unda 429 **yok**, çünkü 30 günlük refresh token'ı toplu girişi engelliyor. Mekanizma kanıtlı, tetikleyici henüz oluşmamış.)

(IP + e-posta) anahtarı bu riski **yapısal olarak** çözer: her personelin kendi kovası olur, bir kasiyerin şifre denemesi garsonu kilitlemez; aynı anda tek hesaba karşı credential-stuffing yine 5 denemeyle sınırlıdır.

**Zorunlu uygulama notları (implementer'a bağlayıcı):**
1. `keyGenerator` gövdeyi okur → limiter **`express.json()`'dan SONRA** çalışmak zorundadır. Router-seviyesi taban kova gövde okumadığı için bu kısıt yalnız `/login` sıkı kovası içindir.
2. Normalize **şart**: `Admin@Local.Test` ile `admin@local.test` aynı kovaya düşmezse anahtar tek satırlık bir büyük/küçük harf oyunuyla bypass edilir.
3. Gövde yok / e-posta yok / tip yanlış ise (zod doğrulamasından **önce** gelinmiş olabilir) anahtar `${ip}|<no-email>` olur — `undefined` string'e çevrilip çakışmamalı.

#### §14.4 — K2: Katman — **router-seviyesi taban kova** (var olmayan `/auth/*` yolları dahil)

**Karar:** `/auth` router'ının **girişine** (`router.use(authBaselineLimiter)`) per-IP bir taban limiter konur; uç-seviyesi limiter yalnız `/login` için eklenir (§14.5).

**Gerekçe:** `router.use` **yol eşleşmesinden bağımsız** olarak router'a giren her isteği görür → ölçümdeki **88 adet `POST /api/auth/signin`** (bizim ucumuz değil, 404) de sayılır. Uç-seviyesi limiter seçilirse tarama trafiği limiter'a **hiç değmez**: 404 döner ama Node process'ini, JSON parse'ı ve log satırını yine tüketir. Bir uç eklendiğinde limiter takmayı unutma riski de ortadan kalkar (tespit 2'nin tekrar üretilmesi engellenir).

**Dürüst sınır — bu limiter 88 probe'u ENGELLEMEZDİ:** 88 istek 10 güne yayılmış, yani dakikalık tavanın çok altında. Taban kovanın işi **yavaş taramayı kesmek değil**, **ani patlamayı (burst/DoS) sınırlamak** ve maliyeti öngörülebilir kılmaktır. Yavaş taramayı adresleyen araç WAF/fail2ban'dır → §14.9 (v5.1). Bunu ADR'de yazıyoruz ki 6 ay sonra "limiter koydun, tarama hâlâ var" sorusu yanlış beklentiden doğmasın.

#### §14.5 — K3: Tavanlar — ölçülen tepeden türetildi, keyfi değil

| Kova | Kapsam | Pencere / tavan | Ölçüm dayanağı |
|---|---|---|---|
| `authBaselineLimiter` | **tüm `/auth/*`** (404'ler dahil), per-IP | **60 / dk** | Ölçülen tüm-uçlar tepesi **4/dk** (`/refresh`) → **15× pay**. Emsal sertleştirilmiş limiter'larla **aynı değer** (`bridgeIncomingLimiter` · `customerDataLimiter` 60/dk) → yeni sabit icat edilmiyor |
| `loginStrictLimiter` | `/login`, (IP + e-posta), **yalnız BAŞARISIZ** | **5 / 15 dk** | Mevcut tavan **değişmiyor**; değişen tek şey anahtar + K4. 10 günde ölçülen 6 adet `401` → günde <1 başarısız; 15 dk'da 5 başarısız meşru kullanımda ulaşılmaz |
| `loginVolumeLimiter` | `/login`, per-IP, **yalnız BAŞARISIZ** | **30 / 15 dk** | (IP+e-posta) anahtarının **e-posta döndürme** bypass'ını kapatır. Vardiya-başı en kötü hâl (5 kişi × 2 yanlış = 10) için **3× pay** |

**`/refresh` · `/logout` · `/me` için ayrı limiter EKLENMEZ** — taban kova yeterlidir. Gerekçe: ölçülen tepe 4/dk'ya karşı 60/dk pay zaten 15×; üç ayrı kova üç ayrı yanlış-ayar yüzeyi demektir ve ölçülmüş bir tehdit yoktur. Sürdürülebilirlik (öncelik 4) burada performanstan önce gelir: **az sayıda, gerekçesi yazılı sabit.**

#### §14.6 — K4: `skipSuccessfulRequests: true` — mevcut davranış **bilinçli olarak değiştirilir**

**Mevcut durum:** `loginLimiter` başarılı girişleri de sayıyor (`Kodda tespit:`). **Karar:** `/login`'in **iki** kovası da `skipSuccessfulRequests: true` olur; **taban kova HER isteği sayar** (`skipSuccessfulRequests` verilmez).

**Gerekçe:** Tehdit modeli **şifre tahminidir**; başarılı bir giriş kimlik bilgisinin doğru olduğunu **kanıtlar**, dolayısıyla brute-force bütçesinden düşmesi **güvenlik getirisi üretmez** ama vardiya başı toplu girişte bütçeyi tüketir (ölçüm: 10 günde 6×`200` — yani meşru trafiğin **yarısı** başarılı giriştir ve bugünkü kovanın yarısını o tüketiyor). Başarısızlığı saymak tahmini durdurur; başarıyı saymak **yalnız personeli** durdurur.

**Karşı argüman ve cevabı:** "Geçerli kimlik bilgisiyle sınırsız token basılabilir." Doğru ama (a) 30 günlük refresh token'ı zaten tekrar girişe ihtiyaç bırakmıyor, (b) hacim yine **taban kovayla** (60/dk, başarı dahil) sınırlı. İki katmanın bölünmüş sorumluluğu budur: **sıkı kova tahmini**, **taban kova hacmi** sınırlar.

**Amd7 ile kesişim — teyit:** §13.3 düzeltmesindeki *"429 → `keep-session`"* kuralı **doğrudur ve bu amendment'la birlikte canlı hâle gelir**: artık `/refresh` 429 dönebilir ve istemci oturumu **düşürmez**. Kesinti anında her isteğin bir refresh denemesi üretmesi (thundering herd) tavanı aşabilir → sonuç 429 → `keep-session` → **oturum korunur**. Yani başarısızlık kipi fail-safe'tir. İstemci-taraflı **cooldown/backoff hâlâ kapsam dışıdır** (§13.8 ile aynı aile, §14.9'da tekrar).

#### §14.7 — K5: Zayıf bypass guard'ı **bu kapsamın içindedir**

**Karar:** `skip` fonksiyonu `NODE_ENV !== 'production' && E2E_BYPASS_LOGIN_LIMIT === '1'` biçimine geçer; **üç kovanın hepsi aynı yerel yardımcıyı** kullanır (`isLimiterBypassed()` — `auth.ts` içinde, tek tanım).

**Neden ayrı dalga değil, bu dalga:** (a) Düzeltme, amendment'ın **zaten dokunduğu 5 satırın içinde** — cerrahi sınırı genişletmiyor. (b) Guard eklenmezse yeni iki kova **zayıf deseni çoğaltır**: tek env değişkeni prod'da `/auth/*` korumasının **tamamını** kapatır hâle gelir. Yani amendment guard'sız **riski artırır**. (c) Desen kod tabanında **adıyla** reddedilmiş (tespit 4) → tutarsızlığı bilerek bırakmak sonraki geliştiriciye yanlış emsal verir.

**Reddedildi — paylaşımlı modüle çıkarma:** `caller-id` · `customers` · `audit-logs` dosyalarındaki guard'ları ortak bir yardımcıya taşımak daha temiz olurdu, ama **üç ilgisiz route dosyasına dokunmayı** gerektirir → CLAUDE.md core directive 7 (cerrahi değişiklik) ihlali. **v5.1** (§14.9).

#### §14.8 — K6/K7/K8: Gözlemlenebilirlik, kurtarma, geri alma ölçütü

**K6 — Gözlemlenebilirlik.**
- Üç kovanın `handler`'ı **yapılandırılmış uygulama log satırı** yazar: kova adı · `req.ip` · yol · (e-posta **YAZILMAZ** — KVKK: kimlik bilgisi log'a düşmemeli; yerine `emailHashPrefix` gibi bir ayrıştırıcı **de eklenmez**, çünkü ölçülmüş bir ihtiyaç yok).
- 🔴 **`audit_logs`'a YAZILMAZ.** Gerekçe: `audit_logs` tenant-scoped ve **force-RLS** altında (ADR-041 Amd5); 429 olayı **kimlik doğrulanmadan önce** olur → `tenant_id` yoktur → ya yazma `rowCount=0` ile sessizce başarısız olur (S135'te ampirik: force-RLS context'siz yazıda **hata fırlatmaz**) ya da RLS'i gevşetmek gerekir. İkincisi kabul edilemez.
- **Sentry'ye gönderilmez** (ADR-040): tarama trafiği gürültü üretir, sinyal/gürültü oranı kötüleşir. Birincil ölçüm kanalı **zaten ölçülmüş olan** Nginx access log'udur (`" 429 "` grep'i).

**K7 — Kilitlenme kurtarma (operatör reçetesi).** Yanlış ayar restoranı servis ortasında girişsiz bırakabilir; bu, önceliklerde 3. sıradaki riski doğrudan vurur. Üç katmanlı emniyet:
1. **Tavan payı** (§14.5: 15× / 3×) + **K4** (başarılar sayılmaz) → kilitlenme olasılığı yapısal olarak düşürülür.
2. `standardHeaders: true` → `RateLimit-Reset` istemciye döner; bekleme süresi **tahmin edilmez, okunur**.
3. 🔑 **Anlık kurtarma: `pm2 restart pos-api`.** Store **bellek-içi** (Redis yok — CLAUDE.md kısıdı) → restart **tüm kovaları sıfırlar**. Bedeli neredeyse sıfırdır: access token stateless, refresh token DB'de → **hiçbir oturum düşmez**. Bu, MemoryStore'un bu projedeki *avantajıdır*.
- ⚠️ **Kardeş-artefakt zorunluluğu** ([[feedback_adr_sibling_drift]]): bu reçete `docs/ops/deploy.md` (veya runbook) içine **yazılmadan** iş DoD'u kapanmaz. Yazılmazsa koruma operatör için **kullanılamaz** olur.

**K8 — Rollback ölçütü (sayı belirtilmiş, yoruma bırakılmamış).** Başlangıç noktası net: **bugün `429` sayısı 0**.
- İlk **7 gün** günlük: `grep '" 429 "' <nginx access log> | grep '/api/auth/'` → kova adı ve IP kırılımı.
- **Restoranın kendi public IP'sinden** `/login` veya `/refresh` üzerinde **≥1** adet `429` (servis saatleri içinde) → **derhal `pm2 restart pos-api`** (K7-3) + tavan yeniden değerlendirilir. Bu olay **tek başına** "ayar yanlış" kanıtıdır, çünkü ölçüm meşru trafiğin tavanın 15× altında olduğunu söylüyor.
- 7 gün içinde bu olay **≥2 kez** → **PR geri alınır** (limiter'lar kaldırılır, `loginLimiter` + K5 guard'ı kalır), yeniden tasarlanır.
- Dış IP'lerden gelen `429` → **beklenen ve istenen** sonuç; geri alma ölçütü **değildir**.
- ⚠️ **Ön koşul:** ayrımı yapabilmek için **restoranın public IP'si bilinmek zorunda**. ✅ **ÖLÇÜLDÜ (S139): kararlı ve baskın bir IP VAR** — 10 günlük log'da başarılı girişlerin **6/6'sı** ve `/refresh`'in **510/686'sı** tek bir adresten (`149.x.x`). K8 bu yüzden uygulanabilir; IP değerinin kendisi repoya yazılmaz, ops dokümanına yazılır (§14.10).
- 🔎 **Ama ölçüm K8'i bir yönden sınırlıyor (S139):** `/refresh`'e **65 farklı IP** vurmuş ve baskın-IP dışındaki adreslerden **116 BAŞARILI** (200) refresh var → personel yalnız restoran ağından değil, **hücresel bağlantıdan da** giriyor. Dolayısıyla "restoran IP'sinden 429" ölçütü personelin **tamamını kapsamaz**; hücresel bir cihaz kilitlenirse K8 sessiz kalır. Karşılığı: per-IP taban kova zaten her cihaza **kendi** kovasını verir (kilitlenme olasılığı düşük) ve baskın IP yoğunluğun bulunduğu yerdir. `Doğrulanmamış:` hücresel cihaz kilitlenmesinin operasyonel olarak nasıl fark edileceği — kullanıcı bildirimi dışında kanal yok.

#### §14.9 — Kapsam dışı (v5.1 backlog — yazılı kayıt)

- **WAF / fail2ban / Nginx `limit_req`** — yavaş taramayı (§14.4) adresleyen doğru araç; **altyapı** kararı, bu dalga uygulama katmanıyla sınırlı.
- **Redis / paylaşımlı rate-limit store** — CLAUDE.md "Redis yok" kısıdı ADR-002'de zaten yazılı; çok-process/çok-sunucu gerekirse o zaman ele alınır.
- **Guard yardımcısının paket/modül düzeyinde tekilleştirilmesi** (§14.7'de gerekçeli reddedildi).
- **Hesap kilidi (account lockout) / CAPTCHA / 2FA** — kalıcı durum ve yeni UI gerektirir; tek-tenant MVP'de ölçülmüş ihtiyaç yok.
- **İstemci-taraflı refresh cooldown / backoff** (§13.8 ile aynı aile).
- **`robots.txt`** (§13.8'de zaten kayıtlı; `/auth/signin` probe'larının kardeşi).
- **`/refresh` için 30 günlük token ömrünün yeniden değerlendirilmesi** — §14.2'nin "bugünkü rahatlığın sebebi" tespiti bu soruyu doğuruyor ama cevabı ADR-002 §3 kapsamında ayrı bir karardır.

#### §14.10 — Definition of Done / kabul kriterleri (implementer + qa + kapılar)

- [ ] **`security-reviewer` gate ZORUNLU** (CLAUDE.md: auth değişikliği). Odak: K5 guard'ı · (IP+e-posta) anahtarının normalize edilmişliği · taban kovanın 404 yolunu gerçekten gördüğü · log'a **e-posta sızmaması** (KVKK).
- [x] ✅ **IP spoof — ÖLÇÜLDÜ (S139, prod'a dokunmadan), kova anahtarı SAĞLAM.** Prod Nginx API bloğu (`/etc/nginx/sites-enabled/restoranpos:274`) `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for` kullanıyor → istemcinin gönderdiği değeri **silmez, sonuna gerçek `$remote_addr`'i ekler**. `trust proxy=1` altında Express listenin **sağdan birinci güvenilmeyen** adresini alır = Nginx'in eklediği gerçek IP. Aynı semantik yerelde birebir koşuldu (`app.set('trust proxy',1)` + taklit edilmiş `$proxy_add_x_forwarded_for`): `1.2.3.4, REAL` · `9.9.9.9, 1.2.3.4, REAL` · `10.0.0.1, REAL` → **dört senaryoda da `req.ip` = REAL**, spoof tutmadı. ⚠️ Bu güvence **Nginx yönergesine bağlı**: `$proxy_add_x_forwarded_for` bir gün `$http_x_forwarded_for`'a çevrilirse üç kova da anlamsızlaşır → yönerge değişirse bu madde yeniden açılır. Yine de implementer regresyon testi yazsın (ucuz çivi).
- [x] ✅ **Tavan testleri** (`apps/api` entegrasyon): her kova için (a) tavanın **altında** 200/401 akar, (b) tavanı **aşınca** 429 döner, (c) `RateLimit-Reset` başlığı var.
- [x] ✅ **K4'ün tetiklendiği test** ([[feedback_test_picked_non_triggering_case]]): 10 adet **BAŞARILI** giriş üst üste → 429 **GELMEMELİ**; ardından 5 adet **başarısız** → 429 **GELMELİ**. Yalnız başarısız vakayla test edilirse K4 sökülüyken de yeşil kalır.
- [x] ✅ **E-posta izolasyonu testi:** `a@x` için kova dolduktan sonra `b@x` **aynı IP'den** giriş yapabilmeli (K1'in asıl amacı). Bu test yoksa K1'in değeri kanıtlanmamıştır.
- [x] ✅ **Negatif kontrol, her kova için ve hata mesajı OKUNARAK** ([[feedback_negative_control_wrong_reason]]): limiter satırı git'ten geri yüklenmiş dosyayla sökülür → ilgili test **kırmızı** olmalı ve kırmızının **sebebi** beklenen assertion olmalı. Kanıt (kırmızı çıktı) PR'a yazılır.
- [x] ✅ **K5 negatif kontrolü:** `NODE_ENV=production` + `E2E_BYPASS_LOGIN_LIMIT=1` → bypass **ÇALIŞMAMALI** (429 gelmeli). Bu testin varlığı guard'ın tek kanıtıdır.
- [x] ✅ **E2E akışı — ÖLÇÜLDÜ (S139): K5 guard'ı CI'yi KIRMAZ.** `.github/workflows/e2e.yml:29` `NODE_ENV: test`, satır 34 `E2E_BYPASS_LOGIN_LIMIT: '1'` → `test !== 'production'` olduğu için bypass guard altında da etkin kalır. Yine de suite PR'da yeşil görülmeli.
- [x] ✅ **429 kullanıcı metni — S141'DE KAPANDI: AYRI ANAHTAR EKLENDİ.** ⚠️ **S139'un bu maddedeki iki ifadesi YANLIŞTI, S141'de ölçülerek düzeltildi:**
  - ❌ *"sunucu tarafı `AUTH_RATE_LIMITED` → `error.auth.rateLimited` zaten bu anahtara maplenmiş"* → **DEĞİLDİ.** S139, **var olan** `auth.error.rateLimited` ile sunucunun gönderdiği **var olmayan** `error.auth.rateLimited`'i karıştırmış. Gerçek çözüm zinciri: **web** `getErrorMessage` (`apps/web/src/lib/error.ts:37`) önce **`error.{CODE}`** arar → `error.AUTH_RATE_LIMITED`; **mobil** `message_key`'i hiç kullanmaz, kendi sabitiyle (`apps/mobile/src/api/errors.ts`) kodu karşılaştırıp `auth.error.rateLimited` basar. Not: `errors.ts`'deki **96 `message_key` değerinin 96'sı da** istemci sözlüğünde çözülmüyor — fiilî kontrat `error.{CODE}`. Bu sistemik drift **ayrı iş** (bu amendment'ın kapsamı değil).
  - ❌ *"Yeni metin eklenmediği için kapılar tetiklenmiyor"* → **S141'de tetiklendi**, çünkü maddenin kendi öngördüğü koşul gerçekleşti.
  - 🔑 **Metin NEDEN "Giriş…" demiyor (S141, kod okunarak ölçüldü):** iki istemci `keep-session` dalında **farklı** davranıyor. **Mobil** (`apps/mobile/src/api/http.ts:264`) hatayı `ApiError(NETWORK_ERROR)` ile **değiştirir** → refresh kaynaklı 429 kullanıcıya hiç ulaşmaz, yalnız gerçek giriş denemesi yeni metni gösterir. **Web** (`apps/web/src/lib/api.ts:222`) orijinal hatayı **olduğu gibi** reject eder → 429 gövdesi `getErrorMessage`'a ulaşır ve metin **herhangi bir ekranda** (ör. masalar) çıkabilir; o satırdaki *"yanıt yokluğunu görüp networkError gösterir"* yorumu yalnız **ağ hatası** için doğrudur, 429'da yanıt VARDIR. Bu yüzden metin kullanıcının tek bir giriş denemesini suçlayan "Giriş istekleri çok sık" değil, tüm `/auth/*`'ı (login + refresh + logout + me) kapsayan **"Oturum işlemleri çok sık"**. `turkish-ux-reviewer` bu riski işaret etti, zincir kodla doğrulandı.
  - ✅ **Yapılan (S141):** taban kova (60 sn) ve `userDeleteLimiter` (60 sn) paylaşılan koddan **ayrıldı** — `AUTH_BASELINE_RATE_LIMITED` (`error.auth.baselineRateLimited`) + `USER_DELETE_RATE_LIMITED` (`error.user.deleteRateLimited`); metinleri **"1 dakika"** der. 15 dk'lık üç kova (`loginStrict`, `loginVolume`, `passwordChange`) paylaşılan kodda **kaldı** — onlar için "15 dakika" DOĞRU. `agentAuthLimiter` makineye bakar (print-agent), dokunulmadı. Emsal: `REPORTS_RATE_LIMITED` / `AUDIT_RATE_LIMITED` metinleri de 60 sn'lik pencereleri için zaten "1 dakika" diyor. Negatif kontrol testle çivilendi (login kovası hâlâ `AUTH_RATE_LIMITED` döndürür).
- [x] ✅ **Kardeş artefakt (S140):** K7 kurtarma reçetesi + K8 izleme `docs/ops/deploy.md` **§10.1**'de. ⚠️ Restoranın public IP'si **ops dokümanına YAZILMADI** — repo public, adres işletmenin (ve geliştirme makinesinin) internet bağlantısını ifşa ediyor → sunucuda `/etc/restoran-pos/auth-429-watch.env` (600) + `EnvironmentFile`.
- [x] ✅ **Deploy (S140, 2026-10-11 09:08 UTC, prod `64e45f0`, pm2 #215):** migration **YOK**, şema değişikliği **YOK**, yeni bağımlılık **YOK**. ⚠️ **"Web/mobil build gerekmez" satırı S141'de GEÇERSİZ** — yeni i18n anahtarı eklendiği için **web build + mobil OTA ŞART** ([[feedback_verify_deployed_bundle_by_string]] · [[feedback_eas_update_channel_branch]]).
- [x] ✅ **Deploy penceresi (S140):** Pazar 09:06 TR, **restoran kapalı** (emsal pencere).
- [~] ⏳ **İlk 7 gün K8 izlemesi (S140'ta BAŞLADI, 2026-10-18'de kapanır):** `auth-429-watch.timer` günlük 06:00 UTC → `/var/log/restoran-pos/auth-429-watch.log`. Ölçüt **toplam 429 değil**, `RESTORAN IP 429` satırı. Pencere kapanınca timer `disable` edilir ve sonuç oturum kapanışına yazılır. Taban kova prod'da **ampirik doğrulandı**: 60 istek `404`, 61.'de `429`.

#### §14.11 — Sonuçlar

- (+) **Koruma yüzeyi tek uçtan tüm `/auth/*`'a genişler** — `/refresh` (686 istek, ölçümün en yoğun ucu), `/logout`, `/me` ve **var olmayan yollar** (88 probe) ilk kez bir tavana tabi.
- (+) **Ailenin en zayıf bypass'ı kapanır** (K5): tek env değişkeni artık prod'da auth korumasını kapatamaz → `caller-id` · `customers` · `audit-logs` ile **desen tutarlılığı** sağlanır; "bilerek kullanılmadı" notunun işaret ettiği borç kapanır.
- (+) **Vardiya-başı kilitlenme riski bugünkü koddan DAHA DÜŞÜK** olur: (IP+e-posta) anahtarı + `skipSuccessfulRequests` birlikte, mevcut `5/15dk/IP/başarı-dahil` ayarından meşru kullanıcı için **belirgin biçimde daha toleranslıdır**. Yani sertleştirme UX'i **kötüleştirmiyor**, iyileştiriyor.
- (+) Amd7'nin §13.3'te bıraktığı **açık chip kapanır**; 429 → `keep-session` kuralı teorik olmaktan çıkar.
- (+) Kurtarma **tek komut** (`pm2 restart pos-api`, oturum kaybı yok) → yanlış ayarın bedeli dakikalarla sınırlı.
- (−) **Kilitlenme riski sıfırlanmaz.** Ölçülmemiş bir senaryo (ör. 10 kişilik toplu kurulum) tavanı aşabilir. Kabul ediliyor; karşılığı K7 + K8.
- (−) `/login` sıkı kovası **gövdeyi okuyan** bir `keyGenerator` kullanır → middleware sırası (JSON parse) **kırılgan bir bağımlılık** olur; sıra bozulursa anahtar sessizce `<no-email>`'e düşer ve kova per-IP gibi davranır. Testle çivilenmeli (§14.10).
- (−) Bellek-içi store: **process restart'ta kovalar sıfırlanır** → saldırgan restart'ları tetikleyebilirse tavanı sıfırlayabilir (bu projede ölçülmüş bir yol yok). Ayrıca ✅ **ÖLÇÜLDÜ (S139): çarpılma YOK** — prod'da `pos-api` **tek instance**, `exec_mode=fork_mode`, `instances=1` → efektif tavan = yazılan tavan. (Cluster'a geçilirse bu madde yeniden açılır.)
- (−) Taban kova **yavaş taramayı engellemez** (§14.4): 88 probe bu ayarla da geçerdi. Beklenti yazılı olarak düşürülmüştür; doğru araç v5.1'de.
- (−) Üç kova = üç yeni ayar yüzeyi. Karşılığı: sabitlerin **tamamı** ölçülen bir sayıdan türetildi ve gerekçesi §14.5 tablosunda yazılı.

#### §14.12 — `security-reviewer` kapısı (S139, uygulama sonrası)

**Hüküm: 1 BLOCKER + 4 CONCERN. BLOCKER düzeltildi, hepsi kapatıldı veya kayda geçti.**

🔴 **C-1 (BLOCKER, DÜZELTİLDİ) — anahtar uzunluğu saldırgan kontrolündeydi.** `keyGenerator` e-postayı **kırpmadan** anahtara koyuyordu; `express.json({ limit: '10mb' })` (app.ts:70) ile **tek istek çok megabaytlık bir MemoryStore anahtarı** doğuruyordu ve anahtar `current`/`previous` pencerelerinde **15-30 dk** yaşıyor. Taban kovanın 60/dk'sıyla tek IP'den yüzlerce MB/dk → **kimliksiz, uzaktan bellek tükenmesi**. Hacim kovası durdurmazdı: sıkı kova ondan ÖNCE koşuyor, yani 429 verilse bile anahtar çoktan yaratılmış oluyor. `validateBody` (zod) anahtar ÜRETİLDİKTEN SONRA koştuğu için uzunluğu o da denetleyemiyordu. **Bu gerilemeyi amendment'ın kendisi getirmişti.** Düzeltme: `raw.slice(0, 254)` (RFC 5321 azami) — `trim/toLowerCase`'ten ÖNCE, aksi hâlde 10 MB'lık geçici kopya yine ayrılırdı. Negatif kontrol: kırpma sökülünce ilgili test **`expected 400 to be 429`** ile kırmızı (her uzun e-posta kendi kovasını alıyor).

🟡 **C-2 (CONCERN, AÇIK — ürün sahibine bildirildi): `/refresh` fırtınası `/login`'i de kilitleyebilir.** Taban kova `/login` dahil tüm `/auth/*`'ı **tek** per-IP bütçeye koyar ve restoran tek NAT IP'sidir. Web'de `refetchInterval` pollingi var; `/refresh` 429 alırsa access token süresi dolmuş kalır → her poll yeni refresh denemesi üretir → bütçe **kendi kendini besleyebilir** ve aynı kova girişi de kapatır. İstemci backoff'u bilerek kapsam dışı (§14.9). **Ölçülmedi:** böyle bir fırtına prod'da yaşanmadı (tepe 4/dk, tavan 60/dk → 15× pay). **Kabul gerekçesi:** kurtarma tek komut ve oturum kaybı yok (K7); K8 ölçütü bunu yakalar. Çare seçenekleri v5.1'de: istemci backoff (asıl çare) veya taban kovadan `/login`'i muaf tutmak — ikincisi reddedildi çünkü taban kova, `skipSuccessfulRequests` altındaki sınırsız başarılı-giriş hacminin **tek** tavanıdır (C-7).

🟡 **C-3 (KVKK, DÜZELTİLDİ) — ham IP uygulama log'una yazılıyordu.** 429 handler'ı `logger.warn({ip})` yapıyordu; bu, repoda düz-metin IP için **yeni bir sink** olurdu (pino/PM2 log'u KVKK veri envanterinde kayıtlı değil, rotasyonu belgesiz). **IP log satırından çıkarıldı**; yalnız `bucket` + `path` tutuluyor. Operasyonel ihtiyaç karşılanıyor çünkü IP zaten Nginx access log'unda var ve K8 izlemesi de oradan yapılıyor. ✅ E-posta hiç log'lanmıyor, `audit_logs`'a yazılmıyor, Sentry'ye gitmiyor.

🟡 **C-4 (DÜZELTİLDİ, kısmen yanlış ihbar) — runbook kardeş-artefaktı.** `docs/ops/deploy.md`'ye **§10.1** eklendi: üç kovanın tablosu, kurtarma komutu, K8 grep'i ve bozulmaması gereken iki altyapı koşulu. ⚠️ Kapının *"tabloda `E2E_BYPASS_LOGIN_LIMIT` satırı yok"* iddiası **YANLIŞTI** — satır vardı; eksik olan kardeşlerindeki guard notuydu, o eklendi. ([[feedback_subagent_audit_verify_before_acting]] bir kez daha işe yaradı.)

🟡 **C-5 (DÜZELTİLDİ) — XFF regresyon testi yazılmamıştı.** Eklendi. 🔑 Testi yazarken **ampirik bir şey öğrenildi**: ilk hâli (Nginx'siz, doğrudan uydurulmuş XFF) **kırmızı** verdi çünkü o kurulumda spoof GERÇEKTEN çalışıyor. Yani kovaların güvenliği koda değil **iki altyapı koşuluna** dayanıyor: (1) Nginx'in `$proxy_add_x_forwarded_for` kullanması, (2) API'ye doğrudan ulaşılamaması. İkincisi bind adresinden gelmiyor — süreç `*:3001` dinliyor (yalnız loopback DEĞİL); koruma **ufw**'nin yalnız 22/80/443'e izin vermesinden geliyor. Test prod zincirini taklit edecek şekilde düzeltildi ve iki koşul runbook §10.1'e yazıldı.

🟢 **NIT olarak kayda geçenler (aksiyon yok):** başlık drift'i (ADR taslağı `RateLimit-Reset` diyordu, kod `draft-7` → birleşik `RateLimit` başlığı; `Retry-After` da yazılıyor) · `skipSuccessfulRequests` ile geçerli kimlikten sınırsız `refresh_tokens` satırı açılabilmesi (taban kova tavanlıyor; satırlar silinmiyor, anonimleştiriliyor — S136) · IPv6 /64 ile üç kovanın döndürülebilmesi (`express-rate-limit@7.5.1`'de `ipKeyGenerator` yok, v8'de var; **bu projede ölçülmüş bir yol yok** — prod'da IPv6 dinleme kanıtı aranmadı) · kullanıcı numaralandırma sızıntısı **YOK** (var olmayan e-posta da dummy-hash ile 401'e düşüyor).

---

### Referanslar

- ADR-003: DB Şema İlkeleri (§6.5 forward-ref `users.tenant_id` kararı bu ADR §1'de resolve; §12 `audit_logs.ip_address` doldurma kuralı bu ADR §9 sonunda).
- ADR-001: Monorepo yapısı — `packages/shared-types/src/permissions.ts` ve `packages/shared-types/src/auth.ts` zod şemaları bu ADR'nin somut çıktıları.
- CLAUDE.md: Auth kilidi (JWT + bcrypt), roller (admin/cashier/waiter/kitchen), Redis yok kısıdı.
- OWASP ASVS 4.0 (auth controls).
- NIST SP 800-63B (password guidelines).
- RFC 6749 / RFC 6750 (OAuth 2.0 + Bearer Token).
- RFC 7519 (JWT).

<!-- ADR-002 ✓ (Session 20, 2026-04-25) — Accepted; architect sub-agent + security-reviewer (0 BLOCKER + 5 CONCERN-A mini-pass + 5 CONCERN-B follow-up + 11 GREEN); ADR-003 §6.5 (a) users tenant-scoped resolve. Amendment 5 (2026-08-19, §11): RTR reuse-detection grace window (60 sn, re-anchor, rotated_grace izi, migration YOK) — canlı vaka Ceren+Kadir. Amendment 6 (2026-10-07, §12): logout GERÇEKTEN revoke eder — cookie Path '/api/auth' + legacy path Max-Age=0 geçişi (en erken 2026-11-15 kaldırılır) + logout cookie??body + mobil best-effort sunucu çağrısı; prod'da 4483 satırda 0 adet revoked_reason='logout'. Amendment 7 (2026-10-08, §13): refresh başarısızlığında ağ hatası ile 401 AYRILIR — saf classifyRefreshFailure (packages/shared-domain/src/auth/refresh-failure.ts): network+5xx keep-session, 401/403/diğer-4xx session-ended (429 rate-limit chip gelirse yeniden değerlendirilir); her iki performRefresh'e timeout (asıl kazanç: single-flight promise'in settle olması — timeout yokken refreshPromise null'a dönmüyor, uygulama sessizce kilitleniyordu); web sessionStorage bayrağı + mobil bellek-içi logoutReason; mevcut auth.error.tokenInvalid metni yeniden kullanılır, kalıcı inline şerit (toast DEĞİL); migration YOK, web build + mobil OTA gerekir. Amendment 8 (2026-10-10, §14) ACCEPTED: /auth/* rate-limit — §13.3'ün rate-limit chip'i; router-seviyesi authBaselineLimiter (tüm /auth/*, 404 probe'lar DAHİL, per-IP 60/dk, emsal bridgeIncoming/customerData ile aynı değer) + /login loginStrictLimiter (IP+normalize e-posta, 5/15dk) + loginVolumeLimiter (per-IP 30/15dk, e-posta döndürme bypass'ı); K4 skipSuccessfulRequests:true (mevcut davranış BİLİNÇLİ değişiyor — başarı saymak yalnız personeli kilitler), taban kova her isteği sayar; K5 loginLimiter'ın zayıf bypass'ına NODE_ENV!=='production' guard'ı (caller-id/index.ts:200-204'ün "bilerek kullanılmadı" dediği desen hizalanır); /refresh,/logout,/me'ye AYRI limiter YOK (ölçülen tepe 4/dk); audit_logs'a YAZILMAZ (pre-auth → tenant_id yok → force-RLS rowCount=0) + Sentry'ye gitmez, kanal Nginx 429 grep'i; kurtarma pm2 restart pos-api (MemoryStore → oturum kaybı YOK); rollback ölçütü: restoran IP'sinden ≥1 429 → restart+yeniden ayar, 7 günde ≥2 → PR geri alınır; prod ölçümü 2026-10-01→10-10: refresh 686 (tepe 4/dk) / me 108 / signin 88 (404 tarama) / login 12 / logout 5 / 429 = 0; migration YOK, yeni bağımlılık YOK; WAF-fail2ban-Redis-lockout-CAPTCHA v5.1. PROD'DA 2026-10-11 09:08 UTC (S140, pm2 #215); taban kova ampirik: 60x404 sonra 61.'de 429. K8 izlemesi otomatik (auth-429-watch.sh + günlük timer, docs/ops/deploy.md §10.1), pencere 2026-10-18 → sonra timer disable; restoran IP'si repo'da DEĞİL (public repo → /etc/restoran-pos/auth-429-watch.env). S141 düzeltmesi: 60 sn'lik iki kova (taban + userDelete) paylaşılan AUTH_RATE_LIMITED kodundan AYRILDI → AUTH_BASELINE_RATE_LIMITED + USER_DELETE_RATE_LIMITED, metinleri "1 dakika" (15 dk'lık loginStrict/loginVolume/passwordChange paylaşılan kodda kaldı); S139'un "error.auth.rateLimited zaten maplenmiş" iddiası YANLIŞTI — fiilî kontrat error.{CODE}, 96/96 message_key ölü (ayrı iş); yeni i18n anahtarı → web build + mobil OTA ŞART. -->

## Amendment 9 — Telefonda çerez ile kayıtlı belirteç ayrışmaz; rol değişimi ekrana yansır (2026-12-23)

**Durum:** Accepted · **Kaynak:** bağımsız denetim N-96, N-97, N-98

**Bağlam.** §2 "çerez öncelikli, yoksa gövde" der ve mobilin çerez tutmadığını varsayar. Varsayım yanlıştır: React Native'in ağ katmanı çerezi kendisi saklar ve ekler. Sunucu bu durumda yeni belirteci yalnız çereze yazıyordu; uygulamanın kayıtlı belirteci eskiyor, çerez kaybolduğu gün o eski değer "yeniden kullanım" sayılıp oturum düşüyordu.

- **K1.** `POST /auth/refresh` çerez kaynaklıyken de, istemci gövdede çerezdekiyle **aynı oturum ailesinden** bir belirteç sunuyorsa yeni belirteci gövdede ayrıca döner. Aile eşleşmiyorsa veya değer tanınmıyorsa dönmez.
- **K2.** Güvenlik sınırı korunur: yalnız çerezi olan tarayıcı (veya oradaki kötü niyetli betik) gövdede geçerli belirteç sunamaz, çünkü çerez HttpOnly'dir. Koşul rotasyondan önce, işletme bağlamında denetlenir.
- **K3.** Mobil uygulamada değişiklik gerekmez; gövdedeki belirteci zaten saklıyor.
- **Kabul edilen artık risk.** Aynı ailenin eski bir belirteci daha önce çalınmış VE tarayıcıda kötü niyetli betik çalışıyorsa ikisi birlikte yeni belirteci alabilir; ikisi de tek başına yetmez.
- **K4.** Web, yenilenen belirteçteki rolü ekrandaki profile işler (yalnız görünüm; yetkiyi her istekte sunucu verir). Çıkış isteği sunucuya ulaşmadıysa kullanıcıya söylenir.

**Geri alma.** Tek PR revert; şema ve veri değişmez.

---
