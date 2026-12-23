import { randomUUID } from 'node:crypto';
import {
  Router,
  type NextFunction,
  type Request,
  type Response,
  type Router as ExpressRouter,
} from 'express';
import { sql, type Kysely } from 'kysely';
import type { Server as IoServer } from 'socket.io';
import {
  createCallLogsRepository,
  createCustomersRepository,
  createTenantSettingsRepository,
  withTenant,
  type CustomerAggregate,
  type DB,
} from '@restoran-pos/db';
import { toIncomingCallCustomer } from '../../realtime/pending-caller-replay.js';
import {
  BridgeIncomingCallSchema,
  CallLogQuerySchema,
  type IncomingCallEvent,
} from '@restoran-pos/shared-types';
import { z } from 'zod';
import rateLimit from 'express-rate-limit';
import { normalizePhoneTr } from '@restoran-pos/shared-domain';
import {
  emitCallStatusChanged,
  emitIncomingCall,
} from '../../realtime/emit.js';
import { authenticate } from '../../middleware/authenticate';
import { authorize } from '../../middleware/authorize';
import { validateBody, validateQuery } from '../../middleware/validate.js';
import { requireBridgeAuth } from '../../middleware/bridge-token.js';
import { isMaskedNumber } from '../../utils/caller-id.js';
import { domainError, AUTH_MESSAGE_KEYS } from '../../errors.js';
import { logger } from '../../logger.js';
import { subscriptionCache } from '../../subscriptions/cache.js';

export interface CallerIdRouterDeps {
  db: Kysely<DB>;
  accessSecret: string;
  bridgeToken: string | undefined;
  /**
   * ADR-052 K5.1 — the only tenant the legacy shared `BRIDGE_TOKEN` may write
   * to (platform `TENANT_ID`). Only the bridge router reads it; undefined →
   * the bridge endpoint rejects everything (fail-closed).
   */
  bridgeLegacyTenantId?: string;
  /**
   * ADR-016 §11 — Socket.IO server. Optional çünkü test'lerde stub geçilebilir;
   * undefined ise emit atlanır (call_log yine yazılır, sadece broadcast olmaz).
   */
  io?: IoServer;
}

const idParamSchema = z.object({ id: z.string().uuid() });

const StatusUpdateSchema = z.object({
  status: z.enum(['ringing', 'dismissed', 'opened_order', 'completed']),
  openedOrderId: z.string().uuid().optional(),
});

interface CallLogDtoRow {
  id: string;
  tenant_id: string;
  raw_phone: string | null;
  normalized_phone: string | null;
  customer_id: string | null;
  status: string;
  opened_order_id: string | null;
  station_user_id: string | null;
  received_at: Date;
  customer_name?: string | null;
  customer_is_blacklisted?: boolean | null;
}

function toCallLogDto(row: CallLogDtoRow): Record<string, unknown> {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    rawPhone: row.raw_phone,
    normalizedPhone: row.normalized_phone,
    customerId: row.customer_id,
    customerName: row.customer_name ?? null,
    isBlacklisted: row.customer_is_blacklisted ?? null,
    status: row.status,
    openedOrderId: row.opened_order_id,
    stationUserId: row.station_user_id,
    receivedAt: row.received_at.toISOString(),
  };
}

/**
 * /caller-id — operatör (admin/cashier) endpoint'leri:
 *   - GET /logs    — recent feed (pollable)
 *   - PATCH /logs/:id/status — popup aksiyonu (dismiss / opened_order)
 *
 * ADR-016 §11. Bridge endpoint ayrı router'da (`bridgeCallerIdRouter`).
 */
export function callerIdRouter(deps: CallerIdRouterDeps): ExpressRouter {
  const router = Router();

  router.get(
    '/logs',
    authenticate(deps.accessSecret),
    authorize(['admin', 'cashier']),
    validateQuery(CallLogQuerySchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const tenantId = req.user!.tenantId;
        const query = req.query as unknown as { limit: number; since?: string };
        const since =
          query.since !== undefined ? new Date(query.since) : undefined;
        // ADR-041 F4a — call_logs RLS: read tenant context altında koşmalı.
        const rows = await withTenant(deps.db, tenantId, (trx) =>
          createCallLogsRepository(trx).listCallLogs(tenantId, query.limit, since),
        );
        res
          .status(200)
          .json({ data: { calls: rows.map((r) => toCallLogDto(r)) } });
        return;
      } catch (err) {
        return next(err);
      }
    },
  );

  router.patch(
    '/logs/:id/status',
    authenticate(deps.accessSecret),
    authorize(['admin', 'cashier']),
    validateBody(StatusUpdateSchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const params = idParamSchema.safeParse(req.params);
        if (!params.success) return next(params.error);

        const tenantId = req.user!.tenantId;
        // ADR-041 F4a — call_logs RLS: update tenant context altında koşmalı.
        const row = await withTenant(deps.db, tenantId, (trx) =>
          createCallLogsRepository(trx).updateCallLogStatus(
            tenantId,
            params.data.id,
            req.body.status,
            req.body.openedOrderId,
          ),
        );
        if (row === null) return next(domainError('CALL_LOG_NOT_FOUND', 404));

        // ADR-016 §11 — atanmış istasyona status_changed broadcast.
        if (deps.io !== undefined && row.station_user_id !== null) {
          try {
            emitCallStatusChanged(
              deps.io,
              row.tenant_id,
              row.station_user_id,
              row.id,
              req.body.status,
            );
          } catch (emitErr) {
            logger.error(
              { err: emitErr, callLogId: row.id },
              'caller_id.status_changed.emit_failed',
            );
          }
        }

        res.status(200).json({ data: { call: toCallLogDto(row) } });
        return;
      } catch (err) {
        return next(err);
      }
    },
  );

  return router;
}

/**
 * /bridge/caller-id — .NET bridge servisinin POST'ladığı endpoint.
 * Auth: `requireBridgeAuth` — tenant-bound `cb1_` key (ADR-052 K1; `X-Tenant-Id`
 * optional, must match) or the legacy shared secret + `X-Tenant-Id` locked to
 * the live tenant (ADR-052 K5.1).
 *
 * Pipeline (ADR-016 §11):
 *   1. normalizePhoneTr → boş ise `accepted=false, reason='invalid'`
 *   2. tenant_settings.caller_id_bypass_patterns lookup
 *   3. isMaskedNumber → `reason='masked_bypass'` (call_log YAZILMAZ)
 *   4. findRecentDuplicate(5s) → `reason='duplicate'` + mevcut callLogId
 *   5. findCustomerByPhone (opsiyonel)
 *   6. createCallLog(status='ringing', stationUserId=settings)
 *   7. Socket.IO emit — atanmış istasyona `caller.incoming` (aşağıda ~satır 309)
 *   8. 200 `accepted=true, callLogId, reason='ok'`
 *
 * Hata fırlatmaz — bridge'i blok etmemek için her durumda 200 döner.
 */
export function bridgeCallerIdRouter(deps: CallerIdRouterDeps): ExpressRouter {
  const router = Router();

  // GUV-3 (DD triyajı A) — bridge /incoming rate-limit (KVKK/DoS). Token yalnız
  // kimlik doğrular; sızarsa sınırsız call_logs PII enjeksiyonu/DoS mümkündü.
  // Tavan 60/dk-IP: tek restoranda meşru arama trafiği çok altında; flood'u
  // keser. Limiter token kontrolünden ÖNCE → tokensız/geçersiz istekler de
  // DB'ye vurmadan sayılır (customerDataLimiter deseni, ADR-038/039).
  // E2E/integration bypass: bridge testleri tek app'e 60+ istek atabilir.
  // ⚠️ audit-logs.ts sertleştirilmiş deseni: `NODE_ENV !== 'production'` guard'ı
  // ŞART — tek env değişkeni prod'da PII/DoS korumasını KAPATAMAZ (security-reviewer
  // GUV-3 HIGH-1; loginLimiter'ın eski zayıf deseni bilerek kullanılmadı).
  const bypassBridgeLimit =
    process.env['NODE_ENV'] !== 'production' &&
    (process.env['E2E_BYPASS_BRIDGE_LIMIT'] === '1' ||
      process.env['E2E_BYPASS_BRIDGE_LIMIT'] === 'true');
  const bridgeIncomingLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 60,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    skip: () => bypassBridgeLimit,
    handler: (_req, res) => {
      res.status(429).json({
        error: {
          code: 'BRIDGE_RATE_LIMITED',
          message_key: AUTH_MESSAGE_KEYS['BRIDGE_RATE_LIMITED'],
        },
      });
    },
  });

  // ADR-052 K6 — second bucket keyed by the AUTHENTICATED tenant (runs after
  // `requireBridgeAuth`, so `req.tenantId` comes from the key / the legacy
  // lock, never from an unverified header). A leaked key used from many IPs
  // still caps fake calls into that restaurant at 60/min, and one tenant's
  // flood never drains another tenant's bucket. Same hardened bypass guard.
  const bridgeTenantLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 60,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    skip: () => bypassBridgeLimit,
    keyGenerator: (req) => `tenant:${req.tenantId ?? ''}`,
    handler: (_req, res) => {
      res.status(429).json({
        error: {
          code: 'BRIDGE_RATE_LIMITED',
          message_key: AUTH_MESSAGE_KEYS['BRIDGE_RATE_LIMITED'],
        },
      });
    },
  });

  router.post(
    '/incoming',
    bridgeIncomingLimiter,
    requireBridgeAuth({
      db: deps.db,
      legacyToken: deps.bridgeToken,
      legacyTenantId: deps.bridgeLegacyTenantId,
    }),
    bridgeTenantLimiter,
    validateBody(BridgeIncomingCallSchema),
    async (req: Request, res: Response, _next: NextFunction) => {
      const tenantId = req.tenantId!;
      // ADR-053 K3.7 (ADR-052 K1.7 hook) — a locked tenant gets no new call
      // log and no popup; 200 so the bridge does not retry (it ignores `reason`).
      if (subscriptionCache.isLocked(tenantId)) {
        res
          .status(200)
          .json({ accepted: false, reason: 'subscription_locked', callLogId: null });
        return;
      }
      try {
        const normalized = normalizePhoneTr(req.body.rawPhone);
        if (normalized === '') {
          res
            .status(200)
            .json({ accepted: false, reason: 'invalid', callLogId: null });
          return;
        }

        // ADR-041 F4a — call_logs RLS: tüm DB işlemleri tenant context altında
        // koşmalı. tenant_settings/customers (F4d/F4c, henüz RLS'siz) da aynı
        // context'e alınır → ileriki fazlara hazır + zararsız. Emit + response
        // tx DIŞINDA (commit sonrası) yapılır. Erken-return'ler discriminated
        // result ile taşınır (res tx içinde gönderilmez → temiz akış).
        type IncomingResult =
          | { kind: 'masked' }
          | { kind: 'duplicate'; callLogId: string }
          | {
              kind: 'created';
              callLog: { id: string };
              customer: CustomerAggregate | null;
              stationUserId: string | null;
            };
        const result: IncomingResult = await withTenant(
          deps.db,
          tenantId,
          async (trx) => {
            // tenant_settings → bypass patterns + station user
            const settings =
              await createTenantSettingsRepository(trx).findByTenantId(tenantId);
            const patterns = settings?.caller_id_bypass_patterns ?? [];
            const stationUserId = settings?.caller_id_station_user_id ?? null;

            if (isMaskedNumber(normalized, patterns).matched) {
              return { kind: 'masked' };
            }

            const callLogsRepo = createCallLogsRepository(trx);
            // Denetim N-226 — aynı çağrının aynı anda gelen iki bildirimi sıraya girer:
            // yoksa ikisi de "tekrar yok" görüp iki satır ve iki popup açardı.
            await sql`select pg_advisory_xact_lock(hashtextextended(${`${tenantId}:${normalized}`}, 0))`.execute(
              trx,
            );
            // Telefon çalarken cihaz aynı çağrıyı birkaç kez bildirir; 5 sn'lik
            // pencere bunları eler (tek çağrı = tek satır = tek popup).
            const duplicate = await callLogsRepo.findRecentDuplicate(
              tenantId,
              normalized,
              5,
            );
            if (duplicate !== null) {
              return { kind: 'duplicate', callLogId: duplicate.id };
            }

            const customer = await createCustomersRepository(
              trx,
            ).findCustomerByPhone(tenantId, normalized);

            /**
             * S105 (ürün sahibi) — iki ayrı kural:
             *   • POPUP: "ne zaman ararsa arasın her seferinde açılsın" → 5 sn'lik
             *     cihaz-tekrarı dışındaki HER çağrı emit edilir.
             *   • LİSTE: "1 dakika içinde en fazla 2 satır" → ısrarla arayan
             *     müşteri çağrı geçmişini doldurmasın.
             * Sınıra ulaşıldığında yeni satır AÇILMAZ ama emit yine yapılır; popup
             * o numaranın son kaydının id'siyle gösterilir (çağrı kaçırılmaz).
             */
            const recentCount = await callLogsRepo.countRecentByPhone(
              tenantId,
              normalized,
              60,
            );
            const rowLimitReached = recentCount >= 2;
            const reused = rowLimitReached
              ? await callLogsRepo.findRecentDuplicate(tenantId, normalized, 60)
              : null;
            // Denetim N-154 — kapatılmış satır yeniden kullanılıyorsa telefon şu
            // an yine çalıyor demektir: `dismissed` kalırsa ekran yenilenince
            // çağrı geri gelmez. `opened_order` geçmişi korunur.
            if (reused?.status === 'dismissed') {
              await callLogsRepo.updateCallLogStatus(tenantId, reused.id, 'ringing');
            }
            const created = rowLimitReached
              ? reused
              : await callLogsRepo.createCallLog(tenantId, {
                  id: randomUUID(),
                  rawPhone: req.body.rawPhone,
                  normalizedPhone: normalized,
                  customerId: customer?.id ?? null,
                  status: 'ringing',
                  stationUserId,
                });
            // Sınır dolu ve (yarış nedeniyle) son satır bulunamadıysa kayıt aç —
            // emit'in id'siz kalmasındansa fazladan bir satır yeğdir.
            const callLog =
              created ??
              (await callLogsRepo.createCallLog(tenantId, {
                id: randomUUID(),
                rawPhone: req.body.rawPhone,
                normalizedPhone: normalized,
                customerId: customer?.id ?? null,
                status: 'ringing',
                stationUserId,
              }));
            return { kind: 'created', callLog, customer, stationUserId };
          },
        );

        if (result.kind === 'masked') {
          res
            .status(200)
            .json({ accepted: false, reason: 'masked_bypass', callLogId: null });
          return;
        }
        if (result.kind === 'duplicate') {
          res.status(200).json({
            accepted: false,
            reason: 'duplicate',
            callLogId: result.callLogId,
          });
          return;
        }

        const { callLog, customer, stationUserId } = result;

        // ADR-016 §11 — atanmış istasyon varsa Socket.IO `caller.incoming`
        // emit. stationUserId null ise emit atlanır (call_log yine yazıldı,
        // geçmiş raporları için).
        if (deps.io !== undefined && stationUserId !== null) {
          const eventPayload: IncomingCallEvent = {
            callLogId: callLog.id,
            rawPhone: req.body.rawPhone,
            normalizedPhone: normalized,
            // S104 — ortak eşleme (telafi yolu ile drift önlenir).
            customer: toIncomingCallCustomer(customer),
            // .NET bridge offset formatını (+00:00) Z'ye normalize et —
            // IncomingCallEventSchema.datetime() offset kabul etmez (emit.ts:82
            // parse → ZodError → emit_failed). S86 canlı test bulgusu.
            receivedAt: new Date(req.body.receivedAt).toISOString(),
          };
          try {
            emitIncomingCall(deps.io, tenantId, stationUserId, eventPayload);
            // Başarı logu ŞART (S86 dersi): yalnız hata loglanınca "sessizlik"
            // emit-başarılı mı hiç-denenmedi mi ayırt edilemiyordu.
            logger.info(
              { tenantId, callLogId: callLog.id, stationUserId },
              'caller_id.incoming.emitted',
            );
          } catch (emitErr) {
            logger.error(
              { err: emitErr, callLogId: callLog.id },
              'caller_id.incoming.emit_failed',
            );
          }
        } else {
          logger.info(
            { tenantId, callLogId: callLog.id, hasStation: stationUserId !== null },
            'caller_id.incoming (no station configured, skipping emit)',
          );
        }

        res
          .status(200)
          .json({ accepted: true, reason: 'ok', callLogId: callLog.id });
        return;
      } catch (err) {
        // Bridge'i blok etmemek için her hata 200 + accepted=false.
        logger.error({ err, tenantId }, 'caller_id.bridge.error');
        res
          .status(200)
          .json({ accepted: false, reason: 'invalid', callLogId: null });
        return;
      }
    },
  );

  return router;
}
