## ADR-032 — İkincil Yazıcı Yönlendirmesi (Mutfak / Kasa Fişi İş-Türü Filtresi)

- **Durum**: Accepted (2026-07-05, Session 83 — işletme sahibi/kullanıcı onayı; Design B seçildi; architect taslağı + main-context claim-query doğrulaması)
- **Tarih**: 2026-07-05 (Session 83)
- **İlişki**: ADR-004 (Print Agent Mimarisi) genişletmesi. ADR-004 §5 + `enqueue-kitchen-job.ts:114` yorumu "secondary printer routing v5.1" olarak ERTELEMİŞTİ. Restoran sahibi pilot go-live için bu ayrımı ZORUNLU ilan etti → erteleme geri alınıyor, pilota çekiliyor (kapsam büyümesi → yeni ADR ile gerekçelendirildi, CLAUDE.md core directive 6). Yeni ADR olarak numaralandı (ADR-004 Amendment değil) çünkü: (a) yeni bir runtime kontratı (claim query param + config alanı) getiriyor, (b) ADR-022 v5.1+ backlog'undan bir kalemi öne çekiyor — bağımsız izlenebilirlik değerli. ADR-004 hâlâ üst mimari; bu ADR onun altında dar bir yönlendirme kararı.

### Bağlam

Print job'lar tek bir tenant-başına kuyruğa (`print_jobs`) yazılır. Tablonun yönlendirme/rol/kind kolonu YOK; tek anlamsal etiket `payload.kind ∈ {'kitchen','bill'}` (JSONB).
- `enqueueKitchenJob` → `payload.kind='kitchen'` (kitchen_dest_label sabit 'MUTFAK'); `enqueueBillJob` → `payload.kind='bill'`. İkisi de `status='queued'`, aynı tenant.
- Claim endpoint `GET /print/v1/jobs/next` (print-jobs.ts:200-258): atomik `UPDATE print_jobs SET status='printing' WHERE id = (SELECT ... WHERE tenant_id=$1 AND (queued OR retry-hazır OR printing-stale) ORDER BY (status='printing'), created_at FOR UPDATE SKIP LOCKED LIMIT 1)`. **Yalnız tenant_id + status'a göre filtreler. İş-türü / yazıcı-rolü filtresi YOK.** Üç dal: queued, retry (backoff geçmiş), reclaim-stale-printing.
- Model 1:1 agent↔yazıcı (ADR-004 §5). 2 yazıcı = 2 Print Agent instance. Her ikisi de aynı `/jobs/next`'i poll eder.

**Sorun:** İki agent (mutfak + kasa) aynı kuyruktan job yarışır. Kasa agent'ı bir mutfak fişini kapıp yanlış yazıcıda basabilir (ve tersi). Pilot için mutfak fişleri mutfak yazıcısına, adisyon/kasa fişleri kasa yazıcısına gitmek ZORUNDA.

**Kapsam kilidi:** Bu, v3'ün tam "kategori→yazıcı" eşleme tablosu DEĞİL (o v5.1'de kalır). Yalnız iş-türü (mutfak vs adisyon) → agent yönlendirmesi. Yönetim UI'si YOK (ADR-004 Amendment 2 ile v5.1'e ertelenmişti — burada da ertelenmiş kalır). Tek-tenant pilot.

### Karar

**Design B — Claim-anında iş-türü filtresi (migration'sız).** Yönlendirme, agent'ın zaten okuduğu config dosyasına eklenen bir `jobKinds` listesi ile yapılır; agent poll ederken bunu query param olarak gönderir; claim sorgusunun iç SELECT'ine tek bir predikat eklenir.

**1. Agent config şeması (`print-agent.json`) — `jobKinds` alanı eklenir:**
- `PrintJobKindSchema = z.enum(['kitchen','bill'])`.
- `AgentConfigSchema`'ya `jobKinds: z.array(PrintJobKindSchema).nonempty().optional()`.
- Mutfak yazıcısı config: `"jobKinds": ["kitchen"]`. Kasa yazıcısı config: `"jobKinds": ["bill"]`.
- Alan yoksa (undefined) → agent hiçbir `kind` param göndermez → HER ŞEYİ claim eder (mevcut davranış, kırılma yok).
- `.nonempty()`: `[]` boş dizi anlamsız → config hatası olarak boot'ta fail-fast.

**2. Agent poll davranışı (`apps/print-agent/src/index.ts`):** `jobKinds` varsa `GET /print/v1/jobs/next?wait=N&kind=kitchen` (tekrarlı query param; `?wait=` zaten var). Yoksa param eklenmez.

**3. Claim query değişikliği (`apps/api/src/routes/print-jobs.ts`):** Endpoint `req.query['kind']`'i okur → `string[]` normalize (tek/CSV/tekrarlı) → `PrintJobKindSchema` ile doğrular (geçersiz → 400 VALIDATION_ERROR); boş/eksik → `null`. İç SELECT'in WHERE'ine **tek satır** eklenir — status-OR bloğunun DIŞINDA AND ile → üç dalı da (queued/retry/printing-stale) otomatik kapsar:

```sql
WHERE tenant_id = ${tenantId}
  AND (${kinds}::text[] IS NULL OR payload->>'kind' = ANY(${kinds}::text[]))   -- ← EKLENEN
  AND ( status = 'queued'
        OR (status = 'retry' AND retry_at IS NOT NULL AND retry_at <= now())
        OR (status = 'printing' AND updated_at < now() - make_interval(secs => ${RECLAIM_STALE_SECONDS})) )
```

**4. Register API kontratı — DEĞİŞMEZ** (`{ apiKey, deviceFingerprint }`). Yönlendirme server-authoritative DEĞİL (pilot); agent kendi config'iyle beyan eder (bilinçli ödünleşim).
**5. Enqueue — DEĞİŞMEZ** (`payload.kind` zaten discriminator).

### Kritik kenar durumlar

1. **Üç dalın hepsi filtrelenir** (predikat status-OR DIŞINDA AND ile). Kasa agent'ı (`kind=bill`) stale bir MUTFAK job'unu **reclaim EDEMEZ** → en tehlikeli cross-role yanlış-basım kapatılır. Test explicit doğrulamalı.
2. **Geriye dönük uyumluluk.** `jobKinds`/param yok → `kinds IS NULL` → filtre yok → her şeyi alır. Tek-yazıcı kurulumlar + prod'daki mevcut bootstrap agent AYNEN çalışır.
3. **Rol-eşleşen agent offline** → o `kind` `queued`'da birikir; cross-role fallback YOK (yanlış yazıcıda basmak geç basmaktan kötü). Agent dönünce FIFO basar. Belgelendi.
4. **Yönetim UI'si YOK** — yönlendirme yalnız agent config dosyasıyla (v5.1'de kalır).
5. **Migration YOK** → ADR-003 forward-only / ADR-031 K12 CONCURRENTLY-gate TETİKLENMEZ (DDL yok). db-migration-guard'a iş düşmez.
6. **Mevcut bootstrap agent:** config'ine dokunulmazsa her şeyi alır; ikinci yazıcı eklenince config'ine doğru `jobKinds` yazılır (backfill/UPDATE gerekmez — dosya düzenlemesi).

### Alternatifler

- **Design A — server-side `agents.printer_role` (migration):** enum + kolon + register API rol kabul + claim'de agent-rol lookup. **Reddedildi (pilot):** 1:1 + UI'siz modelde rol yine config'e yazılıyor; A bu bilgiyi ek migration + register değişikliği + hot-path per-claim lookup'a zorluyor → net maliyet, sıfır fayda. **v5.1 promosyon yolu:** yönetim UI'si gelince rol server-authoritative+revoke-edilebilir → o zaman A. `payload.kind` korunduğu için A sonradan üstüne bindirilebilir.
- payload'a `printerRole` gömmek (kind zaten var) / iki ayrı kuyruk tablosu (reclaim/retry ikiye katlanır) / hiç yönlendirme (sahip ZORUNLU ilan etti) — hepsi reddedildi.

### Sonuçlar

- **(+)** Migration/şema/prod-DDL yok → go-live öncesi en düşük risk. Dosya-tabanlı config modeliyle birebir tutarlı. Tek SQL predikatı üç dalı kapsar (cross-role reclaim kapatılır). Default permissive (mevcut agent kırılmaz). v5.1'e ileri-uyumlu.
- **(−)** Server-authoritative DEĞİL — agent kendi filtresini beyan eder; yanlış-config'li agent yanlış kind çekebilir. Tek-tenant, kendi donanımı, agent JWT var → tehdit düşük (server-authoritative = v5.1 Design A). Rol-eşleşen agent offline → kind birikir. `jobKinds` yanlış yazılırsa (iki agent de `["bill"]`) mutfak hiç basmaz → kurulum runbook'unda "her kind'a en az bir agent" kontrolü (operasyonel).

### Definition of Done (implementer)

- [ ] `packages/shared-types/src/print-agent.ts`: `PrintJobKindSchema` export + `AgentConfigSchema.jobKinds` (optional, nonempty).
- [ ] `apps/api/src/routes/print-jobs.ts`: `?kind` param oku+normalize+zod (geçersiz→400); iç SELECT'e `AND (${kinds}::text[] IS NULL OR payload->>'kind' = ANY(${kinds}::text[]))`.
- [ ] `apps/print-agent/src/printer/config.ts`: `jobKinds` parse+expose.
- [ ] `apps/print-agent/src/index.ts`: `jobKinds` varsa `?kind=` param(lar)ı ekle.
- [ ] Test (LOKAL, pos_test): (a) `kind=bill` agent `kind='kitchen'` queued ALMAZ; (b) stale `kind='kitchen'` printing RECLAIM ETMEZ (üç-dal); (c) `kind` yok → hepsi (backward-compat); (d) retry-hazır kitchen yalnız kitchen'a; (e) geçersiz `?kind=foo`→400.
- [ ] Kurulum runbook notu: ikinci yazıcıda doğru `jobKinds` + "her kind'a en az bir agent".
- [ ] ADR-022 (v5.1) güncelle: tam kategori→yazıcı + server-authoritative rol (Design A) + yönetim UI hâlâ v5.1.
- [ ] i18n/UI YOK (config dosyası) → hci gate uygulanmaz. security-reviewer: agent-beyan-rol ödünleşimi tek-tenant pilotta onay.

<!-- ADR-032 Accepted (2026-07-05, Session 83) — İKİNCİL YAZICI YÖNLENDİRMESİ (mutfak/kasa fişi iş-türü filtresi); ADR-004 §5 + enqueue-kitchen-job.ts:114 "secondary printer routing v5.1" ERTELEMESİ pilota çekildi (kullanıcı ZORUNLU ilan etti, kapsam-büyümesi→yeni ADR). Design B SEÇİLDİ (migration'sız): agent config `jobKinds:["kitchen"]|["bill"]` (optional/nonempty, yoksa=hepsi backward-compat) → agent `/jobs/next?kind=` gönderir → claim iç-SELECT'e `AND (kinds IS NULL OR payload->>'kind' = ANY(kinds))` TEK predikat, status-OR DIŞINDA→3 dalı da (queued/retry/reclaim-stale) kapsar (kasa agent stale mutfak job RECLAIM edemez=en tehlikeli cross-role kapandı). Register/enqueue DEĞİŞMEZ. Design A (agents.printer_role migration+server-authoritative rol) REDDEDİLDİ→v5.1 (yönetim UI ile). MIGRATION YOK→K12 CONCURRENTLY-gate tetiklenmez. Kapsam: yalnız iş-türü(mutfak vs adisyon)→agent; tam kategori→yazıcı tablosu+UI v5.1. Ödünleşim(−): agent kendi kind'ını beyan (server-auth değil, tek-tenant pilotta kabul); rol-agent offline→kind birikir; yanlış-config(iki agent ["bill"])→mutfak basmaz→runbook "her kind'a ≥1 agent". DoD: shared-types+api claim+print-agent config/poll+5 test(reclaim dahil)+runbook+ADR-022 v5.1 not. Bağlı: ADR-004 §5/Amd2 · ADR-022 · ADR-003 · ADR-031 K12 -->

---

## ADR-032 Amendment 1 — Mutfak İstasyon Yönlendirmesi (fırın/ızgara ayrı kağıt fişi; agent render-kontratı DEĞİŞMEZ)

- **Durum**: **Accepted (2026-07-20)** — ürün sahibi İlhan kararı. **Kod S100'de sevk edildi** (PR #405, main `3e706e9`, migration head **048**); **prod'a HENÜZ İNMEDİ** (prod `b335212`) ve **hiçbir kategori ataması yapılmadı** → sahadaki davranış bugün hâlâ tek mutfak hattıdır. Denetim: 6 lens + çürütme süzgeci + eksik-avı (52 bulgu → 20 çürütüldü → 32 kaldı; **1 BLOKER** = exe teslim yolu, K7'ye işlendi). Bulgular K4/K5/K6/K7/K8/K9/K10/K11 metinlerine işlendi; **K13–K16 yeni karar** olarak eklendi. Aynı gün onaylanan üç açık madde: **K1 slug = `grill`** · **K11 gate-fallback = bölünmeyi kapat, cutover devam** · **K9 takvim = kademeli plan**.
- **Tarih**: 2026-07-20
- **Kapsam sınırı (S100 kapanışında daraltıldı):** **admin yazıcı-yönetim ekranı bu Amendment'ın DIŞINDADIR** → **✅ ADR-032 Amendment 2 olarak yazıldı ve Dilim A+B S101'de sevk edildi (2026-07-21, PR #411)**; bu belgedeki "istasyon ataması **doğrudan SQL**" ifadesi o tarihten itibaren **bayattır** — atama artık `/tanimlamalar/yazicilar` ekranından yapılır (`PUT /printers/:id/categories`, audit'li).
- **İlişki**: ADR-032 (İkincil Yazıcı Yönlendirmesi — `payload.kind` + agent `jobKinds` claim filtresi; Design B) genişletmesi; o ADR'ın "3. fiziksel hat = v5.1" kapsam-kilidini **yalnız ikinci mutfak istasyonu için** açar. Bağlı: **ADR-004 §5** (1 agent = 1 yazıcı) · **ADR-004 Amd4** (spooler-RAW transport — DEĞİŞMEZ, byte taşır) · **ADR-004 Amd5** (kitchen-receipt 2-layout + enqueue fetch-otoritesi K12) · **ADR-004 Amd9** (raster render — DEĞİŞMEZ; her istasyon fişi aynı boru hattından) · **ADR-020 K2** (`categories.kitchen_print` = KDS görünürlüğü + sent-transition) · **ADR-024** (denetim) · **ADR-031** (cutover 24-26 Tem go/no-go; 23 Tem gate) · **ADR-027 Amd2 K10** (iptal fişinin kasa kopyası talebi bu Amendment'ın K14'ü zaten karşıladığı için DÜŞTÜ). İlgili dersler: [[feedback_print_agent_new_transport_cutover_deploy]] · [[feedback_ops_script_execute_not_review]].
- **Kapsam (dosya)**: `packages/shared-types/src/print-agent.ts` (enum +1 + `KITCHEN_STATION_KINDS` alt-kümesi) · `packages/db/migrations/048_categories_print_station.sql` (1 additive kolon) · `apps/api/src/print/resolve-item-stations.ts` (**yeni**, paylaşılan yardımcı) · `apps/api/src/print/enqueue-kitchen-job.ts` (istasyona-göre gruplama) · `apps/api/src/print/enqueue-cancel-job.ts` (aynı gruplama — K14) · `apps/api/src/print/templates/kitchen-receipt.ts` (istasyon etiketi + parça göstergesi — K16) · print-agent **exe REBUILD** (tek paylaşılan binary — K7) + `apps/print-agent/installer/install-second-agent.ps1` (ValidateSet + TCP transport — K7) · `docs/ops/` runbook güncellemeleri (K9/K10/K13).
- **Neden ADR-032 Amendment (yeni ADR değil):** Amd5/6/7 kriteri — yeni server/cross-service runtime kontratı (endpoint/payload-şeması/claim-semantiği) getiren → yeni ADR; getirmeyen → amendment. Bu iş agent↔server kontratının **şeklini** değiştirmez: `register`/`refresh`/`jobs/next`/`jobs/:id/result` imzaları, `payload` şekli (`{kind, meta, bytesBase64}`), `?kind=` claim semantiği AYNEN kalır. Değişen tek şey `PrintJobKindSchema` **değer kümesine bir eleman eklenmesi** (yapısal genişleme, breaking değil) + enqueue'nun kind'ı **sabit yerine kategoriden türetmesi**. **Karşı-argüman kayda geçer:** enum-genişleme + 1 migration + enqueue-rewrite getiriyor; ADR-034 olarak da numaralandırılabilirdi (içerik aynen geçerli).

### Kademeli uygulama planı (ürün sahibi kararı, denetim sonrası revize)

Denetim, "mevcut iki exe UNTOUCHED" varsayımını çürüttü (tek paylaşılan binary — K7). Ürün sahibi işi kabul ederken o güvenceye dayanmıştı; dayanak düşünce karar yeniden alındı. Yeni plan **exe değişimini bölünmeyi açmaktan AYIRIR** — her adım tek başına doğrulanabilir ve geri alınabilir:

1. **Sunucu deploy (davranış-nötr).** Migration 048 + enum + enqueue gruplama + iptal yönlendirmesi prod'a. Tüm `print_station` NULL → çıktı bugünkü ile **birebir aynı**. Geri alma: revert + deploy.
2. **Binary değişimi (davranış-nötr).** Yeni exe dükkan-PC'sine (K7 reçetesi), **eski binary yedekte**. Yeni binary geriye uyumlu: `kitchen`/`bill` config'leri geçerli kalır. FIRIN + KASA **bir tam servis günü** izlenir. Geri alma: `.bak` exe + servisleri başlat.
3. **Izgara agent'ı + üç yazıcı smoke (K11).** Yeni servis ayrı config ile kurulur; üç yazıcıda fiziksel smoke.
4. **Smoke YEŞİLSE — atama SQL'i (K9 adım 6a/6b sırasıyla).** Tek geri dönülemez adım budur ve **en sondadır**.

Herhangi bir adım takılırsa: bölünme **kapalı** kalır, cutover bugünkü kanıtlı davranışla devam eder (K11 fallback).

### Bağlam

**Talep.** Adisyo'da mutfak işi FIRIN ve IZGARA istasyonları arasında bölünüyor (yazıcı-düzenleme modalinde "MUTFAK GRUBU" → kategori-bazlı istasyon eşlemesi). v5 bugüne kadar TEK mutfak hattı (`kind='kitchen'`) taşıyordu → tüm pişecek kalemler tek fişte. Cutover'da fırıncı ve ızgaracı **aynı kağıt fişe** bakacaktı; ürün sahibi bunu kabul etmedi. **Karar: fiş bölünmesi cutover'a yetişecek.**

**Kısıt değişikliği.** "print-agent exe'si değişmeyecek" kısıtı artık GEÇERLİ DEĞİL; ama exe/dükkan-PC teması **asgaride** tutulmalı.

**Prod gerçeği (doğrulanmış 2026-07-20).** `agents` 3 satır: `bootstrap-initial` (ölü) + `DESKTOP-12RF81K-kasa` (aktif) + `DESKTOP-12RF81K-win32` (aktif). `print_jobs`: `bill` 20 success · `kitchen` 50 success · **0 failed**. Migration head 047 (bu Amendment 048'i ekledi). Render **raster** (Amd9) → codepage/CP857 ilgisiz.

### Doğrulama bulguları (kod-teyitli — ana-context hipotezi test edildi)

**Hipotez:** mevcut `kitchen` hattı AYNEN kalır + 3. yazıcıya yeni istasyon adı + sunucu yeni adı kabul eder → mevcut iki exe'ye dokunulmaz. → **BÜYÜK ÖLÇÜDE TUTAR, iki düzeltmeyle (ve bir çürütmeyle: exe TEK ve PAYLAŞILAN — K7a).**

- `print-agent.ts` — `PrintJobKindSchema = z.enum(['kitchen','bill'])`. Değer eklemek **additive/backward-compatible**. **Kodda tespit.**
- `apps/print-agent/src/printer/config.ts:89,183-192` — `jobKinds` boot'ta `z.array(PrintJobKindSchema).parse()` ile doğrulanır (**fail-fast**). → **DÜZELTME 1 (KRİTİK):** sahadaki exe ESKİ enum'u bundle'lar; ona `jobKinds:['grill']` verilirse boot'ta fail-fast eder → grill agent'ı **güncel-enum'lu YENİ build** ister.
- `apps/api/src/routes/print-jobs.ts:187-197` (`parseKindFilter`) + `:270` claim SELECT `payload->>'kind' = ANY(...)` — gelen `?kind=` enum'a karşı doğrulanır; enum-dışı → `VALIDATION_ERROR` 400. Claim SQL string-agnostik → enum genişleyince ek değişiklik istemez. **Kodda tespit.**
- `enqueue-kitchen-job.ts:211` — `kind: 'kitchen'` **sabit-kodlu**; item'lar categories'e join EDİLMİYORdu. → **DÜZELTME 2:** enqueue, sent item'ları kategori istasyonuna göre **gruplamalı**, grup başına ayrı job yazmalı. Server-side, tek dosya; caller'lar değişmez (Amd5 K12). **Kodda tespit.**
- `orders.ts:641` + `kds.ts:145` — **iki hot-path da** `categories.kitchen_print = true` filtreler. İstasyon eşlemesi bu bayrağı ASLA değiştirmemeli. **Kodda tespit.**
- **`process-job.ts`'de `payload.kind`'a dallanma YOK** → agent **render-agnostik**: `bytesBase64`'ü kind'a bakmadan basar; kind yalnız CLAIM FİLTRESİdir. **Hipotezin çekirdeği doğrulandı.** **Kodda tespit.**
- **Doğrulanmamış (yalnız [USER] dükkan-PC'de teyit eder):** mevcut `win32` (kitchen) agent config'i `jobKinds:['kitchen']` mi, filtresiz mi? → **K6 blokeri.**

### Kararlar (K1–K16)

**K1 — İstasyon = bir `kind` değeri; enum GENİŞLETİLİR (+1 = `grill`). Slug-string / ayrı station kavramı / join tablosu YOK.** Mevcut `kitchen` hattı FIRIN yazıcısına bağlı (dükkan-PC config `{"type":"tcp","host":"192.168.1.120"}` = `FIRIN2025`; ürün sahibi teyit etti) → `kitchen` **yeniden adlandırılmaz**, ikinci istasyon `grill` olur. Kod-içi İngilizce (CLAUDE.md), kullanıcıya görünen her yerde "IZGARA". `payload` şekli ve claim semantiği AYNI; geriye uyum (`kitchen`/`bill`) korunur; 4. istasyon = bir enum-değeri + deploy. **Neden slug DEĞİL:** slug-string boot-fail-fast'i, claim-400'ü ve TS-exhaustiveness'ı kaybeder — bunlar tam da deploy-sıra/typo trap'ini yakalayan korumalardır (güvenlik > geliştirme-hızı). **Neden ayrı `station` kavramı DEĞİL:** mevcut kind/jobKinds/claim makinesi ZATEN "filtrelenmiş agent'a payload yönlendir" yapıyor; paralel boyut v3'ün `type`+`roles` ölü-ikiliğidir. İstasyon = kind (1:1).

**K2 — Kategori→istasyon eşlemesi: yeni `categories.print_station TEXT NULL`. `kitchen_print` DEĞİŞMEZ (ORTOGONAL).** `kitchen_print` boolean, KDS görünürlüğü + sent-transition **TEK OTORİTE olarak KALIR** (ADR-020 K2). `print_station` yalnız **HANGİ mutfak yazıcısı** sorusunu yanıtlar ve **yalnız enqueue okur**. `NULL` = base istasyon `kitchen`. `kitchen_print=false` → `print_station` anlamsız (yok sayılır). Tek nullable kolon → çoklu-istasyon/join tablosu YOK (kapsam kilidi).

**K3 — KDS istasyona göre BÖLÜNMEZ (kapsam kilidi).** `kds.ts` birleşik görünümü AYNEN kalır; `kds.ts` **dokunulmaz**. Şikayet **KAĞIT** bölünmesiydi, ekran değil. Fırıncı+ızgaracı KDS'i paylaşır, KAĞIT ayrı basılır. İstasyon-bazlı KDS → v5.1.

**K4 — Enqueue: istasyona göre gruplama (server-side, tek dosya).** `enqueueKitchenJob` sent item'ları `print_station`'a (NULL→`kitchen`) göre gruplar; HER grup için ayrı raster fiş (Amd9) + ayrı `print_jobs` satırı (`payload.kind` = station). Tüm kategoriler NULL iken tek grup → tek `kind='kitchen'` job → **davranış BUGÜNKÜYLE BİREBİR AYNI** (bayt-eşitliği regresyon testiyle sabitlendi). Karışık sipariş (pide+köfte) → 2 job. **Caller'lar (orders.ts) DEĞİŞMEZ** (Amd5 K12 fetch-otoritesi). `enqueue-bill-job` **DEĞİŞMEZ**.

**K4a — JOIN predikatı AÇIKÇA sabitlenir (denetim: "sent ama hiçbir gruba düşmeyen kalem" tuzağı).** Gruplama sorgusu sent-set sorgusuyla (`orders.ts:622-641`) **BİREBİR aynı kapsamı** kullanır: `LEFT JOIN products … LEFT JOIN categories …`, **`deleted_at` filtresi YOK** (INNER JOIN veya `deleted_at IS NULL` eklemek YASAK). Gerekçe: `order_items.product_id` nullable ve ürün/kategori servis sırasında soft-delete edilebilir; eleyen bir sorgu kalemi **hiçbir fişte** bırakmazdı (K5 fallback bunu KAPSAMAZ — fallback değere bakar, satır yokluğuna değil). **İnvaryant:** gruplara dağıtılan kalem sayısı = sent kalem sayısı; eşit değilse iz bırakılır.

**K4b — ⛔ SUPERSEDED (2026-07-21) by ADR-032 Amendment 3 K1 — Layout B (paket/takeaway) BÖLÜNMEZ.** ~~İstasyon-bölmesi **yalnız `order_type='dine_in'` (Layout A)** için uygulanır; paket/gel-al **tek `kitchen` job** kalır. Gerekçe: kitchen-receipt Layout B **sipariş-seviyesi** alanlar basıyor (`total_cents`, müşteri adı/telefon/adres/ödeme) — bölünürse her istasyon fişinde TAM tutar + PII tekrarlanır, kalem-toplamıyla çelişir (kurye/kasiyer için gerçek hata kaynağı). Şikayet zaten salon mutfağıydı.~~

> **GERİ ALINDI — Amd3 K1 (2026-07-21, PR #415).** Bu kararın **iki dayanağı da yanlışlandı:** (a) ürün sahibi paket için de bölünme istedi; (b) mutfak fişinde tutar zaten istenmiyordu → **Amd3 K3** fiyatı Layout B'den tümden kaldırdı ve bu kararın gerekçesini ortadan kaldırdı (K3, K1'in ÖN KOŞULUdur, aynı PR'da gitti). **Ağırlaştırıcı:** ızgarada KDS yok → paket ızgara kalemleri **hiçbir kâğıtta ve hiçbir ekranda yoktu** = cutover'da sessizce kaybolan sipariş. `order_type` koşulu `enqueue-kitchen-job.ts`'ten **silindi**; bölünme artık **tüm sipariş türlerinde** çalışır. Not: `enqueue-cancel-job.ts` bölünmeyi zaten koşulsuz yapıyordu → canlıda sipariş fişi FIRIN'dan, iptal fişi IZGARA'dan çıkıyordu; iki yol Amd3 ile hizalandı.

**K4c — `payload.meta` grup-bazlıdır.** Bir sipariş N job üretebilir: `meta.itemCount` = **o grubun** kalem sayısı; ek olarak `groupIndex`/`groupCount`; `orderId`/`orderNo` aynı kalır. Payload **şekli** değişmez (meta serbest JSONB; agent meta okumaz). Doğrulama sorguları `GROUP BY payload->>'kind'` ile yazılır.

**K5 — Tip-güvenli varsayılan (v3-fallback panzehiri).** Fallback `PrintJobKindSchema`'ya karşı **DEĞİL**, açık bir mutfak alt-kümesine karşı çalışır: `KITCHEN_STATION_KINDS = ['kitchen','grill'] as const` + `isKitchenStation()` (shared-types). Enqueue, DB'den okuduğu `print_station`'ı **yalnız bu alt-kümeye** karşı doğrular; **satır yoksa (K4a), NULL ise, bilinmeyense VEYA `'bill'` ise → `kitchen`**. **Neden kritik:** `'bill'` enum'un GEÇERLİ üyesidir; implementer'ın doğal refleksi `PrintJobKindSchema.safeParse` olur ve `print_station='bill'` typo'su fallback'i TETİKLEMEZ → mutfak fişi kasa yazıcısından çıkardı (tam da v3 hatası). Alt-küme ile bu **yapısal olarak imkânsız**. **DB CHECK constraint YOK** (alt-küme parse'ı yeterli + migration additive-only kalsın).

**K6 — Mevcut kitchen agent config doğrulaması (BLOKER — [USER]).** Split'in çalışması için `win32` (kitchen) agent config'i **`jobKinds:['kitchen']` OLMALI**; filtresizse grill job'unu da claim eder → **ızgara fişi fırından çıkar**. Filtresizse `jobKinds:["kitchen"]` eklenir + `Restart-Service` (config JSON **BOM'suz**). **KABUL KRİTERİ DOSYA DEĞİL LOG:** `config.ts:183-192` `loadJobKinds()` **önce `PRINT_AGENT_JOB_KINDS` env'ine bakar**; env doluysa dosyadaki alan hiç okunmaz → "dosyaya yazdım ✓" yanıltıcıdır. Üçü birden: (i) agent stdout'unda `başlatıldı (… jobKinds=kitchen)`; (ii) `nssm get <svc> AppEnvironmentExtra` çıktısında `PRINT_AGENT_JOB_KINDS` **yok**; (iii) `[Environment]::GetEnvironmentVariable('PRINT_AGENT_JOB_KINDS','Machine')` **boş**. `kasa` agent `['bill']` aynı üçlüyle teyit edilir.

**K7 — Exe teslimi + 3. agent kurulumu (denetim BLOKER'i; önceki metnin üç iddiası kod-teyitli YANLIŞTI).**

**(a) "Mevcut 2 exe UNTOUCHED" — YANLIŞ.** Sahada **tek paylaşılan `print-agent.exe`** var: MSI tek binary kurar ve `install-second-agent.ps1` ikinci/üçüncü servisi **AYNI dosyaya** kaydeder. Güncel-enum'lu exe teslim etmek → **üç agent da yeni binary ile çalışır**. Kabul edilir (enum genişlemesi additive superset; `config.ts` eski config'leri aynen kabul eder; `process-job.ts`'de kind dallanması yok → render davranışı değişmez), ama **regresyon yüzeyi 3 servistir** → smoke ÜÇ yazıcıyı kapsar (K11).

**(b) Teslim yolu: MSI upgrade DEĞİL, copy-over (S89/S97 kanıtlı pattern).** `Stop-Service` (tüm print-agent servisleri) → `print-agent.exe` + `spooler-raw.exe` kopyala (SHA256 + boyut guard, `.bak` yedek) → `Start-Service` → her serviste boot log doğrula. **MSI upgrade YAPILMAZ:** `Version="0.0.3"` sahada kurulu + `AllowSameVersionUpgrades` yok → no-op; sürüm bump edilse bile MSI birincil servisi remove+install eder ve **nssm `AppEnvironmentExtra` (API_URL/API_KEY) SİLİNİR** → CANLI mutfak agent'ı ölür. Teslim **paste-güvenli kanaldan** (secret gist + `irm -OutFile`). **Geri-alma:** `.bak` + `Start-Service`.

**(c) `install-second-agent.ps1` DEĞİŞİR.** `[ValidateSet('kitchen','bill')]` → `-JobKinds grill` **parametre-bağlamada reddedilirdi**, script hiç başlamazdı. ValidateSet'e `grill` eklenir, varsayılan `'bill'` korunur. **S100 ek bulgusu (kod okumakla değil ÇALIŞTIRMAKLA çıktı — [[feedback_ops_script_execute_not_review]]):** script **BOM'suzdu** → PS5.1 onu windows-1254 okuyor, em-dash akıllı-tırnağa dönüşüp string'i kapatıyor, `Unexpected token` → **kurulum ilk satırda patlayacaktı**. BOM + uyarı notu eklendi. Ayrıca **TCP transport parametreleri** (`-PrinterHost`, `-PrinterPort 9100`) eklendi — IZGARA spooler değil, doğrudan TCP'dir (K15) — ve mevcut-config sessiz-geçme uyarısı yazıldı.

**Kurulum komutu (TAM — eksik parametre = sessiz yanlış kurulum; IZGARA TCP olduğu için `-PrinterHost` kullanılır, `-PrinterName` DEĞİL):**
```powershell
.\install-second-agent.ps1 `
  -ServiceName RestoranPosPrintAgentGrill `
  -JobKinds grill `
  -ConfigPath "$env:PROGRAMDATA\restoran-pos\print-agent-grill.json" `
  -PrinterHost 192.168.1.87 -PrinterPort 9100 `
  -DeviceFingerprint "$env:COMPUTERNAME-grill" `
  -ApiUrl "https://restoranpos.org/api" `
  -SetApiKey
```
- **`-ConfigPath` ZORUNLU:** varsayılan `print-agent-bill.json`'dır ve **kasa agent'ının canlı dosyasıdır**; script var olan dosyaya dokunmaz → grill servisi `KASA-2026 / ['bill']` devralırdı (özet çıktısı yine de yanıltıcı biçimde `grill` basar).
- **`-ApiUrl` ZORUNLU:** agent varsayılanı `http://localhost:4001` ve bu makinede `PRINT_AGENT_API_URL` sistem env'inde YOK → verilmezse ECONNREFUSED döngüsü (S89'da birebir yaşandı).
- **API key: YENİ KEY ÜRETİLMEZ.** `/agent/register` eşleşen satırın `api_key_hash`'ini kopyalar; ayrı key üretecek endpoint/UI/script **yoktur**. `-SetApiKey` istemine prod `/root/pos-secrets.env` içindeki **MEVCUT `PRINT_AGENT_API_KEY`** girilir. Ayrışma **`device_fingerprint`** ile olur (tenant içinde UNIQUE).

**K8 — Migration güvenliği (KIRMIZI BAYRAK — canlı veri, cutover'a ~3 gün).** `ALTER TABLE categories ADD COLUMN print_station TEXT` — **nullable · DEFAULT yok** (tablo yeniden-yazımı YOK) · **NOT NULL yok · index yok · CHECK yok · backfill yok**. **`down` bölümü YOK** — proje forward-only (ADR-003 §9.5c); dosya başına `-- Forward-only (ADR-003) — DOWN migration yok`. **Şema geri-alması YOKTUR; tek geri-alma yolu K10 (veri seviyesi).** `DROP COLUMN print_station` **runbook'ta YASAKTIR** — canlı API kolonu okurken düşürmek her enqueue'yu `42703` ile patlatır ve mutfak basımını **tamamen** durdurur (nullable/nötr olduğu için düşürmenin operasyonel değeri de yoktur). `orders`/`products`/`print_jobs`/`agents` tablolarına HİÇ dokunulmaz. Codegen doğrulaması zorunlu (`git diff generated.ts` → `string | null`). ADR-031 K12 CONCURRENTLY gate tetiklenmez (index yok).

**K9 — Deploy sırası (EN KRİTİK — yanlış sıra = mutfak SESSİZCE basmayı durdurur).** **(1)** Migration → prod (tümü NULL→kitchen; güvenli-anytime). **(2)** Server code (enum +`grill`, enqueue-gruplama) → prod (hâlâ tek grup; `grill` parser'ca kabul, emit YOK). **(2b) Exe copy-over** (K7b) → **her üç servisin** boot log'u doğrulanır. **(3)** Mevcut kitchen agent `['kitchen']` teyit/kısıtla (K6 üçlü kabul kriteri). **(4)** Grill agent kur (K7 tam komut) → register.

> **(4) KABUL KRİTERİ ÖLÇÜLEBİLİR.** "Servis Running + register OK" **yetmez**: `/agent/register` `kind`'a **hiç bakmaz** → 200 yanıtı sunucunun `grill` enum'unu tanıdığına dair **sıfır** bilgi taşır. Prod'da `shared-types` **dist build atlanırsa** `parseKindFilter` `grill`'i reddeder → her poll **400**, agent bunu yalnız loglar, servis "Running" görünür. Üçü birden yeşil olmadan (5)'e geçilmez: (i) `…Grill-stdout.log` içinde `jobKinds=grill` + `register OK: agentId=`; (ii) `…Grill-stderr.log` içinde **`HTTP 400` YOK** (bir dakika idle poll); (iii) `SELECT device_fingerprint, last_seen_at FROM agents WHERE tenant_id=$1 AND revoked_at IS NULL` → **üç canlı satır**.

**(5)** Fiziksel smoke (K11, 23 Tem gate) — **kapanış sonrası**. **(6) SMOKE YEŞİLDEN SONRA, İKİ FAZDA:** **(6a)** yalnız **TEK** kategori (`KARIŞIK IZGARA`) grill'e atanır → karışık test siparişiyle uçtan-uca smoke → kırmızıysa K10 ile geri dön; **(6b)** yeşilse kalan iki IZGARA kategorisi + İÇECEKLER (K13). Trap ("agent yokken kategoriye ata → job kuyrukta sessiz bekler") **adım-sırasıyla imkânsız**.

**Kabul edilen kategori eşlemesi (ürün sahibi, 2026-07-20):** **FIRIN (`kitchen`, NULL bırakılır):** PİDE · LAHMACUN · ÇORBALAR · SALATALAR · TATLI. **IZGARA (`grill`):** KARIŞIK IZGARA · IZGARA ÇEŞİTLERİ · DÜRÜMLER. **İÇECEKLER:** `kitchen_print=false` (K13; hiçbir mutfak yazıcısına gitmez). Doğrulama beklentisi: `kitchen 5 · grill 3`.

**Atama SQL biçimi (zorunlu kalıp):** her ifade `WHERE tenant_id = '<DİLAN-PİDE-UUID>' AND deleted_at IS NULL AND id IN (<UUID listesi>)`. **Kategori ADI ile eşleme, `ILIKE`/`lower()` YASAK** (Türkçe İ/I `lower()` tuzağı + prod adları Türkçe-büyük harfli). Önce `SELECT id, name FROM categories WHERE tenant_id=$1 AND deleted_at IS NULL ORDER BY sort_order;` ekrana basılır, UUID'ler oradan alınır. Her UPDATE `RETURNING id, name, print_station` döner ve **satır sayısı beklenenle karşılaştırılır** (6a → 1, 6b → 2 + içecek 1). Doğrulama: `SELECT COALESCE(print_station,'kitchen') s, count(*) FROM categories WHERE tenant_id=$1 AND deleted_at IS NULL GROUP BY 1`. **Adım 1-5 tümü davranış-nötr** → istenildiği an durulup geri alınabilir.

**K10 — Geri alma: TEK SQL DEĞİL, SIRALI ÜÇ SQL.** `print_station=NULL` yalnız GELECEK enqueue'ları etkiler; kuyrukta duran `kind='grill'` job'lar **YETİM kalır** — claim SQL'inde kind filtresi status-OR bloğunun **DIŞINDA** olduğundan `queued`/`retry`/`printing`-reclaim **üç dalı da** filtreler; kitchen agent onları asla claim edemez, terminal olmadıkları için `purgePrintJobs` de silmez → kağıt hiç çıkmaz. Runbook'a **aynen** şu sıra girer (`<T>` = DİLAN PİDE tenant UUID):

```sql
-- (1) Uçuştaki grill işlerini kitchen hattına döndür (ÖNCE bu)
UPDATE print_jobs SET payload = jsonb_set(payload,'{kind}','"kitchen"'::jsonb),
       status = 'queued', retry_at = NULL
 WHERE tenant_id = '<T>' AND payload->>'kind' = 'grill'
   AND status IN ('queued','retry','printing') RETURNING id;
-- (2) Yönlendirmeyi kapat
UPDATE categories SET print_station = NULL WHERE tenant_id = '<T>';
-- (3) Doğrula → 0 satır dönmeli
SELECT status, count(*) FROM print_jobs
 WHERE tenant_id = '<T>' AND payload->>'kind' = 'grill'
   AND status NOT IN ('success','failed','cancelled') GROUP BY 1;
```
**Bilinçli takas:** `status='printing'` satırları da `queued`'a çekilir; agent o işi hâlâ tutuyorsa **çift basım** olabilir — kabul edilir (**fiş çift > fiş yok**). **Grill agent'ı kuyruk boşalmadan DURDURMA.** K13 uygulandıysa dördüncü satır: `UPDATE categories SET kitchen_print = true WHERE tenant_id='<T>' AND id='<içecek-uuid>';`. **Exe ayağı:** copy-over yapıldıysa geri dönüş `.bak` binary + servis restart.

**K11 — Fiziksel smoke planı (23 Temmuz akşamı karar kapısı; gate-fallback ONAYLANDI = bölünmeyi kapat, cutover devam).** Kapı yeşil değilse atama SQL'i **çalıştırılmaz**, tüm `print_station` NULL kalır → sistem bugünkü kanıtlı tek-mutfak davranışıyla cutover'a girer. **Bölünme cutover blokeri DEĞİLDİR.** Not (ürün sahibi): ızgara istasyonunda **KDS ekranı YOK, yalnız kâğıt** → bölünme yetişmezse ızgaracının emniyet ağı olmaz; bu, bölünmenin operasyonel değerini yükseltir ama cutover kararını değiştirmez. **Zamanlama: KAPANIŞ SONRASI** (mutfak personeli test fişini gerçek sipariş sanıp ürün hazırlar). Sıra: **(a) ÖNCE** 3 `print_jobs` test satırı (`kind` = kitchen/grill/bill) — payload elle üretilebilir, agent içerik-agnostiktir:
```sql
INSERT INTO print_jobs (id, tenant_id, status, payload) VALUES (gen_random_uuid(), '<T>', 'queued',
  jsonb_build_object('kind','grill','bytesBase64',
    encode(convert_to(E'IZGARA TEST\n\n\n\n','LATIN1'),'base64'),'meta','{}'::jsonb));
```
**(b) SONRA** (K9 adım 6a'dan sonra) gerçek karışık test siparişi (pide=kitchen + köfte=grill → 2 mutfak fişi + 1 adisyon); kalem notuna **"TEST — HAZIRLAMA YOK"** + mutfağa sözlü bildirim; test siparişleri `docs/ops/cutover-test-temizligi.md` ile silinir. (a) ve (b) alternatif değil, **sıralıdır** ((b) atama olmadan grill fişi üretemez). **Kabul kriteri:** her fiziksel yazıcı KENDİ fişini basar, **çapraz-kontaminasyon YOK**, Türkçe (İ/ş/ı/ğ/ç/ö/ü)+₺ temiz, her job `success`/`attempts=0`, **her fişin üstünde doğru istasyon adı + parça sayısı** (K16), **iptal fişi doğru istasyondan** (K14), **içecek mutfak fişinde/KDS'te YOK, adisyonda VAR** (K13). Kasa+mutfak fişleri de smoke edilir (copy-over 3 servisi birden değiştirdi — K7a). **Süre: ~2 saat.**

**K12 — Kapsam kilidi** → aşağıdaki "Kapsam kilidi" bölümüne bakınız.

**K13 — İÇECEKLER: `kitchen_print=false` (işin ÜÇÜNCÜ parçası — denetimde tamamen eksikti).** Ürün sahibi kararı: İÇECEKLER (16 ürün) **hiçbir mutfak yazıcısına** gitmez ve **KDS'ten de düşer**. Bu `print_station`'dan **bağımsız** bir veri değişikliğidir, kendi adımı/geri-alması vardır:
`UPDATE categories SET kitchen_print = false WHERE tenant_id='<T>' AND id='<içecek-uuid>' RETURNING name, kitchen_print;`
**Etkisi (bilinçli):** `orders.ts` sent-transition ve `kds.ts` **iki hot-path'i de** kapsar — içecek kalemleri artık `sent` olmaz, `status='new'` kalır; buna bağlı olarak void-yetki dalı değişir → içeceği **her personel iptal edebilir** (mutfağa hiç gönderilmediği için semantik olarak doğru). Adisyon/`bill` fişinde ve hesapta **AYNEN kalır**. K2/K3'ün "`kitchen_print` DEĞİŞMEZ" ifadesi şöyle okunur: **şema ve otorite değişmez; veri bu tek kategoride bilinçli değişir.**

**K14 — İptal fişi de istasyona göre yönlendirilir (denetimde eksikti).** `enqueue-cancel-job.ts` `kind:'kitchen'` **sabitti** ve dosya yorumu "routing DEĞİŞMEZ" diyordu — o gerekçe **Amd6-A2 payload uyumluluğuna** dairdi, istasyon bölünmesi kararına değil → bu bağlamda **bayat**. Aksi halde ızgara kaleminin İPTAL fişi FIRIN'dan çıkar; ızgaracı iptali görmez, ürünü pişirmeye devam eder. **Karar:** gruplama mantığı **tek paylaşılan yardımcıya** çıkarılır (`resolveItemStations(db, tenantId, itemIds) → Map<station, itemId[]>`, K4a predikatı + K5 alt-küme fallback'i içinde) ve **hem `enqueue-kitchen-job` hem `enqueue-cancel-job`** onu kullanır. K4b (Layout B bölünmez) iptal yolunda **geçerli değildir** — iptal fişi tutar/PII basmaz. **Bu karar, ADR-027 Amd2'nin "iptal fişi kasa kopyası" talebini gereksiz kıldı** (ürün sahibi 2026-07-20: "kasadan iptal fişi çıkmasına gerek yok, yalnızca ilgili mutfak yazıcısından" → ADR-027 Amd2 K10/K11 DÜŞTÜ).

**K15 — 3. yazıcının raster'ı basabildiği CUTOVER'DAN ÖNCE kanıtlanır (23 Tem'e bırakılmaz).** Amd9 raster PoC'si **yalnız iki cihazda** yapıldı (JP80H mutfak + POS-80 kasa) ve render donanım varsayımlarını sabit kodluyor (576 px = 72 byte/satır, `BAND=128`, `GS v 0`, `buzzer()`, `CUT_FULL`); **raster DIŞINDA render yolu kod tabanında YOK** → "metin moduna düş" seçeneği yoktur. **Karar:** (1) IZGARA'nın modeli + kağıt genişliği + RAW passthrough'u kayda geçirilir; (2) kod işi bitmeden IZGARA'ya **tek ham raster test job'u** basılır; (3) 58 mm ya da `GS v 0` desteksiz çıkarsa split 23 Tem'i BEKLEMEZ, K11 fallback **erken** tetiklenir. → **KAPANDI 2026-07-20**, DoD'ye bakınız.

**K16 — ⛔ REVERTED (2026-07-21) by ADR-032 Amendment 3 K7 — Fiş üstünde istasyon etiketi + parça göstergesi (saf-render, migration yok).** ~~Amd5 K3 "MUTFAK" etiketini bilinçli kaldırmıştı; gerekçesi "fiş fiziksel olarak mutfak yazıcısındadır, kimliği aşikâr"dı. Bu gerekçe **iki mutfak yazıcısı + KISMİ fiş** dünyasında geçersizleşir (fırıncı eksik fişi fark edemez; iki fiş yan yana gelirse "çift sipariş" sanılır). **Karar:** çok-gruplu enqueue'da her fişin üst satırına **istasyon adı** (`FIRIN`/`IZGARA`; sabit TR eşlemesinden, slug'dan değil) ve **parça göstergesi** (`Fiş 1/2`) basılır. **Tek grup varsa hiçbiri basılmaz → bugünkü fişle BİREBİR aynı** (bayt-eşitliği regresyon testi).~~

> **TÜMDEN KALDIRILDI — Amd3 K7 (2026-07-21, PR #416).** Uygulandı, kâğıda basıldı, **ürün sahibi kâğıdı görünce kaldırttı.** Gerekçenin dayanağı ("iki fiş yan yana gelirse çift sipariş sanılır") **bu dükkânda geçersiz:** istasyonlar ayrı, yazıcılar ayrı, her aşçı yalnız kendi fişini görüyor — etiket bilgi taşımıyor, yalnız yer kaplıyordu. **Artık HİÇBİR fişte istasyon etiketi ve parça göstergesi basılmıyor** (`stationLabelTr` + `STATION_LABELS_TR` orphan zinciriyle birlikte net −110 satır). **Kalan tek gösterge fiziksel yazıcının kendisidir** — mutfak yerleşimi değişirse (iki istasyon aynı kâğıdı paylaşırsa) bu karar yeniden değerlendirilmelidir (Amd3 R5).

### Değerlendirilen alternatifler (reddedilenler)

- **`kind`'ı slug-string'e çevir (`z.string` + pattern):** RED — boot-fail-fast, claim-400 ve TS-exhaustiveness **koruma-katmanlarını kaybeder**; bunlar tam da deploy-sıra/typo trap'ini yakalayanlar. İleriye-açıklık kazancı marjinal (fiziksel yazıcı ekleme zaten fiziksel + agent-install + exe-build olayı).
- **Ayrı `station` kavramı (kind'dan bağımsız yeni payload boyutu + claim alanı + agent config alanı):** RED — mevcut makine ZATEN bu işi yapıyor; ikinci paralel boyut v3'ün `type`+`roles` ölü-ikiliğidir.
- **`category_printers` join tablosu (v3 modeli):** RED (v5.0) — iki hot-path (orders/kds) yeniden-yazımı + `kitchen_print` ile ikili-otorite (v3 hatası). Tek nullable kolon sıfır-esneklik-kaybıyla yeter; v5.1 çok-hat gelince join doğru araç.
- **`kitchen_print`'i DROP edip `print_station`'a taşımak:** RED — canlı KDS+sent hot-path'te breaking; hatalı backfill "sipariş mutfağa hiç gitmiyor" **sessiz üretim arızası**.
- **Enqueue'da agent-liveness sorgusu + dinamik reroute:** RED (v5.0) — enqueue hot-path'ine liveness + reroute; safe-default (K5) + deploy-sırası (K9) trap'i zaten çözüyor. Monitoring → Amd2.
- **İstasyona göre KDS bölme:** RED (kapsam) — şikayet KAĞIT; KDS-split yeni UX sorunu (iki ekran/filtre) + hot-path değişimi.
- **Timeout-sonrası kitchen'a otomatik-düşme (cron):** RED — scheduled-job (kırmızı bayrak) + karmaşık; geri-alma zaten SQL (K10).
- **Cutover'a hiç yetiştirmeyip tümüyle Amd2'ye ertelemek:** Değerlendirildi — ürün sahibi split'i istedi + K11 graceful-degradation resmî geri-çekilme yolu; şimdi altyapı, admin UI sonra.

### Sonuçlar

- (+) Fırın/ızgara **AYRI kağıt fişi** → ürün-sahibi şikayeti kapanır; mevcut kanıtlı raster (Amd9) + spooler/TCP transport **aynen** kullanılır.
- (+) Agent **render-agnostik** → grill job mevcut transport'la aynen basılır; enum genişlemesi **additive superset** olduğu için paylaşılan exe upgrade'i mevcut iki servis için de davranışsal olarak güvenli.
- (+) **Deploy-siz veri-seviyesi geri-alma** (K10, 3 SQL) → cutover-gecesi riski düşük; şema/kod nötr kalır.
- (+) **Tip-güvenli** (K5): mutfak kalemi asla kaybolmaz/asla `bill`'e düşmez; v3'ün yanlış-yazıcı hatası yapısal olarak imkânsız.
- (+) **KDS + orders sent-hook + enqueue-bill + `kds.ts` DOKUNULMAZ** → blast-radius: 1 additive migration + enqueue + enum-değeri + 1 exe build.
- (+) **Migration additive-only**; şema geri-alması yoktur (forward-only), geri-alma veri seviyesindedir.
- (+) **Deploy sırası (K9) trap'i yapısal çözer** — atama EN SON + safe-default.
- (−) **Exe teması sanıldığından BÜYÜK:** tek paylaşılan `print-agent.exe` → yeni binary **üç servisi birden** etkiler; smoke 3 yazıcıyı kapsamak zorunda. `install-second-agent.ps1` de değişir. Riski copy-over pattern (SHA guard + `.bak`) ve MSI-YASAK kuralı sınırlar (K7).
- (−) `enqueue-kitchen` **çoklu-job'a genişler** → test/gözden-geçirme yükü (caller'lar değişmez).
- (−) Deploy **6-adımlı + atama EN SON** → disiplin ister (SQL-runbook şart).
- (−) Admin UI yok → istasyon-ataması **SQL** (self-service değil) — kabul (cutover-sonrası Amd2).
- (−) `kitchen` kind'ı artık "fırın/base" anlamı taşır → hafif anlam-borcu; `display_name` (Amd2) insan-etiketi verene dek bu Amendment ayrımı netler.

### Riskler (çözülmemiş — kabul edildi)

| # | Risk | Kalan kontrol / azaltım |
|---|---|---|
| R1 | **Baskı arızasının hiçbir görünürlüğü yok** — `failed→retry→attempts=3→cancelled` geçişinde emit/audit/UI yok; 30 gün sonra `ttl-cleanup` terminal satırları siler (adli iz de gider). Ayrıca spooler-RAW'da kağıt-bitti/çevrimdışı Windows işi **kabul eder** → prod'daki `0 failed` "yol sağlam" demek DEĞİL. Split bu kör noktayı **ikiye katlar**. | K11 smoke + runbook'a **saatlik bayat-kuyruk SQL'i** (`status IN ('queued','retry','printing') AND created_at < now()-interval '5 min'`) + sahibi-gözlemi. Gerçek monitoring/emit → **Amd2**. |
| R2 | **Mutfak fişi için elle yeniden-bastırma yolu YOK** — repo'da yalnız `bill` reprint var; `add-items` dalı yalnız `status='new'` arar → enqueue yarım kalırsa kurtarma uygulama içinden imkânsız. | K10 SQL'leriyle uçuştaki job'ları hatta döndürme + KDS'in **ikinci kanal** olarak durması. Reprint endpoint → Amd2/v5.1. |
| R3 | **Cutover sonrası açılan YENİ kategori sessizce fırına düşer** — kategori-oluşturma UI'ı canlı (#395) ama `print_station` **ve** `kitchen_print` ikisi de SQL-only. | Runbook maddesi + haftalık kontrol `SELECT name FROM categories WHERE tenant_id='<T>' AND kitchen_print AND print_station IS NULL`. Admin UI → Amd2. |
| R4 | **Enqueue çoklu-job'ı atomik DEĞİL** (bugünkü tek-insert de değil — ADR-004'te kayıtlı borç): gruplar arası bir hata "bir istasyon bastı, diğeri hiç" bırakabilir. | Delta küçük ("sıfır fiş" yerine "bir fiş") + KDS ikinci kanal; **transaction'a alınmaz** (kayıp tipini değiştirir, kapsamı büyütür). Kurtarma: K10 SQL'leri. |
| R5 | **Izgara agent servisi ölürse grill job'ları sessiz kuyrukta** (kitchen agent kind-filtresi yüzünden reclaim de edemez). | K10(1) SQL'i ile hatta döndürme + bayat-kuyruk kontrolü; yetim-kuyruk göstergesi → Amd2. |
| R6 | Mevcut kitchen agent filtresizse **ızgara fişi fırından çıkar** — koddan görünmeyen tek risk. | K6 üçlü kabul kriteri ([USER] doğrulama). |

### Kapsam kilidi — v5.0'da NE YOK (K12, açık liste)

(1) **Admin yönetim ekranı** (yazıcı ekle/sil/durum/atama UI) → **Amd2 adayı** (`.claude/plans/adr-032-amd1-yazici-yonetimi.md`), cutover-sonrası; (2) yazıcı keşfi/tarama; (3) **ürün-seviyesi** istasyon override (yalnız kategori-seviyesi); (4) kategori→**çoklu** istasyon; (5) **istasyona göre KDS** filtreleme (KDS birleşik kalır, K3); (6) yetim-kuyruk monitoring UI → Amd2; (7) otomatik-reroute/timeout **cron** (kırmızı bayrak); (8) `display_name`/`declared_kinds` kolonları → Amd2 migration; (9) **4.+ istasyon** (enum + deploy); (10) DB CHECK constraint (enqueue-fallback yeterli, K5); (11) kategori-atama **endpoint/PATCH** (v5.0'da SQL, menü-bootstrap emsali).

### Definition of Done

- [x] **[USER, ÖNCE — K15] KAPANDI (2026-07-20) — şart edilenden FAZLASI yapıldı.**
  - **Kayda geçen donanım bilgisi:** `IZGARA2025` · sürücü `POS80ENG` (FIRIN2025 ile **aynı**) · port **192.168.1.87** (Standard TCP/IP, 9100) · kağıt **80 mm** (genişlik testiyle kanıtlandı) · transport **doğrudan TCP** (spooler DEĞİL — mevcut mutfak agent'ı da FIRIN'e `{"type":"tcp","host":"192.168.1.120"}` ile basıyor).
  - **Aşama 1 — ham desen testi** (`apps/print-agent/installer/test-raster-tcp.ps1`): TCP 9100 kabul edildi (Adisyo yazıcıyı kullanırken → eşzamanlı erişim de doğrulandı) · `GS v 0` işlendi · kenardan kenara siyah çizgi + simetrik ~4 mm boşluk = **576 px / 80 mm doğrulandı** · dikey şeritler düzgün = **bit sırası doğru**.
  - **Aşama 2 — GERÇEK render'lı fiş** (`apps/api/scripts/ops/render-station-test-receipt.ts`): projenin kendi `renderKitchenReceipt` çıktısı (35–36 KB raster) IZGARA'ya basıldı. Ürün sahibi onayı: Türkçe glyph'ler temiz · yumuşak font · porsiyon ve köşeli-parantez özellikler okunur · taşma yok. **FIRIN'dan çıkan aynı fişle yan yana: birebir aynı.**
  - **Kesici:** IZGARA'da **otomatik kesici YOK** (Adisyo da kesmiyor). `CUT_FULL` yutuluyor; kuyruk beslemesi 3→8 satıra çıkarıldı (`KITCHEN_TAIL_FEED_LINES`, kağıtta ampirik).
  - **Sonuç:** K11 erken-fallback tetiklenmedi; **split cutover'a alınabilir**.
- [x] `packages/shared-types/src/print-agent.ts`: `PrintJobKindSchema` enum'una `grill`; **`KITCHEN_STATION_KINDS = ['kitchen','grill'] as const` + `isKitchenStation()`** export edildi (K5); JSDoc güncellendi.
- [x] `packages/db/migrations/048_categories_print_station.sql`: `ALTER TABLE categories ADD COLUMN print_station TEXT` (nullable; DEFAULT/NOT NULL/index/CHECK **yok**; forward-only başlığı + `DROP COLUMN` yasak notu + `COMMENT ON COLUMN`). db-migration-guard + codegen doğrulaması yapıldı.
- [x] Paylaşılan yardımcı `apps/api/src/print/resolve-item-stations.ts`: `LEFT JOIN products` + `LEFT JOIN categories`, **`deleted_at` filtresi YOK** (K4a); dönen değer `isKitchenStation()` ile parse edilir, aksi (NULL/satır-yok/bilinmeyen/**`bill`**) → `kitchen` (K5). `stationLabelTr` TR eşlemesi burada.
- [x] `enqueue-kitchen-job.ts`: istasyona göre gruplama; grup başına `renderKitchenReceipt` + ayrı `print_jobs` insert (`kind`=station, meta grup-bazlı + `groupIndex`/`groupCount`). **Bölme yalnız `order_type==='dine_in'`** (K4b). Tek grup → bugünkü davranış. Caller'lar DEĞİŞMEDİ.
- [x] `enqueue-cancel-job.ts` (**K14**): aynı yardımcıyla gruplandı; iptal kalemleri istasyona göre ayrı fişe gidiyor.
- [x] `kitchen-receipt.ts` (**K16**): çok-gruplu fişte istasyon adı (`FIRIN`/`IZGARA`) + `Fiş n/N`; tek grupta hiçbiri basılmaz (bayt-eşitliği regresyon testi).
- [x] `kds.ts` + `orders.ts` sent-hook **DOKUNULMADI** (K3).
- [x] Test: enqueue-gruplama (kitchen-only → 1 job; karışık dine_in → 2 job; **paket/takeaway karışık → 1 job** K4b; NULL→kitchen; bilinmeyen→kitchen; **`print_station='bill'`→kitchen** K5; `product_id=NULL` sent kalemi basılır; soft-deleted ürün/kategori kalemi basılır K4a; grup-kalem-toplamı = sent-kalem-sayısı) · iptal fişi istasyon testi (K14) · claim-filtresi 3-değer izolasyonu · enum backward-compat. Mevcut kitchen/bill testleri yeşil.
- [x] `install-second-agent.ps1`: `ValidateSet`'e `grill`; **BOM eklendi** (PS5.1 mojibake → `Unexpected token` kurulum-blokeri, ÇALIŞTIRARAK bulundu); **TCP transport parametreleri** (`-PrinterHost`/`-PrinterPort`); mevcut-config sessiz-geçme uyarısı.
- [x] `any` yok; strict geçer; cerrahi; tam-suite + CI yeşil (PR #405).
- [ ] **[USER] Sunucu deploy** (K9 adım 1-2): migration 048 + server code prod'a. **S100 kapanışında YAPILMADI — prod `b335212`, kod main `3e706e9`.**
- [ ] **[USER] Print-agent exe REBUILD + copy-over teslimi** (K7b: servisleri durdur → `print-agent.exe` + `spooler-raw.exe` kopyala, SHA256+boyut guard, `.bak` yedek → başlat). **MSI upgrade YAPILMAZ** (nssm env silinir). Sonrasında **her üç servisin** boot log'u + `register OK`. Teslim **gist + `irm -OutFile`**.
- [ ] **[USER] K6:** mevcut kitchen agent `jobKinds:['kitchen']` — kabul kriteri LOG (`jobKinds=kitchen`) + `PRINT_AGENT_JOB_KINDS` env'inin (nssm + Machine) **boş** olduğu teyidi. kasa `['bill']` aynı şekilde.
- [ ] **[USER] 3. agent kurulumu** K7'deki TAM komutla (`-ConfigPath print-agent-grill.json` + `-PrinterHost 192.168.1.87` + `-ApiUrl https://restoranpos.org/api` + `-DeviceFingerprint <COMPUTERNAME>-grill`); **MEVCUT `PRINT_AGENT_API_KEY`**. Adım-4 kabul kriteri: log'da `jobKinds=grill` + `register OK`, stderr'de `HTTP 400` yok, `agents` 3 canlı satır.
- [ ] **[USER] Fiziksel smoke (23 Tem gate, K11 — KAPANIŞ SONRASI, ~2 saat):** 3 yazıcı KENDİ fişini basar, çapraz-kontaminasyon yok, Türkçe+₺ temiz, `success`/`attempts=0`, istasyon etiketi + parça sayısı (K16), iptal fişi doğru istasyondan (K14), içecek kuralı (K13). Test siparişleri `docs/ops/cutover-test-temizligi.md` ile silinir. Sonuç → cutover go/no-go.
- [ ] **[USER+SQL] Kategori ataması** (K9 adım 6a/6b): FIRIN = PİDE/LAHMACUN/ÇORBALAR/SALATALAR/TATLI (NULL kalır) · IZGARA `grill` = KARIŞIK IZGARA/IZGARA ÇEŞİTLERİ/DÜRÜMLER · İÇECEKLER `kitchen_print=false` (K13). `RETURNING` + satır sayımı + `GROUP BY` doğrulaması (`kitchen 5 · grill 3`).
- [ ] **Runbook yazımı (KOD-DIŞI BORÇ — S100'de YAZILMADI):** `docs/ops/` altında deploy sırası (K9, 6 adım, atama-SQL id-listesiyle, `lower()` yasak notu) + **geri-alma K10'un ÜÇ SQL'i aynen** + `DROP COLUMN` yasak notu + bayat-kuyruk kontrol SQL'i. `docs/ops/cutover-gunu-runbook.md` §2/§3 (**üç** print-agent servisi + ızgara smoke satırı) · `go-live-kagit-fallback-ve-egitim.md` · `restaurant-pc-install.md` + `installer/README.md` (3. agent) · `docs/domain/glossary.md` + `.claude/memory/turkish-glossary.md` ("istasyon"; FIRIN=`kitchen`, IZGARA=`grill`).
- [ ] ADR-032 ana gövdesindeki kapsam-kilidi paragrafı ("3. hat = v5.1") bu Amendment'a atıfla güncellenir (belge-kod drift önlenir). **S100'de yapılmadı.**

<!-- ADR-032 Amendment 1 ACCEPTED (2026-07-20) — MUTFAK İSTASYON YÖNLENDİRMESİ: fırın/ızgara AYRI kağıt fişi (cutover 24-26-Tem; 23-Tem-akşamı-karar-kapısı-3-yazıcı-smoke). DURUM: KOD SEVK EDİLDİ S100/PR-#405 main-3e706e9 head-048 ama PROD'A İNMEDİ(prod-b335212)+ATAMA-YAPILMADI→sahada-hâlâ-tek-mutfak-hattı. KAPSAM-DARALTMA: admin-yazıcı-yönetim-ekranı BU-AMD'NİN-DIŞINDA→Amd2-adayı(.claude/plans/adr-032-amd1-yazici-yonetimi.md); v5.0-atama=doğrudan-SQL. BAĞLAM: Adisyo-mutfağı-FIRIN+IZGARA-böler; v5-TEK-hat(kind='kitchen')→cutover'da-fırıncı+ızgaracı-aynı-FİŞE-bakar; ürün-sahibi-reddetti. PROD(2026-07-20): agents=win32-kitchen+kasa-bill+bootstrap-ölü; print_jobs bill-20/kitchen-50/0-failed; raster(Amd9)→codepage-ilgisiz. HİPOTEZ-DOĞRULAMA(kod-teyitli): (D1)config.ts:89-jobKinds-boot-fail-fast→sahadaki-exe-eski-enum→['grill']-fail-fast→grill-agent-GÜNCEL-enum-YENİ-build-ŞART; (D2)enqueue-kitchen-job:211-kind-SABİT+categories-join-YOK→gruplama-rewrite(server-side-tek-dosya-caller-değişmez-Amd5-K12); parseKindFilter+claim-ANY→enum-dışı-400; orders:641+kds:145-İKİ-hot-path-kitchen_print; process-job-kind-dallanma-YOK→agent-RENDER-AGNOSTİK(çekirdek-doğru). DOĞRULANMAMIŞ[USER]: win32-config-['kitchen']-mi-filtresiz-mi→K6-BLOKER. KARARLAR: K1-istasyon=kind-değeri;enum+1='grill'(ONAYLI);slug-string-RED(boot-fail-fast/claim-400/exhaustiveness-kaybı);ayrı-station-RED(v3-type+roles-ikiliği);kitchen=FIRIN-yeniden-adlandırılmaz. K2-categories.print_station-TEXT-NULL(NULL=kitchen);kitchen_print-ORTOGONAL-KDS+sent-TEK-OTORİTE;print_station-yalnız-enqueue-okur. K3-KDS-BÖLÜNMEZ(şikayet-KAĞIT;kds.ts-dokunulmaz)→istasyon-KDS-v5.1. K4-enqueue-istasyona-GRUPLA+grup-başına-raster-fiş+ayrı-print_job;tümü-NULL→tek-grup→BİREBİR-AYNI(bayt-eşitliği-testi);enqueue-bill-DEĞİŞMEZ. K4a-JOIN-predikatı-SABİT(LEFT-JOIN+deleted_at-filtresi-YOK;product_id-nullable;invaryant-sent=gruplanan;fallback-satır-yokluğunu-KAPSAMAZ). K4b-Layout-B/paket-BÖLÜNMEZ(sipariş-seviyesi-total_cents+PII-her-fişte-tekrarlanır→kurye/kasiyer-hata-kaynağı;şikayet-salon-mutfağıydı). K4c-meta-grup-bazlı(itemCount+groupIndex/groupCount;payload-ŞEKLİ-aynı). K5-fallback-KITCHEN_STATION_KINDS-ALT-KÜMESİNE(PrintJobKindSchema'ya-DEĞİL:'bill'-GEÇERLİ-üye→typo-kasadan-basardı=v3-hatası);NULL/satır-yok/bilinmeyen/'bill'→kitchen;DB-CHECK-YOK. K6[USER-BLOKER]-kitchen-agent-jobKinds:['kitchen']-OLMALI;KABUL-KRİTERİ-DOSYA-DEĞİL-LOG(env-PRINT_AGENT_JOB_KINDS-config'i-EZER):stdout-jobKinds=kitchen + nssm-AppEnvironmentExtra-YOK + Machine-env-BOŞ. K7-EXE(BLOKER-3-iddia-YANLIŞTI): (a)TEK-PAYLAŞILAN-exe("2-exe-UNTOUCHED"-YANLIŞ)→yeni-binary-ÜÇ-servisi-etkiler→smoke-3-yazıcı; (b)teslim=COPY-OVER(Stop→exe+spooler-raw-kopyala-SHA256+boyut-guard+.bak→Start→boot-log);MSI-UPGRADE-YASAK(0.0.3-no-op+nssm-AppEnvironmentExtra-SİLİNİR→canlı-mutfak-ölür);gist+irm-OutFile(RustDesk-paste-bozar); (c)ps1-DEĞİŞİR:ValidateSet+grill · S100-EK: BOM'suzdu→PS5.1-windows-1254→em-dash-akıllı-tırnak→Unexpected-token→kurulum-İLK-SATIRDA-patlayacaktı(okumakla-DEĞİL-ÇALIŞTIRARAK-bulundu)+TCP-transport-param(-PrinterHost/-PrinterPort;IZGARA-spooler-DEĞİL-TCP)+mevcut-config-sessiz-geçme-uyarısı. TAM-KOMUT:-ServiceName-Grill+-JobKinds-grill+-ConfigPath-grill.json(ZORUNLU:varsayılan=KASA'nın-canlı-config'i-sessizce-devralınır)+-PrinterHost-192.168.1.87+-ApiUrl(ZORUNLU:varsayılan-localhost:4001→ECONNREFUSED-S89)+-DeviceFingerprint+-SetApiKey(MEVCUT-key;yeni-key-üretecek-endpoint-YOK;ayrışma-device_fingerprint). K8-MIGRATION-048(KIRMIZI-canlı-veri):ADD-COLUMN-nullable-DEFAULT/NOTNULL/index/CHECK-YOK-rewrite-YOK-backfill-YOK;FORWARD-ONLY-down-YOK(ADR-003-§9.5c);DROP-COLUMN-RUNBOOK'TA-YASAK(42703→mutfak-basımı-TAMAMEN-durur);orders/products/print_jobs/agents-DOKUNULMAZ;codegen-string|null. K9-DEPLOY-SIRASI(yanlış=mutfak-SESSİZCE-durur):(1)migration (2)server-code (2b)exe-copy-over+3-servis-boot-log (3)kitchen-['kitchen']-teyit (4)grill-agent-kur→KABUL-ÖLÇÜLEBİLİR(register-kind'a-BAKMAZ→200-sıfır-bilgi;shared-types-dist-bayatsa-her-poll-400-sessiz):stdout-jobKinds=grill+register-OK · stderr-HTTP-400-YOK · agents-3-canlı-satır (5)fiziksel-smoke (6)atama-İKİ-FAZ:6a-TEK-kategori(KARIŞIK-IZGARA)+smoke→6b-kalan-2+İÇECEKLER. EŞLEME(ürün-sahibi-onaylı): FIRIN/kitchen-NULL=PİDE·LAHMACUN·ÇORBALAR·SALATALAR·TATLI(5) · IZGARA/grill=KARIŞIK-IZGARA·IZGARA-ÇEŞİTLERİ·DÜRÜMLER(3) · İÇECEKLER=kitchen_print-false. ATAMA-SQL-KALIBI:tenant_id+deleted_at-IS-NULL+id-IN(UUID-listesi);ad-eşleme/ILIKE/lower()-YASAK(Türkçe-İ-tuzağı);RETURNING+satır-sayımı+GROUP-BY-doğrulama. K10-GERİ-ALMA-ÜÇ-SQL(TEK-SQL-DEĞİL):print_station=NULL-yalnız-GELECEĞİ-etkiler→kuyruktaki-grill-YETİM(kind-filtresi-queued/retry/printing-reclaim-ÜÇ-DALI-da-filtreler;purge-de-silmez)→(1)jsonb_set-kind→kitchen+status=queued+retry_at=NULL (2)categories-print_station=NULL (3)doğrula-0-satır;printing→ÇİFT-BASIM-takası-KABUL(fiş-çift>fiş-yok);grill-agent'ı-kuyruk-boşalmadan-DURDURMA;K13-4.satır-kitchen_print=true;exe-ayağı-.bak. K11-SMOKE-GATE(23-Tem-akşam;fallback-ONAYLI=bölünmeyi-kapat-cutover-DEVAM):KAPANIŞ-SONRASI(personel-test-fişini-gerçek-sanır);SIRALI-(a)3-test-job-SQL(agent-içerik-agnostik)→(b)6a-sonrası-gerçek-karışık-sipariş+"TEST-HAZIRLAMA-YOK";KABUL:her-yazıcı-KENDİ-fişi+çapraz-kontaminasyon-YOK+Türkçe/₺+success/attempts=0+istasyon-etiketi/parça(K16)+iptal-doğru-istasyondan(K14)+içecek-kuralı(K13);~2-SAAT;ızgarada-KDS-YOK-yalnız-kâğıt→bölünmenin-operasyonel-değeri-yüksek-ama-cutover-blokeri-DEĞİL. K12-KAPSAM-KİLİDİ-YOK:admin-UI(Amd2)/keşif/ürün-seviyesi-override/çoklu-istasyon/istasyon-KDS/yetim-kuyruk-monitoring(Amd2)/reroute-cron/display_name+declared_kinds(Amd2)/4.+istasyon/DB-CHECK/atama-PATCH-endpoint. K13-İÇECEKLER-kitchen_print=false(işin-1/3'ü-denetimde-EKSİKTİ):iki-hot-path(sent+KDS)+void-yetki-dalı-değişir(içeceği-HER-personel-iptal-eder=semantik-doğru);adisyon/bill-fişinde-AYNEN-kalır;"kitchen_print-DEĞİŞMEZ"=ŞEMA-ve-OTORİTE-değişmez-VERİ-bu-kategoride-bilinçli-değişir. K14-İPTAL-FİŞİ-de-istasyona-yönlenir(denetimde-eksikti;dosya-yorumu-"routing-DEĞİŞMEZ"-gerekçesi-Amd6-A2-payload-uyumuydu→bu-bağlamda-BAYAT);paylaşılan-resolveItemStations(K4a-predikatı+K5-fallback);K4b-iptal-yolunda-GEÇERSİZ(iptal-fişi-tutar/PII-basmaz). ⇒ BU-KARAR-ADR-027-Amd2-K10/K11(iptal-fişi-KASA-KOPYASI)-TALEBİNİ-GEREKSİZ-KILDI→ürün-sahibi-2026-07-20-DÜŞÜRDÜ. K15-IZGARA-raster-ÖN-KOŞUL(raster-DIŞINDA-render-yolu-YOK;576px/GS-v-0/BAND-128-yalnız-JP80H+POS80-kanıtlı)→KAPANDI-2026-07-20-FAZLASIYLA:IZGARA2025/POS80ENG-sürücü(FIRIN-ile-aynı)/192.168.1.87-TCP-9100/80mm/576px-doğrulandı+GERÇEK-renderKitchenReceipt-fişi-basıldı(FIRIN'la-birebir-aynı)+KESİCİ-YOK→tail-feed-3→8-satır. K16-fiş-üstünde-istasyon-adı(FIRIN/IZGARA-sabit-TR)+parça(Fiş-1/2);TEK-grupta-BASILMAZ→bayt-eşitliği-regresyon-testi(Amd5-K3-"kimliği-aşikâr"-gerekçesi-iki-mutfak-yazıcısında-geçersiz). ALTERNATİF-RED:slug-string·ayrı-station·category_printers-join(v5.1)·kitchen_print-DROP-taşı(sessiz-üretim-arızası)·enqueue-liveness-reroute·KDS-bölme·timeout-cron·tümüyle-Amd2'ye-erteleme. ÇÖZÜLMEMİŞ-RİSKLER(kabul):R1-baskı-arızasının-GÖRÜNÜRLÜĞÜ-YOK(cancelled-emit/audit/UI-yok+ttl-30g-adli-iz-gider+spooler-kağıt-bitti-failed-ÜRETMEZ→"0-failed"-KANIT-DEĞİL;split-kör-noktayı-İKİYE-KATLAR;azaltım=saatlik-bayat-kuyruk-SQL+K11)·R2-mutfak-fişi-REPRINT-YOK(yalnız-bill;add-items-status='new'-arar)·R3-yeni-kategori-SESSİZCE-fırına-düşer(print_station+kitchen_print-SQL-only;haftalık-kontrol-SQL)·R4-çoklu-job-ATOMİK-DEĞİL(bilinçli;KDS-ikinci-kanal)·R5-ızgara-agent-ölürse-grill-sessiz-kuyrukta(reclaim-de-edemez)·R6-kitchen-filtresizse-ızgara-fırından(K6). DoD-KAPANAN(S100-#405): enum+KITCHEN_STATION_KINDS · Migration-048 · resolve-item-stations.ts(YENİ) · enqueue-kitchen-gruplama(K4b-dine_in-only) · enqueue-cancel(K14) · kitchen-receipt(K16) · kds/orders-DOKUNULMADI · testler · ps1(ValidateSet+BOM+TCP) · CI-yeşil · K15-donanım-kanıtı. DoD-AÇIK[USER]: sunucu-deploy · exe-rebuild+copy-over · K6-config-teyit · 3.agent-kurulumu · 23-Tem-fiziksel-smoke · kategori-atama-SQL(6a/6b) · RUNBOOK-YAZIMI(K9-sıra+K10-üç-SQL+DROP-yasak+bayat-kuyruk;cutover-runbook-§2/§3+kağıt-fallback+installer-README+glossary) · ADR-032-ana-gövde-kapsam-kilidi-güncellemesi. -->

---

## ADR-032 Amendment 2 — Yazıcı Yönetim Ekranı (kayıt · durum · istasyon ataması)

- **Durum**: **Accepted — YALNIZ Dilim A+B (2026-07-21); Dilim C/D/E ERTELENDİ (cutover sonrası).** Ürün sahibi İlhan 2026-07-20 akşamı bu işi cutover sonrasına ertelemişti, 2026-07-21'de kararı değiştirdi ("şimdi yapalım") ve dilimleme sorusuna **"Görünürlük + atama paneli"** cevabını verdi. **Kod aynı gün sevk edildi ve PROD'A İNDİ** (S101, PR **#411**, main+prod `275250a`, migration head **049**) — sahada çalışıyor: üç yazıcı listede, **kategori ataması ekrandan yapıldı**, gerçek siparişte fiş ikiye bölündü. **6 gate paralel koştu:** db-migration-guard · kapsam · i18n ✅; `security-reviewer` + `hci-reviewer` + `turkish-ux-reviewer` **CHANGES-REQUESTED** → **H-1 / O-1 / O-3 / Y1** düzeltmeleriyle kapandı (hepsi aşağıdaki K maddelerine işlendi). 3 regresyon testi fix'siz-kırmızı kanıtlı; `printers.test.ts` 29 test; api suite **843/843**. **Numaralandırma sorusu kapandı:** "Amendment 2" (ADR-034 numarası RBAC matrisi tarafından kullanılıyor).
- **Tarih**: 2026-07-21
- **İlişki**: ADR-032 (İkincil Yazıcı Yönlendirmesi — `payload.kind` + agent `jobKinds` claim filtresi; Design B) ve **ADR-032 Amendment 1** (Mutfak İstasyon Yönlendirmesi — `categories.print_station`, Migration 048) genişletmesi; ADR-032'nin "**Yönetim UI'si YOK** … v5.1'de kalır" kapsam-kilidini **kısmen** açar (Amd1 K12 madde-1 ve madde-8 bu Amendment'a devredilmişti). Bağlı: **ADR-004 §5** (1 agent = 1 yazıcı) · **ADR-004 Amd2 §6** (agent register/refresh kontratı + `AGENT_REVOKED`) · **ADR-004 Amd4** (spooler-RAW) · **ADR-004 Amd9** (raster render) · **ADR-020 K2** (`categories.kitchen_print` = KDS + `sent` otoritesi) · **ADR-024** (denetim izi) · **ADR-034 B2** (RBAC parite testi) · **ADR-031** (cutover 24-26 Tem; K12 migration gate) · **ADR-003 §9.5c** (forward-only) · **ADR-022** (v5.1 backlog — "Print Agent Manager UI" kalemi daralır). Dersler: [[feedback_local_dev_db_migration_drift]] · [[feedback_transient_ui_live_verification]].
- **Kapsam (dosya)**: `packages/db/migrations/049_agents_display_name_declared_kinds.sql` (yeni, additive) · `packages/shared-types/src/printer.ts` (yeni — `PrinterStatusSchema` · `PrinterDtoSchema` · `PrintersListResponseSchema` · `PrinterUpdateRequestSchema` · `PrinterCategoriesAssignRequestSchema`) · `apps/api/src/routes/printers.ts` (**yeni**, 3 uç) · `apps/api/src/routes/print-jobs.ts` (claim'de tek fire-and-forget `declared_kinds` yazımı) · `apps/api/src/errors.ts` (3 yeni kod) · `apps/api/src/__tests__/printers.test.ts` (yeni, 29 test) · `apps/api/src/__tests__/rbac-parity.test.ts` (muafiyet → gerçek assert) · `apps/web/src/features/admin/PrintersPage.tsx` + `features/admin/printers/{api.ts, components/RenamePrinterDialog.tsx, components/StationAssignmentDialog.tsx}` · `apps/web/src/router.tsx` (`/tanimlamalar/yazicilar`) · `components/layout/Sidebar.tsx` · `i18n/locales/tr.json` (`admin.printers.*`).
- **Neden Amendment (yeni ADR değil):** Amd5/6/7 kriteri — yeni *server↔agent runtime kontratı* getiren → yeni ADR. **Sevk edilen kapsam (A+B) agent kontratına HİÇ dokunmadı:** `register`/`refresh`/`jobs/next`/`jobs/:id/result` imzaları, `payload` şekli, `?kind=` semantiği, claim SELECT/UPDATE ve `PrintJobKindSchema` kümesi aynen kaldı → **exe/MSI davranışı değişmedi** (bu Amendment print-agent binary'sine dokunmaz). Eklenen yüzeyin tamamı kullanıcı-JWT'li admin yüzeyidir. Kontrata dokunan iki karar (K6 ikinci anahtar · K7 register guard'ı = yeni 403 dalı) **Dilim D ile birlikte ertelendi**; o dilim sevk edilirken numaralandırma yeniden değerlendirilir.

---

### Bağlam

**Talep.** Bugüne kadar yazıcı eklemek/çıkarmak yalnız dükkan PC'sinde `install-second-agent.ps1` çalıştırmakla; hangi kategorinin hangi mutfak yazıcısına düştüğü yalnız prod DB'de elle `UPDATE categories SET print_station=…` ile; hangi yazıcının ayakta olduğu **hiçbir yerden** görünmüyordu. Ürün sahibi bu üçünü admin ekranına istedi.

**Ne değişti (2026-07-20 → 2026-07-21).** Bu işin 2026-07-20 tarihli taslağı iki dayanağı çürüdüğü için ertelenmişti: (a) "agent kontratı DONDURULDU, exe DEĞİŞMEZ" ve (b) "tek mutfak yazıcısı var". İkisi de Amd1 ile geçersizleşti (`kind` enum'u `kitchen|bill|grill`, `categories.print_station`, Migration 048 canlı). Ürün sahibi 21 Temmuz'da ekranı cutover öncesine aldı.

**Kod-doğrulanmış başlangıç durumu.** `printers` tablosu YOK; `agents` (Migration 037) yalnız kimlik + canlılık taşıyordu; agent listeleme/CRUD ucu HİÇ yoktu; `printer.settings` yetkisi tanımlıydı ama **ölüydü** (`rbac-parity.test.ts` onu rezerv listesinde muaf tutuyordu); `agents.last_seen_at` zaten her kimlikli istekte yazılıyordu (agent ≤25 sn long-poll → gerçek canlılık sinyali, **eksik olan tek şey okuyan uçtu**); `print_jobs`'ta `printer_id` YOK → iş yazıcıya değil **kind'a** yönlenir; `kitchen_print` hiçbir API ucundan yazılamıyordu.

**Ortogonal iki kavram (bu Amendment'in omurgası).** `categories.kitchen_print` (bool, NOT NULL) = "**mutfağa gider mi**" → KDS görünürlüğü **ve** `sent` geçişi + enqueue tetiği (ADR-020 K2; `orders.ts` + `kds.ts` okur). `categories.print_station` (TEXT, nullable) = "**hangi** mutfak yazıcısı" → NULL = taban istasyon (`kitchen` = FIRIN); yalnız enqueue okur (Amd1). `kitchen_print=false` iken `print_station`'ın hiçbir anlamı yoktur. UI bu ikisini **ayrı ayrı** sunmak zorundadır; birleştirilirse v3'ün "üç paralel atama kavramı" hatası tekrarlanır. **Kritik:** `kitchen_print`'i kapatmak fişi değil, mutfağın o üründen haberdar olmasını komple kapatır (fiş + KDS birlikte).

**v3 dersi.** v3'te 3 ekran + 13 uç + `printers`/`printer_routing` tabloları vardı; ürün sahibinin yargısı "**çok sorunlu ve karmaşık**". v5 bu ekranı taşımaz, **derslerini** taşır: test baskısı kuyruktan geçsin · pasifleştirme sayı vererek bildirsin · sessiz kayıp olmasın · silme öncesi gerçek kullanım özeti. **Tekrarlanmayacak 4 hata:** yanıltıcı silme modali (`canHardDelete` sabit `true`) · tip-güvensiz fallback ("ilk aktif yazıcı" → mutfak fişi kasadan çıkabiliyordu) · üç paralel atama kavramı + `type`+`roles` ikiliği · eksik UNIQUE. **Sektör:** bulut UI'sinden Windows servisi kurulamaz; dürüst çözüm "kurulum komutunu üret + kopyalat". **Adisyo'nun "MUTFAK GRUBU" paneli** ürün sahibinin referansıdır (K3 bu emsali izler).

---

### Kararlar (K1–K14)

**K1 — Kimlik: "yazıcı" = "agent". Ayrı `printers` tablosu AÇILMAZ.** ADR-004 §5 gereği model 1 agent = 1 yazıcı; agent'tan bağımsız bir yazıcı kaydı yok. Ayrı tablo = 1:1 boş-join + senkronize tutulacak ikinci kimlik = v3'ün `type`+`roles` ölü-paralel-kavram hatası. `agents` **iki nullable kolonla** genişletildi:

- `display_name TEXT` — **istasyon etiketi** ("Fırın", "Izgara", "Kasa"). Amd1'in yarattığı adlandırma borcunu kapatır: `kitchen` slug'ı artık "mutfak" değil **"fırın/taban istasyon"** anlamındadır ve slug'ı değiştirmek canlı `print_station` verisini kırar; insan-etiketi bu farkı kullanıcı gözünde kapatır. NULL ise UI `device_fingerprint`'e düşer. **Fiş üstündeki etiket AYRI katmandır — bu kolon fişi DEĞİŞTİRMEZ.**
- `declared_kinds TEXT[]` — K2.

**Fiziksel ayarlar (transport/IP/port/spooler kuyruk adı/codepage) buluta KOPYALANMAZ** — hiçbir uç okumaz/yazmaz; tek kaynak dükkan PC'sindeki config dosyasıdır. Bulutta bir kopyası olsaydı yalan olurdu. UI bunu açıkça yazar (`admin.printers.physicalSettingsNote`). **UI'da "agent" kelimesi geçmez; kullanıcıya "yazıcı" denir.**

*Reddedilen:* ayrı `printers` tablosu (yukarıda) · fiziksel ayarları bulutta düzenletmek (ikinci ölü kavram) · `kind` slug'larını Türkçeleştirmek (canlı `print_station` verisi + config `jobKinds` + enum kırılır; kod-içi İngilizce kuralı da bunu ister).

**K2 — `declared_kinds` = GÖZLENEN, otoriter DEĞİL; claim hot-path'i DEĞİŞMEZ.** Claim ucu (`GET /print/v1/jobs/next`) agent'ın gönderdiği `?kind=` dizisini normalize edip `agents.declared_kinds`'a **fire-and-forget** yazar (`last_seen_at` deseni; hata yutulur). Sunucu bu alanı **claim filtresinde KULLANMAZ** — ADR-032 Design B **bit-bit** korunur. Gerekçe: (a) **dürüstlük** — ekran agent'ın gerçekte ne çektiğini gösterir, temenniyi değil (v3 `roles` panzehiri); (b) **risk ayrıştırma** — aynı hafta hem üç yazıcılı fiziksel kurulumu hem claim semantiğini değiştirmek arıza atfını belirsizleştirirdi; ekran **tanılayıcı** kalsın, müdahil değil; (c) sunucu-otoriter rol (Design A) v5.1'de bu veriyi hazır bulur.

> **H-1 (gate düzeltmesi — sessiz arıza, sevk öncesi yakalandı).** İlk hâlde yazım `kinds !== null` koşuluna bağlıydı → agent `?kind=` göndermeyi bırakırsa **eski dizi satırda sonsuza dek kalıyor**, "filtresiz çekiyor" uyarısı **hiç yanmıyor** ve yetim-kuyruk hesabı bayat veriden kuruluyordu — yani K2'nin panzehiri olduğunu iddia ettiği v3 `roles` yalanının aynısı. **Karar: yazım KOŞULSUZDUR;** agent filtre göndermiyorsa **NULL yazılır**. DTO'daki `filterless` bayrağı `declared_kinds === null && last_seen_at !== null` şeklinde hesaplanır (henüz register olmamış "bekleyen" yazıcı yanlış-pozitif olmasın).

*Reddedilen:* ADR-032 Design A'ya terfi (sunucu-otoriter rol, claim'de lookup) — RED (v5.0), yukarıdaki (b); K2 UI ihtiyacının %100'ünü **davranış değiştirmeden** karşılıyor.

**K3 — Atama YÖNÜ: yazıcı panelinden çok-seçimli kategori listesi (kategori tarafından DEĞİL).** Adisyo "MUTFAK GRUBU" emsali: yazıcıyı aç → hangi kategorileri bastığını işaretle → tek Kaydet ile N kategori yazılır. **Depolama değişmedi:** tek kolon `categories.print_station`; join tablosu YOK, **yeni migration YOK**. Uç: `PUT /printers/:id/categories`, **tek transaction**, tenant-scoped, `deleted_at IS NULL`, eşleme **YALNIZ UUID** (ad/`ILIKE`/`lower()` YASAK — Türkçe İ/I tuzağı). Gövde `categoryIds` = o istasyona basacak kategorilerin **TAM listesi**; sunucu **istasyon-kapsamlı diff** uygular: ADD (listede + bu istasyonda değil → `print_station=stationKind`) · REMOVE (bu istasyonda + listede yok → `NULL` = taban). **Diğer istasyonların kategorilerine DOKUNULMAZ.** Panel yalnız mutfak-kind yazıcılarda görünür; `bill` yazıcısında kategori paneli **hiç yoktur**. Taban istasyon semantiği dürüstçe gösterilir: FIRIN panelinde `print_station IS NULL` kategoriler **işaretli + KİLİTLİ** ve kaydetmeye **hiç gönderilmez** → "işareti kaldırdım ama yine buradan basıyor" çelişkisi doğmaz (kilit gerekçesi kalıcı metin olarak da yazılır — dokunmatikte hover yoktur). Onay özeti **sayı verir** (v3 dersi) + "Kuyrukta bekleyen işler eski yazıcıdan basılacaktır" uyarısı (Amd1 K10). Hatalar: `404 PRINTER_NOT_FOUND` · `404 MENU_CATEGORY_NOT_FOUND` (eksik/cross-tenant — enumeration sızdırmadan) · `409 PRINTER_CATEGORY_NOT_KITCHEN` (`kitchen_print=false` kategoriye atama).

> **O-1 (gate düzeltmesi — yeni `409 PRINTER_STATION_MISMATCH`).** Uç, istasyonun gerçekten **bu yazıcıya** ait olduğunu kontrol etmiyordu: kasa yazıcısının id'siyle `stationKind:'grill'` kabul ediliyor ve audit'e `entity_id=<kasa yazıcısı> + station_kind=grill` yazılıyordu → **yanıltıcı denetim izi**. Artık `printer.declared_kinds` doluysa ve `stationKind` içinde yoksa istek **409** ile reddedilir. **`declared_kinds` NULL ise kapı AÇIK kalır** — K2 gereği bu alan gözlemdir, otorite değil; bekleyen/filtresiz bir yazıcıyı atama yapılamaz hâle getirmek gözlem alanını sessizce otoriteye çevirirdi.

> **O-3 (gate düzeltmesi — REMOVE dalına `kitchen_print=true`).** REMOVE dalı ADD dalıyla simetrik olmalıdır: mutfağa gitmeyen bir kategori panelde zaten seçilemez, dolayısıyla "listede yok" olması **kullanıcı kararı değildir**. Filtresiz REMOVE onun bayat `print_station` değerini sessizce sıfırlar ve bunu audit'e **gerçek bir değişiklikmiş gibi** yazardı.

*Reddedilen:* kategori tarafından radyo-seçim (20 Tem taslağı) — RED, ürün sahibi tersini istedi; toplu işaretleme yoğun-saat dostu · her iki yönü birden sunmak (iki yazma yolu = iki doğruluk kaynağı) · `category_printers` join tablosu (çoklu atama v5.0'da yok; Amd1 tek kolonu üç gün önce canlıya aldı).

**K4 — `kitchen_print` ayrı bir kavramdır, ayrı yerde durur → anahtar Dilim C'ye ertelendi.** Yazıcı paneli **yalnız** "hangi yazıcı" sorusunu yönetir. Sevk edilen ekranda yalnız **salt-okunur** "Mutfağa gitmeyenler (N)" bölümü vardır. Anahtarın kendisi (Menü Tanımları'nda `CategoryListItem` 3-nokta menüsü + `CategoryUpdateRequestSchema`'ya opsiyonel `kitchenPrint` + iki sonucu birden yazan onay modali) **Dilim C**'dir ve sevk EDİLMEDİ — `menu.ts` PATCH hâlâ yalnız `name`+`sortOrder` kabul eder. İÇECEKLER `kitchen_print=false` ayarı S101'de **SQL ile** (UUID eşlemesiyle) girildi.

> **Y1 (gate düzeltmesi — dürüstlük ihlali).** Taslak, salt-okunur bölüme "**Menü Tanımları'ndan değiştirilir**" yönlendirmesi koyuyordu. Dilim C sevk edilmediği için o ekranda böyle bir kontrol **yoktur** → ekran var olmayan bir yeteneğe yönlendiriyordu; bu tam olarak v3'ün yalan-modal hatasının yeni kılığıdır. **Yönlendirme KALDIRILDI**, yerine *neden* atanamadığını söyleyen ipucu kondu: "Bu kategoriler mutfak yazıcısına da mutfak ekranına da gitmez, bu yüzden yazıcıya atanamaz."

*Reddedilen:* `kitchen_print`'i yazıcı panelinde üçüncü bir durum olarak sunmak ("FIRIN | IZGARA | Mutfağa gitmez") — RED: kullanıcıya tek seçim gibi görünür ama iki farklı kolona, iki farklı yıkıcılık seviyesinde yazar; "yazıcı değiştiriyorum" niyetiyle KDS kapatılabilir (sessiz üretim arızası) · kategorileri hiç göstermemek — RED, "kayboldu" hissi (salt-okunur bölüm çözer).

**K5 — "Yazıcı ekleme" = dürüst 2 aşamalı akış (bulut + PC) → Dilim D, ERTELENDİ.** Bulut restoran PC'sine Windows servisi kuramaz; UI bunu iddia etmez. Akış: form (görünen ad · iş türü · cihaz kimliği · bağlantı) → sunucu **bekleyen** `agents` satırı + tek-seferlik ham anahtar (yalnız bcrypt hash saklanır, ekranda BİR KEZ gösterilir) → **hazır PowerShell komutu** + kopyala. **Komut üretim kuralları bağlayıcıdır (kod-doğrulanmış):** `-ServiceName`, `-ConfigPath`, `-DeviceFingerprint`, `-ApiUrl`, `-JobKinds` **her zaman açıkça** yazılır (script varsayılanları **canlı kasa agent'ını** hedefler: `print-agent-bill.json`, `…Bill` → varsayılana bırakılan komut çalışan kasa config'ini ezer) · transport'a göre `-PrinterHost/-PrinterPort` **XOR** `-PrinterName` · `-SetApiKey` her zaman (anahtar komut satırına/geçmişe düşmez) · **çıktı saf ASCII** (RustDesk/PS 5.1 paste yolu Türkçe karakterde mojibake üretti). v5.0'da yazıcı ekleme = Amd1 K7'deki tam `install-second-agent.ps1` komutu.

*Reddedilen:* UI'dan gerçek uzaktan kurulum vaadi — RED, bulut PC'ye erişemez · komutu kısaltmak için varsayılanlara güvenmek — RED, canlı kasa config'ini ezer · anahtarı komut metnine gömmek — RED, ekran görüntüsü/pano sızıntısı.

**K6 — Anahtar modeli: her yeni yazıcı KENDİ anahtarını alır → Dilim D, ERTELENDİ.** Bugün dükkandaki üç agent tek `PRINT_AGENT_API_KEY`'i paylaşıyor (ayrışma `device_fingerprint` ile) ve register yeni satıra hash'i eşleşen satırdan kopyalıyor. Ekrandan eklenen yazıcı kendi anahtarını alacaktır: tek-yazıcı iptali ancak yazıcı başına anahtar varsa anlamlıdır (K7); paylaşılan anahtarın rotasyonu üç servisi birden durdurur; geçiş **kademelidir** (mevcut üç agent'a dokunulmaz). **Maliyet kayda geçer:** register'daki aday döngüsü her farklı hash için bir `bcrypt.compare` (cost 12, ~250 ms) çalıştırır. *Reddedilen:* mevcut üç agent'ı ekran üzerinden ayrı anahtarlara geçirmek — RED (v5.0), cutover haftasında çalışan kimlikleri döndürmek gereksiz risk.

**K7 — Revoke'un sızıntısı ve register guard'ı → Dilim D, ERTELENDİ; bağlayıcı eşleşme KORUNUR.** **Kod-doğrulanmış bulgu kayda geçer:** register akışında aday satır aramaları `revoked_at IS NULL` filtreli → devre dışı bırakılmış bir agent yeniden register olduğunda `else` dalı çalışır ve **aynı `device_fingerprint` ile YENİ satır INSERT edilir**; agent bunu kendiliğinden tetikler (refresh hatası → re-register; boot'ta register) → **devre dışı bıraktığınız yazıcı servis yeniden başlayınca dirilir ve basmaya devam eder.** Mevcut `AGENT_REVOKED` (401) yalnız JWT ve refresh yollarını kapatır, **register yolunu KAPATMAZ**. Karar: register'a "aktif satır yok + aynı (tenant, fingerprint) iptal edilmiş satır var → **403 `AGENT_REVOKED`**" guard'ı eklenecek; aktif satır bulunduğunda davranış **bit-bit aynı** kalır. **Guard olmadan revoke UI'si sevk EDİLMEZ (ya ikisi ya hiçbiri).** Bu yüzden sevk edilen ekranda "Devre Dışı Bırak" butonu **hiç yoktur** → bugün kullanıcıya yalan söylenmiyor. *Reddedilen:* yalnız dürüst metinle geçiştirmek — RED, güvenlik kararı kullanıcı disiplinine bırakılmaz · agent'ın API anahtarını iptalde silmek — RED, paylaşılan anahtarda diğer iki servisi öldürür.

**K8 — "Silme" = devre dışı bırakma (revoke) + gerçek engel + PC talimatı → Dilim D, ERTELENDİ.** Hard delete YOK (denetim izi + geçmiş işler). Modal v3'ün yalanını tekrarlamaz: gerçek kullanım özeti (atanmış kategori sayısı · bekleyen/başarısız iş · son görülme) + **gerçekten uygulanan blokerler** (bir kind'ı üstlenen son çevrimiçi yazıcı kapatılamaz · devralacak yazıcı yokken bekleyen iş varsa engel · **istasyona atanmış kategori varken o istasyonun son yazıcısı kapatılamaz** — Amd1 R5'teki "grill işi `kitchen` agent'ınca reclaim bile edilemez" yetim-iş sorunu tekrarlanmasın) + zorunlu `revoke_reason` + **Restore** + PC'de `-Uninstall` talimatı.

**K9 — Test baskısı kuyruktan geçer → Dilim E, ERTELENDİ.** `POST /printers/:id/test-print` doğrudan yazıcıya yazmayacak; **normal `print_jobs` kuyruğuna** satır atacak (`payload.kind` = yazıcının beyan ettiği kind) ve içerik **ADR-004 Amd9 raster** boru hattıyla üretilecek → tek tıkla **kuyruk→claim→transport→raster→kağıt** zinciri sınanır (v3 dersi 1). `test-receipt.ts` **yazılmadı**. Yerine S101'de ops aracı `apps/api/scripts/ops/smoke-station-routing.ts` doğdu (işleri kuyruğa yazar; sınırı başlığında yazılı: **`success` yetmez** — yanlış yazıcıdan çıkan iş de `success` raporlar, kağıt gözle doğrulanır). **Dürüstlük notu:** `print_jobs`'ta `printer_id` yoktur, iş **kind'a** yönlenir; bugün üç yazıcı üç farklı kind beyan ettiği için test **belirlenimlidir** — aynı kind'ı iki yazıcı beyan ederse hedef garanti edilemez (E dilimiyle birlikte dipnot + uyarı çipi gelir).

**K10 — Durum/monitoring eşikleri ve yetim kuyruk (SEVK EDİLDİ).** `GET /printers` → `{ printers, orphanKinds }`. Her yazıcı için: görünen ad · cihaz kimliği · `declaredKinds` · `lastSeenAt` · `revokedAt` · hesaplanan durum · beyan ettiği kind'lardaki kuyruk derinliği (`queued` = queued+retry, `failed`) · atanmış kategori sayısı · `filterless`. Agent ≤25 sn long-poll yaptığından eşikler:

- **Çevrimiçi** `last_seen_at` < 60 sn · **Gecikmeli** 60 sn – 5 dk · **Çevrimdışı** > 5 dk · **Devre dışı** `revoked_at IS NOT NULL` · **Bekliyor** (`last_seen_at` NULL, hiç register olmamış).
- **Yetim kuyruk** = işi (queued/retry/failed) olan ama hiçbir **çevrimiçi** yazıcının beyan etmediği kind'lar. Çevrimiçi **filtresiz** bir yazıcı varsa liste boş döner (o yazıcı tüm kind'ları çeker); `kind`'sız legacy iş orphan'a atfedilmez.
- Ekrandaki "sorunlu" sinyalleri: yetim-kuyruk bandı · "filtresiz çekiyor" çipi · "N başarısız iş" çipi · durum rozeti.

**Yetim kuyruk göstergesi bu ekranın en yüksek operasyonel değeridir** ve Amd1 ile değeri arttı: artık üç hat var ve `grill` işini `kitchen` agent'ı kind filtresi yüzünden reclaim **bile edemez** → "ızgara basmıyor" sessiz arızası (Amd1 R5) ancak burada görünür. Tazeleme: **react-query 10 sn polling** (`staleTime: 0`), yalnız ekran açıkken; yeni Socket.IO olayı **YOK** (kapsam kilidi — test edilmeyen realtime kontratı sessizce ölür). Planın "sorunlu" listesindeki **dirilmiş-fingerprint** ve **aynı-kind-çakışması** çipleri sevk EDİLMEDİ; ikisi de ancak Dilim D/E ile anlam kazanır.

**K11 — Yetki + denetim izi: ölü `printer.settings` bağlandı.** **`requirePermission` middleware'i bu kod tabanında YOKTUR** (taslağın varsayımı yanlıştı) → mevcut emsal kullanıldı: her uçta **`authenticate(accessSecret)` + `authorize(['admin'])`**; v5.0'da **yalnız `admin`**. Uçlar `/print/v1` ailesinin **DIŞINA**, `/printers` altına mount edildi (o aile agent-JWT'lidir). `rbac-parity.test.ts`: `printer.settings` **rezerv/muaf listesinden ÇIKARILDI** ve `printers` ailesi **üç gerçek assert** ile eklendi (`GET /` · `PATCH /:id` · `PUT /:id/categories` → `['admin']` == `matris('printer.settings')`); ADR-034 B2 drift-guard'ı dosyadaki `authorize()` çokkümesini registry ile karşılaştırdığı için yeni bir uç farklı rolle eklenirse test kırar. **Denetim (ADR-024) — sevk edilen iki olay adı:** **`printer.updated`** (`changed_fields` + `display_name_before/after`) ve **`printer.categories_assigned`** (`station_kind` + `added_category_ids`/`removed_category_ids` + sayılar); ikincisi **yalnız gerçek değişiklik varsa** yazılır (no-op kaydı üretilmez). `display_name` ekipman etiketidir, PII değildir. **Ham API anahtarı hiçbir log/audit payload'ına GİRMEZ** (Dilim D geldiğinde de bağlayıcıdır).

**K12 — Migration 049 güvenliği ve GERİ ALMA (KIRMIZI BAYRAK — canlı veri).** `049_agents_display_name_declared_kinds.sql` **yalnız toplayıcı**: `ADD COLUMN IF NOT EXISTS display_name TEXT` + `ADD COLUMN IF NOT EXISTS declared_kinds TEXT[]`. **DEFAULT yok** (tablo yeniden yazımı yok) · **NOT NULL yok** · **index yok** (tablo ≤4 satır) · **CHECK yok** · **backfill yok** · kilit ACCESS EXCLUSIVE ama ~ms · **forward-only, DOWN yok** (ADR-003 §9.5c, 048 emsali). `categories`/`products`/`print_jobs`/`orders` tablolarına **HİÇ DOKUNULMAZ**. ADR-031 K12 CONCURRENTLY gate'i tetiklenmez. `COMMENT ON COLUMN` yazıldı → codegen JSDoc üretti (**manuel edit yasak**, yalnız codegen çıktısı commit edilir); `generated.ts` → `display_name: string | null` + `declared_kinds: string[] | null`. **Migration 049 PROD'DA CANLIDIR (head 049).**

**Geri alma `DROP COLUMN` DEĞİLDİR — runbook'ta YASAKTIR** (Amd1 K8'deki `print_station` kuralının aynısı): canlı API **iki kolonu da** okuyor/yazıyor (`GET /printers` SELECT'i + claim'deki fire-and-forget UPDATE) → kolonları düşürmek her yazıcı-listesi isteğini **ve her agent poll'unu** `42703` ile patlatır. Kolonlar nullable ve nötr olduğu için düşürmenin operasyonel değeri de yoktur. **Doğru geri alma: kod revert + servis restart** (`pm2 restart pos-api`); şema olduğu gibi kalır.

**K13 — Takvim ve dilimleme (KARAR VERİLDİ ve UYGULANDI).** Gerçek pencere 3 gündü (21-22-23 Tem); cutover 24-26 Tem ve **cutover günlerinde deploy YAPILMAZ** (ADR-031). Aynı pencerede ızgara kurulumu + fiziksel smoke + EAS mobil dalgası yarışıyordu. **Tam kapsamın sığmayacağı baştan kabul edildi** → iş sevk edilebilir dilimlere ayrıldı ve dilim sınırında durulabilir:

| Dilim | İçerik | Karar |
|---|---|---|
| **A — Görünürlük** | Migration 049 + claim gözlem yazımı + `GET /printers` + `PATCH /printers/:id` + liste ekranı (durum · kuyruk · yetim kuyruk · filtresiz çipi) | **Sevk — 2026-07-21 prod** |
| **B — Atama** | `PUT /printers/:id/categories` + yazıcı panelinde çok-seçimli kategori listesi | **Sevk — 2026-07-21 prod** |
| **C — `kitchen_print`** | Kategori tarafında anahtar + onay modali | Cutover sonrası (SQL alternatifi var) |
| **D — Ekleme/İptal** | `POST /printers` + tek-seferlik anahtar + komut üreteci + revoke/restore **+ K7 guard'ı** | Cutover sonrası |
| **E — Test baskısı** | `POST /printers/:id/test-print` + `test-receipt.ts` | Cutover sonrası |

**Ürün sahibi kararı: A+B cutover öncesine, C/D/E cutover sonrasına.** Sonuç: A+B aynı gün tek PR ile prod'a indi. **Bu iş cutover blokeri DEĞİLDİR** ilkesi korundu — yetişmeseydi `install-second-agent.ps1` + doğrudan SQL yolu çalışmaya devam edecekti. **Izgara kurulumu ekranı beklemedi** (bağımlılık tek yönlü ve zayıf: ekran ızgarayı bekler, ızgara ekranı beklemez); ekran kurulumdan sonra **doğrulama aracı** oldu ve öyle çalıştı: üç yazıcı listede doğru durumda göründü, kategori ataması ekrandan yapıldı, fiş bölünmesi gerçek siparişte kanıtlandı.

*Reddedilen:* tüm kapsamı 3 güne sıkıştırmak — RED, gate'ler kalabalık bir PR'da anlamlı çalışamaz ve cutover haftasına yarım özellik girer · cutover günlerinde "küçük bir deploy" yapmak — RED, ADR-031 kuralı · işi tekrar tamamen ertelemek — RED, A dilimi tam da cutover haftasında değerliydi.

**K14 — Kapsam kilidi: v5.0'da NE YOK** → aşağıdaki "Kapsam kilidi" bölümüne bakınız.

---

### Değerlendirilen alternatifler (reddedilenler)

- **Ayrı `printers` tablosu + `category_printers` join tablosu (v3 modelinin kopyası):** RED (v5.0) — 1 agent = 1 yazıcı olduğundan 1:1 boş-join; çoklu atama v5.0'da yok; Amd1 tek kolonu üç gün önce canlıya aldı, şema değiştirmek gereksiz risk. v5.1'de çoklu atama gelirse doğru araç budur.
- **`kitchen_print` ile `print_station`'ı tek UI kontrolünde birleştirmek:** RED — ortogonal kavramlar; birleşik kontrol "yazıcı değiştiriyorum" niyetiyle KDS'i kapatabilir (K4).
- **Kategori tarafından atama (20 Tem taslağı):** RED — ürün sahibi Adisyo emsaliyle ters yönü seçti; toplu işaretleme yoğun-saat dostu (K3).
- **ADR-032 Design A'ya terfi (sunucu-otoriter rol, claim'de lookup):** RED (v5.0) — cutover haftasında claim semantiğini değiştirmek arıza atfını belirsizleştirir (K2).
- **`declared_kinds`'i atama ucunda OTORİTE saymak (NULL yazıcıya atamayı da reddetmek):** RED — gözlem alanını sessizce otoriteye çevirirdi; bekleyen/filtresiz yazıcı yönetilemez hâle gelirdi (O-1 kapsamı bilinçle dar tutuldu).
- **Revoke'u guard'sız sevk etmek:** RED — kod-doğrulanmış diriliş yolu (K7) buton yalanı üretir. Kabul edilen geri çekilme: revoke'u v5.0'dan çıkarmak → Dilim D ertelendi, ekranda "Devre Dışı Bırak" **hiç yok**.
- **Salt-okunur bölümden var olmayan bir ekrana yönlendirmek:** RED (Y1) — dürüstlük ihlali; v3'ün yalan-modal hatasının yeni kılığı.
- **UI'dan gerçek uzaktan kurulum vaadi / fiziksel ayarları bulutta tutmak / testi kuyruğu atlayarak yapmak / yeni Socket.IO olayı:** hepsi RED — sırasıyla v3 yalanı · ikinci ölü kavram · yalancı güven · test edilmeyen realtime kontratı sessizce ölür.
- **İşi tekrar cutover sonrasına ertelemek:** RED (ürün sahibi kararı), ancak **dilim sınırında durma** (K13) resmî geri çekilme yoludur ve C/D/E'de fiilen kullanıldı.

---

### Sonuçlar

- (+) **Yetim kuyruk ve filtresiz-agent ilk kez görünür oldu** (K10) — ADR-032'nin yazılı ama ölçülemeyen riski, Amd1'in üç hatlı dünyasında cutover haftasında teşhis edilebilir hâle geldi.
- (+) **Atama SQL'i UI'ya taşındı** (K3) — prod'da elle `UPDATE categories` çalıştırma ihtiyacı ve Türkçe İ/I eşleşme tuzağı ortadan kalktı; her atama audit'e düşüyor. Amd1 R3'ün "yeni kategori sessizce fırına düşer" riski en azından **görünür** oldu.
- (+) **v3'ün 4 hatası yapısal olarak imkânsızlaştı:** yanıltıcı silme modali → revoke hiç sevk edilmedi (K7/K8) · tip-güvensiz fallback → `bill` yazıcısında kategori paneli hiç yok + `stationKind` zod'da `KITCHEN_STATION_KINDS` enum'u + O-1 409'u · üç paralel atama kavramı → iki ortogonal kolon, iki ayrı yer (K3/K4) · `type`+`roles` ikiliği → tek **gözlenen** alan (K2).
- (+) Ölü `printer.settings` yetkisi canlandı; RBAC matrisindeki boşluk gerçek assert'lerle kapandı (K11).
- (+) **Agent kontratı hiç değişmedi** → exe/MSI/nssm/config'e dokunulmadı; deploy riski yalnız sunucu + web tarafındaydı.
- (+) Gate'ler **para eden** dört bulgu çıkardı (H-1 sessiz arıza · O-1 yanıltıcı audit izi · O-3 sessiz sıfırlama · Y1 dürüstlük ihlali) — üçü sevk edilse sahada teşhis edilmesi zor olurdu.
- (−) **Canlı veri üzerinde migration, cutover'a 3 gün kala** — additive-only + backfill'siz olsa da sıfır risk değil; tek kontrol takvim disiplini (23 Tem'e kadar deploy, cutover günlerinde deploy yok) idi.
- (−) **Ekran yarım:** yazıcı ekleme/iptal (D) ve test baskısı (E) yok → ekleme hâlâ `[USER]` + PowerShell işi; `kitchen_print` (C) hâlâ SQL. Bu, kapsamın **bilinçli** yarısıdır ama kullanıcı ekranı "tam" sanarsa hayal kırıklığı üretir.
- (−) `declared_kinds` **gözlenen** olduğundan yeni "bekleyen" yazıcı ilk poll'a kadar kind'ını göstermez (≤25 sn penceresi) ve o pencerede atama kapısı açıktır (O-1 bilinçli tasarımı).
- (−) **Baskı arızasının kendisi hâlâ görünmez** (Amd1 R1): ekran kuyruk derinliği ve `failed` sayısı gösterir, ama `failed→retry→cancelled` geçişinde emit/audit yoktur ve spooler-RAW kağıt-bitti durumunu `failed` üretmeden yutar.
- (−) `kitchen_print` yanlış tıklaması **sessiz üretim arızasıdır** — Dilim C geldiğinde tek savunma UI metni + onay modali + audit olacaktır (teknik engel bilinçli olarak yok).
- (−) ADR-032'nin "Yönetim UI'si YOK" kilidi kısmen açıldı; ADR-022 v5.1 listesi ve ADR-032 ana gövdesi güncellenmezse belge-kod drifti doğar (DoD'de madde var).

---

### Riskler

| # | Risk | Azaltım / durum |
|---|---|---|
| R1 | Yarım ekran (D/E yok) kullanıcıda "yazıcıyı buradan eklerim" beklentisi yaratır | Ekranda fiziksel-ayar notu + ekleme butonu **hiç yok**; kurulum yolu Amd1 K7 komutu; C/D/E cutover sonrası |
| R2 | Kategori ataması, kuyrukta bekleyen işleri yetim bırakır | Kaydet modalinde "kuyrukta bekleyen işler eski yazıcıdan basılacaktır" + Amd1 K10 geri-alma sırası (önce uçuştaki job'lar, sonra kolon) |
| R3 | 10 sn polling ile bakılan ekran bayat veri gösterir / gereksiz yük | `staleTime: 0` + yalnız ekran açıkken; agents tablosu ≤4 satır, sorgular index'siz güvenli |
| R4 | `declared_kinds` NULL yazıcıya yanlış istasyon atanır (O-1 kapısı açık) | Bilinçli; UI yalnız mutfak-kind yazıcıda panel açar; audit izi doğru yazıcıyı işaret eder |
| R5 | Revoke edilmiş agent register'da dirilir (K7 sızıntısı **hâlâ canlı**) | Revoke UI'si sevk EDİLMEDİ → kimse yanlış güven kazanmıyor; guard Dilim D ile birlikte gelecek |
| R6 | `printers` uçlarına ileride admin-dışı rol açılırsa matris sessizce sapar | ADR-034 B2 drift-guard + 3 parite assert'i kırar |
| — | **Açık:** kategori-yazıcı ilişkisinin ileride çok-atamaya (bir kategori → N yazıcı) ihtiyaç duyup duymayacağı ürün sahibince kararlaştırılmadı | v5.1'de join tablosu doğru araç (K14 madde 1); v5.0'da tek kolon |

---

### Kapsam kilidi — v5.0'da NE YOK (K14, açık liste)

(1) kategori→**çoklu** yazıcı ataması; (2) **ürün seviyesinde** yazıcı override (`products.printer_target` — Migration 015 "kapsam dışı" der); (3) kopya sayıları (`copies`); (4) otomatik-yazdırma politikaları (v3'ün 6 olay bayrağı); (5) serbest fiş şablonu (v3'te yazılıp kapatılmış); (6) yazıcı başına font/satır-genişliği/codepage (ADR-004 Amd9 raster bunları anlamsızlaştırdı); (7) yazıcı keşfi/tarama; (8) uzaktan servis başlat/durdur/yeniden başlat; (9) hard delete; (10) çok-tenant yazıcı yönetimi; (11) print job geçmişi tarayıcısı + toplu retry UI; (12) tam hata-kodu→Türkçe-aksiyon sözlüğü (v5.0'da yalnız son hata metni); (13) fiziksel ayarların (IP/port/kuyruk adı) bulutta saklanması/düzenlenmesi; (14) **dördüncü fiziksel hat** (bar vb. — ayrı karar ister). **Ayrıca ertelenen dilimler:** C (`kitchen_print` anahtarı) · D (ekleme/iptal + K7 guard'ı + tek-seferlik anahtar + komut üreteci) · E (test baskısı + `test-receipt.ts`) — hepsi **cutover sonrası**. **v3'ün 4-sekmeli detay formu kasıtla taşınmaz** ("Basit UI prensibi"; ürün sahibinin v3 yazıcı ekranı yargısı: "çok sorunlu ve karmaşık").

---

### Definition of Done

**Dilim A — Görünürlük (SEVK EDİLDİ, PR #411, prod'da)**
- [x] **Migration `049_agents_display_name_declared_kinds.sql`:** `display_name TEXT` + `declared_kinds TEXT[]` (nullable; DEFAULT/index/CHECK yok; forward-only; `COMMENT ON COLUMN` ×2). `categories`/`products`/`print_jobs`/`orders` tablolarına dokunulmadı. db-migration-guard onayı + codegen doğrulaması (`string | null` / `string[] | null`) yapıldı. **Prod'da canlı (head 049).**
- [x] **`routes/print-jobs.ts` claim handler:** `?kind=` normalize sonucu `agents.declared_kinds`'a **koşulsuz** fire-and-forget yazılır, filtre yoksa **NULL** (H-1). **Claim SELECT/UPDATE'ine DOKUNULMADI** — ADR-032 Design B bit-bit korundu (regresyon testleriyle).
- [x] **`routes/printers.ts` (yeni; `/print/v1` DIŞINDA; `authenticate` + `authorize(['admin'])`):** `GET /` (durum + kuyruk derinliği + atanmış kategori sayısı + `filterless` + `orphanKinds`, K10 eşikleri) · `PATCH /:id` (yalnız `displayName`, audit `printer.updated`). zod şemaları `shared-types/src/printer.ts`'te; `any` yok.
- [x] **`apps/web`:** `/tanimlamalar/yazicilar` rotası + Sidebar kalemi; `features/admin/PrintersPage.tsx` + `features/admin/printers/` (react-query 10 sn polling · durum rozetleri · yetim-kuyruk bandı · filtresiz/başarısız çipleri · adlandırma dialog'u · "fiziksel ayarlar PC'dedir" notu).
- [x] **RBAC:** `rbac-parity.test.ts` muafiyeti kaldırıldı; `printers` ailesi 3 gerçek assert ile eklendi (`printer.settings` → admin ✓ / cashier·waiter·kitchen ✗).

**Dilim B — Atama (SEVK EDİLDİ, PR #411, prod'da)**
- [x] **`PUT /printers/:id/categories`:** tek transaction, tenant-scoped, **yalnız UUID**, `deleted_at IS NULL`, istasyon-kapsamlı ADD/REMOVE diff, `409 PRINTER_STATION_MISMATCH` (O-1), `409 PRINTER_CATEGORY_NOT_KITCHEN`, REMOVE dalında `kitchen_print=true` (O-3), audit `printer.categories_assigned` yalnız gerçek değişiklikte.
- [x] **Yazıcı paneli çok-seçimli kategori listesi (K3):** yalnız mutfak-kind'da; "şu an: X" rozeti; taban istasyonda NULL kategoriler işaretli+kilitli + kalıcı gerekçe metni; sayı veren kaydet özeti; uçuştaki-iş uyarısı.
- [x] Salt-okunur "Mutfağa gitmeyenler (N)" bölümü — **yanıltıcı yönlendirme olmadan** (Y1).
- [x] **Test + gate:** `printers.test.ts` 29 test (durum eşikleri · yetim kuyruk · RBAC 403'leri · UUID-dışı girdi · 409'lar · audit); api suite 843/843; 6 gate kapandı; i18n `admin.printers.*`, hardcoded string yok.
- [x] `any` yok; strict geçer; cerrahi değişiklik; CI yeşil; **prod deploy yapıldı** (migration → shared-types dist → API restart → web).
- [x] `[USER]` **Üç yazıcı listede doğru durumda** (FIRIN `kitchen` · IZGARA `grill` · KASA `bill`) ve **atama ekrandan yapıldı, kağıtla doğrulandı** — gerçek siparişte fiş ikiye bölündü (`grill 1/2` + `kitchen 2/2`), içecek mutfaktan düştü, adisyonda kaldı.

**Dilim C — `kitchen_print` anahtarı (cutover sonrası)**
- [ ] `CategoryUpdateRequestSchema`'ya opsiyonel `kitchenPrint`; `menu.ts` PATCH genişletilir (**yeni rota yok**); `CategoryListItem` 3-nokta menüsüne kalem; onay modali **iki sonucu birden** yazar (fiş + KDS); audit. **(Dilim C — cutover sonrası; bugün SQL ile yönetiliyor.)**

**Dilim D — Ekleme / İptal (cutover sonrası) — K7 guard'ı ile BİRLİKTE sevk edilir**
- [ ] `POST /printers` (bekleyen satır + tek-seferlik ham anahtar) · `POST /printers/:id/revoke` (gerçek blokerler K8 + zorunlu `revoke_reason`) · `POST /printers/:id/restore`. **(Dilim D — cutover sonrası)**
- [ ] **K7 register guard'ı:** aktif satır yok + aynı (tenant, fingerprint) iptal edilmiş satır var → `403 AGENT_REVOKED`; aktif satırda davranış bit-bit aynı (entegrasyon testi). **(Dilim D — cutover sonrası)**
- [ ] **Komut üreteci (K5):** 5 parametre her zaman açık · `-PrinterHost/-PrinterPort` XOR `-PrinterName` · `-SetApiKey` her zaman · **çıktı saf ASCII** (regex birim testi). Ham anahtar log/audit'e girmez (test). **(Dilim D — cutover sonrası)**

**Dilim E — Test baskısı (cutover sonrası)**
- [ ] `POST /printers/:id/test-print` (kuyruğa iş, K9) + `GET /printers/jobs/:jobId` + `print/templates/test-receipt.ts` (Amd9 raster: işletme adı + yazıcı adı + cihaz kimliği + tarih/saat + Türkçe alfabe + `₺` + buzzer) + aynı-kind belirsizlik dipnotu/çipi. **(Dilim E — cutover sonrası)**

**Açık belge/doğrulama borçları**
- [ ] **Belge senkronu:** ADR-032 ana gövdesindeki "Yönetim UI'si YOK" kapsam-kilidi paragrafı bu Amendment'a atıfla güncellenir; ADR-022 v5.1 listesinden "Print Agent Manager UI" daraltılır (yerine K14 + ertelenen C/D/E); `docs/domain/glossary.md` + `.claude/memory/turkish-glossary.md`'ye "yazıcı = agent (UI'da 'agent' denmez)" ve "istasyon = FIRIN/IZGARA" girer.
- [ ] **Runbook:** Print Agent runbook'una "yazıcı listesi/atama admin ekranından yapılır" + **`DROP COLUMN display_name/declared_kinds` YASAK** notu + geri alma = kod revert + `pm2 restart` (K12).
- [x] `[USER]` **Yetim kuyruk göstergesi GERÇEK OLAYLA SINANDI ✅ (S103, 2026-07-22, canlı prod + dükkan-PC).** Senaryo: `Stop-Service RestoranPosPrintAgentGrill` → web'den ızgara kategorisinden sipariş → `Start-Service`. Kanıtlar: **(a)** agent kalbi ayrıştı (`{grill}` 90 sn, diğer ikisi 11-14 sn) → K10 eşiği (`ONLINE_THRESHOLD_MS=60_000`) canlıda çalıştı, rozet **GECİKMELİ**; **(b)** kırmızı bant yandı — *"Basılmayı bekleyen iş var ama yazıcısı çevrimiçi değil / Izgara işleri basılmıyor"*, kart **1 bekliyor** gösterdi; **(c)** ölü `bootstrap-initial` satırı **BEKLİYOR** (`last_seen_at IS NULL` → `computeStatus`=`pending`) kaldı, yani `hasFilterlessOnline` uyarıyı **bastırmadı** — K10'un en sessiz başarısızlık modu canlıda elendi; **(d)** servis dönünce uyarı söndü, iş `queued → success` (`dddc8f55`, kuyrukta **189 sn** bekledi) ve fiş **fiziksel bastı**; **(e)** `attempts=0` — agent kapalıyken iş claim edilmediği için retry bütçesi tüketilmedi.

<!-- ADR-032 Amendment 2 ACCEPTED (2026-07-21) — YAZICI YÖNETİM EKRANI: YALNIZ DİLİM A+B SEVK EDİLDİ VE PROD'DA CANLI (S101/PR-#411, main+prod-275250a, migration-head-049, api-843/843, printers.test.ts-29-test); DİLİM C/D/E ERTELENDİ→cutover-sonrası. Ürün-sahibi-20-Tem-akşamı-ertelemişti→21-Tem-"şimdi-yapalım"+dilimleme-cevabı="görünürlük+atama-paneli". 6-GATE-PARALEL: db-migration/kapsam/i18n-✅ · security+hci+turkish-ux-CHANGES-REQUESTED→H-1/O-1/O-3/Y1-düzeltildi. NUMARALANDIRMA-KAPANDI="Amendment-2"(ADR-034-numarası-RBAC-matrisinde-kullanılıyor). OMURGA-ORTOGONAL-İKİ-KOLON: kitchen_print(bool,NOT-NULL)="mutfağa-gider-mi"=KDS+sent-otoritesi(orders.ts+kds.ts,ADR-020-K2) · print_station(TEXT,null)="hangi-yazıcı",NULL=taban=kitchen=FIRIN,yalnız-enqueue-okur(Amd1). KARARLAR: K1-"yazıcı"=agent,ayrı-printers-tablosu-YOK(1:1-boş-join=v3-type+roles-hatası);agents+display_name-TEXT(=İSTASYON-ETİKETİ;kitchen-slug'ının-"fırın/taban"-anlamını-insan-etiketiyle-kapatır;fiş-üstündeki-etiket-AYRI-KATMAN,bu-kolon-fişi-DEĞİŞTİRMEZ)+declared_kinds-TEXT[];fiziksel-ayarlar(IP/port/kuyruk/codepage)-buluta-KOPYALANMAZ-hiçbir-uç-okumaz;UI'da-"agent"-kelimesi-YOK. K2-declared_kinds-GÖZLENEN-otoriter-DEĞİL,claim-hot-path-BİT-BİT-DEĞİŞMEZ(Design-B);gerekçe=dürüstlük(v3-roles-panzehiri)+RİSK-AYRIŞTIRMA(aynı-hafta-3-yazıcılı-kurulum+claim-semantiği-birlikte-değişirse-arıza-atfı-belirsizleşir;ekran-TANILAYICI-kalsın-müdahil-değil)+Design-A-v5.1'de-veriyi-hazır-bulur. 🔴H-1-GATE-FIX(sessiz-arıza):yazım-"kinds!==null"-koşuluna-bağlıydı→agent-?kind=-göndermeyi-bırakırsa-ESKİ-DİZİ-SONSUZA-DEK-KALIR→"filtresiz"-uyarısı-HİÇ-YANMAZ+yetim-kuyruk-BAYAT-VERİDEN=K2'nin-panzehiri-olduğunu-iddia-ettiği-v3-roles-YALANININ-AYNISI→KOŞULSUZ-YAZIM,filtre-yoksa-NULL;DTO-filterless=declared_kinds===null&&last_seen_at!==null(pending-yanlış-pozitif-olmasın). K3-ATAMA-YÖNÜ=YAZICI-PANELİNDEN-ÇOK-SEÇİMLİ-KATEGORİ(Adisyo-"MUTFAK-GRUBU"-emsali;kategori-tarafı-RED);depolama-DEĞİŞMEDİ-tek-kolon-print_station-join-YOK-YENİ-MIGRATION-YOK;PUT-/printers/:id/categories-tek-transaction-tenant-scoped-YALNIZ-UUID(ad/ILIKE/lower-YASAK-Türkçe-İ/I)-deleted_at-IS-NULL;İSTASYON-KAPSAMLI-DIFF(ADD:listede+bu-istasyonda-değil→stationKind · REMOVE:bu-istasyonda+listede-yok→NULL=taban;DİĞER-İSTASYONLARA-DOKUNULMAZ);panel-yalnız-mutfak-kind'da(bill'de-kategori-paneli-HİÇ-YOK);taban-panelinde-NULL-kategoriler-İŞARETLİ+KİLİTLİ-ve-kaydetmeye-HİÇ-GÖNDERİLMEZ(+kalıcı-gerekçe-metni:dokunmatikte-hover-YOK)→"işareti-kaldırdım-yine-basıyor"-çelişkisi-doğmaz;SAYI-VEREN-onay-özeti(v3-dersi)+"kuyruktaki-işler-eski-yazıcıdan-basılır"(Amd1-K10);hatalar-404-PRINTER_NOT_FOUND/404-MENU_CATEGORY_NOT_FOUND(enumeration-sızdırmaz)/409-PRINTER_CATEGORY_NOT_KITCHEN. 🔴O-1-GATE-FIX-YENİ-409-PRINTER_STATION_MISMATCH:uç-istasyonun-BU-yazıcıya-ait-olduğunu-kontrol-etmiyordu→kasa-yazıcısının-id'siyle-stationKind:'grill'-kabul+audit'e-entity_id=<kasa>+station_kind=grill=YANILTICI-DENETİM-İZİ;artık-declared_kinds-doluysa-ve-stationKind-içinde-yoksa-409;declared_kinds-NULL-ise-KAPI-AÇIK(K2-gereği-gözlem-otorite-değil;aksi-halde-gözlem-alanı-sessizce-otoriteye-dönerdi). 🔴O-3-GATE-FIX:REMOVE-dalına-kitchen_print=true(ADD-ile-SİMETRİ)—mutfağa-gitmeyen-kategori-panelde-zaten-seçilemez→"listede-yok"-KULLANICI-KARARI-DEĞİL;filtresiz-REMOVE-bayat-print_station'ı-SESSİZCE-sıfırlar-ve-audit'e-GERÇEK-DEĞİŞİKLİKMİŞ-GİBİ-yazardı. K4-kitchen_print-AYRI-KAVRAM-AYRI-YER;anahtar=DİLİM-C-ERTELENDİ(menu.ts-PATCH-hâlâ-yalnız-name+sortOrder);sevk-edilende-yalnız-SALT-OKUNUR-"Mutfağa-gitmeyenler(N)";İÇECEKLER-kitchen_print=false-S101'de-SQL'le-girildi;birleşik-üçlü-kontrol-RED(yazıcı-değiştirme-niyetiyle-KDS-kapanır=sessiz-üretim-arızası). 🔴Y1-GATE-FIX-DÜRÜSTLÜK-İHLALİ:taslaktaki-"Menü-Tanımları'ndan-değiştirilir"-YÖNLENDİRMESİ-KALDIRILDI—Dilim-C-sevk-edilmediği-için-o-ekranda-böyle-bir-kontrol-YOK=v3-yalan-modalının-yeni-kılığı;yerine-NEDEN-atanamadığını-söyleyen-ipucu. K5-ekleme=dürüst-2-aşama(bulut+PC)→DİLİM-D-ERTELENDİ;komut-üretim-kuralları-BAĞLAYICI-kayda-geçer(-ServiceName/-ConfigPath/-DeviceFingerprint/-ApiUrl/-JobKinds-HER-ZAMAN-AÇIK:script-varsayılanları-CANLI-KASA-agent'ını-hedefler-print-agent-bill.json/…Bill→varsayılan-kasayı-EZER · host-XOR-name · -SetApiKey-her-zaman · ÇIKTI-SAF-ASCII-PS5.1-mojibake);v5.0-ekleme=Amd1-K7-komutu. K6-yeni-yazıcı-KENDİ-anahtarını-alır→DİLİM-D;bugün-3-agent-tek-PRINT_AGENT_API_KEY-paylaşır-ayrışma-device_fingerprint;maliyet-bcrypt-~250ms/anahtar;mevcut-3-agent'ı-döndürmek-RED(cutover-haftası). K7-🔴REVOKE-SIZINTISI-HÂLÂ-CANLI→DİLİM-D:register'da-aday-aramaları-revoked_at-IS-NULL-filtreli→iptal-edilmiş-agent-yeniden-register-olunca-else-dalı-AYNI-fingerprint'le-YENİ-SATIR-açar(agent-kendiliğinden-tetikler:refresh-fail→re-register,boot);MEVCUT-AGENT_REVOKED-401-YALNIZ-JWT/refresh-yolunu-kapatır-REGISTER-YOLUNU-KAPATMAZ;guard=403-AGENT_REVOKED(aktif-satırda-bit-bit-aynı);GUARD-OLMADAN-REVOKE-UI'Sİ-SEVK-EDİLMEZ(ya-ikisi-ya-hiçbiri)→bu-yüzden-ekranda-"Devre-Dışı-Bırak"-BUTONU-HİÇ-YOK=bugün-kullanıcıya-YALAN-SÖYLENMİYOR. K8-silme=revoke+GERÇEK-blokerler(son-çevrimiçi-kind-yazıcısı/devralınmayan-bekleyen-iş/İSTASYONA-ATANMIŞ-KATEGORİ-VARKEN-son-yazıcı—Amd1-R5-yetim-grill-reclaim-edilemez)+zorunlu-revoke_reason+restore+-Uninstall-talimatı→DİLİM-D. K9-test-baskısı-KUYRUKTAN-geçer(Amd9-raster)→DİLİM-E-ERTELENDİ,test-receipt.ts-YAZILMADI;yerine-S101-ops-aracı-smoke-station-routing.ts(kuyruğa-yazar;SINIRI-BAŞLIĞINDA:success-YETMEZ—yanlış-yazıcıdan-çıkan-iş-de-success-raporlar,KAĞIT-gözle);dürüstlük:print_jobs'ta-printer_id-YOK-iş-KIND'a-yönlenir→3-yazıcı-3-farklı-kind-olduğu-için-BUGÜN-BELİRLENİMLİ. K10-SEVK-EDİLDİ:GET-/printers→{printers,orphanKinds};eşikler-online<60sn/gecikmeli-5dk/çevrimdışı/devre-dışı/bekliyor(agent-≤25sn-long-poll);kuyruk-derinliği-queued=queued+retry-ve-failed;YETİM-KUYRUK=işi-olan-ama-hiçbir-ÇEVRİMİÇİ-yazıcının-beyan-etmediği-kind(çevrimiçi-FİLTRESİZ-yazıcı-varsa-liste-BOŞ;kind'sız-legacy-iş-atfedilmez)=EKRANIN-EN-YÜKSEK-OPERASYONEL-DEĞERİ(grill-işini-kitchen-agent'ı-RECLAIM-BİLE-EDEMEZ→"ızgara-basmıyor"-yalnız-burada-görünür);çipler=yetim-bandı+filtresiz+N-başarısız+durum-rozeti;10sn-react-query-staleTime-0,YENİ-SOCKET-OLAYI-YOK;plandaki-dirilmiş-fingerprint-ve-aynı-kind-çakışması-çipleri-SEVK-EDİLMEDİ(D/E-ile-anlam-kazanır). K11-YETKİ:🔴requirePermission-BU-KOD-TABANINDA-YOK(taslak-varsayımı-YANLIŞTI)→authenticate(accessSecret)+authorize(['admin'])-emsali;uçlar-/print/v1-DIŞINDA-/printers'a-mount;rbac-parity.test.ts-printer.settings-REZERV/MUAF-listesinden-ÇIKARILDI+printers-ailesi-3-GERÇEK-ASSERT(GET-/ · PATCH-/:id · PUT-/:id/categories→['admin']==matris)+ADR-034-B2-drift-guard;AUDIT-OLAY-ADLARI=printer.updated(changed_fields+display_name-before/after)-ve-printer.categories_assigned(station_kind+added/removed-category-ids+sayılar,YALNIZ-GERÇEK-DEĞİŞİKLİKTE-no-op-kaydı-YOK);HAM-ANAHTAR-LOG/AUDIT'E-GİRMEZ. K12-MIGRATION-049-PROD'DA-CANLI(head-049):ADD-COLUMN-IF-NOT-EXISTS-×2-nullable,DEFAULT/NOT-NULL/index/CHECK/backfill-YOK,~ms,FORWARD-ONLY-DOWN-YOK,categories/products/print_jobs/orders-HİÇ-DOKUNULMAZ,ADR-031-K12-tetiklenmez,COMMENT-ON-COLUMN→codegen-JSDoc(manuel-edit-YASAK). 🔴GERİ-ALMA-DROP-COLUMN-DEĞİLDİR-RUNBOOK'TA-YASAKTIR(Amd1-K8-print_station-kuralının-aynısı):canlı-API-İKİ-KOLONU-DA-okuyor/yazıyor(GET-/printers-SELECT+claim-fire-and-forget-UPDATE)→düşürmek-her-yazıcı-listesi-isteğini-VE-HER-AGENT-POLL'UNU-42703-ile-patlatır;kolonlar-nullable+nötr→düşürmenin-operasyonel-değeri-de-YOK;DOĞRU-GERİ-ALMA=KOD-REVERT+pm2-restart. K13-DİLİMLEME-KARAR-VERİLDİ-VE-UYGULANDI:pencere-3-gündü(21-22-23-Tem;24-26-cutover-günlerinde-DEPLOY-YOK-ADR-031)+tam-kapsamın-sığmayacağı-BAŞTAN-KABUL;A=görünürlük·B=atama→cutover-ÖNCESİ(aynı-gün-tek-PR-prod'a-indi)·C/D/E→SONRASI;"BU-İŞ-CUTOVER-BLOKERİ-DEĞİL"-ilkesi-KORUNDU(yetişmese-PowerShell+SQL-yolu-çalışırdı);IZGARA-KURULUMU-EKRANI-BEKLEMEDİ→ekran-DOĞRULAMA-ARACI-oldu-ve-öyle-çalıştı(3-yazıcı-listede,atama-EKRANDAN,fiş-bölünmesi-gerçek-siparişte-kanıtlandı);tüm-kapsamı-3-güne-sıkıştırmak-RED(gate'ler-kalabalık-PR'da-anlamlı-çalışmaz). K14-KAPSAM-KİLİDİ-14-MADDE-ONAYLANDI(çoklu-atama·ürün-override·kopya·otomatik-yazdırma·serbest-şablon·yazıcı-başına-font/codepage-Amd9-anlamsızlaştırdı·keşif/tarama·uzaktan-servis-kontrolü·hard-delete·çok-tenant·job-geçmişi/toplu-retry·hata-sözlüğü·fiziksel-ayar-bulutta·4.hat)+ERTELENEN-C/D/E;v3'ün-4-sekmeli-detayı-KASITLA-taşınmaz(ürün-sahibi:"çok-sorunlu-ve-karmaşık"→Basit-UI). ALTERNATİF-RED:ayrı-printers+category_printers-join(v5.1)·kitchen_print+print_station-birleşik-kontrol·kategori-tarafından-atama·Design-A-terfi·declared_kinds'i-atamada-OTORİTE-saymak·revoke'u-guard'sız-sevk·var-olmayan-ekrana-yönlendirme(Y1)·uzaktan-kurulum-vaadi/fiziksel-ayar-bulutta/kuyruğu-atlayan-test/yeni-socket-olayı·işi-tekrar-ertelemek. SONUÇLAR:(+)yetim-kuyruk+filtresiz-İLK-KEZ-GÖRÜNÜR·(+)atama-SQL'i-UI'ya(İ/I-tuzağı-bitti+audit)·(+)v3'ün-4-hatası-YAPISAL-İMKÂNSIZ·(+)ölü-printer.settings-canlandı·(+)AGENT-KONTRATI-HİÇ-DEĞİŞMEDİ(exe/MSI/nssm/config-dokunulmadı)·(+)gate'ler-4-para-eden-bulgu-çıkardı·(−)canlı-migration-cutover'a-3-gün-kala·(−)EKRAN-YARIM(D/E-yok→ekleme-hâlâ-PowerShell,C-yok→kitchen_print-hâlâ-SQL)·(−)declared_kinds-gözlem→bekleyen-yazıcı-≤25sn-kind-göstermez-ve-o-pencerede-atama-kapısı-açık·(−)BASKI-ARIZASININ-KENDİSİ-HÂLÂ-GÖRÜNMEZ(Amd1-R1:cancelled-emit/audit-yok+spooler-kağıt-bitti-failed-üretmez)·(−)ADR-032-ana-gövde+ADR-022-güncellenmezse-belge-kod-drifti. RİSKLER-R1-R6:yarım-ekran-beklentisi·uçuştaki-iş·polling-bayatlığı·O-1-NULL-kapısı·K7-sızıntısı-HÂLÂ-CANLI(azaltım=revoke-UI-YOK)·RBAC-sapması(drift-guard-kırar);AÇIK:çok-atama-ihtiyacı-ürün-sahibince-kararlaştırılmadı(v5.1-join). DoD-KAPANAN[x]-A+B:migration-049(prod)·claim-koşulsuz-yazım·printers.ts-3-uç·web-/tanimlamalar/yazicilar+panel·rbac-3-assert·PUT-diff+3-hata-kodu·salt-okunur-bölüm(Y1-temiz)·29-test+843/843+6-gate·prod-deploy·[USER]-3-yazıcı-listede+atama-EKRANDAN-kağıtla-doğrulandı. DoD-AÇIK[ ]:Dilim-C(kitchenPrint-PATCH+3-nokta+onay-modali)·Dilim-D(POST/revoke/restore+K7-guard+komut-üreteci-ASCII-testi)·Dilim-E(test-print+test-receipt.ts)·BELGE-SENKRONU(ADR-032-ana-gövde-kapsam-kilidi+ADR-022-daraltma+glossary-"yazıcı=agent")·RUNBOOK(DROP-COLUMN-YASAK+geri-alma=revert+restart). **S103-GÜNCELLEME(2026-07-22):**-[USER]-yetim-kuyruk-GERÇEK-OLAYLA-SINANDI-✅(canlı-prod+dükkan-PC:Stop-Service→ızgara-siparişi→Start-Service;uyarı-yandı/söndü·GECİKMELİ-rozeti·1-bekliyor·bootstrap-initial-PENDING-kalıp-uyarıyı-BASTIRMADI·iş-189sn-bekleyip-success+kağıt·attempts=0)→K10'un-en-sessiz-başarısızlık-modu-CANLIDA-ELENDİ. -->

---

## ADR-032 Amendment 3 — Paket Sipariş Fiş Akışı (istasyon bölünmesi paket'e açılır · kasadan otomatik paket fişi · mutfak fişinden fiyat ve PII kalkar)

- **Durum**: **Accepted (2026-07-21) — SEVK EDİLDİ ve KÂĞITTA DOĞRULANDI.** Dilim A ve Dilim B'nin **tamamı** aynı gün gitti: **PR #415 (Dilim A: K1+K3) · #416 (K7 GERİ ALMA) · #417 (Dilim B: K4+K5+K6+K13+K14) · #418 (K4.1 adres yedeği)** → main **ve prod** `275250a` (devir dokümanı `0ce8d28`/#419). Ürün sahibi kâğıt üstünde doğruladı: paket bölünmesi ✓ · kasa paket fişi ✓ · adres satırı ✓. api suite **846/846**. **Migration YOK** (head 049 sabit) · print-agent exe/config/enum **dokunulmadı** · deploy = normal API.
- **Tarih**: 2026-07-21
- **İlişki**: **ADR-032 Amd1 K4b'yi GERİ ALIR** (Layout B bölünmez) ve **Amd1 K16'yı TAMAMEN DÜŞÜRÜR** (K7 — artık hiçbir fişte istasyon etiketi/parça göstergesi yok). **ADR-004 Amd5 K4/K7'yi kısmen supersede eder** (Layout B fiyat kolonu + müşteri bloğu kapsamı). Bağlı ve **DEĞİŞMEZ**: ADR-004 §5 (1 agent = 1 yazıcı) · §7 (saf-render şablon ailesi) · Amd4 (spooler-RAW) · Amd6 (iptal fişi) · Amd8 (buzzer) · Amd9 (raster) · ADR-027 Amd1 (kasa adisyon fişi — dokunulmadı) · ADR-020 K2 (`kitchen_print` = KDS otoritesi) · ADR-024 (`payload.meta` PII-safe) · ADR-031 (cutover 24-26 Tem). **Amd2** (yazıcı yönetim ekranı, #411) bağımsızdır.
- **Kapsam (dosya)**: `apps/api/src/print/enqueue-kitchen-job.ts` (koşul silindi + SELECT sadeleşmesi) · `apps/api/src/print/templates/kitchen-receipt.ts` (fiyat + PII bloğu + K16 kaldırıldı) · `apps/api/src/print/templates/packing-receipt.ts` (**YENİ**) · `apps/api/src/print/enqueue-packing-job.ts` (**YENİ**) · `apps/api/src/routes/orders.ts` (takeaway POST + PATCH items → iki çağrı) · `apps/api/src/__tests__/kitchen-station-split.test.ts` (**YENİ**, 7 test) · `docs/compliance/kvkk-data-inventory.md`. **DOKUNULMADI:** `packages/db/` · `packages/shared-types/` · `apps/print-agent/` · `apps/web/` · `apps/mobile/` · `enqueue-cancel-job.ts` · `enqueue-bill-job.ts` · `resolve-item-stations.ts` · `kds.ts` · `tr.json`.

### Neden ADR-032 Amendment (ADR-004 tarafı veya yeni ADR değil)

Amd5/6/7 kriteri: **yeni server/cross-service runtime kontratı** (endpoint · migration · `payload` şeması · agent claim semantiği) getiren → yeni ADR; getirmeyen → amendment. Bu iş hiçbirini getirmedi: yeni endpoint yok, **migration yok**, `payload` şekli (`{kind, meta, bytesBase64}`) aynı, `PrintJobKindSchema` genişlemedi, print-agent exe/config dokunulmadı. ADR-032 tarafı olmasının gerekçesi: ADR-032'nin konusu **yönlendirmedir** ("hangi fiş hangi fiziksel yazıcıdan çıkar") ve ürün sahibinin üç şikâyeti de yönlendirme şikâyetidir; kararların ağırlık merkezi **Amd1 K4b'nin doğrudan revizyonu + K16'nın iptalidir** — kilidi koyan belgeyle onu kaldıran belgenin aynı ailede durması izlenebilirliği tek yerde tutar.

**Karşı-argüman kayda geçer:** K3 (fiyat kaldırma) ve K14 (müşteri bloğu daraltma) fiş **içeriği** kararlarıdır, ADR-004 Amd5'in alanına girer; K4 ise ADR-004 §7 şablon ailesine yeni bir üye ekler. Belge **bölünmedi**, çünkü **K3, K1'in ÖN KOŞULUdur**: ayrı belgelere konsaydı aralarındaki zorunlu bağ görünmez olur ve biri diğeri olmadan uygulanabilir hale gelirdi (tam da Amd1 K4b'nin uyardığı hata doğardı).

---

### Bağlam

Amd1 (mutfak istasyon yönlendirmesi) prod'a alındıktan sonra **masa** siparişlerinde bölünme doğrulandı; ardından ürün sahibi bir **paket** sipariş girdi ve üç şikâyet bildirdi: (1) kasadan fiş çıkmadı, (2) kategori→yazıcı ataması pakette çalışmıyor, (3) ızgara ürünü FIRIN'dan çıktı, IZGARA'dan hiç çıkmadı.

**Kök neden (2+3):** `enqueue-kitchen-job.ts` istasyon bölmesini yalnız `order_type='dine_in'` için yapıyordu — **Amd1 K4b'nin bilinçli kararı**. Gerekçesi iki ayaklıydı: Layout B sipariş-seviyesi `total_cents` + PII basıyor → bölünürse tutar her fişte tekrarlanıp kalem-toplamıyla çelişir; ve "şikâyet zaten salon mutfağıydı". **Her iki varsayım da 2026-07-21'de yanlışlandı:** ürün sahibi paket için de bölünme istedi ve mutfak fişinde tutar istemediğini söyledi. Ağırlaştırıcı: **ızgarada KDS ekranı yok** → o kalemler hiçbir kâğıtta ve hiçbir ekranda yoktu = cutover'da kaybolan sipariş.

**Kök neden (1):** eksik değil, **hiç yapılmamıştı**. `enqueueBillJob` yalnız manuel `POST /orders/:id/print-bill` ve ödeme sonrası (`payments.ts:209`) çağrılıyor; paket ödemesi `takeaway-stage → delivered` tx'i içinde yazıldığı için o yolda da çağrılmıyor.

**Yolda bulunan canlı tutarsızlık (K4b'nin tek başına aykırı olduğunun kanıtı):** `enqueue-cancel-job.ts:131` `resolveItemStations`'ı **zaten koşulsuz** çağırıyordu → aynı ürünün sipariş fişi FIRIN'dan, **iptal fişi IZGARA'dan** çıkıyordu; ızgaracı görmediği ürünün iptalini alıyor, fırıncı pişirdiğinin iptalini hiç görmüyordu.

**v3 referansı** (`D:\dev\restoran-pos-v3\`, READ-ONLY, kendi cümlelerimle): v3 istasyon bölünmesini sipariş türüne göre **kısıtlamıyordu** (gruplama `order_type`'a hiç bakmıyordu) ve v3 mutfak fişinde **fiyat yoktu** (yalnız ÜRÜN/ADET). v3 ayrıca "üretim emri" ile "paketleme/kurye kâğıdı"nı **ayrı render türleri** olarak modelliyordu (paket etiketi kendi şablonu + kendi hedef yazıcısı). Yani üç talebin üçü de yeni özellik değil, **kapatılmamış v3 paritesidir**; K4b v3'e göre bir gerilemeydi.

**Dilimleme (tarihsel not).** İş, cutover'a 3 gün kala iki dilim olarak planlandı: **Dilim A = K1+K3 (cutover BLOKERİ** — ızgara kalemleri hiçbir kâğıtta ve hiçbir ekranda yoktu; Amd1 K11 fallback'i bu boşluğu kapatırdı ama masa bölünmesini de öldürürdü, yani yanlış çözümdü) ve **Dilim B = K4+K5+K6+K13+K14 (bloker değil** — kurye slip'i görevini o güne dek mutfak fişi görüyordu, yani operasyon kâğıtsız kalmıyordu, yalnız yanlış yazıcıdan çıkıyordu). **İkisi de aynı gün sevk edildi**, dolayısıyla erteleme kuralları (Dilim B ertelenirse K14 de ertelenir) hiç devreye girmedi.

### Kararlar (K1–K15)

**K1 — İstasyon bölünmesi TÜM sipariş türlerine açılır; Amd1 K4b GERİ ALINDI.** `enqueue-kitchen-job.ts`'teki `order_type === 'dine_in' ? ... : ...` üçlü koşulu **silindi**; `resolveItemStations(...)` koşulsuz çağrılıyor (`:191-200`) — iptal yolunun bugünkü halinin birebir aynısı. Gerekçe: (a) ürün sahibi kararı; (b) v3 emsali; (c) K4b'nin birinci ayağı K3 ile **yapısal olarak** yok oldu, ikincisi K14 ile daraldı; (d) sipariş/iptal tutarsızlığı kapandı; (e) ızgarada KDS yok → kâğıt tek emniyet ağı. **K3, K1'in ÖN KOŞULUdur ve aynı PR'da (#415) gitti.** Bölünmenin enqueue seviyesinde hiç testi olmadığı bu işte ortaya çıktı → `kitchen-station-split.test.ts` fix'siz-kırmızı kanıtla yazıldı.

**K2 — Yerleşim (Layout) seçimi DEĞİŞMEZ.** `dine_in → Layout A`, aksi → Layout B kuralı aynen kalır. **Bölünme ile yerleşim ortogonal boyutlardır**; bölünmüş paket siparişinin her parçası Layout B render edilir. Amd1'in hatası bu iki boyutu tek koşulda birleştirmesiydi. **Reddedildi:** "bölünen paket parçaları Layout A ile bassın" — Layout A'nın "Masa" çapası pakette anlamsız ("-").

**K3 — Mutfak fişinden FİYAT ve TUTAR tamamen kaldırıldı (Layout B).** Kalem satırı `rc.itemRow(qtyLabel, ad, '')` ile **boş tutar kolonuna** döndü (`kitchen-receipt.ts:222`), `TUTAR` satırı silindi. Ürün sahibi: *"mutfak fişlerinde, paket veya masa farketmeksizin tutar bilgisine gerek yok."* Layout A zaten fiyat basmıyordu → karar tek yerde uygulandı. **Ölü parametre bırakılmadı:** `lineTotalCents` / `total_cents` tipten, `order_items.total_cents` + `orders.total_cents` enqueue SELECT'lerinden, `moneyDigits` import'u şablondan düştü. **`moneyDigits` ve `ReceiptCanvas.itemRow` helper'ları KALDI** — `bill-receipt.ts` ve yeni `packing-receipt.ts` tüketiyor.

**K4 — Kasa paket fişi: YENİ `packing-receipt.ts` şablonu, `payload.kind='bill'` + `meta.variant='packing'`.** ADR-004 §7 saf-render (`params → Uint8Array`, IO yok). İçerik: ortalı işletme başlığı + **`PAKET SİPARİŞ`** + yerel tarih → Adisyon No / çalışan / sipariş kanalı → Müşteri/Telefon/Adres/Tarif/Ödeme (yalnız dolu alanlar) → kalemler (adet · ad · **tutar**) + modifiye/not → **TUTAR ₺** → `AFİYET OLSUN`. Raster (Amd9) + buzzer (Amd8) zarfı aynı; kasa yazıcısının **kesicisi olduğu için** `KITCHEN_TAIL_FEED_LINES` kuyruk payı **kullanılmaz**. **Yeni enum değeri EKLENMEDİ:** kasa agent'ı zaten `jobKinds:['bill']` claim ediyor → agent/exe/config/enum'a hiç dokunulmadı; ayrım `meta.variant` ile bedelsiz.

**K4.1 — Adres yedek yolu (#418).** `orders.delivery_address_snapshot` **yalnız sipariş anında `customerAddressId` geçildiyse** doluyor; kasiyer adres seçmeden paket girince fişte adres satırı hiç çıkmıyordu. Karar: snapshot **önceliklidir** (o siparişin otoritesi), boş/whitespace ise müşterinin **KAYITLI adresi** basılır (`is_default DESC`, sonra en eski; `customer_addresses`, `is_deleted=false`) ve `orders.ts` `formatAddressSnapshot` ile **birebir aynı biçimde** birleştirilir (`enqueue-packing-job.ts:161-187`). Kurye adressiz kâğıtla yola çıkmasın.

**K4.2 — İkram (`is_comped`) kalemleri: ad + " (İKRAM)", satır tutarı 0** (`enqueue-packing-job.ts:192-199`). Güvenlik/tutarlılık gate'inin YÜKSEK bulgusu: ikram kalemleri `orders.total_cents`'e **girmiyor** (repository hesabı `is_comped = false` filtreliyor) ama fiş satırında tam tutarla basılıyordu → satır toplamı TUTAR'ı tutmuyor, **kuryenin tahsil ettiği para kâğıtla çelişiyordu**. Kalem fişte görünür kalır (paketlenecek), parası görünmez.

**K5 — Tetikleyici: paket siparişi OLUŞTURMA **ve** KALEM EKLEME. Teslimde basılmaz.** (i) `POST /orders` takeaway dalında, mutfak enqueue'sundan **sonra** ve `kitchenItems.length > 0` guard'ının **DIŞINDA** koşulsuz (`orders.ts:703-716`) → yalnız içecekli paket de fiş alır. (ii) **`PATCH /orders/:id/items`'ta `order_type !== 'dine_in'` ise fiş GÜNCEL HÂLİYLE YENİDEN BASILIR** (`orders.ts:1388-1408`). **Bu, ADR taslağının kararının TERSİDİR:** taslak "iki farklı kâğıt dolaşır, hangisi geçerli belirsizleşir" diye reddediyordu; **ürün sahibi tersini seçti** — kasadaki/kuryedeki kâğıdın siparişin son hâlini göstermesi, eski kopyanın çöpe atılmasından önemlidir; eski kâğıdın atılması operasyonel disipline bırakıldı. Her iki çağrı **best-effort**: `try/catch` + `logger.error`, fiş üretilemezse sipariş 201/200 döner (fiş siparişin doğruluk koşulu değildir). Teslimde (`delivered`) kasa fişi **yok** (v3'te vardı → K12).

**K6 — Veri çekimi: tek-fetch otoritesi.** `enqueuePackingJob(db, { orderId, tenantId, actorUserId })` — çağıran yalnız üç kimlik geçer; order + kalemler (**`status='cancelled'` hariç**) + seçenekler + müşteri adı/telefonu + adres + tenant başlığı + timezone helper'da çekilir → `orders.ts` tarafında değişiklik tek satırlık çağrı kalır. **`payload.meta` PII-safe (ADR-024):** `{orderId, orderNo, actorUserId, itemCount, totalCents, variant:'packing', renderedAt}` — müşteri adı/telefon/adres **meta'ya girmez**, yalnız `bytesBase64` içindedir.

**K7 — İstasyon etiketi + parça göstergesi: GERİ ALINDI; Amd1 K16 DÜŞTÜ (#416).** Bu Amendment'ın taslağı K16'yı Layout B'ye de açıyordu; **uygulandı, kâğıda basıldı ve ürün sahibi kâğıda bakarak kaldırılmasını istedi.** K16'nın gerekçesi *"iki fiş yan yana gelirse çift sipariş sanılır"* idi; bu dükkânın fiziksel yerleşiminde **iki fiş asla yan yana gelmiyor** — ayrı istasyonlar, ayrı yazıcılar; her aşçı yalnız kendi yazıcısının fişini görüyor, dolayısıyla istasyon adı da gereksiz tekrar. Sonuç: **hiçbir fişte (Layout A dahil) istasyon etiketi ve `Fiş 1/2` göstergesi basılmaz**; `stationLabelTr` / `STATION_LABELS_TR` orphan zinciriyle birlikte net −110 satır silindi. Bu, **Amd1 K16'nın tümden iptalidir** — K16 artık geçersizdir.

**K8 — Dürüst muhasebe.** Tek istasyona düşen paket siparişinde **job sayısı/kind/`groupIndex`** bugünküyle aynıdır (tek `kitchen` job, 1/1); değişen fişin **içeriğidir** (K3 fiyat gider, K14 blok daralır) ve **yeni bir kâğıt eklenir** (K4). "Hiçbir şey değişmiyor" demek yanlış olurdu.

**K9 — `delivery` türü ortak yolla kapsanır, ayrı dal yazılmadı.** Bölünme koşulu **silindiği** için `delivery` otomatik kapsanır; Layout B zaten seçili; kasa fişi tetiği `takeaway` POST + `!== 'dine_in'` PATCH dalıdır. Üretimde `order_type:'delivery'` yazan hiçbir yol yok → çalıştırılamayan/doğrulanamayan dal **üretilmedi**.

**K10 — İptal fişi (`enqueue-cancel-job.ts`): DEĞİŞİKLİK YOK — zaten doğruydu.** Koşulsuz gruplama Amd1 K14'ün bilinçli kararıydı; bu Amendment'tan sonra sipariş ve iptal yolları **aynı kurala oturdu** ve canlı tutarsızlık kapandı. Dosya dokunulmadı; testleri değişmeden geçiyor.

**K11 — Migration GEREKMEDİ.** `categories.print_station` Migration 048'de canlı; `orders`/`customers`/`customer_addresses` alanları mevcut; `print_jobs.payload` JSONB şeması ve `PrintJobKindSchema` **değişmedi**. `packages/db/` dokunulmadı, head **049** sabit; deploy = `git push prod` + `pm2 restart pos-api`. **Print-agent exe/config/MSI ve dükkan-PC teması SIFIR** → geri alma tek `git revert` + restart.

**K12 — Kapsam kilidi** → aşağıdaki "Kapsam kilidi" bölümüne bakınız.

**K13 — Dil.** Fiş metinleri **Türkçe sabitlerdir** (yerleşik şablon konvansiyonu: `Adisyon No:`, `TUTAR`, `AFİYET OLSUN`); fiş çıktısı i18n katmanına bağlı değildir (tek tenant, sunucuda render). **Yeni UI metni yok → `tr.json` dokunulmadı** (i18n ihlali UI'da `t()` atlamaktır, fiş şablonunda değil). Başlık **`PAKET SİPARİŞ`**: aynı kasa yazıcısından çıkan iki belgeyi (adisyon vs. paket) kâğıt üstünde ayırt eder.

**K14 — Mutfak fişinde (Layout B) yalnız MÜŞTERİ ADI kalır; ölü PII fetch'i de kaldırıldı.** `Telefon` / `Adres` / `Tarif` / `Ödeme` render'dan silindi (`kitchen-receipt.ts:194-207`); dördü de kasa paket fişindedir. Gerekçe: (a) **KVKK m.4 veri minimizasyonu** — mutfak bu alanları kullanmaz ve bölünmeyle blok her istasyonda tekrarlanacağı için PII fiziksel olarak N kâğıda yayılırdı (K4b'nin ikinci itirazı tam buydu); (b) ad, paketlemede poşet eşleştirmenin doğal aracı; (c) adres/telefon **kuryenin** işi ve artık kuryeye giden ayrı kâğıt var — bilgi kaybolmadı, **doğru kâğıda taşındı**. **Güvenlik gate'i YÜKSEK bulgu (kapatıldı):** render kalkmıştı ama enqueue hâlâ `delivery_address_snapshot`/`delivery_note`/`planned_payment_type` SELECT ediyor ve **her mutfak fişi için `customer_phones` sorgusu** atıyordu → **ölü PII fetch kaldırıldı**; `orders` SELECT'i artık yalnız `order_type, customer_id` (`enqueue-kitchen-job.ts:101-114,162-174`). Gerekçe kodda yazılı: bir gün `meta`'ya `...order` spread edilse PII sessizce sızardı. **K14, K4 ile aynı sürümde gitti** (#417) — ayrılsaydı adres hiçbir kâğıtta kalmaz, kurye teslimat yapamazdı.

**K14.1 — KVKK veri envanteri güncellendi (güvenlik gate'i YÜKSEK bulgu, kapatıldı).** `docs/compliance/kvkk-data-inventory.md`: kasa paket fişi (`print_jobs.payload.bytesBase64` — ad+telefon+adres+tarif) ve daraltılmış mutfak fişi (yalnız ad) envantere **satır olarak** işlendi (`:106-107`) + iki FLAG eklendi (`:115,117`): (i) kasa paket fişi **YENİ bir fiziksel PII kanalıdır** (KASA-2026 kuyruğu Adisyo ile paylaşımlı; basılı fiş imhası operasyonel sorumluluk, §9); (ii) `purgePrintJobs` yalnız **terminal** statüleri siler → takılı `queued/printing/retry` bir işin PII'si 30 günü aşarak **süresiz** saklanır.

**K15 — Non-functional.** Paket oluşturma yolu bugün en fazla **3 enqueue** yapar (2 istasyon + 1 kasa), kalem eklemede +1. Hepsi tx dışında, sıralı, birkaç lean SELECT + 1 INSERT. `POST /orders` (takeaway) p95 hedefi **≤ 800 ms** korunur; aşılırsa çözüm paralelleştirme değil **yanıtı bloklamamaktır** (fire-and-forget, v5.1 — sessiz hata yüzeyi açtığı için şimdi yapılmadı).

### Değerlendirilen alternatifler (reddedilenler)

- **Mevcut `enqueueBillJob`'u (adisyon fişi) sipariş anında çağırmak:** RED — iki bağımsız sebep: (i) adisyon fişi **bilinçli PII-safe**'tir (müşteri verisi SELECT bile edilmez); paketleme/kurye kâğıdı adres+telefon ister → o şablonu PII'li yapmak ADR-027 Amd1'in niyetini bozar ve **her ödeme fişine de PII taşırdı**; (ii) adisyon fişi ödeme dökümü + "Kalan" basar, sipariş anında tahsil=0 → müşteriye anlamsız "kalan borç" izlenimi. İki farklı amaçlı belge tek şablona sıkışmaz.
- **Layout B'yi bir `show_prices` bayrağıyla kasaya da göndermek:** RED — K3 fiyatı **yapısal** kaldırıyor; bayrak onu bir boolean'ın doğru geçilmesine indirger. Ters geçilirse mutfağa fiyat gider ve **kimse fark etmez** (fiş kâğıdı, test kapsamı dışı). Ayrıca `kitchen-receipt` adı yanıltıcı olur, test matrisi ikiye katlanır. v3 de ikisini ayrı render türü olarak modellemişti.
- **Ayrı fiziksel "paket etiketi" yazıcısı (v3 `takeawayLabelPrinterId`):** RED — 4. yazıcı + 4. agent servisi + enum genişlemesi; ürün sahibi kasadan istedi.
- **Yeni `PrintJobKind` değeri (`packing`):** RED — exe rebuild + üç serviste copy-over + cutover riski; kazanım (`kind` ile sayım) `meta.variant` ile bedelsiz elde edildi.
- **İstasyon etiketini Layout B'ye açmak (taslağın K7'si):** **UYGULANDI ve KÂĞITTA REDDEDİLDİ** (#416) — bkz. K7; Amd1 K16 de düştü.
- **Kalem eklemede paket fişini yeniden BASMAMAK (taslağın K5'i):** REDDEDİLDİ — ürün sahibi bayat kâğıt riskini kopya riskine tercih etti; bkz. K5.
- **`delivery` için "her ihtimale karşı" ayrı dal:** RED — çalıştırılamayan, doğrulanamayan ölü kod.

### Sonuçlar

- (+) Izgaracı paket siparişlerini **görebiliyor** — ızgarada KDS yok; bu bir üretim-boşluğunun kapanmasıdır (cutover'da kaybolan sipariş riski gitti).
- (+) Sipariş fişi ile iptal fişi **aynı yönlendirme kuralına** oturdu; FIRIN/IZGARA tutarsızlığı kapandı.
- (+) Kurye/paketleme kâğıdı **doğru yazıcıdan** (kasa) çıkıyor; mutfak fişi yalnız "ne pişecek" sorusunu yanıtlıyor.
- (+) **KVKK yüzeyi net daraldı**: telefon/adres/ödeme N adet mutfak fişinden 1 adet kasa fişine indi; ölü PII fetch'i de kalktı (m.4).
- (+) Mutfak kâğıdında para bilgisi dolaşmıyor → v3 paritesi; K3 aynı zamanda K1'in çelişki itirazını yapısal olarak imkânsız kıldı.
- (+) **Migration yok, exe yok, agent config yok, dükkan-PC teması yok** → geri alma tek `git revert` + `pm2 restart`.
- (+) Fişler sadeleşti (K7 ile net −110 satır; K3 ile bir koşul, iki tip alanı, iki SELECT kolonu, bir import eksildi).
- (−) **Kâğıt tüketimi arttı**: iki istasyonlu paket sipariş 1 yerine **3 fiş** basıyor; kalem eklemede kasa fişi **yeniden** basılıyor (K5) → paketleyicinin elinde eski kopya kalabilir, atılması operasyonel disipline bağlı.
- (−) `dine_in`'de kasa fişi oluşturmada basılmaz (bilinçli) → paket ile masa akışı bu noktada asimetrik; operasyonel olarak doğru ama açıklanması gerekiyor.
- (−) `kind='bill'` iki farklı belgeyi taşıyor → `payload->>'kind'` ile sayım ikisini karıştırır; ayrım **`meta.variant`** ile yapılır (doğrulama SQL'leri buna göre yazılır).
- (−) `kitchen-receipt.ts` `KitchenReceiptParams` içinde `customer_phone`/`delivery_address`/`delivery_note`/`planned_payment_type` **tip alanları duruyor** ama hiçbir yerde render edilmiyor (çağıranlar `null` geçiyor) → küçük anlam-borcu; v5.1 temizliği.

### Riskler

- **R1 — Kasa yazıcısı Adisyo ile paylaşımlı (KASA-2026).** Paket fişi artık her paket siparişte ve her kalem eklemede oradan çıkıyor → pilot boyunca personel karışıklığı olabilir; azaltma: `PAKET SİPARİŞ` başlığı + cutover eğitimi.
- **R2 — Kasa fişi basılmazsa paketleme bilgisiz kalır.** K14 sonrası adres/telefonun **tek kaynağı** bu fiştir (mutfak fişi artık yedek değil). Azaltma: `print_jobs` retry (Amd6 Part B) + yazıcı yönetim ekranından (Amd2) kuyruk derinliği izleme + bayat-kuyruk SQL'i.
- **R3 — Baskı arızasının görünürlüğü hâlâ zayıf** (Amd1 R1 aynen geçerli): spooler-RAW'da kâğıt-bitti/çevrimdışı `failed` üretmez → "0 failed" kanıt değildir. Paket akışı fiş sayısını artırdığı için bu kör nokta genişledi.
- **R4 — Takılı `queued` paket işi PII'yi süresiz saklar** (KVKK FLAG, `kvkk-data-inventory.md:115`): `purgePrintJobs` iş kuyruğunu retention'dan muaf tutar. Azaltma bugün operasyonel izlemedir; kalıcı çözüm v5.1 izleme listesindedir.
- **R5 — Paket siparişte üç kâğıt akışı** + K7 ile istasyon etiketi de olmadığı için fişin hangi istasyona ait olduğu **yalnız fiziksel yazıcıdan** anlaşılır. Ürün sahibi bunu kâğıda bakarak seçti; yerleşim değişirse (iki yazıcı yan yana gelirse) karar yeniden değerlendirilmelidir.
- **R6 — Orphan kalıntı:** `enqueue-kitchen-job.ts:225` `const isSplit = groupCount > 1;` #416 geri almasından arta kaldı ve kullanılmıyor (`noUnusedLocals` açık olmadığı için sessiz geçiyor). Zararsız ama silinmeli — v5.1 izleme.

### Kapsam kilidi — v5.0'da NE YOK (K12, açık liste)

(1) Teslimde (`delivered`) otomatik kasa fişi (v3 `receipt_takeaway_complete`) → v5.1; (2) otomatik-basım aç/kapa ayarı (v3'ün yazıcı-başına `autoPrint` anahtarları) → v5.1, v5.0'da davranış **sabit**; (3) `dine_in` siparişte oluşturmada otomatik kasa fişi → **YOK** (masa hesabı ödemede basılır); (4) iptal fişinde istasyon etiketi → **YOK** (K7 ile konu tümden kapandı); (5) ayrı fiziksel paket-etiketi yazıcısı → **YOK**; (6) fişte barkod/QR/paket numarası → **YOK**; (7) yeni `PrintJobKind` değeri → **YOK** (`kind='bill'` + `meta.variant`); (8) istasyona göre KDS filtreleme → **YOK** (Amd1 K3); (9) paket fişi kopya sayısı ayarı → **YOK**; (10) paket fişi için elle "yeniden bas" düğmesi → **YOK** (mevcut manuel "Yazdır" adisyon fişi basar).

**v5.1'e taşınan izleme (gate'in ORTA/DÜŞÜK bulguları — bilinçli olarak v5.0'da yapılmadı):**
1. **Paket fişi için audit kaydı YOK** — `enqueuePackingJob` `audit_logs`'a hiçbir şey yazmıyor; "fiş basıldı mı, kim tetikledi" sorusu yalnız `print_jobs.meta.actorUserId` ile cevaplanıyor (30 gün sonra ttl-cleanup ile gidiyor). Diğer enqueue helper'ları da yazmıyor → tutarlı ama eksik.
2. **Bayat `queued` packing job'ı `cancelled`'a çekme YOK** — sipariş değişince (K5 yeniden basım) eski iş kuyrukta kalıyor; yazıcı geç açılırsa **iki kâğıt** çıkar (biri bayat). Aynı madde KVKK FLAG'ı ile de kesişiyor (R4).
3. **`packing-receipt.test.ts` YOK** — `bill-receipt.test.ts` / `kitchen-receipt.test.ts` / `cancel-receipt.test.ts` emsalindeki **raster zarfı** birim testi (`ESC @` ilk baytlar · `GS v 0` alt-dizisi · buzzer · CUT) yeni şablon için yazılmadı; kapsam bugün yalnız entegrasyon seviyesinde (`kitchen-station-split.test.ts`).
4. `KitchenReceiptParams`'taki ölü PII tip alanları + `isSplit` orphan'ı (R6) temizliği.

### Definition of Done

**Kod**
- [x] `enqueue-kitchen-job.ts`: `dine_in` koşulu **silindi**, `resolveItemStations` koşulsuz (K1); yorum bloğu K4b gerekçesinden arındırılıp Amd3 K1'e referanslandı.
- [x] `enqueue-kitchen-job.ts`: `order_items.total_cents` + `orders.total_cents` SELECT'ten düştü (K3); `delivery_address_snapshot`/`delivery_note`/`planned_payment_type` **ve `customer_phones` sorgusu** düştü (K14 — ölü PII fetch).
- [x] `kitchen-receipt.ts`: kalem satırı boş tutar kolonuna döndü, `TUTAR` silindi, `moneyDigits` import'u kaldırıldı (K3); `moneyDigits`/`itemRow` helper'ları **kaldı** (bill + packing tüketiyor).
- [x] `kitchen-receipt.ts`: Telefon/Adres/Tarif/Ödeme render'ı kaldırıldı, `Müşteri` kaldı (K14).
- [x] `kitchen-receipt.ts`: istasyon etiketi + parça göstergesi **tümden kaldırıldı** (K7; `stationLabelTr`/`STATION_LABELS_TR` orphan zinciri dahil, net −110 satır) — **Amd1 K16 düştü**.
- [x] **YENİ** `templates/packing-receipt.ts` — saf render, `PAKET SİPARİŞ` başlığı, fiyatlı + tam-PII, kasa kuyruk davranışı (K4/K13).
- [x] **YENİ** `enqueue-packing-job.ts` — tek-fetch otoritesi, `kind:'bill'` + `meta.variant:'packing'`, **meta'da PII yok** (K4/K6); adres yedeği (K4.1); ikram kuralı (K4.2); iptal edilmiş kalemler hariç.
- [x] `orders.ts`: takeaway POST'ta guard-dışı koşulsuz çağrı + PATCH items'ta `!== 'dine_in'` yeniden basım; ikisi de `try/catch`+logger best-effort (K5).
- [x] `packages/db/` · `packages/shared-types/` · `apps/print-agent/` · `apps/web/` · `apps/mobile/` · `enqueue-cancel-job.ts` · `enqueue-bill-job.ts` · `resolve-item-stations.ts` **DOKUNULMADI** (K10/K11).
- [x] `any` yok, TS strict + ESLint temiz. **Kalıntı:** `isSplit` orphan'ı (R6) — v5.1.

**Test**
- [x] `kitchen-station-split.test.ts` (**YENİ**, 7 test): paket iki istasyona bölünür (K4b geri alma; fix'siz-kırmızı kanıtlı) · masa regresyonu · paket fişi `kind='bill'`+`meta.variant='packing'` · **meta PII taşımaz** · adres seçilmemişse **kayıtlı adres** basılır (K4.1) · kalemsiz siparişte fiş **basılmaz** (`false`) · tek istasyonlu pakette **tek** job.
- [x] Mevcut `kitchen-receipt` / `bill-receipt` / `cancel-receipt` testleri güncellendi ve yeşil; **api suite 846/846**.
- [ ] `packing-receipt.test.ts` raster-zarfı birim testi — **YAZILMADI**, v5.1 izleme (yukarıda madde 3).

**Gate'ler**
- [x] `security-reviewer` — 3 YÜKSEK bulgu (ölü PII fetch · KVKK envanteri · `is_comped`) **kapatıldı**; ORTA/DÜŞÜK üç bulgu v5.1 izlemeye alındı.
- [x] `db-migration-guard` **GEREKMEDİ** — migration yok (K11), `packages/db` diff boş.
- [x] `docs/compliance/kvkk-data-inventory.md` güncellendi: 2 envanter satırı + 2 FLAG (K14.1).
- [x] Fiş kâğıdı çıktısı ürün sahibi tarafından Türkçe/hizalama/okunabilirlik açısından gözden geçirildi (K7 geri alması bu turda doğdu).

**Fiziksel doğrulama [USER] — prod, kâğıt üstünde (2026-07-21)**
- [x] Paket siparişte **istasyon bölünmesi** kâğıtta doğrulandı (FIRIN + IZGARA ayrı fiş).
- [x] **Kasa paket fişi** kâğıtta doğrulandı (`PAKET SİPARİŞ` başlığı, müşteri/telefon/adres/ödeme + tutarlar).
- [x] **Adres satırı** (K4.1 yedek yolu) kâğıtta doğrulandı.
- [x] Mutfak fişinde tutar/telefon/adres **YOK**, istasyon etiketi **YOK**; masa fişi regresyonsuz.
- [x] Prod deploy edildi (`275250a`); migration/exe/agent teması olmadığı doğrulandı.

**Belgeleme**
- [x] ADR `decisions.md`'ye işlendi; **Amd1 K4b "SUPERSEDED by Amd3 K1"**, **Amd1 K16 "REVERTED by Amd3 K7"** notları düşülmeli.
- [ ] `docs/ops/` runbook: paket siparişte beklenen kâğıt sayısı + `meta.variant` ile bill/packing ayrımı doğrulama SQL'i — **açık borç**.
- [ ] `scratchpad.md`: v5.1 izleme listesinin 4 maddesi chip olarak düşülmeli.

<!-- ADR-032 Amendment 3 ACCEPTED (2026-07-21) — PAKET SİPARİŞ FİŞ AKIŞI: SEVK-EDİLDİ+KÂĞITTA-DOĞRULANDI (Dilim-A+B TAMAMI aynı gün; PR-#415-Dilim-A(K1+K3) · #416-K7-GERİ-ALMA · #417-Dilim-B(K4+K5+K6+K13+K14) · #418-K4.1-adres-yedeği; main+prod `275250a`, devir `0ce8d28`/#419; api-846/846; MİGRASYON-YOK-head-049-sabit; exe/agent/config/enum-DOKUNULMADI). TETİK: Amd1-masa-bölünmesi-prod'da-doğrulandı→ürün-sahibi-PAKET-sipariş-girdi-3-şikâyet: (1)kasadan-fiş-çıkmadı (2)kategori→yazıcı-ataması-pakette-çalışmıyor (3)ızgara-ürünü-FIRIN'dan-çıktı-IZGARA'dan-HİÇ. KÖK-NEDEN(2+3)=Amd1-K4b'nin-bilinçli-`order_type==='dine_in'`-koşulu; iki-dayanağı-da-yanlışlandı(ürün-sahibi-paket-için-de-istedi + mutfakta-tutar-istemiyor); ağırlaştırıcı-IZGARADA-KDS-YOK→kalemler-hiçbir-kâğıtta-hiçbir-ekranda-YOKTU=cutover'da-kaybolan-sipariş. KÖK-NEDEN(1)=eksik-değil-HİÇ-YAPILMAMIŞ (enqueueBillJob yalnız manuel-Yazdır+ödeme; paket-ödemesi-takeaway-stage-tx-içinde). GİZLİ-CANLI-TUTARSIZLIK: enqueue-cancel-job:131 bölünmeyi ZATEN-koşulsuz-yapıyordu→sipariş-fişi-FIRIN-iptal-fişi-IZGARA. V3-REF(kendi-cümlelerimle): bölünme-order_type'a-bakmıyordu · mutfak-fişinde-FİYAT-YOKTU · üretim-emri-vs-paketleme-kâğıdı-AYRI-şablonlardı→üç-talep-de-KAPATILMAMIŞ-V3-PARİTESİ. KARARLAR: K1-bölünme-TÜM-türlere(K4b-GERİ-ALINDI;koşul-SİLİNDİ;K3-ÖN-KOŞUL-aynı-PR;bölünmenin-enqueue-testi-hiç-yokmuş→kitchen-station-split.test.ts-fix'siz-kırmızı). K2-Layout-A/B-seçimi-DEĞİŞMEZ(bölünme⊥yerleşim). K3-LayoutB'den-FİYAT+TUTAR-TAMAMEN-KALKTI(itemRow-boş-tutar-kolonu;ürün-sahibi:"paket-veya-masa-farketmeksizin-gerek-yok";LayoutA-zaten-fiyatsızdı;ölü-param+SELECT+import-düştü AMA moneyDigits/itemRow-helper'ları-KALDI-bill+packing-tüketiyor). K4-YENİ-packing-receipt.ts(saf-render;PAKET-SİPARİŞ-başlığı;fiyatlı+tam-PII;kasa-KESİCİSİ-var→KITCHEN_TAIL_FEED-YOK)+kind='bill'+meta.variant='packing'→YENİ-ENUM-DEĞERİ-YOK-agent/exe/config-TEMASSIZ. K4.1-ADRES-YEDEK-YOLU(#418): delivery_address_snapshot yalnız-customerAddressId-geçilirse-doluyor→kasiyer-adres-seçmeden-girince-adres-satırı-HİÇ-ÇIKMIYORDU; snapshot-öncelikli-boşsa-müşterinin-KAYITLI-adresi(is_default-DESC)+formatAddressSnapshot-ile-BİREBİR-biçim. K4.2-İKRAM(is_comped)-GATE-YÜKSEK: ikram-orders.total_cents'e-GİRMİYOR-ama-fişte-tam-tutarla-basılıyordu→satırlar-TUTAR'ı-tutmuyor-kuryenin-tahsili-kâğıtla-çelişiyordu→ad+" (İKRAM)"+satır-tutarı-0. K5-TERSİNE-DÖNDÜ(ürün-sahibi-taslağı-revize-etti): tetik=OLUŞTURMA **VE** KALEM-EKLEME(PATCH-items,order_type!=='dine_in'→fiş-GÜNCEL-HÂLİYLE-YENİDEN-BASILIR); taslak-"iki-kâğıt-karışır"-diye-REDDEDİYORDU→ürün-sahibi:kâğıt-BAYATLAMASIN(kurye/kasiyer-son-hâli-görsün), eski-kopyanın-atılması-operasyonel-disiplin; oluşturma-çağrısı-kitchenItems-guard'ının-DIŞINDA-koşulsuz(yalnız-içecekli-paket-de-fiş-alır); İKİSİ-DE-best-effort-try/catch→201/200-bozulmaz; delivered'da-BASILMAZ. K6-tek-fetch-otoritesi(orderId+tenantId+actorUserId;cancelled-kalemler-hariç);meta-PII-SAFE(ADR-024). K7-GERİ-ALINDI(#416)+**Amd1-K16-TÜMDEN-DÜŞTÜ**: taslak-K16'yı-LayoutB'ye-açıyordu-UYGULANDI-KÂĞIDA-BASILDI-ürün-sahibi-KALDIRTTI; K16-gerekçesi-"iki-fiş-yan-yana-gelirse-çift-sipariş-sanılır"-bu-dükkânda-GEÇERSİZ(ayrı-istasyon-ayrı-yazıcı-her-aşçı-yalnız-kendi-fişini-görür)→ARTIK-HİÇBİR-FİŞTE-istasyon-etiketi/parça-göstergesi-YOK; stationLabelTr+STATION_LABELS_TR-orphan-zinciri-net−110-satır. K8-DÜRÜST: tek-istasyon-pakette-job-sayısı/kind/groupIndex-AYNI-ama-İÇERİK-değişti+YENİ-kâğıt-eklendi. K9-delivery-koşul-silindiği-için-otomatik-kapsanır-AYRI-DAL-YAZILMADI(ölü-kod). K10-enqueue-cancel-job-DEĞİŞMEDİ-zaten-doğruydu→iki-yol-HİZALANDI. K11-MİGRASYON-YOK(print_station-048'de;payload-şeması+enum-değişmedi;packages/db-diff-BOŞ;deploy=git-push-prod+pm2;geri-alma=tek-revert). K12→kapsam-kilidi-bölümü. K13-fiş-metinleri-Türkçe-SABİT(fiş-i18n'e-bağlı-değil);YENİ-UI-METNİ-YOK→tr.json-DOKUNULMADI. K14-LayoutB'de-YALNIZ-MÜŞTERİ-ADI(Telefon/Adres/Tarif/Ödeme-render'dan-SİLİNDİ;KVKK-m.4-minimizasyon-bölünmeyle-N×-çoğalacaktı+ad-paketlemede-eşleştirme-anahtarı+adres/telefon-KURYENİN-işi-ve-artık-ayrı-kâğıt-var)+GATE-YÜKSEK-ÖLÜ-PII-FETCH-KALDIRILDI(render-kalkmıştı-ama-enqueue-hâlâ-adres/tarif/ödeme-SELECT-ediyor-VE-HER-MUTFAK-FİŞİ-İÇİN-customer_phones-sorgusu-atıyordu;artık-yalnız-order_type+customer_id;gerekçe-kodda:meta'ya-...order-spread-edilse-PII-sessizce-sızardı);K14-K4-ile-AYNI-SÜRÜMDE-gitti(#417-ayrılsa-adres-hiçbir-kâğıtta-kalmazdı). K14.1-GATE-YÜKSEK-KVKK-ENVANTERİ-GÜNCELLENDİ(kvkk-data-inventory.md:106-107-iki-satır+:115/:117-iki-FLAG:kasa-paket-fişi-YENİ-FİZİKSEL-PII-KANALI-KASA-2026-Adisyo-paylaşımlı-basılı-fiş-imhası-operasyonel + takılı-queued/printing/retry-purgePrintJobs'tan-MUAF→PII-SÜRESİZ). K15-NFR-enqueue≤3(+1-PATCH)-tx-dışı-sıralı;POST/orders-takeaway-p95≤800ms;aşılırsa-fire-and-forget-v5.1. RED-EDİLENLER: enqueueBillJob'u-sipariş-anında-çağır(adisyon-fişi-bilinçli-PII-SAFE+ödeme-dökümü/Kalan-satırı-sipariş-anında-anlamsız+her-ödeme-fişine-PII-taşırdı) · show_prices-bayrağı(K3'ün-YAPISAL-güvencesini-boolean'a-indirger-ters-geçilirse-mutfağa-fiyat-gider-kimse-fark-etmez) · ayrı-fiziksel-paket-etiketi-yazıcısı(4.yazıcı+agent) · yeni-'packing'-kind-değeri(exe-rebuild+cutover-riski) · K16'yı-LayoutB'ye-açmak(UYGULANDI-sonra-KÂĞITTA-REDDEDİLDİ) · kalem-eklemede-BASMAMA(ürün-sahibi-reddetti) · delivery-için-"her-ihtimale-karşı"-dal. SONUÇLAR:(+)ızgaracı-paketi-GÖRÜYOR(+)sipariş/iptal-aynı-kurala-oturdu(+)kurye-kâğıdı-DOĞRU-yazıcıdan(+)KVKK-yüzeyi-daraldı(N-mutfak-fişi→1-kasa-fişi+ölü-fetch-kalktı)(+)mutfakta-para-yok=v3-paritesi(+)migration/exe/dükkan-PC-TEMASSIZ→revert-dakikalar(−)kâğıt-tüketimi-arttı-1→3+kalem-eklemede-reprint→ELDEKİ-ESKİ-KOPYA-operasyonel-disipline-bağlı(−)dine_in-asimetrisi(−)kind='bill'-iki-belge-taşıyor→sayım-meta.variant-ile(−)KitchenReceiptParams'ta-ölü-PII-tip-alanları-duruyor. RİSKLER: R1-kasa-yazıcısı-Adisyo-paylaşımlı-artık-her-pakette+her-kalem-eklemede-basıyor · R2-kasa-fişi-basmazsa-adres/telefonun-TEK-KAYNAĞI-o(mutfak-fişi-artık-yedek-DEĞİL) · R3-baskı-arızası-görünürlüğü-zayıf(spooler-kâğıt-bitti-failed-üretmez;"0-failed"-kanıt-değil;fiş-sayısı-arttı→kör-nokta-genişledi) · R4-takılı-queued-paket-işi-PII'yi-SÜRESİZ-saklar(KVKK-FLAG) · R5-K7-sonrası-fişin-istasyonu-YALNIZ-fiziksel-yazıcıdan-anlaşılır→yerleşim-değişirse-karar-yeniden-değerlendirilmeli · R6-orphan-isSplit(enqueue-kitchen-job.ts:225;noUnusedLocals-kapalı-sessiz-geçiyor). KAPSAM-KİLİDİ-v5.0'da-YOK: delivered-kasa-fişi · autoPrint-aç/kapa-ayarı · dine_in-oluşturmada-kasa-fişi · iptal-fişinde-istasyon-etiketi(K7-ile-konu-tümden-kapandı) · ayrı-paket-etiketi-yazıcısı · barkod/QR · yeni-kind-değeri · istasyon-bazlı-KDS · kopya-sayısı-ayarı · paket-fişi-elle-yeniden-bas-düğmesi. **V5.1-İZLEME(gate'in-ORTA/DÜŞÜK-bulguları,bilinçli-ertelendi):** (1)paket-fişi-AUDİT-KAYDI-YOK(enqueuePackingJob-audit_logs'a-yazmıyor;iz-yalnız-print_jobs.meta-30-gün) (2)bayat-queued-packing-job'ı-cancelled'a-ÇEKME-YOK(K5-reprint-sonrası-eski-iş-kuyrukta;yazıcı-geç-açılırsa-İKİ-KÂĞIT;R4-ile-kesişir) (3)packing-receipt.test.ts-YOK(raster-zarfı-birim-testi-yazılmadı;kapsam-yalnız-entegrasyon-kitchen-station-split.test.ts) (4)ölü-PII-tip-alanları+isSplit-orphan-temizliği. DoD-KAPANAN: kod-tümü✅ · 7-yeni-entegrasyon-testi+846/846✅ · security-gate-3-YÜKSEK-kapatıldı✅ · KVKK-envanteri✅ · migration-guard-gerekmedi✅ · **FİZİKSEL-KÂĞIT-DOĞRULAMASI✅✅**(paket-bölünmesi+kasa-paket-fişi+adres-satırı;mutfak-fişinde-tutar/telefon/adres/istasyon-etiketi-YOK;masa-regresyonsuz;prod-deploy-275250a). DoD-AÇIK: packing-receipt-birim-testi · docs/ops-runbook(beklenen-kâğıt-sayısı+meta.variant-doğrulama-SQL'i) · scratchpad-4-chip · Amd1-K4b'ye-"SUPERSEDED-by-Amd3-K1"+Amd1-K16'ya-"REVERTED-by-Amd3-K7"-notu. -->

---

## ADR-032 Amendment 3 — S103 Düzeltmesi: Mutfak Fişi YALNIZ O Turda Gönderilen Kalemleri İçerir

- **Durum**: Accepted (2026-07-22) — canlı bug düzeltmesi
- **İlişki**: Amd3 **K5** (kasa paket fişi kalem eklemede yeniden basılır) · Amd1 (istasyon bölünmesi) · ADR-020 K2 (`sent` geçişi)

**Canlı bug (ürün sahibi, 22 Tem):** paket siparişte ızgara kalemi yanlış girildi; düzeltilip güncellenince **hem ızgaradan hem FIRINDAN yeniden fiş çıktı** — oysa fırın tarafında hiçbir değişiklik yoktu. Prod kanıtı (`print_jobs`, sipariş `fc896012`): `14:28:26` kitchen+grill+bill → `14:28:39` grill (item-cancel) → `14:28:50` kitchen(**itemCount 1**)+grill+bill. Fırın **aynı kalemi ikinci kez** bastı; aşçı için bu "yeni sipariş" demek = **çift pişirme riski**.

**Kök neden:** `enqueueKitchenJob` kalemleri yalnız `status='sent'` ile filtreliyordu. `sent` **kalıcı** bir durumdur → siparişe sonradan kalem eklendiğinde önceki kalemler de kümede kalıyor ve istasyonlara yeniden bölünüp basılıyordu. **Paket siparişe özel değildi**; aynı sorgu masa siparişlerinde de çalışıyordu.

- **K17 — Mutfak fişi = O TURDA gönderilen kalemler.** `KitchenJobOrderContext.itemIds` **zorunlu** alan oldu; enqueue `id IN itemIds` ile filtreler. `status='sent'` koşulu **da** kalır (iki koşul birbirinin emniyet ağı: caller sent yapmayı atlarsa kalem yanlışlıkla basılmaz).
- **K18 — K5 ile karıştırılmamalı.** Kasa **paket** fişinin (`variant='packing'`) kalem eklemede **güncel hâliyle yeniden basılması** ürün sahibi kararıdır ve **geçerlidir** (kurye/kasiyer bayat kâğıt görmesin). Mutfak fişi için böyle bir karar **hiç alınmamıştı** — oradaki tekrar basım bug'dı. İki fişin kuralı bilinçli olarak **farklıdır**.
- **K19 — Koruma tip düzeyinde.** `itemIds` opsiyonel değil zorunlu; yeni bir çağıran eklenirse derleyici hatırlatır. Bu düzeltme mevcut üç çağıranın hepsinde zaten elde olan listeyi geçirmekten ibarettir (yeni sorgu yok).

**Doğrulama:** `kitchen-station-split.test.ts`'e regresyon testi eklendi (ata → yeni kalem → yalnız yeni istasyon basar). Fix'siz **kırmızı**: `expected ['grill','grill','kitchen','kitchen'] to deeply equal ['grill','grill','kitchen']`. Fix ile 8/8 yeşil. Migration yok, agent/exe dokunulmadı.

---

## ADR-032 Amendment 4 — Yazdır Butonunda Hedef Yazıcı Seçimi (`print_jobs.target_agent_id`; içerik-tipi ile fiziksel-yönlendirme ayrışır)

- **Durum**: **Accepted** (2026-08-14). İki kilit karar (yazıcı listesi kapsamı · offline gösterimi) ürün sahibi İlhan tarafından AskUserQuestion ile **onaylandı**; geri kalan dört teknik karar (hedefleme mekanizması · RBAC · API sözleşmesi · migration şeması) architect yargısıdır ve **bağlayıcıdır** — implementer tahmin yapmadan uygulayabilir.
- **Tarih**: 2026-08-14
- **Numara notu**: Bu dosyada **iki ayrı "ADR-032 Amendment 3"** gövdesi vardır (`decisions.md:13773` paket fiş akışı · `decisions.md:14096` mutfak fişi tur-kapsamı). Çakışma geriye dönük düzeltilmez (ADR-037 numara-boşluğu emsali); bu metin **Amendment 4**'tür.
- **İlişki**: **ADR-032** (Design B — `payload.kind` + agent `?kind=` claim filtresi) genişletmesi · **ADR-032 Amd1** (mutfak istasyon yönlendirmesi, `categories.print_station`, `kind: kitchen_firin|kitchen_izgara`) · **ADR-032 Amd2** (yazıcı yönetim ekranı, `PrinterStatusSchema`, `GET /printers` admin-only, K1 "yazıcı = agent", K10 durum eşikleri) · **ADR-004 §5** (1 agent = 1 yazıcı) · **ADR-004 Amd9** (sunucu-taraflı raster render) · **ADR-004 Amd13** (`print_jobs.last_error`, Migration 051) · **ADR-027** (`POST /orders/:id/print-bill`, Faz A) · **ADR-032 Amd3** (paket fişi → `enqueuePackingJob`) · **ADR-014 Amd2** (mobil hızlı öde kasa fişini daima basar) · **ADR-034** (RBAC tek mekanizma: `authorize`) · **ADR-003 §9.5c** (forward-only migration) · **ADR-006** (hata zarfı). Dersler: [[feedback_adr_sibling_drift]] · [[feedback_transient_ui_live_verification]] · [[feedback_ts_generated_vs_db_constraint]].

---

### Bağlam

**Ürün sahibi talebi (birebir, 2026-08-14):** *"Bu ekrandaki ve paket sipariş ekranındaki yazdırma butonunun işlevi genişlemeli. Bundan sonra kullanıcı bu butona tıkladığında hangi yazıcıdan çıkartmak istediği sorulmalı yazdırmanın."*

**Bugünkü davranış (kod-doğrulanmış).** `apps/web/.../OrderScreenHeader.tsx` (dine_in + takeaway ortak) ve `TakeawayOrderCard.tsx` 3-nokta menüsündeki "Yazdır" butonları **aynı** ucu çağırır: `POST /orders/:id/print-bill` (`apps/api/src/routes/orders.ts:813`, `authorize(['admin','cashier','waiter'])`). Uç `order_type`'a göre `enqueueBillJob` (dine_in) veya `enqueuePackingJob` (takeaway) çağırır; her ikisi de `payload.kind` **sabit** yazar. İş, o kind'ı `?kind=` ile beyan eden **herhangi bir** agent tarafından çekilir (`apps/api/src/routes/print-jobs.ts:300` — `payload->>'kind' = ANY(kinds)`). Kullanıcının hedef üzerinde **hiçbir kontrolü yoktur**.

**Neden şimdi.** Cutover sonrası dükkanda üç fiziksel yazıcı var (Fırın · Izgara · Kasa). Kasa yazıcısı kağıtsız/arızalı/meşgulken **adisyon hiç basılamıyor** — tek nokta arıza. Salonda ayakta duran iki mutfak yazıcısı varken müşteriyi bekletmek operasyonel olarak savunulamaz. Ürün sahibi bu yüzden liste kapsamını bilinçli olarak **kayıtlı TÜM yazıcılar** olarak belirledi.

**Kapsam kilidi (CLAUDE.md 6. direktif) — açıkça beyan.** *"v3'te var mıydı?"* → **HAYIR.** v3'te yazdırma hedefi `printers`/`printer_routing` tablolarıyla **sabit yapılandırılmıştı**; kullanıcıya tıklama anında sorulmuyordu. *"v5.0 MVP listesinde mi?"* → **HAYIR.** Dolayısıyla bu **bilinçli bir kapsam büyümesidir** ve bu Amendment onun gerekçesidir: (a) ürün sahibinin doğrudan, açık talebi; (b) çözdüğü sorun operasyonel bir SPOF'tur, "güzel olur" değil; (c) maliyeti dar — **bir nullable kolon + bir dar okuma ucu + bir modal**; mevcut kuyruk/claim/render mimarisi ve mutfak istasyon yönlendirmesi **hiç değişmez**. Sessiz büyüme değildir; kaydedilmiştir.

---

### ⭐ Ürün sahibi kararları (2026-08-14) — BAĞLAYICI

| # | Çatal | KARAR | Etki |
|---|---|---|---|
| S1 | Seçim listesinin kapsamı | **Kayıtlı TÜM yazıcılar** (Fırın · Izgara · Kasa) — yalnız `bill` beyan edenlerle sınırlı DEĞİL | K1 (kind filtresi hedefte **bypass** edilir) · K2 · K6 |
| S2 | Çevrimdışı yazıcı gösterimi | **Durum rozeti GÖSTERİLİR** (Çevrimiçi / Gecikmeli / Çevrimdışı) | K2 (projeksiyon `status` taşır) · K6 |

> S1'in teknik sonucu küçümsenmemelidir: "Izgara yazıcısından adisyon bastır" demek, `kind='bill'` bir işin `jobKinds=['kitchen_izgara']` beyan eden bir agent'a gitmesi demektir. Mevcut claim filtresi bunu **engeller**. Bu yüzden hedefleme, kind filtresini **aşmak** zorundadır (K1.3). Kararın maliyeti burada ödenir.

---

### Kararlar (K1–K8)

#### K1 — Hedefleme mekanizması: `print_jobs.target_agent_id` (yeni nullable kolon). `kind` enum'u GENİŞLETİLMEZ.

**K1.1 — Karar.** `print_jobs` tablosuna `target_agent_id UUID NULL REFERENCES agents(id) ON DELETE SET NULL` eklenir. `NULL` = "hedef belirtilmemiş" = **bugünkü davranış, bit-bit**. Dolu = "yalnız bu yazıcı bu işi çekebilir".

**K1.2 — Gerekçe: iki kaygı ayrışır.** Bugün `payload.kind` **ikili görev** yapıyor: (a) *içerik tipi* — şablon seçimi, raster yerleşimi (Amd9), buzzer profili (ADR-004 Amd8/Amd12), ikon (Amd10), codepage (Amd3), PII politikası (ADR-032 Amd3 K14); (b) *fiziksel adres* — hangi agent çekebilir. Mutfak istasyonlarında bu birleşme **doğru** çünkü orada içerik ile hedef gerçekten eş-anlamlıdır (fırın fişi fırında basılır). Adisyon fişinde ise **eş-anlamlı değildir**: içerik her zaman "adisyon"dur, hedef ise kullanıcının o anki kararıdır. Kolon, (b)'yi (a)'dan ayırır.

**K1.3 — Claim yüklemi (BAĞLAYICI, birebir semantik).** `GET /print/v1/jobs/next` içindeki mevcut kind filtresi (`print-jobs.ts:300`) şu **tek** yüklemle değiştirilir; status-OR bloğu, `ORDER BY (status='printing'), created_at`, `FOR UPDATE SKIP LOCKED`, reclaim ve retry dalları **DEĞİŞMEZ**:

```
AND (
  target_agent_id = <claim eden agent id>
  OR (
    target_agent_id IS NULL
    AND (<kinds>::text[] IS NULL OR payload->>'kind' = ANY(<kinds>::text[]))
  )
)
```

- **Açık hedef, kind filtresini EZER** (S1'in zorunlu sonucu): Izgara agent'ı `kitchen_izgara` beyan etse bile, kendisine hedeflenmiş `kind='bill'` işini çeker. Gerekçe: `?kind=` bir *yapılandırma tercihi*dir, açık kullanıcı talimatı ondan üstündür. Aksi halde S1 fiilen çalışmaz — iş sonsuza dek kuyrukta kalır.
- **Hedefli iş, hedefi dışındaki hiçbir agent'a GİTMEZ** — reclaim dahil. Yani hedef yazıcı çevrimdışıysa iş **bekler**; başka bir yazıcı "kurtarmaz". Sessizce yanlış yazıcıdan çıkan fiş, geç çıkan fişten kötüdür.
- **Agent kimliği zorunlu:** `req.agentId` bu kod tabanında `undefined` olabilen bir alandır (`print-jobs.ts:262`). Implementer, `undefined` durumunda yüklemin **yalnız `target_agent_id IS NULL` dalını** üretmesini garanti eder (hedefli iş asla kimliksiz bir çağrıya verilmez). Bu bir güvenlik yüklemidir, iyimser cast ile geçilemez.

**K1.4 — Mutfak yönlendirmesi HİÇ DEĞİŞMEZ.** `enqueue-kitchen-job.ts` üretilen işlerde `target_agent_id` **her zaman NULL** bırakır. Amd1'in istasyon mantığı (`categories.print_station` → `kind: group.station`) aynen çalışır, tek satır kod değişmeden. Geriye dönük uyumluluk kolonun varsayılan NULL olmasıyla **yapısal olarak** garanti altındadır.

**K1.5 — Print Agent binary'si DEĞİŞMEZ.** `register`/`refresh`/`jobs/next`/`jobs/:id/result` imzaları, `payload` şekli, `?kind=` semantiği aynı kalır; agent yeni bir alan **görmez**. Kurulu exe/MSI'ye dokunulmaz, cutover gerekmez ([[feedback_print_agent_new_transport_cutover_deploy]] tuzağı bu işte **yok**).

**Reddedilen (A) — `kind` enum'unu genişletmek (`bill_kasa` / `bill_izgara` / `bill_firin`).** ❌ REDDEDİLDİ:
1. **Kombinatoryel patlama:** N içerik-tipi × M yazıcı = N×M enum değeri. `PrintJobKindSchema` kapalı bir enum'dur; yeni yazıcı eklemek **kod + enum + migration** demek olurdu.
2. **Şablon seçimi kırılır:** renderer, buzzer, ikon, codepage ve PII politikası `kind`'a bakar. `bill_izgara` için her karar noktasına "aslında bu bir bill" eşlemesi eklenmesi gerekir — beş ayrı yerde, beşi de sessizce unutulabilir ([[feedback_adr_sibling_drift]] tam olarak bu).
3. **Dükkan PC'sine dokunmayı zorunlu kılar:** hedefin çalışması için Izgara agent'ının config `jobKinds`'ine `bill_izgara` **elle** eklenmesi gerekir → her yeni hedef kombinasyonu için RustDesk seansı + servis restart. Kabul edilemez.
4. **Amd2'nin teşhis yüzeyini bozar:** `declaredKinds` / `orphanKinds` / `queueDepths` hesapları kind kümesinin dar ve anlamlı kalmasına dayanır.

**Reddedilen (B) — Agent'ı sunucu-otoriter role terfi ettirmek (ADR-032 Design A).** ❌ REDDEDİLDİ — Amd2 K2 bunu v5.1'e bıraktı; bu iş onu tetiklemez. `declared_kinds` **gözlem** olarak kalır.

**Reddedilen (C) — `payload` JSONB içine `targetAgentId` gömmek (migration'sız).** ❌ REDDEDİLDİ — claim yüklemi `payload->>'targetAgentId'` üzerinde çalışırdı: FK yok (silinmiş/uydurma agent id'si sessizce yetim iş üretir), tip yok, index'lenemez, `generated.ts` tipine yansımaz. Yönlendirme **şema-seviyesi bir kavramdır**, serbest payload'a gömülmez.

#### K2 — RBAC: yeni dar uç `GET /printers/available`. Mevcut `GET /printers` GENİŞLETİLMEZ.

**K2.1 — Sorun.** "Yazdır" `['admin','cashier','waiter']` yetkisiyle çalışır; `GET /printers` ise Amd2 K11 gereği `['admin']`. Kasiyer/garson bugün yazıcı listesini **göremez**.

**K2.2 — Karar.** Yeni uç: `GET /printers/available`, `authenticate(accessSecret)` + `authorize(['admin','cashier','waiter'])`. Projeksiyon **yalnız**:

```ts
export const AvailablePrinterSchema = z.object({
  id: z.string().uuid(),              // = agents.id (UI'da "yazıcı"; "agent" kelimesi kullanıcıya GÖSTERİLMEZ — Amd2 K1)
  displayName: z.string(),           // display_name ?? device_fingerprint kısaltması (sunucuda çözülür)
  status: PrinterStatusSchema,       // Amd2 K10 eşikleri, YENİDEN HESAPLANMAZ — aynı yardımcı fonksiyon
  isBillPrinter: z.boolean(),        // declared_kinds içinde 'bill' var mı → sıralama + "Kasa yazıcısı" ipucu
});
export const AvailablePrintersResponseSchema = z.object({
  data: z.object({ printers: z.array(AvailablePrinterSchema) }),
});
```

- **Dışarıda kalan alanlar (bilinçli):** `deviceFingerprint` (cihaz envanteri), `declaredKinds` (ham yapılandırma), `queueDepths` / `failed` (ops teşhisi), `orphanKinds`, `revokedAt`, `filterless`, `assignedCategoryCount`. Kasiyerin karar vermek için ihtiyacı **ad + durum**dur; gerisi yönetim ekranının işidir (KVKK/veri-minimizasyonu refleksi burada da geçerli: rol ne kadar genişse yüzey o kadar dar).
- **Filtre:** `revoked_at IS NULL` olanlar döner (devre dışı yazıcı basamaz, listede yer almaz). `status='pending'` (hiç register olmamış) yazıcılar **döner** — dürüstlük; kullanıcı neden çalışmadığını görsün.
- **Sıralama (sunucuda, deterministik):** `isBillPrinter DESC`, sonra `status` rütbesi (`online` → `delayed` → `offline` → `pending`), sonra `displayName` (Türkçe collation). İstemci yeniden sıralamaz.
- **Yol çakışması uyarısı:** `/printers/available` rotası, `/printers/:id` ailesinden **ÖNCE** mount edilmelidir; aksi halde `validateParams(idParamSchema)` `"available"` string'ini UUID sanıp 400 döndürür.

**K2.3 — Yeni yetki anahtarı AÇILMAZ.** Uç, `POST /orders/:id/print-bill` ile **aynı** yetki kümesine bağlanır → `rbac-parity.test.ts`'te `['admin','cashier','waiter'] == matris('print.bill')` olarak assert edilir. `printer.settings` **admin-only kalır** (Amd2 K11 kırılmaz). ADR-034'ün "tek mekanizma: `authorize`" ilkesi korunur.

**K2.4 — Audit YAZILMAZ.** Yazıcı listesini okumak denetlenebilir bir olay değildir; kapalı `AuditEventTypeSchema` tek okuma için şişirilmez (ADR-037 K5 emsali).

**Reddedilen (D) — `GET /printers`'ı `['admin','cashier','waiter']`'a açıp alanları role göre kırpmak.** ❌ REDDEDİLDİ — tek uçta iki farklı yanıt şekli = iki farklı tip = "hangi alan kime görünür" mantığının tek bir handler'a gömülmesi; sızıntı bir `select` unutmasıyla olur ve testte görünmez. Ayrıca Amd2 K11'in tek-satır RBAC assert'ini kırar.

**Reddedilen (E) — Yazıcı listesini `print-bill` yanıtına gömmek / istemcide sabit liste tutmak.** ❌ REDDEDİLDİ — seçim **öncesinde** lazım; sabit liste ise yeni yazıcı eklenince sessizce yanlış olur.

#### K3 — API sözleşmesi: `POST /orders/:id/print-bill` gövdesine **opsiyonel** `targetPrinterId`.

```ts
export const PrintBillRequestSchema = z.object({
  targetPrinterId: z.string().uuid().optional(),
}); // gövdesiz istek de GEÇERLİ ({} ile eşdeğer)
```

- **Adlandırma:** wire `targetPrinterId` (kullanıcı dili: yazıcı) ↔ DB `target_agent_id` (Amd2 K1: yazıcı = agent). Eşleme **yalnız** route katmanında, zod şemasının JSDoc'unda yazılı olarak yapılır.
- **Geriye dönük uyumluluk kesindir:** alan yoksa `target_agent_id = NULL` → bugünkü davranış. Mevcut çağıranlar (mobil, `pay_and_print` akışı, testler) **hiç değişmeden** çalışır.
- **Doğrulama ve hatalar (ADR-006 zarfı):**
  - Verilen id tenant'ta yok / cross-tenant → **404 `PRINTER_NOT_FOUND`** (mevcut kod; enumeration sızdırmaz).
  - `revoked_at IS NOT NULL` → **409 `PRINTER_REVOKED`** (yeni hata kodu).
  - **Çevrimdışı hedef HATA DEĞİLDİR** → 2xx; iş kuyruğa girer ve bekler (K6.4 ile UI'da açıkça uyarılır). "Kuyrukta bekler" bu sistemin kurucu felsefesidir; onu burada terk etmek tutarsızlık olurdu.
- **Yanıt şekli DEĞİŞMEZ** (mevcut ne dönüyorsa aynen). Yeni alan eklenmez; S109 dersi gereği testler mevcut şekli okumaya devam eder.
- **Kapsam: yalnız `print-bill`.** `enqueueBillJob` / `enqueuePackingJob` imzalarına opsiyonel `targetAgentId` parametresi eklenir, **varsayılan `undefined`**. Diğer çağrı yerleri (ödeme sonrası `pay_and_print` / `pay_and_print_close` best-effort akışı — ADR-027 PR-7c; ADR-014 Amd2 mobil hızlı öde) parametreyi **geçmez** → hedefsiz kalır. Gerekçe: otomatik akışta soracak kullanıcı yoktur; oraya seçim koymak ödeme akışını yavaşlatır.
- **Mobil: KAPSAM DIŞI (v5.1 backlog).** Mobil garson uygulaması bu alanı göndermez; davranışı **hiç değişmez**. Gerekçe: garson telefonundan hedef yazıcı seçmek, garsonun görmediği bir donanımın durumu hakkında karar vermesini ister (yanlış-hedef riski > fayda) ve her mobil değişiklik EAS/OTA dalgası maliyeti taşır. İhtiyaç doğarsa ayrı amendment.

#### K4 — Migration 052 — şema TANIMI (dosya bu ADR'de YAZILMAZ; `db-migration-guard` ayrı review yapar)

| Öğe | Tanım |
|---|---|
| Dosya | `packages/db/migrations/052_print_jobs_target_agent.sql` (head 051'den sonra; **PR açmadan önce `gh pr list --state open` ile numara çakışması kontrolü zorunlu** — [[feedback_pr_merge_collision_avoidance]]) |
| Kolon | `ALTER TABLE print_jobs ADD COLUMN IF NOT EXISTS target_agent_id UUID NULL REFERENCES agents(id) ON DELETE SET NULL` |
| DEFAULT / NOT NULL / CHECK / backfill | **YOK** (hiçbiri) — tablo yeniden yazımı yok, kilit süresi ~ms |
| Index | `CREATE INDEX IF NOT EXISTS print_jobs_target_agent_idx ON print_jobs (target_agent_id) WHERE target_agent_id IS NOT NULL` — **kısmi**: hedefli işler azınlıktır, INSERT maliyeti minimum; hem claim'in hedef dalını hem FK'nin parent-delete kontrolünü korur |
| `ON DELETE SET NULL` gerekçesi | Agent satırı silinirse (Amd2 K8 gereği normalde silinmez, revoke edilir) hedefli iş **sonsuza dek kilitli kalmaz**, genel havuza düşer. `CASCADE` yasak: baskı işini silmek denetim izini siler |
| COMMENT | `COMMENT ON COLUMN print_jobs.target_agent_id IS '...'` yazılır → codegen JSDoc üretir. **`generated.ts` elle DÜZENLENMEZ**, yalnız codegen çıktısı commit edilir ve `git diff generated.ts` ile doğrulanır ([[feedback_codegen_jsdoc_from_comment]], [[feedback_codegen_pnpm_filter_env_passthrough]]) |
| Yön | **Forward-only, DOWN YOK** (ADR-003 §9.5c; 048/049/051 emsali) |
| **GERİ ALMA — `DROP COLUMN` YASAKTIR** | Canlı claim SELECT'i kolonu okur → düşürmek **her agent poll'unu** `42703` ile patlatır (Amd2 K12 ile aynı kural). Doğru geri alma: **kod revert + `pm2 restart pos-api`**; şema olduğu gibi kalır (kolon nullable ve nötrdür) |
| Incremental test | Migration lokalde **mevcut veri üzerinde** (pos_dev, head 051) koşturulur — fresh-CI yeşili yanıltıcıdır ([[feedback_enum_migration_incremental_test]]) |

#### K5 — `GET /printers` (admin ekranı) sayaç semantiği: hedefli iş **hedef yazıcıya** sayılır.

Amd2 K10'un `queueDepths` hesabı bugün saf kind-bazlıdır. Hedefli iş girince şu kural bağlayıcıdır:
- Bir işin `target_agent_id` doluysa, o iş **yalnız hedef yazıcının** derinliğine sayılır; kind'ı aynı olan diğer yazıcıların derinliğine **sayılmaz** (o yazıcılar onu çekemez; saymak yalan olurdu).
- **`orphanKinds` hesabına hedefli işler KATILMAZ** — hedefli bir iş "kimse bu kind'ı beyan etmiyor" anlamında yetim değildir; hedefi bellidir, yalnız hedefi çevrimdışı olabilir.
- **Takip maddesi (v5.1, bu iş DEĞİL):** "hedefli iş bekleyen çevrimdışı yazıcı" çipi. Bugün bu durum, hedef yazıcının kendi satırındaki artan kuyruk derinliği + çevrimdışı rozeti ile **zaten görülebilir**; ayrı bir gösterge şart değildir.

#### K6 — UI akışı (implementer'a devir tasarımı)

**K6.1 — Tetikleyiciler (yalnız bu ikisi).** `OrderScreenHeader.tsx` "Yazdır" (dine_in + takeaway ortak) · `TakeawayOrderCard.tsx` 3-nokta → "Yazdır". Başka hiçbir baskı yolu bu akışa bağlanmaz.

**K6.2 — Bileşen: modal (popover DEĞİL).** Dokunmatik kasa ekranında popover konumlandırması kaygandır; modal odak tuzağı ve ≥44px hedefler için doğru kaptır (ADR-011 + `docs/hci/pos-checklist.md`). Başlık: `t('order.printTarget.title')` — "Hangi yazıcıdan basılsın?". Her satır: **yazıcı adı** (birincil, büyük) + **durum rozeti** (S2) + `isBillPrinter` ise ikincil ipucu ("Kasa yazıcısı"). ESC / dışarı tıklama = **iptal, baskı yok**. Varsayılan olarak hiçbir satır "onay" konumunda değildir (yanlışlıkla Enter → yanlış yazıcı yok).

**K6.3 — Tek yazıcı varsa modal AÇILMAZ.** Liste tam olarak 1 öğe döndürüyorsa o yazıcı otomatik seçilir ve baskı doğrudan gönderilir. Gerekçe: tek seçenekli soru, sorunun kendisi değil gürültüsüdür (basit-UI prensibi + yoğun saat). Kullanıcı davranışı bugünküyle **birebir aynı** kalır.

**K6.4 — Çevrimdışı yazıcı SEÇİLEBİLİR, ama uyarır.** Devre dışı (`disabled`) gösterim **YOK**. Gerekçe (HCI): (a) sistemin kuyruk felsefesiyle tutarlı — iş bekler, yazıcı açılınca basar; (b) tüm yazıcılar çevrimdışıyken (ağ dalgalanması, `last_seen_at` gecikmesi) tamamen kilitli bir modal, kullanıcıyı **hiçbir şey yapamaz** hale getirirdi; (c) durum rozeti zaten okunabilir bir gerçeği söylüyor — kullanıcıyı çocuk yerine koymak yerine bilgilendir. Çevrimdışı/gecikmeli bir yazıcı seçildiğinde onay öncesi **kalıcı satır-içi uyarı** (toast değil — [[feedback_transient_ui_live_verification]]): `t('order.printTarget.offlineWarning')` — "Bu yazıcı şu anda çevrimdışı. Baskı sıraya alınır ve yazıcı açıldığında çıkar."

**K6.5 — Dayanıklılık: yazdırma ASLA engellenmez.** `GET /printers/available` hata verirse veya **boş liste** dönerse modal açılmaz; istek `targetPrinterId` **olmadan** gönderilir (bugünkü davranışa güvenli geri düşüş) ve kullanıcıya bilgi verilir. Yazıcı listesi ikincil bir kolaylıktır; adisyon basmayı bloke etme yetkisi yoktur.

**K6.6 — i18n.** Tüm metinler `order.printTarget.*` altında `tr.json`'da; **hardcoded string YOK** (CLAUDE.md 4. direktif). `PrinterStatusSchema` etiketleri için Amd2'nin **mevcut** `admin.printers.status.*` anahtarları **yeniden kullanılır** — ikinci bir çeviri tablosu açmak kardeş-artefakt drift'idir ([[feedback_adr_sibling_drift]]).

**K6.7 — Seçim HATIRLANMAZ.** "Son seçilen yazıcı" / "varsayılan yazıcı ayarı" / "bir daha sorma" **YOK**. Yapışkan varsayılan, tam da kaçınılmak istenen sessiz-yanlış-hedef arızasını üretir (dün kağıdı biten kasa için Izgara seçildi, bugün hâlâ Izgara'dan çıkıyor). Her baskı bilinçli bir karardır.

#### K7 — Kabul edilen riskler (kayda geçer)

1. **Fiziksel uygunsuzluk.** Mutfak yazıcısından basılan adisyon, kağıt genişliği/kesici/buzzer profili aynı model olsa da (JP80H) birebir kasa çıktısı gibi görünmeyebilir. Bu bir **acil durum yolu**dur, günlük kullanım değil. Raster render sunucu tarafındadır (Amd9) → içerik tutarlıdır; farklılık yalnız donanım davranışındadır.
2. **Mutfak kuyruğunun araya girmesi.** Izgara'ya hedeflenen adisyon, o yazıcının mutfak işleriyle aynı kuyruktan sırayla çıkar (`ORDER BY created_at`); yoğun anda birkaç saniye gecikebilir. Kabul.
3. **Yanlış hedef seçimi kullanıcı hatasıdır** ve sistem bunu engellemez (K6.4). Telafi: fiş zaten basılmıştır, yeniden bastırmak tek tıktır.
4. **Denetim izi eklenmez** (K8.4) → "kim hangi yazıcıya yönlendirdi" sorusu yalnız `print_jobs` satırından okunur.

#### K8 — Kapsam DIŞI (bu Amendment NE YAPMAZ)

1. **Mutfak fişi için hedef seçimi** — YOK. Mutfak yönlendirmesi `categories.print_station` otoritesindedir (Amd1); oraya elle seçim koymak iki doğruluk kaynağı yaratır.
2. **Mobil (garson) uygulamasında yazıcı seçimi** — YOK (K3, v5.1 backlog).
3. **Ödeme akışındaki otomatik fiş için hedef seçimi** — YOK (K3).
4. **Yeni audit olayı / mevcut payload'ların zenginleştirilmesi** — YOK. `AuditEventTypeSchema` + `ALLOWED_KEYS` üçlü kontratına (ADR-024) dokunulmaz; whitelist'te olmayan key sessizce düşer (S104 dersi). Yönlendirme kaydı `print_jobs.target_agent_id` satırında **zaten** kalıcıdır.
5. **Kullanıcı/terminal başına varsayılan yazıcı ayarı** — YOK (K6.7).
6. **Hedefli işin otomatik yeniden yönlendirilmesi / fallback'i** (hedef X dakika çevrimdışıysa başkasına ver) — YOK. Sessiz yeniden yönlendirme, kullanıcının açık talimatını iptal eder.
7. **`GET /printers` yönetim ekranına yeni gösterge** — YOK (K5 takip maddesi v5.1).
8. **Yazıcı ekleme/iptal/test baskısı** — YOK (Amd2 Dilim D/E hâlâ ertelenmiş).

---

### Sonuçlar

- (+) Kasa yazıcısı arızalandığında adisyon baskısı **durmaz** — cutover sonrası tek nokta arıza kapanır (ürün sahibinin asıl talebi).
- (+) `kind` yeniden **tek anlamlı** hale gelir: içerik tipi. Fiziksel yönlendirme kendi kolonunda, FK'li ve tip-güvenli durur.
- (+) Mutfak istasyon yönlendirmesi (Amd1), agent binary'si, `?kind=` semantiği ve `payload` şekli **hiç değişmez** → risk profili dar, geri alma tek revert + restart.
- (+) Migration additive/nullable/index'i kısmi → canlı tabloda kilit ~ms, backfill yok.
- (−) Claim sorgusu — sistemin **en sıcak** yolu — değişiyor. Yanlış yazılmış tek bir parantez, ya hedefli işi hiç çektirmez ya da hedefli işi yanlış agent'a verir. Bu yüzden K1.3 yüklemi ADR'de **birebir** yazılıdır ve DoD'de üç ayrı regresyon testi vardır.
- (−) Kasiyer/garson artık dükkandaki yazıcı envanterinin adlarını ve canlılık durumunu görebiliyor (dar projeksiyonla sınırlı). Kabul edilen, bilinçli bir yüzey genişlemesi.
- (−) Hedefli iş, hedefi çevrimdışıyken **kimse tarafından kurtarılamaz** (K1.3). Bilinçli: yanlış yazıcıdan çıkan fiş, geciken fişten kötüdür.
- (−) Yeni bir modal, en sık kullanılan butonlardan birine **bir dokunuş** ekler. K6.3 (tek yazıcıda modal yok) bu maliyeti bugünkü tek-kasa-yazıcısı senaryosunda sıfırlamaz — dükkanda üç yazıcı var, yani kasiyer her adisyon baskısında bir seçim yapacaktır. Ürün sahibi bunu **bilerek** istedi (S1).
- (−) Kapsam v3 paritesinin dışına çıkar; bu Amendment o büyümenin gerekçeli kaydıdır.

---

### Definition of Done (implementer'a devir listesi)

**Şema**
1. Migration `052_print_jobs_target_agent.sql` — K4 tablosundaki **tam** tanım (kolon + kısmi index + COMMENT); DOWN yok. PR öncesi açık PR'larda 052 numarası kullanılmamış olduğu doğrulanır.
2. `pnpm codegen` → `generated.ts`'te `target_agent_id: string | null` + JSDoc; **elle düzenleme YOK**, `git diff generated.ts` ile doğrulanır.
3. Migration, **lokal pos_dev (head 051, mevcut verili)** üzerinde incremental koşturulur; fresh-CI yeşiline güvenilmez.

**Sözleşme**
4. `packages/shared-types/src/printer.ts` — `AvailablePrinterSchema` + `AvailablePrintersResponseSchema` (K2.2, aynı dosya; yeni dosya açılmaz).
5. `packages/shared-types` — `PrintBillRequestSchema` (K3), JSDoc'ta `targetPrinterId ↔ target_agent_id` eşlemesi ve "alan yoksa bugünkü davranış" notu yazılı.
6. `apps/api/src/errors.ts` — `PRINTER_REVOKED` (409). `PRINTER_NOT_FOUND` **mevcut**, yeniden tanımlanmaz.

**Sunucu**
7. `apps/api/src/routes/printers.ts` — `GET /printers/available`; `authorize(['admin','cashier','waiter'])`; K2.2 projeksiyonu + `revoked_at IS NULL` filtresi + K2.2 sıralaması; **`/:id` rotalarından ÖNCE mount**. Durum hesabı Amd2 K10'un **mevcut** yardımcısını kullanır (ikinci kopya YASAK).
8. `apps/api/src/routes/print-jobs.ts` — claim yüklemi K1.3'teki **birebir** şekle getirilir; status-OR bloğu / ORDER BY / SKIP LOCKED / reclaim **dokunulmaz**. `req.agentId` `undefined` iken hedefli iş **asla** dönmez.
9. `apps/api/src/print/enqueue-bill-job.ts` + `enqueue-packing-job.ts` — opsiyonel `targetAgentId?: string` parametresi, INSERT'e yazılır; varsayılan `undefined` → NULL.
10. `apps/api/src/routes/orders.ts` `POST /:id/print-bill` — `validateBody(PrintBillRequestSchema)`; verilmişse tenant-scoped yazıcı doğrulaması (404 / 409); doğrulanan id ilgili enqueue fonksiyonuna geçirilir.
11. `apps/api/src/print/enqueue-kitchen-job.ts` — **DEĞİŞMEZ** (assert edilir: hedef her zaman NULL).
12. `GET /printers` sayaç semantiği K5'e göre güncellenir (`queueDepths` hedefliyi hedefe sayar; `orphanKinds` hedefliyi saymaz).
13. TS strict, `any` YOK.

**Web**
14. `OrderScreenHeader.tsx` + `TakeawayOrderCard.tsx` → ortak `PrintTargetDialog` bileşeni (tek kopya; iki tetikleyici aynı bileşeni kullanır). K6.2–K6.7 davranışı.
15. `apps/web/.../api.ts` — `GET /printers/available` çağrısı; react-query `staleTime` kısa (modal her açılışında taze durum), **polling YOK**.
16. i18n: `order.printTarget.*` `tr.json`'a; durum etiketleri için **mevcut** `admin.printers.status.*` yeniden kullanılır; hardcoded string YOK.

**Test**
17. `apps/api` claim regresyonu (K1.3 — üçü de fix'siz-kırmızı kanıtlı): (a) `target_agent_id=A` olan iş **yalnız** A tarafından çekilir, B (aynı kind'ı beyan eden) çekemez; (b) `target_agent_id=A` + `kind='bill'` iş, A `jobKinds=['kitchen_izgara']` beyan etse **bile** çekilir (**kind filtresi bypass'ı** — S1'in can damarı); (c) `target_agent_id IS NULL` işler bugünkü kind filtresiyle **bit-bit aynı** davranır (mutfak istasyon yönlendirmesi regresyon testi dahil).
18. `apps/api` claim ek: (d) hedefli **stale `printing`** iş yalnız kendi hedefi tarafından reclaim edilir; (e) `req.agentId` yokken hedefli iş dönmez.
19. `apps/api` uç testleri: `GET /printers/available` → admin/cashier/waiter **200**, kitchen **403**, anonim **401**; revoked yazıcı listede **yok**; yanıt `deviceFingerprint`/`queueDepths`/`declaredKinds` **taşımıyor** (alan-sızıntısı assert'i); cross-tenant yazıcı **dönmüyor**.
20. `apps/api` print-bill: gövdesiz istek → bugünkü davranış (job `target_agent_id IS NULL`); geçerli id → job doğru hedefle; olmayan/cross-tenant id → 404; revoked id → 409; **çevrimdışı id → 2xx** (hata değil).
21. `apps/web` unit: tek yazıcıda modal açılmaz + doğrudan basar (K6.3); liste hatası/boş liste → hedefsiz istek gönderilir (K6.5); çevrimdışı seçimde uyarı metni görünür.
22. **Canlı doğrulama (ürün sahibi teyidi, kağıt kanıtı):** prod'da bir adisyon **Izgara** yazıcısına yönlendirilip fişin **fiziksel olarak Izgara'dan** çıktığı gözlenir; ardından kasa yazıcısına yönlendirilen bir baskı normal davranışını korur. Ops script'i incelemek değil **çalıştırmak** esastır ([[feedback_ops_script_execute_not_review]]); `success` raporu **yetmez**, kağıt gözle doğrulanır (Amd2 K9 dürüstlük notu).

**Gate'ler**
23. `db-migration-guard` **ZORUNLU** (Migration 052 — canlı tabloya kolon + index + FK).
24. `security-reviewer` **ZORUNLU** — yeni RBAC yüzeyi (`/printers/available`), alan-sızıntısı projeksiyonu, tenant izolasyonu, claim yükleminde agent kimliği (hedefli işin kimliksiz çağrıya verilmemesi).
25. `hci-reviewer` + `turkish-ux-reviewer` **ZORUNLU** (yeni modal, en sık kullanılan butonda) · `i18n-key-checker` **ZORUNLU**.
26. Kapsam kilidi teyidi: K8 listesinin **hiçbir** maddesi PR'a sızmamış (özellikle: mutfak fişine hedef seçimi, mobil, varsayılan-yazıcı hatırlama, otomatik fallback).

---

---

**ADR-032 Amendment (2026-12-23, denetim N-44, N-46) — Üç servisli kurulumda hata davranışı**

- `PRINT_AGENT_CONFIG_PATH` verilmişse ajan **yalnız** o dosyayı okur; dosya yoksa durur. Eskiden ortak `%PROGRAMDATA%` ayarına düşüyor, ikinci servis birinci yazıcıya bütün fiş türlerini basıyordu. Tek servisli kurulum değişmez.
- `update-agents.ps1`: servisler durduktan sonraki her hata otomatik geri alma çalıştırır; eski `.exe` geri gelir ve üç servis de başlatılır.
- Ajan tarafı ancak yeni `print-agent.exe` dükkâna kurulunca geçerli olur.

**ADR-032 Amendment (2026-12-23, denetim N-43) — İptal fişi, ürünün gönderildiği istasyona gider**

Mutfak fişinin `meta.itemIds` alanı hangi kalemin hangi istasyona gittiğini taşır (yalnız kimlik numarası, kişisel veri yok). İptal fişi istasyonu buradan okur; kategori sonradan başka istasyona alınsa ya da "mutfağa gitmez" yapılsa da iptal, ürünü hazırlayan yerden çıkar. Kaydı olmayan kalem (bu sürümden önce gönderilmiş) bugünkü menü ayarına göre gider. Şema değişmez.