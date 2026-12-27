import {
  Router,
  type NextFunction,
  type Request,
  type Response,
  type Router as ExpressRouter,
} from 'express';
import { sql, type Kysely } from 'kysely';
import type { DB } from '@restoran-pos/db';
import {
  isLockPending,
  subscriptionDaysLeft,
  type SubscriptionStateInput,
} from '@restoran-pos/shared-domain';
import { SubscriptionStatusSchema, type SubscriptionSummary } from '@restoran-pos/shared-types';
import { authenticate } from '../middleware/authenticate';
import { authorize } from '../middleware/authorize';
import { localDate } from '../subscriptions/subscription-notices.js';
import { resolveTenantTimezone } from './reports/tz.js';

export interface SubscriptionRouterDeps {
  db: Kysely<DB>;
  accessSecret: string;
  /** Test seam; production reads `SUPPORT_PHONE` / `SUPPORT_EMAIL` from env. */
  support?: SupportContact | null;
  /** `TENANT_DATA_RETENTION_DAYS`; `null` → no deletion date is told (ADR-066 K2.6). */
  retentionDays: number | null;
}

/**
 * ADR-066 K2.6 — when the data of a locked business is deleted, or `null` while that
 * is not fixed: no setting, no warning yet, or a warning of an earlier lock (the join
 * on `locked_at`). A setting made longer since counts (K1.4).
 */
async function readDeletionDate(db: Kysely<DB>, tenantId: string, retentionDays: number | null): Promise<Date | null> {
  if (retentionDays === null) return null;
  const res = await sql<{ deletes_at: Date }>`
    SELECT greatest(c.purge_due_at, s.locked_at + make_interval(hours => ${retentionDays * 24}::int)) AS deletes_at
      FROM tenant_subscriptions s
      JOIN tenant_closures c ON c.tenant_id = s.tenant_id AND c.locked_at = s.locked_at
     WHERE s.tenant_id = ${tenantId}::uuid AND s.status = 'locked' AND c.purge_due_at IS NOT NULL`.execute(db);
  return res.rows[0]?.deletes_at ?? null;
}

/**
 * ADR-053 K8.2 / S3 — who a locked customer contacts to pay and unlock. Server
 * config, not code (changing it needs no release); never an IBAN. `null` when
 * neither variable is set → the web banner hides the contact line.
 */
export interface SupportContact {
  phone: string | null;
  email: string | null;
}

export function readSupportContact(env: NodeJS.ProcessEnv): SupportContact | null {
  const phone = env['SUPPORT_PHONE']?.trim() || null;
  const email = env['SUPPORT_EMAIL']?.trim() || null;
  return phone === null && email === null ? null : { phone, email };
}

/**
 * ADR-053 K8.1 — `GET /subscription` (admin only): the caller's own tenant's
 * subscription for the web banner (PR-5). Read straight from the table, not
 * from the gate cache: the DB row is the truth (an unlock shows here at once,
 * the gate follows within 30 s). `tenant_subscriptions` has no RLS and
 * `app_tenant` may SELECT it; the WHERE pins the row to the JWT's tenant.
 *
 * Body: `{ data: { subscription: SubscriptionSummary | null, support } }` —
 * `subscription` is `null` when the tenant has no row (K3.5: such a tenant is
 * allowed, so no banner); `support` is the K8.2 contact line or `null`.
 */
export function subscriptionRouter(deps: SubscriptionRouterDeps): ExpressRouter {
  const router = Router();
  const support = deps.support !== undefined ? deps.support : readSupportContact(process.env);

  router.get(
    '/',
    authenticate(deps.accessSecret),
    authorize(['admin']),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const tenantId = req.user!.tenantId;
        const row = await deps.db
          .selectFrom('tenant_subscriptions')
          .select(['status', 'trial_ends_at', 'paid_until'])
          .where('tenant_id', '=', tenantId)
          .executeTakeFirst();
        const parsed = row === undefined ? null : SubscriptionStatusSchema.safeParse(row.status);
        if (row === undefined || parsed === null || !parsed.success) {
          res.status(200).json({ data: { subscription: null, support } });
          return;
        }
        const state: SubscriptionStateInput = {
          status: parsed.data,
          trialEndsAt: row.trial_ends_at,
          paidUntil: row.paid_until,
        };
        const now = new Date();
        const timeZone = await resolveTenantTimezone(deps.db, tenantId);
        const deletesAt =
          state.status === 'locked' ? await readDeletionDate(deps.db, tenantId, deps.retentionDays) : null;
        const subscription: SubscriptionSummary = {
          status: state.status,
          trialEndsAt: state.trialEndsAt?.toISOString() ?? null,
          paidUntil: state.paidUntil?.toISOString() ?? null,
          lockPending: isLockPending(state, now),
          daysLeft: subscriptionDaysLeft(state, now, timeZone),
          dataDeletesOn: deletesAt === null ? null : localDate(deletesAt, timeZone),
        };
        res.status(200).json({ data: { subscription, support } });
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
