import { applyDiscount, type DiscountRule } from '@restoran-pos/shared-domain';

/**
 * What was typed into the discount field: percent 1..100, or kuruş.
 * `null` = empty, `'invalid'` = not usable.
 *
 * Not `amountInputToCents`: that one reads "1.250" as 1,25 ₺. Here a dot before exactly
 * three digits separates thousands, as people write it; "10.50" is still ten and a half.
 */
export function parseDiscountInput(
  type: DiscountRule['type'],
  input: string,
): number | null | 'invalid' {
  const raw = input.trim();
  if (raw === '') return null;
  if (type === 'percent') {
    const percent = /^\d{1,3}$/.test(raw) ? Number(raw) : 0;
    return percent >= 1 && percent <= 100 ? percent : 'invalid';
  }
  let plain: string;
  if (/^[1-9]\d{0,2}(\.\d{3})+(,\d{1,2})?$/.test(raw)) {
    plain = raw.replace(/\./g, '').replace(',', '.');
  } else if (/^\d{1,8}([.,]\d{1,2})?$/.test(raw)) {
    plain = raw.replace(',', '.');
  } else {
    return 'invalid';
  }
  const cents = Math.round(Number(plain) * 100);
  return cents >= 1 ? cents : 'invalid';
}

export type DiscountProblem = 'nothingToDiscount' | 'exceedsTotal' | 'belowPaid' | 'cannotShrink';

/**
 * The refusals the server will give (ADR-064 K5, K6), known before the button is
 * pressed. The server stays the judge: the bill may change in between.
 */
export function discountProblem(input: {
  rule: DiscountRule;
  subtotalCents: number;
  currentDiscountCents: number;
  paidCents: number;
}): DiscountProblem | null {
  const { rule, subtotalCents, currentDiscountCents, paidCents } = input;
  // Everything cancelled or comped.
  if (subtotalCents === 0) return 'nothingToDiscount';
  if (rule.type === 'amount' && rule.value > subtotalCents) return 'exceedsTotal';
  const { discountCents, totalCents } = applyDiscount(subtotalCents, rule);
  if (paidCents > 0 && discountCents < currentDiscountCents) return 'cannotShrink';
  if (totalCents < paidCents) return 'belowPaid';
  return null;
}
