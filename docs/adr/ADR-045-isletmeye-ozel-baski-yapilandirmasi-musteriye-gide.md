## ADR-045: İşletmeye Özel Baskı Yapılandırması — müşteriye giden fişin üst/alt bilgi METNİ (+ paket fişi otomatik baskı anahtarı, kabul bekliyor) yapılandırılabilir olur; YERLEŞİM kodda kalır, şablon tasarımcısı YOK

- **Durum**: ✅ **Accepted** (2026-11-17; taslak 2026-11-14, revize 2026-11-17) — K12'nin 10 sorusu cevaplandı (2026-11-14 + 2026-11-16), K12-2 kayıt çelişkisi ürün sahibince uzlaştırıldı (2026-11-17, K4) ve ürün sahibi **"Kabul özeti"nin yedi maddesini önerilen varsayılanlarla açıkça kabul etti** (2026-11-17): **K5 paket fişi otomatik baskı anahtarı EKLENİR** · **mutfak Layout B (kurye fişi) müşteri metni ALMAZ**. Kod yazılabilir; prod'a alma K11'deki sıraya bağlı (Dalga D + bir sorunsuz servis günü sonrası).
- **Tarih**: 2026-11-14 · **Revizyon**: 2026-11-17

> **Revizyon (2026-11-17) — neyin neden değiştiği**
> 1. **Veri modeli küçüldü (K2):** K12-1 cevabı *"her fişte aynı metin"* → belge türü ekseni YOK → yeni `tenant_print_settings` tablosu **düştü**; yerine `tenant_settings`'e **kolon** (ilk taslağın kendi Alternatif 3'ü artık doğru cevap). Yeni tablo, yeni RLS/GRANT yüzeyi ve `doc_type` ekseni ortadan kalktı.
> 2. **Kopya/nüsha ayarı tamamen düştü (K4):** K12-2'nin 2026-11-16 cevabı *"nüsha ayarı olmasın"* → N-satır kopya mekanizması, `copyIndex/copyCount`, istasyon × kopya çarpımı ve onların risk/test maddeleri silindi. (⚠️ K14'teki 14 Kas kaydıyla çelişki → Kabul özeti madde 2.)
> 3. **Kasa fişi otomatik baskısı kapatılamaz, kesin (K5):** K12-3 2026-11-16 → **hayır**; ADR-014 Amd2 aynen korunur. Paket fişi anahtarı ADR'nin kendi önerisi olarak **korundu ama ürün sahibine ayrıca sorulmadı** → kabulde açıkça gösterilir.
> 4. **Ekran zorunlu ve sadeleşti (K7):** K12-10 *"müşteri girebilmeli"* → ekran bu fazda; belge türü listesi kalktı, tek form. **Okuma da yazma da yalnız admin** (K12-7; ilk taslak okumayı açık soru bırakmıştı — *"kasiyer/müdür de görsün mü?"* — ve bugünkü `GET /settings` kasiyere açık).
> 5. **Ölçek gerekçesi satılan ürüne göre yeniden yazıldı (ADR-046 K7):** kapsam testi artık ADR-046 K4'ün dört sorusu (K3 **S10**); şablon tasarımcısı reddi satılan üründe **güçlendi**.
> 6. **Geri alma reçetesi kolon modeline taşındı (K9):** "satırın yokluğu" → **"kolonun NULL olması"**. 🔴 Yeni tehlike kayda geçti: `tenant_settings` satırı **silinirse sipariş girişi durur** → reçete yalnız `UPDATE … SET NULL`'dur, **asla `DELETE`**.
- **İlişki**: **ADR-004 §5** (1 agent = 1 yazıcı) · **ADR-004 §7** (saf-render şablon ailesi: `params → Uint8Array`, IO yok) · **ADR-004 Amd5** (mutfak fişi iki yerleşim) · **Amd6** (iptal fişi + print-once idempotency) · **Amd7** (tipografi hiyerarşisi) · **Amd8** (buzzer) · **Amd9** (raster render — GS v 0) · **Amd10/Amd12** (fiş türü ikonu + buzzer farklılaştırması) · **ADR-032** (Design B: `payload.kind` + agent `jobKinds` claim filtresi — **DEĞİŞMEZ**) · **ADR-032 Amd1** (`categories.print_station`, istasyon bölünmesi) · **Amd2 K1/K2/K3/K4** (yazıcı yönetim ekranı · fiziksel ayarlar buluta KOPYALANMAZ · atama yönü · `kitchen_print` ortogonalliği) · **Amd3 K3/K4/K5** (mutfak fişinden fiyat kalktı · `packing-receipt` şablonu · paket fişinin otomatik tetikleyicisi) · **Amd4** (`print_jobs.target_agent_id` — içerik-tipi ile fiziksel-yönlendirme ayrışması) · **ADR-014 Amd2** (mobil hızlı öde kasa fişini DAİMA basar) · **ADR-020 K2** (`kitchen_print` = KDS otoritesi) · **ADR-041** (force-RLS + komut-spesifik policy + `withTenant`) · **ADR-042/043/044** (çoklu-tenant fazları; bu iş onların **üstüne** oturur) · **ADR-003** (migration disiplini, forward-only, integer kuruş) · **ADR-006** (hata zarfı) · **ADR-037** (denetim günlüğü ekranı) · **ADR-011/026** (UI tasarım kuralları) · **ADR-046 K3 S10 / K4 / K5 / K7** (satılan ürün: kapsam kapısı, "özellik yarışı" hedef dışı, bu ADR'nin ölçek gerekçesinin yeniden okunması) · `docs/hci/exceptions.md` §2 (web 44px) ve §7 (yazıcı kartı rozetleri).
- **Yol planı**: `docs/roadmap-v51-coklu-sube.md` → **PUSULA Katman 1, "Yazıcı kuralları"** (= ADR-046 K3 **S10**). Bu ADR o satırın karşılığıdır.
- 🔴 **Sıra bağımlılığı (K11)**: kodlama **Dalga B'den (ajan 0.0.5) SONRA** başlar — **koşul 2026-11-14'te sağlandı** (Dalga B indi). Dalga D ile ilişkisi (prod deploy D'yi bekler) K11'de.

---

### Bağlam

**Talep (ürün sahibi, 2026-11-14).** *"Her işletme kendi kurallarına göre neyin nereye, nasıl basılacağını belirleyebilsin."* 2026-11-14 hedef kararı ve ADR-046 (Accepted, 2026-11-15) ile ürün artık **küçük/orta restoranlara satılan, self-servis bir üründür**; müşteri kendi kaydolur ve **fiş ayarlarını kendisi girer** (ADR-046 Bağlam + K3 S10). Bugün bir müşterinin fişinde **kendi adından başka hiçbir şey** kendisine ait olamaz; adres/telefon/kapanış satırı bizim kodumuza gömülü.

**Kapsam gerekçesi — ADR-046 K4'ün dört sorusu, sırayla:**

1. **v3 kapsamında mı?** **Evet, kısmen.** ADR-032 Amd2 Bağlam'ında kayıtlı: v3'te üç yazıcı ekranı + on üçten fazla uç + `printers`/`printer_routing` tabloları vardı; ürün sahibinin yargısı *"çok sorunlu ve karmaşık"*. Yani **ihtiyaç v3 paritesidir, çözümü değil** — bu ADR v3'ün yapısını taşımaz, derslerini taşır. ⚠️ Faz açılırken v3 karşılığı `docs/v3-reference/` disipliniyle (READ-ONLY, kendi cümlelerimizle) yeniden okunur; **bu ADR v3 koduna dair yeni bir iddia üretmez.** Ayrıca `apps/api/src/routes/settings.ts` docblock'u bu borcu zaten yazılı bırakmış: *"v5.1 backlog (MVP DIŞI): fiş header, telefon, vergi no, KDV oranları."* (KDV/vergi bu ADR'ye **girmez** — K10.)
2. **ADR-046 K3 listesinde mi?** **Evet — S10** *"Müşterinin kendi ayar yüzeyleri (fiş/yazıcı kuralları)"*, PUSULA yeri Katman 1, işaretçisi bu ADR. K3 kalemi olduğu için **kendi tasarım ADR'sini** ister: bu belge odur.
3. **"Hedef değil" listesinde mi (ADR-046 K5)?** **Hayır.** Ama komşusu var: *"rakiplerin özellik listesini kopyalamak / özellik yarışı"* hedef dışıdır. Ürün sahibinin *"Adisyo üyeliği alacağım, takıldığımız noktalarda oradan ilham alırız"* notu (K12-10) bu çerçevede okunur: ilham **meşrudur**, ama *"Adisyo'da var"* tek başına bir alanı ya da ekranı bu ADR'ye **sokmaz** — her ek kalem yine bu dört sorudan geçer.
4. **PUSULA'da sırası geldi mi?** **Evet.** Katman 1'in bağımlılığı Dalga B idi; B 2026-11-14'te indi. (Dalga D ile ilişki K11'de.)

**Ölçek bu ADR'yi nasıl bağlar (ADR-046 K7 gereği yeniden okundu).** İlk taslak *"tasarım 2-3 işletmeye göre yapılır, satılan ürün hedefi kılmaz"* diyordu; o cümle **geçersizdir**. Yeni gerçek: **tek kişilik uzaktan destek × bilinmeyen sayıda müşteri.** Bu, kararları **gevşetmez, sıkılaştırır**: müşterinin kendi kendine bozabileceği her yüzey, ürün sahibinin telefonuna bir destek çağrısı olarak geri döner. Bu yüzden yapılandırma yüzeyi **dar** (metin + tek anahtar), varsayılan **bizim kalibre ettiğimiz çıktı**, ve hiçbir ayar **baskıyı durduramaz** (K5, K9).

**Bugünün ölçülmüş durumu (2026-11-17, koda karşı — `Kodda tespit:`).** ⚠️ Faz açılırken **yeniden** sayılır ([[feedback_adr_prewritten_inventory_restale]]):

- **(a) İşletmeye özel baskı yapılandırması YOK.** `tenant_settings` (`packages/db/src/generated.ts` → `TenantSettings`) bugün şu kolonları taşıyor: `tenant_id` (PK — tenant başına **tek satır**, mig 061 başlığı) · `timezone` · `caller_id_station_user_id` · `caller_id_bypass_patterns` · `created_at` · `updated_at`. Baskıya dair tek alan yok. `/settings` ucu yalnız `timezone` yazar; GET'i **admin + cashier** okur (`routes/settings.ts`).
- **(b) Fiş şablonları KOD.** `apps/api/src/print/templates/` saf fonksiyonlar (ADR-004 §7). İşletmeye bağlı **tek parametre `tenant_header`** = `tenants.name` (`enqueue-bill-job.ts:160`, `enqueue-packing-job.ts:221`, `enqueue-kitchen-job.ts:257`). Gömülü kapanış satırları: kasa fişi `bill-receipt.ts:210-212` iki punto *"Afiyet olsun" / "Teşekkür ederiz"* · paket fişi `packing-receipt.ts:178` *"AFİYET OLSUN"* · mutfak fişi **Layout B** (paket kurye fişi) `kitchen-receipt.ts:259-260` *"AFİYET OLSUN"*. Mutfak Layout A ve iptal fişinde işletme başlığı da kapanış satırı da yok.
- **(b2) Enqueue yolu `tenant_settings`'i ZATEN okuyor.** Kasa/paket/mutfak/iptal enqueue'larının her biri `tenant_settings`'ten `timezone` seçiyor (`enqueue-bill-job.ts:148-152` vb.); **kasa ve paket** enqueue çağrıları `withTenant` içinde (`routes/orders.ts`, `routes/payments.ts` — ADR-041 F3a yorumları). Mutfak/iptal çağrı yerleri bu revizyonda **doğrulanmadı** (bu ADR onlara metin taşımıyor, yine de faz açılırken bakılır). ⚠️ Okuma `settings?.timezone ?? 'Europe/Istanbul'` biçiminde: satır görünmezse **sessizce** varsayılana düşer — yeni kolonlar da aynı sessiz-null sınıfına girer (K2, qa).
- **(c) Bugün yapılabilen tek yapılandırma: kategori → mutfak istasyonu.** `categories.print_station` (ADR-032 Amd1 K2) + yazıcı panelinden çok-seçimli atama (Amd2 K3, `/printers/:id/categories`). Bu **çalışıyor ve canlıda kanıtlı** → bu ADR ona **DOKUNMAZ** ve ikinci bir yazma yolu açmaz (v3'ün "üç paralel atama kavramı" hatası).
- **(d) Fiziksel ayarlar bilinçli olarak bulutta DEĞİL.** Amd2 K1: transport/IP/port/spooler kuyruk adı/codepage **buluta kopyalanmaz**, tek kaynak dükkan PC'sindeki config dosyasıdır; *"bulutta bir kopyası olsaydı yalan olurdu."* Bu ADR o reddi **aynen korur** (K10).
- **(e) Baskı yolu fail-closed ve yoğun.** Günlük yüzlerce iş akıyor; yanlış giderse baskı **sessizce** durur. Bu yüzden bu ADR'nin en uzun bölümü geri-alma reçetesidir (K9), yeni özellik değil.
- **(f) Render sunucuda ve rasterdır** (Amd9) → metin, sunucuda çizilen bitmap'e girer. Bunun **iki sonucu** bu ADR'yi bağlar: (i) kullanıcının girdiği metin **sunucu tarafında bir çizim yüzeyine** akar → genişlik/glif/kontrol-baytı disiplini zorunlu (K6); (ii) kağıt genişliği bir *render geometrisi* sabitidir, bir "ayar" değildir (K1-C).
- **(g) Mevcut otomatik tetikleyiciler zaten işletmeye göre farklı olabilir.** Paket fişi takeaway oluşturma **ve** kalem eklemede koşulsuz basılıyor (Amd3 K5 — ürün sahibi ADR taslağının tersini seçmişti); mobil hızlı ödemede kasa fişi **daima** basılıyor (ADR-014 Amd2). Başka bir müşteri bunlardan birini istemeyebilir. Ürün sahibi kasa fişi için cevabı verdi (K12-3: **hep basılsın**); paket fişi için ADR'nin önerisi açık anahtardır ve kabulde ayrıca gösterilir (K5).

**Dürüst muhasebe.** Bu iş tek başına yeni bir müşteriyi **açmaz**: self-servis kayıt/onboarding artık ADR-046 K3 **S1** kalemidir (Katman 3) ama **bu ADR'nin kapsamı değildir**; konsolide/çok şubeli raporlama ise ADR-046 K5'te **hedef dışı**dır. Bu ADR yalnız *"o müşterinin fişi kendisine ait olabilir ve bunu kendisi girer"* kısmını çözer.

---

### Kararlar

#### K1 — Yapılandırmanın kapsamı: **müşteriye giden fişin üst/alt bilgi METNİ** (+ paket fişi otomatik baskı anahtarı, kabul bekliyor). Yerleşim, tipografi, alan seçimi, kağıt geometrisi ve **nüsha sayısı kodda kalır**

Üç kova **açıkça** ayrılır; bir kalem yanlış kovaya kayarsa bu ADR ihlal edilmiş olur.

| Kova | İçerik | Nerede yaşar |
|---|---|---|
| **A — Yapılandırılabilir (bu ADR)** | ① **üst bilgi satırları** (işletme adının **altına**: adres, telefon, serbest satır) · ② **alt bilgi satırları** (bugünkü gömülü kapanış satırının yerine) — ①② **tek set, her müşteriye giden fişte AYNI** (K12-1; belge türü ekseni YOK) · ③ **paket fişinin otomatik baskısı** açık/kapalı (K5 — ADR önerisi, ürün sahibine ayrıca sorulmadı → kabulde gösterilir) | **`tenant_settings` kolonları** (K2) |
| **B — ZATEN yapılandırılabilir → ikinci yol AÇILMAZ** | kategori → mutfak istasyonu (`categories.print_station` + yazıcı paneli, Amd1 K2 / Amd2 K3) · hangi fiziksel yazıcı hangi `kind`'ı çeker (agent config `jobKinds` + Design B claim filtresi) · yazıcının insan etiketi (`agents.display_name`, Amd2 K1) · tek seferlik elle hedef yazıcı seçimi (`print_jobs.target_agent_id`, Amd4) | **Değişmez.** Yeni ekran bunları **göstermez ve yazmaz** |
| **C — Kodda kalır (kapsam kilidi)** | yerleşim/satır sırası/bölüm varlığı (Amd5 Layout A/B) · tipografi ve koyuluk kademeleri (Amd7) · raster geometri, ikonlar, buzzer kalıpları (Amd9/10/12) · **hangi alanların basıldığı** (ör. mutfak fişinde fiyatın olmaması — Amd3 K3 bir **karardır**, ayar değil) · **kağıt genişliği** (yalnız 80mm, K12-5) · **nüsha/kopya sayısı** (her fiş tek nüsha, K12-2) · **müşteri metninin punto/hizası** (girilen satırlar kodda sabit tek tipografiyle çizilir; bugünkü iki puntolu kapanış yalnız varsayılanda kalır) · yeni belge türü · şablon tasarımcısı / WYSIWYG / sürükle-bırak / logo (K12-6: şimdilik hayır) | **Şablon kodu.** Değişmesi gerekiyorsa **ADR** gerekir |

**Neden "şablon tasarımcısı" RED (en önemli kapsam kararı) — satılan üründe ZAYIFLAMAZ, GÜÇLENİR.** Fiş çıktısı bu projede *kalibre edilmiş* bir üründür: raster font + tipografi kademeleri + fiziksel sabitler **kağıt üstünde ölçülerek** oturdu ([[feedback_calibrate_physical_constants_on_paper]], [[feedback_visual_decisions_render_real_output]]). Bir tasarımcıya açıldığı an her müşteri **kendi kırık fişini** üretir ve "fiş bozuk" şikâyetinin kök nedeni artık bizim kodumuzda olmadığı için **teşhis edilemez** hâle gelir. Satılan üründe bu iki katına çıkar: (i) destek **tek kişidir** ve uzaktandır (ADR-046 K1/K6) — her kırık fiş, ürün sahibinin başka bir müşterinin dükkânını uzaktan açması demektir; (ii) ADR-046 K5 *"özellik yarışı"*nı hedef dışı koydu — *"rakipte sürükle-bırak var"* bu ADR'de gerekçe değildir. Dürüst cevap aynı kalır: *"yerleşimi biz kalibre ederiz; fişinizin üstüne ve altına ne yazılacağını siz seçersiniz."*

**Neden kağıt genişliği kova C.** İki gerekçe birden: (i) Amd2 K1 fiziksel ayarları **bilinçle** buluta koymuyor; (ii) genişlik bir ayar değil, **tüm canvas/font/raster hattının kalibrasyon tabanıdır** — 58mm desteği bir kolon değil, bir **render projesi**. Ürün sahibi cevapladı (K12-5): *"neredeyse herkes bizim kullandığımız fişleri kullanıyor"* → **yalnız 80mm**, genişlik kodda sabit. Dar kağıt talebi gelirse ayrı ADR.

**Neden mutfak fişinin istasyona göre bölünmesi kova B.** Bölünme zaten tenant verisinden (`categories.print_station`) türüyor ve canlıda kanıtlı. Bu ADR'ye bir "bölünmeyi aç/kapat" anahtarı koymak **ikinci bir otorite** yaratır: bir yerde atama var, başka yerde bölünme kapalı → sessizce yanlış yazıcı. **RED.** (Bir müşterinin ikinci mutfak istasyonu yoksa zaten hiçbir kategoriye atama yapmaz; sonuç tek hat olur. Yapılandırma **kendiliğinden** doğrudur.)

#### K2 — Yapılandırma **`tenant_settings`'e kolon** olarak yaşar. Yeni tablo YOK *(revize 2026-11-17; ilk taslağın `tenant_print_settings` tablosu K12-1 cevabıyla düştü)*

**Neden kolon:** ilk taslak yeni tabloyu *"eksen belge türüdür → kolon = tür × alan çarpımı"* diye gerekçelendirmişti ve kendi Alternatif 3'ünde *"tür ekseni yoksa `tenant_settings`'e kolon doğru cevaptır"* demişti. Ürün sahibi K12-1'de **tür eksenini kaldırdı** (*"her fişte aynı metin"*) → çarpım yok, iki-üç kolon. `tenant_settings` zaten **tenant başına tek satır** (`tenant_id` PK, mig 061 başlığı) ve zaten force-RLS'li → yeni RLS/GRANT yüzeyi **doğmaz**.

**Önerilen kolon seti** (`db-migration-guard` gate'inde kesinleşir):

| Kolon | Tip | Anlamı | Varsayılan = bugünkü davranış |
|---|---|---|---|
| `receipt_header_lines` | `TEXT[] NULL` | İşletme adının **altına** basılan satırlar (adres, telefon, serbest) | `NULL` → hiçbir ek satır yok (bugün de yok) |
| `receipt_footer_lines` | `TEXT[] NULL` | Gömülü kapanış satırının **yerine** basılan satırlar | `NULL` → şablonun **gömülü** kapanışı (kasa: *"Afiyet olsun / Teşekkür ederiz"*, paket: *"AFİYET OLSUN"*) |
| `packing_auto_print_enabled` | `BOOLEAN NOT NULL DEFAULT true` | Paket fişinin **otomatik** tetikleyicisi (K5) | `true` → Amd3 K5'in bugünkü koşulsuz baskısı. ⚠️ **Yalnız K5 kabul edilirse** eklenir; reddedilirse kolon **hiç** açılmaz |

- **Kapsam (hangi fişler):** metin yalnız **müşteriye giden** fişlere basılır: **kasa fişi** (`bill-receipt`) + **paket fişi** (`packing-receipt`). Mutfak Layout A ve iptal fişi **mutfak içi** kağıttır → metin basılmaz (Amd3 K7 oradan etiketleri bilinçle kaldırdı). ⚠️ **Mutfak Layout B (paket kurye fişi)** da işletme adı + *"AFİYET OLSUN"* taşıyor ve kodun yorumu onu *"kurye/müşteriye giden fiş"* diye tanımlıyor (`kitchen-receipt.ts:200`) → öneri: **dahil edilmez** (üretim emri; büyük punto yerleşimi kalibre; paket müşterisi zaten paket fişini alıyor). Bu bir ürün kararıdır → **Kabul özeti madde 3**.
- **İşletme adı (`tenants.name`) bu ADR'nin yazma yüzeyi DEĞİLDİR.** K12-1'in *"her işletmenin kendi ismi yazmalı"* kısmı **zaten çalışıyor** (`tenant_header: tenant.name`, K13 satır 1b). Adın müşteri tarafından değiştirilmesi kayıt/onboarding (ADR-046 K3 S1) tasarımına aittir.
- **DB'de uzunluk CHECK'i YOK** — satır sayısı/genişlik sınırının **tek kaynağı** `shared-types` sabitidir (K6.2); DB'ye ikinci bir sayı yazmak iki kaynaktan birinin bayatlaması demektir. Elle SQL ile girilmiş bozuk değeri render anındaki doğrulama karşılar (K9 fail-open).
- **RLS durumu (`Kodda tespit:` mig 061):** `tenant_settings` **ENABLE + FORCE** RLS'li; tek policy `tenant_settings_tenant_isolation` **komut belirtmeyen** (yani `FOR ALL`) bir policy'dir — `USING` + `WITH CHECK` aynı `app.current_tenant_id` eşitliği. Bu ADR **yeni policy ve yeni GRANT eklemez**; kolon eklemek RLS'i değiştirmez. Yazma yolu **yalnız `UPDATE`**'tir (satır her tenant'ta zaten var, `INSERT` gerekmez). ⚠️ Mevcut `FOR ALL` policy `app_tenant`'a bu tabloda `DELETE` de açıyor ([[feedback_generic_rls_policy_covers_all_commands]]) — bu **önceden var olan** durumdur, bu ADR genişletmez; ama K9'un neden *asla `DELETE`* dediğinin sebebidir ve `db-migration-guard` bunu not eder (daraltmak ayrı bir iş/ADR konusudur, burada sessizce yapılmaz).
- **Her okuma/yazma `withTenant` içinde.** Sarım eksikse sorgu hata vermez, satırı **görmez** → yeni uçta `404`, enqueue'da ise **sessizce** `NULL` → kod varsayılanı → *bugünkü* çıktı. Sonuç iyi huyludur (baskı durmaz) ama **yapılandırma hiç uygulanmaz** ve kimse fark etmez. Testlerde *sök → KIRMIZI → geri sar → YEŞİL* ampirik kanıtı zorunlu; harness **`app_tenant` rolüyle** koşar ([[feedback_rls_test_harness_app_tenant_role]], [[feedback_verify_role_switch_with_current_user]]).
- **Ek sorgu YOK (NFR koruması):** kasa ve paket enqueue'ları `tenant_settings`'ten `timezone`'u **zaten** okuyor (`enqueue-bill-job.ts:148-152`, `enqueue-packing-job.ts:127`) → yeni kolonlar **aynı `select`'e eklenir**. JOIN bile gerekmez.
- **Okuma yetkisi (K12-7):** mevcut `GET /settings` **admin + cashier** okuyor. Yeni kolonlar o yanıta **girmez** (mevcut `toResponse` alanları elle eşliyor; test bunu **pozitif** iddiayla çiviler: kasiyer yanıtında `receiptHeaderLines` anahtarı **yok**). Okuma/yazma **ayrı, admin-only** uçtan (K7).
- **Para yok.** Tutar alanı yok; ileride gerekirse **integer kuruş** (ADR-003 §2).
- **Audit:** yeni olay **`tenant_settings.receipt_updated`** (desen `^[a-z_]+\.[a-z_]+$`'e uyar; `audit_logs.event_type` kısıtı enum değil **desen**). Mevcut `tenant_settings.updated` **yeniden kullanılmaz**: onun allow-list'i timezone biçimli (`allowed-keys.ts:257-261`) ve denetim ekranında "fiş metni değişti" ile "saat dilimi değişti" ayrı okunmalı. ⚠️ Yeni olay **dört yeri** ısırır ([[feedback_shared_types_enum_ripples_to_both_apps]]): zod enum (`packages/shared-types/src/audit.ts`) · allow-list (`packages/shared-domain/src/audit/allowed-keys.ts`) · API yazımı · web `tr.json` Türkçe etiketi (ADR-037). DB migration gerektirmez. Payload: `tenant_id` + `changed_fields` + değişen alanların **önce/sonra** değerleri. Metin işletme verisidir; müşteri verisi girilmemesi ekranda yazar (K6.6).

#### K3 — Varsayılan = **KOLONUN `NULL` OLMASI**. Değer tohumlanmaz. Bugünkü çıktı **bayt-bayt** korunur

Bu, ADR'nin **en kritik** kararıdır; hem güvenceyi hem geri-almayı (K9) tek mekanizmaya bağlar. *(İlk taslakta "satırın yokluğu" idi; kolon modelinde karşılığı "kolonun NULL olması"dır — mantık aynen korunur.)*

1. **Hiçbir müşteriye değer tohumlanmaz.** Migration metin kolonlarını **`NULL`** açar, bugünkü gömülü metni (*"Afiyet olsun"* vb.) kolonlara **kopyalamaz**; `UPDATE … SET receipt_footer_lines = ARRAY[...]` gibi bir backfill **YASAKTIR**. `NULL` iken çözümleyici (`resolveReceiptText`, **saf fonksiyon**, `packages/shared-domain`) "şablonun gömülü varsayılanını kullan" sonucunu döner. **Neden tohumlama yok:** tohumlansaydı bugünkü kapanış metni iki yerde (şablon kodu + her müşterinin satırı) yaşardı; şablon düzeltilince eski müşteriler eski metinde kalırdı ve geri dönüş *"orijinal değerleri bilmek"* gerektirirdi. `NULL` saklanması gereken bir değer değildir. Boolean kolonun `DEFAULT true`'su da aynı ilkeye uyar: varsayılan **kodda bilinen sabit bir değer**dir, müşteriye özel saklanmış bir bilgi değildir.
2. 🔴 **`NULL` ile boş dizi AYNI ŞEY DEĞİLDİR — sessiz regresyonun tam gireceği yer burası.** `receipt_footer_lines IS NULL` = *"şablonun kendi gömülü alt bilgisini bas"* (bugünkü davranış); `receipt_footer_lines = '{}'` (boş dizi) = *"hiçbir alt bilgi basma"* (müşterinin bilinçli tercihi). `receipt_header_lines` için `NULL` ve `'{}'` **bugün aynı çıktıyı** verir (gömülü üst bilgi yok), ama çözümleyici ikisini yine de **ayrı** değerlendirir — ileride gömülü bir üst bilgi eklenirse ayrım hazır olsun. Varsayılanı boş dizi yapmak, canlı fişten kapanış satırını **kimse istemeden** düşürürdü. ⚠️ API/zod katmanı da bu ayrımı taşımalı: istemci *"alanı boşalttım"* ile *"varsayılana dön"* arasında **iki ayrı niyet** gönderir (K7).
3. **Garanti mekanizması: altın-bayt (golden bytes) regresyon testi.** Her belge türü için bugünkü renderer çıktısı **değişiklikten ÖNCE** fixture olarak commit edilir; test *"profil satırı yok → üretilen baytlar fixture ile birebir aynı"* iddiasını kurar. Emsal: Amd1 K4'ün bayt-eşitliği testi. ⚠️ **Negatif güvenceye dayanmak yasak** — *"hata almadık"* ya da *"regex eşleşmiyor"* güvence değildir ([[feedback_negative_guarantee_stays_green]]); iddia **pozitif** kurulur: baytlar **eşit**. Fixture üretilirken dosya git'ten geri yüklenerek alınır, tek sabit kurcalanmaz ([[feedback_negative_control_wrong_reason]]).
   > 🛠️ **Uygulama notu (as-built, PR-1, 2026-11-17) — bayt değil ÇİZİM KAYDI.** Fiş raster çiziliyor (`@napi-rs/canvas` + DejaVu) ve bayt çıktısının Windows (geliştirme) ile Linux (CI) arasında aynı olduğu kanıtlanmadı; bayt fixture'ı bir platformda yeşil, ötekinde kırmızı olabilirdi. Bu yüzden fixture, şablonun `ReceiptCanvas`'a yaptığı **çizim çağrılarının** sırası + metni + punto/kalınlık/girinti argümanlarıdır (`apps/api/src/print/templates/receipt-golden.test.ts`, `__fixtures__/`); şablonlar değişmeden ÖNCE ayrı bir commit'te üretildi. Çizici saf ve deterministik olduğu için kayıt eşitse aynı platformda bayt da eşittir. Ölçülen tek değer (`itemRow`'un `qtyColPx`'i) maskelenir. **Dürüst sınır:** çizim kaydı, çizimden SONRAKİ raster→bayt kodlamasındaki bir regresyonu yakalamaz — o katman bu PR'da değişmedi ve yapısal zarf testleriyle (`bill-receipt.test.ts`, `packing-receipt.test.ts`) korunur. Ek olarak aynı süreç içinde `NULL` çözümü ile varsayılanın **baytları** eşit iddia edilir (`receipt-text.test.ts`). K9 kademe 1'in "çivilenmiş bugünkü çıktı" iddiası bu kayda dayanır.
4. **Tip disiplini:** çözümleyici `any` **kullanmaz**; girdi `{ headerLines: string[] | null; footerLines: string[] | null }`, çıktı şablona giden **metin** parametresidir (bayt değil — K6.4). Şablonlar yeni parametreyi **saf** biçimde alır, içlerinde DB okuması **yoktur** (ADR-004 §7). Şema `shared-types`'ta zod'dur. ⚠️ Şemaya eklenmeyen alan sunucudan gönderilse bile istemcide **sessizce `undefined`** olur ([[feedback_zod_schema_silently_drops_field]]) → şema + API yanıtı + istemci tipi **üçü birlikte** değişir.
5. **Her yeni müşteri de `NULL` ile başlar** ve bizim kalibre ettiğimiz çıktıyı alır. Kayıtta yapılandırma girmek **zorunlu değildir** — K7'nin zero-config ilkesinin şema tarafındaki karşılığı budur. (Yeni müşterinin `tenant_settings` satırının nasıl oluştuğu S1'in tasarımıdır; bu ADR'nin tek şartı: o satır metin kolonlarını **`NULL`** bırakır.)

#### K4 — Kopya / nüsha sayısı: **DÜŞTÜ** *(revize 2026-11-17)*

K12-2'nin 2026-11-16 cevabıyla (*"nüsha ayarı olmasın, her fiş tek nüsha"*) bu karar **tamamen kaldırıldı**: N-satır enqueue, `copyIndex/copyCount`, istasyon × kopya çarpımı ve bunların risk/test maddeleri **yoktur**. Her fiş bugünkü gibi **tek iş = tek nüsha**. İhtiyaç doğarsa **ayrı ADR** ile açılır (ilk taslağın analizi — N satır seçildi, şablonda tekrar ve ajanda tekrar reddedildi — o ADR'nin başlangıç noktası olabilir; git geçmişinde durur). "1/2" göstergesi de dolayısıyla konu dışıdır (K12-4: **hayır**).

✅ **Çelişki çözüldü (ürün sahibi, 2026-11-17):** *"otomatik çıkan fişlerden sonra kullanıcı manuel olarak istediği kadar fiş basabilir."* Yani K14'teki *"istediği kadar"* **elle tekrar baskıyı**, 16 Kas'taki *"nüsha ayarı olmasın"* **otomatik baskıyı** kastediyordu — ikisi aynı modelin iki yarısı: **otomatik = tek nüsha, ek nüsha = elle "Yazdır".** Bu yetenek **bugün zaten var ve sınırsız** (koddan doğrulandı 2026-11-17: `POST /orders/:id/print-bill`, `apps/api/src/routes/orders.ts:963-986` — tekrar baskıyı sınırlayan kilit/idempotency yok; masa siparişinde kasa fişi, paket siparişte paket fişi basar; admin/cashier/waiter). → Bu ADR'de **kod gerekmez**; ileride bu uca tekrar-sınırı eklemek ürün sahibinin bu kararını bozar.

#### K5 — `packing_auto_print_enabled` **yalnız paket fişinin otomatik tetikleyicisini** kapatır; elle "Yazdır" **HER ZAMAN** basar. Başka hiçbir belgenin otomatiği kapatılamaz

| Belge | Otomatik tetikleyici kapatılabilir mi | Gerekçe |
|---|---|---|
| **Paket fişi** | ✅ **Evet — ADR'nin kendi önerisi, ürün sahibine AYRICA SORULMADI** | Tetikleyici zaten ürün sahibinin **ADR taslağının tersine** verdiği bir karardı (Amd3 K5); başka bir müşterinin aynı tercihi paylaşması için sebep yok. ⚠️ Bu kalem K12'nin hiçbir sorusunun cevabı **değildir** → sessizce ne eklenir ne bırakılır: **Kabul özeti madde 1**'de açıkça gösterilir; reddedilirse kolon açılmaz, PR-1'den çıkar |
| **Kasa fişi** | ❌ **Hayır — kesin** (K12-3, 2026-11-16) | Ürün sahibi önce *"kapatabilir ama benimle tartışabilirsin"* dedi; gerekçe gösterildikten sonra **hayır, hep basılsın**. Gerekçe ADR-014 **Amd2**: mobil hızlı öde masayı kapatıp boşaltıyor, fiş o an basılmazsa telefondan **bir daha basılamıyor** (ürün sahibi canlıda yaşadı). Web'deki ödeme anı seçimi (ADR-014 K7: `pay_and_close` basmaz, `pay_and_print_close` basar) **olduğu gibi kalır** — o bir ayar değil, kasiyerin her ödemedeki seçimidir. ADR-014 Amd2 **aynen korunur** |
| **Mutfak / istasyon fişi** | ❌ **Hayır, asla** | Üretim emridir ve ızgarada KDS yok (Amd3 K1): kağıt **tek emniyet ağıdır**. Kapatılabilir olması "sessizce kaybolan sipariş" sınıfını geri getirir |
| **İptal fişi** | ❌ **Hayır, asla** | Emniyet + denetim sinyalidir (Amd6/Amd11/Amd12); bir ayarla susturulabilen emniyet sinyali emniyet sinyali değildir ([[feedback_deletion_breaks_security_signal]] sınıfı) |

- **Elle baskı etkilenmez:** `POST /orders/:id/print-bill` ve ADR-032 Amd4'ün hedef-yazıcı seçimi **her zaman** çalışır. "Kapalı" = *otomatik basmaz*, **asla** *basılamaz* değil.
- 🔴 **Sessizlik yasak:** anahtar paket fişinin otomatik baskısını bastırdığında `logger.info` ile sayaç alanı yazılır (Sentry'ye gitmez — ADR-042 K4(iv) deseni). Aksi hâlde *"ayar yüzünden basmadı"* ile *"baskı bozuldu"* **ayırt edilemez** — ve satılan üründe bu teşhisi uzaktan, müşterinin telefonda anlattığından yapacağız.
- **Kontrol noktası:** anahtar, paket fişini **otomatik** tetikleyen çağrı yerlerinde (takeaway oluşturma + kalem ekleme, Amd3 K5) okunur; elle yazdır yolu (`/orders/:id/print-bill` → paket dalı) anahtara **bakmaz**. Çağrı yerleri faz açılırken koddan sayılır (bugün `routes/orders.ts` içinde birden fazla `enqueuePackingJob` çağrısı var; hangisinin otomatik, hangisinin elle olduğu **bu revizyonda tek tek doğrulanmadı**).
- Metin alanlarının hangi fişlere basıldığı K2'de (kasa + paket; mutfak Layout B → Kabul özeti madde 3).

#### K6 — Üst/alt bilgi satırları: **serbest işletme metni**, i18n'den gelmez; **sunucu doğrular ve REDDEDER**, sessizce kırpmaz

1. **i18n kuralının sınırı açıkça yazılır.** CLAUDE.md #4 *kullanıcıya görünen metinler* için i18n-key zorunlu kılar; bu kural **ekrandaki etiketler** için geçerlidir (`admin.printSettings.*`). Müdürün yazdığı adres/telefon satırı **işletme verisidir**, çeviri dizgisi değil — i18n'e konulması anlamsız olurdu. Bu ayrım burada kayda geçer ki bir kapı raporu **yanlış ihlal** bildirmesin.
2. **Genişlik sınırı ölçülerek bulunur, tahmin edilmez.** Satır sayısı ve satır başına karakter üst sınırı **renderer'ın gerçek çizim genişliğinden** türetilir ([[feedback_rn_text_fit_calibrate_from_tile]] deseni: sınır kutucuktan kalibre edilir) ve **tek bir yerde** (`shared-types` sabiti) yaşar; API doğrulayıcısı **ve** web sayacı aynı sabiti tüketir. İki yerde ayrı yazılırsa biri bayatlar.
3. 🔴 **Taşma → `400 VALIDATION_ERROR`; render anında sessiz kırpma YASAK.** Sessiz kırpma, vergi numarasının son hanesini ya da telefonun son rakamını **kimseye haber vermeden** düşürür. Hata, müdür ekranındayken verilir; kağıt başındayken değil.
4. 🔴 **Enjeksiyon yüzeyi — `security-reviewer` odak maddesi.** Kullanıcı metni **sunucuda ESC/POS bayt akışına giden** bir çizim yüzeyine akar. Kurallar: renderer **metin alır, bayt almaz**; kontrol karakterleri ve ESC/GS dizileri **reddedilir** (allowlist ile — "şu desen eşleşmiyorsa güvenli" **negatif güvencedir**, yasak); yeni satır yalnız dizi elemanı olarak ifade edilir (metnin içinde `\n` kabul edilmez). *(As-built PR-2a: yazma şeması girdiyi izin listesinden ÖNCE NFC'ye normalize eder — bkz. K7 uygulama notu 3.)*
5. **Glif kapsamı.** Raster render CP857 sorununu ortadan kaldırdı (Amd9) ama font glif kümesi sınırsız değildir. Desteklenmeyen karakter **görünür bir yer tutucu** olarak çizilir; **boşluk veya çöp bayt asla**. Doğrulama kağıt üstünde yapılır ([[feedback_visual_decisions_render_real_output]]: Read ile açılan görsel kullanıcıya **görünmez**).
6. **KVKK:** üst/alt bilgi işletmenin **kendi** verisidir → `docs/compliance/kvkk-data-inventory.md` için yeni **müşteri** verisi doğmaz. Ekran, bu alanlara müşteri verisi girilmemesi gerektiğini **yazar** (serbest metin alanı KVKK'da kör noktadır).

#### K7 — UI: **ayrı ekran** ("Fiş Ayarları"), **tek form** + zero-config; **yalnız admin** görür ve değiştirir. `PrintersPage`'e karıştırılmaz *(revize 2026-11-17)*

- **Ekran bu fazda ZORUNLU** (K12-10: *"müşteri girebilmeli"*; ADR-046 K3 S10). "Ayarları biz SQL ile gireriz" yolu satılan üründe **yoktur** — tek kişilik destek her müşterinin metnini elle giremez.
- **Neden ayrı ekran:** yazıcı yönetim ekranı *"hangi fiziksel yazıcı, ayakta mı, hangi kategoriler"* sorusunu yanıtlıyor (Amd2). Bu ekran *"fişime ne yazılacak"* sorusunu yanıtlar. Birleştirmek v3'ün **üç paralel atama kavramı** hatasının yeni kılığıdır (Amd2 K1/K3 bunu adıyla reddetti).
- **Sadeleşme:** belge türü ekseni ve kopya kalktığı için ilk taslağın *"belge türü listesi → düzenleme penceresi"* yapısı **gereksiz**. **Seviye 1:** tek ekran — "Üst bilgi" satırları · "Alt bilgi" satırları · (K5 kabul edilirse) "Paket fişi otomatik basılsın" anahtarı · düz Türkçe durum cümlesi (*"Fişleriniz varsayılan metinle basılıyor"* / *"Fişlerinize sizin metniniz ekleniyor"*). **Seviye 2:** "Test fişi bas" onay penceresi (yazıcı seçimi). Üçüncü seviye **yok** ([[feedback_simple_first_ui]]).
- **Hangi fişte göründüğü ekranda yazar:** *"Bu metin kasa fişinde ve paket fişinde basılır; mutfak fişinde basılmaz."* — müşteri neden mutfakta görmediğini sormasın.
- 🔴 **Zero-config bağlayıcı:** ekran ilk açılışta **"Varsayılan"** durumunu gösterir ve *hiçbir şey girmeye gerek olmadığını* açıkça yazar. Zorunlu alan **yok**, boş-durum tuzağı **yok**, kaydetmeden çıkmak **güvenli**. Müşteri bu ekranı hiç açmazsa sistem bugünkü gibi çalışır.
- **"Varsayılana dön" düğmesi** tek tanedir ve kolonları **`NULL`'a** çeker (K9 kademe 1 ile **aynı** mekanizma). Bu, alt bilgiyi **boşaltmak**tan (`'{}'` = hiç alt bilgi) **ayrı** bir eylemdir; ekran ikisini ayrı gösterir (K3.2) — aksi hâlde *"varsayılana döndüm ama 'Afiyet olsun' gelmedi"* destek çağrısı doğar.
- 🔴 **Önizleme: tarayıcıda maket önizleme YOK.** Tek dürüst önizleme **gerçek renderer'ın çıktısıdır**. Onun yerine **"Test fişi bas"** (K12-8: **evet**): **kaydedilmiş** ayarlarla, sabit örnek kalemli bir kasa fişi **gerçek kuyruktan** geçer (v3 dersi, Amd2 Bağlam); hedef yazıcı ADR-032 Amd4'ün `target_agent_id` mekanizmasıyla seçilir — yeni yönlendirme yolu icat edilmez. Sipariş/ödeme kaydı **oluşmaz**. Kağıdın gerçek bir adisyonla karıştırılmaması için üzerinde kodda sabit bir *"DENEME FİŞİ"* ibaresi bulunur (yeni belge türü değil, kasa şablonunun test parametresi — kova C, metni şablon kodunda). Onay gerekir (gerçek kağıt harcanır); istek sürerken düğme pasif. ⚠️ Test işinin `payload`/`meta` şekli (sipariş kimliği olmadan) PR-2'de koddan teyit edilir — **doğrulanmamış**.
- **Dokunma hedefi:** ⚠️ **`docs/hci/exceptions.md` §2 ÖNCE okunur** — web **fare-öncelikli** ve konvansiyon **44px (`h-11`)**; checklist'in 52pt'si mobil içindir ([[feedback_read_hci_exceptions_before_threshold_work]]). Mevcut ölçüler **büyütülmez** ([[feedback_touch_target_is_ergonomic_constant]]: bir büyütme canlıda **reddedildi**; görsel değişiklik **önce gösterilir**).
- **Görsel referans:** v3 muadilinden başlanır + revamp; sıfırdan tasarım yasak ([[feedback_v3_screenshots_reference]]). ⚠️ Ama v3'ün **yapısı** taşınmaz (K1 gerekçesi) — taşınan **ekran dili**dir.
- **i18n:** namespace `admin.printSettings.*` (emsal: ADR-044 uygulama notu 3 → gerçek yer `apps/web/src/i18n/locales/tr.json` → `admin.*`). Hardcoded string **yok**; `count` adlı değişken **kullanılmaz** (i18next çoğul tuzağı) → `lineCount`/`maxLines` gibi adlar.
- **Terminoloji:** ekranda **"agent" geçmez**, "yazıcı" denir (Amd2 K1 as-built kararı); "fiş"/"adisyon" ayrımı `docs/domain/glossary.md`'ye uyar.
- 🛠️ **Uygulama notu (as-built, PR-2a, 2026-11-17):**
  1. **Yollar kesinleşti** — önerildiği gibi `GET/PUT /settings/receipt` + `POST /settings/receipt/test-print`, mevcut `settings.ts` router'ında; yeni yetki anahtarı yok (`tenant.settings`, admin). PUT **tam değiştirme**dir (üç alan zorunlu, `.strict()`); "Varsayılana dön" = PUT ile metin alanları `null`.
  2. **Test işinin şekli doğrulandı** (yukarıdaki ⚠️ kapandı): `kind:'bill'`, `target_agent_id` = seçilen yazıcı, `meta: { test: true, actorUserId, renderedAt }` — `orderId` yok. Kuyruğun hiçbir okuyucusu (ajan, iş listesi uçları, web) `meta.orderId`'ye dayanmıyor; koddan tarandı. "DENEME FİŞİ" şablonun isteğe bağlı `test_marker` parametresi; verilmediğinde çizim kaydı birebir aynı (altın test yeşil).
  3. **Girişte NFC normalize — ADR'de yoktu, eklendi.** İzin listesi (K6.4) Türkçe harfleri önceden birleşik bekliyor; macOS/iPadOS klavyesi "ğ"yi `g` + birleşen breve olarak gönderebilir ve `invalid_char` ile reddedilirdi. Yalnız yazma şemasında (`ReceiptSettingsUpdateSchema`) uygulanır; render doğrulaması değişmedi. Negatif kontrol: normalize olmadan aynı girdi reddediliyor.
  4. **Audit payload:** `changed_fields` + üç alanın önceki/sonraki değeri (satırlar dizi olarak). KVKK notu `kvkk-data-inventory.md` §12 madde 9.
- **Yetki (K12-7: *"admin görebilir"*):** okuma **ve** yazma **yalnız admin**. İlk taslak okumayı açık soru bırakmıştı; ürün sahibi admin'le sınırladı. Uçlar: `GET /settings/receipt` · `PUT /settings/receipt` · `POST /settings/receipt/test-print` — üçü de `authorize(['admin'])` (yol adları öneri, PR-2'de kesinleşir). RBAC matrisi (ADR-002 §6) ve onun parite testi birlikte güncellenir (S150'de tam suite'in yakaladığı `rbac-parity` sınıfı; dosya adı faz açılırken teyit edilir). Kasiyer ne bu uçlardan ne de `GET /settings`'ten bu alanları görür (K2).

#### K8 — Migration güvenliği: **`tenant_settings`'e additive kolon(lar)**, yeni tablo YOK, `print_jobs`'a DOKUNULMAZ

- **Forward-only** (ADR-003 §15/§16): `down` bölümü **yok**; dosya başında forward-only başlığı **ve** `ACİL ROLLBACK` satırı (mig 060-062 emsali). Şema geri-alması yoktur; geri-alma **veri seviyesindedir** (K9).
- **`SET lock_timeout = '3s'`** (mig 064'ten itibaren yerleşik ucuz sigorta). `ALTER TABLE … ADD COLUMN` **`AccessExclusiveLock`** alır ve `tenant_settings` **her sipariş INSERT'inde** (`populate_order_store_date` trigger'ı) ve her enqueue'da okunur → kilit kısa ama sıcak yola değer; yoğun saat dışında koşulur, `lock_timeout` takılırsa migration **düşer**, sipariş akışı beklemez.
- **Tablo yeniden yazımı yok:** `TEXT[] NULL` kolon eklemek yalnız katalog değişikliğidir; `BOOLEAN NOT NULL DEFAULT true` (sabit default) PostgreSQL 11+'de de yeniden yazım gerektirmez (PG 17 kullanıyoruz).
- **RLS/GRANT değişikliği YOK:** `tenant_settings` mig 061'den beri ENABLE+FORCE; yeni policy, yeni GRANT, yeni rol **yok**. `db-migration-guard` bunu **iddia olarak değil ölçüm olarak** kontrol eder: migration öncesi/sonrası `pg_policies` + `role_table_grants` çıktısı aynı.
- 🔴 **`print_jobs` tablosuna hiç dokunulmaz** — yeni kolon yok, yeni index yok, hacim değişmez (kopya kararı düştü).
- 🔴 **Backfill YOK** (K3.1): migration hiçbir satıra metin yazmaz.
- **Migration numarası faz açılırken `packages/db/migrations/` head'inden YENİDEN sayılır** — bu ADR'ye numara yazılmaz (bilgi için: 2026-11-17'de head `071_agents_registration_key_id.sql`). Merge öncesi `gh pr list --state open` ile çakışma kontrolü ([[feedback_pr_merge_collision_avoidance]]) + **lokalde artımlı** koşum ([[feedback_db_check_constraint_local_skip]], [[feedback_enum_migration_incremental_test]]; fresh CI yanıltıcı yeşil verir). Test DB'si `pos_dev`'den **ayrı** ([[feedback_local_test_db_separate]]).
- `generated.ts` codegen diff'i PR'a eklenir ve ⚠️ codegen *"başarılı"* deyip dosyayı yazmamış olabilir (S149'da yaşandı) → diff **gözle** doğrulanır. Kolon `COMMENT`'leri JSDoc kaynağıdır ([[feedback_codegen_jsdoc_from_comment]]).

#### K9 — Geri alma reçetesi: **"Ayar yok sayılır — kolonlar `NULL`'a çekilir, kod varsayılanına dönülür"**. Reçete **kolonların `NULL` olmasına** dayanır; 🔴 **asla `DELETE`** *(revize 2026-11-17)*

Bu bölüm bu ADR'nin **asıl ürünüdür**. Ders: kod doğru olabilir ama yazılı **geri-alma reçetesini** bozuyor olabilir ([[feedback_code_contradicts_documented_rollback]]) → her yazma noktasında *"geri dönüş hangi veriye dayanıyor?"* sorusu cevaplanmış olmalı.

**Reçetenin dayandığı veri: kolonun `NULL` olması.** K3'ün *"değer tohumlanmaz"* kararı tam olarak bunun içindir — tohumlanmış olsaydı geri dönüş *"orijinal değerleri bilmek"* gerektirirdi, yani **saklamak zorunda olduğumuz bir veriye** dayanırdı. `NULL` saklanması gerekmeyen tek değerdir; boolean'ın geri dönüş değeri (`true`) kodda bilinen sabittir.

🔴 **İlk taslaktaki "satırı sil" reçetesi kolon modelinde ÖLÜMCÜLDÜR.** `tenant_settings` satırı silinirse `populate_order_store_date` trigger'ı (`028_fix_populate_order_store_date_smallint_cast.sql`) *"tenant_settings missing … (orders insert blocked)"* hatası fırlatır → o müşteri **yeni sipariş giremez**. Ve mevcut `FOR ALL` policy `app_tenant`'a bu `DELETE`'i yaptırır (K2). Bu yüzden: yeni uç **hiçbir koşulda `DELETE` çalıştırmaz**, repository'ye `delete` metodu **eklenmez**, ops reçetesi yalnız `UPDATE` yazar. Bu, [[feedback_code_contradicts_documented_rollback]] dersinin tam örneğidir: eski reçete eski modelde doğruydu, yeni modelde dükkânı durdurur.

| Kademe | Ne yapılır | Dayandığı veri | Kim / ne zaman |
|---|---|---|---|
| **1 — Müşteri, ekrandan** | **"Varsayılana dön"** → `UPDATE tenant_settings SET receipt_header_lines = NULL, receipt_footer_lines = NULL[, packing_auto_print_enabled = true] WHERE tenant_id = $1` (audit'li, `withTenant` içinde) | **Kolonların `NULL` olması** → çözümleyici şablonun gömülü varsayılanını döner → K3'ün altın-bayt testiyle çivilenmiş bugünkü çıktı | Müşterinin admin'i, **anında** |
| **2 — Operatör, SQL ile** | Aynı `UPDATE`; bir müşteri için (`WHERE tenant_id = …`) ya da gerekirse tüm müşteriler için. Müşteri ekrana ulaşamıyorsa (uzaktan destek) bu yol | Aynı | Ürün sahibi, tek SQL (⚠️ `ssh` içinde `psql` alıntı iç-içeliği: `bash -s` + heredoc, [[feedback_ssh_psql_quote_nesting]]). Audit'siz olduğu için yapılan iş destek notuna yazılır |
| **3 — Global kill-switch** | `RECEIPT_TEXT_ENABLED=false` API env'i (ad öneri) → çözümleyici kolonları **hiç dikkate almaz**, doğrudan kod varsayılanını döner; paket anahtarı da `true` sayılır | **Env** — DB erişimi gerektirmez | Operatör; **restart gerekir** (saniyeler; kuyruk kalıcı, o pencerede düşen fiş kaybolmaz) |

- 🔴 **Render anında yapılandırma hatası = FAIL-OPEN.** Kolon değeri zod doğrulamasından geçmezse (ör. elle SQL ile bozulmuşsa) renderer **`logger.error` yazar ve kod varsayılanıyla basar**; **asla `throw` etmez.** Bir `throw` enqueue'yu düşürür → kağıt çıkmaz → **sessiz** arıza. **Asimetri bilinçlidir ve yazılıdır:** auth yolu **fail-closed** (ADR-044), yapılandırma yolu **fail-open**. Gerekçe: yanlış alt bilgi basmak kötü, **hiç basmamak** operasyonu durdurur.
- **Kill-switch boot'ta doğrulanır** (proje env konvansiyonu) → değiştirmek restart ister ve bu **yazılı**dır. ⚠️ Modül yükleme sırası tuzakları: `const` hoist **edilmez** ve `z.enum` modül yüklenirken koşar — typecheck bunu **yakalamaz** (S148 dersi).
- **Kademe 1'in kabul kanıtı 200 DEĞİL:** `audit_logs`'ta `tenant_settings.receipt_updated` kaydı (sonra değerleri `NULL`) **ve kağıtta** bugünkü kapanışla basılmış bir fiş. Kademe 2'nin kanıtı: SQL sonrası `SELECT` çıktısında kolonlar `NULL` + kağıt. 200 yanıtı kanıt sayılmaz (proje geneli kural).
- **Dalga disiplini:** referans müşteride (kendi restoranımız) ilk gerçek metin **restoran kapalıyken** girilir ve **kağıt smoke** alınır. Yapılandırmayı yoğun saatte denemek, bu ADR'nin reddettiği şeydir. Diğer müşteriler kendi saatlerinde girer — bu yüzden K6'nın doğrulaması (taşma 400, kontrol baytı reddi) ve K9'un fail-open'ı **müşteri ekranında** bizim denetimimiz olmadan çalışmak zorundadır.

#### K10 — Kapsam kilidi: bu ADR'de **NE YOK**

Aşağıdakiler **açıkça dışarıdadır**; biri gerekirse **yeni ADR** ile açılır. *"Adisyo'da var"* tek başına bu listeden bir kalemi çıkarmaz (ADR-046 K5).

- ❌ **Şablon tasarımcısı / WYSIWYG / sürükle-bırak / satır sırası düzenleme / punto-hiza seçimi** (K1 gerekçesi).
- ❌ **Belge türüne göre farklı metin** (K12-1: her fişte aynı). Talep gelirse ilk taslağın `tenant_print_settings` analizi o ADR'nin başlangıcıdır.
- ❌ **Kopya / nüsha sayısı ayarı** ve "1/2" göstergesi (K12-2, K12-4).
- ❌ **Logo / görsel yükleme** — yeni depolama + boyut kalibrasyonu + raster yüzeyi demek. K12-6: **şimdilik hayır** → backlog.
- ❌ **58mm / değişken kağıt genişliği** — K12-5: yalnız 80mm; talep gelirse render kalibrasyon ADR'si.
- ❌ **İşletme adının (`tenants.name`) bu ekrandan değiştirilmesi** — kayıt/onboarding tasarımına (ADR-046 K3 S1) aittir.
- ❌ **Fiziksel ayarların (transport/IP/port/spooler/codepage) buluta taşınması** — Amd2 K1 reddi **aynen** geçerli.
- ❌ **Yeni belge türü** (kurye özeti, gün sonu/Z raporu, etiket vb.).
- ❌ **KDV oranları · vergi alanları · restoranın satışları için e-Fatura/e-Arşiv/yazarkasa** — sonuncusu ADR-046 K5(ii) ile **hedef dışı**; KDV/vergi alanları ise bu ADR'ye **dâhil edilmedi** (`/settings` backlog notundaki o kalemler açık kalır). Müşteri vergi numarasını isterse **serbest üst bilgi satırı** olarak yazabilir — bu bir vergi alanı değil, düz metindir.
- ❌ **Kategori → istasyon atamasının ikinci bir yerden yazılması** veya "bölünmeyi kapat" anahtarı (K1-B).
- ❌ **ADR-032 Design A'ya terfi** (sunucu-otoriter `kind`); claim hot-path'i **DEĞİŞMEZ** (Amd2 K2 reddi aynen).
- ❌ **Mutfak/iptal fişinin otomatik tetikleyicisinin kapatılabilmesi** (K5 — asla).
- ❌ **Kasa fişinin ödeme sonrası otomatik baskısının kapatılabilmesi** — K12-3 (2026-11-16): **hayır**; ADR-014 Amd2 korunur.
- ❌ **Mutfak fişine (Layout A/B) ve iptal fişine müşteri metni basılması** (K2; Layout B için Kabul özeti madde 3).
- ❌ **Kullanıcı/terminal bazlı yapılandırma** — eksen **tenant**'tır; "bu kasadan farklı bassın" **yok**.
- ❌ **Çok dilli fiş çıktısı** — fiş **Türkçe** (CLAUDE.md proje dili).
- ❌ **`print_jobs` şema değişikliği · retention/purge politikası değişikliği · yeni cron / zamanlanmış job · yeni dış servis · yeni DB rolü / BYPASSRLS pool · print-agent exe/config/enum değişikliği.**
- ❌ **Self-servis kayıt / onboarding / platform yönetimi** — ADR-046 K3 S1/S6, **kendi tasarım ADR'leriyle**; bu ADR'nin kapsamı değil. **Çok şubeli işletme yönetimi / konsolide raporlama** — ADR-046 K5'te hedef dışı.
- ❌ **Mevcut `tenant_settings` policy'sinin komut-spesifik hâle getirilmesi** — önceden var olan durum (K2); gerekirse ayrı iş, burada sessizce yapılmaz.

#### K11 — Uygulama sırası *(revize 2026-11-17)*: kodlama başlayabilir (Dalga B koşulu sağlandı); **prod deploy Dalga D'yi bekler**

**Dalga B koşulu (K12-9: *"mantıksal sıraya göre"*):** B 2026-11-14'te indi → ilk gerekçe (*"yazıcı kartı gerçek veri göstermiyor"*) kalktı. Kodlama, kabul onayından sonra başlayabilir.

**Dalga D ile ilişki — öneri:** D (canlı kayıt anahtarı rotasyonu) **restoran kapalıyken** dükkan PC'sine dokunuyor ve henüz yapılmadı; ADR-046 K7 *"PUSULA Katman 0 hâlâ en önde"* diyor. Bu ADR dükkan PC'sine **dokunmaz**, ama ikisi aynı pencerede canlıya inerse ve ertesi gün bir fiş basılmazsa **sebep ayrıştırılamaz** (ajan anahtarı mı, render mı?). Bu yüzden:

1. **Kodlama ve PR review'ları D'yi beklemez** — PR-1 davranış-nötrdür, altın-bayt testiyle çivilidir, dükkan PC'sine dokunmaz.
2. **Prod deploy D'den SONRA** yapılır: D'nin kabul kanıtı (ADR-044 K7: üç satırda yeni `registration_key_id` + kağıt smoke) alınır, **en az bir tam servis günü** temiz geçer, sonra PR-1 deploy edilir.
3. **D uzun süre ertelenirse** (kapalı-restoran penceresi bulunamazsa) PR-1 D'den önce deploy edilebilir; tek şart **aynı gün/aynı pencere olmamaları** ve arada bir tam servis günü. Karar ürün sahibinin; varsayılan öneri madde 2.
4. **İlk gerçek metin girişi** (referans müşteride, restoran kapalıyken) her durumda D kapandıktan sonra.

**Yarım kampanya kuralı aynen geçerli:** D yarım bırakılıp bu işin deploy kampanyası **açılmaz** (S149 dersi). Faz açılırken **adım 0 = envanteri koddan yeniden say**.

**Uygulama bölünmesi (öneri — İKİ PR; ilk taslağın üçünden küçüldü):**

- **PR-1 — render yolu, davranış-nötr, UI YOK:** migration (`tenant_settings`'e kolonlar; paket anahtarı yalnız K5 kabul edilirse) · `shared-types` sabitleri (satır sayısı/genişlik, K6.2) + zod şeması · `shared-domain` çözümleyici `resolveReceiptText` · kasa + paket şablonlarına metin parametresi · enqueue'ların mevcut `tenant_settings` `select`'ine kolon ekleme · (K5 kabulse) otomatik paket tetikleyicisinde anahtar kontrolü + `logger.info` sayacı · kill-switch env · **altın-bayt fixture'ları PR'ın İLK commit'inde, şablonlar değişmeden önce** · fail-open testleri. Kapılar: `db-migration-guard` · `qa-engineer` · 🔴 `security-reviewer` (kullanıcı metni render yoluna giriyor).
- **PR-2 — uçlar + ekran:** `GET/PUT /settings/receipt` + test-print ucu (admin-only) · doğrulama (taşma 400, kontrol baytı reddi) · audit `tenant_settings.receipt_updated` (dört yer) · RBAC matrisi + parite testi · web "Fiş Ayarları" ekranı + "Varsayılana dön" + "Test fişi bas" · i18n. Kapılar: 🔴 `security-reviewer` · `qa-engineer` · `hci-reviewer` · `turkish-ux-reviewer` · `i18n-key-checker` · `kapsam-kilidi-reviewer`.

**Neden iki PR, üç değil:** ilk taslakta uç ile ekran ayrıydı; kapsam küçülünce uç tek başına **hiç kullanılmayan** bir yüzey olur (yalnız ekran çağırıyor) ve ayrı review'ı değer katmaz. Ama render yolu (PR-1) ile yazma yüzeyi (PR-2) **ayrı kalır**: bir denetçinin ekranı onaylaması, render yolunu onayladığı anlamına gelmemeli (ADR-044'ün bölme muhakemesi).

---

### Alternatifler (kararın tamamına yönelik)

1. **"Hiçbir şey yapma; her müşterinin fişini biz kodlarız (tenant'a özel şablon dalı)."** (+) Bugün sıfır iş; kalite tam bizim kontrolümüzde. (−) Her yeni müşteri **kod + deploy** demek; şablon ailesinde `if (tenant === ...)` dalları doğar — 2 yıl sonra okunamaz hâle gelecek **tam olarak yasakladığımız** desen. Satılan, self-servis bir üründe bu yol **imkânsızdır**: müşteri kendi kaydoluyor (ADR-046 K1) ve fişini kendisi girmek istiyor (K12-10). **RED.**
2. **"Tam şablon tasarımcısı yap (sürükle-bırak; rakiplerde benzeri var)."** (+) Müşteri tamamen özgür. (−) Raster/tipografi/fiziksel kalibrasyon kullanıcıya açılır → her müşteri kendi kırık fişini üretir ve arızanın kök nedeni **bizim göremediğimiz** bir yere taşınır; tek kişilik uzaktan destekle bu yük **taşınamaz**; *"rakipte var"* ADR-046 K5'e göre gerekçe değildir (özellik yarışı hedef dışı). **RED** — müşteri sayısı arttıkça gerekçe **güçlenir**, zayıflamaz.
3. **"Yeni `tenant_print_settings` tablosu, belge türü başına bir satır."** *(İlk taslağın SEÇİLEN kararıydı.)* (+) Belge türüne göre farklı metin/kopya/tetikleyici; yeni alan = yeni kolon. (−) Ürün sahibi tür eksenini (K12-1) ve kopyayı (K12-2) istemedi → kalan ihtiyaç iki metin + bir anahtar; bunun için yeni tablo + yeni force-RLS + komut-spesifik policy + GRANT ön-uçuşu + `doc_type` ↔ `payload.kind` karışıklık riski, **karşılığı olmayan bir yüzeydir**. **RED (revizyonla).** Belge türüne göre metin ihtiyacı doğarsa bu analiz o ADR'nin başlangıcıdır.
4. **"Metni `tenants` tablosuna koy (işletme adının yanına)."** (+) Ad ve adres yan yana. (−) `tenants` platform düzeyinde, RLS'siz okunan bir tablo (ADR-044 K1: *"tenants RLS kapalı"*); müşterinin yazdığı serbest metni oraya koymak, ADR-046 K3 S6'nın ayırdığı **platform verisi / restoran verisi** sınırını bulandırır. Restoranın kendi ayarı force-RLS'li `tenant_settings`'e aittir. **RED.**
5. **"Önce giriş/kayıt sistemini yap (PUSULA Katman 3), yazıcı kuralları sonra."** (+) Self-servis kayıt satış için zorunlu. (−) PUSULA sırası (Katman 1 önce) ürün sahibinin kararı ve ADR-046 K7 onu değiştirmedi; kayıt açıldığında yeni müşterinin fişi zaten kendisine ait olabilmeli. **RED** — sıra ürün sahibinindir.

---

### Sonuçlar

- (+) **Her müşterinin fişi kendisine ait olabilir** (adı zaten basılıyor; artık adresi, telefonu, kapanış satırı) ve bunu **kendisi girer** — ADR-046 K3 S10'un karşılığı ve `settings.ts`'teki kayıtlı backlog borcunun (fiş header/telefon kısmı) kapanması.
- (+) **İş belirgin biçimde küçüldü:** yeni tablo yok, yeni RLS/GRANT yüzeyi yok, kopya mekanizması yok, `print_jobs` hacmi değişmez; iki PR.
- (+) **Referans müşterinin çıktısı bayt-bayt korunur** ve bu bir temenni değil, **altın-bayt testiyle çivilenmiş** bir iddiadır (K3).
- (+) **Geri alma, saklamak zorunda olmadığımız tek değere dayanır: `NULL`.** Üç kademeli (ekran · SQL · env).
- (+) **Baskı yolunun mimarisi değişmez:** Design B claim filtresi, `payload` şekli, agent kontratı, exe/config/enum, `print_jobs` şeması — hiçbiri. Dükkan PC'sine **dokunulmaz**.
- (+) **Ek sorgu yok** (kolonlar enqueue'nun zaten yaptığı `tenant_settings` okumasına eklenir) → NFR hedefleri korunur.
- (+) **Yapılandırma hatası baskıyı durdurmaz** (fail-open, K9) — fail-closed auth yolundan bilinçle ayrıştırıldı.
- (−) **`tenant_settings` sipariş girişinin ön koşulu olan bir tablodur** (trigger satırın varlığını şart koşuyor). Ona yazan yeni bir müşteri yüzeyi açılıyor; yanlış bir `DELETE` sipariş girişini durdurur → K9'un *"asla DELETE"* kuralı test ve review disiplinine bağlı.
- (−) **Sessiz-null sınıfı:** okuma `withTenant` dışında kalırsa yapılandırma hiç uygulanmaz ve kimse fark etmez (iyi huylu ama **görünmez**).
- (−) **Serbest metin alanı yeni bir güvenlik yüzeyidir** (sunucuda çizilen fişe akan, artık **tanımadığımız** müşterilerin girdiği metin) ve `security-reviewer` zorunludur.
- (−) **Yeni bir ekran = yeni bakım yükü** ve yazıcı tarafında **iki ekran** olur ("Yazıcılar" + "Fiş Ayarları"). Karıştırma riski; azaltım K7'nin tek form + düz Türkçe durum cümlesi. ⚠️ v3'ün *"çok sorunlu ve karmaşık"* yargısı tam bu riske dairdi.
- (−) **Bu iş tek başına yeni müşteri açmaz** (self-servis kayıt S1, ayrı ADR). "Yazıcı kuralları bitti = satışa hazırız" **değildir**.
- (−) **Kapsam kilidi gerilimi kalıcıdır:** müşteri bir kez "metni değiştirebiliyorum" deyince "puntoyu/sırasını/logoyu da" talebi gelir, satılan üründe bu talep **çok kişiden** gelir. Cevap K1-C ve K10'da yazılı ve **ADR gerektirir**.

---

### Riskler ve zorunlu kontroller

| | Risk | Azaltım / zorunlu kontrol |
|---|---|---|
| 🔴 | **Varsayılan yolun çıktısı farklılaşır** (ör. alt bilgi `NULL` yerine boş dizi sayılır) → canlı fiş sessizce değişir | **Altın-bayt regresyon testi** (K3.3): fixture değişiklikten ÖNCE git'ten alınır; iddia **pozitif** (baytlar eşit), negatif güvence yasak. `NULL ≠ []` ayrımı için **ayrı** test |
| 🔴 | **Yapılandırma hatası baskıyı durdurur** (zod parse `throw` → enqueue düşer → kağıt çıkmaz, **sessiz**) | K9 fail-open kuralı: render anında **asla `throw`**, `logger.error` + kod varsayılanı. Test: bozuk değer (elle SQL) enjekte edilir → fiş **yine basılır** |
| 🔴 | **Kullanıcı metni ESC/POS bayt akışına enjekte edilir** | Kontrol/ESC/GS baytları **allowlist** ile reddedilir (negatif regex yasak — [[feedback_negative_guarantee_stays_green]]); renderer metin alır, bayt almaz; `security-reviewer` odak maddesi |
| 🔴 | **`tenant_settings` satırı silinir → o müşteri sipariş giremez** (trigger `tenant_settings missing`). Mevcut `FOR ALL` policy `app_tenant`'a `DELETE`'i açıyor | K9: yeni uç ve repository'de `DELETE` **yok**, "Varsayılana dön" = `UPDATE … SET NULL`; ops reçetesi yalnız `UPDATE`. Test: "Varsayılana dön" sonrası satır **hâlâ var** (pozitif iddia: `SELECT count(*) = 1`) **ve** aynı tenant'ta sipariş açılabiliyor |
| 🔴 | **RLS sessiz-null:** okuma `withTenant` dışında kalırsa yapılandırma **hiç uygulanmaz** ve kimse fark etmez | Prod-sadık **`app_tenant`** harness + assert'lerden önce `SELECT current_user`; **sarımı sök → test KIRMIZI → geri sar → YEŞİL** ampirik kanıtı PR'a |
| 🔴 | **Kasiyer, admin-only metni mevcut `GET /settings`'ten görür** (K12-7 ihlali) | Yeni kolonlar `GET /settings` yanıtına **eklenmez**; kasiyer token'ıyla `GET /settings` yanıtında alanın **olmadığı** ve `GET /settings/receipt`'in **403** verdiği iki ayrı test |
| 🟡 | **Ekrandan girilen satır kağıda sığmaz** (sınır tahminle konmuşsa) | Sınır renderer genişliğinden **ölçülerek** türetilir, **tek sabitte** yaşar; sınır değeri **kağıtta** doğrulanır ve kenardaki değer **alınmaz** ([[feedback_calibrate_physical_constants_on_paper]]) |
| 🟡 | **Yeni audit olayı dört yerde birden gerekir**; biri atlanırsa web etiket kapısı veya API testi kırmızı olur | `shared-types` **dist build** + api **ve** web suite birlikte koşar ([[feedback_shared_types_enum_ripples_to_both_apps]]); Türkçe etiket ADR-037 ekranına eklenir |
| 🟡 | **zod şeması alanı sessizce kırpar** → sunucu gönderir, ekran `undefined` görür, hata/log YOK | Şema + API yanıtı + istemci tipi **üçü birlikte**; her yeni DTO alanı için açık test ([[feedback_zod_schema_silently_drops_field]]) |
| 🟡 | **Migration numara çakışması** açık PR'larla | Faz açılırken head **yeniden sayılır** + `gh pr list --state open` + **lokalde artımlı** koşum (fresh CI yanıltıcı yeşil) |
| 🟡 | **Migration'ın `ADD COLUMN` kilidi sipariş girişini bekletir** (`tenant_settings` her sipariş INSERT'inde trigger'dan okunuyor) | `SET lock_timeout = '3s'` (takılırsa migration düşer, sipariş beklemez) + yoğun saat dışında koşum (K8) |
| 🟡 | **Kardeş artefakt sapması:** `/settings` docblock'undaki *"v5.1 backlog: fiş header…"* notu ve `project_settings_endpoint_scope` kaydı bu iş inince **bayatlar** | Kardeş artefakt checklist'i (aşağıda) fazı kapatmanın **koşulu** ([[feedback_adr_sibling_drift]]) |
| 🟡 | **"Test fişi bas" gerçek kağıt harcar, gerçek yazıcıya gider ve gerçek adisyonla karışabilir** | Onay penceresi + hedef yazıcı **açıkça** seçilir (Amd4 mekanizması); kağıtta sabit *"DENEME FİŞİ"* ibaresi; sipariş/ödeme kaydı oluşmaz. Canlı donanımda fiziksel işlemde sert uyarı kuralı ([[feedback_destructive_op_live_hardware_warn_hard]]) |
| 🟡 | **"Varsayılana dön" ile "alt bilgiyi boşalt" karışır** → müşteri *"Afiyet olsun geri gelmedi"* diye arar | İki ayrı eylem, iki ayrı API niyeti (K3.2, K7); ekranda farkı düz Türkçe yazar |
| 🟢 | Yazıcı tarafında ekran sayısının ikiye çıkması | Tek form + düz Türkçe durum cümlesi; `turkish-ux-reviewer` kapısı |

---

### Zorunlu kapılar

| Kapı | Kapsam | Odak |
|---|---|---|
| **`security-reviewer`** | 🔴 **ZORUNLU (PR-1 ve PR-2)** — tanımadığımız müşterilerin girdiği metnin **sunucuda çizilen fişe** aktığı yol + yeni yazma yüzeyi | Kontrol/ESC baytı **allowlist** ile mi reddediliyor (negatif desen değil) · satır/karakter sınırının **tek kaynakta** olduğu · uçların **üçünün de** admin-only olduğu ve kasiyerin `GET /settings`'ten alanı görmediği (K12-7) · yazma yolunda **`DELETE` olmadığı** (K9) · test-print ucunun yalnız seçilen **kendi** yazıcısına iş yazabildiği (çapraz-tenant `target_agent_id` yok) · audit payload'ında müşteri PII'si olmaması · serbest metin alanına müşteri verisi girilmesine karşı ekran uyarısı (KVKK) |
| **`db-migration-guard`** | `tenant_settings`'e additive kolon(lar) — **yeni tablo/policy/GRANT YOK** | Forward-only başlığı + **ACİL ROLLBACK** satırı · `SET lock_timeout` · **backfill olmadığı** (K3.1) · `tenant_settings`'in hâlâ ENABLE+FORCE olduğu ve `pg_policies`/`role_table_grants` çıktısının migration öncesi/sonrası **aynı** kaldığı (ölçüm, iddia değil) · mevcut `FOR ALL` policy'nin `DELETE`'i açtığının **not edilmesi** (bu ADR daraltmaz — K10) · `print_jobs`'a **dokunulmadığı** · paket anahtarı kolonunun **yalnız K5 kabul edildiyse** var olduğu · codegen diff'i **gözle** doğrulandığı |
| **`qa-engineer`** | Altın-bayt + fail-open + izolasyon + yetki | (1) **kolonlar `NULL` → baytlar fixture ile birebir** (kasa + paket; mutfak/iptal fixture'ları da değişmemeli); (2) `receipt_footer_lines NULL` vs `'{}'` **farklı** çıktı; (3) bozuk/şema-dışı değer → fiş **yine basılır**, `throw` yok; (4) taşan satır → **400**, sessiz kırpma yok; (5) kontrol baytı içeren girdi → **reddedilir**; (6) metin mutfak ve iptal fişine **basılmaz**; (7) (K5 kabulse) anahtar kapalı → otomatik paket fişi **yok** + `logger.info` sayacı, **elle** baskı **çalışır**; (8) "Varsayılana dön" sonrası satır **hâlâ var** ve sipariş açılabiliyor; (9) kasiyer: `GET /settings` yanıtında alan **yok**, `/settings/receipt` **403**; (10) çapraz-tenant: A'nın metni B'nin fişine **sızmaz**; (11) her sarım için **sök→KIRMIZI→geri sar→YEŞİL** + `current_user='app_tenant'`; (12) kill-switch açıkken kolonlar dolu olsa da **varsayılan** basılır; (13) test DB'si `pos_dev`'den **ayrı**; (14) ⚠️ **`Test Files` satırı okunur**, çıktı grep'le daraltılmaz ([[feedback_test_output_grep_hides_file_failure]]) |
| **`kapsam-kilidi-reviewer`** | K10 listesi | Tasarımcı/WYSIWYG · belge türüne göre metin · kopya/nüsha · logo · kağıt genişliği · yeni belge türü · KDV/vergi · fiziksel ayar · `print_jobs` şeması · claim hot-path'i · yeni cron/rol/env-sır · exe/config · onboarding → hiçbiri diff'te **görünmemeli**. *"Rakipte var"* gerekçesiyle eklenmiş alan → ⚠️ işaretlenir (ADR-046 K5) |
| **`hci-reviewer`** | Yeni "Fiş Ayarları" ekranı | ⚠️ **Önce `docs/hci/exceptions.md` okunur** (§2 web **44px**, §7 rozet deseni) · tek form + **zero-config** (zorunlu alan yok, boş-durum tuzağı yok) · "Varsayılana dön" ile "boşalt"ın ayrı ve anlaşılır olması · fiziksel aksiyon ("Test fişi bas") onay penceresi · mevcut ölçüler **büyütülmez**, görsel değişiklik **önce gösterilir** |
| **`turkish-ux-reviewer`** | Alan adları + durum cümleleri | "fiş"/"adisyon"/"masa" `docs/domain/glossary.md` ile uyum · ekranda **"agent" geçmez** · durum cümleleri **düz Türkçe** · "üst bilgi"/"alt bilgi"/"otomatik baskı" terimleri tutarlı · *"mutfak fişinde basılmaz"* açıklaması |
| **`i18n-key-checker`** | `admin.printSettings.*` | Hardcoded string **YOK** · anahtarlar `apps/web/src/i18n/locales/tr.json` içinde tanımlı · `count` adlı değişken **kullanılmaz** (çoğul tuzağı) · ⚠️ müşterinin girdiği **işletme metni** i18n'e konulmaz (K6.1 — yanlış ihlal bildirilmesin) |

---

### Kademeli uygulama planı

| # | Adım | Çıktı / kapı |
|---|---|---|
| **0** | ✅ ~~Dalga B kapanmış olmalı~~ (2026-11-14'te sağlandı). **Envanteri koddan yeniden say**: migration head · açık PR'lar · şablon ailesinin güncel dosya listesi + gömülü kapanış satırları · `tenant_settings` güncel kolonları · enqueue'ların `tenant_settings` okuma noktaları · paket fişinin **otomatik** tetikleyici çağrı yerleri (elle olanlardan ayrılarak) · RBAC matris/parite test dosyası | Kod okuma. [[feedback_adr_prewritten_inventory_restale]] |
| **1** | **Kabul özeti ürün sahibine gösterilir** (aşağıdaki bölüm; özellikle K5 paket anahtarı + Layout B; K12-2 çelişkisi 2026-11-17'de çözüldü) → açık onayla **Accepted** | Ürün sahibi. Onay yokken PR açılmaz |
| **2** | **PR-1** — render yolu, davranış-nötr, UI YOK (K11). **İlk commit = altın-bayt fixture'ları**, şablonlar değişmeden önce | `db-migration-guard` · `qa-engineer` · 🔴 `security-reviewer` |
| **3** | **PR-2** — uçlar + audit + RBAC + web ekranı + test fişi (K11) | 🔴 `security-reviewer` · `qa-engineer` · `hci-reviewer` · `turkish-ux-reviewer` · `i18n-key-checker` · `kapsam-kilidi-reviewer` |
| **4** | **Ön koşul: Dalga D kapanmış + bir tam servis günü temiz** (K11 öneri; ürün sahibi aksini seçebilir — madde 3) | [USER] |
| **5** | **Deploy (önce PR-1, davranış-nötr)** — `git push prod` + sunucuda pull; `shared-types` **build** şart ([[feedback_prod_deploy_push_prod_then_pull]]) | Kabul kanıtı: kolonlar **`NULL`**, canlı üç yazıcı akıyor, **kağıtta** fiş bugünküyle aynı ([USER]; 200 kanıt değildir). PR-2 ayrı deploy |
| **6** | **İlk gerçek metin — referans müşteride, restoran KAPALIYKEN** | Kağıt smoke (kasa + paket) + `audit_logs` kaydı + "Varsayılana dön" ile **geri dönüşün de** kağıtta doğrulanması + satırın hâlâ var olduğu (K9 reçetesi **çalıştırılarak** sınanır — [[feedback_ops_script_execute_not_review]]). Test fişi de bu pencerede bir kez basılır |
| **7** | **Kapanış** — kardeş artefaktlar | Checklist tamamlanmadan faz **kapatılmaz** |

---

### 🔴 Kardeş artefaktlar — implementer bu listeyi TAMAMLAMADAN fazı kapatmaz

| # | Dosya | Ne değişecek |
|---|---|---|
| 1 | `docs/roadmap-v51-coklu-sube.md` → PUSULA **Katman 1 "Yazıcı kuralları"** | Satıra **ADR-045** numarası + durum yazılır; *"yeni bir işletme-ayarları katmanı (şema + uç + ekran)"* ve *"`tenant_settings` 4 kolon"* ifadeleri bayat (koddaki sayım 6 kolon; iş artık `tenant_settings`'e kolon) → düzeltilir; *"Charter hedefini (2-3 işletme daha) doğrudan açan kalem"* gerekçesi ADR-046 S10'a işaretçiyle güncellenir |
| 2 | `apps/api/src/routes/settings.ts` docblock'u | *"v5.1 backlog (MVP DIŞI): fiş header, telefon, vergi no, KDV oranları"* notu → **fiş header/telefon ADR-045 ile kapandı; KDV/vergi no AÇIK kalır** (K10) diye düzeltilir. ⚠️ Beyan edilmiş ama uygulanmamış politika tersi: burada **uygulandı ama beyan güncellenmedi** olur ([[feedback_declared_policy_not_implemented]]) |
| 3 | `.claude/plans/active-plan.md` | Aktif plan bu faza çevrilir: adımlar + [USER] kalemleri (kağıt smoke, kapalı-restoran penceresi, geri-alma provası) |
| 4 | `.claude/memory/decisions.md` → **ADR-032 Amd2 K1** | İleri-referans: *"fiş üstündeki etiket AYRI katmandır"* cümlesi **ADR-045 ile o katmanın açıldığı** notuyla işaretlenir; fiziksel ayarların buluta kopyalanmaması reddi **teyit** edilir |
| 5 | `.claude/memory/decisions.md` → **ADR-032 Amd3 K5** | **Yalnız K5 kabul edilirse:** paket fişi otomatik tetikleyicisinin müşteri tarafından **kapatılabilir** hâle geldiği notu. Reddedilirse bu satır düşer |
| 6 | `.claude/memory/decisions.md` → **ADR-004 §7** | Şablon ailesinin **saf** kaldığı, metnin **parametre olarak** geldiği (şablon içinde DB okuması **yok**) teyidi |
| 7 | `.claude/memory/decisions.md` → **ADR-014 Amd2** | **Korundu (K12-3: hayır).** Amendment **gerekmez**; yalnız *"ADR-045 bunu ayarlanabilir yapmadı, ürün sahibi 2026-11-16'da teyit etti"* ileri-referansı |
| 8 | `docs/engineering/nfr.md` | Enqueue p95'inin **değişmediği** (kolonlar mevcut `tenant_settings` okumasına eklendi, ek sorgu yok); `print_jobs` hacmi değişmez |
| 9 | `docs/compliance/kvkk-data-inventory.md` | Yeni **müşteri** verisi doğmadığının kasıtlı kaydı + serbest metin alanının KVKK uyarısı. ⚠️ Satılan üründe bu metni **tanımadığımız** müşteriler giriyor; audit'te önce/sonra değerleri tutuluyor → ADR-046 K6 çerçevesinde (hesap sahibinin verisi) not düşülür |
| 10 | `docs/hci/exceptions.md` | Yeni bir sapma doğarsa kaydı; doğmazsa **"yeni sapma yok"** kasıtlı olarak yazılır |
| 11 | `docs/ops/deploy.md` | K9'un üç kademeli geri-alma reçetesi (**yalnız `UPDATE … SET NULL`, asla `DELETE`** + nedeni) + kill-switch env'inin anlamı, nerede set edildiği ve **restart gerektirdiği** |
| 12 | `docs/domain/glossary.md` | "fiş ayarı"/"üst bilgi"/"alt bilgi"/"deneme fişi" terimleri tek kaynağa yazılır |
| 13 | `docs/v3-reference/` | v3'ün yazıcı yapılandırma davranışı **kendi cümlelerimizle** özetlenir (READ-ONLY; kod satırı taşınmaz) — K1'in *"ihtiyaç v3 paritesi, çözümü değil"* iddiasının dayanağı burada yaşar |
| 14 | `.claude/memory/scratchpad.md` | Backlog notları: logo (K12-6) · belge türüne göre metin · nüsha ayarı · 58mm · mevcut `tenant_settings` `FOR ALL` policy'sinin daraltılması → **her biri gelirse ayrı ADR** |
| 15 | RBAC matrisi (ADR-002 §6) + parite testi | Yeni admin-only izin(ler); dosya adları faz açılırken teyit edilir |
| 16 | `project_settings_endpoint_scope` hafıza notu | *"/settings yalnız timezone"* kaydı → fiş metninin **ayrı admin-only uçta** yaşadığı notu |

---

### K12 — Ürün sahibine sorulan 10 soru ve **nihai cevaplar** (2026-11-14 + 2026-11-16)

**Nihai cevap tablosu** (revizyonun dayanağı; soruların ilk metni aşağıda tarihsel olarak duruyor, ara kayıtlar K13/K14'te):

| # | Soru (kısa) | 14 Kas cevabı | 16 Kas (nihai) | Bu ADR'deki sonucu |
|---|---|---|---|---|
| 1 | Üst/alt bilgi hangi fişlerde, türe göre mi? | *"Bizim fiş sistemimizdeki gibi olmalı ama fişlerde her işletme için kendi işletme ismi de yazmalı"* | **Evet, müşteri restoran adı dışında kendi yazısını (adres, telefon, "Afiyet olsun" gibi) ekleyebilir; HER FİŞTE AYNI metin** (müşteriye giden fişlerde) | Tür ekseni YOK → K2 `tenant_settings` kolonları; yeni tablo düştü. Ad zaten basılıyor |
| 2 | Kopya sayısı | *"Anlamadım"* (K13) · ⚠️ K14'te aynı güne *"istediği kadar fiş basabilmeli"* kaydı var | **Nüsha ayarı OLMASIN** (her fiş tek nüsha, bugünkü gibi) | K4 **tamamen düştü** · ⚠️ çelişki → Kabul özeti madde 2 |
| 3 | Kasa fişi otomatiği kapatılabilsin mi | *"Kapatabilir ama benimle tartışabilirsin"* | Gerekçe gösterildikten sonra (mobil hızlı öde masayı kapatır, o an basılmazsa telefondan bir daha basılamaz — ADR-014 Amd2): **HAYIR, hep basılsın** | K5 kasa = hayır; ADR-014 Amd2 aynen |
| 4 | Kağıtta "1/2" göstergesi | **Hayır** | — | Konu dışı (K4 düştü) |
| 5 | 58mm | *"Neredeyse herkes bizim kullandığımız fişleri kullanıyor"* | — | **Yalnız 80mm**, genişlik kodda sabit |
| 6 | Logo | **Şimdilik hayır** | — | K10, backlog |
| 7 | Kim görür/değiştirir | *"Admin görebilir"* | — | **Okuma VE yazma yalnız admin** (öneriden dar) — K7 |
| 8 | "Test fişi bas" | **Evet** (öneriye göre) | — | K7 |
| 9 | Zamanlama | *"Mantıksal sıraya göre"* | — | Dalga B'den sonra (sağlandı); prod deploy D'den sonra — K11 |
| 10 | Ayarları kim girer | *"Müşteri girebilmeli ama ben adisyo üyeliği alacağım ve oradan da ilham alırız takıldığımız noktalarda"* | — | **Ekran zorunlu** (K7). İlham meşru; *"Adisyo'da var"* tek başına gerekçe değil (ADR-046 K5; Bağlam soru 3) |

**Soruların ilk metni (2026-11-14, tarihsel):**

1. **Üst/alt bilgi satırları hangi fişlerde gerekiyor?** Yalnız **müşteriye giden** fişlerde (kasa + paket) mi, mutfak/iptal fişinde de mi? ⚠️ Bu sorunun cevabı **şemayı belirler**: "tür ekseni gerekmiyor, tek bir işletme adresi/telefonu yeter" derseniz K2'nin yeni tablosu **gereksizleşir** ve Alternatif 3 (`tenant_settings`'e iki kolon) doğru cevap olur — yani bu iş **belirgin biçimde küçülür**.
2. **Kopya sayısı pratikte hangi fişlerde >1 olacak ve üst sınır kaç olsun (2 mi, 3 mü)?** Sınır küçük tutulmasının sebebi: bölünmüş mutfak siparişinde **istasyon × kopya** çarpımı var.
3. **Kasa fişinin ödeme sonrası otomatik baskısı da kapatılabilir olsun mu?** ADR önerisi **hayır** — ADR-014 Amd2 *"mobil hızlı öde kasa fişini DAİMA basar"* diyor ve bunu bir ayarla tersine çevirmek para yolundaki yazılı bir kararı sessizce değiştirir. İstenirse **ADR-014'e amendment** gerekir.
4. **Kopyalı baskıda kağıdın üstünde "1/2" göstergesi olsun mu?** ADR önerisi **hayır** — Amd3 K7'de siz kâğıda bakarak `Fiş 1/2` göstergesini kaldırmıştınız.
5. **Aday işletmelerden biri dar kağıt (58mm) kullanıyor mu / kullanacak mı?** Cevap **evet** ise bu, bir ayar değil **ayrı bir render kalibrasyon ADR'si**dir ve bu fazın dışındadır; **hayır** ise genişlik kodda sabit kalır.
6. **Logo / görsel fişte gerekecek mi?** ADR kapsam dışı bıraktı (yeni depolama + boyut kalibrasyonu + raster yüzeyi). v5.1+ backlog'a mı yazılsın, yoksa hiç mi?
7. **Bu ayarları kim düzenleyebilir / kim görebilir?** Yazma **admin** (öneri). Okuma da yalnız admin mi, kasiyer/müdür de görsün mü?
8. **"Test fişi bas" düğmesi kabul mü?** İş **gerçek kuyruktan** geçer ve **gerçek kağıt** harcar (tarayıcıda maket önizleme **yapmıyoruz** — tek dürüst önizleme gerçek çıktıdır). Alternatif: test baskısı hiç olmasın, müdür gerçek bir siparişle görsün.
9. **Zamanlama:** kodlama **Dalga B'den sonra** mı başlasın (ADR önerisi, PUSULA #0 ile uyumlu), yoksa **A-D'nin tamamı** bittikten sonra mı? Dalga D (canlı rotasyon) aynı dükkan PC'sine dokunuyor; ikisi iç içe girerse bir arıza çıktığında **atıf belirsizleşir**.
10. **İkinci işletme geldiğinde bu ayarları kim girecek — biz mi (script/SQL), onlar mı (ekran)?** Cevap *"biz gireceğiz"* ise **PR-3 (web ekranı) bu faza girmek zorunda değildir** ve iş bir ekran kadar küçülür; *"onlar girecek"* ise ekran zorunludur ve K7'nin zero-config disiplini kritik hâle gelir.

---

### Kabul özeti — ürün sahibine AÇIKÇA gösterilecekler (Accepted'dan önce)

Sade dille, her biri tek cümle cevap ister:

> ✅ **2026-11-17: ürün sahibi yedi maddenin tamamını önerilen varsayılanlarla kabul etti** → madde 1 = **evet** (anahtar eklenir), madde 3 = **hayır** (kurye fişi metin almaz).

1. ✅ *(Kabul: evet)* **Paket fişinin otomatik basılması kapatılabilsin mi?** (K5) Bu sizin sorduğunuz bir şey değildi; **biz önerdik**. Bugün paket siparişi açılınca ve ürün eklenince paket fişi kendiliğinden basılıyor (sizin seçiminiz). Başka bir restoran bunu istemeyebilir diye ekranda *"Paket fişi otomatik basılsın"* anahtarı öneriyoruz; kapalıyken de **"Yazdır" düğmesi her zaman basar**. *Evet* → anahtar eklenir. *Hayır* → hiç eklenmez, iş biraz daha küçülür.
2. ✅ **Nüsha (kopya) — CEVAPLANDI (2026-11-17):** *"otomatik çıkan fişlerden sonra kullanıcı manuel olarak istediği kadar fiş basabilir."* Otomatik baskı tek nüsha; ek nüsha "Yazdır" düğmesiyle, sınırsız — bu bugün zaten çalışıyor, nüsha ayarı eklenmez (K4).
3. ✅ *(Kabul: hayır)* **Paket siparişinde mutfaktan çıkan kurye fişine de sizin metniniz basılsın mı?** Öneri **hayır**: metin kasa fişinde ve kasadan çıkan paket fişinde basılır; mutfak yazıcısından çıkan fişler (kurye fişi dahil) bugünkü gibi kalır.
4. **Okuma da yalnız yönetici (admin):** kasiyer bu metni ekranda hiç görmez (cevabınız 7'nin uygulanışı).
5. **Kendi yazdığınız alt bilgi tek punto basılır.** Bugünkü iki büyüklükteki *"Afiyet olsun / Teşekkür ederiz"* yalnız siz hiçbir şey yazmadığınızda (varsayılanda) kalır. Punto/hiza seçimi yok.
6. **Sıra:** kod hemen yazılabilir; ama canlıya alma **Dalga D (restoran kapalıyken yapılacak anahtar değişimi) bittikten ve bir gün sorunsuz geçtikten sonra** — iki değişiklik aynı güne düşerse bir sorun çıktığında sebebini ayıramayız.
7. **Bu ekrandan işletme adı değişmez** (o, kayıt ekranının işi — ayrı ADR).

---

### Referanslar

- **Kod (faz açılırken **yeniden** okunacak; bu liste dondurulmaz):** `apps/api/src/print/templates/` (şablon ailesi + paylaşılan yerleşim katmanı) · `apps/api/src/print/enqueue-*.ts` (`tenant_settings` okuması + tetikleyiciler; `enqueue-bill-job.ts:143-160`) · `apps/api/src/print/templates/{bill,packing,kitchen}-receipt.ts` (gömülü kapanış satırları) · `apps/api/src/routes/orders.ts` + `routes/payments.ts` (enqueue çağrıları, `withTenant`) · `apps/api/src/routes/settings.ts` (v5.1 backlog notunun kaynağı; GET admin+cashier) · `packages/db/migrations/061_rls_tenant_settings.sql` (ENABLE+FORCE, `FOR ALL` policy) · `packages/db/migrations/028_fix_populate_order_store_date_smallint_cast.sql` (`tenant_settings missing` → sipariş INSERT engeli) · `apps/api/src/routes/printers.ts` + `apps/web/src/features/admin/PrintersPage.tsx` (kardeş yüzey, **dokunulmaz**) · `apps/api/src/utils/tenant-info.ts` (`withTenant` + `leftJoin` sessiz-null tuzağının kayıtlı emsali) · `apps/api/src/audit/writeAudit.ts` · `packages/shared-types/src/{printer,audit}.ts` · `packages/shared-domain/src/audit/allowed-keys.ts`
- **Şema:** `packages/db/migrations/` → `tenant_settings` RLS migration'ı · `agents` tablosu ve RLS'i · `000_init.sql`'deki `audit_logs.event_type` **deseni** (enum değil) — **head faz açılırken yeniden sayılır**
- **Dokümanlar:** `docs/roadmap-v51-coklu-sube.md` (PUSULA Katman 1) · **ADR-046** (K3 S10, K4, K5, K7 — satılan ürün) · `docs/project-charter.md` ("hedef değil" listesi; ADR-046 K8 ile güncellenecek) · `docs/hci/exceptions.md` §2/§7 · `docs/hci/pos-checklist.md` · `docs/engineering/definition-of-done.md` · `docs/engineering/nfr.md` · `docs/domain/glossary.md` · `docs/compliance/kvkk-data-inventory.md` · `docs/ops/deploy.md`
- **Dersler:** [[feedback_adr_prewritten_inventory_restale]] · [[feedback_adr_sibling_drift]] · [[feedback_code_contradicts_documented_rollback]] · [[feedback_negative_guarantee_stays_green]] · [[feedback_declared_policy_not_implemented]] · [[feedback_generic_rls_policy_covers_all_commands]] · [[feedback_rls_test_harness_app_tenant_role]] · [[feedback_verify_role_switch_with_current_user]] · [[feedback_zod_schema_silently_drops_field]] · [[feedback_shared_types_enum_ripples_to_both_apps]] · [[feedback_ts_generated_vs_db_constraint]] · [[feedback_codegen_jsdoc_from_comment]] · [[feedback_soft_delete_actor_fk_check]] · [[feedback_pr_merge_collision_avoidance]] · [[feedback_db_check_constraint_local_skip]] · [[feedback_enum_migration_incremental_test]] · [[feedback_local_test_db_separate]] · [[feedback_test_output_grep_hides_file_failure]] · [[feedback_negative_control_wrong_reason]] · [[feedback_read_hci_exceptions_before_threshold_work]] · [[feedback_touch_target_is_ergonomic_constant]] · [[feedback_simple_first_ui]] · [[feedback_v3_screenshots_reference]] · [[feedback_visual_decisions_render_real_output]] · [[feedback_calibrate_physical_constants_on_paper]] · [[feedback_destructive_op_live_hardware_warn_hard]] · [[feedback_ops_script_execute_not_review]] · [[feedback_prod_deploy_push_prod_then_pull]] · [[feedback_ssh_psql_quote_nesting]] · [[feedback_deletion_breaks_security_signal]]

### K13 — Ürün sahibinin cevapları (2026-11-14) · ADR **hâlâ Proposed**: iki madde açık

> ⚠️ **TARİHSEL ARA KAYIT (2026-11-14).** Nihai cevaplar **K12'nin cevap tablosundadır** (2026-11-16 dahil). Bu bölüm değiştirilmeden korunur; özellikle satır 2 ve 3 sonradan kesinleşti.

K12'nin on sorusundan **sekizi cevaplandı**. İki tanesi açık kaldığı için durum Accepted'a çevrilMEDİ.

| K12 | Cevap | Sonucu |
|---|---|---|
| 1 · Üst/alt bilgi fiş türüne göre mi? | **"Bizim fiş sistemimizdeki gibi olmalı"** → tür ekseni YOK, her fişte aynı | 🟢 **İŞ KÜÇÜLDÜ: `tenant_print_settings` tablosu GEREKSİZ.** K2 yeniden yazılmalı → `tenant_settings`'e **iki kolon** (`receipt_header_lines`, `receipt_footer_lines`) yeter. Yeni tablo, force-RLS kurulumu ve komut-spesifik policy işi **düşer** |
| 1b · "her işletme kendi adını yazdırsın" | — | ✅ **ZATEN ÇALIŞIYOR, iş yok.** `enqueue-bill-job.ts:160` → `tenant_header: tenant.name`; fiş başlığı tenant kaydından geliyor, her işletme kendi adını basıyor. Yapılandırma eklenecek olan **ek satırlar** (telefon, teşekkür notu vs.) |
| 2 · Kopya sayısı | ❓ **AÇIK** — ürün sahibi *"anlamadım"* dedi, sade dille yeniden sorulacak | Kapsam belirsiz |
| 3 · Kasa fişi otomatiği kapatılabilsin mi | 🟡 **"Kapatabilir ama benimle tartışabilirsin"** → karar **tartışmaya açık** | ⚠️ Kanıt ADR-014 **Amd2**'de: mobil hızlı ödeme masayı kapatıp boşalttığı için **fiş ödeme anında basılmazsa HİÇ basılamıyor**; ürün sahibi bunu **canlıda yaşamıştı**. Web'de seçim **zaten var** (`pay_and_close` hiçbir şey basmaz — ADR-014 K7 opt-in). Öneri: **web'deki seçim korunur, mobil zorunlu kalır**; işletme-başı "kasa fişini hiç basma" anahtarı EKLENMEZ |
| 4 · Kağıtta "1/2" göstergesi | **Hayır** | Kapsam dışı, kesinleşti |
| 5 · 58mm kağıt | **"Neredeyse herkes bizim kullandığımız fişleri kullanıyor"** → yalnız 80mm | 🟢 Ayrı render ADR'si **gerekmiyor** |
| 6 · Logo | **Şimdilik hayır** | Backlog'a |
| 7 · Kim görür/düzenler | **"Admin görebilir"** | Yazma + okuma **admin**; müdür/kasiyer kapsamı dışı |
| 8 · Kabul testi gerçek kağıt | **Öneri kabul** | DoD: gerçek kuyruktan test fişi, kağıtta doğrulama |
| 9 · Zamanlama | **"Mantıksal sıraya göre"** → Dalga B'den sonra | K11 değişmedi |
| 10 · Ayarları kim girer | **"Müşteri girebilmeli"** | 🔴 **Web ekranı (PR-3) KAPSAMDA KALIYOR.** Hedef kararı self-servis olduğu için tutarlı |

**Accepted olması için kalan:** ① kopya sayısı (K12-2) ② kasa fişi tartışması (K12-3). İkisi kapanınca K2 ve K4 yeniden yazılır (tablo → iki kolon), sonra Accepted.

⚠️ **Kardeş artefakt:** K2'nin değişmesi `docs/roadmap-v51-coklu-sube.md`'deki *"yeni bir işletme-ayarları katmanı (şema + uç + ekran)"* ifadesini de küçültür — faz açılırken ikisi birlikte düzeltilir.

### K14 — Kalan iki soru da cevaplandı (2026-11-14) → **K12 TAMAM**

> ⚠️ **TARİHSEL ARA KAYIT — ÜSTÜ ÇİZİLDİ (2026-11-17).** Satır 2 (*"istediği kadar fiş"* + tavan 5) **2026-11-16 cevabıyla geçersiz**: nüsha ayarı YOK (K4 düştü). 16 Kas'ta soru yeniden sorulurken bu satırın 14 Kas cevabı *"anlamadım"* olarak aktarıldı (K13 satır 2 de öyle diyor); iki kayıt 2026-11-17'de ürün sahibince **uzlaştırıldı**: *"istediği kadar"* = elle tekrar baskı (bugün var), otomatik baskı tek nüsha → K4. Satır 3'ün sonucu 16 Kas'ta **aynı yönde kesinleşti** (kasa = hep basılsın). Aşağıdaki gövde ve *"bu yazım işi fazın ilk PR'ında yapılır"* cümlesi değiştirilmeden korunur; o yazım işi **2026-11-17 revizyonunda ADR'nin kendisinde yapıldı**, PR'a bırakılmadı.

| K12 | Cevap | Sonucu |
|---|---|---|
| 2 · Kopya sayısı | **"İstediği kadar fiş basabilmeli işletme"** → üst sınır YOK | ⚠️ **Uygulamada sınırsız BIRAKILAMAZ, gerekçesi aşağıda.** Karar: alan serbest girilir ama **makul bir tavan** (öneri **5**) doğrulamayla zorlanır; tavana takılan kullanıcıya Türkçe açıklama gösterilir. Sebep: kopya sayısı **enqueue'da N satır** üretiyor (K4) → yanlışlıkla girilen `99` doksan dokuz iş yazar, baskı kuyruğunu tıkar ve mutfak fişi arkada kalır. Bu bir kullanıcı hatası sınıfı, bir özellik kısıtı değil. **Tavanın değeri ürün sahibine ayrıca teyit edilecek**; "sınırsız" niyeti kaydedildi |
| 3 · Kasa fişi otomatiği | **"Dediğin gibi olsun"** → öneri kabul | ✅ **Web'deki seçim korunur** (`pay_and_close` basmaz, `pay_and_print_close` basar — ADR-014 K7) · **mobil zorunlu kalır** (ADR-014 Amd2: hızlı ödeme masayı boşaltıyor, fiş o an basılmazsa HİÇ basılamıyor; ürün sahibi bunu canlıda yaşadı) · **işletme-başı "kasa fişini hiç basma" anahtarı EKLENMEZ** |

**Durum:** K12'nin on sorusu da cevaplandı. ADR **Accepted'a çevrilmeye hazır**, ancak öncesinde K2 ve K4 gövdesi yeniden yazılacak (tablo → `tenant_settings`'e iki kolon; kopya tavanı) — ✅ *bu yazım işi fazın ilk PR'ında yapılır, Accepted ondan sonra damgalanır.*

<!-- ADR-045 ACCEPTED 2026-11-17 (ürün sahibi; K5 paket anahtarı EVET, Layout B metin HAYIR, nüsha = elle Yazdır), REVİZE 2026-11-17 (PUSULA Katman 1 "yazıcı kuralları" = ADR-046 K3 S10). K12'nin 10 sorusu cevaplandı (14 + 16 Kas); Accepted için ürün sahibinin AÇIK onayı bekleniyor ("Kabul özeti" 7 madde: ① K5 paket fişi otomatik baskı anahtarı ADR'nin KENDİ önerisi, sorulmadı · ② K12-2 kayıt çelişkisi — K14 "istediği kadar" vs 16 Kas "nüsha olmasın", 16 Kas esas alındı · ③ mutfak Layout B kurye fişine metin basılmaz önerisi · ④ okuma da admin · ⑤ özel alt bilgi tek punto · ⑥ deploy Dalga D'den sonra · ⑦ işletme adı bu ekrandan değişmez). KAPSAM: müşteriye giden fişin (kasa + paket) ÜST/ALT BİLGİ metni, HER FİŞTE AYNI (tür ekseni YOK); nüsha ayarı YOK; logo yok; yalnız 80mm; kasa otomatiği KAPATILAMAZ (ADR-014 Amd2 korunur); mutfak/iptal otomatiği asla. K2: yeni tablo DÜŞTÜ → `tenant_settings`'e `receipt_header_lines TEXT[] NULL` + `receipt_footer_lines TEXT[] NULL` (+ yalnız K5 kabulse `packing_auto_print_enabled BOOLEAN NOT NULL DEFAULT true`); tablo zaten ENABLE+FORCE (mig 061), yeni policy/GRANT YOK; enqueue zaten `tenant_settings` okuyor → EK SORGU YOK; audit `tenant_settings.receipt_updated` (dört yer); okuma+yazma ayrı admin-only uç, kasiyerin `GET /settings`'i alanı GÖRMEZ. K3: varsayılan = kolon NULL, backfill/tohumlama YOK; NULL (gömülü kapanış) ≠ '{}' (hiç alt bilgi); altın-bayt testi. K6 (aynen): allowlist kontrol-baytı reddi, sınır renderer'dan ölçülür tek sabitte, taşma 400, sessiz kırpma yasak. K7: tek form + zero-config, "Varsayılana dön" ≠ "boşalt", "Test fişi bas" gerçek kuyruktan + "DENEME FİŞİ" ibaresi. K9: geri alma = UPDATE … SET NULL; 🔴 ASLA DELETE — `tenant_settings` satırı silinirse sipariş INSERT'i durur (mig 028 trigger) ve mevcut FOR ALL policy DELETE'i açıyor; üç kademe ekran · SQL · env kill-switch; render anında FAIL-OPEN. K11: kodlama başlayabilir (Dalga B 14 Kas'ta indi); PROD DEPLOY Dalga D + bir temiz servis günü SONRASI (atıf belirsizliği); İKİ PR: PR-1 render yolu davranış-nötr (fixture ilk commit) · PR-2 uçlar+ekran+test fişi. Ölçek gerekçesi ADR-046 K7 ile yeniden yazıldı: tasarımcı RED satılan üründe GÜÇLENDİ (tek kişilik destek × çok müşteri; özellik yarışı hedef dışı). K13/K14 tarihsel ara kayıt. -->

