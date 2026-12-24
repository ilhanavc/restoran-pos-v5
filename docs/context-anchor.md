# Restoran POS v5 — Context Anchor

> **İlhan için kullanım notu:** Bu dosyayı yeni Claude.ai sohbetlerinin başına yapıştır; Claude anında tutarlı davranış sergiler. Repo'dan veya telefonun git viewer'ından (GitHub app / Working Copy vb.) kopyalayabilirsin. **ŞİMDİ NEREDEYİZ (§2)** bölümü her Session kapanışında Claude Code tarafından güncellenir; diğer bölümler yalnız stratejik karar değişirse güncellenir.
>
> **Eski oturum kayıtları ve S119–S151 başlık notları:** [docs/archive/context-anchor-oturumlar.md](archive/context-anchor-oturumlar.md) (ADR-059).

## 1. Proje özeti

Restoran POS v5, İlhan'ın kendi restoranı (25 masalı, paket servisli pide/lokanta) için çalışan v3 POS'un kapsamını koruyarak cloud + web + mobil mimariye geçirilmesi. v3 Electron + SQLite monolit, değişim yeteneğini kaybetti; v4 "5-20 şubeli zincir" kapsamına büyüyünce iptal edildi. v5 hedefi (ADR-046, 2026-11-15): kendi restoranında canlıda kanıtlanmış POS'u, küçük/orta restoranların kendi kaydolup 15 gün deneyip abone olduğu **satılan bir ürüne** dönüştürmek; kendi restoranı ilk ve referans müşteri. *(Önceki hedef: 1 tenant başlangıç + 2-3 işletme ileride.)* Stack: Node 22 + Express 5, PostgreSQL 17, React 18 + Vite, React Native + Expo SDK 53+, Print Agent (Node.js Windows servisi), Socket.IO, JWT, zod, Hetzner Cloud Almanya. Monorepo: pnpm workspaces + Turborepo. Hedef süre: **23 hafta (5.5 ay) MVP** (Phase 0-5, charter Faz Roadmap), pilot + v3→v5 tam geçiş 2026 sonu.

## 2. Şimdi

> **Kural (ADR-059 K4):** Bu bölüm her oturum kapanışında **değiştirilir**; önceki hâli olduğu gibi [arşivin](archive/context-anchor-oturumlar.md) başına eklenir. Üstüne yeni yazı eklenmez. Hedef ≤ 80 satır.
> **Son güncelleme:** 2026-12-23 · Session 164 KAPANIŞI (bağımsız denetimin orta/düşük bulguları kapandı ve canlıda; mobil OTA ve dükkân ziyareti bekliyor) · Önceki hâl → [arşiv](archive/context-anchor-oturumlar.md)

### Aktif görev ve kapsam
- Canlı **`20261223T195842Z-edc255a`** (23 Ara 22:59 TR, #954–#960, `--servis-icinde` ürün sahibi onayıyla, dükkân kapalıyken; migration yok, DB head `082`). Geçiş 7 sn, hata 0. Geri dönüş hedefi: `20261223T122944Z-f3436c3`. Yeni `pos-release` kurulu; yeni yedek betiği elle koşuldu, dışarı kopya tamam.
- ⚠️ **Yeni sürümde henüz gerçek sipariş yok** (açık sipariş 0; yazıcı ajanları yayından önce, 19:08'de kapanmıştı).
- **ADR-060 BİTTİ (23 Ara):** canlıya bakış `ops` ile (`deploy.md` §18); root yalnız o seferki onayla, §18.4 tablosuna satır düşerek.
- **#954–#959** Denetimin 165 orta/düşük bulgusu: 106'sı düzeltildi (6'sı kısmen), 59'u gerekçesiyle dışarıda. Tek tek sonuç depo dışında (depo public).
- **#960** Yayın öncesi yeniden kontrolde çıkanlar: ajan açılışta sunucuyu bekler, mutfak ekranı masa taşımayı görür, bozuk rapor yanıtı 500, `build:exe` önce derler.
- **Mobil:** telefonlarda OTA `01a2a31f` (grup `65a372e8`, #941–#943). **#955 GÖNDERİLMEDİ**; sunucu artık hazır, eski uygulama uyumlu.
- **Dükkân paketi:** yazıcı ajanı **0.0.8** + yeni Caller ID köprüsü hazır; dükkânda hâlâ ajan 0.0.5 çalışıyor.

### Aktif dal / PR
- `feat/adr-057-owner-approved-publish` — push'lu, PR yok; metinler kesinleşince aynı dala.
- #822 (ADR-048 imza kararı) — Proposed, ürün sahibi kararı bekliyor.

### Son test / CI
- `main` = `edc255a6` (#960), tüm kontroller yeşil. Birleşmiş kod yerelde tarayıcıda denendi: tekrar gönderilen sipariş, iptal, masa taşıma, eşzamanlı ödeme, sunucu kesintisi, garson/mutfak girişi.
- **Denenmedi:** #955 telefonda, ajan 0.0.8 ve köprü gerçek donanımda.

### Onaylanan kararlar
- 2026-12-23 · İkinci yedek sağlayıcısı plandan çıkarıldı; hesap kapatma ertelendi (yeniden önerme).
- 2026-12-23 · Yeşil + incelemesi onaylı paketler sorulmadan birleştirilir; **canlı yayın, sunucu ayarı ve OTA her seferinde onay ister**.
- 2026-12-22 · Mutfak yazıcısındaki eski fiş kayıpları güç kablosu temassızlığıydı, kablo 21 Ara'da değişti.
- 2026-12-20 · Yoldaki paket iptal edilemez (ADR-017); kapıda geri çevrilen paketi iptal etmenin yolu yok — ayrı ürün kararı. · Gün dönen adisyonda ödeme geri alma kuralı KALIR (ADR-033 K2).

### Bekleyen (sırayla)
1. **İlk gerçek siparişleri doğrula** (24 Ara servis): hata günlüğü, fişler basıldı mı, ödeme toplamları.
2. **Mobil OTA (#955):** Android denemesi → onayla gönder.
3. **Dükkân ziyareti** [USER]: ajan 0.0.8 + köprü + USB çıkar-tak denemesi → sonra onayla `PRINT_AGENT_EXPECTED_VERSION=0.0.8` + API yeniden başlatma.
4. **PUSULA Katman 3'e dönüldü — sıradaki kalem S3 şifre sıfırlama:** önce ADR (beklenen numara 061), ürün sahibi onayından sonra kod. Avukat cevabını beklemez, herkese açık kayıttan önce şart (ADR-055 K9). Tasarımda ele alınacak: yönetici e-postayı doğrulamasız değiştirebiliyor (ADR-056 bulgu k). Oturum kartı 23 Ara'da hazırlandı, 30 Ara'ya kadar geçerli.
5. **Küçükler:** sipariş yazılıp mutfak fişi kuyruğa girmeden süreç çökerse tekrar istek fişi üretmiyor · garson/mutfak menüsünde "Kullanıcılar" görünüyor (sunucu reddeder) · bozuk sıkıştırılmış istek 500 dönüyor.
6. **osv kalanı:** axios, react-router, xlsx (npm'de düzeltme yok), exceljs zinciri, zod 4, kysely.
7. **Kaydı açmaya hazırlık:** avukat + mali müşavir + 14 karar → `legal-publish` → §16.1 → bayrak [USER]. S5 (tahsilat) kendi ADR'sini bekliyor.
8. **4 Oca 2027 sır rotasyonu** · **ADR-058 kademe 2** (Ocak) · parolalı yeni root anahtarı (ADR-060 K5 adım 5).

### Açık riskler
- **Hetzner kart çekimi her ay düşüyor** → her ay ~14'ünde elle ödeme [USER]; ödenmezse ~3 hafta sonra IP kilidi.
- Eski root anahtarı hâlâ geçerli ve `~/.ssh` anahtarı parolasız.
- Prod'a push yalnız `GIT_SSH_COMMAND="ssh -i ~/.ssh/restoran_pos_ed25519 -o IdentitiesOnly=yes" git push prod <sha>:refs/heads/main` ile geçiyor.

### TEK sonraki adım
- 24 Ara servisinde `edc255a` ile geçen ilk siparişleri `ops` ile doğrula; sonra "Bekleyen 2".

### [USER] işleri
- healthchecks.io'da `pos-backup` süresi 1 saat + 1 saat tolerans mı · garson telefonlarında `01a2a31f` teyidi · dükkân ziyareti · avukat + mali müşavir görüşmesi · Hetzner faturası her ay elle.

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
