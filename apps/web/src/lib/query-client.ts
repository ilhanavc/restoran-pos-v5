import { QueryClient } from '@tanstack/react-query';
import { useAuthStore } from '../store/auth';

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: { retry: false, staleTime: 30_000, refetchOnWindowFocus: false },
    mutations: { retry: false },
  },
});

/**
 * Audit N-34 — on a shared till the next user must not see the previous user's
 * cached data: the cache is emptied as soon as a session ends or changes hands.
 */
useAuthStore.subscribe((state, previous) => {
  if (previous.user !== null && previous.user.id !== state.user?.id) {
    queryClient.clear();
  }
});
