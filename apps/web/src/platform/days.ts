/**
 * Calendar days as `YYYY-MM-DD` texts, the form the server sends and takes. Counted in
 * UTC, so no clock change can add or lose a day. Only `istanbulDay` knows a zone: the
 * list does not carry a business's own zone, and the server decides with the real one.
 */
const DAY_MS = 86_400_000;
const istanbul = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Istanbul' });

const toMs = (day: string): number => Date.parse(`${day}T00:00:00Z`);
const toDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** The calendar day in Istanbul at this instant (at 22:00Z it is already tomorrow there). */
export function istanbulDay(instant: Date | string): string {
  return istanbul.format(new Date(instant));
}
/** false for an empty date field and for days that do not exist. */
export function isDay(text: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(text) && !Number.isNaN(toMs(text)) && toDay(toMs(text)) === text;
}
export function addDays(day: string, count: number): string {
  return toDay(toMs(day) + count * DAY_MS);
}
/** Whole days from `from` to `to`. */
export function daysBetween(from: string, to: string): number {
  return Math.round((toMs(to) - toMs(from)) / DAY_MS);
}
/** Same day next month; the last day of that month when it is shorter (31 Jan → 28 Feb). */
export function addMonth(day: string): string {
  const [year = 0, month = 0, date = 0] = day.split('-').map(Number);
  const lastOfNext = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return toDay(Date.UTC(year, month, Math.min(date, lastOfNext)));
}
