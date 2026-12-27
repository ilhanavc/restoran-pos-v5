import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CanceledError, isAxiosError } from 'axios';
import { format } from 'date-fns';
import {
  TenantExportListResponseSchema,
  type TenantExport,
  type TenantExportList,
} from '@restoran-pos/shared-types';
import { api } from '../../lib/api';
import { saveBlob } from '../../lib/saveBlob';
import { useAuthStore } from '../../store/auth';

/** Where the locked banner's link lands on the settings page. */
export const DATA_EXPORT_ANCHOR = 'verilerim';

/**
 * ADR-066 K3 — "Verilerimi indir" (admin only, also while the account is locked).
 *   GET  /account/exports           → { data: { exports, requestsLeft } }
 *   POST /account/exports           → 202, the file is made in the background
 *   POST /account/exports/:id/file  → the bytes
 * Both POSTs ask for the admin's own password (Amendment 2).
 */
const EXPORTS_KEY = ['account-exports'] as const;

/** How often a file in the making is asked for. */
const POLL_MS = 5_000;

/** The largest file is 200 MB (K3.11); the client's usual 15 seconds would cut it off. */
const DOWNLOAD_TIMEOUT_MS = 15 * 60_000;

export const isInTheMaking = (e: TenantExport): boolean =>
  e.status === 'queued' || e.status === 'running';

export function errorCodeOf(err: unknown): string | undefined {
  return isAxiosError(err)
    ? (err.response?.data as { error?: { code?: string } } | undefined)?.error?.code
    : undefined;
}

/** The server has no export directory: the whole feature stays hidden (Amendment 2). */
export const isExportUnavailable = (err: unknown): boolean =>
  errorCodeOf(err) === 'EXPORT_NOT_AVAILABLE';

export function useDataExports(options: { enabled?: boolean } = {}) {
  const isAdmin = useAuthStore((s) => s.user?.role === 'admin');
  return useQuery({
    queryKey: EXPORTS_KEY,
    queryFn: async (): Promise<TenantExportList> => {
      const res = await api.get<{ data: unknown }>('/account/exports');
      return TenantExportListResponseSchema.parse(res.data.data);
    },
    enabled: isAdmin && (options.enabled ?? true),
    // A ready file expires while the page stays open.
    refetchOnWindowFocus: true,
    refetchInterval: (query) => (query.state.data?.exports.some(isInTheMaking) ? POLL_MS : false),
  });
}

/**
 * Both mutations carry the password: `gcTime: 0` here and `reset()` in the dialog
 * keep it out of the mutation cache.
 */
export function useRequestExport() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (currentPassword: string): Promise<void> => {
      await api.post('/account/exports', { currentPassword });
    },
    gcTime: 0,
    // Also after an error: without an answer the request may still have been accepted.
    onSettled: () => queryClient.invalidateQueries({ queryKey: EXPORTS_KEY }),
  });
}

/** With `responseType: 'blob'` the error body is a blob too; its code would be lost. */
async function readBlobError(err: unknown): Promise<unknown> {
  if (isAxiosError(err) && err.response?.data instanceof Blob) {
    try {
      err.response.data = JSON.parse(await err.response.data.text());
    } catch {
      // Not our envelope (a proxy page): the general message is shown.
      err.response.data = undefined;
    }
  }
  return err;
}

export function useDownloadExport() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: {
      file: TenantExport;
      currentPassword: string;
      signal: AbortSignal;
    }): Promise<void> => {
      const askedBy = useAuthStore.getState().user?.id;
      try {
        const res = await api.post<Blob>(
          `/account/exports/${input.file.id}/file`,
          { currentPassword: input.currentPassword },
          { responseType: 'blob', timeout: DOWNLOAD_TIMEOUT_MS, signal: input.signal },
        );
        // Shared till: one person's file is not saved in the next person's session.
        if (useAuthStore.getState().user?.id !== askedBy) throw new CanceledError();
        saveBlob(res.data, `verilerim-${format(new Date(input.file.createdAt), 'yyyy-MM-dd')}.xlsx`);
      } catch (err) {
        throw await readBlobError(err);
      }
    },
    gcTime: 0,
    // A download that broke off has used up one of the five as well.
    onSettled: () => queryClient.invalidateQueries({ queryKey: EXPORTS_KEY }),
  });
}
