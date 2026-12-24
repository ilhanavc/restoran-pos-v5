import { useEffect, useRef, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Button } from '../../components/ui/button';
import { env } from '../../lib/env';
import { useAuthStore } from '../../store/auth';

export const AUTH_LINK_CLASS =
  'inline-flex min-h-11 items-center justify-center rounded-sm px-2 text-sm font-medium text-orange-700 underline underline-offset-4 hover:text-orange-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-500/40';
export const AUTH_PRIMARY_CLASS =
  'h-12 w-full bg-gradient-to-r from-amber-500 to-orange-500 text-base font-semibold shadow-md shadow-amber-500/25 transition-all hover:from-amber-600 hover:to-orange-600 disabled:from-amber-300 disabled:to-orange-300 disabled:shadow-none';

/** Heading + text; keyboard and screen-reader users land here when a step ends. */
export function ResultView({
  title,
  body,
  testId,
  children,
}: {
  title: string;
  body: string;
  testId: string;
  children: ReactNode;
}): JSX.Element {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus();
  }, []);
  return (
    <div className="flex flex-col items-center text-center" data-testid={testId}>
      <h1 ref={heading} tabIndex={-1} className="text-2xl font-bold tracking-tight text-foreground focus:outline-none">
        {title}
      </h1>
      <p className="mt-3 text-sm text-muted-foreground">{body}</p>
      <div className="mt-6 flex w-full flex-col items-center gap-2">{children}</div>
    </div>
  );
}

/**
 * Opens the login page with the business code filled in. The server has just
 * ended this person's sessions, so a session still open in this tab is dropped
 * first — otherwise `/login` would bounce to the old home screen.
 */
export function GoToLoginButton({ tenantSlug }: { tenantSlug: string }): JSX.Element {
  const { t } = useTranslation();
  const navigate = useNavigate();
  return (
    <Button
      type="button"
      className={AUTH_PRIMARY_CLASS}
      onClick={() => {
        useAuthStore.getState().clearAuth();
        navigate('/login', { state: { tenantSlug } });
      }}
    >
      {t('auth.login.submit')}
    </Button>
  );
}

/** Only when a number is configured (audit N-205: never a made-up one). */
export function SupportPhone(): JSX.Element | null {
  const { t } = useTranslation();
  const phone = env.VITE_SUPPORT_PHONE.trim();
  if (phone === '') return null;
  return (
    <p className="text-sm">
      <span className="text-muted-foreground">{t('auth.forgotPassword.phoneLabel')}: </span>
      <a href={`tel:${phone.replace(/\s+/g, '')}`} className={AUTH_LINK_CLASS}>
        {phone}
      </a>
    </p>
  );
}
