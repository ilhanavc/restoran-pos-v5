# KVKK Kişisel Veri Envanteri — Restoran POS v5

> Bu doküman, v3 POS'tan (Müşteriler.xlsx) v5 canlı prod veritabanına müşteri kişisel verisi (PII) taşınmadan **ÖNCE** yazılması zorunlu go/no-go ön-koşuludur (ADR-031 Karar 11); v5 sistemindeki tüm kişisel veri lokasyonlarını, işleme amaçlarını ve mevcut/eksik tedbirleri kayıt altına alır.

**Statü:** Taslak — import gate'i açmadan önce sorumlu (işletme sahibi) onayı gerekir.
**Kapsam:** v5.0 tek tenant **DİLAN PİDE** (prod: `https://restoranpos.org`).
**Dayanak kararlar:** ADR-016 (Caller ID + Müşteri Yönetimi, Accepted 2026-05-03) · ADR-031 (Faz 5 Pilot Go-Live + v3 Müşteri Taşıma, Accepted 2026-07-04) — `.claude/memory/decisions.md`.
**Not:** Bu bir dokümantasyon işidir. §12'deki boşluklar (anonymizeCustomer, VERBIS, aydınlatma metni, açık rıza mekanizması) **bilinçli olarak v5.1'e ertelenmiş KABUL EDİLMİŞ boşluklardır** — bu belge kapsamında yeni özellik önerilmez.

---

## 1. Amaç & Kapsam

**Amaç:** v3 müşteri defterinin (ad-soyad, telefon, adres) v5 canlı prod PostgreSQL'ine idempotent import'u öncesinde, sistemde işlenen tüm kişisel verileri envanterlemek ve KVKK açısından go/no-go ön-koşulunu karşılamak. ADR-031 Karar 11: "gerçek müşteri PII'si prod'a taşınmadan ÖNCE yazılır — docs işi, go/no-go ön-koşulu" (`.claude/memory/decisions.md:10945-10948`).

**Kapsam içi:**
- v5.0 prod tek tenant DİLAN PİDE.
- Müşteri PII (ad/telefon/adres/not/kara-liste), Caller ID telefon kaydı, personel (kullanıcı) verisi, sipariş-müşteri bağlantısı, denetim (audit) log'ları.
- v3 → v5 müşteri import script'i (`apps/api/scripts/import-v3-customers.ts`).

**Kapsam dışı (bilinçli, §12):** anonymizeCustomer domain servisi, VERBIS kaydı, aydınlatma metni yayını, açık rıza toplama UI'ı. Bunlar v5.1 backlog'undadır ve bu belge tarafından kabul edilmiş boşluk olarak raporlanır — inşa edilmez.

**Uyarı (Charter drift):** `docs/project-charter.md:194-201`'deki "v3 ana / v5 yedek 2 hafta paralel koşum" varsayımı ADR-031 Karar 10 ile GEÇERSİZ kılındı — restoran hâlihazırda Adisyo (ticari cloud POS) kullanıyor, v3 kullanım dışı. Cutover doğrudan Adisyo→v5. Charter revizyonu ayrı docs işi (P5-5).

---

## 2. Veri Sorumlusu & Veri İşleyenler

| Rol (KVKK) | Taraf | Açıklama |
|---|---|---|
| **Veri sorumlusu** | İşletme (DİLAN PİDE — tenant sahibi) | Kişisel verinin işlenme amaç ve vasıtalarını belirler; ilgili kişi taleplerinin muhatabı. |
| **Veri işleyen (barındırma)** | Hetzner Online GmbH — Falkenstein/**Almanya** | Sunucu barındırma. Hetzner Cloud CX23, IP `167.233.78.127`, Ubuntu 24.04 (`docs/ops/deploy.md:9-30`). |
| **Alt-işleyen (yedek depolama)** | Hetzner Storage Box (Almanya) | age-şifreli off-site yedek deposu (ADR-023; backup-strategy.md §9). |
| **Alt-işleyen (TLS sertifika)** | Let's Encrypt | HTTPS sertifikası (certbot --nginx, `docs/ops/deploy.md:14`). |
| **Veri işleyen (hata izleme) — platform** | Sentry (Functional Software Inc.) — veri bölgesi **Almanya** | ADR-040: yalnız hata kaydı; gönderilmeden önce `deepRedact` telefon, e-posta, kimlik ve kart numarasını maskeler. Serbest metindeki ad ve adres maskelenemez (artık risk). |
| **Alan adı kaydı** | Namecheap | `restoranpos.org` DNS (`docs/ops/deploy.md`). |
| **Veri işleyen (işlemsel e-posta) — platform** | Brevo (Sendinblue SAS) — Fransa/**AB** *(veri merkezi yeri: Doğrulanmamış — DPA'dan okunacak)* | ADR-056: POS'u kullanan **işletmenin yöneticisine** giden işlemsel e-postalar (kayıt doğrulama, deneme bitiyor, hesap kilitlendi). Brevo'ya giden: alıcı e-posta adresi + ileti gövdesi (işletme adı, tek kullanımlık bağlantı). **Restoranın müşterilerinin (sipariş verenlerin) verisi Brevo'ya hiç gitmez** (ADR-056 K1). Bu satırda veri sorumlusu restoran değil **platform (ürün sahibi)**'dir. Açılma/tıklama izleme **anonim** (ücretsiz planda kapatılamıyor; deploy.md §14.2). |
| **Geliştirme/bakım** | Yazılım geliştirici (tek kişi) | Kod ve deploy erişimi (manuel SSH runbook, ADR-031 Karar 3). |

**Not (Adisyo):** Adisyo (mevcut ticari POS) verisi v5'e **taşınmaz** (ADR-031 Karar 5) — bu belge Adisyo'yu veri işleyen olarak kapsamaz.

**m.12/3 veri işleyen sözleşmesi (belgelenmemiş):** KVKK m.12/3 gereği veri sorumlusu ile veri işleyen (Hetzner) arasında yazılı sözleşme / talimat güvencesi bulunmalıdır. Hetzner'in AVV (Auftragsverarbeitungsvertrag / DPA) kapsamı ToS içinde mi geldiği yoksa ayrı imza mı gerektirdiği HENÜZ teyit edilmemiştir. Bu import-blocker seviyesinde değildir ancak belgelenmelidir (bkz §11 madde #12).

---

## 3. Kişisel Veri Kategorileri Envanteri

Aşağıdaki her satırın "nerede saklanır" sütunu doğrulanmış dosya yolu ile verilmiştir.

| Veri kategorisi | Nerede saklanır (tablo.kolon + dosya) | İşleyen app | Hassas mı? | Notlar |
|---|---|---|---|---|
| Müşteri ad-soyad | `customers.full_name` — `packages/db/migrations/000_init.sql:220` | api, web | Hayır (kimlik/iletişim) | TEXT NOT NULL. Import'ta 'Ad Soyad'dan gelir. |
| Müşteri notu | `customers.note` — `packages/db/migrations/000_init.sql:221` | api, web | Potansiyel (serbest metin) | Nullable; import'ta doldurulmaz, elle girilir. Denetim/redaction'a dahil değil. |
| Müşteri soft-delete damgası | `customers.deleted_at` — `packages/db/migrations/000_init.sql:222` | api, web | Hayır (meta) | Nullable TIMESTAMPTZ. Soft-delete işareti; kalıcı imha değil (bkz §5). |
| Müşteri anonimleştirme damgası | `customers.anonymized_at` — **ŞEMADA YOK** | — | — | 🔴 Boşluk: anonymizeCustomer domain servisi uygulanınca TIMESTAMPTZ olacak. v5.1 (§12.1). |
| Kara liste durumu + gerekçe | `customers.is_blacklisted`, `customers.blacklist_reason` — `packages/db/migrations/027_caller_id_and_customers.sql:21-22` | api, web | Potansiyel (serbest metin gerekçe) | ADR-016 Karar 6: kara listede UI'da kırmızı uyarı zorunlu. Import HİÇ dokunmaz; kolon DB DEFAULT ile false (027:21). Canlıda elle işaretlenir. |
| v3 legacy no | `customers.legacy_v3_no` — `packages/db/migrations/027_caller_id_and_customers.sql:25,32-34` | api (import) | Hayır | BIGINT; idempotency anahtarı, UNIQUE(tenant_id, legacy_v3_no). |
| Müşteri telefon (normalize) | `customer_phones.normalized_phone` — `packages/db/migrations/000_init.sql:238` | api, web | **Evet** (iletişim/tanımlayıcı) | Düz metin (kolon-şifreleme yok). UNIQUE(tenant_id, normalized_phone). |
| Müşteri telefon (ham giriş) | `customer_phones.raw_phone` — `packages/db/migrations/027_caller_id_and_customers.sql:42` | api (import) | **Evet** | Düz metin. Import'ta cleanRawPhone() sonrası saklanır. |
| Müşteri adresi (satır) | `customer_addresses.address_line` — `packages/db/migrations/027_caller_id_and_customers.sql:63` | api, web | **Evet** (konum) | Soft-delete (`is_deleted`) — eski sipariş referansı için korunur. |
| Adres alt-alanları | `customer_addresses.district / neighborhood / address_note` — `packages/db/migrations/027_caller_id_and_customers.sql:64-66` | api, web | **Evet** (konum + serbest not) | Import'ta yalnız district ('Mahalle') dolar; diğerleri NULL. |
| Caller ID telefon (ham/normalize) | `call_logs.raw_phone`, `call_logs.normalized_phone` — `packages/db/migrations/000_init.sql:386-387` | api, caller-bridge | **Evet** | 30 gün saklama; cron ile silinir (bkz §5). |
| Personel e-posta | `users.email` — `packages/db/migrations/003_users_add_email.sql:7` | api, web, mobile | **Evet** (iletişim) | Nullable; tenant başına lower() UNIQUE. Düz metin. |
| Personel kullanıcı adı | `users.username` — `packages/db/migrations/000_init.sql:151` | api, web, mobile | Hayır | NOT NULL; login/görüntü. |
| İşletme kodu (slug) | `tenants.slug` — `packages/db/migrations/000_init.sql:116` | api, web, mobile | **Hayır** | ADR-042: işletme kodudur, **kişisel veri değildir**. Giriş ekranında yazılır ve rate-limit anahtarına girer; **log'a yazılabilir**. E-posta ve IP log'lanmamaya devam eder (ADR-002 Amd8 kararı). Biçim salt ASCII (mig 068 CHECK). |
| Personel parola hash | `users.password_hash` — `packages/db/migrations/000_init.sql:152`; `apps/api/src/auth/password.ts` | api | Kimlik bilgisi (hash) | bcrypt cost=12; düz parola asla saklanmaz. |
| Personel soft-delete damgası | `users.deleted_at` — `packages/db/migrations/000_init.sql:153` | api, web | Hayır (meta) | Nullable TIMESTAMPTZ. Bugün dolmuyor: silme kalıcıdır (ADR-002 §10.10); denetim ve sipariş satırları kalır, kişi bağı boşalır. |
| Sipariş-müşteri bağlantısı | `orders.customer_id` — `packages/db/migrations/000_init.sql:251` | api, web, mobile | Hayır (yalnız UUID) | Ad/telefon burada tutulmaz. |
| Sipariş notu | `orders.note` — `packages/db/migrations/000_init.sql:258` | api, web | Potansiyel (serbest metin) | Nullable; teslimat talimatı / müşteri notu içerebilir. `customers.note` ile aynı muamele — varsayılan olarak denetim/redaction'a dahil değil. |
| Teslimat adresi snapshot | `orders.delivery_address_snapshot` — `packages/db/migrations/031_orders_takeaway_stage.sql:21` | api, web | **Evet** (konum) | Sipariş anında dondurulur; kalıcı (fatura/teslim delili). |
| Teslimat notu | `orders.delivery_note` — `packages/db/migrations/031_orders_takeaway_stage.sql` | api, web | Potansiyel (serbest metin) | Bina/erişim bilgisi içerebilir. |
| Personel atıf (garson) | `orders.waiter_user_id` — `packages/db/migrations/005_orders_add_waiter_user_id.sql:7-21` | api, web, mobile | Hayır (UUID) | Ad FK join ile çözülür; ON DELETE SET NULL. |
| Kalem oluşturan personel snapshot | `order_items.created_by_name`, `created_by_user_id` — `packages/db/src/generated.ts:220-221` | api | Hayır (personel adı) | Denetim için değişmez snapshot. |
| Ödeme yapan etiketi (payment) | `payments.payer_label` — `packages/db/migrations/024_payments_split_v3_parity.sql:25` | api, web | Potansiyel (misafir adı içerebilir) | VARCHAR(80) NULL; serbest metin. |
| Ödeme yapan etiketi (payment_items) | `payment_items.payer_label` — `packages/db/migrations/024_payments_split_v3_parity.sql:50` | api, web | Potansiyel (misafir adı içerebilir) | VARCHAR(80) NULL; serbest metin, denormalize. |
| Refresh token cihaz/IP | `refresh_tokens.ip_address`, `user_agent`, `device_label` — `packages/db/src/generated.ts:372,380,368` | api | **Evet** (IP = PII, m.7) | Düz metin IP; **yazım anında** anonimleştirme (maskeleme/hash) v5.1 (kabul edilmiş boşluk). 37 gün sonra üç kolon da **NULL'lanır** (S136, gecelik otomatik) — §5. |
| E-posta teslim defteri | `email_deliveries.recipient_hmac`, `template`, `status`, `tenant_id` — `packages/db/migrations/077_create_email_deliveries.sql` | api | Hayır (adres **düz tutulmaz**) | ADR-056 K3.2: alıcı yalnız `HMAC-SHA256(SIGNUP_HMAC_PEPPER, kanonik adres)` olarak durur (sınır sayımı için). Pepper sızarsa tahmin edilen bir adres eşleştirilebilir — tek risk bu. E-posta adresi log'a, Sentry'ye, deftere yazılmaz. RLS'siz platform tablosu. |
| Sözleşme/aydınlatma onay kaydı (ADR-057, mig 078 — tablolar var, **boş**; ilk satır ADR-055 PR-1 + hukukçu metni yayınlanınca) | `legal_acceptances`: `tenant_id`, `user_id` (FK'siz), `email_hmac`, `ip_hmac` (`'ip:'` öneki), `document_kind`, `document_version`, `content_sha256`, `accepted_at` · `legal_document_versions` (metin kütüğü, kişisel veri yok) | api (yalnız `signup_complete`) | **Evet** (takma adlı — HMAC'li veri de kişisel veridir) | Düz IP ve tarayıcı bilgisi **tutulmaz**. Değiştirilemez (UPDATE/DELETE/TRUNCATE tetikleyiciyle herkese kapalı). Saklama: işletme yaşadıkça + silindikten sonra hukukçunun söyleyeceği süre (taslak 10 yıl). ⚠️ **Bugün silme yolu YOK:** tetikleyici her DELETE'i reddeder; S7 silme görevi ayrı bir migration'la, incelenmiş bir tetikleyici istisnası (yalnız `cron_purger`, yalnız süresi dolan) eklemek zorunda — ve işletmenin silinme tarihi bu tablolarda tutulmadığı için S7'nin ayrı bir silinme kaydı gerekir. Kullanıcı silindikten sonra saklamanın hukuki dayanağı (KVKK m.5/2-e hakkın tesisi/korunması — *Doğrulanmamış → hukukçu*). Canlı restoran ve demo için onay satırı **yoktur** (geriye dönük yazılmaz). Amaç (sözleşme ispatı) platformun abonelere aydınlatma metnine girer. |
| Kayıt başvurusu (ADR-055, mig 079 — tablo var, **boş**; kayıt uçları PR-2'de, bayrak kapalı) | `signup_requests`: `email` (**düz**, yalnız küçük harf), `password_hash` (bcrypt), `tenant_name`, `consents` (metin türü/sürümü/özeti), `email_hmac`, `ip_hmac`, `token_hash` (doğrulama belirtecinin SHA-256 özeti), `invite_hash` | api (yalnız `signup_request_create` / `signup_complete`, `SECURITY DEFINER`) | **Evet** (düz e-posta) | Bekleyen başvuru, en çok **24 saat** (`expires_at`); doğrulanınca `signup_complete` satırı siler, e-posta `users.email`'e geçer. Düz IP ve tarayıcı bilgisi **tutulmaz**. RLS'siz platform tablosu; `app_tenant`/`app_signup`/`app_admin` okuyamaz, yalnız `cron_purger` SELECT+DELETE. |
| Tekrar deneme izleri (ADR-055 K6, mig 079 — tablo var, **boş**) | `signup_fingerprints`: `email_hmac` (`'email:'` önekli HMAC), `ip_hmac` (`'ip:'` önekli HMAC), `tenant_id` (FK'siz), `created_at` | api (yalnız `signup_complete`) | **Evet** (takma adlı — HMAC'li veri de kişisel veridir) | Düz e-posta/IP **tutulmaz**. Amaç: deneme hakkının bir kez kullanılması (e-posta) ve aynı bağlantıdan toplu kayıt sinyali (IP). Saklama: IP özeti **30 gün** (sonra NULL), e-posta özeti **24 ay** — *Doğrulanmamış:* 24 ayın hukuken uygunluğu → hukukçu (ADR-055 K6.3). İşletme silinse de süresi dolana dek kalır (K6.4). Amaç ve süre platformun abonelere aydınlatma metnine girer. |
| Davet kodları (ADR-055 K9, mig 079 — tablo var, **boş**) | `signup_invites`: `invite_hash` (SHA-256), `expires_at`, `used_at`, `used_tenant_id` | ops betiği (`migrator`, PR-6) + `signup_complete` | Hayır (kişiye bağlı veri yok) | Düz davet kodu saklanmaz. |
| Yeni kayıt bildirimi (ADR-055 K8.4 + **Amd 2-2**, PR-2 — bayrak kapalı, henüz gönderilmedi) | `owner.newSignup` e-postası: işletme adı, işletme kodu, **kaydolanın e-posta adresi** | api → e-posta sağlayıcısı (Brevo) → ürün sahibinin destek kutusu (`SUPPORT_EMAIL`) | **Evet** (düz e-posta, ürün sahibinin posta kutusunda) | Amaç: aynı gün destek/kurulum iletişimi. Adres yalnız e-posta gövdesinde; teslim defterine (`email_deliveries` yalnız HMAC), uygulama log'una ve Sentry'ye **yazılmaz** (testle kilitli: `email-sender.test.ts` Amd 2-2). Posta kutusundaki saklama süresi ürün sahibinin kutu düzenine bağlı — *Doğrulanmamış → hukukçu*; aydınlatma metnine "destek ve kurulum için sizinle iletişime geçilir" ifadesi [USER] avukat işi. |
| Denetim log aktörü | `audit_logs.actor_user_id`, `audit_logs.actor` (JSONB) — `packages/db/migrations/000_init.sql:355-379` | api | Hayır (PII deny-list korumalı) | Payload'a ad/telefon/adres YAZILMAZ; deny-list + whitelist zorlar. |

**Özel nitelikli veri (KVKK m.6) — negatif teyit:** Sistemde KVKK m.6 kapsamında özel nitelikli kişisel veri (sağlık, din, etnik köken, biyometrik, genetik, ceza mahkumiyeti vb.) **işlenMEZ**. Tek risk noktası kara-liste gerekçesi (`customers.blacklist_reason`) ve serbest not alanlarıdır (`customers.note`, `orders.note`): operatöre bu alanlara özel-nitelikli veri (sağlık/etnik/dini bilgi) GİRMEME talimatı verilir — idari tedbir (bkz §7 [aslında §9 tablosu]).

**Depolama özelliği notları:** telefonlar kolon-düzeyi şifrelemesiz düz E.164 saklanır (`packages/shared-domain/src/phone.ts`; `packages/db/migrations/000_init.sql:238`). Denetim log'u INSERT-only, mutasyon trigger ile engellenir (`packages/db/migrations/000_init.sql:354-392`).

---

## 4. İşleme Amaçları & Hukuki Dayanak (KVKK m.5/6)

| İşleme faaliyeti | Amaç | Hukuki dayanak (m.5/2) |
|---|---|---|
| Müşteri ad/telefon/adres saklama | Paket/teslimat siparişinin alınması, hazırlanması, teslimi | (c) Sözleşmenin ifası + (f) meşru menfaat (müşteri tanıma) |
| Teslimat adresi snapshot | Teslimat delili / fatura kaydı | (c) Sözleşmenin ifası + (e) hakkın tesisi/korunması |
| Kara liste (is_blacklisted + gerekçe) | Sahte sipariş/taciz riskinin yönetimi (operasyonel güvenlik) | (f) Meşru menfaat |
| Personel e-posta/ad/rol | Kimlik doğrulama, yetkilendirme, sipariş atfı | (c) Sözleşmenin ifası (iş) + (ç) hukuki yükümlülük |
| Denetim log'u (aktör UUID) | Hesap verebilirlik / güvenlik izlenebilirliği | (f) Meşru menfaat |
| Refresh token IP/UA | Oturum güvenliği, kötüye kullanım tespiti | (f) Meşru menfaat |

Yukarıdaki işlemelerde KVKK m.6 kapsamında özel nitelikli veri işlenmez (bkz §3 negatif teyit).

**Caller ID özel notu:** Gelen arama telefonu (`call_logs`) meşru menfaat kapsamında **anlık** müşteri tanıma için işlenir; ham telefon 30 gün sonra silinir (m.5 orantılılık — §5). Maskeli platform numaraları (Yemeksepeti/Getir/Trendyol Yemek) hiç kaydedilmez — girişte filtrelenir (ADR-016 §8, `.claude/memory/decisions.md:8639-8653`). CLAUDE.md:125 kuralı: "Asla: Caller ID verisini KVKK onayı olmadan log'lamak" — uygulama log'unda ham telefon yasak; yalnız DB'ye (30 gün retention'lı) yazılır. Kod bunu onurlandırır: `apps/api/src/routes/caller-id/index.ts:277-286` yalnız callLogId/tenantId/hasStation loglar.

**Açık rıza gereken haller:** Mevcut işlemeler sözleşmenin ifası + meşru menfaat ile karşılanmaktadır; standart operasyon açık rıza gerektirmez. Pazarlama/SMS kampanyası, müşteri segmentasyonu gibi ikincil amaçlar (ADR-016 v5.1 backlog) açık rıza gerektirir ve v5.0'da UYGULANMAMIŞTIR (§12).

---

## 5. Saklama Süreleri & İmha (KVKK m.7)

| Veri | Saklama süresi | İmha mekanizması | Statü |
|---|---|---|---|
| `call_logs.raw_phone` + `normalized_phone` | 30 gün | Cron gecelik toplu DELETE — `apps/api/src/cron/ttl-cleanup.ts:31` (`CALL_LOG_RETENTION_DAYS=30`) | ✅ Otomatik |
| `print_jobs.payload.bytesBase64` — **kasa paket fişi**: müşteri adı + telefon + adres + adres tarifi (ADR-032 Amd3 K4; base64 = kodlama, şifreleme DEĞİL) | 30 gün (yalnız terminal statü: success/failed/cancelled; **queued/printing/retry iş kuyruğu — SİLİNMEZ**) | Cron gecelik toplu DELETE — `apps/api/src/cron/ttl-cleanup.ts` (`PRINT_JOB_RETENTION_DAYS=30`, `purgePrintJobs`) | ⚠️ Otomatik ama koşullu — aşağıdaki nota bakın |
| `print_jobs.payload.bytesBase64` — **mutfak fişi**: yalnız müşteri ADI (2026-07-21'den itibaren; ADR-032 Amd3 K14 telefon/adres/tarif/ödemeyi kaldırdı, fetch dahil) | aynı | aynı | ✅ Otomatik |
| `audit_logs` | 2 yıl (730 gün) | Cron gecelik 03:30 Europe/Istanbul — `apps/api/src/cron/ttl-cleanup.ts:30` (`AUDIT_LOG_RETENTION_DAYS=365*2`). **S134'ten itibaren `cron_purger` (BYPASSRLS) bağlantısıyla** — aşağıdaki nota bakın | ✅ Otomatik |
| `refresh_tokens` (`ip_address` + `user_agent` + `device_label`) | **37 gün** — refresh TTL 30 gün (sliding, `apps/api/src/auth/refresh.ts:13`) + 7 gün pay; cutoff `expires_at < now() - 7 gün` olduğu için hem süresi dolmuş hem revoke edilmiş satırları kapsar (revoke edilen satırın `expires_at`'i değişmez, en geç 30 günde yaşlanır) | Cron gecelik 03:30 — `apps/api/src/cron/ttl-cleanup.ts` (`REFRESH_TOKEN_GRACE_DAYS=7`, `purgeRefreshTokens`). ⚠️ **İMHA DEĞİL ANONİMLEŞTİRME:** satır silinmez, üç PII kolonu `NULL`'lanır; `token_hash`/`family_id` süresiz kalır (gerekçe aşağıda). GRANT: migration 067, **yalnız bu üç kolonda** UPDATE | ✅ Otomatik (anonimleştirme) |
| `customers` (ad/telefon/adres) | Süresiz (hesap ömrü) | **Otomatik imha/anonimleştirme YOK** | 🔴 Manuel |
| `customer_addresses` | Süresiz (soft-delete `is_deleted`) | Soft-delete; kalıcı imha manuel | 🔴 Manuel |
| `orders.delivery_address_snapshot` | Kalıcı (append-only) | İmha yok — fatura/teslim delili retention'ı | Kabul (belge saklama) |
| `users` | Yönetici silene kadar | Kalıcı silme (`DELETE /users/:id`, ADR-002 §10.10); denetim ve sipariş satırlarında kişi bağı boşalır | Tasarım gereği |
| `email_deliveries` (alıcı HMAC'i) | 90 gün (`created_at`) | Cron gecelik toplu DELETE — `apps/api/src/cron/ttl-cleanup.ts` (`EMAIL_DELIVERY_RETENTION_DAYS`), `cron_purger` bağlantısıyla | ✅ Otomatik |
| `signup_requests` (düz e-posta + bcrypt özeti) | **24 saat** (`expires_at`); doğrulanınca hemen silinir | Doğrulamada `signup_complete` siler; süresi dolanı gecelik `purgeSignupRequests` (`ttl-cleanup.ts`, `cron_purger`) siler; iz `audit.purge` + retention watchdog | ✅ Otomatik (ADR-055 PR-2) |
| `signup_fingerprints.ip_hmac` | **30 gün** | Gecelik `anonymizeSignupFingerprintIps` kolonu NULL'lar (`SIGNUP_FINGERPRINT_IP_RETENTION_DAYS`; yalnız bu kolonda UPDATE yetkisi, mig 079) | ✅ Otomatik (ADR-055 PR-2) |
| `signup_fingerprints` satırı (`email_hmac`) | **24 ay** — *Doğrulanmamış → hukukçu* | Gecelik `purgeSignupFingerprints` DELETE (`SIGNUP_FINGERPRINT_RETENTION_MONTHS`) | ✅ Otomatik (ADR-055 PR-2) |
| `signup_invites` | Kullanılmamış: `expires_at` dolunca · kullanılmış: kullanımdan **24 ay** sonra (ADR süre vermiyordu; e-posta özetiyle aynı — ADR-055 PR-2 notu) | Gecelik `purgeSignupInvites` DELETE | ✅ Otomatik (ADR-055 PR-2) |
| Brevo'daki gönderim kayıtları (adres + ileti) | Brevo'nun kendi saklama süresi — *Doğrulanmamış* (DPA / panel ayarı) | Bizim kontrolümüzde değil; hesap kapatılınca sağlayıcı sözleşmesine göre | ⚠️ Hukukçu/DPA okuması |

**İşletmenin bütün verisi (ADR-066; canlıda KAPALI, `TENANT_DATA_RETENTION_DAYS` yazılmadı).** Kilitli işletmenin verisi, avukatın vereceği süre dolunca, 30 ve 7 gün önceki iki uyarıdan ve ürün sahibinin onayından sonra tek işlemde silinir (`tenant_purge_run`, mig 091). Kalanlar: kişi bilgisi boşaltılmış abonelik ve kapanış denetim satırları (2 yıl), sözleşme onayları (süre avukattan), kapanış kaydı (`tenant_closures`: kimlik, tarihler, onaylayan kısa ad, tablo başına sayı), takma adlı deneme izleri ve teslim defteri (kendi süreleri). Şifreli yedeklerdeki kopya yedek süresi kadar yaşar; yedekten dönülürse silme API açılmadan yeniden uygulanır (`backup-strategy.md` §7.2-C). İşletme verisini kilitliyken de indirebilir (`tenant_exports`, dosya 24 saat).

**NOT — retention artık İZLENİYOR (ADR-041 Amd6, S134; S136'da `refresh_tokens` eklendi).** Yukarıdaki "✅ Otomatik" ibareleri artık **doğrulanan** bir iddia: `apps/api/src/cron/retention-watchdog.ts` her gün **09:00**'da gece cron'unun **dört** task'ının `audit.purge` izlerini kontrol eder ve bulguyu Sentry'ye (`captureError`) + log'a yazar. Alarm üreten durumlar: bir task 26 saattir iz bırakmamış · `call_logs`, `print_jobs` **veya `refresh_tokens`** için `deleted_count: 0`. ⚠️ **`refresh_tokens`'ın sıfır-alarmı bir oracle ile kapılanır** (S136): alarm ancak "0 işlendi" **VE** "aynı yüklemle hâlâ bekleyen satır var" ise çalar — böylece "yapacak iş yoktu" (tam-gün kapanış, zaten anonimleştirilmiş geçmiş) ile "iş vardı ama yapılmadı" (gerçek sessiz bozulma) ayrışır ve Amd6 K7'nin reddettiği yanlış-pozitif üretilmez. ⚠️ **`audit_logs` için `deleted_count: 0` bilerek muaf** — retention 2 yıl, en eski kayıt 2026-07-04, yani ilk gerçek silme 2028'de; 0 dönmesi sağlıklıdır (muafiyetsiz her gün yanlış alarm çalar ve asıl sinyali gömerdi; **2028 civarında gözden geçir**). ⚠️ **Sınır:** watchdog "cron koştu ama task'ı sessizce başarısız oldu mu" sorusunu çözer, **"cron süreci yaşıyor mu" sorusunu çözmez** — scheduler ölürse watchdog da ölür (harici uptime monitörü kapsam dışı, bilinçli kalıntı).

**NOT — retention cron'u S134'ten itibaren ayrı bir DB rolüyle koşuyor (ADR-041 Amd5).** `audit_logs` force-RLS altına alındığında (migration 063) cron'un üç işi de `cron_purger` (BYPASSRLS, `CONNECTION LIMIT 2`) bağlantısına taşındı — çünkü sistem-actor (`tenant_id IS NULL`) satırlarının hem silinmesi hem `audit.purge` self-audit'inin yazılması uygulama rolüyle (`app_tenant`, NOBYPASSRLS) **imkânsızdır**: policy reddeder ve cron'un `try/catch`'i hatayı yutar → retention **sessizce ölürdü**. İki koruma eklendi: env eksikse prod'da API açılmaz (fail-fast) ve **M5 boot-assertion** cron bağlantısının gerçekten BYPASSRLS olduğunu doğrular. Rol aktifleştirme reçetesi: `docs/ops/deploy.md §6.1.1`. Yetki yüzeyi bilinçli olarak dar: yalnız `audit_logs`/`call_logs`/`print_jobs`/`refresh_tokens` üzerinde SELECT+DELETE, `audit_logs` INSERT, `tenants` SELECT ve `refresh_tokens` üzerinde **kolon-seviyesi** UPDATE (`ip_address`, `user_agent`, `device_label` — mig 067; `token_hash`/`revoked_at`/`expires_at` UPDATE'i `42501` ile reddedilir, ampirik doğrulandı). (`refresh_tokens` GRANT'i mig `002:44`'ten beri vardı ama S136'ya kadar KULLANILMIYORDU — `purgeRefreshTokens` ilk tüketicisidir; yeni GRANT/rol/env adımı gerekmedi.)

⚠️ **Denetim izi artık uygulamadan SİLİNEMEZ.** Migration 063 `audit_logs` için yalnız `FOR SELECT` ve `FOR INSERT` policy'si tanımlar; **UPDATE/DELETE policy'si yoktur** → `app_tenant` denetim kaydını değiştiremez/silemez (fail-closed). Silme yalnız retention cron'unun BYPASSRLS rolüyle mümkündür. KVKK m.12 bütünlük gereğinin DB-seviyesinde kilitlenmesidir.

**FLAG — takılı kalan paket fişi işi PII'yi SÜRESİZ saklar.** `purgePrintJobs` yalnız **terminal** statüdeki (`success`/`failed`/`cancelled`) satırları siler (`apps/api/src/cron/ttl-cleanup.ts`); `queued`/`printing`/`retry` iş kuyruğudur ve retention'dan muaftır. Kasa yazıcısı uzun süre kapalı kalır ya da bir iş kalıcı olarak takılırsa, o satırın `bytesBase64` alanındaki **müşteri adı + telefon + adres** 30 günü aşarak süresiz saklanır. **Kontrol:** yazıcı yönetim ekranı (`/tanimlamalar/yazicilar`) kuyruk derinliğini ve yetim kuyruğu görünür kılar — operasyonel izleme oradan yapılır. v5.1 izleme maddesi: kuyrukta N günden uzun bekleyen işlerin otomatik `cancelled`'a çekilmesi.

**FLAG — kasa paket fişi YENİ bir fiziksel PII kanalıdır (2026-07-21, ADR-032 Amd3 K4).** Müşteri adı/telefon/adres artık **kasa yazıcısından** (KASA-2026 kuyruğu, Adisyo ile paylaşımlı) kâğıda basılıyor. Aynı sürümde mutfak fişinden bu alanlar **kaldırıldı** (K14) — veri kaybolmadı, tek ve doğru kâğıda taşındı ve mutfaktaki fiziksel kopya sayısı azaldı (bölünmüş fişte her istasyonda tekrarlanıyordu). Basılı fişlerin imhası **operasyonel sorumluluktur** (§9 fiziksel tedbirler).

**✅ KAPANDI (S136, 2026-10-07) — refresh_tokens IP/UA retention'ı artık belgeli VE uygulanıyor.** Önceki FLAG "token yaşam döngüsü + imha politikası belgelenmelidir" diyordu. Durum şuydu: politika migration `002_add_refresh_tokens.sql:16` yorumunda ("max 37 gün retention") **beyan edilmiş** ama kodda hiç uygulanmamıştı — `packages/db/src/repositories/refresh-tokens.ts` içindeki `deleteExpired()` metodunun **hiçbir çağıranı yoktu** ve gece cron'u yalnız `audit_logs`/`call_logs`/`print_jobs` süpürüyordu. Prod ölçümü (2026-10-07): **4434 satır, en eskisi 2026-07-04** — yani IP adresleri 3 aydır birikiyordu.

Kapanış: yeni bir süre icat edilmedi, **beyan edilen 37 gün uygulandı** (`purgeRefreshTokens`, yukarıdaki tabloya bakın). Ölü `deleteExpired()` kaldırıldı (yüklemi `expires_at < now()` idi, yani 37 değil 30 gün uygular ve batch'leme/self-audit izi yoktu → ileride bağlanırsa sessizce yanlış politika uygulardı). Retention'ın sessizce ölmesi Amd6 watchdog'u ile izleniyor.

**🔑 YÖNTEM: İMHA DEĞİL ANONİMLEŞTİRME (ürün sahibi kararı, güvenlik denetimi sonrası).** İlk uygulama satırı **siliyordu**. Güvenlik denetimi gerçek bir kayıp buldu: refresh TTL **sliding** olduğu için uzun ömürlü bir token ailesinin 37 günü aşmış atası varken ailenin head'i pekâlâ CANLI olur (her gün kullanılan bir cihazın normal hâli). O eski ata satır silinirse ve o token çalınıp sunulursa reuse-detection onu **bulamaz** → `AUTH_REFRESH_INVALID`, canlı oturum devam eder ve hiçbir iz kalmaz. Satır dururken ise `revoked_at` yaşı grace penceresinin (varsayılan 60 sn, tavan 5 dk — `apps/api/src/config/authConfig.ts:10,13`) üstünde olduğu için `revokeFamilyAll('reuse_detected')` koşar: canlı oturum **kapanır** + `logger.warn` izi düşer. Erişim etkisi iki durumda da aynıdır (token zaten expire → 401); kaybolan şey **sınırlama (containment) ve görünürlük**tür.

Bu yüzden karar: **anonimleştir.** Gecelik task `ip_address`/`user_agent`/`device_label` kolonlarını `NULL`'lar; `token_hash`, `family_id`, `revoked_at`, `revoked_reason` **süresiz** kalır. KVKK m.7 yükümlülüğü anonimleştirme ile karşılanır (projede emsali var: **ADR-003 §8.3** — müşteri silme yerine anonimleştirme, S131'de uygulandı) ve reuse-detection süresiz korunur. Anonimleştirilmiş satır kişisel veri İÇERMEZ: `token_hash` tek yönlü özet, `family_id`/`user_id` pseudonim iç tanımlayıcılardır.

**Üç nüans (S136 denetimi) — abartılı okumayı önlemek için:**

1. **Gerçek azami saklama 37 gün + ≤24 saat.** Cron gece **03:30**'da koşar, yani 37. günü geçen bir satır bir sonraki koşuma kadar (en fazla ~24 saat) PII'siyle bekler. Beyan edilen süre bir ÜST SINIR değil, bir hedeftir; kesin ifade "37 gün + bir gecelik gecikme"dir.
2. **Rotasyon satırları IP/UA TAŞIMAZ.** PII kolonlarını yalnız `issueRefreshToken` (login) doldurur; RTR rotasyonunun açtığı satır bu üç alanı hiç yazmaz (`apps/api/src/auth/refresh.ts:284-292` → `create(...)` çağrısında `ipAddress`/`userAgent`/`deviceLabel` YOK, kolonlar `NULL` kalır). Yani 4434 satırın **PII taşıyan kısmı yalnız login sayısı kadardır** (aile başına bir satır), tablo satır sayısının çok altında. PII hacmi sanıldığından **düşük**tür.
3. **User-Agent AYRICA `audit_logs.actor.user_agent`'ta 2 YIL yaşar.** Bu belge "IP/UA 37 günde sistemden gider" diye okunMAMALI: `refresh_tokens` anonimleştirmesi yalnız o tablodaki kopyayı temizler. `audit_logs.actor` JSONB'si UA tutar ve onun retention'ı **2 yıl**dır (yukarıdaki tablo). IP için aynı durum yok (audit payload'ında `ip_hash`, düz IP değil).

**Kapanmış işletme (ADR-066, S170'te kapandı).** Gece temizliği kapanmış işletmeleri de gezer (`listTenantIds`, süzgeç yok): bekletilen işletmenin kayıtları süresinde silinir, silmeden sonra kalan denetim satırları 2 yılda gider.

⚠️ **Kalan ve AYRI boşluk — IP anonimleştirme YAZIM ANINDA (v5.1, §12.5).** Retention'ın kapanması `ip_address`'in ilk 37 gün boyunca **düz metin** tutulduğu gerçeğini değiştirmez. IP'yi yazarken maskeleme/hash'leme (ya da `/24` kırpma) hâlâ v5.1 maddesidir ve bu FLAG'in kapanmasıyla **karıştırılmamalıdır**: biri saklama SÜRESİ (kapandı), öteki saklama BİÇİMİ (açık).

**FLAG — otomatik (süreye bağlı) müşteri imhası YOKTUR.** Silme talebi geldiğinde yönetici elle siler; silme **anonimleştirmedir** (ADR-003 §8.3 Amendment):

1. Admin, müşteriyi web UI'dan tespit eder (GET /customers/search).
2. Yönetici müşteriyi siler (`DELETE /customers/bulk`, `packages/db/src/repositories/customers.ts` `bulkDelete`): telefonlar ve adresler DB'den **kalıcı silinir**; ad "Anonim" olur, not ve kara liste bilgisi temizlenir. Müşteri satırı ve siparişleri kalır.
   - **Silinmeyen kopyalar (başvurana söylenmeli):** geçmiş paket siparişlerindeki teslimat adresi, tarif ve sipariş notu (ticari kayıt; ADR-003 §8.3 Karar 3) · gelen arama kaydı (30 gün) · fiş içerikleri (30 gün) · şifreli yedekler (yedek saklama süresi kadar). Bu kopyaların saklama gerekçesi **hukukçu teyidi bekliyor**.
3. İşlem `audit_logs`'a sanitize edilmiş payload ile (yalnız id + adet) kaydedilir.
4. Silme kararı ve tarihi işletme tarafından KVKK imha kaydına (kağıt/dış) işlenir.

Ayrı bir `anonymized_at` damgası yoktur; işaretçi `deleted_at`'tir.

---

## 6. Veri Aktarımı — Yurt İçi / Yurt Dışı (KVKK m.9)

**KRİTİK:** Prod sunucu **Almanya'da (Hetzner, Falkenstein)** barındırıldığı için tüm müşteri PII'si (ad/telefon/adres) **yurt dışına aktarılmaktadır** (`docs/ops/deploy.md:9`). Bu, KVKK m.9 kapsamında değerlendirilmesi gereken bir yurt dışı aktarımdır.

**Mevcut durum:**
- Sunucu + PostgreSQL 17 Almanya (AB — GDPR yeterlilik bölgesi).
- Off-site yedek: Hetzner Storage Box, Almanya (age-şifreli) — aktarım AB içinde kalır (`docs/ops/deploy.md`, ADR-023).
- PostgreSQL yalnız localhost dinler, internete kapalı (`docs/ops/deploy.md`).
- Aktarım TLS (Let's Encrypt) ile şifreli.
- **İşlemsel e-posta (ADR-056, 2026-12):** platform, POS'u kullanan işletme yöneticilerinin e-posta adreslerini (ve ileti gövdesini) e-posta göndermek için **Brevo'ya (Fransa, AB)** HTTPS ile iletir. Bu, Hetzner ile **aynı m.9 kategorisi** (veri sorumlusu → AB'deki veri işleyen; Kurul yeterlilik kararı yok → uygun güvence) — *Doğrulanmamış, hukukçu*. Veri sorumlusu burada **platform (ürün sahibi)**, ilgili kişi **abone işletmenin yöneticisi**; restoranın müşterilerinin verisi bu aktarıma **girmez**. Bu yüzden aşağıdaki aydınlatma taslağına (restoran müşterilerine yönelik) değil, platformun abonelere vereceği ayrı aydınlatma metnine yazılır (ADR-046 K3 sözleşme onayı kalemi).

**Gap (belgelenen boşluk):** m.9 yurt dışı aktarım için KVKK'nın öngördüğü ilgili kişiye açık rıza VEYA taahhütname/uygun güvenceler dokümantasyonu HENÜZ tamamlanmamıştır. AB'nin GDPR yeterlilik statüsü m.9 için otomatik yeterlilik sağlamaz — Türkiye KVKK açısından ayrı değerlendirme gerekir. **Bu, import gate'inde işletme sahibinin hukuki teyidini gerektiren bir maddedir** (bkz §11 GO/NO-GO). Aydınlatma metninde aktarımın Almanya'ya yapıldığı açıkça belirtilmelidir (bkz §7 m.10).

---

## 7. Aydınlatma Yükümlülüğü (KVKK m.10)

İlgili kişilere (müşteriler) sunulacak aydınlatma metni, KVKK m.10'un beş zorunlu unsurunu bir arada içermelidir. Metnin **YAYINI** v5.0'da mevcut değildir — kabul edilmiş v5.1 boşluğu (§12.3); import öncesi ayrı/manuel süreçle yürütülür (bkz §10, §11 madde #3).

| m.10 zorunlu unsur | Bu sistemde karşılığı |
|---|---|
| 1. Veri sorumlusunun kimliği | İşletme (DİLAN PİDE) — iletişim bilgileri (§2). |
| 2. Kişisel verinin işlenme amaçları | Sipariş alma/hazırlama/teslim, operasyonel güvenlik, kimlik doğrulama (§4). |
| 3. Aktarılan taraf + ülke | Hetzner (Almanya) — **yurt dışı aktarım** açıkça belirtilir (§6, m.9). |
| 4. Toplama yöntemi + hukuki sebep | Telefon/şahsen sipariş sırasında toplanır; Caller ID ile anlık; hukuki sebep m.5/2 (c) sözleşmenin ifası + (f) meşru menfaat (§4). |
| 5. İlgili kişi hakları (m.11) | §8'de listelenen erişim/düzeltme/silme/itiraz/taşınabilirlik hakları. |

**Not:** Aydınlatma yükümlülüğü açık rızadan ayrıdır ve rızadan bağımsız olarak (sözleşme/meşru menfaat dayanaklı işlemelerde de) yerine getirilmelidir. Açık rıza toplama mekanizması (UI) v5.0'da yoktur (§12.4) ve standart operasyon için gerekmez (§4).

---

## 8. İlgili Kişi Hakları (KVKK m.11)

| Hak | Mevcut karşılama | Gap |
|---|---|---|
| Bilgi talebi / erişim | Admin+kasiyer+**garson** (ADR-039, bkz. §8.1): GET /customers, /customers/:id, /customers/search; admin-only toplu dışa aktarım GET /customers/export | DSAR'ı otomatik toplayan tekil rapor yok; manuel derleme. |
| Düzeltme | Web UI müşteri düzenleme (PATCH endpoint'leri) | — |
| Silme / yok etme | Admin-only hard-delete `DELETE /customers/bulk` (`apps/api/src/routes/customers/index.ts:599-630`); adres soft-delete (`apps/api/src/routes/customers/index.ts:1002-1023`) | Silinen müşterinin satırı anonimleşir (ad, not, kara liste açıklaması, telefon ve kayıtlı adresler gider; siparişler kalır). Silinmeyen kopyalar: §5. |
| İşleme itiraz / kısıtlama | Kara liste toggle ile sipariş reddi (operasyonel) | Genel işleme itirazı için özel mekanizma yok — manuel. |
| Veri taşınabilirliği | GET /customers/export JSON çıktısı (admin) | Standart taşınabilir format garantisi belgelenmemiş. |

Erişim kontrolü (RBAC): müşteri PII'sini **admin + kasiyer + garson (`waiter`)** okuyabilir; **mutfak (`kitchen`) rolü ve anonim erişim bloklanır** (`apps/api/src/routes/customers/index.ts` — `authorize` dizileri). Caller ID endpoint'leri **garsona KAPALI kalır** (`apps/api/src/routes/caller-id/index.ts:97-118`). Caller ID popup'ı yalnız `tenant_settings.caller_id_station_user_id` atanmış tek kullanıcıya socket.io ile gider (`apps/api/src/realtime/handshake.ts:138-197`).

### 8.1 Garson (`waiter`) erişimi — ADR-039 (2026-08-21)

**Değişikliğin özü.** Mobil (garson) uygulamasına paket sipariş oluşturma eklendi. Paket sipariş müşterisiz oluşturulamadığı için (DB CHECK `orders_takeaway_customer_required`, ADR-017), garsona müşteri verisi yüzeyi açıldı. Bu **yeni bir işleme amacı değil**, mevcut amacın (sipariş alma) **yeni bir erişen rol + yeni bir işleme ortamı** ile genişlemesidir.

| Boyut | Önceki durum | ADR-039 sonrası |
|---|---|---|
| Erişen roller | admin, cashier | admin, cashier, **waiter** |
| Erişim ortamı | Restoran içi kasa PC'si (web) | + **personelin mobil cihazı** (iOS/Android, saha) |
| Görülen alanlar | tam ad, **tam telefon**, açık adres, müşteri notu, sipariş geçmişi + harcama tutarları | **AYNI** — garson için maskeleme, sorgu-uzunluğu şartı veya sonuç tavanı **YOKTUR** (ADR-039 K3.1: tek uç, tek sözleşme; rol-koşullu projeksiyon bilinçle yazılmadı) |
| Yazma yetkisi | müşteri oluşturma/düzenleme, telefon + adres ekle/sil | **AYNI** |
| Veri hacmi | ~1469 kayıt, sayfalanabilir liste | **AYNI** (`GET /customers` garsona açık) |

**Garsona AÇILAN 12 uç** (`apps/api/src/routes/customers/index.ts`): `GET /search`, `GET /` (sayfalı liste), `GET /ids`, `POST /` (yeni müşteri), `GET /:id`, `PATCH /:id`, `POST /:id/phones`, `DELETE /:id/phones/:phoneId`, `POST /:id/addresses`, `PATCH /:id/addresses/:addressId`, `DELETE /:id/addresses/:addressId`, `GET /:id/orders` (sipariş geçmişi, ADR-038).

**Garsona AÇILMAYAN, `admin`-only KALAN 5 uç** — kasiyere de kapalıdır ve toplu veri hareketi / yaptırım kategorisindedir: `POST /import/preview`, `POST /import/commit`, `GET /export`, `DELETE /bulk`, `PATCH /:id/blacklist`. Bu sınır kalan en güçlü teknik korumadır: **tek istekte tüm müşteri tabanının dışa aktarımı garsona da kasiyere de mümkün değildir.**

**Kabul edilen risk (bilinçli, ürün sahibi kararı).** Bu bir bilgi eksikliği değildir: mimar dar erişim (maskeli telefon, min. 4 karakter sorgu, maks. 10 sonuç, liste gezinme yok) önerdi; ürün sahibine **iki kez** soruldu ve **iki kez tam erişim** teyit edildi (ADR-039 S1, birebir alıntı ADR'de). Somut risk senaryoları: (a) personel cihazının kaybı/çalınması — oturum açıkken tüm taban erişilebilir; (b) personel ayrılışı — hesap devre dışı bırakılana kadar erişim sürer; (c) müşteri listesinin rakip işletmeye sızması (ekran görüntüsüyle dahi); (d) ele geçirilmiş tek oturumun tabanı sayfa sayfa toplaması.

**Uygulanan teknik tedbirler.**
- `admin`-only toplu veri sınırı (yukarıda) — tek istekte tam dışa aktarım yok.
- **Rate limit, müşteri rehberi uçlarının TAMAMINDA** (60/dk, rol-bağımsız aynı tavan — ADR-039 K4): `GET /search`, `GET /` (liste), `GET /ids`, `GET /:id` (detay), `GET /:id/orders` (geçmiş). Beşi **tek bütçeyi paylaşır**; biri açık kalsaydı zincir kırılırdı (betik id'leri bir uçtan toplar, PII'yi ötekinden çeker). 429'lar denetim izinde anomali olarak görünür. *Ödünleşim: sayaç IP başınadır, restoranda tüm cihazlar tek NAT arkasındadır → bütçe işletme genelinde paylaşılır.*
- **Denetim izi (KVKK m.12 hesap verebilirlik):** müşteri kaydı oluşturma/güncelleme/silme (`customer.created/updated/deleted`), kara liste, toplu silme, sipariş geçmişi GÖRÜNTÜLEME (`customer.history_viewed`) ve **iletişim bilgisi mutasyonları** — `customer.phone_added`, `customer.phone_removed`, `customer.address_added`, `customer.address_updated`, `customer.address_removed` (ADR-039 ile eklendi; öncesinde telefon/adres ekleme-silme **hiç denetlenmiyordu**). Denetim payload'ları PII taşımaz: yalnız UUID, boolean, sayım ve değişen ALAN ADLARI; numaranın/adresin kendisi `DENY_LIST` ile yapısal olarak bloklanır.
- Tenant izolasyonu · JWT süresi + rol iptali (ADR-002).
- **Müşteri arama terimleri log'lanmaz** (arama terimi de kişisel veridir — ADR-039 K8).

**Gerekli İDARİ tedbirler (teknik değil; riskin tek gerçek azaltıcıları — ADR-039 DoD 29a):**
1. Mobil uygulama kurulu her cihazda **ekran kilidi zorunlu**.
2. Personelden **gizlilik taahhüdü** alınması (müşteri verisini dışarı çıkarmama).
3. **Ayrılışta hesabın DERHAL devre dışı bırakılması** (aynı gün).

---

## 9. Teknik & İdari Tedbirler (KVKK m.12)

| Tedbir | Durum | Kaynak |
|---|---|---|
| TLS/HTTPS (dış trafik) | ✅ Let's Encrypt, HTTP→HTTPS zorunlu redirect | `docs/ops/deploy.md:14` |
| Parola hash | ✅ bcrypt cost=12 | `apps/api/src/auth/password.ts` |
| Kimlik doğrulama | ✅ JWT (access + refresh); refresh token DB'de SHA-256 hash | `packages/db/src/repositories/refresh-tokens.ts:12-13` |
| Print-agent kimlik | ✅ API key bcrypt hash; düz anahtar tek sefer gösterilir | `packages/db/migrations/037_create_agents_table.sql:25` |
| Ağ güvenlik duvarı | ✅ UFW: yalnız 22/80/443 | `docs/ops/deploy.md` (Prod envanteri) |
| Brute-force koruma | ✅ fail2ban aktif; login rate-limiter (E2E_BYPASS prod'da SET EDİLMEZ) | `docs/ops/deploy.md`; ADR-031 Karar 3 |
| DB internet erişimi | ✅ PostgreSQL yalnız localhost dinler | `docs/ops/deploy.md` |
| İşletim sistemi güncelleme | ✅ unattended-upgrades kurulu | `docs/ops/deploy.md` |
| Log redaction (uygulama) | ⚠️ Kısmi — `req.body.phone/email/password/tckn/pan/iban` redakte; ham Caller ID zaten hiç loglanmaz | `apps/api/src/logger.ts:29-60` |
| Denetim log PII engeli | ✅ deny-list (write-time sanitize, EN/TR/PCI anahtarlar) + event-bazlı whitelist; DB CHECK constraint backup | `packages/shared-domain/src/audit/deny-list.ts:2-14`; DB CHECK `packages/db/migrations/000_init.sql:367-378` |
| Özel nitelikli veri (m.6) girme yasağı | ⚠️ İdari tedbir — operatöre serbest-metin alanlarına (not/kara-liste gerekçe) sağlık/etnik/dini bilgi girmeme talimatı | §3 negatif teyit |
| Yedek şifreleme | ⚠️ age-encryption tasarlandı; §9 6-ayak checklist (P5-3) tamamlanmalı; age private key kasa go/no-go ön-koşulu | ADR-023; `docs/ops/backup-strategy.md §9`; ADR-031 Karar 7 |
| Çok-kiracılı izolasyon | ✅ **İki katman:** (1) uygulama — her sorgu `tenant_id` filtreli, auth middleware tenant eşleşmesi doğrular; (2) **veritabanı — müşteri PII tablolarında Row-Level Security** (`customers`, `customer_phones`, `customer_addresses` ENABLE+FORCE, fail-closed: tenant context yoksa sıfır satır). Uygulama rolü `app_tenant` NOBYPASSRLS → policy'yi atlayamaz. | ADR-041 F4c; `packages/db/migrations/060_rls_customer_pii.sql`; `packages/db/src/withTenant.ts` |
| Veri işleyen sözleşmesi (m.12/3) | ⚠️ Hetzner AVV/DPA durumu belgelenmemiş | §2 (m.12/3 notu); §11 #12 |
| Kolon-düzeyi şifreleme (PII) | ⚠️ YOK — telefon/adres düz metin; TDE etkin değil | `packages/db/migrations/000_init.sql:238` |
| IP/User-Agent anonimleştirme (yazım anında) | 🔴 YOK — refresh_tokens ve audit.actor'da düz metin (v5.1). ⚠️ `refresh_tokens`'ta **37 gün sonra NULL'lanır** (S136, §5) — audit.actor'da 2 yıl düz metin kalır | `packages/db/src/generated.ts:372` |

---

## 10. v3 → v5 Müşteri Taşıma Özel Değerlendirmesi

**Script:** `apps/api/scripts/import-v3-customers.ts` (idempotent, dedup, normalizePhoneTr; ADR-041 F4c'den sonra tüm import tek bir `withTenant` tenant context'i içinde koşar — RLS altında zorunlu). Kaynak SADECE v3 Müşteriler.xlsx; **Adisyo verisi KULLANILMAZ** (ADR-031 Karar 5, `.claude/memory/decisions.md:10897-10908`).

**Taşınan alanlar (yalnız):**
| v3 Excel kolonu | v5 hedef | Kaynak satır |
|---|---|---|
| No | `customers.legacy_v3_no` | `apps/api/scripts/import-v3-customers.ts:133-166` |
| Ad Soyad | `customers.full_name` | `apps/api/scripts/import-v3-customers.ts:379-390` |
| Telefon | `customer_phones.raw_phone` + `normalized_phone` + `is_mobile` | `apps/api/scripts/import-v3-customers.ts:105-121, 397-418` |
| Mahalle | `customer_addresses.district` | `apps/api/scripts/import-v3-customers.ts:419-434` |
| Adres | `customer_addresses.address_line` (title='Ev', is_default=true) | `apps/api/scripts/import-v3-customers.ts:362-370` |
| Toplam Sipariş Sayısı | `customers.total_orders` (denormalize sayaç) | parse `apps/api/scripts/import-v3-customers.ts:187-191` · write `:389` |

**Taşınmaz (ADR-031 Karar 5):** kara liste (script okumaz), menü (elle girilir), geçmiş sipariş/ödeme/raporlar, veresiye/bakiye (ADR-016 §11.1 v5.1), Adisyo-dönemi müşterileri (Adisyo export kullanılmaz — Adisyo döneminde eklenen müşteriler v5'e alınmaz).

**Dedup / idempotency:** `UNIQUE(tenant_id, legacy_v3_no)` (`packages/db/migrations/027_caller_id_and_customers.sql:32-34`) + ON CONFLICT DO NOTHING. Re-run'da mevcut legacy_v3_no atlanır (`customersSkippedAlreadyExists`). NULL legacy_v3_no satırları "yeni" sayılır → her koşuda duplike (tasarım gereği, `apps/api/scripts/import-v3-customers.ts:329-343`). **Dry-run DB durumunu kontrol etmez** → prod raporu dry-run'dan farklı olur.

**Kara liste:** Import script `is_blacklisted` kolonuna **HİÇ dokunmaz** — insertCustomer yalnız id/tenant_id/full_name/legacy_v3_no/total_orders yazar (`apps/api/scripts/import-v3-customers.ts:384-390`); false değeri migration DB DEFAULT'undan gelir (`027_caller_id_and_customers.sql:21`). Canlıda **ELLE** işaretlenir (birkaç kayıt beklenir, operasyonel olarak uygulanabilir; ADR-016 Amendment 1: kod tespiti "kara liste kolonu YOK").

**Telefon veri-kaybı — DENETLENDİ (Session 82):** v3 telefonları `customer_phones` 1-to-many'de (bir müşteride birden çok numara mümkün). Kullanıcının sağladığı aktif export'ta (1475 müşteri) TEK 'Telefon' kolonu var → v3'ün 2. numaraları **export anında** düşürülmüş (import'un değil). v3'te `Müşteri Telefonu 2` içeren AYRI export route'u var (`D:\dev\restoran-pos-v3\server\routes\customers.js:447-501`) ama farklı format → dönüşüm gerektirir, MVP-dışı. Ek: 87 müşteri aynı telefonu paylaşıyor → `UNIQUE(normalized_phone)` ile 2.si skip. **Karar: pilot için tek-telefon KABUL.** Detay: `docs/v3-reference/customer-data-and-export.md`.

**Veri doğruluğu & güncelliği (m.4/2-d) + minimizasyon (m.4/2-ç):** v3 defterinin güncelliği bilinmiyorsa (eski/ölü kayıtlar, taşınmış/değişmiş numaralar), import edilen kayıtların ilk temas/sipariş anında doğrulanması operasyonel not olarak benimsenir (m.4/2-d doğruluk ve güncellik ilkesi). Taşınan alan seti (ad/telefon/adres/legacy_no/sipariş sayacı) operasyon için gerekli olanla sınırlıdır (m.4/2-ç veri minimizasyonu) — geçmiş sipariş/ödeme/bakiye taşınmaz.

**Aydınlatma / açık rıza durumu:** Import script **hiçbir** aydınlatma/açık rıza/consent-audit mantığı içermez. Import müşteriye yönelik veri toplama değil, iç operasyonel taşımadır; aydınlatma AYRI yürütülür (ilgili kişilere önceden bildirim — §7). Açık rıza UI'ı ve VERBIS v5.1'e ertelendi (§12). Not: import script şu an `audit_logs`'a "toplu müşteri import" event'i YAZMAZ — go-live öncesi manuel audit event eklenmesi bir DoD maddesidir (bkz §11).

**Aydınlatma metnindeki gerekli ifadeler:** verinin Almanya'da (yurt dışı) işlendiği (§6), saklama süresi (§5), veri sorumlusu iletişimi (§2), m.11 hakları — tam unsur seti §7'de.

---

## 11. GO / NO-GO Checklist

Import'u fiilen gate'leyen maddeler:

| # | Madde | Durum | Sorumlu | Not |
|---|---|---|---|---|
| 1 | Bu envanter dokümanı yazılı + onaylı | ⚠️ Taslak | İşletme sahibi | ADR-031 Karar 11 ön-koşulu. |
| 2 | m.9 yurt dışı (Almanya) aktarım hukuki teyidi + aydınlatma metninde belirtim | 🟡 PAKET HAZIR → avukat onayı/dayanak tesisi bekliyor | İşletme sahibi (hukuki) | §6. **S86 güncel teyit + kritik açık nokta:** Almanya için yeterlilik kararı YOK → uygun güvence şart; **Hetzner Türk Standart Sözleşmesi'ni imzalamayabilir** (ceza yalnız veri sorumlusuna → fallback: taahhütname+Kurul izni). `aydinlatma-metni-taslak.md` (Bölüm A.5, C, E#2, F). Kapanış = dayanak tesisi + 5 iş günü Kurul bildirimi. |
| 3 | İlgili kişilere aydınlatma (ön-bildirim) planı — m.10 unsurları | 🟡 PAKET HAZIR → avukat onayı/yayın bekliyor | İşletme sahibi | §7, §10. **S86: [ALANLAR] dolduruldu** (İlhan Avcı / Dilan Pide / Mürefte Mah., Şarköy-Tekirdağ / 0539 840 08 56). Müşteri+personel metni + sunum: `aydinlatma-metni-taslak.md` (Bölüm A, B, D). Kapanış = onay + yayın. |
| 4 | backup-strategy.md §9 — 6 sunucu ayağı YEŞİL + age key kasada | 🔴 EKSİK | Geliştirici | ADR-031 Karar 7; key kaybı = tüm yedek kaybı. |
| 5 | Prod TENANT_ID = bootstrap tenant UUID (env eşleşir) | ✅ OK | Geliştirici | Session 81 bootstrap: DİLAN PİDE, api.env'de. |
| 6 | v3 DB phone_2/phone_3 kardinalite denetimi (veri-kaybı riski) | ✅ DENETLENDİ (S82) | Geliştirici | v3 telefon 1-to-many; gerçek export TEK 'Telefon' (2. numaralar export'ta yok) + 87 mükerrer→skip. Kabul (pilot); alt-export ayrı iş. `docs/v3-reference/customer-data-and-export.md`. |
| 7 | Dev/staging'de dry-run + satır sayısı Excel ile eşleşir | ✅ OK (S82) | Geliştirici | Gerçek dosyada dry-run temiz: 1475→1469 geçerli, 1094 telefon, 126 adres. Başlıklar birebir uyar. |
| 8 | Import için audit event kaydı eklendi (toplu import) | ✅ OK | Geliştirici | #263: `customer_import.completed` (counts-only), müşteri INSERT'leriyle aynı transaction. |
| 9 | Deploy smoke geçti (web/mobil/yazıcı/KDS/Caller ID popup) | ✅ OK | Geliştirici | ADR-031 Karar 10; login canlı doğrulandı. |
| 10 | TLS + UFW + fail2ban + PG localhost aktif | ✅ OK | Geliştirici | §9 doğrulandı. |
| 11 | Log redaction aktif + ham Caller ID loglanmıyor doğrulandı | ✅ OK | Geliştirici | `apps/api/src/logger.ts:29-60`; `apps/api/src/routes/caller-id/index.ts:277-286`. |
| 12 | Hetzner AVV/DPA (m.12/3 veri işleyen sözleşmesi) durumu belgelendi | 🔴 EKSİK | İşletme sahibi | §2 — import-blocker değil ama belgelenmeli. **S86: Hetzner GDPR AVV/DPA sunar** (ToS'ta mı ayrı imza mı teyit edilmeli; m.9 güvencesiyle birlikte ele alınır). Aksiyon: `aydinlatma-metni-taslak.md` Bölüm E#3. |

**Karar:** Yukarıdaki 🔴 maddeler kapatılmadan import ÇALIŞTIRILMAZ (NO-GO). **Session 82 sonrası kalan kritik gate: #2 (m.9 hukuki), #3 (aydınlatma), #4 (yedek/P5-3)** — hepsi işletme sahibi/hukuki/P5-3. Teknik ayaklar TAMAM: export sağlandı + dry-run temiz (#6/#7), audit event eklendi (#8). #12 belge-gerekliliğidir, blocker seviyesinde değildir.

**Session 85 güncelleme:** #2/#3 için müşteri+personel **aydınlatma metni** ve **m.9 aktarım dayanağı analizi** TASLAĞI hazırlandı → `aydinlatma-metni-taslak.md`. Bu taslak maddeleri **başlatır**; kapanış = avukat onayı + m.9 dayanağının tesisi (ör. Standart Sözleşme + Kurul bildirimi) + metnin yayını. Kalan kritik gate: **#2/#3 (hukuki onay/tesis), #4 (yedek/P5-3)**.

**Session 86 güncelleme:** Taslak **execute-hazır** hâle getirildi — [ALANLAR] işletme bilgileriyle dolduruldu (İlhan Avcı / Dilan Pide) + m.9/VERBİS rejimi güncel kaynaklara karşı teyit edildi (`aydinlatma-metni-taslak.md` Bölüm C/F). **Kritik bulgu:** Almanya için yeterlilik kararı yok + **Hetzner Türk Standart Sözleşmesi'ni imzalamayabilir** (ceza yalnız veri sorumlusuna) → avukatın çözmesi gereken düğüm (fallback: taahhütname + Kurul izni). VERBİS: işletme **muaf** (<50 çalışan & <100M TL; muafiyet Kanun yükümlülüğünü kaldırmaz). #4 (yedek) S85'te ✅ kapandı. **Statü değişmedi (🟡): #2/#3 hâlâ avukat onayı + m.9 tesisi + yayın bekliyor** — paket hazırlığı bunları başlatır, kapatmaz.

---

## 12. Açık Riskler / Bilinçli Kabul Edilen v5.1 Boşlukları

Aşağıdakiler **KAPSAM DIŞIDIR** — v5.0'da inşa EDİLMEZ, v5.1 backlog'undadır (active-plan; ADR-016 kapsam kilidi; ADR-031 Karar 5). Bu belge kapsamında yeni özellik önerilmez; bunlar bilinçli kabul edilmiş boşluk olarak kayıt altındadır.

1. **anonymizeCustomer domain servisi — YOK.** KVKK unutulma hakkı için ad→'Anonim' + telefon/adres hard-delete + `anonymized_at` damgası deseni (ADR-003 §8.3) uygulanmamıştır. Geçici çözüm: manuel hard-delete (§5). `customers.anonymized_at` kolonu şemada yoktur (§3).
2. **VERBIS kaydı — YOK.** Türkiye Veri Sorumluları Sicili entegrasyonu/başvuru akışı uygulanmamıştır; hukuki şablon bekliyor.
3. **Aydınlatma metni (disclosure) yayını — YOK.** İlgili kişi bildirimi metni ve yayın mekanizması v5.0'da yoktur; manuel/dış süreç (unsurları §7).
4. **Açık rıza (rıza toplama) UI mekanizması — YOK.** Consent-recording tablosu ve toplama arayüzü yoktur. İkincil amaçlar (pazarlama/SMS, segmentasyon — ADR-016 v5.1) açık rıza gerektirir; v5.0'da bu amaçlar zaten işlenmez.
5. **IP adresi hashing — YOK.** `refresh_tokens.ip_address` ve `audit_logs.actor` düz metin IP tutar. v5.1. ⚠️ `refresh_tokens` **retention** kısmı S136'da KAPANDI (37 gün sonra üç PII kolonu NULL'lanır — silme değil **anonimleştirme**, `purgeRefreshTokens`, §5); açık kalan yalnız saklama BİÇİMİ (yazım anında maskeleme/hash), süresi değil.
6. **User-Agent hashing — YOK.** `audit_logs.actor` / `refresh_tokens.user_agent` düz metin UA tutar (v5.1).
7. **Kolon-düzeyi PII şifrelemesi / TDE — YOK.** Telefon/adres düz metin saklanır; disk düzeyi + backup age-encryption ile korunur.
8. **Veresiye / bakiye — YOK.** ADR-016 §11.1 v5.1; import bakiye alanlarını okumaz/yazmaz.
9. **Fiş üst/alt bilgisi serbest metin — kör nokta (ADR-045 K6.6, 2026-11-17).** `tenant_settings.receipt_header_lines` / `receipt_footer_lines` işletmenin **kendi** verisidir (adres, telefon, web adresi) — yeni bir **müşteri** verisi kategorisi doğmaz. Ama serbest metin olduğu için yönetici yanlışlıkla bir kişinin adını/telefonunu yazabilir; teknik engel yoktur (izin listesi karakter düzeyindedir, anlam düzeyinde değil). Tedbir: Fiş Ayarları ekranı müşteri bilgisi yazılmamasını **açıkça uyarır**; okuma ve yazma **yalnız admin**. ⚠️ Her değişiklik `tenant_settings.receipt_updated` audit olayına önceki/sonraki satırlarla yazılır → yanlış girilen metin, audit retention süresince orada da kalır. Şahıs işletmesinde işletmenin telefon/adresi de kişisel veridir: **hesap silme / veri yaşam döngüsü kalemi (ADR-046 K3) kendi tasarım ADR'sinde bu olayın `receipt_*_before/after` alanlarını da anonimleştirmeyi kapsamalıdır** (security-reviewer, PR-2a).

---

Final doküman şuraya yazıldı: `D:\restoran-pos-v5\docs\compliance\kvkk-data-inventory.md`