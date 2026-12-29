# Restoran POS v5 — Context Anchor

> **İlhan için kullanım notu:** Bu dosyayı yeni Claude.ai sohbetlerinin başına yapıştır; Claude anında tutarlı davranış sergiler. Repo'dan veya telefonun git viewer'ından (GitHub app / Working Copy vb.) kopyalayabilirsin. **ŞİMDİ NEREDEYİZ (§2)** bölümü her Session kapanışında Claude Code tarafından güncellenir; diğer bölümler yalnız stratejik karar değişirse güncellenir.
>
> **Eski oturum kayıtları ve S119–S151 başlık notları:** [docs/archive/context-anchor-oturumlar.md](archive/context-anchor-oturumlar.md) (ADR-059).

## 1. Proje özeti

Restoran POS v5, İlhan'ın kendi restoranı (25 masalı, paket servisli pide/lokanta) için çalışan v3 POS'un kapsamını koruyarak cloud + web + mobil mimariye geçirilmesi. v3 Electron + SQLite monolit, değişim yeteneğini kaybetti; v4 "5-20 şubeli zincir" kapsamına büyüyünce iptal edildi. v5 hedefi (ADR-046, 2026-11-15): kendi restoranında canlıda kanıtlanmış POS'u, küçük/orta restoranların kendi kaydolup 15 gün deneyip abone olduğu **satılan bir ürüne** dönüştürmek; kendi restoranı ilk ve referans müşteri. *(Önceki hedef: 1 tenant başlangıç + 2-3 işletme ileride.)* Stack: Node 22 + Express 5, PostgreSQL 17, React 18 + Vite, React Native + Expo SDK 53+, Print Agent (Node.js Windows servisi), Socket.IO, JWT, zod, Hetzner Cloud Almanya. Monorepo: pnpm workspaces + Turborepo. Hedef süre: **23 hafta (5.5 ay) MVP** (Phase 0-5, charter Faz Roadmap), pilot + v3→v5 tam geçiş 2026 sonu.

## 2. Şimdi

> **Kural (ADR-059 K4):** Bu bölüm her oturum kapanışında **değiştirilir**; önceki hâli olduğu gibi [arşivin](archive/context-anchor-oturumlar.md) başına eklenir. Üstüne yeni yazı eklenmez. Hedef ≤ 80 satır.
> **Son güncelleme:** 2026-12-29 gece · Session 174 KAPANIŞI (Trendyol Go bağlandı, paneldeki menü programa uyarlandı, otomatik kabul açıldı) · Önceki hâl → [arşiv](archive/context-anchor-oturumlar.md)

### Aktif görev ve kapsam
- **Hedef (ürün sahibi):** PUSULA hızlı ve kaliteli tamamlansın; birbirine dokunmayan işler aynı anda yürür. Sıra ve önümüzdeki günler: [active-plan.md](../.claude/plans/active-plan.md).
- Canlı **`20261229T100858Z-e1d7c56`** (29 Ara 13:09, DB head `098`). Geri dönüş: `20261228T171847Z-6dcf100` (`deploy.md` §11.3). 🔴 `070143e`'den eskisine dönmeden §11 indirim notunu oku. Telefonlarda OTA `43a93d4f`: kodu okundu (29 Ara), ödeme türünü hiç ayrıştırmıyor, listeleri bozulmaz; yalnız platform siparişine özel uyarı metinleri eksik. Yeni OTA yine gönderilecek.
- **Canlıda açık:** "Verilerimi indir" · platform yönetim ekranı · **yemek platformu kapısı, yalnız Trendyol Go** (28 Ara 21:27). Dükkân bağlı ve doğrulanmış (satıcı 858753, mağaza 295927), bağlantı durumu **29 Ara 13:27'den beri Açık** (ürün sahibinin isteğiyle, telefon OTA'sından önce), **otomatik kabul Açık** (30 dk hazırlama). Yemeksepeti yolu 404.
- 🗓️ **Dükkân 31 Ara, 1 Oca ve 2 Oca KAPALI.** Trendyol panelinde 2 Ocak için haftalık **Cumartesi** kapatıldı: **3–8 Ocak arasında yeniden açılmalı** (11:30–19:00).
- **Kapalı:** silme süreci. `TENANT_DATA_RETENTION_DAYS` avukatın cevabı (S7 PR-8) gelmeden **yazılmaz**.

### Aktif dal / PR
- **Yayın bekleyen:** yok. #1042 (platform telefonu aranabilir) ve #1043 (Trendyol Go listesi 10 saniyede bir okunur; mig `098`, ADR-067 Amd6) 29 Ara'da canlıya alındı.
- `feat/adr-057-owner-approved-publish`: push'lu, PR yok; hukuki metinler kesinleşince.

### Bu oturumda tamamlanan (S174)
- **Yemeksepeti:** "Get Credentials" formu ve haber e-postası gönderildi (Direct onayı, kabul süresi, IP'ler, ücret soruldu). PGP anahtarı ürün sahibinin bilgisayarında. 24 saat önceden bakım bildirimi `deploy.md` §22.7.
- **Trendyol Go:** belge baştan okundu, deneme planı §22.8, kapı açıldı, dükkân bağlandı. İlk gerçek sipariş (kapıda nakit, porsiyonlu, satıcı indirimli) panelle birebir aynı düştü; müşteri iptali de geldi. Fiş ve satış yazılmadı ("Deneme").
- **Bulunan iki hata:** nginx kuralı *Yemek Platformları* ekranını 404'lüyordu (canlıda düzeltildi, #1041) · telefon "90 0212…" yazılıyordu (#1042).
- **Trendyol menüsü** panelde elle uyarlandı (28–29 Ara): ayrıntı "Onaylanan kararlar" S174 satırlarında.
- **Migros Yemek** araştırıldı: açık belge yok, program panelin "Pos Firması" listesine girmeli. Sade rapor ürün sahibinde.

### Son test / CI
- **İlk uçtan uca Trendyol Go siparişi (29 Ara, kapıda nakit, 1.347,50 TL) başarılı:** otomatik kabul ve iki fiş ~5 sn, fişler kâğıtta doğru, yola çıkış ve teslim Trendyol'a ilk denemede gitti, nakit doğru yazıldı.
- **Denenmedi:** elle kabul ve ret, internetten ödeme, platformun karşıladığı indirim · OTA gerçek telefonda · Yemeksepeti'nin hiçbir parçası · 100.000 siparişlik silme süresi sunucuda.
- 28 Ara yayınından sonraki ilk 3 siparişin 5 fişi `ops` ile hatasız görüldü; **kâğıttaki yazıya bakılmadı** (`ops` fiş içeriğini göremez). 29 Ara 13:09 yayınından sonraki 7 fiş de hatasız basıldı.
- Yerelde tek bilinen kırmızı: `catalog-guard` 075 testi, `pos_test`'te eski kayıt varsa.

### Onaylanan kararlar (yeniden sorma)
- **S6:** listede müşteri e-postası yok · yeni süre kalan günün üstüne, kilitliyse bugünden · ekrana yalnız ürün sahibi girer · 30 dk işlemsizlik / 8 saat. Ekranda ödeme geri alma yok, düzeltme `deploy.md` §20.6.
- **S7:** her silmeyi ürün sahibi onaylar · 30 ve 7 gün kala + kapanış günü haber · ödemeyenle ödeyip bırakan aynı süre · indirme düğmesi her zaman · indirmemiş müşteri bir kez aranır. Saklama süresi ayarı boşken **hiçbir şey silinmez**.
- **İmza:** sertifika ilk müşteriden önce; şahıs şirketiyse kendi adına.
- Sipariş ekranında her işlem Kaydet'i bekler · indirim ve iade kuralları (arşiv, S168) · yeşil + incelemesi onaylı paketler sorulmadan birleştirilir; **canlı yayın, sunucu ayarı, OTA ve mail her seferinde onay ister**.

- **ADR-067 (27 Ara):** elle onay yönetici ve kasiyerde, ayrıca bağlantı başına **otomatik kabul** · kişisel bilgi 30 gün · önce restoranın kendi kuryesi. Ciro komisyon düşülmeden, yanında "komisyon düşülmemiş" yazısıyla (28 Ara'da onaylandı). PR-8 ekran taslağı 28 Ara'da onaylandı.

- **28 Ara (S174):** Trendyol Go'da önce kendi kurye · anında haber (webhook) sonraya kaldı, liste 10 saniyede bir okunur · Trendyol panelinde kapıda **nakit** ürün sahibinin onayıyla açıldı, açık bırakıldı.
- **29 Ara (S174), Trendyol Go paneli:** fiyat = program fiyatı + %10 (porsiyon farkı dâhil; program değişince Trendyol kendiliğinden değişmez) · satışta yalnız lahmacun, pide, içecek · her gün 11:30–19:00 · minimum sepet Bölge 1 = 400 TL, Bölge 2 = 800, Bölge 3 ve 4 = 1.000 TL · çay, kahve, litrelik içecek, Küçük Ayran, Kavurmalı Pide ve Sucuklu Pide satılmaz · Flaş İndirim açık kalır · malzemeler yalnız açıklama metninde yazar, "Malzemeler" bölümü **boş** kalır (oraya girileni müşteri çıkarabilir) · şalgamda acılı/acısız seçimi **zorunlu** (kuruldu); pidelerde yumurtalı/yumurtasız seçimi de **zorunlu olacak** (29 Ara 00:26: seçenek kayıtları Trendyol'un onayını bekliyor, onaylanınca 11 pideye bağlanır; önce panelde Ürün → Opsiyonlar'a bak); hepsi ücretsiz · bütün etler dana.
- **Platform siparişi onay beklemesin:** normal paket gibi işlesin, mutfak ve kasa fişi kendiliğinden çıksın (ADR-067 K14; kod hazırdı, anahtar açıldı).

### Claude'un aldığı, ürün sahibinin değiştirebileceği kararlar
- İndirme dosyası (ADR-066 Amd 1): personel adı, silinmiş ürünler, kara liste girer; silinmiş müşteri ve adres girmez.
- Dosya indirilirken de şifre sorulur (ADR-066 Amd 2).

### Bekleyen (sırayla)
1. **Trendyol Go "Açık"** (`deploy.md` §22.8 adım 4): yayın → telefon OTA'sı (bir garsonun Android telefonuyla denenir) → iki gerçek sipariş (otomatik kabul açık). O güne kadar Trendyol siparişleri panelden elle onaylanır.
2. **Yemeksepeti:** cevap ve şifreli bilgiler. Çözme ürün sahibinin terminalinde, değerler sohbete yazılmaz (§22.1).
3. **S7 PR-8:** avukatın saklama süreleri; sonra ayar yazılır, silme açılır.
4. **OPS-9 imza** (sertifika [USER]) → **OPS-2b** yazıcı programının kendini güncellemesi.
5. **S5 kartla tahsilat** (ödeme kuruluşu [USER]).
6. **Sentry geçmiş taraması** [USER + Claude] · **osv kalanı:** xlsx (npm'de düzeltme yok), kysely 0.28, zod 4.
7. **4 Oca 2027 sır rotasyonu** · ADR-058 kademe 2 (Ocak) · parolalı yeni root anahtarı (ADR-060 K5 adım 5) · Şubat 2027 Play kod karartma eşiği.

### Açık riskler
- **Trendyol Go'da kabul süresi 7 dakika**, geçerse sipariş iptal olur (Trendyol'un 29 Ara e-postası; panelde 5 dakikalık sayaç görünmüştü). Programda kalan süre gösterilmiyor (`expiresAt` boş).
- **Trendyol iadeleri** programda görünmez, panelden 4 saat içinde cevaplanır.
- **Yemeksepeti Direct onayı** gelmezse kod çalışmaz (Indirect'te kabul adresi yok).
- `closure-notices.test.ts` "only after the first warning" testi ara sıra kırmızı verir (iki tarih ardışık hesaplanıyor). Düzeltilmedi.
- **Müşteriler ekranındaki "dışa aktar"** şifresiz kalır: ürün sahibi kararı, 27 Ara (yeniden sorma).
- `.env.example`'a şu adlar elle eklenmeli (Claude'a kapalı dosya): `PLATFORM_*` dördü, `TENANT_EXPORT_DIR` ve `deploy.md` §22.1'deki yemek platformu ayarları.
- **Hetzner kart çekimi her ay düşüyor** → her ay ~14'ünde elle ödeme [USER]. Eski root anahtarı hâlâ geçerli ve parolasız.
- Prod'a push yalnız `GIT_SSH_COMMAND="ssh -i ~/.ssh/restoran_pos_ed25519 -o IdentitiesOnly=yes" git push prod <sha>:refs/heads/main` ile geçiyor.
- **GitHub deposu herkese açık.** Satılan ürün için gizli yapılmalı mı: ürün sahibi kararı.

### TEK sonraki adım
- **İlk iş:** Trendyol panelinde yumurta seçeneklerinin onayına bak (29 Ara öğleden sonra hâlâ bekliyordu). Platform iyileştirmeleri `active-plan.md` P1–P8: ürün sahibi "başla" demeden kod yok.
- İnternetten ödenmiş bir Trendyol siparişi dene (`deploy.md` §22.8 adım 4); sonra telefon OTA'sı.
- **3–8 Ocak:** Trendyol panelinde Cumartesi yeniden açılır.
- Trendyol panelinde **yumurta seçimi** pidelere bağlanmış mı ve 9 fotoğraf onaylanmış mı bak; değilse tamamla.

### [USER] işleri
- Bir garsonun Android telefonu (OTA denemesi) · Trendyol Go'yu ara: kabul süresi, "statik IP" cümlesi, Uber geçişi (0850 210 75 55) · Migros'u ara (0850 319 29 29) · Yemeksepeti cevabı gelince haber ver · imza sertifikası belgeleri · avukat (saklama süresi, sözleşme) ve mali müşavir · ödeme kuruluşu başvurusu · dükkân ziyareti (yazıcı programı 0.0.8, arayan numara köprüsü) · her ay ~14'ünde Hetzner ödemesi.
- Rakip denemesi (kendi isteği): Adisyo ve SepetTakip'e aynı üç sipariş.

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
