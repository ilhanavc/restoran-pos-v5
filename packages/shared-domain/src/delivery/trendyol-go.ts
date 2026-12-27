import {
  DeliveryOrderFormatError,
  joinText,
  parseOptionalAmount,
  parsePlatformAmount,
  parsePlatformDate,
  settle,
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
 * Uber Eats Trendyol Go — one package of `GET /packages/{packageId}` (documentation read
 * 2026-12-27), only the fields we use. Measured on both examples there: the unit price
 * includes the modifiers, and `totalPrice` leaves the delivery price out.
 */
export interface TrendyolGoDiscount {
  discountType?: string | null;
  amount?: { seller?: number | null; trendyol?: number | null; total?: number | null } | null;
  /** Percent of the discount that the restaurant pays. */
  sellerCoverageRatio?: number | null;
}

export interface TrendyolGoModifier {
  name: string;
  modifierProducts?: readonly TrendyolGoModifier[] | null;
  extraIngredients?: ReadonlyArray<{ name: string }> | null;
  removedIngredients?: ReadonlyArray<{ name: string }> | null;
}

export interface TrendyolGoPackage {
  id: string;
  supplierId: number;
  storeId: number;
  orderCode: string;
  orderNumber: string;
  storePickupSelected?: boolean | null;
  deliveryType: string;
  packageCreationDate: number;
  totalPrice: number;
  customer?: { firstName?: string | null; lastName?: string | null } | null;
  payment: {
    paymentType: string;
    mealCard?: { cardSourceType?: string | null } | null;
    onDelivery?: { paymentType?: string | null } | null;
  };
  address?: {
    firstName?: string | null;
    lastName?: string | null;
    address1?: string | null;
    address2?: string | null;
    neighborhood?: string | null;
    district?: string | null;
    city?: string | null;
    apartmentNumber?: string | null;
    floor?: string | null;
    doorNumber?: string | null;
    addressDescription?: string | null;
    phone?: string | null;
    countryPhoneCode?: string | null;
    pinCode?: string | null;
  } | null;
  lines: ReadonlyArray<
    TrendyolGoModifier & {
      productId: number;
      unitSellingPrice: number;
      /** One entry per unit. */
      items: ReadonlyArray<{
        packageItemId: string;
        isCancelled?: boolean | null;
        coupon?: TrendyolGoDiscount | null;
        promotions?: readonly TrendyolGoDiscount[] | null;
      }>;
    }
  >;
  customerNote?: string | null;
  testPackage?: boolean | null;
  coupon?: unknown;
  promotions?: unknown;
  totalDeliveryPrice?: number | null;
}

const ON_DELIVERY = 'PAY_WITH_ON_DELIVERY';
/** The platform fills fields it hides with its own name. */
const PLACEHOLDER = /(TGO|Trendyol|Trendyol Go)( -)? Yemek/i;

const real = (value: string | null | undefined): string | null => {
  const text = textOrNull(value);
  return text === null || PLACEHOLDER.test(text) ? null : text;
};

function modeOf(p: TrendyolGoPackage): DeliveryMode {
  if (p.storePickupSelected === true) return 'pickup';
  if (p.deliveryType === 'STORE') return 'vendor';
  if (p.deliveryType === 'GO') return 'platform';
  throw new DeliveryOrderFormatError('deliveryType');
}

function optionsOf(m: Omit<TrendyolGoModifier, 'name'>): DeliveryOrderOption[] {
  return [
    ...(m.modifierProducts ?? []).flatMap((c): DeliveryOrderOption[] => [{ kind: 'choice', name: c.name, quantity: 1 }, ...optionsOf(c)]),
    ...(m.extraIngredients ?? []).map((e): DeliveryOrderOption => ({ kind: 'extra', name: e.name, quantity: 1 })),
    ...(m.removedIngredients ?? []).map((r): DeliveryOrderOption => ({ kind: 'removed', name: r.name, quantity: 1 })),
  ];
}

/** Our share is always sent; the platform's may be empty and then follows from the ratio. */
function sharesOf(d: TrendyolGoDiscount, path: string): { vendor: number; platform: number; known: boolean } {
  const vendor = parseOptionalAmount(d.amount?.seller, `${path}.amount.seller`) ?? 0;
  const platform = parseOptionalAmount(d.amount?.trendyol, `${path}.amount.trendyol`);
  if (platform !== null) return { vendor, platform, known: true };
  const total = parseOptionalAmount(d.amount?.total, `${path}.amount.total`);
  if (total !== null && total >= vendor) return { vendor, platform: total - vendor, known: true };
  const ratio = d.sellerCoverageRatio ?? null;
  if (ratio !== null && ratio > 0 && ratio <= 100) {
    return { vendor, platform: Math.round((vendor * (100 - ratio)) / ratio), known: true };
  }
  // Free delivery with no share of ours touches no line of ours.
  return { vendor, platform: 0, known: vendor === 0 && d.discountType === 'FREE_SHIPPING' };
}

export function normalizeTrendyolGoOrder(p: TrendyolGoPackage): NormalizedDeliveryOrder {
  const mode = modeOf(p);
  const flags: DeliveryOrderFlag[] = [];
  const lines: DeliveryOrderLine[] = [];
  let vendor = 0;
  let platform = 0;

  p.lines.forEach((line, i) => {
    const live = line.items.filter((item) => item.isCancelled !== true);
    if (live.length === 0) return;
    lines.push({
      kind: 'food',
      externalProductId: String(line.productId),
      name: line.name,
      quantity: live.length,
      unitPriceCents: parsePlatformAmount(line.unitSellingPrice, `lines.${i}.unitSellingPrice`),
      note: null,
      options: optionsOf(line),
    });
    for (const item of live) {
      for (const discount of [item.coupon, ...(item.promotions ?? [])]) {
        if (discount === null || discount === undefined) continue;
        const share = sharesOf(discount, `lines.${i}.discount`);
        vendor += share.vendor;
        platform += share.platform;
        if (!share.known && !flags.includes('discount_share_unknown')) flags.push('discount_share_unknown');
      }
    }
  });
  if (lines.length === 0) throw new DeliveryOrderFormatError('lines');

  // Not documented whether `totalPrice` is before or after the discounts: equal to the lines = before.
  const foodCents = lines.reduce((s, l) => s + l.unitPriceCents * l.quantity, 0);
  const totalPrice = parsePlatformAmount(p.totalPrice, 'totalPrice');
  let customerTotalCents = totalPrice === foodCents ? Math.max(0, foodCents - vendor - platform) : totalPrice;

  const deliveryPrice = parseOptionalAmount(p.totalDeliveryPrice, 'totalDeliveryPrice') ?? 0;
  if (deliveryPrice > 0 && mode === 'vendor') {
    lines.push({ kind: 'fee', externalProductId: null, name: null, quantity: 1, unitPriceCents: deliveryPrice, note: null, options: [] });
    customerTotalCents += deliveryPrice;
  }

  const atDoor = p.payment.paymentType === ON_DELIVERY;
  const way = atDoor ? p.payment.onDelivery?.paymentType : (p.payment.mealCard?.cardSourceType ?? p.payment.paymentType);
  const a = p.address;
  return {
    externalId: p.id,
    externalCode: `${p.orderCode} (${p.orderNumber})`,
    externalSupplierId: String(p.supplierId),
    externalVendorId: String(p.storeId),
    isTest: p.testPackage === true,
    deliveryMode: mode,
    placedAt: parsePlatformDate(p.packageCreationDate, 'packageCreationDate'),
    expiresAt: null,
    requestedFor: null,
    ...settle({
      lines,
      vendorDiscountCents: vendor,
      platformDiscountCents: platform,
      customerTotalCents,
      tipCents: 0,
      // Their courier brings the money to them, not to us.
      door: atDoor && mode !== 'platform' ? { cents: customerTotalCents, type: toCollectType(way) } : null,
      flags,
    }),
    paymentLabel: toPaymentLabel(way),
    contact: {
      name: joinText([a?.firstName ?? p.customer?.firstName, a?.lastName ?? p.customer?.lastName], ' '),
      ...(mode === 'vendor'
        ? {
            // The number is a relay; the code connects the call to this order.
            phone: joinText([a?.countryPhoneCode, a?.phone, textOrNull(a?.pinCode) === null ? null : `(${a?.pinCode ?? ''})`], ' '),
            address: joinText([real(a?.address1), real(a?.address2), real(a?.apartmentNumber), real(a?.floor), real(a?.doorNumber), real(a?.neighborhood), real(a?.district), real(a?.city)], ', '),
            directions: real(a?.addressDescription),
          }
        : { phone: null, address: null, directions: null }),
      note: textOrNull(p.customerNote),
    },
  };
}
