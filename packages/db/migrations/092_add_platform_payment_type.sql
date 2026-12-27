-- 092_add_platform_payment_type.sql
-- rollback-compat: additive
--
-- ADR-067 K3 (Accepted 2026-12-27), PR-1 — money a delivery platform will pay to the
-- restaurant later. Kept apart from cash and card, so the drawer still matches.
--
-- Alone in its file and NOT used by name in 093: every pending migration runs in ONE
-- transaction, and PostgreSQL refuses a value added in the same transaction (55P04,
-- lesson of 042).
--
-- LABEL: ADR-047 K5.3 lists "a new enum value in a column old code reads" as breaking. This
-- one is a reasoned exception: no released code can write the value (the request schemas
-- refuse it) and the trigger of 093 refuses it on every order that is not a platform order.
-- The real barrier belongs to the release that first WRITES it (ADR-067 PR-4): from that
-- row on an older release cannot read the day-end report of that day, and it would record
-- an open platform order as cash (queries in deploy.md §11.3).
-- PostgreSQL cannot drop an enum value; it stays after a rollback.
--
-- ⚠️ ONE-TIME STEP BEFORE THIS MIGRATION IN PRODUCTION, as superuser (deploy.md §6): the
-- enum types were created by `postgres` in 000 and the hand-over of July 2026 covered
-- tables and sequences only. Measured in production on 2026-12-27. Checked first below.

DO $$
BEGIN
  IF NOT (SELECT pg_has_role(current_user, t.typowner, 'USAGE')
            FROM pg_type t WHERE t.oid = 'public.payment_type'::regtype) THEN
    RAISE EXCEPTION '092: % payment_type türünün sahibi değil. Önce süper kullanıcıyla bir kez: ALTER TYPE public.payment_type OWNER TO migrator (deploy.md §6)', current_user;
  END IF;
END
$$;

ALTER TYPE payment_type ADD VALUE IF NOT EXISTS 'platform';
