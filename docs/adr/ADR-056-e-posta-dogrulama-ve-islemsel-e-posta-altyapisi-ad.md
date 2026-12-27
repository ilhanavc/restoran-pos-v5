## ADR-056: E-posta doğrulama ve işlemsel e-posta altyapısı (ADR-046 K3-S2) — **yalnız işlemsel e-posta** (pazarlama yok), **AB'de veri tutan bir API sağlayıcısı** HTTPS üzerinden (SMTP ve SDK yok), gönderim **istekten ayrık bellek kuyruğu** + **PII'siz kalıcı teslim defteri**, belirteç **asla diske düz yazılmaz**, gönderen **alt alan adı** + SPF/DKIM/DMARC, izleme pikseli/bağlantı izleme **kapalı**

- **Durum**: **Accepted** (2026-12-02, ürün sahibi S1-S6 cevapladı — S4 öneriden SAPTI: yalnız ücretsiz; bkz. "Ürün sahibi kararları")
- **Tarih**: 2026-12-01
- **İlişki**: **ADR-046 K3-S2** (bu ADR'nin kalemi) · **K10 S3 satırı** (sıfırlama bu göndericiyi kullanır; "e-posta değişikliği de bu yolun parçası") · **K6** (aydınlatma metni, yurt dışı aktarım — hukukçu) · **ADR-055** (Accepted 2026-12-01; ⚠️ bu dalın `decisions.md`'sinde henüz yok, ana dalda gelecek) K1.2 doğrulama bağlantısı · K1.4 aynı `202` · **K4** (S2'nin S1 kapısı + asgari belirteç kuralları) · K5.1 alıcı başına 3/24 sa · K8.4 / S8 ürün sahibine kayıt bildirimi · S5 "bize ulaşın" e-postası · **K9 satır 4** (bu ADR Accepted + gönderim canlı olmadan kayıt açılmaz) · **ADR-053** "Kapsam dışı: e-posta ile deneme bitiyor bildirimi (S2)" + K4 süpürme + S2/S3 cevapları (`SUPPORT_EMAIL`) · **ADR-054** (RLS'siz yeni tablo = `REVOKE ALL` + en dar GRANT + bekçi satırı) · ADR-050 (sır envanteri §12.2) · ADR-040 / ADR-002 §14.8 (e-posta ve IP log'a yazılmaz) · ADR-049 / ADR-047 K5 (`rollback-compat`)
- **Bu ADR ne DEĞİL:** şifre sıfırlama akışı (**S3** — burada yalnız onun kullanacağı gönderici ve belirteç tabanı) · e-posta adresi değiştirme akışının kendisi (S3/hesap ayarları — sınır K9) · onay kaydı (S8) · tahsilat bildirimleri / fatura e-postası (S5, K6 mali müşavir) · pazarlama, bülten, kampanya e-postası (**hiç** — K1) · restoranın kendi müşterilerine (sipariş veren kişilere) e-posta (**yok**; veri işleyen rolümüzde böyle bir amaç tanımlı değil) · SMS / WhatsApp.

### Bağlam

**Neden şimdi.** ADR-055 kaydı iki adımlı yaptı: işletme ancak e-postadaki bağlantıya tıklanınca açılır. Bugün sistem **tek bir e-posta bile gönderemiyor**; S1'in internete açılması (ADR-055 K9 satır 4), S3 şifre sıfırlama ve ADR-053'ün ertelediği "deneme bitiyor" bildirimi bu altyapıyı bekliyor. E-posta ürünün **ilk dış veri işleyen entegrasyonu** (API sürecinden giden ilk HTTP çağrısı) ve hesap sahibinin e-posta adresini **yeni bir üçüncü tarafa** verir → kırmızı bayrak: yeni dış servis + KVKK + yeni sır.

**Koddan ölçülen bugünkü durum (2026-12-01):**

| # | Bulgu | Kaynak |
|---|---|---|
| (a) | Kodda tespit: **e-posta kütüphanesi/göndericisi YOK** — `apps/*/package.json` ve `packages/*/package.json`'da `nodemailer`/`postmark`/`@aws-sdk/client-ses`/`resend`/`brevo`/`mailjet`/`smtp` **0 eşleşme**; `apps/api/src`'de `sendMail`/`smtp`/`mailer`/`EmailSender` **0 eşleşme** (ADR-055 bulgu g ile tutarlı) | grep |
| (b) | Kodda tespit: API'de **giden HTTP çağrısı yok** — `apps/api/src` (test dışı) `fetch(`/`axios`/`undici` yalnız `logger.ts`'teki axios redaksiyon yolu (`err.config.*`); dışarı konuşan tek bileşen `@sentry/node` (`apps/api/package.json:22`). Node 22'nin yerleşik `fetch`'i yeni bağımlılık gerektirmez | grep · `apps/api/src/logger.ts:47-50` |
| (c) | Kodda tespit: log redaksiyonu **yol tabanlı**: `req.headers.*`, `req.body.<SENSITIVE_BODY_KEYS>` (`email`, `token`, `password` …), `err.config.data`, `err.response.data`. ⚠️ Uygulamanın kendi yazdığı `logger.info({ to })` gibi bir alanı **maskelemez**; serbest-metin e-posta regex'i (`EMAIL_RE`) yalnız `deepRedact`'te, yani **Sentry** yolunda çalışır, pino'da değil → gönderici log'a alıcı yazmamakla **kendisi** yükümlü (K6.4) | `apps/api/src/logger.ts:25-53` · `packages/shared-types/src/pii.ts:17-36,57-66,75-90` |
| (d) | Kodda tespit: sırlar `/etc/restoran-pos/api.env` (API'nin okuduğu) + `/root/pos-secrets.env` (kayıt, bugün **7 satır**); kural: sunucuda üret, ekrana/pano'ya yazma, iki dosya birlikte, yılda bir toplu rotasyon (Ocak ilk Pazartesi). Sağlayıcı API anahtarı **yeni bir platform sırrı** olur → §12.2'ye satır | `docs/ops/deploy.md:28,32-57,1279-1314` |
| (e) | Kodda tespit: `WEB_ORIGIN=https://restoranpos.org` env'de var → e-postadaki bağlantılar **bundan** kurulur, istekteki `Host` başlığından **asla** (sıfırlama bağlantısı zehirlenmesi) | `deploy.md:41` |
| (f) | Kodda tespit: `SUPPORT_EMAIL` / `SUPPORT_PHONE` sunucu ayarı zaten var (ADR-053 S3, kilit şeridi) → e-postaların **yanıt adresi** için yeniden kullanılır, yeni ayar gerekmez | `apps/api/src/routes/subscription.ts:23,38-39` |
| (g) | Kodda tespit: alan adı **Namecheap**'te, DNS "Namecheap BasicDNS", bugün yalnız A `@` + `www`; DNS erişimi **ürün sahibinde** (2FA). ⚠️ 2026-07-18 olayı: nameserver tipi "Custom DNS"e dönünce site park sayfasına düştü → yeni kayıtlar **yalnız Advanced DNS'e eklenir, nameserver ayarına dokunulmaz**. *Doğrulanmamış:* bugün MX/TXT (SPF/DMARC) kaydı olup olmadığı → PR-0 `dig` | `docs/ops/deploy.md:10,209,411,667` · `docs/compliance/kvkk-data-inventory.md:35` |
| (h) | Kodda tespit: UFW yalnız 22/80/443 (gelen); Sentry'nin çalışması giden 443'ün açık olduğunu gösterir. *Doğrulanmamış:* Hetzner'in yeni hesaplarda **giden 25 (ve 465)** portunu varsayılan kapattığı — repoda belge yok; bu ADR SMTP kullanmadığı için karar buna **bağlı değil** (K3) | `deploy.md:29` |
| (i) | Kodda tespit: denetim olayları kapalı allow-list'te (`subscription.*` altı olay, payload'da PII yok); `audit_logs` `tenant_id` NULL kabul etmez → işletme öncesi e-postalar (kayıt) denetim izine **yazılamaz** (ADR-055 bulgu k) | `packages/shared-domain/src/audit/allowed-keys.ts:3,431-448` · `063_rls_audit_logs.sql:114-152` |
| (j) | Kodda tespit: API'de i18n kataloğu **yok**; hatalar `message_key` ile istemciye gider, metni istemci çevirir. E-posta metni ise **sunucuda** üretilmek zorunda → sunucu tarafında ilk Türkçe metin kataloğu (K7) | `apps/api/src/errors.ts:6,60` |
| (k) | Kodda tespit: 🔴 yönetici, `PATCH /users/:id` ile **kendisinin dahil** her kullanıcının e-postasını **doğrulamasız** değiştirebiliyor (`UserUpdateSchema.email`). S3 gelince e-posta = hesap kurtarma kanalı → bu yol S3'ten **önce** kapanmalı (K9) | `packages/shared-types/src/user.ts:43-53` · `apps/api/src/routes/users.ts:250` |
| (l) | Kodda tespit: aydınlatma metni taslağı yurt dışı aktarımı (Hetzner/Almanya) 7499 sayılı Kanunla değişen m.9'a göre "uygun güvence → standart sözleşme" diye çerçeveliyor (avukat onayına tabi); veri işleyen listesinde e-posta sağlayıcısı **yok** | `docs/compliance/aydinlatma-metni-taslak.md:41-44,70-87` · `kvkk-data-inventory.md:27-36` |
| (m) | Kodda tespit: zamanlanmış iş altyapısı `node-cron` (`cronTasks`, ADR-050 K3 düzgün kapanış); son migration `075`, ADR-055 `076`'yı aldı → bu ADR'nin migration'ı **`077`** (implementer koddan yeniden sayar) | `apps/api/package.json:33` · `packages/db/migrations/` |

### Kapsam kapısı (ADR-046 K4)

1. v3'te var mı? Hayır. 2. K3'te mi? Evet — **S2**, adıyla. 3. "Hedef değil"de mi? Hayır (pazarlama e-postası zaten K1 ile dışarıda). 4. PUSULA sırası? Evet — S1'in kapısı (ADR-055 K9-4). → ✅ Kapsamda.

### K1 — Kapsam: **yalnız işlemsel** e-posta, kapalı şablon listesi

1. **Şablon listesi kapalıdır** (eklemek = bu ADR'ye amendment):

   | Şablon | Tetik | Alıcı | Sahibi |
   |---|---|---|---|
   | `signup.verify` | `POST /signup` (ok) | başvuran | ADR-055 K1.2 |
   | `signup.contactUs` | `POST /signup` (`email_trial_used`, `ip_quota`) | başvuran | ADR-055 K1.4 / S5 |
   | `signup.welcome` | `signup_complete` | yeni yönetici | ADR-055 K2.1 (işletme kodu büyük) |
   | `owner.newSignup` | `signup_complete` | ürün sahibi (sunucu ayarı) | ADR-055 K8.4 / S8 |
   | `subscription.trialEnding` | süpürme (S5 cevabına göre) | işletmenin `admin` kullanıcıları | ADR-053 kapsam dışından devir |
   | `subscription.locked` | süpürme kilitledi | aynı | aynı |
   | `password.reset` · `email.changeConfirm` · `email.changedNotice` | S3 | — | **S3 ADR'si** (burada yalnız yer ayrılır) → ADR-061 |
   | `login.code` · `account.twoStepOff` | S9 | — | **ADR-062 K6** (2026-12-24; ikisi de alıcı başına 10/gün sınırından muaf) |
   | `platform.operatorEnrolled` | yönetim hesabı kuruldu | platform yöneticisi | **ADR-065 K1.3** (alıcı başına 10/gün sınırından muaf: aynı kutuya `owner.newSignup` da gelebilir) |
   | `subscription.deletionNotice` | verinin silinmesine 30 ve 7 gün kala | işletmenin yöneticileri | **ADR-066 K2** (2026-12-27; saklama süresi ayarı yokken gitmez) |
   | `subscription.dataDeletion` | hesap kapatıldı (silmeden en az 24 saat önce) | işletmenin yöneticileri | **ADR-066 K2.5** (2026-12-27) |
   | `owner.closurePending` | silme tarihi geldi, onay yok (haftada bir) | ürün sahibi (sunucu ayarı) | **ADR-066 K6** (2026-12-27; alıcı başına 10/gün sınırından muaf) |

2. **Neden pazarlama yok:** (i) 6563 sayılı Kanun kapsamındaki **ticari elektronik ileti** onay + İYS kaydı ister; hesap doğrulama, güvenlik ve mevcut sözleşmeye dair bilgilendirme iletilerinin bu onaydan **muaf** olduğu varsayılır — *Doğrulanmamış → hukukçu* (K6 çerçevesine eklenir); (ii) pazarlama gönderimi alan adının itibarını riske atar ve doğrulama e-postasının teslimini bozar. **İçerik kuralı (şablon incelemesinde zorunlu):** hiçbir şablonda tanıtım, "yeni özellik", indirim, başka ürün **yok**; yalnız işlemin kendisi.
3. **Restoranın müşterilerine e-posta yok** (bulgu: sipariş veren kişinin e-postası zaten tutulmuyor); bu kapı bu ADR ile açılmaz.

### K2 — Sağlayıcı: AB'de veri tutan HTTPS API; öneri **Brevo**, yedek **Amazon SES (Frankfurt)**

Ölçütler öncelik sırasıyla: KVKK/veri yeri (#1) · teslim edilebilirlik (#3 — doğrulama e-postası spam'e düşerse kayıt olmaz) · işletim yükü (tek kişi) · maliyet. Hacim varsayımı: ayda **onlarca–birkaç yüz** e-posta (kayıt başına ~3, deneme başına ~2).

| Seçenek | Veri yeri / şirket | Teslim edilebilirlik | İşletim | Maliyet (*Doğrulanmamış*) | Karar |
|---|---|---|---|---|---|
| **Brevo** (eski Sendinblue) | Fransız şirketi, AB veri merkezi (*Doğrulanmamış:* işlemsel kayıtların AB'de kaldığı → PR-0 sözleşme/DPA okuması) | İyi; paylaşımlı IP | Panel + HTTPS API, DKIM/SPF sihirbazı, alıcı engel listesi kendiliğinden | Ücretsiz katman ~300/gün | ✅ **Öneri** |
| **Amazon SES `eu-central-1`** | ABD şirketi, veri Frankfurt'ta; ABD mevzuatı (CLOUD Act) erişim riski | Çok iyi (iyi ayarlanınca) | Ağır: AWS hesabı, IAM, "sandbox"tan çıkış başvurusu, geri dönen e-posta için SNS | Çok ucuz (~0,10 $/1000) | **Yedek** (Brevo PR-0 testinde spam'e düşerse) |
| Mailjet | AB (Sinch) | İyi | Brevo'ya benzer | Ücretsiz ~200/gün | Eşdeğer yedek; ikisinden biri yeter |
| Postmark | ABD; veri ABD | **En iyi** işlemsel itibar | Kolay | ~15 $/ay'dan | Red: ek ABD aktarımı (K6) — teslim sorunu çıkarsa yeniden açılır |
| Resend | ABD şirketi (AB bölgesi seçeneği *Doğrulanmamış*) | İyi, genç | Kolay, idempotency başlığı var | Ücretsiz ~3000/ay | Red: aynı aktarım gerekçesi + genç şirket |
| Kendi SMTP'miz (Hetzner) | Bizde | **Kötü**: bulut IP'si itibarsız, rDNS/ısınma/kara liste takibi; giden 25 muhtemelen kapalı (bulgu h) | Ağır (posta sunucusu bakımı) | "Bedava" | Red |
| Türkiye merkezli sağlayıcı | TR | Değişken | Kurumsal sözleşme, pazarlama odaklı | Yüksek | Red: yurt dışı aktarım **zaten** Hetzner için var (bulgu l); TR sağlayıcı onu ortadan kaldırmaz, maliyet ve bağımlılık ekler |
| Ürün sahibinin kişisel posta hesabı (SMTP) | — | Kötü, hesap kapanma riski | — | — | Red: kişisel hesap ürün altyapısı olamaz |

1. **Taşıma: HTTPS API, Node yerleşik `fetch`** — sağlayıcı SDK'sı **eklenmez** (tedarik zinciri, bulgu b), SMTP kullanılmaz (port sorunu yok, bulgu h). Sağlayıcı değiştirmek = tek bağdaştırıcı dosyası + DNS kayıtları (K5); arayüz (K4) değişmez.
2. **Sağlayıcı hesabı ayarları (PR-0, [USER]):** 2FA açık · açılma/tıklama izleme **kapalı** (K7.3) · API anahtarı **yalnız gönderim** yetkili (destekleniyorsa) ve **yalnız sunucu IP'sinden** (destekleniyorsa; *Doğrulanmamış*) · içerik/log saklama en kısa seçenek.
3. **Karar ölçümle kesinleşir:** PR-0'da önerilen sağlayıcıdan Gmail, Outlook/Hotmail, Yandex ve bir Türk İSS adresine doğrulama şablonu gönderilir; **gelen kutusu/spam** kaydedilir. İkiden fazlası spam → yedek sağlayıcı ile tekrar.

### K3 — Gönderim modeli: istekten **ayrık bellek kuyruğu** + PII'siz kalıcı **teslim defteri**

| | Model | Karar |
|---|---|---|
| A | İstek içinde eşzamanlı gönderim | Red: sağlayıcı gecikmesi kayıt/sıfırlama yanıtına biner → **zamanlama farkı** e-posta/hesap varlığını sızdırır (ADR-055 K1.4); sağlayıcı arızası 500 olur |
| B | Tam DB outbox (alıcı + değişkenler tabloda, ayrı işçi) | Red: doğrulama/sıfırlama **belirteci düz metin** olarak DB'ye ve **saatlik yedeklere** girer — ADR-055 K4.2'nin "yalnız özet" kuralını deler; e-posta adresi ikinci bir tabloda çoğalır |
| **C** | **Bellek kuyruğu (yanıttan sonra) + PII'siz teslim defteri** | ✅ **Seçilen** |

1. **Kuyruk:** tek süreç (ADR-010 §5), sınırlı (500 ileti; dolarsa yeni ileti **reddedilir** + Sentry, istek yine aynı yanıtı döner), eşzamanlılık 2. Uç yanıtını **önce** döner, gönderim sonra (K4.4).
2. **Teslim defteri `email_deliveries`** (mig `077`, RLS'siz platform tablosu, `-- rollback-compat: additive`): `idempotency_key` (tekil) · `template` · `recipient_hmac` (`HMAC-SHA256(pepper, küçük harf adres)`; pepper = ADR-055 `SIGNUP_HMAC_PEPPER`, bağlam önekiyle `email:` — yeni sır açılmaz) · `tenant_id` (NULL olabilir, `ON DELETE SET NULL`) · `status` (`queued|sent|failed|dropped`) · `attempts` · `provider_message_id` · `error_code` (kapalı küme) · `created_at` · `sent_at`. **Düz adres, konu, gövde, değişken, belirteç YOK.** Saklama **90 gün** (`ttl-cleanup` içinde `cron_purger` siler).
3. **Yetki (ADR-054 kuralı):** `REVOKE ALL`; `app_tenant` **SELECT, INSERT, UPDATE** (silme yok); `cron_purger` **SELECT, DELETE**; `app_signup` **hiç** (kayıt uçları defteri uygulama havuzuyla yazar). Bekçi `RLS_FREE_TABLES`'a satır. Bilinen ödünleşim: `app_tenant` başka işletmenin defter satırını güncelleyebilir — etkisi yalnız e-posta muhasebesi (kişisel/işletme verisi yok); `security-reviewer` onaylar.
4. **Yeniden başlatmada kayıp:** kuyruktaki ileti kaybolur, defterde `queued` kalır. **Bağlantı taşıyanlar** (`signup.verify`, S3) otomatik yeniden gönderilmez — belirteç diskte yok; kullanıcı "yeniden gönder"e basar (ADR-055 K4.2: en çok 3). **Sistem iletileri** (`subscription.*`) üretici her koşuda defterden `sent` olmayanı yeniden kuyruğa alır (anahtar K4.3). `owner.newSignup` kaybı kabul — ADR-055 K8.3 günlük özet satırı yakalar. Düzgün kapanışta (ADR-050 K3) kuyruk en çok 5 sn boşaltılır. Gece yayını 03-06 arası → kayıp penceresi küçük.

### K4 — `EmailSender` sözleşmesi (ADR-055 PR-2 buna yazar)

1. **Tek giriş:** `send({ template, to, vars, idempotencyKey, tenantId })` → hemen döner: `queued` · `duplicate` (anahtar defterde `sent`) · `rate_limited` · `disabled`. **Asla throw etmez**, asla gönderimi beklemez; çağıran sonuca göre **kullanıcıya farklı yanıt üretmez** (sızıntı yasağı).
2. **Değişkenler şablon başına zod şemasıyla** (`packages/shared-types`): serbest alan yok; yalnız şablonun gerçekten kullandığı (ör. `signup.verify` → `verifyUrl`; `signup.welcome` → `tenantName`, `tenantSlug`, `loginUrl`). URL'leri gönderici **kendisi** `WEB_ORIGIN`'den kurar (bulgu e); çağıran yalnız belirteci verir.
3. **İdempotency anahtarı** PII taşımaz ve şablon + iş kimliğinden kurulur: `signup.verify:<signup_request_id>:<gönderim sırası>` · `subscription.trialEnding:<tenant_id>:<trial_ends_at tarihi>` · `subscription.locked:<tenant_id>:<locked_at tarihi>`. Defterde `INSERT … ON CONFLICT DO NOTHING`; `sent` ise atla. Çökme anında çift gönderim (en çok bir kez) kabul.
4. **Zaman aşımı ve yeniden deneme:** istek başına **10 sn** (`AbortController`); yalnız ağ hatası / 429 / 5xx'te en çok **3** deneme (≈ 5 sn, 30 sn, 2 dk); 4xx (geçersiz adres, engel listesi) **denenmez** → `failed`/`dropped` + `error_code`.
5. **Kapalı kip:** `EMAIL_PROVIDER = brevo | ses | fake | disabled`. Prod'da `fake` → `disabled` + `logger.error`. Eksik/bozuk ayar **API'yi düşürmez** (e-posta restoranın servisine gerekli değil — öncelik #3), ama **`SIGNUP_ENABLED=1` iken gönderici `disabled` ise kayıt uçları kapalı (404) davranır** (ADR-055 K9 kapısının çalışma anı karşılığı).

### K5 — Gönderen alan adı, SPF / DKIM / DMARC

1. **Gönderen alt alan adı `posta.restoranpos.org`** (ana alan adının itibarını ayırır; ileride ana alan adına gerçek bir posta kutusu açılırsa çakışmaz). Gönderen: `<Ürün adı> <bildirim@posta.restoranpos.org>` (ad S2 cevabı). **Yanıt adresi (`Reply-To`) = `SUPPORT_EMAIL`** (bulgu f) — ürün sahibinin destek adresi, sunucu ayarı; ADR'ye ve koda adres **yazılmaz**. `owner.newSignup` alıcısı ayrı ayar `EMAIL_OWNER_NOTIFY_TO` (yoksa `SUPPORT_EMAIL`).
2. **DNS (Namecheap Advanced DNS, [USER], nameserver'a dokunulmaz — bulgu g):** sağlayıcının verdiği **DKIM** kayıtları (`posta` alt alanı için) · **SPF** `posta.restoranpos.org` TXT → sağlayıcının `include`'u + `-all` (yalnız o) · sağlayıcı destekliyorsa **özel geri dönüş (Return-Path) alanı** `posta` altında (DMARC SPF hizası) · **DMARC** `_dmarc.restoranpos.org` → `v=DMARC1; p=none; sp=none; rua=mailto:<destek adresi>` ile başlar. Ana alan adı bugün e-posta göndermiyorsa (*Doğrulanmamış*, PR-0 `dig`) ana alana `v=spf1 -all` (sahte gönderene karşı).
3. **DMARC sıkılaştırma takvimi:** 4 hafta temiz rapor → `p=quarantine` (`sp` dahil) → 4 hafta daha → `p=reject` değerlendirilir (ayrı karar, runbook'ta). Her adım runbook'ta tarihli.

### K6 — KVKK ve güvenlik

1. **Rol:** hesap sahibinin e-postasında biz **veri sorumlusuyuz** (ADR-046 K6). Sağlayıcı yeni **veri işleyen**dir; ona giden veri: alıcı adresi, işletme adı, işletme kodu, bağlantı. Aydınlatma metni ve `kvkk-data-inventory.md` §2'ye satır (kardeş #3-4).
2. **Yurt dışı aktarım:** AB'de veri tutan sağlayıcı, Hetzner ile **aynı m.9 kategorisinde** kalır (standart sözleşme + Kurul'a bildirim yükümlülüğü — *Doğrulanmamış: kesin yükümlülük, süre ve sağlayıcının DPA'sının standart sözleşmeye uyarlanması → hukukçu*). ABD'li sağlayıcı (Postmark, SES) **ikinci bir aktarım** ekler; K2'deki sıralamanın ana gerekçesi budur.
3. **Belirteçler (ADR-055 K4.2 hizası, S3 dahil tek kural):** ≥ 128 bit `crypto.randomBytes` · DB'de yalnız SHA-256 özet · tek kullanımlık · yenisi eskisini geçersiz kılar · bağlantı `https://<WEB_ORIGIN>/<yol>#<belirteç>` — parça sunucuya, Nginx log'una, `Referer`'a gitmez; ayrıca Outlook/kurumsal tarayıcıların bağlantıyı önceden açması belirteci **tüketmez** (tüketim sayfadaki `POST` ile). Ömür: kayıt **24 sa** (ADR-055); sıfırlama ömrü S3'ün kararı (öneri ≤ 60 dk).
4. **Log/PII:** gönderici log'a **yalnız** `template`, `idempotencyKey`, `status`, `error_code`, `attempt`, `durationMs` yazar — alıcı, konu, gövde, URL, sağlayıcı yanıt gövdesi **yazılmaz** (bulgu c: pino bunu bizim için maskelemez). Sağlayıcı hatası kapalı `error_code` kümesine eşlenir; ham yanıt Sentry'ye de gitmez. Test: sahte sağlayıcının hata gövdesine e-posta + belirteç koy → log ve Sentry olayında **yok**.
5. **Alıcı başına sınır (defterden, `recipient_hmac`):** her alıcıya **24 saatte en çok 10** e-posta (tüm şablonlar; ADR-055'in 3/24 sa kayıt sınırı bunun **içinde**, ayrıca) · `owner.newSignup` hariç (alıcı ürün sahibi; küresel tavana tabi) · **küresel günlük tavan 200** (sağlayıcı ücretsiz katmanı ve itibar koruması): %50'de uyarı, %100'de `rate_limited` + Sentry. Aşım kullanıcıya **görünmez** (aynı yanıt).
6. **Sır:** `EMAIL_PROVIDER_API_KEY` → `api.env` + `pos-secrets.env` (satır 8), §12.2 envanterine "Platform · yılda 1 + şüphede · değişince: yeni anahtar sağlayıcı panelinde → env → restart → test gönderimi → eski anahtarı sil". Sağlayıcı hesabı "hesaplar" satırına (2FA, yılda bir gözden geçirme).

### K7 — Şablonlar

1. **Türkçe, tek dil;** metinler sunucu tarafı katalogda anahtar üzerinden (`email.<şablon>.<parça>`, ör. `email.signup.verify.subject`) — Core Directive #4; API'ye i18next bağımlılığı eklenmez (bulgu j), basit tipli sözlük + eksik anahtar testi.
2. **Her ileti hem düz metin hem sade HTML:** tek sütun, sistem yazı tipi, **harici görsel/yazı tipi/CSS yok**, tek düğme + aynı bağlantı düz metin olarak da. Konu satırı işlemi söyler ("E-posta adresinizi doğrulayın"); ön başlıkta tanıtım yok. Değişkenler HTML-kaçışlı (işletme adı kullanıcı girdisidir — enjeksiyon testi).
3. **İzleme yok:** açılma pikseli ve bağlantı yeniden yazma **kapalı** (hesap ayarı + ileti başına bayrak). Gerekçe: gizlilik + bağlantı izleme **belirteçli URL'yi sağlayıcının yönlendirme sunucusundan geçirir**.
4. Her iletide alt satır: "Bu e-postayı [işlem] nedeniyle aldınız; siz yapmadıysanız dikkate almayın." + destek adresi (Reply-To). Abonelikten çıkma bağlantısı **yok** (işlemsel; K1.2).

### K8 — Geri dönen e-posta / şikâyet, gözlem

1. **Başlangıçta webhook YOK.** Sağlayıcının kendi engel listesi kalıcı geri dönen ve şikâyet eden adrese yeniden göndermeyi durdurur (*Doğrulanmamış:* önerilen sağlayıcıda varsayılan → PR-0); bizdeki karşılığı 4xx → `dropped`. Gelen bir webhook ucu yeni bir kimliksiz yüzey (imza doğrulama, tekrar saldırısı) demektir; hacim bunu bugün haklı çıkarmaz.
2. **Yükseltme tetiği:** haftalık panel kontrolünde (runbook) geri dönme oranı > %2 ya da **herhangi** bir şikâyet → webhook (imzalı, `security-reviewer`) için bu ADR'ye amendment.
3. **Alarm (Sentry):** bir saatte ≥ 5 deneme ve başarısızlık oranı > %20 · art arda 3 `failed` · küresel tavan %50/%100 · kuyruk doldu · `SIGNUP_ENABLED=1` iken gönderici `disabled`. **Günlük tek özet log satırı:** şablon başına `sent/failed/dropped` sayısı (PII yok).
4. **Denetim izi:** yeni olay **açılmaz**; "uyarı e-postası gitti mi?" sorusunu işletmeye bağlı defter satırı cevaplar (ops sorgusu runbook'ta). Kayıt öncesi gönderimler zaten denetim izine yazılamaz (bulgu i).

### K9 — E-posta değişikliği sınırı (S3'e bağlayıcı)

1. E-posta değiştirme akışı (yeni adrese doğrulama bağlantısı + eski adrese "adresiniz değişti" bildirimi + oturumların iptali) **S3 ADR'sinin** işidir (ADR-046 K10); şablon yerleri K1.1'de ayrıldı.
2. 🔴 **Bağlayıcı kısıt:** bulgu k'daki doğrulamasız yönetici e-posta değişikliği, **S3 sıfırlama canlıya çıkmadan önce** kapanır (en az: değişiklikte eski adrese bildirim + yeni adres doğrulanana dek sıfırlama bağlantısı eski adrese). Aksi hâlde oturumu ele geçirilmiş bir yönetici hesabı, e-postayı değiştirip kalıcı ele geçirmeye dönüşür.

### Alternatifler

- **A — İstek içinde eşzamanlı gönderim.** Red: K3 tablosu (zamanlama sızıntısı, sağlayıcı arızası kullanıcıya yansır).
- **B — Tam DB outbox.** Red: belirteç ve adres düz metin olarak DB'ye ve yedeklere girer (K3).
- **C — Kendi posta sunucumuz.** Red: teslim edilebilirlik ve bakım; port 25 belirsizliği.
- **D — ABD'li sağlayıcı (Postmark/Resend/SES) birincil.** Red (şimdilik): ikinci yurt dışı aktarım; teslim sorunu ölçülürse (K2.3) yeniden açılır.
- **E — Sağlayıcı SDK'sı / `nodemailer`.** Red: bağımlılık ve tedarik zinciri yüzeyi; tek bir HTTPS çağrısı için gereksiz.
- **F — Geri dönen e-posta webhook'u hemen.** Ertelendi: K8.2 tetiği.
- **G — Ana alan adından göndermek (`@restoranpos.org`).** Red: itibar ayrımı yok, ileride ana alanda posta kutusu açmayı zorlaştırır.
- **H — İzleme açık (açılma oranı görmek için).** Red: K7.3.

### Uygulama PR'ları

| # | PR | İçerik | Kapılar |
|---|---|---|---|
| **0** | Ölçüm + hesap | **[USER]** sağlayıcı hesabı (2FA, izleme kapalı, anahtar kısıtı) · DPA/veri yeri okuması · `dig` MX/TXT/DMARC (bulgu g) · sunucudan sağlayıcı API'sine giden 443 (`curl -I`, salt-okuma) · teslim testi dört posta hizmetine (K2.3) · migration numarası | Ana context · prod yazma YOK |
| **1** | Arayüz + defter + kuyruk | Mig `077` (`additive`, K3.2-3.3, bekçi satırı) · `EmailSender` (K4) + `fake` gönderici + kuyruk + alıcı/küresel sınırlar (K6.5) + şablon başına zod değişken şemaları · testler: `app_tenant` DELETE → `42501`, `app_signup` her komut → `42501`; `send` asla throw etmez; aynı anahtar ikinci kez → `duplicate`; sınır aşımı `rate_limited`; kuyruk dolu; **negatif kontrol:** bekçi satırını sil → KIRMIZI, mesaj okunur | **`db-migration-guard`** · **`security-reviewer`** · `qa-engineer` |
| **2** | Sağlayıcı bağdaştırıcısı | HTTPS `fetch`, 10 sn, yeniden deneme (K4.4), kapalı `error_code`, kapalı kip (K4.5), PII'siz log (K6.4 testi), `WEB_ORIGIN`'den URL, sahte HTTP sunucusuyla entegrasyon testi (gerçek ağ yok) | **`security-reviewer`** · `qa-engineer` |
| **3** | Şablonlar | K1.1'in ilk altısı, düz metin + HTML, katalog + eksik anahtar testi, HTML kaçış testi, izleme bayrağı, görsel kontrol (gerçek posta istemcisinde) | **`turkish-ux-reviewer`** · `security-reviewer` (kaçış, URL) · `qa-engineer` |
| **4** | Abonelik bildirimleri | ADR-053 süpürmesine `trialEnding`/`locked` üreticisi (S5 cevabına göre), K4.3 anahtarları, yeniden kuyruğa alma, `TENANT_ID`/`complimentary` → asla | `security-reviewer` · `qa-engineer` |
| **5** | DNS + runbook + envanter | **[USER]** DNS kayıtları (K5.2) · `deploy.md` e-posta bölümü (ayarlar, DNS, DMARC takvimi, haftalık panel kontrolü, "gitti mi" sorgusu, anahtar rotasyonu) · §12.2 satırı · KVKK envanteri + aydınlatma taslağı · canlı duman testi (ürün sahibinin kendi adresine) | `security-reviewer` · ana context |

Sıra: **0 → 1 → 2 → 3 → (4, 5)**. ADR-055 PR-2 bu ADR **Accepted** olunca K4 sözleşmesine yazar (sahte gönderici). PR-1..4 `EMAIL_PROVIDER=disabled` ile yayınlanır, prod davranışı değişmez; ilk gerçek gönderim PR-5 duman testidir.

### Ürün sahibine sorular (Accepted için cevap şart)

**S1 — Müşterilere giden e-postaları hangi hizmet göndersin?** — **Öneri: Brevo** (Fransız şirketi; bilgiler Avrupa'da kalır; bizim hacmimizde ücretsiz). Önce dört farklı posta hizmetine deneme gönderip spam'e düşmediğini görürüz; düşerse yedek olarak Amazon'un Frankfurt'taki hizmetine geçeriz. **Neden:** sunucumuz zaten Almanya'da; Avrupa'da kalan bir hizmet gizlilik metnine yeni bir ülke eklemez ve ek ücret getirmez.

**S2 — E-postalarda gönderen olarak ne yazsın?** — **Öneri: gönderen adı ürünün adı** (satış sayfasında ne kullanacaksanız), **adres `bildirim@posta.restoranpos.org`;** müşteri "Yanıtla"ya basarsa yanıt **sizin destek adresinize** gider (kilit ekranında kullandığımız ayarın aynısı). **Neden:** müşteri e-postanın kimden geldiğini tanır, yanıtı doğrudan size ulaşır; ayrı bir posta kutusu açmanıza gerek kalmaz.

**S3 — restoranpos.org alan adına birkaç kayıt eklenmesi gerekiyor; bunu kim yapacak?** — **Öneri: siz, Namecheap'e kendiniz girerek; biz eklenecek satırları ekranda tek tek söyleriz.** "Nameserver" ayarına dokunulmaz (Temmuz'da site bu yüzden kapanmıştı). **Neden:** bu kayıtlar olmadan e-postalarımız spam'e düşer; hesabın şifresi ve 2FA sizde olduğu için yalnız siz ekleyebilirsiniz.

**S4 — E-posta için aylık bütçe tavanı ne olsun?** — **Öneri: başlangıçta ücretsiz katman; ayda en çok ~20 avroya kadar ücretli plana geçiş size sormadan yapılabilir, üstü size sorulur.** Sistem ayrıca günde en çok 200 e-posta gönderir. **Neden:** bugünkü hacim ücretsiz sınırın çok altında; tavan, bir hata ya da kötüye kullanımın faturaya dönüşmesini engeller.

**S5 — "Deneme süreniz bitiyor" e-postası gönderilsin mi, ne zaman?** — **Öneri: evet, iki e-posta: bitişten 3 gün önce (ekrandaki uyarı şeridiyle aynı gün) ve hesap kilitlendiği sabah;** yalnız işletmenin yönetici hesabına. **Neden:** yönetici ekranı her gün açmayabilir; e-posta, ödemeyi unutan müşterinin servis ortasında kilitle karşılaşmasını önler.

**S6 — Yeni kayıt bildirimi hangi adrese gelsin?** (Bildirimin gelmesine ADR-055 S8'de "evet" dediniz.) — **Öneri: destek adresinize; isterseniz sonradan sunucu ayarından başka bir adrese çevrilir.** **Neden:** kayıt olan müşteriyi aynı gün aramak için bildirimin her gün baktığınız kutuya düşmesi gerekir.

### Ürün sahibi kararları (2026-12-02, S157)

| # | Karar |
|---|---|
| **S1** | **Brevo.** Ürün sahibi Brevo ↔ Amazon SES ayrıntılı karşılaştırmasını istedi, gördü ve Brevo'yu seçti. Belirleyici: **kredi kartı gerekmiyor + süresiz ücretsiz** (Amazon'da yeni hesaplara 21 Tem 2026'dan beri ücretsiz kota yok, kredi + kart + sandbox başvurusu var — kaynaklar üçüncü taraf, *Doğrulanmamış*). **Kabul edilen bedel:** ücretsiz planda her e-postanın altında kaldırılamayan **"Sent with Brevo"** satırı (*Doğrulanmamış* — PR-0'da gerçek gönderimle görülecek); ücretli plan ancak S4'e göre sorularak. Ücretsiz plan günde **300** e-posta (pazarlama + işlemsel ortak) → K6'nın küresel **200/gün** tavanı bunun altında kalır. **PR-0 ek kontrolü:** ücretsiz planda açma/tıklama izlemesi kapatılabiliyor mu (K7 "izleme kapalı" şartı); kapatılamıyorsa DUR → ürün sahibine sor. Amazon SES eu-central-1 yedek kalır (K2). |
| **S2** | Gönderen adı **"Restoran POS"**, adres `bildirim@posta.restoranpos.org`, Reply-To `SUPPORT_EMAIL`. (Ürün adı değişirse tek env satırı.) |
| **S3** | DNS kayıtlarını **ürün sahibi Namecheap'te kendisi ekler**; satırlar ekranda tek tek verilir; nameserver'a dokunulmaz (PR-5). |
| **S4** | ⚠️ **Öneriden sapma: YALNIZ ÜCRETSİZ.** Ürün sahibi: *"şu anda çok masrafa giremem."* Ücretli plana geçiş **hiçbir tutarda sormadan yapılmaz** — "~20 €'ya kadar sormadan" önerisi REDDEDİLDİ. Günlük 200 tavanı aynen. Ücretsiz sınır yetmezse (ör. 300/gün'e yaklaşma alarmı) önce ürün sahibine sorulur. |
| **S5** | Evet, iki e-posta: **bitişten 3 gün önce** + **kilit sabahı**, yalnız işletmenin yönetici hesabına (PR-4). |
| **S6** | Yeni kayıt bildirimi **destek adresine** (`EMAIL_OWNER_NOTIFY_TO` = `SUPPORT_EMAIL` değeri; adres depoya yazılmaz). |

**Uygulama notu — migration numarası:** `076` ADR-004 Amd15'e gitti (#873); ADR-055 PR-1 henüz yazılmadığı için ilk boş numara **`077`** bu ADR'nin PR-1'ine gitti (`077_create_email_deliveries.sql`). **ADR-055 PR-1 → `078`** (ya da birleşme anındaki ilk boş numara).

**Uygulama notu — S3 değişti ve PR-0/PR-5'in DNS kısmı yapıldı (2026-12-02):** ürün sahibi DNS kayıtlarını **Claude'un tamamlamasını** istedi (S3 "ben eklerim"in yerine). Ürün sahibi Brevo hesabını açtı (e-posta + şifre + doğrulama kodu, işletme adresi kendisi), Namecheap'e kendisi giriş yaptı; kayıtları Claude ekledi. Brevo: **Free plan** (kart yok); gönderim alanı `posta.restoranpos.org` **Authenticated**; marka alt alanı (bağlantı izleme) **kurulmadı** (K7); kurulum yolu "Individual DNS records + Manual" — Brevo'ya NS devri ya da Namecheap erişim izni **verilmedi**. Namecheap Advanced DNS'e eklenen 5 kayıt (hepsi `posta` altında; ana alan adı, A kayıtları, nameserver ve Namecheap **e-posta yönlendirmesi (MX + kök SPF) dokunulmadı**):
- TXT `posta` → `brevo-code:…` (Brevo sahiplik kodu)
- TXT `posta` → `v=spf1 include:spf.brevo.com -all`
- CNAME `brevo1._domainkey.posta` → `b1.posta-restoranpos-org.dkim.brevo.com`
- CNAME `brevo2._domainkey.posta` → `b2.posta-restoranpos-org.dkim.brevo.com`
- TXT `_dmarc.posta` → `v=DMARC1; p=none; rua=mailto:rua@dmarc.brevo.com` (Brevo'nun önerdiği; K5.2'deki kök `_dmarc.restoranpos.org` + destek adresine rapor **yapılmadı** — kökte Namecheap e-posta yönlendirmesi çalışıyor; kök DMARC/SPF ayrı karar, PR-5)

**Uygulama notu — PR-1 (security-review sonrası, 2026-12-02):**
- **K4.3'ten sapma (bilinçli):** defter `ON CONFLICT DO NOTHING` değil, `DO UPDATE SET status='queued', error_code=NULL, last_queued_at=now() WHERE status <> 'sent'` — K3.4'ün "gönderilmemiş sistem iletisi yeniden kuyruğa alınır" şartı DO NOTHING ile karşılanamaz; `sent` satırına dokunulmaz (`duplicate`).
- **Sınırlar yarışa kapalı:** sayım + ekleme tek transaction'da `pg_advisory_xact_lock` (`EMAIL_LEDGER_RESERVE = 4_202_001`) altında; ikinci süreçte de tutar. 20 paralel gönderim → tam 10 `queued` (alıcı) / tam tavan (küresel) testleri.
- **Sınırlar `last_queued_at`'e göre sayılır** (yeni kolon, mig 077 içinde); 90 gün saklama `created_at` ile.
- **Alıcı HMAC'i kanonik adresten:** küçük harf, `+etiket` atılır, gmail/googlemail'de noktalar atılır ve alan `gmail.com`'a birleşir; sağlayıcıya adres girildiği gibi gider.
- Pepper kırpılmaz, baş/son boşluk varsa reddedilir (ADR-055 ile aynı anahtar); `token`/`url` adlı değişken değeri idempotency anahtarında geçerse gönderim reddedilir; kapanışta kuyruk en çok 5 sn beklenir (`shutdown.ts backgroundDrains`).
- Bilinen ödünleşim: aynı anahtarın 24 saat içindeki tekrar denemeleri sınırda tek satır sayılır.

**Uygulama notu — PR-2 (Brevo bağdaştırıcısı, 2026-12-02):**
- **İzleme (K7.3) — ürün sahibi kararı:** Brevo'da ileti başına izleme kapatma yalnız Enterprise'da (`removeTrackingPixel`), tıklama izlemenin ileti başına kapatması yok; ücretsiz planda hesap ayarında yalnız **"Anonymous email tracking"** seçeneği var (açma/tıklama izlenir ama kişiyle eşleştirilmez). Ürün sahibi **"anonim yap, devam"** dedi → ayar **Yes** yapıldı (2 Ara, Claude, panelde). K7.3'ten **kabul edilen sapma:** bağlantılar Brevo'nun yönlendirme sunucusundan geçebilir (Brevo gövdeyi zaten görür → yeni belirteç sızıntısı yok; tıklama kaydı anonim). **PR-5 kabul şartı:** gerçek gelen postada doğrulama bağlantısının çalıştığı (`#` parçası korunuyor mu) ve `href`/piksel durumu gözle kontrol edilir; bağlantı bozuluyorsa DUR → ürün sahibine sor. Bu kontrol yapılmadan `SIGNUP_ENABLED=1` yapılmaz.
- **Yeniden deneme sayısı:** "en çok 3 deneme (≈5 sn, 30 sn, 2 dk)" = **1 ilk çağrı + 3 tekrar** (üç bekleme süresinin hepsi kullanılır, en çok 4 çağrı). Tekrarlar defter sınırlarını aşamaz (sınır `reserve` adımında bir kez sayılır).
- **Brevo PR-3'e kadar kapalı:** şablon kataloğu (renderer) bağlanmadan `EMAIL_PROVIDER=brevo` olsa da gönderici `disabled` kalır (geçici metin i18n kuralını ihlal ederdi). `WEB_ORIGIN`'den bağlantı kurma PR-3'e taşındı.
- **security-review düzeltmeleri:** 2xx alındıktan sonra gövde okunamazsa ileti **başarılı** sayılır (yeniden deneme = çift e-posta olurdu); konu satırında denetim karakteri (CR/LF) varsa ileti gönderilmez (`internal`, kalıcı); `fake` yalnız `NODE_ENV=test|development`'ta (pozitif izin listesi).
- **ADR-055 PR-2'den önce karar:** anahtar iptal edilirse (401 `provider_auth`) `isEmailSendingAvailable()` yalnız yapılandırmaya baktığı için kayıt açık kalır; ya devre kesici (provider_auth → gönderici kapanır) ya bilinçli kabul **→ karar (2026-12-06): devre kesici — ADR-055 Amd 2 madde 1** — bugün yalnız "art arda 3 failed" alarmı yakalar. Kodumuzdan doğan 400'ler `dropped` sayılır; yalnız %20 başarısızlık alarmı yakalar (runbook notu, PR-5).

**Uygulama notu — PR-4 (abonelik bildirimleri, 2026-12-02):**
- **Ürün sahibi kararları:** "deneme bitiyor" e-postası kalan gün 3'e düştüğü gün **işletme saatiyle 09:00'da** (sunucu o saatte kapalıysa aynı gün sonraki ilk saatlik koşumda; 3. gün tamamen kaçarsa ertesi gün 09:00) · **ödeme süresi biten (`paid_period_expired`) kilit için e-posta YOK** (şimdilik; ödeme akışı kurulurken ayrı şablon + karar).
- **K4.3'ten sapma:** anahtar `subscription.trialEnding:<tenant_id>:<trial_ends_at UTC tarihi>:<user_id>` / `subscription.locked:<tenant_id>:<locked_at UTC tarihi>:<user_id>` — `user_id` eki olmadan ikinci yöneticinin e-postası birincinin defter satırına düşüp hiç gitmezdi (uuid, PII değil).
- **Alıcı:** o işletmenin `role='admin'` kullanıcıları (adres kırpılıp küçük harfle tekilleştirilir); kasiyer/garson/mutfak almaz. Adresler **`app_tenant`** havuzuyla `withTenant` içinde okunur — `cron_purger`'a yeni yetki verilmedi.
- **Asla almayanlar:** `complimentary`, `active`, silinmiş işletme; canlı `TENANT_ID` ayrıca atlanır (log + koşum başına bir Sentry olayı). Kilit e-postası yalnız `lock_reason='trial_expired'` ve `locked_at` son 24 sa (ertelenen kilitte e-posta yok).
- **Yeniden kuyruklama (K3.4 inceltmesi, security-review):** `sent` → `send()` hiç çağrılmaz · `failed` → ancak `last_queued_at` 6 saatten eskiyse (sağlayıcı arızasında 200/gün tavanını yememek için) · `dropped` + `queue_full` → yeniden denenir (geçici) · diğer `dropped` (kalıcı ret) → atlanır.
- Bildirim hatası süpürmeyi durdurmaz (kilitler + satırsız işletme kontrolü yine koşar; test var). Gönderici `disabled` iken üretici DB'ye hiç sorgu atmaz.

**Kalan [USER]/PR-0 adımları:** Brevo telefon doğrulaması (ilk gönderimden önce, ürün sahibi) · API anahtarı (ürün sahibi Brevo panelinde üretir, yalnız prod `api.env` + `pos-secrets.env`'e — depoya ve sohbete ASLA) · açma/tıklama izlemenin ücretsiz planda kapatılabildiğinin kontrolü (K7) · "Sent with Brevo" satırının gerçek gönderimde görülmesi · dört posta hizmetine teslim testi.

**Uygulama notu — PR-5 belge + duman aracı (2026-12-03):**
- **Duman testi aracı eklendi (`apps/api/scripts/email-smoke.ts`):** PR-5 kabul şartı (`#` parçası Brevo'dan geçince korunuyor mu) yalnız `signup.verify` şablonuyla ölçülebilir; ama kayıt kapalıyken bu şablonu gönderen hiçbir yol yoktu (saatlik süpürme yalnız `subscription.*` atar). Betik rastgele, hiçbir şeye karşılık gelmeyen bir belirteçle **bir** posta yollar; alıcı klavyeden okunur (argv/geçmiş/`ps`'e düşmez, geri basılmaz); `app_tenant` dışı rolü reddeder; defteri ≤ 4 dk izler, sonra boşaltır (`drain` tekrarları durdurduğu için önce izler). Anahtar `smoke:signup.verify:<uuid>`, `tenant_id` NULL; sınırlara (10/alıcı, 200/gün) sayılır. Yeni HTTP ucu yok.
- **Runbook:** `deploy.md` §3 (7 env satırı), §12.2 (2 sır satırı: `EMAIL_PROVIDER_API_KEY`, `SIGNUP_HMAC_PEPPER` — pepper **döndürülmez**), yeni **§14** (ayarlar, DNS as-built, DMARC takvimi, ilk açılış reçetesi `read -rs` ile, duman testi + 4 maddelik göz kontrolü, defter sorgusu, alarmlar, haftalık panel kontrolü, rotasyon/kapatma).
- **Kardeş #4'ten bilinçli sapma:** Brevo **aydınlatma taslağına eklenmedi** — taslak restoranın **müşterilerine** yönelik ve onların verisi Brevo'ya gitmez (K1). Brevo'nun ilgili kişisi abone işletmenin yöneticisi, veri sorumlusu platform → platformun abonelere vereceği ayrı metne (ADR-046 K3 sözleşme onayı) yazılır. Taslağa iç not + KVKK envanteri §2/§3/§5/§6 güncellendi.
- **DMARC:** K5.2'deki kök `_dmarc.restoranpos.org` yerine `_dmarc.posta` (`p=none`, rapor Brevo'ya) as-built kabul edildi; sıkılaştırma takvimi §14.2'de, ilk gerçek gönderim tarihinden sayılır.
- **Kalan (canlı, [USER] + ana context):** Brevo telefon doğrulaması + API anahtarı → `main` yayını (mig 077 canlıda olmalı) → §14.3 ilk açılış (restoran kapalıyken) → §14.4 duman testi → sonuç §14.4 kaydına. Geçmeden `SIGNUP_ENABLED=1` yok.

**Uygulama notu — PR-5 CANLI (2026-12-03):** Brevo telefon doğrulandı; anahtar `restoranpos-prod` **Restricted — yalnız Transactional email: All**, 1 yıl (2027-12-03). Yayın `20261203T082234Z-4230c25` (11:22 TR, `--servis-icinde`, ürün sahibinin onayı, restoran kapalı, yedek ✅, mig 077). §14.3 ilk açılış ✅ (`EMAIL_PROVIDER=brevo`, `[email]` satırı yok). **Duman testi ✅** — K7.3 sapmasının kabul şartı karşılandı: Brevo bağlantıları yönlendiriyor ama 302 hedefi `#` parçasını **birebir** taşıyor; DKIM/DMARC pass, gelen kutusu. Ayrıntı `deploy.md` §14.4 kaydı. **Yeni bulgular (ADR-055 PR-2'den önce):** (a) Brevo anahtarı **90 gün kullanılmazsa biter** → aylık duman testi (ayın 1'i hatırlatmasına 5. adım olarak eklendi, 2026-12-03) — kayıt kapalıyken başka gönderim yok; (b) Brevo `List-Unsubscribe` başlığı ekliyor (K7'deki "çıkma yok"un aksine) → alıcı basarsa adres engel listesine girebilir, `signup.verify` `dropped` olur — ADR-055 kararı; (c) "Sent with Brevo" satırı gözlenmedi. `SIGNUP_ENABLED` hâlâ yok (ADR-055 kodu yok).

### Sonuçlar

- (+) S1'in açılış kapısı (ADR-055 K9-4), S3'ün göndericisi ve ADR-053'ün ertelediği deneme bildirimi tek, küçük bir sözleşmeye (K4) bağlandı.
- (+) Belirteç hiçbir zaman diske/yedeğe düz yazılmaz; e-posta adresi log'a, Sentry'ye ve teslim defterine düz girmez; gönderim yanıt süresinden ayrık → varlık sızıntısı yok.
- (+) Yeni bağımlılık yok (yerleşik `fetch`); sağlayıcı değişimi tek dosya + DNS.
- (+) Gönderen alt alan adı + DMARC sahte "restoranpos" e-postalarına karşı da koruma kurar.
- (−) Yeni veri işleyen + yeni yurt dışı aktarım kalemi → hukukçu işi ve aydınlatma metni güncellemesi (K6 kod dışı ön koşul).
- (−) Bellek kuyruğu yeniden başlatmada bağlantılı e-postayı kaybedebilir; kullanıcı yeniden göndermek zorunda kalır (gece yayını, küçük pencere).
- (−) Geri dönen e-posta takibi başlangıçta elle (haftalık panel kontrolü).
- (−) Yeni sır, yeni RLS'siz tablo, DNS'te ürün sahibine bağımlı adımlar; DMARC sıkılaştırması takvimli bir ops işi.

### Kardeş artefakt checklist (Accepted olunca)

| # | Dosya | Ne değişecek |
|---|---|---|
| 1 | `docs/roadmap-v51-coklu-sube.md` | Katman 3 "E-posta doğrulama" satırı → ADR-056 |
| 2 | Bu dosya → ADR-053 "Kapsam dışı" + ADR-055 K4 | İleri-referans: deneme bildirimi ADR-056 K1/PR-4; S2 ADR'si = ADR-056 |
| 3 | `docs/compliance/kvkk-data-inventory.md` §2-3 | E-posta sağlayıcısı (veri işleyen, yer), `email_deliveries` (HMAC, 90 gün) |
| 4 | `docs/compliance/aydinlatma-metni-taslak.md` | Aktarım bölümüne sağlayıcı — hukukçu onayına |
| 5 | `docs/ops/deploy.md` §3 + §12.2 | `EMAIL_*` env satırları, sır satırı, `pos-secrets.env` 8 satır, e-posta bölümü (PR-5) |
| 6 | `.claude/memory/scratchpad.md` | S1-S6 açık soruları · K9.2 S3'e bağlayıcı kısıt · PR-0 ölçümleri |
| 7 | `CLAUDE.md` | **Değişiklik yok** (stack satırı aynı; yeni bağımlılık yok — kasten kayda geçirilir) |

<!-- ADR-056 ACCEPTED 2026-12-02 (S1 Brevo — kart yok, "Sent with Brevo" kabul; S2 "Restoran POS"; S3 ürün sahibi DNS; S4 YALNIZ ÜCRETSİZ, ücretliye her tutarda sorulur; S5 3 gün önce + kilit sabahı; S6 destek adresi; migration ilk boş numara ≈078) · PROPOSED (2026-12-01) — ADR-046 K3-S2 e-posta doğrulama + işlemsel e-posta altyapısı; ADR-055 K9-4 kapısı, S3 göndericisi, ADR-053'ün ertelediği deneme bildirimi. Ölçüm: e-posta kütüphanesi/göndericisi 0 (package.json + apps/api/src grep); API'de giden HTTP çağrısı yok (yalnız @sentry/node), Node 22 fetch; pino redaksiyonu yol tabanlı (req.body SENSITIVE_BODY_KEYS, err.config.data) — uygulamanın kendi log alanını maskelemez, EMAIL_RE yalnız Sentry deepRedact'te; sırlar api.env + pos-secrets.env (7 satır), §12.2 envanteri; WEB_ORIGIN env'de (bağlantılar oradan, Host'tan asla); SUPPORT_EMAIL/SUPPORT_PHONE zaten var (subscription.ts:38-39) → Reply-To; DNS Namecheap BasicDNS, ürün sahibinde, nameserver'a dokunma (2026-07-18 olayı), MX/TXT Doğrulanmamış; UFW 22/80/443, Hetzner giden 25 Doğrulanmamış (SMTP kullanılmadığı için karar bağımsız); audit allow-list PII'siz, tenant_id NULL yazılamaz; API'de i18n kataloğu yok; PATCH /users/:id yönetici e-postayı doğrulamasız değiştirir (user.ts:43-53); aydınlatma taslağı m.9 standart sözleşme çerçevesi, sağlayıcı listede yok; migration 077. K1 yalnız işlemsel, kapalı şablon listesi (signup.verify, signup.contactUs, signup.welcome, owner.newSignup, subscription.trialEnding, subscription.locked; S3 yerleri), pazarlama yok (6563/İYS muafiyeti Doğrulanmamış→hukukçu), restoran müşterilerine e-posta yok. K2 sağlayıcı: AB'de veri tutan HTTPS API, öneri Brevo, yedek Amazon SES eu-central-1 (Mailjet eşdeğer), Postmark/Resend red (ek ABD aktarımı), kendi SMTP red, TR sağlayıcı red, kişisel hesap red; SDK/nodemailer yok; PR-0 teslim testi dört posta hizmeti ile kesinleşir; fiyatlar Doğrulanmamış. K3 bellek kuyruğu (500, eşzamanlılık 2, yanıttan sonra) + PII'siz email_deliveries defteri (idempotency_key tekil, recipient_hmac SIGNUP_HMAC_PEPPER + 'email:' öneki, tenant_id nullable, status, error_code, 90 gün), RLS'siz: app_tenant SELECT/INSERT/UPDATE, cron_purger SELECT/DELETE, app_signup hiç, bekçi satırı; tam DB outbox red (belirteç düz metin yedeğe girer), eşzamanlı red (zamanlama sızıntısı); yeniden başlatmada bağlantılı ileti kaybı → kullanıcı yeniden gönderir, sistem iletileri üretici tarafından yeniden kuyruğa. K4 send({template,to,vars,idempotencyKey,tenantId}) asla throw etmez → queued|duplicate|rate_limited|disabled; şablon başına zod değişkenleri; URL WEB_ORIGIN'den; anahtarlar PII'siz; 10 sn zaman aşımı, yalnız ağ/429/5xx'te 3 deneme; EMAIL_PROVIDER brevo|ses|fake|disabled, prod'da fake→disabled, eksik ayar API'yi düşürmez ama SIGNUP_ENABLED=1 iken kayıt 404. K5 gönderen posta.restoranpos.org, bildirim@ adresi, Reply-To SUPPORT_EMAIL, EMAIL_OWNER_NOTIFY_TO; DKIM + SPF -all + Return-Path + DMARC p=none→4 hafta→quarantine→reject ayrı karar; ana alana spf -all (e-posta yoksa). K6 sağlayıcı yeni veri işleyen, AB → Hetzner ile aynı m.9 kategorisi (Doğrulanmamış→hukukçu); belirteç ≥128 bit, SHA-256, tek kullanımlık, # parçasında, POST ile tüketim (bağlantı tarayıcıları tüketmez), kayıt 24 sa, sıfırlama S3 (öneri ≤60 dk); log yalnız template/key/status/error_code; alıcı başına 10/24 sa, küresel 200/gün; EMAIL_PROVIDER_API_KEY §12.2. K7 Türkçe katalog email.<şablon>.<parça>, düz metin + sade HTML, harici kaynak yok, HTML kaçış, izleme pikseli ve bağlantı izleme kapalı, abonelikten çıkma yok. K8 webhook yok (sağlayıcı engel listesi), tetik geri dönme >%2 ya da şikâyet; Sentry alarmları; günlük özet; yeni denetim olayı yok. K9 e-posta değişikliği S3'ün; doğrulamasız yönetici e-posta değişikliği S3 canlıdan önce kapanmalı (bağlayıcı). Alternatifler A-H. PR-0 ölçüm+hesap [USER], PR-1 arayüz+defter+kuyruk (mig 077), PR-2 bağdaştırıcı, PR-3 şablonlar (turkish-ux), PR-4 abonelik bildirimleri, PR-5 DNS+runbook+envanter [USER]. Sorular S1 sağlayıcı Brevo · S2 gönderen adı/adres + yanıt destek adresine · S3 DNS'i ürün sahibi ekler · S4 bütçe ücretsiz, ~20 avroya kadar sormadan · S5 deneme bitiyor: 3 gün önce + kilit sabahı · S6 kayıt bildirimi destek adresine. -->


