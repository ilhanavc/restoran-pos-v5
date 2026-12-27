import { z } from 'zod';
import { OwnPasswordInputSchema } from './two-step.js';

/** ADR-066 K3 — "Verilerimi indir": the tenant's whole data as one Excel file. */

export const TenantExportStatusSchema = z.enum([
  'queued',
  'running',
  'ready',
  'failed',
  'too_large',
  'expired',
]);
export type TenantExportStatus = z.infer<typeof TenantExportStatusSchema>;

/** Body of both the request for a file and its download. */
export const TenantExportPasswordRequestSchema = z.object({
  /** K3.5, Amendment 2 — required (403), the admin's OWN password. */
  currentPassword: OwnPasswordInputSchema.optional(),
});

export const TenantExportSchema = z.object({
  id: z.string().uuid(),
  status: TenantExportStatusSchema,
  createdAt: z.string().datetime(),
  /** Set once the file is ready. */
  rowCount: z.number().int().nonnegative().nullable(),
  sizeBytes: z.number().int().nonnegative().nullable(),
  expiresAt: z.string().datetime().nullable(),
  downloadsLeft: z.number().int().nonnegative(),
});
export type TenantExport = z.infer<typeof TenantExportSchema>;

export const TenantExportResponseSchema = z.object({ export: TenantExportSchema });
export const TenantExportListResponseSchema = z.object({
  /** Newest first. */
  exports: z.array(TenantExportSchema),
  /** How many more files may be asked for right now (3 in 24 hours). */
  requestsLeft: z.number().int().nonnegative(),
});
export type TenantExportList = z.infer<typeof TenantExportListResponseSchema>;
