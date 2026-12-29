import {
  DeliveryOrderFormatError,
  MAX_OPTION_DEPTH,
  joinText,
  parseOptionalAmount,
  parsePlatformAmount,
  parsePlatformDate,
  requireId,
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
  discountType?: string | null | undefined;
  amount?: { seller?: number | null | undefined; trendyol?: number | null | undefined; total?: number | null | undefined } | null | undefined;
  /** Percent of the discount that the restaurant pays. */
  sellerCoverageRatio?: number | null | undefined;
}

/** The same discounts once more, summed over the package. */
export interface TrendyolGoPackageDiscount extends TrendyolGoDiscount {
  totalSellerAmount?: number | null | undefined;
}

export interface TrendyolGoModifier {
  name: string;
  modifierProducts?: readonly TrendyolGoModifier[] | null | undefined;
  extraIngredients?: ReadonlyArray<{ name: string }> | null | undefined;
  removedIngredients?: ReadonlyArray<{ name: string }> | null | undefined;
}

export interface TrendyolGoPackage {
  id: string;
  supplierId: number;
  storeId: number;
  orderCode: string;
  orderNumber: string;
  storePickupSelected?: boolean | null | undefined;
  deliveryType: string;
  packageCreationDate: number;
  totalPrice: number;
  customer?: { firstName?: string | null | undefined; lastName?: string | null | undefined } | null | undefined;
  payment: {
    paymentType: string;
    mealCard?: { cardSourceType?: string | null | undefined } | null | undefined;
    onDelivery?: { paymentType?: string | null | undefined } | null | undefined;
  };
  address?: {
    firstName?: string | null | undefined;
    lastName?: string | null | undefined;
    address1?: string | null | undefined;
    address2?: string | null | undefined;
    neighborhood?: string | null | undefined;
    district?: string | null | undefined;
    city?: string | null | undefined;
    apartmentNumber?: string | null | undefined;
    floor?: string | null | undefined;
    doorNumber?: string | null | undefined;
    addressDescription?: string | null | undefined;
    phone?: string | null | undefined;
    countryPhoneCode?: string | null | undefined;
    pinCode?: string | null | undefined;
  } | null | undefined;
  lines: ReadonlyArray<
    TrendyolGoModifier & {
      productId: number;
      unitSellingPrice: number;
      /** One entry per unit. */
      items: ReadonlyArray<{
        packageItemId: string;
        isCancelled?: boolean | null | undefined;
        coupon?: TrendyolGoDiscount | null | undefined;
        promotions?: readonly TrendyolGoDiscount[] | null | undefined;
      }>;
    }
  >;
  customerNote?: string | null | undefined;
  testPackage?: boolean | null | undefined;
  coupon?: TrendyolGoPackageDiscount | null | undefined;
  promotions?: readonly TrendyolGoPackageDiscount[] | null | undefined;
  totalDeliveryPrice?: number | null | undefined;
}

const ON_DELIVERY = 'PAY_WITH_ON_DELIVERY';
/** Anything else is not taken as paid: cash would be missing without a trace. */
const PAID_ONLINE: ReadonlySet<string> = new Set(['PAY_WITH_CARD', 'PAY_WITH_MEAL_CARD']);
/** The platform fills fields it hides with its own name. */
const PLACEHOLDER = /(TGO|Trendyol|Trendyol Go)( -)? Yemek/i;

const real = (value: string | null | undefined): string | null => {
  const text = textOrNull(value);
  return text === null || PLACEHOLDER.test(text) ? null : text;
};

/**
 * The relay number comes complete ("0212 …"), with a country code beside it that is "+90", "90"
 * or even "TR". The code belongs in front only when the number has no start of its own.
 */
function dialable(phone: string | null | undefined, countryCode: string | null | undefined): string | null {
  const number = textOrNull(phone);
  if (number === null || /^[0+]/.test(number)) return number;
  const code = /^\+?(\d{1,3})$/.exec(textOrNull(countryCode) ?? '')?.[1];
  return code === undefined ? number : `+${code} ${number}`;
}

function modeOf(p: TrendyolGoPackage): DeliveryMode {
  if (p.storePickupSelected === true) return 'pickup';
  if (p.deliveryType === 'STORE') return 'vendor';
  if (p.deliveryType === 'GO') return 'platform';
  throw new DeliveryOrderFormatError('deliveryType');
}

function optionsOf(m: Omit<TrendyolGoModifier, 'name'>, path: string, depth = 0): DeliveryOrderOption[] {
  if (depth > MAX_OPTION_DEPTH) throw new DeliveryOrderFormatError(path);
  const option = (kind: DeliveryOrderOption['kind'], name: string): DeliveryOrderOption => ({ kind, name: textOrNull(name) ?? '?', quantity: 1 });
  return [
    ...(m.modifierProducts ?? []).flatMap((c) => [option('choice', c.name), ...optionsOf(c, path, depth + 1)]),
    ...(m.extraIngredients ?? []).map((e) => option('extra', e.name)),
    ...(m.removedIngredients ?? []).map((r) => option('removed', r.name)),
  ];
}

interface Shares {
  vendor: number;
  platform: number;
  /** false = a person has to look; what is not explained was counted as ours (K3). */
  known: boolean;
}

/** Any of the numbers may be empty; the ratio is the restaurant's part of the total. */
function sharesOf(d: TrendyolGoDiscount, path: string, deliveryIsOurs: boolean): Shares {
  const seller = parseOptionalAmount(d.amount?.seller, `${path}.amount.seller`);
  const platform = parseOptionalAmount(d.amount?.trendyol, `${path}.amount.trendyol`);
  const total = parseOptionalAmount(d.amount?.total, `${path}.amount.total`);
  if (d.discountType === 'FREE_SHIPPING' && !deliveryIsOurs) {
    // Their delivery: touches no line of ours, unless we were asked to pay for it.
    return { vendor: 0, platform: 0, known: seller === null || seller === 0 };
  }
  if (seller !== null && platform !== null) {
    if (total === null || seller + platform === total) return { vendor: seller, platform, known: true };
    return { vendor: Math.max(seller, total - platform), platform, known: false };
  }
  const ratio = d.sellerCoverageRatio ?? null;
  const ratioOk = ratio !== null && ratio >= 0 && ratio <= 100;
  if (total !== null) {
    if (seller !== null && seller <= total) return { vendor: seller, platform: total - seller, known: true };
    if (platform !== null && platform <= total) return { vendor: total - platform, platform, known: true };
    if (seller === null && platform === null && ratioOk) {
      const vendor = Math.round((total * ratio) / 100);
      return { vendor, platform: total - vendor, known: true };
    }
    return { vendor: Math.max(total, seller ?? 0), platform: 0, known: false };
  }
  if (seller !== null && seller > 0 && ratioOk && ratio > 0) {
    return { vendor: seller, platform: Math.round((seller * (100 - ratio)) / ratio), known: true };
  }
  return { vendor: seller ?? 0, platform: platform ?? 0, known: false };
}

/** The package repeats the discounts of its items → compared, never added. */
function packageDiscountMissing(p: TrendyolGoPackage, vendor: number, platform: number): boolean {
  const amounts = [p.coupon, ...(p.promotions ?? [])].flatMap((d, i) =>
    [d?.totalSellerAmount, d?.amount?.seller, d?.amount?.trendyol, d?.amount?.total].map(
      (value) => parseOptionalAmount(value, `packageDiscount.${i}`) ?? 0,
    ),
  );
  return vendor + platform === 0 && amounts.some((cents) => cents > 0);
}

/** Amd7 — not in the package: Trendyol Go said by e-mail (2026-12-29) that it cancels after seven minutes. */
const ANSWER_WITHIN_MS = 7 * 60_000;

export function normalizeTrendyolGoOrder(p: TrendyolGoPackage): NormalizedDeliveryOrder {
  const mode = modeOf(p);
  const flags: DeliveryOrderFlag[] = [];
  const lines: DeliveryOrderLine[] = [];
  let vendor = 0;
  let platform = 0;
  const flag = (name: DeliveryOrderFlag): void => {
    if (!flags.includes(name)) flags.push(name);
  };
  const deliveryPrice = parseOptionalAmount(p.totalDeliveryPrice, 'totalDeliveryPrice') ?? 0;
  const deliveryIsOurs = mode === 'vendor' && deliveryPrice > 0;

  p.lines.forEach((line, i) => {
    const live = line.items.filter((item) => item.isCancelled !== true);
    if (live.length === 0) return;
    lines.push({
      kind: 'food',
      externalProductId: String(line.productId),
      name: textOrNull(line.name),
      quantity: live.length,
      unitPriceCents: parsePlatformAmount(line.unitSellingPrice, `lines.${i}.unitSellingPrice`),
      note: null,
      options: optionsOf(line, `lines.${i}.modifierProducts`),
    });
    for (const item of live) {
      for (const discount of [item.coupon, ...(item.promotions ?? [])]) {
        if (discount === null || discount === undefined) continue;
        const share = sharesOf(discount, `lines.${i}.discount`, deliveryIsOurs);
        vendor += share.vendor;
        platform += share.platform;
        if (!share.known) flag('discount_share_unknown');
      }
    }
  });
  if (lines.length === 0) throw new DeliveryOrderFormatError('lines');
  if (packageDiscountMissing(p, vendor, platform)) flag('discount_share_unknown');

  // Not documented whether `totalPrice` is before or after the discounts: equal to the lines = before.
  const foodCents = lines.reduce((s, l) => s + l.unitPriceCents * l.quantity, 0);
  const totalPrice = parsePlatformAmount(p.totalPrice, 'totalPrice');
  let customerTotalCents = totalPrice === foodCents ? Math.max(0, foodCents - vendor - platform) : totalPrice;

  if (deliveryIsOurs) {
    lines.push({ kind: 'fee', externalProductId: null, name: null, quantity: 1, unitPriceCents: deliveryPrice, note: null, options: [] });
    customerTotalCents += deliveryPrice;
  }

  const doorWay = textOrNull(p.payment.onDelivery?.paymentType);
  const atDoor = p.payment.paymentType === ON_DELIVERY;
  const paidOnline = PAID_ONLINE.has(p.payment.paymentType) && doorWay === null;
  const label = atDoor ? doorWay : (textOrNull(p.payment.mealCard?.cardSourceType) ?? p.payment.paymentType);
  const a = p.address;
  const placedAt = parsePlatformDate(p.packageCreationDate, 'packageCreationDate');
  return {
    externalId: requireId(p.id, 512, 'externalId'),
    externalCode: requireId(`${p.orderCode} (${p.orderNumber})`, 255, 'externalCode'),
    externalSupplierId: String(p.supplierId),
    externalVendorId: String(p.storeId),
    isTest: p.testPackage === true,
    deliveryMode: mode,
    placedAt,
    expiresAt: new Date(placedAt.getTime() + ANSWER_WITHIN_MS),
    requestedFor: null,
    ...settle({
      lines,
      vendorDiscountCents: vendor,
      platformDiscountCents: platform,
      customerTotalCents,
      tipCents: 0,
      // Their courier brings the money to them, not to us.
      // Neither clearly paid nor clearly at the door → no way is written, a person decides.
      door: paidOnline || mode === 'platform' ? null : { cents: customerTotalCents, type: atDoor ? toCollectType(doorWay) : null },
      flags,
    }),
    paymentLabel: toPaymentLabel(label),
    contact: {
      name: joinText([a?.firstName ?? p.customer?.firstName, a?.lastName ?? p.customer?.lastName], ' '),
      ...(mode === 'vendor'
        ? {
            // The number is a relay; the code connects the call to this order.
            phone: joinText([dialable(a?.phone, a?.countryPhoneCode), textOrNull(a?.pinCode) === null ? null : `(${a?.pinCode ?? ''})`], ' '),
            address: joinText([real(a?.address1), real(a?.address2), real(a?.apartmentNumber), real(a?.floor), real(a?.doorNumber), real(a?.neighborhood), real(a?.district), real(a?.city)], ', '),
            directions: real(a?.addressDescription),
          }
        : { phone: null, address: null, directions: null }),
      note: textOrNull(p.customerNote),
    },
  };
}
