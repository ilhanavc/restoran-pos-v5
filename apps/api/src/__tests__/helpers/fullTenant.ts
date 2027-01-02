import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';

/**
 * ADR-066 K7 test 3 — a business with at least one row in EVERY table that is bound to a
 * business, the kept ones included, plus the hard cases: a chain of three merged bills,
 * a discount, a refund, a void, a waiting slip, records of a deleted user. The audit rows are
 * added by the test file itself.
 */
export interface FullTenant {
  id: string;
  adminId: string;
  lockedAt: Date;
}

const DAY_MS = 86_400_000;
export const daysAgo = (days: number): Date => new Date(Date.now() - days * DAY_MS);
const hex = (seed: string): string => createHash('sha256').update(seed).digest('hex');

/** Which point of the closing process the business has reached. */
export type Stage = 'approved' | 'closed';

export async function createFullTenant(c: PoolClient, stage: Stage | 'open'): Promise<FullTenant> {
  const t = randomUUID();
  const id = (): string => randomUUID();
  const [admin, waiter, customer, category, product, group, option, area, table, order, middle, last, takeaway, item, payment, agent, key, shop, platformOrder] =
    Array.from({ length: 19 }, id) as [string, ...string[]] & Record<number, string>;
  const q = (text: string, values: unknown[] = []): Promise<unknown> => c.query(text, values);
  const lockedAt = daysAgo(200);

  await q('INSERT INTO tenants (id, name, slug, created_at) VALUES ($1, $2, $3, $4)', [t, `Dolu ${t.slice(0, 4)}`, `full-${t.slice(0, 8)}`, daysAgo(400)]);
  await q(`INSERT INTO users (id, tenant_id, role, username, password_hash, email) VALUES
    ($2, $1, 'admin', $4, 'x', $5), ($3, $1, 'waiter', $6, 'x', NULL)`, [t, admin, waiter, `y-${t}`, `y-${t.slice(0, 8)}@example.test`, `g-${t}`]);
  await q('INSERT INTO tenant_settings (tenant_id, caller_id_station_user_id) VALUES ($1, $2)', [t, admin]);
  await q(`INSERT INTO customers (id, tenant_id, full_name) VALUES ($2, $1, 'Müşteri')`, [t, customer]);
  await q(`INSERT INTO customer_phones (id, tenant_id, customer_id, normalized_phone) VALUES (gen_random_uuid(), $1, $2, '905000000000')`, [t, customer]);
  await q(`INSERT INTO customer_addresses (id, tenant_id, customer_id, address_line) VALUES (gen_random_uuid(), $1, $2, 'Adres')`, [t, customer]);
  await q(`INSERT INTO categories (id, tenant_id, name) VALUES ($2, $1, 'Pideler')`, [t, category]);
  await q(`INSERT INTO products (id, tenant_id, category_id, name, price_cents) VALUES ($2, $1, $3, 'Pide', 10000)`, [t, product, category]);
  await q(`INSERT INTO product_variants (id, tenant_id, product_id, name, price_delta_cents) VALUES (gen_random_uuid(), $1, $2, 'Büyük', 100)`, [t, product]);
  await q(`INSERT INTO attribute_groups (id, tenant_id, name, selection_type) VALUES ($2, $1, 'Acı', 'single')`, [t, group]);
  await q(`INSERT INTO attribute_options (id, tenant_id, group_id, name) VALUES ($2, $1, $3, 'Az')`, [t, option, group]);
  await q('INSERT INTO product_attribute_groups (id, tenant_id, product_id, group_id) VALUES (gen_random_uuid(), $1, $2, $3)', [t, product, group]);
  await q('INSERT INTO category_attribute_groups (id, tenant_id, category_id, group_id) VALUES (gen_random_uuid(), $1, $2, $3)', [t, category, group]);
  await q(`INSERT INTO areas (id, tenant_id, name) VALUES ($2, $1, 'Salon')`, [t, area]);
  await q(`INSERT INTO tables (id, tenant_id, code, area_id) VALUES ($2, $1, 'M1', $3)`, [t, table, area]);
  // order → middle → last; `last` is paid, discounted and partly refunded.
  await q(`INSERT INTO orders (id, tenant_id, order_no, store_date, status, table_id, waiter_user_id, created_at,
      discount_type, discount_value, discount_by_name, discounted_at, discount_by_user_id) VALUES
    ($2, $1, 1, '2026-01-01', 'paid', $3, $4, $5, 'percent', 10, 'Patron', $5, $4)`, [t, last, table, waiter, daysAgo(210)]);
  await q(`INSERT INTO orders (id, tenant_id, order_no, store_date, status, merged_into_order_id, created_at) VALUES ($2, $1, 2, '2026-01-01', 'merged', $3, $4)`, [t, middle, last, daysAgo(210)]);
  await q(`INSERT INTO orders (id, tenant_id, order_no, store_date, status, merged_into_order_id, created_at) VALUES ($2, $1, 3, '2026-01-01', 'merged', $3, $4)`, [t, order, middle, daysAgo(210)]);
  await q(`INSERT INTO orders (id, tenant_id, order_no, store_date, status, order_type, customer_id, takeaway_stage, created_at)
    VALUES ($2, $1, 4, '2026-01-01', 'cancelled', 'takeaway', $3, 'preparing', $4)`, [t, takeaway, customer, daysAgo(210)]);
  await q(`INSERT INTO platform_connections (id, tenant_id, platform, external_vendor_id, verified_at) VALUES ($2, $1, 'yemeksepeti', $3, now())`, [t, shop, `v-${t}`]);
  await q(`INSERT INTO platform_orders (id, tenant_id, connection_id, external_id, external_code, status, delivery_mode, placed_at,
      sale_total_cents, collect_cents, platform_due_cents, items, customer_name, decided_by_user_id)
    VALUES ($2, $1, $3, 'tok', 'kod', 'accepted', 'vendor', now(), 9000, 0, 9000, '[]', 'Müşteri', $4)`, [t, platformOrder, shop, admin]);
  await q(`INSERT INTO platform_outbox (tenant_id, platform_order_id, kind) VALUES ($1, $2, 'accept')`, [t, platformOrder]);
  await q(`INSERT INTO platform_product_links (tenant_id, connection_id, external_product_id, product_id) VALUES ($1, $2, 'p1', $3)`, [t, shop, product]);
  await q(`INSERT INTO platform_closed_products (tenant_id, connection_id, external_product_id, closed_by_user_id) VALUES ($1, $2, 'p1', $3)`, [t, shop, admin]);
  await q(`INSERT INTO orders (id, tenant_id, order_no, store_date, status, order_type, takeaway_stage, channel, platform_order_id, created_at)
    VALUES (gen_random_uuid(), $1, 5, '2026-01-01', 'cancelled', 'takeaway', 'preparing', 'yemeksepeti', $2, $3)`, [t, platformOrder, daysAgo(210)]);
  await q(`INSERT INTO order_no_counters (tenant_id, business_date) VALUES ($1, '2026-01-01')`, [t]);
  await q('INSERT INTO order_item_batches (id, tenant_id, order_id, batch_key, created_by_user_id) VALUES (gen_random_uuid(), $1, $2, gen_random_uuid(), $3)', [t, last, waiter]);
  await q(`INSERT INTO order_items (id, tenant_id, order_id, product_id, product_name, category_name_snapshot, unit_price_cents, total_cents, created_by_user_id)
    VALUES ($2, $1, $3, $4, 'Pide', 'Pideler', 10000, 10000, $5)`, [t, item, last, product, waiter]);
  await q(`INSERT INTO order_item_attributes (id, tenant_id, order_item_id, attribute_group_id, attribute_option_id, group_name_snapshot, option_name_snapshot, extra_price_cents_snapshot)
    VALUES (gen_random_uuid(), $1, $2, $3, $4, 'Acı', 'Az', 0)`, [t, item, group, option]);
  await q(`INSERT INTO payments (id, tenant_id, order_id, payment_type, payment_scope, amount_cents, idempotency_key, created_by_user_id, voided_at, void_reason_code, voided_by_user_id) VALUES
    ($2, $1, $3, 'cash', 'full', 9000, gen_random_uuid(), $4, NULL, NULL, NULL),
    (gen_random_uuid(), $1, $3, 'card', 'full', 9000, gen_random_uuid(), $4, now(), 'duplicate', $4)`, [t, payment, last, admin]);
  await q(`INSERT INTO payment_items (tenant_id, payment_id, order_item_id, quantity, unit_price_cents_snapshot, line_total_cents) VALUES ($1, $2, $3, 1, 9000, 9000)`, [t, payment, item]);
  await q(`INSERT INTO refunds (tenant_id, payment_id, amount_cents, refund_type, reason_code, store_date, idempotency_key, created_by_user_id)
    VALUES ($1, $2, 500, 'cash', 'complaint', '2026-01-02', gen_random_uuid(), $3)`, [t, payment, admin]);
  await q(`INSERT INTO agent_registration_keys (id, tenant_id, key_hash, created_by_user_id) VALUES ($2, $1, 'x', $3)`, [t, key, admin]);
  await q(`INSERT INTO agents (id, tenant_id, device_fingerprint, api_key_hash, registration_key_id) VALUES ($2, $1, $3, 'x', $4)`, [t, agent, `d-${t}`, key]);
  await q(`INSERT INTO caller_bridge_keys (id, tenant_id, key_hash, created_by_user_id) VALUES (gen_random_uuid(), $1, decode($2, 'hex'), $3)`, [t, hex(`bridge-${t}`), admin]);
  await q('INSERT INTO print_jobs (id, tenant_id, target_agent_id) VALUES (gen_random_uuid(), $1, $2)', [t, agent]);
  await q(`INSERT INTO call_logs (id, tenant_id, normalized_phone, status, customer_id, opened_order_id) VALUES (gen_random_uuid(), $1, '905000000000', 'opened_order', $2, $3)`, [t, customer, takeaway]);
  await q(`INSERT INTO refresh_tokens (id, tenant_id, user_id, token_hash, family_id, expires_at) VALUES (gen_random_uuid(), $1, $2, decode($3, 'hex'), gen_random_uuid(), now() + interval '1 day')`, [t, admin, hex(`rt-${t}`)]);
  await q(`INSERT INTO account_link_tokens (tenant_id, user_id, purpose, token_hash, expires_at) VALUES ($1, $2, 'password_reset', $3, now() + interval '1 hour')`, [t, admin, hex(`al-${t}`)]);
  await q(`INSERT INTO login_challenges (tenant_id, user_id, purpose, challenge_hash, code_hash, expires_at) VALUES ($1, $2, 'login', $3, $4, now() + interval '1 hour')`, [t, admin, hex(`lc-${t}`), hex(`cc-${t}`)]);
  await q(`INSERT INTO trusted_devices (tenant_id, user_id, token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')`, [t, admin, hex(`td-${t}`)]);
  await q('INSERT INTO tenant_exports (tenant_id, requested_by_user_id) VALUES ($1, $2)', [t, admin]);
  // What stays.
  await q(`INSERT INTO email_deliveries (idempotency_key, template, recipient_hmac, tenant_id) VALUES ($2, 'subscription.locked', $3, $1)`, [t, `full:${t}`, hex(t)]);
  await q('INSERT INTO signup_fingerprints (email_hmac, tenant_id) VALUES ($2, $1)', [t, hex(`fp-${t}`)]);
  await q(`INSERT INTO signup_invites (invite_hash, expires_at, used_at, used_tenant_id) VALUES ($2, now() + interval '1 day', now(), $1)`, [t, hex(`in-${t}`)]);
  await q(`INSERT INTO legal_document_versions (document_kind, document_version, content_sha256, superseded_at) VALUES ('terms', $1, $2, now())`, ['2026-01-01', hex(`doc-${t}`)]);
  await q(`INSERT INTO legal_acceptances (tenant_id, user_id, email_hmac, document_kind, document_version, content_sha256, accepted_at, ip_hmac, via)
    VALUES ($1, $2, $3, 'terms', $4, $5, now(), $3, 'signup')`, [t, admin, hex(t), '2026-01-01', hex(`doc-${t}`)]);
  await q(`INSERT INTO platform_events (operator_id, event_type, tenant_id, request_id, request_hash, result, ends_after)
    SELECT o.id, 'subscription.trial_extended', $1, gen_random_uuid(), $2, '{}', now() FROM platform_operators o LIMIT 1`, [t, hex(`pe-${t}`)]);

  if (stage === 'open') {
    await q(`INSERT INTO tenant_subscriptions (tenant_id, status, paid_until) VALUES ($1, 'active', now() + interval '30 days')`, [t]);
    await q(`INSERT INTO tenant_closures (tenant_id, locked_at, tenant_created_at) VALUES ($1, $2, $2)`, [t, daysAgo(300)]);
  } else {
    await q(`INSERT INTO tenant_subscriptions (tenant_id, status, locked_at, lock_reason) VALUES ($1, 'locked', $2, 'paid_period_expired')`, [t, lockedAt]);
    await q(
      `INSERT INTO tenant_closures (tenant_id, locked_at, tenant_created_at, notice_30_sent_at, notice_30_via, notice_7_sent_at, notice_7_via,
         purge_due_at, confirmed_at, confirmed_by, closed_at) VALUES ($1, $2, $3, $4, 'email', $5, 'email', $6, $7, 'ilhan', $8)`,
      [t, lockedAt, daysAgo(400), daysAgo(120), daysAgo(97), daysAgo(90), daysAgo(80), stage === 'closed' ? daysAgo(3) : null],
    );
    if (stage === 'closed') await q('UPDATE tenants SET deleted_at = $2 WHERE id = $1', [t, daysAgo(3)]);
  }
  return { id: t, adminId: admin, lockedAt };
}
