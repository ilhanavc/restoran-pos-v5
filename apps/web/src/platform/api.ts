import { MutationCache, QueryCache, QueryClient } from '@tanstack/react-query';
import axios, { AxiosError } from 'axios';
import {
  PlatformChangeResponseSchema,
  PlatformHistoryResponseSchema,
  PlatformSessionResponseSchema,
  PlatformSetupStartResponseSchema,
  PlatformTenantListResponseSchema,
  type PlatformChangeResponse,
  type PlatformHistoryResponse,
  type PlatformPaymentRequest,
  type PlatformSessionResponse,
  type PlatformSetupCompleteRequest,
  type PlatformSetupStartResponse,
  type PlatformSignInRequest,
  type PlatformTenant,
  type PlatformTrialExtensionRequest,
  type PlatformUnlockRequest,
} from '@restoran-pos/shared-types';
import { z } from 'zod';

/** Same origin, session in an HttpOnly cookie: this page never holds a token (ADR-065 K2). */
const http = axios.create({ baseURL: '/api/platform', timeout: 20_000 });

/** For answers without a body: a 200 with some page in it must not pass as success. */
const NO_CONTENT = { validateStatus: (status: number): boolean => status === 204 };

export async function startSetup(token: string): Promise<PlatformSetupStartResponse> {
  return PlatformSetupStartResponseSchema.parse((await http.post('/setup/start', { token })).data);
}
export async function completeSetup(input: PlatformSetupCompleteRequest): Promise<void> {
  await http.post('/setup/complete', input, NO_CONTENT);
}
export async function signIn(input: PlatformSignInRequest): Promise<PlatformSessionResponse> {
  return PlatformSessionResponseSchema.parse((await http.post('/sign-in', input)).data);
}
export async function signOut(): Promise<void> {
  await http.post('/sign-out', {}, NO_CONTENT);
}
export async function getSession(): Promise<PlatformSessionResponse> {
  return PlatformSessionResponseSchema.parse((await http.get('/me')).data);
}
export async function listTenants(): Promise<PlatformTenant[]> {
  return PlatformTenantListResponseSchema.parse((await http.get('/tenants')).data).tenants;
}
export async function getHistory(tenantId: string): Promise<PlatformHistoryResponse['events']> {
  return PlatformHistoryResponseSchema.parse((await http.get(`/tenants/${tenantId}/history`)).data).events;
}

export async function recordPayment(tenantId: string, input: PlatformPaymentRequest): Promise<PlatformChangeResponse> {
  return PlatformChangeResponseSchema.parse((await http.post(`/tenants/${tenantId}/payments`, input)).data);
}
export async function extendTrial(tenantId: string, input: PlatformTrialExtensionRequest): Promise<PlatformChangeResponse> {
  return PlatformChangeResponseSchema.parse((await http.post(`/tenants/${tenantId}/trial-extension`, input)).data);
}
export async function unlockTenant(tenantId: string, input: PlatformUnlockRequest): Promise<PlatformChangeResponse> {
  return PlatformChangeResponseSchema.parse((await http.post(`/tenants/${tenantId}/unlock`, input)).data);
}

const ErrorEnvelopeSchema = z.object({ error: z.object({ code: z.string(), details: z.unknown() }) });

/** Code and details of the API's error envelope, or null. */
export function errorOf(error: unknown): { code: string; details?: unknown } | null {
  const envelope = ErrorEnvelopeSchema.safeParse(error instanceof AxiosError ? error.response?.data : undefined);
  return envelope.success ? envelope.data.error : null;
}
export function errorCodeOf(error: unknown): string | null {
  return errorOf(error)?.code ?? null;
}

/** Any 401 except a refused sign-in. */
function isSessionEnd(error: unknown): boolean {
  return (
    error instanceof AxiosError &&
    error.response?.status === 401 &&
    errorCodeOf(error) !== 'PLATFORM_INVALID_CREDENTIALS'
  );
}

/**
 * No request without a click: every call extends the 30-minute session (K2), and a
 * silent repeat of `setup/start` would replace the secret behind a scanned QR code.
 */
export function createPlatformQueryClient(onSessionEnd: () => void): QueryClient {
  const onError = (error: unknown): void => {
    if (isSessionEnd(error)) onSessionEnd();
  };
  return new QueryClient({
    queryCache: new QueryCache({ onError }),
    mutationCache: new MutationCache({ onError }),
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: Infinity,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
        // Offline: fail and say so instead of waiting silently.
        networkMode: 'always',
      },
      // Their input is the password and the code: do not keep it afterwards.
      mutations: { retry: false, networkMode: 'always', gcTime: 0 },
    },
  });
}
