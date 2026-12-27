/**
 * Mimari bağımlılık kuralları (2026-12-04 denetimi, D8).
 * Yalnız projede yazılı kurallar zorlanır: CLAUDE.md "Repo yapısı" +
 * docs/engineering/code-style.md. Yeni kural eklemek = önce yazılı karar.
 *
 * Çalıştırma: pnpm depcruise
 *
 * @type {import('dependency-cruiser').IConfiguration}
 */
module.exports = {
  forbidden: [
    {
      name: 'shared-domain-no-framework',
      comment:
        'packages/shared-domain pure domain kodudur: Express, React, React Native import edilmez (code-style.md).',
      severity: 'error',
      from: { path: '^packages/shared-domain/' },
      to: {
        // Hem çözülmüş yol (node_modules/…) hem çözülemeyen çıplak ad yakalanır:
        // shared-domain bu paketleri bildirmediği için import çözülemeyebilir.
        path: '(^|node_modules/)(@types/)?(express|react|react-dom|react-native|@react-native)(/|$)',
      },
    },
    {
      name: 'apps-no-cross-app',
      comment: "apps/* birbirini import etmez; ortak kod yalnız packages/* üzerinden paylaşılır.",
      severity: 'error',
      from: { path: '^apps/([^/]+)/' },
      to: {
        path: '^(apps/|@restoran-pos/(api|web|mobile|print-agent)(/|$))',
        pathNot: '^(apps/$1/|@restoran-pos/$1(/|$))',
      },
    },
    {
      name: 'platform-page-only-shared-ui',
      comment:
        'ADR-065 K4.1: platform yönetim sayfası (apps/web/src/platform) restoranın oturum deposunu, soketini, ' +
        'yönlendiricisini, API istemcisini ve Sentry\'yi dolaylı olarak bile içe aktarmaz. İzin listesi: yeni dosya bilinçli eklenir.',
      severity: 'error',
      from: { path: '^apps/web/src/platform/' },
      to: {
        reachable: true,
        path: '^apps/web/src/',
        pathNot:
          '^apps/web/src/(platform/|styles/|i18n/locales/|components/ui/|components/(ErrorState|LoadingSkeleton)[.]tsx$|' +
          'components/layout/(AuthLayout|PageHeader)[.]tsx$|features/signup/SignupLayout[.]tsx$|' +
          'features/admin/audit-logs/labels[.]ts$|features/dashboard/lib/format[.]ts$|' +
          'lib/(error|linkFragment|useRefreshFeedback|utils)[.]ts$)',
      },
    },
    {
      name: 'platform-page-no-restaurant-packages',
      comment: 'ADR-065 K4.1/K4.2: bu sayfada Sentry, soket ve yönlendirici yoktur.',
      severity: 'error',
      from: { path: '^apps/web/src/platform/' },
      to: { reachable: true, path: '(^|node_modules/)(@sentry|socket[.]io-client|react-router|react-router-dom)(/|$)' },
    },
    {
      name: 'restaurant-not-platform-page',
      comment: 'ADR-065 K4: restoran uygulaması yönetim sayfasının kodunu taşımaz.',
      severity: 'error',
      from: { path: '^apps/web/src/', pathNot: '^apps/web/src/platform/' },
      to: { path: '^apps/web/src/(platform/|i18n/locales/platform[.])' },
    },
    {
      name: 'no-circular',
      comment:
        'Döngüsel bağımlılık yasak (code-style.md). Mevcut kodda 2 döngü var (2026-12-05); ' +
        'giderilince severity error olur.',
      severity: 'warn',
      from: {},
      to: { circular: true },
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    exclude: { path: '(^|/)(dist|dist-[^/]+|coverage|playwright-report|test-results|\.expo|\.turbo)/' },
    // Yalnız-tip importlar da bağımlılıktır (derlemede silinen satırlar dahil).
    tsPreCompilationDeps: true,
    tsConfig: { fileName: 'tsconfig.depcruise.json' },
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['import', 'require', 'node', 'default', 'types'],
      mainFields: ['main', 'types'],
    },
  },
};
