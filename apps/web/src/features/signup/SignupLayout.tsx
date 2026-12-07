import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { AuthLayout } from '../../components/layout/AuthLayout';

/** The login page's glass card inside `AuthLayout`, shared by every signup screen. */
export function SignupScreen({ children }: { children: ReactNode }): JSX.Element {
  return (
    <AuthLayout>
      <div className="rounded-2xl border border-white/60 bg-white/75 p-8 shadow-[0_20px_60px_-15px_rgba(180,83,9,0.20)] backdrop-blur-xl sm:p-10">
        {children}
      </div>
    </AuthLayout>
  );
}

/**
 * ADR-055 K9: the flag (or one of its preconditions) is off — the API answered
 * 404. From the verify page the wording says the emailed link still has time.
 */
export function SignupClosedView({ from = 'form' }: { from?: 'form' | 'verify' }): JSX.Element {
  const { t } = useTranslation();
  return (
    <SignupScreen>
      <div className="flex flex-col items-center text-center" data-testid="signup-closed">
        <h1 className="text-2xl font-bold tracking-tight text-foreground">
          {t('signup.closed.title')}
        </h1>
        <p className="mt-3 text-sm text-muted-foreground">
          {from === 'verify' ? t('signup.closed.verifyBody') : t('signup.closed.body')}
        </p>
      </div>
    </SignupScreen>
  );
}
