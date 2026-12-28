import { type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { isAxiosError } from 'axios';
import { Menu, X } from 'lucide-react';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';
import { useAuthStore } from '../../store/auth';
import { useSidebarStore } from '../../store/sidebar';
import { api } from '../../lib/api';
import { disconnectSocket } from '../../lib/socket';
import { Sidebar } from './Sidebar';
import { SubscriptionBanner } from '../../features/subscription/SubscriptionBanner';
import { PrintAlertBanner } from '../../features/print-alerts/PrintAlertBanner';
import { PlatformOrderAlerts } from '../../features/platform-orders/PlatformOrderAlerts';

interface AppShellProps {
  children: ReactNode;
}

/**
 * Authenticated app layout — sidebar (overlay) + main content.
 *
 * v3 paritesi (App.jsx:274-279, global.css:257-292):
 * - Topbar YOK — sayfalar kendi header'larını çizer
 * - Sidebar OVERLAY: ekrana biner, içerik kaymaz (push DEĞİL)
 * - Açıkken arka plan backdrop (siyah/40 opacity) — tıklayınca kapanır
 * - Menüye tıklayınca da kapanır (Sidebar.tsx içinde NavLink onClick)
 */
export function AppShell({ children }: AppShellProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const clearAuth = useAuthStore((s) => s.clearAuth);
  const sidebarOpen = useSidebarStore((s) => s.open);
  const setSidebarOpen = useSidebarStore((s) => s.setOpen);
  const toggleSidebar = useSidebarStore((s) => s.toggle);

  const handleLogout = async (): Promise<void> => {
    try {
      await api.post('/auth/logout');
    } catch (err) {
      // Yerel oturum yine sonlandırılır. Ama sunucu çıkışı onaylamadıysa çerez
      // duruyor: ortak kasada sayfa yenilenirse oturum geri gelir — söylenir
      // (denetim N-97). Süresi dolmuş oturumda (401) söylenecek bir şey yok.
      if (!isAxiosError(err) || err.response?.status !== 401) {
        toast.warning(t('auth.logoutNotConfirmed'), { duration: 15_000 });
      }
    } finally {
      disconnectSocket();
      clearAuth();
      navigate('/login', { replace: true });
    }
  };

  return (
    <div className="h-screen overflow-hidden bg-background">
      {/* v3 .sidebar-menu-btn paritesi — fixed top:12 left:12, 42×42, radius 8,
          beyaz bg, ince border. Aynı buton hem aç hem kapa: ikon Menu↔X.
          z-index sidebar'ın (z-50) üstünde olmalı (v3'te 202 vs 201). */}
      <button
        type="button"
        onClick={toggleSidebar}
        aria-label={sidebarOpen ? t('sidebar.toggleClose') : t('sidebar.toggleOpen')}
        aria-expanded={sidebarOpen}
        className="fixed left-3 top-3 z-[60] inline-flex h-[42px] w-[42px] items-center justify-center rounded-lg transition-all hover:shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-500/40"
        style={{
          background: 'var(--v3-surface-1)',
          border: '1px solid var(--v3-border-subtle)',
          color: 'var(--v3-text-secondary)',
        }}
      >
        {sidebarOpen ? <X size={18} /> : <Menu size={18} />}
      </button>

      <Sidebar
        onLogout={handleLogout}
        isOpen={sidebarOpen}
        onClose={() => setSidebarOpen(false)}
      />
      <main className="h-screen flex flex-col">
        <SubscriptionBanner />
        <PrintAlertBanner />
        <PlatformOrderAlerts />
        {/* ADR-053 PR-5 HCI: pages size themselves to h-screen; with a banner on
            top they would be clipped by the root overflow-hidden (Order screen's
            pay/send buttons). This column takes the remaining height and scrolls
            only when a banner is shown — without one it is exactly the old main. */}
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">{children}</div>
      </main>
    </div>
  );
}
