import express, { type Express } from 'express';
import helmet from 'helmet';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import type { Kysely } from 'kysely';
import type { Pool } from 'pg';
import type { Server as IoServer } from 'socket.io';
import type { DB } from '@restoran-pos/db';
import {
  accountLinksRouter,
  authRouter,
  tablesRouter,
  menuRouter,
  ordersRouter,
  usersRouter,
  productsRouter,
  areasRouter,
  settingsRouter,
  attributeGroupsRouter,
  categoryAttributesRouter,
  productAttributesRouter,
  paymentsRouter,
  reportsRouter,
  customersRouter,
  callerIdRouter,
  bridgeCallerIdRouter,
  kdsRouter,
  printJobsRouter,
  printersRouter,
  printAlertsRouter,
  auditLogsRouter,
  subscriptionRouter,
  signupRouter,
  twoStepRouter,
  platformRouter,
  webhooksRouter,
  deliveryOrdersRouter,
  deliveryConnectionsRouter,
  type DeliveryConnectionsRouterDeps,
  type WebhooksRouterDeps,
  accountRouter,
  type AccountLinkLimits,
  type PlatformRouterDeps,
  type SignupLimits,
} from './routes';
import { createOwnPasswordGuard } from './auth/own-password.js';
import type { EmailSender } from './email/email-sender.js';
import { createDeliveryDesk } from './delivery/desk.js';
import type { TenantExports } from './tenant-export/tenant-exports.js';
import type { LegalRegisterGate } from './legal/legal-register-check.js';
import { SIGNUP_DISABLED, type SignupConfig } from './signup/config.js';
import { errorHandler } from './middleware/errorHandler.js';
// ADR-006 §2 Amendment (2026-11-05) — her router `mount()` üzerinden eklenir.
// Router'ı doğrudan yol vererek eklemek 5xx log satırını öneksiz bırakır;
// `app-mount-coverage.test.ts` bu durumu kırmızıya çevirir.
import { mount } from './middleware/mount.js';

export interface BuildAppOptions {
  pool: Pool;
  db: Kysely<DB>;
  accessSecret: string;
  /**
   * ADR-004 Amendment 2 — Print Agent JWT secret. User `accessSecret`'ten
   * ayrı (compromise blast radius). HS256, `type: 'agent' | 'agent_refresh'`
   * claim. `requireAgentJwt` middleware bu secret ile verify eder.
   */
  agentSecret: string;
  tenantId: string;
  webOrigin: string;
  /**
   * ADR-016 §11 — Caller bridge shared secret. `undefined` ise bridge
   * endpoint'i fail-closed çalışır (her istek 401). Test'ler stub değer
   * geçer, prod `index.ts` env üzerinden okur.
   */
  bridgeToken?: string;
  /**
   * ADR-010 + ADR-020 K12 — Socket.IO server. `undefined` ise emit no-op
   * (test default). Prod `index.ts` createRealtimeServer().io geçer; tests
   * stub geçerek emit assert edebilir (kitchen.orderSent, orders.created vs.).
   */
  io?: IoServer;
  /**
   * ADR-056 transactional email sender: signup (ADR-055), the account links
   * (ADR-061) and sign-in codes (ADR-062). `undefined` → signup closed (404), the
   * other two answer 503.
   */
  emailSender?: EmailSender;
  /** ADR-061 K5 — test seam. */
  accountLinkLimits?: Partial<AccountLinkLimits>;
  /** ADR-057 K3.5 startup check result; signup answers 404 unless it is current. */
  legalRegister?: Pick<LegalRegisterGate, 'isLegalRegisterCurrent'>;
  /**
   * ADR-055 PR-2 — `db` is the `app_signup` pool (`null` while `SIGNUP_ENABLED`
   * is off: the pool is never opened). It reaches the signup router ONLY.
   * `undefined` → signup closed (404). `limits` is a test seam.
   */
  signup?: {
    db: Kysely<DB> | null;
    config: SignupConfig;
    limits?: Partial<SignupLimits>;
  };
  /**
   * ADR-065 — platform admin screen. Its `app_platform` pool reaches this router ONLY.
   * `undefined` or `runtime: null` → every `/platform` request answers 404.
   */
  platform?: Omit<PlatformRouterDeps, 'emailSender' | 'liveTenantId'>;
  /** ADR-066 K3 — `undefined`/`null` → `/account/exports` answers 404 `EXPORT_NOT_AVAILABLE`. */
  tenantExports?: TenantExports | null;
  /** ADR-066 K1.2 — absent or `null`: no deletion date is ever shown. */
  retentionDays?: number | null;
  /** ADR-067 — absent or `config: null`: `/webhooks` and `/platform-orders` answer the ordinary 404. */
  delivery?: Omit<WebhooksRouterDeps, 'db'> & Pick<DeliveryConnectionsRouterDeps, 'guardShop'>;
}

/**
 * Express app fabrikası — listen()'i çağırmaz, sadece app döner.
 * Test'ler de prod entry de bu fabrikadan geçer.
 */
export function buildApp(opts: BuildAppOptions): Express {
  const app = express();
  app.set('trust proxy', 1);
  app.use(helmet());
  // ADR-065 K4.2 — BEFORE `cors`: that middleware allows the restaurant's origin with
  // credentials, and this router must never answer it. The router ends every request
  // itself and brings its own cookie reader and 8 KB parser.
  mount(
    app,
    '/platform',
    platformRouter({
      runtime: null,
      ...opts.platform,
      emailSender: opts.emailSender ?? null,
      liveTenantId: opts.tenantId,
    }),
  );
  // ADR-067 K6 — delivery platforms, server to server. BEFORE `cors` and the 10 MB parser: no
  // browser calls it, and it reads its own body (256 KB) after the secret has been checked.
  mount(app, '/webhooks', webhooksRouter({ db: opts.db, config: null, ...opts.delivery }));
  app.use(cors({ origin: opts.webOrigin, credentials: true }));
  app.use(cookieParser());
  // ADR-055 PR-2 — self-service signup (`/signup`, `/signup/verify`). Mounted
  // BEFORE the app-wide 10 MB JSON parser: the router reads its own body with an
  // 8 KB limit (K5.1). Always mounted; closed → the request falls through to the
  // ordinary 404 (K9), the router does not even read the body.
  mount(
    app,
    '/signup',
    signupRouter({
      db: opts.signup?.db ?? null,
      config: opts.signup?.config ?? SIGNUP_DISABLED,
      emailSender: opts.emailSender ?? null,
      legalRegister: opts.legalRegister ?? null,
      ...(opts.signup?.limits !== undefined ? { limits: opts.signup.limits } : {}),
    }),
  );
  // Bulk import (Excel müşteri içe aktarma 1000+ satır) için 10mb limit.
  app.use(express.json({ limit: '10mb' }));

  app.get('/health', async (_req, res) => {
    try {
      // Public endpoint: proves DB reachability without disclosing the
      // PostgreSQL/OS version string (API-AZ-12; ADR-047 K9 "no version on /health").
      await opts.pool.query('SELECT 1');
      res.json({
        status: 'ok',
        ts: new Date().toISOString(),
      });
    } catch {
      res.status(503).json({
        status: 'error',
        message: 'database connection failed',
        ts: new Date().toISOString(),
      });
    }
  });

  mount(
    app,
    '/auth',
    authRouter({
      db: opts.db,
      accessSecret: opts.accessSecret,
      tenantId: opts.tenantId,
      ...(opts.emailSender !== undefined ? { emailSender: opts.emailSender } : {}),
    }),
  );
  // ADR-062 — second step of a sign-in (emailed code).
  mount(
    app,
    '/auth',
    twoStepRouter({
      db: opts.db,
      accessSecret: opts.accessSecret,
      emailSender: opts.emailSender ?? null,
    }),
  );
  // ADR-061 — password reset + confirmed email change. After `authRouter`: its
  // baseline limiter runs for every /auth/* path and falls through to here.
  mount(
    app,
    '/auth',
    accountLinksRouter({
      db: opts.db,
      tenantId: opts.tenantId,
      emailSender: opts.emailSender ?? null,
      ...(opts.io !== undefined ? { io: opts.io } : {}),
      ...(opts.accountLinkLimits !== undefined ? { limits: opts.accountLinkLimits } : {}),
    }),
  );

  // ADR-012 attribute-groups routes — daha spesifik path'ler /menu ve
  // /products genel router'larından ÖNCE mount edilir (Express greedy
  // prefix matching). categoryAttributesRouter / productAttributesRouter
  // mergeParams ile parent `:id`'yi inherit eder.
  mount(app, '/attribute-groups', attributeGroupsRouter({ db: opts.db, accessSecret: opts.accessSecret }));
  mount(
    app,
    '/menu/categories/:id/attribute-groups',
    categoryAttributesRouter({ db: opts.db, accessSecret: opts.accessSecret }),
  );
  mount(
    app,
    '/products/:id/attribute-groups',
    productAttributesRouter({ db: opts.db, accessSecret: opts.accessSecret }),
  );

  mount(
    app,
    '/tables',
    tablesRouter({
      db: opts.db,
      accessSecret: opts.accessSecret,
      ...(opts.io !== undefined ? { io: opts.io } : {}),
    }),
  );
  mount(
    app,
    '/menu',
    menuRouter({
      db: opts.db,
      accessSecret: opts.accessSecret,
      ...(opts.io !== undefined ? { io: opts.io } : {}),
    }),
  );
  mount(
    app,
    '/orders',
    ordersRouter({
      db: opts.db,
      accessSecret: opts.accessSecret,
      ...(opts.io !== undefined ? { io: opts.io } : {}),
    }),
  );
  // ADR-067 K5, K8 — the orders of the delivery platforms, and the shops they come from.
  const deliveryConfig = opts.delivery?.config ?? null;
  const deliveryDesk = deliveryConfig === null ? null : (opts.delivery?.desk ?? createDeliveryDesk({ db: opts.db, io: opts.io }));
  const deliveryDeps = {
    db: opts.db, accessSecret: opts.accessSecret, desk: deliveryDesk,
    ...(opts.delivery?.kick !== undefined ? { kick: opts.delivery.kick } : {}),
  };
  mount(app, '/platform-orders', deliveryOrdersRouter(deliveryDeps));
  mount(
    app,
    '/platform-connections',
    deliveryConnectionsRouter({
      ...deliveryDeps, config: deliveryConfig, ...(opts.delivery?.fetch !== undefined ? { fetch: opts.delivery.fetch } : {}),
      ...(opts.delivery?.guardShop !== undefined ? { guardShop: opts.delivery.guardShop } : {}),
    }),
  );
  // ADR-020 — KDS endpoints (Phase 3 Sprint 12 PR-2b).
  mount(app, '/kds', kdsRouter({ db: opts.db, accessSecret: opts.accessSecret }));
  const ownPassword = createOwnPasswordGuard(opts.db);
  mount(
    app,
    '/users',
    usersRouter({
      db: opts.db,
      accessSecret: opts.accessSecret,
      ownPassword,
      ...(opts.emailSender !== undefined ? { emailSender: opts.emailSender } : {}),
      ...(opts.io !== undefined ? { io: opts.io } : {}),
    }),
  );
  mount(
    app,
    '/products',
    productsRouter({
      db: opts.db,
      accessSecret: opts.accessSecret,
      ...(opts.io !== undefined ? { io: opts.io } : {}),
    }),
  );
  mount(
    app,
    '/areas',
    areasRouter({
      db: opts.db,
      accessSecret: opts.accessSecret,
      ...(opts.io !== undefined ? { io: opts.io } : {}),
    }),
  );
  mount(app, '/settings', settingsRouter({ db: opts.db, accessSecret: opts.accessSecret }));
  mount(
    app,
    '/payments',
    paymentsRouter({
      db: opts.db,
      accessSecret: opts.accessSecret,
      ownPassword,
      ...(opts.io !== undefined ? { io: opts.io } : {}),
    }),
  );
  mount(app, '/reports', reportsRouter({ db: opts.db, accessSecret: opts.accessSecret }));

  // ADR-016 §11 — Müşteri rehberi + Caller ID.
  mount(app, '/customers', customersRouter({ db: opts.db, accessSecret: opts.accessSecret }));
  mount(
    app,
    '/caller-id',
    callerIdRouter({
      db: opts.db,
      accessSecret: opts.accessSecret,
      bridgeToken: opts.bridgeToken,
    }),
  );
  // Bridge endpoint X-Bridge-Token + X-Tenant-Id header'ları ile auth olur;
  // JWT akışından ayrı path prefix.
  mount(
    app,
    '/bridge/caller-id',
    bridgeCallerIdRouter({
      db: opts.db,
      accessSecret: opts.accessSecret,
      bridgeToken: opts.bridgeToken,
      // ADR-052 K5.1 — legacy shared token may write only to the live tenant.
      bridgeLegacyTenantId: opts.tenantId,
      // io ŞART — yoksa `deps.io === undefined` → popup emit'i her zaman atlanır
      // (istasyon atanmış olsa bile). S86 canlı Caller ID testinde yakalandı.
      ...(opts.io !== undefined ? { io: opts.io } : {}),
    }),
  );

  // ADR-004 Phase 3 PR-3a — Print Agent endpoints.
  // Auth: `requireAgentJwt` (Bearer JWT, type='agent' claim). Register/refresh
  // public endpoint'ler kendi auth'unu yapar (apiKey bcrypt / refresh JWT).
  mount(
    app,
    '/print/v1',
    // ADR-041 Amd7 K4(2) — `tenantId`: register akışı pre-context olduğu için
    // tenant'ı istemciden değil sunucu sabitinden çözer (login ile aynı kaynak).
    printJobsRouter({
      db: opts.db,
      agentSecret: opts.agentSecret,
      tenantId: opts.tenantId,
      // ADR-004 Amd15 K7 — `print_alerts.changed` when a kitchen job is lost.
      ...(opts.io !== undefined ? { io: opts.io } : {}),
    }),
  );

  // ADR-032 Amendment 2 — Yazıcı yönetim ekranı (admin, kullanıcı-JWT).
  // `/print/v1` (agent-JWT) ailesinin DIŞINA mount edilir; `printer.settings`
  // (yalnız admin). Dilim A (görünürlük) + Dilim B (istasyon atama).
  mount(
    app,
    '/printers',
    printersRouter({ db: opts.db, accessSecret: opts.accessSecret }),
  );

  // ADR-004 Amd15 — lost kitchen ticket alerts (admin + cashier, user JWT).
  mount(
    app,
    '/print-alerts',
    printAlertsRouter({
      db: opts.db,
      accessSecret: opts.accessSecret,
      ...(opts.io !== undefined ? { io: opts.io } : {}),
    }),
  );

  // ADR-037 — denetim günlüğü okuma ekranı (yalnız admin, salt-okuma).
  mount(
    app,
    '/audit-logs',
    auditLogsRouter({ db: opts.db, accessSecret: opts.accessSecret }),
  );

  // ADR-053 K8.1 — own tenant's subscription state (admin; web banner, PR-5).
  mount(app, '/subscription', subscriptionRouter({ db: opts.db, accessSecret: opts.accessSecret, retentionDays: opts.retentionDays ?? null }));

  // ADR-066 K3 — "Verilerimi indir" (admin + own password; open while locked).
  mount(
    app,
    '/account',
    accountRouter({ accessSecret: opts.accessSecret, ownPassword, tenantExports: opts.tenantExports ?? null }),
  );

  // ADR-006 §2 — must be last; tüm route'lardan sonra
  app.use(errorHandler);

  return app;
}
