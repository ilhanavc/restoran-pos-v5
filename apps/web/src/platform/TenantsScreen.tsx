import { Fragment, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, Lock, LogOut, RefreshCw, Search } from 'lucide-react';
import type { PlatformTenant } from '@restoran-pos/shared-types';
import favicon from '../../public/brand/favicon.svg';
import { ErrorState } from '../components/ErrorState';
import { PageHeader } from '../components/layout/PageHeader';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { Skeleton } from '../components/ui/skeleton';
import { getErrorMessage } from '../lib/error';
import { useRefreshFeedback } from '../lib/useRefreshFeedback';
import type { DialogOutcome } from './ActionDialog';
import type { ActionKind, ActionTenant } from './actions';
import { listTenants, signOut } from './api';
import { formatDay, formatLocalDate, formatTime } from './format';
import { PaymentDialog } from './PaymentDialog';
import { ExtendTrialDialog, UnlockDialog } from './PeriodDialogs';
import { TenantDetail } from './TenantDetail';
import {
  DEFAULT_SORT,
  periodOf,
  searchTenants,
  sortTenants,
  urgencyOf,
  type Sort,
  type SortColumn,
} from './tenants';

/** The K5 columns and nothing else; the three that matter most fit on a phone. */
const COLUMNS: readonly SortColumn[] = ['name', 'status', 'daysLeft', 'lastDay', 'createdAt', 'lockedAt'];

const STATUS_CLASS = {
  trial: 'bg-blue-100 text-blue-900',
  active: 'bg-green-100 text-green-900',
  locked: 'bg-red-100 text-red-900',
  complimentary: 'bg-stone-200 text-stone-800',
  none: 'bg-stone-200 text-stone-800',
} as const;

const DIALOG = { payment: PaymentDialog, extendTrial: ExtendTrialDialog, unlock: UnlockDialog } as const;

const BADGE_CLASS = 'inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[12px] font-semibold';
const BOX_CLASS = 'rounded-md border border-dashed border-border p-12 text-center text-sm text-muted-foreground';

export function TenantsScreen({ handle, onSignedOut }: { handle: string; onSignedOut: () => void }): JSX.Element {
  const { t } = useTranslation();
  const client = useQueryClient();
  const tenants = useQuery({ queryKey: ['tenants'], queryFn: listTenants });
  const leave = useMutation({ mutationFn: signOut, onSuccess: onSignedOut });
  const reload = (): Promise<unknown> =>
    Promise.all([tenants.refetch(), client.invalidateQueries({ queryKey: ['history'] })]);
  const { isRefreshing, refresh } = useRefreshFeedback(reload);
  /** Holds the business as it was seen, also while the list behind the dialog reloads. */
  const [action, setAction] = useState<{ kind: ActionKind; tenant: ActionTenant } | null>(null);
  /** Businesses whose last action got no answer; until one is recorded for them. */
  const [unsureIds, setUnsureIds] = useState<ReadonlySet<string>>(new Set());
  const closeDialog = (tenantId: string, outcome: DialogOutcome): void => {
    setAction(null);
    if (outcome === 'unsure') setUnsureIds(new Set(unsureIds).add(tenantId));
    if (outcome === 'recorded') setUnsureIds(new Set([...unsureIds].filter((id) => id !== tenantId)));
  };
  const Dialog = action === null ? null : DIALOG[action.kind];
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState<Sort>(DEFAULT_SORT);
  const [openId, setOpenId] = useState<string | null>(null);

  const all = tenants.data;
  const rows = useMemo(() => sortTenants(searchTenants(all ?? [], search), sort), [all, search, sort]);
  const loadedAt = formatTime(tenants.dataUpdatedAt);

  return (
    <div className="min-h-screen">
      <div className="relative">
        {/* Stands where the restaurant app has its menu button. */}
        <img src={favicon} alt="" aria-hidden="true" className="absolute left-3 top-3 h-10 w-10 rounded-lg" />
        <PageHeader
          title={t('platform.title')}
          subtitle={t('platform.signedInAs', { handle })}
          actions={
            <>
              <Button type="button" variant="outline" className="h-11" onClick={refresh} disabled={isRefreshing} aria-busy={isRefreshing}>
                <RefreshCw aria-hidden="true" className={`h-4 w-4 ${isRefreshing ? 'animate-spin' : ''}`} />
                {t('platform.refresh')}
              </Button>
              <Button type="button" variant="outline" className="h-11" onClick={() => leave.mutate()} disabled={leave.isPending}>
                <LogOut aria-hidden="true" className="h-4 w-4" />
                {t('platform.signOut')}
              </Button>
            </>
          }
        />
      </div>

      <main className="space-y-4 p-4 sm:px-6">
        {leave.isError && (
          <p role="alert" className="text-sm text-destructive">
            {getErrorMessage(leave.error)}
          </p>
        )}

        {tenants.isPending && (
          <div role="status" aria-label={t('common.loading')} className="space-y-3">
            {[1, 2, 3, 4].map((line) => (
              <Skeleton key={line} className="h-11 w-full" />
            ))}
          </div>
        )}

        {tenants.isError && all === undefined && (
          <ErrorState
            title={t('platform.tenants.loadFailed')}
            description={getErrorMessage(tenants.error)}
            onRetry={refresh}
          />
        )}
        {tenants.isError && all !== undefined && (
          <p role="alert" className="rounded-md border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
            {t('platform.tenants.refreshFailed', { time: loadedAt })} {getErrorMessage(tenants.error)}
          </p>
        )}

        {all !== undefined && all.length === 0 && <p className={BOX_CLASS}>{t('platform.tenants.empty')}</p>}

        {all !== undefined && all.length > 0 && (
          <>
            <div className="flex flex-wrap items-center gap-3">
              <div className="relative min-w-[240px] flex-1">
                <Search aria-hidden="true" className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  type="search"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  placeholder={t('platform.tenants.searchPlaceholder')}
                  aria-label={t('platform.tenants.searchPlaceholder')}
                  className="h-11 pl-9"
                />
              </div>
              <p className="text-[13px] text-muted-foreground">{t('platform.tenants.updatedAt', { time: loadedAt })}</p>
            </div>

            {rows.length === 0 ? (
              <div className={BOX_CLASS}>
                <p className="mb-4">{t('platform.tenants.noResults')}</p>
                <Button type="button" variant="outline" className="h-11" onClick={() => setSearch('')}>
                  {t('platform.tenants.clearSearch')}
                </Button>
              </div>
            ) : (
              <div className="overflow-x-auto rounded-md border border-border bg-white">
                <table className="w-full text-left text-[14px]">
                  <thead>
                    <tr className="border-b border-border text-[13px] text-muted-foreground">
                      {COLUMNS.map((column) => (
                        <SortHeader key={column} column={column} sort={sort} onSort={setSort} />
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((tenant) => (
                      <Fragment key={tenant.id}>
                        <TenantRow
                          tenant={tenant}
                          isOpen={openId === tenant.id}
                          onToggle={() => setOpenId(openId === tenant.id ? null : tenant.id)}
                        />
                        {openId === tenant.id && (
                          <tr id={`detail-${tenant.id}`} className="border-b border-border bg-stone-50">
                            <td colSpan={COLUMNS.length} className="p-0">
                              <TenantDetail
                                tenant={tenant}
                                isUnsure={unsureIds.has(tenant.id)}
                                onAction={(kind, seen) => setAction({ kind, tenant: seen })}
                              />
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </main>

      {action !== null && Dialog !== null && (
        <Dialog
          tenant={action.tenant}
          onClose={(outcome) => closeDialog(action.tenant.id, outcome)}
          onStale={() => void reload()}
        />
      )}
    </div>
  );
}

function SortHeader({
  column,
  sort,
  onSort,
}: {
  column: SortColumn;
  sort: Sort;
  onSort: (sort: Sort) => void;
}): JSX.Element {
  const { t } = useTranslation();
  const isSorted = sort.column === column;
  const Arrow = sort.descending ? ArrowDown : ArrowUp;
  return (
    <th scope="col" aria-sort={isSorted ? (sort.descending ? 'descending' : 'ascending') : undefined} className="p-0 font-semibold">
      <button
        type="button"
        onClick={() => onSort({ column, descending: isSorted && !sort.descending })}
        className="inline-flex min-h-11 w-full items-center gap-1 whitespace-nowrap px-3 text-left hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-orange-500/40"
      >
        {t(`platform.tenants.columns.${column}`)}
        {isSorted && <Arrow aria-hidden="true" className="h-3.5 w-3.5" />}
      </button>
    </th>
  );
}

function TenantRow({
  tenant,
  isOpen,
  onToggle,
}: {
  tenant: PlatformTenant;
  isOpen: boolean;
  onToggle: () => void;
}): JSX.Element {
  const { t } = useTranslation();
  const status = tenant.status ?? 'none';
  const period = periodOf(tenant);
  const urgency = urgencyOf(tenant);
  const Chevron = isOpen ? ChevronDown : ChevronRight;
  return (
    // The whole row opens; the button in it is the keyboard's way, its click bubbles up here.
    <tr
      data-testid="tenant-row"
      onClick={onToggle}
      className="cursor-pointer border-b border-border/60 align-top last:border-0 hover:bg-stone-50"
    >
      <td className="px-3 py-1">
        <button
          type="button"
          aria-expanded={isOpen}
          aria-controls={isOpen ? `detail-${tenant.id}` : undefined}
          className="flex min-h-11 items-start gap-1.5 rounded-sm py-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-500/40"
        >
          <Chevron aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
          <span>
            <span className="block font-semibold">{tenant.name}</span>
            <span className="block break-all font-mono text-[12px] text-muted-foreground">{tenant.slug}</span>
          </span>
        </button>
      </td>
      <td className="px-3 py-2">
        <span className={`${BADGE_CLASS} ${STATUS_CLASS[status]}`}>
          {status === 'locked' && <Lock aria-hidden="true" className="h-3 w-3" />}
          {t(`platform.tenants.status.${status}`)}
        </span>
      </td>
      <td className="whitespace-nowrap px-3 py-2 tabular-nums">
        {tenant.daysLeft !== null && <span className="block">{t('platform.tenants.days', { days: tenant.daysLeft })}</span>}
        {urgency !== null && (
          <span className={`${BADGE_CLASS} bg-amber-100 text-amber-900`}>{t(`platform.tenants.urgency.${urgency}`)}</span>
        )}
        {tenant.daysLeft === null && (status === 'complimentary' ? t('platform.tenants.unlimited') : '—')}
      </td>
      <td className="whitespace-nowrap px-3 py-2 tabular-nums">
        {period === null ? (
          '—'
        ) : (
          <>
            <span className="block">{formatLocalDate(period.lastDay)}</span>
            <span className="block text-[12px] text-muted-foreground">{t(`platform.tenants.period.${period.kind}`)}</span>
          </>
        )}
      </td>
      <td className="whitespace-nowrap px-3 py-2 tabular-nums">{formatDay(tenant.createdAt)}</td>
      <td className="whitespace-nowrap px-3 py-2 tabular-nums">
        {tenant.lockedAt === null ? '—' : <span className="block">{formatDay(tenant.lockedAt)}</span>}
        {tenant.lockReason !== null && (
          <span className="block text-[12px] text-muted-foreground">
            {t(`platform.tenants.lockReason.${tenant.lockReason}`)}
          </span>
        )}
      </td>
    </tr>
  );
}
