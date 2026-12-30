import { useId, useState, type FormEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { ArrowLeft, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import type { DeliveryPlatformName, PlatformConnection, PlatformConnectionStatus, PlatformConnectionUpdateRequest } from '@restoran-pos/shared-types';
import { AppShell } from '../../../components/layout/AppShell';
import { PageHeader } from '../../../components/layout/PageHeader';
import { Button } from '../../../components/ui/button';
import { Input } from '../../../components/ui/input';
import { Label } from '../../../components/ui/label';
import { getErrorMessage } from '../../../lib/error';
import { Choices } from '../../platform-orders/Choices';
import { PREP_CHOICES } from '../../platform-orders/PlatformOrderPopup';
import { EraseContact } from './EraseContact';
import { ProductLinks } from './ProductLinks';
import {
  useChangeCredentials,
  useConnectTrendyolGo,
  useConnectYemeksepeti,
  usePlatformConnections,
  useUpdateConnection,
} from '../../platform-orders/api';

/**
 * ADR-067 K6.3, K14, Amd2 — the shops of the restaurant on the delivery platforms. Admin
 * only. Every change is saved at once; a shop starts switched off.
 */
export default function DeliveryPlatformsPage(): JSX.Element {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const query = usePlatformConnections();
  return (
    <AppShell>
      <PageHeader
        title={t('admin.deliveryPlatforms.title')}
        startActions={
          <button
            type="button"
            onClick={() => navigate('/dashboard')}
            className="tables-action-btn inline-flex h-11 items-center gap-2 rounded-xl px-4 transition-all duration-[120ms] hover:[background:var(--v3-surface-2)] hover:[color:var(--v3-text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-500/40"
            style={{ background: 'var(--v3-surface-1)', border: '1px solid var(--v3-border-subtle)', color: 'var(--v3-text-secondary)', fontSize: '13px', fontWeight: 600 }}
          >
            <ArrowLeft className="h-[18px] w-[18px]" strokeWidth={2} />
            {t('admin.printSettings.back')}
          </button>
        }
      />
      <div className="min-h-0 flex-1 overflow-y-auto px-6 pb-6 pt-4">
        {query.isPending && (
          <div className="flex min-h-[200px] items-center justify-center">
            <Loader2 className="h-6 w-6 animate-spin" style={{ color: 'var(--v3-text-muted)' }} />
          </div>
        )}
        {query.isError && (
          <div className="flex flex-col items-center gap-3 rounded-md border border-dashed p-8 text-center text-sm">
            <p>{t('admin.deliveryPlatforms.loadFailed')}</p>
            <Button type="button" variant="outline" className="h-11" disabled={query.isFetching} onClick={() => void query.refetch()}>
              {t('common.retry')}
            </Button>
          </div>
        )}
        {query.isSuccess && (
          <div className="flex max-w-2xl flex-col gap-4">
            {query.data.available.map((platform) => {
              const own = query.data.connections.filter((c) => c.platform === platform);
              return (
                <section key={platform} aria-label={t(`platformOrders.platform.${platform}`)} className="flex flex-col gap-3">
                  {own.map((c) => (
                    <ConnectionCard key={c.id} connection={c} />
                  ))}
                  <Connect platform={platform} isFirst={own.length === 0} />
                </section>
              );
            })}
            {query.data.connections.length > 0 && (
              <Card title={t('admin.deliveryPlatforms.erase.title')}>
                <EraseContact />
              </Card>
            )}
          </div>
        )}
      </div>
    </AppShell>
  );
}

function Card({ title, chip, children }: { title: string; chip?: ReactNode; children: ReactNode }): JSX.Element {
  return (
    <div className="rounded-lg border bg-white p-4 text-sm shadow-sm" style={{ borderColor: 'var(--v3-border-subtle)' }}>
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-base font-bold text-slate-900">{title}</h2>
        {chip}
      </div>
      {children}
    </div>
  );
}

function ConnectionCard({ connection: c }: { connection: PlatformConnection }): JSX.Element {
  const { t } = useTranslation();
  const ids = { status: useId(), prep: useId() };
  const update = useUpdateConnection();
  const [form, setForm] = useState<'key' | 'vendor' | null>(null);
  const [showsProducts, setShowsProducts] = useState(false);
  const platform = t(`platformOrders.platform.${c.platform}`);
  const save = (change: PlatformConnectionUpdateRequest): void =>
    update.mutate({ id: c.id, ...change }, { onError: (err) => toast.error(getErrorMessage(err)) });
  const state = c.verified ? c.status : 'unverified';

  return (
    <Card
      title={platform}
      chip={
        <span className={`rounded-full px-2.5 py-0.5 text-xs font-bold ${state === 'active' ? 'bg-green-100 text-green-900' : 'bg-slate-100 text-slate-700'}`}>
          {t(`admin.deliveryPlatforms.state.${state}`)}
        </span>
      }
    >
      <p className="mt-0.5 text-[13px] text-slate-600">
        {c.supplierId === null
          ? t('admin.deliveryPlatforms.shop.yemeksepeti', { vendorId: c.vendorId })
          : t('admin.deliveryPlatforms.shop.trendyol_go', { supplierId: c.supplierId, vendorId: c.vendorId })}
      </p>
      <p className="mt-2 text-slate-700">{t(`admin.deliveryPlatforms.stateHelp.${state}`)}</p>

      {c.verified && (
        <>
          <p id={ids.status} className="mb-1.5 mt-4 text-[13px] font-bold text-slate-700">{t('admin.deliveryPlatforms.statusLabel')}</p>
          <Choices<PlatformConnectionStatus>
            labelId={ids.status}
            columns={3}
            value={c.status}
            disabled={update.isPending}
            onChange={(status) => status !== c.status && save({ status })}
            options={(['off', 'test', 'active'] as const).map((s) => ({ value: s, label: t(`admin.deliveryPlatforms.state.${s}`) }))}
          />
          <SwitchRow
            label={t('admin.deliveryPlatforms.autoAccept')}
            help={t('admin.deliveryPlatforms.autoAcceptHelp')}
            isOn={c.autoAccept}
            disabled={update.isPending}
            onToggle={() => save({ autoAccept: !c.autoAccept })}
          />
          {c.autoAccept && (
            <div className="mt-3">
              <p id={ids.prep} className="mb-1.5 text-[13px] font-bold text-slate-700">{t('admin.deliveryPlatforms.autoAcceptPrep')}</p>
              <Choices<number>
                labelId={ids.prep}
                columns={4}
                value={c.autoAcceptPrepMinutes}
                disabled={update.isPending}
                onChange={(autoAcceptPrepMinutes) => save({ autoAcceptPrepMinutes })}
                options={PREP_CHOICES.map((m) => ({ value: m, label: t('platformOrders.minutes', { minutes: m }) }))}
              />
            </div>
          )}
          <SwitchRow
            label={t('admin.deliveryPlatforms.closeWhenOffline')}
            help={t('admin.deliveryPlatforms.closeWhenOfflineHelp')}
            isOn={c.closeWhenOffline}
            disabled={update.isPending}
            onToggle={() => save({ closeWhenOffline: !c.closeWhenOffline })}
          />
        </>
      )}

      {form === null ? (
        (c.platform === 'trendyol_go' || !c.verified) && (
          <Button type="button" variant="outline" className="mt-4 h-11" onClick={() => setForm(c.platform === 'trendyol_go' ? 'key' : 'vendor')}>
            {t(c.platform === 'trendyol_go' ? 'admin.deliveryPlatforms.changeKey' : 'admin.deliveryPlatforms.changeVendor')}
          </Button>
        )
      ) : form === 'key' ? (
        <KeyForm id={c.id} onDone={() => setForm(null)} />
      ) : (
        <VendorForm initial={c.vendorId} submitLabel={t('admin.deliveryPlatforms.save')} isPending={update.isPending} onCancel={() => setForm(null)}
          onSubmit={(vendorId) =>
            update.mutate({ id: c.id, vendorId }, { onSuccess: () => setForm(null), onError: (err) => toast.error(getErrorMessage(err)) })
          }
        />
      )}
      {c.verified && (
        <div className="mt-4 border-t pt-4" style={{ borderColor: 'var(--v3-border-subtle)' }}>
          <Button type="button" variant="outline" className="h-11" aria-expanded={showsProducts} onClick={() => setShowsProducts((v) => !v)}>
            {t(showsProducts ? 'admin.deliveryPlatforms.products.hide' : 'admin.deliveryPlatforms.products.show')}
          </Button>
          {showsProducts && <ProductLinks connectionId={c.id} platform={platform} />}
        </div>
      )}
    </Card>
  );
}

function SwitchRow({ label, help, isOn, disabled, onToggle }: { label: string; help: string; isOn: boolean; disabled: boolean; onToggle: () => void }): JSX.Element {
  const { t } = useTranslation();
  const id = useId();
  return (
    <div className="mt-4 flex items-center justify-between gap-4 border-t pt-4" style={{ borderColor: 'var(--v3-border-subtle)' }}>
      <div>
        <p id={id} className="font-bold text-slate-900">{label}</p>
        <p id={`${id}-help`} className="text-[13px] text-slate-600">{help}</p>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={isOn}
        aria-labelledby={id}
        aria-describedby={`${id}-help`}
        disabled={disabled}
        onClick={onToggle}
        className={`inline-flex h-11 min-w-[92px] shrink-0 items-center justify-center rounded-lg border text-sm font-bold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 disabled:opacity-60 ${
          isOn ? 'border-green-800 bg-green-800 text-white' : 'border-slate-300 bg-white text-slate-700'
        }`}
      >
        {t(isOn ? 'admin.deliveryPlatforms.on' : 'admin.deliveryPlatforms.off')}
      </button>
    </div>
  );
}

/** Text field with its label; keys are typed like passwords and never filled in by the browser. */
function Field({ label, value, onChange, help, secret = false, numeric = false }: {
  label: string; value: string; onChange: (value: string) => void; help?: string; secret?: boolean; numeric?: boolean;
}): JSX.Element {
  const id = useId();
  return (
    <div>
      <Label htmlFor={id} className="mb-1.5 block">{label}</Label>
      <Input
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        type={secret ? 'password' : 'text'}
        inputMode={numeric ? 'numeric' : undefined}
        autoComplete={secret ? 'new-password' : 'off'}
        spellCheck={false}
        aria-describedby={help === undefined ? undefined : `${id}-help`}
      />
      {help !== undefined && <p id={`${id}-help`} className="mt-1 text-[12px] text-slate-600">{help}</p>}
    </div>
  );
}

function Actions({ label, isPending, isReady, onCancel }: { label: string; isPending: boolean; isReady: boolean; onCancel?: () => void }): JSX.Element {
  const { t } = useTranslation();
  return (
    <div className="flex gap-2">
      {onCancel !== undefined && (
        <Button type="button" variant="outline" className="h-11" disabled={isPending} onClick={onCancel}>{t('common.cancel')}</Button>
      )}
      <Button type="submit" className="h-11" disabled={!isReady || isPending}>
        {isPending && <Loader2 size={14} className="animate-spin" />}
        {label}
      </Button>
    </div>
  );
}

function KeyForm({ id, onDone }: { id: string; onDone: () => void }): JSX.Element {
  const { t } = useTranslation();
  const change = useChangeCredentials();
  const [apiKey, setApiKey] = useState('');
  const [apiSecret, setApiSecret] = useState('');
  const submit = (e: FormEvent): void => {
    e.preventDefault();
    change.mutate({ id, apiKey: apiKey.trim(), apiSecret: apiSecret.trim() }, {
      onSuccess: () => {
        toast.success(t('admin.deliveryPlatforms.keyChanged'));
        onDone();
      },
      onError: (err) => toast.error(getErrorMessage(err)),
    });
  };
  return (
    <form onSubmit={submit} className="mt-4 grid gap-3">
      <Field label={t('admin.deliveryPlatforms.apiKey')} value={apiKey} onChange={setApiKey} secret />
      <Field label={t('admin.deliveryPlatforms.apiSecret')} value={apiSecret} onChange={setApiSecret} secret />
      <Actions label={t('admin.deliveryPlatforms.save')} isPending={change.isPending} isReady={apiKey.trim() !== '' && apiSecret.trim() !== ''} onCancel={onDone} />
    </form>
  );
}

function VendorForm({ initial, submitLabel, isPending, onSubmit, onCancel }: {
  initial: string; submitLabel: string; isPending: boolean; onSubmit: (vendorId: string) => void; onCancel?: () => void;
}): JSX.Element {
  const { t } = useTranslation();
  const [vendorId, setVendorId] = useState(initial);
  return (
    <form
      className="mt-4 grid gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit(vendorId.trim());
      }}
    >
      <Field label={t('admin.deliveryPlatforms.vendorCode')} value={vendorId} onChange={setVendorId} help={t('admin.deliveryPlatforms.vendorCodeHelp')} />
      <Actions label={submitLabel} isPending={isPending} isReady={vendorId.trim() !== ''} {...(onCancel === undefined ? {} : { onCancel })} />
    </form>
  );
}

function Connect({ platform, isFirst }: { platform: DeliveryPlatformName; isFirst: boolean }): JSX.Element {
  const { t } = useTranslation();
  const [isOpen, setIsOpen] = useState(false);
  const name = t(`platformOrders.platform.${platform}`);
  if (!isOpen) {
    const button = (
      <Button type="button" variant={isFirst ? 'default' : 'outline'} className="h-11" onClick={() => setIsOpen(true)}>
        {t(isFirst ? 'admin.deliveryPlatforms.connect' : 'admin.deliveryPlatforms.addShop', { platform: name })}
      </Button>
    );
    if (!isFirst) return <div>{button}</div>;
    return (
      <Card title={name}>
        <p className="mb-3 mt-1 text-slate-700">{t('admin.deliveryPlatforms.notConnected')}</p>
        {button}
      </Card>
    );
  }
  const close = (): void => setIsOpen(false);
  return (
    <Card title={t('admin.deliveryPlatforms.connect', { platform: name })}>
      {platform === 'trendyol_go' ? <ConnectTrendyolGo onDone={close} /> : <ConnectYemeksepeti onDone={close} />}
    </Card>
  );
}

function ConnectYemeksepeti({ onDone }: { onDone: () => void }): JSX.Element {
  const { t } = useTranslation();
  const connect = useConnectYemeksepeti();
  return (
    <VendorForm
      initial=""
      submitLabel={t('admin.deliveryPlatforms.apply')}
      isPending={connect.isPending}
      onCancel={onDone}
      onSubmit={(vendorId) => connect.mutate(vendorId, { onSuccess: onDone, onError: (err) => toast.error(getErrorMessage(err)) })}
    />
  );
}

function ConnectTrendyolGo({ onDone }: { onDone: () => void }): JSX.Element {
  const { t } = useTranslation();
  const connect = useConnectTrendyolGo();
  const labelId = useId();
  const [supplierId, setSupplierId] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [apiSecret, setApiSecret] = useState('');
  const [stores, setStores] = useState<Array<{ id: string; name: string }> | null>(null);
  const [storeId, setStoreId] = useState<string | null>(null);

  const change = (set: (value: string) => void) => (value: string): void => {
    set(value);
    // The list belongs to the seller and the key it was read with.
    setStores(null);
    setStoreId(null);
  };
  const submit = (e: FormEvent): void => {
    e.preventDefault();
    connect.mutate(
      { supplierId: supplierId.trim(), apiKey: apiKey.trim(), apiSecret: apiSecret.trim(), ...(storeId === null ? {} : { storeId }) },
      {
        onSuccess: (result) => {
          if (result.kind === 'choose') {
            setStores(result.stores);
            return;
          }
          toast.success(t('admin.deliveryPlatforms.connected'));
          onDone();
        },
        onError: (err) => toast.error(getErrorMessage(err)),
      },
    );
  };
  const isReady = /^\d{1,20}$/.test(supplierId.trim()) && apiKey.trim() !== '' && apiSecret.trim() !== '' && (stores === null || storeId !== null);
  return (
    <form onSubmit={submit} className="mt-3 grid gap-3">
      <p className="text-slate-700">{t('admin.deliveryPlatforms.trendyolGoWhere')}</p>
      <Field label={t('admin.deliveryPlatforms.supplierId')} value={supplierId} onChange={change(setSupplierId)} numeric />
      <Field label={t('admin.deliveryPlatforms.apiKey')} value={apiKey} onChange={change(setApiKey)} secret />
      <Field label={t('admin.deliveryPlatforms.apiSecret')} value={apiSecret} onChange={change(setApiSecret)} secret />
      {stores !== null && (
        <div>
          <p id={labelId} className="mb-1.5 font-bold">{t('admin.deliveryPlatforms.chooseStore')}</p>
          <Choices labelId={labelId} columns={2} value={storeId} onChange={setStoreId} options={stores.map((s) => ({ value: s.id, label: s.name }))} />
        </div>
      )}
      <Actions label={t('admin.deliveryPlatforms.check')} isPending={connect.isPending} isReady={isReady} onCancel={onDone} />
    </form>
  );
}
