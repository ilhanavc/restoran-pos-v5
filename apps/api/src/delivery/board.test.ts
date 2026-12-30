import { describe, expect, it } from 'vitest';
import type { PlatformBoardRow } from '@restoran-pos/db';
import { alertKinds, toWaiting } from './board.js';

const NOW = new Date('2026-12-28T12:00:00Z');
const row = (over: Partial<PlatformBoardRow>): PlatformBoardRow => ({
  id: 'o', connectionId: 'c', platform: 'yemeksepeti', externalCode: '42', status: 'pending', isTest: false, deliveryMode: 'vendor',
  receivedAt: NOW, changedAt: NOW, expiresAt: null, saleTotalCents: 10000, vendorDiscountCents: 0, platformDiscountCents: 0, collectCents: 0, collectExtraCents: 0, collectType: null,
  flags: [], items: [], customerName: null, customerPhone: null, address: null, directions: null, note: null, prepMinutes: 30, decidedAt: null,
  decidedSource: null, reasonCode: null, cancelRequestedAt: null, cancelledItems: [], seen: false, version: 'v', bornClosed: false, bill: null, failedNews: [], queuedNews: [], ...over,
});
const open = { status: 'open', stage: 'out_for_delivery' };
const GONE = [{ name: 'Ayran', quantity: 1 }];

describe('what the counter has to know (ADR-067 Amd2)', () => {
  it.each<[string, Partial<PlatformBoardRow>, string | null]>([
    ['nobody answered', { status: 'expired', reasonCode: 'NO_ANSWER' }, 'no_answer'],
    ['our yes did not arrive', { status: 'expired', reasonCode: 'ACCEPT_FAILED' }, 'accept_failed'],
    ['a reason we do not know yet is not silent', { status: 'expired', reasonCode: 'SOMETHING_NEW' }, 'accept_failed'],
    ['accepted there, no bill here', { status: 'expired', reasonCode: 'BILL_FAILED' }, 'bill_failed'],
    ['taken on the tablet, also at first sight', { status: 'expired', reasonCode: 'HANDLED_ELSEWHERE', bornClosed: true }, 'handled_elsewhere'],
    ['rejected by a person', { status: 'rejected', decidedSource: 'user', reasonCode: 'closed' }, null],
    ['rejected because the business is locked', { status: 'rejected', decidedSource: 'system', reasonCode: 'closed' }, 'rejected_locked'],
    ['cancelled by the platform', { status: 'cancelled', reasonCode: 'TGO_604' }, 'cancelled'],
    ['cancelled by us', { status: 'cancelled', reasonCode: 'late' }, null],
    ['cancelled before we ever saw it', { status: 'cancelled', reasonCode: 'TGO_604', bornClosed: true }, null],
    ['seen', { status: 'cancelled', reasonCode: 'TGO_604', seen: true }, null],
    ['on the road and cancelled', { status: 'accepted', cancelRequestedAt: NOW, bill: open }, 'cancelled_on_road'],
    ['the same after "Gördüm": the courier is still out', { status: 'accepted', cancelRequestedAt: NOW, bill: open, seen: true }, 'cancelled_on_road'],
    ['still being checked with the platform', { status: 'accepted', cancelRequestedAt: NOW, bill: open, queuedNews: ['verify_cancel'] }, null],
    ['delivered and cancelled', { status: 'accepted', cancelRequestedAt: NOW, bill: { status: 'paid', stage: 'delivered' } }, 'cancelled_delivered'],
    ['a cancellation that was not true', { status: 'accepted', bill: open, failedNews: ['verify_cancel'] }, 'cancel_unconfirmed'],
    ['our cancellation refused', { status: 'accepted', bill: open, failedNews: ['cancel'] }, 'cancel_refused'],
    ['"on its way" not delivered', { status: 'accepted', bill: open, failedNews: ['picked_up'] }, 'stage_failed'],
    ['accepted automatically just now', { status: 'accepted', decidedSource: 'auto', decidedAt: new Date(NOW.getTime() - 60_000), bill: open }, 'auto_accepted'],
    ['accepted automatically a while ago', { status: 'accepted', decidedSource: 'auto', decidedAt: new Date(NOW.getTime() - 11 * 60_000), bill: open }, null],
    ['a product cancelled on their screen', { status: 'accepted', bill: open, cancelledItems: GONE }, 'items_cancelled'],
    ['the same, delivered by now: the money differs all the same', { status: 'accepted', bill: { status: 'paid', stage: 'delivered' }, cancelledItems: GONE }, 'items_cancelled'],
    ['the same, seen', { status: 'accepted', bill: open, cancelledItems: GONE, seen: true }, null],
    ['an ordinary accepted order', { status: 'accepted', decidedSource: 'user', decidedAt: NOW, bill: open }, null],
  ])('%s', (_n, over, expected) => {
    expect(alertKinds(row(over), NOW.getTime())).toEqual(expected === null ? [] : [expected]);
  });

  it('two messages given up: both are said, the urgent one first', () => {
    expect(alertKinds(row({ status: 'accepted', bill: open, failedNews: ['cancel', 'picked_up'] }))).toEqual(['cancel_refused', 'stage_failed']);
  });

  it('asks how the door is paid only when there is money at the door that nobody explained', () => {
    const needs = (over: Partial<PlatformBoardRow>): boolean => toWaiting(row(over), null).needsCollectType;
    expect(needs({ collectCents: 10000 })).toBe(true);
    expect(needs({ collectCents: 10000, collectType: 'cash' })).toBe(false);
    expect(needs({ collectCents: 500, collectExtraCents: 500 })).toBe(false); // only a tip
    expect(needs({})).toBe(false);
  });

  it('offers only the reasons this platform takes', () => {
    expect(toWaiting(row({}), null).rejectReasons).toContain('bad_address');
    expect(toWaiting(row({ deliveryMode: 'platform' }), null).rejectReasons).toEqual(['item_unavailable', 'closed', 'too_busy', 'menu_problem']);
  });
});
