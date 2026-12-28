# Restoran POS v5 — Context Anchor

> **İlhan için kullanım notu:** Bu dosyayı yeni Claude.ai sohbetlerinin başına yapıştır; Claude anında tutarlı davranış sergiler. Repo'dan veya telefonun git viewer'ından (GitHub app / Working Copy vb.) kopyalayabilirsin. **ŞİMDİ NEREDEYİZ (§2)** bölümü her Session kapanışında Claude Code tarafından güncellenir; diğer bölümler yalnız stratejik karar değişirse güncellenir.
>
> **Eski oturum kayıtları ve S119–S151 başlık notları:** [docs/archive/context-anchor-oturumlar.md](archive/context-anchor-oturumlar.md) (ADR-059).

## 1. Proje özeti

Restoran POS v5, İlhan'ın kendi restoranı (25 masalı, paket servisli pide/lokanta) için çalışan v3 POS'un kapsamını koruyarak cloud + web + mobil mimariye geçirilmesi. v3 Electron + SQLite monolit, değişim yeteneğini kaybetti; v4 "5-20 şubeli zincir" kapsamına büyüyünce iptal edildi. v5 hedefi (ADR-046, 2026-11-15): kendi restoranında canlıda kanıtlanmış POS'u, küçük/orta restoranların kendi kaydolup 15 gün deneyip abone olduğu **satılan bir ürüne** dönüştürmek; kendi restoranı ilk ve referans müşteri. *(Önceki hedef: 1 tenant başlangıç + 2-3 işletme ileride.)* Stack: Node 22 + Express 5, PostgreSQL 17, React 18 + Vite, React Native + Expo SDK 53+, Print Agent (Node.js Windows servisi), Socket.IO, JWT, zod, Hetzner Cloud Almanya. Monorepo: pnpm workspaces + Turborepo. Hedef süre: **23 hafta (5.5 ay) MVP** (Phase 0-5, charter Faz Roadmap), pilot + v3→v5 tam geçiş 2026 sonu.

## 2. Şimdi

> **Kural (ADR-059 K4):** Bu bölüm her oturum kapanışında **değiştirilir**; önceki hâli olduğu gibi [arşivin](archive/context-anchor-oturumlar.md) başına eklenir. Üstüne yeni yazı eklenmez. Hedef ≤ 80 satır.
> **Son güncelleme:** 2026-12-28 akşam · Session 173 KAPANIŞI (yemek platformlarının kodu bitti ve **canlıya alındı**, kapı kapalı) · Önceki hâl → [arşiv](archive/context-anchor-oturumlar.md)

### Aktif görev ve kapsam
- **Hedef (ürün sahibi):** PUSULA hızlı ve kaliteli tamamlansın. 26 Ara: "günde 1 iş çok az" → birbirine dokunmayan işler **aynı anda** yürür. Sıra ve bitiş ölçütü: [active-plan.md](../.claude/plans/active-plan.md).
- Canlı **`20261228T171847Z-6dcf100`** (28 Ara 20:2x, DB head `097`). Geri dönüş: `20261227T160321Z-b637539` (`deploy.md` §11.3'teki 093–097 alarmları beklenir; kapı hiç açılmadığı için platform siparişi yoktur). 🔴 `070143e`'den eskisine dönmeden §11 indirim notunu oku. Telefonlarda OTA `43a93d4f`; bu yayında OTA gönderilmedi: telefonun yeni ödeme türünü ve hata metinlerini tanıması için (ADR-067 K12.2) kapı açılmadan ÖNCE gönderilmeli.
- **Canlıda açık:** "Verilerimi indir" · platform yönetim ekranı `yonetim.restoranpos.org`. `protected_tenants`: `dilan-pide` + `demo` (değiştirilemez).
- **Kapalı:** silme süreci. `TENANT_DATA_RETENTION_DAYS` avukatın cevabı (S7 PR-8) gelmeden **yazılmaz**.

### Aktif dal / PR
- **ADR-067 yemek platformları (Accepted 27 Ara): kod kısmı bitti.** #1026–#1032 (tasarım, PR-1…5) ve **PR-7 #1033 → PR-6 #1034 → PR-8 #1035** (mig 092–097). Hepsi birleşti ve **canlıda**, kapı (`DELIVERY_PLATFORMS_ENABLED`) kapalı. Kalan: **PR-9** gerçek siparişle deneme [USER: Yemeksepeti başvurusu].
- `feat/adr-057-owner-approved-publish`: push'lu, PR yok; hukuki metinler kesinleşince.

### Bu oturumda tamamlanan (S173)
- **PR-7 (#1033):** Trendyol Go listesi dakikada bir, Yemeksepeti iptal listesi 5 dakikada bir okunur; platform kuryesi paketi ilerletir; kişisel bilgi 30 günde silinir (mig `097`).
- **PR-6 (#1034):** "Platform alacağı" satırı, ciro kartında "komisyon düşülmemiş"; fişte platform adı + kod ve ÖDENDİ / KAPIDA NAKİT; indirme dosyasında "Platform siparişleri".
- **PR-8 (#1035):** ürün eşleme (ada göre öneri, zorunlu değil) ve müşteri bilgisini sipariş koduyla erken silme.
- Rakip araştırması (fiş, logo, eşleme, yönetim): `docs/research/yemek-platformlari.md` son bölüm. Logo kullanılmaz, platformun adı yazılır.

### Son test / CI
- PR-6…8 yerelde: etkilenen API, web ve paket testleri yeşil. Yerelde tek bilinen kırmızı: `catalog-guard` 075 testi, `pos_test`'teki eski kayıtlardan (temiz veritabanında yeşil).
- **Denenmedi:** gerçek platformla hiçbir şey (PR-9) · platform fişi kâğıtta (yalnız ekranda çizdirildi) · geri dönüş betikleri sunucuda · 100.000 siparişlik silme süresi sunucuda · OTA gerçek telefonda.
- **28 Ara, canlıda `ops` ile:** 27 Ara 19:03 yayınından sonraki ilk 6 siparişin 9 fişi ilk denemede basıldı, tutarlar tutuyor.

### Onaylanan kararlar (yeniden sorma)
- **S6:** listede müşteri e-postası yok · yeni süre kalan günün üstüne, kilitliyse bugünden · ekrana yalnız ürün sahibi girer · 30 dk işlemsizlik / 8 saat. Ekranda ödeme geri alma yok, düzeltme `deploy.md` §20.6.
- **S7:** her silmeyi ürün sahibi onaylar · 30 ve 7 gün kala + kapanış günü haber · ödemeyenle ödeyip bırakan aynı süre · indirme düğmesi her zaman · indirmemiş müşteri bir kez aranır. Saklama süresi ayarı boşken **hiçbir şey silinmez**.
- **İmza:** sertifika ilk müşteriden önce; şahıs şirketiyse kendi adına.
- Sipariş ekranında her işlem Kaydet'i bekler · indirim ve iade kuralları (arşiv, S168) · yeşil + incelemesi onaylı paketler sorulmadan birleştirilir; **canlı yayın, sunucu ayarı, OTA ve mail her seferinde onay ister**.

- **ADR-067 (27 Ara):** elle onay yönetici ve kasiyerde, ayrıca bağlantı başına **otomatik kabul** · kişisel bilgi 30 gün · önce restoranın kendi kuryesi. Ciro komisyon düşülmeden, yanında "komisyon düşülmemiş" yazısıyla (28 Ara'da onaylandı). PR-8 ekran taslağı 28 Ara'da onaylandı.

### Claude'un aldığı, ürün sahibinin değiştirebileceği kararlar
- İndirme dosyası (ADR-066 Amd 1): personel adı, silinmiş ürünler, kara liste girer; silinmiş müşteri ve adres girmez.
- Dosya indirilirken de şifre sorulur (ADR-066 Amd 2).

### Bekleyen (sırayla)
1. **S7 PR-8:** avukatın saklama süreleri; sonra ayar yazılır, silme açılır.
2. **OPS-9 imza** (sertifika [USER]) → **OPS-2b** yazıcı programının kendini güncellemesi.
3. **S5 kartla tahsilat** (ödeme kuruluşu [USER]) · **yemek platformlarının canlı denemesi** (kod hazır; Yemeksepeti yazışması `pos-tr-support@deliveryhero.com`, "Tümünü yanıtla").
4. **Sentry geçmiş taraması** [USER + Claude] · **osv kalanı:** xlsx (npm'de düzeltme yok), kysely 0.28, zod 4.
5. **4 Oca 2027 sır rotasyonu** · ADR-058 kademe 2 (Ocak) · parolalı yeni root anahtarı (ADR-060 K5 adım 5) · Şubat 2027 Play kod karartma eşiği.

### Açık riskler
- **Canlı nginx, `location ^~ /api/platform`:** harfe bakıyor, `/api/PLATFORM/…` ilk katı aşıyor (27 Ara'da ölçüldü). Uygulamanın tam `Host` denetimi isteği yine 404'lüyor, yani açık değil; bir sonraki sunucu işinde `~* ^/api/platform` yapılmalı (`deploy.md` §20).
- `closure-notices.test.ts` "only after the first warning" testi ara sıra kırmızı verir: iki tarih ardışık hesaplanıyor, araya 1 ms girerse 30 gün kuralı tutmuyor. Düzeltilmedi.
- **Müşteriler ekranındaki "dışa aktar"** şifresiz kalır: ürün sahibi kararı, 27 Ara (yeniden sorma). Açık kalmış yönetici oturumu riski bilinerek kabul edildi.
- `.env.example`'a şu adlar elle eklenmeli (Claude'a kapalı dosya): `PLATFORM_ENABLED`, `PLATFORM_ORIGIN`, `PLATFORM_DATABASE_URL`, `PLATFORM_TOTP_KEY`, `TENANT_EXPORT_DIR`; ADR-067: `DELIVERY_PLATFORMS_ENABLED`, `YEMEKSEPETI_WEBHOOK_SECRET`, `YEMEKSEPETI_CALLBACK_HOSTS`, `YEMEKSEPETI_API_URL`, `YEMEKSEPETI_USERNAME`, `YEMEKSEPETI_PASSWORD`, `YEMEKSEPETI_CHAIN_CODE`, `TRENDYOL_GO_WEBHOOK_SECRET`, `TRENDYOL_GO_API_URL`, `TRENDYOL_GO_EXECUTOR_EMAIL`, `DELIVERY_CREDENTIALS_KEY` (anlamları `deploy.md` §22).
- **Hetzner kart çekimi her ay düşüyor** → her ay ~14'ünde elle ödeme [USER]. Eski root anahtarı hâlâ geçerli ve parolasız.
- Prod'a push yalnız `GIT_SSH_COMMAND="ssh -i ~/.ssh/restoran_pos_ed25519 -o IdentitiesOnly=yes" git push prod <sha>:refs/heads/main` ile geçiyor.
- **GitHub deposu herkese açık** (27 Ara'da görüldü). Satılan ürün için gizli yapılmalı mı: ürün sahibi kararı. Gizli depoda ücretsiz test süresi sınırlıdır.

### TEK sonraki adım
- **İlk iş:** yayından sonraki ilk siparişlerin fişlerini `ops` ile doğrula (paket ve mutfak fişi şablonu değişti; platform dışı fişin çizimi birebir aynı olmalı). Yayından hemen sonra yazıcılar bağlıydı ve hata yoktu, ama yeni sürümde henüz hiç sipariş girilmedi.
- Sonra ürün sahibinin seçeceği yeni iş. Dışarıyı beklemeyen kod işi az: osv kalanı, küçük denetim bulguları, `docs/research/yemek-platformlari.md` sonundaki üç aday fikir (kapsam kararı ister).
- **PR-9** (gerçek siparişle deneme) Yemeksepeti bilgileri gelince: önce telefon OTA'sı, `deploy.md` §22 ayarları, sonra kapı.

### [USER] işleri
- **rakip denemesi (kendi isteği, 28 Ara):** Adisyo ve SepetTakip'i dükkânın platform hesabına bağlayıp telefondan üç sipariş (kartla ödenmiş ve notlu, kapıda nakit, sonradan iptal); ekran ve fiş görüntüleri · telefonlarda uygulamayı iki kez kapatıp aç · imza sertifikası için belgeler (kimlik, kimlikle fotoğraf, e-Devlet yerleşim belgesi, fatura) · Yemeksepeti "Get Credentials" başvurusu (PGP anahtarı gerekir; PR-9'dan önce) · Trendyol Go cevabı gelince haber ver, Migros'u ara (0850 319 29 29) · avukat (saklama süresi dâhil; sorular ADR-066'nın sonunda) ve mali müşavir (fişte indirim satırı) · ödeme kuruluşu başvurusu · indirimli fişe kâğıtta bak · iki adımlı girişi gerçek kutuyla dene · dükkân ziyareti (ajan 0.0.8 + köprü → sonra `PRINT_AGENT_EXPECTED_VERSION=0.0.8`) · Hetzner faturası her ay elle.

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
