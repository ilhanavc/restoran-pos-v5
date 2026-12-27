import {
  Router,
  type NextFunction,
  type Request,
  type Response,
  type Router as ExpressRouter,
} from 'express';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import {
  TenantExportPasswordRequestSchema,
  TenantExportListResponseSchema,
  TenantExportResponseSchema,
} from '@restoran-pos/shared-types';
import type { OwnPasswordGuard } from '../auth/own-password.js';
import { domainError } from '../errors.js';
import { logger } from '../logger.js';
import { authenticate } from '../middleware/authenticate';
import { authorize } from '../middleware/authorize';
import { validateBody, validateParams } from '../middleware/validate';
import type { TenantExports } from '../tenant-export/tenant-exports.js';
import { parseResponse } from '../utils/parse-response.js';

export interface AccountRouterDeps {
  accessSecret: string;
  /** ADR-062 K5 — shared with `/users` and `/payments`: one count of wrong passwords. */
  ownPassword: OwnPasswordGuard;
  /** `null` → `TENANT_EXPORT_DIR` is not set or unusable. */
  tenantExports: TenantExports | null;
}

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/**
 * ADR-066 K3 — "Verilerimi indir": the tenant's own data as one Excel file, admin
 * only, whatever the subscription says. Without a directory every endpoint answers
 * 404 `EXPORT_NOT_AVAILABLE` (a 5xx would raise an alarm for a setting).
 */
export function accountRouter(deps: AccountRouterDeps): ExpressRouter {
  const router = Router();
  const available = (): TenantExports => {
    if (deps.tenantExports === null) throw domainError('EXPORT_NOT_AVAILABLE', 404);
    return deps.tenantExports;
  };

  /**
   * POST /account/exports — 202 `{ export }`; the file is made in the background.
   * Open while locked (K3.6). 403 USER_CURRENT_PASSWORD_REQUIRED / _INVALID ·
   * 409 EXPORT_IN_PROGRESS · 429 EXPORT_LIMIT_REACHED (3 in 24 hours).
   */
  router.post(
    '/exports',
    authenticate(deps.accessSecret, { allowWhenLocked: true }),
    authorize(['admin']),
    deps.ownPassword.limiter,
    validateBody(TenantExportPasswordRequestSchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const exports = available();
        deps.ownPassword.require(await deps.ownPassword.confirm(req, res));
        const { tenantId, userId } = req.user!;
        const created = await exports.request(tenantId, userId);
        res.status(202).json({ data: parseResponse(TenantExportResponseSchema, { export: created }) });
      } catch (err) {
        next(err);
      }
    },
  );

  /** GET /account/exports — the last 24 hours, newest first. */
  router.get(
    '/exports',
    authenticate(deps.accessSecret),
    authorize(['admin']),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const list = await available().list(req.user!.tenantId);
        res.status(200).json({ data: parseResponse(TenantExportListResponseSchema, list) });
      } catch (err) {
        next(err);
      }
    },
  );

  /**
   * POST /account/exports/:id/file — the bytes, with the session's Authorization
   * header (K3.9; no link is ever made). The password is asked again: the admin may
   * leave the till while the file is ready (Amendment 2). Open while locked.
   * 403 USER_CURRENT_PASSWORD_REQUIRED / _INVALID · 404 EXPORT_NOT_FOUND, also for
   * another tenant's file · 409 EXPORT_NOT_READY · 410 EXPORT_EXPIRED ·
   * 429 EXPORT_DOWNLOAD_LIMIT_REACHED (5).
   */
  router.post(
    '/exports/:id/file',
    authenticate(deps.accessSecret, { allowWhenLocked: true }),
    authorize(['admin']),
    deps.ownPassword.limiter,
    validateParams(z.object({ id: z.string().uuid() })),
    validateBody(TenantExportPasswordRequestSchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const exports = available();
        deps.ownPassword.require(await deps.ownPassword.confirm(req, res));
        const { tenantId, userId } = req.user!;
        const file = await exports.openFile(tenantId, userId, req.params['id'] as string);
        res.status(200).set({
          'Content-Type': XLSX,
          'Content-Length': String(file.sizeBytes),
          'Content-Disposition': `attachment; filename="verilerim-${file.createdAt.toISOString().slice(0, 10)}.xlsx"`,
          'Cache-Control': 'no-store',
          // Nginx would otherwise put a slow download into its own temporary files.
          'X-Accel-Buffering': 'no',
        });
        // Closes the handle on success, on error and when the client goes away.
        await pipeline(file.handle.createReadStream(), res);
      } catch (err) {
        if (!res.headersSent) return next(err);
        logger.info({ err: err instanceof Error ? err.message : String(err) }, '[tenant-export] İndirme yarıda kesildi');
        res.destroy();
      }
    },
  );

  return router;
}
