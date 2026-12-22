import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, Clock, Lock, X } from 'lucide-react';
import { bannerKindFor, useSubscription, type BannerKind } from './api';

/**
 * ADR-053 K8.2 — thin subscription banner on top of the main column (admin
 * only; not a modal, never blocks service). Trial-ending and lock-tonight can
 * be dismissed for this page load; the locked banner cannot. The contact line
 * (K8.2 / S3) comes from server config and is hidden when unset.
 */
export function SubscriptionBanner() {
  const { t } = useTranslation();
  const { data } = useSubscription();
  const [dismissed, setDismissed] = useState<BannerKind | null>(null);

  const kind = bannerKindFor(data?.subscription);
  if (kind === null || dismissed === kind) return null;

  const contact = [data?.support?.phone, data?.support?.email].filter(Boolean).join(' · ');

  if (kind === 'locked') {
    return (
      <div
        role="alert"
        className="flex items-start gap-3 border-b border-red-300 bg-red-50 py-2.5 pl-16 pr-4 text-sm text-red-800"
      >
        <Lock className="mt-0.5 h-5 w-5 shrink-0" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <p>{t('subscription.banner.locked')}</p>
          <p className="mt-1 text-[13px] text-red-700">
            {contact !== ''
              ? t('subscription.banner.contact', { contact })
              : t('subscription.banner.contactFallback')}
          </p>
        </div>
      </div>
    );
  }

  const Icon = kind === 'trialEnding' ? Clock : AlertTriangle;
  const text =
    kind === 'trialEnding'
      ? t('subscription.banner.trialEnding', { daysLeft: data?.subscription?.daysLeft ?? 0 })
      : data?.subscription?.status === 'active'
        ? t('subscription.banner.lockTonightPaid')
        : t('subscription.banner.lockTonight');

  return (
    <div
      role="status"
      className="flex items-center gap-3 border-b border-amber-300 bg-amber-50 py-2 pl-16 pr-2 text-sm text-amber-900"
    >
      <Icon className="h-5 w-5 shrink-0" aria-hidden="true" />
      <p className="min-w-0 flex-1">{text}</p>
      <button
        type="button"
        onClick={() => setDismissed(kind)}
        aria-label={t('subscription.banner.close')}
        className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md hover:bg-amber-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-600"
      >
        <X className="h-4 w-4" aria-hidden="true" />
      </button>
    </div>
  );
}
