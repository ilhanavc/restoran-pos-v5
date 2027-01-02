import type { Request, Response, NextFunction, RequestHandler } from 'express';
import type { Kysely } from 'kysely';
import {
  createCallerBridgeKeysRepository,
  withTenant,
  type DB,
} from '@restoran-pos/db';
import { hashCallerBridgeKey } from '../caller-bridge/keys.js';
import { logger } from '../logger.js';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      tenantId?: string;
    }
  }
}

/**
 * ADR-052 K1 — tenant-bound bridge key: `cb1_<32 lowercase hex tenant uuid>_<43 base64url>`.
 * The prefix only SELECTS the tenant to look in; authority comes solely from
 * the SHA-256 of the full presented string matching a live row (ADR-042 K5).
 */
const CALLER_BRIDGE_KEY_RE = /^cb1_([0-9a-f]{32})_[A-Za-z0-9_-]{43}$/;

/** K2 — `last_used_at` is written at most once per this window. */
const LAST_USED_TOUCH_INTERVAL_MS = 5 * 60 * 1000;

function hexToUuid(hex: string): string {
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
}

function rejectBridgeKey(res: Response): void {
  // K4.1: fixed text only — no tenant, no token (both attacker-chosen).
  logger.warn('caller_id.bridge.key_rejected');
  res.status(401).json({ error: { code: 'BRIDGE_TOKEN_INVALID' } });
}

/**
 * ADR-052 K1 — verifies a `cb1_` bridge key. Sets `req.tenantId` to the tenant
 * resolved FROM THE KEY (never from `X-Tenant-Id`, K1.6 i). Every failure is
 * the same 401 BRIDGE_TOKEN_INVALID (K1.4). It is the only way in: the shared
 * `BRIDGE_TOKEN` of before is gone (K5.3).
 *
 * Order (K1.2): strict parse → pre-context `tenants` read (RLS-free table, no
 * BYPASSRLS pool — same path as print-agent `pk2_` and refresh `rt1_`) →
 * hash lookup inside `withTenant(<resolved tenant>)`. The hash query runs even
 * when the tenant does not exist (K1.5 — no extra signal from timing).
 */
export function requireCallerBridgeKey(db: Kysely<DB>): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const provided = req.get('X-Bridge-Token') ?? '';
      const match = CALLER_BRIDGE_KEY_RE.exec(provided);
      if (match === null) {
        rejectBridgeKey(res);
        return;
      }
      const tenantId = hexToUuid(match[1]!);

      // K1.3 + K1.6 v: optional header; if sent it must equal the key's tenant.
      // Both sides normalized to lowercase (the prefix regex already is).
      const headerTenant = req.get('X-Tenant-Id');
      if (headerTenant !== undefined && headerTenant.toLowerCase() !== tenantId) {
        rejectBridgeKey(res);
        return;
      }

      const tenantRow = await db
        .selectFrom('tenants')
        .select(['id'])
        .where('id', '=', tenantId)
        .where('deleted_at', 'is', null)
        .executeTakeFirst();

      // K1.6 iv: validity filter lives inside the repository query.
      const keyHash = hashCallerBridgeKey(provided);
      const keyRow = await withTenant(db, tenantId, async (trx) => {
        const repo = createCallerBridgeKeysRepository(trx);
        const row = await repo.findActiveByHash(tenantId, keyHash);
        if (row === null || tenantRow === undefined) return null;
        const lastUsed = row.last_used_at?.getTime() ?? null;
        if (lastUsed === null || Date.now() - lastUsed >= LAST_USED_TOUCH_INTERVAL_MS) {
          // Throttle is enforced again in SQL; this check only skips the
          // no-op UPDATE on the hot path.
          await repo.touchLastUsed(tenantId, row.id);
        }
        return row;
      });

      if (keyRow === null || tenantRow === undefined) {
        rejectBridgeKey(res);
        return;
      }
      req.tenantId = tenantId;
    } catch (err) {
      next(err);
      return;
    }
    // Outside the try: a synchronous throw downstream must not trigger a
    // second next(err) from the catch above.
    next();
  };
}
