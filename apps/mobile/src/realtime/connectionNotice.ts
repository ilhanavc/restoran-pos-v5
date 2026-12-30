import type { SocketStatus } from './socket';

export type ConnectionNotice = 'offline' | 'noServer';

/**
 * What is wrong with the connection, or `null` when all is well (ADR-026 Amendment 8).
 * No internet comes first: then the server cannot be reached either, and one reason is enough.
 * Still trying to reach the server is the same as not reaching it.
 * On the login screen there is no socket yet, so only the internet counts.
 */
export function connectionNotice(input: {
  offline: boolean;
  signedIn: boolean;
  status: SocketStatus;
}): ConnectionNotice | null {
  if (input.offline) return 'offline';
  return input.signedIn && input.status !== 'connected' ? 'noServer' : null;
}
