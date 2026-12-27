import { useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { AxiosError } from 'axios';
import { useTranslation } from 'react-i18next';
import { PlatformReferenceUseSchema, type PlatformChangeResponse } from '@restoran-pos/shared-types';
import { getErrorMessage } from '../lib/error';
import type { ActionTenant } from './actions';
import { errorOf } from './api';
import { formatDay } from './format';

/**
 * - `lost`: no usable answer, the change may have been written. The same request may be sent again.
 * - `final`: what the dialog shows is out of date or wrong for this business; only closing helps.
 * - `refused`: nothing was written; the input can be corrected.
 */
export type ChangeFailure =
  | { readonly kind: 'lost' }
  | { readonly kind: 'final' | 'refused'; readonly code: string; readonly message: string };

const FINAL_CODES: ReadonlySet<string> = new Set([
  'PLATFORM_STATE_CHANGED',
  'PLATFORM_REQUEST_MISMATCH',
  'PLATFORM_TENANT_NOT_FOUND',
  'PLATFORM_LIVE_TENANT',
  'PLATFORM_COMPLIMENTARY',
  'PLATFORM_ACTION_NOT_ALLOWED',
]);

/** Timeout, no connection, 5xx, or a success whose body cannot be read. */
function isAnswerLost(error: unknown): boolean {
  return !(error instanceof AxiosError) || error.response === undefined || error.response.status >= 500;
}

/** `lost`: nobody knows whether something was written, until something is `recorded`. */
export type Answer = 'recorded' | 'lost';

export interface ChangeIdentity {
  readonly requestId: string;
  readonly version: string;
}

/** One dialog's way to the server (ADR-065 K6.2–K6.4). `C` is what the operator entered. */
export function useChange<C extends object>(options: {
  tenant: ActionTenant;
  send: (tenantId: string, body: C & ChangeIdentity) => Promise<PlatformChangeResponse>;
  /** The list and the history are out of date. */
  onStale: () => void;
  /** Told at once, not when the dialog closes: an ended session takes the dialog away. */
  onAnswer: (answer: Answer) => void;
}): {
  /** `onRefused`: nothing was written and the input can be corrected. */
  submit: (content: C, onRefused?: (failure: { code: string; message: string }) => void) => void;
  /** The input is being changed: what was said about the old one no longer holds. */
  clearFailure: () => void;
  isPending: boolean;
  failure: ChangeFailure | null;
  /** After a lost answer closing must reload: nobody knows what was written. */
  wasLost: boolean;
  result: PlatformChangeResponse | null;
} {
  const { tenant, send, onStale, onAnswer } = options;
  const { t } = useTranslation();
  // Same content, same id: the server then writes once however often it is sent (K6.2).
  const requestIds = useRef(new Map<string, string>());
  const isSending = useRef(false);
  const [wasLost, setWasLost] = useState(false);

  const change = useMutation({
    mutationFn: (content: C) => {
      const key = JSON.stringify(content);
      const requestId = requestIds.current.get(key) ?? crypto.randomUUID();
      requestIds.current.set(key, requestId);
      return send(tenant.id, { ...content, requestId, version: tenant.version });
    },
    onSuccess: () => {
      onAnswer('recorded');
      onStale();
    },
    onError: (error) => {
      if (isAnswerLost(error)) {
        setWasLost(true);
        onAnswer('lost');
      } else if (FINAL_CODES.has(errorOf(error)?.code ?? '')) onStale();
    },
    onSettled: () => {
      isSending.current = false;
    },
  });

  const messageOf = (error: unknown): string => {
    const { code, details } = errorOf(error) ?? {};
    // The state may have changed through the operator's own lost request.
    if (code === 'PLATFORM_STATE_CHANGED' && wasLost) return t('error.PLATFORM_REQUEST_MISMATCH');
    if (code === 'PLATFORM_STATE_CHANGED') return t('platform.change.stateChanged');
    if (code === 'PLATFORM_REFERENCE_USED') {
      const use = PlatformReferenceUseSchema.safeParse(details);
      if (use.success) {
        const date = formatDay(use.data.recordedAt);
        return use.data.business === null
          ? t('platform.change.referenceUsedByClosed', { date })
          : t('platform.change.referenceUsed', { date, name: use.data.business.name, slug: use.data.business.slug });
      }
    }
    return getErrorMessage(error);
  };
  const failureOf = (error: unknown): ChangeFailure => {
    if (isAnswerLost(error)) return { kind: 'lost' };
    const code = errorOf(error)?.code ?? '';
    return { kind: FINAL_CODES.has(code) ? 'final' : 'refused', code, message: messageOf(error) };
  };

  return {
    submit: (content, onRefused) => {
      // `isPending` arrives with the next render; a second click may come before it.
      if (isSending.current) return;
      isSending.current = true;
      change.mutate(content, {
        onError: (error) => {
          const failure = failureOf(error);
          if (failure.kind === 'refused') onRefused?.(failure);
        },
      });
    },
    clearFailure: () => change.reset(),
    isPending: change.isPending,
    failure: change.error === null ? null : failureOf(change.error),
    wasLost,
    result: change.data ?? null,
  };
}
