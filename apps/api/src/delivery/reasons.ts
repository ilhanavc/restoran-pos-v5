import type { DeliveryPlatform } from '@restoran-pos/db';
import { PlatformOrderReasonSchema, type PlatformOrderReason } from '@restoran-pos/shared-types';

/**
 * ADR-067 Amd1 item 7 — our reasons in the words of the platforms (documentation read
 * 2026-12-28). What is missing here is refused by the platform at that moment, so we do not
 * offer it: Yemeksepeti, for one, takes no "ürün yok" once an order has been accepted.
 */
type Phase = 'reject' | 'cancel';
interface Entry {
  code: string;
  /** Only where the restaurant's own courier delivers. */
  own?: true;
}
type Table = Partial<Record<PlatformOrderReason, Entry>>;

const TRENDYOL_GO: Table = {
  item_unavailable: { code: '621' },
  closed: { code: '622' },
  cannot_prepare: { code: '623' },
  too_busy: { code: '624', own: true },
  no_courier: { code: '624', own: true },
  out_of_area: { code: '626', own: true },
  order_mixup: { code: '627' },
};

const TABLES: Readonly<Record<DeliveryPlatform, Readonly<Record<Phase, Table>>>> = {
  trendyol_go: { reject: TRENDYOL_GO, cancel: TRENDYOL_GO },
  yemeksepeti: {
    reject: {
      item_unavailable: { code: 'ITEM_UNAVAILABLE' },
      closed: { code: 'CLOSED' },
      too_busy: { code: 'TOO_BUSY' },
      menu_problem: { code: 'MENU_ACCOUNT_SETTINGS' },
      no_courier: { code: 'NO_COURIER', own: true },
      out_of_area: { code: 'OUTSIDE_DELIVERY_AREA', own: true },
      bad_address: { code: 'ADDRESS_INCOMPLETE_MISSTATED', own: true },
      bad_weather: { code: 'BAD_WEATHER', own: true },
    },
    cancel: {
      bad_weather: { code: 'BAD_WEATHER', own: true },
      card_reader_broken: { code: 'CARD_READER_NOT_AVAILABLE', own: true },
      late: { code: 'LATE_DELIVERY', own: true },
    },
  },
};

/** What the screen offers; `card_reader_broken` makes sense only where a card was to be used. */
export function allowedReasons(order: { platform: DeliveryPlatform; deliveryMode: string }, phase: Phase): PlatformOrderReason[] {
  return PlatformOrderReasonSchema.options.filter((reason) => platformReason(order, phase, reason) !== null);
}

/** `null` = this platform does not take this reason now. */
export function platformReason(
  order: { platform: DeliveryPlatform; deliveryMode: string },
  phase: Phase,
  reason: string | null,
): string | null {
  const entry = reason === null ? undefined : TABLES[order.platform][phase][reason as PlatformOrderReason];
  return entry === undefined || (entry.own === true && order.deliveryMode !== 'vendor') ? null : entry.code;
}
