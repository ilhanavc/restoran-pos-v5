import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import type { PlatformTenant } from '@restoran-pos/shared-types';
import { ErrorState } from '../components/ErrorState';
import { Button } from '../components/ui/button';
import { Skeleton } from '../components/ui/skeleton';
import { eventTypeLabel } from '../features/admin/audit-logs/labels';
import { formatTryFromCents } from '../features/dashboard/lib/format';
import { getErrorMessage } from '../lib/error';
import { Notice } from './ActionDialog';
import { actionsOf, hasVersion, type ActionKind, type ActionTenant } from './actions';
import { getHistory } from './api';
import { formatDay, formatTime } from './format';

/** `performedBy` is an operator's handle, or one of these when nobody did it by hand. */
const CHANNEL_KEY: ReadonlyMap<string | null, string> = new Map([
  [null, 'platform.history.channel.automatic'],
  ['signup', 'platform.history.channel.signup'],
  ['migration', 'platform.history.channel.system'],
  ['bootstrap', 'platform.history.channel.system'],
  ['ops_script', 'platform.history.channel.system'],
]);

const COLUMNS = ['date', 'event', 'amount', 'reference', 'performedBy'] as const;

interface TenantDetailProps {
  tenant: PlatformTenant;
  /** The answer to the last action was lost and the dialog closed. */
  isUnsure: boolean;
  onAction: (kind: ActionKind, tenant: ActionTenant) => void;
}

/** Opened row: what can be done with one business (K6) and its subscription history (K5). */
export function TenantDetail({ tenant, isUnsure, onAction }: TenantDetailProps): JSX.Element {
  const { t } = useTranslation();
  const history = useQuery({
    queryKey: ['history', tenant.id],
    queryFn: () => getHistory(tenant.id),
    // Opening the row again asks again.
    gcTime: 0,
  });

  return (
    // On a phone the list scrolls sideways; the detail stays as wide as the screen.
    <section
      aria-label={tenant.name}
      className="sticky left-0 max-w-[calc(100vw-2rem)] space-y-3 px-4 py-4"
    >
      {hasVersion(tenant) && actionsOf(tenant).length > 0 ? (
        <div className="flex flex-wrap gap-2 pb-2">
          {actionsOf(tenant).map((kind) => (
            <Button
              key={kind}
              type="button"
              variant={kind === 'payment' ? 'default' : 'outline'}
              className="h-11"
              onClick={() => onAction(kind, tenant)}
            >
              {t(`platform.actions.${kind}`)}
            </Button>
          ))}
        </div>
      ) : (
        <p className="pb-2 text-sm">
          {t(tenant.status === 'complimentary' ? 'platform.actions.noneComplimentary' : 'platform.actions.noneMissing')}
        </p>
      )}
      {isUnsure && <Notice>{t('platform.change.checkHistory')}</Notice>}
      <h2 className="text-[14px] font-semibold">{t('platform.history.title')}</h2>
      {history.isPending && (
        <div role="status" aria-label={t('common.loading')} className="space-y-2">
          <Skeleton className="h-4 w-full max-w-lg" />
          <Skeleton className="h-4 w-full max-w-md" />
        </div>
      )}
      {history.isError && (
        <ErrorState
          title={t('platform.history.loadFailed')}
          description={getErrorMessage(history.error)}
          onRetry={() => void history.refetch()}
        />
      )}
      {history.isSuccess && history.data.length === 0 && (
        <p className="text-sm text-muted-foreground">{t('platform.history.empty')}</p>
      )}
      {history.isSuccess && history.data.length > 0 && (
        <div className="overflow-x-auto rounded-md border border-border bg-white">
          <table className="w-full text-left text-[14px]">
            <thead>
              <tr className="border-b border-border text-[12px] text-muted-foreground">
                {COLUMNS.map((column) => (
                  <th key={column} scope="col" className="whitespace-nowrap px-3 py-2 font-semibold">
                    {t(`platform.history.columns.${column}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {history.data.map((event, index) => {
                const channelKey = CHANNEL_KEY.get(event.performedBy);
                return (
                  // Rows have no id and are never reordered.
                  <tr key={index} data-testid="history-row" className="border-b border-border/60 last:border-0">
                    <td className="whitespace-nowrap px-3 py-2 tabular-nums">
                      {formatDay(event.createdAt)} {formatTime(event.createdAt)}
                    </td>
                    <td className="px-3 py-2">{eventTypeLabel(t, event.eventType)}</td>
                    <td className="whitespace-nowrap px-3 py-2 tabular-nums">
                      {event.amountCents === null ? '—' : formatTryFromCents(event.amountCents)}
                    </td>
                    <td className="break-all px-3 py-2 font-mono text-[13px]">{event.reference ?? '—'}</td>
                    <td className="px-3 py-2">{channelKey === undefined ? event.performedBy : t(channelKey)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
