/**
 * @vitest-environment jsdom
 *
 * ADR-064 PR-8, Amd 1 — the discount window: what it hands over, what it refuses. It writes
 * nothing; "Kaydet" on the order screen does (OrderScreenPage.save.test.tsx).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { formatMoney, type DiscountRule } from '@restoran-pos/shared-domain';
import type { ApiOrder } from '../api';

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}

const i18n = (await import('../../../i18n/init')).default;
const { DiscountDialog, DiscountControls } = await import('./DiscountDialog');

let container: HTMLDivElement;
let root: Root;
const onOpenChange = vi.fn();
const onChoose = vi.fn();

beforeEach(async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  await i18n.changeLanguage('tr');
  onOpenChange.mockReset();
  onChoose.mockReset();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const PLAIN = {
  id: 'o',
  order_type: 'dine_in',
  status: 'open',
  total_cents: 125_000,
  discount_type: null,
  discount_value: null,
  discount_cents: 0,
  takeaway_stage: null,
} as ApiOrder;
const TEN: ApiOrder = {
  ...PLAIN,
  total_cents: 112_500,
  discount_type: 'percent',
  discount_value: 10,
  discount_cents: 12_500,
};
type Pending = { rule: DiscountRule | null } | null;

const render = (ui: JSX.Element): Promise<void> => act(async () => root.render(ui));
const show = (order: ApiOrder, paidCents = 0, pending: Pending = null): Promise<void> =>
  render(
    <DiscountDialog
      open
      onOpenChange={onOpenChange}
      order={order}
      pending={pending}
      paidCents={paidCents}
      onChoose={onChoose}
    />,
  );

const field = (): HTMLInputElement => document.querySelector('[role=dialog] input')!;
function button(name: string): HTMLButtonElement {
  const found = [...document.querySelectorAll('button')].find((b) => b.textContent === name);
  if (found === undefined) throw new Error(`no button "${name}"`);
  return found;
}
const type = (value: string): Promise<void> =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field(), value);
    field().dispatchEvent(new Event('input', { bubbles: true }));
  });
const click = (name: string): Promise<void> => act(async () => button(name).click());
const text = (): string => document.body.textContent ?? '';

describe('what it hands over', () => {
  it('a quick percent: the new total first, then the rule; it says that Kaydet is still needed', async () => {
    await show(PLAIN);
    expect(text()).toContain("Kaydet'e basınca geçerli olur");
    expect(button('Tamam').disabled).toBe(true);
    await click('%10');
    expect(text()).toContain(`İndirim (%10)${formatMoney(-12_500)}Yeni toplam${formatMoney(112_500)}`);
    expect(onChoose).not.toHaveBeenCalled();
    await click('Tamam');
    expect(onChoose).toHaveBeenCalledExactlyOnceWith({ type: 'percent', value: 10 });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('"1.250" is one thousand two hundred and fifty lira', async () => {
    await show({ ...PLAIN, total_cents: 200_000 });
    await click('Tutar (₺)');
    await type('1.250');
    await click('Tamam');
    expect(onChoose).toHaveBeenCalledWith({ type: 'amount', value: 125_000 });
  });

  it('starts from the discount the bill has; unchanged cannot be chosen, removing hands over null', async () => {
    await show(TEN);
    expect(field().value).toBe('10');
    // Typing replaces it: "5" must not become "105".
    expect(document.activeElement).toBe(field());
    expect([field().selectionStart, field().selectionEnd]).toEqual([0, 2]);
    expect(button('Tamam').disabled).toBe(true);
    await click('İndirimi kaldır');
    expect(onChoose).toHaveBeenCalledExactlyOnceWith(null);
  });

  it('starts from a choice that is not saved yet, also when that is "remove"', async () => {
    await show(TEN, 0, { rule: { type: 'amount', value: 5_050 } });
    expect(field().value).toBe('50,50');
    act(() => root.unmount());
    root = createRoot(container);
    await show(TEN, 0, { rule: null });
    expect(field().value).toBe('');
    expect(text()).not.toContain('İndirimi kaldır');
    expect(text()).toContain(`Toplam${formatMoney(125_000)}`);
  });

  it('Enter chooses, but not while the value is unusable', async () => {
    await show(PLAIN);
    const enter = (): Promise<void> =>
      act(async () => {
        field().form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      });
    await type('101');
    await enter();
    expect(onChoose).not.toHaveBeenCalled();
    await type('15');
    await enter();
    expect(onChoose).toHaveBeenCalledTimes(1);
  });

  it('a refresh in the background moves the total, not what is being typed', async () => {
    await show(PLAIN);
    await type('20');
    await show({ ...PLAIN, total_cents: 150_000 });
    expect(field().value).toBe('20');
    expect(text()).toContain(`Yeni toplam${formatMoney(120_000)}`);
  });
});

describe('what it refuses and warns about', () => {
  it('more than the bill', async () => {
    await show(PLAIN);
    await click('Tutar (₺)');
    await type('1250,01');
    expect(text()).toContain('İndirim hesaptan büyük olamaz. Daha küçük bir tutar yazın.');
    expect(button('Tamam').disabled).toBe(true);
  });

  it('after a payment: no removing, no shrinking, not below what was paid', async () => {
    await show(TEN, 60_000);
    expect(button('İndirimi kaldır').disabled).toBe(true);
    expect(text()).toContain('indirim kaldırılamaz');
    await type('5');
    expect(text()).toContain('indirim azaltılamaz');
    // The lines still add up: the bill as it is, not a dash next to a discounted total.
    expect(text()).toContain(`İndirim (%10)${formatMoney(-12_500)}Toplam${formatMoney(112_500)}`);
    expect(button('Tamam').disabled).toBe(true);
    await type('60');
    expect(text()).toContain('alınan ödemeden az olamaz');
    await type('20');
    expect(button('Tamam').disabled).toBe(false);
  });

  it('a payment does not lock a discount that is not saved yet', async () => {
    await show(PLAIN, 60_000, { rule: { type: 'percent', value: 10 } });
    expect(button('İndirimi kaldır').disabled).toBe(false);
    expect(text()).not.toContain('indirim kaldırılamaz');
    await type('5');
    expect(button('Tamam').disabled).toBe(false);
  });

  it('the whole bill free, and a package on the way', async () => {
    await show({ ...PLAIN, order_type: 'takeaway', takeaway_stage: 'out_for_delivery' });
    expect(text()).toContain('Kaydettikten sonra yeni tutarı kuryeye bildirin');
    expect(text()).not.toContain('ücretsiz');
    await type('100');
    expect(text()).toContain('Hesap ücretsiz kapanacak.');
    expect(button('Tamam').disabled).toBe(false);
  });
});

describe('the buttons on the discount line', () => {
  const controls = (order: ApiOrder, pending: Pending, disabledReason: string | null = null): Promise<void> =>
    render(
      <DiscountControls
        order={order}
        pending={pending}
        disabledReason={disabledReason}
        saving={false}
        onOpen={() => undefined}
        onUndo={() => undefined}
      />,
    );

  it.each<[string, ApiOrder, Pending, string]>([
    ['no discount', PLAIN, null, 'İndirim yap'],
    ['saved', TEN, null, 'Değiştir'],
    ['waiting', PLAIN, { rule: { type: 'percent', value: 5 } }, 'DeğiştirKaydedilmediGeri Al'],
    ['removal waiting', TEN, { rule: null }, 'İndirim kaldırılacakİndirim yapKaydedilmediGeri Al'],
  ])('%s', async (_name, order, pending, expected) => {
    await controls(order, pending);
    expect(text()).toBe(expected);
  });

  it('closed it says why, and the way back stays open', async () => {
    await controls(TEN, { rule: null }, 'Önce kaydedin');
    expect(button('İndirim yap').disabled).toBe(true);
    expect(button('İndirim yap').title).toBe('Önce kaydedin');
    expect(button('Geri Al').disabled).toBe(false);
  });
});
