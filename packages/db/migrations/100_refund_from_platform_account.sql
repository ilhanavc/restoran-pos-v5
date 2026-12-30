-- 100_refund_from_platform_account.sql
-- rollback-compat: additive
--
-- ADR-067 Amendment 9 item 2 (2026-12-30) — a platform may take the refund of an order that was
-- paid at the door out of what it owes us. Written as cash it would empty a drawer nobody
-- touched, so the cash or card payment of a PLATFORM order may go back as `platform` too.
--
-- Still refused: platform money as cash, card or transfer (no drawer ever held it), and
-- `platform` for a payment of any other bill.
--
-- ADDITIVE (ADR-049 K3): the guard of 093 lets one more case through. An older release refuses
-- that case itself, before the database, and reads the rows already written: `platform` is a
-- refund type it knows.
-- LOCKS: none on the tables, only the body of the function is replaced.

SET LOCAL lock_timeout = '3s';

-- INVOKER on purpose, as in 093: the caller sees its own business only.
CREATE OR REPLACE FUNCTION public.refunds_platform_type_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  v_paid          text;
  v_from_platform boolean;
BEGIN
  SELECT p.payment_type::text, o.platform_order_id IS NOT NULL INTO v_paid, v_from_platform
    FROM public.payments p
    LEFT JOIN public.orders o ON o.id = p.order_id AND o.tenant_id = p.tenant_id
   WHERE p.id = NEW.payment_id AND p.tenant_id = NEW.tenant_id;
  -- No such payment: the foreign key says so.
  IF v_paid IS NULL OR v_paid = NEW.refund_type::text THEN
    RETURN NEW;
  END IF;
  IF v_paid = 'platform' OR (NEW.refund_type::text = 'platform' AND NOT v_from_platform) THEN
    RAISE EXCEPTION 'platform iadesi yalnız platform siparişinde yazılır, platform ödemesi yalnız platform olarak iade edilir (ADR-067 K3, Amd9)'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'refunds_platform_type_guard';
  END IF;
  RETURN NEW;
END;
$fn$;
