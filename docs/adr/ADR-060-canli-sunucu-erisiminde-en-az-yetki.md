## ADR-060: Canlı sunucu erişiminde en az yetki — salt-okur DB rolü `ops_readonly` + root olmayan ssh kullanıcısı `ops`; yazma işleri yalnız "kırık cam" yoluyla

- **Durum**: Accepted (2026-12-06, ürün sahibi S1–S6 önerilerine aynen katıldı)
- **Tarih**: 2026-12-05
- **İlişki**: **ADR-041** (force-RLS, `app.current_tenant_id`) · **ADR-054** (RLS'siz platform tablolarında en az yetki + katalog bekçisi) · **ADR-055** (`app_signup` rol emsali) · **ADR-047** (`pos-release`) · **ADR-049** (şema geri alma `postgres` peer ile; `node-pg-migrate down` asla) · **ADR-050** (sır envanteri, yıllık rotasyon) · denetim bulgusu **SEC-12** (`docs/context-anchor.md` §2)
- **Bu ADR ne DEĞİL:** kod değişikliği ya da canlı sunucu değişikliği **değildir**. Hiçbir rol, kullanıcı, anahtar, izin kuralı bu ADR ile oluşmaz. Ürün sahibi yalnız karar kaydını onayladı; uygulama ayrı PR'larla ve ayrı onayla bir gece penceresinde yapılır (K5).

### Bağlam

Kod/belge kaynakları depodan doğrulandı (2026-12-05); "Kullanıcı gözlemi" satırları 4–5 Aralık denetiminden.

| # | Bulgu | Kaynak |
|---|---|---|
| a | Claude'un (ve ürün sahibinin) canlıya tek kapısı **root** ssh: `ssh -i ~/.ssh/restoran_pos_ed25519 root@<sunucu>`. Yayın `git push` de `ssh://root@<sunucu>/opt/git/restoran-pos.git`'e gider | Kodda tespit: `docs/ops/deploy.md` §2, §4 |
| b | Teşhis sorguları `sudo -u postgres psql -d pos_prod` ile koşuyor = **süper kullanıcı**: RLS'i, tablo yetkilerini, salt-okumayı atlar; tüm kiracıların kişisel verisini ve parola özetlerini görür, her şeyi yazabilir | Kodda tespit: `deploy.md` §4, §5.0 · Kullanıcı gözlemi |
| c | Claude tarafındaki iki önlem **istem/desen tabanlı**, gerçek yetki sınırı değil: (i) `settings.local.json` `ask`: `Bash(ssh *)`, `scp`, `sftp`, `rsync` → her seferinde soru (D1); (ii) `.claude/hooks/prod-db-guard.cjs` prod işaretleri (alan adı, `pos_prod`, anahtar dosyasının adı, `/etc/restoran-pos`, `pos-secrets.env` …) + yıkıcı desen (DROP/DELETE/GRANT/`pm2 restart`/`pos-release deploy` …) görünce soruya çevirir. Kancanın kendi başlığı: "SECOND layer"; `root@` ve `sudo -u postgres` tek başına işaret **değil**. `settings.json` `deny: Bash(sudo *)` yalnız yerel komutu tutar, ssh içindekini görmez | Kodda tespit: `.claude/settings.local.json` `ask`, `.claude/settings.json` `deny`, `prod-db-guard.cjs:8-54` |
| d | Tek onay tıklaması = sunucuda sınırsız yetki. Yanlış okunmuş bir onay, kancanın görmediği bir biçim (ssh takma adı, değişken) ya da teşhis çıktısına dökülen kişisel veri (model bağlamına girer — KVKK) bugün **sunucu tarafında** hiçbir engelle karşılaşmaz | Çıkarım (a–c) |
| e | DB rolleri: `app_tenant` (NOBYPASSRLS, uygulama) · `migrator` (BYPASSRLS; prod'da CREATEROLE, süper kullanıcı değil) · `cron_purger` (BYPASSRLS, `000_init.sql:23`; `lock_subscription()` EXECUTE, mig 075) · `app_signup` (ADR-055, mig 079 ile gelir) · **`app_admin`** (`000_init.sql:28` NOLOGIN; `:487-488` **tüm tablolarda SELECT** + varsayılan yetki → parola özeti, yenileme belirteci, müşteri adı/telefonu/adresi dahil; katalog bekçisi rollerinden biri) | Kodda tespit: migration'lar, `catalog-guard.integration.test.ts:196`, ADR-055 uygulama notu (prod ölçümü 2026-12-04) |
| f | RLS politikaları `TO` yan cümlesi **olmadan** yazılmış (→ PUBLIC): GUC `app.current_tenant_id` set edilmişse **her** NOBYPASSRLS rol o kiracının satırlarını görür, set edilmemişse 0 satır (fail-closed). `audit_logs` politikaları komut-bazlı ama yine PUBLIC | Kodda tespit: mig 054–060 `CREATE POLICY`, mig 063:136-146; ADR-041 Amd3 (kanonik GUC adı) |
| g | `pos-release` root olarak koşar: `/root/pos-secrets.env` için "sahip=çağıran, 600" kontrolü, `status` bile DB head'i `sudo -u postgres psql` ile, PM2'yi root'un PM2'si ile okur. PM2 `pm2-root.service` altında | Kodda tespit: `pos-release.sh:24,134-136,497,613-622` · `deploy.md` §2 |
| h | Sır dosyaları `/root/pos-secrets.env` ve `/etc/restoran-pos/api.env` belgede `600` | Kodda tespit: `deploy.md` §2 (canlıda doğrulanmadı) |

### Karar

#### K1 — Salt-okur DB rolü `ops_readonly`

1. **Rol migration ile doğar** (ADR-055 `app_signup` emsali): `NOLOGIN NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE`, `CONNECTION LIMIT 2`, `IF NOT EXISTS` korumalı, `-- rollback-compat: additive`. Yetkiler migration'da **açıkça** yazılır (repo-takipli, yedekten dönüşte de gelir). LOGIN canlıda gece penceresinde verilir (K5).
2. **Yalnız SELECT, yalnız beyaz liste.** Tablo düzeyinde değil **kolon düzeyinde** `GRANT SELECT (kolonlar) ON …`. Varsayılan yetki (default privileges) **verilmez**: yeni tablo, biri bilinçli eklemedikçe görünmez (fail-closed). `app_admin`'e **üye yapılmaz** ve `app_admin`'e LOGIN **verilmez** (geniş SELECT'i tam da kaçınılan şey; bulgu e).
3. **Kapsam dışı kolonlar (kesin):** parola özetleri (`users.password_hash`), yenileme belirteçleri (`refresh_tokens`), anahtar özetleri (`agent_registration_keys`, `caller_bridge_keys`), her türlü sır/pepper/HMAC alanı, `signup_*` tabloları (ADR-055; bekleyen başvuru), müşteri kişisel verisi (`customers.full_name`, `customer_phones`, `customer_addresses`, `call_logs` telefon kolonları; siparişte müşteri bilgisinin kopyası varsa o kolonlar da). Tam kolon listesi uygulama PR'ında **koddan sayılır**. Not: PostgreSQL'de WHERE'de geçen kolon da SELECT yetkisi ister → telefonla arama da yapılamaz (bilinçli).
4. **Oturum varsayılanları** (`ALTER ROLE … SET`): `default_transaction_read_only = on` · `statement_timeout = 30s` (uzun SELECT'in tuttuğu kilit bir migration'ı bekletmesin) · `idle_in_transaction_session_timeout = 60s` · `lock_timeout = 2s`. ⚠️ `default_transaction_read_only` rolün kendisi tarafından kapatılabilir; **asıl güvence yazma GRANT'inin olmamasıdır**, salt-okur kipi kemer üstü askıdır.
5. **RLS ve kiracılar — BYPASSRLS VERİLMEZ.** Gerekçe: (i) BYPASSRLS + geniş SELECT, bugünkü süper kullanıcı okumasının aynısıdır, SEC-12'yi kapatmaz; (ii) çok kiracılı üründe teşhis neredeyse hep **tek işletme** hakkındadır ("şu restoranın fişi neden basılmadı"). Teşhis şöyle yapılır: `BEGIN; SELECT set_config('app.current_tenant_id', '<uuid>', true); … COMMIT;` (ADR-041'in transaction-kapsamlı deseni). **Dürüst sınır:** rol herhangi bir kiracının kimliğini set edebilir; GUC bir güvenlik sınırı değil, **kazara çapraz-kiracı JOIN'i ve tüm kiracıları döken sorguyu imkânsızlaştıran bir disiplin**dir. Kişisel veriyi koruyan şey madde 3'tür.
6. **Tüm kiracıları gören ihtiyaç:** RLS'siz platform tablolarından okunur (ADR-054 beyaz listesi: `tenants` iş kolonları, `tenant_subscriptions`, `email_deliveries` — alıcı yalnız HMAC, `pgmigrations`). Bunların yetmediği somut bir ihtiyaç çıkarsa kişisel kolon içermeyen **özet görünümler** ayrı bir amendment ile eklenir; ADR-054 gereği her görünüm bekçi beyaz listesinden geçer. Bu ADR görünüm **yazmaz**.
7. **Katalog bekçisi (CI):** `ops_readonly`, `CATALOG_GUARD_ROLES`'a eklenir; RLS'siz her tablo için yetki kümesi birebir sabitlenir, `public` CREATE = yok, `SECURITY DEFINER` fonksiyonlarda EXECUTE yok (ADR-054 K2/K4). Bu yalnız **taze CI veritabanını** korur: migration'ın verdiği yetki kümesi sessizce genişleyemez.
8. **Canlı izleme (M6 genişletmesi) — CI bekçisi canlıyı GÖRMEZ.** Kodda tespit: M6 her havuzu **kendi** `current_user`'ıyla okur (`apps/api/src/config/catalogStartupCheck.ts:84-85`: `readRole` → `readSnapshot(pool.db, [role])`) ve `apps/api/src/index.ts:225-227` yalnız `app` ve `cron` havuzlarını verir; `CATALOG_GUARD_ROLES` canlıda okunmaz. Yani `ops_readonly`'ye elle verilmiş fazladan bir yetki bugünkü M6 ile **görünmez**. Bu yüzden PR-1, M6'ya ayrı bir **"dış rol" kontrolü** ekler: API'nin `app` havuzu, `ops_readonly` için yetkileri **rol adıyla** okur (`has_table_privilege` / `has_column_privilege` / `has_function_privilege` başka rol adıyla sorgulanabilir; mevcut `readCatalogSnapshot` zaten `r.role` parametresiyle çalışır, `packages/db/src/catalog-snapshot.ts:77`). Kontrol edilenler, **pozitif beyaz liste** ile: (i) hiçbir tabloda INSERT/UPDATE/DELETE/TRUNCATE yok; (ii) SELECT yalnız beyaz listedeki kolonlarda (madde 3'teki kolonlar → hiç yok); (iii) SECURITY DEFINER fonksiyonlarda EXECUTE yok; (iv) `pg_roles`: NOSUPERUSER, NOBYPASSRLS, NOCREATEROLE, `app_admin` (ve başka hiçbir rol) üyeliği yok. Davranış M6 ile aynı: yalnız alarm (tek `logger.error` + Sentry), süreç çıkmaz. Canlıda rol **yoksa** da alarm (fail-closed; rol migration'la gelir, yokluğu sürüklenmedir). **Negatif test:** entegrasyon testi `ops_readonly`'ye yasak bir kolonda SELECT (ve ayrı vakada bir tabloda INSERT) verir → kontrol ihlali raporlamalı; yetki geri alınınca temiz.
9. **Bağlantı:** parola yerine **yerel soket + peer** ve kullanıcı eşlemesi: işletim sistemi kullanıcısı `ops` → DB rolü `ops_readonly` (`pg_ident.conf` eşlemesi + `pg_hba.conf`'ta genel satırlardan **önce** `local pos_prod ops_readonly peer map=…`). Yeni DB parolası doğmaz, komut satırına sır düşmez. Mevcut `pg_hba.conf` içeriği **doğrulanmadı** — gece penceresinde ilk iş okunur.
10. (S5'e bağlı) Rolün sorguları PostgreSQL log'una yazılır (`log_statement = 'all'` yalnız bu rol için; süper kullanıcı ister). Madde 3 sayesinde sorgu metninde telefon/adres bulunamaz.

#### K2 — Root olmayan ssh kullanıcısı `ops`

1. Yeni işletim sistemi kullanıcısı `ops`, **yeni ve ayrı** bir anahtarla (`authorized_keys` satırında `restrict` — port/ajan/X11 yönlendirme yok; `pty` gerekiyorsa açıkça). Gruplar: `systemd-journal` (journalctl okuma, sudo'suz) ve `adm` (`/var/log` altındaki Nginx log'ları — IP içerir, bugünkü teşhisle aynı kapsam).
2. **Sır dosyalarına erişim yok:** `api.env`, `pos-secrets.env`, `backup.env`, `/root` → `ops` için "Permission denied" gece penceresinde **denenerek** doğrulanır (h canlıda doğrulanmadı).
3. **Dar sudo, tek kapı:** sudoers'a joker/serbest argüman yazılmaz. Root'a ait (0755, `ops` yazamaz) tek bir okuma sarmalayıcısı (ör. `/usr/local/sbin/pos-ops-read`) ve `/etc/sudoers.d/pos-ops` (0440) yalnız onu izinler. Alt komutlar sabit listeden: `release-status` (→ `pos-release status`), `pm2-status` (→ `pm2 status`), `api-log out|err <satır>` (sayı doğrulanır, `tail` ile PM2 log dosyası; dosya yolu PR'da doğrulanır), `backup-status` (`systemctl show pg-backup.service -p Result`).
4. **Bilinen tuzaklar (sarmalayıcı bunlara karşı yazılır ve test edilir):** sayfalayıcı (`less`, `more`, `man`) ve düzenleyiciden (`vi`) kabuğa kaçış — `journalctl`/`systemctl` sudo ile **değil** grup ile, `--no-pager` / `SYSTEMD_PAGER=cat`; sudoers'ta argüman joker'i (`*`) ile seçenek enjeksiyonu; `pm2 describe`/`pm2 env`/`pm2 jlist` **ortam değişkenlerini, yani sırları basar** → yalnız `pm2 status`; `env_reset` açık kalır, `SETENV` verilmez.

#### K3 — Yazma işleri yalnız "kırık cam" (break-glass)

1. Yayın (`git push prod` + `pos-release deploy|rollback|activate|self-install`), migration, şema geri alma (ADR-049, `postgres` peer), sır rotasyonu (ADR-050), rol/yetki değişikliği ve elle veri düzeltmesi **yalnız** `pos-release` ve `deploy.md`'de belgelenmiş gece yordamlarıyla, **ürün sahibinin her seferki açık onayıyla** yapılır. `node-pg-migrate down` ve psql'de elle down **asla** (ADR-049) — değişmez.
2. Bu işlerin root/`postgres` yolu kırık cam olarak **kalır**: ürün sahibinin ayrı, **parola korumalı** root anahtarı (S2). Kırık cam açıldığında ürün sahibi anahtarı süreli olarak ajana yükler; pencere kapanınca ajandan düşer.
3. **Kayıt:** her kullanım `deploy.md`'de yeni bir "Kırık cam kaydı" tablosuna satır olur (tarih · süre · amaç · onaylayan · çalıştırılan yordamın bölümü). Sunucu tarafında root girişleri zaten `auth.log`/journal'da.

#### K4 — Claude tarafı (AYRI kod PR'ı, testleriyle)

1. İzin kuralları: `Bash(ssh *)` ve kardeşleri `ask` olarak **kalır** (ilk aşamada gevşetme yok; `ops@` için salt-okur alt komutlara izin ancak birkaç hafta gözlemden sonra ayrı kararla). `settings.local.json`'daki eski, özel `root@…` izin satırları temizlenir (sır içeren satırlar dahil).
2. `prod-db-guard.cjs`'e işaretler: `root@`, `sudo -u postgres`, süper kullanıcıyla `psql`, `pos-secrets.env`/`api.env` okuma → **ret değil soru + gerekçe "kırık cam"** (ürün sahibinin kendi komutlarını engellememek için); `ops@` + `pos-ops-read` ya da `ops_readonly` ile psql → kanca **yıkıcı desen yoksa** serbest bırakır. Her yeni desen için pozitif + negatif test (`prod-db-guard.test.cjs`); kancanın "asla çökme, hep exit 0" kuralı korunur.
3. Teşhis reçeteleri (`deploy.md` ve ilgili runbook'lardaki `sudo -u postgres psql` **okuma** sorguları) `ops` + `ops_readonly` biçimine çevrilir; yazma reçeteleri olduğu gibi kalır ve "kırık cam" diye etiketlenir.

#### K5 — Uygulama sırası (restoran kapalıyken, 03:00–06:00 penceresi, ADR-050 S1)

Ön koşul: K1 migration'ı + bekçi + M6 dış rol kontrolü (PR-1) normal `pos-release deploy` ile canlıda (rol NOLOGIN, zararsız; yayının API yeniden başlatması M6'yı koşturur → `out.log`'da `ops_readonly` için ihlal alarmı **yok**) · K4 PR'ı hazır · yedek `Result=success`.

| # | Adım | Doğrulama | Geri alma |
|---|---|---|---|
| 0 | Root ile **iki** oturum aç; A hiç kapanmaz (kilitlenme sigortası) | A ve B açık | — |
| 1 | İşletim sistemi kullanıcısı `ops` + yeni anahtar + `restrict` (peer doğrulaması bu kullanıcıya dayandığı için **önce** o) | B'den `ssh ops@…` girer; sır dosyaları okunamaz (K2.2) | `userdel -r ops` (adım 2 yapıldıysa önce onu geri al) |
| 2 | `pg_hba.conf` + `pg_ident.conf` yedeği → peer satırı → `ALTER ROLE ops_readonly LOGIN` + K1.4 ayarları → PostgreSQL **reload** (restart değil) | adım 1'deki `ops` oturumundan: `SELECT current_user` = `ops_readonly`; `INSERT` → 42501; `password_hash` SELECT → 42501; GUC'suz `orders` = 0 satır, GUC'lu > 0 | `.bak`'ları geri koy + reload; `ALTER ROLE ops_readonly NOLOGIN` |
| 3 | Sarmalayıcı + `/etc/sudoers.d/pos-ops`: önce geçici dosyada `visudo -cf`, sonra yerine koy, sonra `visudo -c` | her alt komut çalışır; listede olmayan komut/argüman reddedilir; `sudo -l` yalnız sarmalayıcıyı gösterir | dosyayı sil (`visudo -c` ile teyit) |
| 4 | Claude kurallarını çevir (K4 PR'ı birleşir, yerel izin dosyası güncellenir) | bir teşhis turu yalnız `ops` ile tamamlanır | PR'ı geri al |
| 5 | **En son:** ürün sahibinin yeni parola korumalı root anahtarını `authorized_keys`'e ekle → B'den dene → eski `restoran_pos_ed25519` satırını kaldır. `sshd_config` değiştirilecekse (gerekmeyebilir) `sshd -t` + reload, A açıkken | yeni anahtarla root girişi B'den çalışır; eski anahtar reddedilir | `authorized_keys.bak`'ı geri koy (A oturumundan); en kötü durumda Hetzner Cloud konsolu |

Eski anahtar dosyası geliştirme makinesinde imha edilir. Her adım bağımsız geri alınabilir; 1–3 canlı servise dokunmaz (API, PM2, Nginx yeniden başlatılmaz).

#### K6 — Belgeler ve sır envanteri

`deploy.md` §2 (SSH satırı), §4/§5 okuma reçeteleri, §12.2 envanteri (iki anahtar: `ops` + kırık cam root; peer seçilirse yeni DB parolası **yok**), yeni "Kırık cam kaydı" bölümü; `backup-strategy.md` rol doğrulama sorgusuna `ops_readonly`; `.claude/rules/` ve skill'lerde `sudo -u postgres psql` teşhis örneği varsa onlar (PR-3'te grep'le sayılır). Yıllık rotasyon gecesine (Ocak'ın ilk Pazartesi'si, ADR-050 S3) iki anahtarın gözden geçirilmesi eklenir.

### Alternatifler

- **A — Olduğu gibi bırak (istem + kanca yeter).** Artısı: sıfır iş. Eksisi: sınır tamamen istemci tarafında ve tek tıklamaya bağlı; kişisel veri teşhis çıktısıyla model bağlamına girebilir; satılan üründe müşterilere "destek erişimi en az yetkiyle" denemez. **Reddedildi** (öncelik 1: güvenlik/KVKK).
- **B — Yalnız DB rolü (ssh root kalır).** Artısı: işin büyük kısmı, düşük kilitlenme riski. Eksisi: root kabuğu olan biri `sudo -u postgres` ile rolü atlar; sır dosyaları okunabilir → kazanım kâğıt üstünde kalır. **Reddedildi**; ama K5 sırası bunu doğal ara durak yapar (adım 1 sonrası).
- **C — `app_admin`'e LOGIN vermek.** Artısı: rol zaten var. Eksisi: tüm tablolarda SELECT (parola özeti, kişisel veri) + varsayılan yetkiyle her yeni tabloyu da görür. **Reddedildi.**
- **D — BYPASSRLS'li salt-okur rol.** Artısı: tüm kiracılar tek sorguda. Eksisi: kazara çapraz-kiracı döküm; kolon kısıtı dışında RLS'in tüm katkısı gider. **Reddedildi** (K1.5); somut ihtiyaç için özet görünüm yolu açık.
- **E — Bastion / jump host.** Artısı: merkezi kayıt, tek giriş. Eksisi: ikinci sunucu (maliyet, bakım, yeni saldırı yüzeyi) tek sunuculu kurulumda orantısız. **İleride** (ikinci sunucu / MIM-3 ile).
- **F — Kısa ömürlü SSH sertifikası (CA ile).** Artısı: anahtar sızsa da saatler içinde ölür. Eksisi: CA anahtarının kendisi yeni bir kritik sır; imzalama adımı her oturumda iş. **İleride**; K2 anahtarı bunun önünü kapamaz.
- **G — `authorized_keys`'te zorunlu komut (forced command) ile `ops`'u tek betiğe kilitlemek.** Artısı: kabuk hiç yok. Eksisi: serbest SELECT ile teşhis imkânsızlaşır. **Şimdilik hayır**; K2 gözlem döneminden sonra yeniden bakılır.

### Sonuçlar

- (+) Claude'un günlük teşhisi **sunucu tarafında** salt-okur: yanlış onaylanmış bir komut veri silemez, servisi durduramaz, sır okuyamaz.
- (+) Parola özetleri, belirteçler ve müşteri kişisel verisi teşhis yolunda hiç görünmez → model bağlamına girmez (KVKK).
- (+) Rol migration + katalog bekçisiyle tanımlı: sessizce genişleyemez, yedekten dönüşte aynen gelir; canlıda elle verilen fazladan yetki M6 dış rol kontrolüyle alarm üretir.
- (−) M6 yalnız API açılışında koşar: canlıdaki yetki kayması bir sonraki yayın/yeniden başlatmada görünür, anında değil.
- (+) Yazma işleri görünür hâle gelir (kırık cam kaydı).
- (−) Teşhis biraz zahmetli: her kiracı sorgusunda GUC set etmek; kişisel veriye bağlı bir hata (ör. müşteri kaydı) kırık cam ister.
- (−) Yeni anahtar yönetilir; ürün sahibi kırık cam anahtarının parolasını taşır ve her yayında onu açar.
- (−) Yeni tablo eklendiğinde `ops_readonly` yetkisi ayrıca düşünülmeli (varsayılan: görünmez).
- (−) Belgelerde geniş güncelleme (K6); eski reçeteler bir süre iki biçimde görünebilir.

### Açık sorular (ürün sahibine)

- **S1 — Tek işletme bakışı yeterli mi?** Öneri: evet; Claude teşhiste bir seferde yalnız bir işletmenin verisine bakar, tüm işletmelerin toplu görünümü yalnız kişisel bilgi içermeyen özetlerle.
- **S2 — Sizin acil durum (root) yolunuz ne olsun?** Öneri: yeni, **parolalı** bir root anahtarı + yedek olarak Hetzner'in web konsolu. Alternatif: fiziksel güvenlik anahtarı (dokunmadan çalışmaz) — varsa en güçlüsü. *Neden önemli:* Claude sizin bilgisayarınızda, sizin kullanıcınızla çalışıyor; parolasız bir anahtar `~/.ssh`'de durdukça Claude da onu kullanabilir — sınır yine yalnız onay sorusu olur.
- **S3 — Yayınları kim yapsın?** Öneri: Claude yapmaya devam etsin ama yalnız sizin açtığınız süreli kırık cam penceresinde (anahtarı siz açarsınız, süre dolunca kapanır). *Doğrulanmamış:* Windows'un yerleşik ssh-agent'ında süreli yükleme (`ssh-add -t`) çalışıyor mu — uygulama PR'ında denenir.
- **S4 — Müşteri adı/telefonu/adresi teşhiste hiç görünmesin mi?** Öneri: evet, hiç; gerekirse kırık cam.
- **S5 — Claude'un yaptığı her okuma sorgusu sunucuda kayda geçsin mi?** Öneri: evet (K1.10).
- **S6 — Hangi gece?** Öneri: 4 Ocak 2027 rotasyon gecesinden **ayrı** bir gece (bir gecede tek büyük değişiklik); rotasyon gecesi yeni düzenle yapılır.

**Kararlar (2026-12-06, ürün sahibi):** S1–S6'nın altısında da öneri aynen kabul edildi:
- **S1:** Tek işletme bakışı; toplu görünüm yalnız kişisel bilgi içermeyen özetlerle.
- **S2:** Yeni **parolalı** acil durum root anahtarı + yedek olarak Hetzner web konsolu.
- **S3:** Yayınları Claude yapar, ama yalnız ürün sahibinin açtığı süreli kırık cam penceresinde.
- **S4:** Teşhiste müşteri adı, telefonu ve adresi hiç görünmez.
- **S5:** Claude'un her okuma sorgusu sunucuda kayda geçer.
- **S6:** 4 Ocak 2027 rotasyon gecesinden ayrı bir gece.

Canlı uygulama aşağıdaki plana göre yapılır; her PR ve gece penceresi ayrıca onaylanır.

### Uygulama planı (onaydan sonra)

| PR | İçerik | Kapı |
|---|---|---|
| PR-1 | Migration (rol NOLOGIN + kolon GRANT'leri) + bekçiye rol + M6 dış rol kontrolü (K1.8) + testler (`app_tenant` emsali: yazma 42501, yasak kolon 42501, GUC'suz 0 satır; M6 negatif testi: fazladan yetki → ihlal) | `db-migration-guard` · `security-reviewer` |
| PR-2 | `prod-db-guard.cjs` işaretleri + testler · izin kuralı temizliği · `pos-ops-read` sarmalayıcısı (depoda, `pos-release` gibi kurulur) + kabuk-kaçışı testleri | `security-reviewer` |
| PR-3 | Belgeler (K6) | ana context |
| Gece | K5 tablosu, [USER] onayı ve Claude'un otomatik olmayan kipi ile | ürün sahibi |

**Uygulama notu — PR-1 (2026-12-23, mig 082)**

- Kolon listesi koddan sayıldı; tek kaynak `packages/db/src/ops-readonly.ts`. CI testi ve M6 veritabanını bu listeyle **birebir** karşılaştırır (fazla kolon, eksik kolon, yazma, şemada nesne açma, sıra ve fonksiyon yetkisi, rol üyeliği, yükseltilmiş nitelik).
- **Sapma (K1.7):** rol `CATALOG_GUARD_ROLES`'a eklenmedi. O bekçi tablo düzeyinde küme sabitler; kolon listesini ifade edemezdi. Ayrı denetleyici RLS'li tabloları da kapsadığı için daha sıkıdır.
- **K1.3'e ek olarak görünmeyenler:** personel adı ve e-postası, sipariş/kalem/ödeme notları ve ödeyen etiketi, işletmenin fiş metinleri **fiş içeriği** (`print_jobs.payload` basılan adresi taşır), **denetim kaydının ayrıntısı** (`audit_logs.payload` ham rapor sorgusunu ve fiş metinlerini taşıyabilir) ve eski sistemdeki müşteri numarası. Görünen `tenants.name/slug` ve yazıcı adı serbest metindir; şahıs işletmesinde kişi adı olabilir, teşhis için kabul edildi. Bedeli: fişin hangi istasyona gittiği de bu kolonda olduğu için teşhiste görünmez; gerekirse kırık cam ya da ayrı bir özet görünüm (K1.6).
- Rol canlıda NOLOGIN durur; bağlantı K5 adımlarıyla açılır.
**Uygulama notu — PR-2/PR-3 (2026-12-23)**

- `pos-ops-read` (`apps/api/scripts/ops/`) beş alt komut taşır; bütün argümanlar sabit listeyle doğrulanır, sınaması CI'da koşar.
- **Sapma (K2.1):** `ops`, `adm` grubuna **eklenmez**. Nginx `error.log` istek satırını sorgu metniyle yazar (müşteri araması); onun yerine yalnız erişim günlüğü `web-log` ile okunur.
- `backup.env` canlıda herkese okunurdu (0644); kurulum 0600 yapar.
- `prod-db-guard` root, `postgres`, sır dosyası ve `git push prod` için "kırık cam" gerekçesiyle sorar.
- **Kurulum 2026-12-23'te canlıda yapıldı** (ürün sahibi onayıyla, servis saatinde; API, PM2 ve PostgreSQL yeniden başlatılmadı). `deploy.md` §18.3 denetimlerinin hepsi beklenen sonucu verdi; telefon, adres, e-posta, not, içerik ve özet taşıyan 30 kolonun hiçbiri okunamıyor.
- `ops` anahtarı parolasızdır (Claude etkileşimsiz kullanır); koruması rolün dar yetkisidir.
- K5 adım 5 (eski root anahtarını kapatmak) yapılmadı; ürün sahibinin yeni anahtarı denemesini bekler.
