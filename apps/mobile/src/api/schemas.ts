import { isOneDiscount } from '@restoran-pos/shared-domain';
import {
  ProductWithVariantsSchema,
  type Area,
  type Category,
} from '@restoran-pos/shared-types';
import { z } from 'zod';

import type { ApiActiveOrder, ApiOrderItem } from './orders';
import type { ApiTable } from './tables';

/**
 * Network-boundary zod schemas + casing bridge (ADR-026 Amendment 2026-06-29
 * PR-5d B). Verified empirically against the real backend routes+repos:
 *  - auth/products are camelCase (shared-types schemas reusable),
 *  - areas + menu/categories serialize raw **snake_case** repo rows, so we parse
 *    a local snake schema and MAP to the camelCase `Area`/`Category` the screens
 *    consume (mock parity preserved),
 *  - tables + order items are snake_case; the order item schema is a SUBSET —
 *    zod strips the 10+ extra wire columns by default (do NOT call `.strict()`).
 *
 * Money is integer kuruş; timestamps arrive as ISO strings over JSON.
 */

// ── Areas (GET /areas → snake_case, no icon/color) ─────────────────────────────
const AreaRowSchema = z.object({
  id: z.string(),
  tenant_id: z.string(),
  name: z.string(),
  sort_order: z.number(),
  deleted_at: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
});

export const AreasResponseSchema = z.object({
  data: z.object({ areas: z.array(AreaRowSchema) }),
});

export function mapArea(row: z.infer<typeof AreaRowSchema>): Area {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    name: row.name,
    sortOrder: row.sort_order,
    deletedAt: row.deleted_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// ── Menu categories (GET /menu/categories → snake_case, +kitchen_print, no vat) ─
const CategoryRowSchema = z.object({
  id: z.string(),
  tenant_id: z.string(),
  name: z.string(),
  sort_order: z.number(),
  icon: z.string(),
  color: z.string(),
  deleted_at: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
});

export const MenuCategoriesResponseSchema = z.object({
  data: z.object({ categories: z.array(CategoryRowSchema) }),
});

export function mapCategory(row: z.infer<typeof CategoryRowSchema>): Category {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    name: row.name,
    sortOrder: row.sort_order,
    // `vat_rate_bps` is not on the wire (MVP scope). The waiter catalog never
    // reads it; supply 0 to satisfy the shared `Category` type (cosmetic).
    vatRateBps: 0,
    // `icon`/`color` are DB-constrained strings (Migration 012) within the
    // shared enum/palette; cast at the boundary.
    icon: row.icon as Category['icon'],
    color: row.color as Category['color'],
    deletedAt: row.deleted_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// ── Menu products (GET /products → camelCase via toProduct/toVariant) ──────────
export const ProductsResponseSchema = z.object({
  data: z.object({ products: z.array(ProductWithVariantsSchema) }),
});

// ── Effective attribute groups (ADR-026 Amendment 3 K5) ────────────────────────
// GET /products/:id/attribute-groups/effective-with-options → snake_case rows
// (same source the web OrderProductDetailModal uses; NO new endpoint). Consumed
// by the mobile line-detail modal for the Özellikler section.
const AttributeOptionRowSchema = z.object({
  id: z.string(),
  group_id: z.string(),
  name: z.string(),
  extra_price_cents: z.number(),
  is_default: z.boolean(),
  sort_order: z.number(),
});

const EffectiveAttributeGroupRowSchema = z.object({
  id: z.string(),
  name: z.string(),
  selection_type: z.enum(['single', 'multiple']),
  is_required: z.boolean(),
  sort_order: z.number(),
  options: z.array(AttributeOptionRowSchema),
});

export type AttributeOptionRow = z.infer<typeof AttributeOptionRowSchema>;
export type EffectiveAttributeGroupRow = z.infer<
  typeof EffectiveAttributeGroupRowSchema
>;

export const EffectiveAttributeGroupsResponseSchema = z.object({
  data: z.object({ groups: z.array(EffectiveAttributeGroupRowSchema) }),
});

// ── Tables (GET /tables → snake_case projection; mirrors ApiTable) ─────────────
const ApiTableSchema = z.object({
  id: z.string(),
  tenant_id: z.string(),
  code: z.string(),
  capacity: z.number().nullable(),
  area_id: z.string().nullable(),
  // ADR-009 Amendment 2026-06-30 Karar A — kalıcı per-bölge görüntü numarası.
  display_no: z.number().nullable(),
  status: z.enum(['available', 'occupied', 'reserved', 'cleaning']),
  deleted_at: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
  active_order_id: z.string().nullable(),
  // PostgreSQL SUM()/aggregate projections arrive as STRINGS over the wire
  // (pg returns numeric/bigint as text); coerce to number. `.nullable()`
  // short-circuits on null (empty table) before coercion.
  active_order_total_cents: z.coerce.number().nullable(),
  active_order_paid_total_cents: z.coerce.number().nullable(),
  active_order_started_at: z.string().nullable(),
  active_waiter_name: z.string().nullable(),
});

export const TablesResponseSchema = z.object({
  data: z.object({ tables: z.array(ApiTableSchema) }),
});

// `z.infer` of ApiTableSchema is structurally ApiTable.
export function asApiTables(parsed: z.infer<typeof TablesResponseSchema>): ApiTable[] {
  return parsed.data.tables;
}

// ── Orders ─────────────────────────────────────────────────────────────────────
/** Order statuses that count as an OPEN bill (table occupied) — web parity. */
export const ACTIVE_ORDER_STATUSES: ReadonlySet<string> = new Set([
  'open',
  'sent_to_kitchen',
  'partially_served',
  'served',
  'billed',
]);

const OrderRowSchema = z.object({
  id: z.string(),
  table_id: z.string().nullable(),
  // OrderStatus is left loose (z.string) so a future backend status never breaks
  // the parse; the active filter uses ACTIVE_ORDER_STATUSES above.
  status: z.string(),
  total_cents: z.number(),
  // ADR-064 — display only. An older server does not send them and a newer one may
  // know other kinds of discount: neither may break reading the bill.
  discount_type: z.enum(['percent', 'amount']).nullable().catch(null),
  discount_value: z.number().nullable().catch(null),
  discount_cents: z.number().default(0),
  // ADR-067 Amd8 — left loose like `status`: a platform added later is locked as well.
  channel: z.string().nullable().default(null),
});

/** Saved attribute snapshot — SUBSET (name + extra price for the K6 summary). */
const OrderItemAttributeSchema = z.object({
  option_name_snapshot: z.string(),
  extra_price_cents_snapshot: z.number(),
});

/** Saved order item — SUBSET of the wire row (zod strips the extra columns). */
const OrderItemSchema = z.object({
  id: z.string(),
  order_id: z.string(),
  product_id: z.string().nullable(),
  product_name: z.string(),
  unit_price_cents: z.number(),
  quantity: z.number(),
  total_cents: z.number(),
  status: z.enum(['new', 'sent', 'preparing', 'ready', 'served', 'cancelled']),
  created_by_user_id: z.string().nullable(),
  variant_name_snapshot: z.string().nullable(),
  // ADR-013 Amd3 — kalem detay sheet'i için. POST create/add yanıtlarında
  // bulunmayabilir → default'la (gösterim GET-detail refetch'inden dolar).
  variant_id_snapshot: z.string().nullable().default(null),
  // ADR-013 Amd4 K6 — bekleyen porsiyon değişiminin fiyat ön-gösterimi için
  // (eski delta düş, yeni delta ekle). variant_id_snapshot ile aynı gerekçeyle
  // default'lu: POST create/add yanıtlarında bulunmayabilir.
  variant_price_delta_cents_snapshot: z.number().nullable().default(null),
  is_comped: z.boolean().default(false),
  // ADR-026 Amendment 3 K6 — porsiyon zaten var; note + attributes read-only
  // özet için eklendi. GET /orders/:id her ikisini de döner (web paritesi);
  // POST create/add yanıtları nested attributes'ı içermeyebilir → default'la
  // parse-throw'u önle (gösterim GET-detail refetch'inden dolar, otoriter).
  note: z.string().nullable().default(null),
  attributes: z.array(OrderItemAttributeSchema).default([]),
});

export const OrderDetailResponseSchema = z.object({
  data: z.object({ order: OrderRowSchema, items: z.array(OrderItemSchema) }),
});

/**
 * `POST /orders` (type=takeaway) yanıtı — ADR-039 K1 / DoD 2.
 *
 * **DÜZ DTO.** dine_in dalı `{ data: { order, items } }` döner, takeaway dalı
 * `{ data: { id, type, status, ... } }` döner
 * ([[feedback_api_response_shape_inconsistency]]). Bu asimetri sunucuda
 * bilinçli olarak bırakıldı (ADR-017 sözleşmesi); istemci onu doğru okumak
 * ZORUNDADIR — yanlış cast typecheck'ten GEÇER ve yalnız gerçek cihazda
 * "sipariş kaydedilemedi" olarak patlar.
 *
 * Yalnız akışın kullandığı alan (`id`) tutulur; kalan alanlar zod tarafından
 * düşürülür — mobil bu fazda paket siparişi YÖNETMEZ (K6), okunacak başka
 * alan yoktur.
 */
export const TakeawayCreateResponseSchema = z.object({
  data: z.object({ id: z.string() }),
});

/**
 * `{ data: { order, items } }` → `ApiActiveOrder`.
 *
 * `fallbackTableId` **opsiyoneldir** (ADR-039 Amd4 K3). Masa akışında sunucu
 * `table_id`'yi teorik olarak boş bırakırsa bilinen masayla doldurulur. Paket
 * kipinde fallback GEÇİLMEZ: orada `table_id` gerçekten `null`'dır ve onu
 * doldurmak masa-özgü dalları yanlış tetikler.
 */
export function toActiveOrder(
  parsed: z.infer<typeof OrderDetailResponseSchema>,
  fallbackTableId?: string,
): ApiActiveOrder {
  const items: ApiOrderItem[] = parsed.data.items;
  return {
    id: parsed.data.order.id,
    table_id: parsed.data.order.table_id ?? fallbackTableId ?? null,
    total_cents: parsed.data.order.total_cents,
    discount_type: parsed.data.order.discount_type,
    discount_value: parsed.data.order.discount_value,
    discount_cents: parsed.data.order.discount_cents,
    is_platform: parsed.data.order.channel !== null,
    combined_discount: isOneDiscount(parsed.data.order.channel),
    items,
  };
}

/**
 * `GET /reports/kpi/today-revenue` — S105 madde 2 (mobilde gün cirosu).
 * Yalnız yönetici rollerine (admin/cashier) gösterilir; endpoint RBAC'ı da
 * aynı kümeyle korunur (garson token'ı 403 alır).
 */
export const TodayRevenueResponseSchema = z.object({
  data: z.object({
    totalRevenueCents: z.number(),
    // ADR-063 K8 — given back on that day; an older server does not send it.
    refundCents: z.number().default(0),
    paidOrderCount: z.number(),
  }),
});

/**
 * `GET /reports/kpi/open-orders-total` — ADR-026 Amd5 K6 (Satış sekmesi).
 *
 * "Şu an" anlık göstergesi: açık adisyonlarda tahsil edilecek toplam (masa
 * **ve** paket). Pencere parametresi yoktur. Alanlar shared-types
 * `OpenOrdersTotalResponseSchema` ile birebir; `asOf` ekranda kullanılmadığı
 * için burada parse edilmez (zod fazlalığı zaten atar).
 */
export const OpenOrdersTotalResponseSchema = z.object({
  data: z.object({
    openTotalCents: z.number(),
    /** Açık adisyonlardan alınmış ödemeler (denetim N-133); eski sunucuda 0. */
    openPaidCents: z.number().default(0),
    openOrderCount: z.number(),
  }),
});

// ── KDS / Mutfak kuyruğu (GET /kds/orders → camelCase) ─────────────────────────
/**
 * ADR-026 Amd5 K7 — mobil Mutfak sekmesi SALT-OKUNUR kuyruk.
 *
 * Şekil `apps/web/src/features/kds/api.ts` ile birebir (aynı endpoint, tek
 * kontrat). `status` alanı bilinçli olarak parse EDİLMEZ: mobil ekran durum
 * göstermez/değiştirmez, yazma ucu (`PATCH .../items/:id/status`) garsona
 * kapalıdır. `orderNo` pg tarafında integer'dır ama aggregate/bigint kolonların
 * string dönme riskine karşı sınırda coerce edilir (ApiTableSchema deseni).
 */
const KdsItemSchema = z.object({
  id: z.string(),
  productName: z.string(),
  quantity: z.number(),
  note: z.string().nullable(),
  variantNameSnapshot: z.string().nullable(),
  /** Seçilen ekstralar (denetim N-141); bunu göndermeyen eski sunucuda boş. */
  options: z.array(z.string()).default([]),
  // ADR-026 Amd6 K7 — kalemin GÖNDERİM damgası. Sunucu bunu zaten yolluyordu
  // (`apps/api/src/routes/kds.ts:181`), mobil parse'ta düşüyordu. Tek
  // transaction = tek `now()` → aynı gönderimdeki kalemler bit-birebir aynı
  // string'i taşır; kartların satır birimi budur (`features/kitchen/batches.ts`).
  createdAt: z.string(),
});

const KdsOrderSchema = z.object({
  id: z.string(),
  orderNo: z.coerce.number(),
  orderType: z.enum(['dine_in', 'takeaway']),
  /**
   * ADR-039 Amendment 3 (S131) — karta dokununca `OrderScreen` açılabilsin diye
   * gerekli. (Bu referans S131'de yanlışlıkla "ADR-026 Amd3" yazılmıştı; o
   * başka bir amendment'tır — Porsiyon + Özellik + Not. S132'de düzeltildi.)
   * Sunucu bu alanı ZATEN gönderiyordu (`routes/kds.ts`); şemada
   * olmadığı için zod onu **sessizce kırpıyordu** — hata yok, log yok, yalnız
   * eksik veri. Paket siparişte `null` (masa yok).
   *
   * ⚠️ `tableCodeSnapshot` ile KARIŞTIRILMAZ: o bir anlık görüntü (metin) ve
   * masa kodu bölgeler arası tekrarlanabilir (ADR-009 Karar A) → navigasyon
   * için kullanılamaz, gerçek `table_id` şart.
   */
  tableId: z.string().nullable(),
  tableCodeSnapshot: z.string().nullable(),
  areaNameSnapshot: z.string().nullable(),
  customerName: z.string().nullable(),
  createdAt: z.string(),
  items: z.array(KdsItemSchema),
});

export type KdsItem = z.infer<typeof KdsItemSchema>;
export type KdsOrder = z.infer<typeof KdsOrderSchema>;

export const KdsOrdersResponseSchema = z.object({
  data: z.object({ orders: z.array(KdsOrderSchema) }),
});

/** `GET /auth/me` — oturum profili (S105 rol tazeleme). Şekil `UserPublic`
 *  ile birebir (shared-types `UserPublicSchema`); sınırda parse edilir. */
export const MeResponseSchema = z.object({
  user: z.object({
    id: z.string(),
    tenantId: z.string(),
    email: z.string().nullable(),
    role: z.enum(['admin', 'cashier', 'waiter', 'kitchen']),
    name: z.string(),
    createdAt: z.string(),
    // ADR-062 — eski sunucu bu alanı göndermez.
    twoStepEnabled: z.boolean().default(false),
  }),
});

/**
 * ADR-039 Amendment 2 K3 — açık paket sipariş kuyruğu
 * (`GET /orders?type=takeaway&status=open`). Web'in kullandığı UCUN AYNISI;
 * yeni endpoint yazılmadı (ADR-015 Amd10 K1 deseni).
 *
 * ⚠️ Yanıt şekli: zarf `{ data: [...], total }` — bu projede şekiller endpoint'e
 * göre değişiyor (bazıları `data.orders`, bazıları düz `data`), o yüzden web
 * istemcisinden (`apps/web/src/features/orders/api.ts`) birebir doğrulandı.
 *
 * ⚠️ Liste satırında TELEFON YOK. "Ara" butonu numarayı ayrıca çeker; mutfak
 * rolünde numara hiçbir yoldan gelmez (ADR-039 Amd2 G2 — KVKK maskesi +
 * `/customers/*` uçları mutfağa kapalı).
 */
export const OpenTakeawayOrderSchema = z.object({
  id: z.string(),
  orderNo: z.number(),
  customerId: z.string().nullable(),
  customerName: z.string().nullable(),
  totalCents: z.number(),
  takeawayStage: z.enum(['preparing', 'out_for_delivery', 'delivered']),
  plannedPaymentType: z.enum(['cash', 'card']).nullable(),
  createdAt: z.string(),
});

export const OpenTakeawayOrdersResponseSchema = z.object({
  data: z.array(OpenTakeawayOrderSchema),
  total: z.number(),
});

export type OpenTakeawayOrder = z.infer<typeof OpenTakeawayOrderSchema>;

/**
 * `PATCH /orders/:id/takeaway-stage` yanıtı — düz `{ data: <sipariş DTO> }`.
 * Yalnız ihtiyaç duyulan alanlar doğrulanır (`passthrough` değil; fazlası
 * yoksayılır) — istemci aşama + durumu bilmek istiyor.
 */
export const TakeawayStageResponseSchema = z.object({
  data: z.object({
    id: z.string(),
    takeawayStage: z.enum(['preparing', 'out_for_delivery', 'delivered']),
    status: z.string(),
  }),
});
