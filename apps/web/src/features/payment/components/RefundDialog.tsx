import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';
import { isAxiosError } from 'axios';
import { toast } from 'sonner';
import { formatMoney, parsePriceInput } from '@restoran-pos/shared-domain';
import { RefundReasonSchema, type RefundReason } from '@restoran-pos/shared-types';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../../components/ui/dialog';
import { Button } from '../../../components/ui/button';
import { Input } from '../../../components/ui/input';
import { Label } from '../../../components/ui/label';
import { getErrorMessage } from '../../../lib/error';
import { OwnPasswordField } from '../../admin/users/components/OwnPasswordField';
import type { ClosedOrderSummary } from '../../dashboard/api/reports';
import { usePaymentsForOrder, useRefundPayment, type ApiPayment, type PaymentType } from '../api';

interface RefundDialogProps {
  /** null = closed. */
  order: ClosedOrderSummary | null;
  onOpenChange: (open: boolean) => void;
}

const remainingOf = (p: ApiPayment): number => p.amount_cents - (p.refunded_cents ?? 0);
const toInput = (cents: number): string => (cents / 100).toFixed(2).replace('.', ',');

/**
 * ADR-063 K9 — records a refund of a bill that can no longer be voided. Two steps:
 * what (payment, amount, way, reason), then a summary with the own password. The
 * program moves no money; a card refund is made on the card terminal.
 */
export function RefundDialog({ order, onOpenChange }: RefundDialogProps): JSX.Element {
  const [pending, setPending] = useState(false);
  return (
    <Dialog open={order !== null} onOpenChange={(open) => !pending && onOpenChange(open)}>
      <DialogContent>
        {/* Keyed: every bill starts with empty fields and its own idempotency key. */}
        {order !== null && (
          <RefundForm
            key={order.orderId}
            order={order}
            onPendingChange={setPending}
            onClose={() => onOpenChange(false)}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function RefundForm({
  order,
  onPendingChange,
  onClose,
}: {
  order: ClosedOrderSummary;
  onPendingChange: (pending: boolean) => void;
  onClose: () => void;
}): JSX.Element {
  const { t } = useTranslation();
  const ids = { payments: useId(), amount: useId(), way: useId(), reason: useId(), password: useId() };
  const paymentsQuery = usePaymentsForOrder(order.orderId);
  const refund = useRefundPayment();

  const [step, setStep] = useState<'details' | 'confirm'>('details');
  const [chosenId, setChosenId] = useState<string | null>(null);
  const [amountText, setAmountText] = useState<string | null>(null);
  const [chosenWay, setChosenWay] = useState<PaymentType | null>(null);
  const [reason, setReason] = useState<RefundReason | null>(null);
  const [password, setPassword] = useState('');
  const [touched, setTouched] = useState(false);
  /**
   * K4 — made when the window opens and KEPT while the outcome is unknown (lost
   * connection), even if the fields change: if the first request was written, the
   * second is refused instead of becoming another refund.
   */
  const idempotencyKey = useRef(crypto.randomUUID());
  const sending = useRef(false);

  const refundable = useMemo(
    () => (paymentsQuery.data ?? []).filter((p) => p.voided_at === null && remainingOf(p) > 0),
    [paymentsQuery.data],
  );
  const payment =
    refundable.find((p) => p.id === chosenId) ?? (refundable.length === 1 ? refundable[0] : undefined);
  const remaining = payment === undefined ? 0 : remainingOf(payment);
  const amountInput = amountText ?? (payment === undefined ? '' : toInput(remaining));
  const amountCents = parsePriceInput(amountInput);
  const amountOk = amountCents !== null && amountCents > 0 && amountCents <= remaining;
  const way = chosenWay ?? payment?.payment_type ?? null;
  const ready = payment !== undefined && amountOk && way !== null && reason !== null;

  useEffect(() => {
    onPendingChange(refund.isPending);
    // The form goes away right after success; the next window must be closable.
    return () => onPendingChange(false);
  }, [refund.isPending, onPendingChange]);

  const identity =
    order.tableCode !== null
      ? order.tableDisplayNo !== null
        ? t('tables.tableLabel', { number: order.tableDisplayNo })
        : order.tableCode
      : (order.customerName ?? t('payment.refund.noTable'));

  const choosePayment = (id: string): void => {
    setChosenId(id);
    // The amount and the way belong to the payment they were typed for.
    setAmountText(null);
    setChosenWay(null);
  };

  const submit = async (): Promise<void> => {
    setTouched(true);
    if (!ready || password === '' || sending.current) return;
    sending.current = true;
    try {
      await refund.mutateAsync({
        paymentId: payment.id,
        amountCents,
        refundType: way,
        reasonCode: reason,
        idempotencyKey: idempotencyKey.current,
        currentPassword: password,
      });
      toast.success(t('payment.refund.success', { amount: formatMoney(amountCents as never) }));
      onClose();
    } catch (err) {
      const code = isAxiosError(err)
        ? (err.response?.data as { error?: { code?: string } } | undefined)?.error?.code
        : undefined;
      setPassword('');
      setTouched(false);
      if (code === 'IDEMPOTENCY_KEY_REUSED') {
        // The earlier attempt WAS written. Show what is left; a further refund is a new one.
        idempotencyKey.current = crypto.randomUUID();
        setAmountText(null);
        setStep('details');
        void paymentsQuery.refetch();
        toast.error(t('payment.refund.alreadyWritten'));
      } else {
        if (code === 'REFUND_EXCEEDS_PAID') {
          setAmountText(null);
          setStep('details');
          void paymentsQuery.refetch();
        }
        toast.error(code === undefined ? t('payment.refund.unknownOutcome') : getErrorMessage(err));
      }
    } finally {
      sending.current = false;
    }
  };

  if (step === 'confirm' && ready) {
    return (
      <form
        className="grid gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <DialogHeader>
          <DialogTitle>{t('payment.refund.confirmTitle')}</DialogTitle>
          {/* The one sentence to check before the money is written down. */}
          <DialogDescription className="text-base font-semibold text-foreground">
            {t('payment.refund.summary', {
              date: new Date(order.paidAt).toLocaleDateString('tr-TR'),
              who: identity,
              amount: formatMoney(amountCents as never),
              way: t(`payment.refund.wayInSentence.${way}`),
            })}
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3 text-sm">
          <p>{t('payment.refund.finalNote')}</p>
          {way === 'card' && (
            <p className="rounded-md bg-amber-50 px-3 py-2 font-semibold text-amber-900">
              {t('payment.refund.cardNote')}
            </p>
          )}
          <OwnPasswordField
            id={ids.password}
            value={password}
            onChange={setPassword}
            touched={touched}
            disabled={refund.isPending}
            help={t('payment.refund.passwordHelp')}
          />
        </div>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            onClick={() => setStep('details')}
            disabled={refund.isPending}
          >
            {t('payment.refund.back')}
          </Button>
          <Button
            type="submit"
            disabled={refund.isPending}
            style={{ background: 'var(--v3-danger, #dc2626)', color: '#fff' }}
          >
            {refund.isPending && <Loader2 size={14} className="animate-spin" />}
            {t('payment.refund.save')}
          </Button>
        </DialogFooter>
      </form>
    );
  }

  return (
    <form
      className="grid gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (ready) setStep('confirm');
      }}
    >
      <DialogHeader>
        <DialogTitle>{t('payment.refund.title', { who: identity })}</DialogTitle>
        <DialogDescription>{t('payment.refund.body')}</DialogDescription>
      </DialogHeader>

      {paymentsQuery.isLoading ? (
        <div className="flex items-center justify-center py-6">
          <Loader2 size={18} className="animate-spin" />
        </div>
      ) : paymentsQuery.isError ? (
        <div className="flex items-center gap-3 py-3">
          <p className="text-sm text-destructive">{t('payment.void.dialog.loadFailed')}</p>
          <Button type="button" variant="outline" onClick={() => void paymentsQuery.refetch()}>
            {t('common.retry')}
          </Button>
        </div>
      ) : refundable.length === 0 ? (
        <p className="py-4 text-center text-sm text-muted-foreground">
          {t('payment.refund.nothingLeft')}
        </p>
      ) : (
        <div className="flex flex-col gap-4">
          {refundable.length > 1 && (
            <Choices
              labelId={ids.payments}
              label={t('payment.refund.whichPayment')}
              columns={1}
              value={payment?.id ?? null}
              onChange={choosePayment}
              options={refundable.map((p) => ({
                value: p.id,
                label: [
                  ...(p.payer_label !== null && p.payer_label !== '' ? [p.payer_label] : []),
                  t(`dashboard.paymentType.${p.payment_type}`),
                  formatMoney(remainingOf(p) as never),
                ].join(' · '),
              }))}
            />
          )}

          {payment !== undefined && (
            <>
              <div>
                <Label htmlFor={ids.amount} className="mb-1.5 block">
                  {t('payment.refund.amount')}
                </Label>
                <Input
                  id={ids.amount}
                  inputMode="decimal"
                  autoComplete="off"
                  value={amountInput}
                  onChange={(e) => setAmountText(e.target.value)}
                  aria-invalid={!amountOk}
                  aria-describedby={`${ids.amount}-help`}
                  className="tabular-nums"
                />
                <p
                  id={`${ids.amount}-help`}
                  role={amountOk ? undefined : 'alert'}
                  className={`mt-1 text-[12px] ${amountOk ? 'text-muted-foreground' : 'text-destructive'}`}
                >
                  {t(amountOk ? 'payment.refund.amountHelp' : 'payment.refund.amountInvalid', {
                    max: formatMoney(remaining as never),
                  })}
                </p>
              </div>

              <Choices
                labelId={ids.way}
                label={t('payment.refund.wayLabel')}
                columns={2}
                value={way}
                onChange={setChosenWay}
                options={(payment.payment_type === 'transfer'
                  ? (['cash', 'card', 'transfer'] as const)
                  : (['cash', 'card'] as const)
                ).map((w) => ({ value: w, label: t(`dashboard.paymentType.${w}`) }))}
              />

              <Choices
                labelId={ids.reason}
                label={t('payment.refund.reasonLabel')}
                columns={2}
                value={reason}
                onChange={setReason}
                options={RefundReasonSchema.options.map((r) => ({
                  value: r,
                  label: t(`reports.refundReason.${r}`),
                }))}
              />
            </>
          )}
        </div>
      )}

      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>
          {t('common.cancel')}
        </Button>
        <Button type="submit" disabled={!ready}>
          {t('payment.refund.next')}
        </Button>
      </DialogFooter>
    </form>
  );
}

/** Radio buttons in the look of `VoidPaymentDialog`. */
function Choices<T extends string>({
  labelId,
  label,
  columns,
  value,
  options,
  onChange,
}: {
  labelId: string;
  label: string;
  columns: 1 | 2;
  value: T | null;
  options: ReadonlyArray<{ value: T; label: string }>;
  onChange: (value: T) => void;
}): JSX.Element {
  return (
    <div className="flex flex-col gap-2">
      <span id={labelId} className="text-sm font-medium">
        {label}
      </span>
      <div
        role="radiogroup"
        aria-labelledby={labelId}
        className={`grid gap-2 ${columns === 2 ? 'grid-cols-2' : 'grid-cols-1'}`}
      >
        {options.map((o) => (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={value === o.value}
            onClick={() => onChange(o.value)}
            className={`inline-flex min-h-11 items-center justify-center rounded-lg border px-3 text-[13px] font-semibold ${
              value === o.value
                ? 'border-stone-900 bg-stone-900 text-white'
                : 'border-stone-200 bg-white text-foreground hover:bg-stone-50'
            }`}
          >
            {o.label}
          </button>
        ))}
      </div>
    </div>
  );
}
