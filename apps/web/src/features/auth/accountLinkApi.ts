import { useMutation } from '@tanstack/react-query';
import {
  AccountLinkConfirmedResponseSchema,
  type AccountLinkConfirmedResponse,
  type EmailChangeConfirm,
  type EmailChangeRequest,
  type PasswordResetConfirm,
  type PasswordResetRequest,
} from '@restoran-pos/shared-types';
import { api } from '../../lib/api';

/** ADR-061 — the server answers the same 202 whether or not an account matched. */
export function usePasswordResetRequest() {
  return useMutation({
    mutationFn: async (body: PasswordResetRequest): Promise<void> => {
      await api.post('/auth/password-reset/request', body);
    },
  });
}

export function usePasswordResetConfirm() {
  return useMutation({
    mutationFn: async (body: PasswordResetConfirm): Promise<AccountLinkConfirmedResponse> => {
      const res = await api.post<unknown>('/auth/password-reset/confirm', body);
      return AccountLinkConfirmedResponseSchema.parse(res.data);
    },
  });
}

export function useEmailChangeRequest() {
  return useMutation({
    mutationFn: async (body: EmailChangeRequest): Promise<void> => {
      await api.post('/users/me/email-change', body);
    },
  });
}

export function useEmailChangeConfirm() {
  return useMutation({
    mutationFn: async (body: EmailChangeConfirm): Promise<AccountLinkConfirmedResponse> => {
      const res = await api.post<unknown>('/auth/email-change/confirm', body);
      return AccountLinkConfirmedResponseSchema.parse(res.data);
    },
  });
}
