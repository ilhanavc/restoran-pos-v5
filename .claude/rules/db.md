---
paths:
  - "packages/db/**"
---

# Veritabanı ve migration (packages/db)

Bu kural yalnız `packages/db/**` altındaki dosyalarla çalışırken yüklenir. Ayrıntı: `docs/engineering/definition-of-done.md` "DB şema dokunursa" bölümü.

- **Önce ADR + `db-migration-guard`:** şema değişikliği ADR'siz yazılmaz; `db-migration-guard` onayı olmadan merge yok.
- **Etiket (ADR-047 K5):** 073+ migration dosyasının ilk 20 satırında **tam bir** `-- rollback-compat: additive|breaking` satırı. Etiketi `db-migration-guard` belirler; CI (`check:rollback-compat`) etiketsizi reddeder.
- **`breaking` ise (ADR-049):** genişlet/daralt'a neden bölünmediği PR'da yazılı; `packages/db/migrations-down/` down dosyası (klasör ilk `breaking` migration'da açılır) + `docs/ops/deploy.md` §11 şema-geri satırı + CI gidiş-dönüş testi — ya da başlıkta gerekçeli `-- down: yok`. `additive` için down yazılmaz.
- **Kiracı izolasyonu (ADR-041):** her işlemsel tabloda `tenant_id`; FORCE RLS; politika **komut bazında** yazılır (genel bir politika tüm komutları açar).
- **squawk:** migration PR'larında squawk çıktısını oku (`Migration Check` → `squawk` job özeti) — uyarı modunda olduğu için job yeşilken de bulgu olabilir; `DO $$` bloklarının içini görmez.
- **`node-pg-migrate down` ASLA** çalıştırılmaz (canlıda ve yerelde).
- Migration numarası belgelerden değil **koddan** sayılır (`ls packages/db/migrations`); paralel PR'larda numara çakışmasına dikkat.
- Yerel testler `pos_test`'te koşar, `pos_dev`'de değil (testler tenant siler).
