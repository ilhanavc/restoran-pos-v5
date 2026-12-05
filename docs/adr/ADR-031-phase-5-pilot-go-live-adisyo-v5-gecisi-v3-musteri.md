## ADR-031 — Phase 5: Pilot Go-Live + Adisyo→v5 Geçişi + v3 Müşteri Verisi Taşıma

- **Durum**: Accepted (2026-07-04 — Session 81 kapsam röportajı; tüm kararlar kullanıcı-onaylı, kod YAZILMADI; her KOD işi sprint listesinde PR olarak planlandı, implementasyon taze oturumlara bırakıldı)
- **Tarih**: 2026-07-04 (Session 81)
- **Numara notu**: ADR-030 numarası **rezerv** — "Adisyon Aktar (kalem-düzeyi split/swap)", ADR-027 Faz B ailesi, v5.1 (decisions.md:10351/10395; active-plan.md). Bu ADR bir sonraki serbest numara olan **031**'i alır; boşluk drift değildir.
- **Bağlı ADR'lar / referanslar**:
  - ADR-010 §5 (Redis adapter trigger — decisions.md:5473-5475: single-instance kontratı; "tek PM2 worker, Redis adapter dep eklenmez"; trigger = >500 socket VEYA PM2 cluster >1 worker). **Pilot bu kontratı korur: TEK instance.**
  - ADR-001 §7.1 (`migrator` DELETE revoke → `docs/engineering/deploy-checklist.md` forward-ref'i — bu ADR ile `docs/ops/deploy.md`'ye taşınıp kapatılır, Karar 3) + §7.2 (`migrator` Credential Rotation — tasarım var, `rotate-migrator.yml` implemente EDİLMEDİ; bu ADR pilotta rotasyonu sunucu-taraflı manuel prosedüre indirir, Karar 3).
  - ADR-003 §14.1.B.3 (CREATE INDEX CONCURRENTLY enforcement tetikleyicisi — bu ADR ile go-live SONRASI ilk canlı-veri migration'ına eşlenir, Karar 12).
  - ADR-004 (Print Agent — MSI + TCP 9100 / USB transport + CP857 codepage); ADR-004 Amendment 2 (Manager UI Phase 4+ deferred — decisions.md:4534).
  - ADR-015 Karar 10 + Migration 026 (`business_day_cutoff_hour` DROP — head şemada `tenant_settings` yalnız `timezone`, Karar 4).
  - ADR-016 §11.1 (veresiye/balance kapsam dışı — v5.1) + KVKK raw_phone 30 gün retention + call_log maskeleme + `docs/compliance/kvkk-data-inventory.md` **planlandı ama YAZILMADI** (decisions.md:8550/8626/8694 — Karar 11).
  - ADR-022 M4 (code signing — v5.1); ADR-023 + `docs/ops/backup-strategy.md` §9 (6 açık sunucu ayağı — Karar 7); ADR-024 (audit event deseni).
  - Charter §Phase 5 (`docs/project-charter.md:194-201` — paralel-koşum varsayımı bu ADR ile GEÇERSİZ) + Başarı Kriterleri (`:121-136` — ölçülebilir performans/kullanılabilirlik kriterleri korunur, paralel-koşum kriteri revize edilir; Karar 10). Ürün Sınırı (CLAUDE.md core directive 6 — kapsam kilidi).

### Bağlam

**Neden karar gerekiyor:** Phase 0-4 tamamlandı (main `2f960b9` — Session 80 kapanışı #256; api suite ~627 PASS — *Doğrulanmamış*, bu oturumda koşulmadı; 0 açık PR). Sıradaki tek büyük iş = pilotu canlıya almak. Ancak charter'ın Phase 5 tanımı (`docs/project-charter.md:194-201`) bir varsayım üzerine kurulu: "v3 ana, v5 yedek, 2 hafta paralel koşum". **Bu varsayım GEÇERSİZ.**

**Kullanıcı kararı — mevcut durum gerçeği (Session 81):** Restoran ŞU ANDA **Adisyo** (ticari cloud POS) kullanıyor; **v3 kullanım dışı**. "v3 ana / v5 yedek paralel koşum" mümkün değil — geçiş bir **Adisyo→v5 doğrudan go-live**'dır. Bu ADR bu gerçeklik değişimini ve charter drift'ini kayda geçirir (charter `:194-201` metninin + `:124` paralel-koşum başarı kriterinin güncellenmesi ayrı docs işi olarak sprint listesindedir).

**Charter başarı kriterleri (Kodda tespit — `docs/project-charter.md:121-136`):** Aralığın İÇİNDE iki tür kriter var:
- **Ölçülebilir performans/kullanılabilirlik kriterleri (korunur):** web p95 < 200ms, mobil sipariş→mutfak < 2sn, günlük 8 saat çökme yok, ≥2 garson eşzamanlı, sipariş < 45sn (3-4 kalem), parçalı ödeme < 1dk, fiş Türkçe karakter doğru. Bunlar go/no-go kapısı olarak AYNEN korunur (Karar 10).
- **Paralel-koşum kriteri `:124` ("v5 2 hafta paralel çalıştıktan sonra v3 tamamen kaldırıldı") — REVİZE EDİLİR.** Bu, ADR'nin GEÇERSİZ ilan ettiği varsayımın kendisidir; go/no-go'dan düşürülür ve `:194-201` ile birlikte Adisyo gerçekliğine göre yeniden yazılır (eşdeğer güvenlik ağı = Adisyo aboneliği 2-4 hafta açık, Karar 10). `:126` (Print Agent ayrı-sürümleme) geçerlidir ama go-live anında değil, ilk güncelleme yaşandığında doğrulanabilir — go/no-go dışı, DoD sonrası izlenir.

**Phase 0-4 hazırlık envanteri (Kodda tespit):**
- Migration dizini `packages/db/migrations/` — 41 dosya, son numara 043; forward-only (ADR-003). Prod fresh install = tüm migration'lar sıfır DB'ye tek seferde koşar. Head şema, ara-migration DROP'ları dahil nihai halidir (ör. Migration 026 `business_day_cutoff_hour`'u drop eder → head `tenant_settings` yalnız `timezone`).
- **Prod tenant bootstrap YOK:** `000_init.sql:490-494` "prod onboarding ayrı bootstrap akışı Phase 5'te ele alınır"; `seed.ts` dev-only (NODE_ENV=production guard). Gerçek restoran tenant'ı + admin + tenant_settings için bootstrap script/runbook Phase 5 KOD işidir.
- v5 şemasında veresiye/balance YOK (bilinçli — ADR-016 §11.1); payment_type enum: cash/card/transfer. `customers.legacy_v3_no` BIGINT partial UNIQUE hazır (Migration 027). `customer_phones` UNIQUE(tenant_id, normalized_phone). `customers` tablosunda `is_blacklisted`/`blacklist_reason` kolonları hazır (Migration 027:21-22).
- Müşteri import scripti MEVCUT: `apps/api/scripts/import-v3-customers.ts` (Excel `Müşteriler.xlsx`, `legacy_v3_no` idempotent, `normalizePhoneTr`, `--dry-run`/`--batch`). **Kodda tespit — kolon kapsamı:** `detectColumns()` yalnız No / Ad Soyad / Telefon / Mahalle / Adres / Toplam Sipariş Sayısı okur; **kara liste kolonu YOK** → mevcut script `is_blacklisted`/`blacklist_reason` taşımaz (Karar 5).
- v3 üretim DB'si restoran PC'de `%APPDATA%\Restoran POS\pos.db` (dev'deki kopya DEMO); WAL modu. v3 `customer_phones`'ta UNIQUE yok → dedup script'te mevcut.
- Backup: ADR-023 Accepted + `docs/ops/backup-strategy.md` runbook hazır; §8 drill tablosunda 1 kayıt (2026-07-04 LOKAL drill: pos_dev dump→restore exit 0, 27/27 tablo). `docs/ops/backup-strategy.md` §9 DoD checklist'inde 6 sunucu-taraflı ayak açık.
- Deploy runbook YOK (repo genelinde `deploy*.md` 0 sonuç; `docs/engineering/deploy-checklist.md` de YOK — ADR-001 §7.1 forward-ref'i olarak planlı, hiç yazılmadı). `hetzner-deployment` skill'i var (Ubuntu 24.04 + Nginx + PG17 + PM2 + Let's Encrypt + firewall).
- Print Agent: Phase 3 9/9 kapalı, MSI hazır (WiX v4; config `%PROGRAMDATA%\restoran-pos\print-agent.json` NeverOverwrite; MSI plaintext apiKey İÇERMEZ). SmartScreen "Unknown Publisher" pilotta kabul (code signing v5.1). TCP 9100 + USB transport destekli. **Kodda tespit — Manager UI MEVCUT DEĞİL:** ADR-004 Amendment 2 "Manager UI Phase 4+ deferred"; `generateAgentApiKey` helper var (`print-jobs.ts:650`) ama UI yok. İlk `agents` satırı bootstrap ile üretilmezse register 401 → yazıcı hiç bağlanamaz (Karar 4/8).
- Mobil: Expo SDK 54; dev-loop Expo Go + Metro LAN. Release APK için prod API URL config işi KOD işidir.
- Realtime/ölçek: rate-limit **kod-içi in-memory store** (`apps/api` loginLimiter, print-jobs.ts agentAuthLimiter — ADR-001'e bağlı değil); single-instance kontratı ADR-010 §5 (tek PM2 worker). Pilot TEK instance (cluster YOK). RLS hiç yok — izolasyon app-level; tek-tenant pilot için yeterli (RLS v5.1+).

**Kapsam kilidi (CLAUDE.md core directive 6):** Bu ADR YENİ ürün özelliği açmaz. Yalnız mevcut Phase 0-4 çıktılarını canlıya taşıma + v3 müşteri verisi migration'ını karara bağlar. Maliyet minimal tutulur.

### Karar

#### Karar 1 — Sunucu topolojisi + maliyet-minimal provisioning {#K1}

**Kullanıcı kararı — maliyet-minimal:** Tek Hetzner **CX22** (~4-5 EUR/ay) — API + PostgreSQL 17 + Nginx **aynı box**. Bu, **ADR-023 Soru 1 kararının (OS-level systemd/cron shell script) koşacağı host'u somutlar:** backup script'i API+PG ile aynı CX22'de çalışır (off-site sync ile coğrafi yedek korunur). Off-site: Hetzner **Storage Box BX11** (~4 EUR/ay, Almanya, KVKK). Bölge: Almanya (KVKK veri-ikamet). PM2 tek instance (cluster YOK — ADR-010 §5 single-instance kontratı korunur; PG 5432 internete AÇILMAZ, yalnız localhost + firewall). Ölçek büyürse (multi-tenant) CX32 upgrade + ayrı DB box değerlendirmesi v5.1+.

#### Karar 2 — Domain + SSL + reverse proxy {#K2}

Ucuz domain (~10-15 EUR/yıl; .com veya daha ucuz TLD — kullanıcı tercihi). **Nginx reverse proxy** + **Let's Encrypt** ücretsiz SSL (certbot auto-renew). Web UI `https://<domain>`, API `https://<domain>/api` (veya `api.<domain>` subdomain — deploy runbook'ta netleşir). **Nginx `/socket.io` için WebSocket upgrade proxy bloğu zorunlu** (Socket.IO handshake; runbook şablonunda). Mobil + Print Agent + Caller Bridge hepsi bu HTTPS endpoint'e bağlanır. HTTP→HTTPS redirect zorunlu.

#### Karar 3 — Deploy modeli: önce MANUEL, sonra CI/CD {#K3}

**Kullanıcı kararı:** Pilot go-live **manuel deploy** ile yapılır — dokümante runbook (`docs/ops/deploy.md`, Phase 5 docs işi): SSH + `git pull` + build + migration + PM2/servis restart. `hetzner-deployment` skill baz alınır. **CI/CD otomasyonu pilot stabilize olunca ayrı iş (v5.1 veya Phase 5 sonu).**

> ➡️ **İleri referans (2026-11-24): ADR-047** — manuel deploy modeli **betikleşti** (`pos-release`: sürümlü yayın + tek komutla geri alma), tetikleyici **hâlâ insan**; CD ürün sahibi kararıyla (ADR-047 S4) **kapsam dışı**.

- **Prod env/secret zinciri (Kodda tespit — `apps/api/src/index.ts`):** runbook, tam değişken envanterini kapsar: `JWT_ACCESS_SECRET`, `JWT_AGENT_SECRET`, `BRIDGE_TOKEN` (Caller Bridge), `TENANT_ID` (bootstrap'in ürettiği gerçek tenant UUID ile EŞLEŞMELİ), `DATABASE_URL` / `MIGRATOR_DATABASE_URL`, `WEB_ORIGIN` (CORS + Socket.IO origin = prod domain), `PORT`, `NODE_ENV=production` (secure cookie şartı), web build'i için `VITE_SOCKET_URL`. `E2E_BYPASS_LOGIN_LIMIT` prod'da **set EDİLMEZ**. Secret üretimi `openssl rand`.
- **Migrator credential rotasyonu (ADR-001 §7.2 sapması — amendment notu):** `rotate-migrator.yml` repoda YOK ve §7.2 tasarımı GitHub Actions→prod PG bağlantısı varsayar; K1 firewall topolojisinde (PG internete açık değil) + manuel-SSH deploy modelinde bu uygulanamaz. **Pilot kararı:** rotasyon **sunucu-taraflı manuel runbook adımına** indirilir (`ALTER ROLE migrator PASSWORD ...` + prod env dosyasını güncelle; sıklık haftalık yerine pilotta gözden-geçir); `rotate-migrator.yml` CI/CD ile birlikte v5.1'e ertelenir. Bu sapma ADR-001 §7.2'ye in-place amendment olarak işlenir (docs işi, sprint listesi).
- **ADR-001 §7.1 kapanışı:** `migrator` DELETE revoke doğrulama maddesi (`has_table_privilege → f`) `deploy-checklist.md` yerine `docs/ops/deploy.md`'ye taşınır; §7.1 forward-ref'i in-place notla kapatılır.

#### Karar 4 — Prod bootstrap akışı {#K4}

`000_init.sql:490-494`'ün işaret ettiği prod onboarding akışı Phase 5'te KOD olarak yazılır (idempotent bootstrap script/runbook; `seed.ts` DEĞİL — o dev-only):
- **tenant** (`tenants.name` = fiş başlığında basılan işletme adı — Kodda tespit `enqueue-bill-job.ts:72` / `enqueue-kitchen-job.ts:97`; doğru ad kritik).
- **admin kullanıcı** (bcrypt password hash).
- **tenant_settings** — **yalnız `timezone`** (`Europe/Istanbul`). `business_day_cutoff_hour` head şemada YOK (Migration 026 DROP etti, ADR-015 Karar 10); bootstrap bu kolona INSERT DENEMEZ.
- **ilk `agents` satırı (Print Agent auth):** Manager UI olmadığından (ADR-004 Amendment 2), bootstrap script `generateAgentApiKey` + `hashAgentApiKey` ile ilk `agents` satırını (bcrypt `api_key_hash`) üretir; **plaintext key yalnız üretim anında bir kez gösterilir**, Print Agent config'e elle girilir (runbook'a yaz). Bu olmadan register 401 → yazıcı bağlanamaz (Karar 8, fiş go/no-go kriteri).
- **`TENANT_ID` env doğrulaması:** bootstrap tenant UUID'si prod env `TENANT_ID` ile eşleşmeli (bootstrap DoD'sinde kontrol).

Menü/masa/bölge/kullanıcılar ELLE girilir (Karar 5). Bootstrap script bir PR olarak sprint listesindedir.

#### Karar 5 — Veri taşıma kapsamı {#K5}

**Taşınır:**
- **YALNIZ v3 müşteri defteri** (isim + telefon + adres) — **kaynak: SADECE v3** (Kullanıcı kararı: Adisyo export'u KULLANILMAZ). Mevcut `apps/api/scripts/import-v3-customers.ts` kullanılır (isim/telefon/mahalle/adres/legacy_v3_no/total_orders + `normalizePhoneTr` dedup). Restoran PC'deki v3 DB'den taze Excel export adımı plana girer (kullanıcı aksiyonu). **Bayatlık kabulü:** v3 kullanım dışı olduğundan defter, v3'ün son-kullanım tarihinde **donmuştur**; Adisyo döneminde eklenen/değişen müşteriler taşınmaz — canlıda Caller ID / elle yeniden oluşur (bilinçli kabul, Sonuçlar (−)).
- **Kara liste — mevcut script TAŞIMAZ (Kodda tespit):** `detectColumns()` blacklist kolonu okumaz; ADR-016 §11 Amendment 1 Excel analizi de blacklist kolonu içermez. **Karar:** kara liste **canlıda ELLE işaretlenir** (`is_blacklisted` + zorunlu `blacklist_reason` — ADR-016 Karar 6 #5; muhtemelen birkaç kayıt). Script genişletme KOD işi AÇILMAZ (kapsam kilidi). *Doğrulanmamış:* v3 export'unda ayrı bir kara-liste kolonu var mı — yoksa elle-işaretleme tek yol.

**TAŞINMAZ (NET liste — kapsam kilidi):**
- **Menü** (kategori/ürün/fiyat/porsiyon): ELLE girilir, import scripti YAZILMAZ (Kullanıcı kararı). v3'te `*_cents` INTEGER gölge kolonlar hazırdı ama menü elle girileceği için bu yalnız bilgi notudur.
- **Geçmiş siparişler/ödemeler/raporlar**: TAŞINMAZ — v5 sıfır geçmişle başlar. v3 DB READ-ONLY arşiv olarak saklanır.
- **Veresiye/açık borç**: kağıt/harici izleniyor — taşınacak veri YOK (ADR-016 §11.1; v5.1 veresiye modülü).
- **Adisyo verisi**: hiçbir şey (Kullanıcı kararı).

#### Karar 6 — order_no seed + backfill forward-ref'lerinin kapanışı {#K6}

Geçmiş sipariş TAŞINMADIĞI için (Karar 5) iki forward-ref DÜŞER:
- `order_no_counters` v3 `MAX(order_no)` seed (decisions.md 1680/1842/1896) — geçmiş yok → seed GEREKMEZ. `order_no` günlük reset zaten; cutover günü v5 **1'den başlar**.
- takeaway/delivery backfill forward-ref'i (decisions.md:1263) — DÜŞER.

Bu forward-ref site'larına ("Phase 5 backfill seed edecek" notları) "**ADR-031 ile düştü**" in-place kapanış notu docs işi olarak sprint listesindedir (kaynaklar çelişik kalmasın).

**Öneri (operasyonel):** cutover **gün sonunda** yapılır ki `order_no` temiz 1'den başlasın (aynı gün Adisyo + v5 numara karışması olmaz).

#### Karar 7 — Backup sunucu ayakları {#K7}

`docs/ops/backup-strategy.md` §9 checklist'indeki (ADR-023 runbook'u) 6 açık sunucu-taraflı ayak Phase 5'te tamamlanır: (1) script sunucuda `.age` üretimi, (2) `rclone` sync Storage Box, (3) ilk SUNUCU restore drill'i, (4) retention silme doğrulaması, (5) systemd timer aktif, (6) age private key kasa + offline + sunucudan kaldırma. **age key kaybı = tüm yedekler kayıp** → key kasası (parola yöneticisi + offline USB/kağıt) kullanıcı aksiyonu, go/no-go ön-koşulu.

#### Karar 8 — Restoran istasyonu kurulumu {#K8}

**Kullanıcı kararı — donanım:** restoran PC (Windows) + USB yazıcı + Ethernet yazıcı mevcut.
- **Birincil transport: Ethernet TCP 9100** (sürücüsüz). **USB fallback** (Zadig WinUSB + `ESC t 13` = CP857 codepage doğrulaması).
- **Her iki yazıcıda codepage scan adımı** kurulum runbook'una girer (Türkçe karakter fiş doğrulaması — charter :125 kriteri).
- Print Agent MSI kurulur; **apiKey bootstrap script'in ürettiği ilk `agents` satırından gelen plaintext key ile** config'e elle girilir (Karar 4; Manager UI YOK). MSI plaintext içermez.
- **KDS + kasiyer/müdür web istasyonu:** tarayıcı, otomatik başlatma, ekran uyku/güç-tasarrufu KAPALI (rush saatinde KDS kararırsa mutfak siparişi görmez — hci rush-hour ilkesi), KDS tam ekran. Cihaz (restoran PC tarayıcısı veya ayrı ekran/tablet) kurulumu runbook'ta.
- Caller Bridge (`apps/caller-bridge/`, .NET 8 Windows Service) Print Agent'tan AYRI manuel kurulur (WiX bundle v5.1). `tenant_settings.caller_id_station_user_id` + `bypass_patterns` config'i mevcut. **Caller ID pilotta opsiyonel değil — kurulur ve smoke'a girer** (v3 paritesi: paket serviste arayan-müşteri eşleştirme günlük akış); ancak arıza go-live BLOCKER'ı DEĞİL (yazıcı/sipariş kritik yolu bağımsız).

#### Karar 9 — Mobil dağıtım: Android release APK sideload {#K9}

**Kullanıcı kararı:** Android **release APK sideload** (prod API URL gömülü). Garsonlar mobil internetle bağlanır (cloud HTTPS) — **WiFi şartı yok**. Store/TestFlight pilot dışı. **Build kararı: en maliyetsiz/basit olan** — EAS ücretsiz build queue VEYA lokal gradle build. **→ ADR-031 Amendment 1 (Session 98) ile güncellendi: iOS pilot kapsamına alındı (EAS ad-hoc/internal); "Store/TestFlight pilot dışı" ilkesi korunur (ad-hoc ayrı kanal), Android APK kararı değişmez; bkz. dosya sonu.**
- **İmza (teknik düzeltme):** APK **kendi ürettiğimiz sabit self-signed release keystore** (veya debug keystore) ile imzalanır — imzasız APK Android'e HİÇ kurulmaz (INSTALL_PARSE_FAILED_NO_CERTIFICATES). Keystore **age key gibi kasada saklanır**; sonraki güncellemeler AYNI keystore ile imzalanır (aksi halde signature mismatch → kaldır-yeniden kur, oturum kaybı). Play App Signing v5.1.
- Prod API URL config işi (app config/env) KOD işidir → sprint listesinde PR.

#### Karar 10 — Pilot go-live modeli + go/no-go + rollback {#K10}

- **Model:** Adisyo→v5 doğrudan go-live (paralel koşum YOK — Bağlam). Cutover gün sonunda (Karar 6).
- **Go/no-go kriterleri:** charter'ın **ölçülebilir kriterleri** (`:125` fiş Türkçe · `:129-136` web p95 < 200ms, mobil sipariş→mutfak < 2sn, 8 saat çökme yok, ≥2 garson eşzamanlı, sipariş < 45sn, parçalı ödeme < 1dk). `:124` (paralel koşum) go/no-go DIŞI — revize edilir. Ek ön-koşullar: backup §9 yeşil (Karar 7) + age key kasada + `kvkk-data-inventory.md` yazılı (Karar 11, PII taşımadan önce) + deploy sonrası smoke geçti (web kasiyer/müdür/mutfak KDS + mobil + yazıcı + realtime iki-yön + Caller ID popup).
- **Ölçüm reçetesi (K13'e bağlı):** p95 = Nginx access log `$request_time` + tek-satır p95 script (kod değişikliği 0); "çökme yok" = `pm2 describe` restart sayısı 0 + günlük not; "≥2 garson eşzamanlı" = iki cihazdan aynı anda sipariş smoke'u.
- **Rollback (Kullanıcı kararı) — somut eşik:** `>30 dk sipariş alınamıyor` VEYA `veri bütünlüğü şüphesi` → **Adisyo'ya dönüş** (karar: işletme sahibi). Daha kısa kesinti = **kağıt fallback + fix-forward**. Kağıt fallback = masa/kalem/tutar 1 sayfalık şablon; sonra v5'e elle girilir (şablon P5-5 eğitim maddesine bağlı). **Adisyo aboneliği go-live kriterleri sağlanana dek AÇIK kalır** (öneri 2-4 hafta; cihazlarda Adisyo erişimi + menü güncelliği korunur), sonra iptal (iptal tarihi = açık soru).

#### Karar 11 — KVKK {#K11}

Gerçek müşteri verisinin Almanya sunucusuna taşınması **mevcut kararlara dayanır — YENİ mekanizma icat edilmez:** Hetzner Almanya (KVKK veri-ikamet) · backup `age` şifreleme (dump PII içerir — ADR-023) · ADR-016 raw_phone 30 gün retention + call_log maskeleme · `audit_logs` PII deny-list CHECK. v3 müşteri verisi (isim/telefon/adres) işletme sahibinin kendi verisi; taşıma meşru işleme.
**Düzeltme (Kodda tespit):** `docs/compliance/kvkk-data-inventory.md` **repoda YOK** — ADR-016 PR-8e'de planlanmış (decisions.md:8550/8626/8694), hiç yazılmamış. Bu dosya **gerçek müşteri PII'si prod'a taşınmadan ÖNCE yazılır** (docs işi, go/no-go ön-koşulu). KVKK silme talebi (`anonymizeCustomer`) v5.1.

#### Karar 12 — ADR-003 CONCURRENTLY eşleme + aktivasyon tetikleyicisi revizyonu {#K12}

ADR-003 §14.1.B.3 geçici izni "Phase 4 prod cutover hazırlığıyla sona erer" der. **Bu ADR, faz-terminolojisini düzeltmenin ötesinde aktivasyon tetikleyicisini de revize eder** (dürüst adlandırma): **Fresh install'da tablolar boş** → CONCURRENTLY enforcement fresh migration'larda anlamsız (kilit sorunu yok, plain CREATE INDEX yeterli). Enforcement **go-live SONRASI canlı-veri üzerinde koşacak ilk şema değişikliğinde** gerçek anlam kazanır.
- **Somut gate kilidi (mekanizma):** go-live SONRASI açılan **İLK migration içeren PR**, önce enforcement gate PR'ını (002-005 index whitelist + CI regex gate) merge etmeden merge EDİLEMEZ. Bu kural `db-migration-guard` talimatına yazılır. Gate PR'ının ön-işleri (TS migration infra, runner alternatifi) o noktada değerlendirilir. Kazara CONCURRENTLY'siz canlı index → sipariş kilidi riski böyle önlenir.
- ADR-003 §14.1.B.3 metnine "ADR-031 ile eşlendi/revize edildi" in-place notu docs işi (sprint listesi).

**Amendment 2026-07-13 (Session 94) — Canlı-veri index ekleme mekanizması + enforcement-gate ertelemesi (KANONİK):** *— FAZ 2 index (Migration 047), Session 94*

**Bağlam:** Go-live SONRASI (prod 2026-07-04'ten beri canlı) ilk performans index'leri ekleniyor (FAZ 2 — `order_items` + `orders` perf index'leri, Migration 047). K12'nin "canlı-veri üzerinde ilk şema değişikliği" tetikleyicisi bu migration ile fiilen devreye girdi. Ancak K12'nin öngördüğü CONCURRENTLY-gate mevcut araçla uygulanamıyor.

- **Araç kısıtı (kesin):** node-pg-migrate v7 `.sql` migration'ları `CREATE INDEX CONCURRENTLY` **yapamaz**. Runner tüm migration'ları tek transaction'da sarar (`singleTransaction` default `true`) ve `.sql` parser'ı transaction-kapatma direktifi tanımıyor — `node_modules/node-pg-migrate/dist/sqlMigration.js` yalnız `-- Up Migration` / `-- Down Migration` işaretlerini okur, `pgm.noTransaction()` eşdeğeri bir SQL-seviye direktif yoktur. Yalnız TS/JS migration `pgm.noTransaction()` çağırabilir; o da mevcut runner'da **olmayan** ts-node/ESM altyapısını gerektirir (§14.1.B.3 madde 4 İş #1 — henüz inmedi). §14.1.B.3 bu kısıtı zaten kaydetmiş (satır 2549).

**Karar (işletme sahibi onayladı, resmileştirildi):** Tek-tenant, küçük (birkaç bin satır), düşük-trafik prod DB'de mevcut tabloya index ekleme mekanizması = **düz `CREATE INDEX [IF NOT EXISTS]`** + **kısa off-hours AccessExclusiveLock** (deploy restoran kapalıyken) + **db-migration-guard MANUEL onayı** + **forward-only** (ADR-001 §6.1.6). CONCURRENTLY mevcut araçla imkânsız; bu tablo boyutunda lock milisaniye–saniye-altı mertebesinde → CONCURRENTLY için TS-altyapı maliyeti orantısız. Bu, §14.1.B **kuralını gevşetmez** — kuralın *aktivasyonunu* koşullandırır (§14.1.B.3 Phase-conditional mantığının canlı-veri fazına taşınması).

**CONCURRENTLY'nin ZORUNLU olacağı revize tetikleyici (ölçülebilir eşik — üçünden biri gerçekleşince):**
- **(a)** Index eklenecek tablonun satır sayısı, düz `CREATE INDEX`'in AccessExclusiveLock'unu **~1 sn üstüne** çıkaracak boyuta ulaşınca (pratik proxy: hedef tablo ≳ **500K satır** veya prod-benzeri ölçümde index yaratımı ≳1 sn); VEYA
- **(b)** Sistem **multi-tenant / yüksek-trafik** moduna geçince (2. tenant onboarding veya peak-saatte kesintisiz-yazma gereği); VEYA
- **(c)** **TS-migration altyapısı** (ts-node/ESM + `pgm.noTransaction()`, §14.1.B.3 İş #1) inince — teknik engel kalktığı an CONCURRENTLY tekrar default zorunlu olur.

Bu üçünden biri gerçekleşene dek **düz `CREATE INDEX [IF NOT EXISTS]` + off-hours deploy** geçerli mekanizmadır.

**K12 enforcement-gate uzlaştırması (açık — "gate PR'ı nerede?" sorusunu peşinen kapatır):** K12 (satır 11216) "canlı-veri ilk index migration'ından ÖNCE CI-regex enforcement-gate PR'ı (002-005 whitelist + `CREATE…INDEX(?!…CONCURRENTLY)` regex → BLOCKER) merge edilmeli" diyordu. CONCURRENTLY şu an kullanılamadığından **bu CI-regex gate, TS-migration altyapısı (yukarıda (c)) inene dek ERTELENİR** — çünkü gate CONCURRENTLY'siz her index'i BLOCKER'lardı, ama şu an CONCURRENTLY imkânsız → gate her meşru migration'ı bloke ederdi (yanlış-pozitif kilit). O zamana kadar canlı-veri index DDL'ini **db-migration-guard MANUEL gate'ler**: her index PR'ında hedef tablo satır-sayısı + tahmini lock süresi + off-hours deploy penceresi + forward-only teyidi kayda geçer. CI-regex gate PR'ı (c) tetikleyicisiyle **birlikte** açılır, ondan önce değil.

**Precedent:** Migration 041 (2026-06-30) ve 042 aynı gerekçeyle canlı-ama-küçük tek-tenant DB'de düz `CREATE INDEX` + saniye-altı AccessExclusiveLock'u db-migration-guard onayıyla kabul etti (041 header'ında yazılı). Migration 047 bu emsali sürdürür.

**Cross-ref:** §14.1.B (kural — değişmez), §14.1.B.3 (araç kısıtı, satır 2549), ADR-001 §6.1.6 (forward-only), Migration 041/042 (precedent).

#### Karar 13 — Monitoring/izleme: MİNİMAL (kapsam kilidi) {#K13}

Pilotta yetinilecek: **pino yapısal log** (mevcut) + **Nginx access log `$request_time`** (p95 hesaplama kaynağı — Karar 10) + **günlük manuel log/pm2 kontrolü** + **haftalık `rclone lsl`** (off-site yedek varlık doğrulaması). **Alerting / metrics dashboard / uptime monitor / APM / yük testi aracı = v5.1.** Charter p95 kriteri Nginx log'dan tek-satır script ile spot-check edilir (KOD değişikliği 0). Her go/no-go kriterinin "nasıl ölçülür"ü Karar 10'da tanımlı.

#### Karar 14 — Personel eğitimi (Adisyo→v5 alışkanlık geçişi) {#K14}

Personel Adisyo'ya alışık — v5 iş akışı farkları (masa aç → sipariş → mutfağa gönder → ödeme → yazdır; garson mobil app; KDS) kısa eğitim + yanında pratik ile aktarılır. **Kağıt fallback prosedürü (Karar 10) + 1 sayfalık şablon** personele önceden anlatılır. Eğitim materyali docs işi (opsiyonel; ekran-akış notu + kağıt-fallback şablonu yeterli).

### Sonuçlar

- (+) Adisyo→v5 doğrudan go-live gerçekliği + charter `:124`/`:194-201` drift'i açıkça kaydedildi — sonraki oturumlar yanlış bağlamla başlamaz.
- (+) Maliyet minimal (~9-10 EUR/ay + ~15 EUR/yıl domain) — tek CX22'de API+PG+Nginx; ADR-023 Soru 1 kararının koşacağı host somutlandı.
- (+) Veri taşıma kapsamı NET: yalnız v3 müşteri (mevcut idempotent script); menü/geçmiş/veresiye/Adisyo/kara-liste-toplu taşınmaz — gizli iş yok (kara liste bilinçle elle-işaretlemeye alındı).
- (+) forward-ref borçları (order_no seed, takeaway backfill) kapatıldı + in-place not planı; ADR-003 CONCURRENTLY tetikleyicisi somut gate ile revize edildi.
- (+) Kritik yol tutarlılığı düzeltildi: bootstrap ilk `agents` satırını üretir (Manager UI yokluğu kapatıldı), tenant_settings yalnız timezone (Migration 026 gerçeği), prod env envanteri + Nginx socket.io upgrade + KVKK inventory ön-koşullaştırıldı.
- (+) Go/no-go ölçülebilir kriterlere + ölçüm reçetesine bağlı + somut rollback eşiği (>30dk / veri şüphesi → Adisyo) → veri bütünlüğü (#2) ve iş sürekliliği korunur.
- (−) Paralel koşum yok → cutover günü tüm yük v5'te; kağıt fallback + Adisyo geri-dönüş dışında ağ yok (risk kabul, 2-4 hafta Adisyo aboneliği ile azaltıldı).
- (−) v3 müşteri defteri Adisyo-geçiş tarihinde **donmuş** — Adisyo dönemi müşterileri taşınmaz, canlıda Caller ID/elle yeniden oluşur (bilinçli kabul; kullanıcı açık teyidi Açık Soru'da).
- (−) Manuel deploy → insan hatası riski (runbook + checklist ile azaltılır; CI/CD ertelendi). Migrator rotasyonu pilotta manuel (§7.2 otomasyonu v5.1'e ertelendi).
- (−) Tek instance + in-memory rate-limit + RLS yok + minimal monitoring → tek-tenant pilot için kabul; multi-tenant öncesi (v5.1+) Redis adapter (ADR-010 §5) + RLS + alerting gerekir.
- (−) age private key + APK keystore = iki tekil başarısızlık noktası (kayıp = yedekler/güncelleme kaybı) → kasa prosedürleri go/no-go ön-koşulu yapıldı.

### Kapsam dışı (v5.1+)

CI/CD otomasyonu + `rotate-migrator.yml` · alerting/metrics/APM/uptime monitor · yük testi aracı · WAL/PITR · restore UI · code signing (ADR-022 M4) · Print Agent Manager UI · Caller Bridge WiX bundle · RLS · Redis Socket.IO adapter (ADR-010 §5) · PM2 cluster/multi-instance · veresiye modülü · KVKK `anonymizeCustomer` · store/TestFlight + Play App Signing · menü/masa/kara-liste import scripti · CX32/ayrı DB box.

### Açık sorular / kullanıcı aksiyonları

1. **Hetzner hesabı/domain envanteri** (İLK SPRINT) — kullanıcı "almış olabilirim, emin değilim" dedi; hesap + domain durumu netleşecek.
2. **v3 taze Excel export** — restoran PC'deki güncel v3 DB'den `Müşteriler.xlsx` export'u; ayrıca **v3 uygulaması PC'de hâlâ açılıyor mu + export yolu (v3 UI mı, DB script mi)** doğrulaması (import öncesi).
3. **v3 defteri bayatlık teyidi** — Adisyo dönemi müşterilerinin taşınmayacağı trade-off'unun açık kabulü (Sonuçlar (−)).
4. **Kara liste kaynağı** — v3 export'unda ayrı kara-liste kolonu var mı; yoksa canlıda elle işaretleme (Karar 5).
5. **Garson cihaz envanteri** — kaç Android telefon, iOS kullanan garson var mı (K9 Android-only). **→ ADR-031 Amendment 1 (Session 98) ile güncellendi: iOS pilot kapsamına alındı (ad-hoc); K9 artık Android-only değil; bkz. dosya sonu.**
6. **Adisyo iptal kararı tarihi** — go-live kriterleri sağlandıktan 2-4 hafta sonra; kesin tarih açık.
7. **age private key + APK keystore kasası** — parola yöneticisi + offline USB/kağıt; sunucudan kaldırma (go/no-go ön-koşulu).

### DoD (Phase 5 bütünsel bitti tanımı)

Phase 5 kapandı sayılır ancak: (a) tenant/admin/tenant_settings(timezone) + ilk `agents` satırı bootstrap prod'da koştu, `TENANT_ID` env eşleşti · (b) v3 müşteri verisi taşındı (idempotent, dedup doğrulandı, export=import satır sayısı); kara liste canlıda elle işaretlendi · (c) menü+masa+kullanıcılar elle girildi · (d) web+mobil+yazıcı(TCP+USB codepage Türkçe doğru)+KDS+Caller ID popup deploy sonrası smoke geçti · (e) backup §9 6 ayak yeşil + sunucu restore drill + age key kasada · (f) go/no-go ölçülebilir kriterler (`:125`, `:129-136`) canlıda doğrulandı (ölçüm reçetesiyle) · (g) `docs/ops/deploy.md` runbook + `docs/compliance/kvkk-data-inventory.md` yazıldı · (h) charter `:124` (paralel-koşum kriteri) + `:194-201` güncellendi + ADR-003 §14.1.B.3/§7.1/§7.2 + order_no forward-ref in-place notları düşüldü · (i) Adisyo geri-dönüş ağı 2-4 hafta açık tutuldu, sonra iptal edildi · (j) personel eğitildi + kağıt-fallback şablonu + prosedürü aktarıldı.

<!-- ADR-031 Accepted (2026-07-04, Session 81) — architect sub-agent + Ultracode 4-lens adversarial verify (37 bulgu / 4 BLOCKER hepsi revizyonda kapatıldı); Phase 5 Pilot Go-Live + Adisyo→v5 geçişi + v3 müşteri taşıma; PLAN ADR'si — kod YAZILMADI, KOD işleri sprint listesinde PR. KRİTİK GERÇEKLİK DEĞİŞİMİ: restoran ARTIK Adisyo (ticari cloud POS) kullanıyor, v3 kullanım-DIŞI → charter :194-201 "2 hafta paralel (v3 ana/v5 yedek)" GEÇERSİZ; geçiş Adisyo→v5 DOĞRUDAN go-live; charter :124 paralel-koşum başarı-kriteri de revize (P5-5 docs). 14 KARAR: K1 tek Hetzner CX22 API+PG+Nginx AYNI box (~4-5€/ay, ADR-023 Soru1 host somutlandı) + Storage Box BX11 off-site + PM2 TEK-instance (ADR-010 §5 kontratı, cluster YOK, PG 5432 internete KAPALI); K2 domain+Let's Encrypt+Nginx reverse proxy + /socket.io upgrade bloğu ZORUNLU; K3 deploy MANUEL runbook docs/ops/deploy.md (CI/CD v5.1) + prod env envanteri (JWT_ACCESS/AGENT_SECRET,BRIDGE_TOKEN,TENANT_ID,WEB_ORIGIN,VITE_SOCKET_URL,NODE_ENV=production; openssl rand; E2E_BYPASS set edilmez) + migrator rotasyon sunucu-taraflı MANUEL (rotate-migrator.yml YOK → §7.2 in-place amendment) + §7.1 DELETE-revoke deploy.md'ye; K4 prod bootstrap script idempotent (seed.ts DEĞİL): tenant(name=fiş başlığı)+admin+tenant_settings YALNIZ timezone (business_day_cutoff_hour Migration026 DROP edildi)+ilk agents satırı generateAgentApiKey/hashAgentApiKey (Manager UI YOK ADR-004 Amd2, plaintext BİR KEZ göster)+TENANT_ID env eşleşme; K5 TAŞINIR=YALNIZ v3 müşteri (import-v3-customers.ts, Adisyo export KULLANILMAZ-kullanıcı kararı, defter Adisyo-geçiş tarihinde DONMUŞ-kabul); kara liste script'te YOK→canlıda ELLE işaretle (script genişletme AÇILMAZ); TAŞINMAZ=menü(ELLE gir)/geçmiş sipariş+ödeme+rapor(v3 READ-ONLY arşiv)/veresiye(ADR-016 §11.1 v5.1)/Adisyo(hiçbir şey); K6 order_no v3 MAX seed + takeaway/delivery backfill forward-ref'leri (decisions.md:1263/1680/1842/1896) DÜŞER (geçmiş yok); cutover gün-sonu order_no temiz 1'den + in-place "ADR-031 ile düştü" notu; K7 backup-strategy.md §9 6 sunucu-ayağı (age key kasa+offline+sunucudan-kaldır = go/no-go, key kaybı=tüm yedek kaybı); K8 istasyon: Ethernet TCP9100 birincil+USB fallback(Zadig WinUSB+ESC t 13 CP857 her iki yazıcı scan)+Print Agent MSI(apiKey bootstrap plaintext)+KDS ekran(uyku/güç-tasarrufu KAPALI tam ekran)+Caller Bridge .NET8(smoke'a girer, blocker DEĞİL); K9 Android release APK sideload (SABİT self-signed keystore KASADA, imzasız kurulmaz; mobil-internet HTTPS, WiFi şartı YOK; prod API URL config KOD); K10 go/no-go=charter :125/:129-136 ölçülebilir (p95=Nginx $request_time script, çökme=pm2 restart 0, ≥2 garson=iki-cihaz smoke) + backup§9+age+kvkk-inventory+smoke ön-koşul; ROLLBACK eşik >30dk sipariş-yok VEYA veri-şüphesi→Adisyo (abonelik 2-4 hafta AÇIK), kısa=kağıt fallback+fix-forward; :124 revize; K11 KVKK mevcut kararlara dayanır (Hetzner Almanya+age+ADR-016 retention/maskeleme+audit deny-list) + kvkk-data-inventory.md repoda YOK→YAZILACAK (PII taşımadan önce, go/no-go); K12 ADR-003 §14.1.B.3 CONCURRENTLY enforcement fresh-install'da anlamsız (tablo boş)→go-live SONRASI ilk canlı-veri migration'ına eşlenir+SOMUT gate (ilk canlı migration PR'ı gate PR'ı olmadan merge EDİLEMEZ, db-migration-guard talimatı); tetikleyici REVİZYONU (salt faz-eşleme değil); K13 monitoring MİNİMAL (pino+Nginx $request_time+günlük pm2+haftalık rclone lsl; alerting/APM/metrics/yük-testi v5.1); K14 personel eğitimi Adisyo→v5 + kağıt-fallback şablonu. SPRINT: P5-1 provisioning+env/secret+deploy.md · P5-2 bootstrap+kvkk-inventory+v3 müşteri import · P5-3 backup §9 sunucu ayakları · P5-4 istasyon(yazıcı+KDS+Caller Bridge)+mobil APK · P5-5 go-live+stabilizasyon+charter/forward-ref docs · P5-6 CONCURRENTLY gate (yalnız go-live SONRASI ilk canlı migration). KAPSAM KİLİDİ: yeni feature YOK, hepsi mevcut ADR/charter/kullanıcı-kararına izlenebilir; kara-liste script genişletme + rotate-migrator otomasyonu + monitoring hepsi v5.1'e/elle bırakıldı. AÇIK: Hetzner/domain envanteri · v3 export yolu+PC'de açılıyor mu · kara-liste kolonu · garson cihaz envanteri(Android/iOS) · Adisyo iptal tarihi · age+APK keystore kasa · api 627 Doğrulanmamış. Bağlı: ADR-001 §7.1/§7.2 · ADR-003 §14.1.B.3 · ADR-004 Amd2 · ADR-010 §5 · ADR-015 K10/Mig026 · ADR-016 §11.1/KVKK · ADR-022 M4 · ADR-023/backup-strategy.md §9 · charter :121-136/:194-201; ADR-030 rezerv (Adisyon Aktar v5.1) atlanarak 031 alındı -->

---

## ADR-031 Amendment 1 — iOS Garson Uygulaması Pilota Alınıyor (EAS Ad-Hoc / Internal Distribution) → İki-Platform Pilot

- **Durum**: Accepted (2026-07-16, Session 98 — ürün sahibi İlhan kararı: "pilottan önce iOS garson uygulamasını da canlıya al". iOS **zaten v5.0 MVP charter'ında** [CLAUDE.md teknoloji stack: "Garson için iOS + Android tek kod"] → yeni feature DEĞİL, ADR-031 K9 pilot-dağıtım sıralaması/kapsamı güncellemesi. Kod-tabanı iOS-hazırlık denetimi GEÇTİ.)
- **Tarih**: 2026-07-16 (Session 98)
- **İlişki**: **ADR-031 K9** (satır ~11220 "Mobil dağıtım: Android release APK sideload") + **Açık Soru #5** (satır ~11297 "garson cihaz envanteri … K9 Android-only") güncellemesi/superseded. K9'un **"Store/TestFlight pilot dışı" İLKESİ korunur** (ad-hoc ayrı kanaldır, Apple review yok); K10 go/no-go + smoke ön-koşulları iki-platforma genişler. Bağlı: CLAUDE.md stack (iOS+Android tek kod, Expo SDK 53+ Dev Client) · ADR-025/026/027 (mobil operasyonel terminal — iOS+Android aynı JS) · `apps/mobile/eas.json` (3 profil `distribution:"internal"` + `appVersionSource:"remote"`) · `apps/mobile/app.json` (`ios.bundleIdentifier=com.restoranpos.garson`, `supportsTablet:false`) · `apps/mobile/src/config.ts:39-67` (scriptURL→LAN-IP dev-loop).
- **Neden ADR-031 Amendment (yeni ADR değil):** ADR-004 Amd5/Amd6 kriteri — **yeni server/cross-service runtime kontratı getiren → yeni ADR; getirmeyen → amendment.** iOS pilotu (a) yeni feature DEĞİL (iOS charter MVP'sinde zaten var), (b) YENİ KOD getirmez (Android'le birebir aynı JS; özel native modül yok), (c) yeni runtime kontratı getirmez (cloud API + Socket.IO Android için zaten kontratlı; iOS aynı uçlara bağlanır), (d) migration/endpoint/agent/payload DEĞİŞMEZ. Yalnız ADR-031'in pilot-dağıtım kararının (K9) kapsam/sıralamasını günceller → Amendment (ADR-004 Amd3/4/5/6 + ADR-014 Amd1 paterni). Apple Developer üyeliği bir **ops/[USER] ön-koşuludur**, kod-entegrasyonu değil.

### Bağlam

İşletme sahibi pilottan ÖNCE iOS garson uygulamasını da canlıya almak istiyor. iOS **zaten v5.0 MVP charter'ında** (CLAUDE.md teknoloji stack: "Mobil — React Native + Expo … Garson için iOS + Android tek kod"). Ancak ADR-031 K9 (Session 81) pilot dağıtımını "Android release APK sideload; Store/TestFlight pilot dışı" olarak sabitlemiş, Açık Soru #5'te iOS'u "K9 Android-only" diye ertelemişti. Bu yüzden iOS'u pilota çekmek yeni özellik değil, **sıralama/kapsam değişikliğidir** → CLAUDE.md kapsam-kilidi gereği amendment ile gerekçelendirilir.

**Kod-tabanı iOS-hazırlık denetimi (2026-07-16, kod-doğrulanmış):**
- Garson app'te **özel native modül YOK** — yazdırma sunucu-tarafı (print-agent); mobil yalnız cloud API + Socket.IO. → Expo Go iOS'ta çalışır (custom native gerektirmez).
- iOS-özel UI temiz (SafeArea/klavye disiplinli); Android'le tek kod tabanı.
- `apps/mobile/eas.json` 3 profilin de `distribution:"internal"` (iOS = ad-hoc) + `appVersionSource:"remote"` → iOS ad-hoc build **config-hazır**.
- `apps/mobile/app.json` `ios.bundleIdentifier = com.restoranpos.garson` mevcut; `supportsTablet:false`.
- **Asıl blokör:** Apple Developer hesabı (~$99/yıl, henüz YOK) — [USER] alır (Claude hesap açamaz/ödeyemez).

### Kararlar

- **K1 (kapsam):** iOS pilot kapsamına alınır → **iki-platform pilot (iOS + Android)**. ADR-031 **K9** ve **Açık Soru #5** bu amendment'la güncellenir/superseded olur (K9'un Android-only kısıtı kalkar; go/no-go smoke iki platformu kapsar).
- **K2 (dağıtım kanalı):** iOS dağıtımı = **EAS ad-hoc / internal distribution** (`distribution:"internal"`); cihaz UDID kaydı `eas device:create`; doğrudan kurulum. **App Store/TestFlight DEĞİL** — K9'un "Store/TestFlight pilot dışı" ilkesi KORUNUR; ad-hoc **ayrı bir kanaldır** (Apple review yok). Gerekçe: Android internal-APK akışına en yakın kanal; ad-hoc **≤100 cihaz** sınırı küçük pilot için fazlasıyla yeter.
- **K3 (ön-koşul / go-no-go gate):** Apple Developer üyeliği (~$99/yıl, bireysel enrollment) = iOS pilotu ön-koşulu. **[USER]** alır (Claude hesap açamaz/ödeyemez). Üyelik yoksa iOS ad-hoc imzalı build üretilemez → iOS pilotu go-no-go BLOKÖRÜ (Android pilotu bağımsız ilerler).
- **K4 (dev-loop):** Geliştirme = **Expo Go LAN + Metro** (Android'le aynı; `apps/mobile/src/config.ts:39-67` scriptURL'den LAN-IP türetir). **Mac gerekmez.** Özel native modül olmadığından Expo Go iOS'ta çalışır; imzalı ad-hoc build yalnız günlük garson kullanımı için gerekir (geliştirme/smoke için Expo Go yeter).
- **K5 (kod = sıfır iOS-özel iş):** iOS app = Android'le **birebir aynı JS**; realtime (Socket.IO) paylaşımlı → iOS + Android + web anlık bağlı. **Yeni iOS-özel özellik/kod işi YOK.** Doğrulama: gerçek-cihaz Expo Go smoke + ad-hoc build smoke.
- **K6 (ikon):** Pilot **varsayılan Expo ikonuyla** çıkar (mevcut Android APK bugün de öyle; repo'da hiç asset YOK). Restoran logosu = v5.1 cila veya [USER] verirse ayrı küçük iş — **pilot blokörü DEĞİL.**
- **K7 (cihaz tipi):** `supportsTablet:false` KORUNUR (garson cihazı = yalnız iPhone; iPad kapsam-DIŞI, kapsam-kilidi).

### DoD

- [x] Amendment yazıldı (bu bölüm)
- [ ] `docs/ops/mobile-release.md` iOS bölümü eklendi (ad-hoc akış: Apple Developer ön-koşulu → `eas device:create` [garson iPhone UDID] → `eas build --platform ios --profile production` [ad-hoc IPA] → cihaz kurulumu)
- [x] Expo Go iOS **canlı smoke** geçti (S98, gerçek iPhone): login + masalar + sipariş→mutfak + iOS↔web İKİ-YÖN realtime + çevrimdışı bandı + arka-plan resync ✓ (bonus: ADR-026 Amd1 drill'i — API-kesintisinde board cache'le ayakta kaldı)
- [ ] **[USER]** Apple Developer hesabı (~$99/yıl) → `eas device:create` → `eas build --platform ios --profile production` (ad-hoc IPA) → cihaza kurulum → prod smoke
- [ ] → **iki-platform pilot go/no-go** (ADR-031 K10 ana go/no-go'suna bağlanır; iOS smoke iki-yön realtime + sipariş→mutfak dahil)

<!-- ADR-031 Amendment 1 ACCEPTED (2026-07-16, Session 98) — iOS GARSON UYGULAMASI PİLOTA ALINIYOR (EAS ad-hoc/internal) → İKİ-PLATFORM PİLOT. İlhan kararı: pilottan-önce iOS-de-canlı. iOS zaten v5.0-MVP-charter'ında (CLAUDE.md stack "Garson için iOS+Android tek kod")→yeni-feature-DEĞİL, ADR-031 K9 pilot-dağıtım-sıralaması/kapsamı güncellemesi. NEDEN-Amd (Amd5/6 kriteri: yeni-runtime-kontratı-yok→amendment): iOS yeni-feature-değil + yeni-kod-yok (Android'le birebir-aynı-JS, özel-native-modül-yok) + yeni-kontrat-yok (cloud-API+Socket.IO Android-için-zaten-kontratlı, iOS-aynı-uçlar) + migration/endpoint/agent/payload-DEĞİŞMEZ; Apple-Developer-üyeliği ops/[USER]-ön-koşulu kod-entegrasyonu-değil. İOS-HAZIRLIK-DENETİMİ (kod-doğrulanmış 2026-07-16): özel-native-YOK (yazdırma-sunucu-taraflı print-agent; mobil-salt cloud-API+Socket.IO)→Expo-Go-iOS-çalışır; SafeArea/klavye-temiz tek-kod; eas.json 3-profil distribution:internal (iOS=ad-hoc)+appVersionSource:remote→ad-hoc CONFIG-HAZIR; app.json ios.bundleIdentifier=com.restoranpos.garson + supportsTablet:false; ASIL-BLOKÖR Apple-Developer-hesabı (~$99/yıl HENÜZ-YOK, [USER]-alır Claude-açamaz). KARARLAR: K1 iOS-kapsama→İKİ-PLATFORM-PİLOT (iOS+Android); K9+Açık-Soru#5 superseded (Android-only-kısıt kalkar; go/no-go-smoke iki-platform). K2 EAS-ad-hoc/internal (distribution:internal, eas device:create UDID, doğrudan-kurulum); App-Store/TestFlight-DEĞİL (K9 "Store/TestFlight-pilot-dışı" ilkesi KORUNUR, ad-hoc-AYRI-KANAL Apple-review-yok); ad-hoc≤100-cihaz küçük-pilota-fazlasıyla-yeter (Android-internal-APK-akışına-en-yakın). K3 Apple-Developer-üyeliği (~$99/yıl bireysel-enrollment)=ön-koşul/go-no-go-gate; [USER]-alır; yoksa iOS-imzalı-build-üretilemez→iOS-BLOKÖR (Android-pilotu-bağımsız-ilerler). K4 dev-loop=Expo-Go-LAN+Metro (Android'le-aynı; config.ts:39-67 scriptURL→LAN-IP; MAC-GEREKMEZ; imzalı-ad-hoc yalnız-günlük-garson-kullanımı-için, geliştirme/smoke Expo-Go-yeter). K5 iOS=Android'le-BİREBİR-AYNI-JS; realtime(Socket.IO)-paylaşımlı iOS+Android+web-anlık-bağlı; YENİ-iOS-ÖZEL-KOD-YOK; doğrulama gerçek-cihaz-Expo-Go-smoke + ad-hoc-build-smoke. K6 ikon=VARSAYILAN-Expo (mevcut-Android-APK-de-öyle; repo'da-asset-YOK); restoran-logosu v5.1-cila veya [USER]-verirse-ayrı-küçük-iş, PİLOT-BLOKÖRÜ-DEĞİL. K7 supportsTablet:false-KORUNUR (garson=yalnız-iPhone; iPad-kapsam-DIŞI kapsam-kilidi). DoD: amendment-yazıldı✓ · docs/ops/mobile-release.md-iOS-bölümü(ad-hoc-akış Apple-ön-koşul→eas-device:create→eas-build-ios-production→cihaz-kurulum) · Expo-Go-iOS-canlı-smoke(login+masalar+sipariş→mutfak+web-realtime+çevrimdışı-bandı) · [USER]-Apple-hesap→eas-device:create→eas-build-ios-production(ad-hoc-IPA)→cihaz-kurulum→prod-smoke · →İKİ-PLATFORM-PİLOT-go/no-go (ADR-031-K10-ana-go/no-go'ya-bağlanır, iOS-smoke iki-yön-realtime+sipariş→mutfak). İLİŞKİ: ADR-031-K9(~11220)+Açık-Soru#5(~11297) inline-pointer-eklendi(superseded); CLAUDE.md-stack(iOS+Android-tek-kod Expo-SDK53+); ADR-025/026/027(mobil aynı-JS); eas.json/app.json/config.ts kod-referansları. KAPSAM-KİLİDİ: yeni-feature-YOK (iOS-charter-MVP'sinde-zaten-var); iPad/tablet-DIŞI (supportsTablet:false); logo/store/TestFlight/Play-App-Signing v5.1 (ADR-031 kapsam-dışı-listesi sürer). -->

---

## ADR-031 Amendment 2 — Mobil OTA (EAS Update) Kapsama Alındı

- **Durum**: Accepted (2026-07-22)
- **Tarih**: 2026-07-22
- **İlişki**: ADR-031 (pilot kapsam kilidi — OTA **kapsam dışıydı**) · ADR-031 Amd1 (iki-platform ad-hoc dağıtım) · ADR-014 Amd2 (bu kararı tetikleyen mobil değişiklik)

### Bağlam

ADR-031 kapsam-dışı listesinde **"OTA / `expo-updates` altyapısı"** açıkça yer alıyordu. Gerekçe: pilot küçük (6 cihaz), elden kurulum yeterli görülmüştü.

S103'te bu varsayım kırıldı. Ürün sahibi canlı kullanımda **saf JS düzeyinde** bir davranış hatası buldu (mobil hızlı ödeme fiş basmıyordu — ADR-014 Amd2). Düzeltme tek satırdı, ama OTA olmadığı için cihazlara inmesi **yeni build + 6 telefonu elden geçirme** gerektiriyordu.

Cutover **24-26 Tem**'de; pilotun ilk günlerinde mobilde çıkacak her JS hatası aynı bedeli isteyecekti. Elde bir de fırsat vardı: ADR-014 Amd2 zaten yeni bir build gerektiriyordu ve `expo-updates` **native modül** olduğu için ancak bir build ile girebilirdi → aynı build'e binmesi maliyeti sıfıra yakın kıldı.

### Kararlar

- **K1 — `expo-updates` + EAS Update kapsama alınır.** ADR-031'in "OTA yok" kalemi bu amendment ile **kaldırılır**.
- **K2 — `runtimeVersion` policy = `appVersion`.** Uygulama sürümü OTA uyum anahtarıdır; sürüm değişirse eski build'ler güncelleme almaz (yanlış eşleşme riski kapanır).
  **⚠️ `eas.json`'daki `appVersionSource: "remote"` ile çakışmaz (doğrulandı):** remote kaynak **yalnız** `android.versionCode` / `ios.buildNumber`'ı yönetir; kullanıcıya görünen `version` `app.json`'da kalır ve `runtimeVersion` ondan türer. Şu an `version: "0.0.1"` → **mevcut tüm build'ler aynı runtime'ı paylaşır**, yani OTA hepsine iner (pilotta istenen davranış).
  **Bunun bedeli:** native bir değişiklik yapıldığında `version` **elle** artırılmazsa, eski build'ler kendilerine uymayan JS'i almaya devam eder. Native değişiklik = `version` bump kuralı buraya bağlıdır.
- **K3 — Kanal: `production`** (EAS `production` profiline bağlı). Pilotta tek kanal; staging/preview kanalı v5.1.
- **K4 — Açılış BLOKLANMAZ:** `fallbackToCacheTimeout: 0`. Uygulama güncellemeyi beklemez; güncelleme arka planda iner ve **sonraki açılışta** aktifleşir. Gerekçe: cutover akşamı ağ yavaşsa garsonun uygulaması açılışta takılmamalı — bu, OTA'nın kendisinden daha büyük bir risk olurdu.
- **K5 — Sınır nettir:** OTA yalnız **JS/varlık** taşır. Yeni native paket, izin, SDK yükseltmesi, ikon/splash → **yine build**. Bu sınır belgeye yazılır ki "OTA var, her şey iner" yanılgısı doğmasın.
- **K6 — Yayın disiplini:** OTA yalnız **main**'den yayınlanır. **Cutover gecesi OTA YOKTUR** (ADR-031'in "cutover günlerinde deploy yok" kuralı OTA'yı da kapsar) — pilotun ilk gecesi değişken sayısı artırılmaz.

### Sonuçlar

- (+) Pilotta JS düzeyindeki hatalar **dakikalar içinde** düzelir; "build + 6 telefon" döngüsü yalnız native değişikliklerde kalır.
- (+) Cutover riski **düşer**: ilk günlerde çıkacak hataların çoğu JS sınıfındadır (bugünkü örnek dahil).
- (+) Maliyet ~0: zaten yapılacak build'e bindi.
- (−) Yeni bir native modül, cutover'a 2 gün kala giriyor (R1).
- (−) Yanlış bundle **tüm cihazlara anında** gider; telafi `eas update:rollback`.
- (−) OTA'nın kendisi de sessizce çalışmayabilir (runtimeVersion uyumsuzluğu = güncelleme hiç inmez, hata da vermez) → dağıtımdan sonra **gerçek cihazda bir OTA turu denenmelidir** (R2).

### Riskler

- **R1 — Açılış regresyonu:** `expo-updates` yanlış yapılandırılırsa uygulama açılışta takılabilir. Azaltım: K4 (bloklamayan yapılandırma) + dağıtım öncesi gerçek cihazda açılış smoke'u.
- **R2 — Sessiz OTA:** güncelleme inmezse kimse fark etmez. Azaltım: ilk OTA turu **kasıtlı ve gözle doğrulanır** (küçük bir metin değişikliği yayınlanıp cihazda görülür).

### ✅ Fiziksel DoD — KAPANDI (2026-07-22, S103) ve **R2 ilk turda gerçekleşti**

İlk OTA turu gerçek cihazda koşuldu ve **başarılı** oldu (Ayarlar'daki sürüm satırı OTA ile indi, `güncelleme 019f8a1c` göründü). Ama **ilk denemede inmedi** — R2'nin tarif ettiği sessiz başarısızlık *tam olarak* yaşandı:

> `eas update --channel production` **"Published!"** dedi · branch'e yazdı · runtime **0.0.1** cihazlardaki build ile eşleşti · build'in kanalı da **`production`**'dı. **Hiçbir hata yok.** Yine de cihaza hiçbir şey inmedi.
>
> **Kök neden:** `production` **kanalı** hiçbir **branch**'e bağlı değildi (`eas channel:view production` → *"Branches pointed at this channel"* **boş**). `eas update --channel X` branch'i oluşturur ama bu eşlemeyi kurmayabilir. Düzeltme: `eas channel:edit production --branch production`.

**K7 (yeni, bu turdan doğdu) — "Published!" çıktısı OTA'nın indiğini KANITLAMAZ.** Her yayından sonra **iki** doğrulama zorunludur: (1) `eas channel:view <kanal>` → *"Branches pointed at this channel"* **dolu**; (2) **gerçek cihazda** Ayarlar'daki sürüm satırı `güncelleme <id>` gösteriyor. Reçete: `docs/ops/mobile-release.md §9.2`.

**Bu tuzağın cutover'daki bedeli ölçülebilir:** pilotun ilk gecesi bir hata düzeltilip "yayınladım" denseydi, garsonların telefonunda **eski kod çalışmaya devam edecek** ve bu ancak hata tekrarlayınca — yoğun saatte — anlaşılacaktı. Test bu yüzden cutover'dan önce yapıldı.

**Yan ürün:** cihazda hangi paketin çalıştığını gösteren kalıcı satır (`Ayarlar` → `Sürüm 0.0.1 · yerleşik paket | güncelleme <id>`, PR #438) — S101'de print-agent'ta yaşanan "hangi sürüm yüklü" körlüğünün mobil karşılığı artık yok.

---

## ADR-031 Amendment 3 — KVKK Aydınlatma/m.9 Paketi (A4) Pilot Kapsamından Çıkarıldı

- **Durum**: Accepted (2026-07-22) — **ürün sahibi kararı**
- **Tarih**: 2026-07-22
- **İlişki**: ADR-031 K11 (KVKK) · A4 yol-haritası kalemi · `docs/compliance/kvkk-data-inventory.md` · `docs/compliance/aydinlatma-metni-taslak.md`

### Bağlam

A4 (KVKK aydınlatma metni yayını + m.9 yurt dışı aktarım dayanağı) S86'dan beri **avukat onayında** bekliyordu. Düğüm: Almanya için Türkiye'nin yeterlilik kararı yok ve Hetzner'in Türk-SCC imzalaması belirsiz.

Ürün sahibi (2026-07-22): **"kapsamdan çıkaralım, şu anda kendi işletmem dışında kullanıma kapalı bu proje."** Ürün tek tenant, dışa satılmıyor, kullanıcıları işletmenin kendi personeli.

### Karar

- **K1 — A4 pilot kapsamından ÇIKARILDI.** Cutover A4 beklenmeden yapılır; go/no-go kapısı değildir.
- **K2 — Zaten kapı OLMADIĞI teyit edildi.** ADR-031 K10'un go/no-go ön-koşulu **KVKK envanteri**dir (`kvkk-data-inventory.md`) ve o S82'de yazıldı ✅. A4 ondan ayrı bir kalemdi; kapsam çıkışı K10'u değiştirmez.
- **K3 — Envanter ve teknik önlemler DEĞİŞMEZ:** telefon maskeleme (ADR-016), audit deny-list, `age` ile şifreli off-site yedek, retention/purge, PII-safe `print_jobs.meta`. Bunlar koddadır ve kaldırılmaz.

### Dürüst kayıt — bu bir "yükümlülük yok" kararı DEĞİL

**KVKK yükümlülüğü ürünün dışa kapalı olmasından değil, kişisel veri işlenmesinden doğar.** Prod'da **1469 müşteri · 1008 telefon · 124 adres** var ve bunlar işletmenin *müşterilerine* aittir; veriler **Almanya'da** (Hetzner) tutulur → m.9 yurt dışı aktarım konusu açıktır. Bu amendment yükümlülüğü ortadan kaldırmaz; **ürün sahibinin bilinçli risk kabulü ve ertelemesidir**. Karar, işletme sahibinin kendi hukuki riskini üstlenmesiyle alınmıştır.

**Yeniden gündeme gelme tetikleyicileri (kayda geçer):** (a) ürünün **başka bir işletmeye** açılması — çok-tenant'a geçiş bu kararı **geçersiz kılar**; (b) müşteriden veri talebi/şikâyeti; (c) avukat onayının gelmesi (paket zaten execute-hazır: `aydinlatma-metni-taslak.md`, [ALANLAR] dolu).

### Sonuçlar

- (+) Cutover hukuki bir dış bağımlılığa bağlı kalmaz; kritik yol kısalır.
- (+) Teknik KVKK önlemleri (maskeleme/şifreleme/retention) yerinde kaldığı için veri güvenliği seviyesi düşmez.
- (−) Aydınlatma metni yayınlanmamış olarak kalır → **açık hukuki risk**, sahibi ürün sahibidir.
- (−) İkinci bir işletme gündeme gelirse bu kalem **cutover değil, satış ön-koşulu** olarak geri döner (K1'in sınırı).

---

## ADR-031 Amendment 4 — Garson Mobil Uygulaması Halka Açık Mağaza Dağıtımına Geçiyor (App Store + Google Play); Ad-Hoc Kanal Geçici Yedek

- **Durum**: **Accepted** (2026-08-20, Session 113) — ürün sahibi kararı, iki AskUserQuestion turuyla netleşti. **Bu amendment ADR-031 K9 ve Amendment 1 K1'in "store/TestFlight kapsam dışı" hükmünü BİLİNÇLİ OLARAK TERSİNE ÇEVİRİR.**
- **Tarih**: 2026-08-20

### Bağlam

**Eski karar ve gerekçesi.** ADR-031 K9 (Session 81) ve Amendment 1 (Session 98) dağıtımı **yalnız ad-hoc/internal** ile sınırlamıştı: Android'de EAS build çıktısı APK'nın doğrudan sideload'u, iOS'ta EAS ad-hoc profil + `eas device:create` ile UDID kaydı (≤100 cihaz). Gerekçe tek kelimeyle **pilot hızıydı**: Apple/Google inceleme kuyruğunu beklemeden cihaza kurmak, gizlilik politikası/ekran görüntüsü/veri-beyanı gibi mağaza artefaktlarını üretmeden ilerlemek. Cihaz sayısı bir avuç olduğu için 100 cihaz sınırı da bağlayıcı değildi.

**Gerekçenin geçersizleşmesi.** Sistem 24 Temmuz'daki go-live'dan bu yana **pilot değil, canlı üretim**. "Hızlı pilot" ödünleşiminin karşılığı kalmadı; yerine kalıcı bir operasyon yükü geçti.

**Somut tetikleyici olay (2026-08-20).** Önceki EAS build'in Android APK indirme bağlantısı (`expo.dev/artifacts/...`) **süresi dolduğu için öldü** (Expo build artifact'leri yaklaşık 2-3 hafta sonra siliniyor). Garson cihazına kurulum yapılamadı; yalnız dağıtım linkini geri kazanmak için **yeni bir EAS build almak zorunda kalındı**. Yani "ad-hoc = kolay" vaadi pratikte tutmadı. Ad-hoc kanalın yapısal kırılganlıkları:

1. **Ölümlü link** — her artifact expire'ında yeniden build + yeniden dağıtım (kod değişmese bile).
2. **iOS'ta cihaz-başına tören** — her yeni iPhone için `eas device:create` + UDID kaydı + **yeniden build**; profil yenilenmesi gerekiyor.
3. **Otomatik güncelleme yok** — OTA (ADR-031 Amd2) yalnız JS katmanını taşır; native değişiklikte yine elden kurulum.
4. **Kurulum sürtünmesi** — Android'de "bilinmeyen kaynak" izni, iOS'ta profil güveni; her yeni garson için tekrar.

Mağaza dağıtımı bunların hepsini kalıcı çözer: link ölmez, kurulum mağazadan tek dokunuş, native güncelleme otomatik iner, iOS'ta cihaz kaydı tamamen ortadan kalkar.

**Ürün sahibine sunulan hafif alternatif reddedildi.** Play Internal Testing + TestFlight Internal Testing (gizli listeler, incelemesiz/hafif-incelemeli, e-posta ile davet) önerildi; ürün sahibi **açıkça reddetti** ve **tam halka açık yayın + tam inceleme + gizlilik politikası sayfası** gerektiren yolu seçti. Bu ADR o kararı kayda geçirir; alternatifin reddi bilinçlidir (aşağıda "Alternatifler").

**Mevcut teknik durum (kod-doğrulanmış, 2026-08-20).**

- `apps/mobile/eas.json`: 3 profil (`development`, `preview`, `production`), **üçü de `"distribution": "internal"`**; `cli.appVersionSource: "remote"`; `production.android.buildType: "apk"` — mağaza AAB ister, bu profil olduğu gibi mağazaya YÜKLENEMEZ. **`submit` bölümü YOK.**
- `apps/mobile/app.json`: `ios.bundleIdentifier` = `com.restoranpos.garson`, `android.package` = `com.restoranpos.garson` (ikisi aynı, sorun yok), `ios.supportsTablet: false`, `ios.infoPlist.ITSAppUsesNonExemptEncryption: false` (mevcut — Apple export-compliance sorusunu kısa devre yapar, KORUNUR), `version: "0.0.1"`, `icon: ./assets/icon.png`, `android.adaptiveIcon.foregroundImage: ./assets/adaptive-icon.png`.
- Apple Developer hesabı **mevcut** (bireysel enrollment, ~$99/yıl — Amd1 K3'te doğrulanmıştı).
- Google Play Developer hesabı **YOK** ($25 tek seferlik) — [USER] açacak.
- KVKK veri envanteri mevcut: `docs/compliance/kvkk-data-inventory.md` — mağaza gizlilik beyanlarının **tek türetme kaynağı** budur.

### Karar

**K1 — Kapsam: YALNIZ garson (waiter) mobil uygulaması mağazaya çıkar.** `apps/mobile` (bundle/package `com.restoranpos.garson`) App Store ve Google Play'de **halka açık** yayınlanır. **Web (`apps/web`: kasiyer, müdür, mutfak/KDS) DOKUNULMAZ** — tarayıcıdan açılmaya devam eder, native app'i yoktur ve **olmayacaktır**. **Kapsam kilidi:** web için native sarmalayıcı (Capacitor/TWA/WebView shell), tablet desteği (`ios.supportsTablet: false` KORUNUR), ikinci bir mağaza uygulaması, macOS/iPad dağıtımı bu amendment'ın kapsamı DIŞINDADIR ve ayrı ADR gerektirir. `print-agent` ve `api` etkilenmez.

**K2 — Yeni `store` build profili eklenir; ad-hoc `production` profili GEÇİCİ olarak PARALEL yaşar.** `apps/mobile/eas.json`'a mağaza dağıtımına özel yeni bir profil eklenir (ad: `store`):
- `"distribution": "store"`, `"channel": "production"` (OTA kanalı ad-hoc `production` ile AYNI kalır — ADR-031 Amd2 kanal→branch tuzağı geçerli: her yayında `eas channel:view` ile doğrula),
- `"android": { "buildType": "app-bundle" }` (**AAB** — mağaza APK kabul etmez),
- iOS'ta store imzası (App Store dağıtım sertifikası + provisioning; `eas build` otomatik üretir),
- `"node": "22.17.0"` (mevcut `production` ile aynı toolchain).

Mevcut `production` (ad-hoc/APK) profili **SİLİNMEZ**. Gerekçe: geçiş döneminde mağaza inceleme kuyruğu takılırsa ya da canlıda acil bir düzeltme mağaza incelemesini bekleyemezse sideload kaçış yolu açık kalmalı (canlı üretim postürü: geri-alınabilirlik).

> **`production` (ad-hoc) profilinin KAPANIŞ KOŞULU:** Mağaza sürümü **her iki mağazada da yayında** olduktan ve **en az bir haftalık canlı servis** boyunca (kurulum + giriş + sipariş gönderme + OTA inişi) sorunsuz çalıştıktan sonra ad-hoc kanal kullanımdan kaldırılır; `production` profili `eas.json`'dan silinir veya yalnız acil-durum profili olarak açıkça yorumlanır. Bu kapanış ayrı bir ADR gerektirmez — bu maddenin uygulanmasıdır.

**K3 — Uygulama sürümü mağaza-uyumlu hale getirilir.** `app.json`'daki `version: "0.0.1"` mağaza vitrininde görünen pazarlama sürümüdür; ilk mağaza yayınında **`1.0.0`**'a yükseltilir. `cli.appVersionSource: "remote"` KORUNUR (build/versionCode sayacını EAS yönetir; elle `buildNumber`/`versionCode` YAZILMAZ).

**K4 — Gizlilik politikası MEVCUT prod domain'de barınır: `https://restoranpos.org/privacy`.** Yeni domain, yeni hosting, üçüncü-taraf politika üreticisi **YOKTUR**. Uygulama tekniği implementer'a bırakılır (web SPA'ya public route ya da Nginx'ten statik HTML servisi) — tek bağlayıcı kısıt: **giriş gerektirmeden, halka açık, kalıcı bir URL** olmalı (Apple ve Google inceleme botları anonim erişir; auth arkasındaki sayfa RED sebebidir). İçerik **`docs/compliance/kvkk-data-inventory.md`'den türetilir**, uydurulmaz; Türkçe yazılır. Aynı URL hem App Store Connect "Privacy Policy URL" hem Play Console "Privacy policy" alanına girilir.

**K5 — Destek kanalı: e-posta yeterlidir; ayrı destek sitesi YAPILMAZ.** Her iki mağaza da bir destek iletişimi ister. Karar: **tek bir destek e-posta adresi** (ürün sahibinin belirleyeceği adres) + gizlilik politikası sayfasının altında görünen aynı iletişim bilgisi. Play Console "Support email" zorunlu alanı bununla doldurulur; App Store Connect'te Support URL istenirse `https://restoranpos.org/privacy` (iletişim bölümü içeren) verilir — **ayrı `/support` sayfası opsiyoneldir, zorunlu iş kalemi değildir.**

**K6 — Mağaza vitrin artefaktları (Türkçe, "İş / Business" kategorisi).** Uygulama adı `Restoran POS Garson` (mevcut `expo.name`) korunur. Açıklama ve anahtar kelimeler **Türkçe** yazılır ve uygulamanın gerçek işlevini anlatır: restoran personeli için masa/adisyon/sipariş yönetimi. Kategori: **İş (Business)** — "Yiyecek ve İçecek" DEĞİL (bu uygulama tüketiciye değil personele hizmet eder; yanlış kategori inceleme sorusu doğurur). Ekran görüntüleri **gerçek cihaz veya emulator'dan** alınır (mockup/render değil): iOS için 6.7" ve 6.5" boyutları, Android için telefon boyutu; en az 3'er adet, gerçek ekranlar (Masalar, Sipariş, Adisyon). Ekran görüntülerinde **gerçek müşteri adı/telefonu GÖRÜNMEZ** (ADR-024 PII disiplini mağaza vitrinine de uygulanır — demo veri kullanılır veya maskelenir).

**K7 — İkon: DİLAN PİDE logosu native ikon olarak gömülü OLMALI.** Session 106'da logonun web'de canlı olduğu ama mobilde "OTA ile inmez, ayrı build gerekir" notu düşülmüştü. `apps/mobile/assets/icon.png` ve `assets/adaptive-icon.png` dosyaları mevcuttur ancak **içeriklerinin güncel marka logosu mu yoksa Expo varsayılanı mı olduğu bu ADR tarafından doğrulanmamıştır**; implementer **store build'i almadan ÖNCE** görsel olarak doğrular ve gerekiyorsa değiştirir. Varsayılan Expo ikonuyla mağazaya gönderim **yapılmaz** (hem marka hatası hem Apple 4.3/metadata sorusu riski). Android `adaptiveIcon.backgroundColor: "#D4A24C"` marka rengiyle uyumlu, korunur.

> 🔗 **GÜNCELLEME — ADR-043 (2026-10-16):** bu hesabın **tenant'ı değişiyor.** K8 "prod ortamda gerçek ama düşük yetkili bir hesap" derken tek tenant vardı, dolayısıyla hesap **canlı restoranın** tenant'ında açılmıştı ve incelemeci gerçek masaları/adisyonları görüyordu. ADR-043 ile mağaza-inceleme hesabı **demo tenant'a** taşınır (yeni hesap açılır, eskisi devre dışı bırakılır). **Aşağıdaki şifre-saklama kuralları aynen geçerlidir.** ⚠️ Sıra bağlayıcı (ADR-043 K6): eski hesap, iki mağaza konsolu yeni kimlikle güncellenmeden **kapatılmaz** — ters sıra süren Play incelemesini kırar.

**K8 — Apple Guideline 2.1 demo hesabı ZORUNLU (kabul edilen risk).** Uygulama **hesapsız hiçbir işlev sunmaz** (tek-kiracılı, garson girişi zorunlu). Apple inceleme ekibi bu durumda **çalışan bir demo hesap ister**; verilmezse "Guideline 2.1 – Information Needed" ile reddedilir. Karar: App Store Connect **"App Review Information → Sign-In Required"** alanına, prod ortamda **gerçek ama düşük yetkili tek bir hesap** (ör. `waiter` rolünde tek bir "demo garson" kullanıcısı) kullanıcı adı/şifresi girilir. Kısıtlar:
- Hesap **admin/müdür DEĞİL**, rolü `waiter` — rapor/ayar/PII ekranlarına erişemez (ADR-034 RBAC).
- Şifre **repoya, ADR'ye, commit'e YAZILMAZ**; yalnız App Store Connect formuna girilir.
- İnceleme notlarına Türkçe/İngilizce kısa açıklama eklenir: uygulamanın tek bir restoranın personeline yönelik dahili bir operasyon aracı olduğu, halka açık bir tüketici hizmeti sunmadığı.
- Aynı hesap Play Console "App access" bölümüne de girilir (Google da giriş-gerektiren uygulamalar için kimlik bilgisi ister).

**K9 — Gizlilik/veri beyanı formları `kvkk-data-inventory.md`'den türetilir.** App Store "App Privacy" ve Play "Data safety" formlarının ikisi de beyan ister ve **yanlış beyan mağazadan kaldırma sebebidir**. İmplementer için bağlayıcı kontrol listesi (kesin cevaplar envanterden teyit edilerek doldurulur):
- Toplanan/işlenen veri: **personel kimliği** (kullanıcı adı/ad, rol), **sipariş ve işlem verisi** (uygulama içi aktivite), **müşteri adı/telefonu** (paket servis/Caller ID akışı — kullanıcıya ait değil, işletme müşterisine ait; formda "Contact Info" olarak beyan edilir), **cihaz/teknik log**.
- **Üçüncü taraflarla paylaşım: YOK.** Veri yalnız işletmenin kendi sunucusuna (Hetzner/Almanya, `restoranpos.org`) gider.
- **Reklam: YOK. Üçüncü-taraf izleme/analytics: YOK.** Uygulama içi satın alma YOK.
- Veri **transit halinde şifrelenir** (HTTPS/TLS); silme talebi kanalı gizlilik politikasında belirtilen e-postadır.
- Beyan ile envanter arasında çelişki çıkarsa **envanter güncellenir**, beyan uydurulmaz.

**K10 — Submission mekaniği: uygulama KAYDI insan eliyle, sonraki yüklemeler `eas submit` ile.** `eas.json`'da bugün **`submit` bölümü YOKTUR**; implementer ekler (iOS için Apple ID/ASC App ID veya App Store Connect API key referansı; Android için service account key yolu — **anahtar dosyaları repoya COMMIT EDİLMEZ**, gitignore + yerel/ortam değişkeni). Ancak:
- **App Store Connect'te ve Play Console'da uygulamanın İLK KEZ oluşturulması, mağaza listeleme bilgilerinin girilmesi, formların doldurulması ve "İncelemeye Gönder" butonuna basılması web konsolundan, [USER] tarafından yapılır.** `eas submit` yalnız **binary yükler**; uygulama kaydı, vitrin metinleri, gizlilik formları ve gönderim onayı otomatize edilmez.
- Bu ayrım [USER] iş kalemleri listesinde açıkça işaretlenmiştir.

### İş kalemleri

**[KOD/AI hazırlar]**

1. `apps/mobile/eas.json` → yeni `store` profili (Android `app-bundle`, iOS store dağıtımı, `channel: "production"`); mevcut `production` profili DOKUNULMADAN kalır (K2).
2. `apps/mobile/eas.json` → `submit` bölümü (iOS + Android), sırlar dışarıda (K10).
3. `apps/mobile/app.json` → `version: "0.0.1"` → `"1.0.0"` (K3). `appVersionSource: "remote"`, `supportsTablet: false`, `ITSAppUsesNonExemptEncryption: false` DEĞİŞMEZ.
4. İkon doğrulama/düzeltme: `assets/icon.png` + `assets/adaptive-icon.png` gerçekten DİLAN PİDE logosu mu? Değilse değiştir (K7).
5. Gizlilik politikası sayfası: `https://restoranpos.org/privacy`, auth'suz erişilebilir, Türkçe, içerik `docs/compliance/kvkk-data-inventory.md`'den türetilmiş (K4). Kullanıcıya görünen metin i18n disiplinine tabidir (statik HTML ise Türkçe sabit metin kabul; SPA route ise `t()` key).
6. Mağaza vitrin metinleri taslağı (Türkçe başlık/kısa açıklama/tam açıklama/anahtar kelimeler, kategori: İş) — repoda taslak olarak hazırlanır, [USER] konsola yapıştırır (K6).
7. Ekran görüntüleri: iOS 6.7"/6.5" + Android telefon, gerçek ekranlar, PII'siz (K6).
8. Gizlilik/veri-güvenliği beyan **cevap tablosu** (App Privacy + Data safety alan-alan doldurulmuş, envanterden türetilmiş) — [USER] konsola işler (K9).
9. `store` profiliyle ilk build'lerin alınması (`eas build -p ios --profile store`, `eas build -p android --profile store`) ve artifact doğrulaması.
10. ADR-031 K9 / Amd1'in bu amendment ile supersede edildiğine dair çapraz not; `docs/context-anchor.md` §2 güncellemesi.

**[USER yapmalı — Claude yapamaz]**

1. **Google Play Developer hesabı açılması + $25 ödeme** (yeni hesap; kimlik doğrulama süreci gün alabilir).
2. Play Console'da **uygulama kaydının oluşturulması** (`com.restoranpos.garson`), gerekiyorsa **hesap/vergi/banka bilgisi** (ücretsiz uygulama için ödeme profili genelde gerekmez, Google isterse [USER] tamamlar).
3. App Store Connect'te **App Store dağıtımlı yeni sürümün oluşturulması** (mevcut ad-hoc/internal kaydın yanına; aynı bundle ID `com.restoranpos.garson`).
4. **Demo garson hesabının prod'da oluşturulması** ve kimlik bilgisinin App Store Connect "Sign-In Required" + Play "App access" alanlarına girilmesi (K8) — şifre chat'e/repoya yazılmaz.
5. **Destek e-posta adresinin belirlenmesi** (K5).
6. Vitrin metinleri, ekran görüntüleri ve gizlilik/veri-güvenliği formlarının konsola girilmesi.
7. **Her iki mağazada "İncelemeye Gönder" butonuna basılması** ve inceleme geri bildirimlerinin iletilmesi.
8. Apple: bireysel enrollment olduğu için mağaza vitrininde **geliştirici adı kişisel ad olarak görünür** — bunun kabul edildiğinin teyidi (işletme adıyla görünmesi ayrı bir kurumsal enrollment gerektirir, bu ADR kapsamında DEĞİL).

### Definition of Done

- [ ] `eas.json`'da `store` profili var; Android `app-bundle` üretiyor, iOS store-imzalı; `production` (ad-hoc) profili bozulmadan duruyor.
- [ ] `eas.json`'da `submit` bölümü var; hiçbir kimlik bilgisi/anahtar dosyası repoya commit edilmemiş.
- [ ] `app.json` `version` = `1.0.0`; `appVersionSource: "remote"` korunmuş.
- [ ] Native ikon **doğrulanmış** DİLAN PİDE logosu (Expo varsayılanı değil), iOS + Android adaptive.
- [ ] `https://restoranpos.org/privacy` **canlı**, **anonim** (çıkış yapılmış tarayıcı/curl ile) erişilebilir, Türkçe, envanterle tutarlı.
- [ ] Gizlilik/veri-güvenliği beyan cevap tablosu hazır ve `docs/compliance/kvkk-data-inventory.md` ile çelişmiyor.
- [ ] Ekran görüntüleri (iOS 6.7"/6.5" + Android telefon) hazır ve **PII içermiyor**.
- [ ] Türkçe vitrin metinleri + kategori (İş) hazır.
- [ ] Demo garson hesabı prod'da çalışıyor (giriş + masa listesi görülüyor), rolü `waiter`, kimlik bilgisi yalnız mağaza konsollarında.
- [ ] `store` profiliyle iOS + Android build'leri başarıyla alındı; **APK değil AAB** üretildiği doğrulandı.
- [ ] Her iki mağazaya gönderim yapıldı; sonuç (kabul/red + gerekçe) bu ADR'ye not olarak eklendi.
- [ ] Mağaza sürümü canlıda doğrulandı: mağazadan kurulum → giriş → sipariş gönderme → OTA'nın (`production` kanalı) mağaza build'ine indiği teyit edildi (`eas channel:view`).

### Alternatifler

1. **Ad-hoc/internal dağıtımda kalmak (statüko, ADR-031 K9 + Amd1).** (+) Sıfır inceleme, sıfır mağaza artefaktı. (−) **Bugün somut olarak başarısız oldu**: artifact linki expire oldu, kurulum yapılamadı, gereksiz build alındı; iOS'ta her yeni cihaz rebuild ister; native güncelleme elle. **Reddedildi** — canlı üretimde sürdürülemez.
2. **Play Internal Testing + TestFlight Internal Testing (hafif yol).** (+) İnceleme yok/hafif, gizlilik politikası ve vitrin artefaktı gerekmez, link ölmez, otomatik güncelleme gelir. (−) Kurulum yine davet/e-posta gerektirir, TestFlight build'leri 90 günde expire eder, uygulama halka açık aranabilir değildir. **Ürün sahibine önerildi, açıkça reddedildi** — kurulum kolaylığı için tam halka açık yayın tercih edildi.
3. **Yalnız Google Play'e çıkmak, iOS'u ad-hoc bırakmak.** (+) $25 ile hızlı kazanım, Apple incelemesi yok. (−) Asıl cihaz-kayıt acısı iOS tarafında (`eas device:create` + rebuild); iki farklı dağıtım modeli operasyonel karmaşa yaratır. **Reddedildi** — sorunun ağır ucunu çözmüyor.
4. **Web'i PWA/TWA olarak paketleyip tek uygulamayla ilerlemek.** (+) Tek kod tabanı. (−) Kapsam patlaması, mevcut çalışan RN uygulamasının atılması, ADR-026 mobil mimarisinin iptali. **Reddedildi** — K1 kapsam kilidi.

### Kapsam kilidi gerekçesi

Bu **yeni bir ürün özelliği DEĞİL, mevcut uygulamanın dağıtım kanalı değişikliğidir** — kullanıcıya görünen hiçbir ekran/akış değişmez. v3'te mağaza kavramı hiç yoktu (Electron masaüstü); v5.0 MVP listesinde de yoktu. Dolayısıyla **bilinçli bir kapsam genişlemesidir** ve CLAUDE.md core directive #6 uyarınca burada gerekçelendirilmiştir: (a) ürün sahibinin açık kararı, (b) ADR-031 K9/Amd1'in tek gerekçesi olan "pilot hızı" go-live ile geçersizleşti, (c) ad-hoc kanalın kırılganlığı **kanıtlandı** (2026-08-20 artifact expire vakası). Genişleme dağıtım katmanıyla sınırlıdır; ürün kapsamı (v3 pariteli garson işlevleri) DEĞİŞMEZ.

### Kabul edilen riskler

- **Apple ilk turda reddedebilir.** Guideline 2.1 (demo hesap), 4.2 (minimum işlevsellik — "bu sadece bir iç araç" itirazı), 5.1.1 (veri toplama gerekçesi) tipik ilk-tur konularıdır. **İterasyon beklenir**; red bir başarısızlık değil, normal döngüdür. Azaltım: K8 demo hesabı + inceleme notunda "tek işletmenin personeline yönelik dahili operasyon aracı" açıklaması.
- **Halka açık yayın = uygulama herkesçe indirilebilir.** İndiren yabancı **hesapsız hiçbir veri göremez** (tek-kiracılı, giriş zorunlu, RBAC ADR-034). Yine de giriş ekranı halka açık bir yüzeydir: rate-limit ve kilitleme (ADR-002) yerinde olmalı; **demo hesabın yetkisi dar tutulmalı** ve gerekirse sonradan pasifleştirilmelidir.
- **Google Play hesabı + ödeme [USER] bağımlıdır**; kimlik doğrulama günler sürebilir → Android yayını Apple'dan sonraya kayabilir. Bu takvim riski kabul edilir; ad-hoc kanal (K2) bu süre boyunca yedektir.
- **Mağaza incelemesi acil düzeltmeleri yavaşlatır.** Native değişiklik gerektiren acil bir hata mağaza kuyruğunu bekler. Azaltım: OTA (ADR-031 Amd2) JS-katmanı düzeltmelerini anında taşır; native acil durumda ad-hoc `production` profili kapanış koşuluna kadar açık kalır.
- **Bireysel Apple enrollment** → vitrin geliştirici adı kişiseldir (ticari unvan değil). Kurumsal görünüm gerekirse ayrı ADR.
- **Sürekli yükümlülük doğar**: yıllık $99 Apple, platform politika değişiklikleri, hedef SDK zorunlulukları (Google Play yıllık `targetSdkVersion` yükseltme dayatır), gizlilik beyanının güncel tutulması. Bu, ad-hoc kanalda olmayan yeni bir bakım yüküdür — kalıcı dağıtım kolaylığı karşılığında **kabul edilir**.

### Sonuçlar

- (+) Kurulum kalıcı olarak çözülür: ölmeyen link, mağazadan tek dokunuş kurulum, otomatik native güncelleme.
- (+) iOS'ta `eas device:create` / UDID / ≤100 cihaz töreni **tamamen ortadan kalkar**.
- (+) Yeni garson/cihaz eklemek operasyonel bir olay olmaktan çıkar.
- (+) Gizlilik politikası sayfası KVKK duruşunu da güçlendirir (ADR-031 Amd3'te yayınlanmamış bırakılan aydınlatma yükümlülüğüne kısmi bir cevap üretir — **tam m.9 paketinin yerini TUTMAZ**, o kalem hâlâ açıktır).
- (−) İlk yayın için gerçek bir hazırlık yükü (formlar, ekran görüntüleri, politika sayfası, demo hesap) ve inceleme gecikmesi.
- (−) Kalıcı platform bağımlılığı ve yıllık maliyet/bakım yükü.
- (−) Acil native düzeltmeler mağaza kuyruğuna tabi olur.

<!-- ADR-031 Amd4 ACCEPTED (2026-08-20, S113) — GARSON MOBİL APP HALKA AÇIK MAĞAZA DAĞITIMI (App Store + Google Play). ADR-031 K9 + Amd1 "store kapsam dışı" TERSİNE ÇEVRİLDİ. Gerekçe geçersizleşti: pilot bitti (go-live 24 Tem), 2026-08-20'de EAS APK artifact linki EXPIRE oldu (~2-3 hafta), garson kuramadı, gereksiz rebuild. Hafif alternatif (Play Internal + TestFlight Internal) ürün sahibine SUNULDU, AÇIKÇA REDDEDİLDİ. KARARLAR: K1 yalnız apps/mobile (com.restoranpos.garson); WEB DOKUNULMAZ, native sarmalayıcı/tablet/2. app KAPSAM DIŞI. K2 yeni `store` profili (Android app-bundle=AAB, iOS store-signed, channel production); ad-hoc `production` profili PARALEL kalır, KAPANIŞ KOŞULU: iki mağazada yayın + 1 hafta sorunsuz canlı → kaldır. K3 app.json version 0.0.1→1.0.0, appVersionSource remote korunur. K4 gizlilik politikası restoranpos.org/privacy (MEVCUT domain, yeni hosting YOK), AUTH'SUZ erişilebilir, içerik docs/compliance/kvkk-data-inventory.md'den türetilir. K5 destek = tek e-posta, ayrı /support sayfası opsiyonel. K6 vitrin TR, kategori İŞ/Business (Yiyecek-İçecek DEĞİL), ekran görüntüleri gerçek cihaz iOS 6.7"/6.5" + Android telefon, PII YOK. K7 ikon DİLAN PİDE logosu ZORUNLU; assets/icon.png içeriği DOĞRULANMADI, implementer teyit eder, Expo varsayılanıyla gönderim YASAK. K8 Apple GL 2.1 demo hesap ZORUNLU (hesapsız işlev yok) → ASC Sign-In Required'a düşük-yetkili `waiter` demo hesabı; şifre REPOYA YAZILMAZ; aynısı Play App access. K9 App Privacy + Data safety envanterden türetilir: personel kimliği/sipariş aktivitesi/müşteri adı-telefonu(Contact Info)/teknik log; 3.taraf paylaşım YOK, reklam/izleme YOK, IAP YOK. K10 eas.json'da submit bölümü YOK→implementer ekler (sırlar commit EDİLMEZ); ANCAK uygulama İLK KAYDI + vitrin + formlar + "İncelemeye Gönder" WEB KONSOLDAN [USER]; eas submit yalnız binary yükler. [USER] ÖN-KOŞUL: Play Developer hesabı+$25 · Play app kaydı(+gerekirse vergi/banka) · ASC'de App Store dağıtımlı sürüm · demo garson hesabı+kimlik girişi · destek e-postası · vitrin/form girişi · GÖNDER butonu · bireysel enrollment=kişisel geliştirici adı teyidi. RİSK: Apple ilk tur RED olabilir (GL 2.1/4.2/5.1.1) iterasyon normal · halka açık indirilebilir ama hesapsız veri YOK (ADR-002 rate-limit + ADR-034 RBAC) · Play hesabı gecikmesi Android'i öteleyebilir · mağaza kuyruğu acil native fix'i yavaşlatır (OTA JS'i kurtarır) · yıllık $99 + targetSdk zorunlulukları yeni bakım yükü. KAPSAM KİLİDİ: özellik değil DAĞITIM KANALI değişikliği; v3'te yoktu, MVP'de yoktu → bilinçli genişleme, gerekçe kayıtlı. NOT: /privacy KVKK m.9 aydınlatma paketinin (Amd3'te ertelendi) YERİNİ TUTMAZ. -->

---

