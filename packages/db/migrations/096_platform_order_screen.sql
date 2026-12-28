-- 096_platform_order_screen.sql
-- rollback-compat: additive
--
-- ADR-067 K6.3, Amendment 2 (2026-12-28), PR-5 — what the screen of the platform orders needs.
--
--   platform_orders.acknowledged_version  "Gördüm": WHAT was seen, not when. A time would hide
--                                       a change whose transaction had begun before the press
--   platform_connections                the code of a shop may be corrected, until it is proved
--   delivery_connection_prove(uuid)     stamps a Trendyol Go shop the API has just read with the
--                                       restaurant's own key; own business only
--   delivery_connection_confirm(uuid, text)  stamps a Yemeksepeti shop under the code the
--                                       platform has confirmed; the product owner calls it by
--                                       hand (deploy.md §22), no role of the application may
--
-- `verified_at` itself stays out of reach of app_tenant (093).
-- Named `delivery_*`: functions called `platform_*` belong to the admin screen (087).
-- ADDITIVE (ADR-049 K3): one nullable column, two indexes, new functions, one new column right. No
-- released code reads or writes these tables.
-- LOCKS: both tables are empty in production.

SET LOCAL lock_timeout = '3s';

ALTER TABLE public.platform_orders
  ADD COLUMN IF NOT EXISTS acknowledged_version TEXT NULL
    CONSTRAINT platform_orders_acknowledged_version_check CHECK (acknowledged_version ~ '^[0-9a-f]{32}$');
GRANT UPDATE (acknowledged_version) ON public.platform_orders TO app_tenant;
GRANT SELECT (acknowledged_version) ON public.platform_orders TO ops_readonly;
COMMENT ON COLUMN public.platform_orders.acknowledged_version IS
  'ADR-067 Amd2: "Gördüm" denilen uyarının özeti (durum, sebep, iptal, iletilemeyen bildirimler). Sipariş değişince özet tutmaz ve uyarı yeniden görünür.';

-- The screen asks every ten seconds. Measured on 300,000 orders: 579 ms without, 5 ms with.
CREATE INDEX IF NOT EXISTS platform_orders_changed_idx ON public.platform_orders (tenant_id, updated_at);
CREATE INDEX IF NOT EXISTS platform_outbox_failed_idx ON public.platform_outbox (tenant_id, updated_at) WHERE status = 'failed';

-- A proved shop keeps its identity: otherwise the proof could be carried to another shop.
CREATE OR REPLACE FUNCTION public.delivery_connection_identity_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  IF OLD.verified_at IS NOT NULL AND (
       NEW.external_vendor_id IS DISTINCT FROM OLD.external_vendor_id
    OR NEW.external_supplier_id IS DISTINCT FROM OLD.external_supplier_id
    OR NEW.platform IS DISTINCT FROM OLD.platform
  ) THEN
    RAISE EXCEPTION 'doğrulanmış bağlantının dükkânı değişmez (ADR-067 Amd2)'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'platform_connections_identity_guard';
  END IF;
  RETURN NEW;
END;
$fn$;
DROP TRIGGER IF EXISTS platform_connections_identity_guard ON public.platform_connections;
CREATE TRIGGER platform_connections_identity_guard
  BEFORE UPDATE ON public.platform_connections
  FOR EACH ROW EXECUTE FUNCTION public.delivery_connection_identity_guard();
GRANT UPDATE (external_vendor_id) ON public.platform_connections TO app_tenant;

-- A shop that is proved elsewhere already → unique_violation of 093; the caller says no more
-- than "not possible" (K6.3).
CREATE OR REPLACE FUNCTION public.delivery_connection_prove(p_connection_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  UPDATE public.platform_connections c
     SET verified_at = now()
   WHERE c.id = p_connection_id
     AND c.tenant_id = nullif(current_setting('app.current_tenant_id', true), '')::uuid
     AND c.platform = 'trendyol_go'
     AND c.credentials_sealed IS NOT NULL
     AND c.verified_at IS NULL;
  RETURN FOUND;
END;
$fn$;

-- With the code: the restaurant may correct it until this very moment.
CREATE OR REPLACE FUNCTION public.delivery_connection_confirm(p_connection_id uuid, p_vendor_id text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  UPDATE public.platform_connections c
     SET verified_at = now()
   WHERE c.id = p_connection_id AND c.external_vendor_id = p_vendor_id
     AND c.platform = 'yemeksepeti' AND c.verified_at IS NULL;
  RETURN FOUND;
END;
$fn$;

REVOKE ALL ON FUNCTION public.delivery_connection_prove(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.delivery_connection_confirm(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.delivery_connection_prove(uuid) TO app_tenant;

COMMENT ON FUNCTION public.delivery_connection_prove(uuid) IS
  'ADR-067 Amd2: API mağazayı restoranın kendi anahtarıyla okuduktan sonra damgalar. Yalnız kendi işletmesi, yalnız Trendyol Go. SECURITY DEFINER, EXECUTE yalnız app_tenant.';
COMMENT ON FUNCTION public.delivery_connection_confirm(uuid, text) IS
  'ADR-067 K6.3: Delivery Hero dükkânı tanımladığını bildirince ürün sahibi elle çalıştırır (deploy.md §22). Hiçbir uygulama rolü çalıştıramaz.';

-- === In-file verification (pattern of 094) ===
DO $$
DECLARE
  fn    REGPROCEDURE;
  r     TEXT;
  ihlal TEXT[] := ARRAY[]::TEXT[];
BEGIN
  FOREACH fn IN ARRAY ARRAY[
    'public.delivery_connection_prove(uuid)'::regprocedure, 'public.delivery_connection_confirm(uuid, text)'::regprocedure
  ] LOOP
    IF (SELECT NOT p.prosecdef OR p.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, public, pg_temp']
          FROM pg_proc p WHERE p.oid = fn) THEN
      ihlal := ihlal || format('%s SECURITY DEFINER değil ya da search_path sabit değil', fn);
    END IF;
    IF NOT (SELECT o.rolsuper OR o.rolbypassrls FROM pg_proc p JOIN pg_roles o ON o.oid = p.proowner WHERE p.oid = fn) THEN
      ihlal := ihlal || format('%s sahibi satır güvenliğini aşamıyor, hiçbir satırı damgalayamaz', fn);
    END IF;
    FOREACH r IN ARRAY ARRAY['app_tenant', 'app_admin', 'app_signup', 'app_platform', 'cron_purger', 'ops_readonly', 'tenant_purger'] LOOP
      IF has_function_privilege(r, fn, 'EXECUTE')
         <> (r = 'app_tenant' AND fn = 'public.delivery_connection_prove(uuid)'::regprocedure) THEN
        ihlal := ihlal || format('%s: %s EXECUTE yetkisi beklenen durumda değil', r, fn);
      END IF;
    END LOOP;
  END LOOP;
  IF has_column_privilege('app_tenant', 'public.platform_connections', 'verified_at', 'INSERT')
     OR has_column_privilege('app_tenant', 'public.platform_connections', 'verified_at', 'UPDATE') THEN
    ihlal := ihlal || 'app_tenant: platform_connections.verified_at yazabiliyor'::TEXT;
  END IF;
  IF cardinality(ihlal) > 0 THEN
    RAISE EXCEPTION 'ADR-067: bağlantı doğrulaması beklenen durumda değil: %', array_to_string(ihlal, '; ');
  END IF;
END
$$;

RESET lock_timeout;
