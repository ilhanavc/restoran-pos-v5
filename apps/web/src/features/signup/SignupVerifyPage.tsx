import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { ArrowRight, Copy, Loader2 } from 'lucide-react';
import { SignupVerifyRequestSchema } from '@restoran-pos/shared-types';
import { Button } from '../../components/ui/button';
import { getErrorMessage } from '../../lib/error';
import { errorCodeOf, isSignupClosed, postSignupVerify } from './api';
import { SignupClosedView, SignupScreen } from './SignupLayout';

type VerifyState =
  | { kind: 'verifying' }
  | { kind: 'success'; tenantSlug: string }
  | { kind: 'invalid' }
  | { kind: 'closed' }
  | { kind: 'error'; message: string };

/** ADR-055 K4.2: the token travels in the URL fragment (`/kayit/dogrula#<token>`), never the query. */
function readTokenFromHash(): string {
  return window.location.hash.replace(/^#/, '');
}

/** Drop the token from the address bar so a copied/bookmarked URL does not carry it. */
function clearHash(): void {
  if (window.location.hash !== '') {
    window.history.replaceState(window.history.state, '', window.location.pathname);
  }
}

/**
 * ADR-055 K1.2 — `/kayit/dogrula`: completes the signup with the emailed link.
 * Success shows the business code large (K2.1) and leads to the login page with
 * the code filled in; the link is single-use, so the call runs exactly once.
 */
export default function SignupVerifyPage(): JSX.Element {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [state, setState] = useState<VerifyState>({ kind: 'verifying' });
  const [token] = useState(readTokenFromHash);
  // StrictMode replays effects; a second POST would burn the single-use link.
  const started = useRef(false);

  const verify = (): void => {
    if (!SignupVerifyRequestSchema.safeParse({ token }).success) {
      setState({ kind: 'invalid' });
      return;
    }
    setState({ kind: 'verifying' });
    postSignupVerify(token).then(
      (res) => setState({ kind: 'success', tenantSlug: res.tenantSlug }),
      (err: unknown) => {
        if (isSignupClosed(err)) setState({ kind: 'closed' });
        else if (errorCodeOf(err) === 'SIGNUP_LINK_INVALID') setState({ kind: 'invalid' });
        else setState({ kind: 'error', message: getErrorMessage(err) });
      },
    );
  };

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    clearHash();
    verify();
    // Mount-only: the link is single-use.
  }, []);

  if (state.kind === 'closed') return <SignupClosedView from="verify" />;

  return (
    <SignupScreen>
      <div className="flex flex-col items-center text-center">
        {state.kind === 'verifying' && (
          <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />
            {t('signup.verify.verifying')}
          </p>
        )}

        {state.kind === 'success' && (
          <VerifySuccess
            tenantSlug={state.tenantSlug}
            onLogin={() => navigate('/login', { state: { tenantSlug: state.tenantSlug } })}
          />
        )}

        {state.kind === 'invalid' && (
          <div data-testid="signup-verify-invalid">
            <h1 className="text-2xl font-bold tracking-tight text-foreground">
              {t('signup.verify.invalid.title')}
            </h1>
            <p className="mt-3 text-sm text-muted-foreground">{t('signup.verify.invalid.body')}</p>
            {/* The welcome email carries the business code (`signup.welcome`), so a
                link reused after a completed signup leads to login, not a dead end. */}
            <div className="mt-6 flex flex-wrap justify-center gap-x-4">
              <Link to="/login" className={LINK_CLASS}>
                {t('signup.verify.invalid.login')}
              </Link>
              <Link to="/kayit" className={LINK_CLASS}>
                {t('signup.verify.invalid.backToSignup')}
              </Link>
            </div>
          </div>
        )}

        {state.kind === 'error' && (
          <div>
            <p role="alert" className="text-sm text-destructive">
              {state.message}
            </p>
            <Button type="button" variant="outline" onClick={verify} className="mt-6 h-11 w-full">
              {t('signup.verify.retry')}
            </Button>
          </div>
        )}
      </div>
    </SignupScreen>
  );
}

const LINK_CLASS =
  'inline-flex min-h-11 items-center rounded-sm px-2 text-sm font-medium text-orange-700 underline underline-offset-4 hover:text-orange-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-500/40';

function VerifySuccess({
  tenantSlug,
  onLogin,
}: {
  tenantSlug: string;
  onLogin: () => void;
}): JSX.Element {
  const { t } = useTranslation();
  const [copy, setCopy] = useState<'idle' | 'copied' | 'failed'>('idle');
  const heading = useRef<HTMLHeadingElement>(null);

  // Screen-reader and keyboard users land on the result, not on the old spinner spot.
  useEffect(() => {
    heading.current?.focus();
  }, []);

  /** `navigator.clipboard` is missing outside a secure context (plain http, old browsers). */
  const onCopy = (): void => {
    try {
      if (navigator.clipboard === undefined) throw new Error('clipboard unavailable');
      navigator.clipboard.writeText(tenantSlug).then(
        () => setCopy('copied'),
        () => setCopy('failed'),
      );
    } catch {
      setCopy('failed');
    }
  };

  return (
    <div className="w-full" data-testid="signup-verify-success">
      <h1
        ref={heading}
        tabIndex={-1}
        className="text-2xl font-bold tracking-tight text-foreground focus:outline-none"
      >
        {t('signup.verify.success.title')}
      </h1>
      <p className="mt-3 text-sm text-muted-foreground">{t('signup.verify.success.codeIntro')}</p>
      <p
        data-testid="signup-tenant-slug"
        className="mt-4 select-all break-all rounded-lg border border-amber-200 bg-amber-50 px-4 py-4 font-mono text-3xl font-bold text-foreground"
      >
        {tenantSlug}
      </p>
      <Button type="button" variant="outline" onClick={onCopy} className="mt-3 h-11 w-full">
        <Copy aria-hidden="true" className="mr-2 h-4 w-4" />
        {t('signup.verify.success.copy')}
      </Button>
      <p role="status" aria-live="polite" className="mt-2 min-h-5 text-sm text-muted-foreground">
        {copy === 'copied' && t('signup.verify.success.copied')}
        {copy === 'failed' && t('signup.verify.success.copyFailed')}
      </p>
      <p className="mt-2 text-sm text-muted-foreground">{t('signup.verify.success.codeHint')}</p>

      <Button
        type="button"
        onClick={onLogin}
        className="group mt-6 h-12 w-full bg-gradient-to-r from-amber-500 to-orange-500 text-base font-semibold shadow-md shadow-amber-500/25 transition-all hover:from-amber-600 hover:to-orange-600 hover:shadow-lg hover:shadow-amber-500/30"
      >
        {t('signup.verify.success.login')}
        <ArrowRight className="ml-2 h-4 w-4 transition-transform group-hover:translate-x-1" />
      </Button>

      <p className="mt-6 rounded-md border border-border/60 bg-muted/20 px-4 py-3 text-sm text-muted-foreground">
        {t('signup.verify.success.printerNote')}
      </p>
    </div>
  );
}
