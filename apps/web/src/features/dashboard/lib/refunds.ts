import type { TFunction } from 'i18next';
import { formatTryFromCents } from './format';

/**
 * ADR-063 K8 — with refunds in the window the big number is what is LEFT, and the
 * line under it says how much went back. Without refunds nothing changes on screen.
 *
 * ADR-064 K8 — `grossCents` is already after discounts: they are only named in the
 * line, the number does not move. Two notes are two lines (a narrow card would
 * break between the label and its amount).
 */
export function netOfRefunds(
  t: TFunction,
  data: { grossCents: number; refundCents: number; discountCents: number },
): { value: string; note?: string } {
  const refunded = data.refundCents > 0;
  const notes = [
    ...(refunded ? [t('reports.refundNote', { amount: formatTryFromCents(data.refundCents) })] : []),
    ...(data.discountCents > 0
      ? [t('reports.discountNote', { amount: formatTryFromCents(data.discountCents) })]
      : []),
  ];
  return {
    value: formatTryFromCents(refunded ? data.grossCents - data.refundCents : data.grossCents),
    ...(notes.length > 0 ? { note: notes.join('\n') } : {}),
  };
}
