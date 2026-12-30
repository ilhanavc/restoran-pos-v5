import { Lock } from 'lucide-react';
import { useTranslation } from 'react-i18next';

/**
 * ADR-067 Amd8 item 1 — in the place of the products: the guest approved this order on the
 * platform, the server takes no change to it, and that is said before anybody tries.
 */
export function PlatformLockNotice() {
  const { t } = useTranslation();
  return (
    <div className="flex h-full min-h-0 items-center justify-center overflow-y-auto p-6">
      <div className="flex max-w-md flex-col items-center gap-3 text-center">
        <Lock className="h-10 w-10" style={{ color: 'var(--v3-text-muted)' }} aria-hidden="true" />
        <p className="text-[18px] font-bold" style={{ color: 'var(--v3-text-primary)' }}>
          {t('order.platformLock.title')}
        </p>
        <p className="text-[16px]" style={{ color: 'var(--v3-text-primary)' }}>
          {t('order.platformLock.body')}
        </p>
      </div>
    </div>
  );
}
