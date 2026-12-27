import { subscriptionDaysLeft, type SubscriptionStateInput } from '@restoran-pos/shared-domain';

/**
 * ADR-065 K5 — "last day" and "days left" in the business's own time zone.
 *
 * `platform_list_tenants()` does not return the zone, but every end is written as a
 * LOCAL MIDNIGHT of the business (`endOfLocalDate`, `endOfLocalDayPeriod`), so the
 * end itself tells the UTC offset. With it `subscriptionDaysLeft` counts as the
 * restaurant's banner does. It may differ by a day in three cases, in the display only
 * (new ends use the real zone): a clock change between now and the end, within an hour
 * of midnight; a zone changed after the end was stored; zones at -10:00 to -12:00, which
 * look like +14:00 to +12:00 from the end alone. Istanbul has none of them.
 */
const DAY_MIN = 24 * 60;
const DEFAULT_ZONE = 'Europe/Istanbul';

function zoneOfEnd(end: Date): string {
  const utcMinutes = end.getUTCHours() * 60 + end.getUTCMinutes();
  // Zones lie on quarter hours; anything else is not a midnight (hand-made row).
  if (end.getTime() % 60_000 !== 0 || utcMinutes % 15 !== 0) return DEFAULT_ZONE;
  // Midnight at 21:00Z = +03:00. Up to +14:00 counts as east of Greenwich.
  const east = (DAY_MIN - utcMinutes) % DAY_MIN;
  const offset = east <= 14 * 60 ? east : east - DAY_MIN;
  const abs = Math.abs(offset);
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${offset < 0 ? '-' : '+'}${two(Math.floor(abs / 60))}:${two(abs % 60)}`;
}

/** The last covered local day, `YYYY-MM-DD`. */
export function lastDayOf(end: Date | null): string | null {
  if (end === null) return null;
  return new Date(end.getTime() - 1).toLocaleDateString('en-CA', { timeZone: zoneOfEnd(end) });
}

export function daysLeftOf(state: SubscriptionStateInput, now: Date): number | null {
  const end = state.status === 'trial' ? state.trialEndsAt : state.paidUntil;
  return subscriptionDaysLeft(state, now, end === null ? DEFAULT_ZONE : zoneOfEnd(end));
}
