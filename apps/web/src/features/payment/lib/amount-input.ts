/**
 * Prefill / placeholder text for a payment amount field, in Turkish notation
 * ("385,00", not "385.00"). {@link amountInputToCents} reads it back to the same
 * cents. No thousands separator on purpose: the parser replaces only the first
 * comma.
 */
export function centsToAmountInput(cents: number): string {
  return (cents / 100).toFixed(2).replace('.', ',');
}

/**
 * What the payment dialogs make of a typed amount. `null`: the field is empty
 * (each dialog has its own meaning for that). Unreadable or negative → 0.
 */
export function amountInputToCents(input: string): number | null {
  const raw = input.trim().replace(',', '.');
  if (raw === '') return null;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return 0;
  return Math.round(parsed * 100);
}
