import { isAxiosError } from 'axios';
import { useMutation, useQuery, useQueryClient, type UseMutationResult } from '@tanstack/react-query';
import type {
  PlatformConnection,
  PlatformConnectionUpdateRequest,
  PlatformConnectionsResponse,
  PlatformContact,
  PlatformContactsResponse,
  PlatformMenuProduct,
  PlatformMenuResponse,
  PlatformCredentialsRequest,
  PlatformOrderAcceptRequest,
  PlatformOrderAcknowledgeRequest,
  PlatformOrderBoard,
  PlatformOrderBoardResponse,
  PlatformOrderReason,
  PlatformPause,
  PlatformProduct,
  PlatformProductLinkRequest,
  PlatformProductsResponse,
  PlatformSaleRequest,
  PlatformShop,
  PlatformShopsResponse,
  TrendyolGoConnectRequest,
  TrendyolGoConnectResponse,
} from '@restoran-pos/shared-types';
import { api } from '../../lib/api';
import { useSocketEvent } from '../../lib/socket';
import { useAuthStore } from '../../store/auth';

export const PLATFORM_ORDERS_KEY = ['platformOrders'] as const;
export const PLATFORM_CONNECTIONS_KEY = ['platformConnections'] as const;

/** An order costs the restaurant its place on the platform when it is missed → never the event alone. */
export const PLATFORM_ORDERS_POLL_MS = 10_000;

export interface Board extends PlatformOrderBoard {
  /** Server time minus the clock of this computer: a wrong clock must not hide a minute. */
  skewMs: number;
}

/**
 * ADR-067 Amd2 — orders waiting for a decision, and warnings. `null` = this server has no
 * delivery platforms (404): asked once, then never again. Nothing is polled while the
 * restaurant has no shop switched on.
 */
export function usePlatformBoard() {
  const isAllowed = useAuthStore((s) => s.user?.role === 'admin' || s.user?.role === 'cashier');
  const queryClient = useQueryClient();
  const refresh = (): void => {
    if (queryClient.getQueryData(PLATFORM_ORDERS_KEY) === null) return;
    void queryClient.invalidateQueries({ queryKey: PLATFORM_ORDERS_KEY });
  };
  useSocketEvent('connect', refresh);
  useSocketEvent('platform_orders.changed', refresh);

  const query = useQuery({
    queryKey: PLATFORM_ORDERS_KEY,
    queryFn: async (): Promise<Board | null> => {
      try {
        const { data } = (await api.get<PlatformOrderBoardResponse>('/platform-orders')).data;
        // A server of before Amd10 (after a rollback) does not send the last list.
        return { ...data, closedShops: (data.closedShops as PlatformOrderBoard['closedShops'] | undefined) ?? [], skewMs: new Date(data.asOf).getTime() - Date.now() };
      } catch (err) {
        if (isAxiosError(err) && err.response?.status === 404) return null;
        throw err;
      }
    },
    enabled: isAllowed,
    staleTime: (query) => (query.state.data === null ? Infinity : 0),
    // Stops only when it is known that nothing can come. A first reading that failed is not that.
    refetchInterval: (query) => {
      const { data } = query.state;
      const isQuiet = data === null || (data !== undefined && !data.connected && data.waiting.length === 0 && data.closedShops.length === 0);
      return isQuiet ? false : PLATFORM_ORDERS_POLL_MS;
    },
    // The till is often behind another window; that is when the sound matters.
    refetchIntervalInBackground: true,
    refetchOnWindowFocus: true,
  });
  // `enabled` stops the asking, not the showing: a role can be taken away while the page is open.
  return { data: isAllowed ? query.data : undefined };
}

function useBoardMutation<T>(run: (input: T) => Promise<unknown>): UseMutationResult<unknown, unknown, T> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: run,
    onSettled: () => queryClient.invalidateQueries({ queryKey: PLATFORM_ORDERS_KEY }),
  });
}

const path = (id: string, act: string): string => `/platform-orders/${encodeURIComponent(id)}/${act}`;

export const useAcceptPlatformOrder = () =>
  useBoardMutation(({ id, ...body }: PlatformOrderAcceptRequest & { id: string }) => api.post(path(id, 'accept'), body));
export const useRejectPlatformOrder = () =>
  useBoardMutation(({ id, reason }: { id: string; reason: PlatformOrderReason }) => api.post(path(id, 'reject'), { reason }));
export const useCancelPlatformOrder = () =>
  useBoardMutation(({ id, reason }: { id: string; reason: PlatformOrderReason }) => api.post(path(id, 'cancel'), { reason }));
export const useClosePlatformOrderOnRoad = () => useBoardMutation((id: string) => api.post(path(id, 'close-on-road')));
export const useAcknowledgePlatformOrders = () =>
  useBoardMutation((seen: PlatformOrderAcknowledgeRequest['seen']) => api.post('/platform-orders/acknowledge', { seen }));
export const useStopAutoAccept = () =>
  useBoardMutation((connectionId: string) => api.post(`/platform-connections/${encodeURIComponent(connectionId)}/stop-auto-accept`));

// === Settings (admin) ===

export function usePlatformConnections() {
  return useQuery({
    queryKey: PLATFORM_CONNECTIONS_KEY,
    queryFn: async (): Promise<PlatformConnectionsResponse['data']> =>
      (await api.get<PlatformConnectionsResponse>('/platform-connections')).data.data,
  });
}

function useConnectionMutation<T, R>(run: (input: T) => Promise<R>): UseMutationResult<R, unknown, T> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: run,
    // What was sent may hold a key: not kept after the form is gone.
    gcTime: 0,
    onSettled: async () => {
      await queryClient.invalidateQueries({ queryKey: PLATFORM_CONNECTIONS_KEY });
      void queryClient.invalidateQueries({ queryKey: PLATFORM_ORDERS_KEY });
    },
  });
}

type ConnectionEnvelope = { data: { connection: PlatformConnection } };

export const useConnectTrendyolGo = () =>
  useConnectionMutation(async (body: TrendyolGoConnectRequest) => (await api.post<TrendyolGoConnectResponse>('/platform-connections/trendyol-go', body)).data.data);
export const useConnectYemeksepeti = () =>
  useConnectionMutation(async (vendorId: string) => (await api.post<ConnectionEnvelope>('/platform-connections/yemeksepeti', { vendorId })).data.data.connection);
export const useUpdateConnection = () =>
  useConnectionMutation(async ({ id, ...body }: PlatformConnectionUpdateRequest & { id: string }) =>
    (await api.patch<ConnectionEnvelope>(`/platform-connections/${encodeURIComponent(id)}`, body)).data.data.connection);
export const useChangeCredentials = () =>
  useConnectionMutation(async ({ id, ...body }: PlatformCredentialsRequest & { id: string }) =>
    (await api.put<ConnectionEnvelope>(`/platform-connections/${encodeURIComponent(id)}/credentials`, body)).data.data.connection);

const productsKey = (connectionId: string) => [...PLATFORM_CONNECTIONS_KEY, connectionId, 'products'] as const;
export function usePlatformProducts(connectionId: string) {
  return useQuery({
    queryKey: productsKey(connectionId),
    queryFn: async (): Promise<PlatformProduct[]> =>
      (await api.get<PlatformProductsResponse>(`/platform-connections/${encodeURIComponent(connectionId)}/products`)).data.data.products,
  });
}
export function useLinkPlatformProduct(connectionId: string): UseMutationResult<unknown, unknown, PlatformProductLinkRequest> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: PlatformProductLinkRequest) => api.put(`/platform-connections/${encodeURIComponent(connectionId)}/product-link`, body),
    onSettled: () => queryClient.invalidateQueries({ queryKey: productsKey(connectionId) }),
  });
}

/** Names of guests: not kept in the cache, gone with the page. */
export const useFindPlatformContacts = (): UseMutationResult<PlatformContact[], unknown, string> =>
  useMutation({
    mutationFn: async (code: string) => (await api.get<PlatformContactsResponse>('/platform-orders/contacts', { params: { code } })).data.data.orders,
    gcTime: 0,
  });
export const useErasePlatformContact = () => useBoardMutation((id: string) => api.post(path(id, 'erase-contact')));

// === On sale or not (Amd11; admin and cashier) ===
const PLATFORM_SHOPS_KEY = [...PLATFORM_ORDERS_KEY, 'shops'] as const;
const menuKey = (connectionId: string) => ['platformMenu', connectionId] as const;

/** Read again with the board, whose key it shares: both change when a shop closes or opens. */
export function usePlatformShops() {
  return useQuery({
    queryKey: PLATFORM_SHOPS_KEY,
    queryFn: async (): Promise<PlatformShop[]> => (await api.get<PlatformShopsResponse>('/platform-connections/shops')).data.data.shops,
    refetchInterval: PLATFORM_ORDERS_POLL_MS,
  });
}

export function usePlatformMenu(connectionId: string) {
  return useQuery({
    queryKey: menuKey(connectionId),
    queryFn: async (): Promise<PlatformMenuProduct[]> =>
      (await api.get<PlatformMenuResponse>(`/platform-connections/${encodeURIComponent(connectionId)}/menu`)).data.data.products,
    // Somebody may have changed it on the platform's own screen.
    staleTime: 0,
    refetchOnWindowFocus: true,
  });
}

/** Settles when the list has been read again: until then nobody knows what is on sale. */
export function useSetPlatformSale(connectionId: string): UseMutationResult<unknown, unknown, PlatformSaleRequest> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: PlatformSaleRequest) => api.put(`/platform-connections/${encodeURIComponent(connectionId)}/sale`, body),
    onSettled: () => queryClient.invalidateQueries({ queryKey: menuKey(connectionId) }),
  });
}

export function usePausePlatformShop(connectionId: string): UseMutationResult<PlatformShop, unknown, PlatformPause> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (pause: PlatformPause) =>
      (await api.put<{ data: { shop: PlatformShop } }>(`/platform-connections/${encodeURIComponent(connectionId)}/pause`, { pause })).data.data.shop,
    onSettled: () => queryClient.invalidateQueries({ queryKey: PLATFORM_ORDERS_KEY }),
  });
}
