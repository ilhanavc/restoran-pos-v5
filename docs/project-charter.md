# Proje Anayasası — Restoran POS v5

> Bu dosya projenin **neden** var olduğunu, **ne** olduğunu ve **ne olmadığını** anlatır. Her önemli kararda buraya geri dönülür. Değişiklik ancak açıkça gerekçelendirilmiş bir ADR ile mümkündür.

## Neden var?

İlhan'ın kendi restoranı (25 masalı pide/lokanta + paket servisli) hâlâ v3 POS'unu kullanıyor. v3 çalışıyor, olgun, tüm modüller yerinde — ama:
- Mimari karışık (claude.ai + cursor + codex + claude code multi-araç geliştirmesi)
- Online değil, sadece tek PC'de lokal çalışıyor
- Garson için mobil uygulama yok (garson koşarak kasaya gelip sözlü sipariş veriyor)
- Yazıcı sistemi sorunlu (3 yazıcıda Türkçe karakter bozuk, fiş düzeni bozuk, sürüm güncellemesinde yazıcı akışı bozuluyor)

v5 bunları çözecek: **v3 kapsamını koruyacak + v4'ün geliştirme disiplinini uygulayacak + cloud backend + iOS/Android mobil + düzgün yazıcı katmanı**.

v4 neden değiştirildi: v4 kapsamı 5-20 şubeli SaaS olarak büyüdü, solo dev için 9-12 ay çıktı. Hiç kod yazılmadan iptal edildi. **v4'ten iskelet disiplini** (sub-agent'lar, skill'ler, ADR akışı, Definition of Done) v5'e taşındı; **v4'ün geniş ürün kapsamı** terk edildi, yerine **v3'ün kapsamı** geldi.

## Ne yapıyoruz? (vizyon — tek paragraf)

v3'ün her şeyini yeniden ama **temiz** yazmak: kasiyer web tarayıcıdan, garson mobil uygulamadan, mutfak büyük ekran tarayıcıdan erişir; yazıcılar cloud'dan print job çeken Print Agent üzerinden Türkçe karakterlerle bozulmadan basar; veritabanı Hetzner Almanya'da, tüm işletmenin bir kopyası cloud'da. Sistem offline kısıtlı çalışır ama asıl yaşam alanı cloud. 5-6 ay içinde kendi restoranımda paralel pilot'a girmeli, 7-8 ay sonunda v3 yerine tamamen geçilmeli.

## Hedef pazar / kullanıcı

- **Birincil**: Kendi restoranım (pide/lokanta tarzı, 25 masa, paket servis, 2-4 garson, kasiyer, mutfak)
- **İkincil (ADR-046, 2026-11-15)**: Ürünü kendi kaydolup 15 gün deneyerek abone olan **küçük/orta restoranlar** (satılan ürün; şubesi olan müşteride her şube ayrı hesap). Birincil restoran **ilk ve referans müşteridir**. *(Önceki hâli: "Tanıdık çevresinden 2-3 küçük/orta işletme".)*
- **Hedef değil**: çok şubeli işletme yönetimi (şubeler arası rapor, merkezi menü), franchise yapılar, bar/nightlife, kurumsal müşteriler

## Özellik kapsamı — net MVP/v5.1 ayrımı

Karar kriteri: **günlük operasyonel kritiklik + kullanım sıklığı + mimari bağımlılık**.

### v5.0 — MVP (pilot için zorunlu, 5.5 ayda teslim)

**Auth ve kullanıcı:**
- Login (email + şifre + JWT access/refresh)
- Roller: admin, kasiyer, garson, mutfak (role matrix `docs/domain/personas.md`)
- Demo hızlı giriş (dev/staging için, prod'da kapatılabilir)
- Kullanıcı yönetimi (admin ekler, rol verir, şifre sıfırlar)

**Operasyonel:**
- Masa yönetimi (25+ masa, salon bölgeleri — İç Salon, Dış Salon vs. eklenebilir)
- Menü editörü (kategori + ürün + özellik grupları/varyasyonlar, fiyat, stok durumu bağlantısı)
- Sipariş yönetimi (dine-in + paket servis)
  - Masa açma/kapama, masa taşıma, masa birleştirme
  - Sipariş kalemleri (adet, not, varyasyon seçimi)
  - Sipariş mutfağa gönder (print + KDS event)
- Mutfak ekranı (realtime Socket.IO, yeni sipariş sesli uyarı, kalem bazlı "hazır" işaretleme)
- Ödeme
  - Parçalı ödeme (nakit + kart karışık, birden fazla müşteri ayrı; kalem bazlı allocation)
  - İkram (kalem bazlı `is_comped` + `comp_reason`)
  - İptal (ödeme öncesi = sipariş cancel; sonrası = refund, admin onay + neden zorunlu, audit log)
  - **Not:** İskonto (sipariş bazlı, kasiyer limit altı / admin üstü) **v5.1'e ertelendi** — Modül 10 röportaj kararı, sinyal #30, commit `a6d746e` charter değişikliğiyle belgelendi. v3'te DB alanı mevcut ama route/UI yoktu, fiilen kullanılmıyordu. Erteleme kapsam kararı olduğu için ayrı ADR gerektirmez; iskonto **tasarım ADR'si** (limit eşikleri, admin override akışı, audit log entegrasyonu) v5.1 implementasyonu başlarken yazılır. **→ 2026-12-25 (ADR-064): hesap indirimi tasarlandı; yönetici ve kasiyer sınırsız, admin onayı yok.**
- Paket servis + Caller ID (telefon geldi → popup → müşteri eşle/kaydet → sipariş aç)

**Yazıcı:**
- Print Agent (restoran PC'sinde Windows servisi, cloud'dan print job çeker)
- ESC/POS protokolü, CP857 Türkçe karakter desteği
- 3 yazıcı routing: adisyon (kasa), mutfak, bar (kategori bazlı yönlendirme)
- Yazıcı durumu monitoring (bağlı, offline, kağıt yok)

**Raporlar (temel) — Modül 11 röportaj kapsamı (sinyal #32-36):**
- **Günlük kapanış** (gün sonu kapanış — POS tarafı; yazarkasa Z raporu POS kapsamı dışı, fiziksel yazarkasadan alınır — sinyal #32)
- **X raporu** (dönem içi ara bakış, serbest tarih+saat aralığı)
- **Ürün satış raporu** (tarih aralığı, `GROUP BY product_name` snapshot — sinyal #6)
- **Kategori bazında satış raporu** (kategori toplam + alt ürünler — MVP'ye terfi)
- **Günlük ciro + saatlik ciro grafiği** (hourly bar chart — MVP'ye terfi)
- **Ödeme kırılımı** (nakit/kart; mixed yok — sinyal #29)
- **Masa/paket dağılımı** (dine-in / takeaway)
- **Anomali raporu** (iptal + refund + ikram tek ekran — denetim için)
- **Kullanıcı bazında performans raporu** (user_id → sipariş sayısı + ciro — MVP'ye terfi; pilotta tek kullanıcı pratik etki düşük ama altyapı Phase 2 mobil garson için hazır)
- **CSV export** (tüm rapor ekranlarında `?format=csv` generic middleware — MVP'ye terfi, sinyal #36)

**Altyapı — backend'de var, UI v5.1'de:**
- Denetim günlüğü (audit log) — tüm kritik aksiyonlar DB'ye yazılır (kim, ne, ne zaman, eski/yeni değer), sorgulanabilir UI v5.1
- Otomatik DB yedekleme (günlük cron, cloud storage — Hetzner Storage Box veya S3-compatible), restore şimdilik manuel (SQL dump)

**UI katmanları:**
- Web UI: kasiyer ekranı, mutfak ekranı, admin paneli (kullanıcı, menü, ayarlar, raporlar)
- Mobil (iOS + Android): sadece garson rolü — sipariş girişi, masa takibi, adisyon görüntüleme
  - **Amendment (2026-06-29, ADR-027 — kısmi reversal):** Mobil = garson + **kısmi operasyonel terminal**. Dolu masa kartı/Order başlığındaki 3-nokta menüsüyle **ödeme (Öde/Hızlı Öde) + on-demand adisyon baskı + masa-yönetimi (Masayı Değiştir/Birleştir/Adisyon Aktar — Faz B, muhtemelen v5.1)** garson dahil herkese AÇIK. **İptal/comp KAPALI kalır.** Gerekçe: v3 paritesi + ürün sahibi operasyonel kararı. Detay: ADR-027.
  - **Amendment 2 (2026-08-21, ADR-039 — ADR-027'nin "müşteri-ata KAPALI" kuralının kısmi reversal'ı):** Mobilde **paket sipariş OLUŞTURMA** açıldı (giriş: Mutfak sekmesindeki "Paket Sipariş" FAB'ı; `kitchen` rolü görmez). Paket sipariş müşterisiz oluşturulamadığı için (DB CHECK, ADR-017) garsona müşteri yüzeyi de açıldı: **garson artık kasiyerle AYNI müşteri erişimine sahiptir** — arama, sayfalı liste, detay, yeni müşteri, telefon/adres CRUD ve sipariş geçmişi (12 uç). `import`/`export`/`bulk delete`/`blacklist` **admin-only KALIR** (kasiyere de kapalı). Bu bir **KVKK kararıdır**; ürün sahibine iki kez soruldu, iki kez tam erişim teyit edildi ve risk bilinçle kabul edildi (ADR-039 S1). Envanter: `docs/compliance/kvkk-data-inventory.md`. Mobilde paket sipariş **YÖNETİLMEZ** (aşama/düzenleme/iptal/tahsilat web'de kalır — ADR-039 K6).
- İşletme bilgileri ayarları (ad, adres, vergi bilgisi, fiş başlığı, logo)

### v5.1 — İlk büyütme (pilot stabilize olduktan sonra, ~2-3 ay ek iş)

- **Detaylı raporlar (ileri)**: 7 gün / 30 gün ciro trendi, vardiya raporu, bahşiş raporu, iskonto raporu (iskonto v5.1'e geldiğinde), ay-ay karşılaştırma. Temel raporlar (kategori, saatlik, kullanıcı, CSV) MVP'ye terfi edildi — sinyal #32-36.
- **Rezervasyon modülü**: takvim, masa ataması, müşteri eşleştirme, otomatik hatırlatma SMS (opsiyonel)
- **Müşteri CRM**: detaylı müşteri kartı, Excel import/export, sipariş geçmişi görüntüleme
- **İskonto**: sipariş bazlı iskonto (kasiyer limit altı %X, üstü admin onayı) — MVP'den ertelendi (Modül 10 sinyal #30, commit `a6d746e`). v5.1 implementasyonu başında tasarım ADR'si yazılır. **→ 2026-12-25 (ADR-064): hesap indirimi tasarlandı; yönetici ve kasiyer sınırsız, admin onayı yok.**
- **Audit log UI**: filtre, arama, detay sayfası (backend data MVP'de hazır)
- **Yedek/restore UI**: yedek listesi, tek tıkla restore, yedek indirme
- **Sürüm notları UI**: changelog'un kullanıcıya gösterilmesi
- **Mobil cihaz eşleştirme UI**: garson telefonları kayıt, device fingerprint, eşleştirme yönetimi
- **Raporlar Excel/PDF export**

### v5.2+ (ileri ufuk — ADR olmadan başlanmaz)

- ~~**Çoklu şube yönetimi** (asıl büyük iş: tenant-per-branch model, cross-branch raporlar)~~ → **hedef dışı** (ADR-046 K5 + AS2: her şube ayrı hesap, şubeler arası rapor/menü yok)
- ~~**Çoklu tenant** (başka işletmelere satılabilir hale getirme)~~ → **aktif hedef** (ADR-046, 2026-11-15). Temeli canlıda: ADR-041/042/043/044. Kalemleri ADR-046 K3, sırası PUSULA
- **Offline mod** (browser-side IndexedDB cache, offline queue, sync)
- **Stok takibi** (pilotta ihtiyaç doğarsa) — v5.1'den v5.2+'ya terfi (sinyal #38). Gerekçe: pilot restoranda stok takibi pratikte kullanılmıyor (manuel sayim), v3 kodu ölü. İhtiyaç doğarsa ADR ile açılır.

### Kalıcı olmayacaklar (project non-goals)

- **Restoranın satışları için e-Fatura / e-Arşiv** — yasal + ciddi mühendislik işi; her restoran kendi yazarkasası ve muhasebecisiyle halleder (ADR-046 K5, AS1 2026-11-15). ⚠️ Ürün sahibinin **müşterisine abonelik faturası** kesmesi bu madde DEĞİL: kod dışı, mali müşavir işi (ADR-046 K6)
- **Yazarkasa / ÖKC entegrasyonu** — yasal zorunluluk; restoranın kendi yazarkasasıyla karşılanır (ADR-046 K5)
- ~~**Yemeksepeti / Getir / Trendyol Yemek**~~ → **hedefe alındı, sırası EN SONDA** (ADR-046 K5; PUSULA Katman 4 / Faz 6, kendi ADR'si + partner başvurusu ön koşul)
- **Rakiplerin özellik listesini kopyalamak / özellik yarışı** — "Adisyo'da var" tek başına gerekçe değildir (ADR-046 K5)
- **Multi-region** — tek bölge (Hetzner Almanya) bilinçli; Türkiye pazarı (ADR-046 K5)
- **QR menü** — farklı ürün kategorisi, ayrı proje
- **Sadakat programı / puan** — nice-to-have, core değil
- **Combo menü / reçete yönetimi** — restaurant type'ımız için gerekmiyor

## Kapsam kilidi kuralı

> **2026-11-15 itibarıyla kapı ADR-046 K4'tür.** Scope referansı = v3 kapsamı + ADR-046 K3 listesi + PUSULA sırası; "v5.0 MVP listesi" tarihsel referanstır. *(Önceki 3 soru: v3'te var mıydı? · v5.0 MVP listesinde mi? · yoksa neden şimdi?)*

Yeni özellik teklifi geldiğinde sorulacak 4 soru, sırayla:
1. v3 kapsamında mı?
2. ADR-046 K3 listesinde mi?
3. "Hedef değil" listesinde mi? → evetse **RED** (yalnız ADR-046'ya amendment ile açılır)
4. PUSULA'da sırası geldi mi? ("Sırası gelmedi" ≠ "kapsam dışı")

v3'te de K3'te de yoksa: ADR-046'ya gerekçeli amendment ya da backlog — ürün sahibine sorulur. K3 kalemi de kodlanmadan önce kendi tasarım ADR'sini ister.

Sessiz kapsam büyümesi = Definition of Done ihlali.

**Kapsam değişikliği nasıl belgelenir:** Mimari değişiklik gerektiren kapsam kararları yeni ADR ile açılır. **Erteleme / terfi** gibi saf kapsam kararları (ör: iskonto MVP → v5.1, stok v5.1 → v5.2+) ayrı ADR gerektirmez; charter'ın kendi değişiklik commit mesajında ilgili sinyal referansıyla belgelenir (ör: `a6d746e` sinyal #30 iskonto ertelemesi). Uygulama mimarisi zamanı geldiğinde ayrı tasarım ADR'si yazılır.

## Başarı kriterleri

**Teknik:**
- v5 2 hafta paralel çalıştıktan sonra kendi restoranımda v3 tamamen kaldırıldı, geri dönmeye ihtiyaç duymadım
- Yazıcı fişleri her baskıda Türkçe karakterler dahil doğru basıldı (v3'teki en büyük ağrı çözüldü)
- Sürüm güncellemesi yazıcı akışını bozmadı (Print Agent ayrı versiyonlanıyor, web/mobil ayrı)

**Performans:**
- Web UI p95 etkileşim < 200ms (yoğun saat dahil)
- Mobil sipariş girişi → mutfağa iletim < 2 saniye
- Günlük 8 saat yoğun kullanımda çökme/donma yok

**Kullanılabilirlik:**
- En az 2 garson aynı anda kesintisiz sipariş girebiliyor
- Yoğun saatte (öğle rush, akşam servisi) sipariş girişi < 45 saniye (3-4 kalem)
- Kasiyer parçalı ödeme < 1 dakika

## Stack ve mimari (özet)

Detay `CLAUDE.md`'de. Özet:
- Backend: Node.js + Express + TypeScript + PostgreSQL (Hetzner Almanya)
- Web: React + Vite + TypeScript + Tailwind
- Mobil: React Native + Expo (Dev Client)
- Print Agent: Node.js Windows servisi (v3'teki StoreBridge'in yerini alır, düzgün yazıcı katmanı)
- Monorepo: pnpm + Turborepo

**Kritik mimari tercih**: "Multi-tenant ready, single-tenant starting." DB'de her tabloda `tenant_id` kolonu var ama başlangıçta tek tenant (ID: 1). v5.2'de çoklu tenant açılır, kod değişmez — sadece policy ve UI çoklu tenant destekler. *(Güncel durum 2026-11-15: çoklu tenant **temeli** v5.1'de canlıya indi — ikinci işletmenin fiilen açılması ADR-044 Dalga D'yi ve ADR-046 K3 kalemlerini bekliyor; tenant çözümü ADR-042, force-RLS izolasyon ADR-041, demo tenant ADR-043, ajan tenant çözümü ADR-044; ürün yönü ADR-046 ile "satılan ürün".)*

## Faz roadmap

### Phase 0: Bootstrap & Foundation (2 hafta)
Monorepo, ilk 3 ADR (monorepo yapısı, auth, DB şema ilkeleri), CI, Hetzner hazırlık, hello endpoint, v3 reference notları.

### Phase 1: Core Domain + Auth + DB Schema (4 hafta)
- `packages/shared-domain` — Order, Table, Menu, Payment, Money, User entity ve policy'leri (TDD, %85 coverage)
- `packages/shared-types` — zod şemaları
- Auth sistem (JWT access + refresh, role matrix)
- DB şema (tüm tablolar, migration'lar, audit log tablosu, soft delete kolonları); cron-driven PITR backup Phase 4'te
- Repository pattern

### Phase 2: API + Temel Web UI (5 hafta)
- REST endpoint'ler (auth, users, menu, tables, categories, products/variants)
- Socket.IO realtime altyapısı
- Web UI — login, ana sayfa, masa yönetimi, menü editörü, kullanıcı yönetimi, salon bölgeleri, işletme ayarları
- E2E test (Playwright) smoke suite

### Phase 3: Sipariş + Mutfak + Ödeme + Yazıcı + Raporlar (5 hafta)
- Sipariş akışı (oluştur, mutfağa gönder, ödeme, kapat)
- Mutfak ekranı (realtime)
- Ödeme (parçalı, ikram, iptal/refund — iskonto v5.1'e ertelendi, sinyal #30)
- Print Agent (Windows servisi) + ESC/POS + 3 yazıcı routing + CP857 Türkçe
- Temel raporlar (günlük kapanış, X, ürün satış, kategori, saatlik ciro, ödeme kırılımı, masa/paket, anomali, kullanıcı performans, CSV export) — MVP kapsam listesiyle tam uyumlu

**Durum (2026-06-27, Session 70):**
- ✅ Sipariş akışı + Mutfak ekranı (Sprint 12, KDS UI) tamamlandı (Session 56)
- ✅ Sprint 13 ödeme (parçalı + ikram + iptal/void) + Mod B 3 e2e (Session 58, 62)
- ✅ Sprint 14 raporlar backend (5 endpoint + CSV) + Sprint 15 range feature + ADR-015 Amendment 1-3 (Session 58-61)
- ✅ Print Agent backend (cloud render + state machine + JWT auth + KDS enqueue) — PR-1 → PR-4b (Session 63-65)
- ✅ Print Agent transport — PR-5a TCP 9100 + config loader 4-yol öncelik (Session 66)
- ✅ Print Agent MSI installer — PR-6 (Session 67 yazıldı + Session 68 9 CI fix ile production-ready); lokal MSI build+install+uninstall E2E ✅ + CI artifact 18.3MB. Tool stack: `@yao-pkg/pkg` (vercel/pkg fork; ADR-004 §5 forward-ref) + WiX v4 dotnet tool + nssm.exe vendor in repo
- ✅ Print Agent PR-5b USB transport — node-usb + `type:'usb'\|'tcp'` discriminated union (PR #191, Session 69); real-printer smoke DoD §D ✅ (Session 70): gerçek STM32 POS-80 yazıcıda (vid=0x0483 pid=0x5743) CP857 Türkçe + otomatik kesim doğrulandı. Kurulum notu: libusb erişimi için Zadig ile WinUSB driver gerekti (generic printer driver = `LIBUSB_ERROR_NOT_SUPPORTED`). Codepage donanım-doğrulaması: `ESC t 13 = CP857` doğru (üretim `esc-pos.ts` ile aynı); 18=CP852, 16=WPC1252 elendi.
- ⏸ Multi-printer routing (kitchen vs bar vs receipt) — v5.1 backlog (MVP yalnız kitchen-receipt)

**Phase 3 MVP closure: 9/9 sub-PR ✅ TAMAMEN KAPANDI** (tüm Print Agent zinciri PR-1 → PR-6 production-deployable; USB transport gerçek donanımda smoke-doğrulandı).

### Phase 4: Mobile + Caller ID + Audit + Yedek (4 hafta)
- Garson mobil uygulaması (sipariş girişi, masa takibi, adisyon görüntüleme) — ⛔ **başlamadı** (`apps/mobile` boş iskelet, sıfırdan)
- ~~Caller ID bridge~~ — ✅ **ZATEN YAPILDI** (ADR-016, PR #99/#100 Sprint 8'de öne çekildi): `apps/caller-bridge/` .NET 8 Worker Service (PowerShell forward yerine cid.dll P/Invoke seçildi, ADR-016 Alt B) + `caller-id`/`customers` route + IncomingCallPopup + retention cron
- Audit log backend (DB'ye yazılır, UI v5.1'de) — 🟡 kısmi (`audit_logs` şema ADR-003 §12 + `writeAudit` var; kapsam netleştirilecek)
- Otomatik DB yedek (Hetzner Storage Box veya S3-compatible cron) — ⛔ başlamadı (ADR yok)

> **Not (Session 70):** Phase 4'ün gerçek kalan işi **Mobile (sıfırdan) + Audit tamamlama + Backup**. Caller ID Sprint 8'de tamamlandı; charter'ın orijinal "4 hafta" tahmini Caller ID dahil idi.

### Phase 5: Pilot + Migration + Stabilizasyon (3 hafta)
- v3 veri migration scripti (SQLite → PostgreSQL dump + transform)
- Kendi restoranımda 2 hafta paralel çalıştırma (v3 ana, v5 yedek)
- Hata toplama, stabilizasyon
- Sonra: v3 yedekte, v5 ana
- Personel eğitimi (özellikle garson mobil app)

**Toplam: 23 hafta (5.5 ay)** — agresif ama gerçekçi.

## v5.1 phase roadmap (pilot sonrası, ~2-3 ay)

> ⚠️ **Aşağıdaki liste pilot ÖNCESİNDE yazılmış bir tahmindir ve artık v5.1'in gövdesi değildir.**
> GO-LIVE'dan (2026-07-24) sonra ürün sahibi **B planını** seçti (S124): ikinci işletme / çoklu şube.
> v5.1'in **gerçek, sıralı yol planı:** [`docs/roadmap-v51-coklu-sube.md`](roadmap-v51-coklu-sube.md)
> — DD raporunun kalan maddeleri + çoklu-şube ön-koşulları, bağımlılık sırasına göre.
> Aşağıdaki özellik listesi o programın yanında **fırsatçı backlog** olarak durur.

Ayrı planlamak yerine pilot sonrası MVP değerlendirmesi + prioritization yapılır. Muhtemel sıralama:
1. Detaylı raporlar (ileri — 7/30 gün trend, vardiya, bahşiş; temel raporlar MVP'de)
2. Audit log UI (güvenlik + hata ayıklama için)
3. Müşteri CRM + detaylı kart
4. Yedek/restore UI
5. Rezervasyon
6. İskonto (MVP'den ertelenen, ADR-XXX gerekçeli)
7. Sürüm notları UI, mobil cihaz eşleştirme UI

_Not: Stok takibi v5.1'den v5.2+'ya terfi edildi (sinyal #38)._

## Risk listesi ve azaltımlar

| Risk | Olasılık | Etki | Azaltım |
|---|---|---|---|
| Yazıcı sorunu tekrar eder | Orta | Yüksek | `escpos-printer` skill'i detaylı hazır, Print Agent ayrı test edilir, her güncellemede 3 yazıcı smoke test |
| Cloud kesintisinde restoran durur | Düşük | Yüksek | v5.1 backlog'da offline mod; MVP'de temel site-to-site VPN veya manuel rollback planı |
| Kapsam şişmesi (yine) | Yüksek | Yüksek | Kapsam kilidi: ADR-046 K4'ün dört sorusu kapıda bekler; satılan ürün kalemleri **kapalı** K3 listesiyle sınırlı, ekleme amendment ister. ⚠️ Satılan ürün yönüyle kapsam **gerçekten büyüdü** (ADR-046 Sonuçlar) — fren PUSULA sırası + "K6 kapanmadan ücretli müşteri yok" |
| Solo dev tükenme | Orta | Yüksek | Haftalık DoD, phase bazlı ilerleme, v5.1'e ertelenen modüller baskıyı azaltıyor |
| Migration (v3 → v5) başarısız | Orta | Yüksek | Phase 5 başında migration scripti yazılır, test DB'de prova, 2 hafta paralel |
| Mobil uygulama store onayı gecikir (Apple özellikle) | Orta | Orta | TestFlight / Firebase Distribution ile development boyunca test; Phase 4 sonunda app store başvurusu |
| v3'te çalışan bir özelliği v5'te "unutmak" | Orta | Orta | `docs/v3-reference/` klasörü Phase 0'da doldurulur, her feature checkpointed |

## Bu doküman nasıl güncellenir?

- **Küçük düzeltme** (yazım, netleştirme): direkt commit, `docs(charter): ...`
- **Kapsam değişikliği** (v5.1'den MVP'ye terfi veya tersi): yeni ADR + charter güncellemesi, PR'da gerekçe
- **Non-goal'dan goal'a geçiş**: zorlu; `architect` + `security-reviewer` review zorunlu, İlhan açık onay
