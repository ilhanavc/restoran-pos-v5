import type { PlatformTenant } from '@restoran-pos/shared-types';

/** Pure rules of the business list (ADR-065 K5): search, order, what needs attention. */

export type SortColumn = 'name' | 'status' | 'daysLeft' | 'lastDay' | 'createdAt' | 'lockedAt';
export interface Sort {
  readonly column: SortColumn;
  readonly descending: boolean;
}
/** Locked accounts first (their time is over), then whose time runs out soonest. */
export const DEFAULT_SORT: Sort = { column: 'daysLeft', descending: false };

const SOON_DAYS = 7;

/** The end that applies to the current state; null = none (free account, no subscription). */
export function periodOf(tenant: PlatformTenant): { kind: 'trial' | 'paid'; lastDay: string } | null {
  const isPaid =
    tenant.status === 'active' || (tenant.status === 'locked' && tenant.lockReason === 'paid_period_expired');
  const isTrial = tenant.status === 'trial' || (tenant.status === 'locked' && !isPaid);
  const lastDay = isPaid ? tenant.paidLastDay : isTrial ? tenant.trialLastDay : null;
  return lastDay === null ? null : { kind: isPaid ? 'paid' : 'trial', lastDay };
}

/** `daysLeft` counts today: 1 = last day, 0 = over but not locked yet. */
export function urgencyOf(tenant: PlatformTenant): 'ended' | 'today' | 'soon' | null {
  const days = tenant.daysLeft;
  if (days === null || days > SOON_DAYS) return null;
  if (days === 0) return 'ended';
  return days === 1 ? 'today' : 'soon';
}

/** Locked first (they may be waiting to pay), free accounts last. */
const STATUS_RANK = { locked: 0, trial: 1, active: 2, none: 3, complimentary: 4 } as const;
const rankOf = (tenant: PlatformTenant): number => STATUS_RANK[tenant.status ?? 'none'];

const SORT_KEY: Record<SortColumn, (tenant: PlatformTenant) => string | number | null> = {
  name: (tenant) => tenant.name,
  status: rankOf,
  daysLeft: (tenant) => (tenant.status === 'locked' ? -1 : tenant.daysLeft),
  lastDay: (tenant) => periodOf(tenant)?.lastDay ?? null,
  createdAt: (tenant) => tenant.createdAt,
  lockedAt: (tenant) => tenant.lockedAt,
};

function compare(a: string | number, b: string | number): number {
  return typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b), 'tr');
}

export function sortTenants(tenants: readonly PlatformTenant[], sort: Sort): PlatformTenant[] {
  const keyOf = SORT_KEY[sort.column];
  return [...tenants].sort((a, b) => {
    const [x, y] = [keyOf(a), keyOf(b)];
    // Rows without a value stay at the end in both directions.
    if (x === null || y === null) {
      if (x !== y) return x === null ? 1 : -1;
    } else {
      const order = compare(x, y);
      if (order !== 0) return sort.descending ? -order : order;
    }
    return rankOf(a) - rankOf(b) || a.name.localeCompare(b.name, 'tr');
  });
}

/** Turkish lower case; "ı" and "i" count as one, since codes are written without "ı". */
const fold = (text: string): string => text.toLocaleLowerCase('tr').replace(/ı/g, 'i');

export function searchTenants(tenants: readonly PlatformTenant[], term: string): PlatformTenant[] {
  const wanted = fold(term.trim());
  return tenants.filter((tenant) => fold(tenant.name).includes(wanted) || fold(tenant.slug).includes(wanted));
}
