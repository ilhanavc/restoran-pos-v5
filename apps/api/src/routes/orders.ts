import { randomUUID } from 'node:crypto';
import {
  Router,
  type NextFunction,
  type Request,
  type Response,
  type Router as ExpressRouter,
} from 'express';
import type { Kysely } from 'kysely';
import { z } from 'zod';
import type { Server as IoServer } from 'socket.io';
import {
  createOrdersRepository,
  createProductAttributeGroupsRepository,
  createUsersRepository,
  queueStageNewsTx,
  RepositoryError,
  TERMINAL_ORDER_STATUSES,
  withTenant,
  type DB,
  type OrderItemSnapshot,
  type OrderRow,
  type OrderWithItems,
  type DeliveryPlatform,
  readPlatformSlipDetails,
} from '@restoran-pos/db';
import { auditRefund } from '../audit/refund-audit.js';
import { allowedReasons } from '../delivery/reasons.js';
import { platformOrderLabel, shownBill } from '../delivery/texts.js';
import {
  CreateOrderRequestSchema,
  OrderAssignCustomerSchema,
  OrderDiscountRequestSchema,
  OrderNoteUpdateSchema,
  OrderMoveTableRequestSchema,
  OrderMergeRequestSchema,
  OrderItemMoveRequestSchema,
  OrderCreateApiRequestSchema,
  OrderListQuerySchema,
  OrderAddItemsRequestSchema,
  OrderItemStatusUpdateSchema,
  OrderItemUpdateSchema,
  OrderUpdateSchema,
  TakeawayListQuerySchema,
  UpdateTakeawayStageInputSchema,
  type UpdateTakeawayStageInput,
  OrderCreatedPayloadSchema,
  OrderStatusChangedPayloadSchema,
  OrderCancelledPayloadSchema,
  OrderCustomerAssignedPayloadSchema,
  TablesChangedPayloadSchema,
  KitchenOrderSentPayloadSchema,
  KitchenItemStatusChangedPayloadSchema,
  type OrderDiscountRequest,
  type OrderMoveTableRequest,
  type OrderMergeRequest,
  type OrderItemMoveRequest,
  type TablesChangedPayload,
  type CreateTakeawayOrderInput,
  type OrderItemCreateInput,
  type TakeawayStage,
  type OrderCreatedPayload,
  type OrderStatusChangedPayload,
  type OrderCancelledPayload,
  type OrderCustomerAssignedPayload,
  type KitchenOrderSentPayload,
  type KitchenItemStatusChangedPayload,
  OrderCancelReasonSchema,
  type OrderCancelReason,
  PrintBillRequestSchema,
  type PrintBillRequest,
} from '@restoran-pos/shared-types';
import { authenticate, closesPaidBill } from '../middleware/authenticate';
import { authorize } from '../middleware/authorize';
import {
  validateBody,
  validateParams,
  validateQuery,
  idParamSchema,
  orderIdParamSchema,
  orderItemParamSchema,
  sourceOrderIdParamSchema,
} from '../middleware/validate.js';
import { domainError } from '../errors.js';
import { emitToTenant, emitToRole } from '../realtime/emit.js';
import { parseDateParam, todayStoreDateString } from '../utils/store-date.js';
import { writeAudit } from '../audit/writeAudit.js';
import {
  applyAttributeSnapshot,
  resolveItemAttributes,
} from '../domain/orders/resolveItemAttributes.js';
import { enqueueKitchenJob } from '../print/enqueue-kitchen-job.js';
import { enqueueCancelJob } from '../print/enqueue-cancel-job.js';
import { enqueueBillJob } from '../print/enqueue-bill-job.js';
import { enqueuePackingJob } from '../print/enqueue-packing-job.js';
import { logger } from '../logger.js';
import { shownMoney, tableLabel } from '@restoran-pos/shared-domain';

/**
 * ADR-027 Amendment 2 K7 — `POST /orders/:id/cancel` gövdesi.
 *
 * `reason` OPSİYONELdir. Her iki istemci (web + mobil) sebebi ZORUNLU tutar —
 * seçilmeden "İptal Et" pasiftir — ama API tarafında zorunlu kılmak eski
 * istemcileri ve otomatik iptal yolunu (sebepsiz, `auto:true`) kırardı.
 * Serbest metin kabul edilmez: enum dışı değer 400 döner (PII önlemi).
 */
const cancelOrderBodySchema = z.object({
  reason: OrderCancelReasonSchema.optional(),
});

/** ADR-064 K6 — refusals of `setDiscountTx`, passed on as 409 with their own code. */
const DISCOUNT_CONFLICTS: ReadonlySet<string> = new Set([
  'ORDER_ALREADY_CLOSED',
  'ORDER_TOTAL_CHANGED',
  'DISCOUNT_EXCEEDS_TOTAL',
  'ORDER_HAS_PAYMENTS',
  'ORDER_TOTAL_BELOW_PAID',
]);

/** ADR-064 K6 — one audit shape for giving, changing and removing a discount. */
function discountAuditPayload(before: OrderRow, after: OrderRow): Record<string, unknown> {
  return {
    order_id: after.id,
    discount_type: after.discount_type,
    discount_value: after.discount_value,
    discount_cents: after.discount_cents,
    discount_type_before: before.discount_type,
    discount_value_before: before.discount_value,
    discount_cents_before: before.discount_cents,
    total_cents: after.total_cents,
  };
}

export interface OrdersRouterDeps {
  db: Kysely<DB>;
  accessSecret: string;
  /**
   * ADR-017 — Socket.IO server. Optional: test'lerde stub'lanır, prod
   * `index.ts` createRealtimeServer().io geçer. `undefined` ise emit no-op.
   */
  io?: IoServer;
}

/**
 * ADR-013 Amendment 5 K6 — audit izi için tek satırlık fiyat-sapma kaydı.
 * `catalogUnitPriceCents` override UYGULANMADAN ÖNCEKİ hesaplanan fiyattır
 * (base + variant delta + Σ extra); PII taşımaz.
 */
export interface PriceOverrideAuditEntry {
  itemId: string;
  catalogUnitPriceCents: number;
  overrideUnitPriceCents: number;
}

/**
 * Order item snapshot resolver — handler katmanı (ADR-013 §2 server-side
 * fiyat otoritesi). Products + categories tablolarından batch fetch ile
 * N+1 sorgusu engellenir; UI değerleri YOK SAYILIR (Amendment 5 K1 tek
 * istisna dışında: opsiyonel `unitPriceOverrideCents`, bkz. K2).
 *
 * PR-4 kapsamı (sade):
 *   - product_id, quantity, note → product.name + category.name +
 *     unit_price_cents = product.price_cents
 *   - Variant + attribute extra_price PR-6'da `OrderItemCreateInputSchemaV2`
 *     ile eklenir; o aşamada formül `product.price + variant.delta + Σ extra_price`.
 *
 * Hatalar:
 *   - PRODUCT_NOT_FOUND (404): bilinmeyen product_id
 *   - PRODUCT_INACTIVE (400): admin pasif yapmış ürün
 */
async function resolveItemSnapshots(
  db: Kysely<DB>,
  tenantId: string,
  inputs: ReadonlyArray<OrderItemCreateInput>,
  actorUserId: string,
  actorName: string,
): Promise<{ items: OrderItemSnapshot[]; priceOverrides: PriceOverrideAuditEntry[] }> {
  if (inputs.length === 0) return { items: [], priceOverrides: [] };

  const uniqueProductIds = [...new Set(inputs.map((i) => i.productId))];

  const rows = await db
    .selectFrom('products')
    .innerJoin('categories', (join) =>
      join
        .onRef('categories.id', '=', 'products.category_id')
        .onRef('categories.tenant_id', '=', 'products.tenant_id'),
    )
    .select([
      'products.id as product_id',
      'products.name as product_name',
      'products.price_cents as price_cents',
      'products.is_active as is_active',
      'categories.name as category_name',
    ])
    .where('products.tenant_id', '=', tenantId)
    .where('products.deleted_at', 'is', null)
    .where('products.id', 'in', uniqueProductIds)
    .execute();

  const byId = new Map(rows.map((r) => [r.product_id, r]));

  // PR-6 §11 — variant batch fetch (yalnız variantId set olanlar).
  const variantIds = inputs
    .map((i) => i.variantId)
    .filter((v): v is string => v !== undefined);
  const variantById = new Map<
    string,
    { id: string; product_id: string; name: string; price_delta_cents: number }
  >();
  if (variantIds.length > 0) {
    const variantRows = await db
      .selectFrom('product_variants')
      .select(['id', 'product_id', 'name', 'price_delta_cents'])
      .where('tenant_id', '=', tenantId)
      .where('deleted_at', 'is', null)
      .where('id', 'in', [...new Set(variantIds)])
      .execute();
    for (const v of variantRows) variantById.set(v.id, v);
  }

  const baseSnapshots: OrderItemSnapshot[] = inputs.map((input) => {
    const p = byId.get(input.productId);
    if (p === undefined) {
      throw domainError('PRODUCT_NOT_FOUND', 404);
    }
    if (!p.is_active) {
      throw domainError('PRODUCT_INACTIVE', 400);
    }

    // §11 — variant lookup + ownership check
    let variantDelta = 0;
    let variantSnapshot: {
      variantIdSnapshot: string;
      variantNameSnapshot: string;
      variantPriceDeltaCentsSnapshot: number;
    } | null = null;
    if (input.variantId !== undefined) {
      const v = variantById.get(input.variantId);
      if (v === undefined || v.product_id !== input.productId) {
        throw domainError('VARIANT_NOT_FOUND', 400);
      }
      variantDelta = v.price_delta_cents;
      variantSnapshot = {
        variantIdSnapshot: v.id,
        variantNameSnapshot: v.name,
        variantPriceDeltaCentsSnapshot: v.price_delta_cents,
      };
    }

    const unitPriceCents = p.price_cents + variantDelta;
    const totalCents = unitPriceCents * input.quantity;

    return {
      id: randomUUID(),
      productId: input.productId,
      productName: p.product_name,
      categoryNameSnapshot: p.category_name,
      unitPriceCents,
      quantity: input.quantity,
      totalCents,
      note: input.note ?? null,
      createdByUserId: actorUserId,
      createdByName: actorName,
      ...(variantSnapshot ?? {}),
    };
  });

  // PR-6 (ADR-013 §10): selectedAttributes resolve. is_required/single
  // validasyon DB'den effective groups ile yapılır; extra_price_cents
  // unit_price_cents'e yapışır (applyAttributeSnapshot).
  const attrRepo = createProductAttributeGroupsRepository(db);
  // Denetim N-116 — aynı ürün sepette birkaç satırsa grupları bir kez okunur.
  const groupsByProduct = new Map<
    string,
    ReturnType<typeof attrRepo.findEffectiveForProduct>
  >();
  const productAttrRepo: Pick<typeof attrRepo, 'findEffectiveForProduct'> = {
    findEffectiveForProduct: (tenant, productId) => {
      const known = groupsByProduct.get(productId);
      if (known !== undefined) return known;
      const loading = attrRepo.findEffectiveForProduct(tenant, productId);
      groupsByProduct.set(productId, loading);
      return loading;
    },
  };
  const enriched: OrderItemSnapshot[] = [];
  const priceOverrides: PriceOverrideAuditEntry[] = [];
  for (let i = 0; i < inputs.length; i++) {
    const input = inputs[i]!;
    const base = baseSnapshots[i]!;
    const resolved = await resolveItemAttributes(
      db,
      productAttrRepo,
      tenantId,
      input.productId,
      input.selectedAttributes ?? [],
    );
    let snapshot = applyAttributeSnapshot(base, resolved);
    // ADR-013 Amendment 5 K2 — override, attribute uygulamasından SONRA
    // (base + variant + extra hepsinin YERİNE geçer, üstüne eklenmez).
    // Varyant/özellik snapshot alanları DEĞİŞMEZ (yalnız fiyata katkıları
    // nihai tutarda erir) — spread ile yalnız unit/total üzerine yazılır.
    if (input.unitPriceOverrideCents !== undefined) {
      // K6 — audit izi: override ÖNCESİ hesaplanan (katalog) fiyat kaydedilir.
      priceOverrides.push({
        itemId: snapshot.id,
        catalogUnitPriceCents: snapshot.unitPriceCents,
        overrideUnitPriceCents: input.unitPriceOverrideCents,
      });
      snapshot = {
        ...snapshot,
        unitPriceCents: input.unitPriceOverrideCents,
        totalCents: input.unitPriceOverrideCents * input.quantity,
      };
    }
    // Audit N-85 — a discount option or portion larger than the price, with no
    // manual price in its place. The DB check refuses it too, but as an
    // unexplained server error.
    if (snapshot.unitPriceCents < 0) {
      throw domainError('INVALID_ATTRIBUTE_SELECTION', 400, {
        reason: 'NEGATIVE_UNIT_PRICE',
      });
    }
    enriched.push(snapshot);
  }
  return { items: enriched, priceOverrides };
}

/**
 * `GET /orders` — `storeDate` parametresi VERİLMEDİĞİNDE kullanılacak varsayılan
 * gün penceresinin tenant saat dilimi (ADR-015 Amd5 K10: pencere tenant TZ'sinde
 * hesaplanır, süreç TZ'sinde değil).
 *
 * ADR-041 F4d — `tenant_settings` RLS'e alındı; bu okuma bir transaction'ın
 * altında DEĞİL → `withTenant` zorunlu. Sarılmazsa satır gizlenir, aşağıdaki
 * `?? 'UTC'` default'u devreye girer ve liste **sessizce yanlış günü** gösterir
 * (Amd5 K10'un düzelttiği hatanın aynısı, bu kez RLS kaynaklı).
 *
 * Handler'dan ayrı export edilmesinin sebebi test edilebilirlik: route içindeki
 * inline hâliyle mevcut `GET /orders` testleri yalnız `200 + Array.isArray`
 * doğruluyordu, yani sarım sökülse bile YEŞİL kalıyordu (F4d QA kapısı bulgusu).
 * Default `'UTC'` bilinçle korundu — davranış değişmedi.
 */
export async function resolveOrderListTimezone(
  db: Kysely<DB>,
  tenantId: string,
): Promise<string> {
  const row = await withTenant(db, tenantId, (trx) =>
    trx
      .selectFrom('tenant_settings')
      .select(['timezone'])
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst(),
  );
  return row?.timezone ?? 'UTC';
}

export function ordersRouter(deps: OrdersRouterDeps): ExpressRouter {
  const router = Router();

  // ============================================================
  // ADR-017 — Paket servis (takeaway) endpoint'leri (Session C).
  //
  // POST /orders gövdesinde `type: 'takeaway'` ise bu handler devralır;
  // değilse `next('route')` ile sonraki handler'a (dine_in legacy)
  // düşer. Kapsam: yalnız takeaway dalı; dine_in Phase 3'te discriminated
  // union'a alınacak.
  // ============================================================

  /**
   * `tenant:{tenantId}` room'una tipli `orders.*` event yayınlayan helper
   * (ADR-010 §11 Amendment 2026-06-28 / ADR-025 K5). Event isimleri
   * dot-notation 2-segment camelCase (`<domain>.<verbPast>`, §11.1); payload
   * `ServerToClientEvents`'e tip-bağlı + emit ÖNCESİ zod parse (§11.3).
   *
   * Direct `io.emit` apps/api'de ESLint `no-restricted-syntax` ile yasak;
   * burası ADR-010 §11.3 emit path'i (eslint config exception path).
   * deps.io undefined ise no-op (test stub uyumluluğu).
   *
   * tenant:{id} room'una role:waiter dahil tüm socket join olur (ADR-010
   * §4.2) → mobil "canlı ortak masa tahtası" ek room olmadan tüketir.
   */
  function emitTenant(
    tenantId: string,
    event: 'orders.created',
    payload: OrderCreatedPayload,
  ): void;
  function emitTenant(
    tenantId: string,
    event: 'orders.statusChanged',
    payload: OrderStatusChangedPayload,
  ): void;
  function emitTenant(
    tenantId: string,
    event: 'orders.cancelled',
    payload: OrderCancelledPayload,
  ): void;
  function emitTenant(
    tenantId: string,
    event: 'orders.customerAssigned',
    payload: OrderCustomerAssignedPayload,
  ): void;
  function emitTenant(
    tenantId: string,
    event:
      | 'orders.created'
      | 'orders.statusChanged'
      | 'orders.cancelled'
      | 'orders.customerAssigned',
    payload:
      | OrderCreatedPayload
      | OrderStatusChangedPayload
      | OrderCancelledPayload
      | OrderCustomerAssignedPayload,
  ): void {
    if (deps.io === undefined) return;
    // ADR-010 §11.3 + Amendment K5 — tek emit path. Raw `.of().to().emit()`
    // yerine `emitToTenant` helper'ına delege (parse + fire-and-forget K4);
    // eslint `no-restricted-syntax` broad selector'ı raw emit'i yasaklar.
    const io = deps.io;
    switch (event) {
      case 'orders.created':
        emitToTenant(
          { io, eventName: event, payloadSchema: OrderCreatedPayloadSchema },
          tenantId,
          payload as OrderCreatedPayload,
        );
        return;
      case 'orders.statusChanged':
        emitToTenant(
          {
            io,
            eventName: event,
            payloadSchema: OrderStatusChangedPayloadSchema,
          },
          tenantId,
          payload as OrderStatusChangedPayload,
        );
        return;
      case 'orders.cancelled':
        emitToTenant(
          { io, eventName: event, payloadSchema: OrderCancelledPayloadSchema },
          tenantId,
          payload as OrderCancelledPayload,
        );
        return;
      case 'orders.customerAssigned':
        emitToTenant(
          {
            io,
            eventName: event,
            payloadSchema: OrderCustomerAssignedPayloadSchema,
          },
          tenantId,
          payload as OrderCustomerAssignedPayload,
        );
        return;
    }
  }

  /**
   * ADR-028 (ADR-010 §11.6) — invalidate-only `tables.changed` emit. Masayı
   * Değiştir sonrası kaynak + hedef masa için tenant room'una gönderilir; web +
   * mobil tahta `['tables']` invalidate eder. `deps.io === undefined` → no-op
   * (test/io'suz akış kırılmaz). `tables.ts` içindeki eşdeğer helper'ın ikizi.
   */
  function emitTablesChanged(
    tenantId: string,
    payload: TablesChangedPayload,
  ): void {
    if (deps.io === undefined) return;
    emitToTenant(
      {
        io: deps.io,
        eventName: 'tables.changed',
        payloadSchema: TablesChangedPayloadSchema,
      },
      tenantId,
      payload,
    );
  }

  /**
   * ADR-020 K6 / ADR-010 §11.3 Amendment K3 — `tenant:{id}:role:kitchen`
   * room'una tipli KDS event yayınlayan role-scoped helper. `emitToRole`
   * (`emit.ts`) delegasyonu → emit-öncesi zod safeParse + fire-and-forget K4
   * (parse/emit hatası mutfağa gitmez, sipariş-create'i 500 yapmaz). Böylece
   * 4 KDS emit-site'ı raw `.of().to().emit()` bypass yerine tek emit path'e
   * girer (eslint broad selector uyumu, K5). `deps.io === undefined` → no-op.
   */
  function emitKitchen(
    tenantId: string,
    event: 'kitchen.orderSent',
    payload: KitchenOrderSentPayload,
  ): void;
  function emitKitchen(
    tenantId: string,
    event: 'kitchen.itemStatusChanged',
    payload: KitchenItemStatusChangedPayload,
  ): void;
  function emitKitchen(
    tenantId: string,
    event: 'kitchen.orderSent' | 'kitchen.itemStatusChanged',
    payload: KitchenOrderSentPayload | KitchenItemStatusChangedPayload,
  ): void {
    if (deps.io === undefined) return;
    const io = deps.io;
    if (event === 'kitchen.orderSent') {
      emitToRole(
        { io, eventName: event, payloadSchema: KitchenOrderSentPayloadSchema },
        tenantId,
        'kitchen',
        payload as KitchenOrderSentPayload,
      );
      return;
    }
    emitToRole(
      {
        io,
        eventName: event,
        payloadSchema: KitchenItemStatusChangedPayloadSchema,
      },
      tenantId,
      'kitchen',
      payload as KitchenItemStatusChangedPayload,
    );
  }

  /**
   * ADR-013 Amendment 9 — kitchen step of a replayed request. The order write
   * and the kitchen ticket are two transactions; when the first attempt died in
   * between, the retry is the only thing that can still get the food cooked.
   * The claim (`new` → `sent`) is atomic, so an attempt that did finish — or is
   * finishing right now — leaves nothing here and no second ticket is printed.
   *
   * @returns true when a ticket was queued (item statuses changed).
   */
  async function sendMissedKitchenItems(
    tenantId: string,
    orderId: string,
    actorUserId: string,
  ): Promise<boolean> {
    const missed = await withTenant(deps.db, tenantId, async (trx) => {
      const order = await trx
        .selectFrom('orders')
        .select(['order_no', 'order_type', 'table_code_snapshot', 'area_name_snapshot'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', orderId)
        .where('status', 'not in', [...TERMINAL_ORDER_STATUSES])
        // Same row lock as payment and cancel: an order closing right now is seen closed.
        .forUpdate()
        .executeTakeFirst();
      if (order === undefined) return null;
      const items = await createOrdersRepository(deps.db).claimNewKitchenItemsTx(
        trx,
        tenantId,
        orderId,
      );
      if (items.length === 0) return null;
      await enqueueKitchenJob(trx, {
        orderId,
        tenantId,
        orderNo: order.order_no,
        tableCodeSnapshot: order.table_code_snapshot,
        areaNameSnapshot: order.area_name_snapshot,
        waiterUserId: actorUserId,
        itemIds: items.map((k) => k.id),
      });
      return { orderType: order.order_type, items };
    });
    if (missed === null) return false;

    logger.warn(
      { orderId, itemCount: missed.items.length },
      '[orders] replay queued a kitchen ticket the first attempt had missed',
    );
    emitKitchen(tenantId, 'kitchen.orderSent', {
      orderId,
      orderType: missed.orderType,
      items: missed.items.map((k) => ({
        id: k.id,
        productName: k.product_name,
        quantity: k.quantity,
      })),
    });
    return true;
  }

  /**
   * Müşteri adres satırını "addressLine, neighborhood, district" şeklinde
   * tek satıra serialize eder; null/boş alanları atlar. Snapshot text;
   * audit/UI için hazır görüntü.
   */
  function formatAddressSnapshot(addr: {
    address_line: string;
    neighborhood: string | null;
    district: string | null;
  }): string {
    const parts: string[] = [addr.address_line];
    if (addr.neighborhood !== null && addr.neighborhood.trim() !== '')
      parts.push(addr.neighborhood);
    if (addr.district !== null && addr.district.trim() !== '')
      parts.push(addr.district);
    return parts.join(', ');
  }

  /**
   * ADR-039 Amendment 2 K5 + K10 — `kitchen` rolü için müşteri PII maskesi.
   *
   * K5 ile `PATCH /orders/:id/takeaway-stage` 4 role açıldı. O ucun yanıtı
   * `toOrderResponseDto`'dur ve içinde **`customerPhone`** var. ADR-039 K10
   * *"mutfak terminalinin müşteri verisiyle hiçbir işi yoktur"* diyor; güvenlik
   * kapısı bunu ORTA bulgu olarak işaretledi.
   *
   * Telefon yalnız bu DTO'da, `customer_phones` join'iyle geliyor: maskelenmeden
   * bırakılırsa paylaşımlı, oturumu hiç kapanmayan bir terminale müşteri
   * numarası düşer. Ham satır dönen uçların adresi `maskOrderRow`'da.
   *
   * Ürün sahibi kararı (2026-09-27): **maskelenir.** Sonucu: mobil Mutfak/Paket
   * sekmesinde "Ara" butonu `kitchen` rolünde çalışmaz (numara gelmez) —
   * kuryeyi arayan zaten kasa/garson. Aşama butonları etkilenmez.
   *
   * ⚠️ Yalnız bu uçta uygulanır, çünkü `toOrderResponseDto`'nun diğer 5 çağrı
   * yerinin hepsi `kitchen`'a KAPALI (POST /orders ve PATCH aileleri
   * admin/cashier/waiter). Maskeyi DTO'nun içine gömmek, kitchen'a hiç
   * ulaşmayan yollara ölü bir dal eklemek olurdu.
   */
  function maskCustomerPiiForKitchen(
    dto: Record<string, unknown>,
    role: string | undefined,
  ): Record<string, unknown> {
    if (role !== 'kitchen') return dto;
    return {
      ...dto,
      customerPhone: null,
      deliveryAddressSnapshot: null,
      deliveryNote: null,
    };
  }

  /**
   * Ham `orders` satırı dönen HER yanıt buradan geçer.
   *
   * Denetim N-21 — mutfak terminali teslimat adresini ve tarifini görmez.
   * ADR-064 — indirimi kimin yaptığını (ad ve kullanıcı numarası) yalnız
   * yönetici ve kasiyer görür; diğer rollerde iki alan da yanıttan çıkar.
   */
  function maskOrderRow<
    T extends {
      delivery_address_snapshot: string | null;
      delivery_note: string | null;
      discount_by_name: string | null;
      discount_by_user_id: string | null;
    },
  >(row: T, role: string): Omit<T, 'discount_by_name' | 'discount_by_user_id'> {
    if (role === 'admin' || role === 'cashier') return row;
    const { discount_by_name: _name, discount_by_user_id: _userId, ...visible } = row;
    if (role !== 'kitchen') return visible;
    return { ...visible, delivery_address_snapshot: null, delivery_note: null };
  }

  /**
   * findOrderById çıktısını OrderResponseSchema'ya uygun camelCase DTO'ya
   * dönüştürür. KDV breakdown henüz yok, tax=0 (v5.1+ tax engine).
   * total = ödenecek tutar; subtotal = total + indirim (ADR-064 K3).
   */
  function toOrderResponseDto(
    detail: NonNullable<
      Awaited<
        ReturnType<ReturnType<typeof createOrdersRepository>['findOrderById']>
      >
    >,
  ): Record<string, unknown> {
    const { order, items, customer } = detail;
    const primaryPhone =
      customer?.phones[0]?.normalized_phone ?? null;
    return {
      id: order.id,
      tenantId: order.tenant_id,
      type: order.order_type,
      status: order.status,
      tableId: order.table_id,
      orderNo: order.order_no,
      waiterUserId: order.waiter_user_id,
      takeawayStage: order.takeaway_stage,
      customerId: order.customer_id,
      customerName: customer?.full_name ?? null,
      customerPhone: primaryPhone,
      deliveryAddressSnapshot: order.delivery_address_snapshot,
      deliveryNote: order.delivery_note,
      plannedPaymentType: order.planned_payment_type,
      items: items.map((it) => ({
        id: it.id,
        productId: it.product_id,
        productName: it.product_name,
        quantity: it.quantity,
        unitPriceCents: it.unit_price_cents,
        lineTotalCents: it.total_cents,
        notes: it.note,
        createdByUserId: it.created_by_user_id,
        createdByName: it.created_by_name,
      })),
      subtotalCents: order.total_cents + order.discount_cents,
      discountCents: order.discount_cents,
      taxCents: 0,
      totalCents: order.total_cents,
      createdAt: order.created_at.toISOString(),
      updatedAt: order.updated_at.toISOString(),
    };
  }

  /**
   * POST /orders — discriminated union dispatch (ADR-017 §3).
   * `type === 'takeaway'` → bu handler; aksi → `next('route')` legacy
   * dine_in handler'ına düşer.
   *
   * Akış:
   *   1. Müşteri exists + tenant match (yoksa 404 CUSTOMER_NOT_FOUND)
   *   2. customerAddressId verilirse adres satırı oku → snapshot text
   *   3. items[].productId batch resolve — DB unitPrice otoriter
   *   4. subtotal/total hesabı (kuruş, integer)
   *   5. Tek transaction: createTakeawayOrder + audit
   *   6. Socket emit + 201 OrderResponse
   *
   * Idempotency (ADR-013 Amd1 / ADR-039 K1): opsiyonel `idempotencyKey`
   * (gövde veya `Idempotency-Key` header). Dolu ise retry TEK sipariş üretir
   * ve replay'de **hiçbir yan etki tekrarlanmaz** (fiş kuyruğu, socket emit,
   * audit) — basılan kâğıt geri alınamaz. Yanıt replay'de 200, ilk yazımda
   * 201'dir; gövde şekli aynıdır (dine_in `{order, items}` DEĞİL, düz DTO).
   */
  router.post(
    '/',
    authenticate(deps.accessSecret),
    authorize(['admin', 'cashier', 'waiter']),
    async (req: Request, res: Response, next: NextFunction) => {
      // Sadece takeaway dalını burada işle; dine_in legacy handler'a düşsün.
      if (req.body?.type !== 'takeaway') {
        return next('route');
      }
      // ADR-013 Amd1 K8 — `Idempotency-Key` header desteği (dine_in + payments
      // paritesi); gövdedeki alan önceliklidir.
      if (
        req.body !== null &&
        typeof req.body === 'object' &&
        req.body.idempotencyKey === undefined
      ) {
        const headerKey = req.get('Idempotency-Key');
        if (headerKey !== undefined && headerKey.trim() !== '') {
          req.body.idempotencyKey = headerKey.trim();
        }
      }
      const parsed = CreateOrderRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        return next(parsed.error);
      }
      const input = parsed.data as CreateTakeawayOrderInput;
      // ADR-064 K7 — the route is open to waiters, giving a discount is not.
      const mayDiscount = req.user!.role === 'admin' || req.user!.role === 'cashier';
      if (input.discount !== undefined && !mayDiscount) {
        return next(domainError('AUTH_FORBIDDEN', 403));
      }

      try {
        const tenantId = req.user!.tenantId;
        const actorUserId = req.user!.userId;

        // Actor name lookup (ADR-013 §5 actor rozeti) — JWT'de username yok,
        // DB'den `users.username` çek. dine_in pattern (orders.ts:660-668).
        // ADR-041 Amd7 F4e-2 — `users` force-RLS'li (mig 065) → sarılmazsa
        // 0 satır → her paket sipariş 401 USER_NOT_FOUND (paket servis durur).
        const actor = await withTenant(deps.db, tenantId, (trx) =>
          createUsersRepository(trx).findById(tenantId, actorUserId),
        );
        if (actor === null) {
          return next(domainError('USER_NOT_FOUND', 401));
        }
        const actorName = actor.username;

        // Aynı key ile ikinci istek → otoriter sipariş gövdesi 200 ile verilir.
        const respondReplay = async (replayOrderId: string): Promise<void> => {
          // ADR-041 F3a — orders RLS'li → withTenant context.
          const replayDetail = await withTenant(deps.db, tenantId, (trx) =>
            createOrdersRepository(deps.db).findOrderById(trx, tenantId, replayOrderId),
          );
          if (replayDetail === null) {
            return next(domainError('ORDER_NOT_FOUND', 404));
          }
          // Savunma katmanı (security-review minor): key uzayı v4 UUID olduğu
          // için pratikte sömürülemez, ama replay yolu bir istemcinin
          // GÖNDERDİĞİ değere göre başka bir siparişin gövdesini döndürür.
          // Aynı tenant'ta bir dine_in adisyonunun key'i tahmin/yeniden
          // kullanılırsa bu uç onu paket sipariş gibi sunardı. Tür uyuşmuyorsa
          // replay YOK: istek çakışma olarak reddedilir.
          if (replayDetail.order.order_type !== 'takeaway') {
            return next(domainError('ORDER_INVARIANT_VIOLATED', 409));
          }
          await sendMissedKitchenItems(tenantId, replayOrderId, actorUserId);
          res.status(200).json({ data: toOrderResponseDto(replayDetail) });
        };

        // Audit N-87 — a retry whose first attempt was written gets that result
        // back before the customer/address/product checks: those may have
        // changed since, the order did not.
        const createKey = input.idempotencyKey;
        if (createKey !== undefined) {
          const written = await withTenant(deps.db, tenantId, (trx) =>
            trx
              .selectFrom('orders')
              .select('id')
              .where('tenant_id', '=', tenantId)
              .where('idempotency_key', '=', createKey)
              .executeTakeFirst(),
          );
          if (written !== undefined) {
            await respondReplay(written.id);
            return;
          }
        }

        // 1. Müşteri exists + tenant match.
        // ADR-041 F4c — customers RLS'li → withTenant context ŞART. Sarılmazsa
        // app_tenant altında 0 satır → her paket sipariş CUSTOMER_NOT_FOUND
        // (paket servis tamamen durur).
        const customer = await withTenant(deps.db, tenantId, (trx) =>
          trx
            .selectFrom('customers')
            .select(['id', 'full_name'])
            .where('tenant_id', '=', tenantId)
            .where('id', '=', input.customerId)
            .where('deleted_at', 'is', null)
            .executeTakeFirst(),
        );
        if (customer === undefined) {
          return next(domainError('CUSTOMER_NOT_FOUND', 404));
        }

        // 2. Adres snapshot (opsiyonel).
        let deliveryAddressSnapshot: string | null = null;
        if (input.customerAddressId !== undefined) {
          // Closure içinde daralma korunsun diye yerel sabite alınır.
          const customerAddressId = input.customerAddressId;
          // ADR-041 F4c — customer_addresses RLS'li → withTenant context ŞART.
          const addr = await withTenant(deps.db, tenantId, (trx) =>
            trx
              .selectFrom('customer_addresses')
              .select(['address_line', 'neighborhood', 'district'])
              .where('tenant_id', '=', tenantId)
              .where('customer_id', '=', input.customerId)
              .where('id', '=', customerAddressId)
              .where('is_deleted', '=', false)
              .executeTakeFirst(),
          );
          if (addr === undefined) {
            return next(domainError('CUSTOMER_ADDRESS_NOT_FOUND', 404));
          }
          deliveryAddressSnapshot = formatAddressSnapshot(addr);
        }

        // 3. Kalem snapshot resolve — dine_in ile ORTAK `resolveItemSnapshots`
        //    (ADR-013 §2 sunucu fiyat otoritesi; UI fiyatları YOK SAYILIR).
        //    Bu akışın kendi daraltılmış döngüsü vardı ve `variantId` +
        //    `selectedAttributes`'i sessizce düşürüyordu → paket siparişte
        //    yanlış porsiyon + tahsil edilmeyen fiyat farkı (S104 canlı
        //    tespit). Tek resolver → iki akış ayrışamaz.
        // ADR-041 F4b — katalog snapshot okuması (products/variants/categories/
        // attributes) tenant context altında koşmalı (RLS). Read-only; write tx ayrı.
        const { items: itemsResolved, priceOverrides } = await withTenant(
          deps.db,
          tenantId,
          (trx) =>
            resolveItemSnapshots(
              trx,
              tenantId,
              input.items,
              actorUserId,
              actorName,
            ),
        );

        // 4. Toplam (KDV v5.1; subtotal=total).
        const totalCents = itemsResolved.reduce(
          (sum, it) => sum + it.totalCents,
          0,
        );

        const newOrderId = randomUUID();
        const repo = createOrdersRepository(deps.db);

        // 5. Tek transaction: order + items insert + audit.
        //    ADR-013 Amd1 K7 — replay'de audit de YAZILMAZ: sipariş zaten
        //    önceki denemede oluştu, ikinci bir `order.created` kaydı denetim
        //    izini kirletirdi.
        let replayed = false;
        // Tip `string` (randomUUID()'in template-literal daraltması DEĞİL):
        // replay dalında değer DB'den gelir, bir literal-UUID değildir.
        let orderId: string = newOrderId;
        // ADR-064 K3 — what the guest pays, as the database computed it.
        let payableCents = totalCents;
        // ADR-041 F3a — orders RLS'li → withTenant context (tenant izolasyonu).
        await withTenant(deps.db, tenantId, async (trx) => {
          const created = await repo.createTakeawayOrder(trx, {
            id: newOrderId,
            tenantId,
            // ADR-008 §4.1: actor (admin/cashier/waiter) user_id'i geç → repo
            // INSERT'e yazar; ABAC waiter scope filter'ı bunu kullanır.
            waiterUserId: actorUserId,
            customerId: input.customerId,
            customerAddressId: input.customerAddressId ?? null,
            deliveryAddressSnapshot,
            deliveryNote: input.deliveryNote ?? null,
            note: input.note ?? null,
            plannedPaymentType: input.plannedPaymentType,
            items: itemsResolved,
            subtotalCents: totalCents,
            taxCents: 0,
            totalCents,
            idempotencyKey: input.idempotencyKey ?? null,
          });
          replayed = created.replayed;
          orderId = created.id;
          if (replayed) return;
          payableCents = (
            await trx
              .selectFrom('orders')
              .select('total_cents')
              .where('id', '=', orderId)
              .where('tenant_id', '=', tenantId)
              .executeTakeFirstOrThrow()
          ).total_cents;
          const discounted =
            input.discount === undefined
              ? null
              : await repo.setDiscountTx(trx, tenantId, orderId, {
                  rule: input.discount,
                  expectedTotalCents: payableCents,
                  actorUserId,
                  actorName,
                });
          if (discounted !== null) payableCents = discounted.order.total_cents;
          await writeAudit(trx, {
            tenantId,
            eventType: 'order.created',
            actorUserId,
            entityType: 'order',
            entityId: orderId,
            rawPayload: {
              order_id: orderId,
              type: 'takeaway',
              customer_id: input.customerId,
              total_cents: payableCents,
              item_count: itemsResolved.length,
              planned_payment_type: input.plannedPaymentType,
              // ADR-013 Amendment 5 K6 — yalnız en az bir override varsa eklenir.
              ...(priceOverrides.length > 0 ? { price_overrides: priceOverrides } : {}),
            },
          });
          if (discounted !== null) {
            await writeAudit(trx, {
              tenantId,
              eventType: 'order.discount_applied',
              actorUserId,
              entityType: 'order',
              entityId: orderId,
              rawPayload: discountAuditPayload(discounted.before, discounted.order),
            });
          }
        });

        // 5.1 ADR-013 Amd1 K7 / ADR-039 K1 — REPLAY: aynı key ile ikinci
        // istek. Sipariş zaten var; buradan sonraki her adım bir YAN ETKİdir
        // (mutfak fişi, paket fişi, socket emit, KDS 'sent' işareti) ve
        // tekrarlanırsa kâğıt iki kez basılır. Erken dön: otoriter sipariş
        // gövdesi 200 ile verilir, istemci "gitti mi?" belirsizliğinden çıkar.
        if (replayed) {
          await respondReplay(orderId);
          return;
        }

        // 6. Socket emit + 201 detail.
        emitTenant(tenantId, 'orders.created', {
          orderId,
          type: 'takeaway',
          takeawayStage: 'preparing',
          total_cents: payableCents,
        });

        // 6.1 KDS hook (ADR-020 K2 + K12): kitchen_print=true kategori
        // altındaki item'ları status='sent' set + kitchen.orderSent emit.
        // Denetim N-14: kalem talebi (`new`→`sent`, tek atomik UPDATE) ve
        // mutfak fişi (ADR-004 Phase 3 PR-4b print_jobs INSERT) AYNI işlemde —
        // eşzamanlı bir istek aynı kalemi ikinci fişe sokamaz; fiş yazılamazsa
        // kalem `new` kalır. createTakeawayOrder void döner → order_no için
        // kısa SELECT aynı işlemde.
        // ADR-041 F3a/F3b — orders + order_items RLS'li → withTenant context.
        const kitchenItems = await withTenant(deps.db, tenantId, async (trx) => {
          const claimed = await repo.claimNewKitchenItemsTx(trx, tenantId, orderId);
          if (claimed.length === 0) return claimed;
          const orderRow = await trx
            .selectFrom('orders')
            .select(['order_no'])
            .where('id', '=', orderId)
            .where('tenant_id', '=', tenantId)
            .executeTakeFirstOrThrow();
          await enqueueKitchenJob(trx, {
            orderId,
            tenantId,
            orderNo: orderRow.order_no,
            tableCodeSnapshot: null, // takeaway → "PAKET" render
            areaNameSnapshot: null, // takeaway → bölge yok
            waiterUserId: actorUserId,
            itemIds: claimed.map((k) => k.id),
          });
          return claimed;
        });

        if (kitchenItems.length > 0) {
          emitKitchen(tenantId, 'kitchen.orderSent', {
            orderId,
            orderType: 'takeaway',
            items: kitchenItems.map((k) => ({
              id: k.id,
              productName: k.product_name,
              quantity: k.quantity,
            })),
          });
        }

        // ADR-032 Amd3 K5 — kasa paket fişi. `kitchenItems` guard'ının DIŞINDA
        // ve KOŞULSUZ: yalnız içecek içeren bir paket siparişi de paketlenir
        // ve teslim edilir; mutfak fişi olmasa da kasa fişi çıkmalıdır.
        // Mutfak enqueue'sundan SONRA çağrılır (mutfak zaman-kritiktir).
        // Best-effort: fiş üretilemezse sipariş oluşturma BAŞARISIZ OLMAZ.
        try {
          // ADR-041 F3a — enqueuePackingJob orders okur → withTenant context.
          await withTenant(deps.db, tenantId, (trx) =>
            enqueuePackingJob(trx, {
              orderId,
              tenantId,
              actorUserId,
              // ADR-045 K5 — sipariş oluşturmada OTOMATİK baskı.
              trigger: 'auto',
            }),
          );
        } catch (err) {
          logger.error({ err, orderId }, '[packing-receipt] enqueue failed');
        }

        // ADR-041 F3a — orders RLS'li → withTenant context.
        const detail = await withTenant(deps.db, tenantId, (trx) =>
          repo.findOrderById(trx, tenantId, orderId),
        );
        if (detail === null) {
          return next(domainError('ORDER_NOT_FOUND', 404));
        }
        res.status(201).json({ data: toOrderResponseDto(detail) });
        return;
      } catch (err) {
        if (err instanceof RepositoryError) {
          if (err.cause === 'foreign_key' && err.messageKey === 'CUSTOMER_NOT_FOUND') {
            return next(domainError('CUSTOMER_NOT_FOUND', 404));
          }
          if (err.cause === 'check' && err.messageKey === 'DISCOUNT_EXCEEDS_TOTAL') {
            return next(domainError('DISCOUNT_EXCEEDS_TOTAL', 409));
          }
          if (err.cause === 'check') {
            return next(domainError('ORDER_INVARIANT_VIOLATED', 409));
          }
        }
        return next(err);
      }
    },
  );

  /**
   * GET /orders?type=takeaway&status=open — açık paket servis kuyruğu.
   * Sprint kapsamı: yalnız takeaway. type=takeaway filtresi yoksa
   * legacy handler'a düşer (next('route')).
   */
  router.get(
    '/',
    authenticate(deps.accessSecret),
    // ADR-008 §1: GET /orders 4 rol için izinli (kitchen dahil). Takeaway
    // specific filter route handler içinde — kitchen `?type=takeaway` çağrısı
    // yapmazsa `next('route')` ile legacy handler'a düşer (200 OK).
    // Eğer authorize burada kitchen'i 403 atarsa Express zincirde sonraki
    // legacy handler'a hiç düşmez — kullanım hatası.
    authorize(['admin', 'cashier', 'waiter', 'kitchen']),
    // Eski davranış: type filtresi yoksa legacy handler. Doğrulamadan ÖNCE
    // (denetim N-29): paket şeması genel listenin geçerli durumlarını reddediyordu.
    (req: Request, _res: Response, next: NextFunction) => {
      if (req.query['type'] !== 'takeaway') return next('route');
      return next();
    },
    validateQuery(TakeawayListQuerySchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const tenantId = req.user!.tenantId;
        const repo = createOrdersRepository(deps.db);
        // ADR-041 F3a — orders RLS'li → withTenant context.
        const rows = await withTenant(deps.db, tenantId, (trx) =>
          repo.listOpenTakeawayOrders(trx, tenantId),
        );
        res.status(200).json({
          data: rows.map((r) => ({
            id: r.id,
            orderNo: r.order_no,
            customerId: r.customer_id,
            // ADR-067 — "Yemeksepeti 42" where a name would be; the guest's own is on the slip.
            customerName:
              r.platform === null
                ? r.customer_name
                : platformOrderLabel({ platform: r.platform.channel as DeliveryPlatform, externalCode: r.platform.externalCode }),
            totalCents:
              r.platform === null
                ? r.total_cents
                : shownMoney(r.platform.channel, { totalCents: r.total_cents, discountCents: r.platform.discountCents, platformDiscountCents: r.platform.platformDiscountCents }).totalCents,
            takeawayStage: r.takeaway_stage,
            plannedPaymentType: r.planned_payment_type,
            createdAt: r.created_at.toISOString(),
            platform:
              r.platform === null
                ? null
                : {
                    orderId: r.platform.orderId,
                    cancelReasons: allowedReasons({ platform: r.platform.channel as DeliveryPlatform, deliveryMode: r.platform.deliveryMode }, 'cancel'),
                    hasCancelledItems: r.platform.hasCancelledItems,
                    // Amd9 — null: the courier brings no money back for the sale.
                    door:
                      r.platform.collectCents > r.platform.collectExtraCents
                        ? {
                            collectCents: r.platform.collectCents,
                            collectExtraCents: r.platform.collectExtraCents,
                            type: r.platform.collectType === 'cash' || r.platform.collectType === 'card' ? r.platform.collectType : null,
                          }
                        : null,
                  },
          })),
          total: rows.length,
        });
        return;
      } catch (err) {
        return next(err);
      }
    },
  );

  /**
   * POST /orders/:id/print-bill — on-demand müşteri adisyonu baskısı (ADR-027 Faz A).
   *
   * Garson dahil herkes (admin/cashier/waiter, ADR-008 §7e) adisyon bastırır.
   * Order resolve (404 ORDER_NOT_FOUND), bill ESC/POS render → `print_jobs` queued
   * insert (`kind='bill'`); Print Agent generic puller basar. comp/iptal/ödeme
   * DEĞİL — yalnız baskı; `print.bill` yetkisi. Tenant-scoped.
   *
   * Canlı bug fix (2026-07-27): bu buton PAKET siparişte de görünür ama
   * `enqueueBillJob` KASITLI OLARAK müşteri PII çekmez (dine_in adisyonu
   * için doğrudur — ADR-024 KVKK minimizasyonu). Paket siparişin doğru
   * şablonu `enqueuePackingJob`'dur (müşteri adı/telefon/adres basar —
   * ADR-032 Amd3 K4/K5/K6, satır ~2456'daki qty-change re-enqueue ile aynı
   * `order_type !== 'dine_in'` ayrımı). Route'un tek-fetch otoritesi
   * ilkesini bozmadan (Amd1) yalnız ayrım için ucuz bir `order_type` okuması
   * eklenir; asıl veri çekimi seçilen enqueue fonksiyonunun kendi işi kalır.
   *
   * ADR-032 Amd4 (K3) — opsiyonel `targetPrinterId` gövdesi: kullanıcı fişin
   * HANGİ fiziksel yazıcıdan çıkacağını seçer (kasa yazıcısı arızalıyken
   * mutfak yazıcısından bastırma yolu). Alan yoksa `target_agent_id = NULL` →
   * bugünkü davranış bit-bit korunur (mobil ve `pay_and_print` çağıranları
   * hiç değişmez). Çevrimdışı hedef HATA DEĞİLDİR: iş kuyruğa girer ve bekler.
   */
  router.post(
    '/:id/print-bill',
    authenticate(deps.accessSecret, { allowWhenLocked: true }), // ADR-053 K3.3 closes an existing bill
    authorize(['admin', 'cashier', 'waiter']),
    validateParams(idParamSchema),
    validateBody(PrintBillRequestSchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const tenantId = req.user!.tenantId;
        const actorUserId = req.user!.userId;
        const orderId = req.params.id as string;
        const { targetPrinterId } = req.body as PrintBillRequest;

        // Hedef doğrulama — wire `targetPrinterId` ↔ DB `target_agent_id`
        // eşlemesi YALNIZ burada yapılır (K3). Doğrulanmamış id enqueue'ya
        // geçmez: FK ihlali 500 üretirdi, cross-tenant id ise başka işletmenin
        // yazıcısına iş yazardı.
        if (targetPrinterId !== undefined) {
          // ADR-041 Amd7 K3 — `agents` force-RLS (mig 064) → tenant context.
          // Sarım eksik kalırsa 0 satır → HER hedef seçimi 404 PRINTER_NOT_FOUND
          // (kullanıcı kendi yazıcısını seçse bile).
          const printer = await withTenant(deps.db, tenantId, (trx) =>
            trx
              .selectFrom('agents')
              .select(['id', 'revoked_at'])
              .where('tenant_id', '=', tenantId)
              .where('id', '=', targetPrinterId)
              .executeTakeFirst(),
          );
          // Yok / cross-tenant → 404 (enumeration sızdırmaz).
          if (printer === undefined) {
            return next(domainError('PRINTER_NOT_FOUND', 404));
          }
          // Devre dışı yazıcı hiç basmaz → sonsuza dek bekleyen iş üretmeyelim.
          if (printer.revoked_at !== null) {
            return next(domainError('PRINTER_REVOKED', 409));
          }
        }

        // ADR-041 F3a — orders RLS'li → withTenant context.
        const orderTypeRow = await withTenant(deps.db, tenantId, (trx) =>
          trx
            .selectFrom('orders')
            .select(['order_type'])
            .where('tenant_id', '=', tenantId)
            .where('id', '=', orderId)
            .executeTakeFirst(),
        );
        if (orderTypeRow === undefined) {
          return next(domainError('ORDER_NOT_FOUND', 404));
        }

        // enqueueBillJob/enqueuePackingJob tek-fetch otoritesi (ADR-027 Amd1) —
        // seçilen helper order + items + modifiers'ı orderId'den kendi çeker.
        // false = order bulunamadı (ya da paket akışında kalem yok) → 404.
        // ADR-041 F3a — helper'lar orders okur → tüm ternary tek withTenant context.
        const enqueued = await withTenant(deps.db, tenantId, (trx) =>
          orderTypeRow.order_type === 'dine_in'
            ? enqueueBillJob(trx, {
                orderId,
                tenantId,
                actorUserId,
                targetAgentId: targetPrinterId,
              })
            : enqueuePackingJob(trx, {
                orderId,
                tenantId,
                actorUserId,
                targetAgentId: targetPrinterId,
                // ADR-045 K5 — kullanıcının "Adisyon yazdır" eylemi: işletme
                // otomatiği kapatmış olsa bile HER ZAMAN basar.
                trigger: 'manual',
              }),
        );
        if (!enqueued) {
          return next(domainError('ORDER_NOT_FOUND', 404));
        }
        res.status(202).json({ data: { enqueued: true } });
        return;
      } catch (err) {
        return next(err);
      }
    },
  );

  /**
   * PATCH /orders/:id/takeaway-stage — stage transition.
   *
   * Allowed:
   *   preparing → out_for_delivery
   *   out_for_delivery → delivered (delivered = paid + payments insert tx-içi)
   *
   * `collected` (ADR-067 Amd9): what really came back from the door of a platform order;
   * admin and cashier only. Less than asked → the difference is written as a refund.
   *
   * 400 NOT_TAKEAWAY: takeaway_stage NULL (dine_in/delivery sipariş).
   * 400 VALIDATION_ERROR: `collected` does not fit the order.
   * 409 INVALID_TRANSITION: kural dışı geçiş veya yarış (rowCount=0).
   */
  router.patch(
    '/:id/takeaway-stage',
    authenticate(deps.accessSecret, { allowWhenLocked: true }), // ADR-053 K3.3 closes an existing bill (delivered writes the payment)
    // ADR-039 Amendment 2 K5 — uç 4 role AÇILDI (waiter + kitchen eklendi).
    // Gerekçe: mobil Mutfak ekranındaki Paket sekmesinde aşama butonlarına
    // garson ve mutfak da basabilir (ürün sahibi kararı, S130).
    //
    // ⚠️ K5.2 — `delivered` geçişi ödeme satırı yazar ve adisyonu kapatır
    // (aşağıdaki ADIM yorumuna bakınız), yani bu roller DOLAYLI olarak
    // `payments` satırı yaratabilir.
    //
    // Dürüst tablo (K5.2 düzeltmesi 2026-09-27): `waiter` için bu YENİ bir
    // yetenek DEĞİL — `POST /payments` garsona bugün de açık
    // (`routes/payments.ts:61` = admin/cashier/waiter). Yeni maruziyet yalnız
    // `kitchen` rolündedir.
    //
    // Sınır: tutar istemciden GELMEZ (sunucu hesaplar); ödeme `void` ve
    // `PATCH /orders/:id` bu iki role KAPALI, `POST /payments` `kitchen`'a
    // kapalı kalır — `rbac-parity.test.ts` + sessiz-genişletme regresyon
    // testi (orders.takeaway.test.ts) bu sınırı korur.
    authorize(['admin', 'cashier', 'waiter', 'kitchen']),
    validateParams(idParamSchema),
    validateBody(UpdateTakeawayStageInputSchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const tenantId = req.user!.tenantId;
        const actorUserId = req.user!.userId;
        const orderId = req.params.id as string;
        const { stage: targetStage, collected } = req.body as UpdateTakeawayStageInput;
        // The other roles close the bill with the amounts of the server (ADR-039 Amd2 K5.2).
        if (collected !== undefined && req.user!.role !== 'admin' && req.user!.role !== 'cashier') {
          return next(domainError('AUTH_FORBIDDEN', 403));
        }
        const repo = createOrdersRepository(deps.db);

        // ADR-041 F3a — orders RLS'li → withTenant context.
        const detailBefore = await withTenant(deps.db, tenantId, (trx) =>
          repo.findOrderById(trx, tenantId, orderId),
        );
        if (detailBefore === null) {
          return next(domainError('ORDER_NOT_FOUND', 404));
        }
        const currentStage = detailBefore.order.takeaway_stage;
        if (currentStage === null) {
          return next(domainError('NOT_TAKEAWAY', 400));
        }

        // Allowed transitions table (ADR-017 Amd2 — sıralı akış).
        // `delivered` YALNIZ `out_for_delivery`'den işaretlenebilir; `preparing`'den
        // direkt teslim (kuryesiz kısayol, Amd1/#586) ürün-sahibi kararıyla GERİ
        // ALINDI: preparing → out_for_delivery → delivered zorunlu. Yalnız ileri yön.
        const validFrom: Record<typeof targetStage, readonly TakeawayStage[]> = {
          out_for_delivery: ['preparing'],
          delivered: ['out_for_delivery'],
        };
        if (!validFrom[targetStage].includes(currentStage)) {
          return next(domainError('INVALID_TRANSITION', 409));
        }

        // ADR-041 F3a — orders RLS'li → withTenant context.
        const result = await withTenant(deps.db, tenantId, async (trx) => {
          const r = await repo.updateTakeawayStage(
            trx,
            tenantId,
            orderId,
            currentStage,
            targetStage,
            // ADR-039 Amd2 — `delivered` ödemesinin aktörü kayda geçer.
            req.user!.userId,
            collected,
          );
          if (r.rowCount === 0) {
            // Yarış durumu: stage başkası tarafından değişti.
            throw domainError('INVALID_TRANSITION', 409);
          }
          await writeAudit(trx, {
            tenantId,
            eventType: 'order.takeaway_stage_changed',
            actorUserId,
            entityType: 'order',
            entityId: orderId,
            rawPayload: {
              order_id: orderId,
              from_stage: currentStage,
              to_stage: targetStage,
            },
          });
          // ADR-067 K5 — the platform hears of it later; this screen does not wait.
          await queueStageNewsTx(trx, { tenantId, orderId, stage: targetStage });
          if (r.paid === true) {
            await writeAudit(trx, {
              tenantId,
              eventType: 'order.paid',
              actorUserId,
              entityType: 'order',
              entityId: orderId,
              rawPayload: {
                order_id: orderId,
                // ADR-067 K3 — a platform order: the rows that were really written.
                ...(r.payments !== undefined
                  ? { payments: r.payments.map((p) => ({ type: p.type, amount_cents: p.amountCents })) }
                  : { payment_type: detailBefore.order.planned_payment_type ?? 'cash' }),
                // 2026-11-26 — teslimde GERÇEKTEN tahsil edilen (kalan);
                // önceden kısmi ödeme alındıysa toplam değil.
                amount_cents: r.collectedCents ?? detailBefore.order.total_cents,
                ...(collected !== undefined && r.asked != null
                  ? {
                      asked_cents: r.asked.amountCents, asked_type: r.asked.type,
                      received_cents: collected.amountCents, received_type: collected.type,
                    }
                  : {}),
              },
            });
          }
          if (r.short != null) await auditRefund(trx, { tenantId, actorUserId, result: r.short });
          return r;
        });

        emitTenant(tenantId, 'orders.statusChanged', {
          orderId,
          takeawayStage: targetStage,
          paid: result.paid === true,
        });

        // ADR-041 F3a — orders RLS'li → withTenant context.
        const detailAfter = await withTenant(deps.db, tenantId, (trx) =>
          repo.findOrderById(trx, tenantId, orderId),
        );
        if (detailAfter === null) {
          return next(domainError('ORDER_NOT_FOUND', 404));
        }
        // ADR-039 Amd2 K5/K10 — bu uç kitchen'a açık; müşteri PII'si maskelenir.
        res.status(200).json({
          data: maskCustomerPiiForKitchen(
            toOrderResponseDto(detailAfter),
            req.user?.role,
          ),
        });
        return;
      } catch (err) {
        if (
          err instanceof RepositoryError &&
          (err.messageKey === 'PLATFORM_PAYMENT_UNCLEAR' || err.messageKey === 'PLATFORM_ORDER_CANCELLED')
        ) {
          return next(domainError(err.messageKey, 409));
        }
        if (err instanceof RepositoryError && err.messageKey === 'DOOR_COLLECTION_INVALID') {
          return next(domainError('VALIDATION_ERROR', 400));
        }
        return next(err);
      }
    },
  );

  /**
   * POST /orders/:id/cancel — KANONİK adisyon iptali (ADR-027 Amendment 2 K9).
   *
   * Sipariş türüne göre dallanır: `dine_in` → `cancelOrderTx`,
   * `takeaway|delivery` → `cancelTakeawayOrder` (yalnız
   * `status='open' AND stage='preparing'`; diğer durumlar 409 INVALID_STATE).
   *
   * RBAC: admin + cashier + waiter (ADR-027 Amd2 K2). Eskiden admin-only idi
   * (ADR-034 B2, "parasal/operasyonel etki"); o gerekçe çürütülmedi, KAPI
   * DEĞİŞTİ — parasal koruma artık rolde değil PARA DURUMUNDA: aktif ödemesi
   * olan adisyonu `cancelOrderTx` tüm roller için reddeder
   * (`ORDER_HAS_PAYMENTS`). Sipariş TÜRÜ kısıtı yoktur (paket dahil).
   *
   * `PATCH /orders/:id`'in iptal dalı DEPRECATED. 2026-07-20 itibarıyla HİÇBİR
   * istemci onu kullanmıyor (web de bu uca geçti); yalnız API testlerinde
   * canlı, bu yüzden silinmedi. İkisi de aynı `cancelOrderTx` + aynı audit'i
   * çağırdığı için davranış ayrışmaz. PATCH garsona AÇILMAZ — o route
   * `status:'paid'` ile "Masayı Kapat"ı (para toplamadan kapatma) da yapıyor,
   * yani iptalden bağımsız bir sebeple admin/cashier'da kalmalı.
   */
  router.post(
    '/:id/cancel',
    authenticate(deps.accessSecret, { allowWhenLocked: true }), // ADR-053 K3.3 closes an existing bill
    authorize(['admin', 'cashier', 'waiter']),
    validateParams(idParamSchema),
    validateBody(cancelOrderBodySchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const tenantId = req.user!.tenantId;
        const actorUserId = req.user!.userId;
        const orderId = req.params.id as string;
        const repo = createOrdersRepository(deps.db);
        // K7 — sebep enum'u; API'de opsiyonel (web PATCH yolu kırılmasın),
        // mobil UI'da zorunlu. Audit'e enum KODU yazılır (serbest metin yok).
        const reason =
          (req.body as { reason?: OrderCancelReason }).reason ?? null;

        // ADR-041 F3a — orders RLS'li → withTenant context.
        const before = await withTenant(deps.db, tenantId, (trx) =>
          repo.findOrderById(trx, tenantId, orderId),
        );
        if (before === null) {
          return next(domainError('ORDER_NOT_FOUND', 404));
        }

        // ADR-004 Amd6 A5 — iptal fişi, iptal ANINDA canlı olan kalemleri
        // listeler. Denetim N-14: liste iptali yapan UPDATE'in kilit altındaki
        // RETURNING'inden gelir (kilitsiz ön-SELECT araya giren kalemi
        // kaçırıyordu).
        // ADR-041 F3a — orders RLS'li → withTenant context.
        const liveItemIds = await withTenant(deps.db, tenantId, async (trx) => {
          // K9 — tür dallanması. Bu YÖNLENDİRMEdir, yetkilendirme değil:
          // her iki dal da aynı rol kümesine açıktır, koruma para kapısındadır.
          let cancelledItemIds: string[];
          if (before.order.order_type === 'dine_in') {
            ({ cancelledItemIds } = await repo.cancelOrderTx(trx, tenantId, orderId));
          } else {
            const r = await repo.cancelTakeawayOrder(trx, tenantId, orderId);
            if (r.rowCount === 0) {
              throw domainError('INVALID_STATE', 409);
            }
            cancelledItemIds = r.cancelledItemIds;
          }
          await writeAudit(trx, {
            tenantId,
            eventType: 'order.cancelled',
            actorUserId,
            entityType: 'order',
            entityId: orderId,
            // ADR-024 Amendment 1 K2 — kanonik payload {order_id, auto}:
            // explicit (kullanıcı-tetikli) iptal → auto:false (3-yol parite;
            // auto-iptal A yolu auto:true). ADR-027 Amd2 K12: `reason` enum
            // kodu eklenir — "bu adisyon neden iptal edilmiş" sorusunun cevabı
            // (serbest metin YOK → PII riski yok; auto yolunda null).
            rawPayload: { order_id: orderId, auto: false, reason },
          });
          return cancelledItemIds;
        });

        // ADR-004 Amd6 A5/A7 — ADİSYON İPTAL fişi (PAKET etiketiyle);
        // 0-canlı-kalem → fiş yok; best-effort.
        if (liveItemIds.length > 0) {
          try {
            // ADR-041 F3a — enqueueCancelJob orders okur → withTenant context.
            await withTenant(deps.db, tenantId, (trx) =>
              enqueueCancelJob(trx, {
                tenantId,
                orderId,
                variant: 'order-cancel',
                itemIds: liveItemIds,
              }),
            );
          } catch (err) {
            // best-effort — Amd6 A7; iptal başarısı fişe bağlanmaz.
            logger.error({ err, orderId }, '[cancel-receipt] enqueue failed');
          }
        }

        emitTenant(tenantId, 'orders.cancelled', { orderId });

        // ADR-041 F3a — orders RLS'li → withTenant context.
        const after = await withTenant(deps.db, tenantId, (trx) =>
          repo.findOrderById(trx, tenantId, orderId),
        );
        if (after === null) {
          return next(domainError('ORDER_NOT_FOUND', 404));
        }
        res.status(200).json({ data: toOrderResponseDto(after) });
        return;
      } catch (err) {
        // ADR-027 Amd2 — reddin SEBEBİ istemciye taşınır. Varsayılan eşleme
        // `check` ihlallerini tek bir genel `ORDER_INVARIANT_VIOLATED`'a
        // düşürüyordu; mobilde garsona "işlem yapılamadı" demek yerine
        // "bu adisyonun ödemesi alınmış" diyebilmek için ayırt edilir.
        if (err instanceof RepositoryError && err.cause === 'check') {
          if (err.messageKey === 'ORDER_HAS_PAYMENTS') {
            return next(domainError('ORDER_HAS_PAYMENTS', 409));
          }
          if (err.messageKey === 'ORDER_CANCEL_NOT_ALLOWED') {
            return next(domainError('ORDER_CANCEL_NOT_ALLOWED', 409));
          }
        }
        return next(err);
      }
    },
  );

  /**
   * POST /orders — yeni sipariş + opsiyonel items[] atomik insert.
   * ADR-013 §1 (saf local cart) + §2 (snapshot server-side) + §9.1 (status='open').
   *
   * Kapsam (PR-4):
   *   - items[] varsa snapshot resolve + atomik insert (tek transaction)
   *   - 201 + nested order { items[] } response
   *   - Idempotency: ADR-013 Amendment 1 (FAZ 1 / PR-3) — opsiyonel
   *     `idempotencyKey` (body veya `Idempotency-Key` header). Dolu ise retry/yarış
   *     tek sipariş döner (200 replay); yoksa legacy davranış. BLOCKER M10-A-01.
   */
  router.post(
    '/',
    authenticate(deps.accessSecret),
    authorize(['admin', 'cashier', 'waiter']),
    // ADR-013 Amd1 K8 — `Idempotency-Key` header desteği (payments.ts paritesi):
    // body'de yoksa header'dan al (iki yol da kabul; HTTP standart paritesi).
    (req: Request, _res: Response, next: NextFunction) => {
      if (req.body && req.body.idempotencyKey === undefined) {
        const headerKey = req.get('Idempotency-Key');
        if (headerKey !== undefined && headerKey.trim() !== '') {
          req.body.idempotencyKey = headerKey.trim();
        }
      }
      next();
    },
    validateBody(OrderCreateApiRequestSchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const tenantId = req.user!.tenantId;
        const actorUserId = req.user!.userId;

        // Actor name lookup (ADR-013 §5 actor rozeti) — JWT'de username yok,
        // DB'den `users.username` çek.
        // ADR-041 Amd7 F4e-2 — `users` force-RLS'li (mig 065) → sarılmazsa
        // 0 satır → 401 USER_NOT_FOUND (sipariş açma / ürün ekleme durur).
        const actor = await withTenant(deps.db, tenantId, (trx) =>
          createUsersRepository(trx).findById(tenantId, actorUserId),
        );
        if (actor === null) {
          throw domainError('USER_NOT_FOUND', 401);
        }

        // Audit N-87 — a retry whose first attempt was written gets that result
        // back before anything that may have changed since (product, table).
        const createKey: string | undefined = req.body.idempotencyKey;
        if (createKey !== undefined) {
          const findReplay = (): Promise<OrderWithItems | null> =>
            withTenant(deps.db, tenantId, (trx) =>
              createOrdersRepository(deps.db).findIdempotentReplay(trx, tenantId, createKey),
            );
          let replay = await findReplay();
          if (replay !== null) {
            if (await sendMissedKitchenItems(tenantId, replay.order.id, actorUserId)) {
              replay = (await findReplay()) ?? replay;
            }
            res.status(200).json({
              data: {
                order: maskOrderRow(replay.order, req.user!.role),
                items: replay.items,
                replayed: true,
              },
            });
            return;
          }
        }

        const inputItems: ReadonlyArray<OrderItemCreateInput> = req.body.items ?? [];
        // ADR-041 F4b — katalog snapshot okuması tenant context altında (RLS).
        const { items: snapshots, priceOverrides } = await withTenant(
          deps.db,
          tenantId,
          (trx) =>
            resolveItemSnapshots(
              trx,
              tenantId,
              inputItems,
              actorUserId,
              actor.username,
            ),
        );

        // Session 53b — ADR-003 + ADR-009 Amendment 2026-05-05.
        // tables hard delete pattern'inde rapor invariant'ı için INSERT öncesi
        // table.code + area.name snapshot çek (Migration 030 kolonları).
        // tableId null ise (takeaway/delivery) snapshot da null kalır.
        //
        // ADR-009 Amendment 2026-06-30 Karar A: table_code_snapshot artık ham
        // `code` değil KANONİK etiket (`tableLabel` → "Masa {display_no}" veya
        // bölgesiz orphan'da ham code). Böylece fiş/KDS, masa board'u ile birebir
        // aynı masa numarasını gösterir (eski drift giderildi). Bunun için
        // area_id + display_no de çekilir.
        let tableCodeSnapshot: string | null = null;
        let areaNameSnapshot: string | null = null;
        if (req.body.tableId !== null && req.body.tableId !== undefined) {
          // ADR-041 F2 — tables + areas artık FORCE RLS'li. Bu snapshot okuması
          // withTenant transaction'ına sarılmazsa, uygulama (app_tenant,
          // NOBYPASSRLS) context'siz sorgu yapar → RLS 0 satır döndürür →
          // dine-in fişinde masa etiketi/bölge adı sessizce null kalırdı.
          // withTenant ilk statement'te app.current_tenant_id set eder.
          const tableRow = await withTenant(deps.db, tenantId, async (trx) =>
            trx
              .selectFrom('tables')
              .leftJoin('areas', (join) =>
                join
                  .onRef('areas.id', '=', 'tables.area_id')
                  .onRef('areas.tenant_id', '=', 'tables.tenant_id'),
              )
              .select([
                'tables.code as t_code',
                'tables.area_id as area_id',
                'tables.display_no as display_no',
                'areas.name as a_name',
              ])
              .where('tables.tenant_id', '=', tenantId)
              .where('tables.id', '=', req.body.tableId)
              .executeTakeFirst(),
          );
          if (tableRow !== undefined) {
            tableCodeSnapshot = tableLabel({
              code: tableRow.t_code,
              area_id: tableRow.area_id,
              display_no: tableRow.display_no,
            });
            areaNameSnapshot = tableRow.a_name;
          }
        }

        const repo = createOrdersRepository(deps.db);
        const orderId = randomUUID();
        // ADR-015 Amd5 K3 — store_date/business_date artık repo'da tx-içi
        // SQL'de hesaplanır (R7-TZ-13); route tarih GEÇİRMEZ.
        // ADR-013 Amd1 K7/K8 — createTx (idempotency guard) tek transaction'da.
        // ADR-041 F3a — orders RLS'li → withTenant context.
        const result = await withTenant(deps.db, tenantId, async (trx) => {
          const created = await repo.createTx(
            trx,
            tenantId,
            {
              id: orderId,
              tableId: req.body.tableId,
              orderType: req.body.orderType,
              note: req.body.note ?? null,
              customerId: req.body.customerId ?? null,
              waiterUserId: actorUserId,
              tableCodeSnapshot,
              areaNameSnapshot,
              idempotencyKey: req.body.idempotencyKey ?? null,
            },
            snapshots,
          );
          // ADR-013 Amendment 5 K6 — dine_in create bugüne kadar HİÇ audit
          // üretmiyordu; bu event YALNIZ en az bir override varken yazılır
          // (cerrahi kapsam — override yoksa davranış AYNEN korunur). Replay
          // ise (idempotency) yazılmaz — sipariş zaten önceki denemede var.
          if (!created.replayed && priceOverrides.length > 0) {
            await writeAudit(trx, {
              tenantId,
              eventType: 'order.created',
              actorUserId,
              entityType: 'order',
              entityId: orderId,
              rawPayload: {
                order_id: orderId,
                type: 'dine_in',
                total_cents: snapshots.reduce((sum, it) => sum + it.totalCents, 0),
                item_count: snapshots.length,
                price_overrides: priceOverrides,
              },
            });
          }
          return created;
        });

        // ADR-013 Amd1 K6 — replay ise yan-etki (KDS enqueue + emit) BASTIRILIR
        // (yoksa idempotency yarım kalır: 2. mutfak fişi yine basılır). Mevcut
        // siparişi 200 ile döndür (retry şeffaf; masa-doluluk 409 belirsizliği yok).
        // Amd9: yalnız ilk denemenin göndermediği (`new`) kalemler için fiş çıkar.
        if (result.replayed) {
          await sendMissedKitchenItems(tenantId, result.order.id, actorUserId);
          res.status(200).json({
            data: { order: maskOrderRow(result.order, req.user!.role), items: result.items, replayed: true },
          });
          return;
        }

        const order = result.order;

        // KDS hook (ADR-020 K2 + K12): kitchen_print=true kategori altındaki
        // item'ları status='sent' set + kitchen.orderSent emit. Takeaway POST
        // (l. 455-507) ile aynı pattern, dine_in dalı için eşleniği.
        // Denetim N-14: kalem talebi (tek atomik UPDATE) + mutfak fişi
        // (ADR-004 Phase 3 PR-4b) AYNI işlemde; açılıştan hemen sonra aynı
        // masaya gelen bir ekleme aynı kalemi ikinci fişe sokamaz. `order`
        // (OrderRow) `repo.create()` dönüşünden gelir; order_no +
        // table_code_snapshot + waiter_user_id mevcut.
        // ADR-041 F3a/F3b — orders + order_items RLS'li → withTenant context.
        const kitchenItemsDineIn = await withTenant(deps.db, tenantId, async (trx) => {
          const claimed = await repo.claimNewKitchenItemsTx(trx, tenantId, order.id);
          if (claimed.length === 0) return claimed;
          await enqueueKitchenJob(trx, {
            orderId: order.id,
            tenantId,
            orderNo: order.order_no,
            tableCodeSnapshot: order.table_code_snapshot,
            areaNameSnapshot: order.area_name_snapshot,
            waiterUserId: order.waiter_user_id,
            itemIds: claimed.map((k) => k.id),
          });
          return claimed;
        });

        if (kitchenItemsDineIn.length > 0) {
          emitKitchen(tenantId, 'kitchen.orderSent', {
            orderId: order.id,
            orderType: req.body.orderType,
            items: kitchenItemsDineIn.map((k) => ({
              id: k.id,
              productName: k.product_name,
              quantity: k.quantity,
            })),
          });
        }

        // Yeni dine-in sipariş broadcast (ADR-010 §11.6) — tenant odasına;
        // masa tahtası (web + mobil) canlı invalidate eder. takeaway path'i
        // (line ~499) zaten emit ediyordu; dine-in eksikti. dine_in'in takeaway
        // stage'i yok → null. KDS koşullu, bu emit koşulsuz (her dine-in sipariş).
        emitTenant(tenantId, 'orders.created', {
          orderId: order.id,
          type: 'dine_in',
          takeawayStage: null,
          total_cents: Number(order.total_cents),
        });

        // Items nested response için yeniden çek (canonical hali için).
        // ADR-041 F3a — orders RLS'li → withTenant context.
        const withItems = await withTenant(deps.db, tenantId, (trx) =>
          createOrdersRepository(trx).findByIdWithItems(tenantId, order.id),
        );
        res.status(201).json({
          data: { order: maskOrderRow(withItems!.order, req.user!.role), items: withItems!.items },
        });
        return;
      } catch (err) {
        if (err instanceof RepositoryError) {
          if (err.cause === 'unique' && err.messageKey === 'TABLE_ALREADY_OCCUPIED') {
            return next(domainError('TABLE_ALREADY_OCCUPIED', 409));
          }
          if (err.cause === 'foreign_key' && err.messageKey === 'TABLE_NOT_FOUND') {
            return next(domainError('TABLE_NOT_FOUND', 404));
          }
          if (err.cause === 'foreign_key' && err.messageKey === 'CUSTOMER_NOT_FOUND') {
            return next(domainError('CUSTOMER_NOT_FOUND', 404));
          }
          if (err.cause === 'check' && err.messageKey === 'ORDER_INVARIANT_VIOLATED') {
            return next(domainError('ORDER_INVARIANT_VIOLATED', 409));
          }
        }
        return next(err);
      }
    },
  );

  /**
   * POST /orders/:id/items — mevcut siparişe kalem ekleme (Kaydet sonraki kez).
   * Closed/cancelled order → 409 ORDER_INVARIANT_VIOLATED.
   */
  router.post(
    '/:id/items',
    authenticate(deps.accessSecret),
    authorize(['admin', 'cashier', 'waiter']),
    validateParams(idParamSchema),
    // ADR-013 Amd1 K8 — `Idempotency-Key` header desteği (payments.ts paritesi):
    // body'de `batchKey` yoksa header'dan al (iki yol da kabul).
    (req: Request, _res: Response, next: NextFunction) => {
      if (req.body && req.body.batchKey === undefined) {
        const headerKey = req.get('Idempotency-Key');
        if (headerKey !== undefined && headerKey.trim() !== '') {
          req.body.batchKey = headerKey.trim();
        }
      }
      next();
    },
    validateBody(OrderAddItemsRequestSchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const tenantId = req.user!.tenantId;
        const actorUserId = req.user!.userId;
        const orderId = req.params.id as string;

        // ADR-041 Amd7 F4e-2 — `users` force-RLS'li (mig 065) → sarılmazsa
        // 0 satır → 401 USER_NOT_FOUND (sipariş açma / ürün ekleme durur).
        const actor = await withTenant(deps.db, tenantId, (trx) =>
          createUsersRepository(trx).findById(tenantId, actorUserId),
        );
        if (actor === null) {
          throw domainError('USER_NOT_FOUND', 401);
        }

        // Audit N-87 — see POST /orders: the retry of a written batch is answered
        // before the products are resolved again.
        const batchKey: string | undefined = req.body.batchKey;
        if (batchKey !== undefined) {
          const findReplay = (): Promise<OrderWithItems | null> =>
            withTenant(deps.db, tenantId, (trx) =>
              createOrdersRepository(deps.db).findIdempotentReplay(
                trx,
                tenantId,
                batchKey,
                orderId,
              ),
            );
          let replay = await findReplay();
          if (replay !== null) {
            if (await sendMissedKitchenItems(tenantId, replay.order.id, actorUserId)) {
              replay = (await findReplay()) ?? replay;
            }
            res.status(200).json({
              data: {
                order: maskOrderRow(replay.order, req.user!.role),
                items: replay.items,
                replayed: true,
              },
            });
            return;
          }
        }

        // ADR-041 F4b — katalog snapshot okuması tenant context altında (RLS).
        const { items: snapshots, priceOverrides } = await withTenant(
          deps.db,
          tenantId,
          (trx) =>
            resolveItemSnapshots(
              trx,
              tenantId,
              req.body.items,
              actorUserId,
              actor.username,
            ),
        );

        const repo = createOrdersRepository(deps.db);
        // ADR-013 Amd1 K7/K8 — addItemsTx (batch-marker idempotency guard).
        // ADR-041 F3a — orders RLS'li → withTenant context.
        const result = await withTenant(deps.db, tenantId, async (trx) => {
          const added = await repo.addItemsTx(
            trx,
            tenantId,
            orderId,
            snapshots,
            req.body.batchKey ?? null,
            actorUserId,
          );
          // ADR-013 Amendment 5 K6 — add-items bugüne kadar HİÇ audit
          // üretmiyordu; `order_item.created` YALNIZ en az bir override
          // varken yazılır (cerrahi kapsam). `order_item.updated`
          // KULLANILMAZ — bu kalemler YENİ eklenir, düzenlenmez (RED,
          // sahte geçmiş üretmemek için). Replay ise yazılmaz.
          if (!added.replayed && priceOverrides.length > 0) {
            await writeAudit(trx, {
              tenantId,
              eventType: 'order_item.created',
              actorUserId,
              entityType: 'order',
              entityId: orderId,
              rawPayload: {
                order_id: orderId,
                item_count: snapshots.length,
                price_overrides: priceOverrides,
              },
            });
          }
          return added;
        });

        // ADR-013 Amd1 K6 — replay ise KDS enqueue + emit BASTIRILIR (kalem duplike
        // olmasa da 2. mutfak fişi + emit tekrarlanmasın → idempotency yarım
        // kalmasın). Güncel siparişi 200 ile döndür.
        // Amd9: yalnız ilk denemenin göndermediği (`new`) kalemler için fiş çıkar.
        if (result.replayed) {
          await sendMissedKitchenItems(tenantId, result.order.id, actorUserId);
          res.status(200).json({
            data: { order: maskOrderRow(result.order, req.user!.role), items: result.items, replayed: true },
          });
          return;
        }

        // KDS hook (ADR-020 K2 + K7 "Kaydet = mutfağa otomatik"): mevcut açık
        // siparişe eklenen kitchen_print item'ları da mutfağa düşmeli. POST
        // /orders dine_in hook'unun (l.~922) add-items eşleniği — FARKI: yalnız
        // YENİ kalemler (status='new'); önceki Kaydet'te eklenenler zaten 'sent'.
        // Denetim N-14: seçim + `sent` tek atomik UPDATE (claim) ve fiş AYNI
        // işlemde — aynı masaya eşzamanlı iki Kaydet aynı kalemi iki kez
        // basamaz; araya giren iptal `cancelled` kalemi `sent`'e çeviremez.
        // ADR-041 F3a/F3b — orders + order_items RLS'li → withTenant context.
        const newKitchenItems = await withTenant(deps.db, tenantId, async (trx) => {
          const claimed = await repo.claimNewKitchenItemsTx(trx, tenantId, orderId);
          if (claimed.length === 0) return claimed;
          await enqueueKitchenJob(trx, {
            orderId: result.order.id,
            tenantId,
            orderNo: result.order.order_no,
            tableCodeSnapshot: result.order.table_code_snapshot,
            areaNameSnapshot: result.order.area_name_snapshot,
            // Ürün sahibi kararı: ilave fişinde EKLEYEN garson görünür, masayı
            // açan DEĞİL (kasa fişi hâlâ `order.waiter_user_id` — açan garson).
            waiterUserId: actorUserId,
            // S103 bug: bu liste geçilmezse önceki kalemler de yeniden basılır.
            itemIds: claimed.map((k) => k.id),
          });
          return claimed;
        });

        if (newKitchenItems.length > 0) {
          emitKitchen(tenantId, 'kitchen.orderSent', {
            orderId: result.order.id,
            orderType: result.order.order_type,
            items: newKitchenItems.map((k) => ({
              id: k.id,
              productName: k.product_name,
              quantity: k.quantity,
            })),
          });
        }

        // ADR-032 Amd3 K5 (ürün sahibi revizyonu 2026-07-21) — PAKET siparişe
        // kalem eklendiğinde kasa fişi GÜNCEL HALİYLE yeniden basılır.
        //
        // ADR taslağı bunu reddediyordu ("iki farklı kâğıt dolaşır, hangisi
        // geçerli belirsizleşir"); ürün sahibi tersini seçti: kasadaki kâğıdın
        // siparişin son hâlini göstermesi, eski kopyanın çöpe atılmasından
        // daha önemli. Eski kâğıdın atılması operasyonel disipline bırakıldı.
        //
        // Yalnız paket/gel-al; masa siparişinde kasa fişi sipariş anında da
        // basılmıyor (adisyon fişi "Yazdır"/ödeme ile çıkar).
        //
        // 🐛 Canlı bug fix (2026-08-02) — `printPacking:false` (istemci, aynı
        // Kaydet'te bekleyen kalem yamaları da göndereceğini biliyorsa geçer)
        // bu ARA basımı atlar; asıl (doğru) fiş yamaların SONUNCUSUNDA basılır.
        // Yoksa "sil + ekle" aynı Kaydet'te N adım sürüyorsa N fiş basılıyordu,
        // ilki de henüz işlenmemiş silmeden ÖNCE alındığı için yanlıştı.
        if (result.order.order_type !== 'dine_in' && req.body.printPacking !== false) {
          try {
            // ADR-041 F3a — enqueuePackingJob orders okur → withTenant context.
            await withTenant(deps.db, tenantId, (trx) =>
              enqueuePackingJob(trx, {
                orderId,
                tenantId,
                actorUserId,
                // ADR-045 K5 — kalem eklemede OTOMATİK yeniden basım.
                trigger: 'auto',
              }),
            );
          } catch (err) {
            logger.error({ err, orderId }, '[packing-receipt] re-enqueue failed');
          }
        }

        // Kalem eklendi → sipariş total'i değişti; tenant'a yayınla ki masa
        // tahtası (₺ tutar) + açık adisyon diğer terminallerde canlı güncellensin
        // (ADR-010 §11.6). dine-in → takeaway_stage null; henüz ödenmedi → false.
        emitTenant(tenantId, 'orders.statusChanged', {
          orderId,
          takeawayStage: result.order.takeaway_stage,
          paid: false,
        });

        res.status(200).json({
          data: { order: maskOrderRow(result.order, req.user!.role), items: result.items },
        });
        return;
      } catch (err) {
        if (err instanceof RepositoryError) {
          if (err.cause === 'not_found') {
            return next(domainError('ORDER_NOT_FOUND', 404));
          }
          if (err.cause === 'check') {
            return next(domainError('ORDER_INVARIANT_VIOLATED', 409));
          }
        }
        return next(err);
      }
    },
  );

  /**
   * PATCH /orders/:orderId/items/:itemId — persisted kalem partial update
   * (ADR-013 §6 + §9.2 + v3 `canVoidOrderItem` paritesi).
   *
   * RBAC kuralları:
   *   - `note` partial: tüm staff (admin/cashier/waiter)
   *   - `status='cancelled'` (void):
   *       item.status='new' → tüm staff
   *       item.status !== 'new' → admin/cashier only (mutfağa gönderilmiş kalem)
   *   - `is_comped` toggle: admin/cashier only (ADR-013 §9.2; kitchen + waiter 403)
   *
   * 404: ORDER_NOT_FOUND / ORDER_ITEM_NOT_FOUND
   * 409: ORDER_INVARIANT_VIOLATED (closed/cancelled order)
   * 403: AUTH_FORBIDDEN (yetkisiz comp/void)
   */
  /**
   * PATCH /orders/:id — sipariş düzeyi güncelleme.
   *
   * ADR-014 §9.6 + §10.4 status transitions:
   *   - 'cancelled' → cancelOrder (sipariş iptali + masa boşalt)
   *   - 'paid' → payOrder (Mod B "Masayı Kapat" — zaten ödenmiş close)
   *
   * RBAC: admin/cashier (waiter+kitchen 403).
   *
   * Hatalar:
   *   - 404 ORDER_NOT_FOUND
   *   - 409 ORDER_CANCEL_NOT_ALLOWED (terminal status, cancel)
   *   - 409 ORDER_INVARIANT_VIOLATED (terminal status, paid)
   *   - 409 TAKEAWAY_PAYMENT_AT_DELIVERY_ONLY (paid on a takeaway — ADR-017 Amd4)
   *   - 400 PAYMENT_INSUFFICIENT_FOR_CLOSE (paid amount < order total)
   */
  router.patch(
    '/:id',
    authenticate(deps.accessSecret, { allowWhenLocked: closesPaidBill }), // ADR-053 K3.3 closes a fully paid bill (N-77)
    authorize(['admin', 'cashier']),
    validateParams(idParamSchema),
    validateBody(OrderUpdateSchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const tenantId = req.user!.tenantId;
        const actorUserId = req.user!.userId;
        const orderId = req.params.id as string;
        const repo = createOrdersRepository(deps.db);
        const targetStatus = req.body.status as 'cancelled' | 'paid';
        let result: Awaited<ReturnType<typeof repo.payOrder>>;
        if (targetStatus === 'paid') {
          // ADR-024 K3 — Mod B "Masayı Kapat": payOrderTx + order.paid audit
          // aynı transaction'da (ADR-002 §10.4). #193 close-validation davranışı
          // payOrderTx'te bit-identical. Mod B çoklu-ödeme olabilir → tek
          // payment_type yok; 'mixed' literal yazılır (K3 tablo notu). amount_cents
          // = kapatılan order.total_cents (parasal kanıt).
          // ADR-041 F3a — orders RLS'li → withTenant context.
          result = await withTenant(deps.db, tenantId, async (trx) => {
            const r = await repo.payOrderTx(trx, tenantId, orderId);
            await writeAudit(trx, {
              tenantId,
              eventType: 'order.paid',
              actorUserId,
              entityType: 'order',
              entityId: orderId,
              rawPayload: {
                order_id: orderId,
                payment_type: 'mixed',
                amount_cents: r.order.total_cents,
              },
            });
            return r;
          });
        } else {
          // ADR-004 Amd6 A5 — ADİSYON İPTAL fişi, iptal ANINDA canlı olan
          // kalemleri listeler; önceden tek tek iptal edilenler kendi İPTAL
          // fişini gördü (tekrar listelenmez). Denetim N-14: liste, kalemleri
          // kilit altında iptal eden UPDATE'in RETURNING'inden gelir
          // (`cancelledItemIds`); kilitsiz ön-SELECT araya giren kalemi
          // kaçırıyordu.
          let liveItemIds: string[] = [];

          // ADR-024 Amendment 1 K1 — explicit dine-in iptali de order.cancelled
          // audit'ini YAZAR (auto-iptal A yolu ADR-014 Amd1'den beri yazıyordu;
          // bu yol yazmıyordu → "canlı siparişi kim/ne zaman iptal etti"
          // denetim boşluğu). paid-dalının payOrderTx+order.paid deseninin
          // ikizi: cancelOrderTx + writeAudit AYNI transaction'da (atomik).
          // K2 kanonik payload {order_id, auto}: explicit cancel auto:false
          // (auto-iptalin auto:true'sundan ayırt edilir).
          // ADR-041 F3a — orders RLS'li → withTenant context.
          result = await withTenant(deps.db, tenantId, async (trx) => {
            const r = await repo.cancelOrderTx(trx, tenantId, orderId);
            await writeAudit(trx, {
              tenantId,
              eventType: 'order.cancelled',
              actorUserId,
              entityType: 'order',
              entityId: orderId,
              rawPayload: {
                order_id: orderId,
                auto: false,
              },
            });
            liveItemIds = r.cancelledItemIds;
            return r;
          });

          // A5 guard: 0 canlı kalem → fiş YOK (boş adisyon / hepsi zaten
          // kalem-kalem iptal edilmiş). Best-effort (A7). Print/emit tx DIŞINDA
          // (ADR-024 Amd1 K3 — baskı iptali audit+cancel'ı rollback'lemez).
          if (liveItemIds.length > 0) {
            try {
              // ADR-041 F3a — enqueueCancelJob orders okur → withTenant context.
              await withTenant(deps.db, tenantId, (trx) =>
                enqueueCancelJob(trx, {
                  tenantId,
                  orderId,
                  variant: 'order-cancel',
                  itemIds: liveItemIds,
                }),
              );
            } catch (err) {
              // best-effort — Amd6 A7; iptal başarısı fişe bağlanmaz.
              logger.error({ err, orderId }, '[cancel-receipt] enqueue failed');
            }
          }
        }

        // Sipariş düzeyi durum değişimi → tenant'a yayınla (ADR-010 §11.6) ki
        // masa tahtası canlı güncellensin: paid (Mod B "Masayı Kapat" — /payments
        // yolundan GEÇMEZ) → masa kapanır; cancelled → masa boşalır.
        if (targetStatus === 'paid') {
          emitTenant(tenantId, 'orders.statusChanged', {
            orderId,
            takeawayStage: result.order.takeaway_stage,
            paid: true,
          });
        } else {
          emitTenant(tenantId, 'orders.cancelled', { orderId });
        }

        res.status(200).json({
          data: { order: maskOrderRow(result.order, req.user!.role), items: result.items },
        });
        return;
      } catch (err) {
        if (err instanceof RepositoryError) {
          if (err.cause === 'not_found') {
            return next(domainError('ORDER_NOT_FOUND', 404));
          }
          if (err.cause === 'check' && err.messageKey === 'ORDER_CANCEL_NOT_ALLOWED') {
            return next(domainError('ORDER_CANCEL_NOT_ALLOWED', 409));
          }
          // Audit N-15 — out-for-delivery takeaway (stage gate in cancelOrderTx).
          if (
            err.cause === 'check' &&
            err.messageKey === 'TAKEAWAY_CANCEL_NOT_PREPARING'
          ) {
            return next(domainError('TAKEAWAY_CANCEL_NOT_PREPARING', 409));
          }
          // ADR-027 Amd2 — para kapısı bu (deprecated) iptal dalından da
          // geçebilir. Eşlenmezse generic hataya düşüyordu ve `details`
          // içinde iç sayaç ("activePayments=3") istemciye SIZIYORDU
          // (güvenlik incelemesi bulgusu). Kanonik uçla aynı kod döner.
          if (err.cause === 'check' && err.messageKey === 'ORDER_HAS_PAYMENTS') {
            return next(domainError('ORDER_HAS_PAYMENTS', 409));
          }
          if (err.cause === 'check' && err.messageKey === 'ORDER_INVARIANT_VIOLATED') {
            return next(domainError('ORDER_INVARIANT_VIOLATED', 409));
          }
          // ADR-017 Amd4 K3 — takeaway is closed only at delivery; own mapping
          // (the generic `check` path would say ORDER_INVARIANT_VIOLATED).
          if (err.cause === 'check' && err.messageKey === 'TAKEAWAY_PAYMENT_AT_DELIVERY_ONLY') {
            return next(domainError('TAKEAWAY_PAYMENT_AT_DELIVERY_ONLY', 409));
          }
          if (err.cause === 'check' && err.messageKey === 'PAYMENT_INSUFFICIENT_FOR_CLOSE') {
            return next(domainError('PAYMENT_INSUFFICIENT_FOR_CLOSE', 400));
          }
        }
        return next(err);
      }
    },
  );

  /**
   * PATCH /orders/:id/customer — Session 53 (v3 paritesi).
   *
   * Persisted siparişe müşteri ata / kaldır. `order_type` DEĞİŞMEZ;
   * yalnız `customer_id` UPDATE edilir (Migration 028 CHECK takeaway →
   * customer_id NOT NULL invariantını korur).
   *
   * RBAC: admin / cashier / waiter (sipariş alma sırasında waiter da müşteri
   * atayabilir; ADR-016 §11 customers.read 4 rolde mevcut).
   *
   * Hatalar:
   *   - 404 ORDER_NOT_FOUND
   *   - 409 ORDER_INVARIANT_VIOLATED (terminal status)
   *   - 400 TAKEAWAY_CUSTOMER_REQUIRED (takeaway + customerId=null)
   *   - 404 CUSTOMER_NOT_FOUND
   *   - 409 CUSTOMER_BLACKLISTED
   */
  router.patch(
    '/:id/customer',
    authenticate(deps.accessSecret),
    authorize(['admin', 'cashier', 'waiter']),
    validateParams(idParamSchema),
    validateBody(OrderAssignCustomerSchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const tenantId = req.user!.tenantId;
        const actorUserId = req.user!.userId;
        const orderId = req.params.id as string;
        const customerId = (req.body as { customerId: string | null }).customerId;
        const repo = createOrdersRepository(deps.db);

        // Erken takeaway null reddi (DB CHECK defansından önce).
        // Repo defansive olarak da fırlatır; UI'a hızlı 400 dönmek için handler.
        // ADR-041 F3a — orders RLS'li → withTenant context.
        const before = await withTenant(deps.db, tenantId, (trx) =>
          repo.findOrderById(trx, tenantId, orderId),
        );
        if (before === null) {
          return next(domainError('ORDER_NOT_FOUND', 404));
        }
        if (before.order.order_type === 'takeaway' && customerId === null) {
          return next(domainError('TAKEAWAY_CUSTOMER_REQUIRED', 400));
        }

        let customerIdBefore: string | null = null;
        // ADR-041 F3a — orders RLS'li → withTenant context.
        await withTenant(deps.db, tenantId, async (trx) => {
          const r = await repo.assignCustomer(
            trx,
            tenantId,
            orderId,
            customerId,
          );
          customerIdBefore = r.customerIdBefore;
          // No-op: aynı müşteri zaten atanmış — audit yazma.
          if (customerIdBefore === customerId) return;
          await writeAudit(trx, {
            tenantId,
            eventType: 'order.customer_assigned',
            actorUserId,
            entityType: 'order',
            entityId: orderId,
            rawPayload: {
              order_id: orderId,
              customer_id_before: customerIdBefore,
              customer_id_after: customerId,
            },
          });
        });

        emitTenant(tenantId, 'orders.customerAssigned', {
          orderId,
          customerId,
        });

        // ADR-041 F3a — orders RLS'li → withTenant context.
        const after = await withTenant(deps.db, tenantId, (trx) =>
          repo.findOrderById(trx, tenantId, orderId),
        );
        if (after === null) {
          return next(domainError('ORDER_NOT_FOUND', 404));
        }
        res.status(200).json({ data: toOrderResponseDto(after) });
        return;
      } catch (err) {
        if (err instanceof RepositoryError) {
          if (err.cause === 'not_found') {
            if (err.messageKey === 'ORDER_NOT_FOUND') {
              return next(domainError('ORDER_NOT_FOUND', 404));
            }
            if (err.messageKey === 'CUSTOMER_NOT_FOUND') {
              return next(domainError('CUSTOMER_NOT_FOUND', 404));
            }
          }
          if (err.cause === 'check') {
            if (err.messageKey === 'ORDER_INVARIANT_VIOLATED') {
              return next(domainError('ORDER_INVARIANT_VIOLATED', 409));
            }
            if (err.messageKey === 'TAKEAWAY_CUSTOMER_REQUIRED') {
              return next(domainError('TAKEAWAY_CUSTOMER_REQUIRED', 400));
            }
            if (err.messageKey === 'CUSTOMER_BLACKLISTED') {
              return next(domainError('CUSTOMER_BLACKLISTED', 409));
            }
          }
        }
        return next(err);
      }
    },
  );

  /**
   * PATCH /orders/:id/note — sipariş-seviyesi not (2026-08-03 canlı talep).
   *
   * `PATCH /orders/:id/customer` presedentinin ikizi (attribute-patch).
   * Terminal statüde de İZİN VERİLİR (K1 — `assignCustomer`'ın
   * ORDER_INVARIANT_VIOLATED kapısı BİLİNÇLİ olarak taşınmadı; kasiyer ödeme
   * sonrası unutulan notu ekleyebilmeli).
   *
   * Audit YAZILMAZ (bilinçli, `order_items.note` emsaliyle aynı — o da qty/
   * fiyat/varyant değişse audit tetikler ama SALT not değişimi tetiklemez):
   * not serbest metindir, kullanıcı müşteri adı/telefon/adres yazabilir;
   * `audit_logs_payload_no_pii` CHECK'i yalnız KEY adlarını (`customer_name`
   * vb.) engeller, değer içine sızan serbest-metin PII'yi YAKALAMAZ. Ham
   * metni audit'e yazmak projenin "payload PII-safe" disiplinini bozar.
   *
   * RBAC: admin / cashier / waiter (kalem notuyla aynı geniş yetki — tüm
   * personel not girebilir).
   */
  router.patch(
    '/:id/note',
    authenticate(deps.accessSecret),
    authorize(['admin', 'cashier', 'waiter']),
    validateParams(idParamSchema),
    validateBody(OrderNoteUpdateSchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const tenantId = req.user!.tenantId;
        const orderId = req.params.id as string;
        const note = (req.body as { note: string | null }).note;
        const repo = createOrdersRepository(deps.db);

        // ADR-041 F3a — orders RLS'li → withTenant context.
        await withTenant(deps.db, tenantId, (trx) =>
          repo.updateNote(trx, tenantId, orderId, note),
        );

        // `toOrderResponseDto` KULLANILMAZ — düz camelCase DTO döner
        // (`{id, type, items, ...}`), web'in beklediği `{order, items}` şekli
        // DEĞİL (bkz. add-items/update-item response'ları, satır ~1506).
        // `useUpdateOrderNote` bu iki alanı ayrı okur (`data.order`);
        // uyuşmazlık `qc.setQueryData`'yı `{order: undefined, ...}` ile
        // BOZARDI (feedback_mutation_response_shape_mismatch emsali).
        // ADR-041 F3a — orders RLS'li → withTenant context.
        const after = await withTenant(deps.db, tenantId, (trx) =>
          createOrdersRepository(trx).findByIdWithItems(tenantId, orderId),
        );
        if (after === null) {
          return next(domainError('ORDER_NOT_FOUND', 404));
        }
        res.status(200).json({
          data: { order: maskOrderRow(after.order, req.user!.role), items: after.items },
        });
        return;
      } catch (err) {
        if (err instanceof RepositoryError && err.cause === 'not_found') {
          return next(domainError('ORDER_NOT_FOUND', 404));
        }
        return next(err);
      }
    },
  );

  /**
   * PATCH /orders/:orderId/table — ADR-028 "Masayı Değiştir".
   *
   * Aktif dine_in siparişi aynı tenant içinde BAŞKA bir BOŞ masaya taşır.
   * `PATCH /orders/:orderId/customer` presedentinin ikizi (attribute-patch).
   * Tek transaction: repo `moveToTable` mutasyonu + audit `order.table_changed`
   * (ADR-002 §10.4). Commit sonrası İKİ `tables.changed {action:'updated'}` emit
   * (kaynak + hedef masa). 200 + güncellenmiş sipariş projeksiyonu.
   *
   * RBAC: admin / cashier / waiter (`orders.move`; kitchen HARİÇ — ADR-008 §7e).
   * Cross-tenant ASLA (her sorgu tenant-scoped → cross-tenant 404).
   *
   * Hatalar:
   *   - 404 ORDER_NOT_FOUND (sipariş yok / cross-tenant)
   *   - 409 ORDER_NOT_DINE_IN (takeaway/delivery)
   *   - 409 ORDER_ALREADY_CLOSED (terminal status)
   *   - 404 TABLE_NOT_FOUND (hedef yok / cross-tenant / silinmiş)
   *   - 409 TABLE_MOVE_SAME_TABLE (hedef = mevcut masa)
   *   - 409 TABLE_ALREADY_OCCUPIED (hedef dolu; app-level + unique index)
   */
  router.patch(
    '/:orderId/table',
    authenticate(deps.accessSecret),
    // ADR-028 Karar E: bu aksiyon YALNIZ rol-gate'lidir (admin/cashier/waiter);
    // garson için orders.update/orders.read'teki own-order (ABAC) sahiplik
    // kontrolü BİLİNÇLİ olarak YOKTUR — bu rollerden herhangi biri aktif bir
    // siparişi taşıyabilir (operasyonel: müşteriyi kim taşıyorsa o yapar).
    authorize(['admin', 'cashier', 'waiter']),
    validateParams(orderIdParamSchema),
    validateBody(OrderMoveTableRequestSchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const tenantId = req.user!.tenantId;
        const actorUserId = req.user!.userId;
        const orderId = req.params.orderId as string;
        const targetTableId = (req.body as OrderMoveTableRequest).tableId;
        const repo = createOrdersRepository(deps.db);

        let fromTableId: string | null = null;
        // ADR-041 F2 — moveToTable RLS'li tables⋈areas okur → withTenant context
        // şart (aksi halde app_tenant altında 0 satır → TABLE_NOT_FOUND).
        await withTenant(deps.db, tenantId, async (trx) => {
          const r = await repo.moveToTable(trx, tenantId, orderId, targetTableId);
          fromTableId = r.fromTableId;
          await writeAudit(trx, {
            tenantId,
            eventType: 'order.table_changed',
            actorUserId,
            entityType: 'order',
            entityId: orderId,
            rawPayload: {
              from_table_id: r.fromTableId,
              to_table_id: r.toTableId,
              from_table_code: r.fromTableCode,
              to_table_code: r.toTableCode,
            },
          });
        });

        // İki emit: kaynak + hedef masa artık farklı doluluk gösterir. Mevcut
        // `tables.changed {action:'updated'}` reuse — realtime schema değişmez
        // (ADR-028 Karar D). deps.io undefined ise no-op (emitTablesChanged).
        if (fromTableId !== null) {
          emitTablesChanged(tenantId, {
            action: 'updated',
            tableId: fromTableId,
          });
        }
        emitTablesChanged(tenantId, {
          action: 'updated',
          tableId: targetTableId,
        });

        // ADR-041 F3a — orders RLS'li → withTenant context.
        const after = await withTenant(deps.db, tenantId, (trx) =>
          repo.findOrderById(trx, tenantId, orderId),
        );
        if (after === null) {
          return next(domainError('ORDER_NOT_FOUND', 404));
        }
        res.status(200).json({ data: toOrderResponseDto(after) });
        return;
      } catch (err) {
        if (err instanceof RepositoryError) {
          if (err.cause === 'not_found') {
            if (err.messageKey === 'ORDER_NOT_FOUND') {
              return next(domainError('ORDER_NOT_FOUND', 404));
            }
            if (err.messageKey === 'TABLE_NOT_FOUND') {
              return next(domainError('TABLE_NOT_FOUND', 404));
            }
          }
          // Hedef masa SELECT↔UPDATE arasında hard-delete → FK ihlali; create
          // path'iyle (orders.ts:1053) aynı 404 mapping (moveToTable FIX-2).
          if (err.cause === 'foreign_key' && err.messageKey === 'TABLE_NOT_FOUND') {
            return next(domainError('TABLE_NOT_FOUND', 404));
          }
          if (err.cause === 'check') {
            if (err.messageKey === 'ORDER_NOT_DINE_IN') {
              return next(domainError('ORDER_NOT_DINE_IN', 409));
            }
            if (err.messageKey === 'ORDER_ALREADY_CLOSED') {
              return next(domainError('ORDER_ALREADY_CLOSED', 409));
            }
            if (err.messageKey === 'TABLE_MOVE_SAME_TABLE') {
              return next(domainError('TABLE_MOVE_SAME_TABLE', 409));
            }
          }
          if (err.cause === 'unique') {
            if (err.messageKey === 'TABLE_ALREADY_OCCUPIED') {
              return next(domainError('TABLE_ALREADY_OCCUPIED', 409));
            }
          }
        }
        return next(err);
      }
    },
  );

  /**
   * POST /orders/:sourceOrderId/merge — ADR-029 "Adisyon Birleştir".
   *
   * Kaynak dolu masanın aktif adisyonunu, body'deki `targetTableId` ile seçilen
   * BAŞKA bir DOLU masanın aktif adisyonuna aktarır: kaynak `order_items` hedef
   * siparişe re-parent edilir, hedef `total_cents` yeniden hesaplanır, kaynak
   * sipariş terminal (`merged` + `merged_into_order_id`) olur → kaynak masa
   * boşalır. `PATCH /orders/:orderId/table` (ADR-028) presedentinin ikizi.
   * Tek transaction: repo `mergeInto` mutasyonu + audit `order.merged`
   * (ADR-002 §10.4). Commit sonrası İKİ `tables.changed {action:'updated'}` emit
   * (kaynak + hedef masa). 200 + güncellenmiş HEDEF sipariş projeksiyonu.
   *
   * RBAC: admin / cashier / waiter (`orders.merge`; kitchen HARİÇ — ADR-008 §7e).
   * Cross-tenant ASLA (her sorgu tenant-scoped → cross-tenant 404).
   *
   * Hatalar:
   *   - 404 ORDER_NOT_FOUND (kaynak yok / cross-tenant)
   *   - 409 MERGE_TARGET_NOT_OCCUPIED (hedef masa boş → Masayı Değiştir kullan)
   *   - 409 MERGE_SAME_ORDER (hedef masa = kaynağın kendi masası)
   *   - 409 ORDER_NOT_DINE_IN (kaynak veya hedef takeaway/delivery)
   *   - 409 ORDER_ALREADY_CLOSED (kaynak veya hedef terminal)
   *   - 409 ORDER_HAS_PAYMENTS (kaynak veya hedefte ödeme kaydı var — K3)
   */
  router.post(
    '/:sourceOrderId/merge',
    authenticate(deps.accessSecret),
    // ADR-029 Karar F: bu aksiyon YALNIZ rol-gate'lidir (admin/cashier/waiter);
    // garson için own-order (ABAC) sahiplik kontrolü BİLİNÇLİ olarak YOKTUR
    // (orders.move aynası, ADR-008 §7e). kitchen HARİÇ.
    authorize(['admin', 'cashier', 'waiter']),
    validateParams(sourceOrderIdParamSchema),
    validateBody(OrderMergeRequestSchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const tenantId = req.user!.tenantId;
        const actorUserId = req.user!.userId;
        const sourceOrderId = req.params.sourceOrderId as string;
        const targetTableId = (req.body as OrderMergeRequest).targetTableId;
        const repo = createOrdersRepository(deps.db);

        let sourceTableId: string | null = null;
        let mergedTargetTableId: string | null = null;
        let targetOrderId = '';
        // ADR-041 F3a — orders RLS'li → withTenant context.
        await withTenant(deps.db, tenantId, async (trx) => {
          const r = await repo.mergeInto(
            trx,
            tenantId,
            sourceOrderId,
            targetTableId,
          );
          sourceTableId = r.sourceTableId;
          mergedTargetTableId = r.targetTableId;
          targetOrderId = r.targetOrderId;
          await writeAudit(trx, {
            tenantId,
            eventType: 'order.merged',
            actorUserId,
            entityType: 'order',
            entityId: r.targetOrderId,
            rawPayload: {
              source_order_id: r.sourceOrderId,
              target_order_id: r.targetOrderId,
              source_table_id: r.sourceTableId,
              target_table_id: r.targetTableId,
              source_table_code: r.sourceTableCode,
              moved_item_count: r.movedItemCount,
              old_total_cents: r.oldTargetTotalCents,
              new_total_cents: r.newTargetTotalCents,
            },
          });
        });

        // İki emit: kaynak masa (boşaldı) + hedef masa (doluluk/tutar değişti).
        // Mevcut `tables.changed {action:'updated'}` reuse — realtime schema
        // değişmez (ADR-029 Karar E adım 7). deps.io undefined ise no-op.
        if (sourceTableId !== null) {
          emitTablesChanged(tenantId, {
            action: 'updated',
            tableId: sourceTableId,
          });
        }
        if (mergedTargetTableId !== null) {
          emitTablesChanged(tenantId, {
            action: 'updated',
            tableId: mergedTargetTableId,
          });
        }

        // 200 + güncellenmiş HEDEF sipariş projeksiyonu (hayatta kalan sipariş).
        // ADR-041 F3a — orders RLS'li → withTenant context.
        const after = await withTenant(deps.db, tenantId, (trx) =>
          repo.findOrderById(trx, tenantId, targetOrderId),
        );
        if (after === null) {
          return next(domainError('ORDER_NOT_FOUND', 404));
        }
        res.status(200).json({ data: toOrderResponseDto(after) });
        return;
      } catch (err) {
        // Hata çeviri bloğu — moveToTable route'unun ikizi: repo
        // RepositoryError'ını explicit domainError(CODE, status)'a çevir; aksi
        // halde generic `check` yolu tüm kodları ORDER_INVARIANT_VIOLATED'a
        // çökertir (Risk R2, ADR-029 Karar G).
        if (err instanceof RepositoryError) {
          if (err.cause === 'not_found') {
            if (err.messageKey === 'ORDER_NOT_FOUND') {
              return next(domainError('ORDER_NOT_FOUND', 404));
            }
          }
          if (err.cause === 'check') {
            if (err.messageKey === 'MERGE_SAME_ORDER') {
              return next(domainError('MERGE_SAME_ORDER', 409));
            }
            if (err.messageKey === 'MERGE_TARGET_NOT_OCCUPIED') {
              return next(domainError('MERGE_TARGET_NOT_OCCUPIED', 409));
            }
            if (err.messageKey === 'ORDER_NOT_DINE_IN') {
              return next(domainError('ORDER_NOT_DINE_IN', 409));
            }
            if (err.messageKey === 'ORDER_ALREADY_CLOSED') {
              return next(domainError('ORDER_ALREADY_CLOSED', 409));
            }
            if (err.messageKey === 'ORDER_HAS_PAYMENTS') {
              return next(domainError('ORDER_HAS_PAYMENTS', 409));
            }
            if (err.messageKey === 'ORDER_HAS_DISCOUNT') {
              return next(domainError('ORDER_HAS_DISCOUNT', 409));
            }
          }
        }
        return next(err);
      }
    },
  );

  /**
   * PUT /orders/:id/discount — ADR-064 K5, K6, K7. Discount on the whole bill, percent
   * or kuruş; `discount: null` removes it. Admin and cashier, no limit; no reason asked,
   * the giver is recorded. Closed while the subscription is locked.
   *
   * 200 with the order. The same rule again → 200, nothing written: no retry key needed.
   * A package gets its receipt printed again with the new total.
   *
   * 404 ORDER_NOT_FOUND · 409 ORDER_ALREADY_CLOSED / ORDER_TOTAL_CHANGED (the bill is not
   * what the screen showed) / DISCOUNT_EXCEEDS_TOTAL / ORDER_HAS_PAYMENTS (less discount
   * after a payment) / ORDER_TOTAL_BELOW_PAID.
   */
  router.put(
    '/:id/discount',
    authenticate(deps.accessSecret),
    authorize(['admin', 'cashier']),
    validateParams(idParamSchema),
    validateBody(OrderDiscountRequestSchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const tenantId = req.user!.tenantId;
        const actorUserId = req.user!.userId;
        const orderId = req.params.id as string;
        const body = req.body as OrderDiscountRequest;
        const repo = createOrdersRepository(deps.db);

        const result = await withTenant(deps.db, tenantId, async (trx) => {
          const actor = await createUsersRepository(trx).findById(tenantId, actorUserId);
          if (actor === null) return null;
          const r = await repo.setDiscountTx(trx, tenantId, orderId, {
            rule: body.discount,
            expectedTotalCents: body.expectedTotalCents,
            actorUserId,
            actorName: actor.username,
          });
          if (r.changed) {
            await writeAudit(trx, {
              tenantId,
              eventType:
                body.discount === null ? 'order.discount_removed' : 'order.discount_applied',
              actorUserId,
              entityType: 'order',
              entityId: orderId,
              rawPayload: discountAuditPayload(r.before, r.order),
            });
          }
          return r;
        });
        if (result === null) return next(domainError('USER_NOT_FOUND', 401));

        if (result.changed) {
          // The receipt on the package shows the old total. Best effort, as after a
          // change of quantity: the discount stands even if nothing can be printed.
          if (result.order.order_type !== 'dine_in' && body.printPacking !== false) {
            try {
              await withTenant(deps.db, tenantId, (trx) =>
                enqueuePackingJob(trx, { orderId, tenantId, actorUserId, trigger: 'auto' }),
              );
            } catch (err) {
              logger.error({ err, orderId }, '[packing-receipt] discount re-enqueue failed');
            }
          }
          emitTenant(tenantId, 'orders.statusChanged', {
            orderId,
            takeawayStage: result.order.takeaway_stage,
            paid: false,
          });
        }

        const detail = await withTenant(deps.db, tenantId, (trx) =>
          repo.findOrderById(trx, tenantId, orderId),
        );
        if (detail === null) return next(domainError('ORDER_NOT_FOUND', 404));
        res.status(200).json({ data: toOrderResponseDto(detail) });
        return;
      } catch (err) {
        if (err instanceof RepositoryError) {
          if (err.cause === 'not_found') return next(domainError('ORDER_NOT_FOUND', 404));
          if (err.cause === 'check' && DISCOUNT_CONFLICTS.has(err.messageKey ?? '')) {
            return next(domainError(err.messageKey!, 409));
          }
        }
        return next(err);
      }
    },
  );

  /**
   * POST /orders/:orderId/items/:itemId/move — ADR-035 "Ürün-Bazlı Adisyon
   * Taşıma" (yanlış masaya girilen TEK ürünü doğru masaya aktar).
   *
   * `POST /orders/:sourceOrderId/merge` (ADR-029) kardeşi, kalem düzeyinde:
   * satırın TAMAMI (S2) `order_id` UPDATE'i ile hedef adisyona re-parent edilir
   * → fiyat/garson/saat/özellik snapshot'ları ve KDS durumu AYNEN korunur.
   * Hedef masada açık adisyon yoksa aynı tx'te otomatik açılır (S3). Kaynak
   * adisyonda canlı kalem kalmazsa `merged` + `merged_into_order_id` olur (S8,
   * iptal DEĞİL → iptal raporu kirlenmez). Tek transaction: repo
   * `moveOrderItemTx` + audit `order_item.moved` (ADR-002 §10.4). Commit sonrası
   * İKİ `tables.changed {action:'updated'}` emit (kaynak + hedef masa).
   *
   * ⚠️ **FİŞ BASILMAZ (S4).** Ne iptal, ne yeni sipariş, ne bilgi fişi — ürün
   * sahibi kararı ("sistemde işlenmesi yeterli"). Bu yüzden burada hiçbir
   * `enqueue*Job` çağrısı YOKTUR ve eklenmemelidir. Kabul edilen sonuç: mutfakta
   * duran kâğıtta ESKİ masa yazılı kalır; ayrıca taşınan kalem sonradan iptal
   * edilirse iptal fişi (enqueue-cancel-job `WHERE order_id`) HEDEF masanın
   * adisyonundan çıkar — davranış bilinçli, sürpriz değil.
   *
   * Yanıt: 200 + güncellenmiş **KAYNAK** sipariş projeksiyonu
   * `{ data: { order, items } }` — kullanıcı kaynak ekranındadır ve kardeş
   * `PATCH /orders/:orderId/items/:itemId` ile AYNI şekildir (istemci hook'u
   * yanıtı başka bir şekle cast etmemeli).
   *
   * RBAC: admin / cashier / waiter (S9; kitchen HARİÇ — ADR-008 §7e). Garson
   * için sahiplik (ABAC) kontrolü BİLİNÇLİ olarak yoktur: "koruma rolde değil
   * ödeme kuralında" (S5 + audit).
   *
   * Hatalar:
   *   - 404 ORDER_NOT_FOUND (kaynak yok / cross-tenant)
   *   - 404 ORDER_ITEM_NOT_FOUND (kalem bu adisyonda değil — S12: başka terminal
   *     taşımış olabilir; ikinci istek zararsız düşer)
   *   - 404 TABLE_NOT_FOUND (hedef masa yok / cross-tenant)
   *   - 409 ITEM_MOVE_SAME_ORDER (hedef masa = kalemin kendi masası)
   *   - 409 ORDER_NOT_DINE_IN (kaynak veya hedef paket/gel-al — S1)
   *   - 409 ORDER_ALREADY_CLOSED (kaynak veya hedef terminal)
   *   - 409 ORDER_ITEM_NOT_MOVABLE (iptal edilmiş kalem — S6; ikram TAŞINIR S7)
   *   - 409 ORDER_ITEM_ALREADY_PAID (kalemin kendisi ödenmiş — S5)
   *   - 409 ORDER_TOTAL_BELOW_PAID (kaynak toplamı tahsilatın altına düşerdi)
   *   - 409 ORDER_MOVE_CROSS_DAY (farklı `store_date` — S10)
   *   - 409 MERGE_TARGET_NOT_OCCUPIED (hedef adisyon kilit anında başka masaya
   *     taşınmış — nadir yarış; tekrar denenir)
   *   - 409 TABLE_ALREADY_OCCUPIED (aynı boş masaya eşzamanlı iki taşıma)
   */
  router.post(
    '/:orderId/items/:itemId/move',
    authenticate(deps.accessSecret),
    authorize(['admin', 'cashier', 'waiter']),
    validateParams(orderItemParamSchema),
    validateBody(OrderItemMoveRequestSchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const tenantId = req.user!.tenantId;
        const actorUserId = req.user!.userId;
        const sourceOrderId = req.params.orderId as string;
        const itemId = req.params.itemId as string;
        const targetTableId = (req.body as OrderItemMoveRequest).targetTableId;
        const repo = createOrdersRepository(deps.db);

        let sourceTableId: string | null = null;
        let targetTableIdOut: string | null = null;
        // ADR-041 F2 — moveOrderItemTx RLS'li tables⋈areas okur (boş hedef masa
        // snapshot'ı) → withTenant context şart, aksi halde app_tenant altında
        // 0 satır → hedef masa bulunamaz.
        await withTenant(deps.db, tenantId, async (trx) => {
          const r = await repo.moveOrderItemTx(trx, tenantId, {
            sourceOrderId,
            itemId,
            targetTableId,
            actorUserId,
          });
          sourceTableId = r.sourceTableId;
          targetTableIdOut = r.targetTableId;

          // S11 — TEK olay. Kaynak adisyon boşalıp `merged` olsa bile AYRI bir
          // `order.merged` YAZILMAZ; `source_closed` bayrağı o bilgiyi taşır
          // (iki olay aynı işlemi iki kez saydırırdı). Payload PII-safe:
          // UUID + kanonik masa etiketi + adet/tutar (ALLOWED_KEYS whitelist'i
          // ile birebir — eksik anahtar payload'ı SESSİZCE boşaltır).
          await writeAudit(trx, {
            tenantId,
            eventType: 'order_item.moved',
            actorUserId,
            entityType: 'order_item',
            entityId: itemId,
            rawPayload: {
              order_item_id: itemId,
              product_id: r.itemProductId,
              from_order_id: r.sourceOrderId,
              to_order_id: r.targetOrderId,
              from_table_id: r.sourceTableId,
              to_table_id: r.targetTableId,
              from_table_code: r.sourceTableCode,
              to_table_code: r.targetTableCode,
              quantity: r.itemQuantity,
              amount_cents: r.itemTotalCents,
              source_closed: r.sourceClosed,
              target_created: r.targetCreated,
            },
          });
        });

        // İki emit: kaynak masa (tutar düştü veya boşaldı) + hedef masa (doldu
        // veya tutarı arttı). Mevcut `tables.changed {action:'updated'}` reuse —
        // realtime şeması değişmez (ADR-029 Karar E adım 7 presedenti).
        if (sourceTableId !== null) {
          emitTablesChanged(tenantId, {
            action: 'updated',
            tableId: sourceTableId,
          });
        }
        if (targetTableIdOut !== null) {
          emitTablesChanged(tenantId, {
            action: 'updated',
            tableId: targetTableIdOut,
          });
        }

        // 200 + KAYNAK sipariş projeksiyonu (kullanıcı kaynak ekranındadır).
        // Kaynak `merged` olmuş olabilir — satır yine okunur (status alanından
        // istemci kapandığını görür).
        // ADR-041 F3a — orders RLS'li → withTenant context.
        const after = await withTenant(deps.db, tenantId, (trx) =>
          createOrdersRepository(trx).findByIdWithItems(tenantId, sourceOrderId),
        );
        if (after === null) {
          return next(domainError('ORDER_NOT_FOUND', 404));
        }
        res.status(200).json({
          data: { order: maskOrderRow(after.order, req.user!.role), items: after.items },
        });
        return;
      } catch (err) {
        // Hata çeviri bloğu — merge route'unun ikizi: repo RepositoryError'ı
        // EXPLICIT domainError(CODE, status)'a çevrilir; aksi halde generic
        // `check` yolu tüm kodları ORDER_INVARIANT_VIOLATED'a çökertir ve
        // kullanıcı "ne yapmalıyım" bilgisini kaybeder (ADR-029 R2).
        if (err instanceof RepositoryError) {
          if (err.cause === 'not_found') {
            if (err.messageKey === 'ORDER_NOT_FOUND') {
              return next(domainError('ORDER_NOT_FOUND', 404));
            }
            if (err.messageKey === 'ORDER_ITEM_NOT_FOUND') {
              return next(domainError('ORDER_ITEM_NOT_FOUND', 404));
            }
          }
          if (err.cause === 'foreign_key' && err.messageKey === 'TABLE_NOT_FOUND') {
            return next(domainError('TABLE_NOT_FOUND', 404));
          }
          if (err.cause === 'unique' && err.messageKey === 'TABLE_ALREADY_OCCUPIED') {
            return next(domainError('TABLE_ALREADY_OCCUPIED', 409));
          }
          if (err.cause === 'check') {
            const CHECK_CODES = [
              'ITEM_MOVE_SAME_ORDER',
              'ORDER_NOT_DINE_IN',
              'ORDER_ALREADY_CLOSED',
              'ORDER_ITEM_NOT_MOVABLE',
              'ORDER_ITEM_ALREADY_PAID',
              'ORDER_TOTAL_BELOW_PAID',
              'ORDER_HAS_DISCOUNT',
              'ORDER_MOVE_CROSS_DAY',
              'MERGE_TARGET_NOT_OCCUPIED',
            ] as const;
            const matched = CHECK_CODES.find((c) => c === err.messageKey);
            if (matched !== undefined) {
              return next(domainError(matched, 409));
            }
          }
        }
        return next(err);
      }
    },
  );

  router.patch(
    '/:orderId/items/:itemId',
    authenticate(deps.accessSecret),
    authorize(['admin', 'cashier', 'waiter']),
    validateBody(OrderItemUpdateSchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const tenantId = req.user!.tenantId;
        const orderId = req.params.orderId as string;
        const itemId = req.params.itemId as string;
        const role = req.user!.role;
        const repo = createOrdersRepository(deps.db);

        // Mevcut item'ı pre-fetch — yetki kararları için status gerekiyor.
        // ADR-041 F3a — orders RLS'li → withTenant context.
        const current = await withTenant(deps.db, tenantId, (trx) =>
          createOrdersRepository(trx).findByIdWithItems(tenantId, orderId),
        );
        if (current === null) {
          return next(domainError('ORDER_NOT_FOUND', 404));
        }
        // Denetim N-12 — yalnız ön kontrol; fiyat/adet/denetim kaydının tabanı
        // transaction içinde, sipariş kilidi altında yeniden okunur.
        let targetItem = current.items.find((it) => it.id === itemId);
        if (targetItem === undefined) {
          return next(domainError('ORDER_ITEM_NOT_FOUND', 404));
        }

        // RBAC §9.2: comp toggle yalnız admin/cashier.
        if (req.body.isComped !== undefined && role !== 'admin' && role !== 'cashier') {
          return next(domainError('AUTH_FORBIDDEN', 403));
        }

        // ⚠️ S104 — KALEM-DÜZEYİ İKİ 403 KAPISI KALDIRILDI; yerine PARA KAPISI
        // kondu. ADR-027 Amendment 2'nin kalem düzeyine taşınmamış devamı:
        //
        //   (a) ABAC item-owner guard (ADR-008 Amd 2026-06-28 / ADR-025 K4) —
        //       "garson yalnız KENDİ kalemini void eder". ADR-027 Amd2 **K1**
        //       sahiplik-ABAC'ını AÇIKÇA REDDETTİ (masa devri + garson zaten
        //       başkasının masasında ödeme alıyor). Sipariş düzeyinde kaldırıldı,
        //       kalem düzeyinde UNUTULDU.
        //
        //   (b) "mutfağa gitmiş kalemi yalnız admin/cashier void eder". ADR-027
        //       Amd2 **K5** mutfağa gitmiş kalemin iptalini SERBEST bıraktı
        //       ("fişin varlık sebebi"; emniyet = görünürlük: istasyona giden
        //       iptal fişi + audit). Garson TÜM adisyonu iptal edebiliyordu ama
        //       TEK kalemi edemiyordu — büyük aksiyon açık, küçüğü kapalıydı.
        //
        // Ürün sahibi kararı (S104): mobilde "Kilitli" tamamen kalkar.
        //
        // ⚠️ PARA KAPISI BURAYA KONULMADI — denendi ve GERİ ALINDI (S104):
        // `ORDER_HAS_PAYMENTS` kalem void'ine eklenince ADR-014 Amendment 1 K3
        // kırıldı ("parçalı ödemeli siparişte son kalem iptali otomatik
        // KAPATMAZ" testi). Yani ödemesi olan adisyonda kalem iptali BELGELİ ve
        // TEST EDİLMİŞ bir akış; kapatılamaz.
        //
        // Sonuç: kalem void'i ödeme durumundan bağımsızdır (eskiden de öyleydi;
        // bu PR onu değiştirmedi). Sipariş-DÜZEYİ iptalde K3 kapısı yerinde
        // durur. Kalan risk kayda geçti: garson artık ödemesi alınmış
        // adisyondan kalem düşürebilir → tutar kayması audit'e yazılır ama
        // ENGELLENMEZ. v5.1 izleme listesi.

        const actorUserId = req.user!.userId;

        // ── ADR-013 Amendment 3 — porsiyon değişimi çözümlemesi ────────────
        // Repo iş kuralı bilmez → snapshot ve fiyat BURADA hesaplanır.
        // `variantId: null` = porsiyonu kaldır (snapshot üçlüsü null'lanır).
        let variantPatch:
          | {
              variantIdSnapshot: string | null;
              variantNameSnapshot: string | null;
              variantPriceDeltaCentsSnapshot: number | null;
            }
          | undefined;
        if (req.body.variantId !== undefined) {
          if (req.body.variantId === null) {
            variantPatch = {
              variantIdSnapshot: null,
              variantNameSnapshot: null,
              variantPriceDeltaCentsSnapshot: null,
            };
          } else {
            // ADR-041 F4b — product_variants RLS: standalone read tenant context altında.
            const v = await withTenant(deps.db, tenantId, (trx) =>
              trx
                .selectFrom('product_variants')
                .select(['id', 'product_id', 'name', 'price_delta_cents'])
                .where('tenant_id', '=', tenantId)
                .where('id', '=', req.body.variantId as string)
                .where('deleted_at', 'is', null)
                .executeTakeFirst(),
            );
            // Ownership: porsiyon, kalemin ÜRÜNÜNE ait olmalı (create yolundaki
            // VARIANT_NOT_FOUND kontrolünün aynısı — #444 dersi).
            if (v === undefined || v.product_id !== targetItem.product_id) {
              return next(domainError('VARIANT_NOT_FOUND', 400));
            }
            variantPatch = {
              variantIdSnapshot: v.id,
              variantNameSnapshot: v.name,
              variantPriceDeltaCentsSnapshot: v.price_delta_cents,
            };
          }
        }

        // ADR-024 K1/K3 — tek transaction: updateItemTx + writeAudit aynı tx'te
        // (ADR-002 §10.4). Gerçek değişimde (before != after) comp/void audit
        // yazılır; no-op toggle'da audit atlanır.
        // ADR-041 F3a — orders RLS'li → withTenant context.
        const result = await withTenant(deps.db, tenantId, async (trx) => {
          await trx
            .selectFrom('orders')
            .select('id')
            .where('id', '=', orderId)
            .where('tenant_id', '=', tenantId)
            .forUpdate()
            .execute();
          const locked = (
            await createOrdersRepository(trx).findByIdWithItems(tenantId, orderId)
          )?.items.find((it) => it.id === itemId);
          if (locked === undefined) {
            throw new RepositoryError('not_found', 'ORDER_ITEM_NOT_FOUND');
          }
          // Porsiyon değişince VEYA kaldırılınca (N-07) birim fiyat yeniden
          // kurulur: mevcut birimden ESKİ delta düşülür, YENİ delta eklenir
          // (ürün tabanı + özellik ekstraları korunur). Kullanıcı ayrıca
          // `unitPriceCents` verdiyse O KAZANIR (açık override, K2).
          const effectiveUnitPrice: number | undefined =
            req.body.unitPriceCents ??
            (variantPatch !== undefined
              ? locked.unit_price_cents -
                (locked.variant_price_delta_cents_snapshot ?? 0) +
                (variantPatch.variantPriceDeltaCentsSnapshot ?? 0)
              : undefined);
          const r = await repo.updateItemTx(trx, tenantId, orderId, itemId, {
            ...(req.body.note !== undefined && { note: req.body.note }),
            ...(req.body.status !== undefined && { status: req.body.status }),
            ...(req.body.isComped !== undefined && {
              isComped: req.body.isComped,
            }),
            ...(req.body.quantity !== undefined && {
              quantity: req.body.quantity,
            }),
            ...(effectiveUnitPrice !== undefined && {
              unitPriceCents: effectiveUnitPrice,
            }),
            ...(variantPatch !== undefined && {
              variantIdSnapshot: variantPatch.variantIdSnapshot,
              variantNameSnapshot: variantPatch.variantNameSnapshot,
              variantPriceDeltaCentsSnapshot:
                variantPatch.variantPriceDeltaCentsSnapshot,
            }),
          });

          // ADR-013 Amd3 K5 — adet/porsiyon/BİRİM FİYAT değişimi audit'i ZORUNLU.
          // Gerekçe: K3 fiyat değiştirmeyi garson dahil herkese açtı, K4 üst
          // sınır koymadı; kabul şartı "tek kontrol audit'tir" idi. Bu blok o
          // kontroldür — yoksa tutar sessizce düşürülebilir ve izi kalmaz.
          //
          // `itemBefore` bu üç alanı taşımaz (comp/void için tasarlandı) →
          // önceki değerler kilit altında okunan `locked`'tan gelir.
          // Yalnız GERÇEKTEN değişen alan yazılır (no-op audit üretmez).
          const qtyAfter = req.body.quantity ?? locked.quantity;
          const unitAfter = effectiveUnitPrice ?? locked.unit_price_cents;
          const variantAfter =
            variantPatch !== undefined
              ? variantPatch.variantIdSnapshot
              : locked.variant_id_snapshot;
          const qtyChanged = qtyAfter !== locked.quantity;
          const unitChanged = unitAfter !== locked.unit_price_cents;
          const variantChanged = variantAfter !== locked.variant_id_snapshot;
          if (qtyChanged || unitChanged || variantChanged) {
            await writeAudit(trx, {
              tenantId,
              eventType: 'order_item.updated',
              actorUserId,
              entityType: 'order_item',
              entityId: itemId,
              rawPayload: {
                order_id: orderId,
                order_item_id: itemId,
                product_id: locked.product_id,
                ...(qtyChanged && {
                  quantity_before: locked.quantity,
                  quantity_after: qtyAfter,
                }),
                ...(unitChanged && {
                  unit_price_cents_before: locked.unit_price_cents,
                  unit_price_cents_after: unitAfter,
                }),
                ...(variantChanged && {
                  variant_id_before: locked.variant_id_snapshot,
                  variant_id_after: variantAfter,
                }),
                // Parasal etkinin tek satırda görünmesi için satır toplamı.
                total_cents_before: locked.total_cents,
                total_cents_after: unitAfter * qtyAfter,
              },
            });
          }

          // ADR-024 K3 — ikram (comp) toggle: yalnız is_comped gerçekten değiştiyse.
          if (
            req.body.isComped !== undefined &&
            r.itemBefore.isComped !== req.body.isComped
          ) {
            await writeAudit(trx, {
              tenantId,
              eventType: 'order_item.comped',
              actorUserId,
              entityType: 'order_item',
              entityId: itemId,
              rawPayload: {
                order_id: orderId,
                order_item_id: itemId,
                product_id: r.itemBefore.productId,
                is_comped_before: r.itemBefore.isComped,
                is_comped_after: req.body.isComped,
                amount_cents: r.itemBefore.totalCents,
              },
            });
          }

          // ADR-024 K3 — kalem void: status 'cancelled'e gerçekten geçtiyse.
          if (
            req.body.status === 'cancelled' &&
            r.itemBefore.status !== 'cancelled'
          ) {
            await writeAudit(trx, {
              tenantId,
              eventType: 'order_item.voided',
              actorUserId,
              entityType: 'order_item',
              entityId: itemId,
              rawPayload: {
                order_id: orderId,
                order_item_id: itemId,
                product_id: r.itemBefore.productId,
                status_before: r.itemBefore.status,
                amount_cents: r.itemBefore.totalCents,
              },
            });
          }

          // ADR-014 Amd1 K1 — son canlı kalem iptal edildiyse sipariş AYNI
          // tx'te otomatik iptal edilir (v3 autoCancelOrderIfNoActiveItems
          // paritesi; masa doluluğu açık-siparişten türev → masa boşalır).
          // K3 guard: void-olmamış ödeme izi varsa OTOMATİK iptal YOK (para
          // izi taşıyan adisyon sessiz kapanmaz; kasiyer ADR-033 ile çözer).
          if (
            req.body.status === 'cancelled' &&
            r.itemBefore.status !== 'cancelled' &&
            r.items.every((it) => it.status === 'cancelled')
          ) {
            const livePayment = await trx
              .selectFrom('payments')
              .select(['id'])
              .where('order_id', '=', orderId)
              .where('tenant_id', '=', tenantId)
              .where('voided_at', 'is', null)
              .limit(1)
              .executeTakeFirst();
            if (livePayment === undefined) {
              const cancelled = await repo.cancelOrderTx(
                trx,
                tenantId,
                orderId,
              );
              // K4 — auto işaretli order.cancelled audit (aynı tx).
              await writeAudit(trx, {
                tenantId,
                eventType: 'order.cancelled',
                actorUserId,
                entityType: 'order',
                entityId: orderId,
                rawPayload: {
                  order_id: orderId,
                  auto: true,
                  trigger_item_id: itemId,
                },
              });
              return {
                order: cancelled.order,
                items: cancelled.items,
                itemBefore: r.itemBefore,
                autoCancelled: true,
                locked,
              };
            }
          }

          return { ...r, autoCancelled: false, locked };
        });
        targetItem = result.locked;

        // ADR-004 Amd6 A6/A7 — kalem canlı→cancelled GEÇİŞİNDE mutfağa İPTAL
        // fişi (audit guard'ıyla aynı koşul = zaten-iptal re-PATCH ikinci fiş
        // üretmez). Best-effort: fiş üretilemezse iptal geri alınmaz (safeEmit
        // paritesi); mutfak bugünkü davranışa (sözlü) düşer.
        if (
          req.body.status === 'cancelled' &&
          result.itemBefore.status !== 'cancelled'
        ) {
          try {
            // ADR-041 F3a — enqueueCancelJob orders okur → withTenant context.
            await withTenant(deps.db, tenantId, (trx) =>
              enqueueCancelJob(trx, {
                tenantId,
                orderId,
                variant: 'item-cancel',
                itemIds: [itemId],
              }),
            );
          } catch (err) {
            // best-effort — Amd6 A7; iptal başarısı fişe bağlanmaz.
            logger.error({ err, orderId, itemId }, '[cancel-receipt] enqueue failed');
          }

          // 🐛 Canlı bug fix (2026-08-02) — kalem silindiğinde yalnız mutfağa
          // iptal fişi gidiyordu, PAKET siparişte kasa/paket fişi hiç yeniden
          // basılmıyordu: silinen kalem kasadaki (kutuya konan) kâğıtta hâlâ
          // görünüyordu. Ekleme yolundaki AYNI desen (satır ~1478 —
          // ADR-032 Amd3 K5) silmeye de uygulanır: paket siparişte kalem
          // silindiğinde kasa fişi GÜNCEL haliyle yeniden basılır.
          //
          // Sıra notu: `OrderScreenPage.handleSave` ÖNCE yeni kalem ekler,
          // SONRA bekleyen silmeleri uygular (ADR-014 Amd1 K5 — otomatik
          // iptal güvenliği için kasıtlı). Bu yüzden "sil + yeni ekle" aynı
          // Kaydet'te olduğunda eklemenin kendi yeniden-basması silme henüz
          // işlenmeden olur ve eski kalemi hâlâ gösterir; silmenin BURADAKİ
          // kendi yeniden-basması bunu düzeltir.
          //
          // `printPacking:false` (bkz. add-items) — birden fazla kalem yaması
          // tek Kaydet'te gönderiliyorsa istemci yalnız SONUNCUDA `true`
          // bırakır; öncekiler atlanır (N silme = N fiş yerine tek doğru fiş).
          if (
            result.order.order_type !== 'dine_in' &&
            req.body.printPacking !== false
          ) {
            try {
              // ADR-041 F3a — enqueuePackingJob orders okur → withTenant context.
              await withTenant(deps.db, tenantId, (trx) =>
                // ADR-045 K5 — kalem iptali sonrası OTOMATİK yeniden basım.
                enqueuePackingJob(trx, { orderId, tenantId, actorUserId, trigger: 'auto' }),
              );
            } catch (err) {
              logger.error({ err, orderId }, '[packing-receipt] void re-enqueue failed');
            }
          }
        }

        // ADR-013 Amd3 K6 REVİZYONU (S104 GO-LIVE sonrası) — ADET değişimi
        // mutfağa DELTA fiş. Kalem detay ekranından adet artırma/azaltma canlıda
        // sessizdi (K6) → mutfak fazla üretimi bilmiyordu. Yalnız:
        //   - adet DEĞİŞTİYSE (porsiyon/fiyat/not sessiz kalır — K6.3/K6.4),
        //   - void/comp DEĞİLSE (onlar kendi fişlerini bastı),
        //   - kalem mutfağa GİTMİŞSE (status='sent'; 'new' kalem normal Kaydet'te basılır),
        //   - kategori kitchen_print=true ise.
        // Post-commit, best-effort (create/add-items paterni).
        // Bu değerler tx callback'inde de hesaplandı; post-commit scope'unda
        // req.body + targetItem'dan yeniden türetilir (aynı sonuç).
        const patchQtyAfter = req.body.quantity ?? targetItem.quantity;
        const patchQtyChanged = patchQtyAfter !== targetItem.quantity;
        if (
          patchQtyChanged &&
          req.body.status === undefined &&
          req.body.isComped === undefined &&
          targetItem.status === 'sent'
        ) {
          const delta = patchQtyAfter - targetItem.quantity;
          // ADR-041 F3b — order_items RLS'li → withTenant context.
          const cat = await withTenant(deps.db, tenantId, (trx) =>
            trx
              .selectFrom('order_items')
              .innerJoin('products', (join) =>
                join
                  .onRef('products.id', '=', 'order_items.product_id')
                  .onRef('products.tenant_id', '=', 'order_items.tenant_id'),
              )
              .innerJoin('categories', (join) =>
                join
                  .onRef('categories.id', '=', 'products.category_id')
                  .onRef('categories.tenant_id', '=', 'products.tenant_id'),
              )
              .select('categories.kitchen_print as kitchen_print')
              .where('order_items.id', '=', itemId)
              .where('order_items.tenant_id', '=', tenantId)
              .executeTakeFirst(),
          );

          if (cat?.kitchen_print === true && delta !== 0) {
            const overrides = new Map<string, number>([[itemId, Math.abs(delta)]]);
            try {
              if (delta > 0) {
                // K6.1 — ARTIŞ: mutfağa İLAVE fişi (yalnız eklenen adet).
                // Ürün sahibi kararı: ilave fişinde EKLEYEN garson görünür.
                // ADR-041 F3a — enqueueKitchenJob orders okur → withTenant context.
                await withTenant(deps.db, tenantId, (trx) =>
                  enqueueKitchenJob(trx, {
                    orderId,
                    tenantId,
                    orderNo: result.order.order_no,
                    tableCodeSnapshot: result.order.table_code_snapshot,
                    areaNameSnapshot: result.order.area_name_snapshot,
                    waiterUserId: actorUserId,
                    itemIds: [itemId],
                    quantityOverrides: overrides,
                  }),
                );
              } else {
                // K6.2 — AZALMA: mutfağa İPTAL fişi (yalnız azalan adet).
                // ADR-041 F3a — enqueueCancelJob orders okur → withTenant context.
                await withTenant(deps.db, tenantId, (trx) =>
                  enqueueCancelJob(trx, {
                    tenantId,
                    orderId,
                    variant: 'item-cancel',
                    itemIds: [itemId],
                    quantityOverrides: overrides,
                  }),
                );
              }
            } catch (err) {
              logger.error({ err, orderId, itemId }, '[kitchen-delta] enqueue failed');
            }
          }

          // K6.1/K6.2 — PAKET ise kasa fişi TÜM güncel siparişle yeniden basılır
          // (masa siparişinde kasa fişi ödeme/Yazdır ile çıkar; burada değil).
          // `printPacking:false` — bkz. void-reprint bloğu yukarıda.
          if (
            result.order.order_type !== 'dine_in' &&
            req.body.printPacking !== false
          ) {
            try {
              // ADR-041 F3a — enqueuePackingJob orders okur → withTenant context.
              await withTenant(deps.db, tenantId, (trx) =>
                // ADR-045 K5 — adet değişimi sonrası OTOMATİK yeniden basım.
                enqueuePackingJob(trx, { orderId, tenantId, actorUserId, trigger: 'auto' }),
              );
            } catch (err) {
              logger.error({ err, orderId }, '[packing-receipt] qty-change re-enqueue failed');
            }
          }
        }

        // Kalem güncellendi (void/comp/not) → sipariş total'i veya kalem listesi
        // değişmiş olabilir; tenant'a yayınla ki açık adisyon + masa tahtası
        // diğer terminallerde canlı güncellensin (ADR-010 §11.6). dine-in stage null.
        emitTenant(tenantId, 'orders.statusChanged', {
          orderId,
          takeawayStage: result.order.takeaway_stage,
          paid: false,
        });
        // ADR-014 Amd1 K6 — otomatik iptalde explicit iptalle AYNI event:
        // masa tahtası tüm terminallerde boşalır.
        if (result.autoCancelled) {
          emitTenant(tenantId, 'orders.cancelled', { orderId });
        }

        res.status(200).json({
          data: { order: maskOrderRow(result.order, req.user!.role), items: result.items },
        });
        return;
      } catch (err) {
        if (err instanceof RepositoryError) {
          if (err.cause === 'not_found') {
            const code =
              err.messageKey === 'ORDER_NOT_FOUND'
                ? 'ORDER_NOT_FOUND'
                : 'ORDER_ITEM_NOT_FOUND';
            return next(domainError(code, 404));
          }
          // S105 — ödenmiş adisyonda ikram/silme reddi. Kodu ÖZEL olarak
          // geçirmezsek `case 'check'` her şeyi ORDER_INVARIANT_VIOLATED'a
          // düzleştiriyor ve kasiyer "ne yapmalıyım?" bilgisini kaybediyor
          // (doğru akış: önce Ödeme İptali, sonra ikram/sil).
          if (
            err.cause === 'check' &&
            err.messageKey === 'ORDER_TOTAL_BELOW_PAID'
          ) {
            return next(domainError('ORDER_TOTAL_BELOW_PAID', 409));
          }
          // Audit N-15 — voiding the last item of an out-for-delivery takeaway
          // would auto-cancel it; cancelOrderTx refuses (ADR-017). Pass the
          // code through so the cashier sees the reason, not a generic error.
          if (
            err.cause === 'check' &&
            err.messageKey === 'TAKEAWAY_CANCEL_NOT_PREPARING'
          ) {
            return next(domainError('TAKEAWAY_CANCEL_NOT_PREPARING', 409));
          }
          if (err.cause === 'check') {
            return next(domainError('ORDER_INVARIANT_VIOLATED', 409));
          }
        }
        return next(err);
      }
    },
  );

  /**
   * GET /orders/:id — tek sipariş + items nested.
   * RBAC: admin/cashier/kitchen tüm. waiter (ADR-008 Amendment 2026-06-28 /
   * ADR-025 K4): herhangi AÇIK (terminal olmayan) adisyon VEYA kendi adisyonu
   * (her status). Açık olmayan + kendi olmayan adisyon → 404 (IDOR yüzeyini
   * minimumda tut: kapalı/historical sipariş garson için yok hükmünde).
   *
   * ADR-038 K5.1 (2026-08-23) — ÜÇÜNCÜ koşul: `customer_id IS NOT NULL`.
   * Garson `GET /customers/:id/orders`'ı zaten çağırabiliyor (K5) ve o
   * siparişlerin varlığını/tipini/tutarını/ilk 3 kalemini görüyor; detayı
   * 404'lemek yetki reddi değil KIRIK ÜRÜN üretirdi (liste satırı görünür,
   * dokununca "sipariş bulunamadı"). Koşul izin yüzeyini tam olarak o listeyle
   * çakıştırır — garson listeleyebildiğinden fazlasına erişemez. Müşteri
   * bağlantısı OLMAYAN (tipik salon) kapalı adisyonlar garsona KAPALI kalır.
   * YALNIZ OKUMA: hiçbir yazma ucu (PATCH / kalem / ödeme / iptal / void) bu
   * koşulu almaz.
   */
  router.get(
    '/:id',
    authenticate(deps.accessSecret),
    authorize(['admin', 'cashier', 'waiter', 'kitchen']),
    validateParams(idParamSchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const tenantId = req.user!.tenantId;
        const orderId = req.params.id as string;
        const repo = createOrdersRepository(deps.db);

        // ADR-041 F3a — orders RLS'li → withTenant context.
        const { result, platform } = await withTenant(deps.db, tenantId, async (trx) => {
          const found = await createOrdersRepository(trx).findByIdWithItems(tenantId, orderId);
          // ADR-067 Amd8 — the screen says which order of the platform this is.
          return { result: found, platform: await readPlatformSlipDetails(trx, tenantId, found?.order.platform_order_id ?? null) };
        });
        if (result === null) {
          return next(domainError('ORDER_NOT_FOUND', 404));
        }
        if (req.user!.role === 'waiter') {
          const isOwn = result.order.waiter_user_id === req.user!.userId;
          const isOpen = !TERMINAL_ORDER_STATUSES.includes(result.order.status);
          // ADR-038 K5.1 — müşteri-bağlantılı sipariş garsonun geçmiş
          // listesinde ZATEN görünür; detayını 404'lemek tutarsızlık olurdu.
          const isCustomerLinked = result.order.customer_id !== null;
          if (!isOwn && !isOpen && !isCustomerLinked) {
            return next(domainError('ORDER_NOT_FOUND', 404));
          }
        }

        res.status(200).json({
          data: {
            order: {
              ...maskOrderRow(result.order, req.user!.role),
              platform_label: platform === null ? null : platformOrderLabel(platform),
              ...(platform === null || result.order.status !== 'open' ? {} : shownBill(result.order, platform)),
            },
            items: result.items,
          },
        });
        return;
      } catch (err) {
        return next(err);
      }
    },
  );

  /**
   * GET /orders — ABAC kuralı (ADR-008 §1/§2/§3 + Amendment 2026-06-28 / ADR-025 K4):
   * - admin/cashier/kitchen: tüm siparişler (tenant-scoped).
   * - waiter: tenant-geneli AÇIK (terminal olmayan) adisyonlar. Masa-devri için
   *   garson diğer garsonun açık adisyonunu görür; kapalı/ödenmiş/historical
   *   siparişler garsona görünmez (onlar rapor = admin/cashier).
   */
  router.get(
    '/',
    authenticate(deps.accessSecret),
    authorize(['admin', 'cashier', 'waiter', 'kitchen']),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const parsed = OrderListQuerySchema.safeParse(req.query);
        if (!parsed.success) return next(parsed.error);

        // Default gün tenant tz'ye göre (R7-TZ-11): UTC-midnight İstanbul'da
        // 00:00-03:00 arası ÖNCEKİ günü döndürüyordu → tahta gece yarısından
        // sonra dünkü siparişleri gösteriyordu. Explicit storeDate param'ı
        // tz'den bağımsız (kullanıcı gün seçmiş).
        // Amd5 K10 — repo'ya YYYY-MM-DD STRING gider (Date bağlaması süreç-TZ
        // bağımlıydı); K9 paritesi: takvim-dışı tarih (2026-13-99) → 400.
        // Denetim N-160 — açık adisyon istenirken gün süzgeci UYGULANMAZ: gece
        // yarısından önce açılmış masa hâlâ açıktır (masa tahtası da öyle gösterir).
        const openOnly =
          req.user!.role === 'waiter' || parsed.data.status === 'open';
        let storeDate: string | undefined;
        if (parsed.data.storeDate !== undefined) {
          if (Number.isNaN(parseDateParam(parsed.data.storeDate).getTime())) {
            throw domainError('VALIDATION_ERROR', 400);
          }
          storeDate = parsed.data.storeDate;
        } else if (!openOnly) {
          const tz = await resolveOrderListTimezone(deps.db, req.user!.tenantId);
          storeDate = todayStoreDateString(tz);
        }

        const baseFilters = {
          ...(parsed.data.status !== undefined && { status: parsed.data.status }),
          ...(parsed.data.tableId !== undefined && { tableId: parsed.data.tableId }),
          ...(parsed.data.orderType !== undefined && { orderType: parsed.data.orderType }),
          ...(storeDate !== undefined && { storeDate }),
        };
        const filters =
          req.user!.role === 'waiter'
            ? { ...baseFilters, openOnly: true }
            : baseFilters;

        const repo = createOrdersRepository(deps.db);
        // ADR-041 F3a — orders RLS'li → withTenant context.
        const orders = await withTenant(deps.db, req.user!.tenantId, (trx) =>
          createOrdersRepository(trx).findMany(req.user!.tenantId, filters),
        );
        res.status(200).json({
          data: {
            orders: orders.map((o) => maskOrderRow(o, req.user!.role)),
          },
        });
        return;
      } catch (err) {
        return next(err);
      }
    },
  );

  /**
   * PATCH /orders/:orderId/items/:itemId/status — Sprint 12 PR-2c (ADR-020 K3 + K12).
   *
   * KDS state transition (item-level): `sent → preparing → ready`.
   * - Idempotent: aynı status → 200 no-op (audit yazılmaz, emit edilmez)
   * - Invalid transition (örn. new→preparing direkt; served|cancelled terminal):
   *   422 ORDER_ITEM_INVALID_STATUS_TRANSITION
   * - ABAC: `kitchen` + `admin` (ADR-020 K7 + permissions.ts kds.itemStatusUpdate)
   * - Audit: `event_type='order_item.status_changed'`, payload status_before/after
   * - Realtime: `kitchen.itemStatusChanged` → `tenant:N:role:kitchen` room
   *   (ADR-010 §4.2)
   */
  router.patch(
    '/:orderId/items/:itemId/status',
    authenticate(deps.accessSecret),
    authorize(['admin', 'kitchen']),
    validateBody(OrderItemStatusUpdateSchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { orderId, itemId } = req.params as {
          orderId: string;
          itemId: string;
        };
        const newStatus = (req.body as { status: 'preparing' | 'ready' }).status;
        const tenantId = req.user!.tenantId;
        const actorUserId = req.user!.userId;

        // ADR-041 F3a — orders router'ın 12. (son) write tx'i; withTenant ile
        // tenant context uniform tutulur (drop-in; gövde aynen kalır).
        const result = await withTenant(deps.db, tenantId, async (trx) => {
          const item = await trx
            .selectFrom('order_items')
            .select(['id', 'order_id', 'tenant_id', 'product_id', 'status'])
            .where('id', '=', itemId)
            .where('order_id', '=', orderId)
            .where('tenant_id', '=', tenantId)
            .executeTakeFirst();
          if (item === undefined) {
            throw domainError('ORDER_NOT_FOUND', 404);
          }

          // Idempotent: aynı status → no-op (200 başarılı, audit/emit yok)
          if (item.status === newStatus) {
            return {
              before: item.status,
              after: newStatus,
              changed: false,
            };
          }

          // ADR-020 K3 state machine
          const validTransitions: Record<string, readonly string[]> = {
            sent: ['preparing', 'ready'],
            preparing: ['ready'],
          };
          if (!validTransitions[item.status]?.includes(newStatus)) {
            throw domainError('ORDER_ITEM_INVALID_STATUS_TRANSITION', 422);
          }

          const updated = await trx
            .updateTable('order_items')
            .set({ status: newStatus })
            .where('id', '=', itemId)
            .where('tenant_id', '=', tenantId)
            .where('status', '=', item.status)
            .returning('id')
            .execute();
          // Denetim N-12 — kalem okuma ile yazma arasında değiştiyse (ör. iptal)
          // eski durumun üstüne yazılmaz.
          if (updated.length === 0) {
            throw domainError('ORDER_ITEM_INVALID_STATUS_TRANSITION', 422);
          }

          await writeAudit(trx, {
            tenantId,
            eventType: 'order_item.status_changed',
            actorUserId,
            entityType: 'order_item',
            entityId: itemId,
            rawPayload: {
              order_id: orderId,
              order_item_id: itemId,
              product_id: item.product_id,
              status_before: item.status,
              status_after: newStatus,
            },
          });

          return {
            before: item.status,
            after: newStatus,
            changed: true,
          };
        });

        // Realtime emit (transaction sonrası — atomicity korunur)
        if (result.changed) {
          emitKitchen(tenantId, 'kitchen.itemStatusChanged', {
            orderId,
            itemId,
            status: result.after,
          });
        }

        res.status(200).json({
          data: { item: { id: itemId, status: result.after } },
        });
        return;
      } catch (err) {
        return next(err);
      }
    },
  );

  return router;
}
