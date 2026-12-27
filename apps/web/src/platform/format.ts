/** One zone for the whole list; the server sends last days already as local dates. */
const TIME_ZONE = 'Europe/Istanbul';

const dayFormat = new Intl.DateTimeFormat('tr-TR', {
  timeZone: TIME_ZONE,
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
});
const longFormat = new Intl.DateTimeFormat('tr-TR', { timeZone: 'UTC', day: 'numeric', month: 'long', year: 'numeric' });
const amountFormat = new Intl.NumberFormat('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const timeFormat = new Intl.DateTimeFormat('tr-TR', {
  timeZone: TIME_ZONE,
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

/** `2027-01-26` → `26.01.2027`; no Date, so no zone can move the day. */
export function formatLocalDate(date: string): string {
  return date.split('-').reverse().join('.');
}
/** `2027-01-26` → `26 Ocak 2027`. */
export function formatLongDate(date: string): string {
  return longFormat.format(new Date(`${date}T00:00:00Z`));
}
/** Kuruş → `1.500,00`; the currency comes with the text around it. */
export function formatAmount(cents: number): string {
  return amountFormat.format(cents / 100);
}
/** Instant → `26.01.2027`. */
export function formatDay(instant: string): string {
  return dayFormat.format(new Date(instant));
}
/** Instant → `14:05`. */
export function formatTime(instant: string | number): string {
  return timeFormat.format(new Date(instant));
}
