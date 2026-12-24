/**
 * Emailed links carry their token in the URL fragment (`/sayfa#<token>`), never
 * in the query (ADR-055 K4.2, ADR-056 K6.3): the fragment reaches neither the
 * server nor its logs nor `Referer`.
 */
export function readTokenFromHash(): string {
  return window.location.hash.replace(/^#/, '');
}

/** Drop the token from the address bar so a copied/bookmarked URL does not carry it. */
export function clearHash(): void {
  if (window.location.hash !== '') {
    window.history.replaceState(window.history.state, '', window.location.pathname);
  }
}
