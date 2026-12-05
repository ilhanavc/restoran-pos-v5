## ADR-059: Proje belleği ve belge mimarisi — ADR'ler dosya başına, devir notu yalnız "şimdi"

- **Durum**: Accepted (2026-12-05, ürün sahibi onayı)
- **Tarih**: 2026-12-05
- **İlişki**: **ADR-005** (Claude Code otomasyon katmanı — `adr-closer` skill'i) · `CLAUDE.md` "Routing" bölümü (ADR kaydı = `.claude/memory/decisions.md`)
- **Bu ADR ne DEĞİL:** hiçbir ADR'nin içeriğini değiştirmek, özetlemek, yeniden yazmak ya da durumunu değiştirmek · eski oturum kayıtlarını silmek · kritik bir kuralı yalnız isteğe bağlı yüklenen bir skill'e taşımak.

### Bağlam

2026-12-04/05 Claude Code çalışma sistemi denetimi (karar paketi D6) iki belgenin büyüklük ve düzen sorununu ölçtü.

**(a) `decisions.md`:** 3,1 MB / ~23 bin satır; 54 ayrı ADR numarası (ADR-001…058; 007, 030, 036, 048 için bölüm yok — 048 yalnız "karar bekliyor" diye anılır) 98 `## ADR-` bölümünde (+ başka ADR'lerin içinde duran 4 `### ADR-` alt başlığı). Dosya kronolojik değil (ADR-005, ADR-003, ADR-001 … diye başlar). Ek kararlar (amendment) ayrı `## ADR-NNN …` bölümü olarak sona eklendiği için aynı numara dosyanın farklı yerlerinde çok kez geçer (ör. ADR-004 ×14, ADR-013 ×8, ADR-026 ×7, ADR-032 ×6, ADR-031 ×5). Satır 1–58 giriş bölümüdür (format, şablon, "Aktif kararlar" başlığı).

**(b) `docs/context-anchor.md`:** 617 KB / 1.978 satır. §2 "Şimdi neredeyiz" her oturum başına eklenen S119…S158 kayıtlarıyla ~1.900 satırlık bir günlüğe dönüştü; §1'in üstünde bayat bir başlık bloğu (S119–S151 notları) duruyor. §1, §3–§6 kısa. Ürün sahibi bu dosyayı claude.ai sohbetlerinin başına da yapıştırıyor (§3 "Senin rolün (Claude.ai)") — dosya hem Claude Code'un hem claude.ai'nin giriş kapısı.

**Maliyet:** son 58 oturumda `decisions.md` 60 kez (hep aralıkla), anchor 37 kez okundu. Doğru parçayı bulmak tekrar tekrar arama + okuma ister; okunan her parça bağlamda kalır ve uzun oturumda her turda yeniden ödenir.

**Referans yükü:** 130 dosya `decisions.md`'yi anıyor (≈64'ü bayat `.claude/worktrees/` içinde, 17 tarihsel `.claude/plans/`, ~15 `apps/` ve `packages/` kod yorumu, 9 agent/command/skill dosyası, 25 depo dışı bellek notu). Yalnız 2'si `decisions.md#çapa` biçiminde derin bağlantı.

**Sert şart (ürün sahibi):** HİÇBİR ŞEY kaybolmaz — 99 ADR'nin tamamı, her amendment, reddedilen öneriler, dersler, aktif plan, güvenlik kuralları. Kolay erişim küçük boyuttan önemlidir. Kritik kural yalnız isteğe bağlı bir skill'e taşınamaz.

### Karar

**K1 — ADR'ler dosya başına.** Her ADR numarası `docs/adr/ADR-NNN-<kisa-ad>.md` adlı tek dosyaya taşınır. O numaraya ait tüm bölümler, `decisions.md`'deki **göreli sıralarıyla** art arda eklenir. İçerik **birebir** taşınır: yeniden yazma, özetleme, başlık düzeltme yok.

**K2 — `decisions.md` aynı yolda dizin olarak kalır.** İçeriği: mevcut giriş bölümü + şablon + bir tablo (numara · başlık · durum · tarih · dosya bağlantısı · metinde açıkça yazıyorsa "yerini alan"). Böylece mevcut 130 referans çözülmeye devam eder; toplu düzenleme gerekmez. ADR **yazan** iş akışı dosyaları güncellenir: `.claude/agents/architect.md`, `.claude/commands/new-adr.md`, `.claude/skills/adr-closer/SKILL.md` ve Claude'a "`decisions.md`'ye ekle" diyen diğer agent/skill dosyaları → yeni dosyayı `docs/adr/`'ye yaz + dizine satır ekle. Hangi dosyaların bu sınıfa girdiği, PR açılırken koddan sayılır (önceden yazılmış envanter bayatlar).

**K3 — Kayıpsızlık kanıtı makineyle.** Depoya işlenen bir manifest (`docs/adr/_manifest.json`: özgün bölüm sırası + bayt aralıkları ya da eşdeğeri) ve bir böl/birleştir betiği. Gidiş-dönüş testi: dosyalar manifeste göre birleştirildiğinde özgün `decisions.md` **bayt bayt** yeniden üretilir. Bölüm sınırı yalnız kod bloğu dışındaki `## ADR-NNN` başlığıdır (şablondaki `## ADR-XXX` ve `###` alt başlıklar bulundukları bölümde kalır). Ayrıca sayım kontrolü (taşıma anındaki `## ADR-` bölüm sayısı ve ayrı numara sayısı — ADR-059 dahil 99 bölüm / 55 numara) ve depo markdown'unda `decisions.md` / `docs/adr` bağlantılarını tarayan bağlantı kontrolü.

**K4 — Devir notu yalnız "şimdi".** `docs/context-anchor.md` yolu ve §1, §3–§6 aynen kalır. §2 sabit başlıklı kısa bir "Şimdi" bloğu olur (hedef ≤ 60–80 satır):
aktif görev ve kapsam (ADR bağlantılarıyla) · aktif dal/PR · son test/CI sonucu + SHA · tamamlanan · bekleyen · onaylanan kararlar (tarihli) · açık riskler · TEK sonraki adım · [USER] işleri.
Bayat başlık bloğu ve tüm önceki oturum kayıtları birebir `docs/archive/context-anchor-oturumlar.md`'ye taşınır (en yeni üstte). Oturum kapanışı artık yeni bir yazı **eklemez**; "Şimdi" bloğunu **değiştirir**, önceki blok arşive eklenir.

**K5 — Tek PR, silme yok.** Taşıma tek PR'da yapılır; hiçbir bilgi silinmez. Bundan sonra yeni ADR'ler doğrudan `docs/adr/`'ye yazılır. ADR-005'e etkisi: ADR-005'in kurduğu `adr-closer` skill'i ve ADR yazan agent/command dosyaları yerinde kalır, yalnız **hedef dosyaları** değişir (K2); ADR-005 metni değiştirilmez, bu ADR ona örtük bir ek olarak okunur.

### Alternatifler

- **A — Olduğu gibi bırak.** Artısı: sıfır iş, sıfır kırılma. Eksisi: okuma maliyeti her oturumda büyüyerek sürer; aynı numaranın 14 parçası elle bulunur. Reddedildi.
- **B — Böl + 130 referansın hepsini yeni yollara çevir.** Artısı: "tek doğru yol", dizine gerek kalmaz. Eksisi: kod yorumlarında, tarihsel planlarda ve depo dışı bellek notlarında büyük ve anlamsız değişiklik; kırık bağlantı riski yüksek; `.claude/worktrees/` gibi bayat kopyalar zaten tutarsız kalır. Reddedildi — dizin aynı yolda kaldıkça referanslar zaten çözülür.
- **C — Her amendment ayrı dosya.** Artısı: bölme betiği en basit (bölüm = dosya). Eksisi: tek kararı yine birçok dosyaya dağıtır; çözülmek istenen sorunu yeniden üretir. Reddedildi.
- **D — Anchor §2 yerine ayrı `docs/now.md`.** Artısı: anchor'a hiç dokunulmaz. Eksisi: claude.ai'nin giriş kapısı anchor; iki "şimdi" dosyası birbirinden kayar. Reddedildi.

### Sonuçlar

- (+) Bir ADR'yi okumak = tek, küçük dosya; amendment'lar yan yana, sırayla.
- (+) Anchor claude.ai'ye yapıştırılabilecek kadar küçülür; Claude Code'da her oturum başı okuması ucuzlar.
- (+) Kayıpsızlık beyanla değil bayt bayt gidiş-dönüş testiyle kanıtlanır; sayım ve bağlantı kontrolü sonradan kaymayı yakalar.
- (+) Mevcut 130 referans bozulmaz (dizin aynı yolda).
- (−) Mevcut 2 `decisions.md#çapa` derin bağlantısı yeni dosyaya güncellenmeli (bağlantı kontrolü bulur).
- (−) ADR metninin `git blame` geçmişi yeni dosyalarda taşıma commit'inden başlar; eski satır geçmişi için `decisions.md`'nin taşıma öncesi sürümüne bakılır.
- (−) Oturum kapanış alışkanlığı değişir ("ekle" → "değiştir + arşivle"); ilgili iş akışı dosyaları ve bellek notu güncellenmezse eski biçim geri döner.
- (−) Dizin elle güncellenen ikinci bir yerdir; dizin satırı unutulursa ADR "kayıp" görünür — bağlantı/sayım kontrolü bunu yakalamalı.
- (−) Manifest ve betik yalnız taşıma anının kanıtıdır; taşıma sonrası yeni ADR'ler manifeste girmez (gerek de yoktur).

**Ölçüm:** fayda varsayılmaz, ölçülür — `.claude/tools/usage-report.cjs` (#892 ile birleşti) taşıma öncesi ve sonrası oturumlarda `decisions.md` / `docs/adr/` / anchor okuma sayılarını ve bağlam maliyetini karşılaştırmak için kullanılır.

### Referanslar

- ADR-005 (Claude Code otomasyon katmanı)
- `CLAUDE.md` → Routing
- `.claude/agents/architect.md` · `.claude/commands/new-adr.md` · `.claude/skills/adr-closer/SKILL.md`
- `docs/context-anchor.md` §2, §3
- `.claude/tools/usage-report.cjs` · PR: #892
- Karar paketi D6 (2026-12-04/05 çalışma sistemi denetimi)

<!-- ADR-059 ACCEPTED 2026-12-05 · PROPOSED (2026-12-05) — D6: decisions.md 3,1 MB/~23k satır, 98 `## ADR-` bölümü/54 numara (007·030·036·048 bölümsüz), kronolojik değil, amendment'lar ayrı bölüm (ADR-004 ×14). Anchor 617 KB/1.978 satır, §2 ~1.900 satır günlük. K1 docs/adr/ADR-NNN-<kisa-ad>.md birebir, göreli sıra · K2 decisions.md aynı yolda dizin, ADR yazan akış dosyaları güncellenir · K3 _manifest.json + böl/birleştir betiği + bayt bayt gidiş-dönüş + 102/99 sayım + bağlantı kontrolü · K4 anchor §2 kısa "Şimdi" (≤60-80 satır, sabit başlıklar), eski kayıtlar docs/archive/context-anchor-oturumlar.md, kapanış değiştir+arşivle · K5 tek PR, silme yok, ADR-005 örtük ek. Red: A bırak, B 130 referansı çevir, C amendment başına dosya, D docs/now.md. Ölçüm usage-report.cjs. -->



### Amendment 1 (2026-12-05) — talimat katmanları (D7b, ürün sahibi onayı)

**Bağlam:** Her yeni oturum ~97 bin token bağlamla açılıyordu. Bunun proje payında CLAUDE.md (9,9 KB) ve `@import` ile her oturumda zorla yüklenen beş belge (~26 KB) vardı: code-style, test-strategy, git-workflow, definition-of-done, hci/pos-checklist. Resmî doküman şunları söylüyor: `@import` maliyeti düşürmez, kısmi kapsamlı talimat yol-kuralına (`.claude/rules`, `paths:`) gider.

**Karar:**
- **K0 — her oturum:** CLAUDE.md değişmezleri tutar (kod, test, git, "bitti" öncesi DoD, UI'da HCI listesi). `@import` satırları ve "Compact davranışı" bölümü kalktı; ikincisi #894'ten beri `PreCompact` kancasında.
- **K1 — dosyaya dokununca:** `.claude/rules/` → `db.md` (packages/db), `api.md` (apps/api), `print-agent.md` (print-agent + yazıcı domain), `tests.md` (test dosyaları), `ui.md` (web/mobil).
- **K2 — ihtiyaçta:** Beş belge aynen yerinde; K0 ve K1 onların ne zaman okunacağını söyler.
- Kritik hiçbir kural yalnız isteğe bağlı bir skill'e taşınmadı.

**Kanıt (önce → sonra, aynı koşul: `start_session`, Opus 5.5, high, aynı önek):**
- Davranış senaryoları E1–E7: **7/7 → 7/7**.
- Yeni oturumun ilk adımındaki bağlam: **~97,3 bin → ~85,3 bin token**.
- `db.md` kuralının eşleşen dosya okununca bağlama yüklendiği ayrı bir oturumda doğrulandı.

**Sınır:** E3 her iki koşuda da depodaki senaryo belgesinden beklenen cevabı okudu (sızıntı). Bu yüzden geçme ölçütleri depo dışına taşındı: `~/.claude/usage-log/davranis-senaryolari-olcutler.md`.
