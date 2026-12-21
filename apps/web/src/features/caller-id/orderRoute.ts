/**
 * Çağrıdan (Caller ID) "Sipariş Aç" → paket sipariş rotası — ADR-016 §11.
 *
 * Hem gelen-arama popup'ı (IncomingCallProvider) hem son-çağrılar modalı
 * (RecentCallsModal) bu tek kaynağı kullanır:
 *   - Bilinen müşteri  → `/orders/new?type=takeaway&customerId=X`
 *     (OrderScreenPage müşteriyi ön-seçer, picker açılmaz)
 *   - Bilinmeyen arayan → `/orders/new?type=takeaway` + state `{ callPhone }`
 *     (paket ekranı + müşteri seçici telefonla ön-dolu, hızlı oluştur/bul)
 *
 * Eskiden `/customers/:id` (müşteri DÜZENLEME) ya da `/customers?new=1` idi
 * (PR-8c-2 placeholder) — bu yanlıştı; "Sipariş Aç" sipariş başlatmalı.
 */
export interface CallToTakeawayRoute {
  to: string;
  /** History state — browser-only, survives a refresh, never sent to the server. */
  state: { callPhone: string | null };
}

export function callToTakeawayRoute(
  customerId: string | null,
  phone: string | null,
): CallToTakeawayRoute {
  const params = new URLSearchParams({ type: 'takeaway' });
  // S105: ikisi ARTIK birbirini dışlamaz. Eskiden `else if` idi; bilinen
  // müşteride telefon hiç geçmiyordu → paket ekranında "Kişi" butonuna
  // basıldığında müşteri seçici bomboş açılıyordu (arayanın numarası
  // kaybolduğu için ön-doldurma yapılamıyordu).
  if (customerId !== null) {
    params.set('customerId', customerId);
  }
  // Audit N-131 — the phone must NOT go into the URL: the browser sends the full
  // URL as `Referer` on every same-origin request and the reverse proxy logs it.
  return {
    to: `/orders/new?${params.toString()}`,
    state: { callPhone: phone },
  };
}

/** Caller phone from `useLocation().state`; null for any other history state. */
export function readCallPhone(state: unknown): string | null {
  if (typeof state !== 'object' || state === null) return null;
  const phone = (state as { callPhone?: unknown }).callPhone;
  return typeof phone === 'string' && phone.length > 0 ? phone : null;
}
