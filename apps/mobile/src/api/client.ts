import {
  LoginResponseSchema,
  type Area,
  type Category,
  type LoginRequest,
  type LoginResponse,
  type ProductWithVariants,
} from '@restoran-pos/shared-types';

import { USE_MOCK } from '../config';
import { resolveActiveOrderIdForTable } from '../features/orders/activeOrder';
import { mockLogin } from '../mock/auth';
import { mockGetMenuCategories, mockGetMenuProducts } from '../mock/menu';
import { mockGetActiveOrderForTable } from '../mock/orders';
import { mockGetAreas, mockGetTables } from '../mock/tables';
import { apiRequest } from './http';
import type { OpenTakeawayOrder } from './schemas';
import type {
  ApiActiveOrder,
  CreateOrderInput,
  OrderItemInput,
} from './orders';
import { NO_DISCOUNT } from './orders';
import {
  ACTIVE_ORDER_STATUSES,
  AreasResponseSchema,
  EffectiveAttributeGroupsResponseSchema,
  KdsOrdersResponseSchema,
  OpenTakeawayOrdersResponseSchema,
  TakeawayStageResponseSchema,
  MenuCategoriesResponseSchema,
  OpenOrdersTotalResponseSchema,
  OrderDetailResponseSchema,
  ProductsResponseSchema,
  MeResponseSchema,
  TakeawayCreateResponseSchema,
  TablesResponseSchema,
  TodayRevenueResponseSchema,
  asApiTables,
  mapArea,
  mapCategory,
  toActiveOrder,
  type EffectiveAttributeGroupRow,
  type KdsOrder,
} from './schemas';
import type { UserPublic } from '@restoran-pos/shared-types';
import type { ApiTable } from './tables';

/**
 * API client (ADR-026 K8 + Amendment 2026-06-29 PR-5d).
 *
 * The seam between the screens and the network. While `USE_MOCK` is `true` it
 * delegates to the in-process mock layer (offline demo); otherwise it runs the
 * real transport: `apiRequest` (Bearer + 401 refresh) → zod parse at the
 * boundary → snake→camel map where the wire diverges from the UI types.
 */

/** Authenticate the waiter. `X-Client: mobile` opts into body-refresh (ADR-002 §2.1). */
export async function login(request: LoginRequest): Promise<LoginResponse> {
  if (USE_MOCK) {
    return mockLogin(request);
  }
  const json = await apiRequest('/auth/login', {
    method: 'POST',
    body: request,
    auth: false,
    headers: { 'X-Client': 'mobile' },
  });
  return LoginResponseSchema.parse(json);
}

/** ADR-062 — second step of the sign-in; answers like an ordinary login. */
export async function loginWithCode(challenge: string, code: string): Promise<LoginResponse> {
  const json = await apiRequest('/auth/login/code', {
    method: 'POST',
    body: { challenge, code },
    auth: false,
    headers: { 'X-Client': 'mobile' },
  });
  return LoginResponseSchema.parse(json);
}

/** ADR-062 — mail a new code; the previous one stops working. */
export async function resendLoginCode(challenge: string): Promise<void> {
  await apiRequest('/auth/login/code/resend', {
    method: 'POST',
    body: { challenge },
    auth: false,
  });
}

/** Fetch the table board with the active-order projection (`GET /tables`, snake). */
export async function getTables(): Promise<ApiTable[]> {
  if (USE_MOCK) {
    return mockGetTables();
  }
  const json = await apiRequest('/tables');
  return asApiTables(TablesResponseSchema.parse(json));
}

/** Fetch the salon areas (`GET /areas`, snake → camel `Area`). */
export async function getAreas(): Promise<Area[]> {
  if (USE_MOCK) {
    return mockGetAreas();
  }
  const json = await apiRequest('/areas');
  return AreasResponseSchema.parse(json).data.areas.map(mapArea);
}

/** Fetch menu categories (`GET /menu/categories`, snake → camel `Category`). */
export async function getMenuCategories(): Promise<Category[]> {
  if (USE_MOCK) {
    return mockGetMenuCategories();
  }
  const json = await apiRequest('/menu/categories');
  return MenuCategoriesResponseSchema.parse(json).data.categories.map(mapCategory);
}

/** Fetch the product catalog with nested variants (`GET /products`, camel). */
export async function getMenuProducts(): Promise<ProductWithVariants[]> {
  if (USE_MOCK) {
    return mockGetMenuProducts();
  }
  const json = await apiRequest('/products');
  // GET /products returns inactive products too (admin manages them); the
  // waiter catalog only offers active ones.
  return ProductsResponseSchema.parse(json).data.products.filter(
    (p) => p.isActive,
  );
}

/**
 * Fetch a product's effective attribute groups + options (ADR-026 Amendment 3
 * K5). The SAME endpoint the web OrderProductDetailModal uses — no new server
 * contract. Drives the line-detail modal's Özellikler section; empty in mock
 * mode (offline demo carries no attribute fixtures).
 */
export async function getEffectiveAttributeGroups(
  productId: string,
): Promise<EffectiveAttributeGroupRow[]> {
  if (USE_MOCK) {
    return [];
  }
  const json = await apiRequest(
    `/products/${encodeURIComponent(productId)}/attribute-groups/effective-with-options`,
  );
  return EffectiveAttributeGroupsResponseSchema.parse(json).data.groups;
}

/**
 * Fetch the active order (saved items) for a table, or `null` when empty.
 *
 * Adisyon kimliği **masa tahtası projeksiyonundan** (`GET /tables` →
 * `active_order_id`) çözülür; web uygulamasıyla aynı yol. `GET /orders?tableId=`
 * BİLEREK kullanılmaz: o uç her zaman bir `store_date` süzgeci uygular ve
 * istemci tarih göndermediğinde **bugünü** varsayar → gece yarısını aşan açık
 * adisyon görünmez olurdu (#790). Gerekçenin tamamı:
 * `features/orders/activeOrder.ts`.
 */
export async function getActiveOrderForTable(
  tableId: string,
): Promise<ApiActiveOrder | null> {
  if (USE_MOCK) {
    return mockGetActiveOrderForTable(tableId);
  }
  const activeOrderId = resolveActiveOrderIdForTable(await getTables(), tableId);
  if (activeOrderId === null) {
    return null;
  }
  const detailJson = await apiRequest(
    `/orders/${encodeURIComponent(activeOrderId)}`,
  );
  return toActiveOrder(OrderDetailResponseSchema.parse(detailJson), tableId);
}

/**
 * Düzenlenmek üzere TEK bir siparişi getirir — ADR-039 Amd4 K2 (Dilim B).
 *
 * `getActiveOrderForTable` ikizi, iki farkla:
 *  1. **Tek istek.** Masa yolunda liste ucu "bu masanın açık adisyonu hangisi?"
 *     sorusunu çözmek için gerekiyordu; burada sipariş kimliği elimizde, o adım
 *     gereksizdir.
 *  2. **Terminal statü süzgeci.** KDS kartı bayat olabilir (dokunma anında
 *     sipariş ödenmiş/iptal edilmiş olabilir). Aktif olmayan sipariş için `null`
 *     döner → ekran bilgi-toast'ı gösterip geri döner (ADR-039 Amd4 K9);
 *     kapanmış bir adisyon düzenlenebilir hâlde AÇILMAZ.
 *
 * `GET /orders/:id` 4 role açıktır (admin/cashier/waiter/kitchen) → yeni endpoint
 * gerekmez. Yanıt `{ data: { order, items } }` (ham snake_case) — takeaway
 * OLUŞTURMA ucunun düz DTO'suyla karıştırılmamalı
 * ([[feedback_api_response_shape_inconsistency]]).
 *
 * `table_id` paket siparişinde `null` kalır: fallback GEÇİLMEZ (Amd4 K3).
 */
export async function getOrderForEditing(
  orderId: string,
): Promise<ApiActiveOrder | null> {
  if (USE_MOCK) {
    return null;
  }
  const detailJson = await apiRequest(`/orders/${encodeURIComponent(orderId)}`);
  const parsed = OrderDetailResponseSchema.parse(detailJson);
  if (!ACTIVE_ORDER_STATUSES.has(parsed.data.order.status)) {
    return null;
  }
  return toActiveOrder(parsed);
}

/**
 * Create a new dine-in order for a table with its first items (Kaydet, K7).
 * The backend resolves prices server-side and auto-enqueues the kitchen job +
 * `kitchen.orderSent` realtime event.
 *
 * ADR-013 Amendment 1 (K9): pass a stable `idempotencyKey` so a retried save
 * (timeout / network loss) collapses to a single order server-side (200 replay).
 * Returns the authoritative order projection (replay-safe) so the caller can
 * write it back into the active-order cache (Blok 10 stale-cache fix).
 */
export async function createOrder(
  input: CreateOrderInput,
  idempotencyKey?: string,
): Promise<ApiActiveOrder> {
  if (USE_MOCK) {
    return {
      id: 'mock-order-id',
      table_id: input.tableId,
      total_cents: 0,
      ...NO_DISCOUNT,
      items: [],
    };
  }
  const json = await apiRequest('/orders', {
    method: 'POST',
    body: { ...input, idempotencyKey },
  });
  // Response (replay dahil aynı `{ order, items }` şekli) → ActiveOrder.
  // `table_id` artık nullable (ADR-039 Amd4 K3) → `?? ''` maskelemesi kalktı;
  // fallback yalnız masa akışında anlamlıdır, o da zaten `tableId` taşır.
  return toActiveOrder(
    OrderDetailResponseSchema.parse(json),
    input.tableId ?? undefined,
  );
}

/**
 * Paket (takeaway) sipariş oluşturma — ADR-039 K1 (DoD 2/13).
 *
 * **Web ile AYNI uç** (`POST /orders`, `type: 'takeaway'`); mobil için ayrı bir
 * uç YAZILMADI. Fiyat otoritesi sunucudadır; mutfak + paket fişi sunucuda
 * kuyruğa girer (ADR-032 Amd3) → print-agent tarafında hiçbir değişiklik yok.
 *
 * **Yanıt şekli (kritik):** takeaway dalı `{ data: <düz OrderResponse> }`
 * döner — dine_in'in `{ data: { order, items } }` şekli DEĞİLDİR
 * ([[feedback_api_response_shape_inconsistency]]). Yanlış cast yalnız canlı
 * cihazda patlar, bu yüzden burada yalnız gerçekten kullanılan iki alan
 * (`id`, `orderNo` yok → `id`) okunur ve şekil birebir yazılır.
 *
 * **Idempotency (K1, pazarlığa açık değil):** `idempotencyKey` ilk denemede
 * üretilir, retry AYNI key'i taşır → sunucu ikinci isteği 200 replay ile
 * yanıtlar, ikinci sipariş/fiş/para OLUŞMAZ.
 */
export interface CreateTakeawayOrderInput {
  customerId: string;
  customerAddressId?: string;
  deliveryNote?: string;
  plannedPaymentType: 'cash' | 'card';
  items: OrderItemInput[];
}

export async function createTakeawayOrder(
  input: CreateTakeawayOrderInput,
  idempotencyKey: string,
): Promise<{ id: string }> {
  if (USE_MOCK) {
    return { id: 'mock-takeaway-order-id' };
  }
  const json = await apiRequest('/orders', {
    method: 'POST',
    body: { type: 'takeaway', ...input, idempotencyKey },
  });
  return TakeawayCreateResponseSchema.parse(json).data;
}

/**
 * Move an open dine-in order to another (empty) table (ADR-028 Karar A/H).
 * `PATCH /orders/:orderId/table` re-validates + reassigns `table_id` server-side
 * (target must be empty; 409 `TABLE_ALREADY_OCCUPIED` if concurrently taken).
 * Returns nothing — the caller invalidates `['tables']` + `['orders']`.
 */
export async function moveTableOrder(
  orderId: string,
  tableId: string,
): Promise<void> {
  if (USE_MOCK) {
    return;
  }
  await apiRequest(`/orders/${encodeURIComponent(orderId)}/table`, {
    method: 'PATCH',
    body: { tableId },
  });
}

/**
 * Merge an open dine-in order into another OCCUPIED table (ADR-029 Karar K5).
 * `POST /orders/:sourceOrderId/merge` re-parents the source order's items onto
 * the target table's open order server-side and closes the source as `merged`
 * (target must be occupied + neither side may have payments — 409 otherwise).
 * Returns nothing — the response DTO is intentionally NOT parsed (attribute-style
 * endpoint returns a flat order DTO, not `{ order, items }`; casting it would
 * TypeError in onSuccess, see feedback_mutation_response_shape_mismatch). The
 * caller invalidates `['tables']` + `['orders']`.
 */
export async function mergeOrderTable(
  sourceOrderId: string,
  targetTableId: string,
): Promise<void> {
  if (USE_MOCK) {
    return;
  }
  await apiRequest(`/orders/${encodeURIComponent(sourceOrderId)}/merge`, {
    method: 'POST',
    body: { targetTableId },
  });
}

/**
 * Add items to an existing open order (Kaydet on an already-occupied table, K7).
 *
 * ADR-013 Amendment 1 (K9): pass a stable `batchKey` so a retried add-items
 * request does NOT duplicate the lines server-side (200 replay, live order).
 * Returns the authoritative order projection for the active-order cache.
 */
export async function addOrderItems(
  orderId: string,
  items: OrderItemInput[],
  batchKey?: string,
  printPacking = true,
): Promise<ApiActiveOrder> {
  if (USE_MOCK) {
    return { id: orderId, table_id: '', total_cents: 0, ...NO_DISCOUNT, items: [] };
  }
  const json = await apiRequest(`/orders/${orderId}/items`, {
    method: 'POST',
    body: { items, batchKey, printPacking },
  });
  // Response order.table_id yanıtta hep dolu → fallback kullanılmaz.
  return toActiveOrder(OrderDetailResponseSchema.parse(json), '');
}

/**
 * ADR-013 Amendment 3 — kaydedilmiş kalem PATCH (adet · porsiyon · birim fiyat
 * · not · sil · ikram). Web `useUpdateOrderItem` mobil karşılığı; boş olmayan
 * alanlar gönderilir (şema empty_body reddeder).
 */
export interface OrderItemPatch {
  quantity?: number;
  variantId?: string | null;
  unitPriceCents?: number;
  note?: string | null;
  status?: 'cancelled';
  isComped?: boolean;
}

export async function updateOrderItem(
  orderId: string,
  itemId: string,
  patch: OrderItemPatch,
  printPacking = true,
): Promise<ApiActiveOrder> {
  if (USE_MOCK) {
    return { id: orderId, table_id: '', total_cents: 0, ...NO_DISCOUNT, items: [] };
  }
  const json = await apiRequest(`/orders/${orderId}/items/${itemId}`, {
    method: 'PATCH',
    // Takeaway: one Save = one packing receipt (`planTakeawaySave`).
    body: { ...patch, printPacking },
  });
  return toActiveOrder(OrderDetailResponseSchema.parse(json), '');
}

/**
 * ADR-035 (Faz 1b, mobil) — TEK kalemi başka masanın adisyonuna taşır
 * (`POST /orders/:orderId/items/:itemId/move`). Satırın TAMAMI taşınır (S2);
 * hedef masa boşsa sunucu aynı tx'te yeni adisyon açar (S3); mutfağa fiş
 * BASILMAZ (S4). Yetki admin/kasiyer/garson (S9) — sunucu otoritedir.
 *
 * ⚠️ Yanıt şekli kardeş {@link updateOrderItem} ile AYNI: `{ data: { order,
 * items } }` — KAYNAK siparişin projeksiyonu. `Promise<void>`'a düşürmek yerine
 * şema ile parse ediliyor ki kontrat kırılırsa burada patlasın, `onSuccess`
 * içinde sessiz TypeError'a dönüşmesin ([[feedback_mutation_response_shape_mismatch]]).
 * Kaynak adisyon son kalemi gidince `merged` kapanmış olabilir; bu yüzden yanıt
 * cache'e YAZILMAZ (çağıran invalidate eder, bkz. useMoveOrderItem).
 */
export async function moveOrderItem(
  orderId: string,
  itemId: string,
  targetTableId: string,
): Promise<ApiActiveOrder> {
  if (USE_MOCK) {
    return { id: orderId, table_id: '', total_cents: 0, ...NO_DISCOUNT, items: [] };
  }
  const json = await apiRequest(`/orders/${orderId}/items/${itemId}/move`, {
    method: 'POST',
    body: { targetTableId },
  });
  return toActiveOrder(OrderDetailResponseSchema.parse(json), '');
}

/** S105 madde 2 — gün cirosu KPI'sı (yalnız admin/cashier; RBAC sunucuda). */
export interface TodayRevenue {
  totalRevenueCents: number;
  /** ADR-063 K8 — given back on that day; NOT inside `totalRevenueCents`. */
  refundCents: number;
  paidOrderCount: number;
}

/**
 * Tek GÜNÜN tahsil edilmiş cirosu (ADR-026 Amd5 K5 → `A(D)`).
 *
 * `range=custom&from=D&to=D` — pencere `[D 00:00, D+1 00:00)` olarak **tenant
 * timezone'unda SUNUCUDA** kesilir (`business-day.ts`), istemci hiç UTC hesabı
 * yapmaz; yalnız `YYYY-MM-DD` gönderir. Void edilmiş ödeme siparişi auto-reopen
 * ettiği için (ADR-033) ciro kendiliğinden netlenir — ayrı filtre gerekmez.
 *
 * @param date Yerel takvim günü, `YYYY-MM-DD`.
 */
export async function getRevenueForDate(date: string): Promise<TodayRevenue> {
  const json = await apiRequest(
    `/reports/kpi/today-revenue?range=custom&from=${date}&to=${date}`,
  );
  return TodayRevenueResponseSchema.parse(json).data;
}

/** Açık adisyonlarda tahsil edilecek toplam — "şu an" (ADR-026 Amd5 K6 → `B`). */
export interface OpenOrdersTotal {
  openTotalCents: number;
  openPaidCents: number;
  openOrderCount: number;
}

/**
 * `GET /reports/kpi/open-orders-total` — masa **ve** paket açık siparişlerin
 * KALAN tutarı, sunucuda hesaplanır (para otoritesi sunucudadır; istemci
 * toplama yapmaz — ADR-013 K10.5). Pencere parametresi yoktur.
 */
export async function getOpenOrdersTotal(): Promise<OpenOrdersTotal> {
  const json = await apiRequest('/reports/kpi/open-orders-total');
  return OpenOrdersTotalResponseSchema.parse(json).data;
}

/**
 * `GET /kds/orders` — mutfak kuyruğu, FIFO (`created_at ASC`, sunucuda).
 *
 * ADR-026 Amd5 K7: mobilde SALT-OKUNUR. Yanıt fiyat/`is_comped` taşımaz;
 * yalnız kitchen-routed (`categories.kitchen_print=true`) kalemler döner.
 */
export async function getKdsOrders(): Promise<KdsOrder[]> {
  const json = await apiRequest('/kds/orders');
  return KdsOrdersResponseSchema.parse(json).data.orders;
}

/**
 * S105 — oturum profili tazeleme (`GET /auth/me`).
 *
 * Uygulama yeniden açıldığında rol/kimlik bilgisini sunucudan doğrular.
 * Kalıcılaştırılmış profil (SecureStore) anında gösterim içindir; bu çağrı
 * rol değişimini yakalar ve S105 öncesi kurulmuş oturumlarda (profil hiç
 * saklanmamışken) boşluğu kapatır — kullanıcı yeniden giriş yapmak zorunda
 * kalmaz.
 */
export async function getMe(): Promise<UserPublic> {
  const json = await apiRequest('/auth/me');
  return MeResponseSchema.parse(json).user;
}

/**
 * ADR-039 Amendment 2 K3 — açık paket sipariş kuyruğu.
 *
 * Web ile AYNI uç (`GET /orders?type=takeaway&status=open`); yeni endpoint
 * yazılmadı. Uç zaten 4 role açık (`orders.ts` GET / — admin/cashier/waiter/
 * kitchen), dolayısıyla listeyi görmek için yetki değişikliği gerekmedi.
 */
export async function getOpenTakeawayOrders(): Promise<OpenTakeawayOrder[]> {
  const json = await apiRequest('/orders?type=takeaway&status=open');
  return OpenTakeawayOrdersResponseSchema.parse(json).data;
}

/**
 * ADR-039 Amendment 2 K5 — paket teslimat aşaması ilerletme.
 *
 * Sıralı akış (ADR-017 Amd2): `preparing → out_for_delivery → delivered`.
 * Atlamalı geçiş ve geri yön sunucuda 409 `INVALID_TRANSITION` ile reddedilir —
 * istemci bunu HATA değil BİLGİ olarak gösterir (başka bir cihaz ilerletmiş
 * olabilir; ADR-039 Amd2 K9).
 *
 * ⚠️ `delivered` geçişi sunucuda **ödeme satırı yazar ve adisyonu kapatır**.
 * Bu yüzden çağıran taraf onay adımı gösterir (K6).
 */
export async function updateTakeawayStage(
  orderId: string,
  stage: 'out_for_delivery' | 'delivered',
): Promise<{ takeawayStage: string; status: string }> {
  const json = await apiRequest(`/orders/${orderId}/takeaway-stage`, {
    method: 'PATCH',
    body: { stage },
  });
  const parsed = TakeawayStageResponseSchema.parse(json).data;
  return { takeawayStage: parsed.takeawayStage, status: parsed.status };
}
