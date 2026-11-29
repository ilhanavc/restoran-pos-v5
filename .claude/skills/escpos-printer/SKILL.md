---
name: escpos-printer
description: Use when integrating 80mm thermal printers (USB or Ethernet) for order tickets, kitchen prints, customer receipts. Covers ESC/POS protocol, Turkish character encoding (CP857), category-based routing, and error recovery.
---

# 80mm Termal Yazıcı (ESC/POS) — v5 as-built

> **Tek doğru kaynak:** ADR-004 (yazıcı sıfırdan) + ADR-032 amendment'ları (istasyon yönlendirme, yazıcı yönetimi) + ADR-045 (Fiş Ayarları) — `.claude/memory/decisions.md`; kod `packages/shared-domain/src/printer/` ve `apps/print-agent/`. Bu skill yalnız yönlendirme; çelişkide ADR + kod kazanır.

## Mimari (ne VAR, ne YOK)

| Konu | Gerçek |
|---|---|
| Kim basar | Restoran PC'sindeki **print-agent** (Windows hizmeti) cloud'daki iş kuyruğundan iş çeker ve basar. Web, mobil ve API yazıcıya doğrudan bağlanmaz |
| Transport | `apps/print-agent/src/printer/`: `tcp-transport.ts` (Ethernet, port 9100) · `usb-transport.ts` · `spooler-transport.ts` (Windows yazdırma kuyruğu) |
| ESC/POS komutları | Kendi kodumuz: `packages/shared-domain/src/printer/esc-pos.ts` — `node-thermal-printer` kullanılmaz |
| Türkçe karakter | `encode-cp857.ts` + `sanitize-cp857.ts`; ASCII'ye düşürmek yasak (DoD) |
| Fiş metni | `receipt-text.ts` (ADR-045 Fiş Ayarları) |
| Kuyruk / tekrar deneme | Cloud tarafında (iş satırları); ajanda yerel DB yok |

## Türkçe karakter (kritik)

ESC/POS varsayılanı CP437'dir; `ç ğ ı ö ş ü` bozulur. CP857'ye geçiş komutu yazıcı modeline göre **farklı indeks** ister: pilot yazıcısı JP80H-UE için `ESC t 29` (0x1D), kâğıt üstünde codepage taramasıyla bulundu (`esc-pos.ts` yorumu). Yeni modelde indeksi tahmin etme — kâğıtta tara ve doğrula.

## Kapsam dışı

- Sadakat QR'ı ve yazarkasa (ÖKC) — ADR-046 "hedef değil".

## Doğrulama

`docs/engineering/definition-of-done.md` → "Print Agent dokunursa" (build, unit test, CP857, transport, MSI). Kâğıt çıktısını etkileyen değişiklikte gerçek yazıcıda smoke şart.
