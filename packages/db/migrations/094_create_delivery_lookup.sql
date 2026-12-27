-- 094_create_delivery_lookup.sql
-- rollback-compat: additive
--
-- ADR-067 K6.3 (Accepted 2026-12-27), PR-3 — whose order is it? A webhook carries no
-- session, so the business has to be found BEFORE row security can be set up. Two narrow
-- functions answer that and nothing else: a business id and a connection id, never a
-- name, a key or an order.
--
-- Both leave out a connection that is off or not proved, and a closed business. The
-- caller has already checked the secret of the platform.
--
-- Named `delivery_*`: functions called `platform_*` belong to the admin screen (087).
-- ADDITIVE (ADR-049 K3): two functions and one index, used by no released code.
-- LOCKS: the index is built on a table that is empty in production.

SET LOCAL lock_timeout = '3s';

-- Yemeksepeti names the connection itself (the `remoteId` we gave them), Trendyol Go the shop.
CREATE OR REPLACE FUNCTION public.delivery_connection_lookup(
  p_platform text, p_connection_id uuid, p_supplier_id text, p_vendor_id text
)
RETURNS TABLE (tenant_id uuid, connection_id uuid)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
  SELECT c.tenant_id, c.id
    FROM public.platform_connections c
    JOIN public.tenants t ON t.id = c.tenant_id AND t.deleted_at IS NULL
   WHERE c.platform = p_platform
     AND c.status <> 'off'
     AND c.verified_at IS NOT NULL
     AND ((p_platform = 'yemeksepeti' AND c.id = p_connection_id)
       OR (p_platform = 'trendyol_go' AND c.external_supplier_id = p_supplier_id AND c.external_vendor_id = p_vendor_id))
$fn$;

-- Later news of Trendyol Go carries the package number only.
CREATE INDEX IF NOT EXISTS platform_orders_external_id_idx ON public.platform_orders (external_id);

CREATE OR REPLACE FUNCTION public.delivery_order_lookup(p_platform text, p_external_id text)
RETURNS TABLE (tenant_id uuid, connection_id uuid)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
  SELECT c.tenant_id, c.id
    FROM public.platform_orders o
    JOIN public.platform_connections c ON c.id = o.connection_id AND c.tenant_id = o.tenant_id
    JOIN public.tenants t ON t.id = c.tenant_id AND t.deleted_at IS NULL
   WHERE o.external_id = p_external_id
     AND c.platform = p_platform
     AND c.status <> 'off'
     AND c.verified_at IS NOT NULL
$fn$;

REVOKE ALL ON FUNCTION public.delivery_connection_lookup(text, uuid, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.delivery_order_lookup(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.delivery_connection_lookup(text, uuid, text, text) TO app_tenant;
GRANT EXECUTE ON FUNCTION public.delivery_order_lookup(text, text) TO app_tenant;

COMMENT ON FUNCTION public.delivery_connection_lookup(text, uuid, text, text) IS
  'ADR-067 K6.3: webhook hangi işletmenin hangi bağlantısı için? Kapalı ya da doğrulanmamış bağlantıyı ve kapatılmış işletmeyi döndürmez. SECURITY DEFINER, EXECUTE yalnız app_tenant.';
COMMENT ON FUNCTION public.delivery_order_lookup(text, text) IS
  'ADR-067 K6.3: yalnız paket numarası taşıyan haber hangi bağlantının? SECURITY DEFINER, EXECUTE yalnız app_tenant.';

-- === In-file verification (pattern of 087) ===
DO $$
DECLARE
  fn    REGPROCEDURE;
  r     TEXT;
  ihlal TEXT[] := ARRAY[]::TEXT[];
BEGIN
  FOREACH fn IN ARRAY ARRAY[
    'public.delivery_connection_lookup(text, uuid, text, text)'::regprocedure,
    'public.delivery_order_lookup(text, text)'::regprocedure
  ] LOOP
    IF (SELECT NOT p.prosecdef OR p.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, public, pg_temp']
          FROM pg_proc p WHERE p.oid = fn) THEN
      ihlal := ihlal || format('%s SECURITY DEFINER değil ya da search_path sabit değil', fn);
    END IF;
    FOREACH r IN ARRAY ARRAY['app_tenant', 'app_admin', 'app_signup', 'app_platform', 'cron_purger', 'ops_readonly', 'tenant_purger'] LOOP
      IF has_function_privilege(r, fn, 'EXECUTE') <> (r = 'app_tenant') THEN
        ihlal := ihlal || format('%s: %s EXECUTE yetkisi beklenen durumda değil', r, fn);
      END IF;
    END LOOP;
  END LOOP;
  IF cardinality(ihlal) > 0 THEN
    RAISE EXCEPTION 'ADR-067: arama fonksiyonları beklenen durumda değil: %', array_to_string(ihlal, '; ');
  END IF;
END
$$;

RESET lock_timeout;
