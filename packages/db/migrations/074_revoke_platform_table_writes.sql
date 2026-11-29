-- 074_revoke_platform_table_writes.sql
-- rollback-compat: additive
--
-- ADR-054 K1 (Accepted 2026-11-29) — RLS'siz iki platform tablosunda uygulama
-- rollerine EN AZ yetki: `tenants` YALNIZ SELECT, `pgmigrations` HİÇ.
-- PR-1 (K1 + K2.3 katalog bekçisi). ADR-053'ün (abonelik) ön koşuludur.
--
-- NEDEN: `000_init.sql:477` `GRANT … ON ALL TABLES` + varsayılan yetkiler
-- `app_tenant`'a iki RLS'siz tabloda da `arwd` verdi (prod ölçüldü, ADR-054
-- bulgu a). RLS yokken tablo yetkisi TEK sınırdır: bir sorgu hatası ya da
-- enjeksiyon başka işletmenin `tenants` satırını silebilir/yeniden
-- adlandırabilir, `deleted_at`'i temizleyebilir, `ON DELETE CASCADE` ile
-- ADR-053'ün abonelik satırını götürebilirdi; migration geçmişini değiştirebilirdi.
--
-- ETİKET GEREKÇESİ (`additive`, ADR-047 K5.3 + ADR-054 K1.5): eski kod bu
-- yetkiyi KULLANMIYOR — hiçbir API sürümü `tenants`'a `app_tenant`'la yazmıyor,
-- `pgmigrations`'ı okumuyor (ADR-054 bulgu d, e; prod'daki her sürüm dizini
-- için `git log -S` kanıtı PR açıklamasında). Kullanılmayan bir GRANT'i
-- daraltmak eski kodu bozmaz → `pos-release rollback` bu dosyayı aşabilir.
--
-- Geri alma: ayrı geri-alma dosyası YAZILMAZ (ADR-049 K3, additive). Yeniden
-- GRANT eden bir geri-alma dosyası açığı geri açardı — ASLA yazılmaz (ADR-054
-- K6.1). Acil durumda (beklenmiyor; tetik yalnız `out.log`'ta bu iki tablodan
-- gelen 42501) `migrator` ile elle, ADR-054 K6.2 reçetesi:
--   GRANT INSERT, UPDATE, DELETE ON public.tenants TO app_tenant;
--   GRANT SELECT, INSERT, UPDATE, DELETE ON public.pgmigrations TO app_tenant;
-- Bedeli: katalog bekçisi kırmızı, ADR-053 K2 bağımlılığı yeniden açılır →
-- yeni `trial` tenant açılmaz. Kalıcı çözüm ileri migration.
--
-- 🔑 NEDEN `REVOKE ALL` (yalnız INSERT/UPDATE/DELETE değil): bugün verilmemiş
-- TRUNCATE/REFERENCES/TRIGGER ve PostgreSQL 17'nin MAINTAIN'i de düşer; tablo
-- düzeyi REVOKE kolon düzeyi yetkileri de düşürür → son durum, varsayılanın ne
-- verdiğinden BAĞIMSIZ ve pozitif ([[feedback_negative_guarantee_stays_green]]).
-- `cron_purger` için aynı kalıp: `tenants` SELECT (063:173'ün yeniden ifadesi),
-- `pgmigrations` hiç — bugün no-op, amaç son durumun tek dosyada yazılı olması.
--
-- DEĞİŞMEYENLER (ADR-054 K1.3): `migrator` (sahip; ADR-001 §7.1 `pgmigrations`
-- DELETE yok kontratı aynen) · `postgres` · `app_admin` (NOLOGIN, SELECT).
-- `ALTER DEFAULT PRIVILEGES`'e DOKUNULMAZ (K2.1) — güvence katalog bekçisi testi
-- (`packages/db/src/catalog-guard.ts`).
--
-- ⚠️ SESSİZ NO-OP'A KARŞI (ADR-054 bulgu j): REVOKE'u koşan rol o yetkinin
-- vereni (grantor) değilse PostgreSQL HATA VERMEDEN hiçbir şey yapmaz. Prod'da
-- sahip ve grantor `migrator` (PR-0 ölçüldü), CI/yerelde `postgres` → etkili.
-- Yine de dosya sonundaki `DO` bloğu son durumu ölçer; yetki kalmışsa RAISE.
-- node-pg-migrate bekleyen bütün migration'ları TEK transaction'da koşar
-- (ADR-054 bulgu p) → RAISE partinin tamamını geri alır; yarım yetki olmaz.
--
-- 🔒 KİLİT PROFİLİ: GRANT/REVOKE yalnız `pg_class.relacl`'ı günceller, veri
-- yazmaz; `tenants` okuyucularını bloklamaz. Tenant'a bağlı tablolara INSERT'teki
-- FK denetimi `tenants`'ı tablo SAHİBİNİN yetkisiyle okur → sipariş/kalem
-- yazımı etkilenmez (ADR-054 bulgu d, SF-g). Yayın yine normal gece penceresinde
-- (ADR-054 K1.7). `lock_timeout` 064'ten beri kesintisiz konvansiyon; `SET LOCAL`
-- tek tx'te sonraki migration'lara sızar → dosya sonunda `RESET` (068 dersi).

SET LOCAL lock_timeout = '3s';

-- === tenants: app_tenant + cron_purger yalnız SELECT ===
-- Tenant çözümü (slug / anahtar öneki) bağlamdan ÖNCE `tenants`'ı okur
-- (ADR-042/044) → SELECT kalır.
REVOKE ALL ON public.tenants FROM app_tenant;
GRANT SELECT ON public.tenants TO app_tenant;
REVOKE ALL ON public.tenants FROM cron_purger;
GRANT SELECT ON public.tenants TO cron_purger;

-- === pgmigrations: app_tenant + cron_purger hiçbir yetki (SELECT dahil) ===
-- Okuyanlar yalnız `pos-release` (postgres) ve down araçları (süper kullanıcı).
REVOKE ALL ON public.pgmigrations FROM app_tenant;
REVOKE ALL ON public.pgmigrations FROM cron_purger;

-- === Migration içi doğrulama (ADR-054 K1.4) ===
-- Kolon düzeyi bir GRANT tablo düzeyi kontrolü atlatır → `has_any_column_privilege`
-- de ölçülür. `pgmigrations`'ta kolon düzeyi SELECT de kapalı olmalı (SF-b).
DO $$
DECLARE
  r       TEXT;
  t       TEXT;
  p       TEXT;
  ihlal   TEXT[] := ARRAY[]::TEXT[];
BEGIN
  FOREACH r IN ARRAY ARRAY['app_tenant', 'cron_purger'] LOOP
    FOREACH t IN ARRAY ARRAY['public.tenants', 'public.pgmigrations'] LOOP
      FOREACH p IN ARRAY ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'] LOOP
        IF has_table_privilege(r, t, p) THEN
          ihlal := ihlal || format('%s %s üzerinde %s yetkisine sahip', r, t, p);
        END IF;
      END LOOP;
      FOREACH p IN ARRAY ARRAY['INSERT', 'UPDATE', 'REFERENCES'] LOOP
        IF has_any_column_privilege(r, t, p) THEN
          ihlal := ihlal || format('%s %s üzerinde kolon düzeyi %s yetkisine sahip', r, t, p);
        END IF;
      END LOOP;
    END LOOP;
    IF has_table_privilege(r, 'public.pgmigrations', 'SELECT')
       OR has_any_column_privilege(r, 'public.pgmigrations', 'SELECT') THEN
      ihlal := ihlal || format('%s public.pgmigrations üzerinde (tablo ya da kolon düzeyi) SELECT yetkisine sahip', r);
    END IF;
  END LOOP;
  IF NOT has_table_privilege('app_tenant', 'public.tenants', 'SELECT') THEN
    ihlal := ihlal || 'app_tenant public.tenants üzerinde SELECT yetkisini kaybetti (tenant çözümü kırılır)'::TEXT;
  END IF;
  IF cardinality(ihlal) > 0 THEN
    RAISE EXCEPTION 'ADR-054: platform tablosu yetkileri beklenen durumda değil — REVOKE etkisiz kalmış olabilir (koşan rol grantor değil mi?): %',
      array_to_string(ihlal, '; ');
  END IF;
END
$$;

RESET lock_timeout;
