# F3 RLS Batch Deploy Runbook — Tenant İzolasyonu Prod'a İndirme

> **Kapsam:** F1 (`withTenant` altyapısı) + F2 (RLS `tables`/`areas`, Migration 054) +
> M4 (prod rol boot-assertion) + F3a (`orders`, 055) + F3b (`order_items`, 056) +
> F3c (`payments`+`payment_items`, 057). Hepsi main'de (`ae5774d`), prod'a HİÇ inmedi.
> **Kaynak:** ADR-041 + `deploy.md §4` (normal prosedür) + `§6.1` (RLS bootstrap).
> **Bu belge Claude tarafından tek başına KOŞULMAZ** — [USER]/[OPS] ile birlikte,
> yoğun-saat DIŞI, SSH onayıyla, rollback hazır.

## 🔴 NEDEN NORMAL DEPLOY'DAN FARKLI (en kritik kural)

Mevcut canlı prod app'i (S124 `86b007f`) `withTenant` sarımları İÇERMEZ. RLS migration'ları
(054-057) `FORCE ROW LEVEL SECURITY` açar → o tablolara context'siz erişim **0 satır** döndürür.
**Normal deploy sırası (`deploy.md §4`: migrate → restart) BU BATCH'TE RESTORANI KIRAR:** RLS
eski-app canlıyken açılırsa, eski-app sipariş/ödeme'yi context'siz sorgular → boş → operasyon durur.

**Doğru sıra:** `withTenant` RLS-KAPALIYKEN zararsızdır (okunmayan bir GUC set eder), RLS-AÇIKKEN
zorunludur. Bu yüzden: **non-RLS migration → YENİ KOD CANLI → SONRA RLS migration.** Yeni app her iki
durumda da çalışır; RLS onun altında güvenle açılır.

## ⚠️ ÖNCE: deploy HANGİ OTURUMDAN koşar (S129 dersi)

Deploy **yalnız kullanıcının kendi bilgisayarında koşan bir Claude Code oturumundan**
yapılabilir (Remote Control / `bridge` oturumu). Sebep: sunucunun SSH anahtarı
(`~/.ssh/restoran_pos_ed25519`) o makinede durur ve `restoranpos.org`'a ağ erişimi
oradan vardır.

**Anthropic bulut konteynerinde koşan bir oturumdan YAPILAMAZ:** anahtar yoktur ve
`restoranpos.org:443` egress politikasında kapalıdır (403 `connect_rejected`).
Bulut oturumu kodu yazar, test eder, PR açar ve merge eder; deploy adımı bilgisayarda
açılan oturuma devredilir.

**Hangi oturumda olduğunu anlamak:** proje yolu `D:\dev\restoran-pos-v5` ise bilgisayar
(deploy yapılabilir); `/home/user/restoran-pos-v5` + Linux ise buluttur (yapılamaz).

## ADIM 0 — Pre-flight (SADECE OKUMA, karar vermeden)

```bash
# Sunucuya bağlan
ssh -i ~/.ssh/restoran_pos_ed25519 root@167.233.78.127

# (a) Prod migration head — hangi migration'lar zaten uygulı?
sudo -u postgres psql -d pos_prod -tAc \
  "SELECT name FROM pgmigrations ORDER BY run_on DESC LIMIT 6;"
#   Beklenen: 053_... en üstte (051/052/053 S108-S124'te indi). 054-057 GÖRÜNMEMELİ.
#   ⚠️ 054+ görünüyorsa RLS zaten kısmen inmiş → DUR, bu runbook'u revize et.
#   053'ten ÖNCEyse (050/051/052) → non-RLS pending sayısını not et (ADIM 3 için).

# (b) API hangi rolle bağlanıyor? (M4 + withTenant için app_tenant ŞART)
grep -E "DATABASE_URL" /etc/restoran-pos/api.env
#   → postgresql://app_tenant:...@127.0.0.1:5432/pos_prod  (app_tenant OLMALI)
#   ⚠️ migrator/postgres ise → M4 restart'ta exit(1) yapar; ÖNCE app_tenant'a çevir.

# (c) app_tenant rol attribute'ları (NOBYPASSRLS olmalı) + migrator mevcut bypass durumu
sudo -u postgres psql -d pos_prod -tAc \
  "SELECT rolname, rolbypassrls, rolsuper FROM pg_roles WHERE rolname IN ('app_tenant','migrator');"
#   app_tenant → (f, f)  ·  migrator → şu an (f, f) beklenir (ADIM 2'de t'ye çekilecek)

# (d) app_tenant'ın 6 RLS-tablosunda TÜM DML yetkisi var mı (W3 — eksik GRANT ancak
#     RLS aktifken hata olarak yüzeye çıkar → şimdi tam tara)
sudo -u postgres psql -d pos_prod -tAc \
  "SELECT tbl, has_table_privilege('app_tenant',tbl,'SELECT') s, \
          has_table_privilege('app_tenant',tbl,'INSERT') i, \
          has_table_privilege('app_tenant',tbl,'UPDATE') u, \
          has_table_privilege('app_tenant',tbl,'DELETE') d \
   FROM unnest(ARRAY['tables','areas','orders','order_items','payments','payment_items']) tbl;"
#   → her satır t|t|t|t olmalı. Herhangi bir f → o tablo/işlem RLS aktifken 500 verir; DUR, GRANT tamamla.
```

**Karar:** (a) head=053 + (b) app_tenant + (c) app_tenant(f,f) → temiz yol (aşağı). Aksi halde DUR + sapmayı çöz.

## ADIM 1 — Yedek (geri dönüş ağı)

```bash
sudo systemctl start pg-backup.service && systemctl show pg-backup.service -p Result
#   → Result=success  (yeni .age dump lokal + off-site; restore: backup-strategy.md §7)
```

## ADIM 2 — SUPERUSER bootstrap: `migrator BYPASSRLS` (BİR KEZ, kalıcı)

```bash
sudo -u postgres psql -d pos_prod -c "ALTER ROLE migrator BYPASSRLS;"
sudo -u postgres psql -d pos_prod -tAc \
  "SELECT rolbypassrls FROM pg_roles WHERE rolname='migrator';"   # → t
```
Gerekçe (`deploy.md §6.1`): migrator FORCE RLS altında kendi DDL/DML'ine takılmasın. Yalnız superuser
atayabilir; prod migration'ları non-superuser migrator ile koşar → migration İÇİNE konmadı. **KALICI.**

## ADIM 3 — (KOŞULLU) non-RLS migration'ları ÖNCE koş (yalnız ADIM 0'da head < 053 ise)

> head=053 ise BU ADIMI ATLA (051-053 zaten inmiş). head<053 ise: yeni kod bu şemaya bağımlı
> (print_jobs.last_error/target_agent) → restart'tan ÖNCE uygula. `up N` ile SADECE non-RLS olanları:

```bash
cd /opt/restoran-pos && source /root/pos-secrets.env
# N = ADIM 0'da sayılan non-RLS pending adedi (örn. head=050 ise 051,052,053 → N=3)
DATABASE_URL="postgresql://migrator:${PG_MIGRATOR_PASSWORD}@127.0.0.1:5432/pos_prod" \
  ./packages/db/node_modules/.bin/node-pg-migrate -m packages/db/migrations up N
```
Bu migration'lar additive (kolon/index) → eski app tolere eder.

**🔴 ZORUNLU TEYİT (W1 — `up N` sayaç footgun'u):** ADIM 4'e geçmeden ÖNCE head'in tam **053** olduğunu,
054'ün İNMEDİĞİNİ doğrula. Yanlış N ile 054 inerse RLS eski-app canlıyken açılır = runbook'un önlediği kırılma.
```bash
sudo -u postgres psql -d pos_prod -tAc "SELECT name FROM pgmigrations ORDER BY run_on DESC LIMIT 2;"
#   → 053_... en üstte, 054 YOK. 054 görünüyorsa: DERHAL ADIM 4'ü koş (kodu canlı et) VEYA rollback (RLS DISABLE).
```

## ADIM 4 — YENİ KODU CANLI ET (RLS henüz KAPALI → app_tenant sorunsuz çalışır)

```bash
# Lokalde (D:\restoran-pos-v5, main = ae5774d):
GIT_SSH_COMMAND="ssh -i ~/.ssh/restoran_pos_ed25519" git push prod main

# Sunucuda:
cd /opt/restoran-pos
git -C /opt/restoran-pos remote get-url origin   # → /opt/git/restoran-pos.git (GitHub DEĞİL)
git pull origin main
pnpm install --frozen-lockfile \
  --filter "@restoran-pos/api..." --filter "@restoran-pos/db..." --filter "@restoran-pos/web..."
pnpm --filter @restoran-pos/shared-types build   # ŞART (dist-main; atlanırsa ERR_MODULE_NOT_FOUND)
pm2 restart pos-api --time
```
**pm2 restart = M4 boot-assertion çalışır:** prod'da app_tenant (NOBYPASSRLS, non-superuser) doğrular,
değilse `process.exit(1)` (crash-loop). ADIM 0(b) app_tenant teyit ettiği için geçer. **Hemen doğrula:**
```bash
pm2 ls                                       # pos-api ONLINE (restart-loop YOK)
pm2 logs pos-api --lines 20 --nostream       # "exit(1)" / bypassrls hatası OLMAMALI
curl -s https://restoranpos.org/api/health   # {"status":"ok"}
```
⚠️ Crash-loop varsa: DATABASE_URL app_tenant değil → düzelt + restart. RLS henüz kapalı, geri dönüş kolay.

## ADIM 5 — RLS migration'larını koş (054-057) — yeni app artık context sağlıyor

```bash
cd /opt/restoran-pos && source /root/pos-secrets.env
DATABASE_URL="postgresql://migrator:${PG_MIGRATOR_PASSWORD}@127.0.0.1:5432/pos_prod" \
  ./packages/db/node_modules/.bin/node-pg-migrate -m packages/db/migrations up
#   → 054,055,056,057 uygulanır. Her biri kısa ACCESS EXCLUSIVE lock (<1sn/tablo), satır rewrite YOK.
#   (N1) Eşzamanlı uzun bir transaction ALTER'ı kuyruğa sokup yeni sorguları BLOKLAYABİLİR → yoğun-saat
#   dışı (zaten kural). İstenirse ekstra güvence: migration ÖNCESİ ayrı bir psql oturumunda beklemede uzun
#   txn olmadığını gör (`SELECT pid,state,query_start FROM pg_stat_activity WHERE state<>'idle' ORDER BY query_start;`).
```
Bu noktada RLS 6 tabloda AKTİF (tables/areas/orders/order_items/payments/payment_items); canlı app
`withTenant` ile context veriyor → operasyon kesintisiz. **API RESTART GEREKMEZ** (migration şema, kod değil).

## ADIM 6 — Doğrulama + canlı smoke

```bash
# (a) RLS gerçekten ısırıyor mu — app_tenant NOBYPASSRLS teyidi
sudo -u postgres psql -d pos_prod -tAc \
  "SELECT relname, relforcerowsecurity FROM pg_class \
   WHERE relname IN ('orders','order_items','payments','payment_items','tables','areas') ORDER BY 1;"
#   → altısı da force=t

# (b) Uygulama sağlığı
curl -s https://restoranpos.org/api/health
curl -s -o /dev/null -w "%{http_code}\n" https://restoranpos.org/
pm2 ls   # online, restart sayısı beklenen (yeni tabana not düş)
```
**Canlı smoke ([USER], gerçek cihaz/web) — 6 RLS-tablosunun HEPSİ yaz+oku (W2):** sekans güvenliği
`withTenant` kapsam-tamlığına bağlı; herhangi bir sarılmamış canlı yol ADIM 5 sonrası 0-satır/500 verir
(önceki `bulkDelete` HIGH tam bu sınıftı). Açıkça sına:
- **`tables`+`areas`:** masa listesi/board görünüyor · **masa aç** (yeni adisyon) · masa taşı/bölge oku.
- **`orders`+`order_items`:** açık adisyonlar görünüyor · **yeni sipariş** + kalem ekle · mutfak fişi.
- **`payments`+`payment_items`:** **ödeme al** (kasa fişi) · split ödeme · rapor (bugünkü ciro/kapanan siparişler).

**Hepsi VERİ DÖNÜYOR + yazma başarılıysa** RLS + withTenant uçtan uca çalışıyor. Herhangi biri boş/500 → o yol
sarılmamış → rollback (RLS DISABLE) + o call-site'ı withTenant'a sar (ayrı fix PR).

## 🔻 ROLLBACK (restoran kırılırsa — HIZLI, redeploy'suz)

RLS'i anında kapat (yeni app'in `withTenant`'ı tekrar zararsız olur; kod geri alınmaz):
```bash
sudo -u postgres psql -d pos_prod <<'SQL'
ALTER TABLE public.payments      NO FORCE ROW LEVEL SECURITY; ALTER TABLE public.payments      DISABLE ROW LEVEL SECURITY;
ALTER TABLE public.payment_items NO FORCE ROW LEVEL SECURITY; ALTER TABLE public.payment_items DISABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_items   NO FORCE ROW LEVEL SECURITY; ALTER TABLE public.order_items   DISABLE ROW LEVEL SECURITY;
ALTER TABLE public.orders        NO FORCE ROW LEVEL SECURITY; ALTER TABLE public.orders        DISABLE ROW LEVEL SECURITY;
ALTER TABLE public.areas         NO FORCE ROW LEVEL SECURITY; ALTER TABLE public.areas         DISABLE ROW LEVEL SECURITY;
ALTER TABLE public.tables        NO FORCE ROW LEVEL SECURITY; ALTER TABLE public.tables        DISABLE ROW LEVEL SECURITY;
SQL
```
`migrator BYPASSRLS` + policy'ler kalır (zararsız, forward-only §15); yeniden denenebilir. Kod-rollback
gerekirse ayrı: önceki tag'e `git push prod` + restart (ama RLS-off yeni kod zaten çalışır, gerekmez).

## Sıra özeti (tek bakış)
0. Pre-flight (head=053? app_tenant?) → 1. Yedek → 2. `migrator BYPASSRLS` (superuser) →
3. *(koşullu)* non-RLS migrate → 4. **kod push+build+restart (M4 geçer, RLS kapalı)** →
5. **RLS migrate 054-057** → 6. doğrula+smoke. Kırılırsa: RLS DISABLE (yukarı).

## F4 fazları — aynı reçete, kısaltılmış hâli

F1-F3c'den sonra gelen her faz **tek bir RLS migration'ı + önceden merge edilmiş kod**
demektir. Kod zaten canlı olduğu için yukarıdaki ADIM 4 (kod canlı et) ile ADIM 5
(RLS migration) **aynı deploy'da sırayla** koşar; sıra DEĞİŞMEZ (önce kod, sonra RLS).

| Faz | Migration | Tablolar | Prod durumu |
|---|---|---|---|
| F4a | 058 | order_item_attributes, order_item_batches, order_no_counters, call_logs | ✅ canlı (S128) |
| F4b | 059 | products, product_variants, product_attribute_groups, categories, category_attribute_groups, attribute_groups, attribute_options | ✅ canlı (S128) |
| F4c | 060 | customers, customer_phones, customer_addresses | ✅ canlı (S130) |
| F4d-1 | 061 | tenant_settings | ✅ canlı (S131) |
| F4d-2 | 062 | print_jobs | ✅ canlı (S134) |
| **audit_logs** (son data-fazı) | 063 | audit_logs | ✅ **canlı (S134)** — data-fazları BİTTİ, 23 tablo |

**S131 notu — F4d-1 indi, 21 tablo force-RLS.** Bu fazda deploy'a **web build de** dahil
edildi (aynı dalgada `apps/web` değişikliği vardı; web statik `dist`'ten servis ediliyor →
`pnpm --filter @restoran-pos/web build` atlanırsa değişiklik canlıya ÇIKMAZ).

⚠️ **Migration 061 başlığındaki "servis kapalıyken" uyarısı DOĞRU SIRADA GEREKSİZDİR.**
Uyarı, `migration → restart` sırasını varsayıyordu: o sırada eski kod (withTenant'sız) RLS ile
karşılaşır ve defansif default'lara düşerek **sessizce** yanlış rapor penceresi üretir. Ama
runbook'un kilitli sırası **kod ÖNCE, RLS SONRA** olduğu için yeni kod migration'dan önce
canlıdır → eski-kod×RLS penceresi HİÇ OLUŞMAZ. Kalan tek kesinti `pm2 restart`'ın birkaç
saniyesidir (her deploy'da olan). S131'de bu sırayla indi, kesinti/hata gözlenmedi.

**S130 notu — kısaltılmış sıra üçüncü kez birebir çalıştı; canlı smoke ([USER]: müşteri
araması + paket sipariş) TEMİZ.** F4c'de ADIM 2/3 atlandı
(`migrator` BYPASSRLS S128'den kalıcı, head tam bir önceki). Deploy sonrası prod'da
**20 tablo** force-RLS. Server-side smoke: context'le 1667/1207/144 satır, context'siz 0.

**⚠️ Araç tuzağı (S128+S130'da ısırdı):** iç-içe `ssh '... psql -tAc "..."'` alıntıları
PG'ye identifier olarak gidiyor (`column "|" does not exist`) — sorgu sessizce DÜŞER, adım
atlanmış görünür. Doğrusu: `ssh host 'bash -s' <<'EOF'` + SQL'i ayrı tek-alıntı heredoc'la
besle, parametreyi `psql -v tid="$TID"` + `:'tid'` ile geçir.

**Kısaltılmış sıra (F4a/F4b'de iki kez denenmiş):**
1. Pre-flight (salt-okuma): migration head bir öncekinde mi · API rolü `app_tenant` mı ·
   `migrator` BYPASSRLS mi · yeni tabloların app_tenant DML yetkisi tam mı (t|t|t|t) · health ok mu
2. Yedek (`Result=success`)
3. `git push prod main` → sunucuda pull + `shared-types` build + `pm2 restart pos-api`
   → boot log'unda **`M4 OK: DB rolü NOBYPASSRLS`** görülmeli
4. N1 guard (uzun txn yok) → `migrate` → yeni tablolarda `force=t enable=t` teyidi
   (sorguya **`relkind='r'` + `nspname='public'`** koy — S128'de filtresiz sorgu sahte satır verdi)
5. Server-side smoke: app_tenant + gerçek tenant context ile ilgili tablolardan okuma
   **non-zero** dönmeli (sıfır = context kopuk) + prod log'da RLS hatası taraması
6. Rollback (gerekirse): o fazın tablolarında `NO FORCE` + `DISABLE` — migration başlığında hazır

### ⚠️ F4c'ye özel — RESTORAN KAPALIYKEN KOŞ (✅ S130'da uygulandı)

F4c müşteri tablolarını kilitler. Migration ile restart arasındaki **saniyeler** içinde
eski kod (withTenant'sız) müşteri tablolarını **sıfır satır** görür. Pratik sonucu:
müşteri listesi/arama boş, **paket siparişte `CUSTOMER_NOT_FOUND`**, arayan popup'ı isimsiz.
Veri bozulmaz, hatalar gürültülüdür, ama akşam servisinde bu birkaç saniye bile kabul edilemez.

- **Servis kapalıyken** koş (F4b 17:28'de indi; F4c için gün sonu).
- Migration→restart arasını minimize et; ikisini ardışık tek oturumda yap.
- Kâğıt fişler bu pencereden ETKİLENMEZ (`enqueuePackingJob` zaten sipariş tx'inin
  context'ini miras alıyor) — kuryenin adresi kâğıttan düşmez.
- Deploy sonrası smoke: bir **müşteri araması** + bir **paket sipariş** (ikisi de F4c'nin
  kırabileceği iki yol).
- Ayrıca: `scripts/import-v3-customers.ts` artık `withTenant` altında koşuyor; app_tenant
  DATABASE_URL ile çalıştırmak güvenli (F4c öncesinde RLS ile çakışırdı).

## Bilinen sınırlar / notlar
- **Deploy borcu SIFIR (S134):** F1→`audit_logs` **hepsi prod'da**, **23 tablo force-RLS**, RLS **data-fazları BİTTİ**. Kalan yalnız F4e (`agents`/`users`/`refresh_tokens`, login-resolution ADR'si).

#### audit_logs deploy koşum kaydı (2026-09-29 13:11-13:30 UTC / 16:11-16:30 TR)

Sapmalı sıra (K7) **birebir çalıştı**: `pg-backup` ✅ → **rol** (`ALTER ROLE cron_purger LOGIN PASSWORD … CONNECTION LIMIT 4`, parola sunucuda `openssl rand -hex 24` ile üretilip `/etc/restoran-pos/api.env` + `/root/pos-secrets.env`'e yazıldı, ekrana hiç basılmadı) → **gerçek bağlantı testi** (`current_user=cron_purger` — `pg_hba` teyidi, runbook'ta olmayan ama kritik adım) → `git push prod` (`326a3af`→`6d8a03f`) → pull+install+`shared-types build`+`pm2 restart` → **M4 OK ve M5 OK ikisi de** → N1 guard `0` → mig 063 (`PGOPTIONS='-c lock_timeout=3s'`) → doğrulama.

Kanıt: force-RLS **22→23** · policy'ler `cmd=INSERT` + `cmd=SELECT` (UPDATE/DELETE **yok**) · GRANT `audit_I:true tenants_S:true` · smoke **context'siz 0 / context ile 11.246** · **app_tenant DELETE → 0 satır** (denetim izi korunuyor) · health ok · nginx'te migration sonrası **0 adet 500**.

**Uçtan uca canlı kanıt (gerçek trafik):** 13:25:51'de `order.paid` + `order.takeaway_stage_changed` ×2 audit satırı RLS altında yazıldı.

⚠️ **Kalan izleme:** o üç satır "miras yoluyla güvenli" (F3a) gruptandı. Bu PR'da **yeni sarılan** 15 yol canlıda henüz tetiklenmedi → ilk kullanımda izlenmeli: müşteri kaydı/telefon/adres (9) · kullanıcı yönetimi (4) · yazıcı ayarı (1) · **rapor CSV indirme** (1) · denetim günlüğü ekranı (okuma). Herhangi biri **500** verirse o sarım eksik demektir → rollback + fix.

### ⚠️ audit_logs son-fazı — SIRA FARKLI (ADR-041 Amd5 K7)

Bu faz kısaltılmış reçeteyi **izlemez**; normal sıra "kod ÖNCE, RLS SONRA"dır, burada **rol adımı en BAŞA** girer:

| # | Adım | Neden bu sırada |
|---|---|---|
| 1 | **superuser:** `ALTER ROLE cron_purger LOGIN PASSWORD '<vault>' CONNECTION LIMIT 2;` | Rol `000_init:23`'te `BYPASSRLS NOLOGIN`; eksik olan yalnız LOGIN+parola. Reçete: `deploy.md §6.1.1` |
| 2 | `CRON_DATABASE_URL` API env'ine (`cron_purger` ile) | K2: yeni kod bu env olmadan prod'da **AÇILMAZ** (fail-fast) |
| 3 | kod deploy + `pnpm install` + `shared-types build` + `pm2 restart` | Log'da **İKİ** satır beklenir: `M4 OK: NOBYPASSRLS` **ve** `M5 OK: cron bağlantısı BYPASSRLS` |
| 4 | migration **063** — ⚠️ `SET lock_timeout='3s'` ile koş | GRANT'ler burada gelir (`audit_logs` INSERT + `tenants` SELECT) |
| 5 | doğrulama + canlı smoke | aşağıda |

**Neden 1-2 koddan önce:** K2 gereği `CRON_DATABASE_URL` yoksa prod'da `throw` → API açılmaz. Rol/env hazır olmadan kod deploy edilirse servis düşer.

⚠️ **`lock_timeout` — bu fazda emsalden farklı öneri (migration-guard CONCERN-2).** Migration tamamen katalog işlemi (satır rewrite yok, 11.478 satır süreyi etkilemez), ama aldığı kilit `ACCESS EXCLUSIVE` ve `audit_logs` projenin **en sıcak yazma yolu** — her mutasyon oraya bir INSERT atıyor. Uzun süren bir transaction varsa migration kuyruğa girer ve **arkasında tüm audit INSERT'lerini, dolayısıyla tüm mutasyonları** bekletir. 054-062'nin hiçbiri `lock_timeout` kullanmadı (emsal), ama burada risk daha yüksek:
```bash
DATABASE_URL="postgresql://migrator:${PG_MIGRATOR_PASSWORD}@127.0.0.1:5432/pos_prod" \
  PGOPTIONS='-c lock_timeout=3s' ./packages/db/node_modules/.bin/node-pg-migrate -m packages/db/migrations up
```
Takılırsa migration temiz düşer (uygulama donmaz) → uzun txn'i bul, tekrar koş.

**Risk profili — F4d-2'nin TERSİ ama tam değil:**
- **Gürültülü (baskın):** eksik bir sarım → audit INSERT'i policy'ye takılır → **500**. Müşteri CRUD (9 site), kullanıcı yönetimi (4), yazıcı ayarı (1), **tüm rapor CSV'leri** (1) anında durur. Veri kaybı YOK (audit mutasyonla aynı tx → 500 = tam rollback). Mevcut Sentry RLS alarmı bunu yakalar.
- **Sessiz (dört yol):** `customer.history_viewed` (yanıt sonrası + try/catch → **KVKK PII-okuma izi** kaybolur) · üç cron self-audit (try/catch) · denetim ekranı okuması (0 satır + HTTP **200** → ekran sessizce boşalır). Bunları alarm yakalamaz → smoke'ta elle bakılmalı.

⚠️ **Yoğun saat DIŞI ŞART** (500 riski müşteri CRUD'unu durdurur).

**Acil rollback:** `ALTER TABLE public.audit_logs NO FORCE ROW LEVEL SECURITY; ALTER TABLE public.audit_logs DISABLE ROW LEVEL SECURITY;` — GRANT'ler ve `cron_purger` LOGIN geri alınmaz (zararsız); yeni kodun sarımları RLS kapalıyken de doğru çalışır.

**Deploy sonrası doğrulama:**
```bash
# (a) 23 tablo force-RLS + policy'ler komut-spesifik olmalı
sudo -u postgres psql -d pos_prod -tAc "select count(*) from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relforcerowsecurity"
sudo -u postgres psql -d pos_prod -tAc "select policyname||' cmd='||cmd from pg_policies where tablename='audit_logs' order by 1"
#   → audit_logs_tenant_insert cmd=INSERT · audit_logs_tenant_select cmd=SELECT (UPDATE/DELETE policy YOK)
# (b) GRANT'ler
sudo -u postgres psql -d pos_prod -tAc "select 'audit_I:'||has_table_privilege('cron_purger','public.audit_logs','INSERT')||' tenants_S:'||has_table_privilege('cron_purger','public.tenants','SELECT')"
# (c) M4+M5 birlikte
pm2 logs pos-api --lines 40 --nostream | grep -E "M4 OK|M5 OK|M5 FAIL"
```
**Canlı smoke [USER]:** müşteri kaydı ekle/güncelle · kullanıcı ekle · bir rapor CSV indir · **denetim günlüğü ekranını aç (BOŞ OLMAMALI)** → hepsi 500 vermemeli. Ertesi gün: `audit.purge` event'i **üç task için** yazılmış olmalı (`deleted_count` baseline: `print_jobs` ~200, `call_logs` ~20, `audit_logs` 0 — 2 yıl retention, ilk gerçek silme 2028'de).
- `repositories/{payments,orders}.ts create()` test-only own-tx footgun (route'a bağlanırsa withTenant şart) — prod riski yok (route yok).
- **F4d-1 (tenant_settings) CANLI (S131).** Kalan: F4d-2 (print_jobs, mig 062 — kod hazır, prod'a inmedi) ve audit_logs son-fazı (henüz yazılmadı).

### F4d-2 (print_jobs) — ✅ CANLI (S134, 2026-09-29 11:10 TR)

Kısaltılmış sıra **dördüncü kez birebir** çalıştı. Koşum kaydı:
`pg-backup` (Result=success) → `git push prod main` (13408dd→326a3af) → sunucuda pull +
`pnpm install` + `shared-types build` + `pm2 restart` → **M4 OK: NOBYPASSRLS** → mig 062 → doğrulama.
ADIM 2/3 atlandı (migrator BYPASSRLS kalıcı, head tam bir önceki = 061). `apps/web` bu dalgada
değişmediği için **web build gerekmedi** (git diff ile teyit edildi).

Doğrulama kanıtı: force-RLS tablo sayısı **21→22** · `print_jobs` `t|t` ·
**app_tenant context'siz `0` / context ile `2495`** · `/api/health` ok · web 200 ·
pm2 online, restart-loop yok · migration sonrası hata log'u YOK ·
üç agent (IZGARA/FIRIN/KASA) poll ediyor, `204` (kuyruk boş — beklenen).

⚠️ **`204` tek başına kanıt DEĞİL** — sarım eksik olsaydı da 204 dönerdi (sessiz-bozulma sınıfı,
Amd4 K5). Claim yolunun uçtan uca kanıtı **gerçek fiş baskısıdır** → [USER] smoke.

✅ **[USER] SMOKE TAMAM (2026-09-29 11:20 TR):** paket siparişinde mutfak + kasa fişi ikisi de
doğru bastı. DB teyidi: ilgili job'lar `success` ve **`attempts: 0`** — attempt sıfır olması
result handler sarımının kanıtıdır (kırık olsaydı 404 → `printing` → 90 s reclaim → attempts
artar → aynı fiş ikinci kez basılır). Yazıcı ekranı `0 bekliyor / 0 başarısız` gösterdi; bu
**doğru** — süperuser sorgusu da `queued/retry/failed = 0` verdi.

> **🔎 Sonraki faz için not — `0/0` çift anlamlıdır.** Kuyruk derinliğinin sıfır görünmesi hem
> "sağlıklı boş kuyruk" hem "RLS kırık, satırlar görünmüyor" durumunda aynıdır. Ayırt etmenin
> tek yolu süperuser (RLS-bypass) sorgusuyla gerçek sayıyı karşılaştırmaktır:
> `sudo -u postgres psql -d pos_prod -tAc "select count(*) from print_jobs where status in ('queued','retry','failed')"`
> İki değer uyuşuyorsa ekran doğrudur. Aynı mantık `attempts` için de geçerli: canlıda result
> yolunun kanıtı `attempts` sütununun ARTMAMASIDIR.

#### Deploy notları (ADR-041 Amd4)

- **Yeni rol / parola / env adımı YOK.** `cron_purger` bu fazın kapsamı DIŞI (Amd4 K1): `print_jobs`
  purge'ünde `tenant_id IS NULL` pass'i yok (`cron/ttl-cleanup.ts:20`) → per-tenant, `withTenant`
  yeter. `CRON_DATABASE_URL`'i hiçbir kod okumuyor. Amd3'ün "F4d ön-görüsü" bu kararla geri alındı.
  cron_purger, gerçekten NULL-tenant yazan `audit_logs` son-fazına kalır.
- **Kilitli sıra (kod ÖNCE, RLS SONRA) bu fazda da geçerli** → eski-kod×RLS penceresi oluşmaz.
  Sıra bozulur da migration kod'dan önce koşarsa: baskı durur ve **sessizdir** (agent 204 alır,
  hata/log yok). ✅ **Fiş KAYBI olmaz** — job'lar `queued` kalır, doğru kod canlıya geçince basılır.
  Yine de yoğun saat dışı koş.
- **Web build gerekmez** — bu dilimde `apps/web` değişmedi.
- **Acil rollback** (baskı durursa): `ALTER TABLE public.print_jobs NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE public.print_jobs DISABLE ROW LEVEL SECURITY;` — yeni kodun sarımları RLS kapalıyken
  zararsızdır.
- **Deploy sonrası smoke [USER]:** gerçek fiş baskısı (mutfak + paket) + yazıcı yönetim ekranında
  kuyruk derinliğinin 0/0 DEĞİL gerçek değer gösterdiği + ertesi gün cron'un `audit.purge`
  event'inde `table:'print_jobs'` için `deleted_count > 0` yazdığı.
- **Sentry alarmı (Amd4 K6) — ✅ KODLANDI (S134, ADR-041 Amd6).** Mevcut RLS-regresyon alarmı bu
  fazı kaçırıyordu (204 ve `deleted_count:0` sağlıklı yanıt desenleri) ve Sentry yalnız
  **exception** görüyor — sessiz bozulmada fırlatılan hata olmadığı için Sentry'ye hiçbir şey
  ulaşmıyordu. Çözüm bir Sentry kuralı değil, **kod**: `apps/api/src/cron/retention-watchdog.ts`
  her gün **09:00**'da gece cron'unun üç task'ının `audit.purge` izlerini doğrular ve bulguyu
  `captureError(new Error(...))` ile Sentry'ye + `logger.error` ile log'a yazar.
  - **Alarm ürettiği durumlar:** bir task 26 saattir iz bırakmamış (cron koşmadı / self-audit
    sessizce başarısız) · `print_jobs` veya `call_logs` için `deleted_count: 0`.
  - ⚠️ **`audit_logs` için `deleted_count: 0` BİLEREK alarm üretmez** — retention 2 yıl, en eski
    kayıt 2026-07-04, yani ilk gerçek silme 2028'de; 0 dönmesi sağlıklıdır. Bu istisna olmadan
    watchdog her gün yanlış alarm çalar ve asıl sinyali gömerdi. **2028 civarında gözden geçir.**
  - ⚠️ **Amd4 K6'nın (a) maddesi (sürekli 204 + kuyrukta queued) BİLİNÇLİ OLARAK YAPILMADI**
    (Amd6 K6): baskının durması operasyonel olarak sessiz değildir — mutfak fişi gelmezse aşçı
    saniyeler içinde fark eder ve yazıcı yönetim ekranı kuyruğu zaten gösterir (ADR-032 Amd2);
    üstelik yazıcı kağıdı bitince de tetiklenip yanlış-pozitif üretirdi. Açık borç olarak
    taşınmıyor, kapatılmış sayılıyor.
  - ⚠️ **KAPSAMIN SINIRI:** watchdog "cron koştu ama task'ı sessizce başarısız oldu mu" sorusunu
    çözer; **"cron süreci yaşıyor mu" sorusunu ÇÖZMEZ.** Scheduler ölürse (süreç çökmesi,
    `DISABLE_CRON=1`, `CRON_DATABASE_URL` yok) watchdog da ölür ve sessizlik geri döner —
    bunu kapatmak harici bir uptime monitörü ister (kapsam dışı, bilinçli kalıntı).
  - Watchdog `cron_purger` pool'unu **zorunlu** kullanır: izler `tenant_id IS NULL` ve mig 063'ün
    SELECT policy'si NULL'ı dışlıyor → `app_tenant` ile koşulsa izleri hiç göremez ve her gün üç
    yanlış alarm üretirdi (testle kayda geçti).
  - 🆕 **S136 — izlenen task sayısı ÜÇ değil DÖRT** (`refresh_tokens` eklendi, aşağıdaki
    "Retention ek dilimi" bölümü). Yanlış pool artık günde **dört** yanlış event demek;
    `refresh_tokens` için `deleted_count: 0` **alarm üretir** (muaf değil) — ama bir **oracle**
    ile kapılanır: alarm ancak "0 işlendi" VE "aynı yüklemle hâlâ bekleyen satır var" ise çalar
    (yanlış-pozitif "yapacak iş yoktu" senaryosu susturulur).

---

### Retention ek dilimi (S136, 2026-10-07) — `refresh_tokens` 37 gün ANONİMLEŞTİRME · mig 066 + 067

> RLS kampanyasının parçası DEĞİL; buraya konuyor çünkü gece retention cron'unu ve
> `cron_purger` rolünü doğrudan etkiliyor ve smoke'u yukarıdaki §F4d-2 ile aynı yerden yapılıyor.

- **Ne:** `apps/api/src/cron/ttl-cleanup.ts` → **dördüncü** task `purgeRefreshTokens`
  (`expires_at < now() - 7 gün`; refresh TTL 30 gün + 7 gün pay = migration `002:16`'da **beyan
  edilmiş** 37 gün). KVKK boşluğuydu: politika yazılı, kod yoktu.
- 🔴 **DİKKAT — BU TASK SATIR SİLMEZ.** Diğer üç task'ın aksine `UPDATE` koşar:
  `ip_address`, `user_agent`, `device_label` → `NULL`. `token_hash`/`family_id`/`revoked_at`
  süresiz KALIR. Gerekçe: silme, sliding TTL yüzünden hâlâ canlı bir ailenin eski atasını yok
  ederek reuse-detection'ın "aileyi iptal et + `logger.warn`" yolunu kaybediyordu (güvenlik
  denetimi bulgusu; ayrıntı `docs/compliance/kvkk-data-inventory.md` §5).
  **Operasyonel sonuç:** `refresh_tokens` satır sayısı deploy'dan sonra **AZALMAZ**. "Sayı
  düşmedi, retention çalışmadı" diye okuma — doğru kontrol satır sayısı değil, `ip_address IS
  NOT NULL` sayısıdır (aşağıdaki smoke).
- **GRANT adımı VAR (yeni) ama rol/parola/env adımı YOK.** Migration **067** `cron_purger`'a
  `GRANT UPDATE (ip_address, user_agent, device_label) ON refresh_tokens` verir —
  **kolon-seviyesi**, tablo geneli UPDATE **değil** (rol BYPASSRLS olduğu için kalan tek savunma
  GRANT'tir; `token_hash`/`revoked_at`/`expires_at` UPDATE'i `42501` ile reddedilir, ampirik
  doğrulandı). `GRANT SELECT, DELETE` mig `002:44`'ten beri duruyordu.
- **SIRA (bağlayıcı): migration 067 ÖNCE, kod SONRA.** Ters sırada task her gece `42501`
  (`permission denied for table refresh_tokens`) alır, `try/catch` yutar ve watchdog ertesi sabah
  alarm çalar. **Veri kaybı veya oturum düşmesi OLMAZ.** (mig 066 için sıra serbesttir, aşağı bkz.)
- **mig 066 — artık ÖN KOŞUL DEĞİL, savunmacı.** `parent_id` self-FK'sini `NO ACTION` →
  `ON DELETE SET NULL` çeviriyor + partial index ekliyor. İlk yazımda retention'ın ön koşuluydu
  (silme, zincirin sınır linkinde `23503` veriyordu); **anonimleştirme hiçbir satır silmediği için
  o gerekçe düştü.** Ampirik ölçüm (pos_test): bugün tetiklenen iki silme yolu —
  `deleteAllForUser` (parola sıfırlama) ve `DELETE FROM users` (CASCADE) — 066 OLMADAN da
  **hatasız** çalışıyor (`NO ACTION` ifade sonunda denetlenir, ikisi de aileyi bütün olarak siler).
  Yani 066 bugün ölçülebilir bir bozukluğu düzeltmiyor; ileride kısmî bir silme yolu eklenirse
  işe yarar. 🔒 **Kilit: `AccessExclusiveLock`** — `DROP CONSTRAINT`'ten gelir ve commit'e kadar
  tutulur, yani **SELECT'leri de bloklar** (login/refresh/logout okumaları dahil). Tarama maliyeti
  önemsiz (~4.4k satır, ms); gerçek risk **kuyruklanmadır**. `lock_timeout='3s'` yalnız kilidi
  *edinmeyi* sınırlar → kuyrukta bekleyen istek en kötü ~3 sn stall olur. **Yoğun saat dışında
  koş.** Düşük riskli olduğu için ertelenebilir; ertelemek retention'ı KIRMAZ.
- **mig 067 kilidi önemsiz:** `GRANT` yalnız ACL günceller, tabloyu taramaz, okuma/yazmayı
  bloklamaz (<1 ms). Yoğun saatte koşulabilir.
- **İlk koşum:** prod'da birikmiş geçmiş anonimleştirilecek. ⚠️ **Hacim beklenenden DÜŞÜK:**
  rotasyon satırları IP/UA **taşımaz** (yalnız login satırı taşır — `auth/refresh.ts:284-292`),
  dolayısıyla etkilenecek satır sayısı ≈ *37 günden eski login sayısı*, 2026-10-07 ölçümündeki
  4434 satırın çok altında. `BATCH_LIMIT=10000` altında → tek batch. **Geri alınamaz** (NULL'lanan
  IP/UA/device geri gelmez) ama **satır kaybı yoktur**.
- **Deploy ÖNCESİ sayım (prod, salt-okunur — ilk koşumun etkisini ölçmek için):**
  ```sql
  SELECT count(*) AS etkilenecek
    FROM refresh_tokens
   WHERE expires_at < now() - interval '7 days'
     AND (ip_address IS NOT NULL OR user_agent IS NOT NULL OR device_label IS NOT NULL);
> ⚠️ **Mig 081'den (2026-12-23) sonra geçersiz:** bu yabancı anahtarın adı değişti (`refresh_tokens_parent_id_tenant_id_fkey`); aşağıdaki komut "does not exist" verir.

  ```
  Ertesi gün `audit.purge` izindeki `deleted_count` bu sayıya EŞİT olmalı.
- **Acil rollback (mig 067):** `REVOKE UPDATE (ip_address, user_agent, device_label) ON
  public.refresh_tokens FROM cron_purger;` → retention tekrar kırılır (sessiz DEĞİL: watchdog
  alarm çalar). ⚠️ Geriye dönük veri KURTARMAZ.
- **Acil rollback (mig 066):** `ALTER TABLE public.refresh_tokens DROP CONSTRAINT
  refresh_tokens_parent_id_fkey; ALTER TABLE public.refresh_tokens ADD CONSTRAINT
  refresh_tokens_parent_id_fkey FOREIGN KEY (parent_id) REFERENCES refresh_tokens(id);`
  → bugün gözlenebilir etkisi YOK (yukarıdaki ampirik ölçüm).
- **Deploy sonrası smoke [USER]:** (a) **gerçek bir giriş + sayfa yenileme (refresh rotasyonu) +
  çıkış** — oturum akışı bozulmamalı (mig 066 bu tabloya DDL uyguluyor); (b) ertesi gün
  `audit.purge` izinde `table:'refresh_tokens'` için `deleted_count > 0` **ve**
  `operation:'anonymize'`; (c) doğru veri kontrolü — satır sayısı DEĞİL:
  ```sql
  SELECT count(*) FILTER (WHERE expires_at < now() - interval '7 days'
                            AND ip_address IS NOT NULL)  AS kalan_is,   -- 0 olmalı
         count(*)                                        AS satir_sayisi -- AZALMAZ
    FROM refresh_tokens;
  ```
  (d) **ikinci gece** `deleted_count` küçük bir sayıya düşmeli (yalnız o gün yaşlananlar) —
  aynı kalırsa guard yüklemi çalışmıyor demektir.

#### ✅ KOŞUM KAYDI — PROD'A İNDİ (S137, 2026-10-07 16:12 UTC / 19:12 TR)

Restoran **açıktı ama sakindi**; mig 066'nın `AccessExclusiveLock`'u bilinçli kabul edildi
(ürün sahibi kararı, kilit uyarısı önüne konarak). Fiilî sıra — **bu dalga RLS dalgalarının TERSİ**:

1. `pg-backup.service` → `Result=success`, `ExecMainStatus=0`
2. **N1 guard** (kilit öncesi zorunlu): aktif txn **0** · `idle in transaction` **0** ·
   `refresh_tokens` üzerinde kilit **yok** · `pos-api` online, restart sayacı **210** (baz)
3. `git push prod main` → `153a6b4..92272d0`
4. Sunucuda `git pull` + `pnpm install --frozen-lockfile` + `shared-types build` —
   🔑 **`pm2 restart` BİLİNÇLİ OLARAK ATLANDI**: kod diske iner, process eski kalır. "Migration
   ÖNCE, kod SONRA" mekanik olarak böyle uygulanır (pull tek başına hiçbir şeyi aktive etmez).
5. `PGOPTIONS='-c lock_timeout=3s'` + `node-pg-migrate up` → 066 **ve** 067 uygulandı,
   head `065` → **`067`**. Kuyruk/stall gözlenmedi.
6. **Restart ÖNCESİ şema doğrulaması (4/4 geçti):** (a) `cron_purger`'ın `refresh_tokens`
   UPDATE'i **tam üç kolon** (`ip_address`/`user_agent`/`device_label`); `token_hash`,
   `revoked_at`, `expires_at`, `revoked_reason` → yalnız SELECT. (b) tablo geneli yetkiler
   yalnız `DELETE, SELECT` — tablo-geneli UPDATE **yok**. (c) `refresh_tokens_parent_id_fkey`
   `confdeltype='n'` (SET NULL). (d) `relforcerowsecurity='t'` — RLS bozulmadı.
7. `pm2 restart pos-api` → restart **210→211** (tek restart, crash-loop YOK) ·
   **M4 OK + M5 OK + M6 OK** üçü de · `GET /api/health` → **200**
8. `ttl-cleanup` `0 30 3 * * *` (Europe/Istanbul) ve watchdog `0 0 9 * * *` yeniden kuruldu;
   watchdog artık **dört** tabloyu izliyor (`refresh_tokens` eklendi, kodda teyitli).

🔬 **AMPİRİK KANIT — gece koşumunu beklemeden alındı (sahte-yeşile karşı).**
Gerçek yüklem `cron_purger` rolü altında koşuldu ve **ROLLBACK** edildi (veri değişmedi):

| İddia | Ölçüm |
|---|---|
| Rol geçişi gerçekten oldu mu | `current_user=cron_purger` ✅ ([[feedback_verify_role_switch_with_current_user]]) |
| Task kaç satır işleyecek | **`UPDATE 36`** — deploy öncesi sayımla birebir |
| Daraltma bağlayıcı mı (negatif kontrol) | `UPDATE … SET token_hash` → **`ERROR: permission denied`** (`42501`) |
| Veri değişti mi | Hayır — ROLLBACK, sayım hâlâ 36 |

🔴 **HACİM BEKLENTİSİ ÇÜRÜDÜ — ÖLÇÜLDÜ, TAHMİN DEĞİL.** Deploy öncesi prod sayımı:
toplam **4483** satır · retention kapsamında (`expires_at < now()-7g`) **2596** · bunlardan
PII taşıyan, yani **gerçekten etkilenecek: 36** (%1.4). Önceki tahmin "~2572" idi.
Sebep yapısal ve biliniyordu — rotasyon satırları IP/UA **taşımaz**, yalnız login satırı taşır
(`auth/refresh.ts:284-292`) — ama **büyüklük mertebesi ilk kez ölçüldü**.
➜ **Operasyonel sonuç:** ertesi sabah `deleted_count` olarak **36** beklenir, 2572 değil.
Ayrıca kalan 2560 satır retention kapsamında olup **asla dokunulmayacak** (PII'leri yok) —
tablo büyümesi bundan ibaret, runbook'ta kabul edilmiş maliyet.

⏳ **Açık [USER] maddeleri:** (a) yukarıdaki smoke (a) — gerçek giriş + sayfa yenileme + çıkış;
(b) 2026-10-08 sabahı `audit.purge` izinde `deleted_count=36` + `operation:'anonymize'` ve
watchdog'un **dört** task'ı sağlıklı bulması.

---

### F4e-1 (agents) — ✅ CANLI (S135, 2026-10-06 06:20 UTC / 09:20 TR) — mig 064, ADR-041 Amd7

> Koşum kaydı: yedek (`pg-backup.service`, Result=success) → `git push prod main`
> (`527a7a3`→`5c9c169`) → pull + install + shared-types build + `pm2 restart` →
> **M4/M5/M6 yeşil** → mig 064 → doğrulama. ADIM 2/3 atlandı. `apps/web` ve
> `shared-types` değişmediği için o build'ler gerekmedi.
> Kanıt: force-RLS **23→24** · `agents` `t|t` · app_tenant context'siz `0` / context ile `4`
> (`current_user` teyitli) · health+web 200 · **[USER] kağıt fiş smoke'u TAMAM** ·
> `last_seen_at` üç agent'ta da ilerledi + `declared_kinds` doldu · `rowCount===0` alarmı **0** ·
> print_jobs 3 × `success`, hepsi **`attempts=0`**. Aşağıdaki plan referans olarak korunuyor.

**SIRA (kilitli): 1) kod deploy → 2) migration.** Ters sıra çalıştırılırsa her agent poll'ü
`401 AGENT_REVOKED` alır → **baskı durur**. Fiş KAYBI olmaz (job'lar `queued` bekler), ama
mutfak kör kalır. **Yoğun saat DIŞINDA** koş.

Yeni rol / parola / env / GRANT adımı **YOK** — `app_tenant`'ın `agents` üzerindeki
SELECT/INSERT/UPDATE/DELETE yetkileri mig 000'in default-ACL'inden zaten geliyor
(migration-geçmişinden prod-şekilli DB kurularak doğrulandı: 044'te postgres-sahipli tablo
sayısı = **27**, `deploy.md`'nin prod kaydıyla birebir). `cron_purger` `agents`'a hiç
dokunmuyor.

**Lock:** `ENABLE/FORCE ROW LEVEL SECURITY` yalnız metadata değiştirir (tablo yeniden
yazılmaz, prod'da 2-5 satır) ama `AccessExclusiveLock` alır. Gerçek risk **kuyruklanmadır**:
`agents` üzerinde açık bir transaction varsa sonraki her agent sorgusu bekleyen kilidin
arkasına dizilir. Migration `SET lock_timeout = '3s'` ile başlar — tetiklenirse migration
hızlı başarısız olur ve baskı yolu donmaz; tekrar dene.

**Doğrulama:**
- `select count(*) from pg_class where relforcerowsecurity` → **24** (23'ten)
- `agents` → `t|t`
- app_tenant context'siz `0` / context ile gerçek sayı
- ⚠️ **`204` kanıt DEĞİL** (S134 dersi) → **[USER] KAĞITTA fiş smoke'u** tek gerçek kanıt
- 🆕 Mig 064 sonrası **ilk poll penceresinde Sentry'ye `rowCount===0` alarmının GELMEMESİ**
  canlı teyit sinyalidir (ADR-041 Amd7 Düzeltme 1 (3b)). Alarm **gelirse** sarım eksik demektir
  → aşağıdaki acil rollback.

**🔻 ACİL ROLLBACK (baskı durursa — redeploy GEREKMEZ):**
```sql
ALTER TABLE public.agents NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.agents DISABLE ROW LEVEL SECURITY;
```
`migrator` BYPASSRLS'i geri ALINMAZ; diğer 23 tablo RLS'te açık kalır. Yeni kodun `withTenant`
sarımları RLS kapalıyken zararsızdır (GUC yazılır, policy yoktur) → kod geri alınmak zorunda
değildir. Geri alma ampirik olarak doğrulandı (063 durumuna temiz döndü).

---

### F4e-2 (users + refresh_tokens) — ⏳ DEPLOY BEKLİYOR (mig 065, ADR-041 Amd7) — **KAMPANYANIN SON FAZI**

**SIRA (kilitli): 1) kod deploy → 2) migration.** Ters sıra çalıştırılırsa eski kod
`findByEmail`/refresh rotasyonunu context'siz yapar → **hiç kimse giriş yapamaz** ve açık
tüm oturumlar bir sonraki refresh'te (access token TTL = **30 dk**) düşer. Bu, kampanyanın
**sırası bozulduğunda en sert etkiyi üreten** fazıdır: önceki fazlarda etki "baskı durur"du,
burada **giriş durur** — yani telefonla fiş bile bastıramazsın. **Yoğun saat DIŞINDA**,
tercihen restoran kapalıyken koş.

Yeni rol / parola / env / GRANT adımı **YOK**. Migration geçmişinden prod-şekilli DB
kurularak doğrulandı (`pos_test`'ten TEMPLATE klon, 064 → 065):
- `users` → app_tenant: SELECT/INSERT/UPDATE/DELETE (tablo `000_init.sql:147`, grant `:477`)
- `refresh_tokens` → app_tenant: SELECT/INSERT/UPDATE/DELETE (mig `002:43`)
- `refresh_tokens` → cron_purger: SELECT/DELETE (mig `002:44`) — `cron_purger` **BYPASSRLS**
  olduğu için policy onu durdurmaz (ampirik: context'siz 6 tenant'ın 6 satırını gördü ve sildi).
  `cron_purger`'ın `users` üzerinde yetkisi YOK (`42501 permission denied`).

**Lock:** `ENABLE/FORCE` yalnız metadata değiştirir (satır rewrite YOK; prod'da `users` 6 satır,
`refresh_tokens` ~9 aktif oturum). Çekişmesiz DDL ölçümü **~230 ms**. Migration
`SET lock_timeout = '3s'` ile başlar.

> **🔒 İKİ TABLO = İKİ AccessExclusiveLock, TEK TRANSACTION'DA** (node-pg-migrate her
> migration'ı BEGIN/COMMIT'e sarar) → iki kilit de COMMIT'e kadar birlikte tutulur.
> Denetimde (S135) migration `users` → `refresh_tokens` sırasındaydı, uygulamanın refresh
> rotasyonu ise `refresh_tokens` → `users` sırasında kilitliyor — **ters sıra** ve ampirik
> olarak `40P01 deadlock detected` üretildi (kurban non-deterministik: bir koşumda migration,
> bir koşumda **canlı refresh isteği** → o kullanıcı 500 alır).
> **✅ DÜZELTİLDİ:** mig 065'te bloklar takas edildi, artık sıra uygulamayla **aynı**
> (`refresh_tokens` önce, `users` sonra) ve aynı senaryoda ikisi de COMMIT ediyor.
> Migration dosyasındaki uyarı yorumu bu sırayı kilitler — **değiştirmeyin.**

**Migration ÖNCESİ ön-uçuş** (açık transaction varsa kilit kuyruklanır):
```sql
SELECT pid, state, xact_start, query FROM pg_stat_activity
 WHERE state <> 'idle' AND datname = 'pos_prod' ORDER BY xact_start;
```
`lock_timeout` tetiklenir veya deadlock çıkarsa migration'ı **aynen tekrar koş** —
idempotent (3 kez üst üste doğrulandı), yarım durum oluşmaz.

**Doğrulama:**
- `select count(*) from pg_class where relforcerowsecurity and relkind='r'` → **26** (24'ten)
- `users` → `t|t` · `refresh_tokens` → `t|t`
- app_tenant context'siz `0` / context ile gerçek sayı — **transaction içinde**
  `SET LOCAL ROLE` + `SELECT current_user` teyidi **ŞART** (transaction dışında sessizce etkisiz)
- ⚠️ **`200` kanıt DEĞİL** → **[USER] smoke zinciri, bu sırayla:**
  1. **Yeni giriş** (web) → başarılı
  2. **Sayfa yenileme** → refresh rotasyonu çalışıyor, oturum düşmüyor
  3. **`GET /users` listesi** → satırlar GÖRÜNÜYOR — ⚠️ bu fazın **TEK SESSİZ** sitesi:
     sarım eksikse `200 + boş dizi` döner, hata YOK → "kullanıcı yok" sanılır
  4. **Çıkış (logout)** → eski token artık kabul EDİLMİYOR
  5. **Mobil (garson) açılışı** → `/auth/me` 200
- Adım 1 veya 2 kırmızıysa **derhâl** aşağıdaki rollback.

**🔻 ACİL ROLLBACK (kimse giremiyorsa — redeploy GEREKMEZ):**
Bu fazda rollback **saniyeler içinde** uygulanabilir olmalı. Komutları deploy ÖNCESİ bir psql
oturumunda **hazır bekletin**:
```sql
ALTER TABLE public.refresh_tokens NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.refresh_tokens DISABLE ROW LEVEL SECURITY;
ALTER TABLE public.users NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.users DISABLE ROW LEVEL SECURITY;
```
Dört ifade ampirik doğrulandı (DB temiz 064'e döndü, 065 sonradan sorunsuz yeniden uygulandı).
`migrator` BYPASSRLS geri ALINMAZ; diğer 24 tablo RLS'te açık kalır. Yeni kodun `withTenant`
sarımları RLS kapalıyken zararsızdır (okunmayan bir GUC yazar) → **kod geri alınmak zorunda
değildir**, login/refresh derhâl düzelir.
✅ **VERİ KAYBI OLMAZ:** kullanıcı satırları ve token aileleri yerinde kalır; görünürlük kısıtı
kalkınca her şey geri gelir. Hiçbir oturum DB'den silinmez.

**Faz sonrası:** ADR-041'in **veri fazları TAMAMEN KAPANIR** (26 tablo force-RLS). RLS'siz
kalan iki tablo bilinçlidir: `pgmigrations` (altyapı) ve `tenants` (tenant kütüğü).
