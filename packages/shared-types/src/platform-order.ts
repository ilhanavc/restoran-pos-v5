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
