## ADR-062: İki adımlı doğrulama — 2FA (ADR-046 K3-S9) — yönetici hesaplarında doğrulama uygulaması + kurtarma kodları; hassas işlemlerde kod yeniden sorulur

- **Durum**: Proposed
- **Tarih**: 2026-12-24
- **İlişki**: **ADR-046 K3-S9** (kalem; "zorunluluk kapsamı kendi ADR'sinde") + **K10 S9 satırı** (öneri: restoran yöneticisi için zorunlu; platform yöneticisi S6 için **kesin** zorunlu) · **ADR-055 K9 satır 10** (açık kayıt kapısı) · **ADR-061** ("artık riskler": ele geçirilmiş yönetici oturumu yeni yönetici açabiliyor → **bağlayıcı girdi**, K5 kapatır) · ADR-002 (giriş, refresh, rate limit) · ADR-041 (force-RLS) · ADR-042 K2 (belirteçte tenant öneki) · ADR-050 (sır envanteri) · ADR-053 K3.3 (kilitli hesap) · ADR-056 K1 (kapalı şablon listesi)
- **Bu ADR ne DEĞİL:** platform yönetim ekranının girişi (**S6** kendi ADR'sinde; oradaki 2FA istisnasızdır) · garson/kasiyer/mutfak için 2FA · PIN ile hızlı giriş · SMS ya da WhatsApp kodu · parolasız giriş (passkey; Alternatifler C).

### Kapsam kapısı (ADR-046 K4)

v3'te yok · K3 listesinde **S9** · "hedef değil"de yok · PUSULA Katman 3'te sırası geldi (S3 canlıda; S5 mali müşaviri bekliyor) → kapsamda.

### Bağlam

| # | Bulgu | Kaynak |
|---|---|---|
| a | Giriş tek adım: işletme kodu + e-posta + şifre. Doğruysa 30 dk'lık erişim ve 30 gün kayan yenileme belirteci verilir | Kodda tespit: `apps/api/src/routes/auth.ts` `/login`, `auth/refresh.ts` |
| b | Yönetici oturumu **ek doğrulama olmadan** yeni yönetici açabilir, birini yönetici yapabilir, başka yöneticinin şifresini değiştirebilir | Kodda tespit: `apps/api/src/routes/users.ts` |
| c | 🔴 Referans restoranda 2 yönetici + 4 garson var, **kasiyer hesabı yok**. Son 14 günde 163 ödemenin tamamı **tek yönetici hesabıyla** alındı → kasa bilgisayarı yönetici hesabıyla çalışıyor | Canlı ölçüm, 2026-12-24, `ops`, yalnız sayılar |
| d | Şifre yenileme bağlantısı e-postaya gider (ADR-061) → e-posta kutusunu ele geçiren şifreyi de alır; ikinci adım **aynı kutuya** giden bir kod olursa bu saldırgana karşı işe yaramaz | ADR-061 K2 |
| e | Depoda TOTP ya da karekod kütüphanesi yok | Kodda tespit: `package.json`'lar |

**(c)'nin sonucu:** zorunluluk yanlış tasarlanırsa telefonu yanında olmayan bir yönetici servis ortasında kasaya giremez. K4 bunu bağlayıcı kurala çevirir.

### K1 — Kim: yalnız `admin`

Diğer rollere **sunulmaz** (isteğe bağlı da değil): paylaşılan kasa/mutfak cihazında kişisel telefon şartı işi durdurur, kazandırdığı koruma düşüktür. Yönetici olmayan birine 2FA tanımlıyken rolü düşerse kayıt silinir.

### K2 — Yöntem: doğrulama uygulaması (TOTP) + 10 kurtarma kodu

1. Standart TOTP (RFC 6238: SHA-1, 6 hane, 30 sn, ±1 adım). Google/Microsoft Authenticator, telefonların kendi şifre uygulamaları çalışır. Ücretsiz; dış hizmet, SMS ve telefon numarası **yok**.
2. Hesap `node:crypto` ile yazılır ve RFC test vektörleriyle sınanır; yeni sunucu bağımlılığı yok. Karekod **tarayıcıda** çizilir; sır dış bir karekod hizmetine asla gitmez. Karekodun altında elle yazılacak anahtar da gösterilir.
3. Kod **bir kez** geçer: son kabul edilen zaman adımı saklanır, aynı ya da daha eski adım reddedilir.
4. Kurulum, ilk doğru kod girilince tamamlanır. O anda **10 kurtarma kodu** bir kez gösterilir (indir / yazdır); sunucuda yalnız özetleri durur, her biri tek kullanımlıktır. Üç koddan az kalınca ekranda uyarı çıkar.

### K3 — Giriş akışı

1. Şifre doğru ve 2FA açıksa oturum **verilmez**; `403 AUTH_MFA_REQUIRED` + 5 dakikalık imzalı ara belirteç döner (yalnız ikinci adımda geçer, şifre değişince ölür). 401 kullanılmaz: istemciler 401'de oturum yenilemeye kalkar.
2. `POST /auth/mfa/verify` `{ challenge, code | recoveryCode, trustDevice }` → bugünkü girişle aynı oturum yanıtı.
3. **"Bu cihazda 30 gün sorma":** HttpOnly çerezde rastgele cihaz belirteci (`td1_<tenant>_<sır>`), veritabanında yalnız özeti. Şifre ya da 2FA değişince bütün güvenilir cihazlar düşer. Şifre her girişte yine sorulur.
4. Mobil uygulama aynı iki adımı gösterir. Eski mobil sürüm yöneticiye "güncelleyin" anlamına gelen genel hatayı verir; garson girişi **hiç değişmez**.
5. **Şifre yenileme (ADR-061) 2FA'yı kaldırmaz.** Yeni şifreyle girişte kod yine sorulur.

### K4 — Zorunluluk ve servis güvencesi (bağlayıcı)

1. **Yeni işletmeler:** yönetici ilk girişten sonra **7 gün** içinde kurar; süre boyunca ekranda hatırlatma şeridi. Süre dolunca **bir sonraki girişte** kurulum ekranı gelir, kurmadan devam edilemez.
2. **Referans restoran:** özellik isteğe bağlı açılır. Zorunluluk tarihi ürün sahibinin ayrı onayıyla konur; ön koşulu kasanın **kasiyer** hesabına geçmesi ya da kasa bilgisayarının güvenilir cihaz yapılmasıdır.
3. 🔴 **Servis kesilmez:** zorunluluk yalnız **yeni girişte** uygulanır. Açık oturum hiçbir zaman 2FA yüzünden kapatılmaz; sipariş, ödeme ve baskı uçları kod **sormaz**.
4. Kilitli işletmede (ADR-053) kurulum ve giriş çalışır.

### K5 — Hassas işlemlerde kod yeniden sorulur

Açık bir yönetici ekranı tek başına şunları yapamaz; 2FA'sı olan yöneticiden **o anki kod**, henüz kurmamış olandan **kendi şifresi** istenir:

- yönetici hesabı açmak ya da birini yönetici yapmak · başka bir yöneticinin şifresini değiştirmek, rolünü düşürmek ya da onu silmek · kendi e-postasını değiştirmek (ADR-061 K3 üstüne) · 2FA'yı kapatmak, kurtarma kodlarını yenilemek, başka yöneticinin 2FA'sını sıfırlamak

Garson/kasiyer yönetimi, menü, rapor, ayarlar **etkilenmez**. Sonuç: kasada açık kalan yönetici oturumu kalıcı hesap ele geçirmeye dönüşemez (ADR-061 artık riski kapanır).

### K6 — Telefon kaybolursa

1. Kurtarma kodu ile girilir, 2FA yeni telefonda yeniden kurulur.
2. Kod da yoksa **aynı işletmenin diğer yöneticisi** Kullanıcılar ekranından sıfırlar (K5 koduyla).
3. O da yoksa **destek**: ops betiği (`scripts/mfa-reset.ts`, yalnız `migrator`, işletme + e-posta + gerekçe ister). Kimlik doğrulama yordamı `deploy.md`'ye yazılır: kayıtlı e-postadan gelen istek **tek başına yetmez** (bulgu d); ikinci bir kanaldan geri arama şarttır.
4. Her sıfırlama, kapatma ve kurtarma kodu kullanımı: denetim izi + hesabın e-postasına bildirim. Şablon `account.mfaNotice` (ADR-056 K1 listesine ek; alıcı sınırından muaf, ADR-061 `email.changedNotice` gerekçesi).

### K7 — Veri ve sır (mig 084, additive)

- `user_mfa`: `(tenant_id, user_id)` birincil anahtar, şifreli sır, `key_id`, `confirmed_at`, `last_used_step`. `user_mfa_recovery_codes` ve `trusted_devices`: yalnız SHA-256 özet. Üçü de force-RLS, komut başına politika, `users`'a `ON DELETE CASCADE`; `app_signup`, `app_admin`, `ops_readonly` **hiç** görmez; süresi dolan cihazları gece temizliği siler.
- TOTP sırrı özetlenemez (kod üretmek için gerekir) → **AES-256-GCM** ile şifreli durur; anahtar yalnız `api.env`'de: `MFA_ENC_KEY` (**yeni sır**, ADR-050 envanterine). Saatlik yedek tek başına sırları açmaz. `key_id` sayesinde anahtar, eskisi okunmaya devam ederken değiştirilebilir.
- **Anahtar yok ya da bozuksa API yine açılır** (öncelik: restoranın servisi) + Sentry alarmı: yeni kurulum kapanır, zorunluluk askıya alınır, 2FA'lı yönetici **kurtarma koduyla** girebilir; kod sorulmadan içeri **alınmaz**.
- Yeni denetim olayları: `user.mfa_enabled`, `user.mfa_disabled`, `user.mfa_recovery_used`. Kod, sır ve belirteç ne ize ne log'a yazılır.

### K8 — Kötüye kullanım

- `/auth/mfa/verify`: kullanıcı başına **5 yanlış / 15 dk** (doğru şifre olmadan bu adıma gelinemez → yabancı kullanıcıyı kilitleyemez) + IP başına 30/15 dk. Sayaç bellek içi; yeniden başlatmada sıfırlanır (mevcut giriş kovalarıyla aynı kabul).
- `AUTH_MFA_REQUIRED` şifrenin doğru olduğunu belli eder; iki adımlı her girişte kaçınılmaz, kabul.

### Kabul edilen artık riskler

- Kullanıcıyı sahte siteye çekip kodu anında kullanan saldırı (TOTP oltalamaya dayanıklı değildir).
- Güvenilir cihazın kendisi ele geçirilirse 30 gün boyunca yalnız şifre sorulur; K5 yine korur.
- Referans restoranda kasa yönetici hesabıyla kaldığı sürece kasadaki kişi menü, fiyat ve raporlara erişir; 2FA bunu çözmez, **kasiyer hesabı** çözer.

### Alternatifler

- **A — E-postaya giden kod:** kurulum gerektirmez, telefonda uygulama istemez. Red (öneri): bulgu d — e-posta kutusunu ele geçiren şifreyi de kodu da alır; ayrıca e-posta gecikirse ya da günlük 200 sınırı dolarsa yönetici giremez.
- **B — SMS:** Red: ücretli, telefon numarası toplama (KVKK), SIM taşıma saldırısı.
- **C — Passkey:** en güvenlisi ve oltalamaya dayanıklı, ama paylaşılan kasa bilgisayarı + telefon karışımında kurulumu ve kaybı teknik bilgisi az kullanıcı için zor. Red değil, **sonraya**: tablo buna engel değildir.
- **D — Herkese zorunlu:** Red: K1.

### Uygulama PR'ları

1. **PR-1 Sunucu:** mig 084, TOTP, giriş ikinci adımı, kurtarma kodu, güvenilir cihaz, K5 kapısı. `db-migration-guard` + `security-reviewer`.
2. **PR-2 Web:** kurulum sihirbazı, giriş ikinci adımı, kurtarma kodları, Kullanıcılar ekranında sıfırlama. `hci-reviewer` + `turkish-ux-reviewer`.
3. **PR-3 Mobil:** girişte kod adımı (OTA, sunucudan **önce** gönderilir: eski sunucuda zararsız).
4. **PR-4 Zorunluluk + destek:** 7 günlük süre, hatırlatma şeridi, `mfa-reset.ts`, `deploy.md` yordamı, ADR-055 K9 satır 10 → ✅.
5. **Yayın:** `MFA_ENC_KEY` sunucuda üretilir (ürün sahibi onayı); önce referans restoranda bir yönetici gönüllü kurar.

### Ürün sahibine sorular (Accepted için cevap şart)

- **S1 — İkinci adımda kod nereden gelsin?** Öneri: **telefondaki doğrulama uygulaması.** Ücretsizdir, internet kesilse de kod üretir, e-postası çalınan kişiyi de korur.
- **S2 — Yeni müşterilerde yönetici için zorunlu olsun mu?** Öneri: **evet, 7 gün süre tanıyarak.** İlk gün ürünü denemesine engel olmaz.
- **S3 — "Bu cihazda 30 gün sorma" seçeneği olsun mu?** Öneri: **evet.** Kasa bilgisayarında her girişte telefon aranmaz.
- **S4 — Kendi restoranınızda ne zaman zorunlu olsun?** Öneri: **önce isteğe bağlı**; kasayı kasiyer hesabına geçirdikten sonra tarih koyarız.

### Sonuçlar

- (+) Şifresi çalınan ya da tahmin edilen yönetici hesabına girilemez; ADR-055 K9 satır 10 ve ADR-061 artık riski kapanır.
- (+) Aylık ücret, dış hizmet ve yeni kişisel veri yok.
- (−) Yeni bir platform sırrı (`MFA_ENC_KEY`): kaybı bütün yöneticilere yeniden kurulum demektir.
- (−) Telefonunu ve kodlarını kaybeden tek yönetici destek işidir.

### Kardeş artefakt checklist (Accepted olunca)

- [ ] ADR-055 K9 satır 10 · ADR-056 K1 şablon listesi · ADR-061 "artık riskler" notu · ADR-002 ve ADR-011 §14'teki 2FA backlog satırları
- [ ] `docs/ops/deploy.md` §12.2 sır envanteri + `pos-secrets.env` · destek kimlik doğrulama yordamı
- [ ] PUSULA satır 129 · `docs/domain/glossary.md`: "iki adımlı doğrulama", "kurtarma kodu", "güvenilir cihaz"
- [ ] Aydınlatma metni taslağı: 2FA verisi (telefon numarası **toplanmaz**) avukat listesine
