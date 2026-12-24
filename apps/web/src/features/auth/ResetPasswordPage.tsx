import { useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';
import { PasswordResetConfirmSchema } from '@restoran-pos/shared-types';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { Label } from '../../components/ui/label';
import { getErrorMessage } from '../../lib/error';
import { clearHash, readTokenFromHash } from '../../lib/linkFragment';
import { errorCodeOf } from '../signup/api';
import { SignupScreen as AuthCard } from '../signup/SignupLayout';
import { AUTH_LINK_CLASS, AUTH_PRIMARY_CLASS, GoToLoginButton, ResultView } from './AccountLinkViews';
import { usePasswordResetConfirm } from './accountLinkApi';

/**
 * ADR-061 K2.4 / K6 — `/sifre-yenile#<token>`: choose the new password. Opening
 * the page does not use the link up; only the button does.
 */
export default function ResetPasswordPage(): JSX.Element {
  const { t } = useTranslation();
  const [token] = useState(readTokenFromHash);
  const [password, setPassword] = useState('');
  const [repeat, setRepeat] = useState('');
  const [touched, setTouched] = useState(false);
  const confirm = usePasswordResetConfirm();

  useEffect(clearHash, []);

  const passwordValid = PasswordResetConfirmSchema.shape.newPassword.safeParse(password).success;
  const repeatValid = repeat === password;

  const onSubmit = (event: FormEvent): void => {
    event.preventDefault();
    setTouched(true);
    if (passwordValid && repeatValid) confirm.mutate({ token, newPassword: password });
  };

  if (confirm.isSuccess) {
    return (
      <AuthCard>
        <ResultView
          testId="reset-password-done"
          title={t('auth.resetPassword.success.title')}
          body={t('auth.resetPassword.success.body')}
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
          testId="reset-password-invalid"
          title={t('auth.accountLink.invalidTitle')}
          body={t('auth.resetPassword.invalidBody')}
        >
          <Link to="/sifremi-unuttum" className={AUTH_LINK_CLASS}>
            {t('auth.resetPassword.requestNew')}
          </Link>
          <Link to="/login" className={AUTH_LINK_CLASS}>
            {t('auth.forgotPassword.backToLogin')}
          </Link>
        </ResultView>
      </AuthCard>
    );
  }

  return (
    <AuthCard>
      <h1 className="text-center text-2xl font-bold tracking-tight text-foreground">
        {t('auth.resetPassword.title')}
      </h1>
      <form onSubmit={onSubmit} noValidate className="mt-6 space-y-5">
        <div className="space-y-2">
          <Label htmlFor="new-password">{t('auth.resetPassword.newPassword')}</Label>
          <Input
            id="new-password"
            type="password"
            autoComplete="new-password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            aria-invalid={touched && !passwordValid}
            aria-describedby="new-password-help"
            className="h-12"
          />
          <p
            id="new-password-help"
            className={`text-xs ${touched && !passwordValid ? 'text-destructive' : 'text-muted-foreground'}`}
            role={touched && !passwordValid ? 'alert' : undefined}
          >
            {t('admin.users.fields.passwordHelp')}
          </p>
        </div>
        <div className="space-y-2">
          <Label htmlFor="new-password-repeat">{t('auth.resetPassword.repeat')}</Label>
          <Input
            id="new-password-repeat"
            type="password"
            autoComplete="new-password"
            value={repeat}
            onChange={(event) => setRepeat(event.target.value)}
            aria-invalid={touched && !repeatValid}
            className="h-12"
          />
          {touched && !repeatValid && (
            <p className="text-xs text-destructive" role="alert">
              {t('auth.resetPassword.mismatch')}
            </p>
          )}
        </div>
        {confirm.isError && (
          <p role="alert" className="text-sm text-destructive">
            {getErrorMessage(confirm.error)}
          </p>
        )}
        <Button type="submit" disabled={confirm.isPending} className={AUTH_PRIMARY_CLASS}>
          {confirm.isPending && <Loader2 aria-hidden="true" className="mr-2 h-4 w-4 animate-spin" />}
          {t('auth.resetPassword.submit')}
        </Button>
      </form>
    </AuthCard>
  );
}
