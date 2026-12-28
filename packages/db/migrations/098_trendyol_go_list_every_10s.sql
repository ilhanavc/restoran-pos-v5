-- 098_trendyol_go_list_every_10s.sql
-- rollback-compat: additive
--
-- ADR-067 K7, Amendment 6 (2026-12-28) — the list of Trendyol Go is read every ten seconds
-- instead of every minute: an order has about five minutes to be accepted, and the reading
-- used up to two of them.
--
-- The loop in the API already comes round every ten seconds; only the "is it due?" of
-- delivery_poll_claim() (097) changes, 55 → 9 seconds. A hair under ten, so that a look that
-- comes early does not cost a turn. Yemeksepeti stays at five minutes.
--
-- ADDITIVE (ADR-049 K3): same name, arguments, result and rights. An older release calls it
-- in the same way and reads more often, nothing else.
-- LOCKS: none on a table.

SET LOCAL lock_timeout = '3s';

CREATE OR REPLACE FUNCTION public.delivery_poll_claim(p_platforms text[])
RETURNS TABLE (tenant_id uuid, connection_id uuid)
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
  UPDATE public.platform_connections c
     SET polled_at = now()
    FROM public.tenants t
   WHERE t.id = c.tenant_id AND t.deleted_at IS NULL
     AND c.status <> 'off'
     AND c.platform = ANY (p_platforms)
     AND (c.polled_at IS NULL
          OR c.polled_at <= now() - CASE c.platform WHEN 'trendyol_go' THEN interval '9 seconds' ELSE interval '295 seconds' END)
  RETURNING c.tenant_id, c.id
$fn$;

COMMENT ON FUNCTION public.delivery_poll_claim(text[]) IS
  'ADR-067 K7, Amd6: sırası gelen dükkânları okunmaya alır (Trendyol Go 10 saniyede bir, Yemeksepeti 5 dakikada bir). Yalnız iki kimlik döner. SECURITY DEFINER, EXECUTE yalnız app_tenant.';

-- === In-file verification ===
-- Replacing a function keeps its owner and rights; a function that was missing would have been
-- CREATED here, open to PUBLIC.
DO $$
DECLARE
  fn    CONSTANT REGPROCEDURE := 'public.delivery_poll_claim(text[])'::regprocedure;
  r     TEXT;
  ihlal TEXT[] := ARRAY[]::TEXT[];
BEGIN
  IF (SELECT NOT p.prosecdef OR p.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, public, pg_temp']
        FROM pg_proc p WHERE p.oid = fn) THEN
    ihlal := ihlal || format('%s SECURITY DEFINER değil ya da search_path sabit değil', fn);
  END IF;
  IF NOT (SELECT o.rolsuper OR o.rolbypassrls FROM pg_proc p JOIN pg_roles o ON o.oid = p.proowner WHERE p.oid = fn) THEN
    ihlal := ihlal || format('%s sahibi satır güvenliğini aşamıyor, liste hep boş döner', fn);
  END IF;
  FOREACH r IN ARRAY ARRAY['app_tenant', 'app_admin', 'app_signup', 'app_platform', 'cron_purger', 'ops_readonly', 'tenant_purger'] LOOP
    IF has_function_privilege(r, fn, 'EXECUTE') <> (r = 'app_tenant') THEN
      ihlal := ihlal || format('%s: %s EXECUTE yetkisi beklenen durumda değil', r, fn);
    END IF;
  END LOOP;
  IF cardinality(ihlal) > 0 THEN
    RAISE EXCEPTION 'ADR-067 Amd6: liste okuma fonksiyonu beklenen durumda değil: %', array_to_string(ihlal, '; ');
  END IF;
END
$$;

RESET lock_timeout;
