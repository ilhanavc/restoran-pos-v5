## ADR-061: Self-servis şifre sıfırlama (ADR-046 K3-S3) — bütün kullanıcılar, e-posta bağlantısıyla; yönetici e-postası yalnız yeni adres onaylanınca değişir

- **Durum**: Accepted (2026-12-24, ürün sahibi; S1 öneriden sapma: **bütün kullanıcılar**)
- **Tarih**: 2026-12-24
- **İlişki**: **ADR-046 K3-S3** (kalem) + **K10 S3 satırı** (tek kullanımlık kısa ömürlü bağlantı · tüm oturumların iptali · var/yok sızdırmayan aynı yanıt · e-posta değişikliği bu yolun parçası) · **ADR-056 K6.3** (belirteç kuralları), **K9.2** (🔴 bağlayıcı: doğrulamasız yönetici e-posta değişikliği S3 canlıya çıkmadan kapanır) · **ADR-055 K9** (herkese açık kayıttan önce S3 şart) · **ADR-042 K2** (belirteçte tenant öneki) · **ADR-041** (force-RLS) · ADR-002 §10 (kullanıcı yaşam döngüsü), §14 (rate limit) · ADR-053 K3.3 (kilitli hesap) · **ADR-011 §11.2'nin yerine geçer** ("müdürü ara" bilgi kutusu; oradaki "Password Reset Email Akışı (ADR-X)" budur)
- **Bu ADR ne DEĞİL:** 2FA (**S9**) · unutulan işletme kodunun hatırlatılması (hoş geldin e-postasında yazar; destek) · mobil uygulama içinde ayrı sıfırlama ekranı (uygulama web sayfasını açar, K6).

### Kapsam kapısı (ADR-046 K4)

v3'te yok · K3 listesinde **S3** · "hedef değil"de yok · PUSULA Katman 3'te sırası geldi → kapsamda.

### Bağlam (kodda tespit, 2026-12-24)

| # | Bulgu | Kaynak |
|---|---|---|
| a | "Şifremi unuttum" hiçbir API çağırmıyor, "yöneticinize başvurun" diyor. Satılan üründe yönetici müşterinin kendisi: şifresini unutursa hesaba dönüş yolu yok | `apps/web/src/features/auth/ForgotPasswordModal.tsx` |
| b | Yönetici, personelin şifresini zaten sıfırlayabiliyor; bu işlem hedefin bütün refresh belirteçlerini siler, canlı bağlantılarını düşürür | `apps/api/src/routes/users.ts` `PATCH /:id/password` |
| c | 🔴 `PATCH /users/:id` her kullanıcının (kendisi dahil) e-postasını **doğrulamasız** değiştiriyor | aynı dosya, `PATCH /:id` |
| d | E-posta göndericisi canlı; bağlantıyı `WEB_ORIGIN`'den kurar, alıcı başına 10/24 sa sınırlar, belirteci deftere yazmaz. Şablon yeri ayrılmış: `password.reset` · `email.changeConfirm` · `email.changedNotice` | ADR-056 K1.1, `apps/api/src/email/` |
| e | Refresh belirteci tenant'ı kendi önekinde taşır (`rt1_<tenant>_<sır>`) → oturumsuz istek, RLS'i aşan yeni bir rol olmadan doğru işletmede aranır | `apps/api/src/auth/tenantResolution.ts` |
| f | E-posta tekilliği işletme başınadır; aynı adres iki işletmede iki ayrı hesaptır | mig 003 |

### K1 — Kim sıfırlayabilir: e-postası olan bütün kullanıcılar (ürün sahibi, S1)

Rol ayrımı yok. Yöneticinin personele şifre vermesi (bulgu b) aynen kalır: e-postası gerçek olmayan personelin yolu odur.

**Bunun getirdiği şart:** personel e-postası artık yalnız giriş adı değil, **hesap kurtarma kanalıdır**. Bu yüzden kullanıcı ekleme/düzenleme ekranı "gerçek ve kişinin kendisine ait bir adres yazın; şifre yenileme bağlantısı buraya gider" der. Yöneticinin personel e-postasını doğrudan değiştirmesi serbest kalır (yönetici zaten şifresini de verebiliyor → yeni bir güç doğmaz), ama değişiklik o kullanıcının bekleyen bağlantılarını siler.

### K2 — Sıfırlama akışı

1. **İstek** `POST /auth/password-reset/request` `{ tenantSlug?, email }`. İşletme çözümü girişle aynı (`resolveTenantFromSlug`).
2. **Sızdırmazlık:** girdi biçimi ve hız sınırı geçince **her durumda aynı `202`**; hesap araması, belirteç yazımı ve gönderim **yanıttan sonra** çalışır → yanıt içeriği de süresi de hesabın varlığına bağlı olamaz.
3. **E-posta** `password.reset`: işletme adı + `https://<WEB_ORIGIN>/sifre-yenile#<belirteç>`. Ömür **60 dakika**, tek kullanımlık, yeni istek eskisini geçersiz kılar.
4. **Tamamlama** `POST /auth/password-reset/confirm` `{ token, newPassword }` (en az 10 karakter, bugünkü kural). Önce belirteç ucuz bir okumayla sınanır, sonra bcrypt (transaction **dışında**), sonra **tek transaction**: belirteç satırı `DELETE … RETURNING` ile tüketilir (yarışta yalnız biri kazanır) → şifre yazılır → kullanıcının tüm refresh belirteçleri **ve** bekleyen diğer hesap bağlantıları silinir → denetim izi. Sonra canlı bağlantılar düşürülür.
5. Geçersiz, süresi dolmuş, kullanılmış ve başka amaçlı belirteç **aynı** hatayı alır. Otomatik giriş **yapılmaz**; kullanıcı yeni şifresiyle girer.
6. **Kilitli hesapta çalışır** (ADR-053): ödeme yapacak yönetici içeri girebilmelidir.

### K3 — Yönetici e-postası yalnız yeni adres onaylanınca değişir (ADR-056 K9)

1. `PATCH /users/:id`, hedef **admin** iken **farklı** bir e-posta taşıyorsa `409 USER_EMAIL_CHANGE_REQUIRES_CONFIRMATION`. Aynı adres (harf farkı dahil) ve personel hedefi bugünkü gibi geçer.
2. **İstek** `POST /users/me/email-change` `{ newEmail, currentPassword }` — yönetici **yalnız kendi** adresini değiştirir (denetim izinde kim olduğu hep bellidir; kutusuna ulaşamayan yöneticiye diğer yönetici yeni şifre verir). Kendi şifresi sorulur → açık kalmış bir oturum tek başına yetmez. Yeni adres işletmede kullanılıyorsa 409.
3. Yeni adrese `email.changeConfirm` gider: `/e-posta-onayla#<belirteç>`, ömür 24 saat, tek kullanımlık. **Tıklanana dek `users.email` eski adrestir** → giriş de sıfırlama bağlantısı da eski adreste kalır (K9.2 kendiliğinden sağlanır).
4. **Tamamlama** `POST /auth/email-change/confirm` `{ token }`, sayfadaki düğmeyle: adres değişir, kullanıcının tüm oturumları ve diğer bağlantıları silinir, denetim izi yazılır, **eski adrese** `email.changedNotice` gider ("siz yapmadıysanız bu e-postayı yanıtlayın").
5. Bir kullanıcının şifresi ya da e-postası hangi yoldan değişirse değişsin bekleyen bağlantıları silinir.

### K4 — Belirteç ve tablo (mig 083, additive)

- Biçim `<amaç>1_<32 hex tenant>_<43 karakter base64url>` (256 bit `randomBytes`); amaç `pr` | `ec`. Önek yalnız **nereye bakılacağını** seçer; yetki, dizgenin tamamının SHA-256 özetinin o işletmede bulunmasıdır (ADR-042 K2).
- Tablo `account_link_tokens`: `id`, `tenant_id`, `user_id`, `purpose` (CHECK), `token_hash` (UNIQUE), `new_email` (yalnız `ec`; CHECK), `expires_at`, `created_at`. Kullanıcı + amaç başına **tek** satır (UNIQUE). `(user_id, tenant_id)` → `users` `ON DELETE CASCADE`.
- **force-RLS**; `app_tenant` SELECT/INSERT/UPDATE/DELETE (yeni istek eskisinin üstüne yazar); `cron_purger` SELECT/DELETE; `app_signup` ve `app_admin` hiç; `ops_readonly` `token_hash` ile `new_email`'i göremez. Süresi dolan satırı gece temizliği siler.
- Yeni rol, `SECURITY DEFINER` fonksiyon, sır ya da ortam değişkeni **yok**.

### K5 — Kötüye kullanım ve gözlem

- Taban `/auth` kovasına ek: istek IP başına **5/sa, 20/gün**; IP + işletme + kanonik e-posta başına **3/sa, 8/gün** (hesap var mı bakılmaksızın sayılır; IP anahtarda olduğu için adresi bilen biri gerçek kullanıcıyı kilitleyemez); her iki tamamlama ucu IP başına **20/sa**; e-posta değişikliği isteği kullanıcı başına **5/sa**, işletme başına **10/gün** (küresel günlük 200 e-postayı tek işletme tüketemesin). Anahtar uzunlukları kırpılır (S139 C-1).
- **Önce gönderim, sonra kayıt:** e-posta kuyruğa kabul edilmezse (günlük sınırlar) eski bağlantı geçerli kalır. Kayıt anında kullanıcı satırı kilitlenir ve şifre/e-posta/rol bu arada değiştiyse bağlantı yazılmaz. Rol değişince de bekleyen bağlantılar silinir.
- `email.changedNotice` alıcı başına 10/gün sınırından **muaftır** (ADR-056 K6.5'e ikinci istisna): saldırgan önce kotayı doldurup uyarıyı susturamasın.
- E-posta gönderimi kapalıysa istek uçları **herkese aynı** `503 EMAIL_UNAVAILABLE`; ekran destek iletişimini gösterir. Bağlantı gelmeyecekken "gönderdik" denmez.
- Denetim izi: mevcut `user.updated` (`changed_fields: ['password']` / `['email']`) + izinli yeni alan `via: 'email_link'`. Adres ve belirteç ne ize ne log'a yazılır.

### K6 — Ekranlar (web)

- Yeni açık sayfa `/sifremi-unuttum` (bilgi penceresinin yerine geçer): işletme kodu ve e-posta, giriş formunda yazılandan dolu gelir → "Bağlantı gönder" → "Bu bilgilerle bir hesap varsa bağlantıyı gönderdik. Gelmediyse işletme kodunu ve adresi kontrol edin **ya da yöneticinizden yeni şifre isteyin.**"
- Mobil giriş ekranındaki "yöneticine başvur" satırı bu sayfayı telefonun tarayıcısında açan bir bağlantı olur; e-posta adresi adrese **yazılmaz**.
- `/sifre-yenile` ve `/e-posta-onayla`: `/kayit/dogrula` emsali; belirteç adres çubuğundan hemen temizlenir; sayfanın açılması belirteci **tüketmez**.
- Kullanıcılar ekranı: K1'deki ipucu metni; yönetici satırlarında e-posta alanı salt okunur; kendi satırında "E-postayı değiştir" penceresi (yeni adres + kendi şifreniz).

### Kabul edilen artık riskler

- Erişim belirteci (access) sıfırlamadan sonra en çok **30 dakika** daha geçerlidir (ADR-002 §10.8, bugünkü davranış).
- Ele geçirilmiş bir yönetici oturumu bugün olduğu gibi **yeni bir yönetici hesabı açabilir** ya da başka yöneticinin şifresini değiştirebilir. Bu ADR bunu büyütmez ama kapatmaz da → **S9 (2FA) ADR'sine bağlayıcı girdi**. → **ADR-062 K5** kapatır (kendi şifresi sorulur).
- Kayıtlı adresler **doğrulanmadan** kurtarma kanalı olur; `email_verified_at` kolonu eklenmedi. Uydurma bir adresin alan adı gerçekten başkasına aitse, o kullanıcı "şifremi unuttum" dediğinde bağlantı yabancıya gider. Azaltanlar: isteyen kayıtlı adresi kendisi yazmalı, süre 1 saat, yayından önce kendi işletmemizdeki adresler gözden geçirilir (PR sırası 4).
- Farklı IP'lerden gelen istekler bir adresin günlük 10 e-posta hakkını doldurabilir; o gün yeni bağlantı gitmez (ekran bunu söylemez). Son gelen bağlantı 1 saat geçerlidir, yönetici ya da destek yolu açık kalır.

### Alternatifler

- **A — Yalnız yönetici sıfırlasın:** taslağın önerisiydi (personel adresi gerçek olmayabilir). Ürün sahibi bütün kullanıcıları seçti; kalan risk "artık riskler"de.
- **B — Bağlantı yerine 6 haneli kod:** Red: tahmin edilebilir, ek deneme sayacı ister.
- **C — Durumsuz imzalı bağlantı (JWT, tablosuz):** Red: tek kullanım ve "yenisi eskisini iptal eder" sağlanamaz.
- **D — E-postayı hemen değiştirip eski adrese haber vermek:** Red: yanlış yazılan adres yöneticiyi kilitler; K9.2 ihlali.

### Uygulama PR'ları

1. **PR-1 API:** mig 083 + shared-types + üç şablon + dört uç + `PATCH` kısıtı + gece temizliği. `db-migration-guard` + `security-reviewer`. Testler: aynı yanıt (var/yok/yanlış kod/e-postasız), tek kullanım yarışı, süre dolması, amaç karıştırma, çapraz işletme, oturum iptali, kilitli hesap, 503.
2. **PR-2 Web:** ekranlar + i18n. `hci-reviewer` + `turkish-ux-reviewer`. E2E: iste → bağlantı → yeni şifreyle giriş.
3. **PR-3 Mobil:** giriş ekranındaki bağlantı; web sayfası canlıya çıktıktan **sonra** OTA (onayla).
4. **Yayın:** PR-1 + PR-2 **birlikte**, ürün sahibi onayıyla. Önce kendi işletmemizdeki kullanıcı e-postaları gözden geçirilir (gerçek olmayanlar düzeltilir), sonra gerçek kutuyla bir sıfırlama denemesi yapılır.

### Ürün sahibi kararları (2026-12-24)

| # | Soru | Karar |
|---|---|---|
| **S1** | Şifresini e-postayla kimler yenileyebilsin? | ⚠️ **Öneriden sapma: bütün kullanıcılar** (öneri "yalnız yönetici"ydi) |
| **S2** | Bağlantı ne kadar geçerli? | 1 saat, bir kez |
| **S3** | Yönetici e-postası değişirken kendi şifresi + yeni adresteki bağlantı? | Evet, ikisi de |

### Sonuçlar

- (+) Müşteri bize, personel de yöneticiye ulaşmadan hesabına döner; ADR-055 K9 satır 9 kapanır.
- (+) Bugün canlıda olan doğrulamasız yönetici e-posta değişikliği (bulgu c) kapanır.
- (−) Yönetici e-postasını düzeltmek artık iki adım ister.
- (−) Erişemediği bir kutuya bağlı yönetici ve unutulan işletme kodu hâlâ destek işidir.

### Kardeş artefakt checklist

- [x] ADR-011 §11.2 ve §14 satır 2, ADR-002 "Şifre sıfırlama" maddesi: "ADR-061 ile değişti" notu
- [x] PUSULA satır 34 ve 129 · `docs/context-anchor.md` §4 "Hibrit şifre reset"
- [ ] `docs/ops/deploy.md`: yayın sonrası deneme adımı · `packages/db/src/ops-readonly.ts` sınıflandırması
- [ ] Aydınlatma metni taslağı: "hesap güvenliği e-postaları" amacı geçiyor mu, avukat listesine
