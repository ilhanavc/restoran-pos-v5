import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import autoprefixer from 'autoprefixer';
import tailwindcss from 'tailwindcss';
import { defineConfig, type Connect, type Plugin } from 'vite';
import restaurantTailwind from './tailwind.config.js';

/**
 * ADR-065 K4 — the platform admin page: a build of its own (`dist/platform/`), beside
 * the restaurant's. `dist/platform/` is the nginx root of the platform address; its
 * files lie under `static/`, so no path there equals the restaurant's `/assets/`.
 *
 * Open it locally:
 *   1. API (apps/api) with PLATFORM_ENABLED=1, PLATFORM_ORIGIN=http://localhost:5174
 *      and the other PLATFORM_* settings.
 *   2. pnpm --filter @restoran-pos/web dev:platform → http://localhost:5174
 *      (exactly this address: the API compares `Host` and `Origin` with PLATFORM_ORIGIN).
 * The proxy keeps `Host`, and page and API share one origin, so the browser itself
 * sends the right `Origin` and `Sec-Fetch-Site: same-origin`. Nothing is faked.
 */
const PORT = 5174;

/**
 * Headers of the page (K4.2). Measured in PR-5: `e2e/tests/s13-platform-page.spec.ts` runs
 * the built page under exactly these. nginx must send the same ones (PR-7).
 */
export const PAGE_HEADERS = {
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
};

const serveAtRoot: Connect.NextHandleFunction = (req, _res, next) => {
  if (req.url === '/') req.url = '/platform.html';
  next();
};
/** nginx serves `platform.html` as `/`; dev and preview do the same. */
const platformAtRoot: Plugin = {
  name: 'platform-at-root',
  configureServer: (server) => void server.middlewares.use(serveAtRoot),
  configurePreviewServer: (server) => void server.middlewares.use(serveAtRoot),
};

const proxy = {
  '/api/platform': {
    target: process.env['VITE_PREVIEW_API_TARGET'] ?? 'http://localhost:3001',
    changeOrigin: false,
    rewrite: (path: string) => path.replace(/^\/api/, ''),
  },
};

export default defineConfig({
  plugins: [react(), platformAtRoot],
  appType: 'mpa',
  // Not shared with the restaurant's dev server, which may run at the same time.
  cacheDir: 'node_modules/.vite-platform',
  // The restaurant's public folder is not copied; the few files used are imported.
  publicDir: false,
  resolve: { alias: { '/fonts': fileURLToPath(new URL('./public/fonts', import.meta.url)) } },
  css: {
    postcss: {
      plugins: [
        tailwindcss({
          ...restaurantTailwind,
          content: ['./platform.html', './src/platform/**/*.tsx', './src/components/**/*.tsx', './src/features/signup/SignupLayout.tsx'],
        }),
        autoprefixer(),
      ],
    },
  },
  server: { port: PORT, strictPort: true, proxy },
  preview: { port: PORT, strictPort: true, proxy, headers: PAGE_HEADERS },
  build: {
    target: 'es2022',
    outDir: 'dist/platform',
    assetsDir: 'static',
    // `font-src` and `script-src` allow no data: URL.
    assetsInlineLimit: 0,
    rollupOptions: {
      input: 'platform.html',
      // Only the price parser is used of shared-domain; without this its list of
      // throw-away mail domains (150 kB) would come along.
      treeshake: { moduleSideEffects: (id) => !id.includes('/packages/shared-domain/') },
    },
  },
});
