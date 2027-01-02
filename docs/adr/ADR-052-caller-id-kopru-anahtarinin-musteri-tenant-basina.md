## ADR-052: Caller ID köprü anahtarının müşteri (tenant) başına ayrılması — `BRIDGE_TOKEN` tek platform sırrından, anahtarın kendisinden çözülen **tenant'a bağlı köprü anahtarına** (`cb1_`); eski ortak anahtar hemen canlı tenant'a kilitlenir, ölçülerek kaldırılır

- **Durum**: **Accepted** (2026-11-26 — ürün sahibi S1-S5'teki önerilerin **hepsini aynen** kabul etti: PR-1 bir sonraki gece yayınında, kalan ikinci müşteri Caller ID kurmadan önce · dükkân geçişi kapalıyken açılış öncesi · yeni müşteriye anahtarı ürün sahibi dosyayla verir, müdür ekranı yok · eski anahtar 7 gün kullanılmayınca kapanır · çalınan anahtar yalnız o restoranda hemen iptal)
- **Tarih**: 2026-11-26
- **İlişki**: ADR-050 K6 (bu ADR'yi açan tespit) + K4 sır envanteri satırı `BRIDGE_TOKEN` · ADR-016 §11 + §12 Amd2 (köprü uç noktası, `X-Tenant-Id` başlığı) · **ADR-044 K1/K2/K3** (print agent `pk2_` tenant'a bağlı kayıt anahtarı — **yeniden kullanılan desen**) · **ADR-042 K2 + K5** (kendini-tanımlayan `rt1_` refresh token, SHA-256 hash; *"önek kapsam seçer, güven vermez"*) · ADR-041 (force-RLS, komut-spesifik policy) · ADR-049 (genişlet/daralt; additive'e down yazılmaz) · ADR-046 K3/K10 (satılan ürün, güvenlik ön koşulları) · ADR-051 bulgu (l) (`BRIDGE_TOKEN` yeni sunucuda yeniden üretilemeyen tek dış eşleşme) · ADR-040 (PII redaksiyon tek kaynağı) · `deploy.md` §12.2, §12.5
- **Bu ADR ne DEĞİL:** müdür ekranında anahtar üretme/gösterme (S3'e bağlı, şimdi yok) · köprünün print agent gibi JWT'li kayıt akışına geçmesi (Alternatif D) · kilitli/ödemesiz müşterinin Caller ID'sinin kapatılması (ADR-046 abonelik ADR'sinin işi; buraya yalnız kanca bırakılır) · `rawPhone` redaksiyon politikası (yan bulgu, `security-reviewer`'a not) · köprünün çevrimdışı kuyruğu.

### Bağlam

**Neden şimdi.** Ürün başka restoranlara satılıyor (ADR-046). Bugünkü düzende ikinci bir müşteri Caller ID kurduğunda **bizim restoranımızın kullandığı sırrın aynısını** alır. O sırrı taşıyan herkes, isteğe istediği restoranın kimliğini yazarak **herhangi bir müşterinin** sistemine sahte "arayan var" kaydı düşürebilir. ADR-050 K6 bunu tespit edip ayrı ADR'ye bıraktı; ikinci müşteri Caller ID kurmadan önce kapanmalı.

**Ölçülen / koddan tespit edilen durum (2026-11-26):**

| # | Bulgu | Kaynak |
|---|---|---|
| (a) | Kodda tespit: `requireBridgeToken(expected)` `X-Bridge-Token` başlığını **tek** platform değişkeni `BRIDGE_TOKEN` ile `timingSafeEqual` üzerinden karşılaştırıyor; ardından `requireTenantHeader()` **istemcinin gönderdiği** `X-Tenant-Id` UUID'sini yalnız biçim kontrolüyle `req.tenantId` yapıyor. Token ile tenant arasında **hiçbir bağ yok** → tek sırrı bilen, başlığı değiştirerek **her tenant'a** yazar | `apps/api/src/middleware/bridge-token.ts:40-70` · `apps/api/src/index.ts:230` · `apps/api/src/routes/caller-id/index.ts:225-232` |
| (b) | Kodda tespit: `POST /bridge/caller-id/incoming` `withTenant(<başlıktaki tenant>)` altında `call_logs`'a `ringing` satırı yazar, telefonla müşteri arar, o tenant'ın istasyon kullanıcısına Socket.IO `caller.incoming` (müşteri kartıyla) yayınlar. Yanıt gövdesi yalnız `{accepted, reason, callLogId}` — **saldırgana müşteri verisi dönmez** | `apps/api/src/routes/caller-id/index.ts:256-382` |
| (c) | Etki sınıfı: **okuma sızıntısı değil, bütünlük/istismar.** Başka restorana sahte arama açılır penceresi (o restoranın gerçek müşteri kartıyla — personeli yanıltır), `call_logs`'a saldırganın seçtiği telefon numaralarıyla sahte kayıt (KVKK açısından o restoranın kayıtlarına uydurma kişisel veri), istasyon kullanıcısına gürültü. İnce kalıntı: yanıttaki `reason` değeri (`duplicate` / `masked_bypass`) hedef restoranın "bu numara son 5 sn'de aradı mı" ve atlama desenleri hakkında **zayıf bir kâhin** (oracle) bilgisi verir | (b) + kod okuması |
| (d) | Kodda tespit: rate-limit `bridgeIncomingLimiter` **IP başına** 60/dk, token kontrolünden **önce**. Kovalar tenant'a göre değil IP'ye göre ayrılıyor; tek sızmış sır birçok IP'den kullanılırsa tek tenant'a dakikada 60×IP sayısı kadar sahte arama düşebilir | `apps/api/src/routes/caller-id/index.ts:205-223` |
| (e) | Kodda tespit: ADR-016'nın asıl tasarımı *"Tenant ID token'dan resolve edilir (Print Agent gibi tenant-bound token)"* diyordu; uygulanan hâl (Amd2) tenant'ı **başlıktan** aldı ve paylaşımı "MVP tek-tenant'ta kabul, ayrı token v5.1" diye erteledi. Köprü kodundaki yorum hâlâ *"shared secret, tenant-bound on API side"* diyor — **doğru değil**. Doküman-kod sapması | `decisions.md` ADR-016 tablo satırı (`:9606`) ve `:9835` · `apps/caller-bridge/src/Http/BridgeApiClient.cs:11` |
| (f) | Kodda tespit: köprü sırrı **disk'te**, `appsettings.json` içinde (`Bridge.BridgeToken` + `Bridge.TenantId`); print agent'ın aksine env'de değil. Rotasyon reçetesi bugün **dosya taşıma + `.ps1`** (yapıştırma yasak) | `apps/caller-bridge/src/Configuration/BridgeOptions.cs:14,20` · `deploy.md` §12.5 |
| (g) | Kodda tespit: köprü her çağrıda token'ı gönderiyor (JWT/oturum yok) → doğrulama **her gelen aramada** koşar. Print agent kaydı ise yalnız açılışta koşar (bcrypt cost-12 orada uygun) | `BridgeApiClient.cs:36` · ADR-044 K1.8 |
| (h) | Kodda tespit: `X-Bridge-Token` başlığı PII/sır redaksiyon listesinde **YOK** (`SENSITIVE_HEADER_KEYS` yalnız `authorization`, `cookie`, `proxy-authorization`, `x-api-key`, `x-auth-token`, `set-cookie`). Bugün pino-http kullanılmadığı için başlıklar otomatik log'lanmıyor; *Doğrulanmamış:* Sentry olayının köprü yolunda istek başlıklarını taşıyıp taşımadığı | `packages/shared-types/src/pii.ts:35-42` · `apps/api/src/logger.ts:33-51` |
| (i) | Kodda tespit: köprü yolunun log'larında telefon numarası **yok** (yalnız `tenantId`, `callLogId`, `stationUserId`); köprü tarafı numarayı maskeleyerek log'luyor. Bu korunacak (KVKK: Caller ID verisi onaysız log'lanmaz) | `caller-id/index.ts:363-386` · `BridgeApiClient.cs:53` |
| (j) | Prod (2026-11-26, ürün sahibi bilgisi): 2 tenant (`dilan-pide` canlı + `demo`); köprü **yalnız** `dilan-pide`'de kurulu; köprünün `TenantId`'si = API `TENANT_ID` (README kuralı). ✅ **Prod'da ölçüldü (2026-11-26 17:5x TR, salt-okuma):** son 7 günün `call_logs` satırlarının **76/76**'sı `dilan-pide` tenant'ında (son satır 14:50 UTC) ve `/etc/restoran-pos/api.env` `TENANT_ID` = `dilan-pide` → canlı köprünün gönderdiği `X-Tenant-Id` = `TENANT_ID`; K5.1 kilidi canlı köprüyü kırmaz | `apps/caller-bridge/README.md:95` · prod `call_logs` |
| (k) | Kodda tespit: print agent ADR-016'daki "paylaşılan `BRIDGE_TOKEN`" kararına rağmen bu sırrı **kullanmıyor** (kendi kayıt anahtarı + JWT); `requireBridgeToken`'ın tek tüketicisi köprü uç noktası | `apps/api/src/middleware/print-agent-auth.ts:23` · grep |
| (l) | Kodda tespit: son migration `072` → bu ADR'nin migration'ı `073` (implementer koddan yeniden sayar — [[feedback_adr_prewritten_inventory_restale]]) | `packages/db/migrations/` |

### K1 — Kimlik modeli: tenant **anahtarın kendisinden çözülür**; `X-Tenant-Id` artık güven kaynağı değildir

1. Yeni anahtar biçimi: **`cb1_<32hex tenant uuid>_<43 karakter base64url>`** (32 bayt rastgele; `rt1_` / `pk2_` ile aynı kalıp). Önek **kapsam seçicidir, güven vermez** (ADR-042 K5 ilke kilidi aynen): yetki yalnız hash eşleşmesinden gelir ve hash **sunulan dizgenin tamamı** üzerinden alınır → öneki başka tenant'a çevirmek hash'i değiştirir, eşleşme bulunamaz.
2. Doğrulama sırası: önek parse → uuid → `tenants` **pre-context okuması** (`deleted_at IS NULL`; ADR-044 K1.1'in bugünkü rolle, BYPASSRLS'siz çalıştığı prod'da ölçülmüş yol) → `withTenant(<çözülen tenant>)` içinde K2 tablosunda hash araması → eşleşme yoksa 401.
3. `X-Tenant-Id` başlığı **isteğe bağlı** olur. Gelirse **çözülen tenant'a eşit olmak zorundadır**; değilse aynı 401. Böylece bugünkü köprü (başlığı hep gönderir) **kod değişikliği olmadan** çalışır ve yanlış yapılandırma (başka tenant'ın UUID'si) sessiz kalmaz.
4. **Tek tip hata, yeni kâhin yok:** biçim hatası · tenant yok/silinmiş · anahtar yok/iptal/süresi dolmuş · hash uyuşmaz · başlık uyuşmaz → hepsi mevcut **401 `BRIDGE_TOKEN_INVALID`** (yeni hata kodu eklenmez; ADR-044 K1.6 dersi). Bugünkü `400 TENANT_HEADER_INVALID` yalnız **eski dalda** (K5) kalır.
5. **Zamanlama:** tenant bulunamasa da hash sorgusu yine koşturulur (ADR-044 K1.7'nin eşleniği; SHA-256'da kukla bcrypt yerine "her iki sorgu her zaman" kuralı). Tenant UUID'si zaten tahmin edilemez (122 bit); amaç ek bilgi vermemek.
6. **Yeni dalın kuralları (security-reviewer 2026-11-26):** (i) `req.tenantId` **her zaman anahtardan çözülen** tenant'tır, başlıktan asla; (ii) `requireTenantHeader()` yeni dalda **koşmaz** (bugün `req.tenantId`'yi başlıktan yazıyor — `bridge-token.ts:60-70`); (iii) `cb1_` önekli bir token doğrulanamazsa **eski dala düşmez**, doğrudan 401; (iv) hash sorgusu filtreyi **sorgunun içinde** taşır: `key_hash = $1 AND revoked_at IS NULL AND (valid_until IS NULL OR valid_until > now())`; (v) başlık karşılaştırmasından önce iki taraf **normalize** edilir (önekteki 32 hex → küçük harf + tireli UUID; başlık küçük harfe) — bugünkü UUID regex'i `/i`, büyük harf gönderen geçerli köprü 401 almamalı.
7. **Kanca (bugün kod yok):** abonelik kilidi (ADR-046) geldiğinde "kilitli tenant'ın köprüsü reddedilir mi" kararı bu doğrulama noktasına bağlanır; bu ADR o davranışı **tanımlamaz**.

### K2 — Saklama: yeni tablo `caller_bridge_keys`, **yalnız SHA-256 hash**; print agent tablosu **yeniden kullanılmaz**

- Migration `073` (additive → ADR-049 gereği **down dosyası yazılmaz**): `id UUID PK` · `tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE` · `key_hash BYTEA NOT NULL UNIQUE` (SHA-256, 32 bayt) · `created_at TIMESTAMPTZ NOT NULL DEFAULT now()` · `created_by_user_id UUID NULL REFERENCES users(id) ON DELETE SET NULL` ([[feedback_soft_delete_actor_fk_check]]) · `valid_until TIMESTAMPTZ NULL` · `revoked_at TIMESTAMPTZ NULL` · `revoke_reason TEXT NULL` · `last_used_at TIMESTAMPTZ NULL`. Kısmi indeks `(tenant_id) WHERE revoked_at IS NULL`.
- **force-RLS + komut-spesifik policy** (SELECT / INSERT `tenant_id IS NOT NULL` / UPDATE; **DELETE policy yok + açık `REVOKE DELETE`**), `app_tenant` GRANT'leri ve `app_admin` SELECT **aynı migration'da**; `cron_purger` GRANT'i **yok** (denetim izi). Desen birebir `070_create_agent_registration_keys.sql` ([[feedback_generic_rls_policy_covers_all_commands]], GRANT ön-uçuşu). `COMMENT`'ler codegen JSDoc kaynağıdır.
- **Neden SHA-256, bcrypt değil:** anahtar parola değil, 256 bit rastgele değerdir (kaba kuvvetle bulunamaz); doğrulama **her aramada** koşar (bulgu g). 2 vCPU'lu sunucuda istek başına ~250 ms bcrypt, sızmış ya da sahte anahtarla yapılan sel saldırısında CPU'yu tüketen bir **büyüteç** olurdu. Emsal: kullanıcı refresh token'ları da SHA-256 (`apps/api/src/auth/refresh.ts:53`). Düz metin **hiçbir yerde** saklanmaz.
- **Neden `agent_registration_keys`'e `purpose` kolonu eklenmedi:** (i) günde ~1450 fişin aktığı, hatada sessizce susan baskı kayıt sorgusuna dokunmak gerekir; (ii) filtre unutulursa köprü anahtarı yazıcı kaydedebilir — **negatife dayanan güvence** ([[feedback_negative_guarantee_stays_green]]); (iii) aynı kolonda iki hash şeması (bcrypt + SHA-256) karışır. **Mekanizma** yeniden kullanılır (önek çözümü, tek tip 401, betik, grace, denetim izi), **tablo** değil.
- `last_used_at`: yalnız **başarılı** doğrulamadan sonra, en fazla **5 dakikada bir** yazılır (her aramada yazma yok). Geçişin doğrudan kanıtıdır ([[feedback_failclosed_auth_proof_via_touch_column]]).

### K3 — Anahtar verme (yeni müşteri) ve rotasyon: **ops betiği**, müdür ekranı DEĞİL (şimdilik)

1. Yeni betik `apps/api/scripts/caller-bridge-key.ts` (desen: `rotate-agent-key.ts`) üç kip: `issue` (ilk anahtar), `rotate` (yeni anahtar + eskiye `valid_until = now() + grace`), `revoke` (`--after-grace` ya da sızıntıda `--now`). Hedef tenant **argümanla açıkça**; `--actor` gerçek bir admin'e çözülemezse **çalışmayı reddeder**.
2. **Sır ekrana basılmaz** (ADR-050 K5/§12.1 kuralı, ADR-044'teki "stdout'a bir kez" deseninden **sıkı**): betik anahtarı `umask 077` ile `/root/caller-bridge-key-<slug>.txt` dosyasına yazar; stdout'a yalnız dosya yolu ve anahtar satırının `id`'si çıkar. Dosya dükkân PC'sine **dosya olarak** taşınır (RustDesk dosya aktarma), iş bitince sunucuda `shred -u`.
3. **Grace varsayılanı 7 gün** (min 1, max 30). Fark: köprü anahtarı **her aramada** kullanıldığı için grace bitince eski anahtar **hemen** susar (print agent'taki gibi "ilk restart'a kadar" değil) → betiğin `revoke --after-grace` kipi, önce K2'deki `last_used_at` ile **yeni anahtarın kullanıldığını** gösterir; yeni anahtar hiç kullanılmamışsa iptali reddeder (açık `--force-revoke` yok; sızıntıda `--now` ayrı ve bilinçli kiptir).
4. **Denetim:** üç olay `caller_bridge.key_issued` · `caller_bridge.key_rotated` · `caller_bridge.key_revoked` (snake_case — `audit_logs.event_type` CHECK deseni `^[a-z_]+\.[a-z_]+$`). Dört yer birlikte değişir: zod enum (`packages/shared-types/src/audit.ts`), allow-list (`packages/shared-domain/src/audit/allowed-keys.ts`), olay sayımı testleri, **api + web suite** ([[feedback_shared_types_enum_ripples_to_both_apps]]). Payload yalnız anahtar satırı `id`, `valid_until`, etkilenen satır sayısı; **anahtar, hash ya da parçası asla**.
5. **Katman 3 kancası:** anahtar üretme/rotasyon mantığı betiğin içine gömülmez, `apps/api` içinde betiğin çağırdığı tek bir servis fonksiyonuna konur. Self-servis kayıt (ADR-046 K3) "Caller ID kur" adımı isterse ileride bir uç nokta aynı fonksiyonu çağırır — o gün kendi ADR'siyle ve **S3 cevabına göre**.

### K4 — KVKK ve sır hijyeni

1. Köprü yolunda telefon numarası **log'lanmaz** (bulgu i korunur); yeni kod satırları (`legacy` sayacı, doğrulama hataları) yalnız `tenantId` ve anahtar satırı `id`'si taşır. **Doğrulama başarısızlığında `tenantId` bile log'lanmaz** (saldırganın seçtiği değer; yalnız sayaç).
2. `x-bridge-token` **`SENSITIVE_HEADER_KEYS`'e eklenir** (bulgu h) → pino + Sentry tek kaynaktan maskeler. Paylaşılan pakette değişiklik → api **ve** web suite koşulur.
3. **`rawPhone` redaksiyonu — security-reviewer 2026-11-26 ile karara yükseldi (should-fix, KVKK):** `pii.ts:17-32` yalnız **tam anahtar adını** eşliyor (`phone` var, `rawPhone` yok); serbest-metin regex'i (`pii.ts:55`) yalnız **10+ rakamlı** dizileri maskeliyor → 7 haneli yerel sabit hat (ör. `2123456`) gövde ya da doğrulama hatası log'lanırsa **açık** kalır. PR-1'de: `rawPhone` (ve `normalizedPhone`) anahtar listesine eklenir; "adında `phone` geçen her anahtar" genellemesi paylaşılan pakette daha geniş etkili olduğu için `security-reviewer` onayıyla tercih edilirse aynı PR'da.

### K5 — Geriye uyum: eski ortak anahtar **hemen canlı tenant'a kilitlenir**, sonra ölçülerek kaldırılır

1. **PR-1 (dükkâna dokunmadan, hemen):** eski dal (`cb1_` öneki olmayan token) bugünkü gibi `BRIDGE_TOKEN` ile karşılaştırılır **ve** `X-Tenant-Id` yalnız API'nin `TENANT_ID` değerine (canlı tenant) eşitse kabul edilir; başka her tenant → **401**. Bu tek satırlık kural açığı **bugün** kapatır: ikinci bir müşteri eski sırrı ele geçirse bile yalnız `dilan-pide`'ye yazabilir — ve ona zaten yazabiliyordu. Ön koşul: bulgu (j)'deki salt-okuma teyidi (✅ 2026-11-26). Ayrıntı (security-reviewer 2026-11-26): tenant uyuşmazlığı **401 `BRIDGE_TOKEN_INVALID`** döner (ayrı "yanlış tenant" kodu kâhin olur); `400 TENANT_HEADER_INVALID` yalnız **biçimce bozuk** başlıkta kalır · `TENANT_ID` boş/tanımsızsa eski dal **her isteği reddeder** (fail-closed; `bridge-token.ts:43`'teki boş-token kuralının eşi — prod'da `index.ts:59-65` zaten fail-fast) · karşılaştırma K1.6(v) normalizasyonuyla · `requireBridgeToken` + `requireTenantHeader` çiftinin **tek tüketicisi** `caller-id/index.ts:228-229` (grep 2026-11-26; `bridge-token.ts:5`'teki "Print Agent" yorumu bayat — bulgu k).
2. Eski dal her başarılı istekte `caller_id.bridge.legacy_token` sayacını `logger.info` ile yazar (Sentry'ye gitmez — ADR-044 K1.10 deseni).
3. **Kaldırma ölçütü (üçü birlikte):** (i) `dilan-pide`'nin `cb1_` anahtarının `last_used_at`'i taze, (ii) eski dal sayacı **art arda 7 gün sıfır** (`out.log`'da — [[feedback_pino_app_errors_live_in_out_log]]), (iii) prod'da başka köprü kurulmamış. Sonra ayrı PR: eski dal + `requireTenantHeader` silinir, `BRIDGE_TOKEN` `api.env` ve `pos-secrets.env`'den çıkar, `deploy.md` §12 envanterinden düşer.
   - *Uygulama notu (PR-5, 2026-12-30):* kod yazıldı. (i) ✅ `last_used_at` son aramayla aynı dakika (29 Ara 13:10 TR). (iii) ✅ başka köprü yok. (ii) kısıtlı erişim yalnız bugünün günlüğünü görür → yedi günlük ölçüm yayından hemen önce root oturumunda yapılır, geçmezse yayın durur (`deploy.md` §12.5 f). Bitmiş ölçüm olmadan **yayınlanmaz**.
4. Kaldırma sonrası kazanç (ADR-051 bulgu l): köprü anahtarları DB'de (hash) yaşadığı için yedekle birlikte geri gelir — yeni sunucuda "yeniden üretilemeyen dış eşleşme" kalmaz.

### K6 — Rate-limit: tenant başına ikinci kova

- Mevcut **IP başına, doğrulama öncesi** 60/dk kalır (kimliği doğrulanmamış isteğin DB'ye ulaşmadan sayılması — kalkan).
- Doğrulamadan **sonra** ikinci limiter: anahtar **çözülen tenant** ile 60/dk. Sızmış bir anahtar çok IP'den kullanılsa da o restorana düşen sahte arama sınırlanır; bir restoranın seli başkasının kovasını tüketmez. Bellek içi (tek süreç, ADR-010 §5) yeterli. Bypass yalnız `NODE_ENV !== 'production'` korumalı mevcut env ile (aynı sertleştirilmiş desen).

### K7 — Canlı köprünün geçişi: **sıfır kaçırılan arama**, iki anahtar aynı anda geçerli

| Adım | Ne | Kabul kanıtı (200 tek başına kanıt değildir) | Geri dönüş |
|---|---|---|---|
| **A — Sunucu** (gece penceresi 03-06, ADR-050) | PR-2 yayını: mig `073` + yeni dal; eski dal PR-1 kuralıyla çalışmaya devam | Canlı köprü değişmeden çalışır: test araması → açılır pencere; `legacy_token` sayacı artar; `caller_bridge_keys` 0 satır | Kod geri al (`pos-release rollback`); tablo additive, okunmazsa zararsız |
| **B — Demo kanıtı** (gündüz olabilir, canlıya dokunmaz) | `demo` için `issue`; `curl` ile sahte (kurgu) numara: demo anahtarı + demo başlığı → 200 | `call_logs`'ta demo'da satır; **çapraz negatif:** demo anahtarı + `dilan-pide` başlığı → 401 ve `dilan-pide`'de yeni satır **yok**; demo anahtarının öneki `dilan-pide`'ye çevrilmiş hâli → 401 | Demo anahtarını `revoke --now` |
| **C — Canlı tenant** (restoran kapalıyken; S2) | `dilan-pide` için `issue` → dosya RustDesk **dosya aktarma** ile → `.ps1` (dosya olarak taşınır, yapıştırılmaz): `appsettings.json` yedek + `BridgeToken` yeni değer (biçim kontrolü `^cb1_[0-9a-f]{32}_[A-Za-z0-9_-]{43}$`) + servis yeniden başlatma | Test araması → açılır pencere; **DB:** yeni anahtarın `last_used_at`'i taze; `legacy_token` sayacı durur | `appsettings.json.bak-*` geri + restart (eski anahtar hâlâ geçerli) |
| **D — Eski anahtarın sonu** | K5.3 ölçütü dolunca ayrı PR | K5.3 | Kod geri al + env satırını `.bak`'tan geri koy |

Köprü **ikili** (.NET) **değişmez**: yeni anahtar yalnız `BridgeToken` alanındaki farklı bir dizgedir, `TenantId` aynı kalır ve K1.3 gereği eşleşir. Yeniden başlatma birkaç saniye sürer; o anda gelen arama kaybolabilir (köprüde kalıcı kuyruk yok — ADR-016 Amd2 kabulü) → bu yüzden C restoran kapalıyken yapılır.

### Alternatifler

- **A — Statüko (tek ortak sır).** Red: satılan üründe bir müşterideki sızıntı herkesi etkiler, tek müşteri için rotasyon imkânsız (ADR-050 K6).
- **B — Env'de tenant→token haritası (`BRIDGE_TOKENS=uuid:token,…`).** Red: her yeni müşteri = sunucuda env düzenleme + API yeniden başlatma; sırlar düz metin; yedekle gelmez; self-servise asla dönüşemez.
- **C — Ana sırdan türetilmiş imzalı token (HMAC(tenant), tablosuz).** Red: tek müşteri için iptal ancak kara listeyle mümkün (yine tablo); ana sır sızarsa yine herkes etkilenir — çözmek istediğimiz sorunun aynısı.
- **D — Köprüyü print agent gibi kayıt + JWT akışına geçirmek.** Red (şimdilik): .NET köprüsünde token yenileme kodu, yeni sürüm, dükkânda ikili değişimi; kazanç (kısa ömürlü token) bu tehdit için orantısız. Abonelik kilidi ya da cihaz başına kimlik gerekirse ayrı ADR.
- **E — `agent_registration_keys`'i `purpose` kolonuyla paylaşmak.** Red: K2 gerekçesi (canlı baskı yoluna dokunur, negatif güvence, karışık hash şeması).
- **F — bcrypt ile saklamak (ADR-044 birebir).** Red: K2 gerekçesi (her aramada ~250 ms, sel saldırısında CPU büyüteci); 256 bit rastgele anahtarda yavaş hash'in güvenlik katkısı yok.
- **G — Yalnız PR-1 (eski sırrı canlı tenant'a kilitle) ve dur.** Red (tek başına): ikinci müşteri Caller ID kuramaz hâle gelir (onun için yol yok). PR-1 ilk adım olarak **seçildi**, son adım olarak değil.

### Sonuçlar

- (+) Bir restoranın köprü anahtarı **yalnız o restorana** yazabilir; sızıntı ve rotasyon müşteri başına olur.
- (+) Açık, dükkâna dokunmadan **PR-1 ile hemen** kapanır; geri kalanı canlı köprüde ikili değişimi gerektirmez.
- (+) Kanıtlı desenin (ADR-042/044) eşleniği — yeni bir güvenlik muhakemesi icat edilmedi; yeni BYPASSRLS havuzu, yeni DB rolü, yeni env yok (eski env sonunda **azalır**).
- (+) Köprü anahtarları yedekle geri gelir (ADR-051 bulgu l kapanır).
- (−) Bir tablo daha force-RLS kapsamına girer; `withTenant` sarımı unutulursa sorgu sessizce 0 satır → 401 → o restoranda Caller ID susar (sipariş etkilenmez). Kanıt negatif kontrolle.
- (−) Geçiş süresince iki dal yaşar; sayaç ölçülmezse eski dal kodda kalır.
- (−) Yeni müşteriye anahtar vermek şimdilik ürün sahibinin elle işidir (uzaktan bağlantı + dosya); self-servis değildir.

### Kapsam dışı (adıyla, yazılı)

Müdür ekranında anahtar üretme/gösterme (S3) · köprünün JWT akışına geçmesi (Alt. D) · abonelik kilidinde Caller ID davranışı (ADR-046 abonelik ADR'si) · köprü kalıcı kuyruğu · `rawPhone` redaksiyonu (K4.3 notu) · köprü ikili sürümü/imzalama (OPS-9).

### Güvenlik incelemesi (tasarım, 2026-11-26)

`security-reviewer`: **engelleyici yok.** SHA-256 seçimi onaylandı (256 bit rastgele anahtar; DB'de eşitlik araması yeterli). Altı should-fix ADR'ye işlendi: K1.6 (i)-(v) · K5.1 401 + fail-closed · K4.3 `rawPhone`. Reviewer'ın "Print Agent da bu sırrı kullanıyor" notu kodla çürütüldü (grep: tek tüketici köprü uç noktası).

### Ürün sahibine açık sorular (Accepted için cevap şart)

**S1 — Bu işi ne zaman yapalım?** Bugün Caller ID'nin "gizli anahtarı" tüm restoranlarda aynı; anahtarı ele geçiren biri başka bir restoranın ekranına sahte "arayan var" penceresi düşürebilir. Henüz yalnız sizin restoranınızda Caller ID kurulu, yani bugün gerçek bir zarar yok. — **Öneri: ilk küçük adım hemen (bir sonraki gece yayınında; dükkândaki bilgisayara dokunmadan açığı kapatır). Geri kalanı, ikinci bir müşteri Caller ID kurmadan önce bitmiş olsun.**

**S2 — Sizin restoranda anahtar değişimini ne zaman yapalım?** Dükkân bilgisayarına uzaktan bağlanıp bir dosya bırakacağız; Caller ID birkaç saniye kapanıp açılır. Sipariş alma hiç etkilenmez. — **Öneri: restoran kapalıyken, gece yayınının yapıldığı gecenin ertesi sabah açılıştan önce.** O anda gelen bir arama ekranda görünmeyebilir; kapalıyken arama gelmediği için kayıp olmaz.

**S3 — Yeni bir müşteri Caller ID kurmak isterse anahtarı kim verecek?** — **Öneri: şimdilik siz, kurulum gününde uzaktan bağlanıp dosyayla.** Müdür ekranına "Caller ID anahtarı oluştur" düğmesi şimdi yapılmasın; müşterilerin kendi kendine kaydolduğu aşamaya (sırası sonra gelecek) geldiğimizde ayrıca konuşalım. Ekranda gizli anahtar göstermek ayrı bir güvenlik işi gerektirir.

**S4 — Eski ortak anahtar ne zaman tamamen kapatılsın?** — **Öneri: sizin restoranınız yeni anahtara geçtikten sonra, eski anahtarın 7 gün boyunca hiç kullanılmadığı görüldüğünde.** O güne kadar ikisi birlikte çalışır, böylece geçişte hiçbir arama kaçmaz.

**S5 — Bir restoranın anahtarı çalınırsa ne yapalım?** — **Öneri: yalnız o restoranın anahtarı hemen iptal edilir; yenisi bilgisayarına konana kadar (uzaktan bağlantıyla, genelde aynı gün) o restoranda arayan numara ekranda görünmez.** Sipariş alma ve diğer restoranlar etkilenmez. Beklemek yerine hemen kapatmak, sahte pencereyi anında durdurur.

### Uygulama PR'ları

| # | PR | İçerik | Kapılar |
|---|---|---|---|
| **1** | Eski sırrı canlı tenant'a kilitle (DB yok, dükkân yok) | K5.1-2: eski dalda `X-Tenant-Id == TENANT_ID` şartı (401, fail-closed, normalize) + `legacy_token` sayacı · K4.2 `x-bridge-token` + K4.3 `rawPhone` redaksiyonu · testler: eski token + başka tenant → **401** ve o tenant'ta `call_logs` satırı **yok**; eski token + `TENANT_ID` → 200; **negatif kontrol** (şartı sök → test KIRMIZI, hata mesajı okunur — [[feedback_negative_control_wrong_reason]]) · ön koşul bulgu (j) prod salt-okuma | `security-reviewer` (zorunlu — auth) · `qa-engineer` · api + web suite (shared-types) |
| **2** | Tenant'a bağlı köprü anahtarı | K1 + K2 + K6: mig `073` + yeni dal + `last_used_at` + tenant kovası · testler: A anahtarı + A başlığı → 200; **A anahtarı + B başlığı → 401, B anahtarı + A başlığı → 401** (iki yön, satır sayısı kontrolü); öneki değiştirilmiş anahtar → 401; iptal/süresi dolmuş → 401; grace içinde eski+yeni → 200; başlıksız → 200; tüm hatalar aynı gövde; `last_used_at` yalnız başarıda; log'larda telefon yok · RLS: `app_tenant` altında koşum + `current_user` kontrolü + `withTenant` sökülünce KIRMIZI ([[feedback_rls_test_harness_app_tenant_role]]) · `route-auth-coverage.test.ts` güncel | `security-reviewer` · **`db-migration-guard`** (073, GRANT ön-uçuşu, ADR-049 sınıfı: additive) · `qa-engineer` |
| **3** | Ops betiği + denetim olayları | K3: `issue` / `rotate` / `revoke --after-grace|--now`, dosyaya yazım (0600, stdout'ta sır yok), admin actor zorunlu, yeni anahtar kullanılmadan iptal reddi; üç audit olayı (dört yer) · betik testleri (`bootstrap-prod.test.ts` deseni) | `security-reviewer` · `qa-engineer` · betik **çalıştırılarak** doğrulanır ([[feedback_ops_script_execute_not_review]]) |
| **4** | Runbook + geçiş | `deploy.md` §12.2 satırı (platform → tenant), §12.5 yeniden (betik + `cb1_` biçim kontrolü + dosya taşıma), yeni müşteri kurulum adımı; `apps/caller-bridge/README.md` (BridgeToken = `cb1_…`, 401 teşhisi); `BridgeApiClient.cs:11` yanlış yorumu düzeltilir (yalnız yorum) · K7 A→B→C | Ana context · prod yazma → kullanıcı kipi · S2 |
| **5** | Eski dalın kaldırılması | K5.3 ölçütü dolunca: eski dal + `requireTenantHeader` silinir, env satırları çıkar, testler güncellenir | `security-reviewer` · K5.3 kanıtı PR açıklamasında |

Sıra kilidi: **1 → 2 → 3 → 4 → 5.** PR-1 tek başına yayınlanabilir ve en değerli adımdır.

### Kardeş artefakt checklist (Accepted olunca; tamamlanmadan bu ADR kapatılmaz)

| # | Dosya | Ne değişecek |
|---|---|---|
| 1 | `docs/ops/deploy.md` | §12.2 `BRIDGE_TOKEN` satırı → tenant başına `cb1_` (geçiş süresince ikisi) · §12.2 altındaki "tüm müşterilerde tek değer" notu → ADR-052 · §12.3 yıllık gece döngüsünden `BRIDGE_TOKEN` (PR-5 sonrası) · §12.5 yeni reçete · §12.8 kayıt satırı — ✅ PR-4 (2026-11-28): §12.2 iki satır + not · §12.3 F işaretçisi · §12.5 (a)-(g) · §12.8 bekleyen satır; ⏳ §12.3'ten tam çıkarma PR-5'te |
| 2 | `apps/caller-bridge/README.md` | Yapılandırma örneği ve 401 teşhis satırı — ✅ PR-4 (2026-11-28; + `BridgeApiClient.cs:11` yorumu) |
| 3 | `.claude/memory/decisions.md` → ADR-016 §11/Amd2, ADR-050 K4/K6, ADR-051 bulgu (l) | İleri-referans: "tenant-bound token" niyeti ADR-052 ile uygulandı · K6 → ADR-052 · yeniden üretilemeyen dış eşleşme PR-5 sonrası yok — ✅ PR-4 (2026-11-28) |
| 4 | `docs/roadmap-v51-coklu-sube.md` (PUSULA) | Katman 2 `OPS-12` satırında "`BRIDGE_TOKEN` tenant ayrımı ayrı ADR" → ADR-052 (✅ Proposed işaretçisi bu ADR ile eklendi) |
| 5 | `.claude/memory/scratchpad.md` | ADR-050 K6 backlog notu → ADR-052 + S1-S5 (✅ işaretçi bu ADR ile eklendi) |
| 6 | `docs/ops/restaurant-pc-install.md` (ya da Caller ID kurulum bölümü neredeyse) | Yeni müşteri: anahtar betikle, dosyayla; *Doğrulanmamış:* Caller ID kurulumunun bu dosyada mı README'de mi anlatıldığı — PR-4'te bakılır. ✅ PR-4 (2026-11-28) — *Kodda tespit:* `restaurant-pc-install.md` Caller ID'yi **anlatmıyor**; kurulum `docs/ops/caller-bridge-kurulum-smoke.md` + README'de → anahtar adımı oraya eklendi (`deploy.md` §12.5 a işaretçisi) |
| 7 | `CLAUDE.md` | **Değişiklik yok** — stack ve auth satırı aynı; kasten kayda geçirilir |

<!-- ADR-052 ACCEPTED (2026-11-26; S1-S5 öneriler aynen kabul) — BRIDGE_TOKEN tenant ayrımı (ADR-050 K6). Bulgu: requireBridgeToken tek platform env'iyle timingSafeEqual, ardından requireTenantHeader istemcinin X-Tenant-Id'sine güveniyor → tek sırrı bilen her tenant'a sahte arama yazar (call_logs ringing + caller.incoming popup; yanıtta müşteri verisi yok → okuma sızıntısı değil bütünlük; duplicate/masked_bypass zayıf kâhin). Rate-limit IP başına 60/dk, tenant başına değil. ADR-016 aslında tenant-bound token demişti, Amd2 başlığa düştü; BridgeApiClient yorumu yanlış. x-bridge-token redaksiyon listesinde yok. K1 cb1_<32hex tenant>_<43 b64url>, önek kapsam seçer güven vermez, tenants pre-context okuması, X-Tenant-Id isteğe bağlı ama gelirse eşleşmeli, tüm hatalar 401 BRIDGE_TOKEN_INVALID, abonelik kilidi kancası. K2 yeni tablo caller_bridge_keys mig 073 (SHA-256 BYTEA UNIQUE, valid_until/revoked_at/last_used_at 5 dk throttle, force-RLS komut-spesifik, DELETE yok, cron_purger yok, down yok-additive); agent_registration_keys paylaşımı ve bcrypt RED. K3 ops betiği caller-bridge-key.ts issue/rotate/revoke, sır dosyaya 0600 (stdout'a değil), grace 7 gün, yeni anahtar kullanılmadan iptal reddi, 3 audit olayı, servis fonksiyonu Katman 3 kancası. K4 telefon log'lanmaz, x-bridge-token redaksiyonu, rawPhone notu. K5 PR-1 eski sırrı TENANT_ID'ye kilitle (açık hemen kapanır) + legacy sayacı; kaldırma: cb1 last_used_at taze + 7 gün sayaç 0 + başka köprü yok. K6 IP kovası + doğrulama sonrası tenant kovası 60/dk. K7 geçiş A sunucu gece · B demo kanıtı + çapraz negatif · C canlı restoran kapalıyken dosya+ps1, köprü ikilisi değişmez · D eski dal sonu. Alternatifler: statüko, env haritası, HMAC türetme, JWT akışı, purpose kolonu, bcrypt, yalnız PR-1. S1 ne zaman (PR-1 hemen) · S2 dükkânda değişim saati · S3 yeni müşteriye anahtarı kim verir (şimdilik ürün sahibi, ekran yok) · S4 eski anahtar 7 gün kullanılmayınca kapanır · S5 çalınırsa hemen iptal. PR-1..5; kardeş checklist 7 satır. -->

---

