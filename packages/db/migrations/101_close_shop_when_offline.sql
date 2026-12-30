-- 101_close_shop_when_offline.sql
-- rollback-compat: additive
--
-- ADR-067 Amendment 10 (2026-12-30) — the printers of a restaurant cannot be reached: orders
-- would come in and nobody would see them, so the shop is closed on the platform until they are
-- back. Off for every shop until an admin switches it on.
--
--   platform_connections.close_when_offline   the switch
--   platform_connections.shop_closing         OUR closure: 'closing' is written BEFORE the platform
--                                             is asked, 'closed' once it has said yes. A process
--                                             that dies in between must not leave a shop closed
--                                             that nobody remembers
--   platform_connections.shop_closing_since   for the warning at the counter
--   delivery_shops_to_watch()                 which shops have to be looked at? Asked BEFORE row
--                                             security can be set up: two ids and nothing else
--
-- ADDITIVE (ADR-049 K3): one column with a constant default, two nullable ones, one new function.
-- An older release neither reads nor writes them; a shop that is closed by us at that moment has
-- to be opened by hand (deploy.md §22.9).
-- LOCKS: ACCESS EXCLUSIVE on platform_connections for a change of the catalogue only; the table
-- has one row per shop.

SET LOCAL lock_timeout = '3s';

ALTER TABLE public.platform_connections
  ADD COLUMN IF NOT EXISTS close_when_offline BOOLEAN     NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS shop_closing       TEXT        NULL,
  ADD COLUMN IF NOT EXISTS shop_closing_since TIMESTAMPTZ NULL;
ALTER TABLE public.platform_connections
  DROP CONSTRAINT IF EXISTS platform_connections_shop_closing_check,
  ADD CONSTRAINT platform_connections_shop_closing_check
    -- Never NULL as a whole: a CHECK that is NULL lets the row through.
    CHECK ((shop_closing IS NULL) = (shop_closing_since IS NULL)
           AND (shop_closing IS NULL OR shop_closing IN ('closing', 'closed')));
GRANT UPDATE (close_when_offline, shop_closing, shop_closing_since) ON public.platform_connections TO app_tenant;
GRANT SELECT (close_when_offline, shop_closing, shop_closing_since) ON public.platform_connections TO ops_readonly;
COMMENT ON COLUMN public.platform_connections.close_when_offline IS
  'ADR-067 Amd10: yazıcı bağlantısı koparsa dükkân platformda kapatılsın mı? Yalnız yönetici açar.';
COMMENT ON COLUMN public.platform_connections.shop_closing IS
  'ADR-067 Amd10: dükkânı BİZ kapattık (closing = istek gidiyor, closed = platform kabul etti). NULL = biz kapatmadık. Yalnız bu işaret varken açarız.';
COMMENT ON COLUMN public.platform_connections.shop_closing_since IS
  'ADR-067 Amd10: kapatma kararının anı; kasadaki uyarı gösterir.';

-- A shop we closed stays on the list whatever else is switched off meanwhile: somebody has to
-- open it again.
CREATE OR REPLACE FUNCTION public.delivery_shops_to_watch()
RETURNS TABLE (tenant_id uuid, connection_id uuid)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
  SELECT c.tenant_id, c.id
    FROM public.platform_connections c
    JOIN public.tenants t ON t.id = c.tenant_id AND t.deleted_at IS NULL
   WHERE c.shop_closing IS NOT NULL
      OR (c.close_when_offline AND c.status = 'active' AND c.verified_at IS NOT NULL)
$fn$;

REVOKE ALL ON FUNCTION public.delivery_shops_to_watch() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.delivery_shops_to_watch() TO app_tenant;
COMMENT ON FUNCTION public.delivery_shops_to_watch() IS
  'ADR-067 Amd10: yazıcı bağlantısı izlenecek dükkânlar. Yalnız iki kimlik. SECURITY DEFINER, EXECUTE yalnız app_tenant.';

-- === In-file verification (pattern of 094) ===
DO $$
DECLARE
  fn    CONSTANT REGPROCEDURE := 'public.delivery_shops_to_watch()'::regprocedure;
  r     TEXT;
  ihlal TEXT[] := ARRAY[]::TEXT[];
BEGIN
  IF (SELECT NOT p.prosecdef OR p.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, public, pg_temp']
        FROM pg_proc p WHERE p.oid = fn) THEN
    ihlal := ihlal || format('%s SECURITY DEFINER değil ya da search_path sabit değil', fn);
  END IF;
  -- An owner that row security applies to would see nothing, without an error.
  IF NOT (SELECT o.rolsuper OR o.rolbypassrls FROM pg_proc p JOIN pg_roles o ON o.oid = p.proowner WHERE p.oid = fn) THEN
    ihlal := ihlal || format('%s sahibi satır güvenliğini aşamıyor, liste hep boş döner', fn);
  END IF;
  FOREACH r IN ARRAY ARRAY['app_tenant', 'app_admin', 'app_signup', 'app_platform', 'cron_purger', 'ops_readonly', 'tenant_purger'] LOOP
    IF has_function_privilege(r, fn, 'EXECUTE') <> (r = 'app_tenant') THEN
      ihlal := ihlal || format('%s: %s EXECUTE yetkisi beklenen durumda değil', r, fn);
    END IF;
  END LOOP;
  IF cardinality(ihlal) > 0 THEN
    RAISE EXCEPTION 'ADR-067: dükkân izleme fonksiyonu beklenen durumda değil: %', array_to_string(ihlal, '; ');
  END IF;
END
$$;

RESET lock_timeout;
