import { useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import type { PlatformOrderReason } from '@restoran-pos/shared-types';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../../components/ui/dialog';
import { getErrorMessage } from '../../lib/error';
import { Choices } from './Choices';
import { useCancelPlatformOrder } from './api';

/** ADR-067 K5 — we want out of an accepted order: the platform is asked, the package closes when it agrees. */
export function PlatformCancelDialog({
  orderId,
  name,
  reasons,
  open,
  onOpenChange,
}: {
  orderId: string;
  name: string;
  reasons: readonly PlatformOrderReason[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
}): JSX.Element {
  const { t } = useTranslation();
  const labelId = useId();
  const cancel = useCancelPlatformOrder();
  const [reason, setReason] = useState<PlatformOrderReason | null>(null);
  // Opened again, it asks again: a reason left over would be one press from cancelling.
  useEffect(() => {
    if (!open) setReason(null);
  }, [open]);
  return (
    <Dialog open={open} onOpenChange={(next) => !cancel.isPending && onOpenChange(next)}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('platformOrders.cancel.title', { order: name })}</DialogTitle>
          <DialogDescription>{t('platformOrders.cancel.body')}</DialogDescription>
        </DialogHeader>
        {reasons.length === 0 ? (
          <p className="text-sm">{t('platformOrders.cancel.notPossible')}</p>
        ) : (
          <div>
            <p id={labelId} className="mb-2 text-sm font-bold">{t('platformOrders.cancel.question')}</p>
            <Choices
              labelId={labelId}
              columns={2}
              value={reason}
              onChange={setReason}
              disabled={cancel.isPending}
              options={reasons.map((r) => ({ value: r, label: t(`platformOrders.reason.${r}`) }))}
            />
          </div>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={cancel.isPending} onClick={() => onOpenChange(false)}>
            {t('platformOrders.cancel.keep')}
          </Button>
          {reasons.length > 0 && (
            <Button
              type="button"
              disabled={reason === null || cancel.isPending}
              style={{ background: 'var(--v3-danger, #dc2626)', color: '#fff' }}
              onClick={() =>
                reason !== null &&
                cancel.mutate(
                  { id: orderId, reason },
                  {
                    onSuccess: () => {
                      toast.success(t('platformOrders.cancel.asked'));
                      onOpenChange(false);
                    },
                    onError: (err) => toast.error(getErrorMessage(err)),
                  },
                )
              }
            >
              {t(cancel.isPending ? 'platformOrders.sending' : reason === null ? 'platformOrders.reject.chooseFirst' : 'platformOrders.cancel.confirm')}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
