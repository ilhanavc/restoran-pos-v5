/**
 * ADR-042 K1.7 — hatırlanan işletme kodu.
 *
 * Kod `tenants.slug`'tır ve **kişisel veri değildir** (işletme kodu, KVKK
 * envanterinde böyle kayıtlı) → `localStorage`'da tutulması sakıncasızdır.
 * Erişilemezse (gizli pencere, storage engelli) sessizce boşa düşer; boş
 * bırakmak zaten **geçerli** bir giriştir (varsayılan işletmeye düşer).
 */
const TENANT_SLUG_STORAGE_KEY = 'pos.login.tenantSlug';

export function readStoredTenantSlug(): string {
  try {
    return localStorage.getItem(TENANT_SLUG_STORAGE_KEY) ?? '';
  } catch {
    return '';
  }
}

export function persistTenantSlug(slug: string | undefined): void {
  try {
    if (slug === undefined || slug === '') {
      localStorage.removeItem(TENANT_SLUG_STORAGE_KEY);
    } else {
      localStorage.setItem(TENANT_SLUG_STORAGE_KEY, slug);
    }
  } catch {
    // kalıcılık best-effort — hata yut
  }
}
