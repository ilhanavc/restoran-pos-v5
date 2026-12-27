import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation } from 'react-router-dom';
import { Download, FileSpreadsheet, Loader2 } from 'lucide-react';
import type { TenantExport, TenantExportList } from '@restoran-pos/shared-types';
import { Button } from '../../components/ui/button';
import { useSubscription } from '../subscription/api';
import { DATA_EXPORT_ANCHOR, isExportUnavailable, isInTheMaking, useDataExports } from './api';
import { ExportPasswordDialog, type ExportAction } from './ExportPasswordDialog';

type View =
  | { kind: 'none' | 'making' | 'failed' | 'tooLarge' | 'usedUp' }
  | { kind: 'ready'; file: TenantExport };

/**
 * A file in the making comes first, then one that can still be downloaded, also
 * when a newer attempt failed; otherwise what became of the newest one.
 */
function viewOf({ exports }: TenantExportList): View {
  if (exports.some(isInTheMaking)) return { kind: 'making' };
  const file = exports.find((e) => e.status === 'ready' && e.downloadsLeft > 0);
  if (file !== undefined) return { kind: 'ready', file };
  switch (exports[0]?.status) {
    case 'failed':
      return { kind: 'failed' };
    case 'too_large':
      return { kind: 'tooLarge' };
    case 'ready':
      return { kind: 'usedUp' };
    default:
      return { kind: 'none' };
  }
}

/** Megabytes with one decimal; a tiny file is "0,1", never "0". */
const megabytes = (bytes: number): string =>
  Math.max(0.1, bytes / 1_000_000).toLocaleString('tr-TR', { maximumFractionDigits: 1 });

/**
 * ADR-066 K3 — "Verilerimi indir" on the settings page: ask for the file, wait,
 * download. Not shown while the server has the feature switched off.
 */
export function DataExportCard({ timezone }: { timezone: string }): JSX.Element | null {
  const { t } = useTranslation();
  const { hash, key } = useLocation();
  const query = useDataExports();
  const { data: subscription } = useSubscription();
  const [action, setAction] = useState<ExportAction | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);

  const shown = query.data !== undefined || (query.isError && !isExportUnavailable(query.error));
  useEffect(() => {
    // Focus also scrolls there, and tells a screen reader where the link led.
    if (shown && hash === `#${DATA_EXPORT_ANCHOR}`) heading.current?.focus();
    // `key`: the link was followed again while already here.
  }, [shown, hash, key]);

  if (!shown) return null;

  const view = query.data === undefined ? null : viewOf(query.data);
  const requestsLeft = query.data?.requestsLeft ?? 0;
  const contact = [subscription?.support?.phone, subscription?.support?.email]
    .filter(Boolean)
    .join(' · ');
  const help =
    contact === '' ? t('accountExport.contactFallback') : t('accountExport.contact', { contact });
  const lastDownload = (file: TenantExport): string =>
    file.expiresAt === null
      ? ''
      : new Intl.DateTimeFormat('tr-TR', {
          timeZone: timezone,
          day: 'numeric',
          month: 'long',
          hour: '2-digit',
          minute: '2-digit',
        }).format(new Date(file.expiresAt));

  return (
    <section
      aria-labelledby={DATA_EXPORT_ANCHOR}
      className="mt-6 max-w-xl rounded-lg border bg-white p-6 shadow-sm"
      style={{ borderColor: 'var(--v3-border-subtle)' }}
    >
      <h2
        id={DATA_EXPORT_ANCHOR}
        ref={heading}
        tabIndex={-1}
        className="text-base font-semibold focus-visible:outline-none"
      >
        {t('accountExport.title')}
      </h2>
      <p className="mt-1 text-sm" style={{ color: 'var(--v3-text-muted)' }}>
        {t('accountExport.intro')}
      </p>

      {/* Always mounted: a screen reader announces only changes inside it. */}
      <div role="status" className="text-sm [&:not(:empty)]:mt-4">
        {view === null && <p>{t('accountExport.loadFailed')}</p>}
        {view?.kind === 'making' && (
          <p className="flex items-start gap-2">
            <Loader2 className="mt-0.5 h-4 w-4 shrink-0 animate-spin" aria-hidden="true" />
            <span>{t('accountExport.making')}</span>
          </p>
        )}
        {view?.kind === 'ready' && (
          <div className="rounded-md bg-emerald-50 px-3 py-2 text-emerald-900">
            <p className="font-semibold">
              {t('accountExport.ready', { size: megabytes(view.file.sizeBytes ?? 0) })}
            </p>
            <p className="mt-0.5">
              {t('accountExport.readyLimits', {
                date: lastDownload(view.file),
                left: view.file.downloadsLeft,
              })}
            </p>
          </div>
        )}
        {view?.kind === 'usedUp' && <p>{t('accountExport.usedUp')}</p>}
        {view?.kind === 'failed' && (
          <p className="text-destructive">
            {t('accountExport.failed')} {help}
          </p>
        )}
        {view?.kind === 'tooLarge' && (
          <p className="text-destructive">
            {t('accountExport.tooLarge')} {help}
          </p>
        )}
      </div>

      {view !== null && view.kind !== 'making' && view.kind !== 'tooLarge' && requestsLeft === 0 && (
        <p className="mt-3 text-[13px]" style={{ color: 'var(--v3-text-muted)' }}>
          {t('accountExport.noRequestsLeft')}
        </p>
      )}

      <div className="mt-4 flex flex-wrap justify-end gap-3 empty:hidden">
        {view === null && (
          <Button
            type="button"
            variant="outline"
            disabled={query.isFetching}
            onClick={() => void query.refetch()}
          >
            {t('accountExport.retry')}
          </Button>
        )}
        {/* A file over the limit would only fail again. */}
        {view !== null && view.kind !== 'making' && view.kind !== 'tooLarge' && requestsLeft > 0 && (
          <Button
            type="button"
            variant={view.kind === 'ready' ? 'outline' : 'default'}
            className="gap-1.5"
            onClick={() => setAction({ kind: 'request' })}
          >
            <FileSpreadsheet className="h-4 w-4" aria-hidden="true" />
            {view.kind === 'ready' ? t('accountExport.requestAgain') : t('accountExport.request')}
          </Button>
        )}
        {view?.kind === 'ready' && (
          <Button
            type="button"
            className="gap-1.5"
            onClick={() => setAction({ kind: 'download', file: view.file })}
          >
            <Download className="h-4 w-4" aria-hidden="true" />
            {t('accountExport.download')}
          </Button>
        )}
      </div>

      <ExportPasswordDialog action={action} onClose={() => setAction(null)} />
    </section>
  );
}
