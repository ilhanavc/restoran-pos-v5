-- 091_create_tenant_purge.sql
-- rollback-compat: additive
--
-- ADR-066 K8 "Migration C" (Accepted 2026-12-26), PR-6 — the functions that close a
-- locked business and delete its data. Nothing calls them until the nightly job is
-- switched on by TENANT_DATA_RETENTION_DAYS, and they refuse everything that was not
-- warned twice, approved by the owner and past its date.
--
-- 🔑 WHY A ROLE OF ITS OWN (K4): `tenant_purge_close` and `tenant_purge_run` belong to
-- `tenant_purger`, which can NOT bypass RLS. With the context set to one business, a
-- DELETE whose WHERE is wrong or missing still sees that business only. This is the
-- opposite of `lock_subscription()`, whose owner has to bypass RLS. The functions refuse
-- to run under any other owner.
--
--   tenant_purge_close(uuid, int)    approved → closed: deleted_at, sessions gone
--   tenant_purge_run(uuid, int)      closed for 24 h → deleted, ONE transaction
--   tenant_purge_preview(uuid)       counts only; owner `migrator`, called by the ops script
--   tenant_purge_check(…)            the conditions both functions measure themselves
--   tenant_purge_tables() / tenant_purge_kept_events()   the two lists, compared by CI with
--                                    `tenant-data-registry.ts` (K7 test 4)
--
-- ⚠️ ONE-TIME STEP BEFORE THIS MIGRATION IN PRODUCTION, as superuser (deploy.md §6):
--      GRANT USAGE, CREATE ON SCHEMA public TO migrator WITH GRANT OPTION;
--   A new function owner needs CREATE on the schema for the moment of the transfer, and
--   `migrator` was given it without the right to pass it on (000). Checked first below.
--
-- A LATER migration that replaces one of the two functions follows the same pattern:
--   GRANT CREATE → SET LOCAL ROLE tenant_purger → replace → RESET ROLE → REVOKE CREATE.
--
-- LOCKS: two indexes on `orders` and `order_item_batches` stop writes while they are
-- built (small tables, milliseconds) → release at night. New policies take a short
-- ACCESS EXCLUSIVE on five tables. lock_timeout; RESET at the end (lesson of 068).
-- Older releases: the policies are for `tenant_purger` only; no row changes for them.
-- No down file (ADR-049 K3). Deleted data comes back only from a backup.

SET LOCAL lock_timeout = '3s';

DO $$
BEGIN
  IF NOT has_schema_privilege(current_user, 'public', 'CREATE WITH GRANT OPTION') THEN
    RAISE EXCEPTION '091: % şema yetkisini devredemiyor. Önce süper kullanıcıyla bir kez: GRANT USAGE, CREATE ON SCHEMA public TO migrator WITH GRANT OPTION (deploy.md §6)', current_user;
  END IF;
END
$$;

-- === Role — no login, no password, so nothing to rotate ===
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'tenant_purger') THEN
    CREATE ROLE tenant_purger NOLOGIN NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
-- SET: needed to hand the functions over. No INHERIT: `migrator` gains nothing by it.
-- Skipped when it is there already: on a rebuilt server the roles come from a superuser,
-- and only who made a role may grant it.
DO $$ BEGIN
  IF NOT pg_has_role('migrator', 'tenant_purger', 'SET') THEN
    GRANT tenant_purger TO migrator WITH SET TRUE, INHERIT FALSE;
  END IF;
EXCEPTION WHEN insufficient_privilege THEN
  RAISE EXCEPTION '091: tenant_purger rolü önceden var ama % onu devralamıyor. Önce süper kullanıcıyla: GRANT tenant_purger TO migrator WITH SET TRUE, INHERIT FALSE (deploy.md §6)', current_user;
END $$;
GRANT USAGE ON SCHEMA public TO tenant_purger;

-- === Indexes: a deleted order looks for its children (K4 "İndeks şartı") ===
CREATE INDEX IF NOT EXISTS orders_merged_into_idx
  ON public.orders (merged_into_order_id, tenant_id) WHERE merged_into_order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS order_item_batches_order_idx
  ON public.order_item_batches (order_id, tenant_id);

-- === The two lists ===
-- Order = child before parent (K5); same as TENANT_PURGE_ORDER in the registry.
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
    'customer_phones', 'customer_addresses', 'customers',
    'product_attribute_groups', 'category_attribute_groups', 'product_variants', 'products',
    'attribute_options', 'attribute_groups', 'categories', 'tables', 'areas',
    'audit_logs', 'users', 'tenant_settings'
  ]::text[]
$fn$;

-- Payment, export and deletion evidence (Amendment 1); everything else goes.
CREATE OR REPLACE FUNCTION public.tenant_purge_kept_events()
RETURNS text[]
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT ARRAY[
    'subscription.created', 'subscription.trial_extended', 'subscription.payment_recorded',
    'subscription.locked', 'subscription.unlocked', 'subscription.complimentary_set',
    'tenant.export_requested', 'tenant.export_downloaded',
    'tenant.closure_confirmed', 'tenant.closure_cancelled', 'tenant.closure_held',
    'tenant.closure_notice_recorded', 'tenant.closed', 'tenant.purged'
  ]::text[]
$fn$;

-- === tenant_purge_context — is this really one business, seen through RLS? (K4) ===
-- An empty or foreign context raises no error by itself: the policies would show 0 rows,
-- the deletion would delete nothing and the final check would find nothing.
CREATE OR REPLACE FUNCTION public.tenant_purge_context(p_tenant_id uuid)
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  IF p_tenant_id IS NULL OR current_setting('app.current_tenant_id', true) IS DISTINCT FROM p_tenant_id::text THEN
    RAISE EXCEPTION 'tenant_purge: bağlam hedef işletmeye eşit değil, hiçbir şey silinmedi (ADR-066 K4)'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  IF current_user <> 'tenant_purger' OR EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = current_user AND (r.rolbypassrls OR r.rolsuper)
  ) THEN
    RAISE EXCEPTION 'tenant_purge: fonksiyonun sahibi tenant_purger olmalı ve RLS''i aşamamalı (şu an %), hiçbir şey silinmedi (ADR-066 K4)', current_user
      USING ERRCODE = 'insufficient_privilege';
  END IF;
END;
$fn$;

-- === tenant_purge_check — every condition, measured again at the last moment (K6) ===
-- The subscription row is locked FIRST and everything else is read after it (K6): a
-- payment that is being written goes before this, one that comes later is refused because
-- the business is closed. Returns the lock period.
CREATE OR REPLACE FUNCTION public.tenant_purge_check(p_tenant_id uuid, p_retention_days integer, p_closed boolean)
RETURNS timestamptz
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  v_status    text;
  v_locked_at timestamptz;
  v_deleted   timestamptz;
  c           public.tenant_closures%ROWTYPE;
  v_problem   text;
BEGIN
  IF p_retention_days IS NULL OR p_retention_days NOT BETWEEN 30 AND 3650 THEN
    RAISE EXCEPTION 'tenant_purge: saklama süresi 30 ile 3650 gün arasında olmalı (ADR-066 K1.2)'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  SELECT s.status, s.locked_at INTO v_status, v_locked_at
    FROM public.tenant_subscriptions s
   WHERE s.tenant_id = p_tenant_id
   FOR UPDATE;
  SELECT t.deleted_at INTO v_deleted
    FROM public.tenants t
   WHERE t.id = p_tenant_id
   FOR UPDATE;
  -- An earlier lock has another `locked_at`: its warnings and approval do not count (K1.5).
  SELECT x.* INTO c
    FROM public.tenant_closures x
   WHERE x.tenant_id = p_tenant_id AND x.locked_at = v_locked_at
   FOR UPDATE;

  v_problem := CASE
    WHEN EXISTS (SELECT 1 FROM public.protected_tenants p WHERE p.tenant_id = p_tenant_id) THEN 'korunan işletme'
    WHEN v_status IS DISTINCT FROM 'locked' THEN 'işletme kilitli değil'
    WHEN c.tenant_id IS NULL THEN 'bu kilit dönemi için kapanış kaydı yok'
    WHEN c.purged_at IS NOT NULL THEN 'işletme zaten silinmiş'
    WHEN c.notice_30_sent_at IS NULL OR c.notice_7_sent_at IS NULL OR c.purge_due_at IS NULL THEN 'iki uyarı tamamlanmamış'
    WHEN c.confirmed_at IS NULL THEN 'onay yok'
    WHEN c.held_at IS NOT NULL THEN 'işletme bekletiliyor'
    -- A setting made longer since then counts (K1.4).
    WHEN now() < greatest(c.purge_due_at,
                          v_locked_at + make_interval(hours => p_retention_days * 24),
                          c.notice_30_sent_at + interval '720 hours',
                          c.notice_7_sent_at + interval '168 hours') THEN 'silme tarihi gelmemiş'
    WHEN NOT p_closed AND (v_deleted IS NOT NULL OR c.closed_at IS NOT NULL) THEN 'işletme zaten kapanmış'
    WHEN p_closed AND (v_deleted IS NULL OR c.closed_at IS NULL) THEN 'işletme kapanmamış'
    WHEN p_closed AND now() < c.closed_at + interval '24 hours' THEN 'kapanıştan beri 24 saat geçmemiş'
    -- A locked business cannot open an order; one that did is alive and the lock is wrong.
    WHEN EXISTS (
      SELECT 1 FROM public.orders o
       WHERE o.tenant_id = p_tenant_id AND o.created_at > v_locked_at + interval '24 hours'
    ) THEN 'kilitten sonra açılmış sipariş var, işletme yaşıyor'
  END;
  IF v_problem IS NOT NULL THEN
    RAISE EXCEPTION 'tenant_purge: %, hiçbir şey yapılmadı (ADR-066 K6)', v_problem
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  RETURN v_locked_at;
END;
$fn$;

-- === tenant_purge_close — 3 → 4 (K1) ===
CREATE OR REPLACE FUNCTION public.tenant_purge_close(p_tenant_id uuid, p_retention_days integer)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  v_locked_at timestamptz;
  v_table     text;
  v_rows      bigint;
  v_foreign   bigint;
BEGIN
  PERFORM set_config('app.current_tenant_id', coalesce(p_tenant_id::text, ''), true);
  PERFORM public.tenant_purge_context(p_tenant_id);
  v_locked_at := public.tenant_purge_check(p_tenant_id, p_retention_days, false);

  WITH d AS (UPDATE public.tenants SET deleted_at = now() WHERE id = p_tenant_id RETURNING id)
  SELECT count(*), count(*) FILTER (WHERE id IS DISTINCT FROM p_tenant_id) INTO v_rows, v_foreign FROM d;
  IF v_foreign > 0 OR v_rows <> 1 THEN
    RAISE EXCEPTION 'tenant_purge: tenants içinde başka işletmenin satırı ya da beklenmeyen sayı (%)', v_rows;
  END IF;
  WITH d AS (
    UPDATE public.tenant_closures SET closed_at = now()
     WHERE tenant_id = p_tenant_id AND locked_at = v_locked_at RETURNING tenant_id
  )
  SELECT count(*), count(*) FILTER (WHERE tenant_id IS DISTINCT FROM p_tenant_id) INTO v_rows, v_foreign FROM d;
  IF v_foreign > 0 OR v_rows <> 1 THEN
    RAISE EXCEPTION 'tenant_purge: tenant_closures içinde başka işletmenin satırı ya da beklenmeyen sayı (%)', v_rows;
  END IF;

  -- Nobody stays signed in; an access token lives 30 minutes at most.
  FOREACH v_table IN ARRAY ARRAY['trusted_devices', 'login_challenges', 'account_link_tokens', 'refresh_tokens'] LOOP
    EXECUTE format(
      'WITH d AS (DELETE FROM public.%I WHERE tenant_id = $1 RETURNING tenant_id)
       SELECT count(*), count(*) FILTER (WHERE tenant_id IS DISTINCT FROM $1) FROM d', v_table)
      INTO v_rows, v_foreign USING p_tenant_id;
    IF v_foreign > 0 THEN
      RAISE EXCEPTION 'tenant_purge: % içinde başka işletmenin satırı', v_table;
    END IF;
  END LOOP;

  INSERT INTO public.audit_logs (id, tenant_id, event_type, entity_type, entity_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'tenant.closed', 'tenant', p_tenant_id, '{}'::jsonb);
  PERFORM set_config('app.current_tenant_id', '', true);
END;
$fn$;

-- === tenant_purge_run — 4 → 5 (K4, K5): everything in one transaction ===
-- Any deviation raises, and the whole deletion never happened. Returns rows per table.
CREATE OR REPLACE FUNCTION public.tenant_purge_run(p_tenant_id uuid, p_retention_days integer)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  v_kept      CONSTANT text[] := public.tenant_purge_kept_events();
  -- Rows that stay by themselves; every other table bound to a business must be on the
  -- list of deletions, or the function refuses (K6 "Bitiş kontrolü").
  v_untouched CONSTANT text[] := ARRAY[
    'platform_events', 'tenant_closures', 'protected_tenants', 'tenant_subscriptions',
    'legal_acceptances', 'email_deliveries', 'signup_fingerprints', 'signup_invites'
  ];
  v_locked_at timestamptz;
  v_table     text;
  v_where     text;
  v_expected  jsonb := '{}'::jsonb;
  v_counts    jsonb := '{}'::jsonb;
  v_rows      bigint;
  v_foreign   bigint;
  v_total     bigint := 0;
BEGIN
  PERFORM set_config('app.current_tenant_id', coalesce(p_tenant_id::text, ''), true);
  PERFORM public.tenant_purge_context(p_tenant_id);
  v_locked_at := public.tenant_purge_check(p_tenant_id, p_retention_days, true);

  FOREACH v_table IN ARRAY public.tenant_purge_tables() LOOP
    v_where := CASE v_table WHEN 'audit_logs' THEN ' AND NOT (event_type = ANY ($2))' ELSE '' END;
    EXECUTE format('SELECT count(*) FROM public.%I WHERE tenant_id = $1', v_table) || v_where
      INTO v_rows USING p_tenant_id, v_kept;
    v_expected := v_expected || jsonb_build_object(v_table, v_rows);
  END LOOP;

  -- The evidence stays without the person (K5); `actor_user_id` empties with the user.
  WITH d AS (
    UPDATE public.audit_logs SET actor = '{}'::jsonb
     WHERE tenant_id = p_tenant_id AND event_type = ANY (v_kept) AND actor <> '{}'::jsonb RETURNING tenant_id
  )
  SELECT count(*) FILTER (WHERE tenant_id IS DISTINCT FROM p_tenant_id) INTO v_foreign FROM d;
  IF v_foreign > 0 THEN
    RAISE EXCEPTION 'tenant_purge: audit_logs içinde başka işletmenin satırı';
  END IF;

  FOREACH v_table IN ARRAY public.tenant_purge_tables() LOOP
    v_where := CASE v_table WHEN 'audit_logs' THEN ' AND NOT (event_type = ANY ($2))' ELSE '' END;
    EXECUTE format(
      'WITH d AS (DELETE FROM public.%I WHERE tenant_id = $1%s RETURNING tenant_id)
       SELECT count(*), count(*) FILTER (WHERE tenant_id IS DISTINCT FROM $1) FROM d', v_table, v_where)
      INTO v_rows, v_foreign USING p_tenant_id, v_kept;
    IF v_foreign > 0 THEN
      RAISE EXCEPTION 'tenant_purge: % içinde başka işletmenin satırı', v_table;
    END IF;
    IF v_rows <> (v_expected ->> v_table)::bigint THEN
      RAISE EXCEPTION 'tenant_purge: % içinde % satır bekleniyordu, % silindi', v_table, v_expected ->> v_table, v_rows;
    END IF;
    v_counts := v_counts || jsonb_build_object(v_table, v_rows);
    v_total := v_total + v_rows;
  END LOOP;
  -- Every business has exactly one: 0 would mean that RLS hid everything.
  IF (v_counts ->> 'tenant_settings')::bigint <> 1 THEN
    RAISE EXCEPTION 'tenant_purge: tenant_settings 1 satır olmalıydı, % silindi', v_counts ->> 'tenant_settings';
  END IF;

  WITH d AS (
    UPDATE public.tenants
       SET name = 'Silinmiş işletme', slug = 'silinmis-' || right(p_tenant_id::text, 12)
     WHERE id = p_tenant_id RETURNING id
  )
  SELECT count(*), count(*) FILTER (WHERE id IS DISTINCT FROM p_tenant_id) INTO v_rows, v_foreign FROM d;
  IF v_foreign > 0 OR v_rows <> 1 THEN
    RAISE EXCEPTION 'tenant_purge: tenants içinde başka işletmenin satırı ya da beklenmeyen sayı (%)', v_rows;
  END IF;
  WITH d AS (
    UPDATE public.tenant_closures SET purged_at = now(), purged_counts = v_counts
     WHERE tenant_id = p_tenant_id AND locked_at = v_locked_at RETURNING tenant_id
  )
  SELECT count(*), count(*) FILTER (WHERE tenant_id IS DISTINCT FROM p_tenant_id) INTO v_rows, v_foreign FROM d;
  IF v_foreign > 0 OR v_rows <> 1 THEN
    RAISE EXCEPTION 'tenant_purge: tenant_closures içinde başka işletmenin satırı ya da beklenmeyen sayı (%)', v_rows;
  END IF;
  INSERT INTO public.audit_logs (id, tenant_id, event_type, entity_type, entity_id, payload)
  VALUES (gen_random_uuid(), p_tenant_id, 'tenant.purged', 'tenant', p_tenant_id, jsonb_build_object('row_count', v_total));

  -- Final check over the CATALOG, not over the list: a table nobody decided about stops
  -- the deletion, and so does a row that should not have survived.
  PERFORM public.tenant_purge_context(p_tenant_id);
  FOR v_table IN
    SELECT k.relname FROM pg_catalog.pg_class k
     WHERE k.relnamespace = 'public'::regnamespace AND k.relkind IN ('r', 'p') AND NOT k.relispartition
       AND EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a
                    WHERE a.attrelid = k.oid AND a.attnum > 0 AND NOT a.attisdropped AND a.attname ~ '(^|_)tenant_id$')
  LOOP
    CONTINUE WHEN v_table = ANY (v_untouched);
    IF NOT v_table = ANY (public.tenant_purge_tables()) THEN
      RAISE EXCEPTION 'tenant_purge: % tablosu silme listesinde yok, hiçbir şey silinmedi (ADR-066 K7)', v_table;
    END IF;
    v_where := CASE v_table
      WHEN 'audit_logs' THEN ' AND NOT (event_type = ANY ($2) AND actor = ''{}''::jsonb AND actor_user_id IS NULL)'
      ELSE '' END;
    EXECUTE format('SELECT count(*) FROM public.%I WHERE tenant_id = $1', v_table) || v_where
      INTO v_rows USING p_tenant_id, v_kept;
    IF v_rows <> 0 THEN
      RAISE EXCEPTION 'tenant_purge: % içinde % satır kaldı, hiçbir şey silinmedi (ADR-066 K6)', v_table, v_rows;
    END IF;
  END LOOP;
  IF NOT EXISTS (
    SELECT 1 FROM public.tenants t
     WHERE t.id = p_tenant_id AND t.name = 'Silinmiş işletme'
       AND t.slug = 'silinmis-' || right(t.id::text, 12) AND t.deleted_at IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'tenant_purge: tenants satırı beklenen durumda değil';
  END IF;

  PERFORM set_config('app.current_tenant_id', '', true);
  RETURN v_counts;
END;
$fn$;

-- === tenant_purge_preview — counts, never contents (the one exception to ADR-046 K7) ===
CREATE OR REPLACE FUNCTION public.tenant_purge_preview(p_tenant_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  v_kept    CONSTANT text[] := public.tenant_purge_kept_events();
  v_table   text;
  v_deleted jsonb := '{}'::jsonb;
  v_total   bigint := 0;
  v_rows    bigint;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = current_user AND (r.rolbypassrls OR r.rolsuper)
  ) THEN
    RAISE EXCEPTION 'tenant_purge_preview: fonksiyon sahibi (%) RLS''i aşamıyor, sayım eksik olurdu', current_user;
  END IF;
  FOREACH v_table IN ARRAY public.tenant_purge_tables() LOOP
    EXECUTE format('SELECT count(*) FROM public.%I WHERE tenant_id = $1', v_table)
      || CASE v_table WHEN 'audit_logs' THEN ' AND NOT (event_type = ANY ($2))' ELSE '' END
      INTO v_rows USING p_tenant_id, v_kept;
    v_deleted := v_deleted || jsonb_build_object(v_table, v_rows);
    v_total := v_total + v_rows;
  END LOOP;
  RETURN jsonb_build_object(
    'deleted', v_deleted,
    'total', v_total,
    'kept_audit_rows', (SELECT count(*) FROM public.audit_logs a WHERE a.tenant_id = p_tenant_id AND a.event_type = ANY (v_kept)),
    'last_order_at', (SELECT max(o.created_at) FROM public.orders o WHERE o.tenant_id = p_tenant_id),
    'last_download_at', (SELECT max(a.created_at) FROM public.audit_logs a
                          WHERE a.tenant_id = p_tenant_id AND a.event_type = 'tenant.export_downloaded')
  );
END;
$fn$;

-- === What `tenant_purger` may do — this and nothing else (K4) ===
DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY public.tenant_purge_tables() LOOP
    EXECUTE format('REVOKE ALL ON public.%I FROM tenant_purger', t);
    EXECUTE format('GRANT SELECT, DELETE ON public.%I TO tenant_purger', t);
  END LOOP;
  -- These five have no DELETE policy on purpose; it is opened for this role alone.
  -- `audit_logs` LAST: the application writes the other four first and the audit row after
  -- them, and the opposite order here could end in a deadlock with a live request.
  FOREACH t IN ARRAY ARRAY['refunds', 'agent_registration_keys', 'caller_bridge_keys', 'tenant_exports', 'audit_logs'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_tenant_purge', t);
    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR DELETE TO tenant_purger
         USING (tenant_id = nullif(current_setting(''app.current_tenant_id'', true), '''')::uuid)', t || '_tenant_purge', t);
  END LOOP;
END
$$;
DROP POLICY IF EXISTS audit_logs_tenant_purge_actor ON public.audit_logs;
CREATE POLICY audit_logs_tenant_purge_actor ON public.audit_logs
  FOR UPDATE TO tenant_purger
  USING (tenant_id = nullif(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.current_tenant_id', true), '')::uuid);
GRANT INSERT, UPDATE (actor) ON public.audit_logs TO tenant_purger;

REVOKE ALL ON public.tenants, public.tenant_closures, public.tenant_subscriptions, public.protected_tenants FROM tenant_purger;
GRANT SELECT, UPDATE (name, slug, deleted_at) ON public.tenants TO tenant_purger;
-- Not the columns of the approval.
GRANT SELECT, UPDATE (closed_at, purged_at, purged_counts) ON public.tenant_closures TO tenant_purger;
-- Never written: FOR UPDATE asks for UPDATE on some column, this is the most harmless.
GRANT SELECT, UPDATE (updated_at) ON public.tenant_subscriptions TO tenant_purger;
GRANT SELECT ON public.protected_tenants TO tenant_purger;

-- EXECUTE is settled before the hand-over: afterwards only the new owner could do it.
REVOKE EXECUTE ON FUNCTION
  public.tenant_purge_tables(), public.tenant_purge_kept_events(), public.tenant_purge_context(uuid),
  public.tenant_purge_check(uuid, integer, boolean), public.tenant_purge_close(uuid, integer),
  public.tenant_purge_run(uuid, integer), public.tenant_purge_preview(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  public.tenant_purge_tables(), public.tenant_purge_kept_events(), public.tenant_purge_context(uuid),
  public.tenant_purge_check(uuid, integer, boolean) TO tenant_purger;
GRANT EXECUTE ON FUNCTION public.tenant_purge_close(uuid, integer), public.tenant_purge_run(uuid, integer) TO cron_purger;

COMMENT ON FUNCTION public.tenant_purge_close(uuid, integer) IS
  'ADR-066 K1/K4: onaylanmış ve günü gelmiş kilitli işletmeyi kapatır (deleted_at, oturumlar). Sahibi RLS''i aşamayan tenant_purger; EXECUTE yalnız cron_purger.';
COMMENT ON FUNCTION public.tenant_purge_run(uuid, integer) IS
  'ADR-066 K4/K5: kapanışından 24 saat geçmiş işletmenin bütün verisini TEK işlemde siler; sapma varsa hiçbir şey silinmez. GERİ DÖNÜŞÜ YOK. Sahibi RLS''i aşamayan tenant_purger; EXECUTE yalnız cron_purger.';
COMMENT ON FUNCTION public.tenant_purge_preview(uuid) IS
  'ADR-066 K4: silmeden önce tablo başına satır sayar, içerik döndürmez. ADR-046 K7''nin tek istisnası; yalnız sahibi (ops betiği) çağırır.';

-- === Ownership ===
DO $$
DECLARE
  fn REGPROCEDURE;
BEGIN
  IF current_user <> 'migrator' AND EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'migrator' AND (rolbypassrls OR rolsuper)
  ) THEN
    FOR fn IN
      SELECT p.oid::regprocedure FROM pg_proc p
       WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE 'tenant\_purge\_%'
         AND p.proname NOT IN ('tenant_purge_close', 'tenant_purge_run')
    LOOP
      EXECUTE format('ALTER FUNCTION %s OWNER TO migrator', fn);
    END LOOP;
  END IF;
END
$$;
GRANT CREATE ON SCHEMA public TO tenant_purger;
ALTER FUNCTION public.tenant_purge_close(uuid, integer) OWNER TO tenant_purger;
ALTER FUNCTION public.tenant_purge_run(uuid, integer) OWNER TO tenant_purger;
REVOKE CREATE ON SCHEMA public FROM tenant_purger;

-- === In-file verification (pattern of 087) ===
DO $$
DECLARE
  roles    CONSTANT TEXT[] := ARRAY['app_tenant', 'app_admin', 'app_signup', 'app_platform', 'ops_readonly', 'cron_purger', 'tenant_purger'];
  -- By name, not by pattern: a later migration may add functions of its own.
  names    CONSTANT TEXT[] := ARRAY['tenant_purge_tables', 'tenant_purge_kept_events', 'tenant_purge_context',
                                    'tenant_purge_check', 'tenant_purge_close', 'tenant_purge_run', 'tenant_purge_preview'];
  fn       RECORD;
  t        RECORD;
  r        TEXT;
  p        TEXT;
  expected TEXT[];
  n        INTEGER := 0;
  ihlal    TEXT[] := ARRAY[]::TEXT[];
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_roles x WHERE x.rolname = 'tenant_purger'
       AND (x.rolcanlogin OR x.rolbypassrls OR x.rolsuper OR x.rolcreaterole OR x.rolcreatedb OR x.rolreplication)
  ) OR EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles x ON x.oid = m.member WHERE x.rolname = 'tenant_purger') THEN
    ihlal := ihlal || 'tenant_purger giriş yapabiliyor, RLS''i aşabiliyor ya da başka rolün üyesi'::TEXT;
  END IF;
  IF has_schema_privilege('tenant_purger', 'public', 'CREATE') THEN
    ihlal := ihlal || 'tenant_purger public şemasında CREATE taşıyor'::TEXT;
  END IF;

  FOR fn IN
    SELECT pr.oid, pr.oid::regprocedure::text AS name, pr.proname, pr.prosecdef, pr.proconfig, pr.proacl, o.rolname AS owner,
           o.rolbypassrls OR o.rolsuper AS owner_bypasses
      FROM pg_proc pr JOIN pg_roles o ON o.oid = pr.proowner
     WHERE pr.pronamespace = 'public'::regnamespace AND pr.proname = ANY (names)
  LOOP
    n := n + 1;
    IF fn.proname IN ('tenant_purge_close', 'tenant_purge_run') THEN
      IF fn.owner <> 'tenant_purger' OR fn.owner_bypasses OR NOT fn.prosecdef THEN
        ihlal := ihlal || format('%s sahibi %s (RLS''i aşamayan tenant_purger ve SECURITY DEFINER olmalı)', fn.name, fn.owner);
      END IF;
    ELSIF fn.owner = ANY (roles) OR NOT fn.owner_bypasses THEN
      ihlal := ihlal || format('%s sahibi %s (migrator olmalı)', fn.name, fn.owner);
    END IF;
    IF fn.prosecdef AND fn.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, public, pg_temp'] THEN
      ihlal := ihlal || format('%s search_path sabit değil', fn.name);
    END IF;
    IF fn.proacl IS NULL OR EXISTS (SELECT 1 FROM aclexplode(fn.proacl) a WHERE a.grantee = 0) THEN
      ihlal := ihlal || format('%s PUBLIC''e açık', fn.name);
    END IF;
    FOREACH r IN ARRAY roles LOOP
      IF has_function_privilege(r, fn.oid, 'EXECUTE') <> (CASE r
           WHEN 'cron_purger' THEN fn.proname IN ('tenant_purge_close', 'tenant_purge_run')
           WHEN 'tenant_purger' THEN fn.proname <> 'tenant_purge_preview'
           ELSE false END) THEN
        ihlal := ihlal || format('%s: %s EXECUTE yetkisi beklenen durumda değil', r, fn.name);
      END IF;
    END LOOP;
  END LOOP;
  IF n <> 7 THEN
    ihlal := ihlal || format('tenant_purge_* fonksiyon sayısı %s (7 beklenir)', n);
  END IF;

  -- Exact privileges on EVERY relation, so a table added later is not reachable either.
  FOR t IN
    SELECT k.oid, k.relname::text AS name FROM pg_class k
     WHERE k.relnamespace = 'public'::regnamespace AND k.relkind IN ('r', 'p', 'v', 'm', 'f')
  LOOP
    expected := CASE
      WHEN t.name = 'audit_logs' THEN ARRAY['SELECT', 'DELETE', 'INSERT']
      WHEN t.name = ANY (public.tenant_purge_tables()) THEN ARRAY['SELECT', 'DELETE']
      WHEN t.name IN ('tenants', 'tenant_closures', 'tenant_subscriptions', 'protected_tenants') THEN ARRAY['SELECT']
      ELSE ARRAY[]::TEXT[] END;
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'] LOOP
      IF has_table_privilege('tenant_purger', t.oid, p) <> (p = ANY (expected)) THEN
        ihlal := ihlal || format('tenant_purger %s üzerinde %s yetkisi beklenen durumda değil', t.name, p);
      END IF;
    END LOOP;
    FOR p IN SELECT a.attname FROM pg_attribute a WHERE a.attrelid = t.oid AND a.attnum > 0 AND NOT a.attisdropped LOOP
      IF has_column_privilege('tenant_purger', t.oid, p, 'UPDATE') <> ((t.name || '.' || p) IN (
        'audit_logs.actor', 'tenants.name', 'tenants.slug', 'tenants.deleted_at', 'tenant_closures.closed_at',
        'tenant_closures.purged_at', 'tenant_closures.purged_counts', 'tenant_subscriptions.updated_at'
      )) THEN
        ihlal := ihlal || format('tenant_purger %s.%s kolonunda UPDATE beklenen durumda değil', t.name, p);
      END IF;
    END LOOP;
  END LOOP;

  FOR t IN
    SELECT pol.polname, pol.polrelid::regclass::text AS name,
           pol.polroles = ARRAY[(SELECT oid FROM pg_roles WHERE rolname = 'tenant_purger')] AS purger_only
      FROM pg_policy pol
     WHERE pol.polrelid = ANY (ARRAY['public.audit_logs', 'public.refunds', 'public.agent_registration_keys',
                                     'public.caller_bridge_keys', 'public.tenant_exports']::regclass[])
       AND (pol.polcmd IN ('d', '*') OR (pol.polrelid = 'public.audit_logs'::regclass AND pol.polcmd = 'w'))
  LOOP
    IF NOT t.purger_only THEN
      ihlal := ihlal || format('%s politikası %s tenant_purger dışında bir role de açık', t.name, t.polname);
    END IF;
  END LOOP;

  IF cardinality(ihlal) > 0 THEN
    RAISE EXCEPTION 'ADR-066: silme şeması beklenen durumda değil: %', array_to_string(ihlal, '; ');
  END IF;
END
$$;

RESET lock_timeout;
