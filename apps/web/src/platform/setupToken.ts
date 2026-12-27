import { clearHash, readTokenFromHash } from '../lib/linkFragment';

const PREFIX = 'kurulum=';

/**
 * Reads the set-up token of `/#kurulum=<token>` and removes it from the address bar at
 * once (ADR-065 K1.3: for 30 minutes the link IS the account). null = not a set-up link.
 */
export function takeSetupToken(): string | null {
  const fragment = readTokenFromHash();
  if (!fragment.startsWith(PREFIX)) return null;
  clearHash();
  return fragment.slice(PREFIX.length);
}
