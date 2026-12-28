const QUARTER_MS = 15 * 60_000;
const MAX_KEYS = 1_000;

/**
 * An outage or a flood of invented orders says the same thing over and over: a few alarms
 * per business and reason in a quarter of an hour, the rest is in the log.
 */
export function createAlarmBudget(alarm: (err: Error) => unknown, perQuarter = 3): (key: string, message: string) => void {
  let quarter = 0;
  let spent = new Map<string, number>();
  return (key, message) => {
    const now = Math.floor(Date.now() / QUARTER_MS);
    if (now !== quarter || spent.size >= MAX_KEYS) {
      quarter = now;
      spent = new Map();
    }
    const id = `${key}|${message}`;
    const count = spent.get(id) ?? 0;
    if (count >= perQuarter) return;
    spent.set(id, count + 1);
    alarm(new Error(message));
  };
}
