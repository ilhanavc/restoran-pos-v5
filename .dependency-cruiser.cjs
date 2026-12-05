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
