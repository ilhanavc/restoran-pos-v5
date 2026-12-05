---
paths:
  - "apps/api/**"
---

# Cloud API (apps/api)

Bu kural yalnız `apps/api/**` altındaki dosyalarla çalışırken yüklenir. Ayrıntı: `docs/engineering/code-style.md`, `docs/engineering/definition-of-done.md` "Güvenlik / auth dokunursa".

- **Hata zarfı (ADR-006):** domain hataları `Error` alt sınıfı; HTTP katmanında tek error middleware status'a çevirir. İstemciye ham hata mesajı gitmez — hata kodu, ekranda `error.<KOD>` i18n anahtarıyla gösterilir.
- **zod sınırda:** istek gövdesi, parametreler ve yanıtlar zod şemasıyla (`packages/shared-types`); zod bilinmeyen alanı **sessizce kırpar** — yeni alan şemaya eklenmeden kaybolur.
- **Denetim kaydı yalnız `apps/api/src/audit/writeAudit.ts` üzerinden** (CI "Audit log INSERT guard" doğrudan INSERT'i reddeder). Yeni denetim olayı `shared-types` enum'una eklenir → api **ve** web suite'leri etkilenir.
- **Log:** `pino`, anahtar-değer; müşteri telefonu, adresi, ad-soyadı log'a yazılmaz.
- **Auth, ödeme, PII veya dış entegrasyona dokunuyorsa** `security-reviewer` zorunlu; sırlar env'den, rate limit + input validation.
- Para alanları integer kuruş (DB'de `*_cents` sonekli INT), float yok.
