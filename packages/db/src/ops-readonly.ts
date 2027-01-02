import { sql, type QueryExecutorProvider } from 'kysely';

/**
 * ADR-060 K1 — what the read-only diagnosis role `ops_readonly` may see.
 * The ONLY list: migration 082 grants exactly these columns, the CI test and the
 * startup check (M6) compare the database with it. A new table or column stays
 * invisible until someone adds it here AND grants it in a migration.
 *
 * Left out on purpose: customer names/phones/addresses and every free-text field
 * that can hold them, staff names and e-mails, password/key/token hashes, HMACs,
 * slip contents (`print_jobs.payload` carries the printed address) and audit
 * details (`audit_logs.payload` keeps raw report queries and receipt texts).
 */
export const OPS_READONLY_ROLE = 'ops_readonly';
export const OPS_READONLY_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  agent_registration_keys: [
    'id',
    'tenant_id',
    'created_at',
    'created_by_user_id',
    'valid_until',
    'revoked_at',
    'revoke_reason',
  ],
  agents: [
    'id',
    'tenant_id',
    'created_at',
    'last_seen_at',
    'revoked_at',
    'revoke_reason',
    'display_name',
    'declared_kinds',
    'agent_version',
    'registration_key_id',
  ],
  areas: ['id', 'tenant_id', 'name', 'sort_order', 'deleted_at', 'created_at', 'updated_at'],
  attribute_groups: [
    'id',
    'tenant_id',
    'name',
    'selection_type',
    'is_required',
    'sort_order',
    'deleted_at',
    'created_at',
    'updated_at',
  ],
  attribute_options: [
    'id',
    'tenant_id',
    'group_id',
    'name',
    'extra_price_cents',
    'is_default',
    'sort_order',
    'deleted_at',
    'created_at',
    'updated_at',
  ],
  audit_logs: [
    'id',
    'tenant_id',
    'actor_user_id',
    'event_type',
    'entity_type',
    'entity_id',
    'created_at',
  ],
  call_logs: [
    'id',
    'tenant_id',
    'customer_id',
    'created_at',
    'status',
    'opened_order_id',
    'station_user_id',
    'received_at',
  ],
  caller_bridge_keys: [
    'id',
    'tenant_id',
    'created_at',
    'created_by_user_id',
    'valid_until',
    'revoked_at',
    'revoke_reason',
    'last_used_at',
  ],
  categories: [
    'id',
    'tenant_id',
    'name',
    'sort_order',
    'deleted_at',
    'created_at',
    'updated_at',
    'icon',
    'color',
    'kitchen_print',
    'print_station',
  ],
  category_attribute_groups: [
    'id',
    'tenant_id',
    'category_id',
    'group_id',
    'sort_order',
    'created_at',
  ],
  customers: [
    'id',
    'tenant_id',
    'deleted_at',
    'created_at',
    'updated_at',
    'is_blacklisted',
    'total_orders',
    'last_order_at',
  ],
  email_deliveries: [
    'id',
    'template',
    'tenant_id',
    'status',
    'attempts',
    'provider_message_id',
    'error_code',
    'created_at',
    'last_queued_at',
    'sent_at',
  ],
  legal_document_versions: [
    'document_kind',
    'document_version',
    'content_sha256',
    'published_at',
    'superseded_at',
  ],
  order_item_attributes: [
    'id',
    'tenant_id',
    'order_item_id',
    'attribute_group_id',
    'attribute_option_id',
    'group_name_snapshot',
    'option_name_snapshot',
    'extra_price_cents_snapshot',
    'created_at',
  ],
  order_item_batches: [
    'id',
    'tenant_id',
    'order_id',
    'batch_key',
    'created_by_user_id',
    'created_at',
  ],
  order_items: [
    'id',
    'tenant_id',
    'order_id',
    'product_id',
    'product_name',
    'category_name_snapshot',
    'unit_price_cents',
    'quantity',
    'total_cents',
    'is_comped',
    'created_at',
    'created_by_user_id',
    'status',
    'variant_id_snapshot',
    'variant_name_snapshot',
    'variant_price_delta_cents_snapshot',
    'updated_at',
    'kitchen_override',
  ],
  order_no_counters: ['tenant_id', 'business_date', 'last_no'],
  orders: [
    'id',
    'tenant_id',
    'table_id',
    'customer_id',
    'order_type',
    'status',
    'order_no',
    'store_date',
    'is_fully_comped',
    'total_cents',
    'created_at',
    'updated_at',
    'waiter_user_id',
    'takeaway_stage',
    'planned_payment_type',
    'table_code_snapshot',
    'area_name_snapshot',
    'merged_into_order_id',
    'discount_type',
    'discount_value',
    'discount_cents',
    'discount_by_user_id',
    'discounted_at',
    'channel',
    'platform_order_id',
  ],
  payment_items: [
    'payment_id',
    'order_item_id',
    'tenant_id',
    'quantity',
    'unit_price_cents_snapshot',
    'line_total_cents',
    'payer_no',
  ],
  payments: [
    'id',
    'tenant_id',
    'order_id',
    'payment_type',
    'payment_scope',
    'amount_cents',
    'created_at',
    'created_by_user_id',
    'payer_no',
    'cash_received_cents',
    'change_amount_cents',
    'tip_amount_cents',
    'voided_at',
    'voided_by_user_id',
    'void_reason_code',
  ],
  pgmigrations: ['id', 'name', 'run_on'],
  // ADR-067 K9, K11: no contact, note, line item, callback address or sealed key.
  platform_connections: [
    'id',
    'tenant_id',
    'platform',
    'external_supplier_id',
    'external_vendor_id',
    'status',
    'verified_at',
    'auto_accept',
    'auto_accept_prep_minutes',
    'credentials_key_version',
    'created_at',
    'updated_at',
    'polled_at',
    'synced_at',
    'on_since',
    'close_when_offline',
    'shop_closing',
    'shop_closing_since',
    'shop_paused_until',
  ],
  platform_orders: [
    'id',
    'tenant_id',
    'connection_id',
    'external_id',
    'external_code',
    'status',
    'is_test',
    'delivery_mode',
    'placed_at',
    'expires_at',
    'requested_for',
    'sale_total_cents',
    'vendor_discount_cents',
    'platform_discount_cents',
    'collect_cents',
    'collect_extra_cents',
    'platform_due_cents',
    'collect_type',
    'payment_label',
    'flags',
    'contact_purged_at',
    'prep_minutes',
    'decided_at',
    'decided_by_user_id',
    'decided_source',
    'reason_code',
    'cancel_requested_at',
    'cancelled_items',
    'acknowledged_version',
    'created_at',
    'updated_at',
  ],
  platform_outbox: [
    'id',
    'tenant_id',
    'platform_order_id',
    'kind',
    'status',
    'attempts',
    'next_attempt_at',
    'last_error',
    'created_at',
    'updated_at',
  ],
  platform_closed_products: [
    'id',
    'tenant_id',
    'connection_id',
    'external_product_id',
    'reopen_at',
    'closed_by_user_id',
    'created_at',
    'updated_at',
  ],
  platform_product_links: [
    'id',
    'tenant_id',
    'connection_id',
    'external_product_id',
    'product_id',
    'variant_id',
    'created_at',
    'updated_at',
  ],
  print_jobs: [
    'id',
    'tenant_id',
    'status',
    'created_at',
    'updated_at',
    'attempts',
    'retry_at',
    'last_error',
    'target_agent_id',
    'acknowledged_at',
    'acknowledged_by_user_id',
    'reprint_job_id',
  ],
  product_attribute_groups: [
    'id',
    'tenant_id',
    'product_id',
    'group_id',
    'sort_order',
    'created_at',
  ],
  product_variants: [
    'id',
    'tenant_id',
    'product_id',
    'name',
    'price_delta_cents',
    'is_default',
    'sort_order',
    'deleted_at',
    'created_at',
    'updated_at',
  ],
  products: [
    'id',
    'tenant_id',
    'category_id',
    'name',
    'price_cents',
    'deleted_at',
    'created_at',
    'updated_at',
    'description',
    'barcode',
    'is_active',
    'sort_order',
  ],
  protected_tenants: ['tenant_id', 'created_at'],
  refunds: [
    'id',
    'tenant_id',
    'payment_id',
    'amount_cents',
    'refund_type',
    'reason_code',
    'store_date',
    'created_by_user_id',
    'created_at',
  ],
  tables: [
    'id',
    'tenant_id',
    'code',
    'capacity',
    'deleted_at',
    'created_at',
    'updated_at',
    'area_id',
    'display_no',
  ],
  // Without `confirmed_by`: it names a person.
  tenant_closures: [
    'tenant_id',
    'locked_at',
    'tenant_created_at',
    'notice_30_sent_at',
    'notice_30_via',
    'notice_7_sent_at',
    'notice_7_via',
    'purge_due_at',
    'held_at',
    'hold_reason',
    'confirmed_at',
    'closed_at',
    'purged_at',
    'purged_counts',
    'created_at',
  ],
  tenant_exports: [
    'id',
    'tenant_id',
    'requested_by_user_id',
    'status',
    'row_count',
    'size_bytes',
    'expires_at',
    'download_count',
    'created_at',
  ],
  tenant_settings: [
    'tenant_id',
    'timezone',
    'created_at',
    'updated_at',
    'caller_id_station_user_id',
    'caller_id_bypass_patterns',
    'packing_auto_print_enabled',
  ],
  tenant_subscriptions: [
    'tenant_id',
    'status',
    'trial_ends_at',
    'paid_until',
    'locked_at',
    'lock_reason',
    'created_at',
    'updated_at',
  ],
  tenants: ['id', 'name', 'slug', 'deleted_at', 'created_at', 'updated_at'],
  users: ['id', 'tenant_id', 'role', 'created_at', 'updated_at'],
};

export interface OpsReadonlyFacts {
  /** null when the role does not exist. */
  readonly role: { readonly elevated: boolean; readonly memberships: number } | null;
  /** `table.column` pairs the role can SELECT, over every non-system relation. */
  readonly readable: readonly string[];
  /** `object: PRIVILEGE` for anything beyond SELECT on a relation. */
  readonly writable: readonly string[];
  /** SECURITY DEFINER functions the role can execute. */
  readonly functions: readonly string[];
}

export async function readOpsReadonlyFacts(db: QueryExecutorProvider): Promise<OpsReadonlyFacts> {
  const roles = await sql<{ elevated: boolean; memberships: number }>`
    SELECT (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication) AS elevated,
           (SELECT count(*)::int FROM pg_auth_members m WHERE m.member = r.oid) AS memberships
      FROM pg_roles r WHERE rolname = ${OPS_READONLY_ROLE}
  `.execute(db);
  const role = roles.rows[0] ?? null;
  // has_*_privilege raises on an unknown role.
  if (role === null) return { role, readable: [], writable: [], functions: [] };
  const relations = sql`
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
       AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname !~ '^pg_(toast|temp_)'`;
  const [readable, writable, functions, creatable] = await Promise.all([
    sql<{ x: string }>`
      SELECT CASE WHEN rel.nspname = 'public' THEN '' ELSE rel.nspname || '.' END
             || rel.relname || '.' || a.attname AS x
        FROM (SELECT c.oid, c.relname, n.nspname ${relations}) rel
        JOIN pg_attribute a ON a.attrelid = rel.oid AND a.attnum > 0 AND NOT a.attisdropped
       WHERE has_column_privilege(${OPS_READONLY_ROLE}, rel.oid, a.attnum, 'SELECT')
       ORDER BY 1`.execute(db),
    sql<{ x: string }>`
      SELECT rel.relname || ': ' || p AS x
        FROM (SELECT c.oid, c.relname ${relations}) rel
       CROSS JOIN unnest(ARRAY['INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN']) AS p
       WHERE has_table_privilege(${OPS_READONLY_ROLE}, rel.oid, p)
          OR (p IN ('INSERT','UPDATE','REFERENCES')
              AND has_any_column_privilege(${OPS_READONLY_ROLE}, rel.oid, p))
       ORDER BY 1`.execute(db),
    sql<{ x: string }>`
      SELECT p.oid::regprocedure::text AS x
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE p.prosecdef AND n.nspname <> 'pg_catalog'
         AND has_function_privilege(${OPS_READONLY_ROLE}, p.oid, 'EXECUTE')
       ORDER BY 1`.execute(db),
    sql<{ x: string }>`
      SELECT 'schema ' || n.nspname || ': CREATE' AS x FROM pg_namespace n
       WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
         AND has_schema_privilege(${OPS_READONLY_ROLE}, n.oid, 'CREATE')
       UNION ALL
      SELECT 'sequence ' || c.relname || ': ' || p
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       CROSS JOIN unnest(ARRAY['USAGE','SELECT','UPDATE']) AS p
       WHERE c.relkind = 'S' AND n.nspname !~ '^pg_'
         AND has_sequence_privilege(${OPS_READONLY_ROLE}, c.oid, p)
       ORDER BY 1`.execute(db),
  ]);
  const values = (r: { rows: { x: string }[] }): string[] => r.rows.map((row) => row.x);
  return {
    role,
    readable: values(readable),
    writable: [...values(writable), ...values(creatable)],
    functions: values(functions),
  };
}

/** Turkish findings for the log line; empty = exactly the expected access. */
export function checkOpsReadonly(facts: OpsReadonlyFacts): string[] {
  if (facts.role === null) return ['ops_readonly rolü yok (mig 082 uygulanmamış ya da rol silinmiş)'];
  const expected = new Set(
    Object.entries(OPS_READONLY_COLUMNS).flatMap(([t, cols]) => cols.map((c) => `${t}.${c}`)),
  );
  const actual = new Set(facts.readable);
  return [
    ...(facts.role.elevated ? ['ops_readonly yükseltilmiş yetki taşıyor (SUPERUSER/BYPASSRLS/CREATE…)'] : []),
    ...(facts.role.memberships > 0 ? ['ops_readonly başka bir rolün üyesi'] : []),
    ...[...actual].filter((x) => !expected.has(x)).map((x) => `izinsiz okuma: ${x}`),
    ...[...expected].filter((x) => !actual.has(x)).map((x) => `beklenen okuma yok: ${x}`),
    ...facts.writable.map((x) => `yazma yetkisi: ${x}`),
    ...facts.functions.map((x) => `fonksiyon yetkisi: ${x}`),
  ];
}
