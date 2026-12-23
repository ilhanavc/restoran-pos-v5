import type { ReactNode } from 'react';
import { Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useAuthBootstrap } from '../features/auth/api';

/**
 * Auth bootstrap kapısı — RouterProvider sarmalı.
 * Mount'ta cookie ile sessiz refresh dener; isReady olana kadar full-screen
 * loader göster (login'e flash YOK).
 */
export function AuthBootstrapGate({ children }: { children: ReactNode }) {
  const { isReady, isUnreachable, skip } = useAuthBootstrap();
  const { t } = useTranslation();

  // Pages that need no session (privacy, signup, legal texts) do not wait for one.
  const isPublicPage = /^\/(privacy|kayit)(\/|$)/.test(window.location.pathname);

  if (!isReady && !(isUnreachable && isPublicPage)) {
    return (
      <div
        className="flex min-h-screen flex-col items-center justify-center gap-4 p-6 text-center bg-gradient-to-br from-stone-50 via-white to-amber-50/40"
      >
        <Loader2 className="h-8 w-8 animate-spin text-amber-600" />
        <p
          role="status"
          aria-live="polite"
          className={isUnreachable ? 'max-w-sm text-sm text-stone-700' : 'sr-only'}
        >
          {t(isUnreachable ? 'auth.bootstrap.unreachable' : 'common.loading')}
        </p>
        {isUnreachable && (
          <button
            type="button"
            onClick={skip}
            className="inline-flex h-11 items-center rounded-md border border-stone-300 bg-white px-4 text-sm font-medium hover:bg-stone-50"
          >
            {t('auth.bootstrap.goToLogin')}
          </button>
        )}
      </div>
    );
  }

  return <>{children}</>;
}
