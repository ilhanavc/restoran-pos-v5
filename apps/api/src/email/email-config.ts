/**
 * ADR-056 K4.5 — `EMAIL_PROVIDER = brevo | ses | fake | disabled` resolution.
 *
 * A missing or broken setting NEVER brings the API down (email is not needed for
 * the restaurant's service — priority #3): it resolves to `disabled` and every
 * reason is returned as a problem line for the caller to `logger.error`.
 *
 * - unset / empty                → `disabled` (default: prod behaviour unchanged)
 * - `fake` in production         → `disabled` + problem
 * - `brevo` / `ses`              → `disabled` + problem: the HTTPS adapter is PR-2
 * - enabled but no usable pepper → `disabled` + problem (`recipient_hmac` needs it)
 */
import { EmailProviderNameSchema, type EmailProviderName } from '@restoran-pos/shared-types';

/** The pepper is the ADR-055 secret; same minimum as the JWT secrets. */
export const MIN_PEPPER_LENGTH = 32;

export interface EmailConfig {
  /** What `EMAIL_PROVIDER` asked for (`null` when unset or unparseable). */
  readonly requested: EmailProviderName | null;
  /** What this build actually runs: only the fake provider exists before PR-2. */
  readonly effective: 'fake' | 'disabled';
  /** Non-null only when `effective !== 'disabled'`. */
  readonly pepper: string | null;
  /** Turkish operator messages; never contain the secret values. */
  readonly problems: readonly string[];
}

type EmailEnv = Readonly<Record<string, string | undefined>>;

export function resolveEmailConfig(env: EmailEnv): EmailConfig {
  const raw = env['EMAIL_PROVIDER']?.trim().toLowerCase() ?? '';
  if (raw.length === 0) return disabled(null, []);

  const parsed = EmailProviderNameSchema.safeParse(raw);
  if (!parsed.success) {
    return disabled(null, [
      'EMAIL_PROVIDER geçersiz (brevo | ses | fake | disabled bekleniyor) — e-posta kapalı',
    ]);
  }
  const requested = parsed.data;
  if (requested === 'disabled') return disabled(requested, []);
  if (requested === 'fake' && env['NODE_ENV'] === 'production') {
    return disabled(requested, [
      'EMAIL_PROVIDER=fake üretimde kullanılamaz (ADR-056 K4.5) — e-posta kapalı',
    ]);
  }
  if (requested === 'brevo' || requested === 'ses') {
    return disabled(requested, [
      `EMAIL_PROVIDER=${requested} için sağlayıcı bağdaştırıcısı bu sürümde yok (ADR-056 PR-2) — e-posta kapalı`,
    ]);
  }

  const pepper = env['SIGNUP_HMAC_PEPPER'] ?? '';
  if (!isUsablePepper(pepper)) {
    return disabled(requested, [
      `SIGNUP_HMAC_PEPPER yok, ${String(MIN_PEPPER_LENGTH)} karakterden kısa ya da başında/sonunda boşluk var — alıcı özeti kurulamaz, e-posta kapalı`,
    ]);
  }
  return { requested, effective: 'fake', pepper, problems: [] };
}

/**
 * The pepper is used byte-for-byte (never trimmed): trimming here but not in
 * ADR-055's signup code would silently produce two different keys from one env
 * line. Leading/trailing whitespace is therefore REJECTED instead (a copy-paste
 * artefact in `api.env`), not repaired (security review LOW-5).
 */
export function isUsablePepper(pepper: string): boolean {
  return pepper.length >= MIN_PEPPER_LENGTH && pepper === pepper.trim();
}

function disabled(requested: EmailProviderName | null, problems: string[]): EmailConfig {
  return { requested, effective: 'disabled', pepper: null, problems };
}
