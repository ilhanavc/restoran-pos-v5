## ADR-062: İki adımlı doğrulama (ADR-046 K3-S9) — yönetici isterse açar; kod e-postayla gelir; kalıcı yetki veren işlemlerde şifre yeniden sorulur

- **Durum**: Accepted (2026-12-24, ürün sahibi; S1 ve S2 öneriden sapma)
- **Tarih**: 2026-12-24
- **İlişki**: **ADR-046 K3-S9** (kalem; "zorunluluk kapsamı kendi ADR'sinde") + **K10 S9 satırı** (restoran yöneticisi için zorunluluk **öneriydi**, seçilmedi; platform yöneticisi S6 için **kesin zorunluluk değişmez**) · **ADR-055 K9 satır 10** (açık kayıt kapısı) · **ADR-061** ("artık riskler" → bağlayıcı girdi, K5 kapatır; belirteç deseni K4) · ADR-056 (gönderici, sınırlar, kapalı şablon listesi) · ADR-002 (giriş, rate limit) · ADR-041 (force-RLS) · ADR-042 K2 · ADR-053 K3.3 (kilitli hesap)
- **Bu ADR ne DEĞİL:** platform yönetim ekranının girişi (**S6** kendi ADR'sinde; orada e-posta kodu yeterli sayılmaz, bulgu d) · garson/kasiyer/mutfak için ikinci adım · PIN ile giriş · SMS · passkey.

### Kapsam kapısı (ADR-046 K4)

v3'te yok · K3 listesinde **S9** · "hedef değil"de yok · PUSULA Katman 3'te sırası geldi (S3 canlıda; S5 mali müşaviri bekliyor) → kapsamda.

### Bağlam

| # | Bulgu | Kaynak |
|---|---|---|
| a | Giriş tek adım: işletme kodu + e-posta + şifre. Doğruysa 30 dk'lık erişim, 30 gün kayan yenileme belirteci | Kodda tespit: `apps/api/src/routes/auth.ts`, `auth/refresh.ts` |
| b | Yönetici oturumu **ek doğrulama olmadan** yeni yönetici açabilir, birini yönetici yapabilir, başka yöneticinin şifresini değiştirebilir | Kodda tespit: `apps/api/src/routes/users.ts` |
| c | Referans restoranda 2 yönetici + 4 garson, **kasiyer hesabı yok**; son 14 günde 163 ödemenin tamamı tek yönetici hesabıyla → kasa yönetici hesabıyla çalışıyor | Canlı ölçüm, 2026-12-24, `ops`, yalnız sayılar |
| d | Şifre yenileme bağlantısı da e-postaya gider (ADR-061) → kutuyu ele geçiren hem şifreyi hem kodu alır | ADR-061 K2 |
| e | Gönderici canlı; alıcı başına 10/gün, küresel 200/gün; yalnız ücretsiz plan | ADR-056 K6.5, S4 |

### Ürün sahibi kararları (2026-12-24)

| # | Soru | Karar |
|---|---|---|
| **S1** | Kod nereden gelsin? | ⚠️ **E-posta** (öneri telefondaki doğrulama uygulamasıydı; bulgu d kendisine anlatıldı) |
| **S2** | Yeni müşterilerde zorunlu mu? | ⚠️ **Hayır, isteyen açar** (öneri 7 gün süreyle zorunluydu) |
| **S3** | "Bu cihazda 30 gün sorma" | Evet |
| **S4** | Referans restoran | İsteğe bağlı; önce kasaya kasiyer hesabı |

### K1 — Kim ve nasıl açar

Yalnız `admin`, yalnız **kendi** hesabı için (`POST /users/me/two-step/request` → `/enable`; kapatma `POST /users/:id/two-step/disable`): Kullanıcılar ekranında kendi satırında "İki adımlı giriş". Açarken e-postasına giden kod girilir (kutunun gerçekten çalıştığı böyle kanıtlanır); kapatırken kendi şifresi sorulur. Rolü yöneticilikten düşenin ayarı kapanır.

### K2 — Giriş akışı

1. Şifre doğru + ayar açık + cihaz güvenilir değilse oturum **verilmez**: `403 AUTH_CODE_REQUIRED` + tek kullanımlık giriş denemesi belirteci (`lc1_<tenant>_<sır>`). 401 kullanılmaz; istemciler 401'de oturum yenilemeye kalkar.
2. E-posta `login.code`: 6 haneli kod, **10 dakika**. Metin "Bu girişi siz yapmıyorsanız şifrenizi hemen değiştirin" der: kod istenmişse şifre biliniyor demektir.
3. `POST /auth/login/code` `{ challenge, code, trustDevice }` → bugünkü girişle aynı oturum yanıtı. "Kodu yeniden gönder" aynı denemede en çok 2 kez.
4. Kod **5 yanlışta** ölür, yeniden giriş gerekir. Sayaç veritabanındadır (yeniden başlatmayla sıfırlanmaz).
5. **"Bu cihazda 30 gün sorma":** HttpOnly çerezde cihaz belirteci (`td1_…`), veritabanında yalnız özeti. Şifre yine her girişte sorulur. Şifre ya da e-posta değişince, ayar kapanınca bütün güvenilir cihazlar düşer.
6. Şifre yenileme (ADR-061) ayarı **kapatmaz**.
7. Kilitli işletmede çalışır (ADR-053).

### K3 — E-posta gitmezse kapı açılmaz

Kod gönderilemiyorsa giriş **kodsuz yapılmaz**; ekran sebebini ve destek iletişimini gösterir. Çıkış yolları sırasıyla: güvenilir cihaz · aynı işletmenin **diğer yöneticisi** Kullanıcılar ekranından ayarı kapatır (kendi şifresiyle) · destek, ops betiğiyle (`scripts/two-step-off.ts`, yalnız `migrator`, gerekçe zorunlu; kimlik e-posta **dışında** ikinci bir kanaldan doğrulanır, `deploy.md`). Açarken ekran, tek yöneticiye bunu bir cümleyle söyler.

🔴 **Servis kesilmez:** ayar yalnız **yeni girişte** sorulur. Açık oturum bu yüzden hiçbir zaman kapanmaz; sipariş, ödeme, baskı uçları kod sormaz.

### K4 — Veri (mig 084, additive)

- `users.two_step_enabled_at` (NULL = kapalı) · `login_challenges` (kullanıcı, belirteç özeti, kod özeti, yanlış sayısı, süre) · `trusted_devices` (kullanıcı, belirteç özeti, süre). İki tablo da force-RLS, komut başına politika, `users`'a `ON DELETE CASCADE`; `app_signup`, `app_admin`, `ops_readonly` görmez; gece temizliği 24 saati geçen denemeleri (gönderim sınırı bu satırlardan sayıldığı için o kadar durur) ve süresi dolan cihazları siler.
- 6 haneli kodun yalın özeti saniyede çözülür → özet **belirtecin sırrıyla birlikte** alınır (`SHA-256(belirteç + kod)`); belirteç yalnız istemcidedir. Veritabanını ya da yedeği gören kodu bulamaz.
- **Yeni sır ve ortam değişkeni yok.** Kod, belirteç ve adres log'a, ize, Sentry'ye yazılmaz.

### K5 — Kalıcı yetki veren işlemlerde kendi şifresi sorulur (herkeste, ayardan bağımsız)

> **2026-12-25:** aynı şifre sorusu ve aynı deneme sınırı iade kaydında da kullanılır (ADR-063 K5).

Yönetici hesabı açmak · birini yönetici yapmak · başka bir yöneticinin şifresini değiştirmek, rolünü düşürmek, silmek ya da iki adımlı girişini kapatmak. Kendi e-postasını değiştirmek zaten sorar (ADR-061 K3). Garson/kasiyer/mutfak hesaplarının yönetimi, menü, rapor ve ayarlar **etkilenmez**.

**Neden ayardan bağımsız:** özellik isteğe bağlı olduğundan çoğu hesapta kapalı kalacak; kasada açık kalan bir yönetici ekranının (bulgu c) kalıcı hesap ele geçirmeye dönüşmesini yalnız bu kural önler.

### K6 — Sınırlar

- Kod gönderimi kullanıcı başına **5/sa, 15/gün** (şifre değişince sıfırlanır: hırsızı kapı dışarı eden sahibi kilitli kalmasın); ayrıca teslim defterinden sayılan alıcı başına **30/gün** ve işletme başına **40/gün** (tek işletme küresel tavanı doldurup herkesin girişini kapatamasın; kullanıcıyı silip yeniden açmak sayacı sıfırlamasın). `login.code` alıcı başına ortak 10/gün sınırından **muaftır**: şifreyi bilen biri kod isteye isteye gerçek kullanıcının şifre yenileme e-postasını engelleyemesin. Küresel 200/gün içinde sayılır. `account.twoStepOff` da aynı sınırdan muaftır (uyarı, kota doldurularak susturulamasın).
- `/auth/login/code` IP başına 30/15 dk + taban `/auth` kovası.
- `AUTH_CODE_REQUIRED` şifrenin doğru olduğunu belli eder; iki adımlı her girişte kaçınılmaz, kabul.
- K5'te rol **veritabanından** okunur: rolü yeni düşürülen kişi eski erişim belirteciyle kendini yeniden yönetici yapamaz.
- K5 şifresinde kullanıcı başına 5 yanlış / 15 dk.
- Doğru şifreyle gelen `403 AUTH_CODE_REQUIRED` giriş ucunun kaba kuvvet sayacına yazılmaz (şifre tahmini değildir).
- Denetim olayları: `user.two_step_enabled`, `user.two_step_disabled` (kim kapattı). Başkası kapattığında hesabın e-postasına haber gider (`account.twoStepOff`). ADR-056 kapalı şablon listesine iki ek: `login.code`, `account.twoStepOff`.

### Kabul edilen artık riskler

- 🔴 **E-posta kutusu ele geçirilen yönetici korunmaz:** saldırgan şifreyi yeniler, kodu da aynı kutudan okur. Bu özellik yalnız **şifresi** çalınan ya da tahmin edilen hesabı korur. Ürün sahibi bilerek kabul etti.
- İsteğe bağlı olduğundan çoğu müşteride kapalı kalması beklenir.
- Kodu sahte sitede anında kullanan saldırı.

### Alternatifler

- **A — Doğrulama uygulaması (TOTP) + kurtarma kodları:** daha güçlü (kutu ele geçirilse de korur), e-postaya bağlı değil; kurulum ister. Taslağın önerisiydi, ürün sahibi e-postayı seçti. K2-K4 ikinci bir yöntemin **sonradan eklenmesine** engel değildir; S6'nın kendi ADR'si bunu gerektirebilir.
- **B — SMS:** Red: ücretli, telefon numarası toplama (KVKK).
- **C — Zorunlu tutmak:** ürün sahibi seçmedi (S2).

### Uygulama PR'ları

1. **PR-1 Sunucu:** mig 084 + giriş ikinci adımı + güvenilir cihaz + K5 + iki şablon + gece temizliği. `db-migration-guard` + `security-reviewer`.
2. **PR-2 Web:** giriş kod adımı, Kullanıcılar ekranında aç/kapat, K5 şifre pencereleri. `hci-reviewer` + `turkish-ux-reviewer`.
3. **PR-3 Mobil:** girişte kod adımı (yalnız ayarı açık yöneticiyi etkiler) → OTA.
   - *Uygulama notu (2026-12-25):* telefonda "30 gün sorma" yoktur; uygulama çerez tutmaz, kod yalnız yeni girişte sorulur. Destek **telefonu** da gösterilmez: uygulamada destek numarası bugün hiçbir ekranda yok ve depoya yazılmaz. Ekran sebebi ve "başka bir yönetici web'den kapatabilir" yolunu söyler. Numara eklenecekse derleme ortamından gelir, ayrı iş.
4. **PR-4 Destek:** `two-step-off.ts` + `deploy.md` yordamı.
   - *Uygulama notu (2026-12-25):* `deploy.md` §19. Betik "nasıl doğrulandı"yı zorunlu ister, e-posta seçenek değildir; gerekçe kapalı kod listesidir (serbest metin denetim kaydına kişisel veri taşıyabilirdi). Haber e-postasının metni "başka bir yönetici ya da destek ekibimiz" oldu.
5. **Yayın:** PR-1 + PR-2 birlikte. K5 yüzünden web ve sunucu **ayrı yayınlanmaz**.

### Sonuçlar

- (+) Şifresi çalınan yönetici, özelliği açtıysa korunur; ADR-061'in "ele geçirilmiş oturum yeni yönetici açar" riski **herkes için** kapanır.
- (+) Yeni sır, dış hizmet, ücret ve kişisel veri yok; telefona kurulum yok.
- (+) ADR-055 K9 satır 10: kapı = "özellik canlıda" (zorunluluk değil).
- (−) Giriş, e-postanın gecikmesine bağımlı hâle gelir (yalnız açanlar için).
- (−) Koruma doğrulama uygulamasından zayıftır.

### Kardeş artefakt checklist

- [x] ADR-055 K9 satır 10 · ADR-061 "artık riskler" notu · PUSULA satır 129
- [x] ADR-056 K1 şablon listesi (PR-1)
- [x] `docs/ops/deploy.md` destek yordamı (PR-4, §19) · `docs/domain/glossary.md` ✅ (PR-2)
