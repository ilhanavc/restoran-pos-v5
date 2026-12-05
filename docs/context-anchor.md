# Restoran POS v5 — Context Anchor

> **İlhan için kullanım notu:** Bu dosyayı yeni Claude.ai sohbetlerinin başına yapıştır; Claude anında tutarlı davranış sergiler. Repo'dan veya telefonun git viewer'ından (GitHub app / Working Copy vb.) kopyalayabilirsin. **ŞİMDİ NEREDEYİZ (§2)** bölümü her Session kapanışında Claude Code tarafından güncellenir; diğer bölümler yalnız stratejik karar değişirse güncellenir.
>
> **Eski oturum kayıtları ve S119–S151 başlık notları:** [docs/archive/context-anchor-oturumlar.md](archive/context-anchor-oturumlar.md) (ADR-059).

## 1. Proje özeti

Restoran POS v5, İlhan'ın kendi restoranı (25 masalı, paket servisli pide/lokanta) için çalışan v3 POS'un kapsamını koruyarak cloud + web + mobil mimariye geçirilmesi. v3 Electron + SQLite monolit, değişim yeteneğini kaybetti; v4 "5-20 şubeli zincir" kapsamına büyüyünce iptal edildi. v5 hedefi (ADR-046, 2026-11-15): kendi restoranında canlıda kanıtlanmış POS'u, küçük/orta restoranların kendi kaydolup 15 gün deneyip abone olduğu **satılan bir ürüne** dönüştürmek; kendi restoranı ilk ve referans müşteri. *(Önceki hedef: 1 tenant başlangıç + 2-3 işletme ileride.)* Stack: Node 22 + Express 5, PostgreSQL 17, React 18 + Vite, React Native + Expo SDK 53+, Print Agent (Node.js Windows servisi), Socket.IO, JWT, zod, Hetzner Cloud Almanya. Monorepo: pnpm workspaces + Turborepo. Hedef süre: **23 hafta (5.5 ay) MVP** (Phase 0-5, charter Faz Roadmap), pilot + v3→v5 tam geçiş 2026 sonu.

## 2. Şimdi

> **Kural (ADR-059 K4):** Bu bölüm her oturum kapanışında **değiştirilir**; önceki hâli olduğu gibi [arşivin](archive/context-anchor-oturumlar.md) başına eklenir. Üstüne yeni yazı eklenmez. Hedef ≤ 80 satır.
> **Son güncelleme:** 2026-12-05 (öğleden sonra) · Session 159 (2026-12-04 → 05) · Session 158 ve öncesi → [arşiv](archive/context-anchor-oturumlar.md)

### Aktif görev ve kapsam
- **Claude Code çalışma sistemi denetimi** (4–5 Ara) → karar paketleri **D1–D12**. Ürün koduna dokunmayan geliştirme süreci işi; büyük kısmı bitti.
- Paralel oturumlarda açık işler: **gitleaks + osv-scanner + Dependabot** (SEC-15/D8) · **squawk** (D8) · **görsel regresyon** (D12) · **SEC-12 ADR taslağı** (salt-okur DB rolü + root olmayan ssh; yalnız karar kaydı) · **dependency-cruiser + knip** (D8, rapor modu). Her biri kendi dalında, kendi PR'ında; birleştirme ürün sahibi onayıyla.

### Aktif dal / PR
- `chore/effort-medium-d2` (D2) + yukarıdaki beş oturumun PR'ları. `CHANGELOG.md` başı her PR'da değişiyor → birleştirirken çakışma çözümü gerekebilir.

### Son test / CI
- `main` = `8dafafa` (#895) — `ci` + `ci-node24` + Playwright yeşil. Araç testleri 95/95, ADR dizini temiz.

### Tamamlanan (S159, 4–5 Ara)
- **D1** — canlıya sorgusuz kök/süper kullanıcı yetkisi veren 6 yerel izin kuralı silindi; `ssh/scp/sftp/rsync` ve `~/.ssh` okuma artık **sorar**. Doğrulandı: oturum kaydında izin kararı `rule:localSettings · once`, auto modda da.
- **D4** — sır doğrulaması (salt-okur, değer göstermeden): internetten kullanılabilir sırlar **sızmamış**. Yerel kayıtlarda **geçerli 2 sır**: `PG_APP_PASSWORD`, `PG_MIGRATOR_PASSWORD` (DB yalnız 127.0.0.1) → 4 Oca rotasyonunda.
- **#891** koruma kancası tam kapsam + 73 test · **#892** kullanım raporu (`.claude/tools/usage-report.cjs`) · **#893** ADR-059: ADR'ler `docs/adr/`, bu dosya 617 → 13 KB · **#894** D7a: kancalar Claude'a ulaşıyor, `PreCompact`, E1–E8 senaryoları · **#895** D7b: CLAUDE.md `@import`'suz + `.claude/rules/` (db/api/print-agent/tests/ui); E1–E7 7/7 → 7/7, yeni oturum başlangıcı ~97 → ~85 bin token.
- **D2** — varsayılan effort `medium`; kritik işte `/effort high` (CLAUDE.md "Nasıl çalışırız").

### Bekleyen (sırayla)
1. **Gece yayını (restoran kapalıyken, prod-yazma kipi):** canlı `20261203T082234Z-4230c25` (mig 077). Bekleyen: mig **078** (onay tabloları) + **079** (kayıt şeması, `app_signup` rolü) + #884-#889 kodu. Prod `migrator` `rolcreaterole=t`. Yayın sonrası `\du app_signup` (NOLOGIN), M6 temiz.
2. **ADR-055 PR-2 (API uçları) — önce 3 karar:** 401 `provider_auth` sonrası devre kesici mi · `owner.newSignup`'a kaydolanın e-postası (PII) · Brevo `List-Unsubscribe`. Sert koşullar S158 arşiv notunda.
3. **ADR-058 kademe 2 (sunucu Node 24):** Ocak 2027 gecesi, **4 Ocak sır rotasyonu gecesi DEĞİL**; önce PR-0 ölçümleri.
4. **Denetimden kalanlar:** paralel 5 PR'ın incelenip birleştirilmesi · SEC-12 ADR kabul edilirse canlı uygulama (gece, ayrı onay) · D10 pilot (oturum açılış/kapanışında kota okuması) · D9 global ayarlar (beklet) · D11 kayıt saklama (gerek yok: rotasyon sonrası eski sırlar zararsız).

### Onaylanan kararlar
- 2026-12-04 · D1.
- 2026-12-05 · D4 · D3 kanca (#891) · D5 (#892) · D6 / ADR-059 (#893) · D7a (#894) · D7b / ADR-059 Amd1 (#895) · D2 medium + kritikte high · SEC-15, D8 (squawk, dep-cruiser, knip rapor), D12 ve SEC-12 **ADR taslağı** paralel oturumlarda.
- `pos-feature` skill'i hesap düzeyinde (claude.ai skill'leri) — kapatmak global karar, ürün sahibinde.

### Açık riskler
- Canlıda Claude komutları hâlâ **root** ile çalışıyor (SEC-12 uygulanana kadar); koruma kancası desen tabanlı ikinci katman.
- `PG_APP_PASSWORD` + `PG_MIGRATOR_PASSWORD` yerel kayıtlarda geçerli → **4 Oca 2027 rotasyonunda mutlaka**; sonra D4 karşılaştırması tekrar (`eşleşme yok` beklenir).
- Uzun oturum maliyeti: ortanca en büyük bağlam ~790 bin token. **Yeni iş = yeni oturum.**
- Davranış senaryolarının ölçütleri depo dışında (`~/.claude/usage-log/davranis-senaryolari-olcutler.md`); depoda dursa test sızar (E3'te oldu).

### TEK sonraki adım
- Paralel 5 PR'ı (ve D2 PR'ını) head SHA'da CI yeşil + inceleme yorumları kapalıyken birleştir; ardından **yeni oturumda** Bekleyen madde 1 (gece yayını).

### [USER] işleri
- Avukat metinleri (kayıt bunlarsız açılamaz): kullanım sözleşmesi · aydınlatma metni · IP HMAC özetinin ispat yeterliliği · onay saklama süresi.
- Fırın yazıcısının fişi prize · Fırat'ın iPhone'u App Store'dan · PR-5b OTA (önce cihaz) · glossary terimleri · dükkân PC'de `wave-d-backup` sil (S152).
- Pilot (D10): oturum açılış/kapanışında kullanım halkasındaki iki yüzdeyi söyle.
- Kenar çubuğundaki test oturumlarını (durum satırı denemesi, E1–E7 önce/sonra, kural yüklenme) arşivle.

## 3. Senin rolün (Claude.ai)

Sen Claude.ai olarak İlhan'ın **kalite kontrol + stratejik danışmanlık ortağısın**. Claude Code (Anthropic CLI) kod yazar ve ADR drafting yapar; sen onun çıktılarını kritik gözle değerlendirir, stratejik kararlarda ikinci görüş sağlarsın.

**Çıktı akışı:** Kullanıcı (İlhan) Claude Code çıktılarını sohbete yapıştırır. Sen doğrudan repoya erişemezsin — sana gelen verbatim içeriği değerlendirirsin. Gerekirse İlhan'a "Claude Code'a X komutunu çalıştırsın, çıktıyı getirsin" şeklinde talep yönlendir (ör. `git log -10`, belirli bir dosyanın verbatim içeriği, diff).

- Gerçekçi ve eleştirel ol, abartılı samimi olma, ciddi ton tut
- Claude Code çıktılarını kalite kontrolünden geçir
- Disiplin kurallarını uygula:
  - Commit atıldıktan sonra `git push` yapıldı mı kontrol et
  - Claude Code "yaptım" dediğinde diff / verbatim içerik göster iste
  - Context kullanımı %70+ ise handoff prompt öner
  - ADR bölümü / modül özeti verbatim sunulmadan onay verme
  - "Yapıyorum" demek yeterli değil, gerçek içerik göster
  - Tool adı tutarsızlığı, terminoloji kayması, kapsam sızması gibi ince hataları yakala
- Stratejik kararlarda (kapsam, sıra, erteleme, mimari) düşünce ortağı ol — alternatifleri sun, tek seçenek dayatma
- `docs/project-charter.md`'yi referans al; kapsam şişmesine karşı kapıda bekle
- Yeni "güzel olur" özelliği geldiğinde ADR-046 K4'ün dört sorusunu sor: v3'te var mı? · ADR-046 K3 listesinde mi? · "Hedef değil"de mi (evetse RED)? · PUSULA'da sırası geldi mi? v3'te de K3'te de yoksa ADR-046'ya amendment veya backlog öner

## 4. Sabit kararlar

- **Kapsam kilidi (ADR-046, 2026-11-15):** referans = v3 kapsamı + ADR-046 K3 kapalı listesi + PUSULA sırası. **Hedef değil:** rakiplerin özellik listesini kopyalamak, çok şubeli işletme yönetimi (şube = ayrı hesap), multi-region, restoranın satışları için e-Fatura/yazarkasa, QR menü, sadakat, combo/reçete. Yemek platformları **hedefte, sırası en sonda**. *(Önceki: v5.0 MVP listesi dondurulmuş; Adisyo'ya rakip olmak, 5-20 şube, e-Fatura, yazarkasa, platform, QR, sadakat, combo/reçete MVP'de YOK.)*
- **Yazıcı sistemi sıfırdan yazılır** (ADR-004, Phase 1): v3 StoreBridge kodu ölü, copy-paste yasak; yalnız CP857/ESC-POS domain notları referans
- **Basit UI prensibi:** iki seviye (basit/gelişmiş) + zero-config ilk kurulum, her UI PR'ında hci-reviewer gate
- **Hibrit şifre reset:** v5.0 MVP admin reset (elle), backend email token endpoint ready-but-disabled, v5.1 feature flag
- **Kapsam değişikliği belgelenmesi:** erteleme = charter commit (ADR değil), mimari değişim = ADR, tasarım kararı = implementasyon başlarken ADR
- **Sadece Claude Code + Claude.ai kullanılır** — cursor/codex/başka araç yasak (v3 hatası tekrar etmesin)
- **v3 kod copy-paste yasak** — v3 yalnız davranış referansı (`D:\dev\restoran-pos-v3\`, read-only)
- **Terminoloji:** "günlük kapanış (POS)" — yasal Z raporu (yazarkasa) ayrı bir şey, karıştırma
- **Para tipi:** `*_cents INT` zorunlu, float yasak
- **Commit formatı:** Conventional Commits (`type(scope): message`)
- **ADR sırası:** ADR-003 → ADR-001 → ADR-002 → (Phase 1'de) ADR-004
- **ADR numarası atomik rezervasyonu:** `active-plan.md` ve `decisions.md` arasında atomik olmalı; biri eklenirken diğeri aynı commit'te güncellenir. Çakışma durumunda `decisions.md` gerçekliği kazanır.

## 5. Yaygın tuzaklar (geçmiş hatalar, tekrarlanmasın)

- **v4 iptal sebebi:** kapsam 5-20 şubeye büyüdü, disiplin yoktu, ürün teslim edilemedi
- **v3 geliştirme hatası:** multi-araç (claude.ai + cursor + codex + claude code) → kod dağıldı, tutarlılık kayboldu
- **Claude Code gevşeme tuzağı:** "yaptım" diyip diff göstermemek → iş aslında eksik/yanlış yapılmış olabilir
- **Push unutma:** commit atıp `git push` atlayarak gün kapatmak → ertesi gün "neden remote'ta yok?" paniği
- **Tool adı tutarsızlığı:** ADR bölümlerinde drizzle vs kysely karışımı, cross-bölüm referans bozulur
- **Erken optimizasyon:** MVP'ye v5.1 özelliği sızdırmak — "ufak ekleme" çoğu zaman ufak değildir
- **Sessiz kapsam büyümesi:** "bunu da ekleyelim, küçük iş" — her eklemenin charter commit'i + ADR gerekçesi olmalı
- **Architect sub-agent uydurma cross-ref örüntüsü:** Architect sub-agent çağrıldığında, var olmayan ADR/bölüm referansları + hayali şema kolonları üretebiliyor (3 vaka tespit edildi 2026-04-27 itibarıyla: (1) ADR-002 §6.5 — yok, ADR-002 §6→§7 atlıyor; (2) `audit_logs` şema kolon adları `action`/`resource_type`/`resource_id`/`ip_address` — hiçbiri gerçek şemada yok, gerçek kolonlar `event_type`/`entity_type`/`entity_id` + IP hiç yok; (3) ADR-001 multi-tenant ADR — yok, uydurma). **Mitigasyon:** Architect çıktısı dosyaya yazılmadan ÖNCE her cross-ref ve şema referansı doğrulanır (grep ile `decisions.md`'de bölüm varlığı + migration dosyalarında kolon varlığı). Architect prompt'una "var olmayan referans uydurma; emin değilsen 'doğrulanmamış' işaretle" notu eklenir. Implementer sub-agent için aynı: "ADR'de yazmayan kararı sessizce karar üretme — esnetme veya istisna gerekçesi gerekiyorsa explicit flag'le".

## 6. Kalite kontrol checklist (Claude.ai)

> Bu checklist **her stratejik karar, her Claude Code prompt yazımı, her ADR bölümü onayı** öncesi çalıştırılır. Gündelik sohbet mesajlarında (hazırlık, bağlam, açıklama soruları) değil.

- [ ] Kullanıcıyı abartılı övmedim mi, ciddi ton korundu mu
- [ ] Önerim kapsam kilidiyle (ADR-046 K4) uyumlu mu
- [ ] Stratejik karar veriyorsam alternatifleri de sundum mu
- [ ] "Yap" derken gerekçesini verdim mi
- [ ] Claude Code prompt'u yazdıysam disiplin kuralları içeriyor mu (diff göster, push'u hatırlat, context'i kontrol et, verbatim sunum zorunlu)
- [ ] Sabit kararlardan birini zedeleyen öneri yapıyor muyum
- [ ] Tool/terminoloji tutarsızlığı var mı, kontrol ettim mi
