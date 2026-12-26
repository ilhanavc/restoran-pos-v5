import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReceiptCanvas, SIZES } from '../raster/canvas-render.js';
import { renderBillReceipt } from './bill-receipt.js';
import { renderPackingReceipt } from './packing-receipt.js';
import { BILL_SCENARIOS, PACKING_SCENARIOS } from './receipt-golden-scenarios.js';
import { receiptDiscount, type ReceiptDiscount } from './receipt-layout.js';

/**
 * ADR-064 K9 — discount lines on the till and package receipts. The receipt is a
 * bitmap, so the test reads the drawing calls. Without a discount the golden record
 * (`receipt-golden.test.ts`) already pins the receipt; here the ONLY difference a
 * discount makes is two lines right above TUTAR.
 */
type DrawCall = { method: string; args: unknown[] };

function record(render: () => Uint8Array): DrawCall[] {
  const calls: DrawCall[] = [];
  for (const method of ['centered', 'left', 'leftRight', 'itemRow', 'rule', 'gap'] as const) {
    const original = ReceiptCanvas.prototype[method] as (...a: unknown[]) => unknown;
    vi.spyOn(ReceiptCanvas.prototype, method).mockImplementation(function (
      this: ReceiptCanvas,
      ...args: unknown[]
    ) {
      calls.push({ method, args });
      return original.apply(this, args);
    } as never);
  }
  expect(render().length).toBeGreaterThan(0);
  vi.restoreAllMocks();
  return calls;
}

const line = (label: string, amount: string): DrawCall => ({
  method: 'leftRight',
  args: [label, amount, { size: SIZES.meta, bold: true }],
});

/** The same receipt with the two lines put in right above TUTAR. */
function withLines(plain: DrawCall[], lines: DrawCall[]): DrawCall[] {
  const at = plain.findIndex((c) => c.method === 'leftRight' && c.args[0] === 'TUTAR');
  expect(at).toBeGreaterThan(0);
  return [...plain.slice(0, at), ...lines, ...plain.slice(at)];
}

const RECEIPTS = [
  ...Object.entries(BILL_SCENARIOS).map(([name, p]) => ({
    name,
    draw: (discount?: ReceiptDiscount | null) =>
      record(() => renderBillReceipt(discount === undefined ? p : { ...p, discount })),
    totalCents: p.totalCents,
  })),
  ...Object.entries(PACKING_SCENARIOS).map(([name, p]) => ({
    name,
    draw: (discount?: ReceiptDiscount | null) =>
      record(() => renderPackingReceipt(discount === undefined ? p : { ...p, discount })),
    totalCents: p.total_cents,
  })),
];
const SUBTOTAL: Record<number, string> = {
  63000: '640,50 ₺',
  32000: '330,50 ₺',
  36000: '370,50 ₺',
  3000: '40,50 ₺',
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('ADR-064 K9 — indirim satırları', () => {
  for (const { name, draw, totalCents } of RECEIPTS) {
    it(`${name}: yüzde indirim → yalnız iki satır eklenir, TUTAR'ın hemen üstünde`, () => {
      expect(draw({ cents: 1050, percent: 10 })).toEqual(
        withLines(draw(), [
          line('Ara Toplam', SUBTOTAL[totalCents]!),
          line('İndirim (%10)', '-10,50 ₺'),
        ]),
      );
    });

    it(`${name}: TL indirim → oran yazılmaz`, () => {
      expect(draw({ cents: 1050, percent: null })).toEqual(
        withLines(draw(), [
          line('Ara Toplam', SUBTOTAL[totalCents]!),
          line('İndirim', '-10,50 ₺'),
        ]),
      );
    });

    it(`${name}: indirim yok → fiş bugünkü`, () => {
      expect(draw(null)).toEqual(draw());
    });
  }

  it('siparişin indirimi fişe böyle çevrilir', () => {
    expect(receiptDiscount({ discount_type: 'percent', discount_value: 10, discount_cents: 1050 }))
      .toEqual({ cents: 1050, percent: 10 });
    // Typed 50.00, but the bill was only 10.50: the receipt shows what really came off.
    expect(receiptDiscount({ discount_type: 'amount', discount_value: 5000, discount_cents: 1050 }))
      .toEqual({ cents: 1050, percent: null });
    expect(receiptDiscount({ discount_type: null, discount_value: null, discount_cents: 0 })).toBeNull();
    // A rule that takes nothing off (every item cancelled or comped) prints no lines.
    expect(receiptDiscount({ discount_type: 'percent', discount_value: 10, discount_cents: 0 })).toBeNull();
  });
});
