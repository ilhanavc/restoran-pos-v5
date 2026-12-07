import { useEffect, useRef, useState } from 'react';
import { useForm, type UseFormRegisterReturn } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { useSearchParams } from 'react-router-dom';
import { useMutation } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { z } from 'zod';
import {
  ArrowRight,
  Eye,
  EyeOff,
  Loader2,
  Lock,
  Mail,
  MailCheck,
  Store,
  Ticket,
} from 'lucide-react';
import {
  LEGAL_DOCUMENTS,
  LEGAL_DOCUMENT_KINDS,
  SIGNUP_HONEYPOT_FIELD,
  SIGNUP_MIN_FILL_MS,
  SignupEmailSchema,
  SignupInviteCodeSchema,
  SignupPasswordSchema,
  SignupTenantNameSchema,
  type LegalDocumentKind,
  type SignupRequest,
} from '@restoran-pos/shared-types';
import { Input } from '../../components/ui/input';
import { Label } from '../../components/ui/label';
import { Button } from '../../components/ui/button';
import { getErrorMessage } from '../../lib/error';
import { LEGAL_TEXT_PATHS } from '../legal/legalPaths';
import { errorCodeOf, isSignupClosed, postSignup } from './api';
import { SignupClosedView, SignupScreen } from './SignupLayout';

/**
 * ADR-055 K1/K2 — `/kayit`, the self-service signup form (invite pilot).
 *
 * Client validation reuses the shared field schemas the API runs. The invite
 * code is required here even though the API schema keeps it optional: in the
 * invite mode a missing code is answered with the same silent `202`, so the
 * user would wait for an email that never comes (K9, pilot only).
 */
const SignupFormSchema = z.object({
  tenantName: SignupTenantNameSchema,
  email: SignupEmailSchema,
  password: SignupPasswordSchema,
  inviteCode: SignupInviteCodeSchema,
  // K2: both boxes start unchecked and must be ticked by the user.
  acceptTerms: z.boolean().refine((v) => v),
  acceptPrivacy: z.boolean().refine((v) => v),
  [SIGNUP_HONEYPOT_FIELD]: z.string(),
});
type SignupFormValues = z.infer<typeof SignupFormSchema>;

/** Signup body without the fill time, which is measured at each send. */
type SignupApplication = Omit<SignupRequest, 'elapsedMs'>;

/** Query parameter of the invite link (`/kayit?davet=<kod>`). */
export const INVITE_QUERY_PARAM = 'davet';

/**
 * Amd 2-3: a blocked address cannot be detected from the send response, so the
 * fallback is a contact note once the link has been re-sent this many times.
 */
export const MAX_RESENDS = 3;

/** ADR-057 K6.1: one item per kind, exactly the manifest's current version + digest. */
function currentConsents(): SignupRequest['consents'] {
  return LEGAL_DOCUMENT_KINDS.map((kind) => ({
    kind,
    version: LEGAL_DOCUMENTS[kind].version,
    sha256: LEGAL_DOCUMENTS[kind].sha256,
  }));
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

type View = { kind: 'form' } | { kind: 'sent'; email: string } | { kind: 'closed' };

export default function SignupPage(): JSX.Element {
  const { t } = useTranslation();
  const [searchParams, setSearchParams] = useSearchParams();
  const [initialInvite] = useState(() => searchParams.get(INVITE_QUERY_PARAM) ?? '');
  // K5.2: fill time is measured from the moment the form is first shown.
  const [shownAt] = useState(() => Date.now());
  const [view, setView] = useState<View>({ kind: 'form' });
  const [formError, setFormError] = useState<string | null>(null);
  const [showPassword, setShowPassword] = useState(false);
  /**
   * The last application (it carries the password) is kept only for "send
   * again": in a ref, not in React state or the mutation cache, and dropped on
   * unmount, on "fix the email" and once the resends are used up.
   */
  const lastApplication = useRef<SignupApplication | null>(null);

  // The invite code must not stay in the address bar / history once read.
  useEffect(() => {
    if (searchParams.has(INVITE_QUERY_PARAM)) setSearchParams({}, { replace: true });
    return () => {
      lastApplication.current = null;
    };
    // Mount-only: the code was captured in `initialInvite`.
  }, []);

  /**
   * K5.2: the API answers a form sent faster than `SIGNUP_MIN_FILL_MS` with a
   * silent `202` and no email. A human using autofill can be that fast, so the
   * page waits out the rest of the floor before sending instead of losing the
   * application. `elapsedMs` stays the real time since the form was shown.
   */
  const send = async (application: SignupApplication): Promise<void> => {
    const remaining = SIGNUP_MIN_FILL_MS - (Date.now() - shownAt);
    if (remaining > 0) await sleep(remaining);
    await postSignup({ ...application, elapsedMs: Date.now() - shownAt });
  };

  // gcTime 0 + reset when settled: the mutation cache must not keep the body
  // (password) — `reset` detaches the observer so the settled entry is collected.
  const signup = useMutation({ mutationFn: send, gcTime: 0 });

  const {
    register,
    handleSubmit,
    setError,
    setValue,
    formState: { errors },
  } = useForm<SignupFormValues>({
    resolver: zodResolver(SignupFormSchema),
    defaultValues: {
      tenantName: '',
      email: '',
      password: '',
      inviteCode: initialInvite,
      acceptTerms: false,
      acceptPrivacy: false,
      [SIGNUP_HONEYPOT_FIELD]: '',
    },
  });

  const onSubmit = handleSubmit((values) => {
    setFormError(null);
    const application: SignupApplication = {
      tenantName: values.tenantName,
      email: values.email,
      password: values.password,
      inviteCode: values.inviteCode,
      consents: currentConsents(),
      [SIGNUP_HONEYPOT_FIELD]: values[SIGNUP_HONEYPOT_FIELD],
    };
    signup.mutate(application, {
      onSettled: () => signup.reset(),
      onSuccess: () => {
        lastApplication.current = application;
        setView({ kind: 'sent', email: application.email });
      },
      onError: (err) => {
        if (isSignupClosed(err)) {
          setView({ kind: 'closed' });
        } else if (errorCodeOf(err) === 'SIGNUP_EMAIL_DISPOSABLE') {
          setError('email', { type: 'server', message: getErrorMessage(err) });
        } else {
          setFormError(getErrorMessage(err));
        }
      },
    });
  });

  if (view.kind === 'closed') return <SignupClosedView />;
  if (view.kind === 'sent') {
    return (
      <SignupSentView
        email={view.email}
        resend={() => {
          const application = lastApplication.current;
          return application === null ? Promise.resolve() : send(application);
        }}
        onExhausted={() => {
          lastApplication.current = null;
        }}
        onEditEmail={() => {
          lastApplication.current = null;
          setValue('password', '');
          setView({ kind: 'form' });
        }}
        onClosed={() => setView({ kind: 'closed' })}
      />
    );
  }

  const emailError = errors.email
    ? errors.email.type === 'server' && errors.email.message
      ? errors.email.message
      : t('signup.form.email.invalid')
    : undefined;

  return (
    <SignupScreen>
      <div className="mb-8 flex flex-col items-center text-center">
        {/* Product name, not the live restaurant's logo: other businesses sign up here. */}
        <p className="mb-3 text-sm font-semibold uppercase tracking-widest text-orange-700">
          {t('signup.form.brand')}
        </p>
        <h1 className="text-3xl font-bold tracking-tight text-foreground">
          {t('signup.form.title')}
        </h1>
        <p className="mt-2 text-sm text-muted-foreground">{t('signup.form.subtitle')}</p>
      </div>

      <form onSubmit={onSubmit} noValidate className="space-y-5">
        <TextField
          id="tenantName"
          icon={<Store aria-hidden="true" className={ICON_CLASS} />}
          label={t('signup.form.tenantName.label')}
          placeholder={t('signup.form.tenantName.placeholder')}
          autoComplete="organization"
          error={errors.tenantName ? t('signup.form.tenantName.invalid') : undefined}
          registration={register('tenantName')}
        />
        <TextField
          id="email"
          type="email"
          icon={<Mail aria-hidden="true" className={ICON_CLASS} />}
          label={t('signup.form.email.label')}
          placeholder={t('signup.form.email.placeholder')}
          autoComplete="email"
          error={emailError}
          registration={register('email')}
        />
        <TextField
          id="password"
          type={showPassword ? 'text' : 'password'}
          icon={<Lock aria-hidden="true" className={ICON_CLASS} />}
          label={t('signup.form.password.label')}
          placeholder={t('signup.form.password.placeholder')}
          autoComplete="new-password"
          hint={t('signup.form.password.hint')}
          error={errors.password ? t('signup.form.password.invalid') : undefined}
          registration={register('password')}
          trailing={
            <button
              type="button"
              onClick={() => setShowPassword((v) => !v)}
              aria-label={
                showPassword ? t('signup.form.password.hide') : t('signup.form.password.show')
              }
              aria-pressed={showPassword}
              aria-controls="password"
              className="absolute right-0.5 top-1/2 flex h-11 w-11 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-500/40"
            >
              {showPassword ? (
                <EyeOff aria-hidden="true" className="h-4 w-4" />
              ) : (
                <Eye aria-hidden="true" className="h-4 w-4" />
              )}
            </button>
          }
        />
        <TextField
          id="inviteCode"
          icon={<Ticket aria-hidden="true" className={ICON_CLASS} />}
          label={t('signup.form.inviteCode.label')}
          placeholder={t('signup.form.inviteCode.placeholder')}
          autoComplete="off"
          error={errors.inviteCode ? t('signup.form.inviteCode.required') : undefined}
          registration={register('inviteCode')}
        />

        <ConsentCheckbox
          kind="terms"
          label={t('signup.form.consent.terms')}
          linkText={t('signup.form.consent.readTerms')}
          newTabText={t('signup.form.consent.newTab')}
          error={errors.acceptTerms ? t('signup.form.consent.termsRequired') : undefined}
          registration={register('acceptTerms')}
        />
        <ConsentCheckbox
          kind="privacy_notice"
          label={t('signup.form.consent.privacy')}
          linkText={t('signup.form.consent.readPrivacy')}
          newTabText={t('signup.form.consent.newTab')}
          error={errors.acceptPrivacy ? t('signup.form.consent.privacyRequired') : undefined}
          registration={register('acceptPrivacy')}
        />

        {/*
          K5.2 honeypot: off-screen (not `display:none`, which some bots skip),
          out of the tab order and hidden from assistive tech — a human never
          fills it; a filled one is answered with the same silent 202.
        */}
        <div
          aria-hidden="true"
          className="absolute -left-[10000px] top-auto h-px w-px overflow-hidden"
        >
          <label htmlFor={SIGNUP_HONEYPOT_FIELD}>{t('signup.form.honeypot')}</label>
          <input
            id={SIGNUP_HONEYPOT_FIELD}
            type="text"
            tabIndex={-1}
            autoComplete="off"
            {...register(SIGNUP_HONEYPOT_FIELD)}
          />
        </div>

        {formError !== null && (
          <p role="alert" className="text-sm text-destructive">
            {formError}
          </p>
        )}

        <Button
          type="submit"
          disabled={signup.isPending}
          className="group h-12 w-full bg-gradient-to-r from-amber-500 to-orange-500 text-base font-semibold shadow-md shadow-amber-500/25 transition-all hover:from-amber-600 hover:to-orange-600 hover:shadow-lg hover:shadow-amber-500/30 disabled:from-amber-300 disabled:to-orange-300 disabled:shadow-none"
        >
          {signup.isPending ? (
            <>
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              {t('signup.form.submitting')}
            </>
          ) : (
            <>
              {t('signup.form.submit')}
              <ArrowRight className="ml-2 h-4 w-4 transition-transform group-hover:translate-x-1" />
            </>
          )}
        </Button>
      </form>
    </SignupScreen>
  );
}

const ICON_CLASS =
  'pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground';

/** Space-separated ids for `aria-describedby`, or `undefined` when there are none. */
function describedBy(...ids: Array<string | false>): string | undefined {
  const present = ids.filter((id): id is string => id !== false);
  return present.length > 0 ? present.join(' ') : undefined;
}

function TextField({
  id,
  type = 'text',
  icon,
  label,
  placeholder,
  autoComplete,
  hint,
  error,
  registration,
  trailing,
}: {
  id: string;
  type?: 'text' | 'email' | 'password';
  icon: React.ReactNode;
  label: string;
  placeholder: string;
  autoComplete: string;
  hint?: string;
  error: string | undefined;
  registration: UseFormRegisterReturn;
  trailing?: React.ReactNode;
}): JSX.Element {
  const hintId = `${id}-hint`;
  const errorId = `${id}-error`;
  return (
    <div className="space-y-2">
      <Label htmlFor={id} className="text-sm font-medium">
        {label}
      </Label>
      <div className="relative">
        {icon}
        <Input
          id={id}
          type={type}
          autoComplete={autoComplete}
          placeholder={placeholder}
          aria-invalid={error !== undefined ? 'true' : 'false'}
          aria-describedby={describedBy(hint !== undefined && hintId, error !== undefined && errorId)}
          className={`h-12 pl-10 transition-all focus-visible:ring-2 focus-visible:ring-orange-500/40 ${trailing !== undefined ? 'pr-12' : ''}`}
          {...registration}
        />
        {trailing}
      </div>
      {hint !== undefined && (
        <p id={hintId} className="text-xs text-muted-foreground">
          {hint}
        </p>
      )}
      {error !== undefined && (
        <p id={errorId} className="text-xs text-destructive" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

/**
 * ADR-055 K2: one separate, initially unchecked box per text. The link opens
 * the text in a new tab so the half-filled form is not lost.
 */
function ConsentCheckbox({
  kind,
  label,
  linkText,
  newTabText,
  error,
  registration,
}: {
  kind: LegalDocumentKind;
  label: string;
  linkText: string;
  newTabText: string;
  error: string | undefined;
  registration: UseFormRegisterReturn;
}): JSX.Element {
  const id = `consent-${kind}`;
  const errorId = `${id}-error`;
  return (
    <div className="space-y-1">
      <div className="flex flex-col items-start">
        <label
          htmlFor={id}
          className="flex min-h-11 cursor-pointer items-center gap-3 text-sm text-foreground"
        >
          <input
            id={id}
            type="checkbox"
            aria-invalid={error !== undefined ? 'true' : 'false'}
            aria-describedby={describedBy(error !== undefined && errorId)}
            className="h-5 w-5 shrink-0 cursor-pointer accent-orange-500"
            {...registration}
          />
          <span>{label}</span>
        </label>
        <a
          href={LEGAL_TEXT_PATHS[kind]}
          target="_blank"
          rel="noopener noreferrer"
          className="-mt-2 ml-7 inline-flex min-h-11 items-center rounded-sm px-1 text-sm font-medium text-orange-700 underline underline-offset-4 hover:text-orange-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-500/40"
        >
          {linkText}
          <span className="sr-only"> {newTabText}</span>
        </a>
      </div>
      {error !== undefined && (
        <p id={errorId} className="text-xs text-destructive" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

type ResendState = 'idle' | 'sending' | 'sent' | 'exhausted';

/**
 * K1.4: the one screen every accepted (or silently refused) application gets —
 * it never says whether the address already has an account; it only repeats
 * the address the user typed, so a typo can be fixed.
 * Amd 2-3: "send again" re-posts the same application (the newest link replaces
 * the older one, K1.5). Only a delivered re-send (`202`) counts; after
 * {@link MAX_RESENDS} of them — or the per-address limit (`429`) — it gives way
 * to a "contact the person who invited you" note.
 */
function SignupSentView({
  email,
  resend,
  onExhausted,
  onEditEmail,
  onClosed,
}: {
  email: string;
  resend: () => Promise<void>;
  onExhausted: () => void;
  onEditEmail: () => void;
  onClosed: () => void;
}): JSX.Element {
  const { t } = useTranslation();
  const [resends, setResends] = useState(0);
  const [state, setState] = useState<ResendState>('idle');
  const [error, setError] = useState<string | null>(null);
  // Same as the first send: no password left in the mutation cache.
  const mutation = useMutation({ mutationFn: resend, gcTime: 0 });

  const exhaust = (): void => {
    setState('exhausted');
    onExhausted();
  };

  const onResend = (): void => {
    setState('sending');
    setError(null);
    mutation.mutate(undefined, {
      onSettled: () => mutation.reset(),
      onSuccess: () => {
        const count = resends + 1;
        setResends(count);
        if (count >= MAX_RESENDS) exhaust();
        else setState('sent');
      },
      onError: (err) => {
        if (isSignupClosed(err)) {
          onClosed();
        } else if (errorCodeOf(err) === 'SIGNUP_RATE_LIMITED') {
          exhaust();
        } else {
          setError(getErrorMessage(err));
          setState('idle');
        }
      },
    });
  };

  return (
    <SignupScreen>
      <div className="flex flex-col items-center text-center" data-testid="signup-sent">
        <MailCheck aria-hidden="true" className="mb-4 h-12 w-12 text-orange-500" />
        <h1 className="text-2xl font-bold tracking-tight text-foreground">
          {t('signup.sent.title')}
        </h1>
        <p className="mt-3 text-sm text-foreground">{t('signup.sent.body')}</p>
        <p data-testid="signup-sent-to" className="mt-2 break-all text-sm font-medium text-foreground">
          {t('signup.sent.sentTo', { email })}
        </p>
        <p className="mt-2 text-sm text-muted-foreground">{t('signup.sent.spamHint')}</p>

        <div className="mt-6 w-full space-y-3" aria-live="polite">
          {state === 'exhausted' ? (
            <p
              role="status"
              className="rounded-md border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900"
            >
              {t('signup.sent.contactSupport')}
            </p>
          ) : (
            <>
              <Button
                type="button"
                variant="outline"
                disabled={state === 'sending'}
                onClick={onResend}
                className="h-11 w-full"
              >
                {state === 'sending' ? (
                  <>
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    {t('signup.sent.resending')}
                  </>
                ) : (
                  t('signup.sent.resend')
                )}
              </Button>
              {state === 'sent' && (
                <p role="status" className="text-sm text-muted-foreground">
                  {t('signup.sent.resent')}
                </p>
              )}
              {error !== null && (
                <p role="alert" className="text-sm text-destructive">
                  {error}
                </p>
              )}
            </>
          )}
          <Button
            type="button"
            variant="ghost"
            disabled={state === 'sending'}
            onClick={onEditEmail}
            className="h-11 w-full"
          >
            {t('signup.sent.editEmail')}
          </Button>
        </div>
      </div>
    </SignupScreen>
  );
}
