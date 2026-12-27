-- 090_create_tenant_closures.sql
-- rollback-compat: additive
--
-- ADR-066 K8 "Migration B" (Accepted 2026-12-26), PR-4 — the groundwork for deleting
-- the data of a locked business. NOTHING IS DELETED OR CLOSED HERE: no function in
-- this file writes to a restaurant table or fills `tenants.deleted_at`.
--
--   tenant_closures            one row per business AND lock period (K1.5: a new lock is
--                              a new `locked_at`, so older warnings and approvals cannot
--                              count for it; they stay in their own row)
--   protected_tenants          businesses that can never be closed; filled below with
--                              every business that is `complimentary` right now (K6)
--   record_deletion_notice()   stamps a warning after checking the e-mail ledger (K2.3)
--
-- Both tables belong to the platform: no RLS, no foreign key (the evidence outlives the
-- business), no write privilege for any application role. Approval, hold and withdrawal
-- are written by the ops script as `migrator` (K4). `app_tenant` reads the due date for
-- the banner: three columns, no personal data.
--
-- The CHECKs repeat the order of K1 (warned → approved → closed → deleted) so that a bug
-- in the later functions cannot skip a stage. Intervals are in HOURS: a day would depend
-- on the time zone of the session (lesson of 075).
--
-- LOCKS: CREATE TRIGGER takes a short SHARE ROW EXCLUSIVE on `tenants`; it does not
-- conflict with orders or prints (their foreign keys only take ROW SHARE). RESET at the
-- end (lesson of 068).
-- Older releases: none of them deletes a business or fills `deleted_at`.
-- No down file (ADR-049 K3): roll back the CODE, the tables stay.

SET LOCAL lock_timeout = '3s';

CREATE TABLE IF NOT EXISTS public.tenant_closures (
  tenant_id         UUID        NOT NULL,
  locked_at         TIMESTAMPTZ NOT NULL,
  -- With the id: tells after a restore that this is the same business (K6).
  tenant_created_at TIMESTAMPTZ NOT NULL,
  notice_30_sent_at TIMESTAMPTZ NULL,
  notice_30_via     TEXT        NULL,
  notice_7_sent_at  TIMESTAMPTZ NULL,
  notice_7_via      TEXT        NULL,
  purge_due_at      TIMESTAMPTZ NULL,
  held_at           TIMESTAMPTZ NULL,
  hold_reason       TEXT        NULL,
  confirmed_at      TIMESTAMPTZ NULL,
  confirmed_by      TEXT        NULL,
  closed_at         TIMESTAMPTZ NULL,
  purged_at         TIMESTAMPTZ NULL,
  purged_counts     JSONB       NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, locked_at),
  -- `email` = found in the ledger; the others are recorded by hand (K2.4).
  CONSTRAINT tenant_closures_via_check CHECK (
    notice_30_via IN ('email', 'phone', 'letter', 'in_person', 'other')
    AND notice_7_via IN ('email', 'phone', 'letter', 'in_person', 'other')
  ),
  CONSTRAINT tenant_closures_hold_reason_check CHECK (
    hold_reason IN ('dispute', 'legal', 'payment_talks', 'other')
  ),
  -- A short name like `platform_operators.handle`, never an e-mail address.
  CONSTRAINT tenant_closures_confirmed_by_check CHECK (confirmed_by ~ '^[a-z][a-z0-9_-]{1,31}$'),
  CONSTRAINT tenant_closures_pairs CHECK (
    num_nonnulls(notice_30_sent_at, notice_30_via, purge_due_at) IN (0, 3)
    AND num_nonnulls(notice_7_sent_at, notice_7_via) IN (0, 2)
    AND num_nonnulls(held_at, hold_reason) IN (0, 2)
    AND num_nonnulls(confirmed_at, confirmed_by) IN (0, 2)
    AND num_nonnulls(purged_at, purged_counts) IN (0, 2)
  ),
  -- K1.3: never earlier than 30 days after the lock and after the first warning.
  CONSTRAINT tenant_closures_due CHECK (
    purge_due_at IS NULL
    OR (notice_30_sent_at >= locked_at
        AND purge_due_at >= locked_at + interval '720 hours'
        AND purge_due_at >= notice_30_sent_at + interval '720 hours')
  ),
  CONSTRAINT tenant_closures_second_notice CHECK (
    notice_7_sent_at IS NULL
    OR (notice_30_sent_at IS NOT NULL AND notice_7_sent_at >= notice_30_sent_at)
  ),
  CONSTRAINT tenant_closures_confirmed CHECK (
    confirmed_at IS NULL OR (purge_due_at IS NOT NULL AND confirmed_at >= notice_30_sent_at)
  ),
  CONSTRAINT tenant_closures_closed CHECK (
    closed_at IS NULL
    OR (confirmed_at IS NOT NULL AND purge_due_at IS NOT NULL AND notice_7_sent_at IS NOT NULL
        AND closed_at >= confirmed_at AND closed_at >= purge_due_at
        AND closed_at >= notice_7_sent_at + interval '168 hours'
        -- A hold set in the 24 hours after closing is fine, an earlier one is not.
        AND (held_at IS NULL OR held_at >= closed_at))
  ),
  CONSTRAINT tenant_closures_purged CHECK (
    purged_at IS NULL
    OR (closed_at IS NOT NULL AND held_at IS NULL AND purged_at >= closed_at + interval '24 hours')
  )
);

CREATE TABLE IF NOT EXISTS public.protected_tenants (
  tenant_id  UUID        PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- === Protection (K6): binds `migrator` and superusers too (pattern of 078) ===
CREATE OR REPLACE FUNCTION public.tenant_closure_evidence_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  RAISE EXCEPTION '% değiştirilemez (ADR-066 K6): % reddedildi', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$fn$;

CREATE OR REPLACE TRIGGER protected_tenants_immutable
  BEFORE UPDATE OR DELETE ON public.protected_tenants
  FOR EACH ROW EXECUTE FUNCTION public.tenant_closure_evidence_guard();
CREATE OR REPLACE TRIGGER protected_tenants_no_truncate
  BEFORE TRUNCATE ON public.protected_tenants
  FOR EACH STATEMENT EXECUTE FUNCTION public.tenant_closure_evidence_guard();

-- The proof that a business was deleted; until then the row may change.
CREATE OR REPLACE TRIGGER tenant_closures_purged_immutable
  BEFORE UPDATE OR DELETE ON public.tenant_closures
  FOR EACH ROW WHEN (OLD.purged_at IS NOT NULL)
  EXECUTE FUNCTION public.tenant_closure_evidence_guard();
CREATE OR REPLACE TRIGGER tenant_closures_no_truncate
  BEFORE TRUNCATE ON public.tenant_closures
  FOR EACH STATEMENT EXECUTE FUNCTION public.tenant_closure_evidence_guard();

-- Runs with the rights of the caller: a role that cannot read the list gets 42501 and
-- changes nothing.
CREATE OR REPLACE FUNCTION public.tenants_guard_protected()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    IF EXISTS (SELECT 1 FROM public.protected_tenants) THEN
      RAISE EXCEPTION 'tenants boşaltılamaz: korunan işletme var (ADR-066 K6)'
        USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NULL;
  END IF;
  IF EXISTS (SELECT 1 FROM public.protected_tenants p WHERE p.tenant_id = OLD.id) THEN
    RAISE EXCEPTION 'korunan işletme kapatılamaz ve silinemez (ADR-066 K6): % reddedildi', TG_OP
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$fn$;

CREATE OR REPLACE TRIGGER tenants_protected_delete
  BEFORE DELETE ON public.tenants
  FOR EACH ROW EXECUTE FUNCTION public.tenants_guard_protected();
CREATE OR REPLACE TRIGGER tenants_protected_close
  BEFORE UPDATE ON public.tenants
  FOR EACH ROW WHEN (NEW.deleted_at IS NOT NULL OR NEW.id IS DISTINCT FROM OLD.id)
  EXECUTE FUNCTION public.tenants_guard_protected();
CREATE OR REPLACE TRIGGER tenants_protected_truncate
  BEFORE TRUNCATE ON public.tenants
  FOR EACH STATEMENT EXECUTE FUNCTION public.tenants_guard_protected();

-- Every business that is an internal account today, the live restaurant among them.
-- No name is written here: the list is what the database says, not what we remember.
INSERT INTO public.protected_tenants (tenant_id)
SELECT s.tenant_id FROM public.tenant_subscriptions s WHERE s.status = 'complimentary'
ON CONFLICT (tenant_id) DO NOTHING;
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.tenant_subscriptions s
     WHERE s.status = 'complimentary'
       AND NOT EXISTS (SELECT 1 FROM public.protected_tenants x WHERE x.tenant_id = s.tenant_id)
  ) THEN
    RAISE EXCEPTION 'ADR-066: iç hesap koruma listesine yazılamadı';
  END IF;
END
$$;

-- === record_deletion_notice — K2.3 ===
-- Does not believe the caller: the ledger must hold a `sent` row of this business, this
-- template, this lock period and this kind. The stamp is that row's `sent_at`; the
-- ledger itself is emptied after 90 days. With several admins the LATEST e-mail sent so
-- far counts, and the stamp is final → the caller waits until no e-mail of this warning
-- is still queued or will be tried again (PR-5). The second warning must be the "7 days
-- left" one: sent more than 8 days before the due date it is refused.
-- The first warning also fixes the due date, computed here (K1.3) and never moved
-- afterwards (K1.4). A second call changes nothing and returns the same date.
CREATE OR REPLACE FUNCTION public.record_deletion_notice(
  p_tenant_id uuid, p_kind integer, p_retention_days integer
)
RETURNS timestamptz
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  v_status     text;
  v_locked_at  timestamptz;
  v_created_at timestamptz;
  v_sent_at    timestamptz;
  v_due_at     timestamptz;
  v_second_at  timestamptz;
BEGIN
  IF p_retention_days IS NULL OR p_retention_days NOT BETWEEN 30 AND 3650 THEN
    RAISE EXCEPTION 'record_deletion_notice: saklama süresi 30 ile 3650 gün arasında olmalı (ADR-066 K1.2)'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_kind IS NULL OR p_kind NOT IN (30, 7) THEN
    RAISE EXCEPTION 'record_deletion_notice: uyarı türü 30 ya da 7 olmalı (ADR-066 K2.1)'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- The subscription row first (K6): a payment that is being written goes before this.
  SELECT s.status, s.locked_at INTO v_status, v_locked_at
    FROM public.tenant_subscriptions s
   WHERE s.tenant_id = p_tenant_id
   FOR UPDATE;
  IF v_status IS DISTINCT FROM 'locked' THEN
    RAISE EXCEPTION 'record_deletion_notice: işletme kilitli değil (ADR-066 K6)'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  IF EXISTS (SELECT 1 FROM public.protected_tenants p WHERE p.tenant_id = p_tenant_id) THEN
    RAISE EXCEPTION 'record_deletion_notice: korunan işletme (ADR-066 K6)'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  SELECT t.created_at INTO v_created_at
    FROM public.tenants t
   WHERE t.id = p_tenant_id AND t.deleted_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'record_deletion_notice: işletme kapanmış (ADR-066 K6)'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;

  SELECT max(d.sent_at) INTO v_sent_at
    FROM public.email_deliveries d
   WHERE d.tenant_id = p_tenant_id
     AND d.template = 'subscription.deletionNotice'
     AND d.status = 'sent'
     AND d.sent_at >= v_locked_at
     AND starts_with(d.idempotency_key, format('subscription.deletionNotice:%s:%s:%s:',
           p_tenant_id, floor(extract(epoch FROM v_locked_at))::bigint, p_kind));
  IF v_sent_at IS NULL THEN
    RAISE EXCEPTION 'record_deletion_notice: gönderilmiş uyarı kaydı yok (ADR-066 K2.3)'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;

  IF p_kind = 30 THEN
    -- The row may exist already: the owner can put a business on hold before any warning.
    INSERT INTO public.tenant_closures AS c
      (tenant_id, locked_at, tenant_created_at, notice_30_sent_at, notice_30_via, purge_due_at)
    VALUES (p_tenant_id, v_locked_at, v_created_at, v_sent_at, 'email',
            greatest(v_locked_at + make_interval(hours => p_retention_days * 24),
                     v_sent_at + interval '720 hours'))
    ON CONFLICT (tenant_id, locked_at) DO UPDATE
      SET notice_30_sent_at = EXCLUDED.notice_30_sent_at,
          notice_30_via = EXCLUDED.notice_30_via,
          purge_due_at = EXCLUDED.purge_due_at
      WHERE c.notice_30_sent_at IS NULL;
  ELSE
    UPDATE public.tenant_closures c
       SET notice_7_sent_at = v_sent_at, notice_7_via = 'email'
     WHERE c.tenant_id = p_tenant_id AND c.locked_at = v_locked_at
       AND c.notice_30_sent_at IS NOT NULL AND c.notice_7_sent_at IS NULL
       AND v_sent_at >= c.purge_due_at - interval '192 hours';
  END IF;

  SELECT c.purge_due_at, c.notice_7_sent_at INTO v_due_at, v_second_at
    FROM public.tenant_closures c
   WHERE c.tenant_id = p_tenant_id AND c.locked_at = v_locked_at;
  IF v_due_at IS NULL THEN
    RAISE EXCEPTION 'record_deletion_notice: önce 30 gün uyarısı kaydedilmeli (ADR-066 K2.1)'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  IF p_kind = 7 AND v_second_at IS NULL THEN
    RAISE EXCEPTION 'record_deletion_notice: ikinci uyarı erken, silme tarihine 8 günden çok var (ADR-066 K2.1)'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  RETURN v_due_at;
END;
$fn$;

-- === Privileges — no RLS on purpose, the guarantee is here (ADR-054) ===
-- New tables are BORN with default privileges (000_init.sql) → REVOKE ALL first.
REVOKE ALL ON public.tenant_closures, public.protected_tenants
  FROM app_tenant, app_admin, app_signup, app_platform, cron_purger, ops_readonly;
GRANT SELECT ON public.tenant_closures, public.protected_tenants TO cron_purger, app_admin;
GRANT SELECT (tenant_id, locked_at, purge_due_at) ON public.tenant_closures TO app_tenant;
-- Without `confirmed_by`: it names a person.
GRANT SELECT (
  tenant_id, locked_at, tenant_created_at, notice_30_sent_at, notice_30_via, notice_7_sent_at,
  notice_7_via, purge_due_at, held_at, hold_reason, confirmed_at, closed_at, purged_at,
  purged_counts, created_at
) ON public.tenant_closures TO ops_readonly;
GRANT SELECT (tenant_id, created_at) ON public.protected_tenants TO ops_readonly;

REVOKE EXECUTE ON FUNCTION public.record_deletion_notice(uuid, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.record_deletion_notice(uuid, integer, integer) TO cron_purger;

-- Ownership (pattern of 075): in production the owner already is `migrator`.
DO $$
BEGIN
  IF current_user <> 'migrator' AND EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'migrator' AND (rolbypassrls OR rolsuper)
  ) THEN
    ALTER FUNCTION public.record_deletion_notice(uuid, integer, integer) OWNER TO migrator;
  END IF;
END
$$;

COMMENT ON TABLE public.tenant_closures IS
  'ADR-066 K1/K8: kilitli işletmenin silme süreci, kilit dönemi başına bir satır. RLS ve FK YOK (platform kaydı, silmenin kanıtı). Yazan: record_deletion_notice() ve migrator ile ops betiği; hiçbir uygulama rolü yazamaz. purged_at dolu satır değiştirilemez.';
COMMENT ON TABLE public.protected_tenants IS
  'ADR-066 K6: asla kapatılamayacak işletmeler (canlı restoran, iç hesaplar). Satır değiştirilemez ve silinemez, migrator dahil; tenants üzerindeki tetikleyici bu listeyi okur.';
COMMENT ON COLUMN public.tenant_closures.purge_due_at IS
  'Silme tarihi: kilit + saklama süresi ile ilk uyarı + 30 günün geç olanı; ilk uyarıyla yazılır, öne çekilmez (K1.3-4).';
COMMENT ON COLUMN public.tenant_closures.confirmed_by IS
  'Silmeyi onaylayan işletmecinin kısa adı; e-posta yazılmaz.';
COMMENT ON FUNCTION public.record_deletion_notice(uuid, integer, integer) IS
  'ADR-066 K2.3: silme uyarısını (30 | 7) yalnız e-posta defterinde gönderilmiş satır varsa damgalar; ilk uyarıda silme tarihini kendisi hesaplar. Yalnız platform tablolarına yazar. SECURITY DEFINER, EXECUTE yalnız cron_purger.';

-- === In-file verification (pattern of 087) — a REVOKE without effect is silent ===
DO $$
DECLARE
  t        TEXT;
  r        TEXT;
  p        TEXT;
  c        TEXT;
  expected TEXT[];
  fn       RECORD;
  ihlal    TEXT[] := ARRAY[]::TEXT[];
BEGIN
  FOREACH t IN ARRAY ARRAY['public.tenant_closures', 'public.protected_tenants'] LOOP
    FOREACH r IN ARRAY ARRAY['app_tenant', 'app_admin', 'app_signup', 'app_platform', 'cron_purger', 'ops_readonly'] LOOP
      expected := CASE WHEN r IN ('cron_purger', 'app_admin') THEN ARRAY['SELECT'] ELSE ARRAY[]::TEXT[] END;
      FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'] LOOP
        IF has_table_privilege(r, t, p) <> (p = ANY (expected)) THEN
          ihlal := ihlal || format('%s %s üzerinde %s yetkisi %s', r, t, p,
            CASE WHEN p = ANY (expected) THEN 'YOK (beklenen var)' ELSE 'VAR (beklenen yok)' END);
        END IF;
      END LOOP;
      FOREACH p IN ARRAY ARRAY['INSERT', 'UPDATE', 'REFERENCES'] LOOP
        IF has_any_column_privilege(r, t, p) THEN
          ihlal := ihlal || format('%s %s üzerinde kolon düzeyi %s yetkisine sahip', r, t, p);
        END IF;
      END LOOP;
      -- Exact columns: app_tenant three, ops_readonly all but `confirmed_by`.
      FOR c IN
        SELECT attname FROM pg_attribute WHERE attrelid = t::regclass AND attnum > 0 AND NOT attisdropped
      LOOP
        IF has_column_privilege(r, t, c, 'SELECT') <> (CASE r
             WHEN 'cron_purger' THEN true
             WHEN 'app_admin' THEN true
             WHEN 'ops_readonly' THEN c <> 'confirmed_by'
             WHEN 'app_tenant' THEN t = 'public.tenant_closures' AND c IN ('tenant_id', 'locked_at', 'purge_due_at')
             ELSE false END) THEN
          ihlal := ihlal || format('%s: %s.%s okuma yetkisi beklenen durumda değil', r, t, c);
        END IF;
      END LOOP;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_class k WHERE k.oid = t::regclass AND k.relrowsecurity) THEN
      ihlal := ihlal || format('%s RLS açık (RLS''siz platform tablosu beklenir)', t);
    END IF;
  END LOOP;

  FOREACH t IN ARRAY ARRAY[
    'public.protected_tenants:protected_tenants_immutable',
    'public.protected_tenants:protected_tenants_no_truncate',
    'public.tenant_closures:tenant_closures_purged_immutable',
    'public.tenant_closures:tenant_closures_no_truncate',
    'public.tenants:tenants_protected_delete',
    'public.tenants:tenants_protected_close',
    'public.tenants:tenants_protected_truncate'
  ] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_trigger tg
       WHERE tg.tgrelid = split_part(t, ':', 1)::regclass
         AND tg.tgname = split_part(t, ':', 2)
         AND NOT tg.tgisinternal AND tg.tgenabled = 'O'
    ) THEN
      ihlal := ihlal || format('%s tetikleyicisi %s yok ya da etkin değil', split_part(t, ':', 1), split_part(t, ':', 2));
    END IF;
  END LOOP;

  SELECT pr.oid, pr.prosecdef, pr.proconfig, pr.proacl,
         (o.rolbypassrls OR o.rolsuper) AND o.rolname NOT IN
           ('app_tenant', 'app_admin', 'app_signup', 'app_platform', 'cron_purger', 'ops_readonly') AS owner_ok
    INTO STRICT fn
    FROM pg_proc pr JOIN pg_roles o ON o.oid = pr.proowner
   WHERE pr.oid = 'public.record_deletion_notice(uuid, integer, integer)'::regprocedure;
  IF NOT fn.prosecdef OR fn.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, public, pg_temp'] THEN
    ihlal := ihlal || 'record_deletion_notice SECURITY DEFINER değil ya da search_path sabit değil'::TEXT;
  END IF;
  IF fn.proacl IS NULL OR EXISTS (
    SELECT 1 FROM aclexplode(fn.proacl) a WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE'
  ) THEN
    ihlal := ihlal || 'record_deletion_notice PUBLIC''e EXECUTE açık'::TEXT;
  END IF;
  IF NOT fn.owner_ok THEN
    ihlal := ihlal || 'record_deletion_notice sahibi RLS''i aşamıyor ya da uygulama rolü'::TEXT;
  END IF;
  FOREACH r IN ARRAY ARRAY['app_tenant', 'app_admin', 'app_signup', 'app_platform', 'cron_purger', 'ops_readonly'] LOOP
    IF has_function_privilege(r, fn.oid, 'EXECUTE') <> (r = 'cron_purger') THEN
      ihlal := ihlal || format('%s record_deletion_notice EXECUTE yetkisi beklenen durumda değil', r);
    END IF;
  END LOOP;

  IF cardinality(ihlal) > 0 THEN
    RAISE EXCEPTION 'ADR-066: silme hazırlığı şeması beklenen durumda değil: %', array_to_string(ihlal, '; ');
  END IF;
END
$$;

RESET lock_timeout;
