import { AxiosError } from 'axios';
import i18n from 'i18next';

/**
 * Backend error envelope (ADR-006 §2):
 *   { error: { code, message_key, details? } }
 */
interface ErrorEnvelope {
  error?: {
    code?: string;
    message_key?: string;
    details?: unknown;
  };
}

/**
 * Picks the interpolation values a code text may use from `details`.
 * Only a numeric `limit` today (`TRIAL_QUOTA_EXCEEDED`, ADR-055 K7) — an
 * explicit allowlist, so arbitrary detail keys never reach i18next options.
 */
function interpolationFrom(details: unknown): { limit?: string } {
  if (typeof details === 'object' && details !== null && 'limit' in details) {
    const limit = (details as { limit: unknown }).limit;
    // Turkish digit grouping (5500 → "5.500"); still numeric-only input.
    if (typeof limit === 'number' && Number.isFinite(limit)) return { limit: limit.toLocaleString('tr-TR') };
  }
  return {};
}

/**
 * Extracts a localized, user-facing message from an unknown error.
 * Lookup order:
 *   1. error.{CODE} from registry — **the contract** (ADR-006 §2 Amd, S141)
 *   2. message_key (server-provided i18n key) — pratikte HİÇ İSABET ETMEZ
 *   3. Network error fallback (no response)
 *   4. Generic `error._unknown`
 *
 * ⚠️ 2. adım ölü bir daldır: sunucunun gönderdiği `message_key` değerlerinin
 * (98 adet) hiçbiri bu sözlükte YOK — ölçüldü, S141. Dal savunma amaçlı duruyor
 * ama **yeni bir koda metin eklerken `error.{CODE}` yazılmalı**; yalnız sunucu
 * tarafındaki `AUTH_MESSAGE_KEYS`'e girdi eklemek kullanıcıya metin göstermez,
 * sessizce 4. adıma ("Beklenmeyen hata oluştu") düşer.
 *
 * ℹ️ Kullanıcı yönetimi ekranı bu fonksiyonu genelde KULLANMAZ; kendi namespace'inde
 * `admin.users.errors.{CODE}` arar (`UsersPage.tsx`). Yeni bir `/users` hata
 * kodunun metni oraya yazılır. İstisna: `TRIAL_QUOTA_EXCEEDED` (ADR-055 K7) —
 * kullanıcı, müşteri, içe aktarma, ürün ve salon ekranları bu kodu buraya yollar.
 *
 * Never returns raw stack traces or backend messages — all UI text passes through i18n.
 */
export function getErrorMessage(error: unknown): string {
  if (error instanceof AxiosError) {
    if (!error.response) {
      return i18n.t('auth.error.networkError');
    }
    const data = error.response.data as ErrorEnvelope | undefined;
    const code = data?.error?.code;
    if (code) {
      const codeKey = `error.${code}`;
      if (i18n.exists(codeKey)) return i18n.t(codeKey, interpolationFrom(data?.error?.details));
    }
    const messageKey = data?.error?.message_key;
    if (messageKey && i18n.exists(messageKey)) {
      return i18n.t(messageKey);
    }
  }
  return i18n.t('error._unknown');
}
