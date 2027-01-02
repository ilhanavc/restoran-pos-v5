# Yedekleme Stratejisi — Restoran POS v5

> Dayanak: **ADR-023 — Otomatik DB Yedek**. Bu doküman operasyonel runbook'tur (deploy + restore + drill).
> Script: [`apps/api/scripts/backup/pg-backup.sh`](../../apps/api/scripts/backup/pg-backup.sh).

## 1. Genel bakış (RPO / RTO)

- **Ne yedeklenir:** PostgreSQL tüm DB (`pg_dump -Fc` logical custom-format) **+ roller** (`pg_dumpall --globals-only --no-role-passwords`, aynı zaman damgalı `*.globals.sql.age`; ADR-051 bulgu g — 2026-11-26'ya dek rol yedeği YOKTU). Parolalar bilinçli olarak dışarıda: sunucu kaybında `api.env`/`pos-secrets.env` de gider, parolalar `deploy.md` §12 ile yeniden üretilir.
- **Sıklık:** **saatlik** — her saat başı (`OnCalendar=*-*-* *:00:00`, +≤5dk jitter). (VERI-3, ADR-023 Amd2 — 2026-09-13'e dek günlük 03:00 idi.)
- **RPO (kabul edilebilir veri kaybı):** **≤ 1 saat** (son saatlik dump). Ürün-sahibi kararıyla günlük→saatlik çekildi (VERI-3). Dakika-seviyesi RPO (WAL/PITR) charter gereği hâlâ v5.1+ — bkz. ADR-023 Amd2.
- **RTO (toplam restore süresi):** ~30-45 dk (off-site'tan çek → çöz → `pg_restore` → doğrula).
- **Katmanlar (3-2-1):** lokal `/var/backups/postgres` (hızlı restore) + off-site Hetzner Storage Box (felaket kurtarma).

## 2. Mimari — neden OS-level (API'den bağımsız)

Backup, **yedeklediği sistemden bağımsız** çalışmalıdır (ADR-023 Soru 1): API process crash/OOM/deploy sırasında durmuş olsa bile gece yedeği alınmalı. Bu yüzden backup **API node-cron'una eklenmedi**; OS-level systemd timer (öncelikli) veya cron ile çalışan in-repo shell script'tir. `pg_dump` zaten bir shell aracıdır; node sarmalamak izolasyon kazandırmaz, aksine API sağlığına bağımlılık ekler.

## 3. Schedule kurulumu (sunucu)

> ⚠️ Schedule sunucu deployment artifact'ıdır (repo'da kod olarak yaşamaz). Aşağıdaki birimleri sunucuda oluşturun.

### Seçenek A — systemd timer (öncelikli)

`/etc/systemd/system/pg-backup.service`:
```ini
[Unit]
Description=Restoran POS PostgreSQL yedek
After=postgresql.service

[Service]
Type=oneshot
User=postgres
EnvironmentFile=/etc/restoran-pos/backup.env
ExecStart=/srv/restoran-pos/current/apps/api/scripts/backup/pg-backup.sh
```

> ✅ **2026-11-24 (ADR-047 cutover):** yol `/opt/restoran-pos/...`'tan `current`'a çevrildi, elle tetiklenen yedek `Result=success` + off-site kopya tamam. Eski birim dosyası `/root/pg-backup.service.bak.adr047-202611241210`.

`/etc/systemd/system/pg-backup.timer`:
```ini
[Unit]
Description=Hourly Restoran POS PostgreSQL backup

[Timer]
OnCalendar=*-*-* *:00:00
Persistent=true
RandomizedDelaySec=300

[Install]
WantedBy=timers.target
```

Etkinleştir + doğrula:
```bash
sudo systemctl daemon-reload
sudo systemctl enable --now pg-backup.timer
systemctl list-timers | grep pg-backup     # aktif görünmeli
```

`/etc/restoran-pos/backup.env` (ortam değişkenleri — bkz. script başı):
```
PGDATABASE=pos_prod
PGUSER=postgres
# PGHOST: BOŞ bırak → Unix socket + peer auth (User=postgres; ADR-023 Amd1,
# deploy.md pattern). Yalnız uzak DB host'ta ayarla (o zaman scram/şifre gerekir).
# PGHOST=localhost
PGPORT=5432
BACKUP_DIR=/var/backups/postgres
AGE_RECIPIENT=age1xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
RCLONE_REMOTE=storagebox:restoran-pos-backups
RETENTION_DAILY_DAYS=14
OFFSITE_RETENTION_DAYS=180
# ADR-040 (OPS-5) — dead-man's-switch. healthchecks.io check URL'i. BOŞ ise ping
# yapılmaz (fail-safe). Kur: §3.1. URL bir secret → backup.env'de kalır, commit'lenmez.
HEALTHCHECK_URL=https://hc-ping.com/xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx
```

### 3.1 Yedek başarı alarmı — dead-man's-switch (ADR-040 OPS-5)

Sessiz yedeksizlik (timer bozulur / box down / dump başarısız) canlı para için en
tehlikeli senaryo: ilk fark ediliş restore anı olurdu. Çözüm **pull-tabanlı**
dead-man's-switch: script her koşuda [healthchecks.io](https://healthchecks.io)
check URL'ine ping atar (başlangıç→`/start`, başarı→URL, hata→`/fail`). Beklenen
pencerede ping GELMEZSE healthchecks.io **kendisi alarm üretir** (e-posta) — yani
alarm, yedeği alan sisteme bağlı değildir (box tümüyle düşse bile çalışır).

**Kurulum (insan — bir kez, [USER]):**
1. healthchecks.io ücretsiz hesap → yeni Check oluştur; **Period = 1 hour**, **Grace = 1 hour** (timer saatlik + en çok 5 dk rastgele gecikme).
2. Check'in ping URL'ini (`https://hc-ping.com/<uuid>`) `backup.env`'e `HEALTHCHECK_URL` olarak koy.
3. Bildirim kanalını (e-posta) doğrula. İsteğe bağlı: bir gün bilerek `HEALTHCHECK_URL` bozup ertesi gün alarmın geldiğini teyit et.

`HEALTHCHECK_URL` boşsa ping devre dışıdır (script normal çalışır) — kurulana kadar
güvenli no-op.

### Seçenek B — cron (fallback)

```cron
0 3 * * *  postgres  . /etc/restoran-pos/backup.env; /opt/restoran-pos/apps/api/scripts/backup/pg-backup.sh >> /var/log/pg-backup.log 2>&1
```

> **API + Postgres farklı sunucudaysa** (managed PG / ayrı DB host): script'i DB'ye erişebilen bir host'ta çalıştırın; `PGHOST` o host'a, `pg_dump` o sunucuda kurulu olmalı. (ADR-023 açık soru 1 — kurulum netleşince bu not güncellenir.)

## 4. Off-site hedef — Hetzner Storage Box (rclone)

KVKK gereği veri Almanya'da kalır (Storage Box, Almanya DC).

### 4.0 Storage Box satın alma + erişim (rclone'dan ÖNCE — bir kez) [Session 85]

Storage Box, Cloud sunucudan **ayrı bir üründür**; Hetzner hesabında sipariş edilir.

1. **Sipariş:** Hetzner hesabı (`accounts.hetzner.com` → **Storage Box**; bazı hesaplarda `robot.hetzner.com` Konsol altında) → **BX11** (en küçük tier ~1 TB, aylık ~birkaç €). Yedeğimiz ~30 MB (§6) → en küçük kutu fazlasıyla yeter. Bölge/DC **Almanya** (KVKK — veri AB'de kalır). *(Güncel tier/fiyat/ekran Hetzner UI'ında teyit edilmeli.)*
2. **SSH desteğini AÇ:** Storage Box ayarları → SSH support **enabled** (rclone SFTP **port 23** bunu gerektirir).
3. **(Öneri) Sub-account:** yedeğe özel izole kimlik + `restoran-pos-backups` dizini (ana Storage Box kimliğini kullanma — en az yetki).
4. **SSH anahtarı (öneri):** prod sunucusunun public anahtarını (`/root/.ssh/id_*.pub`; yoksa `ssh-keygen -t ed25519`) Storage Box'a ekle → parolasız + güvenli. Alternatif: güçlü parola.
5. **Not al (rclone tam bunları ister — §4.1):** host `uXXXXXX.your-storagebox.de` · user `uXXXXXX` (veya sub-account) · port **23** · anahtar/parola.

> Bu 5 madde bitince kimlik bilgilerini geliştiriciye ver → kalan 6 ayak (rclone config → age-keygen → backup.env → systemd timer → ilk yedek → restore drill) §4.1/§5/§2/§9'a göre kurulur.

### 4.1 rclone remote

rclone SFTP backend:
```bash
rclone config
# n) New remote → name: storagebox
# Storage: sftp
# host: uXXXXXX.your-storagebox.de   user: uXXXXXX   port: 23
# key_file veya pass (SSH anahtarı önerilir)
rclone mkdir storagebox:restoran-pos-backups
rclone lsd storagebox:                       # bağlantı testi
```
Transit SSH/TLS ile şifrelidir.

### 4.2 İkinci off-site — IONOS Object Storage, Hetzner DIŞI (ADR-051 K3, 2026-11-26)

**Neden:** 5 Kas 2026'da Hetzner hesabı ödeme yüzünden erişimi kapattı; sunucu da Storage Box da aynı hesapta. İkinci kopya **başka firmada** durur. Her saatlik yedek, **30 gün**. İçerik zaten `age` ile şifreli → IONOS okuyamaz.

**[USER] — IONOS tarafı (DCD paneli, bir kez):**
1. IONOS Cloud hesabı + ödeme yöntemi; hesapta 2FA açık.
2. **Object Storage → yeni kutu (bucket)**, bölge Almanya (Frankfurt `eu-central-4` ya da Berlin `eu-central-3`), ad örn. `restoran-pos-yedek2`. 🔴 Oluştururken **Object Lock AÇIK** (versioning de açılır) — **sonradan açılamaz**. Varsayılan saklama: **Compliance, 30 GÜN** — birimin "gün" olduğunu (yıl DEĞİL) iki kez kontrol et: Compliance süresi **sonradan kısaltılamaz**, ödeme kesilse bile kilitli veri silinemez.
3. **Lifecycle kuralı:** mevcut sürüm 30 günde sona ersin + eski (noncurrent) sürümler 1 günde silinsin (kilit süresi dolmadan zaten silinemez) + **süresi dolmuş silme işaretleri temizlensin** (expired object delete marker).
4. 🔴 **Erişim anahtarı — ZORUNLU olarak ayrı IONOS kullanıcısı**: IONOS anahtarları kullanıcı düzeyindedir ve o kullanıcının **bütün** kutularına erişir. Geniş yetkili bir anahtarla `PutObjectRetention`/`PutObjectLockConfiguration` çağrılıp kilit süresi **uzatılabilir** (Compliance'ta kısaltılamaz → silinemeyen veri + kontrolsüz maliyet). Bu yüzden: yalnız bu iş için ayrı kullanıcı + **kutu politikası (bucket policy) ile yalnız `s3:PutObject`, `s3:GetObject`, `s3:ListBucket`** (silme, kilit/saklama ayarı, politika değiştirme YOK). *Doğrulanmamış:* IONOS bucket policy'de bu eylem adlarının birebir karşılığı — kurulumda IONOS "Bucket Policy" belgesinden teyit edilir.
5. healthchecks.io'da **ikinci bir check** (Period 1 saat, Grace 2 saat) → ping URL'i.
6. Erişim anahtarı (access key + secret) ve ping URL'i **dosya olarak** sunucuya taşınır (yapıştırma yok — ADR-044 dersi).

**Sunucu tarafı (Claude, kullanıcı kipinde):** yedek işi `postgres` kullanıcısıyla koştuğu için remote **onun** rclone'una eklenir:

```bash
sudo -u postgres rclone config create ionos s3 provider IONOS \
  endpoint s3.eu-central-4.ionoscloud.com region eu-central-4 \
  env_auth false access_key_id "$(cat /root/ionos-key.id)" secret_access_key "$(cat /root/ionos-key.secret)" >/dev/null
#   >/dev/null ŞART: config create sonuç yapılandırmasını (secret dahil) ekrana basabilir → sohbet/log'a düşer.
#   `rclone config show` bu sunucuda KULLANILMAZ (sırları basar).
#   (rclone 1.60'ta IONOS provider yoksa: provider Other — aynı endpoint)
shred -u /root/ionos-key.id /root/ionos-key.secret
sudo -u postgres rclone lsd ionos:                                  # kutu görünüyor mu
sudo -u postgres rclone copy --immutable /var/backups/postgres ionos:restoran-pos-yedek2 --max-age 2h -v   # ilk deneme
printf 'OFFSITE2_REMOTE=ionos:restoran-pos-yedek2\nHEALTHCHECK2_URL=%s\n' "$(cat /root/hc2.url)" >> /etc/restoran-pos/backup.env && shred -u /root/hc2.url
systemctl start pg-backup.service && systemctl show pg-backup.service -p Result   # success + hc2 "up"
```

⚠️ `rclone config create` komut satırında secret görünür (kısa an, tek operatörlü sunucu) — kabul; alternatifi `rclone config` etkileşimli. *Doğrulanmamış:* rclone 1.60'ın Object Lock'lu kutuya yüklemesi (S3 bu kutularda Content-MD5 ister) — ilk `copy` başarısızsa rclone güncellenir.

**Kabul kanıtı:** (1) IONOS'ta saatlik `.dump.age` + `.globals.sql.age` çiftleri birikiyor · (2) **sürüm silme denemesi reddediliyor** — ⚠️ sürüm belirtmeden `deletefile` versiyonlu kutuda *başarılı görünür* (veri silinmez, üstüne silme işareti konur, dosya listeden kaybolur) → test bu DEĞİL; doğru test: `sudo -u postgres rclone delete --s3-versions --include '<bir dosya>' ionos:restoran-pos-yedek2` → **hata** (Object Lock / yetki yok) · (3) silme işareti bile konamıyor olmalı (anahtarda `DeleteObject` yok) · (4) hc2 check "up" · (5) IONOS'tan bir dosya çekilip `age -d` ile açılıyor (§7 adım 2).

**Davranış:** ikinci kopyanın hatası ana yedeği **düşürmez** (`pg-backup.service` yine `success`, `pos-release` migration kapısı IONOS kesintisine bağlanmaz); alarm yalnız hc2'den gelir. Betik IONOS'ta **hiçbir zaman silme çağırmaz**.

**KVKK:** IONOS yeni bir **veri işleyen (alt işleyen)**; müşteri sözleşmesi / aydınlatma metni hazırlanırken (ADR-046 K6) listeye girer. IONOS'un veri işleme sözleşmesi (AVV/DPA) hesapta kabul edilir.

**KVKK — silme talebi ve yedekler (yazılı tutum, 2026-11-26):** (a) silme/anonimleştirme **canlı veritabanında hemen** yapılır; (b) yedeklerdeki kopyalar erişime kapalı ve `age` ile şifreli durur, **en geç saklama süresi sonunda kendiliğinden yok olur** — belirleyici süre IONOS'un 30 günü değil **Storage Box'ın 180 günü** (§6) → imha en geç 180 günde tamamlanır; (c) yedekten **geri yükleme** yapılırsa, yedek tarihinden sonra yapılmış silmeler **yeniden uygulanmalıdır**. (c)'nin adımı: **§7.2** (silinen müşterinin satırı kimliksiz kaldığı için liste veritabanının kendisindedir; ayrı kayıt gerekmez). Bu tutum ADR-046 K6 aydınlatma/imha politikasına taşınır.

## 5. Şifreleme (`age`) — at-rest + KRİTİK anahtar uyarısı

Dump müşteri PII içerir (`customers`, `call_logs` — ADR-016). At-rest `age` ile şifrelenir.

```bash
age-keygen -o /root/age-key.txt          # private key — SUNUCUDA TUTMA, kasaya al
# çıktı: Public key: age1xxxx...  → bunu AGE_RECIPIENT yap
```

> 🔴 **KRİTİK:** `age` private key kaybolursa **tüm yedekler kalıcı olarak kurtarılamaz.** Private key'i:
> 1. 1Password (veya eşdeğer kasa) vault'una koy,
> 2. ayrıca **offline** bir kopya (USB / kağıt) sakla,
> 3. **sunucuda bırakma** (sunucu compromise olsa bile yedekler okunamasın).
> Public key (`age1...`) sunucuda env'de durabilir — yalnız şifreler, çözemez.

### 5.1 `age` anahtarının değişimi — periyodik DEĞİL (ADR-050 K4)

`age` anahtarı **yıllık rotasyona girmez**; yalnız özel anahtar sızdıysa (kasa ele geçti, çevrimdışı kopya kayboldu) değişir. Değişince: yeni `age-keygen` → yeni public key `backup.env` `AGE_RECIPIENT`'e → elle bir yedek (`systemctl start pg-backup.service`, `Result=success`) → yeni yedeğin yeni anahtarla açıldığı §7 ile sınanır. **Eski özel anahtar SİLİNMEZ:** eski yedekler (lokal 3 gün, off-site §6 saklama süresi) yalnız onunla açılır; süre dolana dek kasada "eski — şu tarihe kadar" etiketiyle durur. Sızıntı varsa off-site'taki eski yedekler o anahtarla okunabilir durumdadır — saklama süresinin kısaltılması ürün sahibi kararıdır.

2026-11-25 kontrolü: sunucuda `/root/age-key.txt` **yok** (doğru), `backup.env`'de yalnız `AGE_RECIPIENT` (public).

### 5.2 Storage Box SSH anahtarı — yılda bir (ADR-050 K4, `deploy.md` §12)

Bugünkü düzen (2026-11-26 okundu — **iki ayrı kimlik var**):

| Kim kullanır | rclone yapılandırması | anahtar |
|---|---|---|
| **Saatlik yedek işi** (`pg-backup.service`, `User=postgres`) | `/var/lib/postgresql/.config/rclone/rclone.conf` | `/var/lib/postgresql/.ssh/storagebox` |
| Elle işlemler (root kabuğundan `rclone`, geri yükleme) | `/root/.config/rclone/rclone.conf` | `/root/.ssh/storagebox` |

> ⚠️ 2026-11-25 sürümü bu bölümde yalnız root'unkini anlatıyordu — o reçete uygulansaydı **yedek işinin anahtarı hiç değişmezdi**. Rotasyonda **ikisi de** döner; önce yedek işininki:

```bash
# 1) yedek işinin kimliği (postgres kullanıcısı)
sudo -u postgres bash -c 'umask 077; ssh-keygen -t ed25519 -N "" -C "restoran-pos-backup-$(date +%Y)" -f ~/.ssh/storagebox-new'
# yeni public anahtarı Storage Box'a ekle (eski anahtar hâlâ geçerliyken)
# sonra /var/lib/postgresql/.config/rclone/rclone.conf'ta key_file → /var/lib/postgresql/.ssh/storagebox-new
sudo -u postgres rclone lsd storagebox:                  # yeni anahtarla bağlanıyor mu
systemctl start pg-backup.service && systemctl show pg-backup.service -p Result   # Result=success + healthchecks ping
# 2) root'un kimliği: aynı adımlar /root/.ssh + /root/.config/rclone ile, kontrol: rclone lsd storagebox:
# en son: eski iki public anahtarı Storage Box'tan kaldır, eski özel anahtar dosyaları → shred -u
```

*Doğrulanmamış:* Storage Box'a anahtar ekleme/çıkarma yolu (Hetzner paneli ya da `ssh-copy-id -p 23 -s`) — ilk rotasyonda Hetzner arayüzünden teyit edilip buraya yazılır. Eski anahtar **yeni anahtarla yedek başarıyla gidene dek** silinmez; aksi hâlde saatlik yedek sessizce durur (alarmı healthchecks.io verir, §3.1).

## 6. Retention politikası

- **Lokal:** `RETENTION_DAILY_DAYS` günden eski silinir (script içinde `find -mtime`, her koşuda). **Saatlik yedekte prod'da `3`** (ADR-023 Amd2): 3 gün × 24 = ~72 kopya × ~21MB ≈ **~1.5GB tavan, kendi kendini budar** (script default'u hâlâ 14). Hızlı restore penceresi; uzun geçmiş off-site'ta.
- **Off-site (Storage Box):** script `rclone copy` (**additive** — off-site kopyayı asla silmez) + `rclone delete --min-age ${OFFSITE_RETENTION_DAYS}d` (default **180 gün ≈ 6 ay**) ile budar; ikisi de script içinde otomatik.
  > 🔴 **ADR-023 Amd1 (DR fix):** eski runbook `rclone sync` (mirror) diyordu → off-site'ı local'e (14 gün) düşürüp eski off-site kopyaları her gece siliyordu = DR veri-kaybı tuzağı ("haftalık-8/aylık-6" fiziksel olarak imkansızdı). `copy`+`--min-age` prune ile off-site **180 gün** restore noktası tutar (saatlik yedekte ~180×24 kopya ≈ 90GB / Storage Box ~1TB → yer bol; ADR-023 Amd2). GFS katmanlama (saatlik-yakın / günlük-uzak inceltme — depolama optimizasyonu) DB/dosya-sayısı büyüyünce v5.1.

## 7. Restore runbook (manuel — MVP)

> Restore UI v5.1+. Şimdilik manuel; aşağıdaki adımlar.

```bash
# 0) Çözülmüş döküm müşteri verisi taşır: yalnız root'un görebildiği klasör, iş bitince silinir
umask 077; mkdir -p /root/restore && chmod 700 /root/restore

# 1) Off-site'tan istenen dump'ı çek
rclone copy storagebox:restoran-pos-backups/pos_prod-YYYYMMDD-HHMMSS.dump.age /root/restore/

# 2) age ile çöz (private key kasadan)
age -d -i /path/to/age-key.txt /root/restore/pos_prod-YYYYMMDD-HHMMSS.dump.age > /root/restore/pos_prod.dump

# 2b) 🔴 GERÇEK GERİ DÖNÜŞTE, eski veritabanı hâlâ açılıyorsa: önce §7.2-A (silinen müşteri, personel
#     ve İŞLETME listeleri, üçü birden). 3. adım üstüne yazınca liste bir daha alınamaz.

# 3) Restore (DİKKAT: --clean mevcut veriyi siler; önce throwaway DB'de dene)
#    ⚠️ YENİ/BOŞ SUNUCUDA: bu adımdan ÖNCE aşağıdaki "Roller" notu (roller + doğrulama),
#    ve pg_restore'u --no-owner OLMADAN koş. Aşağıdaki --no-owner yalnız AYNI sunucuda
#    throwaway DB'ye tatbikat içindir (sahiplik orada önemsiz).
#    🔴 --no-acl / -x HİÇBİR restore'da VERİLMEZ (ADR-054 K5.2): tablo yetkileri ve
#    varsayılan yetki kayıtları dökümden gelir; atılırsa mig 074'ün sıkılaştırması kaybolur.
#    Throwaway DB'ye (aynı sunucu):
createdb pos_prod_restore
sudo -u postgres pg_restore --no-owner --dbname=pos_prod_restore < /root/restore/pos_prod.dump   # '<' şart: postgres /root'u okuyamaz
#    Veya mevcut DB üzerine (prod restore — çok dikkatli; --no-owner YOK, sahiplik migrator'da kalmalı).
#    Önce `pm2 stop pos-api`. --single-transaction: hata olursa HİÇBİR ŞEY değişmez (yarım DB kalmaz):
#    sudo -u postgres pg_restore --clean --if-exists --single-transaction --exit-on-error --dbname=pos_prod < /root/restore/pos_prod.dump
#    → ardından deploy.md §5.0 "3a) Yetki doğrulaması" sorgusu (-d pos_prod); eşleşmiyorsa API'yi açma

# 4) Doğrulama sorguları
psql -d pos_prod_restore -c "SELECT count(*) FROM orders;"
psql -d pos_prod_restore -c "SELECT max(created_at) FROM orders;"
psql -d pos_prod_restore -c "SELECT count(*) FROM payments;"

# 5) 🔴 YALNIZ GERÇEK GERİ DÖNÜŞTE (yedek pos_prod olarak canlıya alınırken) — deneme geri yüklemesinde
#    ASLA: komut CANLI fiş kuyruğunu kapatır. API açılmadan önce yedekle gelen yarım fişler kapatılır
#    (denetim N-71); yoksa ajanlar bağlanınca belki çoktan basılmış fişler yeniden çıkar. Kapanan
#    mutfak fişleri 24 saat kasada "basılamadı" şeridinde görünür; gerçekten basılmamış olan oradan
#    "Tekrar bas" ile basılır. Kasa fişi gerekiyorsa adisyondan yeniden yazdırılır.
#    sudo -u postgres psql -d pos_prod -c "UPDATE print_jobs SET status='cancelled' WHERE status IN ('queued','printing','retry') RETURNING tenant_id, created_at;"

# 5b) 🔴 GERÇEK GERİ DÖNÜŞTE: §7.2-B (silinen müşteri/personel yeniden silinir, oturumlar kapanır)
#     ve §7.2-C (silinmiş İŞLETMELER yeniden silinir)

# 5c) GERÇEK GERİ DÖNÜŞTE (yedek mig 097'den yeniyse): 30 günü geçmiş platform siparişlerinin müşteri bilgisi
#     hemen boşaltılır, gece 03:30 beklenmez (ADR-067 K9; gece görevinin yaptığının aynısı):
#    sudo -u postgres psql -d pos_prod -c "UPDATE platform_orders SET customer_name = NULL, customer_phone = NULL,
#      delivery_address = NULL, delivery_directions = NULL, customer_note = NULL, callback_urls = NULL, contact_purged_at = now(),
#      items = coalesce((SELECT jsonb_agg(CASE WHEN l.line ? 'note' THEN l.line || '{\"note\": null}'::jsonb ELSE l.line END ORDER BY l.n)
#                          FROM jsonb_array_elements(items) WITH ORDINALITY AS l(line, n)), '[]'::jsonb)
#      WHERE contact_purged_at IS NULL AND created_at < now() - interval '30 days';"

# 6) API'yi restore edilen DB'ye yönelt + restart (prod restore senaryosunda)
```

> **Roller (2026-11-26'dan beri her yedekte, ADR-051):** aynı zaman damgalı `pos_prod-YYYYMMDD-HHMMSS.globals.sql.age` = `pg_dumpall --globals-only --no-role-passwords`. **Yeni/boş sunucuda** sıra: önce roller, sonra DB, sonra parolalar:
>
> ```bash
> age -d -i /path/to/age-key.txt /root/restore/pos_prod-YYYYMMDD-HHMMSS.globals.sql.age | sudo -u postgres psql -v ON_ERROR_STOP=0 -q
> #   (mevcut `postgres` rolü için "already exists" hatası beklenir ve zararsızdır —
> #    ON_ERROR_STOP=0 gerçek hataları da yutar, bu yüzden hemen DOĞRULA:)
> sudo -u postgres psql -At -c "SELECT rolname, rolcanlogin, rolbypassrls, rolconnlimit FROM pg_roles
>   WHERE rolname IN ('app_tenant','migrator','cron_purger','ops_readonly','tenant_purger','postgres') ORDER BY 1"
> #   beklenen (prod'dan okundu 2026-11-26):  app_tenant t f -1 · cron_purger t t 4 · migrator t t -1 · postgres t t -1
> #   ops_readonly (mig 082'den sonraki yedekte): f f 2 — deploy.md §18 kurulduysa t f 2. Daha eski yedekte satır yoktur, yayın kurar.
> #   tenant_purger (mig 091'den sonraki yedekte): f f -1. Üyelik de gelmeli: SELECT pg_has_role('migrator','tenant_purger','SET') → t.
> #   (rolname rolcanlogin rolbypassrls rolconnlimit). Eşleşmiyorsa pg_restore'a GEÇME.
> createdb -O postgres pos_prod
> sudo -u postgres pg_restore --exit-on-error --dbname=pos_prod < /root/restore/pos_prod.dump     # --no-owner / --no-acl / -x YOK: tablolar migrator'da kalır,
> #   CREATE POLICY/GRANT ... TO app_tenant satırları rol var olduğu için başarılı olur
> # hemen sonra: deploy.md §5.0 "3a) Yetki doğrulaması" (ADR-054 K5.1) — beklenen çıktı orada;
> #   yedek mig 074'ten eskiyse app_tenant satırları geniş görünür (beklenen) → doğrulama
> #   pos-release deploy'dan SONRA tekrarlanır (deploy 074'ü migrator ile uygular)
> # yarım kalan fişler: yukarıdaki 5. adımın UPDATE'i (API açılmadan önce)
> # sonra deploy.md §12.3 A: üç rolün parolasını üret + api.env/pos-secrets.env'e yaz
> #   (o ana dek roller parolasız → LOGIN olsa bile giriş reddedilir; açık kapı yok)
> ```
>
> *Doğrulanmamış:* boş sunucuda uçtan uca sıra (ADR-051 PR-1 tatbikatı ölçer). `createdb` + `pg_restore` (`-C` olmadan) veritabanı düzeyi ayarları (`GRANT CONNECT ON DATABASE`, `ALTER DATABASE/ROLE … SET`) taşımaz — **prod'da 2026-11-26 okundu: `pos_prod` ACL varsayılan, `pg_db_role_setting` boş** → kaybolan ayar yok; biri eklenirse bu not güncellenir. Mevcut sunucuya geri yüklemede roller zaten vardır, bu adım atlanır.

### 7.2 Yedekten sonra yapılmış silmeleri yeniden uygula (KVKK, denetim N-72)

Yedek alındıktan **sonra** silinen müşteri ve personel hesapları geri yüklemeyle geri gelir. Personel hesabı ayrıca **erişim** demektir. Bu yüzden API açılmadan önce:

**A) Listeyi çıkar** — en yeni kaynaktan: eski veritabanı hâlâ açılıyorsa ondan (geri yüklemeden **ÖNCE**), açılmıyorsa en yeni yedeği `pos_prod_restore`'a yükleyip ondan. Dosyalarda yalnız kimlik numarası vardır.

```bash
install -d -o postgres -g postgres -m 700 /var/lib/postgresql/silmeler   # /root'u postgres okuyamaz
K=pos_prod          # ya da pos_prod_restore
sudo -u postgres psql -d "$K" -At -F, -c "SELECT tenant_id, id FROM customers WHERE deleted_at IS NOT NULL" > /var/lib/postgresql/silmeler/musteri.csv
sudo -u postgres psql -d "$K" -At -F, -c "SELECT tenant_id, entity_id FROM audit_logs WHERE event_type = 'user.deleted' AND entity_id IS NOT NULL" > /var/lib/postgresql/silmeler/personel.csv
wc -l /var/lib/postgresql/silmeler/*.csv

# Silinmiş İŞLETMELER (ADR-066 K6), aynı kaynaktan. Son satır "end":true olmalı:
kapanis() ( cd /srv/restoran-pos/current/apps/api; set -a; . /etc/restoran-pos/api.env; . /root/pos-secrets.env; set +a
  MIGRATOR_DATABASE_URL="postgresql://migrator:${PG_MIGRATOR_PASSWORD}@127.0.0.1:5432/$1" \
  ./node_modules/.bin/tsx scripts/tenant-closure.ts "${@:2}" )
kapanis "$K" silinenler > /root/silinen-isletmeler.jsonl && tail -1 /root/silinen-isletmeler.jsonl
```

**B) Geri yüklenen veritabanına uygula** (tek işlem; zaten silinmiş olanlara dokunmaz):

```bash
cat > /var/lib/postgresql/silmeler/uygula.sql <<'SQL'
BEGIN;
CREATE TEMP TABLE gone_customers (tenant_id uuid, id uuid) ON COMMIT DROP;
CREATE TEMP TABLE gone_users (tenant_id uuid, id uuid) ON COMMIT DROP;
\copy gone_customers FROM '/var/lib/postgresql/silmeler/musteri.csv' CSV
\copy gone_users FROM '/var/lib/postgresql/silmeler/personel.csv' CSV
DELETE FROM customer_phones p USING gone_customers g WHERE p.tenant_id = g.tenant_id AND p.customer_id = g.id;
DELETE FROM customer_addresses a USING gone_customers g WHERE a.tenant_id = g.tenant_id AND a.customer_id = g.id;
UPDATE customers c
   SET full_name = 'Anonim', note = NULL, is_blacklisted = false, blacklist_reason = NULL, deleted_at = now()
  FROM gone_customers g
 WHERE c.tenant_id = g.tenant_id AND c.id = g.id AND c.deleted_at IS NULL;
DELETE FROM users u USING gone_users g WHERE u.tenant_id = g.tenant_id AND u.id = g.id;
-- Yedekten sonra kapatılmış oturumlar geri gelmesin: herkes bir kez yeniden giriş yapar.
DELETE FROM refresh_tokens;
COMMIT;
SQL
chown postgres: /var/lib/postgresql/silmeler/*
sudo -u postgres psql -d pos_prod -v ON_ERROR_STOP=1 -f /var/lib/postgresql/silmeler/uygula.sql
rm -r /var/lib/postgresql/silmeler
```

**C) Silinmiş işletmeler (ADR-066 K6)** — yedekten sonra bütün verisi silinen işletme geri yüklemeyle geri gelir. A'da alınan liste, B'den sonra ve API açılmadan uygulanır (`kapanis` A'daki kabuk fonksiyonu; betik `deploy.md` §21.2):

```bash
 kapanis pos_prod yeniden-uygula --liste /root/silinen-isletmeler.jsonl --dry-run   # listenin kaynağını ve saatini basar, oku
 # gerçek: sayıyı elle sorar; liste YALNIZ hepsi başarılıysa silinir
 kapanis pos_prod yeniden-uygula --liste /root/silinen-isletmeler.jsonl && rm /root/silinen-isletmeler.jsonl
 # liste pos_prod_restore'dan alındıysa: sudo -u postgres dropdb pos_prod_restore
```

- 🔴 Liste **geri yüklenmiş** veritabanından alınmaz: orada silinmişler yaşıyor görünür, liste boş çıkar. Çıktıdaki kaynak ve saat geri yüklemeden **önceki** an olmalı.
- Boş ya da yarım dosya reddedilir (bitiş satırı ve sayısı denetlenir).
- Liste `pos_prod_restore`'dan alınacaksa o veritabanı `--no-owner` **olmadan** yüklenir; yoksa `migrator` tabloları okuyamaz.
- `ATLANDI` satırı varsa o işletmenin verisi **duruyor** demektir: sebep satırda yazar (başka veritabanı, korunan işletme, kilitten sonra sipariş). Giderilmeden API açılmaz. Kip yeniden çalıştırılabilir, silinmiş olanı atlar.
- Silme tarihi kayda yeniden silindiği gün olarak geçer; ilk tarih prova çıktısındadır, `deploy.md`'deki olay notuna yazılır.
- Kapanmış ama henüz silinmemiş işletme (24 saatlik ara) listede yoktur: yedekteki hâliyle döner, süreç oradan sürer.

**Şifreler:** yedekten sonra sıfırlanan şifre eski hâline döner. İşletmeye sorulur; şüpheli hesabın şifresi API açılınca hemen yeniden sıfırlanır.

**Kapsamadığı:** en yeni kaynaktan sonraki silmeler (en çok ~1 saat; işletme sahiplerine sorulur) ve müşterisi durup tek tek silinen telefon/adresler. Rutin anonimleştirme alanları değişirse (`customers.ts` `bulkDelete`) buradaki `UPDATE` de değişir.

### 7.3 Yanlış silinen işletmeyi geri getir (ADR-066 K6)

**Önce:** hesap kapanmış ama veri henüz silinmemişse (ilk 24 saat) yedek gerekmez → `deploy.md` §21.2 `vazgec`.

Silindiyse kapanış ile silme arasındaki saatlik yedekler tam veriyi taşır. Canlı veritabanı **geri alınmaz**: yedek yan veritabanına yüklenir, yalnız o işletmenin satırları geri kopyalanır. Geri koyma sürerken bütün restoranların siparişi bekler → **03:00–06:00 arası** yapılır; 3 saniyede kilit alamazsa hiçbir şey yazmadan durur. Root ve ürün sahibinin onayı gerekir.

```bash
T=<işletme kimliği>;  D=/var/lib/postgresql/geri;  S=/srv/restoran-pos/current/apps/api/scripts/ops
# 1) Silme anı → ondan ÖNCEKİ son yedek seçilir
sudo -u postgres psql -d pos_prod -At -c "SELECT closed_at, purged_at FROM tenant_closures WHERE tenant_id = '$T' AND purged_at IS NOT NULL"
# 2) §7 adım 1–4 ile o yedeği pos_prod_restore'a yükle (canlıya dokunmaz)
# 3) Dosyalara çıkar, canlıya geri koy (ikincisi tek işlem: sorun varsa hiçbir şey yazılmaz)
install -d -o postgres -g postgres -m 700 "$D"
SET="SET copy.tenant_id = '$T'; SET copy.dir = '$D'; SET copy.operator = 'ilhan'"
sudo -u postgres psql -d pos_prod_restore -v ON_ERROR_STOP=1 -c "$SET" -f - < "$S/tenant-copy-out.sql" && \
sudo -u postgres psql -d pos_prod         -v ON_ERROR_STOP=1 -c "$SET" -f - < "$S/tenant-copy-in.sql"
# 4) YALNIZ adım 3 başarılıysa (yoksa yan veritabanı yinelemek için gerekir). Üçünde de düz müşteri verisi var
rm -r "$D"; sudo -u postgres dropdb pos_prod_restore; shred -u /root/restore/*
```

Sonuç: işletme eski adı ve koduyla, **kilitli** ve yeni bir kilit dönemiyle döner; eski uyarı ve onay sayılmaz. Hemen `beklet` ile durdurulur, müşteri ödeyince normal yoldan açılır. Herkes yeniden giriş yapar.

- `duplicate key … tenants_slug`: kodu bu arada başka işletme almış. Yan veritabanında `tenants.slug` değiştirilip adım 3 yinelenir.
- Kolon uyuşmazlığı: yedek daha eski bir sürümden. Yan veritabanına eksik migration'lar uygulanır, adım 3 yinelenir.
- Yedekteki bekleyen fişler `cancelled` olur: eski fiş yazıcıdan çıkmasın.
- **Geri gelmez:** kalan denetim satırlarındaki kişi bilgisi ve diskteki indirme dosyaları.
- Silinmenin kanıtı (`tenant_closures`) durur, değiştirilemez. İşletme artık §7.2-C listesine girmez.

### 7.4 Tatbikat kaydı — silinmiş işletme (yerel)

**27 Aralık 2026, geliştirme makinesi, PostgreSQL 17, gerçek `pg_dump -Fc` / `pg_restore`, uydurma iki işletme** (33 tabloda satırı olan bir işletme silindi, öteki yaşıyor):

- **Bütün veritabanı yedekten:** yedek → silme → `silinenler` → yeni veritabanına yükleme → işletme geri geldi → `--dry-run` → `yeniden-uygula`. Sonuç: silinen işletmeden tek satır kalmadı, öteki işletme aynı, yeni listenin içeriği ilkiyle aynı (silme günü hariç). Terminal yokken onay reddedildi.
- **Yanlış silme:** yedek yan veritabanına (`--no-owner`) → çıkar → geri koy. Bütün tablolar silme öncesiyle bayt bayt aynı, öteki işletme aynı, işletme kilitli ve listede yok.
- **Bulunan:** silme sırasının tam tersi **çalışmaz**. Ayarlar satırı bir kullanıcıyı gösterir, sipariş de ayarları ister; sıra kullanıcılar → ayarlar → gerisidir, betikte böyledir.
- **Ölçülmeyen:** canlı sunucudaki `migrator` parolası ve `/root` yollarıyla uçtan uca koşum; büyük işletmede süre.

### 7.1 Parça geri yükleme — yalnız bir sütunun verisi (ADR-049 K2/S3)

Bir `breaking` daralt adımı veri taşıyan bir sütunu sildiyse ve `pos-release rollback --sema-geri` sütunu **boş** geri getirdiyse, veri **deploy'un hemen öncesinde alınan yedekten** (`pos-release deploy` migration'dan önce alır) **yalnız o sütun** için döner. Yeni siparişler kaybolmaz: canlı DB yerinde kalır, yalnız eşleşen satırların o sütunu güncellenir. Ürün sahibi kararı (S3: kabul edildi), servis saatinde yalnız onun onayıyla.

```bash
# 0) Deploy'un aldığı yedek: sunucuda /var/backups/postgres/ (yoksa §7 adım 1 ile Storage Box'tan)
umask 077; install -d -o postgres -g postgres -m 700 /var/lib/postgresql/parca   # döküm müşteri verisi taşır, /tmp'ye yazılmaz
age -d -i /path/to/age-key.txt /var/backups/postgres/pos_prod-YYYYMMDD-HHMMSS.dump.age > /var/lib/postgresql/parca/deploy.dump

# 1) Yan DB'ye YALNIZ ilgili tabloyu geri yükle (canlı DB'ye dokunmaz)
sudo -u postgres createdb pos_restore_side
sudo -u postgres pg_restore --no-owner -d pos_restore_side -t <tablo> < /var/lib/postgresql/parca/deploy.dump

# 2) Anahtar + sütunu dışa aktar
sudo -u postgres psql -d pos_restore_side -c "\copy (SELECT id, <sütun> FROM <tablo>) TO '/var/lib/postgresql/parca/col.csv' CSV"

# 3) Canlı DB'de TEK transaction'da içe al + güncelle (kilit süresi sınırlı)
sudo -u postgres psql -v ON_ERROR_STOP=1 -d pos_prod <<'SQL'
BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE TEMP TABLE restore_col (id uuid PRIMARY KEY, val text) ON COMMIT DROP;  -- tipleri tabloya göre ayarla
\copy restore_col FROM '/var/lib/postgresql/parca/col.csv' CSV
-- Yalnız hâlâ BOŞ olan satırlar: geri alma sonrasında elle ya da uygulamadan yazılmış yeni
-- değerlerin üstüne eski yedek yazılmaz (denetim N-190). Sütunun varsayılanı boş değilse
-- koşulu o değere göre yaz (ör. t.<sütun> = 0).
UPDATE <tablo> t SET <sütun> = r.val FROM restore_col r WHERE r.id = t.id AND t.<sütun> IS NULL;
-- Dolu olduğu için atlanan satır varsa işlem GERİ ALINIR ve sayı yazılır. O satırları incele;
-- atlanmaları doğruysa bu DO bloğunu çıkarıp yeniden koş.
DO $$
DECLARE n bigint;
BEGIN
  SELECT count(*) INTO n FROM <tablo> t JOIN restore_col r ON r.id = t.id
   WHERE t.<sütun> IS DISTINCT FROM r.val;
  IF n > 0 THEN RAISE EXCEPTION '% satır atlandı (yeni değer var)', n; END IF;
END $$;
COMMIT;
SQL

# 4) Temizlik — yedek ve dışa aktarım KİŞİSEL VERİ içerebilir (KVKK): sil
sudo -u postgres dropdb pos_restore_side
shred -u /var/lib/postgresql/parca/* && rmdir /var/lib/postgresql/parca
```

⚠️ RLS: `postgres` superuser RLS'i aşar — doğru tenant'ın satırları `id` ile eşleşir, `tenant_id` sütunu değişmez. Yedekten **sonra** eklenen satırların sütunu boş kalır (o veriler zaten yedekte yoktu).

**Tatbikat (2026-11-25, yerel PG 17.10, sentetik veri — müşteri verisi kullanılmadı):** 500.000 satırlık tablo · deploy yedeği `pg_dump -Fc` 1,4 sn / 2,4 MB · `DROP COLUMN` 1,4 sn · `--sema-geri` yolu (`apply-down-cli.ts`) 5,7–7,7 sn (çoğu `tsx` açılışı) · parça geri yükleme toplam **12,4 sn** (yan DB'ye tablo 0,9 sn · dışa aktarım 0,7 sn · içe al + UPDATE 9,4 sn) · sonuç: 500.000/500.000 satırın verisi geri geldi, satır sayısı değişmedi. Canlı tablolar bundan çok küçük; S3'teki "30-45 dk" tahmini insan adımları (yedeği bulmak, çözmek, onay) içindir, makine süresi saniyeler.

## 8. Restore drill (aylık — ZORUNLU)

"Test edilmemiş backup = backup değil." **Ayda bir** son dump'ı throwaway DB'ye restore edip doğrula. Satır sayılarına ek olarak (2026-12'den itibaren, ADR-054 K5.4) throwaway DB'de `deploy.md` §5.0 "3a) Yetki doğrulaması" sorgusu koşulur (`-d pos_restore_drill`) ve çıktısı beklenenle **birebir** karşılaştırılır — dökümün yetkileri taşıdığının kanıtı (döküm mig 074 canlıya inmeden alındıysa `app_tenant` satırları geniş görünür; beklenen, notlara yazılır). Sonucu aşağıya işle:

| Tarih | Dump dosyası | Restore OK? | orders satır | Notlar | Yapan |
|---|---|---|---|---|---|
| 2026-07-04 | `pos_dev` lokal `pg_dump -Fc` (144K, PG 17.10) | ✓ (`pg_restore` exit 0, 0 stderr) | 29 | **LOKAL dev drill** (Session 80): 27/27 tablo satır-sayısı kaynakla birebir; migrations head `043`; merged-forensic spot check sağlam; script `--dry-run` Git Bash/Windows exit 0. `age`+`rclone`+systemd ayakları sunucu-taraflı → deploy-zamanı (§9 manuel liste geçerli). | Claude (Session 80) |
| 2026-07-07 | `pos_prod-20260707-063159.dump.age` (258KB) | ✓ (`pg_restore` exit 0, 0 stderr) | 9 | **İLK SUNUCU DRILL'İ** (Session 85): age-decrypt → throwaway `pos_restore_drill` → satır sayıları prod ile **BİREBİR** (`customers 1469 · products 68 · orders 9 · users 2`); systemd `pg-backup.service` Result=success exit 0. Storage Box **BX11 `u628233.your-storagebox.de`** Falkenstein. | Claude (Session 85) |
| 2026-08-11 | `pos_prod-20260811-030148.dump.age` (15.3MB, off-site'tan çekildi) | ✓ (`pg_restore` exit 0, 0 stderr) | 1420 | **AYLIK DRILL (Session 111)** — throwaway `pos_restore_drill`'e restore, prod ile karşılaştırıldı: `customers 1554/1554 · products 94/94 · users 7/7` birebir; `orders 1420/1422` ve `payments 1442/1443` küçük fark (dump 03:01'de alındı, karşılaştırma saatine kadar restoranda 2 yeni sipariş/1 ödeme girmiş — beklenen, sorun değil). age private key kullanıcı tarafından geçici olarak sunucuya kondu, drill sonunda `shred` ile silindi + silinme doğrulandı. **Anahtar bu sırada Claude Code sohbet transkriptine plaintext yapıştırıldı → kullanıcıya key rotasyonu önerildi.** | Claude (Session 111) |
| 2026-12-29 | `pos_test` lokal `pg_dump -Fc` (555 KB, PG 17; sentetik veri) | ✓ (`pg_restore --exit-on-error` exit 0, döküm + yükleme 6 sn) | 50 | **YALNIZ LOKAL** (Session 176, 1 Ocak yerine öne alındı): head `098`; 52/52 tablonun satır sayısı, 72 politika, 37 force-RLS tablo, 448 kısıt ve 410 tetikleyici kaynakla birebir; `deploy.md` §5.0 3a yetki çıktısı beklenenle birebir. Müşteri verisi kullanılmadı, geçici veritabanları silindi. ⚠️ Şifreli **canlı** yedeğin açılması (`age` anahtarı kasada) bu satırla denenmiş sayılmaz: bu tabloda son canlı tatbikat 11 Ağustos | Claude |
| 2027-01-02 | `pos_prod-20270102-090028.dump.age` (7,4 MB, off-site'tan çekildi) | ✓ (`pg_restore --exit-on-error` exit 0, 2 sn) | 5365 | **AYLIK CANLI TATBİKAT** — geçici `pos_restore_drill`, `--no-owner` verilmeden; 52/52 tablonun satır sayısı canlıyla karşılaştırıldı: 51'i birebir, yalnız `refresh_tokens` 1702/1704 (yedekten sonraki oturumlar). Head `100`; 72 politika, 37 force-RLS tablo, 337 kısıt, 410 tetikleyici birebir; `deploy.md` §5.0 3a çıktısı beklenenle birebir; roller dosyası da açıldı. `age` anahtarını ürün sahibi gizli girişle yalnız belleğe (`/run`, tmpfs) koydu, sohbete düşmedi; anahtar, klasör ve geçici DB silindi, doğrulandı. ⚠️ İkinci dış kopya (§4.2, IONOS) kurulu değil: `backup.env`'de `OFFSITE2_REMOTE` yok | Claude + ürün sahibi |

## 9. DoD checklist

**Otomatik (CI/lokal):**
- [x] `shellcheck apps/api/scripts/backup/pg-backup.sh` temiz
- [x] `pg-backup.sh --dry-run` exit 0 (pg_dump/age/rclone kurulu olmasa da)
- [x] `pg-backup.sh --help` çıktı verir
- [x] `set -euo pipefail` + ERR trap mevcut

**Manuel (sunucu) — ✅ TAMAMLANDI (Session 85, Claude OPS + kullanıcı kasa):**
- [x] Script sunucuda `sudo -u postgres` ile çalıştı → lokal `.age` oluştu (258KB; PGHOST boş = Unix socket/peer auth ✓, TCP scram YOK)
- [x] `rclone copy` → Storage Box'ta `.age` göründü (258374 bayt birebir; `storagebox:restoran-pos-backups`)
- [x] İlk **restore drill** throwaway `pos_restore_drill` → satır sayıları prod ile eşleşti (§8; RESTORE_EXIT=0)
- [x] Retention: lokal `find -mtime` + off-site `rclone delete --min-age 180d` çalıştı (systemd run: "lokal/off-site retention uygulandı")
- [x] `systemctl list-timers` → `pg-backup.timer` aktif (gecelik ~03:00 UTC, Persistent + RandomizedDelaySec)
- [x] `age` private key kasaya + offline alındı, **sunucudan kaldırıldı** (kullanıcı vault + `rm /root/age-key.txt`)

## Kapsam dışı (v5.1+)

WAL archiving + PITR · restore UI / one-click · çoklu off-site hedef · multi-tenant per-tenant dump. (ADR-023 kapsam kilidi.)

> **ADR-040 güncellemesi (S122):** "backup başarı/başarısızlık alerting" ADR-023'te v5.1'e ertelenmişti; ADR-040 (OPS-5) minimal **dead-man's-switch**'i (healthchecks.io, §3.1) MVP'ye aldı. Zengin çok-kanallı alerting (Telegram/Slack, eskalasyon) hâlâ v5.1+.
