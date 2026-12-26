## ADR-014 — Ödeme Akışı (Quick Pay + Split + Idempotency)

> **İleri not (ADR-064, 2026-12-25):** indirimli hesapta kalem bazlı ödemenin tutarı liste bedeli değil, indirimden düşen paydır (ADR-064 K4). `payment_items.line_total_cents` liste bedeli kalır. İndirimsiz hesapta kural aynıdır.

**Bağlam:** Ödeme POS'un kalbi. v3'te `QuickPaymentModal` (4-op + Nakit/Kart) + `SplitPaymentModal` (kalem/tutar/eşit pay) + idempotent replay. v5'te aynı mental model, modern revamp + zod schema sıkılaştırması. Ekran görüntüleri 6-7 doğruluyor.

### Karar 1 — Hızlı Öde 4-operation modal

"Hızlı Öde" butonu modal açar:
- Big display: ÖDENECEK TOPLAM
- 4 operation radio (default `Öde`):
  - **Öde** — masa açık kalır
  - **Öde & Kapat** — ödeme + masa boşalt (`order_status='closed'`)
  - **Öde & Yazdır** — ödeme + receipt print, masa açık
  - **Öde, Yazdır ve Kapat** — hepsi
- 2 büyük buton: 💵 Nakit / 💳 Kredi Kartı

Buton tıklanınca seçili operation + payment_type ile POST /payments.

### Karar 2 — MVP ödeme tipleri: Nakit + Kredi Kartı

- **Nakit** (`payment_type='cash'`)
- **Kredi Kartı** (`payment_type='card'`) — POS terminali manuel; yazılım entegrasyonu YOK MVP'de

**v5.1 forward-ref:** havale (`transfer`), multinet/sodexo (`meal_card`), online (`online`).

### Karar 3 — Masa ⋮ menü 4 aksiyon + İptal

Dolu masa kartı ⋮ menü buton seti:
- **Öde** (primary, full-width, mor) — split ödeme ekranını açar
- **Hızlı Öde** — Karar 1 modal'ı
- **Masayı Taşı** — masa transfer (PR-9)
- **Yazdır** — manuel print (kasiyer fişi)
- **İptal** (kırmızı) — yalnız bu menü kapanır (sipariş iptal DEĞİL)

### Karar 4 — Idempotency key

Modal açılışında UI `idempotency_key = uuid v4` üretir, `POST /payments` body veya `Idempotency-Key` header ile gönderir. Sunucu aynı key'i ikinci kez görürse aynı yanıtı döner. Modal kapanıp tekrar açılırsa yeni key.

**Gerekçe:** Network kesintisi / double-click / kart terminali gecikme → çift ödeme önleme. v3'te zaten var.

### Karar 5 — Split (Bölünmüş) Ödeme = ayrı ekran

"Öde" butonu → full-route ekran `/tables/:tableId/order/payment`. Modlar (v3 paritesi):
- **Eşit pay** (`split_equal`)
- **Tutar bazlı** (`split_amount`)
- **Kalem bazlı** (`split_items`)

Detay PR-7'de. MVP scope.

### Karar 6 — "Öde + Kapat" tek transaction

`POST /payments` operation=`pay_and_close` ise:
1. INSERT payments (idempotency check)
2. UPDATE orders SET status='closed', closed_at=now() (full payment ise; partial → 409)
3. INSERT audit_logs (`event_type='order.closed'`)
4. Socket.IO emit `order:closed` (TablesScreen realtime update)

Tek transaction, atomicity garantisi.

### Karar 7 — "Öde + Yazdır" Print Agent kuyruğu

operation=`pay_and_print` ise sunucu ek olarak `INSERT print_jobs (job_type='receipt')`. Print Agent (Windows hizmeti, ADR-004) kuyruğu izler, ESC/POS yazıcıya basar. UI fire-and-forget.

**Amendment (2026-07-06, S84 — PR-7c implementasyonu):** K7 metni gerçek koda hizalandı (yeni ADR değil, mevcut kararın kod-gerçeği):
- **Tetikleyici İKİ op:** `pay_and_print` **ve** `pay_and_print_close` (K1 4-op modeli). `pay` / `pay_and_close` fiş BASMAZ — opt-in mekanizması mevcut web modal aksiyonu (`payments.ts` `shouldPrintBill = operation ∈ {pay_and_print, pay_and_print_close}`); yeni settings bayrağı YOK (kapsam-kilidi).
- **`job_type='receipt'` DEĞİL:** gerçek şema `print_jobs.payload.kind='bill'` kullanır (şema değişmedi) → `enqueueBillJob` / `renderBillReceipt` (kasa POS-80 CP857 = ESC t 61, ADR-004 Amd3). Kasa fişi = TAM adisyon snapshot'ı (ödenen dilim değil), manuel "Adisyon Yazdır" (`POST /orders/:id/print-bill`) ile birebir; müşteri PII fişe GİRMEZ (KVKK).
- **"fire-and-forget" = para-yolu için somut:** enqueue **POST-COMMIT** (ödeme tx'i commit edildikten SONRA) + **best-effort try/catch** → fiş render/enqueue hatası (CP857 throw dahil) ödeme 201'ini ASLA bozmaz; hata `logger.warn` ile loglanır (`writeAudit` DEĞİL — 'bill_render_failed' kapalı AuditEventType enum'ında yok + DB CHECK `^[a-z_]+\.[a-z_]+$` 2-segment → audit yolu patlardı). **At-most-once** (outbox yok → v5.1); çökme/hata → operatör manuel "Adisyon Yazdır" ile telafi eder.
- **Çift-baskı guard:** `!replayed` (fast-path replay tx öncesi 200 döner; concurrent race kaybedeni `replayed=true` → enqueue atlar → tek fiş).
- **Mod B kapanış (KARAR — S85, 2026-07-07, ürün sahibi onayı):** zaten-tam-ödenmiş sipariş `PATCH /orders status='paid'` ("Masayı Kapat" → `payOrderTx`) yoluna gider, `POST /payments`'e uğramaz → **bilerek fiş BASMAZ.** Otomatik kapanış-baskısı YOK; fiş yalnız (a) `pay_and_print` / `pay_and_print_close` opt-in ödeme aksiyonu (web "Öde ve Yazdır" butonu) veya (b) elle "Adisyon Yazdır" (`POST /orders/:id/print-bill`) ile basılır (opt-in modeli + kapsam kilidi). Chip `task_1ca50c9e` bu kararla KAPANDI — kod değişikliği yok.

### Karar 8 — Mutfak ticket otomatik (Kaydet anında)

`POST /orders/:id/items` (Kaydet) handler'ı her satır için kategori-printer routing kuralına göre `print_jobs` kuyruklar (`job_type='kitchen_ticket'`). Yalnız `category.kitchen_print=true` kategoriler tetikler. Kasiyer kararı yok.

**v3 paritesi:** `printerAutoPrintPolicy.js`.

### Cross-ref

- ADR-003 §10 (orders/payments invariant)
- ADR-004 (Print Agent)
- ADR-006 §5 (error registry — ödeme kodları)
- ADR-010 (Socket.IO — `order:closed` realtime)
- ADR-012 (Attribute Groups — extra_price snapshot)
- ADR-013 §8 (i18n `payment.*`)
- v3 READ-ONLY: `client/src/components/payments/QuickPaymentModal.jsx`, `SplitPaymentModal.jsx`, `server/routes/payments.js`

<!-- ADR-014 Accepted (2026-05-01, Session 49). 8 karar onaylandı: 4-op modal, MVP nakit+kart, masa ⋮ menü, idempotency UI üretir, Öde=split ayrı ekran, kapat tek transaction, yazdır Print Agent, mutfak ticket auto. Caller ID müşteri atama PR-8'de. -->

#### §9 — Amendment 2026-05-02 (PR-7b öncesi v3 derinlemesine inceleme + manuel ekran teyidi)

`docs/v3-reference/payment-deep.md` + v3 `SplitPaymentModal.jsx` + `migrations/run.js:255-286` + `routes/payments.js` okuması sonrası kullanıcı 7 karar onaylandı:

**Karar 9.1 — UI v3 birebir paritesi**

`SplitPaymentScreen` route (`/tables/:tableId/order/payment`) **modal değil, full-screen page** (ADR-013 §7). Layout v3 ekran 2/3/4 birebir: sol Kalemler + sağ Sipariş Toplamı/Ödenen kart trio + İşlem Aksiyonu 4-grid + Ödeme Tipi 2-buton + footer "Ödeme Ekranını Kapat" / "✓ Kaydet". Tipografi, padding, mor tonlar v3 ile aynı (PR-6c'deki `--v3-bg-app` + `--v3-purple-bg` paleti).

**Karar 9.2 — "KALAN" sayacı kaldırıldı**

v3'te 4 sayaç (Sipariş Toplamı / Ödenen / Kalan / Dağıtımda). v5'te **3 sayaç**: Sipariş Toplamı + Ödenen + Dağıtımda (sadece Ayrı Ayrı Öde'de). KALAN derived (Sipariş - Ödenen), kullanıcı zaten Sipariş Toplamı'nı görüyor; ekstra kart UI gürültüsü.

**Karar 9.3 — Bahşiş YOK (MVP dışı)**

v3'te `payments.tip_amount REAL` + ayrı `tips` tablo + UI bahşiş input. v5 MVP'de **kolon eklenmez** (Migration yok), UI'da bahşiş alanı yok. v5.1 backlog. v3 `tips` tablosu da MVP'de yok.

**Karar 9.4 — Partial-quantity kalem bölme MVP'de (v3 paritesi)**

**v3 davranışı (teyitli):** `payment_allocations.quantity INTEGER` (yarım kalem YOK, sadece integer adet). 4 adet çay siparişi `order_items.quantity=4` tek satır; split akışında allocations: `[{order_item_id, qty=2, payer_no=1}, {order_item_id, qty=2, payer_no=2}]` — aynı `order_item_id` için **birden fazla payment_items** satırı.

**v5 değişiklikleri (Migration 023):**
- `payment_items.quantity INTEGER NOT NULL DEFAULT 1` kolonu eklenir (CHECK > 0)
- `payment_items.unit_price_cents_snapshot INTEGER NOT NULL` (audit + recalc bağımsızlığı, ADR-003 §7 paritesi)
- `payment_items.line_total_cents INTEGER NOT NULL` (qty × unit; CHECK = qty × unit)
- `UNIQUE (tenant_id, order_item_id)` constraint **kaldırılır** (000_init §10.5.2 C2 yeniden değerlendirilir)
- Yeni invariant: `SUM(payment_items.quantity) per order_item_id ≤ order_items.quantity` — service katmanında validate (DB CHECK karmaşık çünkü cross-row)

**Reddedilen alternatif:** REAL quantity (yarım kalem). v3'te de yok, küçük restoran pratiğinde gerek yok; integer adet yeterli.

**Karar 9.5 — Hızlı Öde her zaman tam tutar**

v3 paritesi. `amount = order.total_cents - SUM(existing_payments.amount)` yani kalan tam tutar. Kısmi Hızlı Öde YOK; kısmi ödeme yalnız Detaylı Öde'den.

**Karar 9.6 — Masa kart 3-nokta "İptal" semantiği: SİPARİŞ İPTALİ**

v5 ADR-014 §3 önceki yorum hatalı. Kullanıcı teyidi: kırmızı "İptal" buton **siparişi cancel edip masayı boşaltıyor**. Davranış:
1. `PATCH /orders/:id { status: 'cancelled' }` (yeni endpoint — mevcut `/items/:itemId` cancel kalemde)
2. Tüm `order_items` aynı transaction'da `status='cancelled'` olur
3. `audit_logs` `event_type='order.cancelled'` insert (ADR-002 §10.4)
4. Socket.IO `order:cancelled` emit
5. Confirm dialog ZORUNLU: "Bu siparişi iptal etmek istediğinizden emin misiniz? Geri alınamaz."

RBAC: `admin/cashier only` (waiter+kitchen 403). Sipariş `status='paid'` ise reddedilir (409 ORDER_INVARIANT_VIOLATED).

UI metni: kırmızı buton **"Siparişi İptal Et"** (önceki "İptal" belirsizdi; modal kapatma X ikonu zaten var).

**Karar 9.7 — "Geri Al" stack-tabanlı (v3 paritesi)**

v3 `SplitPaymentModal.jsx` `history: useState([])` snapshot stack. Her `addItem`/`removeItem`/`addPayer`/`removePayer` action öncesinde mevcut state push edilir. "Geri Al" → pop, state restore. "Bölmeyi Sıfırla" → history clear + initial state. "Geri Al" disabled when `history.length === 0`.

v5'te aynı pattern: React `useReducer` + history middleware veya `useState<{ payers, history }>`.

**Cross-ref:**
- ADR-003 §10.1.b (payment_items invariant — Migration 023 ile UNIQUE drop revision)
- ADR-013 §7 (route `/tables/:tableId/order/payment`)
- `docs/v3-reference/payment-deep.md` (davranış raporu)
- v3 READ-ONLY: `D:\dev\restoran-pos-v3\client\src\components\payments\SplitPaymentModal.jsx`, `server/migrations/run.js:255-286`, `server/routes/payments.js`

<!-- ADR-014 §9 Amendment Accepted (2026-05-02, Session 51 PR-7b öncesi). 7 karar: v3 birebir UI, KALAN kart yok, bahşiş yok, partial-qty integer (Migration 023), Hızlı Öde tam tutar, 3-nokta İptal=sipariş cancel, Undo stack-tabanlı. -->

#### §10 — Amendment 2026-05-03 (PR-7-revamp: v3 dosya-düzeyi tam analiz sonrası)

PR-7b manuel test sonrası kullanıcı kapsamı genişletti. Hem v3 davranış paritesi hem v3 görsel/ölçü paritesi hem de v3 backend zenginliği isteniyor. v3 `QuickPaymentModal.jsx` (4 bölüm), `SplitPaymentModal.jsx` (755 satır), `server/routes/payments.js`, `server/services/paymentService.js`, `server/migrations/run.js:255-326` dosyalarının tam okuması sonrası 10 karar:

**Karar 10.1 — `PaymentScreenPage` (full-screen route) silinir**

v3'te "Detaylı Öde" diye 3. modal YOK. Sadece 2 akış:
- Hızlı Öde modal — tek-payment full scope
- Ayrı Ayrı Öde modal — kişi-bazlı kalem dağıtımı

v5'te eklediğim `PaymentScreenPage` v3 paritesi DEĞİL (orta-yol uydurma). Silinir; route `/tables/:tableId/order/payment` kaldırılır. 3-nokta menü "Öde" tıklaması → doğrudan `SplitPaymentModal` aç. "Hızlı Öde" → `QuickPaymentModal`.

**Karar 10.2 — `GET /payments/orders/:orderId/split-state` endpoint (v3 paritesi)**

Tek-call response (split-state DTO):
```
{
  order: { id, status, table_id, total_cents, ... },
  items: [{ id, product_name, total_quantity, remaining_quantity,
            unit_price_cents_snapshot, line_total_cents,
            variant_name_snapshot, attributes }],
  allocations: [{ payment_id, payer_no, payer_label, payment_type,
                  amount_cents, items: [{ order_item_id, quantity }] }],
  totals: { order_total_cents, paid_total_cents, remaining_total_cents,
            has_unallocated_payments }
}
```

`remaining_quantity` = `order_items.quantity - SUM(payment_items.quantity per item)`.
`has_unallocated_payments` = `EXISTS payments WHERE payment_scope='full' AND order_id=?`. RBAC: admin/cashier.

Frontend bu tek endpoint'le hem mevcut allocations panelini hem de "kalan ürünler" listesini eş zamanlı render eder. PR-7a `usePaymentsForOrder` + ek client-side hesap pattern'i bu endpoint ile değişir.

**Karar 10.3 — Migration 024: payments + payment_items extension (v3 paritesi)**

`payments` tablosuna ek kolonlar (NULL allowed, mevcut satırlar etkilenmez):
- `payer_no SMALLINT NULL` — Ayrı Ayrı Öde'de kişi sıra no (1-999)
- `payer_label VARCHAR(80) NULL` — "Kişi 1" gibi etiket; kullanıcı düzenleyebilir
- `cash_received_cents INTEGER NULL CHECK (cash_received_cents >= 0)` — nakit alındı
- `change_amount_cents INTEGER NULL CHECK (change_amount_cents >= 0)` — para üstü
- `note VARCHAR(500) NULL` — kasiyer notu (rapor için)

`tip_amount_cents` **eklenmez** — Karar 9.3 v5.1 backlog.

`payment_items` tablosunda `payer_no SMALLINT NULL`, `payer_label VARCHAR(80) NULL` (allocation grupları render için redundant ama performans amaçlı denormalize — `payments` ile JOIN eden split-state query'sini basitleştirir; v3 paritesi).

**Karar 10.4 — `OrderUpdateSchema` genişletilir: `'cancelled' | 'paid'`**

<!-- Backend integration test 5/5 PASS (Session 58 `apps/api/src/__tests__/orders-mod-b.test.ts`).
     E2E coverage 3/3 PASS — Session 62 PR #160 sha `359e9da` (2026-05-13).
     Spec: `apps/web/e2e/tests/s7-payment-mod-b.spec.ts` (skip kaldırıldı).
     Seed: TABLE_2/3/4 + 3 order + 3 item + 2 payment fixture. -->

v5 `OrderUpdateSchema` PR-7-amend'de yalnız `'cancelled'` literal. v3'te tamamen ödenmiş sipariş `PATCH /orders/:id` ile `'paid'` (v3'te 'closed' ama v5 enum 'paid' kullanır) statüsüne geçirilebilir — `QuickPaymentModal` Mod B "Masayı Kapat" akışı için zorunlu.

`'paid'` transition guard:
- `SUM(payments.amount_cents) >= orders.total_cents` (eksik ödeme → 400 `PAYMENT_INSUFFICIENT_FOR_CLOSE`)
- order.status !=  paid|cancelled|void (terminal reddi)
- RBAC admin/cashier

`'cancelled'` davranışı PR-7-amend'deki gibi devam eder (kalemleri de cancelled, total=0).

**Karar 10.5 — `PaymentCreateRequestSchema` genişletme**

Yeni opsiyonel alanlar:
- `cashReceivedCents` — Mod B "Nakit" Hızlı Öde'de = `amountCents` (otomatik); Ayrı Ayrı Öde'de kullanıcı girer + "Tam" buton
- `payerNo`, `payerLabel` — yalnız `paymentScope='item'` için
- `note` — kasiyer notu

Backend: `change_amount_cents = max(0, cash_received_cents - amount_cents)` server hesabı (Karar 10.3 kolon).

`itemAllocations` body parametresi PR-7-amend'den korunur. `payerNo`/`payerLabel` `payment_items` denormalize kolonlarına yazılır (Karar 10.3).

**Karar 10.6 — `QuickPaymentModal` Mod B (`isFullyPaid`) eklenir**

v3 paritesi: sipariş tamamen ödenmiş ise modal **4-op grid + Nakit/Kart YOK**, tek **full-width primary buton**:
- `table_id` varsa: **"Masayı Kapat"** (PATCH /orders/:id `{status:'paid'}`)
- Yoksa: **"Siparişi Kapat"**

Modal açılışında `isFullyPaid = totals.remaining_total_cents <= 0` (split-state'den) hesaplanır. Mod B akışı: tek POST DEĞİL → PATCH /orders/:id `{ status: 'paid' }`.

**Karar 10.7 — `SplitPaymentModal` v3 görsel/ölçü paritesi BİREBİR**

CSS class isimleri ve değerleri v3'ten birebir port edilir (TS cinsinden inline style veya Tailwind eşleşmesi):
- Modal max-height `92vh`, max-width `modal-md` (~720px)
- Header: `<h2>Ayrı Ayrı Öde</h2>` 18px font, alt subtitle "M{table_code} · Ürünleri kişilere paylaştırın" 12px muted
- Üst sayaç bar: 4-grid (Sipariş Toplamı / Ödenen / Kalan / Dağıtımda) — KALAN burada **sayaç olarak** kalır (v3 paritesi); Karar 9.2'deki "KALAN kart yok" kuralı eski PaymentScreenPage'in büyük sarı KART'ı içindi, küçük üst sayaç farklı; bu nokta açıklığa kavuştu
- `has_unallocated_payments` ise sayaç bar altında **uyarı banner** (kırmızı tonlu): "Bu siparişte kalem bazlı olmayan ödeme kaydı var. Yeni ayrı ödeme güvenlik için engellenebilir."
- Body 2-pane: sol `split-items-panel` (kalan ürünler) + sağ `split-payers-panel` (toolbar + paid groups + draft payers)
- Sol her satır: `total_quantityx product_name` üst, `Kalan {available}` alt, sağda `unit_price` + line_total (small), en sağda mor `+` buton (disabled: `available<=0 || remainingTotal<=0.02`)
- Sağ üst toolbar: Geri Al (ghost, Undo2) | Bölmeyi Sıfırla (ghost, RotateCcw) | Kişi Ekle (primary, UserPlus)
- Sağ paid groups paneli: mevcut allocations gösterir — "Kişi 2 — ₺350 (kart)" başlık + altında satırlar
- Sağ draft payer kartları: aktif kart border-mor, başlık + ₺total + (>1 ise) X kapat
  - Allocated items list (qty x ad)
  - Bahşiş input YOK (Karar 9.3)
  - Nakit/Kart 2 buton (active=primary, others=ghost)
  - Nakit seçili + total>0 ise: cashReceived input + "Tam" buton + "Para üstü: ₺X"
  - Yeşil full-width "✓ Bu kişiden ödemeyi al" buton (disabled: isProcessing || total<=0)

**Karar 10.8 — Frontend state: history max 24, JSON deep clone**

`history.slice(-24)` — son 24 hareket undo edilebilir (v3 paritesi). Push: `JSON.parse(JSON.stringify(payers))` deep clone (referans güvenliği). Pop: state replace + history kısaltma.

**Bu kişi ödedi** (POST /payments başarı) sonrası `history = []` (irreversible commit; v3 paritesi `setHistory([])`).

**Karar 10.9 — Socket.IO `order:updated` emit**

Backend POST /payments + PATCH /orders/:id (status değişikliği) sonrası `emitToTenant('order:updated', { orderId, totals })` emit. Frontend masalar listesi `useSocketEvent('order:updated')` ile invalidate eder. Mevcut `tables.statusChanged` tamamlayıcı kalır (masa status transition).

v3 paritesi: `emitToRoom(businessId, 'order:updated', { order })`. v5 multi-tenant'ta tenant room'una emit.

**Karar 10.10 — Idempotency-Key header desteği (HTTP standart)**

v5 PR-7a `idempotencyKey` body'de. v3'te HEM body HEM `Idempotency-Key` header. v5 backend her iki yolu kabul eder (`normalizeIdempotencyKey(body, header)` helper). HTTP standart paritesi + retry-friendly.

**Cross-ref:**
- ADR-014 §9 (7 karar — partial-qty Migration 023, sipariş iptali, undo stack)
- ADR-013 §7 — route `/tables/:id/order/payment` SİLİNİR
- v3 READ-ONLY: `D:\dev\restoran-pos-v3\client\src\components\payments\{QuickPaymentModal,SplitPaymentModal}.jsx`, `server/routes/payments.js`, `server/services/paymentService.js`, `server/migrations/run.js:255-326`
- Migration 024 (yeni) — payments + payment_items extension

<!-- ADR-014 §10 Amendment Accepted (2026-05-03, Session 52 PR-7-revamp). 10 karar: PaymentScreenPage sil, GET split-state endpoint, Migration 024 (cash_received/change/payer_no/label/note), OrderUpdateSchema 'paid' eklendi (PAYMENT_INSUFFICIENT_FOR_CLOSE guard), QuickPaymentModal Mod B (isFullyPaid → Masayı Kapat), v3 birebir görsel paritesi (SplitPaymentModal CSS class+ölçüler verbatim), history max 24 deep-clone, Socket.IO order:updated emit, Idempotency-Key header desteği. -->

#### §11 — Amendment 2026-05-03 (PR-7-revamp v2: v3 PaymentScreen.jsx tam keşif sonrası)

§10'da v3'te 2 modal var (QuickPay + SplitPayment) varsayıldı; **YANLIŞ**. v3 `client/src/components/payments/` altında üç dosya var (Glob teyitli):
- `QuickPaymentModal.jsx` (4-op + Nakit/Kart, masa kart 3-nokta "Hızlı Öde")
- **`PaymentScreen.jsx`** (DETAYLI ÖDEME modal, ~720 satır, 3-nokta "Öde" + OrderScreen "Ödeme" tetik)
- `SplitPaymentModal.jsx` (PaymentScreen "Ayrı ayrı öde" butonundan tetik)

PaymentScreen.jsx'in tam keşfi sonrası 8 karar:

**Karar 11.1 — `DetailedPaymentModal` yeni component (v3 PaymentScreen birebir)**

`apps/web/src/features/payment/components/DetailedPaymentModal.tsx` — modal (route DEĞİL). Layout (v3 ekran 1+2):
- Header: "DETAYLI ÖDEME" small-caps + Masa N büyük + Garson + N kalem chip + X
- 2-pane body:
  * **Sol panel**: Kalemler kart — header "Kalemler" + "Ayrı ayrı öde" butonu sağ üstte (`disabled={isFullyPaid}`); kalem listesi (qty + ad + porsiyon + line_total); footer "Ayrı ödeme gerektiğinde kalemleri kişilere paylaştırın..."
  * **Sağ panel** (üstten alta):
    1. Sayaç bloğu (border + bg-secondary): 2-grid Sipariş Toplamı + Ödenen üstte; **büyük KALAN/Hesap Tamamlandı kart** altta (38px font, success/warning border+bg)
    2. 4 İşlem Aksiyonu grid (Kaydet primary, Öde ve Kapat success, Öde ve Yazdır + Hepsi secondary)
    3. Ödeme Tipi 2-buton (Nakit/Kart)
    4. **ALINACAK TUTAR** input (number) + "Kalanı Al" buton (totalDue) + "Tümünü Al" buton (orderTotal) + "İşlenecek tutar: ₺X" muted alt yazı (sadece `!isFullyPaid`)
    5. **BAHŞIŞ** input (number) + "Toplam tahsilat: ₺X" muted (sadece `!isFullyPaid`)
- Footer:
  * Sol: "Ödeme Ekranını Kapat" ghost
  * Sağ: tek BÜYÜK selectedAction butonu (tone'a göre `btn-primary` veya `btn-success`, `min-width 240px`)
  * `isFullyPaid` → footer butonu **YOK** (Mod B; tamamen ödenmiş, sadece kapatma akışı `closePaidOrder` üzerinden seçili "Öde ve Kapat" gibi action ile tetiklenir)

**Karar 11.2 — Tetik düzeni (route YOK)**

- 3-nokta menü "Öde" → DetailedPaymentModal
- OrderScreen "Ödeme" buton → DetailedPaymentModal
- 3-nokta menü "Hızlı Öde" → QuickPaymentModal (mevcut, korunur)
- DetailedPaymentModal "Ayrı ayrı öde" → SplitPaymentModal aç

§10 Karar 10.1'in "3-nokta Öde → SplitPaymentModal direkt" kısmı **revize**: SplitPaymentModal asla doğrudan tetiklenmez, hep DetailedPaymentModal üzerinden açılır.

**Karar 11.3 — Migration 025: `payments.tip_amount_cents` (Karar 9.3 revizyonu)**

§9.3 "bahşiş v5.1 backlog" **revize**: v3'te DetailedPaymentModal'da BAHŞIŞ input gösterilir (ekran 2 teyitli). MVP'ye dahil:

```sql
ALTER TABLE payments
  ADD COLUMN IF NOT EXISTS tip_amount_cents INTEGER NULL;
ALTER TABLE payments ADD CONSTRAINT payments_tip_amount_nonneg
  CHECK (tip_amount_cents IS NULL OR tip_amount_cents >= 0);
```

shared-types `PaymentCreateRequestSchema.tipAmountCents` opsiyonel. Repo `create` insert'e ekler. v3 `tips` ayrı tablosu MVP'de YOK (rapor için ek detay v5.1).

**Karar 11.4 — payAmount + tipAmount + cashReceived semantiği (v3 paritesi)**

v3 `executePayment` payload:
```
amount = payAmount                       // ALINACAK TUTAR input
tip_amount = tipAmount                   // BAHŞIŞ input
cash_received = payAmount + tipAmount    // server change_amount auto-calc
```

v5 backend `PaymentCreateRequestSchema`:
- `amountCents` = parsed payAmount
- `tipAmountCents` = parsed tipAmount (opsiyonel)
- `cashReceivedCents` = `amountCents + (tipAmountCents ?? 0)` (otomatik)
- Backend `change_amount_cents` = `max(0, cashReceivedCents - amountCents)` (zaten Karar 10.5'te server hesabı var)

**Karar 11.5 — Aksiyon validasyonu (v3 paritesi guards)**

Frontend `handlePayment` öncesi:
1. `payAmount <= 0` → "Ödeme tutarı sıfırdan büyük olmalıdır" toast
2. `selectedAction.closeOrder && payAmount + 0.02 < totalDue` → "Masa kapatmak için kalan tutarın tamamı ödenmelidir" toast (cent toleransı: 2¢)
3. `isFullyPaid && (closeOrder || printReceipt)` → `closePaidOrder()` (PATCH /orders/:id `{status:'paid'}`)
4. `isFullyPaid && !closeOrder && !printReceipt` → "Bu siparişin ödenecek bakiyesi yok" toast.info

**Karar 11.6 — `payAmount` formülü ve clamp**

```
requestedAmount = amountInput parse veya totalDue (boşsa)
payAmount = roundMoney(min(max(0, requestedAmount), totalDue))
tipAmount = roundMoney(max(0, parseFloat(tipInput)))
```

Yani Alınacak Tutar input'u `[0, totalDue]` aralığına clamp'lenir (kullanıcı kalan tutardan fazla yazsa otomatik totalDue'ya düşer).

**Karar 11.7 — `closePaidOrder` akışı (Mod B + auto-close)**

v3 `closePaidOrder({ printReceipt, printerId })`:
1. `refreshOrder()` — taze veri çek
2. `currentDue > 0.02` → "Sipariş tamamen ödenmeden masa kapatılamaz" toast (race koruma)
3. `printReceipt` → `printOrderReceipt(id, {printer_id})` (PR-7d kapsamı, MVP'de skip)
4. `updateOrderStatus(id, 'closed')` → v5 `PATCH /orders/:id { status:'paid' }` (Karar 10.4)
5. `finishSuccess({order: updated}, printReceipt ? "Masa kapatıldı ve yazdırıldı" : "Masa kapatıldı")`

**Karar 11.8 — SplitPaymentModal "Paid groups" yeşil görünüm (v3 `is-paid` paritesi)**

Mevcut SplitPaymentModal'da `PaidGroup` component placeholder gri tonlu — v3 paritesi:
- `background: var(--success-muted)` (#1F9D68 transparent)
- `border: 1px solid var(--success)` (#1F9D68)
- Header: kişi label sol + "Ödendi · ₺X" badge sağ (success rengi tonu)
- Lines: her allocation `<span>{product_name} x {qty}</span>` + `<strong>{line_total}</strong>` sağda
- Cursor: `default` (tıklanmaz, payer kartı değil)

CSS class adı `.split-payer-card.is-paid` v3'te kullanılır; v5 inline style ile aynı görünüm.

**Cross-ref:**
- ADR-014 §9 Karar 9.3 ("bahşiş v5.1 backlog") REVIZE → §11.3 (MVP'ye eklendi)
- ADR-014 §10 Karar 10.1 ("3-nokta Öde → SplitPaymentModal direkt") REVIZE → §11.2 (DetailedPaymentModal aracılığıyla)
- v3 READ-ONLY: `D:\dev\restoran-pos-v3\client\src\components\payments\PaymentScreen.jsx` (~720 satır), `SplitPaymentModal.jsx` `is-paid` CSS, `utils/orderPaymentState.js`
- Migration 025 — `payments.tip_amount_cents`
- Yeni component: `apps/web/src/features/payment/components/DetailedPaymentModal.tsx`

<!-- ADR-014 §11 Amendment Accepted (2026-05-03, Session 52 PR-7-revamp v2). 8 karar: DetailedPaymentModal yeni (v3 PaymentScreen birebir), tetik düzeni (3-nokta Öde + OrderScreen Ödeme → Detailed; SplitPayment Detailed'den), Migration 025 tip_amount_cents (9.3 revizyon), payAmount+tipAmount+cashReceived v3 semantiği, validasyon guards (closeOrder kalan tutar +2¢ tolerans), payAmount [0,totalDue] clamp, closePaidOrder Mod B (PATCH 'paid'), SplitPayment paid-group yeşil success-muted görünüm. -->

#### §12 — Amendment 2026-06-27 (Session 70 — `/payments *_close` tutar doğrulaması correctness bug fix)

- **Durum**: Accepted
- **Tarih**: 2026-06-27

##### 12.1 — Önbilgi / durum (bu bir bug fix, yeni özellik DEĞİL)

`/payments` endpoint'inin `*_close` operasyonları (`pay_and_close`, `pay_and_print_close` → `closeOrder=true`) bir adisyonu **`paid`'e kapatırken ödenen tutarı sipariş toplamıyla doğrulamıyor.** `payments.create` close bloğu (`packages/db/src/repositories/payments.ts:272-282`) yalnız `UPDATE orders SET status='paid'` yapıyor — tutar invariant kontrolü YOK.

Bu invariant **zaten tasarlanmış ama koda bağlanmamış** (ölü kod):
- Domain guard `canCloseOrder` (`packages/shared-domain/src/payment.ts:133`) üretimde **hiçbir yerden çağrılmıyor** (grep teyidi).
- Invariant kaynağı ADR-003 §10.4 invariant II: `isFullyComped=false → SUM(payments.amount_cents) === payableCents` (**tam eşitlik**; underpaid `<` ve overpaid `>` ikisi de reddedilir). `amount_cents` = adisyona uygulanan tutar; para üstü (`change_amount_cents`) ve tendered (`validateCashTendered`) ayrıdır — yani `SUM(amount_cents)` tam `payableCents` olmalı.

**Asimetri (kanıt):** Diğer kapanış yolu `orders.payOrder` (`packages/db/src/repositories/orders.ts:759`) `paidTotal < total_cents → PAYMENT_INSUFFICIENT_FOR_CLOSE` ile korumalı. `/orders` "Masayı Kapat" (Mod B) korumalı, `/payments *_close` korumasız. Aynı iş kuralı iki kapanış yolundan yalnız birinde uygulanıyor.

**Etki (güvenlik/veri bütünlüğü — öncelik 1-2):** Kasiyer 100 TL adisyonu 50 TL `pay_and_close` ile kapatabilir → sessiz kasa açığı, denetlenemez gelir kaybı. Overpay'de de adisyon fazla tahsille kapanır (yine invariant ihlali).

> Not: `payOrder` `total_cents` (GROSS) ile kıyaslar ve comp dalını ele almaz; bu Amendment'in `/payments` yolu `payableCents` (comp düşülmüş) + `isFullyComped` dalı ile **daha doğru** invariant uygular. `payOrder` bu Amendment'te DEĞİŞTİRİLMEZ (cerrahi sınır — ayrı yol, ayrı PR borcu).

##### 12.2 — Karar: close bloğunda `canCloseOrder` enforcement (tx içinde)

`payments.create` transaction'ında, **INSERT payments (+ payment_items) sonrası ve `closeOrder` UPDATE'inden ÖNCE** (yani close yalnız `closeOrder===true` iken), invariant doğrulanır:

1. Bu order için `SUM(payments.amount_cents)` **trx içinde** çekilir (yeni eklenen satır dahil — INSERT'ten sonra olduğu için kendiliğinden dahildir) + `COUNT(*)` (paymentsCount).
2. `payableCents` = order'ın `total_cents`'i **doğrudan** (trx içinden okunur; close bloğu order satırını `FOR UPDATE` ile zaten kilitlemiş; mevcut SELECT'e `total_cents`, `is_fully_comped` kolonları eklenir). ⚠️ **Önbilgi düzeltme (implementation-time, 2026-06-27):** İlk brief `comped_amount_cents` kolonu + `calculatePayableCents({totalCents, compedAmountCents})` varsaymıştı — ama bu kolon **YOK** (`orders.ts:686-688`: "Comp için ayrı `comped_amount_cents` kolonu yok, ADR-013 §9.3 v5.1 backlog; total_cents direkt aktif+ödenecek tutarı yansıtır"). `total_cents` recalc'i `is_comped=false` kalemleri zaten dışlar → `total_cents` halihazırda net payable. Dolayısıyla `calculatePayableCents` **gereksiz**; yalnız `canCloseOrder` import edilir, `payableCents: total_cents` geçilir.
3. `isFullyComped` = order satırının `is_fully_comped` alanı (fully-comped order'da `total_cents=0`, payment satırı olmamalı).
4. `canCloseOrder({ isFullyComped, payableCents, paymentsTotalCents, paymentsCount })` çağrılır.
5. `ok===false` ise `reason`'a göre `RepositoryError('check', <code>)` fırlatılır → transaction **rollback** (INSERT'ler dahil geri alınır; idempotency satırı da yazılmaz → retry temiz).

Tüm aritmetik **integer kuruş**; float yok, `any` yok.

##### 12.3 — Error mapping (reason → code → HTTP → i18n)

| `canCloseOrder` reason | RepositoryError code | HTTP | Durum |
|---|---|---|---|
| `underpaid` | `PAYMENT_INSUFFICIENT_FOR_CLOSE` | 400 | **Mevcut** — `apps/api/src/errors.ts:101` (`error.payment.insufficientForClose`) + `tr.json:705`. `payOrder` ile parite. Registry'ye ekleme GEREKMEZ. |
| `overpaid` | `PAYMENT_EXCEEDS_TOTAL` | 400 | **YENİ** — registry'de yok. `apps/api/src/errors.ts` `AUTH_MESSAGE_KEYS`'e + `tr.json`'a + ADR-006 §5.2'ye eklenmeli (implementer yapar; ADR-006'yı bu Amendment değiştirmez). i18n key önerisi `error.payment.exceedsTotal`, metin: "Sipariş kapatılamaz — ödenen tutar sipariş toplamını aşıyor". |
| `fully_comped_but_payments_exist` | `ORDER_INVARIANT_VIOLATED` | 409 | **Mevcut** kod. Pratikte bu yola düşmez: DB trigger C1 (`block_comped_item_in_payment`, ADR-003 §10.5.2) comped item'in payment'a girmesini zaten engeller; tam ikram order'da ödeme satırı oluşamaz. `canCloseOrder` bunu defense-in-depth olarak yine kontrol eder; ihlalde generic invariant kodu yeter — yeni kod gerekmez. |

**Route mapping zorunlu:** `toHttpError` `RepositoryError('check', …)` durumunu varsayılan olarak `ORDER_INVARIANT_VIOLATED` 409'a çökertir. Bu yüzden `apps/api/src/routes/payments.ts` catch bloğunda — mevcut `PAYMENT_QTY_EXCEEDS_ORDER_ITEM` / `COMP_ITEM_IN_PAYMENT` paterniyle birebir — iki yeni explicit mapping eklenir:
```
if (err.cause === 'check' && err.messageKey === 'PAYMENT_INSUFFICIENT_FOR_CLOSE') return next(domainError('PAYMENT_INSUFFICIENT_FOR_CLOSE', 400));
if (err.cause === 'check' && err.messageKey === 'PAYMENT_EXCEEDS_TOTAL') return next(domainError('PAYMENT_EXCEEDS_TOTAL', 400));
```
`fully_comped_but_payments_exist` için ayrı satır gerekmez — `messageKey==='ORDER_INVARIANT_VIOLATED'` zaten mevcut mapping'e (satır 123-125) düşer.

##### 12.4 — Reddedilen alternatifler

- **Route katmanında ön-kontrol (tx dışı SUM):** REDDEDİLDİ. Tx dışında okunan `SUM(amount_cents)` stale olur — iki paralel `*_close` request'i arasında race; lock yok. Invariant **mutlaka** order satırı `FOR UPDATE` ile kilitli iken, INSERT ile aynı transaction içinde doğrulanmalı. (Mevcut close bloğu zaten tx içinde ve order kilitli — doğru yer orası.)
- **Overpay'i sessiz izinli yapmak (`>=` mantığı):** REDDEDİLDİ. `canCloseOrder` invariant'ı **tam eşitlik** (ADR-003 §10.4 II). Overpay = veri bütünlüğü ihlali (fazla tahsil, para üstü `amount_cents`'e değil `change_amount_cents`'e gider). Underpaid'i reddedip overpaid'i geçirmek asimetriyi domain seviyesinde kalıcılaştırır. İkisi de 400.
- **`payOrder`'ı bu Amendment'te refactor edip ortak helper'a çekmek:** REDDEDİLDİ. Cerrahi sınır: bu PR yalnız `/payments *_close` yolundaki eksik enforcement'ı bağlar. `payOrder` çalışıyor ve test kapsamında; iki yolun invariant birleştirilmesi ayrı bir teknik-borç ADR'sidir (scratchpad'e açık soru).

##### 12.5 — İmplementasyon brief (parent main context implement edecek)

**Dosya whitelist (yalnız bunlar):**
1. `packages/db/src/repositories/payments.ts` — `create()` close bloğu (272-282): (a) order SELECT'ine (106-112) `total_cents`, `is_fully_comped` kolonları eklenir (`comped_amount_cents` YOK — bkz. 12.2 düzeltme); (b) `closeOrder===true` bloğunda, UPDATE'ten ÖNCE: tx içinde `eb.fn.coalesce(eb.fn.sum('amount_cents'), eb.lit(0))` + `eb.fn.countAll()` ile `paid_total`+`cnt` çekilir (payOrder coalesce pattern, satır 748-757); `canCloseOrder({ isFullyComped: order.is_fully_comped, payableCents: order.total_cents, paymentsTotalCents: Number(paid_total), paymentsCount: Number(cnt) })` çağrılır; `ok===false` → `RepositoryError('check', reason→code)`. `import { canCloseOrder } from '@restoran-pos/shared-domain'` (calculatePayableCents gerekmez).
2. `apps/api/src/routes/payments.ts` — catch bloğuna (118-135) 2 yeni `messageKey` mapping (12.3).
3. `apps/api/src/errors.ts` — `AUTH_MESSAGE_KEYS`'e `PAYMENT_EXCEEDS_TOTAL: 'error.payment.exceedsTotal'` satırı.
4. `apps/web/src/i18n/locales/tr.json` — `PAYMENT_EXCEEDS_TOTAL` + `error.payment.exceedsTotal` (mevcut payment error key bloğunun yanına; underpaid `tr.json:705` komşusu).
5. `apps/api/src/__tests__/` — yeni integration test dosyası `payments-close-amount.test.ts` (mevcut `orders-mod-b.test.ts` paterni şablon).

**Reason→code haritası (kod içinde):** `underpaid → 'PAYMENT_INSUFFICIENT_FOR_CLOSE'`, `overpaid → 'PAYMENT_EXCEEDS_TOTAL'`, `fully_comped_but_payments_exist → 'ORDER_INVARIANT_VIOLATED'`.

**Eklenecek SQL (tx içinde, close bloğunda):**
```
SELECT COALESCE(SUM(amount_cents), 0) AS paid_total, COUNT(*)::int AS cnt
FROM payments WHERE tenant_id = ? AND order_id = ?
```
`Number(paid_total)` ile cast (payOrder'daki `Number(paid.paid_total ?? 0)` paritesi); `paymentsCount = Number(cnt)`.

**Test case'leri (zorunlu, integration — gerçek DB):**
1. **underpaid close reddi:** 100 TL order, `pay_and_close` 50 TL → 400 `PAYMENT_INSUFFICIENT_FOR_CLOSE`; order `status='open'` KALIR (rollback teyidi); payments satırı YAZILMAMIŞ (`findByOrderId` boş).
2. **overpaid close reddi:** 100 TL order, `pay_and_close` 150 TL → 400 `PAYMENT_EXCEEDS_TOTAL`; order `open` kalır; rollback teyidi.
3. **exact-match close başarısı:** 100 TL order, `pay_and_close` 100 TL → 201; order `status='paid'`; `SUM(amount_cents)=10000`.
4. **partial-then-close accumulate:** önce `pay` (`closeOrder=false`) 40 TL (200/201, order `open`), sonra `pay_and_close` 60 TL → 201; close geçer çünkü SUM=100 TL = payable; order `paid`.
5. **(regresyon) idempotency replay:** exact-match `pay_and_close` 2. kez aynı `idempotencyKey` → replay 200, çift kapatma/çift satır yok.
6. **(opsiyonel, varsa comp fixture) comped item indirimli payable:** 100 TL order, 30 TL'lik kalem ikram (`comped_amount_cents=3000`), `pay_and_close` 70 TL → 201 (payable=70 TL).

**DoD maddeleri:**
- [ ] `canCloseOrder` artık üretim yolundan çağrılıyor (ölü kod değil); grep ile teyit.
- [ ] 6 test case PASS (en az 1-5); mevcut payments + orders-mod-b testleri kırılmadı.
- [ ] `PAYMENT_EXCEEDS_TOTAL` ADR-006 §5.2 registry'ye eklendi (ayrı edit — implementer; bu Amendment ADR-006'yı değiştirmez).
- [ ] i18n key `error.payment.exceedsTotal` `tr.json`'da; hardcoded string yok; error code → UI text mapping mevcut patterne uygun.
- [ ] integer kuruş; `any` yok; TypeScript strict geçer.
- [ ] Cerrahi: yalnız whitelist 5 dosya; `payOrder` ve ilgisiz kod dokunulmadı.
- [ ] Açık soru (`payOrder` vs `/payments` invariant birleştirme) scratchpad'e yazıldı.

<!-- ADR-014 §12 Amendment Accepted (2026-06-27, Session 70). Correctness bug fix: /payments *_close yolu canCloseOrder enforcement'a bağlandı (tx içi SUM(amount_cents) === payableCents tam eşitlik). underpaid→PAYMENT_INSUFFICIENT_FOR_CLOSE(400,mevcut), overpaid→PAYMENT_EXCEEDS_TOTAL(400,YENİ registry'ye eklenecek), fully_comped→ORDER_INVARIANT_VIOLATED(409). payOrder dokunulmadı. 5 dosya whitelist + 6 test case. -->

#### §13 — Amendment 2026-07-09 (Session 90 — "Kaydet" aksiyonu ödeme ALMAZ, yalnız kapatır — canlı footgun bug fix)

- **Durum**: Accepted (işletme sahibi/kullanıcı canlı gözlemi + kararı)
- **Tarih**: 2026-07-09 (Session 90)
- **Tür**: Frontend davranış düzeltmesi (backend/ödeme oluşturma mantığı DEĞİŞMEZ; bu bir DetailedPaymentModal aksiyon-semantiği değişikliği). ADR-014 §11 Karar 11.5 (guard #4) + Karar 11.6 (`boşsa totalDue` clamp) `save` yoluyla etkileşir.

##### 13.1 — Bağlam (footgun)

Karar 11.6 `requestedAmount = amountInput parse veya totalDue (boşsa)` + `DetailedPaymentModal.tsx:254` başarılı ödemede `setAmountInput('')` reset'i birlikte bir footgun üretti: kullanıcı **kısmi tahsilat** yaptıktan sonra (split-per-person "Bu kişiden ödemeyi al" VEYA elle bir kısmi) tutar alanı BOŞ kalır; ana modalda **"Kaydet"e** basınca `requestedAmount = totalDue` → **tüm kalan tek ödemede tahsil edilir** → sipariş yanlışlıkla "tamamen ödendi" görünür (kişi kendi payından fazla ödenmiş sayılır → gerçek finansal tutarsızlık). Kullanıcının canlı iş akışı **split-by-person**; "Kaydet"i "bitti/çıkış" olarak kullanıyor, tahsilat aksiyonu olarak değil.

##### 13.2 — Karar

**`save` aksiyonu ("Kaydet" butonu) artık ödeme OLUŞTURMAZ.** Yalnız ödeme ekranını kapatır ve masa tahtasına döner (`onCompleted?.(false)` → `invalidateTables` + `onOpenChange(false)`). Gerçek tahsilat yolları DEĞİŞMEZ: **"Ayrı Ayrı Öde"** (SplitPaymentModal, kişi/ürün bazlı — sağlam) + **"Öde ve Kapat" / "Öde ve Yazdır" / "Öde Yazdır Kapat"** (payAmount'ı input'tan tahsil eder). Karar 11.5 guard #4 (`isFullyPaid && save → noBalance`) ve Karar 11.6'nın `boşsa totalDue` davranışı **`save` yolunda artık geçersiz** (save charge etmez); diğer 3 aksiyon için Karar 11.6 clamp **DEĞİŞMEZ** (full-pay = "Kalanı Al"/"Tümünü Al" + "Öde ve Kapat").

##### 13.3 — Kapsam + implikasyon

- **Kapsam**: yalnız `DetailedPaymentModal` `save` aksiyonu. SplitPaymentModal (bug yok) + QuickPaymentModal ("Kaydet" yok, operation-tabanlı) + backend ödeme oluşturma **DOKUNULMAZ**.
- **İmplikasyon (kabul)**: tutar-bazlı **flat kısmi** (ör. "100'ün 40'ını şimdi al, gerisi sonra") artık ana modaldan "Kaydet" ile yapılamaz → "Ayrı Ayrı Öde" (item bazlı) veya "Öde ve Yazdır" kullanılır. Kullanıcı iş akışı split-by-person olduğundan kabul edildi.
- **Cleanup**: `savedSuccess` i18n key (`payment.detailed.savedSuccess`) `save` başarı toast'ında tek kullanımdaydı → orphan → kaldırılır. `noBalance` guard #4 zaten ulaşılamaz (footer buton `!isFullyPaid`'de) — önceden var olan defansif kod, dokunulmaz.

##### 13.4 — DoD (implementer)

- [ ] `DetailedPaymentModal.handleSubmit`: `selectedAction.key === 'save'` → `onCompleted?.(false)` + `onOpenChange(false)` + `return` (ödeme yok), diğer aksiyonlardan ÖNCE.
- [ ] Success-toast ternary'sinden ölü `actionKey === 'save'` dalı sadeleştir → `result.replay ? replayDetected : paymentSuccess`.
- [ ] `payment.detailed.savedSuccess` i18n key kaldır (orphan).
- [ ] **security-reviewer ZORUNLU** (ödeme akışı — save'in charge etmediği + diğer aksiyonların tutarının etkilenmediği doğrulanır).
- [ ] **hci-reviewer** (Kaydet=kapat semantiği + "Ödeme Ekranını Kapat" ile ilişki).
- [ ] Test: 'save' → ödeme OLUŞTURMAZ + modal kapanır; "Öde ve Kapat"/"Öde ve Yazdır" hâlâ payAmount tahsil eder (regresyon kilidi).
- [ ] i18n-key-checker (orphan temiz) + typecheck + lint.

<!-- ADR-014 §13 Amendment Accepted (2026-07-09, Session 90). Canlı footgun fix: DetailedPaymentModal 'save' ("Kaydet") aksiyonu ödeme OLUŞTURMAZ artık, yalnız modalı kapatıp masa tahtasına döner (onCompleted(false)+onOpenChange(false)). Kök neden: Karar 11.6 boşsa-totalDue clamp + line254 input reset → kısmi tahsilat sonrası boş Kaydet tüm kalanı tahsil ediyordu (finansal tutarsızlık). Tahsilat yolları değişmez: Ayrı Ayrı Öde (split) + Öde-ve-Kapat/Yazdır/Kapat (payAmount input'tan). Kapsam yalnız DetailedPaymentModal save; Split/Quick/backend dokunulmaz. İmplikasyon: flat tutar-bazlı kısmi main-modaldan kalkar (kullanıcı split-by-person akışı → kabul). Cleanup: savedSuccess i18n orphan kaldırılır, noBalance zaten dead (dokunulmaz). Gate: security-reviewer+hci+test(save-no-charge + Öde-aksiyonları-hâlâ-charge regresyon). -->

---

## ADR-014 Amendment 1 — Otomatik Sipariş İptali (Son Canlı Kalem İptal Edilince)

- **Durum**: Accepted (2026-07-16, Session 97-devamı — kullanıcı kararı canlı kağıt-smoke sırasında: "tek/son kalem iptal edilirse masa komple kapanmalı, veritabanında da sağlıklı kapanış olmalı"; zamanlama: bugün deploy)
- **Tarih**: 2026-07-16
- **İlişki**: ADR-014 §9.6/§10.4 (sipariş status geçiş otoritesi) genişletmesi. Bağlı: ADR-004 Amd6 A5 (fiş dedup — bu senaryoyu ÖNGÖREREK tasarlandı), ADR-024 K1/K3 (tx-variant + audit deseni), ADR-033 (ödeme-void; K3 guard gerekçesi), DB-TX-01 (FOR UPDATE emsali).

### Bağlam

Canlı prod smoke (2026-07-16, iptal-fişi Part A kağıt-doğrulaması) sırasında kullanıcı buldu: tek kalemli siparişte kalem iptal edilince sipariş `open` + ₺0,00 + 0 canlı kalem kalıyor, masa dolu görünüyor (prod'da Adisyon No:1 ile DB-teyitli). **v3'te `autoCancelOrderIfNoActiveItems` vardı** (ADR-004 Amd6 v3-taramasında kanıtlı: printJobs.js:326-347) — v5'te bu kural hiç yazılmadı. Scope-check: v3'te VAR + sipariş yaşam döngüsü çekirdek akış → v3-paritesi, kapsam içi.

### Kararlar

- **K1 (kural):** `PATCH /orders/:orderId/items/:itemId` ile kalem **canlı→cancelled** geçtiğinde, AYNI route-transaction içinde yeniden değerlendirme: kalan canlı kalem (`status != 'cancelled'`) **0** ise VE siparişte void-olmamış ödeme yoksa → sipariş otomatik iptal edilir (`cancelOrderTx`): `orders.status='cancelled'`, `total_cents=0`; masa doluluğu açık-siparişten TÜREV olduğundan masa kendiliğinden boşalır.
- **K2 (atomiklik + repo):** `updateItemTx`'in FOR UPDATE kilidi altında, aynı trx'te koşar (yarış yok). Repo'ya tx-composable **`cancelOrderTx(trx, tenantId, orderId)`** çıkarılır; mevcut `cancelOrder` ince delege olur (ADR-024 K1 `payOrder`/`payOrderTx` paterni — davranış bit-identical, mevcut testler yeşil kalır).
- **K3 (ödeme guard'ı):** `payments`'ta `voided_at IS NULL` satırı olan sipariş otomatik iptal EDİLMEZ (açık ₺0 kalır; kasiyer ADR-033 void ya da kapatma akışıyla çözer). Gerekçe: para izi taşıyan adisyon sessiz kapanmamalı ("sağlıklı kapanış" = para bütünlüğü).
- **K4 (audit):** auto-cancel'de aynı trx'te `order.cancelled` audit; rawPayload `{order_id, auto: true, trigger_item_id}` (PII yok). **Tespit (bu amendment'ta DOKUNULMAZ, ayrı iş):** explicit dine-in PATCH-cancel yolu bugün `order.cancelled` audit yazmıyor (yalnız takeaway yazıyor, orders.ts:930) — kapsam kilidi gereği burada eklenmedi.
- **K5 (fiş — print kodu DEĞİŞMEZ):** ADR-004 Amd6 A5 dedup bu senaryoyu zaten kapsar: auto-cancel anında canlı kalem 0 → ADİSYON İPTAL fişi BASILMAZ; iptal edilen kalem kendi KALEM İPTAL fişini zaten aldı. Order-cancel enqueue hook'u yalnız explicit yolda kalır.
- **K6 (realtime + yanıt):** auto-cancel'de mevcut `orders.statusChanged` emit'ine EK olarak `orders.cancelled` emit edilir (explicit iptalle aynı event → masa tahtası tüm terminallerde boşalır). Yanıt şekli DEĞİŞMEZ: 200 `{order, items}` (order.status='cancelled' döner).
- **K7 (web UX):** `OrderScreenPage.handleVoidConfirm` yanıtta `order.status==='cancelled'` görürse: mevcut void-toast yerine `order.adisyon.autoCancelled` toast'ı ("son kalem iptal edildi, adisyon kapatıldı" anlamında; i18n-key) + `leaveScreen()` (masalara dön). Cancelled siparişte boş adisyon ekranında kalmak 409-footgun'ı olurdu.
- **K8 (tek tetik yüzeyi):** kalem-iptalin TEK yolu PATCH items (`status: z.enum(['cancelled'])`, order.ts:223); KDS `/status` endpoint'i yalnız `preparing|ready` üretebilir (order.ts:246) → hook tek yerde, başka tetikleyici YOK. Takeaway dahil (order_type bağımsız). Miktar-azaltma kapsam dışı (Amd6 A11 kilidi sürer).
- **K9 (yetki asimetrisi — İlhan onaylı, 2026-07-16):** Adanmış takeaway iptali `POST /orders/:id/cancel` admin-only'dir (orders.ts:897); auto-cancel ise kalem-void yolundan (cashier/waiter erişimli) takeaway'i de `cancelled` uç-durumuna sürebilir → yetki-yüzeyi asimetrisi. **Bilinçli KABUL:** (a) YENİ void hakkı açılmaz — cashier/waiter zaten tüm kalemleri void edebiliyordu, Amd1 öncesi bu sipariş `open`+₺0 BOZUK bırakırdı; Amd1 yalnız o zaten-mümkün sonucu TEMİZLER (güvenlik nötr, hatta daha iyi). (b) K3 ödeme-guard'ı para-hassas vakayı zaten çitler. (c) Her void audit'li (`order_item.voided`) + KALEM İPTAL fişi basar → tam izlenebilir. Gate-önerisi owner-confirmation alındı; admin-only auto-cancel gate'i EKLENMEZ (kapsam kilidi + gereksiz karmaşıklık).

### DoD

- [ ] repo `cancelOrderTx` extraction + `cancelOrder` delege (mevcut cancel testleri değişmeden yeşil)
- [ ] route auto-cancel (canlı-sayım `updateItemTx` dönüşünden, ekstra sorgu yok; ödeme-guard tek SELECT) + K4 audit + K6 emit
- [ ] web `handleVoidConfirm` K7 + `order.adisyon.autoCancelled` i18n key (tr.json)
- [ ] Testler (fix'siz-kırmızı): tek-kalem iptal → order cancelled+total 0 · 2-kalemden biri → open kalır · ödemeli sipariş son-kalem → open kalır (K3) · auto-cancel'de order-cancel print-job YOK, yalnız item-cancel (K5) · audit `order.cancelled` auto:true · takeaway tek-kalem → cancelled
- [ ] i18n-key-checker + turkish-ux + hci (küçük UI dokunuşu) + tam suite (pos_test) + CI yeşil
- [ ] Deploy: API + web build (migration YOK, exe YOK)

<!-- ADR-014 Amendment 1 ACCEPTED (2026-07-16, S97-devamı) — OTOMATİK SİPARİŞ İPTALİ son-canlı-kalem-iptalinde. Kullanıcı kararı canlı-smoke'ta (prod Adisyon-No:1 open+₺0+0-kalem DB-teyitli); v3-paritesi autoCancelOrderIfNoActiveItems (printJobs.js:326-347 Amd6-taramasında kanıtlı) scope-GEÇTİ. K1 kural: PATCH-items canlı→cancelled + kalan-canlı=0 + void-olmamış-ödeme-yok → aynı-trx cancelOrderTx (masa türev-boşalır). K2 cancelOrderTx tx-variant extraction (payOrderTx paterni, cancelOrder delege). K3 ödeme-guard (voided_at IS NULL varsa AUTO-İPTAL-YOK; para-izi sessiz-kapanmaz). K4 audit order.cancelled {auto:true,trigger_item_id}; TESPİT explicit-dine-in-cancel audit-yazmıyor (dokunulmadı, ayrı-iş). K5 print DEĞİŞMEZ (Amd6-A5 dedup zaten öngörmüştü: 0-canlı→ADİSYON-İPTAL-fişi-yok, kalem kendi-KALEM-İPTAL-fişini-aldı). K6 orders.cancelled emit EK (masa-tahtası boşalır); yanıt-şekli değişmez. K7 web handleVoidConfirm status=cancelled→autoCancelled-toast+leaveScreen (409-footgun önlenir). K8 tek-tetik: PATCH-items tek-cancel-yolu (KDS preparing|ready-only order.ts:246); takeaway-dahil; AZALTMA-kilidi-sürer. -->

---

## ADR-014 Amendment 2 — Mobil Hızlı Öde Kasa Fişini DAİMA Basar

- **Durum**: Accepted (2026-07-22)
- **Tarih**: 2026-07-22
- **İlişki**: ADR-014 **Karar 7** (fiş opt-in — PR-7c) · ADR-027 Faz A (mobil `quickPay`) · ADR-004 Amd1 (adisyon fişi şablonu)

### Bağlam

Ürün sahibi canlı denedi: **mobilden hızlı öde ile hesap kapattı, kasa yazıcısından adisyon fişi çıkmadı.**

Bu bir arıza değildi — tasarımdı. ADR-014 K7 kasa fişini **opt-in** yapmıştı: `payments.ts` yalnız `pay_and_print` / `pay_and_print_close` operasyonlarında fiş kuyruğa yazar; `pay_and_close` **hiçbir şey basmaz**. Mobil `QuickPayInput.operation` ise tip düzeyinde `'pay_and_close'` sabitiydi.

**Web'de sorun yok** çünkü kasiyer "Öde + Yazdır"ı seçebiliyor. Mobilde ise seçenek yoktu ve — kritik olan bu — **telafi yolu da yoktu**:

> `printBill` (Adisyon Yazdır) mobilde var, ama masa eylem sayfası **dolu masada** açılıyor. Hızlı öde masayı kapatıp boşalttığı için ödemeden sonra o menüye bir daha girilemiyor. Yani fiş ödeme anında basılmazsa **hiç basılamıyor**; geriye yalnız "önce Yazdır, sonra Öde" sıra disiplini kalıyordu — yoğun saatte kolayca ters giden bir kural.

### Kararlar

- **K1 — Mobil `quickPay` daima `pay_and_print_close` gönderir.** Fiş, ödemenin ayrılmaz parçası; garsonun ayrıca karar vermesi gerekmez.
- **K2 — K7'nin "opt-in" ilkesi WEB'DE AYNEN KALIR.** Kasiyer ekranında "Öde" ve "Öde + Yazdır" ayrımı korunur; amendment yalnız mobil istemciyi bağlar. Gerekçe: web'de telafi yolu açık (masa listesi + adisyon ekranı), mobilde kapalı.
- **K3 — Tip düzeyinde zorlanır.** `QuickPayInput.operation: 'pay_and_print_close'` (literal tip) → mobil istemci fişsiz kapanış gönderemez; ileride biri `buildQuickPayRequest`'i değiştirse derleme kırılır.
- **K4 — Backend DEĞİŞMEDİ.** `pay_and_print_close` zaten destekleniyordu (web kullanıyor); şema, migration, RBAC, fiş şablonu dokunulmadı. Değişiklik tek dosyada: `paymentRequest.ts`.

### Sonuçlar

- (+) Garson tek dokunuşla hesabı kapatır **ve** müşteri fişini alır — sıra disiplini gerekmez.
- (+) Cutover'da "fişsiz kapanmış adisyon" sınıfı bir operasyonel boşluk kapanır.
- (−) Fiş istenmeyen durumda (müşteri istemiyor) kâğıt harcanır. Kabul edildi: kasa fişi zaten müşteriye verilen belgedir.
- (−) **Yeni mobil build gerektirir** — `apps/mobile`'da OTA yok (`expo-updates` bağımlılıklarda değil), yani değişiklik ancak yeni IPA/APK dağıtımıyla cihazlara iner.

### Riskler

**Fiziksel DoD:** ✅ **KAPANDI (2026-07-22, S103 sonu)** — ürün sahibi yeni paketi cihaza kurdu ve **gerçek cihazda hızlı öde → kasa yazıcısından adisyon fişi çıktığını doğruladı**. `apps/mobile`'da test koşumu olmadığı için bu, Amd2'nin **tek canlı kanıtıdır**.

- **R1 — Dağıtım gecikmesi:** build + 6 cihaza kurulum yapılmazsa mobil eski davranışta kalır. Cutover öncesi dağıtım şart. *(S103'te kapandı: iOS `f7f325d4` + Android `4e0b2411` kuruldu.)*
- **R2 — Yazıcı arızasında sessizlik:** fiş artık her kapanışta kuyruğa girer; kasa yazıcısı ölüyse kuyruk büyür. Görünürlük `/tanimlamalar/yazicilar` yetim-kuyruk göstergesinde (S103'te canlı sınandı).

---

## ADR-014 Amendment 3 — Para Bütünlüğü: Fazla Tahsilat Her Yolda Reddedilir

- **Durum**: **Accepted** (2026-07-26, Session 105 — ürün sahibi kararı; çok-ajanlı split-ödeme denetiminin adversarial doğrulamadan geçen bulguları üzerine).
- **Tarih**: 2026-07-26
- **İlişki**: **ADR-014 §12.4** (overpay "REDDEDİLDİ … veri bütünlüğü ihlali" — kural VARDI, uygulama eksikti) · **ADR-014 Amendment 1 K3** (bu amendment onu REVİZE eder) · **ADR-033** (ödeme void; K4 "düzeltme = void + yeniden gir") · **ADR-013 Amd3/Amd4** (kalem düzenleme yolu).
- **Kapsam**: `packages/db/src/repositories/payments.ts` · `packages/db/src/repositories/orders.ts` · `apps/api/src/routes/orders.ts` · `apps/api/src/errors.ts` · `apps/web` SplitPaymentModal + i18n. **Migration YOK, şema YOK, endpoint YOK.**

### Bağlam

S105'te "Ayrı Ayrı Öde tüm kombinasyonlarında mantık hatası ara" talebiyle çok-ajanlı denetim koşuldu: 12 ham bulgu → 5'i adversarial doğrulamaya alındı → **5'i de ayakta kaldı** (iki bağımsız ajan çürütemedi), 3 köke indi. Prod taraması yapıldı: **fazla tahsilat 0 sipariş, kilitli masa yok** — bulgular gerçek ama henüz tetiklenmemişti.

Ortak kök: **siparişi kapatmanın iki yolu vardı ve kuralları birbirine zıttı.** `createTx(closeOrder=true)` `canCloseOrder` ile fazla ödemeyi reddederken, `payOrderTx` ("Masayı Kapat") yalnız EKSİK ödemeyi reddediyordu. Üstüne `split-state` kalanı `Math.max(0, …)` ile kırptığı için fazlalık ekranda **"Kalan ₺0,00"** diye görünüyordu — kasiyer hiçbir uyarı almıyordu.

### Kararlar

**K1 — Fazla tahsilat tavanı `closeOrder`'dan BAĞIMSIZ.** `createTx` artık HER ödemede (INSERT sonrası, tx içinde) `SUM(payments WHERE voided_at IS NULL) ≤ orders.total_cents` kontrolü yapar; ihlalde `PAYMENT_EXCEEDS_TOTAL` → rollback. Eskiden bu kontrol yalnız `closeOrder=true` dalındaydı; `operation='pay'` (Ayrı Ayrı Öde'nin "Bu kişiden ödemeyi al" akışı dahil) hiçbir tavana çarpmıyordu.

**K2 — İki kapanış yolu aynı kuralı uygular.** `payOrderTx` artık `paidTotal > total_cents` durumunu da reddeder (`PAYMENT_EXCEEDS_TOTAL`). Kapanış kuralı tek: ne eksik ne fazla.

**K3 — Kalem düzenlemesi toplamı tahsil edilenin ALTINA düşüremez (ADR-014 Amd1 K3 REVİZYONU).** `updateItemTx` recalc sonrası `paidTotal > yeniTotal` ise `ORDER_TOTAL_BELOW_PAID` ile reddeder. **Eski kural** ("ödeme durumu kalem düzenlemesini engellemez, yalnız audit yazar" — S104'te kayıtlı risk) ürün sahibi kararıyla değişti: *ödemesi alınmış kalem ikram/iptal edilmek isteniyorsa ÖNCE ödeme iptal edilir (ADR-033), sonra düzenlenir.* Gerekçe: sessizce izin vermek parayı kasada bırakıp fazlalığı gizliyordu; kasiyer yönlendirilmeli. **Cerrahi sınır:** yalnız toplamı ödenenin altına düşüren düzenleme reddedilir — ödeme varken de yeterli tutar kalıyorsa düzenleme GEÇER.

**K4 — Kasiyer ham 400/409 görmez.** `ORDER_TOTAL_BELOW_PAID` route'ta özel eşlenir (aksi halde `case 'check'` her şeyi `ORDER_INVARIANT_VIOLATED`'a düzleştiriyordu) ve Türkçe mesaj ne yapılacağını söyler: *"Önce ödemeyi iptal edin (Ödeme İptali), sonra tekrar deneyin."* SplitPaymentModal ayrıca sunucuya gitmeden önce dağıtımı kalanla sınırlar.

**K5 — Void'lenmiş kalem tahsisleri adet tavanını İŞGAL ETMEZ.** `createTx` adet kontrolü (`existingAlloc`) artık `payments`'a join edip `voided_at IS NULL` filtreler. ADR-033'ün "her SUM/COUNT sitesi void-filtreli" listesinde atlanan **beşinci site** buydu: okuma tarafı (split-state) void'i düşerken yazma tarafı düşmüyordu → ekran "kalan 1 adet" derken sunucu 409 veriyor, kalem bir daha ayrı-ayrı tahsil edilemiyor, sipariş eksik tahsilatla kilitleniyordu.

### Kabul edilen risk

- **ADR-014 Amd1 K3'ün auto-cancel guard'ı artık büyük ölçüde ulaşılamaz:** ödeme varken son kalem iptali K3 tarafından zaten reddediliyor. Guard savunma katmanı olarak BIRAKILDI (silinmedi) — ödeme void edildikten sonra yol yine açılır.
- **Kasiyer akışı bir adım uzadı:** ödenmiş kalemi ikram etmek iki adım (önce ödeme iptali). Bilinçli: para bütünlüğü > tıklama sayısı.
- Test kapsaması: `payments-close-amount` (+2), `payments-void` (+1), `orders-auto-cancel` (revize +1). Üçü de fix'siz KIRMIZI doğrulandı.

### Sonuçlar

- (+) Fazla tahsilat artık **hiçbir yoldan** oluşamaz (pay / pay_and_close / Masayı Kapat / kalem düzenleme).
- (+) ADR-014 §12.4'ün zaten verdiği karar koda indi; iki kapanış yolunun çelişkisi bitti.
- (+) ADR-033 void→düzelt→yeniden tahsil döngüsü split yüzeyinde çalışır hale geldi.
- (−) Ödenmiş kalemde ikram/silme artık engelli (ek adım).
- **Deploy notu:** migration yok; API restart yeter. Prod'da mevcut ihlal YOK (tarama temiz), geriye dönük veri düzeltmesi gerekmez.

<!-- ADR-014 Amendment 3 ACCEPTED (2026-07-26, S105) — PARA BÜTÜNLÜĞÜ: fazla tahsilat her yolda reddedilir. Kaynak: çok-ajanlı split-ödeme denetimi (12 bulgu→5 doğrulandı→5 ayakta). Prod tarama TEMİZ (0 fazla tahsilat). K1 overpay tavanı closeOrder'dan BAĞIMSIZ (createTx her ödemede SUM≤total, PAYMENT_EXCEEDS_TOTAL, rollback) — eskiden yalnız closeOrder dalındaydı, operation='pay' tavansızdı. K2 payOrderTx ("Masayı Kapat") fazlayı da reddeder — iki kapanış yolunun ZIT kuralı bitti. K3 updateItemTx: paidTotal > yeniTotal → ORDER_TOTAL_BELOW_PAID (ADR-014 Amd1 K3 REVİZYONU: "ödeme kalem düzenlemesini engellemez" ARTIK GEÇERSİZ; önce ADR-033 ödeme iptali). Cerrahi: yalnız ödenenin ALTINA düşüren düzenleme reddedilir. K4 hata kodu route'ta özel eşlenir (case 'check' hepsini ORDER_INVARIANT_VIOLATED'a düzleştiriyordu) + TR mesaj yol gösterir + SplitPaymentModal önden sınırlar. K5 existingAlloc join payments voided_at IS NULL — ADR-033 void-filtre listesinin ATLANMIŞ 5. sitesi; okuma void'i düşerken yazma düşmüyordu → kalem kilitleniyordu. RİSK: Amd1 K3 auto-cancel guard'ı ulaşılamaz hale geldi (savunma olarak bırakıldı); kasiyer akışı 1 adım uzadı. Migration YOK. -->

---

---

**ADR-014 Amendment (2026-12-23) — Ödeme bütünlüğü (denetim N-01, N-02, N-04, N-16)**

- **K1 — Kalem bazlı ödeme:** tutar, seçilen kalemlerin sunucudaki bedeline eşit olmak zorunda (`PAYMENT_ITEMS_MISMATCH`); iptal edilmiş kalem ödenemez. Ödenmiş kalem iptal/ikram edilemez, fiyatı değişemez, adedi ödenenin altına inemez (`ORDER_TOTAL_BELOW_PAID`: önce Ödeme İptali). Adisyona dağıtılmamış (`scope='full'`) ödemede kural değişmez.
- **K2 — Tekrar anahtarı tek ödemeye aittir:** aynı anahtar başka sipariş, tutar ya da ödeme tipiyle gelirse eski ödeme "başarılı" diye dönmez → 409 `IDEMPOTENCY_KEY_REUSED`. Ayrı Ayrı Öde artık yanıt kaybında aynı anahtarla yeniden dener.
- **K3 — Para üstü (§11.4 düzeltmesi):** `change_amount_cents = alınan − ödeme − bahşiş`. Eski kayıtlar düzeltilmez; sütunu okuyan rapor ya da fiş yok.
- **K4 — Masası silinmiş ödenmiş adisyon** yeniden açılmaz (`PAYMENT_VOID_TABLE_DELETED`); hiçbir masada görünmezdi. Masa silme, açık sipariş kontrolünden önce masa satırını kilitler.