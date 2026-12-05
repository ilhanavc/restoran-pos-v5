# Restoran POS v5 — Context Anchor

> **İlhan için kullanım notu:** Bu dosyayı yeni Claude.ai sohbetlerinin başına yapıştır; Claude anında tutarlı davranış sergiler. Repo'dan veya telefonun git viewer'ından (GitHub app / Working Copy vb.) kopyalayabilirsin. **ŞİMDİ NEREDEYİZ (§2)** bölümü her Session kapanışında Claude Code tarafından güncellenir; diğer bölümler yalnız stratejik karar değişirse güncellenir.
>
> **Eski oturum kayıtları ve S119–S151 başlık notları:** [docs/archive/context-anchor-oturumlar.md](archive/context-anchor-oturumlar.md) (ADR-059).

## 1. Proje özeti

Restoran POS v5, İlhan'ın kendi restoranı (25 masalı, paket servisli pide/lokanta) için çalışan v3 POS'un kapsamını koruyarak cloud + web + mobil mimariye geçirilmesi. v3 Electron + SQLite monolit, değişim yeteneğini kaybetti; v4 "5-20 şubeli zincir" kapsamına büyüyünce iptal edildi. v5 hedefi (ADR-046, 2026-11-15): kendi restoranında canlıda kanıtlanmış POS'u, küçük/orta restoranların kendi kaydolup 15 gün deneyip abone olduğu **satılan bir ürüne** dönüştürmek; kendi restoranı ilk ve referans müşteri. *(Önceki hedef: 1 tenant başlangıç + 2-3 işletme ileride.)* Stack: Node 22 + Express 5, PostgreSQL 17, React 18 + Vite, React Native + Expo SDK 53+, Print Agent (Node.js Windows servisi), Socket.IO, JWT, zod, Hetzner Cloud Almanya. Monorepo: pnpm workspaces + Turborepo. Hedef süre: **23 hafta (5.5 ay) MVP** (Phase 0-5, charter Faz Roadmap), pilot + v3→v5 tam geçiş 2026 sonu.

## 2. Şimdi

> **Kural (ADR-059 K4):** Bu bölüm her oturum kapanışında **değiştirilir**; önceki hâli olduğu gibi [arşivin](archive/context-anchor-oturumlar.md) başına eklenir. Üstüne yeni yazı eklenmez. Hedef ≤ 80 satır.
> **Son güncelleme:** 2026-12-05 · Session 159 (2026-12-04 → 05) · Session 158 ve öncesi → [arşiv](archive/context-anchor-oturumlar.md)

### Aktif görev ve kapsam
- **Claude Code çalışma sistemi denetimi** (4–5 Ara) → karar paketleri **D1–D12**. Ürün koduna dokunmayan geliştirme süreci işi.
- Şu an: **D6 belge mimarisi** — [ADR-059](adr/ADR-059-proje-bellegi-ve-belge-mimarisi-adr-ler-dosya-basi.md) (Accepted 5 Ara). ADR'ler `docs/adr/`'ye taşındı, `.claude/memory/decisions.md` dizin oldu, bu dosyanın eski §2'si arşive gitti.

### Aktif dal / PR
- `chore/claude-rules-d7a` (D7a PR'ı, ürün sahibi onayıyla birleşir). Sonra D7b: önce E1–E8 "önce" ölçümü, sonra CLAUDE.md sadeleştirme.

### Son test / CI
- `main` = `e5a91de` (#892) — `ci` + `ci-node24` + Playwright yeşil.
- D6: `adr-split verify` → 99 bölüm / 55 numara, özgün dosyayla bayt bayt **EŞİT** · `check-index` temiz · `node --test` (adr-split 6, usage-report 9, prod-db-guard 73) yeşil.

### Tamamlanan (S159)
- **D1** — canlıya sorgusuz kök/süper kullanıcı yetkisi veren 6 yerel izin kuralı silindi; `ssh/scp/sftp/rsync` ve `~/.ssh` okuma artık **sorar** (yalnız yerel `settings.local.json`, yedek `~/.claude/backups/settings.local.json.D1-oncesi-2026-12-04`).
- **D4** — sır doğrulaması (canlıda salt-okur, değer göstermeden): JWT/köprü/e-posta/pepper/yazıcı kayıt anahtarları **sızmamış**. Yerel oturum kayıtlarında **geçerli 2 sır**: `PG_APP_PASSWORD` ve `PG_MIGRATOR_PASSWORD` (DB yalnız 127.0.0.1 dinliyor → 4 Oca rotasyonu yeterli).
- **#891** (`98b6830`) — canlı DB koruma kancası 4/13 → tam kapsam + 73 vakalık CI testi; kanca hiçbir girdide çökmez.
- **#892** (`e5a91de`) — D5 kullanım raporu `.claude/tools/usage-report.cjs` + elle kota kaydı `~/.claude/usage-log/kota.csv` (masaüstü uygulaması statusline çalıştırmıyor — iki oturumda denendi).
- **#893** (`e5b291b`) — D6 / ADR-059: ADR'ler `docs/adr/`, `decisions.md` dizin, bu dosya 617 → 13 KB.
- **D1 doğrulandı (5 Ara):** oturum kaydında ssh komutlarının izin kararı `rule:localSettings · once` — auto modda da soru çıkıyor.
- **D7a** — çalışmayan iki kanca JSON'a çevrildi, `PreCompact` kancası, "daima alt-ajan" kuralı düzeltildi, bayat belgeler, davranış senaryoları (bu PR).

### Bekleyen (sırayla)
1. **Gece yayını (restoran kapalıyken, prod-yazma kipi):** canlı `20261203T082234Z-4230c25` (mig 077). Bekleyen: mig **078** (onay tabloları) + **079** (kayıt şeması, `app_signup` rolü) + #884-#889 kodu. Prod `migrator` `rolcreaterole=t`. Yayın sonrası `\du app_signup` (NOLOGIN), M6 temiz.
2. **ADR-055 PR-2 (API uçları) — önce 3 karar:** 401 `provider_auth` sonrası devre kesici mi · `owner.newSignup`'a kaydolanın e-postası (PII) · Brevo `List-Unsubscribe`. Sert koşullar S158 arşiv notunda.
3. **ADR-058 kademe 2 (sunucu Node 24):** Ocak 2027 gecesi, **4 Ocak sır rotasyonu gecesi DEĞİL**; önce PR-0 ölçümleri.
4. **Denetim paketleri:** D2 effort kararı (öneri: medium varsayılan, kritik işte high — önce uygulamanın effort seçicisi doğrulanmalı) · D3 kalanı (SEC-12 salt-okur DB rolü + kök olmayan ssh → ADR gerekir; SEC-15 gitleaks) · D7 kurallar + davranış senaryoları · D8 CI araçları (tek tek) · D10 pilot · D11 kayıt saklama (dikkatle) · D12 görsel regresyon · D9 global ayarlar (beklet).

### Onaylanan kararlar
- 2026-12-04 · D1 (yalnız yerel izin dosyası).
- 2026-12-05 · D4 salt-okur doğrulama · D3'ün kanca kısmı (#891) · D5 ölçüm (#892) · D6 / ADR-059 Accepted (#893) · D7a.
- `pos-feature` skill'i hesap düzeyinde (claude.ai skill'leri) — kapatmak global karar, ürün sahibinde.
- Diğer D paketleri **onaylanmadı**.

### Açık riskler
- Kanca desen tabanlı (ikinci katman); canlıda Claude komutları hâlâ **root** ile çalışıyor (SEC-12 yok).
- `PG_APP_PASSWORD` + `PG_MIGRATOR_PASSWORD` yerel kayıtlarda geçerli → **4 Oca 2027 rotasyonunda mutlaka**; rotasyon sonrası D4 karşılaştırması tekrar (`eşleşme yok` beklenir).
- Uzun oturum maliyeti: oturumların ortanca en büyük bağlamı ~790 bin token. **Yeni iş = yeni oturum** (OPT-02).
- "Kullanımı alt-ajanlar yiyor" (S158 notu) **ölçümle çürüdü** → bellek `project_usage_measurement`.

### TEK sonraki adım
- D7a birleşince **yeni oturum** aç; Bekleyen madde 1 (gece yayını) ya da ürün sahibinin seçtiği D paketi (D7b için önce E1–E8 "önce" ölçümü).

### [USER] işleri
- Avukat metinleri (kayıt bunlarsız açılamaz): kullanım sözleşmesi · aydınlatma metni · IP HMAC özetinin ispat yeterliliği · onay saklama süresi.
- Fırın yazıcısının fişi prize · Fırat'ın iPhone'u App Store'dan · PR-5b OTA (önce cihaz) · glossary terimleri · dükkân PC'de `wave-d-backup` sil (S152).
- Pilot (D10) başlayınca: oturum açılış/kapanışında kullanım halkasındaki iki yüzdeyi söyle.
- "Durum satırı denemesi" oturumunu arşivle.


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
