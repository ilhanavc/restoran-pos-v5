import { useEffect, useRef, type ReactNode } from 'react';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, X } from 'lucide-react';
import type { PlatformChangeResponse } from '@restoran-pos/shared-types';
import { DialogTitle } from '../components/ui/dialog';
import { Button } from '../components/ui/button';
import type { ActionTenant } from './actions';
import { formatLongDate } from './format';
import type { ChangeFailure } from './useChange';

/**
 * Dialog of the platform page. The shared `DialogContent` brings Radix's overlay, whose
 * scroll lock is a `<style>` element that the page's CSP blocks (K4.2), and is at least
 * 400 px wide. Here the backdrop is a plain element and the lock a class.
 */
function Shell({
  title,
  tenant,
  isBusy,
  startsOnField,
  onClose,
  children,
}: {
  title: string;
  tenant: ActionTenant;
  isBusy: boolean;
  startsOnField: boolean;
  onClose: () => void;
  children: ReactNode;
}): JSX.Element {
  const { t } = useTranslation();
  // Read while rendering: the dialog has not taken the focus yet.
  const opener = useRef(document.activeElement);
  useEffect(() => {
    document.body.classList.add('overflow-hidden');
    return () => document.body.classList.remove('overflow-hidden');
  }, []);
  return (
    <DialogPrimitive.Root open onOpenChange={(isOpen) => (isOpen || isBusy ? undefined : onClose())}>
      <DialogPrimitive.Portal>
        <div className="fixed inset-0 z-50 flex overflow-y-auto bg-black/50 p-4">
          <DialogPrimitive.Content
            aria-describedby={undefined}
            // A click beside the dialog must not throw away what was typed.
            onInteractOutside={(event) => event.preventDefault()}
            onOpenAutoFocus={(event) => {
              if (startsOnField) return;
              event.preventDefault();
              if (event.currentTarget instanceof HTMLElement) event.currentTarget.focus();
            }}
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              if (opener.current instanceof HTMLElement) opener.current.focus();
            }}
            className="relative m-auto w-full max-w-md space-y-5 rounded-lg border border-border bg-white p-6 shadow-lg focus:outline-none"
          >
            <DialogTitle className="pr-10">{title}</DialogTitle>
            <div>
              <p className="break-words text-xl font-bold">{tenant.name}</p>
              <p className="break-all font-mono text-lg text-muted-foreground">{tenant.slug}</p>
            </div>
            {children}
            <DialogPrimitive.Close
              disabled={isBusy}
              aria-label={t('common.close')}
              className="absolute right-3 top-3 !mt-0 inline-flex h-11 w-11 items-center justify-center rounded-sm opacity-70 hover:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-500/40 disabled:opacity-30"
            >
              <X aria-hidden="true" className="h-4 w-4" />
            </DialogPrimitive.Close>
          </DialogPrimitive.Content>
        </div>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

/** `unsure`: an answer was lost and nobody knows yet whether something was written. */
export type DialogOutcome = 'recorded' | 'unsure' | 'cancelled';

interface ChangeState {
  isPending: boolean;
  failure: ChangeFailure | null;
  wasLost: boolean;
  result: PlatformChangeResponse | null;
}

interface ActionDialogProps {
  title: string;
  tenant: ActionTenant;
  change: ChangeState;
  /** Only where Enter in the first field writes nothing; else the dialog itself takes the focus. */
  startsOnField?: boolean;
  onClose: (outcome: DialogOutcome) => void;
  onStale: () => void;
  children: ReactNode;
}

/** The dialog with its two possible ends; `children` is everything before them. */
export function ActionDialog({
  title,
  tenant,
  change,
  startsOnField = false,
  onClose,
  onStale,
  children,
}: ActionDialogProps): JSX.Element {
  const { t } = useTranslation();
  const { result, failure } = change;
  const close = (): void => {
    const outcome = result !== null ? 'recorded' : change.wasLost ? 'unsure' : 'cancelled';
    if (outcome === 'unsure') onStale();
    onClose(outcome);
  };
  const end = (text: ReactNode): JSX.Element => (
    <>
      {text}
      {/* Focus: the button that was pressed is gone. */}
      <Button autoFocus type="button" onClick={close} className="h-11 w-full">
        {t('platform.change.done')}
      </Button>
    </>
  );

  let body = children;
  if (result !== null) {
    body = end(
      <div role="status" className="space-y-2 text-sm">
        <p className="text-base font-semibold">
          {t('platform.change.recorded', { date: formatLongDate(result.lastDay) })}
        </p>
        <p>{t(tenant.status === 'locked' ? 'platform.change.opensSoon' : 'platform.change.appliesSoon')}</p>
        {result.tenant === null && <p>{t('error.PLATFORM_TENANT_NOT_FOUND')}</p>}
      </div>,
    );
  } else if (failure?.kind === 'final') {
    body = end(<Notice>{failure.message}</Notice>);
  }
  return (
    <Shell
      title={result === null ? title : t('platform.change.recordedTitle')}
      tenant={tenant}
      isBusy={change.isPending}
      startsOnField={startsOnField}
      onClose={close}
    >
      {body}
    </Shell>
  );
}

/** Something to read before going on. */
export function Notice({ children }: { children: ReactNode }): JSX.Element {
  return (
    <p role="alert" className="flex gap-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900">
      <AlertTriangle aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
      <span>{children}</span>
    </p>
  );
}

/**
 * Stands above the buttons on every page of a dialog; a `final` failure is shown by
 * `ActionDialog`. A lost answer stays in view until one arrives, whatever is pressed.
 */
export function FailureNotice({ change }: { change: Pick<ChangeState, 'failure' | 'wasLost'> }): JSX.Element {
  const { t } = useTranslation();
  return (
    <>
      {change.wasLost && <Notice>{t('platform.change.lost')}</Notice>}
      {change.failure?.kind === 'refused' && <Notice>{change.failure.message}</Notice>}
    </>
  );
}
