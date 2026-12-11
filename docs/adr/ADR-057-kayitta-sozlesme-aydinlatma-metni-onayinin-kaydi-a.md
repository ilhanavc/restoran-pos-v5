## ADR-057: Kayıtta sözleşme + aydınlatma metni onayının kaydı (ADR-046 K3-S8) — **RLS'siz iki platform tablosu** (metin sürüm **kütüğü** + **onay defteri**), yazma yalnız ADR-055 `signup_complete` içinde, defter **yetki + tetikleyiciyle değiştirilemez** (UPDATE/DELETE/TRUNCATE herkese kapalı, `migrator` dahil); kanıt = **tür + sürüm + SHA-256 içerik özeti + zaman + kullanıcı + e-posta/IP HMAC'i** (düz IP ve tarayıcı bilgisi **yok**); taslak metin **kaydedilemez** (kütükte satır yoksa kayıt tamamlanamaz); yeniden onay **ertelendi** ama ikinci sürümün yayınına kapı

- **Durum**: Accepted (2026-12-03 — ürün sahibi S1-S5'i önerilen şıklarla aynen kabul etti: "Hepsini kabul") · **Amd 2026-12-08** (hukukçu onayı olmadan geçici yayın — ürün sahibi kararı; aşağıda)
- **Tarih**: 2026-12-03
- **İlişki**: **ADR-046 K3-S8** (bu ADR'nin kalemi) · **K10 S8 satırı** ("asgari alan seti … ve değiştirilemezlik; IP kişisel veridir → aydınlatma metninde") · **K6** (metinlerin içeriği hukukçu işi) · **ADR-055** K2 (iki ayrı, önceden işaretsiz kutu) · K3.2 `p_consents jsonb` · K3.3 `signup_complete` (onay kaydı aynı transaction'da) · K3.5 (fonksiyon kendi doğrular) · K6.2 (HMAC özetleri) · **K9 satır 5** · **ADR-054** (RLS'siz yeni tablo = `REVOKE ALL` + en dar GRANT + bekçi satırı; SF-i) · **ADR-056** (`SIGNUP_HMAC_PEPPER`, `email:` öneki, kanonik adres; PR-5 notu: platformun abonelere metni ayrıdır) · S7 (silme/saklama — bu ADR yalnız S8 tablolarının S7'ye bıraktığı kuralı yazar) · ADR-049 / ADR-047 K5 (`rollback-compat`)
- **Bu ADR ne DEĞİL:** sözleşme ve aydınlatma metinlerinin **içeriği** (hukukçu, ADR-046 K6) · kayıt akışı, form, rate limit (ADR-055) · yeniden onay ekranı/akışı (K5 — ertelendi, kapıya bağlandı) · ticari elektronik ileti / pazarlama izni (yok — ADR-056 K1) · restoranın **kendi müşterilerine** verdiği aydınlatma (`aydinlatma-metni-taslak.md`, ayrı konu) · S7 veri silme akışının kendisi.

### Bağlam

**Neden şimdi.** ADR-055 PR-1 `signup_complete`'i yazacak ve onay kaydını **aynı transaction'da** yazmak zorunda (K3.3); ama tablo tasarımını bilinçli olarak S8'e bıraktı. S8 kararı inmeden ADR-055 PR-1 yazılamaz. Kalem küçüktür; asıl risk **kanıt değerini** (hangi metni, kim, ne zaman onayladı — sonradan değiştirilemez biçimde) ile **veri minimizasyonunu** (IP kişisel veri) birlikte doğru kurmaktır.

**Koddan ölçülen bugünkü durum (2026-12-03):**

| # | Bulgu | Kaynak |
|---|---|---|
| (a) | Kodda tespit: son migration **`077`** (`077_create_email_deliveries.sql`); ADR-055 PR-1 için not edilen numara `078` (ADR-056 uygulama notu); `signup_*` tabloları/fonksiyonları ve `app_signup` rolü **henüz yok** | `packages/db/migrations/` · bu dosya ADR-056 "migration numarası" notu |
| (b) | Kodda tespit: onay/sözleşme kaydına dair **hiç kod yok** — `apps/`, `packages/` içinde `consent`/`terms_version` eşleşmesi yok (eşleşmeler yalnız `docs/`, `CLAUDE.md`, ajan tanımları, bir deploy betiği) | grep |
| (c) | Kodda tespit: varsayılan yetkiler yeni her tabloya **`app_tenant`'a SELECT/INSERT/UPDATE/DELETE, `app_admin`'e SELECT** verir → yeni RLS'siz tablo **açıkça `REVOKE ALL`** ister (075/077 deseni) | `000_init.sql:477-488` |
| (d) | Kodda tespit: `audit_logs`'un değiştirilemezliği **yalnız RLS policy** ile (SELECT + INSERT var, UPDATE/DELETE policy yok → `app_tenant` sessiz 0 satır); silme yalnız BYPASSRLS `cron_purger` (2 yıl). Tablo sahibi `migrator`'a karşı koruma **yok**. Tetikleyiciyle değiştirme reddinin emsali: `orders_reject_temporal_update` | `063_rls_audit_logs.sql:114-158` · `000_init.sql:274` · `apps/api/src/cron/ttl-cleanup.ts:11,438+` |
| (e) | Kodda tespit: bekçinin beyaz listesi kodda `CATALOG_GUARD_POLICY.rlsFreeTables` / `.securityDefinerFunctions` (`RLS_FREE_TABLES` adı yalnız ADR metninde); yeni RLS'siz tablo **üç yerde** satır ister: politika · `catalogStartupCheck.test.ts` sahte anlık görüntüsü · `catalog-guard.test.ts` sahte anlık görüntüsü; CI entegrasyon testi migration listesi + migration içi DO-bloğu öz-denetiminin negatif testleri (`runSelfCheckAfter`) | `packages/db/src/catalog-guard.ts:115-141` · `apps/api/src/config/catalogStartupCheck.test.ts:18-75` · `packages/db/src/catalog-guard.test.ts:58` · `packages/db/src/__tests__/catalog-guard.integration.test.ts:52,222-238,451-470` |
| (f) | Kodda tespit: IP bugün üç biçimde: `refresh_tokens.ip_address` **düz** (37 günde NULL'lanır) · `email_deliveries` alıcıyı `HMAC-SHA256(SIGNUP_HMAC_PEPPER, 'email:' ‖ kanonik adres)` tutar · ADR-055 K6 IP'yi HMAC'le 30 gün tutar (**önek tanımsız**). Denetim izinde `ip_hash` anahtarı izinli ama *Doğrulanmamış:* yazan kod bulunamadı | `ttl-cleanup.ts:698+` · `077:16-17,114-115` · `allowed-keys.ts:4` · `kvkk-data-inventory.md:75,146,322` |
| (g) | Kodda tespit: kullanıcılar **kalıcı silinir** (FK'ler `SET NULL`); `email_deliveries.tenant_id` `ON DELETE SET NULL` | `018_users_hard_delete.sql:15-58` · `077:54` |
| (h) | Kodda tespit: tek yayındaki hukuki metin emsali `/privacy` — kimliksiz sayfa, metin JSX'te sabit, `LAST_UPDATED` tarihli, i18n istisnası bilinçli; **sürüm kimliği/özeti yok**. Aydınlatma taslağı **restoranın müşterilerine** yöneliktir; platformun **abonelere** vereceği sözleşme + aydınlatma metni **yazılmadı** (ADR-056 PR-5 notu) | `apps/web/src/features/legal/PrivacyPolicyPage.tsx:1-36` · `docs/compliance/aydinlatma-metni-taslak.md` |
| (i) | Kodda tespit: canlı işletmeler (`dilan-pide` = `TENANT_ID`, `demo`) bootstrap/ops ile açıldı; onay kutusu hiç gösterilmedi → **onay satırı olmayacak** | `apps/api/scripts/bootstrap-prod.ts` (ADR-055 bulgu a) |
| (j) | *Doğrulanmamış (ADR-056 notundan, `deploy.md` okunmadı):* `SIGNUP_HMAC_PEPPER` **döndürülmez** — onay kanıtının HMAC eşleşmesi buna dayanır | ADR-056 PR-5 uygulama notu |

### Kapsam kapısı (ADR-046 K4)

1. v3'te var mı? Hayır. 2. K3'te mi? Evet — **S8**, adıyla. 3. "Hedef değil"de mi? Hayır. 4. PUSULA sırası? Evet — ADR-055 PR-1'in ön koşulu ve K9 satır 5. → ✅ Kapsamda.

### K1 — Yerleşim ve değiştirilemezlik: RLS'siz platform tablosu, yazma yalnız `SECURITY DEFINER` içinde

| | Seçenek | Karar |
|---|---|---|
| A | İşletmeye bağlı force-RLS tablo (`tenant_id` + `withTenant`) | Red: kanıt **platformun** (hesap sahibine karşı veri sorumlusu biziz, ADR-046 K6); işletme silinince (S7) `CASCADE`/RLS ile birlikte gitmemeli; restoran yöneticisinin kendi onay satırını okuyup/yazması amacı yok |
| **B** | **RLS'siz platform tablosu; INSERT yalnız `signup_complete` (sahibi `migrator`) içinden; hiçbir uygulama rolüne tablo yetkisi yok; UPDATE/DELETE/TRUNCATE tetikleyiciyle herkese kapalı** | ✅ **Seçilen** |
| C | Onayı `audit_logs`'a olay olarak yazmak | Red: payload PII'siz allow-list (000_init CHECK), 2 yıl sonra silinir, `app_tenant` okur; sürüm kütüğüne FK kurulamaz |
| D | B + hash zinciri (her satır öncekinin özetini taşır) | Red (şimdilik): `migrator` güven çapası zaten; hacim küçük; yedekler ikinci tanık. Uyuşmazlık çıkarsa amendment |

1. **`legal_acceptances` (onay defteri) yetkileri:** `REVOKE ALL` → `app_tenant` **hiç**, `app_signup` **hiç** (fonksiyon sahibi yazar), `cron_purger` **hiç** (silme S7 ile gelir, K4), `app_admin` **SELECT** (ops okuma). Bekçi politikasına satır.
2. **Tetikleyici (yetkiye ek, ikinci kat):** `BEFORE UPDATE OR DELETE … FOR EACH ROW` ve `BEFORE TRUNCATE … FOR EACH STATEMENT` → `RAISE EXCEPTION` (rol fark etmeksizin, `migrator` dahil). Fonksiyon **`SECURITY INVOKER`** (bekçinin SECDEF listesine girmez). Gerekçe (bulgu d): `audit_logs` deseni sahibe karşı korumaz; S8'in özü "değiştirilemezlik"tir. Tetikleyiciyi düşürmek bir migration ister → PR incelemesinde görünür; kabul edilen sınır budur.
3. **Migration içi öz-denetim (075/077 deseni):** yetki kümesi birebir + RLS kapalı + **iki tetikleyici var ve `tgenabled = 'O'`**; sapma → `RAISE`, parti geri alınır.
4. **Testler:** `app_tenant`/`app_signup`/`cron_purger` her komut → `42501` · `migrator` UPDATE/DELETE/TRUNCATE → tetikleyici hatası · **negatif kontroller:** (i) bekçi politikasından satırı sil → `table-without-rls` KIRMIZI; (ii) `GRANT UPDATE … TO app_tenant` → öz-denetim RAISE; (iii) tetikleyiciyi `DISABLE` et → öz-denetim RAISE; hata mesajı okunur ([[feedback_negative_control_wrong_reason]]).

### K2 — Alan seti: kanıt için gereken, fazlası değil

| Kolon | Tür / kural | Neden |
|---|---|---|
| `id` | UUID PK | — |
| `tenant_id` | UUID NOT NULL, **FK yok** | İşletme silinse de satır kalır (K4); FK `SET NULL` kanıtı koparırdı |
| `user_id` | UUID NOT NULL, **FK yok** | Kullanıcı kalıcı silinebilir (bulgu g); kimlik kanıtını `email_hmac` taşır |
| `email_hmac` | `^[0-9a-f]{64}$` — ADR-056 ile **aynı** tanım: `HMAC-SHA256(SIGNUP_HMAC_PEPPER, 'email:' ‖ kanonik adres)` | Uyuşmazlıkta "bu adresin sahibi onayladı" kanıtı: iddia edilen adres özetlenip eşleştirilir; düz adres çoğaltılmaz |
| `document_kind` | `terms` \| `privacy_notice` (TEXT + CHECK) | ADR-055 K2'nin iki kutusu; her kutu **ayrı satır** |
| `document_version` | `^[0-9]{4}-[0-9]{2}-[0-9]{2}(\.[0-9]+)?$` (yayın tarihi) | İnsan okur |
| `content_sha256` | `^[0-9a-f]{64}$`; `(document_kind, document_version, content_sha256)` → kütüğe **FK** | "Tam olarak hangi metin" — dosya taşınsa/yeniden biçimlense de kanıt bayt düzeyinde |
| `accepted_at` | TIMESTAMPTZ NOT NULL | **Kutunun işaretlendiği an** = başvuru anı (`signup_requests.created_at`), doğrulama anı değil |
| `ip_hmac` | `^[0-9a-f]{64}$`, NULL olamaz — `HMAC-SHA256(SIGNUP_HMAC_PEPPER, 'ip:' ‖ IP)` | ADR-046 K10 "IP" alanı; düz IP yerine (aşağıda) |
| `via` | `signup` \| `reconsent` (CHECK) | `ops` **yok**: işletmeci müşteri adına onay veremez (bulgu i) |
| `created_at` | `now()` | Satırın yazıldığı an (doğrulama anı) |

1. **IP biçimi — seçenekler:** düz IP (en güçlü kanıt; ama kişisel veri yıllarca düz durur, envanterdeki "yazım anında maskeleme yok" boşluğunu büyütür) · `/24` kırpma (kanıt değeri belirsiz, yine kişisel veri) · **HMAC** ✅ — uyuşmazlıkta iddia edilen IP (ör. İSS kaydı) özetlenip **eşleşme** kanıtlanır; sızıntıda IP okunmaz. Bilinen sınır: IPv4 uzayı küçük, pepper sızarsa kaba kuvvetle çözülür → pepper'ın gizliliği bu kanıtın da gizliliğidir. *Doğrulanmamış → hukukçu:* HMAC'in ispat için yeterliliği.
2. **Tarayıcı bilgisi (user agent): tutulmaz.** Kanıt değeri düşük (taklit edilir), parmak izi niteliği taşır (ADR-055 K6.1 "cihaz parmak izi alınmaz" ile tutarlı).
3. **Önek kuralı:** ADR-055 K6.2'nin IP özeti de `'ip:'` önekiyle tanımlanır → `signup_request_create`'e giden `p_ip_hmac` ve `p_email_hmac` değerleri onay satırına **aynen** taşınır; yeni parametre açılmaz (K6). ADR-055'e amendment notu (kardeş #4).

### K3 — Metin sürümleri: depoda dosya + DB'de **sürüm kütüğü**; taslak kaydedilemez

1. **Kanonik metin:** `docs/legal/<kind>/<version>.md` (UTF-8, LF). Yayınlanmış bir sürüm dosyası **asla değişmez**; değişiklik = yeni dosya + yeni sürüm. Web kayıt sayfası metni bu dosyadan derler (Vite `?raw`; *Doğrulanmamış:* `apps/web` kökü dışından içe aktarmanın üretim derlemesinde sorunsuz olduğu → PR-2). Özet: dosyanın ham baytlarının SHA-256'sı.
2. **Manifest:** `packages/shared-types` içinde `LEGAL_DOCUMENTS = { terms: { version, sha256 }, privacy_notice: { … } }` — **API ve web'in "güncel sürüm" bilgisinin tek kaynağı**. CI testi: manifestteki özet = dosyanın gerçek özeti; yayınlanmış sürüm dosyalarının özeti değişmez (dosya listesi + özet anlık görüntüsü).
3. **Kütük `legal_document_versions`** (RLS'siz): `document_kind`, `document_version`, `content_sha256`, `published_at`, `superseded_at NULL`; birincil anahtar üçlü; her türde en çok bir `superseded_at IS NULL` (kısmi tekil indeks). Yetki: `app_tenant` **SELECT** (açılış kontrolü; PII yok), `app_admin` SELECT, diğerleri hiç; aynı değiştirilemezlik tetikleyicisi **yalnız** `superseded_at`'in NULL→değer geçişine izin verir. Satırı **migration koymaz**: prod'a yalnız ops betiği `legal-publish.ts` (`migrator`) yazar.
4. **Taslak kapısı (çift kat):** (i) `legal-publish.ts` dosyada `<!-- TASLAK -->` işareti varsa ya da `--approved-by-lawyer <tarih>` verilmezse **reddeder**; (ii) kütükte iki türün de güncel satırı yoksa `signup_complete` RAISE eder → **hukukçu metni gelmeden prod'da hiçbir onay satırı yazılamaz**. Test/yerel ortam fikstürle kütüğe sahte sürüm koyar.
5. **Açılış kontrolü (ADR-056 K4.5 deseni):** `SIGNUP_ENABLED=1` iken manifestteki (tür, sürüm, özet) kütüğün güncel satırıyla birebir değilse kayıt uçları **404** + Sentry; API düşmez (restoranın servisi etkilenmez).

### K4 — Saklama (S7 ile sınır)

1. İşletme **yaşadıkça** satırlar silinmez (sözleşme sürüyor). İşletme ya da kullanıcı silinince satır **kalır** (FK yok, K2) — amaç tam olarak budur.
2. **Silme kuralı:** işletmenin silinmesinden itibaren **N yıl**; taslak öneri **10 yıl** (genel zamanaşımı varsayımı) — *Doğrulanmamış → hukukçu (ADR-046 K6).* Silme görevi bugün **yazılmaz** (ilk silinebilir satır yıllar sonra); S7 ADR'si `cron_purger`'a DELETE + tetikleyiciye "yalnız `cron_purger`, yalnız süresi dolan" istisnasını **amendment ile** ekler. Envanterde süre "S7 + hukukçu" olarak açık kalır.

### K5 — Yeniden onay: **ertelendi**, ikinci sürüme kapı

1. Bugün her türde tek sürüm yayınlanacak; yeniden onay akışı (girişte "metin değişti, okuyup onaylayın" ekranı, `via='reconsent'`, `app_tenant` için dar bir `SECURITY DEFINER` yazma yolu) **yazılmaz** — şema `via`'yı ve sürüm geçişini (`superseded_at`) şimdiden taşır.
2. 🔴 **Kapı:** `legal-publish.ts`, bir türde güncel sürüm **varken** yeni sürümü ancak `--reconsent-adr <ADR-no>` ile yayınlar; o ADR (ya da bu ADR'ye amendment) yeniden onay akışını tasarlamadan ikinci sürüm yayınlanamaz. Ops-açılan işletmelerin (bulgu i, ADR-055 S5 "ikinci şube") ilk onayı da o tasarıma girer.
3. **Canlı işletmeler (`dilan-pide`, `demo`):** geriye dönük satır **yazılmaz** (uydurma kanıt olur). Ürün sahibinin kendi işletmesi ve demo için sözleşme ilişkisi yok; durum KVKK envanterinde yazılı.

### K6 — ADR-055 ile sözleşme

1. **`p_consents` şekli** (zod `SignupConsentsSchema` + fonksiyonun kendi denetimi, ADR-055 K3.5):
   `[{ "kind": "terms", "version": "2027-01-15", "sha256": "<64 hex>" }, { "kind": "privacy_notice", … }]` — tam **2** öğe, türler **farklı**, anahtar kümesi **birebir** (fazla anahtar → ret), toplam ≤ 1 KB.
2. **`signup_request_create`:** her öğe kütüğün **güncel** satırıyla eşleşmeli, aksi `outcome = 'consent_stale'` (kullanıcı sayfayı yeniler; varlık sızdırmaz — ADR-055 K1.4'ün aynı-`202` kuralına **istisna**, çünkü bilgi kişiye değil metne dair). Öğeler `signup_requests.consents` kolonuna yazılır; başvuru `created_at`'i = `accepted_at`.
3. **`signup_complete`:** aynı transaction'da, kullanıcı satırından **sonra**: her öğe için kütükte (tür, sürüm, özet) **hâlâ** var mı (FK) — güncel olması **aranmaz** (24 saatlik başvuru penceresinde sürüm değişirse kişi onayladığı metinle kaydolur; K5.2 kapısı bu pencereyi zaten nadir kılar) → iki `legal_acceptances` satırı (`via='signup'`, `email_hmac`/`ip_hmac` başvurudan). Herhangi biri başarısız → **tüm kayıt geri alınır** (test: ortadaki hata → işletme/kullanıcı/deneme/onay hiçbiri yok).
4. Denetim izine yeni olay **açılmaz**: kanıt defterin kendisidir; `tenant.created` payload'ı değişmez.

### Alternatifler

- **A — İşletmeye bağlı force-RLS tablo.** Red: K1 tablosu.
- **B — `audit_logs`'a olay.** Red: K1-C.
- **C — Düz IP + tarayıcı bilgisi.** Red: K2.1-2.2 (minimizasyon; kanıt farkı küçük).
- **D — Sürüm bilgisi yalnız env/manifestte (DB kütüğü yok).** Red: fonksiyon taslak ya da uydurma sürümü ayırt edemez; "hangi metin" kanıtı koda değil DB'ye bağlı olmalı.
- **E — Metni DB'de saklamak.** Red: hukuki metin kod incelemesinden geçen, sürüm kontrollü bir artefakt; DB'de yalnız özeti yeter.
- **F — Yeniden onayı şimdi yazmak.** Red: tek sürüm varken ölü kod; kapı (K5.2) ihtiyaç doğduğu an zorlar.

### Ürün sahibine sorular (Accepted için cevap şart)

> ✅ **Cevaplar (2026-12-03, ürün sahibi):** S1-S5 **önerilen şıklarla aynen** kabul — IP yalnız geri çözülemeyen özet · silmede onay kaydı kalır (süre hukukçudan, taslak 10 yıl) · yeniden onay ekranı olmadan ikinci sürüm yok · canlı + demo için geriye dönük satır yok · avukat metinleri gelene dek kayıt tamamlanamaz. **Kardeş #3 (`deploy.md` `legal-publish.ts` reçetesi) bilinçli olarak bu ADR'nin PR-1'ine kaldı** — reçete, henüz yazılmamış betiği anlatırdı.

**S1 — Müşterinin sözleşmeyi onayladığı internet adresini (IP) nasıl saklayalım?** — **Öneri: açık hâliyle değil, geri çözülemeyen bir "parmak izi" olarak.** Bir anlaşmazlıkta "bu adresten onaylandı" eşleşmesini yine kanıtlarız. **Neden:** bilgiler bir gün sızsa bile kimsenin internet adresi okunamaz; kanıt gücü büyük ölçüde korunur (avukat ayrıca teyit eder).

**S2 — Müşteri hesabını kapatıp verisini sildirirse, "şu metni onayladı" kaydı ne olsun?** — **Öneri: kalsın; avukatın söyleyeceği süre (taslak 10 yıl) dolunca silinsin.** Bu kayıtta sipariş, müşteri listesi gibi restoran verisi yok. **Neden:** bir anlaşmazlıkta sözleşmenin kabul edildiğini gösteremezsek ürün sahibi olarak siz korunmasız kalırsınız.

**S3 — Sözleşme metni ileride değişirse ne olsun?** — **Öneri: ilk metin yayınlandıktan sonra ikinci bir sürüm, mevcut müşterilerin yeni metni girişte onaylayacağı ekran hazırlanmadan yayınlanmasın.** **Neden:** müşteriye habersiz yeni şartlar uygulamak hem hukuken zayıf hem güveni zedeler; bu kural unutulmasın diye sistem tarafından engellenir.

**S4 — Kendi restoranınız ve demo hesabı için geriye dönük "onaylandı" kaydı yazalım mı?** — **Öneri: hayır.** **Neden:** kimsenin gerçekte işaretlemediği bir onayı kaydetmek sahte kanıt olur; bu iki hesap satılan aboneliğin parçası değil.

**S5 — Avukat metinleri teslim edene kadar kayıt kapalı kalsın mı?** — **Öneri: evet; metin onaylanmadan sistem kaydı tamamlamayı kendiliğinden reddeder.** **Neden:** onay kutusunun arkasında gerçek bir metin yoksa yapılan her kayıt hukuken boş olur.

### Uygulama PR'ları

| # | PR | İçerik | Kapılar |
|---|---|---|---|
| **1** | Şema | Mig **`078`** (`additive`): `legal_document_versions` + `legal_acceptances`, CHECK'ler, FK, kısmi tekil indeks, değiştirilemezlik tetikleyicileri (`SECURITY INVOKER`), `REVOKE ALL` + K1.1/K3.3 yetkileri, DO-bloğu öz-denetimi (yetki + RLS kapalı + tetikleyici etkin) · bekçi politikasına 2 satır + iki sahte anlık görüntü + entegrasyon testi migration listesi · codegen · K1.4 testleri ve negatif kontroller | **`db-migration-guard`** · **`security-reviewer`** · `qa-engineer` · api + web suite |
| **2** | Manifest + kütük betiği | `LEGAL_DOCUMENTS` + `SignupConsentsSchema` (shared-types), `docs/legal/` iskeleti (yalnız `TASLAK` işaretli yer tutucu), özet/değişmezlik CI testi, `legal-publish.ts` (K3.4 + K5.2 reddleri, **çalıştırılarak** yerel doğrulama), açılış kontrolü (K3.5) | **`security-reviewer`** · `qa-engineer` |
| — | ADR-055 PR-1 | Mig **`079`**: `signup_request_create`/`signup_complete` K6'ya göre (bu ADR'nin satırlarını yazar) | ADR-055'in kapıları + bu ADR'nin K6 testleri |
| **3** | Yayın (kod dışı) | **[USER]** hukukçu metinleri → dosyalar → `legal-publish.ts` prod'da (`migrator`) → ADR-055 K9 satır 5 işaretlenir | Ana context · prod yazma **[USER]** kipinde |

Sıra: **1 → 2 → ADR-055 PR-1 → … → 3.** PR-1/2 prod'da davranış değiştirmez (kütük boş, kayıt kapalı).

**Uygulama notu — PR-1 (2026-12-03):** mig `078_create_legal_consent_tables.sql` (`additive`). Tetikleyici fonksiyonları `legal_acceptances_reject_change()` ve `legal_document_versions_guard_change()` (SECURITY INVOKER, `restrict_violation` / `23001`); tetikleyiciler `legal_acceptances_immutable` + `_no_truncate`, `legal_document_versions_immutable` + `_no_truncate`. Kütük `TRUNCATE`'i defterdeki FK yüzünden zaten `CASCADE` ister; o yolda da iki tablonun tetikleyicisi reddeder. Öz-denetim (son `DO` bloğu, `ADR-057:` önekli RAISE) dört tetikleyicinin `tgenabled = 'O'` olduğunu da ölçer. K1.4'teki `app_signup` 42501 testi rol bugün olmadığı için yazılmadı (öz-denetim rol varsa onu da ölçer); ADR-055 PR-1 rolü açınca eklenir.
- **İnceleme sonrası (db-migration-guard + security-reviewer, ikisi de APPROVE):** eklendi → tetikleyici fonksiyonlarına `SET search_path = pg_catalog, pg_temp` · `superseded_at >= published_at` CHECK'i · KVKK satırı (HMAC'li veri = kişisel veri; bugün silme yolu yok, S7 tetikleyici istisnası + ayrı silinme kaydı ister). **Bilinçli ertelenen:** (a) açılış bekçisinin tetikleyicilerin `tgenabled` durumunu denetlemesi — bugün yalnız 078'in kendi öz-denetimi bir kez bakar; bekçiye yeni denetim türü = ayrı iş (kesişen değişiklik); (b) `ENABLE ALWAYS TRIGGER` — `session_replication_role` yalnız süper kullanıcı (PGC_SUSET), tablo sahibi zaten tetikleyiciyi düşürebilir → kabul edilen sınır; (c) ADR-055 mig 079 `app_signup`'ı `CATALOG_GUARD_ROLES`'a eklemeli. Not: register `TRUNCATE … CASCADE` testi iki tablonun tetikleyicisinden biriyle kırmızı olur; register `no_truncate` tetikleyicisinin varlığını öz-denetim + `DROP TRIGGER` negatif kontrolü ayrıca kanıtlar.

**Uygulama notu — PR-2 (2026-12-03):** `.gitattributes` `docs/legal/** text eol=lf` (ilk dosyadan önce; `core.autocrlf=true` makinede CRLF özeti değiştirirdi) · `docs/legal/{terms,privacy_notice}/2026-12-03.md` `<!-- TASLAK -->` yer tutucuları + `docs/legal/README.md` · `packages/shared-types/src/legal.ts` (`LEGAL_DOCUMENTS` `{version, sha256, file}`, `SignupConsentsSchema` — boyut ham girdide önce ölçülür, `isDraftLegalText` işareti satır fark etmeksizin arar) + `legal.test.ts` (özet = ham bayt, CR yok, `PUBLISHED_DIGESTS` anlık görüntüsü, `docs/legal` üst düzeyi yalnız README + tür dizinleri) · `apps/api/scripts/legal-publish.ts` (+ test) · `apps/api/src/legal/legal-register-check.ts` (+ test; `index.ts`'te `startLegalRegisterCheck`, sonuç `legalRegister.isLegalRegisterCurrent()` ADR-055 PR-2'yi bekliyor) · `deploy.md` §15 (kardeş #3). Kararlar: rol kapısı `assertBypassRlsRole` + ek `assertRegisterOwnerRole` (`current_user = 'migrator'`, süper kullanıcı yalnız production dışı) → BYPASSRLS'li ama sahip olmayan `cron_purger` da reddedilir · ilk yayında `--reconsent-adr` **reddedilir** (planda yoktu; yanlış bayrak sessizce yutulmasın) · onay tarihi kütüğe yazılmaz (kolon yok), yalnız kapı ve çıktıda · açılış kontrolünün DB hatası ayrı `error` durumu (sabit metin, ham hata yok). Kütük satırları silinemediği için DB testleri her zaman geri alınan işlemde koşar; `--dry-run` gerçek koşucudan ölçülür. `pos-release` `git archive` ile paketler; `.gitattributes`'ta `export-ignore` yok → `docs/legal` yayın dizinine girer.
- **İnceleme sonrası (security-reviewer APPROVE + düzeltmeler, qa-engineer):** S1 taslak işareti her yazımla (`/<!--\s*TASLAK\s*-->/iu`, NFC; boşluksuz/küçük harf/NBSP) + geçersiz UTF-8 dosya reddi (`TextDecoder` fatal) · S2 onay tarihinin kanıtı `docs/legal/README.md` "Yayın kaydı" tablosu: betik zorunlu `--operator <kısa ad>` alır ve gerçek yayında yapıştırılacak satırı basar; `deploy.md` §15'te zorunlu adım, imzalı onay çevrim dışı · S3 süper kullanıcı yalnız `NODE_ENV=development|test` (tanımsız → ret). `bootstrap-prod.ts` `assertBypassRlsRole` aynı fail-open köke sahip (`NODE_ENV` tanımsızken süper kullanıcıyı kabul eder) — bu PR'ın kapsamı dışında, ayrı iş · S4 sembolik bağlantı `lstat` ile reddedilir (Windows'ta yetkisiz makinede test atlanır; CI Linux koşar) · S5 açılış kontrolü DB hatasında yalnız sabit metin + hata `code`'u yazar; `ready` asla reddedilmez (log/Sentry patlasa da `'error'`, kapı kapalı). QA: spawn'lı CLI `publish` daima `--dry-run`, dosya adları `LEGAL_DOCUMENTS`'tan, TASLAK beklentileri koşullu/yorumlu; ek kenar testleri (1024/1025 bayt, BigInt/döngüsel, emekli sürümü yeniden yayın, bozuk manifest biçimi, `inSync` tek alan farkı, uyuşmazlık varyantları, fail-closed kapı).

### Sonuçlar

- (+) "Kim, hangi metni (bayt düzeyinde), ne zaman" sonradan değiştirilemez biçimde kanıtlanır; tablo sahibine karşı da tetikleyici var.
- (+) Taslak metinle kayıt **yapısal olarak** imkânsız; ADR-055 K9 satır 5 çalışma anında da zorlanır.
- (+) Düz IP, düz e-posta, tarayıcı bilgisi saklanmaz; yeni sır açılmaz (mevcut pepper).
- (−) Kanıtın HMAC kısmı pepper'a bağlı: pepper kaybı/rotasyonu eşleşmeyi bitirir; sızması IP'yi kaba kuvvete açar.
- (−) İki yeni RLS'siz tablo, bir ops betiği, bir manifest + dosya düzeni; yayın sırası (dosya → manifest → kütük) disiplin ister.
- (−) Yeniden onay ve silme görevi ertelendi; ikisi de kapıyla/S7 ile bağlı ama yazılı borçtur.
- (−) ADR-055 PR-1 bu ADR Accepted olmadan başlayamaz.

### Kardeş artefakt checklist (Accepted olunca)

| # | Dosya | Ne değişecek |
|---|---|---|
| 1 | `docs/compliance/kvkk-data-inventory.md` §3-5 | `legal_acceptances` (e-posta/IP HMAC, süre "S7 + hukukçu"), `legal_document_versions` (PII yok); canlı işletmelerde onay satırı olmadığı |
| 2 | Platformun abonelere aydınlatma metni (yeni, hukukçu) | IP'nin özetlenerek saklandığı, amaç (sözleşme ispatı), süre — **restoran müşterisi taslağına (`aydinlatma-metni-taslak.md`) eklenmez**, yalnız iç not |
| 3 | `docs/ops/deploy.md` | `legal-publish.ts` reçetesi (taslak reddi, hukukçu onay tarihi, ikinci sürüm kapısı), "kim onayladı" ops sorgusu (`app_admin`) |
| 4 | Bu dosya → **ADR-055** amendment notu | Migration `079` (S8 `078`'i aldı) · K3.2 `outcome`'a `consent_stale` ve aynı-`202` istisnası · K6.2 IP özetine `'ip:'` öneki, e-posta özeti = ADR-056 tanımı · K3.3 onay adımı = ADR-057 K6.3 · K3.6 bekçi satırlarına ek yok (S8 tabloları PR-1'de) |
| 5 | `docs/roadmap-v51-coklu-sube.md` | Katman 3 "sözleşme onayı" satırı → ADR-057 |
| 6 | `.claude/memory/scratchpad.md` | S1-S5 · hukukçu soruları (HMAC yeterliliği, 10 yıl) |
| 7 | `CLAUDE.md` | **Değişiklik yok** (kasten kayda geçirilir) |

### Amd (2026-12-08) — hukukçu onayı olmadan geçici yayın (ürün sahibi kararı)

**Karar (ürün sahibi, 2026-12-07/08, sohbette):** Abonelik sözleşmesi (`terms`) ve aydınlatma metni (`privacy_notice`) için **hukukçu incelemesinden geçmemiş, ürün sahibinin onayladığı geçici sürümler** davetli pilot için yayınlanır. Bir hukukçu metinleri incelediğinde **yeni sürüm** yayınlanır ve aboneler **yeniden onay** verir (K5.2 yolu; yeniden onay ekranı bugün yok — bilinen takip işi).

**Neden:** Ürün sahibinin henüz hukukçusu yok; K3.4 ve ADR-055 K9 kapı 5 olduğu gibi kalırsa davetli pilot (`SIGNUP_MODE=invite`) süresiz bekler. Pilot az sayıda, davetle seçilmiş işletmedir; risk bilerek ve kayıtla üstlenilir.

**Ürün sahibinin kabul ettiği varsayılan değerler (metinlere girer):** değişiklik/fiyat bildirimi **30 gün** önceden · abonelere veri ihlali bildirimi **24 saat** içinde · sorumluluk üst sınırı = **son 12 ayda ödenen ücret** · kilitli hesabın verisi **90 gün** saklanır, silmeden **30 ve 7 gün** önce uyarı · onay kayıtları **10 yıl** saklanır (K4.2'deki taslak süre, hukukçu teyidi bekler).

**Dürüst kayıt:**
1. Yayın kanıtı (`docs/legal/README.md` "Yayın kaydı" tablosu) "Hukukçu onayı" kolonunda **"YOK — ürün sahibi onayı YYYY-MM-DD (ADR-057 Amd 2026-12-08)"** yazar. **Sahte ya da tahmini hukukçu tarihi asla yazılmaz.**
2. `legal-publish.ts` bunun için ayrı bayrak alır: `--owner-approved-without-lawyer <tarih>`; `--approved-by-lawyer` ile **birlikte verilemez**, ikisinden **tam biri** zorunludur. Betik yazdırdığı satırı ve uyarıyı buna göre üretir.
3. **Değişmeyenler:** `<!-- TASLAK -->` işaretli metin yine yayınlanamaz (K3.4-i) — geçici metin, ürün sahibi onayladığı anda işaretsiz yeni dosya olur. İkinci sürüm kapısı (K5.2, `--reconsent-adr`) aynen durur; hukukçu sürümü bu kapıdan geçer.

**Kabul edilen riskler (kısaca):**
- **KVKK md.9 yurt dışı aktarım:** standart sözleşmeler henüz imzalanmadı / Kurul'a bildirilmedi. Bu **ürün sahibinin yükümlülüğüdür; metinle çözülmez.**
- **Kilitli hesap verisinin silinmesi (S7) yazılmadı.** Metin "90 gün" diyor; bu süreç **ilk 90 günlük süre dolmadan** var olmalı, yoksa metin ile davranış çelişir.
- **Yeniden onay ekranı yok:** hukukçu sürümü (v2) yayınlanmadan önce yazılmalı (K5.2 kapısı bunu zaten zorlar).
- **Tüketici sayılma riski:** küçük işletme sahibinin bazı durumlarda tüketici gibi değerlendirilmesi, sözleşmedeki sorumluluk sınırı gibi maddeleri zayıflatabilir — hukukçu incelemesinde ele alınacak.

**ADR-055 K9 kapı 5:** davetli pilot (`invite`) için bu geçici biçimde **karşılanmış sayılır** (sürümlü + S8 onay kaydı canlıda; "hukukçu onaylı" yerine "ürün sahibi onaylı, hukukçu onayı YOK" kaydıyla). Herkese açık kipe (`open`) geçiş bu amendment'ın kararı değildir.

<!-- ADR-057 ACCEPTED 2026-12-03 (S1-S5 önerilerle aynen; deploy.md reçetesi PR-1'e) · PROPOSED (2026-12-03) — ADR-046 K3-S8 kayıtta sözleşme + aydınlatma onayı kaydı; ADR-055 PR-1'in ön koşulu, K9 satır 5. Ölçüm: son mig 077, signup_* ve app_signup yok, onay kodu yok; varsayılan yetkiler yeni tabloya app_tenant SIUD + app_admin SELECT verir (REVOKE ALL şart); audit_logs değiştirilemezliği yalnız RLS policy (sahibe karşı yok), tetikleyici emsali orders_reject_temporal_update; bekçi CATALOG_GUARD_POLICY.rlsFreeTables (+ iki sahte anlık görüntü + entegrasyon testi); IP: refresh_tokens düz 37 gün, email_deliveries HMAC 'email:', ADR-055 K6 öneksiz; users kalıcı silinir; /privacy JSX sabit, sürüm/özet yok; platformun abonelere metni yok; canlı işletmelerde onay satırı olmayacak. K1 RLS'siz legal_acceptances, yazma yalnız signup_complete (migrator sahibi), app_tenant/app_signup/cron_purger hiç, app_admin SELECT, UPDATE/DELETE/TRUNCATE tetikleyiciyle herkese kapalı, DO-bloğu öz-denetim + negatif kontroller; hash zinciri red. K2 alanlar tenant_id/user_id FK'siz, email_hmac (ADR-056 tanımı), document_kind terms|privacy_notice, document_version, content_sha256 (kütüğe FK), accepted_at = başvuru anı, ip_hmac ('ip:' öneki; düz IP ve /24 red), user agent yok, via signup|reconsent (ops yok). K3 metin docs/legal/<kind>/<version>.md, manifest LEGAL_DOCUMENTS (shared-types), DB kütüğü legal_document_versions yalnız legal-publish.ts (migrator) ile, TASLAK işareti/hukukçu tarihi yoksa ret, kütük boşsa signup_complete RAISE, açılışta manifest≠kütük → kayıt 404. K4 işletme yaşadıkça saklanır, silinince N yıl (taslak 10, hukukçu), silme görevi S7 amendment'ı. K5 yeniden onay ertelendi; ikinci sürüm --reconsent-adr olmadan yayınlanamaz; canlı işletmelere geriye dönük satır yok. K6 p_consents tam 2 öğe {kind,version,sha256}, request'te güncel olmalı (consent_stale), complete'te kütükte var olmalı, iki satır aynı tx, hata → tüm kayıt geri; yeni denetim olayı yok. Mig 078 = S8 PR-1, ADR-055 PR-1 → 079 (amendment notu). Sorular S1 IP parmak izi · S2 silmede kayıt kalsın (10 yıl taslak) · S3 ikinci sürüm yeniden onay ekranı olmadan yok · S4 canlı/demo geriye dönük yok · S5 metin gelene dek kayıt kapalı. -->


