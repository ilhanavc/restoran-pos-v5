import {
  insertPlatformOrder,
  type DeliveryConnection,
  type PlatformOrderInsert,
} from '@restoran-pos/db';
import type { NormalizedDeliveryOrder } from '@restoran-pos/shared-domain';
import type { DB } from '@restoran-pos/db';
import type { Transaction } from 'kysely';

/** ADR-067 K1 — an incoming order waits in `platform_orders`; no bill, no slip, no report. */
export function storeOrder(
  trx: Transaction<DB>,
  connection: DeliveryConnection,
  order: NormalizedDeliveryOrder,
  extra: { callbackUrls: PlatformOrderInsert['callbackUrls']; cancelledReason: string | null },
): Promise<{ id: string; created: boolean }> {
  return insertPlatformOrder(trx, {
    ...order,
    tenantId: connection.tenantId,
    connectionId: connection.connectionId,
    // K12.3 — either one is enough: nothing of it may be cooked or sold.
    isTest: order.isTest || connection.status === 'test',
    items: order.lines,
    ...extra,
  });
}

export const CALLBACK_FIELDS = {
  accepted: 'orderAcceptedUrl',
  rejected: 'orderRejectedUrl',
  pickedUp: 'orderPickedUpUrl',
  prepared: 'orderPreparedUrl',
} as const;

/** K6.4 — our key is sent there. Checked here and again before every request (PR-4). */
export function isAllowedCallback(value: string, hosts: readonly string[]): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return url.protocol === 'https:' && url.port === '' && url.username === '' && url.password === '' && hosts.includes(url.hostname);
}

/** The addresses we may use, and the names of those we may not. */
export function pickCallbacks(
  urls: Partial<Record<(typeof CALLBACK_FIELDS)[keyof typeof CALLBACK_FIELDS], string | null | undefined>> | null | undefined,
  hosts: readonly string[],
): { allowed: Record<string, string>; refused: string[] } {
  const allowed: Record<string, string> = {};
  const refused: string[] = [];
  for (const [name, field] of Object.entries(CALLBACK_FIELDS)) {
    const value = urls?.[field];
    if (value === null || value === undefined || value === '') continue;
    if (isAllowedCallback(value, hosts)) allowed[name] = value;
    else refused.push(field);
  }
  return { allowed, refused };
}
