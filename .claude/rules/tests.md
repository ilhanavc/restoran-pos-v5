---
paths:
  - "**/*.test.ts"
  - "**/*.test.tsx"
  - "**/*.spec.ts"
  - "**/e2e/**"
---

# Testler

Bu kural yalnız test dosyalarıyla çalışırken yüklenir. Ayrıntı: `docs/engineering/test-strategy.md`.

- AAA (Arrange-Act-Assert), `describe`/`it` hiyerarşisi, her test bağımsız; veri fixture builder ile.
- Test, hatayı **gerçekten tetikleyen** vakayı seçmeli; önce kırmızıyı gör.
- Negatif kontrolde çağrıyı **sil**; `void` ile bırakmak sorguyu yine çalıştırır (sahte yeşil).
- Çıktıyı grep'le daraltırken `Test Files` satırını da oku — bir **dosya** düşmüş olabilir (yerel PostgreSQL uyurken test dosyası atlanır).
- RLS testlerinde uygulama `app_tenant` rolüyle koşar (çift havuz); rol değişimi `current_user` ile doğrulanır.
- Playwright'ta `goto()` uygulama durumunu sıfırlar; SPA içi gezinme kullan.
