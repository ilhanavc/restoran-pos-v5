## ADR-027 — Mobil Operasyonel Terminal Genişlemesi (3-Nokta Aksiyon Menüsü)

- **Durum**: Accepted (2026-06-29 — ürün sahibi 3 açık kararı onayladı: K3 = hafif onay dialog'u (b); Yazdır = MVP/Faz A; Split = v5.1 (Quick Pay + tam Öde MVP))
- **Tarih**: 2026-06-29
- **Bağlı ADR'lar**: ADR-025 (mobil garson kickoff — K1 kapsam 3 ekran, K4 ABAC genişletme sınırı); ADR-026 (mobil UI tasarım kuralları — K6 frontend explicit gating, K2 ekran envanteri, K3 görsel dil, 2026-06-29 Amendment); ADR-008 §7 (garson tenant-geneli açık adisyon ABAC, owner-guard void); ADR-002 §6 (RBAC role matrix — `payments.create` admin/cashier; garson `—`); ADR-013 (sipariş alma + comp/void domain); ADR-014 (ödeme akışı — Quick Pay + Split + Idempotency-Key, `POST /payments` admin/cashier); ADR-024 (audit coverage — `payment.created`/`order.paid` event'leri yazılır); ADR-004 (Print Agent — baskı restoran PC'sinde, cloud'dan doğrudan yazıcı imkânsız); ADR-009 (areas/masa domain). Charter §78 (mobil MVP = garson, ödeme/iptal/comp YOK).

### Bağlam

ADR-025/026 mobili **saf garson terminali** olarak kilitledi: Login → Masalar → Sipariş, ödeme/iptal/comp YOK (charter §78). Ürün sahibi, **dolu masa kartlarına 3-nokta operasyonel menü** istedi — referans, günlük aktif kullandığı kendi kasiyer POS uygulaması (hem görsel hem işlevsel). Bu, mobili saf garson terminalinden **kısmi POS terminaline** çevirir: garson artık ödeme alabilir, adisyon bastırabilir, masa yönetimi yapabilir.

Bu bir **kapsam genişlemesidir** ve CLAUDE.md kapsam kilidi (core directive 6) bunu ADR ile gerekçelendirmeyi şart koşar. Gerekçe iki ayaklı: **(1) v3 paritesi** — v3'te masa transfer (`POST /api/tables/:id/transfer`) vardı; pide/lokanta operasyonunda garsonun masada ödeme alıp adisyon bastırması rutin akıştı (charter §10: garson koşarak kasaya geliyordu — v5 bunu mobile taşıyarak çözüyor). **(2) Ürün sahibi operasyonel kararı** — yoğun saatte 25 masa / 2-4 garson gerçeğinde, ödeme/baskı/masa-yönetimi için kasaya koşmak iş akışını kesiyor (öncelik #3, UX). İptal/comp **bilinçli olarak DIŞARIDA** tutuldu (aşağı K2).

**Onaylanan 6 aksiyon (ürün sahibi netleştirdi):** Öde, Hızlı Öde, Yazdır, Masayı Değiştir, Masaları Birleştir, Adisyon Aktar.
**Reddedilen 3 aksiyon (ürün sahibi istemedi):** İptal Et, İkram (comp), Müşteri Ata. → Garson HÂLÂ iptal/comp/müşteri-ata YAPAMAZ.

**Yetki kararı (ürün sahibi):** "Garson dahil herkes" bu 6 aksiyonu yapar. Mobilde giriş yapan garson da ödeme/baskı/masa-yönetimi yapar. Bu, ADR-002 §6 RBAC matrisinin garson satırını (ödeme `—`) ve ADR-008 §7'nin "ödeme genişlemez" sınırını **kısmen tersine çevirir** (aşağı K1/K2 + amendment işaretleri).

**Backend denetimi (architect doğruladı — kod okundu):**
- **Öde / Hızlı Öde:** `apps/api/src/routes/payments.ts` VAR ✅ — `POST /payments` (Idempotency-Key header + body, ADR-014 §10.10), `GET /payments`, `GET /payments/orders/:orderId/split-state`. **AMA `authorize(['admin','cashier'])`** (satır 47, 204, 231) → garson 403 alır; ABAC açılmalı.
- **Yazdır:** `apps/api/src/routes/print-jobs.ts` VAR ✅ ama **yalnız agent-facing** (`GET /print/v1/jobs/next`, `POST /jobs/:id/result`, `/agent/register`, `/agent/refresh`) + KDS auto-enqueue (`enqueueKitchenJob`). **On-demand adisyon/fiş baskı endpoint'i YOK** ❌ — web bile reprint için bir endpoint'e sahip değil. "Yazdır" SIFIRDAN bir on-demand print job enqueue endpoint'i gerektirir.
- **Masayı Değiştir / Masaları Birleştir / Adisyon Aktar:** v5 backend'de **YOK** ❌. `tables.ts` CRUD-only (`POST /`, `GET /`, `PATCH /:id`, `DELETE /:id`, `PATCH /:id/area`); `orders.ts`'de move/merge/transfer route'u yok (yalnız `enqueueKitchenJob` import'u eşleşti). **v3 referansı:** `D:\dev\restoran-pos-v3\server\routes\tables.js:107-140` `POST /:id/transfer` = masa-değiştir (kaynak→hedef, hedef boş olmalı, order taşınır, audit + `table:transferred` emit). v3'te **ayrı merge/bill-transfer route yok** — "Birleştir"/"Adisyon Aktar" v3-kavramsal ama v5'te sıfırdan domain tasarımı gerektirir.

### Karar

#### K1 — Kapsam genişlemesi onaylanır: mobil = kısmi POS terminali (6 aksiyon, v3 paritesi + ürün sahibi kararı)

Mobil 3-nokta menüsü **6 operasyonel aksiyon** kazanır: Öde, Hızlı Öde, Yazdır, Masayı Değiştir, Masaları Birleştir, Adisyon Aktar. Bu, ADR-025 K1 "saf garson, 3 ekran"ı **operasyonel terminale** genişletir. Kapsam kilidi gerekçesi: v3 paritesi (masa transfer + masada ödeme rutindi) + ürün sahibi açık operasyonel kararı (kasaya koşmayı ortadan kaldırır). **Sessiz kapsam büyümesi değil** — bu ADR açık gerekçe + amendment işaretleriyle kilitler.

**MVP / v5.1 ayrımı (her aksiyon):**

| Aksiyon | Backend durumu | MVP / v5.1 | Faz |
|---|---|---|---|
| Öde | VAR (ABAC aç) | **MVP** | A |
| Hızlı Öde | VAR (ABAC aç) | **MVP** | A |
| Yazdır (on-demand adisyon) | Endpoint YOK (yeni) | **MVP** | A* |
| Masayı Değiştir | YOK (sıfırdan) | **v5.1** (öneri) | B |
| Masaları Birleştir | YOK (sıfırdan) | **v5.1** (öneri) | B |
| Adisyon Aktar | YOK (sıfırdan) | **v5.1** (öneri) | B |

\* Yazdır backend'i küçük (tek enqueue endpoint + ADR-004 render reuse) → MVP'de Faz A ile birlikte yapılabilir; ama yeni endpoint olduğu için kendi alt-iş kalemi + db-migration-guard değerlendirmesi alır. **KARAR (2026-06-29, ürün sahibi): Yazdır = MVP / Faz A** (Öde akışının doğal tamamlayıcısı, fiş basmadan ödeme eksik).

#### K2 — ABAC: hangi permission garson/herkese açılır (İPTAL/COMP KAPALI kalır — net çiz)

**AÇILAN (garson dahil herkes):**
- `payments.create` — `POST /payments` `authorize`'ı `['admin','cashier']` → **`['admin','cashier','waiter']`**. Quick Pay + normal Öde + Split aynı endpoint'i tüketir (ADR-014). Idempotency-Key zaten zorunlu (çift-tahsilat koruması korunur).
- `payments.read` — `GET /payments` + `GET /payments/orders/:orderId/split-state` garsona açılır (ödeme ekranı state hidrasyonu için).
- `print.bill` (yeni permission) — on-demand adisyon/fiş baskı, garson dahil herkes.
- `tables.move` / `tables.merge` / `orders.transferBill` (yeni permission'lar, **Faz B**) — garson dahil herkes; her biri kendi ADR'sinde ABAC detayı + tenant-izolasyon.

**KAPALI KALAN (garson ASLA — bu ADR genişletmez):**
- **Sipariş İptali** — `POST /orders/:id/cancel`, `PATCH /orders/:id {status:'cancelled'}` → admin/cashier (ADR-008 §7c değişmez).
- **İkram / comp** — `isComped` toggle → admin/cashier (ADR-008 §7c + ADR-013 §9.2 değişmez).
- **Müşteri Ata** — varsayılan kapsam-dışı (ADR-026 K6 render edilmez kalır).
- **Kalem void/edit** — garson yalnız `created_by_user_id === self` AND `status='new'` (ADR-008 §7b owner-guard değişmez; mutfağa gitmiş/başkasının kalemi salt-okunur).

**Cross-tenant ASLA** — her sorgu `tenant_id` WHERE; genişleme yalnız tenant içi (ADR-008 §7c kuralı korunur).

#### K3 — Emniyet: audit ZORUNLU + PIN/onay opsiyonu (KARAR BEKLİYOR — ürün sahibi)

**Audit (zorunlu, ADR-024 reuse):** Garson artık ödeme yapabildiğinden forensic emniyet kritik. ADR-024 `payment.created` + `order.paid` event'lerini zaten yazıyor (tx-variant `payments.createTx`/`payOrderTx`, aktör = `req.user.sub`) → **garson ödemesi otomatik audit'lenir, ek iş yok** (yalnız aktörün artık garson olabilmesi). Faz B aksiyonları (move/merge/transfer) **kendi audit event'lerini** tanımlar (`table.moved` / `table.merged` / `order.bill_transferred` — entity.verb 2-segment, ADR-024 deseni) — her birinin ADR'sinde + ALLOWED_KEYS PII-safe.

**PIN / onay opsiyonu — KARAR (2026-06-29, ürün sahibi): (b) hafif onay dialog'u.** "Garson dahil herkes ödeme alır" güçlü bir yetki. Parasal aksiyonlar (Öde / Hızlı Öde) öncesi **tek-dokunuş onay dialog'u** ("Ödemeyi onaylıyor musun? ₺X") render edilir — yanlış-dokunuş/yanlış-tahsilat koruması, akışı kesmez. PIN (a) reddedildi (UX yavaşlatır + cihaz eşleştirme v5.1); salt-audit (c) reddedildi (onay dialog'u ucuz emniyet katmanı). **ADR-026 Amendment 2026-06-29 §E** ile çelişmez (o "başarı popup'ı"nı kaldırdı; bu **aksiyon-öncesi** onay — farklı). Faz B masa-yönetimi aksiyonları için onay dialog'u her aksiyonun kendi ADR'sinde değerlendirilir.

#### K4 — 3-Nokta UI: bottom-sheet aksiyon menüsü (ADR-026 görsel diliyle uyum)

**Tetikleyici + erişim noktaları:**
- **Masalar ekranı — dolu masa kartı:** kartta **3-nokta (kebab) ikonu** (sağ-üst köşe; ADR-026 K2 dolu kart amber/kırmızı tint korunur). Dokunma → **bottom-sheet aksiyon menüsü** (ADR-026 K1 Adisyon sheet'iyle aynı paternin alt-sheet'i — tutamak + başlık `Masa N` + aksiyon satırları + X). Boş kart 3-nokta **YOK** (aksiyon yok).
- **Order ekranı başlığı:** ADR-026 K2 başlık `[← | Masa N | sepet ikonu]` → sepet ikonu yanına **3-nokta ikonu** (aynı 6 aksiyon). Garson sipariş alırken masaya gitmeden ödeme/baskı/masa-yönetimi yapabilir.

**Sheet içeriği (referans paterni):** ikon + Türkçe etiket satırları, ≥44pt dokunma hedefi (ADR-026 K3). Parasal aksiyonlar (Öde/Hızlı Öde) görsel olarak gruplanır (üst); masa-yönetimi (Değiştir/Birleştir/Aktar) alt grup; Yazdır ortada. **Faz A'da yalnız Öde/Hızlı Öde/Yazdır render edilir**; Faz B aksiyonları backend gelene kadar **render EDİLMEZ** (ADR-026 K6 explicit gating ruhu — yetkisiz/yok aksiyon hiç görünmez). İptal/comp/müşteri-ata **hiçbir zaman render edilmez** (K2).

**Ödeme/Split UI:** ADR-014 web ödeme akışının (Quick Pay tek-dokunuş, Split modal) mobil muadili — ayrı tasarım ADR'si gerekebilir (Faz A iş kalemi içinde hci-reviewer ile netleşir). **KARAR (2026-06-29, ürün sahibi): Quick Pay + tam Öde ekranı (nakit/kart) = MVP; Split (kişi/kalem bölme) = v5.1.** Quick Pay basit, Split modal mobil-port karmaşık.

#### K5 — Fazlama (NET): Faz A = backend HAZIR, Faz B = backend YOK

**Faz A — Backend HAZIR (Öde / Hızlı Öde / Yazdır):**
- Öde/Hızlı Öde: yalnız `payments.create`/`payments.read` ABAC açılır (`+waiter`) + mobil ödeme UI + 3-nokta sheet. Backend mutation yazılmaz (endpoint var).
- Yazdır: tek yeni on-demand print enqueue endpoint (ADR-004 render reuse) + `print.bill` permission + UI.
- **Gate: security-reviewer ZORUNLU** (parasal yetki garsona açılıyor — IDOR + yanlış-tahsilat yüzeyi), + hci/turkish-ux/i18n (UI), + db-migration-guard (yeni permission seed + print endpoint).
- Tahmin: küçük (ABAC genişletme + UI + 1 endpoint).

**Faz B — Backend YOK (Masayı Değiştir / Masaları Birleştir / Adisyon Aktar):**
- Her biri **kendi ADR** + migration (gerekirse) + domain + endpoint + ABAC + UI + test.
- **Muhtemelen ayrı sprint / v5.1** (charter MVP = 3 ekran; bu 3 aksiyon yeni domain yüzeyi, masada-tek-aktif-sipariş invariant'ına dokunur — K6).
- Her biri ayrı PR zinciri: ADR (architect) → migration (db-migration-guard) → backend (implementer + security-reviewer) → UI (hci/turkish-ux/i18n).

#### K6 — Faz B domain notu (yüksek-seviye — detay tasarım her aksiyonun kendi ADR'sinde)

Bu aksiyonlar **masada-tek-aktif-sipariş invariant'ına** + KDS'e + print'e dokunur. Yüksek-seviye semantik (detay Faz B ADR'lerinde):

- **Masayı Değiştir (move/transfer):** Bir masanın aktif siparişini boş başka masaya taşı. v3 davranışı (`tables.js:107-140`): hedef masa **boş olmalı**, `orders.table_id` güncellenir, kaynak masa boşaltılır, atomik tx, audit + realtime emit. v5 etkilenen: `orders.table_id` (FK + tenant composite), masa-durum türetimi (ADR-026 K8 `orders.*`'tan dolaylı), realtime (`table.moved` veya mevcut `orders.*` invalidate). **Invariant korunur** (her masa ≤1 aktif sipariş). En basit Faz B aksiyonu — v3 paritesi net.
- **Masaları Birleştir (merge):** İki dolu masanın siparişlerini tek masada topla → **masada-tek-aktif-sipariş invariant'ını zorlar** (iki aktif sipariş → bir sipariş). Seçenek: (a) kaynak siparişin kalemlerini hedef siparişe taşı + kaynak siparişi kapat/iptal, (b) yeni birleşik sipariş. KDS etkisi (taşınan kalemlerin `status`/print durumu), audit, ödeme bütünlüğü (kısmi ödeme varsa?) **karmaşık** → kendi ADR'si zorunlu, v5.1 güçlü aday.
- **Adisyon Aktar (bill transfer):** Bir adisyonun **bir kısım kalemini** başka masaya/adisyona aktar (split-table senaryosu — müşteri masa değiştirdi, bazı kalemler gitti). Kalem-düzeyi taşıma + kalan/yeni sipariş bölme + ödeme/KDS tutarlılığı. En karmaşık; v5.1.

**Ortak risk:** üçü de ödeme yapılmış/mutfağa gitmiş kalemlerle etkileşince veri bütünlüğü (#2) riski taşır. Faz B ADR'leri bu kenar durumları (kısmi ödeme sonrası taşıma, `sent` kalem taşıma) açıkça çözmeli.

### Alternatifler

- **A — Mobili saf garson tut, ödeme/baskı kasiyerde kalsın (ADR-025 K1 değişmez):** REDDEDİLDİ — ürün sahibi açık operasyonel ihtiyaç belirtti (kasaya koşma iş akışını kesiyor, charter §10 problemi). v3 paritesi de destekliyor.
- **B — 6 aksiyonun hepsini tek MVP'de yap:** REDDEDİLDİ — Masa-yönetimi 3 aksiyonu sıfırdan domain + invariant riski; MVP'yi şişirir + veri bütünlüğü riski. Fazlama (Faz A hazır-backend, Faz B yeni-backend) cerrahi sınır.
- **C — Garsona ödeme açma, yalnız "ödeme talebi" oluştur (kasiyer onaylar):** REDDEDİLDİ — ürün sahibi "garson dahil herkes öder" dedi; iki-aşamalı onay akışı kapsamı büyütür, operasyonel ihtiyaca aykırı. (Yanlış-tahsilat koruması K3 onay dialog'u ile hafifçe çözülür.)
- **D — İptal/comp'u da aç (tam POS terminali):** REDDEDİLDİ — ürün sahibi açıkça istemedi; iptal/comp en yüksek suistimal yüzeyi (parasal kayıp + forensic). Garson kademesinde KAPALI kalır (K2).
- **E — Web'in "tüm butonları render et + 403" modeli mobile taşı:** REDDEDİLDİ — ADR-026 K6 explicit gating korunur; yok/yetkisiz aksiyon hiç render edilmez.

### Sonuçlar / Riskler

- (+) Garson kasaya koşmadan ödeme/baskı/masa-yönetimi yapar → yoğun-saat iş akışı kesilmez (öncelik #3). v3 paritesi + ürün sahibi kararı karşılanır.
- (+) Faz A reuse-ağırlıklı: `POST /payments` + ADR-024 audit + ADR-004 render zaten var; yalnız ABAC + UI + 1 endpoint.
- (+) Fazlama veri-bütünlüğü riskini izole eder: hazır-backend (A) hızlı, yeni-domain (B) kendi ADR + gate.
- (−) **Parasal yetki garsona açılır → IDOR + yanlış-tahsilat + suistimal yüzeyi büyür.** Mitigasyon: security-reviewer gate (Faz A zorunlu) + ADR-024 audit (her ödeme kanıtlı) + K3 onay dialog'u + Idempotency-Key (çift-tahsilat) + cross-tenant ASLA + iptal/comp KAPALI.
- (−) Faz B 3 aksiyon masada-tek-aktif-sipariş invariant'ına dokunur → veri bütünlüğü (#2) riski; her biri kendi ADR + kenar-durum çözümü şart.
- (−) ADR-025 K1 + charter §78 + ADR-026 K6 + ADR-008 §7 amendment gerektirir (aşağı). Doküman-tutarlılık borcu; bu ADR amendment'leri **işaret eder**, gövdeleri implementer/architect ayrı uygular.
- (✓) Açık kararlar 2026-06-29 onaylandı: K3 = (b) hafif onay dialog'u · Yazdır = MVP/Faz A · Split = v5.1 (Quick Pay + tam Öde MVP). Faz A başlayabilir.

### Gerekli Amendment'ler (bu ADR İŞARET EDER — gövdeler ayrıca uygulanacak, bu ADR mevcut ADR'leri DEĞİŞTİRMEZ)

> Aşağıdaki taslaklar amendment **niyetini** sabitler. Karar onaylanınca implementer/architect ilgili ADR gövdelerine ekler (Amendment History deseni). Bu ADR yalnız decisions.md'ye eklenir.

- **Charter §78 — KISMİ reversal (taslak):** "Mobil = garson; ödeme/iptal/comp YOK" → "Mobil = garson + kısmi operasyonel terminal; **ödeme (Öde/Hızlı Öde) + on-demand adisyon baskı + masa-yönetimi (move/merge/transfer) AÇIK** (ADR-027); **iptal/comp/müşteri-ata KAPALI**." (Faz B aksiyonları MVP'de değilse "v5.1" notuyla.)
- **ADR-025 K1 (taslak):** "saf garson, 3 ekran, ödeme/iptal/comp YOK" → "ADR-027 ile 6 operasyonel aksiyon (ödeme/baskı/masa-yönetimi) eklenir; iptal/comp KAPALI kalır."
- **ADR-026 K6 (taslak):** RENDER EDİLMEYECEKLER listesinden **Ödeme/Hızlı Öde + Yazdır + Taşı (transfer)** çıkarılır (artık 3-nokta sheet'te render edilir, ADR-027 K4). **İptal + İkram (comp) toggle + Müşteri ata RENDER EDİLMEZ kalır.** Satır 3-nokta menüsü (kalem-düzeyi) ≠ kart/başlık 3-nokta (operasyonel) — karıştırma; kalem void owner-guard değişmez.
- **ADR-008 §7 (taslak — yeni §7e Amendment):** Garson ABAC genişler: `payments.create`/`payments.read` (`POST /payments` + GET'ler) + `tables.move`/`tables.merge`/`orders.transferBill` (Faz B) garsona açılır. **comp/void/sipariş-iptali KAPALI kalır (§7c değişmez); cross-tenant ASLA.** Gate: security-reviewer.

### Kapsam kilidi (bu ADR'nin DIŞINDA / v5.1)

- **İptal Et / İkram (comp) / Müşteri Ata mobilde** — garson kademesinde ASLA (K2/D); admin/cashier'da kalır.
- **Masayı Değiştir / Birleştir / Adisyon Aktar** — Faz B, her biri kendi ADR; muhtemelen v5.1 (K5/K6).
- **PIN / cihaz eşleştirme** — v5.1 (ADR-025 K6, charter §90); K3 onay dialog'u PIN'in yerine geçmez ama MVP-yeterli.
- **Split payment mobil UI** — v5.1 (ürün sahibi onayladı 2026-06-29; Quick Pay + tam Öde MVP).
- **Refund / uncomp** — kapsam dışı (ADR-014/ADR-024 v5.1).

### Uygulama Planı / İş Kalemleri (sıralı — branch-first, DoD, CI yeşil olmadan merge YOK)

**Faz A (backend HAZIR — MVP):**
1. **ADR-027** (bu doküman — ✅ Accepted 2026-06-29, 3 açık karar çözüldü) + 4 amendment uygulandı (charter §78 / ADR-025 K1 / ADR-026 K6 / ADR-008 §7e). Gate: architect.
2. **ABAC genişletme: `payments.create` + `payments.read` → `+waiter`** (`apps/api/src/routes/payments.ts` authorize + `packages/shared-types/src/permissions.ts` matrix + ADR-008 §7e). Gate: implementer + **security-reviewer** (parasal yetki + IDOR) + db-migration-guard (permission seed varsa).
3. **On-demand adisyon baskı endpoint** (`print.bill` permission + enqueue endpoint, ADR-004 render reuse, audit). Gate: implementer + **security-reviewer** (yeni endpoint) + db-migration-guard.
4. **Mobil 3-nokta bottom-sheet + Öde/Hızlı Öde UI + Yazdır + K3 onay dialog'u** (Masalar dolu kart + Order başlık; ADR-026 görsel dili; i18n key'ler). Gate: implementer + **hci-reviewer + turkish-ux-reviewer + i18n-key-checker** + security-reviewer (parasal UI).

**Faz B (backend YOK — her biri kendi sprint, muhtemelen v5.1):**
5. **ADR-028 (rezerv): Masayı Değiştir** — domain + migration + endpoint + ABAC + UI + test (v3 paritesi, en basit).
6. **ADR-029 (rezerv): Masaları Birleştir** — invariant-zorlayan, kenar-durum ağır.
7. **ADR-030 (rezerv): Adisyon Aktar** — kalem-düzeyi split, en karmaşık.

### Cross-ref tablosu

| Konu | Kaynak | Doğrulanan içerik |
|---|---|---|
| `POST /payments` admin/cashier (garson 403) | `apps/api/src/routes/payments.ts:47,204,231` | ✓ kodda tespit (`authorize(['admin','cashier'])`) |
| Idempotency-Key header+body | `payments.ts:48-55` (ADR-014 §10.10) | ✓ |
| Print yalnız agent-facing + KDS auto-enqueue; on-demand bill endpoint YOK | `print-jobs.ts` (jobs/next, result, agent/register/refresh) + `enqueueKitchenJob` | ✓ kodda tespit |
| tables.ts CRUD-only (move/merge YOK) | `tables.ts` (POST/GET/PATCH/:id/DELETE/PATCH :id/area) | ✓ |
| orders.ts'de move/merge/transfer route YOK | `orders.ts` (yalnız enqueueKitchenJob import eşleşti) | ✓ |
| v3 masa transfer davranışı (hedef boş, order taşı, audit+emit) | `D:\dev\restoran-pos-v3\server\routes\tables.js:107-140` | ✓ (v3 davranış özeti) |
| Garson ödeme/comp/iptal `—` (RBAC) | ADR-002 §6 + ADR-008 §7c | ✓ |
| comp/void audit yazılır, aktör=req.user.sub | ADR-024 K2/K3 | ✓ |
| Mobil = garson, ödeme/iptal/comp YOK | charter §78 | ✓ (KISMİ reversal işaretlendi) |
| Frontend explicit gating, void owner-guard | ADR-026 K6 + ADR-008 §7b | ✓ (amendment işaretlendi) |

<!-- ADR-027 Accepted (2026-06-29) — architect sub-agent + ürün sahibi 3 karar onayı; Mobil Operasyonel Terminal Genişlemesi (3-nokta aksiyon menüsü); mobil saf-garson → kısmi POS terminali; 6 aksiyon AÇIK (Öde/Hızlı Öde/Yazdır/Masayı Değiştir/Birleştir/Adisyon Aktar), 3 KAPALI (İptal/İkram-comp/Müşteri Ata garson ASLA); gerekçe v3 paritesi + ürün sahibi kararı (kapsam kilidi açık gerekçe); K1 kapsam genişleme + MVP/v5.1 matrisi; K2 ABAC payments.create/read+waiter + print.bill + tables.move/merge/orders.transferBill (Faz B), comp/void/iptal/müşteri-ata KAPALI, cross-tenant ASLA; K3 audit zorunlu (ADR-024 reuse, garson ödeme otomatik audit) + PIN/onay KARAR BEKLİYOR (architect öneri: hafif onay dialog b); K4 3-nokta bottom-sheet (dolu masa kartı + Order başlık, ADR-026 K1 sheet paterni, Faz B render edilmez backend gelene dek); K5 fazlama A=backend HAZIR (Öde/Hızlı Öde ABAC + Yazdır endpoint) B=backend YOK (move/merge/transfer kendi ADR+migration+test, muhtemelen v5.1); K6 Faz B domain notu (masada-tek-aktif-sipariş invariant + KDS + print, move v3-pariteli basit, merge invariant-zorlayan, transfer kalem-split en karmaşık); backend denetimi: payments VAR(ABAC kapalı) / print agent-only on-demand-bill YOK / tables CRUD-only / orders move-merge-transfer YOK; amendment İŞARET (charter §78 kısmi reversal / ADR-025 K1 / ADR-026 K6 / ADR-008 §7e) gövde ayrı uygulanır; iş kalemleri Faz A 4 PR (ADR+amendment / payments ABAC / print.bill endpoint / mobil sheet+ödeme UI) gate security-reviewer+hci+turkish-ux+i18n+db-migration-guard, Faz B ADR-028/029/030 rezerv; kararlar onaylandı 2026-06-29: K3 onay-dialog(b) / Yazdır MVP-FazA / Split v5.1; reddedilen: saf-garson-tut / hepsi-tek-MVP / ödeme-talebi-2aşama / iptal-comp-aç / web-403-render-all -->

### Amendment 1 (2026-07-08, Session 89) — Adisyon (Kasa) Fişi Adisyo-Tarzı Yeniden Tasarım + Parçalı Ödeme Dökümü

- **Durum**: Accepted (2026-07-08, Session 89 — işletme sahibi/kullanıcı onayı; architect taslağı + kod-doğrulanmış veri akışı)
- **Tarih**: 2026-07-08 (Session 89)
- **İlişki**: ADR-027 Faz A "Yazdır" (on-demand adisyon baskı — `enqueue-bill-job.ts` + iki çağıran: `orders.ts:698` `POST /orders/:id/print-bill` + `payments.ts:214` pay-and-print, ADR-014 K7) çıktısının **içerik/düzen genişlemesi**. ADR-004 §7 (pure render — `BillReceiptParams → Uint8Array`, IO/clock/random yok) **paterni DEĞİŞMEZ** — bu amendment yalnız params/düzeni o pattern İÇİNDE genişletir; ADR-004 Amd3 (kasa codepage 61 / ESC t 61) + Amd4 (spooler transport) **dokunulmaz**. ADR-032 (jobKinds routing) DEĞİŞMEZ — hâlâ `payload.kind='bill'` → kasa yazıcısı.

**Neden ADR-027 amendment (ADR-004 değil):** Adisyon fişi bir ADR-027 Faz A **feature** teslimatı (on-demand baskı + enqueue orkestrasyonu + iki çağıran). Bu yeniden tasarım o feature'ın **çıktısını + veri bağlamasını** genişletir → izlenebilirlik ADR-027'de kalmalı. ADR-004 §7 saf-render **kontratı** tür olarak değişmiyor (fonksiyon hâlâ pure `params → bytes`); `bill-receipt.ts` başlığı zaten iki ADR'yi de anıyor. Transport/codepage kararları ADR-004'te kalır; **içerik/düzen** ADR-027 feature'ının parçası.

### Bağlam

Mevcut fiş (`apps/api/src/print/templates/bill-receipt.ts`, `WIDTH=40`) v3-minimal: başlık + `ADİSYON` + masa/fiş-no/tarih + 2-kolon kalem (`Nx ad … tutar TL`) + `TOPLAM` + `Teşekkür ederiz`. İşletme sahibinin günlük kullandığı Adisyo fişine kıyasla üç eksik: (1) düzen okunurluğu (kolon dar, çift-boyut yok), (2) kalem modifiye/not görünmüyor, (3) **parçalı/çok-türlü ödemede tahsil/kalan dökümü yok**. Kullanıcı sözü: "ayrı ayrı ödeme + farklı türler → tahsil edilen ve kalan fişi." Bu MVP-içi (v3 fiş paritesi + zaten-var veri bağlama). ₺ glyph / grafik / logo / düzenlenebilir header **v5.1** (kapsam kilidi).

### Karar

**A. Düzen — Adisyo referansı (`bill-receipt.ts` yeniden yaz, `WIDTH` 40 → 48):**
- 48 kolon (POS-80 CP857 tam genişlik).
- Çift-boyut (`ESC ! doubleHeight+doubleWidth`): tenant başlık + `TUTAR` (toplam) + `AFİYET OLSUN`.
- **3-kolon kalem satırı:** `ad · adet · tutar` (tutar sağa dayalı; ad taşarsa kırp).
- **Modifiye alt-satırı:** kalem altında `  [option1, option2]` (option_name_snapshot listesi).
- **Kalem notu alt-satırı:** `  (not)` (order_items.note, varsa).
- **Ayraçlar:** majör `=`×48 (bloklar arası), minör `-`×48 (kalem/toplam sınırı).
- Kesim öncesi **4 satır besleme**.
- **Sade** (kullanıcı kararı): adres/telefon/KDV/"bilgi fişidir" YOK. Footer iki satır: `AFİYET OLSUN` (çift-boyut) + `Teşekkür ederiz`.
- Para "TL" olarak devam (₺ = U+20BA CP857'de yok → grafik baskı = v5.1). Fiş no = kısa `order_no`. Birim = **adet** (mevcut birim; Adisyo'nun "Tam/Yarım porsiyon"u DEĞİL).

**B. Kontrat genişlemesi (`BillReceiptParams` — `bill-receipt.ts` içinde render-input olarak kalır, shared-types'a TAŞINMAZ):**
- `order_type: 'dine_in' | 'takeaway'` — "Sipariş Kanalı" satırı.
- `server_name: string | null` — garson (users.name @ `orders.waiter_user_id`; null=paket/atanmamış).
- `items[].note: string | null` + `items[].modifiers: string[]`.
- `payments: Array<{ type: PaymentType; amountCents: number }>` — tür + tutar.
- `paidTotalCents: number` + `remainingCents: number`.

**C. Koşullu ödeme dökümü:**
- `payments.length > 1` (parçalı / çok-türlü ödeme) → toplamdan sonra döküm bloğu: `Tahsil Edilen: <paidTotal> TL` · minör ayraç · `----Ödemeler----` · her ödeme satırı (`<tür> … <tutar> TL`) · `Kalan: <remaining> TL`.
- `payments.length ≤ 1` → **yalın adisyon** (döküm YOK — tek/ödemesiz senaryoda gürültü eklemez).

**D. Veri akışı (kod-doğrulandı — YENİ MIGRATION YOK; tüm veri mevcut kolonlarda):**
`enqueue-bill-job.ts` **tek fetch otoritesi** olur (orderId'den kendi çeker) → iki çağıran (`orders.ts:698` + `payments.ts:214`) yalnız `{orderId, tenantId, actorUserId}` geçer; şu an tekrarlanan `findOrderById` + `detail.items.map(...)` çağırandan kalkar (minimum değişim + DRY):
- **payments:** `createPaymentsRepository(db).findByOrderId(tenantId, orderId)` → `payment_type` (tür) + `amount_cents` (tutar). `paidTotalCents = Σ amount_cents`; `remainingCents = order.total_cents − paidTotalCents`.
- **modifiers:** `order_item_attributes` (Migration 017 snapshot; `option_name_snapshot` — `resolveItemAttributes.ts` yazıyor) → **YENİ read-join** (`findOrderById` bu tabloyu fetch ETMİYOR).
- **order_type / waiter_user_id / item.note:** zaten `orders` / `order_items` kolonları (findOrderById dönüşü veya küçük select genişletme). `server_name` = users join.
- **Render pattern DEĞİŞMEZ:** `renderBillReceipt(params, CODEPAGE_CP857_PAGE61)` (ADR-004 Amd3 kasa codepage 61); saf fonksiyon (IO/clock/random yok) korunur.

**E. Kapsam kilidi (bu amendment DIŞINDA / v5.1):** ₺ glyph + grafik/logo baskı + düzenlenebilir fiş header (adres/tel/vergi no) + oransal font. **Mutfak fişi yeniden tasarımı AYRI sonraki iş** — bu amendment YALNIZ kasa/adisyon fişi.

### Değerlendirilen alternatifler
- **Kontratı `shared-types`'a taşı:** REDDEDİLDİ — `BillReceiptParams` render-input; başka app tüketmiyor (`enqueue-bill-job` tek üretici). Yerinde kalır (cerrahi).
- **Dökümü her zaman bas (tek ödemede de):** REDDEDİLDİ — kullanıcı yalın adisyon istedi; tek ödemede tahsil/kalan gürültü. `> 1` eşiği net.
- **Ödeme/modifier verisini çağıranlar toplayıp geçsin (mevcut item-map paterni):** REDDEDİLDİ — yeni join'i iki yere kopyalar; `enqueue-bill-job` tek-fetch DRY + çağıran minimum değişir.
- **`paid_total`/`remaining` materialize kolonu:** REDDEDİLDİ — Σ payments'ten türetilebilir; migration gereksiz.

### Sonuçlar
- (+) Fiş okunurluğu Adisyo paritesine çıkar; parçalı ödemede tahsil/kalan şeffaf (kullanıcı talebi karşılanır).
- (+) **YENİ MIGRATION YOK** — tüm veri mevcut kolonlarda; DB riski sıfır, ADR-031 K12 CONCURRENTLY-gate tetiklenmez.
- (+) `enqueue-bill-job` tek-fetch → iki çağıran sadeleşir, yeni join tek yerde.
- (+) ADR-004 §7 saf-render + Amd3/Amd4 transport + ADR-032 routing DOKUNULMAZ (izole değişim).
- (−) `bill-receipt.ts` + `bill-receipt.test.ts` tam yeniden yazılır (48-kolon + 3-kolon + döküm dalları snapshot testleri).
- (−) **Ödeme finansal veri + `item.note` serbest metin fişe basılır** (KVKK/PII yüzeyi) → security-reviewer gate ZORUNLU.
- (−) Fetch `enqueue-bill-job`'a taşınınca iki çağıranın item-map'i silinir → orders/payments entegrasyon testleri güncellenir.

### Definition of Done (implementer)
- [ ] `bill-receipt.ts`: `BillReceiptParams` genişlet (order_type, server_name, items[].note, items[].modifiers, payments[], paidTotalCents, remainingCents); `renderBillReceipt` → 48-kolon + çift-boyut başlık/`TUTAR`/`AFİYET OLSUN` + 3-kolon kalem + modifiye/not alt-satır + `=`/`-` ayraç + 4-satır besleme + koşullu döküm (`payments.length > 1`).
- [ ] `enqueue-bill-job.ts`: `BillJobInput` → `{orderId, tenantId, actorUserId}`; içeride payments findByOrderId + `order_item_attributes` read-join + users(server_name) + order_type/note fetch + paid/remaining compute.
- [ ] `orders.ts:698` + `payments.ts:214`: çağrı yalnız identifier geçer (item-map + detail-fetch kaldır / enqueue'ye devret); pay-and-print fire-and-forget davranışı korunur.
- [ ] `bill-receipt.test.ts`: 48-kolon düzen + çift-boyut baytları + 3-kolon hiza + modifiye/not satırı + döküm (>1 ödeme) + yalın (≤1 ödeme) + CP857 Türkçe (`AFİYET`, ğ/Ğ) snapshot.
- [ ] YENİ MIGRATION YOK — doğrula (`payments` / `order_item_attributes` / `orders.order_type` / `orders.waiter_user_id` / `order_items.note` mevcut).
- [ ] **security-reviewer ZORUNLU** (finansal ödeme dökümü + serbest-metin not = PII/KVKK fişe basım).
- [ ] i18n-key gate UYGULANMAZ — fiş ESC/POS server-render, sabit Türkçe string (mevcut template paterni: `ADİSYON`/`TOPLAM:`/`Teşekkür ederiz`); yeni sabitler (`Sipariş Kanalı`/`Garson`/`Tahsil Edilen`/`Ödemeler`/`Kalan`/`AFİYET OLSUN`) aynı desende Türkçe.
- [ ] hci: fiziksel çıktı (POS-80 kasa yazıcısı, spooler transport ADR-004 Amd4) kağıt smoke.
- [ ] Mutfak fişi yeniden tasarımı bu PR'a DAHİL DEĞİL (ayrı iş).

<!-- ADR-027 Amendment 1 (2026-07-08, Session 89) — ADİSYON (KASA) FİŞİ ADİSYO-TARZI YENİDEN TASARIM + PARÇALI ÖDEME DÖKÜMÜ. Yerleşim: ADR-027 Faz A "Yazdır" feature genişlemesi (enqueue-bill-job + 2 çağıran orders.ts:698/payments.ts:214) — ADR-004 §7 pure-render PATTERN değişmez (yalnız params/düzen o pattern içinde), Amd3 codepage61/Amd4 spooler/ADR-032 routing DOKUNULMAZ; ADR-014 K7 pay-and-print besleyen tüketici. A-Düzen: bill-receipt.ts WIDTH 40→48, çift-boyut(ESC ! dblH+dblW) başlık/TUTAR/AFİYET OLSUN, 3-kolon kalem(ad·adet·tutar sağa), modifiye alt-satır [..], not alt-satır (..), majör = / minör - ayraç, kesim öncesi 4 satır besleme; SADE (adres/tel/KDV/bilgi-fişi YOK), footer AFİYET OLSUN+Teşekkür ederiz; para TL (₺ CP857'de yok→grafik v5.1), fiş no=order_no, birim=adet. B-Kontrat BillReceiptParams(+order_type,server_name,items[].note,items[].modifiers,payments[]{type,amountCents},paidTotalCents,remainingCents) render-input kalır shared-types'a taşınmaz. C-Koşullu döküm: payments.length>1→Tahsil Edilen/----Ödemeler----/her ödeme(tür+tutar)/Kalan; ≤1→yalın adisyon. D-Veri akışı YENİ MIGRATION YOK: enqueue-bill-job tek-fetch otoritesi (payments findByOrderId=payment_type+amount_cents / order_item_attributes YENİ read-join modifiers / users server_name / order_type/note zaten kolon), 2 çağıran {orderId,tenantId,actorUserId}'a sadeleşir; paidTotal=Σamount_cents remaining=total−paid; render pattern değişmez CODEPAGE_CP857_PAGE61. E-Kapsam v5.1: ₺/grafik/logo/düzenlenebilir-header; MUTFAK fişi AYRI iş. Alternatifler RED: shared-types'a taşı / döküm-hep-bas / çağıran-toplasın / materialize-kolon. Sonuç(−): bill-receipt.ts+test yeniden yaz, finansal+not PII fişe→security-reviewer ZORUNLU, item-map silinince orders/payments test güncelle. DoD: render+enqueue+2çağıran+test+migration-yok-doğrula+security-reviewer+i18n-gate-YOK(server-render sabit TR)+hci kağıt smoke+mutfak hariç. Kod-doğrulandı: payments.payment_type+amount_cents / findByOrderId / order_item_attributes snapshot(resolveItemAttributes) / findOrderById modifier fetch ETMİYOR / 2 çağıran zaten findOrderById+item-map -->

---

## ADR-027 Amendment 2 — Sipariş İptali Garsona Açılır (mobil 3-nokta menüsü; koruma rolde değil PARA DURUMUNDA)

- **Durum**: **Accepted (2026-07-20)** — ürün sahibi kararı: "3-nokta menüsüne *Siparişi iptal et* eklensin, **garson da iptal edebilsin**." **Kod S100'de sevk edildi** (PR #406, main `3e706e9`); **prod'a HENÜZ İNMEDİ** ve **mobil tarafı yeni APK bekliyor**. Açık kalan dört madde aynı gün karara bağlandı:
  1. **Paket iptali** → garson **paket/gel-al siparişlerini de** iptal edebilir → **K6 DÜŞTÜ** (sipariş türü kısıtı YOK).
  2. **İptal fişi kasa kopyası** → *"kasadan iptal fişi çıkmasına gerek yok, yalnızca ilgili mutfak yazıcısından çıkmalı — fırın veya ızgara"* → **K10 ve K11 DÜŞTÜ**; istenen davranışı **ADR-032 Amd1 K14 zaten sağlıyor** → bu Amendment'ta fiş tarafında **iş yok**.
  3. **Kısmi ödenmiş adisyon** → **hiç kimse iptal edemez (admin dahil)** → **K3 onaylandı**; bu aynı zamanda `cancelOrderTx`'teki mevcut sessiz açığı da kapatır.
  4. **İptal sebebi** → 5 ön-tanımlı seçenek yeterli, serbest metin yok → **K7 onaylandı**.
- **Tarih**: 2026-07-20
- **İlişki**: ADR-027 K1/K2 (mobil operasyonel terminal; iptal/comp/müşteri-ata KAPALI) — **bu Amendment K2'nin iptal maddesini geri alır**. Bağlı: ADR-008 §7c (garson iptal yapamaz — geri alınır) · **ADR-034 B2** (2026-07-12; `orders.cancel` kasiyerden KALDIRILDI — **açıkça geri alınır**) · ADR-025 K4 / ADR-008 Amendment 2026-06-28 (garson tenant-geneli açık adisyon görür; own-only filtre KALDIRILDI — masa-devri) · ADR-014 §9.6 + Amd1 (iptal domain + otomatik iptal) · ADR-024 Amd1 K1/K2 (`order.cancelled` audit, kanonik payload) · ADR-004 Amd6 (iptal fişi) · Amd9 (raster) · **ADR-032 Amd1 K14** (iptal fişi istasyon yönlendirmesi — kasa kopyası talebini gereksiz kıldı) · ADR-029 (`merged` terminal statü) · ADR-033 (`payments.voided_at`) · ADR-002 §6 (RBAC matris) · ADR-026 K6 (yetkisiz aksiyon hiç render edilmez). İlgili ders: [[feedback_rn_modal_layout_traps]].
- **Kapsam (dosya)**: `packages/shared-types/src/permissions.ts` · `apps/api/src/routes/orders.ts` · `packages/db/src/repositories/orders.ts` (`cancelOrderTx` guard) · `packages/shared-domain/src/audit/allowed-keys.ts` · `apps/api/src/__tests__/rbac-parity.test.ts` · `apps/mobile/src/features/orders/actions.ts` + `components/TableActionSheet.tsx` + `components/CancelOrderSheet.tsx` + `features/payments/TableActionsController.tsx` + i18n `tr`. **`enqueue-cancel-job.ts` ve `cancel-receipt.ts` KAPSAM DIŞI** (K10/K11 düştü).

### Neden Amendment (yeni ADR değil)

ADR-027'nin **kendi K2 kararını** revize ediyor ve aynı 3-nokta menüsünün aksiyon kümesini genişletiyor. Yeni domain/aggregate doğmuyor, migration yok. Ancak **iki kırmızı bayrak** var (auth/authorization değişikliği + parasal etki) → security-reviewer zorunlu.

### Bağlam

**Karar öncesi kod gerçeği (hepsi doğrulandı, 2026-07-20):**

1. **Matris**: `orders.cancel` kasiyerde YOK (ADR-034 B2), garsonda da YOK → yalnız admin.
2. **İki farklı iptal yolu, iki farklı yetki:**
   - `POST /orders/:id/cancel` → `authorize(['admin'])`, gövdesi `repo.cancelTakeawayOrder` → **yalnız takeaway**.
   - `PATCH /orders/:id {status:'cancelled'}` → `authorize(['admin','cashier'])`, gövdesi `repo.cancelOrderTx` → **dine-in iptali burada**. Yani **kasiyer dine-in adisyonu İPTAL EDEBİLİYORDU** ama matris "cancel yok" diyordu; parite testi bu route'u `action: null` diye işaretleyerek çelişkiyi *tolere* ediyordu.
   - **KRİTİK**: `PATCH /orders/:id` **ikili amaçlı** — `status:'paid'` dalı *Mod B "Masayı Kapat"* (ödeme almadan masayı kapatma). Bu route'a garson eklenirse garson **para toplamadan adisyon kapatabilir**. Route'u olduğu gibi garsona açmak kabul edilemez.
3. **`cancelOrderTx` guard'ı** yalnız `paid|cancelled|void` reddediyordu → (a) **kısmi ödenmiş adisyon iptal edilebiliyordu** (`payments` satırları öksüz kalır, `total_cents=0` yazılır — kasada para var, adisyon "iptal"); (b) **`merged` reddedilmiyordu** (ADR-029 birleştirme izi bozulabilirdi).
4. **İptal fişi** (aynı gün ADR-032 Amd1 K14 ile değişti): `resolveItemStations()` ile istasyona göre gruplanıp grup başına `payload.kind = 'kitchen' | 'grill'`. **Kasa kopyası YOK.** Şablon **FİYATSIZ** (Amd6 A3: işletme başlığı, FİYAT, müşteri PII bilinçli YOK), raster (Amd9).
5. **Mobil**: `TableActionKind` = `quickPay | printBill | moveTable | mergeTable`; `actions.ts` modül-başı "ASLA (garson kademesinde kapalı): cancelOrder · comp · assignCustomer".
6. **Mobil profil kalıcı değil**: `store/auth.ts` `hydrate()` yalnız token geri yükler, `user` null kalır.

### Araştırma bulguları

- **Sahiplik (ownership) ABAC'ı bu projede *bilinçli olarak terk edilmiş*.** ADR-008 Amendment 2026-06-28 / ADR-025 K4 — garson tenant-geneli AÇIK adisyon görür (masa-devri); eski own-only `waiter_user_id===self` filtresi kaldırıldı. ADR-027 ile açılan hiçbir aksiyon (Hızlı Öde, Yazdır, Masa Değiştir, Adisyon Aktar) sahiplik sormuyor. `permissions.ts`'teki "ABAC: only own orders" yorumları **bayat** (kod öyle davranmıyor).
- Var olan tek sahiplik kapısı **kalem seviyesinde**: `canWaiterEditOrderItem(item, currentUserId)` = `status==='new' && created_by_user_id===currentUserId` — **kalem-düzenleme** kapısı; adisyon-düzeyi iptal için emsal değil.
- **Toast/Menulux/SambaPOS deseni**: iptal yetkisi rol matrisiyle değil **"void reason" + denetim raporu** ile yönetilir; kısıt **para-durumundadır** (ödeme alınmışsa iptal değil, iade akışı).
- v3'te iptal `POST /orders/:id/cancel` — rol kapısı yoktu (tek terminal, tek kullanıcı). v5 çok-kullanıcılı olduğu için denetim izi (kim/neden) v3'ten daha güçlü olmalı.

### Kararlar (K1–K13)

**K1 — Sahiplik-ABAC'ı (yalnız kendi açtığı adisyon) REDDEDİLİR.** Üç gerekçe:
(a) **Operasyona aykırı** — ADR-025 K4 masa-devri kararıyla doğrudan çelişir: garson A masayı açar, vardiya/mola ile B devralır; "müşteri gitti" anında B iptal edemez → kasaya koşar; ADR-027'nin çözdüğü semptom geri gelir.
(b) **Tutarsız** — garson zaten *başkasının* masasında ödeme alıyor, adisyon bastırıyor, masayı taşıyor. Parasal olarak daha ağır olan "ödeme alma" sahiplik sormazken iptalin sorması savunulamaz.
(c) **Teknik olarak kırık** — mobil `auth.user` uygulama yeniden başlayınca `null`; istemci sahipliği hesaplayamaz → aksiyon soğuk-başlatmadan sonra kaybolur. Sunucu `waiter_user_id` ile zorlasa bile UI ile sunucu ayrışır (ADR-026 K6 ihlali).
**Daraltma sahiplikte değil, PARA DURUMUNDA yapılır (K3).**

**K2 — `orders.cancel` matrise geri konur: `waiter` + `cashier`.**
- Garson: ürün sahibi kararı.
- Kasiyer: **kasiyer zaten dine-in iptali yapabiliyordu** (PATCH yolu) — matris bayattı. Garson yapıp kasiyerin yapamaması hem operasyonel saçmalık hem matris-yalanı olurdu. **Bu, ADR-034 B2'nin (2026-07-12) kasiyer-kaldırma kararını AÇIKÇA GERİ ALIR**; B2 o gün "route kaynak-doğru" diyerek matrisi route'a hizalamıştı — şimdi ürün kararı route'u değiştiriyor, matris onu izliyor.
- `kitchen` rolü HARİÇ (değişmez).

**K3 — Para kapısı (asıl daraltma): aktif ödemesi olan adisyon İPTAL EDİLEMEZ — tüm roller.** `cancelOrderTx` içinde, `FOR UPDATE` kilidinden sonra aynı tx'te: `SUM(payments.amount_cents) WHERE order_id=? AND voided_at IS NULL` > 0 ise `409 ORDER_HAS_PAYMENTS` ("Bu adisyonda tahsil edilmiş ödeme var; önce ödemeyi geri alın."). Kısmi ödeme dahil. Bugünkü sessiz veri-bütünlüğü açığını kapatır (öksüz `payments` + `total_cents=0`) *ve* "garson iptal edip parayı cebe atar" senaryosunun tek gerçek teknik kapısıdır. Düzeltme yolu zaten var: ADR-033 ödeme-void (admin+cashier) → void sonra iptal. **Role bağlı DEĞİL** — admin de aynı kapıdan geçer (veri bütünlüğü > kolaylık).

**K4 — `merged` terminal statü guard'a eklenir.** `cancelOrderTx` reddi `paid|cancelled|void` → merkezî `TERMINAL_ORDER_STATUSES` (`+merged`). Mevcut latent hata; iptal yetkisi genişlerken kapanmalı. İptal edilen adisyon **birleştirme hedefi** ise (halen `open`) iptal SERBESTtir — birleşmiş adisyonun tamamı iptal olur, bu doğru davranıştır.

**K5 — Mutfağa gitmiş kalem iptali engellenmez.** `status!=='new'` kalemler de iptal edilir; iptal fişinin varlık sebebi budur (ADR-004 Amd6). Engellemek "müşteri gitti" senaryosunu çözümsüz bırakırdı. Emniyet, engel değil **görünürlük**: **istasyona yönlenmiş mutfak iptal fişi** (ADR-032 Amd1 K14) + `order.cancelled` audit. *(İlk sürümdeki "N ürün mutfağa gitti" onay-uyarısı K8a ile, kasa kopyası K10 ile kaldırıldı.)*

**K6 — ~~Garson ABAC'ı: yalnız `order_type='dine_in'`~~ → DÜŞTÜ (ürün sahibi, 2026-07-20).** "Paket de iptal edebilsin" → **sipariş türü kısıtı YOKTUR**; garson `dine_in`, `takeaway` ve `delivery` adisyonlarının hepsini iptal edebilir. Tek kapı K3'tür. Özgün gerekçe (mobilde paket ekranı yok) kayda geçer ama reddedildi: garsonun masa tahtasından erişemediği bir kaydı iptal etmesi pratikte gerçekleşmez; kısıt route'a ölü kod eklerdi. **Route seviyesinde `order_type` ABAC'ı YAZILMAZ**; handler yine `order_type`'a göre `cancelOrderTx` / `cancelTakeawayOrder` dallanır (K9) — bu **yönlendirmedir, yetkilendirme değil**. `permissions.ts`'te `orders.cancel` satırına ABAC notu **konmaz**.

**K7 — Sebep: ön-tanımlı liste, serbest metin YOK.** `reason` zod enum: `customer_left` (Müşteri gitti) · `wrong_table` (Yanlış masaya girildi) · `wrong_order` (Yanlış sipariş girildi) · `test_entry` (Deneme/hatalı kayıt) · `other` (Diğer).
- **API'de opsiyonel-nullable** (web'in mevcut PATCH yolunu kırmamak için), **mobil UI'da ZORUNLU** (seçim yapılmadan "İptal Et" pasif).
- Serbest metin **reddedildi**: (a) yoğun saatte klavye = akış kesintisi, (b) KVKK — serbest alana müşteri adı/telefonu yazılır, denetim kaydı PII'ye bulaşır.
- Sebep **enum kodu** olarak audit'e yazılır. Kasa fişi K10 ile düştüğü için Türkçe etiket **hiçbir fişe basılmaz**; etiket yalnız mobil arayüzde ve rapor/denetim okumasında kullanılır.

**K8 — Mobil UI.** `TableActionKind`'a `cancelOrder` eklenir; `FAZ_A_TABLE_ACTIONS` listesinin **en sonuna**, ayırıcı çizgiyle ve **yıkıcı stille** (kırmızı ikon + kırmızı etiket). `actions.ts` "ASLA" listesinden `cancelOrder` çıkarılır ("cancelOrder AÇILDI — para kapısı K3 + sebep K7; comp ve assignCustomer KAPALI KALIR").
**Onay akışı — çift onay DEĞİL, tek "sebep ekranı":** başlık, "emin misiniz" gövdesi, **sebep chip'leri** (≥44pt), en altta kırmızı "İptal Et" (sebep seçilene kadar pasif) + "Vazgeç". Sebep seçimi zaten ikinci bilinçli dokunuş = çift onaydan daha iyi (kasıt kanıtı üretir). Başarı → `onPaid()` (masa boşaldı, Order ekranı geri gider — `mergeTable` emsali).

**K8a — WEB PARİTESİ: kalem sayısı + mutfak uyarısı KALDIRILDI (ürün sahibi, 2026-07-20).** İlk sürümde onay ekranı "N ürün iptal edilecek" özeti ve "N ürün mutfağa gitti — hazırlanmışsa çöpe gidecek" uyarısı gösteriyordu. Ürün sahibi mobil ile web iptal ekranının **birebir aynı** olmasını istedi → iki blok çıkarıldı. **Tekrar istenirse İKİ TARAFA birden eklenir**, tek tarafa değil — ayrışmanın kaynağı buydu. Yan etki (bilinçli): "mutfağa gitmiş ürün çöpe gider" bilgisi artık ekranda yok; riski K3 para kapısı + audit taşıyor.

**K8b — Hata SHEET İÇİNDE gösterilir, toast ile DEĞİL (canlı test bulgusu).** İlk sürüm reddi toast ile bildiriyordu; sheet bir `Modal` ve React Native'de modal her şeyin üstünde çizildiği için **toast modalın arkasında kalıp görünmüyordu** → ürün sahibi canlı testte "iptal et'e basınca hiçbir şey olmuyor" dedi. Hata artık sheet'in içinde kırmızı kutuda; sheet açık kalır, yeni denemede temizlenir. **Ders:** modal içindeki akışların hata geri bildirimi modalın İÇİNDE olmalı ([[feedback_rn_modal_layout_traps]]).

**K9 — Kanonik iptal ucu: `POST /orders/:id/cancel` dine-in'i de üstlenir; `PATCH /orders/:id` garsona AÇILMAZ.** Handler `order_type`'a göre dallanır: `dine_in` → `cancelOrderTx`, `takeaway|delivery` → `cancelTakeawayOrder`. `authorize(['admin','cashier','waiter'])` + body `{reason?}`.
`PATCH /orders/:id` **olduğu gibi kalır** (`admin,cashier`) çünkü `status:'paid'` dalı Mod B "Masayı Kapat" — garsona asla açılamaz; ikili amaçlı route'u role göre iç-dallandırmak (rol kontrolünü handler gövdesine gömmek) **reddedildi** (parite testi ifade edemez, gözden kaçar). PATCH'in iptal dalı **deprecated** işaretlenir (web v5.1'de kanonik uca geçer); iki yol da aynı `cancelOrderTx` + aynı audit'i kullandığı için davranış ayrışması olmaz.
**Parite kaydı** (`rbac-parity.test.ts`): `POST /:id/cancel` → `roles: ['admin','cashier','waiter']`, `action: 'orders.cancel'`; `PATCH /:id` → `action: null` + not ("Mod B masayı-kapat + deprecated iptal dalı — waiter HARİÇ, parasal").

**K10 — ~~İptal fişi kasa kopyası~~ → TAMAMEN DÜŞTÜ (ürün sahibi, 2026-07-20).** İlk istekte "kasaya da iptal fişi çıksın" denmişti; seçenekler önüne konunca karar netleşti: *"kasadan iptal fişi çıkmasına gerek yok, yalnızca ilgili mutfak yazıcısından çıkmalı — fırın veya ızgara."* → **`enqueueCancelJob` DEĞİŞMEZ.** İstenen davranış **aynı gün ADR-032 Amd1 K14 ile** uygulandı: iptal kalemleri `resolveItemStations()` ile gruplanıp her istasyonun kendi yazıcısına ayrı iptal fişi basılıyor. Bu Amendment'ta iptal-fişi tarafında **yapılacak iş yoktur**. Kasa kopyası v5.1'de yeniden gündeme gelirse **yeni bir karar gerekir** (içerik/fiyat/PII soruları açık kaldı).

**K11 — ~~Kasa kopyasının içeriği (fiyatlı)~~ → K10 ile birlikte DÜŞTÜ.** `cancel-receipt.ts` **değişmez**; `copy: 'kitchen'|'cashier'` dallanması, fiyat sütunu ve "İPTAL EDİLEN TUTAR / SEBEBİ / EDEN" satırları **yazılmaz**. Fiş bugünkü haliyle (fiyatsız mutfak fişi) kalır.
**Yine de kayda değer uygulama tuzağı (ileride bir iş bu tutarı basmak isterse):** `cancelOrderTx` `orders.total_cents = 0` yazar ve fiş enqueue'su tx'ten SONRA çalışır → **iptal tutarı `orders.total_cents`'ten OKUNAMAZ**; `order_items.total_cents` snapshot'larının toplamından hesaplanmalıdır (kalemler soft-cancel, tutar kolonları yerinde kalır).

**K12 — Denetim izi (ADR-024).** `order.cancelled` event'i korunur (yeni event türü yok), payload `+reason`: `{order_id, auto, reason}`. `ALLOWED_KEYS['order.cancelled']` = `['order_id','auto','trigger_item_id','reason']`. `reason` **enum kodu** (serbest metin yok → PII riski yok). Aktör `req.user.userId` (garson artık aktör olabilir). Audit yazımı `cancelOrderTx` ile **aynı transaction**ta kalır (ADR-024 Amd1 K1). Otomatik iptal (`auto:true`) yolunda `reason` null.
**Not (kararın gerçek kapsamı):** ilk taslakta payload'a `item_count` ve `cancelled_total_cents` da eklenecekti; bu iki alanın **tek tüketicisi kasa kopyasıydı** (K11 "İPTAL EDİLEN TUTAR" satırı). K10/K11 düşünce ikisi de **düştü** — sevk edilen whitelist yalnızca `reason` genişlemesini içerir. İptal tutarı denetimi gerekirse v5.1 iptal-raporu ekranında `order_items` snapshot'larından türetilir.

**K13 — Realtime/KDS değişmez.** `emitTenant(tenantId,'orders.cancelled',{orderId})` yeterli (masa tahtası + KDS invalidate zaten bunu dinliyor). Yeni event/kanal yok.

### Değerlendirilen alternatifler (reddedilenler)

- **Sahiplik-ABAC (yalnız kendi açtığı adisyon)** — RED, K1 (masa-devri kararıyla çelişir · diğer aksiyonlarla tutarsız · mobil `user` kalıcı değil).
- **`PATCH /orders/:id`'yi garsona aç, gövdede `status==='paid' && role==='waiter'` → 403** — RED: rol kontrolü route guard'ından handler gövdesine kaçar; `rbac-parity.test.ts` bunu ifade edemez → yetki modeli testsiz kalır. Garsonun "para almadan masa kapatma" yüzeyine bir `if`'lik mesafede olması kabul edilemez.
- **Yalnız admin kalsın + garsona "iptal talebi" bildirimi** — RED: yeni bildirim/onay kuyruğu domain'i (kapsam patlaması), talebi karşılamıyor, yoğun saatte admin telefonuna bakmıyor.
- **Garsona aç ama PIN/müdür şifresi iste** — RED: ADR-027 K3'te PIN zaten reddedildi (UX yavaşlatır, cihaz eşleştirme v5.1). Sebep-seçimi + audit yeterli caydırıcı.
- **Sebep serbest metin** — RED: KVKK (serbest alana müşteri adı/telefon yazılır) + mobilde klavye yoğun saatte akış kesintisi.
- **Sebep hiç sorulmasın (yalnız audit)** — RED: garson iptali açılırken tek düşük-maliyetli kontrol bu; "kim" biliniyor ama "neden" bilinmiyorsa gün-sonu denetim işe yaramaz.
- **Yeni ayrı `order.cancel_reason` audit event'i** — RED: tek olayın iki kaydı; ADR-024 kanonik payload genişletmesi daha temiz.
- **İptal fişinin KASA kopyası (fiyatlı veya fiyatsız)** — **Ürün sahibi tarafından DÜŞÜRÜLDÜ (K10)**: istenen denetim değeri, iptal fişinin **doğru mutfak istasyonundan** çıkmasıyla (ADR-032 Amd1 K14) ve `order.cancelled` audit'iyle zaten karşılanıyor; kasa kuyruğuna yeni iş türü bindirmek + kağıt kirliliği bedeli gereksiz.

### Sonuçlar

- (+) "Müşteri gitti / yanlış masaya girdim" garsonun elinde çözülür → kasaya koşma ortadan kalkar (ADR-027 K1'in asıl gerekçesinin tamamlanması).
- (+) **İki bugün-var-olan hata kapanır**: kısmi ödenmiş adisyonun iptal edilip `payments` satırlarının öksüz kalması (K3) ve `merged` adisyonun iptale çevrilebilmesi (K4).
- (+) Matris ile route'lar **gerçekten** hizalanır: kasiyerin dine-in iptali artık matriste görünür (önce "yok" yazıp yapabiliyordu).
- (+) Zorunlu sebep (mobil) + `order.cancelled` audit = **dijital denetim izi**; Toast/Menulux "void reason" desenine yaklaşır. Fiziksel iz **mutfak iptal fişidir** (doğru istasyondan — ADR-032 Amd1 K14).
- (+) **İptal fişi boru hattı HİÇ DEĞİŞMEDİ** (K10/K11 düştü) → bu Amendment'ın regresyon yüzeyi print tarafında **sıfır**; `print_jobs` şekli, kasa kuyruğu ve print-agent exe'si etkilenmez.
- (−) **Yetki genişlemesi geri alınamaz nitelikte**: garson artık adisyon iptal edebilir; kötüye kullanım "engellenmiş" değil, "görünür kılınmış"tır (Riskler).
- (−) `PATCH /orders/:id` iptal dalı **deprecated ama canlı** → iki iptal yolu bir süre birlikte yaşar (web geçene kadar); okuyucuya ek bilişsel yük.
- (−) **Fiziksel kontrol yalnızca mutfakta belirir**: kasada duran işletmeci iptali kağıttan görmez; gün-sonu denetim **dijitaldir** ve iptal-raporu ekranı v5.1'e ertelendi (veri bugünden birikiyor). Bu, ürün sahibinin bilerek aldığı ödünleşimdir.
- (−) `ORDER_HAS_PAYMENTS` (K3) yeni bir "yapamıyorum" durumu üretir: kısmi ödeme alınmış masayı iptal etmek isteyen garson admin/kasiyere gitmek zorunda (önce ödeme void). Bilinçli: veri bütünlüğü > kolaylık.
- (−) ADR-034 B2 aynı ayın kararıydı ve geri alınıyor → karar-geçmişi okuyucusu için kafa karıştırıcı; bu Amendment ilişkiyi açıkça yazıyor.

### Riskler (ürün sahibi riski bilerek aldı — kayda geçiyor)

| # | Senaryo | Kalan kontrol |
|---|---|---|
| R1 | Garson müşteriden **nakit alır**, ödeme girmez, adisyonu iptal eder → para cebe | `order.cancelled` audit (kim + ne zaman + **sebep enum'u**) + gün-sonu iptal listesi (v5.1 rapor ekranı; veri bugünden birikiyor). **Teknik engel YOK** — nakit hiç sisteme girmediyse sistem bilemez. ADR-027'nin ödeme yetkisini açarken aldığı riskle **aynı sınıf**. *(Kasa kopyası fikri K10 ile düştü → fiziksel kasa izi YOK.)* |
| R2 | Ödeme alınmış adisyonu iptal etme | **Teknik olarak engellendi** (K3, tüm roller) |
| R3 | Mutfağa gitmiş ürünler iptal edilir, ürün çöpe/zayi | Engellenmez (K5) — **istasyona yönlenmiş mutfak iptal fişi** (ADR-032 Amd1 K14) mutfağı anında haberdar eder + audit. Onay ekranındaki "N ürün mutfağa gitti" uyarısı K8a ile kaldırıldı (web paritesi). Zayi maliyeti gün-sonu iptal raporunda görünür (v5.1). |
| R4 | Kaza eseri iptal (yanlış dokunuş) | Sebep seçimli onay ekranı (K8), yıkıcı stil, listenin en altı + ayırıcı |
| R5 | Sebep hep "Diğer" seçilir → denetim değeri düşer | Kabul edilen artık risk; gün-sonu rapor "Diğer" oranını görünür kılar (v5.1) |
| R6 | Baskı başarısız olur, iptal fişi hiç çıkmaz | İptal fişi **best-effort** (Amd6 A7 — iptali rollback etmez); asıl kanıt audit'tir, kağıt ikincil kontroldür. *(Baskı arızasının görünürlüğü olmadığı ADR-032 Amd1 R1'de kayıtlı.)* |

### Kapsam kilidi — v5.0'da NE YOK

- İptal edilmiş adisyonu **geri alma / reopen** (yalnız ödeme-void reopen'ı var, ADR-033) — v5.1.
- **İptal raporu ekranı** (gün-sonu "kim kaç iptal yaptı / sebep dağılımı") — v5.1 backlog; veri (audit) bugünden birikir.
- **İptal fişinin kasa kopyası** — K10 ile düştü; v5.1'de istenirse **yeni karar** gerekir.
- **Web'de sebep seçimi** — v5.0'da yalnız mobil sorar; web PATCH yolu sebepsiz devam eder (v5.1'de web kanonik uca taşınır + sebep alır).
- **Serbest metin sebep**, **iptal onay/yetkilendirme kuyruğu**, **PIN/müdür şifresi**, **iptal limiti (günde N)**, **zayi/stok düşümü** — hiçbiri v5.0'da yok.
- **`comp` (ikram) ve `assignCustomer` garsona KAPALI KALIR** (ADR-027 K2'nin bu iki maddesi yürürlükte).

### Definition of Done

- [x] `permissions.ts`: `orders.cancel` → `waiter` + `cashier` setlerine eklendi; ADR-034 B2 yorumu güncellendi (kaldırıldı→geri kondu, gerekçe + tarih). **ABAC notu YOK** (K6 düştü — sipariş türü kısıtı yok).
- [x] `packages/db/src/repositories/orders.ts` `cancelOrderTx`: terminal reddi merkezî `TERMINAL_ORDER_STATUSES` (`+merged`, K4) + **aktif ödeme kapısı** (`assertNoActivePayments` → `ORDER_HAS_PAYMENTS`, K3), `FOR UPDATE` kilidi içinde.
- [x] `apps/api/src/routes/orders.ts`: `POST /:id/cancel` → `authorize(['admin','cashier','waiter'])`, `order_type` dallanması (`dine_in`→`cancelOrderTx` / `takeaway|delivery`→`cancelTakeawayOrder`), body `{reason?}` zod enum (K7), audit payload `+reason` (K12); `409 ORDER_HAS_PAYMENTS` map'i + Türkçe mesaj. `PATCH /:id` iptal dalı **deprecated** yorumu.
- [x] `allowed-keys.ts`: `order.cancelled` whitelist `+reason` (`['order_id','auto','trigger_item_id','reason']`); `audit-coverage.test.ts` beklentisi güncellendi.
- [x] `rbac-parity.test.ts`: `POST /:id/cancel` → `roles: ['admin','cashier','waiter']`, `action: 'orders.cancel'`; `PATCH /:id` notu (K9); parite yeşil.
- [x] Mobil: `TableActionKind` `+cancelOrder` + liste sonu + yıkıcı stil; `actions.ts` "ASLA" listesi güncellendi (K8); `CancelOrderSheet` (sebep chip'leri + pasif buton + **sheet-içi hata kutusu** K8b) `TableActionsController`'a bağlandı; başarı → `onPaid()`.
- [x] i18n `tr`: `order.actions.cancelOrder` + `order.cancelOrder.*` (başlık/gövde/sebep etiketleri) + hata metinleri. **Hardcoded string yok.**
- [x] Test: (a) RBAC — waiter/cashier cancel 200, kitchen 403; (b) K3 — kısmi ödemeli adisyon 409 `ORDER_HAS_PAYMENTS`, void'lenmiş ödemede 200; (c) K4 — `merged` adisyon reddi; (d) audit satırı `reason` ile yazılır.
- [x] **security-reviewer** (authorization genişlemesi + parasal etki) · **db-migration-guard** (migration YOK — teyit) · **hci-reviewer** + **turkish-ux-reviewer** (yıkıcı aksiyon + sebep ekranı) · i18n gate.
- [x] **MIGRATION YOK** · `print_jobs.payload` şekli AYNI · **print-agent exe DEĞİŞMEZ** · `enqueue-cancel-job.ts` / `cancel-receipt.ts` **DOKUNULMADI** (K10/K11 düştü).
- [x] `any` yok; strict geçer; cerrahi (yalnız whitelist dosyalar); tam suite + CI yeşil (PR #406).
- [ ] **[USER] Deploy:** API + web prod'a (S100 kapanışında yapılmadı — prod `b335212`).
- [ ] **[USER] Mobil yeni APK (EAS)** — mobil değişiklikleri ancak yeni build ile garson cihazına iner.
- [ ] **[USER] Canlı smoke:** garson hesabıyla bir test adisyonu iptal edilir → sebep ekranı akışı + **iptal fişinin doğru mutfak istasyonundan** (fırın/ızgara) çıktığı kağıtta doğrulanır (ADR-032 Amd1 K14 smoke'u ile birlikte koşulabilir) + `audit_logs`'ta `order.cancelled {auto:false, reason}` satırı teyit edilir.

<!-- ADR-027 Amendment 2 ACCEPTED (2026-07-20) — SİPARİŞ İPTALİ GARSONA AÇILIR (mobil 3-nokta; "koruma rolde değil PARA DURUMUNDA"). DURUM: KOD SEVK EDİLDİ S100/PR-#406 main-3e706e9; PROD'A İNMEDİ(b335212)+MOBİL-YENİ-APK-BEKLİYOR. ÜRÜN-SAHİBİ-4-KARAR(2026-07-20): (1)garson-PAKET'i-de-iptal-eder→K6-DÜŞTÜ(sipariş-türü-kısıtı-YOK) (2)"kasadan-iptal-fişi-ÇIKMASIN-yalnız-ilgili-MUTFAK-yazıcısından-fırın-veya-ızgara"→K10+K11-DÜŞTÜ(davranış-ADR-032-Amd1-K14-ile-ZATEN-canlı;fiş-tarafında-İŞ-YOK) (3)kısmi-ödenmişi-ADMİN-DAHİL-kimse-iptal-edemez→K3-onay (4)5-sebep-yeterli-serbest-metin-YOK→K7-onay. GERİ-ALINAN: ADR-027-K2"iptal-garsona-ASLA" · ADR-008-§7c · ADR-034-B2(2026-07-12"orders.cancel-kasiyerden-KALDIRILDI") · mobil-actions.ts-"ASLA:cancelOrder". KOD-GERÇEĞİ(karar-öncesi): iki-iptal-yolu—POST-/orders/:id/cancel-admin-only+YALNIZ-takeaway · PATCH-/orders/:id{status:'cancelled'}-admin+cashier=DİNE-İN(cancelOrderTx)→KASİYER-ZATEN-İPTAL-EDEBİLİYORDU-ama-matris-"yok"(parite-action:null-tolere); PATCH-İKİLİ-AMAÇLI(status:'paid'=Mod-B-para-almadan-kapat)→garsona-AÇILAMAZ. cancelOrderTx-guard-yalnız-paid|cancelled|void→(a)KISMİ-ÖDENMİŞ-iptal-edilebiliyor-payments-ÖKSÜZ+total_cents=0 (b)'merged'-reddedilmiyor. İptal-fişi(ADR-032-Amd1-K14-sonrası)=resolveItemStations-ile-istasyona-gruplu-kind=kitchen/grill-FİYATSIZ-raster-KASA-KOPYASI-YOK. Mobil-auth.user-hydrate'te-NULL. KARARLAR: K1-SAHİPLİK-ABAC-REDDEDİLDİ(ADR-025-K4/ADR-008-Amd-own-only-filtreyi-ZATEN-KALDIRMIŞTI-masa-devri · garson-zaten-başkasının-masasında-ödeme-alıyor · mobil-user=null-soğuk-başlatma→istemci-hesaplayamaz;permissions.ts'teki-"only-own-orders"-yorumları-BAYAT). K2-orders.cancel-matrise-waiter+cashier(kasiyer-zaten-yapıyordu;ADR-034-B2-AÇIKÇA-GERİ-ALINIR);kitchen-HARİÇ. K3-PARA-KAPISI(asıl-daraltma):SUM(amount_cents)-WHERE-voided_at-IS-NULL>0→409-ORDER_HAS_PAYMENTS-TÜM-ROLLER(admin-dahil);öksüz-payments-açığını-kapatır;düzeltme-yolu-ADR-033-void→sonra-iptal. K4-'merged'-TERMINAL_ORDER_STATUSES-guard'a(merkezî-sabit). K5-mutfağa-gitmiş-kalem-iptali-SERBEST(fişin-varlık-sebebi);emniyet=GÖRÜNÜRLÜK:istasyona-yönlenmiş-mutfak-iptal-fişi(Amd1-K14)+audit(kasa-kopyası-K10-düştü·"N-ürün-mutfağa-gitti"-uyarısı-K8a-kaldırıldı). K6-DÜŞTÜ:sipariş-türü-kısıtı-YOK(dine_in+takeaway+delivery);route'ta-order_type-ABAC-YAZILMAZ(handler-dallanması=YÖNLENDİRME-yetkilendirme-DEĞİL);permissions.ts'te-ABAC-notu-YOK. K7-SEBEP-enum(customer_left/wrong_table/wrong_order/test_entry/other)-API-opsiyonel-MOBİL-ZORUNLU;serbest-metin-RED(KVKK-PII+klavye);Türkçe-etiket-HİÇBİR-FİŞE-basılmaz(K10-düştü)-yalnız-UI+rapor. K8-MOBİL-UI:TableActionKind+cancelOrder-listenin-EN-SONU+ayırıcı+yıkıcı-kırmızı;ÇİFT-ONAY-DEĞİL-tek-"sebep-ekranı"(chip≥44pt+pasif-buton);başarı→onPaid(). K8a-WEB-PARİTESİ:kalem-sayısı+mutfak-uyarısı-KALDIRILDI(ürün-sahibi:"webdeki-ile-AYNI-olsun");tekrar-istenirse-İKİ-TARAFA-birden. K8b-HATA-SHEET-İÇİNDE-toast-DEĞİL(canlı-bulgu:RN-modal-toast'ı-örter→"tuş-çalışmıyor"-sanıldı;modal-içi-akışın-hatası-modalın-İÇİNDE). K9-KANONİK-UÇ-POST-/orders/:id/cancel-dine-in'i-de-üstlenir(order_type-dallanma)-authorize[admin,cashier,waiter]+body{reason?};PATCH-GARSONA-AÇILMAZ(paid-dalı)+iptal-dalı-DEPRECATED;rol-kontrolünü-gövdeye-gömme-RED(parite-testi-ifade-edemez). K10-KASA-KOPYASI-TAMAMEN-DÜŞTÜ→enqueueCancelJob-DEĞİŞMEZ(ADR-032-Amd1-K14-zaten-istasyona-yönlendiriyor);v5.1'de-istenirse-YENİ-KARAR-gerekir. K11-DÜŞTÜ→cancel-receipt.ts-DEĞİŞMEZ(copy-dallanması/fiyat/İPTAL-EDİLEN-TUTAR-SATIRLARI-YAZILMAZ);TUZAK-KAYDI:cancelOrderTx-total_cents=0-yazar+enqueue-tx-SONRASI→tutar-order_items.total_cents-TOPLAMINDAN-okunur. K12-AUDIT-order.cancelled-payload-+reason;ALLOWED_KEYS=['order_id','auto','trigger_item_id','reason'];aynı-tx(ADR-024-Amd1-K1);auto:true'da-reason-null. ⚠ item_count+cancelled_total_cents-EKLENMEDİ:tek-tüketicileri-KASA-KOPYASIYDI(K11)→K10/K11-ile-birlikte-DÜŞTÜ;tutar-denetimi-gerekirse-v5.1-iptal-raporunda-order_items-snapshot'ından-türetilir. K13-realtime/KDS-değişmez(orders.cancelled). ALTERNATİF-RED:sahiplik-ABAC·PATCH'i-garsona-aç+gövdede-403·admin-only+iptal-talebi-kuyruğu·PIN/müdür-şifresi·serbest-metin·sebep-sorma·ayrı-cancel_reason-event·KASA-KOPYASI(fiyatlı-veya-fiyatsız→ürün-sahibi-DÜŞÜRDÜ:denetim-değeri-doğru-istasyondan-çıkan-fiş+audit-ile-karşılanıyor). RİSKLER(bilerek-alındı):R1-garson-nakit-alır-girmez-iptal-eder=TEKNİK-ENGEL-YOK;kalan-kontrol-SADECE-audit(kim/ne-zaman/sebep)+gün-sonu-iptal-listesi(v5.1-rapor;veri-bugünden-birikir);FİZİKSEL-KASA-İZİ-YOK(K10-düştü);ADR-027-ödeme-yetkisiyle-aynı-risk-sınıfı · R2-ödenmiş-iptal=ENGELLENDİ(K3) · R3-mutfak-zayi=mutfak-iptal-fişi-doğru-istasyondan+audit(ekran-uyarısı-K8a-ile-kalktı) · R4-yanlış-dokunuş=sebep-ekranı+yıkıcı-stil · R5-hep-"Diğer" · R6-baskı-başarısız=best-effort(Amd6-A7;asıl-kanıt-audit;baskı-arızası-görünürlüğü-ADR-032-Amd1-R1'de-kayıtlı). KAPSAM-KİLİDİ-v5.0-YOK: iptal-geri-alma/reopen · iptal-raporu-ekranı(v5.1) · KASA-KOPYASI(K10-düştü;v5.1-yeni-karar) · web'de-sebep · serbest-metin · onay-kuyruğu · PIN · günlük-limit · zayi/stok; comp+assignCustomer-GARSONA-KAPALI-KALIR. DoD-KAPANAN(S100-#406): permissions(ABAC-notu-YOK) · cancelOrderTx-guard(K3-assertNoActivePayments+K4-TERMINAL_ORDER_STATUSES) · route(K7-body+K9-dallanma+K12-audit) · allowed-keys(+reason) · rbac-parity · mobil(K8/K8a/K8b-CancelOrderSheet) · i18n-tr · testler · security-reviewer+hci+turkish-ux+i18n-gate · MIGRATION-YOK+exe-DEĞİŞMEZ+enqueue-cancel/cancel-receipt-DOKUNULMADI · CI-yeşil. DoD-AÇIK[USER]: API/web-deploy · MOBİL-YENİ-APK(EAS) · canlı-smoke(sebep-ekranı+iptal-fişi-DOĞRU-İSTASYONDAN-kağıtta+audit-satırı). -->

---

## ADR-027 Amendment 3 — Kasa Fişi + Ödeme Ekranı Porsiyonu Gösterir

- **Durum**: Accepted (2026-07-23, Session 104 — ürün sahibi canlı gözlemi; cutover öncesi)
- **Tarih**: 2026-07-23
- **İlişki**: **ADR-027 Amendment 1** (adisyon/kasa fişi Adisyo-tarzı yeniden tasarım — bu, o fişin **içerik genişlemesi**); **ADR-004 Amendment 5 K4** (mutfak fişi "adet + porsiyon" deseni — hizalanılan kaynak desen); **ADR-032 Amendment 3 K5** (kasa paket fişi `packing-receipt.ts` aynı deseni kullanır); **ADR-013 §11** (porsiyon/`product_variants` domain'i + `variant_name_snapshot`).
- **Kapsam (dosya)**: `apps/api/src/print/enqueue-bill-job.ts` · `apps/api/src/print/templates/bill-receipt.ts` · `apps/api/src/print/raster/canvas-render.ts` (`itemRow` opsiyonel ortak adet-kolonu) · `apps/api/src/print/templates/bill-receipt.test.ts` · `apps/web/src/features/payment/components/` (kalem listeleri)
- **Migration**: YOK.

**Neden Amendment (yeni ADR değil):** ADR-027 Amd1'in kendi gerekçesinin doğrudan devamı — adisyon fişinin **içerik/düzeni** ADR-027 Faz A "Yazdır" feature'ının parçasıdır, izlenebilirlik ADR-027'de kalır. ADR-004 §7 saf-render kontratı (pure `params → bytes`) **tür olarak değişmez**; transport/codepage kararları (Amd3 codepage 61 · Amd4 spooler · Amd9 raster) **dokunulmaz**. Yeni server/agent runtime kontratı getirmiyor → amendment.

### Bağlam

Ürün sahibi canlıda: *"masayı kapattığımda ürün ismi 1.5 olarak gözükmedi, 1 olarak gözüktü **ancak tutar 1.5 tutarıydı**."*

Tutarın doğru olması teşhisi tersine çevirir: **veri katmanı doğru** (prod order 59: `variant_name_snapshot = "Bir buçuk"`, `unit_price_cents = 525 = 350 + 175`). Sorun **seçimde değil, gösterimde** — porsiyonu yazan tüketiciler eksikti:

| katman | önce |
|---|---|
| `enqueue-bill-job.ts` | `variant_name_snapshot`'ı SELECT etmiyordu |
| `bill-receipt.ts` | render etmiyordu |
| `apps/web/.../payment/` | ödeme/kapatma ekranı göstermiyordu |
| `kitchen-receipt.ts` / `packing-receipt.ts` / `AdisyonPanel` | ✅ gösteriyordu |

**Operasyonel etki:** müşteriye verilen kasa fişinde `Kıymalı Pide … 525,00` yazıyor ama **"Bir buçuk" yazmıyor** → müşteri neden 525 ödediğini kâğıttan doğrulayamıyor; kasiyer de ödeme ekranında göremiyor.

**"Bazen oluyor" izlenimi büyük olasılıkla buradan:** porsiyon (paket akışı hariç — o ayrı bir bug'dı, S104'te #444 ile kapandı) her zaman doğru kaydediliyordu; kullanıcı bazen sipariş ekranına (gösteriyor), bazen kasa fişine/ödeme ekranına (göstermiyor) bakınca özellik aralıklı çalışıyor gibi görünüyordu.

### Kararlar

**K1 — Porsiyon ADET KOLONUNDA basılır ("2 Bir buçuk"), ürün adının yanında değil.**
Mutfak fişi (ADR-004 Amd5 K4) ve kasa paket fişi (ADR-032 Amd3) ile **birebir aynı desen** → üç fiş tek okuma alışkanlığı. İki aday **gerçek renderer'la** (`ReceiptCanvas`, 576px, aynı font/ölçü) kâğıt-eşdeğeri PNG olarak basılıp yan yana karşılaştırıldı; ürün sahibi B'yi seçti. Reddedilen: ürün adının yanında `"Kıymalı Pide (Bir buçuk)"` (adlar hizalı kalırdı ama üç fiş arasındaki deseni bölerdi).

**K2 — `itemRow` adet kolonu, bir fişin kalemleri arasında ORTAK genişlikte sabitlenir.**
`itemRow` bugün her satırın adet-kolonunu **kendi metnine göre** hesaplıyor (`max(qtyW + 14, 40)`) → porsiyonu olan ve olmayan satırlarda ürün adı farklı x'ten başlıyor (**tırtıklı sol kenar**; K1 kâğıt karşılaştırmasında görüldü). Çözüm: opsiyonel `qtyColPx` — çağıran kalemler üzerinden max genişliği bir kez hesaplayıp tüm satırlara geçirir. **Opt-in**: parametre verilmezse davranış aynen korunur → `kitchen-receipt` / `packing-receipt` / `cancel-receipt` **DEĞİŞMEZ**.

**K3 — `enqueue-bill-job` tek-fetch otoritesi (Amd1 D) korunur; YENİ JOIN YOK.**
`variant_name_snapshot` zaten `order_items` kolonu → mevcut kalem SELECT'ine tek alan eklenir. Yeni sorgu, yeni tablo, migration YOK.

**K4 — Ödeme ekranı (web) kalem listelerinde porsiyon gösterilir**, fişle aynı "adet + porsiyon" metniyle. Kasiyerin ekranda gördüğü ile müşteriye verdiği kâğıt ayrışmaz.

**K5 — Kapsam dışı (v5.1):** mutfak/paket fişlerinin adet-kolonu hizalaması (bugün de tırtıklı; operasyonel fiş, müşteriye gitmiyor — istenirse K2'nin `qtyColPx`'i oraya da geçirilir) · fişte porsiyon fiyat deltasının ayrı satır olarak dökümü (taban + delta) · mobil ödeme ekranı porsiyon gösterimi (mobil `AdisyonPanel` zaten gösteriyor).

### Sonuçlar

- (+) Müşteri kâğıttan **neden 525 ödediğini** doğrulayabilir; kasiyer ödeme ekranında görür.
- (+) Mutfak · paket · kasa fişi **tek desen** (`adet porsiyon`) → personel için tek okuma alışkanlığı.
- (+) K2 ile kasa fişinin sol kenarı düzelir (mevcut fişte de vardı, porsiyonsuz olduğu için görünmüyordu).
- (−) Uzun ürün adlarında ad kolonu daralır ve alt satıra sarkabilir ("Karışık Izgara Porsiyon"). **Bilinerek kabul edildi** — ürün sahibi kâğıt-eşdeğeri çıktıda gördü.
- (−) `itemRow`'a opsiyonel parametre eklenir (paylaşılan yardımcı); opt-in olduğu için diğer üç şablon için risk yok.

---

## Amendment 4 — Tek kısmi ödemede de "Kalan" basılır (2026-12-23)

**Durum:** Accepted · **Kaynak:** bağımsız denetim N-83 · **Değiştirdiği:** Amd1 "döküm yalnız `payments.length > 1`"

Amd1 dökümü tek ödemede bilinçle kaldırmıştı, çünkü hesabı kapatan tek ödemede gürültüydü. Tek ama **eksik** ödeme o gün düşünülmemişti: fiş alınmış parayı göstermeden tam tutarı yazıyordu. Döküm artık birden fazla ödemede **veya** tek ödeme varken kalan sıfırdan büyükse basılır. Hesabı kapatan tek ödemede fiş değişmez.

---
