import { z } from 'zod';
import { isUsablePepper } from '../email/email-config.js';

/**
 * ADR-055 K9 — self-service signup switches, read once at startup.
 *
 * `SIGNUP_ENABLED` defaults OFF: unless it is exactly `1` the `app_signup` pool
 * is never opened and `/signup*` answers 404 like a route that does not exist.
 * `SIGNUP_MODE` defaults to `invite` (pilot, K9 / S4); `open` needs PoW (PR-3).
 * `SIGNUP_DATABASE_URL` is read (and deleted from `process.env`) by `index.ts`.
 */
export type SignupMode = 'invite' | 'open';

export interface SignupConfig {
  readonly enabled: boolean;
  readonly mode: SignupMode;
  /** `SIGNUP_HMAC_PEPPER` (K6.2, shared with ADR-056); `null` when unusable → signup stays closed. */
  readonly pepper: string | null;
  /** `SUPPORT_EMAIL` — recipient of `owner.newSignup` (K8.4); `null` → that notification is skipped. */
  readonly supportEmail: string | null;
  /** Turkish operator messages (never contain secret values). */
  readonly problems: readonly string[];
}

/** The closed default: what `buildApp` uses when no signup options are passed (tests, old callers). */
export const SIGNUP_DISABLED: SignupConfig = {
  enabled: false,
  mode: 'invite',
  pepper: null,
  supportEmail: null,
  problems: [],
};

const SupportEmailSchema = z.string().trim().email().max(254);

export function resolveSignupConfig(env: Readonly<Record<string, string | undefined>>): SignupConfig {
  const enabled = env['SIGNUP_ENABLED'] === '1';
  const problems: string[] = [];
  const rawMode = env['SIGNUP_MODE']?.trim().toLowerCase() ?? '';
  let mode: SignupMode = 'invite';
  let openLocked = false;
  if (rawMode === 'open') {
    mode = 'open';
    // ADR-055 K9 row 8 + PR-2 security review: open mode needs PoW (PR-3) and the
    // verify-time password check (pre-registration takeover). Until both land the
    // env cannot open it: `enabled` is forced off below and the operator is told why.
    openLocked = true;
    problems.push(
      'SIGNUP_MODE=open henüz açılamaz (iş-kanıtı PR-3 + doğrulamada şifre şartı yok) — kayıt uçları 404 davranır (ADR-055 PR-2 notu)',
    );
  } else if (rawMode !== '' && rawMode !== 'invite') {
    // Fail closed to the stricter mode: a typo must not open signup to everyone.
    problems.push('SIGNUP_MODE geçersiz (invite | open bekleniyor) — davetli kipe (invite) düşüldü');
  }
  const pepperRaw = env['SIGNUP_HMAC_PEPPER'] ?? '';
  const pepper = isUsablePepper(pepperRaw) ? pepperRaw : null;
  if (enabled && pepper === null) {
    problems.push('SIGNUP_ENABLED=1 ama SIGNUP_HMAC_PEPPER kullanılamaz — kayıt uçları 404 davranır (ADR-055 K6.2)');
  }
  const support = SupportEmailSchema.safeParse(env['SUPPORT_EMAIL'] ?? '');
  const supportEmail = support.success ? support.data : null;
  if (enabled && supportEmail === null) {
    problems.push('SIGNUP_ENABLED=1 ama SUPPORT_EMAIL yok — yeni kayıt bildirimi gönderilmez (ADR-055 K8.4)');
  }
  return { enabled: enabled && !openLocked, mode, pepper, supportEmail, problems: enabled ? problems : [] };
}
