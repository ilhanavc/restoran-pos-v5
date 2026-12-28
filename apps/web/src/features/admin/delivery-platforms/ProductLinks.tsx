import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import type { PlatformProduct } from '@restoran-pos/shared-types';
import { Button } from '../../../components/ui/button';
import { Input } from '../../../components/ui/input';
import { Label } from '../../../components/ui/label';
import { getErrorMessage } from '../../../lib/error';
import { useLinkPlatformProduct, usePlatformProducts } from '../../platform-orders/api';
import { useProductsAdmin } from '../menu-products/api';
import { menuChoices, suggestProduct, wordsOf, type MenuChoice } from './suggestProduct';

const MAX_FOUND = 8;

/** ADR-067 K10 — what the platform's products are in our menu. Nothing here has to be filled in. */
export function ProductLinks({ connectionId, platform }: { connectionId: string; platform: string }): JSX.Element {
  const { t } = useTranslation();
  const products = usePlatformProducts(connectionId);
  const menu = useProductsAdmin();
  /** Which list a product was in when the lists were opened. */
  const openedAs = useRef<Map<string, 'open' | 'linked'>>(new Map());
  if (products.isError || menu.isError) {
    return (
      <div className="mt-4 flex flex-col items-start gap-3">
        <p role="alert">{t('admin.deliveryPlatforms.products.loadFailed')}</p>
        <Button type="button" variant="outline" className="h-11" onClick={() => void Promise.all([products.refetch(), menu.refetch()])}>
          {t('common.retry')}
        </Button>
      </div>
    );
  }
  if (!products.isSuccess || !menu.isSuccess) return <Loader2 className="mt-4 h-5 w-5 animate-spin text-slate-500" aria-label={t('common.loading')} />;

  const choices = menuChoices(menu.data);
  // A saved product stays where it is until the lists are opened again: if it moved away, the
  // same button of the NEXT product would come under the finger.
  for (const p of products.data) {
    if (!openedAs.current.has(p.externalProductId)) openedAs.current.set(p.externalProductId, p.link === null ? 'open' : 'linked');
  }
  const open = products.data.filter((p) => openedAs.current.get(p.externalProductId) === 'open');
  const linked = products.data.filter((p) => openedAs.current.get(p.externalProductId) === 'linked');
  return (
    <div className="mt-4">
      <p className="text-slate-700">{t('admin.deliveryPlatforms.products.help', { platform })}</p>
      {products.data.length === 0 && <p className="mt-3 text-slate-600">{t('admin.deliveryPlatforms.products.empty')}</p>}
      <List title={t('admin.deliveryPlatforms.products.open', { productCount: open.filter((p) => p.link === null).length })} products={open} connectionId={connectionId} choices={choices} />
      <List title={t('admin.deliveryPlatforms.products.linked', { productCount: linked.filter((p) => p.link !== null).length })} products={linked} connectionId={connectionId} choices={choices} />
    </div>
  );
}

function List({ title, products, connectionId, choices }: { title: string; products: PlatformProduct[]; connectionId: string; choices: MenuChoice[] }): JSX.Element | null {
  const headingId = useId();
  if (products.length === 0) return null;
  return (
    <section aria-labelledby={headingId} className="mt-4">
      <h3 id={headingId} className="font-bold text-slate-900">{title}</h3>
      <ul className="mt-1 divide-y" style={{ borderColor: 'var(--v3-border-subtle)' }}>
        {products.map((p) => (
          <Row key={p.externalProductId} product={p} connectionId={connectionId} choices={choices} />
        ))}
      </ul>
    </section>
  );
}

function Row({ product: p, connectionId, choices }: { product: PlatformProduct; connectionId: string; choices: MenuChoice[] }): JSX.Element {
  const { t } = useTranslation();
  const save = useLinkPlatformProduct(connectionId);
  const [isChoosing, setIsChoosing] = useState(false);
  const chooser = useRef<HTMLButtonElement>(null);
  const wasChoosing = useRef(false);
  // The picker is gone: the keyboard goes back to where it was opened.
  useEffect(() => {
    if (wasChoosing.current && !isChoosing) chooser.current?.focus();
    wasChoosing.current = isChoosing;
  }, [isChoosing]);
  const own = p.link === null ? null : [p.link.productName, p.link.variantName].filter((n) => n !== null).join(', ');
  const name = p.name ?? own ?? p.externalProductId;
  const guess = p.link === null && p.name !== null ? suggestProduct(p.name, choices) : null;
  const link = (choice: MenuChoice | null): void =>
    save.mutate(
      { externalProductId: p.externalProductId, link: choice === null ? null : { productId: choice.productId, variantId: choice.variantId } },
      {
        onSuccess: () => {
          setIsChoosing(false);
          toast.success(t(choice === null ? 'admin.deliveryPlatforms.products.removed' : 'admin.deliveryPlatforms.products.saved', { name, own: choice?.label }));
        },
        onError: (err) => toast.error(getErrorMessage(err)),
      },
    );
  const sold = p.quantity === 0 ? t('admin.deliveryPlatforms.products.notLately') : t('admin.deliveryPlatforms.products.sold', { soldCount: p.quantity });
  const about = own !== null ? t('admin.deliveryPlatforms.products.is', { name: own }) : guess !== null ? t('admin.deliveryPlatforms.products.guess', { name: guess.label }) : t('admin.deliveryPlatforms.products.noGuess');
  return (
    <li className="py-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="flex items-center gap-2 break-words font-bold text-slate-900">
            {name}
            {save.isPending && <Loader2 size={14} className="shrink-0 animate-spin" />}
          </p>
          <p className="text-[13px] text-slate-600">{`${sold} · ${about}`}</p>
        </div>
        {!isChoosing && (
          <div className="flex flex-wrap gap-2">
            {guess !== null && (
              <Button type="button" className="h-11" disabled={save.isPending} aria-label={t('admin.deliveryPlatforms.products.takeGuessOf', { name, guess: guess.label })} onClick={() => link(guess)}>
                {t('admin.deliveryPlatforms.products.takeGuess')}
              </Button>
            )}
            <Button ref={chooser} type="button" variant="outline" className="h-11" disabled={save.isPending} aria-label={t('admin.deliveryPlatforms.products.chooseOf', { name })} onClick={() => setIsChoosing(true)}>
              {t(own !== null ? 'admin.deliveryPlatforms.products.change' : guess !== null ? 'admin.deliveryPlatforms.products.chooseOther' : 'admin.deliveryPlatforms.products.choose')}
            </Button>
            {own !== null && (
              <Button type="button" variant="outline" className="h-11" disabled={save.isPending} aria-label={t('admin.deliveryPlatforms.products.removeOf', { name })} onClick={() => link(null)}>
                {t('admin.deliveryPlatforms.products.remove')}
              </Button>
            )}
          </div>
        )}
      </div>
      {isChoosing && <Picker choices={choices} isPending={save.isPending} onChoose={link} onCancel={() => setIsChoosing(false)} />}
    </li>
  );
}

function Picker({ choices, isPending, onChoose, onCancel }: { choices: MenuChoice[]; isPending: boolean; onChoose: (choice: MenuChoice) => void; onCancel: () => void }): JSX.Element {
  const { t } = useTranslation();
  const id = useId();
  const [query, setQuery] = useState('');
  const wanted = wordsOf(query);
  const found = choices.filter((c) => {
    const own = wordsOf(c.label);
    return wanted.every((w) => own.some((o) => o.startsWith(w)));
  });
  return (
    <div className="mt-3 rounded-lg bg-slate-50 p-3" onKeyDown={(e) => e.key === 'Escape' && !isPending && onCancel()}>
      <Label htmlFor={id} className="mb-1.5 block">{t('admin.deliveryPlatforms.products.search')}</Label>
      <Input id={id} value={query} onChange={(e) => setQuery(e.target.value)} autoComplete="off" autoFocus />
      <ul className="mt-2 grid gap-1.5">
        {found.slice(0, MAX_FOUND).map((c) => (
          <li key={`${c.productId}|${c.variantId ?? ''}`}>
            <Button type="button" variant="outline" className="h-11 w-full justify-start" disabled={isPending} onClick={() => onChoose(c)}>{c.label}</Button>
          </li>
        ))}
      </ul>
      {found.length === 0 && <p className="mt-2 text-slate-600">{t('admin.deliveryPlatforms.products.noneFound')}</p>}
      {found.length > MAX_FOUND && <p className="mt-2 text-[13px] text-slate-600">{t('admin.deliveryPlatforms.products.more', { moreCount: found.length - MAX_FOUND })}</p>}
      <Button type="button" variant="outline" className="mt-3 h-11" disabled={isPending} onClick={onCancel}>{t('common.cancel')}</Button>
    </div>
  );
}
