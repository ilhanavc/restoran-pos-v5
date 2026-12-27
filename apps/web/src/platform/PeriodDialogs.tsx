import { useState, type FormEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';
import { Button } from '../components/ui/button';
import { ActionDialog, FailureNotice, Notice } from './ActionDialog';
import { trialEndAfter, untilProblem } from './actions';
import { extendTrial, unlockTenant } from './api';
import { istanbulDay } from './days';
import { formatLocalDate } from './format';
import { Field } from './formParts';
import type { DialogProps } from './PaymentDialog';
import { periodOf } from './tenants';
import { useChange } from './useChange';
import { useReadingDelay } from './useReadingDelay';

const DEFAULT_DAYS = '7';

/** 1–30, or null; the limit is the server's (`PLATFORM_INVALID_DAYS`). */
function parseDays(text: string): number | null {
  const days = /^\d{1,2}$/.test(text.trim()) ? Number(text) : 0;
  return days >= 1 && days <= 30 ? days : null;
}

/** K6.1 — old and new end side by side; "—" while the input is not usable. */
function EndChange({ before, after }: { before: string | null; after: string | null }): JSX.Element {
  const { t } = useTranslation();
  const dateOf = (day: string | null): string => (day === null ? '—' : formatLocalDate(day));
  return (
    <dl className="grid grid-cols-2 gap-3 rounded-md border border-border p-3">
      <div>
        <dt className="text-[13px] text-muted-foreground">{t('platform.period.before')}</dt>
        <dd className="text-lg font-semibold tabular-nums">{dateOf(before)}</dd>
      </div>
      <div aria-live="polite">
        <dt className="text-[13px] text-muted-foreground">{t('platform.period.after')}</dt>
        <dd data-testid="new-end" className="text-lg font-semibold tabular-nums">
          {dateOf(after)}
        </dd>
      </div>
    </dl>
  );
}

function DaysField({ value, onChange, isWrong }: { value: string; onChange: (value: string) => void; isWrong: boolean }): JSX.Element {
  const { t } = useTranslation();
  return (
    <Field
      id="days"
      label={t('platform.period.days')}
      type="text"
      inputMode="numeric"
      autoComplete="off"
      value={value}
      onChange={onChange}
      error={isWrong ? t('error.PLATFORM_INVALID_DAYS') : null}
      help={t('platform.period.daysHelp')}
    />
  );
}

/**
 * The server counts from the day it is asked; the preview from the day shown here. When
 * midnight came in between, `confirm` shows the new end instead of sending.
 */
function usePreview(endOn: (today: string) => string | null): {
  after: string | null;
  isReadable: boolean;
  hasDayChanged: boolean;
  confirm: (send: () => void) => void;
} {
  const [today, setToday] = useState(() => istanbulDay(new Date()));
  const [hasDayChanged, setDayChanged] = useState(false);
  const after = endOn(today);
  return {
    after,
    isReadable: useReadingDelay(today),
    hasDayChanged,
    confirm: (send) => {
      const now = istanbulDay(new Date());
      const isOutdated = endOn(now) !== after;
      setDayChanged(isOutdated);
      if (isOutdated) setToday(now);
      else send();
    },
  };
}

function ConfirmButton({ isDisabled, isPending, children }: { isDisabled: boolean; isPending: boolean; children: ReactNode }): JSX.Element {
  return (
    <Button type="submit" className="h-11 w-full" disabled={isDisabled || isPending}>
      {isPending && <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />}
      {children}
    </Button>
  );
}

/** "Denemeyi uzat" — more trial days; also opens an account locked at the end of its trial. */
export function ExtendTrialDialog({ tenant, onClose, onStale, onAnswer }: DialogProps): JSX.Element {
  const { t } = useTranslation();
  const [text, setText] = useState(DEFAULT_DAYS);
  const change = useChange<{ days: number }>({ tenant, send: extendTrial, onStale, onAnswer });
  const days = parseDays(text);
  const preview = usePreview((today) => (days === null ? null : trialEndAfter(tenant, days, today)));
  const onSubmit = (event: FormEvent): void => {
    event.preventDefault();
    if (days === null) document.getElementById('days')?.focus();
    else preview.confirm(() => change.submit({ days }));
  };
  return (
    <ActionDialog title={t('platform.actions.extendTrial')} tenant={tenant} change={change} onClose={onClose} onStale={onStale}>
      <form onSubmit={onSubmit} noValidate className="space-y-5">
        <DaysField value={text} onChange={setText} isWrong={days === null} />
        <EndChange before={tenant.trialLastDay} after={preview.after} />
        {preview.hasDayChanged && <Notice>{t('platform.period.dayChanged')}</Notice>}
        <FailureNotice change={change} />
        <ConfirmButton isDisabled={!preview.isReadable} isPending={change.isPending}>
          {days === null ? t('platform.actions.extendTrial') : t('platform.period.confirmExtend', { days })}
        </ConfirmButton>
      </form>
    </ActionDialog>
  );
}

/** "Ödemesiz aç" — opens a locked account without a payment, as a trial or until a day. */
export function UnlockDialog({ tenant, onClose, onStale, onAnswer }: DialogProps): JSX.Element {
  const { t } = useTranslation();
  const [to, setTo] = useState<'trial' | 'active'>('trial');
  const [text, setText] = useState(DEFAULT_DAYS);
  const [until, setUntil] = useState('');
  const [touched, setTouched] = useState(false);
  const change = useChange<{ to: 'trial'; days: number } | { to: 'active'; until: string }>({ tenant, send: unlockTenant, onStale, onAnswer });
  const days = parseDays(text);
  const problem = untilProblem(tenant, until, istanbulDay(new Date()));
  const preview = usePreview((today) => {
    if (to === 'active') return untilProblem(tenant, until, today) === null ? until : null;
    return days === null ? null : trialEndAfter(tenant, days, today);
  });

  const onSubmit = (event: FormEvent): void => {
    event.preventDefault();
    setTouched(true);
    if (preview.after === null) document.getElementById(to === 'trial' ? 'days' : 'until')?.focus();
    else if (to === 'active') preview.confirm(() => change.submit({ to, until }));
    else if (days !== null) preview.confirm(() => change.submit({ to, days }));
  };
  return (
    <ActionDialog title={t('platform.actions.unlock')} tenant={tenant} change={change} onClose={onClose} onStale={onStale}>
      <form onSubmit={onSubmit} noValidate className="space-y-5">
        <p className="text-sm font-semibold">{t('platform.period.noPayment')}</p>
        <fieldset className="space-y-1">
          <legend className="text-sm font-medium">{t('platform.period.how')}</legend>
          {(['trial', 'active'] as const).map((choice) => (
            <label key={choice} className="flex min-h-11 cursor-pointer items-center gap-3 text-sm">
              <input
                type="radio"
                name="unlock-to"
                checked={to === choice}
                onChange={() => {
                  setTo(choice);
                  setTouched(false);
                }}
                className="h-5 w-5 accent-orange-600"
              />
              {t(`platform.period.to.${choice}`)}
            </label>
          ))}
        </fieldset>
        {to === 'trial' ? (
          <DaysField value={text} onChange={setText} isWrong={days === null} />
        ) : (
          <Field
            id="until"
            label={t('platform.payment.until')}
            type="date"
            autoComplete="off"
            value={until}
            onChange={setUntil}
            error={touched && problem !== null ? t(`error.${problem}`) : null}
          />
        )}
        <EndChange before={periodOf(tenant)?.lastDay ?? null} after={preview.after} />
        {preview.hasDayChanged && <Notice>{t('platform.period.dayChanged')}</Notice>}
        <FailureNotice change={change} />
        <ConfirmButton isDisabled={!preview.isReadable} isPending={change.isPending}>{t('platform.period.confirmUnlock')}</ConfirmButton>
      </form>
    </ActionDialog>
  );
}
