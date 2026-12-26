-- 087_create_platform_admin_schema.sql
-- rollback-compat: additive
--
-- ADR-065 PR-1 (Accepted 2026-12-26) — schema of the platform admin screen: role
-- `app_platform`, four platform tables, twelve SECURITY DEFINER functions, and a
-- narrower `audit_logs` INSERT policy.
--
-- ADDITIVE (ADR-049): the role, tables and functions are used by no released
-- code. The policy is narrowed, but no release writes `subscription.*` rows as
-- `app_tenant` (ADR-065 finding g): the writers are `migrator` and SECURITY
-- DEFINER functions, which bypass RLS. No down file (ADR-049 K3). Forward-only
-- (ADR-003 §15), idempotent (§16). Rollback = code only; everything here stays.
-- Like 079, a rerun fails in a cluster where `app_platform` already has LOGIN: the
-- verification at the end expects the role as it is created here (NOLOGIN).
--
-- PRIVILEGES (K3): `app_platform` holds NO table privilege, not even on its own
-- four tables; it may only call ten functions. New tables are BORN with default
-- privileges for app_tenant / app_admin (000_init.sql:480) → REVOKE ALL first,
-- then the block at the end of this file measures the result.
--
-- FUNCTION OWNER (pattern of 075): `migrator` in production; in CI / locally
-- only when `migrator` bypasses RLS, otherwise `postgres` stays. The four
-- functions that touch force-RLS tables (history, lock, apply, reference_owner)
-- re-check on EVERY call that their owner bypasses RLS: otherwise the search for
-- a used payment reference would silently find nothing.
--
-- ERRORS: a malformed argument RAISEs 22023; an expected refusal is an `outcome`
-- value or zero rows. Messages never contain a name, e-mail or reference.
--
-- LOCKS: new objects, plus ALTER POLICY on `audit_logs` (short ACCESS EXCLUSIVE;
-- the live flow writes there constantly → placed near the end, lock_timeout 3 s,
-- released at night). `SET LOCAL` would leak into later migrations of the same
-- transaction → RESET at the end (lesson of 068).

SET LOCAL lock_timeout = '3s';

-- === Role (K3.1) ===
-- NOLOGIN: LOGIN + password is an ops step (PR-7). EXCEPTION covers two
-- concurrent migration runs only.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_platform') THEN
    CREATE ROLE app_platform NOLOGIN NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- === platform_operators — the platform account (K1.1), unrelated to `users` ===
CREATE TABLE IF NOT EXISTS public.platform_operators (
  id                UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Written to the restaurant's audit trail as `operator` → never a full name
  -- (same shape as OPERATOR_RE in subscriptions/service.ts).
  handle            TEXT        NOT NULL
    CONSTRAINT platform_operators_handle_key UNIQUE
    CONSTRAINT platform_operators_handle_format CHECK (handle ~ '^[a-z][a-z0-9_-]{1,31}$'),
  email             TEXT        NOT NULL
    CONSTRAINT platform_operators_email_key UNIQUE
    CONSTRAINT platform_operators_email_format CHECK (
      char_length(email) <= 254
      AND email = lower(email)
      AND email ~ '^[!-~]+$'
      AND email ~ '^[^@]+@[^@]+\.[^@]+$'
    ),
  password_hash     TEXT        NULL
    CONSTRAINT platform_operators_password_hash_format
    CHECK (password_hash ~ '^\$2[aby]\$1[0-4]\$[./A-Za-z0-9]{53}$'),
  -- AES-256-GCM, encrypted by the API (PLATFORM_TOTP_KEY); opaque to the database.
  totp_secret_enc   TEXT        NULL
    CONSTRAINT platform_operators_totp_secret_enc_format
    CHECK (char_length(totp_secret_enc) BETWEEN 16 AND 512 AND totp_secret_enc ~ '^[A-Za-z0-9+/=_.:-]+$'),
  -- Lives here, not on the session: a code must not work again after sign-out (K1.4).
  last_totp_step    BIGINT      NULL,
  -- Code attempts taken in the current window; 6 = an attempt was refused.
  code_fail_count   INTEGER     NOT NULL DEFAULT 0
    CONSTRAINT platform_operators_code_fail_count_range CHECK (code_fail_count BETWEEN 0 AND 6),
  code_fail_since   TIMESTAMPTZ NULL,
  enroll_token_hash TEXT        NULL
    CONSTRAINT platform_operators_enroll_token_hash_key UNIQUE
    CONSTRAINT platform_operators_enroll_token_hash_format
    CHECK (enroll_token_hash ~ '^[0-9a-f]{64}$'),
  enroll_expires_at TIMESTAMPTZ NULL,
  disabled_at       TIMESTAMPTZ NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- No half account: password and code secret are set and cleared together.
  CONSTRAINT platform_operators_credentials_together
    CHECK ((password_hash IS NULL) = (totp_secret_enc IS NULL)),
  CONSTRAINT platform_operators_enroll_fields
    CHECK ((enroll_token_hash IS NULL) = (enroll_expires_at IS NULL)),
  CONSTRAINT platform_operators_code_fail_fields
    CHECK ((code_fail_count = 0) = (code_fail_since IS NULL))
);

-- === platform_sessions (K2) — only the SHA-256 of the cookie token ===
CREATE TABLE IF NOT EXISTS public.platform_sessions (
  token_hash   TEXT        PRIMARY KEY
    CONSTRAINT platform_sessions_token_hash_format CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  operator_id  UUID        NOT NULL REFERENCES public.platform_operators(id) ON DELETE CASCADE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at   TIMESTAMPTZ NOT NULL,
  CONSTRAINT platform_sessions_max_8h
    CHECK (expires_at > created_at AND expires_at <= created_at + interval '8 hours')
);
CREATE INDEX IF NOT EXISTS platform_sessions_operator_idx
  ON public.platform_sessions (operator_id);

-- === platform_events (K8) — who did what; written only by the functions below ===
CREATE TABLE IF NOT EXISTS public.platform_events (
  id           UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  operator_id  UUID        NOT NULL REFERENCES public.platform_operators(id),
  event_type   TEXT        NOT NULL
    CONSTRAINT platform_events_event_type_check CHECK (event_type IN (
      'operator.enrolled', 'session.opened', 'session.closed',
      'subscription.payment_recorded', 'subscription.trial_extended', 'subscription.unlocked'
    )),
  -- No FK on purpose: the row outlives a deleted business (K8).
  tenant_id    UUID        NULL,
  request_id   UUID        NULL
    CONSTRAINT platform_events_request_id_key UNIQUE,
  request_hash TEXT        NULL
    CONSTRAINT platform_events_request_hash_format CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  result       JSONB       NULL,
  amount_cents INTEGER     NULL
    CONSTRAINT platform_events_amount_cents_range CHECK (amount_cents BETWEEN 1 AND 100000000),
  reference    TEXT        NULL,
  ends_before  TIMESTAMPTZ NULL,
  ends_after   TIMESTAMPTZ NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT platform_events_subscription_fields CHECK (
    num_nonnulls(tenant_id, request_id, request_hash, result, ends_after)
      = CASE WHEN event_type LIKE 'subscription.%' THEN 5 ELSE 0 END
  ),
  CONSTRAINT platform_events_payment_fields CHECK (
    num_nonnulls(amount_cents, reference)
      = CASE WHEN event_type = 'subscription.payment_recorded' THEN 2 ELSE 0 END
  )
);
CREATE INDEX IF NOT EXISTS platform_events_created_idx ON public.platform_events (created_at);
CREATE INDEX IF NOT EXISTS platform_events_operator_idx ON public.platform_events (operator_id);

-- === platform_sign_in_failures (K8) — counted, never listed one by one ===
-- One row per hour and kind, so an outsider cannot grow the table; no e-mail.
CREATE TABLE IF NOT EXISTS public.platform_sign_in_failures (
  hour          TIMESTAMPTZ NOT NULL,
  kind          TEXT        NOT NULL
    CONSTRAINT platform_sign_in_failures_kind_check CHECK (kind IN ('password', 'code', 'locked')),
  failure_count INTEGER     NOT NULL
    CONSTRAINT platform_sign_in_failures_count_check CHECK (failure_count >= 0),
  PRIMARY KEY (hour, kind)
);

-- === Table privileges: nobody (K3.2). No RLS on purpose; the guard is the grant ===
REVOKE ALL ON public.platform_operators
  FROM app_tenant, app_admin, app_signup, cron_purger, ops_readonly, app_platform;
REVOKE ALL ON public.platform_sessions
  FROM app_tenant, app_admin, app_signup, cron_purger, ops_readonly, app_platform;
REVOKE ALL ON public.platform_events
  FROM app_tenant, app_admin, app_signup, cron_purger, ops_readonly, app_platform;
REVOKE ALL ON public.platform_sign_in_failures
  FROM app_tenant, app_admin, app_signup, cron_purger, ops_readonly, app_platform;

COMMENT ON TABLE public.platform_operators IS
  'ADR-065 K1: platform admin accounts, unrelated to users. Created, reset and disabled only by the ops script (migrator); enrolment goes through platform_operator_enroll. No application role holds any privilege.';
COMMENT ON TABLE public.platform_sessions IS
  'ADR-065 K2: platform admin sessions, SHA-256 of the cookie token only. 30 min idle, 8 h maximum, enforced by the platform_session_* functions. No application role holds any privilege.';
COMMENT ON TABLE public.platform_events IS
  'ADR-065 K8: platform admin trail (enrolment, sign-in, sign-out, every subscription change). 2 years, deleted only by platform_purge. No business name, code or IP address. No application role holds any privilege.';
COMMENT ON TABLE public.platform_sign_in_failures IS
  'ADR-065 K8: failed platform sign-ins counted per hour and kind, 90 days. The typed e-mail is never stored. No application role holds any privilege.';

-- === platform_operator_credentials — input of the sign-in check ===
-- A disabled or not yet enrolled account returns nothing, like an unknown one.
CREATE OR REPLACE FUNCTION public.platform_operator_credentials(p_email text)
RETURNS TABLE (
  operator_id uuid, handle text, password_hash text, totp_secret_enc text,
  code_locked_until timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
  SELECT o.id, o.handle, o.password_hash, o.totp_secret_enc,
         CASE WHEN o.code_fail_count >= 5 AND o.code_fail_since > now() - interval '15 minutes'
              THEN o.code_fail_since + interval '15 minutes' END
    FROM public.platform_operators o
   WHERE o.email = lower(p_email)
     AND o.disabled_at IS NULL
     AND o.password_hash IS NOT NULL
$fn$;

-- === platform_operator_enroll — consumes the one-time set-up token (K1.3, K1.4) ===
-- With the last three arguments NULL it only CHECKS the token and changes
-- nothing: the page needs the account before it can seal a secret to it, and
-- nothing may be written before the first code is correct.
-- Zero rows = unknown, used or expired token, or a disabled account.
CREATE OR REPLACE FUNCTION public.platform_operator_enroll(
  p_enroll_token_hash text,
  p_password_hash     text,
  p_totp_secret_enc   text,
  p_totp_step         bigint
)
RETURNS TABLE (operator_id uuid, handle text, email text, enrolled boolean)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  v_op   public.platform_operators%ROWTYPE;
  v_step bigint := floor(extract(epoch FROM now()) / 30)::bigint;
BEGIN
  IF p_enroll_token_hash IS NULL OR p_enroll_token_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'platform_operator_enroll: belirteç özeti biçimi geçersiz' USING ERRCODE = '22023';
  END IF;
  IF num_nonnulls(p_password_hash, p_totp_secret_enc, p_totp_step) NOT IN (0, 3) THEN
    RAISE EXCEPTION 'platform_operator_enroll: şifre özeti, kod sırrı ve adım birlikte verilir' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_op
    FROM public.platform_operators o
   WHERE o.enroll_token_hash = p_enroll_token_hash
   FOR UPDATE;
  IF NOT FOUND OR v_op.enroll_expires_at <= now()
     OR v_op.disabled_at IS NOT NULL OR v_op.password_hash IS NOT NULL THEN
    RETURN;
  END IF;

  IF p_password_hash IS NULL THEN
    RETURN QUERY SELECT v_op.id, v_op.handle, v_op.email, false;
    RETURN;
  END IF;

  IF p_password_hash !~ '^\$2[aby]\$1[0-4]\$[./A-Za-z0-9]{53}$'
     OR char_length(p_totp_secret_enc) NOT BETWEEN 16 AND 512
     OR p_totp_secret_enc !~ '^[A-Za-z0-9+/=_.:-]+$' THEN
    RAISE EXCEPTION 'platform_operator_enroll: şifre özeti ya da kod sırrı biçimi geçersiz' USING ERRCODE = '22023';
  END IF;
  -- A step far ahead would lock the account out until that time comes.
  IF p_totp_step NOT BETWEEN v_step - 2 AND v_step + 2 THEN
    RAISE EXCEPTION 'platform_operator_enroll: kod adımı şu anki zamana uymuyor' USING ERRCODE = '22023';
  END IF;

  UPDATE public.platform_operators o
     SET password_hash = p_password_hash,
         totp_secret_enc = p_totp_secret_enc,
         last_totp_step = p_totp_step,
         code_fail_count = 0, code_fail_since = NULL,
         enroll_token_hash = NULL, enroll_expires_at = NULL
   WHERE o.id = v_op.id;
  DELETE FROM public.platform_sessions s WHERE s.operator_id = v_op.id;
  INSERT INTO public.platform_events (operator_id, event_type)
  VALUES (v_op.id, 'operator.enrolled');

  RETURN QUERY SELECT v_op.id, v_op.handle, v_op.email, true;
END;
$fn$;

-- === platform_sign_in_failed — counters (K1.5, K8) ===
-- 'password' and 'locked' only add to the hourly counter: a wrong password never
-- locks the account. 'code' is called AFTER the password was right and BEFORE
-- the code is compared: it takes one of the five attempts under the row lock, so
-- parallel guesses cannot exceed five comparisons. `allowed = false` → do not
-- compare. A successful sign-in gives the attempt back (platform_session_open).
CREATE OR REPLACE FUNCTION public.platform_sign_in_failed(p_kind text, p_operator_id uuid)
RETURNS TABLE (allowed boolean, attempts_used integer, failures_this_hour integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  v_hour    timestamptz := date_trunc('hour', now(), 'UTC');
  v_kind    text := p_kind;
  v_count   integer;
  v_since   timestamptz;
  v_allowed boolean := false;
  v_total   integer;
BEGIN
  IF p_kind IS NULL OR p_kind NOT IN ('password', 'code', 'locked') THEN
    RAISE EXCEPTION 'platform_sign_in_failed: tür geçersiz' USING ERRCODE = '22023';
  END IF;
  IF (p_kind = 'code') <> (p_operator_id IS NOT NULL) THEN
    RAISE EXCEPTION 'platform_sign_in_failed: hesap yalnız kod denemesinde verilir' USING ERRCODE = '22023';
  END IF;

  IF p_kind = 'code' THEN
    SELECT o.code_fail_count, o.code_fail_since INTO v_count, v_since
      FROM public.platform_operators o
     WHERE o.id = p_operator_id AND o.disabled_at IS NULL AND o.password_hash IS NOT NULL
     FOR UPDATE;
    IF FOUND THEN
      IF v_since IS NULL OR v_since <= now() - interval '15 minutes' THEN
        v_count := 0;
      END IF;
      v_allowed := v_count < 5;
      v_count := least(v_count + 1, 6);
      -- The window starts at the first attempt; the fifth restarts it so the lock
      -- lasts a full 15 minutes. Refused attempts do not prolong it.
      IF v_count IN (1, 5) THEN
        v_since := now();
      END IF;
      IF NOT v_allowed THEN
        v_kind := 'locked';
      END IF;
      UPDATE public.platform_operators o
         SET code_fail_count = v_count, code_fail_since = v_since
       WHERE o.id = p_operator_id;
    END IF;
  END IF;

  INSERT INTO public.platform_sign_in_failures AS f (hour, kind, failure_count)
  VALUES (v_hour, v_kind, 1)
  ON CONFLICT ON CONSTRAINT platform_sign_in_failures_pkey
  DO UPDATE SET failure_count = f.failure_count + 1;

  SELECT sum(f.failure_count)::integer INTO v_total
    FROM public.platform_sign_in_failures f WHERE f.hour = v_hour;
  RETURN QUERY SELECT v_allowed, v_count, v_total;
END;
$fn$;

-- === platform_session_open — burns the code step, opens the session (K1.4, K2) ===
-- false = disabled, not enrolled, locked, or the code step was already used.
CREATE OR REPLACE FUNCTION public.platform_session_open(
  p_operator_id uuid,
  p_token_hash  text,
  p_totp_step   bigint
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  v_step     bigint := floor(extract(epoch FROM now()) / 30)::bigint;
  v_attempts integer;
BEGIN
  IF p_operator_id IS NULL OR p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'platform_session_open: hesap ya da belirteç özeti geçersiz' USING ERRCODE = '22023';
  END IF;
  IF p_totp_step IS NULL OR p_totp_step NOT BETWEEN v_step - 2 AND v_step + 2 THEN
    RAISE EXCEPTION 'platform_session_open: kod adımı şu anki zamana uymuyor' USING ERRCODE = '22023';
  END IF;

  SELECT o.code_fail_count INTO v_attempts
    FROM public.platform_operators o WHERE o.id = p_operator_id FOR UPDATE;

  -- One UPDATE advances the step: of two sign-ins with the same code one matches.
  -- Attempt 5 may still be the right code; 6 means the lock already refused one.
  UPDATE public.platform_operators o
     SET last_totp_step = p_totp_step, code_fail_count = 0, code_fail_since = NULL
   WHERE o.id = p_operator_id
     AND o.disabled_at IS NULL
     AND o.password_hash IS NOT NULL
     AND NOT (o.code_fail_count > 5 AND o.code_fail_since > now() - interval '15 minutes')
     AND (o.last_totp_step IS NULL OR o.last_totp_step < p_totp_step);
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  -- This attempt was counted before the comparison but was not a failure.
  IF v_attempts > 0 THEN
    UPDATE public.platform_sign_in_failures f
       SET failure_count = f.failure_count - 1
     WHERE f.kind = 'code'
       AND f.failure_count > 0
       AND f.hour = (SELECT max(l.hour) FROM public.platform_sign_in_failures l
                      WHERE l.kind = 'code' AND l.failure_count > 0
                        AND l.hour > now() - interval '2 hours');
  END IF;

  INSERT INTO public.platform_sessions (token_hash, operator_id, created_at, last_seen_at, expires_at)
  VALUES (p_token_hash, p_operator_id, now(), now(), now() + interval '8 hours');
  INSERT INTO public.platform_events (operator_id, event_type)
  VALUES (p_operator_id, 'session.opened');
  RETURN true;
END;
$fn$;

-- === platform_session_touch — checks both limits on every request (K2) ===
CREATE OR REPLACE FUNCTION public.platform_session_touch(p_token_hash text)
RETURNS TABLE (operator_id uuid, handle text, expires_at timestamptz)
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
  UPDATE public.platform_sessions s
     SET last_seen_at = now()
    FROM public.platform_operators o
   WHERE s.token_hash = p_token_hash
     AND o.id = s.operator_id
     AND o.disabled_at IS NULL
     AND s.expires_at > now()
     AND s.last_seen_at > now() - interval '30 minutes'
  RETURNING o.id, o.handle, s.expires_at
$fn$;

-- === platform_session_close — sign-out, effective at once (K2) ===
CREATE OR REPLACE FUNCTION public.platform_session_close(p_token_hash text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  v_operator_id uuid;
BEGIN
  DELETE FROM public.platform_sessions s
   WHERE s.token_hash = p_token_hash
  RETURNING s.operator_id INTO v_operator_id;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  INSERT INTO public.platform_events (operator_id, event_type)
  VALUES (v_operator_id, 'session.closed');
  RETURN true;
END;
$fn$;

-- === platform_list_tenants — the K5 columns and nothing else ===
-- Beyond K5 only what the buttons need: the id and the row version (K6.3).
-- `version` = updated_at in microseconds as text; a JavaScript Date would round it.
CREATE OR REPLACE FUNCTION public.platform_list_tenants()
RETURNS TABLE (
  tenant_id uuid, name text, slug text, created_at timestamptz, status text,
  trial_ends_at timestamptz, paid_until timestamptz, locked_at timestamptz,
  lock_reason text, version text
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
  -- LEFT JOIN: a business without a subscription row must be visible, not lost.
  SELECT t.id, t.name, t.slug, t.created_at, s.status, s.trial_ends_at, s.paid_until,
         s.locked_at, s.lock_reason, (extract(epoch FROM s.updated_at) * 1000000)::bigint::text
    FROM public.tenants t
    LEFT JOIN public.tenant_subscriptions s ON s.tenant_id = t.id
   WHERE t.deleted_at IS NULL
   ORDER BY t.created_at DESC, t.id
$fn$;

-- === platform_subscription_history — K5: date, event, amount, reference, by whom ===
-- Reads chosen payload keys only; `open_order_count` is business data and stays out.
CREATE OR REPLACE FUNCTION public.platform_subscription_history(p_tenant_id uuid)
RETURNS TABLE (
  created_at timestamptz, event_type text, amount_cents integer, reference text, performed_by text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles r
     WHERE r.rolname = current_user AND (r.rolbypassrls OR r.rolsuper)
  ) THEN
    RAISE EXCEPTION 'platform_subscription_history: fonksiyon sahibi (%) RLS''i aşamıyor — geçmiş eksik görünürdü', current_user;
  END IF;

  RETURN QUERY
  SELECT a.created_at, a.event_type,
         -- Rows older than this migration could hold anything here → never a cast error.
         CASE WHEN a.payload ->> 'amount_cents' ~ '^[0-9]{1,9}$'
              THEN (a.payload ->> 'amount_cents')::integer END,
         a.payload ->> 'reference',
         COALESCE(a.payload ->> 'operator', a.payload ->> 'via')
    FROM public.audit_logs a
    JOIN public.tenants t ON t.id = a.tenant_id AND t.deleted_at IS NULL
   WHERE a.tenant_id = p_tenant_id
     AND a.event_type LIKE 'subscription.%'
   ORDER BY a.created_at DESC, a.id;
END;
$fn$;

-- === platform_subscription_lock — the row service.ts computes from (K3.4) ===
-- Zero rows = no such business, or it is closed.
CREATE OR REPLACE FUNCTION public.platform_subscription_lock(p_tenant_id uuid)
RETURNS TABLE (
  status text, trial_ends_at timestamptz, paid_until timestamptz, locked_at timestamptz,
  lock_reason text, version text, time_zone text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  v_sub public.tenant_subscriptions%ROWTYPE;
  v_tz  text;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles r
     WHERE r.rolname = current_user AND (r.rolbypassrls OR r.rolsuper)
  ) THEN
    RAISE EXCEPTION 'platform_subscription_lock: fonksiyon sahibi (%) RLS''i aşamıyor — saat dilimi okunamazdı', current_user;
  END IF;

  SELECT * INTO v_sub
    FROM public.tenant_subscriptions s WHERE s.tenant_id = p_tenant_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  -- Read AFTER the lock, in its own statement: a closure holds the same row, so a
  -- caller that waited for it must see its result. FOR SHARE keeps the answer
  -- true until commit.
  PERFORM 1 FROM public.tenants t
    WHERE t.id = p_tenant_id AND t.deleted_at IS NULL FOR SHARE;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  SELECT ts.timezone INTO v_tz FROM public.tenant_settings ts WHERE ts.tenant_id = p_tenant_id;
  RETURN QUERY SELECT v_sub.status, v_sub.trial_ends_at, v_sub.paid_until, v_sub.locked_at,
    v_sub.lock_reason, (extract(epoch FROM v_sub.updated_at) * 1000000)::bigint::text,
    COALESCE(v_tz, 'Europe/Istanbul');
END;
$fn$;

-- === platform_payment_reference_owner — one receipt pays once, over ALL businesses ===
-- The lock key equals the one in subscriptions/service.ts, so the ops script and
-- the screen wait for each other. `tenant_id` is NULL when that business was deleted.
CREATE OR REPLACE FUNCTION public.platform_payment_reference_owner(p_reference text)
RETURNS TABLE (tenant_id uuid, recorded_at timestamptz)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  v_reference text := upper(btrim(p_reference));
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles r
     WHERE r.rolname = current_user AND (r.rolbypassrls OR r.rolsuper)
  ) THEN
    RAISE EXCEPTION 'platform_payment_reference_owner: fonksiyon sahibi (%) RLS''i aşamıyor — kullanılmış dekont görünmezdi', current_user;
  END IF;
  -- Under a later isolation level the reads after the locks would use the snapshot
  -- taken before them and miss what the lock holder just committed.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'platform_payment_reference_owner: yalnız READ COMMITTED işlemde çalışır — kullanılmış dekont görünmezdi' USING ERRCODE = '25000';
  END IF;
  IF v_reference IS NULL OR v_reference = '' THEN
    RAISE EXCEPTION 'platform_payment_reference_owner: dekont numarası boş' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('payment-reference:' || v_reference, 0));
  RETURN QUERY
  SELECT a.tenant_id, a.created_at
    FROM public.audit_logs a
   WHERE a.event_type = 'subscription.payment_recorded'
     AND upper(a.payload ->> 'reference') = v_reference
   ORDER BY a.created_at
   LIMIT 1;
END;
$fn$;

-- === platform_subscription_apply — the screen's ONLY write path (K3.4) ===
-- The caller computes dates (service.ts); this function checks the invariants and
-- builds the audit payload itself. outcome:
--   ok · session_invalid · request_mismatch · tenant_not_found · complimentary ·
--   state_changed · action_not_allowed · reference_used (conflict_* filled)
-- Anything but `ok` wrote nothing. A repeated `request_id` returns the first
-- result (`replayed`) BEFORE version and date checks: the retry of a lost answer
-- arrives when the row has already moved on.
CREATE OR REPLACE FUNCTION public.platform_subscription_apply(
  p_session_hash     text,
  p_request_id       uuid,
  p_tenant_id        uuid,
  p_expected_version text,
  p_action           text,
  p_ends_at          timestamptz,
  p_days             integer,
  p_amount_cents     integer,
  p_reference        text
)
RETURNS TABLE (
  outcome text, replayed boolean, status_before text, status text,
  ends_before timestamptz, ends_after timestamptz, version text,
  conflict_tenant_id uuid, conflict_recorded_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  v_now         timestamptz := now();
  v_sub         public.tenant_subscriptions%ROWTYPE;
  v_has_sub     boolean;
  v_event       public.platform_events%ROWTYPE;
  v_operator_id uuid;
  v_handle      text;
  v_hash        text;
  v_refusal     text;
  v_to_trial    boolean := p_action IN ('extend_trial', 'unlock_trial');
  v_before      timestamptz;
  v_new_status  text;
  v_version     text;
  v_event_type  text;
  v_payload     jsonb;
  v_used_tenant uuid;
  v_used_at     timestamptz;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles r
     WHERE r.rolname = current_user AND (r.rolbypassrls OR r.rolsuper)
  ) THEN
    RAISE EXCEPTION 'platform_subscription_apply: fonksiyon sahibi (%) RLS''i aşamıyor — hiçbir şey yazılmadı', current_user;
  END IF;
  -- Under a later isolation level the reads after the locks would use the snapshot
  -- taken before them and miss what the lock holder just committed.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'platform_subscription_apply: yalnız READ COMMITTED işlemde çalışır — hiçbir şey yazılmadı' USING ERRCODE = '25000';
  END IF;
  IF p_session_hash IS NULL OR p_request_id IS NULL OR p_tenant_id IS NULL OR p_expected_version IS NULL
     OR p_action IS NULL
     OR p_action NOT IN ('record_payment', 'extend_trial', 'unlock_trial', 'unlock_active') THEN
    RAISE EXCEPTION 'platform_subscription_apply: zorunlu parametre eksik ya da işlem geçersiz' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_sub
    FROM public.tenant_subscriptions s WHERE s.tenant_id = p_tenant_id FOR UPDATE;
  v_has_sub := FOUND;
  -- The row lock serialises one business; the same id sent for two needs this.
  PERFORM pg_advisory_xact_lock(hashtextextended('platform-request:' || p_request_id::text, 0));

  -- After the locks: a `disable` or `reset` that finished while we waited counts.
  SELECT o.id, o.handle INTO v_operator_id, v_handle
    FROM public.platform_sessions s
    JOIN public.platform_operators o ON o.id = s.operator_id
   WHERE s.token_hash = p_session_hash
     AND o.disabled_at IS NULL
     AND s.expires_at > v_now
     AND s.last_seen_at > v_now - interval '30 minutes';
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'session_invalid'::text, false, NULL::text, NULL::text,
      NULL::timestamptz, NULL::timestamptz, NULL::text, NULL::uuid, NULL::timestamptz;
    RETURN;
  END IF;

  -- What the operator asked for. A trial end is derived from `days` and the
  -- current row, so a retry computes a different one → it is not part of the hash.
  v_hash := encode(sha256(convert_to(jsonb_build_array(
    p_tenant_id, p_action, p_days, p_amount_cents, p_reference,
    CASE WHEN v_to_trial THEN NULL ELSE extract(epoch FROM p_ends_at) END
  )::text, 'UTF8')), 'hex');
  SELECT * INTO v_event FROM public.platform_events e WHERE e.request_id = p_request_id;
  IF FOUND THEN
    -- The first result belongs to the operator who asked for it.
    IF v_event.request_hash <> v_hash OR v_event.operator_id <> v_operator_id THEN
      RETURN QUERY SELECT 'request_mismatch'::text, false, NULL::text, NULL::text,
        NULL::timestamptz, NULL::timestamptz, NULL::text, NULL::uuid, NULL::timestamptz;
    ELSE
      RETURN QUERY SELECT 'ok'::text, true, v_event.result ->> 'status_before', v_event.result ->> 'status',
        v_event.ends_before, v_event.ends_after, v_event.result ->> 'version', NULL::uuid, NULL::timestamptz;
    END IF;
    RETURN;
  END IF;

  -- `deleted_at` is read AFTER the row lock, in its own statement, so a payment
  -- that waited for a closure sees it and cannot revive the business (finding s).
  PERFORM 1 FROM public.tenants t
    WHERE t.id = p_tenant_id AND t.deleted_at IS NULL FOR SHARE;
  v_refusal := CASE
    WHEN NOT FOUND OR NOT v_has_sub THEN 'tenant_not_found'
    WHEN v_sub.status = 'complimentary' THEN 'complimentary'
    WHEN (extract(epoch FROM v_sub.updated_at) * 1000000)::bigint::text <> p_expected_version THEN 'state_changed'
    WHEN p_action = 'extend_trial' AND v_sub.status <> 'trial'
         AND v_sub.lock_reason IS DISTINCT FROM 'trial_expired' THEN 'action_not_allowed'
    WHEN p_action IN ('unlock_trial', 'unlock_active') AND v_sub.status <> 'locked' THEN 'action_not_allowed'
  END;
  IF v_refusal IS NOT NULL THEN
    RETURN QUERY SELECT v_refusal, false, NULL::text, NULL::text,
      NULL::timestamptz, NULL::timestamptz, NULL::text, NULL::uuid, NULL::timestamptz;
    RETURN;
  END IF;

  IF (p_action = 'record_payment') <> (p_amount_cents IS NOT NULL)
     OR (p_action = 'record_payment') <> (p_reference IS NOT NULL)
     OR v_to_trial <> (p_days IS NOT NULL) THEN
    RAISE EXCEPTION 'platform_subscription_apply: parametreler işleme uymuyor' USING ERRCODE = '22023';
  END IF;
  IF p_days NOT BETWEEN 1 AND 30 THEN
    RAISE EXCEPTION 'platform_subscription_apply: gün sayısı 1-30 olmalı' USING ERRCODE = '22023';
  END IF;

  v_new_status := CASE WHEN v_to_trial THEN 'trial' ELSE 'active' END;
  v_before := CASE WHEN v_to_trial THEN v_sub.trial_ends_at ELSE v_sub.paid_until END;
  IF p_ends_at IS NULL OR p_ends_at <= v_now
     -- One day of slack for local midnight; more would contradict the `days` in the trail.
     OR p_ends_at > (CASE WHEN v_to_trial THEN greatest(v_before, v_now) + make_interval(days => p_days + 1)
                          ELSE v_now + interval '401 days' END) THEN
    RAISE EXCEPTION 'platform_subscription_apply: yeni bitiş izin verilen aralıkta değil' USING ERRCODE = '22023';
  END IF;
  -- A running period is never shortened: an end one minute ahead would hand the
  -- customer to the next lock sweep, and the screen must not be able to lock.
  -- That includes a payment that would end before the free days still left.
  IF (v_sub.status = v_new_status AND p_ends_at <= v_before)
     OR (v_sub.status = 'trial' AND v_new_status = 'active' AND p_ends_at < v_sub.trial_ends_at) THEN
    RAISE EXCEPTION 'platform_subscription_apply: süren dönem kısaltılamaz' USING ERRCODE = '22023';
  END IF;

  IF p_action = 'record_payment' THEN
    IF p_amount_cents NOT BETWEEN 1 AND 100000000 THEN
      RAISE EXCEPTION 'platform_subscription_apply: tutar 1-100000000 kuruş olmalı' USING ERRCODE = '22023';
    END IF;
    -- Shape only; the IBAN checksum stays in service.ts.
    IF p_reference !~ '^[A-Za-z0-9._/#:-]{1,64}$'
       OR regexp_replace(p_reference, '[._/#:-]', '', 'g') ~* 'TR[0-9]{24}' THEN
      RAISE EXCEPTION 'platform_subscription_apply: dekont numarası biçimi geçersiz' USING ERRCODE = '22023';
    END IF;
    SELECT u.tenant_id, u.recorded_at INTO v_used_tenant, v_used_at
      FROM public.platform_payment_reference_owner(p_reference) u;
    IF FOUND THEN
      RETURN QUERY SELECT 'reference_used'::text, false, NULL::text, NULL::text,
        NULL::timestamptz, NULL::timestamptz, NULL::text, v_used_tenant, v_used_at;
      RETURN;
    END IF;
  END IF;

  UPDATE public.tenant_subscriptions s
     SET status = v_new_status,
         trial_ends_at = CASE WHEN v_to_trial THEN p_ends_at ELSE s.trial_ends_at END,
         paid_until = CASE WHEN v_to_trial THEN s.paid_until ELSE p_ends_at END,
         locked_at = NULL, lock_reason = NULL
   WHERE s.tenant_id = p_tenant_id
  RETURNING (extract(epoch FROM s.updated_at) * 1000000)::bigint::text INTO v_version;

  -- Same keys and date format as service.ts (`shared-domain/audit/allowed-keys.ts`, tested).
  CASE p_action
    WHEN 'record_payment' THEN
      v_event_type := 'subscription.payment_recorded';
      v_payload := jsonb_build_object(
        'amount_cents', p_amount_cents, 'method', 'transfer', 'reference', p_reference,
        'paid_until_before', to_char(v_before AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'paid_until_after', to_char(p_ends_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
    WHEN 'extend_trial' THEN
      v_event_type := 'subscription.trial_extended';
      v_payload := jsonb_build_object(
        'before', to_char(v_before AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'after', to_char(p_ends_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'days', p_days);
    ELSE
      v_event_type := 'subscription.unlocked';
      v_payload := jsonb_build_object(
        'to', v_new_status,
        'trial_ends_at', CASE WHEN v_to_trial THEN to_char(p_ends_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,
        'paid_until', CASE WHEN NOT v_to_trial THEN to_char(p_ends_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END);
  END CASE;
  INSERT INTO public.audit_logs (
    id, tenant_id, actor_user_id, event_type, entity_type, entity_id, payload
  ) VALUES (
    gen_random_uuid(), p_tenant_id, NULL, v_event_type, 'tenant_subscription', p_tenant_id,
    v_payload || jsonb_build_object('via', 'platform', 'operator', v_handle)
  );
  INSERT INTO public.platform_events (
    operator_id, event_type, tenant_id, request_id, request_hash, result,
    amount_cents, reference, ends_before, ends_after
  ) VALUES (
    v_operator_id, v_event_type, p_tenant_id, p_request_id, v_hash,
    jsonb_build_object('status_before', v_sub.status, 'status', v_new_status, 'version', v_version),
    p_amount_cents, p_reference, v_before, p_ends_at
  );

  RETURN QUERY SELECT 'ok'::text, false, v_sub.status, v_new_status, v_before, p_ends_at, v_version,
    NULL::uuid, NULL::timestamptz;
END;
$fn$;

-- === platform_purge — nightly retention (K8) ===
-- No parameter: whoever holds cron_purger still cannot delete a fresh trace.
-- 730 days = AUDIT_LOG_RETENTION_DAYS in cron/ttl-cleanup.ts (both trails tell the
-- same payment; neither may outlive the other).
CREATE OR REPLACE FUNCTION public.platform_purge()
RETURNS TABLE (events_deleted integer, failures_deleted integer, sessions_deleted integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  v_events   integer;
  v_failures integer;
  v_sessions integer;
BEGIN
  DELETE FROM public.platform_events e WHERE e.created_at < now() - interval '730 days';
  GET DIAGNOSTICS v_events = ROW_COUNT;
  DELETE FROM public.platform_sign_in_failures f WHERE f.hour < now() - interval '90 days';
  GET DIAGNOSTICS v_failures = ROW_COUNT;
  DELETE FROM public.platform_sessions s
   WHERE s.expires_at <= now() OR s.last_seen_at <= now() - interval '30 minutes';
  GET DIAGNOSTICS v_sessions = ROW_COUNT;
  RETURN QUERY SELECT v_events, v_failures, v_sessions;
END;
$fn$;

-- === EXECUTE: PostgreSQL gives new functions to PUBLIC → take it back first ===
REVOKE EXECUTE ON FUNCTION public.platform_operator_credentials(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.platform_operator_enroll(text, text, text, bigint) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.platform_sign_in_failed(text, uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.platform_session_open(uuid, text, bigint) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.platform_session_touch(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.platform_session_close(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.platform_list_tenants() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.platform_subscription_history(uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.platform_subscription_lock(uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.platform_payment_reference_owner(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.platform_subscription_apply(text, uuid, uuid, text, text, timestamptz, integer, integer, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.platform_purge() FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.platform_operator_credentials(text) TO app_platform;
GRANT EXECUTE ON FUNCTION public.platform_operator_enroll(text, text, text, bigint) TO app_platform;
GRANT EXECUTE ON FUNCTION public.platform_sign_in_failed(text, uuid) TO app_platform;
GRANT EXECUTE ON FUNCTION public.platform_session_open(uuid, text, bigint) TO app_platform;
GRANT EXECUTE ON FUNCTION public.platform_session_touch(text) TO app_platform;
GRANT EXECUTE ON FUNCTION public.platform_session_close(text) TO app_platform;
GRANT EXECUTE ON FUNCTION public.platform_list_tenants() TO app_platform;
GRANT EXECUTE ON FUNCTION public.platform_subscription_history(uuid) TO app_platform;
GRANT EXECUTE ON FUNCTION public.platform_subscription_lock(uuid) TO app_platform;
GRANT EXECUTE ON FUNCTION public.platform_subscription_apply(text, uuid, uuid, text, text, timestamptz, integer, integer, text) TO app_platform;
GRANT EXECUTE ON FUNCTION public.platform_purge() TO cron_purger;
-- platform_payment_reference_owner: no application role; `apply` calls it as the owner.

-- === Ownership (pattern of 075, see the header) ===
DO $$
DECLARE
  fn REGPROCEDURE;
BEGIN
  IF current_user <> 'migrator' AND EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'migrator' AND (rolbypassrls OR rolsuper)
  ) THEN
    FOR fn IN
      SELECT p.oid::regprocedure FROM pg_proc p
       WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE 'platform\_%'
    LOOP
      EXECUTE format('ALTER FUNCTION %s OWNER TO migrator', fn);
    END LOOP;
  END IF;
END
$$;

-- === audit_logs: a restaurant session cannot forge payment evidence (K3.6) ===
ALTER POLICY audit_logs_tenant_insert ON public.audit_logs
  WITH CHECK (tenant_id = nullif(current_setting('app.current_tenant_id', true), '')::uuid
              AND tenant_id IS NOT NULL
              AND event_type NOT LIKE 'subscription.%');

-- === In-file verification (pattern of 079) ===
-- A REVOKE by the wrong grantor does nothing SILENTLY (ADR-054 finding j) → the
-- final state is measured here; any deviation rolls the whole batch back.
DO $$
DECLARE
  roles    CONSTANT TEXT[] := ARRAY['app_tenant', 'app_admin', 'app_signup', 'cron_purger', 'ops_readonly', 'app_platform'];
  t        TEXT;
  r        TEXT;
  p        TEXT;
  fn       RECORD;
  n        INTEGER := 0;
  expected TEXT;
  ihlal    TEXT[] := ARRAY[]::TEXT[];
BEGIN
  -- (1) Four tables: no privilege for any application role, no RLS.
  FOREACH t IN ARRAY ARRAY['public.platform_operators', 'public.platform_sessions',
                           'public.platform_events', 'public.platform_sign_in_failures'] LOOP
    FOREACH r IN ARRAY roles LOOP
      FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'] LOOP
        IF has_table_privilege(r, t, p) THEN
          ihlal := ihlal || format('%s %s üzerinde %s yetkisine sahip', r, t, p);
        END IF;
      END LOOP;
      FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'REFERENCES'] LOOP
        IF has_any_column_privilege(r, t, p) AND NOT has_table_privilege(r, t, p) THEN
          ihlal := ihlal || format('%s %s üzerinde kolon düzeyi %s yetkisine sahip', r, t, p);
        END IF;
      END LOOP;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = t::regclass AND c.relrowsecurity) THEN
      ihlal := ihlal || format('%s RLS açık (RLS''siz platform tablosu beklenir)', t);
    END IF;
  END LOOP;

  -- (2) Twelve functions: SECURITY DEFINER, exact search_path, exact EXECUTE, owner.
  FOR fn IN
    SELECT pr.oid, pr.oid::regprocedure::text AS name, pr.proname, pr.prosecdef, pr.proconfig, pr.proacl,
           (o.rolbypassrls OR o.rolsuper) AND NOT o.rolname = ANY (roles) AS owner_ok
      FROM pg_proc pr JOIN pg_roles o ON o.oid = pr.proowner
     WHERE pr.pronamespace = 'public'::regnamespace AND pr.proname LIKE 'platform\_%'
  LOOP
    n := n + 1;
    IF NOT fn.prosecdef OR fn.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, public, pg_temp'] THEN
      ihlal := ihlal || format('%s SECURITY DEFINER değil ya da search_path sabit değil (pg_catalog, public, pg_temp)', fn.name);
    END IF;
    IF fn.proacl IS NULL OR EXISTS (
      SELECT 1 FROM aclexplode(fn.proacl) a WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE'
    ) THEN
      ihlal := ihlal || format('%s PUBLIC''e EXECUTE açık', fn.name);
    END IF;
    expected := CASE fn.proname
      WHEN 'platform_purge' THEN 'cron_purger'
      WHEN 'platform_payment_reference_owner' THEN ''
      ELSE 'app_platform' END;
    FOREACH r IN ARRAY roles LOOP
      IF has_function_privilege(r, fn.oid, 'EXECUTE') <> (r = expected) THEN
        ihlal := ihlal || format('%s %s %s', r, fn.name,
          CASE WHEN r = expected THEN 'çağıramıyor' ELSE 'çağırabiliyor' END);
      END IF;
    END LOOP;
    IF NOT fn.owner_ok THEN
      ihlal := ihlal || format('%s sahibi RLS''i aşamıyor ya da uygulama rolü', fn.name);
    END IF;
  END LOOP;
  IF n <> 12 THEN
    ihlal := ihlal || format('platform_* fonksiyon sayısı %s (12 beklenir)', n);
  END IF;

  -- (3) app_platform: no login, no bypass, no membership, no privilege on ANY relation.
  IF EXISTS (
    SELECT 1 FROM pg_roles ro
     WHERE ro.rolname = 'app_platform'
       AND (ro.rolcanlogin OR ro.rolbypassrls OR ro.rolsuper OR ro.rolcreaterole OR ro.rolcreatedb OR ro.rolreplication)
  ) THEN
    ihlal := ihlal || 'app_platform LOGIN/BYPASSRLS/SUPERUSER/CREATEROLE/CREATEDB/REPLICATION taşıyor'::TEXT;
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_auth_members m JOIN pg_roles ro ON ro.oid = m.member
     WHERE ro.rolname = 'app_platform'
  ) THEN
    ihlal := ihlal || 'app_platform başka bir rolün üyesi (yetki miras alabilir)'::TEXT;
  END IF;
  FOR t, p IN
    SELECT c.oid::regclass::text, q.p
      FROM pg_class c JOIN pg_namespace ns ON ns.oid = c.relnamespace
     CROSS JOIN unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN']) AS q(p)
     WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
       AND ns.nspname NOT IN ('pg_catalog', 'information_schema') AND ns.nspname !~ '^pg_(toast|temp_)'
       AND (has_table_privilege('app_platform', c.oid, q.p)
            OR (q.p IN ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES')
                AND has_any_column_privilege('app_platform', c.oid, q.p)))
    UNION ALL
    SELECT c.oid::regclass::text, q.p
      FROM pg_class c JOIN pg_namespace ns ON ns.oid = c.relnamespace
     CROSS JOIN unnest(ARRAY['USAGE', 'SELECT', 'UPDATE']) AS q(p)
     WHERE c.relkind = 'S'
       AND ns.nspname NOT IN ('pg_catalog', 'information_schema') AND ns.nspname !~ '^pg_(toast|temp_)'
       AND has_sequence_privilege('app_platform', c.oid, q.p)
  LOOP
    ihlal := ihlal || format('app_platform %s üzerinde %s yetkisine sahip', t, p);
  END LOOP;

  -- (4) audit_logs: exactly one INSERT policy, carrying the restriction. A second
  -- permissive policy would be OR-ed with it and undo it.
  IF (SELECT array_agg(pg_get_expr(pol.polwithcheck, pol.polrelid))
        FROM pg_policy pol
       WHERE pol.polrelid = 'public.audit_logs'::regclass AND pol.polcmd IN ('a', '*'))
     IS DISTINCT FROM ARRAY[
       '((tenant_id = (NULLIF(current_setting(''app.current_tenant_id''::text, true), ''''::text))::uuid)'
       || ' AND (tenant_id IS NOT NULL) AND (event_type !~~ ''subscription.%''::text))'
     ] THEN
    ihlal := ihlal || 'audit_logs ekleme politikası subscription.* olaylarını reddetmiyor'::TEXT;
  END IF;

  IF cardinality(ihlal) > 0 THEN
    RAISE EXCEPTION 'ADR-065: platform şeması beklenen durumda değil — REVOKE etkisiz kalmış olabilir (koşan rol grantor değil mi?): %',
      array_to_string(ihlal, '; ');
  END IF;
END
$$;

RESET lock_timeout;
