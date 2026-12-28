import type { DeliveryPlatform, PlatformBoardRow } from '@restoran-pos/db';
import type { DeliveryOrderLine } from '@restoran-pos/shared-domain';
import {
  PlatformOrderReasonSchema,
  type PlatformOrderAlert,
  type PlatformOrderAlertKind,
  type WaitingPlatformOrder,
} from '@restoran-pos/shared-types';
import { allowedReasons } from './reasons.js';

/** ADR-067 K8, Amd2 — from a row to what the counter reads. No database, no clock but `now`. */
const AUTO_ACCEPTED_SHOWN_MS = 10 * 60_000;

export function toWaiting(row: PlatformBoardRow, waitsBecause: string | null): WaitingPlatformOrder {
  const platform = row.platform as DeliveryPlatform;
  return {
    id: row.id,
    platform,
    code: row.externalCode,
    status: row.status as WaitingPlatformOrder['status'],
    isTest: row.isTest,
    deliveryMode: row.deliveryMode as WaitingPlatformOrder['deliveryMode'],
    receivedAt: row.receivedAt.toISOString(),
    expiresAt: row.expiresAt?.toISOString() ?? null,
    saleTotalCents: row.saleTotalCents,
    collectCents: row.collectCents,
    collectType: row.collectType as WaitingPlatformOrder['collectType'],
    needsCollectType: row.collectCents > row.collectExtraCents && row.collectType === null,
    items: (row.items as DeliveryOrderLine[]).map((l) => ({
      kind: l.kind,
      name: l.name,
      quantity: l.quantity,
      totalCents: l.unitPriceCents * l.quantity,
      note: l.note,
      options: l.options.map(({ kind, name, quantity }) => ({ kind, name, quantity })),
    })),
    discountCents: row.vendorDiscountCents,
    flags: [...row.flags],
    customerName: row.customerName,
    customerPhone: row.customerPhone,
    address: row.address,
    directions: row.directions,
    note: row.note,
    waitsBecause,
    cancelBeingChecked: row.cancelRequestedAt !== null,
    rejectReasons: allowedReasons({ platform, deliveryMode: row.deliveryMode }, 'reject'),
  };
}

const EXPIRED: Readonly<Record<string, PlatformOrderAlertKind>> = {
  NO_ANSWER: 'no_answer',
  ACCEPT_FAILED: 'accept_failed',
  CANCEL_UNCHECKED: 'accept_failed',
  BILL_FAILED: 'bill_failed',
  REJECT_FAILED: 'reject_failed',
  HANDLED_ELSEWHERE: 'handled_elsewhere',
};

/** The ONE thing somebody has to know about this order now; `null` = nothing. */
export function alertKind(row: PlatformBoardRow, now = Date.now()): PlatformOrderAlertKind | null {
  if (row.status === 'accepted') {
    if (row.cancelRequestedAt !== null && !row.queuedNews.includes('verify_cancel')) {
      // "Gördüm" does not bring the courier back: only closing the package ends this one.
      if (row.bill?.status === 'open') return 'cancelled_on_road';
      if (row.bill?.status === 'paid') return row.seen ? null : 'cancelled_delivered';
    }
    if (row.failedNews.includes('verify_cancel')) return 'cancel_unconfirmed';
    if (row.failedNews.includes('cancel')) return 'cancel_refused';
    if (row.failedNews.length > 0) return 'stage_failed';
    const auto = row.decidedSource === 'auto' && row.decidedAt !== null && now - row.decidedAt.getTime() < AUTO_ACCEPTED_SHOWN_MS;
    return auto && !row.seen ? 'auto_accepted' : null;
  }
  if (row.seen) return null;
  if (row.status === 'expired') return EXPIRED[row.reasonCode ?? ''] ?? 'accept_failed';
  if (row.status === 'rejected') return row.decidedSource === 'system' ? 'rejected_locked' : null;
  if (row.status === 'cancelled') {
    const ours = PlatformOrderReasonSchema.safeParse(row.reasonCode).success;
    return ours || row.bornClosed ? null : 'cancelled';
  }
  return null;
}

export function toAlert(row: PlatformBoardRow, kind: PlatformOrderAlertKind): PlatformOrderAlert {
  return {
    id: row.id,
    kind,
    platform: row.platform as DeliveryPlatform,
    code: row.externalCode,
    at: row.changedAt.toISOString(),
    saleTotalCents: row.saleTotalCents,
    collectType: row.collectType as PlatformOrderAlert['collectType'],
    prepMinutes: row.prepMinutes,
    connectionId: row.connectionId,
    hadBill: row.bill !== null,
  };
}
