import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  LoginChallengeSchema,
  type LoginChallenge,
  type TwoStepDisableRequest,
  type TwoStepEnableRequest,
} from '@restoran-pos/shared-types';
import { api } from '../../../lib/api';

/**
 * Users admin API hooks — Görev 35 (Session 49).
 *
 * Backend: apps/api/src/routes/users.ts (PR #35).
 * Tüm uçlar admin-only (PATCH /:id/password kendi kullanıcı için açık ama
 * UI sadece admin tarafından çağırır).
 *
 * Kapsam (MVP):
 *   - Liste, oluştur, güncelle (email/role/name), kalıcı silme, şifre sıfırla
 *
 * v5.1+:
 *   - Pagination (max 500 hard-cap MVP'de yeterli)
 *   - Arama / filtreleme
 *   - 2FA, login geçmişi
 */

export type UserRole = 'admin' | 'cashier' | 'waiter' | 'kitchen';

export interface ApiUser {
  id: string;
  tenantId: string;
  email: string;
  role: UserRole;
  name: string;
  createdAt: string;
  /** ADR-062 — only admins can have it on. */
  twoStepEnabled: boolean;
}

interface UsersListResponse {
  data: { users: ApiUser[] };
}

interface UserSingleResponse {
  data: { user: ApiUser };
}

const USERS_KEY = ['users'] as const;

export function useUsers() {
  return useQuery({
    queryKey: USERS_KEY,
    queryFn: async (): Promise<ApiUser[]> => {
      const res = await api.get<UsersListResponse>('/users');
      return res.data.data.users;
    },
    staleTime: 30_000,
  });
}

export interface CreateUserInput {
  email: string;
  password: string;
  role: UserRole;
  name: string;
  /** ADR-062 K5 — the caller's own password; sent when an admin account is involved. */
  currentPassword?: string;
}

export function useCreateUser() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (input: CreateUserInput): Promise<ApiUser> => {
      const res = await api.post<UserSingleResponse>('/users', input);
      return res.data.data.user;
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: USERS_KEY });
    },
  });
}

export interface UpdateUserInput {
  id: string;
  patch: {
    email?: string;
    role?: UserRole;
    name?: string;
    currentPassword?: string;
  };
}

export function useUpdateUser() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, patch }: UpdateUserInput): Promise<ApiUser> => {
      const res = await api.patch<UserSingleResponse>(`/users/${id}`, patch);
      return res.data.data.user;
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: USERS_KEY });
    },
  });
}

export interface DeleteUserInput {
  id: string;
  currentPassword?: string;
}

export function useDeleteUser() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, currentPassword }: DeleteUserInput): Promise<void> => {
      await api.delete(`/users/${id}`, { data: { currentPassword } });
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: USERS_KEY });
    },
  });
}

export interface ResetPasswordInput {
  id: string;
  newPassword: string;
  currentPassword?: string;
}

/**
 * Admin başka kullanıcının şifresini sıfırlar (currentPassword opsiyonel).
 * Self-password change UI MVP dışı — yalnız admin reset.
 */
export function useResetUserPassword() {
  return useMutation({
    mutationFn: async ({ id, ...body }: ResetPasswordInput): Promise<void> => {
      await api.patch(`/users/${id}/password`, body);
    },
  });
}

/** ADR-062 K1 — mails a code to the caller's own address. */
export function useTwoStepRequest() {
  return useMutation({
    mutationFn: async (): Promise<LoginChallenge> => {
      const res = await api.post<unknown>('/users/me/two-step/request');
      return LoginChallengeSchema.parse(res.data);
    },
  });
}

export function useTwoStepEnable() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (body: TwoStepEnableRequest): Promise<void> => {
      await api.post('/users/me/two-step/enable', body);
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: USERS_KEY });
    },
  });
}

export function useTwoStepDisable() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, ...body }: TwoStepDisableRequest & { id: string }): Promise<void> => {
      await api.post(`/users/${id}/two-step/disable`, body);
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: USERS_KEY });
    },
  });
}
