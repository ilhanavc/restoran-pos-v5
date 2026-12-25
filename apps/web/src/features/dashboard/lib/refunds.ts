import type { TFunction } from 'i18next';
import { formatTryFromCents } from './format';

/**
 * ADR-063 K8 — with refunds in the window the big number is what is LEFT, and the
 * line under it says how much went back. Without refunds nothing changes on screen.
 */
export function netOfRefunds(
  t: TFunction,
  data: { grossCents: number; refundCents: number },
): { value: string; note?: string } {
  if (!(data.refundCents > 0)) return { value: formatTryFromCents(data.grossCents) };
  return {
    value: formatTryFromCents(data.grossCents - data.refundCents),
    note: t('reports.refundNote', { amount: formatTryFromCents(-data.refundCents) }),
  };
}
