# Restoran POS v5 — Context Anchor

> **İlhan için kullanım notu:** Bu dosyayı yeni Claude.ai sohbetlerinin başına yapıştır; Claude anında tutarlı davranış sergiler. Repo'dan veya telefonun git viewer'ından (GitHub app / Working Copy vb.) kopyalayabilirsin. **ŞİMDİ NEREDEYİZ (§2)** bölümü her Session kapanışında Claude Code tarafından güncellenir; diğer bölümler yalnız stratejik karar değişirse güncellenir.
>
> **Eski oturum kayıtları ve S119–S151 başlık notları:** [docs/archive/context-anchor-oturumlar.md](archive/context-anchor-oturumlar.md) (ADR-059).

## 1. Proje özeti

Restoran POS v5, İlhan'ın kendi restoranı (25 masalı, paket servisli pide/lokanta) için çalışan v3 POS'un kapsamını koruyarak cloud + web + mobil mimariye geçirilmesi. v3 Electron + SQLite monolit, değişim yeteneğini kaybetti; v4 "5-20 şubeli zincir" kapsamına büyüyünce iptal edildi. v5 hedefi (ADR-046, 2026-11-15): kendi restoranında canlıda kanıtlanmış POS'u, küçük/orta restoranların kendi kaydolup 15 gün deneyip abone olduğu **satılan bir ürüne** dönüştürmek; kendi restoranı ilk ve referans müşteri. *(Önceki hedef: 1 tenant başlangıç + 2-3 işletme ileride.)* Stack: Node 22 + Express 5, PostgreSQL 17, React 18 + Vite, React Native + Expo SDK 53+, Print Agent (Node.js Windows servisi), Socket.IO, JWT, zod, Hetzner Cloud Almanya. Monorepo: pnpm workspaces + Turborepo. Hedef süre: **23 hafta (5.5 ay) MVP** (Phase 0-5, charter Faz Roadmap), pilot + v3→v5 tam geçiş 2026 sonu.

## 2. Şimdi

> **Kural (ADR-059 K4):** Bu bölüm her oturum kapanışında **değiştirilir**; önceki hâli olduğu gibi [arşivin](archive/context-anchor-oturumlar.md) başına eklenir. Üstüne yeni yazı eklenmez. Hedef ≤ 80 satır.
> **Son güncelleme:** 2026-12-18 · Session 161 KAPANIŞI (8–18 Ara: yasal metin teslimi, Codex bağımsız denetimi, 5 düzeltme canlıda + OTA) · Session 160 ve öncesi → [arşiv](archive/context-anchor-oturumlar.md)

### Aktif görev ve kapsam
- **Session 161 KAPANDI.** Canlı `20261218T070850Z-ddfec52` (18 Ara 10:08 TR, `--servis-icinde`, ürün sahibi kararı, migration yok, DB head `080`); smoke 8 sn, hata 0, 3 ajan bağlı. Mobil OTA `production` grup `29882cba` (18 Ara; #915 + #917 + bekleyen ADR-053 PR-5b); kanal→branch bağlı; **cihazda "güncelleme <id>" satırı henüz görülmedi**.
- **Codex bağımsız denetimi (ürün sahibi talebi):** Codex masaüstü uygulaması salt-okunur profil `denetim` + Windows sandbox `mxc` + temiz kopya `D:\restoran-pos-v5-denetim` (504097b) ile 16 rapor üretti → `D:\restoran-pos-denetim-raporlari\` (**depo DIŞI — depo PUBLIC, bulgular düzeltilmeden depoya girmez**). Nihai: 245 bulgu (80 Y / 144 O / 21 D). Claude 80 Yüksek'i doğruladı → `claude-degerlendirme/OZET-yuksek-oncelik.md` (36 doğrulandı, 34 kısmen, 7 bilinçli, 1 yanlış alarm N-18; gerçekten Yüksek 5).
- **Düzeltilip canlıya alınanlar:** #913 adisyon ön-gösterim toplamı (₺890) · #914 N-35 ürün kategorisi + N-31 aramada tümünü seç · #915 N-38 mobil tekrar dene · #916 N-58 CI `pos_test` (saklama alarmı 17 testi artık koşuyor) + N-63 kurulum README · #917 N-03 tek anahtar tek kalem (ADR-013 Amd 7) + N-10 paket ödemesi yalnız teslimde (ADR-017 Amd 4, 409 `TAKEAWAY_PAYMENT_AT_DELIVERY_ONLY`).
- **Yasal metinler (8 Ara):** terms/privacy taslakları + 5 rapor ürün sahibine teslim (yayımlanmadı). `feat/adr-057-owner-approved-publish` dalı push'lu, **PR açılmadı** (`legal-publish --owner-approved-without-lawyer`, ADR-057 Amd 2026-12-08).

### Aktif dal / PR
- `docs/anchor-s161-close` — bu güncelleme (yalnız belge).
- `feat/adr-057-owner-approved-publish` — push'lu, PR yok; metinler kesinleşince aynı dala.

### Son test / CI
- `main` = `ddfec52` (#917) — tüm kontroller yeşil. Yerelde tam API suite hâlâ asılı kalıyor → değişen dosyalar + bekçiler `pos_test`'te tek tek.

### Onaylanan kararlar
- 2026-12-15 · Paket ödemesi **yalnız teslimde** (ADR-017 Amd 4); ADR-013 Amd 7 Accepted ("Onaylıyorum").
- 2026-12-18 · **58 eski "teslimden önce ödendi" paket satırına DOKUNULMAZ** (2026-08-08…12-10; memory `project_takeaway_paid_before_delivery_rows`).
- 2026-12-18 · Yayın servis saatinde ("şimdi al").

### Bekleyen (sırayla)
1. **OTA cihaz teyidi:** bir garson telefonunda Ayarlar altı "Sürüm 1.0.0 · güncelleme …" satırı.
2. **Denetim kalanı:** N-10/N-03 dışındaki orta boy Yüksek'ler (N-14 iptal kalemi `sent`'e dönmesi, N-15 paket iptal kuralı, N-54 gece yarısı ödeme geri alma, N-60 yayın betiği hata yutma, N-65 yedek tatbikatı + ikinci kopya [USER]) · 144 Orta + 21 Düşük değerlendirilmedi · security notu: teslim ödemesinin idempotency anahtarı `orderId` (aynı kiracıda DoS, para kaybı yok).
3. **Kaydı açmaya hazırlık:** avukat + mali müşavir + 14 karar (raporlar teslim) → `legal-publish` → §16.1 `app_signup` LOGIN → bayrak [USER].
4. **ADR-060** (4 Oca'dan AYRI gece) · **4 Oca 2027 sır rotasyonu** · **ADR-058 kademe 2** (Ocak) · **osv 225 açık** triyajı.
5. **Mobil dev-loop:** iPhone Expo Go SDK 58'e geçti, proje SDK 54 → iPhone'da deneme kapalı (Android Expo Go SDK 54 çalışıyor). SDK yükseltmesi ayrı karar. `config.ts` `API_BASE_URL_OVERRIDE` .88 bayat (dev makinesi .87).

### Açık riskler
- **Hetzner kart çekimi her ay düşüyor** (Ağu, Eki, Kas, Ara) → her ay ~14'ünde elle ödeme [USER]; ödenmezse ~3 hafta sonra IP kilidi.
- Canlıda Claude komutları hâlâ **root** (ADR-060 bekliyor) · `~/.ssh` anahtarı parolasız.
- Codex `config.toml` `denetim` profili **genel** (`default_permissions`) ve `D:\` üst klasörlerini tek tek yasaklıyor → D:'ye eklenen yeni klasör otomatik yasaklı değil; rapor klasörü Codex'e **okumaya açık** bırakıldı.

### TEK sonraki adım
- Bir garson telefonunda OTA'nın indiğini gör (Ayarlar altı satır), sonra denetim kalanından N-14/N-15'e geç.

### [USER] işleri
- Avukat + mali müşavir görüşmesi (yasal metinler) · Hetzner faturası her ay elle · OTA cihaz teyidi · yedek tatbikatı (N-65) · Fırat'ın iPhone'u · dükkân PC'de `wave-d-backup` sil.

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
