-- 102_pause_shop_and_products.sql
-- rollback-compat: additive
--
-- ADR-067 Amendment 11 (2027-01-02) — a dish has run out, or the kitchen needs a break: the
-- counter closes the product or the whole shop on the platform from here.
--
--   platform_closed_products                a product WE closed there. Written BEFORE the platform is
--                                           asked. `reopen_at` NULL = until somebody opens it
--   platform_connections.shop_paused_until  the shop has a break until then; the guard of 101 closes
--                                           and opens it. Left in the past = the break is over
--   delivery_shops_to_watch()               now also returns the shops that have a break
--   delivery_products_to_reopen()           which shops have a product whose time has come? Asked
--                                           BEFORE row security can be set up: two ids, nothing else
--
-- ADDITIVE (ADR-049 K3): one new table, one nullable column, one new function, one function that
-- returns more rows. An older release reads none of it: products closed by us at that moment have
-- to be opened by hand, and a break ends early if its guard (101) is there, or not at all without
-- it (deploy.md §22.10).
-- LOCKS: ACCESS EXCLUSIVE on platform_connections for a change of the catalogue only; the table
-- has one row per shop. The foreign keys take SHARE ROW EXCLUSIVE on tenants, users and
-- platform_connections for a moment; the new table is empty.

SET LOCAL lock_timeout = '3s';

CREATE TABLE IF NOT EXISTS public.platform_closed_products (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID        NOT NULL REFERENCES public.tenants(id),
  connection_id       UUID        NOT NULL,
  external_product_id TEXT        NOT NULL
    CONSTRAINT platform_closed_products_external_length CHECK (char_length(external_product_id) BETWEEN 1 AND 255),
  reopen_at           TIMESTAMPTZ NULL,
  closed_by_user_id   UUID        NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT platform_closed_products_connection_external_key UNIQUE (connection_id, external_product_id),
  CONSTRAINT platform_closed_products_connection_fkey
    FOREIGN KEY (connection_id, tenant_id) REFERENCES public.platform_connections (id, tenant_id),
  CONSTRAINT platform_closed_products_closed_by_fkey
    FOREIGN KEY (closed_by_user_id, tenant_id) REFERENCES public.users (id, tenant_id)
    ON DELETE SET NULL (closed_by_user_id)
);
CREATE INDEX IF NOT EXISTS platform_closed_products_reopen_idx
  ON public.platform_closed_products (reopen_at) WHERE reopen_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS platform_closed_products_closed_by_idx
  ON public.platform_closed_products (closed_by_user_id, tenant_id) WHERE closed_by_user_id IS NOT NULL;

ALTER TABLE public.platform_connections
  ADD COLUMN IF NOT EXISTS shop_paused_until TIMESTAMPTZ NULL;
GRANT UPDATE (shop_paused_until) ON public.platform_connections TO app_tenant;
GRANT SELECT (shop_paused_until) ON public.platform_connections TO ops_readonly;

-- === Row security, one policy per command (ADR-041; pattern of 093) ===
DO $$
DECLARE
  t    CONSTANT TEXT := 'platform_closed_products';
  expr CONSTANT TEXT := '(tenant_id = nullif(current_setting(''app.current_tenant_id'', true), '''')::uuid)';
BEGIN
  EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
  EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', t);
  EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_tenant_select', t);
  EXECUTE format('CREATE POLICY %I ON public.%I FOR SELECT USING %s', t || '_tenant_select', t, expr);
  EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_tenant_insert', t);
  EXECUTE format('CREATE POLICY %I ON public.%I FOR INSERT WITH CHECK %s', t || '_tenant_insert', t, expr);
  EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_tenant_update', t);
  EXECUTE format('CREATE POLICY %I ON public.%I FOR UPDATE USING %s WITH CHECK %s', t || '_tenant_update', t, expr, expr);
  EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_tenant_delete', t);
  EXECUTE format('CREATE POLICY %I ON public.%I FOR DELETE USING %s', t || '_tenant_delete', t, expr);

  EXECUTE format('REVOKE ALL ON public.%I FROM app_tenant, app_admin, app_signup, app_platform, cron_purger, ops_readonly, tenant_purger', t);
  EXECUTE format('GRANT SELECT, INSERT, DELETE ON public.%I TO app_tenant', t);
  EXECUTE format('GRANT SELECT, DELETE ON public.%I TO tenant_purger', t);

  EXECUTE format('DROP TRIGGER IF EXISTS %I ON public.%I', t || '_set_updated_at', t);
  EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.set_updated_at()', t || '_set_updated_at', t);
END
$$;
GRANT UPDATE (reopen_at, closed_by_user_id, updated_at) ON public.platform_closed_products TO app_tenant;
GRANT SELECT (id, tenant_id, connection_id, external_product_id, reopen_at, closed_by_user_id, created_at, updated_at)
  ON public.platform_closed_products TO ops_readonly;

COMMENT ON TABLE public.platform_closed_products IS
  'ADR-067 Amd11: platformda BİZİM satışa kapattığımız ürünler. Satır istekten önce yazılır; yalnız satırı olan ürün kendiliğinden açılır.';
COMMENT ON COLUMN public.platform_closed_products.reopen_at IS
  'ADR-067 Amd11: kendiliğinden satışa açılacağı an. NULL = biri açana kadar kapalı.';
COMMENT ON COLUMN public.platform_connections.shop_paused_until IS
  'ADR-067 Amd11: dükkâna bu ana kadar ara verildi. Geçmişte kalan değer = ara bitti.';

-- A shop we closed stays on the list whatever else is switched off meanwhile (101).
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
      OR (c.status = 'active' AND c.verified_at IS NOT NULL
          AND (c.close_when_offline OR c.shop_paused_until > now()))
$fn$;

CREATE OR REPLACE FUNCTION public.delivery_products_to_reopen()
RETURNS TABLE (tenant_id uuid, connection_id uuid)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
  SELECT DISTINCT p.tenant_id, p.connection_id
    FROM public.platform_closed_products p
    JOIN public.tenants t ON t.id = p.tenant_id AND t.deleted_at IS NULL
   WHERE p.reopen_at <= now()
$fn$;

REVOKE ALL ON FUNCTION public.delivery_products_to_reopen() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.delivery_products_to_reopen() TO app_tenant;
COMMENT ON FUNCTION public.delivery_shops_to_watch() IS
  'ADR-067 Amd10 + Amd11: yazıcı bağlantısı izlenecek ya da ara verilmiş dükkânlar. Yalnız iki kimlik. SECURITY DEFINER, EXECUTE yalnız app_tenant.';
COMMENT ON FUNCTION public.delivery_products_to_reopen() IS
  'ADR-067 Amd11: açılma zamanı gelmiş ürünü olan dükkânlar. Yalnız iki kimlik. SECURITY DEFINER, EXECUTE yalnız app_tenant.';

-- === The deletion list (ADR-066 K5) — same as TENANT_PURGE_ORDER in the registry ===
CREATE OR REPLACE FUNCTION public.tenant_purge_tables()
RETURNS text[]
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT ARRAY[
    'tenant_exports', 'trusted_devices', 'login_challenges', 'account_link_tokens', 'refresh_tokens',
    'print_jobs', 'call_logs', 'caller_bridge_keys', 'agents', 'agent_registration_keys',
    'refunds', 'payment_items', 'payments', 'order_item_attributes', 'order_items',
    'order_item_batches', 'orders', 'order_no_counters',
    'platform_outbox', 'platform_orders', 'platform_product_links', 'platform_closed_products', 'platform_connections',
    'customer_phones', 'customer_addresses', 'customers',
    'product_attribute_groups', 'category_attribute_groups', 'product_variants', 'products',
    'attribute_options', 'attribute_groups', 'categories', 'tables', 'areas',
    'audit_logs', 'users', 'tenant_settings'
  ]::text[]
$fn$;

-- === In-file verification (pattern of 093 and 101) ===
DO $$
DECLARE
  fn    REGPROCEDURE;
  r     TEXT;
  p     TEXT;
  want  TEXT[];
  ihlal TEXT[] := ARRAY[]::TEXT[];
BEGIN
  FOREACH fn IN ARRAY ARRAY['public.delivery_shops_to_watch()'::regprocedure, 'public.delivery_products_to_reopen()'::regprocedure] LOOP
    IF (SELECT NOT f.prosecdef OR f.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, public, pg_temp']
          FROM pg_proc f WHERE f.oid = fn) THEN
      ihlal := ihlal || format('%s SECURITY DEFINER değil ya da search_path sabit değil', fn);
    END IF;
    IF NOT (SELECT o.rolsuper OR o.rolbypassrls FROM pg_proc f JOIN pg_roles o ON o.oid = f.proowner WHERE f.oid = fn) THEN
      ihlal := ihlal || format('%s sahibi satır güvenliğini aşamıyor, liste hep boş döner', fn);
    END IF;
    FOREACH r IN ARRAY ARRAY['app_tenant', 'app_admin', 'app_signup', 'app_platform', 'cron_purger', 'ops_readonly', 'tenant_purger'] LOOP
      IF has_function_privilege(r, fn, 'EXECUTE') <> (r = 'app_tenant') THEN
        ihlal := ihlal || format('%s: %s EXECUTE yetkisi beklenen durumda değil', r, fn);
      END IF;
    END LOOP;
  END LOOP;
  FOREACH r IN ARRAY ARRAY['app_tenant', 'app_admin', 'app_signup', 'app_platform', 'cron_purger', 'ops_readonly', 'tenant_purger'] LOOP
    want := CASE r WHEN 'app_tenant' THEN ARRAY['SELECT', 'INSERT', 'DELETE'] WHEN 'tenant_purger' THEN ARRAY['SELECT', 'DELETE'] ELSE ARRAY[]::TEXT[] END;
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'] LOOP
      IF has_table_privilege(r, 'public.platform_closed_products', p) <> (p = ANY (want)) THEN
        ihlal := ihlal || format('%s: platform_closed_products üzerinde %s yetkisi beklenen durumda değil', r, p);
      END IF;
    END LOOP;
  END LOOP;
  IF NOT ('platform_closed_products' = ANY (public.tenant_purge_tables())) THEN
    ihlal := ihlal || 'silme listesinde platform_closed_products yok'::TEXT;
  END IF;
  IF cardinality(ihlal) > 0 THEN
    RAISE EXCEPTION 'ADR-067: 102 beklenen durumda değil: %', array_to_string(ihlal, '; ');
  END IF;
END
$$;

RESET lock_timeout;
