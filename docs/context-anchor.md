# Restoran POS v5 — Context Anchor

> **İlhan için kullanım notu:** Bu dosyayı yeni Claude.ai sohbetlerinin başına yapıştır; Claude anında tutarlı davranış sergiler. Repo'dan veya telefonun git viewer'ından (GitHub app / Working Copy vb.) kopyalayabilirsin. **ŞİMDİ NEREDEYİZ (§2)** bölümü her Session kapanışında Claude Code tarafından güncellenir; diğer bölümler yalnız stratejik karar değişirse güncellenir.
>
> **Eski oturum kayıtları ve S119–S151 başlık notları:** [docs/archive/context-anchor-oturumlar.md](archive/context-anchor-oturumlar.md) (ADR-059).

## 1. Proje özeti

Restoran POS v5, İlhan'ın kendi restoranı (25 masalı, paket servisli pide/lokanta) için çalışan v3 POS'un kapsamını koruyarak cloud + web + mobil mimariye geçirilmesi. v3 Electron + SQLite monolit, değişim yeteneğini kaybetti; v4 "5-20 şubeli zincir" kapsamına büyüyünce iptal edildi. v5 hedefi (ADR-046, 2026-11-15): kendi restoranında canlıda kanıtlanmış POS'u, küçük/orta restoranların kendi kaydolup 15 gün deneyip abone olduğu **satılan bir ürüne** dönüştürmek; kendi restoranı ilk ve referans müşteri. *(Önceki hedef: 1 tenant başlangıç + 2-3 işletme ileride.)* Stack: Node 22 + Express 5, PostgreSQL 17, React 18 + Vite, React Native + Expo SDK 53+, Print Agent (Node.js Windows servisi), Socket.IO, JWT, zod, Hetzner Cloud Almanya. Monorepo: pnpm workspaces + Turborepo. Hedef süre: **23 hafta (5.5 ay) MVP** (Phase 0-5, charter Faz Roadmap), pilot + v3→v5 tam geçiş 2026 sonu.

## 2. Şimdi

> **Kural (ADR-059 K4):** Bu bölüm her oturum kapanışında **değiştirilir**; önceki hâli olduğu gibi [arşivin](archive/context-anchor-oturumlar.md) başına eklenir. Üstüne yeni yazı eklenmez. Hedef ≤ 80 satır.
> **Son güncelleme:** 2026-12-27 · Session 170 KAPANIŞI (yayın, iki ekranın açılması, S7 silme kodu) · Önceki hâl → [arşiv](archive/context-anchor-oturumlar.md)

### Aktif görev ve kapsam
- **Hedef (ürün sahibi):** PUSULA hızlı ve kaliteli tamamlansın. 26 Ara: "günde 1 iş çok az" → birbirine dokunmayan işler **aynı anda** yürür. Sıra ve bitiş ölçütü: [active-plan.md](../.claude/plans/active-plan.md).
- Canlı **`20261227T062550Z-27327e1`** (DB head `090`). Geri dönüş: `20261226T162953Z-67d2a59` (`deploy.md` §11.3'teki 087–090 alarmları beklenir). 🔴 `070143e`'den eskisine dönmeden §11 indirim notunu oku. Telefonlarda OTA `43a93d4f` (önceki `d804706a`).
- **Canlıda açık:** "Verilerimi indir" (27 Ara 10:13) · platform yönetim ekranı `yonetim.restoranpos.org` (10:34; hesabı ürün sahibi kurdu). `protected_tenants`: `dilan-pide` + `demo` (değiştirilemez).
- **Kapalı:** silme süreci. `TENANT_DATA_RETENTION_DAYS` S7 PR-7 ve avukatın cevabı (PR-8) gelmeden **yazılmaz**.

### Aktif dal / PR
- **#1022** (`feat/adr-066-pr6-purge`, S7 PR-6: silmenin kendisi + onay betiği): açık, kapanışta testleri sürüyordu. Yeşilse squash-merge; önce Codex yorumlarını oku.
- `feat/adr-057-owner-approved-publish`: push'lu, PR yok; hukuki metinler kesinleşince.

### Bu oturumda tamamlanan (S170)
- Ana dala giren: #1017, #1018, #1019, #1020 (silmeden 30/7 gün önce uyarı, yayınlanmadı), #1021. Yayın + OTA + iki ekranın açılışı.
- **S7 PR-6 yazıldı** (#1022): mig 091, gece görevi 04:40, `scripts/tenant-closure.ts`. Güvenlik ve migration incelemeleri onayladı; Türkçe incelemesi dört düzeltme istedi. Üçünün bulguları uygulandı, son hâl yeniden incelenmedi. Ayrıntı: ADR-066 Amendment 5, `deploy.md` §21.

### Son test / CI
- PR-6'nın yeni testleri ve etkilenen paketler yerelde temiz veritabanında yeşil. 100.000 siparişlik silme 103 sn, öteki işletmede kilit bekleme yok (geliştirme makinesi; sunucuda ölçülmedi, bellek ölçülmedi).
- **Denenmedi / görülmedi:** 27 Ara yayınından sonraki ilk gerçek sipariş ve fiş (11:36'da üç yazıcı ajanı bağlıydı, son 6 saatte sipariş yoktu) · OTA gerçek telefonda · indirilen dosyanın gerçek Excel'de açılması · canlıda ilk gerçek "Verilerimi indir".

### Onaylanan kararlar (yeniden sorma)
- **S6:** listede müşteri e-postası yok · yeni süre kalan günün üstüne, kilitliyse bugünden · ekrana yalnız ürün sahibi girer · 30 dk işlemsizlik / 8 saat. Ekranda ödeme geri alma yok, düzeltme `deploy.md` §20.6.
- **S7:** her silmeyi ürün sahibi onaylar · 30 ve 7 gün kala + kapanış günü haber · ödemeyenle ödeyip bırakan aynı süre · indirme düğmesi her zaman · indirmemiş müşteri bir kez aranır. Saklama süresi ayarı boşken **hiçbir şey silinmez**.
- **İmza:** sertifika ilk müşteriden önce; şahıs şirketiyse kendi adına.
- Sipariş ekranında her işlem Kaydet'i bekler · indirim ve iade kuralları (arşiv, S168) · yeşil + incelemesi onaylı paketler sorulmadan birleştirilir; **canlı yayın, sunucu ayarı, OTA ve mail her seferinde onay ister**.

### Claude'un aldığı, ürün sahibinin değiştirebileceği kararlar
- İndirme dosyası (ADR-066 Amd 1): personel adı, silinmiş ürünler, kara liste girer; silinmiş müşteri ve adres girmez.
- Dosya indirilirken de şifre sorulur (ADR-066 Amd 2).

### Bekleyen (sırayla)
1. #1022'yi birleştir.
2. **S7 PR-7:** `purgeAuditLogs` süzgeci, geri yükleme ve yanlış silme reçeteleri, betiğe `yeniden-uygula` kipi, tatbikat, KVKK envanteri. Sonra PR-8 (avukat).
3. **Sonraki yayın** (#1020 + #1022), 03:00–06:00 arası, ayrı onayla. 091'den **önce** süper kullanıcıyla tek seferlik adım (`deploy.md` §6), yoksa migration durur.
4. **OPS-9 imza**, OPS-2b, S5; **yemek platformları cevabı** gelince araştırma belgesine işle.
5. **Sentry geçmiş taraması** [USER + Claude].
6. **osv kalanı:** xlsx (npm'de düzeltme yok), kysely 0.28, zod 4.
7. **4 Oca 2027 sır rotasyonu** · ADR-058 kademe 2 (Ocak) · parolalı yeni root anahtarı (ADR-060 K5 adım 5) · Şubat 2027 Play kod karartma eşiği.

### Açık riskler
- **Müşteriler ekranındaki "dışa aktar"** açık kalmış yönetici oturumunda bütün müşteri adı, telefonu ve adresini **şifresiz** verir (`routes/customers/index.ts`, `/customers/export`; canlıda, eskiden beri). Öneri: orada da şifre. Ürün sahibine soruldu, cevap bekleniyor.
- `.env.example`'a şu adlar elle eklenmeli (Claude'a kapalı dosya): `PLATFORM_ENABLED`, `PLATFORM_ORIGIN`, `PLATFORM_DATABASE_URL`, `PLATFORM_TOTP_KEY`, `TENANT_EXPORT_DIR`.
- **Hetzner kart çekimi her ay düşüyor** → her ay ~14'ünde elle ödeme [USER]. Eski root anahtarı hâlâ geçerli ve parolasız.
- Prod'a push yalnız `GIT_SSH_COMMAND="ssh -i ~/.ssh/restoran_pos_ed25519 -o IdentitiesOnly=yes" git push prod <sha>:refs/heads/main` ile geçiyor.

### TEK sonraki adım
- İlk gerçek siparişin fişini `ops` ile doğrula; #1022'yi birleştir; ardından S7 PR-7.

### [USER] işleri
- "dışa aktar"da şifre sorulsun mu · "Verilerimi indir"i dene ve dosyayı Excel'de aç · telefonlarda uygulamayı iki kez kapatıp aç · imza sertifikası için belgeler (kimlik, kimlikle fotoğraf, e-Devlet yerleşim belgesi, fatura) · Yemeksepeti / Trendyol Go cevabı gelince haber ver, Migros'u ara (0850 319 29 29) · avukat (saklama süresi dâhil; sorular ADR-066'nın sonunda) ve mali müşavir (fişte indirim satırı) · ödeme kuruluşu başvurusu · indirimli fişe kâğıtta bak · iki adımlı girişi gerçek kutuyla dene · dükkân ziyareti (ajan 0.0.8 + köprü → sonra `PRINT_AGENT_EXPECTED_VERSION=0.0.8`) · Hetzner faturası her ay elle.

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
- **Şifre sıfırlama (ADR-061, 2026-12-24):** e-postası olan bütün kullanıcılar e-postadaki 1 saatlik bağlantıyla; yöneticinin elle şifre vermesi de kalır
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
