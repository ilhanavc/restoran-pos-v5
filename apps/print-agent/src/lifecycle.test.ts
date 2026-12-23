import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  computeBackoff,
  HttpStatusError,
  registerLifecycleHandlers,
  retryWhileUnreachable,
} from './lifecycle.js';

/**
 * P11-A-03 + P11-B-02 regresyon kilidi — ağ-backoff artış/cap/reset mantığı +
 * süreç yaşam-döngüsü handler kaydı. Saf/izole (main() yan-etkisi yok).
 */
describe('computeBackoff (P11-A-03)', () => {
  it('reset (0) → taban 1000ms', () => {
    expect(computeBackoff(0)).toBe(1000);
  });

  it('ardışık hata 3x artar: 1000→3000→9000', () => {
    expect(computeBackoff(1000)).toBe(3000);
    expect(computeBackoff(3000)).toBe(9000);
  });

  it('15000ms cap aşılmaz (hot-loop yerine sabit tavan)', () => {
    expect(computeBackoff(9000)).toBe(15000);
    expect(computeBackoff(15000)).toBe(15000);
    expect(computeBackoff(999999)).toBe(15000);
  });

  it('negatif prev (reset sinyali) → taban', () => {
    expect(computeBackoff(-1)).toBe(1000);
  });
});

// Denetim N-158 — internet gelmeden açılan bilgisayarda ajan kapanıyordu.
describe('retryWhileUnreachable (N-158)', () => {
  it('sunucuya ulaşılana kadar dener, bekleme 15 saniyeyi aşmaz', async () => {
    const failures: unknown[] = [
      new TypeError('fetch failed'),
      new HttpStatusError('kapalı', 502),
      new HttpStatusError('çok istek', 429),
      new TypeError('fetch failed'),
      new TypeError('fetch failed'),
    ];
    const waits: number[] = [];
    const attempt = vi.fn(async () => {
      const failure = failures.shift();
      if (failure !== undefined) throw failure;
      return 'bağlandı';
    });
    await expect(
      retryWhileUnreachable(attempt, () => undefined, async (ms) => {
        waits.push(ms);
      }),
    ).resolves.toBe('bağlandı');
    expect(attempt).toHaveBeenCalledTimes(6);
    expect(waits).toEqual([1000, 3000, 9000, 15000, 15000]);
  });

  it('sunucunun reddi (yanlış anahtar) beklenmeden bildirilir', async () => {
    const attempt = vi.fn(async () => {
      throw new HttpStatusError('anahtar geçersiz', 401);
    });
    const wait = vi.fn(async () => undefined);
    await expect(retryWhileUnreachable(attempt, () => undefined, wait)).rejects.toThrow(
      'anahtar geçersiz',
    );
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(wait).not.toHaveBeenCalled();
  });
});

describe('registerLifecycleHandlers (P11-B-02)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('SIGTERM/SIGINT/unhandledRejection/uncaughtException handler kaydeder', () => {
    // process.on'u mock'la → gerçek handler eklenmesin (test process'ini korur).
    const spy = vi.spyOn(process, 'on').mockReturnValue(process);
    registerLifecycleHandlers();
    const events = spy.mock.calls.map((c) => c[0]);
    expect(events).toContain('SIGTERM');
    expect(events).toContain('SIGINT');
    expect(events).toContain('unhandledRejection');
    expect(events).toContain('uncaughtException');
  });
});
