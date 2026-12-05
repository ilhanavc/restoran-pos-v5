## ADR-058: Node 22 → Node 24 geçişi — **kademeli** (geliştirme + CI → sunucu bir bakım gecesinde → yazıcı ajanı kendi sürümüyle, önce tek dükkân PC'si → aralık yeniden daraltılır), geçiş süresince `engines` **iki LTS'yi birden** kabul eder, her kademenin **kendi geri dönüşü** hazır olmadan o kademe başlamaz; **bir geliştirme eklentisinin ihtiyacı canlı takvimi belirlemez**

- **Durum**: Accepted (2026-12-04 — ürün sahibi S1-S4'ü önerilen şıklarla aynen kabul etti: "Hepsini kabul")
- **Tarih**: 2026-12-04
- **İlişki**: `CLAUDE.md` teknoloji tablosu ("Node.js 22" kilidi — bu ADR onu değiştirir) · **ADR-004** (print-agent, `@yao-pkg/pkg`, MSI) · **ADR-047** (`pos-release`; K5) · **ADR-050** K2 (03:00–06:00 bakım penceresi) · **ADR-046** K3-S11 (satış öncesi sağlamlık) · ADR-016 (caller-bridge, .NET — etkilenmez)
- **Bu ADR ne DEĞİL:** konteyner/Docker'a geçiş · PostgreSQL, PM2, pnpm sürüm değişikliği (pnpm `9.15.9` aynen kalır) · bağımlılıkların toplu yükseltmesi (yalnız Node 24'te kırılan bir şey çıkarsa o paket, kendi PR'ında) · print-agent'ı SEA'ya taşımak (ADR-004 M6 sorusu ayrı) · geliştirme eklentisinin (`context-mode`) yapılandırılması — o ürün sahibinin yerel ayarıdır.

### Bağlam

**Neden şimdi.** Tetikleyici: geliştirme makinesindeki `context-mode` eklentisi 1.0.89 → 2.2.7 güncellendi; 2.x `Node ≥ 24.15.0` ister, makine 22.17.0'da olduğu için kancaları `NODE_TOO_OLD` ile düşüyor. Bu **tek başına** üretimi değiştirme gerekçesi değildir (öncelik sırası: güvenlik > veri bütünlüğü > kullanıcı deneyimi … > geliştirme hızı). Asıl gerekçe: *Doğrulanmamış → nodejs.org release schedule:* Node 22'nin bakım (güvenlik yaması) dönemi **Nisan 2027 sonunda** biter; Node 24 Active LTS'tedir. Doğruysa bugünden ~5 ay kalır — geçişi son haftalara sıkıştırmamak, canlı restoranı korumanın kendisidir.

**Ölçülen durum (2026-12-04, salt-okunur):**

| # | Bulgu | Kaynak |
|---|---|---|
| (a) | Kodda tespit: `.nvmrc` = `22.13.0`; `.npmrc` `engine-strict=true` → Node 24 ile `pnpm install` **reddedilir**; geliştirme makinesi tek başına geçemez | `.npmrc:1` |
| (b) | Kodda tespit: `engines.node = ">=22.11.0 <23.0.0"` **yedi** paket dosyasında (ana bağlamın saydığı iki değil): kök, `apps/api`, `apps/web`, `apps/print-agent`, `packages/db`, `packages/shared-domain`, `packages/shared-types`; `apps/mobile`'da yok | `package.json:7` · `apps/api/package.json:7` · `apps/web/package.json:7` · `apps/print-agent/package.json:6` · `packages/db/package.json:6` · `packages/shared-domain/package.json:8` · `packages/shared-types/package.json:16` |
| (c) | Kodda tespit: beş workflow `.nvmrc` okur; zorunlu kontrol adı **`ci`** tek job'dır (matris değil) → matris eklemek kontrol adını `ci (22)`/`ci (24)` yapar ve dal korumasını **kilitler** | `ci.yml:13,41-43` · `e2e.yml:64` · `migration-check.yml:34` · `pos-release.yml:25` · `print-agent-msi.yml:27` |
| (d) | Kodda tespit: **ABI'ye duyarlı yerel modül yok.** Şifre karması saf JS `bcryptjs` 2.4.3 (yerel `bcrypt` değil); derlenmiş eklentiler yalnız **N-API** olanlar: `usb` 2.17.0 (`prebuildify --napi`, `prebuilds/win32-x64/node.napi.node`) ve `@napi-rs/canvas` 1.0.2 (api, raster fiş; `engines >= 10`). N-API sürümler arası ikili uyumludur → yeniden derleme gerekmez. `pg-native` yok; `esbuild`/`turbo`/`rollup`/`lightningcss` platform ikilileri Node ABI'sine bağlı değil | `apps/api/package.json:18,23` · `node_modules/.pnpm/usb@2.17.0/.../package.json:8,49` · `@napi-rs+canvas@1.0.2/.../package.json:52-53` |
| (e) | Kodda tespit: araçların `engines` beyanı 24'ü dışlamıyor: `tsx` 4.21.0 `>=18.0.0`, `vitest` 3.2.4 `^18 \|\| ^20 \|\| >=22`, `node-pg-migrate` 7.9.1 `>=18.19.0`, `@yao-pkg/pkg` 6.19.0 `>=22.0.0`; `kysely-codegen` 0.17.0 beyan etmiyor. *Doğrulanmamış:* beyan ≠ çalışma — Node 24'te tam test takımı koşulmadı | ilgili `node_modules/.pnpm/*/package.json` |
| (f) | Kodda tespit: **`@yao-pkg/pkg` Node 24'ü destekliyor.** Kurulu `pkg-fetch` 3.5.33 hazır taban ikili özetlerinde `node-v24.14.1-win-x64` var; yama listesinde `v24.14.1` ve `v22.22.2`; pkg'nin kendi betiklerinde `test:24 … node24` | `@yao-pkg+pkg-fetch@3.5.33/.../lib-es5/expected-shas.json:66` · `.../patches/patches.json:2-3` · `@yao-pkg+pkg@6.19.0/.../package.json:86` |
| (g) | Kodda tespit: pkg **hedefi** (`node22-win-x64`) derleyen makinenin Node'undan **bağımsızdır** — dükkân PC'lerinde Node kurulu değil, ajan kendi gömülü Node'uyla çalışır. Yani print-agent geçişi sunucudan ayrı, kendi takvimiyle yapılabilir | `apps/print-agent/package.json:33-41` · `installer/README.md:11` · `installer/build-msi.ps1:4` |
| (h) | Kodda tespit: sunucuda Node **NodeSource apt** ile kurulu (`setup_22.x`) — apt aynı anda tek ana sürüm tutar; `run-api.sh` `exec ./node_modules/.bin/tsx` → `PATH`'teki `node`. Prod ölçümü (ana bağlam): `22.23.5`, PM2 altında, Dockerfile yok | `docs/ops/deploy.md:30,241-244,420` · `apps/api/scripts/deploy/run-api.sh:13` |
| (i) | Kodda tespit: `pos-release` her sürümü sunucuda `pnpm install --frozen-lockfile` ile **kurar** ve `RELEASE.json`'a o anki `node -v`'yi yazar; **sürüm geri alma (`rollback`) Node'u geri almaz** — yalnız dizin/bağlantı değişir, kurulum yeniden koşmaz. Sunucu Node'u 24'e geçince `engine-strict` yüzünden `<23` aralıklı bir sürüm **derlenemez** → aralık sunucudan ÖNCE genişlemeli | `pos-release.sh:235-258` |
| (j) | Kodda tespit: mobil EAS derlemeleri Node'u ayrıca sabitler (`22.17.0`, iki profil); mobilde Node yalnız Metro/EAS CLI içindir, uygulamanın kendisi Node koşmaz. *Doğrulanmamış:* Expo SDK 54 CLI'nin ve EAS derleme imajının Node 24 desteği | `apps/mobile/eas.json:18,26` |
| (k) | *Doğrulanmamış:* Node 24'te `corepack`'in hâlâ paketle geldiği (sunucu ve `pos-release` pnpm sabitlemesi buna dayanır, `deploy.md:244`); NodeSource'un `setup_24.x` deposunun Ubuntu sürümümüzü desteklediği; global `pm2`'nin ana sürüm değişiminde çalışmaya devam ettiği | — |

### Kapsam kapısı (ADR-046 K4)

1. v3'te var mı? Uygulanmaz — özellik değil. 2. K3'te mi? Evet, dolaylı: **S11 satış öncesi sağlamlık / işletim ön koşulu** (desteklenen çalışma ortamında kalmak). 3. "Hedef değil"de mi? Hayır. 4. PUSULA sırası? Araç/işletim işidir, ürün sırasını işgal etmez; ama ADR-055/056/057 yayınlarıyla **aynı geceye** konmaz. → ✅ Kapsamda, **yeni özellik değil**.

### K1 — Strateji: kademeli geçiş (B)

| Kademe | Ne değişir | Ne değişmez | Başlama şartı |
|---|---|---|---|
| **1 — Geliştirme + CI** | 7 `engines` → `">=22.11.0 <23.0.0 \|\| >=24.11.0 <25.0.0"` (ara sürüm 23 hariç; alt sınır 24'ün ilk LTS'i — *Doğrulanmamış:* 24.11.0) · CI'a **zorunlu olmayan** ek job `ci-node24` (aynı adımlar, `node-version: 24`); `ci` job'ı ve `.nvmrc` **22'de kalır** (prod'un Node'unu test etmeye devam eder) · geliştirme makinesine Node 24 **[USER]** | sunucu, ajan, mobil EAS | — |
| **2 — Sunucu** | ADR-050 penceresinde (03:00–06:00) Node 22 → 24, ardından normal `pos-release deploy` (sürüm 24 altında yeniden kurulur, `RELEASE.json.node = v24…`); başarıdan sonra `.nvmrc` → 24, ek job 22'yi test eder hâle çevrilir ya da kaldırılır | ajan, mobil | Kademe 1 en az **7 gün** yeşil (iki job da) + K2 geri dönüş hazırlığı + PR-0 ölçümleri |
| **3 — Yazıcı ajanı** | `pkg.targets` → `node24-win-x64`, sürüm `0.0.6`, yeni MSI; önce **tek** dükkân PC'si, 7 gün, sonra diğer ikisi | sunucu | Kademe 2 en az **7 gün** sorunsuz |
| **4 — Daralt** | `engines` → yalnız 24 · `eas.json` node · dokümanlar + `CLAUDE.md` satırı (kardeş listesi) | — | 1-3 tamam; **Node 22 bakım bitişinden önce** |

Gerekçe: her kademe tek bir yüzeyi değiştirir ve kendi geri dönüşüyle tek başına geri alınabilir; restoranın gördüğü iki yüzey (sunucu, yazıcı) **ayrı gecelerde** ve aralarında gözlem süresiyle değişir. Kademe 3'ün ayrılabilmesi bulgu (g)'ye, kademe 1'in sunucudan önce gelmek zorunda olması bulgu (i)'ye dayanır.

### K2 — Her kademenin geri dönüşü (başlamadan önce hazır olmalı)

1. **Kademe 1:** PR revert; geliştirme makinesinde 22 **silinmez**, sürüm yöneticisiyle yan yana durur (*Doğrulanmamış:* makinede hangi yöneticinin kurulu olduğu — PR-0). Prod'a etkisi yok.
2. **Kademe 2 (sunucu):** Geçiş gecesinden **önce** Node 22.23.5 paketi sunucuda çevrimdışı kurulabilir hâlde saklanır (apt önbelleğindeki `.deb` ya da resmî ikili arşivi `/opt` altında — hangisi olduğu PR-0'da ölçülür). Geri dönüş tetiği: smoke başarısız · Sentry'de yeni hata sınıfı · ilk sabah açılışında sipariş/baskı akışında sapma. Geri dönüş: Node 22'yi geri kur → PM2 daemon'unu yeni Node'la yeniden başlat → `pos-release rollback` ile 22 altında kurulmuş önceki sürüme dön (N-API eklentileri iki yönde de çalışır, bulgu d). 🔴 Yalnız `pos-release rollback` **yetmez** (bulgu i). Rollback servis saati kilidine takılmaz (ADR-047), Node geri kurulumu da pencere dışında yapılabilir; reçete `deploy.md`'de **önce yerelde/sahte kökte çalıştırılarak** doğrulanır.
3. **Kademe 3 (ajan):** önceki MSI (`print-agent-v0.0.5` yapıtı) saklı; kaldırma yapılandırma dosyasını korur (DoD), eski MSI'ı kurmak yeter. Her PC kâğıt duman testi (CP857 Türkçe + raster fiş) **[USER]**. Kurulu exe'nin gerçekten değiştiği servis yolundan doğrulanır ([[feedback_print_agent_new_transport_cutover_deploy]]).
4. **Kademe 4:** revert; ancak 22 artık hiçbir ortamda koşmuyorsa geri dönüşün anlamı yoktur — bu yüzden son kademe.

### K3 — Geliştirme eklentisi (`context-mode`) bu sürede

1. Eklentinin durumu **hiçbir kademenin takvimini belirlemez**; kademe 2'yi hızlandırmak için gerekçe olarak anılamaz.
2. Öneri: kademe 1 geliştirme makinesine inene dek eklenti **kapatılır ya da 1.x'e sabitlenir** **[USER]** — sürekli düşen kanca gürültüsü gerçek hataları gizler. Kademe 1'den sonra makine 24'te olacağı için eklenti kendiliğinden çalışır (24.15.0 şartı *Doğrulanmamış:* o tarihteki 24 sürümünün ≥ 24.15.0 olduğu).

### Alternatifler

| | Seçenek | Karar |
|---|---|---|
| A | Hepsi bir gecede (geliştirme, CI, sunucu, 3 dükkân PC'si) | Red: dört yüzey aynı anda; sorun çıkarsa kaynağı ayırt edilemez, ajan geri dönüşü dükkâna uzaktan bağlanmayı ister, sabah açılışı riske girer |
| **B** | **Kademeli (K1)** | ✅ **Seçilen** |
| C | Node 22'de bakım bitişine kadar kal, eklentiyi kapat | Red: hiçbir şey kazandırmaz, geçişi son haftalara sıkıştırır; bitişten sonra yamasız çalışma riski |
| D | CI'da Node 22+24 matrisi | Red: zorunlu kontrol adı `ci` değişir, dal koruması kilitlenir (bulgu c); ek zorunsuz job aynı güvenceyi verir |
| E | Ara sürüm (23/25) | Red: LTS değil |
| F | Node'u konteynerle sabitlemek (sürüm Node'u da taşısın) | Red (bu ADR için): `pos-release` ve sunucu kurulumunda büyük değişim; ayrı ADR konusu |

### Ürün sahibine sorular (Accepted için cevap şart)

> ✅ **Cevaplar (2026-12-04, ürün sahibi):** S1-S4 **önerilen şıklarla aynen** kabul — adım adım · sunucu Ocak 2027 gece 03:00–06:00, başka bakım olmayan bir gece (4 Ocak değil) · yazıcı programı önce tek dükkân bilgisayarı + bir hafta izleme + her birinde deneme fişi · eklenti 1. kademeye kadar kapalı/eski sürüm. Kardeş artefaktlar kademesiyle değişir; kabul anında yalnız #9 (scratchpad).

**S1 — Geçişi nasıl yapalım?** — **Öneri: adım adım** — önce yalnız geliştirme ortamı, sonra bir gece sunucu, sonra dükkândaki yazıcı programı. **Neden:** bir adım sorun çıkarırsa yalnız onu geri alırız; restoranınız hiçbir adımda kurban olmaz.

**S2 — Sunucu hangi gece geçsin?** — **Öneri: Ocak 2027'de, gece 03:00–06:00 arasında, başka bakım işi olmayan bir gecede** (ör. 4 Ocak anahtar yenileme gecesiyle aynı değil). **Neden:** Node 22'nin güvenlik desteğinin Nisan 2027 sonunda bittiği tahmin ediliyor (teyit edilecek); erken başlarsak acele etmeden, sorun çıkarsa düzeltecek vaktimiz olur.

**S3 — Dükkândaki üç bilgisayarın yazıcı programı nasıl güncellensin?** — **Öneri: önce tek bilgisayar, bir hafta izleyelim, sonra diğer ikisi;** her birinde bir deneme fişi basılsın. **Neden:** üç yazıcının aynı anda durması yoğun saatte en kötü senaryodur.

**S4 — Geliştirme eklentisi bu arada ne olsun?** — **Öneri: geliştirme ortamı yeni sürüme geçene kadar kapatın ya da eski sürümüne döndürün.** **Neden:** bir yardımcı aracın ihtiyacı, canlı sistemi aceleye getirmenin sebebi olmamalı.

### Uygulama PR'ları

| # | PR | İçerik | Kapılar |
|---|---|---|---|
| **0** | Ölçüm (kod yok) | Sunucu salt-okunur: Node 22 `.deb`'in önbellekte olup olmadığı, `node`'u doğrudan çağıran systemd birimi/cron var mı, global `pm2` sürümü; nodejs.org takvimi; Node 24'te `corepack` + pnpm 9.15.9; geliştirme makinesindeki sürüm yöneticisi | Ana context (prod **okuma**) |
| **1** | Kademe 1 | 7 `engines` + `ci-node24` zorunsuz job · **[USER]** geliştirme makinesine Node 24 kurulumu · yerelde 24 altında api/web/db/shared/print-agent/mobil test takımları (`Test Files` satırı okunur) + `expo start` duman testi | `qa-engineer` · iki CI job'ı yeşil · 7 gün |
| **2** | Kademe 2 | `deploy.md` Node değiştirme + geri dönüş reçetesi (sahte kökte çalıştırılarak) · **[USER] prod-yazma, Auto dışı kip:** pencerede Node 24 + `pos-release deploy main` + smoke + sabah açılış izlemesi · başarıdan sonra ayrı PR: `.nvmrc` → 24 | `security-reviewer` (sunucu paketi kaynağı) · ADR-050 penceresi |
| **3** | Kademe 3 | `node24-win-x64`, `0.0.6`, `build-msi.ps1` yorumu · yerel MSI E2E (DoD print-agent bölümü) · `print-agent-msi.yml` yeşil · **[USER]** tek PC kurulum + kâğıt testi → 7 gün → iki PC | `qa-engineer` · DoD print-agent maddeleri |
| **4** | Kademe 4 | `engines` yalnız 24 · `eas.json` 24 (*Doğrulanmamış* SDK 54 uyumu doğrulandıktan sonra; doğrulanamazsa eas satırı SDK yükseltmesine kalır) · kardeş artefaktlar | `qa-engineer` |

**Uygulama notu — Kademe 1 (2026-12-04):** 7 `engines` → `>=22.11.0 <23.0.0 || >=24.11.0 <25.0.0` (Node 22'de `pnpm install --frozen-lockfile` geçti, kilit dosyası değişmedi) · `ci.yml`'e zorunsuz **`ci-node24`** (setup-node `'24'`, `node -v` kanıt adımı, ayrı önbellek anahtarları; Node'dan bağımsız grep korumaları yalnız `ci`'de). `.nvmrc`/`.npmrc`/`pkg.targets` değişmedi. **ADR'den sapma (geliştirme makinesi):** "yan yana kurulum" yerine **sistem Node'u 24'e yükseltilir** — makinede sürüm yöneticisi yok (nvm/fnm/volta ölçüldü) ve Claude masaüstü uygulaması eklenti hook'larını PATH'teki sistem Node'uyla çalıştırır; ayrı yöneticiyle kurulan 24'ü göremezdi. Geri dönüş: winget/nodejs.org ile 22.x MSI. nodejs.org (2026-12-04): v24.23.0 LTS "Krypton" (2026-11-30), v22.23.5 LTS "Jod" — eklentinin ≥ 24.15 şartı sağlanıyor.

### Sonuçlar

- (+) Desteklenen Node sürümünde kalırız; bakım bitişi son haftalara sıkışmaz.
- (+) Yerel modül riski düşük ölçüldü (yalnız N-API eklentileri, bcryptjs saf JS) ve pkg Node 24 taban ikilisini zaten taşıyor.
- (+) Her kademe tek yüzey; restoranın gördüğü iki değişim ayrı gecelerde, geri dönüşü önceden hazır.
- (−) Geçiş haftalar sürer; bu sürede iki Node sürümü ve geniş `engines` aralığı yaşar (disiplin borcu, kademe 4'te kapanır).
- (−) `pos-release` Node'u taşımaz; sunucu geri dönüşü elle ve iki adımlıdır (Node + sürüm).
- (−) CI süresi kademe 1-2 boyunca ek job kadar uzar.
- (−) Eklenti geçiş boyunca kapalı ya da eski sürümde kalır.

### Kardeş artefakt checklist (Accepted olunca, kademesiyle)

| # | Dosya | Ne değişecek | Kademe |
|---|---|---|---|
| 1 | 7 × `package.json` `engines` · `.nvmrc` · `.npmrc` | Aralık genişler (1) → `.nvmrc` 24 (2) → yalnız 24 (4); `.npmrc` `engine-strict=true` **kalır** | 1/2/4 |
| 2 | `.github/workflows/ci.yml` | `ci-node24` ek job; `ci` adı **değişmez** | 1/2 |
| 3 | `docs/ops/deploy.md` §2 satır 30, 241-244, 420 | `setup_24.x`, Node değiştirme + geri dönüş reçetesi | 2 |
| 4 | `apps/print-agent/package.json` `pkg.targets` · `installer/build-msi.ps1:4` · `installer/README.md` | `node24-win-x64`; README "Node kurulum gerekmez" doğru kalır, derleme notu güncellenir | 3 |
| 5 | `docs/engineering/definition-of-done.md:69` | `node22-win-x64` → `node24-win-x64` | 3 |
| 6 | `apps/mobile/eas.json:18,26` | `node` sabiti | 4 |
| 7 | `docs/engineering/test-strategy.md` | Bugün Node sürümü anmıyor → **değişiklik yok** beklenir (kasten kayda geçirilir) | 4 |
| 8 | `CLAUDE.md` teknoloji tablosu | "Node.js 22" → "Node.js 24" (ürün sahibi onayıyla) | 4 |
| 9 | `.claude/memory/scratchpad.md` | S1-S4 · PR-0 ölçümleri · Node 22 bakım bitiş tarihinin teyidi | 0 |

<!-- ADR-058 ACCEPTED 2026-12-04 (S1-S4 önerilerle aynen) · PROPOSED (2026-12-04) — Node 22 → 24 geçişi; tetik context-mode 2.x (Node ≥24.15.0) ama gerekçe Node 22 bakım bitişi (Doğrulanmamış: Nisan 2027 sonu). Ölçüm: .nvmrc 22.13.0, engine-strict=true, engines ">=22.11.0 <23.0.0" 7 dosyada (kök, api, web, print-agent, db, shared-domain, shared-types; mobile yok); 5 workflow .nvmrc okur, zorunlu kontrol tek job "ci" (matris adı bozar); yerel modüller yalnız N-API (usb 2.17.0, @napi-rs/canvas 1.0.2), bcryptjs saf JS, pg-native yok; tsx/vitest/node-pg-migrate/pkg engines 24'ü dışlamaz; pkg-fetch 3.5.33 node-v24.14.1-win-x64 taşır (expected-shas.json:66, patches.json:2); pkg hedefi derleyici Node'undan bağımsız; sunucu NodeSource apt setup_22.x, run-api.sh PATH node; pos-release sürümü sunucuda kurar, RELEASE.json node yazar, rollback Node'u geri almaz; eas.json node 22.17.0. K1 kademeli: 1 dev+CI (engines 22||24, zorunsuz ci-node24, .nvmrc 22 kalır) → 7 gün → 2 sunucu ADR-050 penceresinde + deploy, sonra .nvmrc 24 → 7 gün → 3 print-agent node24-win-x64 0.0.6 önce tek PC 7 gün → 4 daralt (engines 24, eas.json, CLAUDE.md). K2 geri dönüşler: revert; sunucuda Node 22 paketi çevrimdışı hazır + PM2 yeniden + pos-release rollback (yalnız rollback yetmez); önceki MSI 0.0.5. K3 eklenti takvimi belirlemez, kademe 1'e dek kapalı/1.x. Alternatifler A tek gece red, C 22'de kal red, D CI matrisi red, E ara sürüm red, F konteyner ayrı ADR. Sorular S1 adım adım · S2 Ocak 2027 gece penceresi, başka bakımla aynı gece değil · S3 önce tek dükkân PC'si · S4 eklenti kapalı/eski sürüm. Doğrulanmamış: Node takvimi, Node 24'te corepack, NodeSource setup_24.x, global pm2, Expo SDK 54/EAS Node 24, dev makinesi sürüm yöneticisi, 24 testleri hiç koşulmadı. -->

