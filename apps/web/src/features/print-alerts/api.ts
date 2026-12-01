import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  PrintAlertAcknowledgeRequest,
  PrintAlertAcknowledgeResponse,
  PrintAlertDto,
  PrintAlertListResponse,
  PrintAlertReprintResponse,
} from '@restoran-pos/shared-types';
import { api } from '../../lib/api';
import { useSocketEvent } from '../../lib/socket';
import { useAuthStore } from '../../store/auth';

export const PRINT_ALERTS_KEY = ['printAlerts'] as const;

/**
 * ADR-004 Amd15 K7 — the event path alone is not trusted: the whole point is
 * to end silence, so a 60 s poll is the safety net under the realtime event.
 */
export const PRINT_ALERTS_POLL_MS = 60_000;

/** Roles that see the strip (K4 / product owner decision 1). */
function canSeePrintAlerts(role: string | undefined): boolean {
  return role === 'admin' || role === 'cashier';
}

/**
 * `GET /print-alerts` for admin/cashier. Refetches on `print_alerts.changed`
 * (invalidate-only, payload ignored — `tables.changed` pattern) and on socket
 * (re)connect, since an event missed while disconnected is never replayed
 * (DD MIM-8).
 */
export function usePrintAlerts() {
  const isAllowed = useAuthStore((s) => canSeePrintAlerts(s.user?.role));
  const queryClient = useQueryClient();

  const invalidate = (): void => {
    void queryClient.invalidateQueries({ queryKey: PRINT_ALERTS_KEY });
  };
  useSocketEvent('connect', invalidate);
  useSocketEvent('print_alerts.changed', invalidate);

  return useQuery({
    queryKey: PRINT_ALERTS_KEY,
    queryFn: async (): Promise<PrintAlertDto[]> => {
      const res = await api.get<PrintAlertListResponse>('/print-alerts');
      return res.data.data.alerts;
    },
    enabled: isAllowed,
    refetchInterval: PRINT_ALERTS_POLL_MS,
    refetchOnWindowFocus: true,
  });
}

/**
 * "Gördüm" — closes ONLY the ids the caller passes (the ones on screen), so an
 * alert that arrived in between stays open (K4).
 */
export function useAcknowledgePrintAlerts() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (jobIds: string[]): Promise<string[]> => {
      const body: PrintAlertAcknowledgeRequest = { jobIds };
      const res = await api.post<PrintAlertAcknowledgeResponse>('/print-alerts/acknowledge', body);
      return res.data.data.acknowledgedJobIds;
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: PRINT_ALERTS_KEY });
    },
  });
}

/** "Tekrar bas" — server-side idempotent (K5); the old row leaves the list. */
export function useReprintPrintAlert() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (jobId: string): Promise<PrintAlertReprintResponse['data']> => {
      const res = await api.post<PrintAlertReprintResponse>(
        `/print-alerts/${encodeURIComponent(jobId)}/reprint`,
      );
      return res.data.data;
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: PRINT_ALERTS_KEY });
    },
  });
}
