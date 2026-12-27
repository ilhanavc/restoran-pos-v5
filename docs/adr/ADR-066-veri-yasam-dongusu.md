## ADR-066: Kilitli işletmenin verisi — sakla, indirt, uyar, onayla, sil; süre ayardan okunur, ayar yoksa hiçbir şey silinmez

- **Durum**: Accepted (2026-12-26, ürün sahibi; beş soru da önerildiği gibi cevaplandı. Güvenlik incelemesinin şartları işlendi). Saklama süresi avukattan gelene kadar ayar boştur ve **hiçbir şey silinmez**.
- **Tarih**: 2026-12-26
- **İlişki**: **ADR-046** K3-S7, K6, K9-AS3, K10-S7 (bu ADR'nin görevi) · **ADR-053** (kilit; K1.4 `deleted` durumunu buraya bıraktı) · ADR-054 (RLS'siz tablo ve `SECURITY DEFINER` bekçisi) · ADR-041 (force-RLS) · ADR-055 K6.4 (tekrar deneme izi) · ADR-056 (e-posta) · **ADR-057** K4 (onay kaydının silinmesi buraya bırakıldı) · ADR-047 K5 ve ADR-049 (geri alma) · ADR-023, ADR-051 (yedekler) · ADR-060 (`ops_readonly`) · ADR-062 K5 (kendi şifresi) · ADR-063, ADR-064 (iade ve indirim verisi) · **ADR-065** (S6 platform ekranı, paralel yazılıyor)
- **Kapsam kapısı (ADR-046 K4)**: v3'te yok; K3 listesinde **S7** olarak var; "hedef değil"de değil; PUSULA Katman 3 "Veri yaşam döngüsü" satırı (`docs/roadmap-v51-coklu-sube.md:135`).

### Bağlam

Deneme ya da ödeme bitince hesap kilitleniyor, ama sonrası yok: veri süresiz duruyor. ADR-046 K9-AS3 kararı: **sakla → indirilebilir → süre sonunda sil**. Süreyi avukat verecek. "90 gün" örnektir, karar değildir (`ADR-046:175`). Kod süreyi beklemez, ama süre gelmeden tek satır da silmez.

| # | Kodda tespit | Yer |
|---|---|---|
| a | Kilit anı `tenant_subscriptions.locked_at`'te; yalnız `lock_subscription()` yazar, kilit açılınca boşalır | `075:64`, `:76-82`, `:206-210` |
| b | `tenants.deleted_at` kolonu var, **dolduran kod yok**; dolarsa giriş, oturum yenileme, yazıcı ajanı ve arayan köprüsü o işletmeyi reddediyor | `ttl-cleanup.ts:433`; `tenantResolution.ts:128,189`; `tenant-token.ts:50`; `bridge-token.ts:168` |
| c | Silinmiş işletmeye ödeme ya da süre uzatma reddediliyor, **ama kontrol kilitten önce**: `deleted_at` okunuyor, `FOR UPDATE` sonra geliyor. Kapanışın kilidini bekleyen ödeme bayat bilgiyle geçer | `subscriptions/service.ts:172-191` |
| d | Gece temizliği `deleted_at` dolu işletmeyi **atlıyor**: kayıtları süresiz kalırdı. Kodun kendisi bunu "offboarding yazılırken kapatılmalı" diye bırakmış | `ttl-cleanup.ts:422-453`; `kvkk-data-inventory.md:154` |
| e | `app_tenant`, `tenants`'ta yalnız SELECT; `audit_logs` ve `refunds`'ta silme yolu yok | `074:58-64`; `063:136-144`; `085:66-70` |
| f | Onay defteri (`legal_acceptances`) silinemez: tetikleyici `migrator`'ı da reddediyor; işletmeye FK'sı yok | `078:68-70`, `:132-138` |
| g | Kilitliyken okuma ve indirme açık; yazma kapalı liste dışında 403. Müşteri rehberi indirme ucu var (yalnız yönetici), işletmenin **tamamı** için yok | `authenticate.ts:45,88-95`; `customers/index.ts:601-606` |
| h | Kilit e-postası yalnız deneme bitince gidiyor; ödenmiş dönemi biten müşteri **hiç e-posta almıyor** | `subscription-notices.ts:8-12` |
| i | Yedekler: sunucuda 3 gün, IONOS'ta 30 gün (kilitli, erken silinemez), Storage Box'ta **180 gün**; hepsi `age` ile şifreli | `backup-strategy.md:135,139,169,218-219` |
| j | Geri yüklemeden sonra silmeleri yeniden uygulama reçetesi var, ama yalnız tek tek müşteri ve personel için | `backup-strategy.md:294-335` |
| k | API tek süreç, `tsx` ile koşuyor; uygulama havuzu 10 bağlantı, sorgu üst süresi 30 sn; görev havuzu 3 bağlantı | `run-api.sh:13`; `index.ts:97-101`, `:126-131` |
| l | `exceljs` API'nin bağımlılığı (bugün yalnız içe aktarma betiğinde) | `apps/api/package.json:27` |

**Tablo sayımı (migration 000–086, 2026-12-26'da koddan sayıldı).** 40 tablo açılmış, düşürülen yok. ADR-065'in 087'si işletmeye bağlı bir tablo daha ekler (`platform_events`, kalır); K7 bekçisi onu da ister.

| Küme | Sayı | Tablolar |
|---|---|---|
| `tenant_id` taşıyan, force-RLS'li | **32** | K5'teki silme listesinin tamamı |
| `tenant_id` taşıyan, RLS'siz | **4** | `tenant_subscriptions`, `email_deliveries`, `legal_acceptances`, `signup_fingerprints` |
| İşletmeye başka adla bağlı | 1 | `signup_invites.used_tenant_id` (`079:149`) |
| Bağsız | 3 | `tenants` (kendisi), `legal_document_versions`, `signup_requests` |

`tenants`'a FK'sı olan 34 tablo: **CASCADE 8** (`agents`, `print_jobs`, iki anahtar tablosu, `tenant_subscriptions`, `account_link_tokens`, `login_challenges`, `trusted_devices`), **SET NULL 2** (`audit_logs`, `email_deliveries`), **engelleyen 24** (NO ACTION ya da RESTRICT). Yani `DELETE FROM tenants` bugün reddedilir; üstelik `audit_logs`'u sahipsiz bırakır ve abonelik satırını götürür (satır yok → kapı açık, ADR-053 K3.5).

### K1 — Durumlar ve saat

Yeni abonelik durumu **eklenmez**: işletme sonuna kadar `locked` kalır. Silme süreci ayrı bir platform tablosunda, `tenant_closures`'ta izlenir (K8).

| Aşama | Ne demek | Geri dönülür mü |
|---|---|---|
| 1. Bekleme | `locked`; okur, indirir | Evet: ödeme ya da kilit açma |
| 2. Uyarıldı | İlk uyarı gitti, silme tarihi kesinleşti | Evet, aynı yolla |
| 3. Onaylandı | İnsan onayı verildi (K6) | Evet, aynı yolla ya da onayı geri alarak |
| 4. Kapandı | `tenants.deleted_at` dolu, oturumlar silinmiş, giriş yok; **en az 24 saat** beklenir | Evet, yalnız işletmeci "vazgeç" ile. Veri tam |
| 5. Silindi | Bütün satırlar **tek işlemde** gider; iskelet satır ve silme kaydı kalır | **Hayır.** Yalnız yedekten |

Arada "yarım silinmiş" diye bir durum yoktur: işlem ya tamamlanır ya hiç olmamış sayılır (K4).

1. **Saat `locked_at`'te başlar.** Deneme bitişi, son sipariş ve son giriş ölçü değildir: ilki kilitten önce, ötekiler müşterinin girip bakmasıyla oynar.
2. **Süre:** `TENANT_DATA_RETENTION_DAYS` (gün, 30–3650 arası tam sayı). Boş, bozuk ya da aralık dışı → **kapalı**: uyarı gitmez, tarih gösterilmez, silme başlamaz. Bozuk değer açılışta alarm üretir. Sıfır ve "sınırsız" diye özel değer yoktur. Değer veritabanı fonksiyonlarına **parametre olarak geçer ve orada yeniden denetlenir**: `NULL` ya da 30–3650 dışı → hata, hiçbir şey yazılmaz. Uygulamadaki bir ayrıştırma hatası tek başına silme başlatamaz.
3. **Silme tarihi** = en geç olanı: `locked_at` + süre · ilk uyarının **gerçekten gönderildiği** an + 30 gün. Süre ilk kez girildiğinde aylardır kilitli duran işletme aynı gece silinmez, önce 30 gün uyarılır.
4. Tarih ilk uyarıyla yazılır ve **öne çekilmez**. Ayardaki süre sonradan uzarsa silme anında uzun olan geçerlidir; ayar kaldırılırsa hepsi durur.
5. **Saati durduranlar:** ödeme · kilidin açılması (deneme uzatma, iç hesap yapma dahil) · işletmecinin **"beklet"** işareti (mahkeme, itiraz, ödeme görüşmesi; sebep listeden: `dispute`, `legal`, `payment_talks`, `other`). İlk ikisi süreci **sıfırlar**: yeni kilit yeni `locked_at` demektir, eski uyarı ve onay geçersizdir (`tenant_closures.locked_at` ile abonelik satırındaki değer eşit değilse kayıt bayattır). "Beklet" yalnız durdurur.
6. **Girip bakmak ya da veri indirmek saati durdurmaz.** Durdursaydı hiç ödemeyen biri veriyi sonsuza dek tutturabilirdi.

**Reddedilenler:** (A) `tenant_subscriptions.status`'e `deleted` eklemek: CHECK, önbellek, web ve mobil şeması birden değişir; ticari durum ile veri durumu karışır. (B) Tarihi her seferinde ayardan hesaplamak: ayar kısalınca müşteriye söylenen tarih öne gelir. (C) Süreyi koda örnek değerle (90) yazmak: avukat cevabı gelmeden silme başlar. (D) Süreyi veritabanında ayar satırı yapmak: tek değer için ekran ve yetki gerekir; ortam değişkeni sürüm çıkarmadan değişir ve yokluğu açıkça "kapalı" demektir.

### K2 — Uyarılar

1. **İki uyarı + bir kapanış iletisi:** 30 gün kala, 7 gün kala, kapanış günü. Alıcı: işletmenin e-postası olan bütün **yöneticileri** (bugünkü kural, `subscription-notices.ts:14-18`). Şablonlar: `subscription.deletionNotice` (tarihli), `subscription.dataDeletion`.
2. İleti şunları söyler: silme tarihi, neyin silineceği, verinin nasıl indirileceği (giriş ekranı bağlantısı), nasıl devam edileceği. **Dosya ya da dosya bağlantısı e-postaya konmaz.** Tanıtım cümlesi yoktur (ADR-056 K1.2).
3. **Uyarı gitmeden silme yok, ve bunu veritabanı doğrular.** `record_deletion_notice` çağıranın sözüne güvenmez: `email_deliveries`'te bu işletmenin, bu şablonun ve **bu kilit dönemi ile bu uyarı türünün** anahtarını taşıyan (`subscription.deletionNotice:<işletme>:<locked_at saniyesi>:<30|7>:<kullanıcı>`), `status = 'sent'` olan en az bir satır arar; damga olarak o satırın `sent_at`'ini yazar. Satır yoksa hata. Gönderilemeyen diğer yöneticiler önizlemede listelenir. Defter 90 günde silindiği için damga `tenant_closures`'a kopyalanır.
   - *Sınırları:* `sent` yalnız "sağlayıcı kabul etti" demektir. Defteri `app_tenant` güncelleyebilir (`077:28-29`), yani bu kontrol hataya karşıdır, ele geçirilmiş API'ye karşı değil; onun karşılığı insan onayıdır.
   - 7 gün uyarısı gecikirse silme de gecikir: son uyarıdan en az 7 gün geçmiş olmalıdır.
4. E-postası olan yönetici yoksa ya da gönderim kalıcı reddedildiyse süreç **durur** ve alarm verir. İşletmeci müşteriye başka yolla ulaşınca bunu tarihi ve yoluyla ops betiğinden kaydeder (`bildirim-elle`; tarih gelecekte ya da kilitten önce olamaz); aynı 30 ve 7 gün kuralı bu tarihten işler.
5. **Kapanış iletisi** 4. aşamaya geçilirken gider. Adres `users`'ta durduğu ve kuyruk bellekte olduğu için silmeden önce gönderilir; `sent` olmasa bile 24 saat sonra silme sürer, durum kayda yazılır.
6. **Web şeridi:** kilitli şeride, tarih kesinleşince "Verileriniz {{deletionDate}} tarihinde silinecek" ve "Verilerimi indir" düğmesi eklenir. Süre ayarı yokken tarih **söylenmez**.
7. Bulgu h bu ADR'de kapanmaz (ödenmiş dönem kilit iletisi S5'in işi), ama silme uyarısı `lock_reason`'a bakmaz; ödeyen müşteri de iki uyarı alır.
8. **Canlı restoran:** bildirim üreticisi `TENANT_ID`'yi zaten atlıyor; yeni üretici aynı kemeri taşır.

**Reddedilenler:** tek uyarı (bir ileti kaçarsa veri habersiz gider) · yalnız ekranda uyarı (kilitli müşteri programı açmaz) · personele de göndermek (ödeme ve veri kararı onların değil).

### K3 — İndirme: tek Excel dosyası

1. **Biçim `.xlsx`, her konu ayrı sayfada.** Restoran sahibi çift tıklayıp açar; Türkçe harf ve ayraç sorunu yoktur. `exceljs` zaten kurulu, yeni bağımlılık gelmez. Satır üst sınırına (1.048.576) gelen konu "Siparişler 2" diye devam eder.
2. **Sayfalar:** Özet (işletme, tarih aralığı, sayfa başına satır sayısı, "nasıl okunur") · Siparişler (indirim dahil) · Sipariş ürünleri (seçenekleriyle) · Ödemeler · İadeler · Müşteriler · Telefonlar · Adresler · Kategoriler · Ürünler ve porsiyonlar · Özellikler · Bölgeler ve masalar · Personel (kullanıcı adı, rol, e-posta) · Ayarlar (fiş metinleri, saat dilimi). Başlıklar Türkçe, tarih işletmenin saatiyle, tutar TL sayısı (yalnız gösterimde kuruştan çevrilir).
3. **Dosyaya girmeyenler, gerekçesiyle:** şifre özetleri, oturum, cihaz ve kod kayıtları, ajan ve köprü anahtarları (sır) · fiş kuyruğu ve arama kaydı (30 günde zaten silinen teknik kopya) · denetim günlüğü (kendi ekranında CSV'si var) · e-posta defteri, onay kaydı, abonelik (platformun kaydı). Her dışlama K7'deki kayıtta sebebiyle durur.
4. **Restoranın kendi müşterilerinin kişisel verisi dosyaya girer**: ad, telefon, adres, not. Bu verinin sorumlusu restorandır, biz işleyeniz (ADR-046 K6); eksik vermek veriyi rehin tutmak olur. **Serbest metinler de girer:** `orders.note`, `order_items.note`, `payments.note`, `payments.payer_label`, `payment_items.payer_label`; restoranın yazdığı kayıttır, eksik verilmez. **İstisna:** silinmiş ("Anonim") müşterinin eski siparişlerinde teslimat adresi, tarif ve bu beş alanın **hepsi boş** yazılır; kişinin sildirdiği veri dosyayla geri çıkmaz. *Kalan sınır:* müşteriye bağlanmamış bir siparişin notuna ya da "ödeyen" alanına elle ad yazılmışsa program bunu tanıyamaz, dosyada kalır. İndirme penceresi "Bu dosyada müşterilerinizin telefonu ve adresi var, güvenli saklayın" der.
5. **Kim:** `authorize(['admin'])` + **kendi şifresi** (`auth/own-password.ts`, ortak sayaç). Kasada açık kalmış ekrandan bütün müşteri listesi alınamasın. Yalnız kendi işletmesi; işletmeci ve platform ekranı bu dosyayı **üretemez, indiremez** (ADR-046 S6 sınırı 1).
6. **Ne zaman:** abonelik durumundan bağımsız. `POST /account/exports` kilitliyken açık uçlar listesine **17. uç** olarak girer (`LOCKED_WRITE_ALLOWLIST`; bugün 16, ADR-053 Amd 2026-12-23).

**Üretim ve teslim**

7. `POST /account/exports` iş satırı açar (`tenant_exports`, force-RLS). Üretim API sürecinde, **sunucuda aynı anda tek iş**. Okuma uygulama havuzuyla, `withTenant(..., { consistentRead: true })` içinde, anahtar sıralı 1.000'lik parçalarla: RLS başka işletmenin satırını okutmaz, dosya tek anın fotoğrafıdır. Üretimin tamamı en çok 10 dakika sürer, aşarsa `failed` olur ve veritabanı işlemi bırakılır.
8. Dosya `/var/lib/restoran-pos/exports/` altına yazılır (klasör 0700, ad rastgele kimlik; Nginx kökünün, sürüm klasörünün ve `pg_dump` yedeğinin dışında). **24 saat** sonra silinir. Saatlik görev ve açılış, süresi geçmiş ya da sahipsiz dosyaları temizler.
9. *(Amendment 2 değiştirdi: uç `POST` oldu, şifre yeniden sorulur.)* İndirme: `GET /account/exports/:id/file`, oturum anahtarıyla (`Authorization` başlığı). Kayıt `withTenant` ile aranır, başkasınınki 404. `Cache-Control: no-store`. En çok 5 indirme.
10. **ADR-046 K10 "kısa ömürlü imzalı bağlantı" istiyordu; bilinçli sapma:** bağlantı hiç üretilmez. Giriş anahtarı zaten imzalı ve 30 dakikalıktır; adres çubuğuna, sunucu günlüğüne ya da e-postaya düşecek bir bağlantı yoktur. K10'un amacı (kalıcı ve paylaşılabilir dosya adresi olmasın) daha sıkı karşılanır. `security-reviewer` onaylar.
11. **Sınırlar:** işletme başına 24 saatte 3 istek · toplam 500.000 satır · dosya 200 MB. Aşan iş `too_large` olur, ekran desteğe yönlendirir, alarm düşer. 200 MB'lık sınır gerçek veriyle ölçülmedi.
12. **Yük kapısı:** PR-2'de 200.000 satırlık üretim sırasında API'nin olay döngüsü gecikmesi (p99) ölçülür. 50 ms'yi aşarsa üretim ayrı iş parçacığına (`worker_threads`) alınır, alınmadan yayınlanmaz. Canlı restoranın kasası bu dosya yüzünden yavaşlayamaz.
13. **Denetim:** `tenant.export_requested`, `tenant.export_downloaded`; içerik değil, satır sayısı ve boyut.

**Reddedilenler:** (A) ZIP içinde CSV'ler: yeni bağımlılık, kullanıcı on dört dosyayı ayrı açar, Excel sütunları yanlış ayırabilir. (B) JSON ya da SQL dökümü: restoran sahibi açamaz. (C) Dosyayı üretirken doğrudan yanıta akıtmak: diske yazmaz, ama yavaş internette veritabanı işlemi ve havuz bağlantısı açık kalır. (D) Dosyayı e-postayla göndermek: müşteri listesi posta kutularında ve sağlayıcıda kalır. (E) Süre dolunca dosyayı kendiliğinden üretip saklamak: sildiğimiz verinin yeni kopyası olur. (F) İşletmecinin müşteri adına indirmesi: destek kimliği bütün müşteri listelerine açılır.

### K4 — Silmeyi kim yapar: insan onaylar, dar yetkili görev siler

**Seçilen: iki anahtar.**

- **Onay, "beklet", "vazgeç" ve "başka yolla bildirdim"** yalnız `migrator` ile koşan ops betiğinden yazılır (`apps/api/scripts/tenant-closure.ts`). API sürecindeki hiçbir rol yazamaz. **S6 ekranı da yazamaz**, yalnız gösterir: onun rolü (`app_platform`) aynı API sürecinde yaşar, onay oradan verilebilseydi iki anahtar tek süreçte toplanırdı.
- **Silme** gece görevinden, `cron_purger` kimliğiyle, yalnız `SECURITY DEFINER` fonksiyon çağırarak (sabit `search_path`, `pg_temp` en sonda, PUBLIC'ten geri alınmış EXECUTE). `cron_purger`'a hiçbir tabloda yeni DELETE yetkisi **verilmez**.
- **`close` ve `run` fonksiyonlarının sahibi `tenant_purger`'dır (NOLOGIN, NOBYPASSRLS); bağlamı hedef işletmeye kurar, doğrular. `RETURNING` ikinci kattır.** Yani `lock_subscription()` deseninin tersi: orada sahip RLS'i aşmak zorundadır, burada **aşamamalıdır**. Yanlış yazılmış bir `WHERE` başka restoranın satırını görmez bile. Rolün parolası ve bağlantısı yoktur, sır envanterine girmez.

Böylece API süreci ele geçse bile saldırgan yalnız zaten onaylanmış ve günü gelmiş bir işletmeyi silebilir. Betiği yanlış çalıştıran işletmeci de günü gelmemiş birini silemez.

| Fonksiyon (`days` = K1.2'deki süre, içeride denetlenir) | Ne yapar | Sahibi | EXECUTE |
|---|---|---|---|
| `record_deletion_notice(tenant, kind, days)` | K2.3'teki `sent` satırını doğrular, damgayı yazar. İlk uyarıda silme tarihini **kendisi** hesaplar (K1.3), çağırandan tarih almaz. Yalnız platform tablolarına dokunur | `migrator` | `cron_purger` |
| `tenant_purge_preview(tenant)` | Yalnız sayar: tablo, satır, "silinir / kalır / anonimleşir" | `migrator` | yalnız sahibi (betik) |
| `tenant_purge_close(tenant, days)` | 3 → 4: `deleted_at` doldurur, `refresh_tokens`, `login_challenges`, `trusted_devices`, `account_link_tokens` siler | **`tenant_purger`** | `cron_purger` |
| `tenant_purge_run(tenant, days)` | 4 → 5: bütün silme, bitiş kontrolü, `purged_at` ve denetim satırı. **Tek işlem** | **`tenant_purger`** | `cron_purger` |

**`tenant_purger`'ın ihtiyacı (hepsi migration C'de)**

| Nerede | Yetki / politika |
|---|---|
| K5'teki 32 tablo + `tenant_exports` | `SELECT, DELETE`. Genel işletme politikası (`FOR ALL`) olan tablolarda ve `account_link_tokens`, `login_challenges`, `trusted_devices`'ta politika **zaten yeterli** (rol belirtmezler) |
| `audit_logs`, `refunds`, `agent_registration_keys`, `caller_bridge_keys` ve yeni `tenant_exports` | Silme politikası yok (`063:148`, `085:58-64`, `070:149-162`, `073:101-114`; sonuncusunda bilerek açılmaz) → beşine **yalnız bu role** `FOR DELETE TO tenant_purger USING (<işletme eşitliği>)`. `app_tenant` için hiçbir şey değişmez, denetim ve iade kaydını yine silemez |
| `audit_logs` | Ayrıca `UPDATE (actor)` ve `FOR UPDATE TO tenant_purger` politikası (`USING` + `WITH CHECK`), `INSERT` (kapanış ve silme olayı; var olan ekleme politikası yeter; 087'nin `subscription.*` kısıtı `tenant.*` olaylarına değmez) |
| `tenants` | `SELECT`, yalnız `UPDATE (name, slug, deleted_at)` |
| `tenant_closures` | `SELECT`, yalnız `UPDATE (closed_at, purged_at, purged_counts)`. **Onay kolonlarını yazamaz** |
| `tenant_subscriptions` | `SELECT` + `UPDATE (updated_at)`. Bu satır yazılmaz; PostgreSQL `FOR UPDATE` kilidi için en az bir kolonda UPDATE ister ve en zararsızı budur |
| `protected_tenants` | `SELECT` |
| Diğer her şey | **Hiç** |

- **RLS'siz tablolar korumasız kalır, açıkça:** `tenants` ve `tenant_closures`'ta RLS yoktur (ADR-054). Oradaki hatalı bir `WHERE`'i yalnız `RETURNING` denetimi, kolon düzeyi yetki ve `tenants`'taki koruma tetikleyicisi (K6) durdurur; üçü de işlemi geri alır.
- **Bağlam doğrulaması:** fonksiyon başta `app.current_tenant_id`'yi hedefe işlem ömürlü kurar. Sonra şunları ölçer, biri tutmazsa **hata**: hedef `NULL` değil · bağlam hedefe eşit · `current_user = 'tenant_purger'` · bu rol RLS'i aşamıyor ve süper kullanıcı değil. Şarttır, çünkü bağlam boşsa politika hata vermez, **sessizce 0 satır** gösterir: silme hiçbir şey silmez, bitiş kontrolü de 0 sayar ve "silindi" yazılırdı. Eşitlik bitiş kontrolünden hemen önce yeniden ölçülür; ayrıca `tenant_settings`'ten **tam 1** satır silinmiş olmalıdır (her işletmede bir tane vardır). Bağlam çıkışta boşaltılır.
- **Sahiplik devri:** `ALTER FUNCTION … OWNER TO tenant_purger` için `migrator`'ın rolde **SET üyeliği** (`GRANT tenant_purger TO migrator WITH SET TRUE, INHERIT FALSE`), rolün de devir anında şemada **CREATE** yetkisi gerekir. Üyelik kalır (sonraki yenilemelerde gerekir), CREATE aynı migration'ın sonunda geri alınır ve öz-denetim bunu ölçer.
- **Canlıda tek seferlik ön adım:** veritabanının sahibi `postgres`'tir (`deploy.md:267,452`) ve `migrator`'a şema yetkisi **devretme hakkı olmadan** verilmiştir (`000:472`), yani şemada CREATE'i kendisi veremez. PR-6 yayınından önce süper kullanıcıyla bir kez: `GRANT USAGE, CREATE ON SCHEMA public TO migrator WITH GRANT OPTION`. `deploy.md` §6'ya yazılır. Unutulursa sahiplik devri hata verir, migration'ın tamamı geri alınır, canlı etkilenmez.
- **Sonraki migration'lar:** silme fonksiyonunu yenileyen her migration aynı kalıbı izler (CREATE ver, `SET LOCAL ROLE tenant_purger`, yenile, rolü bırak, CREATE'i geri al).
- **Katalog bekçisi sahibi de denetler:** `catalog-guard.ts` bugün `SECURITY DEFINER` fonksiyonun `search_path`'ini ve EXECUTE'unu ölçüyor, **sahibini ölçmüyor** (`:448-494`). Listeye beklenen sahip eklenir: `close` ve `run` için tam `tenant_purger` ve RLS'i aşamaz; diğerlerinde bugünkü kural (RLS'i aşan, uygulama rolü olmayan sahip). `tenant_purger` bekçinin rol listesine de girer: tablo ve kolon yetkileri birebir, şemada CREATE yok. Biri fonksiyonu yanlışlıkla `migrator`'a devrederse CI kırmızı olur, fonksiyon da kendisi reddeder.
- **FK etkileri RLS'in dışındadır:** zincirleme silme, boşaltma ve engelleme kontrolünü PostgreSQL **tablo sahibi** kimliğiyle ve politikaları uygulamadan yapar. Bu yüzden `audit_logs.actor_user_id` istisnası (K6) bu tasarımda da **sürer**.

**Neden tek işlem, parça parça değil**

- **Kilit gerekçesi yok:** `DELETE` yalnız sildiği satırları kilitler; başka restoranın okuması ve yazması beklemez. Tablo düzeyindeki kilit yalnız şema değişikliğiyle çakışır. Yayın aynı saatlere düşerse migration `lock_timeout` ile durur, veri bozulmaz.
- **Yarım durum yok:** hata, süreç ölümü ya da yeniden başlatma her şeyi geri alır; ertesi gece baştan dener. "Kaldığı yerden sürdürme" kodu, ara durumda ödeme gelirse ne olacağı ve yarım verinin kurtarılması diye üç ayrı sorun hiç doğmaz.
- **Hedef küçük:** müşteri küçük ve orta restoran; varsayılan üst sınır 100.000 sipariş. Canlıdaki en büyük tablo 23 Aralık'ta yaklaşık 7 bin satırdı (`081:18`).
- **Bedeli:** işlem sürdükçe veritabanı ölü satırları temizleyemez (dakikalar, gece) ve günlük dosyası büyür. İkisi de ölçülür.
- **İndeks şartı:** ebeveyn satır silinirken veritabanı çocuk tabloyu FK için arar. Aynı işlemde silinen çocuklar indekste hâlâ durduğundan, FK kolonunda indeks yoksa süre sipariş sayısının **karesiyle** büyür. İki eksik bulundu, migration C ekler: `orders (merged_into_order_id, tenant_id)` ve `order_item_batches (order_id, tenant_id)` (bugün yalnız `(tenant_id, batch_key)` var, `045:54`).
- **Çağrı biçimi:** açık işlem içinde (`BEGIN` … `COMMIT`), `SET LOCAL statement_timeout = '15min'` ile. Görev havuzunun kendi üst süresi yoktur (`index.ts:131`). Süreç ölürse `COMMIT` hiç gelmez. Önizleme 2 milyon satırı aşan işletmede çalıştırmayı reddeder ve alarm verir.

**Kabul şartı (PR-6, ölçülmeden birleşmez):** yapay veriyle 100.000 siparişlik bir işletme (yaklaşık 300.000 ürün satırı, 100.000 ödeme, 200.000 denetim satırı) silinirken ikinci bir işletmede sipariş açılır ve ödeme alınır. Şartlar: silme **≤ 5 dakika** · ikinci işletmede hiçbir istek kilit beklemez ve p95 süresi silme yokken ölçülenin **1,2 katını** aşmaz · günlük dosyası büyümesi ve en yüksek bellek kayda geçer. Sunucu donanımı geliştirme makinesinden zayıftır; süre canlı sunucunun ölçülmüş bir işiyle oranlanarak yazılır.

**Tutmazsa yedek plan:** 1.000 satırlık parçalar, her parça ayrı işlem, her adım bütün K6 kontrollerini yeniden yapar ve sıradaki dolu tabloyu kendisi bulur. Bu yola yalnız ölçüm sonucuyla ve bu ADR'ye amendment ile geçilir; o zaman "yarım silinmiş" durum K1'e geri eklenir.

**ADR-046 K7'ye gerekli değişiklik.** `ADR-046:107` bugün "hiçbir K3 kalemi (S6 platform yönetimi dahil) restoran verisine RLS'i delerek erişmez" diyor. Silme bu kurala **uyar**: `close` ve `run` RLS'in içinde çalışır. Yalnız `tenant_purge_preview` deler, sahibi `migrator` RLS'i aşar. Bu ADR kabul edilirse ADR-046'ya şu metin aynen eklenir:

> **ADR-046 Amendment (ADR-066, S7).** K7'nin "hiçbir K3 kalemi restoran verisine RLS'i delerek erişmez" kuralına **tek istisna**: silmeden önce satır sayan `tenant_purge_preview`. Tek işletme için çalışır, **yazmaz**, içerik döndürmez (tablo başına sayı, son sipariş ve son indirme tarihi) ve yalnız ops betiğindeki `migrator` çağırabilir. Silmenin kendisi istisna **değildir**: RLS'i aşamayan `tenant_purger` rolüyle, hedef işletmenin bağlamında yapılır. S6 platform ekranı bu fonksiyonların hiçbirini çağıramaz. Yeni bir istisna yeni amendment ister.

**Reddedilenler:** (A) *Tam otomatik silme:* ayardaki bir yazım hatası kimse görmeden geri alınamaz silme üretir. İlk sürümde değil; elle onay yük olursa amendment ile. (B) *Elle SQL:* 32 tablonun sırası ve bütün kontroller insanda kalır. (C) *`app_tenant` + `withTenant`:* `refunds`, `audit_logs` ve anahtar tablolarında silme politikası yok; açmak her restoran oturumuna kendi iade ve denetim kaydını sildirir. (D) *`cron_purger`'a bütün tablolarda DELETE:* `000:483`'ün yasakladığı şey; tek hatalı sorgu herkesi siler. (E) *FK'ları CASCADE yapıp `DELETE FROM tenants`:* yeni tablo sorulmadan silinir, satır satır işletme kontrolü yapılamaz, abonelik satırı ve ödeme izi de gider. (F) *Yalnız `deleted_at` doldurmak:* silme değil dondurma olur (bulgu d). (G) *Giriş yapabilen yeni rol:* yeni parola ve rotasyon satırı getirir; giriş yapamayan sahip rolü aynı daralmayı parolasız sağlar. (H) *Silme fonksiyonlarının sahibini RLS'i aşan `migrator` yapmak* (`lock_subscription()` deseni; bu ADR'nin ilk taslağı): kurulumu daha kolay, ama hatalı tek bir `WHERE` bütün restoranlara ulaşır ve tek engel fonksiyonun kendi yazdığı `RETURNING` denetimi olur. Yanlış satırı veritabanının kendisi engellemelidir.

### K5 — Silme sırası ve kalanlar

**Sıra (32 tablo; koddaki FK'lardan çıkarıldı, çocuk önce):**

1. `trusted_devices`, `login_challenges`, `account_link_tokens`, `refresh_tokens`
2. `print_jobs`, `call_logs`, `caller_bridge_keys`, `agents`, `agent_registration_keys`
3. `refunds` → `payment_items` → `payments` → `order_item_attributes` → `order_items` → `order_item_batches` → `orders` → `order_no_counters`
4. `customer_phones`, `customer_addresses` → `customers` (müşteri siparişten sonra: `orders.customer_id` engelleyen FK, `000:263`)
5. `product_attribute_groups`, `category_attribute_groups`, `product_variants` → `products` → `attribute_options` → `attribute_groups` → `categories` → `tables` → `areas`
6. `audit_logs` (aşağıdaki istisnayla) → `users` → `tenant_settings`

Bu ADR'nin eklediği `tenant_exports` 1. gruba girer; diskteki dosyası da silinir.

**Birleştirilmiş adisyon:** `orders.merged_into_order_id` aynı tabloya bakan engelleyen FK'dır (`042:28-31`). İşletmenin bütün siparişleri **tek ifadede** silindiği için sorun çıkmaz: kontrol ifadenin sonunda yapılır, zincirin tamamı gitmiştir. Parçalı yedek planda bu kolay yol yoktur, zincir uçtan silinir.

**Kalanlar:**

| Kayıt | Ne olur (= bitiş kontrolünün "kalma şartı", K6) | Neden |
|---|---|---|
| `platform_events` (ADR-065 K8, mig 087) | Kalır, dokunulmaz. 2 yılda kendi `platform_purge()`'u siler | "Kim, ne zaman, hangi ödemeyi işaretledi" kanıtı. İşletmenin adını ve kodunu taşımaz, temizlenecek bir şey yoktur |
| `tenants` satırı | Kalır; ad "Silinmiş işletme", kod `silinmis-<kimliğin son 12 hanesi>` | Satır giderse abonelik satırı da gider, kapı açılır; kayıtlar sahipsiz kalır |
| `tenant_subscriptions` | Kalır, `locked` | Kapı kapalı kalsın. Kişisel veri yok (`075:22`) |
| `tenant_closures`, `protected_tenants` | Kalır (ikincisinde silinen işletme zaten bulunamaz) | Silmenin kanıtı: işletmenin kimliği ve `created_at`'i, tarihler, onaylayan kısa ad, tablo başına sayı. Onay defterinin süresi de buradan işler (bulgu f) |
| `audit_logs`: yalnız `subscription.*` ve `tenant.*` olaylarının **kapalı listesi** | Kalır, `actor` boşaltılır; 2 yıl sonra gece temizliği siler | Ödeme işaretleme kanıtı (ADR-053 K7). Diğer denetim satırları tarayıcı bilgisi ve personel bağı taşır (`kvkk-data-inventory.md:152`), silinir |
| `legal_acceptances` | Kalır, dokunulmaz | Sözleşme kanıtı (ADR-057 K4). Silinmesi avukatın vereceği süreyle, ayrı migration ve ADR-057 amendment'ı ile (PR-8) |
| `signup_fingerprints`, `signup_invites`, `email_deliveries` | Kendi süreleriyle silinir (24 ay, 24 ay, 90 gün) | Düz adres yok; tekrar deneme izi işletmeden uzun yaşamalı (ADR-055 K6.4) |

- **Sipariş, ödeme ve iade kayıtları varsayılan olarak SİLİNİR.** Restoranın resmî kaydı kendi yazarkasası ve muhasebesidir (ADR-046 K9-AS1); indirme dosyası elindedir. Bunları bizim tutmamız gerekip gerekmediği **bilinmiyor**, avukata sorulur. Cevap "tutun" olursa bu tablolar kayıtta "anonimleştir"e geçer (boşalanlar: `orders.customer_id`, `delivery_address_snapshot`, `delivery_note`, `note`, `discount_by_name` · `order_items.note`, `created_by_name` · `payments.note`, `payer_label` · `payment_items.payer_label`; tutarlar ve ürün adları kalır) ve fonksiyon bir migration'la yenilenir. Serbest metin ayıklanmaz, **tamamı** boşaltılır: içinde ad ya da telefon olup olmadığı programla bilinemez. Bugünkü kararda bu alanların hepsi satırıyla birlikte silinir.- **Reddedilen: gün başına ciro özetini "ne olur ne olmaz" saklamak.** Amacı yazılamayan veri saklanmaz.
- **Bulgu d'nin politikası:** silinen işletmenin kayıtları normal takvimi beklemez, indirme penceresinden sonra bu akışla silinir. Kalan denetim satırları için `purgeAuditLogs` işletme listesinden `deleted_at` süzgeci kaldırılır (PR-7).

**Veritabanı dışındaki kopyalar:**

| Yer | Ne kadar yaşar |
|---|---|
| Yedekler | En çok **180 gün** (3 / 30 / 180). Erken silinemez, tek işletme için ayıklanamaz; şifreli ve erişime kapalı. "Silindi" cümlesi müşteriye bu süreyle birlikte söylenir |
| Uygulama günlüğü 90 gün, Nginx 14 gün | Müşteri adı ve telefonu yazılmıyor; işletme kimliği ve IP var. Kendi süreleriyle gider |
| Sentry, Brevo | *Doğrulanmamış*: hesap ayarındaki süreler |
| Ürün sahibinin posta kutusundaki "yeni kayıt" iletisi | Elle silinir; betik biterken hatırlatır |
| Dükkândaki ajan ve köprü ayarları | Bizde değil; anahtarları kapanışta geçersizdir |

### K6 — Korumalar

İki ayrı tehlike vardır ve biri için konan koruma ötekini **örtmez**: (1) yanlış işletmenin seçilmesi, (2) doğru işletme seçilmişken yanlış satırların silinmesi.

**1. Hedef koruması: canlı restoran hedef seçilemez.** Beş kattan **biri** bile tutarsa işlem başlamaz:

1. **Durum:** fonksiyonlar yalnız `locked` satırı kabul eder. Canlı restoran `complimentary`; `lock_subscription()` ona dokunmaz, ops betiği onu bu durumdan çıkaramaz (`service.ts:219-226`).
2. **Veritabanında koruma listesi:** `protected_tenants` tablosu. Migration, o an `complimentary` olan **her** işletmeyi yazar (elle isim yazılmaz). Liste değiştirilemez (078 tetikleyici deseni): çıkarmak yeni migration ister, PR'da görünür. Ayrıca `tenants` üzerinde, korunan satırın silinmesini ve `deleted_at`'inin dolmasını **`migrator` dahil herkese** reddeden tetikleyici.
3. **Ortam kemeri:** betik ve görev `TENANT_ID`'yi reddeder. `TENANT_ID` yoksa ya da koruma listesinde **değilse** görev hiç çalışmaz, alarm verir.
4. **Yaşayan veri kontrolü:** `locked_at` + 24 saatten sonra açılmış sipariş varsa silme reddedilir ve alarm verir. Kilitli işletme sipariş açamaz; varsa kilit bilgisi yanlıştır. Bu kat ayara ve duruma dayanmaz, canlı restoran her gün sipariş açar.
5. **İnsan:** onay betiği işletme kodunun **elle yazılmasını** ister. `--force` yoktur.

**2. Satır koruması: silinen her satır hedef işletmenin mi?** Yukarıdaki beş kat bunu ölçmez: hedef doğru olsa da `WHERE` hatalı olabilir. İki kat vardır.

**Birinci kat RLS:** fonksiyonun sahibi `tenant_purger` politikayı aşamaz ve bağlam hedef işletmedir (K4). `WHERE`'i tamamen unutulmuş bir `DELETE` bile yalnız hedefin satırlarını görür; başka restoranın satırı silinemez.

**İkinci kat `RETURNING`:** her `DELETE` ve `UPDATE` aynı kalıptan geçer. RLS'li tablolarda yedek, RLS'siz `tenants` ve `tenant_closures`'ta **asıl** korumadır:

```sql
WITH d AS (DELETE FROM public.orders WHERE tenant_id = p_tenant_id RETURNING tenant_id)
SELECT count(*), count(*) FILTER (WHERE tenant_id IS DISTINCT FROM p_tenant_id)
  INTO v_deleted, v_foreign FROM d;
IF v_foreign > 0 THEN RAISE EXCEPTION 'tenant_purge: % içinde başka işletmenin satırı', 'orders'; END IF;
```

- Hata bütün işlemi geri alır; tek satır kaybolmaz. `tenants`'ta kolon `id`'dir, kural aynıdır.
- Silinen sayı, işlem başında aynı işletme için sayılanla karşılaştırılır; uyuşmazsa hata.
- `RETURNING` yalnız ifadenin kendi satırlarını görür, FK'nın zincirleme etkisini görmez. Kapsanan bütün FK'lar işletme kimliğini de taşır; **tek istisna** `audit_logs.actor_user_id`'dir (`081:13-14`, bilerek dışarıda). Başka işletmenin satırı bu işletmenin kullanıcısını gösteriyorsa yalnız o bağ boşalır, satır silinmez; bugünkü kullanıcı silmeyle aynıdır.
- Statik test: fonksiyon metnindeki her `DELETE FROM` ve `UPDATE` bu kalıptadır. Davranış testi "Testler" bölümündedir ("Satır koruması").

**Diğer korumalar:**

- **Önizleme zorunlu:** `onayla`, önce sayım raporunu basar (tablo başına satır, son sipariş, son indirme ya da "hiç indirmedi", giden uyarılar). `--dry-run` hiçbir şey yazmaz.
- **Son anda yeniden kontrol:** `close` ve `run` kendi işlemlerinde, satırları kilitleyerek şunları yeniden ölçer: süre parametresi geçerli · korunmuyor · `locked` ve `locked_at` aynı · uyarı damgaları dolu ve süreleri geçmiş · onay var · "beklet" yok · tarih geçmiş · yaşayan veri yok · kapanıştan beri 24 saat geçmiş. Biri tutmazsa tek satır silinmeden hata döner.
- **Ödemeyle yarış; bugünkü kod yetmez, düzeltilir:** `loadForUpdate` önce `deleted_at`'i okur, sonra kilidi bekler (bulgu c). Kapanış o arada biterse ödeme bayat okumayla **başarılı olur**: abonelik `active`, işletme kapalı, parasını veren müşteri giremez. Kural: **önce abonelik satırı `FOR UPDATE`, sonra ayrı bir sorguyla `tenants.deleted_at`.** Ayrı sorgu şarttır; varsayılan yalıtımda (READ COMMITTED) kilit alındıktan sonraki yeni ifade güncel veriyi görür.
  - `service.ts` düzeltmesini ADR-065 PR-2 de istiyor: **hangisi önce gelirse** orada, yarışı üreten kırmızı testle yapılır (burada PR-4). Kapanış fonksiyonundan (PR-6) önce canlıda olması şarttır.
  - Kapanış da önce aynı abonelik satırını kilitler, sonra durumu ölçer.
  - **ADR-065'ten şart:** `platform_subscription_lock` ve `platform_subscription_apply` aynı sırayı uygular: kilit, sonra ayrı ifadeyle `deleted_at`; dolu ise ret. Fonksiyonlar `VOLATILE` kalır (`STABLE` olursa çağıranın eski görüntüsünü okur).
  - Sonuç: ödeme önce gelirse kapanış reddedilir; kapanış önce gelirse ödeme reddedilir ve 24 saatlik "vazgeç" penceresi vardır.
- **Açık kalmış oturum:** kapanıştan sonra eski giriş anahtarı en çok 30 dakika yaşar, 24 saatlik bekleme bunu örter.
- **Yarıda kesilme:** işlem bütünüyle geri alınır, işletme "Kapandı" durumunda ve verisi tam kalır, ertesi gece yeniden denenir. Üst üste üç başarısız gece ayrı alarm verir.
- **Bitiş kontrolü tabloya değil şarta bakar:** aynı işlemin sonunda katalogdaki işletmeye bağlı **her** tabloda, bu işletmenin **kalma şartını sağlamayan** satırları sayılır; biri bile varsa hata ve tam geri alma. Silinen tabloda şart "hiç satır yok"tur; `audit_logs`'ta "olay kapalı listede **ve** `actor` boş"; `tenants`'ta "ad ve kod değiştirilmiş, `deleted_at` dolu". Yalnız "bu tablo kalabilir" demek, içinde kalmaması gereken satırı gizlerdi. Şart K7'deki kayıtta yazılıdır; kayıtta olmayan tablo da hatadır. Şartı `true` olanlar (onay defteri, `platform_events`, e-posta defteri, kayıt izleri, abonelik) sayılmaz; `tenant_purger` bunların ilk dördünü okuyamaz bile. Kontrol RLS içinde koştuğu için bağlam doğrulaması olmadan **hiçbir şey kanıtlamaz** (K4).
- **Zamanlama ve yük:** görev 04:40'ta (Türkiye saati) başlar, gecede tek işletme siler; 05:30'dan sonra yeni iş başlatmaz. **Abonelik süpürmesi her saatin 10. dakikasında koşar** (`subscription-sweep.ts:40`), yani uzun süren bir silme 05:10 koşusuna denk gelebilir. Zararsızdır: süpürme kilitli işletmeye dokunmaz, bildirim üreticisi `deleted_at` dolu olanı atlar (`subscription-notices.ts:178`), görev havuzunda boş bağlantı kalır. Saat başı yedeği de silmeyi engellemez ve tutarlı tek anı alır. `lock_timeout` 3 sn. İki süreç aynı işi yapmasın diye işlem ömürlü kilit kullanılır; ikinci bağlantı tutulmaz (bulgu k).
- **Unutulan onay:** tarihi geçmiş ama onaylanmamış işletme varsa haftada bir alarm ve ürün sahibine e-posta. Onay beklemesi gizlice "süresiz sakla"ya dönmesin.
- **Durdurma düğmesi:** ayarı boşaltıp API'yi yeniden başlatmak bütün süreci durdurur.

**Geri yükleme:** yedekten dönülürse silinmiş işletme geri gelir. `backup-strategy.md` §7.2'ye üçüncü liste eklenir (en yeni kaynaktan `tenant_closures`, `purged_at` dolu olanlar) ve betiğe `yeniden-uygula` kipi: listedeki işletmenin kilit ve onay kaydını geri yazar, silmeyi API açılmadan bitirir. Bu kip durum kontrollerini kayıttan beslediği için **kendi kemerleri** vardır, biri tutmazsa o satır atlanır ve hata yazılır:

- listedeki **kimlik ve `created_at` birlikte** geri yüklenen `tenants` satırıyla birebir aynı (yanlış veritabanı ya da elle bozulmuş liste yakalanır),
- işletme `protected_tenants`'ta değil ve `TENANT_ID` değil; geri yüklenen veritabanında koruma listesi boşsa ya da `TENANT_ID`'yi içermiyorsa kip **hiç çalışmaz**,
- önce önizleme basılır, işletme sayısı elle onaylanır,
- satır koruması ve bitiş kontrolü aynen geçerlidir (aynı `tenant_purge_run`).

**Yanlış silme olursa:** kapanıştan sonraki 24 saatte saatlik yedekler tam veriyi içerir. Tek işletmeyi yan veritabanına yükleyip K5'in **ters** sırasıyla geri kopyalama reçetesi PR-7'de yazılır ve yerelde denenir.

### K7 — Bekçi: yeni tablo unutulamaz

`packages/db/src/tenant-data-registry.ts`: işletmeye bağlı **her** tablo için tek satır.

```ts
orders: { purge: 'delete', export: { sheet: 'Siparişler' } },
print_jobs: { purge: 'delete', export: { skip: '30 günde silinen teknik kopya' } },
legal_acceptances: { purge: 'keep', keepWhen: 'true', reason: 'sözleşme kanıtı (ADR-057 K4)', export: { skip: '...' } },
platform_events: { purge: 'keep', keepWhen: 'true', reason: 'işlem kanıtı, 2 yılda platform_purge() siler (ADR-065 K8)', export: { skip: '...' } },
```

`keepWhen`, bitiş kontrolünün kullandığı şarttır (K6). 4. test, SQL fonksiyonundaki şartların kayıttakiyle aynı olduğunu da ölçer.

Dört test, CI'da migration'ları tamamlanmış veritabanında:

1. **Tamlık:** katalogda `tenant_id` ya da `%_tenant_id` kolonu olan tablolar kümesi, kayıttaki kümeye **birebir eşit**. Yeni tablo eklenince mesaj: "X tablosu silme ve indirme kaydında yok; `tenant-data-registry.ts`'e satır ekleyin (ADR-066 K7)".
2. **Kolon:** indirilen tablonun kolonları kayıtta "dosyada" ya da "dosyada değil, sebebi" diye geçer. Var olan tabloya eklenen kolon da (086'daki indirim gibi) böylece yakalanır.
3. **Davranış:** iki işletme doldurulur, kayıttaki her tabloda **en az bir satır** olması şarttır (yoksa test kırmızı). Biri silinir. Silinende yalnız "kalan" satırlar durur; ötekinin **her tablosunda satır sayısı ve içerik özeti aynıdır**.
4. **Sıra ve yetki:** SQL fonksiyonundaki tablo listesi ile kayıttaki "delete" kümesi eşit; katalogdaki engelleyen her FK için çocuk ebeveynden önce; "delete" olan her tabloda `tenant_purger`'ın SELECT ve DELETE yetkisi ile ona uygulanan bir silme politikası **var**, diğer işletme tablolarında silme yetkisi **yok**.

Var olan katalog bekçisi (`catalog-guard.ts`) RLS ve yetkiyi ölçer, bu soruyu sormaz; kural oraya karıştırılmaz.

**Reddedilenler:** PR şablonuna "S7'yi güncelledin mi" maddesi (insan unutur) · silme listesini çalışma anında katalogdan üretmek (yeni tablo **sorulmadan** silinir; saklanması gereken kayıt da gider).

### K8 — Şema, migration, geri alma

Hepsi **additive**, down dosyası yazılmaz (ADR-049 K3). Numara: **087 ADR-065'indir**; bu ADR'ninkiler ondan sonra gelir (088'den başlar, PR açılırken koddan sayılır).

| Migration | İçerik |
|---|---|
| A (PR-2) | `tenant_exports`: kimlik, isteyen, durum (`queued/running/ready/failed/too_large/expired`), satır, boyut, `expires_at`, indirme sayısı. Force-RLS, komut bazında politika; `app_tenant` SELECT, INSERT, UPDATE. Dosya yolu tutulmaz, ad kimlikten türer |
| B (PR-4) | `tenant_closures` ve `protected_tenants` (RLS'siz platform tabloları; `tenant_id` **FK'siz**), koruma tetikleyicileri, geriye dönük doldurma, `record_deletion_notice()` |
| C (PR-6) | `tenant_purger` rolü, K4 tablosundaki yetkiler ve altı yeni politika (beş silme, bir güncelleme), önizleme, `close`, `run`, sahiplik devri + K4'teki iki indeks (ilki kısmi). İndeksler `orders` ve `order_item_batches` üzerinde kısa süre yazmayı durdurur → yayın gece penceresinde. Ön koşul: K4'teki tek seferlik süper kullanıcı adımı |

- Yetki: önce `REVOKE ALL`. İki platform tablosunda `cron_purger` ve `app_admin` yalnız SELECT; hiçbir uygulama rolü yazamaz. `app_tenant`, `protected_tenants`'ta **hiç**, `tenant_closures`'ta yalnız `tenant_id, locked_at, purge_due_at` kolonlarında SELECT alır (şeritteki tarih `GET /subscription`'dan gelir; `tenant_subscriptions` gibi kişisel veri taşımaz). Her migration sonunda öz-denetim. `catalog-guard.ts` ve `ops-readonly.ts` satırları aynı PR'da.
- **Kod geri alma:** eski sürüm bu tabloları bilmez; açılışta M6 alarmı beklenir, kesinti değildir (079 örneği, `deploy.md` §11.3). Silme görevi eski sürümde yoktur: kapanmış işletme kapalı ve verisi tam bekler, ileri dönünce sürer. Eski sürüm koruma tetikleyicisinden etkilenmez. ⚠️ `service.ts` kilit sırası düzeltmesinden önceki sürüme dönülürse yarış açığı geri gelir → kapanmış (4. aşama) işletme varken o sürüme dönmeden önce "vazgeç" uygulanır. Yeni politikalar yalnız `tenant_purger` içindir, eski kodun gördüğü ve yazabildiği hiçbir satır değişmez.
- **Veri geri alma yoktur.** Silinen veri yalnız yedekten döner. Bu, geri alma yolu olmayan ilk özelliktir; K6'nın kat sayısının sebebi budur.
- `node-pg-migrate down` hiçbir adımda koşulmaz.
- Olaylar: `tenant.export_requested`, `tenant.export_downloaded`, `tenant.closure_confirmed`, `tenant.closure_cancelled`, `tenant.closure_held`, `tenant.closed`, `tenant.purged` (enum, izinli anahtar, web çevirisi, sayım testleri; api **ve** web).

### S6'dan (ADR-065) beklenenler

Bu ADR S6'yı tasarlamaz ve ona **bağımlı değildir**. **Silme onayı ops betiğinde kalır** (ADR-065 K9.3 ile aynı karar); "beklet", "vazgeç" ve "başka yolla bildirdim" de. Ekranda bunlar için düğme yoktur, ileride de eklenmez: eklemek bu ADR'ye amendment ve yeni güvenlik incelemesi ister.

1. **Ekran yalnız gösterir:** silme tarihi, aşama, "onay bekliyor". Bu kolonlar, liste fonksiyonunu yenileyen ayrı bir migration'la eklenir. İşletme verisi ve satır sayısı gösterilmez.
2. **`app_platform` hiçbir yetki almaz:** `tenant_closures` ve `protected_tenants`'ta yazma yok, silme ve önizleme fonksiyonlarında EXECUTE yok.
3. **Kilit sırası şartı** (K6 "Ödemeyle yarış"): `platform_subscription_lock` ve `platform_subscription_apply`, `deleted_at`'i satır kilidinden **sonra** ayrı ifadeyle okur. ADR-065 K3.4 bunu yazdı; kapanışımız da aynı satırı `FOR UPDATE` ile kilitlemeyi sürdürür.
4. **Ödeme gelirse:** silinmesi planlanan hesapta süreç durur ve sıfırlanır (K1.5); hesap kapanmışsa ödeme reddedilir.
5. **`tenant.*` denetim olaylarına ekleme kısıtı konmaz** (ADR-065 K9.4 sormuştu): silmenin kanıtı `tenant_closures`'tır ve hiçbir uygulama rolü oraya yazamaz. Denetim satırı yalnız gösterim içindir; restoran uydursa da silme kararını ve kanıtı etkilemez.

### Uygulama PR'ları

| # | İçerik | Avukattan önce yayınlanır mı | İnceleme |
|---|---|---|---|
| **1** | Kayıt + 1, 2 ve FK sırası testleri. Şema ve davranış yok | Evet | `qa-engineer` |
| **2** | Migration A + dosya üretici + üç uç + temizlik; yük ölçümü | Evet | `db-migration-guard`, `security-reviewer`, `qa-engineer` |
| **3** | Web: "Verilerimi indir" (ayarlar ve kilitli şerit) | Evet. **Müşteriye değeri olan ilk adım**, silmeden bağımsız | `hci-reviewer`, `turkish-ux-reviewer` |
| **4** | `service.ts` kilit sırası düzeltmesi (ADR-065 PR-2 yapmadıysa) + migration B + ayar okuma + koruma listesi | Evet. Ayar yok, silme tarafı etkisiz | `db-migration-guard`, `security-reviewer` |
| **5** | Uyarı e-postaları + şeritte tarih | Evet. Ayar yokken ileti gitmez | `security-reviewer`, `turkish-ux-reviewer`, `hci-reviewer` |
| **6** | Migration C + ops betiği + gece görevi + bekçiye fonksiyon sahibi + 3. ve 4. test. **İki kabul şartı:** K4 ölçümü · `tenant_purger` tasarımının PostgreSQL 17'de kanıtı ("Testler", ilk madde) | Birleşir, canlıda **kapalı** durur. Avukatın "satış kaydını siz de tutun" cevabı K5'i değiştirebilir | `db-migration-guard`, `security-reviewer`, `qa-engineer` |
| **7** | `purgeAuditLogs` süzgeci · geri yükleme ve yanlış silme reçeteleri + yerel tatbikat · KVKK envanteri, `deploy.md` | Evet | `security-reviewer` |
| **8** | Ayarın canlıya yazılması, müşteri metinleri, `legal_acceptances` silme görevi (ADR-057 amendment'ı) | **Hayır, avukat cevabı şart** | `security-reviewer`, ürün sahibi onayı |

Sıra: 1 → 2 → 3 ve 1 → 4 → 5 → 6 → 7 → 8. İki kol 1'den sonra birbirini beklemez.

**Canlıda deneme:** silme canlıda **test amaçlı çalıştırılmaz** (anayasa). Demo hesabı da koruma listesindedir. Canlıda yalnız önizleme ve boş aday listesiyle görev koşumu denenir. İlk gerçek silme, günü gelmiş ilk gerçek müşteridir ve ürün sahibiyle birlikte izlenir.

### Testler

- **Tasarım kanıtı, PostgreSQL 17 (PR-6 kabul şartı):** migration'lar **canlıdaki gibi süper kullanıcı olmayan `migrator`** ile koşturulur (CI'ın `postgres` bağlantısı sahiplik ve üyelik hatalarını gizler), fonksiyonlar gerçek `cron_purger` ile çağrılır.
  1. İki işletmeli tam silme: hedef gider, ötekinin her tablosunda sayı ve içerik özeti aynı.
  2. **Negatif kontrol:** fonksiyonun kopyasında RLS'li bir tablonun `DELETE`'inde `WHERE` kasten kaldırılır → **ikinci işletmeden tek satır silinmez**. Aynı kopyanın sahibi RLS'i aşan role verilip sahip denetimi de çıkarılırsa ikinci işletmenin satırları hedef alınır; böylece korumayı gerçekten RLS'in sağladığı görülür.
  3. Bağlam kurma satırı çıkarılır → "bağlam hedefe eşit değil" hatası, `purged_at` boş. Bu denetim de çıkarılırsa `tenant_settings` 1 satır şartı yakalar.
  4. Sahip `migrator` yapılır → fonksiyon reddeder ve katalog bekçisi kırmızı.
  5. Altı politika: `tenant_purger` siler ve günceller; `app_tenant` aynı beş tabloda yine **silemez** (0 satır ya da 42501).
  6. `FOR UPDATE` çalışır; `tenant_purger` abonelik durumunu ve onay kolonlarını yazamaz (42501); migration sonrası şemada CREATE yetkisi yok.
  7. Başka işletmenin denetim satırı hedefin kullanıcısını gösterir → satır kalır, yalnız `actor_user_id` boşalır.
- **Kapalı kalma:** ayar boş, `0`, `-5`, `90.5`, `abc`, `29` → uyarı yok, kapanış yok, satır sayısı aynı. Negatif kontrol: ayar kontrolü silinince kırmızı. Üç fonksiyon doğrudan `NULL`, `0`, `29`, `3651` ile çağrılınca hata.
- **Satır koruması, ikinci kat:** RLS'siz `tenants` ve `tenant_closures`'taki `UPDATE`'in `WHERE`'i kaldırılır → "başka işletmenin satırı" (ya da koruma tetikleyicisi) hatası, hiçbir satır değişmemiş. Negatif kontrol: `RETURNING` denetimi ve tetikleyici de çıkarılınca kırmızı.
- **Uyarı kanıtı:** defterde satır yok, `queued`, `failed`, başka işletmenin ya da **önceki kilit döneminin** `sent` satırı → damga yazılmaz.
- **Saat:** kilit → öde → yeniden kilit → eski uyarı ve onay geçersiz · ayar ilk kez girilince aylardır kilitli işletme en az 30 gün daha durur · ayar kısalınca tarih oynamaz, uzayınca uzar · 7 gün uyarısı gecikince silme gecikir · `sent` olmayan ileti damga yazmaz.
- **Koruma, her kat tek başına:** `complimentary` · koruma listesi (diğer katlar açıkken; `migrator` ile `UPDATE tenants SET deleted_at` ve `DELETE` → hata) · `TENANT_ID` listede değil → görev çalışmaz · kilitten 25 saat sonra sipariş · yanlış yazılan işletme kodu.
- **Yetki:** `cron_purger` ile doğrudan DELETE → 42501; `app_tenant` ve `app_platform` ile fonksiyonların hepsi → 42501; `cron_purger` ve `app_platform` ile onay yazma → 42501.
- **Yarış:** kapanış kilidi tutarken ödeme beklemeye girer, kapanış biter → ödeme **reddedilir** (bugünkü `service.ts` ile kırmızı) · ters sıra · deneme uzatma, kilit açma ve iç hesap yapma için aynısı · iki görev aynı anda.
- **Kesilme:** silme ortasında bağlantı öldürülür → işletmenin satır sayıları **başlangıçla aynı**, sonraki koşum tam biter; öteki işletme bayt bayt aynı.
- **Bitiş kontrolü:** `audit_logs`'ta listede olmayan bir olay ve `actor`'ı dolu bir satır bırakılır → hata, tam geri alma.
- **Zor veri:** üç halkalı birleştirme zinciri · iadeli ve indirimli sipariş · kullanıcısı silinmiş kayıtlar · bekleyen fiş işi.
- **Unutulan tablo:** test sırasında `tenant_id`'li geçici tablo açılır → tamlık testi ve bitiş kontrolü **doğru mesajla** kırmızı.
- **İndirme:** kasiyer, garson, mutfak 403 · yanlış şifre · başka işletmenin dosyası 404 · **kilitli yönetici indirir** · süresi geçmiş dosya diskten silinmiş · silinmiş müşterinin adresi, sipariş ve ödeme notu, "ödeyen" adı dosyada yok · `=1+1` adlı ürün formül olarak açılmıyor · sayfa satır sayısı = veritabanı sayısı · toplam ciro raporla aynı.
- **Geri yükleme tatbikatı (yerel):** yedek al → sil → yedeği yükle → `yeniden-uygula` → işletme yok, öteki tam. Listede kimliği tutan ama `created_at`'i tutmayan satır, korunan işletme ve boş koruma listesi → silme yok.
- **Performans:** K4'teki kabul ölçümü; indeksli ve indekssiz karşılaştırma (iki yeni indeksin gerekçesi sayıyla görülür).
- **Bekçiler:** `route-auth-coverage`, `subscription-gate`, `rbac-parity`, `audit-coverage`, `catalog-guard`, `ops-readonly`.

### Amendment 1 (2026-12-27): PR-1'de kapanan boşluklar

PR-1 her tablo ve kolonu tek tek sorunca bu ADR'nin cevaplamadığı yerler çıktı. İlke K3.4'ünkidir: eksik vermek veriyi rehin tutmak olur. Ürün sahibi değiştirebilir; henüz hiçbiri yayında değil.

**Dosyaya giren:**

- **İşlemi yapan personel** (sipariş, ürün, ödeme, ödeme iptali, indirim, iade): kullanıcı adı tek kolonda ("Garson", "Kaydeden", "İptal eden", "İndirim yapan"), kimlik numarası asla. Kullanıcı silinmişse boş, o anki adı saklanmışsa o ad. Sebep: "bunu kim yaptı" restoranın kendi kaydıdır.
- **Silinmiş ürün, porsiyon, kategori, özellik, seçenek, bölge ve masa:** "Silinmiş" (Evet/Hayır) kolonuyla. Sebep: eski siparişler bunları gösterir.
- **Siparişte müşteri adı** (silinmiş müşteride boş, K3.4) ve **birleşen adisyonun geçtiği sipariş no.** Sebep: bunlar olmadan paket siparişin ve birleşen adisyonun kime, nereye ait olduğu okunamaz.
- **Kara liste işareti ve sebebi.** Sebep: restoranın kendi tuttuğu kayıttır.
- **İşletme kodu** ("Özet"te). Sebep: hesabı tanıtan bilgidir.
- **Hangi ürün ya da kategoride hangi özelliğin sorulduğu** ("Özellikler"de). Sebep: menü bu bağ olmadan yeniden kurulamaz.

**Dosyaya girmeyen:**

- **Silinmiş müşteri ve silinmiş adres:** satırı hiç yazılmaz. Sebep: kişi ya da restoran onu sildirmiştir. Telefonun silinmiş işareti yoktur, silinen telefonun satırı zaten kalmaz.
- **Müşterinin sipariş sayısı ve son sipariş tarihi.** Sebep: aynı dosyadaki siparişlerden hesaplanır.
- `order_item_batches`, `order_no_counters`. Sebep: teknik kayıt.
- `signup_fingerprints`, `signup_invites`. Sebep: platformun kaydı, restoran verisi taşımaz.

**Silmede kalan denetim olayları (K5'in "kapalı liste"si):** bugünkü altı `subscription.*` olayı (`created`, `trial_extended`, `payment_recorded`, `locked`, `unlocked`, `complimentary_set`) ve K8'in yedi `tenant.*` olayı. Sebep: ödeme, indirme ve silme kanıtı. `tenant.created` kalmaz: açılış tarihi `tenant_closures`'ta durur. Restoranın personelinin ya da müşterisinin kişisel verisini taşıyabilen olay listeye giremez. `payment_recorded` dekont numarası taşır; ADR-053 K6.2 oraya ad ve IBAN yazılmasını yasaklar. K8'in olaylarını yazan PR'lar bu şartı kendi alanları için yeniden ölçer. Liste `tenant-data-registry.ts`'tedir; yeni olay orada kararlaştırılmazsa test kırmızı olur.

**Kaydın biçimi (K7):** `tenants` işletme kolonu taşımaz ama kalma şartı olduğu için (K6) kayda girer. `audit_logs` "delete" kümesindedir ve ayrıca kalma şartı taşır: listedeki satırlar kalır, gerisi silinir.

### Amendment 2 (2026-12-27): PR-2'de netleşenler

Ürün sahibi değiştirebilir, henüz yayında değil.

- **K3.9 değişti:** indirme `POST /account/exports/:id/file` oldu ve yöneticinin **kendi şifresini yeniden** ister (istekle aynı ortak sayaç, kilitliyken açık, listenin 19. girişi). Sebep: dosya hazırken yönetici kasanın başından ayrılmış olabilir; açık kalan ekrandan müşteri listesi alınamamalı.
- K3.6 "17. uç" der; koddan sayınca `POST /account/exports` listenin **18.** girişidir (iki adımlı girişi kapatma ucu sonradan eklenmişti).
- Klasör ayarı `TENANT_EXPORT_DIR`. Yoksa uçlar **404** `EXPORT_NOT_AVAILABLE` döner; 5xx olsaydı kapalı bir ayar her açılışta alarm üretirdi.
- İşletmenin sürmekte olan bir işi varken yeni istek 409 `EXPORT_IN_PROGRESS` alır. Sebep: çift tıklama üç hakkın ikisini harcamasın.
- Yazmadan önce diskteki boş yer ölçülür: **2 GB**'tan azsa (en büyük dosyanın on katı) iş `failed` olur ve kendi alarmını verir. Sebep: PostgreSQL aynı diski kullanır.
- Aynı sayfadaki alt kayıtlar (seçenekler, ödemenin ürünleri, porsiyonlar) bağlı oldukları satırın altına, ayrı satır olarak yazılır.
- **K3.12 ölçümü** (200.003 satır, geliştirme makinesi, Windows): olay döngüsü gecikmesi p99 boşta 18,6 ms, üretirken 18,0 ms, en çok 35,6 ms; 22 sn, 16 MB dosya, en yüksek bellek 257 MB. Sınır 50 ms aşılmadı, `worker_threads` gerekmedi. Tekrar ölçmek: `apps/api/scripts/tenant-export-load.ts`.

### Amendment 3 (2026-12-27): PR-4'te netleşenler

Migration B'nin numarası **090**'dır. Ürün sahibi değiştirebilir, henüz yayında değil.

- **`tenant_closures` kilit dönemi başına bir satırdır** (anahtar: işletme + `locked_at`), işletme başına değil. Sebep: ödeyip yeniden kilitlenen işletmede eski uyarı ve onay kendi satırında kalır, yeni döneme sayılması için "boşaltmayı unutmamak" gerekmez (K1.5).
- **K1'in sırası veritabanında da yazılıdır** (CHECK): uyarı olmadan tarih, tarih olmadan onay, onay ve iki uyarı olmadan ya da "beklet" varken kapanış, kapanıştan 24 saat geçmeden silme satırı yazılamaz; onay ilk uyarıdan, kapanış onaydan önceye tarihlenemez. Sonraki PR'larda bir fonksiyon hatası aşama atlatamaz.
- Birden çok yönetici varsa **en son** giden ileti damgalanır. Sebep: herkes en az 30 gün önce haber almış olsun. Damga kesindir → **PR-5'in şartı:** fonksiyon, bu uyarının bütün iletileri sonuçlanmadan (kuyrukta ya da yeniden denenecek ileti varken) çağrılmaz; iki yöneticili test yazılır.
- "7 gün" uyarısı silme tarihine 8 günden çok varken gönderilmişse damgalanmaz, hata verir. Sebep: son uyarı gerçekten sona yakın gitsin.
- "Beklet" uyarıdan **önce** de konabilir; uyarı damgası onu kaldırmaz.
- Elle bildirimin yolu listeden seçilir: `phone`, `letter`, `in_person`, `other`.
- `purged_at` dolu satır değiştirilemez ve silinemez, `migrator` dahil. Sebep: silmenin kanıtı (K5).
- Koruma tetikleyicisi `TRUNCATE tenants`'ı ve korunan işletmenin kimliğinin değişmesini de reddeder.
- `ops_readonly` iki tabloyu okur, `confirmed_by` hariç (kişi adı).
- **Bulgu c kapandı:** ödeme ile kapanış yarışı #1005'te düzeldi (`service.ts`, kilit önce).
- `TENANT_DATA_RETENTION_DAYS`'i bugün hiçbir şey kullanmaz; yalnız bozuk değer açılışta alarm verir. İlk kullanan PR-5'tir.
- **PR-6'ya kalan:** betik `locked_at`'i `tenant_subscriptions`'tan SQL içinde kopyalar (JavaScript tarihi mikrosaniyeyi kırpar, "beklet" ayrı bir satıra düşüp etkisiz kalırdı), K6.1'in ortam kemeri (`TENANT_ID` koruma listesinde değilse görev çalışmaz), kapanış iletisinin durumunun nereye yazılacağı (K2.5; `tenant_purger` bugünkü listede yalnız üç kolona yazar).
- **Yerel geliştirme:** `complimentary` işletmesi olan eski bir yerel veritabanına 090 uygulanırsa o işletme silinemez olur. Test veritabanı yeniden oluşturulur.

### Amendment 4 (2026-12-27): PR-5'te netleşenler

Ürün sahibi değiştirebilir, henüz yayında değil.

- **"X tarihinden sonra silinecek" denir, "X tarihinde" değil** (K2.6'nın cümlesi değişti; ileti ve şerit aynı). Sebep: her silmeyi ürün sahibi onaylar ve kapanıştan sonra 24 saat beklenir, yani silme o gün **olmaz**. Tarih onay beklerken geçerse cümle yine doğru kalır.
- **Saat:** iletiler işletmenin saatiyle 09:00'dan sonraki ilk saatlik koşuda gider (deneme iletileriyle aynı). Yeni görev yok, abonelik süpürmesinin içindedir.
- **Damga bir sonraki koşuda:** bütün yöneticilerin iletisi sonuçlanınca ve en az biri gidince yazılır. İlk denemesiyle **son denemesi** arasında üç gün olan ve hâlâ başarısız adres "ulaşılamadı" sayılır, ötekileri bekletmez. Hiç denenmeyen günler (gönderici kapalı, "beklet") sayılmaz.
- **Günde en çok 50 uyarı** gider. Sebep: 200'lük günlük e-posta sınırını giriş kodu ve şifre yenilemeyle paylaşır. Kalanlar ertesi güne kalır, silmeleri de o kadar gecikir.
- **Hiçbir yöneticiye ulaşılamazsa** damga yazılmaz, süreç durur; alarm günde bir kez düşer (K2.4).
- **"Verilerimi indir" kapalıyken** (`TENANT_EXPORT_DIR` yok) saklama süresi ayarı da kapalı sayılır ve alarm verir. Sebep: ileti müşteriye "verinizi indirin" diyor.
- *Kalan sınır:* e-posta adresi kalıcı reddedilen yöneticinin adresi sonradan düzeltilirse ileti, defter satırı silinene kadar (90 gün) yeniden gitmez. Başka yöneticiye ulaşılmışsa damga onunla yazılır; hiç kimseye ulaşılamamışsa yazılmaz, silme olmaz ve alarm işletmeye başka yolla ulaşmayı ister.
- İletideki tarih; kilit + bugünkü süre, kayıtlı tarih ve bugünden 30 ya da 7 gün sonrasının **en geç** olanıdır. Kayıtlı tarihten önceye düşemez.
- Şerit "beklet" işaretini **göstermez**: `app_tenant` o kolonu okuyamaz (K8). Bekletilen işletme tarihi görmeye devam eder; ürün sahibi zaten müşteriyle konuşuyordur.
- `subscription.dataDeletion` (kapanış iletisi) kapanışla birlikte PR-6'da yazılır.
- İletideki "yedekler 180 gün" cümlesi avukatın 5. sorusuna bağlıdır; PR-8'de kesinleşir. Ayar canlıya PR-8'den önce yazılmadığı için hiçbir müşteri bu metni daha önce görmez.

### Amendment 5 (2026-12-27): PR-6'da netleşenler ve ölçülenler

Migration C'nin numarası **091**'dir. Yayında değil; ayar yokken gece görevi kurulmaz.

**Kabul şartları**

- **Tasarım kanıtı tuttu** (`tenant-purge.test.ts`, 52 test). `WHERE`'i kasten bozulmuş bir silme öteki işletmenin tek satırına ulaşamadı; aynı kopya RLS'i aşan sahibe verilince ikinci kat (`RETURNING`) durdurdu. Ortasında öldürülen silmeden sonra her satır yerindeydi.
- Aynı testler **canlı benzeri** ayrı bir PostgreSQL 17 kurulumunda da geçti: migration'ı süper kullanıcı olmayan `migrator` (CREATEROLE + BYPASSRLS) koştu, tabloların sahibi o, canlıda kaldırılmış DELETE yetkileri orada da kaldırılmıştı.
- **K4 ölçümü** (geliştirme makinesi, Windows, varsayılan PostgreSQL ayarları; `apps/api/scripts/tenant-purge-load.ts`): 100.000 sipariş, 1.142.214 satır → **103 sn** (sınır 5 dk), günlük dosyası 252 MB. Aynı anda ikinci işletmede 3.353 satış: kilit bekleyen **0**, p95 12,1 ms (silme yokken 17,1 ms; sınır 1,2 kat). İki yeni indeks olmadan 8.000 siparişlik silme 80 saniyede bitmedi, indekslerle 7 sn. En yüksek bellek ölçülmedi

**Netleşenler**

- Şartlar tek yardımcı fonksiyondadır (`tenant_purge_check`); kapanış ve silme aynısını ölçer. Silme listesi ve kalan olaylar da iki küçük fonksiyondur, CI bunları kayıtla karşılaştırır (K7, 4. test).
- **Onay, ilk uyarıdan sonra her an verilebilir**; erken onay silmeyi öne çekmez. Betik kipleri: `durum`, `onizle`, `onayla`, `beklet`, `devam`, `vazgec`, `bildirim-elle`.
- **Elle girilen uyarı denetim kaydı bırakır** (`tenant.closure_notice_recorded`: kim, tür, gün, yol) ve silmeden sonra da kalır. Sebep: bu beyan e-posta defterinin yerine geçer. K8'in olay listesi sekiz oldu.
- **Vazgeçilip yeniden onaylanan** işletmeye kapanış iletisi **yeniden** gider (anahtar onay anını taşır).
- **Kapanış iletisinin durumu** (K2.5) ayrı bir kolona yazılmaz: e-posta defterindeki satır (90 gün) ve gece günlüğü yeter. `tenant_purger` defteri okuyamaz.
- **"Üç başarısız gece"** sayaçla değil durumdan ölçülür: kapanıştan 4 gün geçmiş ve hâlâ silinmemişse ayrı alarm. Yeniden başlatma sayacı sıfırlayamaz.
- Silinemeyen işletme sıradakini **engellemez**: gecede yine tek silme, ama ilk başaranla.
- Silme yalnız 04:00–04:59 arasında başlar (görev 04:40'ta). Kapanış ve hatırlatma saatten bağımsızdır.
- Diskteki indirme dosyası ayrıca silinmez: kapanıştan sonra yenisi istenemez, eskisi 24 saatte silinir; satırı giden dosyayı saatlik temizlik zaten kaldırır.
- Bekçi genişledi: fonksiyonların **sahibi**, `tenant_purger`'ın her tablodaki yetkisi ve beş silme politikasının **kime açık olduğu** ölçülür.

**Kalan**

- `yeniden-uygula` kipi (K6 "Geri yükleme") PR-7'de, reçetesi ve tatbikatıyla birlikte. 🔴 PR-7 gelmeden `TENANT_DATA_RETENTION_DAYS` canlıya yazılmaz.
- Süre canlı sunucuda ölçülmedi; sunucu geliştirme makinesinden zayıftır.

### Amendment 6 (2026-12-27): PR-7, geri dönüş yolları

- **İki yeni kip:** `silinenler` (en yeni kaynaktan liste; okur) ve `yeniden-uygula --liste` (geri yüklenen veritabanında yeniden siler). Listeyi elle yazılmış SQL değil aynı betik çıkarır: biçim tek yerde ve testlidir. Son satır sayıyı, kaynak veritabanını ve saati taşır; boş ya da yarım liste reddedilir.
- **Silme yine `tenant_purge_run` ile olur**, `migrator` işlem içinde `tenant_purger` rolüne geçer. Saklama süresi olarak alt sınır (30 gün) verilir: silme ilk seferinde meşruydu, sonradan uzatılan ayar veriyi geri getirmesin. Öteki kontroller (korunan, iki uyarı, onay, kapanış, yaşayan işletme) aynen koşar.
- **`purged_at` yeniden silindiği günü taşır.** Satır değiştirilemez olduğu için ilk tarih yazılamaz; prova çıktısında görünür, olay notuna geçer.
- **Yanlış silme:** `scripts/ops/tenant-copy-out.sql` ve `tenant-copy-in.sql`. K6'daki "K5'in ters sırası" eksikti: ayarlar bir kullanıcıya, sipariş ayarlara bağlıdır → kullanıcılar, ayarlar, gerisi.
- **Geri gelen işletme yeni bir kilit dönemiyle, kilitli döner.** Silmenin kanıtı yerinde kalır; eski onay sayılmaz; işletme `silinenler` listesine girmez. Yoksa sonraki bir geri yükleme onu yeniden silerdi.
- **Gece temizliğinin işletme süzgeci dört görevde birden kalktı**, yalnız `purgeAuditLogs`'ta değil: kapandıktan sonra bekletilen işletmenin arama, fiş ve oturum kayıtları da süresinde gitmeli; izleme sorgusu zaten hepsine bakıyordu.
- **Tatbikat** gerçek yedek dosyasıyla yerelde yapıldı (`backup-strategy.md` §7.4). Canlı sunucuda koşulmadı.

### Sonuçlar

- (+) Veri ne süresiz ne habersiz gider; müşteri verisini kilitliyken de alır.
- (+) Avukat beklenmeden sekiz adımın yedisi yazılabilir; indirme hemen yayınlanır.
- (+) Yeni tablo ekleyen herkes "silinince ne olacak" sorusuna CI'da cevap vermek zorunda.
- (−) **Geri dönüşü olmayan ilk özellik.** En riskli nokta `tenant_purge_run`: doğru koşullarla yanlış hazırlanmış bir silme geri alınamaz. Başka restorana sıçramasını RLS engeller; ama yanlış işletmenin **seçilmesine** karşı yalnız beş hedef katı ve insan onayı, RLS'siz iki tabloda da yalnız `RETURNING`, kolon yetkisi ve tetikleyici vardır.
- (+) Silme, "restoran verisine RLS delinmeden erişilir" kuralına uyar; ADR-046'nın tek istisnası yalnız sayan önizlemedir.
- (−) Bunun bedeli: yeni bir rol, altı politika, canlıda bir kez süper kullanıcı adımı ve silme fonksiyonunu yenileyen her migration'da sahiplik kalıbı.
- (−) Her silme ürün sahibinin elini ister; müşteri sayısı artınca yük olur.
- (−) Silinen veri yedeklerde 180 güne kadar yaşar. Kısaltmak bütün müşterilerin kurtarma geçmişini kısaltır; burada değiştirilmez.
- (−) Sunucuda 24 saat düz bir müşteri listesi dosyası durur (klasör yalnız `root`; veritabanı da aynı diskte).

### Kapsam dışı

S6 ekranı (ADR-065) · tahsilat ve ödenmiş dönem kilit iletisi (S5) · müşterinin kendi aboneliğini iptali ve "hesabımı şimdi sil" düğmesi (avukatın 6. soruya cevabı gerektirirse amendment) · tek müşterinin silinmesi ya da anonimleştirilmesi için yeni uç (`DELETE /customers/bulk` var) · **yaşayan** işletmede eski sipariş ve müşterilerin süreyle silinmesi · geri içe aktarma (dosyadan hesap kurma) · yedek sürelerini değiştirmek · yedekten tek işletme ayıklamak · muhasebe programı biçimleri, e-Fatura · indirme dosyasını şifrelemek · mobilde indirme · IP'nin yazılırken maskelenmesi.

### Doğrulanmamış

- Canlıda bugün `complimentary` olan işletmelerin yalnız referans restoran ve demo olduğu (son ölçüm 2026-11-28, ADR-053). PR-4 yayınından önce salt okur sorguyla yeniden bakılır.
- `exceljs` akış yazıcısının büyük dosyada bellek ve olay döngüsü davranışı (PR-2 ölçer).
- Sentry ve Brevo'daki saklama süreleri.
- Sunucuda yerel yedek süresinin hâlâ 3 gün olduğu (belgeden okundu; betiğin varsayılanı 14).
- Tek işlemde silmenin süresi ve başka işletmeye etkisi **henüz ölçülmedi**; K4'teki sayılar hedeftir, sonuç değildir.
- `tenant_purger` tasarımı **henüz çalıştırılmadı**: sahiplik devri, SET üyeliği, `FOR UPDATE` için kolon yetkisi ve FK etkilerinin tablo sahibiyle koşması PostgreSQL kurallarından yazıldı, PR-6 kanıtlar.
- Canlıda `public` şemasının sahibi ve `migrator`'ın oradaki devretme hakkı belgelerden çıkarıldı; PR-6 yayınından önce salt okur bakılır.
- `audit_logs.actor_user_id` ve `call_logs.opened_order_id` için indeks bulunamadı. İlki kullanıcı başına bir tarama (kullanıcı sayısı az), ikincisi 30 günde boşalan tabloda; önemsiz sayıldı, aynı ölçümde görülür.

### Kardeş artefakt checklist (Accepted olunca)

- [ ] `decisions.md` satırı · PUSULA satır 135 · `glossary.md` ("veri saklama süresi", "hesap kapanışı")
- [ ] ADR-053 K1.4 ve K3.3 ileri notu (17. uç) · ADR-057 K4 ileri notu · ADR-046 K10-S7 sapma notu (K3.10) · **ADR-046 K7 amendment metni (K4'te yazılı, aynen)** · ADR-065 K9.2 ("orada yeni rol yok" cümlesi: artık `tenant_purger` var) · ADR-054 bekçi notu (fonksiyon sahibi) · ADR-041 (rol özel politikalar) · `deploy.md` §6 (şema yetkisi ön adımı)
- [ ] `kvkk-data-inventory.md` §3, §5, satır 154 · `backup-strategy.md` §7.2 · `deploy.md` §11.3, §13, yeni "hesap kapanışı" bölümü
- [x] `ttl-cleanup.ts:422-445` yorumundaki "bilinen boşluk" (PR-7)

### Ürün sahibinin cevapları (2026-12-26: beşinde de öneri kabul edildi)

1. **Süresi dolan bir işletmenin verisi kendiliğinden mi silinsin, yoksa her seferinde siz mi onaylayın?** Silinen veri geri gelmez. **Öneri: siz onaylayın.** Program günü gelince size haber verir, siz "sil" demeden hiçbir şey silinmez; unutursanız her hafta hatırlatır.
2. **Müşteriye silmeden önce ne zaman haber verelim?** **Öneri: 30 gün kala ve 7 gün kala birer e-posta, bir de hesabın kapandığı gün son bir e-posta.** E-posta gitmediyse silme bekler.
3. **15 gün deneyip hiç para ödemeyen işletmenin verisi, ödeyip bırakanla aynı süre mi dursun?** **Öneri: aynı süre.** Tek kural hem anlatması kolay hem hata riski az; avukat farklı söylerse değiştiririz.
4. **"Verilerimi indir" düğmesi yalnız kilitli hesapta mı olsun, her zaman mı?** Dosyada müşterilerin telefonu ve adresi de var; yalnız yönetici, şifresini yeniden yazarak indirebilir. **Öneri: her zaman olsun.** "Veriniz sizindir, istediğiniz an alırsınız" demek satışta güven verir.
5. **Verisini hiç indirmemiş bir müşteriyi silmeden önce arayacak mısınız?** **Öneri: evet, bir kez arayın.** Onay adımında program "bu müşteri verisini hiç indirmedi" diye sizi uyarır; ulaşamazsanız yine de silebilirsiniz.

### Avukata sorular

Aşağıdakilerin hiçbiri bu ADR'de cevaplanmış sayılmaz.

1. Aboneliği biten restoranın verisini kaç gün saklayalım? Deneme hesabı ile ücretli hesap için süre farklı mı olmalı?
2. Silmeden önce kaç gün önceden ve hangi yolla haber vermek yeterli? E-posta tek başına yeter mi, ulaşmadığı anlaşılırsa ne yapmalıyız?
3. Restoranın satış, ödeme ve iade kayıtlarını vergi ya da ticaret mevzuatı gereği **bizim** de saklamamız gerekir mi, yoksa bu yükümlülük yalnız restoranın mı? Bizim de ise hangi alanlar, ne kadar süre, kişisel bilgiler çıkarılmış hâliyle olur mu?
4. Süre dolduktan sonra silmeyi ne kadar içinde bitirmek zorundayız? Elle onay beklemek (en çok birkaç hafta) sorun olur mu?
5. Silinen veri şifreli yedeklerde 180 güne kadar duruyor ve tek tek çıkarılamıyor. Bu kabul edilebilir mi? Müşteriye hangi cümleyle söylenmeli?
6. Restoran "süreyi beklemeden hemen silin" diye yazarsa silmek zorunda mıyız? Hangi yazılı kanıtı almalıyız?
7. Sözleşme ve aydınlatma onayı kaydını hesap silindikten sonra ne kadar tutmalıyız? (Taslakta 10 yıl yazıyor, teyit edilmedi.) Aynı soru aboneliğe ait ödeme kaydı ve silme kaydının kendisi için.
8. İndirme dosyasında restoranın müşterilerinin adı, telefonu ve adresi var. Bunu restorana bu biçimde teslim etmek için sözleşmede özel bir madde gerekir mi? Daha önce silinmesi istenmiş müşterilerin eski siparişlerdeki adresini dosyadan çıkarmamız doğru mu?
9. Silmenin yapıldığını gösteren bir tutanak ya da kayıt tutmak zorunda mıyız; restorana belge vermeli miyiz?
10. Bir uyuşmazlık ya da resmî yazı geldiğinde silmeyi durdurma yetkimiz sözleşmede yazmalı mı?
