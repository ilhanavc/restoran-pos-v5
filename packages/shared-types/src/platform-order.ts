import { z } from 'zod';

/**
 * ADR-067 — deciding on an order of a delivery platform (`/platform-orders/*`, admin and
 * cashier). The answer to the platform is sent by a worker; these requests only decide.
 */

/** Our own short list (Amd1 item 7); each platform understands only a part of it. */
export const PlatformOrderReasonSchema = z.enum([
  'item_unavailable',
  'closed',
  'too_busy',
  'cannot_prepare',
  'no_courier',
  'out_of_area',
  'bad_address',
  'menu_problem',
  'order_mixup',
  'bad_weather',
  'card_reader_broken',
  'late',
]);
export type PlatformOrderReason = z.infer<typeof PlatformOrderReasonSchema>;

export const PlatformOrderAcceptRequestSchema = z
  .object({
    prepMinutes: z.number().int().min(5).max(120),
    /** Read only when the platform did not say how the door is paid (K3). */
    collectType: z.enum(['cash', 'card']).optional(),
  })
  .strict();
export type PlatformOrderAcceptRequest = z.infer<typeof PlatformOrderAcceptRequestSchema>;

/** Rejecting a new order and cancelling an accepted one. */
export const PlatformOrderReasonRequestSchema = z.object({ reason: PlatformOrderReasonSchema }).strict();
export type PlatformOrderReasonRequest = z.infer<typeof PlatformOrderReasonRequestSchema>;

export const PlatformOrderStatusSchema = z.enum([
  'pending', 'accepting', 'accepted', 'rejecting', 'rejected', 'expired', 'cancelled',
]);
export type PlatformOrderStatus = z.infer<typeof PlatformOrderStatusSchema>;

export const PlatformOrderDecisionResponseSchema = z.object({
  data: z.object({ id: z.string().uuid(), status: PlatformOrderStatusSchema }),
});
export type PlatformOrderDecisionResponse = z.infer<typeof PlatformOrderDecisionResponseSchema>;

// === The screen (Amendment 2) ===

export const DeliveryPlatformSchema = z.enum(['yemeksepeti', 'trendyol_go']);
export type DeliveryPlatformName = z.infer<typeof DeliveryPlatformSchema>;

const cents = z.number().int();

export const WaitingPlatformOrderSchema = z.object({
  id: z.string().uuid(),
  platform: DeliveryPlatformSchema,
  /** What the courier and the kitchen call out. */
  code: z.string(),
  /** `accepting` / `rejecting`: decided, the platform has not answered yet. */
  status: z.enum(['pending', 'accepting', 'rejecting']),
  isTest: z.boolean(),
  deliveryMode: z.enum(['vendor', 'platform', 'pickup']),
  receivedAt: z.string(),
  /** `null`: this platform names no limit. */
  expiresAt: z.string().nullable(),
  saleTotalCents: cents,
  /** Taken at the door, a tip for the courier included. 0 = paid online. */
  collectCents: cents,
  collectType: z.enum(['cash', 'card']).nullable(),
  /** The platform did not say how the door is paid: whoever accepts says it (K3). */
  needsCollectType: z.boolean(),
  items: z.array(
    z.object({
      kind: z.enum(['food', 'fee', 'difference']),
      name: z.string().nullable(),
      quantity: z.number(),
      totalCents: cents,
      note: z.string().nullable(),
      options: z.array(z.object({ kind: z.enum(['choice', 'extra', 'removed']), name: z.string(), quantity: z.number() })),
    }),
  ),
  discountCents: cents,
  flags: z.array(z.string()),
  customerName: z.string().nullable(),
  customerPhone: z.string().nullable(),
  address: z.string().nullable(),
  directions: z.string().nullable(),
  note: z.string().nullable(),
  /** Why automatic acceptance left it to a person; `null` = it is switched off (K14). */
  waitsBecause: z.string().nullable(),
  /** The platform announced a cancellation that is being checked: no decision until then. */
  cancelBeingChecked: z.boolean(),
  /** What this platform takes as a reason for this order. */
  rejectReasons: z.array(PlatformOrderReasonSchema),
});
export type WaitingPlatformOrder = z.infer<typeof WaitingPlatformOrderSchema>;

export const PlatformOrderAlertKindSchema = z.enum([
  'no_answer',
  'accept_failed',
  'bill_failed',
  'reject_failed',
  'handled_elsewhere',
  'rejected_locked',
  'cancelled',
  'cancelled_on_road',
  'cancelled_delivered',
  'cancel_unconfirmed',
  'cancel_refused',
  'stage_failed',
  'items_cancelled',
  'auto_accepted',
]);
export type PlatformOrderAlertKind = z.infer<typeof PlatformOrderAlertKindSchema>;

export const PlatformOrderAlertSchema = z.object({
  id: z.string().uuid(),
  kind: PlatformOrderAlertKindSchema,
  platform: DeliveryPlatformSchema,
  code: z.string(),
  at: z.string(),
  saleTotalCents: cents,
  collectType: z.enum(['cash', 'card']).nullable(),
  prepMinutes: z.number().nullable(),
  connectionId: z.string().uuid(),
  /** The kitchen had it already and got a cancel slip. */
  hadBill: z.boolean(),
  /** Of an accepted order, on the screen of the platform (Amd8); the slip does not know. */
  cancelledItems: z.array(z.object({ name: z.string(), quantity: z.number().int().positive() })),
  /** Closed by the same "Gördüm", so said in the same warning. */
  also: z.array(PlatformOrderAlertKindSchema),
  /** Sent back with "Gördüm": what exactly was seen. */
  version: z.string(),
});
export type PlatformOrderAlert = z.infer<typeof PlatformOrderAlertSchema>;

export const PlatformOrderBoardResponseSchema = z.object({
  data: z.object({
    /** At least one shop is switched on; otherwise there is nothing to wait for. */
    connected: z.boolean(),
    /** Clock of the server: the remaining time does not depend on this computer's. */
    asOf: z.string(),
    waiting: z.array(WaitingPlatformOrderSchema),
    alerts: z.array(PlatformOrderAlertSchema),
    /** Closed on the platform by us: a break (Amd11, `pausedUntil`; `isPauseOver` while it waits to be opened), or the printers cannot be reached (Amd10, `null`). */
    closedShops: z.array(
      z.object({ connectionId: z.string().uuid(), platform: DeliveryPlatformSchema, since: z.string(), pausedUntil: z.string().nullable(), isPauseOver: z.boolean() }),
    ),
  }),
});
export type PlatformOrderBoardResponse = z.infer<typeof PlatformOrderBoardResponseSchema>;
export type PlatformOrderBoard = PlatformOrderBoardResponse['data'];

export const PlatformOrderAcknowledgeRequestSchema = z
  .object({ seen: z.array(z.object({ id: z.string().uuid(), version: z.string().regex(/^[0-9a-f]{32}$/) }).strict()).min(1).max(100) })
  .strict();
export type PlatformOrderAcknowledgeRequest = z.infer<typeof PlatformOrderAcknowledgeRequestSchema>;

// === Connections (admin) ===

export const PlatformConnectionStatusSchema = z.enum(['off', 'test', 'active']);
export type PlatformConnectionStatus = z.infer<typeof PlatformConnectionStatusSchema>;
const PrepMinutesSchema = z.number().int().min(5).max(120);

/** The key itself is never part of an answer (K11). */
export const PlatformConnectionSchema = z.object({
  id: z.string().uuid(),
  platform: DeliveryPlatformSchema,
  supplierId: z.string().nullable(),
  vendorId: z.string(),
  status: PlatformConnectionStatusSchema,
  verified: z.boolean(),
  autoAccept: z.boolean(),
  autoAcceptPrepMinutes: z.number(),
  /** Amd10 — closed on the platform while the printers cannot be reached. */
  closeWhenOffline: z.boolean(),
});
export type PlatformConnection = z.infer<typeof PlatformConnectionSchema>;

export const PlatformConnectionsResponseSchema = z.object({
  data: z.object({
    /** Platforms this server can talk to. */
    available: z.array(DeliveryPlatformSchema),
    connections: z.array(PlatformConnectionSchema),
  }),
});
export type PlatformConnectionsResponse = z.infer<typeof PlatformConnectionsResponseSchema>;

const NumberTextSchema = z.string().trim().regex(/^\d{1,20}$/);
const ApiKeySchema = z.string().trim().min(1).max(200);

export const TrendyolGoConnectRequestSchema = z
  .object({ supplierId: NumberTextSchema, storeId: NumberTextSchema.optional(), apiKey: ApiKeySchema, apiSecret: ApiKeySchema })
  .strict();
export type TrendyolGoConnectRequest = z.infer<typeof TrendyolGoConnectRequestSchema>;

/** The seller has more than one shop → the screen asks which. */
export const TrendyolGoConnectResponseSchema = z.object({
  data: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('connected'), connection: PlatformConnectionSchema }),
    z.object({ kind: z.literal('choose'), stores: z.array(z.object({ id: z.string(), name: z.string() })) }),
  ]),
});
export type TrendyolGoConnectResponse = z.infer<typeof TrendyolGoConnectResponseSchema>;

export const YemeksepetiConnectRequestSchema = z.object({ vendorId: z.string().trim().min(1).max(64) }).strict();
export type YemeksepetiConnectRequest = z.infer<typeof YemeksepetiConnectRequestSchema>;

export const PlatformCredentialsRequestSchema = z.object({ apiKey: ApiKeySchema, apiSecret: ApiKeySchema }).strict();
export type PlatformCredentialsRequest = z.infer<typeof PlatformCredentialsRequestSchema>;

export const PlatformConnectionUpdateRequestSchema = z
  .object({
    status: PlatformConnectionStatusSchema.optional(),
    autoAccept: z.boolean().optional(),
    autoAcceptPrepMinutes: PrepMinutesSchema.optional(),
    closeWhenOffline: z.boolean().optional(),
    /** Yemeksepeti only, and only until the shop is verified. */
    vendorId: z.string().trim().min(1).max(64).optional(),
  })
  .strict()
  .refine((o) => Object.keys(o).length > 0);
export type PlatformConnectionUpdateRequest = z.infer<typeof PlatformConnectionUpdateRequestSchema>;

// === Products of a shop (ADR-067 K10, PR-8) ===

/** One product as the platform sells it, seen in the orders of the last 30 days or linked before. */
export const PlatformProductSchema = z.object({
  externalProductId: z.string(),
  /** `null`: linked, but not ordered lately. */
  name: z.string().nullable(),
  quantity: z.number().int().min(0),
  link: z.object({ productId: z.string().uuid(), productName: z.string(), variantId: z.string().uuid().nullable(), variantName: z.string().nullable() }).nullable(),
});
export type PlatformProduct = z.infer<typeof PlatformProductSchema>;
export const PlatformProductsResponseSchema = z.object({ data: z.object({ products: z.array(PlatformProductSchema) }) });
export type PlatformProductsResponse = z.infer<typeof PlatformProductsResponseSchema>;

export const PlatformProductLinkRequestSchema = z
  .object({
    externalProductId: z.string().min(1).max(255),
    /** `null` takes the link away. */
    link: z.object({ productId: z.string().uuid(), variantId: z.string().uuid().nullable() }).strict().nullable(),
  })
  .strict();
export type PlatformProductLinkRequest = z.infer<typeof PlatformProductLinkRequestSchema>;

// === On sale or not (ADR-067 Amd11) ===

/** A shop as the counter may close it. */
export const PlatformShopSchema = z.object({
  connectionId: z.string().uuid(),
  platform: DeliveryPlatformSchema,
  /**
   * `open`: not closed by us. `closing`: a break was asked for, the platform has not said yes.
   * `opening`: the break is over, the shop is still closed. `closed` without a break: the printers.
   */
  state: z.enum(['open', 'closing', 'closed', 'opening']),
  /** The break ends by itself then; `null` = no break. */
  pausedUntil: z.string().nullable(),
});
export type PlatformShop = z.infer<typeof PlatformShopSchema>;
export const PlatformShopsResponseSchema = z.object({ data: z.object({ shops: z.array(PlatformShopSchema) }) });
export type PlatformShopsResponse = z.infer<typeof PlatformShopsResponseSchema>;

export const PlatformPauseSchema = z.enum(['half_hour', 'hour', 'until_morning', 'none']);
export type PlatformPause = z.infer<typeof PlatformPauseSchema>;
export const PlatformPauseRequestSchema = z.object({ pause: PlatformPauseSchema }).strict();
export type PlatformPauseRequest = z.infer<typeof PlatformPauseRequestSchema>;

/** One product of the menu the platform keeps for the shop. */
export const PlatformMenuProductSchema = z.object({
  externalProductId: z.string(),
  name: z.string(),
  section: z.string(),
  isOnSale: z.boolean(),
  /** Closed from here; `false` while closed = on the platform's own screen. */
  isClosedByUs: z.boolean(),
  /** Goes on sale again by itself then. */
  reopenAt: z.string().nullable(),
});
export type PlatformMenuProduct = z.infer<typeof PlatformMenuProductSchema>;
export const PlatformMenuResponseSchema = z.object({ data: z.object({ products: z.array(PlatformMenuProductSchema) }) });
export type PlatformMenuResponse = z.infer<typeof PlatformMenuResponseSchema>;

export const PlatformSaleSchema = z.enum(['on', 'off_until_morning', 'off']);
export type PlatformSale = z.infer<typeof PlatformSaleSchema>;
export const PlatformSaleRequestSchema = z.object({ externalProductId: z.string().regex(/^\d{1,20}$/), sale: PlatformSaleSchema }).strict();
export type PlatformSaleRequest = z.infer<typeof PlatformSaleRequestSchema>;

// === Personal data of one order (ADR-067 K9, PR-8) ===

export const PlatformContactsQuerySchema = z.object({ code: z.string().trim().min(1).max(255) }).strict();
export const PlatformContactSchema = z.object({
  id: z.string().uuid(),
  platform: DeliveryPlatformSchema,
  code: z.string(),
  placedAt: z.string().datetime(),
  saleTotalCents: z.number().int(),
  customerName: z.string().nullable(),
  /** The courier still needs the address. */
  isOpen: z.boolean(),
});
export type PlatformContact = z.infer<typeof PlatformContactSchema>;
export const PlatformContactsResponseSchema = z.object({ data: z.object({ orders: z.array(PlatformContactSchema) }) });
export type PlatformContactsResponse = z.infer<typeof PlatformContactsResponseSchema>;
