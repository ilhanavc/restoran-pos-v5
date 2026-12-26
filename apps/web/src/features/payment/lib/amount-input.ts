import { parsePriceInput } from '@restoran-pos/shared-domain';

/**
 * Prefill / placeholder text for a payment amount field, in Turkish notation
 * ("385,00", not "385.00"). {@link amountInputToCents} reads it back to the same
 * cents.
 */
export function centsToAmountInput(cents: number): string {
  return (cents / 100).toFixed(2).replace('.', ',');
}

/**
 * What the payment dialogs make of a typed amount. `null`: the field is empty
 * (each dialog has its own meaning for that). Unreadable or negative → 0.
 */
export function amountInputToCents(input: string): number | null {
  if (input.trim() === '') return null;
  return parsePriceInput(input) ?? 0;
}
