import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { Label } from '../../components/ui/label';
import { getErrorMessage } from '../../lib/error';
import { errorCodeOf } from '../signup/api';
import { AUTH_LINK_CLASS, AUTH_PRIMARY_CLASS, SupportPhone } from './AccountLinkViews';
import { useLoginCode, useResendLoginCode } from './api';

/** ADR-062 K2.3 — the server refuses a third resend. */
const MAX_RESENDS = 2;

/** Pasted codes may carry spaces; anything but digits is dropped while typing. */
export function digitsOf(value: string): string {
  return value.replace(/\D/g, '').slice(0, 6);
}

interface LoginCodeStepProps {
  challenge: string;
  onSignedIn: () => void;
  /** Back to the password form; `expired` = the code can no longer be used. */
  onBack: (reason: 'cancelled' | 'expired') => void;
}

/** ADR-062 K2 — second step of the sign-in: the 6-digit code from the email. */
export function LoginCodeStep({ challenge, onSignedIn, onBack }: LoginCodeStepProps): JSX.Element {
  const { t } = useTranslation();
  const [code, setCode] = useState('');
  const [trustDevice, setTrustDevice] = useState(false);
  const [resends, setResends] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const verify = useLoginCode();
  const resend = useResendLoginCode();

  useEffect(() => {
    input.current?.focus();
  }, []);

  const leaveWhenExpired = (error: unknown): void => {
    if (errorCodeOf(error) === 'LOGIN_CHALLENGE_EXPIRED') onBack('expired');
  };

  const onSubmit = (event: FormEvent): void => {
    event.preventDefault();
    if (code.length !== 6) return;
    resend.reset();
    verify.mutate(
      { challenge, code, trustDevice },
      {
        onSuccess: onSignedIn,
        onError: (error) => {
          leaveWhenExpired(error);
          setCode('');
          input.current?.focus();
        },
      },
    );
  };

  const onResend = (): void => {
    verify.reset();
    resend.mutate(
      { challenge },
      {
        onSuccess: () => {
          setResends((count) => count + 1);
          setCode('');
          input.current?.focus();
        },
        onError: leaveWhenExpired,
      },
    );
  };

  const error = verify.error ?? resend.error;
  // K3 — no new code can come: say what now, not the general "cannot send email".
  // The server has already replaced the code, so the previous one is dead as well.
  const resendCode = errorCodeOf(resend.error);
  const stuck =
    resendCode === 'EMAIL_UNAVAILABLE' ? 'resendFailed' : resendCode === 'LOGIN_CODE_RATE_LIMITED' ? 'codeLimited' : null;

  return (
    <form onSubmit={onSubmit} noValidate className="space-y-5" data-testid="login-code-step">
      <div className="text-center">
        <h1 className="text-2xl font-bold tracking-tight text-foreground">{t('auth.loginCode.title')}</h1>
        <p className="mt-3 text-sm text-muted-foreground">{t('auth.loginCode.body')}</p>
      </div>
      <div className="space-y-2">
        <Label htmlFor="login-code">{t('auth.loginCode.label')}</Label>
        <Input
          id="login-code"
          ref={input}
          type="text"
          inputMode="numeric"
          autoComplete="one-time-code"
          value={code}
          onChange={(event) => setCode(digitsOf(event.target.value))}
          aria-invalid={error !== null}
          aria-describedby="login-code-status"
          className="h-14 text-center font-mono text-2xl tracking-[0.4em]"
        />
      </div>
      <div id="login-code-status" aria-live="polite">
        {error !== null && (
          <p className="text-sm text-destructive">
            {stuck !== null ? t(`auth.loginCode.${stuck}`) : getErrorMessage(error)}
          </p>
        )}
        {stuck !== null && <SupportPhone />}
        {error === null && resend.isSuccess && (
          <p className="text-sm text-muted-foreground">{t('auth.loginCode.resent')}</p>
        )}
      </div>
      <label className="flex min-h-11 cursor-pointer items-center gap-3 text-sm">
        <input
          type="checkbox"
          checked={trustDevice}
          onChange={(event) => setTrustDevice(event.target.checked)}
          className="h-5 w-5 accent-orange-600"
        />
        {t('auth.loginCode.trustDevice')}
      </label>
      <Button type="submit" disabled={code.length !== 6 || verify.isPending} className={AUTH_PRIMARY_CLASS}>
        {verify.isPending && <Loader2 aria-hidden="true" className="mr-2 h-4 w-4 animate-spin" />}
        {t('auth.login.submit')}
      </Button>
      <div className="flex flex-wrap items-center justify-between gap-x-4">
        <button type="button" onClick={() => onBack('cancelled')} className={AUTH_LINK_CLASS}>
          {t('auth.loginCode.back')}
        </button>
        {resends < MAX_RESENDS ? (
          <button
            type="button"
            onClick={onResend}
            disabled={resend.isPending || verify.isPending}
            className={`${AUTH_LINK_CLASS} disabled:opacity-50`}
          >
            {t('auth.loginCode.resend')}
          </button>
        ) : (
          <p className="text-sm text-muted-foreground">{t('auth.loginCode.noMoreResends')}</p>
        )}
      </div>
    </form>
  );
}
