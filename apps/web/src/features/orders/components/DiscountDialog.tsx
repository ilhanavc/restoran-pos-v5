import { useEffect, useId, useRef, useState, type FormEvent, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { isAxiosError } from 'axios';
import { toast, type ExternalToast } from 'sonner';
import { applyDiscount, formatMoney, type DiscountRule } from '@restoran-pos/shared-domain';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../../components/ui/dialog';
import { Button } from '../../../components/ui/button';
import { getErrorMessage } from '../../../lib/error';
import { CONFIRM_TOAST_MS } from '../../../lib/toast-duration';
import { centsToAmountInput } from '../../payment/lib/amount-input';
import { useSetOrderDiscount, type ApiOrder } from '../api';
import { savedTotals } from '../orderTotals';
import { discountProblem, parseDiscountInput } from '../lib/discount-input';

const QUICK_PERCENTS = [5, 10, 15, 20] as const;

function savedRule(order: ApiOrder): DiscountRule | null {
  if (order.discount_type == null || order.discount_value == null) return null;
  return { type: order.discount_type, value: order.discount_value };
}

function sameRule(a: DiscountRule | null, b: DiscountRule | null): boolean {
  return a?.type === b?.type && a?.value === b?.value;
}

/** Opens the discount window; shows "İndirim yap", or "Değiştir" when there is one. */
export function DiscountButton({
  order,
  disabledReason,
  onClick,
}: {
  order: ApiOrder | undefined;
  /** Set → the button is shown but closed, and says why. */
  disabledReason?: string | null;
  onClick: () => void;
}) {
  const { t } = useTranslation();
  const hasRule = order !== undefined && savedRule(order) !== null;
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabledReason != null}
      title={disabledReason ?? undefined}
      aria-label={hasRule ? t('order.discount.changeTitle') : undefined}
      // The chip stays small; the ::after makes the clickable area 44 px high.
      className="relative rounded-md px-2.5 py-1 text-[13px] font-bold transition-opacity after:absolute after:-inset-x-1 after:-inset-y-2 after:content-[''] hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-500/40 disabled:cursor-not-allowed disabled:opacity-50"
      style={{ background: 'var(--v3-purple-bg, #EEEAFE)', color: '#5B3FD6' }}
    >
      {hasRule ? t('order.discount.change') : t('order.discount.give')}
    </button>
  );
}

interface DiscountDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The saved order, as the server returned it. */
  order: ApiOrder | undefined;
  /** Taken for this order so far, voided payments out. */
  paidCents: number;
  /** Where the "done" message goes; the order screen moves it on a narrow screen. */
  toastOptions?: ExternalToast;
}

/**
 * ADR-064 K9 — discount on the whole bill, percent or ₺. The caller shows it to
 * managers and cashiers only and keeps it closed while there are unsaved changes.
 */
export function DiscountDialog({
  open,
  onOpenChange,
  order,
  paidCents,
  toastOptions = { duration: CONFIRM_TOAST_MS },
}: DiscountDialogProps) {
  const { t } = useTranslation();
  const setDiscount = useSetOrderDiscount();
  const inputRef = useRef<HTMLInputElement>(null);
  if (order === undefined) return null;

  return (
    <Dialog open={open} onOpenChange={(v) => !setDiscount.isPending && onOpenChange(v)}>
      <DialogContent
        // The base window is at least 400 px wide and never scrolls: too much for a phone.
        className="max-h-[90vh] min-w-0 max-w-md overflow-y-auto"
        // Typing replaces the discount that is there: "10" → "5", not "105".
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          inputRef.current?.focus();
          inputRef.current?.select();
        }}
      >
        <DialogHeader>
          <DialogTitle>
            {t(savedRule(order) === null ? 'order.discount.giveTitle' : 'order.discount.changeTitle')}
          </DialogTitle>
          <DialogDescription>{t('order.discount.description')}</DialogDescription>
        </DialogHeader>
        <DiscountForm
          order={order}
          paidCents={paidCents}
          setDiscount={setDiscount}
          inputRef={inputRef}
          onClose={() => onOpenChange(false)}
          toastOptions={toastOptions}
        />
      </DialogContent>
    </Dialog>
  );
}

/**
 * Mounted each time the window opens: it starts from the discount the bill has then, and a
 * refresh in the background does not wipe what is being typed.
 */
function DiscountForm({
  order,
  paidCents,
  setDiscount,
  inputRef,
  onClose,
  toastOptions,
}: {
  order: ApiOrder;
  paidCents: number;
  setDiscount: ReturnType<typeof useSetOrderDiscount>;
  inputRef: RefObject<HTMLInputElement>;
  onClose: () => void;
  toastOptions: ExternalToast;
}) {
  const { t } = useTranslation();
  const messageId = useId();
  const [type, setType] = useState<DiscountRule['type']>(() => savedRule(order)?.type ?? 'percent');
  const [input, setInput] = useState(() => {
    const rule = savedRule(order);
    if (rule === null) return '';
    return rule.type === 'percent' ? String(rule.value) : centsToAmountInput(rule.value);
  });
  const [failure, setFailure] = useState<{ text: string; sent: DiscountRule | null } | null>(null);

  const current = savedRule(order);
  const { subtotalCents } = savedTotals(order);
  const currentDiscountCents = order.discount_cents ?? 0;

  const parsed = parseDiscountInput(type, input);
  const rule: DiscountRule | null = typeof parsed === 'number' ? { type, value: parsed } : null;
  const problem =
    rule === null
      ? null
      : discountProblem({ rule, subtotalCents, currentDiscountCents, paidCents });
  const unchanged = rule !== null && sameRule(current, rule);
  const preview = rule !== null && problem === null ? applyDiscount(subtotalCents, rule) : null;

  // Nothing usable typed: the bill as it is now, so the three lines always add up.
  const shown = preview === null ? current : rule;
  const shownCents = preview === null ? currentDiscountCents : preview.discountCents;

  const message =
    failure?.text ??
    (parsed === 'invalid'
      ? t(`order.discount.invalid.${type}`)
      : problem !== null
        ? t(`order.discount.problem.${problem}`)
        : null);

  const isPending = setDiscount.isPending;
  const canApply = preview !== null && !unchanged && !isPending;

  const finish = (discount: DiscountRule | null): void => {
    // The form lives on while the window fades out: say it once.
    setFailure(null);
    onClose();
    toast.success(
      t(discount === null ? 'order.discount.removed' : 'order.discount.saved'),
      toastOptions,
    );
  };

  // The answer was lost but the server had written it: the bill, read again, already is
  // what was asked for. Without this the error would stay next to a done discount, and
  // after a removal one press would put the discount back.
  const writtenAnyway = failure !== null && sameRule(current, failure.sent);
  useEffect(() => {
    if (writtenAnyway) finish(failure.sent);
  });

  const send = (discount: DiscountRule | null): void => {
    setFailure(null);
    setDiscount.mutate(
      // The total this window shows: if the bill has changed, nothing is written.
      { orderId: order.id, discount, expectedTotalCents: order.total_cents },
      {
        onSuccess: () => finish(discount),
        onError: (err) => {
          const code = isAxiosError(err)
            ? (err.response?.data as { error?: { code?: string } } | undefined)?.error?.code
            : undefined;
          setFailure({
            text: t(`order.discount.errors.${code ?? '_'}`, { defaultValue: getErrorMessage(err) }),
            sent: discount,
          });
        },
      },
    );
  };

  const handleSubmit = (e: FormEvent): void => {
    e.preventDefault();
    // In the payment window this form is a React child of it: keep the submit here.
    e.stopPropagation();
    if (canApply && rule !== null) send(rule);
  };

  const edit = (value: string): void => {
    setFailure(null);
    setInput(value);
  };

  return (
    <form onSubmit={handleSubmit} className="grid min-w-0 gap-3">
      <div
        role="group"
        aria-label={t('order.discount.typeLabel')}
        className="grid grid-cols-2 gap-1 rounded-lg p-1"
        style={{ background: 'var(--v3-surface-2, #F1F5FB)' }}
      >
        {(['percent', 'amount'] as const).map((key) => (
          <button
            key={key}
            type="button"
            aria-pressed={type === key}
            disabled={isPending}
            onClick={() => {
              if (type === key) return;
              setType(key);
              edit('');
              inputRef.current?.focus();
            }}
            className="h-11 rounded-md text-[14px] font-bold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-500/40"
            style={
              type === key
                ? { background: '#fff', color: '#5B3FD6', boxShadow: '0 1px 3px rgba(17,35,63,.18)' }
                : { color: 'var(--v3-text-secondary)' }
            }
          >
            {t(`order.discount.type.${key}`)}
          </button>
        ))}
      </div>

      <div
        className="flex items-center rounded-lg border-2 px-3 focus-within:ring-2 focus-within:ring-orange-500/40"
        style={{ borderColor: 'var(--v3-purple, #7C5CFA)' }}
      >
        <input
          ref={inputRef}
          type="text"
          inputMode={type === 'percent' ? 'numeric' : 'decimal'}
          autoComplete="off"
          value={input}
          onChange={(e) => edit(e.target.value)}
          disabled={isPending}
          aria-label={t(`order.discount.type.${type}`)}
          aria-invalid={message !== null}
          aria-describedby={message !== null ? messageId : undefined}
          placeholder={type === 'percent' ? '10' : '100,00'}
          className="h-12 min-w-0 flex-1 bg-transparent text-2xl font-bold tabular-nums outline-none"
          style={{ color: 'var(--v3-text-primary)' }}
        />
        <span aria-hidden className="text-xl" style={{ color: 'var(--v3-text-muted)' }}>
          {type === 'percent' ? '%' : '₺'}
        </span>
      </div>

      {type === 'percent' && (
        <div className="grid grid-cols-4 gap-2">
          {QUICK_PERCENTS.map((percent) => {
            const selected = parsed === percent;
            return (
              <button
                key={percent}
                type="button"
                aria-pressed={selected}
                disabled={isPending}
                onClick={() => edit(String(percent))}
                className="h-11 rounded-lg border text-[15px] font-bold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-500/40"
                style={
                  selected
                    ? {
                        borderColor: 'var(--v3-purple, #7C5CFA)',
                        background: 'var(--v3-purple-bg, #EEEAFE)',
                        color: '#5B3FD6',
                      }
                    : { borderColor: 'var(--v3-border-subtle)', color: 'var(--v3-text-primary)' }
                }
              >
                {t('order.discount.quickPercent', { percent })}
              </button>
            );
          })}
        </div>
      )}

      <dl
        className="grid gap-1.5 rounded-lg px-3.5 py-3 text-[14px]"
        style={{ background: 'var(--v3-surface-2, #F1F5FB)', color: 'var(--v3-text-secondary)' }}
      >
        <div className="flex justify-between">
          <dt>{t('order.bottomBar.subtotal')}</dt>
          <dd className="tabular-nums">{formatMoney(subtotalCents)}</dd>
        </div>
        <div className="flex justify-between">
          <dt>
            {shown?.type === 'percent'
              ? t('order.discount.labelPercent', { percent: shown.value })
              : t('order.discount.label')}
          </dt>
          <dd className="tabular-nums">
            {shownCents === 0 ? '—' : formatMoney(-shownCents)}
          </dd>
        </div>
        <div
          className="flex justify-between text-xl"
          style={{ color: 'var(--v3-text-primary)', fontWeight: 850 }}
        >
          <dt>{t(preview === null ? 'order.discount.currentTotal' : 'order.discount.newTotal')}</dt>
          <dd className="tabular-nums">
            {formatMoney(preview === null ? order.total_cents : preview.totalCents)}
          </dd>
        </div>
      </dl>

      {message !== null && (
        <p
          id={messageId}
          role="alert"
          className="rounded-lg px-3 py-2 text-[14px]"
          style={{ background: 'var(--v3-danger-soft, #FBE6E6)', color: '#A32B2B' }}
        >
          {message}
        </p>
      )}
      {preview?.totalCents === 0 && <Notice>{t('order.discount.freeNotice')}</Notice>}
      {order.takeaway_stage === 'out_for_delivery' && (
        <Notice>{t('order.discount.onTheWay')}</Notice>
      )}
      {current !== null && paidCents > 0 && problem !== 'cannotShrink' && (
        <Notice>{t('order.discount.cannotRemove')}</Notice>
      )}

      <DialogFooter className="gap-2 sm:space-x-0">
        {current !== null && (
          <Button
            type="button"
            variant="outline"
            className="sm:mr-auto"
            onClick={() => send(null)}
            disabled={isPending || paidCents > 0}
            style={{ borderColor: 'var(--v3-danger, #D64545)', color: '#B93636' }}
          >
            {t('order.discount.remove')}
          </Button>
        )}
        <Button
          type="button"
          variant="outline"
          onClick={onClose}
          disabled={isPending}
        >
          {t('order.discount.dismiss')}
        </Button>
        <Button
          type="submit"
          disabled={!canApply}
          style={{ background: 'var(--v3-purple, #7C5CFA)', color: '#fff' }}
        >
          {t(isPending ? 'order.discount.saving' : 'order.discount.apply')}
        </Button>
      </DialogFooter>
    </form>
  );
}

function Notice({ children }: { children: string }) {
  return (
    <p
      className="rounded-lg px-3 py-2 text-[14px]"
      style={{ background: '#FFF4DC', color: '#7A4E00' }}
    >
      {children}
    </p>
  );
}
