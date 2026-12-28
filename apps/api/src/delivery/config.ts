/**
 * ADR-067 K6, K12 — environment of the delivery platforms. Problem lines are constant: a
 * value is never echoed. Any problem keeps the door closed (404); it never stops the API.
 */
type Env = Record<string, string | undefined>;

export interface YemeksepetiConfig {
  /** Current secret first; the previous one stays valid during a rotation. */
  readonly webhookSecrets: readonly string[];
  /** Exact host names our answers may be sent to (K6.4). */
  readonly callbackHosts: readonly string[];
  /** Sign-in and order report; its host is one of `callbackHosts`. */
  readonly apiUrl: string;
  readonly username: string;
  readonly password: string;
  /** Names our program at Delivery Hero, the same for every restaurant (Amd1 item 12). */
  readonly chainCode: string;
}

export interface TrendyolGoConfig {
  readonly webhookSecrets: readonly string[];
  readonly apiUrl: string;
  /** Sent as `x-executor-user`; the platform asks for an address, ours, never a customer's. */
  readonly executorEmail: string;
  /** Opens the API keys of the restaurants (`platform_connections.credentials_sealed`). */
  readonly credentialsKey: Buffer;
}

export interface DeliveryConfig {
  readonly yemeksepeti: YemeksepetiConfig | null;
  readonly trendyolGo: TrendyolGoConfig | null;
}

export type DeliveryConfigResult =
  | { readonly state: 'off' }
  | { readonly state: 'invalid'; readonly problems: readonly string[] }
  | { readonly state: 'ok'; readonly config: DeliveryConfig };

export const CREDENTIALS_KEY_VERSION = 1;
const TRENDYOL_GO_API_URLS: readonly string[] = [
  'https://api.tgoapis.com/integrator',
  'https://stageapi.tgoapis.com/integrator',
];
/** We choose this one, so it can be long. Yemeksepeti chooses its own. */
const MIN_OWN_SECRET = 32;
const HOST = /^(?=.{4,253}$)[a-z0-9-]+(\.[a-z0-9-]+)+$/;

const SECRET_NAMES = [
  'YEMEKSEPETI_WEBHOOK_SECRET',
  'YEMEKSEPETI_WEBHOOK_SECRET_PREVIOUS',
  'YEMEKSEPETI_PASSWORD',
  'TRENDYOL_GO_WEBHOOK_SECRET',
  'TRENDYOL_GO_WEBHOOK_SECRET_PREVIOUS',
  'DELIVERY_CREDENTIALS_KEY',
] as const;

export function resolveDeliveryConfig(env: Env): DeliveryConfigResult {
  const text = (name: string): string => env[name]?.trim() ?? '';
  const secrets = (name: string): string[] => [text(name), text(`${name}_PREVIOUS`)].filter((s) => s !== '');
  const values = {
    yemeksepeti: secrets('YEMEKSEPETI_WEBHOOK_SECRET'),
    trendyolGo: secrets('TRENDYOL_GO_WEBHOOK_SECRET'),
    key: text('DELIVERY_CREDENTIALS_KEY'),
    password: text('YEMEKSEPETI_PASSWORD'),
  };
  const enabled = env['DELIVERY_PLATFORMS_ENABLED'] === '1';
  // As CRON_DATABASE_URL (S134): no dependency may read a secret and use it itself.
  for (const name of SECRET_NAMES) delete env[name];
  if (!enabled) return { state: 'off' };

  const problems: string[] = [];
  let yemeksepeti: YemeksepetiConfig | null = null;
  if (values.yemeksepeti.length > 0) {
    const callbackHosts = text('YEMEKSEPETI_CALLBACK_HOSTS').split(',').map((h) => h.trim()).filter((h) => h !== '');
    if (callbackHosts.length === 0 || !callbackHosts.every((h) => HOST.test(h))) {
      problems.push('YEMEKSEPETI_CALLBACK_HOSTS yok ya da geçersiz (virgülle ayrılmış tam alan adları, joker yok)');
    }
    const apiUrl = text('YEMEKSEPETI_API_URL');
    if (!callbackHosts.some((h) => apiUrl === `https://${h}`)) {
      problems.push('YEMEKSEPETI_API_URL yok ya da YEMEKSEPETI_CALLBACK_HOSTS içindeki bir alan adı değil (https://alan-adı, sonunda / yok)');
    }
    const username = text('YEMEKSEPETI_USERNAME');
    const chainCode = text('YEMEKSEPETI_CHAIN_CODE');
    if (username === '' || values.password === '') problems.push('YEMEKSEPETI_USERNAME ya da YEMEKSEPETI_PASSWORD yok');
    if (chainCode === '') problems.push('YEMEKSEPETI_CHAIN_CODE yok');
    yemeksepeti = { webhookSecrets: values.yemeksepeti, callbackHosts, apiUrl, username, password: values.password, chainCode };
  }

  let trendyolGo: TrendyolGoConfig | null = null;
  if (values.trendyolGo.length > 0) {
    if (values.trendyolGo.some((s) => s.length < MIN_OWN_SECRET)) {
      problems.push(`TRENDYOL_GO_WEBHOOK_SECRET en az ${String(MIN_OWN_SECRET)} karakter olmalı`);
    }
    const apiUrl = text('TRENDYOL_GO_API_URL');
    if (!TRENDYOL_GO_API_URLS.includes(apiUrl)) problems.push('TRENDYOL_GO_API_URL yok ya da bilinen iki adresten biri değil');
    const executorEmail = text('TRENDYOL_GO_EXECUTOR_EMAIL');
    if (!/^[^\s@]+@[^\s@]+$/.test(executorEmail)) problems.push('TRENDYOL_GO_EXECUTOR_EMAIL yok ya da geçersiz');
    const credentialsKey = Buffer.from(values.key, 'base64');
    // Buffer skips what it cannot decode → a mistyped key must not pass as another one.
    if (credentialsKey.length !== 32 || credentialsKey.toString('base64') !== values.key) {
      problems.push('DELIVERY_CREDENTIALS_KEY yok ya da geçersiz (base64, 32 bayt)');
    }
    trendyolGo = { webhookSecrets: values.trendyolGo, apiUrl, executorEmail, credentialsKey };
  }

  if (yemeksepeti === null && trendyolGo === null) problems.push('hiçbir platformun webhook sırrı tanımlı değil');
  return problems.length > 0 ? { state: 'invalid', problems } : { state: 'ok', config: { yemeksepeti, trendyolGo } };
}
