---
paths:
  - "apps/web/**"
  - "apps/mobile/**"
---

# UI dosyalarına dokunurken (web + mobil)

Bu kural yalnız `apps/web/**` veya `apps/mobile/**` altındaki dosyalarla çalışırken yüklenir.

- Eşik/boyut kararı (dokunma hedefi, piksel, font) vermeden ÖNCE `docs/hci/exceptions.md`'yi oku: web fare-öncelikli (44 px), mobil dokunma-öncelikli. Dokunma hedefini büyütme önerisi ürün sahibince reddedildi — önce mevcut görünümü göster.
- Kullanıcıya görünen her metin Türkçe ve i18n anahtarıyla (`t('...')`); hardcoded string yok. Web: `apps/web/src/i18n/locales/tr.json`, mobil: `apps/mobile/src/i18n/locales/tr.json`. API hata kodu ekranda `error.<KOD>` anahtarıyla gösterilir.
- Sıfırdan tasarım yapma: v3 ekranları ve mevcut canlı bileşenler referanstır; salt-okunur görünüm canlı bileşeni yeniden kullanır.
- UI değişikliğinde `docs/hci/pos-checklist.md` kontrol listesini oku (artık her oturumda yüklenmiyor — ADR-059 Amd1).
- Merge öncesi `hci-reviewer` + `turkish-ux-reviewer` onayı zorunlu (CLAUDE.md "Nasıl çalışırız").
