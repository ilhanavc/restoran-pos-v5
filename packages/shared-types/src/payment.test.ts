import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { PlannedPaymentTypeSchema } from './order.js';
import { PaymentCreateRequestSchema, PaymentTypeSchema, RefundCreateRequestSchema } from './payment.js';

/** ADR-067 K3 — `platform` can be read, but never asked for. */
describe('payment type "platform"', () => {
  const payment = (paymentType: string): unknown => ({
    orderId: randomUUID(),
    paymentType,
    paymentScope: 'full',
    amountCents: 1000,
    idempotencyKey: randomUUID(),
    operation: 'pay_and_close',
  });
  const refund = (refundType: string): unknown => ({
    amountCents: 100,
    refundType,
    reasonCode: 'other',
    idempotencyKey: randomUUID(),
  });

  it('is a stored type', () => {
    expect(PaymentTypeSchema.safeParse('platform').success).toBe(true);
  });

  it('is refused in a payment and the planned type of a takeaway; a refund may name it (ADR-067 PR-4b)', () => {
    // The server checks that a `platform` refund belongs to a `platform` payment.
    // The same bodies with `cash` pass, so only the type can be what is refused.
    expect(PaymentCreateRequestSchema.safeParse(payment('cash')).success).toBe(true);
    expect(PaymentCreateRequestSchema.safeParse(payment('platform')).success).toBe(false);
    expect(RefundCreateRequestSchema.safeParse(refund('cash')).success).toBe(true);
    expect(RefundCreateRequestSchema.safeParse(refund('platform')).success).toBe(true);
    expect(PlannedPaymentTypeSchema.safeParse('cash').success).toBe(true);
    expect(PlannedPaymentTypeSchema.safeParse('platform').success).toBe(false);
  });
});
