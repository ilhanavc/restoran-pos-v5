import { z } from 'zod';
import { OrderTypeSchema } from './order.js';
import { KITCHEN_STATION_KINDS } from './print-agent.js';

/**
 * ADR-004 Amendment 15 — kitchen tickets that could not be printed.
 *
 * An alert is not a table of its own (K2): it is a `print_jobs` row that is
 * `cancelled`, of a kitchen-station kind (K1), not yet acknowledged and
 * cancelled within the last 24 hours. These schemas are the user-JWT API
 * contract of `/print-alerts` (admin + cashier, K4).
 */

/** 409 — the job is not a cancelled kitchen-station ticket (K5). */
export const PRINT_ALERT_NOT_REPRINTABLE_ERROR_CODE = 'PRINT_ALERT_NOT_REPRINTABLE' as const;

/** 429 — per-user reprint quota (K4: 30 / minute). */
export const PRINT_ALERT_RATE_LIMITED_ERROR_CODE = 'PRINT_ALERT_RATE_LIMITED' as const;

/** Upper bound of both the list and an acknowledge batch (K4). */
export const PRINT_ALERT_MAX = 50;

/** Which ticket was lost: a normal kitchen round or one of the cancel tickets. */
export const PrintAlertVariantSchema = z.enum(['order', 'item-cancel', 'order-cancel']);
export type PrintAlertVariant = z.infer<typeof PrintAlertVariantSchema>;

/**
 * One alert row. Deliberately carries NO customer name/phone and NO ticket
 * bytes (K4, KVKK minimisation): the client never needs them.
 *
 * `reprintOf` is set when this lost job was itself a "Tekrar bas" copy — the
 * UI shows "printed again, failed again" so the user knows to tell the kitchen
 * verbally (K5).
 */
export const PrintAlertDtoSchema = z.object({
  jobId: z.string().uuid(),
  kind: z.enum(KITCHEN_STATION_KINDS),
  variant: PrintAlertVariantSchema,
  orderId: z.string().uuid().nullable(),
  orderNo: z.number().int().nullable(),
  orderType: OrderTypeSchema.nullable(),
  tableLabel: z.string().nullable(),
  areaLabel: z.string().nullable(),
  failedAt: z.string().datetime(),
  lastError: z.string().nullable(),
  reprintOf: z.string().uuid().nullable(),
  /**
   * `false` when the order was cancelled after this ordinary ticket was lost:
   * printing it now would cook a cancelled order (product owner, 2026-12-01).
   * Cancel tickets stay reprintable — losing one is what causes the waste.
   */
  reprintable: z.boolean(),
});
export type PrintAlertDto = z.infer<typeof PrintAlertDtoSchema>;

/** `GET /print-alerts` → newest first, at most {@link PRINT_ALERT_MAX}. */
export const PrintAlertListResponseSchema = z.object({
  data: z.object({ alerts: z.array(PrintAlertDtoSchema) }),
});
export type PrintAlertListResponse = z.infer<typeof PrintAlertListResponseSchema>;

/**
 * `POST /print-alerts/acknowledge` — closes ONLY the ids the client saw, so an
 * alert that arrived in between is not closed by accident (K4).
 */
export const PrintAlertAcknowledgeRequestSchema = z.object({
  jobIds: z.array(z.string().uuid()).min(1).max(PRINT_ALERT_MAX),
});
export type PrintAlertAcknowledgeRequest = z.infer<typeof PrintAlertAcknowledgeRequestSchema>;

/** Ids this call actually closed; empty on a repeated press (idempotent). */
export const PrintAlertAcknowledgeResponseSchema = z.object({
  data: z.object({ acknowledgedJobIds: z.array(z.string().uuid()) }),
});
export type PrintAlertAcknowledgeResponse = z.infer<typeof PrintAlertAcknowledgeResponseSchema>;

/**
 * `POST /print-alerts/:jobId/reprint` — `created: false` means an earlier
 * request already produced the copy and its id is returned (K5 idempotency).
 */
export const PrintAlertReprintResponseSchema = z.object({
  data: z.object({
    reprintJobId: z.string().uuid(),
    created: z.boolean(),
  }),
});
export type PrintAlertReprintResponse = z.infer<typeof PrintAlertReprintResponseSchema>;
