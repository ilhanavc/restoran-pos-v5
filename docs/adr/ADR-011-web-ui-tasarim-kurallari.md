## ADR-011 — Web UI Tasarım Kuralları

- **Durum**: Accepted
- **Tarih**: 2026-04-29
- **Bağlam**: Phase 2 Sprint 8 — backend (auth + CRUD + Socket.IO realtime) tamamlandı, web UI başlangıç. Bu ADR Sprint 8a-8d boyunca tüm ekranların uyacağı **kural kitabı**. 25 masalı pide/lokanta hedefli MVP; Adisyo killer **değil** — kapsam kilidi gereği "minimal viable POS UI", pixel-perfect Apple-tier polish değil.

### Karar (üst başlık — 6 stack kararı kullanıcı onaylı)

| # | Karar | Reddedilen alternatif |
|---|---|---|
| 1 | **shadcn/ui** (Tailwind v3 + Radix primitives, copy-paste pattern) | MUI (Google look POS'a yapay), Mantine (tema customization sınırlı), raw Tailwind (yavaş) |
| 2 | **TanStack Query v5** (server state + cache + refetch + invalidation) | useState+fetch (refetch/cache zor) |
| 3 | **Zustand v4** (client state — modal/filter/sidebar) | Redux Toolkit (overkill MVP), Context (karmaşık) |
| 4 | **react-hook-form + @hookform/resolvers/zod** — `@restoran-pos/shared-types` zod schema'ları DOĞRUDAN reuse | Formik (RHF performance daha iyi), kontrolsüz form (validation manuel) |
| 5 | **React Router v6 (data router)** — loader/action/error boundary pattern | TanStack Router (tip güvenli ama olgun değil), Next.js (overkill SPA için) |
| 6 | **react-i18next + i18next-browser-languagedetector** | FormatJS (Türkçe için fazla), i18next-react-light (olgun değil) |

### §1 — Stack lock + paket sürümleri

`apps/web/package.json` minimum sürümler:

```json
{
  "dependencies": {
    "react": "^18.3.0",
    "react-dom": "^18.3.0",
    "react-router-dom": "^6.28.0",
    "@tanstack/react-query": "^5.59.0",
    "zustand": "^4.5.0",
    "react-hook-form": "^7.53.0",
    "@hookform/resolvers": "^3.9.0",
    "zod": "^3.23.0",
    "react-i18next": "^15.1.0",
    "i18next": "^23.16.0",
    "i18next-browser-languagedetector": "^8.0.0",
    "axios": "^1.7.0",
    "socket.io-client": "^4.7.0",
    "sonner": "^1.7.0",
    "@restoran-pos/shared-types": "workspace:*"
  }
}
```

Tailwind CSS v3 (v4 alpha — production'a hazır değil). shadcn/ui CLI ile `components/ui/*` kopyalanır (npm package değil).

### §2 — Folder yapısı

**Feature-folders pattern** (CCN reddedildi — 7 ekran ölçeğinde feature izolasyonu daha okunabilir):

```
apps/web/
├── public/
│   └── fonts/             # Inter self-hosted (woff2)
├── src/
│   ├── App.tsx            # AuthProvider + QueryClient + RouterProvider + ErrorBoundary + Toaster
│   ├── main.tsx           # entry — i18n init + ReactDOM.render
│   ├── router.tsx         # createBrowserRouter, lazy-imported pages
│   ├── components/
│   │   ├── ui/            # shadcn/ui kopyaları (Button, Input, Dialog, Toast, Card, Skeleton, ...)
│   │   └── layout/        # AppShell (sidebar + topbar + outlet), AuthLayout (centered logo)
│   ├── features/
│   │   ├── auth/
│   │   │   ├── LoginPage.tsx
│   │   │   ├── ForgotPasswordModal.tsx
│   │   │   ├── api.ts            # login/logout/refresh/me — TanStack Query mutations
│   │   │   ├── hooks.ts          # useAuth, useRequireAuth
│   │   │   └── types.ts
│   │   ├── tables/        # Sprint 8b
│   │   ├── menu/          # Sprint 8c (categories + products + variants)
│   │   ├── areas/         # Sprint 8c (salon bölgeleri)
│   │   ├── users/         # Sprint 8d
│   │   ├── settings/      # Sprint 8d
│   │   └── dashboard/     # Sprint 8a
│   ├── store/
│   │   └── auth.ts        # Zustand: { accessToken, user, setAuth, clearAuth }
│   ├── lib/
│   │   ├── api.ts         # axios instance + interceptors (Authorization + 401 retry)
│   │   ├── socket.ts      # Socket.IO singleton + useSocket / useSocketEvent
│   │   ├── error.ts       # API error → i18n key mapping (ADR-006 registry)
│   │   └── env.ts         # import.meta.env wrapper, zod parse
│   ├── i18n/
│   │   ├── init.ts        # i18next config — TR varsayılan, fallback EN yok (MVP)
│   │   └── locales/
│   │       └── tr.json    # Tüm UI metinleri tek dosya MVP
│   └── styles/
│       └── globals.css    # Tailwind base + tokens (CSS variables)
├── index.html
├── tailwind.config.ts
├── tsconfig.json          # extends ../../tsconfig.base.json (yoksa workspace base)
└── vite.config.ts
```

**Kural:** `features/{name}/` içinde **dış import yok** — sadece `lib/`, `components/ui/`, `store/`, `shared-types`. Cross-feature import yasak (Sprint 8b'de tables → menu lookup gerekirse `lib/api.ts` üzerinden).

### §3 — Auth flow + token lifecycle

| Token | Yer | TTL | Yenileme |
|---|---|---|---|
| **Access JWT** | Zustand `useAuthStore` (memory) | 30 dk (ADR-002 §3) | 401 interceptor → POST /auth/refresh |
| **Refresh JWT** | httpOnly cookie (server-set, browser otomatik) | 30 gün (sliding) | RTR (ADR-002 §4.2) — her refresh yeni access + yeni refresh |

**Axios interceptor flow:**
```
request → Authorization: Bearer {accessToken from store}
↓
response 401:
  → POST /auth/refresh (cookie otomatik gönderilir)
  → 200: store.setAuth(newAccess) → orijinal request retry
  → 401: store.clearAuth() → router.navigate('/login') → toast "Oturumunuz sona erdi"
```

**Store:**
```typescript
useAuthStore = zustand.create<AuthState>(set => ({
  accessToken: null, user: null,
  setAuth: (token, user) => set({ accessToken: token, user }),
  clearAuth: () => set({ accessToken: null, user: null }),
}));
```

**Bootstrap (App.tsx):** İlk yüklemede `GET /auth/me` çağrısı (cookie ile refresh otomatik) — başarılı ise `setAuth`, değilse `/login` yönlendirme.

**Logout flow:** POST /auth/logout → clearAuth → socket.disconnect → navigate('/login').

### §4 — Socket.IO client wrapper

`lib/socket.ts` — tek instance, AuthProvider içinde mount:

```typescript
let socket: Socket | null = null;

export function connectSocket(accessToken: string): Socket {
  if (socket?.connected) return socket;
  socket = io(env.SOCKET_URL + '/realtime', {
    auth: { token: accessToken },
    transports: ['websocket', 'polling'],
  });
  return socket;
}

export function disconnectSocket() {
  socket?.disconnect();
  socket = null;
}
```

**Declarative hook (kullanım pattern'i):**
```typescript
useSocketEvent('tables.statusChanged', (payload) => {
  queryClient.invalidateQueries(['tables']);
  // veya optimistic update
});
```

ADR-010 §11.3 enforcement: client'ta da direct `socket.emit` yasak — `useSocketEvent` ve `emitWithAck` helper'ları üzerinden.

### §5 — Color tokens (POS-spesifik!)

**Light mode only** (dark mode v5.1). CSS variables, Tailwind theme extend:

```css
:root {
  --primary: 220 90% 45%;          /* blue-600 — action butonları */
  --primary-foreground: 0 0% 100%;
  --destructive: 0 84% 50%;         /* red-600 — DELETE butonları */
  --destructive-foreground: 0 0% 100%;

  --table-available: 152 76% 40%;   /* emerald-500 — masa boş */
  --table-occupied: 350 89% 60%;    /* rose-500 — masa dolu */
  --table-cleaning: 38 92% 50%;     /* amber-500 — temizleniyor */

  --background: 0 0% 100%;
  --foreground: 222 47% 11%;        /* slate-900 — yüksek kontrast */
  --muted: 210 40% 96%;
  --muted-foreground: 215 16% 47%;
  --border: 214 32% 91%;
  --ring: 220 90% 45%;              /* primary ile aynı */
}
```

**Kontrast disiplini:** WCAG AA — 4.5:1 minimum (rush-hour HCI: kasiyer 1m mesafeden okumalı). Restoran ışığı varyasyonu: gri arka plan değil **beyaz** background, koyu metin.

**Anti-pattern:** Açık gri tonlarla "sofistike pastel" — POS rush-hour okunabilirliği bozar. v5.1 dark mode geldiğinde aynı disiplin: yüksek kontrast.

### §6 — Typography

**Inter** font, **self-hosted** (Google Fonts CDN reddedildi — KVKK + offline + restoran PC ağı). `apps/web/public/fonts/` altında woff2:
- Inter-Regular (400)
- Inter-Medium (500)
- Inter-SemiBold (600)
- Inter-Bold (700)

Latin Extended-A subset (Türkçe `ç ğ ı İ ö ş ü` tam destek). `@font-face` `globals.css`'te.

**Type scale (Tailwind):**
- `text-xs` 12px — meta info
- `text-sm` 14px — body, form labels
- `text-base` 16px — default
- `text-lg` 18px — section headers
- `text-2xl` 24px — page titles
- `text-3xl` 30px — login logo

**Line-height:** Tailwind defaults yeterli. Letter-spacing: default.

### §7 — Loading / Empty / Error / Skeleton state pattern

Her liste/detay ekranı **dört durum** zorunlu — ZORUNLU pattern:

| Durum | Pattern | Implementasyon |
|---|---|---|
| **Loading** | shadcn/ui `<Skeleton />` 3-5 row | TanStack Query `isPending` + 200ms gecikme (kısa req'lerde flash önle) |
| **Empty** | Ortada ikon + Türkçe mesaj + (varsa) CTA | Custom `<EmptyState icon="..." title="..." action={...} />` component |
| **Error** | Ortada uyarı ikonu + Türkçe açıklama + "Tekrar Dene" | Custom `<ErrorState onRetry={refetch} />` component |
| **Success** | Liste/form içerik | data render |

**API error flow:** TanStack Query `error` → `error.code` (ADR-006 registry) → `t('error.{code}')` lookup → toast (mutation hatası) veya inline (validation hatası).

### §8 — HCI ölçüleri

POS-spesifik (rush-hour kullanılabilirlik):

| Element | Min ölçü | Gerekçe |
|---|---|---|
| Touch target | 44x44px | Apple HIG, dokunmatik PC desteği |
| Primary button height | 48px | Fitts yasası — kasiyer hızlı bassın |
| Tablo satır yüksekliği | 56px | Rush-hour parmakla okuma + dokunma |
| Modal min width | 400px | Form alanları rahat |
| Form input height | 40px | Tarayıcı default'undan biraz büyük |
| Sidebar width | 240px | Nav metinleri "Kullanıcı Yönetimi" gibi sığsın |
| Renk kontrastı | WCAG AA (4.5:1) | Düşük ışık + uzaktan okuma |

### §9 — Toast + ErrorBoundary

- **Sonner** toast: bottom-right konum (2026-09-03, ürün sahibi geri bildirimi — sağ-alt sağ elini kullanan kasiyerin fare/dokunma alanına daha yakın ve üstteki header/sayaç bilgisini örtmez; en çok Masalar ekranında fark edilir). Süreler: success 3s, error 5s, warning 4s, info 4s.
  - **İstisna — Sipariş ekranı mobil (<768px):** o ekranda sabit alt-bar (adisyon tutarı) var; bottom-right toast barı örter. Toast'lar orada **toast-başına** `position: 'top-center'` ile üste alınır (`OrderScreenPage.tsx`). İkinci bir `<Toaster>` mount ETME: sonner 2.0.7'de her Toaster global store'a ayrı abone olur ve toast'ı ÇOĞALTIR (`sonner/dist/index.mjs:957`); "son mount kazanır" davranışı YOKTUR.
- **Global ErrorBoundary** (App.tsx): unhandled error → "Bir şeyler ters gitti, sayfayı yenileyin" + reload butonu.
- **Per-route error boundary** (React Router v6 `errorElement`): route-level error.

### §10 — Build + bundle + browser

- **Vite production build:** code-splitting per-route (lazy import in router.tsx).
- **Bundle size budget:** <300KB gzipped (ana bundle). Restoran PC ağı zayıf olabilir — ilk paint hızlı.
- **Source maps:** dev `inline`, prod `hidden` (browser DevTools'a açma).
- **Env değişkenleri** (`apps/web/.env`):
  - `VITE_API_BASE_URL=http://localhost:3001`
  - `VITE_SOCKET_URL=http://localhost:3001`
  - `VITE_SUPPORT_PHONE=0532 xxx xx xx` (§11 forgot-password modal'ı için)
- **Browser support:** Chrome/Edge/Firefox son 2 sürüm. IE11/Safari old YOK. ES2022 + CSS Grid + Flexbox native.

### §11 — Auth UX (Login + Şifremi Unuttum modal)

#### §11.1 — Login form layout

```
┌──────────────────────────────────┐
│            [Logo / Brand]         │
│         Restoran POS              │
│                                    │
│   ┌────────────────────────────┐  │
│   │  E-posta                    │  │
│   │  [_____________________]    │  │
│   │                              │  │
│   │  Şifre                       │  │
│   │  [_____________________]    │  │
│   │           Şifremi unuttum?  │ ← link, sağ hizalı, mavi
│   │                              │  │
│   │  [    Giriş Yap    ]        │  │ 48px primary button
│   └────────────────────────────┘  │
└──────────────────────────────────┘
```

- Form: `react-hook-form` + zod resolver — `LoginRequestSchema` `@restoran-pos/shared-types`'tan.
- Submit: `mutation.mutate({email, password})` → 200 `setAuth` + navigate('/dashboard'); 401 → toast `t('auth.error.invalidCredentials')`.
- Rate-limit hatası (`AUTH_RATE_LIMITED` 429): toast + button disabled 60s countdown.
- Loading state: button text "Giriş yapılıyor..." + disabled.

#### §11.2 — "Şifremi unuttum" — yönetici aracılı (Karar B, Sprint 8a)

**Karar:** Self-service email akışı yerine **yönetici aracılı bilgilendirme** (kapsam kilidi — backend endpoint yok, MVP scope dışı).

Login'de "Şifremi unuttum?" link → modal açar:

```
┌──────────────────────────────────────────┐
│  Şifrenizi unuttunuz mu?                  │
│                                            │
│  Lütfen restoran yöneticinize başvurun.   │
│  Yönetici, kullanıcı yönetimi ekranından  │
│  şifrenizi sıfırlayabilir.                 │
│                                            │
│  Yardım için: 0532 xxx xx xx               │
│                                            │
│                          [Anladım]         │
└──────────────────────────────────────────┘
```

**Implementasyon:**
- `<Dialog>` (shadcn/ui) — backdrop click + ESC ile kapanır.
- Telefon: `import.meta.env.VITE_SUPPORT_PHONE` (env, statik şimdilik).
- i18n keys: `auth.forgotPassword.title/body/phone/closeButton`.
- Backend: hiç değişmez. Admin zaten `PATCH /users/:id/password` ile reset yapabiliyor (Sprint 3b'de eklendi).

> **2026-12-24:** bu bölümün yerine **ADR-061** geçti (e-postayla self-servis sıfırlama; pencere yerine `/sifremi-unuttum` sayfası).

**Kapsam:** v5.1 backlog'a ADR-X (Password Reset Email Akışı) — SMTP altyapısı + reset token tablosu + 2 yeni endpoint. Şu an §14'te flagli.

### §12 — i18n key naming convention

**Format:** `feature.entity.action` veya `feature.field.label/placeholder/error`. **Örnekler:**

```json
{
  "auth": {
    "login": {
      "title": "Restoran POS — Giriş",
      "email": { "label": "E-posta", "placeholder": "ornek@restoran.com" },
      "password": { "label": "Şifre", "placeholder": "Şifreniz" },
      "submit": "Giriş Yap",
      "submitting": "Giriş yapılıyor..."
    },
    "forgotPassword": {
      "link": "Şifremi unuttum?",
      "title": "Şifrenizi unuttunuz mu?",
      "body": "Lütfen restoran yöneticinize başvurun. Yönetici, kullanıcı yönetimi ekranından şifrenizi sıfırlayabilir.",
      "phoneLabel": "Yardım için",
      "closeButton": "Anladım"
    },
    "error": {
      "invalidCredentials": "E-posta veya şifre hatalı",
      "rateLimited": "Çok fazla deneme. Lütfen 15 dakika sonra tekrar deneyin.",
      "tokenInvalid": "Oturumunuz sona erdi. Yeniden giriş yapın."
    }
  },
  "common": {
    "loading": "Yükleniyor...",
    "retry": "Tekrar Dene",
    "save": "Kaydet",
    "cancel": "İptal",
    "delete": "Sil",
    "confirmDelete": "Silmek istediğinizden emin misiniz?"
  },
  "tables": {
    "list": { "empty": "Henüz masa yok", "title": "Masalar" }
  },
  "error": {
    "USER_NOT_FOUND": "Kullanıcı bulunamadı",
    "TABLE_NOT_FOUND": "Masa bulunamadı",
    "VALIDATION_ERROR": "Lütfen formdaki hataları düzeltin",
    "_unknown": "Beklenmeyen hata oluştu"
  }
}
```

**Anti-pattern (yasak):**
- `loginPageHeader` (camelCase düz)
- `auth_login_title` (snake)
- Hardcoded `<h1>Giriş Yap</h1>` (CLAUDE.md core directive #4 ihlal)

**ADR-006 §5.2 error code → i18n key mapping:** `error.{CODE_NAME}` (üst case korunur, registry ile bire bir).

### §13 — Test stratejisi (Sprint 8 kapsam)

| Tip | Tool | Kapsam |
|---|---|---|
| Unit | Vitest | Hooks (useAuth, useSocketEvent), utils (formatlayıcılar, store logic) |
| Component | React Testing Library | Kritik UI (LoginForm, TableList) — smoke düzey |
| **E2E** | **Playwright** | **Sprint 9'a ertelendi** — Sprint 8 kapsamı dışı |

**Coverage hedefi:** util %80+, UI smoke. Hard cap yok — pixel-perfect snapshot test yasak (kırılgan).

### §14 — v5.1 backlog flag'leri

| # | Madde | Tetik |
|---|---|---|
| 1 | **Dark mode** | UX talebi, color tokens dark variant |
| 2 | **Password Reset email akışı (ADR-X → ADR-061)** | SMTP altyapısı + reset token tablosu + 2 endpoint (`/auth/forgot-password`, `/auth/reset-password`) — bu ADR §11.2 kararını supersede eder |
| 3 | **Tenant.contact_phone dinamik** | tenant_settings.support_phone kolonu — şu an static env |
| 4 | **i18n EN locale** | EN ülkeleri için ileride; şu an TR-only |
| 5 | **Snapshot testing (Storybook + Chromatic)** | Component visual regression — MVP overkill |
| 6 | **Animation library (Framer Motion)** | Mikro-etkileşimler — POS'un kapsamı dışı |
| 7 | **Offline mode (Service Worker)** | Restoran ağı zayıfsa — Phase 5+ |
| 8 | **PWA (installable)** | Tarayıcı yeterli MVP'de |
| 9 | **Theming/branding per-tenant** | Multi-tenant pivot sonrası |
| 10 | **Keyboard shortcuts** | Power user feature, MVP'de yok |

### Alternatifler (kısaca)

- **A:** Mantine UI v7 — hazır component zenginliği, ama tema customization Tailwind kadar esnek değil + ekstra runtime CSS-in-JS.
- **B:** MUI — Google look, POS estetiğine yapay; bundle size ağır.
- **C:** Tailwind raw (component yok) — tüm component sıfırdan, MVP için verimsiz.
- **D:** Remix/Next.js — overkill SPA için; SSR gerekmez (auth-gated app).

### Sonuçlar

- (+) Sprint 8a-8d boyunca tek standart — her ekranda re-decide yok
- (+) shadcn/ui kopyala-paste pattern: bağımlılık yok, kontrol tam
- (+) zod schema reuse `@restoran-pos/shared-types` ile backend↔frontend tek validation
- (+) Light-only + WCAG AA + POS color tokens: rush-hour kullanılabilirlik garantisi
- (+) "Şifremi unuttum" Karar B: backend dokunulmadan kullanıcı UX karşılandı
- (−) Self-service password reset yok — yönetici çağrısı gerekir; v5.1'de email akışı eklenir
- (−) E2E test Sprint 9'a ertelendi — Sprint 8 ekranları manuel smoke + component test ile kabul edilir
- (−) Bundle <300KB hedefi shadcn/ui + TanStack Query + Socket.IO ile sıkışık olabilir; tree-shaking + lazy route gerekir

### Referanslar

- ADR-001 — Monorepo yapısı (apps/web zaten boilerplate'te yarıldı)
- ADR-002 — Auth (JWT + RTR, access/refresh token taşıma)
- ADR-006 — Error envelope (error.code → i18n key mapping)
- ADR-009 — Areas domain (Sprint 8c UI'da kullanılır)
- ADR-010 — Socket.IO realtime (client wrapper §4)
- CLAUDE.md core directives 1-7
- docs/hci/pos-checklist.md (her UI PR'ında zorunlu)
- docs/engineering/code-style.md
- docs/domain/glossary.md (Türkçe terminoloji)

### §15 — Implementer brief (Görev 29 boilerplate)

**Hedef:** `apps/web/` ilk kurulum — Login + Dashboard placeholder çalışıyor + tüm altyapı kurulu.

**Yaratılacak/güncellenecek dosyalar:**

```
apps/web/package.json           # §1 deps + scripts (dev, build, test, lint, typecheck)
apps/web/tailwind.config.ts     # §5 token extend + content paths
apps/web/postcss.config.js      # tailwind + autoprefixer
apps/web/vite.config.ts         # alias, env prefix VITE_, proxy /api → 3001 dev
apps/web/tsconfig.json          # extends base, paths
apps/web/index.html             # lang="tr", meta theme-color, favicon
apps/web/.env.example           # VITE_API_BASE_URL, VITE_SOCKET_URL, VITE_SUPPORT_PHONE
apps/web/public/fonts/Inter-{Regular,Medium,SemiBold,Bold}.woff2

apps/web/src/main.tsx           # i18n init + ReactDOM.render
apps/web/src/App.tsx            # AuthProvider + QueryClient + RouterProvider + ErrorBoundary + Toaster
apps/web/src/router.tsx         # createBrowserRouter, lazy /login + /dashboard
apps/web/src/styles/globals.css # Tailwind base + tokens + Inter @font-face

apps/web/src/components/ui/     # shadcn/ui CLI ile init: button, input, label, dialog, toast, card, skeleton, form
apps/web/src/components/layout/AuthLayout.tsx       # Login/forgot-password için centered card
apps/web/src/components/layout/AppShell.tsx         # Sidebar + topbar + Outlet (Dashboard üzeri)
apps/web/src/components/EmptyState.tsx
apps/web/src/components/ErrorState.tsx
apps/web/src/components/LoadingSkeleton.tsx
apps/web/src/components/ProtectedRoute.tsx          # auth guard

apps/web/src/store/auth.ts       # Zustand authStore
apps/web/src/lib/api.ts          # axios + interceptors (Auth header + 401 retry)
apps/web/src/lib/socket.ts       # connectSocket / disconnectSocket / useSocketEvent
apps/web/src/lib/error.ts        # API error → i18n key
apps/web/src/lib/env.ts          # zod parse import.meta.env

apps/web/src/i18n/init.ts        # i18next config
apps/web/src/i18n/locales/tr.json # tüm UI metinleri (Login + Dashboard placeholder + common + error registry)

apps/web/src/features/auth/LoginPage.tsx
apps/web/src/features/auth/ForgotPasswordModal.tsx
apps/web/src/features/auth/api.ts       # useLogin, useLogout, useMe (TanStack mutations/queries)
apps/web/src/features/auth/hooks.ts     # useRequireAuth

apps/web/src/features/dashboard/DashboardPage.tsx  # placeholder: "Hoş geldin {user.name}" + nav cards
```

**DoD (Görev 29):**
- [ ] `pnpm --filter @restoran-pos/web dev` → `localhost:5173` açılır, /login sayfası
- [ ] /login → email/password girince → /dashboard'a yönlendirir (gerçek backend ile)
- [ ] Yanlış şifre → toast "E-posta veya şifre hatalı" (i18n)
- [ ] "Şifremi unuttum" linkine basınca modal açılır + telefon görünür
- [ ] /dashboard'da "Hoş geldin {user.email}" + logout butonu çalışır
- [ ] 401 interceptor: token expire → /auth/refresh otomatik → kullanıcı kesintisiz devam eder
- [ ] `pnpm --filter @restoran-pos/web typecheck` ✅
- [ ] `pnpm --filter @restoran-pos/web lint` ✅
- [ ] `pnpm --filter @restoran-pos/web build` → bundle <300KB gzipped
- [ ] `hci-reviewer` ✅ (Login form HCI ölçüleri, modal davranışı)
- [ ] `turkish-ux-reviewer` ✅ (tüm metinler Türkçe + i18n key + glossary uyumlu)
- [ ] CI yeşil

### Amendments

| Tarih | Amendment | Değişen bölümler | Gerekçe |
|---|---|---|---|
| 2026-05-01 | Sprint 8c PR-D/E Menü Tanımları UI Revamp (7 karar) | İkon Sistemi (lucide-react TEK kaynak), Forms (drawer pattern kanonik), yeni §"Empty States" | V3 `MenuSettingsPage.jsx` paritesi + modern revamp; lucide cross-platform tutarlılığı; "0" badge ölü UI port edilmez; yazıcı atama Phase 3'e ertelenir (UI'da disabled görünür); kategori `icon`/`color` kolonları (Migration 012); ADR-006 §5.2 iki yeni kod (`MENU_CATEGORY_INVALID_ICON`, `MENU_CATEGORY_INVALID_COLOR`). |

#### Amendment 2026-05-01 — Sprint 8c PR-D/E Menü Tanımları UI Revamp

- **Durum:** Accepted
- **Tarih:** 2026-05-01
- **Tetikleyici:** Sprint 8c PR-D (kategori paneli + Yeni/Düzenle Kategori drawer) + PR-E (ürün grid + Yeni/Düzenle Ürün drawer). V3 `D:\dev\restoran-pos-v3\client\src\pages\MenuSettingsPage.jsx` paritesi + modern revamp ilkeleri.

##### Karar 1 — Lucide-react TEK ikon kaynağı (önceki "İkon Sistemi" amend)

**Karar:** ADR-011 §"Component Library / İkon Sistemi" Sidebar-only kapsamı **tüm web UI'a** genişletilir. `lucide-react` v5 web app'in **tek** ikon kaynağıdır. Emoji (Unicode pictograph) UI string literal'larında **yasak**. İstisna: kullanıcı içerik string'leri (örn. ürün adı "Pide 🍕"), pop-up notification system tray.

**Gerekçe:** (a) Cross-platform tutarlılık — Win/macOS/Android emoji rendering pixel-farklı, kasiyer ekranı + müdür ekranı + mobil garson tutarsız görünüyor. (b) Kategori rengi (Karar 3) ikona uygulanabilir → "renk seçimi" ölü UI olmaktan çıkar (V3'te modal'da seçilen renk emoji'ye uygulanmıyordu). (c) Tree-shake edilebilir, bundle impact ölçülebilir.

**Reddedilen alternatif:** (i) V3 emoji portu — cross-platform render farkı + renklendirme imkânsız. (ii) Heroicons — yemek/içecek ikon set'i yetersiz (`Pizza`, `Beef`, `Wine` yok). (iii) Custom SVG sprite — bakım yükü, kapsam dışı.

**Cross-ref:** ADR-011 §"Component Library", §"Sidebar". Yeni dependency yok (lucide-react zaten kurulu).

##### Karar 2 — Kategori ikon kanonik whitelist (18 ikon)

**Karar:** Kategori `icon` kolonu için kabul edilen lucide-react isim whitelist'i (PascalCase, alfabetik):
`Apple`, `Beef`, `Beer`, `Cake`, `Cherry`, `Coffee`, `Cookie`, `Croissant`, `Drumstick`, `Egg`, `Fish`, `IceCreamBowl`, `Pizza`, `Salad`, `Sandwich`, `Soup`, `UtensilsCrossed`, `Wine`. DB'de string saklanır. Default: `UtensilsCrossed`.

**Gerekçe:** Closed-set seçim → UI grid sabit (6 kolon × 3 satır). Genişleme talebi ADR amendment ile gelir → silent kapsam büyümesi engellenir. Whitelist `packages/shared-types/src/menu/category-icons.ts` üzerinden zod enum + UI grid kaynağı (single source of truth).

**Reddedilen alternatif:** (i) Tüm lucide set'i (1500+ ikon) — UX overload, picker kullanılamaz. (ii) DB CHECK constraint ile whitelist — Karar 4'te (Migration 012) detaylı; rigid bulundu.

**Cross-ref:** ADR-006 §5.2 yeni kod (Karar 8 aşağıda), Migration 012.

##### Karar 3 — Kategori renk paleti (8 koordineli HEX)

**Karar:** Kategori `color` kolonu için kabul edilen palet (Tailwind 600 tonu):
`#dc2626` (red), `#ea580c` (orange), `#d97706` (amber), `#16a34a` (green), `#0891b2` (cyan), `#2563eb` (blue), `#7c3aed` (violet), `#db2777` (pink). DB'de `#RRGGBB` lowercase. **Default: `#ea580c` (orange-600)** — login ekranı amber→orange-500 brand gradient'ı ile uyum (Migration 014 micro-amend 2026-05-01). Önceki default `#16a34a` mevcut kayıtlarda Migration 014 UPDATE ile turuncuya taşındı; kullanıcı palette'den manuel seçtiği diğer 7 renk korundu. Free hex input UI'da YOK — picker bu 8 swatch'a kilitli.

**Gerekçe:** (a) AA kontrast garantisi — 600 tonu beyaz arka planda WCAG AA geçer (kontrast ≥ 4.5). (b) Uyumlu palet → ekran "tatil renkleri" olmaz. (c) Kategori kart aksent + ikon tinting + ürün chip tek renk değişkeni (single source of truth).

**Reddedilen alternatif:** (i) V3 11-renk paleti — kontrast tutarsız (bazı ton açık), uyumsuz. (ii) Free hex input — kullanıcı yanlış kontrast seçebilir, UX kötü.

**Cross-ref:** Migration 012 CHECK constraint, ADR-011 §"POS Color Tokens".

##### Karar 4 — V3 ölü UI elementlerinin port edilmemesi (kapsam kilidi)

**Karar:** V3'ten port edilen ekranlarda **anlamı belirsiz / işlevsiz** UI elementi (örn. `MenuSettingsPage` ürün kartındaki "0" badge — V3 koddan teyit edilemiyor, tıklanmıyor, kullanıcı gözleminde de işlev yok) **port edilmez**. Şüphe halinde: (i) v3 koddan teyit denenir → bulamazsan kullanıcıya sor → cevap yoksa atla, (ii) `docs/v3-reference/<page>-port-notes.md` altına "atlandı: <sebep>" satırı yazılır.

**Gerekçe:** Sessiz kapsam büyümesi yasağı (CLAUDE.md core directive 6). V3 zaten 8 yıllık birikim — her satırı port etmek = teknik borç port etmek.

**Reddedilen alternatif:** "Görsel paritesi 1:1" — modern revamp ilkesiyle çelişir, ölü UI dondurur.

**Cross-ref:** CLAUDE.md "Kapsam kilidi", `docs/v3-reference/`.

##### Karar 5 — Yazıcı atama UI Phase 3'e ertelenir (görsel iskelet korunur)

**Karar:** Phase 2 (Sprint 8c PR-D/E) Kategori drawer'ında "Yazıcı" dropdown **görsel olarak yer alır** (V3 paritesi koruma sinyali) ama: (a) **disabled**, (b) helper text `t('menu.category.printerPhase3Notice')` = "Yazıcı katmanı Phase 3'te aktif olacak", (c) form submit payload'ında YOK, (d) DB'ye kolon eklenmez. Phase 3'te ADR-004 finalize sonrası **ayrı migration + ayrı ADR amendment** ile aktive edilir.

**Gerekçe:** (a) ADR-004 print agent kararı henüz finalize değil → kolon adı/tipi belirsiz. (b) Disabled görsel ipucu kasiyere "buraya gelecek" sinyali verir → UX continuity. (c) Migration kirliliği önlenir (eklenip kullanılmayan kolon yasağı, ADR-003).

**Reddedilen alternatif:** (i) Tamamen gizle — Phase 3'te kullanıcı şaşırır. (ii) Şimdi `printer_id` kolonu ekle — ADR-004 finalize değil, premature schema lock.

**Cross-ref:** ADR-004 (print agent, Phase 3), Charter line 166-170 (Phase 3: Print Agent + ESC/POS + 3 yazıcı routing + CP857 Türkçe).

##### Karar 6 — Drawer pattern modal'ı geçer (form-rich CRUD için kanonik)

**Karar:** Form alanı ≥ 3 olan tüm CRUD ekranları (kategori oluştur/düzenle, ürün oluştur/düzenle, attribute group, vb.) **drawer pattern** kullanır — Sprint 8c PR-F2bc "Yeni Grup" drawer paritesi: sağdan kayan 480px panel, semi-opaque backdrop, ESC kapat, focus trap, tab ile içeride döner, body scroll lock. Modal pattern (centered dialog) sadece **destructive confirm** ve **kısa bilgilendirme** için.

**Gerekçe:** (a) Drawer mobile-friendly (sağdan slide → tablet/mobil web'de full-height), modal centered tablet'te küçük. (b) Form uzun olduğunda modal scroll → ESC kayboluyor, drawer'da header sticky. (c) PR-F2bc'de pattern kabul edildi → tek pattern tek mental model.

**Reddedilen alternatif:** Modal koru — pattern parçalanması, mobil web'de UX bozuluyor.

**Cross-ref:** ADR-011 §"Forms", Sprint 8c PR-F2bc commit `2a2c082`.

##### Karar 7 — Empty state ipucu zorunlu (blank state yasak)

**Karar:** Veri listesi gösterilen her panelde (kategori listesi, ürün grid, arama sonucu, attribute group, attribute) `data.length === 0` durumunda **anlamlı ipucu kartı** render edilir: ikon + bir cümle açıklama + birincil CTA (örn. "İlk kategoriyi ekleyin" → `+ Ekle` btn focus). Boş `<div>` veya sadece "Veri yok" yasak. ADR-011'e yeni alt bölüm §"Empty States" eklenir.

**Gerekçe:** (a) Kasiyer/müdür ilk kurulumda "ne yapacağım" diye duraksamaz. (b) Arama sonucu sıfırsa "filtreyi temizle" CTA'sı 1 click recovery. (c) HCI checklist madde 11 ("hata durumu kullanıcıya yön verir") empty state'i kapsar.

**Reddedilen alternatif:** Boş ekran — kasiyer 5 saniye duraksıyor, support çağrısı.

**Cross-ref:** `docs/hci/pos-checklist.md` §11, ADR-011 yeni §"Empty States".

##### Karar 8 — ADR-006 §5.2 yeni hata kodları

**Karar:** ADR-006 §5.2 error code registry'ye **iki yeni kod** eklenir (bu amendment ile §5.2'ye satır olarak işlendi):

| Kod | HTTP | Tetikleyici | Sprint |
|---|---|---|---|
| `MENU_CATEGORY_INVALID_ICON` | 400 | `POST/PATCH /menu/categories` — `icon` whitelist (Karar 2, 18 ikon) dışında. zod katmanında üretilir. | Sprint 8c |
| `MENU_CATEGORY_INVALID_COLOR` | 400 | `POST/PATCH /menu/categories` — `color` palet (Karar 3, 8 HEX) dışında veya HEX format ihlali. zod enum + DB CHECK çift savunma. | Sprint 8c |

**Gerekçe:** Generic `VALIDATION_ERROR` mevcut, ama UI'da farklı i18n mesajı + farklı recovery (ikon dışı vs renk dışı) gerekiyor. ADR-006 §5 prefix konvansiyonu (`MENU_CATEGORY_*`) izlenir.

**Reddedilen alternatif:** Generic `VALIDATION_ERROR` + `details.field` — UI tarafında switch zorlaşır, i18n key matrix bulanır.

**Cross-ref:** ADR-006 §5.2 (registry — bu amendment ile güncellendi), Migration 012 CHECK constraint (color), `packages/shared-types/src/menu/category.ts` zod enum (icon).

##### ADR-002 §6 amendment kontrolü

**Sonuç:** ADR-002 §6 amendment **GEREK YOK**. `menu.read` (tüm authenticated roller) + `menu.write` (admin-only) kapsamı kategori CRUD + ürün CRUD için yeterli. Yeni RBAC action ekleme yasak (ADR-002 §6 minimal action surface ilkesi).

##### Sonuçlar (toplu)

- (+) Cross-platform pixel tutarlılığı (lucide).
- (+) Kategori renk seçimi anlam kazanır (ikon tinting).
- (+) V3 ölü UI elementleri sessizce port edilmez.
- (+) Phase 3 print readiness sinyali korunur, schema kirletilmez.
- (+) Empty state UX rahatlığı + HCI §11 paritesi.
- (−) Lucide ikon set'i kullanıcının tanımadığı bazı yemekler için yetersiz olabilir → whitelist amendment ile genişletilir (closed-set kuralı).
- (−) Renk palet kilidi: kullanıcı brand rengi isterse v5.1 amendment.

##### Cross-ref (toplu)

- ADR-002 §6: amendment **GEREK YOK** (gerekçe yukarıda).
- ADR-003: Migration 012 idempotent forward-only.
- ADR-004: Phase 3 printer kolonu (Karar 5).
- ADR-006 §5.2: iki yeni kod (Karar 8 — bu amendment ile §5.2 tablosuna satır olarak işlendi).
- ADR-011 §"İkon Sistemi" + §"Forms" + yeni §"Empty States".
- CLAUDE.md core directive 6 (kapsam kilidi).

##### Amendment 2026-05-11 — PageHeader Standardı (Nielsen #4 tutarlılık)

**Bağlam:**
`apps/web/src/features/*` altındaki AppShell-içi feature sayfalarının başlık (`<h1>`) stilleri tutarsız — Nielsen heuristic #4 (Consistency and Standards) ihlali. İki ayrışmış pattern tespit edildi:

- **Admin pattern (8 sayfa)** — `grid grid-cols-[1fr_auto] items-center gap-4 pl-[74px] pr-6 mt-3 mb-[14px] min-h-[42px]` + büyük h1: `AdminPlaceholderPage`, `AttributeGroupsPage`, `DiningAreasPage`, `MenuDefinitionsPage`, `ProductEditorPage`, `SettingsPage`, `UsersPage`, `CustomersPage`, `CustomerDetailPage`
- **App pattern (3 sayfa)** — `border-b px-6 py-4 pl-16` + `text-xl|text-2xl`: `KdsPage` (ChefHat ikon + sağda refetch), `DashboardPage`, `ReportsPage` (Sprint 14 PR-5a, henüz unmerged)

Aynı uygulama içinde başlık yüksekliği, padding sistemi, border davranışı ve typography ölçeği sayfadan sayfaya değişiyor. Kullanıcı zihinsel modeli kırılıyor.

**Karar:**
Tüm AppShell-içi feature sayfalarının başlığı **tek component** üzerinden render edilir: `apps/web/src/components/layout/PageHeader.tsx`. Mevcut "admin pattern" tamamen kaldırılır. Yeni standart **KdsPage'in `border-b` + `text-xl font-bold` pattern'i** baz alır (daha temiz, hamburger butonu için sol pad doğru, görsel ayraç var).

**Props sözleşmesi:**

```tsx
interface PageHeaderProps {
  title: string;             // i18n KEY (zorunlu — CLAUDE.md core directive #4, hardcoded yasak)
  subtitle?: string;         // i18n KEY (opsiyonel, h1 altında küçük açıklama)
  icon?: LucideIcon;         // opsiyonel, h1 solunda (örn ChefHat)
  actions?: React.ReactNode; // sağ slot (örn refetch butonu, "Yeni ekle")
  backHref?: string;         // opsiyonel; geri butonu olan ekranlar için (CustomerDetailPage)
}
```

**Standart pattern (tek doğru render):**

- Header element: `<header className="border-b border-border bg-white px-6 py-4 pl-16">` (sol pad 64px hamburger butonu için)
- h1: `<h1 className="text-xl font-bold tracking-tight">` — **tek boyut, tüm sayfalar aynı**
- Subtitle: `<p className="text-sm text-slate-600 mt-0.5">`
- Actions: header'ın sağında `flex items-center gap-2` (icon-only butonlar için min 44px touch target — HCI checklist)
- Icon: h1'in solunda `h-6 w-6` + kategori rengi opsiyonel
- backHref varsa: solda `<ArrowLeft />` icon-button, h1'in önünde

**Migrasyon kapsamı (12 sayfa):**

`AdminPlaceholderPage`, `AttributeGroupsPage`, `DiningAreasPage`, `MenuDefinitionsPage`, `ProductEditorPage`, `SettingsPage`, `UsersPage`, `CustomersPage`, `CustomerDetailPage`, `KdsPage`, `DashboardPage`, `ReportsPage`.

`OrderScreenPage` — tam ekran POS modu, sayfa header'ı yoksa kapsam dışı; implementer migrate öncesi dosyayı kontrol edecek.

**İstisnalar (PageHeader kullanmaz — gerekçeli):**

- `LoginPage` — AuthLayout altında, AppShell sözleşmesi dışında (`text-3xl font-bold` korunur)
- `ErrorBoundary` — global hata sayfası, AppShell render edilemediği durumda devreye girer (`text-2xl font-semibold` korunur)

**Alternatifler değerlendirildi ve reddedildi:**

1. **"Admin pattern'i baz al, app sayfalarını migrate et"** — Reddedildi: admin pattern'in `pl-[74px]` magic number'ı, `grid grid-cols-[1fr_auto]` karmaşıklığı, border yokluğu modern POS UI sözleşmesine uymuyor. Kdspage pattern'i daha temiz ve hamburger için doğru pad sağlıyor.
2. **"İki pattern'i koru, sadece h1 boyutunu eşitle"** — Reddedildi: yarım çözüm. Padding, border, layout farkları kullanıcı görsel deneyiminde halen kırılma yaratır. Tek component tek doğruluk kaynağı.
3. **"Tailwind variant ile pattern composition"** — Reddedildi: 12 sayfalık dar kapsam için ekstra soyutlama, props sözleşmesi netliğini düşürür. Tek dosya component yeterli.

**Sonuçlar:**

- (+) Nielsen #4 (Consistency and Standards) tek seferde çözülür — 12 sayfa aynı görsel sözleşme.
- (+) Yeni sayfa ekleme akışı 1 satır import + PageHeader kullanımına iner; copy-paste hatası imkânsız.
- (+) i18n key kullanımı zorunlu hale gelir (TS sözleşmesi ile garanti) — CLAUDE.md core directive #4 mekanik koruma kazanır.
- (+) HCI checklist 44px touch target sağ slot için merkezi yerden uygulanır.
- (−) 12 sayfanın migrasyonu tek implementer PR'ı (cerrahi değişiklik kuralı: her import + her h1 bloğu yer değiştirir). Test parity riski → DoD'da `text-2xl|text-[22px]|text-3xl.*<h1` grep'i sıfır match şartı.
- (−) Mevcut admin pattern'in `mt-3 mb-[14px]` vertical rhythm farkı kaybolur. Migrasyon sonrası tüm sayfalar `py-4` ile aynı dikey ritmi paylaşır — kabul edilebilir kayıp.

**DoD:**

- [ ] `PageHeader.tsx` unit test (TS happy path: title-only, title+icon, title+actions, title+subtitle+backHref kombinasyonu).
- [ ] `apps/web/src/features` altında `grep -rE 'text-2xl|text-\[22px\]|text-3xl' --include='*.tsx'` çıktısı yalnız `LoginPage` ve `ErrorBoundary` içerir; h1 tag'i için hiçbir feature sayfası match etmez.
- [ ] i18n key parity: tüm migrate edilen sayfaların title/subtitle key'leri `tr` ve `en` locale dosyalarında mevcut.
- [ ] `hci-reviewer` onayı (sol pad 64px + sağ actions 44px touch target doğrulaması).
- [ ] `turkish-ux-reviewer` onayı (Türkçe başlık tonalitesi, glossary uyumu).

**Kapsam kilidi:**

Bu amendment **yeni feature değil**, mevcut 12 sayfanın standardizasyonudur. Nielsen #4 ihlalini çözer. v5.0 MVP içinde — backlog'a ertelenmez. Yeni özellik (örn breadcrumb, tab navigation, search bar) bu amendment kapsamına eklenmez; gerekirse ayrı ADR amendment ile genişletilir.

**Cross-ref:**

- CLAUDE.md core directive #4 — Hardcoded string yasak, i18n key zorunlu.
- ADR-011 §"Component Library" — shadcn/ui pattern lock, custom layout component'leri `apps/web/src/components/layout/` altında.
- Nielsen Heuristic #4 — Consistency and Standards.
- `docs/hci/pos-checklist.md` — 44px touch target, sol pad hamburger.

##### Amendment 2026-05-12 — PageHeader Slot Extensions (HCI feedback addendum)

**Bağlam:** Amendment 2026-05-11 PR #141 olarak ADR-only, PR #142 olarak kod tarafı **paralel iki Claude oturumunda** yazıldı (lesson learned: tek brief, tek oturum). İki yaklaşım hafifçe ayrıldı; implementer (PR #142) v3 paritesi + hci-reviewer feedback altında 2-sütun pattern'i 3-slot'a genişletti. Bu amendment doküman-kod uyumsuzluğunu kapatır.

**Sorunlar (PR #142 sırasında ortaya çıkan):**

1. **Back navigation slot:** Amendment 2026-05-11 `backHref?: string` ile PageHeader'a otomatik back button çizdiriyordu. Mevcut sayfalarda back button **v3 paritesi gereği özel styling** taşıyor (`tables-action-btn` class, `var(--v3-surface-1)` background, `focus-visible:ring-orange-500/40`). Bunu `backHref` ile parametrize etmek mümkün değil — ReactNode slot daha esnek.
2. **Center primary CTA:** TablesListPage v3 paritesi 3-sütun grid (`sol: başlık+sayaç | orta: Paket button | sağ: Phone+Refresh`). 2-sütun `[title]...[actions]` pattern'inde Paket button sağ kümeye yığılıyordu — boş orta alan + sağa hizalanmış CTA HCI olarak sub-optimal.

**Karar — `PageHeaderProps` 3-slot genişletildi (geriye uyumlu):**

```ts
interface PageHeaderProps {
  title: string;
  subtitle?: string;
  icon?: LucideIcon;
  actions?: React.ReactNode;       // sağ slot (mevcut)
  startActions?: React.ReactNode;  // sol slot — back nav / leading control (YENİ)
  centerActions?: React.ReactNode; // orta slot — primary CTA (YENİ)
  backHref?: string;               // DEPRECATED — yeni sayfalar startActions kullanır
}
```

**Render sırası (left → right):**

```
[startActions]  [icon]  [title + subtitle]     [centerActions]     [actions]
└──────── sol grup (flex shrink) ────────┘    └─ flex-1 center ─┘ └─ shrink ─┘
```

- `centerActions` yoksa: empty div `flex-1` alır → title sola, actions sağa (Amendment 2026-05-11 davranışı korunur).
- `startActions` yoksa: back navigation YOK (sayfaya özel karar).
- `backHref` kullanımı **deprecate**: mevcut hiçbir sayfa kullanmıyor; gelecekte ADR-011 next major revision'da kaldırılabilir.

**Kullanım örnekleri:**

```tsx
// CustomerDetailPage (back manuel button, sol)
<PageHeader title={customer.fullName} startActions={<BackButton to="/customers" />} />

// TablesListPage (3-sütun v3 paritesi)
<PageHeader
  title={t('tables.title')}
  centerActions={<TakeawayButton />}
  actions={<><Summary /><PhoneIcon /><RefreshButton /></>}
/>

// Default (KdsPage, ReportsPage, SettingsPage save vs.)
<PageHeader title={t('kds.title')} icon={ChefHat} actions={<RefreshButton />} />
```

**HCI gerekçesi:**

- Back navigation **sol-üst** (platform convention: Gmail, Shopify admin) — `startActions` slot ile sağlanır
- Primary CTA **merkez** — Fitts kanunu: gözle takipte merkez kolay, sağa yapışık'tan iyi
- v3 paritesi korunur — kullanıcı eski POS'tan geçişte yer karışıklığı yaşamaz

**DoD addendum:**

- [x] PageHeader.tsx 3-slot render (PR #142 — `d4684ba` merged)
- [x] CustomerDetailPage + SettingsPage `startActions` kullanır (PR #142)
- [x] TablesListPage `centerActions={Paket}` kullanır (PR #142)
- [ ] `backHref` deprecated badge / JSDoc warning — sonraki cleanup PR'ında

**Lesson learned (paralel oturum):**

İki Claude oturumuna aynı brief verilirse:
- ADR amendment'ları farklı tasarlanır → merge sonrası doc-code drift
- Doğru pattern: **tek brief, tek oturum**. Paralel iş zorunluysa farklı görevler atanmalı.
- Bu memory'ye `feedback_parallel_claude_session_conflict.md` olarak eklenir.

**Cross-ref:**

- PR #141 (Amendment 2026-05-11 base) — paralel oturum
- PR #142 (`d4684ba`) — bu sohbet, kod migration + slot extensions
- hci-reviewer NEEDS_CHANGES feedback (PR #142 review) — back top-left platform convention
- v3 paritesi: `D:\dev\restoran-pos-v3\client\src\global.css:649` — page-header 3-sütun grid

##### Amendment 2026-07-05 — PageHeader dar-ekran sarma (chip task_341abb30 ailesi)

**Bağlam:** Session 82 canlı responsive denetimi — PageHeader tek-satır flex'i <768px'te bozuluyordu: geniş `actions` (`shrink-0`) + `centerActions` (`flex-1`), `min-w-0` başlık grubunu sıfıra eziyor. Repro: /tables "Masa|lar" taşan harfler Paket altında; /customers başlık 0px + "Excel'den İçe Aktar" viewport dışında kırpık.

**Karar — yalnız <`sm` (640px) sarma; ≥sm PİKSEL AYNI:**
- Header `flex-wrap sm:flex-nowrap`.
- Başlık grubu `basis-full sm:basis-auto` (<sm tam satır okunur; ≥sm content-width `flex:0 1 auto`, mevcut).
- `centerActions` div `sm:flex-1` (flex-1 yalnız ≥sm; <sm satırı yutmaz).
- `actions` grubu `basis-full flex-wrap justify-end sm:basis-auto sm:flex-nowrap sm:shrink-0` (<sm kendi satırında iç-sarma → dar butonlar alt alta, taşma yok).

Değişmez: başlık tipografisi (`text-xl font-bold tracking-tight`), `pl-16` hamburger payı, ≥sm 3-slot dağılımı. Tablet-first (charter: web = tezgah/tablet); telefon graceful-degradation. **Kabul edilen tradeoff:** <sm'de worst-case (başlık+subtitle+centerActions+çok-butonlu actions) 3-4 satıra çıkabilir — defect değil, yeniden flag'lenmez.

**Doğrulama:** canlı tarayıcı 375/768/1280 — /tables + /customers 375'te başlık tam okunur + sıfır yatay taşma (docScrollW==vw); 768/1280 layout değişmedi. hci-reviewer onayı. Cross-ref: #265 (sipariş ekranı responsive), branch `fix/page-header-responsive`.

<!-- ADR-011 Accepted (2026-04-29). Web UI tasarım kuralları — shadcn/ui + TanStack Query + Zustand + RHF/zod + RR v6 + react-i18next stack lock; feature-folders; auth flow access-memory + refresh-cookie; Socket.IO singleton + useSocketEvent hook; POS color tokens (light only, WCAG AA); Inter self-hosted; loading/empty/error/skeleton zorunlu pattern; HCI 44/48/56px; Sonner toast + ErrorBoundary; bundle <300KB; "Şifremi unuttum" Karar B (yönetici aracılı, Password Reset email akışı v5.1 backlog ADR-X). Implementer brief Görev 29 §15. Amendment 2026-05-01: Sprint 8c PR-D/E Menü Tanımları UI Revamp — 7 karar. Amendment 2026-05-11: PageHeader standardı (Nielsen #4) — tek component, 12 sayfa migrasyon, KdsPage pattern baz, admin pattern reddedildi. Amendment 2026-05-12: PageHeader slot extensions — startActions + centerActions slot'ları, backHref deprecate (paralel oturum doc-code drift fix). Amendment 2026-07-05: PageHeader dar-ekran sarma (flex-wrap sm:flex-nowrap + basis-full başlık; ≥sm piksel-aynı; tablet-first responsive fix, chip task_341abb30 ailesi). -->

