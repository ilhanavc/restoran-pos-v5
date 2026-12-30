## ADR-004: Print Agent Mimarisi

- **Durum**: Accepted
- **Tarih**: 2026-04-25 (Draft) → 2026-04-25 Accepted (Session 25, Phase 2 başı)
- **Yazım notu**: Phase 1 hafta 3-4 (Session 24) Draft olarak başlatıldı — Phase 1 exit kriteri. Session 25 (Phase 2 başı) `architect` sub-agent 8 açık soruyu yanıtlayıp Accepted'a çevirdi. Bu blok artık Phase 2 API katmanı (`print_jobs` tablosuna yazan endpoint'ler) için bağlayıcıdır. Agent kodu hâlâ Phase 4+ — bu ADR yalnız protokol/karar sınırını çeker, `apps/print-agent/` dosyaları YOK.

### Bağlam

v3 (Electron monolit) yazıcı katmanı: StoreBridge denilen lokal Node.js modülü, Electron app içinde çalışırdı. ESC/POS protokolü, CP857 karakter seti, USB ve TCP 9100 yazıcılar. v3'te tek-makine + tek-yazıcı/secondary-printer override mantığı, elle Windows kurulumu, lokal stack içinde tightly-coupled.

v5 cloud-first mimari: API Hetzner Almanya'da, restoran PC'si lokal ağda. Yazıcılar restoran ağında (USB/local-IP). Cloud'dan doğrudan yazıcıya basmak fiziksel olarak mümkün değil — restoran public IP genelde yok, port-forward KVKK/güvenlik açısından risk.

Çözüm: Cloud API'de print job kuyruğu (`print_jobs` tablosu — ADR-003 §13'te tanımlı: `id`, `tenant_id`, `payload`, `status`, `attempts`, `created_at`, `processed_at`, `error_text`, `dead_letter_at`), restoran PC'sinde küçük bir Windows hizmeti (`apps/print-agent/`) cloud'dan job çeker, ESC/POS byte stream'i yazıcıya gönderir.

**v3 StoreBridge kodu ÖLÜ — copy-paste yasak (CLAUDE.md "v3'ten taşıma kuralı").** Yalnız davranışsal referans:
- `docs/v3-reference/printer-notes.md` — CP857 karakter set kuralı, ESC/POS başlangıç/cut komutları, v3'te kullanılmış kontrol kodları
- `docs/v3-reference/pain-points.md` — v3'te yaşanan yazıcı sorunları (kurulum zorluğu, network reset davranışı, encoding bozulmaları), bu ADR'nin önlemesi gereken hataların öğretileri

Phase 1 sonu Draft olarak yazılmasının nedeni: Phase 2 sipariş + masa + menü domain'i için API katmanı `print_jobs` tablosuna yazmaya başlamadan önce mimarinin ana hatları sabitlenmiş olmalı; ancak Agent kodu Phase 4+ (yazıcı entegrasyonu) sprint'inde yazılacağı için tam şema/protokol detayı şimdi gerekli değil. Bu Draft, kapsam kilidini koruyarak (yeni özellik eklenmemesi) ve Phase 2 API tasarımına yön vermek için "sınırı çek" amaçlı.

### Karar (yüksek seviye + Phase 2 başı kesinleşen 8 soru yanıtı)

1. **Print Agent yeri:** `apps/print-agent/` — Node.js 22, TypeScript strict, küçük tek-process Windows hizmeti. Repo yapısı CLAUDE.md "Repo yapısı" bölümüyle uyumlu. Build çıktısı standalone executable veya `node`+script (Phase 2'de paketleme detayı).

2. **Job transport (CHOICE — Draft önerisi):** **HTTP long-polling** (Agent → Cloud `GET /print/jobs/next?wait=...`). Gerekçe:
   - Restoran NAT/firewall arkasında daha güvenilir (outbound HTTP TLS hep çalışır, WebSocket bazen reset edilir)
   - Auth basit (Bearer JWT header), TLS HTTPS mevcut
   - Latency 3-5sn restoran için tolere edilebilir (mutfak fişi 3sn'de basılırsa kullanıcı için kabul)
   - Tek connection per Agent, sunucu tarafı bookkeeping minimal
   - **Karar (Phase 2 başında kesinleşti, Yanıtlandı §Soru #1 + #2):** HTTP long-polling **seçildi**, Socket.IO **reddedildi** (NAT reset reconnect karmaşıklığı + hibrid transport gereği yok). Polling interval **5 saniye sabit** (3sn agresif, 10sn yoğun saatte kuyruk birikmesi; 5sn restoran operasyonu için "neredeyse anlık" + sunucu yükü makul). Adaptive polling **reddedildi** (kapsam genişlemesi).

3. **Job state machine (ADR-003 §13 ile uyumlu):**
   ```
   pending → printing → printed                     (success)
   pending → printing → failed → retry (≤3) → ...
                              ↓ (3 deneme aşıldı)
                           dead_letter
   ```
   - Backoff: 60sn sabit (ADR-003 §13). Phase 2'de exponential backoff değerlendirilecekse ek karar.
   - `attempts` counter `print_jobs.attempts` kolonunda artırılır (ADR-003 §13).
   - `dead_letter_at` set edilince Manager UI'da görünür liste (Phase 4+ UI).
   - Atomik state geçişi: `UPDATE ... WHERE status='pending' RETURNING ...` — race condition yok (single Agent per tenant Phase 1-3, multi-Agent isolation Phase 5+).

4. **ESC/POS render katmanı — Cloud-side render, Agent dumb-client:**
   - Template parametreleri (sipariş kalemleri, tutar, KDV, tarih, tenant başlığı) **cloud'da** render edilir.
   - Cloud → Agent payload: hazır ESC/POS byte stream (base64 encoded, `print_jobs.payload` JSONB içinde).
   - Agent yalnız transport: byte stream alır, hedef yazıcıya yazar (USB write veya TCP 9100 socket).
   - Gerekçe:
     - Template değişikliği Agent deploy'u gerektirmez (multi-tenant farklı şablon)
     - Multi-tenant template per `tenant_id` cloud DB'de tutulur
     - Agent versiyonlama yükü düşer; Agent yıllarca aynı kalabilir
     - Test edilebilirlik: render fonksiyonu pure (input → byte stream), unit test kolay
   - **Risk:** payload boyutu büyük olabilir (uzun adisyon = ~5-10 KB byte stream). Phase 2'de boyut sınırı belirlenecek (örn. 64 KB job limit).

5. **Yazıcı bağlantısı (Agent tarafı):**
   - **USB öncelikli** (v3'teki ana yol; ESC/POS USB driver veya raw write)
   - **TCP 9100 fallback** (network printer, sabit local IP)
   - Konfigürasyon: Agent'ın local config dosyasında (`%PROGRAMDATA%/restoran-pos/print-agent.json`) — yazıcı tipi, USB device ID veya IP:port, encoding (sabit CP857 v5 MVP).
   - Config dosyası ilk kurulumda elle veya kurulum sihirbazıyla doldurulur (kurulum paketi seçimi açık soru #3).

6. **Auth (Agent ↔ Cloud):**
   - **Per-tenant API key** (Manager UI'dan üretilir, Agent kurulumu sırasında elle girilir) + **per-device installation token** (Agent ilk boot'ta `POST /print/agent/register` çağrısıyla cloud'a kaydolur, JWT alır).
   - JWT short-lived (örn. 1 saat); Agent expire öncesi yeniler (`/print/agent/refresh`).
   - Polling header: `Authorization: Bearer <agent-jwt>`.
   - Rate limit per Agent (DDoS koruması): Phase 2'de detaylanacak.
   - Detaylı protokol şeması (request/response zod schemas) Phase 2'de `packages/shared-types/print-agent.ts` içinde.

7. **Türkçe karakter encoding:**
   - **CP857 (Latin-5 Türkçe)** — v3'te de bu kullanıldı, ESC/POS Türk yazıcılarda standart.
   - Cloud render byte stream'inde encoding sabit; Agent dönüşüm yapmaz.
   - **ASCII fallback yok** — "ş→s, ı→i" gibi degraded mode yasak (ürün adı bozulması KVKK/işletme dokümanı için kabul edilemez).
   - Yazıcı CP857 desteklemiyorsa (eski model) → kullanıcı yazıcı değiştirmeli; bu kapsam dışı.

### Alternatifler (kısaca)

- **Socket.IO (WebSocket) transport:** Real-time düşük latency, ama restoran NAT/firewall reset'lerinde reconnect mantığı karmaşık. Phase 5+ multi-restoran ölçeklenmesinde gerekirse upgrade düşünülür. **Reddedildi (Draft):** MVP için fazla mühendislik; HTTP polling yeterli.
- **Lokal API (Agent server, cloud çağırır):** Cloud → restoran direct call, restoran public IP gerektirir, port-forward + dynamic DNS, KVKK/güvenlik riski (saldırı yüzeyi büyür). **Reddedildi:** restoran ağı topolojisiyle uyumsuz.
- **Direkt cloud → yazıcı:** Yazıcı internete direkt bağlı değil, fiziksel olarak imkânsız. **Reddedildi.**
- **Render Agent-side (template Agent'da):** Agent karmaşıklaşır, multi-tenant şablon dağıtımı zor, Agent deploy frekansı artar. **Reddedildi:** dumb-client ilkesi tercih edildi.
- **Print Agent yerine v3 Electron yeniden kullanma:** CLAUDE.md "Electron yok. Lokal SQLite yok." kuralıyla çelişir. **Reddedildi by constitution.**

### Sonuçlar

- **(+)** Cloud'da render: template değişikliği Agent deploy gerektirmez. Multi-tenant per-tenant şablon doğal olarak desteklenir.
- **(+)** HTTP polling: NAT/firewall problemi minimum, Agent kodu basit, debugging kolay (HTTP log).
- **(+)** Multi-tenant kuyruk: `print_jobs.tenant_id` partition. Phase 5'te per-tenant queue isolation kolay.
- **(+)** Network kesintisi davranışı netleşmiş: Agent offline iken job'lar cloud'da birikir; Agent online olunca FIFO sıralı işler (kuyruk doğal recovery).
- **(+)** Yazıcı hatası izlenebilir: 3 deneme + dead-letter → Manager UI'da "yazdırılamadı" listesi (Phase 4+).
- **(+)** v3 pain-point'i (elle kurulum) kurulum paketi kararıyla (açık soru #3) çözülecek.
- **(−)** Latency 3-5sn (polling interval): real-time değil. Mutfak fişi gecikme tolere edilir, ancak yoğun saatte 5sn × 10 sipariş = algılanan yavaşlık olabilir; Phase 2'de yük testi gerekli.
- **(−)** Dumb-client render: payload boyutu büyük (byte stream). Cloud bant genişliği yükü Agent'a kıyasla artar; tek tenant için ihmal edilebilir, Phase 5+ multi-tenant'ta izlenmeli.
- **(−)** CP857 sabit: yeni yazıcı modeli UTF-8 destekliyorsa bile encoding upgrade yapmıyoruz (v5.1+ kararı).
- **(−)** Single-Agent assumption (Phase 1-3): aynı tenant'ta 2 Agent çalıştırılırsa job duplicate riski. Phase 5+ multi-Agent için ayrı ADR gerekli.
- **KVKK:** print job içeriğinde müşteri adı/telefon olabilir → `audit_logs`'a job içeriği YAZILMAZ (sadece "job-id X printed" event'i), job tamamlanınca payload soft delete + 90 gün retention (`dead_letter_at` veya `processed_at` + 90gün cron temizler — birleşik cron ADR-003 §16). Detay job retention politikası Phase 2'de.
- **Audit:** print job state geçişleri `audit_logs`'a `print_job.state_change` event'i olarak yazılır (Audit Event Taxonomy ADR'sinde format kesinleşecek). Payload özeti (job-id, status, attempts) — müşteri PII **hariç**.

### Yanıtlandı (Phase 2 başı, Session 25, 2026-04-25)

8 açık soru `architect` sub-agent tarafından kullanıcı (İlhan) öncelik hiyerarşisi ("operasyonel güvenirlik > teknik zarafet") + CLAUDE.md kapsam kilidiyle uyumlu yanıtlandı. Her yanıt Karar bölümünün ilgili maddesine bağlanır; "v5.1 backlog" işareti olan kalemler ayrıca **`docs/v3-reference/pain-points.md` v5.1 backlog** dosyasına yansıtılacak (ayrı görev — bu pass dışı, takip için aşağıda flag'lendi).

**Soru #1 yanıtı (Karar §2 onay): HTTP long-polling.** Onaylandı; gerekçe Draft'ta zaten yazılı (NAT/firewall outbound TLS güvenirliği, Bearer JWT basitliği, mutfak fişi 3sn latency tolerable). Socket.IO **reddedildi**: NAT reset reconnect karmaşıklığı + Phase 5+'a kadar hibrid transport gerek yok. **Kapsam kilidi:** tek transport — hibrid yok.

**Soru #2 yanıtı (Karar §2 detay): Polling interval = 5 saniye sabit.** 3sn agresif (cloud request rate × tenant sayısı + Hetzner CX22 bant genişliği baskısı, mutfak fişi için algılanan kazanç marjinal — kasiyer gönder→bas arası zaten 1-2sn ek), 10sn yoğun saatte yavaşlık hissi (`5sn × N sipariş` kuyruk birikmesi). 5sn = restoran operasyonu için "neredeyse anlık" + sunucu yükü makul orta nokta. **Adaptive polling REDDEDİLDİ** (kapsam genişlemesi — sabit değer Phase 2-4 boyunca geçerli, v5.1+'da yük metrikleri varsa revize ADR).

**Soru #3 yanıtı (Karar §1 + §5 detay): MSI installer + `nssm` Windows servisi.** v3 pain-point #3 (`pain-points.md` §3 elle kurulum, "cmd ile kayıt" hatası) bu kararla kapanır. Kombinasyon: **`@vercel/pkg` ile Node.js binary → MSI (WiX Toolset) içinde `nssm install` post-install script + config dosyası şablonu (`%PROGRAMDATA%\restoran-pos\print-agent.json`)**. Gerekçe: (a) `node-windows` programatik kayıt yapar ama elle update path zayıf; (b) `nssm` v3-bilinen güvenilir tool, recovery action native destek; (c) MSI auto-update için MS Installer infrastructure hazır, Phase 5+ otomatik update kararı için zemin var. **Tool kilidi: `pkg` + `nssm` + WiX**. Phase 4+ Agent kod sprint'inde paketleme detayı (icon, signing certificate, update channel) ayrı bir Phase 4 brief'inde belirlenir.

**Soru #4 yanıtı — kısmen Phase 2-3, kısmen v5.1 backlog:**
- **MVP (Phase 2-3): Yalnız mutfak fişi şablonu render edilir.** Şablon parametreleri: `{ tenant_header, order_no, table_label, server_name, items: [{name, qty, modifiers[], note?}], created_at_local, kitchen_dest_label }`. ESC/POS render `apps/api/src/print/templates/kitchen-receipt.ts` (Phase 2 görev başlığında). Mutfak fişi sipariş akışını kilitler, bu olmadan Phase 2 sipariş gönderme çalışmaz.
- **Açık soru #4 yanıtı (v5.1 backlog): Müşteri fişi / adisyon şablonu MVP'de yok.** Gerekçe: v3'te Manager UI üzerinden seçimliydi, restoranda her zaman basılmıyordu (kapanışta isteğe bağlı). v5.1'de Manager UI ayarına bağlı eklenir. **Phase 2-3 yalnız mutfak fişi şablonu render edilir.**
- **Açık soru #4 yanıtı (Phase 5+ backlog): X/Z raporu şablonu MVP'de yok.** Gerekçe: gün-kapanış raporu Phase 5 finansal-raporlama sprint'iyle birlikte gelir; mutfak fişinden bağımsız bir akış (şablon değil, batch summary). v5'te yazılırken ayrı ADR (X/Z mali rapor + KVKK arşivlenmesi konuşulur).
- **Detay zod schema:** Mutfak fişi parametre schema'sı `packages/shared-types/print-agent.ts` içinde **Phase 4+ Agent kod sprint'inde** yaratılacak; bu ADR'de yalnız parametre listesi iskeleti (yukarıdaki alanlar) sabit. Şu an dosya yaratılmıyor (kapsam kilidi).

**Soru #5 yanıtı (Karar §5 detay onay): MVP 1:1 Agent ↔ printer.** Onaylandı; gerekçe Draft'ta yazılı. Secondary printer (mutfak + bar ayrı, v3'teki override) **v5.1 backlog**: ayrı ADR'de yazıcı routing kuralları (sipariş kategorisi → hedef yazıcı eşleme tablosu, fallback davranışı) ele alınır. **Kapsam kilidi:** MVP ihlal edilmedi — tek Agent, tek yazıcı, tek hedef.

**Soru #6 yanıtı (Karar §6 detay): Auth protokolü iskeleti — endpoint listesi + JWT TTL + revoke akışı.**
- **Endpoint'ler (Phase 4+ Agent kod sprint'inde implement edilecek, isim ve sözleşme bu ADR'de kilit):**
  - `POST /print/agent/register` — body: `{ apiKey, deviceFingerprint }` (apiKey Manager UI'dan Phase 4+ üretilir; `deviceFingerprint` Agent ilk boot'ta üretir: hostname + MAC hash). response: `{ agentId, accessToken, refreshToken }`.
  - `POST /print/agent/refresh` — body: `{ refreshToken }`. response: `{ accessToken, refreshToken }` (rotated).
  - `GET /print/jobs/next?wait=25` — header `Authorization: Bearer <agent-jwt>`. long-poll (max 25sn server-side), response `{ job }` veya 204 No Content.
  - `POST /print/jobs/:id/result` — body: `{ status: 'printed'|'failed', errorText? }`. Idempotent (aynı `jobId` + aynı `status` ikinci kez gelirse 200, no-op).
- **JWT TTL: 1 saat.** Refresh TTL 30 gün (ADR-002 cookie refresh ile aynı pattern; ama Agent JWT body'de değil DB'de — Agent'ın HttpOnly cookie kavramı yok, lokal config dosyasında plain text restricted ACL).
- **Revoke akışı:** Manager UI (Phase 4+) `agents` tablosunda `revoked_at` set eder → bir sonraki refresh isteği 401 + `AGENT_REVOKED` error code → Agent local config dosyasını siler, manuel re-register ister. Aktif JWT TTL 1 saat olduğu için worst-case 1 saat zombie-Agent (kabul; sıralı state machine + idempotency duplicate basım riskini absorbe eder).
- **`agents` tablosu:** Phase 4+ Agent kod sprint'inde ADR-003 §13'e bitişik yeni tablo (`id, tenant_id, device_fingerprint, api_key_hash, created_at, last_seen_at, revoked_at, revoke_reason`). Şema detayı **bu ADR kapsamı dışı** — Phase 4+ schema migration ADR'sinde tanımlanır.
- **zod schema iskeleti yeter, kod yok:** `packages/shared-types/print-agent.ts` Phase 4+ Agent kod sprint'inde yaratılacak. **Bu pass'ta dosya oluşturulmuyor.**

**Soru #7 yanıtı (Karar §4 detay): Payload size limit = 64 KB.** Onaylandı. Aşıldığında davranış:
- API katmanı (job INSERT eden endpoint) `payload` boyutu kontrol eder; > 64 KB ise **400 Bad Request + `error.code = 'PRINT_PAYLOAD_TOO_LARGE'`** döner, job INSERT yapılmaz.
- Mutfak fişi 64 KB'a yaklaşırsa → mimari bug; tipik fiş 2-8 KB. 64 KB sınırı template render bug'larını erken yakalama amaçlı (sonsuz döngü, recursive render).
- DB seviye savunma: `print_jobs.payload` kolonunda `CHECK (octet_length(payload::text) <= 65536)` constraint **Phase 4+ migration'da** eklenir (bu ADR'de tek satır karar; ADR-003 §13 eke `CHECK` constraint forward-ref kaydı).

**Soru #8 yanıtı (Karar §6 detay): Versiyonlama = semver + URL path version (breaking change'da `/print/v2/...`) + 6 ay deprecation paralel destek.**
- API contract semver: `/print/v1/jobs/next`, `/print/v1/agent/register`, ... — tüm Agent endpoint'leri **`/print/v1/`** prefix'iyle başlar (mevcut Cloud API `/auth/...` gibi versionsuz; print-agent ayrı sub-API).
- Breaking change (response şema değişikliği, auth flow değişikliği, job schema breaking) → `/print/v2/...` paralel açılır. **v1 + v2 6 ay paralel destekli;** 6 ay sonra v1 410 Gone döner.
- Non-breaking değişiklik (yeni opsiyonel field, yeni status değeri) → v1 içinde, Agent backward-compat client (bilmediği field'ı görmezden gelir).
- 6 ay seçimi: tek-tenant + 1-3 işletme ölçeğinde Agent versiyonunu el ile güncellemek için bol süre. Multi-tenant ölçeklenmesinde (Phase 5+) bu süre revize edilebilir, ayrı ADR.
- **Kapsam kilidi:** v2 path'i şu an açılmıyor — yalnız "breaking change geldiğinde böyle açacağız" sözleşmesi.

#### v5.1 / Phase 5+ backlog flag'leri (sessiz atlanmasın)
- **v5.1 backlog:** Müşteri fişi/adisyon şablonu (Soru #4)
- **v5.1 backlog:** Secondary printer routing (mutfak + bar ayrı yazıcı, Soru #5)
- **Phase 5+ backlog:** X/Z raporu şablonu (Soru #4)
- **Phase 5+ backlog:** Multi-Agent per tenant (Karar Sonuçları "single-Agent assumption")
- **Phase 5+ backlog:** Adaptive polling interval revize (Soru #2; 5sn sabit MVP)
- **Phase 5+ backlog:** Versiyonlama 6 ay deprecation süresi revize (Soru #8)
- **Takip:** Bu liste `docs/v3-reference/pain-points.md` "v5.1 backlog" bölümüne yansıtılacak (ayrı görev — bu pass dışı, kullanıcı onayıyla ayrı commit'te).

#### Cross-reference

- **ADR-002 (auth):** Agent JWT şeması ADR-002 §3'teki kullanıcı JWT pattern'ine paralel (HS256, kid, iat/exp/jti) — ama farklı secret + farklı `type` claim (`type=agent`). Authentication middleware Phase 4+ `apps/api/src/middleware/authenticate-agent.ts` ayrılır.
- **ADR-003 §13 (`print_jobs` tablosu):** state machine + retention 7g/30g + cron task forward-ref bu ADR'yle bağlandı. Karar §4 payload 64 KB sınırı **Phase 4+ migration'da** `CHECK (octet_length(payload::text) <= 65536)` constraint olarak eklenecek (ADR-003 §13 ek-borç).
- **ADR-003 §14.8 (`print_jobs` index):** retention cron index pattern ADR-003'te lock'lu; bu ADR yalnız retention süresini onaylar (7g success / 30g failed).

### Status

**Accepted** — 2026-04-25 (Session 25, Phase 2 başı). `architect` sub-agent 8 açık soruyu kullanıcı (İlhan) öncelik hiyerarşisine ("operasyonel güvenirlik > teknik zarafet") + CLAUDE.md kapsam kilidine uygun yanıtladı. **Phase 2 sipariş + masa + menü API katmanı `print_jobs` tablosuna mutfak fişi job INSERT etmeye başlayabilir.** Agent kodu (`apps/print-agent/`) hâlâ Phase 4+ — bu ADR yalnız protokol/karar sınırını kilitler. Yeni paket (`packages/shared-types/print-agent.ts`) bu pass'ta yaratılmadı, Phase 4+ Agent kod sprint'ine ertelendi (kapsam kilidi).

### §Phase 3 PR-1 — Scope Kilidi (Session 62, 2026-05-13)

Phase 3'ün ilk PR'ı (branch: `feat/print-agent-phase3-pr1`). Bu alt bölüm ADR-004 ana §1-§8 kararlarını DEĞİŞTİRMEZ — yalnız PR-1'in dosya kapsamını, mock auth kontratını ve enum drift sinyalini kayda alır.

**Yaratılan/değişen dosyalar (whitelist):**
- `apps/print-agent/` — Node 22 + TS strict skeleton; `package.json` + `tsconfig.json` + `src/index.ts` (long-poll loop iskeleti). Windows servisi paketlemesi (nssm/MSI) **YOK** — dev mode `npm run dev` (tsx watch) tek hedef.
- `packages/shared-types/print-agent.ts` — 4 endpoint zod schema (`GET /print/v1/jobs/next`, `POST /print/v1/jobs/:id/result`, `POST /print/v1/agent/register`, `POST /print/v1/agent/refresh`). **Sadece schema**, route handler değil.
- `apps/api/src/routes/print/jobs.ts` (yeni) + route mount — **yalnız** `GET /print/v1/jobs/next?wait=N` implementasyonu.
- Integration test: `apps/api/test/print/jobs-next.test.ts` — DB'ye 1 `queued` job INSERT, endpoint GET, `printing` status atomik geçiş assert.

**4 endpoint kapsam:** Schema 4'ü için (`GET jobs/next`, `POST jobs/:id/result`, `POST agent/register`, `POST agent/refresh`); implementasyon **yalnız 1'i** (`GET /print/v1/jobs/next?wait=N`, ADR §6 Soru #6). Diğer 3 endpoint route handler'ı sonraki PR'lara bırakılır.

**Mock auth kontratı (Phase 4+ migration'a kadar geçici):**
- Header: `X-Tenant-Id: <uuid>` (zorunlu). Eksik/geçersizse 401 `AGENT_AUTH_REQUIRED`.
- Gerçek `agents` tablosu + JWT akışı **DOKUNULMAZ** — ADR §6 Phase 4+ kararı (Agent JWT 1h access + refresh 30d, `agents.revoked_at`, `POST /agent/register` device fingerprint) sabit kalır.
- Test fixture seed: tenant_id `00000000-0000-0000-0000-000000000001` (mevcut test-utils default).

**`print_job_status` enum drift kararı (RISKLI KARAR — kullanıcı onayı gerek):**
- **Mevcut DB enum (000_init.sql:108):** `'queued','printing','success','failed','cancelled','retry'` — esas alınır.
- **ADR-004 §3'teki terminoloji:** `pending/printed/dead_letter` — drift'li, üstüne yazılmaz.
- **PR-1 kararı:** Mevcut enum aynen kullanılır; ADR §3 terminolojisi sonraki bir amendment'ta revize edilir (bu PR'da değil).
- **Forward-ref:** `cancelled`/`retry` state'lerinin lifecycle'ı (ne zaman set edilir, kim set eder) Phase 4+ ADR amendment ile netleşir.

**State transition kuralı (PR-1 dar kapsam):**
- **Bu PR'da yalnız:** `queued → printing` (atomik `UPDATE ... SET status='printing' WHERE id = (SELECT id FROM print_jobs WHERE tenant_id=$1 AND status='queued' ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING ...`).
- **Sonraki PR (job result endpoint):** `printing → success/failed`.
- **Backlog:** `failed → retry`, `* → cancelled` lifecycle.

**64 KB payload sınırı:**
- Bu PR **read-side** (GET jobs/next). Validation YOK — okur ve döner.
- Insert-side CHECK constraint (`octet_length(payload::text) <= 65536`) Phase 2 backend'inde `print_jobs` INSERT eden yerlerde eklenecek (ADR-003 §13 ek-borç, ADR §4 cross-ref).

**Phase 4+ DEFERRED kalemler (PR-1 kapsamı DIŞINDA, dokunulmaz):**
- Gerçek auth: `POST /agent/register`, `POST /agent/refresh`, `agents` tablosu, JWT secret rotasyonu, device fingerprint.
- Printer transport: USB/TCP ESC/POS, node-thermal-printer entegrasyonu, CP857 encode pipeline.
- MSI installer + nssm Windows servisi paketlemesi.
- Cloud render: mutfak fişi template (handlebars/eta), thermal width math.
- v5.1 backlog: müşteri fişi, secondary printer routing, X/Z raporları, multi-Agent, adaptive polling.

<!-- ADR-004 Accepted (Session 25, 2026-04-25) — architect sub-agent; Phase 2 başı gate; HTTP long-polling 5sn + MSI/nssm + cloud render + CP857 + 1:1 Agent-printer + JWT 1h/refresh 30d + 64 KB payload + semver /print/v1/ + 6ay deprecation; v5.1 backlog: müşteri fişi + secondary printer routing; Phase 5+ backlog: X/Z + multi-Agent + adaptive polling; v3 StoreBridge kod taşıma yasağı korundu -->
<!-- ADR-004 §Phase 3 PR-1 scope kilidi (Session 62, 2026-05-13) — architect sub-agent; branch feat/print-agent-phase3-pr1; apps/print-agent skeleton + shared-types/print-agent.ts schema + GET /print/v1/jobs/next implementasyonu; mock auth X-Tenant-Id header; print_job_status enum drift (mevcut 6-state esas, ADR §3 terminoloji revize sonraki amendment); state transition yalnız queued→printing FOR UPDATE SKIP LOCKED; 64 KB read-side validation YOK; gerçek auth + printer transport + MSI Phase 4+ deferred -->

### §Amendment 1 — §3 State Machine Revize + `attempts` Kolonu (Phase 3 PR-2, Session 63, 2026-05-13)

Bu amendment ADR-004 ana §1-§8 kararlarını DEĞİŞTİRMEZ. §3 paragrafının orijinal metnine DOKUNULMAZ — yalnız §3'e delta (revize + ek) olarak okunur. Tetikleyici: PR-1'de tespit edilen enum drift (kullanıcı onayı X, mevcut DB enum esas). Bu PR'ın hedefi: `POST /print/v1/jobs/:id/result` endpoint'i + `print_jobs.attempts` kolonu (Migration 036).

**§3 State Machine — DB enum diline revize:**

```
queued → printing → success                                          (mutlu yol; terminal)
                 → failed (transient hata) → retry (attempts < 3)    (transient state)
                                          → cancelled (attempts ≥ 3) (dead-letter; terminal)
queued → cancelled  (manuel iptal, admin UI Phase 4+)                (terminal)
```

**Terminoloji eşleme (eski ADR §3 → DB enum):**
- `printed` → `success` (terminal, mutlu yol)
- `dead_letter` → `cancelled` (terminal, ≥3 deneme aşıldı VEYA manuel iptal)
- `pending` → `queued` (start state, agent poll bekliyor)
- Yeni state'ler: `retry` (transient transition), `cancelled` (dead-letter + manuel iptal birleşik)

**State semantiği:**
- `queued`: Agent poll'lemek için bekliyor. Start state.
- `printing`: Agent bir kez aldı, sonuç bekliyor. Transient.
- `success`: Terminal. Agent başarılı dönüş POST'ladı. `attempts` son hâlde donar (audit için korunur).
- `failed`: **Transient kapı** — backend bu state'i hiçbir zaman kalıcı bırakmaz; result POST handler içinde `attempts++` sonrası ATOMİK olarak `retry` (attempts < 3) veya `cancelled` (attempts ≥ 3) yapılır.
- `retry`: Transient. Backoff penceresi (60sn, ADR §3 sabit) sonrası cron task `retry → queued` transition'ı yapar. Cron Phase 4+.
- `cancelled`: Terminal. Hem dead-letter (≥3 deneme) hem manuel iptal (admin UI, Phase 4+) için ortak.

**Server-driven transition kuralı:** Tüm state geçişleri backend'de atomik UPDATE. Agent yalnız sonuç bildirir (`success` veya `failed`), `retry`/`cancelled` kararını backend verir.

**`print_jobs.attempts` kolonu (Migration 036 sözleşmesi):**
- **Tip:** `INT NOT NULL DEFAULT 0`
- **Constraint:** `CHECK (attempts >= 0 AND attempts <= 100)` — sonsuz retry'a karşı savunma (operasyonel sanity bound).
- **Davranış:**
  - `queued → printing`: DEĞİŞMEZ (sayıcı denemenin başında değil sonunda artar; agent crash durumunda sahte sayım önlenir)
  - `printing → failed` POST'u: `attempts = attempts + 1` ATOMİK; sonra karar — `attempts < 3` ise `retry`, `attempts ≥ 3` ise `cancelled`
  - `printing → success` POST'u: DEĞİŞMEZ (audit için son hâl korunur)
  - `retry → queued` (cron, Phase 4+): DEĞİŞMEZ
- **Migration 036 forward-ref:** `db-migration-guard` agent'ı ayrı pass'te SQL yazar. Bu PR'da yalnız sözleşme kayıt altında.

**`POST /print/v1/jobs/:id/result` kontrat:**
- **Auth:** PR-1 ile aynı mock (`X-Tenant-Id` header zorunlu). Gerçek JWT + `agents` tablosu PR-3.
- **Body (zod):** `{ status: 'success' | 'failed', errorText?: string }`. `errorText` opsiyonel, max 500 char (DB constraint Phase 4+).
- **200 + `{ job: PrintJob }`:** Geçiş yapıldı; güncel `attempts` ve nihai `status` (success / retry / cancelled) döner.
- **200 idempotent no-op:** Aynı `jobId` + aynı terminal `status` (`success` veya `cancelled`) ikinci kez POST'lanırsa 200 + güncel hâli döndürülür; state DEĞİŞMEZ; `attempts` artmaz. Agent retry'ları için savunma.
- **400 `PRINT_JOB_NOT_IN_PRINTING_STATE`:** `jobId` mevcut, tenant eşleşiyor, ama status `printing` değil (ve idempotent no-op koşulunu karşılamıyor).
- **404 `PRINT_JOB_NOT_FOUND`:** `jobId` yok veya farklı tenant'a ait (tenant izolasyonu 404 ile maskelenir, info leak yok).
- **Atomik transition:** `UPDATE print_jobs SET status=$NEW, attempts=$CALC, updated_at=NOW() WHERE id=$1 AND tenant_id=$2 AND status='printing' RETURNING *`. 0 row → idempotent no-op check (ayrı SELECT) → değilse 400/404.

**Bu PR'da NE YOK (deferred):**
- Agent skeleton'a result POST integration (PR-3'e ertelendi — şu an agent yalnız jobs/next çekiyor)
- `retry → queued` backoff cron task (Phase 4+)
- Audit log entry'leri (ADR-003 §13 `print_jobs.status_history` forward-ref) — Phase 4+
- Gerçek JWT auth, `agents` tablosu, refresh akışı (PR-3)
- Manuel iptal endpoint'i `POST /print/v1/jobs/:id/cancel` (admin UI ile, Phase 4+)
- `errorText` DB constraint (max length CHECK) — Phase 4+
- 64 KB payload validation (read-side PR'larda yok; insert-side CHECK constraint ayrı borç)

**Cross-ref:**
- ADR-003 §13 (`print_jobs.status_history` audit) — bu amendment state isimleriyle uyumlu (`success`, `cancelled`).
- ADR-003 §14.8 (`print_jobs` partial index `WHERE status IN ('queued','printing','retry')`) — `retry` state'i pending olarak sayılıyor, doğru.
- ADR-006 (error taxonomy) — yeni iki kod (`PRINT_JOB_NOT_IN_PRINTING_STATE`, `PRINT_JOB_NOT_FOUND`) Phase 4 Sprint 1 rezerv listesine eklenir.

<!-- ADR-004 §Amendment 1 (Session 63, 2026-05-13) — architect sub-agent; PR-2 (feat/print-agent-phase3-pr2); §3 state machine DB enum diline revize (printed→success, dead_letter→cancelled, retry+cancelled state semantik tanım); print_jobs.attempts INT NOT NULL DEFAULT 0 + CHECK 0-100 (Migration 036 sözleşme, SQL db-migration-guard ayrı pass); POST /jobs/:id/result kontrat (200/400 PRINT_JOB_NOT_IN_PRINTING_STATE/404 PRINT_JOB_NOT_FOUND + idempotent no-op aynı terminal status); agent integration + backoff cron + audit + JWT auth + manuel cancel Phase 4+ deferred -->

### §Amendment 2 — Auth Backbone (Phase 3 PR-3a, Session 62, 2026-05-13)

Bu amendment ADR-004 ana §1-§8 kararlarını DEĞİŞTİRMEZ — yalnız §6 (Soru #6 yanıtı) ve §4 (auth flow) için implementasyon detayını kilitler. Tetikleyici: PR-1+PR-2 mock auth (`X-Tenant-Id` header) borcunu kapatma; PR-3 ikiye bölündü (kullanıcı onayı, B seçeneği) → **PR-3a auth backbone**, **PR-3b agent integration ayrı PR**. Branch: `feat/print-agent-phase3-pr3a`. Migration 037 SQL ayrı `db-migration-guard` pass'inde yazılır.

**1. `agents` tablosu tam şema (Migration 037 sözleşmesi):**

```
agents (
  id                  UUID PRIMARY KEY                    -- UUIDv7 (yeni satır insert sırasında)
  tenant_id           UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE
  device_fingerprint  TEXT NOT NULL                       -- Agent ilk boot: hostname + MAC hash
  api_key_hash        TEXT NOT NULL                       -- bcrypt cost 12
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
  last_seen_at        TIMESTAMPTZ                         -- nullable; refresh+polling güncellenir
  revoked_at          TIMESTAMPTZ                         -- nullable; revoke flow
  revoke_reason       TEXT                                -- nullable; admin notu (Phase 4+ UI)
)
```

- **UNIQUE constraint:** `(tenant_id, device_fingerprint)` — aynı cihazın çoklu register'ı engellenir. Re-register flow ayrı: revoke + yeni register (Phase 4+ admin UI).
- **Indexler:**
  - PK üzerinde otomatik (`agents_pkey`)
  - `agents_tenant_active_idx`: `(tenant_id) WHERE revoked_at IS NULL` partial — active agents listesi Phase 4+
  - `agents_tenant_lastseen_idx`: `(tenant_id, last_seen_at DESC)` — admin UI "son görülme" sıralaması Phase 4+
- **Migration 037 forward-ref:** `db-migration-guard` ayrı pass'te SQL yazar. Bu PR'da yalnız sözleşme kayıt altında.

**2. API key format ve saklama:**

- **Format:** `pk_${tenantIdShort}_${randomBase64url}` — örn. `pk_abc12345_3xJ8z...` (32 char random suffix)
  - `pk_` prefix: print key (user JWT'den ayırt etmek için)
  - `tenantIdShort`: tenant_id UUID'nin ilk 8 karakteri — register lookup için tenant disambig; güvenlik leak değil (tenant_id zaten URL'de değil ama JWT içinde var)
  - random suffix: `crypto.randomBytes(24).toString('base64url')` — cryptographically secure, 192-bit entropy
- **Hash:** bcrypt cost 12 (ADR-002 user password ile aynı; operasyonel parite). Plaintext DB'ye **asla** girmez.
- **Plaintext yaşam döngüsü:** Manager UI'dan üretildikten sonra **bir kere** kasiyere/admine gösterilir; kayıt edilmez. PR-3a'da Manager UI yok → **test fixture'da plaintext seed** edilir (`beforeAll` içinde hash hesaplanır, INSERT'lenir; cleanup cascade ile tenant DELETE).
- **Lookup pattern:** register sırasında body'deki `apiKey` prefix parse → `tenantIdShort` → `SELECT * FROM agents WHERE tenant_id::text LIKE '${tenantIdShort}%' AND revoked_at IS NULL` (dar arama, N=1 tenant adayı) → bcrypt.compare ile match.

**3. JWT payload yapısı (ADR-002 user JWT'den ayrı):**

- **Secret:** yeni env var `JWT_AGENT_SECRET` — user `JWT_ACCESS_SECRET`'ten ayrı. Compromise blast radius daraltılır.
- **Algorithm:** HS256 (user ile aynı, operasyonel parite).
- **Access token claims:**
  - `sub`: `agents.id` (UUID)
  - `tid`: tenant_id (mock `X-Tenant-Id` migrate; middleware claim'i `req.tenantId`'ye set eder)
  - `type`: `'agent'` (user JWT'den explicit ayrım; cross-token attack savunması)
  - `iat`, `exp` (1h TTL — ADR-004 §6 Soru #6 yanıtı korunur)
  - `jti`: UUID (Phase 4+ revoke list forward-ref; bu PR'da kullanılmaz)
- **Refresh token claims:** aynı yapı + `type: 'agent_refresh'`, 30d TTL. Body üzerinden gelir, **DB-backed değil** (stateless rotation).
- **Rotation stratejisi:** her refresh isteği `{ accessToken, refreshToken }` ikilisi döner; eski refresh token "burned" değil (stateless — Phase 4+ revoke list eklenirse stateful'a evrilir).
- **Güvenlik notu (flag):** Stateless rotation çalıntı refresh token'ı 30 gün boyunca geçerli bırakır. Mitigation: `revoked_at` set edilince DB lookup tüm tokenları öldürür (next refresh 401). Pure stateless rotation **kabul edilebilir risk** Phase 3'te — 1 tenant + 1 Agent, attack surface dar.

**4. JWT verify middleware (`requireAgentJwt`):**

- **Path:** `apps/api/src/middleware/print-agent-auth.ts` (yeni dosya, ADR-002 user auth `apps/api/src/auth/` ile ayrı).
- **Davranış:**
  1. `Authorization: Bearer <token>` header yoksa → 401 `AUTH_TOKEN_MISSING`
  2. JWT verify fail (expired, wrong signature, wrong `type` claim) → 401 `AUTH_TOKEN_INVALID`
  3. DB lookup: `SELECT id, tenant_id FROM agents WHERE id = $sub AND tenant_id = $tid AND revoked_at IS NULL` — 0 row → 401 `AGENT_REVOKED`
  4. `UPDATE agents SET last_seen_at = now() WHERE id = $sub` — fire-and-forget (await EDİLMEZ, response gecikmesin; hata sessizce log'lanır)
  5. `req.tenantId = tid`, `req.agentId = sub` set (mevcut `requireTenantHeader` interface ile uyumlu — handler kodu değişmez)
- **Mevcut endpoint geçişi:** `GET /print/v1/jobs/next` ve `POST /print/v1/jobs/:id/result` route'larında `requireTenantHeader()` → `requireAgentJwt()` ile **değiştirilir** (chain'lenmez, tek katman).

**5. Mock auth → real auth migration (X-Tenant-Id tamamen kaldırılır):**

- **Karar:** `X-Tenant-Id` header **TAMAMEN kaldırılır**, fallback yok. Hibrit auth (Bearer OR X-Tenant-Id) karmaşıklığı PR-3a'nın tek-katman hedefini bozar.
- **Test migration:** PR-1 + PR-2 integration testleri **bu PR'da güncellenir**:
  - `beforeAll`: tenant INSERT → apiKey üret → bcrypt hash → `agents` INSERT → register endpoint çağır → JWT al → suite scope'unda sakla
  - Test request'leri: `X-Tenant-Id: <uuid>` → `Authorization: Bearer <jwt>` ile değiştirilir
  - Cleanup: tenant DELETE (CASCADE agents'i siler)
- **Backward compat:** PR-3a merge sonrası eski `X-Tenant-Id` çağrıları **401 AUTH_TOKEN_MISSING** alır. Print Agent skeleton (PR-1'de mock register loop'u yok) PR-3b'de gerçek register'a geçer.

**6. Endpoint detayları:**

**`POST /print/v1/agent/register`** (public — apiKey kendisi auth):
- Body (zod, PR-1'de mevcut): `{ apiKey: string, deviceFingerprint: string }`
- Flow:
  1. apiKey prefix parse → tenantIdShort
  2. `SELECT * FROM agents WHERE tenant_id::text LIKE '${tenantIdShort}%' AND revoked_at IS NULL` (aday listesi)
  3. Her aday için `bcrypt.compare(apiKey, agent.api_key_hash)` — ilk match → success
  4. `deviceFingerprint` UNIQUE check:
     - Aynı `(tenant_id, device_fingerprint)` zaten varsa **mevcut agent row'u re-use** (idempotent register; Agent yeniden boot ettiğinde)
     - Farklı tenant'ta aynı fingerprint varsa **409 `AGENT_FINGERPRINT_CONFLICT`** (cross-tenant device collision)
     - Yoksa yeni `agents` row INSERT
  5. Access + refresh JWT issue → 200 `{ agentId, accessToken, refreshToken }`
- Errors:
  - 401 `AUTH_INVALID_CREDENTIALS`: apiKey hiçbir bcrypt hash'le match etmedi
  - 400 `VALIDATION_ERROR`: zod schema fail
  - 409 `AGENT_FINGERPRINT_CONFLICT`: cross-tenant fingerprint çakışması

**`POST /print/v1/agent/refresh`** (public — refresh token kendisi auth):
- Body (zod, PR-1'de mevcut): `{ refreshToken: string }`
- Flow:
  1. JWT verify (`type: 'agent_refresh'`, exp valid) → fail 401 `AUTH_REFRESH_INVALID`
  2. `SELECT id, tenant_id FROM agents WHERE id = $sub AND tenant_id = $tid AND revoked_at IS NULL` → 0 row → 401 `AGENT_REVOKED`
  3. Yeni access + refresh JWT issue → 200 `{ accessToken, refreshToken }`
- Errors: 401 `AUTH_REFRESH_INVALID`, 401 `AGENT_REVOKED`

**7. Bu PR'da NE YOK (deferred):**

- Agent skeleton register flow + refresh loop + JWT injection result POST (**PR-3b**)
- Manager UI API key generation form (Phase 4+)
- Manager UI agent listesi + revoke butonu (Phase 4+)
- Stateful refresh token revoke list (Phase 5+ multi-Agent için; bu PR'da `jti` claim forward-ref)
- Audit log entry'leri (`agent.created`, `agent.revoked`) — ADR-003 audit taxonomy ile uyumlu olmalı, **Phase 4+**
- Rate limit (Agent başına DDoS koruması) — Phase 4+
- `device_fingerprint` üretim algoritması (hostname + MAC SHA256) — agent skeleton'da, **PR-3b**

**Yeni error code'lar (ADR-006 forward-ref):**
- `AUTH_TOKEN_MISSING` (401) — Bearer header yok
- `AGENT_REVOKED` (401) — `agents.revoked_at IS NOT NULL`
- `AUTH_INVALID_CREDENTIALS` (401) — register apiKey match yok (mevcut ADR-002 §2 kodu reuse)
- `AUTH_REFRESH_INVALID` (401) — refresh JWT verify fail (mevcut ADR-002 §2 kodu reuse)
- `AGENT_FINGERPRINT_CONFLICT` (409) — cross-tenant device fingerprint çakışması (**yeni** — Phase 4 Sprint 1 taxonomy rezerv listesine eklenir)

**Cross-ref:**
- ADR-002 §2 (user auth error codes) — `AUTH_INVALID_CREDENTIALS`, `AUTH_REFRESH_INVALID`, `AUTH_TOKEN_INVALID` reuse; `AUTH_TOKEN_MISSING` user auth'ta da kullanılırsa shared.
- ADR-003 §13 (audit taxonomy) — `agent.created`, `agent.revoked` event'leri Phase 4+ eklenir; bu PR'da forward-ref.
- ADR-004 §6 Soru #6 yanıtı (per-tenant apiKey + per-device JWT + 1h/30d TTL) — kararlar korundu, yalnız implementasyon detayı kilitlendi.
- ADR-006 — yeni `AGENT_FINGERPRINT_CONFLICT` kodu Phase 4 Sprint 1 rezerv listesine eklenir.

<!-- ADR-004 §Amendment 2 (Session 62, 2026-05-13) — architect sub-agent; PR-3a (feat/print-agent-phase3-pr3a) auth backbone scope kilidi; PR-3b agent integration ayrı PR; Migration 037 agents tablosu (UUID PK + tenant_id FK + device_fingerprint + api_key_hash bcrypt12 + last_seen_at + revoked_at + revoke_reason + UNIQUE(tenant_id,device_fingerprint) + 2 partial index); API key format pk_${tenantIdShort}_${randomBase64url} 192-bit entropy; JWT_AGENT_SECRET ayrı env, type='agent'/'agent_refresh' claim, stateless rotation (Phase 5+ stateful revoke list); requireAgentJwt middleware apps/api/src/middleware/print-agent-auth.ts; X-Tenant-Id TAMAMEN kaldırılır (hibrit yok) PR-1+PR-2 testleri bu PR'da Bearer JWT'ye migrate; POST /agent/register + POST /agent/refresh endpoints; AGENT_FINGERPRINT_CONFLICT 409 yeni kod ADR-006 rezerv; Manager UI + audit log + rate limit + Agent skeleton register flow Phase 4+ deferred -->

### §Phase 3 PR-6 — Scope Kilidi (MSI Installer + nssm Windows Servisi, Session 67, 2026-05-14)

Phase 3'ün son PR'ı (branch: `feat/print-agent-phase3-pr6`). Bu alt bölüm ADR-004 ana §1-§8 kararlarını DEĞİŞTİRMEZ — yalnız §5 (Karar §1 + Soru #3 yanıtı: MSI installer + `nssm` Windows servisi, tool kilidi `pkg` + `nssm` + WiX) için uygulama detayını kilitler. Tetikleyici: PR-1 → PR-5a zincirinde Agent kod tarafı (skeleton + poll loop + auth + KDS enqueue + render primitives + TCP transport) hazır; Phase 3 kapanışı için Windows üzerinde "çift-tık kurulum + boot'ta otomatik başla" deneyimi gerek. PR-5b (USB transport) lokal donanıma bağlı kaldı → kullanıcı eşliğiyle ayrı PR olarak ileri tarihe ertelendi; PR-6 sandbox-tan tamamlanabilir.

**Önceki 5 PR ile uyum:**
- **PR-5a config loader 4-yol öncelik** zaten `%PROGRAMDATA%\restoran-pos\print-agent.json` okuyor (ADR-004 §5 Karar 5 + §6 hardcoded path). PR-6'nın görevi yalnız bu dosyayı **WiX `Component`** olarak `%PROGRAMDATA%` altına kopyalamak (`NeverOverwrite="yes"` flag ile re-install'da konfig korunur).
- **PR-3a auth backbone** apiKey format `pk_${tenantIdShort}_${random}`'i sabitledi → MSI **plaintext apiKey içermez**; kullanıcı kurulum sonrası Manager UI'dan apiKey üretir, config dosyasına manuel yapıştırır. Bu kural Türkçe README'de açıkça yazılır.
- **PR-5a TCP 9100** transport varsayılan `null` (config'de açıkça `printer.transport.type` set edilene kadar Agent fail-fast log'lar). MSI install sonrası ilk başlangıçta servis başlar ama "transport yok" uyarısı verir → bu **kasıtlı UX**, yanlış basım önler.

**Tool kilidi (§5'ten miras, YENİDEN TARTIŞILMAZ):** `@vercel/pkg` ile Node 22 → `dist/print-agent.exe`; `nssm` ile Windows Service registration; WiX Toolset ile `.msi` paketleme.

---

#### A) In-scope (dosya/aksiyon listesi)

Her madde için "neden bu PR'da" gerekçesi parantez içinde.

- **`apps/print-agent/package.json`** — `pkg` config + `scripts.build:exe` ekleme; `bin` field set (`"bin": "dist/index.js"`) ve `pkg` config bloğu (`assets`, `targets: ["node22-win-x64"]`, `outputPath: "dist/exe/"`). *(Tek `.exe`'ye paketlenmiş Node 22 binary olmadan nssm servis olarak başlatamaz; bu PR'ın gate adımı.)*
- **`apps/print-agent/pkg.config.json`** (yeni) — pkg için ayrı config (package.json'ı şişirmemek için). `targets`, `outputPath`, `assets` (CP857 encode tabloları, varsa template dosyaları). *(PR-4a/4b'de eklenen render primitive asset'leri runtime'da binary içine paketlenmeli.)*
- **`apps/print-agent/installer/print-agent.wxs`** (yeni) — WiX project file: `Product`, `Package`, `MediaTemplate`, `Feature`, `Component` (binary + nssm.exe + config template), `ServiceInstall`, `ServiceControl`, `RegistryValue` (Add/Remove Programs). *(MSI'ın deklaratif spesifikasyonu; manuel "cmd ile kayıt" v3 pain-point #3'ü tam burada kapanır.)*
- **`apps/print-agent/installer/print-agent.config.json.template`** (yeni) — `%PROGRAMDATA%\restoran-pos\print-agent.json`'a `NeverOverwrite="yes"` ile kopyalanır. Default değerler: `cloud.baseUrl`, `cloud.pollIntervalSec: 5`, `printer.transport: null`, `agent.apiKey: ""` (boş; kullanıcı doldurur). *(PR-5a config loader sözleşmesiyle birebir uyumlu olmalı; sapma drift yaratır.)*
- **`apps/print-agent/installer/build-msi.ps1`** (yeni) — lokal + CI ortak helper PowerShell script: `pnpm build:exe` → `candle.exe print-agent.wxs` → `light.exe -ext WixUtilExtension print-agent.wixobj -out print-agent.msi`. Version pinning `package.json`'dan okur. *(Tek komutla yeniden üretilebilir build; "ben şimdi nasıl build alıyordum" sorusunu öldürür.)*
- **`apps/print-agent/installer/README.md`** (yeni) — Türkçe kurulum/kaldırma talimatı (admin PowerShell → `msiexec /i print-agent.msi`, çift tık alternatifi, `nssm stop/start/edit`, Olay Görüntüleyici nereye bakılır, config dosyası nasıl düzenlenir). *(Operatör/kasiyer-tarafı belge; v3'te `installation-guide.md` v3'ten kalan kafa karışıklığını öldürür.)*
- **`apps/print-agent/installer/.gitignore`** (yeni) — `bin/`, `obj/`, `*.wixobj`, `*.wixpdb`, `*.msi`, `dist/exe/`. *(Build artifact'lerinin repo'ya sızması yasak; CI artifact'i ayrı yere upload eder.)*
- **`.github/workflows/print-agent-msi.yml`** (yeni — mevcut `ci.yml`'e ek **job** değil, ayrı workflow): `on: workflow_dispatch + push tags 'print-agent-v*'`; `runs-on: windows-latest`; adımlar: pnpm setup → `pnpm install` → `pnpm --filter @restoran-pos/print-agent build:exe` → WiX kurulum (`dotnet tool install --global wix`) → `pwsh apps/print-agent/installer/build-msi.ps1` → `actions/upload-artifact` ile `print-agent-${version}.msi` yükle. *(MSI üretimi nadir tetiklenir; her PR'da çalışmaz — CI dakika bütçesini sömürmez. Tag-based release-friendly.)*
- **`apps/print-agent/src/version.ts`** (yeni, tek satır) — `package.json` version'ı runtime'a expose eder (`/healthz` endpoint'i Phase 4+'da kullanır; bu PR'da yalnız WiX `ProductVersion` ve `nssm` `DisplayName`'inde tutarlı olması için sabit alıntı kaynağı). *(Version drift önleme; WiX manuel string yazmaz.)*

---

#### B) Out-of-scope (v5.1+ backlog — açıkça liste)

Her madde için "neden v5.1" gerekçesi.

- **Icon `.ico` dosyası** — varsayılan WiX `WixUIBannerBmp` yeterli; özel ikon brand/tasarım kararı, Phase 3 kapanışı için kritik değil. *(Tasarım hattı henüz hazır değil.)*
- **Authenticode code signing** — sertifika satın alma (~$300/yıl) + CI'da `AZURE_KEY_VAULT_SECRET` veya `SIGNTOOL` secret config gerek. Kullanıcı tek tenant ve admin kurulum yapacak → SmartScreen "publisher unknown" uyarısı kabul edilebilir. *(v5.1 multi-tenant pilot öncesi imzalanır.)*
- **Auto-update kanalı (Squirrel.Windows / MSI patch / OTA)** — MVP'de version bump = manuel `.msi` indir + üzerine çift-tık. Squirrel native Electron için optimize, bizim Node + nssm stack'ine fit etmiyor. *(v5.1: 2+ tenant olunca güncelleme akışı zorunlu olur.)*
- **Per-user install option** — per-machine (`InstallScope="perMachine"`) sabit; servis tüm kullanıcılar için boot'ta başlar. Per-user Windows Service kuramaz (UAC + service control manager). *(Mimari olarak değil, OS olarak imkansız.)*
- **Uninstaller'da config dosyası temizleme** — `%PROGRAMDATA%\restoran-pos\print-agent.json` uninstall sonrası **korunur**. Kullanıcı re-install ederse apiKey + IP'yi yeniden girmek zorunda kalmasın. Tam temizlik için README'de manuel komut verilir. *(Operatör için "yanlışlıkla kaldırdım, kayıt gitmesin" güvencesi.)*
- **Crash dump toplama, structured logging rotation** — şu an `nssm` `AppStdout`/`AppStderr` `%PROGRAMDATA%\restoran-pos\logs\` altına yönlendirilir; rotation Windows'a bırakılır. Sentry/log shipping observability ADR (henüz yok) içinde tartışılır. *(Observability ADR'siz erken karar tuzağı.)*
- **USB transport (PR-5b)** — node-thermal-printer USB binding lokal donanım test gerektirir; user eli erişince ayrı PR. *(Donanıma bağımlı.)*
- **Multi-printer routing** — 1:1 Agent-printer ana §3 kararı; multi-printer v5.1 backlog'unda zaten kayıtlı. *(ADR-004 ana karar.)*
- **MSI bundle (Print Agent + Caller Bridge tek installer)** — Caller Bridge `.NET 8 Windows Service` ayrı tool kilidi (ADR-XXX caller-id); WiX `Bundle` ile birleştirme operasyonel olgunluk gerek. *(v5.1 backlog, ADR-XXX caller-id §B referansı zaten not.)*

---

#### C) 4 zorunlu karar — net cevaplar

**Soru #1: `nssm.exe` nereden gelecek?**

→ **(a) MSI içine embed (binary ~850 KB)** — SEÇİLDİ.

Gerekçe: (i) Restoran PC'lerinin offline kurulum şartı var — kasiyerin "internet bağlantısı yok, installer bunu da indirsin" sürprizi yaşaması yasak. (ii) `nssm` Public Domain (CC0) lisansı — embed legal pürüzsüz. (iii) 850 KB MSI toplam boyutuna ihmal edilebilir katkı (Node binary `pkg` ile zaten ~40 MB). (iv) Build determinism: GitHub release link'i bir gün ölürse CI fail; embed ile bağımlılık kesilir. Reddedilen: (b) "kullanıcı ayrı kursun" → v3 pain-point #3 tam burada; (c) "build-time indir" → CI internet'e bağımlı + offline pilot kurulumda imkansız.

**Soru #2: MSI install dizini?**

→ **(a) `%PROGRAMFILES%\Restoran POS\Print Agent\`** — SEÇİLDİ.

Gerekçe: (i) 64-bit binary (`node22-win-x64`) → `Program Files` (x86 değil); WiX `Platform="x64"` + `InstallScope="perMachine"`. (ii) Admin elevation MSI kurulumunda zaten zorunlu (servis kayıt için) → `Program Files`'a yazma yetkisi sorun değil. (iii) Windows konvansiyonu: machine-wide service binary'leri Program Files'tadır; %LOCALAPPDATA% per-user (servis impossible) + Windows defender taranma kuralları farklı. Reddedilen: (b) Program Files (x86) → 32-bit changed olur, biz x64'üz; (c) %LOCALAPPDATA% → service install fail.

**Soru #3: CI'da MSI build platform?**

→ **(c) `windows-latest` runner + WiX v4 (`dotnet tool install --global wix`)** — SEÇİLDİ.

Gerekçe: (i) WiX v4 .NET 6+ tabanlı, cross-platform CLI (`wix build`); v3'ün `candle/light` arkaplanını kapsar ama daha temiz syntax. Microsoft official tool, 2024+ aktif geliştirme. (ii) `windows-latest` runner zaten projede mevcut (Playwright vb. henüz değil ama OS-level Windows-only adımlar için gerek). (iii) Ubuntu + cross-build mümkün ama WiX v4 Linux'ta da çalışırken Windows runner'da debug kolaylığı (servis kaydı test edilebilir, MSI install/uninstall manuel doğrulanabilir). (iv) CI dakika maliyeti: workflow `workflow_dispatch + tag push` ile nadir → windows runner pahalı dakikası bütçeye yük değil. Reddedilen: (a) WiX v3 → 2024'te legacy, .NET Framework 3.5 dependency Windows runner'da yavaş setup; (b) Ubuntu + WiX v4 → debug + manuel test imkanı dar.

**Soru #4: Windows servisi hangi kullanıcı altında çalışır?**

→ **(a) `LocalSystem`** — SEÇİLDİ (nssm default).

Gerekçe: (i) Print Agent **outbound HTTP** yapar (cloud API'ye polling) — `LocalSystem` outbound network izinli, ek firewall kuralı gerekmez. (ii) **TCP 9100 yazıcısına bağlanır** (PR-5a transport) — yazıcı LAN'da shared değil, IP:port direkt → `LocalSystem` yeterli. (iii) USB yazıcı (PR-5b) için `LocalSystem` USB device access izinli; `NetworkService` USB'ye yetki kısıtlı. (iv) `RestoranPosPrintAgent` lokal user yaratmak operasyonel karmaşıklık (password rotation, lokal user politikası) — 1 tenant + admin kurulum bağlamında over-engineering. Reddedilen: (b) NetworkService → USB transport (PR-5b) zorlaşır; (c) Yeni lokal user → şifre yönetimi + WiX'te `User`/`util:User` extension karmaşıklığı, faydadan büyük.

---

#### D) DoD (Definition of Done) checklist

PR-1/Amendment 1/Amendment 2 paterni — madde madde.

- [ ] `pnpm --filter @restoran-pos/print-agent build:exe` temiz çıkış kodu 0; `apps/print-agent/dist/exe/print-agent.exe` üretir; binary `--version` flag'ine `package.json` version'ı döner.
- [ ] `apps/print-agent/installer/build-msi.ps1` admin PowerShell'de temiz çıkış; `apps/print-agent/installer/dist/print-agent-${version}.msi` üretir; MSI boyutu < 60 MB (Node bundled binary + nssm + WiX overhead).
- [ ] WiX project file `light.exe` warning sayısı = 0 (`-pedantic` flag'siz default seviyede); `ICE` validation warning'leri açıklamalı `-sice:ICExxx` ile yalnız bilinçli olarak suppress edilir.
- [ ] CI `print-agent-msi.yml` workflow `windows-latest` runner'da yeşil; `workflow_dispatch` ile manuel tetikleme + `print-agent-v*` tag push otomatik tetikleme test edildi; artifact `.msi` dosyası 7 gün retention ile yüklendi.
- [ ] WiX `ServiceInstall` directives: `Name="RestoranPosPrintAgent"`, `DisplayName="Restoran POS Print Agent"`, `Description="Cloud kuyruğundan yazıcı işlerini alır ve ESC/POS yazıcıya gönderir."` (Türkçe), `Start="auto"`, `Account="LocalSystem"`.
- [ ] WiX `ServiceControl` directives: install sırasında `Start="install" Stop="both" Remove="uninstall"`; servis install sonrası otomatik başlar.
- [ ] Install sonrası: (a) servis `Running` durumda (`Get-Service RestoranPosPrintAgent`), (b) `%PROGRAMDATA%\restoran-pos\print-agent.json` mevcut, (c) `%PROGRAMFILES%\Restoran POS\Print Agent\print-agent.exe` mevcut, (d) Add/Remove Programs'ta "Restoran POS Print Agent" satırı görünür.
- [ ] Uninstall sonrası: (a) servis kaldırılmış (Service Control Manager'da yok), (b) `%PROGRAMFILES%\Restoran POS\Print Agent\` dizini silinmiş, (c) `%PROGRAMDATA%\restoran-pos\print-agent.json` **KORUNUR** (re-install dostu, README'de manuel temizlik talimatı var).
- [ ] `apps/print-agent/installer/README.md` Türkçe; 4 bölüm: (1) Sistem gereksinimi (Windows 10+ x64, admin yetki), (2) Kurulum (çift tık + admin PowerShell `msiexec` alternatifi), (3) Config dosyası nasıl düzenlenir (apiKey + TCP IP:port + cloud URL), (4) Kaldırma + log konumu (`%PROGRAMDATA%\restoran-pos\logs\`).
- [ ] **Smoke senaryo dökümante (`installer/README.md` ek bölüm "Doğrulama")**: admin PowerShell → `msiexec /i print-agent.msi /qb` → `Get-Service` running → config'de geçerli apiKey + cloud URL girildikten sonra servis restart → `%PROGRAMDATA%\restoran-pos\logs\stdout.log` içinde "cloud poll started" mesajı → `msiexec /x print-agent.msi /qb` → servis listede yok.
- [ ] Tool kilidi (§5) `pkg + nssm + WiX` korundu; alternatif tool (Inno Setup, NSIS, electron-builder, advinst) **eklenmedi**.
- [ ] **v5.1 backlog**: `docs/v5-roadmap.md` veya `.claude/memory/scratchpad.md` içinde "Print Agent MSI v5.1: icon, code signing, auto-update, MSI bundle (Caller Bridge birleşik)" satırı var.

---

#### E) Cross-ref

- **ADR-004 §5** (tool kilidi `pkg + nssm + WiX`) — bu amendment uygulama detayını kilitler, tool seçimi değişmez.
- **ADR-004 §6** (`%PROGRAMDATA%/restoran-pos/print-agent.json` config path) — WiX `Component` `NeverOverwrite="yes"` ile bu path'e template kopyalanır; PR-5a config loader sözleşmesi miras alınır.
- **PR-5a** (TCP transport + config loader 4-yol öncelik) — install sonrası default config'de `printer.transport: null` → Agent fail-fast log mesajı kullanıcıyı config dolduralım uyarır.
- **PR-3a auth backbone** — apiKey plaintext MSI'a embed edilmez; kurulum sonrası Manager UI'da üretilip config'e manuel girilir. README bu adımı net anlatır.
- **ADR-XXX caller-id §B** (`.NET 8 Windows Service` Caller Bridge) — v5.1 backlog'da WiX `Bundle` ile birleştirme not edildi; bu PR'da scope dışı.
- **v3 pain-point #3** (`docs/v3-reference/pain-points.md` §3 elle kurulum, "cmd ile kayıt" hatası) — PR-6 ile **kapanır** (çift tık MSI + servis otomatik kayıt).

---

#### F) Implementer brief özet (parent agent için)

1. **Branch:** `feat/print-agent-phase3-pr6` (worktree'den ayrılır; main'e direkt commit yasak — branch-first workflow MEMORY.md).
2. **Dosya whitelist:** `apps/print-agent/package.json` (pkg config + build:exe script), `apps/print-agent/pkg.config.json` (yeni), `apps/print-agent/src/version.ts` (yeni tek satır), `apps/print-agent/installer/print-agent.wxs` (yeni WiX), `apps/print-agent/installer/print-agent.config.json.template` (yeni), `apps/print-agent/installer/build-msi.ps1` (yeni), `apps/print-agent/installer/README.md` (yeni Türkçe), `apps/print-agent/installer/.gitignore` (yeni), `.github/workflows/print-agent-msi.yml` (yeni workflow — mevcut `ci.yml`'e ek değil).
3. **Karar matrisi (Soru #1–#4):** nssm embed, `%PROGRAMFILES%\Restoran POS\Print Agent\`, `windows-latest` + WiX v4 (`dotnet tool install --global wix`), `LocalSystem` account.
4. **DoD §D'deki 12 madde** — her birine ait commit message veya PR checklist satırı; smoke senaryo (`installer/README.md` "Doğrulama" bölümü) komut komut yazılır.
5. **Test stratejisi:** Pure unit test PR-6 için **yok** (MSI binary build, runtime kodu değişmez); doğrulama CI yeşil + manuel smoke (lokal Windows VM veya kullanıcı PC'sinde admin PowerShell). PR açıklamasında "manuel test gerek, CI sadece build doğrular" notu.
6. **Türkçe README zorunlu** (CLAUDE.md kullanıcıya görünen Türkçe kuralı); install/uninstall + config + log path + 4 numaralı doğrulama senaryosu.
7. **Tool kilidi koruma:** Inno Setup / NSIS / electron-builder gibi alternatif yasak; tartışılırsa ADR amendment gerek.

---

#### G) Risk + uyarılar

- **WiX v4 olgunluk:** v4 2024+ aktif ama bazı şirket runner'larında v3 default; `dotnet tool install --global wix` her CI run'da kurulum süresi ~30 sn ekler — kabul edilebilir.
- **`pkg` deprecated risk:** `@vercel/pkg` 2024'te "maintenance mode" duyuruldu; alternatif `node --experimental-sea-config` (Single Executable Apps) henüz olgun değil. Phase 4+ revize ihtiyacı doğarsa **ayrı amendment** ile tool migration tartışılır; PR-6 mevcut `pkg`'i kullanır (working tool > theoretical future).
- **Manuel test ihtiyacı:** CI sadece build doğrular; install/uninstall + servis start/stop manuel — Windows VM veya kullanıcı PC erişimi olmadan PR merge için "build green + dokümante smoke" yeterli sayılır. İlk pilot kurulumda fiziksel doğrulama (kullanıcı PC).
- **Config dosyası migration:** Phase 4+ config schema değişirse `NeverOverwrite="yes"` problemi olur (eski config kullanıcı PC'sinde kalır). Migration stratejisi (config versioning) **Phase 4+ amendment** olarak forward-ref edilir; PR-6 schema-stable varsayar.

<!-- ADR-004 §Phase 3 PR-6 scope kilidi (Session 67, 2026-05-14) — architect sub-agent; apps/print-agent/installer iskelet + WiX v4 + nssm + windows-latest CI job; tool kilidi §5 değişmedi (pkg + nssm + WiX); 4 karar (nssm embed / Program Files x64 perMachine / windows-latest WiX v4 dotnet tool / LocalSystem account); MSI install %PROGRAMFILES%\Restoran POS\Print Agent\ + config %PROGRAMDATA%\restoran-pos\print-agent.json NeverOverwrite; uninstall config korur; build-msi.ps1 + Türkçe README + workflow_dispatch+tag-push trigger; v5.1 backlog: icon/code signing/auto-update/MSI bundle Caller Bridge; PR-5b USB ertelendi; pkg deprecated risk Phase 4+ amendment forward-ref -->

---

### §Phase 3 PR-5b — Scope Kilidi (USB Transport, Session 69, 2026-05-14)

Phase 3'ün ertelenmiş tek sub-PR'ı (branch: `feat/print-agent-phase3-pr5b`). Bu alt bölüm ADR-004 ana §1-§8 kararlarını DEĞİŞTİRMEZ — yalnız §5 (Tool Kilidi: USB öncelikli + TCP fallback) için **USB transport library + config discriminator + dispatch** uygulama detayını kilitler. Tetikleyici: Session 66 PR-5a TCP transport `apps/print-agent/src/printer/tcp-transport.ts` mevcut (settle pattern, ECONNREFUSED/ETIMEDOUT/EPIPE error handling); kullanıcının USB ESC/POS yazıcısı eline geldi → lokal donanım eşliği artık mümkün. PR-6 (MSI) Session 67/68'de production-ready kapandı; PR-5b ile **Phase 3 9/9 ✅ closure mührü** atılır.

**Önceki PR'lar ile uyum:**
- **PR-5a config loader** `PrinterConfigSchema = z.object({ type: z.literal('tcp'), host, port, timeoutMs })` formatında — PR-5b bu schema'yı `z.discriminatedUnion('type', [TcpSchema, UsbSchema])` olarak migrate eder. Mevcut `config.json` dosyaları **BREAKING DEĞİL** (zaten `type: 'tcp'` set, schema parse PASS).
- **PR-5a `sendToTcpPrinter(bytes, config) → Promise<void>`** interface paritesi: USB transport aynı imzayı taşır (`sendToUsbPrinter(bytes, config) → Promise<void>`); Agent loop dispatch bir tek `if/switch` ile büyür.
- **PR-4a render primitives** (CP857 encode + ESC/POS init `\x1B@` + cut `\x1Di`) zaten byte array üretir → USB bulk-out endpoint'e aynı byte stream gider; transport-agnostic.
- **PR-6 MSI** `@yao-pkg/pkg` ile binary üretiyor — PR-5b'nin seçtiği USB library `pkg bundling` ile uyumlu olmalı (native `.node` binary için `pkg-fetch`+`assets` config gerek; Soru #1 cevabı).

**Tool kilidi (§5'ten miras, YENİDEN TARTIŞILMAZ):** USB transport library Soru #1'de net karar verilir; pkg + nssm + WiX dokunulmaz.

---

#### A) In-scope (dosya/aksiyon listesi)

Her madde için "neden bu PR'da" gerekçesi parantez içinde.

- **`apps/print-agent/package.json`** — `dependencies` ekleme: `usb` (node-usb, Soru #1 cevabı). `pkg.assets` config'ine native binary (`node_modules/usb/prebuilds/win32-x64/node.napi.node`) eklenir ki `@yao-pkg/pkg` bundle'da fail etmesin. *(PR-6 MSI build'i bu native binary olmadan runtime'da `Cannot find module 'usb'` patlar; pkg config kritik.)*
- **`apps/print-agent/src/printer/config.ts`** — `PrinterConfigSchema` migrate: `TcpSchema` (mevcut) + yeni `UsbSchema` (`type: z.literal('usb'), vendorId: z.number().int(), productId: z.number().int(), serialNumber: z.string().optional()` — Soru #2 cevabı). `PrinterConfigSchema = z.discriminatedUnion('type', [TcpSchema, UsbSchema])`. `PrinterConfig` type-export `z.infer`'dan otomatik union çıkar. *(Tek transport satırı yerine discriminated union; PR-5a config dosyaları geriye dönük uyumlu.)*
- **`apps/print-agent/src/printer/usb-transport.ts`** (yeni) — `sendToUsbPrinter(bytes: Uint8Array, config: UsbConfig): Promise<void>`. İçinde: (i) `usb.findByIds(vendorId, productId)` veya çoklu cihaz varsa `usb.getDeviceList().find(...)` + opsiyonel `serialNumber` disambiguator, (ii) `device.open()` + `device.interface(0).claim()` (kernel driver detach Windows'ta no-op), (iii) bulk-out endpoint auto-discovery: `iface.endpoints.find(ep => ep.direction === 'out' && ep.transferType === LIBUSB_TRANSFER_TYPE_BULK)` (Soru #3 cevabı), (iv) `endpoint.transfer(Buffer.from(bytes), cb)` Promise wrap + timeout (`config.timeoutMs` default 10000), (v) `device.close()` finally bloğunda. Error handling: cihaz bulunamadı (`LIBUSB_ERROR_NO_DEVICE`), erişim reddi (`LIBUSB_ERROR_ACCESS`), timeout (`LIBUSB_ERROR_TIMEOUT`) — anlamlı mesajla throw. *(TCP transport interface paritesi şart; dispatch bir tek discriminator switch.)*
- **`apps/print-agent/src/printer/usb-transport.test.ts`** (yeni) — `vitest` unit test, `vi.mock('usb', () => ({ ... }))` ile node-usb sahte (Soru #4 cevabı). 6-8 case: (a) happy path bulk write success, (b) device not found throws, (c) endpoint not found throws (no bulk-out), (d) timeout throws, (e) serialNumber disambiguator picks correct device, (f) `device.close()` finally'de hatada bile çağrılır, (g) interface claim fail throws, (h) byte stream içeriği `endpoint.transfer`'a aynen iletilir (CP857 byte dizisi doğrulama). *(Sandbox CI'da gerçek USB yok → mock şart; real printer smoke kullanıcı eşliğine kalır.)*
- **`apps/print-agent/src/index.ts`** — `pollOnce(cfg, session, printerConfig)` içinde dispatch: `const transport = printerConfig.type === 'usb' ? sendToUsbPrinter : sendToTcpPrinter; await transport(bytes, printerConfig);`. TypeScript discriminated union narrowing `printerConfig.type === 'usb'` branch'inde `UsbConfig` tipini otomatik çıkarır. *(Tek satır dispatch; mevcut PR-5a kod akışı korunur.)*
- **`apps/print-agent/installer/print-agent.config.json.template`** — `printer` section'ına USB örneği yorum bloğu olarak eklenir (`// USB örneği: { "type": "usb", "vendorId": 1305, "productId": 8211, "serialNumber": "ABC123" }` — vendorId+productId integer, Windows'ta Aygıt Yöneticisi'nden bulunabilir). Default şablon `type: null` veya `type: 'tcp'` kalır; kullanıcı USB seçerse manuel günceller. *(Operatör USB kurulum için "nereden bulurum" kafa karışıklığını öldürür.)*
- **`apps/print-agent/installer/README.md`** — Türkçe yapılandırma bölümüne **"USB Yazıcı Yapılandırması"** alt-başlığı: (1) Aygıt Yöneticisi → Yazıcı → Özellikler → Donanım Kimlikleri → `USB\VID_XXXX&PID_YYYY` formatından `vendorId` (hex → decimal: `XXXX`) ve `productId` decimal çıkarma, (2) `config.json`'a `type: "usb"` + ID'leri yazma, (3) servis restart (`nssm restart RestoranPosPrintAgent`), (4) smoke: log'da "USB printer found, bulk-out endpoint claimed" mesajı. *(Kullanıcı tek başına USB yapılandırması yapabilsin diye adım adım.)*

---

#### B) Out-of-scope (v5.1+ backlog veya hiç)

Her madde için "neden v5.1" gerekçesi.

- **Multi-printer routing** (kitchen + bar + receipt aynı Agent'ta birden çok USB cihaz aynı anda) — ADR-004 §3 1:1 Agent-printer ana karar; multi-printer ADR-022 v5.1 backlog'unda zaten kayıtlı. *(Ana mimari karar, PR-5b kapsamı değil.)*
- **USB hot-plug detection** (cihaz fişten çıkıp tekrar takılırsa otomatik recovery, `usb.on('attach' | 'detach')` event listener) — basit retry yeterli: cihaz bulunamazsa job FAIL → Agent next poll'da tekrar dener. Hot-plug event listener event loop'ta hayatta tutma + cleanup karmaşıklığı; restoran ortamında yazıcı fişi çıkma nadir → over-engineering. *(v5.1+ backlog, ADR-022 M-yeni olarak kayıt edilebilir.)*
- **ESC/POS protokol seviyesi ack** (`DLE EOT 1` printer status query → cevap byte parse: kağıt var/yok, kapak açık/kapalı, jam) — TCP transport'ta da yok; 1-yön byte stream pattern korunur. USB bidirectional iletişim mümkün ama PR-5b kapsamı transport-level send, protokol ack ayrı feature. *(v5.1+ "printer status integration" yeni feature, ayrı ADR gerek.)*
- **USB printer firmware update / config** (printer-side ESC/POS DIP switch, code page set komutu) — kullanıcı printer-side manuel yapar (yazıcının kendi config menüsü); Agent transport'u kapsam dışı. *(Cihaz spesifik, Agent generic değil.)*
- **WinUSB / WPD (Windows Portable Devices) alternatif transport** — libusb tabanlı `usb` paketi yeterli; WinUSB Windows-spesifik native API, cross-platform potansiyelini öldürür (Linux/macOS gelecek için kapatır). *(Library seçimi kapanmıştır; Soru #1'de tartışıldı.)*
- **USB device chooser UI** (Agent başlatıldığında bağlı USB cihazları listeleyip seçim modal) — Agent CLI/service mode'da çalışır, UI yok; config dosyası ile statik seçim yeterli. *(Manager UI'ya entegrasyon v5.1+ "Printer Discovery API" feature olarak ayrı.)*

---

#### C) 4 zorunlu karar — net cevaplar

**Soru #1: USB library seçimi**

→ **(a) `node-usb` (libusb tabanlı, npm `usb` paketi)** — SEÇİLDİ.

Gerekçe: (i) **Pre-built binary**: `usb` paketi `prebuildify` ile Windows x64 native binary (`node.napi.node`) shipler — kullanıcı PC'sinde MSVC build tools kurulu olması gerekmez (kritik: restoran PC'sinde dev toolchain yok). (ii) **`@yao-pkg/pkg` uyumu**: native `.node` binary `pkg.assets` config'ine eklenince bundle'a girer; PR-6 build pipeline'ı bozulmaz. (iii) **Lisans**: BSD-2-Clause — embed legal pürüzsüz. (iv) **Bakım**: 2024+ aktif (`node-usb/node-usb` GitHub), Node 22 desteği N-API ile garantili. (v) **Cross-platform potansiyeli**: libusb Linux/macOS'ta da çalışır (Phase 4+ multi-OS ihtimali açık kalır). Reddedilen: **(b) `escpos-usb-adapter`** → `node-escpos` ekosistemine bağımlılık ekler, biz render primitive'ları PR-4a'da kendi yazdık; ek abstract layer maintenance yükü; **(c) WinUSB direct** → Win32 API binding (`node-ffi-napi`) ölmüş paket, native build complexity ölçüde; **(d) USB-Serial adapter** → ESC/POS yazıcılar CDC ACM emülasyonu **bazı modellerde** var ama generic değil; vendor-specific bulk transfer endpoint pattern daha güvenli.

**Soru #2: USB device identification — config'de ne tutulur?**

→ **(c) `vendorId + productId` zorunlu + `serialNumber` opsiyonel disambiguator** — SEÇİLDİ.

Gerekçe: (i) **Production env (kullanıcının restoranı)**: tek USB ESC/POS yazıcı bağlı → vendorId+productId yeterli, `findByIds(vid, pid)` ilk eşleşeni döner. (ii) **Lab/test env veya çoklu cihaz pilot kurulum**: aynı model 2+ yazıcı (örn. 2x Epson TM-T20III) takılıysa vid+pid aynı → ayırt etmek için `serialNumber` (opsiyonel). USB descriptor'dan `device.getStringDescriptor(device.deviceDescriptor.iSerialNumber)` ile okunur, config'de set edildiyse filtre uygulanır. (iii) **UX**: kullanıcı Aygıt Yöneticisi'nden vid+pid'i tek hamlede çıkarır (README'de adım adım); serialNumber'ı yalnız "iki yazıcım var, hangisi?" sorduğunda doldurur. (iv) **Cihaz kimliği güvenirliği**: serialNumber USB descriptor'da **garanti değil** (ucuz Çin yazıcılarında boş veya hep `0` döner) → tek başına primary key yapmak kırılgan. Reddedilen: **(a) sadece vid+pid** → çoklu cihazda ayırt edilemez; **(b) sadece serialNumber** → her yazıcıda yok, üretici implementasyonuna bağımlı.

**Soru #3: Endpoint (USB bulk-out) keşfi — otomatik mi config'te mi?**

→ **(a) Otomatik (auto-discovery)** — SEÇİLDİ.

Gerekçe: (i) **ESC/POS USB printer pattern**: %99 cihaz `Interface 0`, tek `bulk-out endpoint` (`0x01` veya `0x02` adresinde) kullanır — Epson, Star, Bixolon, Citizen, generic Çin yazıcılar dahil. `iface.endpoints.find(ep => ep.direction === 'out' && ep.transferType === LIBUSB_TRANSFER_TYPE_BULK)` deterministik tek sonuç verir. (ii) **UX**: kullanıcı `vendorId + productId` zaten girmek zorunda; `interfaceNumber: 0, endpointAddress: 0x02` ekstra alan operatör kafa karıştırır + yanlış yazılırsa cryptic LIBUSB error. (iii) **Fallback**: ileride exotic cihaz çıkarsa amendment ile `endpointAddress` config override eklenebilir (Hibrit (c) gelecekte mümkün, ama PR-5b kapsamı dışı YAGNI). (iv) **Hata mesajı**: endpoint bulunamazsa Türkçe "USB yazıcı bulundu ama bulk-out endpoint yok; cihaz ESC/POS uyumlu olmayabilir" mesajı kullanıcıya. Reddedilen: **(b) explicit config** → kullanıcı yükü, yanlış adres = sessiz fail; **(c) hibrit** → şu an YAGNI, exotic cihaz ihtiyacı doğmadan eklenirse YAGNI ihlali.

**Soru #4: CI test strategy — USB transport sandbox'tan nasıl test edilir?**

→ **(c) Hibrit: unit test (vitest mock `usb` module) + integration test SKIP CI'da (`it.skipIf(process.env.CI)` lokal eşliği)** — SEÇİLDİ.

Gerekçe: (i) **Sandbox / CI gerçek USB yok** → unit test zorunlu mock layer (vitest `vi.mock('usb', () => ({ findByIds, getDeviceList, ... }))`). 6-8 case mock byte stream + error path coverage. (ii) **Real printer smoke** lokal donanım gerekir → `it.skipIf(process.env.CI)` ile lokal koşulda Türkçe CP857 (`Şişman pide`) + ESC/POS init/cut basım doğrulanır; CI'da skip. (iii) **TCP transport'taki settle pattern paritesi** unit test'lerde aynı pattern (Promise resolve/reject mock callback). (iv) **Coverage drift riski**: mock'lar gerçek libusb davranışını birebir taklit etmez; lokal smoke + kullanıcı eşliği bu boşluğu kapatır (DoD § §D'de explicit). Reddedilen: **(a) sadece mock** → real cihazla gerçek bulk transfer test edilmez, bug production'a sızar; **(b) sadece skip lokal** → unit coverage düşer, regression bot algılamaz.

---

#### D) DoD (Definition of Done) checklist

PR-1/Amendment 1/Amendment 2/PR-6 paterni — madde madde.

- [ ] Branch `feat/print-agent-phase3-pr5b` (worktree'den ayrılır; main'e direkt commit yasak — branch-first workflow MEMORY.md).
- [ ] `pnpm install` — `usb` paketi Windows x64 prebuilt binary kurulumu başarılı (`node_modules/usb/prebuilds/win32-x64/node.napi.node` mevcut); native MSVC build tetiklenmedi.
- [ ] `pnpm --filter @restoran-pos/print-agent typecheck` temiz; `z.discriminatedUnion` narrowing `printerConfig.type === 'usb'` branch'inde `UsbConfig` tipi otomatik çıkar.
- [ ] `pnpm --filter @restoran-pos/print-agent test` — mevcut 10 sandbox unit test + yeni 6-8 USB unit test (mock `vi.mock('usb')`) PASS; her test < 100ms.
- [ ] `pnpm --filter @restoran-pos/print-agent build:exe` (`@yao-pkg/pkg`) USB native binary (`node.napi.node`) `pkg.assets` config sayesinde bundle'a dahil; exe runtime'da `require('usb')` patlamaz.
- [ ] **Lokal MSI build** (`apps/print-agent/installer/build-msi.ps1`) — yeni `usb` library dahil binary kullanıcının PC'sinde install/uninstall PASS; MSI boyutu < 65 MB (PR-6 < 60 MB hedefine +5 MB tolerans).
- [ ] **Real printer smoke (kullanıcı eşliği ZORUNLU):** kullanıcının USB ESC/POS yazıcısı bağlı, config'de `type: usb` + vendorId/productId set; Agent servis restart → kuyruğa test job push → kağıtta çıktı: (a) Türkçe CP857 (`Şişman pide`, `Çorba`, `Içecek` karakterleri doğru), (b) ESC/POS init `\x1B@` reset, (c) cut `\x1Di` ile kağıt kesilir. Kullanıcı görsel doğrulama PASS verir.
- [ ] CI `ci.yml` + `Playwright Smoke` + `migration-check` + `print-agent-msi.yml` yeşil; integration smoke USB CI'da skip (`it.skipIf(process.env.CI)`), unit mock PASS.
- [ ] `apps/print-agent/installer/print-agent.config.json.template` USB section comment örneği eklendi (vendorId/productId/serialNumber).
- [ ] `apps/print-agent/installer/README.md` "USB Yazıcı Yapılandırması" alt-başlığı eklendi: Aygıt Yöneticisi'nden vid+pid bulma + config örnek + servis restart + smoke log mesajı.
- [ ] Tool kilidi (§5) `node-usb` library seçimi `escpos-usb-adapter` / WinUSB / USB-Serial alternatif yasak; tartışılırsa ADR amendment gerek.
- [ ] **Phase 3 9/9 ✅ closure mührü**: `docs/project-charter.md` §Phase 3 "Durum" satırı `8/9 PR (PR-5b ertelendi)` → `9/9 PR ✅ KAPANDI`; `.claude/memory/scratchpad.md` Phase 3 backlog kaldırıldı; Session 69 özetinde mühür satırı.

---

#### E) Cross-ref

- **ADR-004 §5** (tool kilidi USB öncelikli + TCP fallback) — bu amendment USB library seçimini (`node-usb`) kilitler; pkg + nssm + WiX dokunulmaz.
- **ADR-004 §3 1:1 Agent-printer** — PR-5b tek-cihaz varsayımını korur; multi-printer ADR-022 v5.1 backlog'unda zaten kayıtlı.
- **PR-5a TCP transport** (Session 66 PR #173) — `PrinterConfigSchema` `z.discriminatedUnion` migrate edilir; mevcut `type: 'tcp'` config'ler **geriye dönük uyumlu**.
- **PR-4a render primitives** (Session 65) — CP857 byte stream + ESC/POS init/cut transport-agnostic; USB bulk-out endpoint'e aynı byte dizisi gider.
- **PR-6 MSI** (Session 67/68) — `pkg.assets` config'ine `usb` native binary (`node.napi.node`) eklenir; build pipeline değişmez.
- **ADR-022 v5.1+ Backlog** — USB hot-plug detection + ESC/POS status query + multi-printer routing ileride M7-M9 olarak eklenebilir; PR-5b kapsamı dışı.
- **v3 referans** (`D:\dev\restoran-pos-v3\`) — StoreBridge USB binding **kod kopyalama yasak** (CLAUDE.md), davranışsal referans yalnız CP857 encoding ve ESC/POS init/cut komut domain bilgisi (zaten PR-4a'da v5'e temiz yazıldı).

---

#### F) Implementer brief özet (parent agent için)

1. **Branch:** `feat/print-agent-phase3-pr5b` (worktree'den ayrılır; main'e direkt commit yasak).
2. **Dosya whitelist:** `apps/print-agent/package.json` (`usb` dependency + `pkg.assets` native binary entry), `apps/print-agent/src/printer/config.ts` (discriminated union migrate), `apps/print-agent/src/printer/usb-transport.ts` (yeni), `apps/print-agent/src/printer/usb-transport.test.ts` (yeni, vitest mock `usb`), `apps/print-agent/src/index.ts` (pollOnce dispatch switch), `apps/print-agent/installer/print-agent.config.json.template` (USB comment section), `apps/print-agent/installer/README.md` (Türkçe USB yapılandırma alt-başlığı).
3. **Karar matrisi (Soru #1–#4):** `node-usb` (npm `usb`), `vendorId+productId` zorunlu + `serialNumber` opsiyonel, bulk-out endpoint **auto-discovery**, hibrit test (vitest mock + lokal skipIf integration).
4. **DoD §D'deki 12 madde** — her birine ait commit message veya PR checklist satırı; real printer smoke kullanıcı eşliğinde manuel doğrulama (CI bypass).
5. **Test stratejisi:** Yeni `usb-transport.test.ts` 6-8 case mock (happy path / device not found / endpoint not found / timeout / serialNumber disambiguator / cleanup finally / interface claim fail / byte stream content). Integration real-cihaz lokal skipIf. `pollOnce` dispatch testi mevcut TCP integration test paterni izler.
6. **Türkçe README zorunlu** (CLAUDE.md kullanıcıya görünen Türkçe kuralı); Aygıt Yöneticisi'nden vid+pid çıkarma adım adım + config örnek + smoke log mesajı.
7. **Tool kilidi koruma:** Library alternatifi (`escpos-usb-adapter` / WinUSB / `usb-detection`) yasak; ekleme talebi ADR amendment gerektirir. `node-thermal-printer` USB binding tartışılırsa: zaten v3 StoreBridge bağımlılığıydı, v5'te kod yasak (CLAUDE.md).

---

#### G) Risk + uyarılar

- **Real printer smoke gereksinimi:** CI mock unit test'i USB bulk transfer'ın gerçek davranışını tam yansıtmaz; libusb endpoint claim / kernel driver conflict Windows-spesifik edge case'ler ancak lokal yazıcıda görülür. PR merge için kullanıcı eşliğinde fiziksel doğrulama **zorunlu** — DoD §D'de explicit.
- **`usb` paketi native binary boyutu:** prebuilt `node.napi.node` ~2 MB; MSI'a eklenince toplam < 65 MB hedefi tutar ama Phase 4+ ek native paket (örn. encryption) gelirse bütçe daralır. PR-5b'de tek native dependency; sınır kontrolü ileride.
- **USB descriptor parse fail (ucuz Çin yazıcılar):** Bazı klon yazıcılar USB descriptor'larında bozuk string döndürür → `device.getStringDescriptor` patlayabilir. Hata yakalanır + Türkçe anlamlı mesaj ile log'lanır; servis crash yasak (Agent loop devam eder, next poll job FAIL döndürür).
- **Windows USB kernel driver conflict:** Generic USB printer driver kuruluysa libusb `LIBUSB_ERROR_ACCESS` döner. Çözüm: README'de "Zadig ile libusb-win32 driver kurma" alt-bölümü; **veya** WinUSB driver tercihi. PR-5b README'de bu opsiyon dokümante; otomatik kurulum MSI scope dışı (kullanıcı eli gerek).
- **Çoklu test cihaz farkı:** Soru #2 cevabı (`serialNumber` opsiyonel) lab'da test edildi mi? Şu an kullanıcının 1 USB yazıcısı var → `serialNumber` filtreleme **kod yolunda var ama runtime'da test edilmedi**. Mock unit test bu path'i kapsar; production'da bug çıkarsa ADR amendment + bug fix.

---

#### H) DoD §D Sonuç — Real-printer smoke (Session 70, 2026-06-27)

Kullanıcı eşliğinde gerçek USB ESC/POS yazıcıda smoke tamamlandı → **PASS**. Phase 3 9/9 closure mührü atıldı (`docs/project-charter.md` §Phase 3 `8/9` → `9/9 ✅`).

- **Donanım:** STM32-tabanlı POS-80 termal yazıcı, `vid=0x0483 pid=0x5743` (USB ID `0483:5743`).
- **Transport ✅:** `sendToUsbPrinter` 439 byte bulk-out transfer → kağıt çıktı, otomatik kesim (GS V 1) çalıştı. Settle pattern + cleanup gerçek libusb'de doğrulandı.
- **Driver engeli (§G tahmini doğrulandı, mesaj farklı):** Windows generic printer driver (`POS 80 Printer`) yüklüyken `device.open()` → **`LIBUSB_ERROR_NOT_SUPPORTED`** (§G `LIBUSB_ERROR_ACCESS` tahmin etmişti; aynı kök neden — kernel driver libusb erişimini bloklar). **Çözüm: Zadig 2.9 → WinUSB driver** (Options → List All Devices → "USB Yazdırma Desteği" `0483:5743` → Replace Driver). WinUSB sonrası `open()` OK. Pilot deploy PC'de kalıcı (yazıcı yalnız Print Agent için).
- **Codepage donanım-doğrulaması (ÖNEMLİ):** Smoke ilk denemede Türkçe `Ş Ğ İ` bozuk çıktı (`× Ž Ś`). Kök neden: smoke runner `ESC t 18` gönderiyordu — **Epson ESC/POS standardında 18 = CP852 (Latin-2), CP857 değil.** Codepage tarama (n=12..18, aynı CP857 byte'ları) ile yazıcının tam Epson standart tablosu kullandığı doğrulandı: **`ESC t 13` = CP857 ✅** (Ş Ğ İ Ö Ç Ü tam), 16=WPC1252, 18=CP852 elendi. **Üretim kodu (`packages/shared-domain/src/printer/esc-pos.ts` `CODEPAGE_CP857 = ESC t 13`) zaten doğru** — bu bug yalnız lokal smoke runner'daydı, üretime hiç sızmadı. `apps/api/.../templates/kitchen-receipt.ts` hattı (RESET → CODEPAGE_CP857 → içerik → CUT_FULL) smoke ile birebir aynı → gerçek mutfak fişi bu yazıcıda doğru Türkçe basacak.
- **Operasyonel öğreti:** Yeni bir POS-80 yazıcı pilotunda iki ön-koşul: (1) Zadig WinUSB driver, (2) codepage'in `ESC t 13` (CP857) olduğu firmware doğrulaması. Farklı firmware'de codepage numarası kayabilir → tarama yöntemi (`scripts/codepage-scan-smoke.ts`, gitignored lokal helper) reuse edilebilir.

<!-- ADR-004 §Phase 3 PR-5b scope kilidi (Session 69, 2026-05-14) — architect sub-agent; USB transport (node-usb library) + config discriminated union (TcpSchema|UsbSchema) + pollOnce dispatch + vitest mock unit + lokal real printer smoke kullanıcı eşliği; 4 karar (node-usb / vid+pid zorunlu serialNumber opsiyonel / bulk-out auto-discovery / hibrit test mock+skipIf); pkg.assets native binary entry MSI build korunur; tool kilidi §5 USB library node-usb seçimi kilitlendi; v5.1+ backlog: multi-printer routing / hot-plug detection / ESC/POS status query / WinUSB alternatif; Phase 3 9/9 closure mührü bu PR ile atılır -->

---

### §Amendment 3 — Print Job Retry Requeue + Stuck Reclaim (reliability defect fix, Session 70, 2026-06-27)

- **Durum**: Accepted
- **Tarih**: 2026-06-27

#### A3.1 — Önbilgi (reliability DEFECT, yeni özellik değil — scope-lock gerekçesi)

Session 70 kalite denetiminde 🔴 bulgu: cloud `print_jobs` kuyruğunda **iki sessiz mutfak-fişi kaybı vektörü** var. Bunlar `attempts` (§Amendment 1) tasarlanırken `retry→queued` geçişi "Phase 4+ cron"a ertelenmişti (`print-jobs.ts:38,127-128` yorumları). PR-5b USB transport prod'a çıktığı için (Session 66-68 MSI canlı) bu erteleme artık **production reliability defect**'i:

- **Vektör A — retry çıkışsız:** `printing+failed` → `status='retry'` (attempts<3) yazılır ama claim sorgusu (`print-jobs.ts:179`) YALNIZ `status='queued'` çeker; `retry→queued` cron YOK → yazıcı bir kez offline olunca (kağıt bitti/kapandı) fiş `retry`'de sonsuza kalır, asla basılmaz.
- **Vektör B — printing stuck:** agent claim (`status='printing'`) sonrası result POST'a ulaşamadan ölürse (process kill / restart) job kalıcı `printing`de kalır; reclaim mekanizması yok → fiş kaybı.

Kapsam-kilidi: bu Phase-4-ertelenmiş işi öne çekmek **CLAUDE.md §6 "ADR ile gerekçelendir"** yoluyla meşru — "güzel olur" değil, prod'da fiş kaybeden defect. Multi-agent / LISTEN-NOTIFY / manuel iptal UI hâlâ Phase 4+.

#### A3.2 — Karar: lazy reclaim/requeue (cron'suz), claim sorgusu içinde

Çok-ajanlı tasarım workflow'u (harita → 2 mimar paralel + hakem → 3 adversarial lens) sonucu. **Ayrı cron REDDEDİLDİ** (gerekçe: `index.ts:88` cron `NODE_ENV='test'`te koşmaz → integration-test kapsamı sıfır; ayrı writer + lock-id + dosya). retry-requeue ve stuck-reclaim mevcut `GET /jobs/next` atomik claim sorgusunun inner SELECT'ine gömülür (FOR UPDATE SKIP LOCKED ile tek atomik UPDATE, race-free):

```sql
SELECT id FROM print_jobs
 WHERE tenant_id = $1 AND (
   status = 'queued'
   OR (status = 'retry'    AND retry_at IS NOT NULL AND retry_at <= now())
   OR (status = 'printing' AND updated_at < now() - make_interval(secs => $stale))
 )
 ORDER BY (status = 'printing'), created_at   -- printing-reclaim EN SONA (anti-starvation)
 FOR UPDATE SKIP LOCKED LIMIT 1
```
Dış UPDATE **uniform `SET status='printing'`** — CASE yok, `attempts`'a DOKUNMAZ (tüm karmaşa buradan kalkıyor, aşağı). `printing→printing` reclaim'inde `updated_at` trigger (`print_jobs_set_updated_at`) ile tazelenir → 90s penceresi yeniden kurulur, ayrı `claimed_at` kolonu gerekmez.

**Backoff:** result handler `printing→retry` transition'ında `retry_at = now() + make_interval(secs => 10*2^(nextAttempts-1))` (JS'te 10s/20s hesaplanır; attempts ceiling=3 olduğu için yalnız 1.→10s, 2.→20s). `retry AND retry_at IS NOT NULL` defansif guard: elle/eski NULL-retry satır sonsuz claim edilmez. success/cancelled → `retry_at=NULL`.

**Reclaim eşiği:** `PRINT_AGENT_RECLAIM_STALE_SECONDS` env, default **90s**. Gerekçe: agent transport timeout (config `timeoutMs` ≤60s) + long-poll 25s'den büyük → sağlıklı in-flight job yanlış reclaim edilmez. (B'nin 5dk'sı reddedildi: rush'ta 5dk sessiz fiş kabul edilemez.)

#### A3.3 — Adversarial review'ın tasarımı nasıl SADELEŞTİRDİĞİ (3 lens, hepsi "sound-with-fixes")

İlk sentezlenmiş tasarım reclaim'de `attempts+1` + ceiling reuse + idempotency index içeriyordu. 3 doğrulama lens'i (concurrency / idempotency / backward-compat) bunlarda gerçek bug buldu → tasarım **çıkararak** sadeleştirildi:

- **`attempts` interleaving (R3/ISSUE-2):** reclaim-bump + result-handler read-then-write bump interleave → ceiling delinir / double-count. **Çözüm: reclaim attempts'a HİÇ dokunmaz.** Tek attempts writer result handler kalır (`WHERE status='printing'` guard'ı serialize eder). Interleaving tamamen yok olur.
- **attempts=3 stuck sonsuza kalır, sinyal yok (ISSUE-1):** ceiling'li reclaim self-defeating. **Çözüm: reclaim'de ceiling YOK** — stuck job her zaman reclaim-eligible ama `ORDER BY` ile EN SONA sıralı. Pathological "printer bozuk" job döngüde kalır ama bu GÖRÜNÜR sinyaldir (yazıcı tekrar tekrar deniyor), terminal-cancel'ın aksine sessiz kayıp değil.
- **Starvation (R4):** stuck-printing eski created_at ile taze fişlerin önüne geçer. **Çözüm: `ORDER BY (status='printing'), created_at`** → reclaim daima taze queued/retry'den SONRA.
- **False-positive double-print (R2/I4):** **1-agent deployment'ta pratikte imkansız** — agent yazdırırken (sendToUsbPrinter'da bloklu) poll etmiyor, kendi job'unu reclaim edemez; reclaim yalnız agent GERÇEKTEN öldüğünde (restart sonrası yeni instance) tetiklenir. ADR-004 §3 1:1 agent-printer; multi-agent lease semantiği out-of-scope.

#### A3.4 — Düşürülen (C) idempotent enqueue → v5.1 (adversarial gerekçe)

İlk tasarım `print_jobs.order_id` + `(tenant_id,order_id)` partial-unique + ON CONFLICT DO NOTHING içeriyordu. **3 lens de bunu çıkarmayı doğruladı:**
- `enqueueKitchenJob` her çağrıda tüm `status='sent'` item'ları reselect eder; order_id-only anahtar **aynı order'a meşru ikinci mutfak turunu** (item ekle + yeniden gönder, v3 davranışı) ilk job aktifken SESSİZCE düşürür → tam da önlemek istediğimiz silent-loss'u YENİDEN üretir.
- Bugün re-send route YOK, tek call-site (`orders.ts:504,865` order-create, tek atış) → guard'a ihtiyaç bile yok; index kalıcı yanlış-semantikli kontrat ekler.
- **Karar:** idempotent enqueue v5.1'e ertelenir; re-send/add-items route geldiğinde **per-send-round / item-set anahtarı** ile (çıplak order_id ile DEĞİL) çözülür. `enqueue-kitchen-job.ts:7-10` yorumundaki "v5.1 backlog" notu korunur.

#### A3.5 — Implementasyon + geriye uyum

- **Migration 039** (`039_print_jobs_retry_at.sql`): `ALTER TABLE print_jobs ADD COLUMN retry_at TIMESTAMPTZ;` (nullable, default'suz → instant, table-rewrite yok) + COMMENT. order_id/index YOK. `pnpm codegen` → `PrintJobs.retry_at: Timestamp|null`.
- **`apps/api/src/routes/print-jobs.ts`**: claim inner SELECT (A3.2) + result UPDATE'e `retry_at` CASE + `RECLAIM_STALE_SECONDS` const (env override). `PrintJobRow`/`rowToJobDto`/DTO **DEĞİŞMEZ** (retry_at SELECT'lenmiyor, agent kullanmıyor → `JobsNextResponseSchema` stabil).
- **Geriye uyum:** %100 cloud-side. Agent kontratları (`GET /jobs/next`, `POST result`) bit-aynı; transport/config/discriminated-union dokunulmaz. 11 mevcut print_jobs test additive kolon (NULL) + claim superset ile kırılmaz. Yeni testler: retry_at<=now claim / retry_at>now skip / stuck reclaim (INSERT'le updated_at=now()-200s — trigger BEFORE UPDATE, INSERT'i etkilemez) / queued-claim attempts değişmez / anti-starvation sıralama.
- **i18n:** agent UI yok, kullanıcı-string yok. **no-any:** açık union'lar.

<!-- ADR-004 §Amendment 3 (Session 70, 2026-06-27) — ana context (workflow design + adversarial verify); reliability defect: retry requeue + printing stuck reclaim cloud-side lazy (cron'suz, /jobs/next claim sorgusu içinde tek atomik UPDATE); Migration 039 retry_at TIMESTAMPTZ tek kolon; reclaim attempts'a DOKUNMAZ + ceiling YOK + ORDER BY (status='printing') anti-starvation; backoff 10s/20s retry_at; RECLAIM_STALE_SECONDS env=90; (C) idempotent enqueue order_id index DÜŞÜRÜLDÜ → v5.1 per-round key (adversarial: order_id-only meşru 2. turu sessiz düşürür); DTO/agent kontratı değişmez; 1-agent false-positive double-print pratikte imkansız; scope-lock CLAUDE.md §6 ADR-gerekçeli defect fix -->

---

## ADR-004 Amendment 3 — Fiş-Türü Bazlı CP857 Codepage Seçici (ESC t index; mutfak 29 / kasa 61)

- **Durum**: Accepted (2026-07-06, Session 84)
- **Güncelleme (2026-07-08, S87 → ADR-004 Amendment 4):** Aşağıdaki tarihsel `Doğrulanmamış:` (kasa ESC t 61 / codepage 61) ifadeleri artık **GEÇERSİZ** — S87'de spooler RAW smoke ile POS-80'de `renderBillReceipt` PAGE61 byte'ları Türkçe'yi (ç/ğ/ş/ı/ö/ü) kusursuz bastı → codepage 61 **ampirik DOĞRULANDI** (Amd4 Çözülen soru #2). Metindeki `Doğrulanmamış` etiketleri yazıldığı günün (S84) durumunu yansıtır; tarihsel kayıt olarak korunur.
- **Tarih**: 2026-07-06 (Session 84)
- **İlişki**: ADR-004 (Print Agent Mimarisi) §7 amendment'ı. `esc-pos.ts:16-23` yorumu bu ihtiyacı ("farklı yazıcı modeli farklı indeks isteyebilir → v5.1'de per-yazıcı config'e taşınabilir") zaten ERTELEMİŞTİ. Pilot go-live için ikinci fiziksel yazıcı (kasa POS-80) zorunlu olunca erteleme geri alınıp pilota çekiliyor — **ADR-032 ile birebir aynı emsal** (ertelenmiş bir yazıcı yeteneğini kullanıcı ZORUNLU ilan edince kısa bir ADR ile öne çekmek; CLAUDE.md core directive 6 kapsam kilidi). Amendment olarak numaralandı (yeni ADR değil) çünkü yeni runtime kontratı getirmiyor: mevcut `payload.kind` discriminator'ına tek byte'lık bir seçim ekliyor ve ADR-004'ün kendi ertelediği notu kapatıyor.

### Bağlam

Pilotta ADR-004 tek-tenant/tek-model varsayımıyla **tek global sabit** kullanıyor: `ESC_POS.CODEPAGE_CP857 = Uint8Array([0x1b,0x74,0x1d])` (ESC t 29), `esc-pos.ts:24`. Bu sabit iki template tarafından koşulsuz stream'e basılıyor — `renderKitchenReceipt` (`kitchen-receipt.ts:88`) ve `renderBillReceipt` (`bill-receipt.ts:96`) — her ikisi de `RESET` (ESC @) sonrası prepend ediyor. RESET codepage'i bilinen bir değere döndürmüyor (`codepage-scan.ps1:53` ampirik kanıtı), bu yüzden codepage her job'da yeniden seçiliyor.

Pilota ikinci fiziksel yazıcı girdi ve **iki model iki farklı CP857 indeksi istiyor**:
- **MUTFAK — JP80H-UE** (Ethernet 192.168.1.120): CP857 = **ESC t 29** (0x1d). Ampirik doğrulandı (S83, `codepage-scan.ps1`), CANLI çalışıyor.
- **KASA — POS-80 / PrinterPOS-802BC2** (USB-only): CP857 = **codepage 61** (0x3d). Self-test kanıtı (yazıcının default code page'i zaten Page61). `Doğrulanmamış:` fiziksel POS-80'de ESC t 61 basımı henüz teyit edilmedi — kasa yazıcısı ŞU AN canlı Adisyo tarafından kullanılıyor; Zadig/WinUSB ve ampirik `codepage-scan.ps1` CUTOVER'a kadar YAPILAMAZ. Bu amendment YALNIZ kod/tasarım işi; 0x3d cutover-sonrası scan ile teyit edilecek (aynı süreç mutfak 13→29 varsayımını düzeltmişti).

Tek global sabit iki modeli aynı anda karşılayamaz: mutfak 29 doğru basarken, kasa (Page61) yazıcısına 29 gönderildiğinde Türkçe karakterler yanlış tabloda basılır (ğ/ş/ı bozulur).

**S84 bağlamı (Adisyo paralel kullanım):** Restoran cutover'a kadar Adisyo'yu paralel kullanıyor; kasa yazıcısı Adisyo'nun elinde. Dolayısıyla bu oturum **salt kod/tasarım** — fiziksel doğrulama cutover'da.

**KRİTİK MİMARİ DÜZELTME (izleme bulgusu; brief'in premise'ini reddeder):** Codepage byte'ı **API render-anında** stream'e baked ediliyor; **print-agent codepage'i asla görmez**. Agent yalnız `@restoran-pos/shared-types`'a bağımlı (`print-agent/package.json`), `@restoran-pos/shared-domain`'i (ESC/POS builder + encoder) import ETMEZ; `bytesBase64`'ü decode edip transport'a HAM yazar (`index.ts:332,346-350`) — render/inject yeteneği YOK. Bu nedenle **codepage alanı `AgentConfigSchema`'ya konamaz** (agent'ın üzerinde işlem yapacağı byte yok; ESC t byte'ını opaque stream içinde patch'lemek kırılgan ve ADR-004 "agent dumb byte-writer" ilkesini bozar). Doğru seam, byte'ın üretildiği ve `payload.kind`'ın (`kitchen`/`bill`) zaten bilindiği **API render/enqueue katmanı**.

### Karar

**Codepage seçimi API render-anında, `payload.kind`'a keyed yapılır.** Agent config ve `print_jobs` payload şeması DEĞİŞMEZ.

**1. `shared-domain` — tek YENİ sabit (`esc-pos.ts`):**
Mevcut `CODEPAGE_CP857 = Uint8Array([0x1b,0x74,0x1d])` sabiti **AYNEN KALIR** (JP80H/29 = geriye-dönük default; `esc-pos.test.ts:13-15` hiç dokunulmadan yeşil). Yanına tek yeni kardeş sabit eklenir (magic `0x3d` yasak; kapsam-kilidi → abstraction/factory/index-N builder YOK):

```ts
CODEPAGE_CP857: new Uint8Array([0x1b, 0x74, 0x1d]),   // ESC t 29 — JP80H-UE (mutfak). Default.
// ESC t 61 — POS-80 / Page61 (kasa) CP857 indeksi. Doğrulanmamış (cutover-scan bekliyor).
CODEPAGE_CP857_PAGE61: new Uint8Array([0x1b, 0x74, 0x3d]),
```

*Not (C3#2 çözümü):* İkinci bir `CODEPAGE_CP857_JP80H` adı EKLENMEZ — aynı byte'a iki isim (`CODEPAGE_CP857` + `_JP80H`) sürüklenme/okunabilirlik kokusudur. Var olan `CODEPAGE_CP857` zaten JP80H(29) değeridir; JP80H açıklaması yalnızca yorumda yer alır, ayrı export olarak değil. **Encoder DEĞİŞMEZ** — `encode-cp857.ts` standart CP857 kod noktaları (Ğ=0xA6, ğ=0xA7) her iki indeks tablosunda da aynı; yalnız ESC t seçici byte'ı (triplet'in 3. byte'ı) değişir.

**2. Render imzası — YALNIZ `renderBillReceipt` parametrelenir (default 29):**

```ts
renderBillReceipt(params, codepage = ESC_POS.CODEPAGE_CP857)
```

Template içinde `parts.push(ESC_POS.CODEPAGE_CP857)` → `parts.push(codepage)`. Default = mevcut `CODEPAGE_CP857` (29) → param verilmeyen çağrı BYTE-IDENTICAL kalır.
*Not (C1#1 / C3#1 çözümü):* `renderKitchenReceipt` DOKUNULMAZ — mutfak yolu kaynak-seviyesinde de birebir aynı kalır; hiçbir çağıran ona codepage geçmediği için oraya param eklemek ölü/test edilmemiş yüzey olurdu (directive 7 cerrahi). Simetri istenirse v5.1'de.

**3. Enqueue seçim noktası — `payload.kind` = fiziksel yazıcı:**
- `enqueueKitchenJob` (`enqueue-kitchen-job.ts:96`, `payload.kind='kitchen'`): DOKUNULMAZ → default 29 (mutfak).
- `enqueueBillJob` (`enqueue-bill-job.ts:71`, `payload.kind='bill'`): `renderBillReceipt({...}, ESC_POS.CODEPAGE_CP857_PAGE61)` → 61 (kasa). ADR-032 ile `kind='bill'` job'ları zaten kasa agent'ına (`jobKinds:["bill"]`) yönlendiriliyor → `kind → fiziksel yazıcı → codepage` eşlemesi pilotta 1:1 tutarlı.

**4. `print-agent` — DEĞİŞMEZ** (config, index.ts, transport). `AgentConfigSchema`'ya codepage EKLENMEZ.
**5. `shared-types` payload şeması — DEĞİŞMEZ** (byte opaque kalır, `kind` zaten var; dist rebuild GEREKMEZ).
**6. MSI/nssm — DEĞİŞMEZ.** Bu salt kaynak değişikliğidir (shared-domain dist'siz + apps/api server-side render); print-agent binary/config/env dokunulmadığından yeniden MSI deploy TETİKLENMEZ, çalışan mutfak agent'ının env'i bozulmaz.

### Alternatifler

- **(Brief'in önerisi) Agent config'e `codepage` alanı → agent ESC t byte'ını stream'de patch'ler.** **REDDEDİLDİ:** (a) agent shared-domain'i import etmez, render/ESC-POS bilgisi yok; (b) opaque byte stream içinde ESC t triplet aramak/mutasyona uğratmak kırılgan (encoder payload'ında 0x1b 0x74 dizisi tesadüfen görünebilir); (c) ADR-004 "agent = dumb byte-writer" ilkesini bozar; (d) alan `AgentConfigSchema`'ya konsa render zaten API'de olduğundan ÖLÜ olurdu. Codepage byte içeriğini etkiler, byte içeriği API'de üretilir → knob API'de olmalı.
- **Server-side `agents.printer_model`/codepage kolonu (migration).** REDDEDİLDİ (pilot): 1:1 + UI'siz modelde `kind` zaten fiziksel yazıcıyı belirtiyor; migration + register değişikliği net maliyet, sıfır fayda (ADR-032 Design A ile aynı gerekçe). v5.1 promosyon yolu açık.
- **Tek sabiti global 61'e değiştirmek.** REDDEDİLDİ: mutfağı (29) kırar, testler kırmızıya döner, mutfak CANLI GO-LIVE blocker'ını bozar.
- **`renderBillReceipt` içine 61'i param'sız gömmek.** REDDEDİLDİ: template'i tek modele bağlar, açık-default simetrisini kaybeder; opsiyonel-param-default doğru seam.
- **İkinci `CODEPAGE_CP857_JP80H` adı eklemek.** REDDEDİLDİ (C3#2): aynı byte'a iki live isim = sürüklenme riski; mevcut `CODEPAGE_CP857` zaten JP80H değeri.
- **Codepage abstraction / index-N factory / string-enum ('jp80h'|'page61') / yönetim UI.** REDDEDİLDİ (kapsam kilidi): iki model için önceden-inşa iki Uint8Array sabiti yeterli. Sabit-Uint8Array geçmek (ham index sayısı veya string enum değil) invalid-index/out-of-range kenar durumlarını YAPISAL olarak imkânsız kılar → runtime validation gerekmez. Genel `codepage(n)` builder + per-model server config + UI v5.1 (ADR-022).

### Kritik kenar durumlar

1. **Mutfak byte-identical (kaynak + byte seviyesi)** — `renderKitchenReceipt` hiç dokunulmadı, `CODEPAGE_CP857` sabiti değişmedi, encoder değişmedi. 3 test aynen yeşil (aşağıda).
2. **`kind → codepage` statik eşleme** pilotta 1:1 (kitchen→29, bill→61). İkinci mutfak / üçüncü model gelirse eşleme yetersiz kalır → o zaman v5.1 (per-agent/per-model server-authoritative config). Belgelenir.
3. **Kasa 61 `Doğrulanmamış:`** — kod 0x3d der; fiziksel teyit cutover'da `codepage-scan.ps1` POS-80'de koşunca. O ana kadar bill fişi kasa yazıcısında Türkçe için doğrulanmış değildir. Cutover runbook'una ampirik-teyit ayağı eklenir; sapma çıkarsa (61 değil başka indeks) `CODEPAGE_CP857_PAGE61` tek-satır güncellenir.
4. **₺/TL güvenliği** — her iki indeks de CP857 tablosu; standart-CP857 encoder byte'ları aynı map'lenmeli; POS-80 self-test-sonrası ampirik teyit (`Doğrulanmamış:` cutover'a kadar).
5. **Payload/agent değişmediği için** ADR-032 claim/routing, retry/reclaim, transport AYNEN çalışır; hiçbir başka tüketici `payload.kind`'ı byte değiştirmek için okumaz.

### Backward-compat garantisi (byte kanıtı)

Mevcut `CODEPAGE_CP857` (29) sabiti + `renderBillReceipt` default'u 29 + `renderKitchenReceipt` dokunulmadı → mutfak yolu BYTE-IDENTICAL. Koruyan/yeşil kalan testler:
- `esc-pos.test.ts:13-15` (`CODEPAGE_CP857 toEqual [0x1b,0x74,0x1d]`) — sabit değişmedi, geçer.
- `esc-pos.test.ts:83-85` (`concat(RESET,CODEPAGE_CP857) === [0x1b,0x40,0x1b,0x74,0x1d]`) — geçer.
- `kitchen-receipt.test.ts:42-48` (ilk 5 byte `[0x1b,0x40,0x1b,0x74,0x1d]`) — template dokunulmadı, geçer.
- **Değişen tek test:** `bill-receipt.test.ts:41-48` (şu an ilk-5-byte 29 bekliyor) → **61** beklemeye güncellenir (`[0x1b,0x40,0x1b,0x74,0x3d]`). Bu, kararın kasıtlı ve tek beklenen test değişikliğidir.
- **Eklenen test:** `esc-pos.test.ts` — `CODEPAGE_CP857_PAGE61 toEqual [0x1b,0x74,0x3d]` (yeni sabit byte assert'i).

### Definition of Done (implementer)

- [ ] `packages/shared-domain/src/printer/esc-pos.ts`: mevcut `CODEPAGE_CP857` (=29) DEĞİŞMEZ; yalnız `CODEPAGE_CP857_PAGE61` (=61) sabiti EKLENİR. Yorum: her iki indeks CP857, encoder ortak; 61 `Doğrulanmamış` cutover-scan. (İkinci `_JP80H` adı EKLENMEZ.)
- [ ] `apps/api/src/print/templates/bill-receipt.ts`: opsiyonel `codepage` param (default `ESC_POS.CODEPAGE_CP857`); `parts.push(codepage)` (:96). Header JSDoc (:13) + `:96` yakınındaki inline yorum `CODEPAGE_CP857_PAGE61 / ESC t 61 (POS-80, Doğrulanmamış cutover-scan)` diyecek şekilde güncellenir (stale-but-wrong comment düzeltmesi).
- [ ] `apps/api/src/print/templates/kitchen-receipt.ts`: **DOKUNULMAZ** (imza + `:10` yorumu + `:88` push aynen; hâlâ 29, doğru).
- [ ] `apps/api/src/print/enqueue-bill-job.ts:71`: `renderBillReceipt({...}, ESC_POS.CODEPAGE_CP857_PAGE61)`. `enqueue-kitchen-job.ts` DOKUNULMAZ (default 29).
- [ ] Typecheck: `apps/api` build/typecheck koş → `ESC_POS.CODEPAGE_CP857_PAGE61` mevcut `import { ESC_POS }` üzerinden çözülüyor (yeni sabit ESC_POS objesinin property'si; barrel/re-export değişikliği GEREKMEZ).
- [ ] `bill-receipt.test.ts:41-48`: ilk-5-byte beklentisi `[0x1b,0x40,0x1b,0x74,0x3d]` (61). Yeni test: `renderBillReceipt(params)` (param'sız) → hâlâ 29 basar (geriye-dönük default). `esc-pos.test.ts`: yeni assert `CODEPAGE_CP857_PAGE61 === [0x1b,0x74,0x3d]`; `CODEPAGE_CP857` assert'i DOKUNULMAZ.
- [ ] `apps/print-agent/**` DEĞİŞMEZ (config/index/transport) — DoD'de explicit "agent + payload şeması + AgentConfigSchema dokunulmadı".
- [ ] `apps/print-agent/installer/codepage-scan.ps1` rehber metni (:13 ve :78): cutover operatörüne hangi sabiti hangi yazıcı için düzenleyeceğini söyle — mutfak → `CODEPAGE_CP857` / kasa → `CODEPAGE_CP857_PAGE61`. Yalnız yorum/rehber metni; mantık değişmez.
- [ ] `shared-types` dist rebuild GEREKMEZ (payload şeması değişmedi); `shared-domain` source-consumed → apps/api canlı tüketir. MSI/nssm redeploy TETİKLENMEZ.
- [ ] **Cutover-sonrası (ayrı ayak, kod dışı, runbook):** POS-80'de `codepage-scan.ps1` koş → 61 (0x3d) ampirik teyit; teyitle `esc-pos.ts` yorumundaki `Doğrulanmamış` kaldır. Sapma çıkarsa `CODEPAGE_CP857_PAGE61` tek satır güncellenir.
- [ ] i18n/UI YOK (yazıcı byte'ı) → hci gate uygulanmaz. security-reviewer: byte/codepage değişikliği PII/auth dokunmaz → gerekmez. db-migration-guard: migration YOK → tetiklenmez.
- [ ] ADR-022 (v5.1) not: genel `codepage(index)` builder + per-model server config + yönetim UI hâlâ v5.1.

### Sonuçlar

- **(+)** Migration/şema/prod-DDL/payload/agent/MSI/nssm değişikliği YOK → go-live öncesi en düşük risk. Mutfak byte-identical hem kaynak hem byte seviyesinde (`renderKitchenReceipt` + `CODEPAGE_CP857` dokunulmadı; 3 test aynen yeşil). Seam mimari olarak doğru yerde (byte'ın üretildiği API render katmanı, `kind` zaten biliniyor). Tek yeni adlandırılmış sabit (magic byte yok, aynı byte'a iki isim yok). Önceden-inşa Uint8Array sabiti geçmek invalid-index kenar durumlarını yapısal olarak eler. ADR-032 routing'iyle 1:1 tutarlı. Cerrahi diff: bir template + bir enqueue site + bir yeni sabit + bir değişen test.
- **(−)** `kind → codepage` statik eşleme yalnız 2-model pilotu için geçerli — üçüncü model/ikinci mutfak v5.1 gerektirir. Kasa 61 fiziksel olarak `Doğrulanmamış` (cutover-scan bekliyor) → 0x3d yanlışsa tek-satır düzeltme. Codepage bilgisi API'de (fiziksel yazıcı kimliğini bilen agent'ta değil) → server-authoritative değil, ama pilotta `kind` yeterli discriminator.

<!-- ADR-004 Amd3 Accepted (2026-07-06, S84) — FİŞ-TÜRÜ BAZLI CP857 CODEPAGE SEÇİCİ. 2. yazıcı modeli: kasa POS-80 CP857=ESC t 61(0x3d, Doğrulanmamış/cutover-scan) vs mutfak JP80H=29(0x1d, canlı). esc-pos.ts:24 tek global sabit iki modeli karşılayamaz; esc-pos.ts:21 zaten v5.1'e ertelemişti→kullanıcı ZORUNLU ilan etti→pilota çekildi (ADR-032 emsali, directive 6). KRİTİK DÜZELTME: brief "agent config'e codepage" ÖLÜ — agent shared-domain import etmez, opaque byte forward eder (index.ts:332,346); codepage API RENDER-anında baked (bill-receipt.ts:96), payload.kind zaten biliniyor→seam API'de. KARAR: esc-pos.ts mevcut CODEPAGE_CP857(29) AYNEN + tek yeni sabit CODEPAGE_CP857_PAGE61(61) [ikinci _JP80H adı YOK]; YALNIZ renderBillReceipt opsiyonel codepage param default CODEPAGE_CP857; renderKitchenReceipt DOKUNULMAZ (kaynak+byte identical); enqueue-bill-job.ts:71 PAGE61 geçer, enqueue-kitchen DOKUNULMAZ. Encoder DEĞİŞMEZ (Ğ=0xA6 ğ=0xA7 iki tabloda ortak; yalnız ESC t seçici 3.byte). Agent+payload+migration+MSI+nssm DEĞİŞMEZ. Byte-identical mutfak: esc-pos.test.ts:13-15/83-85 + kitchen-receipt.test.ts:42-48 yeşil; DEĞİŞEN TEK test bill-receipt.test.ts:41-48→[0x1b,0x40,0x1b,0x74,0x3d]; EKLENEN test esc-pos PAGE61 byte assert + bill default-param 29. bill-receipt.ts:13 header + codepage-scan.ps1:13/78 rehber metni güncellenir. Cutover-sonrası codepage-scan.ps1 POS-80'de 61 ampirik teyit. REDDEDİLEN: agent-config codepage(ölü/kırılgan), server-side migration(v5.1), tek-sabit-61(mutfak kırar), param'sız-gömme(model-coupling), ikinci _JP80H adı(iki isim tek byte), abstraction/string-enum/UI(kapsam). Bağlı: ADR-004 §7 · ADR-032 · ADR-022 v5.1 -->

---

## ADR-004 Amendment 4 — Windows Spooler RAW Pass-Through Transport (Zadig'siz kasa/USB baskı; Adisyo cutover koruması)

- **Durum**: **Accepted** (İlhan onayı 2026-07-08, Session 87 — implementasyon bilinçli olarak sonraki oturuma ertelendi)
- **Tarih**: 2026-07-08 (Session 87)
- **İlişki**: ADR-004 (Print Agent Mimarisi) **§5 amendment'ı** — mevcut transport ailesine (TCP 9100 + USB libusb) **üçüncü transport** (`type: 'spooler'`) ekler. Amendment olarak numaralandı (yeni ADR değil): bu kodbanının kendi belirlediği numaralandırma kriterine göre. **ADR-032** yeni-ADR-numarası aldı çünkü **yeni bir server/cross-service runtime kontratı** getiriyordu (`GET /jobs/next?kind=` claim query param + claim SQL predikatı). Bu değişiklik ise server/API/`print_jobs` payload/enqueue kontratına **HİÇ dokunmaz** — tamamen agent-içidir (bir config-union dalı + bir transport modülü + bir dispatch dalı + bir yardımcı exe). Bu, **ADR-004 Amendment 3'ün amendment kriteriyle birebir aynıdır** ("yeni runtime kontratı getirmiyor"). Ayrıca spooler transport **ADR-022 v5.1+ backlog'unda (M1–M6) YOKTUR** → oradan "öne çekme" gerekçesine ihtiyaç duyulmaz; bu, ADR-004 §5'in kendi sahiplendiği transport listesinin doğal genişlemesidir.
- **Bağlı ADR'lar**: ADR-004 §5 (transport ailesi), ADR-004 Amendment 3 (kasa CP857/ESC t 61 render — spooler bu byte'ları TAŞIYAN katman, üretmez), ADR-032 (jobKinds routing — DEĞİŞMEDEN çalışır), ADR-022 (v5.1+ backlog — spooler orada değil; vendor-in-repo binary + pkg native-addon öğretileri referans).

### Bağlam

Pilot cutover planı (ADR-004 Amendment 3 + Session 84) kasa yazıcısı için şu yolu öngörüyordu: POS-80 (USB) yazıcısını **Zadig ile WinUSB** sürücüsüne çevir → agent'ın `usb` (libusb) transport'uyla bas. Bu yol iki kanıtlanmış soruna yol açıyor:

1. **`Kullanıcı gözlemi:` Zadig, Adisyo'nun kullandığı Windows print sürücüsünü söküyor.** Kasa yazıcısı Windows'ta **`KASA-2026` adlı print queue** olarak kurulu ve halen **canlı ticari POS (Adisyo)** ona spooler/sürücü üzerinden basıyor. Zadig sürücüyü WinUSB'e çevirince Adisyo o yazıcıya **basamaz** hâle geliyor. Session 84'te bu **canlı kazaya** yol açtı ve geri alındı (`feedback_destructive_op_live_hardware_warn_hard`). Dahası, 2–4 haftalık **rollback penceresi** boyunca Adisyo yedek olarak kullanılamaz olur — bu, ADR öncelik #2 (veri bütünlüğü) ve #3 (yoğun saatte iş akışı) ile çelişir.
2. **`Kodda tespit:` libusb USB transport'u gerçek donanımda hiç doğrulanmadı** (ADR-022: "PR-5b USB lokal donanım eşliğine ertelendi"). Kitchen yazıcısı zaten Ethernet/TCP 9100 ile canlı; USB transport pilotta yalnız kasa için düşünülmüştü ama fiziksel teyit hiç yapılmadı.

**Bu oturumun ampirik kanıtı (veri — yeniden keşfedilmez):** `renderBillReceipt`'in ürettiği **TAM byte akışı** (ESC t 61 / CP857, ADR-004 Amendment 3), Windows spooler'a **RAW datatype** ile gönderilince POS-80'de **kusursuz bastı** — DİLAN PİDE (İ), ADİSYON, Fiş No (ş), Kıymalı/Çoban (ı/Ç), Teşekkür ederiz (ş/ü), düzen + kâğıt kesme hepsi doğru. **Zadig gerekmedi, sürücü değişmedi, Adisyo etkilenmedi** (round-trip sonrası Adisyo hâlâ basıyor, doğrulandı). Kanıtlanan Win32 çağrı zinciri: `winspool.drv` → `OpenPrinter(name)` → `StartDocPrinter(level=1, DOCINFO{ pDatatype = "RAW" })` → `StartPagePrinter` → `WritePrinter(bytes)` → `EndPagePrinter/EndDocPrinter/ClosePrinter`. Config girdisi = **Windows queue adı** (VID/PID değil).

**İkincil kazanım:** Bu test aynı zamanda Amendment 3'ün `Doğrulanmamış:` etiketli **kasa ESC t 61 (0x3d)** varsayımını fiili olarak **doğruladı** (renderBillReceipt PAGE61 byte'larıyla Türkçe doğru bastı). Amendment 3'ün cutover-scan ayağı bu ADR ile örtüşür (bkz. Açık sorular).

**Sorun cümlesi:** Cutover'ın en kırılgan + en riskli adımı (Zadig sürücü değişimi) hem Adisyo'yu bozuyor hem de rollback güvenliğini yok ediyor. Spooler RAW transport bu adımı **komple eler**: aynı yazıcıya, aynı sürücü üzerinden, Adisyo'yu bozmadan basar.

### Karar

**Print Agent'a `spooler` adında üçüncü bir transport eklenir: byte akışını Windows print spooler'a `RAW` datatype ile yollar.** Byte üretimi (render / encode-cp857 / codepage — `shared-domain`) ve server/API/payload/enqueue kontratları **DEĞİŞMEZ**; yalnız yeni bir **çıkış yolu** eklenir. Agent'ın "dumb byte-writer" ilkesi (ADR-004) korunur — spooler transport da opaque `bytesBase64`'ü decode edip HAM yazar, içeriğe bakmaz.

**1. Config şeması (`apps/print-agent/src/printer/config.ts`) — üçüncü discriminated-union dalı:**
```ts
const SpoolerPrinterConfigSchema = z.object({
  type: z.literal('spooler'),
  /** Windows print queue adı (Denetim Masası > Yazıcılar), örn. 'KASA-2026'. VID/PID DEĞİL. */
  printerName: z.string().min(1),
  timeoutMs: z.number().int().min(100).max(60000).default(10000),
});
export const PrinterConfigSchema = z.discriminatedUnion('type', [
  TcpPrinterConfigSchema,
  UsbPrinterConfigSchema,
  SpoolerPrinterConfigSchema, // ← EKLENEN 3. dal
]);
```
- **Geriye dönük uyumlu:** discriminated union'a dal eklemek mevcut `tcp`/`usb` config dosyalarını BOZMAZ; onları parse eden hiçbir alan değişmez.
- `AgentConfigSchema.jobKinds` (ADR-032) **aynen çalışır** — printer transport'undan bağımsız ortogonal alan. Kasa örneği: `{ "printer": { "type": "spooler", "printerName": "KASA-2026" }, "jobKinds": ["bill"] }`.
- Env-compose yolu (`PRINT_AGENT_PRINTER_HOST/_PORT`, TCP-only) DEĞİŞMEZ; spooler yalnız config **dosyasıyla** tanımlanır (integer/isim ayrımı yok, string doğrudan). İstenirse `PRINT_AGENT_PRINTER_NAME` env eklenebilir (implementer takdiri, YAGNI).

**2. ⭐ KRİTİK TEKNİK KARAR — winspool'a RAW nasıl gönderilir: bundled runtime-bağımsız yardımcı exe (byte'lar stdin ile). [Seçenek (b)]**

Node'da yerleşik winspool yok. **Karar: küçük, runtime-bağımsız bir native yardımcı exe** paketlenir; agent bunu `child_process` ile spawn edip **byte'ları stdin'den** geçirir, printer queue adını `argv[1]` ile verir. Yardımcı yalnız `winspool.drv` (her Windows'ta var olan sistem DLL'i) ile linklenir: `OpenPrinter → StartDocPrinter(RAW) → StartPagePrinter → WritePrinter(stdin bytes) → EndPagePrinter/EndDocPrinter/ClosePrinter`. Bu oturumda kanıtlanan C# RawPrinter **davranış olarak** referanstır — **kod kopyalanmaz** (CLAUDE.md v3/kopya-yasağı ruhu; sıfırdan yazılır).

Neden (a) native npm modülü (ör. `@thiagoelg/printer` benzeri winspool wrapper) **REDDEDİLDİ:** agent `@yao-pkg/pkg` ile tek `.exe`'ye derleniyor ve `usb` addon'unu `pkg.assets`'e `node_modules/usb/**/*` olarak gömüyor — bu **yalnızca `usb` sağlam N-API prebuild'leri (node22-win-x64) sunduğu için** çalışıyor. İkinci bir native addon eklemek: prebuild'i node22-win-x64 için garanti değil (çoğu printer modülü NAN/eski, Node 22'de yüklenmez veya MSVC toolchain ister), pkg native-addon acısını **ikiye katlar** (`feedback_pkg_yao_migration` = pkg node18'de kaldı; `feedback_pkg_shared_types_cjs_export` = ERR_PACKAGE_PATH_NOT_EXPORTED). Yardımcı exe bu risk sınıfını **tamamen atlar** — Node tarafında sıfır yeni native addon.

Neden **stdin** (temp-file değil): disk'e fiş byte'ı yazmaz (temizlik + KVKK-hijyen; ADR öncelik #1), race/cleanup yok, atomik. Fiş byte'ları birkaç KB — stdin sığar.

Neden **runtime-bağımsız** (self-contained .NET DEĞİL): framework-bağımlı .NET exe restoran PC'sinde .NET kurulumu varsayar (kırılgan); self-contained .NET ~60–70MB (MSI'yı şişirir). Hedef: **birkaç KB, sıfır-runtime** native exe — C/C++ (MSVC/clang, yalnız `winspool.lib`) veya Rust (statik) tercih; C# **NativeAOT** kabul edilebilir (~birkaç MB, runtime kurulumu gerektirmez) ama daha büyük. Toolchain seçimi Açık soru #1.

**Binary tedarik + paketleme — vendor-in-repo (nssm.exe emsali):** Yardımcı exe **prebuilt olarak repo'ya `vendor/` altında commit edilir** (`feedback_vendor_in_repo_binary` — nssm.exe paterni: offline + deterministik CI, toolchain'i CI'ya sokmadan). Kaynağı + build script'i de repo'da (audit/tekrar-üretilebilirlik). MSI, yardımcıyı agent binary'sinin **yanına (sibling)** kurar; agent onu **exe-komşusu sabit yoldan** çözer (`PRINT_AGENT_SPOOLER_HELPER_PATH` env override → default: agent exe dizininde). Böylece **pkg'ın virtual FS'inden spawn sorunu** (pkg snapshot yolundan `CreateProcess` yapılamaz) hiç doğmaz — yardımcı gerçek diskte, MSI payload'ı olarak. `pkg.assets`'e yardımcıyı gömüp runtime'da `%TEMP%`'e çıkarma yolu (b1) yalnız MSI-dışı dev/`tsx` çalıştırması için fallback; birincil yol MSI-sibling.

**3. Windows-only guard.** Spooler transport yalnız Windows'ta anlamlı. Schema **platform-agnostik kalır** (config CI/Linux'ta parse + test edilebilir); guard **transport çağrısında** yapılır: `process.platform !== 'win32'` ise açıklayıcı `Error` fırlar (`SPOOLER_ERROR_UNSUPPORTED_PLATFORM`) — usb-transport'un tipli-hata paterniyle aynı. Fail-fast, ama boot'u schema-seviyesinde platforma bağlamaz. Agent zaten Windows hedefli (pkg `node22-win-x64`, MSI).

**4. Coexist — libusb USB transport KALIR (silinmez).** Spooler **yeni bir opsiyondur**, replace değil. Windows print queue'su olan yazıcılar için (KASA-2026 + Adisyo-paylaşımlı yazıcılar) **spooler önerilen/dokümante default**; libusb yolu, kasıtlı WinUSB'e çevrilmiş veya Windows sürücüsü olmayan cihazlar için opsiyon olarak durur. libusb transport'u SİLMEK CLAUDE.md "önceden var olan dead code sorulmadan silinmez" + cerrahi-değişiklik ilkesine aykırı olurdu; ayrıca gelecekteki WinUSB senaryosu için değerli. Pratik pilot sonucu: kasa → spooler (kanıtlı), mutfak → TCP (canlı), libusb → tutulur-ama-kullanılmaz.

**5. Hata/retry paritesi.** Yardımcı exe hatayı **non-zero exit code + stderr mesajı** ile bildirir; agent bunu tipli hataya map'ler (usb-transport'un `LIBUSB_ERROR_*` ve tcp-transport'un `ECONNREFUSED/ETIMEDOUT` paternine denk):
- `SPOOLER_ERROR_PRINTER_NOT_FOUND` — `OpenPrinter` başarısız / yanlış queue adı (Win32 `ERROR_INVALID_PRINTER_NAME` 1801).
- `SPOOLER_ERROR_ACCESS_DENIED` — `ERROR_ACCESS_DENIED` (5); queue izinleri / başka process kilidi.
- `SPOOLER_ERROR_WRITE` — `WritePrinter` kısmi/başarısız (sürücü/queue hatası).
- `SPOOLER_ERROR_TIMEOUT` — yardımcı `config.timeoutMs`'i aştı → agent child'ı **öldürür** (tcp/usb'deki tek-bütçe timeout paritesi).
- `SPOOLER_ERROR_SPAWN` — yardımcı exe bulunamadı/başlatılamadı (yol/kurulum sorunu).
Transport **tek deneme** yapar ve hata fırlatır (tcp/usb ile aynı; server-side retry Migration 036 requeue eder). Ana döngü sözleşmesi **DEĞİŞMEZ**: `pollOnce` try/catch zaten transport hatasını yakalayıp `reportResult(..., 'failed', errorText)` yolluyor (`index.ts:355-358`) — sadece yeni dispatch dalı eklenir. Aynı `settled`-flag / tek-settle race önlemi (child exit vs timeout kill) usb/tcp'deki gibi uygulanır.

**6. Dispatch (`apps/print-agent/src/index.ts`) — exhaustive switch'e çevrilir.** Mevcut `if (type==='usb') … else sendToTcpPrinter` **yanlış olur** (spooler config'i `else` dalından TCP'ye düşer). Dispatch, `printerConfig.type` üzerinde **exhaustive `switch`** (veya `never` tükenmişlik kontrollü if/else-if) yapılır → gelecekte 4. varyant eklenirse **derleme kırılır** (sessiz yanlış-yönlendirme önlenir). `describePrinter()` (`index.ts:367-374`) bir `spooler <printerName>` dalı alır (log paritesi).

**7. MSI/config wiring + kapsam kilidi.**
- `print-agent.json` örneği (kasa): `{ "printer": { "type": "spooler", "printerName": "KASA-2026" }, "jobKinds": ["bill"] }`.
- İkinci agent kurulumu (`install-second-agent.ps1`, ADR-032): script'e **printer spec** (spooler `printerName`) param'ı eklenir; `-JobKinds bill` ile birlikte config dosyasını yazar. Yardımcı exe **tek kez** (agent binary yanına) kurulur; her iki agent instance aynı sibling yardımcıyı kullanır. Detaylar implementer'a; ADR yön verir: yardımcı = MSI payload sibling; config = `printerName` alanı; helper yolu = env-override → exe-komşusu default.
- **Kapsam kilidi:** Bu **yeni bir kullanıcı özelliği DEĞİLDİR.** MEVCUT ve v5.0-kapsamındaki **kasa fiş-baskı** yeteneğinin gerçek donanımda **güvenli** (Adisyo'yu bozmadan, Zadig'siz) çalışmasını sağlayan **pilot-enabling altyapıdır** — ADR-032 ve Amendment 3 ile birebir aynı emsal (ertelenmiş/kırılgan bir yazıcı yolunu pilot go-live için sertleştirmek). ADR-022 backlog'unda değildir (çekme çatışması yok). **Yönetim UI'si / genel per-yazıcı config YOKTUR** (v5.1). Config-dosyası-only.

### Değerlendirilen alternatifler

- **Numaralandırma: bağımsız ADR-033.** REDDEDİLDİ (Amendment 4 seçildi). Gerekçe: bu kodbanının numaralandırma kriteri *kod büyüklüğü* değil *kontrat yüzeyi*dir. ADR-032 yeni numara aldı çünkü **server-side API kontratı** (claim query param) değiştirdi; spooler **hiçbir server/API/payload/enqueue kontratı** değiştirmez — ADR-004 §5'in kendi transport ailesine bir üye ekler (Amendment 3'ün "yeni runtime kontratı yok → amendment" kriteriyle aynı). Bağımsız keşfedilebilirlik argümanı zayıf: değişiklik cerrahi ve tümüyle ADR-004 §5 kapsamında. Tutarlılık → Amendment 4.
- **(a) Native npm printer modülü (winspool wrapper).** REDDEDİLDİ: ikinci native addon → pkg native-addon riskini ikiye katlar (node22-win-x64 prebuild garantisi yok; NAN/eski modüller Node 22'de yüklenmez; MSVC toolchain riski). Yardımcı exe bu sınıfı tümüyle atlar.
- **(c) PowerShell shell-out (her işte `Add-Type` winspool P/Invoke).** REDDEDİLDİ: her çağrıda C# derleme → yüzlerce ms startup/iş; ExecutionPolicy kırılganlığı (`Restricted`/`AllSigned` engeller, `-ExecutionPolicy Bypass` bazı sertleştirilmiş ortamlarda yasak); PowerShell sürüm varyansı; binary byte'ı pipe'tan geçirmek PS'de sorunlu (stdout mangling). Slow + fragile + binary-hostile.
- **Self-contained / framework-bağımlı .NET yardımcı.** REDDEDİLDİ: self-contained ~60–70MB (MSI şişer); framework-bağımlı restoran PC'sinde .NET kurulumu varsayar (kırılgan). Runtime-bağımsız tiny native tercih.
- **Byte'ı temp-file ile geçirmek.** REDDEDİLDİ (stdin tercih): disk'e fiş byte'ı yazımı + cleanup + KVKK-hijyen; küçük payload stdin'e sığar.
- **libusb transport'u kaldırıp spooler ile değiştirmek.** REDDEDİLDİ: coexist tercih (dead-code silme yasağı + gelecek WinUSB senaryosu + cerrahi ilke).
- **Yardımcıyı CI'da build etmek (vendor yerine).** REDDEDİLDİ: CI'ya C/Rust/dotnet toolchain sokar; nssm.exe emsali (`feedback_vendor_in_repo_binary`) = prebuilt vendor-in-repo, offline + deterministik.

### Kritik kenar durumlar

1. **Adisyo koruması (birincil hedef):** spooler aynı Windows sürücüsünü kullanır → cutover'da sürücü değişmez → Adisyo o yazıcıya basmaya devam eder → 2–4 haftalık rollback penceresi güvenli. Zadig kazası (S84) yapısal olarak imkânsızlaşır.
2. **Non-Windows host** (`type: 'spooler'` CI/dev/Linux'ta): transport `SPOOLER_ERROR_UNSUPPORTED_PLATFORM` fırlatır; schema yine parse eder (test edilebilir).
3. **Yardımcı exe eksik/başlatılamaz:** `SPOOLER_ERROR_SPAWN` → job `failed` → server requeue. Kurulum runbook'u yardımcının sibling kurulduğunu doğrular.
4. **Queue adı yanlış / yazıcı silinmiş:** `SPOOLER_ERROR_PRINTER_NOT_FOUND` (1801) → `failed`; operatör queue adını (Denetim Masası) düzeltir.
5. **Timeout:** yardımcı `timeoutMs` aşarsa agent child'ı öldürür → `SPOOLER_ERROR_TIMEOUT`; dangling process kalmaz (tcp/usb settle paritesi).
6. **ADR-032 routing DEĞİŞMEZ:** `jobKinds: ["bill"]` kasa agent'ı spooler transport'la basar; `kind` filtresi + retry/reclaim + `bytesBase64` payload aynen çalışır. Codepage (Amendment 3, ESC t 61) render-anında baked → spooler onu opaque taşır.
7. **byte-identical baskı:** render/encode/codepage dokunulmadığı için spooler ile basılan fiş, aynı byte'ların TCP/USB ile basılanıyla birebir aynıdır; yalnız çıkış transport'u farklı.

### Sonuçlar

- **(+)** Cutover'ın en riskli+kırılgan adımı (Zadig sürücü değişimi) **komple elenir**; Adisyo rollback penceresinde çalışır kalır (ADR öncelik #2/#3). Bu oturumda **ampirik kanıtlı** yol (POS-80'de kusursuz Türkçe baskı). Byte üretimi + server/API/payload/enqueue/ADR-032 routing **DEĞİŞMEZ** (cerrahi: 1 config dalı + 1 transport modülü + 1 dispatch switch + 1 vendored yardımcı exe). Node tarafında **sıfır yeni native addon** → pkg native-addon riski atlanır. Amendment 3'ün kasa ESC t 61 varsayımını fiili doğrular. Windows print queue'su olan her yazıcı için Zadig'siz genel yol (gelecek yazıcılar da).
- **(−)** Yeni bir **vendored native binary** (yardımcı exe) + onu üreten toolchain (build-time, CI'da değil) → supply-chain yüzeyi büyür (nssm.exe ile aynı sınıf; audit için kaynak+build-script repo'da). Node dışı bir process spawn'ı = ekstra failure mode (spawn/exit-code mapping). Windows-only (macOS/Linux out-of-scope, zaten sabit). MSI payload'ına yeni dosya → installer + smoke güncellemesi gerekir (Phase 3 MSI E2E'yi tekrar koşmak).

### Çözülen sorular (İlhan onayı, 2026-07-08 — Session 87)

1. **Yardımcı exe toolchain → C# NativeAOT.** Bu oturumda kanıtlanan winspool C# mantığı yeniden kullanılır; ekip .NET 8'e (caller-bridge) aşina, repo'da mevcut toolchain; ~birkaç MB, runtime-kurulumsuz. Minimal C/Rust en küçük binary'yi verirdi ama vendored-prebuilt olduğu için boyut önemsiz → proven-reuse + toolchain-tutarlılığı için C# NativeAOT seçildi. (NativeAOT native linker/MSVC gerektirir — build-time, dev makinesinde; CI'ya girmez, vendored.)
2. **Amendment 3 `Doğrulanmamış:` (ESC t 61) → DOĞRULANDI.** Bu oturumun spooler testi renderBillReceipt PAGE61 byte'larıyla Türkçe'yi fiilen doğru bastı → varsayım kanıtlandı. Etiketin `esc-pos.ts` yorumu + `docs/ops/cutover-gunu-runbook.md` + Amendment 3 metninden resmen kaldırılması **implementasyon DoD'una** eklendi (aşağıda; sonraki oturum).
3. **Dokümante default → EVET.** Windows print queue'su olan USB yazıcılar için spooler = önerilen default; libusb "yalnız WinUSB/sürücüsüz cihaz" olarak dokümante edilir (kod her ikisini tutar). Implementer runbook'ta belgeler.
4. **Helper yol çözümü → env-override + exe-komşusu default.** `PRINT_AGENT_SPOOLER_HELPER_PATH` env → yoksa agent exe dizini (sibling). MSI sabit yol tercih edilmedi (esneklik).

### Definition of Done (implementer — bu ADR Accepted olduktan SONRA)

- [ ] `apps/print-agent/src/printer/config.ts`: `SpoolerPrinterConfigSchema` (`type:'spooler'`, `printerName: z.string().min(1)`, `timeoutMs` default 10000); `PrinterConfigSchema` discriminatedUnion'a 3. dal; `SpoolerPrinterConfig` type export. Mevcut tcp/usb config'ler byte-uyumlu (backward-compat test).
- [ ] `apps/print-agent/src/printer/spooler-transport.ts` (YENİ): `sendToSpoolerPrinter(bytes, config): Promise<void>` — `process.platform` guard; sibling/env yardımcı exe'yi spawn; byte'lar stdin; `printerName` argv; `timeoutMs` kill; exit-code→tipli hata (§5). usb-transport'un settle/tek-settle race paterni.
- [ ] `apps/print-agent/src/index.ts`: dispatch → exhaustive `switch(printerConfig.type)` (`never` tükenmişlik); `describePrinter` spooler dalı. Ana döngü `failed`-raporlama kontratı DEĞİŞMEZ.
- [ ] Yardımcı exe: kaynak + build script repo'da; **prebuilt `.exe` `vendor/` altına commit** (nssm.exe `!vendor/` negation paterni). Node native addon EKLENMEZ; `pkg.assets`'e Node-addon eklenmez.
- [ ] MSI/`installer`: yardımcı exe payload'a (agent sibling); `install-second-agent.ps1` printer-spec param (`printerName`) + config yazımı. Lokal MSI smoke (`feedback_local_msi_smoke_faster`) + Phase 3 install/uninstall E2E tekrar.
- [ ] Test (LOKAL): (a) config parse — spooler variant + backward-compat tcp/usb; (b) transport — spawn mock: stdin=bytes, argv=printerName, exit 0→resolve, non-zero→tipli hata, timeout→kill+`SPOOLER_ERROR_TIMEOUT`; (c) non-win32 guard fırlatır; (d) dispatch exhaustiveness (type coverage).
- [ ] Kurulum runbook: kasa `print-agent.json` spooler örneği (`printerName:"KASA-2026"`, `jobKinds:["bill"]`); yardımcı exe sibling doğrulaması; queue-adı bulma (Denetim Masası).
- [ ] i18n/UI YOK (config dosyası + arka plan servis) → hci gate uygulanmaz. security-reviewer: yeni native binary spawn + supply-chain (vendored exe) + auth/PII dokunmaz (byte opaque) → binary-provenance + spawn-input hijyeni gözden geçirir. db-migration-guard: migration YOK → tetiklenmez.
- [ ] ADR-022 (v5.1) not: genel per-yazıcı transport config + yönetim UI + auto-discovery hâlâ v5.1.
- [ ] Amendment 3 `Doğrulanmamış:` ESC t 61 etiketini kaldır (`esc-pos.ts` yorumu + `docs/ops/cutover-gunu-runbook.md` + Amd3 metni) — S87 spooler testi doğruladı (Çözülen soru #2).
- [x] **Durum `Accepted`** (İlhan onayı 2026-07-08, S87). Implementasyon bilinçli olarak sonraki oturuma ertelendi (uzun [KOD] işi → taze oturumda implementer + qa + MSI E2E).

<!-- ADR-004 Amd4 ACCEPTED (2026-07-08, S87; İlhan onayı, impl sonraki oturuma) — WINDOWS SPOOLER RAW PASS-THROUGH TRANSPORT. Amendment(yeni-ADR değil): ADR-032 yeni-numara aldı çünkü SERVER API kontratı(claim ?kind) değiştirdi; spooler HİÇ server/API/payload/enqueue kontratı değiştirmez → agent-içi, ADR-004 §5 transport ailesine 3. üye (Amd3 kriteriyle aynı: "yeni runtime kontratı yok"). ADR-022 backlog'unda YOK→çekme argümanı gerekmez. MOTİVASYON(kanıt S87): renderBillReceipt TAM byte(ESC t 61/CP857) Windows spooler RAW ile POS-80'de KUSURSUZ Türkçe bastı, ZADIG GEREKMEDİ+sürücü değişmedi+ADİSYO ETKİLENMEDİ(round-trip doğrulandı); Zadig yolu Adisyo sürücüsünü söküyor(S84 canlı kaza)+2-4hf rollback penceresini bozuyor. KANITLI ZİNCİR: winspool.drv OpenPrinter→StartDocPrinter(DOCINFO pDatatype=RAW)→StartPagePrinter→WritePrinter→End/Close; config=WINDOWS QUEUE ADI(VID/PID değil). KARAR 1)config.ts 3.dal SpoolerPrinterConfigSchema{type:'spooler',printerName:string.min1,timeoutMs} discriminatedUnion(backward-compat); jobKinds(ADR-032) aynen. 2)⭐WINSPOOL MEKANİZMASI=BUNDLED RUNTIME-BAĞIMSIZ YARDIMCI EXE[(b)] byte'lar STDIN, printerName argv, winspool-only; (a)native-npm-modül REDDEDİLDİ(2. native addon=pkg risk ikiye katlanır, node22-win-x64 prebuild garantisi yok, feedback_pkg_yao/shared_types_cjs); (c)PowerShell-Add-Type REDDEDİLDİ(startup+ExecutionPolicy+binary-hostile); self-contained/framework .NET REDDEDİLDİ(60-70MB/kırılgan)→tiny C/Rust/C#-NativeAOT; VENDOR-IN-REPO prebuilt exe(nssm emsali feedback_vendor_in_repo_binary, kaynak+build repo'da, CI'da build YOK); MSI-SIBLING kurulum(pkg virtual-FS spawn sorunu doğmaz), env-override PRINT_AGENT_SPOOLER_HELPER_PATH→exe-komşusu default. 3)Windows-only: schema portable, transport'ta process.platform guard→SPOOLER_ERROR_UNSUPPORTED_PLATFORM. 4)COEXIST: libusb KALIR(silinmez), spooler=Windows-queue-yazıcılar için önerilen default. 5)hata paritesi: exit-code+stderr→tipli SPOOLER_ERROR_{PRINTER_NOT_FOUND(1801)/ACCESS_DENIED(5)/WRITE/TIMEOUT(kill)/SPAWN}; tek-deneme, main-loop failed-rapor DEĞİŞMEZ(index.ts:355). 6)dispatch: if/else→EXHAUSTIVE switch(never)(spooler else'ten TCP'ye düşmesin)+describePrinter dalı. 7)MSI: install-second-agent.ps1 printerName param; KAPSAM=pilot-enabling altyapı(mevcut kasa-baskıyı Zadig'siz güvenli kıl), yeni user-feature DEĞİL, UI/per-yazıcı-config YOK(v5.1). İKİNCİL: ESC t 61(Amd3 Doğrulanmamış) fiilen doğrulandı. Açık sorular: helper toolchain(C/Rust/C#-AOT), Amd3-Doğrulanmamış kapanışı, spooler-default dokümantasyonu, helper-yol. REDDEDİLEN: ADR-033(kontrat-yüzeyi kriteri→amendment), native-npm, PowerShell, .NET-framework, temp-file(stdin tercih), libusb-replace(coexist), CI-build(vendor tercih). Bağlı: ADR-004 §5 · ADR-004 Amd3(ESC t 61 taşınan byte) · ADR-032(jobKinds aynen) · ADR-022 v5.1 -->

---

## ADR-004 Amendment 5 — Mutfak Fişi Adisyo-Tarzı Yeniden Tasarım: Masa (Kompakt) + Paket (Kurye) İki Yerleşim + Yerel Saat + CP857 Sanitizasyon

- **Durum**: Accepted (2026-07-10, Session 91 — ürün sahibi İlhan onayı: K1-K13 + bill-tarafı K9/K10 swap dahil "onayla, implemente et"; architect taslağı + kod-doğrulanmış veri akışı + Adisyo fiş transkripti)
- **Tarih**: 2026-07-10 (Session 91)
- **İlişki**: ADR-004 §7 (mutfak fişi saf-render — `KitchenReceiptParams → Uint8Array`, IO/clock/random yok) **paterninin İÇİNDE** içerik/düzen genişlemesi. ADR-027 Amendment 1'in (adisyon/kasa fişi Adisyo-tarzı yeniden tasarım) **kardeş işi** — aynı yeniden-tasarım paterni, aynı Adisyo referansı, aynı CP857/yerel-saat disiplini; farkı: bu amendment MUTFAK fişini kapsar. `renderKitchenReceipt` saf fonksiyon (params → bytes) türü DEĞİŞMEZ; codepage (ADR-004 Amd3 mutfak = ESC t 29), spooler transport (Amd4), `payload.kind='kitchen'` routing (ADR-032) DOKUNULMAZ. YENİ MIGRATION YOK.

**Neden ADR-004 Amendment (ADR-027 Amendment 2 DEĞİL):** Mutfak fişi ADR-004'ün **kendi §7 çekirdek artefaktıdır** — `kitchen-receipt.ts` ADR-004 §7'de "MVP: yalnız mutfak fişi şablonu render edilir" olarak adıyla tanımlı (bu dosya §4262), `enqueue-kitchen-job.ts` ADR-004 Phase 3 PR-4b. İki kardeş print-template amendment'i (Amd3 codepage, Amd4 spooler) zaten ADR-004 altında ardışık top-level `## ADR-004 Amendment N` olarak yaşıyor → izlenebilirlik lineage'i burada. Bu, ADR-027 Amd1'in kendi gerekçesinin (**"adisyon fişi bir ADR-027 Faz A feature teslimatı → izlenebilirlik ADR-027'de kalmalı"**) **simetriğidir**: kasa fişi bir ADR-027 feature'ıydı, mutfak fişi bir ADR-004 çekirdeğidir. Kodbanı numaralandırma kriteri (Amd3/Amd4 emsali): **yeni server/cross-service runtime kontratı getiren → yeni ADR; getirmeyen → amendment.** Bu değişiklik migration/payload/agent/endpoint/claim kontratına HİÇ dokunmaz (tamamen apps/api render+enqueue + shared-domain helper) → **Amendment**, yeni ADR değil.
- **Bağlı ADR'lar**: ADR-004 §7 (mutfak fişi saf-render) · ADR-027 Amd1 (kardeş kasa-fişi redesign — bu amendment onun yardımcılarını/desenini yeniden kullanır) · ADR-004 Amd3 (mutfak codepage ESC t 29 — DEĞİŞMEZ) · ADR-004 Amd4 (spooler transport) · ADR-032 (`payload.kind='kitchen'` mutfak yazıcısına routing — DEĞİŞMEZ) · ADR-013 §10/§11 (variant snapshot + attribute snapshot precedent) · ADR-016 §11 (müşteri/adres domaini — paket kurye bloğu kaynağı) · ADR-020 (KDS enqueue hook) · ADR-024 (audit PII-safe) · Migration 017 (order_item_attributes) · Migration 021 (variant snapshot) · Migration 027 (customer_addresses/delivery).

### Bağlam

Mutfak fişi (`apps/api/src/print/templates/kitchen-receipt.ts`) v3-minimal tek-yerleşim: tenant başlığı (bold çift-yükseklik) + "MUTFAK" dest etiketi + "Bölge - Masa"/"PAKET" + "Garson: X" + "Saat: <RAW ISO UTC>" + "Fiş No: N" + 40 tire + kalemler ("2x Ad" bold + "! Not:" + her-zaman-boş modifier) + cut. İşletme sahibinin günlük kullandığı Adisyo mutfak fişlerine kıyasla dört sorun:

1. **`Saat:` ham ISO UTC** basıyor (`enqueue-kitchen-job.ts:95,113` `new Date().toISOString()`) — mutfak/kurye yerel saati göremiyor (Istanbul +3 → 3 saat geride, operasyonel hata).
2. **CP857 çökme + kontrol-baytı açığı (chip `task_df442130`):** `renderKitchenReceipt` hiçbir sanitizasyon yapmadan `encodeCP857`'ye veriyor. `encodeCP857` eşlenemeyen karakterde THROW eder — ve `enqueue-kitchen-job.ts:81` garson yoksa placeholder olarak **em-dash `'—'` (U+2014, CP857'de YOK)** kullanıyor → **garsonsuz her dine_in siparişinde print job render'ı çöker** (canlı bug). Ayrıca serbest-metin not/ürün adı ham ESC/GS kontrol baytı içerebilir → yazıcıya sızar (kasa fişi ADR-027 Amd1'de `clean()` ile kapatıldı, mutfak yolunda AÇIK — `bill-receipt.ts:137-139` yorumu bunu "merkezî encoder-fix ayrı iş" olarak flag'lemişti).
3. **Kalem gösterimi eksik:** `enqueue-kitchen-job.ts:64` `order_items`'tan yalnız `product_name, quantity, note` çekiyor — **`variant_name_snapshot` ÇEKİLMİYOR** (kolon mevcut, Migration 021). Adisyo "5 Tam" (adet + porsiyon) gösterirken v5 yalnız "5x Ad" basıyor. Attribute seçenekleri (`order_item_attributes.option_name_snapshot`) hiç çekilmiyor (modifiers hep `[]` hardcoded).
4. **Paket mutfak fişi eksik:** Adisyo'da paket (kurye) mutfak fişi zengin — işletme adı + müşteri/telefon/adres + tarif/kurye notu + ödeme türü + fiyatlı kalemler + tutar. Kurye mutfaktan **bu fişle** yola çıkıyor. v5 paket için aynı kompakt masa fişini basıyor (adres yok → kurye teslim edemez).

**Adisyo referansı (kullanıcı fotoğraflarından birebir transkript, 2026-07-10) — İKİ yerleşim:**

*Masa (dine-in), kompakt — İŞLETME BAŞLIĞI YOK, FİYAT YOK:*
```
10.07.2026 15:00:14                                    <- sol yerel tarih-saat
Adisyon No:                       Salon | Masa 5       <- sag blok BOLD (bolge|masa)
Ilhan                                                  <- calisan BOLD
------------------------------ (ayrac) ---------------
Karisik Pide                                    5 Tam  <- ad sol . "adet porsiyon" sag
AZ MERCIMEK                                     1 Tam  <- not/ozel satir BUYUK HARF
------------------------------ (ayrac) ---------------
                  - 109 -                              <- gunluk sira, ortada BUYUK
```
*Paket (kurye) — İŞLETME BAŞLIĞI + MÜŞTERİ/ADRES/ÖDEME + FİYAT VAR:*
```
                  Dilan Pide                           <- isletme adi ortada bold
             10.07.2026 15:53:12                       <- ortada yerel tarih-saat
Adisyon No:
Ilhan                                                  <- calisan bold (Adisyo global-no v5'te YOK)
Siparis Kanali :                     Paket Siparis
Musteri :   Ilhan Avci
Telefon :   5398400856
Adres :     <cok satirli adres>
Tarif :     <kurye/adres talimati>
Odeme :     Nakit
------------------------------
SISE FANTA          1 Tam           80,00
ET SIS              1 Bir buc      750,00              <- porsiyon = variant snapshot
Kiymali pide        1 Tam          320,00
[YUMURTALI, YUMURTASIZ]                                <- urun secenekleri (attribute)
------------------------------
Tutar                          1.430,00 TL
              Afiyet Olsun
```
Not: Adisyo'nun bastığı **"1. MARŞ" kurs başlığı v5'te BASILMAZ** — v5'te kurs/marş kavramı yok (kullanıcı kararı 1). Adisyo'nun sağ-üst global sipariş numarası (434700807/434722698) v5'te YOK — v5 `order_no` (per-tenant per-store_date günlük sıra) hem üstte hem masa fişinin altında yeterli.

**KODDA TESPİT — brief premise düzeltmesi (`orders.planned_payment_type`):** Kickoff brief'i "paket ödeme türü v5'te ALANI YOK → basılmaz" varsaymıştı. Şema doğrulaması bunu **çürütür**: `orders.planned_payment_type` kolonu VAR (`generated.ts:263`, `'cash'|'card'|null`) ve **takeaway oluşturmada ZORUNLU** (`orders.ts:507,525`; `orders.takeaway.test.ts:443-445` "plannedPaymentType eksik → 400"). Yani "Ödeme: Nakit/Kredi Kartı" satırı **gerçek, doldurulmuş veriden** gelir — uydurma değildir. Karar K7 bunu basar.

### Karar (K1–K13; hepsi Proposed)

**K1 — İki yerleşim, `order_type` ile dallanır.** `renderKitchenReceipt` `order_type`'a göre iki düzen üretir: `dine_in` → **Layout A (masa kompakt)**; `takeaway`/`delivery` → **Layout B (paket kurye fişi)**. Tek pure fonksiyon, iç dallanma; param şekli genişler (K10/K12). Genişlik her ikisi de **48 kolon** (JP80H 80mm mutfak yazıcısı Font A; bill-receipt 48-kolon yardımcıları — `twoCol`/`threeCol`/`centerLabel` — yeniden kullanılır/uyarlanır).

**K2 — Layout A (dine_in kompakt) alan eşlemesi:**
- Sol-üst: **yerel tarih-saat** `dd.MM.yyyy HH:mm:ss` (K9 tenant timezone; RAW-ISO bug ölür).
- Sağ-üst ("Adisyon No:" satırı hizasında): **"Bölge | Masa N" BOLD** (`area_name_snapshot` + `table_code_snapshot`; bölgesizde yalnız masa). `table_code_snapshot` dine_in'de null olamaz.
- "Adisyon No: `<order_no>`" + **çalışan adı BOLD** (garson snapshot).
- Ayraç (ASCII `-`×48; Adisyo'nun `·` middot'u U+00B7 CP857'de YOK → ASCII kullanılır).
- Kalemler (K4) + not (K5) + seçenek (K6).
- Ayraç.
- Ortada **çift-genişlik/yükseklik "- `<order_no>` -"** (günlük sıra, mutfak seslenişi için büyük punto).
- **İşletme başlığı YOK, "MUTFAK" dest etiketi YOK** (K3), fiyat YOK.

**K3 — İşletme başlığı + "MUTFAK" etiketi: Layout A'da KALDIRILIR, Layout B'de tenant başlığı VAR.** Gerekçe: (a) mutfak fişi fiziksel olarak mutfak yazıcısındadır — kendi kimliği aşikâr, Adisyo dine_in fişi de basmaz; (b) **"MUTFAK" dest etiketinin routing işlevi YOK** — yönlendirme `payload.kind='kitchen'` ile yapılır (ADR-032), basılı etiket yalnızca kozmetikti → Adisyo paritesi + gürültü azaltma için kaldırılır. Layout B (kurye fişi) işletme adını **ortada bold** basar (Adisyo "Dilan Pide" — kurye/müşteriye giden fiş, işletme kimliği anlamlı).

**K4 — Kalem satırı: ad + "adet + porsiyon (variant)".** Ad sol (bold); sağa yaslı **"`<qty>` `<variant_name_snapshot>`"** ("5 Tam"). `variant_name_snapshot` null → yalnız adet basılır (porsiyon UYDURULMAZ — prod'da 68 variant'ın hepsi "Tam", 49/54 order_item dolu; null defansif). Layout B'de üçüncü kolon **kalem tutarı** (`order_items.total_cents`, sağa; para formatı bill-receipt `moneyDigits`/`moneyTL` ile aynı). Taşan ad/uzun variant kolon disiplinini bozmaz (bill-receipt `threeCol` field-fitting: kırp — Adisyo "Bir buç" gibi). **`enqueue-kitchen-job.ts` artık `variant_name_snapshot` + `total_cents` ÇEKER** (K12).

**K5 — Not gösterimi: BÜYÜK HARF + bold ayrı satır (kullanıcı kararı 3).** `order_items.note` varsa, kalem altında **büyük harfe çevrilmiş + bold** ayrı satır ("AZ MERCİMEK"). Mevcut **"! Not:" ön eki KALDIRILIR** (Adisyo görünümü; not-mu-ürün-mü belirsizliğine dayanıklı: vurgulu ayrı satır iki okumada da doğru). Büyük-harf Türkçe-doğru olmalı (`i→İ`, `ı→I`; `toLocaleUpperCase('tr-TR')`), sonra CP857-sanitize (K10).

**K6 — Seçenek (attribute) satırı.** `order_item_attributes.option_name_snapshot` listesi varsa kalem altında **`[opt1, opt2]`** (virgül ayraç — Adisyo'nun `•` U+2022 CP857'de YOK; bill-receipt paritesi). Her iki layout. Yoksa satır basılmaz. `enqueue-kitchen-job` bu read-join'i ekler (`enqueue-bill-job.ts:79-98` paterni birebir).

**K7 — Layout B ödeme türü: `orders.planned_payment_type` BASILIR (KODDA TESPİT, brief premise düzeltmesi).** "Ödeme: `<Nakit|Kredi Kartı>`" satırı (`PAYMENT_TYPE_LABELS` bill-receipt paritesi; `cash`→Nakit, `card`→Kredi Kartı). Alan takeaway'de zorunlu-dolu → efektif her paket fişinde basılır; null (defansif/eski satır) → satır atlanır. Bu **tahsilat DEĞİL planlanan ödemedir** (kurye kapıda ne tahsil edecek). v5.1 backlog: Adisyo'nun "Kapıda" + kart alt-türü serbest-form nüansı.

**K8 — Layout B müşteri/adres/tarif kaynağı: order-level SNAPSHOT (canlı `customer_addresses` join DEĞİL).**
- **Adres:** `orders.delivery_address_snapshot` (order anında `formatAddressSnapshot` ile "address_line, neighborhood, district" birleştirilmiş tek string; `orders.ts:315-326,444,505`). Genişliğe **word-wrap** ile sarılır ("Adres:" etiketi + devam satırları hizalı). null (gel-al/pickup takeaway) → adres bloğu atlanır.
- **Tarif (kurye talimatı):** `orders.delivery_note` (order-level, `orders.ts:506`). null → atlanır. (`customer_addresses.address_note` order'a snapshot'lanMAZ → kullanılmaz; per-order `delivery_note` otoritedir, drift etmez.)
- **Müşteri adı + telefon:** `orders.customer_id` (nullable) → **canlı** `customers.full_name` + `customer_phones` (primary `raw_phone`/`normalized_phone`) join. `customer_id` null (manuel müşterisiz paket) → Müşteri/Telefon satırları atlanır. (Ad/telefon order'a snapshot'lanmıyor; fiş sipariş-anında basıldığından canlı join doğru.)
- **Dayanıklılık:** Yalnız dolu alanlar basılır — müşterisiz/adressiz paket fişi **çökmez, blok kısalır**.

**K9 — Yerel saat: paylaşılan tenant-timezone formatter.** Yeni yardımcı `formatReceiptDateTime(iso, timeZone): string` → `Intl.DateTimeFormat('tr-TR', { timeZone, ... })` ile **gerçek yerel** `dd.MM.yyyy HH:mm:ss` (pure; `apps/api/src/print/` veya `apps/api/src/utils/`; `tenant_settings.timezone` = "Europe/Istanbul" mevcut). `enqueue-kitchen-job` `tenant_settings.timezone` çeker, pre-formatlı string'i template'e `created_at_local` olarak geçer (template saf, as-is basar — bill-receipt kontratı paritesi). **Tutarlılık (cross-ADR):** `enqueue-bill-job.ts:38-43` `formatBillDate` **UTC-slice** yapıyor (kendi yorumu "tz v5.1") → aynı print ailesinde iki farklı tarih fonksiyonu + UTC hatası kalmasın diye o da bu paylaşılan helper'a taşınır (ADR-027 Amd1'in tz-v5.1 borcu kapanır; tek-satır swap, cerrahi). Bill tarafı swap ürün sahibi cerrahi-sınır tercihine göre ayrı takip maddesi olabilir (DoD'de işaretli).

**K10 — CP857 sanitizasyon: `shared-domain` `sanitizeForCP857` (chip `task_df442130` kapanışı).** `packages/shared-domain` içinde (`encode-cp857.ts` yanında) yeni pure helper: (1) C0 kontrol (kod < 0x20) + DEL (0x7F) baytlarını SİLER (ESC/GS enjeksiyon kapanır); (2) yaygın eşlenemezleri translitere eder: em/en/figure-dash + minus (U+2014/2013/2012/2212) → `-`, middot `·` (U+00B7) + bullet `•` (U+2022) → `.`, NBSP → boşluk; (3) kalan CP857-eşlenemeyen kod noktasını **`?`** yapar (throw yerine). **Uygulama noktası:** her dinamik/serbest-metin alan (ürün adı, not, variant, tenant başlığı, müşteri adı/telefon/adres, tarif, garson, option snapshot) layout'a girerken — mutfak template'inde YENİ, bill-receipt'te mevcut `clean()`'in **yerini alır** (superset: clean yalnız kontrol-strip'ti). `encodeCP857` DEĞİŞMEZ (hâlâ throw — sanitize sonrası ona ulaşan metin güvenli; throw yapısal-bayt hatası için safety-net kalır). Ayraçlar ASCII yazılır (`-`/`=`), `·`/`•` değil. **`enqueue-kitchen-job.ts:81` garson placeholder `'—'` → ASCII `'-'`** (bill-receipt paritesi; sanitize zaten yakalar ama kaynak temiz olmalı).

**K11 — DOKUNULMAZ kontratlar.** `renderKitchenReceipt` saf fonksiyon (params→bytes, IO/clock/random yok) türü korunur. Mutfak codepage `CODEPAGE_CP857` (ESC t 29, ADR-004 Amd3) DEĞİŞMEZ. `payload.kind='kitchen'` + ADR-032 routing + Amd4 spooler transport DEĞİŞMEZ. `print_jobs` payload/agent/`AgentConfigSchema` DEĞİŞMEZ. YENİ MIGRATION YOK (tüm veri mevcut kolonlarda).

**K12 — `enqueueKitchenJob` fetch otoritesi genişler (enqueue-bill-job paterni).** orderId'den ek olarak çeker: `order_type` + `variant_name_snapshot`/`total_cents` (kalem) + `order_item_attributes` read-join (K6) + `tenant_settings.timezone` (K9); **paket dalında** ayrıca `delivery_address_snapshot`/`delivery_note`/`planned_payment_type` (order) + `customer_id` → `customers`/`customer_phones` (K8). 3 çağıran (`orders.ts:586` takeaway · `:1000` · `:1134` dine_in send/kalem-ekle) mevcut context'i geçmeye devam eder (cerrahi; enqueue yeni alanları kendi çeker). Layout A/B seçimi order_type'a göre enqueue içinde.

**K13 — Kapsam kilidi (v5.1+):** Adisyo'nun **yapılandırılmış çok-satırlı etiketli adresi** (Mahalle:/Sokak:/Apt:/Kat:/Daire: — v5 tek birleşik snapshot string; structured snapshot = v5.1) · "Kapıda" + kart alt-türü serbest-form ödeme nüansı · modifier **SET** kompleks logic · multi-dest split (kategori→yazıcı tam eşleme, ADR-032 v5.1) · KDS ekranı · ₺ grafik glyph · kurs/marş başlığı (v5'te kavram yok). Mevcut kilitler sürer.

### Değerlendirilen alternatifler (reddedilenler)

- **Tek yerleşim (paket = büyük fişi masaya da bas):** REDDEDİLDİ — masa mutfak fişi kompakt olmalı (kullanıcı kararı 2 düzeltmesi: büyük fiş = paket kurye fişi, masa değil); masaya müşteri/adres/fiyat bloğu gürültü.
- **`planned_payment_type` satırını v5.1'e kilitle (brief önerisi):** REDDEDİLDİ — KODDA TESPİT: alan VAR + takeaway'de zorunlu-dolu; basmamak gerçek veriyi saklar (kurye kapıda-tahsilat türünü bilmeli). Uydurma değil, mevcut kolon.
- **Adres/tarif için canlı `customer_addresses` join:** REDDEDİLDİ — order-level snapshot (`delivery_address_snapshot`/`delivery_note`) point-in-time doğru + drift etmez (ADR-003 snapshot felsefesi); adres sonradan düzenlenirse eski fiş yanlış olmaz.
- **`sanitizeForCP857`'yi `encodeCP857` İÇİNE göm (never-throw):** REDDEDİLDİ — encodeCP857'nin throw kontratını değiştirmek geniş etki (bill + tüm testler) + yapısal-bayt hatasını sessizce yutar; ayrı helper + alan-seam'inde uygulama cerrahi, throw safety-net kalır.
- **Mutfak yerel-saatini bill-receipt gibi UTC-slice yap:** REDDEDİLDİ — UTC-slice zaten hatalı (Istanbul 3 saat geride); mutfak/kurye fişinde yanlış saat operasyonel defect (öncelik #3). Gerçek tenant-timezone + bill-receipt'i de düzelt.
- **"MUTFAK" dest etiketini teşhis için tut:** REDDEDİLDİ — routing `payload.kind` ile (ADR-032), etiketin işlevi yok; fiş fiziksel olarak mutfakta; Adisyo paritesi kaldırır.

### Sonuçlar

- (+) Mutfak fişi Adisyo paritesine çıkar; **paket kurye fişi adres/ödeme/fiyatla eksiksiz** (kurye teslim edebilir). Masa fişi kompakt kalır.
- (+) **Canlı çökme bug'ı kapanır** (garsonsuz dine_in em-dash throw) + kontrol-baytı enjeksiyon açığı iki template'te de kapanır (chip `task_df442130`).
- (+) Yerel saat gerçek tenant-timezone → mutfak/kurye doğru saat; bill-receipt tz-v5.1 borcu da kapanır (tek paylaşılan helper, divergence yok).
- (+) **YENİ MIGRATION YOK** — tüm veri mevcut kolonlarda (variant/attribute/customer/address/planned_payment); DB riski sıfır, ADR-031 K12 CONCURRENTLY-gate tetiklenmez.
- (+) `renderKitchenReceipt` saf-render + codepage 29 + spooler + ADR-032 routing DOKUNULMAZ (izole değişim; ADR-027 Amd1'in kanıtladığı pattern).
- (−) `kitchen-receipt.ts` + `kitchen-receipt.test.ts` tam yeniden yazılır (iki layout + variant + not + attribute + sanitize + yerel-saat dalları). `enqueue-kitchen-job.ts` fetch genişler (customer/address join). `enqueue-bill-job.ts` tarih helper'ı swap edilir (cross-ADR).
- (−) **Paket fişi müşteri adı/telefon/adres (PII) basar** — kurye operasyonel zorunluluğu, ama kağıt PII yüzeyi (KVKK). `print_jobs.meta` PII-safe kalmalı (yalnız orderId/orderNo/actor/itemCount; müşteri/adres META'ya GİRMEZ — yalnız `bytesBase64` içinde, kaçınılmaz); tamamlanan print_jobs retention'ı KVKK notu. **security-reviewer ZORUNLU.**
- (−) `sanitizeForCP857` her dinamik alanda çağrılır — unutulan alan sanitize'sız kalırsa throw riski sürer; test em-dash/kontrol-baytı senaryolarını iki layout'ta da kapsamalı.

### Definition of Done (implementer — bu Amendment Accepted olduktan SONRA)

- [ ] `packages/shared-domain/src/printer/`: `sanitizeForCP857(text): string` (K10) + unit test (em/en-dash→'-', ·/•→'.', NBSP→' ', kontrol-bayt strip, eşlenemez→'?', Türkçe ç/ğ/ş/ı/ö/ü + Ğ/İ KORUNUR). `encodeCP857` DEĞİŞMEZ. Barrel export.
- [ ] `apps/api/src/print/` (veya `utils/`): `formatReceiptDateTime(iso, timeZone)` (K9) + unit test (Europe/Istanbul yerel `dd.MM.yyyy HH:mm:ss`, UTC≠local doğrulama).
- [ ] `apps/api/src/print/templates/kitchen-receipt.ts`: `KitchenReceiptParams` genişlet (order_type; items[].variantName/lineTotalCents/modifiers; paket alanları customerName/customerPhone/deliveryAddress/deliveryNote/plannedPaymentType); `renderKitchenReceipt` → K1 iki-layout dallanma (A kompakt / B paket), K2–K8 alan eşlemesi, K5 not BÜYÜK-bold, K6 `[opt,opt]`, sanitize (K10) her dinamik alanda, 48-kolon `twoCol`/`threeCol` yeniden-kullanım. "MUTFAK" etiketi + dine_in tenant-header KALDIR (K3).
- [ ] `apps/api/src/print/enqueue-kitchen-job.ts`: K12 fetch genişlemesi (variant_name_snapshot + total_cents + order_item_attributes read-join + tenant_settings.timezone; paket dalı: delivery snapshot/note + planned_payment_type + customers/customer_phones join); `created_at_local` = `formatReceiptDateTime(...)`; garson placeholder `'—'`→`'-'` (K10); layout A/B order_type ile.
- [ ] `apps/api/src/print/enqueue-bill-job.ts`: `formatBillDate` → paylaşılan `formatReceiptDateTime` (K9 cross-ADR tutarlılık); `bill-receipt.ts` `clean()` → `sanitizeForCP857` (K10 consolidation) — VEYA bu iki bill-tarafı swap'i ayrı takip maddesi olarak işaretlenip ürün sahibi onayına bırakılır (cerrahi sınır tercihi).
- [ ] `kitchen-receipt.test.ts` yeniden yaz: (a) dine_in Layout A (no header/no MUTFAK, big footer order_no, variant "5 Tam", variant null→yalnız adet); (b) paket Layout B (tenant header, müşteri/adres/tarif/ödeme blokları, fiyatlı 3-kolon, Tutar); (c) müşterisiz/adressiz paket → blok kısalır çökmez; (d) not → BÜYÜK-bold ayrı satır; (e) attribute → `[opt,opt]`; (f) **sanitize: em-dash garson placeholder throw ETMEZ**; (g) kontrol-baytı strip; (h) uzun ad/variant kolon taşmaz; (i) yerel saat `dd.MM.yyyy HH:mm:ss`; (j) CP857 Türkçe (Ğ=0xA6 ğ=0xA7) baytları; (k) ilk baytlar `[0x1b,0x40,0x1b,0x74,0x1d]` (RESET+29 korunur).
- [ ] YENİ MIGRATION YOK — doğrula (variant/attribute/customer/customer_phones/customer_addresses/orders.delivery_*/planned_payment_type mevcut).
- [ ] **security-reviewer ZORUNLU** (paket fişi müşteri PII + adres basımı; print_jobs.meta PII-safe kalır; sanitize kontrol-baytı enjeksiyonu; retention KVKK notu).
- [ ] i18n-key gate UYGULANMAZ — fiş ESC/POS server-render sabit Türkçe (mevcut template + ADR-027 Amd1 paterni; yeni sabitler `Adisyon No`/`Sipariş Kanalı`/`Müşteri`/`Telefon`/`Adres`/`Tarif`/`Ödeme`/`Tutar`/`Afiyet Olsun` aynı desende TR).
- [ ] **hci: fiziksel çıktı [USER, JP80H mutfak yazıcısı, spooler] kağıt smoke** — iki layout (dine_in + paket), Türkçe karakter + hizalama + kesme.
- [ ] Deploy notu: **API-only** (apps/api render+enqueue + shared-domain source-consumed); MIGRATION YOK, print-agent/MSI/nssm redeploy TETİKLENMEZ, payload/agent DEĞİŞMEZ. `shared-domain` dist gerekiyorsa build (prod `git push prod` + PM2 reload).
- [ ] Kapsam kilidi belgelendi (K13); integer kuruş; `any` yok; strict geçer; cerrahi (yalnız whitelist).

<!-- ADR-004 Amendment 5 PROPOSED (2026-07-10, Session 91) — MUTFAK FİŞİ ADİSYO-TARZI YENİDEN TASARIM: MASA(KOMPAKT)+PAKET(KURYE) İKİ YERLEŞİM + YEREL SAAT + CP857 SANİTİZASYON. Yerleşim: ADR-004 §7 mutfak saf-render (kitchen-receipt.ts §4262 MVP artefaktı) İÇİNDE içerik/düzen genişlemesi; ADR-027 Amd1 kasa-fişi redesign KARDEŞ paterni (aynı Adisyo ref + CP857/yerel-saat). Neden ADR-004 Amd (ADR-027 Amd2 değil): mutfak fişi ADR-004 çekirdeği (kasa=ADR-027 feature'dı, simetrik); kardeş Amd3/Amd4 zaten ADR-004 altında; kriter=yeni-runtime-kontratı-yok→amendment (migration/payload/agent/endpoint dokunmaz). renderKitchenReceipt saf(params→bytes)+codepage29(Amd3)+spooler(Amd4)+kind='kitchen' routing(ADR-032) DOKUNULMAZ; YENİ MIGRATION YOK. Bağlam 4 sorun: (1) Saat RAW-ISO-UTC(enqueue:95,113) yerel değil; (2) CP857 ÇÖKME chip task_df442130: encodeCP857 throw + enqueue:81 garson placeholder em-dash '—' U+2014→garsonsuz dine_in her render ÇÖKER(canlı bug)+kontrol-baytı açığı(bill clean() vardı mutfak yoktu, bill-receipt:137-139 flag); (3) variant_name_snapshot ÇEKİLMİYOR(enqueue:64 yalnız product_name/qty/note)+attribute hiç(modifiers []); (4) paket mutfak fişi eksik(kurye adres yok teslim edemez). KODDA TESPİT brief-düzeltme: orders.planned_payment_type VAR(generated:263 cash|card)+takeaway ZORUNLU(orders.ts:507; takeaway.test:443 eksik→400)→"Ödeme:Nakit" GERÇEK veri(uydurma değil; brief 'ALANI YOK' premise ÇÜRÜK). KARARLAR: K1 iki-layout order_type dallanır(dine_in=A kompakt / takeaway,delivery=B paket), 48-kolon bill twoCol/threeCol reuse. K2 Layout A: sol yerel dd.MM.yyyy HH:mm:ss·sağ "Bölge|Masa N" BOLD·Adisyon No <order_no>+çalışan BOLD·ASCII-ayraç·kalem·ortada çift-boyut "- order_no -"·İŞLETME BAŞLIĞI+MUTFAK+FİYAT YOK. K3 tenant-header+MUTFAK etiketi: A'dan KALDIR(routing payload.kind, etiket kozmetik+Adisyo paritesi), B'de tenant-header ortada bold(kurye). K4 kalem: ad sol bold + sağ "qty variant_name_snapshot"(5 Tam; null→yalnız adet uydurmadan); B'de 3.kolon total_cents; threeCol field-fit. K5 not BÜYÜK-HARF(tr-TR locale)+bold ayrı satır, "! Not:" ön-ek KALDIR(kullanıcı kararı 3). K6 attribute option_name_snapshot→[opt,opt] virgül(• CP857'de yok; bill paritesi) her layout; enqueue read-join. K7 B ödeme=orders.planned_payment_type BAS(Nakit/Kredi Kartı; null atla)=planlanan(tahsilat değil); v5.1 "Kapıda"+kart-alttür nüans. K8 B müşteri/adres SNAPSHOT: adres=orders.delivery_address_snapshot(word-wrap; null→atla), tarif=orders.delivery_note(customer_addresses.address_note snapshot'lanmaz→kullanılmaz), ad/tel=canlı customers.full_name+customer_phones via customer_id(nullable→atla); yalnız-dolu-alan basılır çökmez. K9 yerel saat: paylaşılan formatReceiptDateTime(iso,timeZone) Intl tr-TR tenant_settings.timezone(Europe/Istanbul); enqueue çeker+pre-format template as-is; CROSS-ADR: enqueue-bill-job:38-43 formatBillDate UTC-slice(tz-v5.1 borcu) da bu helper'a taşınır(divergence yok). K10 sanitizeForCP857 shared-domain(encode-cp857 yanı): C0<0x20+DEL strip(ESC/GS enjeksiyon)+translit(—–‒−→'-', ·•→'.', NBSP→' ')+eşlenemez→'?'(throw yerine); her dinamik alan seam'inde; bill clean() YERİNE(superset); encodeCP857 DEĞİŞMEZ(throw safety-net); enqueue:81 '—'→'-'; ayraç ASCII. K11 DOKUNULMAZ: saf-render türü+codepage29+kind routing+spooler+payload+agent+MIGRATION. K12 enqueueKitchenJob fetch-otoritesi genişler(variant+total_cents+attribute+timezone; paket:delivery snapshot/note+planned_payment+customers/phones join); 3 çağıran(orders.ts:586/1000/1134) mevcut context geçer(cerrahi). K13 KAPSAM v5.1: yapılandırılmış çok-satır etiketli adres(v5 tek snapshot string)/Kapıda+kart nüans/modifier SET/multi-dest split/KDS/₺ glyph/marş(kavram yok). Alternatifler RED: tek-yerleşim/planned_payment v5.1-kilit(veri VAR)/canlı-address-join(snapshot drift)/sanitize-encode'a-göm(throw-kontrat+geniş)/UTC-slice(yanlış saat)/MUTFAK-etiket-tut(işlevsiz). Sonuç(−): kitchen-receipt.ts+test yeniden yaz+enqueue fetch genişler+bill tarih swap; PAKET MÜŞTERİ PII+ADRES basılır(kurye zorunlu, print_jobs.meta PII-safe kalır bytesBase64 hariç, retention KVKK)→security-reviewer ZORUNLU; sanitize her alanda(unutulan→throw riski). DoD: sanitizeForCP857+formatReceiptDateTime helper+unit · kitchen-receipt render iki-layout · enqueue-kitchen fetch+placeholder fix · enqueue-bill helper swap(veya ayrı-madde onay) · test yeniden yaz(11 senaryo A/B/müşterisiz/not-BÜYÜK/attribute/em-dash-throw-yok/kontrol-strip/taşma/yerel-saat/CP857-Türkçe/ilk-bayt 0x1b40741d) · MIGRATION-yok-doğrula · security-reviewer · i18n-gate-YOK(server-render TR) · hci JP80H spooler 2-layout kağıt smoke[USER] · deploy API-only(agent/MSI/payload değişmez). Bağlı: ADR-004 §7/Amd3/Amd4 · ADR-027 Amd1 · ADR-032 · ADR-013 · ADR-016 §11 · ADR-020 · ADR-024 · Mig017/021/027. Kod-doğrulandı: kitchen-receipt.ts(sanitize yok/em-dash placeholder) · enqueue-kitchen(product_name/qty/note only, variant çekmiyor, '—') · enqueue-bill(formatBillDate UTC-slice, clean() control-strip, attribute read-join paterni) · orders.ts(formatAddressSnapshot:315, takeaway create:444-527 delivery snapshot+planned_payment zorunlu, 3 enqueue call:586/1000/1134) · generated.ts(orders.planned_payment_type:263/delivery_address_snapshot/delivery_note/customer_id nullable · order_items.variant_name_snapshot/total_cents · order_item_attributes.option_name_snapshot · customer_addresses structured address_line/district/neighborhood/address_note · customers.full_name/customer_phones) -->

---

## ADR-004 Amendment 6 — İptal Fişi (Kalem-İptali + Sipariş-İptali → Yalnız Mutfak) + Print-Once Idempotency (reportResult Ack Dayanıklılığı; Çift-Basma Yüzeyi)

- **Durum**: Accepted (2026-07-15, Session 96 — ürün sahibi İlhan röportajı; kararlar KİLİTLİ: kapsam = kalem-iptali + sipariş-iptali fiş basar, hedef = YALNIZ mutfak JP80H TCP, ödeme-void KAPSAM DIŞI, v3-scope-check GEÇTİ. architect taslağı + kod-doğrulanmış v5 akışı + v3 READ-ONLY davranış taraması.)
- **Tarih**: 2026-07-15 (Session 96)
- **İlişki**: **İki bölüm.** **(A) İptal Fişi** — ADR-004 §7 mutfak fişi saf-render (`renderKitchenReceipt` params→bytes) paterni İÇİNDE **yeni kardeş artefakt** (`renderCancelReceipt`); ADR-004 Amd5 (mutfak fişi Adisyo-tarzı redesign) yardımcılarını yeniden kullanır (`sanitizeForCP857` shared-domain, `formatReceiptDateTime` apps/api — **Amd5 CANLI, bu helper'lar mevcut**), Amd3 codepage (ESC t 29), Amd4 spooler transport, ADR-032 `kind='kitchen'` routing DEĞİŞMEZ. **(B) Print-Once** — ADR-004 §A3.4 lazy-reclaim kararının yeniden-değerlendirmesi (reclaim claim-sorgusuna gömülü kalır); Derin Denetim P11-A-01/A-02 (agent `reportResult` ack-kaybı → çift-basma) + P8-ENQ-09 (enqueue çift-tetik) kapatma; S95 #360 backoff/crash-guard üzerine (`reportResult` #360'ta BİLİNÇLİ dokunulmadı → bu ADR'ye bırakıldı).
- **Bağlı ADR'lar**: ADR-004 §7 / §A3.4 / Amd3 / Amd4 / Amd5 · ADR-032 (kind→yazıcı routing) · ADR-013 Amd1 (idempotency; enqueue çift-tetik save-yolunu `if(!replayed)` ile zaten kapatır — cancel-yolu bu ADR'de) · ADR-024 (audit `order_item.voided`/order cancel emit + meta PII-safe) · ADR-023 Amd1 (print_jobs purge KVKK 30g). **Kapsam kilidi:** yeni feature DEĞİL — yalnız iptal fişi + ack dayanıklılığı; KDS-entegrasyonu / QR / sadakat / AZALTMA(miktar) YOK (aşağıda A11).
- **Neden ADR-004 Amendment (yeni ADR değil):** Amd5 emsali kriteri — **yeni server/cross-service runtime kontratı getiren → yeni ADR; getirmeyen → amendment.** (A) mutfak fişi ADR-004 §7 çekirdek artefaktı; iptal fişi onun bir varyantı; **migration/payload-şeması/agent-kontratı/endpoint DEĞİŞMEZ** (kind enum sabit, meta yeni-opsiyonel-key). (B) mevcut agent döngüsünün dayanıklılığını sertleştirir, yeni kontrat yok. İkisi de "davranış tamamlanıyor, runtime kontratı yok" → Amendment (ADR-004 Amd3/4/5 + ADR-013 Amd1 paterni).

### Bağlam

İşletme sahibi Adisyo'da alışık: bir kalem iptal edilince veya adisyon tümden iptal edilince **mutfağa fiziksel "İPTAL" fişi** düşer → mutfak yapmakta olduğu ürünü durdurur / yanlış tabağı çıkarmaz. v5'te bu YOK: iptal yalnız DB'de + audit'te olur, mutfak kağıt görmez. Kullanıcı kararı (2026-07-15): iptal fişi fiziksel bassın; **yalnız mutfak** (kasa'ya iptal fişi yok); **kalem-iptali + sipariş-iptali** kapsamda; **ödeme-void kapsam DIŞI.**

**Ödeme-void notu (çelişki yok):** ADR-033 K8 "void'de fiş yeniden basılmaz" **adisyon/kasa fişinin tekrar basılmamasıydı** (aynı belgenin re-print'i); bu Amendment'ın "iptal fişi" kavramı ondan ayrıdır (mutfağa giden yeni bir iptal-bildirim fişi) ve ödeme-void'i kapsamaz → iki karar çelişmez.

**v3 davranış referansı (READ-ONLY tarama, 2026-07-15 — kanıtlı):**
- v3 kalem-iptalinde mutfağa **"İPTAL"** fişi; miktar-azaltmada **"AZALTMA"** fişi (delta + önceki/yeni adet). Job türü `kitchen_adjustment`, StoreBridge sürerdi. (`D:\dev\restoran-pos-v3\server\services\printJobs.js:13-36`)
- Yalnız mutfağa-GÖNDERİLMİŞ kalemler (`sent/preparing/ready/served`); `new` default basılmaz (config `kitchenAdjustmentIncludeNew` ile açılabilirdi).
- Sipariş-BÜTÜN-iptali ayrı fiş üretmezdi (`autoCancelOrderIfNoActiveItems` toplu UPDATE fiş basmaz, `printJobs.js:326-347`). **v3 kusuru:** siparişi boşaltan SON kalemin fişi `order.status='cancelled'` erken-return guard'ına (`printJobs.js:291`) takılıp BASILMAYABİLİRDİ.
- Şablon: büyük başlık İPTAL/AZALTMA + sipariş türü + `[KITCHEN]` + ÜRÜN/ADET tablosu + not `[...]` + kısa fiş no. (`D:\dev\restoran-pos-v3\store-bridge\printers\renderers.js:748-793`; tetik `orderService.js:785,798-810`)

**v5 mimari gerçekleri (bugünkü kod, doğrulandı):**
- Render TAMAMEN API-side (`print_jobs.payload = { kind, bytesBase64, meta }`; agent salt-transport, bayt basar → içerik agent'a şeffaf). `PrintJobKindSchema = z.enum(['kitchen','bill'])` (`packages/shared-types/src/print-agent.ts:46`).
- ADR-032 routing: agent config `jobKinds` → claim `GET /jobs/next?kind=` tekrarlı param. **Mevcut 2-agent kurulumunda kasa-agent `jobKinds:['bill']`, mutfak-agent `['kitchen']`** (aksi hâlde mutfak bill'i çalardı) → kind bir **YÖNLENDİRME/claim anahtarıdır** (hangi yazıcı), içerik-tipi değil.
- v5'te "mutfağa gönderilmiş" gerçeği: **Kaydet → enqueue-kitchen-job HEMEN basar** (KDS'siz kurulum). Taslak sepet DB'de değil → **DB'ye giren her kalem-batch mutfak fişi görmüştür.**

### Karar — Bölüm A: İptal Fişi (A1–A11)

**A1 — Kapsam: iki iptal fişi türü, ikisi de YALNIZ mutfağa.**
- **(a) Kalem iptali** → `PATCH /orders/:orderId/items/:itemId {status:'cancelled'}` başarıyla **canlı→iptal** geçişinde bir **kalem-iptal fişi** (o kalem). Başlık **"İPTAL"**.
- **(b) Sipariş iptali** → dine-in `PATCH /orders/:id {status:'cancelled'}` (`orders.ts:~1354` targetStatus; repo `cancelOrder` masa boşaltır) **VE** takeaway `POST /orders/:id/cancel` (`orders.ts:894`, stage='preparing' guard) → **TEK "ADİSYON İPTAL" fişi** (kalem-kalem N fiş DEĞİL), o an canlı olan kalemleri listeler.
- Kasa'ya iptal fişi YOK. Ödeme-void iptal fişi üretmez (kapsam dışı).

**A2 — Routing: `kind='kitchen'` + `meta.variant` ayırıcı (SEÇİLDİ). `kind:'cancel'` REDDEDİLDİ.** İptal fişi `print_jobs.payload.kind='kitchen'` ile enqueue edilir; iptal-mi-normal-mi ayrımı `meta.variant: 'item-cancel' | 'order-cancel'` (cancel fişlerinde SET; normal mutfak fişinde ABSENT — geriye uyumlu, enqueue-kitchen-job meta'sı değişmez). **Gerekçe (mimari + cutover):**
  1. **kind = yönlendirme anahtarıdır** (ADR-032: kind→yazıcı), içerik-tipi değil. İptal fişinin gideceği yer **mutfak yazıcısıdır** → `kind='kitchen'` routing-DOĞRU, semantik hile değil.
  2. **Kurulu-exe cutover riski SIFIR (S89 "kurulu exe eski kalır" dersi):** mutfak-agent `jobKinds:['kitchen']` bu işi doğal claim eder (config değişmez); eski/kurulu exe `kind='kitchen'`'i `PrintJobKindSchema=['kitchen','bill']`'e karşı parse eder → **GEÇER**; `meta.variant` YENİ key → **Zod object varsayılanı bilinmeyen key'i STRIP eder (reddetmez)** → eski exe güvenle yok sayar. **YENİ EXE / MSI / config değişikliği GEREKMEZ.**
  3. **Gözlemlenebilirlik korunur:** backend `meta.variant`'ı sorgular/ayırır; agent hiç okumaz (opaque; `bytesBase64` basar).
  4. **KDS ayrımı MOOT** — KDS kapsam dışı (S86 kararı "KDS yok").
- **REDDEDİLEN `kind:'cancel'`:** (a) mutfak-agent `jobKinds:['kitchen']` **'cancel'i claim ETMEZDİ** → dükkan-PC'de canlı config değişikliği + `kind` enum'ı içeren YENİ exe deploy'u ŞART; aksi hâlde iptal fişi sessizce basılmaz (yoğun saatte iş-akışı defekti, öncelik #3 ihlali) + unclaimed job reclaim-döngüsünde birikebilir. (b) S95 #360 exe (deploy kuyruğunda) sertleştirmeydi, enum DEĞİŞTİRMEDİ → "birleşik cutover" bedava değil, ayrı enum-bump+rebuild ister. (c) kind=routing-anahtarı çerçevesi semantik-saflık argümanını zayıflatır. Temiz-semantik kazancı, canlı-donanım cutover riskini haklı çıkarmaz.

**A3 — Şablon: yeni saf-render `renderCancelReceipt(params): Uint8Array` (yeni dosya, kitchen-receipt.ts genişletmesi DEĞİL).** ADR-004 §7 saf-fonksiyon kontratı (params→bytes; IO/clock/random yok). Yeni dosya gerekçesi: `kitchen-receipt.ts` Amd5'ten sonra 2-layout karmaşık; iptal fişi ayrı bir artefakt (kendi başlık/fiyatsız/kalem-listesi semantiği) → ayrı dosya = net test + canlı mutfak fişine regresyon-sıfır. **Paylaşılan yardımcıları yeniden kullanır:** `receipt-layout.ts` 48-kolon (`twoCol`/`centerLabel`), `sanitizeForCP857` (Amd5 K10, shared-domain), `formatReceiptDateTime` (Amd5 K9), `CODEPAGE_CP857` (ESC t 29, Amd3). İçerik:
  - **Başlık:** çift-genişlik/yükseklik **"İPTAL"** (kalem) / **"ADİSYON İPTAL"** (sipariş) — mutfak seslenişi için büyük punto.
  - **Kimlik:** yerel tarih-saat (`formatReceiptDateTime`, tenant timezone) · `order_no` · **Bölge | Masa N** (dine_in, `area_name_snapshot`+`table_code_snapshot`) VEYA **PAKET** (takeaway) · garson (snapshot).
  - Ayraç (ASCII `-`×48).
  - **Kalem(ler):** ÜRÜN (sol) + ADET (sağ) + varsa `variant_name_snapshot` ("2 Tam"); kalem-iptalinde tek kalem, sipariş-iptalinde canlı kalem listesi. **FİYAT YOK** (mutfak fişi konvansiyonu). Not varsa BÜYÜK-bold ayrı satır (Amd5 K5 paritesi). Attribute varsa `[opt,opt]` (Amd5 K6).
  - Ayraç + ortada `- <order_no> -`.
  - Cut.
  - **İşletme başlığı YOK, "MUTFAK" etiketi YOK, MÜŞTERİ/ADRES/PII YOK** (A8).

**A4 — v5 sadeleştirme: kaydedilmiş kalemin iptali = HER ZAMAN fiş (v3'ün `new`-hariç kuralının v5 karşılığı YOK).** Gerekçe: v5 KDS'siz kurulumda Kaydet → enqueue-kitchen-job HEMEN basar → **DB'ye giren her kalem mutfak fişi görmüştür**; taslak sepet DB'de olmadığından "basılmamış-kaydedilmiş kalem" durumu v5'te oluşmaz. Dolayısıyla `order_items.status` 'new' olsa bile o kalem basılmıştır → iptalinde iptal fişi basılır. **Implementer-teyit:** kalem status yaşam-döngüsünü doğrula (Kaydet-anında enqueue kesin mi); eğer v5'te gerçekten "kaydedildi ama mutfağa hiç basılmadı" bir durum varsa (ör. KDS-varyantı ileride), o zaman v3'ün status-gate'i geri gelir — MVP (KDS'siz) için basitleştirme geçerli.

**A5 — Sipariş iptali TEK fiş + doğal dedup (v3 kusuru düzeltilir).** Sipariş-iptali `o an canlı (status ≠ cancelled) kalemleri` tek "ADİSYON İPTAL" fişinde listeler. **Kural:** order-cancel fişi **yalnız ≥1 canlı kalem varsa** basılır. Bu tek kural iki şeyi çözer: (a) v3'ün "boşaltan son kalem basılmayabilir" kusuru — canlı kalemli explicit iptal her zaman basar; (b) **kalem-iptali kaskadıyla auto-order-cancel dedup'u** — eğer son canlı kalemin kalem-iptali order'ı otomatik iptal ederse, o kalem ZATEN kalem-iptal fişini aldı; order-cancel anında canlı kalem 0 → order-cancel fişi basılmaz (çift-fiş yok). **Implementer-teyit:** v5'te `autoCancelOrderIfNoActiveItems` muadili var mı; varsa bu guard onu kapsar; yoksa explicit-iptal yolu yeterli.

**A6 — enqueue dedup (canlı→iptal geçişi):** kalem-iptal fişi **yalnız kalem gerçekten canlı→cancelled geçtiğinde** enqueue edilir (repo geçiş-olup-olmadığını döndürür; zaten-iptal kalemin re-PATCH'i İKİNCİ fiş üretmez). order-cancel için: order gerçekten canlı→cancelled geçti + ≥1 canlı kalem vardı. Bu, Part B P8-ENQ-09 (enqueue çift-tetik) yüzeyini cancel-yolunda sınırlar (save-yolu ADR-013 Amd1 `if(!replayed)` ile zaten kapalı).

**A7 — enqueue hook: yeni `enqueueCancelKitchenJob({ orderId, itemId?, variant })`** (`apps/api/src/print/enqueue-cancel-job.ts`, enqueue-kitchen-job fetch paterni). Order + kalem(ler) snapshot (`product_name`/`quantity`/`variant_name_snapshot`/`note`/attribute read-join) + area/table snapshot + garson + `order_no` + `order_type` + `tenant_settings.timezone` çeker; `renderCancelReceipt` çağırır; `print_jobs`'a `kind='kitchen'` + `meta.variant` ile enqueue. 3 route hook (A1): (a) PATCH item status→'cancelled' (repo `updateItemTx`, ADR-024 tx-variant deseni; `order_item.voided` audit zaten emit); (b) PATCH order status→'cancelled' dine_in (repo `cancelOrder`); (c) POST takeaway cancel. **Sipariş-iptali fişi için canlı-kalem listesi cancel-tx anında/hemen-sonrasında doğru snapshot'la çekilir.**

**A8 — PII/güvenlik: iptal fişi müşteri PII TAŞIMAZ (Amd5'ten hafiftir).** Fiş yalnız ürün adı + adet + masa/PAKET etiketi + garson içerir; **müşteri adı/telefon/adres BASMAZ** — mutfak yalnız "bu ürünleri yapma" bilgisine ihtiyaç duyar (Amd5'in kurye-fişindeki adres bloğu burada YOK, takeaway iptalinde bile). `print_jobs.meta` PII-safe kalır (yalnız `orderId`/`orderNo`/`actor`/`variant`/`itemCount`; müşteri META'ya girmez). Kontrol-baytı enjeksiyonu `sanitizeForCP857` ile kapalı (Amd5 K10). **security-reviewer: hafif** (kağıtta müşteri PII yok).

**A9 — DOKUNULMAZ kontratlar.** `PrintJobKindSchema = ['kitchen','bill']` DEĞİŞMEZ (A2). `AgentConfigSchema` / `jobKinds` / claim endpoint / payload şekli DEĞİŞMEZ. Mutfak codepage ESC t 29 (Amd3) + spooler (Amd4) + ADR-032 `kind='kitchen'` routing DEĞİŞMEZ. **YENİ MIGRATION YOK** (`meta` JSONB; `variant` yeni opsiyonel meta-key, DB şema değişikliği değil). `renderKitchenReceipt` (Amd5) DOKUNULMAZ.

**A10 — i18n gate UYGULANMAZ (server-render ESC/POS sabit Türkçe).** "İPTAL"/"ADİSYON İPTAL"/"ÜRÜN"/"ADET"/"PAKET" fiş sabitleri (ADR-004 + Amd5 emsali); **turkish-ux-reviewer fiş-metni incelemesi DoD'a zorunlu.**

**A11 — Kapsam kilidi (v5.1+):** **AZALTMA (miktar-azaltma fişi)** — kullanıcının kilitli kapsamı "kalem-iptali + sipariş-iptali"dir, miktar-azaltma DEĞİL → **bu Amendment DIŞI.** Implementer, v5'te kaydedilmiş kalemde miktar-azaltma mutation'ı (quantity-down PATCH) var mı işaretler: **YOKSA** AZALTMA anlamsız (v5.1'e); **VARSA** dahi bu Amendment'a eklenmez (kapsam kilidi) → v5.1 backlog'a "AZALTMA fişi (variant='item-reduce', delta+önceki/yeni adet)" olarak yazılır. Ayrıca kilitli: kasa iptal fişi · KDS iptal event'i · multi-dest cancel split · QR/sadakat. Mevcut kilitler sürer.

### Karar — Bölüm B: Print-Once Idempotency (B1–B5)

**Kök neden (Derin Denetim P11-A-01/A-02):** agent `reportResult` fetch'i try/catch'siz + main `pollOnce` sarmasız → başarılı fiziksel baskıdan SONRA transient ağ-hatası/crash'te başarı-ack'i KAYBOLUR → job 'claimed' kalır → backend `RECLAIM_STALE_SECONDS` sonrası reclaim eder → **AYNI FİŞ İKİNCİ KEZ BASILIR** (kağıt-etkili, geri alınamaz). Fiziksel yan-etki (kağıt) ack ile transactional DEĞİL → **tam exactly-once imkânsız**; hedef çift-basma penceresini minimize etmek.

**B1 — At-least-once KORUNUR; reclaim KALIR (§A3.4 yeniden-değerlendirme sonucu).** Mutfak fişi için **basmama > çift-basma** (kaçırılan mutfak fişi = kaçırılan yemek; israf-kağıttan kötü). Reclaim mekanizması (claim-sorgusuna gömülü lazy-reclaim, `feedback_print_resilience_lazy_reclaim` dersi) tam da genuine ack-kaybında at-least-once garantisi için var → **DOĞRU, KALIR.** "attempts>0'da re-print'i reddet" (at-most-once) **REDDEDİLDİ** — agent önceki denemenin gerçekten basıp basmadığını bilemez (lost-ack belirsizliği); reddetmek genuine-fail'i asla-basmama'ya çevirir (mutfak siparişi hiç görmez).

**B2 — Tier 1 (ZORUNLU, hemen uygulanabilir): `reportResult` try/catch + sınırlı in-process retry (backoff).** P11-A-01 baskın nedeni "fetch try/catch'siz". Fix: `reportResult`'ı try/catch'e al; başarısızlıkta S95 #360 backoff'uyla in-process tekrar dene (başarı veya bütçe-bitene kadar); `pollOnce` ack-yolu dahil TAM guard'lı (döngü ack-hatasından ÖLMEZ — #360 döngüyü sardı, ack yolunu bu ADR tamamlar). Bu, **çift-basmanın baskın nedenini** (başarılı-baskı-sonrası geçici ack-kaybı) disk-state olmadan, at-least-once feda etmeden kapatır. (Genuine crash-before-print → ack hiç kuyruğa girmez → reclaim doğru şekilde yeniden basar.)

**B3 — reclaim penceresi koordinasyonu.** `RECLAIM_STALE_SECONDS` **Tier-1 ack-retry bütçesini AŞMALI** (marjla) → basılmış-ama-ack-gecikmiş job retry ortasında reclaim edilmesin. Implementer mevcut `RECLAIM_STALE_SECONDS` vs ack-retry bütçesini doğrular; gerekirse config ayarlar (kod-kırılgan değil). Lazy-reclaim tasarımı KALIR; yalnız ack güvenilirliği artar.

**B4 — Tier 2 (ERTELENDİ, kanıt gelene kadar): disk-kalıcı bekleyen-ack (crash-arası).** Kalan pencere (kağıt-çıktı ile ack-persist arasındaki minik crash) durable ack-state olmadan indirgenemez. Tek restoran için nadir. **Karar: disk-durable ack ERTELE**; yalnız saha kanıtı crash-in-gap çift-basma gösterirse yeniden değerlendir. Gerekçe: kapsam kilidi + "yamala değil çıkar"/aşırı-mühendislik-yok + Tier 1 baskın vakayı kapatır. Kabul edilen kalıntı olarak belgelenir. (`attempts` kolonu / backend "rendered-once" işareti de REDDEDİLDİ — B1 belirsizliğiyle at-least-once'ı kırar.)

**B5 — Enqueue çift-tetik (P8-ENQ-09).** Save-yolu ADR-013 Amd1 (`if(!replayed)`) ile zaten kapalı. Cancel-yolu bu Amendment A6 (canlı→iptal geçiş-guard'ı) ile kapanır. İptal fişi YENİ bir enqueue yüzeyi eklediğinden (çift-basma yüzeyini büyütür) Part A ile Part B'nin birlikte karara bağlanması bundan; A6 + B2 birlikte cancel-fişi çift-basma riskini sınırlar.

### Uygulama bölünmesi + deploy notları

- **Part A = API-only, YENİ EXE GEREKMEZ.** Değişen: `apps/api` (render + enqueue + 3 route hook) + `packages/shared-types` (meta `variant` opsiyonel key). MIGRATION YOK. `kind='kitchen'` + `meta.variant`(strip'lenir) → kurulu mutfak/kasa exe DEĞİŞMEZ, config DEĞİŞMEZ. **Implementer ZORUNLU teyit:** agent'ın claim-yanıtı meta'yı agent'a hiç iletmiyor VEYA meta şeması `.strict()` DEĞİL (bilinmeyen key strip) → eski exe güvenli. `shared-types` dist build ŞART (prod; stale-dist dersi). Deploy = lokal `git push prod` + PM2 reload.
- **Part B = agent kod değişikliği → YENİ EXE.** `apps/print-agent` (reportResult retry) → mutfak+kasa exe redeploy (S89 cutover: kurulu exe eski kalır → yeni exe deploy + nssm env + config BOM'suz). S95 #360 exe kuyruğuyla BİRLİKTE gidebilir (backoff'u yeniden kullanır). **Part A ve Part B bağımsız merge/deploy edilebilir** (A exe istemez, B API istemez).

### Değerlendirilen alternatifler (reddedilenler — özet)

- **(A2) `kind:'cancel'` yeni enum:** RED — mutfak-agent `jobKinds:['kitchen']` claim etmez → canlı config + yeni-enum-exe ŞART (cutover breakage / unclaimed-birikim); #360 exe enum içermez ("birleşik cutover" bedava değil); kind=routing-anahtarı çerçevesinde semantik-saflık zayıf. `meta.variant` (strip-safe) daha güvenli.
- **(A3) kitchen-receipt.ts'i genişlet:** RED — Amd5 sonrası 2-layout karmaşık; iptal ayrı artefakt; ayrı dosya = regresyon-sıfır + net test.
- **(A5) kalem-kalem N iptal fişi (sipariş iptalinde):** RED — mutfağa gürültü; TEK "ADİSYON İPTAL" + canlı-kalem listesi + ≥1-canlı-kalem guard'ı hem v3 kusurunu hem auto-cancel dedup'unu çözer.
- **(A8) iptal fişinde müşteri/adres bas (takeaway):** RED — mutfak iptalinde adres gereksiz (kurye teslim etmiyor, iptal); KVKK kağıt-PII yüzeyi büyütmez.
- **(B1) `attempts>0`'da re-print reddi (at-most-once) / backend "rendered-once" işareti:** RED — lost-ack belirsizliği; genuine-fail'i asla-basmama'ya çevirir (kaçırılan mutfak fişi > israf).
- **(B4) disk-durable ack'i şimdi yap:** ERTELE (RED değil) — tek restoran nadir crash-in-gap; Tier 1 baskın vakayı kapatır; kapsam kilidi.

### Sonuçlar

- (+) Mutfak iptalde fiziksel "İPTAL"/"ADİSYON İPTAL" fişi görür (Adisyo paritesi; yanlış tabak/israf malzeme önlenir) — kullanıcı operasyonel ihtiyacı karşılanır.
- (+) **Cutover riski SIFIR (Part A):** `kind='kitchen'` + strip-safe `meta.variant` → kurulu exe/config/MSI DEĞİŞMEZ, YENİ MIGRATION YOK (DB riski sıfır, ADR-031 K12 CONCURRENTLY-gate tetiklenmez).
- (+) v3 "son kalem basılmayabilir" kusuru + auto-cancel çift-fiş düzeltilir (A5 tek guard).
- (+) **Çift-basma baskın nedeni kapanır (Part B Tier 1)** — P11-A-01/A-02 HIGH bulgu adreslenir, at-least-once feda edilmeden; iptal fişinin büyüttüğü çift-basma yüzeyi A6+B2 ile sınırlanır.
- (+) `renderKitchenReceipt` + codepage + spooler + ADR-032 routing + agent kontratı DOKUNULMAZ (izole değişim).
- (−) Yeni `cancel-receipt.ts` + `enqueue-cancel-job.ts` + 3 route hook + `cancel-receipt.test.ts` + enqueue-integration test (apps/api yüzeyi büyür).
- (−) Part B yeni exe → agent redeploy (cutover disiplini); Tier 2 ertelendi → crash-in-gap kalıntı çift-basma nadir de olsa sürer (kabul, belgeli).
- (−) `meta.variant`'ın agent tarafından güvenle yok sayıldığı **implementer-teyide** bağlı (claim yanıt-şekli / meta strict-değil); teyit edilmezse Part A'nın "exe-siz" iddiası zayıflar.

### Definition of Done (implementer — bu Amendment Accepted olduktan SONRA)

- [ ] `apps/api/src/print/templates/cancel-receipt.ts` (YENİ): `renderCancelReceipt(params): Uint8Array` saf-render (A3) — "İPTAL"/"ADİSYON İPTAL" çift-boyut başlık, kimlik (yerel saat/order_no/Bölge|Masa|PAKET/garson), fiyatsız kalem tablosu (variant snapshot + not BÜYÜK-bold + `[opt,opt]`), footer `- order_no -`, cut; `sanitizeForCP857`/`formatReceiptDateTime`/`receipt-layout` 48-kolon/`CODEPAGE_CP857` (ESC t 29) yeniden-kullanım; İşletme-başlığı/"MUTFAK"/PII YOK.
- [ ] `apps/api/src/print/enqueue-cancel-job.ts` (YENİ): `enqueueCancelKitchenJob({orderId,itemId?,variant})` (A7) — snapshot+attribute+timezone fetch (enqueue-kitchen paterni); `kind='kitchen'` + `meta.variant` ('item-cancel'|'order-cancel'); meta PII-safe (A8).
- [ ] `apps/api/src/routes/orders.ts`: 3 hook (A1/A7) — (a) PATCH item→cancelled (canlı→iptal geçiş-guard A6); (b) PATCH order→cancelled dine_in (≥1 canlı kalem A5); (c) POST takeaway cancel (≥1 canlı kalem). Yalnız whitelist satır (cerrahi).
- [ ] `packages/shared-types/src/print-agent.ts`: `meta` şemasına `variant?: z.enum(['item-cancel','order-cancel'])` (opsiyonel; **`PrintJobKindSchema` enum DEĞİŞMEZ** — `['kitchen','bill']`); codegen doğrula (`git diff generated.ts`). **Agent meta-parse strict-değil VEYA meta agent'a iletilmiyor TEYİT** (A2/deploy).
- [ ] `apps/print-agent/src/index.ts` (Part B, AYRI PR olabilir): `reportResult` try/catch + sınırlı backoff-retry (B2); `pollOnce` ack-yolu tam guard; `RECLAIM_STALE_SECONDS` vs ack-bütçe koordinasyonu doğrula (B3). Tier 2 (disk-ack) UYGULANMAZ (B4 ertelendi).
- [ ] `cancel-receipt.test.ts` (render; fix'siz-kırmızı önce): item-cancel "İPTAL" / order-cancel "ADİSYON İPTAL" başlık · dine_in Bölge|Masa / takeaway PAKET · kalem+variant+not(BÜYÜK)+attribute · fiyat YOK · müşteri PII YOK · yerel saat `dd.MM.yyyy HH:mm:ss` · CP857 Türkçe (Ğ=0xA6/ğ=0xA7) · ilk baytlar RESET+ESC t 29 `[0x1b,0x40,0x1b,0x74,0x1d]` · sanitize (kontrol-bayt strip, em-dash throw-yok).
- [ ] enqueue-integration test: item-cancel PATCH → 1 job `kind='kitchen'` `meta.variant='item-cancel'`; order-cancel → 1 job canlı-kalem-listeli; **zaten-iptal kalemin re-PATCH'i → İKİNCİ job YOK** (A6 dedup); order-cancel 0-canlı-kalem → job YOK (A5 dedup). Part B: `reportResult` transient-fail → retried, çift-claim YOK; ack-hatası döngüyü öldürmez. Lokal `pos_test` DB.
- [ ] YENİ MIGRATION YOK — doğrula (A9).
- [ ] **turkish-ux-reviewer** fiş-metni (A10) + **security-reviewer** (A8: ürün adı/masa var, müşteri PII yok; meta PII-safe; sanitize kontrol-baytı; purge KVKK 30g mevcut).
- [ ] i18n-gate UYGULANMAZ (server-render TR sabitler, A10 emsali).
- [ ] **hci: fiziksel çıktı [USER, JP80H mutfak, spooler] kağıt smoke** — İPTAL (kalem) + ADİSYON İPTAL (sipariş, dine_in+takeaway); Türkçe karakter + hizalama + kesme.
- [ ] Deploy: **Part A API-only** (apps/api + shared-types dist build ŞART; MIGRATION/exe/MSI/config DEĞİŞMEZ; `git push prod`+PM2 reload); **Part B yeni exe** → mutfak+kasa redeploy (nssm env + config BOM'suz; #360 kuyruğuyla birlikte). Bağımsız merge/deploy.
- [ ] `any` yok; strict geçer; integer kuruş (para-alanı fişte yok zaten); cerrahi (yalnız whitelist); tam-suite + CI yeşil.

<!-- ADR-004 Amendment 6 ACCEPTED (2026-07-15, Session 96) — İPTAL FİŞİ + PRINT-ONCE IDEMPOTENCY. İKİ BÖLÜM. Durum Accepted (İlhan röportajı KİLİTLİ: kapsam=kalem-iptali+sipariş-iptali basar, hedef=YALNIZ mutfak JP80H TCP, ödeme-void KAPSAM DIŞI [ADR-033 K8 çelişki-yok: o adisyon-fişi re-print, bu ayrı kavram], v3-scope GEÇTİ). Yerleşim: ADR-004 §7 saf-render İÇİNDE yeni kardeş artefakt (renderCancelReceipt); Amd5 CANLI helper'ları reuse (sanitizeForCP857/formatReceiptDateTime/receipt-layout 48-kol/CODEPAGE_CP857 ESC-t-29); Amd3/Amd4/ADR-032 DEĞİŞMEZ. Neden Amd: Amd5 kriteri yeni-runtime-kontratı-yok→amendment (migration/payload/agent/endpoint dokunmaz). v3-ref(READ-ONLY 2026-07-15): kalem-iptali→İPTAL, miktar-azaltma→AZALTMA fiş (printJobs.js:13-36 kitchen_adjustment, sent/preparing/ready/served only, new-hariç); sipariş-bütün-iptali ayrı fiş YOK (autoCancel:326-347) + KUSUR son-kalem order.status=cancelled erken-return:291 basılmayabilir; şablon renderers.js:748-793 büyük başlık+[KITCHEN]+ÜRÜN/ADET+not[..]+kısa-no. v5-gerçek: render API-side payload{kind,bytesBase64,meta} agent-salt-transport; PrintJobKindSchema z.enum['kitchen','bill'] print-agent.ts:46; ADR-032 kind=YÖNLENDİRME-anahtarı(kasa jobKinds['bill'] mutfak['kitchen']); Kaydet→enqueue-kitchen HEMEN basar KDS'siz→DB'deki her kalem mutfak-fişi-görmüş. BÖLÜM-A KARARLAR: A1 iki fiş türü yalnız-mutfak: (a)kalem PATCH items/:itemId{cancelled} canlı→iptal→İPTAL fişi; (b)sipariş dine_in PATCH orders/:id{cancelled}(~1354 cancelOrder masa-boşalt)+takeaway POST /cancel(894 stage=preparing)→TEK ADİSYON İPTAL canlı-kalem-listeli; kasa-iptal YOK ödeme-void YOK. A2 ROUTING kind='kitchen'+meta.variant('item-cancel'|'order-cancel' SET; normal ABSENT) SEÇİLDİ, kind:'cancel' REDDEDİLDİ: kind=routing-anahtarı(mutfağa gider→kitchen doğru); cutover-SIFIR(kurulu-exe kind='kitchen' parse GEÇER + meta.variant YENİ-key Zod-default STRIP→eski-exe güvenle-yoksayar; yeni-exe/MSI/config GEREKMEZ); gözlemlenebilirlik backend meta.variant(agent-opaque); KDS-moot(kapsam-dışı). kind:'cancel' RED: mutfak-agent jobKinds['kitchen'] 'cancel' claim-etmez→canlı-config+enum-exe ŞART(basmama-defekti+unclaimed-birikim), #360-exe enum-değiştirmedi(birleşik-cutover bedava-değil), semantik-saflık zayıf. A3 yeni dosya renderCancelReceipt saf(params→bytes) [kitchen-receipt genişletme DEĞİL, Amd5-sonrası karmaşık→regresyon-sıfır]; KALEM-İPTAL/ADİSYON-İPTAL çift-boyut başlık (impl-notu: v3 salt 'İPTAL' basardı; turkish-ux gate 'KALEM İPTAL' simetrisini önerdi, uygulandı)+kimlik(yerel-saat/order_no/Bölge|Masa|PAKET/garson)+fiyatsız-kalem(variant+not-BÜYÜK-bold+[opt])+footer(- order_no -)+cut; işletme-başlığı/MUTFAK/PII YOK. A4 v5-sadeleştirme: kaydedilmiş-kalem-iptali=HER-ZAMAN-fiş(v3 new-hariç YOK çünkü v5 Kaydet-anında-basar taslak-DB'de-değil); implementer status-lifecycle teyit. A5 sipariş-iptali TEK fiş + guard≥1-canlı-kalem(v3 son-kalem-kusuru + auto-cancel-kaskad dedup ikisini-çözer). A6 enqueue-dedup canlı→iptal-geçişi(zaten-iptal re-PATCH ikinci-fiş-yok; P8-ENQ-09 cancel-yüzey sınır). A7 yeni enqueueCancelKitchenJob (enqueue-kitchen fetch-paterni; snapshot+attribute+timezone); 3-hook. A8 PII: iptal-fişi müşteri-PII TAŞIMAZ(ürün+masa+garson only; adres YOK takeaway'de-bile); meta PII-safe; security-reviewer HAFİF. A9 DOKUNULMAZ: enum['kitchen','bill']/AgentConfig/claim/payload/codepage29/spooler/routing; MIGRATION YOK(meta JSONB variant opsiyonel-key). A10 i18n-gate YOK(server-render TR); turkish-ux ZORUNLU. A11 KAPSAM v5.1: AZALTMA(miktar; kullanıcı-kapsamı-DIŞI kilitli, implementer quantity-down-mutation işaretler ama yine-eklenmez)+kasa-iptal+KDS-event+multi-dest+QR/sadakat. BÖLÜM-B KARARLAR (kök-neden P11-A-01/A-02 reportResult try/catch'siz+pollOnce-sarmasız→ack-kaybı→reclaim→ÇİFT-BASMA; fiziksel-yan-etki-transactional-değil): B1 at-least-once KORUNUR reclaim KALIR(§A3.4 yeniden-değerlendirme; basmama>çift-basma mutfak-fişi; attempts>0-reddi REDDEDİLDİ lost-ack-belirsizliği genuine-fail→asla-basmama). B2 TIER-1 ZORUNLU reportResult try/catch+sınırlı-backoff-retry(#360-reuse)+pollOnce-ack-yolu-tam-guard→baskın-neden disk-state'siz at-least-once-feda-etmeden kapanır. B3 RECLAIM_STALE_SECONDS ack-retry-bütçe AŞMALI(config koordinasyon; lazy-reclaim tasarım KALIR). B4 TIER-2 disk-durable-ack ERTELE(crash-in-gap nadir tek-restoran; Tier1 baskın-kapatır; kapsam-kilidi; attempts-kolon/backend-rendered-once RED). B5 enqueue-çift-tetik: save-yolu ADR-013-Amd1 if(!replayed) kapalı, cancel-yolu A6 kapalı; iptal-fişi yüzey-büyüttüğü-için A+B birlikte. UYGULAMA-BÖLÜNMESİ: Part-A API-only(apps/api render+enqueue+3-hook + shared-types meta.variant; YENİ-EXE/MSI/config/MIGRATION YOK; kind='kitchen'+meta-strip; shared-types-dist-build ŞART; teyit: claim-yanıt-meta-iletmiyor VEYA meta-schema-.strict-değil); Part-B agent-kod→YENİ-EXE(mutfak+kasa redeploy S89-cutover nssm-env+config-BOM'suz; #360-kuyruğuyla). A/B bağımsız-merge/deploy. Alternatifler-RED: kind:'cancel'(cutover)/kitchen-genişlet(regresyon)/N-fiş(gürültü)/takeaway-adres(PII)/at-most-once(basmama)/disk-ack-şimdi(ertele). Sonuç(−): yeni cancel-receipt.ts+enqueue-cancel-job.ts+3-hook+2-test; Part-B yeni-exe; Tier2-ertelendi kalıntı-nadir; meta-strip agent-teyide-bağlı. DoD: cancel-receipt render(fix'siz-kırmızı 10-assert İPTAL/ADİSYON-İPTAL/Bölge-Masa-PAKET/variant-not-BÜYÜK-attribute/fiyat-yok/PII-yok/yerel-saat/CP857-Ğ0xA6ğ0xA7/ilk-bayt-0x1b40741d/sanitize)+enqueue-integration(item-cancel-1job/order-cancel-canlı-liste/re-PATCH-dedup/0-kalem-dedup + Part-B reportResult-retry-çift-claim-yok, pos_test)+shared-types-meta.variant-codegen+print-agent-reportResult-guard(ayrı-PR)+MIGRATION-yok-doğrula+turkish-ux+security-reviewer(hafif PII-yok)+i18n-gate-YOK+hci JP80H-spooler kağıt-smoke[USER]+deploy(A API-only / B yeni-exe bağımsız)+any-yok/strict/cerrahi/tam-suite+CI. Bağlı: ADR-004 §7/§A3.4/Amd3/Amd4/Amd5 · ADR-032 · ADR-013 Amd1 · ADR-024 · ADR-023 Amd1. Kod-doğrulandı: print-agent.ts:46(kind enum) · enqueue-kitchen/bill-job(payload kind/bytesBase64/meta render API-side) · routes/print-jobs.ts:228+print-agent/src/index.ts:257-266(jobKinds claim) · orders.ts(~1354 dine_in cancel/894 takeaway cancel/PATCH items) · Amd5(sanitizeForCP857/formatReceiptDateTime/receipt-layout CANLI). İptal-fişi-planı memory (project_iptal_fisi_plan: FAZ3-4-sonrası, print-once-ailesiyle-birlikte) ile hizalı. -->

---

## ADR-004 Amendment 7 — Fiş Tipografisi: ESC/POS Boyut/Bold/Koyuluk Primitifleri + 3-Kademe Hiyerarşi (Dengeli + Koyu)

- **Durum**: Accepted (2026-07-19 — ürün sahibi İlhan şikayeti + kararı: "fişlerimiz hâlâ kalitesiz — yazı boyutları ve baskılar çok küçük, daha kalın olması lazım"; iki seçenek [DENGELİ+KOYU / AGRESİF-her-şey-büyük] sunuldu, **DENGELİ+KOYU seçildi**. Kök-neden kod-denetimiyle doğrulandı: `esc-pos.ts` primitif eksikliği + gövde tek-boy/bold'suz.)
- **Tarih**: 2026-07-19
- **Fiziksel DoD**: ✅ **KAPANDI (2026-07-20)** — dükkan-PC'de kağıt-smoke: 3 fiş (kasa adisyon + mutfak sipariş + mutfak KALEM İPTAL) gerçek şablon-render'ıyla prod `print_jobs`'a kuyruklandı → üçü de `success` / `attempts=0` (ilk denemede), İlhan kağıt üzerinde onayladı: üst-bilgi bloğu büyük+kalın, köşeli-parantez özellikler okunur, Türkçe (İ/ş/ı/ğ/ç/ö/ü) temiz, hizalama korunmuş. **NOT:** fişler Amd9 ile **raster**'a taşındığı için bu Amendment'in *text-mode* tipografisi SUPERSEDED (`esc-pos.ts` primitifleri KALIR) — kağıtta doğrulanan 3-kademe "dengeli+koyu" hiyerarşisi raster'da font-size/weight ile korunuyor. Son punto ayarı: PR #401 (üst-bilgi `meta` 22→26, `small` 20→24 + meta satırları bold).
- **İlişki**: ADR-004 §7 (fiş saf-render params→bytes) + ESC/POS komut katmanı `packages/shared-domain/src/printer/esc-pos.ts` (encoding'den bağımsız boyut/bold komutları) genişletmesi. Üç şablon paylaşır (`esc-pos.ts` + `receipt-layout.ts` 48-kolon helper'ları — `twoCol`/`threeCol`/`moneyTL`): **bill-receipt.ts** (adisyon/kasa — ADR-027 Amd1, ESC t 61 CP857, kasa POS-80 spooler-RAW Amd4) · **kitchen-receipt.ts** (mutfak — ADR-004 Amd5, ESC t 29 JP80H) · **cancel-receipt.ts** (iptal — ADR-004 Amd6). Bağlı: Amd3 (codepage seçici — boyut komutları encoding'den BAĞIMSIZ, Türkçe-güvenli), Amd4 (spooler transport — byte-taşır, DEĞİŞMEZ), Amd5/Amd6 (mevcut şablonlar). Kapsam: `apps/api/src/print/templates/*` + `packages/shared-domain/src/printer/esc-pos.ts` (+ `shared-domain` test).
- **Neden ADR-004 Amendment (yeni ADR değil):** Amd5/6 kriteri — yeni server/cross-service runtime kontratı getiren → yeni ADR; getirmeyen → amendment. Bu iş **yeni özellik DEĞİL**, mevcut fiş çıktısının kalite/okunabilirlik düzeltmesidir (v3/Adisyo paritesi; kaliteli fiş zaten beklenen çıktıydı). ESC/POS boyut/koyuluk hiçbir ADR'de bilinçli kararlaştırılmamıştı (esc-pos.ts yalnız ESC ! tanımlar) → bu Amendment o boşluğu kapatır. Migration/payload-şeması/agent-kontratı/endpoint DEĞİŞMEZ; print-agent salt-transport → **exe DEĞİŞMEZ**, normal API-deploy (shared-domain src'den çözülür + pm2 restart).

### Bağlam

**Kullanıcı şikayeti (İlhan, 2026-07-19):** "fişlerimiz hâlâ kalitesiz — yazı boyutları ve baskılar çok küçük, daha kalın olması lazım."

**Kök-neden (kod-denetimi, doğrulandı):** ESC/POS komut katmanı `packages/shared-domain/src/printer/esc-pos.ts` yalnız **`printMode()` = ESC !** (`0x1B 0x21 n`; bold-bit `0x08` + doubleHeight `0x10` + doubleWidth `0x20`) tanımlar → tavan **2×** + zayıf-emphasize. **TANIMLI DEĞİL:** `GS !` (`0x1D 0x21 n`, 3×–8× büyütme), `ESC E` (`0x1B 0x45 n`, gerçek bold/emphasized), `ESC G` (`0x1B 0x47 n`, double-strike/koyuluk). Sonuç: yalnız 3–4 banner satırı 2× kullanıyor; **tüm gövde (ürünler + meta + ödemeler) tek-boy Font A**, adisyon fişinde ürünler bold bile değil; koyulaştırma (double-strike) hiç yok → "küçük/ince" his.

**Şablon-bazında mevcut durum (kod-doğrulanmış):**
- `bill-receipt.ts` (adisyon/kasa; ADR-027 Amd1): Header L143 & AFİYET L204 = `0x38` (ESC ! = bold+dblH+dblW → 2×2 bold); **TUTAR L186 = `0x18`** (bold+dblH, **dblW YOK**); date/AdisyonNo/garson/masa/kanal + TÜM ürün satırları L170-173 + modifier L176 + not L179 + ödeme dökümü L193-198 = **tek-boy, ürünler bold DEĞİL**.
- `kitchen-receipt.ts` (mutfak; ADR-004 Amd5, 2 layout): ürün-adı+adet **bold-ama-1×**; yalnız `- order_no -` callout 2×.
- `cancel-receipt.ts` (iptal; ADR-004 Amd6): başlık + order_no 2×; iptal-edilen ürün **bold-1×**.

**Encoding bağımsızlığı (Türkçe-güvenlik):** Boyut/bold/koyuluk komutları encoding'den BAĞIMSIZ (esc-pos.ts:4 "do NOT touch encoding") → büyütme CP857 glyph'ini ölçekler; İ/ş/ı/ğ bozulmaz.

**Araştırma (Adisyo/Square/Toast standardı):** kaliteli fiş = 3-kademe hiyerarşi (büyük başlık / kalın gövde / vurgulu TOPLAM) + koyu baskı. "Her şey aynı küçük punto" = ucuz görünüm. 80mm Font A = 48 kolon; **çift-genişlikte 24 kolona iner** (o satırın hizalama matematiği 24'e göre). Reset disiplini: her büyütülmüş/farklı-boy satırdan sonra sıfırla.

**Kullanıcı kararı (2026-07-19): DENGELİ + KOYU** (AGRESİF/her-şey-büyük reddedildi — kolon-matematiği korunur, gövde büyümez, yalnız bold+koyuluk + seçili başlıklar büyük kalır).

### Kararlar (K1–K6)

**K1 — ESC/POS primitif genişletmesi (`esc-pos.ts`).** Yeni builder'lar eklenir: **`ESC E` bold** (`0x1B 0x45 n`; n=1 aç / 0 kapa), **`ESC G` double-strike** (`0x1B 0x47 n`; koyuluk), **`GS !` size** (`0x1D 0x21 n`; yüksek-nibble=genişlik, düşük-nibble=yükseklik → `0x00`=1×, `0x01`=çift-yükseklik, `0x11`=2×2). Mevcut `printMode` (ESC !) **KALIR** (geri-uyum; header/TUTAR onu kullanmaya devam eder). **Reset yardımcısı:** boyut+bold+double-strike'ı tek çağrıda sıfırlayan helper (satır-sonu disiplini). Saf-fonksiyon kontratı (byte üretir, IO/clock/random yok) korunur.

**K2 — KOYULUK varsayılan-açık (double-strike).** TÜM fişlerde `ESC G 1` baştan (ESC @ init sonrası) açılır → tüm baskı belirgin koyu. Bold ile birlikte en koyu. Gerekçe: kullanıcının "daha kalın" şikayeti asıl **koyuluk** talebidir; double-strike bunun doğrudan çözümü (kafa aynı noktaya iki kez vurur → daha koyu, **boyut değişmez → kolon korunur**).

**K3 — 3-kademe tipografi haritası (DENGELİ).**
- **İşletme adı:** 2×2 + bold (mevcut `0x38` **korunur/teyit**).
- **TOPLAM/TUTAR:** çift-yükseklik + bold (mevcut `0x18` **KALIR**; dblW EKLENMEZ — dengeli, 48-kolon korunur).
- **Gövde — ürün satırları + ödeme-dökümü + ara-toplam:** normal-boy + **BOLD** (şu an bold değil → **asıl "ince" düzeltmesi**). Boyut aynı → 48-kolon hizalama **BOZULMAZ**.
- **Meta (tarih/adisyon-no/garson/masa/kanal):** normal-boy; **bold-opsiyonel** (okunaklılık için hafif bold kabul — implementer serbest).
- **Mutfak fişi ürün-adı+adet:** **çift-yükseklik + bold** (mutfak uzaktan-hızlı okunur; boyut artışı burada değer katar). Not/porsiyon normal-boy + bold.
- **İptal fişi:** başlık zaten 2×; iptal-edilen ürün **çift-yükseklik + bold** (mutfakla tutarlı).
- **Alt-bilgi (AFİYET OLSUN):** mevcut korunur (`0x38`).

**K4 — Kolon-matematiği koruması.** Gövde normal-boy kaldığından (yalnız bold + gerektiğinde çift-YÜKSEKLİK; **dblW YOK**), 48-kolon `receipt-layout.ts` helper'ları (`twoCol`/`threeCol`/`moneyTL`) **DEĞİŞMEZ.** Çift-yükseklik genişliği etkilemez → kolon korunur. Yalnızca çift-GENİŞLİK kullanılan satırlarda 24-kolon matematiği gerekirdi; dengeli-planda gövdede dblW kullanılmadığından helper'a **dokunulmaz.** (Header/TUTAR zaten mevcut 2× satırlar — hizalamaları bugünkü gibi kalır.)

**K5 — Test etkisi.** `bill-receipt.test.ts` mode-byte assert'leri (L90 header `[0x1b,0x21,0x38]`, L151 TUTAR `[0x1b,0x21,0x18]`) — double-strike prefix + gövde-bold yeni byte'ları eklendiğinden **GÜNCELLENİR** (ESC G açılışı + ürün/ödeme satırlarında ESC E bold yeni assert'ler; header/TUTAR mode-byte'ları KALIR). `kitchen-receipt.test.ts` / `cancel-receipt.test.ts` boyut-assert içermiyor → yalnız kolon-sabiti değişirse kırılır (**değişmiyor**, K4). Yeni primitifler (`ESC E`/`ESC G`/`GS !` + reset) için **shared-domain unit-test** (doğru byte dizisi + encoding'e dokunmadığı).

**K6 — Rollout + DoD.** Yalnız `apps/api` (print templates) + `packages/shared-domain` (esc-pos.ts + test). **print-agent / exe DEĞİŞMEZ** (salt-transport; byte'lar API-side üretilir). Deploy = normal API-dalgası: `git push prod` + pull + install + **shared-types dist build** (stale-dist dersi) + **pm2 restart pos-api**; **MIGRATION YOK, MSI/config/nssm-env DEĞİŞMEZ.** **DoD fiziksel (kağıt-smoke, [USER] dükkan-PC):** JP80H (mutfak, ESC t 29) + kasa POS-80 (ESC t 61, spooler-RAW) — büyütülmüş/koyu çıktı **VE** Türkçe karakter (İ/ş/ı/ğ/ç/ö/ü) bozulmadan **VE** hizalama korunmuş görülmeli. Byte-testleri yeşil + gate.

### Değerlendirilen alternatifler (reddedilenler)

- **AGRESİF / her-şeyi-büyüt (gövde 2× genişlik):** RED — çift-genişlik gövdeyi 24 kolona indirir → `receipt-layout.ts` 48-kolon matematiği baştan yazılır (hizalama bozulur, TUTAR sağ-dayaması kayar), kağıt tüketimi artar, fiş "bağırır." Kullanıcı DENGELİ'yi seçti.
- **Yalnız ESC ! bold-bit'i (0x08) kullan, ESC E/ESC G ekleme:** RED — ESC ! bold-bit'i "zayıf-emphasize"; koyuluk şikayetini çözmez. ESC G (double-strike) koyuluğun asıl mekanizması; ESC E + ESC G birlikte en koyu. Primitif genişletmesi (K1) doğru katman.
- **GS ! ile başlıkları 3×+ yap:** RED (dengeli-plan dışı) — 2×2 (mevcut) yeterli marka/okunurluk sağlar; 3× kağıt/estetik maliyeti dengesiz. GS ! yine de eklenir (K1) ama gövdede kullanılmaz; ileride gerekirse hazır.
- **print-agent tarafında boyut enjekte et:** RED — agent salt-transport (Amd4); boyut içeriktir, API-side render'da kalır (gözlemlenebilir, testlenebilir, exe-siz deploy).

### Sonuçlar

- (+) Fişler 3-kademe hiyerarşi + koyu baskı ile "kaliteli" görünür (Adisyo/Square paritesi); kullanıcının "küçük/ince" şikayeti kapanır.
- (+) **Gövde bold + global double-strike = asıl "ince" düzeltmesi** — özellikle adisyon fişi ürün satırları artık bold + koyu.
- (+) **Kolon-matematiği riski SIFIR (K4)** — gövde normal-boy kaldığından `receipt-layout.ts` 48-kolon helper'ları dokunulmaz; hizalama regresyonu yok.
- (+) **Cutover riski SIFIR (K6)** — print-agent/exe/MSI/config/nssm-env DEĞİŞMEZ, MIGRATION YOK; byte'lar API-side üretilir → normal API-deploy.
- (+) Boyut komutları encoding'den bağımsız → büyütme Türkçe-güvenli (CP857 glyph ölçeklenir; İ/ş/ı/ğ bozulmaz).
- (+) `ESC E`/`ESC G`/`GS !` + reset primitifleri merkezîleşir → gelecek fiş-tipografi işleri tek katmandan.
- (−) Üç şablon + `esc-pos.ts` dokunulur; `bill-receipt.test.ts` mode-byte assert'leri güncellenir (yeni bold/strike byte'ları) → test-bakım.
- (−) Double-strike kafa iki-kez vurduğundan **baskı satır-başına hafif yavaşlar** (yoğun saatte kümülatif küçük gecikme — kabul; koyuluk > hız, öncelik #3 vs #5).
- (−) Fiziksel DoD [USER]'a bağlı (JP80H + POS-80 kağıt-smoke); byte-testi yeşil olsa da gerçek koyuluk/hizalama yalnız kağıtta doğrulanır (Amd5/6 kağıt-smoke emsali).
- (−) Meta "bold-opsiyonel" bırakıldı (K3) → implementer kararına bağlı küçük tutarlılık payı.

### Definition of Done (implementer — bu Amendment Accepted olduktan SONRA)

- [ ] `packages/shared-domain/src/printer/esc-pos.ts`: `ESC E` bold (`0x1B 0x45 n`) + `ESC G` double-strike (`0x1B 0x47 n`) + `GS !` size (`0x1D 0x21 n`; nibble semantiği K1) + tek-çağrı reset (boyut+bold+strike sıfırla) builder'ları; `printMode` (ESC !) DOKUNULMAZ (geri-uyum). Saf-fonksiyon (byte üretir) korunur; `any` yok.
- [ ] `esc-pos` unit-test (shared-domain): yeni primitiflerin doğru byte dizisi (ESC E 1/0, ESC G 1/0, GS ! 0x00/0x01/0x11, reset) + encoding'e dokunmadığı.
- [ ] `apps/api/src/print/templates/bill-receipt.ts`: K2 (ESC G 1 init-sonrası aç) + K3 gövde-bold (ürün L170-173 + modifier L176 + not L179 + ödeme dökümü L193-198 → ESC E bold, normal-boy); header L143/AFİYET L204 `0x38` + TUTAR L186 `0x18` KALIR; meta bold-opsiyonel; vurgulu/büyük blok sonrası reset. Kolon helper'ları (K4) DOKUNULMAZ.
- [ ] `apps/api/src/print/templates/kitchen-receipt.ts`: K2 double-strike + K3 ürün-adı+adet çift-yükseklik+bold (`GS ! 0x01` veya ESC ! bold+dblH); not/porsiyon normal+bold; `- order_no -` callout mevcut 2× korunur; 2-layout ikisi de.
- [ ] `apps/api/src/print/templates/cancel-receipt.ts`: K2 double-strike + K3 iptal-ürün çift-yükseklik+bold (mutfak paritesi); başlık mevcut 2× korunur.
- [ ] `bill-receipt.test.ts`: mode-byte assert'leri GÜNCELLE — L90 header `[0x1b,0x21,0x38]` + L151 TUTAR `[0x1b,0x21,0x18]` KALIR; **YENİ**: ESC G 1 açılış prefix'i + gövde ürün/ödeme satırlarında ESC E bold assert'leri. `kitchen`/`cancel` testleri kolon-sabiti değişmediği için yeşil kalmalı (K5) — doğrula.
- [ ] Türkçe-güvenlik: büyütülmüş/koyu satırlarda CP857 glyph (İ/ş/ı/ğ/ç/ö/ü) byte'ı encoding'den bağımsız korunur (test + kağıt-smoke).
- [ ] YENİ MIGRATION YOK · exe/MSI/config/nssm-env DEĞİŞMEZ — doğrula (K6).
- [ ] **hci-reviewer** (fiş okunabilirlik/hiyerarşi) + **turkish-ux-reviewer** (fiş-metni + Türkçe karakter bütünlüğü); i18n-gate UYGULANMAZ (server-render ESC/POS sabit-TR, Amd5/6 emsali).
- [ ] **Fiziksel kağıt-smoke [USER, dükkan-PC]:** JP80H mutfak (ESC t 29) + kasa POS-80 (ESC t 61 spooler-RAW) — büyük/koyu çıktı + Türkçe bozulmamış + hizalama korunmuş.
- [ ] Deploy: normal API-dalgası (apps/api + shared-domain; **shared-types dist build ŞART**; `git push prod` + install + **pm2 restart pos-api**; MIGRATION/exe/MSI/config YOK).
- [ ] `any` yok; strict geçer; cerrahi (yalnız whitelist satır); tam-suite + CI yeşil.

<!-- ADR-004 Amendment 7 ACCEPTED (2026-07-19) — FİŞ TİPOGRAFİSİ: ESC/POS boyut/bold/koyuluk primitifleri + 3-kademe hiyerarşi (DENGELİ+KOYU). İlhan şikayeti+kararı: "fişler kalitesiz — yazı-boyutları/baskılar çok-küçük, daha-kalın-olmalı"; DENGELİ+KOYU seçildi (AGRESİF-her-şey-büyük RED). KÖK-NEDEN(kod-denetimi): esc-pos.ts yalnız printMode=ESC!(0x1B21 n; bold0x08+dblH0x10+dblW0x20) tavan-2×+zayıf-emphasize; TANIMLI-DEĞİL GS!(0x1D21 3-8×-büyütme)/ESC-E(0x1B45 gerçek-bold)/ESC-G(0x1B47 double-strike-koyuluk)→yalnız-3-4-banner-2×, TÜM-gövde(ürün+meta+ödeme)-tek-boy-FontA, adisyon-ürünleri-bold-değil, koyuluk-yok→"küçük/ince". ŞABLONLAR(esc-pos.ts+receipt-layout.ts-48kol-twoCol/threeCol/moneyTL paylaşır): bill-receipt.ts(adisyon/kasa ADR-027-Amd1 ESC-t-61 kasa-POS80-spooler; Header-L143&AFİYET-L204=0x38-2×2-bold, TUTAR-L186=0x18-bold+dblH-dblW-YOK, date/AdisyonNo/garson/masa/kanal+ürün-L170-173+modifier-L176+not-L179+ödeme-L193-198=tek-boy-ürün-bold-DEĞİL) · kitchen-receipt.ts(mutfak Amd5 ESC-t-29 JP80H 2-layout; ürün-adı+adet-bold-1×, - order_no --callout-2×) · cancel-receipt.ts(iptal Amd6; başlık+order_no-2×, ürün-bold-1×). ENCODING-BAĞIMSIZ(esc-pos.ts:4 do-NOT-touch-encoding)→büyütme-CP857-glyph-ölçekler-Türkçe-güvenli(İ/ş/ı/ğ). ARAŞTIRMA(Adisyo/Square/Toast): kaliteli=3-kademe(büyük-başlık/kalın-gövde/vurgulu-TOPLAM)+koyu; 80mm-FontA=48-kol çift-genişlikte-24-kol; reset-disiplini. KARARLAR: K1 esc-pos.ts-primitif-genişletme ESC-E-bold(0x1B45 n=1/0)+ESC-G-double-strike(0x1B47 n)+GS!-size(0x1D21 n yüksek-nibble=genişlik düşük=yükseklik 0x00=1×/0x01=çift-yükseklik/0x11=2×2)+tek-çağrı-reset(boyut+bold+strike); printMode(ESC!)-KALIR-geri-uyum-header/TUTAR-onu-kullanır; saf-fonksiyon. K2 KOYULUK-varsayılan-açık ESC-G-1-baştan(init-sonrası)→tüm-baskı-koyu, bold-ile-en-koyu (şikayet=koyuluk, double-strike-doğrudan-çözüm kafa-2×-vurur, boyut-değişmez-kolon-korunur). K3 3-KADEME-HARİTA(DENGELİ): işletme-adı-2×2+bold(0x38-korunur) · TOPLAM/TUTAR-çift-yükseklik+bold(0x18-KALIR dblW-EKLENMEZ) · GÖVDE(ürün+ödeme-dökümü+ara-toplam)-normal-boy+BOLD(ASIL-ince-fix; boyut-aynı→48-kol-BOZULMAZ) · meta(tarih/adisyon-no/garson/masa/kanal)-normal-boy-bold-OPSİYONEL · MUTFAK-ürün-adı+adet-çift-yükseklik+bold(uzaktan-okunur; not/porsiyon-normal+bold) · İPTAL-ürün-çift-yükseklik+bold(mutfak-tutarlı; başlık-zaten-2×) · AFİYET-korunur(0x38). K4 KOLON-KORUMA: gövde-normal-boy(yalnız-bold+çift-YÜKSEKLİK dblW-YOK)→receipt-layout.ts-48kol(twoCol/threeCol/moneyTL)-DEĞİŞMEZ; çift-yükseklik-genişliği-etkilemez→kolon-korunur; dblW-yok→helper-dokunulmaz; header/TUTAR-zaten-mevcut-2×-hizalama-aynı. K5 TEST: bill-receipt.test.ts-mode-byte(L90-header-0x1b2138 L151-TUTAR-0x1b2118)-GÜNCELLENİR(ESC-G-prefix+gövde-bold-yeni-assert; header/TUTAR-byte-KALIR); kitchen/cancel-boyut-assert-yok→yalnız-kolon-sabiti-değişirse-kırılır(değişmiyor); yeni-primitif-shared-domain-unit-test(byte-dizisi+encoding-dokunmaz). K6 ROLLOUT: yalnız-apps/api(templates)+packages/shared-domain(esc-pos.ts+test); print-agent/EXE-DEĞİŞMEZ(salt-transport byte-API-side); deploy=normal-API-dalgası(git-push-prod+install+shared-types-dist-build+pm2-restart-pos-api; MIGRATION/MSI/config/nssm-env-YOK); DoD-FİZİKSEL-kağıt-smoke[USER-dükkan-PC] JP80H(ESC-t-29)+kasa-POS80(ESC-t-61-spooler): büyük/koyu+Türkçe(İ/ş/ı/ğ/ç/ö/ü)-bozulmadan+hizalama-korunmuş; byte-test-yeşil+gate. ALTERNATİFLER-RED: AGRESİF-her-şey-büyüt-gövde-2×(24-kol-matematik-baştan-yazılır-hizalama-bozulur-TUTAR-kayar-kağıt-artar) · yalnız-ESC!-bold-bit(zayıf-emphasize-koyuluk-çözmez ESC-G-asıl-mekanizma) · GS!-3×-başlık(dengeli-dışı 2×2-yeterli; GS!-eklenir-gövdede-kullanılmaz-ileride-hazır) · agent-tarafı-boyut(salt-transport-ihlali içerik-API-side-kalır). SONUÇ(−): 3-şablon+esc-pos.ts-dokunulur+bill-test-güncelle; double-strike-baskı-satır-başına-hafif-yavaşlar(koyuluk>hız #3vs#5); fiziksel-DoD-[USER]-bağlı; meta-bold-opsiyonel-tutarlılık-payı. NEDEN-Amd: Amd5/6-kriteri yeni-runtime-kontratı-yok→amendment (yeni-özellik-DEĞİL mevcut-fiş-kalite/okunabilirlik-düzeltmesi v3/Adisyo-parite; ESC/POS-boyut/koyuluk-hiçbir-ADR'de-bilinçli-kararlaştırılmamıştı→boşluk-kapatma; migration/payload/agent/endpoint-DEĞİŞMEZ exe-DEĞİŞMEZ). Kapsam: apps/api/src/print/templates/* + packages/shared-domain/src/printer/esc-pos.ts(+test). Kod-doğrulandı: esc-pos.ts(yalnız-printMode-ESC!) · bill-receipt.ts(L143/L186/L204 + gövde-L170-206) · kitchen-receipt.ts(Amd5-2-layout) · cancel-receipt.ts(Amd6) · receipt-layout.ts(48-kol-helper). Bağlı: ADR-004 §7/Amd3/Amd4/Amd5/Amd6 · ADR-027 Amd1. DoD: esc-pos.ts-primitif+unit-test + 3-şablon(bill-gövde-bold+koyuluk / kitchen-ürün-çift-yükseklik+bold / cancel-ürün-çift-yükseklik+bold) + bill-test-mode-byte-güncelle + Türkçe-güvenlik + MIGRATION/exe-YOK-doğrula + hci/turkish-ux-gate + FİZİKSEL-kağıt-smoke[USER JP80H+POS80] + normal-API-deploy(shared-types-dist-build+pm2-restart) + any-yok/strict/cerrahi/CI-yeşil. -->

<!-- ADR-004 Amd7 S99-DÜZELTME (2026-07-19, fiziksel-smoke sonrası) — JP80H GS!-UYUMSUZ: ilk-smoke'ta mutfak fişi ürünleri KÜÇÜK çıktı (adisyon-bill kasa-POS80'de bold/büyük-doğru çıktı). Kök-neden: kitchen/cancel ürün-büyütmesi K1'in yeni `size()`=GS!(0x1D21) kullanıyordu; **JP80H GS!'i RENDER ETMİYOR** (aynı fişteki `- order_no -` callout ESC!=printMode ile BÜYÜK çıkarken GS!-ürün küçük kaldı — ampirik). DÜZELTME: kitchen+cancel ürün çift-yükseklik `size(SIZE_DBL_HEIGHT)` → `printMode({bold,doubleHeight})` (ESC! 0x18; iki-yazıcıda-kanıtlı-render). GS!-primitifi esc-pos.ts'te KALIR (test-edildi, ileride kasa-POS80 3×+ için hazır) ama şablonlarda KULLANILMAZ; kitchen/cancel import-temizlendi (size/SIZE_DBL_HEIGHT/resetEmphasis/boldOn orphan). Test: kitchen/cancel assert GS!(1D2101)→ESC!(1B2118). DERS: [[feedback_escpos_jp80h_codepage]] ailesine — JP80H'de büyütme=ESC! (GS! değil); yeni-yazıcı-komutu daima fiziksel-smoke ile doğrula. bill(kasa-POS80) DEĞİŞMEDİ (GS! kullanmıyordu — ESC!/ESC-E). KALAN: koyuluk/"temiz-baskı" farkı (Adisyo-parite) hâlâ izlenecek — muhtemel printer-density (donanım) ayarı. -->

---

## ADR-004 Amendment 8 — Fiş buzzer/bip (sesli-uyarı, Adisyo paritesi)

**Durum:** Accepted (2026-07-19). **İlişki:** ADR-004 §7 (print) + Amd5/6/7. **İlgili:** [[feedback_escpos_jp80h_codepage]].

**Fiziksel DoD:** ✅ **KAPANDI (2026-07-20)** — dükkan-PC kağıt-smoke: **kasa (POS-80 spooler-RAW) ve mutfak (JP80H) İKİSİ DE bip verdi**; çöp-karakter YOK, Türkçe korundu. **K4 risk gerçekleşmedi** — fallback matrisi (`1B420509` / Epson `1B28410500610301 02` / çekmece `1B700019FA`) GEREKMEDİ, `ESC B 03 02` ilk değerde çalıştı. Raster'a geçişte de korunuyor (Amd9 K3: init'te `ESC @` → `buzzer()` → `GS v 0`).

**Bağlam:** İlhan (2026-07-19): "Adisyo fiş basınca yazıcılarımız sesli-uyarı veriyor (buzzer var); bizim fişlerde de bip olmalı." Repo'da buzzer kodu YOKtu. Araştırma (python-escpos/Loyverse/SambaPOS): generic Çin/POS-80 klonu + JP80H için **de-facto komut `ESC B n t` (`1B 42 n t`)** — n=bip-sayısı, t=süre-birimi.

**Kararlar:**
- **K1:** `esc-pos.ts` `buzzer(count=3, duration=2)` → `1B 42 03 02` (saf primitif). index.ts export.
- **K2:** Her 3 şablonun init'inde (`doubleStrikeOn` sonrası, içerikten önce) emit → basımda bip; her iki yazıcı (kitchen JP80H + kasa POS-80). Kontrol dizisi; CP857/metin katmanına dokunmaz (Amd7 K4 kolon/encoding etkilenmez).
- **K3:** Byte-test sözleşmesi: RESET+codepage ilk-5-bayt KORUNUR; ESC G 5-8; buzzer 8-12 (bill-test subarray(8,12)=1B420302). shared-domain unit-test + bill integration-assert.
- **K4 (RİSK):** JP80H standart-dışı (ESC t 29 + GS! render-etmez emsali) → buzzer'ı olmayan/uyumsuz yazıcı komutu YUTAR **veya nadiren tek çöp-karakter** basabilir. Fallback matrisi (fiziksel-smoke): `1B 42 03 02` → sessizse `1B 42 05 09` → sessiz/çöpse Epson `1B 28 41 05 00 61 03 01 02` → çekmece-buzzer `1B 70 00 19 FA`. Kasa+mutfak AYRI test.

**Rollout:** yalnız api-templates + shared-domain (exe/migration/config DEĞİŞMEZ); normal API-deploy (pm2 restart). **DoD fiziksel [USER]:** JP80H + POS-80 bip ötüyor mu + çöp-karakter yok + Türkçe bozulmadan. Değer belirsizse smoke'ta ince-ayar (count/duration).

<!-- ADR-004 Amendment 8 ACCEPTED (2026-07-19) — FİŞ BUZZER/BİP (sesli-uyarı Adisyo-paritesi). İlhan: "Adisyo basınca yazıcı bip veriyor bizde de olsun". Komut ESC B n t=1B42 n t (generic-Çin/JP80H de-facto; python-escpos buzzer()). K1 esc-pos.ts buzzer(count=3,duration=2)=1B420302 saf-primitif+index-export. K2 3-şablon(bill/kitchen-2layout/cancel) init-doubleStrikeOn-sonrası emit→basımda-bip her-iki-yazıcı; kontrol-dizisi CP857-dokunmaz. K3 byte-test RESET+codepage-ilk5-KORUNUR ESC-G-5-8 buzzer-8-12; shared-domain-unit(245)+bill-assert(57). K4-RİSK JP80H-standart-dışı→buzzer-yok/uyumsuz-komut-YUTAR-veya-nadiren-çöp-karakter; fallback-matrisi(smoke): 1B420302→1B420509→Epson-1B28410500610301 02→çekmece-1B700019FA; kasa+mutfak-AYRI. Rollout: api-templates+shared-domain(exe/migration/config-DEĞİŞMEZ) normal-API-deploy-pm2. DoD-FİZİKSEL[USER]: JP80H+POS80-bip+çöp-yok+Türkçe-korunur; değer-belirsizse-smoke-ince-ayar. Kod: esc-pos.ts-buzzer + 3-şablon-emit + test. -->

---

## ADR-004 Amendment 9 — Raster Fiş Render: Sunucuda Bitmap Çizim + ESC/POS GS v 0 (Adisyo-kalite yumuşak font)

- **Durum**: Accepted (2026-07-19 — ürün sahibi İlhan: "text-mode fişler [yazıcının gömülü blok-fontu] Adisyo kalitesinde değil; tasarımı kaliteli ve düzenli hale getirelim." Gözlem: Adisyo fişi ekran-gibi yumuşak font = raster/bitmap basıyor, text-mode değil. **PoC BAŞARILI aynı gün:** `@napi-rs/canvas` 576px test-bitmap → `GS v 0` → prod `print_jobs`'a enjekte → **JP80H [mutfak] VE POS-80 [kasa] İKİSİ DE düzgün bastı** — yumuşak font + Türkçe İ/ş/ı/ğ/ç/ö/ü temiz + **₺ sembolü bile bastı** [text-mode CP857'de ₺ glyph'i yoktu].)
- **Tarih**: 2026-07-19
- **Fiziksel DoD**: ✅ **KAPANDI (2026-07-20)** — dükkan-PC kağıt-smoke, **raster CANLI iken** (3 fiş: kasa adisyon + mutfak sipariş + mutfak KALEM İPTAL; üçü de `success` / `attempts=0`). İlhan kağıt üzerinde onayladı: **yumuşak font + ₺ sembolü + tasarım-kalite (3-kademe hiyerarşi) + hizalama** — hepsi tamam. Türkçe (İ/ş/ı/ğ/ç/ö/ü) temiz. Aynı smoke Amd7 (tipografi, raster'da font-size/weight ile korunuyor) ve Amd8 (buzzer, iki yazıcı da bip verdi) DoD'lerini de kapattı. Son punto ayarı PR #401.
- **İlişki**: ADR-004 §7 (fiş saf-render `params→bytes`) + §5 (transport ailesi) mimari-genişletmesi. Etkilenen 3 şablon (hepsi text-mode `esc-pos.ts` + `receipt-layout.ts` 48-kolon helper kullanıyor): **bill-receipt.ts** (adisyon/kasa — ADR-027 Amd1) · **kitchen-receipt.ts** (mutfak — ADR-004 Amd5, 2 layout) · **cancel-receipt.ts** (iptal — ADR-004 Amd6). Bağlı: **Amd3** (fiş-türü CP857 codepage seçici — raster-yolunda GEREKSİZ/SUPERSEDED, metin yok) · **Amd4** (spooler-RAW transport — byte'ları TAŞIR, DEĞİŞMEZ) · **Amd7** (text-mode boyut/bold/koyuluk tipografisi — fişler-için SUPERSEDED; `esc-pos.ts` primitifleri KALIR) · **Amd8** (buzzer ESC B — KORUNUR, raster init'te emit) · ADR-032 (jobKinds routing — DEĞİŞMEZ). İlgili ders: [[feedback_escpos_jp80h_codepage]] — raster, JP80H'nin codepage/font-ROM'unu tamamen bypass eder → o ders ailesinin kök-çözümü. Kapsam: `apps/api/src/print/raster/` (yeni) + `apps/api/src/print/templates/*` (raster'a taşınır) + `apps/api/package.json` + font asset.
- **Neden ADR-004 Amendment (yeni ADR değil):** Amd5/6/7 kriteri — yeni server/cross-service runtime kontratı (endpoint/migration/payload-şeması/agent-kontratı) getiren → yeni ADR; getirmeyen → amendment. Bu iş **yeni özellik DEĞİL**, mevcut fiş çıktısının kalite-overhaul'u (Adisyo-parite; PoC-kanıtlı). Text-mode→raster bir **render-mekanizması** değişimidir ama fiş-İÇERİĞİ (alanlar/tutarlar/sıra/routing) AYNI; `print_jobs.payload` şekli ({kind, meta, bytesBase64}) DEĞİŞMEZ; print-agent salt-transport → **exe DEĞİŞMEZ**; MIGRATION YOK. → Amendment doğru araç.

### Bağlam

**Kullanıcı talebi (İlhan, 2026-07-19):** text-mode fişler (yazıcının gömülü blok-fontu) Adisyo kalitesinde değil; "tasarımı kaliteli ve düzenli hale getirelim." Gözlem: Adisyo fişi **ekran-gibi yumuşak (anti-aliased) font** basıyor → bu ancak **raster/bitmap** baskıyla mümkün (text-mode ile değil; yazıcının gömülü blok-fontu sabit).

**PoC (2026-07-19, BAŞARILI — kanıt):** `@napi-rs/canvas` ile 576px genişlikte test-bitmap çizildi → **ESC/POS `GS v 0`** raster komutuna kodlandı → doğrudan prod `print_jobs` kuyruğuna enjekte edildi → **JP80H (mutfak; text-mode'da codepage-sorunluydu) VE POS-80 (kasa) İKİSİ DE düzgün bastı**: yumuşak font, Türkçe İ/ş/ı/ğ/ç/ö/ü kusursuz, **₺ sembolü bile bastı** (text-mode CP857'de ₺ glyph'i yoktu).

**Kök-etki:** Raster, JP80H'nin codepage/font-ROM'unu **tamamen bypass eder** → text-mode'un tüm birikmiş sorunları KÖKTEN biter: (a) ESC t codepage seçimi (Amd3 mutfak-29/kasa-61 ampirik-ayar zorluğu), (b) GS! büyütmenin JP80H'de render-etmemesi (Amd7 S99-düzeltmesi), (c) ₺ ve genişletilmiş-Unicode glyph yokluğu, (d) blok-font estetiği. Bitmap'te piksel neyse o basılır.

**Mevcut durum (kod-doğrulanmış):** 3 text-mode şablon — `bill-receipt.ts` (ADR-027 Amd1) · `kitchen-receipt.ts` (ADR-004 Amd5, dine_in-kompakt / takeaway-kurye 2-layout) · `cancel-receipt.ts` (Amd6) — ortak `esc-pos.ts` (printMode/boldOn/size/doubleStrike/buzzer/RESET/CUT/codepage) + `receipt-layout.ts` (48-kolon string helper) kullanıyor. Amd7 (text-mode boyut/bold/koyuluk) + Amd8 (buzzer) CANLI.

### Araştırma bulguları

- **Kütüphane — `@napi-rs/canvas`** (Skia tabanlı, prebuilt-binary, **0 sistem-bağımlılığı**). Linux-x64-gnu binary pnpm ile iner → **Hetzner (Ubuntu, tsx-from-src) uyumlu**. `node-canvas`/cairo (native derleme + apt bağımlılıkları ister) **REDDEDİLDİ**. API: `GlobalFonts.registerFromPath` · `measureText` · `fillText` · `createCanvas` · `getImageData`.
- **ESC/POS — `GS v 0`** raster-bit-image komutu (`1D 76 30 m xL xH yL yH data`). m=0 (normal). 576px = **72 byte/satır** (`xL=72, xH=0`). MSB-first bit-pack; `luminance < 128 → siyah bit`. **Bantlara böl (128-satır/bant):** JP80H küçük-buffer güvenliği (PoC 128-bant çalıştı).
- **Font — DejaVu Sans** (Türkçe glyph tam + ₺; Bitstream-Vera/Arev türevi, gömme-serbest lisans). Repoya gömülür. Proportional (sabit-genişlik değil) → fiyat sağa-hiza `measureText` ile hesaplanır.
- **Boyut/DPI:** 203 DPI = 8 nokta/mm. Gövde ~22–24px · başlık ~34–40px · satır-yüksekliği ≈ font-boyu × 1.35.

### Kararlar (K1–K8)

**K1 — Mimari: dependency izolasyonu (KRİTİK).** Raster renderer **`apps/api/src/print/raster/` altında, YALNIZCA-API.** `@napi-rs/canvas` **shared-domain'e KONMAZ** — web + mobil `shared-domain`'i import ediyor (`formatMoney` vb. saf-helper); native Node-binary onların bundle'ını (Vite/Metro) kırar. `shared-domain` saf-helper'ları (money/layout-math) **TUTAR**; canvas-render **api-side** yaşar. `esc-pos.ts` kontrol-primitifleri (`RESET`/ESC @, `CUT`, `buzzer`) **KALIR** (raster init'i bunları kullanır).

**K2 — Dependency + font asset.** `apps/api/package.json`'a `@napi-rs/canvas` eklenir. `DejaVuSans.ttf` + `DejaVuSans-Bold.ttf` repoya gömülür (`apps/api/assets/fonts/` veya `print/raster/fonts/`); `.gitignore` `!`-negation gerekirse. Lisans notu (Bitstream Vera/Arev — gömme-serbest) dosya başına.

**K3 — Raster init (codepage/text-mode YOK).** Fiş byte akışı = `ESC @` (RESET) + `buzzer()` (Amd8 KORUNUR) + `GS v 0` bant(lar) + feed + `CUT`. **ESC t codepage GEREKMEZ** (metin yok, piksel var). printMode/boldOn/size/doubleStrike (Amd7) raster-yolunda **KULLANILMAZ** → fiş-tipografisi bitmap-çizimde (font-size/font-weight) yapılır. Amd7 text-mode-tipografisi **fişler-için SUPERSEDED** (`esc-pos.ts` primitifleri kalır, ileride başka amaçla kullanılabilir).

**K4 — Renderer API.** `apps/api/src/print/raster/` altında canvas-çizim helper'ları: `centered(text, font)` · `leftRight(l, r, font)` (fiyat sağa `measureText`) · `rule()` (yatay çizgi/kesikli) · `sectionGap` · `wrapText` (uzun ürün-adı satır-kaydırma). **İki-geçiş yükseklik:** önce ölç (toplam H), sonra `createCanvas(576, H)` çiz. `GS v 0` encoder (banded 128-satır) + luminance-threshold. Türkçe: font glyph'i sağlar → **`sanitize` GEREKMEZ** (₺ dahil her Unicode basılır). **Not:** eski `sanitizeForCP857`/`encodeCP857` raster-yolunda KULLANILMAZ (CP857 kısıtı kalkar).

**K5 — 3 fiş TASARIM SPEC (Adisyo-kalite; DENGELİ hiyerarşi).**
- **Bill/adisyon (kasa POS-80):** ortalı büyük-bold **işletme-adı** (DİLAN PİDE ~40px) → tarih/saat (küçük ortalı) → çizgi → meta-blok (Adisyon No / Garson / Masa / Sipariş Kanalı, sol-etiket) → çizgi → ürünler (ad sol + adet + fiyat sağ, ~24px; modifiye/not indent küçük) → çizgi → **TUTAR büyük-bold sağ** (~34px) → ödeme-dökümü → çizgi → ortalı footer "Afiyet olsun / Teşekkür ederiz". Fiyat sütunu `measureText`-sağ-hiza.
- **Kitchen (mutfak JP80H):** meta (Adisyon No / masa / saat) → çizgi → **ürün-adı+adet BÜYÜK** (~28–30px bold, uzaktan-okunur) + modifiye/not alt-satır → çizgi → ortalı büyük **"- N -"** günlük-sıra. **2-layout korunur** (dine_in kompakt / takeaway kurye-blok).
- **Cancel (iptal):** ortalı büyük **"KALEM İPTAL" / "ADİSYON İPTAL"** → meta → iptal-ürünler (büyük) → ortalı "- N -".

**K6 — Rollout.** Yalnız `apps/api` (+font asset). **exe/print-agent DEĞİŞMEZ** (byte-transport; yalnız payload daha büyük/opak ~40–65KB base64). Deploy: `git push prod` + `pnpm install` (**@napi-rs/canvas linux-x64-gnu binary iner — lockfile değişir; prod Ubuntu linux-x64-gnu → binary mevcut**) + **shared-types dist build** + **pm2 restart pos-api**. **MIGRATION YOK.** `print_jobs.payload` şekli AYNI ({kind, meta, bytesBase64}) — yalnız `bytes` İÇERİĞİ raster.

**K7 — Test.** Text-mode byte-assert testleri (`bill/kitchen/cancel.test.ts`) raster'a **UYARLANIR veya emekliye ayrılır** — raster çıktı byte-dizi-snapshot yerine YAPISAL: (a) `GS v 0` header byte-yapısı (`1D 76 30` + boyut alanları), (b) render-smoke (canvas hata-fırlatmaz, çıktı>0, Türkçe/₺ throw-etmez), (c) yükseklik-hesabı birim-testi. Mevcut Amd7/8 `esc-pos.ts` **primitif testleri KALIR** (primitifler duruyor).

**K8 — Fallback + risk.** PoC iki yazıcıda geçti → risk DÜŞÜK. Yine de: çok-uzun fiş **bant-chunk** (128-satır/bant, PoC ✓); render-hatası (font-yük/canvas) durumunda job **fail-safe** (eski text-mode'a düşme OPSİYONEL — v1'de gerek yok, PoC-kanıtlı). Performans: render+encode birkaç-ms; payload ~×100 büyür ama print-agent transport'u etkilenmez.

### Değerlendirilen alternatifler (reddedilenler)

- **Text-mode'da kal + Amd7'yi zorla (daha çok GS!/ESC E/koyuluk):** RED — JP80H gömülü blok-fontunun tavanı bu; Amd7 S99-düzeltmesi zaten GS!'in JP80H'de render-etmediğini gösterdi. Yumuşak font + ₺ text-mode'da **FİZİKSEL OLARAK imkânsız** (font-ROM sabit). Adisyo-parite yalnız raster ile.
- **`node-canvas` (cairo):** RED — native derleme + apt sistem-bağımlılıkları (cairo/pango/libjpeg) → Hetzner deploy kırılgan, `pnpm install` derleme-zinciri. `@napi-rs/canvas` prebuilt Skia binary = 0 sistem-bağımlılığı.
- **`@napi-rs/canvas`'ı shared-domain'e koy (tek yerden render):** RED — web+mobil shared-domain'i import ediyor; native Node-binary Vite/Metro bundle'ını kırar (K1). Render api-side kalmalı; saf-math shared-domain'de.
- **Print-agent tarafında (exe'de) raster üret:** RED — agent salt-transport (Amd4); render İÇERİKtir, gözlemlenebilir/testlenebilir/exe-siz-deploy için API-side kalır. exe'yi karmaşıklaştırır + cutover riski.
- **PDF/PNG üretip yazıcı-sürücüsüne gönder:** RED — spooler-RAW ESC/POS byte-akışı (Amd4) kurulu ve çalışıyor; sürücü-render farklı transport + Windows-sürücü bağımlılığı getirir. `GS v 0` mevcut byte-boru-hattına birebir oturur.

### Sonuçlar

- (+) Fişler **ekran-kalite yumuşak font** ile basar (Adisyo-parite; PoC iki-yazıcıda kanıtlı) → kullanıcının "kalitesiz" şikayeti köklü kapanır.
- (+) **Text-mode'un TÜM birikmiş sorunları KÖKTEN biter:** ESC t codepage-ayarı (Amd3), GS! JP80H-render-etmemesi (Amd7 S99), ₺/Unicode-glyph yokluğu, blok-font estetiği. Raster codepage/font-ROM'u bypass eder.
- (+) **₺ ve tam Türkçe** doğrudan basılır (font glyph); `sanitizeForCP857` gereksizleşir.
- (+) **Cutover riski DÜŞÜK (K6):** exe/print-agent/MSI/config/nssm-env DEĞİŞMEZ, MIGRATION YOK, payload-şekli AYNI → normal API-deploy.
- (+) Tasarım artık **piksel-hassas** (font-boyu/ağırlık/hiza/çizgi serbest) → gelecekteki fiş-tasarım işleri text-kolon-matematiği yerine canvas-layout'ta (esnek).
- (−) `@napi-rs/canvas` **yeni native-binary bağımlılığı** (kırmızı-bayrak: paket-arası yeni bağımlılık) → prod linux-x64-gnu binary iner; deploy'da doğrulanmalı (lockfile değişir).
- (−) **Payload ~×100 büyür** (~40–65KB base64/fiş) → DB `print_jobs` satır-boyu + ağ artar; transport etkilenmez ama `purgePrintJobs` (30g) disiplini daha önemli.
- (−) Amd7 text-mode-tipografisi **fişler-için SUPERSEDED** → ikili anlaşılırlık (primitifler kalıyor ama fişte kullanılmıyor); 6-ay-sonra okuyan için bu Amendment o ayrımı netleştirir.
- (−) 3 şablon raster'a **yeniden yazılır** + byte-assert testleri yapısal-teste dönüşür → test-bakım + gözden-geçirme yükü.
- (−) Fiziksel DoD [USER]'a bağlı (JP80H + POS-80 kağıt-smoke; yumuşak-font + Türkçe + ₺ + tasarım-kalite + hizalama) — PoC bit-map geçti ama tam-tasarım kağıtta doğrulanmalı.

### Definition of Done (implementer — bu Amendment Accepted olduktan SONRA)

- [ ] `apps/api/src/print/raster/`: canvas-render katmanı — `centered`/`leftRight`(fiyat-`measureText`-sağ)/`rule`/`sectionGap`/`wrapText` helper'ları + iki-geçiş-yükseklik (`measure → createCanvas(576,H) → fillText`) + `GS v 0` encoder (banded 128-satır + `luminance<128`-threshold, 72 byte/satır). `any` yok; saf/testlenebilir.
- [ ] `apps/api/package.json`: `@napi-rs/canvas` eklenir; `DejaVuSans.ttf` + `DejaVuSans-Bold.ttf` repoya (`apps/api/assets/fonts/`; `.gitignore` `!`-negation gerekirse) + lisans-notu. `GlobalFonts.registerFromPath`.
- [ ] **3 şablon raster'a taşınır** (K5 SPEC): `bill-receipt.ts` (işletme-adı/meta/ürünler-fiyat-sağ/TUTAR-büyük/ödeme-dökümü/footer) · `kitchen-receipt.ts` (2-layout: dine_in-kompakt / takeaway-kurye; ürün-adı+adet BÜYÜK + "- N -") · `cancel-receipt.ts` (KALEM/ADİSYON İPTAL + ürünler + "- N -"). init = `ESC @` + `buzzer()` (Amd8) + `GS v 0` + feed + `CUT`; **ESC t codepage YOK**.
- [ ] `esc-pos.ts` kontrol-primitifleri (`RESET`/`CUT`/`buzzer`) KALIR; raster init bunları kullanır. `sanitizeForCP857`/`encodeCP857` raster-yolunda KULLANILMAZ.
- [ ] Test (K7): `GS v 0` header byte-yapı testi + render-smoke (throw-etmez, çıktı>0, Türkçe/₺) + yükseklik-hesabı unit; eski byte-snapshot assert'leri uyarla/emekliye ayır. Amd7/8 `esc-pos.ts` primitif testleri KALIR.
- [ ] Türkçe + ₺: font glyph doğrular (İ/ş/ı/ğ/ç/ö/ü + ₺ throw-etmez, çizilir) — render-smoke'ta assert.
- [ ] YENİ MIGRATION YOK · `print_jobs.payload` şekli ({kind, meta, bytesBase64}) AYNI · exe/print-agent/MSI/config/nssm-env DEĞİŞMEZ — doğrula (K6).
- [ ] **hci-reviewer** (fiş okunabilirlik/hiyerarşi/tasarım-kalite) + **turkish-ux-reviewer** (fiş-metni + Türkçe/₺ bütünlüğü); i18n-gate UYGULANMAZ (server-render sabit-TR, Amd5/6/7 emsali).
- [ ] **Deploy-doğrulama:** `git push prod` + `pnpm install` sonrası **@napi-rs/canvas linux-x64-gnu binary'nin prod'da mevcut** olduğu teyit edilir (lockfile-diff + install-log) + shared-types dist build + **pm2 restart pos-api**.
- [x] **Fiziksel kağıt-smoke [USER, dükkan-PC]:** JP80H mutfak + kasa POS-80 — **yumuşak-font + Türkçe (İ/ş/ı/ğ/ç/ö/ü) + ₺ + tasarım-kalite (hiyerarşi) + hizalama** kağıtta doğrulanır (PoC bit-map geçti; tam-tasarım teyidi). ✅ **2026-07-20 İlhan onayı — hepsi tamam** (3 fiş, `success`/`attempts=0`).
- [ ] `any` yok; strict geçer; cerrahi (yalnız whitelist); tam-suite + CI yeşil.

<!-- ADR-004 Amendment 9 ACCEPTED (2026-07-19) — RASTER FİŞ RENDER: sunucuda bitmap-çizim + ESC/POS GS-v-0 (Adisyo-kalite yumuşak-font). İlhan: "text-mode fişler [yazıcı-gömülü-blok-font] Adisyo-kalitesinde-değil; tasarımı-kaliteli-düzenli-yap"; Adisyo=ekran-gibi-yumuşak-font=raster/bitmap(text-mode-değil). PoC-BAŞARILI-aynı-gün: @napi-rs/canvas 576px-bitmap→GS-v-0→prod-print_jobs-enjekte→JP80H(mutfak)+POS80(kasa)-İKİSİ-DE-düzgün-bastı: yumuşak-font+Türkçe-İ/ş/ı/ğ/ç/ö/ü-temiz+₺-sembolü-bile-bastı(text-mode-CP857'de-₺-yoktu). KÖK-ETKİ: raster JP80H-codepage/font-ROM'u-TAMAMEN-bypass→text-mode-sorunları(ESC-t-codepage-Amd3/GS!-render-etmez-Amd7-S99/₺-yok/blok-font)-KÖKTEN-biter. ARAŞTIRMA: kütüphane=@napi-rs/canvas(Skia-prebuilt-binary 0-sistem-bağımlılığı linux-x64-gnu-pnpm-iner Hetzner-tsx-uyumlu; node-canvas/cairo-RED-derleme-ister); GlobalFonts.registerFromPath+measureText+fillText. ESC/POS=GS-v-0(1D7630 m xL xH yL yH data; m=0 576px=72byte/satır MSB-first luminance<128→siyah) BANTLARA-BÖL(128-satır/bant JP80H-küçük-buffer PoC✓). Font=DejaVu-Sans(Türkçe-tam+₺ Bitstream-Vera/Arev-gömme-serbest) repoya-gömülür proportional-fiyat-sağa-measureText. 203DPI=8nokta/mm gövde~22-24px başlık~34-40px satır-yük≈font×1.35. KARARLAR: K1-MİMARİ-dependency-izolasyon-KRİTİK: raster-renderer apps/api/src/print/raster/-YALNIZCA-API; @napi-rs/canvas-shared-domain'e-KONMAZ(web+mobil-shared-domain-import-eder-formatMoney native-binary-bundle-Vite/Metro-kırar); shared-domain-saf-helper(money/layout-math)-TUTAR canvas-render-api-side; esc-pos.ts-kontrol-primitif(RESET/CUT/buzzer)-KALIR-raster-init-kullanır. K2-DEP+FONT: apps/api/package.json-@napi-rs/canvas + DejaVuSans.ttf+DejaVuSans-Bold.ttf-repoya(apps/api/assets/fonts/ .gitignore-!-negation)+lisans-notu. K3-RASTER-INIT-codepage-YOK: byte=ESC@-RESET+buzzer()(Amd8-KORUNUR)+GS-v-0-bant+feed+CUT; ESC-t-codepage-GEREKMEZ(metin-yok); printMode/boldOn/size/doubleStrike(Amd7)-raster'da-KULLANILMAZ→tipografi-bitmap-çizimde(font-size/weight); Amd7-text-mode-tipografi-fişler-için-SUPERSEDED(primitifler-kalır). K4-RENDERER-API: apps/api/src/print/raster/ centered/leftRight(fiyat-sağa-measureText)/rule/sectionGap/wrapText; İKİ-GEÇİŞ-yükseklik(ölç→createCanvas(576,H)→çiz); GS-v-0-encoder-banded+threshold; Türkçe-font-glyph-sağlar-sanitize-GEREKMEZ(₺-dahil); sanitizeForCP857/encodeCP857-raster-yolunda-KULLANILMAZ(CP857-kısıt-kalkar). K5-3-FİŞ-TASARIM-SPEC(Adisyo-kalite-DENGELİ): BILL/adisyon-kasa=ortalı-büyük-bold-işletme-adı(DİLAN-PİDE~40px)→tarih/saat-küçük-ortalı→çizgi→meta(Adisyon-No/Garson/Masa/Sipariş-Kanalı-sol-etiket)→çizgi→ürünler(ad-sol+adet+fiyat-sağ~24px modifiye/not-indent-küçük)→çizgi→TUTAR-büyük-bold-sağ~34px→ödeme-dökümü→çizgi→ortalı-footer-Afiyet-olsun/Teşekkür; KITCHEN/mutfak=meta(Adisyon-No/masa/saat)→çizgi→ürün-adı+adet-BÜYÜK~28-30px-bold-uzaktan-okunur+modifiye/not-alt→çizgi→ortalı-büyük-"-N-"-günlük-sıra(2-layout-dine_in-compact/takeaway-kurye-korunur); CANCEL/iptal=ortalı-büyük-"KALEM-İPTAL"/"ADİSYON-İPTAL"→meta→iptal-ürünler-büyük→ortalı-"-N-". K6-ROLLOUT: yalnız-apps/api(+font); exe/print-agent-DEĞİŞMEZ(byte-transport payload-büyük-opak~40-65KB-base64); deploy=git-push-prod+pnpm-install(@napi-rs/canvas-linux-x64-gnu-binary-iner-lockfile-değişir-prod-Ubuntu-mevcut)+shared-types-dist-build+pm2-restart-pos-api; MIGRATION-YOK; print_jobs.payload-şekli-AYNI({kind,meta,bytesBase64})-yalnız-bytes-içeriği-raster. K7-TEST: text-mode-byte-assert(bill/kitchen/cancel.test.ts)-UYARLA-veya-emekli; raster=YAPISAL: (a)GS-v-0-header-byte-yapı(1D7630+boyut) (b)render-smoke(canvas-throw-etmez-çıktı>0-Türkçe/₺-throw-etmez) (c)yükseklik-hesap-unit; Amd7/8-esc-pos-primitif-testleri-KALIR. K8-FALLBACK+RİSK: PoC-iki-yazıcı-geçti-risk-DÜŞÜK; çok-uzun-fiş-bant-chunk(128-bant-PoC✓); render-hata(font/canvas)-job-fail-safe(text-mode-düşme-OPSİYONEL-v1-gerek-yok-PoC-kanıtlı); perf-render+encode-birkaç-ms-payload×100-transport-etkilenmez. ALTERNATİF-RED: text-mode'da-kal-Amd7-zorla(JP80H-blok-font-tavan; yumuşak-font+₺-text-mode-FİZİKSEL-imkânsız-font-ROM-sabit) · node-canvas/cairo(native-derleme+apt-bağımlılık-Hetzner-kırılgan) · @napi-rs/canvas-shared-domain'e(web/mobil-bundle-kırar) · print-agent/exe-raster(agent-salt-transport-render-içerik-API-side) · PDF/PNG-sürücü(spooler-RAW-ESC/POS-kurulu-GS-v-0-mevcut-boru-hattına-oturur). SONUÇ(−): @napi-rs/canvas-yeni-native-binary-bağımlılık(kırmızı-bayrak-prod-linux-x64-gnu-deploy-doğrula-lockfile-değişir); payload×100(~40-65KB/fiş-DB-print_jobs-satır-boyu+ağ-artar-purgePrintJobs-30g-önemli); Amd7-text-tipografi-fişler-SUPERSEDED-ikili-anlaşılırlık; 3-şablon-yeniden-yazılır+byte-assert→yapısal-test-bakım; fiziksel-DoD-[USER]-bağlı. NEDEN-Amd: Amd5/6/7-kriteri-yeni-runtime-kontratı-yok→amendment(yeni-özellik-DEĞİL-mevcut-fiş-kalite-overhaul-Adisyo-parite-PoC-kanıtlı; render-mekanizma-text→raster-ama-fiş-İÇERİĞİ-alanlar/tutarlar/sıra/routing-AYNI; payload-şekli/exe/migration-DEĞİŞMEZ). İlişki: ADR-004-§7/§5+Amd3(codepage-SUPERSEDED-raster'da)/Amd4(spooler-byte-taşır-DEĞİŞMEZ)/Amd5(kitchen-2-layout)/Amd6(cancel)/Amd7(text-tipografi-SUPERSEDED-primitif-kalır)/Amd8(buzzer-KORUNUR) · ADR-027-Amd1(bill) · ADR-032(routing-DEĞİŞMEZ) · [[feedback_escpos_jp80h_codepage]](raster-o-ders-ailesinin-kök-çözümü). Kapsam-kilidi: yeni-özellik-DEĞİL-mevcut-fiş-çıktı-kalite-overhaul(fiş-İÇERİĞİ-AYNI render-mekanizma-değişir). DoD: renderer(raster/-canvas-helper+iki-geçiş+GS-v-0-encoder) + dep(@napi-rs/canvas)+font(DejaVu-2×+lisans) + 3-şablon-raster(bill/kitchen-2-layout/cancel-K5-SPEC) + test(GS-v-0-header+render-smoke+yükseklik-unit) + Türkçe/₺-glyph + MIGRATION/exe/payload-şekli-DEĞİŞMEZ-doğrula + hci/turkish-ux-gate + deploy-linux-binary-doğrula(lockfile+install-log+pm2-restart) + FİZİKSEL-kağıt-smoke[USER JP80H+POS80: yumuşak-font+Türkçe+₺+tasarım-kalite+hizalama] + any-yok/strict/cerrahi/CI-yeşil. -->

---

## ADR-004 Amendment 10 — Fiş Türü Vektör İkonu: İptal (X) + Paket Mutfak (Bisiklet) Görsel Ayırt Ediciliği

- **Durum**: Accepted (2026-07-29 — ürün sahibi İlhan kararı. Karar, **gerçek renderer ile üretilmiş 4 aday PNG** kullanıcıya gösterilerek verildi; İlhan: "ikisi de A" = her iki fiş türü için de **sade/düz vektör ikon**, banner/ters-baskı YOK.)
- **Tarih**: 2026-07-29
- **İlişki**: **ADR-004 Amd9** (raster fiş render — `ReceiptCanvas` + `GS v 0`; bu Amendment onun çizim-komut setini genişletir) · **ADR-004 Amd5** (kitchen-receipt 2-layout: A=dine_in kompakt / B=takeaway-delivery kurye) · **ADR-004 Amd6** (cancel-receipt: KALEM İPTAL / ADİSYON İPTAL) · **ADR-004 Amd7/8** (tipografi SUPERSEDED / buzzer KORUNUR — DEĞİŞMEZ) · **ADR-032 + Amd1** (jobKinds routing — DEĞİŞMEZ) · **ADR-027 Amd1** (bill-receipt — bu kararın **KAPSAMI DIŞINDA**). İlgili ders: [[feedback_visual_decisions_render_real_output]] (görsel kararda gerçek renderer'la kâğıt-eşdeğeri çıktı üret — bu karar tam olarak öyle alındı).
- **Kapsam (dosya)**: `apps/api/src/print/raster/canvas-render.ts` (yeni `icon()` builder adımı) · `apps/api/src/print/raster/icons.ts` (**yeni** — saf çizim fonksiyonları) · `apps/api/src/print/templates/cancel-receipt.ts` · `apps/api/src/print/templates/kitchen-receipt.ts` (**yalnız `buildLayoutB`**).
- **Neden ADR-004 Amendment (yeni ADR değil):** Amd5/6/7/9 kriteri — yeni server/cross-service runtime kontratı (endpoint / migration / payload-şeması / agent-kontratı) getiren → yeni ADR; getirmeyen → amendment. Bu iş yalnız **mevcut raster fiş çıktısının görsel içeriğine** dokunur: `print_jobs.payload` şekli (`{kind, meta, bytesBase64}`) AYNI · **MIGRATION YOK** · **exe/print-agent/MSI/config DEĞİŞMEZ** · yeni bağımlılık YOK (`@napi-rs/canvas` zaten Amd9 ile kurulu). → Amendment doğru araç.

### Bağlam

**Kullanıcı gözlemi (İlhan, 2026-07-29):** Mutfaktaki personel **iptal fişlerini** (cancel-receipt) ve **paket sipariş mutfak fişlerini** (kitchen-receipt Layout B) normal **masa mutfak fişlerinden** (Layout A) görsel olarak ayırt edemiyor. Üçü de aynı font ailesi, aynı çizgi stili, aynı yerleşim mantığını kullanıyor; **tek fark başlık metninin kelimeleri**. Yoğun serviste, tezgâha düşen fişe bir saniye bakan personel için "kelime okuma" yeterli bir sinyal değil — silüet farkı gerekiyor (CLAUDE.md öncelik-3: yoğun saatte iş akışı kesilmemeli).

**Mevcut durum (kod-doğrulanmış, 2026-07-29):**
- `apps/api/src/print/raster/canvas-render.ts` — `ReceiptCanvas` sınıfı, `@napi-rs/canvas` (Skia) ile 576px (80mm @ 203 dpi) bitmap çiziyor. Builder metodları: `centered` / `left` / `leftRight` / `itemRow` / `rule` / `gap`. **Ham `SKRSContext2D`'ye çizim erişimi YOK** (private) — sınıf bugün "saf-tipografi" sınırında (dosya başlığı yorumu: "Çizim saf-tipografi... ESC/POS baytı ÜRETMEZ").
- `templates/cancel-receipt.ts` → `renderCancelReceipt()`: başlık zaten "KALEM İPTAL" / "ADİSYON İPTAL" (`SIZES.title`, bold, ortalı) — ama **görsel** (şekil/ikon) ayırt edici yok.
- `templates/kitchen-receipt.ts` → tek fonksiyon içinde `order_type` ile dallanma: `buildLayoutA` (masa/dine_in) · `buildLayoutB` (takeaway/delivery). Layout B'de ortalı işletme-adı başlığı var ama Layout A ile aynı "sıradan fiş" hissini veriyor.

**Karar yöntemi:** İki aday **gerçek renderer** ile PNG olarak basılıp kullanıcıya gösterildi (4 aday görsel):
- **(A)** Fişin en üstüne **sade/düz vektör ikon** — beyaz zemin, siyah çizgi.
- **(B)** **Siyah dolgulu ters-baskı banner** içinde ikon + metin etiketi ("İPTAL" / "PAKET").

### Kararlar (K1–K5)

**K1 — Aday A seçildi (her iki fiş türü için).** Sade/düz vektör ikon; **banner / ters-baskı YOK**, **ek metin etiketi YOK** (başlık metni zaten var, tekrar etmez).

**K2 — İptal fişi (`cancel-receipt.ts`).** Mevcut "KALEM İPTAL" / "ADİSYON İPTAL" başlığının **HEMEN ÜSTÜNE**, **X işareti**: çapraz iki kalın çizgi, ~60px çap, siyah, düz beyaz zemin.

**K3 — Paket mutfak fişi (`kitchen-receipt.ts` → `buildLayoutB`).** Mevcut ortalı işletme-adı başlığının **HEMEN ÜSTÜNE**, **basit çizgi-sanatı bisiklet ikonu**: iki tekerlek dairesi + kadraj çizgileri, ~60px çap, siyah, düz beyaz zemin.

**K4 — Masa (dine_in) mutfak fişi `buildLayoutA` DEĞİŞMEZ.** İkon eklenmez. Layout A **referans/varsayılan** fiştir; ayırt edicilik "istisnayı işaretle" mantığıyla kurulur (üçünü de işaretlemek sinyali sulandırır) ve kapsam kilidi bunu gerektirir.

**K5 — İkon = saf vektör, font/emoji BAĞIMSIZ.** İkonlar canvas 2D primitifleriyle (`arc` / `moveTo` / `lineTo` / `stroke`) çizilir. **Emoji/glyph KULLANILMAZ:** (a) gömülü DejaVu Sans TTF'de emoji glyph'i yok → tofu basar; (b) termal 1-bit raster'da renkli emoji zaten güvenilir basmaz (Amd9'un tüm kazanımı piksel-determinizmiydi).

### Teknik çerçeve (mimari sınır — detay implementer'a)

**Renderer API genişletmesi.** `ReceiptCanvas`'a **genel-amaçlı** bir builder adımı eklenir; mevcut `DrawCommand` desenine (`{ height, draw(ctx, top) }`) birebir uyar ve ham `SKRSContext2D`'yi çizim closure'ına enjekte eder — iç mimarisi `rule()` / `gap()` ile aynı:

`icon(draw: (ctx, cx, cy) => void, heightPx: number): this`

**Sınır tartışması (açıkça kayda geçer):** bu, sınıfın "saf-tipografi" sınırını hafifçe genişletir. **Sınırı BOZMAZ:** vektör çizim de saf çizimdir, ESC/POS baytı hâlâ üretilmez, tek geçişli ölç-sonra-çiz akışı korunur (`heightPx` çağıran tarafından bildirilir). Yalnızca text-only olan komut setine bir **vektör-çizim komutu** eklenir; dosya başlığı yorumu buna göre güncellenir.

**Neden genelleştirilmiş `icon()`, template-özel one-off değil:** (a) iki ayrı template aynı ihtiyaca sahip — one-off yazmak çizim/yükseklik/merkezleme mantığını iki kez kopyalar (v3'ten taşınan en büyük dersimiz duplicated logic); (b) `ReceiptCanvas`'ın yükseklik-muhasebesi kapsüllenmiş durumda; dışarıdan `ctx`'e sızmak (private'ı gevşetmek) sınıfın invaryantını gerçekten kırardı, `icon()` ise onu korur; (c) ileride başka fiş türleri de ikon isteyebilir (v5.1) — o zaman API değil yalnız çizim fonksiyonu eklenir.

**Çizim fonksiyonlarının yeri:** `apps/api/src/print/raster/icons.ts` (**yeni dosya**) — `drawCancelIcon` / `drawTakeawayIcon` gibi **saf fonksiyonlar**. `canvas-render.ts`'in kendisine GÖMÜLMEZ (renderer genel-amaçlı kalır, ikon kataloğu ayrı); template dosyaları import eder.

### Kapsam kilidi

- **Yalnız iki fiş türü** etkilenir: iptal (cancel-receipt) + paket mutfak (kitchen Layout B).
- **Kasa/adisyon fişi (bill-receipt, ADR-027 Amd1) KAPSAM DIŞI** — dokunulmaz.
- **Yönetilebilir/yapılandırılabilir ikon seti YOK** (admin'den ikon seçme/yükleme). Şimdilik **sabit iki ikon**, hardcoded çizim fonksiyonu. İhtiyaç doğarsa v5.1.

### Değerlendirilen alternatifler (reddedilenler)

- **(B) Siyah dolgulu ters-baskı banner + metin etiketi ("İPTAL"/"PAKET"):** RED — ürün sahibi tercihi. Ayrıca: geniş siyah dolgu termal kâğıtta çok mürekkep/ısı ister (kafa ısınması + soluk baskı riski), metin etiketi hemen altındaki başlığı tekrar eder, ters-baskı 1-bit threshold'da kenar-kirlenmesine daha duyarlı.
- **Yalnız metinsel farklılaştırma (başlığı daha da büyüt / çerçevele):** RED — sorun zaten "metin okumak zaman alıyor". Aynı tipografik dilde kalan her çözüm bir saniyelik silüet-tanımayı sağlamaz.
- **Emoji/Unicode sembol (❌ 🚲) fiş metnine:** RED — DejaVu Sans'ta glyph yok (tofu) + termal 1-bit raster'da renkli emoji güvenilmez (K5).
- **Layout A'ya da bir ikon ("masa" ikonu) ekle — üç fiş üçe ayrılsın:** RED — kapsam kilidi + sinyal ekonomisi: varsayılanı da işaretlemek istisnanın dikkat-çekiciliğini düşürür. Layout A referans noktası kalır (K4).
- **`ReceiptCanvas`'ın private `ctx`'ini public yap, template kendi çizsin:** RED — sınıfın yükseklik-muhasebesi/tek-geçiş invaryantını kırar; her template kendi merkezleme matematiğini kopyalar. `icon()` builder adımı invaryantı korur.
- **PNG asset gömüp bitmap olarak bas:** RED — repoya binary asset + ölçekleme/threshold artefaktı; ~60px basit geometri için vektör çizim hem daha keskin hem bağımlılıksız.

### Sonuçlar

- (+) Mutfak personeli fişi **bir saniyede silüetten** ayırt eder — iptal (X) ve paket (bisiklet) artık "okunmadan" tanınır. Kullanıcının bildirdiği operasyonel sorun doğrudan kapanır.
- (+) **Cutover/rollout riski ÇOK DÜŞÜK:** yalnız `apps/api` render katmanı; MIGRATION YOK, `print_jobs.payload` şekli AYNI, exe/print-agent/MSI/config/nssm-env DEĞİŞMEZ, **yeni bağımlılık YOK** → normal API-deploy (`git push prod` + shared-types dist build + `pm2 restart pos-api`).
- (+) `icon()` API'si **yeniden kullanılabilir** — gelecekteki fiş türleri (v5.1) yalnız `icons.ts`'e bir saf fonksiyon ekler, renderer'a dokunmaz.
- (+) Font/emoji bağımsız saf vektör → **piksel-deterministik**, Amd9'un codepage/glyph bağımsızlığı kazanımını korur; JP80H/POS-80 ayrımı yok.
- (−) `ReceiptCanvas`'ın "saf-tipografi" sınırı genişler → 6 ay sonra okuyan için dosya başlığı yorumu ve bu Amendment birlikte okunmalı (yorum güncellenerek telafi edilir).
- (−) İkon geometrisi **hardcoded** (yapılandırılamaz); ikon değişikliği kod değişikliği + deploy gerektirir. Bilinçli ödünleşim (kapsam kilidi).
- (−) Fiş boyu her iki türde **~60px + boşluk** uzar (~4-5mm kâğıt/fiş) — ihmal edilebilir ama kâğıt tüketimine küçük ek.
- (−) **Fiziksel DoD [USER]'a bağlı:** ~60px çizgi kalınlığının JP80H'de 1-bit threshold sonrası net basıp basmadığı yalnız kâğıtta doğrulanır (çok ince çizgi kaybolabilir / çok kalın bulanabilir). İlgili ders: [[feedback_calibrate_physical_constants_on_paper]] — aday bas + karşılaştır, sınırdaki değeri alma.

### Definition of Done (implementer — bu Amendment Accepted olduktan SONRA)

- [ ] `canvas-render.ts`: `icon(draw, heightPx)` builder adımı — mevcut `DrawCommand` (`{height, draw(ctx, top)}`) desenine uyar, `rule()`/`gap()` ile aynı iç mimari; ham `SKRSContext2D` + merkez koordinatı (`cx`, `cy`) closure'a enjekte edilir. Dosya başlığı yorumu güncellenir ("saf-tipografi" → "saf-tipografi + vektör çizim; ESC/POS baytı ÜRETMEZ"). `any` yok.
- [ ] `apps/api/src/print/raster/icons.ts` (**yeni**): `drawCancelIcon` (X — çapraz iki kalın çizgi, ~60px) + `drawTakeawayIcon` (bisiklet — iki tekerlek dairesi + kadraj çizgileri, ~60px). Saf fonksiyonlar, template'ler import eder; `canvas-render.ts`'e gömülmez.
- [ ] `cancel-receipt.ts`: "KALEM İPTAL"/"ADİSYON İPTAL" başlığının **hemen üstüne** `icon(drawCancelIcon, …)` (K2). Başlık metni DEĞİŞMEZ.
- [ ] `kitchen-receipt.ts` → **yalnız `buildLayoutB`**: ortalı işletme-adı başlığının **hemen üstüne** `icon(drawTakeawayIcon, …)` (K3). **`buildLayoutA`'ya DOKUNULMAZ** (K4) — diff'te doğrula.
- [ ] `bill-receipt.ts` **DOKUNULMAZ** (kapsam dışı) — diff'te doğrula.
- [ ] Test: `icon()` yükseklik-muhasebesi unit (toplam H'ye `heightPx` eklenir) + cancel/kitchen-B render-smoke (throw etmez, çıktı > 0, yükseklik ikonsuz sürümden ~60px fazla) + **kitchen Layout A regresyon** (çıktı yüksekliği/ yapısı değişmedi).
- [ ] **Görsel doğrulama (merge ÖNCESİ):** gerçek renderer ile her iki fişin **PNG çıktısı** üretilir ve dosyaya yazılıp kullanıcıya AÇILARAK gösterilir ([[feedback_visual_decisions_render_real_output]] — Read ile açılan görsel kullanıcıya görünmez).
- [ ] **hci-reviewer onayı ZORUNLU** (CLAUDE.md core directive 3 — basılı fiş de kullanıcı arayüzüdür): ikon-başlık hiyerarşisi, dikey ritim, uzaktan-tanınırlık. i18n-gate UYGULANMAZ (server-render sabit-TR; Amd5/6/9 emsali) — ikonlarda metin yok.
- [ ] YENİ MIGRATION YOK · `print_jobs.payload` şekli AYNI · exe/print-agent/MSI/config/nssm-env DEĞİŞMEZ · **yeni bağımlılık YOK** — doğrula.
- [ ] **Fiziksel kağıt-smoke [USER, dükkan-PC]:** JP80H mutfak — (a) iptal fişinde X net basıyor mu, (b) paket fişinde bisiklet **tanınabilir** mi (çizgi kalınlığı 1-bit threshold sonrası kaybolmuyor/bulanmıyor), (c) masa fişi **değişmemiş** mi. Çizgi kalınlığı sınırdaysa kâğıtta kalibre et, sınırdaki değeri alma.
- [ ] `any` yok; strict geçer; cerrahi (yalnız whitelist dosyalar); tam-suite + CI yeşil.

<!-- ADR-004 Amendment 10 ACCEPTED (2026-07-29) — FİŞ TÜRÜ VEKTÖR İKONU: iptal=X + paket-mutfak=bisiklet görsel-ayırt-edicilik. İlhan-gözlem: mutfak-personeli iptal-fişi(cancel-receipt) ve paket-mutfak-fişi(kitchen-Layout-B) ile normal-masa-fişini(Layout-A) AYIRT-EDEMİYOR — üçü-de-aynı-font/çizgi/yerleşim, tek-fark-başlık-KELİMESİ; yoğun-serviste-kelime-okuma-yetersiz-sinyal(silüet-farkı-gerek, CLAUDE.md-öncelik-3). KARAR-YÖNTEMİ: 4-aday-PNG GERÇEK-RENDERER'la basılıp gösterildi ([[feedback_visual_decisions_render_real_output]]); aday-A=sade/düz-vektör-ikon(beyaz-zemin-siyah-çizgi) vs aday-B=siyah-dolgulu-TERS-BASKI-banner+metin-etiketi(İPTAL/PAKET); İlhan: "ikisi de A". KARARLAR: K1-aday-A-her-iki-fiş-için(banner/ters-baskı-YOK, ek-metin-etiketi-YOK-başlık-zaten-var). K2-CANCEL: "KALEM-İPTAL"/"ADİSYON-İPTAL"-başlığının-HEMEN-ÜSTÜNE X-işareti(çapraz-iki-kalın-çizgi ~60px-çap siyah-düz-beyaz-zemin). K3-KITCHEN-buildLayoutB(takeaway/delivery): ortalı-işletme-adı-başlığının-HEMEN-ÜSTÜNE basit-çizgi-sanatı-BİSİKLET(iki-tekerlek-dairesi+kadraj-çizgileri ~60px siyah-düz-zemin). K4-buildLayoutA(dine_in/masa)-DEĞİŞMEZ-ikon-YOK(referans/varsayılan-fiş; "istisnayı-işaretle"-mantığı+kapsam-kilidi; üçünü-de-işaretlemek-sinyali-sulandırır). K5-İKON=SAF-VEKTÖR-font/emoji-BAĞIMSIZ(canvas-2D arc/moveTo/lineTo/stroke); emoji/glyph-KULLANILMAZ çünkü (a)gömülü-DejaVu-Sans'ta-emoji-glyph-YOK→tofu (b)termal-1-bit-raster'da-renkli-emoji-güvenilmez(Amd9-piksel-determinizmi). TEKNİK-ÇERÇEVE: ReceiptCanvas'a GENEL-AMAÇLI builder-adımı `icon(draw:(ctx,cx,cy)=>void, heightPx:number):this` — mevcut DrawCommand({height,draw(ctx,top)})-desenine-birebir-uyar, ham-SKRSContext2D'yi-closure'a-enjekte-eder, iç-mimari rule()/gap()-ile-AYNI. SINIR-TARTIŞMASI-kayda-geçer: sınıfın-"saf-tipografi"-sınırı-hafifçe-genişler ama BOZULMAZ (vektör-çizim-de-saf-çizim; ESC/POS-baytı-hâlâ-üretilmez; ölç-sonra-çiz-tek-geçiş-korunur çünkü heightPx-çağıran-bildirir); dosya-başlığı-yorumu-güncellenir. NEDEN-genelleştirilmiş-icon()-yerine-template-özel-one-off-DEĞİL: (a)iki-template-aynı-ihtiyaç→one-off-çizim/yükseklik/merkezleme-mantığını-2×-kopyalar(duplicated-logic) (b)yükseklik-muhasebesi-kapsüllü; dışarıdan-ctx'e-sızmak(private-gevşetme)-invaryantı-GERÇEKTEN-kırardı, icon()-korur (c)ileride-başka-fiş-türü-ikon-isteyebilir(v5.1)→yalnız-icons.ts'e-fonksiyon-eklenir-API-değil. ÇİZİM-FONKSİYONU-YERİ: apps/api/src/print/raster/icons.ts(YENİ) drawCancelIcon/drawTakeawayIcon-SAF-fonksiyonlar; canvas-render.ts'e-GÖMÜLMEZ(renderer-genel-amaçlı-kalır, ikon-kataloğu-ayrı), template'ler-import-eder. KAPSAM-KİLİDİ: yalnız-2-fiş-türü(iptal+paket-mutfak); KASA/ADİSYON-FİŞİ(bill-receipt ADR-027-Amd1)-KAPSAM-DIŞI-dokunulmaz; yönetilebilir/yapılandırılabilir-İKON-SETİ-YOK(admin-ikon-seç/yükle)→sabit-2-ikon-hardcoded, gerekirse-v5.1. ALTERNATİF-RED: (B)siyah-dolgulu-ters-baskı-banner+metin-etiketi(ürün-sahibi-tercihi-değil; ayrıca-geniş-siyah-dolgu-termal-kâğıtta-çok-ısı/mürekkep-kafa-ısınması+soluk-baskı, metin-etiketi-alttaki-başlığı-tekrar-eder, ters-baskı-1-bit-threshold'da-kenar-kirlenmesine-duyarlı) · yalnız-metinsel-farklılaştırma-başlığı-büyüt/çerçevele(sorun-zaten-metin-okumak-zaman-alıyor; aynı-tipografik-dilde-kalan-çözüm-1-saniyelik-silüet-tanımayı-sağlamaz) · emoji/Unicode-sembol-❌🚲(DejaVu-glyph-yok-tofu+termal-1-bit-güvenilmez) · Layout-A'ya-da-masa-ikonu-üçü-üçe-ayrılsın(kapsam-kilidi+sinyal-ekonomisi: varsayılanı-işaretlemek-istisnanın-dikkat-çekiciliğini-düşürür) · ReceiptCanvas-private-ctx'i-public-yap-template-kendi-çizsin(yükseklik-muhasebesi/tek-geçiş-invaryantını-kırar+merkezleme-matematiği-kopyalanır) · PNG-asset-gömüp-bitmap-bas(repoya-binary+ölçekleme/threshold-artefaktı; ~60px-basit-geometri-için-vektör-daha-keskin+bağımlılıksız). SONUÇ(+): 1-saniyede-silüetten-ayırt(operasyonel-sorun-doğrudan-kapanır) · rollout-riski-ÇOK-DÜŞÜK(yalnız-apps/api-render; MIGRATION-YOK, payload-şekli-AYNI, exe/print-agent/MSI/config/nssm-env-DEĞİŞMEZ, YENİ-BAĞIMLILIK-YOK-@napi-rs/canvas-Amd9'dan-kurulu → normal-API-deploy git-push-prod+shared-types-dist+pm2-restart) · icon()-yeniden-kullanılabilir(v5.1-yalnız-icons.ts) · font/emoji-bağımsız-piksel-deterministik(Amd9-kazanımı-korunur JP80H/POS80-ayrımı-yok). SONUÇ(−): ReceiptCanvas-"saf-tipografi"-sınırı-genişler(6-ay-sonra-dosya-yorumu+bu-Amd-birlikte-okunmalı) · ikon-geometrisi-HARDCODED-değişiklik=kod+deploy(bilinçli-ödünleşim) · fiş-boyu-~60px+boşluk-uzar(~4-5mm/fiş-kâğıt) · FİZİKSEL-DoD-[USER]-bağlı: ~60px-çizgi-kalınlığı-JP80H-1-bit-threshold-sonrası-net-basıyor-mu(ince→kaybolur/kalın→bulanır) — [[feedback_calibrate_physical_constants_on_paper]] aday-bas+karşılaştır-SINIRDAKİ-DEĞERİ-ALMA. NEDEN-Amd-değil-yeni-ADR: Amd5/6/7/9-kriteri-yeni-runtime-kontratı(endpoint/migration/payload-şeması/agent-kontratı)-YOK→amendment; yalnız-mevcut-raster-fiş-GÖRSEL-İÇERİĞİ. İlişki: ADR-004-Amd9(raster-ReceiptCanvas-komut-setini-genişletir)/Amd5(kitchen-2-layout)/Amd6(cancel)/Amd7-8(DEĞİŞMEZ) · ADR-032+Amd1(routing-DEĞİŞMEZ) · ADR-027-Amd1(bill-KAPSAM-DIŞI). DoD: icon()-builder+dosya-yorumu-güncelle · icons.ts-YENİ(drawCancelIcon/drawTakeawayIcon) · cancel-receipt-başlık-üstü-X · kitchen-buildLayoutB-başlık-üstü-bisiklet · buildLayoutA-DOKUNULMAZ-diff-doğrula · bill-receipt-DOKUNULMAZ-diff-doğrula · test(icon-yükseklik-muhasebesi-unit + cancel/kitchen-B-render-smoke-yükseklik~60px-fazla + Layout-A-REGRESYON) · GÖRSEL-DOĞRULAMA-merge-öncesi(gerçek-renderer-PNG-dosyaya-yaz+AÇ, Read-görünmez) · HCI-REVIEWER-ZORUNLU(core-directive-3: basılı-fiş-de-UI; i18n-gate-UYGULANMAZ-server-render-sabit-TR-ikonlarda-metin-yok) · MIGRATION/payload/exe/bağımlılık-DEĞİŞMEZ-doğrula · FİZİKSEL-SMOKE[USER-JP80H: X-net-mi + bisiklet-tanınabilir-mi + masa-fişi-değişmemiş-mi; sınırdaysa-kâğıtta-kalibre] · any-yok/strict/cerrahi/CI-yeşil. -->

---

## ADR-004 Amendment 11 — İptal Fişinde Müşteri ADI (Amd6 A8'in PII kararını ADR-032 Amd3 K14 ile hizalar)

- **Durum**: **Accepted (2026-07-29 — ürün sahibi İlhan kararı; canlı gözlem üzerine alındı.)**
- **Tarih**: 2026-07-29
- **İlişki**: **ADR-004 Amd6 A8** — bu Amendment onun "müşteri adı da basılmaz" hükmünü **ÜZERİNE YAZAR / GEÇERSİZ KILAR**; Amd6 metni **tarihsel kayıt olarak olduğu gibi KALIR** (proje konvansiyonu — bkz. Amd9'un Amd3'ü geçersiz kılma deseni). · **ADR-032 Amd3 K14** (normal paket mutfak fişinde müşteri ADI bilinçli KORUNDU — bu kararın kaynağı ve birebir emsali; `kitchen-receipt.ts buildLayoutB` + `enqueue-kitchen-job.ts` adım 6) · **ADR-004 Amd5** (kitchen 2-layout; kurye adres bloğu) · **ADR-024** (audit/meta PII-safe — DEĞİŞMEZ) · **ADR-004 Amd10** (aynı gün, aynı iki fiş dosyasına dokunan önceki Amendment).
- **Kapsam (dosya)**: `apps/api/src/print/templates/cancel-receipt.ts` (interface +1 alan, render +1 koşullu satır) · `apps/api/src/print/enqueue-cancel-job.ts` (order fetch'e `customer_id` + `customers` canlı join).
- **Neden ADR-004 Amendment (yeni ADR değil):** Amd5/6/9/10 kriteri — yeni endpoint / migration / `print_jobs.payload` şeması / agent-kontratı getiren → yeni ADR; getirmeyen → amendment. Burada **MIGRATION YOK**, payload şekli (`{kind, meta, bytesBase64}`) **AYNI**, exe/print-agent/MSI/config **DEĞİŞMEZ**, yeni bağımlılık YOK. Yalnız mevcut `renderCancelReceipt`'e bir alan eklenir + `enqueue-cancel-job.ts`'e **zaten `enqueue-kitchen-job.ts`'te var olan** bir sorgu deseni kopyalanır.

### Bağlam

**Kullanıcı gözlemi (İlhan, canlı, 2026-07-29):** "iptal ve bisiklet başarılı ancak paket siparişi iptal ettiğimizde mutfakta çıkan fişte müşteri bilgileri kayboluyor."

**Kök neden (bu oturumda kod-doğrulandı): iki karar çelişiyor, ikincisi birincisini hiç güncellemedi.**

1. **ADR-004 Amd6 A8 (2026-07-15, S96)** — "İptal fişi müşteri PII TAŞIMAZ… müşteri adı/telefon/adres BASMAZ — mutfak yalnız 'bu ürünleri yapma' bilgisine ihtiyaç duyar (Amd5'in kurye-fişindeki adres bloğu burada YOK, **takeaway iptalinde bile**)." Bu hüküm koda birebir yansıdı: `CancelReceiptParams`'ta `customer_name` **YOK**, `enqueue-cancel-job.ts` order fetch'i `customer_id`'yi **hiç çekmiyor** (yalnız `order_type/order_no/table_code_snapshot/area_name_snapshot/waiter_user_id`).
2. **ADR-032 Amd3 K14 (2026-07-21 — Amd6'dan 6 gün SONRA)** — normal paket **mutfak fişini** (`buildLayoutB`) sadeleştirdi: telefon / adres / tarif / ödeme kaldırıldı, ama müşteri **ADI BİLİNÇLİ olarak bırakıldı**. Gerekçe (kod yorumu): *"ad, paketleme sırasında poşetleri ayırt etmenin doğal aracı."* `enqueue-kitchen-job.ts` adım 6 bunu uygular: `order.order_type !== 'dine_in' && order.customer_id !== null` → `customers.full_name` **canlı join** (snapshot değil), yalnız İSİM.

**Sonuç (sahadaki tutarsızlık):** Bugün normal paket mutfak fişinde "Müşteri: Ahmet Yılmaz" satırı **VAR** (K14), aynı siparişin **iptal fişinde YOK** (Amd6 A8, hiç revize edilmedi). K14 hiçbir zaman iptal fişine yansıtılmadı.

**Operasyonel etki (kozmetik değil):** Yoğun paket servisinde eş-zamanlı birden fazla paket varken, bir sipariş iptal edildiğinde mutfak **hangi müşterinin/poşetin** iptal edildiğini fişten ANLAYAMIYOR — elde yalnız adisyon no + "PAKET" etiketi var. Mutfak, K14 sayesinde zaten "isimle poşet ayırma" alışkanlığı kazandı; iptal anında tam da o referans noktası kayboluyor. (CLAUDE.md öncelik-3: yoğun saatte iş akışı kesilmemeli.)

### Kararlar (K1–K4)

**K1 — İptal fişi, YALNIZ takeaway/delivery dalında müşteri ADINI basar.** Telefon / adres / tarif / ödeme **YOK** → ADR-032 Amd3 K14 ile **TAM TUTARLI** PII politikası. **dine_in iptal fişi DEĞİŞMEZ** (o dalda müşteri kavramı zaten yok).

**K2 — Veri kaynağı: `enqueue-kitchen-job.ts` adım 6'nın BİREBİR aynı deseni.** `enqueue-cancel-job.ts`'in order fetch'ine `customer_id` eklenir; `order.order_type !== 'dine_in' && order.customer_id !== null` ise `customers.full_name` **canlı join** ile çekilir (tenant filtreli). **Order'a snapshot'lanmaz** — K8 emsali: fiş sipariş/iptal ANINDA basılır, o anki ad doğru addır. Müşterisiz manuel pakette `null` kalır → satır düşer, çökmez.

**K3 — `CancelReceiptParams`'a `customer_name: string | null` eklenir.** Render koşulu: `order_type !== 'dine_in'` **VE** `customer_name !== null` → "Müşteri: X" satırı. **Konum:** kimlik bloğunun içinde — tarih-saat + "Adisyon No / PAKET" + garson satırlarının **hemen ardından**, kalemler çizgisinden ÖNCE; `kitchen-receipt.ts buildLayoutB`'nin müşteri-bloğu konumuyla **TUTARLI** (aynı görsel dil, yeni tasarım kararı yok).

**K4 — Meta PII-safe kuralı DEĞİŞMEZ (ADR-024).** Müşteri adı yalnız **fiş bytes'ının İÇİNDE** taşınır; `print_jobs.meta` JSONB'sine **YAZILMAZ** (mevcut `enqueue-kitchen-job.ts` yorumu: "müşteri adı/telefon/adres META'ya GİRMEZ — yalnız `bytesBase64` içinde").

### Kapsam kilidi

- **Yalnız müşteri ADI** — K14 ile birebir. **Telefon / adres / tarif / ödeme iptal fişine EKLENMEZ**; Amd6 A8'in bu kısmı **HÂLÂ GEÇERLİ**. Geçersiz kılınan tek hüküm: "müşteri **adı** da basılmaz".
- **dine_in (masa) iptal fişi DOKUNULMAZ.**
- **`kitchen-receipt.ts` / `bill-receipt.ts` DOKUNULMAZ** — kaynak/emsaldirler, değişmezler.

### Değerlendirilen alternatifler (reddedilenler)

- **Hiçbir şey yapma; mutfak adisyon no ile ayırt etsin:** RED — mutfak K14'ten beri **isimle** ayırt ediyor; iptal anında farklı bir zihinsel modele geçmesini beklemek, tam da hata maliyetinin en yüksek olduğu anda bilişsel yük ekler. Kullanıcı sorunu doğrudan bildirdi.
- **Ters yön: K14'ü geri al, normal paket fişinden de adı kaldır (tutarlılığı "ikisinde de yok" ile kur):** RED — K14 bilinçli ve **operasyonel olarak kanıtlanmış** bir karardı (poşet ayırma). Tutarlılığı, çalışan davranışı bozarak kurmak yanlış yönde hizalamadır.
- **İptal fişine telefon/adres de ekle (Amd5 kurye bloğunun tamamı):** RED — kapsam kilidi + KVKK veri-asgariliği. Mutfağın iptalde ihtiyacı **kimlik referansı**, teslimat verisi değil. Amd6 A8'in bu gerekçesi geçerliliğini koruyor.
- **Müşteri adını `orders`'a snapshot'la (iptal fişi eski adı bassın):** RED — yeni migration + `enqueue-kitchen-job.ts` ile desen ayrışması. K8 zaten canlı-join'i seçmişti; iki fiş aynı kaynaktan okumalı.
- **Adı `print_jobs.meta`'ya da yaz (debug/izlenebilirlik kolaylığı):** RED — ADR-024 PII-safe meta kuralının doğrudan ihlali; sorun giderme adisyon no ile zaten yapılabiliyor.
- **Yeni ADR aç (ADR-036):** RED — yeni runtime kontratı yok (bkz. "Neden Amendment").

### Sonuçlar

- (+) Mutfak, iptal fişinden **hangi poşetin** iptal edildiğini anında görür — kullanıcının bildirdiği canlı sorun doğrudan kapanır.
- (+) **PII politikası tek-kural haline gelir:** paket mutfak çıktısında (normal ve iptal) **yalnız ad**; telefon/adres/ödeme hiçbirinde yok. 6 ay sonra okuyan için tek cümlelik kural.
- (+) **Rollout riski ÇOK DÜŞÜK:** yalnız `apps/api`; MIGRATION YOK, payload şekli AYNI, exe/print-agent/MSI/config/nssm-env DEĞİŞMEZ, yeni bağımlılık YOK → normal API-deploy (`git push prod` + shared-types dist build + `pm2 restart pos-api`).
- (+) Desen kopyası (join) tek yerde ikinci kez görünür → ileride "müşteri adı nereden geliyor" sorusu tek cevaplı.
- (−) **Aynı canlı join iki enqueue dosyasında tekrar eder** (küçük duplicated logic). Bilinçli: paylaşılan yardımcıya çıkarmak bu Amendment'ın kapsamını cerrahi olmaktan çıkarır; üçüncü çağrı yeri doğarsa `resolve-item-stations.ts` emsaliyle yardımcıya çıkarılır (v5.1).
- (−) İptal fişinde **bir PII satırı daha** basılır (kâğıt, çöpe atıldığında). KVKK açısından normal paket fişiyle aynı maruziyet sınıfı — yeni bir kategori açılmıyor, envanter (ADR-024/KVKK paketi) zaten "mutfak fişinde müşteri adı" durumunu kapsıyor.
- (−) Amd6 A8 metni artık **kısmen bayat**; okuyan bu Amendment'ı görmezse yanlış kural uygular. Telafi: A8 tarihsel kayıt olarak kalır, bu Amendment ilişki satırında onu açıkça geçersiz kılar.

### Definition of Done (implementer — bu Amendment Accepted olduktan SONRA)

- [ ] `enqueue-cancel-job.ts`: implementer önce **`enqueue-kitchen-job.ts` adım 6'yı açıp BİREBİR karşılaştırır** ve aynı deseni kopyalar — order fetch'e `customer_id` (+ mevcut alanlar korunur), ardından `order_type !== 'dine_in' && customer_id !== null` koşullu `customers.full_name` join'i (tenant filtreli, `executeTakeFirst`, bulunamazsa `null`). Sapma varsa nedeni PR'da yazılır.
- [ ] `cancel-receipt.ts`: `CancelReceiptParams`'a `customer_name: string | null` (JSDoc'lu) + render'da K3 konumunda koşullu "Müşteri: X" satırı. Dosya başlığı yorumundaki "müşteri PII (takeaway'de bile)" ifadesi bu Amendment'a göre **güncellenir** (yalnız ad basılır; telefon/adres yok).
- [ ] **`kitchen-receipt.ts` / `bill-receipt.ts` DOKUNULMAZ** — diff'te doğrula.
- [ ] **`print_jobs.meta`'ya müşteri adı EKLENMEZ** (K4/ADR-024) — diff'te doğrula.
- [ ] Test: (a) takeaway + `customer_name` dolu → satır basılır; (b) takeaway + `customer_name === null` → satır yok, çökme yok; (c) **dine_in + `customer_name` dolu → satır BASILMAZ** (K1 koruması); (d) mevcut cancel-receipt testleri **regresyonsuz** geçer (yükseklik/yapı beklentileri güncellenirse gerekçesi yorumda).
- [ ] `enqueue-cancel-job` tarafında en az bir test: dine_in dalında `customers` sorgusu **hiç yapılmaz**.
- [ ] **hci-reviewer GEREKMEZ** — yalnız metin satırı ekleniyor; `kitchen-receipt` Layout B'nin müşteri satırıyla birebir aynı görsel dil, yeni tasarım kararı yok (CLAUDE.md core directive 3'ün istisnası burada gerekçeli). i18n-gate UYGULANMAZ (server-render sabit-TR; Amd5/6/9/10 emsali).
- [ ] YENİ MIGRATION YOK · `print_jobs.payload` şekli AYNI · exe/print-agent/MSI/config/nssm-env DEĞİŞMEZ · yeni bağımlılık YOK — doğrula.
- [ ] **Fiziksel kağıt-smoke [USER, dükkan-PC]:** müşterisi olan bir paket siparişi iptal → JP80H mutfak fişinde "Müşteri: …" satırı doğru konumda ve **Türkçe karakterler doğru** basıyor mu (raster; Amd9 → codepage ilgisiz, yine de gözle teyit); masa iptal fişi **değişmemiş** mi.
- [ ] `any` yok; strict geçer; cerrahi (yalnız iki whitelist dosya + testleri); tam-suite + CI yeşil.

<!-- ADR-004 Amendment 11 ACCEPTED (2026-07-29) — İPTAL FİŞİNDE MÜŞTERİ ADI; Amd6-A8'in "müşteri-adı-da-basılmaz" hükmünü GEÇERSİZ-KILAR (A8-metni-tarihsel-kayıt-KALIR, Amd9'un-Amd3-deseni). İLHAN-CANLI-GÖZLEM: "iptal ve bisiklet başarılı ancak paket siparişi iptal ettiğimizde mutfakta çıkan fişte müşteri bilgileri kayboluyor". KÖK-NEDEN(kod-doğrulandı): iki-karar-ÇELİŞİYOR — (1)Amd6-A8(2026-07-15-S96) iptal-fişi-müşteri-PII-TAŞIMAZ-"takeaway-iptalinde-bile"→CancelReceiptParams'ta-customer_name-YOK + enqueue-cancel-job-customer_id'yi-HİÇ-ÇEKMİYOR(yalnız order_type/order_no/table_code_snapshot/area_name_snapshot/waiter_user_id); (2)ADR-032-Amd3-K14(2026-07-21, 6-gün-SONRA) normal-paket-MUTFAK-fişinde(buildLayoutB) telefon/adres/tarif/ödeme-kaldırdı-ama-müşteri-ADINI-BİLİNÇLİ-BIRAKTI("ad, paketleme-sırasında-poşetleri-ayırt-etmenin-doğal-aracı") ve enqueue-kitchen-job-adım-6-canlı-join-uyguladı — K14-İPTAL-FİŞİNE-HİÇ-YANSITILMADI. ETKİ: yoğun-pakette-eş-zamanlı-siparişlerde mutfak-HANGİ-POŞETİN-iptal-edildiğini-anlayamıyor(elde-yalnız-adisyon-no+PAKET); mutfak-K14'ten-beri-İSİMLE-ayırıyor→referans-noktası-tam-iptal-anında-kayboluyor(öncelik-3). KARARLAR: K1-iptal-fişi-YALNIZ-takeaway/delivery-dalında-müşteri-ADINI-basar(telefon/adres/tarif/ödeme-YOK → K14-ile-TAM-TUTARLI); dine_in-iptal-fişi-DEĞİŞMEZ. K2-VERİ-KAYNAĞI=enqueue-kitchen-job-adım-6'nın-BİREBİR-AYNI-deseni: order-fetch'e-customer_id + (order_type!=='dine_in' && customer_id!==null)→customers.full_name-CANLI-JOIN(tenant-filtreli); order'a-SNAPSHOT'LANMAZ(K8-emsali, fiş-iptal-ANINDA-basılır); müşterisiz-manuel-pakette-null→satır-düşer-çökmez. K3-CancelReceiptParams'a customer_name:string|null; render-koşulu order_type!=='dine_in' VE customer_name!==null→"Müşteri: X"; KONUM=kimlik-bloğunda(tarih-saat+Adisyon-No/PAKET+garson-satırlarının-HEMEN-ARDINDAN, kalemlerden-ÖNCE) buildLayoutB-müşteri-bloğu-konumuyla-TUTARLI. K4-META-PII-SAFE-DEĞİŞMEZ(ADR-024): ad-yalnız-bytesBase64-İÇİNDE, print_jobs.meta'ya-YAZILMAZ. KAPSAM-KİLİDİ: yalnız-ADI(K14-birebir); telefon/adres/tarif/ödeme-EKLENMEZ(A8'in-o-kısmı-HÂLÂ-GEÇERLİ, geçersiz-kılınan-tek-hüküm-"adı-da-basılmaz"); dine_in-DOKUNULMAZ; kitchen-receipt/bill-receipt-DOKUNULMAZ. ALTERNATİF-RED: hiçbir-şey-yapma-adisyon-no-yetsin(mutfak-K14'ten-beri-isimle-ayırıyor; hata-maliyeti-en-yüksek-anda-model-değiştirme) · TERS-YÖN-K14'ü-geri-al-normal-fişten-de-adı-kaldır(K14-operasyonel-kanıtlı; tutarlılığı-çalışan-davranışı-bozarak-kurma) · telefon/adres-de-ekle-Amd5-kurye-bloğu(kapsam-kilidi+KVKK-veri-asgariliği; iptalde-ihtiyaç-KİMLİK-REFERANSI-teslimat-verisi-değil) · orders'a-ad-SNAPSHOT'la(yeni-migration+kitchen-ile-desen-ayrışması; K8-canlı-join-seçmişti) · meta'ya-da-yaz-debug-kolaylığı(ADR-024-doğrudan-ihlali) · yeni-ADR-036(yeni-runtime-kontratı-yok). NEDEN-Amd-değil-yeni-ADR: Amd5/6/9/10-kriteri — MIGRATION-YOK, payload-şekli-AYNI, exe/print-agent/MSI/config-DEĞİŞMEZ, bağımlılık-YOK; yalnız-renderCancelReceipt'e-1-alan + enqueue-cancel-job'a-ZATEN-VAR-OLAN-sorgu-deseni-kopyası. SONUÇ(+): mutfak-hangi-poşet-anında-görür(canlı-sorun-kapanır) · PII-politikası-TEK-KURAL(paket-mutfak-çıktısında-normal-ve-iptal: yalnız-ad) · rollout-riski-ÇOK-DÜŞÜK(normal-API-deploy) · "ad-nereden-geliyor"-tek-cevaplı. SONUÇ(−): aynı-canlı-join-İKİ-enqueue-dosyasında-tekrar(bilinçli; 3.-çağrı-yeri-doğarsa-resolve-item-stations-emsaliyle-yardımcıya-çıkar-v5.1) · iptal-fişinde-1-PII-satırı-daha-kâğıtta(normal-paket-fişiyle-AYNI-maruziyet-sınıfı, yeni-kategori-yok) · A8-metni-kısmen-BAYAT(telafi: ilişki-satırı-açıkça-geçersiz-kılar). DoD: enqueue-cancel-job-implementer-ÖNCE-enqueue-kitchen-job-adım-6'yı-AÇIP-BİREBİR-KARŞILAŞTIRIR-sonra-kopyalar(sapma→PR'da-gerekçe) · cancel-receipt-interface+koşullu-satır+dosya-başlığı-yorumu-güncelle · kitchen/bill-receipt-DOKUNULMAZ-diff-doğrula · meta'ya-ad-EKLENMEZ-diff-doğrula · TEST(takeaway-adlı→satır-var / takeaway-null→satır-yok-çökme-yok / dine_in-adlı→satır-BASILMAZ / mevcut-cancel-testleri-REGRESYONSUZ / dine_in'de-customers-sorgusu-HİÇ-YAPILMAZ) · HCI-REVIEWER-GEREKMEZ(yalnız-metin-satırı; Layout-B-müşteri-satırıyla-birebir-aynı-görsel-dil, yeni-tasarım-kararı-yok; i18n-gate-UYGULANMAZ-server-render-sabit-TR) · MIGRATION/payload/exe/bağımlılık-DEĞİŞMEZ-doğrula · FİZİKSEL-SMOKE[USER: müşterili-paket-iptal→JP80H'de-"Müşteri:"-satırı-doğru-konum+Türkçe-doğru; masa-iptal-fişi-değişmemiş-mi] · any-yok/strict/cerrahi/CI-yeşil. -->

---

## ADR-004 Amendment 12 — İptal Fişi Buzzer Farklılaştırması (5 bip; sesle ayırt edicilik, Amd10'un ses karşılığı)

- **Durum**: **Accepted (2026-07-31 — ürün sahibi İlhan kararı, AskUserQuestion ile 3 seçenekten seçildi.)**
- **Tarih**: 2026-07-31
- **İlişki**: **ADR-004 Amendment 8** (`buzzer()` fonksiyonu ve varsayılan 3-bip/duration-2 zarfı — bu Amendment onu DEĞİŞTİRMEZ, yalnız `wrapPrintJob`'a opsiyonel parametre ekler) · **ADR-004 Amendment 10** (aynı ihtiyacın görsel karşılığı — iptal fişine X ikonu; bu Amendment onun ses eşleniği) · **ADR-004 Amendment 9** (raster zarf — `wrapPrintJob` imzası burada genişletilir).
- **Kapsam (dosya)**: `apps/api/src/print/raster/raster-encode.ts` (`wrapPrintJob`'a opsiyonel 3. parametre `buzzerCount`) · `apps/api/src/print/templates/cancel-receipt.ts` (`wrapPrintJob(..., 5)` çağrısı) · ikisinin test dosyaları.
- **Neden Amendment (yeni ADR değil):** Amd5/6/9/10/11 kriteri — migration yok, `print_jobs.payload` şekli aynı, exe/print-agent/MSI/config değişmez, yeni bağımlılık yok. Mevcut `buzzer(count, duration)` fonksiyonu zaten parametrik (Amd8); yalnız çağıran taraf tek bir çağrı sitesinde farklı değer geçiyor.

### Bağlam

Kullanıcı talebi (İlhan, 2026-07-31): "iptal fişleri çıkarken yazıcının çıkardığı sesi değiştirebilir miyiz?" Bugün `wrapPrintJob` her fiş türü (kasa/mutfak/paket/iptal) için aynı `buzzer()` varsayılanını (3 bip, ~2 birim) çağırıyordu — Amd10'da görsel ayırt edicilik (X ikonu) eklenmişti ama sesi hâlâ diğer fişlerle aynıydı.

Donanım kısıtı: JP80H klonu `ESC B n t` yalnız bip-sayısı (1-9) ve bip-süresi (1-9) parametrelerini destekler; ton/melodi/frekans yok (bkz. `esc-pos.ts` `buzzer()` JSDoc'u).

**Karar AskUserQuestion ile alındı** (3 seçenek: daha fazla bip / daha uzun bip / ikisi birden) — ürün sahibi **"daha fazla bip (5x, aynı süre)"** seçti.

### Kararlar

**K1 — Yalnız iptal fişi 5 bip basar; diğer tüm fiş türleri (kasa/mutfak/paket) `buzzer()` varsayılanında (3 bip) kalır.** `wrapPrintJob(rasterBytes, feedLines?, buzzerCount?)` — 3. parametre `undefined` ise mevcut davranış (Amd8) korunur; `cancel-receipt.ts` tek çağrı sitesinde `5` geçer.

**K2 — Süre (duration) değişmez.** Kullanıcı yalnız bip sayısını artırmayı seçti; `buzzer(count)` çağrısı `duration` parametresini varsayılanda (`2`) bırakır.

### Kapsam kilidi

- Yalnız `cancel-receipt.ts` çağrı sitesi değişir. `kitchen-receipt.ts`/`bill-receipt.ts`/`packing-receipt.ts` **DOKUNULMAZ** (varsayılan `buzzer()` ile devam ederler, testleri değişmedi).
- `buzzer()` fonksiyonunun kendisi (Amd8) değişmedi — yalnız çağrı yeri parametrize edildi.

### Definition of Done

- [x] `wrapPrintJob` opsiyonel `buzzerCount` parametresi eklendi, geriye dönük uyumlu (`undefined` → Amd8 varsayılanı).
- [x] `cancel-receipt.ts` → `wrapPrintJob(..., 5)`.
- [x] Test: `raster-encode.test.ts`'e iki yeni test (buzzerCount=5 verilince 5-bip çıktı, verilmeyince varsayılan 3-bip) · `cancel-receipt.test.ts`'teki sabit `BUZZER` → `BUZZER_CANCEL` ([0x1b,0x42,0x05,0x02]) olarak güncellendi.
- [x] `bill-receipt.test.ts`/`kitchen-receipt.test.ts` regresyonsuz geçti (dokunulmadı, doğrulandı).
- [x] Tam print-suite (`apps/api/src/print`) yeşil: 6 dosya, 58 test.
- [ ] **Fiziksel kağıt/ses-smoke [USER, dükkan-PC]:** bir kalem/adisyon iptali → JP80H'den 5 bip duyulmalı; normal kasa/mutfak/paket fişi hâlâ 3 bip.
- [x] `any` yok; strict geçer; cerrahi (2 dosya + 2 test dosyası).

<!-- ADR-004 Amendment 12 ACCEPTED (2026-07-31) — İPTAL FİŞİ BUZZER FARKLILAŞTIRMASI (5 bip). İLHAN-TALEP: "iptal fişleri çıkarken yazıcının çıkardığı sesi değiştirebilir miyiz". BAĞLAM: wrapPrintJob her fiş türünde AYNI buzzer() varsayılanı (3-bip/duration-2) çağırıyordu; Amd10 görsel ayırt edicilik (X ikonu) eklemişti ama SES hâlâ ortakti. DONANIM KISITI: JP80H ESC-B-n-t yalnız bip-sayısı(1-9)+süre(1-9), ton/melodi YOK. KARAR AskUserQuestion İLE 3 SEÇENEKTEN ALINDI (daha-fazla-bip / daha-uzun-bip / ikisi-birden) → ürün sahibi "daha fazla bip (5x, aynı süre)" seçti. K1-yalnız-iptal-fişi-5-bip-basar(diğer-tüm-fiş-türleri-3-bipte-kalır); wrapPrintJob(rasterBytes,feedLines?,buzzerCount?)-3.parametre-undefined-ise-Amd8-varsayılanı-korunur-cancel-receipt.ts-tek-çağrı-sitesinde-5-geçer. K2-süre-DEĞİŞMEZ(yalnız-sayı-artırıldı,duration-varsayılanda-2-kalır). KAPSAM-KİLİDİ: yalnız-cancel-receipt.ts-çağrı-sitesi; kitchen/bill/packing-receipt-DOKUNULMAZ(varsayılan-buzzer-ile-devam); buzzer()-fonksiyonunun-kendisi(Amd8)-DEĞİŞMEDİ-yalnız-çağrı-yeri-parametrize-edildi. NEDEN-Amendment-yeni-ADR-değil: migration-yok,payload-şekli-aynı,exe/print-agent/MSI/config-değişmez,yeni-bağımlılık-yok; buzzer(count,duration)-zaten-parametrikti(Amd8)-yalnız-çağıran-taraf-farklı-değer-geçiyor. DoD: wrapPrintJob-opsiyonel-buzzerCount-geriye-dönük-uyumlu · cancel-receipt.ts-wrapPrintJob(...,5) · raster-encode.test.ts-2-yeni-test(5-bip-verilince/varsayılan-3-bip) · cancel-receipt.test.ts-BUZZER→BUZZER_CANCEL-güncellendi · bill/kitchen-receipt-testleri-DOKUNULMADI-regresyonsuz-doğrulandı · tam-print-suite-6-dosya-58-test-YEŞİL · KALAN[USER]:fiziksel-kağıt/ses-smoke-dükkan-PC'de-iptal-fişinde-5-bip-normal-fişte-3-bip-duyulmalı · any-yok/strict/cerrahi. -->

---

## ADR-004 Amendment 13 — `print_jobs.last_error` Kolonu (agent'ın zaten gönderdiği hata metni artık DB'ye yazılır)

- **Durum**: **Accepted (2026-07-31 — canlı vaka üzerine, ürün sahibi talebi: "sorunun sebebi nedir ayrıca hata detayları ekleyelim yazıcılara".)**
- **Tarih**: 2026-07-31
- **İlişki**: **ADR-004 Amendment 1** (`POST /print/v1/jobs/:id/result` — `errorText` alanı Amendment 1'den beri şemada var ama JSDoc'u zaten *"Phase 4+'da audit log'a yazılacak"* diyordu — hiç yazılmadı, bu Amendment o borcu kapatır) · **Migration 036** (`attempts` kolonu, aynı endpoint'in bir önceki şema genişlemesi — aynı desen).
- **Kapsam (dosya)**: `packages/db/migrations/051_print_jobs_last_error.sql` (yeni kolon) · `packages/db/src/generated.ts` (codegen) · `apps/api/src/routes/print-jobs.ts` (`PrintJobRow`/`rowToJobDto`/UPDATE sorguları) · `apps/api/src/__tests__/print-jobs-result.test.ts`.
- **Neden Amendment (yeni ADR değil):** Migration var ama **tek nullable kolon eklemek** (yeni tablo/yeni endpoint/yeni agent-kontratı değil); mevcut `errorText` alanı zaten şemada — yalnız **persist edilmediği** yer düzeltiliyor. `print-agent` tarafında **hiçbir değişiklik yok** (zaten gönderiyordu) → exe/MSI/config DEĞİŞMEZ.

### Bağlam (canlı vaka, kök neden)

Kullanıcı: "canlıda 8 numaraya son girilen siparişin fişleri çıkmış mı kontrol et." Prod DB sorgusu: **Adisyon No 43 (Masa 8, SALON)** — mutfak (kitchen) fişi başarıyla bastı, **ızgara (grill) fişi 3 denemeden sonra `cancelled`** oldu, hiç basmadı.

**Kök neden (kod-doğrulandı):** `apps/print-agent/src/process-job.ts` yazdırma denemesi başarısız olduğunda (`payload.bytesBase64 missing`, `base64 decode failed: …`, ya da doğrudan yazıcı transport hatası — `err.message`) bunu **zaten** `report('failed', errorText)` ile API'ye POST ediyor (`apps/print-agent/src/index.ts:217` → `reportResult`). Ama `apps/api/src/routes/print-jobs.ts` `POST /jobs/:id/result` handler'ı gelen `input.errorText`'i **okuyup hiçbir yere yazmıyordu** — `PrintJobRow`'da böyle bir kolon yoktu, UPDATE sorgusu yalnız `status`/`attempts`/`retry_at` set ediyordu. `packages/shared-types/src/print-agent.ts:157`'deki JSDoc bunu zaten itiraf ediyordu: *"Phase 4+'da audit log'a yazılacak"* — hiç yazılmadı, alan sessizce çöpe gidiyordu.

**Sonuç:** Bugün 3 kez başarısız olup `cancelled`'a düşen bir job için **NEDEN** başarısız olduğu (yazıcı offline mi, spooler mı, kağıt mı, payload mu) sistemde hiçbir yerde kayıtlı değil — yalnız "3 kez denendi, vazgeçildi" bilgisi var. Bu, `docs/context-anchor.md`'de daha önce kayda geçmiş **"P-02 sessiz arıza"** paterninin bir örneği: hata bilgisi var ama hiçbir yere yazılmıyor.

### Kararlar

**K1 — `print_jobs`'a `last_error text NULL` kolonu eklenir.** Backfill yok (mevcut satırlarda `NULL` — geçmiş hatalar zaten kayıpsa geri getirilemez, yalnız BUNDAN SONRAKİ hatalar yakalanır).

**K2 — Result handler, `input.errorText` geldiğinde `last_error`'ı YAZAR; gelmediğinde MEVCUT değeri KORUR.** `COALESCE(${errorText}, last_error)` deseni: `status='success'` POST'unda `errorText` genelde yoktur (agent başarıda göndermiyor) — bu durumda önceki denemeden kalan `last_error` **silinmez**, "bu job bir ara zorlandı ama sonunda bastı" bilgisi kaybolmaz. Yeni `errorText` gelirse (failed/retry/cancelled) her zaman ÜZERİNE YAZAR (en son hatayı gösterir, geçmiş denemeleri biriktirmez — MVP'de tarih listesi YOK, YAGNI).

**K3 — `rowToJobDto`'ya `lastError: string | null` eklenir.** Agent bu alanı okumaz (kendi gönderdiği veriyi geri almaya ihtiyacı yok) ama DTO tek-nokta map olduğu için (Amd1 yorumunun ilkesi: "GET /jobs/next ve POST /jobs/:id/result aynı şemayı döner") sızıntı riski yok, dışarıda tutmanın faydası da yok.

**K4 — UI/yeni endpoint YOK.** `apps/web`'de `print_jobs`'a dokunan hiçbir ekran yok (denetlendi — 0 sonuç); yeni bir "yazıcı hata geçmişi" ekranı bu Amendment'ın kapsamında DEĞİL (kapsam kilidi — v3'te yoktu, MVP'de istenmedi). Görünürlük şimdilik yalnız SQL sorgusu (`SELECT last_error FROM print_jobs WHERE …`) — ops ihtiyacı bunu karşılıyor.

### Kapsam kilidi

- Yalnız 1 kolon + 1 handler + DTO alanı. `print-agent` (exe/MSI/config) **DOKUNULMAZ** — zaten doğru veriyi gönderiyordu.
- Yeni web/mobil ekran **EKLENMEZ** (K4).
- `errorText`'in PII içeremeyeceği kısıtı (Amd1 JSDoc'u) **KORUNUR** — yalnız persist ediliyor, içerik kuralı değişmiyor.

### Definition of Done

- [x] Migration 051 — `ALTER TABLE print_jobs ADD COLUMN IF NOT EXISTS last_error text;` (nullable, default yok, backfill yok).
- [x] `packages/db/src/generated.ts` **elle düzenlendi** (lokal Postgres bu ortamda erişilemedi — gerçek `kysely-codegen` koşulamadı); db-migration-guard sub-agent alan adı/tip/alfabetik konum/JSDoc'u gerçek codegen çıktısıyla karşılaştırıp DOĞRU olduğunu onayladı. CI `migration-check.yml` `git diff --exit-code` adımı son doğrulama.
- [x] `print-jobs.ts`: `PrintJobRow.last_error` + `rowToJobDto().lastError` + UPDATE sorgusunda `last_error = COALESCE(${errorText}, last_error)` (hem retry/cancelled hem success dalında aynı ifade — success'te `errorText` yoksa no-op).
- [x] Test: `print-jobs-result.test.ts`'e (a) failed→retry `errorText` persist olur, (b) failed→cancelled (3. deneme) `errorText` persist olur, (c) success sonrası önceki `last_error` KORUNUR (silinmez), (d) boş string `errorText` önceki hatayı EZMEZ senaryoları.
- [x] `apps/print-agent` **DOKUNULMADI** — diff'te doğrulandı.
- [x] `tsc --noEmit` (apps/api, packages/shared-types) yeşil. Tam print-jobs test suite'i CI'da (lokal Postgres erişilemedi) koşacak.
- [x] **db-migration-guard onayı — PASS.** 1 zorunlu düzeltme uygulandı (`IF NOT EXISTS` — 036/039/040/045/048/049 konvansiyonu), 2 opsiyonel öneri uygulandı: `errorText` şemasına `.max(500)` (sürücü/spooler mesajı sınırsız olabilir) + route handler'da boş-string `errorText` "yok" sayılır (önceki gerçek hatayı ezmesin).
- [ ] Prod deploy sonrası [USER/Claude ops]: bir sonraki gerçek print hatasında `SELECT last_error FROM print_jobs WHERE status='cancelled' ORDER BY created_at DESC LIMIT 5;` ile doğrula — artık boş değil.

<!-- ADR-004 Amendment 13 ACCEPTED (2026-07-31) — PRINT_JOBS.LAST_ERROR KOLONU. İLHAN-TALEP: canlı-vakada(Masa-8/adisyon-43-ızgara-fişi-3-denemeden-sonra-cancelled) "sorunun sebebi nedir ayrıca hata detayları ekleyelim yazıcılara". KÖK-NEDEN(kod-doğrulandı): apps/print-agent/process-job.ts BAŞARISIZ-denemede-ZATEN errorText-gönderiyordu(payload-eksik/base64-decode-hatası/yazıcı-transport-err.message) — apps/api/print-jobs.ts POST-jobs/:id/result-handler'ı bu-alanı-OKUYUP-HİÇBİR-YERE-YAZMIYORDU(PrintJobRow'da-kolon-yok, UPDATE-yalnız-status/attempts/retry_at). shared-types/print-agent.ts:157-JSDoc'u-zaten-itiraf-ediyordu:"Phase-4+'da-audit-log'a-yazılacak"-hiç-yazılmadı — P-02-sessiz-arıza-paterninin-örneği. KARARLAR: K1-print_jobs'a-last_error-text-NULL-kolonu(backfill-yok,geçmiş-hatalar-kurtarılamaz-bundan-sonrakiler-yakalanır). K2-result-handler-errorText-geldiğinde-YAZAR-gelmediğinde(success)-ÖNCEKİ-DEĞERİ-KORUR(COALESCE(errorText,last_error)) — "bir-ara-zorlandı-ama-bastı"-bilgisi-kaybolmaz; yeni-hata-ESKİSİNİN-ÜZERİNE-yazar(tarihçe-YOK,YAGNI). K3-rowToJobDto'ya-lastError-eklenir(tek-nokta-map-ilkesi,agent-okumaz-ama-DTO-tutarlı). K4-YENİ-UI/ENDPOINT-YOK(apps/web'de-print_jobs'a-dokunan-0-ekran-denetlendi; görünürlük-şimdilik-SQL-sorgusu-yeter,v3'te-yoktu-MVP'de-istenmedi-kapsam-kilidi). KAPSAM-KİLİDİ: yalnız-1-kolon+1-handler+DTO-alanı; print-agent(exe/MSI/config)-DOKUNULMAZ(zaten-doğru-veri-gönderiyordu); yeni-ekran-EKLENMEZ; errorText-PII-içeremez-kısıtı(Amd1)-KORUNUR-yalnız-persist-ediliyor. NEDEN-Amendment-yeni-ADR-değil: tek-nullable-kolon(yeni-tablo/endpoint/agent-kontratı-değil), errorText-zaten-şemada-yalnız-persist-edilmiyordu, print-agent-DEĞİŞMEZ. DoD: migration-051-ALTER-TABLE-ADD-COLUMN-last_error-text-nullable-backfill-yok · codegen-çalıştırıldı-diff-doğrulandı(yalnız-yeni-kolon) · print-jobs.ts-PrintJobRow+rowToJobDto+UPDATE-COALESCE(errorText,last_error) · test-3-senaryo(failed→retry-persist/failed→cancelled-persist/success-sonrası-korunur) · print-agent-DOKUNULMADI-diff-doğrula · tam-suite+tsc-yeşil · KALAN: db-migration-guard-onayı(migration-PR'ında-zorunlu) + deploy-sonrası-SELECT-last_error-ile-doğrulama. -->

---

## ADR-004 Amendment 14 — Ajan kilitleme: `revoked_at` **uygulanır** + iptal edilmiş cihazın **yeniden kaydı engellenir** (kimlik modeli DEĞİŞMEZ)

**Bağlam.** Satın-alma DD raporunun *"agent revoke bypass"* maddesi S142'de doğrulandı. Bulgu "bypass"tan daha temel çıktı: **çalışan bir ajan-kilitleme yolu hiç yok.**

- `agents.revoked_at` **her yerde okunuyor** (`WHERE revoked_at IS NULL`) ama **SET eden hiç kod yok.** Üç `updateTable('agents')` çağrısı: `middleware/print-agent-auth.ts:172` → `last_seen_at` · `routes/print-jobs.ts:303` → `declared_kinds` · `routes/printers.ts:415` → `display_name`. **Revoke route'u/UI'si de yok** → iptal ancak prod'da **elle SQL** ile.
- **Canlı veri (S142, `SET LOCAL app.current_tenant_id` ile ölçüldü):** `agents` → **4 satır · 0 revoke · `COUNT(DISTINCT api_key_hash) = 1`**. Üçü aktif ve bugün görülmüş (**IZGARA**/grill · **FIRIN**/kitchen · **KASA**/bill), biri **4 Temmuz'dan kalmış ve HİÇ bağlanmamış** (ilk kurulum artığı; geçerli bir apiKey hash'i taşıyor). `print_jobs` **1453**, en yenisi bugün → yol aktif kullanımda.
- ⚠️ **Ölçüm hatası düzeltmesi:** ilk sayım `app_tenant` rolüyle **tenant context'siz** koşuldu ve `agents`/`print_jobs` force-RLS olduğu için **sessizce 0** döndü; buna dayanarak *"prod'da 0 ajan, sömürülemez"* denmişti. Yanlıştı ([[feedback_verify_role_switch_with_current_user]]).

**🔑 Kimlik modeli DEĞİŞMEZ — ADR-004 ana gövdesi bunu zaten karara bağlamış.** §Agent kimliği (bu ADR, yukarıda): *"**Per-tenant API key** (Manager UI'dan üretilir, kurulumda elle girilir) + **per-device installation token** (Agent ilk boot'ta `POST /print/agent/register` ile kaydolur, **JWT alır**)"*. Yani **cihaz-başı kimlik ZATEN VAR** (JWT; `sub` = `agents.id`) ve `print-agent-auth` her istekte `id=$sub AND tenant_id=$tid AND revoked_at IS NULL` doğruluyor → **revoke, JWT yolunu cihaz-başına anında kapatır.** Ortak apiKey **bilinçli olarak yalnız kayıt sırrıdır**.

→ Dolayısıyla "her cihaza ayrı apiKey" **REDDEDİLDİ**: ana gövdenin kararını tersine çevirirdi, 3 kurulu PC'nin yeniden kurulumunu gerektirirdi ve **gerçek açığı çözmezdi**. Tek gerçek açık **yeniden kayıt**: ortak kayıt sırrı geçerli kaldığı için, revoke edilmiş bir cihaz **yeni `device_fingerprint`** ile tekrar kaydolup taze JWT alabiliyor. Kodun kendi yorumu bunu öngörmüş (*"aynı `api_key_hash` birden çok agent satırında olabilir"*) ve prod'da **4 satır / 1 hash** ile koşul **fiilen gerçekleşmiş**.

### Kararlar

- **K1 — Revoke uygulanır.** Admin-only uç + `apps/web` `PrintersPage` üzerinde iptal aksiyonu; `agents.revoked_at = now()` ve `revoke_reason` yazılır. **Migration YOK** — iki kolon şemada zaten var (`revoked_at`, `revoke_reason`; ADR-004 ana gövdesi §`agents` tablosu bunları öngörmüştü). Etki anında: JWT yolu `revoked_at IS NULL` filtresine takılır.
- **K2 — İptal edilmiş parmak izi yeniden kaydolamaz.** `POST /print/v1/agent/register` Faz 3'te, bu tenant'ta aynı `device_fingerprint` için **revoke edilmiş** satır varsa yeni satır **INSERT EDİLMEZ**; uç hata döner. ⚠️ **Dürüst sınır:** `device_fingerprint` istemci üretir, yani kararlı bir saldırgan yeni bir parmak izi uydurabilir. Bu madde **mutlak bariyer değil**, kolay yolu kapatır ve iptalin niyetini anlamlı kılar. Mutlak kilitleme için gereken şey **kayıt sırrının rotasyonu** (K3).
- **K3 — Kayıt anahtarı rotasyonu BU KAPSAMDA DEĞİL.** Ortak sır sızarsa gereken tek gerçek çözüm rotasyondur; ama akışı (kim tetikler, grace penceresi, **3 kurulu exe yeni anahtarı nasıl alır** — [[feedback_print_agent_new_transport_cutover_deploy]]: kurulu exe eski kalır) kendi amendment'ını hak ediyor. Bu amendment onu **çözmez, kayda geçirir**.
- **K4 — Operasyonel ilk iş:** K1 iner inmez **4 Temmuz'daki ölü satır** iptal edilir (`revoke_reason = 'ilk kurulum artığı, hiç bağlanmadı'`). Kullanılmayan ama geçerli bir kimlik taşıyor.
- **K5 — Kapsam kilidi.** Kimlik/kredensiyal modeli değişmez · per-device apiKey YOK · rotasyon YOK · `print-agent` (exe/MSI/config) **DOKUNULMAZ** · migration YOK · yeni tablo/kolon YOK.

### Riskler ve zorunlu kontroller

- 🔴 **Fail-closed tuzağı:** agent auth yolları hata durumunda kapanır → yanlış bir değişiklik **tüm agent auth'u 401 yapar ve baskı SESSİZCE durur** (ADR-041 F4e ön-uyarısı). Prod'da 3 aktif yazıcı ve günlük 1453 iş var → **negatif kontrol testi zorunlu** (revoke edilmemiş ajan etkilenmiyor) + deploy **restoran kapalıyken**.
- 🔴 **RLS:** `agents` force-RLS (mig 064). Yeni sorgular `withTenant` context'i ister, yoksa **sessiz `rowCount=0`** → iptal "başarılı" görünüp hiçbir şey yapmaz. Test prod-sadık `app_tenant` rolüyle koşulmalı ([[feedback_rls_test_harness_app_tenant_role]]).
- `security-reviewer` **zorunlu** (auth kontratı) · `hci-reviewer` + `i18n-key-checker` (PrintersPage'e yıkıcı aksiyon ekleniyor — onay diyaloğu şart, emsal `DeleteProductDialog`).

### As-built — UI (S142, K1'in ikinci yarısı)

- **Terminoloji: kullanıcıya "kilitle", "iptal" DEĞİL.** Bu amendment'ın gövdesi "iptal aksiyonu" diyor; UI'de **"Kilitle" / "Kilidi aç"** kullanıldı ve durum rozeti `status.disabled` *"Devre dışı"* → **"Kilitli"** olarak değiştirildi. Gerekçe: bu projede **"İptal" ADİSYON iptalidir** (`order.cancelling` = "İptal ediliyor...") → aynı ekranda iki anlam çakışırdı; ve rozet ile aksiyon aynı kavrama iki ad veriyordu. Rozeti yeniden adlandırmak güvenli: `status: 'disabled'` **yalnız** `revoked_at`'ten üretiliyor ve `GET /printers/available` iptal edilenleri süzdüğü için fiş-hedefi modalinde asla görünmez. **Bu kararı UI'de "İptal"e geri çevirme.**
- **Geri alınabilirlik doğrulandı:** `unrevoke` `revoked_at = null, revoke_reason = null` yazıyor, register Faz 3 yalnız `revoked_at !== null` iken reddediyor → kilit açılınca cihaz yeniden kaydolabilir. Dialog metni bu yüzden *"Dilediğiniz zaman kilidini açabilirsiniz"* diyebiliyor.
- **Gerekçe sabit listeden** (`PRINTER_REVOKE_REASONS`, 5 değer), serbest metin yok — gerekçe `audit_logs.payload`'a uzun retention ile yazıldığı için KVKK gereği. İki mevcut koruma katmanı da (`audit_logs_payload_no_pii` CHECK'i ve `allowed-keys` allow-list'i) **anahtar-adı** bazlı, değeri denetlemiyor → sabit liste PII'yi şema seviyesinde imkânsız kılıyor.
- **Kilitli yazıcıya kategori atanamaz** (UI'de `disabled`). Sunucu bunu reddetmiyor (`PUT /:id/categories` ajan satırını yalnız `id`+`tenant_id` ile çekiyor) → kapı şimdilik istemcide.

**K4 TAMAMLANDI (2026-10-13 09:31 TR).** Ölü satır kilitlendi: `id 5a698dc4-…`, `device_fingerprint = 'bootstrap-initial'`, **2026-07-04**'te oluşmuş, `last_seen_at` **NULL** (hiç bağlanmamış) ve **KASA ile aynı `api_key_hash`'i** taşıyordu — açık buydu. `revoke_reason = 'install_leftover'`.

- **Emniyet:** `UPDATE … WHERE id = … AND last_seen_at IS NULL AND revoked_at IS NULL` → `UPDATE 1`. `last_seen_at IS NULL` koşulu aynı zamanda **kanıt**tır: o alanı yalnız `print-agent-auth` ve yalnız başarılı doğrulamadan sonra yazdığı için NULL olması "hiçbir çalışan ajan bu satırı kullanmıyor" demektir.
- **Negatif kontrol (prod, kilitlemeden SONRA):** IZGARA/FIRIN/KASA `last_seen_at` **21-22 sn**, üçü de kilitsiz, `GET /jobs/next` → **204** akmaya devam ediyor. Bir satırı kilitlemek diğerlerini düşürmedi.
- ⚠️ **`audit_logs`'ta bu işlemin satırı YOKTUR.** Elle SQL ile yapıldı (admin UI etkileşimli giriş istiyor), audit kaydını ise yalnız route yazıyor. Kasten sahte bir audit satırı **üretilmedi**. Bir denetimde `agents`'ta kilitli satır görünüp `audit_logs`'ta karşılığı bulunmazsa sebebi budur; tek istisna bu kayıttır, sonraki kilitlemeler UI'dan yapılırsa audit'e düşer.

⚠️ **ÖLÇÜM TUZAĞI — `queueDepths` ≠ `orphanedJobs`.** HCI denetimi "kilitleme onayından önce kartın kuyruk sayısını göster" dedi; **o sayı yanlış olurdu.** `PrinterDto.queueDepths[].queued` = *hedefsiz* (kind-bazlı, tüm beyan edenlerin paylaştığı) kuyruk **+** hedefli işler, bucket'ı `queued|retry|failed`. `POST /:id/revoke`'un döndürdüğü `orphanedJobs` ise yalnız `target_agent_id = <bu yazıcı>` ve bucket'ı `queued|printing|retry`. Kilitlemeyle yetim kalmayacak işleri de sayan bir uyarı müdürü yanıltırdı. Onaydan **önce** doğru sayıyı göstermek yeni bir DTO alanı (`pinnedPendingJobs`) gerektirir → **ertelendi** (kilit gerekçesinin kartta görünmesi ve `pinnedPendingJobs > 0` iken kilit-açma onayı ile birlikte, ayrı iş).

<!-- ADR-004 Amendment 14 ACCEPTED (2026-10-12, S142) — AJAN KİLİTLEME. DD-"agent revoke bypass" doğrulandı, bulgu daha temel: revoked_at HER YERDE OKUNUYOR ama SET EDEN KOD YOK (üç updateTable('agents') last_seen_at/declared_kinds/display_name yazıyor), revoke route/UI de yok → iptal ancak elle SQL. CANLI VERİ(SET LOCAL app.current_tenant_id ile): agents 4 satır/0 revoke/COUNT(DISTINCT api_key_hash)=1; üçü aktif-bugün(IZGARA-grill,FIRIN-kitchen,KASA-bill), biri 4-Temmuz-HİÇ-BAĞLANMAMIŞ-artık; print_jobs 1453-bugüne-kadar. ÖLÇÜM-HATASI-DÜZELTMESİ: ilk sayım context'siz app_tenant ile koşuldu, force-RLS sessizce 0 döndürdü, "0 ajan/sömürülemez" sonucu YANLIŞTI. KİMLİK MODELİ DEĞİŞMEZ: ADR-004 ana gövdesi zaten per-tenant-apiKey(kayıt sırrı)+per-device-JWT(register'da alınır) seçmiş; print-agent-auth her istekte id=sub AND revoked_at IS NULL doğruluyor → revoke JWT'yi cihaz-başına ANINDA kapatır. Per-device-apiKey REDDEDİLDİ(ana-gövde-kararını-ters-çevirir+3-PC-yeniden-kurulum+gerçek-açığı-çözmez). TEK-GERÇEK-AÇIK: yeniden kayıt — ortak sır geçerli kaldığı için revoke edilen cihaz YENİ fingerprint ile tekrar kaydolup taze JWT alır; kodun yorumu bunu öngörmüş("aynı api_key_hash birden çok agent satırında") ve prod'da 4-satır/1-hash ile FİİLEN gerçekleşmiş. KARARLAR: K1-revoke-uygulanır(admin-only-uç+PrintersPage-aksiyonu, revoked_at+revoke_reason, MIGRATION-YOK-kolonlar-şemada-var). K2-revoke-edilmiş-fingerprint-yeniden-KAYDOLAMAZ(register-Faz-3-INSERT-engellenir; DÜRÜST-SINIR: fingerprint-istemci-üretimi, mutlak-bariyer-değil-kolay-yolu-kapatır). K3-kayıt-anahtarı-ROTASYONU-BU-KAPSAMDA-DEĞİL(kendi-amendment'ı; cutover-problemi-kurulu-exe-eski-kalır). K4-K1-iner-inmez-4-Temmuz-ölü-satırı-iptal-edilir. K5-KAPSAM-KİLİDİ: kimlik-modeli-değişmez/per-device-apiKey-YOK/rotasyon-YOK/print-agent-DOKUNULMAZ/migration-YOK. RİSKLER: fail-closed(yanlış-değişiklik-tüm-agent-auth-401-baskı-SESSİZCE-durur, 3-aktif-yazıcı+1453-iş → negatif-kontrol-testi-ZORUNLU+deploy-restoran-kapalıyken) · RLS(agents-force-RLS-mig-064, withTenant-yoksa-sessiz-rowCount=0-iptal-"başarılı"-görünüp-hiçbir-şey-yapmaz, test-app_tenant-rolüyle). KAPILAR: security-reviewer-ZORUNLU(auth-kontratı)+hci-reviewer+i18n-key-checker(yıkıcı-aksiyon-onay-diyaloğu-şart-emsal-DeleteProductDialog). -->

---

## ADR-004 Amendment 15 — Basılamayan mutfak fişi uyarısı: kasa/müdür ekranında kalıcı şerit + "Tekrar bas" + "Gördüm"

- **Durum**: **Accepted** (2026-12-01, ürün sahibi onayı — S157)
- **Tarih**: 2026-12-01 (Session 157)
- **İlişki**: **ADR-004 §Amendment 1/3** (3 deneme → `cancelled`; `FAILED_ATTEMPTS_CEILING = 3`, `print-jobs.ts:243`) · **Amd6** (print-once — iş-id bazlı; yeni iş = yeni id) · **Amd13** (`last_error`; K4 "UI yok" kararını **bu amendment daraltır**) · **ADR-032 Amd1** (`kitchen`/`grill` istasyon fişleri, `KITCHEN_STATION_KINDS`) · **ADR-010 §11.3/§11.6** (tek emit yolu, invalidate-only olay deseni) + **DD MIM-8** (yeniden bağlanınca yeniden çek) · **ADR-041** (force-RLS, `withTenant`) · **ADR-047 K5 / ADR-049** (`rollback-compat` etiketi).
- **Neden amendment (yeni ADR değil):** emsal **Amd3** — *"kapsam kilidi CLAUDE.md §6, ADR-gerekçeli defect fix"*. Yeni özellik değil, mevcut yazdırma kuyruğunun **sessiz arızasının görünür kılınması**. Gerekçe `docs/hci/pos-checklist.md` §1 *"Yazıcı durumu görünür"* ve §9 *"Sessiz hata yasak — kullanıcı bilmeden veri kaybı olmaz"*. **ADR-046 kapısı:** v3'te var mı → yazıcı hatası kullanıcıya bildiriliyordu (davranış; ayrıntı doğrulanmadı); K3'te mi → hayır, ama satılabilir ürünün sağlamlık zemini; "Hedef değil"de mi → **hayır** (e-Fatura/QR/sadakat/çok şube değil); PUSULA sırası → canlı restoranda ölçülmüş veri kaybı = "kendi restoranım hiçbir işin kurbanı olmaz" ilkesi, sıra beklemez.

### Bağlam (prod ölçümü, salt-okuma, 2026-12-01)

- Mutfak fişlerini (`payload.kind='kitchen'`) yalnız **FIRIN** ajanı çekiyor. Ajan çevrimiçi; yazıcısı saatlerce süren bloklarda erişilemiyor (`last_error='TCP timeout'`). 3 deneme (~62 sn) sonra iş `cancelled`.
- **14 günde 94 iptal iş**; 27 Kas 11:43–17:59 arası mutfak fişlerinin **tamamı** kayboldu; 1 Ara'da 5/5.
- **Kayıp sessiz.** Dükkânda kimseye söylenmiyor. Mevcut tek sinyaller yönetici Yazıcılar sayfasında (`PrintersPage.tsx`) ve hiçbiri bu durumu yakalamıyor:
  - **Kodda tespit:** "{{count}} başarısız iş" çipi `status = 'failed'` sayar (`printers.ts:311-315`), ama API'de bir işi `failed`'a geçiren **hiçbir yol yok** — sonuç ucu `failed` raporunu `retry` ya da `cancelled`'a çevirir (`print-jobs.ts:598-607`). Yani çip yapısal olarak **daima 0**; iptal işler oraya hiç düşmez.
  - Yetim-iş şeridi (`orphanKinds`) yalnız o türü çeken **çevrimiçi ajan yokken** yanar; burada ajan çevrimiçi → hiç yanmaz.
- Kök neden (yazıcı ağ bağlantısı) bu amendment'ın konusu **değil** — ayrı saha teşhisi. Bu amendment, kök neden ne olursa olsun **kaybın fark edilmesini** garanti eder.

### Ürün sahibi kararları (2026-12-01, yeniden açılmaz)

1. Uyarıyı **kasa/müdür web ekranı** (`apps/web`) görür. Garson mobil uygulaması **sonraki ayrı adım**.
2. Uyarı **hangi siparişin** (sipariş no + masa/paket) basılmadığını gösterir, **"Tekrar bas"** düğmesi vardır, **biri "Gördüm" diyene kadar kalır**.
3. Uyarı yalnız iş **nihai olarak `cancelled`** olunca (3 deneme, ~1 dk) çıkar; ilk hatada değil.

### Kararlar

**K1 — Kapsanan fişler: istasyon fişleri (`kitchen` + `grill`), iptal fişleri dahil.** Kapsam `payload->>'kind' IN KITCHEN_STATION_KINDS`. İptal fişi (`enqueue-cancel-job.ts`, `meta.variant`) de aynı türleri kullanır ve dahildir — kaybolan iptal fişi "iptal edilen yemek pişirildi" demektir. **`bill` (adisyon, paket/kurye fişi, test fişi) KAPSAM DIŞI:** kasa fişini kasiyer kendi tetikler ve yazıcının başındadır, basılmaması anında fiziksel olarak fark edilir; mutfak fişinde ise isteyen ile yazıcı farklı odadadır — sessizliğin kaynağı budur. İleride gerekirse aynı mekanizmaya tür eklemek tek satırdır (sorgu filtresi).

**K2 — Uyarı listesi = sorgu, ayrı tablo yok.** Bir uyarı, şu koşulu sağlayan `print_jobs` satırıdır: `status='cancelled'` ∧ tür K1'de ∧ `acknowledged_at IS NULL` ∧ `updated_at > now() - interval '24 hours'`. **24 saat penceresi** iki işi birden görür: (a) yayın anında mevcut 94 eski iptal iş şeride **dökülmez** (backfill/veri güncellemesi gerekmez); (b) dün kaybolmuş bir fişin "Tekrar bas"ı anlamsızdır (yemek çoktan çıktı/çıkmadı). Ayrı `print_alerts` tablosu reddedildi: aynı gerçeğin ikinci kopyası olurdu ve iki kaynak senkron tutulmak zorunda kalırdı.

**K3 — Şema (tek additive migration, numara: birleşme anındaki ilk boş numara — 076 ADR-055 PR-1'e ayrılmış).** `print_jobs`'a üç nullable kolon + bir kısmi indeks:
- `acknowledged_at timestamptz NULL` — "Gördüm" ya da "Tekrar bas" anı.
- `acknowledged_by_user_id uuid NULL REFERENCES users(id) ON DELETE SET NULL` — kim kapattı. **"Hepsi dolu ya da hepsi boş" CHECK'i KONMAZ** (kullanıcı silinince SET NULL o CHECK'i kırar — bilinen tuzak).
- `reprint_job_id uuid NULL REFERENCES print_jobs(id) ON DELETE SET NULL` — bu iş için üretilen yeni işin id'si; idempotensi anahtarı (K5).
- Kısmi indeks: `(tenant_id, updated_at) WHERE status = 'cancelled' AND acknowledged_at IS NULL`. Tablo 30 günlük retention ile küçük → `CONCURRENTLY` gerekmez (karar db-migration-guard'ın).
- Etiket beklentisi `-- rollback-compat: additive` (etiketi **db-migration-guard** belirler, ADR-047 K5). Eski sürüm kolonları görmez; geri dönüşte veri kaybı yok. Down yazılmaz (ADR-049).
- **Uygulama notu (PR-1, db-migration-guard onaylı):** migration **`076_print_jobs_alert_ack.sql`** oldu (ADR-055 PR-1 bir sonraki boş numarayı alır). İki FK yukarıdaki tek kolonlu biçimde DEĞİL, **composite tenant FK** `(x, tenant_id) → (id, tenant_id)` + `ON DELETE SET NULL (x)` olarak yazıldı (052/043 emsali — tek kolonlu FK tenant eşleşmesini doğrulamaz). Ek: purge'ün self-FK parent-delete kontrolü için `reprint_job_id` kısmi indeksi + `lock_timeout 3s`.
- RLS: kolon eklemek mevcut force-RLS politikalarını değiştirmez; tüm yeni sorgular `withTenant` içinde. Ayrı denetim (`audit_logs`) satırı **yazılmaz**: aktör + zaman satırın kendisinde, işlem para/PII/yetki değiştirmiyor; yeni audit olay türü dört dosyalık zincir (shared-types enum + iki uygulama) maliyeti gerekçesiz.

**K4 — Uç noktalar (yeni router `/print-alerts`, kullanıcı JWT'si, rol `admin` + `cashier`).**
- `GET /print-alerts` → `{ data: { alerts: PrintAlertDto[] } }`, en yeni önce, en çok 50. `PrintAlertDto` = `{ jobId, kind, variant ('order'|'item-cancel'|'order-cancel'), orderId, orderNo, orderType, tableLabel, areaLabel, failedAt, lastError }`. Masa/bölge `meta.orderId` üzerinden `orders.table_code_snapshot` / `area_name_snapshot` join'iyle gelir (meta bugün masa etiketi taşımıyor — **Kodda tespit:** `enqueue-kitchen-job.ts:281-289`). **Müşteri adı/telefonu ve `bytesBase64` yanıta GİRMEZ** (KVKK minimizasyonu; istemcinin bayta ihtiyacı yok). `lastError` yalnız kısa teknik ipucu, UI'da "Gelişmiş" arkasında değil — hiç gösterilmez; destek için DTO'da durur.
- `POST /print-alerts/acknowledge` body `{ jobIds: uuid[] (1..50) }` → yalnız **istemcinin gördüğü** id'leri kapatır (`UPDATE … WHERE id = ANY($ids) AND acknowledged_at IS NULL`). Arada gelen yeni uyarı bu sayede yanlışlıkla kapanmaz. İkinci basış no-op (200).
- `POST /print-alerts/:jobId/reprint` → K5. Hız sınırı kullanıcı başına 30/dk (çift tıklama + öfkeli tekrar).
- Rol: `kitchen` rolü **görmez** — ürün sahibi kararı 1; mutfak KDS'i ayrıca sipariş kalemlerini gösteriyor. `waiter` mobil → sonraki adım.

**K5 — "Tekrar bas" = aynı baytlarla YENİ iş, eski iş kapanır; tek transaction, idempotent.**
- Tek `withTenant` tx'i: (1) `SELECT … FOR UPDATE` eski satır; `status='cancelled'` ve tür K1'de değilse 409 `PRINT_ALERT_NOT_REPRINTABLE`. (2) `reprint_job_id` **doluysa** yeni iş üretilmez, mevcut `reprint_job_id` 200 ile döner (çift tıklama / iki kasiyer aynı anda → ikinci istek satır kilidinde bekler, sonra dolu görür). (3) Boşsa `print_jobs`'a yeni satır: `status='queued'`, `attempts=0`, aynı `payload.kind`, **aynı `bytesBase64`**, `meta` kopyası + `meta.reprintOf = <eski id>`, eski `target_agent_id` korunur. (4) Eski satıra `reprint_job_id`, `acknowledged_at = now()`, `acknowledged_by_user_id` yazılır → uyarı listeden düşer.
- **Neden yeniden render değil, aynı bayt:** mutfağın görmesi gereken, sipariş **o anda** gönderilen içeriktir (yalnız o turun kalemleri — S103 kuralı, `enqueue-kitchen-job.ts:69-80`). Yeniden render, sonradan eklenmiş/iptal edilmiş kalemleri karıştırıp **çift pişirme** riski doğurur.
- **Neden eski işi `queued`'a geri çevirmek değil:** terminal durumu geri açmak durum makinesini (Amd1) ve Amd6 print-once izini bozar; "bu iş bir kez kayboldu" bilgisi silinir.
- **"ORJİNAL DEĞİL" damgası UYGULANMAZ.** HCI §3'ün damga kuralı *zaten basılmış* fişin ikinci kopyası içindir. `cancelled` = ajan 3 kez "basamadım" dedi (`TCP timeout`) → kâğıt hiç çıkmadı; tekrar bas **ilk fiziksel kopyadır**. Damga ayrıca yeniden render gerektirirdi (raster bayt, Amd9). Kalan dürüst risk: ajan bastı ama "başarısız" raporladı → çift fiş; bu Amd6'nın zaten kabul ettiği yüzeydir ve mutfak için kayıptan ehvendir.
- **Yazıcı hâlâ kapalıysa:** yeni iş de ~1 dk sonra `cancelled` olur → **yeni bir uyarı satırı** (aynı şeritte). Bu doğru davranış: "tekrar bastım" deyip yine kaybolması sessiz olmamalı. Spam önlemi K6'dadır (tek şerit, satır sayısı), modal yığılmaz. Satırda `meta.reprintOf` doluysa "Tekrar basıldı, yine basılamadı" alt notu gösterilir → kullanıcı döngüde olduğunu anlar ve sözlü iletmeye geçer.
- **Uygulama notu (PR-2/PR-3, 2026-12-01 — canlıda):**
  - **İptal edilmiş sipariş (ürün sahibi kararı, security-review L4):** sipariş sonradan `cancelled` olduysa o siparişin **sıradan** fişi (`meta.variant='order'`) tekrar **basılmaz** — 409 `PRINT_ALERT_NOT_REPRINTABLE`; DTO'da `reprintable:false`, şeritte düğme yerine "Sipariş iptal edildi" notu. **İptal fişi** (`item-cancel`/`order-cancel`) basılabilir kalır — kaybolan iptal fişi boşa pişirme demektir.
  - **24 saat penceresi:** "Gördüm" yalnız `updated_at` son 24 saatteki işleri kapatır (yoksa `updated_at` tetikleyicisi 30 günlük KVKK silme saatini sıfırlıyordu — security-review M1); tekrar bas penceresi `created_at`'e bağlıdır.
  - **"Gördüm" yalnız ekranda görünen satırları kapatır** (hci-review): katlı ("+N daha") satırlar açık kalır ve yukarı kayar. Liste en çok 40vh, kendi içinde kayar.
  - Metinler turkish-ux sonrası: "Gönderiliyor…", "Tekrar denendi, yine basılamadı"; Yazıcılar sayfası "Son 24 saatte N basılamayan iş".

**K6 — Görünüm: AppShell'de tek, kalıcı, kapatılamaz-ama-engellemeyen şerit.**
- Yer: `AppShell.tsx`, `SubscriptionBanner` emsali (yalnız `admin`/`cashier` oturumunda render). **Modal YOK, odak çalmaz, sipariş girişini engellemez** (yoğun saat).
- İçerik: başlık *"Mutfağa gitmeyen fiş var"* + adet; her satır: sipariş no · masa (bölge) ya da "Paket" · istasyon (Fırın/Izgara) · iptal fişiyse "İptal fişi" etiketi · saat · **"Tekrar bas"**. 3 satırdan fazlası "+N daha" ile katlanır (açılır). Şerit altında tek **"Gördüm"** (o an listelenen tüm id'ler).
- Renk kırmızı (hata) + ikon + metin (renk tek ayırt edici değil — WCAG). Animasyon yok. Ses yok (bu amendment'ta; ses ayrı ürün kararı).
- Metinler i18n: `printAlert.title`, `printAlert.count` (çoğul için `jobCount` adı — i18next `count` tuzağı), `printAlert.station.kitchen|grill`, `printAlert.cancelTicket`, `printAlert.takeaway`, `printAlert.reprint`, `printAlert.reprinting`, `printAlert.reprintFailedAgain`, `printAlert.acknowledge`, `printAlert.more`, `error.PRINT_ALERT_NOT_REPRINTABLE`. Son metinler turkish-ux-reviewer'da kesinleşir.

**K7 — Web uyarıyı nasıl öğrenir: invalidate-only olay + sorgu tek doğru kaynak.**
- Sunucu, durum `cancelled`'a geçtiği **anda** (`print-jobs.ts` sonuç ucu, UPDATE başarılı ve `nextStatus === 'cancelled'` ve tür K1'de) ve `acknowledge`/`reprint` sonrasında `print_alerts.changed` olayını **`emitToRole` ile `admin` ve `cashier` odalarına** yollar (`tenant:{id}:role:{role}` — mevcut handshake odaları, yeni oda yok). Yük yalnız `{ event_id, tenant_id, emitted_at }`; istemci parse etmez, `['printAlerts']` sorgusunu geçersiz kılar (`tables.changed` emsali). Emit fire-and-forget (ADR-010 Amd K4) — sonuç ucunun ajana dönüşünü asla bozmaz.
- **Telafi (olay kaybolursa):** (a) şerit mount'unda GET (sonradan açılan ekran görür — kalıcılık DB'de); (b) socket `connect` olayında yeniden çek (MIM-8 deseni); (c) `refetchInterval: 60 sn` emniyet ağı — tek indeksli sorgu, ucuz; bu amendment'ın tüm amacı sessizliği bitirmek olduğu için olay yoluna tek başına güvenilmez; (d) mevcut 15 dk `PeriodicRefresh`.
- Yeni olay adı shared-types `RealtimeEventName` + `ServerToClientEvents` + zod şemasına eklenir (iki uygulamanın derlemesi — bilinen dalga etkisi; mobil bu olayı dinlemez).

**K8 — Retention.** Uyarı penceresi (24 sa) 30 günlük `purgePrintJobs`'un çok içinde; çakışma yok. `reprint_job_id` FK'si `ON DELETE SET NULL` → eski/yeni iş farklı günlerde silinse de purge kırılmaz (purge `print_jobs`'u kendine referanslı FK ile siler; integration testi bunu kanıtlar).

### Reddedilen alternatifler

- **İlk hatada uyarı** — ürün sahibi reddetti (kısa ağ hıçkırıkları gereksiz alarm üretir; retry zaten iyileştiriyor).
- **Garson mobil uygulamasında şimdi** — ertelendi (karar 1); mobil OTA + cihaz denemesi döngüsü ayrı iş.
- **E-posta/SMS/push bildirimi** — kapsam dışı (yeni harici servis, dükkânda anında işe yaramaz).
- **Modal/diyalog** — yoğun saatte sipariş girişini keser; birden çok fiş modal yığını yapar.
- **Yalnız polling (olaysız)** — 60 sn gecikme bazen kabul edilir ama mevcut realtime altyapısı bedava; ikisi birlikte.
- **Ayrı `print_alerts` tablosu** — aynı gerçeğin kopyası (K2).
- **Eski işi `queued`'a geri al** — durum makinesi + print-once izi bozulur (K5).
- **Yeniden render ederek bas** — çift pişirme riski (K5).
- **`kitchen` rolüne de göster** — ürün sahibi kararı kasa/müdür; KDS ayrı yüzey.
- **`bill` türlerini de kapsa** — kasiyer zaten yazıcının başında (K1).

### Sonuçlar

- (+) Kayıp mutfak fişi en geç ~1 dk + ağ gecikmesiyle kasada görünür; biri "Gördüm" diyene kadar kalır — sessiz kayıp biter.
- (+) Tek tıkla yeniden basım, çift tıklamaya/iki kasiyere karşı idempotent; yeni şema yalnız additive.
- (+) Ajan/exe/MSI **değişmez** (cutover sıfır); mobil OTA yok.
- (−) Yazıcı uzun süre kapalıysa şerit kalabalıklaşır (katlanır liste ile sınırlanır); kök neden (FIRIN yazıcı ağı) ayrıca çözülmeli.
- (−) Ajan basıp yanlış "başarısız" raporlarsa tekrar bas çift fiş üretebilir (Amd6'nın kabul ettiği yüzey).
- (−) 60 sn polling her açık kasa sekmesinden dakikada 1 hafif sorgu ekler.

### PR planı (küçük, sıralı)

1. **PR-1 (db):** migration (K3) + codegen. Kapı: **db-migration-guard** (etiket + FK + indeks).
2. **PR-2 (api + shared-types):** `/print-alerts` router (GET/acknowledge/reprint) + sonuç ucunda emit + `print_alerts.changed` şeması. Kapı: **security-reviewer** (yeni kullanıcı ucu, rol kapısı, PII minimizasyonu, hız sınırı).
3. **PR-3 (web):** AppShell şeridi + sorgu/olay/yeniden-bağlanma + i18n. Kapı: **hci-reviewer** (önce `docs/hci/exceptions.md` — web fare-öncelikli) + **turkish-ux-reviewer** + i18n-key-checker.
4. **PR-4 (çip düzeltmesi — ürün sahibi onayladı, S1):** PrintersPage "başarısız iş" çipinin `cancelled`'ı sayması.

### Testler (zorunlu)

- **Integration (api, `app_tenant` rolüyle — prod-sadık RLS):** 3. başarısız rapor → iş `cancelled` + uyarı GET'te görünür + emit yapıldı; `bill` türü uyarıya **girmez**; 24 saatten eski iptal **girmez**; başka tenant'ın uyarısı **görünmez** ve onaylanamaz/basılamaz (404); `acknowledge` yalnız verilen id'leri kapatır; **reprint idempotensi** — paralel iki istek → tek yeni iş, ikisi aynı `reprintJobId`; reprint sonrası yeni iş aynı `bytesBase64` + `meta.reprintOf`; yeni iş de `cancelled` olursa yeni uyarı çıkar; `waiter`/`kitchen` rolü 403; purge eski+yeni işi FK hatasız siler.
- **Negatif kontrol:** emit'i kaldırınca olay testi kırmızı olmalı (çağrıyı **sil**, `void`'la değil).
- **Web (Vitest):** şerit yalnız admin/cashier'da; "Gördüm" listelenen id'leri gönderir; çift tıklamada tek istek; socket `connect`'te yeniden çekme.
- **E2E (Playwright smoke):** seed'de bir `cancelled` mutfak işi → şerit görünür → "Gördüm" → kaybolur.

### Yayın

API + web birlikte, restoran **kapalıyken** (`pos-release deploy`); önce migration. Ajan exe/MSI, mobil OTA **yok**. Yayın sonrası doğrulama: bir sonraki gerçek `cancelled` mutfak işinde kasa ekranında şeridi gör; `SELECT count(*) FROM print_jobs WHERE status='cancelled' AND acknowledged_at IS NULL AND updated_at > now()-interval '24 hours'` (tenant context'iyle) ekranla aynı.

### Ürün sahibi kararı (S1 — kapandı)

- **S1:** PrintersPage'deki "N başarısız iş" çipi bugün daima 0 (kodda tespit, yukarıda). **Karar (2026-12-01): düzeltilir** — PR-4 kapsamda; çip son 24 saatte `cancelled` olan işleri sayar.

<!-- ADR-004 Amendment 15 ACCEPTED + CANLI 2026-12-01 19:25 TR (#872-#875, mig 076, sürüm 20261201T162511Z-41a4d0e; iptal siparişin sıradan fişi tekrar basılmaz; kök neden: fırın yazıcısının fişi prizden çekiliydi) (S1 = PR-4 yapılır) (2026-12-01, S157) — BASILAMAYAN MUTFAK FİŞİ UYARISI. Prod: 14 günde 94 cancelled mutfak işi, FIRIN TCP timeout, kayıp SESSİZ. Kodda tespit: PrintersPage "başarısız iş" çipi status='failed' sayıyor ama API hiç 'failed' yazmıyor (retry/cancelled) → daima 0; orphan şeridi ajan çevrimiçiyken yanmaz. KARARLAR: K1 kitchen+grill (iptal fişi dahil), bill HARİÇ. K2 uyarı=sorgu (cancelled ∧ ack NULL ∧ son 24 sa), ayrı tablo yok, backfill yok. K3 additive mig: acknowledged_at, acknowledged_by_user_id (FK SET NULL, all-or-none CHECK YOK), reprint_job_id (self-FK SET NULL) + kısmi indeks; audit_logs YOK. K4 /print-alerts GET/acknowledge(jobIds)/:id/reprint, admin+cashier, PII+bytes yanıtta YOK, 30/dk. K5 tekrar bas = AYNI bayt YENİ iş, FOR UPDATE + reprint_job_id idempotensi, eski iş ack'lenir; ORJİNAL DEĞİL damgası YOK (kâğıt hiç çıkmadı); yine düşerse yeni uyarı + "yine basılamadı" notu. K6 AppShell tek kalıcı şerit, modal yok, katlanır liste, tek Gördüm. K7 print_alerts.changed invalidate-only emitToRole admin+cashier + mount GET + connect refetch + 60 sn polling. K8 retention çakışmaz. PR: db → api → web → çip (S1 onaylandı). -->

---

---

**ADR-004 Amendment (2026-12-23) — İptal fişi üretim fişini geçemez (denetim N-42)**

`GET /print/v1/jobs/next` bir iptal fişini (`item-cancel`, `order-cancel`), aynı siparişin aynı istasyona giden daha eski ve sonuçlanmamış (`queued`/`retry`/`printing`) fişi bitene kadar vermez. Üretim fişi sonuçlanınca (basıldı ya da vazgeçildi) iptal fişi gider. Sınır: uyarı şeridindeki "Tekrar bas" eski fişi olduğu gibi basar.

**ADR-004 Amendment (2026-12-23, denetim N-17) — Geç gelen yazıcı sonucu**

Ajan sonucu bildirirken işi aldığı andaki `updatedAt`'i `claimedAt` olarak geri gönderir. İş o arada başka bir çekime geçtiyse sunucu yanıtı yok sayar (200 + güncel hâl), süren baskının sonucuna yazmaz. Alan isteğe bağlıdır: 0.0.5 ve öncesi ajanlar bugünkü gibi çalışır, koruma yeni ajan dükkâna kurulunca başlar.

---

**ADR-004 Amendment 16 (2026-12-29) — Paket fişlerinin düzeni**

**Durum:** Accepted (ürün sahibi, 29 Aralık 2026: taslak üç kez gösterildi, "Başla"). Amd5'in Layout B'si, ADR-032 Amd3 K4'ün paket fişi ve ADR-067 Amd4'ün 2–3. maddelerindeki yerleşim bununla değişir. Masa (Layout A), kasa ve iptal fişleri **değişmez**; masa ve kasa fişi altın kayıtla korunur.

**Neden:** ilk gerçek Trendyol Go siparişinin iki fişinde önemli bilgiler dağınıktı: platform adı iki kez, uzun numara başlıkta, alınacak para iki satıra bölünmüş, personel satırı boş "-".

- **K1.** İki paket fişinin başı aynıdır: bisiklet (kurye fişine de eklendi), siyah şeritte platformun adı ya da "PAKET", altında çok büyük numara. Numara platformun kısa kodu, kendi paketimizde adisyon numarasıdır; poşet onunla bulunur. **Logo yoktur** (ADR-067 Amd5 madde 6).
- **K2.** Sipariş notu çerçeve içinde, ürünlerin hemen üstündedir. Ürünler arasında noktalı çizgi; porsiyon, seçenek ve kalem notu adın altındadır (Amd5 K4'ün "adet + porsiyon" sütunu yalnız masa ve kasa fişinde kalır).
- **K3. Mutfak fişi:** fiyat, telefon, adres ve ödeme yine **yoktur** (ADR-032 Amd3 K3/K14). Müşteri adı kendi paketimizde kalır, platform siparişinde yoktur (ADR-067 K9). 
- **K4. Kurye fişi:** ad ve adres, sonra tek başına büyük telefon. Trendyol Go'nun arama kodu "Arama kodu" diye ayrı satırdadır. Platformun uzun sipariş kodu, arama koduyla aynı değilse küçük basılır.
- **K5.** Alınacak para en altta siyah şerittedir: "KAPIDA NAKİT / KART + tutar", "ÖDENDİ", "ÖDEME PLATFORMDA". Kendi paketimizde de aynı şerit kullanılır; ödeme türü yoksa basılmaz. Teslim edilip ödenmiş paketin fişi yeniden basılırsa şeritte yalnız "ÖDENDİ" yazar: para ikinci kez istenmez.
- **K6. Eski fişin hiçbir bilgisi kaybolmaz** (ürün sahibi, aynı gün, ilk fişi kâğıtta gördükten sonra: "eski fişteki bilgiler değerliydi"). İlk sürüm bazılarını kaldırmıştı; büyük numaranın altına tek blok olarak döndüler: adisyon no, tarih ve saniyesiyle saat, personel, sipariş kanalı. Müşteri, adres ve telefon başlıklarıyla yazılır; mutfak fişinde işletme adı ve "AFİYET OLSUN" yine vardır. Kendiliğinden kabul edilen siparişte personel yerine "Otomatik kabul" yazar. Ödeme türü siyah şerittedir.
- **K6.1.** Telefon "0539 000 00 00" biçiminde yazılır; uzunluğu tutmayan numara düzeltilmez, yazıldığı gibi basılır.
- **K7.** `ReceiptCanvas`'a iki çizim eklendi: `band` ve `boxed`. Altın kayıt ikisini de yazar. Şema, yazıcı programı ve ayar değişmez; geri dönüş önceki sürümdür.

**ADR-004 Amendment 17 (2026-12-30) — Kurye fişi sadeleşir, mutfak fişi eski hâline döner**

**Durum:** Accepted (ürün sahibi, 30 Aralık 2026: *"yanlardan çok boşluk var … siyah kısım çok fazla olmuş"*; taslağı gördü, *"bisiklet ve restoran ismi bugünkü hâli ile kalsın, diğer kısımlar iyi"*). Amd16'nın K1 ve K5'indeki siyah şeritlerin yerine geçer; Amd16'nın gerisi (K2–K4, K6: hiçbir bilgi kaybolmaz) aynen sürer. Masa, kasa ve iptal fişleri değişmez.

- **K1.** Bisiklet ve restoranın adı bugünkü yerinde, ortadadır. Altında iki çizgi arasında **tek satır**: solda platformun adı ya da "PAKET", sağda çok büyük numara. Sığmazsa alt alta yazılır.
- **K2.** Alınacak para siyah şeritte değil **çerçevede** ve tek satırdadır: "KAPIDA NAKİT" solda, tutar büyük ve sağda. "ÖDENDİ" ve "ÖDEME PLATFORMDA" da çerçevededir.
- **K3.** Çizimin yan boşluğu kurye fişinde 20 noktadan (2,5 mm) 4 noktaya (0,5 mm) iner. Yazıcı 80 mm kâğıdın 72 mm'sine basar; kenardaki ~4 mm donanımındır, değişmez.
- **K4. Fiş kısalır** (ürün sahibi iki fişi kâğıtta yan yana koyup karşılaştırdı: *"fişler çok uzun çıkıyor çünkü ürünlerin arasında eskiye göre çok fazla boşluk var"*). Porsiyon Amd16'dan önceki gibi adedin yanındadır ("1 Tam Kıymalı Pide"); ürünlerin arasında çizgi yoktur; seçenek ve kalem notu varsa adın altında kalır. Bisikletin üstündeki boş şerit ve telefonun üstündeki kesik çizgi kalkar; telefon ortada değil, "Müşteri" ile aynı hizadan başlar. Amd16 K2'nin noktalı çizgisinin ve alttaki porsiyon satırının yerine geçer.
- **K5. Mutfak fişi eski hâline döner.** İnceltilmiş bir taslak kasa yazıcısından basıldı, ürün sahibi beğenmedi: *"mutfak fişleri eski versiyona geri dönsün, kasa fişlerinde son tasarım devam edebilir"*. Amd16'nın mutfak fişine getirdiği **her şey geri alınır**; fiş 29 Aralık'tan önceki sürümle (`e1d7c56`) bayt bayt aynıdır. Bu yüzden Amd16 K3 ve K1/K2'nin mutfak kısmı artık geçersizdir. K1–K4 yalnız kasadan çıkan kurye fişini anlatır.
- **Neden:** aynı siparişte kurye fişindeki siyah nokta sayısı Amd16 ile eski fişin iki katına çıkmıştı (ölçüm: 75.292 → 156.786). Yazıcılar ısıyla basar, kartuş yoktur; ama dolu siyah kafayı yorar ve kasa yazıcısında şeridin üstünde beyaz çizgiler görünüyordu.

**ADR-004 Amendment 18 (2026-12-30) — Kurye fişinde büyük numara kalkar, "PAKET" ortaya gelir**

**Durum:** Accepted (ürün sahibi, 30 Aralık 2026: *"fişlerdeki büyük olan sipariş numarası kalkıp paket yazısı ortaya alınacak"*). Amd17 K1'in ikinci cümlesinin yerine geçer; gerisi sürer.

- **K1.** İki çizgi arasında yalnız "PAKET" ya da platformun adı yazar, ortadadır; punto değişmez.
- **K2. Numara kaybolmaz:** adisyon numarası altındaki "Adisyon No" satırındadır. Platform siparişinin kısa numarası (müşterinin ve platform ekranının söylediği) "Sipariş kodu: 42 (n0s1-w0k1)" satırına iner; uzun kod telefonun altında zaten yazıyorsa (Trendyol Go) yalnız kısa numara yazılır.
- Mutfak, masa ve iptal fişleri değişmez: onlarda bu başlık yoktur.

