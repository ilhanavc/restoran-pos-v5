import { MutationCache, QueryClient } from '@tanstack/react-query';
import { Alert, InteractionManager } from 'react-native';
import i18n from 'i18next';
import { SubscriptionAlertGate } from './subscriptionAlert';

/**
 * ADR-053 K8.3 (PR-5b) — a write refused as SUBSCRIPTION_LOCKED / TRIAL_RATE_LIMITED
 * shows one native alert with the reason (throttled). Native `Alert`, not a
 * toast: toasts render behind RN Modals (sheets), the alert is above them.
 * The screen's own inline error still shows; this only explains why.
 */
const subscriptionAlertGate = new SubscriptionAlertGate();
const ALERT_PRESENT_DELAY_MS = 350;

const mutationCache = new MutationCache({
  onError: (error) => {
    const alert = subscriptionAlertGate.decide(error, Date.now());
    if (alert === null) return;
    // iOS may drop an Alert presented while an RN Modal (sheet) is still
    // animating (HCI review, PR-5b): wait for running interactions plus a short
    // beat before presenting.
    InteractionManager.runAfterInteractions(() => {
      setTimeout(() => {
        Alert.alert(i18n.t(alert.titleKey), i18n.t(alert.messageKey), [
          { text: i18n.t('subscription.ok') },
        ]);
      }, ALERT_PRESENT_DELAY_MS);
    });
  },
});

/**
 * Single app-wide TanStack Query client (ADR-026 K4).
 *
 * Server state (tables, areas, and — in later PRs — menu/orders) is owned by
 * TanStack Query, matching the web app (ADR-011). Module-level so there is
 * exactly one cache for the app's lifetime; `App.tsx` wires it into a
 * `QueryClientProvider`. Defaults are conservative for a hand-held POS: one
 * retry (a waiter on flaky restaurant Wi-Fi should see an error fast rather
 * than spin).
 */
export const queryClient = new QueryClient({
  mutationCache,
  defaultOptions: {
    queries: {
      retry: 1,
      // ADR-026 Amendment 1 K1 — foreground resync must not depend on the
      // socket 'connect' event alone: on AppState 'active' (focusManager,
      // network.ts) stale queries refetch. Menu queries carry a 5-min
      // staleTime, so returning to the foreground does not re-fetch them
      // needlessly. (Was `false` — "pull-to-refresh is enough" superseded.)
      refetchOnWindowFocus: true,
    },
    mutations: {
      // M10-A-02 — `onlineManager` (network.ts) offline'da varsayılan olarak
      // mutation'ı da 'pause' eder. Sipariş-kaydet/ödeme UX'i (offline'da hemen
      // dene → hata + idempotency-key #345 duplikasyonu önler) DEĞİŞMESİN diye
      // 'always': mutation'lar offline'da bile gönderilir. onlineManager yalnız
      // query refetch'ini offline-aware yapar (resync).
      networkMode: 'always',
    },
  },
});
