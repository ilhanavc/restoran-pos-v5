/**
 * ADR-065 — environment of the platform admin screen. Problem lines are constant:
 * a value is never echoed. Any problem keeps the screen closed (404); it never
 * stops the API.
 */
type Env = Readonly<Record<string, string | undefined>>;

export interface PlatformConfig {
  /** `https://yonetim.…` — `Origin` of every write; its host is the expected `Host`. */
  readonly origin: string;
  readonly host: string;
  readonly totpKey: Buffer;
  readonly databaseUrl: string;
}

export type PlatformConfigResult =
  | { readonly state: 'off' }
  | { readonly state: 'invalid'; readonly problems: readonly string[] }
  | { readonly state: 'ok'; readonly config: PlatformConfig };

/** `PLATFORM_ORIGIN` as a bare origin, or null. `http` only in development and tests. */
export function resolvePlatformOrigin(env: Env): URL | null {
  let url: URL;
  try {
    url = new URL(env['PLATFORM_ORIGIN']?.trim() ?? '');
  } catch {
    return null;
  }
  const isDev = env['NODE_ENV'] === 'test' || env['NODE_ENV'] === 'development';
  const isAllowedScheme = url.protocol === 'https:' || (isDev && url.protocol === 'http:');
  const isBare = `${url.origin}/` === url.href;
  return isAllowedScheme && isBare ? url : null;
}

function resolveTotpKey(env: Env): Buffer | null {
  const raw = env['PLATFORM_TOTP_KEY']?.trim() ?? '';
  const key = Buffer.from(raw, 'base64');
  // Buffer skips what it cannot decode → a mistyped key must not pass as another one.
  return key.length === 32 && key.toString('base64') === raw ? key : null;
}

export function resolvePlatformConfig(env: Env): PlatformConfigResult {
  if (env['PLATFORM_ENABLED'] !== '1') return { state: 'off' };
  const origin = resolvePlatformOrigin(env);
  const totpKey = resolveTotpKey(env);
  const databaseUrl = env['PLATFORM_DATABASE_URL']?.trim() ?? '';
  const problems: string[] = [];
  if (origin === null) problems.push('PLATFORM_ORIGIN yok ya da geçersiz (https://alan-adı bekleniyor)');
  // The same origin as the restaurant's pages would undo the whole separation (K4).
  else if (origin.origin === env['WEB_ORIGIN']?.trim().replace(/\/$/, '')) {
    problems.push('PLATFORM_ORIGIN restoran adresiyle (WEB_ORIGIN) aynı olamaz');
  }
  if (totpKey === null) problems.push('PLATFORM_TOTP_KEY yok ya da geçersiz (base64, 32 bayt)');
  if (databaseUrl === '') problems.push('PLATFORM_DATABASE_URL yok');
  if (problems.length > 0 || origin === null || totpKey === null) return { state: 'invalid', problems };
  return { state: 'ok', config: { origin: origin.origin, host: origin.host, totpKey, databaseUrl } };
}
