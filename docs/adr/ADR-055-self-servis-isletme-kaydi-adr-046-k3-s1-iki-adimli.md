## ADR-055: Self-servis işletme kaydı (ADR-046 K3-S1) — **iki adımlı kayıt** (başvuru → e-posta bağlantısı → işletme açılır), yazma yolu **iki `SECURITY DEFINER` fonksiyon + yalnız `EXECUTE` taşıyan ayrı `app_signup` rolü**, deneme satırı işletmeyle **aynı transaction'da**; işletme kodu **sistem üretir**; ilk yazıcı anahtarı kayıtta **verilmez**; kayıt **bayrakla kapalı** doğar, önce **davetli pilot**, kapı listesi tamamlanınca herkese

- **Durum**: Accepted (2026-12-01 — ürün sahibi S1-S8'i önerilen şıklarla kabul etti; **"ilk etap için; hepsi değişebilir — rakip incelemesine göre yeni kararlar alınabilir"**. Değişiklik amendment ile yapılır.) · **Amd 2 (2026-12-06):** PR-2 öncesi üç karar — devre kesici · bildirimde kaydolanın e-postası · `List-Unsubscribe` kabul + fark et (aşağıda). · **Amd (2026-12-03, ADR-057 S8 Accepted):** (a) bu ADR'nin migration'ı **`079`** (`078` ADR-057 PR-1'e gitti; S8 tabloları önce iner) · (b) K3.2 `signup_request_create` `outcome`'una **`consent_stale`** eklenir (gönderilen sürüm/özet güncel değil → K1.4'ün aynı-`202` kuralına **istisna**: kullanıcıya "sayfayı yenileyin" denir; bilgi kişiye değil metne dair, varlık sızdırmaz) · (c) `p_consents` = tam iki öğe `{kind, version, sha256}` (ADR-057 K6) · (d) K3.3 onay adımı = ADR-057 K6.3 (iki satır aynı transaction'da; kütükte sürüm yoksa RAISE → kayıt tamamlanamaz) · (e) K6.2 IP özeti `'ip:'` önekiyle, e-posta özeti ADR-056 tanımıyla (aynı pepper, `'email:'` öneki) · (f) K3.6 bekçi satırlarına S8 tabloları eklenmez (onlar ADR-057 PR-1'de).
- **Tarih**: 2026-12-01
- **İlişki**: **ADR-046 K3-S1** (bu ADR'nin kalemi) · **K10 S1 satırı** (rate limit + bot koruması olmadan internete açılmaz · deneme sıfırlama kötüye kullanımı · veri minimizasyonu) + K10 **sıra notu** (`OPS-9`/`OPS-2b` S1'den önce) · **K6** (sözleşme, KVKK metinleri, faturalandırma — kod dışı ön koşul) · K9-AS2 (her şube ayrı hesap) · **ADR-053** K5.2 (deneme aynı transaction'da) · K9.1 (deneme yazma kotası, canlı) · **K9.2 (veri kotası sayısı bu ADR'ye devredildi)** · K3.5/K4.8 (satır yok → açık + alarm) · **ADR-054** Kapsam dışı "S1'e bağlayıcı kısıt" + SF-i (fonksiyon şartları) + K2.3 f (bekçi) · ADR-042 (işletme kodu = `tenants.slug`; çözüm kapsam seçer, yetki vermez) · ADR-044 (yazıcı kayıt anahtarı `pk2_`, ops betiği) · ADR-052 (köprü anahtarı `cb1_`) · ADR-050 (sır rotasyonu envanteri) · ADR-002 §14 (rate limit; e-posta/IP log'a yazılmaz)
- **Bu ADR ne DEĞİL:** e-posta gönderim altyapısı ve doğrulama bağlantısının genel tasarımı (**S2**, kendi ADR'si — bu ADR yalnız S1'in ondan **asgari** ihtiyacını yazar, K4) · şifre sıfırlama (**S3**) · onay kaydının tablo/değiştirilemezlik tasarımı (**S8**) · 2FA (**S9**) · tahsilat (**S5**) · platform ekranı (**S6**) · tanıtım sitesi (ADR-046 K3: POS deposuna girmez) · mobil (garson) uygulamada kayıt (**yok** — kayıt yalnız web).

### Bağlam

**Neden şimdi.** PUSULA Katman 3'te abonelik (ADR-053) ve `tenants` yetki sıkılaştırması (ADR-054) indi; self-servis kaydın iki bağımlılığı (*"🔗 abonelik (yoksa bedava kayıt)"*, ADR-054 bağlayıcı kısıtı) kapandı. Bugün yeni işletme yalnız ürün sahibinin root SSH ile koştuğu `bootstrap-prod.ts` ile açılıyor. "Satılan ürün" hedefinde (ADR-046 K1) müşteri kendi kaydolur; ama tanımadığımız birinin internetten hesap açtığı ilk gün, sistemin **en geniş yeni saldırı yüzeyi** olur. Bu ADR hem akışı hem de o yüzeyi **açmadan önce** nelerin kapanması gerektiğini yazar.

**Koddan ölçülen bugünkü durum (2026-12-01):**

| # | Bulgu | Kaynak |
|---|---|---|
| (a) | Kodda tespit: bugün işletme açmak **tek transaction'da beş yazma**: `tenants` (ad + slug) · `tenant_settings` (yalnız `timezone`) · `tenant_subscriptions` (`createTrial` / `setComplimentary`, ADR-053 K6.4) · `users` (rol `admin`, `username` varsayılan `admin`, e-posta, bcrypt cost 12) · `agents` satırı + **legacy `pk_` API anahtarı** (`generateAgentApiKey`) | `apps/api/scripts/bootstrap-prod.ts:153-267` · `apps/api/src/routes/print-jobs.ts:1150-1154` |
| (b) | Kodda tespit: bootstrap **yalnız `migrator`** ile koşar (`MIGRATOR_DATABASE_URL` zorunlu, BYPASSRLS ön-uçuşu); `app_tenant` `tenants`'a yalnız SELECT (ADR-054, mig `074`) → kayıt ucu bugünkü uygulama havuzuyla işletme **açamaz** | `bootstrap-prod.ts:314-359` · `074_revoke_platform_table_writes.sql` |
| (c) | Kodda tespit: `createTrial` çağıranın transaction'ında `tenants` + `tenant_settings` okur, `tenant_subscriptions`'ı **`FOR UPDATE`** ile kilitler (UPDATE yetkisi ister), satır ekler ve `subscription.created` denetim kaydını yazar; `via` bugün yalnız `'ops_script' \| 'bootstrap'` | `apps/api/src/subscriptions/service.ts:40,168-201,257-279` |
| (d) | Kodda tespit: giriş = e-posta + şifre + isteğe bağlı **işletme kodu** (`tenantSlug`); slug biçimi `^[a-z0-9][a-z0-9-]{0,30}[a-z0-9]$` (DB CHECK ile aynı); bulunamayan slug "kullanıcı yok" ile **aynı 401** (işletme varlığı sızdırılmaz) | `apps/api/src/auth/tenantResolution.ts:30,100-129` · `068_tenants_slug_format.sql:63` · `packages/shared-types/src/auth.ts:26-28` |
| (e) | Kodda tespit: e-posta tekilliği **işletme başına** (`users (tenant_id, lower(email))`), küresel değil → aynı e-posta iki işletmede yasal (K9-AS2 şubeler) | `003_users_add_email.sql:11` |
| (f) | Kodda tespit: `users` tablosunda ad-soyad / telefon kolonu **yok** (`username`, `email`, `password_hash`); kullanıcı oluşturma şifre alt sınırı **10**, bootstrap'ınki **8** | `000_init.sql:147-157` · `packages/shared-types/src/user.ts:18,31` · `bootstrap-prod.ts:223` |
| (g) | Kodda tespit: 🔴 **e-posta gönderim altyapısı YOK** — `apps/*/package.json`'da posta kütüphanesi yok, `apps/api/src`'de `smtp`/`sendMail`/`nodemailer` 0 eşleşme (tek eşleşmeler Sentry `beforeSend`). CAPTCHA / bot koruması da **yok** | grep |
| (h) | Kodda tespit: rate limit'ler `express-rate-limit` **bellek deposu** (tek süreç, yeniden başlatmada sıfırlanır); `trust proxy = 1`; `/auth` taban kovası 60/dk/IP, giriş sıkı kovası IP+slug+e-posta 5/15 dk, hacim 30/15 dk/IP; anahtar uzunlukları kırpılır (S139 C-1) | `apps/api/src/routes/auth.ts:175-256` · `apps/api/src/app.ts:70,75` |
| (i) | Kodda tespit: küresel gövde sınırı **10 MB** ve rotalardan **önce** ayrıştırılır | `app.ts:75` |
| (j) | Kodda tespit: yazıcı kayıt anahtarı artık `agent_registration_keys` + `pk2_` (ADR-044), tek üretim yolu ops betiği `rotate-agent-key.ts --tenant-id`; UI'dan anahtar üretimi ADR-044 K8'de **bilerek kapsam dışı** (sır ekranda görünmesin). Bootstrap hâlâ legacy `pk_` üretiyor (a). *Doğrulanmamış:* betiğin **hiç anahtarı olmayan** bir işletmede ilk koşumu → PR-0 | `apps/api/scripts/rotate-agent-key.ts:2-31,349-352` · `print-jobs.ts:1157-1171` |
| (k) | Kodda tespit: `audit_logs` force-RLS, INSERT policy'si `tenant_id` NULL'a izin vermez → **işletme açılmadan önceki** olaylar (başvuru, ret) denetim izine yazılamaz, yalnız log'a | `063_rls_audit_logs.sql:114-152` |
| (l) | Kodda tespit: roller migration'da `NOLOGIN` doğar, giriş + parola ops'ta verilir (`cron_purger` emsali) | `000_init.sql:13-28` |
| (m) | Kodda tespit: son migration `075` → bu ADR'nin migration'ı **`076`** (implementer koddan yeniden sayar). ⚠️ 2026-12-01: `076` ADR-004 Amd15 PR-1'e (`076_print_jobs_alert_ack.sql`) gitti → bu ADR'nin migration'ı **ilk boş numara (`077`+)** | `packages/db/migrations/` |
| (n) | ~~*Doğrulanmamış:* canlı restoranın tablo başına satır sayıları (K9.2 için) ve web uygulamasında kimliksiz rota düzeni → **PR-0** salt-okuma~~ ✅ **PR-0 (2026-12-01):** satır sayıları ölçüldü → K7 tablosu · kimliksiz rotalar `apps/web/src/router.tsx` `routes` dizisinde `ProtectedRoute` DIŞINDA tek satır (`/login`, `/privacy` emsali) → `/kayit`, `/kayit/dogrula` aynı düzende · `rotate-agent-key.ts` hiç anahtarı olmayan işletmede **çalıştırılarak** denendi (yerel `pos_test`): `keysBefore 0 → affectedKeyCount 0, tek canlı pk2_ anahtar` → K10 ilk-anahtar yolu düzeltme istemez (PR-6'da ek iş yok) · sıradaki migration **076** | — |

### Kapsam kapısı (ADR-046 K4)

1. v3'te var mı? Hayır. 2. K3'te mi? Evet — **S1**, adıyla. 3. "Hedef değil"de mi? Hayır (çok şubeli yönetim değil: her şube ayrı kayıt, K9-AS2). 4. PUSULA sırası? Evet — bağımlılıkları (ADR-053, ADR-054) canlıda. → ✅ Kapsamda; **internete açılış** ayrıca K9 kapısına bağlı.

### K1 — Akış: iki adım, işletme **e-posta doğrulanınca** açılır

1. **Başvuru** — web `/kayit` sayfası (kimliksiz; mobilde yok) → `POST /signup`. Sunucu: rate limit (K5.1) → bot koruması (K5.2) → zod → tek kullanımlık e-posta alanı reddi (K5.3) → şifre bcrypt (cost 12, sunucuda) → `signup_request_create(...)` (K3) → **her durumda aynı yanıt** (`202`, "E-postanıza bir bağlantı gönderdik") → e-posta.
2. **Doğrulama** — e-postadaki tek kullanımlık bağlantı → `/kayit/dogrula` sayfası → `POST /signup/verify { token }` → `signup_complete(...)` (K3): işletme + ayarlar + yönetici + **deneme** + onay kaydı **tek transaction** → yanıt: işletme kodu + "Giriş yap" (giriş sayfası kod dolu açılır). Deneme **bu anda** başlar; kayıt günü 1. gün (ADR-053 S5).
3. **Neden iki adım (tek adımda işletme + "doğrulanmamış" bayrağı değil):** (i) botun ürettiği hiçbir şey işletme tablosuna, RLS'li verilere, denetim izine **girmez** — başvuru 24 saatte kendiliğinden silinir; (ii) deneme süresi gerçek bir kişinin e-postasına bağlanmadan **başlamaz** (K10 "deneme sıfırlama"); (iii) ADR-053'ün dört durumuna beşinci ("doğrulanmamış") eklenmez, kapı (`authenticate`) değişmez.
4. **E-posta varlığı sızdırılmaz:** "bu e-postayla daha önce deneme açılmış" (K6) ya da "tek kullanımlık alan adı" dışındaki bütün retler kullanıcıya **aynı** `202` ile döner; fark **e-postanın içeriğindedir** (ör. "Bu adresle daha önce deneme açılmış; ikinci şube için bize ulaşın"). Tek kullanımlık alan adı reddi açıkça söylenir (bir kişinin değil, bir hizmetin bilgisi).
5. Başvuru sırasında aynı e-postaya bekleyen başvuru varsa yenisi eskisini **geçersiz kılar** (tek geçerli bağlantı).

### K2 — Alanlar: **üç** alan + iki onay kutusu (veri minimizasyonu)

| Alan | Neden | Saklandığı yer |
|---|---|---|
| **İşletme adı** (1-80 karakter) | Fişin başlığı (`tenants.name`) | `tenants` |
| **E-posta** | Giriş kimliği + doğrulama + destek | `users.email` |
| **Şifre** (≥ 10 karakter — `user.ts:18` ile aynı; bootstrap'ın 8'i değil) | Giriş | yalnız bcrypt özeti |
| **Kullanım sözleşmesi** + **aydınlatma metni** onay kutuları (ayrı ayrı, önceden işaretsiz) | K6 / S8 | S8'in tablosu (metin sürümü + zaman + kullanıcı + IP — K10 S8) |

**Sorulmayanlar (bilinçli):** sahibin adı-soyadı, telefon, adres, vergi no (fatura bilgisi S5'te, ödeme anında) · saat dilimi (`Europe/Istanbul` varsayılan, ayarlardan değişir) · işletme kodu (K2.1). Kullanıcı adı `admin` (bootstrap emsali; giriş e-postayla).
1. **İşletme kodunu sistem üretir:** işletme adından Türkçe harfler sadeleştirilerek (ı→i, ş→s, ğ→g, ü→u, ö→o, ç→c) taban + `-` + **4 karakterlik rastgele ek** (ör. `lezzet-pide-k7m2`), toplam ≤ 32, `068` CHECK'ine uygun. Gerekçe: (i) kullanıcıya "bu kod alınmış" diyen bir uç **işletme varlığı sorgusu** açardı — ADR-042'nin girişte kapattığı sızıntı; (ii) `demo`, `admin`, `dilan-pide` benzeri adlar ek sayesinde **asla** tam eşleşmez, ayrılmış ad listesi gerekmez; (iii) çakışmada fonksiyon yeni ekle yeniden dener. Kod başarı ekranında ve hoş geldin e-postasında **büyük** gösterilir. Kod değiştirme ihtiyacı → ops (ADR-042 adım 0 emsali), self-servis değil.

### K3 — Yazma yolu: iki `SECURITY DEFINER` fonksiyon + yalnız `EXECUTE` taşıyan `app_signup` rolü (ADR-054 kısıtı)

**Seçenekler (ADR-054 "S1'e bağlayıcı kısıt" → `app_tenant`'a `tenants` yazma yetkisi geri verilemez):**

| | Yol | Karar |
|---|---|---|
| A | `SECURITY DEFINER` fonksiyonlar, `EXECUTE` **`app_tenant`'a** | Red: uygulamanın **herhangi** bir rotasındaki SQL enjeksiyonu rate limit / bot koruması / e-posta doğrulamasını **atlayarak** işletme açabilir; bekçi buna "kapsam dışı bir rol" diyemez |
| **B** | **`SECURITY DEFINER` fonksiyonlar, `EXECUTE` yalnız yeni `app_signup` rolüne**; o rolün **hiçbir tablo yetkisi yok**, ayrı küçük havuz (`max 2`) yalnız kayıt rotalarında | ✅ **Seçilen** — `cron_purger` + `lock_subscription()` emsali (ADR-053 K2) |
| C | `app_signup`'a `tenants`/`tenant_subscriptions` INSERT + RLS'li tablolara `withTenant` | Red: RLS'siz iki tabloya giriş yapabilen bir rol API sürecinde yaşar → keyfi slug'la işletme açabilir; çok adımlı atomiklik uygulama koduna kalır; fonksiyonun kendi doğrulaması (ADR-054 SF-i) olmaz |
| D | Başvuruyu kuyruğa yaz, işletmeyi `migrator` ile koşan ayrı bir işçi açsın | Red: `migrator` kimliği API sunucusunda sürekli koşan bir sürece girer (bugün yalnız insan-tetikli betikler); gecikme + ikinci süreç (ADR-010 §5) |

1. **Rol:** `app_signup` — migration'da `NOLOGIN NOBYPASSRLS` (bulgu l), prod'da ops `LOGIN PASSWORD` verir; env `SIGNUP_DATABASE_URL` → **ADR-050 sır envanterine** satır. Açılış kontrolü (M4 emsali): rol süper kullanıcı/BYPASSRLS ise süreç **çıkar**; `SIGNUP_ENABLED=0` iken havuz **hiç açılmaz**, env eksikliği hata değildir.
2. **`signup_request_create(p_email, p_password_hash, p_tenant_name, p_consents jsonb, p_email_hmac, p_ip_hmac, p_token_hash, p_invite_hash)` → `outcome` (enum metni)** — `signup_requests`'e satır yazar ya da ret nedenini döner (`email_trial_used`, `ip_quota`, `invite_invalid`, `ok`). Düz e-posta yalnız bekleyen satırda, 24 saat.
3. **`signup_complete(p_token_hash, p_trial_ends_at)` → `(tenant_id, slug)`** — tek transaction, `FOR UPDATE` ile başvuru satırını kilitler: süresi geçmemiş ve kullanılmamış olmalı → slug üretir (K2.1) → `tenants` → `tenant_settings` → `users` (admin) → `tenant_subscriptions` (`trial`) → onay kaydı (S8) → `signup_fingerprints` (K6) → denetim kayıtları `tenant.created` + `subscription.created` (`via: 'signup'`) → başvuru satırını **siler**. **Yalnız INSERT**; hiçbir mevcut `tenants`/`users`/abonelik satırını güncellemez (test: canlı işletme ve `demo` satırları önce/sonra birebir).
4. **ADR-053 K5.2 ile ilişki (bilinçli yorum):** K5.2'nin amacı **atomikliktir** — "işletme var ama abonelik satırı yok" anı olmasın. TS `createTrial` `FOR UPDATE` için `tenant_subscriptions` UPDATE yetkisi ister (bulgu c) → `app_signup`'a tablo yetkisi verilmez, deneme satırı fonksiyonun içinde yazılır. **Gün kuralı tek kaynakta kalır:** `p_trial_ends_at`'ı API, `shared-domain` `trialEndsAt(now, 'Europe/Istanbul')` ile hesaplar; fonksiyon yalnız aralığı denetler (`now() + 14 gün < x ≤ now() + 16 gün`, aksi hâlde RAISE). `SubscriptionVia`'ya `'signup'` eklenir. ADR-053 K5.2'ye ileri-referans notu (kardeş #3).
5. **ADR-054 SF-i şartları birebir:** sahibi `migrator` · `SET search_path = pg_catalog, public, pg_temp` (`pg_temp` **en sonda**) · `REVOKE EXECUTE … FROM PUBLIC` · `GRANT EXECUTE … TO app_signup` (başka kimseye yok) · bekçi `SECDEF_FUNCTIONS` beyaz listesine iki satır · **parametreleri fonksiyon kendisi doğrular** (e-posta biçimi ve ≤ 254, ad 1-80 ve kontrol karakteri yok, özetlerin uzunluk/biçimi, bcrypt öneki `$2`, onay JSON'unun şekli) — API'nin zod'una güvenmez.
6. **Yeni platform tabloları (RLS'siz, `-- rollback-compat: additive`, mig `076`):** `signup_requests` (bekleyen başvuru, 24 sa) · `signup_fingerprints` (K6) · `signup_invites` (K9.2, özet + son kullanma + kullanıldı). Üçünde de `app_tenant` ve `app_signup` için **hiçbir** tablo yetkisi (`REVOKE ALL`), `cron_purger` **SELECT + DELETE** (süresi dolanı silmek için, `ttl-cleanup` 03:30 içinde) → bekçi `RLS_FREE_TABLES`'a üç satır. Davet üretimi ops betiğiyle `migrator`.

### K4 — S2 (e-posta) sınırı: S1'in **asgari** ihtiyacı, sıralama

1. Bulgu g: gönderim altyapısı yok. S1'in doğrulama bağlantısı (K1.2) **S2 olmadan çalışamaz** → **S2'nin ADR'si (sağlayıcı, KVKK/yurt dışı aktarım, SPF/DKIM/DMARC, şablonlar, e-posta değişikliği) S1'in internete açılmasının ön koşuludur.** Kod sırası: S1 PR-1..2 bir `EmailSender` arayüzüne yazar (testte sahte gönderici); gerçek gönderici S2'den gelir; bayrak (K9) S2 inmeden açılamaz.
2. S1'in S2'den **asgari** beklediği: tek kullanımlık, **≥ 128 bit** rastgele bağlantı belirteci; DB'de yalnız SHA-256 özeti; ömür **24 saat**; kullanılınca/yenisi gelince geçersiz; bağlantı yalnız `https://<alan>/kayit/dogrula#<token>` (belirteç **parça** — `#` sonrası — Nginx erişim log'una ve `Referer`'a düşmez); yeniden gönderim başvuru başına en çok 3.
3. **S3 / S9 sınırı:** şifre sıfırlama (S3) kayıt için gerekmez ama **herkese açık** kipten önce gerekir (K9) — davetli pilotta ops sıfırlar. 2FA (S9) kendi ADR'sinin kararına göre K9'a eklenir (ADR-046 K10 önerisi: yönetici için zorunlu).

### K5 — Kötüye kullanım kontrolleri (ADR-046 K10 S1)

1. **Rate limit (bellek deposu, bulgu h deseni, anahtar uzunlukları kırpılır):** `POST /signup` IP başına **5 / saat** ve **20 / gün** · aynı normalize e-postaya **3 başvuru e-postası / 24 saat** (başkasının kutusunu bombalamaya karşı) · **küresel 30 başvuru / saat** (aşımda 429 + Sentry — e-posta itibarını ve DB'yi korur) · `POST /signup/verify` IP başına 20 / saat. Rotaya özel gövde sınırı **8 KB**: kayıt rotaları küresel `express.json`'dan **önce** bağlanır (bulgu i). Yeniden başlatmada sayaçların sıfırlanması kabul (tek süreç); kalıcı tekrar sinyali K6'dadır.
2. **Bot koruması — seçenekler:**

   | Seçenek | Artı | Eksi | Karar |
   |---|---|---|---|
   | Google reCAPTCHA / hCaptcha | Olgun | Ziyaretçi verisi ABD'ye (KVKK yurt dışı aktarım + çerez), aydınlatma metni genişler | Red |
   | Cloudflare Turnstile | Ücretsiz, görünmez | Yine üçüncü taraf + yurt dışı aktarım; K6 metnine girmeli | **Yükseltme yolu** (K5.6) |
   | **Kendi sunucumuzda iş-kanıtı (proof-of-work)** — sunucu HMAC imzalı bir bulmaca verir, tarayıcı ~1-2 sn hesaplar | Veri dışarı çıkmaz, ücretsiz, çerez yok | Kararlı bir saldırgan işlemciyle aşar; tek başına yetmez | ✅ **Seçilen** (herkese açık kip) — e-posta doğrulaması + rate limit + K6 ile birlikte |
   | Yalnız e-posta doğrulaması | Ek bileşen yok | Kayıt formu başkasına e-posta yağdırmak için kullanılır | Tek başına red |

   Ek olarak **gizli tuzak alanı** (insan görmez, bot doldurur) + **en kısa doldurma süresi** (3 sn): bedava, ikisi de sessizce `202`. Kütüphane mi kendi kodumuz mu (bakımı süren MIT lisanslı bir PoW kütüphanesi tercih; yoksa ~100 satır, `security-reviewer`) → PR-3. Davetli kipte bot korumasının yerini **tek kullanımlık davet kodu** (≥ 80 bit) tutar (K9).
3. **Tek kullanımlık e-posta alan adları:** açık kaynaklı liste **depoya gömülür** (`packages/shared-domain`, [[feedback_vendor_in_repo_binary]] — çalışırken dış istek yok), alan adı + alt alan adı eşleşmesi; liste güncellemesi sıradan PR. MX/DNS sorgusu **yok** (doğrulama bağlantısı teslim edilebilirliği zaten kanıtlar).
4. **E-posta normalizasyonu (tekrar tespiti için, giriş kimliği için değil):** küçük harf + `+etiket` atılır; Gmail'de noktalar atılır. Giriş için saklanan e-posta kullanıcının yazdığıdır (yalnız küçük harf).
5. **Log/PII:** e-posta ve IP log'a **yazılmaz** (ADR-002 §14.8); sayaçlar yalnız neden kodu taşır.
6. **Yükseltme tetiği:** herkese açık kipte bir günde **> 20** tamamlanmamış başvuru ya da doğrulanmış ama hiç giriş yapılmamış **> 5** işletme (K8 alarmı) → Turnstile'a geçiş (K6 metni güncellenerek) için bu ADR'ye amendment.

### K6 — Tekrar deneme tespiti: ne saklanır, ne kadar

1. **Sinyaller:** (i) **normalize e-posta** — **sert**: doğrulanmış bir e-postayla bir kez deneme açılır; ikinci başvuru `email_trial_used` (K1.4: kullanıcıya aynı `202`, e-postada "ikinci şube için bize ulaşın" — ürün sahibi ops'la açar, K9-AS2). (ii) **IP** — **yumuşak**: aynı IP'den 30 günde **3**'ten fazla tamamlanmış kayıt → `ip_quota` (paylaşımlı NAT/mobil operatör yüzünden asla tek başına kalıcı engel değil; e-postada "bize ulaşın"). (iii) Telefon sorulmuyor (K2), **cihaz parmak izi alınmaz** (kişisel veri, fayda/risk düşük).
2. **Saklanan:** `signup_fingerprints` — `HMAC-SHA256(pepper, normalize e-posta)` ve `HMAC-SHA256(pepper, IP)` + `created_at` + oluşan `tenant_id`. Düz e-posta/IP **saklanmaz**. `pepper` sunucu sırrı (`SIGNUP_HMAC_PEPPER`, ADR-050 envanterine); rotasyonda eski eşleşmeler kaybolur — kabul (yalnız tekrar-deneme sinyali zayıflar).
3. **Süre:** IP özeti **30 gün**, e-posta özeti **24 ay** (`audit_logs` ile aynı; `cron_purger` siler). ⚠️ Özetlenmiş e-posta yine **kişisel veridir** (takma adlandırılmış): saklama amacı ("deneme hakkının bir kez kullanılması") ve süresi **aydınlatma metnine** girer — K6 hukuk danışmanı teyit eder; *Doğrulanmamış:* 24 ayın hukuken uygunluğu.
4. İşletme S7 ile silinse de özet süresi dolana dek kalır (amaç tam olarak budur); işletme verisine bağ taşımaz.

### K7 — K9.2 veri kotası (ADR-053'ten devralınan sayı) — yalnız `trial`

1. **İlke:** deneme yapan gerçek bir restoran **servis ortasında durdurulmaz** (öncelik #3) → **sipariş akışı (sipariş, kalem, ödeme, baskı işi) asla kota ile reddedilmez**, yalnız alarm. Kötüye kullanımın asıl ucuz yolu "stok" verisidir (toplu müşteri içe aktarma, ürün, kullanıcı) → orada **sert** sınır.
2. **Formül:** sert sınır = canlı restoranın (`dilan-pide`) bugünkü toplamı × 3, alt taban ile; sipariş alarmı = canlı restoranın en yoğun 15 günü × 3. **Taslak sayılar** (*Doğrulanmamış: prod ölçümü PR-0'da; ölçümle değişir, ölçülmeden yayınlanmaz*):

   | Tablo | Deneme sınırı | Aşımda |
   |---|---|---|
   | Müşteri (`customers`) | ~~5.000~~ → **5.500** | 403 `TRIAL_QUOTA_EXCEEDED` (yalnız ekleme/içe aktarma) |
   | Ürün (`products`) | 1.000 | 403 aynı |
   | Kullanıcı (`users`) | 30 | 403 aynı |
   | Masa (`tables`) | ~~150~~ → **200** | 403 aynı |
   | Sipariş (15 gün) | ~~15.000~~ → **3.500** | **yalnız alarm** (Sentry) |

   > 📏 **PR-0 ölçümü (2026-12-01, prod salt-okuma, `dilan-pide`, veri 2026-07-04'ten beri):** müşteri **1.746** (×3 = 5.238 → **5.500**) · ürün **98** (×3 = 294 → alt taban **1.000**) · kullanıcı **6** (×3 = 18 → alt taban **30**) · masa **60** (×3 = **180** → **200**; taslaktaki 150 canlı restoranın 3 katının ALTINDAYDI) · kategori 10 · sipariş toplam 4.999, en yoğun 15 gün **1.075** (×3 = 3.225 → alarm **3.500**; taslaktaki 15.000 hiç çalmazdı), en yoğun gün 94. Sayılar artık ölçülmüş — "Doğrulanmamış" kalktı.

3. **Uygulama:** sert sınırlar tek yardımcıyla (`assertTrialQuota(trx, tenantId, kind)`, aynı transaction'da `count(*)`, yalnız `trial`) beş ekleme ucunda; uç listesi `TRIAL_QUOTA_ROUTES` eşitlik testiyle kilitli (ADR-053 `LOCKED_WRITE_ALLOWLIST` deseni — unutulan uç KIRMIZI). Sipariş alarmı ADR-053 süpürmesine **günlük tek sayım** olarak eklenir (ölçüm noktası K9.2'nin önerdiği yer). `active`/`complimentary` sınırsız. Ürün sahibi ops betiğiyle deneme hesabını `active` yapınca sınır kalkar.

### K8 — Gözlem ve denetim

1. **Denetim izi (işletmeye bağlı, `signup_complete` içinde):** `tenant.created` (yeni olay; payload `{ via: 'signup', mode: 'invite'|'open' }`) + `subscription.created` (`via: 'signup'`). Dört yer birlikte (zod enum · allow-list · sayım testleri · api + web) — [[feedback_shared_types_enum_ripples_to_both_apps]]. **Kişisel veri yok.**
2. **İşletme öncesi olaylar** (bulgu k: denetim izine yazılamaz) → `logger.info` sayaçları: `signup.requested`, `signup.rejected{reason}`, `signup.verified`, `signup.expired` — neden kodu dışında alan yok.
3. **Alarmlar (Sentry):** küresel saatlik sınır aşıldı · bir günde > 20 tamamlanmamış başvuru · doğrulanmış ama 48 saatte hiç giriş yapılmamış > 5 işletme (K5.6 tetiği) · sipariş kotası alarmı (K7) · `signup_complete` RAISE (beklenmedik). Günlük tek özet satırı: yeni işletme sayısı.
4. **Ürün sahibine bildirim:** her tamamlanan kayıtta ürün sahibine e-posta (işletme adı + kod **+ kaydolanın e-postası — Amd 2**; S2 altyapısıyla) — destek modeli (K6) "uzaktan, ürün sahibinden". S6 ekranı gelene kadar ops sorgusu runbook'ta.

### K9 — İnternete açma kapısı: bayrak **kapalı** doğar

`SIGNUP_ENABLED` (varsayılan `0`) + `SIGNUP_MODE = invite | open`. Bayrak kapalıyken `/signup*` **404** (uç var olduğunu bile söylemez), web sayfası "kayıt şu an kapalı" metni.

| # | Kapı | `invite` | `open` |
|---|---|---|---|
| 1 | ADR-053 tamam (PR-1..6) + K9.1 deneme yazma kotası canlıda | ✅ şart | ✅ şart |
| 2 | ADR-054 canlıda (bekçi yeşil, M6 temiz) | ✅ | ✅ |
| 3 | K7 sayıları **ölçümle** konmuş ve canlıda | ✅ | ✅ |
| 4 | S2 (e-posta) ADR'si Accepted + gönderim canlıda (SPF/DKIM/DMARC) | ✅ | ✅ |
| 5 | **K6 (ADR-046):** sözleşme + aydınlatma metni (hesap sahibi verisi, özetler K6.3, yurt dışı aktarım) hukukçu onaylı ve sürümlü; S8 onay kaydı canlıda | ✅ | ✅ |
| 6 | K6 faturalandırma (mali müşavir) — 15 gün sonra ilk ödeme gelir | ✅ | ✅ |
| 7 | K5.1 rate limit'ler + K5.3 liste + K6 tekrar tespiti canlıda | ✅ | ✅ |
| 8 | Bot koruması | davet kodu (K5.2) | **PoW** (K5.2) |
| 9 | S3 şifre sıfırlama | ops sıfırlar | ✅ şart |
| 10 | S9 2FA | S9 ADR'sine göre | S9 ADR'sine göre |
| 11 | `OPS-9` imzalama + `OPS-2b` oto-güncelleme (K10 sıra notu) | — (pilotta her kurulum uzaktan) | ✅ şart |
| 12 | Runbook: bayrak açma/kapama, ilk yazıcı anahtarı (K10), destek kanalı (K6) | ✅ | ✅ |
| 13 | Yerel tatbikat (PR-7) + `security-reviewer` kapı imzası | ✅ | ✅ |

Bayrağı açmak **[USER]** işidir (prod yazma — [[feedback_prod_write_needs_non_auto_mode]]); acil kapama tek env değişikliği + yeniden başlatma, veri kaybı yok.

### K10 — İlk yazıcı (ve Caller ID) anahtarı kayıtta **verilmez**

1. Kayıt `agents`/`agent_registration_keys` satırı **yazmaz**, `pk_`/`pk2_` anahtar **üretmez**. Gerekçe: (i) anahtar bir **sır**dır; web ekranında göstermek ADR-044 K8'in bilerek reddettiği şeydir; (ii) yazıcı ajanı zaten bir Windows hizmeti olarak **uzaktan destekle** kurulur (ADR-044, K6 destek modeli) — anahtar o oturumda ops betiğiyle (`rotate-agent-key.ts --tenant-id`, `pk2_`) üretilir ve ADR-044 sır taşıma reçetesiyle girilir; (iii) bootstrap'ın legacy `pk_` yolunu (bulgu a) yeni işletmelere **yaymamak**.
2. Yazıcısız deneme de çalışır (web + mobil + mutfak ekranı); başarı ekranı "Fiş yazıcısı kurulumu için bize ulaşın" der. Caller ID köprü anahtarı (`cb1_`, ADR-052) aynı yolla.
3. *Doğrulanmamış:* `rotate-agent-key.ts`'in hiç anahtarı olmayan işletmede ilk koşumu (bulgu j) → PR-0; çalışmıyorsa düzeltmesi PR-6.

### Amd 2 (2026-12-06) — PR-2 öncesi üç karar (ürün sahibi, S160)

Ürün sahibine sade dille soruldu; üçünde de önerilen şık seçildi. PR-2 (API uçları) bunlara göre yazılır.

1. **E-posta sağlayıcısı anahtarı geçersizse kayıt kendiliğinden kapanır (devre kesici).** Brevo bir gönderimde `401 provider_auth` dönerse gönderici süreç içinde "kullanılamaz" durumuna geçer → `isEmailSendingAvailable()` `false` döner → kayıt uçları bayrak kapalıymış gibi davranır (K9: `/signup*` 404, web "kayıt şu an kapalı") + Sentry alarmı (`level:50`, kişisel veri yok). Durum yalnız süreç belleğindedir: anahtar düzeltilip API yeniden başlatılınca kalkar (reçete `deploy.md` kayıt bölümüne, PR-6). Gerekçe: müşteri "e-posta gelmedi" diye yarıda kalmaz; bugünkü "art arda 3 failed" alarmı ilk kaydolanları korumuyordu (ADR-056 PR-2 notu).
2. **Ürün sahibine giden yeni kayıt bildirimine (`owner.newSignup`, K8.4) kaydolanın e-posta adresi eklenir** (işletme adı + kod + e-posta). Gerekçe: destek ürün sahibinden; aynı gün iletişim. Bedeli: kişisel veri ürün sahibinin posta kutusunda kalır → `docs/compliance/kvkk-data-inventory.md`'ye satır (PR-2) ve **aydınlatma metnine "destek ve kurulum için sizinle iletişime geçilir" ifadesi** — avukat metinleri [USER] işine not. Log'a ve Sentry'ye e-posta **yazılmaz** (değişmez kural).
3. **Brevo'nun kendiliğinden eklediği `List-Unsubscribe` kabul edilir, ama engellenen adres fark edilir.** Bir alıcı "abonelikten çık"a basarsa Brevo adresi engeller ve sonraki postalar `dropped` olur (`deploy.md` §14 duman testi gözlemi). Asgari güvence: doğrulama bekleme ekranı ve "yeniden gönder" yanıtı, gönderim `dropped` ise kişiye "E-postanıza gönderemiyoruz, destekle iletişime geçin" der (iletişim `SUPPORT_EMAIL`); ürün sahibi engeli Brevo panelinden kaldırır. Engelin hangi sinyalle öğrenileceği (gönderim yanıtı mı, defterdeki durum mu) PR-2'de **ölçülerek** seçilir; ölçülemezse güvence "3. yeniden göndermeden sonra destek mesajı"na iner ve PR açıklamasına yazılır. Gerekçe: başlığın Brevo'da kapatılıp kapatılamadığı bilinmiyor; araştırma bu kararı bekletmesin.

### Alternatifler

- **A — Tek adımda işletme aç, e-postayı sonra doğrula.** Red: bot başvuruları işletme tablosunu, RLS'li verileri ve denetim izini kirletir; deneme gerçek kişiye bağlanmadan başlar (K10); ADR-053'e beşinci durum gerekir.
- **B — Kullanıcı işletme kodunu kendisi seçsin.** Red: "bu kod alınmış" yanıtı işletme varlığı sorgusu açar (ADR-042); taklit/ayrılmış ad listesi gerekir. Sistem üretimi + ek (K2.1).
- **C — Yazma yolu için A/C/D seçenekleri** (K3 tablosu). Red, gerekçeleri tabloda.
- **D — Üçüncü taraf CAPTCHA ile başla.** Red (şimdilik): KVKK yurt dışı aktarım ve aydınlatma metni yükü; tetikle yükseltme yolu açık (K5.6).
- **E — Tekrar denemede IP'yi sert engel yapmak.** Red: restoranlar ve mobil operatörler NAT paylaşır; meşru müşteri reddedilir. IP yumuşak, e-posta sert.
- **F — Telefon numarası zorunlu (SMS doğrulama).** Red: yeni üçüncü taraf + maliyet + ek kişisel veri; e-posta doğrulaması asgari ihtiyacı karşılar.
- **G — Kayıtta yazıcı anahtarını ekranda göster.** Red: K10.1.
- **H — Veri kotasında siparişi de sert sınırlamak.** Red: gerçek deneme restoranının servisini keser (öncelik #3); alarm yeter.

### Ürün sahibine sorular (Accepted için cevap şart)

> ✅ **Cevaplar (2026-12-01, ürün sahibi):** S1-S8 **önerilen şıklarla aynen** kabul — "bunları kabul ediyorum ama hepsi için de değişebilir; diğer rakipleri inceleyip yeni kararlar da alabiliriz, ilk etapta mantıklı". Rakip incelemesi (paralel kulvar) bir karara dokunursa o madde amendment'la değişir; o güne dek aşağıdaki öneriler bağlayıcıdır.

**S1 — Kayıt olurken müşteriden neleri isteyelim?** — **Öneri: yalnız işletme adı, e-posta ve şifre** (+ sözleşme ve gizlilik metnini okudum kutuları). Ad-soyad, telefon, adres sorulmaz; fatura bilgisi ödeme sırasında alınır. **Neden:** ne kadar az bilgi istersek o kadar çok kişi formu bitirir ve elimizde koruma yükümlülüğü olan kişisel bilgi o kadar azdır.

**S2 — 15 günlük deneme, müşteri e-postasındaki bağlantıya tıklamadan başlasın mı?** — **Öneri: hayır; bağlantıya tıklayınca hesap açılır ve deneme o gün başlar.** **Neden:** sahte ya da başkasının e-postasıyla açılan hesapları ve "her gün yeni hesap açıp bedava kullanma"yı en ucuz bu yol durdurur.

**S3 — Robot (otomatik program) kayıtlarına karşı nasıl korunalım?** — **Öneri: kendi sunucumuzda çalışan, müşterinin bilgisayarına bir-iki saniyelik görünmez bir hesap yaptıran koruma.** Google/Cloudflare gibi dış hizmet kullanılmaz. **Neden:** ziyaretçi bilgisi yurt dışındaki bir şirkete gitmez, gizlilik metnine ek madde ve ücret gerekmez; yetmezse ileride dış hizmete geçeriz.

**S4 — Kayıt herkese mi açılsın, yoksa önce davetle mi?** — **Öneri: önce davetli pilot** — sizin telefonla verdiğiniz tek kullanımlık bir davet koduyla ilk ~10 müşteri kaydolur; sorun çıkmazsa herkese açılır. **Neden:** ilk müşterilerde çıkacak sorunları siz tek tek görüp çözersiniz; herkese açmak için gereken birkaç iş (şifremi unuttum, yazıcı programının otomatik güncellenmesi) bu sürede tamamlanır.

**S5 — Aynı kişi ikinci kez deneme açmak isterse ne olsun?** — **Öneri: aynı e-postayla ikinci bedava deneme açılmaz;** kişiye "ikinci şubeniz içinse bize ulaşın" e-postası gider, siz elle açarsınız. Aynı internet bağlantısından ayda 3'ten fazla kayıt da "bize ulaşın"a düşer. **Neden:** gerçek ikinci şube kaybedilmez (sizinle konuşur), ama "15 günde bir yeni hesap" yolu kapanır.

**S6 — Personelin girişte yazdığı "işletme kodu"nu kim belirlesin?** — **Öneri: sistem, işletme adından üretsin** (ör. `lezzet-pide-k7m2`); kayıt bitince ekranda ve e-postada büyükçe gösterilsin. **Neden:** müşteriye "bu kod alınmış" demek başka işletmelerin varlığını ele verir; üretilen kod her zaman benzersizdir. Değiştirmek isteyen size yazar.

**S7 — Deneme hesabına bir büyüklük sınırı koyalım mı?** — **Öneri: evet, yalnız deneme süresinde;** taslak olarak 5.000 müşteri, 1.000 ürün, 30 kullanıcı, 150 masa (sizin restoranın bugünkü sayılarının yaklaşık 3 katı — kesin sayılar ölçülünce). **Sipariş almak asla durdurulmaz**, çok fazla sipariş olursa yalnız size uyarı gelir. **Neden:** gerçek bir restoran bu sınırlara denemede ulaşmaz; ulaşan biri büyük ihtimalle sistemi başka amaçla kullanıyordur. Ödeme yapan hesapta sınır yoktur.

**S8 — Yeni bir işletme kaydolunca size haber gelsin mi?** — **Öneri: evet, her kayıtta size kısa bir e-posta** (işletme adı ve kodu). **Neden:** destek sizden; yeni müşteriyi aynı gün arayıp yazıcı kurulumu için randevu vermek, denemeyi satışa çevirmenin en güçlü adımı.

### Uygulama PR'ları

| # | PR | İçerik | Kapılar |
|---|---|---|---|
| **0** | Ölçüm (prod salt-okuma + kod) | K7: `dilan-pide` tablo başına satır sayıları ve en yoğun 15 günün sipariş sayısı · `rotate-agent-key.ts` ilk-anahtar davranışı (yerel) · web kimliksiz rota düzeni · S2 ADR'sinin durumu · migration numarası | Ana context · prod yazma **YOK** |
| **1** | Şema + fonksiyonlar | Mig `076` (`additive`): `app_signup` rolü (NOLOGIN), üç tablo (K3.6), `signup_request_create` + `signup_complete` (K3.2-3.5), bekçi beyaz liste satırları (3 tablo + 2 fonksiyon + rol) · codegen · testler: `app_tenant` ve `app_signup` üç tabloda her komut → `42501`; `app_tenant` fonksiyon çağrısı → `42501`; `signup_complete` atomik (ortadaki adımda hata → hiçbir satır yok); canlı + `demo` satırları değişmedi; aralık dışı `p_trial_ends_at` → RAISE; süresi geçmiş/kullanılmış belirteç → ret; fonksiyonun kendi doğrulaması (zod'suz doğrudan çağrı) · **negatif kontrol:** PUBLIC EXECUTE'u bırak / `search_path`'i sil → bekçi KIRMIZI, mesaj okunur | **`db-migration-guard`** · **`security-reviewer`** · `qa-engineer` · api + web suite |
| **2** | API uçları | `POST /signup`, `POST /signup/verify`, ayrı havuz + açılış kontrolü, bayrak (404), 8 KB gövde, K5.1 limiter'ları, tuzak alan + süre, K5.3 gömülü liste, K5.4 normalizasyon, HMAC (K6), `EmailSender` arayüzü (sahte), aynı-yanıt testi (her ret dalı `202` + aynı gövde), K8 olaylar (dört yer) + sayaçlar, `SubscriptionVia 'signup'` | **`security-reviewer`** · `qa-engineer` |
| **3** | Bot koruması | K5.2 PoW (bulmaca ucu + doğrulama + web bileşeni), yalnız `open` kipte zorunlu; davet kodu doğrulaması | **`security-reviewer`** · `qa-engineer` |
| **4** | Veri kotası | K7: `assertTrialQuota` + `TRIAL_QUOTA_ROUTES` eşitlik testi + süpürmede günlük sipariş sayımı alarmı; sayılar PR-0'dan | `security-reviewer` · `qa-engineer` |
| **5** | Web sayfaları | `/kayit`, `/kayit/dogrula`, başarı ekranı (işletme kodu büyük, "Giriş yap"), kapalı-kayıt metni, giriş sayfasına kodu dolu yönlendirme, i18n (tr) · `docs/hci/exceptions.md` önce okunur | **`hci-reviewer`** · **`turkish-ux-reviewer`** · `qa-engineer` (Playwright) |
| **6** | Ops + runbook | `signup-invite.ts` (davet üret/iptal, `migrator`), `app_signup` LOGIN adımı, `SIGNUP_*` env'leri, ADR-050 sır envanteri (+2), K8.4 sorgusu, K10 ilk anahtar adımı, bayrak aç/kapa reçetesi · betik **çalıştırılarak** doğrulanır | `security-reviewer` · ana context |
| **7** | Tatbikat + kapı | Yerel (ayrı test DB'si): davetle başvuru → e-posta (sahte gönderici) → doğrula → giriş → 15. gün sonrası süpürme kilidi · K9 tablosunun `invite` sütunu tek tek işaretlenir · **[USER]** bayrağı açar | Ana context · `security-reviewer` imzası |

Sıra: **0 → 1 → 2 → (3, 4 paralel) → 5 → 6 → 7.** PR-1..6 bayrak kapalıyken yayınlanır ve prod'da davranış değiştirmez. **S2 ADR'si PR-2'den önce yazılır** (arayüz sözleşmesi), gerçek gönderici S2'nin PR'ıyla gelir.

**Uygulama notu — PR-1 (2026-12-04):** mig `079_create_signup_schema.sql` (`additive`). Rol `app_signup` `NOLOGIN NOBYPASSRLS` (077/078'in rol yokken atladığı `REVOKE ALL … FROM app_signup`'lar bu dosyada koşulsuz). Tablolar `signup_requests` (düz e-posta küçük harf ≤ 254, bcrypt biçim CHECK'i, ad 1-80 boş/kontrol karakteri yok, `consents` tam 2 öğe, `token_hash` UNIQUE, `expires_at = created_at + 24 saat` CHECK), `signup_fingerprints` (`tenant_id` FK'siz), `signup_invites` (`invite_hash` PK, `used_at`⇔`used_tenant_id`); üçünde de `app_tenant`/`app_signup`/`app_admin` HİÇ, `cron_purger` SELECT+DELETE. Fonksiyonlar `signup_request_create(text ×3, jsonb, text ×4) → text` ve `signup_complete(text, timestamptz) → TABLE(tenant_id, slug)`: SECURITY DEFINER, `search_path = pg_catalog, public, pg_temp`, PUBLIC EXECUTE geri alındı, yalnız `app_signup`; sahibi `migrator` (075 devir bloğu). Parametre ihlali `22023`; beklenen retler RAISE değil (`outcome` metni / 0 satır). Aynı `email_hmac`'in eş zamanlı başvuruları danışma kilidiyle (`pg_advisory_xact_lock`) sıraya girer (K1.5 yarışta da tek bekleyen satır). İşletme kodu SQL'de (Türkçe sadeleştirmeye `â î û` da eklendi; `translate` `lower`'dan önce — `İ` locale'de iki kod noktası olurdu); rastgele ek ayrı `signup_slug_suffix()` (SECURITY INVOKER, EXECUTE yalnız sahibinde) — çakışma döngüsü testte bu fonksiyon geri alınan işlemde sabitlenerek sınanır. Kütükte sürüm yoksa `23503` ile RAISE (ADR-057 K6.3, kullanıcı satırından sonra). `subscription.created` payload'ındaki `trial_ends_at` TS `toISOString()` biçiminde. `tenant.created` dört yerde (zod enum · allow-list `['via','mode']` · `tr.json` "İşletme açıldı" · etiket grubu ad alanından türediği için `labels.ts` değişmedi); `SubscriptionVia` + `'signup'`. Doğrulama bloğu (`ADR-055:` önekli RAISE): üç tablo yetki kümesi + RLS kapalı · `ip_hmac` dışında kolon UPDATE yok · iki fonksiyon `prosecdef` + `proconfig` birebir + EXECUTE yalnız `app_signup` + sahip RLS'i aşar · `app_signup` NOLOGIN/NOBYPASSRLS/NOSUPERUSER, rol üyeliği yok, **hiçbir** tabloda/sequence'te yetkisi yok.
- **Sapma 1 — `cron_purger` `UPDATE (ip_hmac)`:** K3.6 "`cron_purger` SELECT + DELETE" der; K6.3 ise IP özetini 30 günde, e-posta özetini 24 ayda bitirir — aynı satırda iki süre → IP kolonu NULL'lanmalı. Kolon düzeyinde yalnız `ip_hmac` UPDATE verildi (tablo düzeyi UPDATE yok). Bekçi bu yüzden yeni bir politika alanı aldı: `rlsFreeColumnGrants` (tablo düzeyi kümenin ÖTESİNDE izinli kolon yetkileri, rol başına **birebir** — eksik olan da ihlal); bekçi hangi kolon olduğunu göremez (`has_any_column_privilege`), kolonu migration'ın doğrulama bloğu sabitler.
- **Sapma 2 — temizlik görevi PR-2'ye:** süresi dolan başvuru/davet silme, 30 gün IP NULL'lama ve 24 ay e-posta özeti silme işi (`ttl-cleanup`) bu PR'da yok; tablolar boş ve kayıt uçları kapalıyken çalışacak iş yok. KVKK envanterinde "⏳ Planlı".
- Bekçi: `CATALOG_GUARD_ROLES` + `restrictedRoles` + `app_signup`, `rlsFreeTables` + 3 tablo, `securityDefinerFunctions` + 2 imza (`oidvectortypes` biçimi: `timestamp with time zone`). ADR-057 PR-1 notundaki ertelenen (c) kapandı.
- **İnceleme sonrası (db-migration-guard + security-reviewer APPROVE, qa-engineer):**
  - **Prod ölçümü (2026-12-04, ana context, salt okuma):** `migrator` `rolcreaterole = t`, `rolsuper = f`, `rolbypassrls = t`; `app_signup` prod'da **yok**. → `CREATE ROLE` artık `IF NOT EXISTS (SELECT 1 FROM pg_roles …)` ile korunuyor (`duplicate_object` dalı yalnız eş zamanlı iki migrate yarışı için kaldı).
  - **Bilinen sınır — `rlsFreeColumnGrants` kolonu göremez:** katalog görüntüsü yalnız `has_any_column_privilege` taşır; bekçi "`cron_purger` signup_fingerprints'te bir kolonda UPDATE" der, hangi kolon olduğunu bilmez. Kolonu (`ip_hmac`) yalnız 079'un doğrulama bloğu **bir kez** (migration anında) sabitler; sonradan elle `GRANT UPDATE (email_hmac)` verilirse M6 bunu yakalamaz. Bekçiye kolon düzeyi görüntü eklemek ayrı iş (yeniden tasarım yapılmadı).
  - `deploy.md` §11.3: 079'u aşan kod geri alması eski bekçide `table-without-rls` + `security-definer-not-allowlisted` alarmı üretir — kesinti yok.
  - **S1 (M1):** işletme adında görünmez/yön değiştiren Unicode reddi (U+00AD, U+061C, U+200B–200F, U+202A–202E, U+2060–2064, U+2066–2069, U+FEFF; tablo CHECK + fonksiyon) · e-posta yalnız yazdırılabilir ASCII (`^[!-~]+$`). **S2 (L1):** bcrypt maliyeti 10–14 (`^\$2[aby]\$1[0-4]\$`; uygulamanın 12'si geçer).
  - **PR-2 için SERT koşullar (security-reviewer S3):** (1) `app_signup` havuzu yalnız kayıt router'ında, ham SQL yok (yalnız iki fonksiyon çağrısı), belirteci sunucu üretir; (2) her dalda aynı `202` + e-posta **eşzamansız** gönderilir, zamanlama testiyle (dallar arası süre farkı varlık sızdırmasın); (3) temizlik görevi (süresi dolan başvuru/davet silme, 30 gün IP NULL'lama, 24 ay e-posta özeti) canlıda çalışmadan `app_signup`'a **LOGIN verilmez**.
  - QA ekleri: başka e-postanın bekleyen başvurusu K1.5 ve tamamlanma DELETE'lerinden sağ çıkar · reddedilen başvuru aynı e-postanın önceki bekleyen satırını silmez · başvurudan sonra emekliye ayrılan sürümle kayıt tamamlanır (K6.3 "kütükte var") · süresi geçmiş/silinmiş davet → 0 satır, davet değişmez · atomiklik iki biçimde (autocommit + REPEATABLE READ'de ilk onay satırından sonra hata; davet işareti de geri alınır) · denetim `trial_ends_at` = saklanan değerin ISO'su · işletme kodu: İ/I/Ö/Ü harf çevirisi, 27. karakter ayraçsa `--` yok (kırpmadan sonra ikinci `btrim` ilk sürümde de vardı; şimdi testle kilitli), 5 denemenin tam 5 çağrı olduğu sayaçla · deneme sınırı `14 gün + 1 sn` kabul · bozuk belirteç özeti → `22023` · doğrulama bloğu negatifleri: `app_signup` LOGIN / BYPASSRLS, tabloda RLS açık.

### Sonuçlar

- (+) ADR-046 K10 S1 ön koşulları adı konmuş kapılara bağlandı; kayıt **bayrakla kapalı** doğar, açılış kapı listesine (K9) bağlıdır.
- (+) ADR-054 korunur: uygulama rolü hâlâ işletme açamaz; kayıt yolu yalnız iki fonksiyonun izin verdiği **tek** işlemi yapabilir, var olan hiçbir işletmeye dokunamaz.
- (+) Bot başvuruları işletme verisine hiç girmez; deneme gerçek bir e-postaya bağlanır; e-posta varlığı ve işletme varlığı sızdırılmaz.
- (+) Kişisel veri asgari: üç alan; tekrar tespiti yalnız özetlerle, süreli.
- (−) S1, S2'ye (e-posta) sıkı bağımlı: S2 inmeden kimse kaydolamaz.
- (−) Yeni bir DB rolü, bir sır, bir pepper, üç tablo, iki `SECURITY DEFINER` fonksiyon; deneme satırını yazan ikinci bir kod yolu (SQL) — gün kuralı TS'te tek kaynak, aralık denetimiyle bağlı.
- (−) Bellek içi rate limit yeniden başlatmada sıfırlanır; ısrarcı bir saldırgan gece yayınından sonra yeni pencere kazanır (K6 kalıcı sinyali ve küresel tavan sınırlar).
- (−) Yazıcı kurulumu insan işi olarak kalır (her yeni müşteri bir uzaktan oturum); ölçek büyürse ayrı ADR.

### Kardeş artefakt checklist (Accepted olunca)

| # | Dosya | Ne değişecek |
|---|---|---|
| 1 | `docs/roadmap-v51-coklu-sube.md` | Katman 3 "Self-servis kayıt" satırı → ADR-055; "Giriş/kayıt gövdesi" satırına S2'nin S1 kapısı olduğu |
| 2 | Bu dosya → ADR-054 Kapsam dışı | İleri-referans: S1 yolu ADR-055 K3 (B seçeneği) |
| 3 | Bu dosya → ADR-053 K5.2 + K9.2 | İleri-referans: atomiklik K3.3-3.4 ile, veri kotası sayısı K7 ile |
| 4 | `docs/ops/deploy.md` | Kayıt bölümü (K9 bayrağı, `app_signup`, davet betiği, ilk yazıcı anahtarı, K8.4 sorgusu) |
| 5 | `docs/compliance/kvkk-data-inventory.md` | Hesap sahibi verisi (e-posta, IP onay kaydında), özetler ve süreleri (K6) |
| 6 | `docs/domain/glossary.md` + `.claude/memory/turkish-glossary.md` | "kayıt başvurusu", "davet kodu", "işletme kodu" |
| 7 | `.claude/memory/scratchpad.md` | S1-S8 açık soruları · S2 ADR'si ön koşul · PR-0 ölçümleri |
| 8 | `CLAUDE.md` | **Değişiklik yok** (stack + auth satırı aynı; kasten kayda geçirilir) |

<!-- ADR-055 PROPOSED (2026-12-01) — ADR-046 K3-S1 self-servis işletme kaydı. Ölçüm: bugün işletme açmak bootstrap-prod.ts'te tek tx'te tenants+tenant_settings(timezone)+tenant_subscriptions(createTrial)+users(admin, bcrypt 12)+agents(legacy pk_ anahtar), yalnız migrator; app_tenant tenants'a yalnız SELECT (ADR-054); createTrial FOR UPDATE ister, via yalnız ops_script|bootstrap; giriş e-posta+şifre+işletme kodu (slug, 068 CHECK), bulunamayan slug aynı 401; e-posta tekilliği işletme başına; users'ta ad/telefon yok, şifre min 10 (bootstrap 8); E-POSTA ALTYAPISI YOK, CAPTCHA YOK; rate limit bellek deposu, trust proxy 1, gövde 10MB rotalardan önce; yazıcı anahtarı pk2_ yalnız rotate-agent-key.ts (UI bilerek yok); audit_logs tenant_id NULL kabul etmez; roller NOLOGIN doğar; migration 076. K1 iki adım: başvuru (POST /signup, her retde aynı 202) → e-posta bağlantısı → POST /signup/verify işletme+ayar+admin+trial+onay tek tx, deneme doğrulamada başlar. K2 alanlar işletme adı+e-posta+şifre(≥10)+iki onay kutusu; ad/telefon/adres/vergi no yok; işletme kodu sistem üretir (ad + 4 karakter ek). K3 yazma yolu: signup_request_create + signup_complete SECURITY DEFINER (sahibi migrator, search_path pg_temp sonda, PUBLIC REVOKE, kendi doğrulaması), EXECUTE yalnız yeni app_signup rolü (tablo yetkisi yok, ayrı havuz, SIGNUP_DATABASE_URL); trial satırı fonksiyonda, p_trial_ends_at API'de shared-domain trialEndsAt ile, fonksiyon 14-16 gün aralığını denetler; yalnız INSERT; tablolar signup_requests (24 sa) / signup_fingerprints / signup_invites RLS'siz, app_tenant+app_signup yetkisiz, cron_purger SELECT+DELETE, bekçi satırları. K4 S2 (e-posta) S1 açılışının ön koşulu; asgari: ≥128 bit belirteç, SHA-256 özet, 24 sa, # parçasında; S3 open kipte şart, S9 kendi ADR'sine göre. K5 rate limit IP 5/sa 20/gün, e-posta 3/24 sa, küresel 30/sa, verify 20/sa, 8KB gövde; bot koruması kendi sunucuda PoW (open), davet kodu (invite), tuzak alan + 3 sn; tek kullanımlık alan adı listesi depoda; e-posta/IP log'a yok; Turnstile yükseltme tetiği. K6 tekrar: e-posta sert (bir deneme), IP yumuşak (30 günde 3), HMAC-pepper özetleri, IP 30 gün, e-posta 24 ay (hukukçu teyidi). K7 veri kotası yalnız trial: müşteri 5000, ürün 1000, kullanıcı 30, masa 150 sert (403 TRIAL_QUOTA_EXCEEDED, TRIAL_QUOTA_ROUTES eşitlik testi), sipariş 15 günde 15000 yalnız alarm — taslak, PR-0 ölçümüyle (dilan-pide × 3). K8 tenant.created + subscription.created via signup, işletme öncesi olaylar log sayacı, alarmlar, ürün sahibine kayıt e-postası. K9 SIGNUP_ENABLED=0 varsayılan (404), SIGNUP_MODE invite|open, 13 satırlık kapı (ADR-053/054, K7, S2, K6 metinler+S8, faturalandırma, kötüye kullanım, bot/davet, S3 open'da, S9, OPS-9/2b open'da, runbook, tatbikat); bayrağı [USER] açar. K10 kayıtta yazıcı/köprü anahtarı YOK, uzaktan kurulumda rotate-agent-key.ts. Alternatifler A-H. Sorular S1 alanlar · S2 doğrulamadan önce deneme yok · S3 kendi PoW · S4 davetli pilot · S5 tekrar deneme · S6 kodu sistem üretir · S7 deneme sınırları · S8 kayıt bildirimi. PR-0..7. -->


