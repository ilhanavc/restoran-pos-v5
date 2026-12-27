-- 088_create_tenant_exports.sql
-- rollback-compat: additive
--
-- ADR-066 K8 "Migration A" (Accepted 2026-12-26), PR-2 — "Verilerimi indir" işinin
-- kaydı. Dosyanın kendisi diskte, adı satırın kimliğinden türer (yol tutulmaz).
--
-- ADR-049 sınıfı: ADDITIVE (yalnız yeni tablo; mevcut hiçbir kod yolu okumaz ya da
-- yazmaz) → ayrı geri-alma dosyası YAZILMAZ (ADR-049 K3). Geri alma: önce KOD; tablo
-- ve satırlar kalır, diskteki dosyalar bir sonraki ileri sürümde temizlenir ya da
-- elle silinir.
--
-- 🔑 YETKİ: app_tenant SELECT + INSERT, UPDATE yalnız işin ilerleyişini yazan beş
-- kolonda; kim, hangi işletme ve ne zaman istedi sonradan değişmez. DELETE yok:
-- "24 saatte 3 istek" sınırı ve "hiç indirmedi" uyarısı (K5, K6) bu satırlardan
-- sayılır. Yeni tablo varsayılan yetkiyle DOĞAR (000_init.sql) → önce REVOKE ALL.
-- Silme politikası yalnız migration C'de ve yalnız tenant_purger'a açılır (K4).
--
-- 🔒 KİLİT PROFİLİ: tenants/users üzerinde yalnız FK kurulumunun kısa SHARE ROW
-- EXCLUSIVE kilidi; tablo boş doğar, tarama yok.

SET LOCAL lock_timeout = '3s';

CREATE TABLE IF NOT EXISTS public.tenant_exports (
  id                   UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id            UUID        NOT NULL REFERENCES public.tenants(id),
  requested_by_user_id UUID        NULL,
  status               TEXT        NOT NULL DEFAULT 'queued'
    CONSTRAINT tenant_exports_status_check CHECK (
      status IN ('queued', 'running', 'ready', 'failed', 'too_large', 'expired')
    ),
  row_count            INTEGER     NULL
    CONSTRAINT tenant_exports_row_count_check CHECK (row_count >= 0),
  size_bytes           INTEGER     NULL
    CONSTRAINT tenant_exports_size_bytes_check CHECK (size_bytes >= 0),
  expires_at           TIMESTAMPTZ NULL,
  download_count       SMALLINT    NOT NULL DEFAULT 0
    CONSTRAINT tenant_exports_download_count_check CHECK (download_count BETWEEN 0 AND 5),
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT tenant_exports_ready_fields CHECK (
    status <> 'ready' OR num_nonnulls(row_count, size_bytes, expires_at) = 3
  ),
  CONSTRAINT tenant_exports_requested_by_user_id_tenant_id_fkey
    FOREIGN KEY (requested_by_user_id, tenant_id) REFERENCES public.users (id, tenant_id)
    ON DELETE SET NULL (requested_by_user_id)
);
-- "Son 24 saatte kaç istek" sayımı ve listenin sırası.
CREATE INDEX IF NOT EXISTS tenant_exports_tenant_created_idx
  ON public.tenant_exports (tenant_id, created_at);

ALTER TABLE public.tenant_exports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenant_exports FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_exports_tenant_select ON public.tenant_exports;
CREATE POLICY tenant_exports_tenant_select ON public.tenant_exports
  FOR SELECT
  USING (tenant_id = nullif(current_setting('app.current_tenant_id', true), '')::uuid);
DROP POLICY IF EXISTS tenant_exports_tenant_insert ON public.tenant_exports;
CREATE POLICY tenant_exports_tenant_insert ON public.tenant_exports
  FOR INSERT
  WITH CHECK (tenant_id = nullif(current_setting('app.current_tenant_id', true), '')::uuid);
DROP POLICY IF EXISTS tenant_exports_tenant_update ON public.tenant_exports;
CREATE POLICY tenant_exports_tenant_update ON public.tenant_exports
  FOR UPDATE
  USING (tenant_id = nullif(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.current_tenant_id', true), '')::uuid);

REVOKE ALL ON public.tenant_exports FROM app_tenant;
REVOKE ALL ON public.tenant_exports FROM app_admin;
REVOKE ALL ON public.tenant_exports FROM app_signup;
REVOKE ALL ON public.tenant_exports FROM app_platform;
REVOKE ALL ON public.tenant_exports FROM cron_purger;
GRANT SELECT, INSERT ON public.tenant_exports TO app_tenant;
GRANT UPDATE (status, row_count, size_bytes, expires_at, download_count)
  ON public.tenant_exports TO app_tenant;
GRANT SELECT (
  id, tenant_id, requested_by_user_id, status, row_count, size_bytes, expires_at,
  download_count, created_at
) ON public.tenant_exports TO ops_readonly;

COMMENT ON TABLE public.tenant_exports IS
  'ADR-066 K3: işletmenin kendi verisini indirme istekleri. İçerik tutulmaz; dosya diskte 24 saat yaşar, adı bu satırın kimliğidir.';
COMMENT ON COLUMN public.tenant_exports.row_count IS
  'Dosyadaki satır sayısı (başlıklar ve Özet hariç).';

-- === Migration içi doğrulama (085 deseni) — etkisiz kalan REVOKE sessizdir ===
DO $$
DECLARE
  r        TEXT;
  p        TEXT;
  c        TEXT;
  expected TEXT[];
  ihlal    TEXT[] := ARRAY[]::TEXT[];
BEGIN
  FOREACH r IN ARRAY ARRAY['app_tenant', 'cron_purger', 'app_admin', 'app_signup', 'app_platform', 'ops_readonly'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    expected := CASE r WHEN 'app_tenant' THEN ARRAY['SELECT', 'INSERT'] ELSE ARRAY[]::TEXT[] END;
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'] LOOP
      IF has_table_privilege(r, 'public.tenant_exports', p) <> (p = ANY (expected)) THEN
        ihlal := ihlal || format('%s: %s yetkisi %s', r, p,
          CASE WHEN p = ANY (expected) THEN 'YOK (beklenen var)' ELSE 'VAR (beklenen yok)' END);
      END IF;
    END LOOP;
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'REFERENCES'] LOOP
      -- Beklenen kolon yetkileri: ops_readonly okur, app_tenant beş kolonu günceller (aşağıda).
      CONTINUE WHEN (r = 'ops_readonly' AND p = 'SELECT') OR (r = 'app_tenant' AND p = 'UPDATE');
      IF NOT (p = ANY (expected)) AND has_any_column_privilege(r, 'public.tenant_exports', p) THEN
        ihlal := ihlal || format('%s: kolon düzeyi %s yetkisi var', r, p);
      END IF;
    END LOOP;
  END LOOP;

  FOR c IN
    SELECT attname FROM pg_attribute
    WHERE attrelid = 'public.tenant_exports'::regclass AND attnum > 0 AND NOT attisdropped
  LOOP
    IF has_column_privilege('app_tenant', 'public.tenant_exports', c, 'UPDATE')
       <> (c IN ('status', 'row_count', 'size_bytes', 'expires_at', 'download_count')) THEN
      ihlal := ihlal || format('app_tenant: %s kolonunda UPDATE beklenen durumda değil', c);
    END IF;
  END LOOP;

  IF cardinality(ihlal) > 0 THEN
    RAISE EXCEPTION 'ADR-066: tenant_exports yetkileri beklenen durumda değil: %', array_to_string(ihlal, '; ');
  END IF;
END
$$;

RESET lock_timeout;
