import { z } from 'zod';
import { DeliveryOrderFormatError, type TrendyolGoModifier, type TrendyolGoPackage, type YemeksepetiOrder, type YemeksepetiTopping } from '@restoran-pos/shared-domain';

/**
 * ADR-067 K6.5 — shape of what the platforms send. Unknown fields are dropped on purpose
 * (both platforms add new ones without notice); a known field of the wrong kind is an
 * error that names the field, never the value.
 */
const text = z.string().nullish();
/** Documented as text, but a number is no reason to lose an order. */
const amount = z.union([z.string(), z.number()]).transform(String);
const optionalAmount = amount.nullish();
const number = z.number().nullish();

const discount = z.object({
  name: text,
  amount,
  sponsorships: z.array(z.object({ sponsor: z.string(), amount })).nullish(),
});

const topping: z.ZodType<YemeksepetiTopping, z.ZodTypeDef, unknown> = z.lazy(() =>
  z.object({
    name: z.string(),
    quantity: z.union([z.string(), z.number()]).nullish(),
    type: text,
    children: z.array(topping).nullish(),
  }),
);

export const YemeksepetiOrderSchema = z.object({
  token: z.string(),
  code: z.string(),
  shortCode: text,
  comments: z.object({ customerComment: text }).nullish(),
  createdAt: z.string(),
  customer: z.object({ firstName: text, lastName: text, mobilePhone: text }).nullish(),
  delivery: z
    .object({
      address: z
        .object({
          street: text, number: text, building: text, entrance: text, floor: text, flatNumber: text, intercom: text,
          deliveryArea: text, deliveryMainArea: text, city: text, deliveryInstructions: text,
        })
        .nullish(),
      expectedDeliveryTime: text,
      riderPickupTime: text,
    })
    .nullish(),
  pickup: z.object({ pickupTime: text }).nullish(),
  discounts: z.array(discount).nullish().transform((d) => d ?? []),
  expeditionType: z.string(),
  expiryDate: text,
  payment: z.object({ status: z.string(), type: z.string() }),
  test: z.boolean(),
  platformRestaurant: z.object({ id: z.string() }),
  price: z.object({
    grandTotal: amount,
    deliveryFees: z.array(z.object({ name: text, value: z.number() })).nullish(),
    riderTip: optionalAmount,
    collectFromCustomer: optionalAmount,
    payRestaurant: optionalAmount,
  }),
  products: z.array(
    z.object({
      id: text, remoteCode: text, name: z.string(), paidPrice: amount, quantity: z.union([z.string(), z.number()]).transform(String),
      comment: text, selectedToppings: z.array(topping).nullish(),
    }),
  ),
  callbackUrls: z
    .object({ orderAcceptedUrl: text, orderRejectedUrl: text, orderPickedUpUrl: text, orderPreparedUrl: text })
    .nullish(),
}) satisfies z.ZodType<YemeksepetiOrder, z.ZodTypeDef, unknown>;

/** The list of the platform may grow; what we do not know is acknowledged and ignored. */
export const YemeksepetiStatusSchema = z.object({ status: z.string().max(100) });

const share = z.object({
  discountType: text,
  amount: z.object({ seller: number, trendyol: number, total: number }).nullish(),
  sellerCoverageRatio: number,
});
const packageShare = share.extend({ totalSellerAmount: number });
const ingredient = z.array(z.object({ name: z.string() })).nullish();
const modifier: z.ZodType<TrendyolGoModifier, z.ZodTypeDef, unknown> = z.lazy(() =>
  z.object({ name: z.string(), modifierProducts: z.array(modifier).nullish(), extraIngredients: ingredient, removedIngredients: ingredient }),
);

export const TrendyolGoPackageSchema = z.object({
  id: z.string(),
  supplierId: z.number().int(),
  storeId: z.number().int(),
  orderCode: z.string(),
  orderNumber: z.string(),
  packageStatus: z.string(),
  cancelInfo: z.object({ reasonCode: number }).nullish(),
  storePickupSelected: z.boolean().nullish(),
  deliveryType: z.string(),
  packageCreationDate: z.number(),
  totalPrice: z.number(),
  customer: z.object({ firstName: text, lastName: text }).nullish(),
  payment: z.object({
    paymentType: z.string(),
    mealCard: z.object({ cardSourceType: text }).nullish(),
    onDelivery: z.object({ paymentType: text }).nullish(),
  }),
  address: z
    .object({
      firstName: text, lastName: text, address1: text, address2: text, neighborhood: text, district: text, city: text,
      apartmentNumber: text, floor: text, doorNumber: text, addressDescription: text, phone: text, countryPhoneCode: text, pinCode: text,
    })
    .nullish(),
  lines: z.array(
    z.object({
      name: z.string(),
      productId: z.number(),
      unitSellingPrice: z.number(),
      modifierProducts: z.array(modifier).nullish(),
      extraIngredients: ingredient,
      removedIngredients: ingredient,
      items: z.array(
        z.object({ packageItemId: z.string(), isCancelled: z.boolean().nullish(), coupon: share.nullish(), promotions: z.array(share).nullish() }),
      ),
    }),
  ),
  customerNote: text,
  testPackage: z.boolean().nullish(),
  coupon: packageShare.nullish(),
  promotions: z.array(packageShare).nullish(),
  totalDeliveryPrice: number,
}) satisfies z.ZodType<TrendyolGoPackage, z.ZodTypeDef, unknown>;
export type TrendyolGoPackageBody = z.infer<typeof TrendyolGoPackageSchema>;

/** All we take from a webhook of Trendyol Go: which package, and of which shop (K6.1). */
export const TrendyolGoEventSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9]{1,128}$/),
  supplierId: z.number().int().positive().nullish(),
  storeId: z.number().int().positive().nullish(),
});

const MAX_DEPTH = 40;

/** Counted without recursion, before zod recurses into it: a deep body must not crash the process. */
export function isTooDeep(value: unknown): boolean {
  let level: unknown[] = [value];
  for (let depth = 0; level.length > 0; depth += 1) {
    if (depth > MAX_DEPTH) return true;
    level = level.flatMap((v) => (typeof v === 'object' && v !== null ? Object.values(v) : []));
  }
  return false;
}

export function parseBody<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, body: unknown): T {
  if (isTooDeep(body)) throw new DeliveryOrderFormatError('depth');
  const result = schema.safeParse(body);
  if (result.success) return result.data;
  // A record key could be a value; our schemas have fixed keys and indexes only.
  throw new DeliveryOrderFormatError(result.error.issues[0]?.path.join('.') || 'body');
}
