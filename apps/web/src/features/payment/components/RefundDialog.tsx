import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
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
import { usePaymentsForOrder, useRefundPayment, type ApiPayment } from '../api';

interface RefundDialogProps {
  /** null = closed. */
  order: ClosedOrderSummary | null;
  onOpenChange: (open: boolean) => void;
}

const remainingOf = (p: ApiPayment): number => p.amount_cents - (p.refunded_cents ?? 0);
/**
 * K4 — a refund whose answer never came may have been written. Its key is kept per
 * bill (also across closing the window and reloading the page) until the server has
 * answered; the next attempt then returns the first refund instead of adding one.
 */
const keySlot = (orderId: string): string => `refund-attempt:${orderId}`;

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
      <DialogContent className="max-h-[90vh] overflow-y-auto">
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
  const ids = { payments: useId(), amount: useId(), way: useId(), reason: useId(), password: useId(), summary: useId() };
  const paymentsQuery = usePaymentsForOrder(order.orderId);
  const refund = useRefundPayment();
  const queryClient = useQueryClient();

  const [step, setStep] = useState<'details' | 'confirm'>('details');
  const [chosenId, setChosenId] = useState<string | null>(null);
  const [amountText, setAmountText] = useState<string | null>(null);
  const [chosenWay, setChosenWay] = useState<ApiPayment['payment_type'] | null>(null);
  const [reason, setReason] = useState<RefundReason | null>(null);
  const [password, setPassword] = useState('');
  const [touched, setTouched] = useState(false);
  const [reasonMissing, setReasonMissing] = useState(false);
  const idempotencyKey = useRef(
    sessionStorage.getItem(keySlot(order.orderId)) ?? crypto.randomUUID(),
  );
  const sending = useRef(false);

  const active = useMemo(
    () => (paymentsQuery.data ?? []).filter((p) => p.voided_at === null),
    [paymentsQuery.data],
  );
  const refundable = active.filter((p) => remainingOf(p) > 0);
  /** On a split bill the payment is always chosen by hand, also when one is left. */
  const isSplit = active.length > 1;
  const payment = isSplit ? refundable.find((p) => p.id === chosenId) : refundable[0];
  const remaining = payment === undefined ? 0 : remainingOf(payment);
  const amountInput = amountText ?? (payment === undefined ? '' : toInput(remaining));
  const amountCents = parsePriceInput(amountInput);
  const amountOk = amountCents !== null && amountCents > 0 && amountCents <= remaining;
  // No choice for a platform payment: it goes back the way it came (ADR-067 K3). Money of the
  // door of a platform order may also come out of what the platform owes (Amd9).
  const paidAs = payment?.payment_type;
  const way = paidAs === 'platform' ? paidAs : (chosenWay ?? paidAs ?? null);
  const ready = payment !== undefined && amountOk && way !== null && reason !== null;
  const describe = (p: ApiPayment, cents: number): string =>
    [
      ...(p.payer_label !== null && p.payer_label !== '' ? [p.payer_label] : []),
      t(`dashboard.paymentType.${p.payment_type}`),
      formatMoney(cents as never),
    ].join(' · ');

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
    setReasonMissing(false);
    // The amount and the way belong to the payment they were typed for.
    setAmountText(null);
    setChosenWay(null);
  };

  const submit = async (): Promise<void> => {
    setTouched(true);
    if (!ready || password === '' || sending.current) return;
    sending.current = true;
    // Before the request: a reload while it runs must find the key again. A key left
    // over after a refusal does no harm, nothing was written with it.
    sessionStorage.setItem(keySlot(order.orderId), idempotencyKey.current);
    try {
      const { replay } = await refund.mutateAsync({
        paymentId: payment.id,
        amountCents,
        refundType: way,
        reasonCode: reason,
        idempotencyKey: idempotencyKey.current,
        currentPassword: password,
      });
      sessionStorage.removeItem(keySlot(order.orderId));
      toast.success(
        replay
          ? t('payment.refund.alreadyWritten')
          : t('payment.refund.success', { amount: formatMoney(amountCents as never) }),
      );
      onClose();
    } catch (err) {
      const code = isAxiosError(err)
        ? (err.response?.data as { error?: { code?: string } } | undefined)?.error?.code
        : undefined;
      setPassword('');
      setTouched(false);
      if (code === undefined || code === 'INTERNAL_ERROR') {
        // The key stays, even if the fields change: a written refund then refuses the second.
        void paymentsQuery.refetch();
        void queryClient.invalidateQueries({ queryKey: ['reports'] });
        toast.error(t('payment.refund.unknownOutcome'));
        return;
      }
      if (code === 'IDEMPOTENCY_KEY_REUSED') {
        // The earlier attempt WAS written. Show what is left; a further refund is a new one.
        sessionStorage.removeItem(keySlot(order.orderId));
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
        toast.error(getErrorMessage(err));
      }
    } finally {
      sending.current = false;
    }
  };

  if (step === 'confirm' && ready) {
    return (
      <form
        // Keyed: a clicked "Devam" must not live on as a focused "İadeyi Kaydet".
        key="confirm"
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
            <span id={ids.summary}>
              {t('payment.refund.summary', {
                date: new Date(order.paidAt).toLocaleDateString('tr-TR'),
                who: identity,
                amount: formatMoney(amountCents as never),
                way: t(`payment.refund.wayInSentence.${way}`),
              })}
            </span>
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3 text-sm">
          {isSplit && (
            <p>
              {t('payment.refund.fromPayment', { payment: describe(payment, payment.amount_cents) })}
            </p>
          )}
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
            help={t(way === 'platform' ? 'payment.refund.passwordHelpPlatform' : 'payment.refund.passwordHelp')}
            describedBy={ids.summary}
            autoFocus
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
      key="details"
      className="grid gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (!ready) {
          setReasonMissing(reason === null);
          return;
        }
        // From here on these are what the admin confirmed. If the balance shrinks in
        // the background, the amount no longer fits and this step comes back.
        setAmountText(amountInput);
        setChosenWay(way);
        setStep('confirm');
      }}
    >
      <DialogHeader>
        <DialogTitle className="pr-8 leading-snug">
          {t('payment.refund.title', { who: identity })}
        </DialogTitle>
        <DialogDescription>
          {t(paidAs === 'platform' ? 'payment.refund.bodyPlatform' : 'payment.refund.body')}
        </DialogDescription>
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
          {isSplit && (
            <Choices
              labelId={ids.payments}
              label={t('payment.refund.whichPayment')}
              columns={1}
              value={payment?.id ?? null}
              onChange={choosePayment}
              options={refundable.map((p) => ({
                value: p.id,
                label: describe(p, remainingOf(p)),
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

              {payment.payment_type === 'platform' ? (
                <p className="rounded-md bg-amber-50 px-3 py-2 text-sm font-semibold text-amber-900">
                  {t('payment.refund.platformNote')}
                </p>
              ) : (
                <Choices
                  labelId={ids.way}
                  label={t('payment.refund.wayLabel')}
                  columns={2}
                  value={way}
                  onChange={setChosenWay}
                  options={(order.fromPlatform
                    ? (['cash', 'card', 'platform'] as const)
                    : payment.payment_type === 'transfer'
                      ? (['cash', 'card', 'transfer'] as const)
                      : (['cash', 'card'] as const)
                  ).map((w) => ({
                    value: w,
                    label: t(w === 'platform' ? 'payment.refund.wayPlatform' : `dashboard.paymentType.${w}`),
                  }))}
                />
              )}

              {payment.payment_type !== 'platform' && way === 'platform' && (
                <p className="-mt-2 text-[12px] text-muted-foreground">{t('payment.refund.wayPlatformNote')}</p>
              )}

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
              {reasonMissing && reason === null && (
                <p role="alert" className="-mt-2 text-[12px] text-destructive">
                  {t('payment.refund.reasonMissing')}
                </p>
              )}
            </>
          )}
        </div>
      )}

      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>
          {t('common.cancel')}
        </Button>
        <Button type="submit" disabled={payment === undefined || !amountOk}>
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
