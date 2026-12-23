## ADR-001: Monorepo Yapısı, Paket İsimlendirme ve CI/Deploy Pipeline Standartları

- **Durum**: Accepted
- **Tarih**: 2026-04-25

### Bağlam

v5 dört deploy edilebilir uygulama (`api`, `web`, `mobile`, `print-agent`) ve en az üç paylaşılan paket (`shared-types`, `shared-domain`, `shared-ui`) içeriyor. Tek dil ekosistemi (TypeScript) ve zod-temelli kontrat paylaşımı seçildiği için backend ↔ frontend ↔ mobil arasında **tip eşitliği gün 1'den garanti** olmalı. Aynı zamanda ADR-003 §15 kararları (kysely + kysely-codegen + node-pg-migrate, iki rol — `app_user` / `migrator` — disposable PG instance üzerinde codegen diff) bir paket konumu ve CI altyapısı ister. ADR-003 §15.3.B / §15.6.C / §15 log-masking forward-ref'leri bu ADR'de resolve edilir.

Multi-repo (her app ayrı repo) seçeneği elenir çünkü zod schema senkronizasyonu sürekli versiyon çakışması üretir, atomik PR (örn. order schema + UI + migration tek PR) imkânsızlaşır ve tek geliştiriciyle (İlhan) operasyonel yük katlanır.

### Karar

pnpm workspaces + Turborepo + GitHub Actions tabanlı bir monorepo. Migration toolchain ayrı `packages/db` paketinde yaşar. Tüm dahili paketler `@restoran-pos/*` namespace'i altındadır. Node.js 22 hem `.nvmrc` hem `engines` ile pinlenir, CI `node:22-bookworm-slim` resmi imajını kullanır. CI ve deploy güvenlik kontratları aşağıda §6–§7'de tanımlandığı şekilde reusable workflow olarak şablonlaşır.

---

### §1 — Monorepo Tool

**Karar:** **pnpm workspaces + Turborepo**.

**Gerekçe:**
- pnpm content-addressable store: `node_modules` disk kullanımı npm/yarn'a göre ~%60 az; CI cache ısınması hızlı.
- pnpm `workspace:*` protokolü: dahili paketler arası versiyon kayması imkânsız (npm workspaces'te `file:` tuhaflıkları var).
- pnpm strict peer-dependency davranışı: phantom dependency (transitives'i yanlışlıkla import etme) derleme hatası verir — TypeScript strict ile uyumlu.
- Turborepo: incremental task graph + remote cache + task pipeline (`build` → `test` → `lint`) deklaratif tanımlanır. Vercel'in ücretsiz remote cache hizmeti opsiyonel.
- Native React Native + Expo desteği pnpm'de `node-linker=hoisted` flag'i ile çözülür (Metro bundler hoisting bekler) — bu tek pnpm "tuzak" noktasıdır, `.npmrc`'de pinlenir.

### §2 — Package Yapısı

```
restoran-pos-v5/
├── apps/
│   ├── api/              Express 5 + kysely query layer
│   ├── web/              React 18 + Vite
│   ├── mobile/           Expo SDK 53+ Dev Client
│   └── print-agent/      Windows servisi (Node.js, ESC/POS)
├── packages/
│   ├── db/               Migration toolchain + kysely instance + generated types
│   ├── shared-types/     zod schemas (request/response, domain entities)
│   ├── shared-domain/    Pure functions (sipariş hesabı, KDV, store_date TS util)
│   └── shared-ui/        Cross-platform component primitives (bkz. §2.3)
├── docs/
├── .github/workflows/
└── turbo.json
```

#### §2.1 — Migration toolchain konumu (açık soru çözümü)

**Karar:** **Seçenek B — `packages/db` ayrı paket.**

İçerik:
- `packages/db/migrations/` — `node-pg-migrate` SQL migration dosyaları (`000_init.sql` zaten burada)
- `packages/db/src/kysely.ts` — kysely instance factory (her app `createDb(connectionString)` ile alır)
- `packages/db/src/generated.ts` — `kysely-codegen` çıktısı (commit edilir, CI diff gate'i ADR-003 §15.4)
- `packages/db/src/types.ts` — `Insertable<T>`, `Selectable<T>`, `Updateable<T>` re-export
- `packages/db/scripts/` — `migrate.ts`, `codegen.ts`, `verify-roles.ts` (deploy CLI)

**Reddedilen seçenekler:**
- **A (`apps/api/` içine göm):** print-agent ileride okuma için kysely tip kullanmak isteyebilir; `web` ise zod tipini `shared-types`'tan alıp DB tipini görmek **istemez** (sızıntı). Ama `migrate` CLI ve `kysely` instance factory'si en az iki app tarafından kullanılır → ayrı paket gerekli.
- **C (`shared-types` içine göm):** zod schema'lar (kontrat) ile DB tipi (implementasyon) **farklı abstraction katmanı**. shared-types'ı web/mobile import eder; web'in kysely Generated tipini import etmesi yanlış. Ayrı kalmalı.

**Güvenlik notu:** `generated.ts` şema topolojisini açar. Repo private. CI artifact upload'larında `packages/db/src/generated.ts` log/comment'a basılmaz.

#### §2.2 — `packages/db` import izinleri

| Paket | `packages/db` import edebilir mi? |
|---|---|
| `apps/api` | Evet (kysely + migrations runner) |
| `apps/print-agent` | Evet (sadece read-only kysely instance, ileride job tablosu için) |
| `apps/web` | **Hayır** (DB tipi UI'ya sızmaz, sadece `shared-types` zod) |
| `apps/mobile` | **Hayır** (aynı) |
| `packages/shared-domain` | **Hayır** (pure, DB-agnostic kalır) |
| `packages/shared-ui` | **Hayır** |

Bu kural ESLint `no-restricted-imports` ile lint-time enforce edilir.

#### §2.3 — `shared-ui` cross-platform stratejisi

React (web) ve React Native (mobile) component imzaları farklı (`<div>` vs `<View>`). `shared-ui` saf component dump'ı **olmaz**. Onun yerine:

- `packages/shared-ui/src/primitives/` — platform-agnostic logic (hooks, formatter'lar, validation, design tokens)
- `packages/shared-ui/src/web/` — `.web.tsx` uzantılı React component'ler
- `packages/shared-ui/src/native/` — `.native.tsx` uzantılı RN component'ler
- `package.json` `exports` field: koşullu export (`"react-native"` ve `"default"` koşulu)

Metro bundler ve Vite'ın platform-extension resolution'ı doğal destekler. v5.0 MVP'de `shared-ui` **sadece primitives** içerir (formatters, hooks). Web/native somut component'leri v5.1'e ertelenir — bu kararla scope creep önlenir.

### §3 — Package İsimlendirme

**Karar:** **`@restoran-pos/<paket-adı>`** namespace.

| Paket | İsim |
|---|---|
| API | `@restoran-pos/api` |
| Web | `@restoran-pos/web` |
| Mobile | `@restoran-pos/mobile` |
| Print Agent | `@restoran-pos/print-agent` |
| DB | `@restoran-pos/db` |
| Shared Types | `@restoran-pos/shared-types` |
| Shared Domain | `@restoran-pos/shared-domain` |
| Shared UI | `@restoran-pos/shared-ui` |

**Gerekçe:**
- npm scope ileride özel registry'ye taşırken (örn. ileride `@restoran-pos` GitHub Packages scope'u) yeniden isimlendirme **maliyeti yok**.
- Çakışmasız: public npm'de `restoran-pos` adlı bir org/scope yok (kontrol edilecek; alınmamışsa register edilir — sadece squat koruması, paket publish edilmeyecek).
- Scope-less isimler (örn. `pos-api`) public registry'de çakışır ve istemeden public'e push edilirse karışıklık doğar; scope'lu paketler npm'de **default olarak private** ayarlanabilir (`publishConfig.access: "restricted"`).

### §4 — Node.js Versiyon Pinleme

**Karar:**
- **Repo kökünde `.nvmrc`:** `22.11.0` (Node 22 LTS, "Jod" — exact patch).
- **Her `package.json` `engines.node`:** `">=22.11.0 <23.0.0"` (minor güncellemelere izin, major'a kapalı).
- **`engines.pnpm`:** `">=9.0.0 <10.0.0"`.
- **CI imajı:** `node:22-bookworm-slim` (alpine değil — `bcrypt`, `node-thermal-printer` gibi native modüller glibc bekler; alpine musl ileride print-agent build'inde patlar).
- **Migration runner CI step'i** (ADR-003 §5.1.1.b bağı): aynı `node:22-bookworm-slim` imajını kullanır. Ayrı runtime yok; reusable workflow `migration-check.yml` ana CI ile aynı `setup-node@v4` `node-version-file: .nvmrc` çağrısını paylaşır.
- pnpm `engine-strict=true` (`.npmrc`'de): yanlış Node versiyonunda `pnpm install` reddedilir.

### §5 — TypeScript Yapılandırma

**Karar:** Repo kökünde **`tsconfig.base.json`**:

```jsonc
{
  "compilerOptions": {
    "target": "ES2023",
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "exactOptionalPropertyTypes": true,
    "noImplicitOverride": true,
    "isolatedModules": true,
    "skipLibCheck": true,
    "esModuleInterop": true,
    "verbatimModuleSyntax": true
  }
}
```

- Her `apps/*` ve `packages/*` kendi `tsconfig.json`'unda `"extends": "../../tsconfig.base.json"`.
- **Path alias YOK.** Workspace protokolü (`@restoran-pos/shared-types`) zaten kanonik yol; path alias çift ad sistemi yaratır, IDE / Vite / Metro / tsc / vitest arasında senkron sorunu çıkarır.
- `apps/mobile` Expo defaults'unu extend eder (JSX runtime farklı): `"extends": ["../../tsconfig.base.json", "expo/tsconfig.base"]`.
- `apps/api` ek kısıt: `"types": ["node"]` (DOM tipi yok — yanlışlıkla `window` import'u derlemez).

### §6 — CI Pipeline (GitHub Actions + Turborepo)

**`turbo.json` task graph:**
```
typecheck ──┐
lint ───────┼──► test ──► build
            │
codegen-diff (sadece packages/db değişince)
```

**Workflows:**
- `.github/workflows/ci.yml` — PR ve `main` push'ta tetiklenir
  - `pnpm install --frozen-lockfile`
  - `turbo run typecheck lint test build --cache-dir=.turbo`
  - Turborepo remote cache: GitHub Actions cache backend (free, `actions/cache@v4`)
- `.github/workflows/migration-check.yml` — `packages/db/**` değişince tetiklenir (ADR-003 §15.4.B forward-ref resolve)
  - `services.postgres: image: postgres:17` (disposable instance, GitHub Actions service container)
  - Step'ler: migration apply → kysely-codegen run → `git diff --exit-code packages/db/src/generated.ts`
  - Diff varsa CI fail; geliştirici lokalde `pnpm --filter @restoran-pos/db codegen` çalıştırıp commit eder.

**Concurrency:** `group: ${{ github.ref }}` — aynı branch'e art arda push'larda eski run iptal.

#### §6.1 — Integration Test Infrastructure (Amendment 2026-04-27, Görev 15.5)

**Bağlam:** Phase 2 Sprint 3a Görev 15 sırasında keşfedildi: `apps/api/src/__tests__/*.test.ts` integration test'leri `describe.skipIf(DB_URL === undefined || DB_URL.length === 0)` guard'ı ile CI'de **skip** oldu — `DATABASE_URL` `.github/workflows/ci.yml` job env'inde set edilmiyordu. Sonuç: PR #18, #19, #24, #26 hepsi "CI yeşil" göründü ama integration test'ler hiç çalışmadı (skip durumu). Lokal'de fail eden fixture drift'leri (örn. `tenant_settings` missing) CI'de yakalanmadı. Amendment, sahte yeşil drift'i kapatır ve test infrastructure'ı belge altına alır.

**Karar:**

1. **Postgres service container.** `.github/workflows/ci.yml` `ci` job'ına `services.postgres: image: postgres:17` eklenir (lokal Docker image ile aynı major versiyon, reproducibility). Health check (`pg_isready`) ile job step'leri başlamadan önce ready beklenir. Port `5432` runner'a expose edilir.

2. **`DATABASE_URL` job env.** Job env'inde `DATABASE_URL: postgresql://postgres:postgres@localhost:5432/pos_dev`. Service container hostname `localhost` (action runner perspektifi, GitHub Actions service container paterni). Credential'lar **hardcode** — secret değil. **Gerekçe:** her job fresh ephemeral container, production veri yok, throwaway test DB. CI integration test DB credentials production secret zincirine bağlı değil; service container PR job'ı sonunda imha edilir, persistent state yok. Production credential'ları (`MIGRATOR_DATABASE_URL` / `APP_DATABASE_URL` §7.2/§7.3) ayrı zincir — bu pattern'le karışmaz.

3. **TZ + locale pin (zorunlu).** Job env: `TZ: UTC`. Container env: `LANG: C.UTF-8`. **Gerekçe:** ADR-003 ve Sprint 1+ test'lerinde `order_no_counters.store_date` trigger ve günlük resetlemeler timezone-hassas. Geliştirici lokali `Europe/Istanbul`, CI runner `UTC` — pin'lenmezse subtle drift fail tetikleyebilir. Production tenant timezone'u uygulama-katmanı kararıdır (ADR-003 ilgili maddesi); CI infrastructure katmanı UTC'de sabitlenir.

4. **Step sırası ve workflow değişiklik diff'i.** Mevcut `.github/workflows/ci.yml` job step zinciri korunur, aralarına migration step'i eklenir. Job-level değişiklikler: `jobs.ci.services.postgres` (yeni) + `jobs.ci.env` (yeni). Step ekleme yeri: mevcut "Audit log INSERT guard" step'inden SONRA, "pnpm turbo run" step'inden ÖNCE — audit guard pure regex (DB'siz), turbo `test` task DB gerektirir, migration ortada.

   ```yaml
   jobs:
     ci:
       runs-on: ubuntu-latest
       env:
         DATABASE_URL: postgresql://postgres:postgres@localhost:5432/pos_dev
         TZ: UTC
       services:
         postgres:
           image: postgres:17
           env:
             POSTGRES_USER: postgres
             POSTGRES_PASSWORD: postgres
             POSTGRES_DB: pos_dev
             LANG: C.UTF-8
           ports: ['5432:5432']
           options: >-
             --health-cmd "pg_isready -U postgres -d pos_dev"
             --health-interval 10s
             --health-timeout 5s
             --health-retries 5
       steps:
         # ... mevcut step'ler korunur (Mask secrets, checkout, setup-node, pnpm,
         #     install, Turborepo cache, Audit log INSERT guard) ...

         # YENİ STEP — migrate (Audit guard'dan sonra, turbo run'dan önce):
         - name: Run DB migrations
           run: pnpm --filter @restoran-pos/db migrate

         - run: pnpm turbo run typecheck lint test build
   ```

   **§6.1.4.1 — Turbo env passing (post-implementation amendment).** Turborepo task sandbox env'i parent shell env'inden izole eder (cache reproducibility için): job env'inde set edilen `DATABASE_URL` ve `TZ` turbo task'larına **otomatik geçmez**. `turbo.json` içinde explicit declare edilmesi gerekir; aksi halde integration test'ler `skipIf` guard'ı nedeniyle pass-but-skipped duruma düşer (sahte yeşil; CI yeşil görünür ama gerçek execution yok — bu amendment'ın kapatmaya çalıştığı drift'in **kendi tuzağı**). **Tercih:** `tasks.test.env: ["DATABASE_URL", "TZ"]` (task-level, cerrahî). **Reddedilen alternatif `globalEnv`:** DATABASE_URL veya TZ değişimi build/typecheck/lint cache invalidate eder (alakasız task'lar etkilenir), turbo cache philosophy ihlali. **Migrate task** turbo dışında (workflow'da direkt `pnpm --filter @restoran-pos/db migrate` step'i), turbo env'inden etkilenmiyor.

5. **`skipIf` davranışı belge altına alınır (kod değişmez).** Mevcut `describe.skipIf(DB_URL === undefined || DB_URL.length === 0)` guard'ı **korunur** — koddan kaldırılmaz. Davranış: CI'de `DATABASE_URL` set edildiği için integration test'ler **çalışır** (zorunlu execution); lokal dev'de geliştirici DB ayağa kaldırmadan unit test koşturmak isterse skip doğal olarak devreye girer (kabul edilen DX). "Neden hâlâ skipIf var?" sorusunun cevabı bu amendment'tır.

6. **Fail policy + scope-patlama önleme stratejisi.** CI'de fail eden integration test PR block'lar (mevcut Turborepo `test` task davranışı). Amendment merge'i ile Sprint 0/1/2'de birikmiş fixture drift'leri ilk kez gerçekten çalışacak — yeni amendment scope dışı bilinen drift'ler için strateji: ilgili test bloğu **`it.skip()` ile geçici işaretlenir** + `docs/context-anchor.md` §2 borç maddesi açılır + Görev 15.5 bağımsız merge edilir. **Sınır:** `it.skip` ile geçici işaretlenen test sayısı **≤3 ile sınırlıdır**. Daha fazlası: Görev 15.5 scope'u patladı demektir, ayrı görev (Görev 15.6 — fixture drift cleanup) açılır + Görev 16 öncesi yeni blocker. Bu sınır "it.skip + borç" stratejisinin kötüye kullanımını engeller; amendment "her şeyi düzeltsin" tuzağına düşmez, ama "her şeyi atlat" yoluna da kaçmaz.

7. **Out of scope (v5.1+).** Test paralelleştirme, per-worker DB isolation (her worker kendi schema'sı), coverage reporting (codecov/coveralls), test execution time optimization, multiple PostgreSQL major version matrix (16/17/18). Bunlar `docs/engineering/nfr.md` v5.1 backlog'una düşer.

**Etkilenen dosyalar:** `.github/workflows/ci.yml` (yukarıdaki YAML diff), `apps/api/src/__tests__/*.test.ts` (kod değişmez, davranış belgelenir).

**Referans:** ADR-001 §6 ana metin (workflow envanteri), `.github/workflows/migration-check.yml` (postgres service container paterni — bu workflow zaten aynı pattern'i kullanıyor, integration test job'ı aynı pattern'i benimser).

### §7 — Deploy Pipeline ve Güvenlik Kontratları

#### §7.1 — `migrator` DELETE revoke (ADR-003 §15.3.B resolve)

**Karar:** REVOKE **`000_init.sql`'in son SQL bloğunda** yapılır, ayrı DDL değil.

```sql
-- 000_init.sql sonu:
REVOKE DELETE ON public.pgmigrations FROM migrator;
```

**Gerekçe:** Ayrı bir "ops DDL" dosyası iki kaynak gerçeği üretir; staging/prod arasında uygulanma sırası kayar. Aynı migration içinde olması: tablo yaratıldığı anda yetki kapanır, atomik. `pgmigrations` tablosunu `node-pg-migrate` kendi yaratır → REVOKE `000` _en son_ blokta, `pgmigrations` yaratıldıktan sonra çalışır (migration runner ilk çalıştığında tabloyu yaratır, sonra `000`'ı uygular). Bu sıralama node-pg-migrate'in default davranışıdır.

**Deploy checklist maddesi** ~~(`docs/engineering/deploy-checklist.md`'ye eklenecek)~~ *(ADR-031 K3 ile kapandı: deploy-checklist.md hiç yazılmadı; madde `docs/ops/deploy.md` §6'ya taşındı ve prod'da doğrulandı — Session 81)*:
- [x] `psql -c "SELECT has_table_privilege('migrator', 'pgmigrations', 'DELETE');"` → `f` döner.

#### §7.2 — `migrator` Credential Rotation (ADR-003 §15.6.C resolve)

**Karar:** **Haftalık zamanlı rotasyon + breach durumunda on-demand**, overlap penceresi 1 deploy.

Mekanizma:
1. **Pazar 03:00 UTC** zamanlı GitHub Actions workflow (`rotate-migrator.yml`):
   - PG'de `migrator_new` rolü, yeni şifreyle yaratılır (aynı yetkiler — bir SQL fonksiyonu `clone_role_grants(src, dst)` kullanır, repo'da version'lı).
   - Yeni `MIGRATOR_DATABASE_URL` GitHub Secret'a yazılır (`gh secret set` API).
   - Eski credential 24 saat **revoke edilmez** (overlap penceresi).
2. **24 saat sonra** (Pazartesi 03:00 UTC) ikinci workflow eski rolü `DROP ROLE migrator_old` yapar, yeniyi `ALTER ROLE migrator_new RENAME TO migrator`.
3. **On-demand breach modu:** `gh workflow run rotate-migrator.yml -f breach=true` → overlap atlanır, eski rol _hemen_ DROP, çalışan deploy varsa fail eder ve manuel re-run gerekir (kabul edilebilir trade-off — breach senaryosu seyrek).

**Deploy pipeline'a etkisi:** Deploy job `MIGRATOR_DATABASE_URL` secret'ını okur. Rotasyon penceresinde (pazar 03:00 — pazartesi 03:00) iki credential da geçerli olduğundan, deploy başarısız olmaz. `app_user` credential'ı bu rotasyondan **bağımsız**, ayrı rotasyon takvimi ileride ADR ile tanımlanır.

> **ADR-031 K3 pilot sapması (Session 81, 2026-07-04):** `rotate-migrator.yml` hiç implemente edilmedi ve bu tasarım GitHub Actions→prod PG bağlantısı varsayar — pilot topolojisinde (tek box, PG yalnız localhost, manuel SSH deploy) uygulanamaz. Pilotta rotasyon **sunucu-taraflı manuel runbook adımına** indirildi (`docs/ops/deploy.md` §7: `ALTER ROLE migrator PASSWORD` + `/root/pos-secrets.env` güncelle). Bu bölümün otomasyon tasarımı CI/CD ile birlikte (v5.1) geçerliliğini korur.

#### §7.3 — CI Log Masking (ADR-003 §15 log-masking resolve)

**Karar:** **CI template'in zorunlu parçası**, kural değil — manuel uygulamaya bırakılmaz.

`.github/workflows/_setup-secrets.yml` (reusable workflow) ilk step olarak çağrılır:
```yaml
- name: Mask sensitive secrets
  run: |
    echo "::add-mask::${{ secrets.MIGRATOR_DATABASE_URL }}"
    echo "::add-mask::${{ secrets.APP_DATABASE_URL }}"
    echo "::add-mask::${{ secrets.JWT_SECRET }}"
```

Migration runner ve deploy workflow'ları bu reusable'ı `uses:` ile çağırır → unutma riski yok. PR review sırasında bir workflow `_setup-secrets`'i çağırmıyorsa CODEOWNERS otomatik review request atar (`security-reviewer`).

---

### Alternatifler

- **A — Nx monorepo:** Daha güçlü generator/dependency-graph görselleştirme, ama config ağırlığı v5 ölçeği için fazla. Nx plugin ekosistemi kendi tooling kararlarını dayatır (örn. Jest'i Vitest'e tercih). Reddedildi.
- **B — Lerna + npm workspaces:** Lerna 2022'den beri aktif geliştirilmiyor (Nrwl bakım modu). Reddedildi.
- **C — Yarn Berry PnP:** PnP modu Expo / Metro bundler ile uyumsuz; Expo dokümantasyonu açıkça `node_modules` resolution bekler. Reddedildi.
- **D — Turborepo + npm workspaces:** Turborepo aynı kalır ama npm workspaces phantom dependency'leri yakalamaz, peer-dep enforcement zayıf. Reddedildi.
- **E — Migration toolchain `apps/api` içinde (Seçenek A):** §2.1'de gerekçeli reddedildi.
- **F — Migration toolchain `shared-types` içinde (Seçenek C):** Abstraction karışımı; §2.1'de reddedildi.
- **G — Path alias (`@/*`):** §5'te gerekçeli reddedildi (workspace protokolü kanonik).
- **H — `node:22-alpine`:** Native modül (bcrypt, ESC/POS) musl uyumsuzluğu. Reddedildi.
- **I — Credential rotation "her deploy sonrası":** Operasyonel yük + zero-downtime overlap karmaşıklığı. Reddedildi.
- **J — REVOKE DELETE ayrı DDL dosyasında:** İki kaynak gerçeği. §7.1'de reddedildi.

### Sonuçlar

- (+) zod schema değişikliği API + Web + Mobile'i tek PR'da atomik günceller; tip kayması imkânsız.
- (+) `packages/db` ayrı paket: print-agent ileride okuma katmanı eklerse hazır; web/mobile DB tipini göremez (lint enforced).
- (+) `migrator` rolü `pgmigrations`'tan satır silemez (down runner zaten yok + DELETE revoke + haftalık rotasyon) → ADR-003 §15.3.B/§15.6.C tamamen kapanır.
- (+) CI log masking reusable workflow'da → unutma riski yapısal olarak kaldırıldı.
- (+) Tek dil + tek toolchain: 6 ay sonra tek geliştiricinin onboard maliyeti minimum.
- (−) pnpm `node-linker=hoisted` Expo için zorunlu → pnpm'in strict isolation avantajı `apps/mobile` için kısmen kayboluyor (kabul edilebilir; sadece mobile workspace'i etkiler).
- (−) `shared-ui` v5.0 MVP'de sadece primitives içerir → web ve mobile arasında bazı ufak component duplication (örn. button) v5.1'e kadar kalır. Scope creep'i önlemek için bilinçli kabul.
- (−) Haftalık `migrator` rotasyon workflow'u ek bakım yükü (yılda ~52 otomatik run + 1-2 breach drill).
- (−) Turborepo remote cache GitHub Actions backend'inde 10GB limit var; v5 ölçeğinde sorun olmaz, ama v5.1 sonrası izlenecek.

### Referanslar

- ADR-003: DB Şema İlkeleri ve Migration Stratejisi (§5.1.1.b, §15.3.B, §15.4.B, §15.6.C, §15 log-masking forward-ref'leri bu ADR'de resolve)
- `docs/project-charter.md`: stack lock
- `CLAUDE.md`: repo yapısı specification
- Hatırlatma: `.claude/memory/MEMORY.md` "Yazıcı sıfırdan yazılır (ADR-004)" — print-agent'ın `packages/db` import izni §2.2'de ileriye dönük olarak açıldı (job queue okuma için)

### Amendment History

> ADR amendment paterni: bu altbölüme tek satır eklenir, inline (Amendment ...) notları kullanılmaz. Sonraki ADR amendment'leri kendi ADR'lerinde aynı altbölüm ile takip edilir.

| Tarih | Amendment | Değişen bölümler | Gerekçe |
|---|---|---|---|
| 2026-04-27 | §6.1 Integration Test Infrastructure | §6 alt-bölüm §6.1 (yeni) | Phase 2 Sprint 3a Görev 15.5: CI integration test sahte yeşil drift'i kapatır. postgres:17 service container + DATABASE_URL env + TZ=UTC pin + migrate step. skipIf koddan kaldırılmaz, davranışı belgelenir. Sprint 0/1/2'de birikmiş fixture drift'leri için scope-patlama önleme stratejisi (it.skip + borç, ≤3 sınır). |

<!-- ADR-001 ✓ (Session 20, 2026-04-25) — Accepted; architect sub-agent; ADR-003 §15.3.B + §15.6.C + log-masking forward-ref'leri resolve edildi -->

---

## Amendment — CI'da sır maskeleme adımı kaldırıldı, eylemler sabit sürüme bağlandı (2026-12-23)

**Durum:** Accepted · **Kaynak:** bağımsız denetim N-184, N-185

- Yukarıdaki `_setup-secrets.yml` ve `ci.yml` içindeki "Mask sensitive secrets" adımı **kaldırıldı**. Hiçbir CI işi üretim sırrı kullanmıyor; adım, değerleri yalnız maskelemek için işe taşıyordu. Migration ve yayın sunucuda koşar (ADR-047). Bir CI işi sır isterse yalnız o adıma `env:` ile verilir.
- Bütün `uses:` satırları tam commit kimliğine bağlıdır; satır sonundaki `# vX.Y.Z` okunabilirlik içindir. Güvenlik güncellemesi Dependabot PR'ı olarak gelir.

---
