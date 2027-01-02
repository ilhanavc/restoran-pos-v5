import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import {
  hasPermission,
  type Action,
  type UserRole,
} from '@restoran-pos/shared-types';

/**
 * RBAC parite testi (ADR-034 B2 — "hizala + kapsam-sınırlı parite CI testi").
 *
 * KÖK PROBLEM (derin denetim API-AZ-01 / SD-T-B-02 / R7-AZ-01): matris
 * (`packages/shared-types/src/permissions.ts`) apps/api'de HİÇ tüketilmiyor —
 * route'lar rolleri `authorize([...])` ile HARDCODE eder. Matris değişse route
 * davranışı değişmez → "tek-kaynak yanılsaması". Bu test yanılsamayı GERÇEĞE
 * çevirir: matris-kapsamlı her route için gerçek `authorize([...])` rol dizisi ile
 * `hasPermission(role, action)` matrisi CI'da birebir kilitlenir.
 *
 * KAPSAM (ADR-034 B2): matris-kapsamlı aileler = orders / payments / tables / menu
 * / users / kds / reports / caller / tenant.settings(settings.ts). Bu ailelerdeki
 * her authorize() route'u aşağıdaki REGISTRY'de map'lidir. Registry'de OLMAYAN yeni
 * authorize'lı route eklenirse test KIRAR (drift-guard: dosya bazında authorize-dizi
 * çokkümesi == registry çokkümesi).
 *
 * KAPSAM DIŞI:
 *  - Muaf-aileler (customers/products/areas/attribute-groups + auth/print-jobs):
 *    "hardcoded-authorize, matris-muaf" — EXEMPT_FILES'ta AÇIKÇA listeli (B2 kararı;
 *    matris bu eylemleri enumerate etmez). Parite iddiası yok.
 *  - ABAC inline-conditional katmanı (waiter-own-order, self-password reset, kitchen-
 *    routed items). Bu test YALNIZ `authorize()` (RBAC) katmanını doğrular; route
 *    handler içindeki attribute-scoping'i (req.user.sub === order.created_by vb.)
 *    kapsamaz. ABAC'lı bazı route'lar (PATCH /users/:id/password) authorize()
 *    KULLANMAZ (authenticate + inline check) → çokkümede yer almaz, bilinçlidir.
 *  - Operasyonel-kısıtlı route'lar (action:null): authorize dizisi tek bir matris
 *    aksiyonuna temiz map olmayan route'lar (ör. takeaway-stage admin+cashier).
 *    Çokkümede sayılır (drift-guard) ama parite assert edilmez — bilinçli işaretli.
 */

const ROUTES_DIR = fileURLToPath(new URL('../routes', import.meta.url));

const ROLES: readonly UserRole[] = ['admin', 'cashier', 'waiter', 'kitchen'];

// ---------------------------------------------------------------------------
// Kaynak-okuma yardımcıları
// ---------------------------------------------------------------------------

/** Blok (JSDoc dahil) + satır yorumlarını çıkarır — yorumdaki `authorize([...])`
 *  referanslarının (ör. users.ts JSDoc) çokkümeyi kirletmesini engeller. */
function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

/** Bir kaynak dosyadaki tüm `authorize(['a','b'])` çağrılarının rol dizilerini
 *  çıkarır. Yalnız string-literal dizileri destekler (matris-kapsamlı ailelerin
 *  hepsi literal kullanır; spread/değişken kullanan attribute-groups MUAF). */
function extractAuthorizeRoleArrays(absPath: string): string[][] {
  const cleaned = stripComments(readFileSync(absPath, 'utf8'));
  const re = /authorize\(\s*\[([^\]]*)\]\s*\)/g;
  const out: string[][] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(cleaned)) !== null) {
    const inner = m[1] ?? '';
    const roles = inner
      .split(',')
      .map((s) => s.trim().replace(/['"]/g, ''))
      .filter((s) => s.length > 0);
    out.push(roles);
  }
  return out;
}

/** Rol dizisini sıralı-kanonik anahtara çevirir (çokküme karşılaştırması için). */
function key(roles: readonly string[]): string {
  return [...roles].sort().join('+');
}

/** Bir sıralı-anahtar-listesini çokküme (anahtar → adet) yapar. */
function multiset(keys: readonly string[]): Map<string, number> {
  const ms = new Map<string, number>();
  for (const k of keys) ms.set(k, (ms.get(k) ?? 0) + 1);
  return ms;
}

/** routes/ altındaki tüm .ts route dosyaları (test hariç), '/' ayraçlı relatif. */
function listRouteFiles(): string[] {
  return readdirSync(ROUTES_DIR, { recursive: true })
    .map((p) => String(p).replace(/\\/g, '/'))
    .filter((p) => p.endsWith('.ts') && !p.endsWith('.test.ts'));
}

// ---------------------------------------------------------------------------
// REGISTRY — matris-kapsamlı route → action map (ADR-034 B2)
// ---------------------------------------------------------------------------

type RouteEntry = {
  method: string;
  path: string;
  roles: UserRole[];
  /** null = operasyonel-kısıtlı / matris read-aksiyonu yok — parite assert edilmez. */
  action: Action | null;
  note?: string;
};

type EnumeratedFamily = { name: string; file: string; entries: RouteEntry[] };

const ENUMERATED: readonly EnumeratedFamily[] = [
  {
    // ADR-067 K14, Amd2 — the shops: admin only, except stopping the automatic acceptance.
    name: 'delivery-connections',
    file: 'delivery-connections.ts',
    entries: [
      { method: 'GET', path: '/', roles: ['admin'], action: null },
      { method: 'POST', path: '/trendyol-go', roles: ['admin'], action: null },
      { method: 'POST', path: '/yemeksepeti', roles: ['admin'], action: null },
      { method: 'PATCH', path: '/:id', roles: ['admin'], action: null },
      { method: 'PUT', path: '/:id/credentials', roles: ['admin'], action: null },
      { method: 'GET', path: '/:id/products', roles: ['admin'], action: null },
      { method: 'PUT', path: '/:id/product-link', roles: ['admin'], action: null },
      { method: 'POST', path: '/:id/stop-auto-accept', roles: ['admin', 'cashier'], action: null },
      // Amd11 — whoever may accept an order may also stop the next one.
      { method: 'GET', path: '/shops', roles: ['admin', 'cashier'], action: null },
      { method: 'GET', path: '/:id/menu', roles: ['admin', 'cashier'], action: null },
      { method: 'PUT', path: '/:id/sale', roles: ['admin', 'cashier'], action: null },
      { method: 'PUT', path: '/:id/pause', roles: ['admin', 'cashier'], action: null },
    ],
  },
  {
    // ADR-067 K8 (admin + cashier decide), K5 (only a manager closes a package on the road).
    name: 'delivery-orders',
    file: 'delivery-orders.ts',
    entries: [
      { method: 'GET', path: '/', roles: ['admin', 'cashier'], action: null },
      { method: 'POST', path: '/acknowledge', roles: ['admin', 'cashier'], action: null },
      { method: 'POST', path: '/:id/accept', roles: ['admin', 'cashier'], action: null },
      { method: 'POST', path: '/:id/reject', roles: ['admin', 'cashier'], action: null },
      { method: 'POST', path: '/:id/cancel', roles: ['admin', 'cashier'], action: null },
      { method: 'POST', path: '/:id/close-on-road', roles: ['admin'], action: null },
      { method: 'GET', path: '/contacts', roles: ['admin'], action: null },
      { method: 'POST', path: '/:id/erase-contact', roles: ['admin'], action: null },
    ],
  },
  {
    name: 'orders',
    file: 'orders.ts',
    entries: [
      { method: 'POST', path: '/', roles: ['admin', 'cashier', 'waiter'], action: 'orders.create', note: 'takeaway create' },
      { method: 'GET', path: '/', roles: ['admin', 'cashier', 'waiter', 'kitchen'], action: 'orders.read' },
      { method: 'POST', path: '/:id/print-bill', roles: ['admin', 'cashier', 'waiter'], action: 'print.bill' },
      { method: 'PATCH', path: '/:id/takeaway-stage', roles: ['admin', 'cashier', 'waiter', 'kitchen'], action: null, note: 'takeaway aşama geçişi — ADR-039 Amd2 K5 ile 4 ROLE AÇILDI (mobil Mutfak/Paket sekmesi). Tek matris aksiyonuna map DEĞİL; `delivered` ödeme satırı yazar → sınır (POST /payments, void, comp, iptal kapalı) sessiz-genişletme regresyon testiyle korunur' },
      // ADR-027 Amd2 K2/K9 — kanonik iptal ucu garsona+kasiyere açıldı.
      // Parasal koruma rolde DEĞİL para durumunda: aktif ödemesi olan adisyonu
      // cancelOrderTx tüm roller için reddeder (ORDER_HAS_PAYMENTS).
      {
        method: 'POST',
        path: '/:id/cancel',
        roles: ['admin', 'cashier', 'waiter'],
        action: 'orders.cancel',
      },
      { method: 'POST', path: '/', roles: ['admin', 'cashier', 'waiter'], action: 'orders.create', note: 'dine-in create' },
      { method: 'POST', path: '/:id/items', roles: ['admin', 'cashier', 'waiter'], action: 'orders.update' },
      { method: 'PATCH', path: '/:id', roles: ['admin', 'cashier'], action: null, note: 'adisyon düzeltme / Mod B masayı-kapat — operasyonel-kısıtlı (waiter HARİÇ)' },
      { method: 'PATCH', path: '/:id/customer', roles: ['admin', 'cashier', 'waiter'], action: 'orders.update' },
      // 2026-08-03 canlı talep — sipariş-seviyesi not. `/:id/customer` ile aynı
      // rol/eylem (attribute-patch, terminal statüde de izinli).
      { method: 'PATCH', path: '/:id/note', roles: ['admin', 'cashier', 'waiter'], action: 'orders.update' },
      { method: 'PATCH', path: '/:orderId/table', roles: ['admin', 'cashier', 'waiter'], action: 'orders.move' },
      { method: 'POST', path: '/:sourceOrderId/merge', roles: ['admin', 'cashier', 'waiter'], action: 'orders.merge' },
      { method: 'PUT', path: '/:id/discount', roles: ['admin', 'cashier'], action: 'orders.discount', note: 'ADR-064 K6 — waiter excluded; the takeaway create route refuses its `discount` inline (orders-discount-endpoint.test.ts)' },
      // ADR-035 S9 — kalem taşıma: rol-gate'i `orders.move` (Masayı Değiştir)
      // ile BİREBİR aynı; ayrı matris eylemi AÇILMADI (yeni Action = ADR-034
      // matris değişikliği). Koruma rolde değil ödeme kuralında (S5) + audit.
      { method: 'POST', path: '/:orderId/items/:itemId/move', roles: ['admin', 'cashier', 'waiter'], action: 'orders.move' },
      { method: 'PATCH', path: '/:orderId/items/:itemId', roles: ['admin', 'cashier', 'waiter'], action: 'orders.update' },
      { method: 'GET', path: '/:id', roles: ['admin', 'cashier', 'waiter', 'kitchen'], action: 'orders.read' },
      { method: 'GET', path: '/', roles: ['admin', 'cashier', 'waiter', 'kitchen'], action: 'orders.read' },
      { method: 'PATCH', path: '/:orderId/items/:itemId/status', roles: ['admin', 'kitchen'], action: 'kds.itemStatusUpdate' },
    ],
  },
  {
    name: 'payments',
    file: 'payments.ts',
    entries: [
      { method: 'POST', path: '/', roles: ['admin', 'cashier', 'waiter'], action: 'payments.create' },
      { method: 'GET', path: '/', roles: ['admin', 'cashier', 'waiter'], action: null, note: 'ödeme listeleme — matris read-aksiyonu yok' },
      { method: 'GET', path: '/orders/:orderId/split-state', roles: ['admin', 'cashier', 'waiter'], action: null, note: 'bölme-durum okuma — matris read-aksiyonu yok' },
      { method: 'POST', path: '/:paymentId/void', roles: ['admin', 'cashier'], action: 'payments.void', note: 'ADR-033 K6 / Drift-2a' },
      { method: 'POST', path: '/:paymentId/refunds', roles: ['admin'], action: 'payments.refund', note: 'ADR-063 K5' },
    ],
  },
  {
    name: 'tables',
    file: 'tables.ts',
    entries: [
      { method: 'POST', path: '/', roles: ['admin'], action: 'tables.manage' },
      { method: 'GET', path: '/', roles: ['admin', 'cashier', 'waiter', 'kitchen'], action: 'tables.read' },
      { method: 'PATCH', path: '/:id', roles: ['admin'], action: 'tables.manage' },
      { method: 'DELETE', path: '/:id', roles: ['admin'], action: 'tables.manage' },
      { method: 'PATCH', path: '/:id/area', roles: ['admin'], action: 'tables.manage' },
    ],
  },
  {
    name: 'menu',
    file: 'menu.ts',
    entries: [
      { method: 'POST', path: '/categories', roles: ['admin'], action: 'menu.manage' },
      { method: 'GET', path: '/categories', roles: ['admin', 'cashier', 'waiter', 'kitchen'], action: 'menu.read' },
      { method: 'PATCH', path: '/categories/:id', roles: ['admin'], action: 'menu.manage' },
      { method: 'DELETE', path: '/categories/:id', roles: ['admin'], action: 'menu.manage' },
      { method: 'POST', path: '/categories/:id/products/reorder', roles: ['admin'], action: 'menu.manage' },
      { method: 'POST', path: '/categories/reorder', roles: ['admin'], action: 'menu.manage' },
    ],
  },
  {
    name: 'users',
    file: 'users.ts',
    entries: [
      { method: 'POST', path: '/', roles: ['admin'], action: 'users.manage' },
      { method: 'GET', path: '/', roles: ['admin'], action: 'users.manage' },
      { method: 'GET', path: '/:id', roles: ['admin'], action: 'users.manage' },
      { method: 'PATCH', path: '/:id', roles: ['admin'], action: 'users.manage' },
      { method: 'POST', path: '/me/email-change', roles: ['admin'], action: 'users.manage', note: 'ADR-061 K3.2 — own address only' },
      { method: 'POST', path: '/me/two-step/request', roles: ['admin'], action: 'users.manage', note: 'ADR-062 K1 — own account only' },
      { method: 'POST', path: '/me/two-step/enable', roles: ['admin'], action: 'users.manage', note: 'ADR-062 K1 — own account only' },
      { method: 'POST', path: '/:id/two-step/disable', roles: ['admin'], action: 'users.manage', note: 'ADR-062 K1/K3 — own password' },
      { method: 'DELETE', path: '/:id', roles: ['admin'], action: 'users.manage' },
      // NOT: PATCH /:id/password authorize() KULLANMAZ (authenticate + inline ABAC
      // self/admin-reset guard) → çokkümede yer almaz; users.password.change eylemi
      // bu ABAC katmanında zorlanır (RESERVED_OR_ABAC).
    ],
  },
  {
    name: 'kds',
    file: 'kds.ts',
    // ADR-026 Amd5 K7 — salt-okunur kuyruk 4 role açıldı. Yazma ucu
    // (PATCH /orders/:orderId/items/:itemId/status, orders.ts) ['admin','kitchen']
    // KALIR; orders ailesinde `kds.itemStatusUpdate` girdisi bunu kilitler.
    entries: [
      {
        method: 'GET',
        path: '/orders',
        roles: ['admin', 'kitchen', 'cashier', 'waiter'],
        action: 'kds.read',
      },
    ],
  },
  {
    name: 'tenant.settings',
    file: 'settings.ts',
    entries: [
      { method: 'GET', path: '/', roles: ['admin', 'cashier'], action: 'tenant.settings.read' },
      { method: 'PATCH', path: '/', roles: ['admin'], action: 'tenant.settings' },
      // ADR-045 K2/K7 — fiş metni yalnız admin (kasiyere açık `GET /`'e girmez);
      // mevcut `tenant.settings` anahtarına bağlı, yeni yetki anahtarı AÇILMAZ.
      { method: 'GET', path: '/receipt', roles: ['admin'], action: 'tenant.settings' },
      { method: 'PUT', path: '/receipt', roles: ['admin'], action: 'tenant.settings' },
      { method: 'POST', path: '/receipt/test-print', roles: ['admin'], action: 'tenant.settings' },
    ],
  },
  {
    name: 'caller',
    file: 'caller-id/index.ts',
    entries: [
      { method: 'GET', path: '/logs', roles: ['admin', 'cashier'], action: 'caller.read' },
      { method: 'PATCH', path: '/logs/:id/status', roles: ['admin', 'cashier'], action: 'caller.log.update', note: 'ADR-016 §11 / Drift-3a' },
      // NOT: POST /incoming authorize() KULLANMAZ (Caller Bridge webhook, X-Tenant-Id
      // + agent doğrulaması) → çokkümede yer almaz, bilinçlidir.
    ],
  },
  {
    // ADR-032 Amendment 2 — yazıcı yönetim ekranı (admin). Ölü `printer.settings`
    // yetkisi CANLANIR (K11): tüm uçlar authorize(['admin']) → matris admin-only.
    // Dilim A (GET/PATCH) + Dilim B (PUT categories). Dilim D uçları (POST/revoke/
    // restore) cutover sonrası eklenirse buraya girer.
    name: 'printers',
    file: 'printers.ts',
    entries: [
      // ADR-032 Amd4 K2.3 — hedef-seçim listesi `print.bill` ile AYNI kümeye
      // bağlıdır (yeni yetki anahtarı AÇILMAZ); `printer.settings` admin-only
      // kalır. Bu satır ailenin tek "admin olmayan" istisnasıdır ve bilinçlidir.
      { method: 'GET', path: '/available', roles: ['admin', 'cashier', 'waiter'], action: 'print.bill' },
      { method: 'GET', path: '/', roles: ['admin'], action: 'printer.settings' },
      { method: 'PATCH', path: '/:id', roles: ['admin'], action: 'printer.settings' },
      { method: 'PUT', path: '/:id/categories', roles: ['admin'], action: 'printer.settings' },
      // ADR-004 Amd14 K1 — ajan kilitleme + geri alma. Yukarıdaki yorumun
      // öngördüğü "Dilim D uçları (POST/revoke/restore)" bunlar. İkisi de
      // admin-only ve `printer.settings` kümesine bağlı (yeni yetki anahtarı
      // AÇILMAZ — bir yazıcıyı kilitlemek de bir yazıcı ayarıdır).
      { method: 'POST', path: '/:id/revoke', roles: ['admin'], action: 'printer.settings' },
      { method: 'POST', path: '/:id/unrevoke', roles: ['admin'], action: 'printer.settings' },
      // ADR-044 Amd1 K2 — hiç kullanılmamış kaydı kaldırma. Kilitleme
      // emsaliyle aynı küme: admin-only, yeni yetki anahtarı AÇILMAZ.
      { method: 'DELETE', path: '/:id', roles: ['admin'], action: 'printer.settings' },
    ],
  },
  {
    // ADR-037 — denetim günlüğü okuma ekranı. Ölü `audit.read` yetkisi CANLANIR
    // (K5): tek uç, authorize(['admin']) → matris admin-only. Denetim kaydı
    // denetlenenlerden korunur; cashier/waiter/kitchen 403.
    name: 'audit-logs',
    file: 'audit-logs.ts',
    entries: [
      { method: 'GET', path: '/', roles: ['admin'], action: 'audit.read' },
    ],
  },
];

/** Uniform aile: reports/* — her authorize() route'u aynı politika: [admin,cashier]
 *  → reports.read. 16 GET rapor endpoint'i (daily-close-aggregate/index/tz authorize
 *  KULLANMAZ). Yeni bir rapor route'u farklı rol dizisiyle eklenirse test KIRAR —
 *  KAYITLI istisnalar (REPORTS_EXCEPTIONS) hariç. */
const REPORTS = {
  dirPrefix: 'reports/',
  roles: ['admin', 'cashier'] as UserRole[],
  action: 'reports.read' as Action,
};

/**
 * ADR-015 Amd8 K9 — `reports/` ailesinin KAYITLI istisnaları.
 *
 * Aile artık tek-tip değil: bahşiş raporu admin-only (bahşiş personel geliridir,
 * `reports.read`'ten ayrı `reports.tips.read` eylemine map olur). Drift-guard
 * sıkılığı KORUNUR — burada kayıtlı OLMAYAN farklı bir rol dizisi hâlâ testi
 * kırar; istisna eklemek bilinçli bir eylem (bu tabloya yazmak) gerektirir.
 *
 * Anahtar: `listRouteFiles()`'ın döndürdüğü göreli yol.
 */
const REPORTS_EXCEPTIONS: Readonly<
  Record<string, { roles: UserRole[]; action: Action }>
> = {
  'reports/tips.ts': {
    roles: ['admin'],
    action: 'reports.tips.read',
  },
};

/** Muaf-aileler (ADR-034 B2): hardcoded-authorize, matris bu eylemleri enumerate
 *  ETMEZ → parite iddiası yok. Root index.ts = aggregator (route tanımlamaz). */
const EXEMPT_FILES: readonly string[] = [
  'customers/index.ts', // 16 route, PII — matris-dışı
  'products.ts',
  'areas.ts',
  'attribute-groups.ts', // authorize([...READ_ROLES]) spread — literal-parse edilmez
  'auth.ts', // rol-dışı: login/refresh (authenticate, authorize yok)
  'two-step.ts', // ADR-062 — girişin ikinci adımı; henüz oturum yok
  'account-links.ts', // ADR-061 — oturumsuz şifre yenileme / e-posta onayı; kapı limiter + tek kullanımlık belirteç
  'signup.ts', // ADR-055 K1 — kimliksiz self-servis kayıt (henüz kullanıcı yok); kapı bayrak + limiter + app_signup havuzu
  'platform.ts', // ADR-065 — platform operator, not a restaurant role: own session (requirePlatformSession)
  'platform-subscriptions.ts', // ADR-065 PR-4 — same operator, same session
  'webhooks.ts', // ADR-067 K6 — delivery platforms (server to server), no restaurant role
  'print-jobs.ts', // Print Agent JWT (requireAgentJwt, authorize yok)
  'account.ts', // ADR-066 K3.5 — admin-only own data export + own password; no matrix action (roles: tenant-exports.test.ts)
  'subscription.ts', // ADR-053 K8.1 — admin-only read of the platform subscription state; no matrix action
  'print-alerts.ts', // ADR-004 Amd15 K4 — admin+cashier lost-ticket alerts; no matrix action (role test in print-alerts.test.ts)
  'index.ts', // root router aggregator
];

/** Matriste TANIMLI ama hiçbir matris-kapsamlı authorize() route'una map OLMAYAN
 *  eylemler — bilinçli rezerv/ABAC. Registry action'larında görünmemeliler. */
const RESERVED_OR_ABAC: readonly Action[] = [
  'orders.comp', // dedicated authorize route yok — item-toggle (PATCH /:orderId/items/:itemId, orders.update authorize) + ABAC ile zorlanır (waiter comp HARİÇ)
  'reports.run', // v5.1 ağır-rapor rezervi — route yok
  'caller.manage', // gelecek istasyon-config rezervi — route yok
  // 'printer.settings' — ADR-032 Amd2 (K11): artık `printers` ailesine map (yukarıda);
  // rezerv listesinden ÇIKARILDI. Ölü yetki canlandı.
  // 'audit.read' — ADR-037 (K5): artık `audit-logs` ailesine map (yukarıda);
  // rezerv listesinden ÇIKARILDI. Ölü yetki canlandı (printer.settings emsali).
  'menu.price.update', // fiyat mutasyonu MUAF products ailesinde
  'users.password.change', // ABAC route (authorize'sız) — çokkümede yok
];

// ---------------------------------------------------------------------------
// TESTLER
// ---------------------------------------------------------------------------

describe('RBAC parite — matris ↔ route (ADR-034 B2)', () => {
  describe('parite: authorize() rol dizisi == hasPermission(role, action)', () => {
    for (const fam of ENUMERATED) {
      for (const e of fam.entries.filter((x) => x.action !== null)) {
        it(`${fam.name}: ${e.method} ${e.path} [${e.roles.join(',')}] == matris(${e.action})`, () => {
          for (const role of ROLES) {
            expect(hasPermission(role, e.action as Action)).toBe(e.roles.includes(role));
          }
        });
      }
    }

    it(`reports/*: [${REPORTS.roles.join(',')}] == matris(${REPORTS.action})`, () => {
      for (const role of ROLES) {
        expect(hasPermission(role, REPORTS.action)).toBe(REPORTS.roles.includes(role));
      }
    });

    // ADR-015 Amd8 K9 — istisna route'ları da matrisle pariteli olmalı.
    for (const [file, exc] of Object.entries(REPORTS_EXCEPTIONS)) {
      it(`${file}: [${exc.roles.join(',')}] == matris(${exc.action})`, () => {
        for (const role of ROLES) {
          expect(hasPermission(role, exc.action)).toBe(exc.roles.includes(role));
        }
      });
    }
  });

  describe('drift-guard: dosya authorize çokkümesi == registry çokkümesi', () => {
    for (const fam of ENUMERATED) {
      it(`${fam.name} (${fam.file}): kaynaktaki authorize() dizileri registry ile eşleşir`, () => {
        const abs = fileURLToPath(new URL(`../routes/${fam.file}`, import.meta.url));
        const source = multiset(extractAuthorizeRoleArrays(abs).map(key));
        const expected = multiset(fam.entries.map((e) => key(e.roles)));
        expect(Object.fromEntries(source)).toEqual(Object.fromEntries(expected));
      });
    }

    it('reports/*: her authorize() dizisi [admin,cashier] (kayıtlı istisnalar hariç)', () => {
      const reportFiles = listRouteFiles().filter((p) => p.startsWith(REPORTS.dirPrefix));
      expect(reportFiles.length).toBeGreaterThan(0);
      for (const rel of reportFiles) {
        const exc = REPORTS_EXCEPTIONS[rel];
        const expectedKey = key(exc === undefined ? REPORTS.roles : exc.roles);
        const abs = fileURLToPath(new URL(`../routes/${rel}`, import.meta.url));
        for (const arr of extractAuthorizeRoleArrays(abs)) {
          expect(key(arr)).toBe(expectedKey);
        }
      }
    });

    // Bayat-istisna guard'ı: kayıtlı istisna dosyası silinir/yeniden adlandırılırsa
    // haritada ölü satır kalmasın (ADR-034 B2 "registry gerçeği yansıtır" ilkesi).
    it('REPORTS_EXCEPTIONS girdileri gerçek dosyalara işaret eder', () => {
      const reportFiles = new Set(
        listRouteFiles().filter((p) => p.startsWith(REPORTS.dirPrefix)),
      );
      const stale = Object.keys(REPORTS_EXCEPTIONS).filter((f) => !reportFiles.has(f));
      expect(stale).toEqual([]);
    });
  });

  describe('kapsam bütünlüğü', () => {
    it('her route dosyası SCOPED ya da EXEMPT olarak sınıflandırılmış (yeni dosya → KIRAR)', () => {
      const all = new Set(listRouteFiles());
      const classified = new Set<string>([
        ...ENUMERATED.map((f) => f.file),
        ...EXEMPT_FILES,
        ...[...all].filter((p) => p.startsWith(REPORTS.dirPrefix)),
      ]);
      const unclassified = [...all].filter((p) => !classified.has(p));
      expect(unclassified).toEqual([]);
      // Registry'de listelenen dosyalar gerçekten var mı (bayat girdi guard'ı)
      const missing = [...classified].filter((p) => !all.has(p));
      expect(missing).toEqual([]);
    });

    it('rezerv/ABAC eylemleri hicbir registry-action map DEGIL (bilincli)', () => {
      const mapped = new Set<Action>([
        ...ENUMERATED.flatMap((f) => f.entries.map((e) => e.action).filter((a): a is Action => a !== null)),
        REPORTS.action,
        ...Object.values(REPORTS_EXCEPTIONS).map((e) => e.action),
      ]);
      for (const a of RESERVED_OR_ABAC) {
        expect(mapped.has(a)).toBe(false);
      }
    });
  });
});
