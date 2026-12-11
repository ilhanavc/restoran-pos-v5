# Hukuki metinler (ADR-057)

Platformun **abonelere** gösterdiği iki metin burada durur: abonelik sözleşmesi (`terms/`) ve
aydınlatma metni (`privacy_notice/`). Restoranın kendi müşterilerine verdiği aydınlatma metni
burada değil (`docs/compliance/aydinlatma-metni-taslak.md`, ayrı konu).

## Dosya düzeni

`docs/legal/<tür>/<sürüm>.md` — tür `terms` ya da `privacy_notice`; sürüm yayın tarihi
(`YYYY-MM-DD`, aynı gün ikinci sürüm `YYYY-MM-DD.2`). UTF-8, satır sonu LF
(`.gitattributes` bunu Windows'ta da zorlar). Onay kanıtı dosyanın **ham baytlarının**
SHA-256 özetidir; tek bir boşluk farkı başka bir metin demektir.

## Yayın kuralı

1. **Yayınlanmış bir dosya asla değişmez.** Değişiklik = yeni dosya + yeni sürüm.
   CI testi (`packages/shared-types/src/legal.test.ts`) her dosyanın özetini anlık görüntüyle
   karşılaştırır; dosya değişirse kırmızı olur. Yeni dosya eklemek o listeye satır ister.
2. **Akış: dosya → manifest → kütük.**
   - Hukukçunun onayladığı metin yeni dosya olarak eklenir (`<!-- TASLAK -->` işareti olmadan).
   - `packages/shared-types/src/legal.ts` içindeki `LEGAL_DOCUMENTS` yeni sürüme ve özete çevrilir
     (API ve web "güncel sürüm" bilgisini yalnız buradan alır).
   - Yayından sonra sunucuda `legal-publish.ts publish` (yalnız `migrator` rolü) sürümü DB kütüğüne
     yazar. Reçete: `docs/ops/deploy.md` §15.
3. **Taslak yayınlanamaz; onay açıkça yazılır.** `<!-- TASLAK -->` işareti taşıyan metni betik
   reddeder. Yayın için **tam bir** onay bayrağı zorunludur: hukukçu onay tarihi
   (`--approved-by-lawyer YYYY-MM-DD`) **ya da** hukukçu incelemesi olmadan ürün sahibinin onay
   tarihi (`--owner-approved-without-lawyer YYYY-MM-DD`, ADR-057 Amd 2026-12-08 — davetli pilot
   için geçici metin; hukukçu incelemesinden sonra yeni sürüm + yeniden onay). İkisi birden ya da
   hiçbiri verilirse betik reddeder. Sahte hukukçu tarihi asla yazılmaz.
4. **İkinci sürüm kapısı.** Bir türde yayınlanmış sürüm varken yenisi yalnız yeniden onay akışını
   tasarlayan ADR ile (`--reconsent-adr ADR-NNN`) yayınlanabilir (ADR-057 K5.2).

Bugünkü iki dosya yalnız yer tutucudur (`TASLAK`); gerçek metinler önce ürün sahibi onaylı geçici
sürüm olarak (ADR-057 Amd 2026-12-08), hukukçu incelemesinden sonra yeni sürüm olarak gelecek.

## Yayın kaydı

Hukukçu onay tarihinin veritabanında kolonu yoktur; kanıtı bu tablodur. Her gerçek `publish`
sonrası betiğin yazdırdığı satır **aynen** buraya eklenir (aynı PR'da ya da hemen ardından).
İmzalı onay yazısı (e-posta/PDF) çevrim dışı saklanır; bu tablo yalnız kaydıdır. Satır silinmez,
düzeltilmez.

"Hukukçu onayı" kolonu ya hukukçunun onay tarihini (`YYYY-MM-DD`) ya da hukukçu onayı yoksa
**`YOK — ürün sahibi onayı YYYY-MM-DD (ADR-057 Amd 2026-12-08)`** yazar; betik kolonu kendisi
üretir, elle değiştirilmez.

| Tür | Sürüm | SHA-256 | Hukukçu onayı | Kütüğe yazıldı (UTC) | Yayınlayan |
|---|---|---|---|---|---|
