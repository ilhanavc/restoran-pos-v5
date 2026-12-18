import { beforeAll, describe, expect, it } from 'vitest';
import { AxiosError, AxiosHeaders, type AxiosResponse } from 'axios';
import i18n from 'i18next';
import tr from '../i18n/locales/tr.json';
import { getErrorMessage } from './error';

function apiError(body: unknown): AxiosError {
  const response = {
    data: body,
    status: 403,
    statusText: 'Forbidden',
    headers: {},
    config: { headers: new AxiosHeaders() },
  } as AxiosResponse;
  return new AxiosError('fail', 'ERR_BAD_REQUEST', response.config, null, response);
}

describe('getErrorMessage — details interpolation (ADR-055 K7)', () => {
  beforeAll(async () => {
    await i18n.init({ lng: 'tr', resources: { tr: { translation: tr } } });
  });

  it('fills {{limit}} from details for TRIAL_QUOTA_EXCEEDED', () => {
    const msg = getErrorMessage(
      apiError({
        error: {
          code: 'TRIAL_QUOTA_EXCEEDED',
          details: { kind: 'customers', limit: 5500 },
        },
      }),
    );
    expect(msg).toBe(
      'Deneme sürümünün sınırına ulaşıldı (en fazla 5.500 adet). Sınırı kaldırmak için bizimle iletişime geçin.',
    );
  });

  it('ADR-017 Amd4 — TAKEAWAY_PAYMENT_AT_DELIVERY_ONLY has its own Turkish message', () => {
    const msg = getErrorMessage(
      apiError({ error: { code: 'TAKEAWAY_PAYMENT_AT_DELIVERY_ONLY' } }),
    );
    expect(msg).toBe(
      'Paket siparişte ödeme teslimde alınır. Siparişi "Teslim Edildi" olarak işaretleyin.',
    );
  });

  it('ignores a non-numeric limit (allowlist) and leaves other codes untouched', () => {
    const odd = getErrorMessage(
      apiError({
        error: { code: 'TRIAL_QUOTA_EXCEEDED', details: { limit: '<b>x</b>' } },
      }),
    );
    expect(odd).not.toContain('<b>');
    expect(getErrorMessage(apiError({ error: { code: 'SUBSCRIPTION_LOCKED' } }))).toBe(
      'Hesap kilitli — yeni işlem için ödeme gerekiyor.',
    );
  });
});
