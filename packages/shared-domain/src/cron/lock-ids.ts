/**
 * ADR-002 §13.2.E — Cron lock id registry.
 *
 * `pg_try_advisory_lock(bigint)` — tek-shot 64-bit integer key. İki cron
 * instance aynı anda aynı task'i koşmasın diye her task'e sabit lock id
 * atanır. Yeni task eklenirken bu listeden sıradaki id seçilir; çakışma
 * olmaması için merkezi registry.
 *
 * Numarama düzeni: `4_201_xxx` — "4" cron, "201" TTL cleanup family.
 */
export const CRON_LOCK_IDS = {
  TTL_CLEANUP_AUDIT_LOGS: 4_201_001n,
  TTL_CLEANUP_CALL_LOGS: 4_201_002n,
  TTL_CLEANUP_PRINT_JOBS: 4_201_003n,
  /**
   * ADR-041 Amd6 K5 — retention watchdog (09:00). Diğer TTL task'larının gece
   * gerçekten koştuğunu `audit.purge` izlerinden doğrular. Aynı aileden
   * (`4_201_xxx`) çünkü aynı retention akışını izliyor.
   */
  RETENTION_WATCHDOG: 4_201_004n,
  /**
   * KVKK m.7 (S136) — `refresh_tokens` 37 gün retention'ı. Migration `002:16`'da
   * beyan edilmiş ama hiç uygulanmamış olan politikanın kodu. ⚠️ Bu task satır
   * SİLMEZ, PII kolonlarını NULL'lar (anonimleştirme — gerekçe
   * `apps/api/src/cron/ttl-cleanup.ts` `REFRESH_TOKEN_GRACE_DAYS` JSDoc'unda).
   */
  TTL_CLEANUP_REFRESH_TOKENS: 4_201_005n,
  /** ADR-056 K3.2 — `email_deliveries` 90 gün saklama (PII'siz teslim defteri). */
  TTL_CLEANUP_EMAIL_DELIVERIES: 4_201_006n,
  /** ADR-055 K1/K3 — expired `signup_requests` (24 h pending applications, plain email). */
  TTL_CLEANUP_SIGNUP_REQUESTS: 4_201_007n,
  /** ADR-055 K9 — expired unused invites; used invites after 24 months. */
  TTL_CLEANUP_SIGNUP_INVITES: 4_201_008n,
  /** ADR-055 K6.3 — `signup_fingerprints.ip_hmac` set to NULL after 30 days. */
  TTL_CLEANUP_SIGNUP_FINGERPRINT_IPS: 4_201_009n,
  /** ADR-055 K6.3 — `signup_fingerprints` rows deleted after 24 months. */
  TTL_CLEANUP_SIGNUP_FINGERPRINTS: 4_201_010n,
  /** ADR-061 K4 — expired `account_link_tokens` (reset / email-change links). */
  TTL_CLEANUP_ACCOUNT_LINK_TOKENS: 4_201_011n,
  /** ADR-062 K4 — two-step sign-in attempts older than 24 h. */
  TTL_CLEANUP_LOGIN_CHALLENGES: 4_201_012n,
  /** ADR-062 K4 — trusted devices past their 30 days. */
  TTL_CLEANUP_TRUSTED_DEVICES: 4_201_013n,
  /** ADR-065 K8 — `platform_purge()`: platform events, failed sign-ins, ended sessions. */
  TTL_CLEANUP_PLATFORM: 4_201_014n,
  /** ADR-066 K6 — closing and deleting locked businesses (04:40); held per transaction. */
  TENANT_PURGE: 4_201_015n,
  /** ADR-067 K9 — personal data of delivery platform orders, emptied after 30 days. */
  TTL_CLEANUP_PLATFORM_CONTACTS: 4_201_016n,
  /**
   * ADR-056 K6.5 — NOT a cron: transaction-scoped lock (`pg_advisory_xact_lock`)
   * that serialises "count limits + claim" for every email send, so concurrent
   * sends cannot exceed the per-recipient / global caps (also across processes).
   * Kept in this registry only so no advisory-lock id collides. Family `4_202_xxx`.
   */
  EMAIL_LEDGER_RESERVE: 4_202_001n,
} as const;

export type CronLockId = (typeof CRON_LOCK_IDS)[keyof typeof CRON_LOCK_IDS];
