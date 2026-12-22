/**
 * @vitest-environment jsdom
 *
 * Audit N-205 — without a configured support phone the login page showed a
 * made-up number as the help line, and it was a live `tel:` link.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}

let container: HTMLDivElement;
let root: Root;

async function render(phone: string | undefined): Promise<void> {
  vi.resetModules();
  vi.stubEnv('VITE_SUPPORT_PHONE', phone);
  await import('../../i18n/init');
  const { ForgotPasswordModal } = await import('./ForgotPasswordModal');
  act(() => root.render(<ForgotPasswordModal open onOpenChange={() => undefined} />));
}

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllEnvs();
});

describe('ForgotPasswordModal', () => {
  it.each([undefined, ''])('shows no phone when none is configured (%j)', async (phone) => {
    await render(phone);
    expect(document.body.textContent).toContain('restoran yöneticinize başvurun');
    expect(document.querySelector('a[href^="tel:"]')).toBeNull();
    expect(document.body.textContent).not.toContain('Yardım için');
  });

  it('links the configured support phone', async () => {
    await render('0212 555 01 23');
    const link = document.querySelector('a[href^="tel:"]');
    expect(link?.getAttribute('href')).toBe('tel:02125550123');
    expect(link?.textContent).toBe('0212 555 01 23');
  });
});
