import { LoginRequestSchema, normalizeTenantSlug } from '@restoran-pos/shared-types';

/**
 * ADR-061 K6 — the web page that mails a password reset link. The business code
 * is passed on so it need not be typed again; the email address never is (a URL
 * ends up in server logs and browser history). An unusable code is left out.
 */
export function passwordResetUrl(webOrigin: string, tenantSlug: string): string {
  const slug = LoginRequestSchema.shape.tenantSlug.safeParse(normalizeTenantSlug(tenantSlug));
  const query = slug.success && slug.data !== undefined ? `?isletme=${slug.data}` : '';
  return `${webOrigin}/sifremi-unuttum${query}`;
}
