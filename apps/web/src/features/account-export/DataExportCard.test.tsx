/**
 * @vitest-environment jsdom
 *
 * ADR-066 PR-3 — "Verilerimi indir": what each state shows, that both steps ask
 * for the password, and that the error code survives a blob answer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { AxiosError, CanceledError, type AxiosResponse } from 'axios';

const apiGet = vi.fn();
const apiPost = vi.fn();
vi.mock('../../lib/api', () => ({
  api: {
    get: (...args: unknown[]) => apiGet(...args) as unknown,
    post: (...args: unknown[]) => apiPost(...args) as unknown,
  },
}));
const saveBlob = vi.fn();
vi.mock('../../lib/saveBlob', () => ({ saveBlob: (...args: unknown[]) => saveBlob(...args) as unknown }));
const toastError = vi.fn();
const toastSuccess = vi.fn();
vi.mock('sonner', () => ({
  toast: {
    error: (...args: unknown[]) => toastError(...args) as unknown,
    success: (...args: unknown[]) => toastSuccess(...args) as unknown,
  },
}));

const i18n = (await import('../../i18n/init')).default;
const { DataExportCard } = await import('./DataExportCard');
const { useAuthStore } = await import('../../store/auth');

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

const t = (key: string, opts: Record<string, unknown> = {}): string => i18n.t(`accountExport.${key}`, opts);
const FILE_ID = '6f2b1c9e-3d4a-4b5c-8d7e-9f0a1b2c3d4e';

function file(partial: Record<string, unknown> = {}) {
  return {
    id: FILE_ID,
    status: 'ready',
    createdAt: '2026-12-27T10:00:00.000Z',
    rowCount: 1200,
    sizeBytes: 3_240_000,
    expiresAt: '2026-12-28T10:02:00.000Z',
    downloadsLeft: 5,
    ...partial,
  };
}

function httpError(code: string, status: number, asBlob = false): AxiosError {
  const body = { error: { code, message_key: 'x' } };
  // jsdom's Blob has no `text()`; every browser we support does.
  const blob = Object.assign(new Blob(), { text: () => Promise.resolve(JSON.stringify(body)) });
  return new AxiosError('refused', 'ERR', undefined, undefined, {
    status,
    data: asBlob ? blob : body,
  } as AxiosResponse);
}

function respond(exports: unknown[], requestsLeft = 3, support: unknown = null): void {
  apiGet.mockImplementation((url: string) =>
    Promise.resolve({
      data: { data: url === '/subscription' ? { subscription: null, support } : { exports, requestsLeft } },
    }),
  );
}

async function flush(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

let client: QueryClient;

async function render(path = '/settings'): Promise<void> {
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
  });
  act(() => {
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[path]}>
          <DataExportCard timezone="Europe/Istanbul" />
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });
  await flush();
}

const buttons = (scope: ParentNode = container): string[] =>
  [...scope.querySelectorAll('button')].map((b) => b.textContent ?? '');
const dialog = (): HTMLElement | null => document.querySelector('[role="dialog"]');

async function click(label: string, scope: ParentNode = container): Promise<void> {
  const button = [...scope.querySelectorAll('button')].find((b) => b.textContent === label);
  if (button === undefined) throw new Error(`no button "${label}"`);
  act(() => button.click());
  await flush();
}

async function submitPassword(value: string): Promise<void> {
  const input = dialog()!.querySelector('input')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  act(() => {
    dialog()!.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  await flush();
}

beforeEach(() => {
  vi.clearAllMocks();
  apiPost.mockReset();
  useAuthStore.getState().setAuth('token', {
    id: 'u-1',
    email: 'patron@example.test',
    tenantId: 't-1',
    role: 'admin',
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  act(() => {
    root = createRoot(container);
  });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useAuthStore.getState().clearAuth();
});

describe('DataExportCard — states', () => {
  it('the feature is off on the server → nothing at all', async () => {
    apiGet.mockRejectedValue(httpError('EXPORT_NOT_AVAILABLE', 404));
    await render();
    expect(container.innerHTML).toBe('');
  });

  it('the list could not be read → says so and offers a retry', async () => {
    apiGet.mockRejectedValue(httpError('INTERNAL_ERROR', 500));
    await render();
    expect(container.textContent).toContain(t('loadFailed'));
    expect(buttons()).toEqual([t('retry')]);
  });

  it('no file yet → one button', async () => {
    respond([]);
    await render();
    expect(buttons()).toEqual([t('request')]);
  });

  it.each(['queued', 'running'])('%s → waiting text, no button to ask twice', async (status) => {
    respond([file({ status, sizeBytes: null, expiresAt: null }), file()], 1);
    await render();
    expect(container.querySelector('[role="status"]')?.textContent).toBe(t('making'));
    expect(buttons()).toEqual([]);
  });

  it('ready → size, last download in the restaurant\'s own time, downloads left', async () => {
    respond([file({ downloadsLeft: 4 })], 2);
    await render();
    const text = container.querySelector('[role="status"]')?.textContent ?? '';
    expect(text).toContain('3,2 MB');
    expect(text).toContain('28 Aralık 13:02');
    expect(text).toContain('Kalan indirme hakkı: 4');
    expect(buttons()).toEqual([t('requestAgain'), t('download')]);
  });

  it('a newer attempt failed → the older file can still be downloaded', async () => {
    respond([file({ id: '11111111-1111-4111-8111-111111111111', status: 'failed' }), file()], 1);
    await render();
    expect(buttons()).toContain(t('download'));
  });

  it('downloaded five times → no download button, a new file may be asked for', async () => {
    respond([file({ downloadsLeft: 0 })], 2);
    await render();
    expect(container.textContent).toContain(t('usedUp'));
    expect(buttons()).toEqual([t('request')]);
  });

  it('three files in a day → the reason instead of the button', async () => {
    respond([file()], 0);
    await render();
    expect(container.textContent).toContain(t('noRequestsLeft'));
    expect(buttons()).toEqual([t('download')]);
  });

  it('too large → whom to contact, and no button that would fail again', async () => {
    respond([file({ status: 'too_large' })], 2, { phone: '0500 000 00 00', email: null });
    await render();
    expect(container.textContent).toContain(t('tooLarge'));
    expect(container.textContent).toContain('0500 000 00 00');
    expect(buttons()).toEqual([]);
  });

  it('opened from the locked banner → the heading has the focus', async () => {
    respond([]);
    await render('/settings#verilerim');
    expect(document.activeElement?.id).toBe('verilerim');
  });
});

describe('DataExportCard — password', () => {
  it('asking for a file sends the own password, then shows the file in the making', async () => {
    respond([]);
    apiPost.mockResolvedValue({ data: {} });
    await render();
    await click(t('request'));

    await submitPassword('');
    expect(apiPost).not.toHaveBeenCalled();

    respond([file({ status: 'queued' })], 2);
    await submitPassword('gizli');
    expect(apiPost).toHaveBeenCalledWith('/account/exports', { currentPassword: 'gizli' });
    expect(dialog()).toBeNull();
    expect(container.textContent).toContain(t('making'));
  });

  it('downloading warns about customer data, asks again and saves the file', async () => {
    respond([file()]);
    const bytes = new Blob(['xlsx']);
    apiPost.mockResolvedValue({ data: bytes });
    await render();
    await click(t('download'));
    expect(dialog()?.textContent).toContain(t('privacyWarning'));

    await submitPassword('gizli');
    expect(apiPost).toHaveBeenCalledWith(
      `/account/exports/${FILE_ID}/file`,
      { currentPassword: 'gizli' },
      expect.objectContaining({ responseType: 'blob' }),
    );
    expect(saveBlob).toHaveBeenCalledWith(bytes, 'verilerim-2026-12-27.xlsx');
    expect(dialog()).toBeNull();
  });

  it('wrong password → its own message although the answer is a blob; the window stays', async () => {
    respond([file()]);
    apiPost.mockRejectedValue(httpError('USER_CURRENT_PASSWORD_INVALID', 403, true));
    await render();
    await click(t('download'));
    await submitPassword('yanlis');

    expect(toastError).toHaveBeenCalledWith(i18n.t('error.USER_CURRENT_PASSWORD_INVALID'));
    expect(saveBlob).not.toHaveBeenCalled();
    const input = dialog()?.querySelector('input');
    expect(input?.value).toBe('');
    expect(input?.disabled).toBe(false);
    expect(document.activeElement).toBe(input);
    // Neither attempt leaves the password behind in the mutation cache.
    expect(client.getMutationCache().getAll()).toEqual([]);
  });

  it('the file expired meanwhile → message, the window closes, the list is read again', async () => {
    respond([file()]);
    apiPost.mockRejectedValue(httpError('EXPORT_EXPIRED', 410, true));
    await render();
    await click(t('download'));
    respond([file({ status: 'expired' })]);
    await submitPassword('gizli');

    expect(toastError).toHaveBeenCalledWith(i18n.t('error.EXPORT_EXPIRED'));
    expect(dialog()).toBeNull();
    expect(buttons()).toEqual([t('request')]);
  });

  it('a slow download can be broken off, without an error message', async () => {
    respond([file()]);
    let signal: AbortSignal | undefined;
    apiPost.mockImplementation((_url: string, _body: unknown, config: { signal: AbortSignal }) => {
      signal = config.signal;
      return new Promise((_resolve, reject) => {
        config.signal.addEventListener('abort', () => reject(new CanceledError()));
      });
    });
    await render();
    await click(t('download'));
    await submitPassword('gizli');
    expect(dialog()?.textContent).toContain(t('downloadDialog.pending'));

    // A click beside the window does not cost a download.
    act(() => {
      document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      document.body.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    expect(signal?.aborted).toBe(false);

    await click(i18n.t('common.cancel'), dialog()!);
    expect(signal?.aborted).toBe(true);
    expect(dialog()).toBeNull();
    expect(toastError).not.toHaveBeenCalled();
    expect(saveBlob).not.toHaveBeenCalled();
  });

  it('someone else signed in while the file was coming → it is not saved', async () => {
    respond([file()]);
    let answer: (value: unknown) => void = () => undefined;
    apiPost.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    await render();
    await click(t('download'));
    await submitPassword('gizli');

    act(() =>
      useAuthStore.getState().setAuth('token-2', {
        id: 'u-2',
        email: 'diger@example.test',
        tenantId: 't-1',
        role: 'admin',
      }),
    );
    answer({ data: new Blob(['xlsx']) });
    await flush();
    expect(saveBlob).not.toHaveBeenCalled();
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it('the page goes away (sign-out on a shared till) → the download is broken off', async () => {
    respond([file()]);
    let signal: AbortSignal | undefined;
    apiPost.mockImplementation((_url: string, _body: unknown, config: { signal: AbortSignal }) => {
      signal = config.signal;
      return new Promise(() => undefined);
    });
    await render();
    await click(t('download'));
    await submitPassword('gizli');

    act(() => root.render(null));
    expect(signal?.aborted).toBe(true);
  });
});
