import {
  DeliveryOrderFormatError,
  MAX_OPTION_DEPTH,
  joinText,
  parseOptionalAmount,
  parsePlatformAmount,
  parsePlatformDate,
  requireId,
  settle,
  splitLine,
  textOrNull,
  toCollectType,
  toPaymentLabel,
  type DeliveryMode,
  type DeliveryOrderFlag,
  type DeliveryOrderLine,
  type DeliveryOrderOption,
  type NormalizedDeliveryOrder,
} from './normalize.js';

/**
 * Yemeksepeti (Delivery Hero "POS Plugin API", read 2026-12-27) — only the fields we use.
 * The door checks the shape (ADR-067 PR-3); fields we do not know are ignored on purpose,
 * the platform adds new ones without notice.
 */
export interface YemeksepetiDiscount {
  name?: string | null | undefined;
  amount: string;
  sponsorships?: ReadonlyArray<{ sponsor: string; amount: string }> | null | undefined;
}

export interface YemeksepetiTopping {
  name: string;
  quantity?: number | string | null | undefined;
  type?: string | null | undefined;
  children?: readonly YemeksepetiTopping[] | null | undefined;
}

export interface YemeksepetiOrder {
  token: string;
  code: string;
  shortCode?: string | null | undefined;
  comments?: { customerComment?: string | null | undefined } | null | undefined;
  createdAt: string;
  customer?: { firstName?: string | null | undefined; lastName?: string | null | undefined; mobilePhone?: string | null | undefined } | null | undefined;
  delivery?: {
    address?: {
      street?: string | null | undefined;
      number?: string | null | undefined;
      building?: string | null | undefined;
      entrance?: string | null | undefined;
      floor?: string | null | undefined;
      flatNumber?: string | null | undefined;
      intercom?: string | null | undefined;
      deliveryArea?: string | null | undefined;
      deliveryMainArea?: string | null | undefined;
      city?: string | null | undefined;
      deliveryInstructions?: string | null | undefined;
    } | null | undefined;
    expectedDeliveryTime?: string | null | undefined;
    riderPickupTime?: string | null | undefined;
  } | null | undefined;
  pickup?: { pickupTime?: string | null | undefined } | null | undefined;
  discounts: readonly YemeksepetiDiscount[];
  expeditionType: string;
  expiryDate?: string | null | undefined;
  payment: { status: string; type: string };
  test: boolean;
  platformRestaurant: { id: string };
  price: {
    grandTotal: string;
    deliveryFees?: ReadonlyArray<{ name?: string | null | undefined; value: number }> | null | undefined;
    riderTip?: string | null | undefined;
    collectFromCustomer?: string | null | undefined;
    payRestaurant?: string | null | undefined;
  };
  products: ReadonlyArray<{
    id?: string | null | undefined;
    remoteCode?: string | null | undefined;
    name: string;
    /** Total of the line, toppings included. */
    paidPrice: string;
    quantity: string;
    comment?: string | null | undefined;
    selectedToppings?: readonly YemeksepetiTopping[] | null | undefined;
    /** Already inside the top-level `discounts` → never added (K3). */
    discounts?: readonly YemeksepetiDiscount[] | null | undefined;
  }>;
}

const MAX_QUANTITY = 999;

function quantityOf(value: string | number, path: string): number {
  const quantity = /^\d{1,3}$/.test(String(value).trim()) ? Number(value) : 0;
  if (quantity < 1 || quantity > MAX_QUANTITY) throw new DeliveryOrderFormatError(path);
  return quantity;
}

function modeOf(order: YemeksepetiOrder): DeliveryMode {
  if (order.expeditionType === 'pickup') return 'pickup';
  if (order.expeditionType !== 'delivery') throw new DeliveryOrderFormatError('expeditionType');
  return textOrNull(order.delivery?.riderPickupTime) === null ? 'vendor' : 'platform';
}

function optionsOf(toppings: readonly YemeksepetiTopping[] | null | undefined, path: string, depth = 0): DeliveryOrderOption[] {
  if (depth > MAX_OPTION_DEPTH) throw new DeliveryOrderFormatError(path);
  return (toppings ?? []).flatMap((t, i): DeliveryOrderOption[] => [
    { kind: t.type === 'EXTRA' ? 'extra' : 'choice', name: textOrNull(t.name) ?? '?', quantity: quantityOf(t.quantity ?? 1, `${path}.${i}.quantity`) },
    ...optionsOf(t.children, `${path}.${i}.children`, depth + 1),
  ]);
}

/** Whatever no sponsor claims is counted as ours: a sale is never shown higher than it is. */
function sharesOf(discounts: readonly YemeksepetiDiscount[], flags: DeliveryOrderFlag[]): { vendor: number; platform: number } {
  let vendor = 0;
  let platform = 0;
  discounts.forEach((d, i) => {
    const amount = parsePlatformAmount(d.amount, `discounts.${i}.amount`);
    let ours = 0;
    let theirs = 0;
    (d.sponsorships ?? []).forEach((s, j) => {
      const share = parsePlatformAmount(s.amount, `discounts.${i}.sponsorships.${j}.amount`);
      if (s.sponsor === 'VENDOR') ours += share;
      else if (s.sponsor === 'PLATFORM' || s.sponsor === 'THIRD_PARTY') theirs += share;
    });
    if (ours + theirs !== amount && !flags.includes('discount_share_unknown')) flags.push('discount_share_unknown');
    const covered = Math.max(0, Math.min(theirs, amount - ours));
    platform += covered;
    vendor += amount - covered;
  });
  return { vendor, platform };
}

function addressOf(order: YemeksepetiOrder): Pick<NormalizedDeliveryOrder['contact'], 'address' | 'directions'> {
  const a = order.delivery?.address;
  if (a === null || a === undefined) return { address: null, directions: null };
  const labelled = (label: string, value: string | null | undefined): string | null => {
    const text = textOrNull(value);
    return text === null ? null : `${label} ${text}`;
  };
  return {
    address: joinText(
      [
        joinText([a.street, a.number], ' '), a.building, labelled('Kat', a.floor), labelled('Daire', a.flatNumber),
        a.deliveryArea, a.deliveryMainArea, a.city,
      ],
      ', ',
    ),
    directions: joinText([a.deliveryInstructions, a.entrance, labelled('Zil', a.intercom)], ', '),
  };
}

export function normalizeYemeksepetiOrder(order: YemeksepetiOrder): NormalizedDeliveryOrder {
  const mode = modeOf(order);
  const flags: DeliveryOrderFlag[] = [];
  if (order.products.length === 0) throw new DeliveryOrderFormatError('products');

  const lines: DeliveryOrderLine[] = order.products.flatMap((p, i) =>
    splitLine(
      {
        kind: 'food',
        externalProductId: textOrNull(p.id) ?? textOrNull(p.remoteCode),
        name: textOrNull(p.name),
        quantity: quantityOf(p.quantity, `products.${i}.quantity`),
        note: textOrNull(p.comment),
        options: optionsOf(p.selectedToppings, `products.${i}.selectedToppings`),
      },
      parsePlatformAmount(p.paidPrice, `products.${i}.paidPrice`),
    ),
  );

  // A fee belongs to whoever drives. What goes to the platform leaves the customer's total too.
  let foreignFeesCents = 0;
  (order.price.deliveryFees ?? []).forEach((fee, i) => {
    const cents = parsePlatformAmount(fee.value, `price.deliveryFees.${i}.value`);
    if (cents === 0) return;
    if (mode === 'platform') foreignFeesCents += cents;
    else lines.push({ kind: 'fee', externalProductId: null, name: textOrNull(fee.name), quantity: 1, unitPriceCents: cents, note: null, options: [] });
  });

  const shares = sharesOf(order.discounts, flags);
  const tipCents = parseOptionalAmount(order.price.riderTip, 'price.riderTip') ?? 0;
  const grandTotal = parsePlatformAmount(order.price.grandTotal, 'price.grandTotal');
  const vendor = shares.vendor;
  // Whether the tip is inside the grand total is not documented: it is when that adds up.
  const expected = lines.reduce((sum, l) => sum + l.unitPriceCents * l.quantity, 0) + foreignFeesCents - vendor - shares.platform;
  const withoutTip = tipCents > 0 && grandTotal - expected === tipCents ? grandTotal - tipCents : grandTotal;
  // A platform discount may cover the platform's own fee as well; that part is not about our sale.
  const feeCovered = Math.min(shares.platform, Math.max(0, foreignFeesCents - withoutTip));
  const platform = shares.platform - feeCovered;
  const customerTotalCents = Math.max(0, withoutTip - foreignFeesCents);

  const { status } = order.payment;
  if (status !== 'paid' && status !== 'pending') throw new DeliveryOrderFormatError('payment.status');
  // The platform's courier may pay the restaurant in cash; the customer pays only our own.
  const stated =
    mode === 'platform'
      ? parseOptionalAmount(order.price.payRestaurant, 'price.payRestaurant')
      : parseOptionalAmount(order.price.collectFromCustomer, 'price.collectFromCustomer');
  let door: { cents: number; type: 'cash' | 'card' | null } | null = null;
  if (status === 'paid') {
    // "Paid", yet money is asked for: no way is written, so a person has to decide (K3).
    if (stated !== null && stated > 0) door = { cents: stated, type: null };
  } else if (mode !== 'platform') {
    door = { cents: stated ?? grandTotal, type: toCollectType(order.payment.type) };
  } else if (stated !== null && stated > 0) {
    door = { cents: stated, type: 'cash' };
  }

  const requested = textOrNull(
    mode === 'pickup' ? order.pickup?.pickupTime : mode === 'platform' ? order.delivery?.riderPickupTime : order.delivery?.expectedDeliveryTime,
  );
  const expiry = textOrNull(order.expiryDate);
  const shortCode = textOrNull(order.shortCode);
  const code = requireId(order.code, 255, 'externalCode');
  return {
    externalId: requireId(order.token, 512, 'externalId'),
    externalCode: requireId(shortCode === null ? code : `${shortCode} (${code})`, 255, 'externalCode'),
    externalSupplierId: null,
    externalVendorId: requireId(order.platformRestaurant.id, 64, 'platformRestaurant.id'),
    isTest: order.test,
    deliveryMode: mode,
    placedAt: parsePlatformDate(order.createdAt, 'createdAt'),
    expiresAt: expiry === null ? null : parsePlatformDate(expiry, 'expiryDate'),
    requestedFor: requested === null ? null : parsePlatformDate(requested, 'requestedFor'),
    ...settle({ lines, vendorDiscountCents: vendor, platformDiscountCents: platform, customerTotalCents, tipCents, door, flags }),
    paymentLabel: toPaymentLabel(order.payment.type),
    contact: {
      name: joinText([order.customer?.firstName, order.customer?.lastName], ' '),
      // Whoever does not call the customer does not get the number.
      phone: mode === 'platform' ? null : textOrNull(order.customer?.mobilePhone),
      ...(mode === 'vendor' ? addressOf(order) : { address: null, directions: null }),
      note: textOrNull(order.comments?.customerComment),
    },
  };
}
