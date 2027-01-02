# Deploy Runbook — Restoran POS v5 (Prod)

> Kaynak kararlar: **ADR-031** (K1 topoloji · K2 domain/SSL · K3 deploy modeli) + ADR-001 §7 (migrator kontratları) + ADR-023 (yedekleme — ayrı runbook: `backup-strategy.md`).
> İlk kurulum **Session 81'de (2026-07-04)** uygulandı ve doğrulandı; bu doküman as-built kayıttır.
> Deploy modeli: **manuel** (ADR-031 K3). CI/CD otomasyonu pilot stabilize olunca ayrı iş (v5.1).

## 1. Mimari özet

- **Tek sunucu** (ADR-031 K1): Hetzner Cloud **CX23** (2 vCPU / 4 GB / 40 GB), Falkenstein/Almanya (KVKK), ~$7/ay. API + PostgreSQL 17 + Nginx aynı box; PM2 **tek instance** (cluster YOK — ADR-010 §5).
- **Domain** (K2): `restoranpos.org` (Namecheap; A kayıtları `@` + `www` → sunucu IP). **Path-based routing** — ayrı `api.` subdomain YOK:
  - `/` → web statik (`/srv/restoran-pos/current/apps/web/dist`, SPA fallback; `/assets/` → `/srv/restoran-pos/shared/web-assets/` havuzu — §11.4)
  - `/api/` → `127.0.0.1:3001/` (**prefix STRIP** — API route'ları root-mount, health = `/health`)
  - `/socket.io/` → `127.0.0.1:3001/socket.io/` (WebSocket upgrade başlıkları zorunlu)
- **SSL:** Let's Encrypt (certbot --nginx), otomatik yenileme timer'ı aktif, HTTP→HTTPS redirect.
- **Web build'e env GEREKMEZ:** `VITE_API_BASE_URL` default `/api`, `VITE_SOCKET_URL` default `''` (same-origin) — `apps/web/src/lib/env.ts`.

## 2. Prod envanteri (as-built)

| Öğe | Değer |
|---|---|
| Sunucu | `restoran-pos-prod` · IP `167.233.78.127` · Ubuntu 24.04 LTS · Hetzner projesi `restoran-pos` |
| SSH — okuma/teşhis | `ssh -i ~/.ssh/restoran_pos_ops ops@167.233.78.127` (§18; root değil, sırları ve müşteri bilgisini göremez) |
| SSH — kırık cam | `ssh -i ~/.ssh/restoran_pos_ed25519 root@167.233.78.127` (yalnız yayın/bakım, her seferinde onayla — §18.4) |
| Kod | `/srv/restoran-pos/releases/<UTC>-<sha7>` + `current` işaretçisi (ADR-047, §11) ← `pos-release build` ile `/opt/git/restoran-pos.git`'ten (bare; lokal `prod` remote'u buraya push'lar). Eski çalışma kopyası `/opt/restoran-pos` 2026-11-24 cutover'ından sonra **30 gün dokunulmaz** (geri alma yolu), sonra arşivlenir |
| API süreci | PM2 `pos-api` → `/srv/restoran-pos/bin/run-api.sh` (env source + `POS_RELEASE_ID` + `cd current/apps/api` + `tsx src/index.ts`; API'de dist build YOK, `build`=typecheck) |
| Kalıcılık | `pm2-root.service` enabled + `pm2 save` → reboot sonrası otomatik ayağa kalkar |
| Nginx site | `/etc/nginx/sites-available/restoranpos` (certbot SSL bloklarını buraya enjekte etti) |
| DB | `pos_prod` @ localhost:5432 (PG **yalnız localhost dinler**, internete kapalı) |
| Secrets | `/root/pos-secrets.env` (üretim değerleri, 600) + `/etc/restoran-pos/api.env` (API runtime env, 600) |
| Güvenlik | UFW: yalnız 22/80/443 · fail2ban aktif · unattended-upgrades kurulu |
| Node/pnpm | Node 22 (NodeSource) + corepack pnpm (sürüm root `package.json` `packageManager`'dan) |

## 3. Ortam değişkenleri (`/etc/restoran-pos/api.env`)

| Değişken | Not |
|---|---|
| `NODE_ENV=production` | Secure cookie şartı |
| `PORT=3001` | Nginx proxy hedefi |
| `DATABASE_URL` | `postgresql://app_tenant:<PG_APP_PASSWORD>@127.0.0.1:5432/pos_prod` — API **app_tenant** ile bağlanır |
| `JWT_ACCESS_SECRET` / `JWT_AGENT_SECRET` | `openssl rand -hex 48` |
| `BRIDGE_TOKEN` | Caller Bridge eşleşmesi (`openssl rand -hex 32`) |
| `WEB_ORIGIN=https://restoranpos.org` | CORS + Socket.IO origin |
| `TENANT_ID` | **Bootstrap sonrası** eklenir — bootstrap'in ürettiği gerçek tenant UUID ile EŞLEŞMELİ (ADR-031 K4). **ADR-042'den beri anlamı: varsayılan (legacy) tenant** — işletme kodu göndermeyen istemciler ve öneksiz refresh token'lar buraya düşer. Env adı bilerek değişmedi |
| `E2E_BYPASS_LOGIN_LIMIT` | Prod'da **ASLA set edilmez** (`/auth/*` üç kovasının tamamını bypass eder; ADR-002 Amd8'den beri kodda `NODE_ENV=production` guard'ı var ve bu değişkeni yok sayar — bu satır defense-in-depth) |
| `E2E_BYPASS_BRIDGE_LIMIT` | Prod'da **ASLA set edilmez** (GUV-3 — bridge /incoming rate-limit bypass; kodda `NODE_ENV=production` guard'ı zaten yok sayar, bu satır defense-in-depth) |
| `E2E_BYPASS_CUSTOMER_HISTORY_LIMIT` | Prod'da **ASLA set edilmez** (customer-history/rehber rate-limit bypass; kodda `NODE_ENV=production` guard'lı, defense-in-depth) |
| `SENTRY_DSN` | Hata izleme (§3.2 A). Sır sayılmaz, yalnız kötüye kullanımda değişir (§12) |
| `CRON_DATABASE_URL` | `postgresql://cron_purger:<PG_CRON_PURGER_PASSWORD>@…/pos_prod` — retention cron'unun BYPASSRLS bağlantısı (§6.1.1). Açılışta doğrulanır; bozuksa **API açılmaz** |
| `PRINT_AGENT_EXPECTED_VERSION` | Yazıcı kartındaki "Güncelleme bekliyor" rozetinin referansı (§10.4); sır değil |
| `SUPPORT_EMAIL` / `SUPPORT_PHONE` | Kilitli şeritteki iletişim satırı (ADR-053 PR-5) · `SUPPORT_EMAIL` ayrıca e-postaların **yanıt adresi** (Reply-To, ADR-056 K5.1) — yoksa e-posta açılmaz. Değerler depoya yazılmaz |
| `TENANT_EXPORT_DIR=/var/lib/restoran-pos/exports` | "Verilerimi indir" dosyalarının klasörü (ADR-066 K3.8). **Canlıda 27 Ara 2026'dan beri yazılı.** Yoksa özellik **kapalıdır** (uçlar 404 `EXPORT_NOT_AVAILABLE`). Klasörü API kendisi 0700 açar; var olan klasör 0700 değilse, göreli yolsa ya da sürüm klasörünün içindeyse özellik kapalı kalır ve alarm düşer, API yine açılır. İçinde 24 saatlik müşteri listesi vardır: yedeğe ve Nginx köküne **alınmaz**. ⚠️ **Ayar kaldırılırsa temizlik de durur**, kalan dosyalar elle silinir. Güvenlik ağı: `/etc/tmpfiles.d/restoran-pos-exports.conf` içinde `e /var/lib/restoran-pos/exports 0700 root root m:1d` (sunucunun günlük temizliği bir günden eski dosyayı siler, API çalışmasa da). Diskte 2 GB'tan az boş yer varsa dosya hazırlanmaz, alarm düşer |
| `TENANT_DATA_RETENTION_DAYS` | Kilitli işletmenin verisi kaç gün saklanır (ADR-066 K1.2): 30–3650 arası tam sayı. **Yoksa silme süreci kapalıdır**: uyarı e-postası gitmez, şeritte tarih görünmez. Bozuk değerde ve `TENANT_EXPORT_DIR` yokken de kapalı kalır, açılışta alarm düşer. 🔴 Avukatın cevabı gelmeden canlıya **yazılmaz** (ADR-066 PR-8) |
| `EMAIL_PROVIDER` | `brevo` · `disabled` (varsayılan: satır yok = kapalı). `fake` üretimde **yok sayılır**, `ses` uygulanmadı. Bir ayar eksik/bozuksa API **düşmez**, e-posta kapalı kalır ve `out.log`'a `[email] …` satırı + Sentry yazar (§14.1) |
| `EMAIL_PROVIDER_API_KEY` | **Sır** (§12.2) — Brevo panelinden; ekrana/sohbete/depoya asla |
| `EMAIL_FROM_ADDRESS=bildirim@posta.restoranpos.org` | Gönderen adres (ADR-056 S2); alan adı Brevo'da doğrulanmış olmalı (§14.2) |
| `EMAIL_FROM_NAME` | İsteğe bağlı; yoksa `Restoran POS` |
| `SIGNUP_HMAC_PEPPER` | **Sır** (§12.2) — `openssl rand -hex 32`, en az 32 karakter, baş/son boşluk **yok**. Teslim defterindeki alıcı özetinin anahtarı; ADR-055 kayıt akışı da aynı değeri kullanır. Yoksa e-posta açılmaz |
| `SIGNUP_ENABLED` | Kayıt uçlarını açar (ADR-055). **§14.4 duman testi geçmeden `1` yapılmaz**; e-posta kapalıyken `1` olsa da kayıt 404 kalır. Yalnız tam `1` açar; yoksa/başka değer → kapalı, `app_signup` havuzu **hiç açılmaz**. Açıkken bile `POST /signup*` şu durumlarda 404'tür: `SIGNUP_DATABASE_URL` yok · pepper kullanılamaz · e-posta kapalı **ya da sağlayıcı anahtarı reddetti** (`provider_auth` → devre kesici, ADR-055 Amd 2-1; anahtar düzeltilip `pm2 restart pos-api --update-env` ile kalkar) · hukuki metin kütüğü güncel değil (§15). **Bugün kapalı kalır** — aç/kapa reçetesi **§16.3** (PR-7 tatbikatından sonra, [USER]) |
| `SIGNUP_MODE` | `invite` (varsayılan; davet kodu zorunlu) \| `open` (herkese açık — PoW PR-3 gelmeden kullanılmaz). Bilinmeyen değer → `invite` + alarm |
| `SIGNUP_DATABASE_URL` | **Sır** — `app_signup` rolünün bağlantı dizesi (ADR-055 K3.1; yalnız iki kayıt fonksiyonunu çağırabilir, tablo yetkisi yok). Yalnız `SIGNUP_ENABLED=1` iken okunur; açılışta env'den silinir. Rol süper kullanıcı/BYPASSRLS ise API **çıkar** (M7). Rol `NOLOGIN` doğar: LOGIN + parola + bu satır **§16.1** (bir kez; ön koşul: gecelik kayıt temizliği canlıda koştu — güvenlik koşulu S3-3). Parola `pos-secrets.env`'de `PG_APP_SIGNUP_PASSWORD` (§12.2) |
| `PLATFORM_ENABLED` | Platform yönetim ekranını açar (ADR-065, §20.4). Yalnız tam `1`; yoksa uçlar 404, `app_platform` havuzu açılmaz. Ayar ya da rol hatası ekranı kapatır, API'yi **durdurmaz** |
| `PLATFORM_ORIGIN` | `https://yonetim.restoranpos.org`; `Host` ve `Origin` denetimi ile kurulum bağlantısı bundan çıkar |
| `PLATFORM_DATABASE_URL` · `PLATFORM_TOTP_KEY` | **Sır** — §20.2 yazar. İkincisi 32 bayt, base64; değişirse bütün yönetim hesapları `reset` ister |

Sırların tamamı, rotasyon sıklığı ve reçeteleri: **§12**.

Migration için ayrıca: `MIGRATOR_DATABASE_URL` = `postgresql://migrator:<PG_MIGRATOR_PASSWORD>@127.0.0.1:5432/pos_prod` (kalıcı env'e yazılmaz; deploy anında `/root/pos-secrets.env`'den türetilir).

⚠️ **Secrets dosyası tuzağı:** dosya üretimi `if [ ! -f ]` guard'lıysa eski/yarım dosya korunur → değişkenler boş gider. Kullanmadan önce doğrula:
`awk -F= '{print NR": "$1" len="length($2)}' /root/pos-secrets.env` (**7 satır**, len>0 olmalı — 2026-11-25 sunucudan okundu: `JWT_ACCESS_SECRET` · `JWT_AGENT_SECRET` · `BRIDGE_TOKEN` · `PG_MIGRATOR_PASSWORD` · `PG_APP_PASSWORD` · `PRINT_AGENT_API_KEY` · `PG_CRON_PURGER_PASSWORD`). **ADR-056 §14.3 ilk açılışından sonra 9 satır:** + `SIGNUP_HMAC_PEPPER` · `EMAIL_PROVIDER_API_KEY`. **ADR-055 §16.1'den sonra 10 satır:** + `PG_APP_SIGNUP_PASSWORD`.

ℹ️ API bu dosyayı **okumaz** — çalışan değerler `api.env`'dedir (`run-api.sh` → `set -a; source`). `pos-secrets.env` üretim değerlerinin kaydı ve migrator şifresinin kaynağıdır; bir sır değişince **ikisi birlikte** güncellenir (§12).

## 3.2 Observability + yedek-alarm aktivasyonu (ADR-040 — OPS-4/5)

> Kod S122'de indi ama **DSN/URL yoksa no-op** (güvenli). Aktive etmek için aşağıdaki 3 secret girilir. Değerler [USER] tarafından oluşturulur (hesap açma + secret Claude tarafından yapılamaz).

**A) Sentry Cloud — EU region (OPS-4).**
1. [sentry.io](https://sentry.io) → kayıt ol. **⚠️ Data region = Europe (Frankfurt)** — org oluşturulurken seçilir, **sonradan değiştirilemez** (KVKK).
2. İki proje aç: platform **Node.js** (→ `SENTRY_DSN`, api) + platform **React** (→ `VITE_SENTRY_DSN`, web). DSN'ler `https://…@o…ingest.de.sentry.io/…` biçiminde (`.de.` = EU; kod EU değilse uyarır).
3. **api (runtime):** `/etc/restoran-pos/api.env`'e ekle → restart:
   ```bash
   echo 'SENTRY_DSN=https://<api-dsn>@o<org>.ingest.de.sentry.io/<proj>' >> /etc/restoran-pos/api.env
   pm2 restart pos-api --update-env    # log: "[sentry] hata izleme etkin (EU region)"
   ```
4. **web (build-time — bundle'a gömülür, PUBLIC):** `apps/web/.env.production` (gitignore, sunucu-lokal) oluştur → web'i yeniden derle:
   ```bash
   echo 'VITE_SENTRY_DSN=https://<web-dsn>@o<org>.ingest.de.sentry.io/<proj>' > /opt/restoran-pos/apps/web/.env.production
   cd /opt/restoran-pos && pnpm --filter @restoran-pos/web build
   ```
   (Vite prod modda `.env.production`'ı otomatik yükler; sonraki her deploy build'i de otomatik alır.)
5. **Uptime probe (harici):** healthchecks.io/UptimeRobot'ta `https://restoranpos.org/api/health` için 1-2 dk aralıklı HTTP check → box tümüyle düşse bile alarm.
   > 🔴 **2026-11-26 ölçümü: bu adım HİÇ YAPILMAMIŞ.** Nginx erişim kayıtlarında (iki haftalık) `/api/health`'i yoklayan tek bir izleme servisi yok — gelen istekler tarayıcı ve elle `curl`. Bugün kutu ya da IP düşerse ilk sinyal **yedek dead-man'i** (saatlik ping gelmeyince, grace sonrası ≈ 2-3 sa). ADR-051 K3-3 / PR-4.
   >
   > **[USER] kurulum — UptimeRobot (ücretsiz plan; resmî şartlarına göre ticari kullanım serbest — hesap açarken teyit et):**
   > 1. Hesap + 2FA; telefona **UptimeRobot uygulaması** (bildirim için).
   > 2. Monitör 1 — **Keyword**, URL `https://restoranpos.org/api/health`, anahtar kelime `"ok"` *var olmalı*, aralık 5 dk. (Yalnız HTTP 200 değil kelime: Nginx ayakta API düşükken 502 verir; ama 200 + yanlış içerik de yakalansın.)
   > 3. Monitör 2 — **HTTP(s)**, URL `https://restoranpos.org/`, 5 dk (web paketi / Nginx).
   > 4. Uyarı kanalları: uygulama bildirimi + e-posta; "2 ardışık hatada" uyar (tek seferlik ağ titremesi alarm yapmasın).
   > 5. Bakım penceresi 03:00–06:00 TR'de güncelleme saniyelerinde düşüş görülebilir (ADR-050 K1) — 2 ardışık kuralı bunu zaten süzer.
   >
   > **Kabul kanıtı:** (1) Nginx erişim kaydında 5 dk'da bir `UptimeRobot` kullanıcı-ajanı · (2) **tatbikat:** gece penceresinde `pm2 stop pos-api` ~11 dk → telefona bildirim gelir → `pm2 start pos-api` → "up" bildirimi. Kişisel veri içermez (yalnız genel URL yoklanır) → KVKK alt işleyen değil.

**B) Yedek dead-man's-switch — healthchecks.io (OPS-5).**
1. [healthchecks.io](https://healthchecks.io) ücretsiz hesap → yeni Check: **Period = 1 hour**, **Grace = 1 hour** (yedek saatlik; `backup-strategy.md` §3). Bildirim kanalını (e-posta) doğrula.
2. Check ping URL'ini (`https://hc-ping.com/<uuid>`) `/etc/restoran-pos/backup.env`'e ekle:
   ```bash
   echo 'HEALTHCHECK_URL=https://hc-ping.com/<uuid>' >> /etc/restoran-pos/backup.env
   sudo systemctl start pg-backup.service    # test: healthchecks.io'da check "up" olmalı
   ```
   Beklenen pencerede ping gelmezse (timer bozuk / box down / dump fail) healthchecks.io **kendisi** alarm üretir. Ayrıntı: `backup-strategy.md §3.1`.

> ⚠️ Bu üç env de secret'tır — repoya commit edilmez; `E2E_BYPASS_*` env'leri prod'da ASLA set edilmez (§3 tablosu).

## 4. Normal deploy prosedürü

> ⛔ **Cutover yapıldı (2026-11-24, ADR-047):** bu bölümdeki sunucu akışı (`cd /opt/restoran-pos && git pull … pm2 restart`) **ARTIK KULLANILMAZ** — canlı kod `/opt`'ta değil. Deploy: `pos-release deploy` (§11.2) · geri alma: `pos-release rollback` (§11.3). Lokal `git push prod main` adımı, aşağıdaki **doğrulama** (token'sız 401 zinciri, ajan `last_seen_at`) ve **502 notu** hâlâ geçerlidir.

> ⚠️ **Deploy kaynağı = lokal bare repo, GitHub DEĞİL (OPS-11).** Sunucudaki `/opt/restoran-pos` çalışma kopyasının `origin` remote'u `/opt/git/restoran-pos.git` (lokal bare repo, §2 satırı) — **GitHub değil.** Akış iki adımlıdır ve **GitHub'a PR merge etmek TEK BAŞINA prod'a inmez:** (1) lokalden `git push prod main` bare repo'yu günceller, (2) sunucuda `git pull origin main` o bare repo'dan çeker. `git push prod` adımı atlanırsa GitHub güncel olsa bile sunucu eski commit'te kalır (S119'da yaşandı). Canlı olayda sunucudaki `origin`'in GitHub'ı gösterdiğini **varsayma** — doğrula: `git -C /opt/restoran-pos remote get-url origin` → `/opt/git/restoran-pos.git` dönmeli.

**Lokal makinede (D:\restoran-pos-v5):**
```bash
# remote bir kez tanımlanır: git remote add prod ssh://root@167.233.78.127/opt/git/restoran-pos.git
GIT_SSH_COMMAND="ssh -i ~/.ssh/restoran_pos_ed25519" git push prod main
```

**Sunucuda:**
```bash
cd /opt/restoran-pos
git pull origin main   # origin = /opt/git/restoran-pos.git (lokal bare), GitHub DEĞİL — bkz. §4 üstü uyarı
pnpm install --frozen-lockfile \
  --filter "@restoran-pos/api..." --filter "@restoran-pos/db..." --filter "@restoran-pos/web..."

# ŞART — atlanırsa API ERR_MODULE_NOT_FOUND ile çöker (tek dist-main workspace paketi):
pnpm --filter @restoran-pos/shared-types build

# Yalnız migration içeren deploy'da:
#  1) ÖNCE YEDEK — pg-backup.sh env'ini /etc/restoran-pos/backup.env'den alır; doğrudan
#     `sudo -u postgres <script>` çağrısı env'i kaybeder → systemd birimiyle çağır (S85 drill + S96 deploy doğruladı):
#       sudo systemctl start pg-backup.service && systemctl show pg-backup.service -p Result   # Result=success
#     (yeni .age dump lokal + off-site görünmeli; restore prosedürü backup-strategy.md §7).
#  2) CANLI-VERİ İNDEX migration'ları restoran KAPALIYKEN (off-hours) koşulur — ADR-031 K12 Amendment
#     2026-07-13: düz CREATE INDEX kısa AccessExclusiveLock alır; db-migration-guard MANUEL gate her index
#     PR'ında hedef tablo satır-sayısı + off-hours penceresini kayda geçirir (047 deploy'unda kaydedildi:
#     orders=24, order_items=67 — 500K eşiğinin çok altında, lock saniye-altı).
source /root/pos-secrets.env
DATABASE_URL="postgresql://migrator:${PG_MIGRATOR_PASSWORD}@127.0.0.1:5432/pos_prod" \
  ./packages/db/node_modules/.bin/node-pg-migrate -m packages/db/migrations up

# Yalnız web değiştiyse:
pnpm --filter @restoran-pos/web build

pm2 restart pos-api --time
```

**Doğrulama (her deploy sonrası):**
```bash
curl -s https://restoranpos.org/api/health          # {"status":"ok",...}
curl -s -o /dev/null -w "%{http_code}\n" https://restoranpos.org/   # 200
curl -s "https://restoranpos.org/socket.io/?EIO=4&transport=polling" | head -c 40  # 0{"sid":...
pm2 ls                                              # pos-api online, restart sayısı beklenen
```

⚠️ **`/api/health` TEK BAŞINA yetmez — değişiklik neye dokunduysa smoke onu sınamalı.** `health` route zincirinin tamamından geçmez; ona bakıp "deploy iyi" demek, middleware/mount katmanına dokunan bir değişiklikte kördür (S148 `#774` deneyimi). Zinciri kanıtlayan ucuz smoke: **token'sız gerçek route'lara** istek at, **401** gelmeli — 500 gelirse zincir kırık:

```bash
for r in orders tables printers audit-logs products/x/attribute-groups; do
  printf "  /%-30s " "$r"; curl -s -o /dev/null -w "%{http_code}\n" "https://restoranpos.org/api/$r"
done
# Beklenen: hepsi 401 (/kds kök GET'i olmadığı için 404). HİÇBİRİ 500 OLMAMALI.
# `/products/x/attribute-groups` bilerek listede: parametreli mount'un vakası.
```

Agent-JWT yolu (`/print/v1`) kullanıcı-JWT'den ayrı auth zinciridir; onu **`last_seen_at` tazeliğiyle** doğrula — kolon yalnız BAŞARILI kimlik doğrulamasında yazılır, yani tazeyse zincir çalışıyor:

```bash
sudo -u postgres psql -d pos_prod -At -c \
  "SELECT device_fingerprint, round(extract(epoch from (now()-last_seen_at))) AS sn_once
     FROM agents WHERE revoked_at IS NULL ORDER BY last_seen_at DESC;"
# Üç ajan (grill / kasa / win32) saniyeler içinde görünmeli.
```

**M6 açılış kontrolü (ADR-054 K4, PR-2 #854'ten beri):** API her açılışta (yalnız `NODE_ENV=production`) iki havuzun (`app` → `app_tenant`, `cron` → `cron_purger`) yetkilerini CI'daki katalog bekçisinin **aynı** fonksiyonuyla (`packages/db/src/catalog-guard.ts` `checkCatalog`) ölçer. **Süreci durdurmaz**, yalnız log + Sentry. Restart'tan sonra:

```bash
grep -h 'M6' /root/.pm2/logs/pos-api-out*.log | tail -3      # out.log — error.log'da DEĞİL (§9.1)
```
- `[api] M6 OK: katalog bekçisi temiz …` → beklenen; `checked` alanında iki havuz da görünmeli (`app`/`app_tenant`, `cron`/`cron_purger`).
- `[api] M6 FAIL: katalog bekçisi ihlali (<kurallar>) …` (`level:50` + Sentry) → servis çalışmaya devam eder, **acil değil ama aynı gün bakılır**: satırın `violations` listesini oku (her biri `pool`, `rule`, `object`, varsa `role` ve Türkçe `message` taşır), ADR-054 K2.3'teki kurallarla karşılaştır. Tipik sebepler: biri elle GRANT verdi · yedekten dönüş yetkileri kaybetti ya da `074` öncesi yedekten dönülüp henüz deploy edilmedi (§5.0 3a) · yeni bir RLS'siz tablo/fonksiyon beyaz listeye eklenmeden geldi (§6). Düzeltme ileri migration ya da §5.0 3a'daki `migrator` reçetesidir; `rule` = `restricted-role-missing` ise uygulama rolünün adı değişmiştir (`api.env` bağlantı kullanıcısı).
- `[api] M6: katalog okunamadı …` (`level:40`) → o havuz bu açılışta doğrulanamadı; bir sonraki restart'ta tekrar bak, sürerse `err` alanını oku.
- Hiç M6 satırı yoksa: canlı sürüm PR-2 (#854) öncesidir ya da `NODE_ENV` production değildir.

**Mig `074`'ün geri alınması (ADR-054 K6):** `074` `additive`'dir → down dosyası **yok** ve `pos-release rollback` onu aşar (eski sürümlerin hiçbiri bu yetkiyi kullanmıyor). Yeniden GRANT eden bir down dosyası **asla yazılmaz**. **Acil yeniden-GRANT — beklenmiyor;** tetik yalnız `out.log`'ta `tenants`/`pgmigrations` kaynaklı `42501` (*permission denied*) hatası, kök neden bulunana dek:
```bash
grep -h '42501' /root/.pm2/logs/pos-api-out*.log | grep -E 'tenants|pgmigrations' | tail -5
sudo -u postgres psql -d pos_prod -v ON_ERROR_STOP=1 <<'SQL'
BEGIN;
SET LOCAL ROLE migrator;
GRANT INSERT, UPDATE, DELETE ON public.tenants TO app_tenant;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.pgmigrations TO app_tenant;
COMMIT;
SQL
```
Bu `074` öncesi durumun birebir aynısıdır (`arwd`). **Bedeli bilinçli:** M6 bir sonraki açılışta FAIL verir, CI bekçisi bu durumu kırmızı sayar ve **ADR-053 K2 bağımlılığı yeniden açılır → kök neden ileri migration'la kapanana dek yeni deneme (`trial`) müşterisi açılmaz.** Kayıt ADR-054'e yazılır.

ℹ️ **Restart anında nginx'te 502 görmek NORMALDİR, olay değil.** `pos-api` yeniden başlarken uzun-poll yapan yazıcı ajanları (`/print/v1/jobs/next?wait=25`) ve socket.io istemcileri bağlantıyı kaybeder. Ölçüm (2026-11-05 deploy'u): restart saniyesinde **7× 502**, hemen ardından `jobs/next` üzerinde **27× 204** — ajanlar kendiliğinden toparladı, müdahale gerekmedi. Kontrol ölçütü 502'nin **varlığı değil**, restart saniyesiyle **sınırlı kalması**; sonraki dakikalarda da sürüyorsa gerçek sorun vardır.

**Resmî hedef (ADR-050 K1, ürün sahibi kabulü S2):** güncelleme kesintisi **≤ 10 sn**, yalnız **bakım penceresinde (03:00–06:00 TR, S1)**, **onaylanmış sipariş/ödeme kaybı ve çift kayıt 0**. Sıfır kesinti hedef değildir (ikinci süreç gerektirir — `OPS-1`/`MIM-3`). Yarıda kalan isteğin bozulmaması düzgün kapanışla sağlanır (§11.9); `kill_timeout 8000` tanımlanana dek PM2 drenajı 1,6 sn'de keser.

Migration'lı deploy notları: forward-only (ADR-003 — down yok); `pgmigrations`'tan DELETE migrator'a kapalı; **enum migration'larında incremental senaryo lokalde test edilmiş olmalı** (fresh CI yeşili yanıltıcı — bkz. Migration 042 dersi); **canlı-veri index migration'ları off-hours (restoran kapalı) + db-migration-guard MANUEL onayıyla koşulur — ADR-031 K12 Amendment 2026-07-13**. (K12'nin CI-regex CONCURRENTLY gate'i, node-pg-migrate `.sql`'de CONCURRENTLY imkânsız olduğundan — singleTransaction default — TS-migration altyapısı inene dek ERTELENDİ; düz `CREATE INDEX IF NOT EXISTS` + saniye-altı lock geçerli mekanizmadır. Emsal: Migration 041/042/047.)

## 5. Yeni sunucu — felakette yedekten geri dönüş (güncel reçete) + ilk kurulum kaydı

### 5.0 Felakette yeni sunucuya geri dönüş (ADR-051 K2 — 2026-11-26)

> **Ne zaman:** sunucu kalıcı olarak kayboldu ya da kullanılamaz (disk/kutu arızası, silinme). Sunucu ayakta ama veri bozuksa bu değil → `backup-strategy.md` §7. Hesap/IP askısı (5 Kas tipi) bu değil → önce ödemeyi çöz.
> **Hedef (ADR-051 S1/S2):** ≤ **2 saat** içinde restoran tekrar sipariş alır · kayıp en fazla son saatlik yedekten sonraki siparişler. O sürede kâğıtla çalışılır (ADR-031 K10).
> ⚠️ Bu reçete **henüz uçtan uca koşulmadı** (ADR-051 PR-1 tatbikatı ölçer). Adım süreleri tatbikattan sonra aşağıdaki tabloya yazılır.

**0) Malzemeler — elinde olmadan başlama** (hiçbiri eski sunucuda değil):

| Malzeme | Nerede | Not |
|---|---|---|
| Hetzner + Namecheap hesap erişimi (2FA) | ürün sahibi | sunucu açma, DNS değiştirme |
| `age` **özel** anahtarı | kasa + çevrimdışı kopya (`backup-strategy.md` §5) | yoksa yedekler **açılamaz** |
| Storage Box erişimi | Hetzner paneli (Storage Box) | 🔴 eski sunucunun iki anahtarı (`/var/lib/postgresql/.ssh/storagebox` yedek işi + `/root/.ssh/storagebox`) onunla gitti → yeni sunucuda yeni anahtar(lar) üretip **panelden** Storage Box'a ekle (`backup-strategy.md` §5.2) |
| Kod | GitHub + dizüstündeki depo | yeni sunucuya dizüstünden `git push` |
| SSH anahtarı | dizüstü `~/.ssh/restoran_pos_ed25519` | |
| Sentry DSN'leri, healthchecks.io ping URL'i | ilgili panoların ayarları | §3.2 · yoksa sonra eklenir (no-op) |
| Dükkân PC'sine uzaktan erişim (RustDesk) | | yalnız Caller ID (`BRIDGE_TOKEN`) için |

**1) Sunucu + taban** — Hetzner Console → proje `restoran-pos` → **CX23**, Ubuntu 24.04, Almanya, SSH anahtarıyla. Sonra sunucuda:

```bash
apt update && apt -y upgrade && reboot          # çekirdek; tekrar bağlan
apt -y install ufw curl git fail2ban unattended-upgrades age rclone jq
ufw allow OpenSSH && ufw allow 80/tcp && ufw allow 443/tcp && ufw --force enable
timedatectl set-timezone Etc/UTC                # prod UTC'dir (log/zamanlayıcılar buna göre)
# gece paket güncellemesi penceresi 04:00-04:30 TR (§9.2) — servis saatinde Postgres'i yeniden başlatmasın
mkdir -p /etc/systemd/system/apt-daily-upgrade.timer.d && cat > /etc/systemd/system/apt-daily-upgrade.timer.d/override.conf <<'EOF'
[Timer]
OnCalendar=
OnCalendar=*-*-* 1:00
RandomizedDelaySec=30m
EOF
systemctl daemon-reload
```

**2) Yığın (stack)** — sürümler prod ile aynı (2026-11-26 okundu: Node 22.23, PostgreSQL 17.10, nginx 1.24, PM2 7.0, certbot 2.9):

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | bash - && apt -y install nodejs && corepack enable
apt -y install postgresql-common && /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y && apt -y install postgresql-17
apt -y install nginx certbot python3-certbot-nginx
npm i -g pm2 && pm2 install pm2-logrotate
pm2 set pm2-logrotate:max_size 10M && pm2 set pm2-logrotate:retain 90 && pm2 set pm2-logrotate:compress true && pm2 set pm2-logrotate:rotateInterval '0 0 * * *'
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
```
PostgreSQL varsayılanları yeterli (prod'da elle değiştirilmiş ayar yok; `pg_hba` paket varsayılanı: yerel `peer`, 127.0.0.1 `scram-sha-256`).

**3) Yedeği çek + roller + veritabanı** — ayrıntı ve doğrulama sorgusu `backup-strategy.md` §7 "Roller" notu:

```bash
# Storage Box anahtarı (0. adımdaki tabloya bak) → rclone remote 'storagebox' (backup-strategy.md §4.1)
install -d -m 700 /root/restore   # çözülmüş döküm müşteri verisi taşır; klasörü yalnız root görür (umask DEĞİŞTİRME: 5. adımın klasörleri 700 olurdu)
rclone lsf storagebox:restoran-pos-backups --include 'pos_prod-*' | sort | tail -4   # en yeni ÇİFT: .dump.age + .globals.sql.age, aynı zaman damgası
rclone copy storagebox:restoran-pos-backups/pos_prod-<TS>.dump.age /root/restore/
rclone copy storagebox:restoran-pos-backups/pos_prod-<TS>.globals.sql.age /root/restore/
# age özel anahtarı dosya olarak taşınır (RustDesk/scp), yapıştırılmaz; iş bitince shred
age -d -i /root/age-key.txt /root/restore/pos_prod-<TS>.globals.sql.age | sudo -u postgres psql -v ON_ERROR_STOP=0 -q
#   → backup-strategy.md §7'deki rol doğrulama sorgusu; eşleşmiyorsa DUR
sudo -u postgres createdb -O postgres pos_prod
age -d -i /root/age-key.txt /root/restore/pos_prod-<TS>.dump.age > /root/restore/pos_prod.dump
sudo -u postgres pg_restore --dbname=pos_prod < /root/restore/pos_prod.dump      # '<' şart: postgres /root'u okuyamaz (N-194) · --no-owner / --no-acl / -x YOK (aşağıdaki uyarı)
sudo -u postgres psql -d pos_prod -At -c "SELECT max(name) FROM pgmigrations; SELECT max(created_at) FROM orders;"
#   son migration = kodun beklediği · son sipariş = yedek saati (kayıp aralık bu; ürün sahibine söylenir)
```
🔴 **`pg_restore`'a `--no-acl` / `-x` / `--no-owner` VERİLMEZ (ADR-054 K5.2).** Tablo yetkileri (ACL) ve varsayılan yetki kayıtları dökümün içinden gelir; `--no-acl`/`-x` onları atar, `--no-owner` tabloları `postgres`'e bırakır (sonraki migration'lar `migrator`'la `ALTER` edemez, `migrator`'ın REVOKE'u sessizce hiçbir şey yapmaz). Sıkılaştırılmış yetkiler (mig `074`: uygulama rolü `tenants`'ta yalnız okur, `pgmigrations`'ı hiç görmez) **ancak böyle** korunur.

**3a) Yetki doğrulaması (ADR-054 K5.1)** — `pg_restore`'dan hemen sonra, `postgres` olarak:

```bash
sudo -u postgres psql -d pos_prod -At <<'SQL'
SELECT r.rol, t.tbl,
       has_table_privilege(r.rol, t.tbl, 'SELECT')   AS sel,
       has_table_privilege(r.rol, t.tbl, 'INSERT')   AS ins,
       has_table_privilege(r.rol, t.tbl, 'UPDATE')   AS upd,
       has_table_privilege(r.rol, t.tbl, 'DELETE')   AS del,
       has_table_privilege(r.rol, t.tbl, 'TRUNCATE') AS trn,
       has_any_column_privilege(r.rol, t.tbl, 'SELECT') AS kolon_sel,
       has_any_column_privilege(r.rol, t.tbl, 'INSERT')
         OR has_any_column_privilege(r.rol, t.tbl, 'UPDATE') AS kolon_yaz
  FROM (VALUES ('app_tenant'), ('cron_purger')) AS r(rol)
 CROSS JOIN (VALUES ('public.tenants'), ('public.pgmigrations')) AS t(tbl)
 ORDER BY 1, 2;
SELECT has_schema_privilege('app_tenant', 'public', 'CREATE'),
       has_schema_privilege('cron_purger', 'public', 'CREATE'),
       (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE p.prosecdef AND n.nspname NOT IN ('pg_catalog', 'information_schema')
           AND (p.proacl IS NULL
                OR EXISTS (SELECT 1 FROM aclexplode(p.proacl) a
                            WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE')));
SQL
```
Beklenen (DB head `074` ya da sonrası) — **birebir**:
```
app_tenant|public.pgmigrations|f|f|f|f|f|f|f
app_tenant|public.tenants|t|f|f|f|f|t|f
cron_purger|public.pgmigrations|f|f|f|f|f|f|f
cron_purger|public.tenants|t|f|f|f|f|t|f
f|f|0
```
Okuma: `tenants` yalnız SELECT (`kolon_sel` = `t` normal: tablo düzeyi SELECT kolonları da kapsar) · `pgmigrations` hiçbir şey, kolon düzeyi dahil · `public`'te tablo yaratma yetkisi yok · herkese (PUBLIC) açık `SECURITY DEFINER` fonksiyon 0.

- **Yedek `074`'ten eskiyse** (yukarıdaki `max(name)` < `074_revoke_platform_table_writes`): `app_tenant` satırları `t|t|t|t|f|t|t` görünür — **beklenen**, dur değil. 5. adımdaki `pos-release deploy main` `074`'ü `migrator` ile uygular ve REVOKE o anda etkili olur; bu sorgu **deploy'dan sonra** tekrar koşulur ve yukarıdaki çıktıyı vermelidir.
- **Head ≥ `074` ama çıktı farklıysa → DUR.** Önce sahibi gör: `sudo -u postgres psql -d pos_prod -At -c "SELECT relname, relowner::regrole FROM pg_class WHERE relname IN ('tenants','pgmigrations')"` → ikisi de `migrator` olmalı (değilse döküm `--no-owner`'la açılmıştır: §6 sahiplik reçetesi). Sonra `074`'ün ifadeleri **`migrator` kimliğiyle** elle yeniden koşulur (idempotent; REVOKE'u sahip/veren koşmazsa sessizce hiçbir şey yapmaz — ADR-054 bulgu j) ve sorgu tekrarlanır; olay ADR-051 kaydına yazılır (komut aşağıda).
- **`app_signup` (ADR-055, mig 079+):** rol yedekte yoksa (eski yedek) sorgu satır döndürmez — 5. adımdaki deploy 079'la `NOLOGIN` kurar, beklenen budur. Varsa:
  `sudo -u postgres psql -d pos_prod -At -c "SELECT rolcanlogin, rolbypassrls, rolsuper, rolcreaterole, rolcreatedb, rolreplication, has_table_privilege(rolname, 'public.tenants', 'SELECT'), has_table_privilege(rolname, 'public.pgmigrations', 'SELECT'), has_schema_privilege(rolname, 'public', 'CREATE') FROM pg_roles WHERE rolname = 'app_signup'"` → `f|f|f|f|f|f|f|f|f` (§16.1 hiç yapılmadıysa) ya da `t|f|f|f|f|f|f|f|f` (kayıt açılmıştı → 4. adımdaki `app_signup` eki **şart**). Başka her çıktı → DUR.
- API açıldıktan sonra ikinci kanıt: `out.log`'da `M6 OK` satırı (§4 "M6 açılış kontrolü").

```bash
# 3a DUR yolu — 074'ün ifadeleri migrator kimliğiyle (postgres SET ROLE ile, parola gerekmez)
sudo -u postgres psql -d pos_prod -v ON_ERROR_STOP=1 <<'SQL'
BEGIN;
SET LOCAL ROLE migrator;
REVOKE ALL ON public.tenants FROM app_tenant;      GRANT SELECT ON public.tenants TO app_tenant;
REVOKE ALL ON public.pgmigrations FROM app_tenant;
REVOKE ALL ON public.tenants FROM cron_purger;     GRANT SELECT ON public.tenants TO cron_purger;
REVOKE ALL ON public.pgmigrations FROM cron_purger;
COMMIT;
SQL
```

⚠️ 26 Kasım 2026'dan **eski** bir yedekten dönülüyorsa `.globals.sql.age` yoktur → rolleri elle kur: §6 (sahiplik + default ACL), §6.1 (`migrator BYPASSRLS`), §6.1.1 (`cron_purger LOGIN … CONNECTION LIMIT 4`); `app_tenant` `LOGIN NOBYPASSRLS`. `app_signup` elle **kurulmaz**: mig 079 onu `NOLOGIN` kurar (bu tarihten eski yedekte rol de 079 de yoktur); kayıt yeniden açılacaksa yayından sonra §16.1 baştan.

**4) Sırlar — hepsi YENİ üretilir** (eski `api.env`/`pos-secrets.env` sunucuyla gitti; §12 kuralları: sunucuda üret, ekrana basma):

```bash
(  # alt kabuk: umask 077 sonraki adımların klasörlerine geçmesin
umask 077; mkdir -p /etc/restoran-pos
APP=$(openssl rand -hex 24); CRON=$(openssl rand -hex 24); MIG=$(openssl rand -hex 24)
printf "ALTER ROLE app_tenant PASSWORD '%s';\nALTER ROLE cron_purger PASSWORD '%s';\nALTER ROLE migrator PASSWORD '%s';\n" "$APP" "$CRON" "$MIG" \
  | sudo -u postgres psql -d pos_prod -v ON_ERROR_STOP=1 -q
TENANT=$(sudo -u postgres psql -d pos_prod -At -c "SELECT id FROM tenants WHERE slug='dilan-pide'")
JA=$(openssl rand -hex 48); JG=$(openssl rand -hex 48); BT=$(openssl rand -hex 32)
cat > /etc/restoran-pos/api.env <<EOF
NODE_ENV=production
PORT=3001
DATABASE_URL=postgresql://app_tenant:${APP}@127.0.0.1:5432/pos_prod
JWT_ACCESS_SECRET=${JA}
JWT_AGENT_SECRET=${JG}
BRIDGE_TOKEN=${BT}
WEB_ORIGIN=https://restoranpos.org
TENANT_ID=${TENANT}
SENTRY_DSN=
CRON_DATABASE_URL=postgresql://cron_purger:${CRON}@127.0.0.1:5432/pos_prod
PRINT_AGENT_EXPECTED_VERSION=0.0.8
EOF
cat > /root/pos-secrets.env <<EOF
JWT_ACCESS_SECRET=${JA}
JWT_AGENT_SECRET=${JG}
BRIDGE_TOKEN=${BT}
PG_MIGRATOR_PASSWORD=${MIG}
PG_APP_PASSWORD=${APP}
PG_CRON_PURGER_PASSWORD=${CRON}
EOF
unset APP CRON MIG JA JG BT
)
```
**`app_signup` eki (yalnız 3a'daki `app_signup` sorgusu `t|…` verdiyse — kayıt eski sunucuda açılmıştı):** yedekteki eski parola özeti geçersiz sayılır, yeni parola §16.1'in sır-güvenli yoluyla verilir (ortamdan `\getenv`, log kapalı); `SIGNUP_ENABLED` bu adımda **yazılmaz** (kayıt kapalı açılır, §16.3 ayrı karar):
```bash
(
umask 077; export P=$(openssl rand -hex 32)
if sudo --preserve-env=P -u postgres psql -d pos_prod -v ON_ERROR_STOP=1 -q <<'SQL'
SET log_statement = 'none';
SET log_min_duration_statement = -1;
SET log_min_error_statement = 'panic';
SET pg_stat_statements.track_utility = off;
\getenv pw P
ALTER ROLE app_signup LOGIN PASSWORD :'pw';
SQL
then printf 'PG_APP_SIGNUP_PASSWORD=%s\n' "$P" >> /root/pos-secrets.env
     printf 'SIGNUP_DATABASE_URL=postgresql://app_signup:%s@127.0.0.1:5432/pos_prod\n' "$P" >> /etc/restoran-pos/api.env
else echo "DUR: ALTER ROLE başarısız"; fi
unset P
)
```
Sonra §16.1 "Doğrulama" bloğu. `SIGNUP_HMAC_PEPPER` ve `EMAIL_*` satırları §14.3 ile (pepper yeni üretilirse §12.2 satırındaki etkisi geçerlidir).

`SENTRY_DSN` boş kalabilir (kod no-op). `PRINT_AGENT_API_KEY` (eski `pk_`) **yeniden yazılmaz** — ajanlar `pk2_` kullanıyor ve onun hash'i DB'de, yedekle geldi. Sonuç: yazıcı ajanları **aynı anahtarla** yeni sunucuya kendiliğinden yeniden kaydolur (§12.9 tatbikatı), garson/kasa oturumları DB'deki yenileme jetonlarıyla **açık kalır**.

**5) Kod + yayın düzeni** — dizüstünde (yeni IP ile):

```bash
git remote set-url prod ssh://root@<YENİ_IP>/opt/git/restoran-pos.git
# sunucuda önce: git init --bare /opt/git/restoran-pos.git
GIT_SSH_COMMAND="ssh -i ~/.ssh/restoran_pos_ed25519" git push prod main
```
Sunucuda — §11.6 cutover'ının 1., 2., 5. adımlarının yeni sunucu hâli:
```bash
mkdir -p /srv/restoran-pos/{releases,shared/web-assets,bin}
git --git-dir=/opt/git/restoran-pos.git show main:apps/api/scripts/deploy/pos-release.sh > /srv/restoran-pos/bin/pos-release && chmod 755 /srv/restoran-pos/bin/pos-release
git --git-dir=/opt/git/restoran-pos.git show main:apps/api/scripts/deploy/run-api.sh   > /srv/restoran-pos/bin/run-api.sh   && chmod 700 /srv/restoran-pos/bin/run-api.sh
ln -s /srv/restoran-pos/bin/pos-release /usr/local/bin/pos-release
( umask 077; echo "VITE_SENTRY_DSN=" > /srv/restoran-pos/shared/web.env.production )   # DSN varsa yaz
pos-release build main                                       # çıktıdaki sürüm adı = <id>
ln -s releases/<id> /srv/restoran-pos/current && echo "$(date -u +%FT%TZ) <id>" >> /srv/restoran-pos/shared/history
cp -a -n /srv/restoran-pos/current/apps/web/dist/assets/. /srv/restoran-pos/shared/web-assets/
pm2 start /srv/restoran-pos/bin/run-api.sh --name pos-api --time --kill-timeout 8000 && pm2 save && pm2 startup systemd
pos-release status                                           # DB head = RELEASE.json migration_head
```
⚠️ `main`'in son migration'ı yedeğin head'inden **ilerideyse** (yedek eski) bekleyen migration'ları `pos-release deploy main` uygular. **Sıra (denetim N-66):** yukarıdaki blok aynen koşulur (`build` + `current` + pm2; API bu arada açılmayabilir, beklenen) → **7. adımdaki yedek birimi kurulur** ve bir kez elle çalıştırılıp `Result=success` görülür → `pos-release deploy main`. Deploy migration'dan önce yedek alır; birim yokken durur.

**6) Nginx** — `/etc/nginx/sites-available/restoranpos`: §11.4 blokları + §1 rotaları (`/api/` → `127.0.0.1:3001/` strip · `/socket.io/` upgrade başlıkları + `proxy_read_timeout 300s` · `location / { try_files $uri $uri/ /index.html; }`), yalnız `listen 80` ile → `ln -s` sites-enabled → `nginx -t && systemctl reload nginx`. SSL'i certbot 8. adımda ekler.

**7) Zamanlanmış işler + yedek** — §11.6'nın 6. adımı yeni sunucuda:
- `pg-backup.service` + `pg-backup.timer` (saatlik, `User=postgres`, `EnvironmentFile=/etc/restoran-pos/backup.env`, `ExecStart=/srv/restoran-pos/current/apps/api/scripts/backup/pg-backup.sh`) — birim metni `backup-strategy.md` §3. `backup.env`: `PGDATABASE=pos_prod` · `PGUSER=postgres` · `AGE_RECIPIENT=age1…` (public) · `RCLONE_REMOTE=storagebox:restoran-pos-backups` · `RETENTION_DAILY_DAYS=3` · `HEALTHCHECK_URL=` · `mkdir -p /var/backups/postgres && chown postgres: /var/backups/postgres && chmod 750 /var/backups/postgres` · 🔴 yedek işi **postgres kullanıcısının kendi** rclone'unu kullanır: `/var/lib/postgresql/.config/rclone/rclone.conf` (600) + `key_file = /var/lib/postgresql/.ssh/storagebox` (700 dizin, 600 dosya, sahibi postgres) — 3. adımda root için kurduğun yapılandırma yedek işine **yetmez**; kontrol `sudo -u postgres rclone lsd storagebox:`.
- `auth-429-watch.service` + `.timer` (§10.1; günlük 06:00 UTC, `EnvironmentFile=/etc/restoran-pos/auth-429-watch.env` = `RESTAURANT_IPS=`).
- `systemctl daemon-reload && systemctl enable --now pg-backup.timer auth-429-watch.timer && systemctl start pg-backup.service` → `Result=success` + yeni sunucudan Storage Box'a ilk `.dump.age` + `.globals.sql.age` çifti.

**7b) Silmeler ve yarım fişler** — DNS yeni sunucuyu göstermeden **önce** `backup-strategy.md` §7.2 (yedekten sonra silinen müşteri ve personel, açık oturumlar) ve §7 5. adım (yarım kalan fişler). Bundan sonra herkes bir kez yeniden giriş yapar.

**8) DNS + SSL** — Namecheap → A `@` ve A `www` → **yeni IP** (TTL bugün 1799 sn ≈ 30 dk; istemcilerin geçişi bu kadar sürebilir) → `dig +short restoranpos.org @1.1.1.1` yeni IP'yi gösterince:
```bash
certbot --nginx -d restoranpos.org -d www.restoranpos.org --redirect   # LE e-posta/sözleşme onayı ürün sahibinden
systemctl list-timers | grep certbot
```

**9) Doğrulama** — §4 doğrulaması (health · `/` · socket.io · token'sız 5 uç **401**) + §6.1'in üç `curl`'ü (no-cache · immutable · 404) + `pos-release status` + 3a yetki sorgusu (deploy koşulduysa yeniden) + `out.log`'da `M6 OK` (§4) + ajanlar `last_seen_at` taze (aynı `agents` satırları) + kasada bir giriş + **kâğıtta** bir mutfak ve bir kasa fişi.

**10) Caller ID** — `BRIDGE_TOKEN` yeni → §12.5 ile dükkân PC'sinde güncellenir (o ana dek arayan numara açılır penceresi çalışmaz; sipariş alınabilir).

**11) Kapanış** — `shred -u /root/age-key.txt /root/restore/*` · eski sunucu (erişilebiliyorsa) **hemen silinmez**: kapatılır, 7 gün sonra silinir · ADR-051 durumuna ve `backup-strategy.md` §8'e süre + kayıp aralığı yazılır · `deploy.md` §2 envanterindeki IP güncellenir.

**Tatbikat süreleri** (ADR-051 PR-1 — geçici sunucu, DNS çevrilmeden, `/etc/hosts` ile):

| Adım | Süre | Not |
|---|---|---|
| 1–2 sunucu + yığın | — | |
| 3 yedek + roller + DB | — | |
| 4–5 sırlar + kod + yayın | — | |
| 6–7 nginx + zamanlayıcılar | — | |
| 8 DNS + SSL | — (TTL hariç) | |
| 9 doğrulama | — | |
| **Toplam (hedef ≤ 2 sa)** | — | |

ℹ️ Aynı sunucuda yaşayan ama POS'un parçası olmayan şeyler bu reçeteye **girmez**: `bize-dair` sitesi (`/etc/nginx/sites-available/bize-dair` + `bize-dair.service`, ayrı proje). Gerekirse kendi reçetesiyle kurulur.

### 5.0.1 İlk kurulum kaydı (tarihsel — S81, 2026-07-04, `/opt` düzeni; felakette KULLANMA → §5.0)

Sırasıyla (Session 81'de uygulandı):

1. **Sunucu:** Hetzner Console → proje `restoran-pos` → CX23, Ubuntu 24.04, Almanya, SSH key ile. DNS: Namecheap Advanced DNS → A `@` + A `www` → sunucu IP (parking CNAME/redirect silinir).
2. **Taban:** `apt update && apt upgrade` → reboot (kernel) → `apt install ufw curl git fail2ban unattended-upgrades` → `ufw allow OpenSSH && ufw allow 80/tcp && ufw allow 443/tcp && ufw --force enable`.
3. **Stack:** NodeSource `setup_22.x` + `apt install nodejs` → `corepack enable` · `apt install postgresql-common` + PGDG script + `apt install postgresql-17` · `apt install nginx certbot python3-certbot-nginx` · `npm i -g pm2`. *(Taze kurulumda ilk pnpm çağrısı corepack indirme onayı sorabilir — script içinde `COREPACK_ENABLE_DOWNLOAD_PROMPT=0` ile bastır.)*
4. **Kod:** `/opt/git/restoran-pos.git` bare init → lokalden push → `/opt/restoran-pos`'a clone → §4'teki install + shared-types build + web build.
5. **DB:** `createdb pos_prod` → migration'ları **fresh-install istisnası** olarak `postgres` superuser ile koş (bkz. §6) → `ALTER ROLE app_tenant LOGIN PASSWORD ...` + `ALTER ROLE migrator PASSWORD ...` → §6 REVOKE'ları uygula.
6. **Nginx + SSL:** site config (bkz. §1 route'ları; `/socket.io` bloğunda `Upgrade`/`Connection "upgrade"` başlıkları; **önbellek blokları ZORUNLU — bkz. §6.1**) → `nginx -t && systemctl reload nginx` → `certbot --nginx -d restoranpos.org -d www.restoranpos.org --redirect` (LE sözleşme onayı kullanıcıdan alındı).
7. **Servis:** `/opt/restoran-pos/run-api.sh` (env source + tsx) → `pm2 start ... --name pos-api` → `pm2 startup systemd && pm2 save`.
8. **Bootstrap (P5-2):** prod tenant/admin/agents bootstrap script'i koşulur → `TENANT_ID` env'e eklenir → `pm2 restart pos-api` → login smoke.

### 5.1 Refresh cookie `Path` geçişi — TEK SEFERLİK (S137, ADR-002 Amd6)

> Yalnız bu dalga için. **Migration YOK**, sıra serbest, normal §4 prosedürü geçerli.
> Ama bu deploy **canlı oturumlara dokunuyor** → yoğun saat dışı tercih edilir.

- **Ne değişti:** refresh cookie `Path`'i `/api/auth/refresh` → **`/api/auth`**.
  Daraltma `/api/auth/logout`'a cookie gitmesini engelliyordu → çıkış token'ı **hiç
  revoke etmiyordu** (prod'da 4483 satırda `revoked_reason='logout'` sayısı **0**'dı;
  `POST /logout` 3 ms, yani DB'ye hiç gitmiyordu). Çıkıştan sonra token 30 gün geçerliydi.
- 🔴 **GEÇİŞ EMNİYETİ KODDA — SÖKMEYİN.** `setRefreshCookie`/`clearRefreshCookie` artık
  her yanıtta eski path için `Max-Age=0` **ikinci** bir `Set-Cookie` yazar. Olmazsa
  deploy anında tarayıcıda aynı isimli iki cookie oluşur, RFC 6265 §5.4 **uzun path'i
  öne koyar**, `cookie@0.7.2` **ilk geleni alır** → sunucu ESKİ (rotated) token'ı görür
  → `reuse_detected` → `revokeFamilyAll` → **canlı oturumlar düşer**. Ayrıntı
  `apps/api/src/auth/cookie.ts` docblock'u + ADR-002 §12.4.
  **Kaldırma en erken 2026-11-15** (refresh TTL 30 gün).
- **Telde beklenen (deploy sonrası `curl -D -` ile login):** İKİ `Set-Cookie` satırı —
  `Path=/api/auth; Max-Age=2592000` **ve** `Path=/api/auth/refresh; Max-Age=0`.
  İkincisi yoksa geçiş emniyeti devrede değil → deploy'u durdur.
- 🕐 **YOĞUN SAAT DIŞI ŞART — kilit için DEĞİL, geçiş artığı için.** Deploy anında
  tarayıcıda cookie hâlâ eski path'te. O tarayıcının **ilk** isteği `/logout` olursa
  cookie gitmez → revoke edilmez → `clearRefreshCookie` iki path'i de siler → token
  **kullanıcı tarafından artık iptal edilemez**, doğal süresine (30 gün) kadar yaşar.
  Self-heal yalnız önce bir login/refresh olursa çalışır.
  **Kapalıyken deploy bu pencereyi pratikte boşaltır:** açık sekme kalmaz, her istemci
  bir sonraki etkileşimine sayfa yüklemesiyle başlar, SPA in-memory access token'ını
  kaybettiği için **önce `/auth/refresh` çağırır** → cookie göçü çıkış düğmesine
  basılabilmesinden ÖNCE tamamlanır. Kalan tek vaka: deploy'dan önce açık kalmış bir
  sekmenin, bir sonraki refresh'inden önce çıkış yapması (access TTL 30 dk).
- ❌ **TOPLU TOKEN İPTALİ YAPILMAZ** (güvenlik denetimi C-1 önerdi, **gerekçeli
  reddedildi**). `UPDATE refresh_tokens SET revoked_at=now() ... WHERE revoked_at IS NULL`
  yukarıdaki artığı kapatırdı, ama **tedavi hastalıktan kötü**: iptal edilen token'ı
  sunan her istemci `rotateRefreshToken`'da reuse-detection'a düşer →
  **oturum başına bir `reuse_detected` + `revokeFamilyAll`** → aşağıdaki rollback
  ölçütünü (`reuse_detected` artmamalı) kullanılamaz hâle getirir ve güvenlik sinyalini
  gürültüye boğar. Kapalıyken deploy aynı korumayı bedelsiz sağlıyor.
- 🔎 **DEPLOY SONRASI İZLENECEK METRİK — `reuse_detected` SAYISI.** Deploy öncesi
  prod'da **10**'du. Artıyorsa geçiş emniyeti çalışmıyor demektir → derhal rollback
  (önceki commit + `pm2 restart pos-api`).
  ```sql
  SELECT revoked_reason, count(*) FROM refresh_tokens GROUP BY 1 ORDER BY 2 DESC;
  ```
- ✅ **KABUL KANITI — "ekranda sorun yok" KANIT DEĞİLDİR** (bu bug tam öyle kaçtı:
  kullanıcı çıkış+giriş yaptı, ekran sorunsuzdu, token sunucuda canlıydı). Gerçek bir
  çıkış yapıldıktan sonra DB'de **`revoked_reason='logout'` satırı** görünmelidir:
  ```sql
  SELECT count(*) FROM refresh_tokens WHERE revoked_reason = 'logout';  -- > 0 olmalı
  ```
- **Mobil ayrı kanal:** garson uygulamasının çıkışı da sunucuyu çağırmaya başladı
  (`logoutAndRevoke`, best-effort). **EAS OTA gerekir**; her yayında `channel:view` ile
  kanal→branch eşlemesini teyit et. Mobil inmeden API değişikliği zararsızdır
  (gövde kanalı açık, kimse kullanmıyor). Çevrimdışı çıkışta sunucudaki token 30 gün
  yaşar — bilinçli kabul (ADR-002 §12.6).

### 6.1 Nginx önbellek blokları — ATLANMAZ (S133, 2026-09-28 canlı olay)

> ✏️ **2026-11-24 (ADR-047):** canlıdaki hâli §11.4 — `root` artık `current`'ı, `/assets/` `alias` ile paylaşılan havuzu gösterir (`try_files` yerine `alias`; eksik parça yine **404**). Aşağıdaki gerekçe ve üç `curl` doğrulaması aynen geçerli.

Bu iki blok `location / { try_files ... }` bloğundan **ÖNCE** gelmelidir. Sunucu sıfırdan
kurulursa buradan yeniden uygulanır — aksi halde aşağıdaki arıza geri gelir.

```nginx
    location /assets/ {
        try_files $uri =404;
        add_header Cache-Control "public, max-age=31536000, immutable" always;
    }

    location = /index.html {
        add_header Cache-Control "no-cache" always;
    }
```

**Yaşanan arıza:** işletme bilgisayarında uygulama **beyaz ekran**, şahsi bilgisayarda
sorunsuz. Zincir: (1) `index.html` hiçbir `Cache-Control` taşımıyordu → tarayıcı sezgisel
önbellekle **eski HTML**'i tutuyordu; (2) yeni web build'i asset adlarını değiştirmişti;
(3) eski HTML artık var olmayan asset'leri istiyordu; (4) `location /` SPA fallback'i
`/assets/*`'ı da yakalayıp **`200` + `Content-Type: text/html`** döndürüyordu; (5) tarayıcı
HTML'i JS diye çalıştırıp `Unexpected token '<'` ile ölüyordu → beyaz ekran, hata mesajı yok.

**Neden `=404` kritik:** eksik asset'te HTML dönmesi hatayı **sessiz** yapıyordu. 404 dönerse
tarayıcı net hata verir, teşhis saniyeler sürer.

**Geçici kurtarma (son kullanıcı):** sert yenileme `Ctrl+Shift+R`.

**Doğrulama (değişiklikten sonra ZORUNLU):**
```bash
curl -sSI https://restoranpos.org/login            | grep -i cache-control   # no-cache
curl -sSI https://restoranpos.org/assets/<gercek>.js | grep -i cache-control # immutable
curl -sS -o /dev/null -w "%{http_code}\n" https://restoranpos.org/assets/yok.js  # 404
```

## 6. Migrator güvenlik kontratları (ADR-001 §7.1 — checklist buraya taşındı)

Fresh install'da migration'lar `postgres` superuser ile koşuldu (bootstrap istisnası — migrator henüz parolasızdı); ardından kontrat elle uygulandı. **Sonraki tüm migration'lar `migrator` ile koşar.**

**Sahiplik ön-koşulu (2026-07-10, Migration 044 deploy'unda keşfedildi ve uygulandı):** fresh install tabloları `postgres`-owned bırakır; PostgreSQL'de `ALTER TABLE` tablo SAHİPLİĞİ ister → migrator ilk `ALTER` migration'ında `aclcheck_error` ile düşer. Çözüm: public şemadaki tablo+sequence sahipliği migrator'a devredilir, ardından REVOKE kontratı YENİDEN uygulanır (sahiplik devri DELETE/TRUNCATE'i implicit geri getirir):

```sql
DO $$ DECLARE r record; BEGIN
  FOR r IN SELECT tablename FROM pg_tables WHERE schemaname='public' AND tableowner='postgres' LOOP
    EXECUTE format('ALTER TABLE public.%I OWNER TO migrator', r.tablename);
  END LOOP;
  FOR r IN SELECT sequencename FROM pg_sequences WHERE schemaname='public' LOOP
    EXECUTE format('ALTER SEQUENCE public.%I OWNER TO migrator', r.sequencename);
  END LOOP;
  -- Enum türleri: ALTER TYPE … ADD VALUE sahiplik ister (092, ADR-067).
  FOR r IN SELECT typname FROM pg_type WHERE typnamespace='public'::regnamespace AND typtype='e' LOOP
    EXECUTE format('ALTER TYPE public.%I OWNER TO migrator', r.typname);
  END LOOP;
END $$;
REVOKE DELETE, TRUNCATE ON ALL TABLES IN SCHEMA public FROM migrator;
```

(Prod'da 2026-07-10'da koşuldu: 27 tablo + sequence'lar devredildi. Yeni migration bir FONKSİYON `ALTER`/`DROP` ederse aynı reçete `ALTER FUNCTION ... OWNER TO migrator` ile uygulanır. Yeni TABLO yaratan migration'larda `app_tenant` GRANT'larının migration SQL'inde olduğundan emin ol — mevcut tabloların grant'ları sahiplik devrinden etkilenmez.)

**Yeni-tablo grant dersi (2026-07-13, Migration 045/046 deploy'unda yakalandı):** prod'daki tek default-ACL `FOR ROLE postgres` — migrator'ın yarattığı yeni tabloya UYGULANMAZ; Migration 045 (`order_item_batches`) grant'sız kalmıştı → deploy ön-kontrolünde yakalandı, Migration 046 (repo-takipli GRANT) ile kapatıldı. **Sistemik önlem — migrator için de default-ACL (prod'da 2026-07-13'te koşuldu; fresh-install'da §5.5'e dahil et):**

```sql
ALTER DEFAULT PRIVILEGES FOR ROLE migrator IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_tenant;
ALTER DEFAULT PRIVILEGES FOR ROLE migrator IN SCHEMA public
  GRANT SELECT ON TABLES TO app_admin;
```

(Bu ağ gelecekteki migrator-yaratımı tabloları otomatik kapsar; yine de her yeni-tablo migration'ına explicit GRANT yazmak konvansiyon kalır — repo-takipli, fresh-install-portatif.)

**RLS'siz yeni tablo kuralı (ADR-054 K2.2, 2026-11-29):** yukarıdaki varsayılan yetki her yeni tabloya `app_tenant=arwd` verir — RLS'li tabloda policy korur, **RLS'siz tabloda tek sınır tablo yetkisidir**. Bu yüzden RLS'siz (force-RLS olmayan) her yeni tablonun migration'ı `REVOKE ALL ON <tablo> FROM app_tenant;` + `REVOKE ALL ON <tablo> FROM cron_purger;` + gereken **en dar** GRANT'i yazar ve tabloyu `packages/db/src/catalog-guard.ts` → `CATALOG_GUARD_POLICY.rlsFreeTables` beyaz listesine beklenen yetki kümesiyle ekler. Eklemezse CI'da katalog bekçisi (`packages/db/src/__tests__/catalog-guard.integration.test.ts`) ve prod'da açılış kontrolü M6 (§4) kırmızı verir. Aynısı yeni sequence (`sequences`), yeni şema (`schemas`) ve `SECURITY DEFINER` fonksiyon (`securityDefinerFunctions`) için geçerlidir. Emsal: mig `074` (`tenants`/`pgmigrations`). `ALTER DEFAULT PRIVILEGES`'e dokunulmaz (ADR-054 K2.1).

**Ödeme türü listesinin sahipliği — 092'den ÖNCE, BİR KEZ (ADR-067, SUPERUSER; canlıda 28 Ara 2026'da yapıldı):** Temmuz'daki devir yalnız tablo ve sequence'ları kapsadı; enum türleri canlıda hâlâ `postgres`'in (27 Aralık 2026'da ölçüldü). Bu adım atlanırsa 092 ilk satırında bu komutu yazarak durur, hiçbir şey değişmez.

```bash
sudo -u postgres psql -d pos_prod -c "ALTER TYPE public.payment_type OWNER TO migrator"
```

**Şema yetkisini devretme — 091'den ÖNCE, BİR KEZ (ADR-066 K4, SUPERUSER):** silme fonksiyonlarının sahibi `migrator` değil, RLS'i aşamayan `tenant_purger`'dır. Sahiplik devri için `migrator`'ın şemadaki CREATE yetkisini bir an o role verebilmesi gerekir; `000` bunu devretme hakkı olmadan vermişti.

```bash
sudo -u postgres psql -d pos_prod -c "GRANT USAGE, CREATE ON SCHEMA public TO migrator WITH GRANT OPTION"
```

**Canlıda gerekmedi (27 Aralık 2026):** `migrator` `pos_prod`'un sahibi olduğu için `pg_database_owner` üzerinden bu hakka zaten sahipti; 091 doğrudan geçti. Veritabanı `createdb -O postgres` ile kurulan yeni sunucuda gerekir. Unutulursa 091 ilk satırında bu komutu yazarak durur, hiçbir şey değişmez. `tenant_purger` rolü önceden varsa (rolleri süper kullanıcıyla kurulmuş yeni sunucu) ayrıca `GRANT tenant_purger TO migrator WITH SET TRUE, INHERIT FALSE` gerekir; 091 onu da yazarak durur. Yeni sunucuda da (§5.0) aynı adım. Silme fonksiyonunu yenileyen her sonraki migration 091'in başındaki kalıbı izler.

### 6.1 RLS bootstrap — `migrator BYPASSRLS` (ADR-041 RLS serisi ön-koşulu: 054 F2 + 055 F3a + sonraki tablolar, SUPERUSER)

**İlk RLS migration'ı (054: pilot `tables`+`areas`) uygulanmadan ÖNCE, `postgres` superuser ile BİR KEZ koşulur:**

```sql
ALTER ROLE migrator BYPASSRLS;
```

**Neden migration'da değil:** `BYPASSRLS` attribute'unu yalnız superuser atayabilir; prod migration'ları `migrator` (non-superuser) ile koşar (§6) → migration içinde `must be superuser to change bypassrls attribute` ile patlar. Bu yüzden `app_tenant`/`cron_purger` rol kurulumu gibi manuel superuser bootstrap adımıdır (bir kez; idempotent). **KALICI** — geri alınmaz: F3+'da başka tablolar RLS'e girince FORCE RLS altında tablo-sahibi `migrator`'ın DDL/DML'i policy'e takılmasın diye gereklidir. `app_tenant` (runtime API rolü) NOBYPASSRLS KALIR — izolasyonun gerçek uygulayıcısı odur; asla BYPASSRLS verilmez.

### 6.1.1 `cron_purger` aktifleştirme — retention cron'unun BYPASSRLS bağlantısı (ADR-041 Amd5 K7, SUPERUSER, BİR KEZ)

**`063_rls_audit_logs.sql` uygulanmadan ÖNCE ve yeni kod deploy edilmeden ÖNCE** (sıra kritik, aşağıda):

```sql
ALTER ROLE cron_purger LOGIN PASSWORD '<vault>' CONNECTION LIMIT 4;
```
⚠️ **Limit 4, pool `max` 3** (güvenlik denetimi CONCERN-3 + N-93): temizlik ile gözetim çakışırsa
her biri advisory lock için bir client tutar + sorgu için bir tane gerekir = 3. Limit 3 olsaydı
**sıfır headroom** kalırdı.
`pm2 reload` çakışması veya başarısız restart'tan artakalan idle client →
`too many connections for role cron_purger` → M5 `catch`'ine düşerse **API hiç açılmaz**.
Ayrıca: bu servis için `pm2 restart` kullanılır, **`reload` değil** (reload iki instance'ı
bir an üst üste bindirir).

**Bu adımdan HEMEN SONRA, kod deploy'undan ÖNCE doğrula** (migration-guard CONCERN-1 —
`cron_purger` bugüne dek NOLOGIN'di, yani CONNECT/USAGE yetkileri hiç sınanmadı):
```sql
SELECT has_database_privilege('cron_purger',current_database(),'CONNECT') c,
       has_schema_privilege('cron_purger','public','USAGE') u;
```
İkisi de `t` olmalı. (2026-09-29 prod ölçümü: `CONNECT:true USAGE:true` ✔ — `public` şemasının
PUBLIC'e default USAGE'ı sayesinde. Şema sertleştirmesi yapılmış bir kurulumda `f` gelirse
`GRANT USAGE ON SCHEMA public TO cron_purger` gerekir, aksi halde cron ilk gece 42501 ile
**sessizce** ölür.) Tablo GRANT'leri (`audit_logs` INSERT + `tenants` SELECT) migration 063 ile gelir.
Ardından API env'ine eklenir (`§Env`):
```
CRON_DATABASE_URL=postgresql://cron_purger:<vault>@127.0.0.1:5432/pos_prod
```

**Neden gerekli:** `audit_logs` force-RLS'e girdiğinde retention cron'unun üç işi `tenant_id IS NULL`
üzerinde çalışır (sistem-actor `audit.purge` self-audit INSERT'i + NULL-tenant DELETE pass'i).
Bunlar `withTenant` ile **çözülemez** (helper geçersiz UUID'de transaction'ı hiç açmaz) ve
`app_tenant` (NOBYPASSRLS) ile denenirse policy reddeder; task'lar `try/catch`'li olduğu için
hata **yutulur** → retention **sessizce ölür** (KVKK). Rol `000_init.sql:23`'te
`BYPASSRLS NOLOGIN` olarak zaten var; eksik olan yalnız LOGIN + parola.

**⚠️ DEPLOY SIRASI — F4 reçetesinden SAPMA (normalde "kod önce, RLS sonra"):**
1. bu SQL (superuser) → 2. `CRON_DATABASE_URL` env'e → 3. kod deploy + `pm2 restart`
(**M5 assertion geçmeli**) → 4. migration 063 → 5. doğrulama.
Gerekçe: yeni kod prod'da `CRON_DATABASE_URL` **yoksa açılmaz** (fail-fast, Amd5 K2) →
rol + env adımı koddan ÖNCE olmak zorundadır.

**⚠️ M5 boot-assertion (Amd5 K3 — M4'ün simetriği):** API prod'da cron bağlantısının
`rolbypassrls OR rolsuper` olduğunu doğrular; değilse `process.exit(1)`. M4 "app pool bypass
ETMEMELİ" der, M5 "cron pool bypass ETMELİ" der. Restart sonrası log'da **iki satır** beklenir:
`M4 OK: DB rolü NOBYPASSRLS` **ve** `M5 OK: cron bağlantısı BYPASSRLS`.

**Parola bir sırdır** — bu dosyaya, ADR'ye veya log'a YAZILMAZ; `migrator` parolası gibi
vault'ta/`/root/pos-secrets.env`'de durur. `CONNECTION LIMIT 2` bilinçli: cron tek işçi.
GRANT'ler migration 063 ile gelir (`audit_logs` INSERT + `tenants` SELECT); rol yalnız
`audit_logs`/`call_logs`/`print_jobs` üzerinde SELECT/DELETE + `audit_logs` INSERT +
`tenants` SELECT yetkisine sahiptir — dar yüzey bilinçlidir.

**Runtime rol teyidi (RLS'in gerçekten ısırdığının kanıtı):** API'nin `DATABASE_URL`'i `app_tenant` (NOBYPASSRLS) ile bağlanmalı — superuser/migrator ile bağlanırsa RLS sessizce etkisizleşir. Deploy sonrası doğrula:

```sql
-- app_tenant bağlantısıyla; false dönmeli:
SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user;
```

**⚠️ M4 boot-assertion (ADR-041 / #645 — prod'a İLK bu RLS batch'iyle iniyor):** API `index.ts` prod'da (`NODE_ENV=production`) açılışta bağlı DB rolünün **NOBYPASSRLS + non-superuser** olduğunu doğrular; değilse `process.exit(1)` (PM2 crash-loop). Gerekçe: app superuser/BYPASSRLS ile bağlanırsa FORCE RLS sessizce etkisizleşir → gürültülü fail bilinçli tercih. **Batch deploy sırası kritik:** önce `ALTER ROLE migrator BYPASSRLS` uygula + `pos-api`'nin `DATABASE_URL`'inin `app_tenant` (NOBYPASSRLS, §Env) ile bağlandığını teyit et, SONRA `pm2 restart pos-api`. `DATABASE_URL` yanlışlıkla `migrator`/`postgres`'e ayarlıysa M4 API'yi açılışta kapatır — RLS deploy'undan önce düzelt.

**F3a (Migration 055, `orders` RLS) EK superuser adımı GEREKTİRMEZ:** yukarıdaki bir-kez `BYPASSRLS` adımı KALICI olduğundan tüm RLS serisini (054, 055 ve sonraki tablolar) kapsar; 055 DDL'i (ENABLE/FORCE/POLICY) tablo-sahibi `migrator` ile koşar (sahiplik yeter, superuser gerekmez).

**⚠️ CASCADE İSTİSNASI (2026-07-23, S104 — canlı `42501` bug'ının kök nedeni):** yukarıdaki toplu REVOKE **fazla geniştir**. PostgreSQL, `ON DELETE CASCADE`/`SET NULL` referans eylemlerini **REFERANS EDEN tablonun SAHİBİNİN** yetkisiyle çalıştırır — çağıran rolün yetkisiyle değil. Sahip `migrator` ve DELETE ondan alınmış olduğu için **cascade zinciri 42501 ile patlıyordu**, `app_tenant`'ın DELETE yetkisi olmasına rağmen.

Canlı belirti: **`DELETE /api/users/:id` → 500** (personel silinemiyordu; 21 Tem ×4 + 22 Tem ×1 denendi). `has_table_privilege('app_tenant','refresh_tokens','DELETE')` = `t` olduğu için yetki taraması bunu **göstermez** — yanıltıcıdır.

```sql
-- Cascade hedefi tablolarda DELETE sahibe geri verilir (dar kapsam).
GRANT DELETE ON public.refresh_tokens, public.agents, public.print_jobs TO migrator;
```

**Yeni `ON DELETE CASCADE` FK ekleyen her migration'da bu kontrol ZORUNLU** — açığı bulan sorgu:

```sql
SELECT c.conname, tref.relname AS referencing_tablo, c.confdeltype AS eylem
FROM pg_constraint c JOIN pg_class tref ON tref.oid = c.conrelid
WHERE c.contype='f' AND c.confdeltype IN ('c','n')
  AND NOT has_table_privilege(pg_get_userbyid(tref.relowner), tref.oid,
        CASE c.confdeltype WHEN 'c' THEN 'DELETE' ELSE 'UPDATE' END);
-- 0 satır dönmeli. Satır dönerse o tabloya sahip-GRANT'ı gerekir.
```

Doğrulama (her ikisi `f` dönmeli — 2026-07-04'te prod'da doğrulandı; sahiplik devri sonrası 2026-07-10'da YENİDEN doğrulandı; cascade GRANT'ı sonrası 2026-07-23'te ÜÇÜNCÜ kez doğrulandı — güvenlik niyeti korunuyor):
- [x] `SELECT has_table_privilege('migrator','pgmigrations','DELETE');` → `f`
- [x] `SELECT has_table_privilege('migrator','orders','DELETE');` → `f`
- [x] Cascade açık sorgusu (yukarıda) → **0 satır** (2026-07-23)

## 7. Migrator credential rotasyonu (pilot — MANUEL; ADR-001 §7.2 sapması, ADR-031 K3)

`rotate-migrator.yml` otomasyonu CI/CD ile birlikte v5.1'e ertelendi (GitHub Actions prod PG'ye erişemez — PG localhost-only). Pilotta rotasyon sunucuda elle, **her migration'lı deploy sonrası gözden geçir / en geç aylık**:

**Reçete: §12.3** — "Hazırlık" + "A"nın `migrator` satırı (+ §12.4/5 doğrulaması).

> ⚠️ Buradaki eski üç satırlık reçete (2026-11-25'te kaldırıldı) parolayı `psql -c` ve `sed -i` komut satırına koyuyordu → çalışırken `ps` çıktısında görünür (ADR-050 K5 kural 4). Kullanma. `app_tenant` ve `cron_purger` parolaları da §12.3 A'dadır.

## 8. SSL yenileme

Certbot systemd timer'ı otomatik yeniler (`systemctl list-timers | grep certbot`). Manuel test: `certbot renew --dry-run`. Sertifika durumu: `certbot certificates`.

## 9. Sorun giderme

| Belirti | Neden / çözüm |
|---|---|
| API çöküyor: `ERR_MODULE_NOT_FOUND @restoran-pos/shared-types/dist` | `pnpm --filter @restoran-pos/shared-types build` atlanmış — koş, `pm2 restart pos-api` |
| `password authentication failed` / "empty string is not a valid password" | Secrets dosyası yarım (bkz. §3 tuzak notu) — doğrula, gerekirse parolaları yeniden ata |
| 502 `/api` | API down: `pm2 logs pos-api --lines 50 --nostream` |
| "Hata var mı?" / deploy sonrası sağlık kontrolü | **§9.1'e bak** — uygulama hataları `pos-api-out.log`'ta, `error.log`'ta **değil**. `grep '"level":50' /root/.pm2/logs/pos-api-out.log \| tail -20` |
| `/auth/*` `429` beklenmedik | **ADR-002 Amd8 — §10.1'e bak** (üç kova, kurtarma tek komut). Kovalar gerçek istemci IP'sini görür (`trust proxy=1` + Nginx `$proxy_add_x_forwarded_for`) |
| Nginx config değişikliği | `nginx -t && systemctl reload nginx` (test etmeden reload etme) |
| Bir migration'ı geri almak gerekiyor | 🔴 **`node-pg-migrate down` ASLA** (ADR-049 K4): 054-067 ve 070'teki `-- DOWN migration YOK` yorumu kütüphanenin down-bölüm işaretiyle eşleşir → `down`, up SQL'in kuyruğunu **yeniden koşar**. Bugün bunu yalnız `migrator`'ın `pgmigrations` DELETE yetkisinin olmaması durduruyor; superuser'la hiçbir şey durdurmaz. Yol: `pos-release rollback` (§11.3) → gerekirse `--sema-geri` (ADR-049) → yedekten yalnız etkilenen alan |
| Sunucu reboot sonrası API yok | `systemctl status pm2-root`; `pm2 resurrect` |
| Site tamamen erişilemez / **Namecheap parking sayfası** dönüyor | DNS nameserver ayarı **"Custom DNS"e** dönmüş olabilir (parking zone; A-kayıtları doğru olsa bile Custom-DNS'te UYGULANMAZ). Namecheap → Domain → Nameservers'ı **"Namecheap BasicDNS"e** çevir → Advanced-DNS A-kayıtları (`@`/`www` → `167.233.78.127`) tekrar geçerli olur. Tanı: `dig +short restoranpos.org` parking-IP dönerse önce nameserver-TİPİNİ kontrol et. A-kayıtlarına DOKUNMA (zaten doğru). Kayıt: S99 (2026-07-18) kesintisi. |

### 9.1 Log düzeni — hangi hata nerede (2026-11-03 ölçümü)

⚠️ **`pos-api-error.log` UYGULAMA HATASI İÇERMEZ.** Prod'da pino **stdout**'a yazar; `error.log` yalnız ham **stderr** dökümü alır. Ölçüldü: tüm geçmişte `error.log` içinde pino `level:50` satırı **0**, uygulama seviyesindeki 18 hata kaydının **hepsi** `out.log`'ta. `error.log`'a bakıp "hata log'u temiz" demek **kördür** — bu tuzağa S145'te düşüldü ve bir chip 20 gün açık kaldı.

| Dosya | İçerik |
|---|---|
| `/root/.pm2/logs/pos-api-out*.log` | **Uygulama log'u** — pino JSON. Hatalar (`level:50`), uyarılar (`level:40`), açılış satırları, iş kayıtları. **Hata aramak için burası.** ⚠️ 2026-11-03'ten beri günlük dönüyor: `pos-api-out.log` = bugün, `pos-api-out__<tarih>.log` = geçmiş. **`*` olmadan arama yaparsan yalnız bugünü görürsün.** |
| `/root/.pm2/logs/pos-api-error.log` | Ham stderr: yakalanmamış stack'ler, sürücü dökümleri. Örnek: 2026-10-16'da `unattended-upgrades` Postgres'i yeniden başlatınca düşen 776 satırlık `57P01` havuz dökümü (kaynağı ve 2026-11-03'teki pencere değişikliği: **§9.2**). Burada bir şey olması uygulama hatası demek **değil**; olmaması temiz demek **değil**. |

🔴 **2026-11-03'ten beri log'lar DÖNÜYOR — tek dosyaya bakmak artık ikinci bir körlük kaynağı.** `pm2-logrotate` günlük döndürdüğü için `pos-api-out.log` yalnız **bugünü** tutar; geçmiş `pos-api-out__<tarih>.log` dosyalarındadır. Kurulum anında ölçüldü: glob'la **18** `level:50` satırı görünüyor, yalnız canlı dosyaya bakınca **0**. Yani eski reçete bugünden sonra "hata log'u temiz" diye **yanlış** cevap verirdi — `error.log` tuzağının birebir aynısı, yeni kılıkta. **Her aramada `*` kullan.**

```bash
# Uygulama hatalarını ara (DOĞRU yol — donmus dosyalar DAHIL):
grep -h '"level":50' /root/.pm2/logs/pos-api-out*.log | tail -20

# Uyarılar:
grep -h '"level":40' /root/.pm2/logs/pos-api-out*.log | tail -20

# Belirli bir güne bak:
grep -h '^2026-10-19' /root/.pm2/logs/pos-api-out*.log | grep '"level":50'

# Sıkıştırılmış dosya da varsa (compress açılırsa) ikisini birlikte tara:
zgrep -h '"level":50' /root/.pm2/logs/pos-api-out*.log /root/.pm2/logs/pos-api-out*.log.gz 2>/dev/null | tail -20
```

`pm2 logs pos-api --nostream` ikisini **birleştirip** gösterir; dosyaya doğrudan bakarken yukarıdaki ayrım geçerlidir.

#### Saklama süresi — **90 gün, as-built** (2026-11-03'te canlıya alındı)

| | Durum |
|---|---|
| `pm2-logrotate` modülü | ✅ **KURULU** — v3.0.0, `online` |
| Ayarlar | `max_size 10M` · `retain 90` · `compress true` · `rotateInterval 0 0 * * *` · `workerInterval 30` |
| Sonuç | Günlük dönüş; geçmiş `pos-api-out__<tarih>.log` dosyalarında, **90 dosya** tutulur |
| Kurulum anındaki devir | `pos-api-out__2026-11-03_07-25-37.log` (700 KB) + `pos-api-error__...` (168 KB); canlı dosyalar 0'a indi |
| `pos-api` yeniden başlaması | **YOK** — restart sayacı kurulum öncesi ve sonrası **222**. Oturum kaybı olmadı, web 200 · api 200. |
| Disk | 38 GB'ın 6.0 GB'ı dolu (%17) |

**Geri alma (tek komut):** `pm2 uninstall pm2-logrotate` — modül ayrı bir süreç, `pos-api`'ye dokunmaz.

Kurulum sırasında ampirik olarak çıkan **iki tuzak** (ikisi de tahminle değil koşturarak bulundu):

- 🔴 **`pm2 trigger pm2-logrotate rotate` YOK.** *"Not any process has received a command"* döner; modül böyle bir eylem sunmuyor. Dönüşü gerçek mekanizmayla sınamak gerekir: `max_size`'ı geçici olarak `50K` yap → `workerInterval` (30 sn) kadar bekle → dosyaların döndüğünü gör → `max_size`'ı `10M`'ye geri al.
- ⚠️ **`compress true` ayarlanıyor ama `.gz` üretmedi.** Dönen dosyalar düz `.log` kaldı; modülün kendi log'u da `"...__<tarih>.log" has been created` diyor. `module_conf.json`'da değer **string** `"true"` olarak duruyor (`rotateModule` ise gerçek boolean). Bu hacimde **önemsiz** — 7 KB/gün × 90 gün ≈ 630 KB — o yüzden peşine düşülmedi, ama "sıkıştırılıyor" diye **varsayılmamalı**. Arama reçetelerinde `zgrep` satırı yine de duruyor; ileride `.gz` çıkarsa o da taranır.

**Önceki as-built (2026-10-19 → 2026-11-03):** modül kurulu değildi, sistem `logrotate` kuralı yoktu, log'lar 2026-07-04'ten beri hiç dönmüyordu (`out.log` 700 KB · `error.log` 168 KB, ~122 günde 868 KB).

⚠️ **Risk disk değil** — büyüme ~7 KB/gün, diskin dolması için on yıllar gerekir. Log'un **içeriği** sayıldı (2026-11-03):

| Ölçüm | Sonuç |
|---|---|
| Toplam satır | 2 745 |
| `tenantId` taşıyan satır | 1 537 — **1 535'i `caller_id.incoming.emitted`** (`level:30`) |
| `userId` taşıyan satır | **0** |
| `level:50` (hata) satırı | 18 — **hiçbirinde** `tenantId`/`userId` yok |
| Telefon numarası | **YOK** — caller_id satırının alanları yalnız `tenantId` · `callLogId` · `stationUserId` (CLAUDE.md "Caller ID verisini log'lamak yasak" kuralı tutuyor) |

🔴 **Bu bölümün önceki dayanağı yanlıştı.** Metin *"`#746`'dan beri 5xx log satırında `tenantId` ve `userId` var"* diyordu. **Kod için doğru, prod'da üretilmiş satır sayısı sıfır:** son `level:50` **27 Eylül**, `#746` ise **17 Ekim**'de deploy edildi → zenginleştirme hiç tetiklenmedi. Log'daki tek kişisel-veri bağı aslında **caller_id akışı** ve bölüm ondan hiç söz etmiyordu. *(Ders: doküman envanteri bayatlar — karar almadan önce koddan ve prod'dan yeniden say.)*

✅ **Müşteri telefonunun efektif saklama süresi zaten 30 gün — tanımlı VE prod'da çalışıyor.** `apps/api/src/cron/ttl-cleanup.ts` → `CALL_LOG_RETENTION_DAYS = 30` (KVKK §13.2.A). Prod'da doğrulandı (2026-11-03), pozitif + negatif kontrol birlikte:

| Kontrol | Sonuç |
|---|---|
| `call_logs` satır sayısı | 225, **en eski tam 30 gün** önce → purge koşuyor |
| 7 Tem log satırının `callLogId`'si DB'de | **0 satır** → numaraya çözülemez |
| 2 Kas log satırının `callLogId`'si DB'de | **1 satır** → bağ taze olduğunda gerçek (pozitif kontrol) |

Yani **30 günden eski bir log satırı fiilen anonimdir** — `callLogId` silinmiş bir satırı gösterir, telefon numarası ondan geri getirilemez. Süresiz kalan şey müşteri verisi değil, **personel etkinliği metaverisi**: hangi istasyon kullanıcısı ne zaman çağrı karşıladı (7 Tem'den beri 1 535 olay). **Politika boşluğu buradaydı; 90 günlük pencere ona sınır koydu.**

**Kıyas — asimetri aslında TERS yönde doğru.** nginx access log'u **gerçek IP** tutar ve onu silen bir DB işi yoktur → oradaki `daily`, `rotate 14` kısa pencere **yerinde**. PM2 `out.log` ise doğrudan PII tutmaz ve projenin **tek teşhis geçmişidir**. Pm2'yi nginx'in 14 gününe hizalamak müşteri verisini **hiç** daha iyi korumaz (tavanı DB purge'ü koyuyor), karşılığında teşhis gücünü yok eder.

**✅ KARAR: 90 gün** (ürün sahibi, 2026-11-03) — **uygulandı**, kurulan komutlar:

```bash
pm2 install pm2-logrotate
pm2 set pm2-logrotate:max_size 10M
pm2 set pm2-logrotate:retain 90          # nginx'in 14'ü DEĞİL — gerekçe yukarıda
pm2 set pm2-logrotate:compress true      # ⚠️ .gz üretmedi, yukarıdaki tuzak notu
pm2 set pm2-logrotate:rotateInterval '0 0 * * *'
```

**90 gün neden:** DB'nin 30 günlük tavanının rahatça ötesinde kalır (teşhis için gereken "geçen aya bak" penceresi korunur), o güne kadar **tanımsız** olan personel-metaveri saklamasına ilk kez sınır koyar, dosya büyümesini hijyen olarak kapatır. S145'teki `23514` teşhisi log'un 4 Temmuz'a kadar gitmesi sayesinde kapandı; 14 gün olsaydı kapanamazdı (nginx tarafında tam olarak bu yaşandı — route atfı için gereken Eylül kayıtları silinmişti).

Reddedilen alternatifler kayda geçsin: **30 gün** (DB ile hizalı — tek sayı akılda kalır ama "geçen ay şöyleydi" karşılaştırması kaybolur) ve **14 gün** (nginx ile hizalı — müşteri verisini daha iyi korumaz, teşhis geçmişinin çoğunu siler).

**Doğrulama — gece koşumunu BEKLEMEDİK.** Zamanlanmış işi kurup sabahı beklemek, çalışıp çalışmadığını bilmeden geçen bir gece demektir. Dönüş aynı dakika gerçek mekanizmayla sınandı (`max_size` geçici `50K`, 30 sn bekle, geri `10M`) ve döndüğü görüldü; `pos-api` restart sayacı **222**'de kaldı, web 200 · api 200. Tekrar sınamak gerekirse:

```bash
# Donusun gerceklestigini kanitla (trigger YOK, mekanizmayi kullan):
pm2 set pm2-logrotate:max_size 50K && sleep 40 \
  && ls -lh /root/.pm2/logs/ && pm2 set pm2-logrotate:max_size 10M

# Ayarlari ve API'yi dogrula:
cat /root/.pm2/module_conf.json
curl -s -o /dev/null -w '%{http_code}\n' https://restoranpos.org/api/health
```

---

### 9.2 Otomatik paket güncellemesi — pencere 04:00 TR'ye taşındı (as-built, 2026-11-03)

**Sunucunun saat dilimi UTC'dir.** Türkiye = UTC+3; aşağıdaki her saat bu çevrimle okunur.

`unattended-upgrades` kurulu ve **kalması isteniyor** — internete açık bir sunucuda güvenlik yamaları günlük akmalı. Sorun yamaların kendisi değil, **ne zaman** uygulandığıydı.

| | Önce | Sonra |
|---|---|---|
| `OnCalendar` | `*-*-* 6:00` (dağıtım varsayılanı) | `*-*-* 1:00` |
| `RandomizedDelaySec` | 60 dk | 30 dk |
| Etkin pencere | **09:00–10:00 TR** | **04:00–04:30 TR** |
| Sonraki koşum (ölçüldü) | Çar 2026-11-04 06:16:35 UTC | Çar 2026-11-04 **01:19:08 UTC** |

**Korelasyon tahmin değil, ölçüldü.** Postgres sürecinin başlama zamanı `Sun Oct 25 06:40:44 UTC` = **09:40 TR** — eski pencerenin tam içinde. S145/S146/S147'de "Postgres ~09:30 TR'de kendiliğinden yeniden başladı" diye not düşülen 16/22/25 Ekim olaylarının kaynağı bu timer'dı. `pos-api-error.log`'daki 776 satırlık `57P01` havuz dökümü de aynı olayın izidir (§9.1 tablosu).

⚠️ **Yama hâlâ servisi yeniden başlatabilir, sadece artık ölü saatte.** `Unattended-Upgrade::Automatic-Reboot` **ayarlanmamış** → sunucu yeniden başlamıyor, yalnız paketi güncellenen servis (Postgres) yeniden başlıyor. Bugüne kadarki üç olayda `pos-api` hiç düşmedi (restart sayacı sabit kaldı) ve sipariş kaybı olmadı; havuz kendini toparladı.

```bash
# /etc/systemd/system/apt-daily-upgrade.timer.d/override.conf
[Timer]
OnCalendar=
OnCalendar=*-*-* 1:00
RandomizedDelaySec=30m
```

🔴 **Boş `OnCalendar=` satırı ATLANMAZ.** systemd'de `OnCalendar` **birikimli** bir listedir: boş atama olmadan yeni satır eskisini değiştirmez, **yanına eklenir** ve timer hem 01:00'de hem 06:00'da koşar — yani sorun çözülmüş görünür, aslında eski pencere yerinde kalır. Doğrulaması tek komut; çıktıda **tek** bir girdi görmelisin:

```bash
systemctl show apt-daily-upgrade.timer -p TimersCalendar -p RandomizedDelayUSec
systemctl list-timers apt-daily-upgrade.timer --all   # NEXT sutunu 01:00-01:30 UTC olmali
```

**Geri alma:** `rm /etc/systemd/system/apt-daily-upgrade.timer.d/override.conf && systemctl daemon-reload && systemctl restart apt-daily-upgrade.timer`

**Dokunulmadı:** `apt-daily.timer` (ayrı birim, günde iki kez paket listesi yeniler). Servis yeniden başlatmaz ve `APT::Periodic::Download-Upgradeable-Packages "0"` olduğu için indirme de yapmaz → yerinde bırakıldı.

---

### 10.1 `/auth/*` rate-limit — kurtarma ve izleme (ADR-002 Amd8, K7/K8)

Üç kova var (hepsi **bellek-içi**, `apps/api/src/routes/auth.ts`):

| Kova | Kapsam | Tavan |
|---|---|---|
| `authBaselineLimiter` | tüm `/auth/*`, **var olmayan yollar dahil**, per-IP | 60 / dk |
| `loginStrictLimiter` | `/login`, **IP + e-posta**, yalnız BAŞARISIZ | 5 / 15 dk |
| `loginVolumeLimiter` | `/login`, per-IP, yalnız BAŞARISIZ | 30 / 15 dk |

**🚑 Personel giriş yapamıyor / `429` alıyorsa — kurtarma TEK KOMUT:**

```bash
pm2 restart pos-api --time
```

Store bellek-içi olduğu için restart **tüm kovaları sıfırlar**. ⚠️ **Oturum kaybı YOK** — JWT ve refresh token'ları DB'de, restart onları etkilemez. Yani bu komut servis saatinde de güvenle koşulabilir.

**📈 K8 izleme — deploy sonrası ilk 7 gün (rollback ölçütü):**

**Deploy tarihi: 2026-10-11 09:08 UTC** (prod `64e45f0`, pm2 restart #215) → izleme penceresi 2026-10-18'e kadar.

> ✅ **K8 PENCERESİ KAPANDI — 2026-10-19 07:49 UTC. Rollback GEREKMEDİ.**
>
> **Sonuç:** 2026-10-11 → 2026-10-19 arası **10 ölçüm, hepsi `PASS`**, her birinde `restoran=0 diger=0 toplam=0`. Yani pencerede restoran IP'sinden **tek bir `429` bile doğmadı** — ölçüt "7 günde ≥2 olay"dı, gerçekleşen **0**. Kapanıştan hemen önce script elle de koşuldu (`--by-hour`): `RESTORAN IP 429: 0`, exit **0**, verdict `PASS`.
>
> **Yapılan:** `systemctl disable --now auth-429-watch.timer` → doğrulandı: `is-active` = `inactive`, `is-enabled` = `disabled`.
>
> ⚠️ **`auth-429-watch.service` BİRİMİ SİLİNMEDİ** — yalnız günlük timer durdu. Şüphe duyulan herhangi bir anda yukarıdaki elle koşum komutları aynen çalışır; `/auth/*` kilitlenmesi bildirilirse önce o script koşulur, sonra `pm2 restart pos-api`.
>
> ⚠️ **Tarihsel not:** ölçümün penceresi `/var/log/nginx/access.log*` ile sınırlıdır ve **logrotate 14 gün** tutar. Yani bu pencerenin ham kanıtı 2026-11-02 civarında silinir; kalıcı kayıt `/var/log/restoran-pos/auth-429-watch.log` ve bu paragraftır.

Ölçüm otomatik: `auth-429-watch.timer` her gün 06:00 UTC'de koşar ve `/var/log/restoran-pos/auth-429-watch.log`'a tek satır ekler. Elle koşmak / ara bakmak için:

```bash
set -a; . /etc/restoran-pos/auth-429-watch.env; set +a                # RESTAURANT_IPS gerekir
/opt/restoran-pos/apps/api/scripts/ops/auth-429-watch.sh --by-hour   # rapor + verdict (PASS=0, ALERT=1)
cat /var/log/restoran-pos/auth-429-watch.log                         # 7 günlük kayıt
systemctl list-timers auth-429-watch.timer                           # timer canlı mı
```

Script'in yaptığı iş, önceki düz `grep -c '" 429 '` sayımının **ayrıştırılmış** hâli — çünkü toplam sayı tek başına ölçüt değil:

- Deploy öncesi taban değer: **0** (2026-10-01→10-10 ölçümü).
- **Restoranın kendi IP'sinden** (başarılı `/auth/login` 200'lerinin 6/6'sı ve `refresh` 200'lerinin 503'ü tek bir baskın adresten) servis saatinde **≥1** `429` → derhal `pm2 restart pos-api` + tavanları yeniden değerlendir. Script bunu `RESTORAN IP 429` satırında verir.
  - ⚠️ **Adres repo'da TUTULMAZ** (repo public; işletmenin internet bağlantısını ifşa eder). Sunucuda `/etc/restoran-pos/auth-429-watch.env` (600) içinde: `RESTAURANT_IPS="<ip>"`. Script env'i okur, tanımsızsa **sessiz 0 dönmez** — anlamlı hatayla `exit 3` verir. Elle koşumda: `--only-ip <ip>`.
- **7 günde ≥2** böyle olay → PR geri alınır.
- Dış IP'lerden gelen `429` **beklenen sonuçtur**, ölçüt değildir (ölçümde 10 günde 88 adet `POST /auth/signin` taraması vardı) — script bunu ayrı `diger IP 429` satırında tutar.

⚠️ **ALERT geldiğinde İLK sorulacak soru — geliştirme makinesi aynı IP'den çıkıyor.** S140'ta ölçüldü: deploy doğrulamasında dev makinesinden atılan 65 istek (60×404 + 5×429) access log'da **restoranın IP'si olarak** göründü. Yani buradan prod'a atılan her `/auth/*` denemesi ölçütü **yanlış tetikler**. ALERT'te sırayla: (1) `--by-hour` ile saati al, (2) o saatte prod'a kasıtlı istek atılıp atılmadığını teyit et, (3) kasıtlı testse `--exclude <yol>` ile ele. S140'ın doğrulama probe'u `/api/auth/__ratelimit-probe` yolu üzerinden script'te **zaten varsayılan olarak elenir**; ham sayım için `--no-exclude`.

⚠️ **Kapsam sınırı:** personel yalnız restoran ağından değil **hücresel bağlantıdan da** giriyor (ölçüm: baskın IP dışındaki adreslerden 116 başarılı `refresh`). Tek bir hücresel cihaz kilitlenirse bu grep onu **göstermez** — kanal kullanıcı bildirimidir.

<details>
<summary><b>as-built: <code>auth-429-watch</code> systemd birimleri</b> (repo'da versiyonlanmaz — pg-backup emsali, S140'ta kuruldu)</summary>

`/etc/systemd/system/auth-429-watch.service`:

```ini
[Unit]
Description=Restoran POS /auth/* 429 izlemesi (ADR-002 Amd8 K8)
After=nginx.service

[Service]
Type=oneshot
User=root
EnvironmentFile=/etc/restoran-pos/auth-429-watch.env
ExecStart=/opt/restoran-pos/apps/api/scripts/ops/auth-429-watch.sh --append
# Script ALERT'te exit 1 döner; bu birim için başarısızlık DEĞİL (ölçüm yapıldı demek).
# exit 2 = 429 görülmedi ama okunamayan günlük satırı var; bu da ölçüm sonucudur.
# exit 3 = RESTAURANT_IPS tanımsız: hiçbir şey ölçülmedi, birim BAŞARISIZ görünmeli (listede yok).
SuccessExitStatus=0 1 2
```

`/etc/systemd/system/auth-429-watch.timer`:

```ini
[Unit]
Description=Gunluk /auth/* 429 izleme anlik goruntusu

[Timer]
OnCalendar=*-*-* 06:00:00
Persistent=true
RandomizedDelaySec=300

[Install]
WantedBy=timers.target
```

```bash
sudo systemctl daemon-reload && sudo systemctl enable --now auth-429-watch.timer
```

`root` olarak koşuyor çünkü `/var/log/nginx/access.log*` okuması ve `/var/log/restoran-pos/`'a yazması gerekiyor. **Yeni veri toplamıyor** — Nginx'in 14 gün zaten tuttuğu satırları sayıyor, snapshot log'una yalnız **sayı** yazıyor (IP yazmıyor; KVKK açısından ek toplama yok).

🔒 **Script root koşuyor ve girdisi saldırgan kontrolünde** — S140 güvenlik kapısı burada **kritik bir root-RCE** buldu ve kapattı. Script'in başındaki §GÜVENLİK bloğundaki iki kural (**K-A:** log verisi hiçbir harici komuta geçmez · **K-B:** alan konumuna (`$4`/`$7`) güvenilmez, regex + biçim doğrulaması) **bozulmamalı**. Prod'da ampirik: Nginx `$remote_user`'ı `Authorization: Basic`'ten auth_basic kapalıyken de doldurur, boşluk içerebilir (alan kayması) ve `$ ( ) \`` karakterlerini **kaçırmaz** — yani log satırı kabuğa giderse uzaktan kod çalıştırılır.

🧹 **Pencere kapanınca (2026-10-18):** `sudo systemctl disable --now auth-429-watch.timer`. Artık-root-timer bırakma.

</details>

🔒 **Bozulmaması gereken iki dış koşul** (kodda değil, altyapıda):
1. Nginx `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for` **kalmalı**. `$http_x_forwarded_for`'a çevrilirse istemci kendi IP'sini uydurur ve **üç kova da anlamsızlaşır**.
2. API süreci `*:3001` dinliyor (yalnız loopback değil) → Nginx'i atlayan doğrudan erişim aynı sonucu doğurur. Koruma **ufw**'den geliyor: `ufw status` → yalnız `OpenSSH`, `80/tcp`, `443/tcp` açık olmalı. 3001 dışarı açılırsa rate-limit bypass edilebilir.

### 10.2 Çoklu-tenant tenant çözümü — Faz 1 deploy (ADR-042)

**Ne değişiyor:** giriş artık tenant'ı **işletme kodundan** (`tenants.slug`) çözüyor; refresh token kendini tanımlıyor (`rt1_<32hex tenant>_<secret>`). Alan **opsiyonel** — göndermeyen istemci `TENANT_ID`'deki varsayılan tenant'a düşer.

**Sıra bağlayıcı:**

| Adım | İş | Pencere |
|---|---|---|
| 0 | `SELECT id, slug FROM tenants;` → slug biçime uyuyor mu, `TENANT_ID` ile id eşleşiyor mu | ✅ 2026-10-13'te yapıldı: `dilan-pide`, uyuyor, **UPDATE gerekmedi** |
| 1 | **Mig 068** (`tenants_slug_format` CHECK) | **Kapalı restoran ŞART DEĞİL.** Ama `tenants` sıcak yolda okunuyor (giriş **ve fiş kuyruğa atma**) ve `AccessExclusiveLock` koşumun COMMIT'ine kadar tutulur → en kötü hâl ≤3 sn giriş+baskı duraklaması. **19:00-22:00 zirvesinde koşma.** Koşumda yalnız 068 olsun (prod head 067 mi, doğrula) |
| 2 | **API deploy** | 🔴 **RESTORAN KAPALIYKEN.** Fail-closed: dört çağrı noktasından biri yanlış tenant çözerse hata **sessizdir** (force-RLS'te context'siz SELECT 0 satır döner, fırlatmaz) → giriş 401, rotasyon 401, açık oturumlar 30 dk içinde düşer |
| 3 | **[USER] duman testi — gerçek tarayıcı + gerçek telefon** | Aşağıdaki beş madde |
| 4 | İstemciler (web + mobil) | Ayrı PR'lar; mobil **EAS Update OTA** yeter (JS-only) |
| 5 | Guard dönüşümü + rate-limit slug kanonikleştirmesi | — |
| 6 | **Ancak bundan sonra** ikinci tenant | Adım 4 inmeden açılırsa o şubenin personeli varsayılan tenant'a düşer → **yanıltıcı** "e-posta veya şifre hatalı" |

**Adım 3 — duman testi (200 yanıtı TEK BAŞINA kanıt değildir):**
1. İşletme kodu **boş** → giriş 200
2. İşletme kodu **doğru** (`dilan-pide`) → giriş 200
3. Sayfa yenile (rotasyon) → oturum **düşmüyor**
4. Çıkış → DB'de **sayarak** doğrula:
   `SELECT revoked_reason, count(*) FROM refresh_tokens WHERE revoked_at > now() - interval '5 min' GROUP BY 1;` → `logout` görünmeli
5. **App Store'daki GÜNCELLENMEMİŞ** mobil sürümle giriş + yenileme → çalışmalı (geriye uyumluluk)

**Geri alma:** `git revert` + redeploy. Önekli olarak dağıtılmış token'lar eski kodda öneksiz sanılıp varsayılan tenant'ta aranır ve hash'leri **orada vardır** (tenant tek) → **oturumlar düşmez**. Mig 068 geri alma gerektirmez; gerekirse:
`ALTER TABLE public.tenants DROP CONSTRAINT IF EXISTS tenants_slug_format;`
⚠️ Bu bedelsizlik **yalnız ikinci tenant yaratılmadan önce** geçerlidir.

**İzleme (K4(iv)) — legacy yolun boşaldığını ÖLÇEREK bilmek için:**
```bash
pm2 logs pos-api --nostream --lines 2000 | grep -c 'auth.login.without_slug'
pm2 logs pos-api --nostream --lines 2000 | grep -c 'auth.refresh.legacy_unprefixed'
```
Sayaçlar yalnız **başarılı** giriş / **biçim-geçerli** öneksiz token'da yazılır (bot gürültüsü sayılmaz). Token ömrü azami **37 gün**; ikisi de sıfırlanınca varsayılan-tenant fallback'i kapatılabilir.

---

### 10.3 Demo tenant açma — Faz 2 (ADR-043)

**Ne yapılır:** canlı tenant'a dokunmadan, prod DB'sinde ikinci bir tenant (`slug=demo`) + jenerik katalog + mağaza incelemesi için `waiter` hesabı.

**Ön koşul:** ADR-042 Faz 1 adım 4 (web + mobil işletme kodu alanı) **prod'da olmalı** — indi: 2026-10-16. Yoksa demo personeli varsayılan tenant'a düşer ve yanıltıcı "e-posta veya şifre hatalı" alır.

**Sıra:**

```bash
cd /srv/restoran-pos/current/apps/api           # canlı sürüm (ADR-047, 24 Kas'tan beri) — /opt ESKİ kod
set -a; . /etc/restoran-pos/api.env; set +a    # TENANT_ID + DATABASE_URL + NODE_ENV=production birlikte gelir
```

Bu `source` K5 bariyerinin dayanağı olan **`TENANT_ID`**'yi ve **`DATABASE_URL`**'ü (`app_tenant`, NOBYPASSRLS) getirir.

🔴 **İKİ ADIM İKİ FARKLI ROL İSTER — karıştırma:**

| Adım | Rol | Neden |
|---|---|---|
| **bootstrap** | **`migrator`** (`MIGRATOR_DATABASE_URL`, **zorunlu**) | `bootstrap-prod.ts` **`withTenant` kullanmaz**; `tenant_settings`, `users` ve `agents` force-RLS altında. ADR-054'ten beri (PR-2 #854) `DATABASE_URL`'e **düşmez** ve yanlış rolü **DB'ye yazmadan** reddeder; ayrıca mig `074`'ten sonra `app_tenant` `tenants`'a zaten yazamaz (`42501`) |
| **tohumlama** | **`app_tenant`** (`DATABASE_URL`) | Script her şeyi `withTenant` içinde yazar; `app_tenant` NOBYPASSRLS olduğu için bariyer atlansa bile DB ikinci ağ olur. `migrator` **BYPASSRLS**'tir, o bağlantıda tek savunma K5 kalır |

| Adım | Komut | Not |
|---|---|---|
| 1 | Koşum öncesi `COUNT(*)` kaydı: `areas · tables · categories · products · users` — **her iki tenant için** | Hasar tespitinin tek zemini. ⚠️ Sayımı **`sudo -u postgres psql`** ile yap (aşağıdaki doğrulama notu) |
| 2 | Bootstrap — **aşağıdaki "bootstrap satırı" bloğu** (`MIGRATOR_DATABASE_URL` önekli) | `ADMIN_PASSWORD` env ile. Tenant + `tenant_settings` + admin + **ilk `agents` satırı** kurar. **Bu adımda `migrator` şart** — başka rolle betik reddeder |
| 3 | `./node_modules/.bin/tsx scripts/seed-demo-tenant.ts --slug demo --dry-run` | Sourced `DATABASE_URL` ile (`app_tenant`). **Önce daima dry-run** — transaction gerçekten rollback eder |
| 4 | `./node_modules/.bin/tsx scripts/seed-demo-tenant.ts --slug demo` | `DEMO_WAITER_PASSWORD` env ile; satır **boşlukla** başlasın (`HISTCONTROL=ignorespace`) |
| 5 | Doğrulama (aşağıda) | |
| 6 | [USER] kimlikleri Play Console *App access* + App Store Connect *Sign-In Required* alanlarına girer | |
| 7 | **Ancak bundan sonra** canlı tenant'taki eski demo hesap devre dışı | ADR-043 K6 — ters sıra süren Play incelemesini **kırar** |

**Bootstrap satırı (adım 2 — ADR-054 K3, PR-2 #854'ten beri):** betik **yalnız** `MIGRATOR_DATABASE_URL`'le bağlanır; `DATABASE_URL` (`api.env`'de `app_tenant`) yedek olarak **kullanılmaz**. `migrator` parolası yalnız `/root/pos-secrets.env`'de durur (`PG_MIGRATOR_PASSWORD`, §12.2; kalıcı env'e yazılmaz, §3) → URL o dosyadan **alt kabukta** türetilir, parola ekrana ve komut geçmişine düşmez. Yukarıdaki `cd` + `source` yapılmış kabukta, `root` olarak (satır **boşlukla** başlasın — `ADMIN_PASSWORD` geçmişe düşmesin):

```bash
 ( set -a; . /root/pos-secrets.env; set +a
   MIGRATOR_DATABASE_URL="postgresql://migrator:${PG_MIGRATOR_PASSWORD}@127.0.0.1:5432/pos_prod" \
   ADMIN_PASSWORD='…' \
   ./node_modules/.bin/tsx scripts/bootstrap-prod.ts --tenant-name "Demo Restoran" --slug demo --admin-email … \
     --subscription complimentary --reason demo --operator ilhan )
```
`--dry-run` eklenirse aynı rol denetimi koşar, hiçbir şey yazılmaz. Başarıda `[bootstrap] tamam.` + `TENANT_ID=…` basılır.

**Ret mesajları** — üçü de `[bootstrap] reddedildi:` ile başlar, çıkış kodu `1`, **DB'ye hiçbir şey yazılmamıştır**:

| Mesaj | Anlamı | Yapılacak |
|---|---|---|
| `… MIGRATOR_DATABASE_URL tanımlı değil — veritabanına hiç bağlanılmadı.` | Önek unutuldu ya da alt kabuk dışında koşuldu. Betik DB'ye **bağlanmadı** | Yukarıdaki bloğu aynen koş |
| `… bağlı rol "app_tenant" BYPASSRLS değil — hiçbir şey yazılmadı.` | URL yanlış kullanıcıyı gösteriyor (çoğunlukla `DATABASE_URL` değeri kopyalandı). Bağlandı, rolü sordu, yazmadan çıktı | URL'deki kullanıcı `migrator` olmalı |
| `… bağlı rol "postgres" süper kullanıcı — production'da bootstrap yalnız migrator rolüyle koşar; hiçbir şey yazılmadı` | `NODE_ENV=production` iken süper kullanıcıyla bağlanıldı (ör. `sudo -u postgres` peer bağlantısı) | `migrator` ile koş. Süper kullanıcı yalnız dev/test'te kabul edilir |

**Şifreler:** her ikisi de env ile çalışma anında verilir; repoya/ADR'ye/commit'e/sohbete **yazılmaz** (ADR-031 Amd4 K8).

**Beklenen yan etki — arıza DEĞİL:** `tenants > 1` olunca API açılışında `tenant-resolution guard` bir `warn` basar (*"çok tenant + varsayılan-tenant fallback açık"*). Bu ADR-042 K4-iii'ün bilinçli sinyalidir, **susturulmaz**.

**Demo tenant fiş BASMAZ.** Bootstrap bir `agents` satırı yaratır (kayıt sırrını taşıyan tek aday — **iptal edilmez**, edilirse o tenant'ta bir daha hiçbir ajan kaydolamaz), ama register öneki **sunucu sabitiyle** karşılaştırdığı için demo ajanı bugün 401 alır. Bu `MIM-7b`'dir, gövdesi **Faz 3**.

**Doğrulama — 🔴 `sudo -u postgres psql` ile, sourced `app_tenant` bağlantısıyla DEĞİL:**

> ⚠️ **Bu bölümün kendisi "sessiz 0" tuzağına düşebilir.** Yukarıdaki `source` kabukta `app_tenant`'ı bıraktı. O rolle, `app.current_tenant_id` **ayarlanmadan** force-RLS tablolarına atılan sorgular, `WHERE tenant_id = '…'` yüklemi olsa bile **0 döndürür** — hem canlı hem demo için. Yani doğrulama "her şey 0" der ve hiçbir şeyi kanıtlamaz. Sayımları `postgres` süperuser'ı (BYPASSRLS) ile çalıştır; context'li kontrol etmek istersen alttaki ikinci bloğu kullan.

```bash
sudo -u postgres psql -d pos_prod
```
```sql
-- 1) iki tenant
SELECT id, slug FROM tenants WHERE deleted_at IS NULL;
-- 2) CANLI tenant bozulmadı mı — adım 1'deki sayılarla karşılaştır
SELECT count(*) FROM orders   WHERE tenant_id = '<canli>';   -- küçülmemeli
SELECT count(*) FROM products WHERE tenant_id = '<canli>';   -- 98
-- 3) demo doğru dolu mu
SELECT count(*) FROM tables   WHERE tenant_id = '<demo>';    -- 10
SELECT count(*) FROM products WHERE tenant_id = '<demo>';    -- 15
```

**RLS'in gerçekten izole ettiğini görmek istersen** (süperuser değil, uygulamanın rolüyle) — her sorgu kendi transaction'ında ve context'li olmalı:
```sql
BEGIN;
  SET LOCAL ROLE app_tenant;
  SELECT set_config('app.current_tenant_id', '<demo>', true);
  SELECT count(*) FROM products;                 -- 15  (kendi verisi: akıl sağlığı)
  SELECT count(*) FROM orders;                   -- 0   (canlının siparişleri GÖRÜNMEMELİ)
COMMIT;
```
⚠️ `SET LOCAL ROLE` **transaction dışında etkisizdir** — `BEGIN` olmadan koşarsan sahte-yeşil alırsın.

⚠️ **"0 gördüm" tek başına kanıt değildir** — yanlış/eksik tenant context'i de 0 döndürür. Her "0" iddiasının yanında **kendi tenant'ının satır sayısı > 0** doğrulanır; ikisi birlikte kanıttır.

**[USER] duman testi:** işletme kodu `demo` + demo garson ile **gerçek telefondan** giriş → yalnız demo masalar, gerçek adisyon/müşteri **yok**; ardından işletme kodu `dilan-pide` ile giriş → canlı sistem normal.

#### 🔴 Acil geri alma

**PITR/yedekten dönüş bu iş için YOL DEĞİLDİR.** Script mevcut hiçbir satırı değiştirmez ve tek transaction'da koşar → **başarısız koşum iz bırakmaz**, geri alınacak bir şey olmaz. Geri alma yalnız **yanlış tenant'a yazıldıysa** gündeme gelir (K5 bariyeri bunu kapatır; bariyer sökülmüş bir sürümle koşulduysa geçerlidir).

Hasar **numaralanabilir**: `tenant_id` + `created_at` penceresi + bilinen doğal anahtarlar (2 bölge / 10 masa / 4 kategori / 15 ürün, adları script'te sabit).

Düzeltme **silme değil soft-delete** (K4 ile uyumlu):
```sql
UPDATE products   SET deleted_at = now() WHERE tenant_id = '<canli>' AND name IN (...) AND deleted_at IS NULL;
UPDATE categories SET deleted_at = now() WHERE tenant_id = '<canli>' AND name IN (...) AND deleted_at IS NULL;
UPDATE tables     SET deleted_at = now() WHERE tenant_id = '<canli>' AND code IN (...) AND deleted_at IS NULL;
UPDATE areas      SET deleted_at = now() WHERE tenant_id = '<canli>' AND name IN (...) AND deleted_at IS NULL;
```

İki tuzak, ikisi de yazılı olmalı:
- ⚠️ **`tables` soft-delete'i kodu SERBEST BIRAKMAZ** — `UNIQUE (tenant_id, code)` **kısmi değildir**. Yani o masa kodu bir daha kullanılamaz; gerçek masa o kodu istiyorsa kod elle değiştirilmelidir.
- ⚠️ **`users`'ta `deleted_at` kolonu YOK** (mig 018 hard-delete). Yanlış tenant'a bir demo garson yazıldıysa tek yol **şifre rotasyonu** veya elle `DELETE`.

### 10.4 Ajan tenant çözümü + kayıt anahtarı rotasyonu — Faz 3 (ADR-044)

🔴 **Dört dalga, sıra BAĞLAYICI: A → B → C → D.** Üç PR (`main`'de) tek pencerede iner; ayrı inişler dükkanı üç kez kapatırdı.

> ✅ **DALGA A İNDİ — 2026-11-14 10:58 UTC** (prod `04bb1ef` → `2c6045c`, migration head `068` → **`071`**, üçü tek transaction'da).
>
> ⚠️ **Ön koşul sapması, kayda geçsin:** tablo "restoran **KAPALI**" diyor; deploy **servis saatinde** (TR 13:58) indi, **ürün sahibinin açık talimatıyla**. Risk ölçülerek alındı: o anda **0 açık adisyon** vardı ve son sipariş 25 dk öncesindeydi. Sonuç sorunsuz, ama bu **emsal değildir** — Dalga D'nin "kapalı" koşulu rotasyon fail-closed olduğu için **esnetilemez**.
>
> **Alınan kabul kanıtları:** üç yazıcı restart'tan **8 sn** sonra `last_seen_at` taze (legacy `pk_` dalında akmaya devam etti — kabul ölçütünün kendisi) · `agent_registration_keys` **0 satır** · `agents.agent_version` **NULL** (ajan 0.0.4, sürüm yazımı B'yi bekler) · token'sız 5 route **5/5 401, hiç 500 yok** · 502 yalnız `10:58:31-32`'de **8 adet**, sonrası sıfır · `out.log`'da yeni hata yok · `index.html` `no-cache` + olmayan asset `404`. Yedek deploy ÖNCESİ: `Result=success`, `pos_prod-20261114-105731.dump.age`.
>
> > ✅ **DALGA B İNDİ — 2026-11-14 ~16:05 TR** (dükkan PC'si `DESKTOP-12RF81K`, yönetici PowerShell).
>
> **Yordam birebir script'le yapıldı:** `update-agents.ps1 -NewExe … -ExpectedVersion 0.0.5` — önce `-DryRun`, sonra gerçeği. Üç servis **nssm** ile sarılı ve üçü **aynı** `C:\Program Files\Restoran POS\Print Agent\print-agent.exe` dosyasını çalıştırıyor (kayıt defterinden doğrulandı) → ADR-044 K5'in düzeltilmiş hâli **pratikte teyit edildi**. Sıra: IZGARA → FIRIN(win32) → KASA.
>
> ⚠️ **Ön koşul eksikti, kayda geçsin:** reçete *"ajan 0.0.5"* diyor ama **0.0.5 exe'si derlenmemişti** — depodaki artefakt 21 Tem tarihliydi. `pnpm build && pnpm build:exe` ile derlendi; **sürümü kanıtlanmadan kurulmadı** (hem dizüstünde hem dükkan PC'sinde ulaşılamaz bir API adresine yönlendirilip boot log'u okundu → `başlatıldı v0.0.5`, canlıya dokunmadan). Sonraki dalgalarda bu adım reçeteye dahil sayılmalı.
>
> **Alınan kabul kanıtları:** kurulu SHA256 `8DF8A79F…` ≠ yeni `9E1FC9B8…` (gerçekten değişti) · yedek `print-agent.exe.bak` alındı · kopyalama SHA256 ile doğrulandı · **sunucu tarafı kanıt: üç `agents` satırının üçünde de `agent_version='0.0.5'`, hepsi ~17 sn içinde görüldü** — bu kolona yalnız BAŞARILI kimlik doğrulaması yazar, yani zincirin tamamı çalışıyor · `out.log`'da yeni hata yok · 401 zinciri temiz. Pencere: 0 açık adisyon, son sipariş 57 dk önce, **baskı kuyruğunda 0 bekleyen/0 basılan iş**.
>
> ✅ **`PRINT_AGENT_EXPECTED_VERSION=0.0.5` B'den SONRA yazıldı** (plan iyileştirmesi uygulandı → "üç kartta birden bayat rozeti" penceresi hiç oluşmadı). `/etc/restoran-pos/api.env` satır 14; yedek `api.env.bak-20261114-131023`. ⚠️ Ortam dosyası `run-api.sh` içinde `set -a; source …` ile yükleniyor → **`pm2 restart` yeterli, `--update-env` gerekmez**; yine de kanıt `/proc/<pid>/environ` okunarak alındı.
>
> ⏳ **Kalan [USER]:** kağıt testi (yazıcı yönetim ekranında sürüm satırı + bir mutfak, bir kasa fişi). **Sırada D** (canlı rotasyon, restoran KAPALI — bu koşul esnetilemez).
>
> ✅ **DALGA C KANITLANDI — 2026-11-15 06:19 UTC** (prod `80dc225`, demo tenant; canlı baskı yoluna dokunulmadı).
>
> **Sır disiplini:** anahtar üretimi + bütün curl'ler sunucuda **tek bir betikte** koştu; anahtar ve jeton yalnız kabuk değişkeninde durdu, istek gövdesine stdin'den verildi (süreç listesinde görünmez), betik sonunda `unset` edildi. Hiçbir terminale, log'a ya da sohbete düşmedi.
>
> **Alınan kabul kanıtları:** `rotate-agent-key.ts` demo için `pk2_<demo uuid>_<sır>` üretti (69 karakter) · `POST /agent/register` **200** · `GET /jobs/next?wait=0` **204** · demo sırrı + **canlı** tenant uuid'si → **401** `AUTH_INVALID_CREDENTIALS` · negatif kontrol (demo uuid + rastgele aynı uzunlukta sır) → **401** · `agents` satırı demo tenant'ta, `registration_key_id` = üretilen anahtarın id'si (`fe00e4e4…`) **birebir** · aynı fingerprint canlı tenant'ta **0 satır** · canlı üç ajanın `last_seen_at`'i önce/sonra **aynı**, canlı `agent_registration_keys` **0**.
>
> ⚠️ **Kabul ölçütünün yarısı bugün ifade EDİLEMEZ — Dalga D'ye taşındı:** ADR'nin "iki yönlü çapraz 401"inin ikinci yönü (*canlı anahtar demo'da 401*) için canlı tenant'ın bir `pk2_` anahtarı gerekir; o ancak Dalga D'de üretilir. Legacy `pk_` dalı tenant'ı sunucu sabitinden (`deps.tenantId`) aldığı için demo'ya yöneltilemez bile. → **Dalga D'nin kabul listesine eklendi:** rotasyondan hemen sonra canlı sır + **demo** uuid'si → **401**.
>
> 🔴 **Dalga C, Dalga D'yi riske atan bir betik hatası buldu (düzeltildi, bkz. aşağıdaki D yordamı notu):** `rotate-agent-key.ts` her koşumun sonunda havuzu iki kez kapatıyordu → **başarılı rotasyon** `HATA: Called end on pool more than once` ve çıkış kodu **1** ile bitiyordu; başarısız koşumda ise **asıl hata bu mesajın altında kayboluyordu**. Testler `rotateAgentKey()` fonksiyonunu çağırdığı için `main()`'deki bu kusuru göremiyordu. ([[feedback_ops_script_execute_not_review]] — betik okunarak değil ÇALIŞTIRILARAK doğrulandı.)
>
> 🧹 **Geride kalan:** demo tenant'ta `dalga-c-mim7b-202611150619` fingerprint'li bir ajan satırı + bir `agent_registration_keys` satırı. Zararsız: sır ve jeton koşum sonunda atıldı, kimsenin elinde değil. İstenirse yazıcı ekranından **kilitlenir** (bir kez görüldüğü için "Kaldır" kapısından geçmez — tasarım gereği).
>
> ✅ **DALGA D İNDİ — 2026-11-17 13:23–13:35 UTC** (prod `2115257`, **`git pull` yapılmadı** → mig 072 bilinçli olarak dışarıda kaldı).
>
> **Alınan kabul kanıtları:** `--dry-run` temiz → gerçek koşum çıkış kodu 0, `HATA` yok, anahtar id `df6c2e0a…`, 69 karakter · **üç `agents` satırının üçünde de `registration_key_id = df6c2e0a…`**, `last_seen_at` < 20 sn · canlı sır + **demo** uuid → **401** `AUTH_INVALID_CREDENTIALS`, deneme fingerprint'iyle ajan satırı **0** (çapraz 401'in ikinci yönü kapandı) · kâğıt testi üç yazıcıda geçti · `out.log`'da yeni hata 0.
>
> ⚠️ **Ön koşul sapması, kayda geçsin:** koşum anında **1 açık adisyon** vardı, son sipariş 16 dk önceydi; ürün sahibi bildirildikten sonra açık talimat verdi. Risk şöyle sınırlandı: servisler **tek tek** değiştirildi, her biri boot log'unda `register OK` görülmeden sonrakine geçilmedi, başarısızlıkta o servisin eski env'i otomatik geri yazılıyordu (eski `pk_` hâlâ geçerli). **Emsal değildir.**
>
> **Sır taşıma (yukarıdaki yordamın 1–2. adımlarının uygulanan hâli):** betik çıktısı sunucuda `umask 077` ile dosyaya yazıldı, anahtar hiçbir ekrana basılmadı → `scp` → **RustDesk dosya aktarma** (konsola yapıştırma karakter bozar) → dükkân PC'sinde yönetici betiği anahtarı dosyadan okudu, biçimini (`pk2_<tenant hex>_…`, 69 karakter) doğruladı, üç servisin `AppEnvironmentExtra` değerini **kayıt defterinden** (`HKLM:\SYSTEM\CurrentControlSet\Services\<svc>\Parameters`) yedekleyip yazdı, sonra anahtar dosyasını sildi. Sunucu kopyası `shred -u`.
>
> 🔎 **Bulgu:** KASA servisinde anahtar servis düzeyinde **yoktu** (sistem env'inden geliyordu); artık servis düzeyinde yeni anahtar var. Sistem env'inde eski `pk_` değeri kalmış olabilir — doğrulanmadı, zararsız (servis düzeyi önceliklidir).
>
> ℹ️ **4. adım (`--revoke-after-grace`) bu rotasyonda boş kalır:** `eski anahtar sayısı=0` — iptal edilecek eski `agent_registration_keys` satırı yok. Eski `pk_` anahtarı legacy dal kodda durdukça geçerlidir (bilinçli geri alma penceresi).

| Dalga | İçerik | Restoran | Kabul kanıtı (200/204 **kanıt değildir**) | Geri alma |
|---|---|---|---|---|
| **A** | Sunucu: mig **069 + 070 + 071** + v2 register dalı + sürüm yazımı + DTO + demo bariyeri | 🔴 **KAPALI** | Canlı üç yazıcı **legacy dalda** akmaya devam eder: `last_seen_at` < 60 sn, mutfak+kasa fişi **kağıtta**. `agent_registration_keys` **0 satır** | `git checkout <önceki>` + §4 build + `pm2 restart`. Kolonlar nullable → şema geri alma gerekmez (forward-only) |
| **B** | Ajan `0.0.5` — `update-agents.ps1` ile sıralı copy-over | 🔴 **KAPALI** | Üç servisin boot log'unda `0.0.5`; **yazıcı yönetim ekranında sürüm satırı** güncel, "Güncelleme bekliyor" rozeti söner | `.\update-agents.ps1 -Rollback` (script otomatik de geri alır) |
| **C** | MIM-7b kanıtı — **demo tenant**, canlı baskı yoluna DOKUNMADAN | açık olabilir | Demo için `pk2_` anahtarı üret → prod'a **curl** ile `POST /agent/register` **200** + `agents` satırında `registration_key_id` dolu + `GET /jobs/next` **204** + **iki yönlü çapraz 401** | Demo anahtar satırını iptal et (canlı yola hiç dokunulmadı) |
| **D** | Canlı tenant rotasyonu — **tek riskli dalga** | 🔴 **KAPALI** | `SELECT device_fingerprint, registration_key_id, last_seen_at FROM agents WHERE tenant_id = $1 AND revoked_at IS NULL;` → **üç satırın üçünde de YENİ anahtar id'si** + üç yazıcıda kağıt smoke | Eski anahtar henüz iptal edilmediği için: env'e eski değeri geri yaz + restart. ⚠️ Bu yol **ancak `api_key_hash` ezilmediği için** çalışır (ADR-044 güvenlik kapısı B1) |

**Dalga D yordamı** (makinenin başında, restoran kapalı):

```bash
# 0) Bağlantı: şifre ORTAM DOSYASINDAN okunur, komut satırına YAZILMAZ
#    (komut satırındaki şifre shell geçmişine ve `ps` çıktısına düşer).
#    api.env'deki DATABASE_URL `app_tenant` rolüdür — betiğin tercih ettiği rol
#    (force-RLS gerçekten ısırır). Bu biçim Dalga C'de prod'da kanıtlandı.
cd /opt/restoran-pos/apps/api
set -a; source /etc/restoran-pos/api.env; set +a
grep -c 'await pool.end' scripts/rotate-agent-key.ts    # → 0 olmalı (bkz. aşağıdaki ön koşul)
TENANT_ID=$(sudo -u postgres psql -d pos_prod -At -c "SELECT id FROM tenants WHERE slug='dilan-pide'")

# 1) Yeni anahtar üret — çıktı BİR KEZ görünür, hiçbir yere kopyalanmaz
./node_modules/.bin/tsx scripts/rotate-agent-key.ts \
  --tenant-id "$TENANT_ID" --actor <admin kullanıcı adı veya e-postası> --grace-days 7 --dry-run   # önce plan
./node_modules/.bin/tsx scripts/rotate-agent-key.ts \
  --tenant-id "$TENANT_ID" --actor <admin kullanıcı adı veya e-postası> --grace-days 7

# 2) Üç servisin nssm env'ini SIRAYLA güncelle + restart (dükkan PC'si, yönetici PowerShell)
# 3) DB'den doğrula: üç satırda da yeni registration_key_id
# 4) Kağıt smoke → ancak sonra: --revoke-after-grace (AYRI ve SONRAKİ koşum)
# 5) Dalga C'den devralınan: canlı sır + DEMO tenant uuid'si → register 401
#    (çapraz 401'in ikinci yönü; anahtarı sunucuda değişkende tut, ekrana basma)
```

⚠️ **Ön koşul (Dalga C'de bulundu):** sunucudaki `rotate-agent-key.ts` **havuzu iki kez kapatmayan** sürüm olmalı. Eski sürüm başarılı rotasyonu da `HATA: Called end on pool more than once` + çıkış kodu 1 ile bitirir → operatör "başarısız" sanıp **tekrar koşarsa ikinci bir anahtar üretilir** ve servislere yazılan ilki grace sonunda ölür. Kontrol: `grep -c 'await pool.end' /opt/restoran-pos/apps/api/scripts/rotate-agent-key.ts` → **0** olmalı (eski sürümde 1). Doğru çıktı: anahtar bloğu + `anahtar id=…` satırı, **`HATA` satırı YOK**, çıkış kodu 0.

🔴 **Kural: anahtar bloğu ekrana basıldıysa betiği ASLA tekrar koşma** — çıkış kodu 1 olsa bile. Anahtar basılmışsa transaction commit edilmiştir; tekrar koşmak ikinci bir anahtar üretir. Önce DB'ye bak: `SELECT id, created_at, valid_until FROM agent_registration_keys WHERE tenant_id = '<uuid>' ORDER BY created_at DESC LIMIT 2;` → en yeni satır az önceki koşumsa rotasyon **olmuştur**, ekrandaki anahtarla devam et.

⚠️ **Grace penceresi sessiz bir ölüm kipi taşır:** env'i güncellenmemiş bir servis, pencere dolduktan **sonraki ilk restart'ında** kaydolamaz ve o yazıcı susar. Rotasyon tamamlanmadan dükkandan ayrılma. Sızma şüphesi varsa `--grace-days 0` anahtarı anında öldürür.

**Deploy ön koşulları (A dalgası):**
- `shared-types` **build ŞART** (`pnpm --filter @restoran-pos/shared-types build`) — audit olay tipi oradan geliyor.
- Yedek adımı (§4) atlanmaz: bu deploy **üç migration** birden uygular.
- ⚠️ Prod 069'un gerisinde olduğu için üçü **tek transaction**'da koşar; `agents` üzerindeki kilit **069'da** alınıp COMMIT'e kadar tutulur (071'in kendi `lock_timeout`'u o kilit için no-op'tur).
- `PRINT_AGENT_EXPECTED_VERSION` → `/etc/restoran-pos/api.env`. Yazıcı kartındaki "Güncelleme bekliyor" rozetinin referansıdır; **boş bırakılırsa rozet hiç uyarmaz**. B dalgasından sonra `0.0.5` yazılır.

---

## 10. Geri dönüş (rollback)

> ⚠️ **Eski reçete KALDIRILDI (2026-11-24, ADR-047 ölçümü):** *"sunucuda `git checkout <önceki-commit>` + §4 build + restart"* **kullanılamaz** — çalışma kopyasını detached HEAD'de bırakır (sonraki `git pull` kırılır), geri almayı canlı dizinde **yeniden build**'e çevirir ve web parça uyuşmazlığını (S133 sınıfı) geri almada da yaratır.

**Bugün (2026-11-24 cutover'ından beri):** `pos-release rollback` — build yok, install yok, migration yok; şema kuralı (ADR-047 K5) güvenli değilse reddeder. Ayrıntı §11.3.

Operasyonel geri dönüş (restoran akışı) değişmedi: ADR-031 K10 — kısa kesintide kâğıt fallback + fix-forward, büyük arızada Adisyo'ya dönüş. **DB migration'ları forward-only** — migration'lı her deploy'dan önce yedek zorunlu (`pos-release deploy` bunu kendisi yapar).

## 11. Sürümlü yayın — `pos-release` (ADR-047, cutover SONRASI geçerli)

> **Durum: CANLIDA (cutover 2026-11-24 15:02–15:16 TR).** İlk sürüm `20261124T120706Z-cdff8a0` (yer değişikliği), ilk `pos-release deploy` `20261124T121052Z-647240d`. Tatbikat: deploy 30 sn (geçiş+smoke 7 sn) · **rollback 7,2 sn** · ileri `activate` 7 sn. Build tepe RSS ≈ 970 MB (23 sn). Betiğin kaynağı `apps/api/scripts/deploy/pos-release.sh`; sunucudaki kopya `self-install` ile güncellenir.

### 11.1 Düzen

```
/srv/restoran-pos/
├── releases/<UTC>-<sha7>/   değişmez sürüm (git archive + node_modules + shared-types/dist + web dist + RELEASE.json)
├── current -> releases/<id> tek canlı işaretçi (atomik rename ile değişir)
├── shared/  web.env.production · web-assets/ (tüm saklanan sürümlerin web parçaları) · release.conf · history · .lock
└── bin/     pos-release · run-api.sh   (hiçbir sürüme bağlı değil; PM2 bin/run-api.sh'ı koşar)
```

`shared/release.conf` (yoksa varsayılanlar = ürün sahibi cevapları S1/S2): `KEEP_RELEASES=5` · `SERVICE_START_HOUR=6` · `SERVICE_END_HOUR=3` (kilitli aralık 06:00→03:00, gece yarısını aşar → açık olan yalnız **03:00–06:00 bakım penceresi**, ADR-050 S1; 2026-11-25'e dek 10/24 idi) · `PNPM_STORE_DIR=` (boş = pnpm varsayılanı; prod'da store `/root/.local/share/pnpm/store/v3`, pnpm 9.15.9 corepack'ten — repo `packageManager` ile aynı, betik uyuşmazlıkta durur).

### 11.2 Normal deploy

**Lokalde** (değişmedi): `GIT_SSH_COMMAND="ssh -i ~/.ssh/restoran_pos_ed25519" git push prod main`

**Sunucuda** (yalnız bakım penceresinde **03:00–06:00 TR** — ADR-050 S1; dışında betik reddeder):
```bash
pos-release status                 # canlı sürüm, DB head, önceki sürüm, servis kilidi
pos-release deploy main            # ya da tam sha
```
Betik sırayla: commit'in CI'ı yeşil mi bakar (GitHub'dan; `ci` + `Playwright Smoke (Chromium)`; main'e yeni birleşen commit için ~15 dk beklenir, acil durumda `--ci-atla`) → sürümü hazırlar (canlıya dokunmaz) → bekleyen migration'ları etiketleriyle listeler → `breaking` varsa `--breaking-onay` ister → **yedek** (`pg-backup.service`; ŞİMDİ çalışıp `Result=success` vermediyse DURUR) → migration (`migrator`, şifre `PGPASSWORD` ile, ekrana basılmaz) → web parçalarını havuza ekler → `current`'ı atomik çevirir → `pm2 restart pos-api` → smoke (§4'teki health · `/` · socket.io · token'sız 5 uç = 401 · pm2 kararlı) → başarılıysa eski sürümleri budar. Süreyi yazdırır.

- **Smoke başarısız + bu deploy'da migration YOK** → betik kendiliğinden önceki sürüme döner (S3).
- **Smoke başarısız + migration VAR** → durur, K5 kararını basar; karar insanda.
- **Acil düzeltme servis saatinde:** `--servis-icinde` (çıktıda uyarı). Agent-JWT yolu (`last_seen_at`) ve kâğıt smoke betiğin dışındadır — §4'teki sorgu aynen geçerli.
- **Yemeksepeti bağlantısı açıkken** planlı bakımdan 24 saat önce platforma e-posta gider: §22.7.

### 11.3 Geri alma

```bash
pos-release rollback               # önceki (son başarılı) sürüme
pos-release rollback <sürüm-adı>   # belirli sürüme; pos-release list ile bakılır
```
Servis saatinde de serbest. **K5 kuralı:** DB'nin migration head'i hedef sürümünkinden ilerideyse, aradaki her migration `-- rollback-compat: additive` olmalı; tek bir `breaking` (≤072 dosyaların tümü dahil) veya okunamayan DB → **REDDEDİLİR**. O durumda yol: düzeltip ileri deploy, ya da yedekten dönüş (veri kaybı — ürün sahibi kararı). Aynı kural eski bir sürümü `activate` etmeye ve eski bir commit'i `deploy` etmeye de uygulanır. Down dosyası olan `breaking`'ler için: **§11.8 `--sema-geri`** (ADR-049).

Hedef süre (K7): **≤ 2 dk** (geçiş + smoke); betik yazdırır, cutover tatbikatında ölçülür.

**Beklenen alarm — 079'u (ADR-055 kayıt şeması) aşan geri alma:** eski sürümün katalog bekçisi (M6) `signup_requests` / `signup_fingerprints` / `signup_invites` tablolarını ve `signup_request_create` / `signup_complete` fonksiyonlarını tanımaz → her havuz için `table-without-rls` + `security-definer-not-allowlisted` Sentry alarmı. Kesinti değildir (M6 süreci durdurmaz, tablolar boş ve eski kod onlara dokunmaz); ileri deploy ile kendiliğinden kalkar. Aynı desen yeni RLS'siz tablo getiren her migration için geçerlidir.

**084'ü (ADR-062 iki adımlı giriş) aşan geri almadan sonra yeniden ileri geçerken:** eski sürüm, şifresi değişen kullanıcının güvenilir cihazlarını silmez → ileri deploy'dan önce `migrator` ile `DELETE FROM trusted_devices;` (herkese bir kez yeniden kod sorulur, başka etkisi yok).

**Beklenen alarm — 085'i (ADR-063 iade defteri) aşan geri alma:** eski sürüm `ops_readonly` rolünün `refunds` okuma yetkisini tanımaz → açılışta bir kez `M6 FAIL: ops_readonly beklenen yetki kümesinde değil` Sentry alarmı. Kesinti değildir, süreç durmaz; tablo ve satırlar **kalır**, silinmez.

**Beklenen alarm — 086'yı (ADR-064 indirim kolonları) aşan geri alma:** 085 ile aynı alarm, bu kez `orders` indirim kolonları için; kesinti değildir. İndirim ucu yayınlandıktan SONRA geri dönülecekse önce açık indirimli hesaplar kapatılır (ADR-064 "Geri alma"): eski kod indirimi bilmez, açık hesaba ürün eklenince toplamı **indirimsiz** yazar. Geri dönmeden önce sonuç 0 satır olmalı:

```sql
SELECT id, order_no FROM orders
 WHERE discount_type IS NOT NULL AND status NOT IN ('paid','cancelled','void','merged');
```

İleri dönünce kalemleriyle tutmayan açık hesap aranır (0 satır beklenir):

```sql
SELECT o.id, o.order_no, o.total_cents, o.discount_cents, COALESCE(SUM(i.total_cents), 0) AS kalemler
  FROM orders o
  LEFT JOIN order_items i ON i.order_id = o.id AND i.tenant_id = o.tenant_id
       AND i.status <> 'cancelled' AND NOT i.is_comped
 WHERE o.status NOT IN ('paid','cancelled','void','merged')
 GROUP BY o.id
HAVING o.total_cents + o.discount_cents <> COALESCE(SUM(i.total_cents), 0);
```

**087'nin (ADR-065 platform şeması) yayın saati:** 03:00-06:00 arası; 03:30'dan (gece temizliği) ve her saatin 10. dakikasından (abonelik süpürmesi) uzak durulur. Migration `audit_logs`'u kısa süre tam kilitler, bu iki görev de o tabloya yazar. Kilit 3 saniyede alınamazsa migration hata verip geri alınır; birkaç dakika sonra yeniden denenir.

**Beklenen alarm — 087'yi (ADR-065 platform şeması) aşan geri alma:** eski sürümün bekçisi (M6) dört `platform_*` tablosunu, on iki `platform_*` fonksiyonunu ve `audit_logs` ekleme politikasının yeni ifadesini tanımaz → her havuz için `table-without-rls` + `security-definer-not-allowlisted` + `rls-policy` Sentry alarmı. Kesinti değildir; tablolar ve politika **kalır**, ileri deploy ile alarm kalkar.

**088'i (ADR-066 veri indirme) aşan geri alma:** açılışta 085 ile aynı `M6 FAIL: ops_readonly beklenen yetki kümesinde değil` alarmı beklenir, bu kez `tenant_exports` için; kesinti değildir. Eski sürüm dosyaları temizlemez → `TENANT_EXPORT_DIR` klasöründeki `.xlsx` ve `.part` dosyaları **elle silinir** (müşteri listesi taşırlar): `find /var/lib/restoran-pos/exports -maxdepth 1 -type f \( -name '*.xlsx' -o -name '*.part' \) -delete`. Tablo ve satırlar **kalır**.

**090'ın (ADR-066 silme hazırlığı) yayını:** yalnız yeni iki tablo, bir fonksiyon ve `tenants` üzerinde üç tetikleyici; hiçbir veri silinmez. Migration o an `complimentary` olan her işletmeyi **koruma listesine** yazar ve liste sonradan değiştirilemez.

- **Önce:** `SELECT t.id, t.name FROM tenants t JOIN tenant_subscriptions s ON s.tenant_id = t.id WHERE s.status = 'complimentary';` → yalnız canlı restoran ve demo hesabı görünmeli. 🔴 Canlı restoran listede **yoksa** ya da tanınmayan bir hesap varsa yayınlama.
- **Sonra:** `SELECT tenant_id FROM protected_tenants;` → aynı liste, içinde API ayarındaki `TENANT_ID`.
- Bu listedeki işletme bir daha silinemez ve kapatılamaz; `migrator` da yapamaz. Çıkarmak yeni migration ister.

**090'ı aşan geri alma:** eski sürümün bekçisi `tenant_closures`, `protected_tenants` ve `record_deletion_notice` için `table-without-rls` + `security-definer-not-allowlisted`, `ops_readonly` için de `beklenen yetki kümesinde değil` alarmı verir. Kesinti değildir; tablolar ve koruma **kalır**, ileri deploy ile alarm kalkar.

**091'in (ADR-066 silme fonksiyonları) yayını:** önce §6'daki tek seferlik adım. Yayın saati **03:00–06:00**: `orders` ve `order_item_batches` üzerinde iki indeks kurulurken yazma durur, beş tabloya politika eklenir (03:30 ve her saatin 10. dakikası hariç). Hiçbir şey silinmez; `TENANT_DATA_RETENTION_DAYS` yokken gece görevi kurulmaz bile.

**091'i aşan geri alma:** eski sürümün bekçisi üç `tenant_purge_*` fonksiyonu için `security-definer-not-allowlisted`, `audit_logs` için `rls-insert-policy` alarmı verir. Kesinti değildir; yeni politikalar yalnız `tenant_purger` içindir. 🔴 Eski sürümde silme görevi yoktur: kapanmış işletme kapalı ve verisi tam bekler, ileri dönünce sürer.

**092–097'nin (ADR-067 yemek platformu tabloları) yayını:** altısı **tek işlemde** koşar, biri düşerse hiçbiri kalmaz; önce §6'daki tek seferlik `ALTER TYPE … OWNER` adımı. Yayın saati **03:00–06:00** (03:30 ve her saatin 10. dakikası hariç): `orders`'a iki kolon, dört kısıt ve bir indeks, `order_items`'a bir kolon eklenir; `tenants`, `users`, `products`, `product_variants`, `payments` ve `refunds` üzerinde yazma kısa süre durur. Mevcut satırlar değişmez, ekranda yeni bir şey görünmez.

**093'ü aşan geri alma:** eski sürümün bekçisi `ops_readonly` için `beklenen yetki kümesinde değil` alarmı verir (28 Aralık'ta canlıdaki sürümün bekçisi yerelde çalıştırılarak ölçüldü). Kesinti değildir; tablolar **kalır**.

**094'ü aşan geri alma:** eski sürümün bekçisi iki `delivery_*_lookup` fonksiyonu için `security-definer-not-allowlisted` alarmı verir; aynı yayını geri alırken 093'ün alarmlarıyla birlikte gelir. Kesinti değildir, fonksiyonlar ve indeks kalır.

**096'yı aşan geri alma:** `delivery_connection_prove` ve `delivery_connection_confirm` için de `security-definer-not-allowlisted` alarmı gelir. Kesinti değildir, kolon ve fonksiyonlar kalır.

**102'yi aşan geri alma:** `delivery_products_to_reopen` için `security-definer-not-allowlisted`, `ops_readonly` için yeni kolon ve tablo alarmı gelir; kesinti değildir. 🔴 Eski sürüm **"Tükendi" ile kapattığımız ürünleri açmaz**. Ara verilmiş dükkânı 101'li sürüm arayı beklemeden açar, daha eski sürüm hiç açmaz. Dönmeden önce §22.10'daki iki sorgu çalıştırılır; çıkan ürünler ve dükkân platformun panelinden açılır.

**101'i aşan geri alma:** `delivery_shops_to_watch` için `security-definer-not-allowlisted`, `ops_readonly` için üç yeni kolon alarmı gelir; kesinti değildir. 🔴 Eski sürüm, bağlantı koptuğu için **bizim kapattığımız dükkânı açmaz**. Dönmeden önce §22.9'daki sorgu çalıştırılır; satır varsa dükkân platformun panelinden açılır. Yeniden ileri geçmeden önce de bakılır: kalan işaret, restoranın o arada kendisi kapattığı dükkânı açtırabilir. O zaman root ile `UPDATE platform_connections SET shop_closing = NULL, shop_closing_since = NULL WHERE id = '<bağlantı>';` çalıştırılır.

**097'yi aşan geri alma:** `delivery_poll_claim` için `security-definer-not-allowlisted`, `ops_readonly` için üç yeni kolon alarmı gelir. Kesinti değildir. 🔴 Eski sürümde 30 günlük temizlik **yoktur**: tabloda platform siparişi varsa ve geri dönüş bir günden uzun sürecekse `backup-strategy.md` 5c adımındaki komut her gün elle koşulur.

**098'i aşan geri alma:** yeni alarm gelmez. Fonksiyon kalır, eski sürüm de Trendyol Go listesini 10 saniyede bir okur; zararsızdır.

**095'i aşan geri alma:** `delivery_work_tenants` için de `security-definer-not-allowlisted` alarmı gelir. Kuyrukta bekleyen bildirim (`platform_outbox.status = 'queued'`) eski sürümde **gönderilmez**: kapı açıkken geri dönülürse bekleyen kabul ve retler platformun ekranından elle yapılır.

🔴 **Platform siparişi alınmaya başlandıysa (ADR-067 PR-4 ve sonrası)** `pos-release rollback` bunu **kendisi durdurmaz**. Eski sürüm açık platform paketini teslimde **nakit** yazar, kalem ve iptal kilidini tanımaz, `platform` ödemesi olan günün raporunu okuyamaz. Önce `DELIVERY_PLATFORMS_ENABLED` kapatılır, sonra şu üç sorgunun üçü de **0** olmalıdır (`postgres` ya da `migrator` ile; `ops_readonly` işletme seçilmeden hep 0 döner):

```sql
SELECT count(*) FROM orders   WHERE platform_order_id IS NOT NULL AND status NOT IN ('paid','cancelled','void','merged');
SELECT count(*) FROM payments WHERE payment_type::text = 'platform';
SELECT count(*) FROM refunds  WHERE refund_type::text  = 'platform';
```

### 11.4 Nginx (cutover'da uygulanır; §6.1'in yeni yollu hâli)

```nginx
    root /srv/restoran-pos/current/apps/web/dist;

    location /assets/ {
        alias /srv/restoran-pos/shared/web-assets/;
        add_header Cache-Control "public, max-age=31536000, immutable" always;
    }

    location = /index.html {
        add_header Cache-Control "no-cache" always;
    }
```
`/assets/` artık **havuzdan** gelir: geçişten önce açılmış sekme ve geri alınan sürümün `index.html`'i eski parçalarını bulmaya devam eder (K4). `alias` ile `try_files` birlikte kullanılmaz (Nginx'in bilinen alias+try_files tuzağı); eşleşen `location /assets/` eksik dosyada zaten **404** döner — §6.1'in `=404` güvencesi korunur, §6.1'in üç `curl` doğrulaması aynen koşulur. `open_file_cache` prod'da **yok** (PR-0) → `current` değişimi Nginx'e anında yansır.

### 11.5 Sorun giderme

| Belirti | Anlamı / yapılacak |
|---|---|
| `Başka bir pos-release işlemi sürüyor` | `shared/.lock` tutuluyor; başka oturumda betik koşuyor mu bak |
| `pnpm sürümü uyuşmuyor` | betik pnpm'i sürümün içinden sorar (corepack → `packageManager`); uyuşmazlık corepack'in bozulduğunu gösterir |
| `CI yeşil değil` / `CI sonucu okunamadı` | GitHub'da o commit'in kontrollerine bak; koşu sürüyorsa bekle. GitHub'a ulaşılamıyor ve iş acilse `--ci-atla` |
| `Yedek ŞİMDİ çalışmadı` | `systemctl status pg-backup.service` (maskeli / yok / başlatılamadı); eski yedeğin sonucu kabul edilmez |
| `Yedek başarısız` | `journalctl -u pg-backup.service -n 50`; yedek olmadan migration koşmaz, canlı etkilenmedi |
| `Geri dönüş REDDEDİLDİ` | listelenen migration'lardan biri `breaking`; §11.3 |
| `izinleri güvensiz` | `/root/pos-secrets.env` `root 600` olmalı |
| Derleme yarıda kaldı | yarım dizin `releases/.building-*` silinir; kalırsa 60 dk sonra `prune` temizler |

### 11.6 İlk geçiş (cutover) — restoran KAPALIYKEN, ~1 saat (ADR-047 K8)

Ön koşul: Claude oturumu prod'a yazabilecek kipte (otomatik kip prod yazmayı reddeder; kipi ürün sahibi değiştirir), 0 açık adisyon, dükkân PC'si açık (ajan kanıtı için). Gece seçimi ürün sahibinde (S5).

| # | Adım | Kabul kanıtı |
|---|---|---|
| 0 | `systemctl start pg-backup.service` | `Result=success` |
| 1 | `mkdir -p /srv/restoran-pos/{releases,shared/web-assets,bin}` · `cp /opt/restoran-pos/apps/web/.env.production /srv/restoran-pos/shared/web.env.production` (önce içeriği oku: yalnız `VITE_*` olmalı — security-reviewer notu) · betikleri bare repo'dan kur: `git --git-dir=/opt/git/restoran-pos.git show main:apps/api/scripts/deploy/pos-release.sh > /srv/restoran-pos/bin/pos-release && chmod 755 …` ve aynı yolla `run-api.sh` (`chmod 700`) · `ln -s /srv/restoran-pos/bin/pos-release /usr/local/bin/pos-release` | dosyalar yerinde, izinler |
| 2 | `pos-release build <prod'daki sha>` (kod değişikliği YOK) · `ln -s releases/<id> /srv/restoran-pos/current` (ilk işaretçi elle) · `echo "$(date -u +%FT%TZ) <id>" >> shared/history` | `RELEASE.json` `migration_head` = `pos-release status`'taki DB head |
| 3 | `cp -a -n /opt/restoran-pos/apps/web/dist/assets/. /srv/restoran-pos/shared/web-assets/` + `cp -a -n /srv/restoran-pos/current/apps/web/dist/assets/. …/web-assets/` | eski ve yeni `index.html`'in istediği her parça havuzda |
| 4 | `cp /etc/nginx/sites-available/restoranpos{,.bak.$(date +%Y%m%d)}` → §11.4 blokları → `nginx -t` → `systemctl reload nginx` | §6.1'in üç `curl`'ü (no-cache · immutable · 404) |
| 5 | `pm2 delete pos-api && pm2 start /srv/restoran-pos/bin/run-api.sh --name pos-api --time && pm2 save` | `pos-release status` · `readlink /proc/$(pm2 pid pos-api)/cwd` → yeni sürüm dizini · açılış log'unda `[api] Sürüm: <id>` · §4 smoke + ajan `last_seen_at` |
| 6 | `pg-backup.service` ve `auth-429-watch.service`'te `ExecStart` → `/srv/restoran-pos/current/apps/api/scripts/...` → `systemctl daemon-reload` → `systemctl start pg-backup.service` | `Result=success` + healthchecks.io ping (yol çevrilmezse **saatlik yedek sessizce durur**) |
| 7 | **Tatbikat:** migration'sız bir commit `pos-release deploy` → `pos-release rollback` → tekrar ileri · sonra `pos-release self-install <canlı-id>` | süreler ADR-047'ye; rollback ≤ 2 dk |
| 8 | Kâğıt smoke [USER]: Fiş Ayarları → "Deneme fişi bas" + bir mutfak fişi | kâğıt |

**Cutover'ın kendi geri alması** (4–6'nın herhangi birinde sorun): `.bak` Nginx dosyasını geri koy → `nginx -t` → reload → `pm2 delete pos-api && pm2 start /opt/restoran-pos/run-api.sh --name pos-api --time && pm2 save` → systemd `ExecStart`'larını `/opt/...`'a geri çevir → `daemon-reload`. `/opt/restoran-pos` cutover sonrası **30 gün dokunulmaz** (geri alma buna dayanır), sonra ayrı ve bilinçli bir adımla arşivlenir.

### 11.7 Cutover gecesi yapılacak doküman değişimi

§1 web kökü · §2 Kod/API süreci satırları (`/srv/restoran-pos`, `bin/run-api.sh`, `shared/web.env.production`) · §4 → yalnız §11.2'ye işaretçi · §6.1 → §11.4 bloğu · §10'daki "cutover'dan önce" paragrafı kaldırılır · bu bölümün "Durum" notu · `backup-strategy.md` `ExecStart` satırı · `bootstrap-prod.ts`/`seed-demo-tenant.ts` docblock yolları.

### 11.8 Şema geri alma — `pos-release rollback <sürüm> --sema-geri --onay` (ADR-049)

Ne zaman: bayraksız `rollback` *"aradaki migration'lardan en az biri 'breaking'"* diye reddetti ve betik *"Down dosyaları mevcut — … --sema-geri ile denenebilir"* ipucu verdi.

```bash
pos-release rollback <sürüm> --sema-geri            # 1) PLAN: neyi geri alacağını + "veri dönmez" uyarısını basar, hiçbir şey değiştirmez
pos-release rollback <sürüm> --sema-geri --onay     # 2) UYGULA: yedek → down'lar (yeniden eskiye) → K5 → kod geri → smoke
```

- **Bakım penceresi dışı (06:00–03:00):** kilit **geçerli** (bayraksız rollback'ten farklı — down DDL kilit alır). Servis içinde yalnız ürün sahibinin açık onayıyla `--servis-icinde` (ADR-049 S1).
- **Reddettiği durumlar:** `breaking` migration'ın down dosyası yok (ya da `-- down: yok` ile bilerek bırakılmış) · bir `breaking`'den **sonra** `additive` uygulanmış (sıra bozulur) · DB okunamıyor · hedef sürümün uygulanmamış migration'ı var. Yol: düzeltip ileri deploy; veri kaybı varsa `backup-strategy.md` §7/§7.1.
- **Down yarıda düşerse:** önceki down'lar tamamlanmıştır; betik DB head'ini yazar ve kodu değiştirmez → **canlı kod kısmen geri alınmış şemada çalışıyor**. Sebebi gider, **aynı komutu tekrar** çalıştır (plan DB'den yeniden hesaplanır, kaldığı yerden sürer).
- **Silinmiş veri:** down yapıyı geri getirir, **veriyi getirmez** → `backup-strategy.md` §7.1 (yalnız o sütun, deploy yedeğinden; tatbikatta 500 bin satır 12 sn).
- Down'lar `postgres` superuser olarak yerel soket + peer ile koşar (parola yok), CI'da sınanan `applyDown` ile: tek transaction, `lock_timeout` 5 sn, `statement_timeout` 120 sn, yalnız en yeni kayıt. **`node-pg-migrate down` ve psql'de elle down ASLA** (§9).
- ⚠️ **Sunucudaki betiği güncel tut:** `--sema-geri` `bin/pos-release`'in 2026-11-25 sürümüyle geldi. Kurulu kopya eskiyse bir sonraki deploy'dan sonra `pos-release self-install <canlı-sürüm>` (kesintisiz). 03:00–06:00 penceresi (ADR-050 PR-4) de aynı yolla gelir — self-install'dan önce kurulu betik hâlâ eski 10:00–24:00 kilidini uygular; `pos-release status`'taki "Servis saati" satırıyla teyit et.

**Down dosyası olan migration'lar** (ADR-049 K3 — her yeni down dosyası buraya bir satır ekler):

| Migration | Neyi geri alır | Neyi geri ALMAZ (veri) | Parça geri yükleme | CI gidiş-dönüş süresi |
|---|---|---|---|---|
| — (henüz yok, 2026-11-25) | | | | |

### 11.9 Düzgün kapanış + PM2 `kill_timeout` (ADR-050 K3)

API `SIGINT`/`SIGTERM` alınca (PM2 varsayılanı `SIGINT`): cron'ları durdurur → yeni bağlantı almaz, socket.io istemcilerini koparır (hemen yeniden bağlanırlar) → yarıdaki istekleri **en çok 5 sn** bekler → kalanları (ör. yazıcı ajanının 25 sn'lik uzun-poll'u) kapatır, ajan kendiliğinden yeniden bağlanır → DB havuzlarını kapatır → çıkar. Log: `[api] Kapanış başladı` … `[api] Kapanış tamam {ms, forced}`.

⚠️ **PM2'nin varsayılan `kill_timeout`'u 1,6 sn** — 5 sn'lik drenajı keser. Süreç bir kez, **bakım penceresinde** (ADR-050 S1: 03:00–06:00) yeniden tanımlanır:

```bash
pm2 delete pos-api && pm2 start /srv/restoran-pos/bin/run-api.sh --name pos-api --time --kill-timeout 8000 && pm2 save
pm2 describe pos-api | grep -i 'kill'      # kill_timeout 8000
```

Kabul kanıtı (o gece): `pm2 restart pos-api` → `pos-api-out.log`'da `Kapanış başladı` ve `Kapanış tamam` satırları (sinyalin `run-api.sh` → `exec tsx` → node zincirinden geçtiğinin kanıtı); ardından §4 smoke + ajan `last_seen_at`.

## 12. Sır (anahtar/parola) rotasyonu (ADR-050 K4/K5)

> **Ne zaman:** her yıl **Ocak'ın ilk Pazartesi gecesi**, hepsi **tek gecede toplu** (S3) · bir sırrın sızdığından şüphelenilirse **o sır, pencere beklenmeden** (§12.7).
> **Ön koşul:** bakım penceresi 03:00–06:00 TR (S1) · 0 açık adisyon · Claude oturumu **otomatik kipte değil** (prod'a yazar; kipi ürün sahibi değiştirir) · §11.9'daki `kill_timeout 8000` tanımlı (yoksa restart drenajı keser).

### 12.1 Kurallar (K5)

1. Yeni değer **sunucuda** `openssl rand` ile üretilir ve **hiçbir ekrana basılmaz.** Sohbet, pano ya da RustDesk ile **asla yapıştırılmaz** (ADR-044 dersi: yapıştırma karakter bozar, sır geçmişte kalır). Sunucu dışına çıkması gereken tek sır türü (Caller ID köprü anahtarı: `cb1_`, geçiş döneminde eski `BRIDGE_TOKEN`) **dosya** olarak taşınır (§12.5).
2. Sıra her zaman: **`.bak` → değişim → tek restart → §12.4 doğrulama**. Doğrulama geçmezse §12.6 ile `.bak`'a dön.
3. Bir sır değişince **iki dosya birlikte** güncellenir: `/etc/restoran-pos/api.env` (API'nin gerçekten okuduğu) ve `/root/pos-secrets.env` (kayıt). Biri unutulursa bir sonraki rotasyon ya da migrator adımı eski değerle çalışır.
4. Değerler komut satırına (`argv`) konmaz — `ps` çıktısında görünür. Aşağıdaki yardımcılar değeri ortam değişkeninden ve stdin'den taşır.
5. Bitince §12.8 tablosu güncellenir.

### 12.2 Envanter

`pos-secrets.env` satırları 2026-11-25'te sunucudan **yalnız adlarıyla** okundu (§3 awk komutu).

| Sır | Düzey | Nerede | Sıklık | Değişince kim etkilenir | Reçete |
|---|---|---|---|---|---|
| `JWT_ACCESS_SECRET` | Platform | `api.env` + `pos-secrets.env` | Yılda 1 + şüphede | Açık 30 dk'lık giriş jetonları geçersiz → web/mobil 401'de **sessizce** yeniler, **kimse çıkış yapmaz** (yenileme jetonu bu sırla imzalı değil, DB'de duran rastgele değer). *Doğrulanmamış:* canlı yayın (socket.io) bağlantısının jetonu yenileyip yeniden bağlandığı → ilk tatbikatta ölçülür | §12.3 B |
| `JWT_AGENT_SECRET` | Platform | aynı | Yılda 1 + şüphede | Yazıcı ajanlarının iki jetonu da geçersiz → ajanlar kayıt anahtarıyla **kendiliğinden yeniden kaydolur**. ✅ Yerel tatbikat (ADR-050 PR-3, 2026-11-25, §12.9): **aynı `agents` satırı** korunur (eşleşme `id`'ye bağlı), ajan restart'tan ≈ 14 sn sonra kendiliğinden döner. Ön koşul: kayıt anahtarı geçerli olmalı (§12.3 B kapısı) | §12.3 B |
| `PG_APP_PASSWORD` | Platform | `pos-secrets.env` + `api.env` `DATABASE_URL` içinde | Yılda 1 | Yok (değişim + restart aynı dakikada) | §12.3 A |
| `PG_CRON_PURGER_PASSWORD` | Platform | `pos-secrets.env` + `api.env` `CRON_DATABASE_URL` içinde | Yılda 1 | Yok. Yanlışsa **API açılmaz** (açılışta doğrulanır) — hata hemen görünür | §12.3 A |
| `PG_MIGRATOR_PASSWORD` | Platform | yalnız `pos-secrets.env` | Yılda 1 | Yok (yalnız migration anında kullanılır) | §12.3 A (eski tek başına reçete: §7) |
| `BRIDGE_TOKEN` (eski ortak değer — **geçiş dönemi**) | Platform değeri, **fiziksel olarak dükkân PC'sinde de** · ADR-052 PR-1'den beri yalnız `X-Tenant-Id` = `TENANT_ID` (canlı restoran) ile kabul edilir | `api.env` + `pos-secrets.env` + caller-bridge `appsettings.json` | Canlı restoran `cb1_`'e geçince (§12.5 b) **döndürmeye gerek kalmaz** (köprü artık kullanmaz) · geçişten önce şüphede: §12.5 "Geçiş dönemi" · PR-5'te (§12.5 f) satır silinir | Sunucu değiştiği andan köprü güncellenene dek **Caller ID açılır penceresi çalışmaz** | §12.5 (eski hâl: "Geçiş dönemi" notu) |
| Caller ID köprü anahtarı (`cb1_`) | **Müşteri (tenant)** — ADR-052 | DB (`caller_bridge_keys`, yalnız SHA-256 hash) + o restoranın dükkân PC'sinde `appsettings.json` `Bridge.BridgeToken` | Şüphede / PC el değiştirince — yıllık toplu geceye **dahil değil** | Yalnız o restoranın Caller ID'si (sipariş etkilenmez) | §12.5 (`caller-bridge-key.ts`) |
| Ajan kayıt anahtarı (`pk2_`) | **Müşteri (tenant)** | DB (hash) + ajan PC'si servis ortamı | Şüphede / cihaz el değiştirince — yıllık toplu geceye **dahil değil** | O müşterinin ajanları | §10.4 Dalga D yordamı (`rotate-agent-key.ts`) |
| `PRINT_AGENT_API_KEY` | Müşteri (tek, eski) | yalnız `pos-secrets.env` | **Döndürülmez** | — | ADR-044 öncesi eski `pk_` anahtarının kaydı. Ajanlar 2026-11-17'den beri `pk2_` kullanıyor; eski dal kodda durdukça bu değer geçerlidir (§10.4 son not). Eski dal kaldırılınca satır silinir |
| `EMAIL_PROVIDER_API_KEY` (Brevo, ADR-056) | Platform | `api.env` + `pos-secrets.env` | **Yılda 1 zorunlu** — Brevo anahtarı kendisi bitiyor (ilk anahtar **2027-12-03**) + şüphede. ⚠️ 90 gün kullanılmazsa da biter → aylık duman testi (§14.4) | Değiştiği andan `pm2 restart`'a dek gönderimler `provider_auth` ile `failed` (art arda 3 → Sentry alarmı); restoran hizmeti etkilenmez | §14.7 |
| `SIGNUP_HMAC_PEPPER` (ADR-055/056) | Platform | `api.env` + `pos-secrets.env` | **Döndürülmez** — yalnız sızıntıda | Defterdeki eski özetler yeni anahtarla eşleşmez → alıcı başına günlük sınır o gün sıfırlanır. **Kayıt (ADR-055, §16 ile yeniden değerlendirildi):** `signup_fingerprints`'teki e-posta/IP özetleri de eşleşmez → "aynı e-postayla 24 ayda bir deneme" ve "aynı IP'den 30 günde 3 kayıt" tespiti o güne dek **sıfırlanır** (bir kişi ikinci deneme açabilir) — bu yüzden döndürülmez. Sızıntının kendisi: adres tahmin edilirse defterdeki/izdeki özetle eşleştirilebilir (adres düz tutulmadığı için tek risk bu) | §14.7 |
| `PG_APP_SIGNUP_PASSWORD` (ADR-055) | Platform | `pos-secrets.env` + `api.env` `SIGNUP_DATABASE_URL` içinde | Şüphede; yıllık geceye ilk yıllık gecede eklenmesi değerlendirilir | Yalnız kayıt uçları. Kayıt açıkken yanlış parola → M7 **API'yi kapatır** → önce bayrağı kapat (§16.3) | §16.1 / §16.7 |
| Davet kodu (ADR-055 K9) | Müşteri adayı — tek kullanımlık | DB (`signup_invites`, yalnız SHA-256) + davetlinin elindeki bağlantı | Yok — 1–30 gün (varsayılan 7) sonra kendiliğinden geçersiz | Sızarsa biri o davetle **bir** deneme işletmesi açabilir (e-posta doğrulaması yine şart) → `revoke` + yeni davet | §16.4 (`signup-invite.ts`) |
| `age` özel anahtarı | Platform | **sunucu DIŞI** (kasa + çevrimdışı kopya) | **Periyodik değil**, yalnız sızıntıda | Eski yedekler eski anahtarla açılır | `backup-strategy.md` §5.1 |
| Storage Box SSH anahtarları (**iki**) | Platform | yedek işi: `/var/lib/postgresql/.ssh/storagebox` (postgres kullanıcısının rclone'u) · elle işlemler: `/root/.ssh/storagebox` | Yılda 1 + şüphede | Bir sonraki saatlik yedek | `backup-strategy.md` §5.2 |
| IONOS erişim anahtarı (ikinci yedek kopyası, ADR-051 K3) | Platform | postgres kullanıcısının rclone'u (`ionos:` remote) | Yılda 1 + şüphede | Sızarsa: Object Lock sayesinde kopyalar **silinemez/değiştirilemez**, ama yedekler indirilebilir (`age` ile şifreli → okunamaz) | IONOS panelinde yeni anahtar → `sudo -u postgres rclone config update ionos … >/dev/null` (çıktı sırrı basabilir) → eski anahtarı sil → `pg-backup.service` + hc2 teyidi (`backup-strategy.md` §4.2) |
| `HEALTHCHECK2_URL` | Platform | `/etc/restoran-pos/backup.env` | Şüphede | `HEALTHCHECK_URL` ile aynı (ikinci kopyanın alarmı) | aynı |
| `HEALTHCHECK_URL` | Platform | `/etc/restoran-pos/backup.env` | Şüphede | Sızarsa biri sahte "yedek başarılı" sinyali gönderip yedek alarmını susturabilir | healthchecks.io'da check'in ping URL'ini yenile → `backup.env` → `systemctl start pg-backup.service` ile ping teyidi |
| `TRENDYOL_GO_WEBHOOK_SECRET` (ADR-067) | Platform | `api.env` + `pos-secrets.env` | Şüphede | Yok: webhook kaydı yapılmadı, siparişler listeden okunur | §22.3 |
| `DELIVERY_CREDENTIALS_KEY` (ADR-067) | Platform | `api.env` + `pos-secrets.env` | **Döndürülmez** (§22.3); yalnız sızıntıda | Kayıtlı Trendyol Go anahtarları açılamaz; her restoran anahtarını yeniden girer | §22.3 |
| `SENTRY_DSN` / `VITE_SENTRY_DSN` | Platform | `api.env` / `shared/web.env.production` | **Sır sayılmaz** (web DSN'i zaten tarayıcı paketinde) — yalnız kötüye kullanımda | Yok | Sentry'de DSN'i yenile → env + `pm2 restart` / web için bir sonraki deploy |
| SSH anahtarları, Hetzner/GitHub/Expo/Apple/Google/Sentry/healthchecks hesapları | Platform | ürün sahibinde | Yılda 1 **gözden geçirme** | — | §12.3 D |
| TLS sertifikası | Platform | certbot | Otomatik | — | §12.3 D (yalnız kontrol) |

ℹ️ Eski `BRIDGE_TOKEN` **tüm müşterilerde tek değerdi** (ADR-050 K6) → çözüm **ADR-052**: her restoranın kendi `cb1_` köprü anahtarı, tenant anahtarın kendisinden çözülür. Geçiş süresince eski değer yalnız canlı restorana (`TENANT_ID`) yazabilir; yeni müşteriye **asla verilmez** (§12.5 a).

### 12.3 Yıllık gece — sırayla

**Hazırlık (tek kabuk oturumunda, sonuna kadar aynı oturum):**

```bash
umask 077
TS=$(date +%Y%m%d-%H%M%S)
cp -p /root/pos-secrets.env        /root/pos-secrets.env.bak-$TS
cp -p /etc/restoran-pos/api.env    /etc/restoran-pos/api.env.bak-$TS
systemctl start pg-backup.service && systemctl show pg-backup.service -p Result   # Result=success

# ANAHTAR=değer satırını $NEW ile değiştirir. Değer argv'de görünmez, ekrana basılmaz.
set_secret() {   # set_secret <dosya> <ANAHTAR>
  grep -q "^$2=" "$1" || { echo "YOK: $2 ($1)"; return 1; }
  NEW="$NEW" K="$2" awk 'index($0, ENVIRON["K"]"=")==1 {print ENVIRON["K"]"="ENVIRON["NEW"]; next} {print}' "$1" > "$1.tmp" && mv "$1.tmp" "$1"
}
# postgresql://<rol>:<parola>@... içindeki parolayı $NEW ile değiştirir.
set_url_pw() {   # set_url_pw <dosya> <ANAHTAR> <rol>
  grep -q "^$2=postgresql://$3:" "$1" || { echo "YOK: $2/$3 ($1)"; return 1; }
  NEW="$NEW" K="$2" R="$3" awk 'index($0, ENVIRON["K"]"=")==1 {p=index($0,"@"); print ENVIRON["K"]"=postgresql://"ENVIRON["R"]":"ENVIRON["NEW"] substr($0,p); next} {print}' "$1" > "$1.tmp" && mv "$1.tmp" "$1"
}
# DB rol parolası — SQL stdin'den gider (printf kabuk iç komutu, argv'de görünmez).
set_role_pw() {  # set_role_pw <rol>
  printf "ALTER ROLE %s PASSWORD '%s';\n" "$1" "$NEW" | sudo -u postgres psql -d pos_prod -v ON_ERROR_STOP=1 -q
}
```

**Ön kontrol — biri bile geçmezse rotasyona BAŞLAMA** (yarım rotasyon, hiçbir dosyada kaydı olmayan bir DB parolası bırakabilir; `.bak` da ancak gerçek durumu yansıtıyorsa geri dönüş yoludur):

```bash
# 1) Döndürülecek her anahtar iki dosyada da var mı
for k in JWT_ACCESS_SECRET JWT_AGENT_SECRET BRIDGE_TOKEN; do
  grep -q "^$k=" /root/pos-secrets.env && grep -q "^$k=" /etc/restoran-pos/api.env || echo "YOK: $k"; done
for k in PG_APP_PASSWORD PG_CRON_PURGER_PASSWORD PG_MIGRATOR_PASSWORD; do grep -q "^$k=" /root/pos-secrets.env || echo "YOK: $k"; done
grep -q '^DATABASE_URL=postgresql://app_tenant:' /etc/restoran-pos/api.env || echo "YOK: DATABASE_URL"
grep -q '^CRON_DATABASE_URL=postgresql://cron_purger:' /etc/restoran-pos/api.env || echo "YOK: CRON_DATABASE_URL"

# 2) Kayıt (pos-secrets) ile çalışan değer (api.env) AYNI mı — değer basılmaz, yalnız sonuç
( set -a; . /root/pos-secrets.env; S_APP=$PG_APP_PASSWORD; S_CRON=$PG_CRON_PURGER_PASSWORD; S_JA=$JWT_ACCESS_SECRET; S_JG=$JWT_AGENT_SECRET; S_BT=$BRIDGE_TOKEN
  . /etc/restoran-pos/api.env
  [ "$DATABASE_URL" = "postgresql://app_tenant:${S_APP}@${DATABASE_URL#*@}" ] && echo "app: AYNI" || echo "app: FARKLI"
  [ "$CRON_DATABASE_URL" = "postgresql://cron_purger:${S_CRON}@${CRON_DATABASE_URL#*@}" ] && echo "cron: AYNI" || echo "cron: FARKLI"
  for p in "JWT_ACCESS:$S_JA:$JWT_ACCESS_SECRET" "JWT_AGENT:$S_JG:$JWT_AGENT_SECRET" "BRIDGE:$S_BT:$BRIDGE_TOKEN"; do
    IFS=: read -r n a b <<<"$p"; [ "$a" = "$b" ] && echo "$n: AYNI" || echo "$n: FARKLI"; done )

# 3) Üç rol pos-secrets'taki parolayla bağlanabiliyor mu (§7 elle rotasyonu kayda geçmemiş olabilir)
( set -a; . /root/pos-secrets.env
  PGPASSWORD="$PG_APP_PASSWORD"         psql -h 127.0.0.1 -U app_tenant  -d pos_prod -Atc 'select 1'
  PGPASSWORD="$PG_CRON_PURGER_PASSWORD" psql -h 127.0.0.1 -U cron_purger -d pos_prod -Atc 'select 1'
  PGPASSWORD="$PG_MIGRATOR_PASSWORD"    psql -h 127.0.0.1 -U migrator    -d pos_prod -Atc 'select 1' )   # üç kez 1

# 4) Önceki durumun fotoğrafı (§12.4 karşılaştırır)
sudo -u postgres psql -d pos_prod -At -c "SELECT id FROM agents WHERE revoked_at IS NULL ORDER BY id" > /root/agents-before-$TS.txt
pm2 jlist | python3 -c 'import sys,json; print([p["pm2_env"]["restart_time"] for p in json.load(sys.stdin) if p["name"]=="pos-api"][0])'   # restart sayısı — not al
stat -c '%a %U %n' /root/pos-secrets.env /etc/restoran-pos/api.env   # 600 root
```

Hepsi "AYNI", üç kez `1`, "YOK" satırı yok → devam. "FARKLI" varsa önce hangisinin gerçek olduğu bulunup kayıt düzeltilir; o gece rotasyon yapılmaz.

2026-11-25 (salt-okur prova, 1–3. adımlar): "YOK" yok · beş karşılaştırmanın beşi **AYNI** · üç rol kayıttaki parolayla bağlandı (`1`). Kayıt bugün gerçek durumla tutarlı.

⚠️ Prod'da `log_statement=none`, `log_min_duration_statement=-1`, `pg_stat_statements` **kurulu değil** (2026-11-25 okundu) → başarılı `ALTER ROLE` hiçbir yere yazılmaz. Ama `log_min_error_statement=error`: **komut hata verirse** parolayı içeren satır PostgreSQL log'una düşer. O değer zaten uygulanmamıştır — **kullanma, yeniden üret.** Bu üç ayar ileride değişirse bu not yeniden ölçülür.

🔴 **Zincir kuralı:** aşağıdaki her satır `&&` ile bağlı. Bir satır `YOK` ya da hata verirse **sonraki satıra GEÇME** — `NEW` bir sonraki atamada ezilir ve DB'de hiçbir dosyada kaydı olmayan parola kalır. Doğrudan **§12.6** geri dönüşe git.

**A — Veritabanı parolaları** (her biri: üret → rol → iki dosya):

```bash
NEW=$(openssl rand -hex 24); set_role_pw app_tenant \
  && set_secret /root/pos-secrets.env PG_APP_PASSWORD \
  && set_url_pw /etc/restoran-pos/api.env DATABASE_URL app_tenant

NEW=$(openssl rand -hex 24); set_role_pw cron_purger \
  && set_secret /root/pos-secrets.env PG_CRON_PURGER_PASSWORD \
  && set_url_pw /etc/restoran-pos/api.env CRON_DATABASE_URL cron_purger

NEW=$(openssl rand -hex 24); set_role_pw migrator \
  && set_secret /root/pos-secrets.env PG_MIGRATOR_PASSWORD
```

ℹ️ `ALTER ROLE` açık bağlantıları koparmaz; çalışan API restart'a kadar eski bağlantılarla sürer. Bu yüzden A ile restart **aynı dakikada** olmalı.

**B — JWT sırları:**

```bash
NEW=$(openssl rand -hex 48); set_secret /root/pos-secrets.env JWT_ACCESS_SECRET \
  && set_secret /etc/restoran-pos/api.env JWT_ACCESS_SECRET; unset NEW
```

**`JWT_AGENT_SECRET` — kapı (PR-3 yerel tatbikatıyla açıldı, §12.9):** ajanlar yeni sırla ancak **kayıt anahtarı hâlâ geçerliyse** geri dönebilir. Önce bak — canlı tenant'ın en az bir anahtarı `geçerli` değilse **KOŞMA** (önce §10.4 ile yeni anahtar):

```bash
sudo -u postgres psql -d pos_prod -At -c "SELECT left(id::text,8), coalesce(valid_until::text,'süresiz'),
  CASE WHEN revoked_at IS NULL AND (valid_until IS NULL OR valid_until > now() + interval '1 hour') THEN 'geçerli' ELSE 'GEÇERSİZ' END
  FROM agent_registration_keys ORDER BY created_at"      # 2026-11-25: df6c2e0a (canlı) süresiz, geçerli

NEW=$(openssl rand -hex 48); set_secret /root/pos-secrets.env JWT_AGENT_SECRET \
  && set_secret /etc/restoran-pos/api.env JWT_AGENT_SECRET; unset NEW
```

Beklenen (C'deki restart'tan sonra): her ajan önce birkaç `fetch hatası` (restart anı), sonra `401 alındı` → `refresh failed HTTP 401, re-registering` → normal sorgu. §12.4/3'teki id karşılaştırması **aynı** çıkmalı.

**C — Tek restart, sonra §12.4:**

```bash
diff <(cut -d= -f1 /etc/restoran-pos/api.env.bak-$TS) <(cut -d= -f1 /etc/restoran-pos/api.env) && echo "api.env anahtar adları aynı"
diff <(cut -d= -f1 /root/pos-secrets.env.bak-$TS)     <(cut -d= -f1 /root/pos-secrets.env)     && echo "pos-secrets anahtar adları aynı"
pm2 restart pos-api --time       # env run-api.sh içinde yeniden okunur; --update-env gerekmez
```

**D — Gözden geçirme (değer üretilmez):**

```bash
cat /root/.ssh/authorized_keys | awk '{print $NF}'   # yalnız tanınan anahtar adları (2026-11-25: 1 satır)
systemctl list-timers --all | grep certbot           # certbot.timer var ve yakın bir "NEXT" gösteriyor
certbot certificates | grep -E 'Expiry|Domains'
```
Hesaplar (Hetzner, GitHub, Expo, Apple, Google Play, Sentry, healthchecks.io, Namecheap): **2FA açık mı**, tanımadığın oturum/anahtar/erişim jetonu var mı — ürün sahibi kendi tarayıcısından bakar.

**E — Storage Box anahtarı:** `backup-strategy.md` §5.2. **F — `BRIDGE_TOKEN`:** canlı restoran `cb1_` anahtarına geçtiyse (§12.5 b) **atla**; geçmediyse §12.5 "Geçiş dönemi" (dükkân PC'si açıkken). `cb1_` anahtarları yıllık geceye dahil değildir.

### 12.4 Doğrulama (her rotasyondan sonra)

1. API **kararlı**: ön kontroldeki `pm2 jlist` satırıyla restart sayısını **~30 sn arayla iki kez** oku → ikisi de "önceki + 1" olmalı, artmaya devam etmemeli. (`CRON_DATABASE_URL` ya da DB parolası yanlışsa süreç önce dinlemeye başlar, açılış kontrolünde `process.exit(1)` ile çıkar → PM2'de **yeniden başlama döngüsü**; `pm2 ls` o an `online` gösterebilir, tek bakış yetmez.) · `grep '"level":50' /root/.pm2/logs/pos-api-out.log | tail` → **yeni satır yok**.
2. §4 smoke: health · `/` · socket.io · token'sız 5 uç **401** (500 yok).
3. Ajanlar: §4 `last_seen_at` sorgusu → üç ajan **≤ 1 dk** içinde taze. **Aynı satırlar** mı: `sudo -u postgres psql -d pos_prod -At -c "SELECT id FROM agents WHERE revoked_at IS NULL ORDER BY id" | diff /root/agents-before-$TS.txt - && echo "ajan id'leri aynı"` (yalnız sayıya bakmak, yeniden kaydın yeni satır açıp eskisini iptal etmesini göremez).
4. Kullanıcı: önceden giriş yapılmış bir web sekmesi ve garson telefonu **çıkış yapmadan** çalışmaya devam ediyor; masa ekranında canlı güncelleme geliyor.
5. Migrator (A'da döndüyse): `( set -a; . /root/pos-secrets.env; PGPASSWORD="$PG_MIGRATOR_PASSWORD" psql -h 127.0.0.1 -U migrator -d pos_prod -Atc 'select 1' )` → `1`.
6. Kâğıt: bir mutfak fişi (yazıcı yolu uçtan uca).

7. İzinler: `stat -c '%a %U %n' /root/pos-secrets.env /etc/restoran-pos/api.env` → yine `600 root` (`mv` izni `.tmp`'den alır; `umask 077` sayesinde aynı kalmalı).

Hepsi geçince `.bak-$TS` ve `agents-before-$TS.txt` dosyaları **ertesi gün** `shred -u` ile silinir (`.bak`'larda artık geçersiz ama eski sırlar var).

### 12.5 Caller ID köprü anahtarı — restoran başına `cb1_` (ADR-052) + geçiş dönemi `BRIDGE_TOKEN`

**Ne değişti (sade):** eskiden tüm restoranların Caller ID köprüsü aynı gizli anahtarı taşıyordu. Artık her restoranın **kendi** anahtarı var (`cb1_…`); bir restoranın anahtarı **yalnız o restorana** arama yazabilir. Anahtar sunucuda bir betikle üretilir, **yalnız dosyaya** yazılır (ekrana basılmaz), dükkân PC'sine **dosya olarak** taşınır.

- Biçim: `cb1_<restoranın tenant UUID'si, tiresiz, 32 küçük harf hex>_<43 karakter>` = **80 karakter**. Doğrulama kalıbı: `^cb1_[0-9a-f]{32}_[A-Za-z0-9_-]{43}$`.
- Betik: `apps/api/scripts/caller-bridge-key.ts` — kipler `issue` (ilk anahtar) · `rotate` (yeni anahtar, eskisi `--grace-days` gün daha geçerli; varsayılan 7, 1–30) · `revoke --after-grace` (süresi dolan eskileri iptal) · `revoke --now` (sızıntı: o restoranın **tüm** anahtarları hemen iptal).
- Betiğin kuralları: hedef restoran `--tenant-id` ile açıkça verilir · `--actor` **o restoranın admin** kullanıcısı (kullanıcı adı ya da e-posta) olmalı, değilse reddeder · anahtar `/root/caller-bridge-key-<slug>.txt` dosyasına (izin `600`) yazılır; **dosya zaten varsa üzerine yazmaz, reddeder** (`--out <yol>` ile başka yol verilebilir) · ekrana yalnız dosya yolu ve `anahtar id=…` çıkar · `issue` o restoranın kullanılabilir anahtarı varsa reddeder (→ `rotate`), `rotate` hiç yoksa reddeder (→ `issue`) · her işlem denetim kaydına düşer (`caller_bridge.key_issued` / `key_rotated` / `key_revoked`).
- API tarafı: `cb1_` anahtarında restoran **anahtarın kendisinden** çözülür; köprünün gönderdiği `X-Tenant-Id` isteğe bağlıdır ama gelirse anahtarın restoranına **eşit olmalı**. Her hata aynı cevaptır: **401 `BRIDGE_TOKEN_INVALID`** (sebebini söylemez). Restoran başına dakikada 60 istek sınırı → aşılırsa 429 `BRIDGE_RATE_LIMITED`.
- Log'lar (`/root/.pm2/logs/pos-api-out*.log` — `error.log` DEĞİL, §9.1): `caller_id.bridge.legacy_token` (info — eski ortak anahtarla her başarılı arama; **kaldırma sayacı**) · `caller_id.bridge.legacy_tenant_rejected` (warn — eski anahtar başka restoran için denendi) · `caller_id.bridge.key_rejected` (warn — `cb1_` reddedildi). Bu satırlarda telefon numarası ve anahtar **yoktur**.
- Sır taşıma kuralı (§12.1, ADR-044 dersi): `scp` ile dizüstüne → **RustDesk dosya aktarma** ile dükkân PC'sinde yönetici kullanıcının profil klasörüne (`$env:USERPROFILE`). Anahtar ve `.ps1` **asla yapıştırılmaz.** İş bitince sunucuda `shred -u /root/caller-bridge-key-<slug>.txt`, dizüstündeki kopya silinir.

🔴 **Ön koşul:** canlı sürüm ADR-052 PR-2 + PR-3'ü içermeli (mig `073` + betik) — yani K7 **A** adımı (gece yayını) inmiş olmalı. Aşağıdaki hazırlığın iki kontrolü bunu ölçer.

**Ortak hazırlık** (sunucuda `root`, her alt bölümden önce, sonuna kadar **aynı kabuk oturumu**; desen §10.4 Dalga D'nin ADR-047 sonrası yolu):

```bash
umask 077
cd /srv/restoran-pos/current/apps/api
set -a; source /etc/restoran-pos/api.env; set +a   # DATABASE_URL = app_tenant (betiğin tercih ettiği rol; force-RLS gerçekten ısırır). Parola komut satırına YAZILMAZ
test -f scripts/caller-bridge-key.ts && echo "betik var"                               # yoksa: önce yayın (K7 A)
sudo -u postgres psql -d pos_prod -At -c "SELECT count(*) FROM caller_bridge_keys"   # hata verirse: mig 073 yok → önce yayın

cbk()  { ./node_modules/.bin/tsx scripts/caller-bridge-key.ts "$@"; }
tid()  { sudo -u postgres psql -d pos_prod -At -c "SELECT id FROM tenants WHERE slug='$1' AND deleted_at IS NULL"; }
keys() {  # keys <tenant uuid> — o restoranın anahtar satırları (anahtar/hash basılmaz)
  sudo -u postgres psql -d pos_prod -c "SELECT left(id::text,8) AS id, created_at, valid_until, revoked_at, last_used_at,
    CASE WHEN revoked_at IS NULL AND (valid_until IS NULL OR valid_until > now()) THEN 'kullanılabilir' ELSE 'geçersiz' END AS durum
    FROM caller_bridge_keys WHERE tenant_id = '$1' ORDER BY created_at"; }
calls() {  # calls — son 15 dakikada restoran başına arama kaydı sayısı (numara basılmaz)
  sudo -u postgres psql -d pos_prod -c "SELECT t.slug, count(c.id) FROM tenants t LEFT JOIN call_logs c
    ON c.tenant_id = t.id AND c.created_at > now() - interval '15 minutes' GROUP BY t.slug ORDER BY t.slug"; }
```

ℹ️ `last_used_at` yalnız **başarılı** doğrulamada ve en fazla **5 dakikada bir** yazılır → "taze" = son test aramasından sonraki birkaç dakika içinde. Boşsa o anahtar **hiç kullanılmamış** demektir.

⚠️ **Belirsiz sonuç (security-reviewer notu):** betik çalışırken bağlantı tam kayıt (COMMIT) anında koparsa, anahtar DB'ye yazılmış ama betik hata verip dosyayı silmiş olabilir — yani elinde olmayan bir anahtar kayıtlı kalır. Betiği "tekrar `issue`" diye koşma (kullanılabilir anahtar var diye reddeder). Önce `keys "$T"` ile bak; elinde dosya yoksa **`rotate`** ile yeni anahtar al (kayıtlı ama kayıp olan, grace sonunda kendiliğinden ölür) — kayıp anahtarın beklemeden ölmesi istenirse `revoke --now` ardından `issue`.

#### (a) Yeni müşteri — ilk anahtar

Kurulum günü, ürün sahibi uzaktan bağlıyken (ADR-052 S3; müdür ekranında anahtar **yok**). Köprünün kendisi `docs/ops/caller-bridge-kurulum-smoke.md` ile kurulur; `BridgeToken` ve `TenantId` alanları **elle doldurulmaz** (dosyadaki `REPLACE_ME` kalır), aşağıdaki `.ps1` ikisini de yazar. **Yeni müşteriye eski ortak `BRIDGE_TOKEN` asla verilmez** (zaten yalnız canlı restorana yazabilir → 401).

```bash
T=$(tid <müşterinin-slug>); echo "$T"     # boşsa: slug yanlış ya da restoran silinmiş
cbk issue --tenant-id "$T" --actor <o restoranın admin kullanıcı adı veya e-postası>
#   → [caller-bridge-key] anahtar dosyası: /root/caller-bridge-key-<slug>.txt
#   → [caller-bridge-key] anahtar id=…
keys "$T"                                 # 1 satır, kullanılabilir, last_used_at boş
```

Sonra dosya + `.ps1` (aşağıda, (b) C adımındakiyle **aynı dosya**) dükkân PC'sine taşınır ve çalıştırılır. Kabul: test araması → o restoranın ekranında açılır pencere · `keys "$T"` → `last_used_at` dolu · `calls` → o restoranda yeni satır. Sonra `shred -u /root/caller-bridge-key-<slug>.txt`.

#### (b) Canlı restoranın geçişi — ADR-052 K7 B + C

**B — Demo kanıtı** (canlıya dokunmaz, gündüz olabilir). Anahtar yalnız kabuk değişkeninde durur; `curl`'e başlık **dosyadan** (`-H @dosya`) ve gövde **stdin**'den verilir → süreç listesinde ve ekranda görünmez. Numaralar **kurgu**dur.

```bash
DEMO=$(tid demo); LIVE=$(tid dilan-pide); echo "$DEMO $LIVE"
cbk issue --tenant-id "$DEMO" --actor <demo restoranın admin kullanıcı adı veya e-postası>
K=$(cat /root/caller-bridge-key-demo.txt)
H=$(mktemp)
post() {  # post <X-Bridge-Token> <X-Tenant-Id ya da ""> <kurgu numara> → HTTP kodunu basar
  { printf 'X-Bridge-Token: %s\n' "$1"; [ -n "$2" ] && printf 'X-Tenant-Id: %s\n' "$2"; printf 'Content-Type: application/json\n'; } > "$H"
  printf '{"rawPhone":"%s","lineNumber":1,"receivedAt":"%s"}' "$3" "$(date -u +%Y-%m-%dT%H:%M:%S+00:00)" \
    | curl -s -o /dev/null -w '%{http_code}\n' -H @"$H" --data-binary @- https://restoranpos.org/api/bridge/caller-id/incoming
}
calls                                                          # ÖNCE: demo ve dilan-pide sayıları not al
post "$K" "$DEMO" 05550000001                                  # 200 — demo anahtarı + demo başlığı
post "$K" ""      05550000002                                  # 200 — başlıksız da çalışır (restoran anahtardan)
post "$K" "$LIVE" 05550000003                                  # 401 — demo anahtarı + canlı restoran başlığı
K2="cb1_$(printf %s "$LIVE" | tr -d -)_${K#cb1_*_}"            # aynı sır, öneki canlı restorana çevrilmiş
post "$K2" ""     05550000004                                  # 401 — önek güven vermez
post "$BRIDGE_TOKEN" "$DEMO" 05550000005                       # 401 — eski ortak anahtar demo'ya yazamaz (PR-1 kilidi)
calls                                                          # SONRA: demo +2 · dilan-pide +0
keys "$DEMO"                                                   # last_used_at dolu
shred -u "$H"; unset K K2
```

Kabul: kodlar sırayla **200 · 200 · 401 · 401 · 401** · `calls` demo'da **+2**, dilan-pide'de **+0** · `grep -h 'caller_id.bridge.key_rejected' /root/.pm2/logs/pos-api-out*.log | tail -3` → son iki 401'in satırları. Geri dönüş: `cbk revoke --tenant-id "$DEMO" --actor <demo admin> --now` (canlıya hiç dokunulmadı). Bitince `shred -u /root/caller-bridge-key-demo.txt` (demo anahtarı bir sonraki demo kurulumu için gerekmez; gerekirse `rotate`).

**C — Canlı restoran** (ADR-052 S2: **restoran kapalıyken**, gece yayınının ertesi sabahı açılıştan önce; dükkân PC'si açık). Yeniden başlatma birkaç saniye sürer, o anda gelen arama kaybolabilir — bu yüzden kapalıyken.

```bash
LIVE=$(tid dilan-pide); echo "$LIVE"
cbk issue --tenant-id "$LIVE" --actor <canlı restoranın admin kullanıcı adı veya e-postası>
keys "$LIVE"                                                   # 1 satır, kullanılabilir, last_used_at boş
grep -h 'caller_id.bridge.legacy_token' /root/.pm2/logs/pos-api-out*.log | tail -1   # eski anahtarın son kullanımı (not al)
```

Dosya `/root/caller-bridge-key-dilan-pide.txt` + aşağıdaki `.ps1` → `scp` → **RustDesk dosya aktarma** → dükkân PC'sinde `$env:USERPROFILE`. ⚠️ **Hedef klasörü doğrula (2026-11-28 canlı geçişte yaşandı):** RustDesk dosyaları sağ bölmede o an açık olan klasöre koyar — ilk koşumda klasör olarak gitti ve `C:\caller-bridge-gecis\` altına düştü, `-File` "does not exist" dedi. `.ps1`'den önce dükkân PC'sinde `Get-ChildItem $env:USERPROFILE -Filter 'caller-bridge-key-*' | Select-Object Name` → **iki satır** (`…-<slug>.txt` + `…-yaz.ps1`) görünmeli; görünmezse `Get-ChildItem C:\ -Recurse -Filter 'caller-bridge-key-*' -ErrorAction SilentlyContinue | Select-Object FullName` ile bul ve `Move-Item <bulunan klasör>\caller-bridge-key-* $env:USERPROFILE`. Sonra **yönetici PowerShell** ile `.ps1` (yapıştırılmaz; dosya olarak çalıştırılır): `powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\caller-bridge-key-yaz.ps1"` — dosya Windows PowerShell 5.1'de Türkçe mesajların bozulmaması için **UTF-8 BOM'lu** kaydedilir.

```powershell
# caller-bridge-key-yaz.ps1 — ADR-052: cb1_ anahtarını appsettings.json'a yazar, servisi yeniden başlatır
$ErrorActionPreference = 'Stop'
$files = @(Get-ChildItem (Join-Path $env:USERPROFILE 'caller-bridge-key-*.txt'))
if ($files.Count -ne 1) { throw "Profil klasöründe tam 1 anahtar dosyası olmalı (bulunan: $($files.Count))" }
$tok = (Get-Content -Raw $files[0].FullName).Trim()
if ($tok -cnotmatch '^cb1_[0-9a-f]{32}_[A-Za-z0-9_-]{43}$') { throw 'Anahtar biçimi hatalı (cb1_, 80 karakter bekleniyor)' }
$h = $tok.Substring(4, 32)
$uuid = '{0}-{1}-{2}-{3}-{4}' -f $h.Substring(0,8), $h.Substring(8,4), $h.Substring(12,4), $h.Substring(16,4), $h.Substring(20,12)
$svc = Get-CimInstance Win32_Service -Filter "Name='restoran-pos-caller-bridge'"
if ($null -eq $svc) { throw 'restoran-pos-caller-bridge servisi yok' }
$cfg = Join-Path (Split-Path $svc.PathName.Trim('"')) 'appsettings.json'
$j = Get-Content -Raw $cfg | ConvertFrom-Json
$cur = [string]$j.Bridge.TenantId
if ($cur -ne '' -and $cur -ne 'REPLACE_ME' -and $cur.ToLower() -ne $uuid) { throw "Anahtar bu restoranın değil: TenantId $cur, anahtar $uuid" }
Copy-Item $cfg "$cfg.bak-$(Get-Date -f yyyyMMdd-HHmmss)"
$j.Bridge.BridgeToken = $tok
$j.Bridge.TenantId = $uuid
$j | ConvertTo-Json -Depth 10 | Set-Content -Encoding UTF8 $cfg
Restart-Service restoran-pos-caller-bridge
Remove-Item $files[0].FullName
Write-Output "Tamam: anahtar yazıldı, servis yeniden başlatıldı (TenantId $uuid)"
```

`-cnotmatch` **büyük/küçük harf duyarlı**dır (PowerShell'in düz `-notmatch`'i değildir — büyük harfli bir bozulmayı kaçırırdı). Betik `TenantId`'yi anahtarın önekinden yazar; dosyada başka bir restoranın UUID'si varsa **dokunmadan durur** (yanlış PC'ye yanlış dosya).

Kabul kanıtı (**200 tek başına kanıt değildir**):
1. Test araması (kendi cep telefonundan dükkânı ara) → Caller ID istasyonunun ekranında açılır pencere.
2. DB: `keys "$LIVE"` → yeni anahtarın `last_used_at`'i test aramasının dakikasında.
3. Eski sayaç durdu: `grep -h 'caller_id.bridge.legacy_token' /root/.pm2/logs/pos-api-out*.log | tail -1` → zamanı geçişten **önce** (test aramasından sonra yeni satır yok).
4. Çapraz negatif, ters yön (ADR-052 PR tablosu "iki yön"): dosya sunucuda henüz silinmeden, aynı kabukta `DEMO=$(tid demo); H=$(mktemp)` + B'deki `post()` tanımı (kabuk yeniyse o satırları yeniden koş) → `K=$(cat /root/caller-bridge-key-dilan-pide.txt)` → `calls` → `post "$K" "$DEMO" 05550000006` → **401** → `calls` demo'da **+0** → `shred -u "$H"; unset K`.
5. Bitince sunucuda `shred -u /root/caller-bridge-key-dilan-pide.txt`.

Geri dönüş: dükkân PC'sinde `appsettings.json.bak-*` (en yenisi) `appsettings.json` üzerine geri kopyalanır → `Restart-Service restoran-pos-caller-bridge`. Eski ortak anahtar PR-5'e kadar **hâlâ geçerli** olduğu için Caller ID hemen eski hâline döner. *Doğrulanmamış:* servis adı ve `PathName`'in tırnaklı tek yol olduğu — ilk koşumda `$svc.PathName` önce **okunur** (aşağıdaki (g)'deki not aynen geçerli).

#### (c) Rotasyon (PC el değiştirdi / şüphe var ama kanıt yok)

```bash
T=$(tid <slug>)
cbk rotate --tenant-id "$T" --actor <admin> --grace-days 7     # eski anahtar 7 gün daha geçerli
keys "$T"                                                      # yeni satır (valid_until boş) + eski satır(lar) (valid_until = 7 gün sonra)
```

Dosya + `.ps1` (aynı betik) → dükkân PC'si → kabul (b)'deki 1–2. **Grace dolmadan köprüye yeni anahtar yazılmalı:** köprü anahtarı her aramada kullanılır; grace bitince eski anahtar **hemen** susar ve köprü güncellenmemişse o restoranda Caller ID kesilir (sipariş etkilenmez). Dosya zaten varsa betik reddeder → eskisini `shred -u` ile sil ya da `--out` ver.

#### (d) Sızıntı — anahtar çalındı / başkasının eline geçti (ADR-052 S5)

```bash
T=$(tid <slug>)
cbk revoke --tenant-id "$T" --actor <admin> --now     # o restoranın TÜM anahtarları hemen iptal
cbk issue  --tenant-id "$T" --actor <admin>           # yeni anahtar → dosya + .ps1 → (b)'deki kabul 1–2
```

`--now` ile yeni anahtar köprüye yazılana kadar **o restoranda arayan numara ekranda görünmez** (diğer restoranlar ve sipariş alma etkilenmez). Pencere beklenmez; servis saatindeyse ürün sahibinin açık onayıyla (§12.7). Olay `docs/ops/` altında kayda geçer. Sahte arama denemesi varsa `pos-api-out*.log`'da `caller_id.bridge.key_rejected` artar.

#### (e) Grace sonrası temizlik

```bash
cbk revoke --tenant-id "$T" --actor <admin> --after-grace
```

Yalnız **grace'i dolmuş** eski anahtarları iptal eder. En yeni anahtarın `last_used_at`'i boşsa (köprü yeni anahtara hiç geçmemiş) **reddeder** — bu bir güvenliktir: önce köprüyü (c)'ye göre güncelle. Grace'i henüz dolmamış anahtar varsa 0 satır iptal eder (zararsız); süre dolunca tekrar koş.

#### (f) Eski ortak `BRIDGE_TOKEN`'ın kaldırılması — ADR-052 K5.3 → PR-5

Üç ölçüt **birlikte** sağlanınca ayrı PR (PR-5) açılır; kanıtlar PR açıklamasına yazılır:
1. Canlı restoranın `cb1_` anahtarının `last_used_at`'i taze (`keys "$LIVE"`).
2. Eski sayaç **art arda 7 gün sıfır**. Döndürülmüş günlük dosyalar dahil (`*` şart — §9.1); her gün için toplam satır sayısı da basılır ki "log yok" ile "sıfır" karışmasın:
   ```bash
   for d in 1 2 3 4 5 6 7; do D=$(date -d "-$d day" +%F)
     printf '%s  toplam=%s  legacy=%s\n' "$D" "$(grep -h "^$D" /root/.pm2/logs/pos-api-out*.log | wc -l)" \
       "$(grep -h "^$D" /root/.pm2/logs/pos-api-out*.log | grep -c 'caller_id.bridge.legacy_token')"; done
   ```
   → yedi satırda da `toplam` > 0 ve `legacy=0`.
3. Prod'da başka hiçbir köprü eski anahtarla kurulmamış (yeni müşteriler (a) ile `cb1_` aldı).

PR-5 sonrası: eski dal + `requireTenantHeader` koddan silinir, `BRIDGE_TOKEN` `api.env` ve `pos-secrets.env`'den çıkar, §12.2 / §12.3 / §3 satırları ve aşağıdaki (g) bölümü düşer.

#### (g) Geçiş dönemi — eski ortak `BRIDGE_TOKEN` rotasyonu

Yalnız canlı restoran (b) C ile `cb1_`'e **geçmeden önce** ve bu değerden şüphe edilirse. Geçtikten sonra bu değeri döndürmek gereksizdir (köprü kullanmaz) — PR-5'i bekle.

Kesinti penceresini kısa tutmak için sıra: **önce dosyayı taşı, sonra sunucu değişimi ve köprü güncellemesi art arda.**

```bash
# 1) Sunucuda — yalnız üret (henüz hiçbir yer değişmedi)
umask 077; openssl rand -hex 32 > /root/bridge-token.txt
```

2) `scp` ile dizüstüne → **RustDesk dosya aktarma** ile dükkân PC'sinde **yönetici kullanıcının profil klasörüne** (`$env:USERPROFILE`; `C:\Temp` gibi kökten izin alan klasör **değil** — orayı `Users` grubu okuyabilir). Aşağıdaki PowerShell de **`.ps1` dosyası olarak** aynı yolla taşınır; RustDesk konsoluna **yapıştırılmaz** (ADR-044 dersi: karakter bozar).

```bash
# 3) Sunucuda — değiştir + restart (bu andan köprü güncellenene dek Caller ID çalışmaz)
NEW=$(cat /root/bridge-token.txt); set_secret /root/pos-secrets.env BRIDGE_TOKEN \
  && set_secret /etc/restoran-pos/api.env BRIDGE_TOKEN; unset NEW
pm2 restart pos-api --time
```

4) Hemen ardından dükkân PC'sinde **yönetici PowerShell** ile `.ps1`:

```powershell
$tokFile = Join-Path $env:USERPROFILE 'bridge-token.txt'
$svc = Get-CimInstance Win32_Service -Filter "Name='restoran-pos-caller-bridge'"
$cfg = Join-Path (Split-Path $svc.PathName.Trim('"')) 'appsettings.json'
Copy-Item $cfg "$cfg.bak-$(Get-Date -f yyyyMMdd-HHmmss)"
$tok = (Get-Content -Raw $tokFile).Trim()
if ($tok -notmatch '^[0-9a-f]{64}$') { throw 'Anahtar biçimi hatalı' }
$j = Get-Content -Raw $cfg | ConvertFrom-Json
$j.Bridge.BridgeToken = $tok
$j | ConvertTo-Json -Depth 10 | Set-Content -Encoding UTF8 $cfg
Restart-Service restoran-pos-caller-bridge
Remove-Item $tokFile
```

*Doğrulanmamış:* servis adı ve `PathName`'in tırnaklı tek yol olduğu (README'deki ad `restoran-pos-caller-bridge`) — ilk koşumda `$svc.PathName` önce **okunur**. `Remove-Item` güvenli silme değildir; dosya profil klasöründe ve sır zaten yalnız bu PC'de kullanıldığı için kabul. Kanıt: bir test araması → açılır pencere görünür; API log'unda `/bridge/caller-id/incoming` için 401 yok. Bitince sunucuda `shred -u /root/bridge-token.txt` ve dizüstündeki kopya silinir.

### 12.6 Geri dönüş

Doğrulama geçmezse (aynı kabuk oturumunda, `$TS` duruyor):

```bash
( set -a; . /root/pos-secrets.env.bak-$TS; set +a
  printf "ALTER ROLE app_tenant PASSWORD '%s';\nALTER ROLE cron_purger PASSWORD '%s';\nALTER ROLE migrator PASSWORD '%s';\n" \
    "$PG_APP_PASSWORD" "$PG_CRON_PURGER_PASSWORD" "$PG_MIGRATOR_PASSWORD" \
  | sudo -u postgres psql -d pos_prod -v ON_ERROR_STOP=1 -q )
cp -p /root/pos-secrets.env.bak-$TS     /root/pos-secrets.env
cp -p /etc/restoran-pos/api.env.bak-$TS /etc/restoran-pos/api.env
pm2 restart pos-api --time
```

Sonra §12.4 yeniden. JWT dönüşü kimseyi çıkarmaz (aynı sessiz yenileme). `BRIDGE_TOKEN` döndüyse köprüde de `appsettings.json.bak-*` geri konur.

### 12.7 Sızıntı şüphesinde

İlgili sır **pencere beklenmeden** döndürülür — servis saatindeyse **ürün sahibinin açık onayıyla** (ADR-049 S1 emsali). Yalnız o sırrın satırı koşulur (hazırlık + ilgili A/B/§12.5 satırı + C + §12.4). Olay `docs/ops/` altında tarih, şüphe kaynağı, döndürülen sır ve doğrulama sonucuyla kayda geçer. Ajan kayıt anahtarı için `--grace-days 0` (§10.4).

⚠️ **`JWT_AGENT_SECRET` servis saatinde döndürülürse:** her ajan ≈ 15 sn yazdıramaz (§12.9). Kâğıt yedeği (ADR-031 K10) hazır olsun; §12.4/3 ajan id karşılaştırması → ajan dönmediyse ilgili servisi yeniden başlat; o da yetmezse §10.4 Dalga D yordamıyla yeni kayıt anahtarı ver.

### 12.8 Son rotasyon kaydı

| Sır | Son rotasyon | Not |
|---|---|---|
| `JWT_ACCESS_SECRET` | *Doğrulanmamış* — ilk kurulumdan (2026-07-04) beri değişmediği varsayılıyor | |
| `JWT_AGENT_SECRET` | *Doğrulanmamış* — aynı | ✅ PR-3 yerel tatbikat 2026-11-25: ajan aynı satırla döndü (§12.9); prod ölçümü ilk rotasyon gecesinde |
| `PG_APP_PASSWORD` | *Doğrulanmamış* — aynı | |
| `PG_CRON_PURGER_PASSWORD` | *Doğrulanmamış* — §6.1.1 aktivasyonundan beri | |
| `PG_MIGRATOR_PASSWORD` | *Doğrulanmamış* — §7 elle rotasyonu kayda geçmemiş | |
| `PG_APP_SIGNUP_PASSWORD` | Henüz üretilmedi (§16.1) | İlk üretim tarihi buraya |
| `BRIDGE_TOKEN` | *Doğrulanmamış* — ilk kurulumdan beri | |
| Ajan kayıt anahtarı (`pk2_`, canlı tenant) | **2026-11-17** (ADR-044 Dalga D) | |
| Caller ID köprü anahtarı (`cb1_`, canlı tenant) | **2026-11-28** (ADR-052 K7 C, `issue`, id `cf65cfea`) | Servis saatinde, ürün sahibi riski kabul etti (emsal değil). Kanıt: test araması → açılır pencere · `last_used_at` 15:49:09 TR = arama saniyesi · `legacy_token` sayacı geçişten önceki 3'te durdu · ters çapraz (canlı anahtar + demo başlığı) → 401, demo +0 · sunucu ve dizüstü kopyası silindi. Eski ortak `BRIDGE_TOKEN` kaldırma (PR-5) en erken **2026-12-05** (§12.5 f) |
| Storage Box SSH anahtarı | *Doğrulanmamış* — kurulumdan (2026-08-11) beri | |
| Hesap / SSH gözden geçirmesi | — | |

**Sıradaki toplu gece:** Ocak 2027'nin ilk Pazartesi gecesi (takvim hatırlatması 4 Ocak 2027).

### 12.9 Tatbikat kaydı — `JWT_AGENT_SECRET` (ADR-050 PR-3, yerel, 2026-11-25)

**Soru:** ajan sırrı değişince yazıcı ajanları kendiliğinden dönüyor mu, ve **aynı `agents` satırıyla** mı (yazıcı hedeflemesi `print_jobs.target_agent_id` → `agents.id`'ye bağlı; yeni satır = eşleşme kaybı)?

**Düzen:** yerel `pos_dev`'in kopyası `pos_drill` (bekleyen işler silinmiş — ajan eski deneme fişlerini almasın) · API `:3101` · ajan v0.0.5 kaynaktan, `pk2_` anahtarı (`rotate-agent-key.ts`), parmak izi `drill-ops12-pr3`, yazıcı `127.0.0.1:9` (basılacak gerçek yazıcı yok), uzun-poll 5 sn.

| Adım | Sonuç |
|---|---|
| Sır A ile kayıt | `register OK`, `204` döngüsü |
| API kapat → sır **B** ile aç (1. rotasyon) | ajan: 3× `fetch hatası` (1/3/9 sn geri çekilme) → `401` → `refresh failed HTTP 401, re-registering` → `204` döngüsü |
| B → A (2. rotasyon, saatli ölçüm) | API ayakta +7,9 sn · yeniden kayıt +13,9 sn · ilk boş-kuyruk yanıtı +18,9 sn (5 sn'lik uzun-poll beklemesi dahil) — süreler kill anından |
| `agents` tablosu (önce / 1. sonra / 2. sonra) | **birebir aynı**: id, parmak izi, `registration_key_id`, `revoked_at`; satır sayısı 4 → 4 |

**Koddan teyit** (`apps/api/src/routes/print-jobs.ts` register): aynı tenant + aynı parmak izi → mevcut satır yeniden kullanılır (yalnız `agent_version` ve v2'de `registration_key_id` tazelenir); prod'daki üç ajanın parmak izi servis ortamında sabit verildiği için aynı yol işler.

**Sonuç:** kapı açıldı (§12.3 B). Prod'daki gerçek süre: restart ≈ 7 sn + ajanın geri çekilme adımı (en kötü ≈ 9 sn) → yazıcı başına ≈ 15 sn kesinti, gece penceresinde. **Ön koşul:** kayıt anahtarı geçerli — 2026-11-25'te canlı anahtar `df6c2e0a` süresiz. Prod ölçümü ilk gerçek rotasyon gecesinde §12.8'e yazılır.

**Yan bulgu (tatbikat sırasında):** dizüstündeki eski ajan yapılandırması (`%PROGRAMDATA%\restoran-pos\print-agent.json`, yazıcı `192.168.1.100:9100`) `PRINT_AGENT_CONFIG_PATH` verilmezse **env'deki yazıcıyı ezer**. İlk denemede ajan `pos_dev`'deki haziran tarihli 2 deneme fişini aldı; o adreste yazıcı olmadığı için `TCP timeout` → hiçbir şey basılmadı, iki iş `failed` oldu. Ders: yerel ajan denemesi **ayrı DB + açık `PRINT_AGENT_CONFIG_PATH`** ile yapılır.

## 13. Abonelik işlemleri (ADR-053 K6)

Bir işletmenin aboneliğini elle değiştirmenin iki yolu var: platform yönetim ekranı (§20, açıldıktan sonra) ve her zaman çalışan yedek yol `apps/api/scripts/subscription.ts` (ADR-065 K8). Kilidi koyan saatlik süpürmedir (§13.4); bu betik kilit **koymaz**, yalnız açar/uzatır/işaretler. Her değişiklik `audit_logs`'a `subscription.*` satırı yazar; API değişikliği **≤ 30 sn** içinde görür (önbellek).

### 13.1 Nasıl koşulur

`/srv/restoran-pos/current/apps/api` içinde, `root` olarak, bootstrap ile aynı kalıp (§10.3 bootstrap satırı): betik **yalnız** `MIGRATOR_DATABASE_URL` ile bağlanır, `TENANT_ID` (canlı restoran) **zorunlu** ve var olan bir işletmeyi göstermeli — yoksa yazmadan reddeder.

```bash
 ( set -a; . /etc/restoran-pos/api.env; . /root/pos-secrets.env; set +a
   MIGRATOR_DATABASE_URL="postgresql://migrator:${PG_MIGRATOR_PASSWORD}@127.0.0.1:5432/pos_prod" \
   ./node_modules/.bin/tsx scripts/subscription.ts status --tenant-id <uuid> )
```

Önce **her zaman** `status`, değiştiren kiplerde önce **`--dry-run`** (işlem gerçekten geri alınır), sonra aynı komut `--dry-run`'sız.

### 13.2 Kipler

| İş | Komut (`… scripts/subscription.ts` sonrası) | Kural |
|---|---|---|
| Durumu gör (salt-okur) | `status --tenant-id <uuid>` | — |
| Denemeyi uzat | `extend-trial --tenant-id <uuid> --days N --operator ilhan` | N 1–30. Süren denemede bitiş N gün ileri; süresi dolmuş/deneme kilitli işletmede **bugünden** N gün ve kilit açılır. Ödeme kilidinde **ret** (→ havale işaretle) |
| Havale/EFT alındı | `record-payment --tenant-id <uuid> --until YYYY-MM-DD --amount-cents N --method transfer --reference EFT-20261201-4471 --operator ilhan` | `--until` = ödenen **son gün** (o günün sonuna kadar açık), en çok **400 gün** ileri. Tutar **kuruş, tam sayı** (1.500,00 TL → `150000`). Referans **boşluksuz** dekont/işlem no (harf, rakam, `. _ / # : -`). Kilitliyse aynı adımda açar. Dönem kısaltılamaz |
| Kilidi ödemesiz aç (jest/düzeltme) | `unlock --tenant-id <uuid> --to trial --days N --operator ilhan` · `unlock … --to active --until YYYY-MM-DD …` | Yalnız kilitli işletmede |
| Ücretsiz iç hesap | `set-complimentary --tenant-id <uuid> --reason reference_customer\|demo\|goodwill\|other --operator ilhan` | Satırı yoksa oluşturur |

**Betiğin reddettikleri (hiçbir şey yazılmaz, çıkış `1`, mesaj `[subscription] reddedildi:` ile başlar):** **tanınmayan, yanlış yazılmış ya da iki kez verilmiş bayrak** (`--dryrun`, belgeden kopyalanan uzun tireli `–dry-run` dahil — yanlış yazılmış bir deneme kipi asla gerçek yazmaya dönüşmez) · sonuçtaki süre **geçmişte** kalıyorsa (bir sonraki süpürme yeniden kilitlerdi) · hedef **canlı restoran** (`TENANT_ID`) ve kip onu `complimentary` dışına çıkarıyorsa — zorlama seçeneği **yok** · `--reference` bir IBAN içeriyorsa (araya tire/nokta konsa bile), boşluk ya da Türkçe harf içeriyorsa veya 64 karakteri aşıyorsa (dekont **numarası** yazılır; IBAN/ad yazılmaz — kişisel veri) · `--until` 400 günden ileriyse (yıl yanlış yazılmış olabilir) · `--amount-cents` ondalık/virgüllü · `--operator` kısa ad değilse (kişi adı-soyadı yazılmaz) · rol `migrator` değilse.

### 13.3 Yeni müşteri

`bootstrap-prod.ts` artık **`--subscription trial|complimentary`** ister (varsayılan yok), `complimentary` için `--reason`, ikisi için `--operator`. Abonelik satırı işletmeyle **aynı işlemde** açılır; betik tekrar koşulursa var olan satıra dokunmaz.

⚠️ ADR-053 K2 bağımlılığı: `trial` açan kipler (`bootstrap --subscription trial`, `extend-trial`, `unlock --to trial`) ancak mig **074** (ADR-054, `app_tenant` `tenants`'ta yalnız SELECT) canlıdayken kullanılır. Yayından sonra §3a yetki sorgusuyla doğrula.

### 13.4 Süpürme ve teşhis

- Saatlik süpürme (`cron/subscription-sweep.ts`, her saat :10) vadesi geçmiş işletmeyi **o işletmenin** gece 04:00–06:59'unda, açık adisyon yokken kilitler; açık adisyon kilidi en çok **bir gece** erteler. Log: `subscription.locked` · `subscription.lock_deferred` · her koşumda `[subscription-sweep] Koşum tamam`.
- **Yayından sonra gece beklenmez** — elle tek koşum, önce salt-okur:

```bash
 ( set -a; . /etc/restoran-pos/api.env; set +a
   ./node_modules/.bin/tsx scripts/subscription-sweep-once.ts --dry-run )
```
  (`CRON_DATABASE_URL` + `TENANT_ID` `api.env`'den gelir; betik yalnız `cron_purger` rolüyle çalışır.) Bugün aday listesi **boş** olmalı (bütün satırlar `complimentary`).
- "Kilitli mi?" sorusu: `status --tenant-id <uuid>` · ya da salt-okur SQL `SELECT tenant_id, status, trial_ends_at, paid_until, locked_at, lock_reason FROM tenant_subscriptions ORDER BY status;`
- Kilitli işletme: okuma (raporlar, geçmiş, CSV) açık; yeni sipariş/ayar **403 `SUBSCRIPTION_LOCKED`**; açık adisyonu kapatma (ödeme, iptal, adisyon bas, paket aşaması), şifre değiştirme, KVKK silme/düzeltme ve yazıcı anahtarı iptali **açık**.

## 14. İşlemsel e-posta (ADR-056)

Sistem yalnız **işlemsel** e-posta atar (kayıt doğrulama, deneme bitiyor, hesap kilitlendi…); pazarlama yok, **restoranın kendi müşterilerine hiç e-posta yok** (K1). Sağlayıcı **Brevo, ücretsiz plan** — 🔴 ücretli plana geçiş **her tutarda** ürün sahibine sorulur (S4). E-posta restoranın hizmeti için gerekli değildir: bozulursa sipariş/ödeme/baskı etkilenmez.

### 14.1 Ayarlar ve "açık mı?"

Satırlar §3'te. Gönderici yalnız şunların **hepsi** geçerliyse açılır: `EMAIL_PROVIDER=brevo` · `EMAIL_PROVIDER_API_KEY` · `EMAIL_FROM_ADDRESS` · `SUPPORT_EMAIL` · `SIGNUP_HMAC_PEPPER` (≥ 32 karakter, boşluksuz) · `WEB_ORIGIN` (bağlantılar **yalnız** buradan kurulur). Biri eksikse API normal açılır, e-posta **kapalı** kalır ve açılışta her eksik için bir satır yazılır:

```bash
grep -h '\[email\]' /root/.pm2/logs/pos-api-out*.log | tail -5    # out.log — error.log'da DEĞİL (§9.1)
```

Satır yoksa ve `EMAIL_PROVIDER=brevo` ise gönderici açıktır. Mesajlar Türkçe ve hangi ayarın bozuk olduğunu söyler; sırrın değerini **asla** içermez.

### 14.2 DNS (as-built, 2026-12-02 — Namecheap Advanced DNS)

Gönderim alt alanı `posta.restoranpos.org`, Brevo'da **Authenticated**. Beş kayıt, hepsi `posta` altında; ana alan adının A/MX/SPF kayıtlarına, nameserver'a ve Namecheap e-posta yönlendirmesine **dokunulmadı**:

| Tür | Host | Değer |
|---|---|---|
| TXT | `posta` | `brevo-code:…` (Brevo sahiplik kodu) |
| TXT | `posta` | `v=spf1 include:spf.brevo.com -all` |
| CNAME | `brevo1._domainkey.posta` | `b1.posta-restoranpos-org.dkim.brevo.com` |
| CNAME | `brevo2._domainkey.posta` | `b2.posta-restoranpos-org.dkim.brevo.com` |
| TXT | `_dmarc.posta` | `v=DMARC1; p=none; rua=mailto:rua@dmarc.brevo.com` |

Kontrol (salt-okur): `dig +short TXT posta.restoranpos.org` · `dig +short CNAME brevo1._domainkey.posta.restoranpos.org` · `dig +short TXT _dmarc.posta.restoranpos.org`. ⚠️ Namecheap'te kayıt türü listesi tıklamada bir alttakini seçebilir → klavyeyle seç, kaydetmeden önce satırı yakından kontrol et (S157).

**DMARC takvimi (K5.3, ayrı karar):** `p=none` ile başladı (2026-12-02). İlk gerçek gönderim **2026-12-03** → en erken **2026-12-31**'de, yani ilk gerçek gönderimden **4 hafta** sonra Brevo panelindeki DMARC raporu temizse → `_dmarc.posta` `p=quarantine` · 4 hafta daha temizse → `p=reject` **değerlendirilir**. Her adım bu satıra tarihle yazılır. Kök alan adının (`restoranpos.org`) DMARC/SPF'i **ayrı karar** — kökte Namecheap e-posta yönlendirmesi çalışıyor.

**İzleme:** Brevo ücretsiz planda ileti başına izleme kapatılamıyor; hesap ayarı **"Anonymous email tracking" = Yes** (ürün sahibi kararı, 2026-12-02): açılma/tıklama sayılır ama kişiyle eşleştirilmez, bağlantılar Brevo'nun yönlendirme sunucusundan geçebilir. Bu yüzden §14.4 duman testi bağlantıyı gerçek postada kontrol eder.

### 14.3 İlk açılış — BİR KEZ (restoran kapalıyken)

**Ön koşullar:** (1) `main` §11.2 ile yayınlanmış ve mig **077** canlıda: `sudo -u postgres psql -d pos_prod -Atc "SELECT max(name) FROM pgmigrations"` → `077_…` ya da sonrası. (2) **[ürün sahibi]** Brevo hesabında telefon doğrulaması tamam; Brevo → *SMTP & API* → *API Keys* → yeni anahtar (adı `restoranpos-prod`). Anahtar **yalnız** aşağıdaki gizli istemde yapıştırılır — sohbete, belgeye, dosyaya asla. (3) **Kimlere gidecek?** Açılır açılmaz saatlik süpürme deneme bildirimlerini göndermeye başlar (canlı restoran ve `complimentary` hesaplar **asla** almaz):

```bash
sudo -u postgres psql -d pos_prod -Atc "SELECT status, count(*) FROM tenant_subscriptions GROUP BY 1"
```

`trial` satırı varsa o işletmelerin yöneticileri, denemenin son 3 gününde **09:00'dan sonra** ve kilit sabahı e-posta alır — beklenen davranış, ama ilk açılıştan önce bilinmeli.

**Adımlar** (`root`, satırlar **boşlukla** başlasın — geçmişe düşmesin):

```bash
 echo "$HISTCONTROL"    # ignorespace/ignoreboth içermeli (boşlukla başlayan satır geçmişe düşmesin)
 umask 077; TS=$(date -u +%Y%m%dT%H%M%SZ)
 cp -p /etc/restoran-pos/api.env /etc/restoran-pos/api.env.bak-$TS
 cp -p /root/pos-secrets.env     /root/pos-secrets.env.bak-$TS
 A=/etc/restoran-pos/api.env; S=/root/pos-secrets.env
 add_line() { [ -z "$(tail -c1 "$1")" ] || echo >> "$1"; printf '%s=%s\n' "$2" "$3" >> "$1"; }
 has() { grep -q "^$2=" "$1"; }
 # 1) pepper — sunucuda üretilir, ekrana basılmaz; varsa DOKUNULMAZ (döndürülmez, §12.2).
 #    Yalnız birinde varsa DUR: kayıt ile canlı değer ayrışır → ürün sahibine sor.
 if has $S SIGNUP_HMAC_PEPPER && has $A SIGNUP_HMAC_PEPPER; then
   cmp -s <(grep '^SIGNUP_HMAC_PEPPER=' $S) <(grep '^SIGNUP_HMAC_PEPPER=' $A) && echo "pepper var, aynı" || echo "DUR: pepper iki dosyada FARKLI"
 elif has $S SIGNUP_HMAC_PEPPER || has $A SIGNUP_HMAC_PEPPER; then echo "DUR: pepper yalnız bir dosyada"
 else P=$(openssl rand -hex 32); add_line $S SIGNUP_HMAC_PEPPER "$P"; add_line $A SIGNUP_HMAC_PEPPER "$P"; unset P; fi
 # 2) Brevo anahtarı — istemde yapıştır, Enter (ekranda görünmez). Zaten varsa → §14.7 (rotasyon)
 if has $S EMAIL_PROVIDER_API_KEY || has $A EMAIL_PROVIDER_API_KEY; then echo "VAR: EMAIL_PROVIDER_API_KEY → §14.7"
 else read -rs -p 'Brevo API anahtarı: ' K; echo
   add_line $S EMAIL_PROVIDER_API_KEY "$K"; add_line $A EMAIL_PROVIDER_API_KEY "$K"; unset K; fi
 # 3) sır olmayan satırlar + aç (varsa eklenmez)
 has $A EMAIL_FROM_ADDRESS || add_line $A EMAIL_FROM_ADDRESS bildirim@posta.restoranpos.org
 has $A EMAIL_PROVIDER     && echo "VAR: EMAIL_PROVIDER — değeri elle kontrol et" || add_line $A EMAIL_PROVIDER brevo
 # 4) kontrol — yalnız adlar ve uzunluklar; her ad TEK kez görünmeli
 for f in /etc/restoran-pos/api.env /root/pos-secrets.env; do echo "== $f"
   grep -E '^(EMAIL_|SIGNUP_|SUPPORT_EMAIL|WEB_ORIGIN)' "$f" | awk -F= '{print $1" len="length(substr($0,index($0,"=")+1))}'; done
 stat -c '%a %U %n' /root/pos-secrets.env /etc/restoran-pos/api.env    # 600 root
 pm2 restart pos-api --update-env
```

Kabul: `pm2 status` → `pos-api` online, restart sayacı artmıyor · §4 doğrulaması (health + token'sız 401 zinciri) · §14.1 `grep` → **yeni `[email]` satırı yok**. `SIGNUP_ENABLED` **eklenmez** (§14.4'ten sonra, ayrı karar).

### 14.4 Duman testi — gerçek posta (ilk açılıştan hemen sonra; anahtar değişince yeniden)

```bash
 cd /srv/restoran-pos/current/apps/api
 ( set -a; . /etc/restoran-pos/api.env; set +a
   ./node_modules/.bin/tsx scripts/email-smoke.ts )
```

Betik alıcı adresini **klavyeden** sorar (komut satırına yazılmaz → geçmişe ve `ps`'e düşmez; geri basılmaz — ama yazarken ekranda görünür, terminalin kaydırma geçmişinde kalır), ürün sahibinin **kendi** adresi girilir. Rastgele, hiçbir şeye karşılık gelmeyen bir belirteçle **bir** `signup.verify` postası gönderir, defteri en çok 4 dk izler ve şunu basar: `status` (`sent` beklenir) · `errorCode` · `expectedLink`. Çıkış `0` = sağlayıcı kabul etti.

**Gözle kontrol (otomatik test bunu yapamaz) — hepsi ✅ olmadan `SIGNUP_ENABLED=1` YOK:**

1. Posta **gelen kutusuna** düştü (spam değil); gönderen `Restoran POS <bildirim@posta.restoranpos.org>`, Türkçe karakterler düzgün.
2. "Yanıtla" → alıcı satırında destek adresi (`SUPPORT_EMAIL`).
3. Düğmeye bas → tarayıcının adres çubuğu `expectedLink` ile **`#`'ten sonrası dahil AYNI**. (Sayfanın kendisi henüz yok — ADR-055; önemli olan adres.) Düğmenin altındaki düz bağlantı da aynı adrese gitmeli.
4. Postanın kaynağında (Gmail: ⋮ → *Orijinali göster*): `DKIM: PASS` (alan `posta.restoranpos.org`) ve `DMARC: PASS`. `SPF` Brevo'nun kendi geri dönüş alanı için görünebilir — özel Return-Path kurulmadı; DMARC'ı DKIM hizası geçirir, bu yeterli.

`#` parçası **kayboluyorsa** ya da bağlantı açılmıyorsa: DUR → ürün sahibine sor (izleme yönlendirmesi belirteci taşıyamıyor demektir; ADR-056 K7.3 kararı yeniden açılır). Sonuç bu satıra tarihle yazılır.

**Duman testi kaydı:**

- **2026-12-03 11:48 TR — ✅ GEÇTİ** (ilk açılış; yayın `20261203T082234Z-4230c25`, `--servis-icinde` ürün sahibinin onayıyla, restoran kapalı). Betik: `status=sent`, 1. deneme, 243 ms. (1) Gmail **gelen kutusu** (Güncellemeler sekmesi), gönderen `Restoran POS <bildirim@posta.restoranpos.org>`, Türkçe karakterler düzgün ✅ (2) Reply-To = `SUPPORT_EMAIL` ✅ (3) Brevo HTML'deki **iki** bağlantıyı da `…sendibt2.com/tr/cl/…` yönlendirmesine çevirdi; ikisi de **302** ile `expectedLink`'e, **`#` sonrası dahil birebir** gidiyor (`curl -w '%{redirect_url}'`, takip etmeden); düz metin parçasındaki bağlantı çevrilmemiş ✅ (4) `dkim=pass` (`posta.restoranpos.org`, `s=brevo1`) · `dmarc=pass` · `spf=pass` (Brevo'nun geri dönüş alanı) ✅.
  - Gözlem: HTML'de gizli izleme pikseli var (anonim — §14.2 kararı). "Sent with Brevo" satırı **görülmedi**. Brevo başlıklara kendiliğinden `List-Unsubscribe` (+ `One-Click`) ekliyor — bizim şablonda çıkma bağlantısı yok (K7), ama bir alıcı Gmail'in "Aboneliği iptal et"ine basarsa Brevo o adresi engel listesine alabilir → sonraki postalar `dropped`. ADR-055 (kayıt) açılmadan önce değerlendirilecek. → **Karar (2026-12-06): kabul + engellenen adres fark edilir — ADR-055 Amd 2 madde 3.**
- **Anahtarı canlı tut:** Brevo anahtarı **90 gün kullanılmazsa** kendiliğinden geçersiz olur (anahtar son günü ayrıca **2027-12-03**). Bu duman testi **her ayın 1'indeki yedek tatbikatıyla birlikte koşulur** (Claude uygulamasındaki `pos-aylik-yedek-tatbikati` hatırlatmasının 5. adımı — 2026-12-03 eklendi, gönderim her ay ürün sahibinin onayıyla) — hem anahtarı canlı tutar hem "e-posta çalışıyor mu" kontrolüdür. Satır buraya tarihle eklenir.

### 14.5 "Gitti mi?" — teslim defteri (salt-okur, adres YOK)

Defterde e-posta adresi tutulmaz (yalnız HMAC özeti); bir postayı anahtarı ya da şablonu/işletmesiyle bulursun:

```bash
sudo -u postgres psql -d pos_prod -c "SELECT template, status, error_code, attempts, tenant_id, last_queued_at FROM email_deliveries ORDER BY last_queued_at DESC LIMIT 20"
```

`status`: `queued` (kuyrukta / yeniden başlatmada kaybolmuş olabilir — üretici sonraki saat yeniden kuyruğa alır) · `sent` (Brevo kabul etti — **gelen kutusuna ulaştı demek değil**, Brevo panelinde *Transactional → Logs*) · `failed` (3 tekrar sonrası; `error_code`) · `dropped` (adres kalıcı reddedildi ya da kuyruk doluydu). Kayıt 90 gün tutulur (gece temizliği, `EMAIL_DELIVERY_RETENTION_DAYS`).

### 14.6 Alarmlar ve haftalık kontrol

- **Sentry** (sabit metin, alıcı/anahtar yok): *"E-posta art arda 3 kez gönderilemedi"* · *"…son bir saatte denemelerin %20'sinden fazlası başarısız"* (en çok saatte bir) · açılışta `[email] …` ayar sorunları.
- **Günlük özet:** `out.log`'da her gün bir `email.daily_summary` satırı (şablon × durum sayıları, son 24 sa).
- **Bilinen kör nokta (ADR-055 PR-2'den önce karar):** anahtar iptal edilirse (401 `provider_auth`) gönderici "açık" görünmeye devam eder; yalnız "art arda 3" alarmı yakalar. Kodumuzdan doğan 400'ler `dropped` sayılır; onları yalnız %20 alarmı yakalar.
- **Haftalık (pazartesi, 5 dk) — Brevo paneli:** *Transactional → Statistics*: geri dönme (bounce) **> %2** ya da **herhangi** bir şikâyet → nedenini bul, ADR-056 K8 tetikleri. Kalan günlük kota (Brevo ücretsiz planın günlük kotası panelde yazar; bizim tavanımız 200/gün). Webhook **yok** (K8).
- **Sınırlar (kodda):** alıcı başına 24 sa'te 10, toplam günde 200; aşılan gönderim `rate_limited` döner, defterde iz bırakmaz.

### 14.7 Anahtar rotasyonu ve sızıntı

**Brevo anahtarı (şüphede ya da hesap el değiştirince):** Brevo panelinde **yeni** anahtar üret → sunucuda, **yeni bir kabukta** baştan sona (⚠️ `umask 077` atlanırsa `set_secret` iki dosyayı **herkesin okuyabileceği** 644 izniyle yeniden yazar — içlerinde bütün sırlar var):

```bash
 umask 077; TS=$(date -u +%Y%m%dT%H%M%SZ)
 cp -p /etc/restoran-pos/api.env /etc/restoran-pos/api.env.bak-$TS
 cp -p /root/pos-secrets.env     /root/pos-secrets.env.bak-$TS
 set_secret() {   # §12.3'teki tanımın aynısı
   grep -q "^$2=" "$1" || { echo "YOK: $2 ($1)"; return 1; }
   NEW="$NEW" K="$2" awk 'index($0, ENVIRON["K"]"=")==1 {print ENVIRON["K"]"="ENVIRON["NEW"]; next} {print}' "$1" > "$1.tmp" && mv "$1.tmp" "$1"
 }
 read -rs -p 'Yeni Brevo API anahtarı: ' NEW; echo
 set_secret /etc/restoran-pos/api.env EMAIL_PROVIDER_API_KEY && set_secret /root/pos-secrets.env EMAIL_PROVIDER_API_KEY; unset NEW
 stat -c '%a %U %n' /root/pos-secrets.env /etc/restoran-pos/api.env    # 600 root — değilse DUR, chmod 600
 pm2 restart pos-api --update-env
```

→ §14.1 `grep` temiz → §14.4 duman testi → **sonra** Brevo panelinde eski anahtarı sil (önce silersen arada `provider_auth` hataları). Sızıntıda sıra tersine döner: **önce eski anahtarı sil** (gönderim birkaç dakika `failed` olur, kabul), sonra yukarıdaki adımlar. §12.8 kaydına tarih düş.

**`SIGNUP_HMAC_PEPPER`:** döndürülmez. Sızdıysa §12.7 + ürün sahibine sor (etkisi §12.2 satırında).

**E-postayı kapatmak (acil):** `api.env`'de `EMAIL_PROVIDER=disabled` → `pm2 restart pos-api --update-env`. Kuyruktaki iletiler kaybolur; restoran etkilenmez; `SIGNUP_ENABLED=1` ise kayıt uçları kendiliğinden 404 olur.

## 15. Hukuki metin yayını (ADR-057)

Kayıt sayfasında onaylatılan iki metin (abonelik sözleşmesi `terms`, aydınlatma metni `privacy_notice`) depoda `docs/legal/<tür>/<sürüm>.md` dosyasıdır (kural: `docs/legal/README.md`). Bir metnin **veritabanındaki sürüm kütüğüne** (`legal_document_versions`) girmesinin **tek** yolu `apps/api/scripts/legal-publish.ts`. Kütüğe yazılan satır **silinemez ve değiştirilemez** — bu yüzden önce her zaman `status` ve `--dry-run`.

Sıra hep aynı: **dosya → manifest → kütük.** Hukukçunun onayladığı metin yeni dosya olarak eklenir, `packages/shared-types/src/legal.ts` içindeki `LEGAL_DOCUMENTS` ona çevrilir, PR birleşip **yayınlanır** (§11), ancak ondan sonra bu betik koşulur. Betik dosyayı **o an yayında olan sürümün** dizininden okur (`/srv/restoran-pos/current/docs/legal`).

### 15.1 Nasıl koşulur

`/srv/restoran-pos/current/apps/api` içinde, `root` olarak, §13.1 ile aynı kalıp: betik **yalnız** `MIGRATOR_DATABASE_URL` ile bağlanır ve bağlı rol `migrator` (tablonun sahibi) olmalı; `app_tenant`, `cron_purger` ve süper kullanıcı reddedilir (süper kullanıcı yalnız `NODE_ENV=development|test` olan geliştirme makinesinde kabul edilir; `api.env` yüklenmediyse de reddedilir).

```bash
 ( set -a; . /etc/restoran-pos/api.env; . /root/pos-secrets.env; set +a
   MIGRATOR_DATABASE_URL="postgresql://migrator:${PG_MIGRATOR_PASSWORD}@127.0.0.1:5432/pos_prod" \
   ./node_modules/.bin/tsx scripts/legal-publish.ts status )
```

| İş | Komut (`… scripts/legal-publish.ts` sonrası) | Not |
|---|---|---|
| Durumu gör (salt-okur) | `status` | Kütükteki bütün satırlar + her tür için manifest/kütük karşılaştırması (`fileState`: `ok` · `draft` · `missing` · `symlink` · `invalid_utf8` · `digest_mismatch`; `inSync`) |
| İlk yayın — önce deneme | `publish --kind terms --approved-by-lawyer 2027-01-14 --operator ilhan --dry-run` | İşlem gerçekten geri alınır |
| İlk yayın | aynı komut `--dry-run`'sız | `--approved-by-lawyer` = hukukçunun metni onayladığı gün (bugün ya da geçmiş); `--operator` = kısa ad (ad-soyad değil) |
| İkinci sürüm | `publish --kind terms --approved-by-lawyer … --operator ilhan --reconsent-adr ADR-NNN` | Yalnız yeniden onay akışını tasarlayan ADR kabul edildikten sonra; eski sürüm aynı işlemde "emekli" işaretlenir |

🔴 **Zorunlu adım — yayın kaydı:** gerçek `publish` çıktısının sonunda `ZORUNLU: şu satırı … ekleyin` başlığıyla tek bir tablo satırı basılır (tür, sürüm, özet, hukukçu onay tarihi, kütüğe yazılma anı, yayınlayan). Bu satır **aynen** `docs/legal/README.md` → "Yayın kaydı" tablosuna eklenir ve PR'la depoya girer; hukukçu onayının veritabanında başka kanıtı yoktur. Hukukçunun imzalı onay yazısı (e-posta/PDF) çevrim dışı saklanır. Satır eklenmeden yayın **bitmiş sayılmaz**.

İki türü de yayınladıktan sonra `status` → iki satırda da `"inSync": true` olmalı. Kayıt (`SIGNUP_ENABLED=1`) açıksa API'yi yeniden başlat (`pm2 restart pos-api --update-env`): açılış kontrolü kütüğü yalnız açılışta okur.

**Betiğin reddettikleri (hiçbir şey yazılmaz, çıkış `1`, mesaj `[legal-publish] reddedildi:` ile başlar):** dosyada `<!-- TASLAK -->` işareti varsa — boşluk/büyük-küçük harf fark etmez (bugünkü yer tutucular böyle — beklenen sonuç budur) · dosya geçerli UTF-8 değilse ya da sembolik bağlantıysa · `--approved-by-lawyer` yok, geçersiz ya da gelecekte · `--operator` yok ya da kısa ad değil · dosyanın SHA-256 özeti manifestteki özetle aynı değilse (dosya yayından sonra değiştirilmiş ya da yanlış sürüm yayında) · türde yayınlanmış sürüm **varken** `--reconsent-adr` verilmemişse (ADR-057 K5.2) · ilk yayında `--reconsent-adr` verilmişse · aynı sürüm zaten kütükteyse · tanınmayan, yanlış yazılmış ya da iki kez verilmiş bayrak (`--dryrun`, uzun tireli `–dry-run` dahil).

### 15.2 Açılış kontrolü

`SIGNUP_ENABLED=1` iken API açılışta manifestteki (tür, sürüm, özet) ile kütüğün güncel satırlarını karşılaştırır. Uyuşmazsa ya da kütük boşsa `out.log`'a ve Sentry'ye *"[legal] SIGNUP_ENABLED=1 ama hukuki metin kütüğü manifestle uyuşmuyor ya da boş — kayıt uçları 404 davranır"* düşer; **API çalışmaya devam eder**, yalnız kayıt kapalı kalır. Çare: `status` → eksik türü yayınla → API'yi yeniden başlat. `SIGNUP_ENABLED` kapalıyken hiç sorgu atılmaz.

### 15.3 "Kim, hangi metni onayladı?" (salt-okur)

Onay defteri (`legal_acceptances`) salt-okur `app_admin` rolüyle okunur; e-posta ve IP düz değil, yalnız özet (HMAC) olarak durur:

```bash
sudo -u postgres psql -d pos_prod -c "SET ROLE app_admin; SELECT document_kind, document_version, content_sha256, accepted_at, via FROM legal_acceptances WHERE tenant_id = '<uuid>' ORDER BY accepted_at"
sudo -u postgres psql -d pos_prod -c "SET ROLE app_admin; SELECT document_kind, document_version, published_at, superseded_at FROM legal_document_versions ORDER BY document_kind, published_at"
```

Metnin kendisi: `content_sha256`'yı depodaki dosyanın özetiyle eşleştir (`sha256sum docs/legal/<tür>/<sürüm>.md`). Canlı restoran ve `demo` için onay satırı **yoktur** (bilinçli, ADR-057 K5.3).

## 16. Self-servis kayıt (ADR-055)

Kayıt uçları (`POST /signup`, `POST /signup/verify`) ve web sayfaları (`/kayit`, `/kayit/dogrula`) canlıda **bayrak kapalı** durur (`SIGNUP_ENABLED` yok/`0` → uçlar 404, sayfa "kayıt şu an kapalı"). İlk açılış **davetli pilot** (`SIGNUP_MODE=invite`): yalnız bu bölümdeki betikle üretilen tek kullanımlık davet koduyla kayıt olunur. `open` kipi kodda kilitli (PoW + doğrulamada şifre şartı gelmeden açılamaz — ADR-055 PR-2 notu).

🔴 Bu bölümdeki her adım **prod'a yazar** → Claude oturumu **otomatik kipte değil** (kipi ürün sahibi değiştirir). Sırlar sunucuda üretilir, **komut satırına yazılmaz, ekrana basılmaz, sohbete yapıştırılmaz** (§12.1; onaylanan bir komuttaki sır izin dosyasına düz metin yazılır — S156 dersi). Komutlar `root`'ta, satırlar **boşlukla** başlar (geçmişe düşmesin).

Sıra: **16.1 (bir kez) → 16.2 kontrol → PR-7 tatbikatı + `security-reviewer` imzası → 16.3 bayrağı aç [USER] → 16.4 davet.** 16.5–16.6 kayıt açıkken günlük işler.

### 16.1 `app_signup` LOGIN + parola — BİR KEZ

`app_signup` rolü mig 079'dan beri `NOLOGIN` (yalnız iki kayıt fonksiyonunu çağırabilir, hiçbir tabloda yetkisi yok). Bu adım ona giriş ve parola verir ve bağlantı dizesini `api.env`'e yazar. **API yeniden başlatılmaz**; bayrak kapalıyken `SIGNUP_DATABASE_URL` hiç okunmaz → canlı davranış değişmez.

**Ön koşullar:**

1. Mig **080** canlıda: `sudo -u postgres psql -d pos_prod -Atc "SELECT max(name) FROM pgmigrations"` → `080_…` ya da sonrası.
2. **Güvenlik koşulu S3-3:** kayıt tablolarının gece temizliği canlıda koştu — dört satır, her biri son 24 saat içinde:

```bash
sudo -u postgres psql -d pos_prod -c "SELECT payload->>'table' AS tablo, coalesce(payload->>'operation','delete') AS islem, max(created_at) AS son FROM audit_logs WHERE event_type = 'audit.purge' AND payload->>'table' LIKE 'signup\_%' GROUP BY 1, 2 ORDER BY 1, 2"
```

Beklenen: `signup_fingerprints` (iki satır: `anonymize` + silme) · `signup_invites` · `signup_requests`. Eksikse DUR — LOGIN verilmez.

**Adımlar** (yeni kabuk; `umask 077` atlanırsa iki dosya 644 izniyle yazılabilir):

```bash
 echo "$HISTCONTROL"    # ignorespace/ignoreboth içermeli
 umask 077; TS=$(date -u +%Y%m%dT%H%M%SZ)
 A=/etc/restoran-pos/api.env; S=/root/pos-secrets.env
 cp -p $A $A.bak-$TS; cp -p $S $S.bak-$TS
 add_line() { [ -z "$(tail -c1 "$1")" ] || echo >> "$1"; printf '%s=%s\n' "$2" "$3" >> "$1"; }
 has() { grep -q "^$2=" "$1"; }
 if has $S PG_APP_SIGNUP_PASSWORD || has $A SIGNUP_DATABASE_URL; then echo "VAR — DUR (bu adım bir kez; parola değişimi §16.7)"
 else
   P=$(openssl rand -hex 32); export P
   # Parola psql'e ORTAMDAN gelir (\getenv, psql ≥ 15): argv'de, ekranda, geçmişte yok.
   # log_statement / süre günlüğü / hata-deyim günlüğü kapatılır → ALTER ROLE metni sunucu log'una düşmez.
   # auto_explain yüklüyse (shared_preload_libraries) yardımcı deyimleri zaten kaydetmez; yine de kontrol: SHOW shared_preload_libraries.
   if sudo --preserve-env=P -u postgres psql -d pos_prod -v ON_ERROR_STOP=1 -q <<'SQL'
SET log_statement = 'none';
SET log_min_duration_statement = -1;
SET log_min_error_statement = 'panic';
SET pg_stat_statements.track_utility = off;
\getenv pw P
ALTER ROLE app_signup LOGIN PASSWORD :'pw';
SQL
   then add_line $S PG_APP_SIGNUP_PASSWORD "$P"
        add_line $A SIGNUP_DATABASE_URL "postgresql://app_signup:${P}@127.0.0.1:5432/pos_prod"; echo "yazıldı"
   else echo "DUR: ALTER ROLE başarısız — dosyalara yazılmadı"; fi
   unset P
 fi
 # kontrol — yalnız adlar ve uzunluklar
 for f in $A $S; do echo "== $f"; grep -E '^(SIGNUP_DATABASE_URL|PG_APP_SIGNUP_PASSWORD)=' "$f" | awk -F= '{print $1" len="length(substr($0,index($0,"=")+1))}'; done
 stat -c '%a %U %n' $S $A    # 600 root
```

**Doğrulama** (parola ortamdan, `PGPASSWORD` ile — argv'ye girmez):

```bash
 ( set -a; . /root/pos-secrets.env; set +a
   PGPASSWORD="$PG_APP_SIGNUP_PASSWORD" psql -h 127.0.0.1 -U app_signup -d pos_prod -Atc "SELECT current_user"      # → app_signup
   PGPASSWORD="$PG_APP_SIGNUP_PASSWORD" psql -h 127.0.0.1 -U app_signup -d pos_prod -Atc "SELECT 1 FROM tenants LIMIT 1"  # → permission denied (42501) BEKLENİR
   # İki dosya aynı parolayı mı taşıyor — kabuk içi karşılaştırma (§12.3 kalıbı); sır hiçbir komutun argv'sine girmez
   S_SIGNUP=$PG_APP_SIGNUP_PASSWORD; . /etc/restoran-pos/api.env
   [ "$SIGNUP_DATABASE_URL" = "postgresql://app_signup:${S_SIGNUP}@${SIGNUP_DATABASE_URL#*@}" ] && echo "signup: AYNI" || echo "signup: FARKLI" )
 sudo -u postgres psql -d pos_prod -Atc "SELECT rolcanlogin, rolbypassrls, rolsuper, rolcreaterole, rolcreatedb, rolreplication FROM pg_roles WHERE rolname = 'app_signup'"   # → t|f|f|f|f|f
```

*Doğrulanmamış (sunucuda ilk koşumda görülür):* `sudo --preserve-env=P` reddedilirse (`not allowed to preserve the environment`) aynı satırda `sudo --preserve-env=P -u postgres` yerine `runuser -u postgres --` kullan (ortamı korur). `\getenv` yoksa psql 15'ten eski demektir → DUR.

`password authentication failed` → `pg_hba.conf`'ta 127.0.0.1 satırı (`scram-sha-256`) diğer uygulama rolleriyle aynı mı bak; `pos-secrets.env` ile `api.env` aynı parolayı mı taşıyor (yukarıdaki `signup: AYNI`). Geri alma: `sudo -u postgres psql -d pos_prod -c "ALTER ROLE app_signup NOLOGIN PASSWORD NULL"` + iki dosyadan iki satırı sil (ya da `.bak-$TS`'e dön).

⚠️ **Sıfırdan migration tuzağı:** mig 079'un doğrulama bloğu `app_signup`'ın `NOLOGIN` olmasını şart koşar. 079 **zaten uygulanmış** bir veritabanında bu bir şey değiştirmez; ama roller duran bir kümede **boş bir veritabanına** baştan `migrate up` koşulursa (ör. yeni sunucuda yedekten değil sıfırdan kurulum) 079 `app_signup LOGIN … taşıyor` ile durur → `sudo -u postgres psql -c "ALTER ROLE app_signup NOLOGIN"` → migration → `sudo -u postgres psql -c "ALTER ROLE app_signup LOGIN"` (parola rolde **korunur**; yeni sır üretilmez, dosyalara dokunulmaz). §5'teki yedekten geri dönüş (`pgmigrations` tablosu da gelir) etkilenmez.

### 16.2 Ortam değişkenleri ve sır envanteri

| `api.env` satırı | Değer | Not |
|---|---|---|
| `SIGNUP_ENABLED` | `0` (varsayılan; satır yoksa da kapalı) · `1` | Yalnız tam `1` açar. Kapatmak için satırı silme, `0` yap (§16.3) |
| `SIGNUP_MODE` | `invite` | `open` kodda kilitli (açılmaz + Sentry). Bilinmeyen değer → `invite` + alarm |
| `SIGNUP_DATABASE_URL` | `postgresql://app_signup:<PG_APP_SIGNUP_PASSWORD>@127.0.0.1:5432/pos_prod` | **Sır** — 16.1 yazar. Yalnız `SIGNUP_ENABLED=1` iken okunur, açılışta env'den silinir |
| `SIGNUP_HMAC_PEPPER` | (§14.3'te kuruldu) | **Sır**, **döndürülmez** — kayıt tekrar tespitinin (24 ay) anahtarı (§12.2) |
| `SUPPORT_EMAIL` | (ADR-053'ten beri var) | Ürün sahibine "yeni kayıt" postasının (`owner.newSignup`) alıcısı; yoksa posta atlanır + açılış alarmı. Değer depoya yazılmaz |

Sır envanteri (§12.2) bu bölümle **iki satır** aldı: `PG_APP_SIGNUP_PASSWORD` ve davet kodu; `SIGNUP_HMAC_PEPPER` satırı kayıt için yeniden değerlendirildi. `pos-secrets.env` 16.1'den sonra **10 satır** (§3 awk kontrolü).

### 16.3 Bayrağı aç / kapat — **[USER]**

**Açmadan önce hepsi ✅** (ADR-055 K9 tablosunun `invite` sütunu): PR-7 yerel tatbikatı + `security-reviewer` kapı imzası · §14.4 duman testi bu ay geçti · §15 `status` → iki türde de `"inSync": true` · 16.1 yapıldı ve doğrulandı · `SUPPORT_EMAIL` dolu · restoran kapalı (yeniden başlatma var).

```bash
 umask 077; TS=$(date -u +%Y%m%dT%H%M%SZ); A=/etc/restoran-pos/api.env
 cp -p $A $A.bak-$TS
 set_flag() { if grep -q "^$1=" $A; then sed -i "s/^$1=.*/$1=$2/" $A; else [ -z "$(tail -c1 $A)" ] || echo >> $A; echo "$1=$2" >> $A; fi; }
 set_flag SIGNUP_MODE invite
 set_flag SIGNUP_ENABLED 1
 grep -E '^SIGNUP_(ENABLED|MODE)=' $A     # sır değil: SIGNUP_ENABLED=1 · SIGNUP_MODE=invite
 pm2 restart pos-api --update-env
```

**Beklenen açılış satırları** (`out.log`'da — `error.log`'da DEĞİL, §9.1):

```bash
grep -hE 'M6|M7|\[signup\]|\[legal\]|\[email\]' /root/.pm2/logs/pos-api-out*.log | tail -8
```

- `[api] M7 OK: kayıt bağlantısı app_signup + NOBYPASSRLS + non-superuser` — **şart**. `M7 FAIL` / `M7: kayıt DB rol doğrulaması başarısız` → API **kapanır** (yanlış parola dahil) → hemen aşağıdaki acil kapama.
- `[api] M6 OK: katalog bekçisi temiz …` ve `checked` alanında `{"pool":"signup","role":"app_signup"}`. `M6 FAIL` → API çalışır ama kapat ve incele.
- **Hiç** `[signup] …` satırı yok (pepper/URL/kip sorunu), **hiç** `[legal] …` satırı yok (kütük güncel; başarı satırı yoktur, sessizlik = güncel), **hiç** `[email] …` satırı yok.

**Duman:** asıl kanıt 16.4'te üretilen bir davetle ürün sahibinin **kendi** adresiyle, PR-7 tatbikatındaki sırayla yapılan bir kayıttır (posta → bağlantı → işletme kodu → giriş). O deneme işletmesinin sonrası (§13) ürün sahibinin kararı.

**Kapatmak / acil kapama** (veri kaybı yok — bekleyen başvurular 24 saatte kendiliğinden silinir, açılmış işletmeler ve davetler yerinde kalır):

```bash
 A=/etc/restoran-pos/api.env; cp -p $A $A.bak-$(date -u +%Y%m%dT%H%M%SZ)
 sed -i 's/^SIGNUP_ENABLED=.*/SIGNUP_ENABLED=0/' $A && grep '^SIGNUP_ENABLED=' $A
 pm2 restart pos-api --update-env
 curl -s -o /dev/null -w '%{http_code}\n' -X POST https://restoranpos.org/api/signup    # → 404
```

API M7 yüzünden hiç açılmıyorsa da aynı komut yeter: bayrak `0` iken kayıt havuzu açılmaz, M7 koşmaz.

### 16.4 Davet kodu üret / gönder / iptal et

Kod: 4×5 karakter (`XXXXX-XXXXX-XXXXX-XXXXX`, 100 bit rastgelelik, karışan harfler — I, L, O, U — yok), **tek kullanımlık**, varsayılan **7 gün** geçerli (`--days 1–30`). Veritabanına yalnız SHA-256 özeti girer; kod **bir kez** ekrana basılır, bir daha hiçbir yerden okunamaz. Betik yalnız `migrator` ile çalışır (`app_tenant`, `cron_purger`, üretimde süper kullanıcı reddedilir; `api.env` yüklenmediyse de).

```bash
 cd /srv/restoran-pos/current/apps/api
 ( set -a; . /etc/restoran-pos/api.env; . /root/pos-secrets.env; set +a
   MIGRATOR_DATABASE_URL="postgresql://migrator:${PG_MIGRATOR_PASSWORD}@127.0.0.1:5432/pos_prod" \
   ./node_modules/.bin/tsx scripts/signup-invite.ts list )
```

| İş | Komut (`… scripts/signup-invite.ts` sonrası) | Not |
|---|---|---|
| Önce deneme | `create --dry-run` | Gerçekten geri alınır; kod basılmaz |
| Davet üret | `create` · `create --days 3 --note kebapci-pilot` | Çıktı: kod + `https://restoranpos.org/kayit?davet=<kod>` bağlantısı + `hash=<12 karakter>`. `--note` **kaydedilmez** (tabloda yeri yok), yalnız çıktı satırına eklenir; e-posta/telefon kabul etmez |
| Listele (salt-okur) | `list` | Özet öneki, oluşturma, bitiş, durum (`gecerli` · `kullanildi` · `suresi_doldu`), kullanılan işletme kimliği. Kod **gösterilmez** |
| İptal | `revoke <özet öneki> --dry-run` → aynı komut `--dry-run`'sız | ≥ 8 karakter önek (`list`'teki `hash`); kullanılmamış daveti siler. Kullanılmış davet reddedilir (işletme açılmış — kilit/iptal §13), birden çok eşleşme reddedilir |

**Gönderme:** bağlantı davetliye ürün sahibinin **kendi** kanalıyla (kendi e-postası / mesajı) iletilir — sohbete, belgeye, depoya, Claude'a yazılmaz. Terminal kaydırma geçmişinde kalır → iletildikten sonra `clear`. Kodu kime verdiğini kendi notuna `hash` önekiyle yaz (betik kişi bilgisi tutmaz). Kod kaybolursa/yanlış kişiye gittiyse: `revoke` + yeni `create`. Süresi dolan kullanılmamış davetler ve 24 aydan eski kullanılmış davetler gece temizliğinde kendiliğinden silinir.

**Reddettikleri** (`[signup-invite] reddedildi:`, çıkış `1`, hiçbir şey yazılmaz): `MIGRATOR_DATABASE_URL` yok · rol `migrator` değil · `create`'te `WEB_ORIGIN` yok/geçersiz (bağlantı kurulamaz) · `--days` 1–30 dışı · tanınmayan, yanlış yazılmış ya da iki kez verilmiş bayrak (`--dryrun` dahil).

### 16.5 Yeni kayıtlar — ops sorgusu (K8.4, salt-okur)

Her tamamlanan kayıtta ürün sahibine `owner.newSignup` postası gider (işletme adı + kod + kaydolanın e-postası — ADR-055 Amd 2). Ekran (S6) gelene dek liste bu sorguyla; **e-posta/telefon/IP sorguya alınmaz** (iletişim adresi zaten o postada):

```bash
sudo -u postgres psql -d pos_prod -c "SELECT a.created_at AS acildi, t.slug AS isletme_kodu, t.name AS isletme, s.status, s.trial_ends_at AS deneme_biter, (SELECT count(*) FROM orders o WHERE o.tenant_id = t.id) AS siparis FROM audit_logs a JOIN tenants t ON t.id = a.tenant_id LEFT JOIN tenant_subscriptions s ON s.tenant_id = t.id WHERE a.event_type = 'tenant.created' AND a.payload->>'via' = 'signup' AND a.created_at > now() - interval '30 days' ORDER BY a.created_at DESC"
sudo -u postgres psql -d pos_prod -Atc "SELECT count(*) AS bekleyen_basvuru, min(created_at) AS en_eski FROM signup_requests WHERE expires_at > now()"
```

Sayaçlar `out.log`'da: `signup.requested` · `signup.rejected` (`reason` alanı) · `signup.verified` — neden kodu dışında alan yok. Deneme kotası ve günlük sipariş alarmı: ADR-055 PR-4 notu.

### 16.6 İlk yazıcı anahtarı (K10) — uzaktan kurulum oturumunda

Kayıt yazıcı anahtarı **üretmez**. Müşteri "Fiş yazıcısı kurulumu için bize ulaşın" der → uzaktan destek oturumunda, ajan kurulmadan hemen önce, ilk anahtar mevcut rotasyon betiğiyle üretilir (ilk koşumda "eski anahtar" sıfırdır, ayrı bir ilk-anahtar yolu yok):

```bash
 cd /srv/restoran-pos/current/apps/api
 TID=$(sudo -u postgres psql -d pos_prod -Atc "SELECT id FROM tenants WHERE slug = '<işletme kodu>'"); echo "$TID"
 ( set -a; . /etc/restoran-pos/api.env; set +a
   ./node_modules/.bin/tsx scripts/rotate-agent-key.ts --tenant-id "$TID" --actor admin --dry-run )
 #   → "DRY-RUN: 0 eski anahtara … yazılacaktı" — 0 değilse DUR (bu işletmede zaten anahtar var → §10.4 rotasyon)
 ( set -a; . /etc/restoran-pos/api.env; set +a
   ./node_modules/.bin/tsx scripts/rotate-agent-key.ts --tenant-id "$TID" --actor admin )
```

`--actor admin`: kayıtla açılan işletmenin ilk yöneticisinin kullanıcı adı her zaman `admin`'dir (mig 080) → müşterinin e-postası komut satırına yazılmaz. Betik `DATABASE_URL` (`app_tenant`) ile bağlanır, `withTenant` içinde koşar. Çıktıdaki `pk2_…` anahtarı **bir kez** basılır → ADR-044 sır taşıma reçetesiyle (dosya + uzaktan dosya aktarma; **yapıştırma yok**) ajan PC'sinin servis ortamına girer, sonra `clear`. Kabul: `SELECT device_fingerprint, registration_key_id, last_seen_at FROM agents WHERE tenant_id = '<TID>' AND revoked_at IS NULL` → yeni anahtarın id'si. Denetim izinde `printer.registration_key_rotated` (`affected_key_count: 0`) görünür — ilk anahtar da bu olayla kaydolur. Caller ID köprü anahtarı (`cb1_`) aynı oturumda §12.5 ile.

✅ **Yerel doğrulama (ADR-055 PR-6, 2026-12-07, `pos_test`):** hiç anahtarı olmayan geçici bir işletme + `admin` kullanıcısı; `app_tenant` rolüyle `--dry-run` → `0 eski anahtar`, çıkış 0; gerçek koşum → anahtar bir kez basıldı, çıkış 0; satır `valid_until` NULL, `revoked_at` NULL, `created_by_user_id` dolu; denetim satırı `affected_key_count: 0`. Geçici işletme sonra silindi. Düzeltme gerekmedi.

### 16.7 `app_signup` parolasını değiştirmek

Yıllık toplu geceye (§12.3) henüz **eklenmedi** — ilk yıllık gecede değerlendirilir; o zamana dek yalnız şüphede. Sıra: bayrak açıksa **önce kapat** (§16.3; yanlış parola M7'de API'yi kapatır) → 16.1 adımlarını `ALTER ROLE app_signup PASSWORD :'pw'` ile, iki dosyadaki satırları `set_secret` (§12.3) ile değiştirerek tekrarla → 16.1 doğrulaması → bayrağı yeniden aç. §12.8'e tarih düş.

## 17. Nginx erişim günlüğü — müşteri verisi yazılmaz (denetim N-131)

**Neden:** varsayılan biçim istek satırını (`$request`) ve `Referer`'ı sorgu metniyle birlikte yazar. Sorgu metni müşteri verisi taşıyabilir (ör. müşteri araması). Web tarafı telefonu adrese koymaz; aşağıdaki biçim ikinci kattır ve ileride eklenecek bir sorgu parametresini de kapsar.

`/etc/nginx/nginx.conf`, `http { }` içinde (`log_format timed`'ın yerine; alan sırası ve `rt=`/`urt=` aynı, `go-live-p95-check.sh` ve `auth-429-watch.sh` bozulmaz):

```nginx
    # Denetim N-131: '?' sonrasi (arama metni, telefon) gunluge YAZILMAZ.
    map $request_uri  $log_path    { "~^(?<lp>[^?]*)" $lp; default "-"; }
    map $http_referer $log_referer { "~^(?<lr>[^?]+)" $lr; default "-"; }
    log_format timed '$remote_addr - $remote_user [$time_local] '
                     '"$request_method $log_path $server_protocol" '
                     '$status $body_bytes_sent "$log_referer" "$http_user_agent" '
                     'rt=$request_time urt=$upstream_response_time';
```

Uygulama: yedek al (`cp -p nginx.conf /root/nginx.conf.bak-<tarih>`) → düzenle → `nginx -t` → `systemctl reload nginx` (kesinti yok).

Doğrulama (0 beklenir; yalnız **yeni** satırlar):

```bash
tail -n 200 /var/log/nginx/access.log | awk -F'"' '$2 ~ /\?/ || $4 ~ /\?/' | wc -l
```

**Sınır:** `error.log` biçimi değiştirilemez; upstream hatasında istek satırını sorguyla birlikte yazar. Eski günlükler logrotate ile 14 günde silinir.
## 18. Kısıtlı erişim: `ops` kullanıcısı + `ops_readonly` rolü (ADR-060)

Teşhis **`ops`** ile yapılır; root yalnız yayın ve bakım içindir ("kırık cam").

### 18.1 Günlük kullanım

```bash
OPS="ssh -i ~/.ssh/restoran_pos_ops -o IdentitiesOnly=yes ops@167.233.78.127"
$OPS sudo -n pos-ops-read release-status       # canlı sürüm + migration
$OPS sudo -n pos-ops-read pm2-status
$OPS sudo -n pos-ops-read api-log out 200      # ya da: api-log err 200
$OPS sudo -n pos-ops-read web-log 200
$OPS sudo -n pos-ops-read backup-status
```

Veritabanı — her sorguda **bir** işletme seçilir, seçilmezse 0 satır döner:

```bash
$OPS 'psql -U ops_readonly -d pos_prod -At' <<'SQL'
BEGIN;
SELECT set_config('app.current_tenant_id', (SELECT id::text FROM tenants WHERE slug = 'dilan-pide'), true);
SELECT status, count(*) FROM orders WHERE created_at > now() - interval '1 day' GROUP BY 1;
COMMIT;
SQL
```

Görünmeyenler (`permission denied` = beklenen): müşteri adı/telefonu/adresi, notlar, personel adı/e-postası, şifre ve anahtar özetleri, fiş içeriği. Tam liste: `packages/db/src/ops-readonly.ts`. `SELECT *` bu yüzden çoğu tabloda reddedilir; kolon adı yazılır. Her sorgu sunucuda PostgreSQL günlüğüne düşer.

### 18.2 Kurulum (bir kez; yeni sunucuda da aynı)

Ön koşul: mig **082** canlıda (`pos-release status`), `out.log`'da `M6 OK: ops_readonly`. API, PM2 ve Nginx yeniden başlatılmaz. Root ile **iki** oturum açılır; biri hiç kapatılmaz.

```bash
# 0) Geliştirme makinesinde: ssh-keygen -t ed25519 -f ~/.ssh/restoran_pos_ops -C ops@restoranpos
# 1) Kullanıcı + anahtar (parolası yok; restrict: yönlendirme ve terminal kapalı)
useradd --create-home --shell /bin/bash ops && passwd -l ops
usermod -aG systemd-journal ops
install -d -m 700 -o ops -g ops /home/ops/.ssh
printf 'restrict %s\n' '<restoran_pos_ops.pub içeriği>' > /home/ops/.ssh/authorized_keys
chown ops:ops /home/ops/.ssh/authorized_keys && chmod 600 /home/ops/.ssh/authorized_keys
chmod 600 /etc/restoran-pos/backup.env          # systemd root olarak okur; herkese açıktı

# 2) Tek sudo kapısı — ara dosyalar yalnız root'un görebildiği klasörde (/tmp'ye ops önceden dosya koyabilir)
D=$(mktemp -d /root/ops-kurulum.XXXXXX)
git --git-dir=/opt/git/restoran-pos.git show main:apps/api/scripts/ops/pos-ops-read.sh > $D/pos-ops-read &&
  bash -n $D/pos-ops-read &&
  install -o root -g root -m 0755 $D/pos-ops-read /usr/local/sbin/pos-ops-read
echo 'ops ALL=(root) NOPASSWD: /usr/local/sbin/pos-ops-read' > $D/pos-ops &&
  visudo -cf $D/pos-ops &&
  install -o root -g root -m 0440 $D/pos-ops /etc/sudoers.d/pos-ops && visudo -c
rm -r $D

# 3) Veritabanı: işletim sistemi kullanıcısı ops → rol ops_readonly (parola doğmaz)
HBA=$(sudo -u postgres psql -At -c 'show hba_file'); IDENT=$(sudo -u postgres psql -At -c 'show ident_file')
TS=$(date -u +%Y%m%dT%H%M%SZ); cp -p "$HBA" "$HBA.bak-$TS"; cp -p "$IDENT" "$IDENT.bak-$TS"
echo 'ops  ops  ops_readonly' >> "$IDENT"
sed -i '0,/^local[[:space:]]\+all[[:space:]]\+all/s//local   pos_prod        ops_readonly                            peer map=ops\n&/' "$HBA"
grep -n '^local' "$HBA"                          # ops_readonly satırı 'local all all'dan ÖNCE olmalı
sudo -u postgres psql -d pos_prod -v ON_ERROR_STOP=1 <<'SQL'
ALTER ROLE ops_readonly LOGIN;
ALTER ROLE ops_readonly SET default_transaction_read_only = on;
ALTER ROLE ops_readonly SET statement_timeout = '30s';
ALTER ROLE ops_readonly SET idle_in_transaction_session_timeout = '60s';
ALTER ROLE ops_readonly SET lock_timeout = '2s';
ALTER ROLE ops_readonly SET log_statement = 'all';
SELECT count(*) AS hba_hatasi FROM pg_hba_file_rules WHERE error IS NOT NULL;
SQL
systemctl reload postgresql                      # hba_hatasi 0 ise; restart DEĞİL
```

### 18.3 Doğrulama (geliştirme makinesinden, `ops` ile)

| Komut | Beklenen |
|---|---|
| `$OPS 'cat /etc/restoran-pos/api.env /etc/restoran-pos/backup.env /root/pos-secrets.env'` | üç kez `Permission denied` |
| `$OPS 'sudo -n -l'` | yalnız `/usr/local/sbin/pos-ops-read` |
| `$OPS 'sudo -n cat /etc/shadow'` | reddedilir |
| `$OPS 'psql -U postgres -d pos_prod -c "select 1"'` ve `-U migrator` | `Peer authentication failed` |
| `$OPS 'psql -U ops_readonly -d pos_prod -Atc "select current_user"'` | `ops_readonly` |
| aynı biçimde `select full_name from customers` · `select password_hash from users` · `delete from orders` | `permission denied` |
| işletme seçmeden `select count(id) from orders` / seçerek | `0` / sıfırdan büyük |

**Geri alma:** `ALTER ROLE ops_readonly NOLOGIN` · `.bak-…` dosyalarını geri koy + `systemctl reload postgresql` · `rm /etc/sudoers.d/pos-ops` · `userdel -r ops`. Her adım tek başına geri alınabilir, canlı servise dokunmaz.

### 18.4 Kırık cam (root)

Yalnız yayın, migration, şema geri alma, sır rotasyonu, rol değişikliği ve elle veri düzeltmesi için, ürün sahibinin **o seferki** onayıyla. Eski root anahtarı bugün hâlâ geçerlidir; parolalı yeni root anahtarına geçiş ve eskisinin kapatılması (ADR-060 K5 adım 5) ayrı bir gecede, ürün sahibi yeni anahtarı denedikten sonra yapılır.

| Tarih | Amaç | Onaylayan | Yordam |
|---|---|---|---|
| 2026-12-23 | Yayın `20261223T122944Z-f3436c3` (mig 082) | ürün sahibi | §11.2, `--servis-icinde` |
| 2026-12-23 | `ops` + `ops_readonly` kurulumu (yedek dosya eki `.bak-20261223T130405Z`) | ürün sahibi | §18.2, §18.3 |
| 2026-12-23 | Yayın `20261223T195842Z-edc255a` (migration yok) + `self-install` + yedek betiğinin elle koşumu | ürün sahibi | §11.2, `--servis-icinde` |
| 2026-12-24 | Yayın `20261224T151020Z-c344430` (mig 083, additive; 2 açık sipariş varken, bilerek) | ürün sahibi | §11.2, `--servis-icinde` |
| 2026-12-24 | Yayın `20261224T163723Z-8a71bf6` (acil güvenlik düzeltmesi #968; migration yok, 0 açık sipariş) | ürün sahibi | §11.2, `--servis-icinde` |
| 2026-12-25 | Yayın `20261225T090230Z-3e3eefe` (ADR-062, #971 + #972; mig 084, additive; geçiş anında 1 açık sipariş) | ürün sahibi | §11.2, `--servis-icinde` |
| 2026-12-26 | Yayın `20261226T073123Z-9294b3e` (iade ADR-063, #974, #975; mig 085 + 086, additive; 0 açık sipariş) | ürün sahibi | §11.2, `--servis-icinde` |
| 2026-12-26 | Yayın `20261226T144452Z-070143e` (ADR-064 PR-2…PR-6, #986 #988–#991; migration yok; **servis içinde**, 3 açık sipariş; geçiş 13 sn) + OTA `d804706a` | ürün sahibi, sohbette | §11.2, `--servis-icinde` |
| 2026-12-26 | Yayın `20261226T152719Z-23a26ec` (indirim düğmesi ve ucu, ADR-064 PR-7 + PR-8, #993 #995; migration yok; **servis içinde**, 2 açık paket; geçiş 13 sn) | ürün sahibi, sohbette | §11.2, `--servis-icinde` |
| 2026-12-26 | Yayın `20261226T162953Z-67d2a59` (indirim Kaydet'i bekler, ADR-064 Amd 1, #997; migration yok; servis içinde, 0 açık sipariş; geçiş 13 sn) | ürün sahibi, sohbette | §11.2, `--servis-icinde` |
| 2026-12-27 | Yayın `20261227T062550Z-27327e1` (#1002…#1018; mig 087–090, additive; **pencere dışında 09:26**, dükkân kapalı, 0 açık sipariş; geçiş 8 sn) + OTA `43a93d4f` | ürün sahibi, sohbette | §11.2, `--servis-icinde` |
| 2026-12-27 | `TENANT_EXPORT_DIR` yazıldı ("Verilerimi indir" açıldı), `tmpfiles.d/restoran-pos-exports.conf` kuruldu, `pm2 restart pos-api` (10:13; dükkân kapalı, 0 açık sipariş; yedek `api.env.bak-20261227T071242Z`) | ürün sahibi, sohbette | §3 |
| 2026-12-27 | Platform ekranı **20.2**: `app_platform` LOGIN + parola, `PLATFORM_DATABASE_URL` / `PLATFORM_ORIGIN` / `PLATFORM_TOTP_KEY` yazıldı (10:21; API yeniden başlatılmadı, bayrak yok, ekran kapalı; yedek eki `.bak-20261227T072148Z`) | ürün sahibi, sohbette | §20.2 |
| 2026-12-27 | Platform ekranı **20.3 + 20.4**: `yonetim` A kaydı, sertifika, nginx (`pos-platform` + restoran dosyasına iki 404 satırı; yedek `/root/restoranpos.nginx.bak-20261227T073344Z`), `PLATFORM_ENABLED=1`, `pm2 restart pos-api` (10:34, 9 sn, 0 açık sipariş; `M8 OK`) | ürün sahibi, sohbette | §20.3, §20.4 |
| 2026-12-27 | Platform ekranı **20.5**: `ilhan` hesabını ürün sahibi kendisi kurdu (10:38); giriş, bildirim e-postası ve liste (iki ücretsiz hesap) doğrulandı | ürün sahibi, sohbette | §20.5 |
| 2026-12-28 | Yayın `20261228T171847Z-6dcf100` (ADR-067 yemek platformları, #1027–#1035; mig 092–097, additive; **servis saatinde 20:2x**, 0 açık sipariş; geçiş + kontrol 13 sn; üç yazıcı 12 sn'de taze, M4–M6 ve M8 temiz, webhook yolları 404); önce §6'daki `ALTER TYPE public.payment_type OWNER TO migrator` | ürün sahibi, sohbette | §6, §11.2, `--servis-icinde` |
| 2026-12-28 | Yemek platformu kapısı **yalnız Trendyol Go** için açıldı (`DELIVERY_PLATFORMS_ENABLED` + dört ayar), `pm2 restart pos-api` (21:27, health 10 sn; 0 açık sipariş). Yedek: `api.env.bak-20261228T182746Z`, `pos-secrets.env.bak-20261228T182746Z`. Günlük: `[delivery] açık: trendyol_go`; Yemeksepeti yolu 404 | ürün sahibi, sohbette | §22.8 adım 1 |
| 2026-12-28 | Nginx `restoranpos`: `location ^~ /api/platform` → `location ~* ^/api/platform(/\|$)`, `reload` (21:39). Eski kural `/api/platform-orders` ve `/api/platform-connections`'ı da 404'lüyordu, *Yemek Platformları* ekranı açılmıyordu; büyük harfli yazım da kuralı aşıyordu. Yedek `/root/restoranpos.nginx.bak-20261228T183952Z`. Dışarıdan 8 yazım 404, iki restoran yolu 401 | ürün sahibi, sohbette | §20.3 |
| 2026-12-29 | Yayın `20261229T100858Z-e1d7c56` (#1042 aranabilir telefon, #1043 Trendyol Go listesi 10 saniyede bir; mig 098, additive; **servis saatinde 13:09**, 1 açık masa; geçiş + kontrol 13 sn; üç yazıcı 12 sn'de taze, M4–M6 ve M8 temiz) | ürün sahibi, sohbette | §11.2, `--servis-icinde` |
| 2026-12-29 | Yayın `20261229T123615Z-bf46d3e` (#1046 paket fişlerinin düzeni, ADR-004 Amd16; migration yok; **servis saatinde 15:36**, 0 açık sipariş; geçiş + kontrol 13 sn; üç yazıcı 7 sn'de taze, M4–M6 ve M8 temiz) | ürün sahibi, sohbette | §11.2, `--servis-icinde` |
| 2026-12-29 | Yayın `20261229T132133Z-e784aa5` (#1047 paket fişlerine eski bilgiler, ADR-004 Amd16 K6; migration yok; **servis saatinde 16:22**, 0 açık sipariş; geçiş + kontrol 13 sn; üç yazıcı 8 sn'de taze) | ürün sahibi, sohbette | §11.2, `--servis-icinde` |
| 2026-12-29 | Yayın `20261229T190556Z-8c3c884` (#1049 Trendyol Go siparişinde 7 dakikalık süre, ADR-067 Amd7; migration yok; dükkân kapandıktan sonra **22:06**, kilitli saatte; 0 açık sipariş, 42 dk hareketsiz; geçiş + kontrol 13 sn; Trendyol listesi okunuyor, üç yazıcı bağlı, M6 temiz) | ürün sahibi, sohbette | §11.2, `--servis-icinde` |
| 2026-12-30 | OTA `48455502` (`f3e8bc39`: #1032, #1052, #1055; önce garsonun Android telefonunda denendi, manifest iki platformda yeni kimliği verdi). Canlı sunucuya dokunulmadı | ürün sahibi, sohbette | `mobile-release.md` §9.2 |
| 2026-12-30 | OTA `204cafd0` (`76d1b782`: #1058, bağlantı göstergesi; manifest iki platformda yeni kimliği verdi). Canlı sunucuya dokunulmadı | ürün sahibi, sohbette | `mobile-release.md` §9.2 |
| 2026-12-30 | Bir paket siparişinin fişi, karşılaştırma için kasa yazıcısına üç kez basıldı: eski sürümün (`e1d7c56`) koduyla ve (kurye + mutfak düzeni) #1059'un çizim dosyalarıyla (`/root`'ta geçici kopya, silindi). `print_jobs`'a üç satır, hepsi kasa türünde; sipariş ve canlı sürüm değişmedi | ürün sahibi, sohbette | `enqueuePackingJob`, `trigger: manual` |
| 2026-12-30 | Yayın `20261230T114027Z-da3e8e7` (#1052, #1054 mig 099 additive, #1055, #1059 kurye fişi + eski mutfak fişi; **servis içinde 14:40**, 0 açık sipariş; geçiş 13 sn) | ürün sahibi, sohbette | §11.2, `--servis-icinde` |
| 2026-12-30 | Yayın `20261230T180924Z-5b4cec6` (#1061 mig 100 additive, #1062 kurye fişi; **21:10, son siparişten 87 dk sonra, kilitli saatte**, 1 açık paket, bilerek; geçiş + kontrol 13 sn; üç yazıcı programı taze, Trendyol listesi okunuyor, M4–M6 temiz) | ürün sahibi, sohbette | §11.2, `--servis-icinde` |
| 2027-01-02 | Aylık geri yükleme tatbikatı: off-site yedek geçici `pos_restore_drill` veritabanına açıldı, canlıyla karşılaştırıldı, silindi; `pos_prod`'da yalnız okuma, API yeniden başlatılmadı | ürün sahibi, sohbette | `backup-strategy.md` §8 |
| 2027-01-02 | Yayın `20270102T102606Z-9e8df66` (#1063 mig 101, #1066 mig 102, ikisi additive; **servis saatinde 13:26**, 1 açık paket, bilerek; geçiş + kontrol 15 sn; üç yazıcı programı 18 sn'de taze, M4–M6 ve M8 temiz, Trendyol listesi okunuyor) | ürün sahibi, sohbette | §11.2, `--servis-icinde` |

## 19. İki adımlı girişi destekle kapatma (ADR-062 K3)

E-posta kutusuna ulaşamayan bir yönetici giriş kodunu alamaz. **Önce betiksiz yol:** işletmede başka bir yönetici varsa Kullanıcılar ekranında o kişinin satırını açar, "İki adımlı giriş" bölümünde "Kapat"a basar ve kendi şifresini yazar. Betik (sunucuda elle çalıştırılan küçük program) yalnız bu yol yoksa kullanılır.

### 19.1 Kimlik doğrulama (betikten ÖNCE, atlanmaz)

🔴 İsteyen kişi e-posta kutusunu ele geçirmiş ya da yalnız şifreyi çalmış biri olabilir. Betik kimliği kontrol **edemez**, yalnız nasıl doğrulandığını kaydeder.

⚠️ Kayıt formu telefon ve ad-soyad **istemez**. Bu yüzden karşılaştırma, **istekten önce elimizde olan** bir bilgiyle yapılır (**dayanak**):

- abonelik havalesini gönderen ya da faturada yazan ad, ya da
- satışta veya kurulumda ürün sahibinin kaydettiği kişi ve telefon.

1. **Dayanak yoksa kapatılmaz.** Karar ürün sahibine bırakılır; betiği koşan kişi kendi kendine istisna yapmaz.
2. İstek nereden gelirse gelsin yanıt oradan **verilmez**. Dayanaktaki telefondan **biz** ararız; isteğin içinde yazan numara kullanılmaz. Telefonu açanla değil, dayanakta adı geçen kişiyle görüşülür: şifreyi bilen bir çalışan da restoranın telefonunu açabilir.
3. Dayanakta yalnız ad varsa (telefon yok) yüz yüze ya da görüntülü görüşmede kimlikteki ad **dayanaktaki adla aynı** olmalı. Kimlik göstermek tek başına yetmez. Belgenin fotoğrafı istenmez, saklanmaz.
4. Açılış tarihi, işletme adı, menü, son satış gibi çalışanların da bildiği şeyler doğrulama sayılmaz.
5. Acele ettiren, "sormadan yap" diyen istek reddedilir.

### 19.2 Nasıl koşulur

`/srv/restoran-pos/current/apps/api` içinde, `root` olarak (§18.4: o seferki onay + tabloya satır; satıra işletme adı, kişi adı, e-posta ve telefon **yazılmaz**, tablo depoda durur). Önce **her zaman** `status`, sonra `--dry-run`, sonra aynı komut `--dry-run`'sız.

```bash
 ( set -a; . /etc/restoran-pos/api.env; . /root/pos-secrets.env; set +a
   MIGRATOR_DATABASE_URL="postgresql://migrator:${PG_MIGRATOR_PASSWORD}@127.0.0.1:5432/pos_prod" \
   ./node_modules/.bin/tsx scripts/two-step-off.ts status --tenant-id <uuid> )
```

| İş | Komut (`… scripts/two-step-off.ts` sonrası) | Not |
|---|---|---|
| Kimde açık | `status --tenant-id <uuid>` | Salt okunur; e-posta maskeli. `adminCount` 1'den büyükse önce diğer yöneticiye yönlendir |
| Kapat | `off --tenant-id <uuid> --user-id <uuid> --operator <kısa ad> --reason <kod> --verified-via <kod> [--dry-run]` | `--reason`: `mailbox_lost` · `mail_not_arriving` · `other`. `--verified-via`: `phone_call` · `in_person` · `video_call` (e-posta bilerek yok) |

**Ne olur:** yalnız o kullanıcının iki adımlı girişi kapanır; daha önce gönderilmiş kodlar geçersiz olur ve "güvenilir" sayılan cihazlar unutulur. Şifresi ve açık oturumları değişmez. Denetim kaydına `user.two_step_disabled` yazılır (kim, neden, nasıl doğrulandı).

🔴 **Haber e-postası, kandırılmış olma ihtimalimizi ortaya çıkaran tek şeydir.** Betik "GİTMEDİ" derse kapatma yine geçerlidir; işletmeye **dayanaktaki kişi üzerinden** (§19.1) haber verilir, isteği yapanın yazdığı ya da aradığı yerden değil. Bağlantı yarıda koptuysa ve yeniden koşunca "zaten kapalı" diyorsa haber gitmemiş olabilir: aynı şekilde elle haber verilir.

### 19.3 Sonrası

1. Kişi şifresiyle girer; Kullanıcılar ekranında kendi satırından "E-postayı değiştir" ile ulaşabildiği bir adres yazar ve o adrese gelen onay bağlantısına tıklar.
2. İki adımlı girişi yeniden açması önerilir.
3. **Şifresini de bilmiyorsa bu betik yetmez:** şifre yenileme bağlantısı da aynı e-posta kutusuna gider. O durum için bugün hazır bir araç yok; ürün sahibine sorulur.

**Geri alma:** betikte yok; kişi iki adımlı girişi kendi hesabından yeniden açar.

## 20. Platform yönetim ekranı (ADR-065)

Adres `https://yonetim.restoranpos.org`. İşletme listesi, abonelik geçmişi ve üç işlem: ödeme alındı, denemeyi uzat, ödemesiz aç. Restoran uygulamasından ayrı sayfa, ayrı hesap, ayrı DB rolü (`app_platform`: hiçbir tabloda yetkisi yok, yalnız mig 087'nin fonksiyonlarını çağırır). Kapalıyken `/platform/*` 404'tür ve havuz açılmaz.

**Durum (27 Aralık 2026):** 20.1–20.5 canlıda koşuldu, ekran **açık ve kullanımda** (20.6'nın SQL'i yalnız yerelde denendi). Her adım ürün sahibinin o seferki onayıyla (§18.4).

### 20.1 Ön koşullar

1. Mig **087** canlıda: `sudo -u postgres psql -d pos_prod -Atc "SELECT max(name) FROM pgmigrations"` → `087_…` ya da sonrası. 087'nin yayın penceresi 03:00–06:00'dır (§11.3).
   🔴 **DUR koşulu:** `cron_purger`'ın `subscription.*` satırı eklemesini ve erken silmesini engelleyen tetikleyicinin migration'ı (**089**) da canlıda (ADR-065 PR-7, "Dürüst sınır"). O olmadan ekran açılmaz.
2. Ekranı içeren sürüm canlıda: `ls /srv/restoran-pos/current/apps/web/dist/platform/platform.html`.
3. **[USER] DNS:** Namecheap → Advanced DNS → A kaydı, Host `yonetim`, değer sunucu IP'si. `dig +short yonetim.restoranpos.org @1.1.1.1` IP'yi göstermeden 20.3'e geçilmez. `dig +short AAAA yonetim.restoranpos.org @1.1.1.1` **boş** olmalı.
4. **[USER]** Telefonda bir doğrulama uygulaması (Google Authenticator) kurulu.

### 20.2 Rol parolası ve ayarlar — BİR KEZ

§16.1'in kalıbı. Bayrak **yazılmaz**; API yeniden başlatılmadan canlı davranış değişmez.

```bash
 echo "$HISTCONTROL"    # ignorespace/ignoreboth içermeli
 umask 077; TS=$(date -u +%Y%m%dT%H%M%SZ)
 A=/etc/restoran-pos/api.env; S=/root/pos-secrets.env
 cp -p $A $A.bak-$TS; cp -p $S $S.bak-$TS
 add_line() { [ -z "$(tail -c1 "$1")" ] || echo >> "$1"; printf '%s=%s\n' "$2" "$3" >> "$1"; }
 has() { grep -q "^$2=" "$1"; }
 if has $S PG_APP_PLATFORM_PASSWORD || has $A PLATFORM_DATABASE_URL || has $A PLATFORM_TOTP_KEY; then echo "VAR — DUR (bu adım bir kez)"
 else
   P=$(openssl rand -hex 32); export P
   if sudo --preserve-env=P -u postgres psql -d pos_prod -v ON_ERROR_STOP=1 -q <<'SQL'
SET log_statement = 'none';
SET log_min_duration_statement = -1;
SET log_min_error_statement = 'panic';
SET pg_stat_statements.track_utility = off;
\getenv pw P
ALTER ROLE app_platform LOGIN PASSWORD :'pw';
SQL
   then add_line $S PG_APP_PLATFORM_PASSWORD "$P"
        add_line $A PLATFORM_DATABASE_URL "postgresql://app_platform:${P}@127.0.0.1:5432/pos_prod"
        add_line $A PLATFORM_ORIGIN "https://yonetim.restoranpos.org"
        add_line $A PLATFORM_TOTP_KEY "$(openssl rand -base64 32)"; echo "yazıldı"
   else echo "DUR: ALTER ROLE başarısız — dosyalara yazılmadı"; fi
   unset P
 fi
 # kontrol — yalnız adlar ve uzunluklar (TOTP anahtarı 44 karakter)
 for f in $A $S; do echo "== $f"; grep -E '^(PLATFORM_[A-Z_]+|PG_APP_PLATFORM_PASSWORD)=' "$f" | awk -F= '{print $1" len="length(substr($0,index($0,"=")+1))}'; done
 stat -c '%a %U %n' $S $A    # 600 root
```

**Doğrulama:**

```bash
 ( set -a; . /root/pos-secrets.env; set +a
   PGPASSWORD="$PG_APP_PLATFORM_PASSWORD" psql -h 127.0.0.1 -U app_platform -d pos_prod -Atc "SELECT current_user"                    # → app_platform
   PGPASSWORD="$PG_APP_PLATFORM_PASSWORD" psql -h 127.0.0.1 -U app_platform -d pos_prod -Atc "SELECT 1 FROM tenants LIMIT 1" )       # → permission denied BEKLENİR
 sudo -u postgres psql -d pos_prod -Atc "SELECT rolcanlogin, rolbypassrls, rolsuper, rolcreaterole, rolcreatedb, rolreplication FROM pg_roles WHERE rolname = 'app_platform'"   # → t|f|f|f|f|f
```

`--preserve-env` reddedilirse ve sıfırdan migration tuzağı için §16.1'in notları burada da geçerlidir (079 yerine 087).

### 20.3 Sertifika ve nginx

Restoranın bloğu **kopyalanmaz**: onun `/api/` ve `index.html` yedeği restoran uygulamasını yönetimle aynı kökene taşır ve ADR-065'in ayrımını siler. Başlıklar tek dosyada durur, çünkü nginx bir `location`'da `add_header` görünce üsttekileri düşürür.

```bash
certbot certonly --nginx -d yonetim.restoranpos.org        # yalnız sertifika; site dosyasına dokunmaz
```

`/etc/nginx/snippets/pos-platform-headers.conf` (değerlerin kaynağı: `apps/web/vite.platform.config.ts` `PAGE_HEADERS`; biri değişince öteki de):

```nginx
add_header Content-Security-Policy "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'" always;
add_header X-Frame-Options "DENY" always;
add_header Referrer-Policy "no-referrer" always;
add_header X-Content-Type-Options "nosniff" always;
add_header Strict-Transport-Security "max-age=31536000" always;
```

`/etc/nginx/sites-available/pos-platform`:

```nginx
server {
    listen 80;
    server_name yonetim.restoranpos.org;
    return 301 https://yonetim.restoranpos.org$request_uri;
}
server {
    listen 443 ssl;
    server_name yonetim.restoranpos.org;
    ssl_certificate     /etc/letsencrypt/live/yonetim.restoranpos.org/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/yonetim.restoranpos.org/privkey.pem;
    include /etc/letsencrypt/options-ssl-nginx.conf;
    ssl_dhparam /etc/letsencrypt/ssl-dhparams.pem;

    root /srv/restoran-pos/current/apps/web/dist/platform;
    include snippets/pos-platform-headers.conf;

    location = / {
        rewrite ^ /platform.html break;
        include snippets/pos-platform-headers.conf;
        add_header Cache-Control "no-cache" always;
    }
    location /static/ {
        try_files $uri =404;
        include snippets/pos-platform-headers.conf;
    }
    location /api/platform/ {
        proxy_pass http://127.0.0.1:3001/platform/;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        client_max_body_size 8k;
        include snippets/pos-platform-headers.conf;
    }
    location / { return 404; }
}
```

`X-Forwarded-For` burada **üzerine yazılır**: istemcinin yolladığı değer deneme sınırını delemesin.

**Restoranın dosyasına dokunmadan önce** yedek (canlı restoran aynı nginx'te) ve bugünkü `listen` satırları:

```bash
B=/root/restoranpos.nginx.bak-$(date -u +%Y%m%dT%H%M%SZ); cp -p /etc/nginx/sites-available/restoranpos $B   # sites-enabled'a kopya KOYMA
nginx -T 2>/dev/null | grep -E 'listen|server_name'    # default_server ve http2 başka bir sitede mi; yeni blok onlarla çelişmemeli
```

Sonra restoranın kendi site dosyasına (`restoranpos`), 443 bloğuna, `location /api/`'den önce:

```nginx
    location ^~ /platform/     { return 404; }
    # `(/|$)` şart: /api/platform-orders ve /api/platform-connections restoranındır (ADR-067). ~* : büyük-küçük harf fark etmez.
    location ~* ^/api/platform(/|$) { return 404; }
```

```bash
ln -s /etc/nginx/sites-available/pos-platform /etc/nginx/sites-enabled/pos-platform
# Bozuk ayar diskte KALMAZ: kalsaydı bir sonraki nginx yeniden başlatması restoranı düşürürdü.
geri() { rm -f /etc/nginx/sites-enabled/pos-platform; cp -p $B /etc/nginx/sites-available/restoranpos; nginx -t && systemctl reload nginx; }
nginx -t && systemctl reload nginx || geri   # aşağıdaki doğrulama bozuksa da aynı kabukta: geri
```

**Doğrulama** (bayrak hâlâ kapalı):

```bash
Y=https://yonetim.restoranpos.org
curl -sI $Y/ | grep -iE "^HTTP|content-security|x-frame|referrer|nosniff|cache-control"     # 200 + başlıkların hepsi
for p in /index.html /platform.html /assets/ /tables /api/orders /api/auth/login /socket.io/ /api/platform/me; do echo "$p $(curl -s -o /dev/null -w '%{http_code}' $Y$p)"; done   # hepsi 404
for p in /platform/platform.html /api/platform/me /api/PLATFORM/me; do echo "$p $(curl -s -o /dev/null -w '%{http_code}' https://restoranpos.org$p)"; done   # hepsi 404
for p in /api/platform-orders /api/platform-connections; do echo "$p $(curl -s -w ' %{http_code}' https://restoranpos.org$p | head -c 60)"; done   # `{"error":…` = uygulama cevapladı (kapı açıkken 401, §22 kapalıyken 404); `<html>` = kural restoranın yolunu da kesiyor
curl -s -o /dev/null -w '%{http_code}\n' https://restoranpos.org/api/health                   # 200: restoran etkilenmedi
```

### 20.4 Aç / kapat — **[USER]**

Açma: `api.env`'e `PLATFORM_ENABLED=1` satırı → restoran kapalıyken `pm2 restart pos-api` → `api-log out`'ta **şart:** `[platform] M8 OK: app_platform + NOBYPASSRLS + non-superuser`. `M8 FAIL` ya da ayar hatasında ekran kapalı kalır ve alarm düşer; **API ve restoran çalışmaya devam eder**. Düzeltmeden sonra API yeniden başlatılmalıdır.

Açıkken `curl -s -o /dev/null -w '%{http_code}' https://yonetim.restoranpos.org/api/platform/me` → **403** (tarayıcı başlıkları yok). 404 ise bayrak, `M8` ya da nginx'in `Host` başlığı.

**Kapatma sırası:** (1) `PLATFORM_ENABLED` satırını sil + yeniden başlat: ekran 404, restoranlar etkilenmez; (2) şüphe varsa `sudo -u postgres psql -c "ALTER ROLE app_platform NOLOGIN"`; (3) sürüm geri alma en son. Tablolar ve denetim kaydı politikası kalır; 087'den eski sürüm bunlar için `M6` **alarmı** verir, kesinti değildir. Müşterinin hesabını açmanın yolu bu arada §13'teki betiktir.

### 20.5 Hesap açma — ürün sahibi kendi terminalinde

⚠️ Çıkan bağlantı **30 dakika boyunca hesabın kendisidir**: ilk açan alır. Sohbete, e-postaya, ekran paylaşımına girmez. Bu yüzden komutu Claude koşmaz ve betik, terminal olmayan çıktıya (`-t`'siz ssh, yönlendirme) yazmayı reddeder.

```bash
ssh -t -i ~/.ssh/restoran_pos_ed25519 root@167.233.78.127
 cd /srv/restoran-pos/current/apps/api
 ( set -a; . /etc/restoran-pos/api.env; . /root/pos-secrets.env; set +a
   MIGRATOR_DATABASE_URL="postgresql://migrator:${PG_MIGRATOR_PASSWORD}@127.0.0.1:5432/pos_prod" \
   ./node_modules/.bin/tsx scripts/platform-operator.ts create --handle ilhan --email <ürün sahibinin e-postası> )
```

Bağlantıyı aynı bilgisayarda hemen aç → şifre, kare kod, ilk kod → "Kurulum tamamlandı". Ardından "Yönetim hesabınız kuruldu" e-postası **gelmelidir**; gelmezse `[platform] Kurulum bildirimi gönderilemedi` alarmına bak.

| Durum | Komut |
|---|---|
| Telefon kayboldu, şifre unutuldu, bağlantı "kullanılmış" dedi ama siz kullanmadınız | `platform-operator.ts reset --handle ilhan` (eski şifre, kod ve oturumlar **o anda** ölür; yeni bağlantı çıkar) |
| Hesap kapatılacak | `platform-operator.ts disable --handle ilhan` |
| `PLATFORM_TOTP_KEY` değişti ya da kayboldu | Bütün hesaplara `reset` |

İlk girişten sonra listeyi canlıdaki abonelik satırlarıyla karşılaştır (§13.4'ün salt-okur SQL'i). Referans restoran ve demo "Ücretsiz hesap" görünür ve düğmesi yoktur. Canlıda deneme ödemesi **yazılmaz**; ilk ödeme gerçek müşterininkidir.

### 20.6 Yanlış işaretlenen ödeme (ADR-065 K7)

Ekranda geri alma yoktur. Satır **silinmez**; ayrıntı §18.4 tablosuna yazılır.

1. Ne yazıldığını bul:

```bash
sudo -u postgres psql -d pos_prod -x -c "SELECT e.created_at, t.name, t.slug, e.tenant_id, e.amount_cents, e.reference, e.result->>'status_before' AS onceki_durum, e.ends_before AS onceki_bitis, e.ends_after FROM platform_events e JOIN tenants t ON t.id = e.tenant_id WHERE e.reference = '<dekont>'"
```

2. **Doğru** işletmeye aynı dekontu `-D` ekiyle yaz (§13.2 `record-payment … --reference <dekont>-D`), önce `--dry-run`.
3. **Yanlış** işletmeyi önceki durumuna döndür. Yalnız o kayıttan sonra başka işlem yapılmadıysa; yapıldıysa DUR ve elle değerlendir. `onceki_durum`'a göre **tek** satır seçilir:

```sql
BEGIN;
SELECT status, trial_ends_at, paid_until, locked_at, lock_reason FROM tenant_subscriptions WHERE tenant_id = '<uuid>' FOR UPDATE;
-- active idi:
UPDATE tenant_subscriptions SET paid_until = '<onceki_bitis>' WHERE tenant_id = '<uuid>' AND paid_until = '<ends_after>';
-- trial idi (deneme bitişi satırda duruyor):
UPDATE tenant_subscriptions SET status = 'trial', paid_until = NULL WHERE tenant_id = '<uuid>' AND paid_until = '<ends_after>';
-- locked idi: onceki_bitis BOŞSA trial satırını, DOLUYSA active satırını koş; süresi geçmiş olduğundan süpürme gece yeniden kilitler
-- UPDATE 1 değilse ROLLBACK
COMMIT;
```

### 20.7 Bakım

- **Alarmlar** (`[platform] …`): doğru şifreyle 5 yanlış kod (şifreyi bilen biri deniyor olabilir → `reset`) · saatte 10 başarısız giriş · kurulum bildirimi gitmedi · kod sırrı açılamadı.
- **Sır envanteri (§12.2):** `PG_APP_PLATFORM_PASSWORD`, `PLATFORM_DATABASE_URL`, `PLATFORM_TOTP_KEY`. Parola değişimi: bayrağı kapat → §12.3 hazırlığı → `NEW=$(openssl rand -hex 32); set_role_pw app_platform && set_secret /root/pos-secrets.env PG_APP_PLATFORM_PASSWORD && set_url_pw /etc/restoran-pos/api.env PLATFORM_DATABASE_URL app_platform; unset NEW` → bayrağı aç; TOTP anahtarı değişirse hesaplar `reset` ister.
- **Temizlik** gece görevindedir (`platform_purge()`): olaylar 2 yıl, başarısız giriş sayıları 90 gün.
- **Yeni sunucu (§5.0):** 20.2–20.4 tekrarlanır; TOTP anahtarı `api.env` yedeğinden gelmezse hesaplar `reset` ister.

## 21. Kilitli işletmenin verisini silme (ADR-066)

🔴 **Silinen veri geri gelmez**, yalnız yedekten döner. `TENANT_DATA_RETENTION_DAYS` canlıda **yazılı değildir**: avukatın cevabı ve ADR-066 PR-8 gelene kadar uyarı gitmez, görev kurulmaz, bu bölümün `onayla` adımı da işlemez (uyarı olmadan onay verilemez).

### 21.1 Akış

| Ne | Kim | Ne zaman |
|---|---|---|
| İlk uyarı e-postası | program | silmeye 30 gün kala |
| İkinci uyarı | program | 7 gün kala |
| "Onay bekliyor" alarmı ve e-postası | program | silme tarihi gelince, sonra haftada bir |
| **Onay** | ürün sahibi + bu betik | uyarıdan sonra istediği an |
| Kapanış: giriş kapanır, müşteriye son e-posta | gece görevi (04:40) | tarih geçmiş **ve** onay varsa |
| Silme | gece görevi, gecede tek işletme | kapanıştan en erken 24 saat sonra |

### 21.2 Betik

```bash
 ssh -t -i ~/.ssh/restoran_pos_ed25519 root@167.233.78.127
 cd /srv/restoran-pos/current/apps/api
 ( set -a; . /etc/restoran-pos/api.env; . /root/pos-secrets.env; set +a
   MIGRATOR_DATABASE_URL="postgresql://migrator:${PG_MIGRATOR_PASSWORD}@127.0.0.1:5432/pos_prod" \
   ./node_modules/.bin/tsx scripts/tenant-closure.ts durum )
```

| Kip | Ne yapar |
|---|---|
| `durum [--tenant-id …]` | kilitli işletmeler ve aşamaları (yalnız okur) |
| `onizle --tenant-id …` | silinecek satırlar, uyarılar, "hiç indirmedi" uyarısı (yalnız okur) |
| `onayla --tenant-id … --operator ilhan` | önizlemeyi basar, **işletme kodunu elle yazdırır**, onaylar |
| `beklet … --sebep dispute\|legal\|payment_talks\|other` | uyarı, kapanış ve silme durur |
| `devam …` | bekletmeyi kaldırır; tarihi geçmiş ve onaylıysa ertesi gece işler |
| `vazgec …` | onayı geri alır; 24 saat içindeyse hesabı da yeniden açar |
| `bildirim-elle … --tur 30\|7 --tarih YYYY-AA-GG --yol phone\|letter\|in_person\|other` | e-posta ulaşmadıysa başka yolla verilen haberi kaydeder |
| `silinenler` | bugün silinmiş işletmelerin listesi, satır başına bir JSON (yalnız okur; §21.4) |
| `yeniden-uygula --liste <dosya>` | yedekten dönüşte listedekileri yeniden siler; işletme **sayısını** elle sorar |

Yazan her kipte önce `--dry-run`. `--force` yoktur. Canlı restoran ve koruma listesindekiler reddedilir.

**Müşteri hiç indirmediyse** onaydan önce bir kez aranır (ürün sahibi kararı, 26 Aralık 2026).

### 21.3 Alarmlar (`[closure-job] …`, `[closure-notices] …`)

| Alarm | Ne yapılır |
|---|---|
| `hiçbir yöneticiye ulaştırılamadı` | müşteriyi ara, `bildirim-elle` ile kaydet |
| `onay bekliyor` | `onizle` → `onayla`, `beklet` ya da hiçbir şey (veri durur) |
| `kapatılamadı ya da silinemedi` | satırdaki sebebe bak; hiçbir şey değişmemiştir. `işletme yaşıyor` = kilitten sonra sipariş var, **onaylama, araştır** |
| `günlerdir silinemiyor` | aynı işletme en az üç gece başarısız |
| `TENANT_ID … koruma listesinde değil` | görev hiç çalışmaz; `protected_tenants` ile `TENANT_ID`'yi karşılaştır |

**Durdurma düğmesi:** `TENANT_DATA_RETENTION_DAYS` satırını sil + `pm2 restart pos-api`.

**Canlıda deneme amaçlı silme yapılmaz.** İlk gerçek silme ürün sahibiyle birlikte izlenir. 

### 21.4 Geri dönüş yolları

| Durum | Yol |
|---|---|
| Onaydan vazgeçildi, veri henüz silinmedi | `vazgec` |
| Yanlış işletme silindi | `backup-strategy.md` §7.3 (yalnız o işletme geri gelir; gece 03:00–06:00) |
| Bütün veritabanı yedekten döndü | `backup-strategy.md` §7.2-C: `silinenler` listesi alınır, `yeniden-uygula` ile silinmişler yeniden silinir, **API ondan sonra açılır** |

## 22. Yemek platformları kapısı (ADR-067 K6, K12)

⛔ **ADR-067 PR-5, PR-6 ve PR-7 canlıya çıkmadan açılmaz:** onay ekranı yoksa siparişi kimse göremez, süresi dolar ve platform dükkânı cezalandırır; fişte ödeme bilgisi yoksa kurye yanlış para ister; temizlik görevi yoksa müşteri bilgisi 30 günde silinmez.

### 22.1 Ayarlar (`/etc/restoran-pos/api.env`, değerler sohbete ve depoya yazılmaz)

| Ad | Değer |
|---|---|
| `DELIVERY_PLATFORMS_ENABLED` | `1`; başka her değer kapalı demektir |
| `YEMEKSEPETI_WEBHOOK_SECRET` | platformun PGP ile gönderdiği "secret"; boşsa Yemeksepeti yolu yoktur |
| `YEMEKSEPETI_CALLBACK_HOSTS` | kabul ve ret cevabının gidebileceği **tam** alan adları, virgülle; joker yok. Değeri platformdan teyit edilir |
| `YEMEKSEPETI_API_URL` | giriş ve sipariş raporu adresi: `https://<alan adı>`, sonunda `/` yok; alan adı yukarıdaki listede olmalı |
| `YEMEKSEPETI_USERNAME`, `YEMEKSEPETI_PASSWORD` | platformun PGP ile gönderdiği giriş bilgisi (programa tek) |
| `YEMEKSEPETI_CHAIN_CODE` | programımızın platformdaki adı; kurulumda platform verir, iptal haberini doğrulamak için gerekir |
| `TRENDYOL_GO_WEBHOOK_SECRET` | bizim ürettiğimiz, en az 32 karakter: `openssl rand -hex 32`. Webhook tanımlanırken `x-webhook-secret` başlığı olarak verilir |
| `TRENDYOL_GO_API_URL` | deneme `https://stageapi.tgoapis.com/integrator`, canlı `https://api.tgoapis.com/integrator` |
| `TRENDYOL_GO_EXECUTOR_EMAIL` | platformun istediği iletişim adresi (bizim) |
| `DELIVERY_CREDENTIALS_KEY` | restoranların API anahtarlarını açar: `openssl rand -base64 32`. 🔴 Kaybolursa her restoran anahtarını yeniden girer |
| `…_WEBHOOK_SECRET_PREVIOUS` | yalnız sır değişimi sırasında: eski sır |

Yanlış ayar API'yi **durdurmaz**: kapı kapalı kalır (404), `[delivery]` ile başlayan alarm hangi ayarın bozuk olduğunu söyler. Açıldığında günlükte `[delivery] açık: …` görünür.

### 22.2 Nginx — Yemeksepeti yolu yalnız platformun IP'lerine

⚠️ **29 Aralık 2026:** platform sabit IP listesi vermediğini yazdı; aşağıdaki sınır bu hâliyle kurulamaz. ADR-067'ye ek yazılıp yerine ne konacağı kararlaştırılmadan Yemeksepeti kapısı **açılmaz**.

Belirteç bütün restoranlar için aynı ve süresizdir (K6.1); IP sınırı ikinci kapıdır. Liste platformdan **teyit edilmeden** bağlantı açılmaz. `/api/` bloğundan önce:

```nginx
# ~* : büyük-küçük harf fark etmez; düz `location` harfe bakar ve /api/WEBHOOKS/… süzgeci aşardı.
# `/api/` bloğu `^~` ise bu blok hiç çalışmaz.
location ~* ^/api/webhooks/yemeksepeti(/|$) {
    allow <platform IP 1>;
    allow <platform IP 2>;
    allow <platform IP 3>;
    deny all;
    client_max_body_size 256k;
    rewrite ^/api/(.*)$ /$1 break;
    proxy_pass http://127.0.0.1:3001;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
}
```

Uygulama da yalnız küçük harfli adresi tanır (ikinci kat). Kurulumdan sonra başka bir ağdan iki yazımla da denenir: `/api/webhooks/yemeksepeti/x` ve `/api/WEBHOOKS/yemeksepeti/x` → ikisi de **403**.

### 22.3 Sır değişimi

1. Yeni sır `…_SECRET`'a, eskisi `…_SECRET_PREVIOUS`'a yazılır, API yeniden başlatılır.
2. Platform tarafında yeni sır tanımlanır; bir sipariş geldiği görülür.
3. `…_PREVIOUS` silinir, API yeniden başlatılır. `DELIVERY_CREDENTIALS_KEY` bu yolla **değişmez**: kayıtlı anahtarlar yeniden şifrelenmeden açılamaz.

### 22.4 Günlükte ne aranır

`[delivery]` ile başlayan alarmlar yalnız platform adını ve bir kod taşır. Kabul iletilemedi, hesap açılamadı, ret iletilemedi, iptal haberi doğrulanamadı, paket durumu bildirilemedi. Kuyruk:

```sql
SELECT kind, status, last_error, count(*) FROM platform_outbox GROUP BY 1, 2, 3 ORDER BY 1, 2;
```

**Eşlemeler (K10):** `SELECT count(*) FROM platform_product_links;` Eşleme zorunlu değildir; boş olması hata sayılmaz.

**Kaçan siparişler (K7):** Trendyol Go'nun listesi 10 saniyede bir (mig 098), Yemeksepeti'nin iptal listesi 5 dakikada bir okunur. `sipariş listesi okunamıyor (LIST_401)` alarmı 10 dakikadır okunamadığını söyler; 401 ve 403 çoğunlukla restoranın API anahtarını değiştirdiğidir, yeni anahtar *Yemek Platformları* ekranından girilir. Son okuma:

```sql
SELECT id, platform, status, polled_at, synced_at FROM platform_connections;   -- synced_at birkaç dakikadan eski olmamalı
```

`queued` ve `next_attempt_at` geçmişte kalmış satır, işçinin çalışmadığını gösterir (`ops` ile, işletme seçilerek: §18.1).

### 22.5 Yemeksepeti dükkânını doğrulama (ürün sahibi kararıyla)

Restoran dükkân kodunu *Tanımlamalar → Yemek Platformları* ekranından girer; bağlantı "Onay bekliyor" durumunda durur. Delivery Hero'ya bağlantının kimliği (`remoteId`) verilir, onlar dükkânı tanımladıklarını yazılı bildirince **root** ile, işlem §18.4 tablosuna yazılarak:

```bash
sudo -u postgres psql -d pos_prod <<'SQL'
-- Önce bak: işletme ve kod, Delivery Hero'nun yazdığıyla aynı mı?
SELECT c.id AS remote_id, t.slug, c.external_vendor_id, c.verified_at FROM platform_connections c JOIN tenants t ON t.id = c.tenant_id
 WHERE c.platform = 'yemeksepeti' AND c.verified_at IS NULL;
SQL
sudo -u postgres psql -d pos_prod -c "SELECT delivery_connection_confirm('<remote_id>', '<Delivery Hero''nun yazdığı dükkân kodu>')"   # t = damgalandı
```

`f` dönerse kimlik yanlıştır ya da zaten doğrulanmıştır. "unique" hatası, aynı kodun başka bir işletmede doğrulanmış olduğunu söyler: durulur ve Delivery Hero'ya sorulur. Doğrulanan dükkânın kodu artık değişmez.

**Dükkânı bırakma:** dükkân el değiştirdiğinde ya da eski hesap kapandığında yeni sahibi "Bu dükkân bağlanamıyor" görür. Eski sahibinin artık kullanmadığı **yazılı** doğrulandıktan sonra, aynı usulle:

```sql
UPDATE platform_connections SET status = 'off', verified_at = NULL, auto_accept = false WHERE id = '<eski bağlantı>' AND external_vendor_id = '<kod>';
```

### 22.6 Kontrol

```bash
curl -sS -o /dev/null -w "%{http_code}\n" -X POST https://restoranpos.org/api/webhooks/trendyol-go/created   # açıkken 401, kapalıyken 404
```

### 22.7 Yemeksepeti'ne bakım bildirimi

Kaynak: Delivery Hero, "Post-production agreement" (https://developers.deliveryhero.com/documentation/pos.html, 28 Aralık 2026'da okundu). Yalnız Yemeksepeti bağlantısı açıkken geçerlidir.

- **Kural:** planlı bakım **en az 24 saat önce** `log-vendor-pos@deliveryhero.com` adresine e-postayla bildirilir. Bizim kullandığımız Direct Flow'da **zorunludur**. Şartlar yerine gelmezse bağlantıyı kısmen ya da tamamen kapatabilirler.
- **Bakım sayılanlar:** API'nin durduğu her planlı iş: sunucu yeniden başlatma, PostgreSQL veya Node yükseltme, sır rotasyonu gecesi (§12.3), şema geri alma (§11.8).
- **Normal yayın (birkaç saniyelik kesinti):** bakım sayılıp sayılmadığı 28 Aralık 2026'da soruldu, **cevap bekleniyor**. Cevap buraya yazılmadan bağlantı açılmaz.
- **Acil düzeltme:** belge bu durumu yazmıyor. Yayın bekletilmez; aynı adrese hemen haber verilir.
- **Kısa kesintide sipariş:** platform 429 ve 5xx cevabında siparişi en az 30 saniye arayla 10 kereye kadar yeniden gönderir. Kabul süresi yine de işler; uzun bakım restoran kapalıyken yapılır.
- **İletişim kişisi:** platform sorun çıkınca verdiğimiz kişiye yazar, cevap alamazsa bağlantıyı kapatabilir. Kişi: ürün sahibi.

E-postayı ürün sahibi gönderir ya da o seferki onayıyla gönderilir. Metin:

```text
Subject: Planned maintenance - Restoran POS - <tarih>

Hello,

We are planning maintenance on our POS plugin.

Integration: Restoran POS (chain code: <YEMEKSEPETI_CHAIN_CODE>)
Platform: Yemeksepeti, Turkey
Start: <tarih saat> (UTC+3)
End: <tarih saat> (UTC+3)
Impact: our plugin will not answer during this time.
Contact: <ad, telefon, e-posta>

Best regards,
```

### 22.8 Yalnız Trendyol Go ile açılış ve deneme (ADR-067 PR-9)

Yemeksepeti ayarları boş kalır, onun yolu 404 vermeye devam eder. Siparişler 10 saniyede bir okunan listeden gelir (K7, Amd6); webhook kaydı bu denemede **yapılmaz** (Trendyol onu önce kendi deneme ortamında ister, bizde kayıt adımı da yazılmadı). Belge canlıda IP izni ve ayrı onay istemiyor; **gerçek hesapla ilk kez burada denenir.**

**Önce:** restoran kapalı ya da sakin, açık sipariş az · ürün sahibi hem programın hem Trendyol panelinin başında. Telefon OTA'sı 1–3. adımlar için **gerekmez**: "Deneme" durumunda `orders` ve `payments`'a satır yazılmaz, telefon hiçbir şey görmez.

**1) Kapıyı aç — root, ürün sahibinin o seferki onayıyla, §18.4'e satır:**

```bash
F=/etc/restoran-pos/api.env; S=/root/pos-secrets.env; TS=$(date -u +%Y%m%dT%H%M%SZ); umask 077
grep -hE '^(DELIVERY_|TRENDYOL_GO_)' $F $S | cut -d= -f1        # boş dönmeli; doluysa DUR
cp -p $F $F.bak-$TS && cp -p $S $S.bak-$TS
( K=$(openssl rand -base64 32); W=$(openssl rand -hex 32)       # ekrana basılmaz
  printf '%s\n' "TRENDYOL_GO_WEBHOOK_SECRET=$W" "DELIVERY_CREDENTIALS_KEY=$K" | tee -a $F >> $S
  printf '%s\n' 'DELIVERY_PLATFORMS_ENABLED=1' 'TRENDYOL_GO_API_URL=https://api.tgoapis.com/integrator' \
    'TRENDYOL_GO_EXECUTOR_EMAIL=<iletişim adresi>' >> $F )
stat -c '%a %U %n' $F $S                                        # 600 root
pm2 restart pos-api --time
```

Beklenen: günlükte `[delivery] açık: trendyol_go` · `trendyol-go/created` → 401 · `yemeksepeti/order/x` → 404 · `/api/platform-connections` → **401** (404 ise ekran "Bağlantılar yüklenemedi" der; nginx kuralı §20.3).

**2) Bağla — ürün sahibi:** *Tanımlamalar → Yemek Platformları → Trendyol Go Bağla*; satıcı numarası, API anahtarı ve gizli anahtar panelden (Hesap Bilgilerim → Entegrasyon Bilgileri). Anahtarlar sohbete yazılmaz.

**3) Durum "Deneme":** sipariş programda görünür, fiş basılmaz, satışa girmez.

⚠️ Bu durumda **kabul ve ret Trendyol panelinden ya da tabletten verilir, programdan verilmez.** Programdaki "Kabul" platforma gerçekten gider ama mutfak fişi çıkmaz: müşterinin yemeği yapılmaz. O sırada gelen gerçek müşteri siparişleri de deneme sayılır.

| Bakılacak | Beklenen |
|---|---|
| Ürün sahibi kendi telefonundan bir sipariş verir | En geç ~15 saniyede programda, sesle |
| Ürün, adet, seçenek, not, adres, ödeme şekli, tutar | Trendyol panelindekiyle aynı |
| Tabletten kabul | ~15 saniyede programdaki pencere kapanır |

**4) Durum "Açık":** 🔴 Önce telefon OTA'sı gönderilmiş ve telefonlarda görülmüş olmalı (K12.2, `mobile-release.md` §9.2): eski telefon `platform` ödemesini tanımaz. Yazıcı programı bağlı olmalı; otomatik kabul ürün sahibinin isteğiyle **açık** (29 Ara; 30 dk hazırlama): sipariş onay beklemeden kabul edilir, mutfak ve paket fişi basılır. Elle kabulü de denemek için ilk siparişten önce kapatılıp sonra yeniden açılabilir.

| Sipariş | Bakılacak |
|---|---|
| İnternetten ödenmiş | Programdan kabul → Trendyol'da "hazırlanıyor" · mutfak ve paket fişi, üstünde ÖDENDİ · yola çıktı ve teslim Trendyol'a gider · gün sonunda "Platform alacağı" |
| Kapıda nakit | Fişte KAPIDA NAKİT ve doğru tutar · teslimde nakit yazılır · gün sonunda kasa tutar |

Ret ve iptal bilerek denenmez: dükkânın puanına etkisi bilinmiyor (Trendyol'a sorulacak). İlk gerçek iptalde izlenir.

**İzleme (`ops`):**

```sql
SELECT platform, status, auto_accept, polled_at, synced_at FROM platform_connections;
SELECT created_at, status, is_test, delivery_mode, sale_total_cents, collect_cents, collect_type, platform_due_cents, reason_code FROM platform_orders ORDER BY created_at DESC LIMIT 10;
```

**Dur:** tutar ya da adres yanlış · sipariş 3 dakikada düşmedi · kabul Trendyol'da görünmedi · fiş çıkmadı → bağlantı **"Kapalı"** yapılır, siparişler tabletten sürer. Bu, geri dönüşün tamamıdır; sunucuya dokunulmaz.
**Kapıyı tamamen kapatmak:** önce açık platform paketleri bitirilir ve §22.9'daki sorguyla bizim kapattığımız dükkân var mı bakılır (varsa ayar kapatılıp açılması beklenir; kapı kapandıktan sonra kimse açmaz), sonra `DELIVERY_PLATFORMS_ENABLED` satırı silinir ve `pm2 restart pos-api --time`. `DELIVERY_CREDENTIALS_KEY` silinmez (kayıtlı anahtarı açan odur).

**Bilinen eksik:** Trendyol iadeleri programda görünmez; panelden **4 saat** içinde cevaplanır.

### 22.9 Bağlantı kopunca dükkânı kapatma (ADR-067 Amd10)

Ayar: *Yemek Platformları → Bağlantı kopunca dükkânı kapat*. Kapalı başlar, yalnız yönetici açar.

**Bizim kapattığımız dükkân var mı?** (`ops`, işletme seçilerek)

```sql
SELECT platform, status, close_when_offline, shop_closing, shop_closing_since FROM platform_connections;
```

- `shop_closing = 'closed'` → biz kapattık. Yazıcılar 1 dakikadır bağlıysa ve çalışma saatiyse kendiliğinden açılır.
- `shop_closing = 'closing'` → istek gitti, cevabı bilinmiyor; dakikada bir yeniden denenir.
- **"dükkân platformda açılamıyor" alarmı:** dükkân platformun panelinden elle açılır. Program açık olduğunu görünce işareti kendisi siler, veritabanına dokunulmaz.
- **Acil kapatma:** ayar "Kapalı" yapılır; bizim kapattığımız dükkân çalışma saatindeyse en geç yarım dakikada açılır.

**Canlıda ilk açılış (ürün sahibiyle, dükkân açıkken, servis dışı bir saatte):**
1. Ayar açılır, panelde dükkânın "Açık" olduğu görülür.
2. Yazıcı programı durdurulur. 3–4 dakika içinde panelde "Kapalı", kasada uyarı görünmelidir.
3. Program başlatılır. 1–2 dakika içinde panel "Açık" olmalı, uyarı gitmelidir.
4. Olmazsa dükkân panelden açılır, ayar kapatılır.

### 22.10 Tükenen ürün ve dükkâna ara verme (ADR-067 Amd11)

Ekran: sol menü → *Platformda Satış* (yönetici ve kasiyer; yalnız Trendyol Go, bağlantı "Açık" iken). Ayrı bir ayarı yoktur; kimse basmazsa hiçbir şey yapmaz.

**Bizim kapattıklarımız** (`ops`, işletme seçilerek):

```sql
SELECT external_product_id, reopen_at FROM platform_closed_products;
SELECT platform, shop_closing, shop_paused_until FROM platform_connections;
```

- `reopen_at` boş → biri açana kadar kapalı. Dolu → o saatte kendiliğinden açılır, olmazsa dakikada bir yeniden denenir.
- `shop_paused_until` ileride → ara sürüyor. Geçmişte → ara bitti, değer zararsızdır.
- **"tükendi diye kapatılan ürün yeniden açılamıyor" alarmı** (10 dakikadır açılamadıysa): ürün platformun panelinden açılır. Program açık olduğunu görünce satırı kendisi siler.

**Canlıda ilk deneme (ürün sahibiyle, dükkân açıkken):**
1. *Platformda Satış* açılır: ürünler Trendyol panelindekiyle aynı mı? Liste gelmezse anahtarın menüye yetkisi yoktur, ekran kullanılmaz; siparişler etkilenmez.
2. Az satılan bir ürün "Tükendi → Ben açana kadar" ile kapatılır, panelde kapalı görünmelidir. "Satışa Aç" ile geri açılır.
3. "Ara Ver → 30 dakika", panelde dükkân kapalı; "Şimdi Aç", panelde açık.
4. Ertesi sabah: bir ürün "Bugünlük" kapatılıp 05:00'ten sonra açıldığına bakılır.
