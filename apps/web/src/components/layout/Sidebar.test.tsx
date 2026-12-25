/**
 * @vitest-environment jsdom
 *
 * The users screen is admin only (ADR-002 §6); the server refuses everyone else,
 * so the menu must not offer it to them.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const { Sidebar } = await import('./Sidebar');
const { useAuthStore } = await import('../../store/auth');

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function menuLinksFor(role: string): string[] {
  useAuthStore.getState().setAuth('t', { id: 'u1', role } as never);
  act(() =>
    root.render(
      <MemoryRouter>
        <Sidebar isOpen onClose={() => undefined} onLogout={() => undefined} />
      </MemoryRouter>,
    ),
  );
  return Array.from(container.querySelectorAll('a')).map((a) => a.getAttribute('href') ?? '');
}

describe('Sidebar — users link', () => {
  it('admin sees it', () => {
    expect(menuLinksFor('admin')).toContain('/users');
  });

  it.each(['cashier', 'waiter', 'kitchen'])('%s does not', (role) => {
    const links = menuLinksFor(role);
    expect(links).toContain('/settings'); // the menu itself is there
    expect(links).not.toContain('/users');
  });
});
