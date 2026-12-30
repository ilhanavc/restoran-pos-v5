## ADR-063: Kapanmış günün iadesi — ayrı `refunds` defteri; yalnız yönetici; tam veya kısmi; yapıldığı günün raporuna eksi yazılır

- **Durum**: Accepted (2026-12-25, ürün sahibi; iki açık soru da önerildiği gibi cevaplandı)
- **Tarih**: 2026-12-25
- **İlişki**: **ADR-033** (aynı gün ödeme geri alma; K9 bu işi buraya bıraktı) · ADR-014 (ödeme, tekrar anahtarı) · **ADR-015** Amd7/8/13/14 (rapor günü, iptal/düzeltme listesi, tek anlık görüntü; bu ADR → Amd15) · ADR-013 Amd1 (tekrar yanıtı) · ADR-017 Amd4 (paket ödemesi teslimde) · ADR-024 K4 (`payment.refunded` rezervi) · ADR-034 (`payments.refund` rezervi) · ADR-041 (force-RLS) · ADR-049 (additive migration) · ADR-053 K3 (kilit) · ADR-060 (`ops_readonly`) · ADR-062 K5 (kendi şifresi)
- **Kapsam kapısı (ADR-046)**: v3'te var; ADR-046 "Listede olmayıp zaten kapsamda olanlar" bölümünde adıyla geçiyor; PUSULA Katman 3 "İade ucu" satırı sırada. "Hedef değil" listesinde değil.

### Bağlam

Müşteri dün ya da geçen hafta ödediği hesabın parasını geri isterse programda bunu kaydetmenin yolu yok. Aynı gün ödeme geri alınıyor (ADR-033); gün dönünce `PAYMENT_VOID_CROSS_DAY` ile reddediliyor.

| # | Kodda tespit | Yer |
|---|---|---|
| a | "Bugün" ölçütü siparişin iş günü: `o.store_date < store_date(now(), 0::smallint, tz)` → geri alma reddi | `packages/db/src/repositories/payments.ts:627-644` |
| b | Geri alma yalnız masa siparişinde; paket ödemesi aynı gün de geri alınamıyor. Masası silinmiş adisyon da | aynı dosya `:610`, `:620` |
| c | `payments.amount_cents > 0` kısıtı var; ADR-003 "negatif satır yok" kuralını bu ADR'de de korumayı istiyor | `000_init.sql:305`, `ADR-003:1417` |
| d | Bahşiş ayrı kolonda (`tip_amount_cents`), `amount_cents` içinde değil | `payments.ts:304-311` |
| e | `payment.refunded` olayı var, izinli anahtar listesi boş; `payments.refund` yalnız yöneticide, ucu yok | `allowed-keys.ts:162`, `permissions.ts:28,86` |
| f | Rapor ciro alanlarının şeması eksi sayı kabul etmiyor (`nonnegative`) | `shared-types/src/money.ts:3` |
| g | Gün sonu (Z) ve anlık (X) raporu web'de ekran değil, yalnız CSV indirmesi; CSV yalnız yöneticide | `DailyCloseButton.tsx:47`, `SnapshotButton.tsx:26`, ADR-015 Amd6 |
| h | Yeni tablolara `app_tenant` varsayılan olarak UPDATE ve DELETE de alıyor → açıkça geri alınmalı | `000_init.sql:480` |
| i | İşletme saat dilimi yönetici tarafından değiştirilebiliyor | `apps/api/src/routes/settings.ts:82` |
| j | Telefondaki Satış ekranı günün cirosunu `today-revenue`'dan okuyor | `SalesScreen.tsx:97-100` |

**v3 davranışı** (*Kodda tespit*, `D:\dev\restoran-pos-v3\server\services\refundService.js`): ayrı `refunds` tablosu; her satır bir ödemeye bağlı; kısmi tutar var; sipariş kapalı kalıyor (`:103`); "tam sipariş iadesi" her ödeme için ayrı satır yazıyor (`:120`); sebep serbest metin ve isteğe bağlı. v3 kasiyere de izin veriyordu (`server/routes/refunds.js:40`), iade yöntemi tutmuyordu ve sınır kontrolü kilit altında değildi. Alınan: tablo modeli ve ödemeye bağlama. Değişen: yetki, sebep, yöntem, kilit.

### Ürün sahibi kararları (2026-12-25, yeniden açılmaz)

Yalnız yönetici · tam veya kısmi · sebep girilir · iade, yapıldığı günün raporunda eksi görünür, geçmiş günlerin raporu değişmez · **"Geri Al"ın çalışmadığı bugünkü siparişte aynı gün iade yapılabilir** · ilk sürümde iadeyi iptal etme yolu yok.

### K1 — Ayrı, değişmez `refunds` tablosu (mig 085, additive)

```sql
CREATE TABLE refunds (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenants(id),
  payment_id         uuid NOT NULL,
  amount_cents       integer NOT NULL CHECK (amount_cents > 0),
  refund_type        payment_type NOT NULL,           -- paranın geri verildiği yol
  reason_code        text NOT NULL CHECK (reason_code IN (...)),  -- K5
  store_date         date NOT NULL,                   -- iadenin yapıldığı iş günü (K6)
  idempotency_key    uuid NOT NULL,
  created_by_user_id uuid NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, idempotency_key),
  FOREIGN KEY (payment_id, tenant_id) REFERENCES payments (id, tenant_id),
  FOREIGN KEY (created_by_user_id, tenant_id) REFERENCES users (id, tenant_id)
    ON DELETE SET NULL (created_by_user_id)
);
-- indeksler: (tenant_id, payment_id) · (tenant_id, store_date)
```

- Tutar **artı** sayı olarak saklanır; eksiye rapor çevirir. Sipariş numarası kopyalanmaz, ödeme üzerinden bulunur (iki kaynak ayrışmasın).
- **RLS:** ENABLE + FORCE; yalnız iki politika: `FOR SELECT USING`, `FOR INSERT WITH CHECK` (084 deseni). UPDATE ve DELETE politikası **yok**.
- **Yetki:** önce `REVOKE ALL` (`app_tenant`, `app_admin`, `app_signup`, `cron_purger`), sonra `app_tenant`'a yalnız `SELECT, INSERT`. Migration sonunda 084'teki gibi yetki doğrulama bloğu.
- `ops_readonly`: canlı mutabakat için `idempotency_key` dışındaki kolonlara SELECT; `packages/db/src/ops-readonly.ts` listesi aynı PR'da.
- **Değiştirme tetikleyicisi (078 deseni) konmaz:** kullanıcı silinince `created_by_user_id` boşalmalı; tetikleyici kullanıcı silmeyi kilitlerdi. Yapan kişi ayrıca denetim kaydında durur.

### K2 — İade tek bir ödemeye bağlıdır; paranın yolunu yönetici seçer

- Uç: `POST /payments/:paymentId/refunds`. Bölünmüş hesapta her ödeme ayrı iade edilir.
- `refund_type` varsayılanı ödemenin kendi türüdür; yönetici değiştirebilir (kartla ödeyene nakit vermek gibi). Rapor parayı **çıktığı** türden düşer, yoksa kasa sayımı tutmaz.
- **Program para göndermez.** Kart iadesini yönetici POS cihazından yapar; ekran bunu yazar.
- Bahşiş iade edilmez (bulgu d). Ödemesiz kapanmış (tamamı ikram) adisyonda iade yoktur.

### K3 — Sınır: iadelerin toplamı ödemeyi geçemez; kontrol satır kilidi altında

Tek transaction (`withTenant`, varsayılan yalıtım; `consistentRead` **kullanılmaz**, bekleyen istek yeni toplamı göremezdi):

1. Ödeme satırı `FOR UPDATE`, sonra sipariş `FOR UPDATE` (ADR-033 ile aynı sıra → kilitlenme döngüsü yok).
2. **Tekrar kontrolü (K4) sınırdan önce:** tam iadenin tekrarı "sınır aşıldı" değil, ilk sonucu almalı.
3. Ödeme geri alınmışsa `PAYMENT_ALREADY_VOIDED`; sipariş `paid` değilse `REFUND_ORDER_NOT_PAID`; gün kontrolü (K6).
4. `SUM(refunds.amount_cents) + yeni ≤ payments.amount_cents`, aksi `REFUND_EXCEEDS_PAID`.
5. `refunds` satırı + denetim kaydı aynı transaction'da.

İade yalnız iptal edilmemiş ödemeye yapıldığı ve her ödemede ayrı sınır olduğu için, siparişte iade toplamı geçerli ödeme toplamını aşamaz. **Karşı koruma:** `voidPayment`, herhangi bir ödemesinde iade olan adisyonun ödemesini geri almaz (`PAYMENT_VOID_HAS_REFUND`); yoksa hesap iadeli hâliyle yeniden açılırdı. Normalde ikisi buluşmaz; saat dilimi değişirse (bulgu i) buluşabilir.

### K4 — Tekrar anahtarı

Gövdede zorunlu `idempotencyKey` (uuid). Aynı anahtar + aynı ödeme, tutar, yöntem ve sebep → `200 { refund, replay: true }`, yeni satır ve denetim kaydı yok. Alanlardan biri farklıysa `IDEMPOTENCY_KEY_REUSED`. Yazım `ON CONFLICT (tenant_id, idempotency_key) DO NOTHING` + yeniden okuma (`payments.ts:288-343` deseni). İstemci anahtarı pencere açılınca üretir ve **sonuç belirsizken (ağ hatası) alanlar değişse bile korur**: ilk istek yazılmışsa ikinci kısmi iade olarak geçmez.

### K5 — Yetki, şifre, sebep, denetim kaydı

- `authorize(['admin'])`, eylem `payments.refund`. Kasiyer ve garson düğmeyi görmez, sunucu 403 verir.
- **ADR-062 K5'in kendi-şifre sorusu uygulanır.** O kural bugün yalnız kalıcı yetki veren işlemleri kapsıyor; iade yetki vermez. Yine de seçildi: tehdit aynıdır (kasada açık kalmış yönetici ekranı), kasadan para çıkar ve kayıt yanlış kişiyi gösterir. Eski güne iade seyrektir, bir şifre girmek servisi kesmez. `users.ts:97-130`'daki yardımcılar ortak dosyaya taşınır, **aynı** sayaç (5 yanlış / 15 dk) paylaşılır; rol veritabanından okunur.
- **Sebep zorunlu ve listeden:** `overcharge` (fazla veya yanlış tahsilat) · `duplicate` (mükerrer tahsilat) · `complaint` (müşteri şikâyeti) · `not_delivered` (teslim edilmedi / eksik) · `other`. Serbest metin yok: müşteri adı ya da telefonu yazılabilir (ADR-033 K6 gerekçesi).
- **Denetim:** `payment.refunded`, `entity_type='payment'`. İzinli anahtarlar: `order_id, payment_id, refund_id, payment_type, refund_type, amount_cents, refund_reason_code, remaining_cents`. Kişisel veri yok. Olay adı enum'da ve web çevirisinde zaten var.

- **İstisna (ADR-067 Amd9, 2026-12-30):** kapıda ödenen platform siparişi teslim edilirken eksik alınan para, kasiyer ya da yönetici tarafından şifresiz, aynı işlemde iade satırı olarak yazılır. Platform siparişinin kapıda alınan ödemesi yönetici tarafından `platform` türüyle de iade edilebilir.

### K6 — Hangi siparişe, hangi güne

- **Koşul:** `status='paid'` ve **ödeme geri alınamıyor**. Yani şu üçünden biri: `store_date` bugünden önce (bulgu a'nın ifadesinin aynısı, tersine) · sipariş masa siparişi değil (`order_type <> 'dine_in'`) · masası silinmiş (`table_id IS NULL`) (bulgu b). Koşul, `voidPayment`'ın üç reddinin tam tümleyenidir ve tek yerde tanımlanır; ödenmiş bir hesapta ya geri alma ya iade vardır, ikisi birden ya da hiçbiri olmaz. Dün 23:50'de açılıp bugün 00:10'da ödenen hesap da buraya girer (geri alma onu zaten reddediyor).
- **Bugünün masa siparişi → `REFUND_SAME_DAY`.** "Geri Al" kullanılır: masayı yeniden açar ve ciroyu hiç olmamış gibi düzeltir. Aynı iş için iki yol açılmaz.
- **Hâlâ açık, günü dönmüş adisyon:** iade yok (`REFUND_ORDER_NOT_PAID`); önce hesap kapanır. Açık hesapta iade, "kalan tutar" hesabını bozardı.
- **Sipariş durumu değişmez, `paid` kalır;** masa açılmaz, `orders.statusChanged` yayılmaz. Ayrı "iade edildi" durumu eklenseydi `status='paid'` süzen bütün raporlardan sipariş düşer, geçmiş gün değişirdi. "İade edildi" bilgisi `refunds`'tan türetilir.
- **İade günü** kayıt anında, işletmenin saat dilimiyle yazılır: `store_date(now(), 0::smallint, tenant_settings.timezone)`. Gün kontrolüyle aynı `now()` kullanılır. İstemci gün gönderemez (geriye tarihli iade yok). Sonradan `created_at`'ten **hesaplanmaz**: saat dilimi değişirse eski günler oynardı. ADR-015 Amd7 K12(a) ödemeye tarih kolonunu reddetmişti, çünkü ödemenin günü siparişten gelir; iadenin günü ise siparişin günü **değildir**, ikinci otorite doğmaz.

### K7 — Abonelik kilitliyken iade kapalı

ADR-053 K3'ün varsayılanı geçerlidir, `allowWhenLocked` listesine eklenmez. O liste yarım kalan hesabı kapatmak, hesap güvenliği ve KVKK içindir; iade bunların hiçbiri değildir ve hesap açılınca kaydedilebilir. Sonuç: kilit sırasında elden verilen para, kaydedildiği günün raporuna düşer.

### K8 — Raporlar

**İlke:** mevcut alanların anlamı değişmez (brüt satış). Yanlarına `refundCents` (artı), `refundCount` ve `netRevenueCents` (eksi olabilir → yeni işaretli kuruş şeması, bulgu f) eklenir. Süzgeç `refunds.store_date`; tarih `storeDateBound` ile bağlanır. Böylece `ciro = ödeme dağılımı toplamı` değişmezi bozulmaz ve eski istemci çalışmaya devam eder. İkinci sorgu eklenen raporlar tek anlık görüntüde okunur (`consistentRead`, Amd14 K1). **CSV'de yeni kolonlar sona eklenir.**

İadeyi **düşen** raporlar (`apps/api/src/routes/reports/`):

| Dosya | JSON | CSV |
|---|---|---|
| `today-revenue.ts` | + `refundCents, refundCount, netRevenueCents` | + `refund_count, refund_cents, net_revenue_cents` |
| `daily-close-aggregate.ts` → `daily-close.ts` (Z) | + üç alan + `refundBreakdown[]` (türe göre) | + aynı üç kolon |
| aynı hesap → `snapshot.ts` (X) | aynı; X zaman kesiti olduğu için `refunds.created_at ∈ [başlangıç, bitiş)` | + aynı üç kolon |
| `payment-distribution.ts` | + `refunds[]` (tür, adet, tutar), `refundCents`, `netTotalCents`; `segments` ve yüzdeler brüt kalır | + `refund_count, refund_cents, net_cents`; satışı olmayıp iadesi olan tür de satır alır |
| `trend-daily.ts` | gün başına ve toplamda + üç alan | + üç kolon |
| `trend-payment-mix.ts` | tür başına + `refundCents`; gün ve toplamda + `refundCents, netTotalCents` | + `refund_cents, net_cents, day_refund_cents` |

İadeyi **gösteren** ama düşmeyenler:

| Dosya | Değişiklik |
|---|---|
| `anomalies.ts` | Yeni tür `refund`; özet `refundCount, refundCents`; pencere **iade günü**. `totalLossCents`'e katılmaz (geri alınan ödeme gibi, Amd13 K3; aksi iki kez düşülürdü). CSV kolonları aynı, yeni satır türü gelir. Charter "iptal + refund + ikram tek ekran" maddesini karşılar |
| `closed-orders.ts` | Satıra `refundedCents`, `refundAllowed` (sunucu kararı, `paymentVoidAllowed` deseni). `totalCents` ve **CSV değişmez**: geçmiş günün dosyası aynı kalır |

**Değişmeyenler:** `order-count` · `average-bill` · `hourly-revenue` (saatlik satış yoğunluğu) · `top-selling` · `category-sales` · `trend-product-mix` (iade kaleme bağlı değil) · `user-performance` (iadeyi yönetici yapar; kasiyerin tahsilatı geriye dönük düşmez) · `recent-orders` · `tips` · `open-orders-total`.

**Ekran:** iade yoksa hiçbir şey değişmez. Varsa ciro kartında büyük rakam **net**, altında "İade düşüldü: ₺…"; ödeme dağılımında türe göre iade satırı. Bu panel satış 0 iken "veri yok" diyor (`PaymentDistributionPanel.tsx:35`) → yalnız iade olan günde de görünmeli. Trend çubukları ve saatlik ciro brüt kalır, iade olan dönemde "İadeler düşülmeden" yazar; toplam satırı neti ve iadeyi yazar. Ödeme dağılımında yüzdeler satışa göredir, bu yüzden brüt "Satış toplamı" da gösterilir.

### K9 — Web girişi, onay, fiş, telefon

- **Giriş:** yalnız `/kapanan-siparisler` (`ClosedOrdersPage.tsx`). Yönetici aralığı seçer; `refundAllowed` satırda "İade Et" çıkar, paket satırında da. "Geri Al" ile aynı satırda birlikte görünmez. Kısmen iade edilmiş satır "İade: ₺…" yazar.
- **Pencere:** `VoidPaymentDialog` düzeni örnek alınır, ayrı bileşen. Adım 1: ödeme (tekse seçili gelir), tutar (kalanın tamamı dolu gelir), yöntem, sebep. Adım 2: özet cümlesi ("23.12.2026, Masa 5: ₺120,00 nakit iade edilecek. Bu kayıt silinemez; bugünün raporuna eksi yazılır."), kart notu, kendi şifresi, "İadeyi Kaydet".
- `GET /payments?orderId=` yanıtına ödeme başına `refunded_cents` eklenir; yeni okuma ucu yok.
- **Fiş basılmaz**, baskı işi oluşmaz (ADR-033 K8 ile aynı). Mali belge ve yazarkasa iadesi program dışıdır (ADR-046 "Hedef değil").
- **Telefon:** iade **yapma** kapsam dışı. Satış ekranı iadeyi düşer, yoksa telefonla web farklı rakam gösterir. Yeni alan telefonda varsayılan 0 ile okunur.

### Hata kodları (yeni; `errors.ts`, route eşlemesi, web `tr.json`)

`REFUND_SAME_DAY` 409 · `REFUND_ORDER_NOT_PAID` 409 · `REFUND_EXCEEDS_PAID` 409 · `PAYMENT_VOID_HAS_REFUND` 409. Telefonda ödeme geri alma çağrısı yok, mobil metin gerekmez. Yeniden kullanılan: `PAYMENT_NOT_FOUND`, `PAYMENT_ALREADY_VOIDED`, `IDEMPOTENCY_KEY_REUSED`, `USER_CURRENT_PASSWORD_REQUIRED/INVALID`. `PAYMENT_VOID_CROSS_DAY` kalır; metni "yönetici iade edebilir" yolunu gösterir.

### Reddedilen alternatifler

- **A — `payments`'a eksi satır:** `amount_cents > 0` kısıtı gevşer (breaking) ve her `SUM(payments)` sitesi (kapanış kontrolü, kalan tutar, ödeme toplayan raporlar) sessizce etkilenir; iade siparişin gününe yazılır, geçmiş gün değişir.
- **B — `payments`'a `refunded_cents` kolonu:** ikinci kısmi iade, sebebi, günü ve yapanı kaybolur; ödeme satırı değişebilir hale gelir.
- **C — İadeyi siparişe bağlamak:** hangi kart işleminin iade edildiği belirsiz kalır, sınır türler arasında karışır.
- **D — Gün kısıtını geri almadan kaldırmak:** eski masa yeniden açılır, geçmiş ciro değişir.
- **E — Mevcut ciro alanını nete çevirmek:** alan eksi olabilir, şema yanıtı reddeder; ciro ile ödeme dağılımı eşitliği ve ortalama adisyon bozulur.
- **F — Sınırı veritabanı tetikleyicisiyle zorlamak:** tek yazan yol var; satır kilidi + test yeterli.

### Uygulama PR'ları

1. **PR-1 Şema:** mig 085, `generated.ts`, `ops-readonly.ts`, RLS ve yetki testleri.
2. **PR-2 Sunucu:** uç, repository, geri alma koruması, şifre yardımcısının taşınması, denetim anahtarları, `GET /payments` ve `closed-orders` alanları.
3. **PR-3 Raporlar:** K8 tabloları + web ekranında net/iade satırları.
4. **PR-4 Web iade penceresi.** En son: düğme, raporlar iadeyi göstermeden yayınlanmaz.
5. **PR-5 Telefon:** Satış ekranı + OTA (OTA onayla).

### Testler

- **Yarış:** aynı ödemeye eşzamanlı iki tam iade → biri 201, diğeri `REFUND_EXCEEDS_PAID`; toplamı aşan iki kısmi iade → aynı; aynı anahtarla eşzamanlı iki istek → tek satır, tek denetim kaydı. Negatif kontrol: `FOR UPDATE` kaldırılınca yarış testi **kırmızı** olmalı.
- **Sınır:** tam; iki kısmi toplamı tam eşit → geçer; 1 kuruş fazla → red; 0, eksi ve ondalık → 400; geri alınmış ödeme → red.
- **Gün:** bugünkü sipariş → `REFUND_SAME_DAY` (masa); bugünkü paket ve masası silinmiş hesap → geçer; her ödenmiş sipariş türü × gün için geri alma ile iadeden **tam biri** açık; dün 23:50 / bugün 00:10 → geçer; İstanbul dışı saat dilimi ve `TZ=America/New_York` süreciyle doğru gün; saat dilimi değişince eski iadenin günü sabit; iadeli ödeme geri alınamaz.
- **Geçmiş değişmez:** iadeden önce ve sonra dünün bütün rapor JSON ve CSV çıktıları aynı (hesap anı `asOf` hariç). `closed-orders` JSON'unda yalnız iki yeni alan değişir.
- **Mutabakat:** aynı gün için `today-revenue`, `daily-close`, `payment-distribution`, `trend-daily`, `trend-payment-mix`, `anomalies` iade toplamı eşit; satışsız ama iadeli gün 500 vermez, net eksi.
- **Değişmeyenler:** K8 "değişmeyenler" listesi iade öncesi/sonrası aynı (negatif kontrol).
- **Yetki:** kasiyer, garson, mutfak 403; şifresiz ve yanlış şifre 403; altıncı yanlış 429; rolü düşürülmüş eski belirteç 403; kilitli abonelik 403; başka işletmenin ödemesi 404.
- **Veritabanı (`app_tenant` rolüyle):** UPDATE ve DELETE izin hatası verir, 0 satır değil; bağlamsız SELECT 0 satır; başka işletme adına INSERT reddedilir; iade yapmış kullanıcı silinince satır kalır, `created_by_user_id` boşalır.
- **Bekçi güncellemeleri:** `audit-coverage.test.ts:455` (boş liste beklentisi), `rbac-parity.test.ts:323` (rezervden çıkar, route'a eşlenir), `route-auth-coverage`, `subscription-gate`.
- **Web:** çift tıklama, ağ hatasında aynı anahtar, "Geri Al" ile "İade Et" birlikte görünmez, ham sebep kodu ekrana çıkmaz.

### Geri alma

- Migration **additive**: down dosyası yazılmaz (ADR-049 K3). Önce kod geri alınır, tablo ve satırlar **kalır**.
- Eski sürüm iadeleri raporda göstermez, rakam geçici olarak brüte döner; ileri dönünce düzelir. Eski sürüm açılışta `ops_readonly` için fazladan yetki alarmı verebilir (yalnız alarm, süreç durmaz: `catalogStartupCheck.ts:114-139`). İkisi `deploy.md` §11'e yazılır.
- Yalnız özelliği kapatmak için PR-4 geri alınır; raporlar mevcut iadeleri düşmeye devam eder.

### Riskler ve sonuçlar

- (+) Eski güne iade kayda geçer; kasa, rapor ve denetim izi aynı şeyi söyler; geçmiş gün oynamaz.
- (+) Üst sınır ödeme tutarından hesaplandığı için ADR-064 indirimiyle çakışmaz.
- (−) **Yanlış girilen iade silinemez** → iki adımlı onay + şifre; iptal yolu ilk sürümde bilerek yok.
- (−) Kart iadesi POS cihazında unutulabilir ya da iki kez yapılabilir; program bunu bilemez, ekran uyarır.
- (−) Yeni bir rapor iadeyi unutabilir → mutabakat testi; ADR-015 Amd15 kuralı: yeni ciro raporu bu teste eklenir.
- (−) OTA inene kadar telefon brüt ciroyu gösterir.
- (−) Net ciro `subtractMoney` ile hesaplanamaz, eksi sonuçta hata fırlatır (`shared-domain/src/money.ts:9`); düz tamsayı çıkarma kullanılır. Biçimlendiriciler `Intl` ile çalışır, eksi sayıyı kabul eder (`money.ts:18`, web `format.ts:5`).
- *Doğrulanmamış:* iadenin mali belge yükümlülüğü (muhasebeciye sorulur).

### Zorunlu incelemeler

PR-1 `db-migration-guard` + `security-reviewer` · PR-2 `security-reviewer` + `qa-engineer` · PR-3 `qa-engineer` + `hci-reviewer` + `turkish-ux-reviewer` · PR-4 `security-reviewer` (şifre alanı) + `hci-reviewer` + `turkish-ux-reviewer` · PR-5 `hci-reviewer` + `turkish-ux-reviewer`.

### Ürün sahibine sorulanlar (cevaplandı, 2026-12-25)

1. Bugün teslim edilmiş paketin parası aynı gün geri verilebilsin mi? → **Evet, yönetici yapabilsin** (K6).
2. Yanlış tutarda kaydedilen iadenin düzeltme yolu olsun mu? → **İlk sürümde hayır.** Gerekirse sonradan "iadeyi iptal et" kaydı eklenir; satır yine silinmez.

### Kardeş artefakt checklist (✅ = bu ADR ile; kalanı ilgili PR ile)

- [x] `decisions.md` satırı · PUSULA "İade ucu" · ADR-033 K9, ADR-024 K4, ADR-062 K5 ileri notları · `docs/v3-reference/domain-rules.md` ("kısmi yok" artık geçersiz) · `glossary.md` "İade"
- [x] ADR-006 hata kodları: kayıt `apps/api/src/errors.ts` (PR-2)
- [x] ADR-015 **Amd15** (K8, PR-3)
- [x] `permissions.ts` ve `errors.ts` "v5.1" yorumları (PR-2)
