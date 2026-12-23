# Restoran POS v5 — Context Anchor

> **İlhan için kullanım notu:** Bu dosyayı yeni Claude.ai sohbetlerinin başına yapıştır; Claude anında tutarlı davranış sergiler. Repo'dan veya telefonun git viewer'ından (GitHub app / Working Copy vb.) kopyalayabilirsin. **ŞİMDİ NEREDEYİZ (§2)** bölümü her Session kapanışında Claude Code tarafından güncellenir; diğer bölümler yalnız stratejik karar değişirse güncellenir.
>
> **Eski oturum kayıtları ve S119–S151 başlık notları:** [docs/archive/context-anchor-oturumlar.md](archive/context-anchor-oturumlar.md) (ADR-059).

## 1. Proje özeti

Restoran POS v5, İlhan'ın kendi restoranı (25 masalı, paket servisli pide/lokanta) için çalışan v3 POS'un kapsamını koruyarak cloud + web + mobil mimariye geçirilmesi. v3 Electron + SQLite monolit, değişim yeteneğini kaybetti; v4 "5-20 şubeli zincir" kapsamına büyüyünce iptal edildi. v5 hedefi (ADR-046, 2026-11-15): kendi restoranında canlıda kanıtlanmış POS'u, küçük/orta restoranların kendi kaydolup 15 gün deneyip abone olduğu **satılan bir ürüne** dönüştürmek; kendi restoranı ilk ve referans müşteri. *(Önceki hedef: 1 tenant başlangıç + 2-3 işletme ileride.)* Stack: Node 22 + Express 5, PostgreSQL 17, React 18 + Vite, React Native + Expo SDK 53+, Print Agent (Node.js Windows servisi), Socket.IO, JWT, zod, Hetzner Cloud Almanya. Monorepo: pnpm workspaces + Turborepo. Hedef süre: **23 hafta (5.5 ay) MVP** (Phase 0-5, charter Faz Roadmap), pilot + v3→v5 tam geçiş 2026 sonu.

## 2. Şimdi

> **Kural (ADR-059 K4):** Bu bölüm her oturum kapanışında **değiştirilir**; önceki hâli olduğu gibi [arşivin](archive/context-anchor-oturumlar.md) başına eklenir. Üstüne yeni yazı eklenmez. Hedef ≤ 80 satır.
> **Son güncelleme:** 2026-12-23 · Session 163 KAPANIŞI (ajanlar Opus/Sonnet 5.6'ya göre ayarlandı; 5 değişiklik canlıda; mobil OTA 23 Ara gönderildi) · Session 162 ve öncesi → [arşiv](archive/context-anchor-oturumlar.md)

### Aktif görev ve kapsam
- **Session 163 KAPANDI.** Canlı `20261222T161803Z-51c4ec4` (22 Ara 19:18 TR, #938 dahil, `--servis-icinde` ürün sahibi onayıyla, migration yok, DB head `080`); geçiş 12 sn, hata 0, 3 ajan bağlı. Geri dönüş hedefi: `20261221T111003Z-4b4e439`.
- ⚠️ **Yeni sürümde henüz gerçek sipariş yok** (23 Ara 11:01 itibarıyla; 3 ajan bağlı, hata 0).
- **Mobil OTA GÖNDERİLDİ (23 Ara 10:58 TR, `c646eae1`):** #930 + #925 mobil kısmı + #934 metni + socket.io-client 4.8.4. Grup `59868afa`; telefonda iki platformda da `01a2a1e9` görünür — ürün sahibinin telefonunda teyitli. Geri dönüş grubu `29882cba`. Önce Android + Expo Go denemesi: tek Kaydet'te 4 değişiklik → 1 paket fişi, 400 ₺.
- **#933** Ajan ayarları: `architect`, `db-migration-guard`, `security-reviewer` → `effort: high`; `turkish-ux-reviewer` haiku → sonnet; `kapsam-kilidi-reviewer` diff'i çağırandan alır (Bash'i yok). CLAUDE.md: basit aramada `model: sonnet`, değişen yerin testi bir kez.
- **#930 canlı doğrulaması:** 21 Ara'daki 5 pakette tek ve doğru fiş, ama hiçbiri sonradan düzenlenmemiş. Düzenleme yerelde web'den denendi: 4 değişiklik + tek Kaydet = 1 paket fişi, tutar doğru.
- **#934** Ürün penceresindeki fiş ipucu düzeltildi (adet değişince ilave/iptal fişi gider; ADR-013 Amd 3 K6 revizyonu). Mobil metin OTA ile iner.
- **#935 N-205** `VITE_SUPPORT_PHONE` tanımsızsa giriş ekranında telefon satırı yok (uydurma 0532 000 00 00 canlıdaydı).
- **#936 N-164 / ADR-015 Amd 12** Üç kategori raporu satış anındaki kategoriyi kullanır (`routes/reports/sold-category.ts`); silinen ürün/kategori satışı düşmez.
- **#937 N-213** Ücretli hesapta kilit şeridi "Ödediğiniz süre bitti"; deneme e-postası erteleme sınırını yazar (ADR-053 K8.2 Amd).
- **#938** express 5.3.0, socket.io 4.8.4 ve alt paketleri (osv triyajı: 238 uyarının 142'si yalnız geliştirme aracı).

### Aktif dal / PR
- `docs/anchor-mobile-ota-sent` — bu güncelleme (yalnız belge).
- `feat/adr-057-owner-approved-publish` — push'lu, PR yok; metinler kesinleşince aynı dala.
- #822 (ADR-048 imza kararı) — Proposed, ürün sahibi kararı bekliyor.

### Son test / CI
- `main` = `51c4ec4` (#938) — tüm kontroller yeşil. `ci` ~15–30 dk sürüyor. Yerelde API test dosyaları ayrı süreçlerde paralel koşulur (`npx vitest run <dosya>`, `pos_test`); tek komutta 8 dosya süreyi aşıyor.

### Onaylanan kararlar
- 2026-12-22 · Ana ajan Opus 5.6; ajan–model eşleşmesi #933'teki gibi.
- 2026-12-22 · Mutfak yazıcısındaki `TCP timeout` kayıpları (22 Kas – 19 Ara, 141 fiş) **güç kablosu temassızlığıydı**, kablo 21 Ara'da değişti. Bundan sonraki kayıp yeni sorundur.
- 2026-12-20 · Yoldaki paket iptal edilemez (ADR-017); **kapıda geri çevrilen paketi iptal etmenin yolu yok** — bilinen boşluk, ayrı ürün kararı.
- 2026-12-20 · Gün dönen adisyonda ödeme geri alma kuralı KALIR (ADR-033 K2). N-54 yeniden açılmasın.

### Bekleyen (sırayla)
1. **Garson telefonları:** her garson uygulamayı iki kez tamamen kapatıp açmalı; Ayarlar altında `01a2a1e9` görünmeli [USER].
2. **Orta denetim bulguları:** başlıkların hepsi tarandı; okunanların listesi hafızada (`project_audit_medium_findings_status`). Restoranda izi görülen kalmadı. 21 Düşük bulgu okunmadı.
3. **osv kalanı:** axios, react-router, xlsx (npm'de düzeltme yok), exceljs zinciri, zod 4, kysely; mobil ağacı sayılmadı.
4. **S5 (tahsilat) ADR'sine:** ücretli dönem bitmeden önceden uyarı yok. **S3 (şifre sıfırlama) ADR'sine:** tek yönetici şifresini unutursa yol yok · N-219 yönetici adresi doğrulanmıyor.
5. **Kaydı açmaya hazırlık:** avukat + mali müşavir + 14 karar → `legal-publish` → §16.1 `app_signup` LOGIN → bayrak [USER].
6. **ADR-060** (4 Oca'dan AYRI gece) · **4 Oca 2027 sır rotasyonu** · **ADR-058 kademe 2** (Ocak) · N-65 yedek tatbikatı + ikinci kopya [USER].
7. Küçük: `config.ts` `API_BASE_URL_OVERRIDE` .88 bayat (dev makinesi .87) · mağazadaki Expo Go SDK 58, proje SDK 54 → iPhone'da deneme kapalı, Android'de SDK 54 Expo Go kurulur (adres hafıza notunda) · `settings.local.json`'da ~1330 eski izin · bozuk sıkıştırılmış istek 500 dönüyor, 400 olmalı (N-115, zararsız).

### Açık riskler
- **Hetzner kart çekimi her ay düşüyor** → her ay ~14'ünde elle ödeme [USER]; ödenmezse ~3 hafta sonra IP kilidi.
- Canlıda Claude komutları hâlâ **root** (ADR-060 bekliyor) · `~/.ssh` anahtarı parolasız.
- Prod'a push yalnız `GIT_SSH_COMMAND="ssh -i ~/.ssh/restoran_pos_ed25519 -o IdentitiesOnly=yes" git push prod main` ile geçiyor.

### TEK sonraki adım
- Canlıda yeni sürümle geçen ilk siparişleri ve ilk paket **düzenlemesini** kayıtlardan doğrula (tek paket fişi, tutar, hata).

### [USER] işleri
- Garson telefonlarında `01a2a1e9` teyidi · avukat + mali müşavir görüşmesi · Hetzner faturası her ay elle · yedek tatbikatı (N-65) · Fırat'ın iPhone'u · dükkân PC'de `wave-d-backup` sil.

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
