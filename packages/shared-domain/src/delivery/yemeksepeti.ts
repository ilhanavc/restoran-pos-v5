import {
  DeliveryOrderFormatError,
  joinText,
  parseOptionalAmount,
  parsePlatformAmount,
  parsePlatformDate,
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
  name?: string | null;
  amount: string;
  sponsorships?: ReadonlyArray<{ sponsor: string; amount: string }> | null;
}

export interface YemeksepetiTopping {
  name: string;
  quantity?: number | string | null;
  type?: string | null;
  children?: readonly YemeksepetiTopping[] | null;
}

export interface YemeksepetiOrder {
  token: string;
  code: string;
  shortCode?: string | null;
  comments?: { customerComment?: string | null } | null;
  createdAt: string;
  customer?: { firstName?: string | null; lastName?: string | null; mobilePhone?: string | null } | null;
  delivery?: {
    address?: {
      street?: string | null;
      number?: string | null;
      building?: string | null;
      entrance?: string | null;
      floor?: string | null;
      flatNumber?: string | null;
      intercom?: string | null;
      deliveryArea?: string | null;
      deliveryMainArea?: string | null;
      city?: string | null;
      deliveryInstructions?: string | null;
    } | null;
    expectedDeliveryTime?: string | null;
    riderPickupTime?: string | null;
  } | null;
  pickup?: { pickupTime?: string | null } | null;
  discounts: readonly YemeksepetiDiscount[];
  expeditionType: string;
  expiryDate?: string | null;
  payment: { status: string; type: string };
  test: boolean;
  platformRestaurant: { id: string };
  price: {
    grandTotal: string;
    deliveryFees?: ReadonlyArray<{ name?: string | null; value: number }> | null;
    riderTip?: string | null;
    collectFromCustomer?: string | null;
    payRestaurant?: string | null;
  };
  products: ReadonlyArray<{
    id?: string | null;
    remoteCode?: string | null;
    name: string;
    /** Total of the line, toppings included. */
    paidPrice: string;
    quantity: string;
    comment?: string | null;
    selectedToppings?: readonly YemeksepetiTopping[] | null;
    /** Already inside the top-level `discounts` → never added (K3). */
    discounts?: readonly YemeksepetiDiscount[] | null;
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

function optionsOf(toppings: readonly YemeksepetiTopping[] | null | undefined, path: string): DeliveryOrderOption[] {
  return (toppings ?? []).flatMap((t, i): DeliveryOrderOption[] => [
    { kind: t.type === 'EXTRA' ? 'extra' : 'choice', name: t.name, quantity: quantityOf(t.quantity ?? 1, `${path}.${i}.quantity`) },
    ...optionsOf(t.children, `${path}.${i}.children`),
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
      else theirs += share;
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
        name: p.name,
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

  const { vendor, platform } = sharesOf(order.discounts, flags);
  const tipCents = parseOptionalAmount(order.price.riderTip, 'price.riderTip') ?? 0;
  const grandTotal = parsePlatformAmount(order.price.grandTotal, 'price.grandTotal');
  // Whether the tip is inside the grand total is not documented: it is when that adds up.
  const expected = lines.reduce((s, l) => s + l.unitPriceCents * l.quantity, 0) + foreignFeesCents - vendor - platform;
  const tipInside = tipCents > 0 && grandTotal - expected === tipCents;
  const customerTotalCents = Math.max(0, grandTotal - foreignFeesCents - (tipInside ? tipCents : 0));

  let door: { cents: number; type: 'cash' | 'card' | null } | null = null;
  if (order.payment.status !== 'paid') {
    if (order.payment.status !== 'pending') throw new DeliveryOrderFormatError('payment.status');
    if (mode === 'platform') {
      // The platform's courier may pay the restaurant in cash; otherwise nothing changes hands here.
      const cents = parseOptionalAmount(order.price.payRestaurant, 'price.payRestaurant') ?? 0;
      if (cents > 0) door = { cents, type: 'cash' };
    } else {
      door = {
        cents: parseOptionalAmount(order.price.collectFromCustomer, 'price.collectFromCustomer') ?? grandTotal,
        type: toCollectType(order.payment.type),
      };
    }
  }

  const requested = textOrNull(
    mode === 'pickup' ? order.pickup?.pickupTime : mode === 'platform' ? order.delivery?.riderPickupTime : order.delivery?.expectedDeliveryTime,
  );
  const expiry = textOrNull(order.expiryDate);
  const shortCode = textOrNull(order.shortCode);
  return {
    externalId: order.token,
    externalCode: shortCode === null ? order.code : `${shortCode} (${order.code})`,
    externalSupplierId: null,
    externalVendorId: order.platformRestaurant.id,
    isTest: order.test,
    deliveryMode: mode,
    placedAt: parsePlatformDate(order.createdAt, 'createdAt'),
    expiresAt: expiry === null ? null : parsePlatformDate(expiry, 'expiryDate'),
    requestedFor: requested === null ? null : parsePlatformDate(requested, 'requestedFor'),
    ...settle({ lines, vendorDiscountCents: vendor, platformDiscountCents: platform, customerTotalCents, tipCents, door, flags }),
    paymentLabel: toPaymentLabel(order.payment.type),
    contact: {
      name: joinText([order.customer?.firstName, order.customer?.lastName], ' '),
      phone: textOrNull(order.customer?.mobilePhone),
      ...(mode === 'vendor' ? addressOf(order) : { address: null, directions: null }),
      note: textOrNull(order.comments?.customerComment),
    },
  };
}
