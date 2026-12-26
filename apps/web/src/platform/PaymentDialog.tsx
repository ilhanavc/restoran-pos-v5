import { useEffect, useState, type FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';
import { parsePriceInput } from '@restoran-pos/shared-domain';
import { Button } from '../components/ui/button';
import { ActionDialog, FailureNotice, Notice, type DialogOutcome } from './ActionDialog';
import { paymentPeriod, paymentWarnings, untilProblem, type ActionTenant, type PaymentWarning } from './actions';
import { getHistory, recordPayment } from './api';
import { daysBetween, istanbulDay } from './days';
import { formatAmount, formatLocalDate, formatLongDate } from './format';
import { Field } from './formParts';
import { useChange } from './useChange';

type FieldId = 'amount' | 'reference' | 'until';
type FieldErrors = Partial<Record<FieldId, string>>;

/** Where a refusal of the server belongs; other refusals stay on the summary. */
const FIELD_OF_CODE: Readonly<Record<string, FieldId>> = {
  PLATFORM_INVALID_AMOUNT: 'amount',
  PLATFORM_INVALID_REFERENCE: 'reference',
  PLATFORM_REFERENCE_IS_IBAN: 'reference',
  PLATFORM_REFERENCE_USED: 'reference',
  PLATFORM_INVALID_DATE: 'until',
  PLATFORM_PERIOD_IN_PAST: 'until',
  PLATFORM_PERIOD_TOO_FAR: 'until',
  PLATFORM_PERIOD_SHORTENED: 'until',
  PLATFORM_TRIAL_SHORTENED: 'until',
};

export interface DialogProps {
  tenant: ActionTenant;
  onClose: (outcome: DialogOutcome) => void;
  onStale: () => void;
}

const READING_MS = 600;

interface Payment {
  amountCents: number;
  reference: string;
  until: string;
}

/** ADR-065 K6.1 — "Ödeme alındı": the form, then a summary, because nothing can be undone here. */
export function PaymentDialog({ tenant, onClose, onStale }: DialogProps): JSX.Element {
  const { t } = useTranslation();
  const [today] = useState(() => istanbulDay(new Date()));
  const period = paymentPeriod(tenant, today);
  const [amount, setAmount] = useState('');
  const [reference, setReference] = useState('');
  const [until, setUntil] = useState(period.until);
  const [errors, setErrors] = useState<FieldErrors>({});
  /** What the summary shows and sends; null = the form is open. */
  const [payment, setPayment] = useState<Payment | null>(null);
  const change = useChange<Payment>({ tenant, send: recordPayment, onStale });
  const history = useQuery({ queryKey: ['history', tenant.id], queryFn: () => getHistory(tenant.id), gcTime: 0 });

  const backToForm = (fieldErrors: FieldErrors): void => {
    setErrors(fieldErrors);
    setPayment(null);
    change.clearFailure();
  };
  const confirm = (confirmed: Payment): void =>
    change.submit(confirmed, ({ code, message }) => {
      const field = FIELD_OF_CODE[code];
      if (field !== undefined) backToForm({ [field]: message });
    });
  // The first wrong field; the amount when "Geri dön" was pressed without an error.
  useEffect(() => {
    const first = (['amount', 'reference', 'until'] as const).find((id) => errors[id] !== undefined);
    document.getElementById(first ?? 'amount')?.focus();
  }, [errors]);
  // The summary puts this button where "Devam et" was: the second half of a double click
  // must not record a payment nobody has read. Counts from when the warnings are complete.
  const [isReadable, setReadable] = useState(false);
  useEffect(() => {
    if (payment === null || history.isPending) return;
    const timer = setTimeout(() => setReadable(true), READING_MS);
    return () => {
      clearTimeout(timer);
      setReadable(false);
    };
  }, [payment, history.isPending]);

  const onSubmit = (event: FormEvent): void => {
    event.preventDefault();
    const amountCents = parsePriceInput(amount);
    const found: FieldErrors = {};
    if (amountCents === null) found.amount = t('platform.payment.amountUnreadable');
    else if (amountCents === 0) found.amount = t('error.PLATFORM_INVALID_AMOUNT');
    if (reference.trim() === '') found.reference = t('platform.payment.referenceMissing');
    const problem = untilProblem(tenant, until, today);
    if (problem !== null) found.until = t(`error.${problem}`);
    setErrors(found);
    if (amountCents !== null && Object.keys(found).length === 0) {
      setPayment({ amountCents, reference: reference.trim(), until });
    }
  };

  const form = (
    <form onSubmit={onSubmit} noValidate className="space-y-5">
      <Field
        id="amount"
        label={t('platform.payment.amount')}
        type="text"
        inputMode="decimal"
        autoComplete="off"
        value={amount}
        onChange={setAmount}
        error={errors.amount ?? null}
        help={t('platform.payment.amountHelp')}
      />
      <Field
        id="reference"
        label={t('platform.payment.reference')}
        type="text"
        autoComplete="off"
        value={reference}
        onChange={setReference}
        error={errors.reference ?? null}
        help={t('platform.payment.referenceHelp')}
      />
      <Field
        id="until"
        label={t('platform.payment.until')}
        type="date"
        autoComplete="off"
        value={until}
        onChange={setUntil}
        error={errors.until ?? null}
        help={
          period.isRunning
            ? t('platform.payment.untilOnTop', { last: formatLocalDate(period.from), until: formatLocalDate(period.until) })
            : t('platform.payment.untilFromToday', { until: formatLocalDate(period.until) })
        }
      />
      <FailureNotice change={change} />
      <Button type="submit" className="h-11 w-full">
        {t('platform.payment.toSummary')}
      </Button>
    </form>
  );

  const summary = (): JSX.Element | null => {
    if (payment === null) return null;
    const addedDays = daysBetween(period.from, payment.until);
    const lira = t('platform.payment.lira', { amount: formatAmount(payment.amountCents) });
    const warnings = paymentWarnings(history.data ?? [], { ...payment, addedDays }, today);
    const textOf = (warning: PaymentWarning): string => {
      switch (warning.kind) {
        case 'recent':
          return t('platform.payment.warning.recent', { date: formatLocalDate(warning.day) });
        case 'long':
          return t('platform.payment.warning.long', { days: warning.days });
        case 'amount':
          return t('platform.payment.warning.amount', {
            amount: t('platform.payment.lira', { amount: formatAmount(warning.previousCents) }),
          });
      }
    };
    return (
      <div className="space-y-5">
        <dl className="space-y-3">
          <SummaryLine label={t('platform.payment.amount')} value={lira} />
          <SummaryLine label={t('platform.payment.reference')} value={payment.reference} />
          <SummaryLine
            label={t('platform.payment.openUntil')}
            value={t('platform.payment.openUntilValue', { date: formatLongDate(payment.until), days: addedDays })}
          />
        </dl>
        {warnings.map((warning) => (
          <Notice key={warning.kind}>{textOf(warning)}</Notice>
        ))}
        {!history.isSuccess && (
          <Notice>{t(history.isError ? 'platform.payment.warning.unchecked' : 'platform.payment.warning.checking')}</Notice>
        )}
        <p className="text-sm font-semibold">{t('platform.payment.irreversible')}</p>
        <FailureNotice change={change} />
        <div className="flex flex-col gap-2 sm:flex-row">
          {/* First focus: Enter must not record a payment by itself (K6.1). */}
          <Button autoFocus type="button" variant="outline" className="h-11" disabled={change.isPending} onClick={() => backToForm({})}>
            {t('platform.payment.back')}
          </Button>
          <Button type="button" className="h-11 sm:flex-1" disabled={change.isPending || !isReadable} onClick={() => confirm(payment)}>
            {change.isPending && <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />}
            {t('platform.payment.confirm', { amount: lira })}
          </Button>
        </div>
      </div>
    );
  };

  return (
    <ActionDialog
      title={t(payment === null ? 'platform.payment.title' : 'platform.payment.summaryTitle')}
      tenant={tenant}
      change={change}
      startsOnField
      onClose={onClose}
      onStale={onStale}
    >
      {summary() ?? form}
    </ActionDialog>
  );
}

function SummaryLine({ label, value }: { label: string; value: string }): JSX.Element {
  return (
    <div>
      <dt className="text-[13px] text-muted-foreground">{label}</dt>
      <dd className="break-words text-lg font-semibold">{value}</dd>
    </div>
  );
}
