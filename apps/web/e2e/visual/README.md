# Görsel regresyon testleri (D12)

Kritik web ekranlarının ekran görüntüsünü kayıtlı **temel görüntüyle** (baseline) karşılaştırır. Bir düğme kayarsa, bir alan kaybolursa ya da yazı bozulursa test kırmızı olur.

- Testler: `critical-screens.spec.ts` (6 ekran — seçim gerekçesi dosyanın başında)
- Config: `apps/web/playwright.visual.config.ts` (smoke config'inden ayrı)
- CI: `.github/workflows/visual-regression.yml` — `apps/web/**` değişen PR'da koşar, **zorunlu kontrol değildir**
- Temel görüntüler: `__screenshots__/linux/*.png`

## Kararlılık için ne yapıldı

- Sabit viewport 1366×768, DPR 1, `tr-TR`, `Europe/Istanbul`, açık tema.
- `globalSetup` smoke seed'ini kurar, tek paket sipariş açar (sahte test müşterisi), tüm sipariş zamanlarını sabit bir ana göre "3 dk önce"ye çeker; testler tarayıcı saatini o ana sabitler (`page.clock.setFixedTime`). Masa/paket/mutfak kartlarındaki süre sayaçları böylece her koşuda aynı.
- Kenar çubuğundaki canlı saat/tarih maskelenir (gerçek tarihten türer).
- Animasyonlar ve imleç kapalı; `maxDiffPixelRatio: 0.01`; `retries: 0` (kararsızlık gizlenmesin).

## Temel görüntüyü güncelleme

Ekranı bilerek değiştirdiysen temel görüntüyü de güncellemen gerekir. **Yalnız Linux CI'da üret** — Windows/macOS'ta yazı tipi render'ı farklıdır; oralarda üretilen görüntüler `__screenshots__/win32/` (ya da `darwin/`) altına düşer ve commit edilmez.

1. GitHub → Actions → **Visual Regression** → *Run workflow* → dalını seç, `update_snapshots` işaretle.
2. Bitince `visual-baselines` artifact'ını indir, içindekileri `apps/web/e2e/visual/__screenshots__/linux/` altına koy.
3. Görüntüleri gözle kontrol et, aynı PR'a commit et.

Not: `workflow_dispatch` yalnız workflow dosyası `main`'deyken çalışır. Yeni bir ekran eklediğinde (temel görüntüsü yokken) PR koşusu kırmızı olur ama eksik görüntüyü Linux'ta yazar ve `visual-baseline-candidates` artifact'ı olarak yükler — oradan da alınabilir.

Kırmızı bir koşuda farkı görmek için `visual-test-results` artifact'ını indir: her ekran için `-expected`, `-actual`, `-diff` PNG'leri vardır.

## Yerelde çalıştırma

Smoke ile aynı ön koşullar (`../README.md`: `pos_e2e` DB, API 4001, `vite preview` 4173), sonra:

```
pnpm --filter @restoran-pos/web exec playwright test --config playwright.visual.config.ts
```

Yerel koşu Linux temel görüntüleriyle karşılaştırmaz (platform klasörü farklı); yalnız akışın çalıştığını görmek içindir.
