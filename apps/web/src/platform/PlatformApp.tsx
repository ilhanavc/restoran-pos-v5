import { Component, useEffect, useState, type ReactNode } from 'react';
import { QueryClientProvider, useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import type { PlatformSessionResponse } from '@restoran-pos/shared-types';
import { ErrorState } from '../components/ErrorState';
import { LoadingSkeleton } from '../components/LoadingSkeleton';
import { getErrorMessage } from '../lib/error';
import { createPlatformQueryClient, getSession } from './api';
import { SetupScreen } from './SetupScreen';
import { takeSetupToken } from './setupToken';
import { SignInScreen } from './SignInScreen';
import { TenantsScreen, type UnsureBusinesses } from './TenantsScreen';

type View =
  | { readonly name: 'checking' }
  | { readonly name: 'signedOut'; readonly reason: 'ended' | 'left' | null }
  | { readonly name: 'signedIn'; readonly handle: string };

const NOTICE_KEY = { ended: 'error.PLATFORM_SESSION_INVALID', left: 'platform.signIn.signedOut' } as const;

/** ADR-065 — the platform admin page: set-up, sign-in, business list. One user, no router. */
export function PlatformApp({ initialSetupToken }: { initialSetupToken: string | null }): JSX.Element {
  const { t } = useTranslation();
  const [setupToken, setSetupToken] = useState(initialSetupToken);
  const [view, setView] = useState<View>({ name: 'checking' });
  const [client] = useState(() =>
    createPlatformQueryClient(() =>
      // On the first visit nobody was signed in, so nothing "ended".
      setView((now) => (now.name === 'signedOut' ? now : { name: 'signedOut', reason: now.name === 'signedIn' ? 'ended' : null })),
    ),
  );

  // A link opened in a tab that already shows this page changes only the fragment.
  useEffect(() => {
    const onHashChange = (): void => {
      const token = takeSetupToken();
      if (token !== null) setSetupToken(token);
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  // Outlives the session: whoever signs in again must still hear of a lost answer.
  const [unsure, setUnsure] = useState<UnsureBusinesses>(new Map());

  // Nothing else of the last session stays in memory.
  useEffect(() => {
    if (view.name === 'signedOut') client.clear();
  }, [view.name, client]);

  const onSession = (session: PlatformSessionResponse): void => setView({ name: 'signedIn', handle: session.handle });

  const screen = (): JSX.Element => {
    if (setupToken !== null) {
      return (
        <SetupScreen
          key={setupToken}
          token={setupToken}
          onLeave={() => {
            setSetupToken(null);
            // The session may still be alive (a dead link opened by a signed-in owner).
            setView({ name: 'checking' });
          }}
        />
      );
    }
    switch (view.name) {
      case 'checking':
        return <SessionCheck onSession={onSession} />;
      case 'signedOut':
        return <SignInScreen notice={view.reason === null ? null : t(NOTICE_KEY[view.reason])} unsure={unsure} onSignedIn={onSession} />;
      case 'signedIn':
        return (
          <TenantsScreen
            handle={view.handle}
            unsure={unsure}
            onAnswer={({ slug, name }, answer) =>
              setUnsure((now) => {
                const next = new Map(now);
                if (answer === 'lost') next.set(slug, name);
                else next.delete(slug);
                return next;
              })
            }
            onSignedOut={() => setView({ name: 'signedOut', reason: 'left' })}
          />
        );
    }
  };

  return (
    <CrashScreen fallback={<ErrorState description={t('common.errorBody')} onRetry={() => window.location.reload()} />}>
      <QueryClientProvider client={client}>{screen()}</QueryClientProvider>
    </CrashScreen>
  );
}

/** Asked once when the page opens, never again: each `/me` extends the session (K2). */
function SessionCheck({ onSession }: { onSession: (session: PlatformSessionResponse) => void }): JSX.Element {
  const { t } = useTranslation();
  const check = useQuery({ queryKey: ['me'], queryFn: getSession, gcTime: 0 });
  useEffect(() => {
    if (check.data !== undefined) onSession(check.data);
  }, [check.data, onSession]);
  if (!check.isError) return <LoadingSkeleton />;
  return (
    <ErrorState
      title={t('platform.openFailed')}
      description={getErrorMessage(check.error)}
      onRetry={() => void check.refetch()}
    />
  );
}

/** The restaurant's `ErrorBoundary` reports to Sentry, which this page does not have (K4.2). */
class CrashScreen extends Component<{ fallback: ReactNode; children: ReactNode }, { hasCrashed: boolean }> {
  override state = { hasCrashed: false };
  static getDerivedStateFromError(): { hasCrashed: boolean } {
    return { hasCrashed: true };
  }
  override render(): ReactNode {
    return this.state.hasCrashed ? this.props.fallback : this.props.children;
  }
}
