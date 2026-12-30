-- 099_platform_cancelled_items.sql
-- rollback-compat: additive
--
-- ADR-067 Amendment 8 item 2 (2026-12-30) — a product of an accepted order that was cancelled
-- on the screen of the platform. The bill, the slips and the amounts stay as they are; the
-- counter gets a warning that names what is gone.
--
-- Name and quantity of products only, nothing about the guest: the 30-day clean-up (K9) does
-- not touch it.
--
-- ADDITIVE (ADR-049 K3): one nullable column without a default. An older release neither reads
-- nor writes it.
-- LOCKS: ACCESS EXCLUSIVE on platform_orders for a change of the catalogue only; the CHECK is
-- on a column that is NULL everywhere and the table has a handful of rows.

SET LOCAL lock_timeout = '3s';

ALTER TABLE public.platform_orders
  ADD COLUMN IF NOT EXISTS cancelled_items JSONB NULL
    CONSTRAINT platform_orders_cancelled_items_check
    CHECK (jsonb_typeof(cancelled_items) = 'array' AND jsonb_array_length(cancelled_items) > 0);
GRANT UPDATE (cancelled_items) ON public.platform_orders TO app_tenant;
GRANT SELECT (cancelled_items) ON public.platform_orders TO ops_readonly;
COMMENT ON COLUMN public.platform_orders.cancelled_items IS
  'ADR-067 Amd8: kabulden sonra platformun ekranından iptal edilen ürünler [{name, quantity}]. NULL = yok. Adisyonu ve tutarı değiştirmez, kasada uyarı çıkarır. Kişisel bilgi içermez.';
