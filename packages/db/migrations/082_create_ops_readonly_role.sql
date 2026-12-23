-- 082_create_ops_readonly_role.sql
-- rollback-compat: additive
--
-- ADR-060 K1 (Accepted 2026-12-06), PR-1 — canlıda teşhis için salt-okur rol.
-- Rol burada NOLOGIN doğar (kimse bağlanamaz); LOGIN + oturum ayarları + peer
-- eşlemesi ADR-060 K5 gecesinde verilir.
--
-- YETKİ: yalnız SELECT ve yalnız aşağıdaki KOLONLAR. Tek kaynak
-- `packages/db/src/ops-readonly.ts`; CI ve M6 veritabanını o listeyle birebir
-- karşılaştırır. Varsayılan yetki verilmez → yeni tablo/kolon görünmez doğar.
-- Hiç görünmeyenler: müşteri adı/telefonu/adresi ve bunları taşıyabilen serbest
-- metinler, personel adı/e-postası, şifre/anahtar/belirteç özetleri, fiş içeriği.
-- RLS geçerlidir (NOBYPASSRLS): işletme seçilmeden 0 satır döner.
--
-- ADDITIVE: hiçbir kod yolu bu rolü kullanmaz → geri alma dosyası yazılmaz.

SET LOCAL lock_timeout = '3s';

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ops_readonly') THEN
    CREATE ROLE ops_readonly NOLOGIN NOBYPASSRLS NOCREATEDB NOCREATEROLE CONNECTION LIMIT 2;
  END IF;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

GRANT SELECT (
  id, tenant_id, created_at, created_by_user_id, valid_until, revoked_at, revoke_reason
) ON public.agent_registration_keys TO ops_readonly;
GRANT SELECT (
  id, tenant_id, created_at, last_seen_at, revoked_at, revoke_reason, display_name,
  declared_kinds, agent_version, registration_key_id
) ON public.agents TO ops_readonly;
GRANT SELECT (
  id, tenant_id, name, sort_order, deleted_at, created_at, updated_at
) ON public.areas TO ops_readonly;
GRANT SELECT (
  id, tenant_id, name, selection_type, is_required, sort_order, deleted_at, created_at,
  updated_at
) ON public.attribute_groups TO ops_readonly;
GRANT SELECT (
  id, tenant_id, group_id, name, extra_price_cents, is_default, sort_order, deleted_at,
  created_at, updated_at
) ON public.attribute_options TO ops_readonly;
GRANT SELECT (
  id, tenant_id, actor_user_id, event_type, entity_type, entity_id, payload, created_at
) ON public.audit_logs TO ops_readonly;
GRANT SELECT (
  id, tenant_id, customer_id, created_at, status, opened_order_id, station_user_id,
  received_at
) ON public.call_logs TO ops_readonly;
GRANT SELECT (
  id, tenant_id, created_at, created_by_user_id, valid_until, revoked_at, revoke_reason,
  last_used_at
) ON public.caller_bridge_keys TO ops_readonly;
GRANT SELECT (
  id, tenant_id, name, sort_order, deleted_at, created_at, updated_at, icon, color,
  kitchen_print, print_station
) ON public.categories TO ops_readonly;
GRANT SELECT (
  id, tenant_id, category_id, group_id, sort_order, created_at
) ON public.category_attribute_groups TO ops_readonly;
GRANT SELECT (
  id, tenant_id, deleted_at, created_at, updated_at, is_blacklisted, total_orders,
  last_order_at, legacy_v3_no
) ON public.customers TO ops_readonly;
GRANT SELECT (
  id, template, tenant_id, status, attempts, provider_message_id, error_code, created_at,
  last_queued_at, sent_at
) ON public.email_deliveries TO ops_readonly;
GRANT SELECT (
  document_kind, document_version, content_sha256, published_at, superseded_at
) ON public.legal_document_versions TO ops_readonly;
GRANT SELECT (
  id, tenant_id, order_item_id, attribute_group_id, attribute_option_id,
  group_name_snapshot, option_name_snapshot, extra_price_cents_snapshot, created_at
) ON public.order_item_attributes TO ops_readonly;
GRANT SELECT (
  id, tenant_id, order_id, batch_key, created_by_user_id, created_at
) ON public.order_item_batches TO ops_readonly;
GRANT SELECT (
  id, tenant_id, order_id, product_id, product_name, category_name_snapshot,
  unit_price_cents, quantity, total_cents, is_comped, created_at, created_by_user_id,
  status, variant_id_snapshot, variant_name_snapshot, variant_price_delta_cents_snapshot,
  updated_at
) ON public.order_items TO ops_readonly;
GRANT SELECT (
  tenant_id, business_date, last_no
) ON public.order_no_counters TO ops_readonly;
GRANT SELECT (
  id, tenant_id, table_id, customer_id, order_type, status, order_no, store_date,
  is_fully_comped, total_cents, created_at, updated_at, waiter_user_id, takeaway_stage,
  planned_payment_type, table_code_snapshot, area_name_snapshot, merged_into_order_id
) ON public.orders TO ops_readonly;
GRANT SELECT (
  payment_id, order_item_id, tenant_id, quantity, unit_price_cents_snapshot,
  line_total_cents, payer_no
) ON public.payment_items TO ops_readonly;
GRANT SELECT (
  id, tenant_id, order_id, payment_type, payment_scope, amount_cents, created_at,
  created_by_user_id, payer_no, cash_received_cents, change_amount_cents,
  tip_amount_cents, voided_at, voided_by_user_id, void_reason_code
) ON public.payments TO ops_readonly;
GRANT SELECT (
  id, name, run_on
) ON public.pgmigrations TO ops_readonly;
GRANT SELECT (
  id, tenant_id, status, created_at, updated_at, attempts, retry_at, last_error,
  target_agent_id, acknowledged_at, acknowledged_by_user_id, reprint_job_id
) ON public.print_jobs TO ops_readonly;
GRANT SELECT (
  id, tenant_id, product_id, group_id, sort_order, created_at
) ON public.product_attribute_groups TO ops_readonly;
GRANT SELECT (
  id, tenant_id, product_id, name, price_delta_cents, is_default, sort_order, deleted_at,
  created_at, updated_at
) ON public.product_variants TO ops_readonly;
GRANT SELECT (
  id, tenant_id, category_id, name, price_cents, deleted_at, created_at, updated_at,
  description, barcode, is_active, sort_order
) ON public.products TO ops_readonly;
GRANT SELECT (
  id, tenant_id, code, capacity, deleted_at, created_at, updated_at, area_id, display_no
) ON public.tables TO ops_readonly;
GRANT SELECT (
  tenant_id, timezone, created_at, updated_at, caller_id_station_user_id,
  caller_id_bypass_patterns, packing_auto_print_enabled
) ON public.tenant_settings TO ops_readonly;
GRANT SELECT (
  tenant_id, status, trial_ends_at, paid_until, locked_at, lock_reason, created_at,
  updated_at
) ON public.tenant_subscriptions TO ops_readonly;
GRANT SELECT (
  id, name, slug, deleted_at, created_at, updated_at
) ON public.tenants TO ops_readonly;
GRANT SELECT (
  id, tenant_id, role, created_at, updated_at
) ON public.users TO ops_readonly;

RESET lock_timeout;
