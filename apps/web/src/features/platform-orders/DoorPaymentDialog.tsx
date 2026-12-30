import { useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { doorShortCents, formatMoney, parsePriceInput } from '@restoran-pos/shared-domain';
import { DoorShortReasonSchema, type DoorCollected, type DoorShortReason } from '@restoran-pos/shared-types';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../../components/ui/dialog';
import { Input } from '../../components/ui/input';
import { Label } from '../../components/ui/label';
import { Choices } from './Choices';

export interface DoorMoney {
  collectCents: number;
  collectExtraCents: number;
  type: 'cash' | 'card' | null;
}

const toInput = (cents: number): string => (cents / 100).toFixed(2).replace('.', ',');

/**
 * ADR-067 Amd9 — the courier is back: how much did the guest pay, and how? Both are filled in
 * with what the platform said, so the usual case is one more press.
 */
export function DoorPaymentDialog({
  name,
  door,
  hasCancelledItems,
  open,
  pending,
  onOpenChange,
  onSubmit,
}: {
  name: string;
  door: DoorMoney;
  hasCancelledItems: boolean;
  open: boolean;
  pending: boolean;
  onOpenChange: (open: boolean) => void;
  onSubmit: (collected: DoorCollected) => void;
}): JSX.Element {
  const submitRef = useRef<HTMLButtonElement>(null);
  const amountRef = useRef<HTMLInputElement>(null);
  return (
    <Dialog open={open} onOpenChange={(next) => !pending && onOpenChange(next)}>
      <DialogContent
        className="max-h-[90vh] overflow-y-auto"
        onOpenAutoFocus={(e) => {
          // The usual case is "as the platform said": Enter closes the package. With a product
          // cancelled there the amount is of before, so that is where the cashier starts.
          const first = hasCancelledItems ? amountRef.current : submitRef.current;
          if (first === null || first.disabled) return;
          e.preventDefault();
          first.focus();
        }}
      >
        {/* Mounted with the window: opened again, it starts from what the platform said. */}
        <DoorPaymentForm
          name={name}
          door={door}
          hasCancelledItems={hasCancelledItems}
          pending={pending}
          submitRef={submitRef}
          amountRef={amountRef}
          onCancel={() => onOpenChange(false)}
          onSubmit={onSubmit}
        />
      </DialogContent>
    </Dialog>
  );
}

function DoorPaymentForm({
  name,
  door,
  hasCancelledItems,
  pending,
  submitRef,
  amountRef,
  onCancel,
  onSubmit,
}: {
  name: string;
  door: DoorMoney;
  hasCancelledItems: boolean;
  pending: boolean;
  submitRef: React.RefObject<HTMLButtonElement>;
  amountRef: React.RefObject<HTMLInputElement>;
  onCancel: () => void;
  onSubmit: (collected: DoorCollected) => void;
}): JSX.Element {
  const { t } = useTranslation();
  const ids = { amount: useId(), type: useId(), reason: useId(), cancelled: useId() };
  const [amountText, setAmountText] = useState(toInput(door.collectCents));
  const [type, setType] = useState(door.type);
  const [reason, setReason] = useState<DoorShortReason | null>(null);

  const amountCents = parsePriceInput(amountText);
  const shortCents = amountCents === null ? null : doorShortCents(door, amountCents);
  const isShort = shortCents !== null && shortCents > 0;
  const ready = amountCents !== null && shortCents !== null && type !== null && (!isShort || reason !== null);
  const missing =
    type === null ? 'chooseType' : shortCents === null ? 'fixAmount' : isShort && reason === null ? 'chooseReason' : null;

  return (
    <form
      className="grid gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (!ready || pending) return;
        onSubmit({ amountCents, type, ...(isShort && reason !== null ? { shortReason: reason } : {}) });
      }}
    >
      <DialogHeader>
        <DialogTitle className="pr-8 leading-snug">{t('platformOrders.door.title', { order: name })}</DialogTitle>
        <DialogDescription>
          {t(door.type === null ? 'platformOrders.door.bodyUnclear' : `platformOrders.door.body.${door.type}`, {
            amount: formatMoney(door.collectCents as never),
          })}
        </DialogDescription>
      </DialogHeader>

      {hasCancelledItems && (
        <p id={ids.cancelled} className="rounded-md bg-amber-50 px-3 py-2 text-sm font-semibold text-amber-900">
          {t('platformOrders.door.itemCancelled')}
        </p>
      )}

      <div>
        <p id={ids.type} className="mb-2 text-sm font-medium">{t('platformOrders.door.typeLabel')}</p>
        <Choices
          labelId={ids.type}
          columns={2}
          value={type}
          onChange={setType}
          disabled={pending}
          options={(['cash', 'card'] as const).map((v) => ({ value: v, label: t(`dashboard.paymentType.${v}`) }))}
        />
      </div>

      <div>
        <Label htmlFor={ids.amount} className="mb-1.5 block">{t('platformOrders.door.amountLabel')}</Label>
        <Input
          ref={amountRef}
          id={ids.amount}
          onFocus={(e) => e.target.select()}
          inputMode="decimal"
          autoComplete="off"
          value={amountText}
          onChange={(e) => setAmountText(e.target.value)}
          disabled={pending}
          aria-invalid={shortCents === null}
          aria-describedby={`${hasCancelledItems ? `${ids.cancelled} ` : ''}${ids.amount}-help`}
          className="tabular-nums"
        />
        <p
          id={`${ids.amount}-help`}
          role={shortCents === null ? 'alert' : undefined}
          className={`mt-1 text-[12px] ${shortCents === null ? 'text-destructive' : 'text-muted-foreground'}`}
        >
          {shortCents === null
            ? t('platformOrders.door.amountInvalid', { max: formatMoney(door.collectCents as never) })
            : door.collectExtraCents > 0
              ? t('platformOrders.door.tipHelp', { tip: formatMoney(door.collectExtraCents as never) })
              : t('platformOrders.door.amountHelp')}
        </p>
      </div>

      {isShort && (
        <div>
          <p id={ids.reason} role="status" className="mb-2 text-sm font-medium">
            {t('platformOrders.door.shortLabel', { amount: formatMoney(shortCents as never) })}
          </p>
          <Choices
            labelId={ids.reason}
            columns={3}
            value={reason}
            onChange={setReason}
            disabled={pending}
            options={DoorShortReasonSchema.options.map((r) => ({ value: r, label: t(`platformOrders.door.reason.${r}`) }))}
          />
          <p className="mt-2 text-[12px] text-muted-foreground">{t('platformOrders.door.shortNote')}</p>
        </div>
      )}

      <DialogFooter>
        <Button type="button" variant="outline" disabled={pending} onClick={onCancel}>
          {t('platformOrders.door.back')}
        </Button>
        <Button
          ref={submitRef}
          type="submit"
          disabled={!ready || pending}
          // The press that opened the window must not also answer it: a held Enter, a double click.
          onKeyDown={(e) => e.repeat && e.preventDefault()}
          onClick={(e) => e.detail > 1 && e.preventDefault()}
        >
          {pending
            ? t('takeaway.actions.processing')
            : missing !== null || amountCents === null || type === null
              ? t(`platformOrders.door.${missing ?? 'fixAmount'}`)
              : t(`platformOrders.door.${isShort ? 'confirmShort' : 'confirm'}.${type}`, {
                  amount: formatMoney(amountCents as never),
                  short: formatMoney((shortCents ?? 0) as never),
                })}
        </Button>
      </DialogFooter>
    </form>
  );
}
