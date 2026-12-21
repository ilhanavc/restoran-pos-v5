import { useEffect, useState } from 'react';
import { AppState } from 'react-native';

import { toDateKey } from './dateKey';

const CHECK_INTERVAL_MS = 60_000;

/**
 * Today's local date key; changes when the calendar day changes (audit N-134).
 * Checked once a minute and when the app returns to the foreground (timers are
 * paused in the background). Setting the same key does not re-render.
 */
export function useTodayKey(): string {
  const [todayKey, setTodayKey] = useState(() => toDateKey(new Date()));

  useEffect(() => {
    const check = (): void => setTodayKey(toDateKey(new Date()));
    const timer = setInterval(check, CHECK_INTERVAL_MS);
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') check();
    });
    return () => {
      clearInterval(timer);
      subscription.remove();
    };
  }, []);

  return todayKey;
}
