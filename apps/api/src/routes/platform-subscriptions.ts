import { Router, type Request, type RequestHandler, type Router as ExpressRouter } from 'express';
import { sql, type Kysely, type RawBuilder } from 'kysely';
import type { DB } from '@restoran-pos/db';
import {
  PlatformChangeResponseSchema,
  PlatformHistoryResponseSchema,
  PlatformPaymentRequestSchema,
  PlatformReferenceUseSchema,
  PlatformTenantListResponseSchema,
  PlatformTenantSchema,
  PlatformTrialExtensionRequestSchema,
  PlatformUnlockRequestSchema,
  type PlatformTenant,
} from '@restoran-pos/shared-types';
import { z } from 'zod';
import { AuthError, domainError } from '../errors.js';
import { logger } from '../logger.js';
import { requirePlatformSession } from '../middleware/platform-session.js';
import { PlatformDbError, type PlatformIdentity } from '../platform/identity.js';
import { daysLeftOf, lastDayOf } from '../platform/last-day.js';
import { platformStore } from '../subscriptions/platform-store.js';
import {
  extendTrial,
  recordPayment,
  SubscriptionRefusedError,
  unlock,
  type RuleContext,
  type SubscriptionRefusalCode,
  type SubscriptionStore,
} from '../subscriptions/service.js';

/**
 * ADR-065 PR-4 (K5, K6) — list, history and the three changes. Mounted by
 * `platformRouter` at `/tenants`, i.e. behind its Host, Origin, limiter and body
 * checks. `requirePlatformSession` stands before every handler: the functions that
 * read (`platform_list_tenants`, `…_history`, `…_lock`) do not check a session.
 */
export interface PlatformSubscriptionsDeps {
  /** `app_platform` pool. */
  readonly db: Kysely<DB>;
  readonly origin: string;
  readonly identity: Pick<PlatformIdentity, 'touchSession'>;
  /** `TENANT_ID`: the live restaurant can never be changed from here. */
  readonly liveTenantId: string;
  readonly alarm: (message: string) => void;
}

/**
 * Refusals that may leave the server, as `PLATFORM_<code>` without the message (it
 * names flags of the ops script). A code that is missing here cannot come from this
 * path; if it does, that is a bug → 500.
 */
export const REFUSAL_STATUS: Partial<Record<SubscriptionRefusalCode, number>> = {
  INVALID_REFERENCE: 400,
  REFERENCE_IS_IBAN: 400,
  INVALID_AMOUNT: 400,
  INVALID_DAYS: 400,
  INVALID_DATE: 400,
  PERIOD_IN_PAST: 400,
  PERIOD_TOO_FAR: 400,
  SESSION_INVALID: 401,
  TENANT_NOT_FOUND: 404,
  LIVE_TENANT: 409,
  COMPLIMENTARY: 409,
  ACTION_NOT_ALLOWED: 409,
  PERIOD_SHORTENED: 409,
  TRIAL_SHORTENED: 409,
  REFERENCE_USED: 409,
  STATE_CHANGED: 409,
  REQUEST_MISMATCH: 409,
};

/** Raised by the functions only when the caller broke its contract. */
const CONTRACT_SQLSTATES: readonly unknown[] = ['22023', '25000'];

interface ListRow {
  tenant_id: string;
  name: string;
  slug: string;
  created_at: Date;
  status: string | null;
  trial_ends_at: Date | null;
  paid_until: Date | null;
  locked_at: Date | null;
  lock_reason: string | null;
  version: string | null;
}

interface HistoryRow {
  created_at: Date;
  event_type: string;
  amount_cents: number | null;
  reference: string | null;
  performed_by: string | null;
}

function toTenant(row: ListRow, now: Date): PlatformTenant {
  const status = PlatformTenantSchema.shape.status.parse(row.status);
  return PlatformTenantSchema.parse({
    id: row.tenant_id,
    name: row.name,
    slug: row.slug,
    createdAt: row.created_at.toISOString(),
    status,
    trialLastDay: lastDayOf(row.trial_ends_at),
    paidLastDay: lastDayOf(row.paid_until),
    daysLeft: status === null ? null : daysLeftOf({ status, trialEndsAt: row.trial_ends_at, paidUntil: row.paid_until }, now),
    lockedAt: row.locked_at?.toISOString() ?? null,
    lockReason: row.lock_reason,
    version: row.version,
  });
}

export function platformSubscriptionsRouter(deps: PlatformSubscriptionsDeps): ExpressRouter {
  const router = Router();
  const { db } = deps;

  async function read<T>(fn: string, query: RawBuilder<T>): Promise<T[]> {
    try {
      return (await query.execute(db)).rows;
    } catch (err) {
      throw new PlatformDbError(fn, err);
    }
  }
  async function listTenants(): Promise<PlatformTenant[]> {
    const now = new Date();
    const rows = await read('platform_list_tenants', sql<ListRow>`SELECT * FROM public.platform_list_tenants()`);
    return rows.map((row) => toTenant(row, now));
  }
  function tenantIdOf(req: Request): string {
    const id = z.string().uuid().safeParse(req.params['tenantId']);
    if (!id.success) throw domainError('VALIDATION_ERROR', 400);
    return id.data;
  }

  router.get('/', requirePlatformSession(deps), async (_req, res, next) => {
    try {
      res.status(200).json(PlatformTenantListResponseSchema.parse({ tenants: await listTenants() }));
    } catch (err) {
      next(err);
    }
  });

  router.get('/:tenantId/history', requirePlatformSession(deps), async (req, res, next) => {
    try {
      const tenantId = tenantIdOf(req);
      const rows = await read(
        'platform_subscription_history',
        sql<HistoryRow>`SELECT * FROM public.platform_subscription_history(${tenantId}::uuid)`,
      );
      res.status(200).json(
        PlatformHistoryResponseSchema.parse({
          events: rows.map((row) => ({
            createdAt: row.created_at.toISOString(),
            eventType: row.event_type,
            amountCents: row.amount_cents,
            reference: row.reference,
            performedBy: row.performed_by,
          })),
        }),
      );
    } catch (err) {
      next(err);
    }
  });

  // ── changes ──────────────────────────────────────────────────────────────

  /** What the client may learn of a refusal; everything else becomes a 500. */
  async function toClientError(err: unknown): Promise<unknown> {
    if (err instanceof AuthError) return err;
    if (err instanceof SubscriptionRefusedError) {
      const status = REFUSAL_STATUS[err.code];
      if (status === undefined) return new Error(`platform path refused with an unexpected code: ${err.code}`);
      const use = err.referenceUse;
      if (use === undefined) return domainError(`PLATFORM_${err.code}`, status);
      const owner = (await listTenants()).find((t) => t.id === use.tenantId);
      return domainError(
        `PLATFORM_${err.code}`,
        status,
        PlatformReferenceUseSchema.parse({
          business: owner === undefined ? null : { name: owner.name, slug: owner.slug },
          recordedAt: use.recordedAt.toISOString(),
        }),
      );
    }
    const sqlState = typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined;
    if (sqlState === undefined) return err;
    if (CONTRACT_SQLSTATES.includes(sqlState)) {
      deps.alarm(`Abonelik işlemi veritabanı denetimine takıldı (SQLSTATE ${String(sqlState)}): yazılım hatası, hiçbir şey yazılmadı`);
    }
    return new PlatformDbError('platform_subscription_apply', err);
  }

  /** One rule function in one transaction; answers with the end IT gave and the line as it is now. */
  function change<T extends { requestId: string; version: string }>(
    schema: z.ZodType<T>,
    action: string,
    apply: (store: SubscriptionStore, tenantId: string, input: T, ctx: RuleContext) => Promise<Date | null>,
  ): RequestHandler {
    return async (req, res, next) => {
      try {
        const tenantId = tenantIdOf(req);
        const parsed = schema.safeParse(req.body);
        // Without details: a zod message could repeat what was typed.
        if (!parsed.success) throw domainError('VALIDATION_ERROR', 400);
        const input = parsed.data;
        const session = req.platformSession;
        if (session === undefined) throw domainError('PLATFORM_SESSION_INVALID', 401);

        const endsAt = await db
          .transaction()
          // The functions refuse any other level (mig 087).
          .setIsolationLevel('read committed')
          .execute((trx) => {
            const store = platformStore(trx, {
              sessionHash: session.sessionHash,
              requestId: input.requestId,
              expectedVersion: input.version,
            });
            return apply(store, tenantId, input, { liveTenantId: deps.liveTenantId, now: new Date() });
          });
        logger.info({ event: 'platform.subscription_changed', action }, 'platform.subscription_changed');
        // Committed. If this read fails, the retry brings the same answer.
        const tenant = (await listTenants()).find((t) => t.id === tenantId) ?? null;
        res.status(200).json(PlatformChangeResponseSchema.parse({ lastDay: lastDayOf(endsAt), tenant }));
      } catch (err) {
        next(await toClientError(err).catch((e: unknown) => e));
      }
    };
  }

  router.post(
    '/:tenantId/payments',
    requirePlatformSession(deps),
    change(PlatformPaymentRequestSchema, 'record_payment', async (store, tenantId, input, ctx) => {
      const { until, amountCents, reference } = input;
      return (await recordPayment(store, tenantId, { until, amountCents, reference, method: 'transfer' }, ctx)).paidUntilAfter;
    }),
  );

  router.post(
    '/:tenantId/trial-extension',
    requirePlatformSession(deps),
    change(PlatformTrialExtensionRequestSchema, 'extend_trial', async (store, tenantId, input, ctx) =>
      (await extendTrial(store, tenantId, input.days, ctx)).after,
    ),
  );

  router.post(
    '/:tenantId/unlock',
    requirePlatformSession(deps),
    change(PlatformUnlockRequestSchema, 'unlock', async (store, tenantId, input, ctx) => {
      const done = await unlock(store, tenantId, input.to === 'trial' ? { to: 'trial', days: input.days } : { to: 'active', until: input.until }, ctx);
      return done.trialEndsAt ?? done.paidUntil;
    }),
  );

  return router;
}
