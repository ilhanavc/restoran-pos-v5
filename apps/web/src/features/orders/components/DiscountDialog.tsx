import { useId, useRef, useState, type FormEvent, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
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
import { centsToAmountInput } from '../../payment/lib/amount-input';
import type { ApiOrder } from '../api';
import { sameRule, savedRule, savedTotals } from '../orderTotals';
import type { StagedDiscount } from '../useStagedDiscount';
import { discountProblem, parseDiscountInput } from '../lib/discount-input';

const QUICK_PERCENTS = [5, 10, 15, 20] as const;

// The chips stay small; the ::after makes the clickable area 44 px high.
const CHIP =
  "relative rounded-md px-2.5 py-1 text-[13px] font-bold transition-opacity after:absolute after:-inset-x-1 after:-inset-y-2 after:content-[''] hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-500/40 disabled:cursor-not-allowed disabled:opacity-50";

/**
 * The discount line's buttons: "İndirim yap" / "Değiştir", and while a choice is waiting
 * for "Kaydet" the same mark as on unsaved products, with a way back.
 */
export function DiscountControls({
  order,
  pending,
  disabledReason,
  saving,
  onOpen,
  onUndo,
}: {
  order: ApiOrder | undefined;
  pending: StagedDiscount['pending'];
  /** Set → the window cannot be opened, and why. */
  disabledReason: string | null;
  /** "Kaydet" is running: a new choice would be lost when the screen closes. */
  saving: boolean;
  onOpen: () => void;
  onUndo: () => void;
}) {
  const { t } = useTranslation();
  const openRef = useRef<HTMLButtonElement>(null);
  const rule = effectiveRule(order, pending);
  return (
    // gap-y: wrapped chips must not cover each other with their larger clickable area.
    <span className="flex flex-wrap items-center gap-x-3 gap-y-4">
      {pending !== null && pending.rule === null && <span>{t('order.discount.willBeRemoved')}</span>}
      <button
        ref={openRef}
        type="button"
        onClick={onOpen}
        disabled={saving || disabledReason !== null}
        title={disabledReason ?? undefined}
        aria-label={rule !== null ? t('order.discount.changeTitle') : undefined}
        className={CHIP}
        style={{ background: 'var(--v3-purple-bg, #EEEAFE)', color: '#5B3FD6' }}
      >
        {rule !== null ? t('order.discount.change') : t('order.discount.give')}
      </button>
      {pending !== null && (
        <>
          <span
            className="rounded-md border px-1.5 py-0.5 text-[11px] font-bold"
            style={{ borderColor: '#5B3FD6', color: '#5B3FD6' }}
          >
            {t('order.adisyon.pendingBadge')}
          </span>
          <button
            type="button"
            disabled={saving}
            onClick={() => {
              // This button is about to go; keep the keyboard on the line.
              openRef.current?.focus();
              onUndo();
            }}
            aria-label={t('order.discount.undoLabel')}
            className={CHIP}
            style={{ background: 'var(--v3-surface-2, #F1F5FB)', color: 'var(--v3-text-secondary)' }}
          >
            {t('order.discount.undo')}
          </button>
        </>
      )}
    </span>
  );
}

/** What the bill will have after "Kaydet". */
function effectiveRule(
  order: ApiOrder | undefined,
  pending: StagedDiscount['pending'],
): DiscountRule | null {
  if (pending !== null) return pending.rule;
  return order === undefined ? null : savedRule(order);
}

interface DiscountDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The saved order, as the server returned it. */
  order: ApiOrder | undefined;
  /** A choice made before and not saved yet. */
  pending: StagedDiscount['pending'];
  /** Taken for this order so far, voided payments out. */
  paidCents: number;
  /** `null` = remove. Nothing is written here: "Kaydet" on the order screen does that. */
  onChoose: (rule: DiscountRule | null) => void;
}

/**
 * ADR-064 K9, Amd 1 — chooses a discount for the whole bill, percent or ₺. The caller
 * shows it to managers and cashiers only and keeps it closed while products are unsaved.
 */
export function DiscountDialog({
  open,
  onOpenChange,
  order,
  pending,
  paidCents,
  onChoose,
}: DiscountDialogProps) {
  const { t } = useTranslation();
  const inputRef = useRef<HTMLInputElement>(null);
  if (order === undefined) return null;
  const current = effectiveRule(order, pending);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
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
            {t(current === null ? 'order.discount.giveTitle' : 'order.discount.changeTitle')}
          </DialogTitle>
          <DialogDescription>{t('order.discount.description')}</DialogDescription>
        </DialogHeader>
        <DiscountForm
          order={order}
          current={current}
          paidCents={paidCents}
          inputRef={inputRef}
          onClose={() => onOpenChange(false)}
          onChoose={onChoose}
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
  current,
  paidCents,
  inputRef,
  onClose,
  onChoose,
}: {
  order: ApiOrder;
  current: DiscountRule | null;
  paidCents: number;
  inputRef: RefObject<HTMLInputElement>;
  onClose: () => void;
  onChoose: (rule: DiscountRule | null) => void;
}) {
  const { t } = useTranslation();
  const messageId = useId();
  const [type, setType] = useState<DiscountRule['type']>(() => current?.type ?? 'percent');
  const [input, setInput] = useState(() => {
    if (current === null) return '';
    return current.type === 'percent' ? String(current.value) : centsToAmountInput(current.value);
  });

  const { subtotalCents } = savedTotals(order);
  // A payment ties the hands only on a discount that is really on the bill (K5).
  const lockedByPayment = paidCents > 0 && savedRule(order) !== null;

  const parsed = parseDiscountInput(type, input);
  const rule: DiscountRule | null = typeof parsed === 'number' ? { type, value: parsed } : null;
  const problem =
    rule === null
      ? null
      : discountProblem({
          rule,
          subtotalCents,
          currentDiscountCents: order.discount_cents ?? 0,
          paidCents,
        });
  const usable = rule !== null && problem === null;
  // Nothing usable typed: the bill as it is now, so the three lines always add up.
  const shown = usable ? rule : current;
  const totals = applyDiscount(subtotalCents, shown);

  const message =
    parsed === 'invalid'
      ? t(`order.discount.invalid.${type}`)
      : problem !== null
        ? t(`order.discount.problem.${problem}`)
        : null;

  const canChoose = usable && !sameRule(current, rule);
  const choose = (chosen: DiscountRule | null): void => {
    onChoose(chosen);
    onClose();
  };
  const handleSubmit = (e: FormEvent): void => {
    e.preventDefault();
    if (canChoose) choose(rule);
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
            onClick={() => {
              if (type === key) return;
              setType(key);
              setInput('');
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
          onChange={(e) => setInput(e.target.value)}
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
                onClick={() => setInput(String(percent))}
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
            {totals.discountCents === 0 ? '—' : formatMoney(-totals.discountCents)}
          </dd>
        </div>
        <div
          className="flex justify-between text-xl"
          style={{ color: 'var(--v3-text-primary)', fontWeight: 850 }}
        >
          <dt>{t(usable ? 'order.discount.newTotal' : 'order.discount.currentTotal')}</dt>
          <dd className="tabular-nums">{formatMoney(totals.totalCents)}</dd>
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
      {usable && totals.totalCents === 0 && <Notice>{t('order.discount.freeNotice')}</Notice>}
      {order.takeaway_stage === 'out_for_delivery' && (
        <Notice>{t('order.discount.onTheWay')}</Notice>
      )}
      {lockedByPayment && problem !== 'cannotShrink' && (
        <Notice>{t('order.discount.cannotRemove')}</Notice>
      )}

      <DialogFooter className="gap-2 sm:space-x-0">
        {current !== null && (
          <Button
            type="button"
            variant="outline"
            className="sm:mr-auto"
            onClick={() => choose(null)}
            disabled={lockedByPayment}
            style={{ borderColor: 'var(--v3-danger, #D64545)', color: '#B93636' }}
          >
            {t('order.discount.remove')}
          </Button>
        )}
        <Button type="button" variant="outline" onClick={onClose}>
          {t('order.discount.dismiss')}
        </Button>
        <Button
          type="submit"
          disabled={!canChoose}
          style={{ background: 'var(--v3-purple, #7C5CFA)', color: '#fff' }}
        >
          {t('order.discount.choose')}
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
