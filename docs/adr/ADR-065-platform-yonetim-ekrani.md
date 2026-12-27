## ADR-065: Platform yönetim ekranı (ADR-046 K3-S6) — ayrı adres, ayrı kimlik (`platform_operators` + doğrulama uygulaması), hiçbir tabloya yetkisi olmayan ayrı DB rolü (`app_platform`); kurallar `service.ts`'te kalır, yazma tek dar veritabanı fonksiyonundan geçer

- **Durum**: Accepted (2026-12-26, ürün sahibi; S1–S4 önerildiği gibi cevaplandı. `security-reviewer` onayladı)
- **Tarih**: 2026-12-26
- **İlişki**: **ADR-046 K3-S6** (kalem + security-reviewer B1'in beş sınırı) · **K10** S5/S6 ve S9 satırları · **ADR-053** K2, K5.4, K6, K7 (abonelik kuralları) · **ADR-054** (RLS'siz tabloda en az yetki, katalog bekçisi) · **ADR-041** (force-RLS, `audit_logs` politikası) · **ADR-055** K3 (`app_signup` emsali) · **ADR-056** (şablon listesi) · **ADR-060** (canlı erişim) · **ADR-062** bulgu d + Alternatif A (e-posta kodu burada yetmez) · ADR-049/047 (additive, sürümlü yayın) · ADR-050 (sır envanteri) · **ADR-066** (S7; K9)
- **Bu ADR ne DEĞİL:** kartla tahsilat (S5) · veri saklama, dışa aktarma ve silme (S7) · restoran verisine bakan destek ekranı · rapor/analitik paneli. Tam liste "Kapsam dışı"nda.

### Kapsam kapısı (ADR-046 K4)

v3'te yok · K3 listesinde **S6** · "hedef değil"de yok · PUSULA Katman 3'te sırası geldi (`roadmap-v51-coklu-sube.md:134`; satış havaleyle başlar, ürün sahibi 2026-12-25). → Kapsamda. "Asgari" bağlayıcıdır.

### Bağlam

Müşteri havale yaptığında hesabını açmanın tek yolu sunucuda, `migrator` parolasıyla koşan bir komut. Ürün sahibi bunu tek başına yapamıyor; her ödeme bir "kırık cam" işi oluyor.

| # | Kodda tespit | Yer |
|---|---|---|
| a | Elle değişim kurallarının tamamı tek modülde: gün hesabı, geçmişe açmama, IBAN reddi, canlı işletme bariyeri. 400 gün üst sınırı yalnız ödeme ve "ödenmiş olarak aç"ta var, **`extendTrial`'da yok** (her çağrı en çok 30 gün, çağrı sayısı sınırsız) | `apps/api/src/subscriptions/service.ts:1-19`, `:339-373`, `:417`, `:501` |
| b | `tenant_subscriptions`'a uygulama rollerinin hiçbiri yazamaz (`app_tenant`, `cron_purger`, `app_admin` yalnız SELECT). Kilidi yalnız `lock_subscription()` koyar, diğer yazmalar `migrator` ile | `075_create_tenant_subscriptions.sql:91-96`, `:237-238` |
| c | API süreci bugün üç havuz açıyor: `app_tenant`, `cron_purger`, bayrak açıksa `app_signup`. `migrator` süreçte yok | `apps/api/src/index.ts:97-171` |
| d | `app_signup` emsali: hiçbir tablo yetkisi yok, yalnız iki fonksiyonu çağırır. Gün kuralı TS'te tek kaynaktır, fonksiyon yalnız **aralığı** denetler | `079_create_signup_schema.sql:18-20`, `:362-368` |
| e | Aynı dekont kontrolü **bütün işletmelerin** `audit_logs` satırlarına bakar. RLS'li bir rolle koşarsa yalnız o işletmeyi görür ve kontrol **hatasız, sessizce** kör olur | `service.ts:423-438` |
| f | 🔴 `audit_logs`'un ekleme politikası yalnız işletme eşitliğine bakar: `app_tenant` **kendi** işletmesi için herhangi bir olay türünü, `subscription.payment_recorded` dahil, yazabilir. Restoran uçlarındaki bir SQL enjeksiyonu sahte ödeme kanıtı üretebilir ya da başka müşterinin dekont numarasını "kullanılmış" gösterebilir | `063_rls_audit_logs.sql:143-146` |
| g | `subscription.*` olaylarını bugün yazanlar: `migrator` ile koşan `service.ts` (yalnız ops betiği ve bootstrap çağırıyor), `lock_subscription()`, `signup_complete()` ve 075 migration'ı. Hepsi RLS'i aşan sahiple çalışır; **`app_tenant` ile yazan kod yok** | `scripts/subscription.ts:45`, `scripts/bootstrap-prod.ts:38`, `075:218-229`, `:265-271`, `080:160-168` |
| h | 🔴 CORS, `restoranpos.org`'a **kimlikli** izin veriyor ve bütün uçlardan önce çalışıyor. Alt alan adları birbirine göre "aynı site"dir: `SameSite=Strict` çerez, restoran sayfasındaki bir betiğin isteğine ve çerçevesine (iframe) de eklenir | `apps/api/src/app.ts:102`, `auth/cookie.ts:48` |
| i | Güvenlik başlıkları (`helmet`) yalnız API yanıtlarında. Sayfayı nginx veriyor; belgedeki nginx bloğunda çerçeve ya da betik kısıtı yok | `app.ts:101`, `deploy.md` §11.4 |
| j | `trust proxy` açık: Express'in `req.hostname`'i istemcinin gönderebildiği `X-Forwarded-Host`'a bakar | `app.ts:100` |
| k | Yeni tablolar varsayılan yetkiyle doğar: `app_tenant` SELECT/INSERT/UPDATE/DELETE, `app_admin` SELECT | `000_init.sql:480-488` |
| l | `recordPayment`, canlı restoran dışındaki `complimentary` hesabı kabul ediyor ve `active` yapıyor | `service.ts:407-443` |
| m | Yanlış ödemenin düzeltme yolu yok: dönem kısaltılamaz, aynı dekont ikinci kez yazılamaz. Bugünkü çare dekonta `-D` eklemek ve yanlış işletmenin tarihini elle SQL ile düzeltmek | `service.ts:418-422`, ADR-053 Amendment 2026-12-23 |
| n | Restoran oturumu JWT'dir; "platform" diye bir kavram yok. Kodda doğrulama uygulaması (TOTP) ya da geri çözülebilir şifreleme yok | `apps/api/src/auth/jwt.ts:8-14` · arama |
| o | Yeni kayıtta ürün sahibine işletme adı, kodu ve kaydolanın e-postası zaten posta ile gidiyor | `apps/api/src/email/email-catalog.ts:52-60` |
| p | Denetim kaydı 2 yıl saklanır; işletme satırı silinirse kayıttaki işletme kimliği boşalır | `cron/ttl-cleanup.ts:62`, `000_init.sql:357` |
| r | Katalog bekçisi RLS'siz tabloları, `SECURITY DEFINER` fonksiyonları ve politika ifadelerini kapalı listeyle denetler; M6 aynı denetimi canlıda yapar | `packages/db/src/catalog-guard.ts:129-183`, `:282-315`, `index.ts:298-308` |
| s | 🔴 `loadForUpdate`, işletmenin silinmemiş olduğunu abonelik satırını kilitlemeden **önce** okuyor. Kilitte bekleyen bir ödeme ya da kilit açma, o sırada kapatılan işletmeyi (ADR-066) yeniden `active` yapabilir. Bugün zararsız: `deleted_at`'i dolduran kod yok | `service.ts:172-191` |

### K1 — Kimlik: platform hesabı, restoran kullanıcısı değildir

1. **Ayrı tablo `platform_operators`:** `id, handle, email, password_hash, totp_secret_enc, last_totp_step, code_fail_count, code_fail_since, enroll_token_hash, enroll_expires_at, disabled_at, created_at`. Şifre özeti ile kod sırrı ya birlikte dolu ya birlikte boştur (CHECK). `users` ile bağı yoktur; `role` listesine yeni değer **eklenmez**.
2. **Neden yükselme mümkün değil:** `app_tenant`'ın bu tabloda **hiçbir** yetkisi yok. Kullanıcı yönetimindeki bir hata, eksik bir rol denetimi, hatta restoran uçlarındaki bir SQL enjeksiyonu bile buraya satır yazamaz. Koruma veritabanı yetkisindedir ve bekçi testiyle kilitlenir.
3. **Hesabı kim açar:** yalnız sunucudaki `scripts/platform-operator.ts` (`migrator`; `create` · `reset` · `disable`). API'de hesap açan uç yoktur. Betik parola ya da kod sırrı **basmaz**, 30 dakikalık, tek kullanımlık bir **kurulum bağlantısı** verir. Belirteç adresin `#` kısmındadır, sunucu günlüğüne düşmez; veritabanında yalnız özeti durur.
   - 🔴 **Bu bağlantı 30 dakika boyunca hesabın kendisidir:** ilk açan hesabı alır. Karşılığı: ürün sahibi bağlantı üretilirken bilgisayar başındadır ve hemen kullanır; kurulum bitince hesabın e-postasına "Yönetim hesabınız kuruldu. Siz yapmadıysanız hemen teknik yardımcınızdan hesabı sunucudan sıfırlamasını isteyin" iletisi gider (`platform.operatorEnrolled`, ADR-056 kapalı listesine ek). İleti gidemezse kurulum durmaz, alarm düşer. Bağlantı "kullanılmış" derse ve siz kullanmadıysanız çare `reset`'tir.
   - **`reset` ve `disable` anında etkilidir:** eski şifre özeti, eski kod sırrı ve **bütün oturumlar** aynı işlemde silinir, sonra (`reset`'te) yeni bağlantı üretilir. Telefon çalındıysa yeni kurulum beklenmeden kapı kapanmış olur. `reset` ile kurulum arasında kimse giremez.
4. **İkinci adım zorunlu: doğrulama uygulaması (TOTP, RFC 6238, `node:crypto`).** Kurulum bitmeden giriş yoktur; kapatma ayarı ve "bu cihazda sorma" yoktur. E-posta kodu yetmez: kutuyu ele geçiren bütün müşterilerin hesabını açabilirdi (ADR-062 bulgu d).
   - **Kurulumda sır nerede durur:** belirteç geçerliyse sunucu sırrı üretir, QR'ı ve sırrın **mühürlü hâlini** (AES-256-GCM; hesap ve kurulum belirtecine bağlı) tarayıcıya verir. **Veritabanına hiçbir şey yazılmaz.** Kullanıcı şifre + ilk kod + mühürlü sırrı gönderir; kod doğruysa `platform_operator_enroll` tek işlemde belirteci tüketir, şifre özetini, şifreli sırrı ve kullanılan adımı yazar. İlk kod girilmeden sayfa kapanırsa ortada yarım hesap kalmaz; sayfa yeniden açılınca **yeni** sır üretilir. Mühür başka hesaba ya da belirtece takılamaz.
   - Kalıcı sır şifreli durur; anahtar `PLATFORM_TOTP_KEY` yalnız sunucu ayarındadır. Yedeği ele geçiren kod üretemez.
   - **Aynı kod ikinci kez kullanılamaz, çıkıştan sonra da:** kullanılan son adım **hesap satırındadır** ve oturum açılırken tek UPDATE ile ilerletilir (`… WHERE last_totp_step IS NULL OR last_totp_step < yeni`). Satır etkilenmediyse giriş reddedilir. İz oturum satırında dursaydı çıkış yapınca silinir, omuz üstünden görülen kod geçerlilik süresi bitene dek yeniden kullanılabilirdi.
   - Yedek kod listesi yok; telefon kaybında yol `reset`'tir.
5. **Giriş tek istektir:** e-posta + şifre + kod. Hangisi yanlış olursa olsun aynı hata; hesap yoksa da şifre özeti hesaplanır (`auth.ts:285` deseni). IP başına 15 dakikada 5 deneme. Şifre doğruysa deneme hakkı, kod karşılaştırılmadan **önce** hesap satırı kilitlenerek tek işlemde düşülür; başarılı giriş sayacı sıfırlar. `platform_session_open` kilitli hesabı kendisi de reddeder.
   - 🔴 **Deneme hakkını düşen işlem, kod karşılaştırılmadan önce COMMIT edilmiş olmalıdır.** Karşılaştırma aynı işlemin içinde yapılırsa geri alınan işlem hakkı iade eder ve 5 deneme sınırı kalmaz.
   - **Yanlış kod sınırı yalnız şifre doğruysa sayılır:** 15 dakikada 5 yanlış kodda o hesap 15 dakika giremez (sayaç veritabanında) ve alarm düşer, çünkü şifrenin bilindiği anlaşılmıştır. Yanlış şifre hesabı **asla** kapatmaz; yoksa adresi bilen herkes ürün sahibini dışarıda bırakabilirdi.

### K2 — Oturum: JWT değil, geri alınabilir satır

- `platform_sessions` (`token_hash, operator_id, created_at, last_seen_at, expires_at`). Tarayıcıda rastgele 256 bit belirteç, veritabanında yalnız SHA-256 özeti.
- **30 dakika** işlemsizlikte ya da girişten **8 saat** sonra biter; süreyi veritabanı fonksiyonu denetler. Çıkış satırı siler, etkisi anlıktır.
- Çerez `__Host-platform_session`: HttpOnly, Secure, SameSite=Strict, yalnız kendi adresine ait. (Yerel geliştirmede öneksiz ad.)
- **Ayrım yapısaldır:** `requirePlatformSession` yalnız bu çereze bakar, `Authorization` başlığını okumaz; `authenticate` yalnız restoran JWT'sine bakar, bu çerezi okumaz. Ortak sır ya da belirteç biçimi yoktur.

### K3 — Veritabanı: `app_platform` hiçbir tabloya dokunamaz, yalnız on fonksiyonu çağırır

1. **Yeni rol `app_platform`:** `NOBYPASSRLS`, süper kullanıcı değil, hiçbir role üye değil. Kendi havuzu (en çok 2 bağlantı), `PLATFORM_ENABLED=1` yoksa açılmaz. Bağlantı adresi okunduktan sonra ortamdan silinir (`index.ts:169-171` deseni).
2. **Tablo yetkisi sıfır**, kendi dört tablosunda (`platform_operators`, `platform_sessions`, `platform_events`, `platform_sign_in_failures`) bile. Varsayılan yetkiler (bulgu k) yeni tabloyu `app_tenant`'a ve `app_admin`'e açtığından dördünde de önce `REVOKE ALL … FROM app_tenant, app_admin, app_signup, cron_purger, ops_readonly, app_platform` yazılır; migration sonunda ölçülür, sapma varsa hata verip geri alınır.
3. **Fonksiyonlar** (`SECURITY DEFINER`, `SET search_path = pg_catalog, public, pg_temp`, **`pg_temp` en sonda**, EXECUTE PUBLIC'ten geri alınmış):

| Fonksiyon | İşi | Kim çağırır |
|---|---|---|
| `platform_operator_credentials(email)` | Giriş denetimi için tek hesabın özeti, şifreli sırrı, kod kilidi | `app_platform` |
| `platform_operator_enroll(...)` | Belirteci tüketir, K1.4'teki alanları yazar | `app_platform` |
| `platform_session_open(...)` | Kod adımını ilerletir (K1.4), oturumu açar, giriş olayını yazar | `app_platform` |
| `platform_session_touch(hash)` · `platform_session_close(hash)` | Süreleri denetler, hesabı döner · çıkış | `app_platform` |
| `platform_sign_in_failed(...)` | Sayaçlar (K1.5, K8) | `app_platform` |
| `platform_list_tenants()` | K5'teki kolonlar, başka hiçbir şey | `app_platform` |
| `platform_subscription_history(uuid)` | Tek işletmenin `subscription.*` kayıtları, seçilmiş alanlarla; `open_order_count` **dönmez** (işletme verisi) | `app_platform` |
| `platform_subscription_lock(uuid)` | Satırı `FOR UPDATE` kilitler, **sonra** işletmenin silinmediğine bakar; durum, tarihler, sürüm, saat dilimi döner | `app_platform` |
| `platform_subscription_apply(...)` | **Tek yazma yolu** (madde 4) | `app_platform` |
| `platform_payment_reference_owner(text)` | Dekont kilidi + bütün işletmelerde arama (bulgu e); `apply` ve ops betiği kullanır, sorgu iki yerde yazılmaz | hiçbir uygulama rolü |
| `platform_purge()` | Yalnız süresi geçeni siler (K8) | `cron_purger` |

   **Sahip:** canlıda `migrator`. CI'da ve yerelde `migrator` RLS'i aşamıyorsa sahip `postgres` kalır (`075:240-250`), yani "sahibi migrator'dır" varsayımı her yerde doğru değildir. RLS'li tabloya dokunan dört fonksiyon (`history`, `lock`, `apply`, `reference_owner`) 075'teki gibi **her çağrıda** kendi sahibinin RLS'i aşabildiğini denetler, aşamıyorsa hata verir; yoksa dekont araması sessizce boş dönerdi.

4. **`platform_subscription_apply` tipli parametre alır, serbest JSON almaz:** oturum özeti, `request_id`, işletme, görülen sürüm, işlem (`record_payment · extend_trial · unlock_trial · unlock_active`), yeni bitiş, gün sayısı, tutar (kuruş), dekont. Denetim kaydının içeriğini **kendisi** kurar. Gün hesabı yapmaz (bulgu d ile aynı iş bölümü), değişmezleri denetler:
   - Oturum geçerli ve hesap etkin olmalı; `operator` ve `via` buradan yazılır, istemciden alınmaz.
   - **Kapanan işletme dirilmez (bulgu s):** abonelik satırını kilitler, `tenants.deleted_at`'e **kilitten sonra**, ayrı bir sorguyla yeniden bakar; doluysa ret. ADR-066'nın kapanışı da aynı satırı kilitlediği için biri mutlaka ötekinin sonucunu görür. Yalnız önce bakmak yetmez: bekleyen işlem eski cevapla devam ederdi.
   - Kaynak durum `complimentary` ise **ret**. Referans restoran `complimentary` olduğundan ekran yolu onu veritabanı düzeyinde de değiştiremez; `TENANT_ID` bariyeri (`service.ts:220`) ayrıca durur.
   - Hedef yalnız `trial` ya da `active`: **ekran hiçbir müşteriyi kilitleyemez**, iç hesap yapamaz.
   - Bitiş gelecekte olmalı; ödenmiş dönem en çok 401 gün ileride, deneme en çok (eski bitiş ile bugünden geç olanı) + **istenen gün sayısı + 1** gün (en çok 31); böylece kayıttaki gün sayısından uzun bir bitiş yazılamaz.
   - **Süren dönem kısaltılamaz:** ödenmiş dönem ve deneme yalnız ileri gider; denemesi süren işletmeye ödeme yazılırken yeni bitiş deneme bitişinden önce olamaz. Yoksa bir dakika sonrasına yazılan bitiş, işletmeyi bir sonraki süpürmede kilitletirdi.
   - **Yalnız `READ COMMITTED` işlemde çalışır** (`reference_owner` da): daha katı düzeyde kilitten sonraki okuma eski görüntüye bakar; o sırada yazılmış dekontu ve kapatılmış hesabı görmezdi.
   - **Ödemede:** tutar 1 – 100.000.000 kuruş, dekont biçimi (1-64 karakter, izinli işaretler, `TR` + 24 rakam değil) ve **dekontun daha önce kullanılmamış olması burada da denetlenir**. IBAN'ın sağlama hesabı `service.ts`'te kalır.
   - Sürüm uyuşmazsa ret (K6). `request_id` tekrarında ilk sonucu döner; aynı kimlik **başka bir hesaptan** gelirse sonuç dönmez, uyuşmazlık sayılır (`request_mismatch`).
   - Durum + restoranın denetim kaydı + `platform_events` satırı **aynı işlemde** yazılır. `app_platform`'un `platform_events`'e doğrudan yazma yolu yoktur.
5. **`service.ts` de düzelir (bulgu s):** `loadForUpdate` önce abonelik satırını kilitler, işletmenin silinmediğini **sonra** okur. Betik yolu da aynı açığı taşıdığı için bu, ekrandan bağımsız olarak ve ADR-066'nın kapanış adımından **önce** canlıda olmalıdır.
6. **Ödeme kanıtı restoran tarafından uydurulamaz (bulgu f):** `audit_logs`'un ekleme politikasına `AND event_type NOT LIKE 'subscription.%'` eklenir (`ALTER POLICY`, aynı migration). Bugünkü yazanların hepsi RLS'i aştığı için (bulgu g) hiçbiri etkilenmez. Bekçi bu ifadeyi **yalnız `public.audit_logs` ekleme politikası için ve zorunlu** olarak tanır: genel `POLICY_EXPRESSIONS` listesine eklemek yetmez, politika eski hâline dönerse bekçi yeşil kalırdı.
   - *Reddedilen:* ödemeyi ayrı bir tabloda tutmak. Dekonta gerçek bir tekillik kısıtı verirdi; ama S5'in ödeme defterini erken tasarlar, betiği ve geçmiş kaydı taşımayı gerektirir ve sahte denetim satırı sorununu **çözmez** (geçmiş ekranı ve ADR-066'nın sakladığı kanıt yine `audit_logs`'tadır). Politika tek satırdır ve bütün `subscription.*` olaylarını korur.
7. **Açılış denetimi M8:** havuz `app_platform` değilse ya da RLS'i aşabiliyorsa ekran **kapanır** ve alarm düşer; API süreci **çıkmaz**. M7'den (`index.ts:280`) bilinçli sapma: yönetim ekranının ayar hatası restoranların servisini durduramaz. Bekçi ve M6 listelerine rol, dört tablo ve on iki fonksiyon eklenir.

**Dürüst sınır.** Şifre ve kod doğrulaması API kodundadır; veritabanı "bu kişi gerçekten kodu girdi" diyemez.
- Platform uçlarındaki bir SQL enjeksiyonu ya da ele geçirilmiş API süreci oturum açma fonksiyonunu çağırıp **ürün sahibinin adıyla** süre uzatabilir, sahte ödeme kaydı yazabilir, hesabın şifre özetini okuyabilir. Yani `platform_events`'teki "kim" bilgisi bu durumda kanıt değildir.
- Yapamayacakları: restoran verisi okumak, birini kilitlemek, iç hesaplara dokunmak, kapanmış işletmeyi açmak, iz bırakmadan yazmak, yazılmış izi değiştirmek.
- Restoran uçlarındaki enjeksiyon (`app_tenant`) bunların hiçbirine ulaşamaz.
- **`cron_purger` bu korumanın dışındadır:** RLS'i aşar ve `audit_logs`'ta ekleme ile silme yetkisi vardır; o kimliği ele geçiren sahte `subscription.*` satırı ekleyebilir, ödeme satırını süresi dolmadan silebilir. Bunu kapatan tetikleyici **PR-7'den önce** eklenir.

### K4 — Yer: aynı depo ve API süreci, ayrı adres ve ayrı sayfa

1. **Adres `yonetim.restoranpos.org`**, kendi sertifikası ve **sıfırdan yazılmış** nginx bloğuyla. Yalnız şunları verir: `platform.html` (`/`), kendi derleme dosyaları, `/api/platform/`. **Geri kalan her yol 404.** Restoranın bloğu **kopyalanmaz**: onun `/api/` ve `index.html` yedeği restoran uygulamasını ve bütün API'yi yönetimle aynı kökene taşır, bu ADR'nin bütün ayrımını siler. `/socket.io/` da yoktur.
   - Web paketinde **ayrı derleme** (`src/platform/`, çıktısı `dist/platform/`); nginx kökü bu klasördür, ortak `/assets/` havuzu bu adreste açılmaz. Bileşen ve i18n ortak, restoranın oturum deposu ve soketi **içe aktarılmaz** (`.dependency-cruiser.cjs` kuralı).
   - `restoranpos.org` da `/platform/` ve `/api/platform` için 404 döner.
2. **Sayfa başlıkları (nginx'te; `helmet` sayfayı kapsamaz, bulgu i):** `Content-Security-Policy` içinde en az `default-src 'none'; script-src 'self'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'` + `X-Frame-Options: DENY` + `Referrer-Policy: no-referrer` + `X-Content-Type-Options: nosniff`. `frame-ancestors` şarttır: restoran sayfası yönetimi görünmez bir çerçevede açsa çerez **giderdi** (bulgu h) ve çerçevenin içinden çıkan istekler `same-origin` görünürdü; ürün sahibine fark ettirmeden "Ödeme alındı"ya bastırılabilirdi.
   - Nginx, `location` içinde tek bir `add_header` görünce üsttekileri **düşürür**; başlıklar her `location`'a ortak dosyayla eklenir.
   - Satır içi betik ve dış hizmet yok; bu sayfada Sentry de yok (sunucu tarafı alarmları sürer). `style-src` PR-5'te ölçülerek yazılır.
3. **Uçlar `/platform/*`.** Router `helmet()`'ten sonra, `cors()` · `cookieParser()` · 10 MB'lık JSON ayrıştırıcıdan **önce** takılır (`app.ts:101-120`); kendi çerez okuyucusunu ve **8 KB** sınırlı JSON ayrıştırıcısını taşır, hiç CORS başlığı üretmez. Kapalıyken gövdeyi okumadan 404. Her istekte:
   - **Ham** `Host` başlığı beklenen adrese eşit değilse 404. `req.hostname` kullanılmaz (bulgu j).
   - `Sec-Fetch-Site: same-origin` şart. Yazmada ek olarak `Origin` eşleşmesi ve JSON gövde şart.
   - Yanıtlar `Cache-Control: no-store`.
4. **Ele geçirilen restoran oturumu nereye ulaşır:** hiçbir yere. JWT burada okunmaz. Restoran sayfasındaki kötü bir betik, ürün sahibi aynı tarayıcıda açık olsa bile çerezi okuyamaz, isteği `same-site` olarak gelir ve reddedilir, sayfayı çerçeveye alamaz.

### K5 — Liste: gösterilen kolonların tamamı

| Kolon | Neden |
|---|---|
| İşletme adı, işletme kodu | Müşteriyi tanımak, havale açıklamasıyla eşlemek |
| Kayıt tarihi | Denemenin yaşı |
| Durum (deneme · aktif · kilitli · iç hesap) | Ekranın işi |
| Deneme bitişi / ödenen son gün, kalan gün | Kimin süresi doluyor |
| Kilit tarihi ve nedeni | Hangi düğmenin uygun olduğu |

Satır açılınca abonelik geçmişi: tarih, olay, tutar, dekont numarası, yapan. Arama ve sıralama tarayıcıda. Toplam, grafik, ciro **yok**.

**Gösterilmeyenler:** yönetici adı/e-postası/telefonu, kullanıcı sayısı, sipariş sayısı, ciro, son giriş. Hiçbiri işlemler için gerekmiyor; kaydolanın e-postası ürün sahibine zaten posta ile geliyor (bulgu o). İşletme adı şahıs işletmesinde kişi adı olabilir; bizim müşterimizin kendi verisidir, aydınlatma metni kapsamındadır (ADR-046 K6).

### K6 — İşlemler

Kurallar **yalnız `service.ts`'te**. Modül, veriye erişimini bir arabirimden alır: betik bugünkü doğrudan SQL ile, ekran K3 fonksiyonlarıyla. `extendTrial`, `recordPayment` ve `unlock` tek kopya kalır; `via` listesine `platform` eklenir.

| Düğme | Fonksiyon | Ne zaman görünür |
|---|---|---|
| **Ödeme alındı** | `recordPayment` | deneme, aktif, kilitli |
| **Denemeyi uzat** (1-30 gün) | `extendTrial` | deneme; deneme bitince kilitlenmiş |
| **Ödemesiz aç** | `unlock` | yalnız kilitli |

İç hesaplarda (referans restoran, demo) düğme yoktur. **Ekran yolunda `recordPayment` iç hesabı reddeder** (`via = platform`); betikte bugünkü davranış kalır (bulgu l), çünkü iyi niyetle ücretsiz açılmış bir hesabın ücretliye geçmesinin tek yolu odur. İç hesap yapma ve elle yeni işletme açma ekranda yoktur.

1. **Onay adımı (ekranda geri alma olmadığı için zorunlu).** "Ödeme alındı" iki sayfadır: form, sonra **özet**. Özette büyük yazıyla işletme adı **ve kodu**, tutar (`1.500,00 TL`), dekont no, "Şu güne kadar açık: 26 Ocak 2027 (31 gün eklenir)" ve "Bu kayıt ekrandan geri alınamaz." Düğme ne yaptığını söyler: **"Evet, 1.500,00 TL alındı"**; ilk odak "Geri dön"dedir. Özet ayrıca **uyarır**: bu işletmeye son 20 günde ödeme işaretlenmişse · eklenen süre 62 günden uzunsa · tutar o işletmenin önceki ödemesinden farklıysa. Uyarı engellemez. Diğer iki işlemde tek onay penceresi: eski ve yeni bitiş; "Ödemesiz aç"ta "Ödeme kaydı oluşmaz".
2. **Çift basma:** pencere açılınca üretilen `request_id` her yazmayla gider ve `platform_events`'te tekildir. Aynı istek ikinci kez gelirse ilk sonuç döner, yeni yazma olmaz; aynı kimlikle farklı içerik 409. Bu olmadan cevabı kaybolan "7 gün uzat" 14 gün olurdu.
3. **Bayat ekran:** satırın sürümü (`updated_at`'in mikrosaniyesi, metin olarak; JavaScript tarihi milisaniyeye yuvarlar) uyuşmazsa 409 `PLATFORM_STATE_CHANGED`, liste tazelenir.
4. **Aynı dekont** bütün işletmelerde tekildir; ekran hangi işletmeye, hangi gün yazıldığını söyler.
5. **Etki süresi:** hesap en geç **30 saniyede** açılır (`cache.ts` tazelemesi). Önbelleğe ikinci bir güncelleme yolu eklenmez; ekran bunu yazar.
6. **Hata metinleri:** `SubscriptionRefusedError` bugün komut satırı bayraklarını söylüyor (`--until`). Hataya bir kod eklenir; ekran i18n anahtarıyla Türkçe gösterir, betiğin çıktısı değişmez.

### K7 — Yanlış kayıt nasıl düzelir

- **İlk sürümde ekranda geri alma yok.** Düzeltme bugünkü yoldan, sunucuda yapılır: doğru işletmeye betikle aynı dekont `-D` ekiyle yazılır, yanlış işletmenin tarihi **elle** düzeltilir (ADR-053 Amendment 2026-12-23).
- **Dürüst sınır:** betikte de "geri al" kipi yoktur; tarih düzeltmesi `migrator` ile elle SQL'dir, yani ürün sahibi o an destek ister. Satır **silinmez**, düzeltmenin gerekçesi kırık cam kaydına yazılır (ADR-060 K3.3). İlk ödemeden önce bu yordam `deploy.md` §13'e adım adım yazılır ve yerelde denenir (PR-7).
- Yanlış uzatılan deneme düzeltilmez: en çok 30 gün bedava kullanım.
- **Sonraki ekleme (bu ADR'ye amendment ile):** izli "ödemeyi geri al". Açılma nedeni: ilk gerçek yanlış kayıt ya da ücretli müşteri sayısının 10'u geçmesi. O gün tasarlanır; bugün olay türü, fonksiyon ya da alan eklenmez.

### K8 — İki iz, bir yedek yol

- **Restoranın denetim kaydı** (`audit_logs`): bugünkü `subscription.*` olayları, müşterinin kendi ekranında görünür. `actor_user_id` boş, `operator` = kısa ad; tam ad ve e-posta yazılmaz.
- **`platform_events`:** `id, operator_id, event_type, tenant_id, request_id, request_hash, result, created_at` + işlemin tipli alanları (tutar, dekont, eski ve yeni bitiş). Başarılı giriş, çıkış, kurulum ve her işlem. Satırları yalnız K3 fonksiyonları ekler, kimse değiştiremez. `tenant_id` bağlantısızdır: işletme silinse de "kim, ne zaman, hangi ödemeyi işaretledi" süresi dolana dek kalır (bulgu p). IP yazılmaz.
  - **İşletme adı ve kodu yazılmaz.** Dolayısıyla ADR-066 işletmenin adını ve kodunu boşaltınca burada temizlenecek bir şey kalmaz; satırlar yalnız işletme kimliğini gösterir, ekran adı `tenants`'tan okur ve "Silinmiş işletme" görür.
  - **Saklama: 2 yıl**, `audit_logs` ile aynı (bulgu p), işletme silinmiş olsa da. İki iz aynı ödemeyi anlatır; biri ötekinden uzun yaşasaydı silinen kayıt öbür tablodan geri okunurdu. Avukat ya da mali müşavir ödeme kaydı için daha uzun süre isterse (ADR-066 avukat sorusu 7) ikisi birlikte uzatılır.
- **Başarısız girişler tek tek yazılmaz, sayılır:** `platform_sign_in_failures` (`saat, tür, adet`; tür: `password · code · locked`). Yazılan e-posta **hiçbir yere** kaydedilmez, günlüğe ve Sentry'ye de: insanlar o kutuya bazen şifresini yazar. Saatte 10'da alarm. **90 gün** saklanır. Tek tek yazılsaydı dışarıdan herkes tabloyu sınırsız büyütebilirdi.
- **Temizlik:** gece görevi `platform_purge()`'u çağırır: 2 yılı geçen olaylar, 90 günü geçen sayaçlar, süresi dolmuş oturumlar. Süreler fonksiyonun içindedir, parametre almaz; `cron_purger`'a tabloda silme yetkisi **verilmez**, yani o kimlik taze izi silemez. Ekran kapalıyken de koşar.
- 🔒 **Ops betiği kalır** (`scripts/subscription.ts`). ADR-053 K5.4'ün "o gün emekliye ayrılır" cümlesi bu ADR ile **değişir**: ekran, alan adı, sertifika ya da telefon arızasında müşterinin hesabını açmanın yolu odur. `migrator` ile kendi yolundan yazar, ekranın oturumuna ve rolüne bağlı değildir. İzi `audit_logs`'tadır (`via: ops_script`).

### K9 — ADR-066 (S7) ile sınır

1. **Migration sırası: `087` bu ADR'nindir** (PR-1). ADR-066'nın üç migration'ı sonraki numaraları alır. Kural aynıdır, numara birleşme anında koddan sayılır; ADR-066 PR-1 şema içermediğinden sırayı beklemez.
2. **Ad çakışması yok** (karşılaştırıldı): burada rol `app_platform`, tablolar `platform_*`, fonksiyonlar `platform_*`. Orada tablolar `tenant_exports`, `tenant_closures`, `protected_tenants`, fonksiyonlar `record_deletion_notice`, `tenant_purge_*`; yeni rol `tenant_purger` (`app_platform` ile ilişkisi yok), olaylar `tenant.*`.
3. **Silme onayı ops betiğinde kalır.** Bu ekran en çok silme tarihini ve aşamasını **gösterir**; onay, bekletme ve vazgeçme düğmesi yoktur, `app_platform` silmeyle ilgili hiçbir yazma yetkisi almaz. Böylece API sürecindeki hiçbir rol onay yazamaz (ADR-066 K4) ve ekran ele geçirilse bile veri silinemez. Gösterim, ADR-066'nın tabloları gelince liste fonksiyonunu yenileyen ayrı bir migration'dır.
4. **ADR-066'nın hesaba katması gerekenler:**
   - `platform_events` `tenant_id` taşıdığı için ADR-066 K7 kaydına **"kalır"** (kendi 2 yıllık süresiyle) diye girmelidir; yoksa tamlık testi ve silmenin bitiş kontrolü kırmızı olur. ADR-066'nın tablo sayımı bu ADR'den önceki hâldir.
   - ADR-066 `subscription.*` satırlarını ödeme kanıtı olarak saklıyor; K3.6 politikası o kanıtın uydurulmasını önler. Restoran oturumunun yazmayacağı `tenant.closure_*` olayları için aynı kısıtı ADR-066 düşünmelidir.
   - Kapanış adımı abonelik satırını `FOR UPDATE` ile kilitlemeye devam etmelidir; K3.4 ve K3.5'teki yarış koruması buna dayanır.

### Veri ve geri alma

- Tek migration, **additive** (`-- rollback-compat: additive`): rol (NOLOGIN), dört tablo, on iki fonksiyon, `audit_logs` ekleme politikasının daraltılması, dosya içi yetki doğrulaması (079 deseni).
- **Politika daraltması neden additive:** hiçbir yayınlanmış sürüm `app_tenant` ile `subscription.*` yazmıyor (bulgu g). Birleşme kapısı ADR-054 K1.5 ile aynıdır: canlıda duran **her** sürüm dizinine karşı `git grep` kanıtı PR açıklamasında. `ALTER POLICY` `audit_logs`'ta çok kısa süreli tam kilit alır; canlı akış bu tabloya sürekli yazdığı için `lock_timeout` 3 sn ve gece yayını.
- Down dosyası yazılmaz ve canlıda hiçbir zaman çalıştırılmaz (ADR-049 K3).
- **Kapatma sırası:** (1) `PLATFORM_ENABLED` kaldır + yeniden başlat: ekran 404, restoranlar etkilenmez; (2) gerekirse `ALTER ROLE app_platform NOLOGIN`; (3) sürüm geri alma. Tablolar ve politika kalır; eski sürümün M6'sı yeni politika ifadesini tanımadığı için **alarm** verir, kesinti değildir (`deploy.md` §11.3'e yazılır).
- PR-2'den önceki sürüme dönülürse bulgu s yeniden açılır: ADR-066'nın kapanış görevi canlıdaysa önce o durdurulur.
- Yeni sırlar (`app_platform` parolası, `PLATFORM_TOTP_KEY`) sır envanterine girer. Anahtar değişirse `reset` ile yeniden kurulum gerekir.

### Reddedilen alternatifler

**Kimlik**
- **A — `users`'a `platform_admin` rolü ya da bayrağı:** tek bir rol denetimi hatası restoran yöneticisini bütün müşterilerin üstüne çıkarır; `app_tenant` bu tabloya yazabiliyor. ADR-046 S6 sınır (3)'e aykırı.
- **B — E-posta kodu:** ADR-062 bulgu d. **C — Passkey:** sahte siteye karşı daha güçlü, ama yeni kütüphane ve cihaz kaybında aynı `reset` yolu. K1 sonradan eklenmesine engel değil.
- **D — Google/Cloudflare ile giriş:** yeni dış hizmet; o hesap giderse yönetim de gider.
- **E — Restoran JWT'sine `type: platform`:** aynı sır iki dünyayı imzalar; tek doğrulama hatası ayrımı siler, iptal edilemez.

**Veritabanı**
- **F — API'ye `migrator` (ya da başka BYPASSRLS) havuzu:** en az kod. Red: internete açık süreçte bütün restoranların bütün verisi. ADR-046 S6 sınır (2)'ye aykırı.
- **G — `app_platform`'a doğrudan tablo yetkisi** (`tenant_subscriptions` UPDATE, `audit_logs` INSERT ya da yalnız kendi tablolarında): daha az fonksiyon. Red: `complimentary` ve `locked` dahil her değer iz bırakmadan yazılırdı (ADR-053 B1), dekont kontrolü sessizce kör olurdu (bulgu e), kendi tablolarında bile sahte olay ve uzatılmış oturum mümkün olurdu.
- **H — Bütün kuralları SQL fonksiyonuna taşımak:** Red: gün, saat dilimi ve IBAN kuralları iki dilde yaşar, zamanla ayrışır.
- **I — Betiği API'den süreç olarak başlatmak:** `migrator` parolası API sunucu ayarına girerdi; F ile aynı sonuç.

**Yer**
- **J — Aynı adreste `/platform` rotası:** aynı köken. Restoran uygulamasındaki tek bir betik açığı platform oturumunu kullanabilirdi.
- **K — Ayrı API süreci:** ayrımın en güçlü hâli. Şimdilik red: tek kullanıcı için ikinci süreç, yayın ve izleme; K3 zararı zaten sınırlıyor. İkinci sunucu gelirse yeniden bakılır.
- **L — Yalnız SSH tüneliyle açılan ekran:** teknik olmayan ürün sahibi bugünkü engele geri döner.

**İşlem**
- **M — Ekrandan geri almayı ilk sürüme koymak:** eski duruma dönme, serbest kalan dekont ve yeni olay türü ilk sürümün en karmaşık parçasıydı. K7'de ertelendi. **N — Yanlış ödeme satırını silmek:** iz kaybolur.

### Testler

- **Yetki (gerçek rollerle, `current_user` doğrulanarak):** `app_tenant`, `app_admin`, `app_signup`, `cron_purger`, `ops_readonly` dört platform tablosunda `42501`; fonksiyonlarda da (tek istisna `cron_purger` → `platform_purge`). `app_platform` **bütün** tablolarda sıfır yetki (katalogdan sayılır, elle liste değil), `reference_owner` ve `platform_purge`'da `42501`.
- **Bekçi:** PUBLIC EXECUTE, `pg_temp`'in sonda olmaması, fazladan tablo yetkisi, `audit_logs` ekleme politikasının eski ifadeye dönmesi → her biri beklenen ihlali verir, mesaj okunur.
- **Sahte kanıt:** `app_tenant` kendi işletmesine `subscription.payment_recorded` ekleyemez (politika hatası), başka olay ekleyebilir; kayıt, süpürme, bootstrap ve betik yolları hâlâ yazar.
- **Sahip:** fonksiyon RLS'i aşamayan bir role devredilince dört fonksiyon **hata verir**, boş dönmez.
- **Kapanış yarışı:** bir işlem abonelik satırını tutup `deleted_at`'i doldururken ödeme, uzatma ve kilit açma bekletilir; kapanış tamamlanınca **üçü de reddedilir**, betik ve ekran yolunda ayrı ayrı. Negatif kontrol: kontrol kilitten önceye alınınca kırmızı.
- **Kimlik ayrımı:** geçerli restoran yöneticisi JWT'si `/platform/*`'da 401; platform çerezi `/orders`, `/users`, `/reports`'ta 401. Restoran kullanıcı uçları `platform_operators` satır sayısını değiştiremez.
- **Köken:** `Origin: https://restoranpos.org` ile kimlikli GET ve POST reddedilir ve yanıtta CORS başlığı **yoktur** (negatif kontrol: router `cors()`'tan sonra takılınca kırmızı). Yanlış `Host` + doğru `X-Forwarded-Host` → 404. 8 KB'ı aşan gövde 413.
- **Sayfa (PR-7'de canlı adrese karşı):** `/`, bir derleme dosyası ve `/api/platform/` dışında `/index.html`, `/assets/`, `/tables`, `/api/orders`, `/api/auth/login`, `/socket.io/` → 404. CSP ve çerçeve başlığı **her** yanıtta. `restoranpos.org`'da çerçeveye alınan sayfa açılmaz.
- **Giriş ve oturum:** 30 dk işlemsizlik, 8 saat tavanı, çıkış sonrası 401. **Aynı kod: çıkıştan sonra ve eş zamanlı iki girişte ikinci ret.** `reset` anında eski şifre, kod ve oturum ölür. Kurulum bağlantısı ikinci kullanımda ve süre dolunca ret; ilk kod yanlışsa veritabanında değişiklik yok; başka hesabın mührü ret. Doğru şifre + 5 yanlış kod → 15 dk kapalı; 50 yanlış şifre → hesap **açık**. Yazılan e-posta hiçbir tabloda ve günlükte yok. Doğru şifreyle eş zamanlı 20 yanlış kod → en çok 5'i karşılaştırılır.
- **Temizlik:** 2 yıldan eski olay ve 90 günden eski sayaç gider, bir gün gençleri kalır.
- **Liste:** yanıt anahtarları birebir K5 kümesidir; geçmişte `open_order_count` yok; silinmiş işletme görünmez.
- **İşlem:** betik ve ekran yolu aynı girdide aynı satırı üretir (ortak vaka tablosu; saat dilimi, ay sonu). Aynı `request_id` iki kez ve eş zamanlı → tek yazma. Aynı dekont iki işletmeye aynı anda → biri geçer; **servis atlanıp `apply` doğrudan çağrılınca da** tekrar dekont, IBAN biçimi, sıfır tutar, geçmiş ya da çok ileri bitiş ret. Süpürme ile ödeme yarışı. İç hesap hem serviste (`platform`) hem fonksiyonda ret, betikte kabul. Denetim yazımı patlarsa durum da değişmez. Denetim içeriği `allowed-keys.ts` ile eşit.
- **Mevcut testler:** `route-auth-coverage` `requirePlatformSession`'ı ayrı bir sınıf olarak tanır (allowlist'e atılmaz).

### Uygulama PR'ları (her biri tek başına birleşebilir; ekran en sona kadar kapalı)

1. **PR-1 Şema (mig 087):** rol, tablolar, fonksiyonlar, `audit_logs` politikası, bekçi ve M6 listeleri, yetki testleri. `db-migration-guard` + `security-reviewer`.
2. **PR-2 Servis:** `loadForUpdate` sırası (bulgu s; **ADR-066 PR-6'dan önce canlıda**), veri arabirimi, hata kodları, `via: platform` ve ekran yolunda iç hesap reddi, dekont araması ortak fonksiyona. Betiğin yarış dışındaki davranışı değişmez. `security-reviewer`.
3. **PR-3 Kimlik:** `platform-operator.ts`, kurulum/giriş/çıkış uçları, oturum, köken denetimleri, kurulum iletisi, gece temizliği, M8. Bayrak kapalı. `security-reviewer`.
4. **PR-4 Abonelik uçları:** liste, geçmiş, üç işlem, `request_id`. `security-reviewer`.
5. **PR-5 Web, salt okunur:** ayrı derleme, kurulum ve giriş ekranı, liste, geçmiş; CSP altında çalıştığı ölçülür. `hci-reviewer` + `turkish-ux-reviewer`.
6. **PR-6 Web, işlemler:** iki sayfalı ödeme onayı ve iki pencere. Aynı kapılar.
7. **PR-7 Belgeler ve açılış:** ön koşul: `cron_purger`'ın `subscription.*` satırı eklemesini ve süresi dolmamış ödeme satırını silmesini engelleyen tetikleyici canlıda ("Dürüst sınır"). `deploy.md` (nginx bloğu ve başlıkları, rol parolası, kurulum, kapatma sırası, §13 ekran yolu ve K7 düzeltme yordamı), DNS kaydı [USER], sayfa testleri, listenin canlıda okunması. `security-reviewer`; sunucu adımları ürün sahibinin o seferki onayıyla (ADR-060).

Sıra: 1 → 2 → 3 → 4 → 5 → 6 → 7.

### Sonuçlar

- (+) Ürün sahibi havaleyi tarayıcıdan işaretler; sunucu bağlantısı ve kırık cam gerekmez.
- (+) Restoran uygulamasındaki hiçbir açık platform yetkisine dönüşemez; platform rolü restoran verisini okuyamaz.
- (+) Ödeme kanıtı artık restoran tarafından uydurulamaz; bu kazanç ekran açılmadan, PR-1 ile gelir.
- (−) Yeni rol, dört tablo, on iki fonksiyon, iki sır, bir alan adı. Tek kişilik ekran için az değil; karşılığı ayrımın yetkiyle sağlanması.
- (−) `apply`'daki sınırlar `service.ts`'i kaba hâliyle tekrarlar. Sınır değişirse ikisi birden değişmeli; ortak vaka testi yakalar.
- (−) **Yanlış ödeme kaydı ekrandan düzeltilemez** (K7); iki sayfalı onay ihtimali azaltır, sıfırlamaz.
- (−) Telefon kaybında ürün sahibi sunucu adımına muhtaçtır.
- (−) "Alındı" düğmesi paranın geldiğini **doğrulamaz**; insan beyanıdır (ADR-046 K10).

### Doğrulanmamış

- Canlı nginx'in `Host` başlığını aynen ilettiği ve bugün hangi başlıkları eklediği; `deploy.md`'de tam yazılı değil. PR-7'de ölçülür.
- `certbot`'un yeni alt alanı mevcut kurulumla sorunsuz eklediği.
- ~~Ortak arayüz bileşenlerinin kısıtlı CSP altında satır içi stil isteyip istemediği (PR-5).~~ **Ölçüldü (2026-12-27, PR-5; derlenmiş sayfa, Chromium):** `unsafe-inline` gerekmiyor. Nginx'in göndereceği tam değer (`apps/web/vite.platform.config.ts` `PAGE_HEADERS`; `e2e/tests/s13-platform-page.spec.ts` derlenmiş sayfayı bununla açar):
  `default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`
  - K4.2'deki en az listeye eklenenler: `style-src 'self'` ve `font-src 'self'` (yazı tipleri sayfanın kendi derlemesinde).
  - React'in `style={{…}}` kullanımı, açılır kutu ve ipucu bileşenleri engellenmiyor. **`sonner` (bildirim) kullanılamaz:** içe aktarılınca `<style>` ekliyor, engelleniyor. **Ortak `Dialog` açılıyor ve çalışıyor**, yalnız arkadaki sayfanın kaymasını durduran `<style>` engelleniyor; PR-6 bunu hesaba katar.

### Kapsam dışı

Ekrandan ödeme geri alma (K7, sonraki ekleme) · veri silme onayı (ops betiği, K9) · restoran adına giriş yapma ya da ekranını görme · müşteri, sipariş, ciro, kullanıcı bilgisi · çok şubeli yönetim, işletmeleri gruplama · grafik, gelir raporu, dışa aktarma · elle **kilitleme** · iç hesap yapma ve yeni işletme açma (betikte) · davet kodu üretme · işletme adı/kodu değiştirme, kullanıcı şifresi sıfırlama · kartla ödeme, fatura, ödeme defteri, plan/fiyat (S5) · saklama ve silme (S7) · müşteriye "ödemeniz alındı" e-postası · telefon uygulaması · platform hesapları arasında yetki düzeyi.

### Kardeş artefaktlar (Accepted olunca)

`decisions.md` dizin satırı · ADR-053 K5.4 notu · ADR-041 Amd5 notu (ekleme politikası) · ADR-056 şablon listesi · ADR-062 S6 işaretçisi · ADR-066 K7 kaydı ve "S6'dan beklenenler" bölümü (onay ekranda değil, betikte) · PUSULA S6 satırı · `deploy.md` §11.3, §12.2, §13 · `docs/domain/glossary.md` ("platform yöneticisi") · KVKK envanteri (`platform_events` 2 yıl) · `docs/architecture/` container diyagramı.

### Ürün sahibinin cevapları (2026-12-26: dördünde de öneri kabul edildi)

**S1 — Listede müşterinin e-posta adresi de görünsün mü?** — **Öneri: hayır.** Yeni müşteri kaydolunca adı ve e-postası size zaten posta ile geliyor. Ekranda ne kadar az kişisel bilgi olursa, bir gün hesabınız ele geçirilse o kadar az şey sızar.

**S2 — Müşteri ödediğinde yeni süre hangi günden başlasın?** — **Öneri: hesabı hâlâ açıksa kalan gününün üstüne eklensin; kilitlenmişse ödemeyi işaretlediğiniz günden başlasın.** Erken ödeyen gün kaybetmez, geç ödeyen kapalı kaldığı günlerin parasını vermez. Ekran tarihi böyle doldurur, siz isterseniz değiştirirsiniz.

**S3 — Bu ekrana kim girebilsin?** — **Öneri: şimdilik yalnız siz.** İkinci bir kişi gerekirse sonradan kendi hesabıyla eklenir; şifre paylaşılmaz.

**S4 — Ekran kendiliğinden kapansın mı?** Her girişte şifrenizle birlikte telefonunuzdaki doğrulama uygulamasının 6 haneli kodu sorulacak. — **Öneri: 30 dakika dokunulmazsa ya da girişten 8 saat sonra kapansın.** Bilgisayarı açık unutursanız başkası müşterilerinizin hesabını değiştiremez; karşılığı, günde birkaç kez yeniden kod girmek olabilir.
