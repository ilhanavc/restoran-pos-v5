import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { Link, useLocation } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';
import {
  normalizeTenantSlug,
  PasswordResetRequestSchema,
  type PasswordResetRequest,
} from '@restoran-pos/shared-types';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { Label } from '../../components/ui/label';
import { env } from '../../lib/env';
import { getErrorMessage } from '../../lib/error';
import { SignupScreen as AuthCard } from '../signup/SignupLayout';
import { AUTH_LINK_CLASS, AUTH_PRIMARY_CLASS, ResultView } from './AccountLinkViews';
import { usePasswordResetRequest } from './accountLinkApi';
import { readStoredTenantSlug } from './tenantSlugStorage';

/**
 * What the login form already holds; `?isletme=` is for the mobile app (never the
 * email); last, the code this device remembers — a person who never types it does
 * not know that leaving it out means another business. A code cleared on the login
 * form stays cleared: both pages must point at the same business.
 */
function prefill(state: unknown, search: string): { email: string; tenantSlug: string } {
  const from = typeof state === 'object' && state !== null ? (state as Record<string, unknown>) : {};
  const text = (value: unknown): string => (typeof value === 'string' ? value : '');
  return {
    email: text(from['email']),
    tenantSlug:
      'tenantSlug' in from
        ? text(from['tenantSlug'])
        : (new URLSearchParams(search).get('isletme') ?? readStoredTenantSlug()),
  };
}

/** ADR-061 K6 — `/sifremi-unuttum`: business code + email → a link by email. */
export default function ForgotPasswordPage(): JSX.Element {
  const { t } = useTranslation();
  const location = useLocation();
  const [initial] = useState(() => prefill(location.state, location.search));
  const [sent, setSent] = useState(false);
  const request = usePasswordResetRequest();
  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<PasswordResetRequest>({
    resolver: zodResolver(PasswordResetRequestSchema),
    defaultValues: { email: initial.email, tenantSlug: initial.tenantSlug || undefined },
  });

  const onSubmit = handleSubmit((values) => {
    request.mutate(values, { onSuccess: () => setSent(true) });
  });

  if (sent) {
    return (
      <AuthCard>
        <ResultView
          testId="forgot-password-sent"
          title={t('auth.forgotPassword.sent.title')}
          body={t('auth.forgotPassword.sent.body')}
        >
          <p className="text-sm text-muted-foreground">{t('auth.forgotPassword.sent.notArrived')}</p>
          <Button type="button" variant="outline" className="mt-2 h-11 w-full" onClick={() => setSent(false)}>
            {t('auth.forgotPassword.sent.edit')}
          </Button>
          <Link to="/login" className={AUTH_LINK_CLASS}>
            {t('auth.forgotPassword.backToLogin')}
          </Link>
          <SupportPhone />
        </ResultView>
      </AuthCard>
    );
  }

  return (
    <AuthCard>
      <h1 className="text-center text-2xl font-bold tracking-tight text-foreground">
        {t('auth.forgotPassword.title')}
      </h1>
      <p className="mt-3 text-center text-sm text-muted-foreground">{t('auth.forgotPassword.body')}</p>
      <form onSubmit={onSubmit} noValidate className="mt-6 space-y-5">
        <div className="space-y-2">
          <Label htmlFor="forgot-slug">{t('auth.login.tenantSlug.label')}</Label>
          <Input
            id="forgot-slug"
            type="text"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            autoComplete="organization"
            placeholder={t('auth.login.tenantSlug.placeholder')}
            aria-invalid={errors.tenantSlug ? 'true' : 'false'}
            aria-describedby="forgot-slug-hint"
            className="h-12"
            {...register('tenantSlug', {
              // '' would fail the optional regex; same rule as the login form.
              setValueAs: (value: unknown) =>
                typeof value === 'string' && normalizeTenantSlug(value) !== '' ? normalizeTenantSlug(value) : undefined,
            })}
          />
          <p id="forgot-slug-hint" className="text-xs text-muted-foreground">
            {t('auth.forgotPassword.slugHint')}
          </p>
          {errors.tenantSlug && (
            <p className="text-xs text-destructive" role="alert">
              {t('auth.login.tenantSlug.invalid')}
            </p>
          )}
        </div>
        <div className="space-y-2">
          <Label htmlFor="forgot-email">{t('auth.login.email.label')}</Label>
          <Input
            id="forgot-email"
            type="email"
            autoComplete="username"
            placeholder={t('auth.login.email.placeholder')}
            aria-invalid={errors.email ? 'true' : 'false'}
            className="h-12"
            {...register('email')}
          />
          {errors.email && (
            <p className="text-xs text-destructive" role="alert">
              {t('auth.login.email.invalid')}
            </p>
          )}
        </div>
        {request.isError && (
          <p role="alert" className="text-sm text-destructive">
            {getErrorMessage(request.error)}
          </p>
        )}
        <Button type="submit" disabled={request.isPending} className={AUTH_PRIMARY_CLASS}>
          {request.isPending && <Loader2 aria-hidden="true" className="mr-2 h-4 w-4 animate-spin" />}
          {t('auth.forgotPassword.submit')}
        </Button>
      </form>
      <div className="mt-4 flex flex-col items-center text-sm">
        <Link to="/login" className={AUTH_LINK_CLASS}>
          {t('auth.forgotPassword.backToLogin')}
        </Link>
        <SupportPhone />
      </div>
    </AuthCard>
  );
}

/** Only when a number is configured (audit N-205: never a made-up one). */
function SupportPhone(): JSX.Element | null {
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
