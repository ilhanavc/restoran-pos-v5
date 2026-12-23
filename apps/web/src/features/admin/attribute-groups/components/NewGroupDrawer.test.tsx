/**
 * @vitest-environment jsdom
 *
 * Audit N-37 — moving the default to an option listed BEFORE the old one:
 * the server allows one default, so the old one must be cleared first; and a
 * failed option must not end with a success message.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { toast } from 'sonner';

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}

const h = vi.hoisted(() => ({ updateOption: vi.fn() }));
const idle = { mutateAsync: vi.fn(), isPending: false };
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../api', () => ({
  useCreateAttributeGroup: () => idle,
  useCreateAttributeOption: () => idle,
  useUpdateAttributeGroup: () => idle,
  useUpdateAttributeOption: () => ({ mutateAsync: h.updateOption, isPending: false }),
  useDeleteAttributeOption: () => idle,
}));

const { NewGroupDrawer } = await import('./NewGroupDrawer');

const group = { id: 'g1', name: 'Acı', selection_type: 'single' as const, is_required: true };
const options = [
  { id: 'hot', name: 'Acılı', extra_price_cents: 0, is_default: false },
  { id: 'mild', name: 'Acısız', extra_price_cents: 0, is_default: true },
];

let root: Root;
let container: HTMLDivElement;

beforeEach(async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  h.updateOption.mockReset().mockResolvedValue({});
  vi.mocked(toast.success).mockReset();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <NewGroupDrawer
        open
        onOpenChange={() => undefined}
        mode="edit"
        initialGroup={group as never}
        initialOptions={options as never}
      />,
    );
  });
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function makeFirstDefaultAndSave(): Promise<void> {
  const toggles = document.querySelectorAll<HTMLElement>(
    'input[type="checkbox"], input[type="radio"], [role="checkbox"], [role="switch"], [role="radio"]',
  );
  const defaults = Array.from(toggles).slice(-2);
  await act(async () => {
    defaults[0]!.click();
  });
  await act(async () => {
    document
      .querySelector('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
}

it('clears the old default before setting the new one', async () => {
  await makeFirstDefaultAndSave();
  expect(
    h.updateOption.mock.calls.map((c) => {
      const p = c[0] as { optionId: string; isDefault?: boolean };
      return [p.optionId, p.isDefault];
    }),
  ).toEqual([
    ['mild', false],
    ['hot', true],
  ]);
  expect(toast.success).toHaveBeenCalledTimes(1);
});

it('does not report success when an option could not be saved', async () => {
  h.updateOption.mockRejectedValueOnce(new Error('422'));
  await makeFirstDefaultAndSave();
  expect(toast.success).not.toHaveBeenCalled();
});
