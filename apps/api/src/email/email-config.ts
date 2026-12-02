/**
 * ADR-056 K4.5 — `EMAIL_PROVIDER = brevo | ses | fake | disabled` resolution.
 *
 * A missing or broken setting NEVER brings the API down (email is not needed for
 * the restaurant's service — priority #3): it resolves to `disabled` and every
 * reason is returned as a problem line for the caller to `logger.error`.
 *
 * - unset / empty                → `disabled` (default: prod behaviour unchanged)
 * - `fake` in production         → `disabled` + problem
 * - `ses`                        → `disabled` + problem: only Brevo is implemented (K2)
 * - `brevo` with a bad/missing   → `disabled` + problem (key, sender address, Reply-To)
 *   setting
 * - enabled but no usable pepper → `disabled` + problem (`recipient_hmac` needs it)
 */
import { z } from 'zod';
import { EmailProviderNameSchema, type EmailProviderName } from '@restoran-pos/shared-types';

/** The pepper is the ADR-055 secret; same minimum as the JWT secrets. */
export const MIN_PEPPER_LENGTH = 32;

/** ADR-056 S2 — sender display name unless `EMAIL_FROM_NAME` overrides it. */
export const DEFAULT_EMAIL_FROM_NAME = 'Restoran POS';

/** Brevo settings (K2, K5.1, K6.6) — addresses always come from env, never from code. */
export interface BrevoSettings {
  /** `EMAIL_PROVIDER_API_KEY` — env only (K6.6); never logged. */
  readonly apiKey: string;
  readonly fromName: string;
  /** `EMAIL_FROM_ADDRESS` (S2: the `posta.restoranpos.org` sending subdomain). */
  readonly fromAddress: string;
  /** `SUPPORT_EMAIL` (K5.1: replies reach the product owner's support inbox). */
  readonly replyTo: string;
}

export interface EmailConfig {
  /** What `EMAIL_PROVIDER` asked for (`null` when unset or unparseable). */
  readonly requested: EmailProviderName | null;
  /** What this build actually runs. */
  readonly effective: 'fake' | 'brevo' | 'disabled';
  /** Non-null only when `effective !== 'disabled'`. */
  readonly pepper: string | null;
  /** Non-null only when `effective === 'brevo'`. */
  readonly brevo: BrevoSettings | null;
  /** Turkish operator messages; never contain the secret values. */
  readonly problems: readonly string[];
}

type EmailEnv = Readonly<Record<string, string | undefined>>;

const EmailAddressSchema = z.string().trim().email().max(254);
/** Brevo keys are `xkeysib-<hex>-<alnum>`; the charset also rules out header injection. */
const ApiKeySchema = z.string().regex(/^[A-Za-z0-9_-]{20,256}$/);
/** Display name: no control characters (header injection), short enough for a From line. */
const FromNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(70)
  .regex(/^[^\p{Cc}"<>]+$/u);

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
  // Positive allowlist: a forgotten NODE_ENV must not leave `fake` on in prod.
  if (requested === 'fake' && env['NODE_ENV'] !== 'test' && env['NODE_ENV'] !== 'development') {
    return disabled(requested, [
      'EMAIL_PROVIDER=fake üretimde kullanılamaz (ADR-056 K4.5) — e-posta kapalı',
    ]);
  }
  if (requested === 'ses') {
    return disabled(requested, [
      'EMAIL_PROVIDER=ses için bağdaştırıcı yok; yalnız brevo uygulandı (ADR-056 K2, SES yedek) — e-posta kapalı',
    ]);
  }

  const problems: string[] = [];
  const pepper = env['SIGNUP_HMAC_PEPPER'] ?? '';
  if (!isUsablePepper(pepper)) {
    problems.push(
      `SIGNUP_HMAC_PEPPER yok, ${String(MIN_PEPPER_LENGTH)} karakterden kısa ya da başında/sonunda boşluk var — alıcı özeti kurulamaz, e-posta kapalı`,
    );
  }
  if (requested === 'fake') {
    return problems.length > 0 ? disabled(requested, problems) : { requested, effective: 'fake', pepper, brevo: null, problems };
  }

  const brevo = resolveBrevoSettings(env, problems);
  if (brevo === null || problems.length > 0) return disabled(requested, problems);
  return { requested, effective: 'brevo', pepper, brevo, problems };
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

/** Collects every Brevo problem at once so the operator fixes `api.env` in one go. */
function resolveBrevoSettings(env: EmailEnv, problems: string[]): BrevoSettings | null {
  const apiKey = ApiKeySchema.safeParse(env['EMAIL_PROVIDER_API_KEY'] ?? '');
  const fromAddress = EmailAddressSchema.safeParse(env['EMAIL_FROM_ADDRESS'] ?? '');
  const replyTo = EmailAddressSchema.safeParse(env['SUPPORT_EMAIL'] ?? '');
  const rawName = env['EMAIL_FROM_NAME']?.trim() ?? '';
  const fromName = FromNameSchema.safeParse(rawName.length > 0 ? rawName : DEFAULT_EMAIL_FROM_NAME);

  if (!apiKey.success) problems.push('EMAIL_PROVIDER_API_KEY yok ya da biçimi bozuk — e-posta kapalı');
  if (!fromAddress.success) problems.push('EMAIL_FROM_ADDRESS yok ya da geçerli bir e-posta adresi değil — e-posta kapalı');
  if (!replyTo.success) problems.push('SUPPORT_EMAIL yok ya da geçerli bir e-posta adresi değil (yanıt adresi) — e-posta kapalı');
  if (!fromName.success) problems.push('EMAIL_FROM_NAME geçersiz (en çok 70 karakter, denetim karakteri ve " < > yok) — e-posta kapalı');

  if (!apiKey.success || !fromAddress.success || !replyTo.success || !fromName.success) return null;
  return {
    apiKey: apiKey.data,
    fromName: fromName.data,
    fromAddress: fromAddress.data,
    replyTo: replyTo.data,
  };
}

function disabled(requested: EmailProviderName | null, problems: string[]): EmailConfig {
  return { requested, effective: 'disabled', pepper: null, brevo: null, problems };
}
