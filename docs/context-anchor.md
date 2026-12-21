# Restoran POS v5 — Context Anchor

> **İlhan için kullanım notu:** Bu dosyayı yeni Claude.ai sohbetlerinin başına yapıştır; Claude anında tutarlı davranış sergiler. Repo'dan veya telefonun git viewer'ından (GitHub app / Working Copy vb.) kopyalayabilirsin. **ŞİMDİ NEREDEYİZ (§2)** bölümü her Session kapanışında Claude Code tarafından güncellenir; diğer bölümler yalnız stratejik karar değişirse güncellenir.
>
> **Eski oturum kayıtları ve S119–S151 başlık notları:** [docs/archive/context-anchor-oturumlar.md](archive/context-anchor-oturumlar.md) (ADR-059).

## 1. Proje özeti

Restoran POS v5, İlhan'ın kendi restoranı (25 masalı, paket servisli pide/lokanta) için çalışan v3 POS'un kapsamını koruyarak cloud + web + mobil mimariye geçirilmesi. v3 Electron + SQLite monolit, değişim yeteneğini kaybetti; v4 "5-20 şubeli zincir" kapsamına büyüyünce iptal edildi. v5 hedefi (ADR-046, 2026-11-15): kendi restoranında canlıda kanıtlanmış POS'u, küçük/orta restoranların kendi kaydolup 15 gün deneyip abone olduğu **satılan bir ürüne** dönüştürmek; kendi restoranı ilk ve referans müşteri. *(Önceki hedef: 1 tenant başlangıç + 2-3 işletme ileride.)* Stack: Node 22 + Express 5, PostgreSQL 17, React 18 + Vite, React Native + Expo SDK 53+, Print Agent (Node.js Windows servisi), Socket.IO, JWT, zod, Hetzner Cloud Almanya. Monorepo: pnpm workspaces + Turborepo. Hedef süre: **23 hafta (5.5 ay) MVP** (Phase 0-5, charter Faz Roadmap), pilot + v3→v5 tam geçiş 2026 sonu.

## 2. Şimdi

> **Kural (ADR-059 K4):** Bu bölüm her oturum kapanışında **değiştirilir**; önceki hâli olduğu gibi [arşivin](archive/context-anchor-oturumlar.md) başına eklenir. Üstüne yeni yazı eklenmez. Hedef ≤ 80 satır.
> **Son güncelleme:** 2026-12-21 · Session 162 KAPANIŞI (çalışma kuralları otomatiğe bağlandı; denetimden 11 bulgu düzeltildi, web/sunucu canlıda, mobil OTA bekliyor) · Session 161 ve öncesi → [arşiv](archive/context-anchor-oturumlar.md)

### Aktif görev ve kapsam
- **Session 162 KAPANDI.** Canlı `20261221T111003Z-4b4e439` (21 Ara 14:10 TR, #931 dahil, ürün sahibi kararı, migration yok, DB head `080`); hata 0, 3 ajan bağlı.
- ⚠️ **Yeni kaydetme akışı gerçek siparişte GÖRÜLMEDİ:** #930 (12:53) sonrası 14:30'a kadar sipariş girilmedi. Yeni oturumda ilk iş: siparişler ve paket fişleri kayıtlardan kontrol (aynı pakette tek Kaydet = tek `packing` işi, tutar doğru). Sorunda `pos-release rollback`.
- **#919** `.claude/settings.json` deny: `git … --hard`, `git checkout -- / .`, `git restore`, `git clean`, `git stash drop/clear`, `git push --force/-f`, migration-down komutu, v3 klasörüne Edit/Write. Not: Bash kuralı komut METNİNE bakar → bu kelimeleri içeren commit mesajı da reddedilir. Yerel `settings.local.json`'dan `git push/checkout/reset *` allow'ları silindi (depo dışı; yedek scratchpad'de).
- **#920** CI artık denetliyor: ESLint `no-console` (warn/error serbest; print-agent, seed, CLI, testler hariç) · TODO/FIXME guard (`TODO(#N)` serbest) · `apps/mobile/ios|android` yasak · PR başlığı Conventional Commits (`ops` dahil).
- **#921 N-14** (20 Ara 10:50 TR canlı): mutfağa gidecek kalemler tek atomik `UPDATE … WHERE status='new' … RETURNING` ile seçilip işaretleniyor, fiş aynı işlemde kuyruğa (`claimNewKitchenItemsTx`); ADİSYON İPTAL fişi listesi kilitli UPDATE'in RETURNING'inden. Gerçek siparişte mutfak fişi çıktı (ürün sahibi teyidi).
- **#922 N-15**: teslimattaki paket son ürün silinerek ya da `PATCH /orders/:id` ile iptal edilemiyor — aşama kapısı `cancelOrderTx`'te, 409 `TAKEAWAY_CANCEL_NOT_PREPARING`, web metni "Teslimatta olan paket iptal edilemez; son ürün de silinemez."
- **#924 N-60** (21 Ara, sunucuda kurulu: `self-install`; kimlik yöntemi gerçek süreçte elle denendi, eşit): `pos-release.sh` geçiş adımları artık açıkça hata döndürüyor (`if`/`||` içinde `set -e` kapanıyordu → başarısız geçiş "canlı" diye yazılabiliyordu); smoke çalışan sürecin `POS_RELEASE_ID`'sini (`/proc/<pid>/environ`) beklenen sürümle karşılaştırıyor.
- **#925 N-54** (21 Ara canlı): kapanan sipariş listelerinde "Geri al" yalnız sunucunun `paymentVoidAllowed` dediği satırda (geri alma kontrolüyle aynı karşılaştırma); hata metni düzeltildi.
- **#928 N-131** (canlı): Caller ID numarası sayfa adresinde değil `history.state`'te. Sunucuda nginx `log_format` sorgu metnini yazmıyor (`docs/ops/deploy.md` §17; yedek `/root/nginx.conf.bak-20261221-n131`).
- **#929 N-123** (canlı): ürün ayrıntı penceresinde özellikler gelmeden Kaydet kapalı + "Tekrar dene"; birim fiyat türetiliyor (ilk ekstranın ücreti yutulabiliyordu — canlıda yaşanmamış: ücretli ekstralı 9 kalemin 9'u doğru).
- **#930 N-137 + N-83 (fiş) + N-134 + N-136:** ortak `planTakeawaySave` (web + mobil; fişi en son istek basar), mobil "Bugün" gün dönümü, mobil aşama çakışması. **Web canlı; mobil OTA GÖNDERİLMEDİ** (ürün sahibi 21 Ara: "sonra").
- **#931 N-129** (canlı): paket paneli hatayı boş liste gibi göstermiyor; ürün düzenlemede silinmiş ürün/yükleme hatası ayrı.

### Aktif dal / PR
- `docs/anchor-s162-final` — bu güncelleme (yalnız belge).
- `feat/adr-057-owner-approved-publish` — push'lu, PR yok; metinler kesinleşince aynı dala.

### Son test / CI
- `main` = `4b4e439` (#931) — tüm kontroller yeşil. Codex: PR'a yalnız açılışta bakar, sonraki commit'e bakmaz; #931'de kullanım limiti yüzünden bakamadı ("Failed" = inceleme yapılmadı). Yerelde tam API suite asılı kalıyor → değişen dosyalar + bekçiler `pos_test`'te tek tek. `test-pos-release.sh` yalnız Linux/CI'da koşar.

### Onaylanan kararlar
- 2026-12-20 · N-14 ve N-15 servis saatinde yayın ("şimdi al").
- 2026-12-20 · Yoldaki paket iptal edilemez kuralı (ADR-017) tüm yollarda; aşama geri alınamadığı için **kapıda geri çevrilen paketi iptal etmenin yolu yok** — bilinen boşluk, ayrı ürün kararı.
- 2026-12-20 · **Gün dönen adisyonda ödeme geri alma kuralı KALIR** (ADR-033 K2: yalnız adisyonun açıldığı gün; 23:50 açılıp 00:10 kapanan masa geri alınamaz, fark elle izlenir). N-54 yeniden açılmasın.

### Bekleyen (sırayla)
1. **OTA cihaz teyidi:** bir garson telefonunda Ayarlar altı "Sürüm 1.0.0 · güncelleme …" satırı (`29882cba`).
2. **Orta bulgular (144 başlık tarandı, 51'i okundu).** Bu restoranda acil olmayan, kodda doğrulanan: N-88 (mutfak ekranı iptali anında görmez; ekran Eylül'den beri kullanılmıyor), N-162 (kapanış özetinde ikram sayısı 0; ekranda gösterilmiyor), N-144. Okunup ele alınmayanlar: N-81, N-82, N-87, N-91, N-112, N-124…N-127, N-130, N-132, N-133, N-135, N-138…N-143, N-145…N-148, N-152, N-154…N-156, N-158…N-161, N-163.
3. **Denetim kalanı:** N-65 yedek tatbikatı + ikinci kopya [USER] · okunmayan 93 Orta + 21 Düşük · teslim ödemesi idempotency anahtarı `orderId` (aynı kiracıda DoS, para kaybı yok). Raporlar `D:\restoran-pos-denetim-raporlari\` (depo DIŞI).
4. **Kaydı açmaya hazırlık:** avukat + mali müşavir + 14 karar → `legal-publish` → §16.1 `app_signup` LOGIN → bayrak [USER].
5. **ADR-060** (4 Oca'dan AYRI gece) · **4 Oca 2027 sır rotasyonu** · **ADR-058 kademe 2** (Ocak) · **osv 225 açık** triyajı.
6. **Mobil dev-loop:** iPhone Expo Go SDK 58, proje SDK 54 → iPhone'da deneme kapalı. `config.ts` `API_BASE_URL_OVERRIDE` .88 bayat (dev makinesi .87).
7. Küçük: prod `agents`'ta 17 Eki'den hiç bağlanmamış `bootstrap-…` satırı (zararsız) · `settings.local.json`'da ~1330 eski izin (146 psql, 158 ssh) temizlenebilir. · hci önerisi: gün dönen satırda düğme yerine sönük "geri alınamaz" notu (yeni öğe, ayrı karar).

### Açık riskler
- **Hetzner kart çekimi her ay düşüyor** → her ay ~14'ünde elle ödeme [USER]; ödenmezse ~3 hafta sonra IP kilidi.
- Canlıda Claude komutları hâlâ **root** (ADR-060 bekliyor) · `~/.ssh` anahtarı parolasız.
- Prod'a push yalnız `GIT_SSH_COMMAND="ssh -i ~/.ssh/restoran_pos_ed25519 -o IdentitiesOnly=yes" git push prod main` ile geçiyor; düz `git push prod main` Permission denied.

### TEK sonraki adım
- Canlıda yeni sürümle geçen ilk siparişleri ve paket fişlerini kayıtlardan doğrula; sonra mobil OTA (#930): garson telefonunda 18 Ara güncellemesi indi mi → Android + Expo Go'da dene → ürün sahibi onayıyla gönder.

### [USER] işleri
- Avukat + mali müşavir görüşmesi · Hetzner faturası her ay elle · OTA cihaz teyidi · yedek tatbikatı (N-65) · Fırat'ın iPhone'u · dükkân PC'de `wave-d-backup` sil.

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
