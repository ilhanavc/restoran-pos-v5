## ADR-019 — E2E Smoke Suite Stratejisi (Sprint 9)

- **Durum**: Accepted (2026-05-08)
- **Tarih**: 2026-05-08
- **İlgili**: ADR-001 §6.1 (postgres test container), ADR-011 (Web UI), test-strategy.md, ADR-002 (Auth)

### Bağlam

Sprint 9 Playwright E2E smoke suite'i devreye alacak. Mevcut docs şunları **kararlaştırmamış**:

1. **Smoke kapsam tanımı**: test-strategy.md sat. 86-92 "PR'da smoke / nightly full" diyor ama smoke'un neyi kapsadığı yazılı değil. Sprint 9 görev 38 beş senaryo öneriyor (login, masa CRUD, menü CRUD, kullanıcı soft-delete, KDV update) — bu liste ADR ile lock'lanmazsa scope creep riski var.
2. **DB infrastructure reuse**: ADR-001 §6.1 amendment integration test için postgres:17 service container tanımlar; E2E aynı container'ı reuse mu eder, ayrı mı çalışır belirsiz. İki ayrı container CI süresini artırır + drift riski.
3. **Seed/fixture stratejisi**: E2E senaryoları "bilinen" admin user, bilinen tenant_id, baseline menü gerektirir. Migration seed'i mi, test öncesi setup script'i mi, yoksa programmatic API call'mu kullanılacak — karar yok.
4. **Auth fixture (storageState)**: Her test login UI'dan mı geçecek (yavaş, kırılgan), yoksa global setup'ta token/storageState önceden mi yaratılacak?
5. **CI job topolojisi**: PR-time smoke (bloklayıcı) vs nightly full suite (rapor); browser matrix (sadece Chromium MVP mı, üçü mü); paralelizm.
6. **Baseline screenshot policy**: test-strategy.md `toHaveScreenshot` zikretmiş ama hangi ekranların baseline'a alınacağı, OS-spesifik diff toleransı, baseline güncelleme policy'si yok.
7. **Klasör konvansiyonu**: `apps/web/e2e/` mı `apps/web/tests/e2e/` mi; spec naming; helper paylaşımı.

### Karar

**1. Smoke suite kapsamı kilidi (5 senaryo, MVP):**
- S1: Login → dashboard render
- S2: Admin masa oluştur → düzenle → sil
- S3: Menü editörü kategori + ürün + variant CRUD
- S4: Admin kullanıcı oluştur → **hard delete** → login fail (ADR-009 amendment 2026-05-05 hard delete pattern)
- S5: İşletme ayarları **timezone** güncelle

**S2/S4/S5 amendment (2026-05-08, scope-aligned)**:
- S2 orijinal "Admin masa oluştur → düzenle → sil" → UI bireysel masa CRUD sunmuyor (v3 paritesi mimari kararı: `DiningAreasPage` bölge altında "Hedef masa sayısı + Uygula" sync mekanizması). Senaryo eşdeğer CRUD smoke'a uyarlandı: **bölge oluştur → masa sync (N adet) → bölge adı düzenle → bölge sil**. Ana niyet (CRUD smoke + admin yetki + persistence) korunur. Bireysel masa CRUD Sprint 10+'a borç (UI veya API genişlemesi).
- S4 orijinal "soft delete" → ADR-009 hard-delete amendment (2026-05-05) ile uyumlu olarak `hard delete` (Migration 018 users hard delete).
- S5 orijinal "KDV güncelle" → KDV alanı **v5.1 backlog**, Sprint 6 settings endpoint sadece `timezone` ve (Migration 026 ile DROP'tan önce) `business_day_cutoff_hour` taşıyordu. PATCH /settings'de mevcut tek alan `timezone` (apps/api/src/routes/settings.ts:124). Senaryo onun üzerinde test edilir.

**Sprint 9 / 9b ayrımı amendment (2026-05-08, ikinci amendment)**:

PR #108 CI 4. koşumunda S2-S5 senaryolarının 9/9 testi locator timeout ile fail oldu (`getByRole(/Yeni|Ekle/)`, `#tenant-name`, `expect.toBeDisabled` self-delete). Sebep: qa-engineer subagent S2-S5 spec'lerini lokal UI keşfi olmadan, sadece dosya isimlerinden çıkarsayarak yazdı; gerçek UI element id/role'leri farklı. **S1 (login UI) tüm 4 CI koşumunda PASS** — Vite preview SPA fallback + preview proxy + auth flow + storageState altyapısı doğrulandı.

Bu nedenle Sprint 9 ikiye bölündü:
- **Sprint 9 (PR #108)**: Görev 37 altyapısı + S1 senaryosu. Phase 2 exit kriteri için yeterli (5/5 senaryo gerekmez; smoke suite altyapısı + 1 yeşil senaryo + CI workflow bloklayıcı).
- **Sprint 9b (yeni PR, qa-engineer lokal UI keşfi sonrası)**: S2-S5 senaryolarını gerçek DOM'a göre yeniden yaz. Lokal `pos_e2e` DB kurulumu + Playwright UI mode + Inspector ile locator çıkarma şart. ADR-019 §1 5-senaryo lock'u Sprint 9b kapanışında tamamlanır.

S2-S5 spec dosyaları PR #108'den silindi (commit `XXXXXXX`); ham senaryo metinleri ADR-019 §1'de kayıtlı, Sprint 9b implementer brief'inde referans olarak kullanılır.

**Phase 2 exit kriterine etkisi**: Sprint 9 5/5 yeşil koşulu **Sprint 9b'ye taşındı**. Phase 2 mührü Sprint 9b kapanışında atılır. Sprint 9 (PR #108) altyapı + S1 ile geçici olarak Phase 2'nin "E2E framework hazır + 1 senaryo yeşil" alt-kriterini karşılar.

Yeni senaryo eklemesi → ADR amendment + Sprint planında satır.

**2. DB infrastructure**: `apps/api`'yi E2E için ayrı bir test instance olarak `127.0.0.1:4001`'de ayağa kaldırılır; **ADR-001 §6.1'deki aynı postgres:17 service container reuse edilir** (yeni job DB ayağa kaldırmaz). Migration `migrate up` + E2E seed script suite başında bir kez çalışır.

**3. Seed stratejisi**: `apps/web/e2e/fixtures/seed.ts` doğrudan `kysely` (veya `pg`) ile DB'ye yazar — **HTTP endpoint kullanılmaz**. Test runner zaten Node.js process; production'a test-only endpoint sızma riski sıfır (KVKK + güvenlik). Migration seed de kullanılmaz (prod migration'a test data sızmasın). Her suite başlangıcında deterministic state: ilgili tabloları truncate + seed (admin user + cashier user + 1 tenant + minimum kategori/ürün).

**3.1 Lokal vs CI DB ayrımı (Amendment 2026-05-08)**: Lokal koşumda **ayrı DB zorunlu**: `pos_e2e` (default). `pos_dev`'e truncate çalıştırmak geliştiricinin dev verisini siler — kabul edilemez risk. `seed.ts` guard: `process.env.CI !== 'true'` + DB ismi `pos_dev`/`pos_main` ise fail-fast. CI'de postgres service container ephemeral (her job'da yeniden başlar); `pos_dev` ismi reuse edilir, sorun yok. İlk lokal kurulum: `createdb pos_e2e` + `DATABASE_URL=...pos_e2e pnpm --filter @restoran-pos/db migrate` (talimat `apps/web/e2e/README.md`).

**4. Auth fixture**: Playwright `globalSetup` + `storageState.json`. Tek admin user + bir cashier user pre-login; her test storageState'i import eder. Login akışı sadece S1'de UI'dan test edilir.

**5. CI topolojisi**:
- **PR-time**: Sadece smoke suite (5 senaryo), **Chromium-only** (MVP), ~2-3 dk hedef. Bloklayıcı.
- **Nightly**: Full suite (genişledikçe), Chromium + WebKit. Rapor-only başta. Sprint 10+ devreye alınır.
- **Browser matrix**: WebKit/Firefox **Sprint 10+**'a ertelendi (5 senaryo × 3 browser CI süresini 3× uzatır; restoran web UI Chromium-tabanlı kullanılır).
- **Parallel worker**: **1** başlangıçta (smoke seri çalışır; senaryolar shared DB state — S2 masa CRUD, S4 user CRUD race condition riski). Gerçek CI ölçümü 3 dk üzerine çıkarsa, per-worker tenant isolation tasarımıyla 2'ye çıkarma değerlendirilir (Sprint 10+).

**6. Baseline screenshot**: MVP'de visual regression **devre dışı**. Sprint 9 sadece behavioral assertion (text/role/click). `toHaveScreenshot` Sprint 10+'a ertelenir (cross-OS rendering çakışması nedeniyle erken etkinleştirme flaky risk).

**7. Klasör**: `apps/web/e2e/` (Playwright config + tests + fixtures + helpers); `apps/web/playwright.config.ts` root'ta.

### Alternatifler

- (A) **Visual regression Sprint 9'da etkinleştir** → reddedildi: cross-OS pixel diff drift erken aşamada flaky test fabrikası yaratır; baseline güncelleme policy'si yok.
- (B) **Her test login UI'dan geçsin** → reddedildi: 5 senaryo × ~2 sn login = ~10 sn ölü süre, kırılganlık.
- (C) **Ayrı E2E postgres container** → reddedildi: §6.1 reuse daha az drift + daha hızlı CI.
- (D) **Migration seed** → reddedildi: prod schema_migrations'a test data sızması KVKK riski.

### Sonuçlar

- (+) Smoke kapsam kilidi: scope creep önlenir.
- (+) §6.1 reuse: CI hızı + drift azalır.
- (+) StorageState: test süresi düşer, login flake'i izole.
- (+) Visual regression ertelemesi: Sprint 9 stable çıkar.
- (+) Kysely direct seed: HTTP roundtrip yok, prod endpoint sızma riski sıfır, Sprint 9 önkoşulu yok (hemen başlanabilir).
- (+) Worker 1 başlangıç: shared DB state race condition önlenir; ölçüm sonrası ölçeklendirilir.
- (−) S1 dışındaki senaryolar UI login akışını test etmez (S1 yeterli kabulü).
- (−) Visual regression ertelemesi: UI regresyon sadece manuel smoke + component test ile kabul edilir.
- (−) Worker 1: ileride senaryo sayısı artarsa CI süresi lineer büyür; Sprint 10+ tenant isolation refactor borcu.

### Çözülmüş sorular (2026-05-08, ilhan onayı)

1. **Test-seed endpoint**: Mevcut DEĞİL ve **eklenmeyecek**. `apps/web/e2e/fixtures/seed.ts` doğrudan kysely ile DB'ye yazar.
2. **Browser matrix**: Chromium-only MVP. WebKit/Firefox Sprint 10+ değerlendirilir.
3. **Parallel worker**: 1 başlangıç. Sprint 10+ ölçüm sonrası tenant isolation tasarımıyla 2'ye çıkarma değerlendirilir.

### Cross-ref

- ADR-001 §6.1 (postgres service container)
- ADR-002 (auth — storageState için JWT yapısı)
- ADR-011 (Web UI — test'lerin assert ettiği DOM yapısı)
- test-strategy.md (genel piramit + flaky policy)

### Amendment 3 (2026-05-10) — Auth pattern: UI login per test (storageState retired)

**Bağlam**: Sprint 12 PR-3d (S6 KDS smoke) sırasında ortaya çıkan kritik bulgu — `apps/web/src/store/auth.ts` Zustand auth store **persist middleware kullanmıyor** (kasıtlı tasarım, comment "kept in memory (never persisted to localStorage)" + "Refresh token lives in httpOnly cookie"). Sonuç: PR #108'de yazılan `auth.setup.ts` storageState altyapısı **app'i hidrate etmiyor** — login API çağrısı yapıyor + localStorage `auth-storage` key yazıyor, ama hiçbir component bu key'i okumuyor. S1 zaten UI login akışı kullanıyor (empty storageState); S2-S5 plan'ı da UI login moduna geçirilir.

**Karar**: **UI login per test** (S6 pattern kanonik):
- Her test başında `await loginViaUI(page, { email, password })` helper çağrılır
- storageState altyapısı (`auth.setup.ts buildAuthStates`) Sprint 9'dan beri **dead code** — Sprint 9b kapsamında kaldırılmaz (gelecek `Zustand persist switch` v5.1 ADR ile reaktive edilebilir; geri çıkarmak ucuz)
- Rate limit (5 login / 15 dk / IP) bypass için `E2E_BYPASS_LOGIN_LIMIT='1'` env (PR #119'da eklendi); prod davranışı korunur

**Reddedilen alternatif**: Zustand `persist` middleware ekle.
- Pro: storageState path tekrar çalışır, test başına login süresi (~1 sn × 5 test = 5 sn) tasarrufu
- Contra: localStorage'a accessToken yazımı XSS riski (mevcut tasarım kasıtlı in-memory); bootstrap-on-mount eklemek (sayfa reload'unda silent refresh) ek scope; **Sprint 9b kapsamı dışı** (auth security review ADR gerek). v5.1 backlog: `feedback_zustand_persist_v51_decision`.

**Reddedilen alternatif**: `page.evaluate(() => useAuthStore.setState(...))` ile state inject.
- useAuthStore window'a expose edilmiyor; expose etmek production'a test-only kod sızdırma anti-pattern.

**Implementation kontratı (Sprint 9b)**:
- `apps/web/e2e/helpers/auth-login.ts` `loginViaUI(page, {email, password})` helper export
- Test'ler `test.use({ storageState: { cookies: [], origins: [] } })` ile başlar (S1 + S6 pattern)
- Login sonrası `await page.waitForURL(/\/dashboard$/)` doğrula
- KDS hedefli test'lerde: SPA içi nav için `history.pushState + popstate` (Sprint 12 öğretisi, `feedback_playwright_spa_navigation`)

**Phase 2 exit kriterine etki**: Sprint 9b kapanışında 5/5 senaryo yeşil → Phase 2 mühürlü.

### S2-S5 spec amendment (2026-05-10, gerçek DOM keşfi sonucu)

PR #108 S2-S5 spec'leri locator timeout fail oldu (qa-engineer body okumadan inferred locator). Sprint 9b'de **gerçek TSX kaynak inceleme + tr.json metin eşleştirmesi** ile yeniden yazılır. Locator stratejisi (her senaryo için):

1. **Stable id** (öncelik): NewAreaDialog `#newArea-name`, SettingsPage `#timezone`
2. **Türkçe text via getByRole**: `getByRole('button', { name: 'Yeni bölge' })` — tr.json `admin.diningAreas.newAreaButton` → "Yeni bölge"
3. **getByText fallback**: span/div text content match
4. **CSS class avoid**: refactor brittle

Test başına locator inventory inline yorum (revisit etmesi kolay).

### Amendment 4 (2026-05-10) — S3 scope dar smoke (kategori CRUD)

**Bağlam**: ADR-019 §1 S3 "Menü editörü kategori + ürün + variant CRUD" geniş kapsam — full CRUD smoke 30+ adım (ProductEditorPage route + variants tab + reorder modal). Single test'te brittle.

**Karar**: Sprint 9b S3 smoke kapsamı **kategori CRUD only** (oluştur → düzenle → sil). Ürün CRUD + variant CRUD smoke **Sprint 10+ E2E backlog**'a (`docs/v5.1-backlog.md` veya yeni amendment ile). Kategori CRUD pattern doğru kurulduktan sonra ürün ekleme aynı pattern'i (CategoryDrawer/ProductEditorPage benzer) reuse edebilir.

**Reasoning**: ADR-019 §1 lock'unun amacı "scope creep önle" — daraltma scope creep'in tam tersi. Smoke essence kategori CRUD'da yakalanır (drawer + DropdownMenu Radix + DeleteDialog Radix). Ürün+variant Sprint 10+ tam E2E suite'te ele alınır.

**Locator notu (S3 spesifik)**: `seed.ts` 2 kategori yaratıyor (Yemek + İçecek); S3 testinde **3. kategori** oluşturulur. Card-bound 3-dot menü click MUTLAKA scope-aware (`clickButtonInScopeByAriaLabel`) — global click yanlış kart'ın 3-dot'una basar (S2 öğretisi tekrar). DropdownMenu menü item'ları Portal'da render — global text click OK (aynı anda tek dropdown açık).

**Phase 2 exit kriterine etki**: Sprint 9b 5/5 yeşil koşulu S3 daraltılmış kapsam ile karşılanır. Ürün/variant smoke ertelemesi v5.1 backlog'da değil **Sprint 10+ E2E backlog**'da (MVP'de manuel smoke + integration test seviyesinde kapsanıyor zaten).


