/** ADR-067 Amd10 — the opening hours a platform keeps for a shop, as Trendyol Go writes them. */
export interface WorkingHour {
  /** `MONDAY` … `SUNDAY` */
  dayOfWeek: string;
  /** `HH:mm:ss`, local time of the platform. */
  openingTime: string;
  closingTime: string;
}

const DAYS = ['SUNDAY', 'MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY'];
const DAY = 24 * 60;

const minutesOf = (text: string): number => {
  const found = /^(\d{2}):(\d{2})(?::\d{2})?$/.exec(text);
  const [hours, minutes] = [Number(found?.[1]), Number(found?.[2])];
  if (found === null || hours > 24 || minutes > 59) throw new RangeError('working hours: time');
  return hours * 60 + minutes;
};

/** Both platforms work on Turkish time, whatever the clock of the server says. */
function istanbul(at: Date): { day: number; minute: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Europe/Istanbul', weekday: 'long', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(at);
  const of = (type: string): string => parts.find((p) => p.type === type)?.value ?? '';
  return { day: DAYS.indexOf(of('weekday').toUpperCase()), minute: Number(of('hour')) * 60 + Number(of('minute')) };
}

/**
 * Is the shop meant to be open now? A night is two entries there (`23:59:00` stands for
 * midnight), but one that ends before it begins is read as going on into the next day. Throws
 * on hours it cannot read: "closed" would be a guess.
 */
export function isWorkingTime(hours: readonly WorkingHour[], at: Date): boolean {
  const { day, minute } = istanbul(at);
  return hours.some((h) => {
    const on = DAYS.indexOf(h.dayOfWeek);
    if (on < 0) throw new RangeError('working hours: day');
    const from = minutesOf(h.openingTime);
    const end = minutesOf(h.closingTime);
    const until = end === 0 || end === DAY - 1 ? DAY : end;
    if (until > from) return day === on && minute >= from && minute < until;
    return (day === on && minute >= from) || (day === (on + 1) % 7 && minute < until);
  });
}

/** ADR-067 Amd11 — "only for today" ends then: after the last guest, before the first. */
const MORNING = 5 * 60;

/** The next 05:00 in Istanbul after `at`. The clocks there are not changed in summer. */
export function nextMorning(at: Date): Date {
  const { minute } = istanbul(at);
  const left = minute < MORNING ? MORNING - minute : DAY - minute + MORNING;
  return new Date((Math.floor(at.getTime() / 60_000) + left) * 60_000);
}
