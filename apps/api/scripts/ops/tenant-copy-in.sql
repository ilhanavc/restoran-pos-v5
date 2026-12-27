-- ADR-066 K6 "Yanlış silme" 2/2 — puts the files of `tenant-copy-out.sql` back into the
-- live database, parent before child: the deletion order backwards, but `users`
-- before `tenant_settings`: the settings name a user, and an order needs the settings. Run as `postgres`.
-- One statement: any problem and nothing happened. Runbook: docs/ops/backup-strategy.md §7.3.
--
--   SET copy.tenant_id = '<uuid>';  SET copy.dir = '…';  SET copy.operator = 'ilhan';
--
-- The proof of the deletion stays as it is (it cannot be changed). The business comes back
-- LOCKED with a new lock period: old warnings and the old approval no longer count, and it
-- is not on the list that a later restore deletes again.
-- Not restored: the person in kept audit rows, and sign-ins (everybody signs in again).
DO $$
DECLARE
  v_tenant uuid := current_setting('copy.tenant_id')::uuid;
  v_dir    text := current_setting('copy.dir');
  v_by     text := current_setting('copy.operator');
  v_tables text[] := array_remove(array_remove(public.tenant_purge_tables(), 'tenant_settings'), 'users')
                     || ARRAY['tenant_settings', 'users'];
  v_table  text;
  v_cols   text;
  v_rows   bigint;
  v_total  bigint := 0;
BEGIN
  IF v_by !~ '^[a-z][a-z0-9_-]{1,31}$' THEN
    RAISE EXCEPTION 'copy.operator kısa bir ad olmalı (küçük harf)';
  END IF;
  PERFORM 1 FROM public.tenant_subscriptions WHERE tenant_id = v_tenant AND status = 'locked' FOR UPDATE;
  IF NOT FOUND OR NOT EXISTS (
    SELECT 1 FROM public.tenants t
      JOIN public.tenant_subscriptions s ON s.tenant_id = t.id
      JOIN public.tenant_closures c ON c.tenant_id = t.id AND c.locked_at = s.locked_at AND c.purged_at IS NOT NULL
     WHERE t.id = v_tenant AND t.deleted_at IS NOT NULL AND t.slug = 'silinmis-' || right(v_tenant::text, 12)
     FOR UPDATE OF t
  ) THEN
    RAISE EXCEPTION 'İşletme bu veritabanında silinmiş durumda değil; hiçbir şey yazılmadı';
  END IF;

  -- Two triggers would judge old rows by today's state: the first writes `store_date` again
  -- with the timezone of today, the second refuses a paid item that was comped later. The
  -- lock on both tables lasts until the end, so every restaurant waits: run it at night.
  SET LOCAL lock_timeout = '3s';
  ALTER TABLE public.orders DISABLE TRIGGER orders_populate_store_date;
  ALTER TABLE public.payment_items DISABLE TRIGGER payment_items_block_comped_insert;
  FOR i IN REVERSE cardinality(v_tables)..1 LOOP
    v_table := v_tables[i];
    SELECT string_agg(quote_ident(a.attname), ', ' ORDER BY a.attnum) INTO v_cols
      FROM pg_catalog.pg_attribute a
     WHERE a.attrelid = format('public.%I', v_table)::regclass
       AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = '';
    EXECUTE format('COPY public.%I (%s) FROM %L WITH (HEADER MATCH)', v_table, v_cols, v_dir || '/' || v_table);
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    v_total := v_total + v_rows;
  END LOOP;
  ALTER TABLE public.orders ENABLE TRIGGER orders_populate_store_date;
  ALTER TABLE public.payment_items ENABLE TRIGGER payment_items_block_comped_insert;
  -- Slips that waited in the backup may be printed long ago; the printer programs come back too.
  UPDATE public.print_jobs SET status = 'cancelled'
   WHERE tenant_id = v_tenant AND status IN ('queued', 'printing', 'retry');

  CREATE TEMP TABLE copy_tenant (LIKE public.tenants) ON COMMIT DROP;
  SELECT string_agg(quote_ident(a.attname), ', ' ORDER BY a.attnum) INTO v_cols
    FROM pg_catalog.pg_attribute a
   WHERE a.attrelid = 'public.tenants'::regclass AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = '';
  EXECUTE format('COPY copy_tenant (%s) FROM %L WITH (HEADER MATCH)', v_cols, v_dir || '/tenants');
  UPDATE public.tenants t SET name = x.name, slug = x.slug, deleted_at = NULL
    FROM copy_tenant x WHERE t.id = v_tenant AND x.id = t.id AND x.created_at = t.created_at;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 1 THEN
    RAISE EXCEPTION 'Dosyadaki işletme bu işletme değil; hiçbir şey yazılmadı';
  END IF;

  UPDATE public.tenant_subscriptions SET locked_at = now() WHERE tenant_id = v_tenant;
  -- The four tables that closing empties (091, tenant_purge_close).
  DELETE FROM public.trusted_devices WHERE tenant_id = v_tenant;
  DELETE FROM public.login_challenges WHERE tenant_id = v_tenant;
  DELETE FROM public.account_link_tokens WHERE tenant_id = v_tenant;
  DELETE FROM public.refresh_tokens WHERE tenant_id = v_tenant;
  INSERT INTO public.audit_logs (id, tenant_id, event_type, entity_type, entity_id, payload)
  VALUES (gen_random_uuid(), v_tenant, 'tenant.closure_cancelled', 'tenant', v_tenant,
          jsonb_build_object('operator', v_by, 'reopened', true));
  RAISE NOTICE '% satır geri kondu', v_total;
END
$$;
