import { useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../lib/api';
import { useAuthStore } from '../../store/auth';
import { SUBSCRIPTION_LOCKED_EVENT } from '../../lib/subscription-events';

/**
 * ADR-053 K8.1 — `GET /subscription` (admin only).
 *   → { data: { subscription: SubscriptionSummary | null, support: SupportContact | null } }
 */
export interface SubscriptionSummary {
  status: 'trial' | 'active' | 'locked' | 'complimentary';
  trialEndsAt: string | null;
  paidUntil: string | null;
  lockPending: boolean;
  daysLeft: number | null;
  /** `YYYY-MM-DD`; set once a locked business was warned (ADR-066 K2.6). */
  dataDeletesOn: string | null;
}

export interface SupportContact {
  phone: string | null;
  email: string | null;
}

export interface SubscriptionState {
  subscription: SubscriptionSummary | null;
  support: SupportContact | null;
}

interface SubscriptionResponse {
  data: SubscriptionState;
}

export const SUBSCRIPTION_KEY = ['subscription'] as const;

/** ADR-053 K8.2 — the S2 answer: the trial banner shows in the last 3 days. */
export const TRIAL_BANNER_DAYS = 3;

export function useSubscription() {
  const isAdmin = useAuthStore((s) => s.user?.role === 'admin');
  const queryClient = useQueryClient();

  useEffect(() => {
    const refresh = (): void => {
      void queryClient.invalidateQueries({ queryKey: SUBSCRIPTION_KEY });
    };
    window.addEventListener(SUBSCRIPTION_LOCKED_EVENT, refresh);
    return () => window.removeEventListener(SUBSCRIPTION_LOCKED_EVENT, refresh);
  }, [queryClient]);

  return useQuery({
    queryKey: SUBSCRIPTION_KEY,
    queryFn: async (): Promise<SubscriptionState> => {
      const res = await api.get<SubscriptionResponse>('/subscription');
      return res.data.data;
    },
    enabled: isAdmin,
    // The state changes at most once a night (sweep) or by an operator unlock.
    staleTime: 5 * 60_000,
    refetchInterval: 15 * 60_000,
    refetchOnWindowFocus: true,
    retry: false,
  });
}

export type BannerKind = 'trialEnding' | 'lockTonight' | 'locked';

/** Which banner (if any) a subscription state calls for (ADR-053 K8.2). */
export function bannerKindFor(subscription: SubscriptionSummary | null | undefined): BannerKind | null {
  if (!subscription) return null;
  if (subscription.status === 'locked') return 'locked';
  if (subscription.status !== 'trial' && subscription.status !== 'active') return null;
  if (subscription.lockPending) return 'lockTonight';
  if (
    subscription.status === 'trial' &&
    subscription.daysLeft !== null &&
    subscription.daysLeft >= 1 &&
    subscription.daysLeft <= TRIAL_BANNER_DAYS
  ) {
    return 'trialEnding';
  }
  return null;
}
