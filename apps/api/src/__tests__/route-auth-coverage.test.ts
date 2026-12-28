import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';

/**
 * Route yetkilendirme KAPSAM guard'ı (DD GUV-1 — "yeni-route sahiplik unutma
 * riski → merkezileştir+test").
 *
 * `rbac-parity.test.ts` (ADR-034 B2) authorize() rol DİZİLERİNİ matrisle
 * kilitler; bu test tamamlayıcı **presence** katmanıdır: her route kaydının
 * (`router.<method>(...)`) middleware zincirinde bir kimlik-doğrulama
 * (`authenticate` veya agent-JWT `requireAgentJwt`) VE (mutating + kullanıcı-
 * authenticated ise) `authorize` BULUNDUĞUNU doğrular. Yeni bir route bu
 * kapıları unutursa — veya bilinçli istisnaysa allowlist'e yazılmazsa — KIRAR.
 *
 * Amaç: RBAC merkezi (`middleware/authorize.ts`) ama uygulaması per-route;
 * kapı eklemeyi unutmak sessiz bir yetki açığıdır. Bu guard onu CI'da yakalar.
 *
 * Kapsam-dışı (bilinçli): resource-ownership ABAC inline-conditional katmanı
 * (waiter-own-order, self-password) — bu test yalnız middleware VARLIĞINI görür,
 * handler-içi attribute-scoping'i değil (ABAC katmanı merkezileştirme = v5.1).
 */

const ROUTES_DIR = fileURLToPath(new URL('../routes', import.meta.url));
const MUTATING = new Set(['post', 'patch', 'put', 'delete']);

function listRouteFiles(): string[] {
  return readdirSync(ROUTES_DIR, { recursive: true })
    .map((p) => String(p).replace(/\\/g, '/'))
    .filter((p) => p.endsWith('.ts') && !p.endsWith('.test.ts'));
}

interface RouteReg {
  file: string;
  method: string;
  path: string;
  /** `router.<method>( ... )` çağrısının TAMAMI (path + middleware + handler). */
  call: string;
}

/** `open` bir `(` konumu; eşleşen `)` konumunu döndürür (paren-derinlik sayımı). */
function matchParen(src: string, open: number): number {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (c === '(') depth++;
    else if (c === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return src.length;
}

/**
 * Bir route dosyasındaki her `router.<method>('path', ...)` kaydını, çağrının
 * eşleşen kapanış parantezine kadar (named-handler dahil) ayrıştırır. Middleware
 * varlığını çağrı metninde arar; düzgün korunan route her zaman token'ı içerir
 * (yanlış-POZİTİF yok — properly-guarded route asla flag'lenmez).
 */
function parseRoutes(rel: string): RouteReg[] {
  const abs = fileURLToPath(new URL(`../routes/${rel}`, import.meta.url));
  const src = readFileSync(abs, 'utf8');
  const re = /router\.(get|post|patch|put|delete)\(/g;
  const out: RouteReg[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    const method = m[1] ?? '';
    const open = re.lastIndex - 1; // matched '(' konumu
    const close = matchParen(src, open);
    const call = src.slice(open, close + 1);
    const pathMatch = /^\(\s*(['"`])([^'"`]*)\1/.exec(call);
    const path = pathMatch?.[2] ?? '?';
    out.push({ file: rel, method, path, call });
    re.lastIndex = close + 1;
  }
  return out;
}

function hasAuthenticate(r: RouteReg): boolean {
  return /\bauthenticate\s*\(/.test(r.call) || /\brequireAgentJwt\s*\(/.test(r.call);
}
function isAgentAuthed(r: RouteReg): boolean {
  return /\brequireAgentJwt\s*\(/.test(r.call);
}
/** ADR-065 K2 — session of the platform admin screen; a class of its own, no restaurant role. */
function isPlatformAuthed(r: RouteReg): boolean {
  return /\brequirePlatformSession\s*\(/.test(r.call);
}
/** Routes of the platform screen live in `platform*.ts` and nowhere else. */
function isPlatformFile(r: RouteReg): boolean {
  return /^platform[^/]*\.ts$/.test(r.file);
}
function hasAuthorize(r: RouteReg): boolean {
  return /\bauthorize\s*\(/.test(r.call);
}

/** Kimlik-doğrulaması OLMAYAN (public) route'lar — (file, METHOD, path). */
const PUBLIC_ALLOWLIST = new Set<string>([
  // auth.ts — kimlik uçları public (henüz oturum yok)
  'auth.ts POST /login',
  'auth.ts POST /refresh',
  'auth.ts POST /logout',
  // signup.ts — ADR-055 K1 self-servis kayıt: henüz kullanıcı yok, bu yüzden public.
  // Koruma: bayrak kapısı (404), K5.1 limiter'ları, yalnız EXECUTE taşıyan app_signup havuzu.
  'signup.ts POST /',
  'signup.ts POST /verify',
  // account-links.ts — ADR-061: the user has no session (forgotten password / emailed link).
  // Guard: per-IP + per-account limiters, one identical 202, single-use 256-bit tokens.
  'account-links.ts POST /password-reset/request',
  'account-links.ts POST /password-reset/confirm',
  'account-links.ts POST /email-change/confirm',
  // two-step.ts — ADR-062: second step of a sign-in, still no session. Guard: a 256-bit
  // challenge from a right password, 5 tries per code (DB), per-IP limiter.
  'two-step.ts POST /login/code',
  'two-step.ts POST /login/code/resend',
  // platform.ts — ADR-065 K1: no session yet. Guard: 256-bit single-use set-up token /
  // password + code; exact Host, Origin and Sec-Fetch-Site; per-IP limiters; flag (404).
  'platform.ts POST /setup/start',
  'platform.ts POST /setup/complete',
  'platform.ts POST /sign-in',
  // caller-id — Caller Bridge webhook (X-Bridge-Token + X-Tenant-Id middleware)
  'caller-id/index.ts POST /incoming',
  // webhooks.ts — ADR-067 K6: servers of the delivery platforms, no user. Guard: flag (404),
  // per-IP limiter, HS512 token / secret header before the body, two-id lookup, and an order
  // that waits for a person; Trendyol Go orders are read back with the restaurant's own key.
  'webhooks.ts POST /order/:remoteId',
  'webhooks.ts PUT /remoteId/:remoteId/remoteOrder/:remoteOrderId/posOrderStatus',
  'webhooks.ts POST /:event',
  // print-jobs — agent bootstrap: apiKey'in KENDİSİ kimlik kanıtı (register
  // bcrypt.compare, refresh JWT-rotate); prior token yok → login gibi public
  // (handler-içi doğrulama + agentAuthLimiter). print-jobs.ts:544.
  'print-jobs.ts POST /agent/register',
  'print-jobs.ts POST /agent/refresh',
]);

/** authenticate VAR ama `authorize` YOK — bilinçli inline-ABAC (self/admin). */
const NO_AUTHORIZE = new Set<string>([
  // users.ts — self/admin parola sıfırlama inline ABAC guard'ı (rbac-parity B2 not)
  'users.ts PATCH /:id/password',
]);

/**
 * ADR-053 K3.3 — the CLOSED list of writes that stay open while the tenant's
 * subscription is `locked` (`authenticate(secret, { allowWhenLocked: true })`).
 * The set of routes carrying the marker must EQUAL this list: an extra marker
 * (silently widening the lock) and a missing one (bill can't be closed) are
 * both red. Changing it needs an ADR-053 amendment.
 */
const LOCKED_WRITE_ALLOWLIST = new Set<string>([
  // close an existing bill (K3.3; `delivered` stage writes the payment)
  'payments.ts POST /',
  'payments.ts POST /:paymentId/void',
  'orders.ts POST /:id/cancel',
  'orders.ts POST /:id/print-bill',
  'orders.ts PATCH /:id/takeaway-stage',
  // only the exact body { status: 'paid' } passes (`closesPaidBill`, audit N-77)
  'orders.ts PATCH /:id',
  // the same for the package of a delivery platform, which the lines above refuse (ADR-053 Amd 2026-12-28)
  'delivery-orders.ts POST /:id/cancel',
  'delivery-orders.ts POST /:id/close-on-road',
  'delivery-orders.ts POST /:id/erase-contact',
  // account security
  'users.ts PATCH /:id/password',
  'users.ts DELETE /:id',
  // the other admin's way out for somebody who lost the mailbox (ADR-062 K3, ADR-053 Amd 2026-12-24)
  'users.ts POST /:id/two-step/disable',
  // a leaked print-agent key must stay revocable (ADR-053 K3.3 Amd, security review 2026-11-30)
  'printers.ts POST /:id/revoke',
  // KVKK — the restaurant's erasure / rectification duties (security SF3)
  'customers/index.ts DELETE /bulk',
  'customers/index.ts PATCH /:id',
  'customers/index.ts DELETE /:id/phones/:phoneId',
  'customers/index.ts DELETE /:id/addresses/:addressId',
  // correcting a phone = add the right one, delete the wrong one (audit N-77)
  'customers/index.ts POST /:id/phones',
  'customers/index.ts POST /:id/addresses',
  'customers/index.ts PATCH /:id/addresses/:addressId',
  // a locked customer still takes their own data (ADR-066 K3.6, Amendment 2)
  'account.ts POST /exports',
  'account.ts POST /exports/:id/file',
]);

/**
 * ADR-055 K7 — the CLOSED list of routes that insert customers / products /
 * users / tables and therefore call `assertTrialQuota(`. A new insert path
 * that forgets the quota, or a stray call, turns the equality below red.
 */
const TRIAL_QUOTA_ROUTES = new Set<string>([
  'customers/index.ts POST /',
  'customers/index.ts POST /import/commit',
  'products.ts POST /',
  'users.ts POST /',
  'tables.ts POST /',
  'areas.ts POST /:id/sync-tables',
]);

function hasTrialQuota(r: RouteReg): boolean {
  return /\bassertTrialQuota\s*\(/.test(r.call);
}

function hasAllowWhenLocked(r: RouteReg): boolean {
  return /\bauthenticate\s*\([^)]*\ballowWhenLocked\s*:\s*(?:true|closesPaidBill)\b/.test(r.call);
}

function id(r: RouteReg): string {
  return `${r.file} ${r.method.toUpperCase()} ${r.path}`;
}

describe('route yetkilendirme kapsamı (DD GUV-1)', () => {
  const routes = listRouteFiles().flatMap(parseRoutes);

  it('yeterli route ayrıştırıldı (parser sağlığı)', () => {
    expect(routes.length).toBeGreaterThan(30);
    // path='?' = paren/parse başarısızlığı — olmamalı
    expect(routes.filter((r) => r.path === '?').map(id)).toEqual([]);
  });

  it('her route kimlik-doğrulaması içerir: authenticate | requireAgentJwt (public istisnalar hariç)', () => {
    const offenders = routes
      .filter((r) => !isPlatformFile(r)) // own class, below
      .filter((r) => !PUBLIC_ALLOWLIST.has(id(r)))
      .filter((r) => !hasAuthenticate(r))
      .map(id);
    expect(offenders).toEqual([]);
  });

  it('her MUTATING kullanıcı-route authorize içerir (agent-JWT / inline-ABAC / public hariç)', () => {
    const offenders = routes
      .filter((r) => MUTATING.has(r.method))
      .filter((r) => !PUBLIC_ALLOWLIST.has(id(r)))
      .filter((r) => !NO_AUTHORIZE.has(id(r)))
      .filter((r) => !isAgentAuthed(r)) // agent uçları rol-authorize kullanmaz
      .filter((r) => !isPlatformFile(r)) // ADR-065: no restaurant role, own class below
      .filter((r) => !hasAuthorize(r))
      .map(id);
    expect(offenders).toEqual([]);
  });

  it('ADR-065: every platform route carries requirePlatformSession, and no other route does', () => {
    const platform = routes.filter(isPlatformFile);
    expect(platform.length).toBeGreaterThan(0);
    const open = platform.filter((r) => !isPlatformAuthed(r)).map(id);
    expect(open.sort()).toEqual([...PUBLIC_ALLOWLIST].filter((e) => e.startsWith('platform')).sort());
    // The two kinds of session never meet in one route.
    expect(platform.filter((r) => hasAuthenticate(r) || hasAuthorize(r)).map(id)).toEqual([]);
    expect(routes.filter((r) => !isPlatformFile(r)).filter(isPlatformAuthed).map(id)).toEqual([]);
  });

  it('allowlist girdileri gerçek route kayıtlarına işaret eder (bayat-istisna guard)', () => {
    const real = new Set(routes.map(id));
    const stale = [
      ...PUBLIC_ALLOWLIST,
      ...NO_AUTHORIZE,
      ...LOCKED_WRITE_ALLOWLIST,
      ...TRIAL_QUOTA_ROUTES,
    ].filter(
      (e) => !real.has(e),
    );
    expect(stale).toEqual([]);
  });

  it('ADR-053 K3.3: routes marked allowWhenLocked == LOCKED_WRITE_ALLOWLIST (no extra, none missing)', () => {
    const marked = routes.filter(hasAllowWhenLocked).map(id).sort();
    expect(marked).toEqual([...LOCKED_WRITE_ALLOWLIST].sort());
  });

  it('ADR-053 K3.3: allowWhenLocked appears only inside those route registrations (no indirection)', () => {
    // A marker hidden in a shared variable (`const open = authenticate(s, {
    // allowWhenLocked: true })`) would escape the per-route equality above.
    const totalMarkers = listRouteFiles()
      .map((rel) => readFileSync(fileURLToPath(new URL(`../routes/${rel}`, import.meta.url)), 'utf8'))
      .reduce((n, src) => n + (src.match(/\ballowWhenLocked\b/g)?.length ?? 0), 0);
    expect(totalMarkers).toBe(LOCKED_WRITE_ALLOWLIST.size);
  });

  it('ADR-055 K7: routes calling assertTrialQuota( == TRIAL_QUOTA_ROUTES (no extra, none missing)', () => {
    const marked = routes.filter(hasTrialQuota).map(id).sort();
    expect(marked).toEqual([...TRIAL_QUOTA_ROUTES].sort());
  });

  it('ADR-055 K7: assertTrialQuota( appears only inside those route registrations (one call each)', () => {
    const totalCalls = listRouteFiles()
      .map((rel) => readFileSync(fileURLToPath(new URL(`../routes/${rel}`, import.meta.url)), 'utf8'))
      .reduce((n, src) => n + (src.match(/\bassertTrialQuota\s*\(/g)?.length ?? 0), 0);
    expect(totalCalls).toBe(TRIAL_QUOTA_ROUTES.size);
  });
});
