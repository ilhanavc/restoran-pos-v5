-- 089_protect_subscription_audit_from_cron_purger.sql
-- rollback-compat: additive
--
-- ADR-065 "Dürüst sınır" / PR-7 — condition for opening the platform screen.
-- `cron_purger` bypasses RLS, so the policy of 087 does not bind it: with its
-- connection string one could write a `subscription.*` row (false payment evidence)
-- or delete a real one, after which its receipt number counts as unused again.
--
-- Not affected: `lock_subscription()` and `signup_complete()` (they run as their
-- owner), the ops script (`migrator`), the nightly cleanup (deletes only past
-- 730 days) and its `audit.purge` rows. `cron_purger` has neither UPDATE nor
-- TRUNCATE on the table, is a member of no role, and does not own the table, so it
-- cannot switch the trigger off.
--
-- 729, not 730: the cleanup computes its limit with the clock of the API process.
--
-- LOCKS: CREATE TRIGGER takes a short SHARE ROW EXCLUSIVE on the busy `audit_logs`
-- → lock_timeout, released at night. RESET at the end (lesson of 068).
-- Older releases: none of them does what the trigger refuses.

SET LOCAL lock_timeout = '3s';

CREATE OR REPLACE FUNCTION public.audit_logs_refuse_cron_purger()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  RAISE EXCEPTION 'audit_logs: cron_purger abonelik kaydı ekleyemez, süresi dolmadan silemez (ADR-065)'
    USING ERRCODE = '42501';
END;
$fn$;

-- The condition sits in WHEN: for every other role and event no function is called.
CREATE OR REPLACE TRIGGER audit_logs_subscription_insert_guard
  BEFORE INSERT ON public.audit_logs
  FOR EACH ROW
  WHEN (current_user = 'cron_purger' AND NEW.event_type LIKE 'subscription.%')
  EXECUTE FUNCTION public.audit_logs_refuse_cron_purger();

CREATE OR REPLACE TRIGGER audit_logs_subscription_delete_guard
  BEFORE DELETE ON public.audit_logs
  FOR EACH ROW
  WHEN (current_user = 'cron_purger' AND OLD.event_type LIKE 'subscription.%'
        AND OLD.created_at > now() - interval '729 days')
  EXECUTE FUNCTION public.audit_logs_refuse_cron_purger();

RESET lock_timeout;
