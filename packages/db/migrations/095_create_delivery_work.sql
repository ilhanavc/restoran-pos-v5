-- 095_create_delivery_work.sql
-- rollback-compat: additive
--
-- ADR-067 Amendment 1 (2026-12-28), PR-4b — what the delivery worker needs.
--
--   platform_outbox.kind      + 'verify_cancel': ask the platform whether a cancellation it
--                             announced is real, before anything is cancelled here (K6.1)
--   delivery_work_tenants()   which businesses have something to do? Asked BEFORE row
--                             security can be set up, so it returns business ids and
--                             nothing else; the work itself runs under row security.
--
-- Named `delivery_*`: functions called `platform_*` belong to the admin screen (087).
-- ADDITIVE (ADR-049 K3): the CHECK only allows more, the function is new, and no released
-- code reads or writes the table.
-- LOCKS: `platform_outbox` is empty in production, so the new CHECK is validated at once.

SET LOCAL lock_timeout = '3s';

ALTER TABLE public.platform_outbox
  DROP CONSTRAINT IF EXISTS platform_outbox_kind_check,
  ADD CONSTRAINT platform_outbox_kind_check CHECK (
    kind IN ('accept', 'reject', 'prepared', 'picked_up', 'delivered', 'cancel', 'verify_cancel')
  );

-- A connection that was switched off meanwhile is NOT left out: what has been promised to
-- the platform is still finished.
CREATE OR REPLACE FUNCTION public.delivery_work_tenants()
RETURNS TABLE (tenant_id uuid)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
  SELECT w.tenant_id
    FROM (
      SELECT o.tenant_id FROM public.platform_orders o WHERE o.status = 'pending'
      UNION
      SELECT b.tenant_id FROM public.platform_outbox b WHERE b.status = 'queued' AND b.next_attempt_at <= now()
    ) w
    JOIN public.tenants t ON t.id = w.tenant_id AND t.deleted_at IS NULL
$fn$;

REVOKE ALL ON FUNCTION public.delivery_work_tenants() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.delivery_work_tenants() TO app_tenant;

COMMENT ON FUNCTION public.delivery_work_tenants() IS
  'ADR-067 Amd1: hangi işletmede cevap bekleyen platform siparişi ya da gönderilecek bildirim var? Yalnız işletme kimliği. SECURITY DEFINER, EXECUTE yalnız app_tenant.';

-- === In-file verification (pattern of 094) ===
DO $$
DECLARE
  fn    CONSTANT REGPROCEDURE := 'public.delivery_work_tenants()'::regprocedure;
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
    RAISE EXCEPTION 'ADR-067: arama fonksiyonu beklenen durumda değil: %', array_to_string(ihlal, '; ');
  END IF;
END
$$;

RESET lock_timeout;
