# Architectural Decision Records (ADR)

> **ADR-059 (2026-12-05):** ADR'lerin metni artık `docs/adr/ADR-NNN-<kisa-ad>.md` dosyalarında — her numara tek dosya,
> değişiklik notları (amendment) özgün sırasıyla aynı dosyada. Bu dosya **dizindir**: yeni ADR `docs/adr/`'ye yazılır ve
> aşağıdaki tabloya bir satır eklenir. Taşıma kanıtı: `docs/adr/_manifest.json` + `node .claude/tools/adr-split.cjs verify`.

> Bu dosya projenin mimari karar geçmişini tutar. Her karar immutable'dır — yanlış olduğu anlaşılırsa üzerine yazılmaz, yeni bir ADR ile "superseded" olarak işaretlenir.

## Format

Her ADR:
- **Numara**: Sıralı, 3 hane (ADR-001)
- **Başlık**: Kararın özeti
- **Durum**: `Proposed` | `Accepted` | `Superseded by ADR-XXX` | `Deprecated`
- **Tarih**: YYYY-MM-DD
- **Bağlam**: Neden bir karar gerekiyor
- **Karar**: Ne karar verildi
- **Alternatifler**: Değerlendirilen ve reddedilen seçenekler
- **Sonuçlar**: Pozitif ve negatif sonuçlar

Yeni ADR eklemek için: `/new-adr` slash command'ını kullan. `architect` sub-agent otomatik olarak bağlamı toplar ve dosyayı günceller.

---

## Şablon — her yeni ADR için kopyala

```markdown
## ADR-XXX: <kararın başlığı>

- **Durum**: Proposed
- **Tarih**: YYYY-MM-DD

### Bağlam
<neden bir karar gerekiyor>

### Karar
<ne karar verildi>

### Alternatifler
- **A**: <alternatif 1>
  - Artıları: ...
  - Eksileri: ...
  - Neden reddedildi: ...
- **B**: <alternatif 2>
  - ...

### Sonuçlar
- (+) <pozitif sonuç>
- (+) <pozitif sonuç>
- (−) <negatif sonuç / ödünleşim>

### Referanslar
- ADR-XXX (ilgili karar, varsa)
- Issue: #N (varsa)
- PR: #N (varsa)
```

---

## Aktif kararlar

<!-- ADR'lar buraya eklenir, kronolojik sırada -->


| Numara | Başlık | Durum (ilk bölümde yazan) | Tarih | Dosya | Bölüm |
|---|---|---|---|---|---|
| ADR-001 | Monorepo Yapısı, Paket İsimlendirme ve CI/Deploy Pipeline Standartları | Accepted | 2026-04-25 | [ADR-001-monorepo-yapisi-paket-isimlendirme-ve-ci-deploy-pi.md](../../docs/adr/ADR-001-monorepo-yapisi-paket-isimlendirme-ve-ci-deploy-pi.md) | 1 |
| ADR-002 | Auth Stratejisi — JWT, Token Taşıma, Refresh Rotation ve Role Matrix | Accepted | 2026-04-25 | [ADR-002-auth-stratejisi-jwt-token-tasima-refresh-rotation.md](../../docs/adr/ADR-002-auth-stratejisi-jwt-token-tasima-refresh-rotation.md) | 1 |
| ADR-003 | DB Şema İlkeleri | Accepted (2026-04-25 — 16 bölüm tamamlandı, §1-§16 review geçti) | 2026-04-23 | [ADR-003-db-sema-ilkeleri.md](../../docs/adr/ADR-003-db-sema-ilkeleri.md) | 1 |
| ADR-004 | Print Agent Mimarisi | Accepted | 2026-04-25 (Draft) → 2026-04-25 Accepted (Session 25, Phase 2 başı) | [ADR-004-print-agent-mimarisi.md](../../docs/adr/ADR-004-print-agent-mimarisi.md) | 14 |
| ADR-005 | Claude Code otomasyon katmanı (MCP + skill + agent + hook) | Accepted | 2026-04-25 | [ADR-005-claude-code-otomasyon-katmani-mcp-skill-agent-hook.md](../../docs/adr/ADR-005-claude-code-otomasyon-katmani-mcp-skill-agent-hook.md) | 1 |
| ADR-006 | API Error Taxonomy + Error Envelope Contract | Accepted | 2026-04-26 | [ADR-006-api-error-taxonomy-error-envelope-contract.md](../../docs/adr/ADR-006-api-error-taxonomy-error-envelope-contract.md) | 1 |
| ADR-008 | GET /orders ABAC Ertelemesi + Sprint 3 Prerequisite | Accepted | 2026-04-26 | [ADR-008-get-orders-abac-ertelemesi-sprint-3-prerequisite.md](../../docs/adr/ADR-008-get-orders-abac-ertelemesi-sprint-3-prerequisite.md) | 1 |
| ADR-009 | Salon Bölgeleri (Areas) Domain | — | — | [ADR-009-salon-bolgeleri-areas-domain.md](../../docs/adr/ADR-009-salon-bolgeleri-areas-domain.md) | 1 |
| ADR-010 | Socket.IO Realtime Strategy | — | — | [ADR-010-socket-io-realtime-strategy.md](../../docs/adr/ADR-010-socket-io-realtime-strategy.md) | 2 |
| ADR-011 | Web UI Tasarım Kuralları | Accepted | 2026-04-29 | [ADR-011-web-ui-tasarim-kurallari.md](../../docs/adr/ADR-011-web-ui-tasarim-kurallari.md) | 1 |
| ADR-012 | Attribute Groups Domain (v3 paritesi) | Accepted | 2026-04-30 (İlhan onayı 2026-04-30, 3 açık soru çözüldü — bkz. "Açık sorular" bölümü) | [ADR-012-attribute-groups-domain-v3-paritesi.md](../../docs/adr/ADR-012-attribute-groups-domain-v3-paritesi.md) | 2 |
| ADR-013 | Sipariş Alma UI Mimarisi (Phase 2 Order Screen) | — | — | [ADR-013-siparis-alma-ui-mimarisi-phase-2-order-screen.md](../../docs/adr/ADR-013-siparis-alma-ui-mimarisi-phase-2-order-screen.md) | 8 |
| ADR-014 | Ödeme Akışı (Quick Pay + Split + Idempotency) | Accepted | 2026-06-27 | [ADR-014-odeme-akisi-quick-pay-split-idempotency.md](../../docs/adr/ADR-014-odeme-akisi-quick-pay-split-idempotency.md) | 4 |
| ADR-015 | Anasayfa Rapor Endpoint'leri (Dashboard Reporting API) | Accepted | 2026-05-03 | [ADR-015-anasayfa-rapor-endpoint-leri-dashboard-reporting-a.md](../../docs/adr/ADR-015-anasayfa-rapor-endpoint-leri-dashboard-reporting-a.md) | 1 |
| ADR-016 | Caller ID + Müşteri Yönetimi (Inbound Call Pipeline + Customer Domain) | Accepted (2026-05-03 yazıldı; Session 70 2026-06-27'de Proposed→Accepted status-drift düzeltmesi — PR-8a..8e #99/#100 shipped) | 2026-05-03 | [ADR-016-caller-id-musteri-yonetimi-inbound-call-pipeline-c.md](../../docs/adr/ADR-016-caller-id-musteri-yonetimi-inbound-call-pipeline-c.md) | 1 |
| ADR-017 | Paket (Takeaway) Sipariş Akışı | Accepted | 2026-05-04 | [ADR-017-paket-takeaway-siparis-akisi.md](../../docs/adr/ADR-017-paket-takeaway-siparis-akisi.md) | 1 |
| ADR-018 | Sipariş Ekranı Birleştirme (OrderPage Unification, dine_in + takeaway) | Accepted | 2026-05-04 | [ADR-018-siparis-ekrani-birlestirme-orderpage-unification-d.md](../../docs/adr/ADR-018-siparis-ekrani-birlestirme-orderpage-unification-d.md) | 1 |
| ADR-019 | E2E Smoke Suite Stratejisi (Sprint 9) | Accepted (2026-05-08) | 2026-05-08 | [ADR-019-e2e-smoke-suite-stratejisi-sprint-9.md](../../docs/adr/ADR-019-e2e-smoke-suite-stratejisi-sprint-9.md) | 1 |
| ADR-020 | KDS UI + Kitchen Routing (Phase 3 Sprint 12) | Accepted (2026-05-08) | 2026-05-08 | [ADR-020-kds-ui-kitchen-routing-phase-3-sprint-12.md](../../docs/adr/ADR-020-kds-ui-kitchen-routing-phase-3-sprint-12.md) | 1 |
| ADR-021 | Rapor CSV Export (Sprint 14) | Accepted (2026-05-11, kullanıcı onayı Session 58 PR #129) | 2026-05-11 | [ADR-021-rapor-csv-export-sprint-14.md](../../docs/adr/ADR-021-rapor-csv-export-sprint-14.md) | 1 |
| ADR-022 | Print Agent v5.1+ Backlog Roadmap | — | — | [ADR-022-print-agent-v5-1-backlog-roadmap.md](../../docs/adr/ADR-022-print-agent-v5-1-backlog-roadmap.md) | 1 |
| ADR-023 | Otomatik DB Yedek (Automated PostgreSQL Backup) | Accepted | 2026-06-27 (Session 70) | [ADR-023-otomatik-db-yedek-automated-postgresql-backup.md](../../docs/adr/ADR-023-otomatik-db-yedek-automated-postgresql-backup.md) | 1 |
| ADR-024 | Audit Coverage Gap Closure (comp / void / dine-in close) | Accepted | 2026-06-27 (Session 70) | [ADR-024-audit-coverage-gap-closure-comp-void-dine-in-close.md](../../docs/adr/ADR-024-audit-coverage-gap-closure-comp-void-dine-in-close.md) | 2 |
| ADR-025 | Mobil Garson Uygulaması Kickoff (Android-first, cloud client) | Accepted (2026-06-28) | 2026-06-28 | [ADR-025-mobil-garson-uygulamasi-kickoff-android-first-clou.md](../../docs/adr/ADR-025-mobil-garson-uygulamasi-kickoff-android-first-clou.md) | 1 |
| ADR-026 | Mobil Garson UI Tasarım Kuralları | Accepted (2026-06-28) | 2026-06-28 | [ADR-026-mobil-garson-ui-tasarim-kurallari.md](../../docs/adr/ADR-026-mobil-garson-ui-tasarim-kurallari.md) | 7 |
| ADR-027 | Mobil Operasyonel Terminal Genişlemesi (3-Nokta Aksiyon Menüsü) | Accepted (2026-06-29 — ürün sahibi 3 açık kararı onayladı: K3 = hafif onay dialog'u (b); Yazdır = MVP/Faz A; Split = v5.1 (Quick Pay + tam Öde MVP)) | 2026-06-29 | [ADR-027-mobil-operasyonel-terminal-genislemesi-3-nokta-aks.md](../../docs/adr/ADR-027-mobil-operasyonel-terminal-genislemesi-3-nokta-aks.md) | 3 |
| ADR-028 | Masayı Değiştir (Aktif Siparişi Boş Masaya Taşıma) | Accepted (2026-07-01 — ADR-027 Faz B'nin en basit aksiyonu; v3 paritesi net, invariant korunur, migration gerekmez) | 2026-07-01 | [ADR-028-masayi-degistir-aktif-siparisi-bos-masaya-tasima.md](../../docs/adr/ADR-028-masayi-degistir-aktif-siparisi-bos-masaya-tasima.md) | 1 |
| ADR-029 | Adisyon Birleştir (Dolu Masanın Adisyonunu Başka Dolu Masaya Aktar/Merge) | Accepted (2026-07-03 — ADR-027 Faz B rezervi; ADR-028 "Masayı Değiştir" ikizi ama hedef DOLU + kalemler re-parent; tüm kullanıcı-onaylı kararlar (K2/K3) kilitli + v3 referans gate'i bu oturumda çözüldü — migration mekaniği PR-1'de db-migration-guard'la doğrulanacak) | 2026-07-03 (Session 79) | [ADR-029-adisyon-birlestir-dolu-masanin-adisyonunu-baska-do.md](../../docs/adr/ADR-029-adisyon-birlestir-dolu-masanin-adisyonunu-baska-do.md) | 1 |
| ADR-031 | Phase 5: Pilot Go-Live + Adisyo→v5 Geçişi + v3 Müşteri Verisi Taşıma | Accepted (2026-07-04 — Session 81 kapsam röportajı; tüm kararlar kullanıcı-onaylı, kod YAZILMADI; her KOD işi sprint listesinde PR olarak planlandı, implementasyon taze oturumlara bırakıldı) | 2026-07-04 (Session 81) | [ADR-031-phase-5-pilot-go-live-adisyo-v5-gecisi-v3-musteri.md](../../docs/adr/ADR-031-phase-5-pilot-go-live-adisyo-v5-gecisi-v3-musteri.md) | 5 |
| ADR-032 | İkincil Yazıcı Yönlendirmesi (Mutfak / Kasa Fişi İş-Türü Filtresi) | Accepted (2026-07-05, Session 83 — işletme sahibi/kullanıcı onayı; Design B seçildi; architect taslağı + main-context claim-query doğrulaması) | 2026-07-05 (Session 83) | [ADR-032-ikincil-yazici-yonlendirmesi-mutfak-kasa-fisi-is-t.md](../../docs/adr/ADR-032-ikincil-yazici-yonlendirmesi-mutfak-kasa-fisi-is-t.md) | 6 |
| ADR-033 | Ödeme Düzeltme: Aynı-Gün Ödeme Void + Masa/Adisyon Reopen | Accepted (2026-07-09, Session 90 — ürün sahibi İlhan onayı: **RBAC admin+cashier** onaylandı (K6 Doğrulanmamış kapandı) + "şimdi implemente et" kararı; implementasyon fazlı: Faz 1 backend finansal çekirdek, Faz 2 frontend UI) | 2026-07-09 (Session 90) | [ADR-033-odeme-duzeltme-ayni-gun-odeme-void-masa-adisyon-re.md](../../docs/adr/ADR-033-odeme-duzeltme-ayni-gun-odeme-void-masa-adisyon-re.md) | 1 |
| ADR-034 | RBAC Permissions Matrisi Kaderi — Tek-Kaynak Yanılsamasını Kapatma (Derin Denetim HIGH: API-AZ-01 / SD-T-B-02 / R7-AZ-01) | Accepted (2026-07-12 — İlhan: B2 + Drift-1a/2a/3a KORU; AskUserQuestion S93) | 2026-07-12 (Session 93 — derin denetim Blok 13 sentez; İlhan ürün + mimari onayı bekliyor) | [ADR-034-rbac-permissions-matrisi-kaderi-tek-kaynak-yanilsa.md](../../docs/adr/ADR-034-rbac-permissions-matrisi-kaderi-tek-kaynak-yanilsa.md) | 1 |
| ADR-035 | Ürün-Bazlı Adisyon Taşıma (Tek Kalemi Başka Masanın Adisyonuna Aktarma) | **Accepted** (2026-07-26, Session 105) — 14 çatalın **tamamı ürün sahibi tarafından cevaplandı** (aşağıdaki "Ürün sahibi kararları" bloğu bağlayıcıdır; metindeki `[SORULACAK]` bölümleri gerekçe/alternatif kaydı olarak tarihsel kalır). İmplementasyon sevk edilir: **önce backend+web, hemen ardından mobil.** | 2026-07-26 | [ADR-035-urun-bazli-adisyon-tasima-tek-kalemi-baska-masanin.md](../../docs/adr/ADR-035-urun-bazli-adisyon-tasima-tek-kalemi-baska-masanin.md) | 1 |
| ADR-037 | Denetim Günlüğü Ekranı (Audit Log UI): Okuma API'si + Admin Ekranı | **Accepted** (2026-08-09) — açık 3 çatalın **tamamı ürün sahibi tarafından cevaplandı** (bkz. "Ürün sahibi kararları"). Metnin tamamı **bağlayıcıdır**; implementer tahmin yapmadan uygulayabilir. | 2026-08-09 | [ADR-037-denetim-gunlugu-ekrani-audit-log-ui-okuma-api-si-a.md](../../docs/adr/ADR-037-denetim-gunlugu-ekrani-audit-log-ui-okuma-api-si-a.md) | 1 |
| ADR-038 | Müşteri Sipariş Geçmişi (okuma modeli + müşteri detayında ve paket sipariş akışında görünürlük) | **Accepted** (2026-08-21, İlhan onayı — S1/S2/S3 çatallarının üçü de architect önerisiyle onaylandı). Tüm kararlar **bağlayıcıdır**; implementer tahmin yapmadan uygulayabilir. | 2026-08-21 | [ADR-038-musteri-siparis-gecmisi-okuma-modeli-musteri-detay.md](../../docs/adr/ADR-038-musteri-siparis-gecmisi-okuma-modeli-musteri-detay.md) | 1 |
| ADR-039 | Mobil (Garson) Uygulamasında Paket Sipariş Oluşturma — Faz 1: Oluşturma | **Accepted** (2026-08-21, İlhan onayı). **S1 — garsonun müşteri verisine erişimi — bir KVKK kararıdır; ürün sahibine iki kez sorulmuş ve iki kez teyit edilmiştir** (aşağıda birebir alıntı). S2/S3/S4 architect önerisiyle onaylandı. Tüm kararlar bağlayıcıdır. | 2026-08-21 | [ADR-039-mobil-garson-uygulamasinda-paket-siparis-olusturma.md](../../docs/adr/ADR-039-mobil-garson-uygulamasinda-paket-siparis-olusturma.md) | 1 |
| ADR-040 | Observability (Sentry EU) + yedek başarı alarmı + off-site restore drill | Accepted (S122 — OPS-4 uygulandı #595; OPS-5/6 aynı ADR altında sırada) | 2026-09-07 | [ADR-040-observability-sentry-eu-yedek-basari-alarmi-off-si.md](../../docs/adr/ADR-040-observability-sentry-eu-yedek-basari-alarmi-off-si.md) | 1 |
| ADR-041 | Tenant İzolasyon Stratejisi — Defense-in-Depth (Uygulama-katmanı scoping + Postgres RLS güvenlik ağı); RLS v5.2→v5.1 öne çekilir | Accepted (S125, 2026-09-15 — ürün sahibi Seçenek C'yi onayladı; implementer F1 başladı) | 2026-09-14 | [ADR-041-tenant-izolasyon-stratejisi-defense-in-depth-uygul.md](../../docs/adr/ADR-041-tenant-izolasyon-stratejisi-defense-in-depth-uygul.md) | 1 |
| ADR-042 | Çoklu-Tenant Kimlik ve Tenant Çözümü (v5.1 Faz 1 / MIM-7 gövdesi) — giriş ekranında **işletme kodu** (`tenants.slug`), **kendini-tanımlayan refresh token**, geriye-uyumlu **varsayılan tenant** | **Accepted** (2026-10-13, S142 — ürün sahibi onayı alındı; üç açık soru aşağıda karara bağlandı). | 2026-10-13 (Session 142) | [ADR-042-coklu-tenant-kimlik-ve-tenant-cozumu-v5-1-faz-1-mi.md](../../docs/adr/ADR-042-coklu-tenant-kimlik-ve-tenant-cozumu-v5-1-faz-1-mi.md) | 1 |
| ADR-043 | İzole Demo / Test Tenant (v5.1 Faz 2) — prod DB'de **sıradan bir tenant** (`slug = demo`), yalnız-ekleyen idempotent tohumlama, canlı tenant'a yazmayı **koda gömülü bariyerle** reddeden script | **Accepted** (2026-10-16 — ürün sahibi K1 (kabul edilen risk), K6 (sıralama) ve tohum kapsamını onayladı). | 2026-10-16 | [ADR-043-izole-demo-test-tenant-v5-1-faz-2-prod-db-de-sirad.md](../../docs/adr/ADR-043-izole-demo-test-tenant-v5-1-faz-2-prod-db-de-sirad.md) | 1 |
| ADR-044 | v5.1 Faz 3 — Ajan tenant çözümü (MIM-7b) + kayıt anahtarı rotasyonu (ADR-004 Amd14 K3) + ajan sürüm görünürlüğü (OPS-2 ilk adımı) | **Accepted** (2026-11-06) — K10'daki yedi soru ürün sahibi tarafından karara bağlandı; **altısı ADR önerisi gibi, biri FARKLI** (K10-5). | 2026-11-06 | [ADR-044-v5-1-faz-3-ajan-tenant-cozumu-mim-7b-kayit-anahtar.md](../../docs/adr/ADR-044-v5-1-faz-3-ajan-tenant-cozumu-mim-7b-kayit-anahtar.md) | 2 |
| ADR-045 | İşletmeye Özel Baskı Yapılandırması — müşteriye giden fişin üst/alt bilgi METNİ (+ paket fişi otomatik baskı anahtarı, kabul bekliyor) yapılandırılabilir olur; YERLEŞİM kodda kalır, şablon tasarımcısı YOK | ✅ **Accepted** (2026-11-17; taslak 2026-11-14, revize 2026-11-17) — K12'nin 10 sorusu cevaplandı (2026-11-14 + 2026-11-16), K12-2 kayıt çelişkisi ürün sahibince uzlaştırıldı (2026-11-17, K4) ve ürün sahibi **"Kabul özeti"nin yedi maddesini önerilen varsayılanlarla açıkça kabul etti** (2026-11-17): **K5 paket fişi otomatik baskı anahtarı EKLENİR** · **mutfak Layout B (kurye fişi) müşteri metni ALMAZ**. Kod yazılabilir; prod'a alma K11'deki sıraya bağlı (Dalga D + bir sorunsuz servis günü sonrası). | 2026-11-14 · **Revizyon**: 2026-11-17 | [ADR-045-isletmeye-ozel-baski-yapilandirmasi-musteriye-gide.md](../../docs/adr/ADR-045-isletmeye-ozel-baski-yapilandirmasi-musteriye-gide.md) | 1 |
| ADR-046 | Ürün sınırı değişikliği — "kendi restoranım + 2-3 işletme"den "satılan ürün"e (anayasa amendment'ı) | ✅ **Accepted** (2026-11-15) — K9'un beş sorusu cevaplandı · K3 ek kalemleri (S6/S7/S9) onaylandı · `security-reviewer` iki BLOCKER'ı (B1 S6 sınırı, B2 KVKK çerçevesi) işlendikten sonra **imzaladı** · ürün sahibi **açık onay** verdi. Charter'ın kuralı (*"Non-goal'dan goal'a geçiş: `architect` + `security-reviewer` review zorunlu, İlhan açık onay"*) üç şartıyla karşılandı. | 2026-11-15 | [ADR-046-urun-siniri-degisikligi-kendi-restoranim-2-3-islet.md](../../docs/adr/ADR-046-urun-siniri-degisikligi-kendi-restoranim-2-3-islet.md) | 1 |
| ADR-047 | Bulut tarafı sürümlü yayın + tek komutla geri alma (OPS-3) — değişmez sürüm dizinleri, `current` bağlantısı, insan-tetikli betik; CD YOK | Accepted (2026-11-24 — ürün sahibi S1-S4'ü önerilen şıklarla cevapladı) · ✅ **Uygulandı: PR-0..5, cutover 2026-11-24 15:02–15:16 TR** (kayıt aşağıda "PR-5 cutover kaydı") | 2026-11-22 (Proposed) · 2026-11-24 (Accepted) | [ADR-047-bulut-tarafi-surumlu-yayin-tek-komutla-geri-alma-o.md](../../docs/adr/ADR-047-bulut-tarafi-surumlu-yayin-tek-komutla-geri-alma-o.md) | 1 |
| ADR-049 | Riskli şema değişikliğinin geri dönüş yolu (VERI-2) — önce `breaking`'den KAÇIN (genişlet/daralt), kaçınılamayanda elle yazılmış ayrı down dosyası + CI gidiş-dönüş testi + `pos-release rollback --sema-geri` | Accepted (2026-11-24 — ürün sahibi S1-S3’ü önerilen şıklarla cevapladı) · ✅ **Uygulandı 2026-11-25:** PR-1 #824 · PR-2 #825 · PR-3 #826 · PR-4 #827 · PR-5 runbook + tatbikat (aşağıda "PR-5 tatbikat kaydı") | 2026-11-24 | [ADR-049-riskli-sema-degisikliginin-geri-donus-yolu-veri-2.md](../../docs/adr/ADR-049-riskli-sema-degisikliginin-geri-donus-yolu-veri-2.md) | 1 |
| ADR-050 | Güncelleme kesintisi ve sır (anahtar/parola) rotasyonu (OPS-12) — "sıfır kesinti" DEĞİL, "gece penceresinde saniyelik, veri kaybetmeyen kesinti" + düzgün kapanış + yıllık rotasyon runbook'u | Accepted (2026-11-25 — ürün sahibi S1-S3’ü önerilen şıklarla cevapladı) | 2026-11-25 | [ADR-050-guncelleme-kesintisi-ve-sir-anahtar-parola-rotasyo.md](../../docs/adr/ADR-050-guncelleme-kesintisi-ve-sir-anahtar-parola-rotasyo.md) | 1 |
| ADR-051 | Tek sunucu SPOF'u (OPS-1 / MIM-4) — önce "ölçülmüş soğuk yedek" + Hetzner hesabı dışında ikinci yedek kopyası; ikinci sunucu (warm standby) yazılı tetikleyiciyle SONRA; otomatik failover RED | Accepted (2026-11-25 — ürün sahibi S1-S6'yı önerilen şıklarla onayladı) | 2026-11-25 | [ADR-051-tek-sunucu-spof-u-ops-1-mim-4-once-olculmus-soguk.md](../../docs/adr/ADR-051-tek-sunucu-spof-u-ops-1-mim-4-once-olculmus-soguk.md) | 1 |
| ADR-052 | Caller ID köprü anahtarının müşteri (tenant) başına ayrılması — `BRIDGE_TOKEN` tek platform sırrından, anahtarın kendisinden çözülen **tenant'a bağlı köprü anahtarına** (`cb1_`); eski ortak anahtar hemen canlı tenant'a kilitlenir, ölçülerek kaldırılır | **Accepted** (2026-11-26 — ürün sahibi S1-S5'teki önerilerin **hepsini aynen** kabul etti: PR-1 bir sonraki gece yayınında, kalan ikinci müşteri Caller ID kurmadan önce · dükkân geçişi kapalıyken açılış öncesi · yeni müşteriye anahtarı ürün sahibi dosyayla verir, müdür ekranı yok · eski anahtar 7 gün kullanılmayınca kapanır · çalınan anahtar yalnız o restoranda hemen iptal) | 2026-11-26 | [ADR-052-caller-id-kopru-anahtarinin-musteri-tenant-basina.md](../../docs/adr/ADR-052-caller-id-kopru-anahtarinin-musteri-tenant-basina.md) | 1 |
| ADR-053 | Abonelik durumu (deneme → aktif → kilitli) + her istekte zorlama + deneme/ödeme bitişini işleyen zamanlanmış iş (ADR-046 K3-S4) — durum **DB'de saklanır**, kilidi yalnız **gece süpürmesi** koyar, zorlama **bellek önbelleğinden** okunur ve **arıza hâlinde açık kalır (fail-open)**; canlı restoran ve demo **süresiz ücretsiz** | **Accepted** (2026-11-28 — ürün sahibi S1-S5'teki önerilerin **hepsini aynen** kabul etti: açık masa yüzünden kilit en çok bir gece bekler · "deneme bitiyor" uyarısı son 3 gün, yalnız yönetici ekranında ince şerit · kilitli ekranda destek telefonu + e-posta, IBAN yok, sunucu ayarında · `dilan-pide` ve `demo` süresiz `complimentary` · kayıt günü 1. gün, kilit 16. günün sabahına karşı). ⚠️ İlk `trial` tenant'tan / S1'den ÖNCE `tenants` yetki ADR'si şart (K2 Bağımlılık). | 2026-11-28 | [ADR-053-abonelik-durumu-deneme-aktif-kilitli-her-istekte-z.md](../../docs/adr/ADR-053-abonelik-durumu-deneme-aktif-kilitli-her-istekte-z.md) | 1 |
| ADR-054 | RLS'siz platform tablolarında `app_tenant` için en az yetki — `tenants` **yalnız SELECT**, `pgmigrations` **hiç**; varsayılan yetkiler (default privileges) **değişmez**, yerine **katalog bekçisi** (her RLS'siz tablo beyaz listede, yetki kümesi birebir); ADR-053'ün ön koşulu | **Accepted** (2026-11-29 — ürün sahibi onayladı; ticari soru yoktu). Uygulama sırası: ADR-054 PR-1 (mig 074 + katalog bekçisi), ADR-053 PR-1'den ÖNCE. | 2026-11-28 | [ADR-054-rls-siz-platform-tablolarinda-app-tenant-icin-en-a.md](../../docs/adr/ADR-054-rls-siz-platform-tablolarinda-app-tenant-icin-en-a.md) | 1 |
| ADR-055 | Self-servis işletme kaydı (ADR-046 K3-S1) — **iki adımlı kayıt** (başvuru → e-posta bağlantısı → işletme açılır), yazma yolu **iki `SECURITY DEFINER` fonksiyon + yalnız `EXECUTE` taşıyan ayrı `app_signup` rolü**, deneme satırı işletmeyle **aynı transaction'da**; işletme kodu **sistem üretir**; ilk yazıcı anahtarı kayıtta **verilmez**; kayıt **bayrakla kapalı** doğar, önce **davetli pilot**, kapı listesi tamamlanınca herkese | Accepted (2026-12-01 — ürün sahibi S1-S8'i önerilen şıklarla kabul etti; **"ilk etap için; hepsi değişebilir — rakip incelemesine göre yeni kararlar alınabilir"**. Değişiklik amendment ile yapılır.) · **Amd (2026-12-03, ADR-057 S8 Accepted):** (a) bu ADR'nin migration'ı **`079`** (`078` ADR-057 PR-1'e gitti; S8 tabloları önce iner) · (b) K3.2 `signup_request_create` `outcome`'una **`consent_stale`** eklenir (gönderilen sürüm/özet güncel değil → K1.4'ün aynı-`202` kuralına **istisna**: kullanıcıya "sayfayı yenileyin" denir; bilgi kişiye değil metne dair, varlık sızdırmaz) · (c) `p_consents` = tam iki öğe `{kind, version, sha256}` (ADR-057 K6) · (d) K3.3 onay adımı = ADR-057 K6.3 (iki satır aynı transaction'da; kütükte sürüm yoksa RAISE → kayıt tamamlanamaz) · (e) K6.2 IP özeti `'ip:'` önekiyle, e-posta özeti ADR-056 tanımıyla (aynı pepper, `'email:'` öneki) · (f) K3.6 bekçi satırlarına S8 tabloları eklenmez (onlar ADR-057 PR-1'de). | 2026-12-01 | [ADR-055-self-servis-isletme-kaydi-adr-046-k3-s1-iki-adimli.md](../../docs/adr/ADR-055-self-servis-isletme-kaydi-adr-046-k3-s1-iki-adimli.md) | 1 |
| ADR-056 | E-posta doğrulama ve işlemsel e-posta altyapısı (ADR-046 K3-S2) — **yalnız işlemsel e-posta** (pazarlama yok), **AB'de veri tutan bir API sağlayıcısı** HTTPS üzerinden (SMTP ve SDK yok), gönderim **istekten ayrık bellek kuyruğu** + **PII'siz kalıcı teslim defteri**, belirteç **asla diske düz yazılmaz**, gönderen **alt alan adı** + SPF/DKIM/DMARC, izleme pikseli/bağlantı izleme **kapalı** | **Accepted** (2026-12-02, ürün sahibi S1-S6 cevapladı — S4 öneriden SAPTI: yalnız ücretsiz; bkz. "Ürün sahibi kararları") | 2026-12-01 | [ADR-056-e-posta-dogrulama-ve-islemsel-e-posta-altyapisi-ad.md](../../docs/adr/ADR-056-e-posta-dogrulama-ve-islemsel-e-posta-altyapisi-ad.md) | 1 |
| ADR-057 | Kayıtta sözleşme + aydınlatma metni onayının kaydı (ADR-046 K3-S8) — **RLS'siz iki platform tablosu** (metin sürüm **kütüğü** + **onay defteri**), yazma yalnız ADR-055 `signup_complete` içinde, defter **yetki + tetikleyiciyle değiştirilemez** (UPDATE/DELETE/TRUNCATE herkese kapalı, `migrator` dahil); kanıt = **tür + sürüm + SHA-256 içerik özeti + zaman + kullanıcı + e-posta/IP HMAC'i** (düz IP ve tarayıcı bilgisi **yok**); taslak metin **kaydedilemez** (kütükte satır yoksa kayıt tamamlanamaz); yeniden onay **ertelendi** ama ikinci sürümün yayınına kapı | Accepted (2026-12-03 — ürün sahibi S1-S5'i önerilen şıklarla aynen kabul etti: "Hepsini kabul") | 2026-12-03 | [ADR-057-kayitta-sozlesme-aydinlatma-metni-onayinin-kaydi-a.md](../../docs/adr/ADR-057-kayitta-sozlesme-aydinlatma-metni-onayinin-kaydi-a.md) | 1 |
| ADR-058 | Node 22 → Node 24 geçişi — **kademeli** (geliştirme + CI → sunucu bir bakım gecesinde → yazıcı ajanı kendi sürümüyle, önce tek dükkân PC'si → aralık yeniden daraltılır), geçiş süresince `engines` **iki LTS'yi birden** kabul eder, her kademenin **kendi geri dönüşü** hazır olmadan o kademe başlamaz; **bir geliştirme eklentisinin ihtiyacı canlı takvimi belirlemez** | Accepted (2026-12-04 — ürün sahibi S1-S4'ü önerilen şıklarla aynen kabul etti: "Hepsini kabul") | 2026-12-04 | [ADR-058-node-22-node-24-gecisi-kademeli-gelistirme-ci-sunu.md](../../docs/adr/ADR-058-node-22-node-24-gecisi-kademeli-gelistirme-ci-sunu.md) | 1 |
| ADR-059 | Proje belleği ve belge mimarisi — ADR'ler dosya başına, devir notu yalnız "şimdi" | Accepted (2026-12-05, ürün sahibi onayı) | 2026-12-05 | [ADR-059-proje-bellegi-ve-belge-mimarisi-adr-ler-dosya-basi.md](../../docs/adr/ADR-059-proje-bellegi-ve-belge-mimarisi-adr-ler-dosya-basi.md) | 1 |
| ADR-060 | Canlı sunucu erişiminde en az yetki (SEC-12) — salt-okur DB rolü `ops_readonly` (yalnız kolon düzeyi SELECT, **BYPASSRLS yok**, kişisel veri/parola özeti/belirteç kolonları kapsam dışı, peer ile bağlanır) + root olmayan ssh kullanıcısı `ops` (tek okuma sarmalayıcısına dar sudo); yayın/migration/sır/veri düzeltme yalnız **kırık cam** (parolalı ayrı root anahtarı, her kullanım kayıtlı); bu ADR kod/canlı değişikliği **değil** | Accepted (2026-12-06) | 2026-12-05 | [ADR-060-canli-sunucu-erisiminde-en-az-yetki.md](../../docs/adr/ADR-060-canli-sunucu-erisiminde-en-az-yetki.md) | 1 |

Bölümü olmayan numaralar: ADR-007, ADR-030, ADR-036, ADR-048.

> "Durum" sütunu ADR'nin **ilk** bölümünden okunur; sonraki amendment'lar durumu değiştirmiş olabilir — kesin durum için dosyayı aç.
