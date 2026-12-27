-- 093_create_platform_orders.sql
-- rollback-compat: additive
--
-- ADR-067 K2, K3, K10, K11 (Accepted 2026-12-27), PR-1 — orders from food delivery
-- platforms (Yemeksepeti, Uber Eats Trendyol Go).
--
--   platform_connections    one shop of one restaurant on one platform
--   platform_orders         the incoming order; waits here until it is accepted
--   platform_outbox         what the platform still has to be told
--   platform_product_links  platform product → our product
--   orders                  + channel, platform_order_id
--   order_items             + kitchen_override
--
-- ADDITIVE (ADR-049 K3, no separate reversal file): nothing reads or writes the new tables
-- yet, the new columns are NULL on every existing row, and the one changed CHECK only
-- allows more. Rollback: code first; tables and rows stay.
--
-- PRIVILEGES: a new table is BORN with full rights for app_tenant (000_init.sql) →
-- REVOKE ALL first. UPDATE is granted column by column: amounts, the identity of the
-- order and its connection never change afterwards. No DELETE except for product links;
-- the purge of ADR-066 gets its own policy. `ops_readonly` sees neither personal data nor
-- line items (item notes are written by customers) nor the sealed key.
--
-- LOCKS: `orders` and `order_items` get columns without a default (no rewrite); the CHECKs
-- on `orders` are added NOT VALID and validated here, and one partial index is built. New
-- foreign keys and triggers also take a short write lock on tenants, users, products,
-- product_variants, payments and refunds → release at night. lock_timeout; RESET at the end.
--
-- 'platform' (092) is compared as TEXT on purpose: see the header of 092.

SET LOCAL lock_timeout = '3s';

-- === platform_connections ===
CREATE TABLE IF NOT EXISTS public.platform_connections (
  id                       UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id                UUID        NOT NULL REFERENCES public.tenants(id),
  platform                 TEXT        NOT NULL
    CONSTRAINT platform_connections_platform_check CHECK (platform IN ('yemeksepeti', 'trendyol_go')),
  external_supplier_id     TEXT        NULL
    CONSTRAINT platform_connections_supplier_length CHECK (char_length(external_supplier_id) BETWEEN 1 AND 64),
  external_vendor_id       TEXT        NOT NULL
    CONSTRAINT platform_connections_vendor_length CHECK (char_length(external_vendor_id) BETWEEN 1 AND 64),
  status                   TEXT        NOT NULL DEFAULT 'off'
    CONSTRAINT platform_connections_status_check CHECK (status IN ('off', 'test', 'active')),
  verified_at              TIMESTAMPTZ NULL,
  auto_accept              BOOLEAN     NOT NULL DEFAULT false,
  auto_accept_prep_minutes SMALLINT    NOT NULL DEFAULT 30
    CONSTRAINT platform_connections_prep_minutes_check CHECK (auto_accept_prep_minutes BETWEEN 5 AND 120),
  -- Output of `secret-seal.ts` only: a key stored in the clear would travel into the backups.
  credentials_sealed       TEXT        NULL
    CONSTRAINT platform_connections_credentials_sealed_check CHECK (
      credentials_sealed ~ '^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$'
    ),
  credentials_key_version  SMALLINT    NULL,
  created_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT platform_connections_id_tenant_id_key UNIQUE (id, tenant_id),
  -- Trendyol Go names a shop by two numbers, Yemeksepeti by one code.
  CONSTRAINT platform_connections_supplier_when_trendyol CHECK (
    (platform = 'trendyol_go') = (external_supplier_id IS NOT NULL)
  ),
  CONSTRAINT platform_connections_credentials_together CHECK (
    num_nonnulls(credentials_sealed, credentials_key_version) IN (0, 2)
  ),
  -- K6.3: a shop nobody proved to own receives nothing.
  CONSTRAINT platform_connections_verified_when_on CHECK (status = 'off' OR verified_at IS NOT NULL)
);
-- K6.3: a proved shop belongs to ONE restaurant on the whole platform. Unproved rows are
-- left out: otherwise anyone could block a shop by typing its number.
CREATE UNIQUE INDEX IF NOT EXISTS platform_connections_verified_shop_uq
  ON public.platform_connections (platform, coalesce(external_supplier_id, ''), external_vendor_id)
  WHERE verified_at IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS platform_connections_tenant_shop_uq
  ON public.platform_connections (tenant_id, platform, coalesce(external_supplier_id, ''), external_vendor_id);

-- === platform_orders ===
CREATE TABLE IF NOT EXISTS public.platform_orders (
  id                      UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id               UUID         NOT NULL REFERENCES public.tenants(id),
  connection_id           UUID         NOT NULL,
  external_id             TEXT         NOT NULL
    CONSTRAINT platform_orders_external_id_length CHECK (char_length(external_id) BETWEEN 1 AND 512),
  external_code           TEXT         NOT NULL
    CONSTRAINT platform_orders_external_code_length CHECK (char_length(external_code) BETWEEN 1 AND 255),
  status                  TEXT         NOT NULL DEFAULT 'pending'
    CONSTRAINT platform_orders_status_check CHECK (
      status IN ('pending', 'accepting', 'accepted', 'rejecting', 'rejected', 'expired', 'cancelled')
    ),
  is_test                 BOOLEAN      NOT NULL DEFAULT false,
  delivery_mode           TEXT         NOT NULL
    CONSTRAINT platform_orders_delivery_mode_check CHECK (delivery_mode IN ('vendor', 'platform', 'pickup')),
  placed_at               TIMESTAMPTZ  NOT NULL,
  expires_at              TIMESTAMPTZ  NULL,
  requested_for           TIMESTAMPTZ  NULL,
  -- Kuruş. sale + collect_extra = collect (customer pays at the door) + platform due (the
  -- platform pays later); lines = sale + the restaurant's own discount. collect_extra is
  -- taken at the door but is not a sale, e.g. a tip for the courier.
  sale_total_cents        INTEGER      NOT NULL
    CONSTRAINT platform_orders_sale_total_check CHECK (sale_total_cents >= 0),
  vendor_discount_cents   INTEGER      NOT NULL DEFAULT 0
    CONSTRAINT platform_orders_vendor_discount_check CHECK (vendor_discount_cents >= 0),
  platform_discount_cents INTEGER      NOT NULL DEFAULT 0
    CONSTRAINT platform_orders_platform_discount_check CHECK (platform_discount_cents >= 0),
  collect_cents           INTEGER      NOT NULL
    CONSTRAINT platform_orders_collect_check CHECK (collect_cents >= 0),
  collect_extra_cents     INTEGER      NOT NULL DEFAULT 0
    CONSTRAINT platform_orders_collect_extra_check CHECK (collect_extra_cents >= 0),
  platform_due_cents      INTEGER      NOT NULL
    CONSTRAINT platform_orders_platform_due_check CHECK (platform_due_cents >= 0),
  collect_type            payment_type NULL
    CONSTRAINT platform_orders_collect_type_check CHECK (collect_type IN ('cash', 'card')),
  payment_label           TEXT         NULL
    CONSTRAINT platform_orders_payment_label_check CHECK (payment_label ~ '^[A-Za-z0-9_]{1,64}$'),
  flags                   TEXT[]       NOT NULL DEFAULT '{}'
    CONSTRAINT platform_orders_flags_check CHECK (
      flags <@ ARRAY['amount_mismatch', 'discount_share_unknown', 'payment_unclear']::text[]
    ),
  items                   JSONB        NOT NULL
    CONSTRAINT platform_orders_items_check CHECK (jsonb_typeof(items) = 'array'),
  customer_name           TEXT         NULL,
  customer_phone          TEXT         NULL,
  delivery_address        TEXT         NULL,
  delivery_directions     TEXT         NULL,
  customer_note           TEXT         NULL,
  contact_purged_at       TIMESTAMPTZ  NULL,
  callback_urls           JSONB        NULL,
  prep_minutes            SMALLINT     NULL
    CONSTRAINT platform_orders_prep_minutes_check CHECK (prep_minutes BETWEEN 1 AND 240),
  decided_at              TIMESTAMPTZ  NULL,
  decided_by_user_id      UUID         NULL,
  decided_source          TEXT         NULL
    CONSTRAINT platform_orders_decided_source_check CHECK (decided_source IN ('user', 'auto', 'system')),
  reason_code             TEXT         NULL
    CONSTRAINT platform_orders_reason_code_check CHECK (reason_code ~ '^[A-Za-z0-9_]{1,64}$'),
  cancel_requested_at     TIMESTAMPTZ  NULL,
  created_at              TIMESTAMPTZ  NOT NULL DEFAULT now(),
  updated_at              TIMESTAMPTZ  NOT NULL DEFAULT now(),
  CONSTRAINT platform_orders_id_tenant_id_key UNIQUE (id, tenant_id),
  -- K6.6: the same order delivered twice is one row.
  CONSTRAINT platform_orders_connection_external_key UNIQUE (connection_id, external_id),
  CONSTRAINT platform_orders_connection_fkey
    FOREIGN KEY (connection_id, tenant_id) REFERENCES public.platform_connections (id, tenant_id),
  CONSTRAINT platform_orders_decided_by_fkey
    FOREIGN KEY (decided_by_user_id, tenant_id) REFERENCES public.users (id, tenant_id)
    ON DELETE SET NULL (decided_by_user_id),
  CONSTRAINT platform_orders_money_adds_up CHECK (
    sale_total_cents::bigint + collect_extra_cents = collect_cents::bigint + platform_due_cents
    AND collect_extra_cents <= collect_cents
  ),
  -- Money at the door needs a way, or a flag that says it is not known (K3).
  CONSTRAINT platform_orders_collect_type_when_due CHECK (
    CASE WHEN collect_cents = 0 THEN collect_type IS NULL
         ELSE collect_type IS NOT NULL OR 'payment_unclear' = ANY (flags) END
  ),
  -- K9: after the clean-up nothing personal is left, the notes inside `items` included
  -- (key `note`, at any depth), nor the addresses that carry the order token.
  CONSTRAINT platform_orders_contact_purged CHECK (
    contact_purged_at IS NULL
    OR (num_nonnulls(customer_name, customer_phone, delivery_address, delivery_directions, customer_note, callback_urls) = 0
        AND NOT jsonb_path_exists(items, '$.**.note ? (@ != null)'))
  )
);
-- What the counter screen and the worker look for.
CREATE INDEX IF NOT EXISTS platform_orders_open_idx
  ON public.platform_orders (tenant_id, created_at)
  WHERE status IN ('pending', 'accepting', 'rejecting');
-- The nightly clean-up of personal data (K9).
CREATE INDEX IF NOT EXISTS platform_orders_contact_idx
  ON public.platform_orders (tenant_id, created_at)
  WHERE contact_purged_at IS NULL;

-- === platform_outbox ===
CREATE TABLE IF NOT EXISTS public.platform_outbox (
  id                UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         UUID        NOT NULL REFERENCES public.tenants(id),
  platform_order_id UUID        NOT NULL,
  kind              TEXT        NOT NULL
    CONSTRAINT platform_outbox_kind_check CHECK (
      kind IN ('accept', 'reject', 'prepared', 'picked_up', 'delivered', 'cancel')
    ),
  status            TEXT        NOT NULL DEFAULT 'queued'
    CONSTRAINT platform_outbox_status_check CHECK (status IN ('queued', 'done', 'failed')),
  attempts          SMALLINT    NOT NULL DEFAULT 0
    CONSTRAINT platform_outbox_attempts_check CHECK (attempts >= 0),
  next_attempt_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- HTTP status or our own code; never the platform's answer (K11).
  last_error        TEXT        NULL
    CONSTRAINT platform_outbox_last_error_check CHECK (last_error ~ '^[A-Za-z0-9_]{1,64}$'),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT platform_outbox_order_kind_key UNIQUE (platform_order_id, kind),
  CONSTRAINT platform_outbox_order_fkey
    FOREIGN KEY (platform_order_id, tenant_id) REFERENCES public.platform_orders (id, tenant_id)
);
CREATE INDEX IF NOT EXISTS platform_outbox_queue_idx
  ON public.platform_outbox (tenant_id, next_attempt_at) WHERE status = 'queued';

-- === platform_product_links ===
CREATE TABLE IF NOT EXISTS public.platform_product_links (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID        NOT NULL REFERENCES public.tenants(id),
  connection_id       UUID        NOT NULL,
  external_product_id TEXT        NOT NULL
    CONSTRAINT platform_product_links_external_length CHECK (char_length(external_product_id) BETWEEN 1 AND 255),
  product_id          UUID        NOT NULL,
  variant_id          UUID        NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT platform_product_links_connection_external_key UNIQUE (connection_id, external_product_id),
  CONSTRAINT platform_product_links_connection_fkey
    FOREIGN KEY (connection_id, tenant_id) REFERENCES public.platform_connections (id, tenant_id),
  -- A deleted product or portion takes its link with it: the item is then printed under
  -- the platform's name (K10), which is right; blocking the menu would not be.
  CONSTRAINT platform_product_links_product_fkey
    FOREIGN KEY (product_id, tenant_id) REFERENCES public.products (id, tenant_id) ON DELETE CASCADE,
  CONSTRAINT platform_product_links_variant_fkey
    FOREIGN KEY (variant_id, tenant_id) REFERENCES public.product_variants (id, tenant_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS platform_product_links_product_idx
  ON public.platform_product_links (product_id, tenant_id);
CREATE INDEX IF NOT EXISTS platform_product_links_variant_idx
  ON public.platform_product_links (variant_id, tenant_id) WHERE variant_id IS NOT NULL;

-- === orders, order_items ===
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS channel           TEXT NULL,
  ADD COLUMN IF NOT EXISTS platform_order_id UUID NULL;

ALTER TABLE public.orders
  DROP CONSTRAINT IF EXISTS orders_channel_check,
  DROP CONSTRAINT IF EXISTS orders_platform_order_together,
  DROP CONSTRAINT IF EXISTS orders_platform_order_fkey,
  DROP CONSTRAINT IF EXISTS orders_takeaway_customer_when_takeaway;
ALTER TABLE public.orders
  ADD CONSTRAINT orders_channel_check
    CHECK (channel IN ('yemeksepeti', 'trendyol_go')) NOT VALID,
  ADD CONSTRAINT orders_platform_order_together
    CHECK ((channel IS NULL) = (platform_order_id IS NULL)
           AND (platform_order_id IS NULL OR order_type = 'takeaway')) NOT VALID,
  ADD CONSTRAINT orders_platform_order_fkey
    FOREIGN KEY (platform_order_id, tenant_id) REFERENCES public.platform_orders (id, tenant_id) NOT VALID,
  -- K2: a platform order has no customer record, its contact is on platform_orders.
  ADD CONSTRAINT orders_takeaway_customer_when_takeaway
    CHECK (order_type <> 'takeaway' OR customer_id IS NOT NULL OR platform_order_id IS NOT NULL) NOT VALID;
ALTER TABLE public.orders VALIDATE CONSTRAINT orders_channel_check;
ALTER TABLE public.orders VALIDATE CONSTRAINT orders_platform_order_together;
ALTER TABLE public.orders VALIDATE CONSTRAINT orders_platform_order_fkey;
ALTER TABLE public.orders VALIDATE CONSTRAINT orders_takeaway_customer_when_takeaway;

-- K1: one platform order opens at most one bill.
CREATE UNIQUE INDEX IF NOT EXISTS orders_platform_order_uq
  ON public.orders (platform_order_id, tenant_id) WHERE platform_order_id IS NOT NULL;

ALTER TABLE public.order_items
  ADD COLUMN IF NOT EXISTS kitchen_override BOOLEAN NULL;

-- === Only a platform order carries platform money (K3) ===
-- INVOKER on purpose: the caller sees its own business only, like every other write.
CREATE OR REPLACE FUNCTION public.payments_platform_type_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  IF NEW.payment_type::text = 'platform' AND NOT EXISTS (
    SELECT 1 FROM public.orders o
     WHERE o.id = NEW.order_id AND o.tenant_id = NEW.tenant_id AND o.platform_order_id IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'payment_type platform yalnız platform siparişinde yazılır (ADR-067 K3)'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payments_platform_type_guard';
  END IF;
  RETURN NEW;
END;
$fn$;
DROP TRIGGER IF EXISTS payments_platform_type_guard ON public.payments;
CREATE TRIGGER payments_platform_type_guard
  BEFORE INSERT OR UPDATE OF payment_type, order_id, tenant_id ON public.payments
  FOR EACH ROW EXECUTE FUNCTION public.payments_platform_type_guard();

CREATE OR REPLACE FUNCTION public.refunds_platform_type_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  v_paid text;
BEGIN
  SELECT p.payment_type::text INTO v_paid
    FROM public.payments p WHERE p.id = NEW.payment_id AND p.tenant_id = NEW.tenant_id;
  -- No such payment: the foreign key says so.
  IF v_paid IS NOT NULL AND (v_paid = 'platform') <> (NEW.refund_type::text = 'platform') THEN
    RAISE EXCEPTION 'platform ödemesi yalnız platform olarak iade edilir (ADR-067 K3)'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'refunds_platform_type_guard';
  END IF;
  RETURN NEW;
END;
$fn$;
DROP TRIGGER IF EXISTS refunds_platform_type_guard ON public.refunds;
CREATE TRIGGER refunds_platform_type_guard
  BEFORE INSERT ON public.refunds
  FOR EACH ROW EXECUTE FUNCTION public.refunds_platform_type_guard();

-- The other side of the same rule: the link is written once, when the bill is opened (K1).
-- Without this, platform money could end up on an ordinary bill.
CREATE OR REPLACE FUNCTION public.orders_platform_link_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  IF NEW.platform_order_id IS DISTINCT FROM OLD.platform_order_id OR NEW.channel IS DISTINCT FROM OLD.channel THEN
    RAISE EXCEPTION 'siparişin platform bağı sonradan değişmez (ADR-067 K1)'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'orders_platform_link_guard';
  END IF;
  RETURN NEW;
END;
$fn$;
DROP TRIGGER IF EXISTS orders_platform_link_guard ON public.orders;
CREATE TRIGGER orders_platform_link_guard
  BEFORE UPDATE OF platform_order_id, channel ON public.orders
  FOR EACH ROW EXECUTE FUNCTION public.orders_platform_link_guard();

-- K6.4: our key is sent to these addresses → they may be emptied, never replaced.
-- (Functions named `platform_*` belong to the admin screen; the check of 087 says so.)
CREATE OR REPLACE FUNCTION public.delivery_callback_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $fn$
BEGIN
  IF NEW.callback_urls IS NOT NULL AND NEW.callback_urls IS DISTINCT FROM OLD.callback_urls THEN
    RAISE EXCEPTION 'geri bildirim adresi değiştirilemez, yalnız silinir (ADR-067 K6.4)'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'platform_orders_callback_guard';
  END IF;
  RETURN NEW;
END;
$fn$;
DROP TRIGGER IF EXISTS platform_orders_callback_guard ON public.platform_orders;
CREATE TRIGGER platform_orders_callback_guard
  BEFORE UPDATE OF callback_urls ON public.platform_orders
  FOR EACH ROW EXECUTE FUNCTION public.delivery_callback_guard();

-- === Row security, one policy per command (ADR-041) ===
DO $$
DECLARE
  t    TEXT;
  expr CONSTANT TEXT := '(tenant_id = nullif(current_setting(''app.current_tenant_id'', true), '''')::uuid)';
BEGIN
  FOREACH t IN ARRAY ARRAY['platform_connections', 'platform_orders', 'platform_outbox', 'platform_product_links'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_tenant_select', t);
    EXECUTE format('CREATE POLICY %I ON public.%I FOR SELECT USING %s', t || '_tenant_select', t, expr);
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_tenant_insert', t);
    EXECUTE format('CREATE POLICY %I ON public.%I FOR INSERT WITH CHECK %s', t || '_tenant_insert', t, expr);
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_tenant_update', t);
    EXECUTE format('CREATE POLICY %I ON public.%I FOR UPDATE USING %s WITH CHECK %s', t || '_tenant_update', t, expr, expr);
    -- Deleting: the purge of ADR-066 only; links are also removed on the settings screen.
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_tenant_purge', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_tenant_delete', t);
    IF t = 'platform_product_links' THEN
      EXECUTE format('CREATE POLICY %I ON public.%I FOR DELETE USING %s', t || '_tenant_delete', t, expr);
    ELSE
      EXECUTE format('CREATE POLICY %I ON public.%I FOR DELETE TO tenant_purger USING %s', t || '_tenant_purge', t, expr);
    END IF;

    EXECUTE format('REVOKE ALL ON public.%I FROM app_tenant, app_admin, app_signup, app_platform, cron_purger, ops_readonly, tenant_purger', t);
    EXECUTE format('GRANT SELECT ON public.%I TO app_tenant', t);
    IF t <> 'platform_connections' THEN
      EXECUTE format('GRANT INSERT ON public.%I TO app_tenant', t);
    END IF;
    EXECUTE format('GRANT SELECT, DELETE ON public.%I TO tenant_purger', t);

    EXECUTE format('DROP TRIGGER IF EXISTS %I ON public.%I', t || '_set_updated_at', t);
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.set_updated_at()', t || '_set_updated_at', t);
  END LOOP;
END
$$;

-- `verified_at` is NOT among them (K6.3): a restaurant must not be able to prove its own
-- claim. PR-3 adds the one function that stamps it.
GRANT INSERT (id, tenant_id, platform, external_supplier_id, external_vendor_id, status, auto_accept,
              auto_accept_prep_minutes, credentials_sealed, credentials_key_version)
  ON public.platform_connections TO app_tenant;
GRANT UPDATE (status, auto_accept, auto_accept_prep_minutes, credentials_sealed,
              credentials_key_version, updated_at)
  ON public.platform_connections TO app_tenant;
GRANT UPDATE (status, flags, collect_type, items, customer_name, customer_phone, delivery_address,
              delivery_directions, customer_note, contact_purged_at, prep_minutes, decided_at,
              decided_by_user_id, decided_source, reason_code, cancel_requested_at, callback_urls, updated_at)
  ON public.platform_orders TO app_tenant;
GRANT UPDATE (status, attempts, next_attempt_at, last_error, updated_at)
  ON public.platform_outbox TO app_tenant;
GRANT UPDATE (product_id, variant_id, updated_at), DELETE
  ON public.platform_product_links TO app_tenant;

GRANT SELECT (id, tenant_id, platform, external_supplier_id, external_vendor_id, status, verified_at,
              auto_accept, auto_accept_prep_minutes, credentials_key_version, created_at, updated_at)
  ON public.platform_connections TO ops_readonly;
GRANT SELECT (id, tenant_id, connection_id, external_id, external_code, status, is_test, delivery_mode,
              placed_at, expires_at, requested_for, sale_total_cents, vendor_discount_cents,
              platform_discount_cents, collect_cents, collect_extra_cents, platform_due_cents, collect_type,
              payment_label,
              flags, contact_purged_at, prep_minutes, decided_at, decided_by_user_id, decided_source,
              reason_code, cancel_requested_at, created_at, updated_at)
  ON public.platform_orders TO ops_readonly;
GRANT SELECT (id, tenant_id, platform_order_id, kind, status, attempts, next_attempt_at, last_error,
              created_at, updated_at)
  ON public.platform_outbox TO ops_readonly;
GRANT SELECT (id, tenant_id, connection_id, external_product_id, product_id, variant_id, created_at, updated_at)
  ON public.platform_product_links TO ops_readonly;
GRANT SELECT (channel, platform_order_id) ON public.orders TO ops_readonly;
GRANT SELECT (kitchen_override) ON public.order_items TO ops_readonly;

-- === The deletion list (ADR-066 K5) — same as TENANT_PURGE_ORDER in the registry ===
-- Its owner is migrator (091), so no change of role is needed; the EXECUTE rights stay.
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
    'platform_outbox', 'platform_orders', 'platform_product_links', 'platform_connections',
    'customer_phones', 'customer_addresses', 'customers',
    'product_attribute_groups', 'category_attribute_groups', 'product_variants', 'products',
    'attribute_options', 'attribute_groups', 'categories', 'tables', 'areas',
    'audit_logs', 'users', 'tenant_settings'
  ]::text[]
$fn$;

COMMENT ON TABLE public.platform_connections IS
  'ADR-067: işletmenin bir yemek platformundaki dükkânı. Doğrulanmadan (verified_at) açılamaz; anahtar şifreli durur, hiçbir uçtan geri okunmaz.';
COMMENT ON TABLE public.platform_orders IS
  'ADR-067 K1: platformdan gelen sipariş. Kabul edilene kadar yalnız burada durur; kabul edilince orders satırı açılır. Kişisel alanlar 30 gün sonra boşaltılır (K9).';
COMMENT ON TABLE public.platform_outbox IS
  'ADR-067 K1/K5: platforma iletilecek kabul, ret ve durum bildirimleri.';
COMMENT ON TABLE public.platform_product_links IS
  'ADR-067 K10: platformdaki ürün hangi ürünümüz. Eşlemesi olmayan ürün siparişi durdurmaz.';
COMMENT ON COLUMN public.orders.channel IS
  'ADR-067 K2: sipariş hangi platformdan geldi; NULL = restoranın kendi siparişi.';
COMMENT ON COLUMN public.orders.platform_order_id IS
  'ADR-067 K1/K2: kaynak platform siparişi. Tekil: bir platform siparişi en çok bir hesap açar.';
COMMENT ON COLUMN public.order_items.kitchen_override IS
  'ADR-067 K10: NULL = ürünün kategorisi karar verir; true = ürünü eşleşmese de mutfağa gider; false = gitmez (teslimat ücreti, platform farkı).';

-- === In-file verification (pattern of 085) — a REVOKE without effect is silent ===
DO $$
DECLARE
  t        TEXT;
  r        TEXT;
  p        TEXT;
  expected TEXT[];
  ihlal    TEXT[] := ARRAY[]::TEXT[];
BEGIN
  FOREACH t IN ARRAY ARRAY['platform_connections', 'platform_orders', 'platform_outbox', 'platform_product_links'] LOOP
    FOREACH r IN ARRAY ARRAY['app_tenant', 'cron_purger', 'app_admin', 'app_signup', 'app_platform', 'ops_readonly', 'tenant_purger'] LOOP
      expected := CASE
        WHEN r = 'app_tenant' AND t = 'platform_product_links' THEN ARRAY['SELECT', 'INSERT', 'DELETE']
        WHEN r = 'app_tenant' AND t = 'platform_connections' THEN ARRAY['SELECT']
        WHEN r = 'app_tenant' THEN ARRAY['SELECT', 'INSERT']
        WHEN r = 'tenant_purger' THEN ARRAY['SELECT', 'DELETE']
        ELSE ARRAY[]::TEXT[] END;
      FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'] LOOP
        IF has_table_privilege(r, 'public.' || t, p) <> (p = ANY (expected)) THEN
          ihlal := ihlal || format('%s: %s üzerinde %s yetkisi beklenen durumda değil', r, t, p);
        END IF;
      END LOOP;
      FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'REFERENCES'] LOOP
        CONTINUE WHEN (r = 'ops_readonly' AND p = 'SELECT') OR (r = 'app_tenant' AND p = 'UPDATE')
          OR (r = 'app_tenant' AND p = 'INSERT' AND t = 'platform_connections');
        IF NOT (p = ANY (expected)) AND has_any_column_privilege(r, 'public.' || t, p) THEN
          ihlal := ihlal || format('%s: %s üzerinde kolon düzeyi %s yetkisi var', r, t, p);
        END IF;
      END LOOP;
    END LOOP;
  END LOOP;

  -- Personal data and the sealed key stay out of reach of the support role.
  FOREACH p IN ARRAY ARRAY['customer_name', 'customer_phone', 'delivery_address', 'delivery_directions', 'customer_note', 'items', 'callback_urls'] LOOP
    IF has_column_privilege('ops_readonly', 'public.platform_orders', p, 'SELECT') THEN
      ihlal := ihlal || format('ops_readonly: platform_orders.%s okuyabiliyor', p);
    END IF;
  END LOOP;
  IF has_column_privilege('ops_readonly', 'public.platform_connections', 'credentials_sealed', 'SELECT') THEN
    ihlal := ihlal || 'ops_readonly: credentials_sealed okuyabiliyor'::TEXT;
  END IF;
  IF has_column_privilege('app_tenant', 'public.platform_connections', 'verified_at', 'INSERT')
     OR has_column_privilege('app_tenant', 'public.platform_connections', 'verified_at', 'UPDATE') THEN
    ihlal := ihlal || 'app_tenant: platform_connections.verified_at yazabiliyor'::TEXT;
  END IF;
  -- Amounts and identity are written once.
  FOREACH p IN ARRAY ARRAY['id', 'tenant_id', 'connection_id', 'external_id', 'is_test', 'sale_total_cents', 'vendor_discount_cents', 'platform_discount_cents', 'collect_cents', 'collect_extra_cents', 'platform_due_cents'] LOOP
    IF has_column_privilege('app_tenant', 'public.platform_orders', p, 'UPDATE') THEN
      ihlal := ihlal || format('app_tenant: platform_orders.%s değiştirebiliyor', p);
    END IF;
  END LOOP;

  IF cardinality(ihlal) > 0 THEN
    RAISE EXCEPTION 'ADR-067: yetkiler beklenen durumda değil: %', array_to_string(ihlal, '; ');
  END IF;
END
$$;

RESET lock_timeout;
