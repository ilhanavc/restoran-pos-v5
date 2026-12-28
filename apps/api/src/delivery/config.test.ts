import { describe, expect, it } from 'vitest';
import { resolveDeliveryConfig } from './config.js';

const KEY = Buffer.alloc(32, 7).toString('base64');
const full = (): Record<string, string | undefined> => ({
  DELIVERY_PLATFORMS_ENABLED: '1',
  YEMEKSEPETI_WEBHOOK_SECRET: 'short',
  YEMEKSEPETI_CALLBACK_HOSTS: 'middleware.example.com, other.example.com',
  YEMEKSEPETI_API_URL: 'https://middleware.example.com',
  YEMEKSEPETI_USERNAME: 'pos-user',
  YEMEKSEPETI_PASSWORD: 'pos-password',
  YEMEKSEPETI_CHAIN_CODE: 'chain-1',
  TRENDYOL_GO_WEBHOOK_SECRET: 'n'.repeat(32),
  TRENDYOL_GO_WEBHOOK_SECRET_PREVIOUS: 'p'.repeat(32),
  TRENDYOL_GO_API_URL: 'https://stageapi.tgoapis.com/integrator',
  TRENDYOL_GO_EXECUTOR_EMAIL: 'destek@example.com',
  DELIVERY_CREDENTIALS_KEY: KEY,
});

describe('delivery config (ADR-067 K6, K12)', () => {
  it('off unless switched on, and the secrets leave the environment either way', () => {
    const env = { ...full(), DELIVERY_PLATFORMS_ENABLED: undefined };
    expect(resolveDeliveryConfig(env)).toEqual({ state: 'off' });
    expect(Object.keys(env).filter((k) => /SECRET|KEY|PASSWORD/.test(k))).toEqual([]);
  });

  it('both platforms, previous secret included', () => {
    expect(resolveDeliveryConfig(full())).toEqual({
      state: 'ok',
      config: {
        yemeksepeti: {
          webhookSecrets: ['short'], callbackHosts: ['middleware.example.com', 'other.example.com'],
          apiUrl: 'https://middleware.example.com', username: 'pos-user', password: 'pos-password', chainCode: 'chain-1',
        },
        trendyolGo: {
          webhookSecrets: ['n'.repeat(32), 'p'.repeat(32)], apiUrl: 'https://stageapi.tgoapis.com/integrator',
          executorEmail: 'destek@example.com', credentialsKey: Buffer.alloc(32, 7),
        },
      },
    });
  });

  it('one platform alone is enough', () => {
    const result = resolveDeliveryConfig({ ...full(), TRENDYOL_GO_WEBHOOK_SECRET: '', TRENDYOL_GO_WEBHOOK_SECRET_PREVIOUS: '' });
    expect(result).toMatchObject({ state: 'ok', config: { trendyolGo: null } });
  });

  it.each([
    ['no secret at all', { YEMEKSEPETI_WEBHOOK_SECRET: '', TRENDYOL_GO_WEBHOOK_SECRET: '', TRENDYOL_GO_WEBHOOK_SECRET_PREVIOUS: '' }, 'hiçbir platform'],
    ['a wildcard host', { YEMEKSEPETI_CALLBACK_HOSTS: '*.example.com' }, 'YEMEKSEPETI_CALLBACK_HOSTS'],
    ['an address instead of a host', { YEMEKSEPETI_CALLBACK_HOSTS: 'https://a.example.com' }, 'YEMEKSEPETI_CALLBACK_HOSTS'],
    ['a sign-in address on another host', { YEMEKSEPETI_API_URL: 'https://evil.example.com' }, 'YEMEKSEPETI_API_URL'],
    ['a sign-in address without https', { YEMEKSEPETI_API_URL: 'http://middleware.example.com' }, 'YEMEKSEPETI_API_URL'],
    ['no password', { YEMEKSEPETI_PASSWORD: '' }, 'YEMEKSEPETI_PASSWORD'],
    ['no chain code', { YEMEKSEPETI_CHAIN_CODE: '' }, 'YEMEKSEPETI_CHAIN_CODE'],
    ['our secret too short', { TRENDYOL_GO_WEBHOOK_SECRET: 'x'.repeat(31) }, 'TRENDYOL_GO_WEBHOOK_SECRET'],
    ['another API address', { TRENDYOL_GO_API_URL: 'https://evil.example/integrator' }, 'TRENDYOL_GO_API_URL'],
    ['a mistyped key', { DELIVERY_CREDENTIALS_KEY: `${KEY}x` }, 'DELIVERY_CREDENTIALS_KEY'],
  ])('%s: closed, and the message holds no value', (_name, over, expected) => {
    const result = resolveDeliveryConfig({ ...full(), ...over });
    expect(result.state).toBe('invalid');
    const text = result.state === 'invalid' ? result.problems.join('\n') : '';
    expect(text).toContain(expected);
    for (const value of Object.values(over).filter((v) => v !== '')) expect(text).not.toContain(value);
  });
});
