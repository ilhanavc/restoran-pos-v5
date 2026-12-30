import type { DeliveryPlatform, PlatformBoardRow } from '@restoran-pos/db';
import { shownMoney, type DeliveryOrderLine, type ShownMoney } from '@restoran-pos/shared-domain';
import {
  PlatformOrderReasonSchema,
  type PlatformOrderAlert,
  type PlatformOrderAlertKind,
  type WaitingPlatformOrder,
} from '@restoran-pos/shared-types';
import { allowedReasons } from './reasons.js';

/** ADR-067 K8, Amd2 — from a row to what the counter reads. No database, no clock but `now`. */
const AUTO_ACCEPTED_SHOWN_MS = 10 * 60_000;

/** Amd8 item 3 — the same numbers as on the slip. */
const moneyOf = (row: PlatformBoardRow): ShownMoney =>
  shownMoney(row.platform, { totalCents: row.saleTotalCents, discountCents: row.vendorDiscountCents, platformDiscountCents: row.platformDiscountCents });

export function toWaiting(row: PlatformBoardRow, waitsBecause: string | null): WaitingPlatformOrder {
  const platform = row.platform as DeliveryPlatform;
  const money = moneyOf(row);
  return {
    id: row.id,
    platform,
    code: row.externalCode,
    status: row.status as WaitingPlatformOrder['status'],
    isTest: row.isTest,
    deliveryMode: row.deliveryMode as WaitingPlatformOrder['deliveryMode'],
    receivedAt: row.receivedAt.toISOString(),
    expiresAt: row.expiresAt?.toISOString() ?? null,
    saleTotalCents: money.totalCents,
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
    discountCents: money.discountCents,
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

/** What somebody has to know about this order now, the most urgent first. */
export function alertKinds(row: PlatformBoardRow, now = Date.now()): PlatformOrderAlertKind[] {
  if (row.status !== 'accepted') {
    const kind = row.seen ? null : closedKind(row);
    return kind === null ? [] : [kind];
  }
  const cancelled = row.cancelRequestedAt !== null && !row.queuedNews.includes('verify_cancel');
  // "Gördüm" does not bring the courier back: only closing the package ends this one.
  if (cancelled && row.bill?.status === 'open') return ['cancelled_on_road'];
  if (row.seen) return [];
  const kinds: PlatformOrderAlertKind[] = [];
  if (cancelled && row.bill?.status === 'paid') kinds.push('cancelled_delivered');
  if (row.cancelledItems.length > 0) kinds.push('items_cancelled');
  if (row.failedNews.includes('cancel')) kinds.push('cancel_refused');
  if (row.failedNews.includes('verify_cancel')) kinds.push('cancel_unconfirmed');
  if (row.failedNews.some((k) => ['prepared', 'picked_up', 'delivered'].includes(k))) kinds.push('stage_failed');
  const isAuto = row.decidedSource === 'auto' && row.decidedAt !== null && now - row.decidedAt.getTime() < AUTO_ACCEPTED_SHOWN_MS;
  return kinds.length === 0 && isAuto ? ['auto_accepted'] : kinds;
}

function closedKind(row: PlatformBoardRow): PlatformOrderAlertKind | null {
  if (row.status === 'expired') return EXPIRED[row.reasonCode ?? ''] ?? 'accept_failed';
  if (row.status === 'rejected') return row.decidedSource === 'system' ? 'rejected_locked' : null;
  if (row.status === 'cancelled') {
    const ours = PlatformOrderReasonSchema.safeParse(row.reasonCode).success;
    return ours || row.bornClosed ? null : 'cancelled';
  }
  return null;
}

export function toAlert(row: PlatformBoardRow, [kind, ...also]: readonly [PlatformOrderAlertKind, ...PlatformOrderAlertKind[]]): PlatformOrderAlert {
  return {
    id: row.id,
    kind,
    platform: row.platform as DeliveryPlatform,
    code: row.externalCode,
    at: row.changedAt.toISOString(),
    saleTotalCents: moneyOf(row).totalCents,
    collectType: row.collectType as PlatformOrderAlert['collectType'],
    prepMinutes: row.prepMinutes,
    connectionId: row.connectionId,
    hadBill: row.bill !== null,
    cancelledItems: [...row.cancelledItems],
    also,
    version: row.version,
  };
}
