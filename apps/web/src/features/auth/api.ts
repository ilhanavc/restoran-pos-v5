import { useEffect, useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { isAxiosError } from 'axios';
import { LoginChallengeSchema } from '@restoran-pos/shared-types';
import { api, isSessionEnded } from '../../lib/api';
import { useAuthStore, type AuthUser } from '../../store/auth';
import { connectSocket, disconnectSocket } from '../../lib/socket';
import type { LoginCodeResendRequest, LoginCodeRequest, LoginRequest } from '@restoran-pos/shared-types';

interface LoginResponseDto {
  accessToken: string;
  user: AuthUser;
}

interface RefreshResponseDto {
  accessToken: string;
  user?: AuthUser;
}

interface MeResponseDto {
  user?: AuthUser;
  data?: { user?: AuthUser };
}

function openSession(data: LoginResponseDto): void {
  useAuthStore.getState().setAuth(data.accessToken, data.user);
  connectSocket(data.accessToken);
}

/**
 * Login mutation. On success: persist token+user in Zustand and open socket.
 * `403 AUTH_CODE_REQUIRED` = right password, the mailed code is still missing (ADR-062).
 */
export function useLogin() {
  return useMutation({
    mutationFn: async (vars: LoginRequest): Promise<LoginResponseDto> => {
      const res = await api.post<LoginResponseDto>('/auth/login', vars);
      return res.data;
    },
    onSuccess: openSession,
  });
}

/** ADR-062 K2.3 — the second step; its answer is an ordinary login. */
export function useLoginCode() {
  return useMutation({
    mutationFn: async (vars: LoginCodeRequest): Promise<LoginResponseDto> => {
      const res = await api.post<LoginResponseDto>('/auth/login/code', vars);
      return res.data;
    },
    onSuccess: openSession,
  });
}

export function useResendLoginCode() {
  return useMutation({
    mutationFn: async (vars: LoginCodeResendRequest): Promise<void> => {
      await api.post('/auth/login/code/resend', vars);
    },
  });
}

/** The challenge in a `403 AUTH_CODE_REQUIRED`, else `null`. */
export function loginChallengeOf(error: unknown): string | null {
  if (!isAxiosError(error)) return null;
  const body = error.response?.data as { error?: { code?: unknown; details?: unknown } } | undefined;
  if (body?.error?.code !== 'AUTH_CODE_REQUIRED') return null;
  const details = LoginChallengeSchema.safeParse(body.error.details);
  return details.success ? details.data.challenge : null;
}

const BOOTSTRAP_RETRY_MS = 3_000;

/**
 * Mount-time auth bootstrap (ADR-011 §3): cookie ile sessiz refresh + /me.
 * Sayfa yenilemede memory store sıfırlanır — refresh httpOnly cookie hâlâ
 * geçerliyse oturum kesintisiz devam eder, değilse /login'e bırak.
 */
export function useAuthBootstrap(): {
  isReady: boolean;
  /** The server cannot be reached; the check keeps retrying by itself. */
  isUnreachable: boolean;
  /** Stop waiting and show the app without a session (login page). */
  skip: () => void;
} {
  const [isReady, setIsReady] = useState(false);
  const [isUnreachable, setIsUnreachable] = useState(false);
  const setAuth = useAuthStore((s) => s.setAuth);
  const accessToken = useAuthStore((s) => s.accessToken);
  const retryTimer = useRef<ReturnType<typeof setTimeout>>();
  const skipped = useRef(false);
  const inFlight = useRef<AbortController>();

  useEffect(() => {
    let cancelled = false;
    if (accessToken !== null) {
      setIsReady(true);
      return () => {
        cancelled = true;
      };
    }
    const attempt = async (): Promise<void> => {
      const request = new AbortController();
      inFlight.current = request;
      try {
        const refreshRes = await api.post<RefreshResponseDto>('/auth/refresh', undefined, {
          signal: request.signal,
        });
        const newToken = refreshRes.data.accessToken;
        let user = refreshRes.data.user;
        if (!user) {
          // The token goes along explicitly: the store is still empty here, and
          // without it this call would be refused and rotate the session again.
          const meRes = await api.get<MeResponseDto>('/auth/me', {
            headers: { Authorization: `Bearer ${newToken}` },
            signal: request.signal,
          });
          user = meRes.data.user ?? meRes.data.data?.user;
        }
        // Never overwrite a session someone opened in the meantime.
        const signedInMeanwhile = useAuthStore.getState().user !== null;
        if (!cancelled && !skipped.current && !signedInMeanwhile && user) {
          setAuth(newToken, user);
          connectSocket(newToken);
        }
      } catch (err) {
        // Audit N-159 — only a refused session goes to the login page. While the
        // server cannot be reached the session may still be valid: a cashier who
        // reloads during an outage must not be asked for a password.
        if (!cancelled && !skipped.current && !isSessionEnded(err)) {
          setIsUnreachable(true);
          retryTimer.current = setTimeout(() => void attempt(), BOOTSTRAP_RETRY_MS);
          return;
        }
      }
      if (!cancelled) setIsReady(true);
    };
    void attempt();
    return () => {
      cancelled = true;
      clearTimeout(retryTimer.current);
    };
    // Bootstrap tek seferlik — accessToken değişiminde re-run gereksiz.
  }, []);

  // The user chose the login page: a late success must not sign the previous
  // person in while someone else is typing.
  const skip = (): void => {
    skipped.current = true;
    clearTimeout(retryTimer.current);
    inFlight.current?.abort();
    setIsReady(true);
  };

  return { isReady, isUnreachable, skip };
}
