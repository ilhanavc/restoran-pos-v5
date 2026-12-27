-- ADR-066 K6 "Yanlış silme" 1/2 — copies ONE business out of a side database that was
-- loaded from the last backup before the deletion. Run as `postgres` in that side database;
-- it changes nothing there. Runbook: docs/ops/backup-strategy.md §7.3.
--
--   SET copy.tenant_id = '<uuid>';
--   SET copy.dir = '/var/lib/postgresql/geri';   -- owned by postgres, mode 700
--
-- One file per table, with a header: `tenant-copy-in.sql` refuses other columns.
DO $$
DECLARE
  v_tenant uuid := current_setting('copy.tenant_id')::uuid;
  v_dir    text := current_setting('copy.dir');
  v_table  text;
  v_cols   text;
  v_where  text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.tenant_settings WHERE tenant_id = v_tenant) THEN
    RAISE EXCEPTION 'Bu veritabanında işletmenin verisi yok (silinmiş ya da yanlış yedek); hiçbir dosya yazılmadı';
  END IF;
  FOREACH v_table IN ARRAY public.tenant_purge_tables() || 'tenants'::text LOOP
    SELECT string_agg(quote_ident(a.attname), ', ' ORDER BY a.attnum) INTO v_cols
      FROM pg_catalog.pg_attribute a
     WHERE a.attrelid = format('public.%I', v_table)::regclass
       AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = '';
    v_where := CASE v_table
      WHEN 'tenants' THEN format('id = %L', v_tenant)
      -- The kept events never left the live database.
      WHEN 'audit_logs' THEN format('tenant_id = %L AND NOT (event_type = ANY (public.tenant_purge_kept_events()))', v_tenant)
      ELSE format('tenant_id = %L', v_tenant) END;
    EXECUTE format('COPY (SELECT %s FROM public.%I WHERE %s) TO %L WITH (HEADER)', v_cols, v_table, v_where, v_dir || '/' || v_table);
  END LOOP;
END
$$;
