# Restoran POS v5 — Context Anchor

> **İlhan için kullanım notu:** Bu dosyayı yeni Claude.ai sohbetlerinin başına yapıştır; Claude anında tutarlı davranış sergiler. Repo'dan veya telefonun git viewer'ından (GitHub app / Working Copy vb.) kopyalayabilirsin. **ŞİMDİ NEREDEYİZ (§2)** bölümü her Session kapanışında Claude Code tarafından güncellenir; diğer bölümler yalnız stratejik karar değişirse güncellenir.
>
> **Eski oturum kayıtları ve S119–S151 başlık notları:** [docs/archive/context-anchor-oturumlar.md](archive/context-anchor-oturumlar.md) (ADR-059).

## 1. Proje özeti

Restoran POS v5, İlhan'ın kendi restoranı (25 masalı, paket servisli pide/lokanta) için çalışan v3 POS'un kapsamını koruyarak cloud + web + mobil mimariye geçirilmesi. v3 Electron + SQLite monolit, değişim yeteneğini kaybetti; v4 "5-20 şubeli zincir" kapsamına büyüyünce iptal edildi. v5 hedefi (ADR-046, 2026-11-15): kendi restoranında canlıda kanıtlanmış POS'u, küçük/orta restoranların kendi kaydolup 15 gün deneyip abone olduğu **satılan bir ürüne** dönüştürmek; kendi restoranı ilk ve referans müşteri. *(Önceki hedef: 1 tenant başlangıç + 2-3 işletme ileride.)* Stack: Node 22 + Express 5, PostgreSQL 17, React 18 + Vite, React Native + Expo SDK 53+, Print Agent (Node.js Windows servisi), Socket.IO, JWT, zod, Hetzner Cloud Almanya. Monorepo: pnpm workspaces + Turborepo. Hedef süre: **23 hafta (5.5 ay) MVP** (Phase 0-5, charter Faz Roadmap), pilot + v3→v5 tam geçiş 2026 sonu.

## 2. Şimdi

> **Kural (ADR-059 K4):** Bu bölüm her oturum kapanışında **değiştirilir**; önceki hâli olduğu gibi [arşivin](archive/context-anchor-oturumlar.md) başına eklenir. Üstüne yeni yazı eklenmez. Hedef ≤ 80 satır.
> **Son güncelleme:** 2027-01-02 · Session 178 (canlı yedek tatbikatı, *Platformda Satış* canlıda) · Önceki hâl → [arşiv](archive/context-anchor-oturumlar.md)

### Aktif görev ve kapsam
- **Hedef (ürün sahibi):** PUSULA hızlı ve kaliteli tamamlansın; birbirine dokunmayan işler aynı anda yürür. 30 Ara talebi: kalan işler **5'li paketlerle** biter (paket 1–9), sırası ve önümüzdeki günler: [active-plan.md](../.claude/plans/active-plan.md).
- Canlı **`20270102T102606Z-9e8df66`** (2 Oca 13:26, DB head `102`). Geri dönüş: `20261230T180924Z-5b4cec6` (`deploy.md` §11.3; önce §22.9 ve §22.10'daki sorgular). 🔴 `070143e`'den eskisine dönmeden §11 indirim notunu oku.
- Telefonlarda OTA **`204cafd0`** (30 Ara 13:07, `76d1b782`; telefonda görünen kimlik `01a2c66a`): platform siparişinde ekran kilidi (`48455502`, 12:37) + bağlantı şeridi yerine sağ altta kırmızı/yeşil ağ işareti (#1058). Garsonun Android telefonunda denendi; mavinin kaldırılması denemeden sonra yapıldı. Geri alma: önceki grup `48455502`.
- **Canlıda açık:** "Verilerimi indir" · platform yönetim ekranı · **Trendyol Go** (satıcı 858753, mağaza 295927): bağlantı **29 Ara 13:27'den beri Açık**, otomatik kabul açık (30 dk). Yemeksepeti yolu 404.
- 🗓️ **Dükkân 31 Ara, 1 Oca ve 2 Oca KAPALI.** Trendyol panelinde haftalık **Cumartesi 3–8 Ocak arasında yeniden açılmalı** (11:30–19:00).
- **Kapalı:** silme süreci. `TENANT_DATA_RETENTION_DAYS` avukatın cevabı (S7 PR-8) gelmeden **yazılmaz**.

### Aktif dal / PR
- **Canlıda (30 Ara 21:10):** #1061 (teslimde alınan para sorulur, platform alacağından iade; mig 100, ADR-067 Amd9) · #1062 (kurye fişinde büyük numara yok, ADR-004 Amd18). Kâğıtta ve kasada henüz denenmedi. 
- **Canlıda (2 Oca 13:26):** #1063 (P6, bağlantı kopunca dükkânı kapatma, mig 101; ayar **kapalı**, ilk deneme `deploy.md` §22.9) · #1066 (P7, *Platformda Satış*: tükenen ürün + ara verme, mig 102; ilk deneme §22.10). **İkisi de gerçek Trendyol'la denenmedi.**
- **Canlı yedek tatbikatı 2 Oca'da geçti** (#1065). IONOS'taki ikinci dış kopya (ADR-051 K3) **kurulu değil** [USER].
- 🔴 **Mutfak yazıcısı 30 Ara akşamı 18:27–19:43 arasında beş fişi basmadı (`TCP timeout`);** kablo 21 Ara'da değişmişti, nedeni bilinmiyor.
- **Canlıda (30 Ara 14:40):** #1052 (platform siparişinde ekran kilidi) · #1054 (tek ürün iptali uyarısı, mig 099) · #1055 (Yemeksepeti'nde tek indirim satırı) · #1059 (kısa ve az siyahlı **kurye fişi**; paketin **mutfak fişi 29 Ara öncesi hâline döndü**, ADR-004 Amd17).
- **#1053 TASLAK** (eski ortak köprü anahtarının kaldırılması, ADR-052 PR-5): kod ve inceleme tamam. ⛔ Birleştirilmeden önce canlıda root ile 7 günlük `legacy_token` sayacı ölçülür (`deploy.md` §12.5 f, PR'daki hâli); sıfır değilse beklenir. `main`'e girerse sıradaki yayınla iner.
- `feat/adr-057-owner-approved-publish`: push'lu, PR yok; hukuki metinler kesinleşince.

### Bu oturumda tamamlanan (S176)
- **Yayın 29 Ara 22:06** (#1049): Trendyol siparişinde 7 dakikalık geri sayım.
- Yemeksepeti'nin cevabı işlendi (#1051), soruları cevaplayan posta 29 Ara 22:10'da gitti.
- **Paket 1:** beş işin kodu bitti (yukarıdaki dört PR + Yemeksepeti anket taslağı). İncelemeler onaylı, bulguları düzeltildi.
- Yerelde yedekten geri yükleme denemesi (#1050).

### Son test / CI
- #1052, #1054 ve #1055 birleşme anında `ci` + Playwright yeşil.
- **Denenmedi:** paket 1'in kasa ekranları gerçek dükkânda (telefondaki kilit 30 Ara'da denendi) · yeni fiş düzeni (#1047) **kâğıtta** · geri sayım gerçek siparişte · internetten ödenmiş platform siparişi · elle kabul ve ret · iptal · platformun karşıladığı indirim · yeni telefon sürümü iPhone'da · Yemeksepeti'nin hiçbir parçası · 100.000 siparişlik silme süresi sunucuda.
- Yerelde tek bilinen kırmızı: `catalog-guard` 075 testi, `pos_test`'te eski kayıt varsa. Yeni worktree'de önce `shared-types` derlenir.

### Onaylanan kararlar (yeniden sorma)
- **S6:** listede müşteri e-postası yok · yeni süre kalan günün üstüne, kilitliyse bugünden · ekrana yalnız ürün sahibi girer · 30 dk işlemsizlik / 8 saat. Ekranda ödeme geri alma yok, düzeltme `deploy.md` §20.6.
- **S7:** her silmeyi ürün sahibi onaylar · 30 ve 7 gün kala + kapanış günü haber · ödemeyenle ödeyip bırakan aynı süre · indirme düğmesi her zaman · indirmemiş müşteri bir kez aranır. Saklama süresi ayarı boşken **hiçbir şey silinmez**.
- **İmza:** sertifika ilk müşteriden önce; şahıs şirketiyse kendi adına.
- Sipariş ekranında her işlem Kaydet'i bekler · indirim ve iade kuralları (arşiv, S168) · yeşil + incelemesi onaylı paketler sorulmadan birleştirilir; **canlı yayın, sunucu ayarı, OTA ve mail her seferinde onay ister**.

- **ADR-067 (27 Ara):** elle onay yönetici ve kasiyerde, ayrıca bağlantı başına **otomatik kabul** · kişisel bilgi 30 gün · önce restoranın kendi kuryesi. Ciro komisyon düşülmeden, yanında "komisyon düşülmemiş" yazısıyla (28 Ara'da onaylandı). PR-8 ekran taslağı 28 Ara'da onaylandı.

- **28 Ara (S174):** Trendyol Go'da önce kendi kurye · anında haber (webhook) sonraya kaldı, liste 10 saniyede bir okunur · Trendyol panelinde kapıda **nakit** ürün sahibinin onayıyla açıldı, açık bırakıldı.
- **29 Ara (S174), Trendyol Go paneli:** fiyat = program fiyatı + %10 (porsiyon farkı dâhil; program değişince Trendyol kendiliğinden değişmez) · satışta yalnız lahmacun, pide, içecek · her gün 11:30–19:00 · minimum sepet Bölge 1 = 400 TL, Bölge 2 = 800, Bölge 3 ve 4 = 1.000 TL · çay, kahve, litrelik içecek, Küçük Ayran, Kavurmalı Pide ve Sucuklu Pide satılmaz · Flaş İndirim açık kalır · malzemeler yalnız açıklama metninde yazar, "Malzemeler" bölümü **boş** kalır (oraya girileni müşteri çıkarabilir) · şalgamda acılı/acısız seçimi **zorunlu** (kuruldu); pidelerde yumurtalı/yumurtasız seçimi de **zorunlu olacak** (29 Ara 00:26: seçenek kayıtları Trendyol'un onayını bekliyor, onaylanınca 11 pideye bağlanır; önce panelde Ürün → Opsiyonlar'a bak); hepsi ücretsiz · bütün etler dana.
- **Platform siparişi onay beklemesin:** normal paket gibi işlesin, mutfak ve kasa fişi kendiliğinden çıksın (ADR-067 K14; kod hazırdı, anahtar açıldı).
- **29 Ara (S175):** platform siparişine ürün eklenmez, ek ürün ayrı paket olur · eski fişin hiçbir bilgisi fişten çıkarılmaz · bisiklet bütün paket fişlerinde · logo yok, platformun adı yazılır · Trendyol test hesabı şimdilik istenmedi · P1–P9 için "başla" 30 Ara'da verildi.

### Claude'un aldığı, ürün sahibinin değiştirebileceği kararlar
- İndirme dosyası (ADR-066 Amd 1): personel adı, silinmiş ürünler, kara liste girer; silinmiş müşteri ve adres girmez.
- Dosya indirilirken de şifre sorulur (ADR-066 Amd 2).

### Bekleyen (sırayla)
0. **Paket 2** (P2, P3, P6, P7, K6.2). Ürün sahibinin 30 Ara istekleri kapsam kararı bekler: telefonda yeni sipariş sesi, telefondan kabul/ret, kurye uygulaması.
1. ✅ Telefon OTA'sı gönderildi (30 Ara, `204cafd0`). Kalan: garsonların telefonunda inip inmediğine bakmak (Ayarlar'ın altı `01a2c66a` göstermeli).
2. **İnternetten ödenmiş Trendyol siparişi:** fişte ÖDENDİ, tutar "Platform alacağı" (`deploy.md` §22.8 adım 4).
3. **Trendyol paneli:** yumurta seçeneklerinin dört kaydı ve 9 fotoğraf 29 Ara 16:58'de hâlâ onay bekliyordu. Onaylanınca satıştaki 10 pideye zorunlu, ücretsiz "Yumurta Seçimi" eklenir.
4. **Yemeksepeti:** sıra onlarda (30 Ara 10:00'a kadar yalnız otomatik yanıt). **Gönderilmeyi bekleyen düzeltme postası Gmail'de taslak** (yedeklerin yeri yanlış yazılmıştı), ürün sahibinin onayı gerekir. Anket taslağında 12 sarı yer ürün sahibini bekliyor (depoda değil). **Taahhütname imzalanmaz**, avukat görür; indirim gösteriminin iki sorusu da ona (ADR-067 Amd8 notu). Şifre ve sır yalnız ürün sahibinin şifreli dosyasında.
5. **Paketler 2–9:** plan. P6 ve P7'de Trendyol'un dükkân ve ürün açma/kapama uçları var, Yemeksepeti'nde ayrıca açtırılır.
6. **S7 PR-8:** avukatın saklama süreleri; sonra ayar yazılır, silme açılır.
7. **OPS-9 imza** (sertifika [USER]) → **OPS-2b** yazıcı programının kendini güncellemesi · **S5 kartla tahsilat** (ödeme kuruluşu [USER]).
8. **Sentry geçmiş taraması** [USER + Claude] · **osv kalanı:** xlsx, kysely 0.28, zod 4.
9. **4 Oca 2027 sır rotasyonu** · ADR-058 kademe 2 (Ocak) · parolalı yeni root anahtarı (ADR-060 K5 adım 5) · Şubat 2027 Play kod karartma eşiği.

### Açık riskler
- **Trendyol Go'da kabul süresi 7 dakika**, geçerse sipariş iptal olur (Trendyol'un e-postası). Yazıcı bağlı değilse otomatik kabul durur ve sipariş elle cevap bekler. Kalan süre 29 Ara 22:06'dan beri yazılıyor (ADR-067 Amd7); ekranda gerçek siparişle görülmedi.
- **Panelden ya da tabletten onaylanan sipariş programa girmez**, fişi çıkmaz (`HANDLED_ELSEWHERE`). Panelden yapılan **tek ürün iptalinin** uyarısı canlıda (#1054), gerçek siparişte görülmedi; adisyon ve fiş tutarı kendiliğinden değişmez.
- **Trendyol iadeleri** programda görünmez, panelden 4 saat içinde cevaplanır. Kapıda ödenmiş siparişte platform hesabından düşen iade kaydedilemez (P3).
- **Eşlenmemiş platform ürünü** "En çok satanlar" ve kategori raporunda yoktur; canlıda eşleme sayısı 0.
- **Yemeksepeti Direct onayı** gelmezse kod çalışmaz (Indirect'te kabul adresi yok).
- **Kasa yazıcısı:** siyah şeritteki beyaz çizgiler fotoğrafta görüldü; şerit kalktı (#1059), kafa yine temizlenmeli.
- **Arayan numara aralıklı kaçıyor** (30 Ara ~12:40'ta bir arama sunucuya hiç ulaşmadı; 12:43'teki ulaştı). Dükkân PC'sindeki `C:\restoran-pos\caller-bridge\logs` okunmalı; bekleyen köprü sürümü kurulmadı.
- **Yemeksepeti 30 Ara'da cevap verdi:** sertifika, tatbikat ve sızma testi için geçiş süresi yok, Almanya için yazılı onay verilmedi; Direct Flow ve chain code cevapsız. Taahhütname imzalanmaz.
- `closure-notices.test.ts` "only after the first warning" testi ara sıra kırmızı verir. Düzeltilmedi.
- **Müşteriler ekranındaki "dışa aktar"** şifresiz kalır: ürün sahibi kararı, 27 Ara (yeniden sorma).
- `.env.example`'a şu adlar elle eklenmeli (Claude'a kapalı dosya): `PLATFORM_*` dördü, `TENANT_EXPORT_DIR` ve `deploy.md` §22.1'deki yemek platformu ayarları.
- **Hetzner kart çekimi her ay düşüyor** → her ay ~14'ünde elle ödeme [USER]. Eski root anahtarı hâlâ geçerli ve parolasız.
- Prod'a push yalnız `GIT_SSH_COMMAND="ssh -i ~/.ssh/restoran_pos_ed25519 -o IdentitiesOnly=yes" git push prod <sha>:refs/heads/main` ile geçiyor.
- **GitHub deposu herkese açık.** Satılan ürün için gizli yapılmalı mı: ürün sahibi kararı.

### TEK sonraki adım
- P7 (*Platformda Satış*) ekranı geri alındı; yeniden ele alınmadan önce ADR-067 Amd11 notu okunur.
- 30 Ara 14:40'tan sonraki **ilk paket siparişinin iki fişini** doğrula (kurye: yeni düzen, mutfak: eski düzen). Sonra ürün sahibine sor: Yemeksepeti'ne düzeltme postası gitsin mi.

### [USER] işleri
- 29 Ara 18:23 paketinin iki fişinin fotoğrafı · geri sayımın 7 dakikadan başlayıp başlamadığı.
- Trendyol panelinde **IBAN doğrulaması** · yumurta kayıtları için 0850 210 75 55 · *Yemek Platformları → Ürünleri Eşle* · kasa yazıcısının kafasını sil.
- Taahhütnameyi ve saklama süresini avukata sor · ürün için firma ve fatura konusunu mali müşavire sor · imza sertifikası belgeleri · ödeme kuruluşu başvurusu · Migros'u ara (0850 319 29 29) · dükkân ziyareti (yazıcı programı 0.0.8, arayan numara köprüsü) · her ay ~14'ünde Hetzner ödemesi.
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
