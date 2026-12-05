## ADR-041: Tenant İzolasyon Stratejisi — Defense-in-Depth (Uygulama-katmanı scoping + Postgres RLS güvenlik ağı); RLS v5.2→v5.1 öne çekilir

- **Durum**: Accepted (S125, 2026-09-15 — ürün sahibi Seçenek C'yi onayladı; implementer F1 başladı)
- **Tarih**: 2026-09-14

> Not (kaynak düzeltmesi): Görev brief'i bu politikayı "ADR-001 §6.3/§6.4" diye andı; kod ve ESLint hata metni doğruluyor ki ilgili bölümler aslında **ADR-003 (DB Şema İlkeleri) §6.3 / §6.3.1 / §6.4**'tedir (`decisions.md` satır ~590-655). Bu ADR bu bölümlere atıf yapar ve §6.4 zamanlamasını revize eder.

### Bağlam

"B Planı" (çok-tenant büyüme) yol haritasının **ilk ve temel** kararı budur. Bugün prod tek tenant (kendi restoranı); yakında **2-3 işletme daha** (charter kapsam kilidi). HEDEF DEĞİL: 5-20 şubeli zincir, multi-region, sharding, Citus. Yani çözüm "2-3 tenant, tek PostgreSQL 17, tek Hetzner box" ölçeğine göre olmalı — hyperscale değil.

**Mevcut durum (ana context'te + kodda doğrulandı):**

1. **Elle WHERE dağınık.** `apps/api/src` içinde `tenant_id` ~1556 kez, ~885'i sorgu bağlamında. Elle `.where('tenant_id','=',tenantId)` deseni route ailelerine dağılmış (orders, payments, tables, products, menu, users, areas, kds, reports, customers, printers...). DD raporu bunu **MIM-1 KRİTİK** işaretledi (`docs/audit/dd-scope-triage.md`).
2. **Kısmi repository katmanı var ama tenant-scope'u constructor'da DEĞİL, çağrı-başına parametre.** `packages/db/src/repositories/*` (orders, payments, tables, products, users, customers, categories, audit-logs...) factory deseninde (`createTablesRepository(db)`); `tenantId` her metoda **elle** geçiriliyor. ADR-003 §6.3'ün vaat ettiği "constructor `this.tenantId` → root FROM'a otomatik `WHERE tenant_id`" **hiç inşa edilmedi**. Yani §6.3 kağıtta var, kodda yok — **ADR drift'i**.
3. **Tek top-level `db`.** `apps/api/src/index.ts:77-78` → `createPool(...)` + `createKysely(pool)` (`@restoran-pos/db`). Handler'lar auto-commit statement veya açık `Transaction<DB>` ile çalışıyor. Per-request tenant-bağlı db instance YOK.
4. **Tenant çözümü sağlam ama bootstrap tek-tenant.** `middleware/authenticate.ts` JWT'den `req.tenantId` türetir. `index.ts:50-59` (MIM-7, S124 #638): prod'da `TENANT_ID` env boşsa fail-fast; ama gerçek çok-tenant tenant türetme (env-dışı, tamamen JWT'den) v5.1 olarak işaretli.
5. **ADR-003 §6.4 RLS'i v5.2'ye ertelemiş** ("MVP tek tenant, ek complexity + performans"); §13.5 audit_logs policy şablonunu, §6.5 composite `(id, tenant_id)` FK'lerini önceden kilitlemiş — yani **şema bugün RLS-ready** (`tenant_id` her business tablosunda NOT NULL, composite FK'ler mevcut).
6. `.claude/skills/multi-tenant-postgres/SKILL.md` hem repository pattern'i hem RLS setup'ını (`ALTER TABLE ... ENABLE/FORCE ROW LEVEL SECURITY`, `CREATE POLICY ... USING (tenant_id = nullif(current_setting('app.current_tenant_id', true),'')::uuid)`, `app_user`/`app_superadmin` rolleri) dokümante ediyor — referans şablon hazır.

**Neden şimdi karar:** Çok-tenant açılmadan önce izolasyonun **yapısal olarak garanti** olması şart. Bugünkü model "her sorguda WHERE'i hatırlamaya" dayanıyor — bir tek unutulan WHERE = **sessiz cross-tenant sızıntı** = KVKK + veri bütünlüğü ihlali (öncelik hiyerarşisinde #1 ve #2). Charter §"Asla": kullanıcı verisi sızıntısı kabul edilemez. İkinci tenant girmeden bu risk kapatılmalı.

### Karar

**Seçenek C — Defense-in-depth (iki katman), RLS load-bearing güvenlik garantisi olarak.** Ve **ADR-003 §6.4 revize edilir: RLS v5.2 → v5.1'e öne çekilir** (çok-tenant açılışının ön-koşulu).

İki katman, net rollerle:

**Katman 1 (birincil GÜVENLİK garantisi) — Postgres RLS.**
- Her business tablosunda (`tenant_id` taşıyan) `ENABLE` + **`FORCE` ROW LEVEL SECURITY** (FORCE: tablo sahibi/app rolü bile bypass edemez).
- Policy: `USING (tenant_id = nullif(current_setting('app.current_tenant_id', true), '')::uuid)` + `INSERT`/`UPDATE` için `WITH CHECK` aynı koşul. `current_setting` boş/unset → cast NULL → **hiçbir satır görünmez** (fail-closed; SKILL.md §"Tenant context kaybolma tehlikesi").
- Uygulama **non-superuser `app_user` rolü** ile bağlanır (BYPASSRLS YOK). Migration/support `app_superadmin` (BYPASSRLS) ile — ayrı bağlantı.
- **Neden bu birincil:** RLS `SELECT`/`INSERT`/`UPDATE`/`DELETE`'i **tek biçimde** DB'de kapatır. Bir WHERE unutulsa bile sızıntı **imkânsız** hâle gelir. Bu, "hatırlamaya dayalı güvenlik"i "yapısal güvenlik"e çevirir — riski tersine çevirir: retrofit'te atlanan bir manuel WHERE artık **güvenlik açığı değil, yalnızca performans/doğruluk bug'ı** olur. Bu ADR'nin özü budur.

**Katman 2 (ergonomi + performans + derinlik) — Uygulama-katmanı tenant scoping (ADR-003 §6.3'ün nihayet inşası).**
- Manuel/repository `WHERE tenant_id` **kalır ve tamamlanır** — ama artık *güvenlik için değil*, (a) index kullanımı/performans (index'ler zaten `(tenant_id, ...)` prefix'li — filtre olmadan RLS runtime overhead'i ve tam-tablo tarama riski), (b) net query planı, (c) ikinci savunma hattı için.
- ADR-003 §6.3.1 JOIN enforcement (`joinWithTenant` helper + `no-raw-kysely-join` ESLint + db-migration-guard grep gate) **inşa edilir** — bugün var olmayan üç-katman koruma. RLS `FORCE` + `USING` JOIN'lenen tabloya da uygulandığından cross-row leak DB'de de kapanır; §6.3.1 defense-in-depth kalır.

**Tenant context enjeksiyonu — pool-sızıntısı footgun'ı (KRİTİK):**
- **Kural: ASLA session-level `SET` / plain `SET app.current_tenant_id`.** pg pool'da checked-out client bir sonraki isteğe **kirli tenant** ile döner → felaket cross-tenant sızıntı.
- **Kural: her zaman transaction-scoped** — `set_config('app.current_tenant_id', $1, /* is_local */ true)` bir Kysely transaction'ı **içinde**. `is_local=true` → değer `COMMIT`/`ROLLBACK`'te otomatik sıfırlanır; client havuza temiz döner. Havuz-sızıntısı yapısal olarak imkânsız.
- **Mekanik:** ince bir middleware/wrapper her isteğin DB işini tek bir Kysely `db.transaction().execute(async (trx) => { ... })` içine alır; ilk statement `set_config(...,true)`. Salt-okunur endpoint'ler için read-only transaction — 2-3 tenant / tek-box ölçeğinde işlem-başına-transaction maliyeti **ihmal edilebilir** (zaten birçok handler transaction kullanıyor).
- `authenticate.ts` zaten `req.tenantId` üretiyor — tek doğruluk kaynağı; `set_config` değeri **yalnız** oradan gelir, route'lar tenantId'yi elle set edemez.

**Kapsam kilidi (açıkça kapsam DIŞI):** sharding, Citus, multi-region, read-replica, connection-multiplexing (PgBouncer transaction-pooling ile `SET LOCAL` uyumu — 2-3 tenant'ta gerekmez), per-tenant ayrı şema/DB, tenant self-servis onboarding UI. Bunlar **v5.2+** veya hiç. Bu ADR yalnız "shared-DB + tenant_id + RLS" tek-box modelini kilitler.

### Migration / retrofit yolu (davranış-koruyan, kademeli — big-bang DEĞİL)

RLS'in birincil garanti olması retrofit'i **güvenli ve kademeli** kılar: RLS bir tabloda açıldığı an o tablo için sızıntı imkânsız; manuel WHERE'ler yerinde kaldığı için davranış değişmez (RLS yalnız zaten görülebilir tenant satırlarını süzer → tek-tenant prod'da **hiçbir satır kaybolmaz**).

**Faz sırası (implementer'a devredilebilir):**

1. **F1 — Rol + bağlantı + context wrapper altyapısı.** `withTenant` transaction wrapper (`set_config(...,true)`) + `req.tenantId` bağlama. **Henüz policy YOK** → davranış birebir aynı, yalnız altyapı. Doğrulama: tüm mevcut testler yeşil.
   > **As-built (S125, 2026-09-15):** Bu ADR'nin brief'i SKILL.md'nin jenerik `app_user`/`app_superadmin` adlarını andı, ama kod tabanı **ADR-003 §13.5 kanonik 4-rol modelini** zaten kuruyor (`000_init.sql`: `migrator` / `app_tenant` NOBYPASSRLS / `cron_purger` BYPASSRLS / `app_admin`). Doğrulandı: `app_tenant` tam DML grant'lı + NOBYPASSRLS, prod uygulama bağlantısı zaten bu rolle (`local-dev.md:44`; DDL yetkisi yok — anchor:138 "must be owner" kanıtı). Yani F1'in "rol migration'ı + bağlantı-rolü geçişi" hedefi kanonik rollerle **zaten karşılanmış** → yeni rol migration'ı YAZILMADI (mükerrer olurdu). F1 net teslim = `withTenant` helper + testler. **F2 ön-koşulu:** `FORCE RLS` açılınca tablo-sahibi `migrator` DML'i policy'e takılır → `ALTER ROLE migrator BYPASSRLS` F2/RLS-enable migration'ında yapılır (§13.5.bootstrap). F2'de ayrıca prod login-rolünün gerçekten `app_tenant` (NOBYPASSRLS, superuser değil) olduğu bir kez teyit edilir — RLS etkinliğinin ön-koşulu.
2. **F2 — Pilot tablo ailesi RLS.** Düşük-riskli, iyi test-kapsamlı bir aile ile başla: **`tables` + `areas`** (CRUD basit, emit testleri mevcut). `ENABLE`+`FORCE`+policy migration; cross-tenant izolasyon testi ekle (aşağı). Prod-shadow: tek-tenant'ta regres yok kanıtı.
   > **As-built (S125, 2026-09-16) — Migration `054`:** (a) **Forward-only (§15)** — down yok; acil rollback = manuel superuser `DISABLE ROW LEVEL SECURITY` (migration yorumunda). (b) **`ALTER ROLE migrator BYPASSRLS` migration'DA DEĞİL** — superuser gerektirir, prod migration'ları migrator (non-superuser) koşar → migration içinde patlar; **superuser ön-adımı** olarak `deploy.md §6.1`'e taşındı (bir kez, kalıcı) + runtime rol teyidi (`app_tenant` NOBYPASSRLS bağlanmalı). (c) **⚠️ KRİTİK DERS — consumer-completeness:** RLS bir tabloda açılınca o tabloya erişen HER kod yolu `withTenant` context'i set etmeli, yoksa app_tenant (NOBYPASSRLS) 0 satır alır → **sessiz kırılma** (crash değil). Süperuser testler bunu MASKELER (RLS bypass) → sahte-yeşil. `tables`/`areas`'ın 2 router DIŞINDA **3 harici consumer'ı** vardı: `orders.ts` dine-in snapshot (~1243) + `repositories/orders.ts` `moveToTable` (call-site orders.ts:1997) + `moveOrderItemTx` (call-site orders.ts:2267) — hepsi withTenant'a sarıldı. **İlk denetimim `apps/api/src`'i taradı, `packages/db/src/repositories`'i KAÇIRDI**; db-migration-guard + security-reviewer yakaladı. **F3+ için ZORUNLU: RLS açmadan önce `grep -rE "selectFrom\('(tbl)'\)|Join\('(tbl)'" packages/db/src apps/api/src` ile TAM consumer envanteri + her call-site withTenant.** orders/order_items/payments çok daha fazla consumer'a sahip. (d) Policy `TO app_tenant` yerine PUBLIC'e uygulandı (zararsız — yalnız app_tenant NOBYPASSRLS runtime rolü; L5). Runtime rol boot-assertion'ı (M4, prod-only) F3 öncesi eklenecek.
3. **F3 — Çekirdek para/sipariş aileleri.** `orders` → `order_items` → `payments` (composite FK zinciri §6.5; en yüksek risk, en yüksek değer). Her tablo ayrı migration + izolasyon testi. Para bütünlüğü (ADR-014 Amd3) regresyon testleri yeşil kalmalı.
4. **F4 — Kalan tablolar.** products, categories, menu, users, customers, customer_phones, call_logs, print_jobs, printers, audit_logs (§13.5 şablonu — `tenant_id NULL` cron event'i §13.5'e göre handle edilir), attribute_*, refresh_tokens. Toplu değil, aile-aile; her biri izolasyon testiyle.
5. **F5 — §6.3.1 JOIN enforcement + lint gate.** `joinWithTenant` helper + `no-raw-kysely-join` ESLint kuralı + db-migration-guard grep gate. Bu, yeni kod için "gün 1 aktif" korumayı kurar; mevcut raw join'ler helper'a taşınır (davranış-koruyan; RLS zaten arkada).
6. **F6 — Manuel WHERE dekomisyon değerlendirmesi (opsiyonel, v5.1 sonu).** RLS tüm tablolarda aktif olduktan sonra manuel `WHERE tenant_id`'ler **güvenlik için gereksiz**; ama performans/index için KALIR (silinmez — açık karar). "885 WHERE'i sil" YAPILMAZ; riski yok ama faydası da yok, cerrahi-değişiklik ilkesine aykırı.

**"Bir yeri unutma = sızıntı" riskinin eliminasyonu:** üç mekanizma — (a) **RLS FORCE** (unutulan WHERE artık güvenlik-nötr), (b) **`no-raw-kysely-join` ESLint + db-migration-guard gate** (yeni JOIN'ler helper-zorunlu), (c) **migration-guard PR kuralı**: `tenant_id` kolonu ekleyen her yeni tablo migration'ı aynı PR'da `ENABLE/FORCE RLS + policy` içermezse **BLOCKER** (SKILL.md §Yasaklar "RLS policy'siz tablo deploy etmek" zaten yasak — artık CI'da zorunlu).

### Cross-tenant izolasyon test stratejisi

Mevcut entegrasyon-test desenine oturur (`apps/api/src/__tests__/*`, `pos_test` DB, `supertest` + `buildApp`, `createKysely(pool)`, loginLimiter bypass, izole app). `products.test.ts` **zaten** `TENANT_ID` + `TENANT_B_ID` + cross-tenant senaryosu içeriyor — bu şablon genişletilir:

- **Her route ailesi için zorunlu test:** iki tenant (A, B) + her rolde kullanıcı kur; **tenant A token'ı ile tenant B kaynağına** GET/PATCH/DELETE/POST **denenir ve reddedilmeli** (404/403 — kaynak "görünmez", 404 tercih: varlık sızdırmama). Liste endpoint'lerinde B'nin satırları A'nın yanıtında **asla** görünmemeli.
- **İki-seviye assert:** (1) RLS katmanı — `withTenant(A)` context'inde ham `SELECT` B satırını **döndürmemeli** ve B'ye `INSERT` **policy hatası** vermeli (SKILL.md test bloğu); (2) API katmanı — HTTP üzerinden A→B erişimi reddedilmeli.
- **Negatif-context testi:** `set_config` set edilmeden (boş context) sorgu **sıfır satır** dönmeli (fail-closed kanıtı) — pool-sızıntısı regresyon emniyeti.
- **Yeni test dosyası:** `apps/api/src/__tests__/tenant-isolation.test.ts` — aile-aile matris; F2-F4 fazlarında büyür. Her RLS-açılan tablo bu dosyaya bir satır ekler (DoD kuralı: RLS'siz tablo merge edilmez).

### ADR-003 §6.3/§6.4 ile ilişki

- **Bu bağımsız bir ADR'dir** (yeni faz / cross-cutting karar), ADR-003 amendment'i DEĞİL — kapsamı bir şema-kuralından geniş (rol modeli, bağlantı stratejisi, retrofit fazlaması, test stratejisi).
- **ADR-003 §6.4 revize edilir:** "RLS v5.2'de açılır" → **"RLS v5.1'de açılır (çok-tenant açılışının ön-koşulu)"**. §6.4 zaten "erteleme bilinçli ama açık uçlu değil, v5.2 öncesi RLS eklenir" diyordu — bu ADR o commit'i somutlaştırıp **öne çeker**. §13.5 (audit_logs policy şablonu) ve §6.5 (composite FK) **değişmez** — bu ADR onları kullanır.
- **ADR-003 §6.3 nihayet inşa edilir** (Katman 2 + F5); §6.3.1 JOIN enforcement F5'te canlıya alınır. §6.3'ün "constructor `this.tenantId`" formu yerine, mevcut factory-repository + RLS'e uygun **transaction-scoped context** modeli benimsenir (kod gerçeğiyle hizalı; drift kapanır).
- decisions.md'de ADR-003 §6.4'e bir **"Revize: bkz. ADR-041"** çapraz-referans notu implementer tarafından eklenir (ADR kardeş-artefakt drift'i kaydına uygun — `feedback_adr_sibling_drift`).

### Gerekçe (öncelik hiyerarşisiyle)

- **#1 Güvenlik/KVKK + #2 Veri bütünlüğü:** RLS FORCE, izolasyonu "hatırlama disiplini"nden "DB-enforced yapı"ya taşır. Çok-tenant açmadan bu şart. Uygulama bug'ı sızıntıya dönüşemez.
- **#4 Sürdürülebilirlik:** ADR-003 §6.3 drift'i kapanır; şema zaten RLS-ready → 2-3 günlük iş, 2-3 hafta değil (SKILL.md v5 notu).
- **#5 Performans:** manuel WHERE'ler index (`(tenant_id, ...)` prefix) için KALIR; RLS overhead'i tenant-filtreli planla minimize. 2-3 tenant/tek-box'ta transaction-per-request maliyeti ihmal edilebilir.
- **Kapsam kilidi:** shared-DB + RLS = charter'ın "multi-tenant'a hazır ama tek-box" çizgisinin tam ortası; sharding/Citus bilinçle dışarıda.

### Sonuçlar

- (+) Cross-tenant sızıntı **yapısal olarak imkânsız** (RLS FORCE + fail-closed policy); tek unutulan WHERE artık güvenlik-nötr.
- (+) Retrofit **kademeli + davranış-koruyan** — tek-tenant prod'da hiçbir satır kaybı yok; RLS aile-aile açılır, her adım test'le kanıtlanır.
- (+) ADR-003 §6.3 drift'i ve §6.3.1 JOIN boşluğu kapanır; §6.4 zamanlaması netleşir.
- (+) Çok-tenant (B planı) için ön-koşul tamamlanır; sonraki ADR (JWT'den tam tenant türetme, tenant onboarding) bunun üstüne kurulur.
- (−) Her istek bir transaction'a sarılır (`set_config(...,true)`) — mimari değişiklik; salt-okunur handler'lar da transaction alır. Ölçekte ihmal edilebilir ama kod-dokunuşu geniş (context wrapper + handler entegrasyonu).
- (−) `app_user` non-superuser role geçişi: prod bağlantı kimlik-bilgisi + migration rol ayrımı operasyonel dikkat ister; yanlış rol = ya sızıntı (BYPASSRLS) ya kilitlenme (yetki eksik).
- (−) RLS + PgBouncer transaction-pooling ileride gelirse `SET LOCAL` uyumu ayrı doğrulama ister (şimdilik kapsam dışı — not düşüldü).
- (−) Retrofit çok-fazlı (F1-F6); yarım kalırsa "bazı tablo RLS'li, bazı değil" karışık durum — bu yüzden migration-guard gate ve tenant-isolation.test matrisi **zorunlu izleme**.

### Güvenlik / KVKK (security-reviewer + db-migration-guard'a gider)

- `app_user` rolü **NOBYPASSRLS** doğrulanmalı; prod `DATABASE_URL` bu rolle bağlanmalı (superuser ile bağlanmak RLS'i sessizce etkisizleştirir — en tehlikeli footgun).
- `FORCE ROW LEVEL SECURITY` şart (yalnız `ENABLE` yetmez — tablo sahibi bypass eder).
- Policy `nullif(current_setting(...,true),'')::uuid` fail-closed olmalı (boş context = sıfır satır); "boş context = tüm satırlar" klasik RLS felaketi test'le (negatif-context) engellenir.
- Migration'lar `app_superadmin`/BYPASSRLS ile koşar; support sorguları asla application context'inde cross-tenant JOIN yapmaz.

### Alternatifler (değerlendirilen ve reddedilen)

- **Seçenek A — Yalnız uygulama-katmanı (Kysely plugin / repository auto-WHERE), RLS yok.** ADR-003 §6.3'ün saf inşası. Artı: DB rol/transaction değişikliği yok, en hafif. Eksi: **korumanın kaynağı hâlâ koddur** — bir Kysely plugin AST-enjeksiyonu `SELECT` root-FROM'u kapatır ama `INSERT WITH CHECK`/`UPDATE`/`DELETE`/raw `sql` kaçaklarını tek-biçimde kapatamaz; ~885 çağrı + gelecek her PR "hatırlama"ya bağımlı kalır. Çok-tenant + KVKK ölçeğinde "tek bug = sızıntı" riski kabul edilemez (öncelik #1). **REDDEDİLDİ** — ama bu katman C'nin Katman 2'si olarak korunur (performans + derinlik için).
- **Seçenek B — Yalnız RLS.** Artı: en güçlü tek-katman güvenlik. Eksi: manuel `WHERE tenant_id` olmadan sorgular index'i (`(tenant_id,...)` prefix) düzgün kullanamayabilir → tam-tablo tarama + RLS runtime overhead (SKILL.md §Performance); ayrıca uygulama-katmanı hiçbir savunma vermez (RLS mis-config = tek nokta hata). **REDDEDİLDİ** — RLS tek başına yeterli güvenli ama performans + derinlik-savunma için Katman 2 gerekli.
- **Seçenek C — İkisi birden (SEÇİLDİ).** RLS = birincil güvenlik garantisi (correctness DB'de), uygulama-katmanı = performans + ergonomi + ikinci savunma. Retrofit riskini tersine çevirir (atlanan WHERE = perf bug, güvenlik bug değil). 2-3 tenant/tek-box ölçeğinde transaction-per-request maliyeti kabul edilebilir. **SEÇİLDİ.**
- **Per-tenant ayrı şema / ayrı DB.** Reddedildi: 2-3 tenant için aşırı operasyon yükü (N migration, N backup, N bağlantı-havuzu); charter tek-box. Kapsam dışı.
- **Sharding / Citus / multi-region.** Reddedildi: hyperscale; charter açıkça HEDEF DEĞİL. Kapsam dışı.

### İlgili ADR'lar / dokümanlar

- ADR-003 §6.3 / §6.3.1 / §6.4 / §6.5 / §13.5 (bu ADR §6.3'ü inşa eder, §6.4'ü revize eder, §6.5/§13.5'i kullanır).
- ADR-002 (auth; `req.tenantId` türetimi — tenant context'in tek kaynağı).
- `.claude/skills/multi-tenant-postgres/SKILL.md` (RLS setup + test + rol şablonları — referans).
- `docs/audit/dd-scope-triage.md` (MIM-1 KRİTİK / MIM-2 / VERI-1 — bu ADR bunları kapatır).
- İleride: JWT'den tam tenant türetme + tenant onboarding ADR'si (bu ADR'nin üstüne, B planı sonraki adımı).

### Amendment 1 (F3 retrofit stratejisi) — Çekirdek para/sipariş tablolarına (`orders` / `order_items` / `payments`) RLS retrofit'i

- **Durum**: Accepted (S126, 2026-09-16 — ürün sahibi Seçenek B + M4→test-harness→F3a/b/c sıralamasını onayladı; M4 ilk PR)
- **Tarih**: 2026-09-16

#### Bağlam

F1 (#642: `withTenant` wrapper) ve F2 (#643: pilot RLS `tables`+`areas`, Migration 054) canlı/main. Sıra **F3'te — en riskli ve en değerli faz**: çekirdek para/sipariş zinciri `orders` → `order_items` → `payments`. F2'nin **as-built kritik dersi** (§F2, (c)): RLS bir tabloda açılınca, o tabloya erişen **her** kod yolu `withTenant` context'ini set etmeli; aksi halde `app_tenant` (NOBYPASSRLS) **0 satır** görür → sessiz kırılma (crash değil, "boş liste"). Süperuser testler bunu **maskeler** (RLS bypass → sahte-yeşil). F2'de `tables`/`areas` yalnız 3 harici consumer'a sahipti ve ilk denetim `packages/db/src/repositories`'i kaçırdı. **F3 çok daha büyük ölçek.**

**F3 envanteri (ana-context grep + bu oturumda call-site doğrulaması):** `orders`/`order_items`/`payments`'a erişen **~124 call-site, 19 dosya** (`orders`:71 · `order_items`:29 · `payments`:24). Dosya aileleri: `packages/db/src/repositories/{orders,payments,customers,areas,tables}.ts`, `apps/api/src/routes/{orders,payments,kds}.ts`, `apps/api/src/print/enqueue-{bill,cancel,kitchen,packing}-job.ts`, `apps/api/src/routes/reports/{average-bill,closed-orders,daily-close-aggregate,open-orders-total,order-count,recent-orders,today-revenue}.ts`.

**Call-site şekli (doğrulandı — `apps/api/src/routes/orders.ts`):** iki desen bir arada. (i) Handler kendi transaction'ını yönetiyor: `deps.db.transaction().execute(async (trx) => {...})` (ör. orders.ts:631 sipariş oluşturma). (ii) Auto-commit tekil sorgu: `deps.db.selectFrom('orders')...` (ör. orders.ts:55; tüm `reports/*` bu desende — 7 rapor dosyası **canlı** `orders`/`payments`/`order_items` okur, snapshot değil). `withTenant` orders.ts'e F2'de zaten import edildi. Repo metodları `db`/`trx`'e agnostik → sarım **call-site'da** olur.

#### Karar

**Seçenek B (per-site `withTenant`, F2 deseniyle tutarlı) — RETROFIT MEKANİZMASI; güvenlik ağı = `app_tenant`-rol altında koşan testler + tablo-başı grep consumer-envanteri.** Full request-level middleware (A) ve Kysely-plugin (C) **reddedildi** (aşağıda gerekçe). Retrofit iki mekanik desende toplanır:

1. **Kendi transaction'ını yöneten handler** (para yolları: sipariş oluştur, kalem-ekle, split ödeme, void, adisyon-birleştir/masa-taşı) → `deps.db.transaction().execute(fn)`'i **mekanik olarak** `withTenant(deps.db, tenantId, fn)`'e swap et. Bu handler'lar zaten tek-transaction; doğal dikiş bu. `tenantId` **yalnız** `req.tenantId`'den (ADR-002; route elle set edemez).
2. **Auto-commit tekil sorgu** (GET list, `reports/*`, tekil lookup) → sorguyu `withTenant(deps.db, tenantId, (trx) => trx.selectFrom(...)...)` ile sar. `reports/*`'ın 7 canlı-okuyan dosyası **dahil** (rapor endpoint'leri de context ister — RLS altında context'siz rapor = boş rapor).

**Neden B, A değil:** Full request-middleware (her request'i `withTenant` trx'ine sarar) cazip görünür ama F3 için **daha fazla** mimari değişiklik + iki footgun getirir: (a) **nested-transaction footgun** — orders.ts:631 gibi handler'lar zaten `deps.db.transaction()` açıyor; dış withTenant trx'i varken iç `deps.db.transaction()` **havuzdan ayrı, context'siz** bir bağlantı açar → yine 0 satır sessiz kırılma. (A)'yı güvenli kılmak için yine her handler'ı req-scoped `trx` kullanacak şekilde elden geçirmek gerekir = (B)'nin işi + route-lifecycle churn. (b) Salt-okuma handler'ları da transaction alır ve context'i `deps.db` üzerinden **bypass edebilir** handler'lar kalırsa koruma yanıltıcı olur. **Cerrahi-değişiklik ilkesi** + F2 tutarlılığı + 2-3 tenant/tek-box ölçeği → (B). **Neden C değil:** Kysely-plugin auto-WHERE, base ADR'de Seçenek A olarak zaten reddedildi (raw `sql`/`INSERT WITH CHECK`/`DELETE` kaçaklarını tek-biçim kapatmaz); ayrıca plugin de per-request bir context kaynağı ister = aynı sarım problemi. Ölçeğe göre over-engineering.

#### Slicing — tablo-tablo, her biri ayrı migration + PR

RLS-enable atomik olarak tablo-başıdır; slicing de öyle. **Sıra: `orders` → `order_items` → `payments`** (composite FK zinciri §6.5). Her dilim: (1) o tablonun **tam consumer envanterini** grep'le çıkar, hepsini `withTenant`'a sar, (2) aynı PR'da `ENABLE`+`FORCE`+policy migration, (3) `tenant-isolation.test.ts`'e o tablo için matris satırı ekle. **Her dilim bağımsız yeşil.** Para-bütünlüğü regresyon suite'i (ADR-014 Amd3: split/idempotency/void) her dilimde yeşil kalmalı.

- **F3a — `orders`:** çapa tablo; para yollarının neredeyse hepsi orders'a dokunur. En büyük consumer kümesi burada sarılır (orders.ts + repositories/orders.ts + kds.ts + enqueue-*-job + orders-okuyan raporlar). En ağır dilim.
- **F3b — `order_items`:** consumer'larının çoğu F3a'da zaten sarıldı (aynı para-yolu handler'ları) → **artımlı olarak daha ucuz**; yine de kendi grep envanteri bağımsız doğrulanır (F3a'da olmayan order_items-only site var mı).
- **F3c — `payments` (+ `payment_items`):** payments-only consumer'lar (payments.ts + payment-distribution/tips/today-revenue benzeri raporlar) ayrıca doğrulanır. Ödeme-void (ADR-033) + split (ADR-014) izolasyon testleri bu dilimde zorunlu. **KAPSAM NOTU (S127 as-built, PR #651):** F3c literal olarak `payments` dese de `payment_items` (split-payment child, aynı tenant-scope) de bu dilimde RLS'e alındı (Migration 057) — parent RLS'liyken child'ı açık bırakmak defense-in-depth boşluğu yaratırdı; bilinçli kapsam kararı, sessiz büyüme değil (db-migration-guard onayı). As-built escapee dersi: F3c'de İKİ bound-db payments escapee'si bulundu (`findByIdempotencyKey` handler-level replay → context'siz 0 satır → **mükerrer ödeme**; `findByOrderId` GET → boş liste) — test-güdümlü (order_items harness + payments RLS) yakalandı. [[feedback_rls_consumer_completeness_audit]].

Not: F3a'da para-yolu handler'ları sarıldığı için F3b/F3c'nin RLS-enable'ı düşük-risk — ama her tablo için grep envanteri **yeniden koşulur** (F2 dersi: kaçırma tabloya özgüdür).

#### Kaçırma-riskini sıfırlama — mekanizma

**Risk sınıflaması (base ADR tezi):** RLS FORCE birincil güvenlik olduğu için, sarılmamış bir call-site **güvenlik açığı DEĞİL** — `app_tenant` context'siz **0 satır** görür (fail-closed). Yani kaçan site = **fonksiyonel bug** (özellik boş döner/patlar), sızıntı değil. Bu, riski "sessiz güvenlik sızıntısı"ndan "yüksek-sesli fonksiyonel kırılma"ya çevirir — **test'te yakalanabilir** hale getirir. Üç katman:

1. **Birincil (mekanik güvence): testleri `app_tenant` rolü altında koş.** Süperuser/migrator ile koşan test RLS'i bypass eder → sahte-yeşil (F2 dersi). F3 test suite'i `app_tenant` (NOBYPASSRLS) bağlantısıyla koşmalı. Sarılmayan bir call-site bu testte **0 satır → kırmızı** olur, merge'den önce. Bu, statik lint'ten güçlü çünkü "withTenant içinde mi" AST-statik ispatı kırılgan; runtime kanıtı kesin.
2. **Tablo-başı grep envanteri (F2 reçetesinin F3 uyarlaması):** RLS açmadan önce, PR'da:
   `grep -rE "selectFrom\('(orders|order_items|payments)'\)|(inner|left)Join\('(orders|order_items|payments)'\)|(insertInto|updateTable|deleteFrom)\('(orders|order_items|payments)'\)" packages/db/src apps/api/src`
   Her call-site withTenant scope'unda olacak; envanter PR açıklamasına yazılır (F2'de `repositories` kaçtı — bu sefer explicit iki kök: `packages/db/src` **VE** `apps/api/src`).
3. **CI gate (db-migration-guard):** `ENABLE ROW LEVEL SECURITY` içeren migration'ı olan PR, aynı PR'da o tablonun grep-envanterinin sarıldığını kanıtlamadan **BLOCKER**. `tenant-isolation.test.ts`'e ilgili matris satırı yoksa **BLOCKER** (DoD: RLS'siz/testsiz tablo merge edilmez — base ADR §"Bir yeri unutma" mekanizması).

#### Test stratejisi

- **Süperuser-bypass tuzağının kapatılması (ZORUNLU ön-koşul):** entegrasyon testleri `pos_test`'e **`app_tenant` rolüyle** bağlanmalı (veya her test-transaction'ında `SET LOCAL ROLE app_tenant`). Aksi halde RLS bypass → eksik wiring maskelenir. Bu değişiklik F3'ün ilk adımı (test-harness), tablo migration'larından önce.
- **Cross-tenant matris (`tenant-isolation.test.ts` genişler):** iki tenant (A,B) × para-yolları. A token'ı ile B kaynağına GET/PATCH/POST/DELETE → reddedilmeli; liste'lerde B satırı A yanıtında **asla**.
- **Para-akışı kapsaması `app_tenant` altında:** sipariş oluştur+kalem, split ödeme (ADR-014), ödeme-void+reopen (ADR-033), adisyon-birleştir (ADR-029), masa-taşı (ADR-028) — her biri A-tenant'ta uçtan uca yeşil (missed-site = 0 satır → kırmızı) + B-izolasyonu.
- **Negatif-context testi:** context set edilmeden çekirdek tabloya `SELECT` → 0 satır; `INSERT` → policy hatası (fail-closed / pool-sızıntısı regres emniyeti).

#### M4 zamanlaması — F3 ÖNCESİ (ayrı ön-koşul PR)

**M4 = runtime rol boot-assertion (prod-only): uygulama gerçekten `app_tenant` (NOBYPASSRLS, superuser değil) ile mi bağlı — değilse fail-fast.** F2 as-built (§F2,(d)) "M4 F3 öncesi eklenecek" dedi; bu amendment onu **F3'ün ilk, ayrı, küçük PR'ı** olarak kilitler. Gerekçe: M4 olmadan, app yanlışlıkla superuser/BYPASSRLS ile bağlanırsa RLS **sessizce etkisiz** olur ve `app_tenant`-rol testleri (güvenlik ağı) de anlamsızlaşır. M4 + test-harness rol-geçişi birlikte, çekirdek tablo migration'larından **önce** iner.

#### `reports/*` özel durumu

7 rapor dosyası (`average-bill`, `closed-orders`, `daily-close-aggregate`, `open-orders-total`, `order-count`, `recent-orders`, `today-revenue`) **canlı** `orders`/`payments`/`order_items` okur (snapshot değil), auto-commit `deps.db.selectFrom` deseninde. RLS altında bunlar da context ister → her rapor handler'ının sorgusu `withTenant(deps.db, req.tenantId, ...)`'a sarılır (Karar §2). Snapshot okuyan raporlar (`snapshot.ts`, `daily-close.ts` — `daily_close_snapshots` tablosu) F3 kapsamı DIŞI; o tablo RLS'i F4'te. Rapor endpoint'leri salt-okuma → withTenant read-only trx maliyeti 2-3 tenant/tek-box'ta ihmal edilebilir.

#### Sonuçlar

- (+) Çekirdek para/sipariş zinciri DB-enforced izole; kaçan call-site güvenlik değil **fonksiyonel** bug → `app_tenant`-rol testinde yakalanır (F2 sahte-yeşil tuzağı kapanır).
- (+) Tablo-tablo slicing → her PR bağımsız yeşil, yarım-kalma riski sınırlı; F3b/F3c F3a sayesinde artımlı ucuz.
- (+) F2 deseniyle tam tutarlı; yeni mimari mekanizma (request-middleware) yok → cerrahi, düşük-churn.
- (−) 124 call-site elle sarım = emek + PR başına dikkatli grep-envanteri; F3a ağır.
- (−) Test-harness'i `app_tenant` rolüne geçirmek mevcut testlerde gizli superuser-bağımlılıklarını açığa çıkarabilir (kısa süreli kırmızı dalgası) — ama bu tam olarak istenen sinyal.
- (−) Full-middleware'i seçmediğimiz için gelecekte yeni bir çekirdek-tablo consumer'ı ekleyen PR yine withTenant sarımını hatırlamak zorunda; azaltıcı: db-migration-guard gate + `app_tenant` testleri (yeni site sararsız kalırsa test kırmızı).

#### Reddedilen alternatifler (F3'e özel)

- **(A) Request-level `withTenant` middleware:** nested-transaction footgun (handler'lar zaten `deps.db.transaction()` açıyor → context'siz iç-tx) + route-lifecycle churn + `deps.db` bypass yüzeyi. (B)'den az iş değil, fazla. **RED.**
- **(C) Kysely-plugin / repo-katman auto-inject:** raw `sql`/`INSERT WITH CHECK`/`DELETE` kaçaklarını tek-biçim kapatmaz (base ADR Seçenek A gerekçesi); yine per-request context kaynağı ister. Ölçeğe göre over-engineering. **RED.**

### Amendment 2 (F4 kapsam + fazlama) — Kalan tenant-scoped tabloların RLS'e alınması + pre-context auth tablolarının bilinçli ayrılması

- **Durum**: Accepted (S128, 2026-09-22 — ürün sahibi onayladı)
- **Tarih**: 2026-09-22

#### Bağlam

F2 (`tables`+`areas`, Mig 054), F3a (`orders`, 055), F3b (`order_items`, 056), F3c (`payments`+`payment_items`, 057) main'de — **6 çekirdek tablo RLS'te**, ama **hiçbiri prod'a inmedi** (prod hâlâ S124 kodunda; F1–F3c toplu deploy borcu, `deploy.md §6.1` superuser + M4 sırası; runbook `docs/ops/f3-rls-deploy-runbook.md`). 2026-09-22'de `pos_test`'ten doğrulandı: **RLS'siz kalan 20 tenant-scoped tablo** var:

`agents · attribute_groups · attribute_options · audit_logs · call_logs · categories · category_attribute_groups · customer_addresses · customer_phones · customers · order_item_attributes · order_item_batches · order_no_counters · print_jobs · product_attribute_groups · product_variants · products · refresh_tokens · tenant_settings · users`

Base ADR'nin tezi: RLS = **birincil güvenlik garantisi** ve **ikinci-tenant açılışının ön-koşulu**; uygulama-katmanı `WHERE tenant_id` ikincildir. Bu Amendment F4'ün "Kalan tablolar" fazını **kapsam kararı + risk-bazlı fazlama + pre-context engel matrisi** olarak somutlaştırır. F3'ten devralınan zorunlu ders: [[feedback_rls_consumer_completeness_audit]] — RLS açmadan önce o tabloya erişen HER yol (repositories + bound-db own-tx dahil) `withTenant`'a sarılmalı; **negatif-kontrol** (sarılı site'ı geçici sök → converted `app_tenant` testi kırmızı olmalı) kapsamın tek kesin kanıtı.

#### Karar 1 — İkinci-tenant öncesi RLS TAM kapsama (seçici DEĞİL); tek istisna pre-context auth grubu (ayrı ADR'ye bağlı)

**RLS-off kalan her tenant tablosu bugün yalnız uygulama-katmanı `WHERE tenant_id`'ye dayanır — bu, base ADR'nin çekirdek tablolar için ortadan kaldırdığı "tek unutulan WHERE = sessiz sızıntı" riskinin ta kendisidir.** İkinci tenant girdiği an bu 20 tablo (customers/phones/addresses = KVKK PII, users = parola hash'i) memory-based izolasyona geri döner. Base ADR'nin özü "yapısal güvenlik ≠ hatırlama disiplini" olduğu için **risk-bazlı seçicilik reddedilir**: tenant verisi taşıyan tablonun RLS'i opsiyonel değildir. Karar: **F4 = kalan tüm tenant tablolarının RLS kapsamı, ikinci-tenant ön-koşulu.**

**Tek yapısal istisna — pre-context auth grubu (`users`, `refresh_tokens`, `agents`):** bunların RLS'i teknik olarak "login/agent tenant'ı nasıl çözülür" sorusuna bağlıdır (Karar 2) ve bu, base ADR'nin öngördüğü **ayrı bir ADR'nin** ("JWT'den tam tenant türetme + tenant onboarding") konusudur. Bu grup F4'ten **HARİÇ tutulur ama kapsamdan düşmez** — ikinci-tenant onların RLS'ine de bağlıdır; sadece o iş login-tenant-çözümü ADR'sinde yapılır. "İkinci-tenant öncesi tam kapsama" iki iş-akışına bölünür (data tabloları = F4; auth tabloları = login-resolution ADR), ama toplamda seçici değil tamdır.

#### Karar 2 — Pre-context tablolar karar matrisi (en kritik teknik engel)

Bazı tablolara **tenant context OLUŞMADAN ÖNCE** erişilir → düz `FORCE` RLS onları `app_tenant` altında **0 satır**'a düşürür (fail-closed) → login/refresh/print-pull/store_date kırılır. Her biri için karar:

| Tablo | Pre-context erişim yolu | Karar | Gerekçe |
|---|---|---|---|
| **users** | Login credential lookup — email/parola ile aranır, henüz JWT yok → tenant bilinmiyor | **(a) F4'ten HARİÇ → login-resolution ADR'sine ertele** | Çoklu-tenant'ta login intrinsically tenant-çözümü ister. O ADR yazılana kadar app-katmanı `WHERE tenant_id` telafi; tek-tenant prod'da yeterli. Seçenek (c) login'i kırar. |
| **refresh_tokens** | Token refresh — token hash'i ile aranır, yeni access token'dan önce | **(a) HARİÇ → login-resolution ADR** | users ile aynı chicken-and-egg; kayıt tenant_id taşısa da bulmak için önce context gerekir. |
| **agents** | Print-agent X-Bridge-Token ile agent kaydı aranır → tenant agent'tan türer ama önce agent bulunmalı | **(a) HARİÇ → agent-auth resolution (login-resolution ADR ile)** | Token→agent lookup pre-context; users login sınıfı. app-katmanı `WHERE` telafi. |
| **print_jobs** | Agent **auth OLDUKTAN SONRA** pull edilir → tenant o an biliniyor | **(b/c) DAHİL — print-agent middleware `withTenant` wiring'i şart** | Enqueue tarafı (enqueue-*-job.ts) F3a'da order-tx içinde zaten sarıldı. Pull tarafı (generic puller) agent-auth middleware'inde resolved-tenant ile `withTenant`'a sarılmalı. |
| **tenant_settings** | (1) `store_date` DB trigger'ı INSERT sırasında okur (ADR-003 §11); (2) bootstrap/startup okuması | **(b) DAHİL — trigger uyumlu, bootstrap yolu audit** | Trigger, order INSERT'inin **aynı transaction**'ında koşar; o tx F3'te `withTenant`'a sarıldığı için `app.current_tenant_id` **zaten set** → trigger görür (uyumlu). Risk yalnız **startup/bootstrap pre-context** → migrator/admin bağlantısı ya da `withTenant(env TENANT_ID)`; F4d envanterinde taranır. |

**Özet:** users/refresh_tokens/agents → **HARİÇ + ertelenmiş** (seçenek a, gerekçe belgeli). print_jobs + tenant_settings → **DAHİL ama özel wiring**. Auth-akışını körlemesine `withTenant`'a sokmak (seçenek c) **reddedildi** — doğru çözüm login-resolution ADR'sinde tenant'ı önce çözmektir.

#### Karar 3 — Fazlama (F4a→F4e, kuplaj/risk'e göre; her faz ayrı PR — F3 slicing deseni)

Her faz = ayrı PR; aile içinde tablolar tek migration'da gruplanabilir ama `tenant-isolation.test.ts`'e **tablo başına** matris satırı + tablo başına `ENABLE`+`FORCE`+policy. Sıra artan-riske göre.

| Faz | Tablolar | Kuplaj / risk | Not |
|---|---|---|---|
| **F4a** — order-family children | `order_item_attributes` · `order_item_batches` · `order_no_counters` · `call_logs` · ~~`audit_logs`~~ (Amd3'te ERTELENDİ) | Çoğu consumer F3a/b'de order-tx içinde **zaten withTenant'lı** → en ucuz | `call_logs` KVKK Caller ID PII (ADR-040 pii.ts); cron_purger (Amd3) ile. `order_no_counters` order-create'te (F3a sarılı). **⚠️ `audit_logs` Amd3 F4a-kapsam-revizyonunda ERTELENDİ** — çapraz-kesen writeAudit (her domain yazıyor, çoğu context'siz) → tüm domain'ler withTenant'a sarıldıktan sonra ayrı son faz. §13.5 policy + cron_purger tasarımı Amd3'te hazır. |
| **F4b** — menu / catalog | `products` · `product_variants` · `product_attribute_groups` · `categories` · `category_attribute_groups` · `attribute_groups` · `attribute_options` | Okuma-ağırlıklı, düşük risk; `products.test.ts` cross-tenant iskeleti taşıyor | Menü sık yüklenir; `(tenant_id,...)` index prefix korunur. Attribute composite FK §6.5. |
| **F4c** — customer PII | `customers` · `customer_phones` · `customer_addresses` | **KVKK-kritik + bulkDelete dersi** — en dikkatli envanter | F3c'de `customers.bulkDelete` bound-db own-tx orders'a yazıyordu → escapee. customers repo own-tx taraması ZORUNLU. |
| **F4d** — infra / config | `tenant_settings` · `print_jobs` | Pre-context özel-wiring (Karar 2) | tenant_settings: bootstrap-audit + trigger-uyum. print_jobs: agent-pull middleware `withTenant`. |
| **F4e** — auth / pre-context (**ERTELENMİŞ**) | `users` · `refresh_tokens` · `agents` | Login/agent tenant-çözümüne bağlı | F4 data-fazlarında DEĞİL; **login-resolution ADR'sinde**. F4 boyunca app-katmanı `WHERE tenant_id` telafi. |

#### Karar 4 — Her faz için consumer-completeness reçetesi (F3 mekanizmasının F4 uyarlaması)

RLS-enable migration'ından ÖNCE, her F4 PR'ında: (1) **iki-kök grep envanteri** (`packages/db/src` VE `apps/api/src`, PR açıklamasına yazılır); (2) **repo own-tx / bound-db escapee taraması** (`repositories/*` içinde `.transaction()` + hedef-tablo; F3c `findByIdempotencyKey`/`bulkDelete` sınıfı — statik grep kaçırır); (3) **test-harness'a taşıma** (`app_tenant` rolü, [[feedback_rls_test_harness_app_tenant_role]]; süperuser testler maskeler); (4) **negatif-kontrol = kapsamın TEK kesin kanıtı** (sarılı site'ı sök → converted test kırmızı → geri sar); (5) **CI gate:** `ENABLE ROW LEVEL SECURITY`'li PR, grep-envanteri sarımı + `tenant-isolation.test.ts` matris satırı kanıtlanmadan **BLOCKER** (db-migration-guard).

#### Karar 5 — Kapsam-kilidi + deploy sırası

**Kapsam-kilidi:** F4 "güzel olur" değil — base ADR'de kilitli **B-planı / ikinci-tenant ön-koşulu**; charter §kapsam-kilidi ile uyumlu (multi-tenant'a hazır ama tek-box; sharding/Citus HEDEF DEĞİL). Sessiz büyüme yok: F4 = base ADR §Faz-4'ün somutlaşması.

**Deploy: F1–F3c batch F4'ten ÖNCE prod'a inmeli (F4a merge ön-koşul kapısı).** Gerekçe: (+) F1–F3c tamamlanmış/test-edilmiş birim, undeployed bekledikçe prod-drift büyür; (+) F3 deploy'unun özel sırası (`deploy.md §6.1` superuser BYPASSRLS + M4) **önce çekirdek 6 tabloda** doğrulanınca F4 deploy-şeklini de-risk eder; (+) tek-tenant prod'da RLS **davranış-nötr**; (+) M4 boot-assertion prod'da kanıtlanmadan daha fazla RLS yığmak güvenlik-ağını doğrulanmamış bırakır. Ara durum (F1–F3c prod'da, F4 tabloları RLS'siz) base ADR §Sonuçlar'ca kabul edilir.

#### Sonuçlar

- (+) İkinci-tenant öncesi tenant-verisi tablolarının **tamamı** DB-enforced izole; memory-based `WHERE` riski tenant-verisi için kapanır.
- (+) Pre-context engel matrisle çözülür; auth grubu bilinçle ayrılır; körlemesine auth-`withTenant` reddedilir.
- (−) 20 tablo (17 data + 3 ertelenmiş auth) → çok PR'lı uzun kuyruk; her faz grep-envanteri + negatif-kontrol emeği.
- (−) `users`/`refresh_tokens`/`agents` F4 sonunda hâlâ RLS'siz → ikinci-tenant tam-hazır DEĞİL; login-resolution ADR'si ayrı ön-koşul (açık kayıt).
- (−) tenant_settings bootstrap-audit + print_jobs agent-pull wiring atlanırsa startup/print sessiz kırılır → F4d negatif-kontrolü kritik.
- (−) `audit_logs` §13.5 NULL-tenant özel policy'si generic şablondan sapar → ayrı test.

#### Önerilen ilk F4 fazı

**F4a — order-family children**, **ancak F1–F3c prod deploy batch'i indikten SONRA.** Consumer'larının çoğu F3a/b'de zaten `withTenant`'lı → en düşük artımlı emek; `audit_logs` §13.5 özel-policy'si burada erken çözülür (sonraki fazlara örnek). İlk kalem: F4a iki-kök grep envanteri + `order_no_counters`/`call_logs` repo own-tx taraması + `audit_logs` NULL-tenant policy testi.

---

### Amendment 3 (Accepted) — F4a gece TTL-cleanup cron'unun RLS altında çalışması (cron-under-RLS)

- **Durum**: Accepted (S128, 2026-09-22 — ürün sahibi onayladı; açık soru **in-process ikinci pool KABUL** olarak çözüldü)
- **Tarih**: 2026-09-22 (Session 128)
- **İlişki**: ADR-041 (Accepted) + Amendment 1 + Amendment 2 (Accepted). Bu amendment, Amendment 2'nin F4a fazını ve §13.5 (Sistem-actor NULL + RLS policy şablonu) kilitli kararını **gerçekler**. Yeni kapsam açmaz.
- **Verify-first düzeltmesi (S128, Claude entegrasyonu):** Architect taslağı Karar 5 self-audit'i cron_purger ile INSERT ediyordu ama `000_init.sql:484` cron_purger'a yalnız `SELECT, DELETE` veriyor (INSERT yok). BYPASSRLS RLS-policy'yi atlar, **tablo GRANT'ini atlamaz** → düzeltme: Karar 3'e `GRANT INSERT ON audit_logs TO cron_purger` eklendi.

> **🔴 F4a KAPSAM REVİZYONU (S128, verify-first + ürün-sahibi onayı) — `audit_logs` ENABLE ERTELENDİ.** İmplementasyon envanterinde bulundu: `writeAudit` **çapraz-kesen** — her mutasyon domain'i (orders/payments ✓ F3a-wrapped, ama customers/menu/areas/attributes/csv **çoğu `writeAudit(deps.db,…)` = context'siz**) audit yazıyor. audit_logs'a RLS gelince tenant INSERT policy'si (`WITH CHECK … AND tenant_id IS NOT NULL`) context'siz her writeAudit'i **500'e düşürür** → canlı müşteri/menü işlemleri kırılır. Amd2'nin "audit_logs order-family → en ucuz" varsayımı YANLIŞ. **Karar:** audit_logs ENABLE, **tüm writeAudit-çağıran domain'ler withTenant'a sarıldıktan SONRA** (F4b menu + F4c customers + F4d sonrası) ayrı bir son fazda açılır. **F4a (revize) = order-family (order_item_attributes/order_item_batches/order_no_counters) + `call_logs`** (bounded: yalnız caller-id yazıyor).

**🟢 SONUÇ — cron_purger DA audit_logs fazına ERTELENDİ (F4a saf kod+migration, yeni prod infra YOK):** cron_purger'ı zorunlu kılan tek şey NULL-tenant işlemlerdi (audit sistem-actor DELETE + NULL self-audit INSERT) — bunlar `withTenant` ile çözülemez. audit_logs ertelendiği için **F4a'da bypass gerektiren hiçbir cron işlemi kalmıyor.** call_logs cron DELETE'i per-tenant → **`withTenant(tenantId)` ile sarılır** (generic policy context'le izin verir; call_logs tek-restoran/30-gün hacmi batch-limitin [10000] çok altında → tek küçük tx, lock-yığma riski yok). print_jobs/audit_logs cron'u F4a'da RLS'siz kaldığından (F4d/son-faz) app_tenant ile aynen çalışır. **cron_purger (Karar 1/2) + audit_logs policy (Karar 3) + self-audit (Karar 5) tasarımı, audit_logs fazına HAZIR bekler.** F4a'da uygulanan: call_logs policy (Karar 4) + call_logs cron withTenant sarımı + order-family.

#### Bağlam

Amendment 2, F4a'yı "order-family children + `call_logs` + `audit_logs`" olarak tanımladı ve `audit_logs` için "§13.5 özel policy" notu bıraktı; ancak **cron etkileşimi çözülmedi**. F4a'da bu tablolara RLS ENABLE+FORCE geldiğinde gece TTL-cleanup cron'u kırılacak. Doğrulanmış boşluk:

- **Cron uygulama pool'uyla koşuyor.** `apps/api/src/index.ts:180` → `startTtlCleanup({ pool, db })`; prod'da `DATABASE_URL` = **app_tenant** (NOBYPASSRLS). `apps/api/src/cron/ttl-cleanup.ts` her gece 03:30'da `deps.db` (app_tenant) ile: (a) `audit_logs` per-tenant + **sistem-actor `tenant_id IS NULL`** DELETE; (b) `call_logs` per-tenant DELETE (KVKK 30-gün); (c) `print_jobs` per-tenant DELETE (F4d); (d) her task sonunda **NULL-tenant** `audit.purge` self-audit INSERT (`writeAudit(deps.db, {tenantId: null, ...})`). Hiçbiri `withTenant` context'inde değil.
- **NULL-tenant işlemler `withTenant` ile ÇÖZÜLEMEZ.** `app.current_tenant_id` NULL'a set edilemez; RLS policy `= current_setting(...)::uuid` NULL satırla eşleşmez → sistem-actor DELETE ve NULL self-audit INSERT **BYPASSRLS zorunlu**.
- **Rol zemini hazır.** `000_init.sql:23` → `CREATE ROLE cron_purger BYPASSRLS NOLOGIN;`. `000_init.sql:484` → `GRANT SELECT, DELETE ON audit_logs, call_logs, print_jobs TO cron_purger;` (whitelist). Rol **NOLOGIN**; LOGIN+parola deploy zamanı verilir. Kodda ayrı `cron_purger` pool YOK. ⚠️ INSERT grant'i eksik (bkz. Karar 3 düzeltmesi).
- **GUC adı.** §13.5 taslağı `app.tenant_id` yazıyor; F1-F3c GERÇEKTE `app.current_tenant_id` kullandı (mig 054-057 + `withTenant.ts`). Kanonik GUC: **`app.current_tenant_id`**; §13.5'in `app.tenant_id` ifadeleri güncellenmiş sayılır (davranış aynı).
- **M4 boot-assertion sınırı.** M4 assertion **yalnız uygulama (app_tenant) pool'unu** kontrol eder (NOBYPASSRLS bekler). cron_purger AYRI pool → M4'ü tetiklemez; M4'ün garantisi (uygulama yolu RLS-bypass etmez) korunur.

#### Karar 1 — cron_purger ayrı BYPASSRLS pool (`CRON_DATABASE_URL`)

TTL-cleanup, uygulama pool'undan (app_tenant) ayrı, **`cron_purger` (BYPASSRLS)** rolüyle bağlanan ikinci bir `pg.Pool` kullanır (`CRON_DATABASE_URL`). `startTtlCleanup` bu ayrı pool + Kysely alır; tüm DELETE döngüleri ve self-audit INSERT bu bağlantı üzerinden koşar. Rol + GRANT'ler `000_init` ile mevcut; yalnız deploy adımı: LOGIN + parola + `CONNECTION LIMIT 2` (superuser → `deploy.md §6.1`, `migrator BYPASSRLS` deseni). Gerekçe: NULL-tenant DELETE/INSERT `withTenant` ile mümkün değil; en az kod değişikliği (yalnız executor bağlantısı değişir).

#### Karar 2 — Process boundary: in-process ikinci pool KABUL (açık soru)

MVP tek-box'ta cron API sürecinde in-process kalır; `CRON_DATABASE_URL` API process env'ine eklenir. Bu §13.5.A1'in "ayrı process" idealinden **bilinçli sapmadır** = kabul edilmiş risk. Azaltım: `CONNECTION LIMIT 2` + dar GRANT (yalnız 3 tablo, SELECT/DELETE + audit_logs INSERT). **✅ KARAR (S128, ürün sahibi):** in-process ikinci BYPASSRLS pool **KABUL** (2. tenant'a kadar); ayrı cron servisi multi-tenant tetikleyicisine ertelendi.

#### Karar 3 — `audit_logs` RLS policy seti (§13.5 → `app.current_tenant_id`) + cron_purger INSERT grant

F4a migration'ı `audit_logs` için:

```sql
ALTER TABLE audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_logs FORCE ROW LEVEL SECURITY;

-- (1) Tenant kullanıcısı: yalnız kendi tenant satırları (NULL HARİÇ).
CREATE POLICY tenant_select_audit ON audit_logs
  FOR SELECT TO app_tenant
  USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

-- (2) Admin sistem-SELECT: sistem-actor (NULL) + kendi tenant satırları.
CREATE POLICY system_select_audit_admin ON audit_logs
  FOR SELECT TO app_admin
  USING (tenant_id IS NULL
         OR tenant_id = current_setting('app.current_tenant_id', true)::uuid);

-- (3) Tenant INSERT: yalnız kendi tenant; NULL yazamaz.
CREATE POLICY tenant_insert_audit ON audit_logs
  FOR INSERT TO app_tenant
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true)::uuid
             AND tenant_id IS NOT NULL);

-- (4) DELETE policy YOK → app_tenant/app_admin silemez (fail-closed).
--     NULL INSERT + cross-tenant/NULL DELETE yalnız cron_purger (BYPASSRLS).

-- (5) 🔴 DÜZELTME (S128 verify-first): cron_purger self-audit NULL INSERT için
--     audit_logs INSERT yetkisi ŞART (000_init:484 yalnız SELECT,DELETE verdi).
--     BYPASSRLS policy'yi atlar, tablo GRANT'ini atlamaz.
GRANT INSERT ON audit_logs TO cron_purger;
```

- `current_setting(..., true)` (missing_ok) F1-F3c deseniyle tutarlı: GUC set edilmemişse NULL → fail-closed.
- **FORCE + BYPASSRLS teyidi:** `FORCE` tablo sahibini (migrator) de policy'ye tabi kılar; ancak **BYPASSRLS rol tüm policy'leri atlar** (FORCE değiştirmez) → cron_purger NULL-INSERT + tenant/NULL DELETE yapabilir. app_tenant DELETE policy yokluğu = silme imkânsız.
- **GRANT INSERT konumu:** F4a migration'ında (migrator-run, additive, forward-only §15). migrator audit_logs sahibiyse verir; değilse `deploy.md §6.1` superuser adımına düşer (BYPASSRLS deseni). `000_init:483` "DELETE whitelist only" yorumu bu düzeltmeyle genişler (audit_logs INSERT dahil, call_logs/print_jobs INSERT DEĞİL — onlarda self-audit yok).
- `audit_logs.tenant_id` NULL serbest (NOT NULL yok, §12.2).

#### Karar 4 — `call_logs` policy + cron mekanizması: tek mekanizma (cron_purger)

`call_logs` F4a'da generic tenant policy alır (F2/F3 deseni, ENABLE+FORCE):

```sql
ALTER TABLE call_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE call_logs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_call_logs ON call_logs
  FOR ALL TO app_tenant
  USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true)::uuid);
```

- **Cron DELETE:** _(Özgün tasarım: cron_purger BYPASSRLS ile — audit sistem-actor bypass'ıyla tek mekanizma.)_ **🟢 F4a REVİZYONU:** audit_logs (ve dolayısıyla cron_purger) ertelendiği için F4a'da call_logs cron DELETE'i **`withTenant(deps.db, tenantId, trx => batchDeleteCallLogs(trx, …))`** ile sarılır — per-tenant context generic policy'yi besler, bypass gerekmez. cron_purger tek-mekanizma birleştirmesi audit_logs fazında geçerli olur (o zaman NULL-tenant bypass zaten gerekli).
- **Yazma yolu (F4a implementasyonu, bu amendment DIŞI ama not):** caller-id normal **yazma+okuma** yolu (`repositories/call-logs.ts` + `routes/caller-id/index.ts` + `realtime/pending-caller-replay.ts`) app_tenant altında `withTenant`'a sarılmalı; envanter Amendment 2 Karar 4 reçetesiyle. Bu amendment yalnız policy + cron mekanizmasını kararlaştırır.

#### Karar 5 — Self-audit NULL INSERT: cron_purger ile koru (mevcut davranış)

`audit.purge` self-audit event'i `tenant_id: null` sistem-actor kalır, cron_purger (BYPASSRLS + Karar 3 INSERT grant) ile yazılır. Gerekçe: en az değişiklik + global metadata (toplam `deleted_count`) semantiği bir purge = tüm tenant'lar → tek NULL satır doğru model (§13.5.A4). Per-tenant'a çevirmek semantiği bozar.

#### Sonuçlar

- (+) F4a'da audit_logs/call_logs RLS sonrası gece cron kırılmaz; retention (KVKK 30-gün call_logs, 2-yıl audit) fail-closed RLS altında sürer.
- (+) Kod değişikliği minimum: DELETE/writeAudit mantığı aynı, yalnız executor cron_purger pool'una geçer.
- (+) Tek mekanizma (cron_purger) üç task'ı da (audit/call + F4d print) kapsar.
- (+) M4 korunur: app pool NOBYPASSRLS; cron_purger ayrı pool M4'ü tetiklemez.
- (+) **F4d ön-görüsü:** aynı cron_purger `print_jobs` retention'ını (F4d) da çözer — tek altyapı iki faz. §13.5 GRANT whitelist'inin gerçeklenmesi (sessiz büyüme değil).
- (−) İkinci DB rolü + connection string operasyonel yük (parola rotasyonu, `CONNECTION LIMIT 2`).
- (−) In-process ikinci BYPASSRLS pool §13.5.A1'den sapar (Karar 2 kabul edilmiş risk).
- (−) cron_purger deploy adımı (LOGIN+parola+INSERT grant) F4a migration'ından ÖNCE tamamlanmazsa ilk gece cron kırılır.

#### Deploy sırası (F4a RLS-migration prod'a inmeden ÖNCE)

`deploy.md §6.1` + `f3-rls-deploy-runbook.md` tarzı:

1. **cron_purger aktifle (superuser, migration DIŞI):** `ALTER ROLE cron_purger LOGIN PASSWORD '<vault>' CONNECTION LIMIT 2;`
2. **Secret + env:** `CRON_DATABASE_URL` secret store + API env; doğrula: `psql "$CRON_DATABASE_URL" -c "SELECT rolbypassrls FROM pg_roles WHERE rolname=current_user"` → `t`.
3. **Kod deploy:** `startTtlCleanup` ikinci pool'u kullanır; boot log'da ayrı bağlantı doğrulanır (RLS henüz kapalı → geri-uyumlu).
4. **F4a RLS migration:** audit_logs (Karar 3, INSERT grant dahil) + call_logs (Karar 4) + order-family ENABLE+FORCE + policy'ler.
5. **İlk gece doğrulaması:** 03:30 sonrası üç `audit.purge` sistem-actor event'i + retention metrikleri + hata log taraması.
6. **Geri alma:** F4a migration down (RLS DISABLE); cron_purger NOLOGIN geri alınabilir (ama FORCE altında app_tenant fallback'i fail-closed kırılır — beklenen).

#### Test maddeleri (Amendment 2 Karar 4 reçetesine F4a eklentisi)

Harness `app_tenant` altında ([[feedback_rls_test_harness_app_tenant_role]]):

- **Negatif kontrol (cron):** cron pool'u geçici app_tenant'a çevir → NULL DELETE + NULL self-audit INSERT **kırmızı** olmalı (BYPASSRLS gerekliliğini kanıtlar).
- **NULL self-audit:** cron_purger ile `audit.purge` NULL INSERT başarılı; app_tenant ile aynı INSERT `tenant_insert_audit` WITH CHECK ile reddedilir.
- **§13.5 admin SELECT:** app_admin NULL + kendi tenant satırlarını görür; app_tenant NULL satırları GÖRMEZ (metadata sızıntısı yok, §13.5.A4).
- **call_logs cross-tenant:** app_tenant tenant-A, tenant-B call_logs'u göremez/silemez; cron_purger her ikisini cutoff'ta siler.

---

### Amendment 4 (Accepted) — F4d-2: `print_jobs` RLS (migration 062) — baskı hattının sessiz-bozulma sınıfı + `cron_purger` F4d kapsamından ÇIKARILIR

- **Durum**: Accepted (S134, 2026-09-28)
- **Tarih**: 2026-09-28 (Session 134)
- **İlişki**: ADR-041 (Accepted) + Amd1 (F3) + Amd2 (F4 kapsam/fazlama) + Amd3 (cron-under-RLS). Bu amendment, **Amd2 Karar 3'ün F4d fazının ikinci ve son dilimini** (`print_jobs`) ve **Amd2 Karar 2'nin "print_jobs → (b/c) DAHİL, agent-pull `withTenant` wiring'i şart"** kararını gerçekler. Yeni kapsam AÇMAZ; tek bir ön-görüyü (Amd3 Sonuçlar (+) "aynı cron_purger F4d'yi de çözer") **geri alır**.
- **Kapsam**: 21 tablo → **22**. Yeni endpoint / RBAC değişikliği / UI değişikliği **YOK**. `agents` **hariç** (Karar 4).

> **🔴 AMD3 ÖN-GÖRÜSÜ DÜZELTİLİR — `cron_purger` F4d-2 kapsamı DIŞI.** Amd3, Sonuçlar bölümünde "(+) **F4d ön-görüsü:** aynı cron_purger `print_jobs` retention'ını (F4d) da çözer — tek altyapı iki faz" demişti. Bu ön-görü **çürütüldü** (Karar 1): `print_jobs` purge'ünde NULL-tenant pass'i **yok**, döngü per-tenant → `withTenant(tenantId)` yeterli, BYPASSRLS gereksiz. Amd3'ün cron_purger **tasarımı** (Karar 1 ayrı pool / Karar 2 in-process kabul / Karar 3 `audit_logs` policy + INSERT grant / Karar 5 NULL self-audit) **geçerliliğini korur** — yalnız devreye girme fazı değişir: cron_purger, gerçekten NULL-tenant yazan **`audit_logs` son-fazına** kalır. Pratik sonucu: **F4d-2 prod deploy'unda yeni DB rolü / LOGIN / parola / `CRON_DATABASE_URL` adımı YOKTUR.**

#### Bağlam

F4d-1 (`tenant_settings`, mig 061) S131'de canlı; prod'da **21 tablo** force-RLS, **deploy borcu sıfır** (`docs/ops/f3-rls-deploy-runbook.md:256`). Kalan iki dilim: **F4d-2 (`print_jobs`)** ve `audit_logs` son-fazı. Bu amendment birincisini kararlaştırır.

Amd2 Karar 4 reçetesiyle (iki-kök grep + own-tx escapee taraması) yapılan envanterde `print_jobs`'a dokunan **10 sorgu** bulundu; **4'ü güvenli, 6'sı sarılmamış**:

**Güvenli — miras yoluyla zaten context altında (sarım GEREKMEZ):** `apps/api/src/print/enqueue-bill-job.ts:192` · `enqueue-cancel-job.ts:219` · `enqueue-kitchen-job.ts:273` · `enqueue-packing-job.ts:240`. Dördünün de imzası `(db: Kysely<DB>, …)` — çağıran (`routes/orders.ts`, `routes/payments.ts`) **F3a'da sarılan** `withTenant` transaction'ını geçiriyor. Bu, F4c'de de doğrulanmış olan garantinin aynısı (`f3-rls-deploy-runbook.md:248` — "kâğıt fişler bu pencereden ETKİLENMEZ").

**Sarılmamış — RLS açılınca kırılır (risk sırasına göre):**

| # | Site | Yol | RLS altında ne olur |
|---|---|---|---|
| **1** | `apps/api/src/routes/print-jobs.ts:298-336` — claim `UPDATE print_jobs SET status='printing'` (inner `SELECT … FOR UPDATE SKIP LOCKED`), `.execute(deps.db)` **bare** | `GET /print/v1/jobs/next` | 0 satır → sonsuza dek **204 No Content** → **TÜM BASKI DURUR**, hata YOK |
| **2** | `print-jobs.ts:424-428` SELECT · `:484-494` UPDATE · `:505-509` SELECT | `POST /print/v1/jobs/:id/result` | 0 satır → `404 PRINT_JOB_NOT_FOUND` → job sonsuza dek `printing` → 90 s (`RECLAIM_STALE_SECONDS`) sonra reclaim → **aynı fiş tekrar tekrar basılır** |
| **3** | `apps/api/src/cron/ttl-cleanup.ts:407` — `batchDeletePrintJobs(deps.db, tenantId, cutoff)`, `purgePrintJobs` task'ı (`:386-456`) | Gece 03:30 TTL-cleanup | DELETE 0 satır, **exception YOK** (`catch` yalnız `logger.error`) → **KVKK retention sessizce ölür**, audit `deleted_count: 0` yazar |
| **4** | `apps/api/src/routes/printers.ts:226-240` — kuyruk derinliği raw SQL SELECT (kind × bucket `GROUP BY`) | Yazıcı yönetim ekranı | daima **`0/0`** → operatör tıkanan kuyruğu göremez |

**Mevcut tutarsızlık kanıtı:** #4'ün **aynı handler'ında, 38 satır altında** duran `catRows` sorgusu (`printers.ts:264`) **zaten `withTenant`'lı**. Yani bugün tek bir HTTP isteği içinde iki `print_jobs`/katalog sorgusu farklı context rejiminde koşuyor — Amd2 Karar 4'ün "statik grep kaçırır" uyarısının canlı örneği.

**Sözleşme ve kaynak hazır:** `withTenant` imzası (`packages/db/src/withTenant.ts:35`) `withTenant<T>(db, tenantId, fn: (trx) => Promise<T>)`; ilk statement `set_config('app.current_tenant_id', tenantId, true)` (**is_local** → tx'e bağlı, pool'a sızmaz); `tenantId` UUID değilse **transaction açılmadan `TypeError`** (fail-closed). Gereken tenant kaynağı **mevcut**: `apps/api/src/middleware/print-agent-auth.ts:137` → `req.tenantId = tenantId` (JWT `tid` claim'i + `agents` satırıyla teyit edilmiş). Amd2 Karar 2'nin "print_jobs agent **auth OLDUKTAN SONRA** pull edilir → tenant o an biliniyor" varsayımı **doğrulandı**.

#### Karar 1 — `cron_purger` F4d-2 kapsamı DIŞI; `purgePrintJobs` `withTenant(tenantId)` ile sarılır (Amd3 F4d ön-görüsü GERİ ALINIR)

`print_jobs` retention'ı **BYPASSRLS gerektirmez**. Üç doğrulanmış gerekçe:

1. **NULL-tenant pass'i yok.** `cron/ttl-cleanup.ts:20` başlık yorumu açıkça şunu diyor: *"call_logs/print_jobs: yalnız tenant-loop (system-actor yok)"*. `purgePrintJobs` (`:386-456`) `listTenantIds` (`:189`) üzerinden **per-tenant** döner; `tenant_id IS NULL` ikinci pass'i `audit_logs`'a özgüdür. Generic tenant policy her tenant'ın kendi satırlarını silmeye **izin verir**.
2. **cron_purger bugün kodda hiç yok.** `CRON_DATABASE_URL` kod tabanında **0 eşleşme** (⚠️ S134 nüansı: değişken lokal `.env.local`'de tanımlı ama `pos_dev`'e işaret ediyor ve **hiçbir kod onu okumuyor** — ileriye dönük bir placeholder; kararı etkilemez); `cron_purger` rolüyle bağlanan `pg.Pool` YOK. Rol yalnız tanım (`000_init.sql:23` — `BYPASSRLS NOLOGIN`) + grant (`:484` — `SELECT, DELETE`) olarak duruyor. Amd3 Karar 1/2'yi F4d-2'ye çekmek, **gerekmediği hâlde** prod'a ikinci BYPASSRLS bağlantısı sokmak olurdu — ADR-041 base tezine (bypass yüzeyini minimumda tut) aykırı.
3. **Emsal:** Amd3'ün kendi F4a revizyonunda `call_logs` için verdiği karar **birebir aynıdır** ("per-tenant → `withTenant(tenantId)` ile sarılır; bypass gerekmez").

**Karar:** `purgePrintJobs`'un DELETE döngüsü `withTenant` altına alınır (sarımın tam konumu **Karar 3**'te — helper'ın içindeki batch döngüsü). **`audit.purge` self-audit INSERT'i bu fazda DEĞİŞMEZ** — `audit_logs` hâlâ RLS'siz olduğundan `tenant_id: null` yazımı app_tenant ile aynen çalışır (Amd3 Karar 5 semantiği korunur, cron_purger'a geçiş `audit_logs` fazında olur).

**Sonuç:** **F4d-2 prod deploy'u yeni rol / LOGIN / parola / secret / env adımı GEREKTİRMEZ.** F4d-1 gibi saf kod + migration dilimidir.

#### Karar 2 — Long-poll claim sarımı **döngünün İÇİNE** (iterasyon başına bir kısa tx)

`print-jobs.ts:288-352` `for(;;)` long-poll döngüsü (`DEFAULT_WAIT_SECONDS=5`, `MAX_WAIT_SECONDS=25`, `POLL_INTERVAL_MS=500`). `withTenant` sarımı, **her iterasyondaki TEK claim UPDATE'inin etrafına** konur → iterasyon başına bir kısa transaction.

**Gerekçe (semantik değişmez):** claim **tek statement**'tır — yani bugün hâlihazırda implicit tek-statement transaction içinde koşuyor. `withTenant`'ın açık `BEGIN/COMMIT`'i bu statement'ın atomikliğini, `FOR UPDATE SKIP LOCKED`'ın race-free'liğini ve reclaim anti-starvation sıralamasını (`ORDER BY (status='printing'), created_at`) **birebir korur**. İki agent aynı job'a yarıştığında davranış aynı kalır: biri kilidi alır, diğeri satırı atlar.

**REDDEDİLEN alternatif — tüm `for(;;)` döngüsünü tek `withTenant` tx'ine almak:** (−) 25 saniyeye kadar **açık transaction**; (−) o süre boyunca pool client tutulur (her bağlı agent bir client rehin alır); (−) uzun-ömürlü tx `VACUUM`'un ölü satırları toplamasını o pencere boyunca engeller — `print_jobs` yüksek-devirli bir kuyruk tablosu olduğu için bu ucuz değil; (−) `f3-rls-deploy-runbook.md` N1 guard'ının ("uzun txn yok") yapısal olarak ihlali.

**Kabul edilen maliyet:** poll başına **2 ek roundtrip** (`BEGIN` + `set_config`). 500 ms poll aralığında ve tek-box lokal ağda önemsiz; ölçülebilir bir p95 etkisi beklenmez.

#### Karar 3 — Batch purge sarımı **batch döngüsünün İÇİNE** (batch başına bir tx), sarım **helper'ın içinde**

`batchDeletePrintJobs` (`cron/ttl-cleanup.ts:162-175`) `LIMIT 10000` (`BATCH_LIMIT`) ile döngüde tekrar eder. **Her batch ayrı transaction** olur.

**Gerekçe:** Amd3'ün `call_logs` için yazdığı "hacim batch-limitin çok altında → tek küçük tx sorun değil" gerekçesi `print_jobs`'ta **GEÇERSİZDİR** — fiş hacmi (sipariş başına mutfak + paket + adisyon + iptal fişleri) `call_logs`'tan belirgin biçimde büyüktür ve 30-günlük birikimi birden fazla batch'e yayılabilir. Tüm batch döngüsünü tek tx'e almak `10 000 × N` satırlık DELETE'in kilidini tek tx'te yığar; gece 03:30 penceresi bile uzun-tx üretmemelidir (Karar 2 ile aynı N1 gerekçesi).

**Sarımın konumu — ⚠️ implementasyon düzeltmesi (S134, kod yapısı doğrulandı):** `withTenant` **`batchDeletePrintJobs`'un İÇİNE**, kendi `for(;;)` döngüsünün içine konur.

Bu amendment'ın ilk taslağı sarımı çağıran `purgePrintJobs`'a koyuyordu. Kod okunduğunda bunun **bu kararın kendi amacını yok ettiği** görüldü: batch döngüsü çağıranda değil, **helper'ın İÇİNDE**dir (`ttl-cleanup.ts:159` `for(;;)`). Dolayısıyla çağırana konan tek bir `withTenant`, döngünün tamamını — yani `10 000 × N` satırın hepsini — **tek transaction'a** alır; tam olarak yukarıdaki gerekçenin engellemek istediği şey. Per-batch sarımı çağıranda elde etmek, batch döngüsünü helper'dan çağırana taşımayı gerektirirdi (gereksiz refactor).

Gerekçe (revize): (a) sarım döngünün içinde olduğu için **batch başına bir tx** fiilen sağlanır; (b) yan fayda — yeni bir çağıran sarımı unutamaz; bu, F4d-1'in `tz.ts`/`tenant-info.ts`'te sarımı helper'a gömme deseniyle aynı hizadadır. **Bedeli (kabul):** helper artık executor-agnostik **değildir** — `db` parametresi bir `Transaction` OLAMAZ (`withTenant` kendi tx'ini açar; nested `BEGIN`). Çağıran `deps.db` (Kysely) verir ve bu kısıt helper'ın JSDoc'una yazılır. `batchDeleteCallLogs` çağıranda sarılı kalır (o hacim tek tx'e sığar) — iki helper'ın deseni bilinçli olarak farklıdır, ayrımın gerekçesi hacimdir.

#### Karar 4 — `agents` bu fazda RLS'siz KALIR (F4e / login-resolution ADR'si)

> **F4e consumer envanteri — bu 4 satır önceden yazılı (S134 security-reviewer bulgusu).** `agents` force-RLS'e girdiğinde fail-closed olacak context'siz okumalar: `middleware/print-agent-auth.ts:107` (her agent isteğinin auth lookup'ı) · `routes/print-jobs.ts:597` · `:623` · `:734` (register + refresh). Dördü de `deps.db`'yi context'siz okur. Sonuç **tüm agent auth 401 → baskı sessizce durur** — yani F4e, F4d-2'nin sessiz-bozulma sınıfını `agents` üzerinden tekrar üretir. K6 alarmı bu yüzden F4e'den ÖNCE kodlanmalı.
>
> **F4e'de kapatılacak ikinci bulgu — register fingerprint oracle (S134, aynı denetim).** `routes/print-jobs.ts:622-640` `fpExisting` sorgusu `device_fingerprint`'i **tenant filtresi olmadan** tüm tenant'larda arar; `409 AGENT_FINGERPRINT_CONFLICT` ↔ `200` ayrımı, geçerli bir apiKey taşıyan çağırana "bu cihaz başka bir tenant'ta kayıtlı" bilgisini verir. `agents` RLS'siz olduğu için DB katmanı durdurmuyor. Sömürü maliyeti yüksek, etki düşük → F4e'de tenant-scoped sorgu **veya** jenerik 409.

`agents`, `print_jobs` ile aynı "print" ailesinde görünse de **auth / pre-context sınıfındadır**: `print-jobs.ts:566` / `:592` / `:617` / `:703` register + refresh akışı **pre-auth** koşar — tenant henüz çözülmemiştir, agent kaydını bulmak için token lookup gerekir. Bu, Amd2 Karar 2'nin `users`/`refresh_tokens` için verdiği **aynı chicken-and-egg** durumudur. Dolayısıyla `agents` RLS'i mimari olarak **F4e login-resolution ADR'sine bağlıdır**; F4d-2'ye çekmek agent register/refresh'i kırar (körlemesine auth-`withTenant` = Amd2'de reddedilen seçenek c). F4d-2 sonrası **22/23** tenant-scoped tablo RLS'te; kalanlar `agents` · `users` · `refresh_tokens` (F4e) + `audit_logs` (son-faz).

**F4e için gözlem alanı olarak kaydedilir (şimdi düzeltme YOK):** `print-jobs.ts:263-275` — `agents.declared_kinds` fire-and-forget UPDATE'i `.catch(() => {})` ile hatayı **sessizce yutuyor**. `agents` RLS'e alındığında bu yol sarım eksik kalırsa yazıcı-yönetim uyarısı **hiç yanmaz**. F4e envanterinde bu site açık madde olarak taşınır.

#### Karar 5 — SESSİZ-BOZULMA SINIFI: kapsamın kanıtı yeşil test DEĞİL, **negatif kontrol**

Bu fazın tanımlayıcı özelliği: **dört kırılmanın hiçbiri exception üretmez.** `204 No Content` · `404 PRINT_JOB_NOT_FOUND` · `deleted_count: 0` · `0/0` — dördü de HTTP/log düzeyinde **"normal" yanıt** desenleridir.

Bu, F4c'nin gürültülü 500'lerinden farklıdır ve F4d-1'in defansif default'larından (`?? 'Europe/Istanbul'`) **daha sinsidir**: F4d-1'de sessizce bozulan şey rapor gün penceresiydi (geriye dönük düzeltilebilir); burada sessizce duran şey **ürünün en görünür işlevi — kâğıt fiş baskısı**. #2'nin sonucu ayrıca **veri-görünür bir yan etki** üretir: aynı fişin tekrar tekrar basılması (90 s reclaim döngüsü), yani "kırılma sessiz, belirtisi kağıt israfı" gibi teşhisi zor bir tabloya dönüşür.

**Karar:** F4d-2'nin consumer-completeness kapsamı **yeşil testle kanıtlanmış sayılmaz**. Kanıt, **her sarımın tek tek sökülmesiyle** üretilir: sarım sökülünce ilgili `app_tenant` izolasyon testi **kırmızıya dönmeli**, sonra geri sarılmalı. Altı sarım → altı negatif-kontrol kanıtı, PR açıklamasına yazılır (Amd2 Karar 4 madde 4'ün bu faza özgü zorunlu hâli; [[feedback_rls_consumer_completeness_audit]] + [[feedback_test_picked_non_triggering_case]]).

#### Karar 6 — Sentry alarm deseni genişletilir (mevcut RLS-regresyon alarmı bu fazı KAÇIRIR)

Mevcut RLS-regresyon alarmı (ADR-040 Sentry EU) **0-satır / 500 / `permission denied`** desenlerini arıyor. F4d-2'nin dört kırılması bu desenlerin **hiçbirine** uymaz — `204` ve `deleted_count: 0` sağlıklı yanıtlardır. Alarm sorgusuna eklenecek iki desen:

- **(a) Baskı-durması dedektörü:** bir agent'ın **ardışık N poll'unda sürekli `204`** dönerken, aynı tenant'ın kuyruğunda **`queued` statülü job varken**. ("Sürekli 204" tek başına normaldir — boş kuyruk. Alarmı tetikleyen **birleşimdir**.)
- **(b) Retention-ölümü dedektörü:** `audit.purge` event'inde `table: 'print_jobs'` **+** `deleted_count: 0`. (KVKK retention'ının sessizce ölmesinin tek gözlemlenebilir izi budur.)

Bu, F4d-1'in alarm-deseni genişletmesiyle (`23503` + `'tenant_settings missing'`, mig 061 başlığı) aynı sınıf bir karardır: **her RLS fazı, kendi sessiz-bozulma desenini alarma ekler.**

> **🔄 GÜNCEL DURUM (S134 — ADR-041 Amendment 6 ile kapatıldı; bu karar ARTIK TEK BAŞINA OKUNMAMALI):**
> - **(b) retention-ölümü dedektörü: ✅ KODLANDI** — `apps/api/src/cron/retention-watchdog.ts` (09:00 schedule). Ayrıca Amd6 kapsamı genişletti: yalnız `print_jobs`+`deleted_count:0` değil, **üç task için iz yokluğu** ve `call_logs`+`0` da alarm üretir. ⚠️ `audit_logs` için `deleted_count: 0` **bilerek muaf** (2 yıl retention → ilk gerçek silme 2028; muafiyetsiz her gün yanlış alarm çalardı).
> - **(a) baskı-durması dedektörü: ❌ REDDEDİLDİ (Amd6 K6).** Bu maddenin öncülü — "kırılma sessizdir" — **hatalıydı**: baskının durması operasyonel olarak sessiz değildir (mutfak fişi gelmezse aşçı saniyeler içinde fark eder) ve yazıcı yönetim ekranı kuyruğu zaten gösteriyor (ADR-032 Amd2). Üstelik yazıcı kağıdı bitince de tetiklenip **yanlış-pozitif** üretir, alarm yorgunluğu yaratıp (b)'nin sinyalini gömerdi. **Açık borç olarak taşınmıyor, kapatılmış sayılıyor.** Yeniden açılırsa doğru formülasyon "agent heartbeat VAR ama N dakika claim YOK" olur (kağıt/cihaz arızasını ayırır).
> - **Bu kararın Sentry tarafı da yeniden değerlendirildi:** Sentry yalnız **exception** görüyor (`sentry.ts` → `captureException`), yani bir Sentry **kuralı** bu desenleri hiç göremezdi; alarm zorunlu olarak uygulama kodunda bir aktif kontrol olmak durumundaydı (Amd6 Bağlam).
>
> **🔄 İKİNCİ GÜNCELLEME (S135 — ADR-041 Amendment 7 + Düzeltme 1, 2026-10-05/06). Bu karar F4e için NİHAİ olarak kapandı, ama Amd6'dakinden FARKLI bir mekanizmayla:**
> - **(a) yine reddedildi — üçüncü kez, gerekçesi GÜÇLENEREK.** Amd7 K8 Desen C'yi (ardışık N poll `204` + kuyrukta `queued`) yeniden değerlendirdi: üç yüksek sesli belirti (`401 AGENT_REVOKED` print-agent log'una düşer · mutfak fişi gelmez, aşçı saniyeler içinde fark eder · yazıcı yönetim ekranı kuyruğu gösterir) F4e verisiyle **teyit edildi**. Ek gerekçe: Desen C poll/claim katmanını izler, oysa F4e'nin gerçek sessiz deseni **gözlem yazımının `rowCount`'undadır** → Desen C **yanlış katmana** bakıyor.
> - **(b)'nin kapsamı DARALTILDI.** Amd6 Sonuçlar (+)2 *"F4e'nin güvenlik ağı hazır"* diyordu; bu **fazla genişti**. Retention watchdog yalnız `audit_logs`'taki üç `audit.purge` izini okur — `agents` RLS'i kırılsa bile gece cron'u `cron_purger` altında normal koşar ve watchdog **tertemiz yeşil kalır**. Watchdog F4e'nin **baskı tarafını KAPSAMAZ**.
> - **🔴 F4e'nin dedektörü AYRI bir mekanizmadır ve Amd7 K5 DEĞİLDİR.** Amd7 K5/K8 başlangıçta *"sarım eksikse `42501` `catch`'e düşer"* varsayıyordu; bu öncül `pos_test`'te `app_tenant` altında, `current_user` teyitli ölçümle **çürütüldü**: force-RLS'te context'siz UPDATE/DELETE/SELECT **hata fırlatmaz**, `USING` yüklemi satırı görünmez kılar ve komut `rowCount=0` ile **başarıyla** döner (`42501` yalnız `WITH CHECK` ihlalinde veya eksik GRANT'te gelir). Gerçek dedektör **Düzeltme 1 (3b)**'dir: gözlem yazımlarında **`rowCount === 0` → `logger.error` + `captureError`**. Gerçeklendi (`apps/api/src/observability/reportZeroRowUpdate.ts` + 4 case birim testi, negatif kontrolü üretildi).
> - **Amd4 K6'nın kuralı** (*"her RLS fazı kendi sessiz-bozulma desenini alarma ekler"*) F4e için **karşılanmış sayılır — (3b) canlı olduğu için.** Bu karar artık açık DoD borcu taşımaz; yeni cron, schedule veya yüzey açılmadı.

#### Karar 7 — Deploy penceresi: yoğun saat DIŞI; migration↔restart arası minimize; **fiş KAYBI olmaz**

`f3-rls-deploy-runbook.md:213`'te kilitli sıra **kod ÖNCE, RLS SONRA** olduğu için "eski kod × RLS" penceresi normalde **hiç oluşmaz** (F4d-1'de `:210` notuyla bu zaten düzeltildi); kalan tek kesinti her deploy'da olan `pm2 restart`'ın birkaç saniyesidir. Yine de F4d-2 için **yoğun saat dışı** koşulur, çünkü sıranın herhangi bir nedenle bozulduğu senaryoda (migration restart'tan önce koşarsa) o saniyelerde eski kod (sarımsız) **claim yapamaz → baskı durur** ve bu sessizdir.

**Operatöre açık teminat (paniklememesi için):** **fiş KAYBI olmaz.** Claim başarısız olduğunda job `queued` statüsünde kalır; restart sonrası yeni kod ilk poll'da onu çeker ve basar. Gecikme = pencere süresi, veri kaybı = **sıfır**. Aynı şekilde `enqueue-*` yolları sipariş tx'inin context'ini miras aldığı için pencere boyunca **kuyruğa yazma çalışmaya devam eder** (F4c'de doğrulanmış garanti, `runbook:248`).

**Deploy sonrası smoke (F4d-2'nin kırabileceği yollar):** (1) gerçek yazıcıdan **bir mutfak fişi** + (2) **bir paket fişi** (müşteri PII payload'ı) bas; (3) yazıcı yönetim ekranında kuyruk derinliğinin **`0/0` DEĞİL, gerçek** olduğunu gör; (4) ertesi sabah `audit.purge` event'inde `print_jobs` için **`deleted_count > 0`** (veya cutoff'ta gerçekten silinecek satır yoksa DB'den teyit) doğrula.

**ACİL ROLLBACK (operatör manuel, migration DIŞI):**

```sql
ALTER TABLE public.print_jobs NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.print_jobs DISABLE ROW LEVEL SECURITY;
```

Rollback sonrası baskı **hemen** çalışmaya devam eder — yeni kodun `withTenant` sarımları RLS kapalıyken zararsızdır (okunmayan bir GUC set eder). `migrator` BYPASSRLS geri ALINMAZ; diğer 21 tablonun RLS'i açık kalır.

#### Migration — `packages/db/migrations/062_rls_print_jobs.sql`

Şablon **`061_rls_tenant_settings.sql` birebir** (F2→F4d-1 deseni):

```sql
ALTER TABLE public.print_jobs ENABLE ROW LEVEL SECURITY;
-- FORCE: tablo sahibi/app rolü bile bypass edemez (yalnız ENABLE yetmez).
ALTER TABLE public.print_jobs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS print_jobs_tenant_isolation ON public.print_jobs;
CREATE POLICY print_jobs_tenant_isolation ON public.print_jobs
  USING (tenant_id = nullif(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.current_tenant_id', true), '')::uuid);
```

- **Forward-only** (ADR-003 §15), **idempotent** (§16 — `DROP POLICY IF EXISTS` sayesinde up→up güvenli tekrar), **DOWN migration YOK** (ev-deseni; runner yalnız `node-pg-migrate up` koşar). Acil geri alma Karar 7'deki manuel iki satırdır.
- **Superuser ön-koşulu YOK:** `migrator` BYPASSRLS F2'de `deploy.md §6.1`'e taşındı, prod'da bir kez koşuldu, **kalıcı**. `app_tenant` (runtime) NOBYPASSRLS → RLS'e tabidir; DML yetkisi prod pre-flight'ında doğrulanır (S/I/U/D = t|t|t|t).
- **Migration başlığına yazılacak zorunlu notlar** (061'in yaptığı gibi, kod-yorumu = ikinci savunma hattı): sarılan 6 site listesi · miras yoluyla korunan 4 `enqueue-*` site'ı · **SESSİZ-BOZULMA SINIFI** uyarısı (Karar 5) · Sentry desenleri (Karar 6) · deploy penceresi + "fiş kaybı olmaz" teminatı (Karar 7) · acil rollback satırı.
- **Migration numara çakışması kontrolü:** merge öncesi `gh pr list --state open` ile 062'yi başka açık PR'ın kullanmadığı doğrulanır ([[feedback_pr_merge_collision_avoidance]]).

#### Index kararı — `print_jobs` üzerindeki mevcut index'lere DOKUNULMAZ

Ek index **eklenmez**, mevcutlar **değiştirilmez**. Gerekçe: (a) policy tamamen `tenant_id` eşitliği üzerinden çözülür ve `print_jobs`'un sıcak yolu olan claim sorgusu **zaten `tenant_id` yüklemlidir** — policy planlayıcıya yeni bir erişim deseni sokmaz, var olanı yeniden kullanır; (b) F4b'de kilitlenen kural (`(tenant_id, …)` index prefix'i korunur) burada ihlal edilmiyor; (c) canlı-veri üzerinde index ekleme ADR-031 K12 Amd (2026-07-13) uyarınca `CONCURRENTLY` + ölçülebilir tetikleyici gerektirir — F4d-2'nin böyle bir tetikleyicisi yok. Ölçülebilir claim-latency regresyonu gözlenirse ayrı bir amendment konusudur (sessiz kapsam büyümesi yok).

#### İzolasyon testi kabul kriterleri

**Harness zorunluluğu:** `tenant-isolation.test.ts` **dual-pool**; uygulama sorguları **`app_tenant` (NOBYPASSRLS)** rolü altında koşar. Süperuser harness bu fazda **sahte-yeşil** verir — RLS policy'si atlandığı için altı sarımın hiçbiri test edilmemiş olur ([[feedback_rls_test_harness_app_tenant_role]]).

| # | Kriter | Kanıt |
|---|---|---|
| 1 | **Claim izolasyonu** — tenant-A context'i, tenant-B'nin `queued` job'unu **claim EDEMEZ**; tenant-A'ya `204` döner, tenant-B'nin job'u `queued` kalır | `GET /print/v1/jobs/next` |
| 2 | **Result izolasyonu** — tenant-A, tenant-B'nin `printing` job'una sonuç **YAZAMAZ** (`404 PRINT_JOB_NOT_FOUND`); job'un statüsü değişmez | `POST /print/v1/jobs/:id/result` |
| 3 | **Kuyruk-sayımı izolasyonu** — tenant-A'nın kuyruk derinliği tenant-B'nin job'larını **SAYMAZ**; kendi job'ları için **non-zero** döner (sıfır = context kopuk) | `printers.ts:226-240` |
| 4 | **Pozitif yol (regresyon kapısı)** — her tenant **kendi** job'unu claim eder, sonucunu yazar, kuyruğunda görür; `enqueue-*` yolları sipariş tx'i altında yazmaya devam eder | 4 `enqueue-*` + claim + result |
| 5 | **Cron retention** — `purgePrintJobs` **her tenant'ın kendi** cutoff-öncesi job'unu siler (`deleted_count > 0`); bir tenant'ın purge'ü diğerinin satırlarına **dokunmaz**; `withTenant` sarımı olmadan aynı test **0 satır** görür | `cron/ttl-cleanup.ts:386-456` |
| 6 | **Fail-closed** — context hiç set edilmemiş bağlantı `print_jobs`'ta **0 satır** görür ve INSERT'i `WITH CHECK` ile reddedilir | generic policy |
| 7 | **NEGATİF KONTROL (Karar 5 — kapsamın TEK kesin kanıtı)** — altı sarımın **her biri tek tek** sökülünce ilgili `app_tenant` testi **kırmızıya** dönmeli, sonra geri sarılmalı. Altı kanıt PR açıklamasına yazılır | 6 site × 1 |

**Test-DB notu:** lokal test DB'si `pos_dev`'den ayrı olmalı ([[feedback_local_test_db_separate]]); `print_jobs` FK cleanup zinciri `orders`'a bağlı olduğundan teardown sırası `print_jobs → order_items → orders` ([[feedback_cross_fk_test_cleanup_chain]]).

#### Sonuçlar

- (+) 22 tablo force-RLS: baskı kuyruğu artık DB-enforced izole. Paket fişi payload'ı **müşteri adı + telefon + adres** taşıyor (`kvkk-data-inventory.md:106`) → F4c'nin PII izolasyonundaki **son boşluk** kapanır.
- (+) `withTenant`'lı / sarımsız iki rejimin aynı handler içinde bir arada koştuğu tutarsızlık (`printers.ts:240` vs `:264`) giderilir.
- (+) **Yeni prod infra YOK** (Karar 1): rol/parola/secret adımı gerekmez; F4d-1 gibi saf kod + migration → deploy riski F4a/F4b sınıfında.
- (+) Bypass yüzeyi büyümez: `cron_purger` hâlâ **kodda hiç kullanılmıyor**; ilk kez `audit_logs` fazında devreye girer.
- (+) Sentry alarmı iki yeni desenle baskı-durmasını ve retention-ölümünü **gözlemlenebilir** kılar (Karar 6).
- (−) **Sessiz-bozulma sınıfı en yüksek risk seviyesi:** eksik tek bir sarım → **tüm baskı durur** ve hiçbir hata log'lanmaz. Azaltım: 7 kabul kriteri + 6 negatif kontrol + Sentry (a) deseni. Bu fazda "test yeşil" yeterli kanıt **değildir**.
- (−) Long-poll'da poll başına 2 ek roundtrip (Karar 2 kabul edilmiş maliyet).
- (−) `agents` RLS'siz kalıyor → print-agent auth yolu hâlâ yalnız app-katmanı `WHERE tenant_id`'ye dayanıyor; ikinci-tenant tam-hazır **değil** (F4e açık kaydı, Karar 4).
- (−) `audit_logs` son-fazı hâlâ açık: F4d-2 sonrası `audit.purge` self-audit'i app_tenant ile NULL yazmaya devam eder; o faz geldiğinde Amd3 Karar 3/5 + cron_purger deploy adımı **tek seferde** gelir.
- (−) Amd3'ün "tek altyapı iki faz" ön-görüsü geri alındığı için cron_purger tasarımı **iki oturum daha kullanılmadan bekler** → tasarım-bayatlaması riski (`audit_logs` fazında Amd3 yeniden doğrulanmalı).

#### 🔴 Kardeş artefaktlar — implementer bu listeyi TAMAMLAMADAN dilimi kapatmaz

[[feedback_adr_sibling_drift]]: amendment'ler kardeş dosyayı unutuyor ve bu canlı bug'a dönüşüyor. F4d-2 için güncellenmesi **zorunlu** dosyalar:

- [ ] **`docs/ops/f3-rls-deploy-runbook.md:204`** — F4d-2 satırındaki `yazılmadı` → `✅ canlı (S134)` (deploy sonrası; merge'te `main'de, deploy bekliyor`).
- [ ] **`docs/ops/f3-rls-deploy-runbook.md:258`** — "Bilinen sınırlar" notu: `Kalan: F4d-2 (print_jobs + cron_purger) ve audit_logs son-fazı HENÜZ yazılmadı` → F4d-2 düşer **ve** parantezdeki **`+ cron_purger` ibaresi SİLİNİR** (Karar 1: cron_purger F4d-2 kapsamı değil, `audit_logs` fazına ait). `:256` "Deploy borcu SIFIR" satırı F1→F4d-2 olarak güncellenir.
- [ ] **`docs/ops/f3-rls-deploy-runbook.md` F4 reçete bölümü** — F4c'nin "RESTORAN KAPALIYKEN KOŞ" alt-bölümü (`:239-253`) deseninde bir **F4d-2'ye özel** alt-bölüm: yoğun saat dışı + "fiş KAYBI olmaz" teminatı + 4 maddelik baskı smoke'u + acil rollback satırı (Karar 7).
- [ ] **`docs/context-anchor.md` §2** — S134 satırı (session kapanışının tek giriş kapısı, [[feedback_session_close_anchor]]).
- [ ] **`.claude/plans/active-plan.md`** — F4d-2 dilimi kapanış durumu + sıradaki dilim `audit_logs` son-fazı (F4e ayrı ADR).
- [ ] **`docs/compliance/kvkk-data-inventory.md:106-107`** — `print_jobs.payload.bytesBase64` retention satırları: RLS/izolasyon durumu belirtiliyorsa `print_jobs` force-RLS'e alındı olarak güncellenir; belirtilmiyorsa **değişiklik yok** (kontrol edilip PR'da "denetlendi, güncelleme gerekmedi" olarak yazılır — sessizce atlanmaz).
- [ ] **`.claude/memory/scratchpad.md`** — açık soru olarak: `agents` `declared_kinds` fire-and-forget `.catch(()=>{})` yutması (Karar 4) F4e envanterine taşınacak madde.

---

### Amendment 5 (Accepted) — `audit_logs` son-fazı (migration 063): çapraz-kesen `writeAudit` + `cron_purger` BYPASSRLS pool; `app_admin` policy'si ÇIKARILIR

- **Durum**: Accepted (S134, 2026-09-29)
- **Tarih**: 2026-09-29 (Session 134)
- **İlişki**: ADR-041 (Accepted) + Amd1 (F3) + Amd2 (F4 kapsam/fazlama) + Amd3 (cron-under-RLS) + Amd4 (F4d-2 `print_jobs`). Bu amendment, **Amd3'ün F4a kapsam-revizyonunda ertelediği `audit_logs` ENABLE'ını** ve **Amd3 Karar 1/2/5'in `cron_purger` tasarımını** gerçekler. Amd3'ün hazır beklettiği tasarımı **iki noktada düzeltir** (K1: `app_admin` policy'si çıkarılır; K2: env yokluğunda fail-fast) ve **Amd4 K3 ile kesişimini** açıkça kararlaştırır (K5). Yeni kapsam AÇMAZ.
- **Kapsam**: 22 tablo → **23**. Yeni endpoint / RBAC değişikliği / UI değişikliği **YOK**. **RLS kampanyasının data-fazları BİTER**; kalan yalnız F4e (`users` · `refresh_tokens` · `agents`, login-resolution ADR'si).

> **🔴 AMD3 KARAR 3 REVİZE EDİLİR — `system_select_audit_admin` (app_admin) policy'si ÇIKARILIR.** Amd3 Karar 3, `audit_logs` policy setine `FOR SELECT TO app_admin USING (tenant_id IS NULL OR tenant_id = …)` maddesini koymuştu. Bu madde migration 063'e **yazılmaz** (gerekçe K1). Amd3'ün dört-rol modeli **ROL olarak korunur** — `app_admin` şemada durur, sadece bir policy iliştirilmez. Policy seti böylece diğer 22 tabloyla **birebir generic** kalır + tek sapma: INSERT'te `tenant_id IS NOT NULL` koşulu.

#### Bağlam

Amd4 sonrası prod'da **22 tablo** force-RLS, **deploy borcu SIFIR**. `audit_logs` Amd3'ün F4a kapsam-revizyonunda ertelenmişti; gerekçe: `writeAudit` **çapraz-kesen** bir yazma yoludur — her mutasyon domain'i çağırır ve bir kısmı context'siz koşar. Amd3 o gün envanteri sayıya bağlamamıştı. Bu amendment envanteri **dosya:satır düzeyinde kapatır**.

**Doğrulanmış `writeAudit` envanteri — 71 çağrı (test dosyaları hariç), tamamı sınıflandı:**

| Sınıf | Adet | Durum | Siteler |
|---|---|---|---|
| **A** — `trx` + `withTenant` altında | **53** | ✅ güvenli, sarım GEREKMEZ | F3a/F4b/F4c mirası. Örnek: `apps/api/src/routes/orders.ts:2849`'un kapsayan `withTenant` çağrısı **136 satır yukarıda** (`:2713`) |
| **B** — `trx` ama düz `.transaction()` | **5** | ✗ sarılmalı | `routes/users.ts:143` · `:267` · `:355` · `:458` · `routes/printers.ts:405` |
| **C** — `deps.db`, gerçek tenant | **10** | ✗ sarılmalı | `routes/customers/index.ts:701` · `:765` · `:830` · `:1041` · `:1216` · `:1275` · `:1321` · `:1397` · `:1465` · `utils/csv-format-handler.ts:210` |
| **D** — `deps.db`, **NULL-tenant** (sistem-actor) | **3** | ✗ `cron_purger`'a geçer | `cron/ttl-cleanup.ts:295` · `:378` · `:456` |

→ **15 sarım** (B+C) + **3 çağrı cron_purger pool'una** (D) + **53 dokunulmaz** (A).

**Ek sarım — okuma yolu:** `apps/api/src/routes/audit-logs.ts:233` → `createAuditLogsRepository(deps.db)` **bare**, sarımsız. Denetim ekranı RLS altında context'siz **boş liste** döner. Bu, sarım sayısını **16**'ya çıkarır (15 yazma + 1 okuma).

**Sözleşme:** `packages/db/src/withTenant.ts:35` → `withTenant(db, tenantId, fn(trx))`; ilk statement `set_config('app.current_tenant_id', tenantId, true)` (**is_local** → tx'e bağlı, pool'a sızmaz); `tenantId` geçersiz UUID ise **transaction açılmadan `TypeError`** (fail-closed).

**Neden A sınıfı 53 site gerçekten güvenli:** `writeAudit`'in ilk parametresi executor'dur; A sınıfının hepsinde geçirilen değer, kapsayan `withTenant`'ın verdiği `trx`'tir → audit INSERT'i mutasyonla **aynı transaction**'da, aynı GUC altında koşar. Bu, Amd4'ün `enqueue-*` siteleri için doğruladığı **miras garantisinin** aynısıdır.

#### Karar 1 — `app_admin` policy'si ÇIKARILIR (Amd3 Karar 3 revize)

Amd3'ün `system_select_audit_admin ... FOR SELECT TO app_admin` maddesi migration 063'e **girmez**. İki doğrulanmış gerekçe:

**(a) Policy hiç devreye girmezdi — ölü kod olurdu.** `app_admin` rolü `packages/db/migrations/000_init.sql:28`'de tanımlı ve **prod'da mevcut**, ancak **NOLOGIN**. Prod'da koşulan rol sorgusu: `app_admin → bypass:false login:false` · `app_tenant → bypass:false login:true`. Uygulama **yalnız `app_tenant`** ile bağlanır (M4 boot-assertion bunu zaten garanti eder). `TO app_admin` yazan bir policy, hiçbir oturumun sahip olmadığı bir role bağlı kalır → hiç değerlendirilmez. ADR'de kilitli bir davranış gibi görünen ama runtime'da erişilemeyen SQL, 6 ay sonra "bu neden çalışmıyor" borcudur.

**(b) Amd3 §13.5.A4'ün istediği koruma app katmanında ZATEN var.** A4'ün amacı: sistem-actor (NULL-tenant) satırları tenant viewer'ına sızmasın. `packages/db/src/repositories/audit-logs.ts:82` → `.where('al.tenant_id', '=', tenantId)`; `:55` yorumu bunu açıkça ifade eder. Prod ölçümü: **11.478** audit satırının **255'i** NULL-tenant ve bunlar denetim ekranında **hâlihazırda görünmüyor**. Dolayısıyla generic policy'nin NULL satırları dışlaması **davranış değişikliği DEĞİL** — mevcut app-katmanı davranışının DB'de sağlamlaştırılmasıdır.

**Sonuç:** policy seti diğer 22 tabloyla **tutarlı generic** kalır + tek sapma INSERT'in `tenant_id IS NOT NULL` koşuludur (app_tenant NULL yazamaz). Sistem-actor satırlarını **okuma** ihtiyacı doğarsa (ör. platform-admin denetim ekranı) bu F4e'nin veya ayrı bir işin konusudur — bugün böyle bir tüketici yok, spekülatif policy yazılmaz.

**REDDEDİLEN — Amd3'ün özgün `app_admin` policy'sini olduğu gibi yazmak:** (−) NOLOGIN rol → ölü SQL; (−) generic şablondan sapma → `tenant-isolation.test.ts`'e test edilemeyen bir matris satırı (hiçbir bağlantı app_admin olamaz); (−) Amd2 Sonuçlar'ın "(−) audit_logs §13.5 özel policy'si generic şablondan sapar → ayrı test" maliyetini **bedelsiz** ödemek. **RED.**

#### Karar 2 — `CRON_DATABASE_URL` yokluğunda davranış: prod'da **fail-fast**, dev'de cron başlatılmaz

`startTtlCleanup` artık ikinci bir pool (`cron_purger`, BYPASSRLS) ister (Amd3 Karar 1). Env eksikse **sessizce app pool'a düşmek YASAKTIR**.

**Gerekçe:** `app_tenant` NOBYPASSRLS'dir; `audit_logs` RLS'liyken NULL-tenant self-audit INSERT'i `tenant_insert_audit` WITH CHECK'ine takılır. Cron'un `catch` bloğu hatayı yalnız `logger.error` ile yutar (Amd4 envanterinde doğrulanan desen) → **KVKK retention'ı sessizce ölür**. Bu, Amd4 K5'in "sessiz-bozulma sınıfı" dersinin **altyapıya** uygulanmasıdır: sessiz bozulma yerine **gürültülü başarısızlık**.

**Karar:** `NODE_ENV === 'production'` iken `CRON_DATABASE_URL` yoksa `process.exit(1)` (M4'ün prod-only fail-fast deseninin aynısı). dev/test'te cron **hiç başlatılmaz** + görünür `logger.warn` (lokal geliştirici retention'ın koşmadığını bilir; sahte-çalışıyor izlenimi verilmez).

**REDDEDİLEN alternatifler:** (a) **Sessiz app-pool fallback** — yukarıdaki KVKK sessiz-ölümü; **RED**. (b) **Her ortamda fail-fast** — lokal dev'de `CRON_DATABASE_URL` zorunlu olur, `pnpm dev` kutudan çıkmaz; ADR-041 kapsamı prod güvenliğidir, dev ergonomisini bozmaya gerek yok; **RED**. (c) **Env varsa cron_purger, yoksa uyarıyla app pool** — (a)'nın log'lu hâli; uyarı prod log gürültüsünde kaybolur, retention yine ölür; **RED**.

#### Karar 3 — M5: cron pool boot-assertion (M4'ün **simetriği**)

> **🔴 DÜZELTME (S134, security-reviewer CONCERN-1) — koşul İKİ yönlü: `rolbypassrls && !rolsuper`.** İlk implementasyon `rolbypassrls OR rolsuper` yazıyordu; gerekçe "superuser `rolbypassrls=false` olsa da RLS'i bypass eder, tek bayrak yanlış negatif verir" idi ve **doğruluk açısından haklıydı**. Ama **güvenlik açısından tersi gerekiyor**: o koşulla `CRON_DATABASE_URL` yanlışlıkla `postgres` süperuserını taşırsa M5 **GEÇER** ve API sürecine tam-süperuser bir in-process pool girer → her tabloda sınırsız UPDATE/DELETE, **`audit_logs` UPDATE dahil**, yani migration 063'ün kurduğu "denetim izi değiştirilemez" garantisi tam olarak kaybolur. Doğru talep: **bypass ETMELİ ama süperuser OLMAMALI** = tam olarak `cron_purger` gibi dar yetkili bir rol. Simetri böylece tamamlanır ve her iki assertion'da `!rolsuper` bulunur:
> | | koşul | anlamı |
> |---|---|---|
> | **M4** (app pool) | `!rolbypassrls && !rolsuper` | bypass ETMEMELİ |
> | **M5** (cron pool) | `rolbypassrls && !rolsuper` | bypass ETMELİ |
>
> Süperuser hiçbir **runtime** bağlantısında istenmez; `migrator`/`postgres` yalnız deploy-zamanı, insan denetimli rollerdir. Dev/test etkilenmez (M5 yalnız `NODE_ENV=production`'da koşar).
>
> **Ek azaltım (CONCERN-2):** credential pool kurulduktan sonra `delete process.env['CRON_DATABASE_URL']` ile env'den silinir — aksi halde herhangi bir bağımlılık `process.env`'den okuyup kendi BYPASSRLS pool'unu açabilirdi (§13.5 A1 "process boundary ihlali"). `cronPool`/`cronDb` yalnız `startTtlCleanup`'a ve M5'e geçirilir; `buildApp` ve realtime app pool'unu alır → API kodundan sızma yolu yok (denetimde izlendi).
>
> **Ek azaltım (CONCERN-3):** prod rol limiti **`CONNECTION LIMIT 4`** (pool `max` 2 kalır). Her purge task'ı advisory lock için ayrı client tutar + sorgu için bir tane = 2/2, yani limit 2'de sıfır headroom; artık idle client veya `pm2 reload` çakışması `too many connections` üretir ve M5 `catch`'ine düşerse **API hiç açılmaz**. Runbook'a ayrıca "`pm2 restart`, `reload` DEĞİL" notu düşüldü.

cron pool'un bağlandığı rolün `rolbypassrls = true` olduğu **başlangıçta** doğrulanır; değilse prod'da `process.exit(1)`.

**Gerekçe:** M4 (`apps/api/src/index.ts:95` — `select rolbypassrls, rolsuper from pg_roles where rolname = current_user`) "app pool bypass **ETMEMELİ**" der. M5 tam tersini garanti eder: cron pool bypass **ETMELİ**, aksi halde NULL-tenant INSERT 500 verir ve K2'nin engellemeye çalıştığı sessiz retention-ölümü env **var ama yanlış** senaryosunda geri döner (ör. `CRON_DATABASE_URL` yanlışlıkla `app_tenant` credential'ı taşıyor). İki assertion birlikte **her iki yönü** kapatır.

**M4 ETKİLENMEZ (doğrulandı):** M4 assertion'ı `current_user` ile ve **yalnız app pool üzerinde** koşar; ikinci pool'un varlığı onu tetiklemez. Amd3 Bağlam'ın "cron_purger AYRI pool → M4'ü tetiklemez" tespiti kod düzeyinde teyit edilmiştir.

#### Karar 4 — 16 sarım (15 yazma + 1 okuma); `users`/`printers`'ta **mevcut `.transaction()` bloğunun TAMAMI** dönüştürülür

- **B sınıfı (5 site):** `users.ts:143` · `:267` · `:355` · `:458` · `printers.ts:405` — bu handler'lar hâlihazırda `deps.db.transaction().execute(fn)` açıyor. Dönüşüm **mekaniktir**: blok `withTenant(deps.db, req.tenantId, fn)`'e çevrilir. **İçine ikinci sarım EKLENMEZ** — iç-içe `withTenant` ikinci bir `BEGIN` demektir (Amd1 Karar'ın nested-transaction footgun'ı, Amd4 K3'ün helper JSDoc kısıtı).
- **C sınıfı (10 site):** `customers/index.ts` 9 site + `csv-format-handler.ts:210` — auto-commit `deps.db` çağrıları; Amd1 Karar §2 deseniyle `withTenant(deps.db, tenantId, trx => …)` sarılır. `csv-format-handler.ts` bir util olduğundan tenant'ı **çağırandan parametre olarak** alır; util içinde `req` erişimi yoktur (ADR-002: `tenantId` yalnız `req.tenantId`'den türer).
- **Okuma sarımı (1 site):** `routes/audit-logs.ts:233` → `createAuditLogsRepository` çağrısı `withTenant` altına alınır. Aksi halde denetim ekranı **boş liste** döner (F4d-2'nin "0 satır sessiz" sınıfı, tam olarak bu fazda da var).

**⚠️ `users`/`agents` tabloları F4e'de RLS'siz KALIYOR — bu dönüşüm onları etkilemez.** `users.ts` handler'ının `withTenant`'a çevrilmesi, `users` tablosuna RLS uygulamaz; yalnız **aynı transaction içindeki `audit_logs` INSERT'i** için GUC context'i sağlar. Yani bu dönüşüm **F4e'den tamamen bağımsız** yapılabilir ve F4e'yi ne bloke eder ne hızlandırır. (F4e geldiğinde bu handler'lar sarımlı olduğu için avantajlı başlar — yan fayda, gerekçe değil.)

#### Karar 5 — cron'un **DELETE**'leri de `cron_purger` pool'una geçer; ⚠️ Amd4 K3 sarımı **KALIR** (defense-in-depth)

`startTtlCleanup`'ın **tüm** DB işleri cron pool'una geçer: `audit_logs` per-tenant döngü **+ NULL-tenant pass** · `call_logs` per-tenant · `print_jobs` per-tenant · üç `audit.purge` self-audit INSERT'i. Gerekçe: iki pool arasında task-bazlı ayrım yapmak (audit cron_purger'a, diğerleri app'e) executor'ı çağrı-başına düşünmeyi gerektirir; **tek cron executor** Amd3 Karar 1'in "yalnız executor bağlantısı değişir, mantık aynı" sadeliğini korur.

**⚠️ Amd4 K3 ile kesişim — bilinçli ve belgelenmiş:** F4d-2'de `batchDeletePrintJobs`'un **içine** `withTenant` sarımı konmuştu (Amd4 K3). Cron artık BYPASSRLS pool ile koştuğu için o sarım **işlevsiz ama zararsız** hâle gelir (BYPASSRLS altında policy zaten atlanır; `set_config` okunmayan bir GUC set eder). **KARAR: sarım KALIR.** Gerekçe: **defense-in-depth** — `CRON_DATABASE_URL` yanlış yapılandırılıp bağlantı `app_tenant`'a düşerse, `print_jobs` purge'ü sarım sayesinde **yine tenant-scoped ve doğru** çalışır. K2 fail-fast'i + K3 M5 assertion'ı bunu prod'da zaten engeller, ama dev/test'te ikinci ağ değerlidir ve sökmenin maliyeti (dokunulan dosya + yeni negatif kontrol) faydasından büyüktür. Aynı muhakeme `batchDeleteCallLogs`'un **çağıran-tarafı** sarımı için de geçerlidir: **kalır**.

> **⚠️ K5'in SINIRI — ampirik olarak ölçüldü (S134 implementasyon turu).** "Yanlış pool'a düşerse sarım kurtarır" iddiası **yarım** doğrudur. `purgePrintJobs`/`purgeCallLogs` app_tenant pool'uyla çağrıldığında:
> - ✅ **Retention DELETE'i DOĞRU çalışır** — sarım tenant context'i verir, eski terminal kayıtlar silinir.
> - ❌ **Self-audit izi KAYBOLUR** — task sonundaki `audit.purge` INSERT'i `tenant_id: null` taşır, policy'nin `WITH CHECK … AND tenant_id IS NOT NULL` koşuluna takılır (**42501**) ve task'ın `try/catch`'i hatayı **yutar**. Sonuç: cron "sildim ama kaydetmedim" durumuna **sessizce** düşer; yalnız `logger.error` satırı kalır.
>
> Yani degradasyon **veri-güvenli ama iz-kayıplı**dır. Kabul edilir, çünkü K2 fail-fast + K3 M5 assertion bu yapılandırmanın prod'da oluşmasını engeller. Bu davranış `cron/ttl-cleanup.test.ts`'te **açık bir testle** kayda geçirildi (*"defense-in-depth: app_tenant pool ile DELETE doğru çalışır, self-audit izi kaybolur"*) — hem iddianın sınırı belgeli kalsın, hem de ileride log'da 42501 görenin cevabı hazır olsun. Bulgu şu yolla çıktı: cron testleri prod-sadık role çevrilmeden önce yeşil geçiyordu ama log'da iki task için 42501 vardı — **test yeşili, log kırmızısıydı.**

**Bu kesişim ADR'ye açıkça yazılır** ki ileride "BYPASSRLS pool'da neden gereksiz `withTenant` var?" sorusu bir refactor'a değil bu paragrafa çıksın ([[feedback_adr_decision_vs_code_structure]]).

#### Karar 6.1 — CI grep guard (S134, security-reviewer CONCERN-4'e yanıt)

`writeAudit`'in imzası `Kysely<DB> | Transaction<DB>` olduğu için `writeAudit(deps.db, …)` **derlenir, lint'ten geçer ve ancak prod'da 500 verir** — yani bu fazın kapattığı 15 sarımlık hata sınıfı sessizce geri gelebilir. Mevcut `audit-single-entry.guard.test.ts` yalnız `insertInto('audit_logs')` arıyor, executor'ın kaynağına bakmıyor → o guard bu sınıfı kaçırır.

Yeni guard: `apps/api/src/audit/audit-tenant-scope.guard.test.ts` — `writeAudit(deps.db|deps.pool|db, …)` desenini blocker sayar; meşru istisna yalnız `cron/ttl-cleanup.ts` (NULL-tenant self-audit, `cron_purger` pool'u). **Guard'ın kendisi negatif kontrolle doğrulandı**: istisna geçici kaldırıldığında cron'un 3 çağrısını offender olarak buldu → guard sahte-yeşil değil. Sınırı açıkça kayıtlı: bu bir **grep**'tir, veri-akışı analizi değil — düz `.transaction()`'dan gelen bir `trx` hâlâ geçer (S134'te `users.ts`/`printers.ts` tam o tuzaktaydı), asıl kanıt hep negatif kontroldür. Tipi `Transaction<DB>`'e daraltmak cron'un NULL yazımını kırdığı için v5.1'de.

#### Karar 6 — Negatif kontrol + test harness'ı: **iki dosya süperuser altında, geçirilmeli**

Amd4 K5'in kuralı burada da geçerli: kanıt yeşil test değil, **sarım sökülünce kırmızı dönen** test.

**Doğrulanmış harness taraması:**

| Test dosyası | Pool | Sonuç |
|---|---|---|
| `customers.test.ts` | `app_tenant` | ✅ negatif kontrol geçerli |
| `audit-coverage.test.ts` | `app_tenant` | ✅ negatif kontrol geçerli |
| `users.test.ts` | **süperuser** | ✗ **sahte-yeşil** — B sınıfı 5 sarımın hiçbiri test edilmez |
| `audit-logs.test.ts` | **süperuser** | ✗ **sahte-yeşil** — okuma sarımı test edilmez |

İki dosya `apps/api/src/__tests__/helpers/appTenantPool.ts` → `createAppTenantPool` ile **geçirilmelidir**. Aksi halde F4d-2'de `print-jobs-next` / `print-jobs-result` testlerinin düştüğü tuzağın aynısı tekrarlanır ([[feedback_rls_test_harness_app_tenant_role]] + [[feedback_test_picked_non_triggering_case]]).

**cron testleri için `cron_purger` muadili helper:** `options: '-c role=cron_purger'` ile bir test pool'u. Süperuser her rolün üyesi olduğundan lokal/CI'da `SET ROLE` yeterlidir — **LOGIN/parola gerekmez**; LOGIN+parola **yalnız PROD adımıdır** (K7).

#### Karar 7 — Deploy sırası: **F4 kısaltılmış reçetesinden bilinçli SAPMA** (rol adımı en BAŞA)

`f3-rls-deploy-runbook.md`'de kilitli normal sıra **kod ÖNCE, RLS SONRA**'dır. Bu fazda sıranın **önüne iki adım eklenir**, çünkü **K2 gereği yeni kod `CRON_DATABASE_URL` olmadan prod'da AÇILMAZ** (`process.exit(1)`) → rol/env adımı koddan **önce** olmak zorundadır.

1. **Rol aktifleştirme (superuser, migration DIŞI):** `ALTER ROLE cron_purger LOGIN PASSWORD '<vault>' CONNECTION LIMIT 2;` — Amd3 Karar 1/2'nin deploy adımı, ilk kez burada koşulur.
2. **Env:** `CRON_DATABASE_URL` API process env'ine eklenir. Doğrulama: `psql "$CRON_DATABASE_URL" -c "select rolbypassrls from pg_roles where rolname = current_user"` → `t`. **Parola bir sırdır; bu ADR'ye YAZILMAZ** — `deploy.md §6.1` deseninde vault'a girer ([[feedback_ssh_psql_quote_nesting]]: `bash -s` + heredoc + `psql -v`).
3. **Kod deploy + restart:** 16 sarım + iki pool + M5. **M5 assertion GEÇMELİ** — boot log'da cron pool'un BYPASSRLS teyidi görülmeden sonraki adıma geçilmez. (RLS hâlâ kapalı → bu adım geri-uyumlu.)
4. **Migration 063:** `audit_logs` ENABLE+FORCE+policy + `GRANT INSERT ... TO cron_purger`.
5. **Doğrulama:** denetim ekranı satır görüyor · bir müşteri güncelleme + bir kullanıcı güncelleme (audit yazan yollar) 500 vermiyor · ertesi sabah **üç** `audit.purge` sistem-actor event'i yazılmış.

**ACİL ROLLBACK (operatör manuel, migration DIŞI):**

```sql
ALTER TABLE public.audit_logs NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.audit_logs DISABLE ROW LEVEL SECURITY;
```

Rollback sonrası audit yazan tüm yollar **hemen** çalışır; yeni kodun sarımları RLS kapalıyken zararsızdır. `cron_purger` LOGIN'i ve `migrator` BYPASSRLS'i **geri ALINMAZ**; diğer 22 tablonun RLS'i açık kalır.

#### Migration — `packages/db/migrations/063_rls_audit_logs.sql`

Şablon **`062_rls_print_jobs.sql`** + **iki ek**:

```sql
ALTER TABLE public.audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_logs FORCE ROW LEVEL SECURITY;

-- ⚠️ KOMUT-SPESİFİK (generic şablondan bilinçli sapma — aşağıdaki düzeltme notu)
CREATE POLICY audit_logs_tenant_select ON public.audit_logs
  FOR SELECT
  USING (tenant_id = nullif(current_setting('app.current_tenant_id', true), '')::uuid);

CREATE POLICY audit_logs_tenant_insert ON public.audit_logs
  FOR INSERT
  WITH CHECK (tenant_id = nullif(current_setting('app.current_tenant_id', true), '')::uuid
              AND tenant_id IS NOT NULL);

-- UPDATE / DELETE policy YOK → app_tenant denetim izini değiştiremez/silemez.

GRANT INSERT ON public.audit_logs TO cron_purger;   -- Amd3 S128 düzeltmesi
GRANT SELECT ON public.tenants TO cron_purger;      -- (c) maddesi, S134 bulgusu
```

> **🔴 DÜZELTME (S134, izolasyon testi bulgusu) — policy KOMUT-SPESİFİK olmak ZORUNDA.** Bu amendment'ın ilk hâli generic tek policy yazıyordu (`CREATE POLICY … USING … WITH CHECK …`, komut belirtmeden). PostgreSQL'de komut belirtilmeyen policy **`FOR ALL`**'dır: `USING` yüklemi SELECT'in yanı sıra **DELETE ve UPDATE'i de** kapsar → `app_tenant` **kendi tenant'ının denetim satırını silebilir/değiştirebilir** hâle gelir. Bu, `audit_logs`'un varlık sebebine aykırıdır (ele geçirilmiş bir oturum izleri temizleyememeli) ve K1'in yan etkisiydi: `app_admin` policy'si çıkarılırken Amd3 Karar 3'ün **komut-spesifik** yapısı da farkında olmadan generic'e döndürülmüş, DELETE koruması kaybolmuştu.
>
> Bulgu, *"app_tenant DELETE YAPAMAZ"* izolasyon testinin **kırmızı dönmesiyle** çıktı (`expected undefined to be '<id>'` — satır gerçekten silinmişti). Düzeltme: policy ikiye bölündü (`FOR SELECT` + `FOR INSERT`), UPDATE/DELETE policy'si **hiç yok** → fail-closed. Doğrulama: `pg_policies` → `audit_logs_tenant_select cmd=SELECT`, `audit_logs_tenant_insert cmd=INSERT`.
>
> **Genel kural olarak kaydedilir:** bir tablo için yalnız okuma/yazma izolasyonu değil, **hangi komutların hiç mümkün OLMAMASI** gerektiği de açıkça kararlaştırılmalı; "policy yazmazsam o komut kapalı olur" sezgisi generic policy ile **yanlıştır** — generic policy o komutu da açar. Diğer 22 tablo için bu bilinçli bir seçimdi (mutasyonlar gerekli); `audit_logs` immutable bir kayıt olduğu için ondan ayrılır.

- **(a) `AND tenant_id IS NOT NULL`** — generic şablondan **tek sapma**. `audit_logs.tenant_id` NULL'a izin verir (ADR-002 §12.2, sistem-actor). Eşitlik koşulu NULL ile zaten eşleşmez, ancak koşul **niyeti açık** kılar: app_tenant NULL satır yazamaz; NULL yazımı **yalnız** BYPASSRLS'in ayrıcalığıdır.
- **(c) 🔴 `GRANT SELECT ON tenants TO cron_purger` — S134 implementasyon bulgusu, BU ADR'DE ÖNGÖRÜLMEMİŞTİ.** Cron üç retention task'ının hepsinde ilk iş olarak `listTenantIds` (`cron/ttl-cleanup.ts:211`) ile **`tenants`** tablosunu okur. `cron_purger`'ın o tablo üzerinde SELECT yetkisi YOKTU (ampirik `has_table_privilege` → `false`; `000_init.sql:484` whitelist'i yalnız üç log tablosu). Bu GRANT olmadan K5'in pool geçişi **42501 permission denied** verir ve `audit_logs` + `call_logs` + `print_jobs` retention'ının **ÜÇÜ BİRDEN** çöker — task'lar `try/catch`'li olduğu için **sessizce** (yalnız `logger.error`). Bu, (b)'nin aynı sınıfıdır: BYPASSRLS policy'yi atlar, **tablo GRANT'ini atlamaz** — Amd3'ün S128 dersi ikinci kez, farklı tabloda tekrarladı. **Genel kural olarak kaydedilir:** bir cron/servis rolünü yeni bir pool'a taşırken o kod yolunun dokunduğu TÜM tabloların GRANT'leri taranır, yalnız RLS'li olanlar değil. Yüzey değerlendirmesi: `tenants` (id/slug/timezone/deleted_at) PII taşımaz ve cron zaten tüm tenant'ların log kaydını silebiliyor → ek bypass yüzeyi açmaz.
- **(b) `GRANT INSERT`** — ⚠️ **Doğrulandı: gerçekten eksik.** Prod'da `cron_purger`'ın `audit_logs` yetkileri **`SELECT:true INSERT:false DELETE:true`**. Amd3'ün S128'de verify-first ile tespit ettiği eksik GRANT (`000_init.sql:484` yalnız `SELECT, DELETE` veriyor) prod'a **hiç uygulanmamış** — bu migration verir. BYPASSRLS policy'yi atlar, **tablo GRANT'ini atlamaz**.
- **DELETE policy YOK** → fail-closed: `app_tenant` audit satırı **silemez**; silme yalnız BYPASSRLS ile (Amd3 Karar 3 madde 4 korunur).
- **Forward-only** (ADR-003 §15), **idempotent** (§16 — `DROP POLICY IF EXISTS`; `GRANT` tekrarı no-op), **DOWN YOK**. Acil geri alma K7'deki manuel iki satırdır.
- **Migration başlığına zorunlu notlar** (061/062 deseni): 16 sarım listesi · miras yoluyla korunan 53 site · **INSERT-500 risk profili** · `app_admin` policy'sinin **neden yazılmadığı** (K1) · `cron_purger` env/rol ön-koşulu (K7) · acil rollback satırı.
- **Numara çakışması:** merge öncesi `gh pr list --state open` ile 063'ü başka açık PR'ın kullanmadığı doğrulanır ([[feedback_pr_merge_collision_avoidance]]).

#### Risk profili — F4d-2'nin **TERSİ**: sessiz değil, **gürültülü ve ANINDA**

Amd4'ün tanımlayıcı özelliği kırılmanın **sessizliğiydi** (`204` / `404` / `deleted_count: 0` / `0/0`). Bu faz **tam tersidir**: `audit_logs` RLS'liyken context'siz bir INSERT `WITH CHECK` ihlali fırlatır → HTTP **500**. Sonuç:

- **Etki:** eksik bir sarım → o domain'in mutasyonu **anında durur**. Kapsamdaki yollar: müşteri CRUD (9 site), müşteri CSV import/export, kullanıcı yönetimi (4 site), yazıcı yönetimi (1 site). Yoğun saatte müşteri kaydı açamamak **operasyonel kesinti**dir.
- **Sessiz veri kaybı YOK:** mutasyon transaction'ı audit INSERT'iyle **aynı tx**'te olduğundan 500 = **tam rollback**. Yarım yazılmış müşteri / yarım import kalmaz. Veri bütünlüğü korunur, kaybolan tek şey kullanıcının o anki işlemidir (tekrar denenebilir).
- **Sonuç:** teşhis kolay (Sentry'de 500 + `row-level security` mesajı), ama **canlı kesinti riski yüksek** → deploy **yoğun saat DIŞI ŞART**.

**DELETE yolunun canlı riski DÜŞÜK (doğrulandı):** `audit_logs` cron DELETE'i bugün **fiilen no-op** — prod'da son purge `deleted=0`; retention **2 yıl** ve en eski audit kaydı **2026-07-04**. Yani ilk gerçek silme 2028'de. Risk **INSERT tarafında** yoğunlaşır; retention yolunun doğruluğu bugün gözlemlenemez → K6'nın `deleted_count > 0` test kriteri (sentetik eski satırla) **tek kanıttır**.

> **⚠️ DÜZELTME (S134, envanter ikinci turu) — "gürültülü" çerçevesi 16 sarımın TAMAMI için geçerli DEĞİL.** Dört yol `try/catch` veya yanıt-sonrası konumu nedeniyle **500 vermez, sessizce kaybolur** — yani bu faz hem gürültülü hem sessiz kırılma içerir ve DoD ikisini ayrı ele almalıdır:
>
> | Yol | Neden sessiz | Kaybolan |
> |---|---|---|
> | `customers/index.ts:1041` `customer.history_viewed` | audit **yanıt gönderildikten SONRA**, `try/catch` içinde | **KVKK m.12 PII-okuma izi** — kimin hangi müşteri geçmişini görüntülediği |
> | `cron/ttl-cleanup.ts:295` · `:378` · `:456` self-audit | `try/catch` + `logger.error` (`:308-312`) | `audit.purge` izi; cron koştu ama kanıtı yok |
> | `routes/audit-logs.ts:233` + CSV yolu (`:272` `:280` `:294-313`) | SELECT 0 satır döner, **HTTP 200** | denetim ekranı **boş görünür**, hata yok |
>
> Sonuç: bu dört yol için **yeşil test kanıt değildir** (Amd4 K5'in aynı mantığı) → negatif kontrol zorunlu. Sentry de bunları yakalamaz: 200 ve `logger.error` alarm koşullarına girmez. `customer.history_viewed`'ın sessiz kaybı en sinsisidir; KVKK denetiminde "PII erişim izi tutuluyor" iddiasını boşa çıkarır.
>
> **Regresyon yüzeyi (kayda geçti):** `writeAudit`'in imzası `AuditExecutor = Kysely<DB> | Transaction<DB>` (`audit/writeAudit.ts:14`) — tip sistemi sarımı **zorlamaz**, `deps.db` geçmek derleme hatası vermez. Bu fazdan sonra eklenen her yeni `writeAudit` çağrısı aynı tuzağa düşebilir. Daraltmak (`Transaction<DB>` zorunlu) 53 güvenli çağrıyı etkilemez ama cron'un NULL-tenant yazımını kırar → **v5.1 değerlendirmesi**, bu fazda kapsam dışı. Bugünkü güvence: CI grep guard + bu envanter.

#### Sentry alarm deseni

**Mevcut RLS-regresyon alarmı bu fazı YAKALAR** (F4d-2'nin aksine): policy ihlali `permission denied` / `new row violates row-level security policy` üretir ve ADR-040 (Sentry EU) alarmı bu desenleri **zaten** arıyor. **Ek desen gerekmez** — bu fazın kırılması gürültülüdür.

**Ancak yeni bir alarm koşulu EKLENİR — cron'un tamamen ölmesi bugün sessiz:** gece 03:30 sonrası **üç `audit.purge` event'inden hiçbiri** yazılmamışsa alarm. K2 fail-fast'i "env yok" senaryosunu kapatır, ama cron'un başka bir nedenle hiç koşmaması (scheduler ölmüş, advisory lock takılmış, pool exhausted) **hiçbir iz bırakmaz** — `audit_logs`'a yazı yokluğu ancak yokluğun kendisi izlenirse görülür. Bu, Amd4 K6'nın "her RLS fazı kendi sessiz-bozulma desenini alarma ekler" kuralının bu faza düşen payıdır.

#### İzolasyon testi kabul kriterleri

**Harness zorunluluğu:** `tenant-isolation.test.ts` + `users.test.ts` + `audit-logs.test.ts` **dual-pool**; uygulama sorguları **`app_tenant` (NOBYPASSRLS)** altında. cron testleri için `cron_purger` rol-pool'u (K6).

| # | Kriter | Kanıt |
|---|---|---|
| 1 | **SELECT izolasyonu** — tenant-A context'i tenant-B'nin audit satırlarını **GÖRMEZ**; kendi satırlarını görür (sıfır = context kopuk) | `routes/audit-logs.ts:233` |
| 2 | **INSERT izolasyonu** — tenant-A context'i `tenant_id = B` ile audit **YAZAMAZ** (`WITH CHECK` ihlali) | generic policy |
| 3 | **app_tenant NULL INSERT REDDEDİLİR** — `tenant_id: null` ile `writeAudit` → policy hatası | `AND tenant_id IS NOT NULL` |
| 4 | **cron_purger NULL INSERT GEÇER** — aynı INSERT `cron_purger` pool'uyla **başarılı** (BYPASSRLS + `GRANT INSERT`) | K5 + migration (b) |
| 5 | **app_tenant DELETE İMKÂNSIZ** — kendi tenant satırını dahi silemez (DELETE policy yok) | fail-closed |
| 6 | **Fail-closed** — context set edilmemiş bağlantı `audit_logs`'ta **0 satır** görür, INSERT'i reddedilir | generic policy |
| 7 | **cron retention** — `cron_purger` ile sentetik cutoff-öncesi satırlarda `deleted_count > 0`; per-tenant pass bir tenant'ın satırlarını diğerine sızdırmaz; NULL pass sistem-actor satırlarını siler | `cron/ttl-cleanup.ts` |
| 8 | **NEGATİF KONTROL** — 16 sarımın **temsili** alt kümesi (her sınıftan en az biri: `users.ts` B · `customers/index.ts` C · `csv-format-handler.ts` C-util · `audit-logs.ts` okuma) tek tek sökülünce ilgili `app_tenant` testi **kırmızıya** dönmeli, sonra geri sarılmalı. Kanıtlar PR açıklamasına yazılır | ≥4 site × 1 |

**Not (8'in kapsamı):** Amd4 altı sarımın **hepsi** için negatif kontrol istemişti. Burada 16 sarımın 15'i **aynı iki mekanik desenin** (B: `.transaction()`→`withTenant`, C: `deps.db`→`withTenant`) tekrarıdır; sınıf-temsilcisi kanıt + `audit-coverage.test.ts`'in kapsam taraması yeterlidir. Okuma sarımı (`audit-logs.ts:233`) **ayrı sınıf** olduğu için zorunlu temsilcidir. Bu, kanıt standardının bilinçli ve gerekçeli ölçeklenmesidir — gevşemesi değil.

**Test-DB notu:** lokal test DB'si `pos_dev`'den ayrı ([[feedback_local_test_db_separate]]); `audit_logs`'un FK'si yok (ADR-002 §8.2 hard-delete tablosu) → cleanup zinciri sorunu **oluşmaz**, ancak `actor_user_id` nullable FK'si `users` teardown'ından **önce** temizlenmeli ([[feedback_soft_delete_actor_fk_check]]).

#### Sonuçlar

- (+) **23 tablo force-RLS → RLS kampanyasının data-fazları BİTER.** Kalan tek iş F4e (`users` · `refresh_tokens` · `agents`) ve o, ayrı bir login-resolution ADR'sinin konusudur.
- (+) Denetim izi (audit trail) artık DB-enforced izole: ikinci tenant'ın operatörü diğerinin kim-ne-yaptı kaydını **DB düzeyinde** göremez. Base ADR'nin "tek unutulan WHERE = sessiz sızıntı" riski **tenant verisi için tamamen** kapanır.
- (+) `cron_purger` **ilk kez fiilen devreye girer** (Amd3 Karar 1/2/5 gerçeklenir) ve Amd4'ün kaydettiği "tasarım-bayatlaması" riski kapanır — tasarım bu amendment'ta **yeniden doğrulandı** ve iki noktada düzeltildi (K1, K2).
- (+) `app_admin` policy'sinin çıkarılmasıyla `audit_logs` policy seti diğer 22 tabloyla **birebir tutarlı** (tek sapma: NULL-reddeden INSERT) → Amd2'nin "(−) §13.5 özel policy'si generic şablondan sapar" maliyeti **büyük ölçüde iptal**.
- (+) K2+K3 (fail-fast + M5) birlikte, retention'ın **sessizce ölme** ihtimalini yapısal olarak kaldırır; `audit.purge`-yokluğu alarmı üçüncü ağ.
- (+) Bu fazın kırılması gürültülü (500) → mevcut Sentry RLS-regresyon alarmı **ek desen olmadan** kapsar.
- (−) **Canlı kesinti riski en yüksek faz:** eksik tek bir sarım → müşteri/kullanıcı/CSV mutasyonu anında 500. Azaltım: 8 kabul kriteri + sınıf-temsilcisi negatif kontroller + yoğun-saat-dışı deploy. (Karşılık: veri kaybı **sıfır** — tx rollback.)
- (−) **Yeni prod infra GERİ DÖNER:** `cron_purger` LOGIN + parola + `CONNECTION LIMIT 2` + `CRON_DATABASE_URL` secret. Parola rotasyonu kalıcı operasyonel yük; in-process ikinci BYPASSRLS pool §13.5.A1'den sapar (Amd3 Karar 2'nin kabul edilmiş riski, burada fiilen doğar).
- (−) **Deploy sırası F4 standart reçetesinden SAPAR** (rol/env adımı koddan önce, K7) → runbook'a ayrı alt-bölüm şart; sıra karıştırılırsa API **hiç açılmaz** (`exit(1)`). Bu, sessiz kırılmaya yeğlenen bilinçli bir seçimdir ama operatörün reçeteyi okuması zorunludur.
- (−) İki test dosyası (`users.test.ts`, `audit-logs.test.ts`) süperuserdan `app_tenant`'a taşınırken gizli süperuser-bağımlılıkları açığa çıkabilir (kısa kırmızı dalgası) — istenen sinyal, ama dilimin emeğini artırır.
- (−) `audit_logs` retention'ının doğruluğu **prodda 2028'e kadar gözlemlenemez** (en eski kayıt 2026-07-04, TTL 2 yıl) → DELETE yolunun tek güvencesi sentetik test (kriter 7). Test bayatlarsa regresyon yıllarca fark edilmez; `audit.purge`-yokluğu alarmı yalnız cron'un koştuğunu, doğru sildiğini **değil** kanıtlar.
- (−) Sistem-actor (NULL-tenant) audit satırları artık **hiçbir uygulama yolundan okunamaz** (K1: app_admin policy yok, app katmanı zaten filtreliyor). Forensic ihtiyaç doğarsa superuser/`psql` gerekir. Bugünkü davranışla aynı, ama artık **DB'de de kilitli** → bilinçli kabul; ihtiyaç doğarsa ayrı iş.

#### 🔴 Kardeş artefaktlar — implementer bu listeyi TAMAMLAMADAN dilimi kapatmaz

[[feedback_adr_sibling_drift]]: amendment'ler kardeş dosyayı unutuyor ve bu canlı bug'a dönüşüyor. `audit_logs` son-fazı için güncellenmesi **zorunlu** dosyalar:

- [ ] **`docs/ops/f3-rls-deploy-runbook.md`** — (a) F4 faz tablosuna **`audit_logs` satırı** (merge'te `main'de, deploy bekliyor` → deploy sonrası `✅ canlı (S1xx)`); (b) **K7'nin sapmalı sırası için AYRI alt-bölüm** — rol adımı en başta, `CRON_DATABASE_URL` doğrulaması, M5 boot-log kapısı, acil rollback satırı; (c) "Bilinen sınırlar" notundan `audit_logs son-fazı` **düşer**, yalnız F4e kalır; (d) "Deploy borcu SIFIR" satırı F1→`audit_logs` olarak güncellenir.
- [ ] **`docs/ops/deploy.md §6.1`** — `ALTER ROLE cron_purger LOGIN PASSWORD '<vault>' CONNECTION LIMIT 2;` **kalıcı superuser adımı** olarak `migrator BYPASSRLS` deseninin yanına eklenir. Parola **yazılmaz**, vault referansı yazılır.
- [ ] **`docs/context-anchor.md` §2** — oturum satırı ([[feedback_session_close_anchor]]).
- [ ] **`.claude/plans/active-plan.md`** — `audit_logs` son-fazı dilim durumu + **"F4 data-fazları BİTTİ, sıradaki F4e ayrı ADR"** notu.
- [ ] **`docs/compliance/kvkk-data-inventory.md`** — `audit_logs` retention satırı: force-RLS durumu + **retention executor'ının `app_tenant` → `cron_purger` değiştiği** notu (KVKK silme yükümlülüğünün hangi rolle yerine getirildiği denetlenebilir olmalı).
- [ ] **`.env.local.example`** — `CRON_DATABASE_URL` **zaten var** ama `pos_dev`'e işaret ediyor ve bugün hiçbir kod onu okumuyor (Amd4 K1 nüansı); K2'den sonra **okunacak** → yorum satırı güncellenir (dev'de boş bırakılırsa cron başlamaz). **`apps/api/.env.example`'da YOK → eklenir** (prod env'inin şablonu burasıdır; eksikse K2 fail-fast'i ilk deploy'da API'yi açtırmaz).
- [ ] **`.claude/memory/decisions.md` ADR-002 §12.5 (line 2140, retention/TTL birleşik cron kontratı; §13 forward-ref'i line 115)** — cron'un **executor rolünün değiştiği** (`app_tenant` → `cron_purger` BYPASSRLS, `CRON_DATABASE_URL`) çapraz-referans notu. §12.5 bugün cron'u tek bir uygulama bağlantısı varsayıyor; bu amendment o varsayımı değiştirir → not düşülmezse ADR-002 okuyan biri yanlış modeli öğrenir.

---

### Amendment 6 (Accepted) — Retention watchdog: Amd4 K6 + Amd5 alarm borcunun gerçeklenmesi; Desen C gerekçeli REDDEDİLİR

- **Durum**: Accepted (S134, 2026-09-29)
- **Tarih**: 2026-09-29 (Session 134)
- **İlişki**: ADR-041 (Accepted) + Amd3 (cron-under-RLS) + Amd4 (F4d-2 `print_jobs`, **K6 alarm deseni**) + Amd5 (`audit_logs` son-fazı, **"`audit.purge` yokluğu alarmı"**). Bu amendment yeni bir RLS fazı **DEĞİL**: Amd4 K6 ve Amd5'in Sentry bölümünün istediği ama **hiç kodlanmayan** alarmı gerçekler ve Amd4 K6'nın üç deseninden **birini (Desen C) gerekçeli olarak REDDEDER**. Yeni kapsam AÇMAZ.
- **Kapsam**: Yeni endpoint / RBAC / UI / migration / tablo / env / DB rolü **YOK**. Tablo sayısı **23'te kalır**. Dokunulan: **yeni** `apps/api/src/cron/retention-watchdog.ts` + `packages/shared-domain/src/cron/lock-ids.ts`'e **bir sabit** + `apps/api/src/index.ts` wiring. Deploy **normal** (saf kod; migration yok, sıra kısıtı yok, restart yeterli).

> **🔴 BU BİR DoD BORCUNUN KAPATILMASIDIR, yeni özellik değil.** Amd4 K6 ("her RLS fazı kendi sessiz-bozulma desenini alarma ekler") ve Amd5 Sentry bölümü ("üç `audit.purge` event'inden hiçbiri yazılmamışsa alarm") **karar olarak Accepted, kod olarak yok**. ADR'de kilitli ama gerçeklenmemiş bir alarm, alarm **olmamasından daha kötüdür**: runbook'u okuyan operatör korunduğunu sanır. Bu amendment o boşluğu kapatır ve alarmın **ne kadarını kapsadığını** (ve neyi kapsamadığını — Trade-off 2) açıkça sınırlar.

#### Bağlam

Borç teorik değil. S134'te, RLS kampanyasının son iki diliminde, **iki kez** yeşil test / sağlıklı log ardında gizlenen bozulma bulundu:

1. **`purgePrintJobs` süperuser pool altında sahte-yeşildi** — `withTenant` sarımı **sökülüyken de** test 4/4 geçiyordu; policy hiç değerlendirilmediği için kanıt üretmiyordu ([[feedback_rls_test_harness_app_tenant_role]]).
2. **Cron self-audit'leri `42501` alıp `try/catch`'e yutuluyordu** — `audit.purge` INSERT'i policy'ye takılıyor, task `logger.error` yazıp devam ediyordu: **test yeşil, log kırmızı** (Amd5 K5'in "SINIRI" notu).

İkisi de **ancak elle bakınca** çıktı. Üretimde kimse elle bakmaz — 90 gün sonra retention'ın aylardır ölü olduğunu keşfetmenin adı **KVKK ihlali**dir.

**Neden F4e'den ÖNCE.** F4e (`agents` RLS) aynı sınıfı **tekrar üretecek**: Amd4 K4'te önceden yazılı envanter — `middleware/print-agent-auth.ts:107` + `routes/print-jobs.ts:597` · `:623` · `:734` fail-closed olduğunda **tüm agent auth 401** olur ve baskı durur. Bu alarm o fazın **güvenlik ağıdır**; F4e'yi alarmsız açmak S134'te iki kez yaşanan şeyi bilerek tekrarlamaktır.

**Neden kod, neden bir Sentry kuralı DEĞİL.** `apps/api/src/observability/sentry.ts` yalnız **exception** görüyor: `captureError` → `captureException`, ve tek çağıran `errorHandler.ts:19` (5xx'te). Sessiz bozulmada **fırlatılan hata YOKTUR** — `deleted_count: 0` ve `204` sağlıklı yanıtlardır, `logger.error` Sentry'ye gitmez. Dolayısıyla Sentry tarafında yazılabilecek hiçbir arama/alarm kuralı bu sınıfı göremez; alarm **zorunlu olarak uygulama kodunda bir aktif kontrol** olmak durumundadır. Amd4 K6 ve Amd5 bunu "Sentry alarmı" diye yazarken bu ayrımı yapmamıştı — bu amendment düzeltir.

#### Karar 1 — Ayrı cron schedule: `0 0 9 * * *` (09:00 Europe/Istanbul)

Watchdog **kendi** schedule'ı ile koşar; mevcut TTL-cleanup cron'unun (`cron/ttl-cleanup.ts:32` — `SCHEDULE_EXPR = '0 30 3 * * *'`) **sonuna eklenmez**.

**Gerekçe (tavuk-yumurta):** watchdog'un yakalaması gereken en önemli durum **"cron hiç koşmadı"**dır. Bu kontrol cron'un kendi içine konursa, cron koşmadığında kontrol de koşmaz → alarm tam olarak ihtiyaç duyulduğu anda sessizdir. Kontrol eden ile edilen **ayrı tetikleyicide** olmak zorundadır. 09:00 seçimi: 03:30 koşumundan sonra, ama restoranın yoğun saatinden önce — alarm gören insanın gününe müdahale edecek zamanı olur.

**REDDEDİLEN alternatifler:**
- **(a) API başlangıcında (boot-time) kontrol** — restart sıklığı **güvenilmez bir tetikleyicidir**. Prod'da gözlenen aralık 27 saatte bir restart; bir hafta hiç restart olmazsa kontrol bir hafta koşmaz, deploy gününde ise günde beş kez koşup gürültü yapar. Alarmın periyodu deploy takvimine bağlanamaz. **RED.**
- **(b) Harici uptime monitörü / cron-ping servisi** — doğru çözümdür ama **altyapı işidir**: yeni bir dış bağımlılık, yeni bir hesap, yeni bir sır, KVKK açısından yeni bir veri-işleyen. ADR-041'in kapsamı uygulama-içi tenant izolasyonudur; bu kapsam kilidinin dışına çıkmak için ayrı bir ADR gerekir. **RED (bugün)** — Trade-off 2'de kalıntı risk olarak kayda geçer.

#### Karar 2 — Pencere **26 saat**; üç task **ayrı ayrı** aranır

Kontrol sorgusu, son **26 saat** içinde yazılmış `audit.purge` event'lerini arar. Üç retention task'ı için **ayrı ayrı** değerlendirilir: `payload->>'table'` ∈ { `audit_logs`, `call_logs`, `print_jobs` }.

**Gerekçe (26 = 24 + tolerans):** tam 24 saat sınırda kalır ve iki normal durumda **yanlış alarm** üretir: (a) DST geçişinde yerel saat bir saat kayar (`Europe/Istanbul` bugün sabit +03 olsa da schedule mantığı buna dayanmamalı); (b) cron advisory lock beklemesi veya yavaş bir gece koşumu event'i yarım saat geciktirebilir. 26 saat, "bir koşum tamamen atlandı" sinyalini korurken (48 değil) sınır gürültüsünü keser.

**Neden task-bazlı, neden toplu değil:** Amd5 K5'te ampirik olarak görüldü ki task'lar **bağımsız** başarısız olabilir — `tenants` GRANT'i eksikken üçü birden çöküyordu, ama yanlış pool senaryosunda yalnız self-audit izleri kayboluyordu. Tek bir "hiç purge yok mu?" sorusu, ikisi yazılıp biri yazılmadığında **yeşil** döner. Alarm mesajı **hangi task'ın eksik olduğunu** taşır (Test kriteri 2).

#### Karar 3 — Eşikler ve **KRİTİK AYRIM**: `audit_logs` için `deleted_count: 0` alarm DEĞİLDİR

| Gözlem | Karar |
|---|---|
| Task için 26 saat içinde **hiç** `audit.purge` yok | 🔴 **ALARM** — cron koşmadı ya da task sessizce çöktü |
| `print_jobs` için `deleted_count: 0` | 🔴 **ALARM** — retention sessizce ölmüş olabilir |
| `call_logs` için `deleted_count: 0` | 🔴 **ALARM** — aynı sınıf |
| **`audit_logs` için `deleted_count: 0`** | ✅ **ALARM YOK — NORMALDİR** |

> **🔴 K3 İMPLEMENTASYON DÜZELTMESİ (S134, qa-engineer bulgusu) — `deleted_count` PENCERE İÇİNDE TOPLANIR, "en yeni iz" alınmaz.** Bu kararın ilk hâli tek bir `audit.purge` izi varsayıyordu. Gerçekte cron bir gecede **iki kez** koşabilir (`pm2 restart`, elle tetikleme) ve **ikinci koşum daima `deleted_count: 0`** bırakır — çünkü ilki zaten silmiştir. "En yeni ize bak" mantığı bu durumda sağlıklı bir sistemi **arızalı gösterir**, yani watchdog'un en büyük başarısızlık modunu (yanlış alarm → alarm yorgunluğu → asıl sinyalin gömülmesi) tam olarak tetikler. Doğru soru "bu task son 26 saatte **anlamlı iş yaptı mı**" → pencere içindeki izlerin **toplamı**. Varlık kontrolü ("iz hiç yok") değişmez. Testle kayda geçti (`207 + 0 → alarm YOK`).
>
> **Ek sertleştirme (aynı bulgu ailesi):** `deleted_count` sayıya çevrilemezse (bozuk payload) `Number()` **NaN** üretir ve `NaN === 0` false olduğu için şüpheli-sıfır kontrolü **atlanır** — yani bozuk payload sessizce geçerdi. `Number.isFinite` kontrolüyle NaN **0 sayılır** (fail-closed): yanlış alarm, sessizlikten iyidir.

**`audit_logs` ayrımının gerekçesi (ampirik):** audit retention **2 yıl** ve prod'daki **en eski kayıt 2026-07-04** → cutoff'un altına düşen ilk satır **2028'de** oluşur. Yani `audit_logs` purge'ü bugün **fiilen no-op** ve `deleted_count: 0` tam olarak **sağlıklı** durumdur (Amd5 "Risk profili" bölümünde doğrulandı). `print_jobs` (30 gün) ve `call_logs` ise her gün silinecek satır üretir — orada 0 anormaldir.

**Bu ayrım yazılmazsa ne olur (alarm yorgunluğu):** watchdog **her gün** `audit_logs` için yanlış alarm çalar. İki hafta içinde operatör alarmı görmezden gelmeye başlar ve `print_jobs`/`call_logs`'un **gerçek** sinyali o gürültünün içinde gömülür. Yani eşiksiz bir watchdog, alarmı olmayan bir sistemden **daha kötüdür** — çalışıyor sanılır. Amd4 K6'nın "(a) sürekli 204 tek başına normaldir, alarmı tetikleyen **birleşimdir**" muhakemesinin bu faza düşen karşılığı budur.

**İleri bakım notu:** 2028'de ilk gerçek `audit_logs` silmesi olduğunda bu istisna **gözden geçirilmelidir** (o tarihten sonra 0 anlamlı bir sinyale döner). Kodda istisnanın yanına bu gerekçe + tarih yorumu düşülür, aksi halde 2028'de kimse neden muaf olduğunu bilmez.

#### Karar 4 — Bildirim: `captureError(new Error(...))`; **yeni Sentry yüzeyi AÇILMAZ**

Alarm, mevcut `captureError` ile gönderilir: `captureError(new Error('[watchdog] …'))`. **`captureMessage` export'u eklenmez.**

**Gerekçe:** (a) `captureError` yolu ADR-040'ın PII temizliğinden **zorunlu olarak** geçer — `sentry.ts:58` `beforeSend` + `deepRedact`. Yeni bir export (`captureMessage`) eklemek, redaction'ı atlayan **ikinci bir çıkış yüzeyi** açmak olur; KVKK açısından yeni bir sızıntı yolu ve ADR-040'ın tek-kapı varsayımının ihlali. (b) `Error` nesnesi Sentry'de **`error` seviyesinde** görünür ve **mevcut alert kuralları onu yakalar** — yeni kural yazma/bakım yükü yok. (c) Stack trace, alarmın hangi kontrolden çıktığını gösterir.

**Her alarm ayrıca `logger.error` ile de yazılır.** Gerekçe: Sentry DSN'i yoksa (dev, test, DSN'siz prod dakikaları) `captureError` **sessizce no-op**'tur — o durumda alarmın **tek izi** log satırıdır. Bu, watchdog'un kendisini "sessiz bozulma" sınıfına düşürmemek içindir (K7 ile aynı muhakeme).

**REDDEDİLEN:** (a) **e-posta/SMS/WhatsApp bildirimi** — yeni dış bağımlılık + sır + kapsam dışı; Sentry zaten kurulu ve bildirim kanalı orada yapılandırılıyor. **RED.** (b) **Yeni bir `watchdog_alerts` tablosu** — alarmı, izlenmediği için sessiz kalan bir yere yazmak problemi kendi içine gömer (migration + RLS kararı + yeni consumer). **RED.**

#### Karar 5 — `cron_purger` pool **ZORUNLU** (teknik zorunluluk, tercih değil)

Watchdog `audit_logs`'tan `audit.purge` satırlarını okur. Bu satırlar **`tenant_id IS NULL`**'dır (sistem-actor, ADR-002 §12.2 / Amd3 Karar 5). Migration 063'ün SELECT policy'si `tenant_id = nullif(current_setting(...))::uuid` olduğu için **NULL'ı dışlar** → `app_tenant` bu satırları **HİÇ GÖREMEZ** (fail-closed, Amd5 K1 (b) ile bilinçli olarak kilitlendi).

**Sonuç, app pool ile koşulursa:** watchdog her gün "üç task'ın hiçbiri koşmamış" sonucuna varır → **sürekli yanlış alarm**. Yani yanlış pool seçimi watchdog'u yalnız hatalı değil, **zararlı** yapar (K3'ün engellemeye çalıştığı alarm yorgunluğunu doğrudan üretir).

**Altyapı hazır, yeni deploy adımı YOK:** `cron_purger` BYPASSRLS + `audit_logs` üzerinde SELECT yetkisi Amd5 ile **canlıya indi** (`000_init.sql:484` `SELECT, DELETE` + mig 063 `GRANT INSERT`). Yeni rol, yeni GRANT, yeni env **gerekmez** — watchdog mevcut `cronDb` executor'ını kullanır. (⚠️ Amd5 K3 CONNECTION LIMIT nüansı: `cron_purger` prod limiti **4**, pool `max` 2 — watchdog aynı pool'u paylaştığı için ek bağlantı talebi doğurmaz.)

**Advisory lock:** `CRON_LOCK_IDS.RETENTION_WATCHDOG = 4_201_004n`, registry `packages/shared-domain/src/cron/lock-ids.ts`, mevcut `4_201_xxx` düzeninin devamı. Gerekçe: iki API instance'ı (veya `pm2 restart` çakışması) aynı anda koşarsa **çift alarm** gider; lock tek-koşum garantisi verir. Lock alınamazsa **sessizce çıkılır** (bu bir hata değil, başka instance koşuyor demektir) — fakat `logger.info` ile iz bırakılır.

#### Karar 6 — Amd4 K6'nın **Desen C'si (agent sürekli 204 + kuyrukta `queued`) REDDEDİLİR**

Amd4 K6 iki desen istemişti: **(a)** baskı-durması dedektörü (ardışık N poll `204` + kuyrukta `queued` job) ve **(b)** retention-ölümü dedektörü. Bu amendment **(b)'yi gerçekler, (a)'yı REDDEDER.** (Amd5'in `audit.purge`-yokluğu alarmı burada **A**, Amd4 (b) **B** olarak kodlanır; Amd4 (a) = **Desen C**.)

**Amd4'ün (a) için verdiği gerekçe — "kırılma sessizdir" — HATALIDIR.** Baskının durması **operasyonel olarak sessiz DEĞİLDİR**:
- Mutfak fişi gelmezse aşçı/garson **saniyeler içinde** fark eder; bu, ürünün en görünür işlevidir (Amd4 K5'in kendi ifadesiyle).
- Yazıcı yönetim ekranı **kuyruk derinliğini ve yetim kuyruğu zaten gösteriyor** (ADR-032 Amd2) — yani gözlemlenebilirlik hâlihazırda mevcut.

**Alarmın değeri, insanın fark ETMEDİĞİ şeyi yakalamasındadır.** Zaten 10 saniyede insan tarafından fark edilen bir durumu 24 saat gecikmeli bir cron'la raporlamak sıfır marjinal fayda üretir.

**Dahası, Desen C aktif ZARAR üretir (yanlış-pozitif):** yazıcı kağıdı bitince, cihaz kapatılınca, agent PC'si yeniden başlatılınca veya restoran kapalıyken kuyrukta bekleyen bir job varken **tetiklenir**. Bunların hiçbiri RLS regresyonu değildir. Sonuç K3'te reddedilen tabloya çıkar: gürültü, alarm yorgunluğu ve **A+B'nin gerçek sinyalinin gömülmesi**.

**A ve B ise gerçekten sessizdir:** retention **aylarca** ölü kalabilir, hiçbir insan fark etmez ve tek belirtisi bir gün gelen **KVKK ihlali** olur. Watchdog kapsamı bilinçli olarak **yalnız bu sınıfa** daraltılır.

**Kapsam kilidi:** Desen C bu amendment'ta **YOKTUR**. İhtiyaç doğarsa (ör. yanlış-pozitifleri elimine eden bir "agent heartbeat var ama N dakika claim yok" formülasyonuyla) **ayrı bir iş** olarak açılır ve kendi gerekçesini yazar. Amd4 K6'nın (a) maddesi bu kararla **kapatılmış** sayılır — açık DoD borcu olarak taşınmaz.

#### Karar 7 — Watchdog kendi başarısızlığını **YUTMAZ**

Kontrol sorgusu herhangi bir nedenle patlarsa (bağlantı hatası, `42501` yetki, sözdizimi, pool exhausted) hata **`captureError` ile raporlanır** ve `logger.error` yazılır. `catch {}` veya yalnız-log **yasaktır**.

**Gerekçe:** `ttl-cleanup.ts`'in üç task'ı bugün tam olarak `try/catch` + `logger.error` desenini kullanıyor ve bu desen **S134'te bulunan sessizliğin ta kendisiydi** (Amd5 K5'in 42501 bulgusu: test yeşil, log kırmızı). Alarmın kendisi aynı tuzağa düşerse **"alarmı izleyen alarm yok"** durumu doğar — watchdog sessizce ölür, herkes korunduğunu sanar. Bir izleme bileşeninin kendi arızası, izlediği arızadan **daha yüksek** öncelikli bir sinyaldir.

**Ayrım net kalır:** kontrol **bulgu** üretirse → alarm ("retention bozuk olabilir"). Kontrol **koşamazsa** → ayrı ve ayırt edilebilir bir alarm ("watchdog koşamadı"). Mesaj prefix'leri bunu Sentry'de gruplanabilir kılar.

#### Kapsam — ne DOKUNULUR, ne DOKUNULMAZ

- **Dokunulan:** `apps/api/src/cron/retention-watchdog.ts` (**yeni**, saf kontrol + alarm) · `packages/shared-domain/src/cron/lock-ids.ts` (**+1 sabit**) · `apps/api/src/index.ts` (start wiring, `cronDb` geçirilir) · `apps/api/src/cron/ttl-cleanup.ts` (**yalnız `tryAcquireLock`'a `export` eklendi** — watchdog aynı advisory-lock yardımcısını kullanır; duplike bir lock fonksiyonu iki kopya + drift üretirdi. Fonksiyon gövdesi ve mantık **değişmedi**).
- **DOKUNULMAYAN:** yeni endpoint **YOK** · RBAC değişikliği **YOK** · UI **YOK** · migration **YOK** · yeni tablo/kolon **YOK** · yeni env **YOK** · yeni DB rolü/GRANT **YOK** · `ttl-cleanup.ts`'in **mantığı DEĞİŞMEZ** (watchdog onu okur, davranışına dokunmaz; tek fark yukarıdaki `export` anahtar sözcüğü).
- **Deploy: normal.** Saf kod → merge + `git push prod` + sunucuda pull + `pm2 restart` ([[feedback_prod_deploy_push_prod_then_pull]]). Migration olmadığı için **sıra kısıtı yok**, RLS runbook'unun "kod ÖNCE / RLS SONRA" kilidi bu dilimi ilgilendirmez, yoğun-saat kısıtı **yok**.
- **Dev/test davranışı:** cron başlatılmıyorsa (`DISABLE_CRON=1` veya `CRON_DATABASE_URL` yok → Amd5 K2) watchdog da başlamaz; bu **beklenen** ve `logger.warn` ile görünür kılınmıştır (Amd5 K2 deseni aynen geçerli).

#### Test kabul kriterleri

| # | Kriter | Beklenen |
|---|---|---|
| 0 | ⚠️ **DB-adı kilidi:** `DATABASE_URL` içinde `test` yok → blok **HİÇ KOŞMAZ** | **skip** (aşağıdaki nota bakın) |
| 1 | Üç task için de son 26 saat içinde `audit.purge` var, `deleted_count > 0` | **alarm YOK** |
| 2 | Bir task'ın event'i yok (ör. `print_jobs`) | **ALARM** — mesaj **eksik task'ın adını** taşır (K2) |
| 3 | `print_jobs` event'i var ama `deleted_count: 0` | **ALARM** (K3) |
| 4 | **`audit_logs` event'i var ve `deleted_count: 0`** | **ALARM YOK** — K3'ün kritik ayrımı; bu testin kendisi K3'ün regresyon kapısıdır |
| 5 | `call_logs` event'i var ama `deleted_count: 0` | **ALARM** (K3) |
| 6 | Event **26 saatten eski** (ör. 30 saat önce) | **"yok" sayılır → ALARM**; 25 saat önceki event ise **taze** sayılır (pencere sınırı iki yönlü test edilir) |
| 7 | Kontrol sorgusu hata fırlatır (sahte pool / geçersiz SQL) | **`captureError` ÇAĞRILIR** + `logger.error`; hata yutulmaz (K7) |
| 8 | Advisory lock başka bir oturumda tutuluyor | sessizce çıkılır, alarm gönderilmez, `logger.info` izi var (K5) |
| 9 | **NEGATİF KONTROL (K5'in zorunluluğunun kanıtı)** — watchdog **`app_tenant` pool'uyla** koşturulur | **YANLIŞ ALARM üretir** (NULL-tenant satırları görülemez) → testle kayda geçer; `cron_purger`'ın tercih değil **zorunluluk** olduğunun kesin kanıtı |
| 10 | **Aynı task için pencerede İKİ iz** (`207` + `0`, cron iki kez koştu) | **alarm YOK** — K3 düzeltmesi: toplam alınır, "en yeni" alınmaz |
| 11 | Alarm üretilen her durumda `captureError` **alarm sayısı kadar** çağrılır; sağlıklı durumda ve `audit_logs=0` muafiyetinde **hiç** çağrılmaz | bildirim kanalı doğrulanır (K4) — "alarm üretildi" ile "alarm bildirildi" ayrı şeyler |

> **⚠️ Kriter 0 — DB-adı kilidi neden var (qa bulgusu + memory `feedback_local_test_db_separate`):** bu test dosyası `DELETE FROM audit_logs WHERE tenant_id IS NULL` çalıştırır. Diğer test dosyaları tenant-scoped sildiği için risksizdir; burada **NULL-tenant** sildiğimiz için `DATABASE_URL` yanlışlıkla `pos_dev`'e (ya da daha kötüsü prod'a) yönlenirse **gerçek `audit.purge` izleri silinir** — yani retention'ın kanıtı yok edilir ve watchdog'un izlediği veri kaybolur. Bu yüzden DB adı `test` içermiyorsa blok hiç koşmaz. Kilit ampirik doğrulandı: `pos_dev` adıyla 14 test **skip** edildi ve bağlantı hiç kurulmadı (kasten yanlış parola verilerek teyit).

**Kriter 9'un gerekçesi:** Amd4 K5 / Amd5 K6'nın standardı — kanıt yeşil test değil, **yanlış yapılandırmada kırmızıya dönen** test. Burada kanıt tersten kurulur: doğru pool'da yeşil, yanlış pool'da **alarm** çıkar; bu, K5'in iddiasını ampirik olarak sabitler ve ileride "neden app pool kullanmıyoruz?" sorusunu bir refactor'a değil bu testle bu paragrafa çıkarır ([[feedback_adr_decision_vs_code_structure]]).

**Test-DB notu:** lokal test DB'si `pos_dev`'den ayrı ([[feedback_local_test_db_separate]]); sentetik `audit.purge` satırları `cron_purger` rol-pool'u (Amd5 K6 helper'ı) ile yazılır — `app_tenant` NULL yazamaz (mig 063 `AND tenant_id IS NOT NULL`). Zaman pencereleri sabit `created_at` ile kurulur, `sleep` ile **değil**.

#### Sonuçlar

- (+) **Amd4 K6 + Amd5'in alarm borcu kapanır** — ADR'de Accepted ama kodda var olmayan iki karar gerçeklenir; runbook'un "Sentry alarmı var" ifadesi artık **doğru** olur.
- (+) **F4e'nin RETENTION tarafı için güvenlik ağı hazır.** `agents` RLS'i açıldığında retention/cron tarafındaki sessiz kırılma en geç 24 saatte raporlanır.
  > **🔴 DÜZELTİLDİ (ADR-041 Amd7 K8 + Düzeltme 1, 2026-10-05).** Bu maddenin ilk hâli *"F4e'nin güvenlik ağı hazır"* diyordu — **kapsam fazla geniş yazılmıştı.** Watchdog yalnız `audit_logs`'taki üç retention task'ının `audit.purge` izlerini okur; `agents` RLS'i kırılsa bile gece retention cron'u `cron_purger` altında **normal koşmaya devam eder** ve watchdog **tertemiz yeşil** kalır. Yani watchdog F4e'nin **baskı tarafını KAPSAMAZ**. Ayrıca Amd4 K4'ün *"4 context'siz site"* envanteri de yanlıştı — gerçek sayı **10** (Amd7 Bağlam (b)). F4e'nin baskı tarafındaki dedektörü **ayrı bir mekanizmadır**: `agents` gözlem yazımlarında **`rowCount === 0`** kontrolü (Amd7 Düzeltme 1 (3b), `observability/reportZeroRowUpdate.ts`) + 8/8 negatif kontrol testi. Bu düzeltme **watchdog'un kapsamını daraltmaz-genişletmez**, yalnız belgesini doğrular; watchdog kodu değişmemiştir.
- (+) **S134'te iki kez elle bulunan bozulma sınıfı artık otomatik yakalanır** — sahte-yeşil test ve yutulmuş `42501`, ikisi de `deleted_count`/event-yokluğu üzerinden görünür hâle gelir.
- (+) **Sıfır yeni yüzey:** endpoint/RBAC/UI/migration/env/rol yok, PII temizliği ADR-040'ın mevcut tek kapısından geçer (K4), bypass yüzeyi büyümez (mevcut `cronDb` paylaşılır).
- (+) **Deploy riski asgari:** saf kod, migration yok, sıra kısıtı yok; başarısız olsa bile retention ve baskı yolları **etkilenmez** (watchdog salt-okuma + alarm).
- (+) K3'ün `audit_logs` istisnası, alarmı **gün-1'den itibaren güvenilir** kılar → operatörün alarma güvenme alışkanlığı korunur.
- (−) **Watchdog günde bir koşar → en kötü durumda bozulma ~24 saat fark edilmez.** Kabul: retention pencereleri 30 gün (`print_jobs`/`call_logs`) ve 2 yıl (`audit_logs`); bir günlük gecikme maddi kayıp veya KVKK ihlali üretmez. Daha sık koşmak aynı sorguyu boşa tekrarlar (cron gecede bir kez yazar; saatlik kontrol 23 kez aynı sonucu bulur) ve yalnız gürültü/bağlantı yükü ekler.
- (−) **Cron scheduler'ın kendisi ölürse watchdog da ölür ve sessizlik geri döner** (süreç çökmesi, `DISABLE_CRON=1`, node-cron'un hiç kurulmaması). Bu, K1'in **(b) reddiyle bilinçli kabul edilen kalıntı risktir**; kapatmak harici bir monitör ister (kapsam dışı, ayrı ADR). ⚠️ **Kayda geçer: bu amendment "cron süreci yaşıyor mu?" sorusunu ÇÖZMEZ**; yalnız **"cron koştu ama task'ı sessizce başarısız oldu mu?"** sorusunu çözer. Runbook'ta bu sınır aynı cümlelerle yazılmalıdır, aksi halde operatör kapsamadığı bir riskten korunduğunu sanır.
- (−) Desen C reddedildiği için **baskı-durmasının** otomatik dedektörü **yok**; güvence insan gözlemi + yazıcı yönetim ekranıdır (K6 gerekçesi). F4e sonrası bu yeterli bulunmazsa yanlış-pozitif üretmeyen bir formülasyonla ayrı iş açılır.
- (−) K3'ün `audit_logs` istisnası **zamana bağlı bir varsayım** taşır (ilk gerçek silme 2028). Kodda tarih yorumu var ama unutulursa 2028'de `audit_logs` retention'ı sessizce bozulabilir ve watchdog muaf tuttuğu için susar. Kabul: iki yıllık ufuk, alternatifi her gün yanlış alarmdır.
- (−) Watchdog `cronDb`'ye (BYPASSRLS) bağımlıdır → §13.5 A1'in "in-process bypass pool" kalıntısını **kullanan ikinci bileşen** olur. Yeni yüzey açmaz ama o pool'un kaldırılmasını ileride biraz daha zorlaştırır (Amd5'in kabul edilmiş riskinin devamı).

#### 🔴 Kardeş artefaktlar — implementer bu listeyi TAMAMLAMADAN dilimi kapatmaz

[[feedback_adr_sibling_drift]]: amendment'ler kardeş dosyayı unutuyor ve bu canlı bug'a dönüşüyor. Watchdog için güncellenmesi **zorunlu** dosyalar:

- [ ] **`docs/ops/f3-rls-deploy-runbook.md`** — `audit_logs` bölümündeki **"Sentry alarmı" notu artık KODLANDI**: hangi kontrol koşuyor (`retention-watchdog.ts`, 09:00), neyi kapsıyor (A: event yokluğu / B: `deleted_count: 0`), **neyi kapsamıyor** (⚠️ cron süreci ölürse watchdog da ölür — Sonuçlar (−) 2; ⚠️ `audit_logs` için `deleted_count: 0` **bilerek** alarm değil — K3). Operatörün "alarm gelmiyorsa her şey yolunda" yanılgısına düşmemesi için kapsam sınırı **açıkça** yazılır.
- [ ] **`docs/context-anchor.md` §2** — oturum satırı ([[feedback_session_close_anchor]]).
- [ ] **`docs/compliance/kvkk-data-inventory.md`** — retention tablosundaki **"✅ Otomatik"** satırlarına **watchdog atfı**: silme yalnız otomatik değil, artık **izleniyor** (hangi kontrol, hangi sıklık, hangi kanal). KVKK m.7/m.12 açısından "sildik" iddiasının yanında "silindiğini doğruluyoruz" ifadesi denetlenebilir hâle gelir. ⚠️ `audit_logs` satırına K3 istisnası + 2028 notu düşülür (aksi halde "izleniyor" ifadesi o satır için yanıltıcı olur).
- [ ] **`.claude/memory/decisions.md` ADR-040 (Sentry EU + KVKK)** — `captureError(new Error(...))` deseninin **alarm mekanizması olarak** kullanıldığı notu: Sentry artık yalnız "hata yüzeyi" değil, aynı zamanda **aktif kontrol çıkış kanalıdır**; `captureMessage` gibi ikinci bir export **bilinçli olarak eklenmedi** (K4 gerekçesi). Not düşülmezse ADR-040 okuyan biri `captureMessage` eklemenin zararsız olduğunu sanır.
- [ ] **`.claude/memory/decisions.md` ADR-002 §13.7 (yeni TTL task ekleme forward-ref)** — watchdog'un **cron registry'sine eklendiği** + `CRON_LOCK_IDS.RETENTION_WATCHDOG = 4_201_004n` sabitinin kayda geçmesi. ⚠️ Ayrıca **forward-ref genişletilir**: bundan sonra eklenen her yeni TTL task'ı, watchdog'un `payload->>'table'` beklediği isim listesine de eklenmelidir — aksi halde yeni task **izlenmeden** canlıya çıkar (bu amendment'ın çözdüğü sorunun aynısı, yeni tabloda).
- [ ] **`.claude/plans/active-plan.md`** — watchdog dilimi durumu + **Amd4 K6 (a)/Desen C'nin REDDEDİLDİĞİ** (açık borç olarak taşınmıyor, K6) + sıradaki dilim **F4e** (ayrı login-resolution ADR'si).

---

### Amendment 7 (Accepted) — F4e **DAR kapsam**: `users` · `agents` · `refresh_tokens` RLS; Amendment 2 Karar 2'nin "pre-context" gerekçesi DÜZELTİLİR; çok-tenant login mimarisi v5.1'e ERTELENİR

- **Durum**: Accepted (S135, 2026-09-30 — ürün sahibi **dar F4e** kapsamını onayladı)
- **Tarih**: 2026-09-30 (Session 135)
- **İlişki**: ADR-041 (Accepted) + **Amd2 Karar 1/2/3 (DÜZELTİLİR — aşağıda K1)** + Amd4 (F4d-2 `print_jobs`, **Karar 4 `agents` envanteri DÜZELTİLİR — K2**) + Amd5 (`audit_logs`, `cron_purger` BYPASSRLS deseni) + Amd6 (retention watchdog; **Sonuçlar (+)2'deki "F4e'nin güvenlik ağı hazır" ifadesi DÜZELTİLİR — K8**). Ayrıca ADR-004 Amd2 (print-agent register/auth) ve ADR-003 hata kataloğuna dokunur.
- **Kapsam**: RLS kampanyasının **son fazı**. Tablo sayısı **23 → 26**. İki migration (**064**, **065**), ~14 `withTenant` sarımı, iki repo imza değişikliği, iki `.catch(()=>{})` kaldırılması, bir ölü güvenlik dalının silinmesi. **Yeni endpoint YOK · yeni RBAC YOK · yeni UI YOK · yeni DB rolü YOK · yeni env YOK · yeni BYPASSRLS pool YOK.**

> **🔴 BU AMENDMENT BİR ÖNCEKİ KARARI DÜZELTİYOR.** Amendment 2 Karar 2, üç tabloyu birden "pre-context / chicken-and-egg" diyerek F4'ten çıkarıp adı konmamış bir **login-resolution ADR'sine** bağlamıştı. 2026-09-30'da satır-satır yapılan consumer envanteri (`.claude/plans/f4e-consumer-inventory.md`) o gerekçenin **üç tablodan ikisi için kodla çeliştiğini** gösterdi. Amendment 2 sessizce geçilmez: yanlış olan gerekçe, onu çürüten satırlarla birlikte burada kayda geçer ve **supersede** edilir.

#### Bağlam

##### (a) Amendment 2 Karar 2'nin gerekçesi — hangi satırlar çürütüyor

| Tablo | Amd2 Karar 2'nin iddiası | Kodda doğrulanan (2026-09-30) | Hüküm |
|---|---|---|---|
| `users` | *"Login credential lookup — email/parola ile aranır, henüz JWT yok → **tenant bilinmiyor**"* | `routes/auth.ts:117-121` → `createUsersRepository(deps.db)` + `findByEmail(deps.tenantId, req.body.email)`. Tenant **sunucu-taraflı sabitten** gelir ve login'den **ÖNCE** bilinir. `/me` JWT'den okur. Repo'nun her metodu zaten `tenantId` parametresi alıp `.where('tenant_id','=',tenantId)` uygular. | ❌ **chicken-and-egg YOK** |
| `agents` | *"Token→agent lookup pre-context"* | `middleware/print-agent-auth.ts:102-113` → tenant **doğrulanmış JWT payload'ından** (`payload['tid']`) gelir; sorguda zaten `.where('tenant_id','=',tenantId)` var. Amd2 token→agent lookup'ı **auth middleware'i sandı**; gerçekte o yol yalnız **register** akışıdır (`print-jobs.ts:596`). | ❌ **chicken-and-egg YOK** (yalnız register hariç) |
| `refresh_tokens` | *"users ile aynı chicken-and-egg"* | `repositories/refresh-tokens.ts:81-88` `findByTokenHash(tokenHash)` ve `:90-99` `findActiveByFamilyForUpdate(familyId)` — diğer tüm repo'ların aksine **tenant parametresi ALMIYOR**; tenant bulunan satırın kendisinden öğreniliyor. Rotasyon `auth/refresh.ts:166-168`'de **`apps/api/src`'teki TEK düz `.transaction()`** içinde koşuyor. | ✅ **gerçek** chicken-and-egg |

**Amd2'nin hatasının kaynağı:** karar matrisi "login çok-tenant'ta tenant çözümü ister" **genel doğrusundan** yürüdü, ama **bu kod tabanının bugünkü hâline bakmadı**. Bu kod tabanında login tenant'ı zaten çözmüyor — `deps.tenantId` sunucu sabitini kullanıyor. Yani Amd2, **var olmayan bir engeli** üç tabloya birden genelledi ve gerçek engeli (`findByTokenHash`) yanlış gerekçeyle etiketledi. Ders: [[feedback_dont_generalize_one_denial]]'ın RLS karşılığı — **bir tablodaki gerçek engelden diğer ikisine genelleme yapılmış.**

##### (b) Envanter denetimi — Amd4 Karar 4'ün `agents` listesi %40 tamdı

Amd4 Karar 4, F4e'nin `agents` yüzeyini **4 satır** olarak önceden yazmıştı (`print-agent-auth.ts:107` + `print-jobs.ts:597`/`:623`/`:734`). Gerçek sayı **10 context'siz erişim**. Eksik altı satır: `print-agent-auth.ts:127` · `orders.ts:1000` · `print-jobs.ts:264` · `printers.ts:149` · `printers.ts:206` · `print-jobs.ts:647` (INSERT). [[feedback_rls_consumer_completeness_audit]] bir kez daha doğrulandı: **faz açılmadan önce yazılan "tahmini envanter" kanıt değildir**; sayım fazın kendi PR'ında yeniden yapılır.

##### (c) ⚠️ Envanterin kendisi de denetlendi — `users` için YANLIŞ ALARM bulundu ve düzeltildi

`.claude/plans/f4e-consumer-inventory.md` §2a, `print/enqueue-{bill,cancel,kitchen,packing}-job.ts`'teki dört `users` okumasını *"executor `db` → context'siz → force-RLS'te dört fiş türünün tamamı basılamaz"* diye **en yüksek riskli bulgu** olarak işaretlemişti. **Bu bulgu YANLIŞTIR** ([[feedback_subagent_audit_verify_before_acting]]):

- `db` bir **parametre adıdır**, executor türü değil: `enqueueBillJob(db: Kysely<DB>, …)` (`enqueue-bill-job.ts:51-52`). Envanter yerel değişken adını okumuş, çağıranı okumamış.
- **19 üretim çağrısının 19'u da `trx` geçiyor** (`orders.ts:849, 879, 1035, 1041, 1289, 1540, 1740, 1785, 1939, 2884, 2919, 2974, 2989, 3013` · `payments.ts:228`); test dosyaları hariç başka çağıran yok.
- **Ampirik kesin kanıt:** aynı dört dosyada `users` SELECT'i ile `print_jobs` INSERT'i (`enqueue-bill-job.ts:191-192` vb.) **aynı executor'ı** kullanır. `print_jobs` **migration 062 ile force-RLS ve canlıdır**, ve **baskı prod'da çalışmaktadır**. Eğer bu executor context'siz olsaydı `print_jobs` INSERT'i bugün 42501 alırdı. Dolayısıyla dört yol **zaten tenant context'i altındadır**.

**Neden bu düzeltme kayda geçiyor:** yanlış alarm, doğru alarm kadar pahalıdır — implementer olmayan bir kırılmayı önlemek için dört dosyaya gereksiz dokunur ve bu dokunuşun kendisi risk üretir. Ayrıca bu düzeltme bize **bedava bir envanter doğrulama tekniği** verdi ve K7'de standart hâline getiriliyor: *"hedef tablonun okuması, zaten force-RLS olan bir tablonun yazmasıyla aynı executor'ı paylaşıyorsa, o site kanıtlı biçimde context'lidir."*

##### (d) Bu fazın gerçek yüzeyi

Envanter + denetim sonrası F4e ikiye ayrılıyor:

- **(A) Mekanik `withTenant` sarımı — ~14 site.** F4a–F4d'de dört kez kanıtlanmış desen. Yeni mimari mekanizma **yok**.
- **(B) İki dar pre-context yüzeyi.** Yalnızca (1) refresh-token rotasyonu (`auth/refresh.ts:150-200`) ve (2) print-agent **register** (`print-jobs.ts:591-656`). Toplam iki akış.

Yani F4e, Amd2'nin sandığı gibi bir **"çok-tenant login mimarisi"** işi değil; bir mekanik sarım fazı + iki noktasal karar.

#### Karar 1 — F4e **DAR** kapsamda yapılır; çok-tenant login mimarisi **v5.1'e ertelenir**; Amd2 Karar 1/2/3'ün F4e satırları **SUPERSEDE** edilir

**Karar:** F4e bu amendment kapsamında **bugün** tamamlanır: ~14 sarım + `users`/`agents`/`refresh_tokens` force-RLS + iki pre-context yüzeyi için **tek-tenant'a özgü, açıkça sınırlanmış** bir çözüm (K4). **Çok-tenant login/tenant-resolution mimarisi YAZILMAZ.**

**Gerekçe — kapsam kilidi (CLAUDE.md "Ürün sınırı"):** bugün **1 tenant** var; ileride "2-3 işletme" hedefi var, "5-20 şubeli zincir" **hedef değil**. Bugün ihtiyaç duyulmayan, gereksinimleri henüz bilinmeyen (tenant seçimi subdomain'den mi, e-posta domain'inden mi, açık liste ile mi?) bir login mimarisini şimdi yazmak **sessiz kapsam büyümesidir**. Dahası kötü mimari üretir: gerçek kullanıcı olmadan tasarlanan tenant-seçimi arayüzü tenant #2 geldiğinde **yeniden** yazılır — yani iş iki kez yapılır.

**Karşı-gerekçe ve neden yetersiz:** *"RLS tam kapsama ikinci-tenant ön-koşuluydu (Amd2 Karar 1); dar F4e o ön-koşulu tamamlamaz."* — **Yanlış.** Dar F4e, **26 tablonun tamamını DB-enforced izole eder**; ikinci-tenant ön-koşulu olan **veri izolasyonu TAMAMLANIR**. Geriye kalan, izolasyon değil **tenant seçim UX'i**dir — bu bir güvenlik ön-koşulu değil, bir ürün özelliğidir ve v5.1'e aittir.

**Amd2 düzeltmeleri (kanonik metin buradadır):**
- **Amd2 Karar 1'in "tek yapısal istisna — pre-context auth grubu"** ifadesi **geçersizdir**: `users` ve `agents` pre-context değildir (Bağlam (a)). İstisna **iki akışa** daralır: refresh rotasyonu + agent register.
- **Amd2 Karar 2 matrisinin `users` ve `agents` satırları YANLIŞTIR**; `refresh_tokens` satırının **sonucu doğru, gerekçesi eksiktir** (gerçek engel `findByTokenHash`'in imzasıdır, "login chicken-and-egg" değil).
- **Amd2 Karar 3'ün F4e satırı** (*"F4 data-fazlarında DEĞİL; login-resolution ADR'sinde"*) **supersede edilir**: F4e **bu amendment'tadır**.
- **Amd2 Sonuçlar (−)2** (*"F4 sonunda hâlâ RLS'siz → ikinci-tenant tam-hazır DEĞİL"*) bu amendment tamamlandığında **kapanır**.
- **"login-resolution ADR'si" borcu SİLİNMEZ, DARALIR.** Yeni tanımı K4'te: tenant #2 geldiğinde **üç çağrı yerinde** tek bir tenant-çözüm fonksiyonu devreye alınır. Bu, Amd2'nin öngördüğü "login'i yeniden yaz" işinden çok daha küçüktür — bu amendment o gelecekteki işi **küçültür**.

#### Karar 2 — Fazlama: **iki PR, iki migration**. F4e-1 = `agents` (mig **064**) · F4e-2 = `users` + `refresh_tokens` **TEK migration** (mig **065**)

| Faz | Tablolar | Migration | Neden bu gruplama |
|---|---|---|---|
| **F4e-1** | `agents` | `064_rls_agents.sql` | Diğer ikisinden **tamamen bağımsız**; hiçbir ortak transaction yok. Baskı hattını etkiler → kendi negatif kontrolü ve kendi deploy penceresi olmalı. Önce gider çünkü kırılması **gürültülüdür** (K8) ve geri alması kolaydır. |
| **F4e-2** | `users` + `refresh_tokens` | `065_rls_users_refresh_tokens.sql` | **Bölünemez.** `auth/refresh.ts:166-170` tek bir düz `.transaction()` içinde **hem** `refresh_tokens` (`trxRepo`) **hem** `users` (`createUsersRepository(trx)`) repo'su açıyor. |

**`users` + `refresh_tokens` neden ayrı fazlara BÖLÜNEMEZ:** ikisi aynı transaction'ın içinde. Yalnız biri force-RLS'e alınırsa, o transaction'ı `withTenant`'a çevirmek **zorunlu** hâle gelir — ama çevirmek diğer tablonun erişim şeklini de değiştirir. Sonuç: iki PR arasında, **login yenilemesinin yarım-çalıştığı** bir ara durum. Refresh rotasyonu tüm oturumların kalp atışıdır; kırılırsa **her kullanıcı 401 alır**. Kırılma yüzeyi atomikse faz da atomik olmalıdır. Ayrıca K4'ün çözümü (repo imzası değişikliği) **her iki tabloyu aynı anda** ilgilendirir — bölmek aynı değişikliği iki kez, yarısı ölü hâlde yaptırır.

**Policy şekli (kilitli):** üç tablo da **mutable**'dır → Amd5'in `audit_logs` için gerektirdiği **komut-spesifik** policy'ye **gerek yoktur**; standart generic `FOR ALL` tenant-eşleşme policy'si uygulanır. Ancak bu **bilinçli bir seçimdir, varsayım değildir** — [[feedback_generic_rls_policy_covers_all_commands]]: generic policy **DELETE dâhil tüm komutları** açar ve bu üç tabloda **istenen** budur (kullanıcı silme, agent revoke/silme, token revoke/rotate hepsi normal uygulama işlemidir). Migration yorumuna bu cümle **yazılır**, aksi halde sonraki okuyucu `audit_logs` desenini yanlışlıkla buraya da taşır.

**⚠️ Deploy ön-uçuş — GRANT denetimi ZORUNLU (Amd5'in en pahalı dersi):** `audit_logs` fazında **eksik `GRANT SELECT ON tenants`** üç retention task'ını birden sessizce çökertecekti. Aynı sınıf burada tekrar edebilir. Her iki migration'ın ön-uçuşunda `app_tenant` ve (varsa) diğer rollerin `users` · `agents` · `refresh_tokens` üzerindeki `SELECT/INSERT/UPDATE/DELETE` yetkileri **`information_schema.role_table_grants`'ten okunarak** doğrulanır ve kanıt PR açıklamasına yapıştırılır. "Vardır herhâlde" kabul edilmez.

**Migration numaraları:** `packages/db/migrations/` içinde en yüksek numara **063** (`063_rls_audit_logs.sql`); 064+ **boş** — 2026-09-30'da doğrulandı. ⚠️ Merge öncesi `gh pr list --state open` ile açık PR'larda 064/065 kullanılmadığı teyit edilir ([[feedback_pr_merge_collision_avoidance]]).

#### Karar 3 — Mekanik sarım: **~14 site**, F4a–F4d deseni aynen

**`agents` (F4e-1) — 7 sarım:** `middleware/print-agent-auth.ts:107` (SELECT) · `:127` (UPDATE `last_seen_at`) · `routes/orders.ts:1000` · `routes/print-jobs.ts:264` (UPDATE `declared_kinds`) · `routes/print-jobs.ts:734` · `routes/printers.ts:149` · `:206`. Zaten sarılı 3 site (`printers.ts:393/403/465`, opener `:462`) **DEĞİŞMEZ**.

**`users` (F4e-2):** `repositories/users.ts`'in 8 erişimi **executor-enjekteli** — repo değişmez, **çağıranlar** sarılır. `enqueue-*-job.ts` ×4 **DOKUNULMAZ** (Bağlam (c): zaten context'li, kanıtlı). `seed.ts:118/133` prod dışı, `migrator` rolü → **kapsam dışı**.

**`refresh_tokens` (F4e-2):** repo'nun 9 erişimi de executor-enjekteli; sarım `auth/refresh.ts` ve login/logout çağıranlarında yapılır.

**🔴 Sarımdan bağımsız, ondan ÖNCE düzeltilecek gerçek bug:** `print-agent-auth.ts:127-131` `last_seen_at` UPDATE'inde **`tenant_id` filtresi HİÇ YOK** — yalnız `.where('id','=',agentId)`. Bu bir RLS eksiği değil, **uygulama-katmanı scoping eksiğidir** ve bugün de yanlıştır (base ADR'nin "tek unutulan WHERE" sınıfı). `.where('tenant_id','=',tenantId)` eklenir; `agentId` UUID olduğu için bugün sömürülebilir değildir ama **eksik WHERE'in kendisi bulgudur** ve RLS onu maskelemeden önce düzeltilir. Bu, cerrahi değişiklik kuralının istisnası değildir: aynı satırı zaten `withTenant`'a alıyoruz.

#### Karar 4 — Pre-context mekanizması: **sunucu-sabiti tenant çözümü** (`deps.tenantId` repo imzasına). Sınırlı BYPASSRLS pool **REDDEDİLİR**

İki pre-context yüzeyi de aynı mekanizmayla çözülür:

**(1) Refresh rotasyonu.** `findByTokenHash(tenantId, tokenHash)` ve `findActiveByFamilyForUpdate(tenantId, familyId)` **imzalarına `tenantId` eklenir** (diğer tüm repo metodlarıyla aynı biçim). Çağıran `auth/refresh.ts` tenant'ı **login ile birebir aynı kaynaktan** alır: `deps.tenantId` sunucu sabiti. `params.db.transaction()` → `withTenant(params.db, tenantId, …)` olur; ön-okuma (`:157`) da aynı context'e taşınır.

**(2) Agent register.** `print-jobs.ts:591-601`'deki **tenant-ötesi** aday araması kaldırılır: istemcinin sunduğu `tenantIdShort` prefix'i `deps.tenantId`'nin prefix'iyle **karşılaştırılır**; eşleşmezse mevcut **`AUTH_INVALID_CREDENTIALS` 401** döner (yeni hata kodu **yok**, yeni oracle **yok**). Eşleşirse tüm register akışı `withTenant(deps.tenantId, …)` içinde koşar ve aday sorgusu kendi tenant'ına daralır. bcrypt döngüsü korunur (aynı `api_key_hash` birden çok agent satırında olabilir).

**REDDEDİLEN — (A) Sınırlı BYPASSRLS pool (`auth_resolver`, `cron_purger` deseni):**
- (+) Çok-tenant'ta çalışır; desen S134'te kanıtlandı.
- (−) **Yeni DB rolü + yeni parola/sır + yeni env + yeni prod adımı + yeni CONNECTION LIMIT ayarı.** Bugün fayda üretmeyen bir yetenek için kalıcı operasyon yükü.
- (−) **🔴 Belirleyici gerekçe — BYPASSRLS'i istek yoluna, üstelik EN ÇOK saldırılan yola koyar.** `cron_purger` gece koşan, dışarıdan tetiklenemeyen, üç sabit sorgusu olan bir bileşendir; bypass yetkisinin oradaki kalıntı riski dardır. Auth/refresh yolu ise **kimliği doğrulanmamış istek** tarafından, saniyede defalarca, istemci girdisiyle tetiklenir. Oraya BYPASSRLS koymak, ADR-041'in **tam olarak engellemek için var olduğu** şeydir: o yoldaki tek mantık hatası **tüm tenant'ların tüm verisini** açar. Öncelik sırası (CLAUDE.md): **1. Güvenlik** > 6. Geliştirme hızı.
- (−) §13.5 A1'in "in-process bypass pool" kalıntısını **üçüncü** bileşene yayar (Amd6'nın kabul ettiği riskin büyütülmesi).
- **RED.**

**SEÇİLEN — (B) Sunucu-sabiti tenant çözümü. Belirleyici gerekçe: SIFIR yeni çok-tenant borcu üretir.**
İtiraz şudur: *"tek-tenant'a özgü çözüm, çok-tenant'ta çalışmaz."* Doğru — **ama bu bir gerileme değildir, çünkü login ZATEN aynı kısıta sahiptir** (`auth.ts:119` `findByEmail(deps.tenantId, …)`). Yani (B), sistemin hâlihazırda her girişte kullandığı tenant-çözüm kuralını refresh ve register'a da uygular. **Tek-tenant varsayımı yayılmaz — mevcut varsayımın yayılma alanı içinde kalır ve DAHA GÖRÜNÜR olur.**

Sonuç: tenant #2 geldiğinde değişmesi gereken yer **tek bir kavramdır** — `deps.tenantId`'nin nereden geldiği — ve tam olarak **üç çağrı noktasında** görünür: `auth.ts` login · `refresh.ts` rotasyon · `print-jobs.ts` register.

> 🔄 **ADR-042 DÜZELTMESİ (2026-10-14): nokta sayısı ÜÇ DEĞİL DÖRT.** `POST /auth/logout` (`routes/auth.ts`, `revokeRefreshToken(deps.db, deps.tenantId, …)`) bu envanterde **gözden kaçmıştı**. ADR-042 dördünü de tek paylaşımlı modüle (`auth/tenantResolution.ts`) bağladı. ⚠️ Ayrıca `print-jobs.ts` register **çözmüyor, KARŞILAŞTIRIYOR** (K4(2) bilinçli) → ikinci şubenin print-agent'ı bugünkü kodla kaydolamaz; gövdesi **Faz 3**'tür (DD triyajında `MIM-7b`). Bu K4'ün sunset koşulu ADR-042 ile insan-auth yarısında **gerçekleşti**. v5.1'in "login-resolution" işi böylece *"login'i yeniden yaz"*tan *"tenant kaynağını üç yerde değiştir"*e iner.

**🔴 K4 sunset guard — varsayım SESSİZ kalmaz.** Tek-tenant varsayımı yalnız yorum satırına yazılırsa, tenant #2'yi ekleyen kişi refresh ve register'ın sessizce yanlış tenant'a bağlandığını **fark etmez** (bu amendment'ın düzelttiği hatanın aynısı, yeni kılıkta). Bu yüzden API açılışında mevcut boot-assertion zincirine (M4/M5 deseni) **bir kontrol daha** eklenir: `tenants` tablosunda **birden fazla satır** varsa `captureError` + `logger.error` ile *"ADR-041 Amd7 K4 sunset koşulu tetiklendi: auth tenant-çözümü tek-tenant sabitine bağlı"* raporlanır. **API durdurulmaz** (ikinci tenant'ı eklemek meşru bir iştir; amaç engellemek değil, sessizliği kırmaktır). Yeni env/rol/GRANT gerektirmez — `tenants` üzerindeki SELECT yetkisi Amd5 ile zaten canlıdır.

#### Karar 5 — Sessiz-yutma siteleri: `.catch(() => {})` **KALDIRILIR** → `logger.error` **+** `captureError`

`middleware/print-agent-auth.ts:132` (`last_seen_at`) ve `routes/print-jobs.ts:272` (`declared_kinds`). **Fire-and-forget davranışı KORUNUR** — istek başarısız edilmez, `await` eklenmez, yanıt gecikmesi değişmez. Değişen tek şey: `catch` **boş kalmaz**.

**Gerekçe:** bu iki site, F4e'nin **tek gerçekten sessiz** yüzeyidir (K8). `last_seen_at` ve `declared_kinds` donarsa yazıcı yönetim ekranı **bayat veri gösterir**, yetim-kuyruk hesabı yanlış kurulur ve kimse uyarılmaz. Bu, S134'te iki kez elle bulunan sınıfın ta kendisidir (Amd6 Bağlam). Mevcut yorumların *"correctness etkilemez"* gerekçesi **RLS öncesi için** doğruydu; force-RLS altında aynı `catch` artık gerçek bir DB arızasını (bağlantı kopması, pool exhaustion, **GRANT kaybı → `42501`**, `WITH CHECK` ihlali, deadlock/timeout) sessizce yutabilir → gerekçe geçersizleşir.

> **🔴 DÜZELTİLDİ (Düzeltme 1, 2026-10-05).** Bu paragrafın ilk hâli *"sarım eksik kalırsa `42501` doğrudan `catch`'e düşer ve hiçbir iz bırakmadan kaybolur"* diyordu. **Bu öncül yanlıştır ve çıkarılmıştır:** force-RLS altında context'siz bir UPDATE/DELETE/SELECT **hata fırlatmaz** — `USING` yüklemi satırı görünmez kılar ve komut `rowCount=0` ile **başarıyla** döner. `42501` yalnız `WITH CHECK` ihlalinde (INSERT / UPDATE'in ürettiği satır) veya **tablo GRANT eksikliğinde** gelir. K5 **iptal edilmemiştir** — yukarıdaki gerçek arıza sınıfını yakalamayı sürdürür — ama **eksik sarımın dedektörü DEĞİLDİR**. O sınıfın dedektörü **Düzeltme 1 (3b)**'dir (`rowCount === 0`). Ölçüm tablosu ve PostgreSQL semantiği: Düzeltme 1 (1).

**Neden `captureError` de, yalnız log değil:** log-only, "yazıldı ama kimse okumuyor" demektir — Amd6 K7'nin reddettiği durum. Sentry aynı hatayı **tek issue'da gruplar**, bu yüzden her poll'da tekrarlanan bir hata Sentry'yi doldurmaz, **sayacı yükseltir** — ki yüksek sayaç burada tam olarak istenen sinyaldir. `captureError` yolu ADR-040'ın `beforeSend` + `deepRedact` PII kapısından geçer (yeni çıkış yüzeyi açılmaz, Amd6 K4 ile aynı kural).

**REDDEDİLEN:** (a) *`await` edip isteği düşürmek* — `last_seen_at` bir gözlem alanıdır; onun için baskı poll'unu 500'e düşürmek **çalışan bir sistemi gözlem uğruna kırmaktır**. **RED.** (b) *Yalnız `logger.error`* — yukarıdaki gerekçeyle **RED**.

#### Karar 6 — Fingerprint oracle **KAPATILIR**: sorgu tenant-scoped olur, tenant-ötesi 409 dalı **SİLİNİR**

Amd4'te açık bulgu olarak kayıtlı olan `print-jobs.ts:622-626` (`.where('device_fingerprint','=',…)`, tenant filtresi yok) bu amendment'ta **kapanır**. Sorgu `withTenant` altında kendi tenant'ına daralır; `otherTenantRow` dalı ve onun ürettiği **409 `AGENT_FINGERPRINT_CONFLICT`** yanıtı **kaldırılır**.

**Oracle neydi:** geçerli bir API anahtarına sahip tenant A'daki bir agent, rastgele bir `device_fingerprint` göndererek 409 ↔ 201 farkından **o cihazın başka bir tenant'ta kayıtlı olup olmadığını** öğrenebiliyordu. Yani başka işletmenin donanım envanteri hakkında sorgulanabilir bilgi.

**🔴 Silmenin güvenli olduğunun kesin kanıtı — UNIQUE kısıtı tenant-scoped'dur:** `037_create_agents_table.sql:30` → `CONSTRAINT agents_tenant_device_uq UNIQUE (tenant_id, device_fingerprint)`. **Global unique DEĞİL.** Dolayısıyla tenant-ötesi dalın kaldırılması bir `23505` unique-violation riski **üretemez**; kısıt zaten aynı fingerprint'in farklı tenant'larda var olmasına izin veriyor. 409 dalı, **DB'nin hiç talep etmediği** bir küresel benzersizliği uygulamaya çalışıyordu.

**Davranış değişikliği ve neden DOĞRU:** fingerprint'i başka tenant'ta kayıtlı olan bir cihaz, artık kendi tenant'ında **başarıyla kaydolur**. Bu doğru davranıştır: aynı fiziksel PC meşru olarak iki işletmeye hizmet edebilir ve DB kısıtı bunu zaten öngörmüştür. Eski davranış, **güvenlik kılığına girmiş bir bug**tu.

**Neden dalı "RLS zaten boş döndürür" deyip bırakmıyoruz:** force-RLS altında `otherTenantRow` **daima `undefined`** olur → dal **ölü koda** dönüşür. Güvenlik kontrolü gibi **görünen** ölü kod, canlı kontrolden daha tehlikelidir: sonraki okuyucu korunduğunu sanır (Amd6 K6'nın "gerçeklenmemiş alarm" muhakemesi).

**`AGENT_FINGERPRINT_CONFLICT` hata kodu:** ADR-003 hata kataloğundan **silinmez**, **deprecated / ulaşılamaz** olarak işaretlenir + Amd7 K6 referansı düşülür. Gerekçe: kod istemci sözleşmesinin parçasıdır; katalogdan silmek, eski bir print-agent sürümünün hâlâ o kodu tanıyor olabileceği gerçeğini gizler. Yeni kullanım **eklenmez**.

#### Karar 7 — Negatif kontrol **ZORUNLU**, artı iki ek kanıt kuralı

Her sarım için **ampirik** kanıt şarttır ([[feedback_rls_test_harness_app_tenant_role]]): **sarımı geçici olarak sök → `app_tenant` testi KIRMIZI → geri sar → YEŞİL.** Kanıt PR açıklamasına yazılır. "Test yeşil" tek başına kanıt **değildir** — F4d-2'de beş sarımın sökülü hâlde de yeşil kaldığı görülmüştü.

**Ek kural 1 — rol teyidi ([[feedback_verify_role_switch_with_current_user]]):** her RLS test dosyası, assert'lerden **önce** `SELECT current_user` ile `app_tenant` altında olduğunu doğrular. `SET LOCAL ROLE` transaction dışında **sessizce etkisizdir** ve sorgu süperuser olarak koşarsa test sahte-yeşildir. S134'te bu tuzağa **üç kez** düşüldü; bir kez de prod doğrulamasında.

**Ek kural 2 — paylaşılan-executor kanıtı (Bağlam (c)'den türetilen yeni teknik):** bir erişimin context'li olduğu, **aynı executor'ın zaten force-RLS bir tabloya yazdığı** gösterilerek kanıtlanabilir. Bu, statik "executor adı" taramasından üstündür ve yanlış alarmı önler. Envanter PR'ında bu yol kullanıldıysa **hangi force-RLS tablosuna dayanıldığı yazılır**.

#### Karar 8 — Amd6 watchdog'u F4e'yi **KAPSAMIYOR** (Amd6 Sonuçlar (+)2 düzeltilir); Desen C **YİNE REDDEDİLİR**, yerine K5'in nokta-atışı dedektörü

**Cevap: HAYIR.** Amd6 watchdog'u yalnız `audit_logs`'taki üç retention task'ının `audit.purge` izlerini okur. `agents` RLS'i kırılırsa agent auth 401 verir ve **baskı durur** — ama gece retention cron'u `cron_purger` altında, `agents` tablosuna hiç dokunmadan **normal koşmaya devam eder**. Watchdog **tertemiz yeşil** kalır. Amd6 Sonuçlar (+)2'deki *"F4e'nin güvenlik ağı hazır"* ifadesi bu nedenle **YANLIŞTIR ve düzeltilir**: watchdog F4e'nin **retention tarafını** korur, **baskı tarafını korumaz**.

**Desen C (ardışık N poll `204` + kuyrukta `queued`) YİNE REDDEDİLİR.** Amd6 K6'nın gerekçesi geçerliliğini korur ve F4e verisiyle **güçlenir**: `agents` RLS kırılması **operasyonel olarak sessiz değildir** ve artık **üç** yüksek sesli belirtisi sayılabilir — (1) `print-agent-auth.ts:114-121` **401 `AGENT_REVOKED`** döner ve print-agent bunu kendi log'una yazar; (2) mutfak fişi gelmez, aşçı **saniyeler içinde** fark eder; (3) yazıcı yönetim ekranı kuyruk derinliğini ve yetim kuyruğu zaten gösterir (ADR-032 Amd2). Desen C'nin yanlış-pozitif üretecekleri (kağıt bitmesi, agent PC restart'ı, restoran kapalıyken bekleyen job) değişmedi. **RED.**

**Ama Amd4 K6'nın sorusu boş bırakılmaz — yeni ve DAR formülasyon:** F4e'nin gerçekten sessiz yüzeyi baskının durması **değil**, K5'teki iki fire-and-forget yazımdır: onlar kırıldığında **hiçbir şey durmaz**, yalnız gözlem alanları donar ve yazıcı ekranı **yanlış bilgi** gösterir. F4e'nin dedektörü bu yüzden bir cron **değildir** — nokta-atışı, çağrı-anında çalışan bir kontroldür ve **yeni cron, yeni schedule, yeni yüzey açmaz**.

> **🔴 DÜZELTİLDİ (Düzeltme 1, 2026-10-05).** Bu paragrafın ilk hâli dedektörü **K5'in `captureError`'ı** olarak adlandırıyor ve *"Amd4 K6 bu kararla tamamen kapanır"* diyordu. İkisi de **geçersizdir**: K5'in koruduğu iki site **UPDATE**'tir, ve context'siz UPDATE `42501` fırlatmaz (`rowCount=0` ile sessizce başarılı döner) → K5 bu sınıfı **yakalayamaz**; negatif kontrol 2'de ampirik olarak görüldü (sarım söküklüyken `last_seen_at` NULL kaldı, Sentry'ye hiçbir kayıt düşmedi). F4e'nin gerçek dedektörü **Düzeltme 1 (3b)**'de kararlaştırılan **`rowCount === 0` → `logger.error` + `captureError`** kontrolüdür (gerçeklendi: `apps/api/src/observability/reportZeroRowUpdate.ts`). Amd4 K6, F4e için **(3b) canlı olduğu için** karşılanmış sayılır — bu kararın kendisiyle değil. Gerekçe zinciri ve yanlış-pozitif analizi: Düzeltme 1 (3b)/(3c).

#### Kapsam — ne DOKUNULUR, ne DOKUNULMAZ

- **Dokunulan:** `packages/db/migrations/064_rls_agents.sql` (**yeni**) · `065_rls_users_refresh_tokens.sql` (**yeni**) · `middleware/print-agent-auth.ts` · `routes/print-jobs.ts` · `routes/printers.ts` · `routes/orders.ts` (tek sarım) · `auth/refresh.ts` · `packages/db/src/repositories/refresh-tokens.ts` (**iki imza**) · `apps/api/src/index.ts` (K4 sunset guard) · `__tests__/tenant-isolation.test.ts` (**+3 matris satırı**).
- **DOKUNULMAYAN:** yeni endpoint **YOK** · RBAC **YOK** · UI **YOK** · yeni DB rolü/pool/env **YOK** · `enqueue-*-job.ts` ×4 **YOK** (Bağlam (c)) · `repositories/users.ts` **YOK** (executor-enjekteli) · `seed.ts` **YOK** · `cron_purger` ve retention hattı **YOK** · Amd6 watchdog'u **YOK** (K8: kapsamı değişmiyor, yalnız belgesi düzeltiliyor).
- **Deploy:** RLS runbook'unun **"kod ÖNCE / RLS SONRA"** kilidi **geçerlidir** — sarım kodu prod'a iner ve doğrulanır, migration **sonra** koşar. İki faz **ayrı** deploy edilir; F4e-1 (`agents`) önce. **Yoğun saat dışında.** `git push prod` + sunucuda pull ([[feedback_prod_deploy_push_prod_then_pull]]). Deploy sonrası duman testi **[USER] tarafından kağıtta** doğrulanır — 204 veya 200 yanıtı **kanıt DEĞİLDİR** (S134 dersi).
- **Geri alma:** her migration'ın `DISABLE ROW LEVEL SECURITY` karşılığı runbook'a yazılır; F4e-2 geri alınırsa **login yenilemesi** derhâl düzelir (kod tarafı RLS'siz de doğru çalışır — `tenantId` filtreleri uygulama katmanında da geçerlidir).

#### Test kabul kriterleri

| # | Kriter | Beklenen |
|---|---|---|
| 1 | `tenant-isolation.test.ts` matrisine **`users` · `agents` · `refresh_tokens`** satırları eklenir; `app_tenant` altında karşı-tenant satırı **görünmez** | 0 satır |
| 2 | Her sarım için **negatif kontrol**: sarımı sök → test **KIRMIZI** | ampirik kanıt PR'da (K7) |
| 3 | Her RLS test dosyası assert'lerden önce `current_user = 'app_tenant'` doğrular | sahte-yeşil kapısı (K7 ek kural 1) |
| 4 | **Login** (`POST /auth/login`) `app_tenant` altında **çalışır** | 200 + token |
| 5 | **Refresh rotasyonu** `app_tenant` altında **çalışır**; rotasyon+reuse+grace testlerinin tamamı yeşil | mevcut davranış **birebir** korunur |
| 6 | Karşı-tenant'a ait geçerli bir refresh token sunulur | **`AUTH_REFRESH_INVALID`** (satır hiç görülmez) — K4'ün izolasyon kanıtı |
| 7 | **Agent register** `app_tenant` altında **çalışır** (yeni kayıt + idempotent re-register) | 201 / mevcut satır re-use |
| 8 | Register'da **prefix uyuşmazlığı** (başka tenant'ın kısa id'si) | **401 `AUTH_INVALID_CREDENTIALS`** — yeni kod yok, oracle yok (K4) |
| 9 | Başka tenant'ta kayıtlı bir `device_fingerprint` ile register | **BAŞARILI** (409 **DEĞİL**) — K6 oracle'ının kapandığının kanıtı |
| 10 | **Print-agent poll** `app_tenant` altında uçtan uca: auth → claim → `declared_kinds` yazımı → `last_seen_at` yazımı | dördü de **başarılı**; DB'de değerler **güncellenmiş** |
| 11a | **Eksik-sarım dedektörü (Düzeltme 1 (3b)) — `rowCount === 0` dalı.** `reportZeroRowUpdate` birim-testi: `0 satır → alarm` · `1 satır → susar` · `boş dizi → alarm` · `3 satır → susar`; ayrıca `agentId`'nin Sentry **mesajına girmediği** assert edilir (ADR-040 PII kuralı). Negatif kontrol: dedektör susturulunca **2 test KIRMIZI** (`expected false to be true`), geri alındı → dosya yedekle birebir aynı. | ✅ **GERÇEKLENDİ** — `apps/api/src/observability/reportZeroRowUpdate.ts` (ayrı modül, iki çağrı yeri ona bağlı) + `apps/api/src/__tests__/report-zero-row-update.test.ts` (4 case). İstek yine **başarılı** (fire-and-forget korunur) |
| 11b | **K5 kanıtı — FIRLATILAN hata dalı.** Kanıt, eksik sarımla **DEĞİL**, gerçekten fırlatan bir hatayla verilir (ör. kapatılmış pool / sahte DB hatası). | `captureError` **ÇAĞRILIR** + `logger.error`; istek yine **başarılı** |
| 12 | **Yazıcı yönetim ekranı** yolları (`printers.ts:149`, `:206`) ve `orders.ts:1000` hedef-doğrulama `app_tenant` altında | normal çalışır; cross-tenant id → **404** (mevcut davranış) |
| 13 | **K4 sunset guard:** `tenants` tablosunda 2 satır varken boot | `captureError` + `logger.error` **ÇAĞRILIR**, API **ayağa kalkar** |
| 14 | **GRANT ön-uçuşu:** `role_table_grants` çıktısı üç tablo × ilgili roller için PR'a yapıştırılır | eksik yetki **YOK** (Amd5 dersi) |
| 15 | **[USER] kağıt duman testi** — deploy sonrası mutfak + adisyon fişi gerçek yazıcıdan basılır | fiziksel çıktı; 204 kanıt değil |

#### Sonuçlar

- (+) **RLS kampanyası BİTER: 26 tablo force-RLS.** Amd2 Karar 1'in "ikinci-tenant öncesi tam kapsama" ön-koşulu — **veri izolasyonu boyutuyla** — tamamlanır; Amd2 Sonuçlar (−)2 kapanır.
- (+) **Parola hash'leri (`users`) ve oturum token'ları (`refresh_tokens`) DB-enforced izole.** Bunlar sistemin en hassas iki tablosuydu ve kampanyanın sonuna kalmışlardı; artık uygulama katmanındaki tek bir unutulan `WHERE` onları sızdıramaz.
- (+) **Amd2 Karar 2'nin yanlış gerekçesi kayda geçerek düzeltildi** — gelecekte "pre-context" etiketi, kod okunmadan bir tabloya yapıştırılamaz. Envanterin kendisi de denetlendi ve **bir yanlış alarm** (Bağlam (c)) ayıklandı.
- (+) **Fingerprint oracle kapandı** ve yerine ölü kod bırakılmadı (K6); tenant-ötesi bilgi sızıntısı yolu yok edildi.
- (+) **F4e'nin tek sessiz yüzeyi (iki fire-and-forget yazım) dedektöre bağlandı** — yeni cron/schedule/yüzey açmadan. ⚠️ **Düzeltme 1 ile revize:** dedektör K5'in `captureError`'ı **değil**, (3b)'nin **`rowCount === 0`** kontrolüdür (`observability/reportZeroRowUpdate.ts`). K5 bunun **yanında** durur ve gerçek DB arızalarını yakalar. Amd4 K6 borcu **(3b) canlı olduğu için** kapandı — K8'in kendisiyle değil (K8'in `42501` öncülü çürütüldü).
- (+) **Yeni prod adımı YOK, yeni rol/env/sır YOK, yeni bypass pool YOK.** §13.5 A1 bypass kalıntısı **büyümedi** — kampanyanın son fazı, bypass yüzeyini genişletmeden kapanıyor.
- (+) **v5.1'in login işi KÜÇÜLDÜ:** "çok-tenant login mimarisi yaz"dan "tenant kaynağını üç çağrı noktasında değiştir"e indi ve o üç nokta belgelendi (K4).
- (−) **Tek-tenant varsayımı artık üç yerde** (login · refresh · register). Tenant #2 geldiğinde üçü birden değişmek zorunda; biri unutulursa **sessiz yanlış-tenant** riski doğar. Azaltıcı: K4 sunset guard boot'ta alarm çalar; kabul edilen kalıntı risk: guard `tenants` sayısını görür, **yanlış eşleşmeyi** değil.
- (−) **`refresh_tokens` repo'sunun iki imzası değişiyor** → `auth/refresh.ts`'in dikkatle test edilmiş reuse/grace/lock mantığına dokunuluyor. Bu, kampanyanın **en riskli tek değişikliğidir**: kırılırsa etki "bir ekran bozuldu" değil, **tüm kullanıcılar oturumdan düşer**. Azaltıcı: mevcut rotasyon test paketinin tamamı `app_tenant` altında yeşil olmadan merge yok (Kriter 5).
- (−) **Agent register davranışı değişiyor** (K6): fingerprint çakışmasında artık 409 yerine başarılı kayıt. Tek-tenant'ta gözlenebilir etkisi **yok**, ama ADR-004 Amd2'nin sözleşmesi değişti ve belgelenmezse ileride "neden 409 gelmiyor?" sorusu bir bug avına dönüşür.
- (−) **K5'in `captureError`'ı, geçici DB sarsıntılarında da Sentry'ye düşer** (poll sıklığı yüksek). Kabul: Sentry dedup'u tek issue'da gruplar ve yüksek sayaç burada **istenen** sinyaldir; sessizliğe dönmek S134'ün hatasını tekrarlamak olurdu.
- (−) **İki ayrı deploy penceresi** gerekir (F4e-1, F4e-2) ve ikisi de "kod ÖNCE / RLS SONRA" kilidine tabidir → kampanyanın son fazı tek oturumda kapanmayabilir.

#### 🔴 Kardeş artefaktlar — implementer bu listeyi TAMAMLAMADAN fazı kapatmaz

[[feedback_adr_sibling_drift]]: amendment'ler kardeş dosyayı unutuyor ve bu **canlı bug'a** dönüşüyor. F4e için güncellenmesi **zorunlu** dosyalar:

- [ ] **`.claude/memory/decisions.md` — ADR-041 Amendment 2 Karar 1/2/3/Sonuçlar** → düzeltme notu: Karar 2 matrisinin `users` ve `agents` satırları **YANLIŞ** (Amd7 Bağlam (a) satır kanıtlarıyla), `refresh_tokens` satırının gerekçesi eksik; Karar 3'ün F4e satırı **Amd7 ile supersede**; Karar 1'in "pre-context auth grubu" istisnası **iki akışa daralır**; Sonuçlar (−)2 **kapandı**. ⚠️ Kanonik metin Amd7'dedir — Amd2'ye **yalnız ileri-referans** düşülür, metin kopyalanmaz (çift-kaynak drift'i).
- [ ] **`.claude/memory/decisions.md` — ADR-041 Amendment 4 Karar 4** → `agents` envanteri **4 satır değil 10**; eksik altı satır listelenir + "faz öncesi tahmini envanter kanıt değildir" notu. Ayrıca **fingerprint oracle açık kaydı Amd7 K6 ile KAPANDI**.
- [ ] **`.claude/memory/decisions.md` — ADR-041 Amendment 6 Sonuçlar (+)2** → *"F4e'nin güvenlik ağı hazır"* ifadesi **DÜZELTİLİR**: watchdog F4e'nin **baskı tarafını kapsamaz** (K8). Bu düzeltme atlanırsa operatör ve sonraki geliştirici, olmayan bir korumaya güvenir.
- [ ] **`.claude/memory/decisions.md` — ADR-041 §13.5 (bypass pool envanteri)** → auth yoluna **BYPASSRLS pool EKLENMEDİĞİ** ve neden eklenmediği (K4 RED gerekçesi) kayda geçer; aksi halde ileride "cron_purger deseni auth'a da uygulanır" diye yanlış emsal kurulur.
- [ ] **`.claude/memory/decisions.md` — ADR-004 Amendment 2 (print-agent register/auth)** → register akışı artık **tenant-scoped**: prefix-eşleşme kontrolü + tenant-ötesi aday aramasının kaldırılması + **409 `AGENT_FINGERPRINT_CONFLICT` dalının silinmesi** ve davranış değişikliği (aynı fingerprint farklı tenant'ta artık **başarıyla** kaydolur; DB kısıtı zaten `(tenant_id, device_fingerprint)`).
- [ ] **`.claude/memory/decisions.md` — ADR-003 hata kataloğu** → `AGENT_FINGERPRINT_CONFLICT` **deprecated / ulaşılamaz** işareti + Amd7 K6 referansı. Silinmez (istemci sözleşmesi), yeni kullanım eklenmez.
- [x] **`docs/ops/f3-rls-deploy-runbook.md` — §F4e-1 (`agents`, mig 064): ✅ YAPILDI.** Kilitli sıra ("kod ÖNCE / RLS SONRA"), **GRANT/rol adımı olmadığının kanıtı** (Amd5 dersi; ön-uçuş sonucu: `agents` default-ACL kapsamında → yeni GRANT gerekmiyor, Düzeltme 1 (5)), migration'ın `AccessExclusiveLock` alması ve eşzamanlı poll'ların **kuyruklanması**, doğrulama listesi, **acil rollback SQL'i**. ⚠️ Dedektör sınırı doğru hâliyle yazıldı: **watchdog bu fazı kapsamaz**; F4e'nin dedektörü `agents` gözlem yazımlarındaki **`rowCount === 0`** alarmıdır (Düzeltme 1 (3b)) — *K5'in Sentry alarmı değil* (bu maddenin ilk hâli öyle diyordu, **düzeltildi**). Migration dosyası da artık **§F4e-1**'e işaret ediyor. ⏳ **AÇIK: §F4e-2** (mig **065**, `users`+`refresh_tokens`) — ayrı pencere, kendi geri-alma adımı ve **kağıt duman testi** zorunluluğu (204 kanıt değil) o dilimde yazılır.
- [ ] **`docs/compliance/kvkk-data-inventory.md`** → `users` (parola hash'i, e-posta) ve `refresh_tokens` satırlarına **"DB-enforced tenant izolasyonu (RLS, mig 065)"** notu; `agents` için mig 064. KVKK m.12 (veri güvenliği) açısından teknik tedbir kaydı.
- [ ] **`.claude/plans/active-plan.md`** → F4e **DAR kapsam** kararı, iki dilim (F4e-1 / F4e-2) durumu, **çok-tenant login mimarisinin v5.1'e ertelendiği** ve v5.1 borcunun yeni (daralmış) tanımı: *"tenant kaynağını üç çağrı noktasında değiştir"*.
- [ ] **`docs/context-anchor.md` §2** → S135 oturum satırı ([[feedback_session_close_anchor]]); RLS kampanyasının **26 tabloyla kapandığı** (veya hangi dilimin kaldığı).
- [ ] **`.claude/memory/scratchpad.md`** → açık kayıt: **K4 sunset koşulu** (tenant #2 geldiğinde login·refresh·register üçlüsü) + K4 guard'ın **yalnız tenant sayısını** gördüğü, yanlış-eşleşmeyi görmediği kalıntı riski.
- [ ] **`.claude/plans/f4e-consumer-inventory.md`** → §2a'nın **yanlış alarm** olduğu düzeltmesi (Bağlam (c)) ve §5'teki altı sorunun **Amd7 K1–K8 ile cevaplandığı** notu. Envanter dosyası kanıt tabanıdır; düzeltilmeden bırakılırsa sonraki okuyucu var olmayan bir kırılmayı düzeltmeye çalışır.

#### 🔴 Düzeltme 1 (2026-10-05, Session 135) — K5/K8'in `42501` öncülü **ampirik olarak çürütüldü**

> **Bu bir Amendment 8 DEĞİLDİR.** Amendment 7'nin kararları geçerliliğini korur; yalnız Karar 5 ve Karar 8'in dayandığı **bir PostgreSQL davranış öncülü** yanlıştı ve K8'in o öncülden türettiği **sonuç** yeniden karara bağlanmaktadır. Düzeltme, hatanın bulunduğu amendment'ın içinde kalır — çünkü hata bu amendment'ın kendi muhakemesindedir, yeni bir kapsam değildir.

##### (1) Yanlış öncül ve doğrusu

**Amd7'nin iddiası (K5 Gerekçe + K8 son paragraf):** *"RLS açıldıktan sonra sarım eksik kalırsa `42501` doğrudan `catch`'e düşer ve hiçbir iz bırakmadan kaybolur"* → dolayısıyla `catch`'i `logger.error` + `captureError` ile doldurmak **eksik sarımın dedektörüdür**.

**Ölçüm (F4e-1 implementasyonu sırasında):** `pos_test` üzerinde, **migration 064 uygulanmış** (`agents` FORCE ROW LEVEL SECURITY), **`app_tenant` rolü altında**, her senaryoda `SELECT current_user` ile rol teyitli ([[feedback_verify_role_switch_with_current_user]]):

| Senaryo | UPDATE | DELETE | SELECT | INSERT |
|---|---|---|---|---|
| tenant context **YOK** (= sarım eksik) | **hata YOK, `rowCount=0`** | hata YOK, 0 satır | hata YOK, 0 satır | **`42501`** |
| tenant context **YANLIŞ** tenant | hata YOK, `rowCount=0` | hata YOK, 0 satır | 0 satır | `42501` |
| tenant context **DOĞRU** | `rowCount=1` | 1 satır | 1 satır | başarılı |

**PostgreSQL semantiği (öncülün neden yanlış olduğu):** bir RLS policy'sinin iki ayrı yüklemi vardır ve **farklı işlere** bakarlar:
- **`USING` = görünürlük filtresi.** `SELECT`/`UPDATE`/`DELETE`'in **hangi satırları göreceğini** belirler. Eşleşmeyen satır **yok sayılır** — hata değil, *var olmayan satır*. Komut `0 satır etkilendi` ile **BAŞARIYLA** döner. Bu, `WHERE id = <mevcut-olmayan-id>` ile semantik olarak aynı sonuçtur ve ikisi birbirinden **ayırt edilemez**.
- **`WITH CHECK` = yazma doğrulaması.** `INSERT`'in eklediği ve `UPDATE`'in **ürettiği** satırın policy'ye uyup uymadığını denetler. İhlal → **`42501` (`insufficient_privilege`)**.

Yani `42501` yalnız iki durumda gelir: **(a)** `WITH CHECK` ihlali (INSERT, veya UPDATE'in `tenant_id`'yi context dışına taşıması), **(b)** tablo/kolon **GRANT eksikliği** (Amd5'in `GRANT SELECT ON tenants` dersi — o da bir yetki hatasıydı, RLS filtresi değil).

**Amd7'nin hatasının kaynağı:** K5/K8, S134'te `audit_logs` fazında yaşanan gerçek bir olaydan genelleme yaptı — orada yutulan `42501` bir **INSERT**'in (`audit.purge` izi) `WITH CHECK … AND tenant_id IS NOT NULL` ihlaliydi. Doğru teşhis, **yanlış sınıfa** genellendi. [[feedback_dont_generalize_one_denial]]'ın üçüncü görünümü: bir komut türündeki davranış, tüm komut türlerine yayıldı.

**🔴 Neden kritik:** K5'in koruduğu **iki site de tam olarak UPDATE**'tir — `middleware/print-agent-auth.ts` `last_seen_at` ve `routes/print-jobs.ts` `declared_kinds`. Yani K5'in `captureError`'ı, **tasarlandığı tek işi** (eksik sarımı yakalamak) yapamaz. Bu çıkarım da teorik kalmadı: **negatif kontrol 2'de ampirik olarak görüldü** — sarım söküklüyken `last_seen_at` **NULL kaldı** ve `logger.error`/Sentry'ye **hiçbir kayıt düşmedi**. Kod tarafındaki iki yorum bloğu (`print-agent-auth.ts` ve `print-jobs.ts`, commit `9e954e1`) bu sınırı zaten doğru biçimde belgeliyor; ADR metni onların arkasında kalmıştı — bu düzeltme o drift'i kapatır.

##### (2) Karar 5 **İPTAL EDİLMEZ** — kapsamı daralır

K5 **geçerlidir ve uygulanmıştır.** Boş `.catch(() => {})` **RLS'den bağımsız olarak** yanlıştı ve kaldırılması doğru kararın kendisidir. K5'in bugün koruduğu gerçek hata sınıfı:

- **bağlantı kopması / pool exhaustion** (DB sarsıntısı — en olası gerçek vaka),
- **GRANT kaybı** (`42501`; Amd5'in üç retention'ı sessizce çökertecek olan sınıf — bu fazda da olabilir),
- **`WITH CHECK` ihlali** (bir UPDATE `tenant_id`'yi context dışına taşırsa),
- **deadlock / serialization failure / statement timeout**,
- şema sürüklenmesi (kolon tipi, enum, constraint ihlali).

**Değişen tek şey — tek cümleyle:** **K5, eksik sarımın dedektörü DEĞİLDİR.** K5 Gerekçe'sindeki *"sarım eksik kalırsa `42501` doğrudan `catch`'e düşer"* cümlesi **silinir**; yerine *"sarım eksik kalırsa komut hata fırlatmaz, `rowCount=0` ile sessizce başarılı döner — bu sınıfın dedektörü Düzeltme 1 (3)'tedir"* yazılır. K5'in `captureError` tercihi (log-only yerine) ve `await` etmeme tercihi (fire-and-forget korunur) **aynen** geçerlidir.

##### (3) Karar 8'in sonucu YENİDEN KARARA BAĞLANIR — `rowCount === 0` çalışma-zamanı dedektörü **KABUL EDİLİR**

K8'in *"Amd4 K6 bu kararla **tamamen kapanır**"* sonucu **çürük öncüle dayanıyordu ve geri alınır.** Dört soru ayrı ayrı cevaplanır:

**(3a) Negatif kontrol testleri yeterli mi? — HAYIR, ama vazgeçilmezdir.** F4e-1'de **8/8 sarım için** negatif kontrol üretildi ve CI'da koşuyor (K7). Bunlar **önlemedir** (CI-zamanı, regresyonu merge'den önce durdurur), **çalışma-zamanı dedektörü değildir**. Kapsadıkları: "bir geliştirici sarımı söker" sınıfı. Kapsamadıkları: test edilmeyen yeni bir çağrı yolu, prod'a özgü GRANT/rol farkı, migration'ın yarım koşması. **Kabul ediliyor mu? Evet — ama F4e'nin *tek* güvenlik ağı olarak DEĞİL.** Bir CI kapısını çalışma-zamanı alarmı yerine saymak, Amd6 K7'nin reddettiği *"alarmı izleyen alarm yok"* durumunun kardeşidir.

**(3b) Çalışma-zamanı dedektörü — `rowCount === 0` kontrolü: KABUL.** İki K5 sitesinde fire-and-forget mutasyonun sonucu **okunur**; etkilenen satır sayısı **0 ise** `logger.error` + `captureError` çağrılır (`'agents gözlem yazımı 0 satır etkiledi — tenant context yanlış veya satır yok (ADR-041 Amd7 Düzeltme 1)'`). Fırlatılan hata yolu (K5) **aynen kalır**; bu, onun **yanındaki ikinci dal**dır. İstek yine düşürülmez, `await` yine eklenmez.

**Belirleyici gerekçe — bu iki sitede `rowCount=0` YAPISAL OLARAK İMKÂNSIZDIR:** her iki UPDATE'e de ancak `requireAgentJwt` **başarıyla geçildikten sonra** ulaşılır; o middleware aynı `tenantId` context'i altında `agents` satırını **SELECT edip bulmuştur** (`row === undefined` olsaydı `401 AGENT_REVOKED` dönerdi, K3). Yani UPDATE anında satırın **o tenant context'inde görünür olduğu kanıtlıdır**. `rowCount=0` dönmesinin tek yapısal açıklaması, **UPDATE'in context'inin SELECT'in context'inden farklı olmasıdır** — yani tam olarak eksik/yanlış sarım. Dedektör, aramadığı hiçbir şeyi ölçmez.

**Yanlış-pozitif analizi (zorunlu inceleme):**

| Olası yanlış-pozitif | Gerçekleşir mi | Ayırt edilebilirlik |
|---|---|---|
| **Agent gerçekten silinmiş** (`DELETE` — `printers.ts` yolu), poll ile aynı milisaniyede | ✅ Evet, mümkün | **TEK SEFERLİK.** O agent'ın JWT'si bir sonraki poll'da `401 AGENT_REVOKED` alır ve site bir daha hiç çalışmaz → alarm **tekrarlamaz**. Eksik sarım ise **her poll'da** tetiklenir (saniyede defalarca). Sentry sayacı: `1` ↔ binlerce. |
| **Agent revoke edilmiş** (`revoked_at` set) | ❌ Hayır | UPDATE'in `WHERE`'inde `revoked_at` filtresi **yok** → satır eşleşir, `rowCount=1`. |
| **`last_seen_at` değeri aynı kalıyor** (no-op yazım) | ❌ Hayır | Postgres eşleşen satırı **güncellenmiş sayar**; `rowCount=1`. |
| **Değer değişmeyen `declared_kinds`** | ❌ Hayır | Aynı sebeple `rowCount=1`. |
| Geçici DB sarsıntısı | ❌ Hayır | Hata **fırlatılır** → K5 dalına düşer, bu dala düşmez. |

Tek gerçek yanlış-pozitif (silme yarışı) **frekansla ayırt edilir** ve K5'in zaten kabul ettiği *"Sentry dedup eder, yüksek sayaç burada istenen sinyaldir"* gerekçesiyle aynı çerçeveye girer (Amd7 Sonuçlar (−)4). Maliyet: iki blokta mutasyon sonucunun okunması. **Yeni cron YOK · yeni schedule YOK · yeni endpoint YOK · yeni env/rol/GRANT YOK · yeni Sentry yüzeyi YOK** (ADR-040 `beforeSend`/`deepRedact` kapısı aynen, Amd6 K4 kuralı korunur).

**REDDEDİLEN alternatifler:** **(a) Dedektörü hiç yazmamak, negatif kontrollere güvenmek** — RED: F4e'nin *tek* sessiz yüzeyini prod'da kör bırakır; (3a)'daki gerekçe. **(b) UPDATE'i `await` edip `rowCount=0`'da isteği 500'e düşürmek** — RED: K5'in zaten reddettiği şey; gözlem alanı uğruna çalışan baskı hattı kırılır. **(c) Bir cron'un `last_seen_at` bayatlığını taraması** — RED: Desen C'nin tüm yanlış-pozitifleri geri gelir (agent PC kapalı, restoran kapalı, kağıt bitti) ve 24 saat gecikmelidir; nokta-atışı dedektör varken gürültülü olanı seçmek Amd6 K3'ün reddettiği tabloya çıkar.

**🔴 Kapsam ve sahiplik — yeni iş AÇILMAZ:** her iki site de **`agents` tablosunun sitesidir** → bu **F4e-1'e aittir**, F4e-2'ye veya ayrı bir işe **değil**. Değişiklik, F4e-1'in **zaten dokunduğu iki bloğun içinde** kalır (cerrahi değişiklik kuralı sağlanır: aynı satırları bu faz için hâlihazırda yeniden yazıyoruz). **Zamanlama kilidi:** dedektör, **migration 064 prod'da koşmadan ÖNCE** canlı olmalıdır — RLS kapalıyken `rowCount=0` bu sitelerde zaten imkânsızdır, dolayısıyla dedektörün değeri yalnız RLS açıldıktan sonra başlar ve runbook'un *"kod ÖNCE / RLS SONRA"* kilidi bunu **doğal olarak** sağlar. Kod F4e-1'in kod-dilimiyle iner. **F4e-2 için ek iş YOKTUR:** `users` ve `refresh_tokens` yüzeyinde fire-and-forget mutasyon **bulunmamaktadır** (tüm yazımları `await` edilir ve hata yolu istek yanıtına bağlıdır) — bu düzeltme F4e-2'nin kapsamını **büyütmez**.

**Genel kural olarak kayda geçer (gelecek fazlar/işler için):** *fire-and-forget bir mutasyon, force-RLS bir tabloda, context'li olduğu kanıtlı bir okumadan sonra koşuyorsa, `rowCount === 0` o mutasyonun context kaybının **tek** gözlemlenebilir izidir.* Yeni bir fire-and-forget yazım eklenirse bu kontrol **onunla birlikte** yazılır.

**(3c) Amd4 K6 F4e için KARŞILANMIŞ sayılır — ama K8'in gerekçesiyle değil, (3b) ile.** Amd4 K6'nın kuralı *"her RLS fazı kendi sessiz-bozulma desenini alarma ekler"*. F4e'nin sessiz-bozulma deseni = **`agents` gözlem yazımının context kaybı**; dedektörü = **`rowCount === 0` → `captureError`** (çalışma-zamanı) **+ 8/8 negatif kontrol** (CI-zamanı önleme). İkisi birlikte kuralı karşılar. ⚠️ **(3b) uygulanmazsa bu madde geçersizdir** ve Amd4 K6 F4e için **açık borç olarak taşınır** — o durumda DoD'de kapatılmamış madde olarak görünür. Borcun kapanma koşulu tek cümleyle: *"iki K5 sitesinde `rowCount===0` dalı canlı ve testiyle kanıtlı."*

**(3d) Desen C yeniden değerlendirildi — RED DEVAM EDİYOR, gerekçesi GÜÇLENDİ.** Amd6 K6 ve Amd7 K8'in üç gerekçesi bu düzeltmeden **etkilenmiyor** ve kontrol edildi: (1) `agents` **SELECT**'i context kaybederse `USING` satırı gizler → `row === undefined` → **`401 AGENT_REVOKED`** → her poll reddedilir → **baskı durur**; bu yol force-RLS altında da **gürültülüdür** (ölçüm tablosu bunu doğruluyor: SELECT hata fırlatmaz ama 0 satır döner, kod 0 satırı zaten 401'e çeviriyor). (2) mutfak fişi gelmezse aşçı saniyeler içinde fark eder. (3) yazıcı yönetim ekranı kuyruk derinliğini gösterir (ADR-032 Amd2). Yanlış-pozitif üreticileri (kağıt bitmesi, agent PC restart'ı, restoran kapalıyken bekleyen job) **aynen** duruyor. **Dahası bu düzeltme Desen C'yi daha da gereksiz kılar:** F4e'nin gerçek sessiz deseni poll/claim davranışında **değil**, gözlem yazımının `rowCount`'unda ortaya çıkıyor — Desen C (ardışık `204` + kuyrukta `queued`) o sinyali **hiç görmez**. Yanlış katmanı izleyen bir alarmdır. **RED.** Yeniden açılırsa doğru formülasyon hâlâ Amd6 K6'nın yazdığıdır (*"heartbeat VAR ama N dakika claim YOK"*) ve **ayrı bir iş**tir.

##### (4) Kardeş artefakt etkisi — bu düzeltmenin değiştirdiği maddeler

Amd6 Sonuçlar (+)2'nin düzeltilmesi **zaten K8 ile borçlandırılmıştı**; bu düzeltme o borcu **ortadan kaldırmaz, metnini değiştirir** — artık "yerine K5 geliyor" denemez. Güncellenecek yerler:

- [ ] **Amd7 Karar 5, Gerekçe paragrafı** → *"sarım eksik kalırsa `42501` doğrudan `catch`'e düşer"* cümlesi **SİLİNİR**; (2)'deki daraltılmış kapsam yazılır + Düzeltme 1'e ileri-referans.
- [ ] **Amd7 Karar 8, son paragraf** → *"F4e'nin dedektörü K5'in `captureError`'ıdır"* ve *"Amd4 K6 bu kararla tamamen kapanır"* ifadeleri **GEÇERSİZ**; (3b)/(3c)'ye yönlendirilir. Desen C RED'i **kalır** (3d, gerekçesi güçlendi).
- [ ] **Amd7 Sonuçlar (+)5** (*"tek sessiz yüzey dedektöre bağlandı … Amd4 K6 borcu tamamen kapandı (K8)"*) → **yeniden yazılır**: dedektör `rowCount===0` + negatif kontroller; borç (3b) uygulanınca kapanır.
- [ ] **Amd7 Test kabul kriteri #11** → **YANLIŞ KRİTER, DÜZELTİLİR.** Bugünkü hâli *"sarım söküklüyken `captureError` ÇAĞRILIR"* diyor; ampirik olarak **çağrılmıyor** (negatif kontrol 2). Yeni hâli: *(a)* sarım söküklüyken **`rowCount===0` dalı** `captureError` + `logger.error` çağırır, istek yine başarılı; *(b)* K5 dalının kanıtı **fırlatılan** bir hatayla (ör. kapatılmış pool / sahte DB hatası) verilir, eksik sarımla **değil**. Bu kriter düzeltilmezse sonraki okuyucu geçmeyecek bir testi kovalar.
- [ ] **Amd7 Kardeş artefaktlar listesi — `docs/ops/f3-rls-deploy-runbook.md` maddesi** → maddenin içindeki *"F4e'nin dedektörü K5'in Sentry alarmıdır"* cümlesi **YANLIŞ**; runbook'a *"F4e'nin dedektörü `agents` gözlem yazımlarındaki `rowCount===0` alarmıdır; watchdog bu fazı kapsamaz"* yazılır. **Ayrıca runbook'a operatör notu:** mig 064 koştuktan sonraki ilk poll penceresinde Sentry'de bu alarmın **gelmemesi**, sarımların doğruluğunun canlı teyidi sayılır (kağıt duman testinin yanında ikinci sinyal; 204 yine kanıt değil).
- [ ] **Amd6 Sonuçlar (+)2** → K8'in istediği düzeltme **yapılır**, ama yeni metin *"yerine K5 gelir"* **demez**: watchdog F4e'nin baskı tarafını kapsamaz; F4e'nin dedektörü (3b)'dir.
- [ ] **Amd4 Karar 6'nın "GÜNCEL DURUM" blok-alıntısı** → F4e satırı eklenir: *(a)* Desen C **üçüncü kez** reddedildi (Amd7 Düzeltme 1 (3d)); F4e'nin deseni `rowCount===0`'dır.
- [ ] **`apps/api/src/middleware/print-agent-auth.ts` ve `apps/api/src/routes/print-jobs.ts` yorum blokları** → bugünkü notlar *"eksik sarımın tek gerçek güvenlik ağı NEGATİF KONTROL TESTİDİR"* diyor; (3b) indiğinde bu **eksik** kalır → *"negatif kontrol (CI) **+** `rowCount===0` alarmı (çalışma-zamanı)"* olarak güncellenir. Yorumların geri kalanı (ölçülen davranış, `USING`/`WITH CHECK` ayrımı) **doğrudur, korunur**.
- [ ] **`.claude/memory/scratchpad.md`** → ölçüm tablosu (1) + kalıntı risk: silme-yarışı yanlış-pozitifi (tek seferlik, frekansla ayırt edilir) + genel kural ((3b) sonu).
- [ ] **`docs/context-anchor.md` §2** → S135 satırına: *"Amd7'nin `42501` öncülü kapı tarafından çürütüldü; K5 daraldı, F4e dedektörü `rowCount===0` oldu."*

##### (5) Ders — bu, bir ADR öncülünün kapı tarafından çürütüldüğü **İKİNCİ** vaka (ikisi de S135)

- **Birincisi:** Amd2 Karar 2'nin *"pre-context / chicken-and-egg"* gerekçesi — consumer envanteri üç tablodan ikisinde kodla çeliştiğini gösterdi (Bağlam (a)).
- **İkincisi:** bu düzeltme — K5/K8'in *"`42501` catch'e düşer"* öncülü, negatif kontrol testi tarafından çürütüldü.

**Kural (yeni, bağlayıcı):** **RLS davranışına dair hiçbir iddia (hangi komut hata fırlatır, hangi hata kodu gelir, hangi yüklem devreye girer) ADR'ye yazılmadan önce `pos_test`'te, hedef rol (`app_tenant`) altında, `current_user` teyitli olarak ÖLÇÜLÜR.** Ölçüm tablosu ADR'ye **kanıt olarak** yapıştırılır. Gerekçe: her iki vakada da hata "yanlış muhakeme" değil, **doğrulanmamış bir olgu iddiası**ydı — ve ikisi de üzerine kurulan kararın amacını yok ediyordu. [[feedback_adr_prewritten_inventory_restale]] envanterler için ne diyorsa, bu kural **davranış iddiaları** için aynısını der. İlgili dersler: [[feedback_rls_test_harness_app_tenant_role]] · [[feedback_generic_rls_policy_covers_all_commands]] · [[feedback_verify_role_switch_with_current_user]] · [[feedback_adr_decision_vs_code_structure]].

**Sistemik gözlem — kapılar çalışıyor:** üç amendment üst üste (Amd5 GRANT/policy hataları, Amd7 Bağlam (a)/(c), bu düzeltme) **ADR'nin kendi iddialarını implementasyon kapıları yakaladı**. Bu, kapıları gevşetmemek için en güçlü ampirik gerekçedir: negatif kontrol zorunluluğu (K7) bu düzeltmenin **var olma nedenidir** — o kural olmasaydı F4e-1, işe yaramayan bir dedektörle *"Amd4 K6 kapandı"* diyerek prod'a inecekti.

---

### 🔴 Düzeltme 2 (2026-10-06, Session 135) — K4(2) sarımının yan etkisi: bcrypt açık transaction'da kaldı (GİDERİLDİ, prod'da canlı)

> **Kayıt borcu notu:** bu düzeltme F4e-1'de **yapıldı ve prod'a indi** (commit `06a1e02`), ama ADR'ye **yazılmamıştı** — yalnız commit mesajında duruyordu. Eksiklik F4e-2 implementer kapısında yakalandı (`grep "Düzeltme 2"` → 0 sonuç). Burada kayda geçiriliyor; **yeni karar değildir**, uygulanmış kararın kaydıdır.

**Bulgu (S135 güvenlik denetimi, F4e-1).** K4(2) *"eşleşirse **tüm register akışı** `withTenant(deps.tenantId, …)` içinde koşar"* diyordu. Uygulandığında bu, **bcrypt döngüsünü** (cost-12 × aday sayısı) açık bir transaction'ın içinde bıraktı → pool client'ı bcrypt süresince tutuldu.

**Neden ciddi:** pool `max: 10` (`packages/db/src/connection.ts:21`) ve `POST /agent/register` **kimliği doğrulanmamış** bir endpoint'tir; `agentAuthLimiter` IP başınadır, dolayısıyla dağıtık istek havuzu tüketip **API'yi geneli için** stall edebilirdi. **Bu risk F4e-1 ÖNCESİ YOKTU** — eski kod bcrypt'i transaction dışında koşturuyordu. Yani riski sarımın kendisi üretti.

**Karar — üç faz:**
1. `withTenant` → aday `SELECT` (kısa tx, client hemen bırakılır)
2. **bcrypt döngüsü, transaction DIŞINDA**
3. `withTenant` → fingerprint lookup + `INSERT`

RLS context'i her iki fazda da korunur; tenant dışına erişim yoktur. **Atomiklik ödünü bilinçlidir ve küçüktür:** fazlar arasında bir agent revoke edilirse en kötü ihtimalle bir fazladan satır açılır, `agents_tenant_device_uq` yarışı zaten yakalar — ve bu, **F4e-1 öncesi davranışın ta kendisidir** (o da ayrı sorgulardı).

**Genelleştirilmiş kural (bağlayıcı):** bir sarım, **pahalı ve DB'ye ihtiyaç duymayan** bir işi (bcrypt/argon2, hash, dış çağrı, dosya I/O, render) transaction'ın içine almaz. Transaction **yalnız DB erişimini** kapsar. Gerekçe: pool client'ı kıt bir kaynaktır ve kimliği doğrulanmamış yollarda bu doğrudan bir **erişilebilirlik** açığıdır. Sarım yaparken sorulacak soru: *"bu transaction'ın içinde DB'ye dokunmayan ne var?"*

**F4e-2'de uygulandı ve doğrulandı:** login (`routes/auth.ts`) ve parola sıfırlama (`routes/users.ts`) aynı sınıftaydı. Her ikisinde de `withTenant` **yalnız** kullanıcı okumasını sarar; `verifyPassword`/`hashPassword` sarımdan sonra, açık transaction yokken koşar. Güvenlik denetimi bunu bağımsız doğruladı ve **enumeration savunmasının da bozulmadığını** teyit etti (`findByEmail` dallanmadan önce koşulsuz çağrılıyor → yeni roundtrip her iki dalda eşit; `DUMMY_HASH` yolu korunuyor).

---

