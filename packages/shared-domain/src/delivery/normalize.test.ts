import { describe, expect, it } from 'vitest';
import { DeliveryOrderFormatError, deliveryPayments, doorShortCents, autoAcceptBlocker } from './normalize.js';
import type { NormalizedDeliveryOrder } from './normalize.js';
import { normalizeTrendyolGoOrder, type TrendyolGoPackage } from './trendyol-go.js';
import { normalizeYemeksepetiOrder, type YemeksepetiOrder } from './yemeksepeti.js';

/** What every order must satisfy, whatever the platform sent (CHECKs of migration 093). */
function expectSound(o: NormalizedDeliveryOrder): void {
  const lines = o.lines.reduce((s, l) => s + l.unitPriceCents * l.quantity, 0);
  expect(lines - o.vendorDiscountCents).toBe(o.saleTotalCents);
  expect(o.saleTotalCents + o.collectExtraCents).toBe(o.collectCents + o.platformDueCents);
  for (const cents of [o.saleTotalCents, o.vendorDiscountCents, o.platformDiscountCents, o.collectCents, o.collectExtraCents, o.platformDueCents]) {
    expect(Number.isInteger(cents) && cents >= 0).toBe(true);
  }
  expect(o.collectExtraCents).toBeLessThanOrEqual(o.collectCents);
  expect(o.externalId).toMatch(/^.{1,512}$/);
  expect(o.externalCode).toMatch(/^.{1,255}$/);
  if (o.paymentLabel !== null) expect(o.paymentLabel).toMatch(/^[A-Za-z0-9_]{1,64}$/);
  if (o.collectCents === 0) expect(o.collectType).toBeNull();
  else expect(o.collectType !== null || o.flags.includes('payment_unclear')).toBe(true);
}

describe('Yemeksepeti', () => {
  /** 100 TL of food, delivered by the restaurant, 10 TL off by each side: the example of K3. */
  const base = (over: Partial<YemeksepetiOrder> = {}): YemeksepetiOrder => ({
    token: '5f373562-591a-4db9-8609-7eec7880f28d',
    code: 'n0s1-w0k1',
    shortCode: '42',
    comments: { customerComment: 'Zile basmayın' },
    createdAt: '2026-12-27T17:00:00.000Z',
    customer: { firstName: 'Ayşe', lastName: 'Yılmaz', mobilePhone: '+90 850 000 00 00' },
    delivery: {
      address: { street: 'Çarşı Cad.', number: '12', floor: '3', flatNumber: '7', deliveryArea: 'Mürefte', city: 'Tekirdağ', deliveryInstructions: 'Fırının üstü' },
      expectedDeliveryTime: '2026-12-27T17:50:00.000Z',
      riderPickupTime: null,
    },
    discounts: [{ name: 'Kampanya', amount: '20.00', sponsorships: [{ sponsor: 'PLATFORM', amount: '10' }, { sponsor: 'VENDOR', amount: '10' }] }],
    expeditionType: 'delivery',
    expiryDate: '2026-12-27T17:15:00.000Z',
    payment: { status: 'paid', type: 'online' },
    test: false,
    platformRestaurant: { id: 'c232' },
    price: { grandTotal: '80.00', deliveryFees: [], riderTip: null, collectFromCustomer: '', payRestaurant: '' },
    products: [
      {
        id: 'p1', name: 'Kıymalı Pide', paidPrice: '100.00', quantity: '2', comment: 'Az pişmiş',
        selectedToppings: [{ name: 'Kaşar', quantity: 1, type: 'EXTRA', children: [{ name: 'Bol', quantity: 1, children: [] }] }],
      },
    ],
    ...over,
  });

  it('paid online: the whole sale is owed by the platform', () => {
    const o = normalizeYemeksepetiOrder(base());
    expectSound(o);
    expect(o).toMatchObject({
      externalId: '5f373562-591a-4db9-8609-7eec7880f28d', externalCode: '42 (n0s1-w0k1)', externalVendorId: 'c232',
      deliveryMode: 'vendor', saleTotalCents: 9000, vendorDiscountCents: 1000, platformDiscountCents: 1000,
      collectCents: 0, platformDueCents: 9000, collectType: null, flags: [], isTest: false,
    });
    expect(o.lines).toEqual([
      {
        kind: 'food', externalProductId: 'p1', name: 'Kıymalı Pide', quantity: 2, unitPriceCents: 5000, note: 'Az pişmiş',
        options: [{ kind: 'extra', name: 'Kaşar', quantity: 1 }, { kind: 'choice', name: 'Bol', quantity: 1 }],
      },
    ]);
    expect(o.contact).toEqual({
      name: 'Ayşe Yılmaz', phone: '+90 850 000 00 00', address: 'Çarşı Cad. 12, Kat 3, Daire 7, Mürefte, Tekirdağ',
      directions: 'Fırının üstü', note: 'Zile basmayın',
    });
    expect(o.expiresAt?.toISOString()).toBe('2026-12-27T17:15:00.000Z');
  });

  it('cash at the door: 80 in the drawer, 10 owed by the platform', () => {
    const o = normalizeYemeksepetiOrder(base({ payment: { status: 'pending', type: 'cash' }, price: { ...base().price, collectFromCustomer: '80.00' } }));
    expectSound(o);
    expect(o).toMatchObject({ saleTotalCents: 9000, collectCents: 8000, platformDueCents: 1000, collectType: 'cash', flags: [] });
    expect(deliveryPayments(o)).toEqual([{ type: 'cash', amountCents: 8000 }, { type: 'platform', amountCents: 1000 }]);
  });

  it('less at the door than the bill: flagged, the rest is not lost', () => {
    const o = normalizeYemeksepetiOrder(base({ payment: { status: 'pending', type: 'cash' }, price: { ...base().price, collectFromCustomer: '50.00' } }));
    expectSound(o);
    expect(o).toMatchObject({ saleTotalCents: 9000, collectCents: 5000, platformDueCents: 4000, flags: ['amount_mismatch'] });
  });

  it('their courier pays us in cash, or not at all', () => {
    const rider = (payRestaurant: string): NormalizedDeliveryOrder =>
      normalizeYemeksepetiOrder(
        base({ delivery: { address: null, riderPickupTime: '2026-12-27T17:35:00Z' }, payment: { status: 'pending', type: 'cash' }, price: { ...base().price, payRestaurant } }),
      );
    expect(rider('')).toMatchObject({ collectCents: 0, platformDueCents: 9000, collectType: null, flags: [] });
    expect(rider('80.00')).toMatchObject({ collectCents: 8000, platformDueCents: 1000, collectType: 'cash', flags: [] });
  });

  it('a tip taken at the door is not a sale', () => {
    const o = normalizeYemeksepetiOrder(
      base({ payment: { status: 'pending', type: 'Cash on delivery' }, price: { ...base().price, grandTotal: '85.00', riderTip: '5.00', collectFromCustomer: '85.00' } }),
    );
    expectSound(o);
    expect(o).toMatchObject({ saleTotalCents: 9000, collectCents: 8500, collectExtraCents: 500, platformDueCents: 1000, flags: [] });
    expect(deliveryPayments(o)).toEqual([{ type: 'cash', amountCents: 8000 }, { type: 'platform', amountCents: 1000 }]);
  });

  it('more at the door than the bill and the tip explain is flagged', () => {
    const o = normalizeYemeksepetiOrder(
      base({ payment: { status: 'pending', type: 'cash' }, price: { ...base().price, grandTotal: '80.00', riderTip: '5.00', collectFromCustomer: '95.00' } }),
    );
    expectSound(o);
    expect(o).toMatchObject({ collectExtraCents: 1500, flags: ['amount_mismatch'] });
  });

  it.each([
    ['vendor', { price: { ...base().price, collectFromCustomer: '80.00' } }],
    ['platform', { delivery: { address: null, riderPickupTime: '2026-12-27T17:35:00Z' }, price: { ...base().price, payRestaurant: '80.00' } }],
  ])('"paid" but money at the door (%s): a person decides, nothing is written as cash', (_mode, over) => {
    const o = normalizeYemeksepetiOrder(base({ payment: { status: 'paid', type: 'cash' }, ...over }));
    expectSound(o);
    expect(o).toMatchObject({ collectCents: 8000, collectType: null, flags: ['payment_unclear'] });
    expect(() => deliveryPayments(o)).toThrow('payment_unclear');
  });

  it.each(['CHAIN', 'Vendor', ''])('a sponsor we do not know (%j) counts as ours and is flagged', (sponsor) => {
    const o = normalizeYemeksepetiOrder(base({ discounts: [{ amount: '20.00', sponsorships: [{ sponsor, amount: '20' }] }] }));
    expectSound(o);
    expect(o).toMatchObject({ saleTotalCents: 8000, platformDiscountCents: 0, flags: ['discount_share_unknown'] });
  });

  it('a platform discount that also covers its own delivery fee does not raise our sale', () => {
    const o = normalizeYemeksepetiOrder(
      base({
        delivery: { address: null, riderPickupTime: '2026-12-27T17:35:00Z' },
        discounts: [{ amount: '115.00', sponsorships: [{ sponsor: 'PLATFORM', amount: '115' }] }],
        price: { ...base().price, grandTotal: '0.00', deliveryFees: [{ name: 'Teslimat', value: 15 }] },
      }),
    );
    expectSound(o);
    expect(o).toMatchObject({ saleTotalCents: 10000, platformDueCents: 10000, platformDiscountCents: 10000, flags: [] });
    expect(o.contact.phone).toBeNull();
  });

  it('the same with a tip for their courier: the tip is no sale either', () => {
    const o = normalizeYemeksepetiOrder(
      base({
        delivery: { address: null, riderPickupTime: '2026-12-27T17:35:00Z' },
        discounts: [{ amount: '115.00', sponsorships: [{ sponsor: 'PLATFORM', amount: '115' }] }],
        price: { ...base().price, grandTotal: '5.00', riderTip: '5.00', deliveryFees: [{ name: 'Teslimat', value: 15 }] },
      }),
    );
    expectSound(o);
    expect(o).toMatchObject({ saleTotalCents: 10000, platformDueCents: 10000, flags: [] });
  });

  it('the delivery fee is ours only when we deliver', () => {
    const price = { ...base().price, grandTotal: '95.00', deliveryFees: [{ name: 'Teslimat', value: 15 }] };
    const own = normalizeYemeksepetiOrder(base({ price }));
    expectSound(own);
    expect(own).toMatchObject({ saleTotalCents: 10500, flags: [] });
    expect(own.lines[1]).toMatchObject({ kind: 'fee', name: 'Teslimat', quantity: 1, unitPriceCents: 1500 });

    const rider = normalizeYemeksepetiOrder(base({ price, delivery: { address: null, riderPickupTime: '2026-12-27T17:35:00.000Z' } }));
    expectSound(rider);
    expect(rider).toMatchObject({ deliveryMode: 'platform', saleTotalCents: 9000, flags: [] });
    expect(rider.lines).toHaveLength(1);
    expect(rider.contact.address).toBeNull();
    expect(rider.requestedFor?.toISOString()).toBe('2026-12-27T17:35:00.000Z');
  });

  it('the discount of a product is inside the total and is not taken twice', () => {
    const products = [{ ...base().products[0]!, discounts: [{ name: 'Kampanya', amount: '20.00' }] }];
    expect(normalizeYemeksepetiOrder(base({ products })).vendorDiscountCents).toBe(1000);
  });

  it('uneven shares: only ours lowers the sale, a third party pays like the platform', () => {
    const sponsorships = [{ sponsor: 'VENDOR', amount: '3.50' }, { sponsor: 'PLATFORM', amount: '12' }, { sponsor: 'THIRD_PARTY', amount: '4.50' }];
    const o = normalizeYemeksepetiOrder(base({ discounts: [{ name: 'X', amount: '20.00', sponsorships }] }));
    expectSound(o);
    expect(o).toMatchObject({ saleTotalCents: 9650, vendorDiscountCents: 350, platformDiscountCents: 1650, flags: [] });
  });

  it('a discount without shares counts as ours and is flagged', () => {
    const o = normalizeYemeksepetiOrder(base({ discounts: [{ name: 'X', amount: '20.00' }] }));
    expectSound(o);
    expect(o).toMatchObject({ saleTotalCents: 8000, vendorDiscountCents: 2000, platformDiscountCents: 0, flags: ['discount_share_unknown'] });
  });

  it.each([
    ['more', '83.00', 9300, 1000, 300],
    ['less', '77.50', 8750, 1250, 0],
  ])('the platform says %s than the lines: the order still comes, flagged', (_name, grandTotal, sale, vendorDiscount, difference) => {
    const o = normalizeYemeksepetiOrder(base({ price: { ...base().price, grandTotal } }));
    expectSound(o);
    expect(o).toMatchObject({ saleTotalCents: sale, vendorDiscountCents: vendorDiscount, flags: ['amount_mismatch'] });
    expect(o.lines.filter((l) => l.kind === 'difference').map((l) => l.unitPriceCents)).toEqual(difference === 0 ? [] : [difference]);
  });

  it('a price that does not divide by the quantity keeps every kuruş', () => {
    const o = normalizeYemeksepetiOrder(
      base({ discounts: [], products: [{ id: 'p', name: 'Ayran', paidPrice: '100.00', quantity: '3', selectedToppings: [] }], price: { ...base().price, grandTotal: '100.00' } }),
    );
    expectSound(o);
    expect(o.lines.map((l) => [l.quantity, l.unitPriceCents])).toEqual([[2, 3333], [1, 3334]]);
    expect(o.flags).toEqual([]);
  });

  it('an unknown way to pay at the door is flagged, never guessed as cash', () => {
    const o = normalizeYemeksepetiOrder(base({ payment: { status: 'pending', type: 'kripto' }, price: { ...base().price, collectFromCustomer: '80.00' } }));
    expectSound(o);
    expect(o).toMatchObject({ collectType: null, flags: ['payment_unclear'] });
    expect(() => deliveryPayments(o)).toThrow('payment_unclear');
  });

  it.each([['Kapıda Kredi Kartı', 'card'], ['Multinet', 'card'], ['nakit', 'cash'], ['cash', 'cash'], ['Cashless card', 'card']])('%s → %s', (type, expected) => {
    expect(normalizeYemeksepetiOrder(base({ payment: { status: 'pending', type } })).collectType).toBe(expected);
  });

  it('the payment label holds nothing but code characters', () => {
    expect(normalizeYemeksepetiOrder(base({ payment: { status: 'paid', type: 'Kapıda ödeme: Ayşe' } })).paymentLabel).toMatch(/^[A-Za-z0-9_]{1,64}$/);
  });

  it.each([
    ['quantity', { products: [{ ...base().products[0]!, quantity: '1.5' }] }, 'products.0.quantity'],
    ['amount', { price: { ...base().price, grandTotal: '80,00' } }, 'price.grandTotal'],
    ['date', { createdAt: 'dün' }, 'createdAt'],
    ['no products', { products: [] }, 'products'],
    ['sum above the column', { products: Array.from({ length: 22 }, () => ({ ...base().products[0]!, paidPrice: '1000000.00' })) }, 'total'],
    ['empty id', { token: ' ' }, 'externalId'],
    ['code too long once joined', { code: 'x'.repeat(250), shortCode: '12345678' }, 'externalCode'],
  ])('unreadable %s: the error names the field, never the value (K6.7)', (_n, over, path) => {
    let error: unknown;
    try {
      normalizeYemeksepetiOrder(base(over as Partial<YemeksepetiOrder>));
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(DeliveryOrderFormatError);
    expect((error as DeliveryOrderFormatError).path).toBe(path);
    expect((error as Error).message).not.toMatch(/80,00|dün|1\.5/);
  });
});

describe('hostile text', () => {
  const order = (over: Partial<YemeksepetiOrder>): YemeksepetiOrder => ({
    token: 't', code: 'c', createdAt: '2026-12-27T17:00:00Z', discounts: [], expeditionType: 'pickup', payment: { status: 'paid', type: 'online' }, test: false,
    platformRestaurant: { id: 'v' }, price: { grandTotal: '1.00' }, products: [{ name: 'A', paidPrice: '1.00', quantity: '1' }], ...over,
  });

  it('control characters and half an emoji never reach the database or the printer', () => {
    const o = normalizeYemeksepetiOrder(
      order({ comments: { customerComment: 'a\u0000b\u001b@\nc \ud83d' }, products: [{ name: 'Pi\u0000de 🍕', paidPrice: '1.00', quantity: '1', comment: '\udd00x' }] }),
    );
    expect(o.contact.note).toBe('a b @ c \ufffd');
    expect(o.lines[0]).toMatchObject({ name: 'Pi de 🍕', note: '\ufffdx' });
  });

  it('a long run of underscores in the payment type costs nothing', () => {
    const started = Date.now();
    normalizeYemeksepetiOrder(order({ payment: { status: 'paid', type: `a${'_'.repeat(200_000)}a` } }));
    expect(Date.now() - started).toBeLessThan(500);
  });

  it('nesting beyond the documented depth is a format error, not a crash', () => {
    let topping: { name: string; children: object[] } = { name: 'x', children: [] };
    for (let i = 0; i < 10_000; i += 1) topping = { name: 'x', children: [topping] };
    const products = [{ name: 'A', paidPrice: '1.00', quantity: '1', selectedToppings: [topping] }] as YemeksepetiOrder['products'];
    expect(() => normalizeYemeksepetiOrder(order({ products }))).toThrow(DeliveryOrderFormatError);
  });
});

describe('Uber Eats Trendyol Go', () => {
  const item = (over: object = {}): TrendyolGoPackage['lines'][number]['items'][number] => ({ packageItemId: '1', isCancelled: false, coupon: null, promotions: [], ...over });
  const line = (name: string, unit: number, count: number, over: object = {}): TrendyolGoPackage['lines'][number] => ({
    name, unitSellingPrice: unit, productId: 1, items: Array.from({ length: count }, () => item()),
    modifierProducts: [], extraIngredients: [], removedIngredients: [], ...over,
  });
  /** The first example of the documentation, 602,70 TL (names shortened). */
  const model1 = (over: Partial<TrendyolGoPackage> = {}): TrendyolGoPackage => ({
    id: '4dc2e957', supplierId: 107385, storeId: 153, orderCode: '1E1', orderNumber: '1199521762', storePickupSelected: false,
    deliveryType: 'STORE', packageCreationDate: 1783520347138, totalPrice: 602.7, customer: { firstName: 'Oms', lastName: 'M' },
    payment: { paymentType: 'PAY_WITH_CARD', mealCard: null, onDelivery: null },
    address: {
      firstName: 'Oms', lastName: 'Meal', address1: 'Gündoğdu Koleji Yanı', address2: 'İş Adresi', neighborhood: 'Caferağa', district: 'Kadıköy', city: 'İstanbul',
      apartmentNumber: 'TGO Yemek', floor: '2TGO Yemek', doorNumber: 'TGO Yemek', addressDescription: 'ISA2', phone: '5554443322', countryPhoneCode: '+90', pinCode: '673985557',
    },
    lines: [
      line('Big King Menü', 145, 2, { modifierProducts: [{ name: 'Patates (Kova)', price: 30, modifierProducts: [], extraIngredients: [], removedIngredients: [{ name: 'Tuz' }] }], extraIngredients: [{ name: 'Peynir' }] }),
      line('Çiğ Köfte Menü', 75, 2),
      line('Tavuklu Pilav', 81.35, 2),
    ],
    customerNote: 'Servis İstiyorum', testPackage: false, coupon: null, promotions: null, totalDeliveryPrice: null, ...over,
  });

  it('has to be answered within seven minutes of the order, whenever we see it (Amd7)', () => {
    const o = normalizeTrendyolGoOrder(model1({ packageCreationDate: Date.UTC(2026, 11, 29, 10, 32, 30) }));
    expect([o.placedAt.toISOString(), o.expiresAt?.toISOString()]).toEqual(['2026-12-29T10:32:30.000Z', '2026-12-29T10:39:30.000Z']);
  });

  it('the first example of the documentation adds up to the kuruş', () => {
    const o = normalizeTrendyolGoOrder(model1());
    expectSound(o);
    expect(o).toMatchObject({
      externalId: '4dc2e957', externalCode: '1E1 (1199521762)', externalSupplierId: '107385', externalVendorId: '153', deliveryMode: 'vendor',
      saleTotalCents: 60270, platformDueCents: 60270, collectCents: 0, flags: [],
    });
    expect(o.lines.map((l) => [l.name, l.quantity, l.unitPriceCents])).toEqual([['Big King Menü', 2, 14500], ['Çiğ Köfte Menü', 2, 7500], ['Tavuklu Pilav', 2, 8135]]);
    expect(o.lines[0]?.options).toEqual([
      { kind: 'choice', name: 'Patates (Kova)', quantity: 1 }, { kind: 'removed', name: 'Tuz', quantity: 1 }, { kind: 'extra', name: 'Peynir', quantity: 1 },
    ]);
    // Placeholders of the platform are not an address.
    expect(o.contact).toEqual({
      name: 'Oms Meal', phone: '+90 5554443322 (673985557)', address: 'Gündoğdu Koleji Yanı, İş Adresi, Caferağa, Kadıköy, İstanbul', directions: 'ISA2', note: 'Servis İstiyorum',
    });
  });

  it.each([
    // As the first real order had it (28 December 2026): the number is complete, the code is a second one.
    ['0212 365 34 03', '90', '0212 365 34 03 (1199521762)'],
    ['0850 241 9090', 'TR', '0850 241 9090 (1199521762)'],
    ['+90 212 365 34 03', '+90', '+90 212 365 34 03 (1199521762)'],
    ['5554443322', '90', '+90 5554443322 (1199521762)'],
    ['5554443322', 'TR', '5554443322 (1199521762)'],
    ['5554443322', null, '5554443322 (1199521762)'],
  ])('a number that can be dialled: %s with code %s', (phone, countryPhoneCode, expected) => {
    const o = normalizeTrendyolGoOrder(model1({ address: { firstName: 'Oms', address1: 'A', phone, countryPhoneCode, pinCode: '1199521762' } }));
    expect(o.contact.phone).toBe(expected);
  });

  it('the delivery price is outside totalPrice and is ours', () => {
    const o = normalizeTrendyolGoOrder(model1({ totalDeliveryPrice: 15.99 }));
    expectSound(o);
    expect(o).toMatchObject({ saleTotalCents: 61869, flags: [] });
    expect(o.lines.at(-1)).toMatchObject({ kind: 'fee', name: null, unitPriceCents: 1599 });
  });

  it('delivered by the platform: no contact, no money at the door', () => {
    const o = normalizeTrendyolGoOrder(
      model1({ deliveryType: 'GO', payment: { paymentType: 'PAY_WITH_ON_DELIVERY', mealCard: null, onDelivery: { paymentType: 'CASH' } }, address: { firstName: 'Oms', lastName: 'Meal', address1: 'TGO Yemek', city: 'TGO Yemek', phone: '0212 365 34 03' } }),
    );
    expectSound(o);
    expect(o).toMatchObject({ deliveryMode: 'platform', collectCents: 0, platformDueCents: 60270, flags: [] });
    expect(o.contact).toMatchObject({ name: 'Oms Meal', phone: null, address: null });
  });

  it.each([['CASH', 'cash'], ['CARD', 'card'], ['SODEXO_CODE', 'card'], ['TOKENFLEX_MOBILE', 'card']])('at the door: %s → %s', (paymentType, expected) => {
    const o = normalizeTrendyolGoOrder(model1({ payment: { paymentType: 'PAY_WITH_ON_DELIVERY', mealCard: null, onDelivery: { paymentType } } }));
    expectSound(o);
    expect(o).toMatchObject({ collectCents: 60270, platformDueCents: 0, collectType: expected, paymentLabel: paymentType, flags: [] });
  });

  const discounted = (amount: object, ratio: number | null): TrendyolGoPackage['lines'] => [
    line('Pide', 100, 1, { items: [item({ coupon: { amount, sellerCoverageRatio: ratio } })] }),
  ];
  it.each<[string, object, number | null, number, number, string[]]>([
    ['both shares given', { seller: 10, trendyol: 10, total: 20 }, 50, 1000, 1000, []],
    ['platform share empty, ratio known', { seller: 10, trendyol: null, total: null }, 50, 1000, 1000, []],
    ['all ours', { seller: 1.72, trendyol: null, total: null }, 100, 172, 0, []],
    ['no ratio either', { seller: 10, trendyol: null, total: null }, null, 1000, 0, ['discount_share_unknown']],
    ['our share empty, all ours by ratio', { seller: null, trendyol: null, total: 20 }, 100, 2000, 0, []],
    ['our share empty, half by ratio', { seller: null, trendyol: null, total: 20 }, 50, 1000, 1000, []],
    ['our share empty, no ratio', { seller: null, trendyol: null, total: 20 }, null, 2000, 0, ['discount_share_unknown']],
    ['our share empty, theirs known', { seller: null, trendyol: 5, total: 20 }, null, 1500, 500, []],
    ['shares below the total', { seller: 10, trendyol: 5, total: 20 }, 50, 1500, 500, ['discount_share_unknown']],
    ['everything empty', { seller: null, trendyol: null, total: null }, 50, 0, 0, ['discount_share_unknown']],
  ])('discount, %s — the same whether totalPrice is before or after it', (_n, amount, ratio, vendor, platform, flags) => {
    for (const totalPrice of [100, (10000 - vendor - platform) / 100]) {
      const o = normalizeTrendyolGoOrder(model1({ lines: discounted(amount, ratio), totalPrice }));
      expectSound(o);
      expect(o).toMatchObject({ vendorDiscountCents: vendor, platformDiscountCents: platform, saleTotalCents: 10000 - vendor, flags });
    }
  });

  it('promotions of an item count like its coupon', () => {
    const items = [item({ coupon: { amount: { seller: 5, trendyol: 0, total: 5 } }, promotions: [{ amount: { seller: 3, trendyol: 2, total: 5 } }] })];
    const o = normalizeTrendyolGoOrder(model1({ lines: [line('Pide', 100, 1, { items })], totalPrice: 90 }));
    expectSound(o);
    expect(o).toMatchObject({ vendorDiscountCents: 800, platformDiscountCents: 200, saleTotalCents: 9200, flags: [] });
  });

  it('a discount only on the package is not lost silently, and is not added to the one on the items', () => {
    const top = { description: 'Coupon', totalSellerAmount: 20 };
    expect(normalizeTrendyolGoOrder(model1({ coupon: top })).flags).toEqual(['discount_share_unknown']);
    expect(normalizeTrendyolGoOrder(model1({ promotions: [{ amount: { seller: 20, total: 20 } }] })).flags).toEqual(['discount_share_unknown']);
    expect(normalizeTrendyolGoOrder(model1({ coupon: { totalSellerAmount: 0 }, promotions: [] })).flags).toEqual([]);
    const lines = [line('Pide', 100, 1, { items: [item({ coupon: { amount: { seller: 20, trendyol: 0, total: 20 } } })] })];
    expect(normalizeTrendyolGoOrder(model1({ lines, totalPrice: 80, coupon: top }))).toMatchObject({ vendorDiscountCents: 2000, flags: [] });
  });

  it('free delivery: nothing of ours when they drive, a question when we do', () => {
    const lines = [line('Pide', 100, 1, { items: [item({ promotions: [{ discountType: 'FREE_SHIPPING', amount: { seller: 0, trendyol: null, total: null }, sellerCoverageRatio: 50 }] })] })];
    expect(normalizeTrendyolGoOrder(model1({ lines, totalPrice: 100, deliveryType: 'GO' })).flags).toEqual([]);
    expect(normalizeTrendyolGoOrder(model1({ lines, totalPrice: 100 })).flags).toEqual([]);
    expect(normalizeTrendyolGoOrder(model1({ lines, totalPrice: 100, totalDeliveryPrice: 15.99 })).flags).toEqual(['discount_share_unknown']);
  });

  it.each([
    [{ paymentType: 'PAY_AT_DOOR', onDelivery: { paymentType: 'CASH' } }],
    [{ paymentType: 'PAY_WITH_CARD', onDelivery: { paymentType: 'CASH' } }],
    [{ paymentType: 'PAY_WITH_SOMETHING_NEW' }],
    [{ paymentType: 'PAY_WITH_ON_DELIVERY', onDelivery: null }],
  ])('%o: not taken as paid online', (payment) => {
    const o = normalizeTrendyolGoOrder(model1({ payment }));
    expectSound(o);
    expect(o).toMatchObject({ collectCents: 60270, collectType: null, flags: ['payment_unclear'] });
  });

  it('paid online with a meal card', () => {
    const o = normalizeTrendyolGoOrder(model1({ payment: { paymentType: 'PAY_WITH_MEAL_CARD', mealCard: { cardSourceType: 'MULTINET' }, onDelivery: null } }));
    expect(o).toMatchObject({ collectCents: 0, platformDueCents: 60270, paymentLabel: 'MULTINET', flags: [] });
  });

  it('a cancelled unit is not cooked and not charged', () => {
    const cancelled = item({ isCancelled: true, coupon: { amount: { seller: 7, trendyol: 7, total: 14 } } });
    const o = normalizeTrendyolGoOrder(model1({ lines: [line('Pide', 100, 2, { items: [item(), cancelled] })], totalPrice: 100 }));
    expectSound(o);
    expect(o.lines[0]?.quantity).toBe(1);
    expect(o.flags).toEqual([]);
  });

  it('picked up by the customer', () => {
    const o = normalizeTrendyolGoOrder(model1({ storePickupSelected: true, address: { firstName: 'Oms', address1: 'Trendyol Yemek' } }));
    expect(o).toMatchObject({ deliveryMode: 'pickup' });
    expect(o.contact.address).toBeNull();
  });

  it.each([[100.005, 'totalPrice'], [-1, 'totalPrice'], [Number.NaN, 'totalPrice']])('refuses the amount %s', (totalPrice, path) => {
    expect(() => normalizeTrendyolGoOrder(model1({ totalPrice }))).toThrow(expect.objectContaining({ path }));
  });

  it('0.1 + 0.2 style numbers are exact', () => {
    expect(normalizeTrendyolGoOrder(model1({ lines: [line('A', 1.1, 3), line('B', 0.29, 1)], totalPrice: 3.59 })).flags).toEqual([]);
  });
});

describe('autoAcceptBlocker (K14)', () => {
  const now = new Date('2026-12-27T17:00:00Z');
  const ok = { enabled: true, isTest: false, flags: [], expiresAt: null, now, printAgentOnline: true } as const;
  it.each([
    [{}, null],
    [{ enabled: false }, 'off'],
    [{ isTest: true }, 'test_order'],
    [{ flags: ['amount_mismatch'] as const }, 'amount_mismatch'],
    [{ printAgentOnline: false }, 'printer_offline'],
    [{ expiresAt: new Date('2026-12-27T17:00:59Z') }, 'too_late'],
    [{ expiresAt: new Date('2026-12-27T17:01:00Z') }, null],
  ])('%o → %s', (over, expected) => {
    expect(autoAcceptBlocker({ ...ok, ...over })).toBe(expected);
  });
});

describe('doorShortCents (ADR-067 Amd9)', () => {
  const door = { collectCents: 10500, collectExtraCents: 500 };
  it.each([
    [10500, 0],
    [10000, 0], // only the tip is missing
    [9999, 1],
    [1, 9999],
    [0, null],
    [-1, null],
    [10501, null],
    [99.5, null],
  ])('%s received → %s of the sale is missing', (received, missing) => {
    expect(doorShortCents(door, received)).toBe(missing);
  });
});
