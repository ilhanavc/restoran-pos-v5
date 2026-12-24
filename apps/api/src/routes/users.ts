import { randomUUID } from 'node:crypto';
import {
  Router,
  type NextFunction,
  type Request,
  type Response,
  type Router as ExpressRouter,
} from 'express';
import rateLimit from 'express-rate-limit';
import type { Server as IoServer } from 'socket.io';
import type { Kysely } from 'kysely';
import {
  createAccountLinkTokensRepository,
  createRefreshTokensRepository,
  createUsersRepository,
  RepositoryError,
  withTenant,
  createTwoStepRepository,
  type DB,
} from '@restoran-pos/db';
import {
  EmailChangeRequestSchema,
  UserCreateApiRequestSchema,
  UserUpdateSchema,
  UserPasswordChangeSchema,
  UserDeleteRequestSchema,
  TwoStepDisableRequestSchema,
  TwoStepEnableRequestSchema,
  type AccountLinkAcceptedResponse,
  type LoginChallenge,
  type TwoStepEnableRequest,
  type UserRole,
} from '@restoran-pos/shared-types';
import { authenticate } from '../middleware/authenticate';
import { authorize } from '../middleware/authorize';
import {
  validateBody,
  validateParams,
  idParamSchema,
} from '../middleware/validate.js';
import { sendEmailChangeLink } from '../auth/account-links.js';
import { hashPassword, verifyPassword } from '../auth/password';
import { toUserPublic } from '../auth/session.js';
import { findActiveTenant } from '../auth/tenant-token.js';
import { acceptCode, startChallenge, switchTwoStepOff, voidSignInProofs } from '../auth/two-step.js';
import { isEmailSendingAvailable } from '../email/build-email-sender.js';
import type { EmailSender } from '../email/email-sender.js';
import { cutUserSessions } from '../realtime/session-cutoff.js';
import { writeAudit } from '../audit/writeAudit.js';
import { AuthError, AUTH_MESSAGE_KEYS, domainError } from '../errors.js';
import { assertTrialQuota } from '../subscriptions/trial-quota.js';
import { afterResponse } from '../utils/after-response.js';

export interface UsersRouterDeps {
  /** Denetim N-20 — yetkisi değişen kullanıcının canlı bağlantısını kesmek için. */
  io?: IoServer;
  db: Kysely<DB>;
  accessSecret: string;
  /** ADR-061 K3 / ADR-062 — mails links and codes; absent → 503 `EMAIL_UNAVAILABLE`. */
  emailSender?: Pick<EmailSender, 'isEnabled' | 'send'>;
}

/**
 * Users CRUD — admin-only (password değişimi hariç).
 *
 * ADR-002 §6 RBAC: bütün rotalar `authorize(['admin'])`.
 * ADR-002 §10 Lifecycle: soft delete + son admin guard + self-delete guard +
 * refresh token revoke + audit (her CRUD).
 * ADR-006 §5.2 error registry: USER_NOT_FOUND (404), USER_LAST_ADMIN_PROTECTED
 * (409), USER_CANNOT_DELETE_SELF (403), VALIDATION_ERROR (400).
 *
 * `permissions.ts` merkezi mekanizma Sprint 3b kapsamı dışı (PR #31 plan
 * revizyonu): mevcut authorize() middleware + inline conditional pattern
 * kullanılır. Refactor 3+ ABAC kural noktası birikince yapılacak.
 */
export function usersRouter(deps: UsersRouterDeps): ExpressRouter {
  const router = Router();

  /**
   * Denetim N-20 — canlı bağlantının odaları yalnız bağlanırken role göre
   * atanır. Rol değişince, şifre sıfırlanınca ya da kullanıcı silinince açık
   * bağlantılar kesilir; istemci belirtecini yenileyip GÜNCEL rolle bağlanır.
   */
  const dropRealtimeSessions = (userId: string): void => {
    cutUserSessions(deps.io, userId);
  };

  /**
   * ADR-062 K5 — whatever gives lasting power over the business (a new admin, or
   * touching another admin) needs the CALLER's own password: a screen left open at
   * the till must not become somebody's own admin account. Independent of the
   * two-step setting.
   *
   * `confirmOwnPassword` runs bcrypt and therefore stays OUTSIDE the transaction;
   * `requireOwnPassword` is called inside it, on the role read there.
   */
  const confirmOwnPassword = async (req: Request, res: Response): Promise<boolean> => {
    const given = (req.body as { currentPassword?: string } | undefined)?.currentPassword;
    if (given === undefined) return false;
    const { tenantId, userId } = req.user!;
    const actor = await withTenant(deps.db, tenantId, (trx) =>
      createUsersRepository(trx).findById(tenantId, userId),
    );
    // The role in the token may be 30 minutes old: a demoted admin must not use that
    // window to make himself (or anybody) an admin again.
    if (actor?.role !== 'admin') throw domainError('AUTH_FORBIDDEN', 403);
    if (!(await verifyPassword(given, actor.password_hash))) {
      res.locals['wrongOwnPassword'] = true;
      // 403, not 401: the session is fine, clients answer a 401 by logging out.
      throw domainError('USER_CURRENT_PASSWORD_INVALID', 403);
    }
    return true;
  };
  const requireOwnPassword = (confirmed: boolean): void => {
    if (!confirmed) throw domainError('USER_CURRENT_PASSWORD_REQUIRED', 403);
  };

  /** Five wrong own passwords per user in 15 minutes, shared by every K5 route. */
  const ownPasswordLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 5,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    skipSuccessfulRequests: true,
    requestWasSuccessful: (_req, res) => res.locals['wrongOwnPassword'] !== true,
    // A request without a password cannot be a guess and must not be blocked by one.
    skip: (req) => (req.body as { currentPassword?: unknown } | undefined)?.currentPassword === undefined,
    keyGenerator: (req) => req.user?.userId ?? '<no-user>',
    handler: (_req, _res, next) => next(domainError('AUTH_RATE_LIMITED', 429)),
  });

  /**
   * Password change brute-force defense (`PATCH /users/:id/password`).
   * 5 deneme / 15dk / IP. Auth login ile aynı policy: `currentPassword`
   * tahmin saldırısını rate-limit ile keser. IP başına bucket; production'da
   * trust proxy aktif (`req.ip` X-Forwarded-For'tan gelir).
   */
  const passwordChangeLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 5,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    handler: (_req, res) => {
      res.status(429).json({
        error: {
          code: 'AUTH_RATE_LIMITED',
          message_key: AUTH_MESSAGE_KEYS.AUTH_RATE_LIMITED,
        },
      });
    },
  });

  /**
   * Mass-delete defense — admin compromise senaryosunda ardışık DELETE
   * çağrıları rate-limit'lenir. 10 istek / dakika / IP. Normal admin akışı
   * etkilenmez (tek seferde 10'dan fazla user silmek olağan değil).
   *
   * ⚠️ Penceresi 60 SANİYE olduğu için `AUTH_RATE_LIMITED` paylaşılan kodunu
   * KULLANMAZ: o kodun metni "15 dakika sonra deneyin" der ve burada yanıltıcı
   * olurdu (ADR-002 Amd8 madde 131, S141'de kapandı). Yukarıdaki
   * `passwordChangeLimiter` 15 dk olduğu için paylaşılan kodda KALDI.
   */
  const userDeleteLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 10,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    handler: (_req, res) => {
      res.status(429).json({
        error: {
          code: 'USER_DELETE_RATE_LIMITED',
          message_key: AUTH_MESSAGE_KEYS.USER_DELETE_RATE_LIMITED,
        },
      });
    },
  });

  /**
   * POST /users — admin-only. 201 + UserPublic.
   * `username` (DB legacy kolon, v5'te display "name") = req.body.name doğrudan
   * yazılır; PATCH ile tutarlı. UNIQUE(username) constraint'i yok (ADR-002 §10.1
   * borç notu, v5.1'de dedicated alan + UNIQUE kararı).
   */
  router.post(
    '/',
    authenticate(deps.accessSecret),
    authorize(['admin']),
    ownPasswordLimiter,
    validateBody(UserCreateApiRequestSchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const userId = randomUUID();
        const passwordHash = await hashPassword(req.body.password);
        const username = req.body.name;

        // ADR-002 §10.4: domain mutation + audit INSERT tek transaction.
        // INSERT users patlarsa audit yazılmaz; INSERT users başarılı + audit
        // patlarsa BEGIN/COMMIT roll back → user yaratılmamış sayılır.
        // ADR-041 Amd5 — audit_logs RLS: bu bloklar düz `.transaction()`
        // açıyordu, yani `trx` GUC context'i TAŞIMIYORDU (yüzeysel taramada
        // "sarılı" görünen sinsi sınıf). Aynı tx'teki audit INSERT'i context
        // olmadan WITH CHECK ihlali → 500. Amd5 yazıldığında `users` ve
        // `refresh_tokens` henüz RLS'siz olduğu için bu dönüşüm "yalnız audit'e
        // context verir" diye not düşülmüştü (Amd5 K4).
        //
        // 🔄 GÜNCEL (ADR-041 Amd7 F4e-2, mig 065): o not ARTIK GEÇERSİZ —
        // `users` ve `refresh_tokens` **force-RLS**'li. Bu sarım bugün iki işi
        // birden yapıyor: audit INSERT'ine context verir **ve** `users`
        // yazımını policy'ye uygun kılar. Sarım sökülürse audit tarafı 500
        // (WITH CHECK), `users` SELECT tarafı ise sessizce 0 satır döner.
        if (req.body.role === 'admin') requireOwnPassword(await confirmOwnPassword(req, res));
        const created = await withTenant(deps.db, req.user!.tenantId, async (trx) => {
          // ADR-055 K7 — trial user quota.
          await assertTrialQuota(trx, req.user!.tenantId, 'users');
          const repo = createUsersRepository(trx);
          const row = await repo.create({
            id: userId,
            tenantId: req.user!.tenantId,
            email: req.body.email,
            username,
            passwordHash,
            role: req.body.role,
          });

          await writeAudit(trx, {
            tenantId: req.user!.tenantId,
            eventType: 'user.created',
            actorUserId: req.user!.userId,
            entityType: 'user',
            entityId: row.id,
            rawPayload: {
              target_user_id: row.id,
              role: row.role,
            },
          });

          return row;
        });

        res.status(201).json({ data: { user: toUserPublic(created) } });
        return;
      } catch (err) {
        // 23505 unique_violation (email çakışması) → RepositoryError 'unique' →
        // errorHandler 409 RESOURCE_CONFLICT yanıtı.
        return next(err);
      }
    },
  );

  /**
   * GET /users — admin-only. Aktif kullanıcılar (deleted_at IS NULL),
   * tenant-scoped, max 500 hard-cap, pagination yok (MVP).
   */
  router.get(
    '/',
    authenticate(deps.accessSecret),
    authorize(['admin']),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        // ADR-041 Amd7 F4e-2 — `users` force-RLS'li (mig 065) → sarılmazsa
        // app_tenant altında 0 satır → kullanıcı listesi HER ZAMAN boş döner
        // (sessiz: 200 + boş dizi, hata yok).
        const listTenantId = req.user!.tenantId;
        const rows = await withTenant(deps.db, listTenantId, (trx) =>
          createUsersRepository(trx).findMany(listTenantId),
        );
        res
          .status(200)
          .json({ data: { users: rows.map(toUserPublic) } });
        return;
      } catch (err) {
        return next(err);
      }
    },
  );

  /**
   * GET /users/:id — admin-only. 404 USER_NOT_FOUND eğer yok veya soft-deleted.
   * Cross-tenant izolasyon: tenant filtresi `findById` içinde; başka tenant'ın
   * kullanıcısı 404 (enumeration sızdırılmaz).
   */
  router.get(
    '/:id',
    authenticate(deps.accessSecret),
    authorize(['admin']),
    validateParams(idParamSchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const targetId = req.params.id as string;
        // ADR-041 Amd7 F4e-2 — a.g.y.; sarılmazsa her GET /users/:id 404.
        const detailTenantId = req.user!.tenantId;
        const row = await withTenant(deps.db, detailTenantId, (trx) =>
          createUsersRepository(trx).findById(detailTenantId, targetId),
        );
        if (row === null) {
          return next(domainError('USER_NOT_FOUND', 404));
        }
        res.status(200).json({ data: { user: toUserPublic(row) } });
        return;
      } catch (err) {
        return next(err);
      }
    },
  );

  /**
   * PATCH /users/:id — admin-only partial update (email/role/name).
   * Password bu rotada YASAK; ayrı endpoint var.
   *
   * ADR-002 §10.3 cross-ref: admin'in role'ünü 'admin' dışına düşürürken
   * (downgrade) son admin guard'ı uygulanır. Aynı transaction içinde
   * `countActiveAdmins(tenant) === 1` ise 409 USER_LAST_ADMIN_PROTECTED.
   */
  router.patch(
    '/:id',
    authenticate(deps.accessSecret),
    authorize(['admin']),
    validateParams(idParamSchema),
    ownPasswordLimiter,
    validateBody(UserUpdateSchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const tenantId = req.user!.tenantId;
        const targetId = req.params.id as string;

        // ADR-041 Amd5 — a.g.y. (audit_logs RLS, düz tx → withTenant).
        let roleChanged = false;
        const passwordConfirmed = await confirmOwnPassword(req, res);
        const updated = await withTenant(deps.db, tenantId, async (trx) => {
          const repo = createUsersRepository(trx);
          const target = await repo.findById(tenantId, targetId);
          if (target === null) {
            throw domainError('USER_NOT_FOUND', 404);
          }
          // Ekran rolü her kayıtta gönderir; yalnız gerçek değişiklik keser.
          roleChanged = req.body.role !== undefined && req.body.role !== target.role;
          // ADR-062 K5 — making an admin, or taking the role away from one.
          if (roleChanged && (req.body.role === 'admin' || target.role === 'admin')) {
            requireOwnPassword(passwordConfirmed);
          }

          // ADR-061 K3.1 — email is an account recovery channel: an admin's
          // address only changes through the link mailed to the new one.
          const emailChanged =
            req.body.email !== undefined &&
            req.body.email.trim().toLowerCase() !== target.email?.trim().toLowerCase();
          if (emailChanged && target.role === 'admin') {
            throw domainError('USER_EMAIL_CHANGE_REQUIRES_CONFIRMATION', 409);
          }

          // Son admin role-downgrade guard (ADR-002 §10.3 cross-ref).
          if (
            target.role === 'admin' &&
            req.body.role !== undefined &&
            req.body.role !== 'admin'
          ) {
            const adminCount = await repo.countActiveAdmins(tenantId);
            if (adminCount === 1) {
              throw domainError('USER_LAST_ADMIN_PROTECTED', 409);
            }
          }

          const patch: { email?: string; role?: UserRole; username?: string } = {};
          if (req.body.email !== undefined) patch.email = req.body.email;
          if (req.body.role !== undefined) patch.role = req.body.role;
          if (req.body.name !== undefined) patch.username = req.body.name;

          const row = await repo.update(tenantId, targetId, patch);
          if (row === null) {
            throw domainError('USER_NOT_FOUND', 404);
          }
          // ADR-061 K3.5 — a link mailed to the previous address must not stay usable.
          if (emailChanged || roleChanged) {
            await createAccountLinkTokensRepository(trx).deleteAllForUser(tenantId, targetId);
          }
          // ADR-062 K1 — two-step sign-in exists for admins only.
          if (roleChanged) await switchTwoStepOff(trx, tenantId, targetId);

          // ADR-002 §10.4: update + audit AYNI transaction.
          // Audit payload — sanitize whitelist 'user.updated': target_user_id,
          // changed_fields, role_before, role_after. Email/name PII (DENY_LIST).
          await writeAudit(trx, {
            tenantId,
            eventType: 'user.updated',
            actorUserId: req.user!.userId,
            entityType: 'user',
            entityId: row.id,
            rawPayload: {
              target_user_id: row.id,
              changed_fields: Object.keys(patch).map((field) => (field === 'username' ? 'name' : field)),
              role_after: row.role,
            },
          });

          return row;
        });

        if (roleChanged) dropRealtimeSessions(targetId);
        res.status(200).json({ data: { user: toUserPublic(updated) } });
        return;
      } catch (err) {
        return next(err);
      }
    },
  );

  /**
   * ADR-061 K5 — 5/hour per user (guessing the own password) and 10/day per
   * business: this mail goes to an address the caller types, and every business
   * shares one daily cap (200, ADR-056 K6.5), so one of them must not use it up.
   */
  const emailChangeLimiters = [
    { windowMs: 60 * 60 * 1000, limit: 5, key: (req: Request) => req.user?.userId },
    { windowMs: 24 * 60 * 60 * 1000, limit: 10, key: (req: Request) => req.user?.tenantId },
  ].map(({ windowMs, limit, key }) =>
    rateLimit({
      windowMs,
      limit,
      standardHeaders: 'draft-7',
      legacyHeaders: false,
      keyGenerator: (req) => key(req) ?? '<no-user>',
      handler: (_req, _res, next) => next(domainError('ACCOUNT_LINK_RATE_LIMITED', 429)),
    }),
  );

  /**
   * POST /users/me/email-change — ADR-061 K3.2. An admin changes their OWN
   * address: own password + the link mailed to the new address (24 h). Until it
   * is used, login and password reset keep working with the old address.
   */
  router.post(
    '/me/email-change',
    authenticate(deps.accessSecret),
    authorize(['admin']),
    ...emailChangeLimiters,
    validateBody(EmailChangeRequestSchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = req.user!;
        const { newEmail, currentPassword } = req.body as { newEmail: string; currentPassword: string };
        const sender = deps.emailSender;
        if (sender === undefined || !isEmailSendingAvailable(sender)) {
          return next(domainError('EMAIL_UNAVAILABLE', 503));
        }
        const { user, taken } = await withTenant(deps.db, tenantId, async (trx) => {
          const repo = createUsersRepository(trx);
          return {
            user: await repo.findById(tenantId, userId),
            taken: (await repo.findByEmail(tenantId, newEmail)) !== null,
          };
        });
        if (user === null) return next(domainError('USER_NOT_FOUND', 404));
        // 403, not 401: the session is fine, clients answer a 401 by logging out.
        if (!(await verifyPassword(currentPassword, user.password_hash))) {
          return next(domainError('USER_CURRENT_PASSWORD_INVALID', 403));
        }
        if (taken) return next(domainError('USER_EMAIL_ALREADY_EXISTS', 409));

        const outcome = await sendEmailChangeLink({ db: deps.db, sender }, user, newEmail);
        if (outcome === 'not_sent') return next(domainError('EMAIL_UNAVAILABLE', 503));
        // The account changed while the password was being checked.
        if (outcome === 'stale') return next(domainError('USER_CURRENT_PASSWORD_INVALID', 403));
        const body: AccountLinkAcceptedResponse = { accepted: true };
        res.status(202).json(body);
        return;
      } catch (err) {
        return next(err);
      }
    },
  );

  /**
   * POST /users/me/two-step/request — ADR-062 K1. Mails a code to the admin's own
   * address; switching on needs that code, which proves the mailbox works.
   */
  router.post(
    '/me/two-step/request',
    authenticate(deps.accessSecret),
    authorize(['admin']),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId } = req.user!;
        const sender = deps.emailSender;
        if (sender === undefined || !isEmailSendingAvailable(sender)) {
          return next(domainError('EMAIL_UNAVAILABLE', 503));
        }
        const user = await withTenant(deps.db, tenantId, (trx) =>
          createUsersRepository(trx).findById(tenantId, userId),
        );
        if (user === null) return next(domainError('USER_NOT_FOUND', 404));
        const started = await startChallenge({ db: deps.db, sender }, user, 'enable');
        if (started === 'limited') return next(domainError('LOGIN_CODE_RATE_LIMITED', 429));
        if (started === 'stale') return next(domainError('LOGIN_CHALLENGE_EXPIRED', 400));
        if (started === 'not_sent') return next(domainError('EMAIL_UNAVAILABLE', 503));
        const body: LoginChallenge = { challenge: started.challenge };
        res.status(202).json(body);
        return;
      } catch (err) {
        return next(err);
      }
    },
  );

  router.post(
    '/me/two-step/enable',
    authenticate(deps.accessSecret),
    authorize(['admin']),
    validateBody(TwoStepEnableRequestSchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const actor = req.user!;
        const result = await acceptCode(
          deps.db,
          'enable',
          req.body as TwoStepEnableRequest,
          async (trx, tenantId, userId) => {
            const user = await createUsersRepository(trx).findById(tenantId, userId);
            // Somebody else's code, or no longer an admin: nothing is switched on.
            if (tenantId !== actor.tenantId || userId !== actor.userId || user?.role !== 'admin') return null;
            await createTwoStepRepository(trx).setEnabled(tenantId, userId, true);
            await writeAudit(trx, {
              tenantId,
              eventType: 'user.two_step_enabled',
              actorUserId: userId,
              entityType: 'user',
              entityId: userId,
              rawPayload: { target_user_id: userId },
            });
            return true;
          },
        );
        if (result === 'wrong') return next(domainError('LOGIN_CODE_INVALID', 400));
        if (result === 'expired') return next(domainError('LOGIN_CHALLENGE_EXPIRED', 400));
        res.status(200).json({ success: true });
        return;
      } catch (err) {
        return next(err);
      }
    },
  );

  /**
   * POST /users/:id/two-step/disable — ADR-062 K1 (own) / K3 (the other admin's way
   * out when a mailbox is lost). Always with the caller's own password; the owner of
   * the account is told when somebody else did it (K6).
   */
  router.post(
    '/:id/two-step/disable',
    authenticate(deps.accessSecret, { allowWhenLocked: true }), // ADR-053 K3.3 account security
    authorize(['admin']),
    validateParams(idParamSchema),
    ownPasswordLimiter,
    validateBody(TwoStepDisableRequestSchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tenantId, userId: actorId } = req.user!;
        const targetId = req.params.id as string;
        requireOwnPassword(await confirmOwnPassword(req, res));
        const target = await withTenant(deps.db, tenantId, async (trx) => {
          const user = await createUsersRepository(trx).findById(tenantId, targetId);
          if (user === null) throw domainError('USER_NOT_FOUND', 404);
          if (user.two_step_enabled_at === null) return null; // already off
          await switchTwoStepOff(trx, tenantId, targetId);
          await writeAudit(trx, {
            tenantId,
            eventType: 'user.two_step_disabled',
            actorUserId: actorId,
            entityType: 'user',
            entityId: targetId,
            rawPayload: { target_user_id: targetId },
          });
          return user;
        });
        const sender = deps.emailSender;
        if (target !== null && target.email !== null && actorId !== targetId && sender !== undefined) {
          const { email } = target;
          afterResponse(res, async () => {
            const tenant = await findActiveTenant(deps.db, tenantId);
            if (tenant === null) return;
            await sender.send({
              template: 'account.twoStepOff',
              to: email,
              vars: { tenantName: tenant.name },
              idempotencyKey: `account.twoStepOff:${targetId}:${Date.now()}`,
              tenantId,
            });
          });
        }
        res.status(200).json({ success: true });
        return;
      } catch (err) {
        return next(err);
      }
    },
  );

  /**
   * DELETE /users/:id — admin-only HARD delete (ADR-002 §10.10 Amendment, 2026-05-01).
   *
   * Atomicity kontratı (TEK transaction):
   *   1. Self-delete guard (handler katmanı, transaction'dan ÖNCE).
   *   2. SELECT target (tenant-scoped).
   *   3. Target admin && countActiveAdmins === 1 → 409 USER_LAST_ADMIN_PROTECTED.
   *   4. DELETE FROM users WHERE id = $1.
   *      - audit_logs.actor_user_id ON DELETE SET NULL (kanıt korunur).
   *      - orders.waiter_user_id    ON DELETE SET NULL (sipariş geçmişi korunur).
   *      - refresh_tokens (user_id, tenant_id) ON DELETE CASCADE (Migration 018).
   *   5. INSERT audit_logs (user.deleted) — AYNI transaction içinde (§10.7).
   *
   * §10.8 access risk window (kabul edilen risk): mevcut access token
   * doğal expire'a kadar (TTL 30dk) kullanılabilir kalır. Domain kararı.
   *
   * Rate-limit: 10 istek / 1dk / IP — admin compromise senaryosunda mass-delete
   * saldırı yüzeyini daraltır.
   */
  router.delete(
    '/:id',
    userDeleteLimiter,
    authenticate(deps.accessSecret, { allowWhenLocked: true }), // ADR-053 K3.3 account security: cut a leaving employee's access
    authorize(['admin']),
    validateParams(idParamSchema),
    ownPasswordLimiter,
    validateBody(UserDeleteRequestSchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const tenantId = req.user!.tenantId;
        const actorId = req.user!.userId;
        const targetId = req.params.id as string;

        // ADR-002 §10.2 self-delete guard — transaction'a girmeden reddet.
        if (actorId === targetId) {
          return next(domainError('USER_CANNOT_DELETE_SELF', 403));
        }
        const passwordConfirmed = await confirmOwnPassword(req, res);

        // ADR-041 Amd5 — a.g.y. (audit_logs RLS, düz tx → withTenant).
        await withTenant(deps.db, tenantId, async (trx) => {
          const repo = createUsersRepository(trx);
          const target = await repo.findById(tenantId, targetId);
          if (target === null) {
            throw domainError('USER_NOT_FOUND', 404);
          }

          // ADR-002 §10.3 + §10.4 — son admin guard. countActiveAdmins
          // FOR UPDATE ile aktif admin satırlarını kilitler; paralel iki
          // farklı admin'e DELETE atılsa bile, ikinci transaction birincisinin
          // COMMIT'ini bekler ve "0 admin kalır" race kapanır.
          if (target.role === 'admin') {
            requireOwnPassword(passwordConfirmed); // ADR-062 K5
            const adminCount = await repo.countActiveAdmins(tenantId);
            if (adminCount === 1) {
              throw domainError('USER_LAST_ADMIN_PROTECTED', 409);
            }
          }

          // Hard delete — refresh_tokens FK ON DELETE CASCADE (Migration 018)
          // ile token satırları otomatik silinir; manuel revoke step kaldırıldı.
          // audit_logs.actor_user_id (target'ın yarattığı audit'ler) ON DELETE
          // SET NULL ile NULL'a düşer — kanıt korunur.
          await repo.hardDelete(tenantId, targetId);

          // ADR-002 §10.7: audit INSERT aynı transaction içinde — COMMIT
          // sonrası audit yazımı patlarsa "kim sildi kanıtı yok" senaryosu
          // engellenir. event_type 'user.deleted' (Amendment 2026-05-01;
          // eski 'user.soft_delete' tarihsel kayıtlarda kalır).
          await writeAudit(trx, {
            tenantId,
            eventType: 'user.deleted',
            actorUserId: actorId,
            entityType: 'user',
            entityId: targetId,
            rawPayload: {
              target_user_id: targetId,
              hard_delete: true,
            },
          });
        });

        dropRealtimeSessions(targetId);
        res.status(204).end();
        return;
      } catch (err) {
        return next(err);
      }
    },
  );

  /**
   * PATCH /users/:id/password — kendi şifresi (any role) veya admin başkasının
   * şifresi.
   *
   * - Kendi şifresi (req.user.userId === :id): `currentPassword` zorunlu;
   *   verifyPassword başarısız → 401 AUTH_INVALID_CREDENTIALS.
   * - Admin başkasının şifresi: personel hedefinde `currentPassword` gerekmez;
   *   hedef başka bir YÖNETİCİYSE işlemi yapanın kendi şifresi zorunlu (ADR-062 K5).
   * - Diğer (non-admin başkasının şifresi) → 403 AUTH_FORBIDDEN.
   *
   * Rate-limit: 5 istek / 15dk / IP (auth login ile aynı policy).
   * `currentPassword` brute-force tahmin saldırısını keser.
   */
  router.patch(
    '/:id/password',
    passwordChangeLimiter,
    authenticate(deps.accessSecret, { allowWhenLocked: true }), // ADR-053 K3.3 account security
    ownPasswordLimiter,
    validateParams(idParamSchema),
    validateBody(UserPasswordChangeSchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const actorId = req.user!.userId;
        const actorRole = req.user!.role as UserRole;
        const targetId = req.params.id as string;
        const tenantId = req.user!.tenantId;

        const isSelf = actorId === targetId;
        const isAdminResettingOther = actorRole === 'admin' && !isSelf;
        if (!isSelf && !isAdminResettingOther) {
          return next(domainError('AUTH_FORBIDDEN', 403));
        }

        // ADR-041 Amd7 F4e-2 — `users` force-RLS'li (mig 065) → sarılmazsa
        // 0 satır → her parola sıfırlama 404.
        // ⚠️ Sarım KISA (Amd7 Düzeltme 2 dersi): aşağıdaki `verifyPassword` ve
        // `hashPassword` bcrypt'tir; açık transaction içinde kalırsa pool
        // client'ı ~250ms×2 tutulur. İkisi de bu transaction'ın DIŞINDA.
        const target = await withTenant(deps.db, tenantId, (trx) =>
          createUsersRepository(trx).findById(tenantId, targetId),
        );
        if (target === null) {
          // Kendi user_id'siyle gelip soft-deleted çıkarsa 401 değil 404
          // (cross-tenant: yine 404 — enumeration sızdırılmaz).
          return next(domainError('USER_NOT_FOUND', 404));
        }

        let passwordConfirmed = false;
        if (isSelf) {
          // currentPassword zorunlu (öz-değişim akışı).
          if (
            req.body.currentPassword === undefined ||
            req.body.currentPassword.length === 0
          ) {
            return next(domainError('AUTH_BAD_REQUEST', 400));
          }
          const ok = await verifyPassword(
            req.body.currentPassword,
            target.password_hash,
          );
          if (!ok) {
            res.locals['wrongOwnPassword'] = true;
            return next(domainError('AUTH_INVALID_CREDENTIALS', 401));
          }
        } else if (target.role === 'admin') {
          passwordConfirmed = await confirmOwnPassword(req, res); // ADR-062 K5
          requireOwnPassword(passwordConfirmed);
        }

        const newHash = await hashPassword(req.body.newPassword);

        // ADR-002 §10.4: updatePassword + audit AYNI transaction içinde.
        // Denetim bulgusu (Blok 6, 2026-07-11): parola değişse de eski
        // refresh token'lar geçerli kalıyordu (sızmış parola + çalınmış
        // token birlikte varsa saldırgan erişime devam ederdi). Artık
        // hedef kullanıcının TÜM oturumları aynı tx'te iptal edilir — hem
        // öz-değişim hem admin-reset aynı davranışı alır (self-service UI
        // henüz yok; tek canlı çağıran admin-reset akışıdır).
        // Kabul edilen dar yarış (security-reviewer, 2026-07-27): refresh.ts
        // token-SELECT'i bu tx'in DIŞINDA ayrı bir tx'te rotasyon yapar; SELECT
        // → bu DELETE commit → rotasyonun INSERT'i sırasıyla dizilirse yeni
        // token parola-değişiminden SONRA doğar. Milisaniye penceresi, tek
        // kullanıcı aynı anda iki cihazdan aktif refresh yapmadıkça
        // tetiklenmez — kapsamlı çözüm (users.password_changed_at + refresh
        // karşılaştırması) ayrı iş.
        // ADR-041 Amd5 — a.g.y. (audit_logs RLS, düz tx → withTenant).
        await withTenant(deps.db, tenantId, async (trx) => {
          const repo = createUsersRepository(trx);
          await repo.updatePassword(tenantId, targetId, newHash);
          // ADR-062 K5 — the role read above is older than bcrypt: somebody made an admin
          // meanwhile is protected too. The update holds the row, so this read is final.
          if (!isSelf && (await repo.findById(tenantId, targetId))?.role === 'admin') {
            requireOwnPassword(passwordConfirmed);
          }

          const refreshTokensRepo = createRefreshTokensRepository(trx);
          await refreshTokensRepo.deleteAllForUser(tenantId, targetId);
          // ADR-061 K3.5 — pending reset / email-change links die with the old password.
          await createAccountLinkTokensRepository(trx).deleteAllForUser(tenantId, targetId);
          await voidSignInProofs(trx, tenantId, targetId); // ADR-062 K2.5

          // Audit — password change ayrı sessiz akış; user.updated payload'ı
          // changed_fields=['password'] ile yazılır (sanitize whitelist üzerinden).
          await writeAudit(trx, {
            tenantId,
            eventType: 'user.updated',
            actorUserId: actorId,
            entityType: 'user',
            entityId: targetId,
            rawPayload: {
              target_user_id: targetId,
              changed_fields: ['password'],
              role_after: target.role,
            },
          });
        });

        dropRealtimeSessions(targetId);
        res.status(200).json({ success: true });
        return;
      } catch (err) {
        return next(err);
      }
    },
  );

  return router;
}

// Tip-safety: dış import ile kullanılmıyor ama RepositoryError'ı route hata
// yolunda erişilir tutmak için reference. Tree-shake'e takılmaz.
export type { RepositoryError };
