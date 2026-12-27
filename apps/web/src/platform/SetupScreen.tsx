import { useRef, useState, type FormEvent } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { PlatformSetupCompleteRequestSchema, PlatformSetupStartRequestSchema } from '@restoran-pos/shared-types';
import { ErrorState } from '../components/ErrorState';
import { Button } from '../components/ui/button';
import { LoadingSkeleton } from '../components/LoadingSkeleton';
import { SignupScreen as AuthCard } from '../features/signup/SignupLayout';
import { getErrorMessage } from '../lib/error';
import { completeSetup, errorCodeOf, startSetup } from './api';
import { CodeField, Field, ResultCard, SubmitButton } from './formParts';
import { QrCode } from './QrCode';

/**
 * ADR-065 K1.3, K1.4 — set-up from the link. The server stores nothing before the
 * first code is right, so leaving the page leaves no half account.
 */
export function SetupScreen({ token, onLeave }: { token: string; onLeave: () => void }): JSX.Element {
  const { t } = useTranslation();
  const isTokenWellFormed = PlatformSetupStartRequestSchema.safeParse({ token }).success;
  const start = useQuery({
    queryKey: ['setup', token],
    queryFn: () => startSetup(token),
    enabled: isTokenWellFormed,
    gcTime: 0,
  });
  const complete = useMutation({ mutationFn: completeSetup });
  const [password, setPassword] = useState('');
  const [repeat, setRepeat] = useState('');
  const [code, setCode] = useState('');
  const [touched, setTouched] = useState(false);
  const codeInput = useRef<HTMLInputElement>(null);

  if (complete.isSuccess) {
    return (
      <AuthCard>
        <ResultCard
          title={t('platform.setup.doneTitle')}
          body={t('platform.setup.doneBody')}
          action={t('platform.setup.goToSignIn')}
          onAction={onLeave}
        />
      </AuthCard>
    );
  }

  const isLinkDead = [start.error, complete.error].some((error) => errorCodeOf(error) === 'PLATFORM_LINK_INVALID');
  if (!isTokenWellFormed || isLinkDead) {
    return (
      <AuthCard>
        <ResultCard
          title={t('platform.setup.invalidTitle')}
          body={t('error.PLATFORM_LINK_INVALID')}
          action={t('platform.setup.goToSignIn')}
          onAction={onLeave}
        />
      </AuthCard>
    );
  }
  if (start.isError) {
    return (
      <AuthCard>
        <ErrorState
          title={t('platform.setup.loadFailed')}
          description={getErrorMessage(start.error)}
          onRetry={() => void start.refetch()}
        />
      </AuthCard>
    );
  }
  if (start.isPending) return <LoadingSkeleton />;

  const { otpauthUri, secret, sealedSecret } = start.data;
  const { password: passwordRule, code: codeRule } = PlatformSetupCompleteRequestSchema.shape;
  const isPasswordValid = passwordRule.safeParse(password).success;
  const isRepeatValid = repeat === password;
  const isCodeValid = codeRule.safeParse(code).success;

  const onSubmit = (event: FormEvent): void => {
    event.preventDefault();
    setTouched(true);
    // On a phone the wrong field may be off-screen, above the QR code.
    const wrong = !isPasswordValid ? 'new-password' : !isRepeatValid ? 'new-password-repeat' : !isCodeValid ? 'code' : null;
    if (wrong !== null) document.getElementById(wrong)?.focus();
    if (wrong !== null || complete.isPending) return;
    complete.mutate(
      { token, password, code, sealedSecret },
      {
        onError: (error) => {
          setTouched(false);
          setCode('');
          codeInput.current?.focus();
          // The sealed secret is of no use any more: get a new one, the token is not in the address.
          if (errorCodeOf(error) === 'PLATFORM_SETUP_STALE') void start.refetch();
        },
      },
    );
  };

  const failure =
    complete.error === null
      ? null
      : errorCodeOf(complete.error) === 'PLATFORM_SETUP_STALE'
        ? t('platform.setup.renewed')
        : getErrorMessage(complete.error);

  return (
    <AuthCard>
      <h1 className="text-center text-2xl font-bold tracking-tight text-foreground">{t('platform.setup.title')}</h1>
      <p className="mt-2 text-center text-sm text-muted-foreground">{t('platform.setup.intro')}</p>
      <form onSubmit={onSubmit} noValidate className="mt-6 space-y-8">
        <section className="space-y-4">
          <h2 className="text-base font-semibold">{t('platform.setup.passwordStep')}</h2>
          <Field
            id="new-password"
            label={t('platform.setup.password')}
            type="password"
            autoComplete="new-password"
            value={password}
            onChange={setPassword}
            help={t('platform.setup.passwordHelp')}
            error={touched && !isPasswordValid ? t('platform.setup.passwordHelp') : null}
          />
          <Field
            id="new-password-repeat"
            label={t('platform.setup.repeat')}
            type="password"
            autoComplete="new-password"
            value={repeat}
            onChange={setRepeat}
            error={touched && !isRepeatValid ? t('auth.resetPassword.mismatch') : null}
          />
        </section>
        <section className="space-y-4">
          <h2 className="text-base font-semibold">{t('platform.setup.qrStep')}</h2>
          <p className="text-sm text-muted-foreground">{t('platform.setup.qrBody')}</p>
          {/* Nobody can scan the screen of the phone in their hand. */}
          <Button asChild variant="outline" className="h-11 w-full sm:hidden">
            <a href={otpauthUri}>{t('platform.setup.openApp')}</a>
          </Button>
          <QrCode content={otpauthUri} label={t('platform.setup.qrAlt')} />
          <p className="text-sm text-muted-foreground">
            {t('platform.setup.secretLabel')}
            <span data-testid="setup-secret" className="mt-1 block select-all break-words font-mono text-base text-foreground">
              {secret.replace(/(.{4})(?=.)/g, '$1 ')}
            </span>
          </p>
        </section>
        <section className="space-y-4">
          <h2 className="text-base font-semibold">{t('platform.setup.codeStep')}</h2>
          <CodeField
            value={code}
            onChange={setCode}
            inputRef={codeInput}
            error={touched && !isCodeValid ? t('platform.code.invalid') : null}
          />
          {failure !== null && (
            <p role="alert" className="text-sm text-destructive">
              {failure}
            </p>
          )}
          <SubmitButton isPending={complete.isPending || start.isFetching}>{t('platform.setup.submit')}</SubmitButton>
        </section>
      </form>
    </AuthCard>
  );
}
