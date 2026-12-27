/**
 * ADR-067 K3 — one shape for the orders of every delivery platform, and the split of the
 * money. Pure: no network, no clock, no database.
 *
 *   sale          = lines − the restaurant's own discount
 *   sale + extra  = collected at the door + owed by the platform
 *
 * All amounts are integer kuruş.
 */
export type DeliveryMode = 'vendor' | 'platform' | 'pickup';
export type DeliveryOrderFlag = 'amount_mismatch' | 'discount_share_unknown' | 'payment_unclear';
export type CollectType = 'cash' | 'card';

export interface DeliveryOrderOption {
  kind: 'choice' | 'extra' | 'removed';
  name: string;
  quantity: number;
}

export interface DeliveryOrderLine {
  /** `fee` and `difference` are money only: they never go to the kitchen (K10). */
  kind: 'food' | 'fee' | 'difference';
  externalProductId: string | null;
  /** The platform's name; null = the caller names it (fee, difference). */
  name: string | null;
  quantity: number;
  unitPriceCents: number;
  /** Written by the customer; the key `note` is what the clean-up of K9 looks for. */
  note: string | null;
  options: DeliveryOrderOption[];
}

export interface DeliveryOrderContact {
  name: string | null;
  phone: string | null;
  address: string | null;
  directions: string | null;
  note: string | null;
}

export interface NormalizedDeliveryOrder {
  externalId: string;
  externalCode: string;
  externalSupplierId: string | null;
  externalVendorId: string;
  isTest: boolean;
  deliveryMode: DeliveryMode;
  placedAt: Date;
  expiresAt: Date | null;
  requestedFor: Date | null;
  lines: DeliveryOrderLine[];
  saleTotalCents: number;
  vendorDiscountCents: number;
  platformDiscountCents: number;
  collectCents: number;
  collectExtraCents: number;
  platformDueCents: number;
  collectType: CollectType | null;
  paymentLabel: string | null;
  flags: DeliveryOrderFlag[];
  contact: DeliveryOrderContact;
}

/** Names the field, never its value: the message ends up in a log (K6.7, K9). */
export class DeliveryOrderFormatError extends Error {
  constructor(readonly path: string) {
    super(`delivery order: unreadable field ${path}`);
    this.name = 'DeliveryOrderFormatError';
  }
}

const MAX_CENTS = 100_000_000; // 1.000.000 TL

/**
 * "25.50", "9" or 81.35 → kuruş. Text is never turned into a float; a JSON number is
 * accepted only when it is a whole number of kuruş.
 */
export function parsePlatformAmount(value: string | number, path: string): number {
  let cents = Number.NaN;
  if (typeof value === 'number') {
    const rounded = Math.round(value * 100);
    if (Math.abs(value * 100 - rounded) < 1e-6) cents = rounded;
  } else {
    const match = /^(\d{1,9})(?:\.(\d{1,2})0*)?$/.exec(value.trim());
    if (match !== null) cents = Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0'));
  }
  if (!Number.isInteger(cents) || cents < 0 || cents > MAX_CENTS) throw new DeliveryOrderFormatError(path);
  return cents;
}

/** The platforms send "" or null where there is no amount. */
export function parseOptionalAmount(value: string | number | null | undefined, path: string): number | null {
  if (value === null || value === undefined || value === '') return null;
  return parsePlatformAmount(value, path);
}

export function parsePlatformDate(value: string | number, path: string): Date {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new DeliveryOrderFormatError(path);
  return date;
}

/** Trimmed text, or null when there is nothing in it. */
export function textOrNull(value: string | null | undefined): string | null {
  const text = value?.trim() ?? '';
  return text === '' ? null : text;
}

export function joinText(parts: ReadonlyArray<string | null | undefined>, separator: string): string | null {
  return textOrNull(parts.map(textOrNull).filter((p) => p !== null).join(separator));
}

/** Seen by the support role → code characters only (CHECK of migration 093). */
export function toPaymentLabel(value: string | null | undefined): string | null {
  const label = (value ?? '').replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 64);
  return label === '' ? null : label;
}

const CASH = /cash(?!less)|nakit/i;
const CARD = /card|kart|credit|debit|pos|code|kod|mobile|sodexo|pluxee|multinet|edenred|ticket|setcard|metropol|tokenflex|paye|iwallet/i;

/** Meal cards count as card in the first release (K3). null = unknown, never a guess. */
export function toCollectType(value: string | null | undefined): CollectType | null {
  if (value === null || value === undefined) return null;
  if (CASH.test(value)) return 'cash';
  return CARD.test(value) ? 'card' : null;
}

/** Splits a line total over the quantity without losing a kuruş: at most two lines. */
export function splitLine(line: Omit<DeliveryOrderLine, 'unitPriceCents'>, totalCents: number): DeliveryOrderLine[] {
  const unit = Math.floor(totalCents / line.quantity);
  const rest = totalCents % line.quantity;
  if (rest === 0) return [{ ...line, unitPriceCents: unit }];
  return [
    { ...line, quantity: line.quantity - rest, unitPriceCents: unit },
    { ...line, quantity: rest, unitPriceCents: unit + 1 },
  ];
}

export interface SettleInput {
  /** Food and the fees that belong to the restaurant, before any discount. */
  lines: DeliveryOrderLine[];
  vendorDiscountCents: number;
  platformDiscountCents: number;
  /** What the customer pays for those lines after every discount, as the platform says. */
  customerTotalCents: number;
  /** May be inside the amount taken at the door; never a sale. */
  tipCents: number;
  /** null = nothing is taken at the door. */
  door: { cents: number; type: CollectType | null } | null;
  flags: DeliveryOrderFlag[];
}

export type Settlement = Pick<
  NormalizedDeliveryOrder,
  | 'lines' | 'saleTotalCents' | 'vendorDiscountCents' | 'platformDiscountCents' | 'collectCents'
  | 'collectExtraCents' | 'platformDueCents' | 'collectType' | 'flags'
>;

/** Splits the money. An order that does not add up is flagged, never refused (K3). */
export function settle(input: SettleInput): Settlement {
  const flags = new Set(input.flags);
  const lines = [...input.lines];
  let vendorDiscountCents = input.vendorDiscountCents;

  const linesCents = lines.reduce((sum, l) => sum + l.unitPriceCents * l.quantity, 0);
  const difference = input.customerTotalCents - (linesCents - vendorDiscountCents - input.platformDiscountCents);
  if (difference !== 0) flags.add('amount_mismatch');
  if (difference > 0) {
    lines.push({ kind: 'difference', externalProductId: null, name: null, quantity: 1, unitPriceCents: difference, note: null, options: [] });
  } else {
    vendorDiscountCents -= difference;
  }

  const saleTotalCents = input.customerTotalCents + input.platformDiscountCents;
  const collectCents = input.door?.cents ?? 0;
  const collectExtraCents = Math.max(0, collectCents - input.customerTotalCents);
  if (collectExtraCents !== 0 && collectExtraCents !== input.tipCents) flags.add('amount_mismatch');
  // Paid at the door, but for less than the bill: who pays the rest is not known.
  if (input.door !== null && collectCents < input.customerTotalCents) flags.add('amount_mismatch');
  const collectType = collectCents > 0 ? (input.door?.type ?? null) : null;
  if (collectCents > 0 && collectType === null) flags.add('payment_unclear');

  return {
    lines,
    saleTotalCents,
    vendorDiscountCents,
    platformDiscountCents: input.platformDiscountCents,
    collectCents,
    collectExtraCents,
    platformDueCents: saleTotalCents + collectExtraCents - collectCents,
    collectType,
    flags: [...flags],
  };
}

/** The payment rows of a delivered order (K3); their sum is the sale. */
export function deliveryPayments(
  order: Pick<NormalizedDeliveryOrder, 'collectCents' | 'collectExtraCents' | 'collectType' | 'platformDueCents'>,
): Array<{ type: CollectType | 'platform'; amountCents: number }> {
  const rows: Array<{ type: CollectType | 'platform'; amountCents: number }> = [];
  const doorCents = order.collectCents - order.collectExtraCents;
  if (doorCents > 0) {
    if (order.collectType === null) throw new Error('payment_unclear');
    rows.push({ type: order.collectType, amountCents: doorCents });
  }
  if (order.platformDueCents > 0) rows.push({ type: 'platform', amountCents: order.platformDueCents });
  return rows;
}

export type AutoAcceptBlocker = 'off' | 'test_order' | 'printer_offline' | 'too_late' | DeliveryOrderFlag;

/** K14 — null = accept without asking; otherwise why a person has to look. */
export function autoAcceptBlocker(input: {
  enabled: boolean;
  isTest: boolean;
  flags: readonly DeliveryOrderFlag[];
  expiresAt: Date | null;
  now: Date;
  printAgentOnline: boolean;
}): AutoAcceptBlocker | null {
  if (!input.enabled) return 'off';
  if (input.isTest) return 'test_order';
  if (input.flags[0] !== undefined) return input.flags[0];
  if (!input.printAgentOnline) return 'printer_offline';
  if (input.expiresAt !== null && input.expiresAt.getTime() - input.now.getTime() < 60_000) return 'too_late';
  return null;
}
