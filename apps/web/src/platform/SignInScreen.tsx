import { useRef, useState, type FormEvent } from 'react';
import { useMutation } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { PlatformSignInRequestSchema, type PlatformSessionResponse } from '@restoran-pos/shared-types';
import favicon from '../../public/brand/favicon.svg';
import { SignupScreen as AuthCard } from '../features/signup/SignupLayout';
import { getErrorMessage } from '../lib/error';
import { signIn } from './api';
import { Notice } from './ActionDialog';
import { CodeField, Field, SubmitButton } from './formParts';
import type { UnsureBusinesses } from './TenantsScreen';

interface SignInScreenProps {
  /** Why the person is here again; null = first visit. */
  notice: string | null;
  /** Actions nobody knows the end of; the session ended before their answer came. */
  unsure: UnsureBusinesses;
  onSignedIn: (session: PlatformSessionResponse) => void;
}

/** ADR-065 K1.5 — e-mail, password and code in one request; one answer for every mistake. */
export function SignInScreen({ notice, unsure, onSignedIn }: SignInScreenProps): JSX.Element {
  const { t } = useTranslation();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [touched, setTouched] = useState(false);
  const codeInput = useRef<HTMLInputElement>(null);
  const attempt = useMutation({ mutationFn: signIn, onSuccess: onSignedIn });

  const rules = PlatformSignInRequestSchema.shape;
  const isEmailValid = rules.email.safeParse(email).success;
  const isPasswordValid = rules.password.safeParse(password).success;
  const isCodeValid = rules.code.safeParse(code).success;

  const onSubmit = (event: FormEvent): void => {
    event.preventDefault();
    setTouched(true);
    if (!isEmailValid || !isPasswordValid || !isCodeValid || attempt.isPending) return;
    attempt.mutate(
      { email, password, code },
      {
        onError: () => {
          // A code works once and only for seconds: ask for the next one, keep the rest.
          setTouched(false);
          setCode('');
          codeInput.current?.focus();
        },
      },
    );
  };

  return (
    <AuthCard>
      <div className="mb-8 flex flex-col items-center text-center">
        <img src={favicon} alt="" aria-hidden="true" className="mb-4 h-16 w-16 rounded-2xl shadow-md shadow-amber-500/20" />
        <h1 className="text-3xl font-bold tracking-tight text-foreground">{t('platform.title')}</h1>
        <p className="mt-2 text-sm text-muted-foreground">{t('platform.signIn.subtitle')}</p>
      </div>
      {notice !== null && !attempt.isError && (
        <div
          role="status"
          className="mb-5 rounded-md border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900"
        >
          {notice}
        </div>
      )}
      {[...unsure].map(([slug, name]) => (
        <div key={slug} className="mb-5">
          <Notice>{t('platform.change.checkAfterSignIn', { name, slug })}</Notice>
        </div>
      ))}
      <form onSubmit={onSubmit} noValidate className="space-y-5">
        <Field
          id="email"
          label={t('auth.login.email.label')}
          type="email"
          autoComplete="username"
          value={email}
          onChange={setEmail}
          error={touched && !isEmailValid ? t('auth.login.email.invalid') : null}
        />
        <Field
          id="password"
          label={t('auth.login.password.label')}
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={setPassword}
          error={touched && !isPasswordValid ? t('auth.login.password.required') : null}
        />
        <CodeField
          value={code}
          onChange={setCode}
          inputRef={codeInput}
          error={touched && !isCodeValid ? t('platform.code.invalid') : null}
          help={t('platform.signIn.codeHint')}
        />
        {attempt.isError && (
          <p role="alert" className="text-sm text-destructive">
            {getErrorMessage(attempt.error)}
          </p>
        )}
        <SubmitButton isPending={attempt.isPending}>{t('auth.login.submit')}</SubmitButton>
      </form>
    </AuthCard>
  );
}
