-- 097_delivery_missed_orders.sql
-- rollback-compat: additive
--
-- ADR-067 K7, K9, Amendment 3 (2026-12-28), PR-7 — orders and cancellations no webhook told us
-- about, and the 30-day clean-up of personal data.
--
--   platform_connections.polled_at   when this shop was last taken up for reading; set only by
--                                    delivery_poll_claim(), so two processes never read it twice
--   platform_connections.synced_at   up to when the platform's list is known here; the next look
--                                    starts there
--   platform_connections.on_since    when the shop was switched on: what was over before then is
--                                    no missed order and raises no warning
--   delivery_poll_claim(text[])      which shops are due? Asked BEFORE row security can be set
--                                    up: returns two ids and nothing else
--   platform_orders → cron_purger    empties the personal columns after 30 days (K9): reads the
--                                    age and the lines, writes only what the clean-up empties
--
-- Named `delivery_*`: functions called `platform_*` belong to the admin screen (087).
-- ADDITIVE (ADR-049 K3): three nullable columns, one new function, new column rights. No
-- released code reads or writes these tables.
-- LOCKS: both tables are empty in production.

SET LOCAL lock_timeout = '3s';

ALTER TABLE public.platform_connections
  ADD COLUMN IF NOT EXISTS polled_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS synced_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS on_since  TIMESTAMPTZ NULL;
GRANT UPDATE (synced_at, on_since) ON public.platform_connections TO app_tenant;
GRANT SELECT (polled_at, synced_at, on_since) ON public.platform_connections TO ops_readonly;
COMMENT ON COLUMN public.platform_connections.polled_at IS
  'ADR-067 K7: bu dükkânın listesi en son ne zaman okunmaya alındı. Yalnız delivery_poll_claim() yazar.';
COMMENT ON COLUMN public.platform_connections.synced_at IS
  'ADR-067 K7: platformun listesi en son hangi ana kadar okunabildi.';
COMMENT ON COLUMN public.platform_connections.on_since IS
  'ADR-067 K7: bağlantı ne zaman açıldı. Bundan önce başka yerde bitmiş sipariş kaçmış sayılmaz.';

-- One statement takes and marks: a second process waits for the row, finds it marked, and
-- goes on without it. A little under one and five minutes, so that a look every ten seconds
-- does not drift.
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
          OR c.polled_at <= now() - CASE c.platform WHEN 'trendyol_go' THEN interval '55 seconds' ELSE interval '295 seconds' END)
  RETURNING c.tenant_id, c.id
$fn$;

REVOKE ALL ON FUNCTION public.delivery_poll_claim(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.delivery_poll_claim(text[]) TO app_tenant;
COMMENT ON FUNCTION public.delivery_poll_claim(text[]) IS
  'ADR-067 K7: sırası gelen dükkânları okunmaya alır (Trendyol Go dakikada bir, Yemeksepeti 5 dakikada bir). Yalnız iki kimlik döner. SECURITY DEFINER, EXECUTE yalnız app_tenant.';

-- === The clean-up (K9) ===
-- `items` is read because the notes are emptied inside it. Name, phone and address are not
-- readable: the job never needs to see them.
GRANT SELECT (id, tenant_id, created_at, contact_purged_at, items) ON public.platform_orders TO cron_purger;
GRANT UPDATE (customer_name, customer_phone, delivery_address, delivery_directions, customer_note,
              callback_urls, items, contact_purged_at, updated_at)
  ON public.platform_orders TO cron_purger;

-- === In-file verification (pattern of 094) ===
DO $$
DECLARE
  fn    CONSTANT REGPROCEDURE := 'public.delivery_poll_claim(text[])'::regprocedure;
  r     TEXT;
  col   TEXT;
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
  IF has_column_privilege('app_tenant', 'public.platform_connections', 'polled_at', 'UPDATE') THEN
    ihlal := ihlal || 'app_tenant: platform_connections.polled_at yazabiliyor'::TEXT;
  END IF;
  FOREACH col IN ARRAY ARRAY['customer_name', 'customer_phone', 'delivery_address', 'delivery_directions', 'customer_note', 'callback_urls'] LOOP
    IF has_column_privilege('cron_purger', 'public.platform_orders', col, 'SELECT') THEN
      ihlal := ihlal || format('cron_purger: platform_orders.%s okuyabiliyor', col);
    END IF;
  END LOOP;
  FOREACH col IN ARRAY ARRAY['status', 'sale_total_cents', 'collect_cents', 'collect_type', 'platform_due_cents'] LOOP
    IF has_column_privilege('cron_purger', 'public.platform_orders', col, 'UPDATE') THEN
      ihlal := ihlal || format('cron_purger: platform_orders.%s yazabiliyor', col);
    END IF;
  END LOOP;
  IF has_table_privilege('cron_purger', 'public.platform_orders', 'DELETE') THEN
    ihlal := ihlal || 'cron_purger: platform_orders satırı silebiliyor'::TEXT;
  END IF;
  IF cardinality(ihlal) > 0 THEN
    RAISE EXCEPTION 'ADR-067: kaçan sipariş görevi beklenen durumda değil: %', array_to_string(ihlal, '; ');
  END IF;
END
$$;

RESET lock_timeout;
