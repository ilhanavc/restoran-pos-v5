export interface TenantRetention {
  /** `null` → closing is off: no warning, no date on screen, no deletion (ADR-066 K1.2). */
  days: number | null;
  /** Set but unusable: alarm at startup, treated as off. */
  problem: string | null;
}

export const MIN_RETENTION_DAYS = 30;
export const MAX_RETENTION_DAYS = 3650;

/**
 * ADR-066 K1.2 — `TENANT_DATA_RETENTION_DAYS`: how long the data of a locked business
 * is kept. There is no default and no value for "unlimited"; the database functions
 * check the number once more, so a mistake here cannot start a deletion. It also stays
 * off while the business cannot download its data (`canExport`).
 */
export function resolveTenantRetention(env: NodeJS.ProcessEnv, canExport: boolean): TenantRetention {
  const value = env['TENANT_DATA_RETENTION_DAYS']?.trim() ?? '';
  if (value === '') return { days: null, problem: null };
  // Digits only: Number() would also read "9e1" and "0x5a".
  const days = /^\d{1,4}$/.test(value) ? Number(value) : 0;
  if (days < MIN_RETENTION_DAYS || days > MAX_RETENTION_DAYS) {
    return {
      days: null,
      problem: `TENANT_DATA_RETENTION_DAYS ${MIN_RETENTION_DAYS} ile ${MAX_RETENTION_DAYS} arasında tam sayı olmalı; veri silme kapalı`,
    };
  }
  if (!canExport) {
    return {
      days: null,
      problem: 'TENANT_DATA_RETENTION_DAYS var ama "Verilerimi indir" kapalı (TENANT_EXPORT_DIR); veri silme kapalı',
    };
  }
  return { days, problem: null };
}
