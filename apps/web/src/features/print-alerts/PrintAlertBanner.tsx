import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Printer } from 'lucide-react';
import { toast } from 'sonner';
import type { TFunction } from 'i18next';
import type { PrintAlertDto } from '@restoran-pos/shared-types';
import { getErrorMessage } from '../../lib/error';
import { CONFIRM_TOAST_MS } from '../../lib/toast-duration';
import { formatTimeHm } from '../dashboard/lib/format';
import { useAcknowledgePrintAlerts, usePrintAlerts, useReprintPrintAlert } from './api';

/** K6 — beyond this many rows the list folds behind "+N daha". */
export const PRINT_ALERT_VISIBLE_ROWS = 3;

const BUTTON_CLASS =
  'inline-flex h-11 shrink-0 items-center justify-center rounded-md border border-red-300 bg-white px-3 text-sm font-medium text-red-800 hover:bg-red-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-600 disabled:cursor-not-allowed disabled:opacity-60';

/**
 * ADR-004 Amendment 15 K6 — lost kitchen tickets, on top of the main column
 * for admin/cashier. A single persistent strip: no modal, never takes focus,
 * never blocks order entry. It stays until someone presses "Gördüm", which
 * closes exactly the rows on screen. `lastError` is deliberately never shown.
 */
export function PrintAlertBanner() {
  const { t } = useTranslation();
  const { data: alerts } = usePrintAlerts();
  const acknowledge = useAcknowledgePrintAlerts();
  const [isExpanded, setIsExpanded] = useState(false);

  if (!alerts || alerts.length === 0) return null;

  const hiddenCount = alerts.length - PRINT_ALERT_VISIBLE_ROWS;
  const visible = isExpanded ? alerts : alerts.slice(0, PRINT_ALERT_VISIBLE_ROWS);

  // Only the rows actually on screen: folded rows the cashier never saw stay
  // open and move up (K4 — "yalnız istemcinin gördüğü id'ler").
  const handleAcknowledge = (): void => {
    acknowledge.mutate(
      visible.map((alert) => alert.jobId),
      { onError: (err) => toast.error(getErrorMessage(err)) },
    );
  };

  return (
    <section
      role="alert"
      aria-label={t('printAlert.title')}
      className="border-b border-red-300 bg-red-50 py-2.5 pl-16 pr-4 text-sm text-red-800"
    >
      <div className="flex items-center gap-3">
        <Printer className="h-5 w-5 shrink-0" aria-hidden="true" />
        <p className="min-w-0 flex-1 font-semibold">
          {t('printAlert.title')} · {t('printAlert.count', { jobCount: alerts.length })}
        </p>
        <button
          type="button"
          onClick={handleAcknowledge}
          disabled={acknowledge.isPending}
          className={BUTTON_CLASS}
        >
          {t('printAlert.acknowledge')}
        </button>
      </div>
      {/* Bounded so an expanded list (up to 50 rows) never pushes order entry off screen. */}
      <ul className="mt-2 max-h-[40vh] space-y-2 overflow-y-auto pl-8">
        {visible.map((alert) => (
          <PrintAlertRow key={alert.jobId} alert={alert} />
        ))}
      </ul>
      {hiddenCount > 0 && (
        <button
          type="button"
          onClick={() => setIsExpanded((value) => !value)}
          aria-expanded={isExpanded}
          className="ml-8 mt-1 inline-flex h-11 items-center rounded-md px-2 font-medium underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-600"
        >
          {isExpanded ? t('printAlert.less') : t('printAlert.more', { jobCount: hiddenCount })}
        </button>
      )}
    </section>
  );
}

/** One lost ticket; owns its own reprint mutation so rows never share a pending state. */
function PrintAlertRow({ alert }: { alert: PrintAlertDto }) {
  const { t } = useTranslation();
  const reprint = useReprintPrintAlert();

  const handleReprint = (): void => {
    reprint.mutate(alert.jobId, {
      onSuccess: () =>
        toast.success(t('printAlert.reprintSent'), {
          duration: CONFIRM_TOAST_MS,
        }),
      onError: (err) => toast.error(getErrorMessage(err)),
    });
  };

  const parts = [
    alert.orderNo !== null ? t('printAlert.orderNo', { orderNo: alert.orderNo }) : null,
    placeLabel(alert, t),
    t(`printAlert.station.${alert.kind}`),
    alert.variant !== 'order' ? t('printAlert.cancelTicket') : null,
    formatTimeHm(alert.failedAt),
  ].filter((part): part is string => part !== null);

  return (
    <li className="flex items-center gap-3">
      <div className="min-w-0 flex-1">
        <p>{parts.join(' · ')}</p>
        {alert.reprintOf !== null && (
          <p className="text-[13px] text-red-700">{t('printAlert.reprintFailedAgain')}</p>
        )}
      </div>
      {!alert.reprintable && (
        <p className="shrink-0 text-red-700">{t('printAlert.orderCancelled')}</p>
      )}
      {alert.reprintable && (
        <button
          type="button"
          onClick={handleReprint}
          disabled={reprint.isPending}
          className={BUTTON_CLASS}
        >
          {reprint.isPending ? t('printAlert.reprinting') : t('printAlert.reprint')}
        </button>
      )}
    </li>
  );
}

/** "Masa 5 (Bahçe)" for dine-in (the snapshot already holds the full table name), "Paket" for takeaway/delivery, nothing if unknown. */
function placeLabel(alert: PrintAlertDto, t: TFunction): string | null {
  if (alert.orderType === 'takeaway' || alert.orderType === 'delivery') {
    return t('printAlert.takeaway');
  }
  if (alert.tableLabel === null) return null;
  return alert.areaLabel !== null
    ? t('printAlert.tableWithArea', {
        table: alert.tableLabel,
        area: alert.areaLabel,
      })
    : t('printAlert.table', { table: alert.tableLabel });
}
