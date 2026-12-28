import { useId, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import type { PlatformContact } from '@restoran-pos/shared-types';
import { Button } from '../../../components/ui/button';
import { Input } from '../../../components/ui/input';
import { Label } from '../../../components/ui/label';
import { getErrorMessage } from '../../../lib/error';
import { formatTryFromCents } from '../../dashboard/lib/format';
import { useErasePlatformContact, useFindPlatformContacts } from '../../platform-orders/api';

/** ADR-067 K9 — a guest asks to be forgotten before the 30 days are over. Admin only. */
export function EraseContact(): JSX.Element {
  const { t } = useTranslation();
  const id = useId();
  const find = useFindPlatformContacts();
  const erase = useErasePlatformContact();
  const [code, setCode] = useState('');
  const codeInput = useRef<HTMLInputElement>(null);
  /** Asked twice: what is emptied does not come back. */
  const [confirming, setConfirming] = useState<string | null>(null);
  const search = (e: FormEvent): void => {
    e.preventDefault();
    setConfirming(null);
    find.mutate(code.trim(), { onError: (err) => toast.error(getErrorMessage(err)) });
  };
  const run = (order: PlatformContact): void =>
    erase.mutate(order.id, {
      onSuccess: () => {
        toast.success(t('admin.deliveryPlatforms.erase.done'));
        setConfirming(null);
        find.reset();
        setCode('');
        codeInput.current?.focus();
      },
      onError: (err) => toast.error(getErrorMessage(err)),
    });
  return (
    <>
      <p className="mt-1 text-slate-700">{t('admin.deliveryPlatforms.erase.help')}</p>
      <form onSubmit={search} className="mt-3 flex flex-wrap items-end gap-2">
        <div>
          <Label htmlFor={id} className="mb-1.5 block">{t('admin.deliveryPlatforms.erase.code')}</Label>
          <Input ref={codeInput} id={id} value={code} onChange={(e) => setCode(e.target.value)} autoComplete="off" className="w-48" />
        </div>
        <Button type="submit" variant="outline" className="h-11" disabled={code.trim() === '' || find.isPending}>
          {find.isPending && <Loader2 size={14} className="animate-spin" />}
          {t('admin.deliveryPlatforms.erase.find')}
        </Button>
      </form>
      <div aria-live="polite">
        {find.data?.length === 0 && <p className="mt-3 text-slate-600">{t('admin.deliveryPlatforms.erase.none')}</p>}
        <ul className="mt-2 divide-y">
          {find.data?.map((o) => (
            <li key={o.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
              <div className="min-w-0">
                <p className="break-words font-bold text-slate-900">{`${t(`platformOrders.platform.${o.platform}`)} ${o.code}`}</p>
                <p className="text-[13px] text-slate-600">
                  {[new Date(o.placedAt).toLocaleString('tr-TR', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' }), formatTryFromCents(o.saleTotalCents), o.customerName]
                    .filter((v) => v !== null).join(' · ')}
                </p>
                {o.isOpen && <p className="text-[13px] text-slate-600">{t('admin.deliveryPlatforms.erase.stillOpen')}</p>}
              </div>
              {!o.isOpen && confirming !== o.id && (
                <Button type="button" variant="outline" className="h-11" onClick={() => setConfirming(o.id)}>{t('admin.deliveryPlatforms.erase.erase')}</Button>
              )}
              {confirming === o.id && (
                // On a line of its own: under the finger that has just pressed "erase" there is
                // nothing now, so a double click cannot confirm.
                <div className="flex basis-full flex-wrap items-center gap-2">
                  <p className="font-bold text-red-700">{t('admin.deliveryPlatforms.erase.sure')}</p>
                  <Button type="button" variant="destructive" className="h-11" disabled={erase.isPending} onClick={() => run(o)}>
                    {erase.isPending && <Loader2 size={14} className="animate-spin" />}
                    {t('admin.deliveryPlatforms.erase.yes')}
                  </Button>
                  <Button type="button" variant="outline" className="h-11" autoFocus disabled={erase.isPending} onClick={() => setConfirming(null)}>{t('common.cancel')}</Button>
                </div>
              )}
            </li>
          ))}
        </ul>
      </div>
    </>
  );
}
