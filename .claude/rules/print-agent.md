---
paths:
  - "apps/print-agent/**"
  - "packages/shared-domain/src/printer/**"
---

# Yazıcı ajanı (apps/print-agent, ADR-004)

Bu kural yalnız yazıcı ajanı ve yazıcı domain dosyalarıyla çalışırken yüklenir. Ayrıntı: `docs/engineering/definition-of-done.md` "Print Agent" ve "MSI installer" bölümleri.

- **Türkçe karakter yalnız `packages/shared-domain/src/printer/encode-cp857.ts` üzerinden** (CP857); ASCII'ye düşürme yasak.
- Dokunulan aktarım yolu (TCP 9100 · USB · spooler) ayrıca doğrulanır; mümkünse kâğıtta.
- Ajan restoran PC'sinde kurulu bir Windows hizmetidir: kodu birleştirmek canlıyı **değiştirmez**; kurulu exe güncellenene kadar eski davranış sürer. Canlı yazıcıda yıkıcı işlemden önce sert uyarı + geri alma planı.
- Paketleme `@yao-pkg/pkg` (`node22-win-x64`); MSI WiX v4, `installer/` içinden çalıştırılır.
