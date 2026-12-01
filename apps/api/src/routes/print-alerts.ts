import { randomUUID } from 'node:crypto';
import {
  Router,
  type NextFunction,
  type Request,
  type Response,
  type Router as ExpressRouter,
} from 'express';
import { sql, type Kysely } from 'kysely';
import rateLimit from 'express-rate-limit';
import type { Server as IoServer } from 'socket.io';
import { z } from 'zod';
import { withTenant, type DB } from '@restoran-pos/db';
import {
  KITCHEN_STATION_KINDS,
  OrderTypeSchema,
  PRINT_ALERT_MAX,
  PRINT_ALERT_NOT_REPRINTABLE_ERROR_CODE,
  PRINT_ALERT_RATE_LIMITED_ERROR_CODE,
  PrintAlertAcknowledgeRequestSchema,
  PrintAlertVariantSchema,
  isKitchenStation,
  type PrintAlertDto,
} from '@restoran-pos/shared-types';
import { authenticate } from '../middleware/authenticate';
import { authorize } from '../middleware/authorize';
import { AUTH_MESSAGE_KEYS, domainError } from '../errors.js';
import { emitPrintAlertsChanged } from '../print/print-alerts-emit.js';

export interface PrintAlertsRouterDeps {
  db: Kysely<DB>;
  accessSecret: string;
  /** ADR-004 Amd15 K7 — `print_alerts.changed`; `undefined` → no emit. */
  io?: IoServer;
}

/** K1 kinds as a SQL `text[]` parameter. */
const ALERT_KINDS: string[] = [...KITCHEN_STATION_KINDS];

/** K4 — reprint quota per user (double click + angry repeat). */
const REPRINT_LIMIT_PER_MINUTE = 30;

const JobIdSchema = z.string().uuid();

/**
 * `payload.meta` is agent-opaque JSON written by the enqueue helpers. Each field
 * is read leniently (`catch`) so one odd value never hides the whole alert.
 */
const AlertMetaSchema = z.object({
  orderId: z.string().uuid().nullable().catch(null).default(null),
  orderNo: z.number().int().nullable().catch(null).default(null),
  variant: PrintAlertVariantSchema.catch('order').default('order'),
  reprintOf: z.string().uuid().nullable().catch(null).default(null),
});

interface AlertRow {
  id: string;
  kind: string | null;
  meta: unknown;
  updated_at: Date;
  last_error: string | null;
  order_no: number | null;
  order_type: string | null;
  order_status: string | null;
  table_code_snapshot: string | null;
  area_name_snapshot: string | null;
}

interface ReprintLockRow {
  status: string;
  kind: string | null;
  has_bytes: boolean;
  within_window: boolean;
  is_cancelled_order_ticket: boolean;
  reprint_job_id: string | null;
}

/**
 * ADR-004 Amendment 15 — lost kitchen ticket alerts (K1/K2/K4/K5/K7).
 *
 * An alert is a query, not a table (K2): `print_jobs` row with
 * `status='cancelled'` ∧ kind ∈ KITCHEN_STATION_KINDS ∧ `acknowledged_at IS NULL`
 * ∧ `updated_at` within 24 h. User JWT, roles `admin` + `cashier` (K4). Every
 * query runs inside `withTenant` (force-RLS, ADR-041) and also pins
 * `tenant_id` explicitly.
 *
 *   GET  /                    → 200 `{ data: { alerts: PrintAlertDto[] } }`
 *   POST /acknowledge         → 200 `{ data: { acknowledgedJobIds } }`
 *   POST /:jobId/reprint      → 200 `{ data: { reprintJobId, created } }`
 */
export function printAlertsRouter(deps: PrintAlertsRouterDeps): ExpressRouter {
  const router = Router();

  // Keyed by USER (placed after `authenticate`): two cashiers behind the same
  // NAT must not throttle each other.
  const reprintLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: REPRINT_LIMIT_PER_MINUTE,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: (req) => req.user!.userId,
    handler: (_req, res) => {
      res.status(429).json({
        error: {
          code: PRINT_ALERT_RATE_LIMITED_ERROR_CODE,
          message_key: AUTH_MESSAGE_KEYS[PRINT_ALERT_RATE_LIMITED_ERROR_CODE],
        },
      });
    },
  });

  router.get(
    '/',
    authenticate(deps.accessSecret),
    authorize(['admin', 'cashier']),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const tenantId = req.user!.tenantId;
        // The order join supplies table/area/type snapshots (meta carries no
        // table label). Only `meta` is read from the payload — the ticket
        // bytes never leave the DB on this path (K4). The orderId cast is
        // guarded so a malformed meta value yields NULL instead of a 22P02.
        const result = await withTenant(deps.db, tenantId, (trx) =>
          sql<AlertRow>`
            SELECT pj.id,
                   pj.payload->>'kind' AS kind,
                   pj.payload->'meta' AS meta,
                   pj.updated_at,
                   pj.last_error,
                   o.order_no,
                   o.order_type,
                   o.status::text AS order_status,
                   o.table_code_snapshot,
                   o.area_name_snapshot
            FROM print_jobs pj
            LEFT JOIN LATERAL (
              SELECT order_no, order_type, status, table_code_snapshot, area_name_snapshot
              FROM orders
              WHERE orders.tenant_id = pj.tenant_id
                AND orders.id = CASE
                  WHEN pj.payload->'meta'->>'orderId'
                       ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                  THEN (pj.payload->'meta'->>'orderId')::uuid
                END
            ) o ON true
            WHERE pj.tenant_id = ${tenantId}
              AND pj.status = 'cancelled'
              AND pj.acknowledged_at IS NULL
              AND pj.updated_at > now() - interval '24 hours'
              AND pj.payload->>'kind' = ANY(${ALERT_KINDS}::text[])
            ORDER BY pj.updated_at DESC
            LIMIT ${PRINT_ALERT_MAX}
          `.execute(trx),
        );
        const alerts = result.rows.flatMap((row) => {
          const dto = rowToAlertDto(row);
          return dto === null ? [] : [dto];
        });
        res.status(200).json({ data: { alerts } });
      } catch (err) {
        next(err);
      }
    },
  );

  /**
   * Closes only the given ids that are still open alerts (cancelled, K1 kind,
   * not yet acknowledged). A repeated press is a 200 no-op. An id that does not
   * exist in the caller's tenant → 404 and nothing is written (all-or-nothing,
   * one transaction) — other tenants' jobs are invisible under RLS.
   */
  router.post(
    '/acknowledge',
    authenticate(deps.accessSecret),
    authorize(['admin', 'cashier']),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const parsed = PrintAlertAcknowledgeRequestSchema.safeParse(req.body);
        if (!parsed.success) {
          return next(parsed.error);
        }
        const { tenantId, userId } = req.user!;
        const jobIds = [...new Set(parsed.data.jobIds)];

        const acknowledgedJobIds = await withTenant(deps.db, tenantId, async (trx) => {
          const known = await trx
            .selectFrom('print_jobs')
            .select('id')
            .where('tenant_id', '=', tenantId)
            .where('id', 'in', jobIds)
            .execute();
          if (known.length !== jobIds.length) {
            throw domainError('PRINT_JOB_NOT_FOUND', 404);
          }
          const updated = await sql<{ id: string }>`
            UPDATE print_jobs
            SET acknowledged_at = now(),
                acknowledged_by_user_id = ${userId}
            WHERE tenant_id = ${tenantId}
              AND id = ANY(${jobIds}::uuid[])
              AND acknowledged_at IS NULL
              AND status = 'cancelled'
              AND payload->>'kind' = ANY(${ALERT_KINDS}::text[])
              -- K2 window: the updated_at trigger would otherwise restart the
              -- 30-day purge clock of an old job and reopen it for reprint.
              AND updated_at > now() - interval '24 hours'
            RETURNING id
          `.execute(trx);
          return updated.rows.map((r) => r.id);
        });

        if (acknowledgedJobIds.length > 0) {
          emitPrintAlertsChanged(deps.io, tenantId);
        }
        res.status(200).json({ data: { acknowledgedJobIds } });
      } catch (err) {
        next(err);
      }
    },
  );

  /**
   * K5 — "Tekrar bas": a NEW queued job with the very same bytes; the old job
   * stays `cancelled` and is acknowledged. One transaction, `FOR UPDATE` on the
   * old row: a concurrent second request waits on the lock, then sees
   * `reprint_job_id` and returns the same id without creating anything.
   *
   * The copy is built in SQL from the old payload (`payload || meta.reprintOf`)
   * so the bytes never round-trip through Node and cannot drift. Agents need no
   * wake-up: the claim long-poll (`GET /print/v1/jobs/next`) re-reads the
   * queue every 500 ms, exactly as for a normal kitchen enqueue.
   */
  router.post(
    '/:jobId/reprint',
    authenticate(deps.accessSecret),
    authorize(['admin', 'cashier']),
    reprintLimiter,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = req.user!;
        const jobIdParsed = JobIdSchema.safeParse(req.params['jobId']);
        if (!jobIdParsed.success) {
          return next(domainError('PRINT_JOB_NOT_FOUND', 404));
        }
        const oldJobId = jobIdParsed.data;

        const outcome = await withTenant(deps.db, tenantId, async (trx) => {
          const locked = await sql<ReprintLockRow>`
            SELECT status,
                   payload->>'kind' AS kind,
                   jsonb_typeof(payload->'bytesBase64') = 'string' AS has_bytes,
                   -- created_at, not updated_at: acknowledging bumps updated_at
                   -- (trigger) and must not extend the reprint window.
                   created_at > now() - interval '24 hours' AS within_window,
                   -- Product owner (2026-12-01): an ordinary ticket of an order
                   -- cancelled meanwhile must not be printed (it would be cooked).
                   -- Cancel tickets (meta.variant item-cancel/order-cancel) stay
                   -- reprintable.
                   (
                     COALESCE(payload->'meta'->>'variant', 'order') = 'order'
                     AND EXISTS (
                       SELECT 1 FROM orders o
                       WHERE o.tenant_id = print_jobs.tenant_id
                         AND o.status = 'cancelled'
                         AND o.id::text = payload->'meta'->>'orderId'
                     )
                   ) AS is_cancelled_order_ticket,
                   reprint_job_id
            FROM print_jobs
            WHERE id = ${oldJobId} AND tenant_id = ${tenantId}
            FOR UPDATE OF print_jobs
          `.execute(trx);
          const row = locked.rows[0];
          if (row === undefined) {
            throw domainError('PRINT_JOB_NOT_FOUND', 404);
          }
          if (row.reprint_job_id !== null) {
            return { reprintJobId: row.reprint_job_id, created: false };
          }
          if (
            row.status !== 'cancelled' ||
            !isKitchenStation(row.kind) ||
            !row.has_bytes ||
            !row.within_window ||
            row.is_cancelled_order_ticket
          ) {
            throw domainError(PRINT_ALERT_NOT_REPRINTABLE_ERROR_CODE, 409);
          }

          const newJobId = randomUUID();
          await sql`
            INSERT INTO print_jobs (id, tenant_id, status, payload, target_agent_id)
            SELECT ${newJobId},
                   tenant_id,
                   'queued',
                   payload || jsonb_build_object(
                     'meta',
                     COALESCE(payload->'meta', '{}'::jsonb)
                       || jsonb_build_object('reprintOf', id::text)
                   ),
                   target_agent_id
            FROM print_jobs
            WHERE id = ${oldJobId} AND tenant_id = ${tenantId}
          `.execute(trx);
          // First acknowledgement wins: a reprint after "Gördüm" keeps who saw it.
          await sql`
            UPDATE print_jobs
            SET reprint_job_id = ${newJobId},
                acknowledged_by_user_id = CASE
                  WHEN acknowledged_at IS NULL THEN ${userId}::uuid
                  ELSE acknowledged_by_user_id
                END,
                acknowledged_at = COALESCE(acknowledged_at, now())
            WHERE id = ${oldJobId} AND tenant_id = ${tenantId}
          `.execute(trx);
          return { reprintJobId: newJobId, created: true };
        });

        if (outcome.created) {
          emitPrintAlertsChanged(deps.io, tenantId);
        }
        res.status(200).json({ data: outcome });
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}

/** DB row → DTO; `null` for a row whose kind is outside K1 (defensive). */
function rowToAlertDto(row: AlertRow): PrintAlertDto | null {
  if (!isKitchenStation(row.kind)) return null;
  const meta = AlertMetaSchema.parse(isRecord(row.meta) ? row.meta : {});
  const orderType = OrderTypeSchema.safeParse(row.order_type);
  return {
    jobId: row.id,
    kind: row.kind,
    variant: meta.variant,
    orderId: meta.orderId,
    orderNo: meta.orderNo ?? row.order_no,
    orderType: orderType.success ? orderType.data : null,
    tableLabel: row.table_code_snapshot,
    areaLabel: row.area_name_snapshot,
    failedAt: row.updated_at.toISOString(),
    lastError: row.last_error,
    reprintOf: meta.reprintOf,
    // Mirrors the reprint guard (`is_cancelled_order_ticket`).
    reprintable: !(meta.variant === 'order' && row.order_status === 'cancelled'),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
