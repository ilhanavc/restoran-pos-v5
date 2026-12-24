import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { getErrorMessage } from '../../lib/error';
import { clearHash, readTokenFromHash } from '../../lib/linkFragment';
import { errorCodeOf } from '../signup/api';
import { SignupScreen as AuthCard } from '../signup/SignupLayout';
import { AUTH_LINK_CLASS, AUTH_PRIMARY_CLASS, GoToLoginButton, ResultView } from './AccountLinkViews';
import { useEmailChangeConfirm } from './accountLinkApi';

/**
 * ADR-061 K3.4 — `/e-posta-onayla#<token>`. A button, not an automatic call: the
 * change signs the person out everywhere, so it happens when they say so.
 */
export default function ConfirmEmailPage(): JSX.Element {
  const { t } = useTranslation();
  const [token] = useState(readTokenFromHash);
  const confirm = useEmailChangeConfirm();

  useEffect(clearHash, []);

  if (confirm.isSuccess) {
    return (
      <AuthCard>
        <ResultView
          testId="confirm-email-done"
          title={t('auth.confirmEmail.success.title')}
          body={t('auth.confirmEmail.success.body')}
        >
          <GoToLoginButton tenantSlug={confirm.data.tenantSlug} />
        </ResultView>
      </AuthCard>
    );
  }

  if (token === '' || errorCodeOf(confirm.error) === 'ACCOUNT_LINK_INVALID') {
    return (
      <AuthCard>
        <ResultView
          testId="confirm-email-invalid"
          title={t('auth.accountLink.invalidTitle')}
          body={t('auth.confirmEmail.invalidBody')}
        >
          <Link to="/login" className={AUTH_LINK_CLASS}>
            {t('auth.forgotPassword.backToLogin')}
          </Link>
        </ResultView>
      </AuthCard>
    );
  }

  return (
    <AuthCard>
      <div className="flex flex-col items-center text-center">
        <h1 className="text-2xl font-bold tracking-tight text-foreground">{t('auth.confirmEmail.title')}</h1>
        <p className="mt-3 text-sm text-muted-foreground">{t('auth.confirmEmail.body')}</p>
        {confirm.isError && (
          <p role="alert" className="mt-4 text-sm text-destructive">
            {getErrorMessage(confirm.error)}
          </p>
        )}
        <Button
          type="button"
          disabled={confirm.isPending}
          onClick={() => confirm.mutate({ token })}
          className={`mt-6 ${AUTH_PRIMARY_CLASS}`}
        >
          {confirm.isPending && <Loader2 aria-hidden="true" className="mr-2 h-4 w-4 animate-spin" />}
          {t('auth.confirmEmail.submit')}
        </Button>
      </div>
    </AuthCard>
  );
}
